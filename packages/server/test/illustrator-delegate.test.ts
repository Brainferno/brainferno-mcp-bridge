import { describe, expect, it, vi } from "vitest";

import {
  DelegateUnavailableError,
  IllustratorDelegate,
  type DelegateClient,
} from "../src/drivers/illustrator-delegate.js";

/** A fake downstream MCP client, so tests need no HTTP or real Illustrator. */
function fakeClient(overrides: Partial<DelegateClient> = {}): DelegateClient {
  return {
    listTools: async () => ({ tools: [{ name: "analyze_document", description: "Analyze the open doc", inputSchema: { type: "object" } }] }),
    callTool: async ({ name }) => ({ content: [{ type: "text" as const, text: `ran ${name}` }] }),
    close: async () => {},
    ...overrides,
  };
}

describe("IllustratorDelegate", () => {
  it("status reports available with a tool count", async () => {
    const delegate = new IllustratorDelegate({
      url: "http://x/mcp",
      token: "k",
      clientFactory: async () => fakeClient(),
    });
    expect(await delegate.status()).toEqual({ available: true, url: "http://x/mcp", toolCount: 1, incrementalDiscovery: false });
  });

  it("listTools returns downstream names and descriptions", async () => {
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: async () => fakeClient() });
    expect(await delegate.listTools()).toEqual([{ name: "analyze_document", description: "Analyze the open doc", inputSchema: { type: "object" } }]);
  });

  it("call forwards the name and arguments and returns the result verbatim", async () => {
    const callTool = vi.fn(async ({ name }: { name: string }) => ({
      content: [{ type: "text" as const, text: `ok:${name}` }],
    }));
    const delegate = new IllustratorDelegate({
      url: "u",
      token: "k",
      clientFactory: async () => fakeClient({ callTool }),
    });

    const result = await delegate.call("export_artboards", { format: "png" });

    expect(callTool).toHaveBeenCalledWith({ name: "export_artboards", arguments: { format: "png" } });
    expect(result).toEqual({ content: [{ type: "text", text: "ok:export_artboards" }] });
  });

  it("connects lazily and caches the client across calls", async () => {
    const factory = vi.fn(async () => fakeClient());
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: factory });

    await delegate.status();
    await delegate.listTools();
    await delegate.call("analyze_document", undefined);

    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("status is safe (never throws) when the downstream is unreachable", async () => {
    const delegate = new IllustratorDelegate({
      url: "http://down/mcp",
      token: "k",
      clientFactory: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    const status = await delegate.status();
    expect(status.available).toBe(false);
    expect(status.url).toBe("http://down/mcp");
  });

  it("the unreachable hint names the shipping Illustrator and its MCP & Tools pane, not the Beta", async () => {
    // Illustrator 31 (the 2027 release) ships the server; the Beta-only wording sent users to an app
    // that may no longer be installed (spike 16, 2026-12-15).
    const delegate = new IllustratorDelegate({
      url: "u",
      token: "k",
      clientFactory: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    });
    const message = await delegate.call("Export", undefined).then(() => "", (e: Error) => e.message);
    expect(message).toMatch(/Illustrator 31/);
    expect(message).toMatch(/MCP & Tools/);
    expect(message).not.toMatch(/\(Beta\)|30\.4|Illustrator Beta/);
  });

  it("call rejects with an actionable DelegateUnavailableError when unreachable", async () => {
    const delegate = new IllustratorDelegate({
      url: "u",
      token: "k",
      clientFactory: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    await expect(delegate.call("analyze_document", undefined)).rejects.toBeInstanceOf(DelegateUnavailableError);
  });

  it("reconnects on the next call after a failure", async () => {
    let attempt = 0;
    const factory = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("ECONNREFUSED"); // Illustrator not open yet
      return fakeClient();
    });
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: factory });

    expect((await delegate.status()).available).toBe(false);
    expect((await delegate.status()).available).toBe(true);
    expect(factory).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------------------------
// What went wrong, and what to do next. The shapes below were recorded live against Illustrator
// 31.0.1 on 2026-12-17 (spike 16, section 4): a closed port is a TypeError "fetch failed" whose
// cause carries ECONNREFUSED; a wrong key is a StreamableHTTPError 401 whose body is a JSON-RPC
// error -32000 "Unauthorized…"; something that is not an MCP server is a StreamableHTTPError -1
// (content type) or 404; an unknown tool is McpError -32601. The paused, rate-limit and timeout
// shapes come from the server's strings (spike 16) and the SDK's error codes, not from a live run.
// ---------------------------------------------------------------------------------------------
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";

import { DelegateError, type DelegateClientHooks } from "../src/drivers/illustrator-delegate.js";
import { DEFAULT_ILLUSTRATOR_MCP_URL } from "../src/config.js";

const refused = (): Error =>
  Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:18412"), { code: "ECONNREFUSED" }) });
const httpError = (code: number, body: string): Error => new StreamableHTTPError(code, `Error POSTing to endpoint: ${body}`);
const UNAUTH_BODY = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Unauthorized: invalid or missing bearer token" } });

const failing = (error: Error) => new IllustratorDelegate({ url: "http://localhost:19000/v1/mcp", token: "k", clientFactory: async () => { throw error; } });
const message = (p: Promise<unknown>) => p.then(() => "", (e: Error) => e.message);
const kindOf = (p: Promise<unknown>) => p.then(() => "", (e: unknown) => (e instanceof DelegateError ? e.kind : "not a DelegateError: " + String(e)));

describe("IllustratorDelegate: what went wrong, and what to do", () => {
  it("a closed port reads as Illustrator not running, with the pane to use, and does not blame the key", async () => {
    const delegate = failing(refused());
    expect(await kindOf(delegate.call("Export", undefined))).toBe("unreachable");
    const text = await message(delegate.call("Export", undefined));
    expect(text).toMatch(/not answering/);
    expect(text).toMatch(/Illustrator 31/);
    expect(text).toMatch(/MCP & Tools/);
    expect(text).not.toMatch(/key/i);
    expect((await delegate.status()).reason).toBe("unreachable");
  });

  it("a 401 reads as a rejected key, says where to get the current one, and does not say the server is down", async () => {
    const delegate = failing(httpError(401, UNAUTH_BODY));
    expect(await kindOf(delegate.call("Export", undefined))).toBe("unauthorized");
    const text = await message(delegate.call("Export", undefined));
    expect(text).toMatch(/401/);
    expect(text).toMatch(/key/);
    expect(text).toMatch(/MCP & Tools/);
    expect(text).toMatch(/install-cc|BRAINFERNO_MCP_ILLUSTRATOR_KEY/);
    expect(text).not.toMatch(/not answering|not running|paused/);
    expect(text).not.toMatch(/bearer token/i); // Adobe's body text is not passed through raw
    expect((await delegate.status()).reason).toBe("unauthorized");
  });

  it("an answer that is not MCP points at the URL setting", async () => {
    for (const error of [new StreamableHTTPError(-1, "Unexpected content type: text/html"), httpError(404, "nope")]) {
      const delegate = failing(error);
      expect(await kindOf(delegate.call("Export", undefined))).toBe("not-mcp");
      const text = await message(delegate.call("Export", undefined));
      expect(text).toMatch(/http:\/\/localhost:19000\/v1\/mcp/);
      expect(text).toMatch(/illustratorUrl/);
      expect(text).toMatch(/BRAINFERNO_MCP_ILLUSTRATOR_URL/);
      expect(text).not.toMatch(/not answering/);
    }
  });

  it("a tool the server does not have names it, points at ai_beta_list_tools, and keeps the connection", async () => {
    const factory = vi.fn(async () => fakeClient({ callTool: async () => { throw new McpError(-32601, "Tool not found or not available: NoSuchTool"); } }));
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: factory });
    expect(await kindOf(delegate.call("NoSuchTool", undefined))).toBe("tool-missing");
    const text = await message(delegate.call("NoSuchTool", undefined));
    expect(text).toMatch(/NoSuchTool/);
    expect(text).toMatch(/ai_beta_list_tools/);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("a paused server says to resume it in the pane, that nothing ran, and keeps the connection", async () => {
    const factory = vi.fn(async () => fakeClient({ callTool: async () => { throw new McpError(-32000, "Server paused by the user"); } }));
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: factory });
    expect(await kindOf(delegate.call("Export", undefined))).toBe("paused");
    const text = await message(delegate.call("Export", undefined));
    expect(text).toMatch(/paused/);
    expect(text).toMatch(/MCP & Tools/);
    expect(text).toMatch(/nothing ran/i);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("a rate limit says how long to wait, from the server's Retry-After, and that nothing ran", async () => {
    let hooks: DelegateClientHooks | undefined;
    const delegate = new IllustratorDelegate({
      url: "u",
      token: "k",
      clientFactory: async (_url, _token, h) => {
        hooks = h;
        return fakeClient({
          callTool: async () => {
            hooks?.onResponse(429, new Headers({ "retry-after": "7" }));
            throw httpError(429, "Rate limit exceeded for tool ListDocuments");
          },
        });
      },
    });
    expect(await kindOf(delegate.call("ListDocuments", undefined))).toBe("rate-limited");
    const text = await message(delegate.call("ListDocuments", undefined));
    expect(text).toMatch(/\b7 s\b/);
    expect(text).toMatch(/again/);
    expect(text).toMatch(/nothing ran/i);
  });

  it("a rate limit named in a JSON-RPC error reads the same, with a generic wait", async () => {
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: async () => fakeClient({ callTool: async () => { throw new McpError(-32000, "Rate limit exceeded: 10 calls per second"); } }) });
    expect(await kindOf(delegate.call("ListDocuments", undefined))).toBe("rate-limited");
    expect(await message(delegate.call("ListDocuments", undefined))).toMatch(/a few seconds/);
  });

  it("a timeout says the call may have run and names the undo entry", async () => {
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: async () => fakeClient({ callTool: async () => { throw new McpError(-32001, "Request timed out"); } }) });
    expect(await kindOf(delegate.call("Export", undefined))).toBe("timeout");
    const text = await message(delegate.call("Export", undefined));
    expect(text).toMatch(/may have run/);
    expect(text).toMatch(/undo/i);
  });

  it("any other server error keeps its code and a capped, redacted message", async () => {
    const long = "boom ".repeat(100) + "ilst_" + "a".repeat(64);
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: async () => fakeClient({ callTool: async () => { throw new McpError(-32603, long); } }) });
    expect(await kindOf(delegate.call("Export", undefined))).toBe("other");
    const text = await message(delegate.call("Export", undefined));
    expect(text).toMatch(/-32603/);
    expect(text).not.toMatch(/ilst_a/);
    expect(text.length).toBeLessThan(400);
  });

  it("status flags incremental discovery and says how to drive it through ai_beta_call", async () => {
    const meta = ["GetDocumentContext", "GetDomainTools", "ExecuteTool"].map((name) => ({ name, description: "", inputSchema: { type: "object" } }));
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: async () => fakeClient({ listTools: async () => ({ tools: meta }) }) });
    const status = await delegate.status();
    expect(status.available).toBe(true);
    expect(status.incrementalDiscovery).toBe(true);
    expect(status.note).toMatch(/GetDomainTools/);
    expect(status.note).toMatch(/ExecuteTool/);
    expect(status.note).toMatch(/Create, Style, Modify, Organize, Inspect, Document/);
    const flat = new IllustratorDelegate({ url: "u", token: "k", clientFactory: async () => fakeClient() });
    expect((await flat.status()).incrementalDiscovery).toBe(false);
  });
});

