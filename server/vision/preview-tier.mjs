/**
 * Lightweight preview-tier policy for `see_frames` (`#79` Phase 3).
 *
 * Pure module (zero Node or browser side effects) shared by `server/vision/routes.ts` and unit tests:
 *   - `"preview"` (default): 384px max edge, evenly spaced 4-keyframe subsampling when >4 timestamps
 *     are requested, and bounded 15s per-frame capture timeout for fast iterative layout checks;
 *   - `"full"` (opt-in): 768px max edge, up to 10 frames without subsampling, and 20s per-frame
 *     capture timeout for final visual QA or pixel-level inspection.
 */
export const PREVIEW_MAX_EDGE = 384;
export const FULL_MAX_EDGE = 768;
export const PREVIEW_MAX_KEYFRAMES = 4;
export const FULL_MAX_FRAMES = 10;
export const PREVIEW_SCREENSHOT_TIMEOUT_MS = 15_000;
export const FULL_SCREENSHOT_TIMEOUT_MS = 20_000;

/** Validate and normalize `quality`: omitted/null defaults to `"preview"`, rejects unknown values. */
export function normalizeVisionQuality(quality) {
  if (quality === undefined || quality === null || quality === 'preview') return 'preview';
  if (quality === 'full') return 'full';
  throw new Error(`quality must be "preview" or "full", received ${JSON.stringify(quality)}`);
}

/**
 * Sanitize numeric finite timestamps (capped to `FULL_MAX_FRAMES`) and apply keyframe subsampling
 * in `"preview"` mode when more than `PREVIEW_MAX_KEYFRAMES` timestamps are requested.
 */
export function selectVisionTimes(times, quality = 'preview') {
  const tier = normalizeVisionQuality(quality);
  const list = Array.isArray(times)
    ? times.map(Number).filter(Number.isFinite).slice(0, FULL_MAX_FRAMES)
    : [];
  if (tier === 'preview' && list.length > PREVIEW_MAX_KEYFRAMES) {
    const n = list.length;
    const indices = [
      0,
      Math.round((n - 1) / 3),
      Math.round((2 * (n - 1)) / 3),
      n - 1,
    ];
    const sampled = indices.map((i) => list[i]);
    return { times: sampled, subsampled: true, requestedCount: list.length };
  }
  return { times: list, subsampled: false, requestedCount: list.length };
}
