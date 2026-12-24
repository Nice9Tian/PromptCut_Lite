/**
 * Regression tests for local embed single-stage prerender & playback
 * (`!ONLINE` + `?embed=yj-studio`, i.e. `liveStage() === true`, `dualStage() === false`).
 *
 * Run: node --experimental-test-module-mocks --test src/editor/embedPrerenderPlayback.test.mjs
 */
import { srcUrl } from "../testing/registerTs.mjs";
import { registerHooks } from "node:module";
import { test, mock, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

globalThis.window = globalThis;
globalThis.document = { documentElement: {} };

const runnerUrl = srcUrl("editor/probeRunner.ts");
const hook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    const source = typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source ?? []).toString("utf8");
    return url === runnerUrl ? { ...loaded, source: source.replaceAll("import.meta.env.DEV", "true") } : loaded;
  },
});

mock.module(srcUrl("editor/costIdentity.ts"), {
  exports: {
    resetClipIdentityCache() {},
    clipIdentityOf: () => ({ identityKeys: {}, frameModes: {}, capabilities: new Map() }),
  },
});

mock.module(srcUrl("render/costDevice.mjs"), {
  exports: {
    costDeviceString: () => "test-device",
    readGpuRenderer: () => "test-gpu",
    resolveGlRoute: () => "perDocument",
  },
});

const planCostCalls = [];
let mockPlan = null;
mock.module(srcUrl("editor/planDispatch.ts"), {
  exports: {
    setPlanCosts(costs, tuning) { planCostCalls.push({ costs, tuning }); },
    mergePlanCosts() {},
    currentPlan: () => mockPlan,
    currentCosts: () => [],
    currentTuning: () => ({ COST_SCALE: 1, STEP_PERCENTILE: 0.9, STEP_MIN_SAMPLES: 16 }),
    sendPlanTo: async () => false,
  },
});

let backStageWaitCalls = 0;
mock.module(srcUrl("editor/stageBridge.ts"), {
  exports: {
    backStage: () => null,
    frontStage: () => null,
    onStageEvent: () => () => {},
    pushProject: async () => {},
    stageCapabilities: () => null,
    whenStageReady: () => {
      backStageWaitCalls++;
      return new Promise(() => {});
    },
  },
});

mock.module(srcUrl("editor/stageJobs.ts"), {
  exports: {
    MAX_PROJECT_RESENDS: 1,
    currentBackJob: () => null,
    renderAbortAction: () => "error",
    runBackJob: async () => { throw new Error("no back stage in embed single-stage"); },
  },
});

mock.module(srcUrl("editor/measureGate.ts"), {
  exports: { measureGateOpen: () => true, whenMeasureGateOpen: async () => {} },
});

const pm = await import(srcUrl("editor/previewMode.ts"));
const runner = await import(runnerUrl);
const feed = await import(srcUrl("editor/snapshotFeed.ts"));
const { applyReadyMessage } = await import(srcUrl("render/snapshotSource.ts"));
const { createPreloadScheduler } = await import(srcUrl("editor/preview/prerenderPreload.ts"));

function withLocation({ search = "", ports } = {}) {
  const loc = {
    protocol: "https:",
    hostname: "portal.example.test",
    host: "portal.example.test",
    origin: "https://portal.example.test",
    pathname: "/yj-studio/promptcut/",
    search,
    hash: "",
  };
  Object.defineProperty(globalThis, "location", { value: loc, configurable: true, writable: true });
  if (ports) globalThis.__PC_STAGE_PORTS__ = ports;
  else delete globalThis.__PC_STAGE_PORTS__;
  return () => {
    delete globalThis.location;
    delete globalThis.__PC_STAGE_PORTS__;
  };
}

const readSrc = (rel) => fs.readFileSync(fileURLToPath(srcUrl(rel)), "utf8");

beforeEach(() => {
  planCostCalls.length = 0;
  backStageWaitCalls = 0;
  mockPlan = null;
  runner.resetProbeRunner();
  runner.setCostBackend(null);
  feed.resetSnapshotFeed();
});