describe("IllustratorDelegate: the port range after 18412", () => {
  const port = (url: string) => Number(new URL(url).port);
  const json401 = () => new Response(UNAUTH_BODY, { status: 401, headers: { "content-type": "application/json" } });

  it("tries the next ports without the key when the default port is closed, and connects where an MCP server asks for a bearer token", async () => {
    const probed: { url: string; init: RequestInit | undefined }[] = [];
    const probeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      probed.push({ url, init });
      if (port(url) === 18413) return new Response("<html>hi</html>", { status: 200, headers: { "content-type": "text/html" } });
      if (port(url) === 18414) return json401();
      throw refused();
    }) as typeof fetch;
    const factory = vi.fn(async (url: string) => {
      if (port(url) === 18414) return fakeClient();
      throw refused();
    });
    const delegate = new IllustratorDelegate({ url: DEFAULT_ILLUSTRATOR_MCP_URL, token: "k", clientFactory: factory, probeFetch });

    const status = await delegate.status();

    expect(status.available).toBe(true);
    expect(status.url).toBe("http://localhost:18414/v1/mcp");
    expect(status.probedPorts).toEqual([18413, 18414]);
    for (const p of probed) {
      const headers = new Headers(p.init?.headers);
      expect(headers.has("authorization"), p.url).toBe(false);
    }
    // the found port is kept for the session
    await delegate.call("Export", undefined);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it("stops at the cap and names the ports it tried", async () => {
    const probeFetch = vi.fn(async () => { throw refused(); }) as unknown as typeof fetch;
    const delegate = new IllustratorDelegate({ url: DEFAULT_ILLUSTRATOR_MCP_URL, token: "k", clientFactory: async () => { throw refused(); }, probeFetch });
    const text = await message(delegate.call("Export", undefined));
    expect(text).toMatch(/18413 to 18416/);
    expect(probeFetch).toHaveBeenCalledTimes(4);
  });

  it("does not scan when the URL was set by hand", async () => {
    const probeFetch = vi.fn(async () => json401()) as unknown as typeof fetch;
    const delegate = new IllustratorDelegate({ url: "http://localhost:19000/v1/mcp", token: "k", clientFactory: async () => { throw refused(); }, probeFetch });
    expect(await kindOf(delegate.call("Export", undefined))).toBe("unreachable");
    expect(probeFetch).not.toHaveBeenCalled();
  });

  it("a key rejected on a found port says which port", async () => {
    const probeFetch = (async (input: string | URL | Request) => (port(String(input)) === 18413 ? json401() : Promise.reject(refused()))) as typeof fetch;
    const delegate = new IllustratorDelegate({
      url: DEFAULT_ILLUSTRATOR_MCP_URL,
      token: "k",
      clientFactory: async (url) => { throw port(url) === 18413 ? httpError(401, UNAUTH_BODY) : refused(); },
      probeFetch,
    });
    expect(await kindOf(delegate.call("Export", undefined))).toBe("unauthorized");
    expect(await message(delegate.call("Export", undefined))).toMatch(/18413/);
  });
});

