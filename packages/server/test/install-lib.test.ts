import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createServer } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { INSTALLABLE_APPS, parseApps } from "../src/config.js";
import { ameIniTargets, appsNeed, carryEnv, checkIllustratorKey, defaultInstallMode, envFromMcpGet, extractIllustratorKey, extractIllustratorUrl, finderCopyScript, findIllustratorApps, firewallCommands, mcpAddCommands, mcpEntryExists, mergeUserConfig, parseClients, pickApps, platformPaths, registerWithClient, registrationPlans, resolvePanelsDir, rewriteAmeIni, AME_INI_SEED } from "../src/install/lib.js";

describe("installer: Illustrator key", () => {
  it("accepts a bare key or the whole claude mcp add line", () => {
    const line = 'claude mcp add --transport http --header "Authorization: Bearer ilst_AbC123-xyz" --scope user illustrator http://localhost:18412/v1/mcp';
    expect(extractIllustratorKey(line)).toBe("ilst_AbC123-xyz");
    expect(extractIllustratorKey("  ilst_AbC123-xyz ")).toBe("ilst_AbC123-xyz");
    expect(extractIllustratorKey("nope")).toBeNull();
    expect(extractIllustratorKey("")).toBeNull();
    expect(extractIllustratorUrl(line)).toBe("http://localhost:18412/v1/mcp");
    expect(extractIllustratorUrl("ilst_x")).toBeNull();
  });

  it("stores and clears the key/url through the merge", () => {
    const c = mergeUserConfig({}, "local", { illustratorKey: "ilst_1", illustratorUrl: "http://localhost:1/mcp" });
    expect(c).toEqual({ illustratorKey: "ilst_1", illustratorUrl: "http://localhost:1/mcp" });
    expect(mergeUserConfig(c, "local", { illustratorKey: null, illustratorUrl: null })).toEqual({});
    expect(mergeUserConfig(c, "local")).toEqual(c);
  });

  it("checks a key against an MCP endpoint", async () => {
    const server = createServer((req, res) => {
      if (req.headers.authorization !== "Bearer ilst_good") {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "illustrator-mcp", version: "1" } } }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1/mcp`;
    expect(await checkIllustratorKey(url, "ilst_good")).toEqual({ ok: true, serverName: "illustrator-mcp" });
    expect((await checkIllustratorKey(url, "ilst_bad")) as { reason: string }).toMatchObject({ ok: false, reason: "refused" });
    await new Promise<void>((r) => server.close(() => r()));
    expect((await checkIllustratorKey(url, "ilst_good")) as { reason: string }).toMatchObject({ ok: false, reason: "not-running" });
  });
});

describe("installer: choosing apps", () => {
  it("parses numbers, names, aliases and 'all'", () => {
    expect(pickApps("1,3", [])).toEqual(["photoshop", "premiere"]);
    expect(pickApps("2 5", [])).toEqual(["after_effects", "audition"]);
    expect(pickApps("all", [])).toEqual([...INSTALLABLE_APPS]);
    expect(pickApps("", ["audition"])).toEqual(["audition"]);
    expect(pickApps("ps, AE", [])).toEqual(["photoshop", "after_effects"]);
    expect(parseApps("ppro,ame")).toEqual(["premiere", "media_encoder"]);
    expect(() => parseApps("indesign")).toThrow(/Unknown app/);
  });

  it("stores a subset, drops the key when everything is chosen", () => {
    expect(mergeUserConfig({}, "local", { apps: ["photoshop", "after_effects"] })).toEqual({ enabledApps: ["photoshop", "after_effects"] });
    expect(mergeUserConfig({ enabledApps: ["audition"] }, "local", { apps: [...INSTALLABLE_APPS] })).toEqual({});
    expect(appsNeed(["photoshop"], "uxp")).toBe(true);
    expect(appsNeed(["photoshop"], "cep")).toBe(false);
    expect(appsNeed(["after_effects", "audition"], "cep")).toBe(true);
    expect(appsNeed(["illustrator"], "illustrator-key")).toBe(true);
  });
});

describe("installer pieces", () => {
  it("merges the mode into the user config without touching other keys", () => {
    const shared = mergeUserConfig({ illustratorKey: "k" }, "shared", { port: 7898, token: "t".repeat(20) });
    expect(shared).toEqual({ illustratorKey: "k", httpPort: 7898, httpHost: "0.0.0.0", httpToken: "t".repeat(20) });
    const keep = mergeUserConfig(shared, "shared");
    expect(keep.httpToken).toBe("t".repeat(20));
    const local = mergeUserConfig(shared, "local");
    expect(local).toEqual({ illustratorKey: "k" });
    expect(mergeUserConfig({}, "shared").httpToken?.length).toBeGreaterThan(20);
  });

  it("rewrites the Media Encoder ini for each mode and keeps the rest", () => {
    const ini = "# comment\r\n#ip = 127.0.0.1\r\nport = 8080\r\njob_history = 100\r\n";
    const local = rewriteAmeIni(ini, "local");
    expect(local).toBe("# comment\r\nip = 127.0.0.1\r\nport = 8080\r\njob_history = 100\r\n");
    expect(rewriteAmeIni(local, "shared")).toBe("# comment\r\n#ip = 127.0.0.1\r\nport = 8080\r\njob_history = 100\r\n");
    expect(rewriteAmeIni("port = 8080\n", "local")).toBe("ip = 127.0.0.1\nport = 8080\n");
  });

  it("builds firewall and registration commands per mode", () => {
    expect(firewallCommands("win32", "shared", 7898).at(-1)).toContain("localport=7898");
    expect(firewallCommands("win32", "local", 7898)).toHaveLength(1);
    expect(firewallCommands("darwin", "shared", 7898)).toEqual([]);
    const c = mcpAddCommands({ mode: "shared", distIndex: "C:/x/index.js", port: 7898, token: "tok", addresses: ["192.168.1.51"] });
    expect(c.local).toContain('node "C:/x/index.js"');
    expect(c.remote[0]).toBe('claude mcp add --scope user --transport http --header "Authorization: Bearer tok" brainferno-adobe-bridge http://192.168.1.51:7898/mcp');
    expect(mcpAddCommands({ mode: "local", distIndex: "i", port: 1, token: "", addresses: ["a"] }).remote).toEqual([]);
  });

  it("plans a registration per MCP client CLI", () => {
    const o = { mode: "local" as const, distIndex: "C:/x/index.js", port: 7898, token: "", addresses: [] };
    const plans = registrationPlans(o);
    expect(plans.map((p) => p.client)).toEqual(["claude", "codex", "gemini"]);

    const claude = plans[0]!;
    expect(claude.add).toEqual(["claude", "mcp", "add", "--scope", "user", "brainferno-adobe-bridge", "--", "node", "C:/x/index.js"]);
    expect(claude.removals).toContainEqual(["claude", "mcp", "remove", "--scope", "local", "adobe-cc"]);
    // The rename: the old "brainferno" entry goes in each scope, and so does a stale new-name one.
    for (const scope of ["user", "local"]) for (const name of ["brainferno", "brainferno-adobe-bridge"]) expect(claude.removals).toContainEqual(["claude", "mcp", "remove", "--scope", scope, name]);
    // Claude Code keeps blocking waits and inline previews: no env overrides.
    expect(claude.add.join(" ")).not.toContain("BRAINFERNO_MCP");

    const codex = plans[1]!;
    expect(codex.add).toEqual([
      "codex", "mcp", "add", "brainferno-adobe-bridge",
      "--env", "BRAINFERNO_MCP_DEFAULT_WAIT=false",
      "--env", "BRAINFERNO_MCP_PREVIEW=path",
      "--env", "BRAINFERNO_MCP_JOB_WAIT_SECONDS=50",
      "--", "node", "C:/x/index.js",
    ]);
    expect(codex.probe).toEqual(["codex", "--version"]);
    expect(codex.removals).toEqual([["codex", "mcp", "remove", "brainferno"], ["codex", "mcp", "remove", "adobe-cc"], ["codex", "mcp", "remove", "brainferno-adobe-bridge"]]);

    const gemini = plans[2]!;
    expect(gemini.add).toEqual(["gemini", "mcp", "add", "-s", "user", "-e", "BRAINFERNO_MCP_DEFAULT_WAIT=false", "brainferno-adobe-bridge", "node", "C:/x/index.js"]);
    for (const p of plans) expect(p.remoteLines).toEqual([]);
  });

  it("carries hand-added BRAINFERNO_MCP_* env from an old Claude Code entry into the new one", () => {
    const out = [
      "brainferno:",
      "  Scope: User config (available in all your projects)",
      "  Type: stdio",
      "  Command: node",
      "  Args: C:\\x\\index.js",
      "  Environment:",
      "    BRAINFERNO_MCP_ALLOW_RAW_SCRIPTS=after_effects",
      "    BRAINFERNO_MCP_EVAL_TIMEOUT_MS=a=b",
      "    OTHER_VAR=1",
      "",
      "To remove this server, run: claude mcp remove brainferno -s user",
    ].join("\r\n");
    expect(envFromMcpGet(out)).toEqual({ BRAINFERNO_MCP_ALLOW_RAW_SCRIPTS: "after_effects", BRAINFERNO_MCP_EVAL_TIMEOUT_MS: "a=b", OTHER_VAR: "1" });
    expect(envFromMcpGet("brainferno:\n  Environment:\n\nTo remove …")).toEqual({});
    // "Args: a=b" above the Environment block is not env.
    expect(envFromMcpGet("x:\n  Args: --k=v\n  Environment:\n")).toEqual({});

    const claude = registrationPlans({ mode: "local", distIndex: "C:/x/index.js", port: 7898, token: "", addresses: [] })[0]!;
    // Every name a removal retires is looked up first, in each scope.
    expect(claude.lookups).toContainEqual(["claude", "mcp", "get", "brainferno"]);
    expect(claude.lookups).toContainEqual(["claude", "mcp", "get", "brainferno-adobe-bridge"]);
    const { add, carried, dropped } = carryEnv(claude, { BRAINFERNO_MCP_ALLOW_RAW_SCRIPTS: "after_effects", OTHER_VAR: "1" });
    // The env goes after the name: `claude mcp add` (2.1.348) reads every argument after `-e` as
    // another KEY=value until the next flag, so `-e K=V <name>` fails with "Invalid environment
    // variable format: <name>" and nothing is registered (seen live on macOS, 2026-12-15).
    expect(add).toEqual(["claude", "mcp", "add", "--scope", "user", "brainferno-adobe-bridge", "-e", "BRAINFERNO_MCP_ALLOW_RAW_SCRIPTS=after_effects", "--", "node", "C:/x/index.js"]);
    expect(carried).toEqual(["BRAINFERNO_MCP_ALLOW_RAW_SCRIPTS"]);
    expect(dropped).toEqual(["OTHER_VAR"]);
    expect(carryEnv(claude, {}).add).toEqual(claude.add);
    // A value the Windows shell could read is not passed through it.
    expect(carryEnv(claude, { BRAINFERNO_MCP_X: "a&b", BRAINFERNO_MCP_Y: "after_effects,photoshop" })).toEqual({
      add: ["claude", "mcp", "add", "--scope", "user", "brainferno-adobe-bridge", "-e", "BRAINFERNO_MCP_Y=after_effects,photoshop", "--", "node", "C:/x/index.js"],
      carried: ["BRAINFERNO_MCP_Y"],
      dropped: ["BRAINFERNO_MCP_X"],
    });
    // Codex and Gemini get no carry-over.
    const codex = registrationPlans({ mode: "local", distIndex: "C:/x/index.js", port: 7898, token: "", addresses: [] })[1]!;
    expect(carryEnv(codex, { BRAINFERNO_MCP_Y: "1" })).toEqual({ add: codex.add, carried: [], dropped: ["BRAINFERNO_MCP_Y"] });
  });

  it("plans shared-mode connection lines per client, and filters by --clients", () => {
    const plans = registrationPlans({ mode: "shared", distIndex: "i", port: 7898, token: "tok", addresses: ["192.168.1.51", "10.0.0.9"] });
    const codex = plans.find((p) => p.client === "codex")!;
    expect(codex.remoteLines.join("\n")).toContain('url = "http://192.168.1.51:7898/mcp"');
    expect(codex.remoteLines.join("\n")).toContain('bearer_token_env_var = "BRAINFERNO_MCP_TOKEN"');
    expect(codex.remoteLines.join("\n")).toContain("http://10.0.0.9:7898/mcp");
    expect(codex.remoteLines).toContain("  [mcp_servers.brainferno-adobe-bridge]");
    const gemini = plans.find((p) => p.client === "gemini")!;
    expect(gemini.remoteLines.join("\n")).toContain('"httpUrl": "http://192.168.1.51:7898/mcp"');
    expect(gemini.remoteLines.join("\n")).toContain("Bearer tok");
    expect(gemini.remoteLines.join("\n")).toContain('"brainferno-adobe-bridge": { "httpUrl"');

    expect(registrationPlans({ mode: "local", distIndex: "i", port: 1, token: "", addresses: [], clients: ["codex"] }).map((p) => p.client)).toEqual(["codex"]);
    expect(parseClients("codex, gemini")).toEqual(["codex", "gemini"]);
    expect(() => parseClients("cursor")).toThrow(/Unknown MCP client/);
  });

  // Each platform's paths must come out identical whichever OS runs the test: the separators
  // below are the target platform's, not the host's.
  it("knows the Windows paths", () => {
    const w = platformPaths("win32", "C:\\Users\\x", "C:\\Users\\x\\AppData\\Roaming");
    expect(w.cepExtensionsDir).toBe("C:\\Users\\x\\AppData\\Roaming\\Adobe\\CEP\\extensions");
    expect(w.csxsDebugCommands).toHaveLength(4);
    expect(w.csxsDebugCommands[0]).toEqual(["reg", "add", "HKCU\\Software\\Adobe\\CSXS.11", "/v", "PlayerDebugMode", "/t", "REG_SZ", "/d", "1", "/f"]);
    // The ini sits beside the exe in Program Files.
    expect(w.ameIniCandidates[1]).toContain("\\Adobe\\Adobe Media Encoder 2026\\ame_webservice_config.ini");
    expect(w.ameIniCandidates[1]).not.toContain("/");
  });

  it("refuses a platform Adobe does not ship Creative Cloud for", () => {
    expect(() => platformPaths("unsupported" as NodeJS.Platform, "/home/x")).toThrow(/Windows and macOS only/);
  });

  it("knows the macOS paths", () => {
    const m = platformPaths("darwin", "/Users/x");
    expect(m.cepExtensionsDir).toBe("/Users/x/Library/Application Support/Adobe/CEP/extensions");
    expect(m.csxsDebugCommands[0]).toEqual(["defaults", "write", "com.adobe.CSXS.11", "PlayerDebugMode", "1"]);
    // Inside the app bundle's Resources, which is the only place the console reads it.
    expect(m.ameIniCandidates[1]).toBe("/Applications/Adobe Media Encoder 2026/Adobe Media Encoder 2026.app/Contents/Resources/ame_webservice_config.ini");
  });

  it("seeds a missing macOS ini and has Finder copy it into the bundle", () => {
    expect(rewriteAmeIni(AME_INI_SEED, "local")).toBe("ip = 127.0.0.1\nport = 8080\n");
    expect(rewriteAmeIni(AME_INI_SEED, "shared")).toBe("port = 8080\n");
    const script = finderCopyScript("/tmp/x y/ame_webservice_config.ini", '/Applications/Adobe Media Encoder 2026/Adobe Media Encoder 2026.app/Contents/Resources');
    expect(script).toBe('tell application "Finder" to duplicate file (POSIX file "/tmp/x y/ame_webservice_config.ini" as alias) to folder (POSIX file "/Applications/Adobe Media Encoder 2026/Adobe Media Encoder 2026.app/Contents/Resources" as alias) with replacing');
    expect(finderCopyScript('/a/"q"', "/b\\c")).toContain('\\"q\\"');
  });
});

describe("installer: which Illustrator the os-script lane drives", () => {
  // A stand-in /Applications with both bundles Adobe ships as "Adobe Illustrator.app".
  let apps: string;
  const ids: Record<string, string> = { "Adobe Illustrator 2026": "com.adobe.illustrator", "Adobe Illustrator (Beta)": "com.adobe.illustratorBeta" };
  const readId = (bundlePath: string) => ids[basename(dirname(bundlePath))] ?? null;

  beforeAll(() => {
    apps = mkdtempSync(join(tmpdir(), "ai-apps-"));
    for (const label of Object.keys(ids)) mkdirSync(join(apps, label, "Adobe Illustrator.app"), { recursive: true });
    mkdirSync(join(apps, "Adobe Photoshop 2026"), { recursive: true });
  });
  afterAll(() => rmSync(apps, { recursive: true, force: true }));

  it("is empty on Windows (COM ProgID picks the version there)", () => {
    expect(findIllustratorApps("win32", apps, readId)).toEqual([]);
  });

  it("lists both macOS bundles by id, release before Beta", () => {
    const found = findIllustratorApps("darwin", apps, readId);
    expect(found.map((i) => i.bundleId)).toEqual(["com.adobe.illustrator", "com.adobe.illustratorBeta"]);
    expect(found.map((i) => i.beta)).toEqual([false, true]);
    expect(found[0]!.label).toBe("Adobe Illustrator 2026");
    expect(found[0]!.path).toBe(join(apps, "Adobe Illustrator 2026", "Adobe Illustrator.app"));
  });

  it("skips folders with no readable bundle id, and a missing /Applications", () => {
    expect(findIllustratorApps("darwin", apps, () => null)).toEqual([]);
    expect(findIllustratorApps("darwin", join(apps, "nope"), readId)).toEqual([]);
  });

  it("stores and clears the pinned app through the merge", () => {
    const pinned = mergeUserConfig({}, "local", { illustratorApp: "com.adobe.illustratorBeta" });
    expect(pinned.illustratorApp).toBe("com.adobe.illustratorBeta");
    expect(mergeUserConfig(pinned, "local", { illustratorApp: null }).illustratorApp).toBeUndefined();
    expect(mergeUserConfig(pinned, "local", {}).illustratorApp).toBe("com.adobe.illustratorBeta");
  });
});

describe("installer: the lessons of the 2027 update (2026-12-15)", () => {
  it("tells a registered Claude Code entry from a missing one by `claude mcp get`", () => {
    // Present: exit 0 and the entry's heading. Missing: exit 1, "No MCP server named …".
    expect(mcpEntryExists(0, "brainferno-adobe-bridge:\n  Scope: User config\n  Type: stdio\n", "brainferno-adobe-bridge")).toBe(true);
    expect(mcpEntryExists(1, 'No MCP server named "brainferno-adobe-bridge". Run `claude mcp add` to add one.', "brainferno-adobe-bridge")).toBe(false);
    // A 0 exit with the wrong text (some other output) is not a registration either.
    expect(mcpEntryExists(0, "something else", "brainferno-adobe-bridge")).toBe(false);
  });

  it("prefers the workspace panels in a git checkout over a stale prepack copy", () => {
    // A checkout has packages/panel-cep beside packages/server; `npm pack` may have left a
    // gitignored packages/server/panels/ behind from an older version, which must not win.
    // Paths are built with the host's `join`, like the function does, so the test holds on Windows too.
    const repo = join(tmpdir(), "repo", "packages");
    const checkout = new Set([join(repo, "panel-cep", "CSXS", "manifest.xml"), join(repo, "server", "panels")]);
    expect(resolvePanelsDir(join(repo, "server"), (p) => checkout.has(p))).toBe(repo);
    // The stale copy alone (no workspace panel) is not what makes it a checkout.
    expect(resolvePanelsDir(join(repo, "server"), (p) => p === join(repo, "server", "panels"))).toBe(join(repo, "server", "panels"));
    // Installed from npm: only the panels/ copy inside the package exists.
    const pkg = join(tmpdir(), "node_modules", "brainferno-mcp-bridge");
    expect(resolvePanelsDir(pkg, (p) => p === join(pkg, "panels"))).toBe(join(pkg, "panels"));
    // Neither: fall back to the sibling folder, as before (the CEP step then reports the missing panel).
    expect(resolvePanelsDir(join(tmpdir(), "x", "server"), () => false)).toBe(join(tmpdir(), "x"));
  });

  it("writes the Media Encoder ini for every installed year, not just the first one found", () => {
    const m = platformPaths("darwin", "/Users/x");
    const mac = new Set([
      "/Applications/Adobe Media Encoder 2027/Adobe Media Encoder 2027.app/Contents/Resources",
      "/Applications/Adobe Media Encoder 2026/Adobe Media Encoder 2026.app/Contents/Resources",
      "/Applications/Adobe Media Encoder 2026/Adobe Media Encoder 2026.app/Contents/Resources/ame_webservice_config.ini",
    ]);
    // 2027 is installed with no ini (Adobe ships none on macOS): seed it. 2026 has one: rewrite it.
    expect(ameIniTargets(m.ameIniCandidates, "darwin", (p) => mac.has(p))).toEqual([
      { ini: m.ameIniCandidates[0], exists: false },
      { ini: m.ameIniCandidates[1], exists: true },
    ]);
    // Windows: Adobe ships the ini beside the exe, so only an existing ini is a target.
    const w = platformPaths("win32", "C:\\Users\\x", "C:\\Users\\x\\AppData\\Roaming");
    const win = new Set([w.ameIniCandidates[0]!.replace(/\\ame_webservice_config\.ini$/, ""), w.ameIniCandidates[1]!.replace(/\\ame_webservice_config\.ini$/, ""), w.ameIniCandidates[1]!]);
    expect(ameIniTargets(w.ameIniCandidates, "win32", (p) => win.has(p))).toEqual([{ ini: w.ameIniCandidates[1], exists: true }]);
    expect(ameIniTargets(m.ameIniCandidates, "darwin", () => false)).toEqual([]);
  });

  it("defaults the local-or-shared question to the mode the config already has", () => {
    // A re-run to paste a new Illustrator key must not switch shared mode off by default.
    expect(defaultInstallMode({})).toBe("local");
    expect(defaultInstallMode({ illustratorKey: "k" })).toBe("local");
    expect(defaultInstallMode({ httpPort: 7898, httpHost: "0.0.0.0", httpToken: "t" })).toBe("shared");
    expect(defaultInstallMode({ httpToken: "t" })).toBe("shared");
  });
});

describe("installer: the registration sequence, step by step", () => {
  const claude = registrationPlans({ mode: "local", distIndex: "C:/x/index.js", port: 7898, token: "", addresses: [], clients: ["claude"] })[0]!;
  const OLD_ENTRY = "brainferno-adobe-bridge:\n  Scope: User config\n  Type: stdio\n  Command: node\n  Args: C:/x/index.js\n  Environment:\n    BRAINFERNO_MCP_ALLOW_RAW_SCRIPTS=after_effects\n";
  const MISSING = (name: string) => `No MCP server named "${name}". Run \`claude mcp add\` to add one.`;
  /** A fake `claude` CLI: `get` answers from `entries`, `add` and `remove` change them, unless `addFails` says no. */
  function fakeCli(entries: Record<string, string>, addFails: (argv: string[]) => string | null = () => null) {
    const calls: string[][] = [];
    const run = (argv: string[]) => {
      calls.push(argv);
      const [, , verb] = argv;
      const name = argv[argv.length - 1]!;
      if (verb === "get") return name in entries ? { code: 0, out: entries[name]! } : { code: 1, out: MISSING(name) };
      if (verb === "remove") {
        if (!(name in entries)) return { code: 1, out: `No MCP server named "${name}" in ${argv[4]} scope` };
        delete entries[name];
        return { code: 0, out: `Removed MCP server ${name} from user config` };
      }
      if (verb === "add") {
        const refusal = addFails(argv);
        if (refusal) return { code: 1, out: refusal };
        const added = argv[argv.indexOf("user") + 1]!;
        if (added in entries) return { code: 1, out: `MCP server ${added} already exists in user config` };
        const env = argv.filter((a, i) => argv[i - 1] === "-e").map((a) => `    ${a}`).join("\n");
        entries[added] = `${added}:\n  Scope: User config\n  Type: stdio\n${env ? `  Environment:\n${env}\n` : ""}`;
        return { code: 0, out: `Added stdio MCP server ${added}` };
      }
      return { code: 1, out: `unknown ${argv.join(" ")}` };
    };
    return { run, calls, entries };
  }

  it("replaces the old entry and keeps its env when every step works", () => {
    const cli = fakeCli({ "brainferno-adobe-bridge": OLD_ENTRY });
    const r = registerWithClient(claude, cli.run);
    expect(r).toMatchObject({ registered: true, carried: ["BRAINFERNO_MCP_ALLOW_RAW_SCRIPTS"], kept: ["BRAINFERNO_MCP_ALLOW_RAW_SCRIPTS"], dropped: [] });
    expect(cli.entries["brainferno-adobe-bridge"]).toContain("BRAINFERNO_MCP_ALLOW_RAW_SCRIPTS=after_effects");
    // Lookups (three names), removals (three names in two scopes), one add, then the check.
    expect(cli.calls.map((c) => c[2])).toEqual([...Array(3).fill("get"), ...Array(6).fill("remove"), "add", "get"]);
    expect(cli.calls.at(-1)).toEqual(["claude", "mcp", "get", "brainferno-adobe-bridge"]);
  });

  it("registers without the env when the add with it fails, and says which env to add back", () => {
    // What 2.1.348 did with `-e K=V <name>`: the old entry is gone by then, so a plain add follows.
    const cli = fakeCli({ "brainferno-adobe-bridge": OLD_ENTRY }, (argv) => (argv.includes("-e") ? "Invalid environment variable format: brainferno-adobe-bridge" : null));
    const r = registerWithClient(claude, cli.run);
    expect(r).toMatchObject({ registered: true, carried: ["BRAINFERNO_MCP_ALLOW_RAW_SCRIPTS"], kept: [] });
    expect(r.detail).toContain("Invalid environment variable format");
    expect(cli.entries["brainferno-adobe-bridge"]).not.toContain("BRAINFERNO_MCP");
    expect(cli.calls.filter((c) => c[2] === "add")).toHaveLength(2);
  });

  it("does not call it registered when `claude mcp get` finds nothing after the add", () => {
    const cli = fakeCli({});
    // An add that says yes but leaves nothing behind.
    const run = (argv: string[]) => (argv[2] === "add" ? { code: 0, out: "Added stdio MCP server brainferno-adobe-bridge" } : cli.run(argv));
    const r = registerWithClient(claude, run);
    expect(r.registered).toBe(false);
    expect(r.detail).toContain("No MCP server named");
  });

  it("reports a failed add as not registered, with the CLI's first line", () => {
    const cli = fakeCli({}, () => "claude: command failed\nmore detail");
    const r = registerWithClient(claude, cli.run);
    expect(r).toMatchObject({ registered: false, detail: "claude: command failed", carried: [], kept: [] });
  });

  it("skips the `get` check for clients without one (Codex, Gemini)", () => {
    const codex = registrationPlans({ mode: "local", distIndex: "i", port: 1, token: "", addresses: [], clients: ["codex"] })[0]!;
    const calls: string[][] = [];
    const r = registerWithClient(codex, (argv) => { calls.push(argv); return { code: 0, out: "" }; });
    expect(r.registered).toBe(true);
    expect(calls.some((c) => c[2] === "get")).toBe(false);
  });
});
