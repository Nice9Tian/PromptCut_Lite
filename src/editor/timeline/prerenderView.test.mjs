/**
 * Unit tests for timeline in-place "Prerender view" calculations and pipeline stage diagnostics.
 * Covers:
 * - Single heavy card (unloaded, sparse Pass 1, mixed sparse + dense Pass 2, full dense, active neon frame)
 * - Multi-track group stream (`groupClipIds`) shared layer & active frame synchronization + summary deduplication
 * - Nested cut segment (`clip.cutId`) flattened via `flatPlanProject` back onto parent timeline clip
 * - Live direct-render clips (media / light card / cut with only light cards)
 * - All 7 pipeline stages in `resolvePipelineStage` / `computeTimelinePrerenderSummary`
 * - `applyReadyMessage` & `prerenderViewStore` SSE message handling
 *
 * Run: node --test src/editor/timeline/prerenderView.test.mjs
 */
import { srcUrl } from "../../testing/registerTs.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const { applyReadyMessage } = await import(srcUrl("render/snapshotSource.ts"));
const {
  applyPrerenderReadyMessage,
  computeClipPrerenderState,
  computeTimelinePrerenderSummary,
  getPrerenderSnapshot,
  resetPrerenderViewStore,
  resolvePipelineStage,
  setPreloadState,
} = await import(srcUrl("editor/timeline/prerenderViewStore.ts"));

const baseProject = (overrides = {}) => ({
  id: "proj-1",
  name: "Test",
  fps: 30,
  width: 1920,
  height: 1080,
  duration: 10,
  media: [{ id: "m1", name: "vid.mp4", kind: "video", duration: 10 }],
  tracks: [],
  ...overrides,
});

const basePreload = (overrides = {}) => ({
  enabled: true,
  idle: true,
  waitForProbe: false,
  probeSettled: true,
  inFlight: false,
  status: "ready",
  ...overrides,
});

test("single heavy card: unloaded -> sparse -> mixed sparse/dense -> full dense + active segment bounds", () => {
  const clip = { id: "heavy-1", cardId: "big-fx", start: 1, end: 3 }; // frames 30..89 => 4 segments (0..3), 0.5s each
  const project = baseProject({ tracks: [{ id: "t1", name: "T1", clips: [clip] }] });
  const plan = { segments: [], prerenderSet: new Set(["heavy-1"]) };

  // 1. No layer yet: 0/4 segments loaded, active segment #0 (1.0s .. 1.5s) in Pass 1 capture
  const emptyReady = new Map();
  const active0 = [{ clipId: "heavy-1", originFrame: 30, lastFrame: 89, segment: 0, stride: 15, phase: "capture" }];
  const s0 = computeClipPrerenderState(project, clip, plan, emptyReady, active0);
  assert.equal(s0.mode, "heavy");
  assert.equal(s0.totalSegments, 4);
  assert.equal(s0.denseSegments, 0);
  assert.equal(s0.readySegments, 0);
  assert.deepEqual(s0.denseIntervals, []);
  assert.deepEqual(s0.sparseIntervals, []);
  assert.equal(s0.activeIntervals.length, 1);
  assert.equal(s0.activeIntervals[0].startSec, 1);
  assert.equal(s0.activeIntervals[0].endSec, 1.5);
  assert.equal(s0.activeIntervals[0].phase, "capture");

  // 2. Layer arrives with Pass 1 sparse on segments 0..2, Pass 2 dense on segment 0 only
  const ready = new Map();
  applyReadyMessage(ready, {
    type: "layer",
    clipId: "heavy-1",
    kind: "stream",
    key: "S-heavy-1",
    originFrame: 30,
    lastSegment: 3,
    ranges: [[0, 2]],
    denseRanges: [[0, 0]],
  });
  const active1 = [{ clipId: "heavy-1", originFrame: 30, lastFrame: 89, segment: 1, stride: 1, phase: "encode" }];
  const s1 = computeClipPrerenderState(project, clip, plan, ready, active1);
  assert.equal(s1.totalSegments, 4);
  assert.equal(s1.readySegments, 3);
  assert.equal(s1.denseSegments, 1);
  assert.deepEqual(s1.denseIntervals, [{ startSec: 1, endSec: 1.5 }]);
  assert.deepEqual(s1.sparseIntervals, [{ startSec: 1.5, endSec: 2.5 }]);
  assert.equal(s1.activeIntervals[0].startSec, 1.5);
  assert.equal(s1.activeIntervals[0].endSec, 2);
  assert.equal(s1.activeIntervals[0].phase, "encode");

  // 3. All 4 segments full-fps dense ready
  applyReadyMessage(ready, {
    type: "layer",
    clipId: "heavy-1",
    kind: "stream",
    key: "S-heavy-1",
    originFrame: 30,
    lastSegment: 3,
    ranges: [[0, 3]],
    denseRanges: [[0, 3]],
  });
  const s2 = computeClipPrerenderState(project, clip, plan, ready, []);
  assert.equal(s2.denseSegments, 4);
  assert.equal(s2.readySegments, 4);
  assert.deepEqual(s2.denseIntervals, [{ startSec: 1, endSec: 3 }]);
  assert.deepEqual(s2.sparseIntervals, []);
  assert.deepEqual(s2.activeIntervals, []);
});

