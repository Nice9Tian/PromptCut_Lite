import fs from 'node:fs/promises';
import path from 'node:path';
import { bakeFrames } from '../../bakery/index.mjs';
import { captureSnapshot } from '../../bakery/capture-snapshot.mjs';
import { trackPrefixes } from '../../lib/frame-identity.mjs';
import { atomic } from '../frame-mov.mjs';
import { snapshotTier } from '../snapshot-store.mjs';
import { resolveFrameSize } from '../../../shared/kernel/frameSize.mjs';
import { isolatedCardProject } from '../../../shared/kernel/isolatedCard.mjs';
import { QUEUE_DEFAULTS } from '../../render-queue/index.mjs';


/** Max rechecks for postponed cards in the same revision (contract F.8 item 2), then wait for next revision */
export const CARD_LOCK_RETRY_MAX = 20;


/**
 * C6.4 Segment length used to split segments for push and cross-machine fetch: exactly matches
 * render queue splitting (`render-node/split.mjs`): snapshots are one segment per `SNAPSHOT_SPAN`
 * local frames (starting from 0), and streams are one segment per `STREAM_SEGMENTS` segments
 * (starting from this stream's `firstSegment`). Keys are therefore identical to the result keys
 * and ranges of fine-grained tasks (`manifest-contract.md` section 1).
 */
export const PUSH_SNAPSHOT_SPAN = QUEUE_DEFAULTS.SNAPSHOT_SPAN;

export const PUSH_STREAM_SEGMENTS = QUEUE_DEFAULTS.STREAM_SEGMENTS;

/** Max stream locks to track (`FramePipeline.streamLocks`: single-card streams produced elsewhere and fully pulled to this machine) */
export const STREAM_LOCKS_MAX = 2000;

/** c10a section 9: max frames not yet drawn as small bitmaps to accumulate (keep only newest when no page switch for a while) */
export const SMALL_PENDING_MAX = 480;

/** Push priority (`PUSH_PRIORITY` in `artifact-push.mjs`): 0 normal, 1 low. That module is not imported here; only numbers are used */
export const PUSH_NORMAL = 0, PUSH_LOW = 1;

/** Number of manifest segments to query concurrently during cross-machine fetch */
export const ADOPT_CONCURRENCY = 4;


export const pad = n => String(n).padStart(6, '0');

export const exists = file => fs.access(file).then(() => true, () => false);

// The interactive editor must never wait forever on a renderer that stopped
// answering.  Agent/background renders have their own (longer) budgets; this
// watchdog is only for the human preview lane.
// TODO: 10 seconds may be too aggressive for complex projects or a cold media
// decode. Keep this configurable until we have latency telemetry; raise it
// with PROMPTCUT_USER_RENDER_TIMEOUT_MS when the preview needs more headroom.
export const USER_RENDER_TIMEOUT_MS = Math.max(1000, Number(process.env.PROMPTCUT_USER_RENDER_TIMEOUT_MS) || 10000);

// An open preview repeats its preload request every 2 s until the scene is
// ready (UnifiedPreview). An owner that has not asked for this long has gone
// away: its page was closed or reloaded, and a reloaded default project gets a
// new id. Its background pass must not keep the current project waiting.
export const PRELOAD_STALE_MS = 8000;

/** Close Agent lane Chrome after being idle this long, relaunch on next query (cloud-task.md I1) */
export const AGENT_IDLE_MS = 10 * 60 * 1000;

/**
 * After a dedicated Agent instance finishes an Agent task, stay idle at least this long before
 * taking normal prerenders (`kickAgentIdle`). A single Agent tool call often involves several
 * back-to-back tasks (e.g. scheduling "measure entity boxes" only after a batch of `see_frames`
 * finishes rendering); taking a card batch during the gap (which requires page switching and
 * pushing 4 frames, taking several seconds) would make the immediately following task wait a whole
 * batch for nothing. During this period, the dedicated instance accepts nothing and re-evaluates
 * when time is up.
 */
export const AGENT_GRACE_MS = 1000;

