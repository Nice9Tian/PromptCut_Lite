/**
 * State store and pure segment-mapping logic for the timeline "Prerender view" mode.
 *
 * Kept strictly free of React and `src/online/mode.ts` so Node unit tests can import and verify
 * all interval math, group-stream aggregation, nested-cut mapping, and pipeline stage transitions
 * directly.
 */
import { FLAT_SEP, flatPlanProject } from "../../kernel/cutFlatten.mjs";
import type { Project, TrackClip } from "../../kernel/project";
import type { PipelinePlan } from "../../render/pipelinePlan.mjs";
import {
  applyReadyMessage,
  type ActivePrerenderItem,
  type ActivePrerenderPhase,
  type PrerenderRuntimeStats,
  type ReadyIndex,
  type ReadyMessage,
  type ReadyRange,
} from "../../render/snapshotSource";
import {
  STREAM_SEGMENT_FRAMES,
  isStreamOrigin,
  streamSegmentFirstFrame,
  streamSegmentLastFrame,
  streamSegmentSpan,
} from "../../render/streamSegments.mjs";

export type { ActivePrerenderItem, ActivePrerenderPhase, PrerenderRuntimeStats };

export interface TimeInterval {
  startSec: number;
  endSec: number;
}

export interface ActiveSegmentInterval {
  startSec: number;
  endSec: number;
  segment: number;
  stride: number;
  phase: ActivePrerenderPhase;
}

export interface ClipPrerenderState {
  mode: "heavy" | "live";
  totalSegments: number;
  denseSegments: number;
  readySegments: number;
  denseIntervals: TimeInterval[];
  sparseIntervals: TimeInterval[];
  activeIntervals: ActiveSegmentInterval[];
}

export type PipelineStage =
  | "waiting-probe"
  | "paused"
  | "syncing"
  | "pass1-sparse"
  | "pass2-dense"
  | "all-ready"
  | "all-live";

export interface PreloadViewState {
  enabled: boolean;
  idle: boolean;
  waitForProbe: boolean;
  probeSettled: boolean;
  inFlight: boolean;
  status: string | null;
}

export interface TimelinePrerenderSummary {
  stage: PipelineStage;
  totalSegments: number;
  denseSegments: number;
  readySegments: number;
  percent: number | null;
  activeCount: number;
  hasActive: boolean;
  stats: PrerenderRuntimeStats | null;
}

export interface PrerenderViewSnapshot {
  version: number;
  readyIndex: ReadyIndex;
  plan: PipelinePlan | null;
  activeItems: readonly ActivePrerenderItem[];
  stats: PrerenderRuntimeStats | null;
  preload: PreloadViewState;
}

const EPS = 1e-6;

const DEFAULT_PRELOAD: PreloadViewState = {
  enabled: false,
  idle: true,
  waitForProbe: false,
  probeSettled: true,
  inFlight: false,
  status: null,
};

/* ======================================================================== *
 * Pure range / interval helpers
 * ======================================================================== */

function normalizeRanges(ranges: readonly ReadyRange[] | undefined): Array<[number, number]> {
  if (!Array.isArray(ranges) || !ranges.length) return [];
  const pairs: Array<[number, number]> = [];
  for (const r of ranges) {
    if (!Array.isArray(r) || r.length < 2) continue;
    const lo = Math.floor(Number(r[0]));
    const hi = Math.floor(Number(r[1]));
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) continue;
    pairs.push([lo, hi]);
  }
  if (!pairs.length) return [];
  pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Array<[number, number]> = [pairs[0]];
  for (let i = 1; i < pairs.length; i++) {
    const prev = out[out.length - 1];
    const cur = pairs[i];
    if (cur[0] <= prev[1] + 1) prev[1] = Math.max(prev[1], cur[1]);
    else out.push([cur[0], cur[1]]);
  }
  return out;
}

