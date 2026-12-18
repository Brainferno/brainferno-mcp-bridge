import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";

import type { AppId } from "@brainferno/mcp-bridge-protocol";
import { APPS } from "@brainferno/mcp-bridge-protocol";
import { log } from "../logging.js";
import { SERVER_VERSION } from "../version.js";
import { claimHandshake, handshakeOwnerAlive, readHandshake, removeHandshake, writeHandshake, type Handshake } from "./handshake.js";
import {
  PROTOCOL_VERSION,
  parsePanelFrame,
  type ServerFrame,
  type TimeoutClass,
} from "@brainferno/mcp-bridge-protocol";
import {
  AppDisconnectedError,
  AppNotConnectedError,
  EvalTimeoutError,
  ScriptError,
  type AppBridge,
  type EvalOptions,
  type JsonValue,
} from "./types.js";


const DEFAULT_AUTH_DEADLINE_MS = 3_000;
const FAST_TIMEOUT_MS = 10_000;
const MAX_MISSED_PINGS = 2;
/** Even a "render" gets a ceiling so a silent panel cannot wedge its app queue
 * forever; the job registry (a later phase) will own long renders properly. */
const RENDER_CEILING_MS = 30 * 60_000;
/** Cap on concurrent sockets, so a local/web peer cannot exhaust FDs by churn. */
const DEFAULT_MAX_CONNECTIONS = 64;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1"]);

interface Pending {
  resolve: (value: JsonValue) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

/** Per-connection state. Pending calls live here, not in a shared map, so a
 * result frame can only settle a call that was issued on the *same* socket. */
interface SocketState {
  appId?: AppId;
  /** From the hello frame; undefined when the panel sent none (or ""). */
  panelVersion?: string;
  hostVersion?: string;
  /** Command names the panel said it implements, from the hello frame. */
  capabilities?: string[];
  authed: boolean;
  authTimer: NodeJS.Timeout;
  pending: Map<string, Pending>;
  missedPings: number;
}

export interface BridgeServerOptions {
  port: number;
  /** Explicit shared secret. Ignored when `insecure` is set. */
  token: string;
  /** Disable authentication and skip the handshake file (debug/tests only). */
  insecure?: boolean;
  defaultTimeoutMs: number;
  /** Ping cadence; 0 disables the heartbeat (tests). */
  heartbeatIntervalMs?: number;
  /** How long a fresh socket has to send a valid hello before it is closed. */
  authDeadlineMs?: number;
  /** Where to write the port+token handshake file. Skipped when `insecure`. */
  handshakeFilePath?: string;
  /**
   * How often the hub checks who holds the handshake file (default 5 s; 0 checks only at
   * listen and on `checkHandshake()`). A missing file is claimed, a dead owner replaced, a live
   * one left alone until `handshakeGraceMs` has passed since this hub started listening.
   */
  handshakeCheckIntervalMs?: number;
  /**
   * How long a live owner keeps the handshake file before this hub takes it over, once (default
   * 3 s; a hub that has held the file never takes it from another live server).
   */
  handshakeGraceMs?: number;
  /** Extra Origins to accept, beyond loopback origins and the no-Origin case. */
  allowedOrigins?: string[];
  /** Maximum concurrent sockets before new upgrades are refused. */
  maxConnections?: number;
  /** Loopback only by default — this port evaluates arbitrary script. */
  host?: string;
}

/**
 * What one handshake check did. "off": insecure mode or no file path. "lost": the file changed
 * under the check (appeared before the claim, or was rewritten during the liveness probe); the
 * next check reads it. "yielded": another live server holds it and this hub, having held the file
 * or taken it over once already, leaves it to them.
 */
export type HandshakeCheck = "claimed" | "kept" | "replaced" | "deferred" | "taken" | "yielded" | "lost" | "closed" | "off";

const DEFAULT_HANDSHAKE_CHECK_INTERVAL_MS = 5_000;
/** Short-lived servers (`claude mcp get`, `claude mcp list`) held the file for under half a second when measured. */
const DEFAULT_HANDSHAKE_GRACE_MS = 3_000;

/**
 * Accepts panel connections and routes commands to whichever application each
 * panel authenticated as. One panel per application; a second authenticated
 * connection for the same application replaces the first.
 *
 * Security posture (a localhost WebSocket is reachable by any local process and,
 * because browsers exempt WebSockets from the same-origin policy, by any web
 * page the user visits): the upgrade is Origin/Host-validated; every socket must
 * present a valid token in its hello within a short deadline before any other
 * frame is honored; and results are matched per-socket so one panel can never
 * settle another's in-flight call.
 */
export class BridgeServer {
  private wss: WebSocketServer;
  private readonly panels = new Map<AppId, WebSocket>();
  private readonly states = new Map<WebSocket, SocketState>();
  /** Serializes commands per app: one script/modal scope per host at a time. */
  private readonly appQueues = new Map<AppId, Promise<unknown>>();
  /** Per app: how many panels completed a hello (connectionEpoch). Never decremented. */
  private readonly epochs = new Map<AppId, number>();
  private readonly token: string;
  private readonly insecure: boolean;
  private readonly heartbeatIntervalMs: number;
  private readonly authDeadlineMs: number;
  private readonly allowedOrigins: Set<string>;
  private readonly maxConnections: number;
  private heartbeat?: NodeJS.Timeout;
  private closed = false;
  private readonly handshakeCheckIntervalMs: number;
  private readonly handshakeGraceMs: number;
  private handshakeTimer?: NodeJS.Timeout;
  private handshakeGraceTimer?: NodeJS.Timeout;
  private handshakeCheck: Promise<HandshakeCheck> | null = null;
  private listeningAt = 0;
  private handshakeDeferralLogged = false;
  private handshakeErrorLogged = false;
  /** Set once this hub has written the file for itself: from then on a live other owner keeps it. */
  private handshakeHeld = false;

