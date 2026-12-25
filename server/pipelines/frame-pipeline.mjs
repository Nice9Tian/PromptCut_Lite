import fs from 'node:fs/promises';
import path from 'node:path';
import { frameIdentity } from '../lib/frame-identity.mjs';
import { cardEntryCode } from '../lib/card-code.mjs';
import { packFrames, unpackFrameArchive, createFrameArchive, unpackFrameCache } from '../lib/frame-archive.mjs';
import { MovFrameStore } from './frame-mov.mjs';
import { sweepFrameLibrary } from '../lib/storage-leftovers.mjs';
import { CardFrameCache } from './card-cache.mjs';
import { createReadyHub, DEFAULT_READY_SESSION } from './ready-index.mjs';
import { createMediaStamper } from '../lib/media-stamp.mjs';
import { STREAM_POOL_DEFAULT, STREAM_POOL_MAX } from './frame-stream.mjs';
import { createCardLockStore, CARD_LOCK_IDLE_MS } from './card-lock.mjs';
import { expandProject } from '../render-node/expand.mjs';
import { PRERENDER_MODE, parsePrerenderMode, lanesOfMode } from '../lib/prerender-mode.mjs';
import { AGENT_GRACE_MS, NO_PLAYHEAD } from './frame-pipeline/layout.mjs';
import { layoutMethods } from './frame-pipeline/layout.mjs';
import { schedulerMethods } from './frame-pipeline/scheduler.mjs';
import { captureMethods } from './frame-pipeline/capture.mjs';
import { snapshotMethods } from './frame-pipeline/snapshots.mjs';
import { adoptionMethods } from './frame-pipeline/adoption.mjs';
import { queuePlanMethods } from './frame-pipeline/queue-plan.mjs';

/** Frame store roots for which this process has already run startup cleanup */
const sweptRoots = new Set();