after(() => {
  runner.setCostBackend(null);
  hook.deregister();
});

test("Local embed mode (!ONLINE, ?embed=yj-studio) runs single live same-origin stage without cloud flags", () => {
  const restore = withLocation({ search: "?editor&embed=yj-studio", ports: [5191, 5192] });
  try {
    assert.equal(pm.stageOrigins(), null, "embed mode stays same-origin instead of exposing extra stage ports");
    assert.equal(pm.dualStage(), false, "embed mode mounts only single stage A");
    assert.equal(pm.singleLiveStage(), true, "embed mode renders the live variant on stage A");
    assert.equal(pm.liveStage(), true, "embed mode is a live stage");
    const src = pm.stageSrc("A", { dual: false });
    assert.equal(src, "/yj-studio/promptcut/?stage=1&id=A&preview=stage");
    assert.doesNotMatch(src, /[?&](dual|compact|lowest)=1/);
  } finally {
    restore();
  }

  const restoreLegacy = withLocation({ search: "?editor&embed=yj-studio&preview=legacy", ports: [5191, 5192] });
  try {
    assert.equal(pm.dualStage(), false);
    assert.equal(pm.singleLiveStage(), false);
    assert.equal(pm.liveStage(), false);
  } finally {
    restoreLegacy();
  }

  const restoreDesktop = withLocation({ search: "?editor", ports: [5191, 5192] });
  try {
    assert.equal(pm.dualStage(), true, "desktop dual stage behavior stays unchanged");
    assert.equal(pm.singleLiveStage(), false);
    assert.equal(pm.liveStage(), true);
  } finally {
    restoreDesktop();
  }
});

test("loadPlanCostsOnce populates planDispatch without waiting for a non-existent back stage", async () => {
  const sampleCosts = [{ identityKey: "blur-text@1", device: "desktop", stepMs: 1.2, demoted: false }];
  const sampleTuning = { COST_SCALE: 1, STEP_PERCENTILE: 0.9, STEP_MIN_SAMPLES: 16 };
  runner.setCostBackend({
    load: async () => ({ costs: sampleCosts, tuning: sampleTuning }),
    save: async () => true,
    forwardFrames: false,
  });

  const loaded = await runner.loadPlanCostsOnce();
  assert.deepEqual(loaded.costs, sampleCosts);
  assert.equal(backStageWaitCalls, 0, "must not block on whenStageReady('back') when no back stage exists");
  assert.equal(planCostCalls.length, 1, "setPlanCosts should be invoked once with fetched records");
  assert.deepEqual(planCostCalls[0].costs, sampleCosts);
  assert.deepEqual(planCostCalls[0].tuning, sampleTuning);
});

test("Local embed single-stage uses full-framerate streams (sparseOnly: false) while online single-stage keeps sparseOnly: true", () => {
  const project = {
    id: "embed-proj",
    width: 1920,
    height: 1080,
    fps: 30,
    duration: 4,
    tracks: [
      {
        id: "t1",
        clips: [{ id: "heavy-1", cardId: "heavy-card", start: 0, end: 4, params: {} }],
      },
    ],
  };
  mockPlan = {
    segments: [{ fromSec: 0, toSec: 4, light: new Set(), heavy: new Set(["heavy-1"]) }],
    prerenderSet: new Set(["heavy-1"]),
  };
  applyReadyMessage(feed.currentReadyIndex(), {
    type: "layer",
    clipId: "heavy-1",
    kind: "stream",
    key: "stream-heavy-1",
    originFrame: 0,
    ranges: [[0, 7]],
  });

  // Local embed single-stage: single = true (no back stage), sparseOnly = false (full framerate)
  const embedPlay = feed.planFeed({ project, t: 0.5, playing: true, single: true, sparseOnly: false });
  assert.equal(embedPlay.streamPlanes.length, 1, "ready stream plane is delivered during playback");
  assert.equal(embedPlay.streamPlanes[0].first, undefined, "local embed single-stage must decode full framerate, not first-frame sparse only");

  // Online single-stage (ONLINE): single = true, sparseOnly = true (keeps first-frame sparse only)
  const onlinePlay = feed.planFeed({ project, t: 0.5, playing: true, single: true, sparseOnly: true });
  assert.equal(onlinePlay.streamPlanes.length, 1);
  assert.equal(onlinePlay.streamPlanes[0].first, true, "online single-stage keeps sparseOnly behavior");
});

