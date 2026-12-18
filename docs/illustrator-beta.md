# Illustrator: Adobe's official MCP server (the delegate lane)

Adobe Illustrator **31 or later** (the 2027 release) ships a built-in MCP server on your machine at
`http://localhost:18412/v1/mcp` (Streamable HTTP, Bearer key), switched on from Illustrator's
**MCP & Tools (beta)** preferences. Before 31.0 it lived only in Illustrator (Beta) 30.x, which is
where the first probes ran ([`docs/spikes/01-illustrator-beta-tools.md`](spikes/01-illustrator-beta-tools.md),
[`docs/spikes/12-illustrator-beta-sweep.md`](spikes/12-illustrator-beta-sweep.md)). The tool set
depends on the build and on Adobe's feature flags: the live check on 31.0.1
([`docs/spikes/16-adobe-2027-apps-review.md`](spikes/16-adobe-2027-apps-review.md), macOS,
2026-12-15) found the Beta's tools plus one, `FindObjects`. It can create documents, artboards,
layers, and groups; move, scale, rotate, and restyle objects; replace text and fonts; export; and
capture previews. It **cannot draw new shapes, paths, or text**, **cannot save a `.ai`**, and has
no run-script escape hatch (drawing and text tools exist in the build, but 31.0.1 did not expose
them to external clients). It runs only while Illustrator is open with the server enabled.

That is exactly complementary to `brainferno-mcp-bridge`'s own Illustrator lane (the `ai_*` tools, which
drive ExtendScript to **draw new art and save** the full DOM). So the two compose: our tools draw and
save; Adobe's arrange, restyle, analyze, and export.

The same pass-through for Photoshop, After Effects and Premiere Pro is coming soon: Adobe has
announced their MCP servers for a private beta in early 2027, and work here starts once Adobe
has each in beta (README, "Coming soon").

There are two ways to use Adobe's server. Both are fine under Claude Code.

## Get your key

In Illustrator, open the **MCP & Tools (beta)** preferences pane. Copy the URL and key (or the
ready-made `claude mcp add …` command). The key looks like `ilst_<64 hex>`, is unique per install,
and stays valid until you **regenerate** it (which invalidates the old one). The release app and
Illustrator (Beta) each have their own key: a key copied from the Beta gets a `401` from the release
build. Treat it as a secret.

## Model A — side-by-side (zero code)

Register Adobe's server directly with Claude Code, alongside `brainferno-mcp-bridge`:

```bash
claude mcp add --transport http \
  --header "Authorization: Bearer ilst_<your-key>" \
  --scope user illustrator http://localhost:18412/v1/mcp
```

Adobe's tools then appear next to ours. Simplest, but you get two overlapping Illustrator
menus and our pipeline tools can't call Adobe's.

## Model B — through brainferno-mcp-bridge (the delegate lane)

Give `brainferno-mcp-bridge` the key and it proxies Adobe's server behind three tools, so everything is one
server and the key stays on the server side (never in your Claude config, never sent to the model):

- `ai_beta_status` — is Adobe's server reachable, and how many tools does it expose?
- `ai_beta_list_tools` — the exact tools this Illustrator build offers (names + descriptions).
- `ai_beta_call` — run one of them: `{ "tool": "<name>", "arguments": { … } }`.

The names keep the `ai_beta_` prefix from the Beta days; Adobe still labels the feature beta inside
the release app.

Set the key one of two ways (env wins):

```bash
# either an env var in your MCP server config…
BRAINFERNO_MCP_ILLUSTRATOR_KEY=ilst_<your-key>

# …or ~/.brainferno-mcp-bridge/config.json (chmod 600):
# { "illustratorKey": "ilst_<your-key>" }
```

The delegate tools are registered only when a key is set. The connection is **lazy** — it dials
Illustrator on first use, so if Illustrator is closed you get an actionable error, and it
reconnects automatically once you open it.

### What an error means

Every failure says what happened and what to do next, and `ai_beta_status` reports the kind as
`reason`:

| `reason` | What happened | What to do |
| --- | --- | --- |
| `unreachable` | Nothing answers at the address: Illustrator is closed, or the server is off. | Open Illustrator 31 or later with a document and turn the server on in MCP & Tools (beta). |
| `unauthorized` | The server answered HTTP 401: the key was regenerated, or it is the other app's key. | Copy the current key from the pane and re-run the installer (or set `BRAINFERNO_MCP_ILLUSTRATOR_KEY`). |
| `not-mcp` | Something answers, but not an MCP server. | Check `illustratorUrl` (or `BRAINFERNO_MCP_ILLUSTRATOR_URL`) against the address the pane shows. |
| `tool-missing` | This build has no tool of that name. | Run `ai_beta_list_tools`; the set depends on the build and its flags. |
| `paused` | The server says it is paused. | Resume it in the pane, then call again. |
| `rate-limited` | The per-tool rate limit; the message carries the server's `Retry-After`. | Wait that long and call again. |
| `timeout` | A tool call timed out and **may have run** (each call is one undo entry); a timed-out status or list changed nothing. | Check the document; call again only if the change is missing. |

