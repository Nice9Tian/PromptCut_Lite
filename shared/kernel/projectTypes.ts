/**
 * Pure project data-model types and pure ID/limit constants shared across browser and Node.
 * Zero React, zero DOM globals, zero Node built-ins.
 */
import type { ClipFrame, StageSize, WorldPoint } from "./geomTypes.ts";
import type { FrameExprMap } from "./frameExpr.mjs";
import type { CameraClip, CutKind } from "./camera.mjs";
import type { FilterDef, ClipFilter, FilterOp } from "./filters.mjs";
import type { AudioFxDef, ClipAudioFx } from "./audioFx.mjs";
import type { CardNode } from "./cardGraph.mjs";
import type { CreativityLevel } from "./creativity.mjs";

export type { ClipFrame, StageSize, WorldPoint };

export type EmphasisKind = "shadow" | "outline";

export interface ClipEmphasis {
  kind: EmphasisKind;
  color?: string;
  size?: number;
  opacity?: number;
  dx?: number;
  dy?: number;
}

export interface ClipMotion {
  mediaId: string;
  pointIndex: number;
  offsets: [number, number][];
  visible: boolean[];
  frameStep: number;
  whenHidden: "hold" | "hide";
}

export interface PartInstance {
  id: string;
  partId: string;
  params: Record<string, unknown>;
  frame?: ClipFrame;
  enterMs?: number;
  label?: string;
  children?: PartInstance[];
}

export interface PreOverlayAttachment {
  id: string;
  cardId: string;
  params: Record<string, unknown>;
  off?: boolean;
}

export interface Clip {
  id: string;
  nodeId?: string;
  cardId: string;
  start: number;
  end: number;
  params: Record<string, unknown>;
  sourceOffset?: number;
  motion?: ClipMotion;
  frame?: ClipFrame;
  frameExpr?: FrameExprMap;
  preOverlays?: PreOverlayAttachment[];
  fadeIn?: number;
  fadeOut?: number;
  opacity?: number;
  emphasis?: ClipEmphasis;
  parts?: PartInstance[];
}

export type TypingKeyType = "key" | "punctuation" | "space" | "newline";

export interface TypingScheduleOptions {
  text: string;
  duration?: number;
  delayMs?: number;
  punctuationPauseMs?: number;
  newlinePauseMs?: number;
  jitterMs?: number;
  seed?: number;
  punctuationSound?: boolean;
  whitespaceSound?: boolean;
  pauses?: { afterIndex: number; durationMs: number }[];
}

export interface TypingEvent {
  id: number;
  grapheme: string;
  endOffset: number;
  atMs: number;
  keyType: TypingKeyType;
  sound: boolean;
}

export interface TypingSchedule {
  version: "promptcut-typing-v1";
  source: Required<TypingScheduleOptions>;
  events: TypingEvent[];
  settleMs: number;
}

export interface NotificationSoundParams {
  frequency: number;
  waveform: "sine" | "triangle" | "bell";
  duration: number;
  attack: number;
  release: number;
  gain: number;
  notes: number[];
  interval: number;
}

export interface KeyboardSoundParams {
  tone: "soft" | "mechanical";
  duration: number;
  frequency: number;
  brightness: number;
  variation: number;
  gain: number;
}

export interface SoundEffectEvent {
  id: number;
  frame: number;
  velocity: number;
  keyType: TypingKeyType | "note";
  note?: number;
}

interface SoundEffectRecipeBase {
  schemaVersion: 1;
  synthVersion: string;
  seed: number;
  sampleRate: number;
  channels: 1 | 2;
  frames: number;
  events: SoundEffectEvent[];
}

export type SoundEffectRecipe =
  | (SoundEffectRecipeBase & { preset: "notification"; params: NotificationSoundParams; typingSource?: never })
  | (SoundEffectRecipeBase & { preset: "keyboard"; params: KeyboardSoundParams; typingSource?: TypingSchedule });

export interface SoundEffectLink {
  recipe: SoundEffectRecipe;
  reuseKey: string;
}

export interface SoundEffectClipLink extends SoundEffectLink {
  requestId: string;
  sourceClipId?: string;
}

export type PixelMapStage = "origin" | "after_filters";
export type PixelMapMode = "continuous" | "discrete";
export type PixelMapTarget =
  | { kind: "media"; mediaId: string; stage: PixelMapStage; filterId?: string }
  | { kind: "color"; value: string }
  | { kind: "transparent" }
  | { kind: "expr"; r: string | number; g: string | number; b: string | number; a?: string | number };

export interface PixelMapDef {
  id: string;
  name: string;
  description?: string;
  source: { mediaId?: string; stage: PixelMapStage; filterId?: string };
  where: string;
  to: PixelMapTarget;
  mode: PixelMapMode;
  colorSequence?: { from: string[]; to: string[]; mode: PixelMapMode };
  createdBy?: "agent" | "user";
  createdAt?: number;
}

export interface ClipPixelMap {
  id: string;
  params?: Record<string, number>;
  off?: boolean;
}

export interface CardAudioIdentity {
  cardId: string;
  sourceVersion: string;
  defaults: Record<string, unknown>;
  params: Record<string, unknown>;
  inputs: Record<string, any>;
  timeOffset?: number;
}