/**
 * When a dedicated instance is running a queue task and yields mid-flight to an Agent, report
 * "still working" at this interval (executor's `heartbeat` → session work count), preventing
 * the queue from reclaiming this item due to stall (`STALL_MS`, 120 s) when several consecutive
 * Agent tasks take a long time (AGENT-maint-3).
 */
export const AGENT_YIELD_BEAT_MS = 20_000;


export const roundBox = b => ({ left: Math.round(b.left), top: Math.round(b.top), width: Math.round(b.width), height: Math.round(b.height) });


/**
 * A media clip's `contentBox` **always equals its `frameCss` box** (D4(b)): not measured in
 * snapshots, but computed from project data. Uses the same formula as `frameBox` in
 * `src/kernel/layout.ts` (anchor at (x,y), top-left = (x,y) minus anchor offset), with width
 * and height resolved via `resolveFrameSize` in `src/kernel/frameSize.mjs`: the single copy
 * shared between stage and server.
 */
export function frameContentBox(frame, stage) {
  const { w, h } = resolveFrameSize(frame, stage);
  const anchor = frame?.anchor ?? [0, 0];
  return roundBox({ left: (frame?.x ?? 0) - (anchor[0] ?? 0) * w, top: (frame?.y ?? 0) - (anchor[1] ?? 0) * h, width: w, height: h });
}


/**
 * The **pure computation** part of the D4(b) response: clips are split into "media clips
 * (computed via frameBox)" and "cards (measured from generated snapshots)", then the measured
 * entity boxes are merged back. `measured` is the return value of
 * `window.__pcSolid.rectsWithBounds`; passing null indicates not yet measured (only requesting
 * the list). Omitting `clipIds` means all clips (cards + media clips).
 *
 * Takes `bounds ?? rect`, rounded to integers: verbatim identical to `measureContentBoxes`
 * on the page side.
 */
export function layoutClips(project, clipIds, measured = null, t = 0) {
  const stage = { width: Number(project?.width) > 0 ? project.width : 1920, height: Number(project?.height) > 0 ? project.height : 1080 };
  const byId = new Map();
  for (const track of project?.tracks || []) for (const clip of track?.clips || []) if (clip?.id && !byId.has(clip.id)) byId.set(clip.id, clip);
  const ids = clipIds?.length ? [...new Set(clipIds.map(String))] : [...byId.keys()];
  const clips = {};
  const cardIds = [];
  for (const id of ids) {
    const clip = byId.get(id);
    if (!clip) { clips[id] = { contentBox: null, contentNote: `clip ${id} not found` }; continue; }
    // Media clip: not measured in snapshots; box is determined by project data
    if (!clip.cardId) { clips[id] = { contentBox: frameContentBox(clip.frame, stage) }; continue; }
    cardIds.push(id);
    if (!measured) { clips[id] = { contentBox: null }; continue; }
    const hit = measured.find(m => m?.clipId === id);
    if (!hit) {
      clips[id] = { contentBox: null, contentNote: `This card is not on screen right now (t=${t}s is outside its ${clip.start}~${clip.end}s range); seek into its time range first, then read` };
      continue;
    }
    clips[id] = { contentBox: roundBox(hit.bounds ?? hit.rect) };
  }
  return { stage, clips, cardIds };
}


/**
 * D3: Solid rectangles attached to each frame in `see_frames` are measured in the `afterFonts` hook
 * of `captureSnapshot` (same hook location as `layoutNow`). Root passes
 * `#pc-frame-snapshot [data-pc-scene]`, calling
 * `window.__pcSolid.rectsWithBounds(root, { pixels: 'all' })`.
 *
 * Returns `Array<{ clipId, box: [x, y, w, h], solid: [x, y, w, h] | null }>`, in stage pixel
 * coordinates, rounded to integers: `box` = wrapper layer outer box, `solid` = solid extent,
 * **`null` = this card currently has no solid pixels**. When `bounds()` cannot measure a solid,
 * it falls back to the wrapper layer outer box (as a fallback for selection outlines), which cannot
 * be distinguished from "solid exactly fills wrapper layer". Therefore, following the same path
 * as `bounds()` (planes count as solid, elements with `isSolid` do not recurse deeper, group
 * stream planes are skipped, and `<img>` in snapshots is computed from `data-pc-painted-box`),
 * it first asks "is there any solid within the stage", returning `null` if not. Returns null
 * (not an empty array) when `__pcSolid` is not mounted on the page; callers use this to indicate
 * "failed to measure".
 */