/** Integer closed-interval set difference: `all \ cut` */
export function subtractSegmentRanges(all: readonly ReadyRange[], cut: readonly ReadyRange[]): ReadyRange[] {
  const src = normalizeRanges(all);
  const rem = normalizeRanges(cut);
  if (!src.length) return [];
  if (!rem.length) return src;
  const out: Array<[number, number]> = [];
  let j = 0;
  for (const [lo0, hi0] of src) {
    let lo = lo0;
    const hi = hi0;
    while (j < rem.length && rem[j][1] < lo) j++;
    let k = j;
    while (k < rem.length && rem[k][0] <= hi) {
      const [rLo, rHi] = rem[k];
      if (rLo > lo) out.push([lo, Math.min(hi, rLo - 1)]);
      lo = Math.max(lo, rHi + 1);
      if (lo > hi) break;
      k++;
    }
    if (lo <= hi) out.push([lo, hi]);
  }
  return out;
}

/** Count integer segments in `[firstSeg, lastSeg]` covered by `ranges` */
export function countSegmentsInSpan(ranges: readonly ReadyRange[] | undefined, firstSeg: number, lastSeg: number): number {
  if (lastSeg < firstSeg) return 0;
  let total = 0;
  for (const [rLo, rHi] of normalizeRanges(ranges)) {
    const lo = Math.max(firstSeg, rLo);
    const hi = Math.min(lastSeg, rHi);
    if (hi >= lo) total += hi - lo + 1;
  }
  return total;
}

/** Merge overlapping or touching time intervals (seconds) */
export function mergeTimeIntervals(intervals: readonly TimeInterval[]): TimeInterval[] {
  if (!intervals.length) return [];
  const sorted = intervals
    .filter((it) => Number.isFinite(it.startSec) && Number.isFinite(it.endSec) && it.endSec > it.startSec + EPS)
    .map((it) => ({ startSec: it.startSec, endSec: it.endSec }))
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  if (!sorted.length) return [];
  const out: TimeInterval[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = out[out.length - 1];
    const cur = sorted[i];
    if (cur.startSec <= prev.endSec + EPS) prev.endSec = Math.max(prev.endSec, cur.endSec);
    else out.push(cur);
  }
  return out;
}

/** Continuous time interval set difference: `all \ cut` */
export function subtractTimeIntervals(all: readonly TimeInterval[], cut: readonly TimeInterval[]): TimeInterval[] {
  const src = mergeTimeIntervals(all);
  const rem = mergeTimeIntervals(cut);
  if (!src.length) return [];
  if (!rem.length) return src;
  const out: TimeInterval[] = [];
  let j = 0;
  for (const seg of src) {
    let lo = seg.startSec;
    const hi = seg.endSec;
    while (j < rem.length && rem[j].endSec <= lo + EPS) j++;
    let k = j;
    while (k < rem.length && rem[k].startSec < hi - EPS) {
      const r = rem[k];
      if (r.startSec > lo + EPS) out.push({ startSec: lo, endSec: Math.min(hi, r.startSec) });
      lo = Math.max(lo, r.endSec);
      if (lo >= hi - EPS) break;
      k++;
    }
    if (hi > lo + EPS) out.push({ startSec: lo, endSec: hi });
  }
  return out;
}

function segmentRangesToClipIntervals(
  ranges: readonly ReadyRange[],
  originFrame: number,
  fps: number,
  clipStart: number,
  clipEnd: number,
): TimeInterval[] {
  const raw: TimeInterval[] = [];
  for (const [rLo, rHi] of normalizeRanges(ranges)) {
    const segFirstFrame = streamSegmentFirstFrame(rLo, originFrame);
    const segLastFrame = streamSegmentLastFrame(rHi, originFrame);
    const s = Math.max(clipStart, segFirstFrame / fps);
    const e = Math.min(clipEnd, (segLastFrame + 1) / fps);
    if (e > s + EPS) raw.push({ startSec: s, endSec: e });
  }
  return mergeTimeIntervals(raw);
}

/* ======================================================================== *
 * Stream layer & active task lookup
 * ======================================================================== */

type StreamLayerEntry = {
  clipId: string;
  key: string;
  ranges: ReadyRange[];
  denseRanges?: ReadyRange[];
  lastSegment?: number;
  groupClipIds?: string[];
  originFrame: number;
};

