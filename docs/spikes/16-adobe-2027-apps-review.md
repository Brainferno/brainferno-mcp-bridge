# Spike 16: the Adobe 2027 apps, their built-in MCP servers and AI assistants

Review date: 2026-12-14, on the Mac (macOS 26, Apple silicon). Apps installed: Photoshop 28.0.1 (28.1.0
since 2026-12-18, section 5a),
After Effects 27.0.1, Premiere Pro 27.0.1, Illustrator 31.0.1 (bundle id `com.adobe.illustrator`;
no Beta app installed any more), Audition 27.0.1, Media Encoder 27.0.1 (2026 still installed too).

This is a review with its follow-ups recorded as they landed. Nothing on the machine was changed
during the review itself; the fixes that came out of it are PR #15 (installer), PR #16 (Media
Encoder driver) and the Illustrator text PR this file arrived with (section 8 has the status of
each item). Adobe's own wording from binaries and help pages is paraphrased here; tool, flag,
menu and preference names are kept as identifiers. Each claim carries one of four tags:

- **[live]** verified on this machine in this review (a tool call, a port probe, a log line)
- **[bundle]** read from the app bundle with `strings`, a manifest or a preferences file
- **[adobe]** stated on an Adobe page (URL given)
- **[unconfirmed]** inferred, third-party, or not checkable here

## 1. The short version

All four flagship 2027 apps ship a local MCP server inside the app. Only Illustrator's is switched on
and documented; the other three are behind a flag (Photoshop a prerelease flag, After Effects and
Premiere a Beta Feature), and Adobe has published nothing about them yet (the MAX 2026 press release
announces local MCP integration for the four apps as a private beta due early in 2027). Whether those
switches are listed in the apps' Beta Features / Technology Previews panes was not checked.
No user-facing way to add an external MCP server to any in-app AI assistant was found: the
Illustrator and Photoshop assistants talk to Adobe's cloud, and the After Effects / Premiere
assistant keeps a URL-plus-token server list that is fed only from the app's own preferences. So
the bridge cannot be registered inside an Adobe app today; the assistants' documented extension
point is instruction-only "skills" (a `SKILL.md` per folder).

**Owner decision 2026-12-17.** Anything Adobe has announced for an upcoming beta is listed as
"coming soon" in the README and the docs, and work on it starts once Adobe has it implemented
and in beta. Our reading of that: the lanes of section 8, items 4 and 5, wait for Adobe's beta
rather than being built against the switches of sections 5 and 6; the look-only checks in those
items (does the pane list the switch?) stay, since they are how anyone learns that a feature
has reached beta.

What matters for the bridge, in order:

1. **Three things are broken on this Mac today** and need no code: the CEP extension link still
   points at the deleted `/Volumes/Files` clone (After Effects and Audition show `connected: false`),
   the Illustrator lane is pinned to `com.adobe.illustratorBeta` which no longer exists, and the
   delegate key is the Beta's (Illustrator 2027 answers 401). Section 3.
2. **Photoshop 28 and Premiere 27 work unchanged** through the UXP panels. Section 2. Photoshop
   28.1.0 re-checked live on 2026-12-18, nothing to change (section 5a).
3. **Illustrator's server is now the shipping one**, with a manifest of 93 tools of which 44 are
   always visible to external clients and 19 drawing/text tools sit behind a flag. Section 4.
4. **Photoshop has a native server too** (`http://127.0.0.1:9779/photoshop/mcp`, behind a
   prerelease flag, no bearer token). Section 5.
5. **After Effects and Premiere share one Rust MCP core** (rmcp 3.12, Streamable HTTP, bearer
   token) with a Beta Feature entry each; what is listening today (ports 4111 and 3111) is the
   assistant's own server whose token changes each launch. Section 6.
6. The recommended changes are in section 8; a verification list for the 2027 apps in section 9.

## 2. What the bridge sees today [live]

First pass 2026-12-14, before the machine fixes of section 3; the "after" column is from
2026-12-15, once the fixes were in (and After Effects and Audition relaunched so CEP picked up the
re-linked panel).

| App | Panel / lane | Result on 2026-12-14 | After the fixes, 2026-12-15 |
| --- | --- | --- | --- |
| Photoshop 28.0.1 | UXP panel 0.3.4 | connected, host `28.0.1`; `ps_list_documents` fine; `ps_batch_play` supported by the panel | unchanged, panel 0.3.4 |
| Photoshop 28.1.0 (updated 2026-12-18) | UXP panel 0.3.4 | not installed yet | **2026-12-18:** the installed panel connected by itself, host `28.1.0`; `ps_create_document`, `ps_create_layer`, `ps_fill`, `ps_list_layers`, a `ps_batch_play` read and a close, `ps_export` (PNG, right size), `ps_place_image` (smart object, centered) all fine (section 5a) |
| Premiere Pro 27.0.1 | UXP panel 0.3.4 | connected, host `27.0.1`; `pp_list_export_presets` (finds the 2027 Media Encoder presets), `pp_list_effects`, `pp_list_transitions` fine; `pp_project_info` gives the right "no project open" error | unchanged, panel 0.3.4 |
| After Effects 27.0.1 | CEP panel | not connected: the extension folder is a dangling symlink (section 3) | connected, panel 0.3.4, host `27.0.1x10`; `ae_project_info` fine; `cc_eval_script` and `ae_run_script` supported |
| Audition 27.0.1 | CEP panel | not connected: same symlink | connected, panel 0.3.4, host `27.0.1`; `au_app_state` fine |
| Illustrator 31.0.1 | os-script lane | `ai_list_documents` fails: `Can't get application id "com.adobe.illustratorBeta"` (-1728). The release app answers `tell application id "com.adobe.illustrator" to do javascript "app.version"` with `31.0.1`, so only the config is wrong | `ai_list_documents` answers (`[]`, nothing open) with `illustratorApp` unset |
| Illustrator 31.0.1 | delegate (`ai_beta_*`) | `ai_beta_status` says unreachable; the stored key gets `HTTP 401` from `localhost:18412/v1/mcp`, so the server is up and the key is stale | reachable with the release key, 47 tools (section 4) |
| Media Encoder | `ame_*` | not called. `ame_webservice_config.ini` exists in the 2026 bundle only [live]; the driver picks the newest `Adobe Media Encoder <year>` folder (`detectConsoleExe`), so it should pick 2027 and fail fast until the installer writes that ini [inferred from the code, not run] | ini copied into the 2027 bundle; `ame_server start:true` up on the second try, stopped cleanly (section 9) |