export interface CardAudioRendition {
  version: 1;
  mediaId: string;
  cardId: string;
  sourceKey: string;
  sourceOffset: number;
  duration: number;
  sampleRate: 48000;
  frames: number;
  channels: number;
  identity: CardAudioIdentity;
}

export interface CutEnvelope {
  start: number;
  end: number;
  fadeIn?: number;
  fadeOut?: number;
  /** For visuals only; audio envelope excludes it (segment opacity is not volume) */
  opacity?: number;
}

/** Markers on expanded clips: original clip id, traversed cut segment ids (outer first) */
export interface CutAudioOrigin {
  clipId: string;
  segments: string[];
  /** Which cut the original clip lives in (the referenced one; card audio checks identity per its original clip in that cut) */
  cutId: string;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export interface Transcript {
  engine: string;
  model: string;
  language?: string;
  createdAt: string;
  segments: TranscriptSegment[];
}

/** Shot boundary transition kind (used by ShotTransition / Shots in MediaAsset). */
export type ShotTransitionKind = "cut" | "dissolve";

export interface ShotTransition {
  kind: ShotTransitionKind;
  start: number;
  end: number;
  time: number;
  confidence: number;
  thumbs?: string[];
}

export interface Shots {
  engine: "transnetv2" | "scdet";
  createdAt: string;
  transitions: ShotTransition[];
  shots: { start: number; end: number; inTransition: ShotTransitionKind | null; outTransition: ShotTransitionKind | null }[];
}

export interface SubjectBox {
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  conf: number;
}

export interface SubjectOccupancy {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export type SafeSide = "left" | "right" | "top" | "bottom";

export interface SubjectSample {
  t: number;
  boxes: SubjectBox[];
  safeSide: SafeSide;
  occupancy: SubjectOccupancy;
  failed?: boolean;
  reason?: string;
}

export interface Subjects {
  engine: "light" | "full";
  createdAt: string;
  prompt: string;
  width: number;
  height: number;
  samples: SubjectSample[];
  failedCount?: number;
  fellBackFrom?: "full";
  fallbackReason?: string;
}

export interface MediaTiers {
  small?: string;
  original: string;
}

export interface MediaAsset {
  soundEffect?: SoundEffectLink;
  shots?: Shots;
  subjects?: Subjects;
  transcript?: Transcript;
  id: string;
  kind: "video" | "audio" | "image";
  name: string;
  url: string;
  path?: string;
  hash?: string;
  ext?: string;
  size?: number;
  pending?: boolean;
  tiers?: MediaTiers;
  duration?: number;
  width?: number;
  height?: number;
  soundOf?: string;
  missingMaterial?: {
    v: 1;
    mediaId: string;
    original: { kind: "video" | "audio" | "image"; name: string; url: string; hash?: string; path?: string };
    reason: "confirmed-missing";
    visual: boolean;
    audio: boolean;
  };
}

/** Timeline transition kind (used by Transition in Project / Cut). */
export type TransitionKind = "crossfade" | "fadeIn" | "fadeOut";

export interface Transition {
  id: string;
  kind: TransitionKind;
  aId: string;
  bId?: string;
  dur: number;
  prevB?: { start: number; trackId: string };
}

export interface Track {
  id: string;
  name: string;
  hidden?: boolean;
  muted?: boolean;
  locked?: boolean;
  clips: TrackClip[];
}

export interface TrackClip extends Clip {
  embeddedAudio?: boolean;
  cardAudio?: CardAudioRendition;
  soundEffect?: SoundEffectClipLink;
  mediaId?: string;
  mediaOffset?: number;
  speed?: number;
  audioMuted?: boolean;
  audioVolume?: number;
  label?: string;
  filter?: ClipFilter;
  pixelMap?: ClipPixelMap;
  audioFx?: ClipAudioFx;
  cutId?: string;
  cutOffset?: number;
  cutEnv?: CutEnvelope[];
  cutOrigin?: CutAudioOrigin;
}

export interface Cut {
  id: string;
  name: string;
  kind?: CutKind;
  camera3dFov?: number;
  spaceWidth?: number;
  spaceHeight?: number;
  cameras?: CameraClip[];
  tracks?: Track[];
  duration?: number;
  transitions?: Transition[];
  t?: number;
}

export interface Project {
  version: 1;
  cardNodes?: CardNode[];
  style?: Record<string, unknown>;
  id?: string;
  name: string;
  width: number;
  height: number;
  fps: number;
  duration: number;
  themeId: string;
  camera3dFov?: number;
  glRoute?: "perDocument" | "shared";
  creativity?: CreativityLevel;
  media: MediaAsset[];
  tracks: Track[];
  cuts?: Cut[];
  transitions?: Transition[];
  activeCutId?: string;
  filters?: FilterDef[];
  pixelMaps?: PixelMapDef[];
  audioFx?: AudioFxDef[];
  _renderView?: "camera" | "space";
}

export type { FilterOp };

let seq = 0;
export function newId(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq.toString(36)}`;
}

/** Upper bound on subject detection sample times per request (shared by server/vite-plugin-subject.ts and src/kernel/project.ts). */
export const MAX_SUBJECT_TIMES = 200;
