/**
 * Delegate lane for Illustrator: a thin MCP *client* to Adobe's official
 * built-in Illustrator MCP server (Streamable HTTP on localhost, Bearer key
 * auth). Illustrator 31 (the 2027 release) ships it, switched on from the
 * "MCP & Tools (beta)" preference pane; before that it lived in the Beta app
 * only. It complements our os-script lane — Adobe's server arranges, restyles,
 * analyzes and exports but cannot draw new art or save a .ai, which is exactly
 * what the os-script lane does.
 *
 * We do not mirror Adobe's tools (their names and schemas are unpublished, and
 * the set depends on the Illustrator build and its feature flags); instead we
 * discover them at runtime and pass calls through. The connection is lazy —
 * Illustrator opens and closes independently of this server, so we connect on
 * first use and degrade to a clear, actionable error when it is not reachable.
 *
 * Every failure is classified (`classifyDelegateError`) so the error says what
 * happened and what to do next: Illustrator not running, a rejected key, something
 * else at the address, a tool this build does not have, a paused server, a rate
 * limit, a timeout. The shapes of the first four were recorded live against
 * Illustrator 31.0.1 (spike 16, section 4); the paused and rate-limit shapes come
 * from the server's own strings and are tested in code only.
 *
 * Adobe's server picks its port from a range starting at 18412 and moves on when
 * a port is taken (spike 16). When the configured URL is the default and that port
 * does not answer, the delegate probes the next few ports *without the key* (an
 * unauthenticated `initialize`; Illustrator answers it with a JSON-RPC 401 that
 * asks for a bearer token) and connects where such a server answers. A URL set by
 * hand is never widened.
 *
 * The Bearer key is a capability key to the user's local Illustrator. It is held
 * privately here, never logged, never put in an error message, and never sent to
 * the model.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { DEFAULT_ILLUSTRATOR_MCP_URL } from "../config.js";
import { log } from "../logging.js";
import { oneLine, redactKnown } from "../tools/echo.js";
import { SERVER_VERSION } from "../version.js";

export interface DelegateToolInfo {
  name: string;
  description?: string;
  /** JSON Schema for the tool arguments, passed through from Adobe verbatim. */
  inputSchema?: unknown;
}

/** The subset of an MCP client this delegate needs — injectable for tests. */
export interface DelegateClient {
  listTools(): Promise<{ tools: { name: string; description?: string; inputSchema?: unknown }[] }>;
  callTool(args: { name: string; arguments?: Record<string, unknown> }): Promise<CallToolResult>;
  close(): Promise<void>;
}

/** What the transport tells the delegate about each HTTP answer (the SDK's errors keep only the status and body). */
export interface DelegateClientHooks {
  onResponse(status: number, headers: Headers): void;
}

export type DelegateClientFactory = (url: string, token: string, hooks: DelegateClientHooks) => Promise<DelegateClient>;

/** Why a delegate call failed; each kind has its own "what to do next". */
export type DelegateErrorKind =
  | "unreachable" // nothing listens at the address: Illustrator is closed or the server is off
  | "unauthorized" // HTTP 401/403: the key is stale or the other app's
  | "not-mcp" // something answers, but not an MCP server
  | "tool-missing" // JSON-RPC -32601: this build has no tool of that name
  | "paused" // the server says it is paused (its own error text)
  | "rate-limited" // HTTP 429, or an error naming the per-tool rate limit
  | "timeout" // JSON-RPC -32001: the call may have run
  | "other";

/** A delegate failure the tool layer turns into an actionable error. */
export class DelegateError extends Error {
  constructor(
    readonly kind: DelegateErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "DelegateError";
  }
}

/** A transport-level failure (unreachable, unauthorized, not-mcp): the name callers knew before the kinds existed. */
export class DelegateUnavailableError extends DelegateError {
  constructor(kind: DelegateErrorKind, message: string) {
    super(kind, message);
    this.name = "DelegateUnavailableError";
  }
}

const TRANSPORT_KINDS: ReadonlySet<DelegateErrorKind> = new Set(["unreachable", "unauthorized", "not-mcp"]);

