/**
 * Unit tests for backend prerender view SSE extensions:
 * - denseSegmentRanges (stride === 1 full-fps range filtering)
 * - createReadyIndex / createReadyHub denseRanges, lastSegment, setActive / publishActive, backlog & reset
 * - StreamProducer active lifecycle: reset -> capture -> encode -> layer (ranges + denseRanges + lastSegment) -> active: []
 *
 * Run: npm test -- server/test/prerender-active-ready.test.mjs
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { denseSegmentRanges, readySegmentRanges } from '../../asset-store/stream-store.mjs';
import { createReadyHub, createReadyIndex } from '../../pipelines/ready-index.mjs';

/** Build a tiny valid fMP4 buffer (ftyp + moov + moof + mdat) matching splitFmp4 / segmentInfo / initInfo */
function box(type, payload) {
  const buf = Buffer.alloc(8 + payload.length);
  buf.writeUInt32BE(buf.length, 0);
  buf.write(type, 4, 4, 'latin1');
  payload.copy(buf, 8);
  return buf;
}

function fakeFmp4(sampleCount) {
  const ftyp = box('ftyp', Buffer.from('isom\0\0\0\0'));
  const avcC = box('avcC', Buffer.from([1, 0x42, 0x00, 0x1f]));
  const avc1Head = Buffer.alloc(78);
  avc1Head.writeUInt16BE(64, 24);
  avc1Head.writeUInt16BE(64, 26);
  const avc1 = box('avc1', Buffer.concat([avc1Head, avcC]));
  const stsd = box('stsd', Buffer.concat([Buffer.alloc(8), avc1]));
  const mdhdPayload = Buffer.alloc(24);
  mdhdPayload.writeUInt32BE(30, 12);
  const mdhd = box('mdhd', mdhdPayload);
  const moov = box('moov', Buffer.concat([mdhd, stsd]));

  // trun with flags=0x4 (first_sample_flags present), first_sample_flags = 0 (sync/IDR)
  const trunPayload = Buffer.alloc(12);
  trunPayload.writeUInt32BE(0x000004, 0);
  trunPayload.writeUInt32BE(sampleCount, 4);
  trunPayload.writeUInt32BE(0x00000000, 8);
  const moof = box('moof', box('traf', box('trun', trunPayload)));
  const mdat = box('mdat', Buffer.from('pixel-bytes'));
  return Buffer.concat([ftyp, moov, moof, mdat]);
}

const realFfmpeg = await import('../../bakery/ffmpeg.mjs');
const mockedFfmpeg = typeof mock.module === 'function';
if (mockedFfmpeg) {
  mock.module(new URL('../../bakery/ffmpeg.mjs', import.meta.url).href, {
    exports: {
      ...realFfmpeg,
      findFfmpeg: async () => 'ffmpeg-fake',
      pickStreamEncoder: async () => ({ encoder: 'libx264', results: [] }),
      openStreamSegmentEncoder: () => {
        let written = 0;
        return {
          write: async () => { written++; },
          finish: async () => ({ bytes: fakeFmp4(written), encodeMs: 1, tailMs: 0 }),
          abort: async () => {},
        };
      },
    },
  });
}

const { StreamProducer } = await import('../../pipelines/frame-stream.mjs');

/** Valid even-dimension 4x4 RGBA PNG (compatible with both pngAlphaBox and real yuv420p ffmpeg fallback) */
const SHOT_PNG = (() => {
  const png = new PNG({ width: 4, height: 4 });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = 255;
    png.data[i + 1] = 255;
    png.data[i + 2] = 255;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
})();

test('denseSegmentRanges returns merged intervals of full-fps (stride === 1) segments only', () => {
  const manifest = {
    segments: {
      0: { stride: 1 },
      1: { stride: 1 },
      2: { stride: 15 },
      3: { stride: 1 },
      4: { stride: 15 },
      5: { stride: 1 },
      6: { stride: 1 },
    },
  };
  assert.deepEqual(readySegmentRanges(manifest), [[0, 6]]);
  assert.deepEqual(denseSegmentRanges(manifest), [[0, 1], [3, 3], [5, 6]]);
  assert.deepEqual(denseSegmentRanges({ segments: { 0: { stride: 15 }, 1: { stride: 15 } } }), []);
  assert.deepEqual(denseSegmentRanges(null), []);
});

