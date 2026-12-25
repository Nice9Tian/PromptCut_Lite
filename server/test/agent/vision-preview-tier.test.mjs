/**
 * Issue #79 Phase 3: lightweight `see_frames` preview-tier defaults, keyframe subsampling,
 * `postFrame` `maxEdge` downscaling, `quality` forwarding without breaking omitted-quality payloads,
 * and bounded `screenshotTimeoutMs` propagation.
 *
 * Run: node --test server/test/agent/vision-preview-tier.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { createServer as createVite } from 'vite';
import {
  FULL_MAX_EDGE,
  FULL_MAX_FRAMES,
  FULL_SCREENSHOT_TIMEOUT_MS,
  PREVIEW_MAX_EDGE,
  PREVIEW_MAX_KEYFRAMES,
  PREVIEW_SCREENSHOT_TIMEOUT_MS,
  normalizeVisionQuality,
  selectVisionTimes,
} from '../../vision/preview-tier.mjs';
import { MAX_EDGE, PREVIEW_MAX_EDGE as POST_PREVIEW_MAX_EDGE, postFrame } from '../../lib/png-post.mjs';
import { tools, toolGroups } from '../../lib/mcp-tools.mjs';
import { createAgentExecutor } from '../../agent/agent-exec.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-vision-preview-'));
let vitePromise = null;

function vite() {
  vitePromise ??= createVite({
    configFile: false,
    root: ROOT,
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  return vitePromise;
}

test.after(async () => {
  if (vitePromise) await (await vitePromise).close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

function makeSolidPng(width, height, [r, g, b, a] = [40, 120, 220, 255]) {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = r;
    png.data[i + 1] = g;
    png.data[i + 2] = b;
    png.data[i + 3] = a;
  }
  return PNG.sync.write(png);
}

test('VP-1 preview-tier constants, normalizeVisionQuality, and keyframe subsampling', () => {
  assert.equal(PREVIEW_MAX_EDGE, 384);
  assert.equal(POST_PREVIEW_MAX_EDGE, 384);
  assert.equal(FULL_MAX_EDGE, 768);
  assert.equal(MAX_EDGE, 768);
  assert.equal(PREVIEW_MAX_KEYFRAMES, 4);
  assert.equal(FULL_MAX_FRAMES, 10);
  assert.equal(PREVIEW_SCREENSHOT_TIMEOUT_MS, 15_000);
  assert.equal(FULL_SCREENSHOT_TIMEOUT_MS, 20_000);

  assert.equal(normalizeVisionQuality(undefined), 'preview');
  assert.equal(normalizeVisionQuality(null), 'preview');
  assert.equal(normalizeVisionQuality('preview'), 'preview');
  assert.equal(normalizeVisionQuality('full'), 'full');
  assert.throws(() => normalizeVisionQuality('ultra'), /quality must be "preview" or "full"/);
  assert.throws(() => normalizeVisionQuality(123), /quality must be "preview" or "full"/);

  // <= 4 timestamps in preview mode: no subsampling
  assert.deepEqual(selectVisionTimes([0, 1, 2, 3], 'preview'), {
    times: [0, 1, 2, 3],
    subsampled: false,
    requestedCount: 4,
  });

  // > 4 timestamps in preview mode: 4 evenly spaced keyframes preserving first, interior, and last
  const sampled10 = selectVisionTimes([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 'preview');
  assert.deepEqual(sampled10, {
    times: [0, 3, 6, 9],
    subsampled: true,
    requestedCount: 10,
  });

  const sampled7 = selectVisionTimes([0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5], 'preview');
  assert.deepEqual(sampled7, {
    times: [0.5, 2.5, 4.5, 6.5],
    subsampled: true,
    requestedCount: 7,
  });

  // Full mode keeps up to 10 without subsampling
  const full12 = selectVisionTimes([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 'full');
  assert.deepEqual(full12, {
    times: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    subsampled: false,
    requestedCount: 10,
  });

  // Tool schema exposes quality enum
  const seeFramesTool = tools.find((t) => t.name === 'see_frames');
  assert.deepEqual(seeFramesTool.inputSchema.properties.quality.enum, ['preview', 'full']);
});

test('VP-2 postFrame respects maxEdge: 384px for preview tier vs 768px default/full tier', async () => {
  const input = path.join(TMP, 'frame-1080p.png');
  const outPreview = path.join(TMP, 'frame-preview.png');
  const outFull = path.join(TMP, 'frame-full.png');
  fs.writeFileSync(input, makeSolidPng(1920, 1080));

  const p = await postFrame({ cards: input, layers: [], out: outPreview, shrink: true, maxEdge: PREVIEW_MAX_EDGE });
  assert.deepEqual([p.width, p.height], [384, 216]);
  const decodedPreview = PNG.sync.read(fs.readFileSync(outPreview));
  assert.deepEqual([decodedPreview.width, decodedPreview.height], [384, 216]);

  const f = await postFrame({ cards: input, layers: [], out: outFull, shrink: true, maxEdge: FULL_MAX_EDGE });
  assert.deepEqual([f.width, f.height], [768, 432]);
  const decodedFull = PNG.sync.read(fs.readFileSync(outFull));
  assert.deepEqual([decodedFull.width, decodedFull.height], [768, 432]);
});

test('VP-3 agent-exec see_frames forwards explicit quality, omits quality when unset, and rejects invalid quality', async () => {
  const project = {
    version: 1,
    id: 'p-vp',
    name: 'Preview Test',
    width: 1920,
    height: 1080,
    fps: 30,
    duration: 10,
    tracks: [{ id: 't1', name: 'T1', clips: [] }],
    media: [],
  };
  const replica = { project, rev: 1, hasBody: true, waitRev: async () => {}, offer: () => {} };
  const link = { projectId: 'p-vp', replica, ready: async () => {}, conversation: () => ({ request: async () => ({ type: 'project.op.ok', rev: 2 }) }) };
  const posts = [];
  const executor = createAgentExecutor({
    link,
    loadHost: async () => ({}),
    toolGroups,
    prerenderPost: async (pathname, body) => {
      posts.push({ pathname, body });
      if (pathname === '/api/vision/snapshot') {
        if (Array.isArray(body.times)) {
          return {
            ok: true,
            quality: body.quality ?? 'preview',
            frames: body.times.map((t) => ({ t, width: 384, height: 216 })),
            note: 'multi',
            __images: [],
          };
        }
        return { ok: true, quality: body.quality ?? 'preview', t: body.t ?? 0, width: 384, height: 216, note: 'single' };
      }
      return { ok: true };
    },
  });
  const def = tools.find((t) => t.name === 'see_frames');

  // Omitted quality: body does NOT carry a quality property (backward-compatible with existing tests)
  const rDefault = await executor.execute('see_frames', { source: 'timeline', t: 1.5 }, 'conv-1', def, {});
  assert.equal('quality' in posts[0].body, false);
  assert.equal(rDefault.quality, 'preview');

  // Explicit quality: "full"
  const rFull = await executor.execute('see_frames', { source: 'timeline', times: [0, 2, 4, 6, 8], quality: 'full' }, 'conv-1', def, {});
  assert.equal(posts[1].body.quality, 'full');
  assert.equal(rFull.quality, 'full');

  // Explicit quality: "preview"
  const rPrev = await executor.execute('see_frames', { source: 'timeline', t: 2, quality: 'preview' }, 'conv-1', def, {});
  assert.equal(posts[2].body.quality, 'preview');
  assert.equal(rPrev.quality, 'preview');

  // Invalid quality throws before calling prerender
  const before = posts.length;
  await assert.rejects(() => executor.execute('see_frames', { source: 'timeline', t: 1, quality: 'draft' }, 'conv-1', def, {}), /quality must be "preview" or "full"/);
  assert.equal(posts.length, before);
});

test('VP-4 renderFrames threads maxEdge and screenshotTimeoutMs into runner job opts and post items', async () => {
  const v = await vite();
  const { renderFrames } = await v.ssrLoadModule('/server/vision/render.ts');
  const seen = [];
  const project = { width: 1920, height: 1080, fps: 30, duration: 5, tracks: [], media: [] };
  const notes = [];
  const outMap = await renderFrames(
    ROOT,
    'http://127.0.0.1:5190',
    project,
    [1.0],
    notes,
    1,
    {
      post: { shrink: true, maxEdge: PREVIEW_MAX_EDGE },
      screenshotTimeoutMs: PREVIEW_SCREENSHOT_TIMEOUT_MS,
      runner: async (job) => {
        const postItems = await job.post();
        seen.push({ opts: job.opts, postItems });
        // Write a tiny valid PNG to the expected post output path so renderFrames can read it back
        fs.mkdirSync(path.dirname(postItems[0].out), { recursive: true });
        fs.writeFileSync(postItems[0].out, makeSolidPng(384, 216));
        return [{ width: 384, height: 216 }];
      },
    },
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].opts.screenshotTimeoutMs, PREVIEW_SCREENSHOT_TIMEOUT_MS);
  assert.equal(seen[0].postItems[0].maxEdge, PREVIEW_MAX_EDGE);
  assert.equal(seen[0].postItems[0].shrink, true);
  assert.equal(outMap.get(30)?.width, 384);
  assert.equal(outMap.get(30)?.height, 216);
});