test("group stream (groupClipIds): syncs loaded & active neon frame across member clips and deduplicates summary count", () => {
  const clipA = { id: "g-a", cardId: "fx-a", start: 0, end: 2 }; // frames 0..59 (segs 0..3)
  const clipB = { id: "g-b", cardId: "fx-b", start: 1, end: 3 }; // frames 30..89 (segs 2..5)
  const project = baseProject({
    tracks: [
      { id: "t1", name: "Top", clips: [clipB] },
      { id: "t2", name: "Bot", clips: [clipA] },
    ],
  });
  const plan = { segments: [], prerenderSet: new Set(["g-a", "g-b"]) };
  const ready = new Map();
  // Group stream hangs on top clip "g-b", originFrame = 0, lastSegment = 5 (6 total segments: 0..5)
  applyReadyMessage(ready, {
    type: "layer",
    clipId: "g-b",
    kind: "stream",
    key: "S-group",
    groupClipIds: ["g-a", "g-b"],
    originFrame: 0,
    lastSegment: 5,
    ranges: [[0, 3]],
    denseRanges: [[0, 2]],
  });
  // Active segment #3 (1.5s .. 2.0s) overlaps BOTH clipA (0..2s) and clipB (1..3s)
  const active = [{ clipId: "g-b", groupClipIds: ["g-a", "g-b"], originFrame: 0, lastFrame: 89, segment: 3, stride: 1, phase: "capture" }];

  const stA = computeClipPrerenderState(project, clipA, plan, ready, active);
  assert.equal(stA.mode, "heavy");
  assert.equal(stA.totalSegments, 4);
  assert.equal(stA.denseSegments, 3); // segs 0, 1, 2
  assert.equal(stA.readySegments, 4); // segs 0, 1, 2, 3
  assert.deepEqual(stA.denseIntervals, [{ startSec: 0, endSec: 1.5 }]);
  assert.deepEqual(stA.sparseIntervals, [{ startSec: 1.5, endSec: 2 }]);
  assert.equal(stA.activeIntervals.length, 1);
  assert.equal(stA.activeIntervals[0].startSec, 1.5);
  assert.equal(stA.activeIntervals[0].endSec, 2);

  const stB = computeClipPrerenderState(project, clipB, plan, ready, active);
  assert.equal(stB.mode, "heavy");
  assert.equal(stB.totalSegments, 4); // segs 2..5
  assert.equal(stB.denseSegments, 1); // seg 2
  assert.equal(stB.readySegments, 2); // segs 2, 3
  assert.deepEqual(stB.denseIntervals, [{ startSec: 1, endSec: 1.5 }]);
  assert.deepEqual(stB.sparseIntervals, [{ startSec: 1.5, endSec: 2 }]);
  assert.equal(stB.activeIntervals.length, 1);
  assert.equal(stB.activeIntervals[0].startSec, 1.5);
  assert.equal(stB.activeIntervals[0].endSec, 2);

  // Project-wide summary counts the shared group stream once (6 segments, not 8)
  const summary = computeTimelinePrerenderSummary(project, plan, ready, active, basePreload(), null);
  assert.equal(summary.totalSegments, 6);
  assert.equal(summary.denseSegments, 3);
  assert.equal(summary.readySegments, 4);
  assert.equal(summary.percent, 50);
  assert.equal(summary.stage, "pass2-dense");
});

