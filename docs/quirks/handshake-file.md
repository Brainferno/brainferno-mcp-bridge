# The handshake file and short-lived servers

Relevant to `~/.brainferno-mcp-bridge/bridge.json`, the file the panels read to find the server's
port and token (`packages/server/src/bridge/handshake.ts`, the keeper in `socket.ts`).

Seen live on macOS 26, 2026-12-17, while three brainferno-adobe-bridge servers ran (three Claude
Code windows): no `bridge.json` at all, so a reloaded panel found nothing.

- **`claude mcp get <name>` and `claude mcp list` start a short-lived server** to report
  "Connected". It lives well under a second: polled at 20 ms, the file showed for one tick or
  not at all during `get` (three runs, the command itself taking 0.8 to 1.0 s) and for about
  420 ms during `list`, so a few tens of milliseconds at most for `get`. Before the fix it wrote its own entry over
  the live server's and removed it on exit, as the ownership rule allows (the file was its own),
  so the long-lived servers' panels had no file until one of them restarted.
- **The keeper, since the fix:** every hub checks the file at listen and then every 5 s
  (`handshakeCheckIntervalMs`). A missing file is claimed with an exclusive create (two claimants
  cannot both win; the loser reads again next time). A file whose owner is gone is replaced: gone
  means its pid is dead or nothing accepts a connection on its port, since a hard-killed server
  leaves its file behind and pids are reused. A live owner keeps the file for 3 s after this hub
  started listening (`handshakeGraceMs`; a timer fires one check when the grace ends), then this
  hub takes it over, once: the newest long-lived server still gets the panels on their next
  reload, as before, while a short-lived one never does. A hub that has held the file never
  takes it from another live server (it "yields"), so two long-lived servers do not pass it back
  and forth every tick. A hub whose file vanished under it writes its entry again within the
  interval.
- **What that means with several windows open.** The `pid` in `bridge.json` is the server that
  most recently passed its 3 s grace, not the one that started last. When that server exits, the
  next older one takes the file back within about 5 s, so a panel that reconnects in that window,
  or a Connect pressed within 3 s of a restart, joins the other window's server and stays there
  until it reconnects again. The rebuild routine (kill this window's server, reconnect) is
  unchanged otherwise: the kill removes the file, and the new server claims it at once.
- **Checked with two real servers** (`dist/index.js`, scratch `HOME`, `BRAINFERNO_MCP_HANDSHAKE_FILE`
  on a temp path, 2026-12-17): the second deferred and took over about 3 s after it started, both
  then ran 20 s side by side with one owner and one takeover, a 0.8 s transient left the file
  alone, the newer server's clean exit removed only its own entry, and the older one healed the
  file within 5 s.
- **Checked against the real config (macOS, 2026-12-18, merged build `f60bc0f`).** With six other
  windows' servers running on the old code and no `bridge.json` at all, the operator killed this
  window's server and reconnected: the new server claimed the file at once (its own pid, port
  7897, mode 600). Then `claude mcp get brainferno-adobe-bridge` (0.8 s) and `claude mcp list`
  (13 to 17 s), each reporting "Connected", were run under a 20 ms watch of the file, twice: not
  one change in about 1,700 polls, so the transient saw a live owner inside its 3 s grace and left
  the file alone. The owner's port accepted a TCP connection throughout. Windows has the unit
  tests only.
