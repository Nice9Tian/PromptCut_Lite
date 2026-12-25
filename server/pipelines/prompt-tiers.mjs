/**
 * Server-only tiered prompt builder, `card_authoring_guide` section slicer, and first-turn MCP
 * payload footprint measurement (`#79` Phase 2).
 *
 * Node-only module: do NOT import from `src/` or `server/mcp-tools.mjs` (which is bundled into
 * browser builds).
 */
import fs from 'node:fs';
import { resolveMcpProfile, selectToolsForProfile, tools } from '../lib/mcp-tools.mjs';
import { GUIDE_TOOL } from '../agent/desktop-mcp.mjs';

const GUIDE_URL = new URL('../card-authoring-guide.md', import.meta.url);
const SYSTEM_PROMPT_URL = new URL('../ai-system-prompt.md', import.meta.url);

/** Section keys accepted by `card_authoring_guide({ section })` */
export const GUIDE_SECTIONS = Object.freeze({
  summary: Object.freeze({ title: 'Overview, film structure & section index (sections 0–1)', aliases: Object.freeze(['overview']) }),
  remotion: Object.freeze({ title: 'Writing remotion-style cards (section 2, frameMode: "direct")' }),
  motion: Object.freeze({ title: 'The motion style (section 3, frameMode: "stateful")' }),
  carddef: Object.freeze({ title: 'CardDef contract & component props (sections 4.1–4.2, 7)' }),
  effects: Object.freeze({ title: 'Media effect card route & GLSL/audio examples (section 4.3)' }),
  parts: Object.freeze({ title: 'Part tree, composite cards, wrappers & media refs (sections 4.4–4.7)' }),
  controls: Object.freeze({ title: 'Control types & parameter tuning rules (section 5)' }),
  constraints: Object.freeze({ title: 'Hard constraints, dependencies & Magic UI porting (section 6)' }),
  workflow: Object.freeze({ title: 'Card creation & editing workflow (section 8)' }),
  captions: Object.freeze({ title: 'Building cards from transcription results (section 9)' }),
  audio: Object.freeze({ title: 'Audio motion cards and persistent sound (section 10)' }),
  catalog: Object.freeze({ title: 'Porting catalog (Magic UI / third-party components)' }),
  full: Object.freeze({ title: 'Complete card authoring guide + porting catalog' }),
});

const GUIDE_SECTION_KEYS = Object.freeze(Object.keys(GUIDE_SECTIONS));
const VALID_SECTIONS_MSG = GUIDE_SECTION_KEYS.join(', ');

function sliceByHeadings(markdown, startRe, stopRe = null) {
  const lines = String(markdown || '').split(/\r?\n/);
  const start = lines.findIndex((line) => startRe.test(line));
  if (start < 0) return '';
  let end = lines.length;
  if (stopRe) {
    for (let i = start + 1; i < lines.length; i += 1) {
      if (stopRe.test(lines[i])) {
        end = i;
        break;
      }
    }
  }
  return lines.slice(start, end).join('\n').trim();
}

