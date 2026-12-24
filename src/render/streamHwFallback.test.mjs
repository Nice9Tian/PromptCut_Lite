/**
 * Unit tests for `StreamPlayer` WebCodecs `VideoDecoder` hardware acceleration fallback
 * (`src/render/streamPlayer.ts`):
 *   1. `loadInit` pre-checks `VideoDecoder.isConfigSupported` and downgrades `"prefer-hardware"`
 *      to `"no-preference"` up front when unsupported (e.g. 1920x2176 RGB+Alpha stacked streams).
 *   2. When `isConfigSupported` is unavailable or returns `{ supported: true }` yet `configure()`
 *      fails asynchronously via the decoder's `error(e)` callback, the track downgrades to
 *      `"no-preference"`, rebuilds the decoder, and renders frames instead of looping forever.
 *   3. When hardware acceleration is supported, `"prefer-hardware"` is preserved unchanged.
 *
 * Run: node --test src/render/streamHwFallback.test.mjs
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { StreamPlayer, SEGMENT_FRAMES } from "./streamPlayer.ts";
import { buildStreamInit, buildStreamSegment } from "./streamMux.ts";
import { streamSegmentFrameCount, streamSegmentSpan } from "./streamSegments.mjs";

const FPS = 30;
const AVCC = Uint8Array.from([1, 0x64, 0x00, 0x32, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x64, 0x00, 0x32, 0x01, 0x00, 0x03, 0x68, 0xee, 0x3c]);
const INIT_ID = "a".repeat(16);

let now = 1_000_000;
globalThis.__pcRealNow = () => now;
globalThis.__pcRealSetTimeout = (fn, ms = 0) => setTimeout(fn, ms);
globalThis.CSS = { escape: (s) => s };
globalThis.EncodedVideoChunk = class {
  constructor(o) {
    this.type = o.type;
    this.timestamp = o.timestamp;
    this.duration = o.duration;
    this.data = Uint8Array.from(o.data);
  }
};

const sharedGl = { last: null };
globalThis.OffscreenCanvas = class {
  constructor(w, h) { this.width = w; this.height = h; }
  addEventListener() {}
  getContext() {
    return new Proxy({
      getShaderParameter: () => true, getProgramParameter: () => true,
      createShader: () => ({}), createProgram: () => ({}),
      createBuffer: () => ({}), createTexture: () => ({}),
      getAttribLocation: () => 0, getUniformLocation: () => ({}),
      getExtension: () => null, isContextLost: () => false,
      texImage2D: (...a) => { sharedGl.last = a[a.length - 1]; },
    }, { get: (t, k) => (k in t ? t[k] : typeof k === "string" && /^[A-Z_0-9]+$/.test(k) ? 0 : () => {}) });
  }
};

function fakeCanvas() {
  const canvas = {
    draws: [], clears: 0, width: 0, height: 0, isConnected: true,
    parentElement: { getAttribute: (k) => (k === "data-pc-clip" ? "a" : null), querySelector: () => null },
    style: { props: {}, getPropertyValue(k) { return this.props[k] ?? ""; }, setProperty(k, v) { this.props[k] = v; } },
  };
  const ctx = new Proxy({
    drawImage: () => { canvas.draws.push(sharedGl.last); },
    clearRect: () => { canvas.clears++; },
  }, { get: (t, k) => (k in t ? t[k] : () => {}) });
  canvas.getContext = () => ctx;
  return canvas;
}

function makeFrame(timestamp) {
  const handle = () => ({ timestamp, displayHeight: 2176, codedHeight: 2176, close() {}, clone() { return handle(); } });
  return handle();
}

function makeStream() {
  const firstFrame = 0;
  const lastFrame = 29;
  const { originFrame, lastSegment } = streamSegmentSpan(firstFrame, lastFrame);
  const init = buildStreamInit({ width: 1920, height: 2176, fps: FPS, avcC: AVCC });
  const files = new Map();
  const segments = {};
  for (let n = 0; n <= lastSegment; n++) {
    const count = streamSegmentFrameCount(n, originFrame, lastFrame);
    const file = `${n}-s1.m4s`;
    const samples = Array.from({ length: count }, (_, i) => ({ data: Uint8Array.from([0xab, n, i, 1]), isSync: i === 0 }));
    files.set(file, buildStreamSegment({ sequence: n + 1, baseDecodeTime: n * SEGMENT_FRAMES, samples }));
    segments[n] = { init: INIT_ID, file, stride: 1, samples: count };
  }
  const copy = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  const manifest = {
    streamKey: "K-hw", kind: "card", plane: "local", clipIds: ["a"], fps: FPS, segmentFrames: SEGMENT_FRAMES, originFrame,
    bound: { x: 0, y: 0, w: 1920, h: 1080 }, tight: null,
    inits: { [INIT_ID]: { codec: "avc1.640032", width: 1920, height: 2176, rect: { x: 0, y: 0, w: 1920, h: 1080 } } },
    segments,
  };
  return {
    source: {
      manifest: async () => ({ ...manifest, segments: { ...manifest.segments } }),
      init: async () => copy(init),
      segment: async (_key, file) => copy(files.get(file)),
    },
    plane: { clipIds: ["a"], key: "K-hw", ranges: [[0, lastSegment]], originFrame },
  };
}

function createPlayer(stream) {
  const canvas = fakeCanvas();
  const root = {
    querySelector: (sel) => (/^\[data-pc-clip="a"\] > canvas\[data-pc-stream-plane\]$/.test(sel) ? canvas : null),
    contains: (el) => el === canvas,
  };
  const player = new StreamPlayer({ root: () => root, source: stream.source });
  player.setPlanes([stream.plane], FPS);
  return { player, canvas, track: () => player.diag().tracks[0] };
}

async function until(fn, label, rounds = 400) {
  for (let i = 0; i < rounds; i++) {
    if (fn()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

function installFakeDecoder({ isConfigSupported, asyncErrorOnPreferHw = false } = {}) {
  const decoders = [];
  const configured = [];
  const probed = [];

  class FakeVideoDecoder {
    constructor({ output, error }) {
      this.output = output;
      this.error = error;
      this.state = "unconfigured";
      this.queue = [];
      this.draining = false;
      this.rejectedAsync = false;
      decoders.push(this);
    }
    get decodeQueueSize() { return this.queue.length; }
    configure(cfg) {
      configured.push({ ...cfg });
      this.state = "configured";
      if (asyncErrorOnPreferHw && cfg.hardwareAcceleration === "prefer-hardware") {
        this.rejectedAsync = true;
        queueMicrotask(() => {
          if (this.state === "closed") return;
          this.state = "closed";
          this.queue = [];
          this.error(new DOMException(
            "Unsupported configuration. Check isConfigSupported() and separately verify the description (if required) prior to calling configure().",
            "NotSupportedError",
          ));
        });
      }
    }
    reset() { this.state = "unconfigured"; this.queue = []; }
    close() { this.state = "closed"; this.queue = []; }
    decode(chunk) {
      if (this.state !== "configured") throw new Error("not configured");
      if (this.rejectedAsync) return;
      this.queue.push(chunk.timestamp);
      if (!this.draining) {
        this.draining = true;
        const step = () => {
          const ts = this.queue.shift();
          if (ts === undefined || this.state !== "configured") { this.draining = false; return; }
          this.output(makeFrame(ts));
          setImmediate(step);
        };
        setImmediate(step);
      }
    }
  }

  if (isConfigSupported) {
    FakeVideoDecoder.isConfigSupported = async (cfg) => {
      probed.push({ ...cfg });
      return isConfigSupported(cfg);
    };
  }

  globalThis.VideoDecoder = FakeVideoDecoder;
  return { decoders, configured, probed };
}

beforeEach(() => { now = 1_000_000; sharedGl.last = null; });

test("loadInit pre-checks VideoDecoder.isConfigSupported and configures with no-preference when prefer-hardware is unsupported", async () => {
  const spy = installFakeDecoder({
    isConfigSupported: (cfg) => ({ supported: cfg.hardwareAcceleration !== "prefer-hardware" }),
    asyncErrorOnPreferHw: true,
  });
  const h = createPlayer(makeStream());
  try {
    h.player.present(0);
    await until(() => h.track()?.lastDrawn === 0, "frame 0 drawn with no-preference");
    assert.equal(spy.probed.length, 1, "isConfigSupported probed once during loadInit");
    assert.equal(spy.probed[0].hardwareAcceleration, "prefer-hardware");
    assert.equal(spy.configured.length, 1, "configure called once directly with no-preference");
    assert.equal(spy.configured[0].hardwareAcceleration, "no-preference");
    assert.equal(spy.decoders.length, 1, "no throwaway decoder needed");
    assert.equal(h.track().errors, 0, "zero decode errors");
    assert.ok(h.canvas.draws.length >= 1, "frame painted to canvas");
  } finally {
    h.player.stop();
  }
});

test("async VideoDecoder error callback on prefer-hardware downgrades to no-preference and decodes without looping (even if isConfigSupported returned true)", async () => {
  const spy = installFakeDecoder({
    isConfigSupported: () => ({ supported: true }),
    asyncErrorOnPreferHw: true,
  });
  const h = createPlayer(makeStream());
  try {
    h.player.present(0);
    await until(() => h.track()?.lastDrawn === 0, "frame 0 drawn after async fallback");
    assert.deepEqual(
      spy.configured.map((c) => c.hardwareAcceleration),
      ["prefer-hardware", "no-preference"],
      "first attempt used prefer-hardware, async error triggered downgrade to no-preference",
    );
    assert.equal(spy.decoders.length, 2, "recreated decoder once instead of looping");
    assert.equal(h.track().errors, 1, "only the single initial async error was recorded");

    // Advance playback to later frames: stays on no-preference with zero further errors
    h.player.present(5 / FPS);
    await until(() => h.track()?.lastDrawn === 5, "frame 5 drawn cleanly");
    assert.equal(spy.decoders.length, 2, "reuses downgraded decoder for subsequent frames");
    assert.equal(h.track().errors, 1);
  } finally {
    h.player.stop();
  }
});

test("async VideoDecoder error callback also downgrades when VideoDecoder.isConfigSupported is absent", async () => {
  const spy = installFakeDecoder({
    isConfigSupported: null,
    asyncErrorOnPreferHw: true,
  });
  const h = createPlayer(makeStream());
  try {
    h.player.present(0);
    await until(() => h.track()?.lastDrawn === 0, "frame 0 drawn after async fallback without isConfigSupported");
    assert.deepEqual(spy.configured.map((c) => c.hardwareAcceleration), ["prefer-hardware", "no-preference"]);
    assert.equal(spy.decoders.length, 2);
    assert.equal(h.track().errors, 1);
  } finally {
    h.player.stop();
  }
});

test("prefer-hardware is preserved when supported and decoding succeeds", async () => {
  const spy = installFakeDecoder({
    isConfigSupported: () => ({ supported: true }),
    asyncErrorOnPreferHw: false,
  });
  const h = createPlayer(makeStream());
  try {
    h.player.present(0);
    await until(() => h.track()?.lastDrawn === 0, "frame 0 drawn with prefer-hardware");
    assert.deepEqual(spy.configured.map((c) => c.hardwareAcceleration), ["prefer-hardware"]);
    assert.equal(spy.decoders.length, 1);
    assert.equal(h.track().errors, 0);
  } finally {
    h.player.stop();
  }
});
