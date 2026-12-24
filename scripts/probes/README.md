# Probe Scripts Index (`scripts/probes/`)

Browser, integration, and pipeline verification probes for `PromptCut_Community`. Unlike `npm test` (`scripts/test-suite.mjs`), probe scripts launch real Chromium / Vite / worker processes or inspect live rendering and network behavior on demand; check each script header for CLI flags and port conventions, and see `docs/semantics/guide_files/verification.md` for when to run domain probes.

Every file under `scripts/probes/` (other than this `README.md`) is indexed in exactly one of the four sections below, enforced by `server/test/community-boundary.test.mjs`:

1. **Active Verification Probes** — domain regression and feature-acceptance probes run when touching their subsystem or preparing a release.
2. **Manual & Specialized-Environment Probes** — probes requiring multi-machine LAN setups (`npm run dev:lan`), a desktop Tauri WebView2 shell (`--cdp`), manual OAuth sign-in, Playwright WebKit, or local stress/profiling runs.
3. **Shared Libraries, Harnesses & Fixtures** — reusable helper modules (`lib/`, `m8/`, `*-common.mjs`), HTML harness pages, and static fixtures (`fixtures/`) imported by probes or unit tests (not executed standalone).
4. **Historical Milestone & Refactor Probes** — one-off milestone diagnostics, render-refactor A/B comparisons, and feasibility experiments retained in tree for targeted historical comparison.

## 1. Active Verification Probes (87)

