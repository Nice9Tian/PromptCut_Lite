/**
 * Shared render-scene context, plane prop contracts, and nested FrameScene renderer registry.
 * Breaks the `Stage <-> CutSegmentScene <-> FrameScene <-> Cut3DScene` 4-file cycle.
 */
import { createContext, type ReactNode } from "react";
import type { Project } from "../kernel/project";
import type { Timeline } from "../kernel/types";

export interface SceneHost {
  live: boolean;
  /** Timestamp tracked by the media layer (time in the host scene) */
  mediaT: number;
  playing: boolean;
  scrubbing: boolean;
  localHashes?: readonly string[];
}

export const SceneHostContext = createContext<SceneHost | null>(null);

export type ProxyRender = (clipId: string) => {
  color: string;
  box: { left: number; top: number; width: number; height: number } | null;
};

export interface StreamPlaneGroup {
  clipIds: string[];
  plane?: "stage";
  key?: string;
  ranges?: Array<[number, number]>;
  originFrame?: number;
  host?: string;
}

export interface StagePlaneProps {
  snapshots?: ReadonlyMap<string, string>;
  suppressed?: ReadonlySet<string>;
  streamPlanes?: readonly StreamPlaneGroup[];
  remountGen?: ReadonlyMap<string, number>;
  settling?: ReadonlyMap<string, number>;
  awaiting?: ReadonlySet<string>;
}

export interface NestedFrameSceneProps extends StagePlaneProps {
  project: Project;
  sourceProject?: Project;
  t: number;
  directT?: number;
  playToken: number;
  graph?: Timeline["graph"];
  nested?: boolean;
  flatPrefix?: string;
  mediaMode?: "placeholder" | "live";
  mediaT?: number;
  scrubbing?: boolean;
  playing?: boolean;
  proxy?: ProxyRender;
  localHashes?: readonly string[];
  onMediaFrame?: (mediaTime: number) => void;
  onCardCost?: (clipId: string, ms: number) => void;
}

type NestedFrameSceneRenderer = (props: NestedFrameSceneProps) => ReactNode;

let nestedRenderer: NestedFrameSceneRenderer | null = null;

/** Registered at module top level by `src/render/FrameScene.tsx`. */
export function registerNestedFrameScene(renderFn: NestedFrameSceneRenderer): void {
  nestedRenderer = renderFn;
}

export function renderNestedFrameScene(props: NestedFrameSceneProps): ReactNode {
  if (!nestedRenderer) {
    throw new Error("Nested FrameScene renderer has not been registered yet (ensure FrameScene.tsx is loaded)");
  }
  return nestedRenderer(props);
}