  constructor(private readonly options: BridgeServerOptions) {
    this.insecure = options.insecure === true;
    // Resolve the effective token: an explicit one wins; otherwise generate a
    // per-process secret so the bridge is never unauthenticated by default.
    this.token = this.insecure
      ? ""
      : options.token !== ""
        ? options.token
        : randomBytes(32).toString("hex");
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.authDeadlineMs = options.authDeadlineMs ?? DEFAULT_AUTH_DEADLINE_MS;
    this.allowedOrigins = new Set(options.allowedOrigins ?? []);
    this.maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    this.handshakeCheckIntervalMs = options.handshakeCheckIntervalMs ?? DEFAULT_HANDSHAKE_CHECK_INTERVAL_MS;
    this.handshakeGraceMs = options.handshakeGraceMs ?? DEFAULT_HANDSHAKE_GRACE_MS;

    this.wss = this.listen(options.port);
    if (this.heartbeatIntervalMs > 0) {
      this.heartbeat = setInterval(() => this.pingAll(), this.heartbeatIntervalMs);
      this.heartbeat.unref();
    }
  }

  private listen(port: number): WebSocketServer {
    const wss = new WebSocketServer({
      port,
      host: this.options.host ?? "127.0.0.1",
      verifyClient: (info, done) => this.verifyUpgrade(info.req, done),
    });
    wss.on("connection", (socket) => this.onConnection(socket));
    wss.on("listening", () => this.onListening());
    return wss;
  }

