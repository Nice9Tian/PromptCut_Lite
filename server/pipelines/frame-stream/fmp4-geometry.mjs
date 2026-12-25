import zlib from 'node:zlib';

const zlibInflate = data => zlib.inflateSync(data);

/* ======================================================================== *
 * fMP4(G2)
 * ======================================================================== */

/** Top-level boxes: [{ type, start, end, header }] */
export function topLevelBoxes(buf) {
  const out = [];
  let off = 0;
  while (off + 8 <= buf.length) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    let header = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(off + 8)); header = 16; }
    else if (size === 0) size = buf.length - off;
    if (size < header || off + size > buf.length) break;
    out.push({ type, start: off, end: off + size, header });
    off += size;
  }
  return out;
}

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'moof', 'traf', 'mvex', 'edts']);

/** Recursively finds the first box of a given type, returns `{ payload, start, end }` */
export function findBox(buf, type, start = 0, end = buf.length) {
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    const t = buf.toString('latin1', off + 4, off + 8);
    let header = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(off + 8)); header = 16; }
    else if (size === 0) size = end - off;
    if (size < header || off + size > end) return null;
    if (t === type) return { payload: buf.subarray(off + header, off + size), start: off, end: off + size };
    let inner = null;
    if (CONTAINERS.has(t)) inner = off + header;
    else if (t === 'stsd') inner = off + header + 8;
    else if (t === 'avc1' || t === 'avc3') inner = off + header + 78;
    if (inner !== null) { const hit = findBox(buf, type, inner, off + size); if (hit) return hit; }
    off += size;
  }
  return null;
}

/**
 * Output of a single ffmpeg invocation → `{ init, segments, dropped }`. `ftyp + moov` is init,
 * each pair of `moof + mdat` is a segment, other top-level boxes (`mfra`) are dropped and not written to disk.
 */
export function splitFmp4(buf) {
  const boxes = topLevelBoxes(buf);
  let i = 0, initEnd = 0;
  for (; i < boxes.length && (boxes[i].type === 'ftyp' || boxes[i].type === 'moov'); i++) initEnd = boxes[i].end;
  const segments = [], dropped = [];
  let segStart = -1;
  for (; i < boxes.length; i++) {
    const b = boxes[i];
    if (b.type === 'moof') {
      if (segStart >= 0) segments.push(buf.subarray(segStart, b.start));
      segStart = b.start;
    } else if (b.type !== 'mdat') {
      if (segStart >= 0) { segments.push(buf.subarray(segStart, b.start)); segStart = -1; }
      dropped.push(b.type);
    }
  }
  if (segStart >= 0) segments.push(buf.subarray(segStart));
  return { init: Buffer.from(buf.subarray(0, initEnd)), segments: segments.map(s => Buffer.from(s)), dropped };
}

/** `avcC` → `avc1.PPCCLL` (G5: **codec string assembled from avcC**, level varies with content, cannot be hardcoded) */
export function codecOfAvcC(avcC) {
  const hex = b => b.toString(16).padStart(2, '0');
  return `avc1.${hex(avcC[1])}${hex(avcC[2])}${hex(avcC[3])}`;
}

/** init.mp4 → `{ codec, width, height, timescale }` */
export function initInfo(init) {
  const avcC = findBox(init, 'avcC');
  const avc1 = findBox(init, 'avc1');
  const mdhd = findBox(init, 'mdhd');
  let width = null, height = null, timescale = null;
  if (avc1) { width = avc1.payload.readUInt16BE(24); height = avc1.payload.readUInt16BE(26); }
  if (mdhd) timescale = mdhd.payload.readUInt8(0) === 1 ? mdhd.payload.readUInt32BE(20) : mdhd.payload.readUInt32BE(12);
  return { codec: avcC ? codecOfAvcC(avcC.payload) : null, width, height, timescale };
}

