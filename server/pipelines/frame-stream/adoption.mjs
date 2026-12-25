import { STREAM_ENCODERS, streamFilterIdentity } from '../../bakery/ffmpeg.mjs';
import { resultKeyOf } from '../../render-node/fingerprint.mjs';
import { isStreamOrigin } from '../../../shared/render/streamSegments.mjs';
import { SEGMENT_FRAMES, sha } from './config.mjs';

/* ======================================================================== *
 * Stream store
 * ======================================================================== */

const KEY_RE = /^[a-f0-9]{64}$/;
const INIT_RE = /^[a-f0-9]{16}$/;
const SEG_RE = /^(\d{1,7})-([a-f0-9]{16})\.m4s$/;

/**
 * Hash of encoding parameters (part of segment signature, G2). Filter chain is computed by its
 * identity (`streamFilterIdentity`); equivalent rewrites do not invalidate existing segments.
 */
export function encoderParamsHash(encoder) {
  const spec = STREAM_ENCODERS[encoder];
  return sha(JSON.stringify({ args: spec?.args ?? null, filter: streamFilterIdentity(spec?.pixFmt) }), 16);
}

/**
 * Segment signature = stream signature + segment index + stride + encoder name + encoding parameter
 * hash (G2), plus rectangle (variant).
 * The segment index belongs to this stream itself (counted from its first frame); the signature
 * contains no project frame number: the stream's position on the timeline enters solely via stream keys.
 */
export function segmentSignature({ streamKey, segment, stride, encoder, rect, projectId = null }) {
  return sha(JSON.stringify({ streamKey, segment, stride, encoder, params: encoderParamsHash(encoder), rect, ...(projectId ? { projectId } : {}) }), 32);
}

/**
 * C6.2: Validates a task manifest `StreamResult` (`artifact-transfer-contract.md` section 3) and
 * reshapes it into the shape required by `adoptSegments`: `{ key, range, header, inits, segments: [[n, seg]…] }`.
 * Unknown fields are ignored; throws on invalid format.
 */
export function streamAdoption(result) {
  const bad = why => { throw Object.assign(new Error(`Invalid track stream manifest: ${why}`), { retryable: false }); };
  if (!result || typeof result !== 'object') bad('Not an object');
  if (result.v !== 1) bad(`v = ${result.v}`);
  if (result.kind !== 'stream') bad(`kind = ${result.kind}`);
  const key = result.resultKey;
  if (!KEY_RE.test(String(key))) bad('resultKey');
  const from = result.range?.from, to = result.range?.to;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from) bad('range');
  const header = result.header;
  if (!header || typeof header !== 'object' || !Array.isArray(header.clipIds)) bad('header');
  // Segment indices are counted from this stream's own first frame: manifests omitting this frame
  // (produced by nodes prior to segmenting rule changes) are rejected, avoiding pasting segments
  // partitioned by project frame numbers as new ones
  if (!isStreamOrigin(header.originFrame)) bad('header.originFrame');
  const inits = {};
  for (const [id, meta] of Object.entries(result.inits ?? {})) {
    if (!INIT_RE.test(id) || !KEY_RE.test(String(meta?.hash)) || meta.hash.slice(0, 16) !== id) bad(`init ${id}`);
    inits[id] = meta;
  }
  const segments = [];
  for (const [name, seg] of Object.entries(result.segments ?? {})) {
    const n = Number(name);
    if (!Number.isInteger(n) || String(n) !== name || n < from || n > to) bad(`segment ${name}`);
    if (!KEY_RE.test(String(seg?.hash)) || !INIT_RE.test(String(seg?.init))) bad(`segment ${name}`);
    if (!Number.isInteger(seg.stride) || seg.stride < 1 || !Number.isInteger(seg.samples) || seg.samples < 1) bad(`segment ${name}`);
    segments.push([n, seg]);
  }
  segments.sort((a, b) => a[0] - b[0]);
  return { key, range: { from, to }, header, inits, segments };
}

/**
 * Updates the first frame recorded in the manifest to match this version's plan (`spec.originFrame`),
 * fills in the plan's last frame (`spec.lastFrame`) if unrecorded, and returns the same manifest object.
 *
 * The manifest's `originFrame` records "which frame in the project was its first frame when producing
 * this stream". Currently, the stream key carries the clip's timeline position, so this field in a
 * manifest with the same key will not mismatch the plan, and nothing is changed here. Keeping this step
 * is for "streams do not invalidate when clips move on the timeline" (logged as TODO, not done this time):
 * when position is removed from stream keys and input signatures, the same stream can be placed at
 * different frames, and the old position in the manifest will be replaced by the current one here;
 * the reader side never retrieved this frame from the manifest anyway (retrieving it instead from the
 * ready message / layer table row, provided by the planning side based on the current project), so neither
 * segment nor manifest formats need further changes.
 */
export function anchorManifest(manifest, spec) {
  if (manifest && isStreamOrigin(spec?.originFrame) && manifest.originFrame !== spec.originFrame) manifest.originFrame = spec.originFrame;
  // Last frame of this stream (`lastFrame` in manifest header on push): stream key carries sampling
  // window and remains unchanged for the same key; filled in if not previously recorded (persisted earlier)
  if (manifest && Number.isInteger(spec?.lastFrame) && manifest.lastFrame !== spec.lastFrame) manifest.lastFrame = spec.lastFrame;
  return manifest;
}