function rawSectionSlice(guideMarkdown, key, catalogText = '') {
  switch (key) {
    case 'remotion':
      return sliceByHeadings(guideMarkdown, /^## 2\./, /^## 3\./);
    case 'motion':
      return sliceByHeadings(guideMarkdown, /^## 3\./, /^## 4\./);
    case 'carddef': {
      const part4 = sliceByHeadings(guideMarkdown, /^## 4\./, /^### 4\.3\b/);
      const part7 = sliceByHeadings(guideMarkdown, /^## 7\./, /^## 8\./);
      return [part4, part7].filter(Boolean).join('\n\n');
    }
    case 'effects':
      return sliceByHeadings(guideMarkdown, /^### 4\.3\b/, /^### 4\.4\b/);
    case 'parts':
      return sliceByHeadings(guideMarkdown, /^### 4\.4\b/, /^## 5\./);
    case 'controls':
      return sliceByHeadings(guideMarkdown, /^## 5\./, /^## 6\./);
    case 'constraints':
      return sliceByHeadings(guideMarkdown, /^## 6\./, /^## 7\./);
    case 'workflow':
      return sliceByHeadings(guideMarkdown, /^## 8\./, /^## 9\./);
    case 'captions':
      return sliceByHeadings(guideMarkdown, /^## 9\./, /^## 10\./);
    case 'audio':
      return sliceByHeadings(guideMarkdown, /^## 10\./, null);
    case 'catalog':
      return String(catalogText || '').trim() || '_Porting catalog is empty._';
    default:
      return '';
  }
}

function buildSummarySection(guideMarkdown, catalogText = '') {
  const intro = sliceByHeadings(guideMarkdown, /^# /, /^## 2\./);
  const fullBytes = Buffer.byteLength(`${guideMarkdown}\n${catalogText}`, 'utf8');
  const rows = [
    '| Section | Description | Bytes |',
    '| --- | --- | ---: |',
  ];
  for (const key of GUIDE_SECTION_KEYS) {
    if (key === 'summary') continue;
    const bytes = key === 'full'
      ? fullBytes
      : Buffer.byteLength(rawSectionSlice(guideMarkdown, key, catalogText), 'utf8');
    rows.push(`| \`${key}\` | ${GUIDE_SECTIONS[key].title} | ${bytes} |`);
  }
  return [
    intro,
    '',
    '## Guide sections (load on demand)',
    'Pass `section` to `card_authoring_guide({ section })` to load only the section you need:',
    '',
    ...rows,
  ].join('\n').trim();
}

/**
 * Extract a named section from `server/card-authoring-guide.md`.
 * Omitting `section` or passing `''` / `'full'` returns `${guideMarkdown}\n${catalogText}` unchanged
 * for 100% backward compatibility.
 */
export function extractGuideSection(guideMarkdown, section, catalogText = '') {
  if (section === undefined || section === null || String(section).trim() === '') {
    return `${guideMarkdown}\n${catalogText}`;
  }
  const raw = String(section).trim().toLowerCase();
  const key = raw === 'overview' ? 'summary' : raw;
  if (key === 'full') {
    return `${guideMarkdown}\n${catalogText}`;
  }
  if (!Object.hasOwn(GUIDE_SECTIONS, key)) {
    throw Object.assign(
      new Error(`Unknown card_authoring_guide section "${section}". Valid sections: ${VALID_SECTIONS_MSG}.`),
      { status: 400 },
    );
  }
  const body = key === 'summary'
    ? buildSummarySection(guideMarkdown, catalogText)
    : rawSectionSlice(guideMarkdown, key, catalogText);
  const footer = `\n\n---\n_Loaded card_authoring_guide section "${key}". Pass section: "full" or another section key (${VALID_SECTIONS_MSG}) for more._`;
  return `${body}${footer}`;
}

function buildCoreSystemPrompt(fullPrompt) {
  const projectStructure = sliceByHeadings(fullPrompt, /^## Project structure\b/, /^## /);
  const timelineCards = sliceByHeadings(fullPrompt, /^## Always build the video on the timeline with cards\b/, /^## /);

  return [
    '# PromptCut AI assistant system prompt (core profile)',
    '',
    'You are the AI assistant of the PromptCut video editor. Operate directly on the user\'s multi-track video project through MCP tools.',
    '',
    projectStructure,
    '',
    timelineCards,
    '',
    '## Core timeline, caption, and export workflow',
    '- **Template-first card editing**: Call `list_cards()` to scan summaries (`useWhen`, tags, parameter names), then `list_cards({ cardId })` for full controls/defaults before `add_clip`. Modify existing clips in place with `update_clip`, `set_position`, `set_rect`, or `align`; do not delete and rebuild.',
    '- **Tracks & cuts**: Use `get_project`, `list_tracks`, `add_track`, `list_cuts`, `list_media`, and `import_media`. Keep timeline duration driven by content unless explicitly truncating via `set_project_meta`.',
    '- **Captions**: Read transcripts with `get_transcript`, add a `caption-track` clip and populate it with `fill_captions`, then refine individual lines with `list_captions` + `edit_caption`.',
    '- **Export**: Start renders with `export_video` and poll completion with `get_export_status`.',
    '- **One visual subject per clip**: Place each graphic beat on its own clip and track; do not dump standalone code into replies.',
    '',
    '## Reporting & interaction principles',
    '- Report concise results (not raw JSON or clipIds) with `report_progress` (`final: true` when done; add `blocked: true` if user input or an unavailable prerequisite blocks progress).',
    '- Take initiative directly on the timeline, verify parameters against `list_cards({ cardId })`, and reconcile final reports against every user request.',
    '',
    '## Unlocking additional capability tiers',
    '- This session started in a compact MCP tool profile (`core`) to minimize first-turn token overhead for talking-head packaging, captions, and template layouts.',
    '- To author custom cards, composite parts, filters, or audio FX, activate `authoring` via `get_skill_guide({ activateProfile: "authoring" })` (and load targeted slices via `card_authoring_guide({ section: "summary" | "remotion" | "motion" })`).',
    '- To inspect frames (`see_frames`), work in 3D cuts/cameras, use advanced audio/TTS, web collect, browser, or multi-agent tools, activate composable profiles such as `"core,perception"`, `"core,authoring,3d"`, or `"full"` via `get_skill_guide({ activateProfile })` or `PROMPTCUT_MCP_PROFILE`.',
  ].filter((part) => part !== undefined).join('\n');
}

/**
 * Build the system prompt for a given MCP exposure profile (`'core'`, `'authoring'`, `'full'`, or composable).
 * Returns the full `server/ai-system-prompt.md` verbatim for `'full'` / `'advanced'`.
 */
export function buildTieredSystemPrompt({ profile = 'full', systemPromptMarkdown } = {}) {
  const fullPrompt = typeof systemPromptMarkdown === 'string'
    ? systemPromptMarkdown
    : fs.readFileSync(SYSTEM_PROMPT_URL, 'utf8');
  const resolved = resolveMcpProfile(profile);
  if (resolved.mode === 'full') return fullPrompt;
  const corePrompt = buildCoreSystemPrompt(fullPrompt);
  if (!resolved.tiers.has('authoring')) return corePrompt;
  const createCard = sliceByHeadings(fullPrompt, /^## Creating a new card\b/, /^## /);
  const codeBlocks = sliceByHeadings(fullPrompt, /^## Code blocks\b/, /^## /);
  return [
    corePrompt,
    '',
    '## Authoring profile note',
    '- Prefer loading targeted slices with `card_authoring_guide({ section: "summary" | "remotion" | "motion" })` before creating or editing custom cards.',
    '',
    createCard,
    '',
    codeBlocks,
  ].filter(Boolean).join('\n');
}

/**
 * Compute deterministic first-turn MCP payload footprint for a profile (`tools/list` JSON + system prompt +
 * first-turn guide payload) so tests and benchmarks can assert exact byte and token reductions.
 */
export function measureMcpPayloadFootprint({
  profile = 'full',
  includeDesktopGuideTool = true,
  catalogText = '',
} = {}) {
  const resolved = resolveMcpProfile(profile);
  const selected = selectToolsForProfile(profile, tools);
  const wireTools = selected.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }));
  if (includeDesktopGuideTool) wireTools.unshift({ ...GUIDE_TOOL });

  const toolsJsonBytes = Buffer.byteLength(JSON.stringify({ tools: wireTools }), 'utf8');
  const promptText = buildTieredSystemPrompt({ profile });
  const promptBytes = Buffer.byteLength(promptText, 'utf8');

  let guideBytes = 0;
  if (resolved.mode === 'full') {
    const guideMd = fs.readFileSync(GUIDE_URL, 'utf8');
    guideBytes = Buffer.byteLength(extractGuideSection(guideMd, 'full', catalogText), 'utf8');
  } else if (resolved.tiers.has('authoring')) {
    const guideMd = fs.readFileSync(GUIDE_URL, 'utf8');
    guideBytes = Buffer.byteLength(extractGuideSection(guideMd, 'summary', catalogText), 'utf8');
  }

  const totalBytes = toolsJsonBytes + promptBytes + guideBytes;
  return {
    profile: String(profile || 'full'),
    mode: resolved.mode,
    toolsCount: wireTools.length,
    toolsJsonBytes,
    promptBytes,
    guideBytes,
    totalBytes,
    estimatedTokens: Math.ceil(totalBytes / 4),
  };
}