export interface IllustratorDelegateOptions {
  url: string;
  token: string;
  /** Injectable for tests; defaults to a real Streamable-HTTP MCP client. */
  clientFactory?: DelegateClientFactory;
  /** The fetch used for the key-free port probes; defaults to the global fetch. */
  probeFetch?: typeof fetch;
  /** How many ports after the default one to probe when it does not answer (0 turns the scan off). */
  fallbackPorts?: number;
  /** Per-port probe timeout. */
  probeTimeoutMs?: number;
}

export const DEFAULT_FALLBACK_PORTS = 4;
const DEFAULT_PROBE_TIMEOUT_MS = 1500;
const DETAIL_LIMIT = 200;

/** The three meta-tools of Adobe's incremental discovery mode (spike 16, section 4). */
export const INCREMENTAL_DISCOVERY_TOOLS = ["GetDocumentContext", "GetDomainTools", "ExecuteTool"] as const;
export const INCREMENTAL_DISCOVERY_NOTE =
  "This Illustrator build uses incremental discovery: the list holds the three meta-tools GetDocumentContext, GetDomainTools " +
  "and ExecuteTool in place of the flat tool set. Through ai_beta_call, run GetDomainTools for one domain " +
  "(Create, Style, Modify, Organize, Inspect, Document) to list its tools, then run each of them through ExecuteTool; " +
  "the two tools' own input schemas, from ai_beta_list_tools, say how. Not seen live: every Illustrator build checked so far listed the flat set.";

const CONNECT_CODES = /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT)$/;
/** Codes that mean no connection was made at all, so nothing reached the server, in either phase. */
const REFUSED_CODES = /^(ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/;
const CONNECT_TEXT = /fetch failed|socket hang up|aborted|connection closed|network error|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH/i;

export interface DelegateFailure {
  kind: DelegateErrorKind;
  /** A short, redacted detail for the "other" and "not-mcp" kinds. */
  detail?: string;
  /** For "unreachable": no connection was made at all, so nothing reached the server. */
  refused?: boolean;
}

/** A short, one-line, redacted excerpt of text a server returned. */
function short(text: string): string {
  const clean = oneLine(redactKnown(text)).trim();
  return clean.length > DETAIL_LIMIT ? clean.slice(0, DETAIL_LIMIT - 1) + "…" : clean;
}

const NAME_LIMIT = 80;
function shortName(text: string): string {
  const clean = oneLine(redactKnown(text)).trim();
  return clean.length > NAME_LIMIT ? clean.slice(0, NAME_LIMIT - 1) + "…" : clean;
}

function* causes(error: unknown): Generator<unknown> {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    yield current;
    const agg = (current as { errors?: unknown }).errors;
    if (Array.isArray(agg)) for (const e of agg) yield* causes(e);
    current = (current as { cause?: unknown }).cause;
  }
}

/** Sort a failure from the SDK client into a kind. Pure, so the tool and installer texts can share it. */
export function classifyDelegateError(error: unknown): DelegateFailure {
  if (error instanceof StreamableHTTPError) {
    const code = error.code;
    if (code === 401 || code === 403) return { kind: "unauthorized", detail: `HTTP ${code}` };
    if (code === 429) return { kind: "rate-limited" };
    if (code === -1) return { kind: "not-mcp", detail: "not an MCP answer" };
    if (code === 404 || code === 405 || code === 415) return { kind: "not-mcp", detail: `HTTP ${code}` };
    return { kind: "other", detail: `HTTP ${code}` };
  }
  if (error instanceof McpError) {
    const text = error.message;
    if (error.code === -32601) return { kind: "tool-missing" };
    if (error.code === -32001) return { kind: "timeout" };
    if (/connection closed/i.test(text)) return { kind: "unreachable" };
    if (/paused/i.test(text)) return { kind: "paused" };
    if (/rate.?limit/i.test(text)) return { kind: "rate-limited" };
    if (/unauthori[sz]ed|bearer token/i.test(text)) return { kind: "unauthorized" };
    return { kind: "other", detail: short(text) };
  }
  // Codes on any cause first (the outer error of a Node fetch failure says only "fetch failed"), then text.
  const chain = [...causes(error)];
  for (const e of chain) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && CONNECT_CODES.test(code)) return { kind: "unreachable", refused: REFUSED_CODES.test(code) };
  }
  for (const e of chain) {
    const name = (e as { name?: unknown }).name;
    if (name === "AbortError" || name === "TimeoutError") return { kind: "unreachable" };
    const message = (e as { message?: unknown }).message;
    if (typeof message === "string" && CONNECT_TEXT.test(message)) return { kind: "unreachable", refused: /ECONNREFUSED|EHOSTUNREACH/i.test(message) };
  }
  return { kind: "other", detail: short(error instanceof Error ? error.message : String(error)) };
}