export class FramePipeline {
  /**
   * `interactive` (D5): Whether this instance should maintain a warm Chrome pair for page
   * interactive frame requests.
   *
   *   Prerender process `interactive: true`: warm pool lives here, renamed to `streamPool` (used
   *     by G's segments and C2's anchor frames; size is an output parameter of G0-b, initial value 2);
   *   Editor process `interactive: false`: `user` / `playback` lane immediately rejects
   *     `USE_PRERENDER`, does not enter `acquireUser`, and does not call `prewarmUser` in either place.
   *
   * **R6 only adds parameters and code paths; defaults retain today's behavior** (both processes
   * are `true`); actually switching the editor process to `false` is R7's atomic switch. Playback
   * warm pool leasing/returning and `stopPlayback()` are still in use and not removed (plan 3.4
   * final item: the draft says "deleted", which is incorrect).
   *
   * `playhead`: Where C4 reads `wanted` from (`latestPlayhead()` in mirror plugin). Since
   * frame-pipeline is .mjs and mirror plugin is .ts, this is injected by `frameService()`.
   *
   * `mediaUrl(m)`: Absolute HTTP URL of this asset on the asset service (returns null if
   * unreachable), used when sending `HEAD` to stamp assets lacking content hashes
   * (`media-stamp.mjs`). Likewise injected by `frameService()` (`mediaSourceOf` in
   * `ffmpeg-frames.ts`, with base URL determined by `asset-client.ts`); omitting injection means
   * "asset service unreachable", and stamps for such assets are `'missing'`.
   *
   * `dataRoot`: Used to locate cost records and tunable coefficients (`card-costs.json` /
   * `pipeline-tuning.json`), with the same convention as `vite-plugin-costs`:
   * `costsDir(dataRoot)` in `costs-store.mjs` = `PROMPTCUT_DATA_DIR || <dataRoot>/out`.
   * `frameService()` passes Vite's root directory. **Cannot use `root`**: `root` is the frame
   * store directory; during development without `PROMPTCUT_DATA_DIR` set, it would read from
   * an unwritten `<frame-store>/out/card-costs.json`, and measured costs would never enter the
   * prerender set. Defaults to current working directory (matching scripts and probes run from
   * repository root).
   *
   * `environment` (M4, contract E.2): Environment used by this process for prerendering, with the
   * shape of `describeEnvironment` (at least having `fingerprint`). If provided, used directly
   * without detection (tests, and future standalone render hosts with known environments); if not
   * provided, detected once when the first prerender room starts up (`ensureEnvironment`).
   */
  constructor({ root, origin, code = () => '', cardSources = () => ({}), captureCode = () => undefined, interactive = true, playhead = NO_PLAYHEAD, mediaUrl = () => null, dataRoot = process.cwd(), environment = null, cardLockIdleMs = CARD_LOCK_IDLE_MS, pushQueue = null, mode = PRERENDER_MODE.FULL }) {
    this.root = root;
    /**
     * Storage plan part A: clean up temporary files left by dead processes in the frame store at
     * startup (`storage-leftovers.mjs` file header lists recognized types). Only performed for real
     * frame store roots (`<export-dir>/frame-library`), once per process per root; temporary roots
     * used in tests are untouched. Not awaited: cleanup runs in parallel with startup, deleting only
     * dead process remnants, and will not collide with writes from this process.
     */
    if (typeof root === 'string' && path.basename(root) === 'frame-library' && !sweptRoots.has(path.resolve(root))) {
      sweptRoots.add(path.resolve(root));
      this.leftoverSweep = sweepFrameLibrary(root, { log: message => console.log(message) }).catch(() => null);
    } else this.leftoverSweep = Promise.resolve(null);
    /**
     * Push queue for C6.4 (`createPushQueue` in `artifact-push.mjs`, mounts itself here after creation).
     * **Only when non-null** do push hooks for snapshots/streams and cross-machine fetch in `preload`
     * take effect; when null (default, including all existing tests and probes), per-path behavior
     * remains unchanged. The prerender process only creates it when both asset service and document
     * service are reachable (`vite-plugin-frames.ts`).
     */
    this.pushQueue = pushQueue;
    /**
     * Frame store usage index and eviction (`frame-library-storage.mjs`, storage footprint plan part B).
     * Connected only in prerender process (`attachPipeline`); when null, the three `this.usage?.`
     * calls below do nothing.
     */
    this.usage = null;
    /**
     * Environment fingerprint (M4): all result keys for card plans and track streams incorporate it.
     * Null before settling: at that point `CardFrameCache.plan()` throws, `planStreams` returns [],
     * and no keys are produced at all.
     */
    this.environment = environment && typeof environment === 'object' ? environment : null;
    this.environmentProbe = null;
    /**
     * Per-card fingerprint lock (contract F.3): for shared-tier snapshots, a card originates from only
     * one environment. The lock store resides at `<store-root>/controls-lock/` and begins reading from
     * disk during construction; call sites using locks must first `await this.ensureCardLocks()`.
     */
    this.cardLockStore = typeof root === 'string' && root ? createCardLockStore({ dir: path.join(root, 'controls-lock') }) : null;
    this.cardLocksLoading = this.cardLockStore ? this.cardLockStore.load().catch(() => {}) : Promise.resolve();
    /** Incremented when a lock changes a card's key (or changes `foreign`): `snapshotTargets` cache is invalidated accordingly */
    this.cardLockEpoch = 0;
    /**
     * How long a locking party can produce nothing before being considered idle (contract F.8 item 2):
     * used by `idleMs` in `cardLockDecision` and the timer for postponed rechecks.
     * Tests pass small values.
     */
    this.cardLockIdleMs = Number.isFinite(cardLockIdleMs) && cardLockIdleMs >= 0 ? cardLockIdleMs : CARD_LOCK_IDLE_MS;
    /** Pending timer for postponed rechecks (cleared uniformly by `close()`) */
    this.cardLockTimers = new Set();
    this.dataRoot = dataRoot;
    this.origin = origin;
    this.code = code;
    /**
     * Code identity `{ cardId: identity }` of custom cards (user cards, cards modified in overlay layer)
     * used in this revision (c66-host-cards, `server/card-code.mjs`). `code` is the global code version
     * and no longer covers user cards; whole-scene keys append these identities after it
     * (`cardEntryCode`); written as-is to `requires.cardSources` of fine-grained tasks during queue
     * splitting. Defaults to no custom cards (tests, probes, scripts).
     */
    this.cardSources = cardSources;
    this.captureCode = captureCode;
    this.interactive = interactive !== false;
    /**
     * Prerender process mode (`prerender-mode.mjs`; `mechanism/rendering.md` "Query rendering and
     * prerender process"): `'user'` does not create Agent lane, `'agent'` only creates Agent lane and
     * does not prerender, and `'full'` creates both (default, same as before modes were added).
     * Unrecognized values default to `'full'`. Only meaningful for `interactive: true` instances
     * (prerender process); the editor process does not have these lanes to begin with.
     */
    this.mode = parsePrerenderMode(mode) ?? PRERENDER_MODE.FULL;
    this.playhead = playhead;
    /**
     * Asset stamp (`_frameSourceStamp`, enters `frameIdentity`): uses hash if available, otherwise
     * queries the asset service with `HEAD`, without reading the asset service storage directory
     * (`media-stamp.mjs` file header). `/@export/<id>/media/` is export's own artifact directory and
     * uses local stat as usual.
     */
    this.mediaStamper = createMediaStamper({ mediaUrl, exportRoot: () => process.env.PROMPTCUT_EXPORT_DIR || path.dirname(this.root) });
    /**
     * C3 ready index, **sharded by page session** (Item 4). The SSE endpoint
     * (`GET /api/frames/ready?session=`) only subscribes to its own session; a session's current
     * revision is set solely by `preload`, and publishing always passes through the
     * `publishLayer(entry, …)` gate.
     */
    this.ready = createReadyHub();
    this.entries = new Map();
    /**
     * Single-card streams already produced in another environment and fully pulled to this machine
     * (task brief "Jia-2"): stream content key → environment fingerprint that produced it. Each
     * entry carries a reference to this table (`entry.streamLocks`), and local stream planning
     * produces keys based on it (`relockStreams` in `frame-stream.mjs`). Recorded by
     * `adoptForeignStreams` and persisted to `stream-locks.json` at store root (streams pulled back
     * are still used after restart, not re-produced).
     */
    this.streamLocks = this.loadStreamLocks();
    this.queue = [];
    // The human preview, Agent and background bake each own an independent
    // serialized queue.  A long Agent render must never hold the hot user Chrome.
    this.foreground = Promise.resolve();
    // Built by mode (`lanesOfMode`): `user` mode has no `'agent'`, `agent` mode only has `'agent'`
    this.laneChains = new Map(['user', 'agent', 'background'].filter(lane => lanesOfMode(this.mode).includes(lane)).map(lane => [lane, Promise.resolve()]));
    /**
     * Normal prerender queue (pending items in `'queue'` lane, see `runQueueTask`): ordered
     * sequentially; operation previews from AI panel are inserted ahead of all pending tasks.
     * `queueRunning` is the item currently running on `'queue'` prerender room (at most one).
     */
    this.queueTasks = [];
    this.queueRunning = null;
    /**
     * Dedicated Agent instance (`mechanism/rendering.md` "Agent priority is only queue jumping"):
     * `agentPending` is the number of Agent tasks queued into `runAgentTask` and not yet completed;
     * when it is 0, dedicated instances accept normal prerenders (`kickAgentIdle`), and `agentUnit`
     * is the item it currently borrowed to work on.
     */
    this.agentPending = 0;
    this.agentUnit = null;
    /** Dedicated-instance yield records during queue tasks (`scheduler.yields` diagnostics): batch yields, Agent tasks run, total yield duration, latest */
    this.agentYieldStats = { count: 0, tasks: 0, ms: 0, last: null };
    /** Timestamp of latest Agent task completion; dedicated instance accepts no prerenders within `agentGraceMs` (tests pass 0) */
    this.agentDoneAt = 0;
    this.agentGraceMs = AGENT_GRACE_MS;
    this.agentGraceTimer = null;
    /** Unstarted batch for the card being processed in background pass (`fillCardControls` `share`), taken here by idle dedicated Agent instances */
    this.cardBatchPool = null;
    this.background = Promise.resolve();
    this.generations = new Map();
    this.lanes = new Map();
    // Keep two independent renderer processes ready for the editor.  A stuck
    // renderer can be discarded while the other one takes the next request.
    this.userPool = [];
    this.userPoolSize = 2;
    this.userPrewarm = null;
    // The editor can emit many pointer events before the previous render
    // completes. Keep one generation only; stale user requests must never
    // accumulate pages or force both hot Chromes to restart.
    this.userGeneration = 0;
    this.userGenerationController = null;
    /**
     * R8 `streamPool` (D5): track stream's own bare bakery, **bypassing `acquireUser` and `laneChains`**,
     * without sharing sessions with legacy `userPool` warm pool. Count is decided by `StreamProducer`
     * (default 1, at most 2).
     */
    this.streamSessions = [];
  }