describe("IllustratorDelegate: failures on a live connection", () => {
  const resetDuringCall = (): Error => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });

  it("an HTTP error on a cached connection drops it, so the next call dials again", async () => {
    let first = true;
    const factory = vi.fn(async () => fakeClient({ callTool: async () => { if (first) { first = false; throw httpError(500, "internal"); } return { content: [{ type: "text" as const, text: "ok" }] }; } }));
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: factory });
    expect(await kindOf(delegate.call("Export", undefined))).toBe("other");
    expect((await delegate.call("Export", undefined)).content).toEqual([{ type: "text", text: "ok" }]);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it("a connection that drops during a call says the call may have run, not that nothing ran, and dials again next time", async () => {
    let first = true;
    const factory = vi.fn(async () => fakeClient({ callTool: async () => { if (first) { first = false; throw resetDuringCall(); } return { content: [] }; } }));
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: factory });
    expect(await kindOf(delegate.call("Export", undefined))).toBe("unreachable");
    first = true;
    const text = await message(delegate.call("Export", undefined));
    expect(text).toMatch(/may have run/);
    expect(text).toMatch(/undo/i);
    expect(text).not.toMatch(/nothing ran/i);
    expect(text).not.toMatch(/ports/);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it("a JSON-RPC error on a cached connection keeps it", async () => {
    const factory = vi.fn(async () => fakeClient({ callTool: async () => { throw new McpError(-32603, "internal"); } }));
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: factory });
    await kindOf(delegate.call("Export", undefined));
    await kindOf(delegate.call("Export", undefined));
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("a 403 is reported with its own status", async () => {
    expect(await message(failing(httpError(403, "forbidden")).call("Export", undefined))).toMatch(/HTTP 403/);
  });

  it("the echoed tool name is one line, capped and redacted", async () => {
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: async () => fakeClient({ callTool: async () => { throw new McpError(-32601, "no"); } }) });
    const text = await message(delegate.call("Bad\nName" + "x".repeat(500) + " ilst_" + "b".repeat(64), undefined));
    expect(text).not.toMatch(/\n/);
    expect(text).not.toMatch(/ilst_b/);
    expect(text.length).toBeLessThan(400);
  });

  it("a Retry-After is forgotten once a later answer succeeds", async () => {
    let hooks: DelegateClientHooks | undefined;
    let step = 0;
    const delegate = new IllustratorDelegate({
      url: "u",
      token: "k",
      clientFactory: async (_u, _t, h) => {
        hooks = h;
        return fakeClient({
          callTool: async () => {
            step += 1;
            if (step === 1) { hooks?.onResponse(429, new Headers({ "retry-after": "7" })); throw httpError(429, "rate limit"); }
            if (step === 2) { hooks?.onResponse(200, new Headers()); return { content: [] }; }
            throw new McpError(-32000, "Rate limit exceeded");
          },
        });
      },
    });
    expect(await message(delegate.call("A", undefined))).toMatch(/\b7 s\b/);
    await delegate.call("A", undefined);
    expect(await message(delegate.call("A", undefined))).toMatch(/a few seconds/);
  });
});