"Nothing ran" in a message means the call never reached Illustrator. Only a connection that drops
in the middle of a tool call (a reset, a hang-up) says instead that the call may have run: a
refused connection says nothing ran even on a cached connection, since Adobe's server closes the
TCP connection after every answer and a closed Illustrator shows up as a refusal, and a failed
`ai_beta_status` or `ai_beta_list_tools` never says it, since those change nothing. A JSON-RPC error from a live connection
keeps it; a transport failure, or any HTTP-level error on a live connection, drops it, and the
next call reconnects. (Seen live on 31.0.1: the server accepts any `Mcp-Session-Id`, so a
restarted Illustrator does not wedge a kept connection; the client still drops on any HTTP error.)

**The port range.** Adobe's server picks its port from a range that starts at 18412 and moves on
when a port is taken. When the URL is the default and 18412 does not answer, the delegate probes
the next four ports with a key-free `initialize` (the server answers one with a JSON-RPC 401 that
asks for a bearer token) and connects only where a server answers that way; `ai_beta_status` then
shows the address in use and the ports it probed. The same scan runs when something that is not an
MCP server holds 18412. The key never goes to a port that did not ask for one, and a URL set by
hand is never widened. Two limits: a second Illustrator (the Beta, say) holding 18412 with its own
key reads as a rejected key, not as a reason to scan, so set `illustratorUrl` to the address the
right app's pane shows; and the range's bounds are not known, so four ports is a guess. Not seen
live yet: Illustrator on a port other than 18412.

**Incremental discovery.** A build with Adobe's `EnableMCPIncrementalDiscovery` flag lists three
meta-tools (`GetDocumentContext`, `GetDomainTools`, `ExecuteTool`) in place of the flat set.
`ai_beta_status` then reports `incrementalDiscovery: true` with a note: run `GetDomainTools` for
a domain (Create, Style, Modify, Organize, Inspect, Document) through `ai_beta_call` to list its
tools, and run those through `ExecuteTool`. Every build checked so far listed the flat set.

> This runs on your machine (Adobe's server is on *your* localhost). A remote/cloud Claude session
> cannot reach it. To enumerate the real tool list, run `ai_beta_list_tools` locally with
> Illustrator open.

## Installer

`npm run install-cc` asks for the Illustrator key: paste the whole `claude mcp add … Bearer ilst_…`
line Illustrator shows, or just the key. The installer checks it against the endpoint right away
(accepted / Illustrator not running / refused) and saves it to `~/.brainferno-mcp-bridge/config.json`
(`illustratorKey`). Flags: `--illustrator-key`, `--illustrator-url`, `--no-illustrator`.

If Adobe changes the endpoint or key format in a later release, nothing in the tools needs to
change: set the new address as `illustratorUrl` in `config.json` (or
`BRAINFERNO_MCP_ILLUSTRATOR_URL`), paste the new key, and re-run the installer. If the pasted
`claude mcp add` line carries a different URL, the installer stores it automatically. Only if
Adobe changes the transport (away from Streamable HTTP + bearer) would
`src/drivers/illustrator-delegate.ts` need an edit.

On macOS, when both the release app and Illustrator (Beta) are installed, pin which one the `ai_*`
tools drive (`illustratorApp`, see the README); the delegate lane is unaffected, since it talks to
whichever app holds the key you pasted.

## Live checks

- Illustrator (Beta) 30.x, 2026-08-28: every one of its 46 tools was called against a test
  document (35 ok, 10 ok-with-quirk, 1 expected error: Vectorize without a raster). Per-tool
  arguments, return shapes and the gotchas: `docs/spikes/12-illustrator-beta-sweep.md`.
- Illustrator 31.0.1 (macOS), 2026-12-15: `ai_beta_status` and `ai_beta_list_tools` with the
  release key; one tool new since the sweep (`FindObjects`), none of the drawing tools exposed.
  Details: `docs/spikes/16-adobe-2027-apps-review.md`, section 4.
- Illustrator 31.0.1 (macOS), 2026-12-17: the classified errors, through the built driver: the
  real key (47 tools, flat set), a wrong key (`unauthorized`), a closed port (`unreachable`, no
  scan for a URL set by hand), an unknown tool (`tool-missing`), and the key-free probe against
  the live server (a JSON-RPC 401 asking for a bearer token); `not-mcp` against a local stand-in
  that answers HTML, not against Illustrator. A modal dialog open in Illustrator came back as an
  `isError` result, passed through. A real MCP stand-in (the SDK's server) stopped between two
  calls on one cached connection read as "not answering … Nothing ran". With the dialog closed, a
  burst of 100 read-only calls (60 in a row, then 40 at once) hit no rate limit; 7 of the 40
  parallel calls came back as an ordinary `isError` result, "Server busy: too many concurrent tool
  executions in progress", passed through unchanged, so a model can simply call again. Not run
  live: paused, rate limit, timeout, a connection that drops mid-call, the port scan finding a
  server. Details: spike 16, section 8, item 1.