  /**
   * Name of the warm pool in prerender process (D5). R8 track streams lease and return it by segment
   * (`leaseStreamBakery()` / `returnStreamBakery()`, together with G4 lease `dirty` bit:
   * any non-`bakeStream` call sets `dirty` upon completion, and the next `bakeStream` seeing
   * `dirty` treats the lease as broken, paying for a full playback): those two methods belong
   * to R8, and only placeholders are kept here.
   */
  get streamPool() { return this.streamSessions; }

  /** Environment fingerprint of this process's prerender Chrome (16-char hex); null until settled */
  get envFingerprint() { return this.environment?.fingerprint ?? null; }

  /** Session index for callers without session (scripts, probes). Pages use `this.ready.subscribe(session, …)` */
  get readyIndex() { return this.ready.session(DEFAULT_READY_SESSION).index; }

  get streamPoolSize() { return this._streams?.pool ?? STREAM_POOL_DEFAULT; }

  set streamPoolSize(value) { if (this._streams) this._streams.pool = Math.max(1, Math.min(STREAM_POOL_MAX, Math.round(value) || 1)); }

  /**
   * Whole-scene key for subset: `project` is expanded according to `need` (`render-node/expand.mjs`,
   * deterministic), then the key is computed using the same algorithm as `entry()` (card code
   * identity also only takes what is used in the subset). Synchronous: `project` must be the copy
   * already asset-stamped (`entry.project`). Returns the key for the whole project when `need` is
   * empty
   */
  subsetFrameKey(project, need) {
    const sub = need ? expandProject(project, need).project : project;
    let cardSources = {};
    try { cardSources = this.cardSources(sub) ?? {}; } catch { cardSources = {}; }
    return frameIdentity(sub, cardEntryCode(this.code(sub), cardSources));
  }

