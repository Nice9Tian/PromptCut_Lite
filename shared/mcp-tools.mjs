// Facade for backward compatibility
//
// Each tool's `side` (C6.5 D1, `docs/plan/c65-design.md` section 5; per-tool rationale in docs/archive/agent-reports/AGENT-c65-agent.md):
//   - "agent": Executed on the Agent server side (editor vite process). When a project replica is
//              present (the page has connected to the document service, see server/agent/), runs
//              src/mcp/handlers on the replica, computing operations to submit to the document
//              service with the expected version under the Agent chat identity; when there is no
//              replica (the page has not connected to the document service yet, or headless
//              instances disabled the document service), executed via the page as before. Tools
//              that both read page state and write to the project (set_project_meta, switch_cut,
//              add_cut, remove_cut, attach_clip_motion) are also on this side (c65-integ2 ruling,
//              D1 criterion): required page state (playhead, tracks in page memory) is requested
//              read-only once via the page channel, see PAGE_STATE_TOOLS in
//              server/agent/agent-exec.mjs.
//   - "page":  Executed only on the page: reads page-only state (selection, playhead, panel UI,
//              job table in the page), or requires browser capabilities and writes to the project
//              only when background jobs complete; moving to the server side would lose state or
//              fail to write into the same submission.
//   - "server": Executed in place on the server side without touching the project (wait,
//              report_progress, and the four multi-Agent tools for spawn_agent and bulletin board).
import { projectTools } from "./tools/project.mjs";
import { clipsTools } from "./tools/clips.mjs";
import { layoutTools } from "./tools/layout.mjs";
import { tracksTools } from "./tools/tracks.mjs";
import { partsTools } from "./tools/parts.mjs";
import { effectsTools } from "./tools/effects.mjs";
import { cutsTools } from "./tools/cuts.mjs";
import { audioTools } from "./tools/audio.mjs";
import { aiTools } from "./tools/ai.mjs";
import { cardsTools } from "./tools/cards.mjs";
import { visionTools } from "./tools/vision.mjs";
import { collectTools } from "./tools/collect.mjs";
import { browserTools } from "./tools/browser.mjs";
import { agentTools } from "./tools/agent.mjs";
import { coreTools } from "./tools/core.mjs";

/** Tool name → group (filename in server/tools/). Used by tool call event icons (C6.5 D2) */
export const toolGroups = Object.fromEntries([
  ["project", projectTools], ["clips", clipsTools], ["layout", layoutTools], ["tracks", tracksTools], ["parts", partsTools],
  ["effects", effectsTools], ["cuts", cutsTools], ["audio", audioTools], ["ai", aiTools], ["cards", cardsTools],
  ["vision", visionTools], ["collect", collectTools], ["browser", browserTools], ["agent", agentTools], ["core", coreTools],
].flatMap(([group, list]) => list.map((t) => [t.name, group])));

const RAW_TOOLS = [
  ...projectTools,
  ...clipsTools,
  ...layoutTools,
  ...tracksTools,
  ...partsTools,
  ...effectsTools,
  ...cutsTools,
  ...audioTools,
  ...aiTools,
  ...cardsTools,
  ...visionTools,
  ...collectTools,
  ...browserTools,
  ...agentTools,
  ...coreTools,
];

/**
 * Scenario-based MCP tool exposure tiers (`#79` Phase 2).
 * Pure data only (zero Node built-ins): this module is bundled into the browser by `src/ai/mcpExecutor.ts`.
 */
const CORE_TOOL_NAMES = new Set([
  "get_project", "list_media", "import_media", "set_project_meta", "set_theme",
  "export_video", "get_export_status",
  "list_cards", "add_clip", "update_clip", "remove_clip", "duplicate_clip", "split_clip", "get_clip",
  "set_position", "set_rect", "align", "get_layout",
  "list_tracks", "add_track", "list_cuts",
  "get_transcript", "fill_captions", "list_captions", "edit_caption",
  "report_progress", "wait",
]);