function findStreamLayerForClip(readyIndex: ReadyIndex | null | undefined, clipId: string): StreamLayerEntry | null {
  if (!readyIndex) return null;
  const direct = readyIndex.get(clipId)?.get("stream");
  if (direct && isStreamOrigin(direct.originFrame)) {
    return {
      clipId,
      key: direct.key,
      ranges: direct.ranges,
      denseRanges: direct.denseRanges,
      lastSegment: direct.lastSegment,
      groupClipIds: direct.groupClipIds,
      originFrame: direct.originFrame as number,
    };
  }
  for (const [topClipId, byKind] of readyIndex) {
    const layer = byKind.get("stream");
    if (!layer || !isStreamOrigin(layer.originFrame)) continue;
    if (layer.groupClipIds?.includes(clipId)) {
      return {
        clipId: topClipId,
        key: layer.key,
        ranges: layer.ranges,
        denseRanges: layer.denseRanges,
        lastSegment: layer.lastSegment,
        groupClipIds: layer.groupClipIds,
        originFrame: layer.originFrame as number,
      };
    }
  }
  return null;
}

function matchingActiveItems(activeItems: readonly ActivePrerenderItem[] | null | undefined, clipId: string): ActivePrerenderItem[] {
  if (!activeItems?.length) return [];
  const out: ActivePrerenderItem[] = [];
  for (const item of activeItems) {
    if (item.clipId === clipId || item.aliases?.includes(clipId) || item.groupClipIds?.includes(clipId)) {
      out.push(item);
    }
  }
  return out;
}

function clipFrameSpan(clip: Pick<TrackClip, "start" | "end">, fps: number): { firstFrame: number; lastFrame: number } {
  const firstFrame = Math.max(0, Math.round(clip.start * fps));
  const lastFrame = Math.max(firstFrame, Math.ceil(clip.end * fps) - 1);
  return { firstFrame, lastFrame };
}

function computeSingleClipPrerender(
  clip: Pick<TrackClip, "id" | "start" | "end">,
  fps: number,
  plan: PipelinePlan | null | undefined,
  readyIndex: ReadyIndex | null | undefined,
  activeItems: readonly ActivePrerenderItem[] | null | undefined,
): ClipPrerenderState & { streamKey: string | null } {
  const streamLayer = findStreamLayerForClip(readyIndex, clip.id);
  const matchedActive = matchingActiveItems(activeItems, clip.id);
  const isHeavy = Boolean(plan?.prerenderSet?.has(clip.id) || streamLayer || matchedActive.length > 0);
  if (!isHeavy) {
    return {
      mode: "live",
      totalSegments: 0,
      denseSegments: 0,
      readySegments: 0,
      denseIntervals: [],
      sparseIntervals: [],
      activeIntervals: [],
      streamKey: null,
    };
  }

  const { firstFrame, lastFrame } = clipFrameSpan(clip, fps);
  let totalSegments = 0;
  let denseSegments = 0;
  let readySegments = 0;
  let denseIntervals: TimeInterval[] = [];
  let sparseIntervals: TimeInterval[] = [];

  if (streamLayer) {
    const originFrame = streamLayer.originFrame;
    const isGroup = Boolean(streamLayer.groupClipIds && streamLayer.groupClipIds.length > 1);
    let segFirst: number;
    let segLast: number;
    if (isGroup) {
      segFirst = Math.max(0, Math.floor((firstFrame - originFrame) / STREAM_SEGMENT_FRAMES));
      segLast = Math.max(segFirst, Math.floor((lastFrame - originFrame) / STREAM_SEGMENT_FRAMES));
      if (Number.isInteger(streamLayer.lastSegment) && (streamLayer.lastSegment as number) >= segFirst) {
        segLast = Math.min(segLast, streamLayer.lastSegment as number);
      }
    } else {
      segFirst = 0;
      segLast = Number.isInteger(streamLayer.lastSegment) && (streamLayer.lastSegment as number) >= 0
        ? (streamLayer.lastSegment as number)
        : streamSegmentSpan(firstFrame, lastFrame).lastSegment;
    }
    totalSegments = Math.max(1, segLast - segFirst + 1);
    const allRanges = streamLayer.ranges ?? [];
    const denseRanges = streamLayer.denseRanges !== undefined ? streamLayer.denseRanges : allRanges;
    const sparseOnlyRanges = subtractSegmentRanges(allRanges, denseRanges);
    readySegments = countSegmentsInSpan(allRanges, segFirst, segLast);
    denseSegments = countSegmentsInSpan(denseRanges, segFirst, segLast);
    denseIntervals = segmentRangesToClipIntervals(denseRanges, originFrame, fps, clip.start, clip.end);
    sparseIntervals = segmentRangesToClipIntervals(sparseOnlyRanges, originFrame, fps, clip.start, clip.end);
  } else {
    const span = streamSegmentSpan(firstFrame, lastFrame);
    totalSegments = Math.max(1, span.lastSegment - span.firstSegment + 1);
  }

  const activeIntervals: ActiveSegmentInterval[] = [];
  for (const item of matchedActive) {
    if (!isStreamOrigin(item.originFrame)) continue;
    const segFirstFrame = streamSegmentFirstFrame(item.segment, item.originFrame);
    const segLastFrame = streamSegmentLastFrame(
      item.segment,
      item.originFrame,
      Number.isInteger(item.lastFrame) ? (item.lastFrame as number) : Infinity,
    );
    const s = Math.max(clip.start, segFirstFrame / fps);
    const e = Math.min(clip.end, (segLastFrame + 1) / fps);
    if (e > s + EPS) {
      activeIntervals.push({ startSec: s, endSec: e, segment: item.segment, stride: item.stride, phase: item.phase });
    }
  }

  return {
    mode: "heavy",
    totalSegments,
    denseSegments,
    readySegments,
    denseIntervals,
    sparseIntervals,
    activeIntervals,
    streamKey: streamLayer?.key ?? null,
  };
}

