/**
 * Pure type contracts for `window.__pc*` hooks declared in `src/kernel/clock.ts` and
 * implemented in `src/render/{createSnapshot,solid,stageRpc}.ts`.
 *
 * Lives in `src/kernel/` (importing only `shared/` and `src/kernel/`) so `src/kernel/clock.ts`
 * has zero reverse edges into `src/render/`. Render modules re-export these types and
 * verify exact signature compatibility via `satisfies` / type annotations.
 */
import type { Project } from "./project";
import type { ProjectPatch } from "../../shared/render/changedClips.mjs";
import type { CardCostRecord } from "../../shared/render/cardCostKey.mjs";

/* ------------------------------------------------------------------ Snapshot types */

export interface ControlSnapshot {
  /** data-pc-clip */
  id: string;
  /** data-pc-local-frame */
  frame: number;
  /** Wrapper layer innerHTML, ids as is */
  html: string;
}

export interface SnapshotTiming {
  /** Clone DOM + style inlining */
  inlineMs: number;
  /** Canvas rasterization (0 for cards without canvas) */
  rasterMs: number;
  /** Media layer placeholders + serialization + id renaming + slicing subtrees per control */
  serializeMs: number;
}

export interface SceneSnapshot {
  html: string;
  /** Number of canvases whose pixels could not be read and can only be left blank */
  lossy: number;
  controls: ControlSnapshot[];
  timing: SnapshotTiming;
}

/* ------------------------------------------------------------------ Solid geometry types */

export interface CanvasPixels {
  l: number;
  t: number;
  r: number;
  b: number;
  step: number;
  w: number;
  h: number;
}

export interface StageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface StageHit extends StageRect {
  clipId: string;
}

export interface PaintedBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type SceneRoot = Element;

export interface BoundsOptions {
  scanCanvas?: boolean;
  cache?: Map<HTMLCanvasElement, CanvasPixels | null>;
}

export interface RectWithBounds {
  clipId: string;
  /** Wrapper layer bounding box */
  rect: StageRect;
  /** Entity bounds; null when unmeasurable */
  bounds: StageRect | null;
}

export interface RectsWithBoundsOptions {
  pixels: "none" | "selected" | "all";
  clipIds?: string[];
}

export interface SolidApi {
  isSolid(el: Element, root: SceneRoot): boolean;
  bounds(root: SceneRoot, clipId: string, opts?: BoundsOptions): StageRect | null;
  rects(root: SceneRoot): { clipId: string; left: number; top: number; width: number; height: number }[];
  hitTest(root: SceneRoot, x: number, y: number): StageHit | null;
  stageOrigin(root: SceneRoot): DOMRect | null;
  canvasBox(el: HTMLCanvasElement): DOMRect | null;
  canvasPaintedBox(el: HTMLCanvasElement, px?: CanvasPixels | null): PaintedBox | null;
  rectsWithBounds(root: SceneRoot, opts?: RectsWithBoundsOptions): RectWithBounds[];
}

/* ------------------------------------------------------------------ Stream / settle / stage RPC types */

export interface StreamRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface StreamManifest {
  streamKey: string;
  kind: "card" | "group" | "below";
  plane: "local" | "stage";
  clipIds: string[];
  fps: number;
  segmentFrames: number;
  originFrame?: number | null;
  bound: StreamRect;
  tight: StreamRect | null;
  offset?: { x: number; y: number } | null;
  inits: Record<string, { codec: string; width: number; height: number; rect: StreamRect; hash?: string }>;
  segments: Record<string, { init: string; file: string; stride: number; samples: number; box?: StreamRect | null }>;
}

export interface StreamPlaneRequest {
  clipIds: string[];
  plane?: "stage";
  key?: string;
  ranges?: Array<[number, number]>;
  originFrame?: number;
  first?: true;
  over?: true;
  manifest?: StreamManifest;
  blocks?: Record<string, ArrayBuffer>;
}

export interface SettleResult {
  ok: boolean;
  reason?: "superseded" | "role" | "no-project" | "rpc";
  sec: number;
  timeoutMs: number | null;
  ms: number;
  drawn: { clipId: string; ms: number }[];
  timedOut: string[];
  skipped: string[];
}

export type StageRole = "front" | "back";
export type BackJob = "probe" | "catchup" | "bake";

export interface SnapshotCost {
  inlineMs: number;
  rasterMs: number;
  serializeMs: number;
}

export type ProbeMode = "time" | "snapshot" | "booleans";

export interface ProbeBooleans {
  vtOk: boolean;
  seekOk: boolean;
  seekMs: number | null;
}

export interface RenderResult {
  remounted: boolean;
  caughtUpAtSec: number;
  elapsedMs: number;
  stepMs: number;
  frames?: number;
  truncated?: boolean;
  snapshot?: SnapshotCost;
  steps?: number[];
  snapshotSteps?: SnapshotCost[];
  booleans?: ProbeBooleans;
}

export interface RenderAborted {
  aborted: true;
  reason: "superseded" | "project" | "timeout" | "role" | "detached";
  elapsedMs?: number;
  stepMs?: number;
  frames?: number;
  truncated?: boolean;
  snapshot?: SnapshotCost;
  steps?: number[];
  snapshotSteps?: SnapshotCost[];
}