test("Preview.tsx and ProbeGate.tsx wiring supports local embed single-stage without cloud ONLINE mode", () => {
  const preview = readSrc("editor/Preview.tsx");
  const probeGate = readSrc("editor/ProbeGate.tsx");

  // 1. Local SSE ready-index subscription & preload run for live, and waitForProbe only when dual
  assert.match(
    preview,
    /useEffect\(\(\) => \{\s*if \(!live\) return;\s*syncSnapshotSubscription\(\(\) => \{ void pumpRef\.current\(\); \}\);\s*\}, \[live, project\]\);/,
    "local embed single-stage must subscribe to /api/frames/ready SSE",
  );
  assert.match(
    preview,
    /usePrerenderPreload\(project, \{ enabled: live, idle: !playing && !scrubbing, waitForProbe: dual \}\);/,
    "local embed single-stage must enable prerender preload without waitForProbe deadlock",
  );

  // 2. singleStage (live stage without back stage B) settles layers in place and keeps sparseOnly: false
  assert.match(preview, /const singleStage = live && !dual;/);
  assert.match(preview, /single: singleStageRef\.current, sparseOnly: false/, "pumpFeed/sendSetTime must pass singleStage for single and sparseOnly: false");
  assert.match(preview, /if \(liveRef\.current && opts\.settle && singleStageRef\.current\) void settleLayersAt\(s, sec\);/, "single-stage pause must settle layers in place on stage A");
  assert.match(preview, /void sendPlanTo\("front", \{ force: true \}\);/, "newly handshook front stage must receive dispatch plan even if costs loaded early");

  // 3. ProbeGate disables back-stage probe loop in local single-stage and loads local costs once
  assert.match(probeGate, /const enabled = staged && dualStage\(\);/);
  assert.match(probeGate, /if \(!staged \|\| enabled\) return;\s*void loadPlanCostsOnce\(\);/);

  // 4. C10A ratchet hygiene: no new hardcoded /api/ literals in Preview.tsx or ProbeGate.tsx
  assert.doesNotMatch(probeGate, /["']\/api\//);
  assert.doesNotMatch(preview, /["']\/api\/prerender\/proxy["']/);
});

test("Preload scheduling fires when waitForProbe is false even if back-stage probe never settles", async () => {
  const project = { id: "embed-preload", width: 1920, height: 1080, fps: 30, duration: 2, tracks: [] };
  assert.equal(runner.probeSettledFor(project), false, "without a back stage, probeSettledFor stays false");

  const timers = [];
  let preloadCalls = 0;
  const scheduler = createPreloadScheduler({
    request: async () => {
      preloadCalls++;
      return { status: "ready" };
    },
    setTimer: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      timers.push(entry);
      return entry;
    },
    clearTimer: (t) => { t.cleared = true; },
  });

  // With waitForProbe: true (the old buggy setting), idle && probeSettledFor(project) stays false → no preload
  scheduler.setIdle(true && (!true || runner.probeSettledFor(project)));
  scheduler.edited();
  assert.equal(timers.filter((t) => !t.cleared).length, 0, "waitForProbe: true would deadlock preload without back stage");

  // With waitForProbe: false (embed single-stage fix), idle becomes true → preload is scheduled and sent
  scheduler.setIdle(true && (!false || runner.probeSettledFor(project)));
  scheduler.edited();
  const active = timers.filter((t) => !t.cleared);
  assert.equal(active.length, 1, "waitForProbe: false arms preload debounce timer");
  active[0].fn();
  await Promise.resolve();
  assert.equal(preloadCalls, 1, "preload request fires without waiting for back stage");
  scheduler.dispose();
});