/**
 * Compute the prerender visualization state for a single timeline clip (top-level card, media,
 * or nested cut segment `clip.cutId`).
 */
export function computeClipPrerenderState(
  project: Project,
  clip: TrackClip,
  plan: PipelinePlan | null | undefined,
  readyIndex: ReadyIndex | null | undefined,
  activeItems: readonly ActivePrerenderItem[] | null | undefined,
): ClipPrerenderState {
  const fps = Math.max(1, Number(project.fps) || 30);
  if (clip.cutId) {
    const flat = flatPlanProject(project);
    const prefix = `${clip.id}${FLAT_SEP}`;
    const children: TrackClip[] = [];
    for (const track of flat.tracks ?? []) {
      if (track.hidden) continue;
      for (const c of track.clips ?? []) {
        if (typeof c.id === "string" && c.id.startsWith(prefix)) children.push(c);
      }
    }
    const heavyResults = children
      .map((child) => computeSingleClipPrerender(child, fps, plan, readyIndex, activeItems))
      .filter((r) => r.mode === "heavy");
    if (!heavyResults.length) {
      return {
        mode: "live",
        totalSegments: 0,
        denseSegments: 0,
        readySegments: 0,
        denseIntervals: [],
        sparseIntervals: [],
        activeIntervals: [],
      };
    }

    const rawDense: TimeInterval[] = [];
    const rawSparse: TimeInterval[] = [];
    const activeByKey = new Map<string, ActiveSegmentInterval>();
    let totalSegments = 0;
    let denseSegments = 0;
    let readySegments = 0;
    const countedStreams = new Set<string>();

    for (const r of heavyResults) {
      for (const it of r.denseIntervals) {
        const s = Math.max(clip.start, it.startSec);
        const e = Math.min(clip.end, it.endSec);
        if (e > s + EPS) rawDense.push({ startSec: s, endSec: e });
      }
      for (const it of r.sparseIntervals) {
        const s = Math.max(clip.start, it.startSec);
        const e = Math.min(clip.end, it.endSec);
        if (e > s + EPS) rawSparse.push({ startSec: s, endSec: e });
      }
      for (const it of r.activeIntervals) {
        const s = Math.max(clip.start, it.startSec);
        const e = Math.min(clip.end, it.endSec);
        if (e > s + EPS) {
          const k = `${it.segment}:${it.phase}:${Math.round(s * 1000)}:${Math.round(e * 1000)}`;
          if (!activeByKey.has(k)) activeByKey.set(k, { ...it, startSec: s, endSec: e });
        }
      }
      if (r.streamKey && countedStreams.has(r.streamKey)) continue;
      if (r.streamKey) countedStreams.add(r.streamKey);
      totalSegments += r.totalSegments;
      denseSegments += r.denseSegments;
      readySegments += r.readySegments;
    }

    const denseIntervals = mergeTimeIntervals(rawDense);
    const sparseIntervals = subtractTimeIntervals(rawSparse, denseIntervals);
    const activeIntervals = [...activeByKey.values()].sort((a, b) => a.startSec - b.startSec || a.segment - b.segment);
    return {
      mode: "heavy",
      totalSegments,
      denseSegments,
      readySegments,
      denseIntervals,
      sparseIntervals,
      activeIntervals,
    };
  }

  const single = computeSingleClipPrerender(clip, fps, plan, readyIndex, activeItems);
  return {
    mode: single.mode,
    totalSegments: single.totalSegments,
    denseSegments: single.denseSegments,
    readySegments: single.readySegments,
    denseIntervals: single.denseIntervals,
    sparseIntervals: single.sparseIntervals,
    activeIntervals: single.activeIntervals,
  };
}