export type RenderReply = RenderResult | RenderAborted;

export interface SetTimeOptions {
  snapshots?: Record<string, string | null>;
  awaiting?: string[];
  settle?: true;
  probe?: true;
}

export interface SetTimeResult {
  elapsedMs?: number;
  stepMs?: number;
  snapshot?: SnapshotCost;
  glGpuMs?: Record<string, number>;
  path: "continuous" | "set";
}

export interface SetTimeAborted {
  aborted: true;
  reason: "role";
}

export type SetTimeReply = SetTimeResult | SetTimeAborted;

export interface RenderOptions {
  jump?: boolean;
  maxCatchUp?: number;
  probe?: true | ProbeMode;
  maxFrames?: number;
}

export interface SetProjectOptions {
  reset?: boolean;
}

export interface SetRoleOptions {
  job?: BackJob;
}

export interface BakePixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface BakeFrameRequest {
  session: string;
  clipId: string;
  localFrame: number;
  mode?: "batch4" | "seq";
  small?: boolean;
  pixels?: { rect: BakePixelRect };
  html?: boolean;
  frameBase?: number;
}

export type BakeFrameReply =
  | {
      ok: true;
      localFrame: number;
      hash: string;
      bytes: number;
      small: { hash: string; bytes: number } | null;
      ms: number;
      pausedMs: number;
      remounted: boolean;
      smallMs: number;
      readyMs: number;
      pixelsMs?: number;
    }
  | {
      ok: false;
      reason:
        | "unsupported"
        | "role"
        | "no-project"
        | "no-clip"
        | "cancelled"
        | "lossy"
        | "no-control"
        | "frame-mismatch"
        | "small-failed"
        | "not-ready"
        | "pixels-failed";
      detail?: string;
    };

export interface SetRoleReply {
  ok: boolean;
  reason?: "unsupported";
}

export type PlayReply =
  | { ok: true; stoppedAt: number; passed?: undefined }
  | { ok: true; stoppedAt?: undefined; passed: true }
  | { ok: false; reason: string };

export interface StageMediaPolicy {
  smallOnly: boolean;
  decodeMaxPixels?: number | null;
  smallFirst?: boolean;
  remote: { base: string; ticket: string | null } | null;
  cardExec?: boolean;
}

export interface LoadUserCardsReply {
  ok: boolean;
  reason?: "unsupported" | "gate";
}

export interface StageSoundRpcRequest {
  projectKey: string;
  project?: unknown;
  nodeId: string;
  start: number;
  count: number;
  sampleRate: number;
}

export interface StageRpcApi {
  setProject(project: Project | ProjectPatch, opts?: SetProjectOptions): Promise<{ ok: true }>;
  setTime(tSec: number, opts?: SetTimeOptions): Promise<SetTimeReply>;
  render(tSec: number, opts?: RenderOptions): Promise<RenderReply>;
  hitTest(x: number, y: number): Promise<StageHit | null>;
  rectsWithBounds(opts?: RectsWithBoundsOptions): Promise<RectWithBounds[]>;
  size(): Promise<{ width: number; height: number }>;
  setProxy(on: boolean): Promise<{ ok: true }>;
  setRole(role: StageRole, opts?: SetRoleOptions): Promise<SetRoleReply>;
  setPlan(plan: { plan: unknown; costs: CardCostRecord[] }): Promise<{ ok: true }>;
  play(fromSec: number): Promise<PlayReply>;
  pause(opts?: { atSec?: number }): Promise<PlayReply>;
  setSuppressed(clipIds: string[]): Promise<{ ok: true }>;
  setStreamPlanes(planes: StreamPlaneRequest[]): Promise<{ ok: true }>;
  setScrubbing(on: boolean): Promise<{ ok: true }>;
  setPlaying(on: boolean): Promise<{ ok: true }>;
  setMediaT(tSec: number): Promise<{ ok: true }>;
  setLocalHashes(hashes: string[]): Promise<{ ok: true }>;
  setMediaPolicy(policy: StageMediaPolicy): Promise<{ ok: true }>;
  setGlRoute(route: "perDocument" | "shared"): Promise<{ ok: true; route: "perDocument" | "shared"; mode: string }>;
  setSyncedUserCards(entries: { id: string; name: string; source?: string }[]): Promise<{ ok: true; changed: boolean }>;
  setViewScale(scale: number): Promise<{ ok: true }>;
  setSnapshots(patch: Record<string, string | null>, opts?: { reset?: boolean }): Promise<{ ok: true; bytes: number }>;
  settleLayers(tSec: number, opts?: { timeoutMs?: number | null }): Promise<SettleResult>;
  setBackWork(on: boolean): Promise<{ ok: true }>;
  bakeFrame(req: BakeFrameRequest): Promise<BakeFrameReply>;
  bakeCancel(): Promise<{ ok: true }>;
  loadUserCards(bundles: unknown[], opts?: { sound?: boolean }): Promise<LoadUserCardsReply>;
  synthCardAudio(request: StageSoundRpcRequest): Promise<Float32Array>;
}