export const measureEntityRects = page => page.evaluate(() => {
  const root = document.querySelector('#pc-frame-snapshot [data-pc-scene]');
  const api = window.__pcSolid;
  if (!root || typeof api?.rectsWithBounds !== 'function' || typeof api.isSolid !== 'function') return null;
  const origin = root.getBoundingClientRect();
  const r4 = b => [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)];
  const onStage = rc => rc.width > 0 && rc.height > 0 && rc.right > origin.left && rc.left < origin.right && rc.bottom > origin.top && rc.top < origin.bottom;
  // Like paintedBoxAttr + paintedBoxRect in solid.ts: canvas pixel coordinates scaled by <img>'s current outer box
  const paintedRect = el => {
    const n = (el.getAttribute('data-pc-painted-box') || '').split(',').map(Number);
    if (n.length !== 4 || n.some(v => !Number.isFinite(v))) return null;
    const rect = el.getBoundingClientRect();
    const w = Number(el.getAttribute('width')) || el.naturalWidth || rect.width;
    const h = Number(el.getAttribute('height')) || el.naturalHeight || rect.height;
    if (!(w > 0) || !(h > 0) || !(rect.width > 0) || !(rect.height > 0)) return null;
    const sx = rect.width / w, sy = rect.height / h;
    return new DOMRect(rect.left + n[0] * sx, rect.top + n[1] * sy, n[2] * sx, n[3] * sy);
  };
  const painted = el => {
    if (el.hasAttribute('data-pc-group-plane')) return false;
    if (el.hasAttribute('data-pc-proxy-plane') || el.hasAttribute('data-pc-snapshot-plane') || el.hasAttribute('data-pc-stream-plane')) return onStage(el.getBoundingClientRect());
    if (api.isSolid(el, root)) return onStage((el.tagName === 'IMG' && paintedRect(el)) || el.getBoundingClientRect());
    for (const c of el.children) if (painted(c)) return true;
    return false;
  };
  return api.rectsWithBounds(root, { pixels: 'all' }).map(({ clipId, rect, bounds }) => {
    const wrap = root.querySelector(`[data-pc-clip="${CSS.escape(clipId)}"]`);
    const solid = bounds && wrap && [...wrap.children].some(painted) ? r4(bounds) : null;
    return { clipId, box: r4(rect), solid };
  });
});


/** A foreground batch queue, B complete HTML sampling, C cumulative-track rasterization.
 * Each lane owns its Chrome; foreground never waits for a background bake to finish.
 */
/** C4: Playhead when mirror plugin is not connected (`frameService` injects the real one) */
export const NO_PLAYHEAD = () => /** @type {{ t: number, playing: boolean, wanted?: { clipId: string, frame: number }[] } | null} */ (null);


/**
 * Content identity of a card in prerender retry registry (c10a contract section 17): shared tier
 * uses content key (independent of environment or locking party); local tier also includes the
 * whole scene's `entry.key`.
 * Cards without snapshot keys do not produce snapshots; return null.
 */
export function backfillIdentity(entry, control) {
  if (!control?.clipId || !control.snapshotKey) return null;
  const tier = control.tier || snapshotTier(control.capabilities);
  const content = control.contentKey ?? control.snapshotKey;
  return `${control.clipId}\u0000${tier === 'local' ? `${entry?.key ?? ''}/${content}` : content}`;
}


/** Max cards to track for split candidates (M7 D12) */
export const SPLIT_CANDIDATES_MAX = 4096;

