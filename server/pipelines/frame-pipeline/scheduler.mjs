import { openBakery } from '../../bakery/index.mjs';
import { probeBrowserEnvironment } from '../../bakery/environment.mjs';
import { snapshotTier } from '../snapshot-store.mjs';
import { createHash } from 'node:crypto';
import { StreamProducer, STREAM_POOL_MAX } from '../frame-stream.mjs';
import { dirtyStreamLease } from '../../bakery/bake.mjs';
import { resultKeyOf } from '../../render-node/fingerprint.mjs';
import { lanesOfMode, modeRefusal, modeServesAgent, modeServesPrerender } from '../../lib/prerender-mode.mjs';
import { USER_RENDER_TIMEOUT_MS, AGENT_IDLE_MS, AGENT_YIELD_BEAT_MS } from './layout.mjs';

export const schedulerMethods = {

  /**
   * Settle the environment for this process (contract E.2). Only detected on real prerender rooms:
   * if either `bakery.browser` or `bakery.page` is missing (fake bakery in tests), detection is
   * skipped and `this.environment` is returned as-is.
   *
   * **Settled only once for the entire process**, and detection failure (`detected: false`) results
   * are settled as well. Rationale: fingerprint is a factor of result keys; changing fingerprint
   * mid-flight turns all snapshots, PNG caches, and streams previously written by this process
   * into orphans under another key, and layers already pasted on the page must be redone entirely;
   * meanwhile, all prerender rooms in the same process share the same startup arguments and the
   * same Chrome binary, so the environment does not change, and detecting again yields no new
   * information. Concurrent calls share the same detection pass.
   */
  async ensureEnvironment(bakery) {
    if (this.environment) return this.environment;
    if (!bakery?.browser || !bakery?.page) return this.environment;
    this.environmentProbe ||= probeBrowserEnvironment({ browser: bakery.browser, page: bakery.page }).then(environment => {
      /*
       * For testing only: `PROMPTCUT_TEST_ENV_FINGERPRINT` (16 lowercase hex chars) replaces this
       * process's environment fingerprint with the given value: creating a render node with
       * "different environment" on the same machine (C10-A5: local stand-in of standalone render host
       * claims manifest plan published by online page). Not set in production.
       */
      const fake = String(process.env.PROMPTCUT_TEST_ENV_FINGERPRINT ?? '');
      if (/^[0-9a-f]{16}$/.test(fake)) environment = { ...environment, fingerprint: fake, testOverride: true };
      this.environment ||= environment;
      return this.environment;
    });
    return this.environmentProbe;
  },

  /** Wait for lock store `load()` started at construction to settle (contract F.3). Disk read failure also counts as settled: treated as no locks */
  async ensureCardLocks() {
    await this.cardLocksLoading;
  },

  /**
   * Replaces keys of shared-tier controls in plan with locking party's keys per lock store
   * (contract F.3 `applyCardLocks`). **Modified in place**; repeated calls on the same plan yield
   * the same result. For each control where `tier === 'shared'` and has `contentKey`:
   *
   *   - When first seen, records its own key and fingerprint
   *     (`ownSnapshotKey` / `ownEnvFingerprint`);
   *   - Locked on another fingerprint: `snapshotKey = resultKeyOf(contentKey, lockFingerprint)`,
   *     `envFingerprint = lockFingerprint`, `cardLock = { envFingerprint, source, foreign: true }`;
   *   - Otherwise switches back to own key and fingerprint, with `cardLock` being the lock
   *     (`foreign: false`) or null.
   *
   * Submission, claiming, ready index, and disk-scan rebuild therefore automatically use the locking
   * party's key. `key` (PNG cache) and `contentKey` remain untouched.
   * Returns whether any control changed keys in this pass.
   */
  applyCardLocks(plan) {
    if (!Array.isArray(plan)) return false;
    const store = this.cardLockStore;
    let changed = false;
    for (const control of plan) {
      if (!control?.contentKey) continue;
      if ((control.tier || snapshotTier(control.capabilities)) !== 'shared') continue;
      if (!Object.hasOwn(control, 'ownSnapshotKey')) {
        control.ownSnapshotKey = control.snapshotKey;
        control.ownEnvFingerprint = control.envFingerprint;
      }
      const before = `${control.snapshotKey}\u0000${control.envFingerprint}\u0000${control.cardLock?.foreign === true}`;
      const lock = store?.get(control.contentKey) ?? null;
      if (lock && lock.envFingerprint !== control.ownEnvFingerprint) {
        control.snapshotKey = resultKeyOf(control.contentKey, lock.envFingerprint);
        control.envFingerprint = lock.envFingerprint;
        control.cardLock = { envFingerprint: lock.envFingerprint, source: lock.source, foreign: true };
      } else {
        control.snapshotKey = control.ownSnapshotKey;
        control.envFingerprint = control.ownEnvFingerprint;
        control.cardLock = lock ? { envFingerprint: lock.envFingerprint, source: lock.source, foreign: false } : null;
      }
      if (before !== `${control.snapshotKey}\u0000${control.envFingerprint}\u0000${control.cardLock?.foreign === true}`) changed = true;
    }
    if (changed) this.cardLockEpoch = (this.cardLockEpoch || 0) + 1;
    return changed;
  },

  /** After locks change, reorder entry's card plan (and caller's other control list) together per lock store */
  reapplyCardLocks(entry, controls = null) {
    let changed = this.applyCardLocks(entry?.cardPlan);
    if (Array.isArray(controls) && controls !== entry?.cardPlan) changed = this.applyCardLocks(controls) || changed;
    return changed;
  },

  /**
   * Track stream producer (R8 / G4). **Only present in the instance handling interaction (prerender
   * process, `interactive: true`)**: the editor process does not produce streams; when the `streams`
   * toggle is off (`PROMPTCUT_STREAMS=0`), it is present, but does nothing.
   */
  streamProducer() {
    // `agent` mode does not produce streams (does not prerender)
    if (!this.interactive || this.closed || !modeServesPrerender(this.mode)) return null;
    return this._streams ||= new StreamProducer(this);
  },

  /**
   * Borrow a track stream session (G4 "where sessions come from"). Borrow an idle one first; if
   * none, open a new bare bakery (parked on an empty project page, with the isolated project
   * injected by the producer before the first `bakeStream`). Concurrently open sessions do not
   * exceed `STREAM_POOL_MAX`.
   */
  async leaseStreamBakery() {
    for (;;) {
      if (this.closed) throw Object.assign(new Error('Renderer closed'), { cancelled: true });
      const free = this.streamSessions.find(s => !s.busy && !s.dead && s.bakery);
      if (free) {
        free.busy = true;
        clearTimeout(free.idleTimer);
        return free.bakery;
      }
      if (this.streamSessions.filter(s => !s.dead).length < STREAM_POOL_MAX) {
        const session = { bakery: null, busy: true, dead: false, idleTimer: null };
        this.streamSessions.push(session);
        try {
          session.bakery = await openBakery({ url: this.emptyUrl() });
          session.bakery.streamLease = null;
          // M4: like `bakery()`, sets the fingerprint once started (these two places are the only
          // openBakery call sites in this process)
          await this.ensureEnvironment(session.bakery);
          return session.bakery;
        } catch (error) {
          session.dead = true;
          const at = this.streamSessions.indexOf(session);
          if (at >= 0) this.streamSessions.splice(at, 1);
          throw error;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  },

  /**
   * Return a track stream session. `dirty`: borrowed to do something else (non-`bakeStream`): lease
   * is invalidated (D5). `dead`: session is broken, close it. Sessions idle for 60 seconds are also
   * closed (prerender process manages its own pool, no resident warm pool).
   */
  returnStreamBakery(bakery, { dirty = false, dead = false } = {}) {
    const session = this.streamSessions.find(s => s.bakery === bakery);
    if (!session) return;
    if (dirty) dirtyStreamLease(bakery);
    if (dead || this.closed) {
      session.dead = true;
      const at = this.streamSessions.indexOf(session);
      if (at >= 0) this.streamSessions.splice(at, 1);
      void bakery.close().catch(() => {});
      return;
    }
    session.busy = false;
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (session.busy || session.dead) return;
      session.dead = true;
      const at = this.streamSessions.indexOf(session);
      if (at >= 0) this.streamSessions.splice(at, 1);
      void bakery.close().catch(() => {});
    }, 60000);
    session.idleTimer.unref?.();
  },

  /**
   * Whether it is currently "busy" (G0-b conclusion 1: only produce when the machine is idle;
   * pause production and yield when the user is scrubbing or playing). Criterion: legacy playback
   * warm pool in use / background yield lease is active; mirror plugin reports playhead is
   * "playing" and has heard from it within 5 seconds (during playback the page sends a keepalive
   * `PLAYHEAD_KEEPALIVE_MS` every 2 seconds, additionally reports `wanted` throttled at 100 ms when
   * there are gaps, and also reports once when stopped); or recently moved within 800 ms (scrubbing).
   */
  streamBusy(now = Date.now()) {
    if (this.closed) return true;
    if (this.playback?.playing) return true;
    if (this.backgroundLeaseUntil > now) return true;
    let head = null;
    try { head = this.playhead(); } catch {}
    const at = Number(head?.at);
    if (Number.isFinite(at)) {
      if (head.playing && now - at < 5000) return true;
      if (now - at < 800) return true;
    }
    return false;
  },

  /**
   * Whether this instance accepts the page's interaction / playback lane (`interactive` in D5), as
   * well as the Agent lane.
   *
   * Instances with `interactive: false` (editor process) **have no Agent lane**: Agent queries
   * (`see_frames` agent batch, `layout`, `entityRects`, `/api/cards/dom`) only run in the prerender
   * process (`docs/semantics/mechanism/rendering.md` "Query Rendering and Prerender Process").
   * Reaching here in the editor process returns `503 NO_AGENT_LANE`, without launching Chrome on the
   * editor side.
   */
  laneRefused(lane) {
    // The prerender process rejects by mode (`modeRefusal`): `user` mode rejects Agent queries,
    // `agent` mode rejects prerender lanes
    if (this.interactive) return modeRefusal(this.mode, lane);
    if (lane === 'agent') return Object.assign(new Error('This process has no Agent lane: Agent queries only run in the prerender process.'), { status: 503, code: 'NO_AGENT_LANE', retryable: true });
    if (lane !== 'user' && lane !== 'playback') return null;
    return Object.assign(new Error('Send interactive frame requests directly to the prerender process.'), { status: 503, code: 'USE_PRERENDER' });
  },

  /**
   * **Sole enqueue entry point for Agent lane** (T1a review #12). `see_frames` agent batches,
   * `layout`, `entityRects`, and `/api/cards/dom` (`vite-plugin-cards.ts`) are all queued into the
   * same chain through it: each task "waits for previous → borrows bakery → works → returns", so at
   * any moment at most one task is driving that single page on the agent lane, and nothing can bypass
   * anything else.
   *
   * Previously `layout` / `entityRects` each did `laneChains.get('agent')` then `set` back, and
   * `/api/cards/dom` had a separate `domChain` and its own Chrome: it was possible for the latter to
   * drive the page concurrently with an in-flight `see_frames`.
   *
   * `work(lease)`: `lease(project)` borrows the bakery for the agent lane and resets the same page
   * according to `project` (can be borrowed multiple times within a task, e.g. when a batch has two
   * projects); `lease(project, { asIs: true })` does not reset and hands it over as-is (the caller
   * immediately calls `reset` itself, saving a page open). **Only return if borrowed, and returning
   * is handled centrally here**; the caller does not call `release('agent')`. See `release` for idle
   * closure.
   */
  runAgentTask(work) {
    const refused = this.laneRefused('agent');
    if (refused) return Promise.reject(refused);
    // When the dedicated instance is borrowed to do a normal prerender item (`kickAgentIdle`), this
    // task is queued after that item: it does not interrupt it; once done, it is this task's turn
    this.agentPending++;
    const queuedAt = Date.now();
    const body = async () => {
      this.noteSched('agent', 'agent', Date.now() - queuedAt);
      let leased = false;
      const lease = async (project, { asIs = false } = {}) => {
        leased = true;
        const current = this.lanes.get('agent');
        if (asIs && current) { clearTimeout(current.timer); current.expired = false; return current.bakery; }
        return this.acquire('agent', project);
      };
      try { return await work(lease); }
      finally { if (leased) this.release('agent'); }
    };
    /*
     * When the dedicated instance is borrowed to do an item from the normal prerender queue
     * (`source: 'queue'` fetched by `kickAgentIdle`), do not queue after its entire item: place it
     * into its inbox, and let it pause at the next batch boundary (4 frames) to execute it first
     * (`drainAgentInbox`), resuming its own work after completion (AGENT-maint-3). When that item's
     * work does not pause at batch boundaries (such as plans or previews), the inbox is drained once
     * before it starts and once after it finishes.
     */
    const unit = this.agentUnit;
    if (unit?.inbox && !unit.inboxClosed) {
      const task = new Promise((resolve, reject) => { unit.inbox.push({ body, resolve, reject }); unit.wake?.(); });
      task.catch(() => {}).finally(() => { this.agentPending--; this.agentDoneAt = Date.now(); this.kickAgentIdle(); });
      return task;
    }
    const task = (this.laneChains.get('agent') || Promise.resolve()).catch(() => {}).then(body);
    const settled = task.finally(() => { this.agentPending--; this.agentDoneAt = Date.now(); this.kickAgentIdle(); });
    this.laneChains.set('agent', settled.catch(() => {}));
    return task;
  },

  /**
   * **Enqueue entry point for normal prerender queue** (`'queue'` lane). Fine-grained tasks of the
   * queue executor (`prerender-executor.mjs`, contract J.4), operation previews of the AI panel
   * (`'preview'` batch of `see_frames`), and idle texture prefetches of the 3D view (`'prerender'`
   * batch) are all queued here; the `'queue'` lane has its own prerender room and processes one item
   * at a time (wait for previous → borrow → work → return), and `closeNow` will await it
   * (`queueSettled`).
   *
   * `work(lease)`: `lease(project)` borrows the prerender room and resets it according to `project`;
   * only returns if borrowed, and returning is handled here (closed after 30 seconds idle, same as
   * `'background'`). When its turn comes, if `signal` is already aborted or the pipeline is closed,
   * do not borrow and reject directly with `cancelled`.
   *
   * Options (`mechanism/rendering.md` "Query Rendering and Prerender Process", `product/rendering.md`
   * "Operation Previews in AI Panel Can Jump the Queue"):
   *   - `front`: insert before all pending items (after already queued jump items, preserving order
   *     among jump items). **Does not interrupt the currently running item**: once it finishes,
   *     the next is the jump item. Default queues at tail.
   *   - `agentOk`: whether the Agent dedicated instance can take this item on behalf of the `'queue'`
   *     prerender room when idle (`kickAgentIdle`). Default is `!front`: jump items are user-triggered,
   *     and **do not occupy the Agent dedicated instance**; normal prerender can.
   *   - `tag`: two items with the same `tag` do not run concurrently on two instances
   *     (`card:<control.key>` / `scene:<entry.key>`: the same card or the same version of a whole
   *     scene does not render concurrently). Default none, no limit.
   *   - `scaleLane`: which lane's scale to use when borrowing the prerender room (`scaleForLane`).
   *     Default `'queue'`; operation previews and texture prefetches pass 1x.
   *   - `kind`: for diagnostics only (`diagnostics().scheduler`): `'queue'` (fine-grained task) /
   *     `'preview'` / `'prerender'`.
   */
  runQueueTask(work, signal, { front = false, agentOk = !front, tag = null, scaleLane = 'queue', kind = 'queue' } = {}) {
    // `agent` mode does not prerender: queue tasks, operation previews, and texture prefetches all
    // immediately return `503 NO_PRERENDER` on the spot, without queuing or hanging
    const refused = this.laneRefused('queue');
    if (refused) return Promise.reject(refused);
    return new Promise((resolve, reject) => {
      const item = { work, signal, front, agentOk, tag, scaleLane, kind, resolve, reject, queuedAt: Date.now() };
      if (front) {
        const at = this.queueTasks.findIndex(other => !other.front);
        if (at < 0) this.queueTasks.push(item); else this.queueTasks.splice(at, 0, item);
      } else this.queueTasks.push(item);
      this.pumpQueue();
      this.kickAgentIdle();
    });
  },

  /**
   * When the `'queue'` prerender room is idle, fetch the next item: queue head first, skipping
   * items with the same `tag` as the one held by the Agent dedicated instance
   */
  pumpQueue() {
    if (this.queueRunning) return;
    const busy = this.agentUnit?.tag ?? null;
    const at = this.queueTasks.findIndex(item => !item.tag || item.tag !== busy);
    if (at < 0) return;
    const [item] = this.queueTasks.splice(at, 1);
    this.queueRunning = item;
    this.noteSched(item.kind, 'queue', Date.now() - item.queuedAt);
    item.run = this.runQueueItem(item, 'queue').then(item.resolve, item.reject)
      .finally(() => { this.queueRunning = null; this.pumpQueue(); this.kickAgentIdle(); });
  },

  /**
   * Run a normal prerender item on a specific instance. `worker`: `'queue'` borrows the prerender
   * room of the `'queue'` lane (returns only if borrowed); `'agent'` borrows the already open
   * prerender room of the Agent dedicated instance (`resetAgentFor`), does not return it, and does
   * not touch its idle timer: that timer only counts Agent's own tasks.
   */
  async runQueueItem(item, worker, unit = null) {
    if (this.closed || item.signal?.aborted) throw Object.assign(new Error('Queue task cancelled'), { cancelled: true });
    let leased = false, session = null;
    const lease = async project => {
      leased = true;
      if (worker !== 'agent') return this.acquire('queue', project, { scaleLane: item.scaleLane });
      const bakery = await this.resetAgentFor(project, item.scaleLane);
      session = this.lanes.get('agent') ?? null;
      return bakery;
    };
    /*
     * Second argument (AGENT-maint-3): which instance to run on, and the yield point on the dedicated
     * instance. Behavior is unchanged when `work` does not recognize it.
     *   `shouldYield()`  Agent tasks are currently waiting for this instance (inbox not empty);
     *   `yieldPoint({ heartbeat })`  Called at batch boundaries: if there are Agent tasks, finish them
     *                   first (finish consecutive arrivals all at once) before returning, returns true.
     *                   If the page was swapped by Agent tasks, the start of the next batch will
     *                   `reset` itself according to the queue task state. If the dedicated instance is
     *                   replaced while yielding (an Agent task restarted Chrome), throw `agentGone`,
     *                   and this item is handed back to the `'queue'` prerender room to continue
     *                   (submitted frames are not redone).
     */
    const ctx = worker === 'agent' && unit?.inbox ? {
      worker,
      shouldYield: () => unit.inbox.length > 0,
      yieldPoint: async ({ heartbeat } = {}) => {
        if (!unit.inbox.length) return false;
        await this.drainAgentInbox(unit, { heartbeat, reason: 'batch' });
        if (this.closed || item.signal?.aborted) throw Object.assign(new Error('Queue task cancelled'), { cancelled: true });
        if (session && this.lanes.get('agent') !== session) throw Object.assign(new Error('The dedicated Agent instance was replaced while yielding'), { agentGone: true });
        return true;
      },
    } : { worker, shouldYield: () => false, yieldPoint: async () => false };
    try { return await item.work(lease, ctx); }
    finally { if (leased && worker === 'queue') this.release('queue'); }
  },

  /**
   * Finish Agent tasks in the dedicated instance inbox in order (tasks arriving while executing
   * are also processed: "finish consecutive arrivals all at once before switching back"), calling
   * `heartbeat` every `AGENT_YIELD_BEAT_MS` during the process (queue task work count, so the lease
   * is not treated as stalled due to yielding). Recorded into `agentYieldStats`.
   * When yielding at batch boundaries, after emptying the inbox, wait for `agentGraceMs` (1 second)
   * to see if more follow immediately: an Agent tool call often consists of several tasks in quick
   * succession (`see_frames` finishes rendering before queuing "measure entity boxes"); without
   * waiting, it would switch back to the queue task once (a page swap plus a 4-frame chunk) before
   * reaching the next one [ruling].
   * `reason`: `'batch'` = queue task yields at batch boundary; `'start'` / `'end'` = drain inbox
   * before starting and after finishing that item. Returns how many were done.
   */
  async drainAgentInbox(unit, { heartbeat = null, reason = 'batch' } = {}) {
    if (!unit?.inbox?.length) return 0;
    const t0 = Date.now();
    let tasks = 0;
    const beat = () => { try { heartbeat?.(); } catch { /* Heartbeat errors do not affect yielding */ } };
    beat();
    const timer = heartbeat ? setInterval(beat, AGENT_YIELD_BEAT_MS) : null;
    timer?.unref?.();
    const grace = reason === 'batch' ? Math.max(0, Number(this.agentGraceMs) || 0) : 0;
    const next = () => new Promise(resolve => {
      if (unit.inbox.length || !grace || this.closed) return resolve();
      const timer = setTimeout(() => { unit.wake = null; resolve(); }, grace);
      unit.wake = () => { clearTimeout(timer); unit.wake = null; resolve(); };
    });
    try {
      for (;;) {
        while (unit.inbox.length) {
          const job = unit.inbox.shift();
          tasks++;
          try { job.resolve(await job.body()); } catch (error) { job.reject(error); }
        }
        await next();
        if (!unit.inbox.length) break;
      }
    } finally {
      if (timer) clearInterval(timer);
      beat();
    }
    const ms = Date.now() - t0;
    const stats = this.agentYieldStats;
    if (reason === 'batch') stats.count++;
    stats.tasks += tasks;
    stats.ms += ms;
    stats.last = { at: t0, ms, tasks, reason };
    return tasks;
  },

  /**
   * Reset the open prerender room of the Agent dedicated instance according to `project`, and hand
   * it over to a normal prerender item. If the dedicated instance is already closed or reset fails
   * (close it on failure; the next Agent task reopens it), throw `agentGone`: the caller hands this
   * item back to the `'queue'` prerender room.
   */
  async resetAgentFor(project, scaleLane = 'queue') {
    const session = this.lanes.get('agent');
    if (!session) throw Object.assign(new Error('The dedicated Agent instance is already closed'), { agentGone: true });
    try {
      await session.bakery.reset(project, this.emptyUrl(project), { deferCards: true });
      await session.bakery.page.setViewport({ width: project.width, height: project.height, deviceScaleFactor: this.scaleForLane(scaleLane) });
      await session.bakery.client.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
      return session.bakery;
    } catch (error) {
      if (this.lanes.get('agent') === session) { clearTimeout(session.timer); this.lanes.delete('agent'); }
      await Promise.resolve(session.bakery.close?.()).catch(() => {});
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { agentGone: true });
    }
  },

  /**
   * **Agent dedicated instance takes normal prerender when idle** (`mechanism/rendering.md`
   * "Agent Priority Is Just Queue Jumping").
   *
   * Only takes an item when all conditions hold:
   *   - This instance has an Agent lane (`interactive`, the editor process does not);
   *   - Agent queue is empty (`agentPending === 0`), and it is not holding another prerender item
   *     (`agentUnit`);
   *   - The dedicated instance's prerender room is **already open and has not reached idle closure**
   *     (`lanes.get('agent')`, and not marked `expired`): does not launch Chrome just to take
   *     prerender, only takes it if Agent used it within `AGENT_IDLE_MS`;
   *   - Not during a playback yield period (same as the background pass);
   *   - More than `agentGraceMs` (`AGENT_GRACE_MS`) has passed since the latest Agent task finished:
   *     if not yet elapsed, set a timer to re-evaluate when due.
   *
   * Which item to take: first the earliest `agentOk` item in the normal prerender queue with a
   * different `tag` from the one held by the `'queue'` prerender room; if none, take a batch from the
   * card currently being processed in the background pass (`cardBatchPool`). **Only takes one item at
   * a time**, attached to the tail of the `laneChains.get('agent')` chain:
   *   - When it starts work, the Agent queue is empty, so it does not queue in front of any Agent
   *     task;
   *   - Agent tasks arriving after it starts are queued behind it: does not interrupt it, once it
   *     finishes it is Agent's turn;
   *   - Once it finishes, it returns here to re-evaluate; if the Agent queue is not empty, it will
   *     not take items (`agentPending > 0`), so Agent tasks are never queued behind queued prerender
   *     items.
   */
  kickAgentIdle() {
    if (this.closed || !this.interactive || this.agentPending > 0 || this.agentUnit) return;
    // Only `full` mode has both: `user` mode has no dedicated instance, and `agent` mode has no
    // prerender to take
    if (!modeServesAgent(this.mode) || !modeServesPrerender(this.mode)) return;
    const session = this.lanes.get('agent');
    if (!session || session.expired) return;
    if (this.backgroundYielding || this.backgroundLeaseUntil > Date.now()) return;
    const wait = this.agentDoneAt + this.agentGraceMs - Date.now();
    if (wait > 0) {
      if (!this.agentGraceTimer) {
        this.agentGraceTimer = setTimeout(() => { this.agentGraceTimer = null; this.kickAgentIdle(); }, wait);
        this.agentGraceTimer.unref?.();
      }
      return;
    }
    const unit = this.takeAgentUnit();
    if (!unit) return;
    this.agentUnit = unit;
    const run = (this.laneChains.get('agent') || Promise.resolve()).catch(() => {}).then(async () => {
      // Agent tasks arriving between enqueue and start are done first (they entered the inbox, not
      // queued after this item)
      await this.drainAgentInbox(unit, { reason: 'start' });
      const current = this.lanes.get('agent');
      if (!current || current !== session || this.closed) { unit.giveBack(); return; }
      current.unitRunning = true;
      try { await unit.run(current.bakery); }
      finally {
        current.unitRunning = false;
        // If the idle timer expires while it is working: close after finishing; if Agent tasks are queued
        // at that point, do not close, let them keep using it
        if (current.expired && this.agentPending === 0 && this.lanes.get('agent') === current) {
          this.lanes.delete('agent');
          void Promise.resolve(current.bakery.close?.()).catch(() => {});
        }
      }
    }).finally(async () => {
      // Release only after finishing remaining items in the inbox (those that arrived after the last
      // batch); close the inbox the moment it is empty, and subsequent arrivals queue up in the chain as usual
      try { await this.drainAgentInbox(unit, { reason: 'end' }); } finally {
        if (unit.inbox) unit.inboxClosed = true;
        this.agentUnit = null; this.pumpQueue(); this.kickAgentIdle();
      }
    });
    this.laneChains.set('agent', run.catch(() => {}));
  },

  /**
   * The item taken by `kickAgentIdle`, shape `{ tag, source, run(bakery), giveBack() }`. Removed
   * from its original place once taken; `giveBack` puts it back in place (dedicated instance closed
   * before it started). Returns null if nothing can be taken.
   */
  takeAgentUnit() {
    const busy = this.queueRunning?.tag ?? null;
    const at = this.queueTasks.findIndex(item => item.agentOk && (!item.tag || item.tag !== busy));
    if (at >= 0) {
      const [item] = this.queueTasks.splice(at, 1);
      this.noteSched(item.kind, 'agent', Date.now() - item.queuedAt);
      const giveBack = () => { this.queueTasks.splice(Math.min(at, this.queueTasks.length), 0, item); this.pumpQueue(); };
      const unit = {
        tag: item.tag, source: 'queue', giveBack,
        /**
         * Agent tasks waiting for this instance (placed in by `runAgentTask`, processed by
         * `drainAgentInbox`)
         */
        inbox: [],
        run: async () => {
          try { item.resolve(await this.runQueueItem(item, 'agent', unit)); }
          catch (error) {
            // Cannot borrow the dedicated instance's prerender room: this item was not executed, handed back
            // to the `'queue'` prerender room, not counted as failure
            if (error?.agentGone && !this.closed && !item.signal?.aborted) giveBack();
            else item.reject(error);
          }
        },
      };
      return unit;
    }
    const batch = this.cardBatchPool?.take() ?? null;
    if (batch) this.noteSched('card-batch', 'agent');
    return batch;
  },

  /**
   * **Claim gate for queue mode** (`mechanism/rendering.md` "Agent Priority Is Just Queue Jumping";
   * `AGENT-query-render.md` Section 7, Item 2): whether the Agent dedicated instance can take
   * another normal prerender item at this moment: the local render node uses this to claim an extra
   * snapshot task beyond `maxConcurrent` for it to execute.
   *
   * Conditions are identical to `kickAgentIdle` (`full` mode, dedicated instance open and not reached
   * idle closure, Agent queue empty, not holding a prerender item, not in playback yield), plus no
   * pending items in the normal prerender queue that it can take (if there are, it takes them itself,
   * no need to claim extra). **Does not check the 1-second grace window**: claiming takes a
   * round-trip, so by the time the task arrives the grace window has likely passed; if not,
   * `kickAgentIdle` will wait until it elapses before taking it. Returns false when the dedicated
   * instance is not open: does not launch a new instance just to take prerender.
   */
  agentSpareSlot() {
    if (this.closed || !this.interactive || !modeServesAgent(this.mode) || !modeServesPrerender(this.mode)) return false;
    if (this.agentPending > 0 || this.agentUnit) return false;
    const session = this.lanes.get('agent');
    if (!session || session.expired) return false;
    if (this.backgroundYielding || this.backgroundLeaseUntil > Date.now()) return false;
    const busy = this.queueRunning?.tag ?? null;
    return !this.queueTasks.some(item => item.agentOk && (!item.tag || item.tag !== busy));
  },

  /**
   * Scheduling record (for diagnostics only, `diagnostics().scheduler`): `kind` is which kind of work
   * (`'agent'` = Agent task, `'queue'` / `'preview'` / `'prerender'` = normal prerender queue item,
   * `'card-batch'` = a batch from the background pass), `worker` is which instance started work
   * (`'agent'` = Agent dedicated instance, `'queue'` = prerender room of `'queue'` lane), `waitMs` is
   * how long it waited from enqueue to start (Agent tasks wait for the item held by the dedicated
   * instance to finish; normal prerender waits for items ahead of it). Counts accumulate
   * continuously, details retain the latest 64 entries.
   */
  noteSched(kind, worker, waitMs = null) {
    const stats = (this.schedStats ||= { counts: {}, recent: [] });
    const key = `${kind}@${worker}`;
    stats.counts[key] = (stats.counts[key] ?? 0) + 1;
    stats.recent.push({ kind, worker, at: Date.now(), ...(waitMs === null ? {} : { waitMs }) });
    while (stats.recent.length > 64) stats.recent.shift();
  },

  /**
   * Normal prerender queue finished: pending items cleared, neither instance holds any of its items
   * (`closeNow` awaits it)
   */
  async queueSettled() {
    for (;;) {
      const running = [this.queueRunning?.run, this.agentUnit?.source === 'queue' ? this.laneChains.get('agent') : null].filter(Boolean);
      if (!running.length) {
        if (!this.queueTasks.length) return;
        this.pumpQueue();
        if (!this.queueRunning) return;
        continue;
      }
      await Promise.allSettled(running);
    }
  },

  /**
   * C4: current `wanted` in mirror plugin (page reports "which layers are currently missing near
   * playhead")
   */
  playheadWanted() {
    try { return this.playhead()?.wanted ?? []; } catch { return []; }
  },

  /**
   * C4: which batch `wanted` allowed to jump the queue. For diagnostics only, retains latest 32
   * entries
   */
  notePromotion(record) {
    (this.promotions ||= []).push({ ...record, at: Date.now() });
    while (this.promotions.length > 32) this.promotions.shift();
  },

  /**
   * Read endpoint for end-to-end probe: over-budget frames (A3c), `wanted` queue jumping (C4),
   * prerender set (pinned render 9)
   */
  diagnostics() {
    return { oversize: this._snapshots?.oversize ?? [], promotions: this.promotions ?? [], plans: this.planDiagnostics(),
      streams: this._streams?.status() ?? null, ready: this.ready.describe(), environment: this.environment,
      // Contract F.3: all locks currently in the local lock store
      cardLocks: this.cardLockStore?.list() ?? [],
      // Query rendering schedule (`noteSched`): which instance Agent tasks and normal prerenders start
      // on; current lengths of Agent queue and normal prerender queue
      scheduler: { ...(this.schedStats ?? { counts: {}, recent: [] }), agentPending: this.agentPending, queueWaiting: this.queueTasks.length,
        queueRunning: this.queueRunning?.kind ?? null, agentUnit: this.agentUnit?.source ?? null, agentOpen: this.lanes.has('agent'), agentSpare: this.agentSpareSlot(),
        // Dedicated instance yields to Agent when running queue tasks (AGENT-maint-3): batch boundary yield
        // count, number of Agent tasks executed, total yield duration, most recent
        yields: { ...this.agentYieldStats } },
      // Prerender process mode and the lanes it creates (`prerender-mode.mjs`); editor process
      // (`interactive: false`) has none of these lanes
      mode: { mode: this.mode, lanes: this.interactive ? lanesOfMode(this.mode) : [] },
      // C6.4: these two items are present only when push queue is configured (diagnostics shape is
      // unchanged when not configured)
      ...(this.pushQueue ? { push: this.pushQueue.stats?.() ?? null, adoption: this.lastAdoption ?? null } : {}),
      // Task brief "Jia-2": single-card streams produced in other environments, pulled back in full
      // locally and used by their keys (included only when present; diagnostics shape is unchanged
      // when absent)
      ...(this.streamLocks.size || this.lastForeignStreams ? { foreignStreams: { locks: [...this.streamLocks], last: this.lastForeignStreams ?? null } } : {}) };
  },

  /**
   * Each entry's current prerender set and its card plan summary: `ready-index-probe` relies on it
   * to prove that "cards classified as light at all positions do not produce snapshots", and
   * incidentally exposes `costKey` so the probe can PUT a cost record for a card (that key can only
   * be computed by `plan()` in `card-cache.mjs`). Read-only, does not modify state.
   */
  planDiagnostics() {
    const list = [];
    for (const entry of this.entries?.values?.() ?? []) {
      if (!entry?.cardPlan?.length) continue;
      list.push({
        key: entry.key,
        prerenderSet: entry.prerenderSet instanceof Set ? [...entry.prerenderSet].sort() : null,
        controls: entry.cardPlan.map(control => ({
          clipId: control.clipId, costKey: control.costKey, snapshotKey: control.snapshotKey,
          // M4: probe uses this to verify `snapshotKey === resultKeyOf(contentKey, envFingerprint)`
          contentKey: control.contentKey, envFingerprint: control.envFingerprint,
          // Contract F.3: who holds the lock (`foreign: true` = locking party is another environment, key
          // replaced with locking party's)
          cardLock: control.cardLock ?? null,
          frameMode: control.frameMode ?? control.capabilities?.frameMode ?? null,
          tier: control.snapshotKey ? (control.tier || snapshotTier(control.capabilities)) : 'none',
          picked: this.prerenderPicked(entry, control.clipId),
        })),
      });
    }
    return list;
  },

  async bakery(project, lane = 'agent') {
    const empty = { ...project, tracks: [], media: [] };
    const url = this.origin() + '/?export=1&timeline=' + encodeURIComponent('data:application/json,' + encodeURIComponent(JSON.stringify(empty)));
    const bakery = await openBakery({ url });
    try {
      // M4: environment fingerprint of this process is determined once the first prerender room opens;
      // only then can keys be produced when computing card plan
      await this.ensureEnvironment(bakery);
      // c10a Section 9: before changing pages, finish drawing accumulated prerender small sizes on the
      // old page
      bakery.beforeReset = b => this.flushSmallOn(b);
      await bakery.loadProject(project, { deferCards: true });
      await bakery.page.setViewport({ width: project.width, height: project.height, deviceScaleFactor: this.scaleForLane(lane) });
      await bakery.client.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
      return bakery;
    }
    catch (e) { await bakery.close(); throw e; }
  },

  scaleForLane(lane) {
    // J.4: `'queue'` lane produces the same kind of output as the background pass, using the same scale
    if (lane !== 'background' && lane !== 'queue') return 1;
    const value = Number(process.env.PROMPTCUT_PRERENDER_SCALE || 1);
    return Number.isFinite(value) && value > 0 ? Math.min(3, Math.max(0.5, value)) : 1;
  },

  /** What a full-scene frame must have been produced by to be served: the
   * capture code and the keys of the cards visible at that frame. The entry key
   * already covers the project; these are the inputs it does not. Card keys are
   * unknown (null) until a browser plan has been computed for this entry.
   *
   * The device scale is deliberately not part of it: with
   * PROMPTCUT_PRERENDER_SCALE set, the background lane and the 1x lanes would
   * evict each other's frames forever and full.mov would never complete. Mixed
   * scales in one store predate this check and remain as they were. */
  // eslint-disable-next-line no-unused-vars
  renderSignature(entry, frame, lane) {
    const fps = Number(entry.project.fps) || 30;
    let cards = null;
    if (Array.isArray(entry.cardPlan)) {
      const keys = entry.cardPlan.filter(control => frame >= control.sampling.firstFrame && frame / fps < control.end - 1e-9)
        .map(control => control.key).sort();
      cards = createHash('sha256').update(keys.join('\n')).digest('hex').slice(0, 32);
    }
    return { capture: this.captureCode() || undefined, cards };
  },

  /**
   * `scaleLane`: set viewport (`scaleForLane`) by which lane's scale, default is `lane`. When doing
   * AI panel operation previews or texture prefetches on `'queue'` lane, pass `'preview'` (1x, same as
   * their original scale on the Agent lane).
   */
  async acquire(lane, project, { scaleLane = lane } = {}) {
    // The mode does not accept this lane (`'background'` / `'queue'` in `agent` mode, `'agent'` in `user`
    // mode): reject immediately without opening Chrome.
    // `'background'` is also marked `cancelled`, and the background pass stops following "yield"
    // (cloud-task.md I1)
    const refused = this.interactive ? modeRefusal(this.mode, lane) : null;
    if (refused) throw Object.assign(refused, lane === 'background' ? { cancelled: true } : {});
    // Only the background pass yields to playback while borrowed for prerendering. The `'queue'` lane
    // does not yield here (M6c integration ruling, semantics in product/platforms.md "finish the batch
    // currently on hand"): queue tasks reaching here are already claimed on hand and run until
    // finished; not claiming new ones is governed by the idle gate of this machine's node
    // (`queue-idle.mjs`). In M5b, `'queue'` was also thrown here, and claimed tasks on hand would be
    // treated as retryable failures and released.
    if (lane === 'background' && (this.backgroundYielding || this.backgroundLeaseUntil > Date.now())) throw Object.assign(new Error('Background yielded to playback'), { cancelled: true });
    const previous = this.lanes.get(lane);
    clearTimeout(previous?.timer);
    // Agent dedicated instance: when borrowed to do a prerender, the idle timer expiring only records
    // `expired` (see `release`); if the Agent borrows it again, it is not considered expired
    if (previous) previous.expired = false;
    if (previous) {
      const empty = { ...project, tracks: [], media: [] };
      const url = this.origin() + '/?export=1&timeline=' + encodeURIComponent('data:application/json,' + encodeURIComponent(JSON.stringify(empty)));
      try {
        await previous.bakery.reset(project, url, { deferCards: true });
        await previous.bakery.page.setViewport({ width: project.width, height: project.height, deviceScaleFactor: this.scaleForLane(scaleLane) });
        await previous.bakery.client.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
        return previous.bakery;
      } catch { await previous.bakery.close().catch(() => {}); this.lanes.delete(lane); }
    }
    const bakery = await this.bakery(project, scaleLane);
    if (lane === 'background' && (this.backgroundYielding || this.backgroundLeaseUntil > Date.now())) {
      await bakery.close();
      throw Object.assign(new Error('Background yielded to playback'), { cancelled: true });
    }
    this.lanes.set(lane, { bakery });
    return bakery;
  },

  emptyProject(project = {}) {
    return {
      width: Number(project.width) > 0 ? project.width : 1920,
      height: Number(project.height) > 0 ? project.height : 1080,
      fps: Number(project.fps) > 0 ? project.fps : 30,
      duration: 1,
      tracks: [],
      media: [],
    };
  },

  emptyUrl(project = {}) {
    const empty = this.emptyProject(project);
    return this.origin() + '/?export=1&timeline=' + encodeURIComponent('data:application/json,' + encodeURIComponent(JSON.stringify(empty)));
  },

  async prewarmUser(project = {}) {
    // D5: instances with `interactive: false` (editor process after R7) do not keep a warm Chrome;
    // `agent` mode also does not keep one warm (does not serve user interactive frames)
    if (!this.interactive || !modeServesPrerender(this.mode)) return;
    if (this.userPrewarm) return this.userPrewarm;
    this.userPrewarm = (async () => {
      while (!this.closed && this.userPool.filter(s => !s.dead).length < this.userPoolSize) {
        try {
          const bakery = await this.bakery(this.emptyProject(project), 'user');
          if (this.closed) { await bakery.close(); return; }
          this.userPool.push({ bakery, busy: false, dead: false });
        } catch (e) {
          // A missing browser should be reported by the first request with the
          // original error.  Do not make server startup fail just because the
          // optional hot pair could not be warmed yet.
          this.userPrewarm = null;
          return;
        }
      }
    })().finally(() => { this.userPrewarm = null; });
    return this.userPrewarm;
  },

  dropUserSession(session) {
    session.dead = true;
    const at = this.userPool.indexOf(session);
    if (at >= 0) this.userPool.splice(at, 1);
    void session.bakery?.close().catch(() => {});
  },

  async acquireUser(project, signal, onSession = () => {}) {
    if (signal?.aborted) throw Object.assign(new Error('Frame request cancelled'), { cancelled: true });
    await this.prewarmUser(project);
    const waitStart = Date.now();
    for (;;) {
      if (signal?.aborted) throw Object.assign(new Error('Frame request cancelled'), { cancelled: true });
      const session = this.userPool.find(s => !s.dead && !s.busy);
      if (session) {
        session.busy = true;
        onSession(session);
        try {
          await session.bakery.reset(project, this.emptyUrl(project), { deferCards: true });
          await session.bakery.page.setViewport({ width: project.width, height: project.height, deviceScaleFactor: 1 });
          await session.bakery.client.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
          if (signal?.aborted) throw Object.assign(new Error('Frame request cancelled'), { cancelled: true });
          return session;
        } catch (e) {
          if (e.cancelled) this.releaseUser(session);
          else this.dropUserSession(session);
          throw e;
        }
      }
      // The pair is intentionally bounded.  Waiting here is short in normal
      // use; a watchdog around readFrames will kill a renderer that does not
      // release its slot.
      if (Date.now() - waitStart > USER_RENDER_TIMEOUT_MS) {
        throw Object.assign(new Error(`User preview waited for Chrome for more than ${USER_RENDER_TIMEOUT_MS / 1000} seconds; this stale request was dropped.`), { status: 504, timedOut: true });
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  },

  releaseUser(session) {
    if (!session || session.dead) return;
    session.busy = false;
    if (this.userPool.length > this.userPoolSize) this.dropUserSession(session);
  },

  /**
   * Returns the lane's bakery and starts the idle timer. `background` shuts down if unborrowed for 30
   * seconds; `agent` after 10 minutes (`docs/plan/cloud-task.md` I1: one Chrome, spun up on demand,
   * shut down after 10 minutes idle: previously `/api/cards/dom`'s own Chrome shut down after 90
   * seconds idle, and after merging into agent lane it is managed centrally here). The next `acquire`
   * clears the timer.
   */
  release(lane) {
    const session = this.lanes.get(lane);
    if (!session) return;
    if (lane === 'user') return;
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      if (this.lanes.get(lane) !== session) return;
      // Agent dedicated instance is currently borrowed to do a normal prerender (`kickAgentIdle`): do
      // not shut it down from underneath it; record expiration, and let that side shut it down once done
      if (session.unitRunning) { session.expired = true; return; }
      this.lanes.delete(lane);
      void session.bakery.close().catch(() => {});
    }, lane === 'agent' ? AGENT_IDLE_MS : 30000);
    session.timer.unref?.();
  },

  /** Revoke only speculative B/MOV work; Agent renders keep their own lane. */
  async yieldBackground(owner, ttl = 5000) {
    const already = this.backgroundLeaseUntil > Date.now();
    this.backgroundLeaseVersion = (this.backgroundLeaseVersion || 0) + 1;
    this.backgroundLeaseOwner = owner;
    this.backgroundLeaseUntil = Date.now() + ttl;
    clearTimeout(this.backgroundLeaseTimer);
    this.backgroundLeaseTimer = setTimeout(() => { void this.resumeBackground(owner); }, ttl);
    this.backgroundLeaseTimer.unref?.();
    if (already || this.backgroundYielding) return this.yielding;
    this.backgroundYielding = true;
    this.yielding = (async () => {
      this.pausedPreloads ||= new Map();
      const requiredActive = [...this.generations.values()].some(generation => this.entries.get(generation.key)?.stage === 'required');
      for (const [id, generation] of this.generations) {
        const entry = this.entries.get(generation.key);
        if (entry && entry.status !== 'ready') this.pausedPreloads.set(id, entry);
        // Required work is allowed to finish while playback starts. Direct
        // control/HTML/MOV work observes this abort at its four-frame boundary.
        if (entry?.stage !== 'required') generation.controller.abort();
      }
      const session = this.lanes.get('background');
      if (session && !requiredActive) { clearTimeout(session.timer); this.lanes.delete('background'); await session.bakery.close().catch(() => {}); }
      await Promise.allSettled([...this.entries.values()].map(entry => entry.mov?.suspend()));
      await this.background.catch(() => {});
      await Promise.allSettled([...this.entries.values()].filter(entry => entry.html.size).map(entry => this.save(entry)));
    })().finally(() => { this.backgroundYielding = false; });
    return this.yielding;
  },

  async resumeBackground(owner) {
    if (owner !== this.backgroundLeaseOwner) return;
    const version = this.backgroundLeaseVersion;
    clearTimeout(this.backgroundLeaseTimer);
    await this.yielding?.catch(() => {});
    if (owner !== this.backgroundLeaseOwner || version !== this.backgroundLeaseVersion) return;
    clearTimeout(this.backgroundLeaseTimer); this.backgroundLeaseUntil = 0;
    const paused = [...(this.pausedPreloads?.entries() || [])]; this.pausedPreloads?.clear();
    // Only reschedule the work and reconnect to the original owner: session versions cannot be
    // claimed here (Item 4).
    // If no session stayed on this version during yield (page switched to another version), do not
    // reschedule: the page's next preload will schedule a new one (review #4)
    // During playback yield, the Agent dedicated instance does not accept prerenders
    // (`kickAgentIdle`); once yield ends, it takes them if idle
    this.kickAgentIdle();
    if (!this.closed) for (const [owner, entry] of paused) {
      if (!this.ready.sessionsOn(entry.key).length) continue;
      await this.preload(entry.project, { adopt: false, owner });
    }
  },
};
