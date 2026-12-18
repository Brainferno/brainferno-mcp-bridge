# The handshake file and short-lived servers

Relevant to `~/.brainferno-mcp-bridge/bridge.json`, the file the panels read to find the server's
port and token (`packages/server/src/bridge/handshake.ts`, the keeper in `socket.ts`).

Seen live on macOS 26, 2026-12-17, while three brainferno-adobe-bridge servers ran (three Claude
Code windows): no `bridge.json` at all, so a reloaded panel found nothing.

- **`claude mcp get <name>` and `claude mcp list` start a short-lived server** to report
  "Connected". It lives well under a second (the file was present for about 20 ms during `get`
  and about 420 ms during `list`, polled at 20 ms). Before the fix it wrote its own entry over
  the live server's and removed it on exit, as the ownership rule allows (the file was its own),
  so the long-lived servers' panels had no file until one of them restarted.
- **The keeper, since the fix:** every hub checks the file at listen and then every 5 s
  (`handshakeCheckIntervalMs`). A missing file is claimed with an exclusive create (two claimants
  cannot both win; the loser reads again next time). A file whose owner is gone is replaced: gone
  means its pid is dead or nothing accepts a connection on its port, since a hard-killed server
  leaves its file behind and pids are reused. A live owner keeps the file for 10 s after this hub
  started listening (`handshakeGraceMs`), then this hub takes it over, so the newest long-lived
  server still gets the panels on their next reload, as before, while a short-lived one never
  does. A hub whose file vanished under it writes its entry again within the interval.
- **What that means with several windows open.** The `pid` in `bridge.json` is the server that
  most recently passed its 10 s grace, not the one that started last. When that server exits,
  the next older one takes the file back within about 5 s. A panel still stays on the server it
  already joined until it reconnects.
- **Checked with two real servers** (`dist/index.js`, scratch `HOME`, `BRAINFERNO_MCP_HANDSHAKE_FILE`
  on a temp path, 2026-12-17): the second deferred, a 0.7 s transient left the file alone, the
  takeover came about 10 s after the second started, its clean exit removed only its own entry,
  and the first healed the file about 4 s later. A check against the real config and the running
  Claude Code windows needs the operator's hands (a server restart).
