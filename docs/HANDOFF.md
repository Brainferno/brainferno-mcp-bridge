# Hand-off notes (for a new Claude Code session, any machine)

Read this first, then `docs/BUILD_PLAN.md` (Phase 6) and the live-run notes in `docs/spikes/`.

## Where the project stands (2026-12-18)

- Public repo `Brainferno/brainferno-mcp-bridge` (renamed from `adobe-cc-mcp` for Adobe's
  trademark rules), Apache-2.0, `main` is the release branch. CI on every push covers
  **Windows and macOS** on Node 20/22 — the two platforms Adobe ships Creative Cloud for, and
  so the only ones this software supports. (The extra build runner in `ci.yml` is just a fast
  machine for the platform-independent tests; the comment there explains it.)
  The current release is the latest `vX.Y.Z` tag (the README's npm badge shows it; no doc
  names the number by hand); npm packages `brainferno-mcp-bridge` and
  `@brainferno/mcp-bridge-protocol` published with trusted publishing — a `vX.Y.Z` tag
  publishes and creates the GitHub release by itself. See **Releasing** below.
- Everything is verified live on **Windows 11** with the Adobe 2026 apps: Photoshop 21
  (+ `ps_batch_play`, unit-tested only since X-01 — see the next bullet),
  After Effects 34 (+ `ae_run_script`, live on After Effects 26.5 since AE-01 — see the AE-01
  bullet; + `ae_find_layers`, `ae_batch`, `ae_undo` and `ae_redo`, live since AE-03 — see the
  AE-03 bullet), Premiere Pro 29, Illustrator 7 (+ Adobe's own via `ai_beta_call`; the count depends on the Illustrator build),
  Audition 12, Media Encoder 6, audio/ffmpeg 9, pipelines 4, jobs 4. (`tool-counts.test.ts`
  checks the "Expect N tools" line below and the README's per-app headers; it does not check
  this line, so update it by hand from the numbers the test reports.)
- **X-01 (raw-script contract and gate).** `cc_eval_script`, `ps_batch_play` and the new
  `cc_get_capabilities` are always registered; the raw tools refuse unless
  `BRAINFERNO_MCP_ALLOW_RAW_SCRIPTS` names the app, and return one envelope
  (`packages/server/src/tools/raw-script.ts`).
  - **Verified live on After Effects 26.5 (Windows 11, 2026-10-09)** with the gate set to
    `after_effects`, 18 probes, all as designed: completion values (statement lists, function
    declarations, IIFEs, `undefined` → `null`); `__log` and its 200-line cap; declared vars stay
    local to the call; a non-ASCII string round-trips; a SyntaxError and a runtime error come back
    as `ok: false` with `line` = `bodyLine` = the line in the caller's script (ExtendScript reports
    lines relative to the innermost eval, so the calibration gives `lineBase` 0); returning
    `app.project` is refused as a host object in milliseconds, while plain data built from host
    values passes; a script that put data on `Object.prototype` is reported and the host is
    healed for the next call; refusals for Audition and Photoshop are plain text and never
    dispatched; `cc_get_capabilities` reports the panel's version and host version from its
    hello; one audit line per call, with no payload. The stock After Effects engine has no data
    members of its own on `Object.prototype` (no stray keys in any envelope).
  - **Still unit-tested only:** the same wrapper on Illustrator (os-script lane) and Audition; the
    in-band `_obj: "error"` detection in `ps_batch_play`; and in the os-script lane, the
    runner-failure classification (it keys on PowerShell's `New-Object` / COM error text and
    osascript's trailing error number — check the real texts) and the macOS `with timeout of`
    wrapper around `do javascript`.
- **AE-16 (After Effects error quality).** A failed `ae_*` call names the tool and its arguments,
  where its line falls (a body line with the code around it, a shared helper, or outside the
  tool's code), what exists where a lookup missed, what to do next, and "did you mean" names
  (`evaluateAe` and `HELPERS` in `packages/server/src/tools/after-effects.ts`).
  - **Verified live on After Effects 26.5 (Windows 11, 2026-10-10)** with the typed tools only
    (the optional disconnect probe skipped). The probes settled the open host facts:
    `PropertyType.PROPERTY` exists; `canAddProperty` is case-sensitive for match names and takes
    display names (`EFFECT_DISPLAY_NAMES_ACCEPTED` is now `true`); cameras and lights have no
    Effect Parade or Mask Parade; a failing statement inside an `else if` branch reports its own
    line; calls that failed before changing anything left no undo entry. Card Dance is
    `APC CardDanceCam`, with 12 empty-named parameters that showed up as noise in the lists.
  - **Still unit-tested only:** leaving those empty names out of lists by name (changed after the
    live run), and the display-name refusal note that `EFFECT_DISPLAY_NAMES_ACCEPTED = true`
    selects. Details and the two follow-ups (no "did you mean" past the 20 names a list shows; the
    `app.effects` count and read time not recorded): `docs/spikes/06-aftereffects-tools-live.md`.
- **AE-01 (`ae_run_script`).** A raw ExtendScript in After Effects as one undo step, registered
  with the typed tools in `registerAfterEffectsTools` and built on the X-01 contract: the same
  wrapper, envelope, gate and audit line (`runRawScript` and `aeArgsLiteral` in
  `packages/server/src/tools/after-effects.ts`). Around the wrapper it adds the undo group
  (`undoGroupName`), `args` as `__args` (an ES3 literal, at most 32 levels deep), dialog
  suppression (`suppressDialogs`, default on), `alert`/`confirm`/`prompt` shims that fail the
  call instead of opening a dialog (only for a bare call in the script's own text: global code
  and `Window.alert`/`$.global.alert`/`this.alert` still reach After Effects' dialogs), and a
  plain-text refusal, before dispatch, of a script that names `app.beginUndoGroup`,
  `app.endUndoGroup`, `app.beginSuppressDialogs` or `app.endSuppressDialogs`. An end call that
  fails after the script ran is added to the envelope's error, keeping the value and logs; one
  that fails after the call itself threw is added to that thrown message. The description
  keeps its safety text within the 2,048 characters Claude Code shows. The audit payload is the
  JSON of `{ script, args }` (`args` `{}` when left out), built with the new `auditJson` in
  `raw-script.ts`.
  `cc_get_capabilities` has an `ae_run_script` row. No panel change: the CEP panel's `eval`
  command carries it.
  - **Verified live on After Effects 26.5 (Windows 11, 2026-10-12)** with the gate set to
    `after_effects`, against the AE-01 prompt's acceptance tests: one Ctrl-Z (and one Redo) for a
    two-layer script, with "Undo <undoGroupName>" in the Edit menu, and no undo entry for a
    read-only call; `line` = `bodyLine` for a runtime, native, syntax and thrown error; `__args`,
    `__log` and the shims reach the script, the After Effects helpers do not; the managed-call
    refusal; a project switch inside the group returns ok and resets the undo history; later calls
    wait behind a timed-out script. Suppression hid an export warning and the missing-font dialog
    when the script opened a project, and each blocked without it; the texts name those and
    promise no more. Found, and now in the model-facing texts: with suppression on, opening another
    project saves the open one's unsaved changes over its file without asking (close it with
    `CloseOptions.DO_NOT_SAVE_CHANGES` first to discard them, which the consent run below saw
    work without a prompt; AE-01 probe 10's call timed out behind an open dialog, so its outcome was
    read from the files afterwards); After
    Effects reads a number below about 2.2e-308 as 0 and returns numbers with 15 significant
    digits. Also found: a script cannot read the Undo label (`app.findMenuCommandId` returns 0 for
    it). Details: `docs/spikes/06-aftereffects-tools-live.md`.
  - **Project-switch OK, chat only (the refuse-first guard verified live on the current build,
    2026-10-13; the per-close and later-calls risk texts unit-tested only).** A script that closes or
    replaces the open project is never sent on its first call: `projectSwitchCalls` (the
    trigger), `PROJECT_INFO` as the read-only check, then a plain-text refusal (`switchRefusal`,
    with `riskSentence`: for each call, what the live run below saw it do with unsaved changes, or
    that it was not tried; a close counts as one `CloseOptions` value only when its own argument
    is that value, per `closeOptionsOf`) that the model passes on to the operator in the chat.
    `allowProjectSwitch: true` runs the same call (same script, `args` as sent with `{}` for left
    out, and `suppressDialogs`) only if this session refused it within the last 10 minutes, once
    (`SwitchRefusals`, one per `McpServer`; a session is one MCP connection, so in Claude Code a
    window's subagents and its conversations after `/clear` are expected to share it, not
    verified live). The approved call does not read the project again; the refusal says so.
    `cc_eval_script` refuses such an After Effects script and points to `ae_run_script`. The audit
    line carries `consent=needed` on the refusal and `consent=flag` on the run. The server cannot
    tell whether the operator was asked: the guard only makes sure a refusal stating the risk
    reached the model first (the audit line records the pair); the asking happens in the chat,
    where the operator can see the model's tool calls. Owner decision 2026-10-12: no MCP
    elicitation, because in the live check Claude Code 2.1.296 in a Windows 11 terminal, in three
    tries (auto mode twice, after 11 s and 14 s; manual once, after 1 s), advertised form
    elicitation, did not show the question, and answered `accept {allowProjectSwitch: false}` by
    itself while the operator saw nothing (no Elicitation hook in user or project settings;
    managed settings not checked conclusively). **Seen live on After Effects 26.5x89 (Windows 11,
    2026-10-12) on the earlier build (afd2b21)**, whose refusal had older wording and whose flag
    ran with no refuse-first guard: a plain-text refusal with the project's name and state, a run
    after `allowProjectSwitch: true` (audit `refused consent=needed`, then `run consent=flag`),
    `cc_eval_script`'s refusal; a script could not wrap `app.open`, `app.project.close` or
    `app.newProject` (assigning to them was silently ignored; the other calls were not probed), so
    the text scan is the only guard. **Rechecked live on After Effects 26.5x89 (Windows 11,
    2026-10-13) on build bd1fd51, from Claude Code:** the refusal in its current wording (a project
    with no file, the "not verified live" and "as it is now" sentences); a flag with no matching
    refusal refused; a flag sent 10 min 4 s after the refusal refused as expired; the approved
    call run once; its second use refused. Claude Code's MCP log kept no per-call audit lines.
    What After Effects did with a project's unsaved changes ("saved" = the project has a file):

    | Call | suppressDialogs | Project | Seen live |
    | --- | --- | --- | --- |
    | `app.open` | on | saved | no prompt; saved over the file (probe 10, F2) |
    | `app.openFast` | on | saved | the same (T2) |
    | `app.newProject` | on | saved | the same (T1) |
    | `app.open` | on | never saved | After Effects' save prompt anyway, blocking After Effects (the call timed out); after Don't Save the other project was not opened (T3) |
    | `app.open` | off | saved | save prompt, blocking (the call timed out); after Don't Save the other project opened, file unchanged (T7) |
    | `close(PROMPT_TO_SAVE_CHANGES)` | on | saved | no prompt; saved over the file (T4) |
    | `close(DO_NOT_SAVE_CHANGES)` | on / off | saved | no prompt; changes thrown away, file unchanged (T5on / T5) |
    | `close(DO_NOT_SAVE_CHANGES)` | on | never saved | no prompt; afterwards the open project had no file and no items (t4#0) |
    | `close(SAVE_CHANGES)` | off | saved | no prompt; saved over the file (T6) |

    Details and the test ids: `docs/spikes/06-aftereffects-tools-live.md`, "AE-01 consent live
    run".
  - **Still unit-tested only:** the end-call notes — a second `endUndoGroup` does not fail, and
    ExtendScript has no getter literals to make the wrapper throw (R10); the refused audit line
    with the gate off (the refusal text was seen live); `Window.alert` and global code that calls
    `alert`, not probed live by design; and these parts of the refuse-first guard: `false` is
    never let through; the key's `suppressDialogs` part; 64 per session; per session; the OK kept
    when After Effects is not connected; nothing recorded after a failed or cancelled check; the
    remote line; and the risk texts `closeOptionsOf`'s per-close rule and the later-calls
    sentence.
  - **Not tried live:** `app.quit` and `app.restart` (any case); `app.openFast` and
    `app.newProject` with suppression off or on a never-saved project; `close(SAVE_CHANGES)` with
    suppression on; `close(PROMPT_TO_SAVE_CHANGES)` with suppression off; `close(SAVE_CHANGES)` or
    `close(PROMPT_TO_SAVE_CHANGES)` on a never-saved project; `app.open` with suppression off on a
    never-saved project; `close(DO_NOT_SAVE_CHANGES)` with suppression off on a never-saved
    project. The refusal says "not verified live" for each of these, and an expected save prompt
    as expected.
- **AE-03 (name addressing, `ae_find_layers`, `ae_batch`, `ae_undo` / `ae_redo`).** Every `ae_*`
  tool that takes a composition or a layer takes it by name too (`compName`, `layerName`,
  `parentName`); the server refuses both or neither of a pair before dispatch, and the helpers
  `__compNamed` / `__layerNamed` resolve a name exactly, failing with the matches for a repeated
  one. `ae_batch` concatenates the 19 batchable tools' bodies (`xxxBody`, `AE_BATCH_OPS`) into one
  script with one undo group (`buildAeBatch`); `atomic` rolls back in the same eval with Edit >
  Undo (id 16), checked by an empty sentinel folder. `ae_undo` / `ae_redo` run ids 16 and 2035.
  Index-based scripts are byte-identical to b2f9060 (`test/ae-sample-bodies.b2f9060.json`), except
  `ae_add_marker` (its layer lookup moved before the group) and `ae_queue_render` (a repeated name).
  - **Probed live on After Effects 26.5x89 (Windows 11, 2026-10-13)** before the build, through
    `cc_eval_script` on a scratch project: the Undo and Redo command ids, that
    `findMenuCommandId("Undo")` is Edit > Purge > Undo, that an Undo takes effect inside the same
    eval, that an empty group makes no undo entry, that Undo with nothing to undo is a silent
    no-op, and that a render-queue add and an Essential Graphics add are undone by one Undo. The
    operator saw no dialog. Details: `docs/spikes/06-aftereffects-tools-live.md`, "AE-03 probes",
    and `docs/quirks/ae-undo-redo.md`.
  - **Verified live on After Effects 26.5x89 (Windows 11, 2026-10-13)** with the gate off, through
    the new tools on the scratch project: a five-operation batch (create a comp, three layers by
    `compName`, one edit by `layerName`) as one undo step, no `__acm_batch` folder left, and
    `nameToIndex` right; one `ae_undo` removed it all and `ae_redo` brought it back; an atomic
    batch failing in operation 3 (and in operation 1) undid itself and kept the operator's earlier
    edit as the newest undo step; a non-atomic batch failing in operation 1 changed nothing and
    said not to press Ctrl-Z; the repeated-layer and repeated-composition messages, `parentName`,
    the self-parent refusal, `ae_add_marker` by `layerName`; `ae_find_layers` for precomp,
    adjustment, shape, text, null and solid layers and its text and name filters; a 200-operation
    batch (under 73 s of wall clock, including the model's own time), shown in the Edit menu as
    "Undo L8 200 markers". Details: spike 06, "AE-03 live run".
  - **Unit-tested only:** `ae_find_layers` for footage, camera and light layers (no typed tool adds
    a camera or a light); a batch rollback that fails (`rolledBack: false`); `ae_render_comp`'s
    repeated-name check. Not tried: a non-English After Effects (the fixed ids are expected not to
    depend on the UI language).
- **macOS run on 2026-08-28** (macOS 26, Adobe 2026 apps, Node 26): panels, Illustrator via
  osascript, previews, ffmpeg all fine as written. Two real bugs fixed — the aerender path
  (`Folder.appPackage` is the `.app` itself on macOS) and Media Encoder (nested console bundle,
  the ini must exist in the outer bundle's `Contents/Resources`, the renderer must be tracked
  and SIGKILLed on stop). Details and the reasoning: `docs/spikes/13-macos-live.md`.
- **The Mac runs the Adobe 2027 apps (since 2026-12-15).** Photoshop 28.1.0 (updated 2026-12-18),
  Premiere Pro 27.0.1, After Effects 27.0.1, Audition 27.0.1, Illustrator 31.0.1 and Media Encoder
  2027. Verified live there: the Photoshop lane end to end on 28.1.0 (panel 0.3.4 connects by
  itself; create, layer, fill, list, `ps_batch_play`, `ps_export`, `ps_place_image`), the Premiere
  Pro, After Effects and Audition panels connected with their first read tools, the Illustrator
  os-script lane and delegate, and the Media Encoder console start. Not yet run on the 2027 apps:
  the rest of spike 16, section 9 (`docs/spikes/16-adobe-2027-apps-review.md`). The Windows machine
  is still on the 2026 apps.
- **Adobe's announced betas (owner rule, 2026-12-17).** A feature Adobe has announced for an
  upcoming beta is listed as "coming soon" in the README and the docs, and work on it starts
  once Adobe has it implemented and in beta. Our reading of that rule, not the owner's words:
  no lane is built against the prerelease switches found in the app bundles
  (`docs/spikes/16-adobe-2027-apps-review.md`). Today the list covers Adobe's own MCP servers in Photoshop, After Effects and Premiere Pro
  (private beta announced for early 2027) and UXP for Illustrator (public beta announced for
  spring 2027). Illustrator's MCP server has shipped (Illustrator 31) and is the `ai_beta_*`
  lane. UXP for After Effects is already in public beta (After Effects (Beta) 27.1), so it is
  not "coming soon"; spike 16, section 8, item 6 has the spike to run for it.
- **Illustrator delegate errors (2026-12-17).** Every `ai_beta_*` failure is classified
  (`classifyDelegateError`, `packages/server/src/drivers/illustrator-delegate.ts`) and says what
  to do: unreachable, unauthorized (401), not-mcp, tool-missing, paused, rate-limited (with the
  server's `Retry-After`), timeout (may have run). `ai_beta_status` reports the kind as `reason`
  and flags incremental discovery. On the default URL a closed 18412 starts a key-free probe of the
  next four ports (also when something that is not MCP holds 18412). A JSON-RPC error from a live
  connection keeps it; any HTTP-level error drops it; a refused connection reads as "nothing ran"
  in every phase (Adobe's server closes the TCP connection after each answer), and only a drop in
  the middle of a tool call reads as "may have run".
  **Run live on Illustrator 31.0.1 (macOS, 2026-12-17):** real key, wrong key, closed port,
  unknown tool, the key-free probe, a 100-call read burst that hit no rate limit (the concurrency
  cap is an ordinary `isError` result, "Server busy", passed through); `not-mcp` against a local
  stand-in. **Unit-tested only:**
  paused, rate limit, timeout, a drop mid-call, the port scan finding a server, incremental
  discovery. `docs/illustrator-beta.md`, "What an error means".
- **Handshake file keeper (2026-12-17).** `claude mcp get` and `claude mcp list` start a
  short-lived server that used to write `bridge.json` over the live server's entry and remove it on
  exit, leaving reloaded panels nothing (seen live with three windows open). The hub now checks the
  file every 5 s: claims a missing one, replaces one whose owner is gone (pid dead or port
  refusing), leaves a live owner's for 3 s and then takes it over once (a hub that has held the
  file never takes it from another live server), and rewrites its own when it vanished
  (`checkHandshake` in `bridge/socket.ts`, helpers in `bridge/handshake.ts`). **Checked
  with two real servers on a scratch HOME (macOS, 2026-12-17) and against the real config
  (macOS, 2026-12-18):** after a server restart the file was claimed at once and did not change
  during `claude mcp get` and `claude mcp list`, watched at 20 ms, twice, with six other windows'
  servers running. Windows: unit tests only. `docs/quirks/handshake-file.md`.

## Working routine that saved the most time

- Server change: `npm run build`, kill the running server, then `/mcp` → brainferno-adobe-bridge →
  reconnect in Claude Code. A plain reconnect reuses the old process.
- **Kill the right server.** With more than one Claude Code window open, each runs its own
  brainferno-adobe-bridge server, and the `pid` in `~/.brainferno-mcp-bridge/bridge.json` is the
  server that most recently passed its 3 s grace after starting (before 2026-12-17: the one
  that started last) — it may belong to another window. Find yours by its parent: the
  `node …\packages\server\dist\index.js` process whose parent is this session's `claude.exe`
  (`Get-CimInstance Win32_Process` shows `ParentProcessId` and `CommandLine`). A panel stays on
  the server it already joined until it reconnects, so it may not be on the bridge.json one.
  Since 2026-12-17, when a server exits the next older one takes the file back within about 5 s,
  so a panel that reconnects in that window, or a Connect pressed within 3 s of a restart, joins
  the other window's server (`docs/quirks/handshake-file.md`).
- **Shared mode runs one server per machine.** Only one process can hold the shared port
  (`httpPort`), so a second Claude Code window's server stops at start ("failed to connect"
  in `/mcp`). Its log line names the pid that holds the port; it leaves `bridge.json` alone
  (`startRuntime` in `packages/server/src/start.ts`). Close the other window, or reconnect
  there. Seen on macOS, 2026-11-05.
- UXP panel change (Photoshop, Premiere): reload in the UXP Developer Tool. CEP panel change
  (After Effects, Audition): close and reopen the panel.
- When a server shuts down cleanly it tells the panels "bye", and the CEP panel then engages
  its kill switch ("no reconnect until you press Connect"): press **Connect** in the panel. It
  reconnects by itself only after an abnormal drop (socket code 1006), re-reading bridge.json.
- Batch several fixes per reload; every reload needs the operator's hands.
- After moving or renaming the repo folder, run `npm install` (workspace links break).
- ExtendScript stays ES3 (`var`, no arrow functions, no `JSON`). Each app has quirks listed in
  its spike doc — read the spike before touching that app's tools.

## macOS specifics to keep in mind

- Media Encoder's console only listens when
  `/Applications/Adobe Media Encoder <year>/Adobe Media Encoder <year>.app/Contents/Resources/ame_webservice_config.ini`
  exists. Adobe ships none. The installer creates it; a terminal cannot write into the bundle
  (App Management protection, even with sudo) so the installer hands the copy to Finder via
  `osascript`. `ame_server start:true` fails fast with that path when the file is missing.
- Stopping the service: the hidden renderer is not in the console's process group; the driver
  SIGKILLs the renderer it started (SIGTERM makes Adobe's crash reporter pop up instead).
- Never `pkill -f` with a pattern that appears in your own command line (a shell running the
  command matches itself). Use `pkill -x <name>`.
- Trace which file a black-box Adobe binary opens with `fs_usage -w -f filesys` as admin
  (`osascript -e 'do shell script "…" with administrator privileges'` when there is no TTY for sudo).
- Illustrator release and Beta share the bundle name `Adobe Illustrator.app`, so an AppleScript
  *name* follows whichever is running. Pin the lane with `illustratorApp` in
  `~/.brainferno-mcp-bridge/config.json` (a bundle id: `com.adobe.illustrator` /
  `com.adobe.illustratorBeta`) or `BRAINFERNO_MCP_ILLUSTRATOR_APP`; the installer asks.

## Releasing

Full write-up with the measurements and the failure modes: `docs/spikes/14-release-process.md`.

A `vX.Y.Z` tag is the whole release: `publish.yml` runs the tests, checks the tag against
both package versions, publishes both packages to npm over OIDC, and creates the GitHub
release from the matching `CHANGELOG.md` section. Pushing that tag is the irreversible step —
npm permanently burns a version number even if you unpublish it (and unpublish is only
possible for 72 hours). Everything before the tag is a normal commit you can amend.

- **Four version spots, not three**: `package.json` (root, private), `packages/protocol`,
  `packages/server`, **and** the `@brainferno/mcp-bridge-protocol` dependency inside
  `packages/server/package.json`, which is pinned to an exact version. Then
  `npm run panels:stamp` (writes the version into the three panel manifests and their
  `PANEL_VERSION` literals — `test/panel-versions.test.ts` fails if you forget) and
  `npm install` to refresh `package-lock.json`. The workflow refuses to publish unless the
  tag equals both package versions.
- **Nothing else carries the version by hand.** The server reads it from `package.json`
  (`src/version.ts`), and the README's npm badge tracks what is published — its prose used to
  name a version and went stale within a day, twice. Keep it that way.
- **Rename `## Unreleased`** to `## vX.Y.Z — <date>` before tagging; that heading is what the
  release-notes step greps for. Dry-run it:
  `awk -v tag=vX.Y.Z '$0 ~ "^## " tag "([ —-]|$)" {on=1;next} on && /^## / {exit} on {print}' CHANGELOG.md`
- **npm is slow to catch up.** The version endpoint went live 45 s–2 min after publish and the
  `latest` dist-tag took up to ~3.5 min more. In that window `npm install -g <pkg>` still gets
  the old version, and a client with a cached packument reports `ETARGET: No matching version`
  for a version that demonstrably exists — `--prefer-online` gets past it. The publish log's
  `+ <pkg>@<version>` line is the ground truth, not `npm view`.
- **npm's "Your package is being processed" notice is normal** for the server package (~190 kB):
  the small protocol package appears instantly, the big one lags. Not a half-publish.

### Verify a release the way the last one was verified

Install it somewhere isolated and make it talk, rather than trusting the workflow's green tick:

    npm install -g brainferno-mcp-bridge --prefix /tmp/t --prefer-online

then spawn `/tmp/t/bin/brainferno-mcp-bridge` with `HOME` pointed at a scratch directory (a
fresh-machine simulation — no user config, no remote-mode port to collide with the running
server) and speak JSON-RPC over stdio: `initialize`, `notifications/initialized`, `tools/list`.
Expect 135 tools (131 before AE-03's `ae_find_layers`, `ae_batch`, `ae_undo` and `ae_redo`; 127 in v0.3.3, before `cc_get_capabilities` and the always-registered
raw-script tools `cc_eval_script`/`ps_batch_play`/`ae_run_script`; 125 as of v0.3.1, before the
`ae_add_shape`/`ae_add_mask` tools; 124 in
v0.3.0, before `ae_set_comp_props`; 113 in v0.2.2, before the mogrt, layer-style, Essential
Graphics, and PSD/AI-import tools) and the right `serverInfo` version. Two false alarms this
catches: without an isolated `HOME`, the test instance reads the real `config.json`, tries to
bind the shared-mode port 7898 that the live server already holds, and dies with `EADDRINUSE`;
and it will clobber `~/.brainferno-mcp-bridge/bridge.json`, pointing the panels at a dead port
on their next reload.

**This is how the version-drift bug was found, and the lesson worth keeping:** the server had
been telling every MCP client and every panel that it was `0.1.0` since the first release. The
version was typed out in four files — `serverInfo`, the panels' welcome frame, and two
client-identity strings — and none of them moved when `package.json` did. Nothing in CI could
notice, because every test agreed with the same wrong constant. It now comes from
`package.json` at runtime via `src/version.ts`, and `test/version.test.ts` both pins the value
and fails if a literal `version: "x.y.z"` reappears anywhere in the server source. Generalise
it: a fact that lives in more than one file will drift, and only an end-to-end check on the
built artifact will tell you.

## Picking it up on Windows

The project was built and verified on Windows first, then brought up on macOS (spike 13).
Everything below is what a fresh Windows session needs; the shared code changed since that
last Windows run, so step 6 is not optional.

1. **Prerequisites.** Windows 10/11, [Node.js](https://nodejs.org) 20+, git, Claude Code, the
   Adobe 2026 apps you want to drive, and ffmpeg for the audio tools (`winget install ffmpeg`).
2. **Get the code and check it builds.**
   `git clone` (or `git pull` on `main`), then `npm install && npm run build && npm test` —
   expect the full suite green. If the folder was moved or renamed, re-run `npm install`;
   workspace links break.
3. **Run the installer**: `npm run install-cc`. It asks which apps and local-vs-shared, then
   links the CEP panel (junction + `PlayerDebugMode` for CSXS 11–14), writes Media Encoder's
   `ame_webservice_config.ini` beside the exe in Program Files (one UAC prompt per installed year), opens or
   closes the firewall port, prints the UXP panel paths, and offers to register the server
   with Claude Code.
4. **Do not copy `~/.brainferno-mcp-bridge/config.json` from the Mac.** Two keys in it are
   machine- or platform-specific:
   - `illustratorKey` is a capability key for *that* machine's Illustrator — get a fresh one
     from Illustrator's MCP preferences and let the installer check it.
   - `illustratorApp` holds a macOS **bundle id** (`com.adobe.illustratorBeta`). On Windows
     that value is handed to COM as a ProgID and fails with "Could not reach Illustrator over
     COM". Leave it unset on Windows — the default `Illustrator.Application` is right — and
     set it only to pin a version, e.g. `Illustrator.Application.30`.
   `bridge.json` is regenerated by the server; never copy it.
5. **Open the panels.** After Effects / Audition: Window → Extensions → Brainferno MCP Bridge.
   Photoshop / Premiere Pro: load `packages/panel-uxp` and `packages/panel-uxp-ppro` in the UXP
   Developer Tool (Premiere needs Settings → Plugins → Enable developer mode, then a restart).
   Then `/mcp` → brainferno-adobe-bridge → reconnect, and `cc_connected_apps` should list them.
6. **Re-verify the lanes the macOS work touched.** Done on the primary Windows 11 machine
   2026-08-30 — all five checks below green against the live Adobe 2026 apps. Still required on
   any *other* Windows machine picking this up. The Windows branches were kept identical and
   are unit-tested, and CI runs the suite on Windows every push — but that does not replace a
   run against the real apps:
   - `ame_server start:true` then `ame_encode` — `detectConsoleExe` and the ini path were
     reworked (`iniPathFor`), and the service is stopped differently now.
   - `ae_render_comp` on a small comp — `aerenderExecutable` was rewritten.
   - `pp_list_export_presets` — `presetRoots` was restructured.
   - Kill and restart the server twice over and reload a panel — the handshake file is now only
     removed by the instance that owns it, and a running server writes it again within 5 s when
     it vanished (`docs/quirks/handshake-file.md`).
   - Ask the server its version (`/mcp` shows it, panels log `welcome: server X.Y.Z`): it must
     match the installed version, not `0.1.0`. That bug is fixed but was invisible for two
     releases.

## Packaging the panels as installable plugins

`npm run package` (scripts/package-panels.mjs) prepares the panels for install into
`dist-packages/` (git-ignored), stamping the version from the root `package.json` so the
manifests can't drift.

- **CEP → `.zxp`** (After Effects, Audition — one bundle, both hosts). Fully automated. A
  `.zxp` must be code-signed; the script downloads Adobe's **ZXPSignCmd** (CEP-Resources
  4.1.103, Windows only in that build) into `.tools/` on first run, generates a
  **self-signed** certificate (`.tools/brainferno-selfsigned.p12`, git-ignored — regenerate,
  never commit), signs, and verifies. The self-signed cert is fine for side-loading.
  `npm run install-cc` still side-loads the same folder with developer mode as the
  no-signing alternative.
- **UXP → `.ccx`** (Photoshop, Premiere Pro). Built by the script too, with no Adobe tool
  (`scripts/ccx.mjs`): `dist-packages/brainferno-mcp-bridge-<app>-<ver>.ccx`. A `.ccx` is a
  plain zip with no signature. What the installer needs is `host` in `manifest.json` as
  **one object**: with a list, as in our source manifests, it refuses the file (UPIA status
  **-267**). Earlier notes blamed a missing Adobe signature for that refusal; the check on
  2026-11-04 showed the list was the cause (`docs/quirks/panel-packaging.md` has the test).
  The script also keeps the version-stamped folder (`dist-packages/uxp-<app>-<ver>/`) for
  loading in the UXP Developer Tool. **Verified live on Windows 11, 2026-11-04:** UPIA
  installed scripted `.ccx` files for Photoshop and for Premiere Pro (test plugin ids, then
  the real 0.3.4 files over the 0.2.2 panels), and the installed panels opened from the
  Plugins menu and connected to the server with the UXP Developer Tool not running.
  **Verified live on macOS 26, 2026-11-05:** the `.ccx` files that `npm run package` wrote
  on the Mac installed by double-click for Photoshop and for Premiere Pro, and the installed
  0.3.4 panels opened from the Plugins menu and connected to the server, again with the UXP
  Developer Tool not running. UPIA's command line (`--install`, `--list all`, `--remove` on
  macOS) installed scripted test plugins for both apps too, also over an older version.
  On macOS UPIA also installed a plugin whose id was dev-loaded in UDT at that moment (on
  Windows it refused one in September). Do not load a panel in UDT while its installed copy
  is in use: in Photoshop the two copies took the connection from each other every 3 s
  (`docs/quirks/panel-packaging.md`). **Not yet checked on macOS:** a `.zxp`. The releases
  do not ship the `.ccx` / `.zxp` files yet, and `install-cc` does not install them. A
  draft of both, from 2026-08-31, is on the branch `draft/panel-installers` (commits
  `1b2dc2a` and `9a6c7d9`, never merged): the installer installs the panels through UPIA,
  falls back to the developer setup and removes the old CEP junction; a macOS release job
  signs `cep.zxp` with a certificate kept as a GitHub secret and attaches the files to the
  release. Reuse those two parts. Its `.ccx` builder zips the manifest with `host` as a
  list, which UPIA refuses (-267), so build the files with `scripts/ccx.mjs`. Delete the
  branch once both are on `main`.

**Installing — Adobe's Unified Plugin Installer Agent (UPIA) installs BOTH formats**, the
`.ccx` and the `.zxp` (verified live: "Installation Successful" for each). It's already on
disk; no separate ZXP installer is needed:

    "…\Adobe Desktop Common\RemoteComponents\UPI\…\UnifiedPluginInstallerAgent.exe" /install <file>

Double-clicking a `.ccx` also works. Two gotchas, both hit live on Windows: UPIA refuses a plugin whose
id is still **loaded in developer mode** — in the UXP Developer Tool use **Remove** (not just
Unload) on the entry first; and the UXP host app (Photoshop/Premiere) is best **closed**
during install. The installed plugins land at
`…\Roaming\Adobe\UXP\Plugins\External\<id>_<ver>` (UXP) and
`…\Program Files (x86)\Common Files\Adobe\CEP\extensions\<name>` (CEP). To switch an app off
the developer install and onto the installed package, remove the dev entry — for CEP that is
the junction `…\Roaming\Adobe\CEP\extensions\<id>` that `install-cc` made (delete it with
`rmdir`, which removes only the link, never the source it points at).

macOS: a macOS ZXPSignCmd (from the CEP-Resources repo, dropped into `.tools/` by hand) is
needed; the Windows build auto-downloads.

## Secrets and keys

Never commit keys. The Illustrator MCP key and the remote token live in
`~/.brainferno-mcp-bridge/config.json` (mode 600), written by the installer.
