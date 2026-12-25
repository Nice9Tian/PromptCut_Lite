import { createHash } from 'node:crypto';
import { STREAM_SEGMENT_FRAMES } from '../../bakery/ffmpeg.mjs';
import { STREAM_COUNT_BUDGET } from '../../../shared/render/streamBudget.mjs';

export const SEGMENT_FRAMES = STREAM_SEGMENT_FRAMES;
/**
 * Interval for the sparse version: frame count of one segment: each segment captures only its first
 * frame, remaining frames repeat it (only this tier; the previous "one frame every 3 frames" tier was removed).
 * In the manifest, `stride` for sparse segments records this number, while full density records 1;
 * the reading side only checks whether it is greater than 1.
 */
export const SPARSE_STRIDE = STREAM_SEGMENT_FRAMES;
/**
 * Budget for concurrent on-screen track streams is in `src/render/streamBudget.mjs` (pixel count, plus
 * a hard cap on stream count; the page and this side share that copy). This name is the hard cap on
 * stream count, exported as before; `groupStreams` / `peakConcurrency` were also moved there and are
 * re-exported here as is.
 */
export const STREAM_DECODER_BUDGET = STREAM_COUNT_BUDGET;
/** G0-b Conclusion 1: `streamPool` defaults to 1, at most 2 */
export const STREAM_POOL_DEFAULT = 1;
export const STREAM_POOL_MAX = 2;
/** G6: Delay deleting old files this long after replacement (there may still be an in-flight request on the page) */
export const REPLACED_DELETE_MS = 5000;
/**
 * Version of the code producing this stream (increment when segment format / coordinate convention
 * changes, invalidating all old streams).
 * 2: Canvas card frames take pixels directly from canvas (`./bakery/capture-canvas.mjs`); single-card
 * stream member keys no longer carry snapshot generation code fingerprints
 * (`docs/plan/prerender-products-contract.md` Section 9.3, both switched together).
 * 3: Segments are sliced every 15 frames from the stream's own first frame (previously from project
 * frame 0), ending at the stream's own last frame (`src/render/streamSegments.mjs`;
 * `docs/plan/html-snapshot-removal-dryrun.md` Section 10.5). Segment number semantics changed,
 * re-produce all old streams.
 * 4: Sparse version captures only the first frame per segment (previously one frame every 3 frames);
 * each segment in the manifest carries a position rectangle `box`; tight rectangle is now determined
 * by position rectangles of each segment, enlarged during full-density pass if content hits the edge.
 * Sparse segments in old manifests lack position rectangles and tight rectangles have a different
 * origin, so do not mix them; re-produce once (this version has not been released yet).
 */
export const STREAM_CODE_VERSION = 4;
/** Upper bound rectangle for single-card streams: leave this many extra pixels outside the box for overflow content (shadows, strokes) */
export const LOCAL_OVERFLOW_PX = 32;
/** Expand the union of segment position rectangles outward by this much (sparse version only measures the first frame of each segment, intermediate frames may slightly exceed; large overflows are caught and enlarged during the full-density pass) */
export const MEASURE_PAD_PX = 8;
/** When content hits an edge of the tight rectangle during full-density pass, after remeasuring: leave at most this many extra pixels on that edge beyond the measured boundary (content will likely keep moving in that direction) */
export const TIGHT_WIDEN_MARGIN_PX = 64;
/** If the tightened area exceeds this ratio of the upper bound, do not tighten (switching variants for nothing yields no gain) */
export const TIGHTEN_MIN_SAVING = 0.15;
/** X1: In queue stream tasks, maximum consecutive attempts to produce a segment (failing or invalidated midway) before abandoning this task (retryable) */
export const QUEUE_SEGMENT_ATTEMPTS = 3;

/** `streams` toggle (task brief: enabled by default; `PROMPTCUT_STREAMS=0` disables) */
export function streamsEnabled(env = process.env) {
  return String(env.PROMPTCUT_STREAMS ?? '1').trim() !== '0';
}