/* ======================================================================== *
 * Project-wide pipeline summary & stage resolution
 * ======================================================================== */

export function resolvePipelineStage(input: {
  totalSegments: number;
  denseSegments: number;
  readySegments: number;
  readyStreamLayers: number;
  activeItems: readonly ActivePrerenderItem[];
  preload: PreloadViewState;
}): PipelineStage {
  const { totalSegments, denseSegments, readySegments, readyStreamLayers, activeItems, preload } = input;
  if (totalSegments === 0 && activeItems.length === 0) {
    if (preload.waitForProbe && !preload.probeSettled) return "waiting-probe";
    return "all-live";
  }
  if (totalSegments > 0 && denseSegments >= totalSegments && activeItems.length === 0) {
    return "all-ready";
  }
  if (preload.waitForProbe && !preload.probeSettled) {
    return "waiting-probe";
  }
  if (preload.enabled && !preload.idle) {
    return "paused";
  }
  if (activeItems.some((item) => item.stride > 1)) {
    return "pass1-sparse";
  }
  if (activeItems.some((item) => !(item.stride > 1))) {
    return "pass2-dense";
  }
  if (readyStreamLayers === 0 && readySegments === 0 && (preload.inFlight || preload.status !== "ready")) {
    return "syncing";
  }
  if (readySegments < totalSegments) {
    return "pass1-sparse";
  }
  return "pass2-dense";
}

export function computeTimelinePrerenderSummary(
  project: Project,
  plan: PipelinePlan | null | undefined,
  readyIndex: ReadyIndex | null | undefined,
  activeItems: readonly ActivePrerenderItem[] | null | undefined,
  preload: PreloadViewState,
  stats: PrerenderRuntimeStats | null,
): TimelinePrerenderSummary {
  const fps = Math.max(1, Number(project.fps) || 30);
  const flat = flatPlanProject(project);
  const active = activeItems ?? [];

  let totalSegments = 0;
  let denseSegments = 0;
  let readySegments = 0;
  let readyStreamLayers = 0;
  const countedStreams = new Set<string>();

  for (const track of flat.tracks ?? []) {
    if (track.hidden) continue;
    for (const clip of track.clips ?? []) {
      const layer = findStreamLayerForClip(readyIndex, clip.id);
      const matchedActive = matchingActiveItems(active, clip.id);
      const isHeavy = Boolean(plan?.prerenderSet?.has(clip.id) || layer || matchedActive.length > 0);
      if (!isHeavy) continue;

      if (layer) {
        if (countedStreams.has(layer.key)) continue;
        countedStreams.add(layer.key);
        readyStreamLayers++;
        let lastSeg: number;
        if (Number.isInteger(layer.lastSegment) && (layer.lastSegment as number) >= 0) {
          lastSeg = layer.lastSegment as number;
        } else {
          // Fallback if server did not send lastSegment: compute span from member clips
          const memberIds = new Set(layer.groupClipIds?.length ? layer.groupClipIds : [clip.id]);
          let maxLastFrame = clipFrameSpan(clip, fps).lastFrame;
          for (const tr of flat.tracks ?? []) {
            if (tr.hidden) continue;
            for (const c of tr.clips ?? []) {
              if (memberIds.has(c.id)) maxLastFrame = Math.max(maxLastFrame, clipFrameSpan(c, fps).lastFrame);
            }
          }
          lastSeg = Math.max(0, Math.floor((maxLastFrame - layer.originFrame) / STREAM_SEGMENT_FRAMES));
        }
        const total = lastSeg + 1;
        const allRanges = layer.ranges ?? [];
        const denseRanges = layer.denseRanges !== undefined ? layer.denseRanges : allRanges;
        totalSegments += total;
        readySegments += countSegmentsInSpan(allRanges, 0, lastSeg);
        denseSegments += countSegmentsInSpan(denseRanges, 0, lastSeg);
      } else {
        const { firstFrame, lastFrame } = clipFrameSpan(clip, fps);
        const span = streamSegmentSpan(firstFrame, lastFrame);
        totalSegments += span.lastSegment - span.firstSegment + 1;
      }
    }
  }

  const percent = totalSegments > 0
    ? (denseSegments >= totalSegments ? 100 : Math.min(99, Math.round((denseSegments / totalSegments) * 100)))
    : null;

  const stage = resolvePipelineStage({
    totalSegments,
    denseSegments,
    readySegments,
    readyStreamLayers,
    activeItems: active,
    preload,
  });

  return {
    stage,
    totalSegments,
    denseSegments,
    readySegments,
    percent,
    activeCount: active.length,
    hasActive: active.length > 0,
    stats,
  };
}