const AUTHORING_TOOL_NAMES = new Set([
  "card_authoring_guide", "get_card_source", "create_card", "edit_card", "apply_card", "bake_card", "inspect_card_dom",
  "list_parts", "add_composite", "add_part", "set_part", "remove_part", "move_part",
  "set_clip", "set_emphasis", "nudge",
  "list_filters", "create_filter", "update_filter", "remove_filter", "apply_filter",
  "list_audio_fx", "create_audio_fx", "update_audio_fx", "remove_audio_fx", "apply_audio_fx",
  "list_media_effects", "set_clip_volume", "set_clip_muted", "render_card_audio", "cancel_card_audio",
]);

const TAG_TOOL_SETS = Object.freeze({
  perception: new Set([
    "see_frames", "get_gif", "get_selection", "detect_shots", "list_shots",
    "transcribe_media", "stt_status", "stt_install", "measure_audio", "background_job_status",
  ]),
  "3d": new Set([
    "set_camera3d", "add_cut", "set_cut_kind", "prerender_cut_to_2d",
    "list_cameras", "add_camera", "update_camera", "remove_camera",
  ]),
  audio_advanced: new Set([
    "sound_presets", "sound_generate", "sound_status", "sound_cancel",
    "separate_audio", "measure_audio_js", "create_audio", "voice_list", "voice_generate",
  ]),
  collect: new Set(collectTools.map((t) => t.name)),
  browser: new Set(browserTools.map((t) => t.name)),
  multi_agent: new Set(agentTools.map((t) => t.name)),
});

/** Tool name -> primary tier (`'core' | 'authoring' | 'advanced'`) */
export const TOOL_TIERS = Object.freeze(
  Object.fromEntries(
    RAW_TOOLS.map((t) => [
      t.name,
      CORE_TOOL_NAMES.has(t.name) ? "core" : AUTHORING_TOOL_NAMES.has(t.name) ? "authoring" : "advanced",
    ]),
  ),
);

/** Tool name -> capability sub-tags (`readonly string[]`) */
export const TOOL_TAGS = Object.freeze(
  Object.fromEntries(
    RAW_TOOLS.map((t) => {
      const tags = [];
      for (const [tag, set] of Object.entries(TAG_TOOL_SETS)) {
        if (set.has(t.name)) tags.push(tag);
      }
      return [t.name, Object.freeze(tags)];
    }),
  ),
);

/** Named MCP exposure profiles and composable sub-tag tokens */
export const MCP_PROFILES = Object.freeze({
  core: Object.freeze({
    kind: "tier",
    tiers: Object.freeze(["core"]),
    description: "Core timeline, layout, built-in card parameters, captions, media basics, progress & export (~27 tools).",
  }),
  authoring: Object.freeze({
    kind: "tier",
    tiers: Object.freeze(["core", "authoring"]),
    description: "Core timeline editing plus custom card, composite part, filter, and audio FX authoring (~58 tools).",
  }),
  advanced: Object.freeze({
    kind: "tier",
    tiers: Object.freeze(["core", "authoring", "advanced"]),
    description: "All tools including perception, 3D camera/cuts, pixel maps, audio synthesis, collect, browser, and multi-agent (138 tools).",
  }),
  full: Object.freeze({
    kind: "tier",
    tiers: Object.freeze(["core", "authoring", "advanced"]),
    description: "Full tool catalog (alias for advanced; default when PROMPTCUT_MCP_PROFILE is unset).",
  }),
  perception: Object.freeze({
    kind: "tag",
    tag: "perception",
    description: "Visual inspection, shot detection, STT, audio loudness measurement, and job polling.",
  }),
  "3d": Object.freeze({
    kind: "tag",
    tag: "3d",
    description: "3D perspective, 3D cuts, camera lane choreography, and prerender-to-2D.",
  }),
  audio_advanced: Object.freeze({
    kind: "tag",
    tag: "audio_advanced",
    description: "Sound synthesis, voiceover TTS, audio separation, and custom JS audio measurement.",
  }),
  collect: Object.freeze({
    kind: "tag",
    tag: "collect",
    description: "Web video/media collection (search, probe, download, login).",
  }),
  browser: Object.freeze({
    kind: "tag",
    tag: "browser",
    description: "Built-in headless/interactive web browser tools.",
  }),
  multi_agent: Object.freeze({
    kind: "tag",
    tag: "multi_agent",
    description: "Parallel multi-Agent scope declaration, messaging, and subagent spawning.",
  }),
});

