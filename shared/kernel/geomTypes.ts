/**
 * Pure geometry and frame box types shared between kernel, render, and server modules.
 * Zero runtime code, zero React, zero DOM, zero Node built-ins.
 */

export interface StageSize {
  width: number;
  height: number;
}

export type WorldPoint = [number, number, number];

export interface ClipFrame {
  /** Anchor position in parent coordinates (pixels) */
  x: number;
  y: number;
  /** Box dimensions (pixels). Omitted = parent coordinate dimensions. */
  w?: number;
  h?: number;
  /** Which point inside the box (x, y) locates: [0,0] top-left, [0.5,0.5] center, [1,1] bottom-right. Default [0,0] */
  anchor?: [number, number];
  /** Default 1, around anchor */
  scale?: number;
  /** Degrees, clockwise, default 0, around anchor (in-plane rotation around z axis) */
  rotate?: number;
  /** Rotation around horizontal axis (degrees). Positive = top tilts back, bottom lifts toward viewer */
  rotateX?: number;
  /** Rotation around vertical axis (degrees). Positive = right tilts back, left turns toward viewer */
  rotateY?: number;
  /** Translation along depth axis (stage pixels), positive toward viewer */
  translateZ?: number;
}
