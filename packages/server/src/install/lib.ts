import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { dirname, join, posix, win32 } from "node:path";

import { existsSync, readdirSync } from "node:fs";

import { INSTALLABLE_APPS, parseApps, type InstallableApp, type UserConfigFile } from "../config.js";
import { SERVER_VERSION } from "../version.js";

export interface AppChoice {
  id: InstallableApp;
  label: string;
  /** Regex on the install folder name (Program Files\Adobe on Windows, /Applications on macOS). */
  folder: RegExp;
  /** What the installer has to set up for it. */
  needs: ("cep" | "uxp" | "illustrator-key" | "ame-ini")[];
}

export const APP_CHOICES: readonly AppChoice[] = [
  { id: "photoshop", label: "Photoshop", folder: /^Adobe Photoshop/i, needs: ["uxp"] },
  { id: "after_effects", label: "After Effects", folder: /^Adobe After Effects/i, needs: ["cep"] },
  { id: "premiere", label: "Premiere Pro", folder: /^Adobe Premiere Pro/i, needs: ["uxp"] },
  { id: "illustrator", label: "Illustrator", folder: /^Adobe Illustrator/i, needs: ["illustrator-key"] },
  { id: "audition", label: "Audition", folder: /^Adobe Audition/i, needs: ["cep"] },
  { id: "media_encoder", label: "Media Encoder", folder: /^Adobe Media Encoder/i, needs: ["ame-ini"] },
];

/** Which of the six are installed, judged by their app folders. */
export function detectInstalledApps(platform: NodeJS.Platform = process.platform): InstallableApp[] {
  const root = platform === "win32" ? join(process.env["ProgramFiles"] ?? "C:\\Program Files", "Adobe") : platform === "darwin" ? "/Applications" : "";
  if (!root || !existsSync(root)) return [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  return APP_CHOICES.filter((c) => names.some((n) => c.folder.test(n))).map((c) => c.id);
}

/** "1,3,5", "1 3", "all", or app names → app ids (in canonical order). */
export function pickApps(answer: string, fallback: readonly InstallableApp[]): InstallableApp[] {
  const a = answer.trim().toLowerCase();
  if (a === "" ) return [...fallback];
  if (a === "all" || a === "*") return [...INSTALLABLE_APPS];
  if (/^[\d,\s]+$/.test(a)) {
    const idx = a.split(/[,\s]+/).filter(Boolean).map(Number);
    return APP_CHOICES.filter((_, i) => idx.includes(i + 1)).map((c) => c.id);
  }
  // Names like "ps, ae" — the config parser throws on unknown names.
  return parseApps(answer);
}

export function appsNeed(apps: readonly InstallableApp[], need: AppChoice["needs"][number]): boolean {
  return APP_CHOICES.some((c) => apps.includes(c.id) && c.needs.includes(need));
}

/**
 * Pure pieces of the installer, kept apart from the interactive CLI so they
 * can be unit-tested: config merging, the Media Encoder ini rewrite, the
 * firewall and registration command lines, and the per-platform paths.
 */

export type InstallMode = "local" | "shared";

/**
 * The mode a re-run offers by default: the one the config already has. A run made to paste a new
 * Illustrator key used to default to "local" and switch shared mode off without a word
 * (2026-12-15).
 */
export function defaultInstallMode(existing: UserConfigFile): InstallMode {
  return existing.httpPort !== undefined || existing.httpToken !== undefined ? "shared" : "local";
}

export const DEFAULT_HTTP_PORT = 7898;

export function randomToken(): string {
  return randomBytes(24).toString("base64url");
}

/** Non-internal IPv4 addresses, the ones other machines can reach. */
export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) if (i.family === "IPv4" && !i.internal) out.push(i.address);
  }
  return out;
}

/**
 * The Illustrator MCP key as the user pasted it: either the bare `ilst_…` key or
 * the whole `claude mcp add … --header "Authorization: Bearer ilst_…" …` line
 * Illustrator shows. Returns null when nothing key-like is in there.
 */
export function extractIllustratorKey(input: string): string | null {
  const s = input.trim();
  if (s === "") return null;
  const bearer = /Bearer\s+([A-Za-z0-9_.-]+)/i.exec(s);
  if (bearer) return bearer[1] ?? null;
  if (/^[A-Za-z0-9_.-]{12,}$/.test(s)) return s;
  return null;
}

