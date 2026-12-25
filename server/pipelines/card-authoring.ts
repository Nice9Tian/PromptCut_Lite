import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import ts from 'typescript';
import {
  readEffective, writeCardFile, overridesRoot, overrideFileFor, repoFileForOverride,
  effectiveIsFile, userCardDirEntries, overlayOnlyUserFiles,
  setCardHasher, setCardIdentifier, emitCardSourceChange,
} from '../lib/card-overrides.mjs';
import { createCardSync, isSyncablePath, sourceHash } from './card-sync.mjs';
import { cardCodePreimage, localImportsOf, CARD_CODE_ID_HEX } from '../../shared/render/cardCodeIdentity.mjs';
import { remotionStyleErrors } from '../lib/remotion-style-check.mjs';
import { tr } from '../lib/i18n.mjs';

/* ────────────────────────────────────────────────────────────────────
 * From 0.4: Agent can read and edit original source code of **all** cards (built-in cards
 * included), but cannot edit HTML.
 *
 * Why "edit source, not HTML": DOM on stage is a derivative rendered by React from source and
 * parameters; next render will overwrite directly edited DOM, and every frame during export also
 * re-renders from source: editing DOM is equivalent to creating a second truth. Therefore DOM is
 * inspect-only (inspect_card_dom, marking which source line rendered each node), and modifications
 * always land back in source (edit_card). See docs/archive/topics/render-rebuild-plan.md
 * "Target architecture".
 *
 * Editable scope is restricted to card directories and shared parts library; kernel, editor, and
 * server are strictly off limits. Built-in files are backed up to out/card-edits/ before edits,
 * recoverable if corrupted.
 * ──────────────────────────────────────────────────────────────────── */

/** Directories scanned when finding definition files by card id (non-recursive: subdirectories like vendor/ are implementations referenced by cards, not cards) */
const CARD_DEF_DIRS = ['src/cards/native', 'src/cards/magicui'];
/** Scope of source code that Agent can edit */
const EDITABLE_ROOTS = ['src/cards/', 'src/parts/'];
const EDITABLE_EXT = /\.(tsx|ts|css)$/;
export const MAX_EDIT_BYTES = 256 * 1024;

export const toRel = (root: string, abs: string) => path.relative(root, abs).split(path.sep).join('/');

/** Whether Agent can edit this relative path: under card / part directory, source or style file, not a test */
export function isEditablePath(rel: string): boolean {
  if (!rel || rel.includes('..') || path.isAbsolute(rel)) return false;
  if (/\.test\.(ts|tsx|mjs)$/.test(rel)) return false;
  return EDITABLE_ROOTS.some((r) => rel.startsWith(r)) && EDITABLE_EXT.test(rel);
}

/** Card id → source file defining it (relative to repo root). User cards first, then built-in cards; returns null if neither */
export function findCardFile(root: string, id: string): string | null {
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(id)) return null;
  // When an overlay layer exists, user cards not originally on this machine exist only in the overlay
  // layer (see card-overrides.mjs file header)
  if (effectiveIsFile(root, path.join(root, 'src', 'cards', 'user', `${id}.tsx`))) return `src/cards/user/${id}.tsx`;
  const re = new RegExp(`\\bid:\\s*["'\`]${id}["'\`]`);
  for (const dir of CARD_DEF_DIRS) {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) continue;
    for (const f of fs.readdirSync(abs).sort()) {
      if (!f.endsWith('.tsx')) continue;
      // Read effective content (overlay layer first): id and exports cannot be edited, but checks must
      // match the copy that is actually loaded
      const src = readEffective(root, path.join(abs, f));
      if (re.test(src) && /\bCardDef\b/.test(src)) return `${dir}/${f}`;
    }
  }
  return null;
}

/** Local files directly used by a file (relative imports within editable scope); style files also count: half the visuals are in CSS */
export function localImports(root: string, rel: string): string[] {
  // The version in the overlay layer might import additional files: closure, share count, and code
  // hash must all be calculated based on the copy actually loaded.
  // Rules for "which files to track" are shared with online pages (`src/render/cardCodeIdentity.mjs`);
  // here only injecting the "overlay layer first" reading strategy.
  return localImportsOf(rel, {
    read: (r: string) => readEffective(root, path.join(root, r)),
    isFile: (r: string) => effectiveIsFile(root, path.join(root, r)),
  });
}

/** All local source of a card: definition file + card / part files it uses throughout (first is definition file) */
export function importClosure(root: string, rel: string, limit = 60): string[] {
  const seen = [rel];
  for (let i = 0; i < seen.length && seen.length < limit; i++) {
    for (const r of localImports(root, seen[i])) if (!seen.includes(r)) seen.push(r);
  }
  return seen;
}

/** All card definition files (user cards + built-in cards), used to count "how many cards share this file" */
function allCardFiles(root: string): string[] {
  const out: string[] = [];
  for (const f of userCardDirEntries(root)) if (f.endsWith('.tsx')) out.push(`src/cards/user/${f}`);
  for (const dir of CARD_DEF_DIRS) {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) continue;
    for (const f of fs.readdirSync(abs)) {
      if (f.endsWith('.tsx') && /\bCardDef\b/.test(fs.readFileSync(path.join(abs, f), 'utf8'))) out.push(`${dir}/${f}`);
    }
  }
  return out;
}

/** How many cards' source closures contain each file. Editing a shared file modifies that many cards; tell Agent */
export function sharedByCounts(root: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const f of allCardFiles(root)) for (const r of importClosure(root, f)) counts.set(r, (counts.get(r) || 0) + 1);
  return counts;
}