  /**
   * Resolves once a listening socket is bound. If the preferred port is taken
   * (typically a stale server instance still holding it), falls back to an
   * OS-assigned port: panels discover the real port from the handshake file,
   * so a fixed port is a preference, not a requirement.
   */
  ready(): Promise<void> {
    return this.waitListening(this.wss).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EADDRINUSE" || this.options.port === 0) throw error;
      log.warn(`port ${this.options.port} is in use (a stale server instance?) — falling back to an OS-assigned port`);
      this.wss = this.listen(0);
      return this.waitListening(this.wss);
    });
  }

  private waitListening(wss: WebSocketServer): Promise<void> {
    return new Promise((resolve, reject) => {
      if (wss.address() !== null) {
        resolve();
        return;
      }
      const onError = (error: Error) => reject(error);
      wss.once("listening", () => {
        wss.off("error", onError);
        wss.on("error", (e) => log.error("bridge server error", e));
        resolve();
      });
      wss.once("error", onError);
    });
  }

  /** The bound port, or 0 before the server is listening. */
  port(): number {
    const address = this.wss.address();
    return address !== null && typeof address === "object" ? address.port : 0;
  }

  bridgeFor(appId: AppId): AppBridge {
    return {
      appId,
      isConnected: () => this.panels.has(appId),
      execute: (name, params, options) => this.execute(appId, name, params, options),
      evaluate: (script, options) => this.execute(appId, "eval", { script }, options),
      close: async () => {
        this.panels.get(appId)?.close();
        this.panels.delete(appId);
      },
      // Reads `this` on every call, so every bridgeFor() object for an app sees the same count.
      connectionEpoch: () => this.epochs.get(appId) ?? 0,
    };
  }

  /** The effective panel token, for redacting error text in this process only ([] in insecure mode). Never log or send it. */
  redactionSecrets(): string[] {
    return this.token === "" ? [] : [this.token];
  }

  connectedApps(): AppId[] {
    return [...this.panels.keys()];
  }

  /**
   * What the connected panel for `appId` said in its hello (versions, implemented command
   * names), or null when no panel is connected for that app. Absent fields are null.
   */
  panelInfo(appId: AppId): { panelVersion: string | null; hostVersion: string | null; capabilities: string[] | null } | null {
    const socket = this.panels.get(appId);
    const state = socket === undefined ? undefined : this.states.get(socket);
    if (state === undefined) return null;
    return {
      panelVersion: state.panelVersion ?? null,
      hostVersion: state.hostVersion ?? null,
      capabilities: state.capabilities === undefined ? null : [...state.capabilities],
    };
  }

  private onListening(): void {
    const host = this.options.host ?? "127.0.0.1";
    log.info(`bridge listening on ${host}:${this.port()}`);
    if (this.insecure) {
      log.warn(
        "bridge authentication is DISABLED (insecure mode) — with auth off the Origin/Host checks are the only " +
          "gate, so any local process (and a web page via a null-origin frame) could run script in your apps; " +
          "use only for local debugging",
      );
      return;
    }
    if (this.handshakePath() !== undefined) {
      this.listeningAt = Date.now();
      void this.checkHandshake();
      if (this.handshakeCheckIntervalMs > 0) {
        this.handshakeTimer = setInterval(() => void this.checkHandshake(), this.handshakeCheckIntervalMs);
        this.handshakeTimer.unref();
      }
      // One check right when the grace ends, so a takeover does not wait for the next tick.
      this.handshakeGraceTimer = setTimeout(() => void this.checkHandshake(), this.handshakeGraceMs + 10);
      this.handshakeGraceTimer.unref();
    }
  }

  private handshakePath(): string | undefined {
    const path = this.options.handshakeFilePath;
    return path === undefined || path === "" ? undefined : path;
  }

  private ownHandshake(): Handshake {
    return { protocolVersion: PROTOCOL_VERSION, port: this.port(), token: this.token, pid: process.pid };
  }

  /**
   * Decides who holds the handshake file right now, and acts on it. The panels follow the file,
   * so it must name a server that is there: a missing file is claimed (also when it vanished under
   * this hub, as it does when the short-lived server behind `claude mcp get` or `claude mcp list`
   * writes its own entry and removes it on exit), a file whose owner is gone (pid dead, or its port
   * refusing) is replaced, and a live owner keeps it until `handshakeGraceMs` has passed since this
   * hub started listening, after which this hub takes it over, once: the newest long-lived server
   * gets the panels on their next reload, as before, while a short-lived one never does. A hub that
   * has held the file never takes it from another live server, so two long-lived servers do not
   * pass it back and forth. Runs at listen, when the grace ends, on the check timer, and on
   * demand; at most one check is in flight, and a second caller shares it. Never throws.
   */
  checkHandshake(): Promise<HandshakeCheck> {
    if (this.insecure || this.handshakePath() === undefined) return Promise.resolve("off");
    if (this.closed) return Promise.resolve("closed");
    if (this.handshakeCheck === null) {
      this.handshakeCheck = this.runHandshakeCheck()
        .catch((error: unknown): HandshakeCheck => {
          if (!this.handshakeErrorLogged) {
            this.handshakeErrorLogged = true;
            log.error("handshake file check failed (reported once)", error);
          }
          return "lost";
        })
        .finally(() => {
          this.handshakeCheck = null;
        });
    }
    return this.handshakeCheck;
  }

  private async runHandshakeCheck(): Promise<HandshakeCheck> {
    const path = this.handshakePath() as string;
    const own = this.ownHandshake();
    const current = readHandshake(path);
    if (current === null) {
      if (existsSync(path)) {
        // Unreadable: not a handshake of ours, or junk. Replace it so the panels can read something.
        writeHandshake(path, own);
        this.handshakeHeld = true;
        log.info(`handshake written to ${path} (over an unreadable file)`);
        return "replaced";
      }
      if (!claimHandshake(path, own)) return "lost";
      this.handshakeHeld = true;
      log.info(`handshake written to ${path}`);
      return "claimed";
    }
    if (current.pid === process.pid) {
      if (current.port === own.port && current.token === own.token) return "kept";
      writeHandshake(path, own);
      return "replaced";
    }
    const alive = await handshakeOwnerAlive(current);
    if (this.closed) return "closed";
    const again = readHandshake(path);
    if (again === null || again.pid !== current.pid || again.port !== current.port) return "lost";
    if (!alive) {
      writeHandshake(path, own);
      this.handshakeHeld = true;
      log.info(`handshake written to ${path} (its owner, pid ${current.pid} on port ${current.port}, is gone)`);
      return "replaced";
    }
    if (this.handshakeHeld) return "yielded";
    if (Date.now() - this.listeningAt < this.handshakeGraceMs) {
      if (!this.handshakeDeferralLogged) {
        this.handshakeDeferralLogged = true;
        log.info(
          `another bridge (pid ${current.pid}, port ${current.port}) holds ${path}; leaving it for ${Math.round(this.handshakeGraceMs / 1000)} s ` +
            "in case it is short-lived, then taking it over",
        );
      }
      return "deferred";
    }
    writeHandshake(path, own);
    this.handshakeHeld = true;
    log.warn(
      `took over ${path} from another bridge (pid ${current.pid}, port ${current.port}); ` +
        "panels will connect here after they are reloaded, and that server keeps the ones it has",
    );
    return "taken";
  }

  private verifyUpgrade(
    req: IncomingMessage,
    done: (ok: boolean, code?: number, message?: string) => void,
  ): void {
    if (this.states.size >= this.maxConnections) {
      log.warn(`rejecting upgrade: ${this.states.size} connections already open`);
      done(false, 503, "too many connections");
      return;
    }
    // Loopback binding alone does not stop a browser (WebSockets are exempt from
    // the same-origin policy). Allowlist the Origin — an absent one (UXP panels
    // send none) and a loopback one are fine; a web page's Origin is always a
    // real web origin or the literal "null" (sandboxed/file/data documents),
    // neither of which is loopback, so both are rejected.
    if (!this.originAllowed(req.headers.origin)) {
      log.warn(`rejecting upgrade from origin ${JSON.stringify(req.headers.origin)}`);
      done(false, 403, "forbidden origin");
      return;
    }
    // Host must be loopback too (DNS-rebinding guard: a rebinding page sends the
    // attacker hostname here, not the resolved IP).
    const host = req.headers.host;
    if (typeof host === "string" && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) {
      log.warn(`rejecting upgrade with non-loopback host ${host}`);
      done(false, 403, "forbidden host");
      return;
    }
    done(true);
  }

  private originAllowed(origin: string | undefined): boolean {
    if (origin === undefined) return true; // UXP panels send no Origin header.
    // UXP panels (Photoshop 2026 on Windows, verified) send the literal
    // "file://". Browsers never send that for a local document — they send the
    // word "null" — so accepting it does not reopen the drive-by hole; the
    // token remains the real gate.
    if (origin === "file://") return true;
    if (this.allowedOrigins.has(origin)) return true;
    try {
      return LOOPBACK_HOSTNAMES.has(new URL(origin).hostname);
    } catch {
      return false; // "null", "file://", or malformed — reject.
    }
  }

  private onConnection(socket: WebSocket): void {
    const state: SocketState = {
      authed: false,
      pending: new Map(),
      missedPings: 0,
      authTimer: setTimeout(() => {
        if (!state.authed) {
          log.warn("closing socket that did not authenticate in time");
          socket.close(4001, "authentication timeout");
        }
      }, this.authDeadlineMs),
    };
    state.authTimer.unref?.();
    this.states.set(socket, state);

    socket.on("message", (data) => this.onMessage(socket, state, data.toString()));
    socket.on("close", () => this.onClose(socket, state));
    socket.on("error", (error) => log.warn("panel socket error", error));
  }

  private onMessage(socket: WebSocket, state: SocketState, raw: string): void {
    let frame;
    try {
      frame = parsePanelFrame(raw);
    } catch (error) {
      log.warn("dropping malformed frame from panel", error);
      return;
    }

    // Any inbound frame is a sign of life.
    state.missedPings = 0;

    if (!state.authed) {
      if (frame.type !== "hello") {
        log.warn(`dropping ${frame.type} frame from unauthenticated socket`);
        socket.close(4001, "expected hello");
        return;
      }
      this.handleHello(socket, state, frame);
      return;
    }

    switch (frame.type) {
      case "result":
        this.settle(state, frame.id, frame.ok, frame.value, frame.error);
        return;
      case "progress":
        log.debug(`progress ${frame.id}: ${frame.message ?? ""} ${frame.progress ?? ""}`);
        return;
      case "ping":
        this.send(socket, { type: "ping", ts: Date.now() });
        return;
      case "pong":
        return;
      case "bye":
        log.info(`panel for "${state.appId}" said bye: ${frame.reason ?? ""}`);
        socket.close(1000, "bye");
        return;
      case "hello":
        // Already authenticated; a second hello is ignored.
        return;
    }
  }

  private handleHello(
    socket: WebSocket,
    state: SocketState,
    frame: Extract<ReturnType<typeof parsePanelFrame>, { type: "hello" }>,
  ): void {
    if (!this.insecure && !this.tokenMatches(frame.token)) {
      log.warn(`rejecting panel for "${frame.appId}": bad or missing token`);
      socket.close(4001, "unauthorized");
      return;
    }
    if (!(frame.appId in APPS)) {
      socket.close(4002, "unknown appId");
      return;
    }
    if (frame.protocolVersion !== PROTOCOL_VERSION) {
      log.warn(
        `panel for "${frame.appId}" speaks protocol v${frame.protocolVersion}, ` +
          `this server speaks v${PROTOCOL_VERSION}`,
      );
      socket.close(4003, "protocol version mismatch");
      return;
    }

    clearTimeout(state.authTimer);
    state.authed = true;
    state.appId = frame.appId;
    state.panelVersion = frame.panelVersion || undefined;
    state.hostVersion = frame.hostVersion || undefined;
    state.capabilities = frame.capabilities === undefined ? undefined : [...frame.capabilities];

    // Replace any earlier panel for this app (reconnect after a restart).
    const existing = this.panels.get(frame.appId);
    if (existing !== undefined && existing !== socket) {
      existing.close(4004, "replaced by newer connection");
    }
    this.panels.set(frame.appId, socket);
    // A new connection: host facts cached under the previous one may be stale (AE-16's effect catalog).
    this.epochs.set(frame.appId, (this.epochs.get(frame.appId) ?? 0) + 1);

    this.send(socket, {
      type: "welcome",
      protocolVersion: PROTOCOL_VERSION,
      serverVersion: SERVER_VERSION,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
    });
    const version = frame.hostVersion ? ` (${frame.hostVersion})` : "";
    log.info(`panel connected: ${frame.appId}${version}`);
  }

  private tokenMatches(provided: string | undefined): boolean {
    if (this.token === "") return true; // insecure mode has no token
    if (provided === undefined) return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(this.token);
    // Constant-time, and length-guarded (timingSafeEqual throws on a mismatch).
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private settle(
    state: SocketState,
    id: string,
    ok: boolean,
    value: unknown,
    error: { code: string; message: string; line?: number } | undefined,
  ): void {
    const waiting = state.pending.get(id);
    if (waiting === undefined) {
      log.debug(`result for unknown or already-settled call ${id}`);
      return;
    }
    state.pending.delete(id);
    if (waiting.timer !== undefined) clearTimeout(waiting.timer);
    if (ok) {
      waiting.resolve((value ?? null) as JsonValue);
    } else {
      const appId = state.appId ?? "after_effects";
      // The wire code travels in details (UNKNOWN_COMMAND reads differently in guard()); message stays the host's text.
      waiting.reject(
        new ScriptError(appId, error?.message ?? "script failed without a message", error?.line, error === undefined ? {} : { code: error.code }),
      );
    }
  }

  private onClose(socket: WebSocket, state: SocketState): void {
    clearTimeout(state.authTimer);
    if (state.appId !== undefined && this.panels.get(state.appId) === socket) {
      this.panels.delete(state.appId);
      log.info(`panel disconnected: ${state.appId}`);
    }
    // Fail any in-flight calls rather than letting them hang to their timeout.
    for (const [, pending] of state.pending) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.reject(new AppDisconnectedError(state.appId ?? "after_effects", "socket closed"));
    }
    state.pending.clear();
    this.states.delete(socket);
  }

  private pingAll(): void {
    for (const [socket, state] of this.states) {
      if (!state.authed) continue;
      if (state.missedPings >= MAX_MISSED_PINGS) {
        log.warn(`panel for "${state.appId}" missed ${state.missedPings} pings — terminating`);
        socket.terminate();
        continue;
      }
      state.missedPings += 1;
      this.send(socket, { type: "ping", ts: Date.now() });
    }
  }

  private execute(
    appId: AppId,
    name: string,
    params: JsonValue | undefined,
    options?: EvalOptions,
  ): Promise<JsonValue> {
    if (!this.panels.has(appId)) {
      return Promise.reject(new AppNotConnectedError(appId, this.connectHint(appId)));
    }
    // Chain behind any in-flight command for this app; look the socket up when
    // the task actually runs, so a mid-queue reconnect is handled correctly.
    const prior = this.appQueues.get(appId) ?? Promise.resolve();
    const run = prior.catch(() => {}).then(() => this.dispatch(appId, name, params, options));
    this.appQueues.set(appId, run.catch(() => {}));
    return run;
  }

  private dispatch(
    appId: AppId,
    name: string,
    params: JsonValue | undefined,
    options?: EvalOptions,
  ): Promise<JsonValue> {
    const socket = this.panels.get(appId);
    const state = socket ? this.states.get(socket) : undefined;
    if (socket === undefined || state === undefined) {
      return Promise.reject(new AppNotConnectedError(appId, this.connectHint(appId)));
    }

    const id = randomUUID();
    const timeoutClass: TimeoutClass = options?.timeoutClass ?? "slow";
    const timeoutMs = this.resolveTimeout(options, timeoutClass);

    return new Promise<JsonValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(id);
        reject(new EvalTimeoutError(appId, timeoutMs));
      }, timeoutMs);
      state.pending.set(id, { resolve, reject, timer });
      try {
        this.send(socket, { type: "cmd", id, name, params: params ?? null, timeoutClass });
      } catch (error) {
        clearTimeout(timer);
        state.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private resolveTimeout(options: EvalOptions | undefined, timeoutClass: TimeoutClass): number {
    if (options?.timeoutMs !== undefined) return options.timeoutMs;
    switch (timeoutClass) {
      case "fast":
        return FAST_TIMEOUT_MS;
      case "slow":
        return this.options.defaultTimeoutMs;
      case "render":
        // Renders run for minutes, but keep a generous ceiling so a silent panel
        // cannot wedge the app's command queue forever; the job registry (a
        // later phase) will own long-render lifecycles properly.
        return RENDER_CEILING_MS;
    }
  }

  private connectHint(appId: AppId): string {
    const app = APPS[appId];
    if (app.lane === "os-script") {
      return `Open ${app.displayName}; it is driven directly and needs no panel.`;
    }
    const menu = app.panel === "uxp" ? "Plugins" : "Window > Extensions";
    return `Open ${app.displayName} and launch the brainferno-mcp-bridge panel from its ${menu} menu.`;
  }

  private send(socket: WebSocket, frame: ServerFrame): void {
    socket.send(JSON.stringify(frame));
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    if (this.handshakeTimer !== undefined) clearInterval(this.handshakeTimer);
    if (this.handshakeGraceTimer !== undefined) clearTimeout(this.handshakeGraceTimer);
    for (const state of this.states.values()) {
      clearTimeout(state.authTimer);
      for (const [, pending] of state.pending) {
        if (pending.timer !== undefined) clearTimeout(pending.timer);
        pending.reject(new AppDisconnectedError(state.appId ?? "after_effects", "bridge shutting down"));
      }
      state.pending.clear();
    }
    for (const socket of this.panels.values()) socket.close();
    this.panels.clear();
    this.states.clear();
    const handshakePath = this.handshakePath();
    if (!this.insecure && handshakePath !== undefined) {
      removeHandshake(handshakePath);
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