/** The endpoint URL from a pasted `claude mcp add` line, if it carries one. */
export function extractIllustratorUrl(input: string): string | null {
  const m = /(https?:\/\/[^\s"']+\/mcp)\b/i.exec(input);
  return m ? (m[1] ?? null) : null;
}

export type IllustratorKeyCheck = { ok: true; serverName: string | null } | { ok: false; reason: "not-running" | "refused" | "unexpected"; detail: string };

/** Try an MCP initialize against Adobe's Illustrator endpoint with the key. */
export async function checkIllustratorKey(url: string, key: string, timeoutMs = 4000): Promise<IllustratorKeyCheck> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      signal: controller.signal,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "brainferno-mcp-bridge-installer", version: SERVER_VERSION } } }),
    });
    if (res.status === 401 || res.status === 403) return { ok: false, reason: "refused", detail: `HTTP ${res.status}` };
    if (!res.ok) return { ok: false, reason: "unexpected", detail: `HTTP ${res.status}` };
    const text = await res.text();
    const m = /"serverInfo"\s*:\s*\{[^}]*"name"\s*:\s*"([^"]+)"/.exec(text);
    return { ok: true, serverName: m ? (m[1] ?? null) : null };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: /ECONNREFUSED|abort|fetch failed/i.test(msg) ? "not-running" : "unexpected", detail: msg };
  } finally {
    clearTimeout(timer);
  }
}

/** Apply the chosen mode to the user config file (other keys untouched). */
export function mergeUserConfig(existing: UserConfigFile, mode: InstallMode, o: { port?: number; token?: string; host?: string; illustratorKey?: string | null; illustratorUrl?: string | null; illustratorApp?: string | null; apps?: readonly InstallableApp[] } = {}): UserConfigFile {
  const next: UserConfigFile = { ...existing };
  if (o.apps !== undefined) {
    const all = INSTALLABLE_APPS.every((a) => o.apps!.includes(a));
    if (all) delete next.enabledApps;
    else next.enabledApps = INSTALLABLE_APPS.filter((a) => o.apps!.includes(a));
  }
  if (o.illustratorKey !== undefined) {
    if (o.illustratorKey === null) delete next.illustratorKey;
    else next.illustratorKey = o.illustratorKey;
  }
  if (o.illustratorUrl !== undefined) {
    if (o.illustratorUrl === null) delete next.illustratorUrl;
    else next.illustratorUrl = o.illustratorUrl;
  }
  if (o.illustratorApp !== undefined) {
    if (o.illustratorApp === null) delete next.illustratorApp;
    else next.illustratorApp = o.illustratorApp;
  }
  if (mode === "local") {
    delete next.httpPort;
    delete next.httpHost;
    delete next.httpToken;
    return next;
  }
  next.httpPort = o.port ?? existing.httpPort ?? DEFAULT_HTTP_PORT;
  next.httpHost = o.host ?? "0.0.0.0";
  next.httpToken = o.token ?? existing.httpToken ?? randomToken();
  return next;
}

/**
 * Media Encoder's web-service ini: local pins `ip = 127.0.0.1`; shared leaves
 * the address to the service (it picks a LAN adapter). Other lines are kept.
 */
