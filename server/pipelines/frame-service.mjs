import path from "node:path";
import { captureCode, frameCode } from "../lib/frame-code.mjs";
import { FramePipeline } from "./frame-pipeline.mjs";
import { isPrerender } from "../lib/render-role.mjs";
import { prerenderModeOf, modeServesPrerender } from "../lib/prerender-mode.mjs";
import { latestPlayhead } from "./mirror-service.mjs";
import { mediaSourceOf } from "../vision/ffmpeg-frames.ts";
import { renderProject } from "../lib/render-project.mjs";
import { createCardCodeIndex } from "../lib/card-code.mjs";
import { cardCodeIdentityOf, onCardSourceChange } from "../lib/card-overrides.mjs";
import { storageDataDir, storageFor } from "./frame-library-storage.mjs";

/**
 * Prerender mode of this process (`prerender-mode.mjs`; `PROMPTCUT_PRERENDER_MODE`, passed when
 * spawned by the editor process). Only meaningful in prerender processes; the editor process
 * is always `full` (its pipeline has `interactive: false`, and lacks these lanes to begin with).
 */
export const prerenderMode = isPrerender ? prerenderModeOf(process.env) : "full";
/** Whether this process performs prerendering: `agent` mode does not: does not start render nodes, does not create push queues, and `/preload` returns `skipped` */
export const servesPrerender = modeServesPrerender(prerenderMode);

export const services = new Map();

/**
 * Card code identity (c66-host-cards, `server/lib/card-code.mjs`): one per root. The algorithm is
 * injected by the card plugin (`setCardIdentifier`), and the entire table is cleared whenever card
 * source code changes (after Vite has invalidated the module). The whole-scene key, queue
 * splitting's `requires.cardSources`, and node `cardSourceVersions` are all retrieved from here.
 */
const cardCodes = new Map();
export function cardCode(root) {
  let index = cardCodes.get(root);
  if (!index) {
    index = createCardCodeIndex({ identityOf: (cardId) => cardCodeIdentityOf(cardId) });
    cardCodes.set(root, index);
  }
  return index;
}
onCardSourceChange(() => { for (const index of cardCodes.values()) index.invalidate(); });

/** Export directory and frame store directory (`PROMPTCUT_EXPORT_DIR`, default `<root>/out` in dev) */
export const exportRoot = (root) => process.env.PROMPTCUT_EXPORT_DIR || path.join(root, "out");
export const libraryRoot = (root) => path.join(exportRoot(root), "frame-library");

const storageLog = (event, fields = {}) => {
  try { console.info("[storage]", event, JSON.stringify(fields)); } catch { console.info("[storage]", event); }
};

/**
 * Frame store usage index, cap, and eviction (storage footprint plan part B,
 * `frame-library-storage.mjs`). **Created only in the prerender process**: the editor process
 * pipeline barely writes to the frame store and forwards `/api/storage*` as is.
 * `PROMPTCUT_STORAGE_EVICT=0` only records and measures without deleting;
 * `PROMPTCUT_TEST_STORAGE_MIN_CAP` (bytes) is for testing and probes only, lowering the
 * user-configurable lower limit.
 */
export function storageOf(root) {
  const testMin = Number(process.env.PROMPTCUT_TEST_STORAGE_MIN_CAP);
  return storageFor({
    root: libraryRoot(root),
    dataDir: storageDataDir(root),
    ...(Number.isSafeInteger(testMin) && testMin > 0 ? { minCapBytes: testMin } : {}),
    evict: process.env.PROMPTCUT_STORAGE_EVICT !== "0",
    log: storageLog,
  });
}

const createdHooks = [];

/**
 * Register a lifecycle hook invoked right after `frameService(root, origin)` instantiates a new
 * `FramePipeline` (used by `vite-plugin-frames.ts` to start artifact push and queue nodes without
 * introducing a reverse dependency from `server/pipelines/` back into `server/vite-plugins/`).
 */
export function onFrameServiceCreated(hook) {
  if (typeof hook === "function" && !createdHooks.includes(hook)) createdHooks.push(hook);
}

export function frameService(root, origin) {
  root = path.resolve(root);
  let service = services.get(root);
  if (!service) {
    service = new FramePipeline({
      root: libraryRoot(root),
      origin: () => origin,
      code: () => frameCode(root),
      captureCode: () => captureCode(root),
      // c66-host-cards: Global code version does not include user cards or the overlay layer; identities
      // of custom cards used in this version are computed separately (whole scene key, `requires.cardSources`)
      cardSources: (project) => cardCode(root).projectVersions(project),
      // Cost records and adjustable coefficients share the same root as `vite-plugin-costs` (the frame
      // store directory is not their home)
      dataRoot: root,
      /*
       * D5 `interactive` (R7 atomic switch flipped the editor process side).
       *
       * **Prerender process `true`**: The warm pool is here, renamed to `streamPool`, used for G segments
       * and C2 anchor frames; the legacy server scheduler (`acquireUser` / `updatePlayback`) for
       * `?preview=legacy` also stays here: legacy pages send `user` / `playback` lanes just as they do
       * today, but targeting the prerender origin (the default `target` for `frameClient` is already
       * `"prerender"`), and the server reads no extra toggle.
       *
       * **Editor process `false`**: No longer maintains that pair of headless Chromes. The `user` /
       * `playback` lanes immediately return `USE_PRERENDER` without entering `acquireUser`, and neither
       * `prewarmUser` is called. Page-side warm rendering is the visible stage iframe, not the same thing
       * as the Node-side warm pool (second-to-last item of general rules).
       */
      interactive: isPrerender,
      /** Prerender process mode (`user` / `agent` / `full`, see `prerender-mode.mjs`) */
      mode: prerenderMode,
      /** C4: `wanted` is read from mirror service */
      playhead: () => latestPlayhead(),
      /**
       * Address to send HEAD to the asset service when stamping assets without content hash (base URL
       * determined by `asset-client.ts`, does not read asset catalog)
       */
      mediaUrl: (m) => mediaSourceOf(m),
    });
    services.set(root, service);
    /*
     * Storage footprint: prerender process pipeline connects to the frame store usage index (records
     * usage during preload, determines "open" projects by its sessions)
     */
    if (isPrerender) storageOf(root).attachPipeline(service);
    /*
     * R8: The read port for track stream segments is mounted on `/api/frames/*` below; producers only
     * start work and emit `stream` layers after the read port is attached (`StreamProducer.routeAttached`).
     * The editor process (`interactive: false`) has no producers; this is a no-op here.
     */
    service.streamProducer()?.attachRoute();
    /*
     * F5: When the prerender process starts up, it first scans the disk to rebuild "key → interval".
     * Attached only to keys without emitting `layer`: `clipId` can only be reverse-looked up after
     * the project is ready and the card plan is recomputed (`adoptCardPlan`).
     */
    void service.rescanSnapshots().catch(() => {});
    for (const hook of createdHooks) hook(root, origin, service);
  }
  return service;
}

export { renderProject };
