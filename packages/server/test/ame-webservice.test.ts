import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AmeWebService, detectConsoleExe, iniPathFor, macRendererPids, newPids, portFromIni } from "../src/drivers/ame-webservice.js";

const MAC_CONSOLE = "/Applications/Adobe Media Encoder 2026/Adobe Media Encoder 2026.app/Contents/ame_webservice_console.app/Contents/MacOS/ame_webservice_console";
const WIN_CONSOLE = "C:\\Program Files\\Adobe\\Adobe Media Encoder 2026\\ame_webservice_console.exe";

describe("Media Encoder console: ini location", () => {
  it("is beside the exe on Windows", () => {
    expect(iniPathFor(WIN_CONSOLE, "win32")).toBe("C:\\Program Files\\Adobe\\Adobe Media Encoder 2026\\ame_webservice_config.ini");
  });

  it("is in the outer app bundle's Resources on macOS (nested console bundle)", () => {
    expect(iniPathFor(MAC_CONSOLE, "darwin")).toBe("/Applications/Adobe Media Encoder 2026/Adobe Media Encoder 2026.app/Contents/Resources/ame_webservice_config.ini");
    // A console placed directly in the app bundle resolves to the same Resources folder.
    expect(iniPathFor("/Applications/Adobe Media Encoder 2026/Adobe Media Encoder 2026.app/Contents/MacOS/ame_webservice_console", "darwin")).toBe("/Applications/Adobe Media Encoder 2026/Adobe Media Encoder 2026.app/Contents/Resources/ame_webservice_config.ini");
  });

  it("falls back to beside-the-exe on macOS when there is no bundle (BRAINFERNO_MCP_AME_WEBSERVICE override)", () => {
    expect(iniPathFor("/opt/ame/ame_webservice_console", "darwin")).toBe("/opt/ame/ame_webservice_config.ini");
  });
});

describe("Media Encoder console: detection and port", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ame-detect-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("finds the newest console on Windows beside the other Adobe apps", async () => {
    await mkdir(join(root, "Adobe Media Encoder 2025"), { recursive: true });
    await writeFile(join(root, "Adobe Media Encoder 2025", "ame_webservice_console.exe"), "");
    await mkdir(join(root, "Adobe Media Encoder 2026"), { recursive: true });
    await writeFile(join(root, "Adobe Media Encoder 2026", "ame_webservice_console.exe"), "");
    expect(await detectConsoleExe("win32", [root])).toBe(join(root, "Adobe Media Encoder 2026", "ame_webservice_console.exe"));
  });

  it("finds the nested console bundle on macOS and reads the port from the bundle's Resources ini", async () => {
    const app = join(root, "Adobe Media Encoder 2026", "Adobe Media Encoder 2026.app", "Contents");
    await mkdir(join(app, "ame_webservice_console.app", "Contents", "MacOS"), { recursive: true });
    await writeFile(join(app, "ame_webservice_console.app", "Contents", "MacOS", "ame_webservice_console"), "");
    const exe = await detectConsoleExe("darwin", [root]);
    expect(exe).toBe(join(app, "ame_webservice_console.app", "Contents", "MacOS", "ame_webservice_console"));
    // No ini shipped → default port.
    expect(await portFromIni(exe!, "darwin")).toBe(8080);
    await mkdir(join(app, "Resources"), { recursive: true });
    await writeFile(join(app, "Resources", "ame_webservice_config.ini"), "ip = 127.0.0.1\nport = 8090\n");
    expect(await portFromIni(exe!, "darwin")).toBe(8090);
  });

  it("returns null when nothing is installed, and off Windows/macOS entirely", async () => {
    expect(await detectConsoleExe("darwin", [root])).toBeNull();
    expect(await detectConsoleExe("win32", [root])).toBeNull();
    // Media Encoder only exists on the two platforms Adobe ships it for.
    expect(await detectConsoleExe("unsupported" as NodeJS.Platform, [])).toBeNull();
  });
});

describe("Media Encoder renderer tracking (macOS)", () => {
  it("attributes only the renderers that appeared after the console was started", () => {
    expect(newPids(new Set([100, 200]), new Set([200, 300, 400]))).toEqual([300, 400]);
    expect(newPids(new Set(), new Set())).toEqual([]);
  });

  it("lists renderer pids without throwing on any platform", async () => {
    const pids = await macRendererPids();
    expect(pids).toBeInstanceOf(Set);
    for (const pid of pids) expect(Number.isInteger(pid) && pid > 0).toBe(true);
  });
});