interface MessageContext {
  url: string;
  /**
   * "connect": the call never reached Illustrator; "call": a tool call on a live connection failed, so
   * it may have run; "read": a read (status, tools/list) on a live connection failed, which changed nothing.
   */
  phase?: "connect" | "call" | "read";
  tool?: string;
  detail?: string;
  retryAfterSeconds?: number;
  probedPorts?: readonly number[];
}

const PANE = "Illustrator's MCP & Tools (beta) pane";

/** The text for a failure: what happened, then what to do next. Never carries the key or Adobe's raw body text. */
export function delegateErrorMessage(kind: DelegateErrorKind, ctx: MessageContext): string {
  switch (kind) {
    case "unreachable": {
      if (ctx.phase === "call")
        return (
          `The connection to Illustrator's MCP server at ${ctx.url} dropped during the call. It may have run: each call is one undo ` +
          "entry in Illustrator, so check the document (Edit > Undo names the entry) and call again only if the change is missing. " +
          "If Illustrator was closed, open it again; the next call reconnects."
        );
      const scanned =
        ctx.phase !== "read" && ctx.probedPorts !== undefined && ctx.probedPorts.length > 0
          ? ` No server answered on ports ${ctx.probedPorts[0]} to ${ctx.probedPorts[ctx.probedPorts.length - 1]} either.`
          : "";
      return (
        `Illustrator's MCP server is not answering at ${ctx.url}.${scanned} Open Illustrator 31 or later with a document and turn ` +
        "the server on in its MCP & Tools (beta) preferences; it runs only while Illustrator is open. Nothing ran."
      );
    }
    case "unauthorized":
      return (
        `Illustrator's MCP server at ${ctx.url} rejected the key (${ctx.detail ?? "unauthorized"}). Copy the current key from ${PANE} and run ` +
        "`npm run install-cc` (or set BRAINFERNO_MCP_ILLUSTRATOR_KEY): regenerating the key in Illustrator invalidates the old one, " +
        "and the release app and Illustrator (Beta) each have their own. Nothing ran."
      );
    case "not-mcp":
      return (
        `Something other than Illustrator's MCP server answers at ${ctx.url} (${ctx.detail ?? "not an MCP answer"}). Check ` +
        "`illustratorUrl` in ~/.brainferno-mcp-bridge/config.json, or BRAINFERNO_MCP_ILLUSTRATOR_URL, against the address shown in " +
        `${PANE}. Nothing ran.`
      );
    case "tool-missing":
      return (
        `Adobe's Illustrator MCP server has no tool named "${shortName(ctx.tool ?? "?")}" on this build. Run ai_beta_list_tools for the ` +
        "current names; the set depends on the Illustrator build and its flags. Nothing ran."
      );
    case "paused":
      return `Adobe's Illustrator MCP server reports that it is paused. Resume it in ${PANE}, then call again. Nothing ran.`;
    case "rate-limited": {
      const wait = ctx.retryAfterSeconds !== undefined ? `${ctx.retryAfterSeconds} s` : "a few seconds";
      return `Adobe's Illustrator MCP server is rate-limiting this tool. Wait ${wait} and call it again. Nothing ran.`;
    }
    case "timeout":
      if (ctx.phase === "read")
        return (
          "Adobe's Illustrator MCP server did not answer in time. Nothing changed: this was a read. Illustrator may be busy or " +
          "showing a dialog; check it and try again."
        );
      return (
        "The call to Adobe's Illustrator MCP server timed out. It may have run: each call is one undo entry in Illustrator, so " +
        "check the document (Edit > Undo names the entry) and call again only if the change is missing."
      );
    case "other":
      return (
        `Adobe's Illustrator MCP server returned an error (${ctx.detail ?? "no detail"}). Check Illustrator (an open dialog or a ` +
        "modal state can block it) and try again."
      );
  }
}