describe("IllustratorDelegate: the port range, limits", () => {
  const port = (url: string) => Number(new URL(url).port);
  const json401 = () => new Response(UNAUTH_BODY, { status: 401, headers: { "content-type": "application/json" } });

  it("a port that answers 200 with JSON-RPC and no auth is not trusted with the key", async () => {
    const probeFetch = (async (input: string | URL | Request) =>
      port(String(input)) === 18413 ? new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { status: 200, headers: { "content-type": "application/json" } }) : Promise.reject(refused())) as typeof fetch;
    const factory = vi.fn(async (_url: string) => { throw refused(); });
    const delegate = new IllustratorDelegate({ url: DEFAULT_ILLUSTRATOR_MCP_URL, token: "k", clientFactory: factory, probeFetch });
    expect(await kindOf(delegate.call("Export", undefined))).toBe("unreachable");
    expect(factory.mock.calls.every(([url]) => port(url) === 18412)).toBe(true);
  });

  it("scans when the default port is held by something that is not an MCP server", async () => {
    const probeFetch = (async (input: string | URL | Request) => (port(String(input)) === 18413 ? json401() : Promise.reject(refused()))) as typeof fetch;
    const factory = vi.fn(async (url: string) => {
      if (port(url) === 18413) return fakeClient();
      throw new StreamableHTTPError(-1, "Unexpected content type: text/html");
    });
    const delegate = new IllustratorDelegate({ url: DEFAULT_ILLUSTRATOR_MCP_URL, token: "k", clientFactory: factory, probeFetch });
    const status = await delegate.status();
    expect(status.available).toBe(true);
    expect(status.url).toBe("http://localhost:18413/v1/mcp");
  });
});