  async entry(project) {
    project = { ...project, media: await Promise.all((project.media || []).map(async media => {
      const stamp = await this.mediaStamper.stamp(media);
      return stamp === undefined ? media : { ...media, _frameSourceStamp: stamp };
    })) };
    // Identity computed once here and recorded on entry: whole-scene key and requires.cardSources at
    // split time must come from the same calculation
    let cardSources = {};
    try { cardSources = this.cardSources(project) ?? {}; } catch { cardSources = {}; }
    const code = cardEntryCode(this.code(project), cardSources);
    const key = frameIdentity(project, code);
    if (!this.entries.has(key)) {
      const entry = { key, code, cardSources, project: structuredClone(project), recordVersion: 0, html: new Map(), controls: new Map(), dir: path.join(this.root, key), status: 'idle', error: null };
      // Controls are content addressed independently of the full-scene entry;
      // a project edit that invalidates the scene can still reuse an unchanged
      // card MOV from <pipeline-root>/controls/<control-key>.
      entry.cardCache = new CardFrameCache({ root: this.root, project: entry.project,
        capture: () => this.captureCode(), scale: () => this.scaleForLane('background'),
        // Pass a function instead of a value: entry may be created before the first prerender room opens
        // and the fingerprint is determined
        envFingerprint: () => this.envFingerprint });
      const cold = createFrameArchive({ spillDir: path.join(entry.dir, 'html-cache') });
      entry.html = cold.frames; entry.controls = cold.controls;
      entry.createControl = cold.createControl; entry.disposeArchive = cold.dispose;
      entry.mov = new MovFrameStore({ dir: entry.dir, fps: project.fps || 30, movie: false });
      // A removed or replaced full-scene frame must not stay published in the
      // playback movie: put that sample back to transparent.
      entry.mov.onEvict = frame => entry.playbackMovie?.evict(frame);
      entry.streamLocks = this.streamLocks;
      // Whole-scene key calculated from the "subset expanded from these frames" (key criteria defined in
      // 0.7.19 multi-project mode: the key recognizes things that affect visuals of these frames, not the
      // entire project).
      // Used when below-dependent streams fall back to whole scene (`belowStreamSpecs` in
      // `frame-stream.mjs`); publisher and node use the same algorithm, so the same stream is byte-for-byte
      // identical on both sides
      entry.subsetKey = need => this.subsetFrameKey(entry.project, need);
      this.entries.set(key, entry);
      entry.loading = this.loadArchive(entry).then(archive => {
        try {
          entry.disposeArchive?.();
          entry.html = archive.frames;
          entry.controls = archive.controls;
          entry.createControl = archive.createControl;
          entry.disposeArchive = archive.dispose;
        } catch { /* Disposable cache. */ }
      }, () => {});
    }
    const entry = this.entries.get(key);
    await entry.loading;
    return entry;
  }