/** Newly added `compositing: 'independent'` in source: sole authority for this value is review table (A0.2) */
const COMPOSITING_INDEPENDENT = /compositing\s*:\s*['"`]independent['"`]/g;

/**
 * Whether this file has a named export of a CardDef **object**.
 *
 * The 7 aggregate array files like `export const nativeCards: CardDef<any>[] = [...]` also look
 * like `export const xxx: CardDef`, but they have no object to write fields on: requiring frameMode
 * cannot be applied to them, otherwise any edit is rejected unconditionally. Array declarations are
 * therefore excluded based on "whether the space between `:` and `=` ends with `[]`".
 */
const CARDDEF_DECL = /export\s+const\s+\w+\s*:\s*CardDef\b([^=]*)=/g;
export function hasCardDefObject(source: string): boolean {
  for (const m of source.matchAll(CARDDEF_DECL)) {
    if (!/\[\s*\]\s*$/.test(m[1])) return true;
  }
  return false;
}

/** Patterns forbidden to **newly** appear after edits: export pushes time by frame; these don't follow frames. Existing spared (author's business) */
const RISKY_PATTERNS: [RegExp, string][] = [
  [/\bDate\.now\s*\(/g, 'Date.now(): to read the time, use the t passed to the component'],
  [/\bnew\s+Date\s*\(\s*\)/g, 'new Date(): to read the time, use the t passed to the component'],
  [/\bsetTimeout\s*\(|\bsetInterval\s*\(/g, 'setTimeout / setInterval driving animation: use motion\'s animate, or read t'],
  [/\bIntersectionObserver\b/g, 'IntersectionObserver: a card plays as soon as it mounts, there is no "scroll into viewport"'],
  [/\bsetAnimationLoop\b/g, 'setAnimationLoop: write the 3D scene as a pure function of t, and call render explicitly again when t changes (follow scene-3d.tsx)'],
  [COMPOSITING_INDEPENDENT, "compositing: 'independent': \"draws only itself, can be prerendered separately and moved to the cloud\" is a review conclusion and can only be written in the review table src/cards/capabilities.json (A0.2); a declaration in the source does not count"],
];

/** Whether a single edit to a built-in / shared file can be written to disk */
export function checkSourceEdit(rel: string, before: string, after: string): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (Buffer.byteLength(after, 'utf8') > MAX_EDIT_BYTES) errors.push(`The edit is over ${MAX_EDIT_BYTES / 1024}KB, too large.`);
  if (/\.(tsx|ts)$/.test(rel)) {
    const out = ts.transpileModule(after, {
      reportDiagnostics: true,
      fileName: rel,
      compilerOptions: { jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
    });
    for (const d of out.diagnostics || []) {
      const pos = d.start !== undefined ? after.slice(0, d.start).split('\n').length : undefined;
      errors.push(`Syntax error${pos ? ` (line ${pos})` : ''}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
    }
  }
  /*
   * Card files declared as remotion-style (`frameMode: "direct"`): checked by remotion-style rules
   * (`remotion-style-check.mjs`), each with line numbers. Built-in cards are not written with
   * frameworks, so this uses delta criteria: only violations newly added in this edit are rejected;
   * pre-existing ones are not penalized.
   * On such files, it replaces the entries about time and timers in the table below (the copy for
   * those entries advises using Motion, which is incorrect for remotion-style cards).
   */
  const remotion = /\.(tsx|ts)$/.test(rel) && hasCardDefObject(after)
    ? remotionStyleErrors(after, { before, fileName: rel, legacyAbsolute: false })
    : null;
  if (remotion) errors.push(...remotion.errors);
  for (const [re, why] of RISKY_PATTERNS) {
    if (remotion?.remotionStyle && re !== COMPOSITING_INDEPENDENT) continue;
    const n0 = (before.match(re) || []).length;
    const n1 = (after.match(re) || []).length;
    if (n1 > n0) errors.push(`This edit newly added ${why}.`);
  }
  // Card definition files: CardDef named export and id cannot be changed; otherwise the registry
  // will not recognize it, or its identity changes
  if (/export\s+const\s+\w+\s*:\s*CardDef/.test(before)) {
    if (!/export\s+const\s+\w+\s*:\s*CardDef/.test(after)) errors.push('After the edit there is no `export const xxx: CardDef` anymore. The registry relies on it to recognize the card.');
    const idOf = (s: string) => (s.match(/\bid:\s*["'`]([^"'`]+)["'`]/) || [])[1];
    if (idOf(before) !== idOf(after)) errors.push(`The id of CardDef changed from "${idOf(before)}" to "${idOf(after)}". A card id cannot change, clips on the timeline use it to find the card.`);
    // frameMode is an absolute check, not delta: A0.1 has already filled in all 31 CardDef object files;
    // it must not be dropped after editing: losing it falls back to "dynamically derived from timing",
    // and scheduling will quietly take a different path.
    if ((hasCardDefObject(before) || hasCardDefObject(after)) && !/\bframeMode\s*:/.test(after)) {
      errors.push('The frameMode field is missing in CardDef. How frames are obtained (direct / stateful) must be hard-coded, not inferred.');
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Save an original copy before modifying card files, returning relative path of the backup.
 * Both built-in / shared files and user cards are backed up (`cloud-task.md` B2: user cards are
 * also backed up); also used before sync overwrites the local copy (C6.6 Section 5, card-level
 * reuse of edit_card backup mechanism).
 */
export function backupBeforeEdit(root: string, rel: string, content: string): string {
  const dir = path.join(root, 'out', 'card-edits');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, `${stamp}__${rel.replace(/\//g, '__')}`);
  fs.writeFileSync(file, content, 'utf8');
  return toRel(root, file);
}

/* ── source map: map "transformed" line numbers recorded by React back to source line numbers ──
 * React 19 dev build leaves _debugStack on each fiber, containing the JSX line location that
 * rendered this node: but the line number is from Vite-transformed code (in testing,
 * rank-bars.tsx:59 is an animate property in the original file). After source map conversion,
 * it is 6/6 accurate. Decode VLQ ourselves instead of pulling in a third-party package:
 * it is only a few dozen lines, and the install package might not include that package. */
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decode mappings: return [gen col, source file index, orig line, orig col] per line (generated code), all 0-based */
export function decodeMappings(mappings: string): number[][][] {
  const lines: number[][][] = [];
  let src = 0, oLine = 0, oCol = 0;
  for (const lineStr of mappings.split(';')) {
    const segs: number[][] = [];
    let gCol = 0;
    if (lineStr) {
      for (const segStr of lineStr.split(',')) {
        const vals: number[] = [];
        let shift = 0, value = 0;
        for (const ch of segStr) {
          let d = B64.indexOf(ch);
          const cont = d & 32;
          d &= 31;
          value += d << shift;
          if (cont) shift += 5;
          else { vals.push(value & 1 ? -(value >>> 1) : value >>> 1); value = 0; shift = 0; }
        }
        if (!vals.length) continue;
        gCol += vals[0];
        if (vals.length >= 4) { src += vals[1]; oLine += vals[2]; oCol += vals[3]; segs.push([gCol, src, oLine, oCol]); }
      }
    }
    lines.push(segs);
  }
  return lines;
}

/** Generated code line and col (both 1-based) → original position (1-based); returns null if not found */
export function originalPosition(decoded: number[][][], line: number, col: number): { line: number; col: number } | null {
  const segs = decoded[line - 1];
  if (!segs || !segs.length) return null;
  let hit: number[] | null = null;
  for (const s of segs) { if (s[0] <= col - 1) hit = s; else break; }
  hit = hit || segs[0];
  return { line: hit[2] + 1, col: hit[3] + 1 };
}

/** A node in the read-only DOM tree (collected from the page, with source location filled in by server) */
export interface DomNode {
  ref: number;
  parent: number;
  tag: string;
  cls: string;
  text: string;
  owner: string | null;
  site: { path: string; line: number; col: number } | null;
  where?: string;
  rect: number[];
  wrap: number;
  desc: number;
  children: number[];
}

/**
 * Format the node table into text for the model: from fromRef down depth levels, labeling
 * anything beyond as "…N more descendants [ref_x]".
 * Flag when the same source line appears multiple times among siblings (lists generated by .map):
 * modifying that line will change all of them simultaneously.
 */
export function formatDomTree(nodes: DomNode[], fromRef: number, depth: number, maxLines = 160): string {
  const out: string[] = [];
  let truncated = 0;
  const walk = (ref: number, d: number) => {
    const n = nodes[ref];
    if (!n) return;
    if (out.length >= maxLines) { truncated++; return; }
    const siblings = n.parent >= 0 ? nodes[n.parent].children.map((c) => nodes[c]) : [];
    const sameSite = n.where ? siblings.filter((s) => s.where === n.where).length : 0;
    const parts = [
      `[ref_${n.ref}]`,
      n.tag + (n.cls ? '.' + n.cls : ''),
      n.text ? JSON.stringify(n.text) : '',
      n.owner ? `‹${n.owner}›` : '',
      n.where || '',
      sameSite > 1 ? `(the same source line produced ${sameSite} sibling nodes)` : '',
      n.wrap ? `(collapsed ${n.wrap} wrapper layers)` : '',
      `${n.rect[2]}×${n.rect[3]}@${n.rect[0]},${n.rect[1]}`,
    ].filter(Boolean);
    if (d >= depth && n.children.length) parts.push(`...${n.desc} more descendants, pass ref:${n.ref} to look further down`);
    out.push('  '.repeat(d) + parts.join(' '));
    if (d < depth) for (const c of n.children) walk(c, d + 1);
  };
  walk(fromRef, 0);
  if (truncated) out.push(`...output stops at ${maxLines} lines, ${truncated} more nodes are not listed; pick a ref to look further down`);
  return out.join('\n');
}

/**
 * Collect stage DOM tree in export page (executed inside the page). Collapse wrapper layers that
 * "have only one child and no text of their own":
 * In testing, card content is always below levels 6-7, and top levels are shells of ExportView /
 * Stage; without collapsing, "inspecting three levels" yields nothing.
 */
export function EXTRACT_DOM(): DomNode[] {
  const stage = document.getElementById('root')?.firstElementChild;
  if (!stage) return [];
  const fiberOf = (el: Element): any => {
    const k = Object.keys(el).find((x) => x.startsWith('__reactFiber$'));
    return k ? (el as any)[k] : null;
  };
  const ownerName = (el: Element) => {
    let f = fiberOf(el);
    while (f) { if (typeof f.type === 'function') return f.type.displayName || f.type.name || null; f = f.return; }
    return null;
  };
  // The first frame of _debugStack is jsxDEV itself; look down for the first call site inside /src/
  const siteOf = (el: Element) => {
    const f = fiberOf(el);
    const s = f && f._debugStack ? String(f._debugStack.stack || f._debugStack) : '';
    for (const l of s.split('\n').slice(1)) {
      if (/jsx-dev-runtime|react-dom|react_stack_bottom_frame/.test(l)) continue;
      const m = l.match(/https?:\/\/[^/]+(\/src\/[^?:)\s]+)(?:\?[^:)\s]*)?:(\d+):(\d+)/);
      if (m) return { path: m[1], line: Number(m[2]), col: Number(m[3]) };
    }
    return null;
  };
  const ownText = (el: Element) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue).join('').trim();
  const nodes: DomNode[] = [];
  const visit = (el: Element, parent: number): number => {
    let cur = el;
    let wrap = 0;
    while (cur.children.length === 1 && !ownText(cur)) { cur = cur.children[0]; wrap++; }
    const r = cur.getBoundingClientRect();
    const node: DomNode = {
      ref: nodes.length, parent,
      tag: cur.tagName.toLowerCase(),
      cls: (cur.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean).slice(0, 4).join('.'),
      text: ownText(cur).slice(0, 40),
      owner: ownerName(cur), site: siteOf(cur),
      rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
      wrap, desc: cur.querySelectorAll('*').length, children: [],
    };
    nodes.push(node);
    for (const c of [...cur.children]) node.children.push(visit(c, node.ref));
    return node.ref;
  };
  visit(stage, -1);
  return nodes;
}

/** Only keep clip for clipId (same approach as isolateClip in vite-plugin-vision, written separately to avoid coupling) */
export function isolateClipForDom(project: any, clipId: string): { project: any; clip: any } | null {
  for (const track of project?.tracks || []) {
    for (const clip of track.clips || []) {
      if (clip.id !== clipId) continue;
      const keepMedia = clip.mediaId ? (project.media || []).filter((m: any) => m.id === clip.mediaId) : [];
      return { clip, project: { ...project, media: keepMedia, tracks: [{ ...track, hidden: false, clips: [clip] }] } };
    }
  }
  return null;
}

/**
 * Card creation endpoint.
 *
 * AI file tools are locked inside exports/ai-workspace/ (see harness/tools/textEditor.mjs) and
 * cannot reach src/cards/. This endpoint is the only opening, and is strictly limited to the
 * src/cards/user/ directory, allows only .tsx, and one file at a time: creating cards should
 * not grant the ability to modify the entire codebase.
 *
 * The desktop app runs a real vite dev server (see desktop/src-tauri/src/lib.rs), so once files
 * are written to disk, HMR compiles and loads them directly, with no restart or repackaging needed.
 */

export const MAX_SOURCE_BYTES = 64 * 1024;
/** kebab-case, and cannot start with mu- (that is the Magic UI prefix) */
export const ID_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;


/** A non-compliance issue found in review. tier determines the problem category for the caller (usually the model) */
export interface CardFinding {
  /**
   * 2 = mechanisms the pipeline cannot handle yet (canvas / random / frame-by-frame accumulation),
   * waiting for tightening on the export script side;
   * 3 = mouse / scroll / click driven; export has no input and stays at initial state, needs to be
   * converted to parameter-driven;
   * deps = imported uninstalled third-party libraries; keyframes = used undefined animate-* animations;
   * license = ported code lacks source and license declarations, or license prohibits distribution.
   */
  tier: 2 | 3 | 'deps' | 'keyframes' | 'license';
  rule: string;
  detail: string;
}

export interface CardCheck {
  ok: boolean;
  errors: string[];
  /** Tiered findings from the review gate; empty array when there are no issues */
  findings?: CardFinding[];
}

/* ────────────────────────────────────────────────────────────────────
 * Translator: converts third-party component (MagicUI, etc.) source code into cards for
 * src/cards/user/.
 *
 * Split into two halves. The **mechanical half** is here: strip Next.js directives, point aliases
 * like @/lib/utils locally, review against the verified mechanism manifest, and infer controls from
 * props types. The **semantic half** (how to write useWhen, which constants to extract as
 * parameters, how to split parts) is delegated to the model once during import: that part cannot
 * be inferred mechanically from code.
 *
 * Review tiers come from testing: 11 cards (6 built-in + 5 MagicUI) underwent byte-for-byte
 * comparisons of "fresh vs reused vs static skip" on the openBakery/bakeFrames pipeline; Motion's
 * WAAPI and JS paths, CSS animations, React state, rAF, useInView, and useSpring all had 0 diff;
 * canvas particles, Math.random, and rAF loops accumulating frame-by-frame cannot be handled yet
 * (free-running virtual time during screenshot capture advances them an indeterminate number of
 * steps). Mouse / scroll driven components have no input source during export and are another class.
 * ──────────────────────────────────────────────────────────────────── */

/** Importable modules: third-party libraries outside these are not installed; importing them fails compilation */
const ALLOWED_IMPORTS: RegExp[] = [
  /^react$/, /^react\/jsx-runtime$/, /^react-dom$/,
  /^motion\/react$/, /^motion$/,
  /^lottie-web$/, /^@tsparticles\/(engine|slim)$/,   // Two libraries that are installed and verified on the export pipeline
  /^three$/, /^three\/.+$/,         // 3D: installed, and verified byte-for-byte identical on the export pipeline (see tier 2 section below)
  /^\.\.?\//,                       // Relative paths (kernel/types, native/hud, magicui/vendor/*)
];

/** Tailwind v4 built-in animate-* */
const BUILTIN_ANIMATES = new Set(['spin', 'ping', 'pulse', 'bounce', 'none']);
/** MagicUI animations already ported into src/cards/magicui/vendor/magicui-animations.css */
const VENDORED_ANIMATES = new Set([
  'accordion-down', 'accordion-up', 'gradient', 'meteor', 'marquee', 'marquee-vertical',
  'spin-around', 'shiny-text', 'shimmer-slide', 'ripple', 'rippling', 'line', 'orbit',
  'background-position-spin', 'shine', 'pulse', 'pulse-ripple', 'rainbow', 'line-shadow',
  'aurora', 'ping', 'blink-cursor',
]);

/** Licenses that can be distributed with the install package */
const LICENSE_OK = /\b(MIT|Apache[- ]2\.0|BSD[- ][23][- ]Clause|\bBSD\b|ISC|CC0|Unlicense|0BSD)\b/i;
/** Cannot be ported: Commons Clause forbids redistributing components; Hippocratic is non-OSI; GSAP forbids no-code animation tools */
const LICENSE_BAD = /Commons[- ]Clause|Hippocratic|Aceternity|\bGSAP\b|proprietary|All rights reserved|专有/i; // i18n-allow

/* ── Portable catalog: raw source for all MagicUI components + review gate tiers ──
 * Located in server/catalog/magicui/ (not under src, so tsc and vite will not compile those raw files).
 * Models view the catalog via card_authoring_guide and fetch source via get_card_source({cardId:"mu-<name>"}),
 * wrap it into a CardDef, and use the same id with create_card: no new tools needed, no internet required.
 */
const catalogDir = new URL('../catalog/magicui/', import.meta.url);

interface CatalogEntry {
  name: string; id: string; file: string; description: string;
  tier: 1 | 2 | 3 | 'deps'; blockers: string[]; props: string[]; imported: string | null;
}

function loadCatalog(): { license: string; components: CatalogEntry[] } | null {
  try {
    return JSON.parse(fs.readFileSync(new URL('./index.json', catalogDir), 'utf8'));
  } catch {
    return null;
  }
}

/** Catalog source: only accepts mu-<name>, where name must be in index.json to prevent reading other files with the id */
export function readCatalogSource(id: string): { name: string; source: string; entry: CatalogEntry } | null {
  const m = /^mu-([a-z0-9-]+)$/.exec(id);
  const cat = m && loadCatalog();
  const entry = cat && cat.components.find((c) => c.name === m![1]);
  if (!entry) return null;
  try {
    return { name: entry.name, source: fs.readFileSync(new URL(`./${entry.name}.tsx`, catalogDir), 'utf8'), entry };
  } catch {
    return null;
  }
}

/** Render catalog as guide end section. Grouped by tier, one component per line: id, one sentence, porting notes */
export function renderCatalog(): string {
  const cat = loadCatalog();
  if (!cat) return '';
  const groups: Record<string, CatalogEntry[]> = { 1: [], deps: [], 3: [], 2: [] };
  for (const c of cat.components) (groups[String(c.tier)] ||= []).push(c);
  const line = (c: CatalogEntry) =>
    `- \`${c.id}\` —— ${c.description}${c.imported ? `(already in the library: \`${c.imported}\`)` : ''}${c.props.length ? `; upstream props: ${c.props.join(', ')}` : ''}${c.blockers.length ? `; to handle: ${c.blockers.join(', ')}` : ''}`;
  return [
    '## Appendix: movable Magic UI catalog',
    '',
    `Source ${cat.license}, ${cat.components.length} components, source code is local. To use one: read the original source with \`get_card_source({ cardId: "mu-<name>" })\` → wrap it into a CardDef following "Moving third-party components" above, write the source in the file header → create the card with the same id using \`create_card\`. The tier comes from the review gate.`,
    '',
    `### Ready to move now (${groups[1].length})`, ...groups[1].map(line), '',
    `### Imports libraries that are not installed; when moving, bring in the lines used or remove them (${groups.deps.length})`, ...groups.deps.map(line), '',
    `### Interaction / scroll driven; must be changed to parameters driven by t to enter export (${groups[3].length})`, ...groups[3].map(line), '',
    `### Not supported by the pipeline yet (${groups[2].length})`, ...groups[2].map(line), '',
    renderAssets(),
  ].join('\n');
}

/** Lottie and particle asset catalog: ready files, no card creation; directly add_clip existing cards with URL in parameters */
function renderAssets(): string {
  const read = (kind: string) => {
    try { return JSON.parse(fs.readFileSync(new URL(`../catalog/${kind}/index.json`, import.meta.url), 'utf8')); } catch { return null; }
  };
  const out: string[] = [];
  // note is model observation from 6-frame montage, more specific than human description; prefer if present; use is suggested scenario
  const desc = (i: any) => (i.note ? `${i.note}${i.use ? `(${i.use})` : ''}` : i.description);
  const lottie = read('lottie');
  if (lottie) {
    out.push(`## Appendix: Lottie assets (${lottie.items.length}, ${lottie.license})`, '',
      'Usage: `add_clip({ cardId: "lottie", params: { src: "<url>" } })`; set the clip duration to match seconds; to loop, add `loop: "yes"`.', '',
      ...lottie.items.map((i: any) => `- \`${i.url}\` —— ${desc(i)};${i.seconds}s,${i.w}×${i.h}`), '');
  }
  const particles = read('particles');
  if (particles) {
    const featured = particles.items.filter((i: any) => i.featured);
    const rest = particles.items.filter((i: any) => !i.featured);
    out.push(`## Appendix: particle configs (${particles.items.length}, ${particles.license})`, '',
      'Usage: `add_clip({ cardId: "particles", params: { config: "<url>", seed: 1 } })`. All are backgrounds, usually placed on the bottom track covering the whole duration; change seed to change the layout. Each one has been verified by running it on the export pipeline.', '',
      `### Recommended (${featured.length})`, ...featured.map((i: any) => `- \`${i.url}\` —— ${desc(i)}`), '',
      `### Others (${rest.length}, mostly variants of the same look)`,
      rest.map((i: any) => `\`${i.name}\`(${i.note || i.description})`).join(', '), '');
  }
  return out.join('\n');
}

/**
 * Mechanical translation: performs only deterministic replacements. Returns modified source
 * code and a manifest of "what changed", which is returned as-is to the caller: the model
 * needs to know how the file differs from what it submitted.
 */
export function translateCardSource(source: string): { source: string; rewrites: string[] } {
  const rewrites: string[] = [];
  let out = source.replace(/\r\n/g, '\n');

  // Next.js client directive; meaningless in Vite and, if kept, would be treated as an unused string expression
  if (/^\s*["']use client["'];?\s*$/m.test(out)) {
    out = out.replace(/^\s*["']use client["'];?\s*\n?/m, '');
    rewrites.push('Removed the "use client" directive (Next.js only)');
  }
  // cn alias from shadcn / MagicUI ecosystem → local copy (files in src/cards/user/, so go up one level then into magicui)
  if (/from\s+["']@\/lib\/utils["']/.test(out)) {
    out = out.replace(/from\s+["']@\/lib\/utils["']/g, 'from "../magicui/vendor/cn"');
    rewrites.push('@/lib/utils → ../magicui/vendor/cn (local cn)');
  }
  return { source: out, rewrites };
}

/** Whether file header (first 40 lines) has "Source:" declaration, and whether it looks ported from shadcn/MagicUI ecosystem */
function provenance(source: string): { declared: boolean; looksVendored: boolean; header: string } {
  const header = source.split('\n').slice(0, 40).join('\n');
  return {
    declared: /^\s*(?:\/\/+|\/?\*+)\s*(?:来源|source)\s*[:：]/im.test(header) || /@source\b|Source:\s*https?:/i.test(header), // i18n-allow
    // Only matches alias and site/repo names, not path fragments: local ../magicui/vendor/cn also contains "magicui", which is our own
    looksVendored: /@\/lib\/utils|@\/components\/|magicui\.design|magicuidesign|shadcn|aceternity|react-bits/i.test(source),
    header,
  };
}

/**
 * Review gate: tiered based on the tested mechanisms manifest. Here it **only handles newly added
 * categories**; the three legacy rules for Date.now / timers / IntersectionObserver remain in
 * checkCardSource, with unchanged error messages.
 */
/**
 * Strip comments and keep only code. Used for checks like "whether an API is used": mentioning
 * a name in comments does not mean it was used, especially comments that **specifically explain
 * "why not to use it"**. A // inside a string should not be treated as a comment start, so quote
 * state must be tracked rather than relying blindly on regular expressions.
 */
export function stripComments(src: string): string {
  let out = "";
  let i = 0;
  let quote = "";      // Which quote type currently inside ("" = none)
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (quote) {
      if (c === "\\") { out += c + (next ?? ""); i += 2; continue; }
      if (c === quote) quote = "";
      out += c; i++; continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; out += c; i++; continue; }
    if (c === "/" && next === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      // Replace with a newline to avoid merging tokens on either side of the comment
      out += "\n";
      continue;
    }
    out += c; i++;
  }
  return out;
}

export function reviewCardSource(source: string, hints?: { vendored?: boolean; remotionStyle?: boolean }): CardFinding[] {
  const f: CardFinding[] = [];
  const push = (tier: CardFinding['tier'], rule: string, detail: string) => f.push({ tier, rule, detail });

  // ── Tier 2: pipeline cannot handle ──
  // canvas and Math.random used to be in this tier, but are no longer: the export page pins
  // Math.random to a seeded version, disables script execution during screenshot capture
  // (exportClock.ts / server/bakery/bake.mjs shoot), and the static-skip probe can also see canvas.
  // In testing, the tsParticles particle card showed 0 byte-for-byte diff across "fresh vs reused vs skipped".
  //
  // WebGL used to be in this tier too, but is no longer. The original reasoning ("taking the GPU path
  // yields slight inconsistencies between runs") was actually the **opposite**: the export setup's
  // --disable-gpu did not make it take GPU paths at all, but shut it down completely: getContext("webgl")
  // returned null, producing an empty canvas without even throwing an error. Now with
  // --enable-unsafe-swiftshader using SwiftShader software rasterization, testing shows the scene-3d
  // card (three.js) is byte-for-byte identical across 20/20 frames in two passes on the real export
  // pipeline, and the old 15/15 baseline is unaffected.
  //
  // What remains truly unhandled is not WebGL, but **frame loops that accumulate by delta**: the
  // free-running virtual time during screenshot capture advances them an indeterminate number of
  // steps, and scrubbing the playhead backward does not rewind. Therefore, this tier now blocks that pattern.
  /*
   * Matching only the literal `setAnimationLoop(` is not sufficient. In testing four cases:
   *   bare requestAnimationFrame + performance.now() accumulating delta (three)  → allowed
   *   renderer.setAnimationLoop(...)                                             → blocked
   *   requestAnimationFrame + auto-incrementing counter (without even reading clocks) → allowed ← the trickiest one
   *   const fn = "setAnimationLoop"; renderer[fn](...)                           → allowed
   *
   * But we cannot block on sight whenever rAF is seen: rAF itself is **verified to work fine** on this
   * pipeline (Motion's JS animations use it, with 0 byte-for-byte diff), and a blanket ban would shut
   * out a large number of cards that are otherwise fine.
   * What is truly unhandled is the combination of "driving a 3D scene by itself": so it is only blocked
   * when both conditions hold simultaneously.
   */
  /*
   * Match the **name itself**, not invocation form: indirection like `const fn = "setAnimationLoop"; renderer[fn](cb)`
   * cannot be caught by matching only `setAnimationLoop(`.
   *
   * But inspect only code, not comments: the error message for this rule directs authors to
   * "follow the implementation in scene-3d.tsx", yet that card's comments explain precisely
   * why setAnimationLoop **cannot** be used. If comments were matched as well, anyone following
   * that reference would be rejected by this rule, citing the very reference it recommended.
   */
  const code = stripComments(source);
  const usesRaf = /\brequestAnimationFrame\b|\bsetAnimationLoop\b/.test(code);
  const uses3D = /\bfrom\s+["']three(\/[^"']*)?["']|\bnew\s+THREE\.|\bWebGLRenderer\b|getContext\s*\(\s*["']webgl2?["']/.test(code);
  if (/\bsetAnimationLoop\b/.test(code) || (usesRaf && uses3D)) {
    push(2, 'Own frame loop', 'A 3D scene running its own frame loop (setAnimationLoop / requestAnimationFrame) cannot be handled by this pipeline: during export, the freely running virtual time inside the screenshot window makes it advance an uncertain number of steps, so two export passes do not match; dragging the playhead back also does not restore the original state. Write the picture as a pure function of t (e.g. rotation.y = t * rotation speed * 2π) and call render explicitly once when t changes. Follow the approach in src/cards/native/scene-3d.tsx, whose card never registers a single rAF.');
  }
  if (/\bfrom\s+["'](@react-three\/[^"']+|cobe|@react-three-fiber[^"']*)["']/.test(source)) {
    push(2, '3D framework', '@react-three/fiber and cobe both ship their own rAF frame loop (same reason as above), and neither is installed. For 3D, use three directly (installed) and render by t as in src/cards/native/scene-3d.tsx.');
  }

  // ── Tier 3: driven by input, but export has no input ──
  if (/addEventListener\s*\(\s*["'](mousemove|pointermove|mouseenter|mouseleave|wheel|scroll|touchmove)["']/.test(source)
    || /\bon(MouseMove|PointerMove|MouseEnter|MouseLeave|Wheel|TouchMove)\s*=/.test(source)) {
    push(3, 'Mouse/scroll events', 'There is no mouse and no scrolling during export, so such effects only stay in their initial state. Change "where the cursor is" and "how far it is scrolled" into a parameter driven by t, and the effect can enter export.');
  }
  if (/\bwhile(Hover|Tap|Drag|Focus|InView)\s*=/.test(source)) {
    // remotion-style cards cannot use Motion; copy avoids mentioning Motion (another line-numbered rule exists in remotion-style-check.mjs)
    push(3, 'whileHover/whileTap/whileInView', hints?.remotionStyle
      ? 'Same as above: hover / tap / entering the viewport never happen in export. To make it appear, write it as a condition on t; do not hang it on interaction.'
      : 'Same as above: hover / tap / entering the viewport never happen in export. To make it play, use initial + animate; do not hang it on interaction.');
  }
  if (/\buse(Scroll|Velocity)\s*\(|window\.scrollY|scrollTop/.test(source)) {
    push(3, 'Scroll driven', 'Same as above: the export page does not scroll.');
  }

  // ── Dependencies: uninstalled libraries ──
  for (const m of source.matchAll(/^\s*import\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/gm)) {
    const spec = m[1];
    if (!ALLOWED_IMPORTS.some((re) => re.test(spec))) {
      push('deps', `import "${spec}"`, spec.startsWith('@/')
        ? `Alias ${spec} points to a file in the original project, which is not present here. @/lib/utils is automatically rewritten to the local cn; for anything else, either remove it or move the lines used into this file.`
        : hints?.remotionStyle
          ? `${spec} is not installed. A remotion-style card can import the framework "../../kernel/remotionStyle", react, and, by relative path, kernel/types, kernel/frameReady, kernel/soundEffects, render/cards/graphValues, native/hud, native/sound-effects, magicui/vendor/cn.`
          : `${spec} is not installed. Installed are react, motion/react, three, lottie-web, @tsparticles/engine|slim, plus Tailwind classes and, by relative path, kernel/types, native/hud, magicui/vendor/*.`);
    }
  }

  // ── Animation classes: used undefined animate-* ──
  const usedAnimates = new Set<string>();
  for (const m of source.matchAll(/\banimate-([a-z][a-z0-9-]*)/g)) usedAnimates.add(m[1]);
  for (const name of usedAnimates) {
    if (BUILTIN_ANIMATES.has(name) || VENDORED_ANIMATES.has(name)) continue;
    push('keyframes', `animate-${name}`, hints?.remotionStyle
      ? `This animation class is not defined (Tailwind only ships spin/ping/pulse/bounce; the 22 MagicUI groups have already been moved into magicui-animations.css). Remotion-style cards do not use CSS animation: write time-varying styles as functions of t.`
      : `This animation class is not defined (Tailwind only ships spin/ping/pulse/bounce; the 22 MagicUI groups have already been moved into magicui-animations.css). Write its @keyframes and .animate-${name} into that file, or switch to motion/react.`);
  }

  // ── Source and license: ported code must declare source, and license must permit distribution ──
  const p = provenance(source);
  if (p.declared || p.looksVendored || hints?.vendored) {
    if (!p.declared) {
      push('license', 'Source not declared', 'This code looks like it was moved over from the shadcn / MagicUI ecosystem. The file header must state "Source: <URL>" and the license (follow src/cards/magicui/vendor/word-rotate.tsx), otherwise we cannot know whether it may be distributed with the installer.');
    } else if (LICENSE_BAD.test(p.header)) {
      push('license', 'License does not allow distribution', 'The declared license cannot be moved: React Bits\' Commons Clause forbids redistributing the components themselves, Aceternity is a proprietary license, animate.css\'s Hippocratic is not an OSI license, and GSAP forbids use in no-code animation tools. Use a different source.');
    } else if (!LICENSE_OK.test(p.header)) {
      push('license', 'License not on the allowlist', 'The file header does not state a recognizable license. Allowed are MIT / Apache-2.0 / BSD / ISC / CC0; write the name from the original repo\'s LICENSE on the source line.');
    }
  }

  return f;
}

/** Infer controls suggestions from the first *Props interface in source code; returns empty if inference fails */
export function suggestControls(source: string): { key: string; label: string; type: string; hint?: string }[] {
  const sf = ts.createSourceFile('card.tsx', source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TSX);
  const SKIP = new Set(['className', 'children', 'style', 'ref', 'key', 'id']);
  const out: { key: string; label: string; type: string; hint?: string }[] = [];

  const visit = (node: ts.Node): boolean => {
    if (ts.isInterfaceDeclaration(node) && /Props$/.test(node.name.text)) {
      for (const m of node.members) {
        if (!ts.isPropertySignature(m) || !m.name || !ts.isIdentifier(m.name) || !m.type) continue;
        const key = m.name.text;
        if (SKIP.has(key)) continue;
        const t = m.type;
        if (t.kind === ts.SyntaxKind.StringKeyword) out.push({ key, label: key, type: 'text' });
        else if (t.kind === ts.SyntaxKind.NumberKeyword) out.push({ key, label: key, type: 'number' });
        else if (t.kind === ts.SyntaxKind.BooleanKeyword) out.push({ key, label: key, type: 'select', hint: 'options: true / false' });
        else if (ts.isArrayTypeNode(t) && t.elementType.kind === ts.SyntaxKind.StringKeyword) out.push({ key, label: key, type: 'text', hint: tr("Upstream is string[], separated by |, the component does split(\"|\")") });
        else if (ts.isUnionTypeNode(t) && t.types.every((u) => ts.isLiteralTypeNode(u) && ts.isStringLiteral(u.literal))) {
          const opts = t.types.map((u) => ((u as ts.LiteralTypeNode).literal as ts.StringLiteral).text);
          out.push({ key, label: key, type: 'select', hint: 'options: ' + opts.join(' / ') });
        }
      }
      return true;
    }
    return ts.forEachChild(node, visit) ?? false;
  };
  visit(sf);
  return out;
}

/**
 * Static check before writing to disk. This blocks categories of errors that "would cause a white
 * screen in the editor if written"; remaining runtime issues are left to Vite compilation errors
 * and user preview.
 */
export function checkCardSource(
  id: string,
  source: string,
  existingIds: string[],
  /**
   * mode has no default value; hardcoded across three production call sites (A0.1(c)):
   *   - `author`: cards authored on the spot by Agent / user (create_card, user card edit_card).
   *     frameMode is required, and adding new `compositing: 'independent'` is not allowed:
   *     `before` is source code before editing; pass an empty string for newly created cards.
   *   - `install`: deploy bundled cards during installation (installBundledCards). Neither rule is
   *     checked: that source code was reviewed in the repository, and installation is not an act
   *     of creation.
   * vendored: the translator has confirmed this is ported code (rewritten @/lib/utils, etc.),
   * so source declaration is required
   */
  hints: { mode: 'author' | 'install'; before?: string; vendored?: boolean },
): CardCheck {
  const errors: string[] = [];
  const authoring = hints.mode === 'author';

  if (!ID_RE.test(id)) {
    errors.push(`Card id "${id}" is invalid: use lowercase kebab-case (e.g. my-title-card), with only letters, digits and hyphens.`);
  }
  // mu- is the Magic UI namespace. Hand-written cards cannot claim it; cards ported by the
  // translator from magicui.design that declare source in the file header can use it: this keeps
  // the id prefix trustworthy: mu- means "from MagicUI", regardless of who ported it.
  if (id.startsWith('mu-') && !/^\s*(?:\/\/+|\/?\*+)\s*(?:来源|source)\s*[:：][^\n]*magicui/im.test(source.split('\n').slice(0, 40).join('\n'))) { // i18n-allow
    errors.push('The mu- prefix is reserved for Magic UI adapter cards, pick another id. (Cards ported from magicui.design whose file header says "Source: …magicui…" are allowed.)');
  }
  // lottie- / particles- are media wrapper card namespaces (src/cards/assets, from asset catalog build); hand-written cards cannot claim them
  if (/^(lottie|particles)-/.test(id)) {
    errors.push('The lottie- / particles- prefixes are reserved for wrapper cards generated from the asset catalog, pick another id.');
  }
  if (existingIds.includes(id)) {
    errors.push(`A card with id "${id}" already exists. Card ids must be unique, pick another; to change the existing card, edit its file directly.`);
  }
  if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
    errors.push(`The source is over ${MAX_SOURCE_BYTES / 1024}KB, which is too large.`);
  }

  // Must actually export a CardDef; otherwise glob collection silently skips it, resulting in nothing created
  if (!/export\s+const\s+\w+\s*:\s*CardDef/.test(source)) {
    errors.push('The source has no named export of the form `export const xxx: CardDef<Params> = { ... }`; auto-registration relies on it to recognize cards.');
  }
  const idInSource = source.match(/\bid:\s*["'`]([^"'`]+)["'`]/);
  if (!idInSource) {
    errors.push('CardDef has no id field.');
  } else if (idInSource[1] !== id) {
    errors.push(`The id in CardDef is "${idInSource[1]}", which does not match the id passed in, "${id}"; they must be the same.`);
  }
  const required = ['name', 'description', 'defaults', 'controls'];
  // frameMode: authored cards must declare how frames are obtained; not checked when deploying bundled cards during install (A0.1(c))
  if (authoring) required.push('frameMode');
  for (const field of required) {
    if (!new RegExp(`\\b${field}\\s*:`).test(source)) {
      errors.push(`CardDef is missing the ${field} field.`);
    }
  }

  /*
   * Where visuals come from: DOM cards specify `Component`, media effect cards specify `card`
   * (visual) or `audio` (audio); at least one of the three. We cannot only look for `Component`:
   * media effect cards per H1 simply do not write it, and being rigid rejected three sample media
   * effect cards with 400 in create_card.
   */
  if (!/\bComponent\s*:/.test(source) && !/\bcard\s*:/.test(source) && !/\baudio\s*:/.test(source)) {
    errors.push('CardDef has none of Component / card / audio: a DOM card uses Component, a media effect card uses card (visual) or audio (audio); at least one of the three must be present.');
  }

  // Same delta rule as checkSourceEdit: for new cards before = '', so reject on sight
  if (authoring) {
    const n0 = ((hints.before ?? '').match(COMPOSITING_INDEPENDENT) || []).length;
    const n1 = (source.match(COMPOSITING_INDEPENDENT) || []).length;
    if (n1 > n0) {
      errors.push("Do not write compositing: 'independent' in the source: \"draws only itself, can be prerendered alone in the cloud\" is a review conclusion decided by the review sheet src/cards/capabilities.json; writing it here has no effect.");
    }
    if (!hints.vendored) {
      const prevMono = hints.before ? new Set(checkMonolithCard(hints.before)) : new Set<string>();
      for (const err of checkMonolithCard(source)) {
        if (!prevMono.has(err)) errors.push(err);
      }
    }
  }

  /*
   * remotion-style cards (`frameMode: "direct"`) have another set of line-numbered checks
   * (`remotion-style-check.mjs`): only allowed to import the framework, do not read real time, do not
   * use timers or per-frame callbacks, do not use Motion or CSS animations, do not use unseeded
   * random, do not carry state over to the next frame, and only write constants at top level.
   * Checked only when creating or editing cards (`author`); not checked during card installation,
   * and cards already in the library are loaded as usual. Cards declared as motion-style do not go
   * through this suite, and checks remain the same as before.
   */
  const remotion = authoring
    ? remotionStyleErrors(source, { before: hints.before, fileName: `src/cards/user/${ID_RE.test(id) ? id : 'card'}.tsx` })
    : null;
  const remotionStyle = remotion?.remotionStyle === true;

  // These rules are hard constraints: export uses a virtual clock, so cards reading real time will
  // be out of sync during export. Remotion-style cards are checked by the ruleset above (also
  // rejected on sight, with line numbers, and messaging does not reference Motion), so do not report
  // redundantly here
  if (!remotionStyle) {
    if (/\bDate\.now\s*\(/.test(source)) {
      errors.push('Do not use Date.now(): export runs on virtual time, so it will not line up with the frames. Leave animation to motion/react, and to read the time use the t the component receives.');
    }
    if (/\bsetTimeout\s*\(|\bsetInterval\s*\(/.test(source)) {
      errors.push('Do not drive animation with setTimeout / setInterval: during export they are not controlled by the virtual clock. Use animate from motion/react, or read the component parameter t.');
    }
    if (/\bIntersectionObserver\b/.test(source)) {
      errors.push('Do not use IntersectionObserver: a card plays as soon as it mounts, there is no such thing as "scrolling into the viewport".');
    }
  }

  // Syntax check: block malformed files here rather than saving them and crashing HMR
  const out = ts.transpileModule(source, {
    reportDiagnostics: true,
    compilerOptions: { jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  });
  for (const d of out.diagnostics || []) {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
    const pos = d.start !== undefined ? source.slice(0, d.start).split('\n').length : undefined;
    errors.push(`Syntax error${pos ? ` (line ${pos})` : ''}: ${msg}`);
  }

  // Review gate: tiered findings also count as rejection reasons, and write the tier into the
  // message: the model only sees the error string, so it must be able to tell at a glance whether
  // "this is a pipeline limitation", "this must be changed to parameter-driven", or "this is a
  // license issue".
  if (remotion) errors.push(...remotion.errors);
  // For imports and CSS animations rejected with line numbers by remotion-style checks, review gate findings do not report redundantly
  const rejectedRules = new Set((remotion?.violations ?? []).map((v) => v.rule));
  const findings = reviewCardSource(source, { ...hints, remotionStyle }).filter((x) => !(
    (x.tier === 'deps' && (rejectedRules.has('import') || rejectedRules.has('motion')))
    || (x.tier === 'keyframes' && rejectedRules.has('css-animation'))
  ));
  const TIER_LABEL: Record<string, string> = {
    2: '[Tier 2·pipeline not supported yet]', 3: '[Tier 3·interaction-driven]', deps: '[Dependencies]', keyframes: '[Animation class]', license: '[Source/license]',
  };
  for (const x of findings) errors.push(`${TIER_LABEL[String(x.tier)]} ${x.rule}:${x.detail}`);

  return { ok: errors.length === 0, errors, findings };
}

/**
 * Monolith gate ("Structure of the film"): rejects self-authored visual DOM cards that cram a
 * multi-scene / multi-room film schedule or hardcoded camera keyframe rig into a single TSX card
 * instead of decomposing boards onto timeline clips and camera moves onto `cut.cameras`.
 */
export function checkMonolithCard(source: string): string[] {
  if (typeof source !== 'string' || !/\bComponent\s*:/.test(source)) return [];
  const errors: string[] = [];
  const hasParts = /\bparts\s*:\s*\[/.test(source);
  const hasEmptyControls = /\bcontrols\s*:\s*\[\s*\]/.test(source);

  // 1. Embedded camera keyframe / camera rig schedule inside a card
  const namedCamRig = /\b(?:const|let|var)\s+(?:CAM_KEYS|CAMERA_KEYFRAMES|CAMERA_KEYS|CAMERA_PATH|CAM_PATH|CAM_WAYPOINTS|CAMERA_WAYPOINTS|CAMERA_RIG|CAM_TRACK)\b/i.test(source);
  const camKeyframeEntries = source.match(/\{[^{}\n]{0,220}\b(?:t|time|at|start|sec)\s*:\s*\d+(?:\.\d+)?[^{}\n]{0,220}\b(?:camX|camY|camZ|cameraX|cameraY|cameraZ|lookAtX|lookAtY|lookAtZ)\s*:/g) || [];
  if (namedCamRig || camKeyframeEntries.length >= 3) {
    errors.push(
      '[monolith] Do not embed a camera keyframe table or camera rig inside a single card. Place each visual board as its own clip on a 2D or 3D cut (`add_cut({ kind: "3d" })`, `set_position`), and drive continuous camera movement on the cut\'s dedicated camera lane (`add_camera` / `update_camera`).',
    );
  }

  // 2. Embedded multi-scene / multi-shot / multi-room / chapter schedule inside a single card
  const sceneArrayMatch = /\b(?:const|let|var)\s+(?:SCENES|SCENE_LIST|SCENE_SCHEDULE|SCENE_TIMELINE|SHOTS|SHOT_LIST|CHAPTERS|ROOMS|ACTS)\s*(?::[^=]+)?=\s*\[([\s\S]*?)\];/i.exec(source);
  const sceneArrayObjects = sceneArrayMatch ? (sceneArrayMatch[1].match(/\{[^{}]*\}/g) || []).length : 0;

  const timedRanges = [...source.matchAll(/\{[^{}\n]{0,240}\b(?:start|from|t0|enterAt)\s*:\s*(\d+(?:\.\d+)?)[^{}\n]{0,240}\b(?:end|to|t1|exitAt)\s*:\s*(\d+(?:\.\d+)?)[^{}\n]{0,240}\}/g)];
  const maxRangeEnd = timedRanges.reduce((m, r) => Math.max(m, Number(r[2]) || 0), 0);

  const timeBranchThresholds = new Set<number>();
  for (const m of source.matchAll(/\bt\s*(?:<|<=|>|>=)\s*(\d+(?:\.\d+)?)\b/g)) {
    const sec = Number(m[1]);
    if (Number.isFinite(sec) && sec > 0) timeBranchThresholds.add(sec);
  }
  const maxBranchSec = timeBranchThresholds.size ? Math.max(...timeBranchThresholds) : 0;

  const settleMatch = /\bsettleMs\s*:\s*(\d+)\b/.exec(source);
  const settleMs = settleMatch ? Number(settleMatch[1]) : 0;

  const monolithMeta = /\b(?:useWhen|description)\s*:\s*["'`][^"'`]*(?:entire\s+(?:video|film|timeline)|whole\s+(?:video|film|show)|full[- ]length\s+video|all\s+\d+\s+(?:scenes|rooms|shots|chapters))\b/i.test(source);

  if (
    !hasParts && (
      sceneArrayObjects >= 3
      || (timedRanges.length >= 4 && maxRangeEnd >= 10)
      || (timeBranchThresholds.size >= 5 && maxBranchSec >= 15)
      || (settleMs > 15000 && hasEmptyControls)
      || monolithMeta
    )
  ) {
    errors.push(
      '[monolith] Do not pack multiple scenes, rooms, chapters, or a full-film timeline schedule into a single card (`SCENES` / `SHOTS` / multi-stage `t` branches). Author one reusable visual subject per card with editable `controls` (and `parts` when multi-part), place each beat as its own timeline clip (`add_clip`, `set_position` / `frameExpr`), and coordinate camera movement with `add_camera` / `update_camera` on a 2D or 3D cut.',
    );
  }

  return errors;
}

/**
 * Apply a find/replace to source code.
 *
 * Separated into a pure function not for reuse, but for testability: error cases such as match
 * counts, $ tokens, and no-op changes do not throw errors; they just silently alter the file into
 * something else: which is precisely the defect this feature is designed to eliminate.
 */
export function applyCardPatch(
  before: string,
  find: string,
  replace: string,
  replaceAll?: boolean,
): { ok: true; after: string; replaced: number } | { ok: false; error: string } {
  if (!find) return { ok: false, error: 'find cannot be an empty string, it would match every position.' };

  const hits = before.split(find).length - 1;
  if (hits === 0) {
    return {
      ok: false,
      error: 'find did not match anywhere in the source: your version does not match the file. Call get_card_source first to read back the current source, and write find from it (indentation and spaces must match).',
    };
  }
  if (hits > 1 && !replaceAll) {
    return {
      ok: false,
      error: `find matched ${hits} places, so it is unclear which one to change. Make find longer and include the surrounding lines to make it unique; to change them all, pass replaceAll: true.`,
    };
  }

  // Use split/join instead of String.replace: the latter treats $&, $`, $', and $$ in the replacement
  // as "matched content reference" replacement tokens and expands them, whereas the replacement here
  // is verbatim source code written by the model and must be written to disk as-is.
  const after = before.split(find).join(replace);
  if (after === before) {
    return { ok: false, error: 'replace is identical to find, so this edit changed nothing.' };
  }
  return { ok: true, after, replaced: hits };
}

/** Maximum custom cards a .proc can hold. Any more no longer looks like a project; file was likely tampered with */
export const MAX_BUNDLED_CARDS = 200;

export interface CardInstallResult {
  id: string;
  status: 'written' | 'updated' | 'unchanged' | 'rejected';
  error?: string;
  /** Backup of the local previous version when updated (relative to project root) */
  backup?: string;
  /** Actual file written to; differing from base version indicates written to overlay layer, requiring manual HMR trigger */
  written?: string;
  abs?: string;
}

/**
 * Installs custom cards bundled in a .proc back into src/cards/user/ (called when opening a
 * project; see src/editor/io/procCards.ts).
 *
 * Rules:
 *   - **Same review** as create_card (translator + checkCardSource): the .proc may be sent by
 *     someone else, and the source code inside will execute in the editor. Cards failing review
 *     are not installed, leaving any existing local version intact;
 *   - existingIds should only contain IDs of **built-in cards**: matching a built-in card name is a
 *     collision; matching a user card name is an "update";
 *   - Not present locally → written via writeCardFile: with an overlay layer, write to the overlay
 *     layer (no files written to checkout directory; loading entry receives it via userOverlay);
 *     without an overlay layer (development phase), write to base version;
 *   - Present locally and identical → do nothing;
 *   - Present locally but differs → **the copy stored in the project takes precedence**. Opening a
 *     project should display how it was saved; the local previous version is first backed up to
 *     historyDir by content hash (backed up only once per copy), so toggling between two projects
 *     will not pile up backups.
 */
export function installBundledCards(opts: {
  root: string;
  historyDir: string;
  cards: unknown;
  existingIds: string[];
}): CardInstallResult[] {
  const userDir = path.join(opts.root, 'src', 'cards', 'user');
  const list = Array.isArray(opts.cards) ? opts.cards.slice(0, MAX_BUNDLED_CARDS) : [];
  const out: CardInstallResult[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const id = (raw as { id?: unknown })?.id;
    const source = (raw as { source?: unknown })?.source;
    if (typeof id !== 'string' || typeof source !== 'string') {
      out.push({ id: String(id ?? '?'), status: 'rejected', error: 'id and source must both be strings' });
      continue;
    }
    // Check ID against whitelist before touching filesystem: this check guards against path traversal
    if (!ID_RE.test(id)) {
      out.push({ id, status: 'rejected', error: `Card id "${id}" is invalid` });
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);

    const translated = translateCardSource(source);
    const finalSource = translated.source;
    const check = checkCardSource(id, finalSource, opts.existingIds, { vendored: translated.rewrites.length > 0, mode: 'install' });
    if (!check.ok) {
      out.push({ id, status: 'rejected', error: check.errors.join('\n') });
      continue;
    }

    const abs = path.join(userDir, `${id}.tsx`);
    if (path.dirname(path.resolve(abs)) !== path.resolve(userDir)) {
      out.push({ id, status: 'rejected', error: 'Invalid file path' });
      continue;
    }

    if (!effectiveIsFile(opts.root, abs)) {
      const written = writeCardFile(opts.root, abs, finalSource);
      out.push({ id, status: 'written', abs, written });
      continue;
    }

    const before = readEffective(opts.root, abs);
    if (before.replace(/\r\n/g, '\n') === finalSource) {
      out.push({ id, status: 'unchanged' });
      continue;
    }
    const hash = crypto.createHash('sha1').update(before).digest('hex').slice(0, 10);
    fs.mkdirSync(opts.historyDir, { recursive: true });
    const backupAbs = path.join(opts.historyDir, `${id}.${hash}.tsx`);
    if (!fs.existsSync(backupAbs)) fs.writeFileSync(backupAbs, before, 'utf8');
    const written = writeCardFile(opts.root, abs, finalSource);
    out.push({ id, status: 'updated', backup: toRel(opts.root, backupAbs), abs, written });
  }
  return out;
}

export type CreateUserCardResult =
  | { ok: false; code: number; body: Record<string, unknown> }
  | {
    ok: true;
    /** The file in the repository (src/cards/user/<id>.tsx) */
    target: string;
    /** Actual file written to */
    written: string;
    already: boolean;
    translated: ReturnType<typeof translateCardSource>;
    finalSource: string;
    suggestedControls: ReturnType<typeof suggestControls>;
  };

/**
 * Disk-write portion of create_card (called by `/api/cards/create`; ownership stamp, HMR, and sync
 * upload remain in the API). If already exists (the active copy, overlay layer prioritized) without
 * overwrite → 409; fails translator + review → 400; otherwise written via writeCardFile: with an
 * overlay layer, write to overlay layer (nothing written to checkout directory); without an overlay
 * layer (development phase), write to `src/cards/user/`.
 */
export function createUserCard(opts: { root: string; id: unknown; source: unknown; existingIds?: unknown; overwrite?: unknown }): CreateUserCardResult {
  const { root, id, source, existingIds, overwrite } = opts;
  if (typeof id !== 'string' || typeof source !== 'string') {
    return { ok: false, code: 400, body: { ok: false, error: 'id and source must both be strings' } };
  }
  const userDir = path.join(root, 'src', 'cards', 'user');
  const target = path.join(userDir, `${id}.tsx`);
  // ID already passed kebab-case whitelist; confirm once more here that drop target did not escape user dir
  if (path.dirname(path.resolve(target)) !== path.resolve(userDir)) {
    return { ok: false, code: 400, body: { ok: false, error: 'Invalid file path' } };
  }

  // Existence judged by active copy: with overlay layer, user cards not originally local exist only in overlay layer
  const already = effectiveIsFile(root, target);
  if (already && !overwrite) {
    // This message appears right when the model "wants to modify an existing card": the single place
    // across the entire repository that most needs to steer it toward edit_card. Previously this said
    // "pass overwrite: true", which effectively taught it at the decision point to rewrite the whole thing.
    return {
      ok: false,
      code: 409,
      body: {
        ok: false,
        error: `src/cards/user/${id}.tsx already exists. To change it, read the source back with get_card_source and then change that spot with edit_card; pass overwrite: true only if you really want to redo the whole card.`,
      },
    };
  }

  // Run mechanical half of translator first (strip "use client", point @/lib/utils locally), then review.
  // Return whatever translation modified to caller; otherwise model's version won't match what is on disk.
  const translated = translateCardSource(source);
  const finalSource = translated.source;
  const check = checkCardSource(id, finalSource, Array.isArray(existingIds) && !already ? existingIds : [], {
    vendored: translated.rewrites.length > 0,
    mode: 'author',
    before: '',
  });
  if (!check.ok) {
    return {
      ok: false,
      code: 400,
      body: {
        ok: false,
        error: check.errors.join('\n'),
        errors: check.errors,
        findings: check.findings ?? [],
        rewrites: translated.rewrites,
      },
    };
  }

  // Props present upstream but omitted from controls; listed for the model to decide whether to promote to parameters
  const declared = new Set([...finalSource.matchAll(/\bkey:\s*["']([^"']+)["']/g)].map((m) => m[1]));
  const suggestedControls = suggestControls(finalSource).filter((s) => !declared.has(s.key));

  // Written via writeCardFile (overlay layer prioritized). Previously wrote directly to base version:
  // when the overlay layer had an older version of this card (modified by edit_card, installed via sync),
  // the load hook still yielded the overlay copy, hiding overwrite's new content; cards not originally
  // local were also written into the checkout directory.
  const written = writeCardFile(root, target, finalSource);
  return { ok: true, target, written, already, translated, finalSource, suggestedControls };
}

/** Built-in card IDs (`id: "..."` in definition dirs outside user): for collision checks when installing user cards */
export function builtinCardIds(root: string): string[] {
  const ids = new Set<string>();
  for (const dir of CARD_DEF_DIRS) {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) continue;
    for (const f of fs.readdirSync(abs)) {
      if (!f.endsWith('.tsx')) continue;
      let src = '';
      try { src = readEffective(root, path.join(abs, f)); } catch { continue; }
      if (!/\bCardDef\b/.test(src)) continue;
      for (const m of src.matchAll(/\bid:\s*["'`]([a-z][a-z0-9-]*)["'`]/g)) ids.add(m[1]);
    }
  }
  return [...ids];
}

export interface SyncedInstallResult {
  ok: boolean;
  status: 'written' | 'updated' | 'unchanged' | 'rejected';
  error?: string;
  /** The file in the repository */
  abs?: string;
  /** Actual file written to; differing from abs indicates written to overlay layer */
  written?: string;
  /** User card definition file: card ID */
  userCardId?: string;
}

/**
 * Installs a card file synced from content store (C6.6 Section 5; called by `server/card-sync.mjs`).
 * Follows the same path as installing cards when opening a .proc:
 *   - User card definition files (`src/cards/user/<id>.tsx`) are handed to installBundledCards:
 *     same review (translator + checkCardSource), consistently written via writeCardFile: with an
 *     overlay layer, write to overlay layer (including cards not present locally); without an overlay
 *     layer during development, write to repository file, same as edit_card;
 *   - Other files (modified built-in cards, parts, files used by user cards) undergo the edit_card
 *     checks (checkSourceEdit: syntax, no new non-frame-following patterns allowed, CardDef export
 *     and id must not be touched), then written via writeCardFile (overlay layer prioritized,
 *     original cards in repository left untouched).
 * Backups are not handled here: whether to back up is determined by sync rules (whether the local
 * copy is one's own), see card-sync.mjs.
 */
export function installSyncedFile(opts: { root: string; historyDir: string; rel: string; source: string; existingIds?: string[] }): SyncedInstallResult {
  const { root, rel } = opts;
  if (!isEditablePath(rel)) return { ok: false, status: 'rejected', error: `"${rel}" is not a syncable card file` };
  if (typeof opts.source !== 'string') return { ok: false, status: 'rejected', error: 'source must be a string' };
  const after = opts.source.replace(/\r\n/g, '\n');
  const user = /^src\/cards\/user\/([^/]+)\.tsx$/.exec(rel);
  if (user && ID_RE.test(user[1])) {
    const [r] = installBundledCards({
      root,
      historyDir: opts.historyDir,
      cards: [{ id: user[1], source: after }],
      existingIds: opts.existingIds ?? builtinCardIds(root),
    });
    if (!r) return { ok: false, status: 'rejected', error: 'No card install result' };
    return { ok: r.status !== 'rejected', status: r.status, error: r.error, abs: r.abs, written: r.written, userCardId: user[1] };
  }
  const abs = path.join(root, rel);
  if (!path.resolve(abs).startsWith(path.resolve(root) + path.sep)) return { ok: false, status: 'rejected', error: 'Invalid file path' };
  let before: string | null = null;
  try { before = readEffective(root, abs); } catch { before = null; }
  if (before !== null && before.replace(/\r\n/g, '\n') === after) return { ok: true, status: 'unchanged' };
  const check = checkSourceEdit(rel, before ?? '', after);
  if (!check.ok) return { ok: false, status: 'rejected', error: check.errors.join('\n') };
  const written = writeCardFile(root, abs, after);
  return { ok: true, status: before === null ? 'written' : 'updated', abs, written };
}

/**
 * Cards used by project → files to include in card source sync (C6.6 Section 5 "Scope"): in each
 * card's source closure (definition file + referenced card/part files), those considered by
 * `changed(rel)` to be "user cards or modified built-in cards". Unmodified built-in cards exist
 * on both sides and are not synced.
 */
export function cardSyncKeys(root: string, cardIds: unknown, changed: (rel: string) => boolean): string[] {
  if (!Array.isArray(cardIds)) return [];
  const out = new Set<string>();
  for (const id of cardIds.slice(0, 500)) {
    if (typeof id !== 'string' || !ID_RE.test(id)) continue;
    const def = findCardFile(root, id);
    if (!def) continue;
    for (const f of importClosure(root, def)) if (isSyncablePath(f) && changed(f)) out.add(f);
  }
  return [...out].sort();
}

/**
 * Code identity of a card (c66-host-cards; usage in `server/card-code.mjs` header): definition file
 * plus all card/part files it imports along the way (`importClosure`), recording "repo-relative path
 * + content hash of active content (overlay layer prioritized)" per file, then taking the first 32
 * characters of the overall sha256. Content hashing uses the same algorithm as content store
 * (`sourceHash` in `card-sync.mjs`, line endings normalized to LF first): synced cards compute the
 * same identity on both sides.
 *
 * `custom`: user cards (definition or closure contains files under `src/cards/user/`), or closure
 * contains overlay layer files: these cards are not in the global code version, so task requirements
 * and the whole-scene key must include their identities separately. Returns null if definition file
 * cannot be found.
 */
export function cardCodeIdentity(root: string, id: string): { version: string; custom: boolean; files: string[] } | null {
  let def = findCardFile(root, id);
  if (!def && /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(id)) {
    // User card filename may not match ID (manually placed files): find by `id:` in definition
    const userDir = path.join(root, 'src', 'cards', 'user');
    const re = new RegExp(`\\bid:\\s*["'\`]${id}["'\`]`);
    try {
      for (const f of userCardDirEntries(root)) {
        if (!f.endsWith('.tsx')) continue;
        let src = '';
        try { src = readEffective(root, path.join(userDir, f)); } catch { continue; }
        if (re.test(src)) { def = `src/cards/user/${f}`; break; }
      }
    } catch { /* No user card directory */ }
  }
  if (!def) return null;
  const files = importClosure(root, def);
  const sha = crypto.createHash('sha256');
  // Pre-digest text matches online page (`cardCodePreimage`): calculates identical identity on both sides
  sha.update(cardCodePreimage(files, (rel: string) => {
    try { return sourceHash(readEffective(root, path.join(root, rel))); } catch { return null; }
  }));
  let custom = false;
  for (const rel of files) {
    const abs = path.join(root, rel);
    if (rel.startsWith('src/cards/user/')) custom = true;
    else {
      const o = overrideFileFor(root, abs);
      if (o && fs.existsSync(o)) custom = true;
    }
  }
  return { version: sha.digest('hex').slice(0, CARD_CODE_ID_HEX), custom, files };
}

/** Card sync instance for standalone render host (result of `createHostCardSync`) */
export interface HostCardSync {
  status(): Record<string, unknown>;
  idle(): Promise<void>;
  close(): void;
}

/**
 * Card source sync for standalone render host (c66-host-cards; C6.6 design doc Section 5 "Read"
 * half): when the host joins a shared project, it pulls down user cards and modified cards via
 * content store `card-source` and installs them into its own overlay layer; when others modify
 * cards, syncs immediately via `content.watch`.
 *
 * - Reuses the project's `render` connection (the one for the queue node, `endpoint`) without
 *   opening a new one: host enters solely with project credentials in config; no page signs tickets
 *   for it. Does not close this connection when unbinding (it belongs to the queue node).
 * - Read-only (`readOnly`): host does not modify cards and never uploads.
 * - Card installation uses `installSyncedFile` (same path as editor sync and installing cards when
 *   opening .proc): consistently written to overlay layer (`card-overrides/` under
 *   `PROMPTCUT_DATA_DIR`, pointed to `--data` by `render-host.mjs`), including user cards not
 *   originally local; not a single file is written to the checkout directory (user card loading
 *   entry receives overlay layer cards via `src/cards/userOverlay.ts`). Backups and install history
 *   are stored in host's own data directory.
 * - Calls `before()` before installing cards (resets timer for card code identity stabilization
 *   period, see `card-code.mjs`); does not manually send change notifications after install,
 *   leaving it to Vite file watcher in this process (which first invalidates modules, then emits
 *   `emitCardSourceChange`); nodes clear identity caches accordingly and claim on next tick under
 *   new code.
 */
export function createHostCardSync(opts: {
  root: string;
  dataDir: string;
  projectId: string;
  url: string;
  endpoint: { send(m: object): unknown; onMessage(h: (m: any) => void): void; onOpen(h: () => void): void; onClose(h: (info: any) => void): void; onResume?(h: () => void): void; stats?(): any; connected?: boolean };
  before?: () => void;
  /** Precheck before installing a file (host's isolated worker process passes to `checkSyncedSource` in `hosted-render/source-gate.mjs`); skip install if failed */
  precheck?: (rel: string, source: string) => { ok: boolean; errors: string[] };
  log?: (event: string, fields?: object) => void;
}): HostCardSync {
  const { root, dataDir, endpoint } = opts;
  const shared = {
    send: (m: object) => endpoint.send(m),
    onMessage: (h: (m: any) => void) => endpoint.onMessage(h),
    onOpen: (h: () => void) => {
      endpoint.onOpen(h);
      // Connection may already be up when sync attaches: add a "connected" event, otherwise reconciliation must wait for next reconnect
      if (endpoint.connected === true) queueMicrotask(h);
    },
    onClose: (h: (info: any) => void) => endpoint.onClose(h),
    // Forward session endpoint (`createDocEndpoint`) resume and diagnostics: resume only counts; diagnostics show transport detach and resume
    onResume: (h: () => void) => endpoint.onResume?.(h),
    stats: () => endpoint.stats?.() ?? null,
    close: () => { /* Connection belongs to queue node */ },
  };
  const sync = createCardSync({
    stateDir: path.join(dataDir, 'card-sync'),
    readOnly: true,
    connect: () => shared,
    files: {
      read: (rel: string) => {
        try { return readEffective(root, path.join(root, rel)); } catch { return null; }
      },
      changed: () => false,
      backup: (rel: string, content: string) => {
        const dir = path.join(dataDir, 'card-edits');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}__${rel.replace(/\//g, '__')}`);
        fs.writeFileSync(file, content, 'utf8');
        return file;
      },
      install: (rel: string, source: string) => {
        // Host's isolated worker process: precheck synced file before install (only when caller provides `precheck`; desktop app and standard standalone render hosts do not)
        if (opts.precheck) {
          let verdict: { ok: boolean; errors: string[] };
          try { verdict = opts.precheck(rel, source); } catch (error: any) { verdict = { ok: false, errors: [String(error?.message ?? error)] }; }
          if (!verdict.ok) return { ok: false, error: `Sync file preflight failed: ${verdict.errors.slice(0, 5).join(';')}` };
        }
        try { opts.before?.(); } catch { /* Timing errors do not block card installation */ }
        const r = installSyncedFile({ root, historyDir: path.join(dataDir, 'card-history'), rel, source });
        return { ok: r.ok, error: r.error };
      },
    },
    log: opts.log,
  });
  sync.bind({ projectId: opts.projectId, url: opts.url, local: false, protocols: () => [] });
  return {
    status: () => sync.status(),
    idle: () => sync.idle(),
    close: () => sync.close(),
  };
}

/** Manifest module of user cards in overlay layer "not in base version" (relative to repo root); disk copy is empty table, load hook swaps in real manifest when overlay layer exists */
export const USER_OVERLAY_MODULE = 'src/cards/userOverlay.ts';

/**
 * Resolves card/part files present in overlay layer but missing from base version: because base
 * version lacks this file, Vite cannot resolve it on its own; this resolves it to the **corresponding
 * path in the repository** (file does not exist), and load hook yields the overlay layer copy upon
 * loading. Module ID mirrors base file form; HMR, invalidation, and `?raw` follow the existing path
 * for overlay layer files. Handles three forms: root-relative (`/src/cards/user/x.tsx`, used by
 * manifest module), relative imports (`./x`, `../x`, for overlay cards referencing each other), and
 * absolute paths. Returns null and defers to Vite if present in base version (or no overlay layer,
 * or not under card/part directories).
 */
export function resolveOverlayOnly(root: string, source: string, importer?: string): string | null {
  if (!overridesRoot() || typeof source !== 'string') return null;
  const q = source.indexOf('?');
  const bare = q >= 0 ? source.slice(0, q) : source;
  const query = q >= 0 ? source.slice(q) : '';
  let abs: string;
  if (bare.startsWith('/src/')) abs = path.join(root, bare);
  else if (bare.startsWith('./') || bare.startsWith('../')) {
    if (!importer) return null;
    abs = path.resolve(path.dirname(importer.split('?')[0]), bare);
  } else if (path.isAbsolute(bare)) abs = path.resolve(bare);
  else return null;
  const rel = toRel(root, abs);
  if (rel.startsWith('..') || !(rel.startsWith('src/cards/') || rel.startsWith('src/parts/'))) return null;
  const isFile = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  for (const cand of [abs, `${abs}.tsx`, `${abs}.ts`, path.join(abs, 'index.tsx'), path.join(abs, 'index.ts')]) {
    if (isFile(cand)) return null;
    const o = overrideFileFor(root, cand);
    if (o && isFile(o)) return cand.split(path.sep).join('/') + query;
  }
  return null;
}

/**
 * Content of manifest module (`USER_OVERLAY_MODULE`): user card files present in overlay layer but
 * missing from base version, matching the shape of the three globs in `src/cards/user/index.ts`
 * (keyed by `./<path relative to user card directory>`): module and verbatim source of entry cards
 * (single-level .tsx), plus verbatim text of all source files (for identity caching).
 */
export function userOverlayModuleCode(root: string): string {
  const files: string[] = overlayOnlyUserFiles(root);
  const lines: string[] = [];
  const modules: string[] = [];
  const raws: string[] = [];
  const deps: string[] = [];
  files.forEach((rel, i) => {
    const entry = !rel.includes('/') && rel.endsWith('.tsx');
    const dep = /\.(ts|tsx|mjs|css)$/.test(rel);
    if (!entry && !dep) return;
    const key = JSON.stringify(`./${rel}`);
    lines.push(`import r${i} from ${JSON.stringify(`/src/cards/user/${rel}?raw`)};`);
    if (entry) {
      lines.push(`import * as m${i} from ${JSON.stringify(`/src/cards/user/${rel}`)};`);
      modules.push(`${key}: m${i}`);
      raws.push(`${key}: r${i}`);
    }
    deps.push(`${key}: r${i}`);
  });
  return [
    '// Generated by cardOverridesLoader in vite-plugin-cards: user cards that exist in the changes layer but not in the base version',
    ...lines,
    `export const overlayModules = { ${modules.join(', ')} };`,
    `export const overlayRaws = { ${raws.join(', ')} };`,
    `export const overlayDependencyRaws = { ${deps.join(', ')} };`,
    '',
  ].join('\n');
}