/** One segment → `{ moofs, sampleCount, firstSampleIsSync }` */
export function segmentInfo(seg) {
  const moofs = topLevelBoxes(seg).filter(b => b.type === 'moof').length;
  const tfhd = findBox(seg, 'tfhd');
  const trun = findBox(seg, 'trun');
  let defaultFlags = null, firstFlags = null, sampleCount = 0;
  if (tfhd) {
    const flags = tfhd.payload.readUInt32BE(0) & 0xffffff;
    let o = 8;
    if (flags & 0x1) o += 8;
    if (flags & 0x2) o += 4;
    if (flags & 0x8) o += 4;
    if (flags & 0x10) o += 4;
    if (flags & 0x20) defaultFlags = tfhd.payload.readUInt32BE(o);
  }
  if (trun) {
    const flags = trun.payload.readUInt32BE(0) & 0xffffff;
    sampleCount = trun.payload.readUInt32BE(4);
    let o = 8;
    if (flags & 0x1) o += 4;
    if (flags & 0x4) firstFlags = trun.payload.readUInt32BE(o);
    // Per-sample flags are in the sample table when first_sample_flags is missing
    if (firstFlags === null && (flags & 0x400)) {
      let p = o;
      if (flags & 0x100) p += 4;
      if (flags & 0x200) p += 4;
      firstFlags = trun.payload.readUInt32BE(p);
    }
  }
  const eff = firstFlags ?? defaultFlags;
  return { moofs, sampleCount, firstSampleIsSync: eff === null ? null : (eff & 0x00010000) === 0 };
}

/* ======================================================================== *
 * Measured entity box: bounding box of alpha > 0 in captured PNG
 * (G1 "use union of measured entity boxes"; measurement method from G0-b (10))
 *
 * Avoid entity boxes from `__pcSolid` on the page: that calculates based on element outer boxes,
 * and pixels drawn outside the box such as `box-shadow` / glow are excluded (in practice,
 * outer glow of punchline pills had a border cropped off).
 * Screenshots are already in hand, inspecting pixels directly is the most accurate.
 * ======================================================================== */

/**
 * Bounding box of pixels with alpha > `threshold` in PNG (8-bit, RGBA / grayscale + alpha,
 * non-interlaced), coordinates in image pixels; returns null if none; unrecognized formats
 * return `{ full: true }` (caller treats as "count whole image").
 *
 * PNG without alpha channel (truecolor, grayscale, and no `tRNS` transparent color): entirely
 * opaque, bounding box is the whole image. When content fills the capture rectangle and is opaque
 * (mostly the case for streams of source-dependent cards with video), Chrome delivers this kind of
 * PNG; previously treated as "unrecognized", segments of this stream lacked position rectangles,
 * and the full-density pass did not check whether content hit the edges of the tight rectangle.
 */
