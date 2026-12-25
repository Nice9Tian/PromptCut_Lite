import type { Project, CutEnvelope, CutAudioOrigin } from "./projectTypes.ts";
export type { CutEnvelope, CutAudioOrigin };
export function envelopeAt(e: CutEnvelope, t: number, withOpacity?: boolean): number;
export function audioProjectOf<P extends Project>(p: P): P;