export function rewriteAmeIni(ini: string, mode: InstallMode): string {
  const lines = ini.split(/\r?\n/);
  let seen = false;
  const out = lines.map((line) => {
    const m = /^\s*(#\s*)?ip\s*=\s*(.*)$/.exec(line);
    if (!m) return line;
    seen = true;
    return mode === "local" ? "ip = 127.0.0.1" : "#ip = 127.0.0.1";
  });
  if (!seen && mode === "local") out.unshift("ip = 127.0.0.1");
  const eol = ini.includes("\r\n") ? "\r\n" : "\n";
  return out.join(eol);
}

export interface IllustratorInstall {
  /** Bundle path, e.g. /Applications/Adobe Illustrator 2026/Adobe Illustrator.app */
  path: string;
  /** Bundle id: com.adobe.illustrator (release) or com.adobe.illustratorBeta. */
  bundleId: string;
  /** The folder Adobe installed it in, e.g. "Adobe Illustrator 2026" or "Adobe Illustrator (Beta)". */
  label: string;
  beta: boolean;
}

/**
 * Illustrator bundles under /Applications, newest-looking first, release before Beta.
 * Both bundles are named `Adobe Illustrator.app`, so an AppleScript *name* resolves to whichever
 * one LaunchServices picks; the os-script lane is pinned to a bundle id instead (config
 * `illustratorApp`). `readBundleId` is injectable for tests.
 */
export function findIllustratorApps(platform: NodeJS.Platform, appsRoot: string, readBundleId: (bundlePath: string) => string | null): IllustratorInstall[] {
  if (platform !== "darwin") return [];
  let names: string[];
  try {
    names = readdirSync(appsRoot);
  } catch {
    return [];
  }
  const found: IllustratorInstall[] = [];
  for (const label of names.filter((n) => /^Adobe Illustrator/i.test(n)).sort().reverse()) {
    const path = join(appsRoot, label, "Adobe Illustrator.app");
    if (!existsSync(path)) continue;
    const bundleId = readBundleId(path);
    if (!bundleId) continue;
    found.push({ path, bundleId, label, beta: /beta/i.test(label) || /beta$/i.test(bundleId) });
  }
  return found.sort((a, b) => Number(a.beta) - Number(b.beta));
}

/** Seed for a Media Encoder ini that does not exist yet (macOS): the console's default port, no address pin. */
export const AME_INI_SEED = "port = 8080\n";

/**
 * Where the panels are. In a git checkout they are sibling workspaces (`packages/panel-cep` beside
 * `packages/server`); installed from npm they ship inside the package (`panels/`, copied in by
 * `scripts/prepack-server.mjs`). The checkout wins when it is there: an `npm pack` leaves a
 * gitignored `panels/` copy behind, and on 2026-12-15 a copy from an older version was linked as
 * the CEP panel twice. `exists` is injectable for tests.
 */
export function resolvePanelsDir(pkgRoot: string, exists: (p: string) => boolean = existsSync): string {
  const sibling = dirname(pkgRoot);
  if (exists(join(sibling, "panel-cep", "CSXS", "manifest.xml"))) return sibling;
  const packed = join(pkgRoot, "panels");
  if (exists(packed)) return packed;
  return sibling;
}

export interface AmeIniTarget {
  ini: string;
  /** false: the bundle is installed but Adobe shipped no ini (macOS); the installer seeds one. */
  exists: boolean;
}

/**
 * Every Media Encoder ini the installer should write: one per installed year. On Windows Adobe
 * ships the ini beside the exe, so an installed year has one; on macOS it ships none, so an
 * installed bundle with no ini is seeded. Before 2026-12-15 only the first ini found was written,
 * which left the newest year, the one the driver uses, without one.
 */
export function ameIniTargets(candidates: readonly string[], platform: NodeJS.Platform, exists: (p: string) => boolean = existsSync): AmeIniTarget[] {
  const dir = platform === "win32" ? win32.dirname : posix.dirname;
  const out: AmeIniTarget[] = [];
  for (const ini of candidates) {
    if (exists(ini)) out.push({ ini, exists: true });
    else if (platform === "darwin" && exists(dir(ini))) out.push({ ini, exists: false });
  }
  return out;
}

/**
 * AppleScript that has Finder copy `src` into `destDir` (replacing). macOS "App Management"
 * blocks writes into app bundles from a terminal, even with sudo; Finder is allowed.
 */
export function finderCopyScript(src: string, destDir: string): string {
  const q = (p: string) => p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `tell application "Finder" to duplicate file (POSIX file "${q(src)}" as alias) to folder (POSIX file "${q(destDir)}" as alias) with replacing`;
}

export interface PlatformPaths {
  cepExtensionsDir: string;
  csxsDebugCommands: string[][];
  ameIniCandidates: string[];
}

/** Explicit path flavours: a platform's paths must come out the same whichever OS computes them. */
export function platformPaths(platform: NodeJS.Platform, home: string, appData?: string): PlatformPaths {
  if (platform === "win32") {
    const roaming = appData ?? win32.join(home, "AppData", "Roaming");
    const pf = process.env["ProgramFiles"] ?? "C:\\Program Files";
    return {
      cepExtensionsDir: win32.join(roaming, "Adobe", "CEP", "extensions"),
      csxsDebugCommands: [11, 12, 13, 14].map((v) => ["reg", "add", `HKCU\\Software\\Adobe\\CSXS.${v}`, "/v", "PlayerDebugMode", "/t", "REG_SZ", "/d", "1", "/f"]),
      ameIniCandidates: [2027, 2026, 2025, 2024].map((y) => win32.join(pf, "Adobe", `Adobe Media Encoder ${y}`, "ame_webservice_config.ini")),
    };
  }
  if (platform === "darwin") {
    return {
      cepExtensionsDir: posix.join(home, "Library", "Application Support", "Adobe", "CEP", "extensions"),
      csxsDebugCommands: [11, 12, 13, 14].map((v) => ["defaults", "write", `com.adobe.CSXS.${v}`, "PlayerDebugMode", "1"]),
      // The console reads the ini from the app bundle's Resources folder (see drivers/ame-webservice.ts); Adobe ships none.
      ameIniCandidates: [2027, 2026, 2025, 2024].map((y) => posix.join("/Applications", `Adobe Media Encoder ${y}`, `Adobe Media Encoder ${y}.app`, "Contents", "Resources", "ame_webservice_config.ini")),
    };
  }
  // Adobe ships Creative Cloud for Windows and macOS only, so there is nothing to set up elsewhere.
  throw new Error(`${platform} is not supported: the Adobe applications this bridge drives run on Windows and macOS only.`);
}

/** Windows Defender Firewall rule for the remote port, private networks only. */
export function firewallCommands(platform: NodeJS.Platform, mode: InstallMode, port: number): string[][] {
  if (platform !== "win32") return [];
  const name = "Brainferno MCP Bridge (remote MCP)";
  const del = ["netsh", "advfirewall", "firewall", "delete", "rule", `name=${name}`];
  if (mode === "local") return [del];
  return [del, ["netsh", "advfirewall", "firewall", "add", "rule", `name=${name}`, "dir=in", "action=allow", "protocol=TCP", `localport=${port}`, "profile=private"]];
}

/**
 * The name each MCP client registers the server under. Clients build tool names from it
 * (`mcp__brainferno-adobe-bridge__ae_run_script` in Claude Code); the longest such name is 58
 * characters, within the 64 that clients allow.
 */
export const MCP_SERVER_NAME = "brainferno-adobe-bridge";
/** Earlier registration names, removed before each add so a client is never left with two. */
export const LEGACY_SERVER_NAMES: readonly string[] = ["brainferno", "adobe-cc"];

/** The `claude mcp add` lines to print/run. */
export function mcpAddCommands(o: { mode: InstallMode; distIndex: string; port: number; token: string; addresses: string[] }): { local: string; remote: string[] } {
  const local = `claude mcp add --scope user ${MCP_SERVER_NAME} -- node "${o.distIndex}"`;
  const remote = o.mode === "shared" ? o.addresses.map((a) => `claude mcp add --scope user --transport http --header "Authorization: Bearer ${o.token}" ${MCP_SERVER_NAME} http://${a}:${o.port}/mcp`) : [];
  return { local, remote };
}

export type McpClient = "claude" | "codex" | "gemini";
export const MCP_CLIENTS: readonly McpClient[] = ["claude", "codex", "gemini"];

export function parseClients(raw: string): McpClient[] {
  const out: McpClient[] = [];
  for (const part of raw.split(/[,\s]+/).filter(Boolean)) {
    const id = part.trim().toLowerCase();
    if (!(MCP_CLIENTS as readonly string[]).includes(id)) throw new Error(`Unknown MCP client "${part}". Use: ${MCP_CLIENTS.join(", ")}`);
    if (!out.includes(id as McpClient)) out.push(id as McpClient);
  }
  return out;
}

/**
 * Env overrides each client's registration carries. Claude Code gets none
 * (blocking waits, inline previews — today's behavior). Codex CLI kills tool
 * calls at 60 seconds by default and cannot show the model MCP image blocks,
 * so long tools return a jobId at once, cc_job_wait polls in 50-second slices,
 * and previews come back as file paths (Codex's view_image reads them).
 * Gemini CLI renders images and has a long tool timeout; only waits change.
 */
export const CLIENT_ENV: Record<McpClient, Record<string, string>> = {
  claude: {},
  codex: { BRAINFERNO_MCP_DEFAULT_WAIT: "false", BRAINFERNO_MCP_PREVIEW: "path", BRAINFERNO_MCP_JOB_WAIT_SECONDS: "50" },
  gemini: { BRAINFERNO_MCP_DEFAULT_WAIT: "false" },
};

export interface ClientPlan {
  client: McpClient;
  label: string;
  /** Probe argv: exit 0 means the CLI is installed. */
  probe: string[];
  /** Run before `add`; failures are ignored (stale or renamed entries). */
  removals: string[][];
  /**
   * Run before the removals to read each entry they retire (`claude mcp get <name>`), so env the
   * operator added by hand can be carried into the new entry (`carryEnv`). Claude Code only.
   */
  lookups: string[][];
  /** Registration argv. */
  add: string[];
  /** The same registration as one printable line. */
  addLine: string;
  /** Shared mode: how another computer connects to this server (print-only). */
  remoteLines: string[];
}

/** One registration plan per MCP client CLI (Claude Code, Codex CLI, Gemini CLI). */
export function registrationPlans(o: { mode: InstallMode; distIndex: string; port: number; token: string; addresses: string[]; clients?: readonly McpClient[] }): ClientPlan[] {
  const chosen = o.clients ?? MCP_CLIENTS;
  const plans: ClientPlan[] = [];
  const urls = o.addresses.map((a) => `http://${a}:${o.port}/mcp`);
  // The old names, then the current one (a re-run replaces it).
  const names = [...LEGACY_SERVER_NAMES, MCP_SERVER_NAME];

  if (chosen.includes("claude")) {
    const cmds = mcpAddCommands(o);
    plans.push({
      client: "claude",
      label: "Claude Code",
      probe: ["claude", "--version"],
      removals: ["user", "local"].flatMap((scope) => names.map((n) => ["claude", "mcp", "remove", "--scope", scope, n])),
      lookups: names.map((n) => ["claude", "mcp", "get", n]),
      add: ["claude", "mcp", "add", "--scope", "user", MCP_SERVER_NAME, "--", "node", o.distIndex],
      addLine: cmds.local,
      remoteLines: cmds.remote,
    });
  }

  if (chosen.includes("codex")) {
    const envArgs = Object.entries(CLIENT_ENV.codex).flatMap(([k, v]) => ["--env", `${k}=${v}`]);
    plans.push({
      client: "codex",
      label: "Codex CLI",
      probe: ["codex", "--version"],
      removals: names.map((n) => ["codex", "mcp", "remove", n]),
      lookups: [],
      add: ["codex", "mcp", "add", MCP_SERVER_NAME, ...envArgs, "--", "node", o.distIndex],
      addLine: `codex mcp add ${MCP_SERVER_NAME} ${envArgs.join(" ")} -- node "${o.distIndex}"`,
      // Codex reads the bearer token from an env var, not a header: point it at a TOML block.
      remoteLines:
        o.mode === "shared"
          ? [
              "in ~/.codex/config.toml:",
              `  [mcp_servers.${MCP_SERVER_NAME}]`,
              `  url = "${urls[0] ?? ""}"`,
              ...urls.slice(1).map((u) => `  # or: url = "${u}"`),
              '  bearer_token_env_var = "BRAINFERNO_MCP_TOKEN"',
              `then run Codex with BRAINFERNO_MCP_TOKEN=${o.token}`,
            ]
          : [],
    });
  }

  if (chosen.includes("gemini")) {
    const envArgs = Object.entries(CLIENT_ENV.gemini).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    plans.push({
      client: "gemini",
      label: "Gemini CLI",
      probe: ["gemini", "--version"],
      removals: names.map((n) => ["gemini", "mcp", "remove", "-s", "user", n]),
      lookups: [],
      add: ["gemini", "mcp", "add", "-s", "user", ...envArgs, MCP_SERVER_NAME, "node", o.distIndex],
      addLine: `gemini mcp add -s user ${envArgs.join(" ")} ${MCP_SERVER_NAME} node "${o.distIndex}"`,
      remoteLines:
        o.mode === "shared"
          ? [
              'in ~/.gemini/settings.json, under "mcpServers":',
              ...urls.map((u) => `  "${MCP_SERVER_NAME}": { "httpUrl": "${u}", "headers": { "Authorization": "Bearer ${o.token}" } }`),
            ]
          : [],
    });
  }

  return plans;
}

/**
 * The env of one server as `claude mcp get <name>` prints it: the indented `KEY=value` lines
 * under "Environment:". The value is everything after the first `=`.
 */
export function envFromMcpGet(out: string): Record<string, string> {
  const env: Record<string, string> = {};
  let inEnv = false;
  for (const line of out.split(/\r?\n/)) {
    if (/^\s*Environment:\s*$/.test(line)) { inEnv = true; continue; }
    if (!inEnv) continue;
    const m = /^\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) break;
    env[m[1]!] = m[2]!;
  }
  return env;
}