test('ReadyIndex preserves & merges denseRanges and lastSegment across addFrames, setLayer, stageByKey, claim, absorb', () => {
  const index = createReadyIndex();
  const seen = [];
  index.subscribe((m) => seen.push(m));
  seen.length = 0;

  index.addFrames({ clipId: 'c1', kind: 'stream', key: 'K1', frames: [[0, 2]], denseRanges: [[0, 0]], lastSegment: 5, originFrame: 30 });
  assert.deepEqual(seen.at(-1), {
    type: 'layer', clipId: 'c1', kind: 'stream', key: 'K1',
    ranges: [[0, 2]], denseRanges: [[0, 0]], lastSegment: 5, originFrame: 30,
  });

  // Same key merges denseRanges and retains lastSegment
  index.addFrames({ clipId: 'c1', kind: 'stream', key: 'K1', frames: [[3, 3]], denseRanges: [[1, 1]], originFrame: 30 });
  assert.deepEqual(seen.at(-1).ranges, [[0, 3]]);
  assert.deepEqual(seen.at(-1).denseRanges, [[0, 1]]);
  assert.equal(seen.at(-1).lastSegment, 5);

  // Key change resets denseRanges along with ranges
  index.addFrames({ clipId: 'c1', kind: 'stream', key: 'K2', frames: [[0, 0]], denseRanges: [], lastSegment: 4, originFrame: 30 });
  assert.deepEqual(seen.at(-1).denseRanges, []);
  assert.equal(seen.at(-1).lastSegment, 4);

  // stageByKey + claim + absorb propagate denseRanges & lastSegment
  const index2 = createReadyIndex();
  index2.stageByKey({ kind: 'stream', key: 'S1', ranges: [[0, 4]], denseRanges: [[0, 1]], lastSegment: 6 });
  assert.equal(index2.claim([{ clipId: 'c2', kind: 'stream', key: 'S1', originFrame: 15 }], 3), 1);
  const claimed = index2.list()[0];
  assert.deepEqual(claimed.denseRanges, [[0, 1]]);
  assert.equal(claimed.lastSegment, 6);

  // absorb detects newly added denseRanges even when ranges itself did not change
  index2.stageByKey({ kind: 'stream', key: 'S1', ranges: [[0, 4]], denseRanges: [[2, 2]], lastSegment: 6 });
  assert.equal(index2.absorb([{ clipId: 'c2', kind: 'stream', key: 'S1', originFrame: 15 }]), 1);
  assert.deepEqual(index2.list()[0].denseRanges, [[0, 2]]);
  assert.equal(index2.absorb([{ clipId: 'c2', kind: 'stream', key: 'S1', originFrame: 15 }]), 0, 'identical state is not re-emitted');
});

test('ReadyHub.publishActive pushes active items and stats to matching sessions, replays in backlog, and clears active on reset', () => {
  const hub = createReadyHub();
  const seenA = [];
  const seenB = [];
  hub.subscribe('sA', (m) => seenA.push(m));
  hub.subscribe('sB', (m) => seenB.push(m));
  hub.adopt('sA', 'E1', 1);
  hub.adopt('sB', 'E2', 1);
  seenA.length = 0;
  seenB.length = 0;

  const activeItem = { clipId: 'clip-1', originFrame: 0, lastFrame: 59, segment: 1, stride: 15, phase: 'capture' };
  const stats = { encoder: 'libx264', msPerFrame: 34, pool: 1, aliveEncoders: 1 };
  const count = hub.publishActive('E1', [activeItem], stats);
  assert.equal(count, 1);
  assert.deepEqual(seenA, [{ type: 'active', items: [activeItem], stats }]);
  assert.deepEqual(seenB, [], 'sessions on other entryKey do not receive active');

  // Late subscriber on sA immediately receives active + stats in backlog after layers
  hub.publish('E1', { clipId: 'clip-1', kind: 'stream', key: 'K1', ranges: [[0, 0]], denseRanges: [], lastSegment: 3, originFrame: 0 });
  const late = [];
  hub.subscribe('sA', (m) => late.push(m));
  assert.deepEqual(late.map((m) => m.type), ['reset', 'layer', 'active']);
  assert.deepEqual(late[2], { type: 'active', items: [activeItem], stats });

  // Passing stats = null keeps previous stats while updating active list
  hub.publishActive('E1', [], null);
  assert.deepEqual(seenA.at(-1), { type: 'active', items: [], stats });

  // Reset clears active items
  hub.publishActive('E1', [activeItem], stats);
  hub.resetOn('E1');
  const afterReset = [];
  hub.subscribe('sA', (m) => afterReset.push(m));
  assert.deepEqual(afterReset.map((m) => m.type), ['reset', 'active']);
  assert.deepEqual(afterReset[1].items, [], 'active list is empty after reset');
  assert.deepEqual(afterReset[1].stats, stats, 'encoder stats retained after reset');
});