The Premiere panel does not use the `Application` class that 27.0 removed from
`require("premierepro")` (it reads `require("uxp").host.version`), so that documented breaking change
does not touch us. The CEP manifest's host ranges `[22.0,99.9]` and the UXP `minVersion`s (26.0.0
Photoshop, 25.6.0 Premiere) cover the 2027 hosts.

CEP still loads in After Effects 27: `~/Library/Logs/CSXS/` has `CEPHtmlEngine12-AEFT-27.0.1-*` logs
from December for other extensions, so CSXS 12 is live on 27.0.1 [live]. (`PlayerDebugMode` is set
for CSXS 11 through 14.)

## 3. Broken on this Mac, no code needed [live]

1. `~/Library/Application Support/Adobe/CEP/extensions/com.brainferno.mcp-bridge.cep` is a symlink
   to `/Volumes/Files/GitHub/brainferno-mcp-bridge/packages/panel-cep`, deleted on 2026-11-06. Fix:
   `npm run install-cc`: its CEP step reads the existing link, removes it when it points elsewhere
   and links the clone it runs from (`install/cli.ts`, step 4). Or recreate the link to
   `~/Documents/GitHub/brainferno-mcp-bridge/packages/panel-cep` by hand. Then open the panel in
   After Effects and Audition. This is the cause of both `connected: false` rows above, not the
   2027 update.
2. `~/.brainferno-mcp-bridge/config.json` has `"illustratorApp": "com.adobe.illustratorBeta"`. The
   Beta is gone; set it to `com.adobe.illustrator` (or remove it, the default name resolves to the
   only Illustrator installed). The installer's `--illustrator-app` flag does this.
3. The stored `illustratorKey` is the Beta's. The release build has its own key: Illustrator 2027
   stores it in `~/Library/Preferences/Adobe Illustrator 31 Settings/en_US/Adobe Illustrator Prefs`
   under `/AIMCPServer { /AuthToken [ 69 <hex> ] /ServerEnabled 1 }` [bundle]; the Beta's prefs
   folder holds a different one. Copy the new key from Illustrator's **MCP & Tools (beta)** pane
   (Illustrator > Settings on macOS) and give it to the installer or put it in `config.json`.
4. `ame_webservice_config.ini` is missing from the 2027 Media Encoder bundle. `npm run install-cc`
   writes it: with no existing ini it takes the first `ameIniCandidates` entry whose folder exists
   (2027 is first in the list) and copies the file in through Finder via `osascript`, since App
   Management protection blocks a terminal write.

## 4. Illustrator 31: Adobe's MCP server is in the shipping app

Status. Adobe's three help pages are still titled for Illustrator (Beta) and were last updated
2026-08-18 [adobe]: <https://helpx.adobe.com/illustrator/desktop/connect-with-other-apps-and-tools/connect-illustrator-to-ai-tools.html>.
The 31.0 release notes do not mention MCP. But the release build on this Mac listens on 18412,
has `ServerEnabled 1` in the release prefs, and the preference pane exists as
"Illustrator > Preferences > MCP & Tools (beta)..." (menu id `AIToolsPref`, minVersion 31.0, per the
executeMenuCommand database and AiCommandPalette v0.17.0) [unconfirmed, two independent third-party
sources]. So: shipped in 31.0, still labeled beta, undocumented for the release app.

Where it lives [bundle]. `Contents/Required/Plug-ins/Extensions/AIAgenticSystem.aip` holds the HTTP
transport, auth and JSON-RPC (its strings name the loopback listener, the `/v1/mcp` path and a
not-found answer that points at POST on that path); `MCPToolkit.aip` holds the tools and an embedded JSON
tool manifest.

Facts that change how the delegate lane should behave [bundle]:

- **The port is a range with fallback** (its log strings describe moving to the next port when one
  is taken and failing only when the whole range is). The literal `18412` is not in the binary. Our `DEFAULT_ILLUSTRATOR_MCP_URL`
  hard-codes it; it can silently miss when the first port is taken.
- Protocol version string `2025-03-26`; POST only; `Mcp-Session-Id`; loopback only; a per-tool
  rate limit (an error naming the limit, with a `Retry-After` header); a "server paused" error
  (-32000); a browser-origin block. Each tool call makes one undo entry, labeled as an assistant
  action.