test("nested cutId segment maps flattened heavy child intervals back onto parent cut clip", () => {
  const cutSegHeavy = { id: "seg-1", cutId: "cut-sub", start: 2, end: 6, cutOffset: 1 };
  const cutSegLight = { id: "seg-2", cutId: "cut-light", start: 6, end: 8, cutOffset: 0 };
  const project = baseProject({
    activeCutId: "cut-main",
    tracks: [{ id: "t1", name: "Main", clips: [cutSegHeavy, cutSegLight] }],
    cuts: [
      { id: "cut-main", name: "Main", tracks: [] },
      {
        id: "cut-sub",
        name: "Sub",
        duration: 10,
        tracks: [{
          id: "st1",
          name: "Inner",
          clips: [
            // Inner time 1..3s with seg start=2, cutOffset=1 => parent time 2..4s (frames 60..119, 4 segments)
            { id: "inner-heavy", cardId: "heavy-card", start: 1, end: 3 },
          ],
        }],
      },
      {
        id: "cut-light",
        name: "LightSub",
        duration: 5,
        tracks: [{
          id: "lt1",
          name: "LightInner",
          clips: [{ id: "inner-light", cardId: "light-card", start: 0, end: 2 }],
        }],
      },
    ],
  });

  const flatId = "seg-1~inner-heavy";
  const plan = { segments: [], prerenderSet: new Set([flatId]) };
  const ready = new Map();
  applyReadyMessage(ready, {
    type: "layer",
    clipId: flatId,
    kind: "stream",
    key: "S-flat",
    originFrame: 60,
    lastSegment: 3,
    ranges: [[0, 1]],
    denseRanges: [[0, 0]],
  });
  const active = [{ clipId: flatId, originFrame: 60, lastFrame: 119, segment: 2, stride: 15, phase: "reset" }];

  const stHeavy = computeClipPrerenderState(project, cutSegHeavy, plan, ready, active);
  assert.equal(stHeavy.mode, "heavy");
  assert.equal(stHeavy.totalSegments, 4);
  assert.equal(stHeavy.denseSegments, 1);
  assert.equal(stHeavy.readySegments, 2);
  assert.deepEqual(stHeavy.denseIntervals, [{ startSec: 2, endSec: 2.5 }]);
  assert.deepEqual(stHeavy.sparseIntervals, [{ startSec: 2.5, endSec: 3 }]);
  assert.equal(stHeavy.activeIntervals.length, 1);
  assert.equal(stHeavy.activeIntervals[0].startSec, 3);
  assert.equal(stHeavy.activeIntervals[0].endSec, 3.5);
  assert.equal(stHeavy.activeIntervals[0].phase, "reset");

  const stLight = computeClipPrerenderState(project, cutSegLight, plan, ready, active);
  assert.equal(stLight.mode, "live", "cut segment with no heavy children stays live");
});

test("media clips and light cards stay live direct-render and never enter unloaded heavy mode", () => {
  const mediaClip = { id: "clip-vid", mediaId: "m1", start: 0, end: 5 };
  const lightCard = { id: "clip-title", cardId: "simple-text", start: 0, end: 3 };
  const project = baseProject({ tracks: [{ id: "t1", name: "T1", clips: [mediaClip, lightCard] }] });
  const plan = { segments: [], prerenderSet: new Set() };

  const stMedia = computeClipPrerenderState(project, mediaClip, plan, new Map(), []);
  const stLight = computeClipPrerenderState(project, lightCard, plan, new Map(), []);
  assert.equal(stMedia.mode, "live");
  assert.equal(stLight.mode, "live");

  const summary = computeTimelinePrerenderSummary(project, plan, new Map(), [], basePreload(), null);
  assert.equal(summary.stage, "all-live");
  assert.equal(summary.totalSegments, 0);
  assert.equal(summary.percent, null);
});