const VALID_PROFILE_TOKENS = new Set([...Object.keys(MCP_PROFILES), "all"]);
const VALID_PROFILE_LIST = "core, authoring, advanced, full, perception, 3d, audio_advanced, collect, browser, multi_agent";

/**
 * Normalize an MCP profile spec (`undefined`, `'core'`, `'authoring'`, `'full'`, `'core,perception'`,
 * `'core,authoring,3d'`, etc.) into a resolved descriptor.
 * When `strict: true`, throws an Error on unknown profile tokens.
 */
export function resolveMcpProfile(spec, { strict = false } = {}) {
  if (spec === undefined || spec === null || String(spec).trim() === "") {
    return { mode: "full", tokens: ["full"], tiers: new Set(["core", "authoring", "advanced"]), tags: new Set() };
  }
  const rawTokens = String(spec).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (rawTokens.length === 0) {
    return { mode: "full", tokens: ["full"], tiers: new Set(["core", "authoring", "advanced"]), tags: new Set() };
  }
  const tokens = [];
  for (const tok of rawTokens) {
    if (!VALID_PROFILE_TOKENS.has(tok)) {
      if (strict) throw new Error(`Unknown MCP profile token "${tok}". Valid profiles: ${VALID_PROFILE_LIST}.`);
      continue;
    }
    if (!tokens.includes(tok)) tokens.push(tok);
  }
  if (tokens.length === 0) {
    return { mode: "full", tokens: ["full"], tiers: new Set(["core", "authoring", "advanced"]), tags: new Set() };
  }
  if (tokens.includes("full") || tokens.includes("all") || tokens.includes("advanced")) {
    return { mode: "full", tokens: ["full"], tiers: new Set(["core", "authoring", "advanced"]), tags: new Set() };
  }
  const tiers = new Set();
  const tags = new Set();
  for (const tok of tokens) {
    const desc = MCP_PROFILES[tok];
    if (desc?.kind === "tier") {
      for (const tier of desc.tiers) tiers.add(tier);
    } else if (desc?.kind === "tag") {
      tags.add(desc.tag);
    }
  }
  const mode = tags.size === 0 && tiers.size === 1 && tiers.has("core")
    ? "core"
    : tags.size === 0 && tiers.size === 2 && tiers.has("core") && tiers.has("authoring")
      ? "authoring"
      : "custom";
  return { mode, tokens, tiers, tags };
}

/**
 * Filter a tool manifest (defaults to `tools`) to the subset exposed by `spec`, preserving canonical order.
 * Omitting `spec` or passing `'full'` / `'advanced'` returns all tools.
 */
export function selectToolsForProfile(spec, list = tools, opts = {}) {
  const resolved = resolveMcpProfile(spec, opts);
  if (resolved.mode === "full") return list.slice();
  return list.filter((t) => {
    const tier = t.tier ?? TOOL_TIERS[t.name] ?? "advanced";
    if (resolved.tiers.has(tier)) return true;
    const tags = t.tags ?? TOOL_TAGS[t.name] ?? [];
    return tags.some((tag) => resolved.tags.has(tag));
  });
}

export const tools = RAW_TOOLS.map((t) => ({
  ...t,
  tier: TOOL_TIERS[t.name],
  tags: TOOL_TAGS[t.name],
}));