export interface DelegateStatus {
  available: boolean;
  /** The address in use: the configured one, or the port the scan found. */
  url: string;
  toolCount?: number;
  /** True when the list holds Adobe's three discovery meta-tools in place of the flat set. */
  incrementalDiscovery?: boolean;
  note?: string;
  reason?: DelegateErrorKind;
  message?: string;
  /** The ports probed after the default one, when a scan ran. */
  probedPorts?: number[];
}

export class IllustratorDelegate {
  private client: DelegateClient | undefined;
  private connecting: Promise<DelegateClient> | undefined;
  /** The address a port scan found; undefined while the configured one is in use. */
  private resolvedUrl: string | undefined;
  private probedPorts: number[] = [];
  private lastRetryAfter: number | undefined;
  private readonly hooks: DelegateClientHooks = {
    onResponse: (status, headers) => {
      if (status < 400) {
        this.lastRetryAfter = undefined;
        return;
      }
      if (status !== 429) return;
      const n = Number(headers.get("retry-after"));
      this.lastRetryAfter = Number.isFinite(n) && n > 0 ? Math.ceil(n) : undefined;
    },
  };

  constructor(private readonly options: IllustratorDelegateOptions) {}

  /** The address in use. */
  get url(): string {
    return this.resolvedUrl ?? this.options.url;
  }

  private async connect(): Promise<DelegateClient> {
    if (this.client !== undefined) return this.client;
    if (this.connecting !== undefined) return this.connecting;

    this.connecting = this.dial().then(
      (client) => {
        this.client = client;
        this.connecting = undefined;
        return client;
      },
      (error: unknown) => {
        this.connecting = undefined;
        throw error;
      },
    );
    return this.connecting;
  }

  /** Connect at the address in use; on a closed default port, scan the next ports and connect where a server answers. */
  private async dial(): Promise<DelegateClient> {
    const factory = this.options.clientFactory ?? defaultClientFactory;
    const url = this.url;
    this.probedPorts = [];
    try {
      return await factory(url, this.options.token, this.hooks);
    } catch (error) {
      const failure = classifyDelegateError(error);
      const scanWorthy = failure.kind === "unreachable" || failure.kind === "not-mcp";
      if (scanWorthy && this.resolvedUrl === undefined && this.options.url === DEFAULT_ILLUSTRATOR_MCP_URL) {
        const found = await this.scanPorts();
        if (found !== undefined) {
          try {
            const client = await factory(found, this.options.token, this.hooks);
            this.resolvedUrl = found;
            return client;
          } catch (second) {
            throw this.fail(classifyDelegateError(second), { url: found, phase: "connect" });
          }
        }
      }
      throw this.fail(failure, { url, phase: "connect" });
    }
  }

  /**
   * Probe the ports after the configured one with an unauthenticated `initialize`: the key never
   * goes to an address that has not answered as Illustrator's server, which is a 401 with a
   * JSON-RPC body asking for a bearer token (seen live on 31.0.1). A server that answers
   * without asking for a key is not trusted with ours.
   */
  private async scanPorts(): Promise<string | undefined> {
    const count = this.options.fallbackPorts ?? DEFAULT_FALLBACK_PORTS;
    const probe = this.options.probeFetch ?? fetch;
    const timeoutMs = this.options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const base = new URL(this.options.url);
    const basePort = Number(base.port);
    if (count <= 0 || !Number.isInteger(basePort)) return undefined;
    for (let port = basePort + 1; port <= basePort + count; port++) {
      const candidate = new URL(base);
      candidate.port = String(port);
      this.probedPorts.push(port);
      try {
        const response = await probe(candidate.toString(), {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "brainferno-mcp-bridge-probe", version: SERVER_VERSION } },
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const body = await response.text().catch(() => "");
        if (response.status === 401 && /"jsonrpc"/.test(body) && /bearer token|unauthori[sz]ed/i.test(body)) {
          log.info(`illustrator delegate: the default port did not answer; a server answers on port ${port}`);
          return candidate.toString();
        }
      } catch {
        // closed, or not answering in time: try the next one
      }
    }
    return undefined;
  }

