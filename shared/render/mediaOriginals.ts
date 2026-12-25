import { reachableMediaIds } from "../kernel/cutIdentity.mjs";
import type { MediaAsset, Project } from "../kernel/projectTypes.ts";

type HashList = ReadonlySet<string> | readonly string[];

function asSet(list: HashList): ReadonlySet<string> {
  return list instanceof Set ? list as ReadonlySet<string> : new Set(list as readonly string[]);
}

/** Asset hash in URL (/@media/<hash> or /@media/<hash>.<ext>); returns null if not a hash URL */
export function hashFromUrl(url: string): string | null {
  const m = /^\/@media\/([0-9a-f]{64})(?:\.[A-Za-z0-9]+)?$/i.exec(String(url || "").split(/[?#]/, 1)[0]);
  return m ? m[1].toLowerCase() : null;
}

/** Original-size hash of asset (only for hash-addressed; returns null if stored by filename during migration) */
export function originalHashOf(media: Pick<MediaAsset, "url" | "hash" | "tiers">): string | null {
  const h = (media.tiers?.original || media.hash || hashFromUrl(media.url) || "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(h) ? h : null;
}

/** Small-size hash of asset (null if no small-size asset or small-size asset is original-size asset) */
export function smallHashOf(media: Pick<MediaAsset, "url" | "hash" | "tiers">): string | null {
  const s = (media.tiers?.small || "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(s) && s !== originalHashOf(media) ? s : null;
}

/* ------------------------------------------------------------------ *
 * Prefetch order and export interception (C6.6 Section 4)
 * ------------------------------------------------------------------ */

/** Sort asset IDs by clip order on timeline; assets unused on timeline are placed last (in asset table order) */
function mediaInTimelineOrder(project: Pick<Project, "tracks" | "media">): MediaAsset[] {
  const firstUse = new Map<string, number>();
  for (const tr of project.tracks ?? []) {
    for (const c of tr.clips ?? []) {
      if (!c.mediaId) continue;
      const at = Number.isFinite(c.start) ? c.start : 0;
      const had = firstUse.get(c.mediaId);
      if (had === undefined || at < had) firstUse.set(c.mediaId, at);
    }
  }
  const index = new Map((project.media ?? []).map((m, i) => [m.id, i]));
  return [...(project.media ?? [])].sort((a, b) => {
    const ua = firstUse.get(a.id), ub = firstUse.get(b.id);
    if (ua !== undefined && ub !== undefined) return ua - ub || (index.get(a.id)! - index.get(b.id)!);
    if (ua !== undefined) return -1;
    if (ub !== undefined) return 1;
    return index.get(a.id)! - index.get(b.id)!;
  });
}

export interface PrefetchItem {
  hash: string;
  tier: "small" | "original";
  mediaId: string;
}

/**
 * Prefetch queue after opening a project (A1 "prefetch queue"): for each hash referenced by the
 * project, **all small-size assets first, then all original-size assets**, within each tier ordered
 * by clip order on the timeline. Each hash appears only once. Only includes hash-addressed assets.
 */
export function prefetchOrder(project: Pick<Project, "tracks" | "media">): PrefetchItem[] {
  const ordered = mediaInTimelineOrder(project);
  const seen = new Set<string>();
  const out: PrefetchItem[] = [];
  const add = (hash: string | null, tier: PrefetchItem["tier"], mediaId: string) => {
    if (!hash || seen.has(hash)) return;
    seen.add(hash);
    out.push({ hash, tier, mediaId });
  };
  for (const m of ordered) add(smallHashOf(m), "small", m.id);
  for (const m of ordered) add(originalHashOf(m), "original", m.id);
  return out;
}

export interface MissingOriginal {
  mediaId: string;
  name: string;
  hash: string;
}

/**
 * Interception before export (A1 "export uses original-size assets only"): among hash-addressed
 * assets used on the timeline, those whose original-size asset is not yet `complete` on the current
 * asset service. `complete` is the set of hashes reported as complete by the current asset service.
 * Empty array = can export. Assets without hashes during migration are not intercepted here (they
 * do not go through the asset service).
 */
export function missingOriginals(project: Pick<Project, "tracks" | "media">, complete: HashList): MissingOriginal[] {
  const have = asSet(complete);
  // Assets used in cuts referenced by cut segments also count (kernel/cutIdentity.mjs): export needs to render them
  const used = reachableMediaIds(project);
  const out: MissingOriginal[] = [];
  const seen = new Set<string>();
  for (const m of mediaInTimelineOrder(project)) {
    if (!used.has(m.id)) continue;
    const h = originalHashOf(m);
    if (!h || have.has(h) || seen.has(h)) continue;
    seen.add(h);
    out.push({ mediaId: m.id, name: m.name || h.slice(0, 12), hash: h });
  }
  return out;
}

export interface ExportGateResult {
  ok: boolean;
  /** When intercepted, it is `awaiting-uploader` */
  code?: "awaiting-uploader";
  message?: string;
  missing: MissingOriginal[];
}

/**
 * Interception before export, in the shape of "query one hash": `has(hash)` returns whether this
 * original-size asset is `complete` on the **current asset service** (treated as absent if
 * unqueryable). Only queries original sizes of hash-bearing assets referenced by clips, not small
 * sizes.
 * The page (`src/editor/media/assetTiers.ts`) and the prerender process's `/api/export`
 * (`server/export-originals.ts`) share this criterion.
 */
export async function checkExportOriginals(
  { project, has }: { project: Pick<Project, "tracks" | "media">; has: (hash: string) => boolean | Promise<boolean> },
): Promise<ExportGateResult> {
  const complete: string[] = [];
  for (const m of missingOriginals(project, [])) {
    try { if (await has(m.hash)) complete.push(m.hash); } catch { /* If unqueryable, treat as incomplete */ }
  }
  const missing = missingOriginals(project, complete);
  if (!missing.length) return { ok: true, missing: [] };
  return { ok: false, code: "awaiting-uploader", message: awaitingUploaderMessage(missing), missing };
}

/** Notice text for "Waiting for uploader" (shown to the user when export is intercepted) */
export function awaitingUploaderMessage(missing: readonly MissingOriginal[]): string {
  const names = missing.map((m) => m.name);
  const shown = names.slice(0, 5).join(", ") + (names.length > 5 ? ` and ${names.length} more` : "");
  // Follow glossary.md "original-size asset, small-size asset" (replacing old terms "original video"
  // and "small version"); UI text and code comments both use the new terms
  return `Waiting for uploader: the original sizes of these media have not finished uploading. Export uses only original media sizes, so export again once the upload is done: ${shown}`;
}