/**
 * Whether to emit "below-dependent streams" (`kind: 'below'`,
 * `docs/plan/prerender-products-contract.md` Section 5). **Enabled by default**.
 *
 * Planning, keys, isolated projects, splitting and claiming, how pixels in the stream are
 * retrieved (differential layer extraction, `./bakery/capture-below.mjs`), and how they are pasted
 * back onto the stage (the plane under the stage root in `src/render/Stage.tsx`) are all implemented
 * and always emitted in production.
 * Only unit tests and probes are given a way to **disable** it: environment variable
 * `PROMPTCUT_TEST_BELOW_STREAMS=0` (unset in production), or passing `below: false` to `planStreams`:
 * used to simulate "old nodes that do not yet recognize this stream" (when new and old nodes coexist
 * in the queue, an old node receiving such a task should report a mismatch and not retry).
 * When disabled, `planStreams` does not emit this stream, so such tasks are not partitioned out,
 * layer tables contain no such rows, and producers do not produce it.
 */
export const BELOW_STREAMS_DEFAULT = true;
export function belowStreamsEnabled(env = process.env) {
  const flag = String(env?.PROMPTCUT_TEST_BELOW_STREAMS ?? '').trim();
  if (flag === '0') return false;
  if (flag === '1') return true;
  return BELOW_STREAMS_DEFAULT;
}

/**
 * Below-dependent streams: frames pushed through without capturing images (playback frames, frames
 * other than the first in sparse pass segments) must still genuinely be drawn once, using this
 * discarded screenshot to draw.
 *
 * Reason (measured separately on the export page on 2026-10-14, bypassing stream production): when a
 * lower-layer motion-style card mounted midway is covered by frosted glass (`backdrop-filter`),
 * during ticks that only push frames without capturing screenshots (`beginFrame` without `screenshot`),
 * this card's animation does not advance on screen: animation time is correct on the page, but composited
 * pixels stay frozen on the frame where it mounted, only starting to move on the next genuine screenshot
 * and remaining behind by that many frames thereafter; this does not happen without frosted glass on top.
 * Capturing a screenshot on every tick (even the cheapest one) fixes it. Quality 1 JPEG at 960×540
 * takes ~4 ms per image.
 * Consequences of not doing this: in sparse versions and full-density segments re-produced after broken
 * leases, that lower-layer card lags by several frames (visuals in the stream are wrong); while the
 * display catches up tick by tick, differential layer extraction self-checks (hiding the target card
 * and revealing it again, where the frame with the target card should remain unchanged) sometimes fail,
 * causing the entire stream to be marked dead.
 */
export const BELOW_DISCARD_SHOT = Object.freeze({ format: 'jpeg', quality: 1 });
/** Marker for the discarded frames above between `capture` → `onFrame` in `bakeStream` */
export const BELOW_SKIPPED = Object.freeze({ skipped: true });

/**
 * Upper limit on concurrent on-screen streams. Only lowered for probes (`PROMPTCUT_STREAM_DECODERS`:
 * lowered to 1 to force group streams); in production this is just `STREAM_COUNT_BUDGET`; the pixel half
 * of the budget does not change with it (`src/render/streamBudget.mjs`).
 */
export function streamDecoderBudget(env = process.env) {
  const n = Math.round(Number(env.PROMPTCUT_STREAM_DECODERS));
  return Number.isInteger(n) && n >= 1 && n <= STREAM_DECODER_BUDGET ? n : STREAM_DECODER_BUDGET;
}

/** Upper limit for `streamPool`: `PROMPTCUT_STREAM_POOL=1|2`; unset = adapt starting from 1 based on measurements, at most 2 */
export function streamPoolLimit(env = process.env) {
  const n = Math.round(Number(env.PROMPTCUT_STREAM_POOL));
  return n === 1 || n === 2 ? { fixed: n } : { fixed: null };
}

export const sha = (data, n = 64) => createHash('sha256').update(data).digest('hex').slice(0, n);
export const sleep = ms => new Promise(resolve => { const t = setTimeout(resolve, ms); t.unref?.(); });
