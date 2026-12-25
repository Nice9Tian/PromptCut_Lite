import { snapshotTier, rangeHas, rangeCount } from '../snapshot-store.mjs';
import { anchorFrames } from '../../../shared/render/snapshotPick.mjs';
import { STREAM_CODE_VERSION, planStreams, planListStreams, queueStreamOf, streamDecoderBudget } from '../frame-stream.mjs';
import { cardLockDecision, CARD_LOCK_IDLE_MS } from '../card-lock.mjs';
import { resultKeyOf } from '../../render-node/fingerprint.mjs';
import { withInnerCards, isUserCardControl } from '../../render-node/split.mjs';
import { streamNeed, subsetCardSources } from '../../render-node/expand.mjs';
import { exportSpecOf, exportStreamOf, shotToPng, storeExportFrame } from '../export-frames.mjs';
import { streamInputSig } from '../../../shared/render/streamInputSig.mjs';

export const queuePlanMethods = {

  /**
   * Queue executor's `plan` (Contract J.4, design appendix section 2). `project` has already passed
   * `renderProject`, doing the same thing as the `/preload` route does to mirrors, so the same JSON
   * computes the same `entry.key`.
   *
   *   1. `entry = this.entry(project)`;
   *   2. Open a prerender room on the `'queue'` lane, fetch the browser's card plan
   *      (`browserCardPlan`, no page session needed);
   *   3. When `entry.cardPlan` is not yet an array, `recordCardPlan` (do not call `adoptCardPlan`: it
   *      claims the session);
   *   4. Determine `cardLocks` / `takeover` for shared-tier cards based on the local lock store
   *      (`cardLockDecision`): `reuse` / `defer` generate keys based on the locking party's
   *      fingerprint; `takeover` first takes over in the local lock store (same approach as
   *      `fillCardControls`, clips with the same content key switch keys and emit layers together),
   *      then lets splitting generate keys based on the local fingerprint, with tasks carrying
   *      `takeover`;
   *   5. Keep only cards with `queueHandles`, filling in inner cards' `cardId` / `cardIds`
   *      (`withInnerCards` in `split.mjs`: controls in the card plan only have `nodeId`; when clips
   *      have attached emphasis or filters, the output node is the outer layer, so follow inputs to
   *      find the inner card);
   *   6. Track streams (M6c X1): when local can produce streams (`queueStreamSpecs`: switch is on,
   *      encoder detected), compute all streams for this version and put them into `context.streams`
   *      (`splitPlan` splits stream tasks based on it); otherwise empty, same as M5b.
   *
   * Returns `{ entry, context, streamSpecs }`, where `context` is the PlanContext passed to
   * `splitPlan`; `streamSpecs` is the complete result of `planStreams` (the executor uses it to match
   * stream tasks back to this version's streams).
   */
  async planForQueue(project, { signal } = {}) {
    const entry = await this.entry(project);
    const browserPlan = await this.runQueueTask(async lease => {
      const bakery = await lease(entry.project);
      if (signal?.aborted) throw Object.assign(new Error('Queue task cancelled'), { cancelled: true });
      return this.browserCardPlan(bakery);
    }, signal);
    if (!browserPlan) throw Object.assign(new Error('The prerender page did not provide a card plan (window.__pcCardPlan)'), { code: 'no-card-plan', retryable: true });
    await this.ensureCardLocks();
    if (!Array.isArray(entry.cardPlan)) {
      let plan;
      try { plan = entry.cardCache.plan(browserPlan); }
      catch (error) { throw Object.assign(new Error(`Could not compute the card plan: ${error?.message || error}`), { code: 'no-card-plan', retryable: true }); }
      this.recordCardPlan(entry, plan);
    }
    // The lock may have changed after card plan was recorded (page just stored measurement frames):
    // re-sort according to the lock store
    this.reapplyCardLocks(entry);
    const fps = Number(entry.project.fps) || 30;
    const count = Math.max(1, Math.floor(Number(entry.project.duration) * fps));
    const graph = browserPlan?.graph || browserPlan;
    const sourceVersions = browserPlan?.sourceVersions ?? {};
    const store = this.cardLockStore;
    const own = this.envFingerprint;
    const cardLocks = new Map();
    const takeover = new Set();
    for (const control of entry.cardPlan) {
      if (!this.queueHandles(control) || !this.prerenderPicked(entry, control.clipId)) continue;
      if ((control.tier || snapshotTier(control.capabilities)) !== 'shared' || !control.contentKey || !store) continue;
      const lock = store.get(control.contentKey);
      const ownFingerprint = control.ownEnvFingerprint ?? own;
      if (!lock || lock.envFingerprint === ownFingerprint) continue;
      const lockKey = `snapshot:${control.contentKey}`;
      const foreign = await this.snapshots().snapshotIndex({ tier: 'shared', key: resultKeyOf(control.contentKey, lock.envFingerprint) });
      const complete = foreign.count + rangeCount(foreign.oversize) >= control.count;
      const decision = cardLockDecision({ lock, ownFingerprint, complete, now: Date.now(), idleMs: this.cardLockIdleMs ?? CARD_LOCK_IDLE_MS });
      // Locks on the queue side are mostly held by the locking party as well: generate keys based on its
      // fingerprint, or with `takeover` generate keys based on the local fingerprint (Contract F.2)
      cardLocks.set(lockKey, lock.envFingerprint);
      if (decision !== 'takeover' || !ownFingerprint) continue;
      store.takeover(control.contentKey, ownFingerprint, 'prerender');
      this.reapplyCardLocks(entry);
      const index = await this.snapshots().snapshotIndex({ tier: 'shared', key: control.snapshotKey });
      this.publishRelocked(entry, null, control, index.frames);
      takeover.add(lockKey);
    }
    const cardPlan = withInnerCards(entry.cardPlan.filter(control => this.queueHandles(control)), graph);
    const clips = (entry.project.tracks || []).flatMap(track => track.clips || []);
    // Task brief "Jia-2": check first, produce only if missing. If another environment already has the
    // complete stream for this version's single-card stream (produced by the online page itself when
    // there was no split node), pull it back locally first and record the lock;
    // Subsequent stream planning and splitting both generate keys according to the lock: this stream
    // produces only one copy under that fingerprint; local does not produce its own copy or re-produce
    if (this.pushQueue) { try { await this.adoptForeignStreams(entry, this.pushQueue.content, this.pushQueue.client, { signal }); } catch {} }
    for (const [contentKey, fingerprint] of this.streamLocks) cardLocks.set(`stream:${contentKey}`, fingerprint);
    const streamSpecs = await this.queueStreamSpecs(entry);
    const ownListStreams = await this.streamCapable();
    const context = {
      entryKey: entry.key,
      // Normal plans only split cards classified as heavy by local; clips entering the set via prerender
      // retry are only split by prerender retry plan tasks (tagged backfill, scheduled after tasks
      // classified as heavy by local, c10a contract section 17)
      prerenderSet: entry.basePrerenderSet instanceof Set ? new Set(entry.basePrerenderSet)
        : entry.prerenderSet instanceof Set ? new Set(entry.prerenderSet) : undefined,
      cardPlan,
      // Each stream along with its shape (`queueStreamOf`): needed when splitting the single-card stream
      // portion for the browser (browser-stream-task.md, first occurrence)
      streams: streamSpecs.map(queueStreamOf),
      // Used by online page manifest plans (`listPlanOverrides` in `local-node.mjs`): compute streams
      // based on clips in the manifest. The browser portion does not check whether local classified as
      // heavy, or whether local can produce streams (the two gates in `queueStreamSpecs` only govern the
      // splitter's own produced portion)
      browserStreamsFor: clips => this.listStreamSpecs(entry, clips).map(queueStreamOf),
      // Used only for export manifest plans (`listPlanOverrides` in `local-node.mjs`): how export bitmaps
      // are generated for each clip in the manifest, and which ones cannot be generated
      exportStreamsFor: (clips, salt) => { const { specs, unsupported } = this.exportStreamSpecs(entry, clips, salt); return { streams: specs.map(exportStreamOf), unsupported }; },
      // Task brief "Jia-3": whether the splitter's own portion in the manifest plan is produced depends
      // on whether local can produce streams at this moment (has a producer, switch enabled, encoder
      // detected: the same criterion as `capabilities.streams` reported by `node.hello`). Host render
      // nodes additionally check "Generate track streams" for this project (the executor tightens once
      // more by project). Whether local classified as heavy is not checked: the manifest is determined
      // by the publisher, and when stream tasks return, the executor matches them back to this version
      // based on clips in the manifest (`matchStream` in `prerender-executor.mjs`)
      ownListStreams,
      anchorFrames: anchorFrames(clips, fps).filter(frame => frame >= 0 && frame < count),
      // c66-host-cards: global code version (`frameCode`) no longer covers user cards and overlay layers;
      // code identities of custom cards used in this version are written into requires.cardSources by
      // splitting (shared tier writes only this card's; local tier and streams write all), and nodes that
      // do not hold this code will not claim the task
      cardSourceVersions: { ...(entry.cardSources ?? {}) },
      // Stream tasks (single-card streams, below-dependent streams, export bitmaps) only require the code
      // pieces used in the subset expanded from this stream (0.7.19: keys and requirements are both
      // computed by subset; `streamNeed` / `subsetCardSources` in `render-node/expand.mjs`, and nodes
      // producing streams build isolated projects from the same subset)
      streamCardSources: stream => subsetCardSources(entry.project, streamNeed(stream), entry.cardSources ?? {}),
      weightOf: control => ({ class: this.queueWeightClass(control), estMs: null }),
      // Counts if any card inside the clip is a user card (for clips with attached emphasis or filters,
      // look at the inner card); when uncertain about the inside, counts if this version has user cards
      isUserCard: control => isUserCardControl(control, sourceVersions),
      isGraphCard: control => this.isGraphCardControl(control),
      cardLocks,
      takeover,
    };
    return { entry, context, streamSpecs };
  },

  /**
   * M6c X1: Track streams to be produced via the queue in this version (the complete result of
   * `planStreams`, using the same algorithm and parameter set as `StreamProducer.update`, so stream
   * keys are identical). When local has no producer (`interactive: false`), the switch is off
   * (`PROMPTCUT_STREAMS=0`), or no encoder is detected (`capable()`), returns `[]`: in this case no
   * stream tasks are published, behaving the same as M5b.
   */
  async queueStreamSpecs(entry) {
    const producer = this.streamProducer();
    if (!producer?.enabled || !(await producer.capable())) return [];
    try {
      return planStreams(entry, { picked: clipId => this.streamPicked(entry, clipId), budget: producer.budget,
        codeVersion: `${STREAM_CODE_VERSION}:${this.captureCode?.() || ''}`, envFingerprint: this.envFingerprint });
    } catch {
      return [];
    }
  },

  /**
   * Respective streams for clips in the manifest plan (uses the same parameter set as
   * `queueStreamSpecs`, so content keys for single-card streams are identical); returns `[]` if it
   * cannot be computed. Used during splitting (`browserStreamsFor` in `planForQueue`), and the
   * executor also uses it to match tasks back to this version when stream tasks return: the
   * splitter's own portion in the manifest plan only produces single-card streams and below-dependent
   * streams (`listPlanOverrides` in `local-node.mjs`), and content keys for these two stream types do
   * not depend on which other clips are in the manifest, so giving only one clip still computes the
   * same stream.
   */
  listStreamSpecs(entry, clips) {
    try {
      return planListStreams(entry, clips, { budget: this.streamProducer()?.budget ?? streamDecoderBudget(),
        codeVersion: `${STREAM_CODE_VERSION}:${this.captureCode?.() || ''}`, envFingerprint: this.envFingerprint });
    } catch {
      return [];
    }
  },

  /**
   * Frame-by-frame bitmaps dedicated to export (`export-frames.mjs`; visuals of cards not executed
   * on this page during online browser export): plans one stream for each clip in the manifest (same
   * parameters as `listStreamSpecs`, so the content key is identical to this card's track stream),
   * without merging by decoder budget: one copy per card. Planar standalone cards, source-dependent
   * cards, and 3D bounding box cards output in the single-card stream shape (wrapper layer
   * coordinates); below-dependent cards output in the below-dependent stream shape (stage coordinates,
   * differential layer extraction). Returns `{ specs, unsupported }`: `specs` is the result of
   * `exportSpecOf` (also carrying this version's project input signature `inputSig`); `unsupported`
   * lists clips that cannot be produced and their reasons: `no-card` (not in this version's card
   * plan: nodes do not have this card's code, or the clip no longer exists), `no-stream` (this card
   * has no stream shape of any kind, e.g. below-dependent with a 3D bounding box). When local has no
   * environment fingerprint yet, all count as `no-fingerprint`.
   */
  exportStreamSpecs(entry, clips, salt = '') {
    const wanted = [...new Set((Array.isArray(clips) ? clips : [...(clips ?? [])]).filter(id => typeof id === 'string' && id))];
    const own = this.envFingerprint;
    if (!own) return { specs: [], unsupported: wanted.map(clipId => ({ clipId, reason: 'no-fingerprint' })) };
    const listed = new Set(wanted);
    let planned = [];
    try {
      planned = planStreams(entry, { picked: clipId => listed.has(clipId), budget: Infinity,
        codeVersion: `${STREAM_CODE_VERSION}:${this.captureCode?.() || ''}`, envFingerprint: own });
    } catch { planned = []; }
    const controls = new Set((entry?.cardPlan ?? []).map(control => control?.clipId));
    const specs = [], unsupported = [];
    for (const clipId of wanted) {
      const hit = planned.find(spec => Array.isArray(spec?.clipIds) && spec.clipIds.length === 1 && spec.clipIds[0] === clipId);
      let inputSig = null;
      try { inputSig = hit ? streamInputSig(entry.project, { clipIds: [clipId], kind: hit.kind }) : null; } catch { inputSig = null; }
      const spec = hit ? exportSpecOf({ ...hit, ...(inputSig ? { inputSig } : {}) }, own, salt) : null;
      if (spec) specs.push(spec);
      else unsupported.push({ clipId, reason: controls.has(clipId) ? 'no-stream' : 'no-card' });
    }
    return { specs, unsupported };
  },

  /**
   * A segment of an export bitmap task (`[from, to]` are segment numbers): fetched frame by frame
   * and saved as PNGs under `<store-root>/export-frames/<result-key>/` (`storeExportFrame`), then the
   * artifact store side pushes to the asset service, writes the manifest, and deletes local frames
   * (`createExportFramesSink`). Returns `null`.
   */
  async renderExportFrames(entry, spec, range, { signal, progress } = {}) {
    const producer = this.streamProducer();
    if (!producer) throw Object.assign(new Error('This prerender instance has no track stream producer, so it cannot fetch export bitmaps'), { code: 'no-stream-producer', retryable: false });
    await producer.produceExportRange(entry, spec, range, { signal, progress,
      onFrame: async (frame, shot) => { await storeExportFrame(this.root, spec.exportResultKey, frame, shotToPng(shot)); } });
    return null;
  },

  /**
   * M6c X1: Local node `node.hello`'s `capabilities.streams`: true only if there is a producer, the
   * switch is on, and an encoder is detected (probed only once per process). Editor processes
   * (`interactive: false`) have no producer and return false.
   */
  async streamCapable() {
    const producer = this.streamProducer();
    return !!producer && producer.enabled === true && (await producer.capable()) === true;
  },

  /**
   * M6c X1: A segment of a stream task (`[from, to]` are segment numbers): handed to the track
   * stream producer to produce by segment (`StreamProducer.produceRange`), returning only after each
   * segment is persisted to disk and layers are emitted. Returns `null`: outputs are in the stream
   * store, and the sink reads them itself (`collectStreamResult`).
   */
  async renderStreamRange(entry, spec, range, { signal, progress, density = null } = {}) {
    const producer = this.streamProducer();
    if (!producer) throw Object.assign(new Error('This prerender instance has no track stream producer'), { code: 'no-stream-producer', retryable: false });
    await producer.produceRange(entry, spec, range, { signal, progress, density });
    return null;
  },

  /**
   * Heaviness of fine-grained tasks (appendix section 2): `canvasHeavy`, `belowDependent`, `context`,
   * `unknown`, and local tier are marked `heavy`, the rest `medium`.
   */
  queueWeightClass(control) {
    const caps = control?.capabilities ?? {};
    const compositing = control?.compositing ?? caps.compositing;
    if (control?.tier === 'local' || caps.canvasHeavy === true || control?.innerCanvasHeavy === true || compositing === 'belowDependent' || compositing === 'context' || compositing === 'unknown') return 'heavy';
    return 'medium';
  },

  /**
   * A segment of a shared-tier snapshot task (Contract J.4, appendix section 3): runs
   * `fillCardControls` for this card on the `'queue'` lane, running only batches covering `range`.
   * `control` is that item in `entry.cardPlan` (lock status is recorded on it). If this card is
   * locked by another environment (lock seized by the page before starting or mid-render), throws
   * `card-locked-local` (non-retryable). `progress(done)` reports the number of local frames already
   * delivered in this segment. Returns `null`: outputs are in the frame store, sink reads them itself.
   */
  /**
   * Whether a segment of a queue fine-grained task can be pushed forward in a single pass
   * (`singlePass` in `fillCardControls`, `docs/archive/agent-reports/AGENT-uc-latency.md`):
   *   - Skip when `PROMPTCUT_QUEUE_SINGLE_PASS=0` or `queueSinglePassOff = true` on the instance (used
   *     for control probe);
   *   - Skip for canvas heavy cards (`canvasHeavy` in review table): for asynchronously loaded canvas
   *     cards, sequential pushing is not equivalent to pushing from scratch batch by batch (M7 probe
   *     P2);
   *   - When the page reports that the playhead currently wants frames of this card in this segment
   *     (C4 `wanted`), run batch by batch as usual, producing the batch containing the playhead first.
   */
  queueSinglePass(control, range) {
    if (this.queueSinglePassOff === true || process.env.PROMPTCUT_QUEUE_SINGLE_PASS === '0') return false;
    if (!range || control?.capabilities?.canvasHeavy === true) return false;
    const firstFrame = Number(control?.sampling?.firstFrame) || 0;
    for (const item of this.playheadWanted()) {
      if (item?.clipId !== control?.clipId) continue;
      const local = Number(item.frame) - firstFrame;
      if (Number.isInteger(local) && local >= range.from - (range.from % 4) && local <= range.to) return false;
    }
    return true;
  },

  /**
   * `heartbeat`: called periodically while dedicated instances yield to the Agent (executor phase
   * callback → session work count, so the lease is not considered stalled).
   */
  async renderCardSnapshotRange(entry, control, range, { signal, progress, timing = null, heartbeat = null } = {}) {
    const locked = () => Object.assign(new Error(`The card of clip ${control.clipId} is locked to a different environment`), { code: 'card-locked-local', retryable: false });
    if (control.cardLock?.foreign === true) throw locked();
    let done = 0;
    // Diagnostic (does not change behavior): if `timing` is provided, record elapsed time for each step
    // (queuing for lane, borrowing prerender room, frame-push items, drawing small size at finalize)
    const queuedAt = Date.now();
    await this.runQueueTask(async (lease, ctx) => {
      if (timing) timing.laneWaitMs = Date.now() - queuedAt;
      if (timing && ctx?.worker) timing.worker = ctx.worker;
      // c10a section 9: note down frames in this segment that have original size but lack small size;
      // page switching from lending prerender rooms and across batches will paint them
      try { await this.scheduleMissingSmall(entry, control, range); } catch { /* Cannot read frame store: will be caught at the completion condition gate */ }
      const l0 = Date.now();
      const bakery = await lease(entry.project);
      if (timing) timing.leaseMs = Date.now() - l0;
      await this.fillCardControls(entry, bakery, signal, [control], {
        range,
        timing,
        singlePass: this.queueSinglePass(control, range),
        ...(ctx?.worker === 'agent' ? { shouldYield: ctx.shouldYield, yieldPoint: () => ctx.yieldPoint({ heartbeat }) } : {}),
        onBatch: ({ frames }) => {
          done += frames.filter(n => n >= range.from && n <= range.to).length;
          try { progress?.(done); } catch { /* Errors in progress callback do not affect rendering */ }
        },
      });
      const s0 = Date.now();
      if (!signal?.aborted) await this.flushPendingSmall(bakery, entry.project);
      if (timing) timing.flushSmallMs = Date.now() - s0;
    }, signal, { tag: `card:${control.key}` });
    if (signal?.aborted) throw Object.assign(new Error('Queue task cancelled'), { cancelled: true });
    if (control.cardLock?.foreign === true) throw locked();
    return null;
  },

  /**
   * A segment of a local-tier snapshot task (Contract J.4, appendix section 3): convert local frames
   * to global frames, pick frames missing for this card in this segment according to
   * `missingSnapshotFrames` conditions, and hand them to `renderLocalSnapshots` (one pass of the whole
   * scene serves all local-tier cards on that frame). Returns `null`.
   */
  async renderSceneSnapshotRange(entry, control, range, { signal, progress, heartbeat = null } = {}) {
    const fps = Number(entry.project.fps) || 30;
    const index = await this.snapshots().snapshotIndex({ tier: 'local', entryKey: entry.key, key: control.snapshotKey });
    const frames = [];
    for (let local = range.from; local <= range.to && local < control.count; local++) {
      if (rangeHas(index.frames, local) || rangeHas(index.oversize, local)) continue;
      const global = local + control.sampling.firstFrame;
      if (global / fps >= control.end - 1e-9) break;
      frames.push(global);
    }
    // c10a section 9: frames with original size but missing small size must also be filled in during
    // this pass (see `scheduleMissingSmall`)
    let missingSmall = 0;
    try { missingSmall = await this.scheduleMissingSmall(entry, control, range); } catch { /* Caught by the completion condition gate */ }
    if (frames.length || missingSmall) {
      await this.runQueueTask(async (lease, ctx) => {
        let bakery = await lease(entry.project);
        // When running on an Agent dedicated instance, ask whether to yield every 4 frames (AGENT-maint-3):
        // stop, let the Agent run first, then reset the page to this version, and resume from unexecuted
        // frames (`renderLocalSnapshots` natively accepts arbitrary frame sets; starting mid-way replays
        // from the mount frame)
        const yielding = ctx?.worker === 'agent' ? ctx : null;
        let rest = frames;
        while (rest.length) {
          const stopped = await this.renderLocalSnapshots(entry, rest, bakery, signal, yielding ? { shouldStop: ctx.shouldYield } : undefined);
          if (stopped == null || signal?.aborted) break;
          rest = rest.filter(n => n > stopped);
          if (!rest.length) break;
          await yielding.yieldPoint({ heartbeat });
          bakery = await lease(entry.project);
        }
        if (!signal?.aborted) await this.flushPendingSmall(bakery, entry.project);
      }, signal, { tag: `scene:${entry.key}` });
    }
    if (signal?.aborted) throw Object.assign(new Error('Queue task cancelled'), { cancelled: true });
    try { progress?.(range.to - range.from + 1); } catch { /* Same as above */ }
    return null;
  },

  /**
   * Cannot connect to document service (Contract J.5 "Cannot connect to document service mid-way"):
   * entries in queue mode all fall back to being produced locally. Background generations for these
   * entries are aborted and rescheduled (`adopt: false`, leaving session version untouched); the pass
   * that has already finished must also be rescheduled: it skipped the snapshot steps. In this
   * rescheduled pass, pass B is skipped because full-frame HTML is already complete, and snapshots
   * are backfilled by `fillCardControls` / `renderLocalSnapshots`. Do not reschedule if no session is
   * parked on this version. Returns the number rescheduled.
   */
  /**
   * M6c X1 gap (integration ruling): under queue mode, local streams belong to the queue
   * (`StreamProducer.queueOwned`), and stream tasks are split out by the node splitting the plan
   * according to its own capabilities. When the splitter has streams disabled (or detects no
   * encoder), this version has zero stream tasks, leaving local streams unproduced. When the
   * publisher sees no stream tasks in its plan's `task.done`, it calls here: return streams for this
   * version (`entryKey`) to local automatic production (bypassing the queue), while snapshots still
   * go through the queue as before. If local itself cannot produce streams, do nothing. Returns how
   * many entries were returned (0 or 1).
   */
  releaseQueueStreams(entryKey) {
    const entry = this.entries.get(entryKey);
    if (!entry || entry.queueSnapshots !== true || entry.queueStreamsLocal === true) return 0;
    const producer = this.streamProducer();
    if (!producer?.enabled) return 0;
    entry.queueStreamsLocal = true;
    producer.kick();
    return 1;
  },

  leaveQueueMode() {
    const rerun = [];
    for (const [owner, generation] of this.generations) {
      const entry = this.entries.get(generation.key);
      if (entry?.queueSnapshots !== true) continue;
      generation.controller.abort();
      rerun.push([owner, entry]);
    }
    for (const entry of this.entries.values()) if (entry.queueSnapshots === true) entry.queueSnapshots = false;
    let count = 0;
    if (!this.closed) for (const [owner, entry] of rerun) {
      if (!this.ready.sessionsOn(entry.key).length) continue;
      void this.preload(entry.project, { adopt: false, owner }).catch(() => {});
      count++;
    }
    return count;
  },
};