- Auth: `Authorization: Bearer ilst_<64 hex>`, prefix string `ilst_` next to pref key `AuthToken`.
  The server itself generates the client commands we document (`claude mcp add --transport http
  --header "Authorization: Bearer …" --scope user illustrator …`, a Codex variant using
  `ADOBE_ILLUSTRATOR_MCP_BEARER_TOKEN`, a Cursor deep link).
- **Two discovery modes.** Flag `EnableMCPIncrementalDiscovery` replaces the flat list with three
  meta-tools `GetDocumentContext`, `GetDomainTools`, `ExecuteTool` over domains `Create, Style,
  Modify, Organize, Inspect, Document`. A client that only knows `tools/list` would then see three
  tools. Flag state unknown here.
- **The manifest has 93 tools in 29 modules**, each with `internalAccess` / `externalAccess`
  (field names; the meaning "in-app assistant vs external client" is an inference):
  - 44 always external: AlignObjects, DistributeObjects, SetAppearance, ListArtboards,
    CreateArtboard, SetArtboardProperties, DuplicateArtboard, GetActiveArtboard, ScaleArtboards,
    FitArtboard, DeleteArtboard, SetActiveArtboard, MoveArtboards, GetArtboardProperties,
    GetCanvasStructure, GetArtboardStructure, VisualizeSelection, CreateDocument, OpenDocument,
    ListDocuments, SwitchDocument, Export, CapturePreview, CreateLayer, GetVisualAppearance,
    GetGeometry, GetTypographyMetrics, GetObjectStructure, GetBounds, RunPreflightChecks,
    RenameObject, SelectObjects, DeleteObjects, DuplicateObjects, CreateGroup,
    MoveObjectsToContainer, CreateClippingMask, ArrangeArt, GetSwatches, ReplaceText,
    ReplaceFont, MoveObjects, RotateObjects, ScaleObjects.
  - 19 behind `EnableCreativeMCPToolsExternal`: ApplyEffect, SetGradient, GetDynamicEffects,
    PathfinderOperation, DrawEllipse, DrawRectangle, DrawPolygon, DrawStar, DrawLine, DrawPath,
    PlaceImage, DrawSVG, CreatePointText, CreateAreaText, SetTextProperties, SetCharacterStyle,
    SetParagraphStyle, ConvertTextToOutlines, GetFonts. **This is the "cannot draw" gap closing**,
    when Adobe turns the flag on.
  - 10 behind one flag each: GetUndoStack, ImportDocument, Extract, FindObjects, Vectorize,
    CleanupPath, Rasterize, RecolorArtwork, SendUserPromptToAIAssistant (lets an MCP client hand a
    prompt to the in-app assistant), SimulateToolResponse.
  - 20 never external, among them SaveDocument, CloseDocument, **ExecuteJavaScript** (described as
    running ExtendScript inside Illustrator, the fallback when no dedicated tool fits), ExecuteBatchTool,
    GenerateVectors, PromptToEdit, ModifySwatches, ListUserSkills, DeleteUserSkill.

So the AppleScript/ExtendScript lane stays the only external way to draw (until the flag flips),
save a `.ai`, close, or run a script. Adobe's help page gives a round count of about 40 tools and actions; our August probe saw
46 (spikes 01 and 12).

**Live on 31.0.1 with the release key (2026-12-15) [live].** Vince copied the key from the MCP &
Tools pane and ran the installer; `ai_beta_status` then answered `available: true` on
`http://localhost:18412/v1/mcp` with **47 tools**, and `ai_beta_list_tools` returned a flat list
(no `GetDocumentContext` / `GetDomainTools` / `ExecuteTool`, so incremental discovery is off on
this build). The 47 are the 44 always-external tools plus three of the single-flag ones:
`Vectorize`, `CleanupPath` and `FindObjects`. Against the August list of 46 the one new name is
**`FindObjects`**, a batch query-and-update tool over object properties (color, stroke weight,
font, text content) with `matchCriteria`, `objectTypes`, `artboardIndex`, `returnFields`,
`setProperties` and a `startAfterUuid` cursor; its write mode applies to every match in one pass
and reports `success: false` when nothing was updated. None of the 19 drawing/text tools behind
`EnableCreativeMCPToolsExternal` is exposed, so the "cannot draw" statement in the delegate
descriptions still holds. `ai_list_documents` resolves the release app by default name with
`illustratorApp` unset (one Illustrator installed). The same installer run also removed the
Claude Code registration without re-adding it and linked the CEP panel to a stale prepack copy;
both are in section 8, item 2.