test("resolvePipelineStage covers all 7 diagnostic stages accurately", () => {
  assert.equal(
    resolvePipelineStage({ totalSegments: 0, denseSegments: 0, readySegments: 0, readyStreamLayers: 0, activeItems: [], preload: basePreload() }),
    "all-live",
  );
  assert.equal(
    resolvePipelineStage({ totalSegments: 10, denseSegments: 0, readySegments: 0, readyStreamLayers: 0, activeItems: [], preload: basePreload({ waitForProbe: true, probeSettled: false }) }),
    "waiting-probe",
  );
  assert.equal(
    resolvePipelineStage({ totalSegments: 10, denseSegments: 4, readySegments: 10, readyStreamLayers: 1, activeItems: [], preload: basePreload({ idle: false }) }),
    "paused",
  );
  assert.equal(
    resolvePipelineStage({ totalSegments: 10, denseSegments: 0, readySegments: 0, readyStreamLayers: 0, activeItems: [], preload: basePreload({ inFlight: true, status: null }) }),
    "syncing",
  );
  assert.equal(
    resolvePipelineStage({
      totalSegments: 10, denseSegments: 0, readySegments: 3, readyStreamLayers: 1,
      activeItems: [{ clipId: "c1", originFrame: 0, segment: 3, stride: 15, phase: "capture" }],
      preload: basePreload(),
    }),
    "pass1-sparse",
  );
  assert.equal(
    resolvePipelineStage({
      totalSegments: 10, denseSegments: 4, readySegments: 10, readyStreamLayers: 1,
      activeItems: [{ clipId: "c1", originFrame: 0, segment: 4, stride: 1, phase: "encode" }],
      preload: basePreload(),
    }),
    "pass2-dense",
  );
  assert.equal(
    resolvePipelineStage({ totalSegments: 10, denseSegments: 10, readySegments: 10, readyStreamLayers: 1, activeItems: [], preload: basePreload() }),
    "all-ready",
  );
});

test("applyReadyMessage ignores active messages without corrupting ReadyIndex; store syncs active & stats", () => {
  resetPrerenderViewStore();
  const idx = new Map();
  applyReadyMessage(idx, {
    type: "layer", clipId: "c1", kind: "stream", key: "K1", originFrame: 0, lastSegment: 2,
    ranges: [[0, 1]], denseRanges: [[0, 0]],
  });
  applyReadyMessage(idx, {
    type: "active",
    items: [{ clipId: "c1", originFrame: 0, segment: 1, stride: 1, phase: "encode" }],
    stats: { encoder: "libx264", msPerFrame: 38, pool: 1, aliveEncoders: 1 },
  });
  assert.equal(idx.get("c1")?.get("stream")?.lastSegment, 2);
  assert.deepEqual(idx.get("c1")?.get("stream")?.denseRanges, [[0, 0]]);

  setPreloadState({ enabled: true, idle: true });
  applyPrerenderReadyMessage({
    type: "active",
    items: [{ clipId: "c1", originFrame: 0, segment: 1, stride: 1, phase: "encode" }],
    stats: { encoder: "libx264", msPerFrame: 38, pool: 1, aliveEncoders: 1 },
  });
  const snap = getPrerenderSnapshot();
  assert.equal(snap.activeItems.length, 1);
  assert.equal(snap.stats?.encoder, "libx264");
  assert.equal(snap.stats?.msPerFrame, 38);

  applyPrerenderReadyMessage({ type: "reset", localRev: 2 });
  assert.equal(getPrerenderSnapshot().activeItems.length, 0);
  assert.equal(getPrerenderSnapshot().stats?.encoder, "libx264");

  applyPrerenderReadyMessage(null);
  assert.equal(getPrerenderSnapshot().stats, null);
  resetPrerenderViewStore();
});
