import type { Project, TrackClip, MediaAsset, CardAudioIdentity, CardAudioRendition } from './projectTypes.ts';
export type { CardAudioIdentity, CardAudioRendition };
export interface CardAudioDefLike { id?: string; kind?: string; audio?: unknown; defaults?: Record<string, unknown> }
export interface CardAudioIdentityHooks { getCard?: (id: string) => CardAudioDefLike | undefined; sourceVersionOf?: (id: string) => string | undefined }
export function isAudiovisualCard(def: unknown): boolean;
export function assertAudiovisualCardKind(def: unknown): void;
export function clipHasEmbeddedAudio(project: Pick<Project, 'cardNodes'>, clip: Partial<TrackClip>, getCard?: (id: string) => CardAudioDefLike | undefined): boolean;
export function clipHasAudio(project: Pick<Project, 'cardNodes' | 'media'>, clip: Partial<TrackClip>, getCard?: (id: string) => CardAudioDefLike | undefined): boolean;
export function clipHasCardAudio(project: Pick<Project, 'cardNodes'>, clip: Partial<TrackClip>, getCard?: (id: string) => CardAudioDefLike | undefined): boolean;
export function clipGoesSilentBySpeed(project: Pick<Project, 'cardNodes' | 'media'>, clip: Partial<TrackClip>, getCard?: (id: string) => CardAudioDefLike | undefined): boolean;
export function cardAudioSourceOffset(project: Pick<Project, 'cardNodes'>, clip: Partial<TrackClip>): number;
export class CardAudioRenditionError extends Error { code: 'missing' | 'stale' }
export function cardAudioIdentity(project: Project, clip: TrackClip, hooks?: CardAudioIdentityHooks, saved?: CardAudioIdentity): CardAudioIdentity;
export function resolveCardAudioRendition(project: Project, clip: TrackClip, hooks?: CardAudioIdentityHooks): { media: MediaAsset; offset: number; rendition: CardAudioRendition };