  async loadArchive(entry) {
    const options = { dir: entry.dir, spillDir: path.join(entry.dir, 'html-cache') };
    try { return unpackFrameCache(await fs.readFile(path.join(entry.dir, 'html-manifest.json'), 'utf8'), entry.key, options); }
    catch {
      const file = path.join(entry.dir, 'snapshots.base64');
      // Old monolithic local caches are disposable. Do not read a multi-GB
      // legacy file into memory just to discover that it cannot be opened.
      if ((await fs.stat(file)).size > 32 * 1024 * 1024) throw new Error('Legacy frame cache exceeds import budget');
      return unpackFrameArchive(await fs.readFile(file, 'utf8'), entry.key, options);
    }
  }

  async portableArchive(entry) {
    await this.save(entry);
    return packFrames(entry.key, entry.html, entry.controls, { fps: entry.project.fps || 30, maxBytes: 16 * 1024 * 1024 });
  }

  get smallStats() {
    return this._smallStats ??= { written: 0, skipped: 0, failed: 0, dropped: 0, lastError: null };
  }

  async close() {
    this.closing ||= this.closeNow();
    return this.closing;
  }

  async closeNow() {
    this.closed = true;
    await this.playbackChain?.catch(() => {});
    await this.stopPlayback();
    clearTimeout(this.backgroundLeaseTimer);
    clearTimeout(this.timer);
    clearTimeout(this.agentGraceTimer);
    for (const timer of this.cardLockTimers ?? []) clearTimeout(timer);
    this.cardLockTimers?.clear();
    this.userGenerationController?.abort();
    this.userGenerationController = null;
    await this.userPrewarm;
    for (const r of this.queue.splice(0)) r.reject(new Error('Renderer closed'));
    for (const generation of this.generations.values()) generation.controller.abort();
    await Promise.allSettled([this.foreground, this.background, ...this.laneChains.values(), this.queueSettled()]);
    await this._streams?.close();
    // C6.4: Push queue stops dispatching new work (unfinished push segments remain in queue file, resumed on next startup)
    if (this.pushQueue) { try { await this.pushQueue.stop?.(); } catch {} }
    // c10a Section 9: Small-size page (browser closes along with the lane)
    this.smallPending = [];
    await this.smallChain?.catch(() => {});
    await Promise.allSettled(this.streamSessions.splice(0).map(session => { clearTimeout(session.idleTimer); return session.bakery?.close(); }));
    await Promise.allSettled([...this.lanes.values()].map(session => { clearTimeout(session.timer); return session.bakery.close(); }));
    this.lanes.clear();
    await Promise.allSettled(this.userPool.map(session => session.bakery.close()));
    this.userPool.length = 0;
    await Promise.allSettled([...this.entries.values()].flatMap(entry => [entry.mov?.close(), this.disposePlaybackMovie(entry), entry.cardCache?.close()]));
    for (const entry of this.entries.values()) entry.disposeArchive?.();
  }
}

Object.assign(
  FramePipeline.prototype,
  layoutMethods,
  schedulerMethods,
  captureMethods,
  snapshotMethods,
  adoptionMethods,
  queuePlanMethods,
);

export {
  CARD_LOCK_RETRY_MAX,
  PUSH_SNAPSHOT_SPAN,
  PUSH_STREAM_SEGMENTS,
  STREAM_LOCKS_MAX,
  SMALL_PENDING_MAX,
  PRELOAD_STALE_MS,
  AGENT_IDLE_MS,
  AGENT_GRACE_MS,
  AGENT_YIELD_BEAT_MS,
  frameContentBox,
  layoutClips,
  measureEntityRects,
} from './frame-pipeline/layout.mjs';
