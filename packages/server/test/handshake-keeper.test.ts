import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { PROTOCOL_VERSION } from "@brainferno/mcp-bridge-protocol";

import { claimHandshake, handshakeOwnerAlive, portAccepts, readHandshake, writeHandshake, type Handshake } from "../src/bridge/handshake.js";
import { BridgeServer } from "../src/bridge/socket.js";

/**
 * The handshake file names the server the panels dial. Two servers of ours can run at once
 * (two Claude Code windows, or the short-lived one that `claude mcp get` and `claude mcp list`
 * start to report "Connected"). The keeper decides who holds the file: a missing file is
 * claimed, a dead owner is replaced, a live owner is left alone for a grace period and then
 * replaced (the newest server gets the panels, as before), and a server whose file vanished
 * writes it again.
 */

const hs = (pid: number, port: number): Handshake => ({ protocolVersion: PROTOCOL_VERSION, port, token: "t", pid });

function holdPort(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, port: typeof address === "object" && address !== null ? address.port : 0 });
    });
  });
}
const closeServer = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

describe("handshake helpers", () => {
  const dirs: string[] = [];
  const tmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-hs-"));
    dirs.push(dir);
    return join(dir, "bridge.json");
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("claimHandshake creates the file only when none exists, and never throws on a race", () => {
    const path = tmp();
    expect(claimHandshake(path, hs(1, 10))).toBe(true);
    expect(readHandshake(path)).toEqual(hs(1, 10));
    expect(claimHandshake(path, hs(2, 20))).toBe(false);
    expect(readHandshake(path)).toEqual(hs(1, 10));
  });

  it("portAccepts tells a listening port from a closed one", async () => {
    const held = await holdPort();
    expect(await portAccepts(held.port)).toBe(true);
    await closeServer(held.server);
    expect(await portAccepts(held.port)).toBe(false);
  });

  it("an owner is alive only when its pid runs and its port accepts", async () => {
    const held = await holdPort();
    expect(await handshakeOwnerAlive(hs(process.ppid, held.port))).toBe(true);
    expect(await handshakeOwnerAlive(hs(process.pid, held.port))).toBe(false); // ourselves
    await closeServer(held.server);
    expect(await handshakeOwnerAlive(hs(process.ppid, held.port))).toBe(false);
    expect(await handshakeOwnerAlive(hs(2_147_483_000, 1))).toBe(false);
  });
});