describe("IllustratorDelegate: Illustrator closed while a connection is cached", () => {
  // Adobe's server answers every request with `connection: close`, so a cached client opens a new
  // TCP connection per call: a closed Illustrator shows up as ECONNREFUSED on a cached client too.
  it("a refused connection on a cached client says nothing ran, not that the call may have run", async () => {
    let first = true;
    const factory = vi.fn(async () => fakeClient({ callTool: async () => { if (first) { first = false; throw refused(); } return { content: [] }; } }));
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: factory });
    expect(await kindOf(delegate.call("Export", undefined))).toBe("unreachable");
    first = true;
    const text = await message(delegate.call("Export", undefined));
    expect(text).toMatch(/nothing ran/i);
    expect(text).not.toMatch(/may have run|undo/i);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it("status and listTools never say the call may have run, whatever dropped", async () => {
    const reset = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: async () => fakeClient({ listTools: async () => { throw reset; } }) });
    const status = await delegate.status();
    expect(status.reason).toBe("unreachable");
    expect(status.message).not.toMatch(/may have run|undo/i);
    expect(await message(delegate.listTools())).not.toMatch(/may have run|undo/i);
  });
});

describe("IllustratorDelegate: wording on a cached connection, limits", () => {
  it("a refused call on a port the scan found does not repeat the scan's ports", async () => {
    const port = (url: string) => Number(new URL(url).port);
    const probeFetch = (async (input: string | URL | Request) =>
      port(String(input)) === 18414 ? new Response(UNAUTH_BODY, { status: 401, headers: { "content-type": "application/json" } }) : Promise.reject(refused())) as typeof fetch;
    let calls = 0;
    const factory = vi.fn(async (url: string) => {
      if (port(url) !== 18414) throw refused();
      return fakeClient({ callTool: async () => { calls += 1; if (calls === 1) return { content: [] }; throw refused(); } });
    });
    const delegate = new IllustratorDelegate({ url: DEFAULT_ILLUSTRATOR_MCP_URL, token: "k", clientFactory: factory, probeFetch });
    await delegate.call("Export", undefined);
    const text = await message(delegate.call("Export", undefined));
    expect(text).toMatch(/18414/);
    expect(text).not.toMatch(/ports/);
    expect(text).toMatch(/nothing ran/i);
  });

  it("a timeout during status or listTools never says the call may have run", async () => {
    const delegate = new IllustratorDelegate({ url: "u", token: "k", clientFactory: async () => fakeClient({ listTools: async () => { throw new McpError(-32001, "Request timed out"); } }) });
    const status = await delegate.status();
    expect(status.reason).toBe("timeout");
    expect(status.message).not.toMatch(/may have run|undo/i);
    expect(status.message).toMatch(/nothing (ran|changed)/i);
    expect(await message(delegate.listTools())).not.toMatch(/may have run|undo/i);
  });
});