  /**
   * Build the error for a failure, dropping the connection first when the transport is at fault:
   * a transport kind in either phase, or any HTTP-level error on a live connection (a stale
   * session, a restarted server). A JSON-RPC error from a live connection keeps it.
   */
  private fail(failure: DelegateFailure, ctx: Omit<MessageContext, "detail">, httpLevel = false): DelegateError {
    const transport = TRANSPORT_KINDS.has(failure.kind);
    if (transport || httpLevel) this.reset(failure.kind === "unreachable");
    // Adobe's server answers with `connection: close`, so a cached client opens a new TCP connection per
    // request: a closed Illustrator shows up as a refused connection on a live client too, and nothing ran.
    const dialing = (ctx.phase ?? "connect") === "connect";
    if (ctx.phase === "call" && failure.refused) ctx = { ...ctx, phase: "connect" };
    log.warn(`illustrator delegate: ${failure.kind} (${ctx.phase ?? "connect"})`);
    const retryAfter = failure.kind === "rate-limited" ? this.lastRetryAfter : undefined;
    if (failure.kind === "rate-limited") this.lastRetryAfter = undefined;
    const message = delegateErrorMessage(failure.kind, {
      ...ctx,
      detail: failure.detail,
      retryAfterSeconds: retryAfter,
      probedPorts: failure.kind === "unreachable" && dialing ? this.probedPorts : undefined,
    });
    return transport ? new DelegateUnavailableError(failure.kind, message) : new DelegateError(failure.kind, message);
  }

  /** Drop the cached client so the next call reconnects; after a closed port, forget the found address too. */
  private reset(forgetAddress = false): void {
    const client = this.client;
    this.client = undefined;
    if (forgetAddress) this.resolvedUrl = undefined;
    if (client !== undefined) void client.close().catch(() => {});
  }

  /** A failure from a live connection (the connect phase already threw a DelegateError). */
  private rethrow(error: unknown, phase: "call" | "read", tool?: string): never {
    if (error instanceof DelegateError) throw error;
    throw this.fail(classifyDelegateError(error), { url: this.url, phase, tool }, error instanceof StreamableHTTPError);
  }

  /** Reachability probe — never throws; safe as the agent's first diagnostic. */
  async status(): Promise<DelegateStatus> {
    try {
      const client = await this.connect();
      const { tools } = await client.listTools();
      const names = new Set(tools.map((t) => t.name));
      const incremental = INCREMENTAL_DISCOVERY_TOOLS.every((name) => names.has(name));
      return {
        available: true,
        url: this.url,
        toolCount: tools.length,
        incrementalDiscovery: incremental,
        ...(incremental ? { note: INCREMENTAL_DISCOVERY_NOTE } : {}),
        ...(this.probedPorts.length > 0 ? { probedPorts: [...this.probedPorts] } : {}),
      };
    } catch (error) {
      const failure =
        error instanceof DelegateError ? error : this.fail(classifyDelegateError(error), { url: this.url, phase: "read" }, error instanceof StreamableHTTPError);
      return {
        available: false,
        url: this.url,
        reason: failure.kind,
        message: failure.message,
        ...(this.probedPorts.length > 0 ? { probedPorts: [...this.probedPorts] } : {}),
      };
    }
  }

  /** Discover Adobe's tool surface (names + descriptions). */
  async listTools(): Promise<DelegateToolInfo[]> {
    try {
      const client = await this.connect();
      const { tools } = await client.listTools();
      return tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }));
    } catch (error) {
      return this.rethrow(error, "read");
    }
  }

  /** Forward a named call to Adobe's server and return its result verbatim. */
  async call(name: string, args: Record<string, unknown> | undefined): Promise<CallToolResult> {
    try {
      const client = await this.connect();
      return await client.callTool({ name, arguments: args ?? {} });
    } catch (error) {
      return this.rethrow(error, "call", name);
    }
  }

  async close(): Promise<void> {
    this.reset();
  }
}

async function defaultClientFactory(url: string, token: string, hooks: DelegateClientHooks): Promise<DelegateClient> {
  const client = new Client({ name: "brainferno-mcp-bridge-illustrator-delegate", version: SERVER_VERSION });
  // Static per-install key: goes in requestInit.headers, NOT an authProvider. The fetch wrapper
  // hands each answer's status and headers to the delegate (the SDK's errors drop the headers,
  // and a 429's Retry-After is the one worth keeping).
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      hooks.onResponse(response.status, response.headers);
      return response;
    },
  });
  await client.connect(transport);
  return {
    listTools: () => client.listTools(),
    callTool: (args) => client.callTool(args) as Promise<CallToolResult>,
    close: () => client.close(),
  };
}