/**
 * Whether `claude mcp get <name>` found the entry: exit 0 and the entry's heading. A missing entry
 * exits 1 with "No MCP server named …" (Claude Code 2.1.348). The installer checks this after its
 * add before it reports a registration.
 */
export function mcpEntryExists(code: number, out: string, name: string): boolean {
  if (code !== 0) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped}:`, "m").test(out);
}

/**
 * The plan's add with the `BRAINFERNO_MCP_*` env an old entry carried (Claude Code's `-e`, after
 * the name: the CLI reads every argument after `-e` as another KEY=value until the next flag, so
 * `-e K=V <name>` fails with "Invalid environment variable format: <name>"; seen live 2026-12-15). Other keys are not ours to copy, and a value with characters the Windows shell could
 * read (anything but letters, digits and `_.,:/\-`) is not passed through it: `dropped` names both so
 * the installer can say so. Values are passed on, never printed.
 */
export function carryEnv(plan: ClientPlan, env: Record<string, string>): { add: string[]; carried: string[]; dropped: string[] } {
  const keys = Object.keys(env);
  const carried = plan.client === "claude" ? keys.filter((k) => k.startsWith("BRAINFERNO_MCP_") && /^[A-Za-z0-9_.,:\/\\-]*$/.test(env[k]!)) : [];
  const dropped = keys.filter((k) => !carried.includes(k));
  if (carried.length === 0) return { add: plan.add, carried, dropped };
  const after = plan.add.indexOf(MCP_SERVER_NAME) + 1;
  const flags = carried.flatMap((k) => ["-e", `${k}=${env[k]}`]);
  return { add: [...plan.add.slice(0, after), ...flags, ...plan.add.slice(after)], carried, dropped };
}

export type CliRunner = (argv: string[]) => { code: number; out: string };

export interface RegisterResult {
  /** The client agrees the entry is there (Claude Code: `claude mcp get` found it). */
  registered: boolean;
  /** `BRAINFERNO_MCP_*` names read from the old entry. */
  carried: string[];
  /** The carried names the new entry actually has (empty after a retry without them). */
  kept: string[];
  /** Old-entry env not carried (not ours, or shell-unsafe). */
  dropped: string[];
  /** Whether a removal retired an entry (so hand-added env of a non-Claude client is gone). */
  removed: boolean;
  /** The CLI's first line of the failure that mattered, or "". */
  detail: string;
}

/**
 * One client's registration, in order: read the entries about to go (so hand-added env moves
 * over), retire them, add the new entry, then ask the client whether it is really there. The old
 * entry is gone once the add runs, so an add that fails with the carried env is retried without
 * it rather than leave the client with nothing (the env then has to be added back by hand). The
 * 2026-12-15 run lost its registration this way and the installer said "registered" to nobody.
 */
export function registerWithClient(plan: ClientPlan, run: CliRunner): RegisterResult {
  const firstLine = (out: string) => out.trim().split(/\r?\n/)[0] ?? "";
  const oldEnv: Record<string, string> = {};
  for (const l of plan.lookups) {
    const got = run(l);
    if (got.code === 0) Object.assign(oldEnv, envFromMcpGet(got.out));
  }
  const { add, carried, dropped } = carryEnv(plan, oldEnv);
  let removed = false;
  for (const r of plan.removals) if (run(r).code === 0) removed = true;
  let res = run(add);
  let kept = carried;
  let detail = "";
  if (res.code !== 0 && carried.length) {
    detail = firstLine(res.out);
    res = run(plan.add);
    kept = [];
  }
  if (res.code !== 0) return { registered: false, carried, kept: [], dropped, removed, detail: detail || firstLine(res.out) };
  if (plan.client === "claude") {
    const check = run(["claude", "mcp", "get", MCP_SERVER_NAME]);
    if (!mcpEntryExists(check.code, check.out, MCP_SERVER_NAME)) return { registered: false, carried, kept, dropped, removed, detail: firstLine(check.out) };
  }
  return { registered: true, carried, kept, dropped, removed, detail };
}