describe("BridgeServer handshake keeper", () => {
  const dirs: string[] = [];
  const hubs: BridgeServer[] = [];
  const holders: Server[] = [];
  const tmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-hs-"));
    dirs.push(dir);
    return join(dir, "bridge.json");
  };
  const hub = async (path: string, opts: { graceMs?: number; checkIntervalMs?: number } = {}) => {
    const b = new BridgeServer({
      port: 0,
      token: "secret-token-for-tests",
      defaultTimeoutMs: 1_000,
      heartbeatIntervalMs: 0,
      handshakeFilePath: path,
      handshakeCheckIntervalMs: opts.checkIntervalMs ?? 0,
      handshakeGraceMs: opts.graceMs ?? 60_000,
    });
    hubs.push(b);
    await b.ready();
    return b;
  };
  afterEach(async () => {
    for (const b of hubs.splice(0)) await b.close();
    for (const s of holders.splice(0)) await closeServer(s);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("claims a missing file as soon as it listens, and then keeps it", async () => {
    const path = tmp();
    const b = await hub(path);
    expect(readHandshake(path)).toMatchObject({ pid: process.pid, port: b.port() });
    expect(await b.checkHandshake()).toBe("kept");
  });

  it("replaces a file whose owner is dead", async () => {
    const path = tmp();
    writeHandshake(path, hs(2_147_483_000, 1));
    const b = await hub(path);
    expect(["kept", "replaced"]).toContain(await b.checkHandshake()); // the check at listen replaces it; a later one keeps it
    expect(readHandshake(path)).toMatchObject({ pid: process.pid, port: b.port() });
  });

  it("replaces a file whose owner runs but no longer listens on its port", async () => {
    const path = tmp();
    const held = await holdPort();
    await closeServer(held.server);
    writeHandshake(path, hs(process.ppid, held.port));
    const b = await hub(path);
    await vi.waitFor(() => expect(readHandshake(path)?.pid).toBe(process.pid));
    expect(readHandshake(path)?.port).toBe(b.port());
  });

  it("leaves a live owner's file alone within the grace period, and takes it over after", async () => {
    const path = tmp();
    const held = await holdPort();
    holders.push(held.server);
    writeHandshake(path, hs(process.ppid, held.port));
    const before = readFileSync(path, "utf8");

    const patient = await hub(path, { graceMs: 60_000 });
    expect(await patient.checkHandshake()).toBe("deferred");
    expect(readFileSync(path, "utf8")).toBe(before);
    await patient.close();
    expect(readFileSync(path, "utf8")).toBe(before); // close() removes only its own entry

    const eager = await hub(path, { graceMs: 0 });
    expect(["taken", "kept"]).toContain(await eager.checkHandshake()); // "kept" when the hub's own grace-timer check took it first
    expect(readHandshake(path)).toMatchObject({ pid: process.pid, port: eager.port() });
  });

  it("writes its entry again when the file vanished under it (the short-lived server removed it)", async () => {
    const path = tmp();
    const b = await hub(path);
    rmSync(path);
    expect(await b.checkHandshake()).toBe("claimed");
    expect(readHandshake(path)).toMatchObject({ pid: process.pid, port: b.port() });
  });

  it("with a check interval, heals the file by itself once the live owner goes away", async () => {
    const path = tmp();
    const held = await holdPort();
    writeHandshake(path, hs(process.ppid, held.port));
    const b = await hub(path, { graceMs: 60_000, checkIntervalMs: 20 });
    expect(readHandshake(path)?.pid).toBe(process.ppid);
    await closeServer(held.server);
    await vi.waitFor(() => expect(readHandshake(path)?.pid).toBe(process.pid), { timeout: 2_000 });
    expect(readHandshake(path)?.port).toBe(b.port());
  });

  it("takes a live owner's file over once at most: after that, another live owner keeps it", async () => {
    // Two long-lived servers past their grace must not take the file from each other every tick.
    const path = tmp();
    const held = await holdPort();
    holders.push(held.server);
    writeHandshake(path, hs(process.ppid, held.port));
    const b = await hub(path, { graceMs: 0 });
    await vi.waitFor(() => expect(readHandshake(path)?.pid).toBe(process.pid));
    writeHandshake(path, hs(process.ppid, held.port)); // the other server took it back
    const before = readFileSync(path, "utf8");
    expect(await b.checkHandshake()).toBe("yielded");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(await b.checkHandshake()).toBe("yielded");
  });

  it("a hub that has held the file lets a live newcomer keep it", async () => {
    const path = tmp();
    const held = await holdPort();
    holders.push(held.server);
    const b = await hub(path, { graceMs: 0 });
    expect(readHandshake(path)?.pid).toBe(process.pid);
    writeHandshake(path, hs(process.ppid, held.port)); // a newer server took over
    expect(await b.checkHandshake()).toBe("yielded");
    expect(readHandshake(path)?.pid).toBe(process.ppid);
    await closeServer(holders.pop() as Server); // ... and then went away without cleaning up
    expect(["replaced", "kept"]).toContain(await b.checkHandshake()); // "kept" when the grace-timer check replaced it first
    expect(readHandshake(path)).toMatchObject({ pid: process.pid, port: b.port() });
  });

  it("takes over when the grace expires, without waiting for the next interval tick", async () => {
    const path = tmp();
    const held = await holdPort();
    holders.push(held.server);
    writeHandshake(path, hs(process.ppid, held.port));
    const b = await hub(path, { graceMs: 300, checkIntervalMs: 0 });
    expect(readHandshake(path)?.pid).toBe(process.ppid);
    await vi.waitFor(() => expect(readHandshake(path)?.pid).toBe(process.pid), { timeout: 2_000 });
    expect(readHandshake(path)?.port).toBe(b.port());
  });

  it("an empty path means no handshake file at all", async () => {
    const b = new BridgeServer({ port: 0, token: "secret-token-for-tests", defaultTimeoutMs: 1_000, heartbeatIntervalMs: 0, handshakeFilePath: "", handshakeCheckIntervalMs: 0 });
    hubs.push(b);
    await b.ready();
    expect(await b.checkHandshake()).toBe("off");
  });

  it("does nothing after close, even when a check was in flight", async () => {
    const path = tmp();
    const held = await holdPort();
    holders.push(held.server);
    writeHandshake(path, hs(process.ppid, held.port));
    const b = await hub(path, { graceMs: 60_000 });
    const inFlight = b.checkHandshake();
    await b.close();
    expect(["closed", "deferred"]).toContain(await inFlight); // "deferred" when the probe finished before close()
    expect(readHandshake(path)?.pid).toBe(process.ppid);
    expect(await b.checkHandshake()).toBe("closed");
  });
});