// Seen on the first start of Media Encoder 2027 (macOS, 2026-12-15): the renderer's cold launch outlasted the
// 120 s wait, the driver stopped the console but knew no renderer pid yet, and the renderer stayed behind.
// The console here is node itself, so nothing real is started or killed. On macOS the driver insists on an
// ini beside the console (no .app bundle → beside the exe), so the console is a symlink to node in a temp dir.
describe("Media Encoder startup that fails (the 2027 first launch, 2026-12-15)", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const untilDead = async (pid: number) => {
    for (let i = 0; i < 50 && alive(pid); i++) await sleep(100);
    return !alive(pid);
  };
  const freePort = () =>
    new Promise<number>((resolve, reject) => {
      const srv = createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const { port } = srv.address() as { port: number };
        srv.close(() => resolve(port));
      });
    });
  // A console that stays up and never listens.
  const NEVER_LISTENS = "setInterval(() => {}, 1000)";
  // A console that dies on its own before it listens.
  const EXITS_EARLY = "setTimeout(() => process.exit(3), 200)";
  // A console that never listens on its first run and listens at once on its second (a marker file tells them
  // apart), and that lingers 700 ms after SIGTERM — the stale exit of the first run must not touch the second.
  const SECOND_RUN_LISTENS =
    "const fs = require('fs'), http = require('http'); const [marker, port] = process.argv.slice(1);" +
    "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 700));" +
    "if (fs.existsSync(marker)) http.createServer((q, s) => s.end('<ServerStatus>Online</ServerStatus>')).listen(Number(port), '127.0.0.1');" +
    "else { fs.writeFileSync(marker, ''); setInterval(() => {}, 1000); }";

  let dir: string;
  let consoleExe: string;
  let port: number;
  let renderer: ChildProcess;
  let ame: AmeWebService | null = null;
  /** Empty before the console starts, then the sacrificial renderer: what macRendererPids would see. */
  let calls: number;
  const listRenderers = async () => (calls++ === 0 ? new Set<number>() : new Set([renderer.pid!]));

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ame-start-"));
    if (process.platform === "darwin") {
      consoleExe = join(dir, "ame_webservice_console");
      await symlink(process.execPath, consoleExe);
      await writeFile(join(dir, "ame_webservice_config.ini"), "ip = 127.0.0.1\nport = 8080\n");
    } else {
      consoleExe = process.execPath;
    }
    port = await freePort();
    calls = 0;
    renderer = spawn(process.execPath, ["-e", NEVER_LISTENS], { stdio: "ignore", detached: process.platform !== "win32" });
    renderer.unref();
  });
  afterEach(async () => {
    // A failed assertion must not leave a fake console behind.
    await ame?.stop();
    ame = null;
    try {
      process.kill(renderer.pid!, "SIGKILL");
    } catch {
      /* already gone */
    }
    await rm(dir, { recursive: true, force: true });
  });

  const service = (script: string, ...args: string[]) =>
    (ame = new AmeWebService({ exePath: consoleExe, port, extraArgs: ["-e", script, ...args], idleMs: 0, startTimeoutMs: 1000, pollIntervalMs: 100, listRenderers }));

  it.skipIf(process.platform === "win32")("kills the renderer that appeared during a start that timed out", async () => {
    const ame = service(NEVER_LISTENS);
    await expect(ame.ensureRunning()).rejects.toThrow(/did not answer/);
    expect(await untilDead(renderer.pid!)).toBe(true);
    expect(ame.isRunning).toBe(false);
  });

  it("the timeout error says how long it waited, what it stopped, and to start again", async () => {
    const ame = service(NEVER_LISTENS);
    const err = await ame.ensureRunning().then(() => null, (e: Error) => e.message);
    expect(err).toContain(`did not answer on port ${port} within 1 s`);
    expect(err).toMatch(/stopped/);
    expect(err).toMatch(/first launch/i);
    expect(err).toMatch(/ame_server/);
    expect(err).toMatch(/start=true/);
  });

  it.skipIf(process.platform === "win32")("kills the renderer when the console exits before it listens", async () => {
    const ame = service(EXITS_EARLY);
    await expect(ame.ensureRunning()).rejects.toThrow(/exited during startup/);
    expect(await untilDead(renderer.pid!)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("a console still dying from a timed-out start does not take down the start that follows", async () => {
    const ame = service(SECOND_RUN_LISTENS, join(dir, "first-run.marker"), String(port));
    await expect(ame.ensureRunning()).rejects.toThrow(/did not answer/);
    // The retry the error asks for: a fresh renderer stands in for the one the first start killed.
    renderer = spawn(process.execPath, ["-e", NEVER_LISTENS], { stdio: "ignore", detached: true });
    renderer.unref();
    calls = 0;
    const url = await ame.ensureRunning();
    expect(url).toBe(`http://127.0.0.1:${port}`);
    // The first console exits ~700 ms after its SIGTERM; its exit must not clear this start or kill its renderer.
    await sleep(1200);
    expect(ame.isRunning).toBe(true);
    expect(alive(renderer.pid!)).toBe(true);
    await ame.stop();
    expect(await untilDead(renderer.pid!)).toBe(true);
  });
});