export function pngAlphaBox(buf, threshold = 0) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return { full: true };
  let off = 8, width = 0, height = 0, depth = 0, color = 0, interlace = 0, keyed = false;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; color = data[9]; interlace = data[12]; }
    else if (type === 'tRNS') keyed = true;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const bpp = color === 6 ? 4 : color === 4 ? 2 : 0;
  // Truecolor (2), grayscale (0) without transparency color: no alpha channel, every pixel is opaque
  if ((color === 2 || color === 0) && !keyed && width > 0 && height > 0) return { x: 0, y: 0, w: width, h: height };
  if (depth !== 8 || interlace || !bpp || !width || !height) return { full: true };
  let raw;
  try { raw = zlibInflate(Buffer.concat(idat)); } catch { return { full: true }; }
  const stride = width * bpp;
  if (raw.length < (stride + 1) * height) return { full: true };
  let prev = new Uint8Array(stride), cur = new Uint8Array(stride);
  let minX = width, minY = -1, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    const base = y * (stride + 1) + 1;
    const f = raw[base - 1];
    if (f === 0) { for (let i = 0; i < stride; i++) cur[i] = raw[base + i]; }
    else if (f === 1) { for (let i = 0; i < stride; i++) cur[i] = (raw[base + i] + (i >= bpp ? cur[i - bpp] : 0)) & 255; }
    else if (f === 2) { for (let i = 0; i < stride; i++) cur[i] = (raw[base + i] + prev[i]) & 255; }
    else if (f === 3) { for (let i = 0; i < stride; i++) cur[i] = (raw[base + i] + (((i >= bpp ? cur[i - bpp] : 0) + prev[i]) >> 1)) & 255; }
    else if (f === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        cur[i] = (raw[base + i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
    } else return { full: true };
    let first = -1, last = -1;
    for (let x = 0, i = bpp - 1; x < width; x++, i += bpp) if (cur[i] > threshold) { if (first < 0) first = x; last = x; }
    if (first >= 0) {
      if (minY < 0) minY = y;
      maxY = y;
      if (first < minX) minX = first;
      if (last > maxX) maxX = last;
    }
    const t = prev; prev = cur; cur = t;
  }
  return maxY < 0 ? null : { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/* ======================================================================== *
 * Rectangles
 * ======================================================================== */

export const rectOf = (x0, y0, x1, y1) => ({ x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) });
export const intersectRect = (a, b) => rectOf(Math.max(a.x, b.x), Math.max(a.y, b.y), Math.min(a.x + a.w, b.x + b.w), Math.min(a.y + a.h, b.y + b.h));
export const unionRect = (a, b) => !a ? b : !b ? a : rectOf(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x + a.w, b.x + b.w), Math.max(a.y + a.h, b.y + b.h));
export const padRect = (r, pad) => rectOf(r.x - pad, r.y - pad, r.x + r.w + pad, r.y + r.h + pad);
export const rectArea = r => Math.max(0, r?.w || 0) * Math.max(0, r?.h || 0);
/** Whether this is a rectangle (four finite numbers, positive width and height); shape of position rectangle `box` */
export const isBox = r => !!r && typeof r === 'object' && [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w > 0 && r.h > 0;

/**
 * In an image captured according to `rect`, which edges of `rect` are hit by the bounding box `local`
 * (image pixel coordinates) of opaque pixels: only counting edges that have not reached the upper `bound`
 * (going beyond an edge already flush against the upper bound is outside this stream's scope).
 * Returns `{ left?, top?, right?, bottom? }` if any hit, null otherwise.
 */
/** Expand edges of the tight rectangle that are true in `sides` to the upper bound, leaving other edges unchanged (capture rectangle used for the remeasure pass) */
export function extendSides(tight, sides, bound) {
  const x0 = sides?.left ? bound.x : tight.x, y0 = sides?.top ? bound.y : tight.y;
  const x1 = sides?.right ? bound.x + bound.w : tight.x + tight.w, y1 = sides?.bottom ? bound.y + bound.h : tight.y + tight.h;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export function tightOverflowSides(local, rect, bound) {
  const sides = {};
  if (local.x <= 0 && rect.x > bound.x) sides.left = true;
  if (local.y <= 0 && rect.y > bound.y) sides.top = true;
  if (local.x + local.w >= rect.w && rect.x + rect.w < bound.x + bound.w) sides.right = true;
  if (local.y + local.h >= rect.h && rect.y + rect.h < bound.y + bound.h) sides.bottom = true;
  return Object.keys(sides).length ? sides : null;
}

/**
 * Integerize and expand outward to **even width and even height** (G1: `format=yuv420p` strictly requires
 * both width and height to be even; rounding is applied to the capture rectangle, filter chain untouched),
 * result does not exceed `limit`. `limit`'s own width and height must be even. Prioritizes expanding right / down,
 * expanding left / up when hitting edges.
 */
export function evenRect(r, limit) {
  let x0 = Math.floor(r.x), y0 = Math.floor(r.y), x1 = Math.ceil(r.x + r.w), y1 = Math.ceil(r.y + r.h);
  const lx0 = limit.x, ly0 = limit.y, lx1 = limit.x + limit.w, ly1 = limit.y + limit.h;
  x0 = Math.max(x0, lx0); y0 = Math.max(y0, ly0); x1 = Math.min(x1, lx1); y1 = Math.min(y1, ly1);
  if (x1 - x0 < 2) { x1 = Math.min(lx1, x0 + 2); x0 = x1 - 2; }
  if (y1 - y0 < 2) { y1 = Math.min(ly1, y0 + 2); y0 = y1 - 2; }
  if ((x1 - x0) % 2) { if (x1 < lx1) x1++; else x0--; }
  if ((y1 - y0) % 2) { if (y1 < ly1) y1++; else y0--; }
  return rectOf(x0, y0, x1, y1);
}

/* ======================================================================== *
 * Stream partitioning (G1)
 * ======================================================================== */