| File | Scope |
| --- | --- |
| `agent-skills-probe.mjs` | Local end-to-end probe for skills (issue 46, semantics in docs/semantics/product/agent.md "Skills"). Starts a real editor process,... |
| `agent-tabs-start-mobile-probe.mjs` | Verifies AI panel start page and mobile app Agent tab in online build (paired with agent-tabs-start-probe.mjs: that one only tests...) |
| `agent-tabs-start-probe.mjs` | AI panel Agent tabs separated by project + probe for start page when there are no sessions (user decision, 2026-10-22: A09 all...) |
| `animation-thumbs-probe.mjs` | Browser probe for Issue #14: deterministic representative-frame preview thumbnails in the Classic mode Animation panel... |
| `asset-path-probe.mjs` | End-to-end probe for Agent asset-reading paths. |
| `av-card-cost-probe.mjs` | Visual cost identity of audio motion cards (visual is a component with separate `audio`, like `av-pulse`): automatic, immediate... |
| `av-card-speed-sound-probe.mjs` | Export end-to-end probe for integrated audio-visual cards attached to speed-changed media clips playing audio as usual (user...) |
| `bake-asset-probe.mjs` | End-to-end probe for card snapshot access via asset service in `bake_card` |
| `below-late-lower-probe.mjs` | Whether stream is produced correctly when a below-dependent card sits on top of a **mid-entry** motion-style card... |
| `below-paste-editor-probe.mjs` | Below-dependent card pasting its track stream: end-to-end probe in the **real editor**. |
| `browser-titlebar-probe.mjs` | Probe verifying that the browser version does not render the application titlebar (user decision, 2026-10-22): omit "Show top menu... |
| `c10a-online-probe.mjs` | Probe for C10a online page. |
| `card-bitmap-probe.mjs` | End-to-end probe verifying single-card images (`bake_card`, 3D view textures) are bitmaps rendered on demand without storing the... |
| `card-conflict-probe.mjs` | UI acceptance check for the "Card source" row in the conflict merge window (branch claude/conflict-merge). |
| `card-sync-probe.mjs` | End-to-end probe for card source sync: two editor instances join the same shared project (local) |
| `claim-gate-probe.mjs` | End-to-end probe for queue mode claim gate (`docs/semantics/mechanism/rendering.md` "Agent priority is just jumping the queue"; see...) |
| `clip-speed-export-probe.mjs` | End-to-end export probe for clip speed (`TrackClip.speed`, `src/kernel/clipTime.mjs`): verifies **frame-by-frame** which asset... |
| `clip-speed-key-compare.mjs` | Before/after key comparison for clip speed (`TrackClip.speed`): calculates identities and frame fetch criteria across the board for... |
| `clip-speed-ui-probe.mjs` | UI probe for clip speed (mobile app "Speed" entry, desktop edit section "Speed" field, preview speed-changed clips without original...) |
| `codex-auth-state-probe.mjs` | Real editor/backend with only CLI transport replaced. No account/network access. |
| `conflict-merge-probe.mjs` | Acceptance probe for conflict merge window (0.7.19, branch claude/conflict-merge): run through each of the desktop and mobile... |
| `creativity-probe.mjs` | Creativity level UI probe (plan agent-workflow-plan.md A1): Actually opens the editor (?editor), in sequence. |
| `cross-machine-proc-probe.mjs` | Probe for directly opening `.proc` (not `.procp`) across machines. |
| `custom-measure-probe.mjs` | End-to-end probe for custom measurement (measure_audio_js). |
| `cut-flatten-probe.mjs` | Prerender cards in cut segments card by card (semantics `docs/semantics/mechanism/rendering.md` "Cut segment" - "Measurement and...) |
| `cut-look-probe.mjs` | cutId probe for see_frames (user decision, 2026-10-21: can specify cut when viewing frames without switching;...) |
| `cut-nesting-ui-probe.mjs` | Local UI probe for cut task: actually opens the editor, clicking, dragging, and capturing screenshots item by item. |
| `cut-segment-audio-probe.mjs` | End-to-end probe for cut segment audio entering exported final video (two paths: Chrome mix and ffmpeg). |
| `cut-segment-card-sound-probe.mjs` | Audio motion cards in cut segments: automatically generate audio recursively into cut segments before export, audible in the final... |
| `cut-segment-ffmpeg-media-probe.mjs` | Explicit `--media=ffmpeg` export encounters video/image inside a cut segment: falls back to default full whole-frame route, so they... |
| `cut-segment-panel-probe.mjs` | UI probe for cut segment properties panel and media library cut cells (cut segment initial version limitations follow-up, items 1...) |
| `desktop-project-server-probe.mjs` | End-to-end acceptance probe for Desktop New Project Modal, Personal Project Conversions, Render Server Data Panel, Team Project... |
| `export-baseline-compare.mjs` | Full-length export byte-for-byte identical: baseline reconciliation probe (acceptance check tool for C1 "Unified Mount Formulas" / H7) |
| `guest-readonly-ui-probe.mjs` | Read-only presentation probe for the editor when a guest enters someone else's project (read-only permissions) (user decision,...) |
| `i18n-screens-probe.mjs` | Interface language acceptance: walks every Vibe mode screen and the Classic editor in English, Simplified Chinese and Japanese, and... |
| `login-dialog-probe.mjs` | Login dialog of the online browser (issue #2, user 2026-11-03): logged-out visitors land on the Vibe mode start page, and signing... |
| `lottie-browser-bake-probe.mjs` | Probe: how much size and time generating a snapshot of a card on the fly and rendering it to a bitmap takes for browser nodes to... |
| `lottie-cost-probe.mjs` | Probe: how long calculating a Lottie frame on the fly takes, and whether it is classified as heavy under existing cost measurement... |
| `lowmem-export-compare.mjs` | Frame-by-frame comparison between browser export and desktop export. |
| `media-cache-probe.mjs` | Real headless Chrome probe for stage asset long-term caching and cross-project path id isolation. Prove in real headless Chrome. |
| `mobile-agent-view-probe.mjs` | Acceptance check probe for mobile app Agent tab "How chat view is rendered" (paired with `mobile-agent-probe.mjs`: that one tests...) |
| `mobile-business-probe.mjs` | Acceptance check probe for mobile app connecting to business layer. |
| `mobile-entries-probe.mjs` | Acceptance check probe for mobile app "filter entry point" and "media cell / thumbnail card real frame" (branch...) |
| `mobile-input-zoom-probe.mjs` | Acceptance check probe for mobile browsers auto-zooming on input tap and not zooming back out on blur (`src/ui/focusZoomReset.ts`...) |
| `mobile-ui-probe.mjs` | Acceptance check probe for mobile app UI. |
| `multi-project-expand-probe.mjs` | Frame-by-frame evidence in multi-project mode that "both modes produce identical video" (semantics `product/rendering.md` "Two...) |
| `multi-project-stream-probe.mjs` | Stream generation in multi-project mode: frame-by-frame evidence that "only loading the used segment" keeps visuals and keys... |
| `number-input-undo-probe.mjs` | Commit timing probe for editor panel number inputs and sliders (semantics workflow/editing.md) |
| `one-take-camera-probe.mjs` | Real-browser Chromium + WebGL end-to-end probe for Issue #12: "Express a one-take shot on the timeline: 2D / 3D cuts and camera cards" |
| `play-idle-probe.mjs` | Playback keep-alive: end-to-end probe with **real editor + real prerender process** (task "Desktop app playback keep-alive";...) |
| `playback-probe.mjs` | Acceptance probe for R5 "Playback and frame catch-up" (K3 / K4 / K5 / K6), plus a "stalled audio" case (positive acceptance check...) |
| `preview-fallback-probe.mjs` | End-to-end probe for fallback order (rendering.md "Fallback order"): plays projects containing heavy cards in a real editor, and... |
| `procp-roundtrip-probe.mjs` | Round-trip probe for packaging and saving `.procp` ("Leftovers from completed steps" real-device user defect: pack-and-save...) |
| `push-draw-probe.mjs` | "When only pushing frames without taking screenshots, mid-mounted motion-style cards do not advance on screen": whether each export... |
| `query-render-probe.mjs` | End-to-end probe for query render scheduling (`docs/semantics/product/rendering.md` "Agent Priority Is Just Queue Jumping",...) |
| `queue-mode-probe.mjs` | End-to-end probe for queue mode. |
| `ready-index-probe.mjs` | End-to-end probe for R6/R8 data plane. Starts an editor process + prerender process, loads a project containing a stateful DOM... |
| `save-state-probe.mjs` | Real-page probe for save and modification state checks (branch claude/save-state). Semantics:... |
| `scene3d-opacity-cull-probe.mjs` | Issue #13 real-browser WebGL verification probe (`Scene3DView`): 1. Overlapping translucent boards sort back-to-front by... |
| `scrub-stream-probe.mjs` | Heavy card track stream paste on pause and scrub: end-to-end probe in the **real editor** (task brief "Ji-3"; contract...) |
| `skill-mcp-probe.mjs` | SKILL probe via direct MCP connection. Entirely local, **does not call models, does not spend quota, does not write any user config**. |
| `small-tier-probe.mjs` | Render node side of small size prerendering: produces HTML snapshots in real prerender Chrome, checks that the same batch of frames... |
| `sound-effects-probe.mjs` | Real synthesized asset acceptance. No browser or audio-quality success is inferred from a WAV. [--chrome /path/to/chrome]... |
| `sound-samples-probe.mjs` | Sound sample export (task brief "Part 1" item 8): produce one MP4 each for notification sound, keyboard sound, and audio motion card. |
| `sparse-stream-probe.mjs` | Sparse version and full density version of track streams (semantics `docs/semantics/mechanism/rendering.md` "Heavy pipeline:...) |
| `speed-audio-input-probe.mjs` | End-to-end export probe for speed-changed media clips as audio input to audio media effect cards (user decision, 2026-10-23:...) |
| `stage-gate-probe.mjs` | Real-browser probe for stage gates, crash records, guards, tier bubbles, and the inspection port (semantics in...) |
| `stage-port-whitelist-probe.mjs` | Stage port gate: probe in the **real editor and real stage window** (`server/stage-gate.mjs`: requests from the stage port are...) |
| `storage-cap-probe.mjs` | End-to-end probe for frame store cap and eviction (storage footprint plan Part B, `server/frame-library-storage.mjs`, `/api/storage*`). |
| `storage-ui-probe.mjs` | UI probe for start page "Storage" section and title bar "Storage…". |
| `stream-below-stage-probe.mjs` | Track streams **pasted back to stage** for below-dependent cards: probe on the stage side (the third block of task brief "Wu-2";...) |
| `stream-budget-probe.mjs` | On-screen track stream budget (counting pixels), stream planes sharing a single WebGL context, placeholders for layers exceeding... |
| `stream-origin-probe.mjs` | Track stream segments count from this stream's own first frame: end-to-end probe for stream generation, playback, and scrubbing,... |
| `stream-produce-probe.mjs` | End-to-end probe for R8 track stream **production side**. |
| `stream-scrub-stage-probe.mjs` | Heavy cards paste track streams during pause and scrub: probe on the **stage side** (task brief "Ji-3"; semantics...) |
| `stream-source-probe.mjs` | Track streams for source-dependent cards and cards whose outer frames use 3D transforms: end-to-end probe for stream generation,... |
| `tier-switch-probe.mjs` | End-to-end probe for two-tier asset tier switch: real editor in real Chrome, assets come from a "remote asset service",. |
| `tiers-probe.mjs` | C6.6 live probe for two-tier assets and upload queue. |
| `typing-card-compare.mjs` | Frame-by-frame comparison before and after changes for typing animation card (mu-typing) and typewriter part (text-typing). |
| `update-notice-probe.mjs` | New version notice bar probe for online browser (semantics `docs/semantics/product/platforms.md` and...) |
| `user-editing-probe.mjs` | "User is editing" probe (plan agent-workflow-plan.md A2): Actually opens the editor (?editor), places a card in a new project, and... |
| `vibe-detail-grip-probe.mjs` | Acceptance probe for the draggable seam between stage and timeline in Vibe mode "Detail editing" (issue #40, user raised 2026-10-26). |
| `vibe-ext-chat-probe.mjs` | Acceptance probe for rendering the chat panel in the side panel when Vibe mode "detail editing" is expanded (issue #4, user...) |
| `vibe-preview-zoom-probe.mjs` | Acceptance probe for Vibe mode "Detail editing" preview zoom & pan bounds + top-right Fit control (issue #15). Dedicated port... |
| `vibe-scrub-probe.mjs` | Acceptance probe for Vibe mode progress bar glow and drag selection (issue #31). Reuses `src/start/extchat-harness.tsx` (passing...) |
| `video-seek-race-probe.mjs` | Minimal reproduction of video seek race conditions (without starting a dev server or running the export pipeline): an unattached... |
| `video-source-cadence-probe.mjs` | Video frame-fetching cadence probe. |

## 2. Manual & Specialized-Environment Probes (13)

| File | Scope |
| --- | --- |
| `asset-lan-probe.mjs` | Probe: LAN asset service end-to-end (W2). Runs on another machine (laptop), using only Node... |
| `c65-editor-probe.mjs` | Acceptance check probe on the page side for C6.5 (c65-editor branch): clicks through sync, undo, offline, local backup, and shared... |
| `cold-start-probe.mjs` | Measure dev server cold start: how long from process start to `GET /` returning 200, and to handshake completion between editor and... |
| `drive-range-probe.html` | Manual OAuth feasibility probe page for Google Drive connector (`drive.file` range streaming check in a real browser). |
| `ht7-probe.mjs` | HT7 probe: hit a hosted side from the outside to verify three anonymous rejections. |
| `lan-share-mobile-probe.mjs` | Probe: LAN shared project + mobile QR code join (semantics `docs/semantics/workflow/editing.md` "Second Screen on LAN"). |
| `longtask-stacks.mjs` | Summarizes long tasks on the page main thread in a Chrome trace: which timeline events occur in each long task, and which functions... |
| `mobile-lan-probe.mjs` | Probe: second screen on the LAN (semantics `docs/semantics/workflow/editing.md` "Second screen on the LAN"). Four things to prove. |
| `render-queue-e2e.mjs` | End-to-end probe for render queue: connects to document service via real WebSocket, runs a round of dummy tasks as publisher,... |
| `shared-project-lan.mjs` | LAN mode for the shared project probe. |
| `strip-webkit-check.mjs` | Measure scroll area of the strip in **real WebKit** (the one installed by Playwright), comparing "placeholder div" and "container... |
| `vibe-desktop-probe.mjs` | Real run of desktop app Vibe mode (branch `claude/editor-vibe-button`). **Runs in the real desktop shell**, not a browser tab:... |
| `video-source-cadence-stress.mjs` | Stress version of video frame-fetching cadence probe: runs `video-source-cadence-probe.mjs` repeatedly while fully loading the... |

## 3. Shared Libraries, Harnesses & Fixtures (52)

| File | Scope |
| --- | --- |
| `asset-lan-discover.mjs` | The part of `asset-lan-probe.mjs` that finds the asset service address, split out for unit testing... |
| `below-stream-common.mjs` | Shared elements for the two "below-dependent stream" probes (`below-diff-measure-probe.mjs`, `stream-below-probe.mjs`): projects... |
| `card-bitmap-probe.project.json` | Static project/data fixture loaded by its companion probe. |
| `claim-gate-judge.mjs` | Judgment for `claim-gate-probe.mjs` (pure function, directly tested by `server/test/maint-3-claim-gate-judge.test.mjs`). |
| `codex-auth-fixture-loader.mjs` | Explicit test-process loader. Never enabled by the application itself. |
| `fixtures/account-executor-visible/index.html` | Fixture asset under fixtures/account-executor-visible. |
| `fixtures/cloud-collect/fake-collect.mjs` | **Downloader stand-in** for Cloud Agent web collection (test fixture; used by `server/test/cloud-agent-collect.test.mjs` and...) |
| `fixtures/cloud-look/look-solid.tsx` | Test fixture for the "Cloud Agent look" probe (`scripts/probes/cloud-agent-look-probe.mjs`): a user card that paints the entire... |
| `fixtures/cloud-sound/sound-beep.tsx` | Test fixture for the "Cloud Agent sound" probe (`scripts/probes/cloud-agent-sound-probe.mjs`): an audio-visual user card with `audio`. |
| `fixtures/export-paths/projects.mjs` | Two fixture projects used by export-paths-measure.mjs (Xin: measure both desktop app export paths once each). |
| `fixtures/lottie-seed/expr-cases.json` | Fixture asset under fixtures/lottie-seed. |
| `fixtures/lottie-seed/expr-layers.json` | Fixture asset under fixtures/lottie-seed. |
| `fixtures/lottie-seed/text-random.json` | Fixture asset under fixtures/lottie-seed. |
| `fixtures/online-card-boundary/probe-boundary-attempts.ts` | Fixture for boundary probe card code (task brief Item 14 and the "Boundary probe card" section at the end; contract) |
| `fixtures/online-card-boundary/probe-boundary-card.tsx` | Overreach probe user card (fixture): runs the probe once when visual component mounts; `audio` runs the Worker group in the sound... |
| `fixtures/online-card-boundary/probe-boundary-graph.tsx` | Overreach probe media effect card (fixture): runs probe when `card` is evaluated (has extra group: "read assets into GPU via...) |
| `fixtures/render-isolation/overreach-graph.tsx` | Media effect card form of overreach probe card. |
| `fixtures/render-isolation/overreach-marker-jia.tsx` | Supporting fixture for overreach probe card: a user card that **exists only in Project Jia** (test fixture, defensive test, not...) |
| `fixtures/render-isolation/overreach-node-side.css` | Companion fixture of the overreach probe card: attempts to read from disk when the Node side processes styles. |
| `fixtures/render-isolation/overreach-node-side.ts` | Supporting fixture for overreach probe card: disk read attempts during Node-side script processing (test fixture, defensive test,...) |
| `fixtures/render-isolation/overreach-probe-lib.ts` | Probe manifest for overreach probe card. |
| `fixtures/render-isolation/overreach-probe.tsx` | Overreach probe card. |
| `lib-graph-snapshot-size.mjs` | Measure full-screen snapshot size for media effect cards. |
| `lib-seed.mjs` | Shared by probes: write empty project content into a shared project freshly created with `createSharedProject` (on behalf of the...) |
| `lib/android-ua.mjs` | Browser declaration (UA string + `navigator.userAgentData`) for Android phones. Puppeteer's `page.emulate` / `setUserAgent` only... |
| `lib/gone-trust-intercept.mjs` | Shared across probes: makes pages in the probe-launched browser see the "gone" proof trust table as containing several test issuers. |
| `lib/hosted-proxy.mjs` | Local nginx-mocking proxy for probes: arranges the online build and local document and asset services into three production-like... |
| `lib/localhost-dns.cjs` | Makes Node resolve `*.localhost` to loopback (Chrome already does this, but Node fails on this Windows machine: `pc.localhost`...) |
| `lib/mobile-env.mjs` | Shared local environment for mobile app probes (`mobile-ui-probe.mjs`, `mobile-business-probe.mjs`): Local document service + asset... |
| `lib/online-resume-entry.mjs` | Shared across probes: enters a passphrase-based shared project on an online page without going through the form on the start page. |
| `lib/probe-services.mjs` | Local document service + asset service used by probes, assembled entirely from public code, with all data under `dataDir`. |
| `m7-judge.mjs` | Pure criterion for the D1-D2-D12 item in the M7 acceptance probe (`m7-browser-probe.mjs`): starts no process, connects to no... |
| `m7-node-adapter.mjs` | The **sole adaptation point** for the M7 acceptance probe (`m7-browser-probe.mjs`) reading page Section 7 of contract only lists... |
| `m8/connect-proxy.mjs` | Minimal HTTP outbound proxy (M8 execution plan ruling D5: local stand-in for "egress-only node"). Uses Node built-in modules only. |
| `m8/no-lan.mjs` | `--assert-no-lan <PC LAN address>`: proves that this end never traversed the LAN throughout. |
| `merged-stream-common.mjs` | Shared utilities for "merged stream" evaluation probe. Merged stream: tiles multiple grids in one video, one grid per heavy card... |
| `multi-project-fixture.mjs` | Shared test project and comparison for the two frame-by-frame comparison probes in multi-project mode... |
| `netlog-request.cjs` | Read Chrome netlog (`--log-net-log=<file>`), listing the progress at the network layer of requests whose URL contains certain text.... |
| `online-runtime-harness.html` | sources: { key: text }, keys look like src/cards/user/<name>.tsx; entries are the entry points to load. |
| `pixelmap-gl-harness.html` | Raw RGBA comes in (decoded by node with pngjs, the same bytes the node-side reference image uses) |
| `placeholder-harness.html` | Standalone HTML harness page loaded by its companion browser probe. |
| `preview-stop-lib.mjs` | Shared setup for `seek-back-exact-probe.mjs` and `scrub-hold-snapshot-probe.mjs`, does not run standalone. |
| `probe-chrome.mjs` | Shared launch arguments for Chrome started by probes (Chrome for Testing downloaded by puppeteer). Each probe's `puppeteer.launch`... |
| `probe-connect.mjs` | Shared plumbing for the browser probes so the same probe can run in two places: The `--connect` form is what we use to run a probe... |
| `probe-coord.mjs` | Shared coordination endpoint for cross-machine probes (`shared-project-probe.mjs` internet / LAN mode, `render-host-probe.mjs`...) |
| `probe-timings.mjs` | Shared timing records for probes (`docs/semantics/guide_files/verification.md` "Record durations only, do not use as gates"). |
| `remotion-style-harness.html` | Catch errors thrown by the component and record them for the probe to read (so the whole page does not go blank) |
| `render-queue-proxy.mjs` | TCP-layer proxy probe: inserts a layer between the node and document service to simulate delay, head-of-line blocking, half-open... |
| `reopen-editor-env.mjs` | Environment for task-owned editors; provider configuration and credentials stay isolated. |
| `shared-project-probe.mjs` | Shared project connection probe. |
| `stream-common.mjs` | Shared utilities for track stream (Target G) encoding prototype: all G0-b probes get ffmpeg path, G3 filter chain, strict GOP... |
| `stream-probe-project.mjs` | Shared project and production steps for the two R8 track stream probes (`stream-produce-probe.mjs` / `stream-play-probe.mjs`). |

## 4. Historical Milestone & Refactor Probes (50)

| File | Scope |
| --- | --- |
| `av-card-speed-1x-compare.mjs` | Pre- and post-change key comparison for integrated audio-visual cards attached to speed-changed media clips playing audio as usual... |
| `below-diff-measure-probe.mjs` | What goes into below-dependent streams: measure first, decide later. |
| `browser-stream-encode-probe.mjs` | Real-world test of generating track streams on the browser side: actually encodes in Chrome using `src/render/streamEncode.ts`,... |
| `canvas-encode-paths-probe.mjs` | Ji-0: measure three paths for "how canvas pixels reach the encoder". Source: sections 6.2, 6.3 and section 13.2 "Ji-0". |
| `card-overlay-probe.mjs` | End-to-end probe for user cards and overlay layer: an editor with an overlay layer (installed) |
| `card-plan-key-compare.mjs` | Before-and-after comparison of keys output by `CardFrameCache.plan`: for identical input (card graph flattened from a project,...) |
| `card-policy-particles-probe.mjs` | Exact acceptance check for the only visual change in particles, not replaced with a demo project lacking NASA. |
| `card-source-version-compare.mjs` | Verify "whether source versions of existing cards have changed": compute once for baseline commit and current workspace, and... |
| `card-table-digest-compare.mjs` | Card identity digest comparison before and after changes (hard constraint of render refactor "Ding": keys of prerender output for...) |
| `chat-window-probe.mjs` | Probe for AI panel chat history list windowing (branch `chat-list-window`, fixing leftovers from Section 8 of REPORT-C6.5.md). |
| `editor-preview-smoke.mjs` | Editor smoke test (E0 / E1 / D3 page side): actually opens editor (?editor), adds two cards via store, seeks, and verifies Preview... |
| `emphasis-key-probe.mjs` | Clips whose output node has upstream nodes (card clips with emphasis attached) run through real prerender pipeline: do two... |
| `export-paths-measure.mjs` | Measure both complete desktop app export paths once each (render refactor "Xin"; measure only, no replacement). [--workers auto]... |
| `framework-card-pipeline-probe.mjs` | Runs user cards written with a remotion-style framework through the real prerender pipeline and export pipeline (task brief "Yi"...) |
| `gl-stage-probe.mjs` | Stage-side acceptance check probe for R9 "shared WebGL renderer for canvas cards". Two sections. |
| `gl-unified-probe.mjs` | R9 M4 / M5: after canvas cards moved into the shared renderer, "export" matches "generate snapshots → replay". |
| `guide-blind-check.mjs` | "Blind authoring" acceptance check script for the card authoring guide (acceptance check for task brief "Bing": dispatch a subagent...) |
| `inherited-props-probe.mjs` | Property table reconciliation for A2(8): check whether `INHERITED_PROPS` in `src/render/snapshot/snapshotStyleProps.mjs` actually... |
| `lottie-baseline-probe.mjs` | Probe: frame-by-frame comparison of Lottie cards before and after changes ("baseline capture" and "compare against baseline"). |
| `lottie-pipeline-probe.mjs` | Probe: after converting Lottie to remotion-style, verify once in the **real pipeline**: visible stage (play, pause, scrub), export,... |
| `lottie-renderer-probe.mjs` | Experiment: whether rendering Lottie with canvas works, and how much it differs from current SVG rendering. |
| `lottie-seed-extra-probe.mjs` | Probe: Lottie PRNG pinning: items not tested in prototype (`lottie-seed-probe.mjs`), plus "how long it takes to compute one frame... |
| `lottie-seed-probe.mjs` | Probe: Lottie "override random seed": whether jumping directly to frame N produces the same frame as advancing sequentially from... |
| `oac-probe.mjs` | Probe: does the browser put same-host different-port iframes in separate renderer processes, with and without... |
| `online-remotion-card-probe.mjs` | Whether user cards written with a remotion-style framework can be loaded and rendered correctly in a real browser (Chrome) via the... |
| `particles-paused-probe.mjs` | Probe for non-empty and time-deterministic visuals when particle card is paused. Without `--origin`, check `PC_STAGE_TEST_URL`; if... |
| `pixelmap-gl-probe.mjs` | Probe / acceptance check: whether visuals rendered by the pixel map WebGL backend match the preserved CPU reference implementation... |
| `placeholder-probe.mjs` | Run: node scripts/probes/placeholder-probe.mjs Starts its own Vite server on 5240 and a static redirect service on 5243, launches... |
| `preview-3d-playback.mjs` | 3D tab playback (regression probe): genuinely open editor, press play on 3D tab, and check whether playhead follows stage as normal. |
| `preview-3d-stream-probe.mjs` | 3D view track stream playback and precise-on-pause probe (rr-bake3d-stream). Acceptance goals. |
| `probe-gate-probe.mjs` | Acceptance check for K1 resident probe (R4b): **finish testing each card under loading overlay before entering editor**. |
| `queue-single-pass-probe.mjs` | Whether snapshots produced by queue fine-grained tasks via "single pass per segment" are equivalent to the original "batches of 4... |
| `remotion-style-probe.mjs` | End-to-end probe for remotion-style framework: real dev server, real Chrome. |
| `reopen-baseline.mjs` | Full required baseline against an isolated editor; owns and cleans up only its children. |
| `reopen-exit-matrix.mjs` | Real Home UI during each awaited recovery phase. Only the invoking probe's rooms and pages. |
| `reopen-matrix.mjs` | Additional isolated desktop acceptance. Invoked by reopen-e2e --matrix. No user data or networking changes. |
| `reveal-probe.mjs` | Acceptance probe for R7 "reveal stage" (the R7 items within the D5 + E + K combined acceptance check). |
| `seek-back-exact-probe.mjs` | Probe for "exact on stop": live render visual after jumping back and stopping must match the same frame reached by jumping forward. |
| `snapshot-diff-compare.mjs` | Visual correctness acceptance check for differential style inlining (draft A2(8) acceptance check (ii) second half). |
| `stage-content-probe.mjs` | R3 "stage content" acceptance check probe (E4b / E7 / D3 step 4). Without `--origin`, check `PC_STAGE_TEST_URL`; if still missing,... |
| `stage-isolation-probe.mjs` | E1 acceptance check: the two stage iframes genuinely land in **their own render processes** (R2). If `--origin` is omitted, check... |
| `stage-push-before-after-probe.mjs` | Whether snapshots generated frame by frame along each stage path changed before and after modifying common stage frame push code... |
| `stage-rpc-probe.mjs` | E0 / E1 acceptance check probe: mounts **two** stage iframes (`?stage=1&id=A` / `id=B`) on a "test page", driving them only via... |
| `stateful-seek-cost-probe.mjs` | Experiment: how long it takes to "jump directly to frame N" for stateful cards (motion-style) in the background stage of the online... |
| `stateful-seq-vs-jump-probe.mjs` | Verification: whether snapshots generated by "running sequentially to frame N" and "pushing from the start to frame N" are... |
| `stream-below-probe.mjs` | End-to-end probe on the **production side** of track streams (`kind: 'below'`) for below-dependent cards (the stream production...) |
| `stream-canvas-direct-probe.mjs` | End-to-end probe for producing track streams without going through PNG for canvas and WebGL cards (render refactor "Ji-1")... |
| `stream-noreplay-probe.mjs` | Remotion-style cards do not replay from mount frame during stream generation: server-side half of the end-to-end probe. |
| `stream-play-probe.mjs` | End-to-end probe for R8 track stream **stage side** (the items for decoding and playback / stage side / group stream plane in...) |
| `ws-client-test.mjs` | Connectivity probe for document service skeleton: genuinely initiates a WebSocket connection, checks in as a render node or... |