test('StreamProducer emits active (reset -> capture -> encode) -> layer (ranges + denseRanges + lastSegment) -> active: []', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-active-stream-'));
  try {
    const hub = createReadyHub();
    const seen = [];
    hub.subscribe('s1', (m) => seen.push(m));
    hub.adopt('s1', 'E1', 1);
    seen.length = 0;

    const pipeline = {
      root,
      ready: hub,
      prerenderPicked: () => true,
      captureCode: () => 'C',
      emptyUrl: () => 'http://127.0.0.1:0/empty',
    };
    const producer = new StreamProducer(pipeline, { env: {} });
    producer.attachRoute();
    producer.entryKey = 'E1';
    const expectedEncoder = await producer.encoder();

    const key = 'a'.repeat(64);
    const spec = {
      streamKey: key,
      topClipId: 'clip-top',
      clipIds: ['clip-a', 'clip-top'],
      kind: 'group',
      plane: 'stage',
      fps: 30,
      originFrame: 0,
      firstFrame: 0,
      lastFrame: 29,
      firstSegment: 0,
      lastSegment: 1,
      offset: { x: 0, y: 0 },
      bound: { x: 0, y: 0, w: 64, h: 64 },
      replay: false,
      members: [],
    };
    const state = {
      spec,
      manifest: producer.freshManifest(spec),
      isolated: { fps: 30, width: 64, height: 64, tracks: [] },
      reserved: new Set(),
      failures: new Map(),
      measured: null,
      measuredSegments: new Set(),
      aliases: new Set(['clip-alias']),
      generation: 1,
      entryKey: 'E1',
    };
    producer.streams.set(key, state);

    const bakery = {
      streamLease: null,
      page: {
        async evaluate(fn) {
          const src = String(fn);
          if (src.includes('__pcTimeline')) return { fps: 30, width: 64, height: 64, duration: 2 };
          if (src.includes('__pcSetT')) return { raf: 0, mut: 0 };
          return undefined;
        },
        async setViewport() {},
        viewport: () => ({ width: 64, height: 64, deviceScaleFactor: 1 }),
      },
      client: { async send() { return {}; } },
      async reset() {},
      async beginFrame(extra = {}) {
        if (extra.screenshot?.format === 'png') return { screenshotData: SHOT_PNG.toString('base64') };
        return {};
      },
      async waitNet() {},
    };

    // Pass 1: sparse segment 0 (stride = 15)
    const taskSparse = { state, segment: 0, stride: 15 };
    const ok1 = await producer.runSegment(bakery, taskSparse);
    assert.equal(ok1, true);
    await taskSparse.job;

    const seq1 = seen.map((m) => (m.type === 'active'
      ? `active:${m.items.map((i) => `${i.segment}:${i.stride}:${i.phase}`).join(',')}`
      : `${m.type}:${JSON.stringify(m.ranges)}:${JSON.stringify(m.denseRanges)}:${m.lastSegment}`));

    assert.equal(seq1[0], 'active:0:15:reset');
    assert.equal(seq1[1], 'active:0:15:capture');
    assert.equal(seq1[2], 'active:0:15:encode');
    // Layer published for topClipId + alias with sparse range [[0,0]] and empty denseRanges []
    const layerIdx = seq1.findIndex((s) => s.startsWith('layer:'));
    assert.ok(layerIdx > 2, `layer emitted after encode: ${JSON.stringify(seq1)}`);
    assert.equal(seq1[layerIdx], 'layer:[[0,0]]:[]:1');
    // Final message clears active list after layer is published
    assert.equal(seq1.at(-1), 'active:');

    const firstActiveMsg = seen[0];
    assert.deepEqual(firstActiveMsg.items[0].groupClipIds, ['clip-a', 'clip-top']);
    assert.deepEqual(firstActiveMsg.items[0].aliases, ['clip-alias']);
    assert.equal(firstActiveMsg.stats.encoder, expectedEncoder);
    assert.equal(typeof seen.at(-1).stats.msPerFrame, 'number');

    // Pass 2: dense segment 0 (stride = 1)
    seen.length = 0;
    const taskDense = { state, segment: 0, stride: 1 };
    const ok2 = await producer.runSegment(bakery, taskDense);
    assert.equal(ok2, true);
    await taskDense.job;

    const denseLayer = seen.find((m) => m.type === 'layer' && m.clipId === 'clip-top');
    assert.ok(denseLayer);
    assert.deepEqual(denseLayer.ranges, [[0, 0]]);
    assert.deepEqual(denseLayer.denseRanges, [[0, 0]]);
    assert.equal(denseLayer.lastSegment, 1);
    assert.deepEqual(seen.at(-1).items, []);

    // Export sink runs must NOT emit active messages
    seen.length = 0;
    const frames = [];
    await producer.runSegment(bakery, { state, segment: 0, stride: 1, exportSink: (f) => frames.push(f) });
    assert.equal(frames.length, 15);
    assert.deepEqual(seen, [], 'exportSink must not publish active prerender messages');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