The AI Assistant (beta) [bundle, adobe]. UXP panel `com.adobe.illustrator.agentsui` ("AI
Assistant"), a cloud WebSocket to `iris-prod.adobe.io` with an IMS token. No `mcpServers`, no
stdio, no `tools/list` client code: it does not consume external MCP servers. Skills: a
`SKILL.md` per folder under `~/Library/Preferences/Adobe Illustrator/skills/` (macOS) or
`%APPDATA%\Adobe\Adobe Illustrator\skills\` (Windows), 50 KB cap, flag `EnableAgenticSkillUI`;
Adobe's FAQ documents skills only as in-app created, no file format published.

Reported bugs [adobe community, unconfirmed]: `OpenDocument` / `SwitchDocument` move the previous
document's ruler origin (Nov 20); `GET /v1/mcp` returns 404 instead of 405, which makes Cursor
give up (Dec 1, bug logged by Adobe Dec 10). Neither affects our POST-only delegate.

## 5. Photoshop 28: a native server behind a Technology Preview switch

- [bundle] The main binary holds a complete MCP server: `PhotoshopMCP/1.0`, path `/photoshop/mcp`,
  `127.0.0.1`, POST only, Origin-checked, protocol versions `2024-11-05`, `2025-03-26`,
  `2026-07-28`; methods `tools/list|call`, `prompts/list|get`, `resources/list|templates/list|read`,
  `server/discover`. The switch's description string (under a private prerelease key, `MCPServer`)
  says it starts a local MCP server for agents and gives `http://127.0.0.1:9779/photoshop/mcp` as
  the endpoint (flag `AgentApiMcpServer`; a second flag `AgentApiMcpServerResourcesAsTool` exposes
  reads as a `read_resource` tool for clients without Resources support). **No bearer or token
  check** appears in the HTTP strings.
- [live] Photoshop 28.0.1 was running and had no listening TCP port; `POST 127.0.0.1:9779` is refused.
  The Technology Preview is off here. Nothing in `~/Library/Preferences/Adobe Photoshop 2027
  Settings/` mentions it.
- [bundle] Tools are groups with an `action` parameter: `app_state` (list_open_documents,
  get_doc_structure), `ps_application`, `ps_artboard`, `ps_color_adjustment` (every adjustment
  layer plus presets), `ps_document`, `ps_filter`, `ps_generative` / `ps_generative_enhance`
  (generative credits, in-app consent), `ps_history`, `ps_layer` (about 35 actions),
  `ps_layer_style`, `ps_selection`, `ps_shape`, `ps_text`, `ps_export`. Resources
  `photoshop://doc/{id}/structure|rendition|history` and per-layer renditions. No raw `batchPlay`,
  no arbitrary script.
- [adobe] Nothing documented. The 28.0 release notes name an "Agent API" once (a crash fix).
  `helpx.adobe.com/photoshop/.../connect-photoshop-to-ai-tools.html` is a 404.
- The in-app assistant: in the release build the chat lives in `com.adobe.unifiedpanel` and talks to
  `https://assistant.adobe.io/mcp` and a Vega WebSocket with an IMS token [bundle]; Adobe says the
  full AI Assistant is in Photoshop (Beta) only [adobe]. Eight built-in skills ship as an
  ActionDescriptor blob (`Required/skills/AgentSkills.skl`); no user skills folder documented.
- Known 28.x items that could matter later: Windows COM automation of Photoshop (Beta) 28.0 fails
  with 0x80080005 for a third-party project [unconfirmed]; not our lane.

### 5a. Photoshop 28.1.0 (installed 2026-12-18): our lane unchanged, the server grows a token check

- [live] The installed 0.3.4 panel connected by itself after the update (`cc_get_capabilities`:
  panel `0.3.4`, host `28.1.0`). A scratch document went through `ps_create_document`,
  `ps_create_layer`, `ps_fill`, `ps_list_layers`, a `ps_batch_play` read (gate on) and a
  `ps_batch_play` close without saving, `ps_export` (PNG, 320 by 200 as asked) and `ps_place_image`
  (a smart object, centered). That completes the Photoshop part of section 9. Photoshop listened on
  no TCP port and 9779 refused, so the Technology Preview is still off here.
- [adobe] The 28.1 announcement (community post, 2026-12-16) names a Preferences switch that turns
  generative AI features off, HSL sliders and hex paste in the Color panel, and three fixes; the
  switch leaves third-party plugins' features alone, and none of our Photoshop tools is generative.
  The helpx release-notes pages refused the fetch (403), so the full fix list and the known issues
  were not read. The Photoshop API changelog on the developer site has no 28.x entry (newest 27.4)
  and nothing in it asks a shipping UXP plugin to change; our manifest's `minVersion` 26.0.0 covers
  the host.
- [bundle] The server shell of section 5 is still there (`PhotoshopMCP/1.0`, `/photoshop/mcp`,
  protocol versions through `2026-07-28`, the `AgentApiMcpServer` flag and the read-resource
  flag), and three things are new since 28.0.1:
  - a bearer check: an `invalid_token` error body, "A valid Bearer token is required", beside the
    `Unsupported MCP-Protocol-Version` one. Section 5 found no token check in 28.0.1. A future
    pass-through lane will need a key, as the Illustrator lane does;
  - a preferences pane: an Internal-key flag "shows MCP server settings in Plugins preferences
    without enabling the server", with the pane text "Point your agent at
    http://localhost:^0/photoshop/mcp", so the port is a setting. The server switch itself is still
    under the Prerelease key, so nothing a user can turn on (the coming-soon rule holds);
  - Agent API plumbing: 150 `$$$/AgentAPI/Command/*` names (layer, adjustment, artboard and text
    operations, each with an undo label), a consent alert "^0 assistant uses generative credits",
    resources for a layer's `adjustment`, `effects`, `shape` and `text` beside the section 5 ones,
    and an "Agent API Runner" test plugin reached by an `adbps://` deep link behind another
    Internal flag.
- [bundle, open] A plain string search of the 28.1 binary no longer finds the `ps_layer`,
  `ps_color_adjustment`, `ps_filter`, `ps_history`, `ps_layer_style`, `ps_selection` and `ps_shape`
  groups that section 5 listed; `ps_application`, `ps_document`, `ps_text`, `ps_export`,
  `ps_artboard` and `ps_generative` are still named, and the server's prompt text still describes
  layer and selection actions (`set_clipping`, `select_by_prompt`, `select_layer_opaque_pixels`).
  The 28.0.1 binary is gone, so this is not a like-for-like comparison: the schemas may be stored
  differently, not removed. Only `tools/list` from a running server settles it, which waits for
  Adobe's beta.

## 6. After Effects 27 and Premiere Pro 27: one MCP core, a Beta Feature each

Shared core [bundle]. `Contents/Frameworks/libomni-aarch64.dylib` in both apps: `rmcp-3.12.0`,
`axum-0.8.9`, `rmcp::transport::streamable_http_server`, protocol versions `2024-11-05` through
`2026-07-28`. Bearer auth (an error string demands a bearer token for MCP connections; modes
`AUTHENTICATION_MODE_NONE|TOKEN`). Two servers per app are defined, exposed to first-party panels
as a scripting object (`uxp.dvaaescripting.MCP` in After Effects, `uxp.hSLScripting.MCP` in
Premiere) with `getPreferences()` returning `{enabled, authenticationMode, port, server, path,
accessToken}` and `getAssistantPreferences()` for a second, assistant-only server.

- [live] After Effects listens on `127.0.0.1:4111` and Premiere on `127.0.0.1:3111`; every path
  answers 401 with no `WWW-Authenticate` header and no `/.well-known/oauth-protected-resource`.
  [bundle] Those are the **assistant servers** (`aftereffects/assistant/mcp`,
  `premiere/assistant/mcp`; their strings say they prefer ports 4111 and 3111 but fall back to an
  OS-assigned port, and that the token changes on each launch). The general servers (`aftereffects/mcp`; Premiere's path not found) have
  no default port in the strings and were not seen listening.
- [bundle] The user-facing switch is a Beta Feature: After Effects "MCP Server" (described as a
  local MCP server so that coding assistants such as Cursor and Claude can drive After Effects
  through tool calls); Premiere "Enable Premiere MCPServer" (described as turning on the app's MCP
  server), with a header indicator "MCP Enabled" and an Auth yes/no. **No
  string shows a port, a token, a copy button or a preferences pane for them.** How a user obtains
  the general server's token is unknown; on this Mac no pref or file holds one.
- After Effects tools [bundle]: native `renderFrame`, `inspectMedia`, `vectorizeImage`, plus the
  first-party UXP plugin `com.adobe.dva.ae.mcp` ("AE MCP Bridge" 0.1.0, host `aftereffects` ≥ 25.0,
  dependencies `dvascripting`, `dvauxpui`) that answers `tools/list` and `tools/call` through
  `MCP.postMCPResponse` with the tools `create`, `edit`, `inspect`, `layer`, `manage`, `pipeline`,
  `render`, `rig`, `shape`, `text`, `threeD`, `runExtendScript` (via
  `uxp.dvaaescripting.evalScriptOnNativeES`, auto undo group), `runUXPScript`, `saveFrameToPng`,
  `initTools`. Each multiplexes many ops. Note: a web search attributes "AE MCP Bridge" to
  community projects; on this Mac it is inside Adobe's own bundle with Adobe's strings, so the
  bundle wins.
- Premiere tools [bundle]: about 65 native tool classes (among them InsertClipsToSequence,
  ExportMedia, ExecuteMCPScript, ImportAfterEffectsProject, GetTypeScriptDefinitions, CreateMask,
  TrackMask, AutoReframe, CreateTranscript). Wire names confirmed as literal strings: `addEffects`,
  `addTransitions`, `addTracksToSequence`, `createBins`, `createSequences`, `createSubClips`,
  `importFiles`, `interpretFootage`, `manageMarkers`, `razorTrackItems`, `trimTrackItems`,
  `renderFrame`, `removeEffects`, `removeTransitions`, `setInOutPoints`, `setLabelColors`,
  `setTrackItemProperties`, `getSequenceStructure`, `getProjectItems`, `listMCPTools`,
  `listSkills`. Each mutation has an "Assistant: …" undo label. `MCP.EnableUXPHandler` is off in
  this machine's Debug Database.
- Assistants [adobe]: After Effects AI Assistant is released in 27.0 (Window > AI Assistant);
  Premiere AI Assistant panel likewise; both run on Adobe's cloud with Firefly credits. Premiere's
  FAQ says connecting your own model is not supported
  (<https://helpx.adobe.com/premiere/desktop/premiere-ai-assistant/assistant-faq.html>); no Adobe
  page mentions MCP servers for either assistant. Custom skills are documented for both: a
  `SKILL.md` (YAML `name`, `description`, then steps) in
  `Documents/Adobe/Common/Assets/Assistant Skills/<Premiere|After Effects>/<name>/`, run with
  `/<name>`. [bundle] The copilot plugin's "system skills" are served as MCP resources by the app's
  own server. Its MCP client speaks URL plus bearer token (Streamable HTTP, `hostFetch`), which is
  what the bridge's shared HTTP mode serves. Its Redux store `mcpServerConfig` can hold several
  servers (add, update, delete, replace actions), but the only code that fills it is the epic that
  calls the native `getMCPServerConfig`, and no "add server" UI string exists in the plugin. So:
  no user path found, and a possible hook if Adobe ever opens that list.
- Adobe's public position [adobe]: MAX press release 2026-11-10,
  <https://news.adobe.com/news/2026/11/adobe-transforms-creative-cloud-tools>: local MCP
  integrations for Photoshop, Illustrator, Premiere and After Effects are announced as a private
  beta for early 2027; a blog post of 2026-12-10 still lists them as upcoming.

Developer platform [adobe]:

- Premiere 27.0: UXP 9.4; `Application` removed from `require("premierepro")` (we do not use it);
  new `MogrtText` / `MogrtComment`, `TickTime.timeToTimecode`, `uxp.host.buildNumber`; `@adobe/premierepro`
  27.0.0 on npm. <https://developer.adobe.com/premiere-pro/uxp/changelog>
- After Effects: **UXP plugins are in public beta in After Effects (Beta) 27.1** (UXP 9.4, UDT 2.4,
  template `ae-quick-starter`), hybrid plugins later; the API reference marks members "Since 27.0".
  <https://blog.developer.adobe.com/en/publish/2026/11/uxp-plugin-support-comes-to-after-effects-public-beta-now-open>.
  CEP: Marketplace stops taking new CEP panels and CEP is disabled by default from December 2028,
  removed from December 2029; ExtendScript is explicitly unaffected.
  <https://blog.developer.adobe.com/en/publish/2026/09/investing-in-the-future-of-creative-cloud-extensibility-uxp-comes-to-our-flagship-applications>
- Photoshop: no 28.0 entry in the UXP changelog; CEP disabled by default from December 2027.
- Illustrator: ExtendScript and AppleScript unchanged; UXP public beta announced for spring 2027.

Known issues worth a line: Premiere 27.0 export can hang at its ingredient-validation step with AI media
carrying many Content Credentials (Mac and Windows, under review); older third-party effects crash
27.0 on Windows at launch; After Effects 27.0 cannot import `.chproj`. Nothing reported against
CEP panels, ExtendScript or aerender on 27.x [adobe].

## 7. What this means for the bridge

- The panels and the ExtendScript/AppleScript lanes remain the only documented way into
  Photoshop, After Effects, Premiere and Audition, and the only way at all to run raw scripts,
  batchPlay, save and close in Illustrator. Nothing here replaces the bridge.
- Adobe's servers are the natural **complement**, as the Illustrator delegate already is: coarse,
  first-party, with vision helpers (renderFrame, CapturePreview, renditions) and generative
  actions we will never reimplement. The delegate pattern (`ai_beta_*`) generalizes to a per-app
  "Adobe lane" once each app hands the user a URL and a token, and once Adobe has that server in
  beta (owner decision, section 1).
- Today only Illustrator hands out a token. Photoshop's server has none (loopback plus Origin
  check), so a Photoshop delegate must refuse remote (shared HTTP) sessions. After Effects and
  Premiere expose the token only to first-party panels, so there is nothing to proxy yet.
- No found way puts the bridge inside an assistant today. The After Effects / Premiere assistant
  already speaks the bridge's wire format (URL plus bearer token) but takes servers only from the
  app's own preferences. The documented hook is skills: a `SKILL.md` can tell the After Effects or
  Premiere assistant how to do something, but cannot give it a tool.
- UXP for After Effects is the structural change: our CEP panel has until December 2028 on the
  default setting. Audition has no UXP announcement.

## 8. Recommended changes (status as of 2026-12-17)

Machine fixes (section 3) first; they explain every red row in the live table. All four were done
on 2026-12-15.

Code and docs, roughly in value order:

1. **Illustrator delegate for 31.0.** Rename the texts, not necessarily the tools: "Illustrator
   (Beta) 30.4+" becomes "Illustrator 31 or later with MCP & Tools (beta) on" in
   `tools/illustrator-delegate.ts`, `drivers/illustrator-delegate.ts`, `install/cli.ts`, README,
   `docs/illustrator-beta.md` (retitle). **Text part done 2026-12-17** on the PR that committed
   this file, with two tests pinning the wording. **Behavior part done 2026-12-17** on the branch
   `fix/illustrator-delegate-behavior`: every failure is classified (`classifyDelegateError` in
   `drivers/illustrator-delegate.ts`) and the error says what happened and what to do: a closed port
   ("Illustrator is closed or the server is off"), a 401 ("copy the current key from MCP & Tools"),
   something that is not an MCP server ("check `illustratorUrl`"), a tool the build lacks, a paused
   server, a rate limit (with the server's `Retry-After`, read through the transport's fetch) and a
   timeout ("may have run"). `ai_beta_status` reports the kind as `reason`. When the URL is the
   default and 18412 does not answer, the next four ports are probed with a key-free `initialize`
   (Adobe's server answers one with a JSON-RPC 401 that asks for a bearer token, seen live), and the
   key goes only to a port that answered that way; a URL set by hand is never widened. The failure
   shapes recorded live on 31.0.1 (2026-12-17): a closed port is a `TypeError` "fetch failed" with
   `ECONNREFUSED` on its cause (an `AggregateError` for `localhost`); a wrong key is an SDK
   `StreamableHTTPError` 401 whose body is a JSON-RPC error **-32000** "Unauthorized: invalid or
   missing bearer token" (so -32000 cannot mean "paused" by itself; the paused and rate-limit kinds
   key on the error text); an unknown tool is `McpError` -32601; a non-MCP answer is
   `StreamableHTTPError` -1 (content type) or the HTTP status; a modal dialog open in Illustrator is
   not an error but an `isError` result ("A modal dialog is open in Illustrator…"), passed through.
   The server accepts any `Mcp-Session-Id` (a made-up one was echoed back and served), so a kept
   connection does not wedge after an Illustrator restart; the driver still drops the connection
   on any HTTP-level error from a live connection and keeps it on a JSON-RPC error. Every answer
   carries `connection: close`, so a cached client opens a new TCP connection per request and a
   closed Illustrator reads as `ECONNREFUSED` on a cached client too; that reads as "not
   answering … Nothing ran" (checked against an SDK stand-in stopped between two calls), and only a
   reset or hang-up in the middle of a tool call reads as "may have run". `not-mcp` ran through the driver against a local stand-in
   only. A second burst with the dialog closed (Dec 17, 2026: 60 `ListDocuments` calls in a row in
   54 ms, then 40 at once) hit no rate limit at all; the server's concurrency cap answered 7 of the
   40 parallel calls with an ordinary `isError` result, "Server busy: too many concurrent tool
   executions in progress", which the delegate passes through. So the rate limit, if it exists for
   read tools, is above 100 calls in a few seconds. Not seen live: the rate limit, the paused
   error, a timeout, a drop mid-call, and a port other than 18412. Incremental discovery (`GetDomainTools`) is not expanded:
   `ai_beta_status` flags it and says to drive `GetDomainTools` and `ExecuteTool` through
   `ai_beta_call`, since neither shape has been seen live. Still open: the aliases
   `ai_adobe_status|list_tools|call` with the `ai_beta_*` names kept for a release (a naming
   change for the owner; `tool-counts.test.ts` files anything not prefixed `ai_beta_` under
   Illustrator), and letting the installer take the URL the pane shows.
2. **Installer.** On macOS default `illustratorApp` to `com.adobe.illustrator` when no Beta is
   installed, and warn when the configured bundle id is not installed. Write the Media Encoder ini
   for every installed year (2027 is already in `ameIniCandidates`): the 2026-12-15 run rewrote
   only the first existing year's ini (2026) and left 2027 without one. Optionally offer to read
   the Illustrator key from the prefs `AIMCPServer` block with the user's OK instead of asking them
   to paste it; the file format is documented in section 4. Three more defects seen in that run
   [live] (and one in the Media Encoder driver, section 9); all four installer items are fixed on
   PR #15 (merged 2026-12-16 as a1c940e), unit-tested and run against a scratch HOME: (a) the register step removed the user-scope `brainferno-adobe-bridge` entry from
   `~/.claude.json` and did not re-add it (the next `/mcp` showed "Reconnected" while the server
   got SIGINT at once; `claude mcp get` said no such server), root cause found 2026-12-15 in a scratch
   Claude config: `claude mcp add` (2.1.348) reads every argument after `-e` as another
   `KEY=value`, so `carryEnv`'s `-e K=V <name>` order failed with "Invalid environment variable
   format: brainferno-adobe-bridge" whenever the old entry carried env, which it does on this Mac
   (`BRAINFERNO_MCP_ALLOW_RAW_SCRIPTS`); a run with no carried env never hit it. The add cannot go
   before the removal (the CLI refuses an existing name), so the fix is the env after the name, a
   `claude mcp get` check before "registered", a retry without the env, and the warnings repeated
   at the end (PR #15). Seen while checking: after several `claude mcp get`
   calls against the real config, `~/.brainferno-mcp-bridge/bridge.json` was gone while this
   session's server still listened on 7897 [live]; the likely reading is that `claude mcp get`
   starts a transient server to report "Connected", which writes the handshake file and removes
   it on exit. Connected panels keep their socket; a reloaded panel finds no file until the real
   server restarts. **Confirmed and fixed 2026-12-17** (branch `fix/handshake-guard`): the file
   appeared and vanished during `claude mcp get` (a few tens of milliseconds at most: one 20 ms
   poll tick or none, in three runs) and `claude mcp list` (about 420 ms),
   and the hub now keeps the file (claims a missing one, replaces a dead owner's, leaves a live
   owner's for 3 s before taking it over once, rewrites its own when it vanished); the check lives in
   `bridge/socket.ts` beside the write, not in `start.ts`. `docs/quirks/handshake-file.md`; (b) `panelsDir` prefers a `panels/` prepack
   copy under `packages/server` when one exists, so in a dev clone with a stale, gitignored
   `packages/server/panels/` from an old `npm pack` the CEP symlink pointed at a 0.2.0 panel. Prefer
   the workspace `packages/panel-cep` when the clone has one, or refuse a prepack copy whose
   `PANEL_VERSION` differs from the server's (seen twice on 2026-12-15: a second installer run at
   21:42 re-linked the stale copy after the link had been fixed by hand, and the After Effects and
   Audition panels then reported `panelVersion: "0.2.0"` in `cc_get_capabilities` against server
   0.3.4; the stale `packages/server/panels/` was moved out of the clone afterwards); (c) a local-mode run rewrites `config.json` with only
   `illustratorKey`, dropping `httpPort`, `httpHost` and `httpToken`, so shared mode turns off
   without a word. Keep the keys the user did not touch, or say that they are being removed.
3. **Docs.** HANDOFF "Where the project stands": Adobe 2026 → 2027, with the live table from
   section 2 once the machine fixes are in; `docs/illustrator-beta.md` and spike 01/12 get a
   "superseded by spike 16" note; README's "Adobe's 46 Illustrator tools" becomes "Adobe's
   Illustrator tools (count depends on the build and its flags)". **Done 2026-12-17** except the
   HANDOFF table, which waits for the verification list of section 9.
4. **Photoshop delegate lane (after a user check). The lane is deferred 2026-12-17 until Adobe's
   beta** (listed as coming soon in the README); the look-only check stays. Check whether Photoshop's Technology Previews
   pane lists "MCP Server" (the string sits under a private prerelease key, so it may not be
   offered). If it is, turn it on, confirm `POST 127.0.0.1:9779/photoshop/mcp` answers
   `initialize`, read `tools/list`, and record the real tool groups. Then a `ps_adobe_*` lane
   modeled on the Illustrator delegate, local sessions only, with the generative groups documented
   as credit-spending and consent-prompting.
5. **After Effects and Premiere (after a user check). The lane is deferred 2026-12-17 until Adobe's
   beta,** as item 4; the look-only check stays. Check whether the Beta Features panes list
   "MCP Server" / "Enable Premiere MCPServer". If so, turn them on and look for where the URL and
   token surface (a header indicator exists in Premiere). If a token is reachable, the same
   delegate pattern applies; if not, record that and revisit when Adobe's early-2027 private beta opens. A cheap
   probe from our own Premiere panel:
   `require("uxp").hSLScripting?.MCP?.getPreferences?.()` (expected: undefined for third-party
   plugins; worth one line in the log).
6. **UXP panel for After Effects.** Start a `packages/panel-uxp-ae` spike against After Effects
   (Beta) 27.1 with the `ae-quick-starter` template: can a UXP plugin run ExtendScript (the
   first-party one uses `dvaaescripting`, which may be first-party only)? If not, UXP for After
   Effects changes the engine, not just the panel. Keep CEP as the shipping panel.
7. **Skills as documentation.** Ship a `SKILL.md` for the After Effects and Premiere assistants
   that explains what the bridge is and when a user should switch to it. Zero code, small value.

Nothing to change: the Premiere panel's API use, the CEP host ranges, the UXP `minVersion`s, the
AppleScript target syntax (bundle id works on 31.0.1).

## 9. Verification list for the 2027 apps (not run)

After the machine fixes, the live checks the 2027 update deserves, in the HANDOFF style:

- After Effects 27.0.1: open the CEP panel, `ae_project_info`, a small `ae_batch`, `ae_render_comp`
  (the `aerender` path under `Adobe After Effects 2027.app`), `ae_run_script` with the gate on.
- Audition 27.0.1: panel connects, `au_app_state`.
- Premiere 27.0.1: `pp_export_sequence` with a 2027 preset path, `pp_insert_mogrt`.
- Media Encoder 2027: **done 2026-12-15** for `ame_server start:true` and `ame_stop_server`
  (the ini was copied into the bundle by Finder; `detectConsoleExe` picked the 2027 console, the
  only one on the Mac: the 2026 bundle's console app is gone, its `Contents` holds only
  `Resources`). The first start failed with "did not answer on port 8080 within 120 s": the cold
  first launch of the 2027 renderer took longer than the deadline, while the console run by hand
  afterwards listened within 45 s and the bridge's second start came up at once. Two driver
  follow-ups from that, both done on PR #16 (merged 2026-12-17 as 51f0560): on the timeout
  `ensureRunning` called `stop()` with `rendererPids` still empty, so the renderer the console
  spawned stayed behind (pid 60446 had to be killed by hand); the driver now looks the renderers up
  on every exit of a start (up, console exited, timed out), and the error says what was stopped and
  to call `ame_server start:true` again (the deadline stays 120 s: the call runs inline, and the
  live run only showed that a retry works, not how long a cold launch takes). Checked live against
  the real 2027 console with a wrong port and a 60 s wait: the log named the renderer pid it
  stopped, and no Media Encoder process or 8080 listener was left. `ame_encode` not run.
- Photoshop: `ps_batch_play` (gate on), `ps_export`, `ps_place_image`. **Done 2026-12-18 on
  28.1.0** (section 5a), with a create, layer, fill, list and close around them.
- Illustrator 31.0.1: `ai_create_document`, `ai_create_shape`, `ai_export_artboard` by bundle id
  (not run; `ai_list_documents` answered with no document open). **Done 2026-12-15:**
  `ai_beta_status` with the new key (`available: true`, 47 tools), `ai_beta_list_tools` (flat list,
  no `GetDomainTools`; one new tool, `FindObjects`; see section 4).

## 10. Evidence

Commands run (read-only): `lsof -nP -iTCP -sTCP:LISTEN`; `curl` probes of 127.0.0.1 ports 4111, 3111,
18412 and 9779; `strings -n 8` over `AfterFXLib`, `MCP Server`, `libomni-aarch64.dylib`,
`Adobe Premiere Pro 2027`, `Adobe Photoshop 2027`, `MCPToolkit`, `AIAgenticSystem`; the UXP
manifests under each app's `Contents/UXP/plugins` and `Contents/Required/UXP`; the Illustrator
prefs file with the token masked; `~/Library/Logs/CSXS`; the bridge tools `cc_connected_apps`,
`cc_get_capabilities`, `ai_beta_status`, `ai_beta_list_tools`, `ai_list_documents`,
`ps_list_documents`, `pp_project_info`, `pp_list_export_presets`, `pp_list_effects`,
`pp_list_transitions`. String dumps are in the session scratchpad, not in the repo.

Adobe pages read (all 2026): MAX press release (Nov 10), Adobe blog (Dec 10), Illustrator "Connect
Illustrator (Beta) to AI tools" (Aug 18), Illustrator 31.0 release notes and AI Assistant FAQ
(Nov 10), After Effects AI Assistant overview/FAQ/custom skill pages (Nov 10 to Dec 14), After
Effects fixed and known issues (Dec 7 / Nov 20), Premiere AI Assistant overview/FAQ/skills
(Nov 10 to Dec 8), Premiere release notes and known issues (Dec 6 / Nov 20), Premiere UXP
changelog, UXP for After Effects announcement (Nov 17), UXP migration center and the September
extensibility post, Photoshop release notes (Dec 8) and UXP changelog.