/* ======================================================================== *
 * External store synced from snapshotFeed, planDispatch, and preload hook
 * ======================================================================== */

let version = 0;
let readyIndexState: ReadyIndex = new Map();
let planState: PipelinePlan | null = null;
let activeItemsState: readonly ActivePrerenderItem[] = [];
let statsState: PrerenderRuntimeStats | null = null;
let preloadState: PreloadViewState = { ...DEFAULT_PRELOAD };

let snapshot: PrerenderViewSnapshot = {
  version,
  readyIndex: readyIndexState,
  plan: planState,
  activeItems: activeItemsState,
  stats: statsState,
  preload: preloadState,
};

const listeners = new Set<() => void>();

function emitSnapshot(): void {
  version++;
  snapshot = {
    version,
    readyIndex: readyIndexState,
    plan: planState,
    activeItems: activeItemsState,
    stats: statsState,
    preload: preloadState,
  };
  for (const cb of [...listeners]) {
    try { cb(); } catch { /* Listener errors must not affect other subscribers */ }
  }
}

export function applyPrerenderReadyMessage(message: ReadyMessage | null, nextReadyIndex?: ReadyIndex): void {
  if (nextReadyIndex) {
    readyIndexState = nextReadyIndex;
  } else if (message === null) {
    readyIndexState = new Map();
  } else {
    applyReadyMessage(readyIndexState, message);
  }

  if (message === null) {
    activeItemsState = [];
    statsState = null;
    emitSnapshot();
    return;
  }
  if (message.type === "reset") {
    activeItemsState = [];
    emitSnapshot();
    return;
  }
  if (message.type === "active") {
    activeItemsState = Array.isArray(message.items) ? message.items : [];
    if (message.stats !== undefined) statsState = message.stats ?? null;
    emitSnapshot();
    return;
  }
  emitSnapshot();
}

export function setPrerenderPlan(nextPlan: PipelinePlan | null): void {
  planState = nextPlan;
  emitSnapshot();
}

export function setPreloadState(patch: Partial<PreloadViewState>): void {
  const next: PreloadViewState = { ...preloadState, ...patch };
  if (
    next.enabled === preloadState.enabled &&
    next.idle === preloadState.idle &&
    next.waitForProbe === preloadState.waitForProbe &&
    next.probeSettled === preloadState.probeSettled &&
    next.inFlight === preloadState.inFlight &&
    next.status === preloadState.status
  ) {
    return;
  }
  preloadState = next;
  emitSnapshot();
}

export function subscribePrerenderView(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getPrerenderSnapshot(): PrerenderViewSnapshot {
  return snapshot;
}

export function resetPrerenderViewStore(): void {
  readyIndexState = new Map();
  planState = null;
  activeItemsState = [];
  statsState = null;
  preloadState = { ...DEFAULT_PRELOAD };
  emitSnapshot();
}