export const layoutMethods = {

  /**
   * Isolated single-card project: shares `src/kernel/isolatedCard.mjs` with browser-only nodes of
   * online pages (M7 contract section 4.3), behavior unchanged.
   */
  isolatedCardProject(project, control) {
    return isolatedCardProject(project, control);
  },

  prefixes(entry) {
    const prefixes = trackPrefixes(entry.project, entry.code);
    if (!prefixes.length) prefixes.push({ key: entry.key, trackIds: [] });
    return prefixes;
  },

  async rasterPrefix(entry, bakery, frame, i, prefixes) {
    const prefix = prefixes[i];
    const dir = path.join(this.root, 'tracks', prefix.key);
    const file = path.join(dir, pad(frame) + '.png');
    try { return await fs.readFile(file); } catch {}
    // A lower cumulative track is a single lossless bitmap under the upper HTML.
    const base = i ? await fs.readFile(path.join(this.root, 'tracks', prefixes[i - 1].key, `${pad(frame)}.png`)) : null;
    const html = await bakery.page.evaluate(({ html, ids, base }) => {
      const template = document.createElement('template'); template.innerHTML = html;
      const tracks = [...template.content.querySelectorAll('[data-pc-track]')];
      for (const track of tracks) if (!ids.includes(track.getAttribute('data-pc-track'))) track.remove();
      if (base) {
        const img = document.createElement('img'); img.src = 'data:image/png;base64,' + base;
        img.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
        template.content.firstElementChild.prepend(img);
      }
      return template.innerHTML;
    }, { html: entry.html.get(frame), ids: i ? [prefix.trackId] : prefix.trackIds, base: base?.toString('base64') || null });
    const buf = await captureSnapshot(bakery, html);
    await atomic(path.join(dir, `${pad(frame)}.png`), buf);
    return buf;
  },

  /**
   * D4(b) `/api/cards/layout`: Agent's `get_layout`: entity boxes of the **whole scene** at time t,
   * running in the prerender process (pinned architecture 4: Agent queries go through prerender,
   * while user-interactive queries go through their own offscreen stage).
   *
   * Renders only **once** per request, regardless of how many clipIds were asked: if `entry.html` has
   * this frame, take it directly; otherwise `bakeFrames` this frame and `record` (hits next time).
   * **MOV/PNG hits cannot short-circuit**: entity boxes require the DOM, which pixels cannot answer;
   * therefore only check `entry.html`, not `entry.mov`.
   *
   * Measurement method: inject snapshot HTML into `#pc-frame-snapshot` (the same `captureSnapshot`
   * path as `rasterPrefix`), and call `window.__pcSolid.rectsWithBounds({ pixels: 'none' })` on
   * `#pc-frame-snapshot [data-pc-scene]` after `document.fonts.ready` and before `prepareFrameMedia`:
   * canvas in snapshots is already replaced with `<img>` carrying `data-pc-painted-box`, so pixels do
   * not need to be (and cannot be) read. `screenshot: false` avoids paying for an unneeded 1080p PNG
   * in this pass.
   *
   * Agent lane serialization: Agent batches through `runAgentTask` and `see_frames`, `entityRects`,
   * and DOM queries all queue in the same line (#12).
   */
  async layout(project, options = {}) {
    return this.runAgentTask(lease => this.layoutNow(project, options, lease));
  },

  /**
   * When `lease` is omitted, `acquire` / `release` on its own; when entering via `layout`, borrowed
   * and returned by `runAgentTask`.
   */
  async layoutNow(project, { t = 0, clipIds = null, signal } = {}, lease = null) {
    const lane = 'agent';
    const entry = await this.entry(project);
    const fps = Number(entry.project.fps) > 0 ? entry.project.fps : 30;
    const max = Math.max(0, Math.floor((Number(entry.project.duration) || 0) * fps) - 1);
    const frame = Math.max(0, Math.min(max, Math.round((Number(t) || 0) * fps)));
    const at = frame / fps;
    const { cardIds } = layoutClips(entry.project, clipIds, null, at);
    let baked = false;
    let measured = [];
    // When only querying media clips (or none of the queried clips exist), no browser needs to be
    // opened: their boxes are determined entirely by project data
    if (!cardIds.length) {
      const { stage, clips } = layoutClips(entry.project, clipIds, [], at);
      return { stage, t: at, frame, clips, baked };
    }
    const bakery = await (lease ? lease(entry.project) : this.acquire(lane, entry.project));
    try {
      if (!entry.html?.has?.(frame)) {
        baked = true;
        await bakeFrames(bakery, {
          out: entry.dir, targetFrames: [frame], snapshotOnly: true, writeFrames: false,
          snapshotFrames: new Set([frame]), signal,
          onSnapshot: (n, html, controls) => { if (n === frame) this.record(entry, n, html, controls); },
        });
        await this.save(entry);
      }
      const html = entry.html?.get?.(frame);
      if (typeof html !== 'string' || !html) throw new Error(`Frame ${frame} has no generated snapshot, so the entity box cannot be measured`);
      measured = await captureSnapshot(bakery, html, undefined, {
        screenshot: false,
        afterFonts: page => page.evaluate(ids => {
          const root = document.querySelector('#pc-frame-snapshot [data-pc-scene]');
          if (!root || typeof window.__pcSolid?.rectsWithBounds !== 'function') return [];
          return window.__pcSolid.rectsWithBounds(root, { pixels: 'none', ...(ids ? { clipIds: ids } : null) });
        }, cardIds.length ? cardIds : null),
      }) || [];
    } finally { if (!lease) this.release(lane); }
    const { stage, clips } = layoutClips(entry.project, clipIds, measured, at);
    return { stage, t: at, frame, clips, baked };
  },

  /**
   * D3: Each of the frames rendered by `see_frames` is attached with an entity rectangle
   * (`measureEntityRects`). Returns `Map<frameNumber, rectArray | null>`.
   *
   * Same reasoning as `layoutNow`: pixel hits (MOV / PNG) cannot answer entity boxes, only look at
   * `entry.html`. Frames just rendered by `see_frames` have mostly already been recorded via `record`
   * (the MOV pass records snapshots while pushing), so inject them back directly to measure; missing
   * ones are filled in via a single `bakeFrames` run (only generate snapshots, no PNGs produced).
   * Each frame injects a snapshot only once, with `screenshot: false`, without loading assets.
   * Runs through `runAgentTask` on the same queue in the agent lane (#12).
   */
  async entityRects(project, times, options = {}) {
    return this.runAgentTask(lease => this.entityRectsNow(project, times, options, lease));
  },

  async entityRectsNow(project, times, { signal } = {}, lease = null) {
    const lane = 'agent';
    const entry = await this.entry(project);
    const fps = Number(entry.project.fps) > 0 ? entry.project.fps : 30;
    const max = Math.max(0, Math.floor((Number(entry.project.duration) || 0) * fps) - 1);
    const frames = [...new Set(times.map(t => Math.max(0, Math.min(max, Math.round((Number(t) || 0) * fps)))))].sort((a, b) => a - b);
    const out = new Map();
    if (!frames.length) return out;
    const bakery = await (lease ? lease(entry.project) : this.acquire(lane, entry.project));
    try {
      const missing = frames.filter(frame => !entry.html?.has?.(frame));
      if (missing.length) {
        const wanted = new Set(missing);
        await bakeFrames(bakery, {
          out: entry.dir, targetFrames: missing, snapshotOnly: true, writeFrames: false,
          snapshotFrames: wanted, signal,
          onSnapshot: (n, html, controls) => { if (wanted.has(n) && !entry.html.has(n)) this.record(entry, n, html, controls); },
        });
        await this.save(entry);
      }
      for (const frame of frames) {
        if (signal?.aborted) throw Object.assign(new Error('Frame request cancelled'), { cancelled: true });
        const html = entry.html?.get?.(frame);
        out.set(frame, typeof html === 'string' && html
          ? (await captureSnapshot(bakery, html, undefined, { screenshot: false, afterFonts: measureEntityRects })) ?? null
          : null);
      }
    } finally { if (!lease) this.release(lane); }
    return out;
  },
};
