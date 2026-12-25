import fs from 'node:fs/promises';
import path from 'node:path';
import { bakeFrames } from '../../bakery/index.mjs';
import { packFrameCache, unpackFrameCache } from '../../lib/frame-archive.mjs';
import { atomic } from '../frame-mov.mjs';
import { SnapshotStore, snapshotTier, rangeHas, rangeCount } from '../snapshot-store.mjs';
import { DEFAULT_READY_SESSION, READY_SESSION_IDLE_MS } from '../ready-index.mjs';
import { resolveFrameSize } from '../../../shared/kernel/frameSize.mjs';
import { isolatedCardProject } from '../../../shared/kernel/isolatedCard.mjs';
import { anchorFrames } from '../../../shared/render/snapshotPick.mjs';
import { cardLockDecision, CARD_LOCK_IDLE_MS } from '../card-lock.mjs';
import { resultKeyOf } from '../../render-node/fingerprint.mjs';
import { createSmallRenderer, SMALL_SUFFIX } from '../../bakery/small-bitmap.mjs';
import { modeServesPrerender } from '../../lib/prerender-mode.mjs';
import { CARD_LOCK_RETRY_MAX, PUSH_SNAPSHOT_SPAN, SMALL_PENDING_MAX, PUSH_NORMAL, PUSH_LOW, exists, PRELOAD_STALE_MS, backfillIdentity } from './layout.mjs';

export const snapshotMethods = {

  /**
   * Cards whose snapshots are produced by queue fine-grained tasks in queue mode (Contract J.5):
   * cacheable cards in the shared tier (isolated single-card render) and local tier (whole-scene
   * render). Uncacheable cards in the shared tier (`sourceDependent`) do not enter the queue, and as
   * usual are only produced by the whole-scene path or pass B (Appendix Section 2). The queue gates
   * of `planForQueue` and `recordSnapshots` use the same criterion.
   */
  queueHandles(control) {
    if (!control?.snapshotKey || !control.clipId) return false;
    const caps = control?.capabilities ?? {};
    const tier = control.tier || snapshotTier(caps);
    if (tier === 'local' || (tier === 'shared' && control.cacheable === true)) return true;
    if (tier === 'none') {
      const stateful = control.frameMode === 'stateful' || caps.frameMode === 'stateful' || control.needPrerendering === true || caps.need_prerendering === true || caps.needPrerendering === true;
      const compositing = control.compositing ?? caps.compositing ?? 'unknown';
      return stateful && (compositing !== 'sourceDependent' || control.cacheable === true);
    }
    return false;
  },

  /** clipIds where `queueHandles` is true in this entry's card plan (cached by plan object) */
  queueHandledClips(entry) {
    const plan = entry?.cardPlan;
    if (!Array.isArray(plan)) return new Set();
    if (entry.queueHandledPlan !== plan) {
      entry.queueHandledPlan = plan;
      entry.queueHandledSet = new Set(plan.filter(control => this.queueHandles(control)).map(control => control.clipId));
    }
    return entry.queueHandledSet;
  },

  /**
   * pinned render 9: **Only prerender cards in the prerender set `plan.prerenderSet` (the union of
   * cards classified as heavy at any position)**: cards classified as light at all positions do not
   * produce snapshots and do not enter the ready index.
   *
   * The set is calculated by `adoptCardPlan` using the same `planPipelines` on both ends according to
   * measured `costs`; when there is no cost record at all, `prerenderSetOfPlan` falls back to
   * declarations (`declaredHeavy`) itself. When the set has not been computed at all (has not gone
   * through `adoptCardPlan`, such as callers manually constructing entries), it does not filter.
   */
  prerenderPicked(entry, clipId) {
    const set = entry?.prerenderSet;
    if (!(set instanceof Set)) return true;
    return set.has(clipId);
  },

  /**
   * Track streams are only provided for cards **classified as heavy on this machine**
   * (`basePrerenderSet`, excluding clips that entered via prerender retry): prerender retry plans
   * (the `backfill` tier of old pages; since 2026-10-07, online pages always send normal-priority
   * manifest plans, this tier has no new publishers and is kept only to recognize old pages during
   * deployment transitions) do not cut over to streams, and producing streams for light cards that
   * entered the set for it is just wasted effort. Falls back to `prerenderPicked` when there is no
   * base set.
   */
  streamPicked(entry, clipId) {
    const base = entry?.basePrerenderSet;
    if (!(base instanceof Set)) return this.prerenderPicked(entry, clipId);
    return base.has(clipId);
  },

  /**
   * Prerender retry (c10a Contract Section 17) (the `backfill` tier of old pages; since 2026-10-07,
   * online pages always send normal-priority manifest plans; this tier has no new publishers and is
   * kept only to recognize old pages during deployment transitions): for clips classified as heavy
   * and lacking output in the asset service, the page publishes a prerender retry plan task with a
   * clip manifest; the node claiming it records the clips from the manifest here as "this content of
   * this card needs to be produced", so they enter this version's prerender set (`prerenderPicked` is
   * true: fine-grained tasks can render them, they are listed in the layer table, and the online page
   * retrieves small size based on this).
   *
   * Recorded by "project id → clip + content identity", not by entry: the same version of a project
   * may have more than one entry on this machine (pushed by the page, fetched from the document
   * service); whichever writes the layer table must include prerender retry clips, otherwise the two
   * sides write alternately and they appear and disappear on the page. If the content identity
   * changes (this card's parameters were modified), it no longer counts: new content has no output,
   * and the page will send another prerender retry. Only recorded in memory, and invalidated with the
   * process just like the queue.
   * Returns the number of newly recorded clips.
   */
  addBackfill(entry, clipIds) {
    const projectId = entry?.project?.id;
    if (!projectId || !Array.isArray(entry.cardPlan)) return 0;
    const want = new Set((clipIds ?? []).filter(id => typeof id === 'string' && id));
    if (!want.size) return 0;
    this._backfill ??= new Map();
    let keys = this._backfill.get(projectId);
    if (!keys) this._backfill.set(projectId, (keys = new Set()));
    let added = 0;
    for (const control of entry.cardPlan) {
      if (!want.has(control?.clipId)) continue;
      const id = backfillIdentity(entry, control);
      if (id && !keys.has(id)) { keys.add(id); added++; }
    }
    if (!added) return 0;
    for (const other of this.entries?.values?.() ?? []) {
      if (other?.project?.id === projectId && Array.isArray(other.cardPlan)) this.applyBackfill(other);
    }
    this.publishLayerMap(entry);
    return added;
  },

  /** Merges clips into this entry's prerender set according to prerender retry registrations
   * (`basePrerenderSet` ∪ registered clips whose content identity matches) */
  applyBackfill(entry) {
    const base = entry?.basePrerenderSet;
    if (!(base instanceof Set)) return;
    const keys = this._backfill?.get(entry.project?.id);
    const extra = [];
    if (keys?.size) {
      for (const control of entry.cardPlan ?? []) {
        if (!control?.clipId || base.has(control.clipId)) continue;
        const id = backfillIdentity(entry, control);
        if (id && keys.has(id)) extra.push(control.clipId);
      }
    }
    const next = extra.length ? new Set([...base, ...extra].sort()) : base;
    const cur = entry.prerenderSet;
    if (cur instanceof Set && cur.size === next.size && [...next].every(id => cur.has(id))) return;
    entry.prerenderSet = next;
  },

  /** clipId → { tier, key }: which tier and which key the control subtree frozen by the whole-scene
   * path should land on. Only `plan` in `card-cache.mjs` holds the shared key (calculated by
   * `cardSnapshotIdentity`), so here we recognize `entry.cardPlan` (the copy saved in `preload`); if
   * unavailable, do not write to the snapshot store. Cards not in the prerender set are never given a
   * target: the whole-scene path (`recordSnapshots` / `renderLocalSnapshots`) therefore produces
   * nothing for them (pinned render 9). */
  snapshotTargets(entry) {
    const plan = entry.cardPlan;
    if (!plan?.length) return null;
    if (entry.snapshotPlan !== plan || entry.snapshotTargetSet !== entry.prerenderSet || entry.snapshotLockEpoch !== this.cardLockEpoch) {
      entry.snapshotPlan = plan;
      entry.snapshotTargetSet = entry.prerenderSet;
      entry.snapshotLockEpoch = this.cardLockEpoch;
      entry.snapshotTargetMap = new Map(plan
        // Contract F.3 "do not produce frames for the locking party": cards locked by other environments
        // are not given a target, and the whole-scene path (including the anchor frame pass) does not write
        // them
        .filter(control => control.clipId && control.snapshotKey && control.cardLock?.foreign !== true && this.prerenderPicked(entry, control.clipId))
        .map(control => [control.clipId, { tier: control.tier || snapshotTier(control.capabilities), key: control.snapshotKey, capabilities: control.capabilities,
          // Used to acquire the lock before writing frames: lock key of the shared tier and this machine's
          // own fingerprint
          contentKey: control.contentKey, envFingerprint: control.ownEnvFingerprint ?? control.envFingerprint }])
        .filter(([, target]) => target.tier === 'shared' || target.tier === 'local'));
    }
    return entry.snapshotTargetMap;
  },

  /**
   * This machine acquires the lock before writing frames for a shared-tier target (Contract F.3
   * "acquire lock before rendering"). If there is no lock store, it is not a shared tier, or there is
   * no content key or fingerprint, it is always treated as acquired (does not participate in
   * locking). If it cannot be acquired (the page just locked this card first), reorder the entry's
   * card plan according to the lock store and return false: the caller will no longer write HTML
   * snapshots for this card on this pass.
   */
  acquireCardLock(entry, target, controls = null) {
    const store = this.cardLockStore;
    if (!store || target?.tier !== 'shared' || !target.contentKey || !target.envFingerprint) return true;
    let granted = true;
    try { granted = store.acquire(target.contentKey, target.envFingerprint, 'prerender').granted; } catch { return true; }
    // If not acquired: reorder by lock store. If lock was just created: record `cardLock` on control
    // (visible in diagnostics), key unchanged
    const unmarked = list => Array.isArray(list) && list.some(control => control?.contentKey === target.contentKey && !control.cardLock);
    if (!granted || unmarked(entry?.cardPlan) || unmarked(controls)) this.reapplyCardLocks(entry, controls);
    return granted;
  },

  /**
   * The control HTML frozen by the whole-scene path (C2) is simultaneously written into the A3a
   * snapshot store (`<root>/controls-html/<shared key>/` and
   * `<root>/controls-local/<entry.key>/<shared key>/`).
   *
   * The legacy `entry.controls` → `html-manifest.json` is **retained as well**: today's playback and
   * export still read from that manifest (`renderState` / `unpackFrameCache`), and pulling it now
   * would directly cause missing material. While both coexist, the snapshot store is the
   * "destination" and the manifest is the "current state"; the read side switches only after step 4.
   *
   * `belowDependent` (frosted glass) can only be produced by this whole-scene path: its result is
   * affected by lower layers and cannot be drawn in an isolated project. Its local tier key in this
   * version falls back to the whole project's `entry.key` according to A3a first (coarser: any change
   * in the project changes `entry.key` and invalidates the entire local tier); `localSceneKey` and
   * "shared key + position of active controls in lower layers" are matters for later.
   */
  recordSnapshots(entry, controls, options = undefined) {
    let targets = this.snapshotTargets(entry);
    if (!targets?.size || !controls?.length) return;
    /*
     * Queue mode (Contract J.5: "no longer run the snapshot portion of the original background pass;
     * anchor frames, streams, and whole scene are produced by preload as before"): for cards produced
     * by queue fine-grained tasks (`queueHandles`), the whole-scene path (pass B, the MOV pass, frames
     * recorded along with Agent queries) only records full-frame HTML and no longer writes their
     * snapshots along the way; the anchor frame pass still writes as usual. `entry.queueSnapshots` is
     * only set by preload in queue mode; when not set (switch is off, and all existing callers),
     * nothing is skipped here.
     */
    const handled = entry.queueSnapshots === true && options?.anchors !== true ? this.queueHandledClips(entry) : null;
    for (const control of controls) {
      if (handled?.has(control.id)) continue;
      const target = targets.get(control.id);
      if (!target || !Number.isInteger(control.frame)) continue;
      // Contract F.3 "acquire lock before rendering": acquire lock before each frame enters the batch for
      // shared tier; if cannot be acquired (page just locked this card), do not write this frame; card
      // plan has been reordered by lock store, and after re-fetching target this card no longer has a
      // target
      if (this.acquireCardLock && !this.acquireCardLock(entry, target)) {
        targets = this.snapshotTargets(entry) ?? new Map();
        continue;
      }
      const entryKey = target.tier === 'local' ? entry.key : undefined;
      const batches = (entry.snapshotPending ||= new Map());
      const id = `${target.tier}\u0000${entryKey ?? ''}\u0000${target.key}`;
      // #9: writing frames, checking size, and merging index are done together by the snapshot store's
      // `batch` (committed once 4 frames accumulate). A3c's general fallback remains as usual: the
      // oversized frame is **written to disk as usual**, but does not enter the ready index and is not
      // delivered: that layer is treated as missing material (paste an earlier qualified snapshot, or
      // transparent if none), and records a diagnostic; R6-14: frame number is recorded in index.json's
      // `oversize`, skipped on the next pass.
      if (!batches.has(id)) batches.set(id, this.snapshots().batch({ tier: target.tier, entryKey, key: target.key, clipId: control.id, capabilities: target.capabilities }));
      const batch = batches.get(id);
      const html = control.html;
      entry.snapshotChain = (entry.snapshotChain || Promise.resolve()).then(async () => {
        // The snapshot store is a side path: write failures must not bring down the entire prerender
        // pipeline (the old manifest was still written successfully).
        try { await batch.add(control.frame, html); } catch {}
      });
    }
  },

  /** Wait for this batch of frames to commit (writing files + merging index, done together by
   * snapshot store's `batch`), then send all ready ranges for this layer at this moment according to
   * C3 (full semantics). Batches with all oversized frames still write index (R6-14), just without
   * sending `layer`. */
  async flushSnapshots(entry) {
    try { await entry.snapshotChain; } catch {}
    const batches = entry.snapshotPending;
    if (!batches?.size) return;
    entry.snapshotPending = new Map();
    for (const batch of batches.values()) {
      try {
        const index = await batch.close();
        /*
         * Question F (`server/test/ready-stale-flush.test.mjs`): the page has already switched to the next
         * version before this batch of the old entry finishes committing. The batch is written to disk as
         * usual (the snapshot store is content-addressed, so other versions can still use it); whether it
         * is published is determined by the gate in `publishLayer`: only enters sessions whose current
         * version is precisely this entry.
         */
        // Contract F.3: this card is currently locked on another environment (layer has been swapped to the
        // locking party's key), so this machine no longer sends layers for this batch to avoid swapping the
        // layer back
        const lockedAway = batch.tier === 'shared' && (entry.cardPlan ?? []).some(control =>
          control?.clipId === batch.clipId && control.cardLock?.foreign === true && control.snapshotKey !== batch.key);
        if (index && batch.written && !lockedAway) this.publishLayer(entry, { clipId: batch.clipId, snapshotKey: batch.key }, batch.tier, index.frames);
      } catch {}
    }
  },

  async save(entry) {
    const work = (entry.saveChain || Promise.resolve()).catch(() => {}).then(() => this.saveNow(entry)).then(() => this.flushSnapshots(entry));
    entry.saveChain = work;
    return work;
  },

  async saveNow(entry) {
    const version = entry.recordVersion;
    if (entry.savedVersion !== undefined && entry.savedVersion === version) return;
    const encoded = packFrameCache(entry.dir, entry.key, entry.html, entry.controls, {
      fps: entry.project.fps || 30,
    });
    await atomic(path.join(entry.dir, 'html-manifest.json'), encoded);
    entry.savedVersion = version;
    if (entry.recordVersion !== version) return;
    // Re-open our own archive so the hot pipeline keeps compressed blocks and
    // only a small expanded window, rather than every full HTML string.
    const archive = unpackFrameCache(encoded, entry.key, { dir: entry.dir, spillDir: path.join(entry.dir, 'html-cache') });
    // Concurrent playback batches may record new frames during the disk write.
    // Do not replace their live map with the older archive snapshot.
    if (entry.recordVersion === version) {
      const dispose = entry.disposeArchive;
      entry.html = archive.frames;
      entry.controls = archive.controls;
      entry.createControl = archive.createControl;
      entry.disposeArchive = archive.dispose;
      dispose?.();
    }
  },

  /** Abort the background generations of owners that stopped asking (PRELOAD_STALE_MS).
   * Background passes run one after another, so a generation nobody waits
   * for would otherwise hold every later project behind its whole pipeline. */
  retireStalePreloads(owner, now = Date.now()) {
    for (const [other, generation] of this.generations) {
      if (other === owner || now - generation.seenAt <= PRELOAD_STALE_MS) continue;
      // A generation that has finished running has no work to kill: keep it, otherwise its owner's next
      // keepalive preload will rerun the entire background pass (two tabs killing each other, each
      // rerunning every 30 seconds, Item 4 review #1). A new session visiting for the first time will
      // still rerun a pass (mostly hitting cache), and thereafter takes "return directly for the same
      // entry". Only delete those unqueried for a long time to avoid staying resident
      if (this.entries.get(generation.key)?.status === 'ready' && now - generation.seenAt <= READY_SESSION_IDLE_MS) continue;
      generation.controller.abort();
      this.generations.delete(other);
    }
  },

  /**
   * Background prerender for this version of the page. **Sole source of session "current version"**
   * (Item 4 business decision 2): `session` is the session of the page mirror (brought from the body
   * by HTTP `/preload`; if omitted by scripts, it is the default session), `localRev` is the page's
   * revision number. `adopt: false` (those rescheduled after yielding) only queues work without
   * touching any session's version.
   *
   * `queue` (Contract J.5): `true` = passed by `/preload` route in queue mode, `false` = fallback to
   * this machine producing on its own (when unable to connect to document service); if omitted
   * (default, all existing callers), leaves the mode recorded on entry untouched.
   * Ji-2: after removing HTML snapshots for each card, anchor frames are directly marked ready,
   * streams update as usual, and writing PNG/MOV for whole scene and legacy full-frame channel
   * remains as before.
   *
   * @param {any} project
   * @param {{ session?: string, localRev?: unknown, adopt?: boolean, owner?: string, ticket?: number, queue?: boolean }} [options]
   */
  async preload(project, { session = DEFAULT_READY_SESSION, localRev, adopt = true, owner: as = undefined, ticket: issued = undefined, queue = undefined } = {}) {
    // `agent` mode does not prerender (cloud-task.md I1): queue nothing, return `{ skipped: 'agent' }`,
    // and route returns to caller as usual
    if (this.interactive && !modeServesPrerender(this.mode)) return { skipped: this.mode };
    session = typeof session === 'string' ? session : DEFAULT_READY_SESSION;
    // `ticket`: the HTTP entry point took a ticket for it before waiting for the mirror (by arrival
    // order, not by completion order, review #6)
    const ticket = adopt ? (issued ?? this.ready.request(session)) : undefined;
    const entry = await this.entry(project);
    // Storage usage: keys used by this opened version are marked in-use (record whole scene and local
    // tier first when the plan has not been computed, then `recordCardPlan` records all after computed)
    this.usage?.touchEntry(entry);
    if (queue !== undefined) entry.queueSnapshots = queue === true;
    if (adopt) {
      // During the phase computing entry, a newer preload arrives for the same session: this request is
      // invalidated: do not claim, and do not schedule background work (scheduling would kill the
      // background generation just started for the newer version)
      if (this.ready.stale(session, ticket, localRev)) return entry;
      // The same content key can be reused by a new session; the old session's full-frame MOV / video may
      // still occupy the background queue.
      // When the card plan is already on hand, recalculate the set by latest costs first and revoke old
      // layers for cards classified as light, so pipeline decisions for the new session do not take
      // effect only after the entire video finishes. Background still fills missing frames per this set.
      if (entry.cardPlan?.length) this.adoptCardPlan(entry, entry.cardPlan);
      this.adoptSession(session, entry, localRev, ticket);
      // c10a Section 9: when switching back to a version whose plan is already computed (undo, switching
      // back and forth), the layer table also switches back to this version
      if (entry.cardPlan?.length) this.publishLayerMap(entry);
    }
    // Background generation is partitioned by session (two tabs each have one generation and do not
    // kill each other); default session uses project id as before
    const owner = as ?? (session !== DEFAULT_READY_SESSION ? `session:${session}` : (project.id || 'active'));
    const now = Date.now();
    this.retireStalePreloads(owner, now);
    const previous = this.generations.get(owner);
    if (previous?.key === entry.key && !previous.controller.signal.aborted && !['error', 'cancelled', 'partial'].includes(entry.status)) {
      previous.seenAt = now;
      return entry;
    }
    previous?.controller.abort();
    const controller = new AbortController();
    this.generations.set(owner, { key: entry.key, controller, seenAt: now });
    entry.status = 'queued';
    this.background = this.background.catch(() => {}).then(async () => {
      if (controller.signal.aborted) return;
      let bakery;
      // Contract F.8 Item 2: cards deferred during this pass and still fresh when judged again at the end
      // are periodically re-evaluated when the pass ends
      const deferredCards = [];
      try {
        entry.status = 'html';
        const count = Math.max(1, Math.floor(project.duration * (project.fps || 30)));
        bakery = await this.acquire('background', entry.project);
        const browserPlan = await this.browserCardPlan(bakery);
        await this.ensureCardLocks();
        let cardPlan = [];
        try { cardPlan = browserPlan ? entry.cardCache.plan(browserPlan) : []; } catch {}
        if (browserPlan) this.adoptCardPlan(entry, cardPlan);
        // c10a Section 9: this version's layer table is written to the content store, from which the online
        // page pulls prerender small size by manifest
        if (browserPlan && !controller.signal.aborted) this.publishLayerMap(entry);
        // C6.4 Section 5: when a push queue is configured (can connect to asset service and document
        // service), check the manifest in content store by this version's card plan first, pull segments
        // already produced by other machines, then start the background pass: segments pulled will not be
        // rendered again on this machine. Does nothing here if not configured
        if (browserPlan && this.pushQueue && !controller.signal.aborted) {
          try { await this.adoptFromManifests(entry, this.pushQueue.content, this.pushQueue.client, { signal: controller.signal }); } catch {}
          // Task brief "Jia-2": another environment (produced by online page itself) already has the full
          // single-card stream; pull it back and use its key, this machine does not re-produce
          try { await this.adoptForeignStreams(entry, this.pushQueue.content, this.pushQueue.client, { signal: controller.signal }); } catch {}
        }
        entry.stage = 'required';
        if (!controller.signal.aborted) {
          entry.anchorsReady = true;
          this.ready.markDone(entry.key);
        }
        // R8 / G4: start track stream production. It has its own session (`streamPool`), does not occupy
        // this lane, nor wait for it: here it merely hands this version's stream to the producer
        if (!controller.signal.aborted) void this.streamProducer()?.update(entry).catch(() => {});
        // Ji-2: retain the branch in fillCardControls that writes controls/<key> PNG/MOV for legacy
        // full-frame channel
        deferredCards.push(...(await this.fillCardControls(entry, bakery, controller.signal, cardPlan.filter(c => c.cacheable && c.needPrerendering), { share: true })) ?? []);
        // Ji-2: remove local tier snapshot pass renderLocalSnapshots
        await this.fillRequiredScene(entry, bakery, controller.signal, cardPlan);
        if (this.playback?.playing) { entry.status = 'partial'; return; }
        entry.stage = 'direct';
        deferredCards.push(...(await this.fillCardControls(entry, bakery, controller.signal, cardPlan.filter(c => c.cacheable && !c.needPrerendering), { share: true })) ?? []);
        // `size === count` is not enough for a sparse archive: a foreground
        // request can contain exactly `count` entries while still missing one
        // frame and containing an out-of-range index.  C must only start after
        // B has every frame in the canonical 0..count-1 range.
        const complete = entry.html.size === count && [...Array(count).keys()].every(n => entry.html.has(n));
        if (!complete) {
          const blockFrames = Math.max(1, Math.min(16, Math.round(project.fps || 30)));
          await bakeFrames(bakery, { out: entry.dir, frames: `0-${count - 1}`, snapshotOnly: true,
            signal: controller.signal, onSnapshot: async (n, html, controls) => {
              this.record(entry, n, html, controls);
              // Publish small increments: a 60-second batch of frozen 1080p
              // HTML can take seconds to compress even when spills bound RAM.
              if ((n + 1) % blockFrames === 0) await this.save(entry);
            } });
          await this.save(entry);
        }
        entry.status = 'mov';
        // MOV must contain the full scene, including media. Its pass shares
        // the already warm background Chrome but deliberately uses the live
        // full-frame capture path; HTML snapshots have media removed.
        await this.fillMov(entry, controller.signal, bakery);
        entry.status = 'video';
        await this.prerender(entry, bakery, controller.signal);
        entry.status = 'ready';
        entry.stage = 'ready';
      } catch (e) {
        entry.status = controller.signal.aborted ? 'cancelled' : 'error';
        entry.error = controller.signal.aborted ? null : String(e.message || e);
        // A cancelled MOV pass leaves its stream open; closing the pipeline
        // later would publish that prefix as the whole movie. Drop the stream;
        // the next pass replays the PNGs.
        if (controller.signal.aborted) await entry.mov?.suspend().catch(() => {});
      } finally {
        if (entry.stage !== 'ready') entry.stage = undefined;
        if (bakery && this.lanes.get('background')?.bakery === bakery) this.release('background');
        if (deferredCards.length && !controller.signal.aborted) this.scheduleCardLockRetry(entry, deferredCards, controller.signal);
        // Storage usage: record once more after this pass finishes (track stream is only available then);
        // when a tick arrives, check once whether eviction is needed
        this.usage?.touchEntry(entry);
        this.usage?.afterBatch();
      }
    });
    return entry;
  },

  /** A3a HTML snapshot store (<root>/controls-html, <root>/controls-local). Coexists with
   * `entry.cardCache` (PNG/MOV, used by legacy full-frame channel and export): the latter will be
   * deleted together with the legacy channel, and before then is written as usual, otherwise export
   * and the legacy playback path will lack material. */
  snapshots() {
    if (this._snapshots) return this._snapshots;
    const store = new SnapshotStore(this.root);
    /*
     * Snapshot hook in C6.4 Section 4: each time `commitSnapshots` (which `batch` also goes through)
     * finishes writing a batch, each segment covered by this batch enters the push queue. When no push
     * queue is configured and small size is not enabled, return `commitSnapshots`'s own promise as is:
     * no extra tick, no extra writes.
     */
    const commit = store.commitSnapshots.bind(store);
    store.commitSnapshots = args => {
      const done = commit(args);
      // Standalone render host: has no push queue, but small size is enabled (`enableSmallTier`), so
      // still record this batch's small sizes
      if (!this.pushQueue && !this.smallTierEnabled()) return done;
      return done.then(index => {
        if (this.pushQueue) { try { this.enqueueSnapshotPush(args); } catch {} }
        // c10a Section 9: prerender small sizes for the same batch of frames (only when push queue is
        // configured and this process already has a running prerender Chrome; does not block this batch)
        try { this.scheduleSmallSnapshots(args); } catch {}
        return index;
      });
    };
    return this._snapshots = store;
  },

  /**
   * Shared key / local tier directory key → corresponding control in card plan (push hook needs
   * its `count`, `contentKey`, and capabilities).
   * Local tier is only looked up in that entry's plan; shared tier is looked up across all active
   * entries (keys are content-addressed, so any entry is the same).
   */
  controlForSnapshotKey(tier, entryKey, key) {
    const match = control => control && (control.snapshotKey === key) && (control.tier || snapshotTier(control.capabilities)) === tier;
    if (tier === 'local') return (this.entries.get(entryKey)?.cardPlan ?? []).find(match) ?? null;
    for (const entry of this.entries.values()) {
      const hit = (entry.cardPlan ?? []).find(match);
      if (hit) return hit;
    }
    return null;
  },

  /**
   * Card-level push priority (A5): `canvasHeavy`, media effect card, `unknown`, `belowDependent`
   * (and `context`, which is also below-dependent), or local tier → 1 `low`;
   * Remaining shared tiers → 0 `normal`. Chunk-level (over half `data:image`, oversized frames)
   * is computed by the push queue when it reaches this segment, taking the lower one.
   */
  cardPushPriority(control, tier, capabilities) {
    if (tier === 'local') return PUSH_LOW;
    const caps = capabilities ?? control?.capabilities ?? {};
    if (caps.canvasHeavy === true || control?.capabilities?.canvasHeavy === true) return PUSH_LOW;
    const compositing = caps.compositing ?? control?.compositing ?? control?.capabilities?.compositing;
    // Shared tier by definition only has independent / sourceDependent; here only explicitly written
    // below-dependent values are recognized, unwritten does not count (no guessing)
    if (compositing === 'unknown' || compositing === 'belowDependent' || compositing === 'context') return PUSH_LOW;
    if (this.isGraphCardControl(control)) return PUSH_LOW;
    return PUSH_NORMAL;
  },

  /**
   * Whether this card is a media effect card (H). The server-side card plan currently has no field
   * to determine it (`isGraphCard` in `split.mjs` is also injected by caller, defaulting to false),
   * so it returns false by default; only recognizes `graphCard: true` explicitly written on control.
   * Recorded as questionable in the report.
   */
  isGraphCardControl(control) {
    return control?.graphCard === true || control?.capabilities?.graphCard === true;
  },

  /**
   * Body of snapshot hook: which segments this batch of frames from `commitSnapshots` falls into;
   * each segment enters the push queue once (the queue deduplicates itself).
   * Segments use the same slicing method as `split.mjs`: starting from local frame 0, one segment
   * every `PUSH_SNAPSHOT_SPAN` frames, with the last segment up to `count - 1` (when this card
   * cannot be found in card plan, `count` is unknown, so calculate by full segment span).
   *
   *   Shared tier: `resultKey = sharedKey` (directory key);
   *   Local tier: `resultKey = resultKeyOf("<entryKey>/<contentKey>", fingerprint)`,
   *           `dirKey` is on-disk directory key (E.9). Local tier must find this card in card
   *           plan to compute result key; if not found, it does not enter the queue.
   *
   * Frames pulled from asset service (`applyResult` with `adopted: true`) do not enter the queue:
   * they are already on the asset service.
   */
  enqueueSnapshotPush(args) {
    const queue = this.pushQueue;
    if (!queue || !args || args.adopted === true) return 0;
    const { tier, key } = args;
    if ((tier !== 'shared' && tier !== 'local') || !key) return 0;
    const frames = (args.items ?? []).map(item => item?.localFrame).filter(frame => Number.isInteger(frame) && frame >= 0);
    if (!frames.length) return 0;
    const entryKey = tier === 'local' ? args.entryKey : null;
    if (tier === 'local' && !entryKey) return 0;
    const control = this.controlForSnapshotKey(tier, entryKey, key);
    let resultKey = key;
    if (tier === 'local') {
      const fp = control?.envFingerprint ?? this.envFingerprint;
      if (!control || !fp) return 0;
      resultKey = resultKeyOf(`${entryKey}/${control.contentKey ?? control.snapshotKey}`, fp);
    }
    const span = PUSH_SNAPSHOT_SPAN;
    const count = Number.isInteger(control?.count) && control.count > 0 ? control.count : null;
    const priority = this.cardPushPriority(control, tier, args.capabilities);
    const canvasHeavy = args.capabilities?.canvasHeavy === true || control?.capabilities?.canvasHeavy === true;
    let queued = 0;
    for (const from of new Set(frames.map(frame => frame - (frame % span)))) {
      const to = count !== null && from < count ? Math.min(count - 1, from + span - 1) : from + span - 1;
      // Contract Section 9 Item 1: enqueue takes effect synchronously; returned promise is write to
      // disk; hook does not wait for it
      void Promise.resolve(queue.enqueue({ kind: 'snapshot', tier, resultKey, dirKey: key, entryKey, range: { from, to }, canvasHeavy }, priority)).catch(() => {});
      queued++;
    }
    return queued;
  },

  /**
   * Body of stream hook (called every time `StreamProducer.storeSegment` finishes writing a segment):
   * enqueues the segment it belongs to into the push queue; streams are all treated as 1 `low`.
   * Segments start from this stream's `firstSegment`, with one segment every `PUSH_STREAM_SEGMENTS`
   * segments, and the last segment up to `lastSegment` (same as `split.mjs`).
   */
  /*
   * ---------------------------------------------------------------- Prerender small size (c10a Section 9)
   *
   * After render node produces a batch of HTML snapshots (after `commitSnapshots` finishes writing),
   * on the **same prerender room** (before it changes page, when old page is idle, `flushSmallOn`),
   * captures each frame of this batch into a small WebP bitmap (`bakery/small-bitmap.mjs`: content
   * inside clip box, scaled into 800×600 per project aspect ratio), and writes it to
   * `<localFrame>.small.webp` in the same directory as snapshots (`index.json` and
   * `<localFrame>.html` remain completely untouched). Once written, the segment containing this
   * batch is enqueued once more into the push queue: small bitmaps are pushed along with the segment
   * to the asset service (`px`), with the manifest containing a `small` table
   * (`artifact-transfer.mjs`).
   *
   * Ji-2 (contract, 2026-10-13): prerender small size has been discontinued, two tiers changed to one
   * tier, smallTierEnabled is always false.
   */
  smallTierEnabled() {
    return false;
  },

  /**
   * Standalone render host (`startHostNode` in `vite-plugin-frames.ts`) has no push queue, and
   * artifacts are pushed by sinks on each project node: it is also a render node, and per
   * `product/rendering.md` "two tiers" and c10a Section 9 ("generated together by render nodes
   * (queue nodes in desktop app, standalone render hosts)"), it likewise needs to produce small size:
   * call here to enable before starting node. Once enabled, `commitSnapshots` still records small
   * sizes for each batch and draws them upon page change; sink completion condition still requires
   * two tiers (`docs/archive/agent-reports/AGENT-xnode-dedup.md`: when host only pushes
   * original size, other nodes claiming segments it completed can only backfill small sizes,
   * unable to deduplicate).
   */
  enableSmallTier() {
    this.smallTierForced = true;
  },

  /**
   * This batch needs small sizes generated: record them (without waiting, without launching Chrome),
   * and when next time a prerender room changes page, draw them on **the page to be discarded**
   * (`flushSmallOn`). Why not open another page on the spot: opening a second controlled page
   * concurrently in Chrome with frame control (`--enable-begin-frame-control`) was empirically
   * measured to freeze ready waiting on that prerender room page ("export page not ready after 60s");
   * whereas a prerender room originally needs to `reset` and switch to a new page before each batch
   * starts work, and the old page is idle at this time.
   * Returns whether it was recorded. If too many accumulate (this process has not changed page for
   * a long time), only keep the newest `SMALL_PENDING_MAX` frames.
   */
  scheduleSmallSnapshots(args) {
    if (!this.smallTierEnabled() || !args || args.adopted === true) return false;
    const { tier, key } = args;
    if ((tier !== 'shared' && tier !== 'local') || !key) return false;
    const items = (args.items ?? []).filter(item => Number.isInteger(item?.localFrame) && item.localFrame >= 0 && typeof item.html === 'string');
    if (!items.length) return false;
    const pending = this.smallPending ??= [];
    pending.push({ ...args, items });
    let frames = pending.reduce((n, job) => n + job.items.length, 0);
    while (frames > SMALL_PENDING_MAX && pending.length > 1) { frames -= pending.shift().items.length; this.smallStats.dropped++; }
    return true;
  },

  /**
   * All currently generating prerender small sizes settle (awaited before `collectSnapshotResult`
   * lists manifest; if none are generating, resolves immediately without rendering)
   */
  whenSmallSettled() {
    return (this.smallChain ?? Promise.resolve()).catch(() => {});
  },

  /**
   * Prerender room is about to change page (`beforeReset` called at start of `reset` / `resetWith`
   * in `chrome.mjs`): finish drawing recorded small sizes on this page.
   * This page will be closed immediately; changing viewport or hiding root node on it will not
   * affect subsequent rendering.
   */
  flushSmallOn(bakery) {
    const jobs = this.smallPending?.splice(0) ?? [];
    if (!jobs.length || this.closed || !this.smallTierEnabled()) return this.whenSmallSettled();
    this.smallChain = (this.smallChain || Promise.resolve()).catch(() => {}).then(async () => {
      const started = Date.now();
      const renderer = createSmallRenderer(bakery);
      for (const job of jobs) {
        try { await this.writeSmallSnapshots(job, renderer); }
        catch (error) { this.smallStats.failed++; this.smallStats.lastError = String(error?.message ?? error); break; }
      }
      // Diagnostic (does not alter behavior): cumulative time spent drawing small sizes (needed by
      // segment duration in queue fine-grained tasks)
      this.smallStats.ms = (this.smallStats.ms ?? 0) + (Date.now() - started);
    });
    return this.smallChain;
  },

  /** Writes this batch of small bitmaps to snapshot directory; skips existing. Returns count written */
  async writeSmallSnapshots(args, renderer) {
    if (this.closed || !renderer) return 0;
    const { tier, key } = args;
    const entryKey = tier === 'local' ? args.entryKey : null;
    const control = this.controlForSnapshotKey(tier, entryKey, key);
    const width = Number(control?.appearance?.width), height = Number(control?.appearance?.height);
    if (!control || !(width > 0) || !(height > 0)) { this.smallStats.skipped += args.items.length; return 0; }
    const box = resolveFrameSize(control.appearance?.frame, { width, height });
    const dir = this.snapshots().dir({ tier, entryKey, key });
    await fs.mkdir(dir, { recursive: true });
    let written = 0;
    for (const item of args.items) {
      if (this.closed) break;
      const file = path.join(dir, `${item.localFrame}${SMALL_SUFFIX}`);
      if (await exists(file)) continue;
      const webp = await renderer.renderHtml({ html: item.html, projectWidth: width, projectHeight: height, boxWidth: Number(box.w) || width, boxHeight: Number(box.h) || height });
      await atomic(file, webp);
      written++;
    }
    this.smallStats.written += written;
    // Small bitmaps are pushed along with the segment (push queue deduplicates by segment; segments
    // currently pushing are pushed once more after finishing)
    if (written) { try { this.enqueueSnapshotPush({ ...args, adopted: false }); } catch {} }
    return written;
  },

  /**
   * The generation half of queue fine-grained task "considered complete only after both tiers are
   * pushed successfully" (c10a Section 9): for frames in this segment that **already have original
   * size but lack small size**, read HTML back from frame store, record into pending small sizes to
   * draw (`scheduleSmallSnapshots`), and draw them during upcoming page change (`flushPendingSmall`).
   *
   * Where these frames come from: produced before this process configured a push queue (e.g., the
   * batch of anchor frames and playhead rendered before shared config was written and before
   * prerender process restart: this is how the 5 frames missing from 295/300 occurred in Alibaba
   * Cloud demo 2026-09-27), dropped after accumulating too many, failed in previous generation, or
   * exited process after recording without drawing. When scheduling small sizes only by newly
   * produced frames, segments containing these frames have complete original sizes but will
   * permanently miss those few small size frames.
   * Returns how many frames were scheduled. Ji-2: prerender small size has been discontinued,
   * smallTierEnabled() always returns false, reading no files.
   */
  async scheduleMissingSmall(entry, control, range) {
    if (!this.smallTierEnabled() || !control?.snapshotKey || !range) return 0;
    const tier = control.tier || snapshotTier(control.capabilities);
    if (tier !== 'shared' && tier !== 'local') return 0;
    const entryKey = tier === 'local' ? entry?.key : undefined;
    if (tier === 'local' && !entryKey) return 0;
    const target = { tier, entryKey, key: control.snapshotKey };
    const store = this.snapshots();
    const index = await store.snapshotIndex(target);
    const dir = store.dir(target);
    const last = Number.isInteger(control.count) ? Math.min(range.to, control.count - 1) : range.to;
    const items = [];
    for (let frame = Math.max(0, range.from); frame <= last; frame++) {
      if (!rangeHas(index.frames, frame) && !rangeHas(index.oversize, frame)) continue;
      if (await exists(path.join(dir, `${frame}${SMALL_SUFFIX}`))) continue;
      let html;
      try { html = await fs.readFile(path.join(dir, `${frame}.html`), 'utf8'); } catch { continue; }
      items.push({ localFrame: frame, html });
    }
    if (!items.length) return 0;
    const scheduled = this.scheduleSmallSnapshots({ tier, ...(entryKey ? { entryKey } : {}), key: control.snapshotKey, clipId: control.clipId, capabilities: control.capabilities, items });
    return scheduled ? items.length : 0;
  },

  /**
   * Queue fine-grained task finalization: if there are still recorded undrawn small sizes, change
   * page once on this prerender room to draw them (pre-navigation hook `flushSmallOn`), and restore
   * page to a clean empty project (matching its state when borrowed via `acquire`). After task
   * returns, sink immediately lists manifest, and small sizes cannot be left to "next time someone
   * changes page": that local-tier pass, as well as a segment where the whole segment already has
   * original sizes and only lacks small sizes, might never have anyone change page again.
   * If there is nothing pending to draw, do nothing.
   */
  async flushPendingSmall(bakery, project, lane = 'queue') {
    if (!bakery || !this.smallPending?.length || this.closed) return false;
    await bakery.reset(project, this.emptyUrl(project), { deferCards: true });
    await bakery.page.setViewport({ width: project.width, height: project.height, deviceScaleFactor: this.scaleForLane(lane) });
    await bakery.client.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    return true;
  },

  /**
   * Scheduling point for C4: Which local frame this batch should start from.
   *
   * When the mirror plugin has `wanted` reported by the page (missing layers near the playhead),
   * the batch containing it runs first; otherwise it falls back to sequential batches.
   * **Do not interrupt the currently running batch**: This function is only called between batches.
   */
  nextBatchStart(pending, control) {
    const ordered = [...pending].sort((a, b) => a - b);
    for (const item of this.playheadWanted()) {
      if (item?.clipId !== control.clipId) continue;
      const local = Number(item.frame) - control.sampling.firstFrame;
      if (!Number.isInteger(local) || local < 0 || local >= control.count) continue;
      const start = local - (local % 4);
      if (!pending.has(start) || start === ordered[0]) continue;
      console.log(`[frames] wanted: batches ${start}~${Math.min(start + 3, control.count - 1)} of clip ${control.clipId} moved up (sequential batch was ${ordered[0]})`);
      // Prerender process stdout was captured by the editor process (`vite-plugin-prerender`'s `keep`),
      // and the end-to-end probe cannot see the line above; so log an entry for the same event as well,
      // read via `/api/frames/diagnostics`.
      this.notePromotion({ clipId: control.clipId, start, instead: ordered[0], frame: Number(item.frame) });
      return start;
    }
    return ordered[0];
  },

  /**
   * C2's local-tier pass: **A single whole-scene render pass serves all local-tier cards on that
   * frame** (not one pass per card).
   *
   * Why isolated single-card cannot be used: `isolatedCardProject` strips away lower-layer scenes,
   * leaving frosted glass with no background to sample; likewise, `unknown` cards (custom cards,
   * composite card clips with parts) cannot get their required context.
   *
   * Why the existing callback in `renderMovFrames` cannot be reused: Its `requested` only contains
   * frames missing in MOV, `onSnapshot` is also blocked by `!entry.html.has(n)`, and the `htmlFrames`
   * replay path never enters `bakeFrames` at all.
   *
   * Parameters are pinned strictly per C2: `targetFrames: frames`, `fullFrame: true` (without it,
   * frame window planning at `bake.mjs:69` does not take effect), `snapshotOnly: false` (guard at
   * `bake.mjs:281`; changing to `true` turns off frame window planning and skips `prepareFrameMedia`
   * in `shoot`, whereas local-tier cards are precisely frosted glass / `unknown` cards: If the asset
   * layer is not prepared, snapshots capture the wrong visual), `writeFrames: false`,
   * `snapshotFrames: new Set(frames)`. **As a result, an extra unconsumed PNG is captured per frame;
   * this is a known cost.**
   *
   * `frames` = Union of **global** frames missing from any local-tier card in the local-tier index.
   */
  /**
   * `options.shouldStop` (AGENT-maint-3, only passed for queue fine-grained tasks running on Agent
   * dedicated instances): Queried once every 4 committed frames; if true, stops after this frame,
   * finalizes accumulated batches and dispatches layers as usual, and returns the stopped frame
   * (global frame number); returns undefined if not stopped.
   */
  async renderLocalSnapshots(entry, frames, bakery, signal, { shouldStop = null } = {}) {
    const targets = this.snapshotTargets(entry);
    if (!targets?.size) return;
    const locals = new Map([...targets].filter(([, target]) => target.tier === 'local'));
    const list = [...new Set(frames ?? [])].filter(n => Number.isInteger(n) && n >= 0).sort((a, b) => a - b);
    if (!locals.size || !list.length) return;
    const capabilities = new Map((entry.cardPlan ?? []).map(control => [control.clipId, control.capabilities]));
    /**
     * clipId → snapshot store batched write (#9: Write frames + check size + merge index in one step,
     * A3c / R6-14 oversize frames recorded into `oversize`)
     */
    const batches = new Map();
    const stop = shouldStop ? new AbortController() : null;
    let stoppedAfter, seen = 0;
    try {
    await bakeFrames(bakery, {
      out: entry.dir, targetFrames: list, snapshotOnly: false, fullFrame: true, writeFrames: false, signal: stop ? AbortSignal.any([signal, stop.signal].filter(Boolean)) : signal,
      snapshotFrames: new Set(list),
      // Each item in the `__pcCreateSnapshot` output has only id (= clipId) / frame / html, and
      // **does not contain a shared key**: Keys are reverse-looked up using the card plan's
      // `control.clipId` ↔ `control.snapshotKey`.
      onSnapshot: async (_frame, _html, produced) => {
        if (signal?.aborted) return;
        for (const item of produced ?? []) {
          const target = locals.get(item.id);
          if (!target || !Number.isInteger(item.frame)) continue;
          if (!batches.has(item.id)) batches.set(item.id, this.snapshots().batch({ tier: 'local', entryKey: entry.key, key: target.key, clipId: item.id, capabilities: capabilities.get(item.id) }));
          try { await batches.get(item.id).add(item.frame, item.html); }
          catch { continue; }
        }
        seen++;
        if (stop && seen % 4 === 0 && _frame < list[list.length - 1] && shouldStop()) { stoppedAfter = _frame; stop.abort(); }
      },
    });
    } catch (error) {
      if (!(stop?.signal.aborted && !signal?.aborted && stoppedAfter !== undefined)) throw error;
    }
    // Cancelled midway: Batches already committed are in the index (disk state matches index);
    // uncommitted frames are discarded and backfilled in the next pass
    if (signal?.aborted) return;
    for (const [clipId, batch] of batches) {
      const index = await batch.close();
      if (index && batch.written) this.publishLayer(entry, { clipId, snapshotKey: batch.key }, 'local', index.frames);
    }
    return stoppedAfter;
  },

  /**
   * Which **global** frames the whole-scene path needs to render: If a card in a given tier is still
   * missing a snapshot at this frame, this frame must be rendered (union: A single whole-scene render
   * pass serves all cards of the same tier on that frame). Also dispatches existing intervals as
   * `layer` (C3).
   *
   *   `tiers`      Only inspect these tiers (the local-tier pass passes `['local']`, the anchor-frame
   *                pass needs both tiers);
   *   `restrictTo` Only pick among these global frames (the anchor-frame pass passes the anchor frame
   *                set; omitted = all).
   */
  async missingSnapshotFrames(entry, { tiers = ['local'], restrictTo = null } = {}) {
    const plan = entry.cardPlan;
    if (!plan?.length) return [];
    const fps = Number(entry.project.fps) || 30;
    const only = restrictTo ? new Set(restrictTo) : null;
    const wanted = new Set();
    for (const control of plan) {
      // pinned render 9: Cards not in the prerender set do not produce snapshots, so there are no
      // "missing frames" to speak of
      if (!this.prerenderPicked(entry, control.clipId)) continue;
      const tier = control.snapshotKey ? (control.tier || snapshotTier(control.capabilities)) : 'none';
      if (!tiers.includes(tier)) continue;
      const entryKey = tier === 'local' ? entry.key : undefined;
      const index = await this.snapshots().snapshotIndex({ tier, entryKey, key: control.snapshotKey });
      if (index.count) this.publishLayer(entry, control, tier, index.frames);
      // Contract F.3 "do not produce frames for the locking party": Cards locked by other environments
      // dispatch their existing intervals as usual (the line above, with the locking party's key),
      // but their frames are not considered "missing": The whole-scene path does not render for them
      if (control.cardLock?.foreign === true) continue;
      // R6-14: Frames discarded due to being oversize are not considered "missing": They have already
      // been rendered once and classified as oversize once
      if (index.count + rangeCount(index.oversize) >= control.count) continue;
      for (let local = 0; local < control.count; local++) {
        if (rangeHas(index.frames, local) || rangeHas(index.oversize, local)) continue;
        const global = local + control.sampling.firstFrame;
        if (global / fps >= control.end - 1e-9) break;
        if (!only || only.has(global)) wanted.add(global);
      }
    }
    return [...wanted].sort((a, b) => a - b);
  },

  /**
   * C2 **Prerender anchor frames first**: Do not start remaining background prerendering until
   * all anchor frames are ready.
   *
   * Anchor frame set = each clip's `mountFrameOf`, `clipFrameSpan`'s `last + 1`, and frame 0
   * (last sentence of C1; formulas are in `src/render/snapshotPick.mjs`, identical on both sides).
   * This pass takes the whole-scene path, so shared-tier and local-tier cards are produced together:
   * C4's "backtracking within the same interval" relies on that exact clip start frame being ready
   * early, so that scrubbing a cold cache to frame 1000 has something to paste.
   */
  async fillAnchorSnapshots(entry, bakery, signal) {
    const fps = Number(entry.project.fps) || 30;
    const count = Math.max(1, Math.floor(entry.project.duration * fps));
    const clips = (entry.project.tracks || []).flatMap(track => track.clips || []);
    const anchors = anchorFrames(clips, fps).filter(frame => frame >= 0 && frame < count);
    const frames = await this.missingSnapshotFrames(entry, { tiers: ['shared', 'local'], restrictTo: anchors });
    if (!frames.length) { entry.anchorsReady = true; return this.ready.markDone(entry.key); }
    await bakeFrames(bakery, {
      out: entry.dir, targetFrames: frames, snapshotOnly: false, fullFrame: true, writeFrames: false, signal,
      snapshotFrames: new Set(frames),
      // `anchors`: In queue mode, anchor frames are still produced by this pass (J.5), see `recordSnapshots`
      onSnapshot: (n, html, controls) => this.record(entry, n, html, controls, { anchors: true }),
    });
    await this.flushSnapshots(entry);
    if (!signal?.aborted) { entry.anchorsReady = true; this.ready.markDone(entry.key); }
  },

  /**
   * For the card currently being processed by the background pass, hand unstarted batches (head of
   * batch in `pending`) to the Agent dedicated instance to borrow when idle (`takeAgentUnit`).
   * Only one batch (4 frames) is borrowed at a time, taking the rearmost batch: The background pass
   * itself works from front to back (the C4 `wanted` batch is still done by the background pass
   * first), so neither side competes for the same batch.
   * Borrowed batches run the same `runBatch` on the Agent dedicated instance's own prerender bakery;
   * storing snapshots (`commitSnapshots` serialized per key) and PNG caching (`MovFrameStore.put`
   * serialized per store) already accommodate concurrent writes for different frames of the same card.
   * Finalizing this card (`cardCache.finish`, spawning ffmpeg to encode MOV) is only done by the
   * background pass, and only after borrowed batches have settled: So two places will never finalize
   * the same card concurrently.
   * If a borrowed batch errors (not aborted), it is returned to `pending` for the background pass
   * to redo.
   */
  openCardBatchPool({ control, pending, stolen, signal, runBatch }) {
    const pool = {
      tag: `card:${control.key}`,
      take: () => {
        if (this.cardBatchPool !== pool || signal?.aborted || !pending.size) return null;
        const first = Math.max(...pending);
        pending.delete(first);
        let settle;
        const item = { first, done: new Promise(resolve => { settle = resolve; }) };
        stolen.add(item);
        const finish = () => { stolen.delete(item); settle(); };
        return {
          tag: pool.tag, source: 'card-batch',
          giveBack: () => { if (!signal?.aborted) pending.add(first); finish(); },
          run: async agentBakery => {
            try { await runBatch(agentBakery, first, first); }
            catch {
              if (!signal?.aborted) {
                pending.add(first);
                // The dedicated instance's prerender bakery might be broken: Close it (reopened by the next Agent
                // task) to avoid repeatedly borrowing it when idle and repeatedly failing
                this.dropAgentSession(agentBakery);
              }
            }
            finally { finish(); }
          },
        };
      },
    };
    this.cardBatchPool = pool;
    this.kickAgentIdle();
    return pool;
  },

  closeCardBatchPool(pool) {
    if (this.cardBatchPool === pool) this.cardBatchPool = null;
  },

  /**
   * Close that prerender bakery of the Agent dedicated instance (only while it is still `bakery`);
   * reopened when the next Agent task calls `acquire`
   */
  dropAgentSession(bakery) {
    const session = this.lanes.get('agent');
    if (!session || session.bakery !== bakery) return;
    clearTimeout(session.timer);
    this.lanes.delete('agent');
    void Promise.resolve(session.bakery.close?.()).catch(() => {});
  },

  /**
   * 5th parameter (contract J.4, only passed by the queue executor's `renderCardSnapshotRange`;
   * preload never passes it):
   *   `range`   `{ from, to }` closed interval of local frames: Batches only start from batches
   *             covering this interval (start point aligned to 4 frames), and frames for generating
   *             snapshots only take those missing within the interval; the PNG branch, lock checks,
   *             and frames within the batch remain as before;
   *   `onBatch` Called once after each batch is committed with
   *             `({ control, first, frames, snapshotFrames })` (used for progress).
   *   `share`   Passed as `true` by the background pass: Allows unstarted batches for each card to be
   *             borrowed by the Agent dedicated instance when idle (`openCardBatchPool`, "Ordinary
   *             prerender tasks accepted when Agent queue is empty" under "Agent priority is merely
   *             queue jumping" in `mechanism/rendering.md`). When no dedicated instance is open and
   *             idle, nobody borrows, behaving identically to omitting it. Not used with `range`.
   *   `yieldPoint` / `shouldYield`  Provided by `runQueueItem` when a queue fine-grained task runs
   *             on an Agent dedicated instance (AGENT-maint-3): At batch boundaries (4 frames), queries
   *             `shouldYield()`, and if an Agent task is waiting, `await yieldPoint()` to let it run
   *             first. When running batch-by-batch, this occurs between two batches; during a single-pass
   *             forward run (`singlePass`), stops this pass after committing a 4-frame block
   *             (cancellation only takes effect between two frames, so the page is not in midway),
   *             and after yielding, resumes forward execution from the next unrendered batch: Start
   *             point remains aligned to 4 frames, exactly identical to batches run batch-by-batch,
   *             without redoing already committed frames.
   * When omitted, behavior is byte-for-byte identical to the original.
   */
  async fillCardControls(entry, bakery, signal, controls = null, { range = null, onBatch = null, timing = null, singlePass = false, share = false, yieldPoint = null, shouldYield = null } = {}) {
    // Diagnostics (no behavior change): If `timing` is provided, accumulate time spent on page
    // switching, frame pushing, and storing (segmented duration of queue fine-grained tasks,
    // recorded into executor.render by `prerender-executor.mjs`)
    const clock = timing ? () => Date.now() : null;
    const add = (k, ms) => { if (timing) timing[k] = (timing[k] ?? 0) + ms; };
    if (!controls) {
      const browserPlan = await this.browserCardPlan(bakery);
      if (!browserPlan) return [];
      try { controls = entry.cardCache.plan(browserPlan); } catch { return []; }
    }
    // Contract F.3: Locks may have changed after card plan was recorded (page just saved measurement
    // frames); reorder according to the lock store before starting work
    this.reapplyCardLocks(entry, controls);
    const store = this.cardLockStore;
    /*
     * Defer list (contract F.3's `'defer'`): Cards the locking party may still be producing are moved
     * to the end first and evaluated once more after remaining cards are finished (`lastChance`);
     * if still `'defer'`, skip this pass, put into `skipped`, and return to caller: At the end of the
     * background pass, schedule a re-evaluation after `cardLockIdleMs` accordingly (contract F.8
     * clause 2, `scheduleCardLockRetry`).
     */
    const skipped = [];
    const work = controls.filter(control => control.cacheable).map(control => ({ control, lastChance: false }));
    for (let at = 0; at < work.length; at++) {
      const { control, lastChance } = work[at];
      if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { cancelled: true });
      // Which tier to take is determined by review table capabilities, not by `cacheable`:
      // Shared tier = independent / sourceDependent and stateful; other stateful
      // (including belowDependent and unknown) are local tier; non-stateful do not produce snapshots.
      // Local tier can only appear here on explicitly passed controls: On regular paths,
      // snapshots for belowDependent / unknown are produced by C2's whole-scene path (`renderLocalSnapshots`).
      // Without a shared key, addressing is impossible (manually constructed control, and callers
      // not yet wired to a key), so snapshots are not written.
      // pinned render 9: Cards not in the prerender set use `target = null`: Do not write snapshots,
      // do not update index.json, do not dispatch `layer`. The PNG branch (legacy full-frame channel
      // and data for `renderState`) remains as usual; otherwise `?preview=legacy` will lack data.
      const tier = control.snapshotKey && this.prerenderPicked(entry, control.clipId)
        ? (control.tier || snapshotTier(control.capabilities)) : 'none';
      const entryKey = tier === 'local' ? entry.key : undefined;
      let target = tier === 'none' ? null : { tier, entryKey, key: control.snapshotKey };
      // C2: The HTML side has an additional completeness criterion: `count` in `index.json` is
      // **existing frame count** (`rangeCount` in `snapshot-store.mjs`), and complete =
      // `index.count === control.count`. `hasComplete` on the PNG side cannot govern it: Within the
      // same pass, PNG may be complete while snapshots are missing a section.
      let index = target ? await this.snapshots().snapshotIndex(target) : { count: 0, frames: [], oversize: [] };
      let published = false;
      /*
       * Contract F.3 "do not produce frames for the locking party": This card is locked on another
       * environment (key is already the locking party's, and `index` also checks the locking party's key).
       *   'reuse'    Locking party is complete: Dispatch its layer, HTML branch does not produce
       *              (`target` treated as null), PNG branch remains as usual;
       *   'defer'    Locking party is still fresh: Move to the end and evaluate once more; if still fresh,
       *              skip this pass;
       *   'takeover' Locking party is idle and incomplete: Transfer lock to this machine, switch all
       *              controls with the same content key back to own key, first dispatch layer with
       *              intervals currently existing under own key (may be empty): Over the wire this is a
       *              whole-layer key swap, page drops frames from the old environment: Then produce as usual.
       */
      if (target && tier === 'shared' && control.cardLock?.foreign === true && store && control.contentKey) {
        const ownFingerprint = control.ownEnvFingerprint ?? null;
        const complete = index.count + rangeCount(index.oversize) >= control.count;
        const decision = cardLockDecision({ lock: store.get(control.contentKey), ownFingerprint, complete, now: Date.now(), idleMs: this.cardLockIdleMs ?? CARD_LOCK_IDLE_MS });
        if (decision === 'defer') {
          if (!lastChance) {
            if (index.count) this.publishLayer(entry, control, tier, index.frames);
            work.push({ control, lastChance: true });
          } else skipped.push(control);
          continue;
        }
        if (decision === 'reuse') {
          if (index.count) this.publishLayer(entry, control, tier, index.frames);
          published = true;
          target = null;
        } else {
          if (decision === 'takeover' && ownFingerprint) store.takeover(control.contentKey, ownFingerprint, 'prerender');
          this.reapplyCardLocks(entry, controls);
          target = { tier, entryKey, key: control.snapshotKey };
          index = await this.snapshots().snapshotIndex(target);
          if (decision === 'takeover') {
            this.publishRelocked(entry, controls, control, index.frames);
            published = true;
          }
        }
      }
      // R6-14: Frames discarded due to being oversize count as "already processed": Otherwise
      // `htmlComplete` would always be false, re-rendering the whole card every pass, re-evaluating
      // oversize, and discarding again.
      let htmlComplete = !target || index.count + rangeCount(index.oversize) >= control.count;
      /*
       * Contract F.3 "must acquire lock before rendering" + F.8 clause 1 "must acquire lock even if
       * this machine already has results": When encountering a shared-tier card, acquire lock with the
       * local fingerprint, regardless of whether this machine is already complete: To prevent cards
       * that this machine already finished producing but lack a lock file (cache predating lock store)
       * from being preempted by the page's measurement frames. If lock cannot be acquired (page just
       * preemptively locked it), this card will no longer write HTML snapshots in this pass; card plan
       * has been reordered according to the lock store.
       */
      if (target && tier === 'shared'
        && !this.acquireCardLock(entry, { tier, contentKey: control.contentKey, envFingerprint: control.ownEnvFingerprint ?? control.envFingerprint }, controls)) {
        target = null;
        htmlComplete = true;
      }
      if (target && index.count && !published) this.publishLayer(entry, control, tier, index.frames);
      if (htmlComplete && await entry.cardCache.hasComplete(control)) continue;
      const isolated = this.isolatedCardProject(entry.project, control);
      // A small batch retains Chrome state inside a stateful card, while every
      // batch boundary remains cancellable/schedulable.  `fullFrame` is vital:
      // the cache image is a full transparent stage, never a crop to be framed
      // again during composition.
      //
      // C4: Batch boundaries are schedulable points: Before each batch begins, read
      // `latestPlayhead().wanted` from the mirror plugin; the batch containing it runs first, then
      // returns to sequential batches (`nextBatchStart`).
      const pending = new Set();
      if (range) {
        // J.4: Only run batches covering [from, to]; batch start points are still aligned to 4 frames,
        // exactly identical to batches when rendering the whole card in one pass
        const last = Math.min(range.to, control.count - 1);
        for (let first = Math.max(0, range.from - (range.from % 4)); first <= last; first += 4) pending.add(first);
      } else for (let first = 0; first < control.count; first += 4) pending.add(first);
      const inRange = range ? n => n >= range.from && n <= range.to : () => true;
      /*
       * A range (`range`) of a queue fine-grained task run as a single pass (`singlePass`, determined by
       * `renderCardSnapshotRange` according to `queueSinglePass`):
       * Batches originally to be run for this range are merged into one batch: The frame set is identical
       * to the union of running batch-by-batch, switching pages only once and replaying from the mount
       * frame only once. When running batch-by-batch, each batch must switch to a new page (the prerender
       * bakery refetches hundreds of modules) and replay from the mount frame to the start of the batch;
       * across a 60-frame range, page switching accounts for more than half the time
       * (`docs/archive/agent-reports/AGENT-uc-latency.md`). A single-pass forward run and pushing from the
       * start batch-by-batch produce identical pixels for DOM cards (M7 probe P2,
       * `docs/archive/agent-reports/AGENT-m7-probe.md`); canvas cards are not equivalent and do not take
       * this path (see `queueSinglePass`). Storing is committed every 4 frames as usual (granularity for
       * progress and layer dispatching remains unchanged).
       */
      const oneBatch = !!(range && singlePass && pending.size > 1);
      if (timing) timing.singlePass = oneBatch;
      /*
       * A batch (or an entire range for `oneBatch`) is completed on a given prerender bakery: Switch
       * pages, push frames, store, and dispatch layers. During the background pass (`share`), an idle
       * Agent dedicated instance can borrow unstarted batches (`openCardBatchPool`) and run the same
       * function on its own prerender bakery.
       */
      /**
       * A single-pass forward run stops after committing this frame (yielding to the Agent);
       * null = did not stop
       */
      let stoppedAfter = null;
      const runBatch = async (bkr, first, lastFirst, stop = null) => {
        const localFrames = Array.from({ length: Math.min(lastFirst + 4, control.count) - first }, (_, n) => first + n);
        // C2: Frame set narrowed down to **frames missing for this card** (subtracted based on existing
        // intervals in `index.json` for that key). The PNG branch still requires all frames as usual
        // (`targetFrames` left untouched); only the snapshot generation branch is narrowed down.
        // R6-14: Frames already classified as oversize are also subtracted, avoiding rendering them again
        // for nothing
        const missing = target ? localFrames.filter(n => inRange(n) && !rangeHas(index.frames, n) && !rangeHas(index.oversize, n)) : [];
        const t0 = clock?.();
        const small0 = timing ? (this.smallStats.ms ?? 0) : 0;
        await bkr.reset(isolated, this.emptyUrl(isolated), { deferCards: true });
        await bkr.page.setViewport({ width: isolated.width, height: isolated.height, deviceScaleFactor: this.scaleForLane('background') });
        const t1 = clock?.();
        if (timing) { add('resetMs', t1 - t0); add('smallMs', (this.smallStats.ms ?? 0) - small0); timing.batches = (timing.batches ?? 0) + 1; timing.resetMaxMs = Math.max(timing.resetMaxMs ?? 0, t1 - t0); }
        const produced = [];
        // Committed once per batch (4 frames) rather than per frame: Writing frame files, checking size,
        // and merging index.json are done in one step by the snapshot store (#9).
        // A3c: Oversize frames are written to disk as usual, but do not enter the ready index and are
        // not delivered (diagnostics recorded in the snapshot store); R6-14: Frame numbers are recorded into
        // `oversize`, skipped on the next pass. When a key has thousands of frames, read-modify-write on
        // a small JSON cannot match batch amortization.
        const commitProduced = async () => {
          if (!produced.length || signal?.aborted || !this.prerenderPicked(entry, control.clipId)) return;
          const c0 = clock?.();
          index = await this.snapshots().commitSnapshots({ ...target, clipId: control.clipId, capabilities: control.capabilities, items: produced.splice(0) });
          // C3: When this layer's interval grows, dispatch a full `layer`
          if (index.written.length) this.publishLayer(entry, control, tier, index.frames);
          if (timing) add('commitMs', clock() - c0);
        };
        // During a single-pass forward run (`oneBatch`), commit once and report progress once every 4
        // frames as usual: Commit as soon as 4 captured frames accumulate (snapshots for this frame
        // were already generated before capturing)
        const shotChunk = [];
        const flushChunk = async () => {
          await commitProduced();
          const frames = shotChunk.splice(0);
          if (frames.length && onBatch && !signal?.aborted) onBatch({ control, first: frames[0], frames, snapshotFrames: frames.filter(n => missing.includes(n)) });
          // Yield to the Agent: After committing this block, stop this pass if there are still frames
          // remaining (frame pushing will not proceed at the start of the next frame)
          if (stop && frames.length && frames[frames.length - 1] < localFrames[localFrames.length - 1] && shouldYield?.()) {
            stoppedAfter = frames[frames.length - 1];
            stop.abort();
          }
        };
        const bakeSignal = stop ? AbortSignal.any([signal, stop.signal].filter(Boolean)) : signal;
        let baked;
        try {
          baked = await bakeFrames(bkr, { out: path.join(this.root, 'controls', control.key), targetFrames: localFrames,
          snapshotOnly: false, fullFrame: true, writeFrames: false, signal: bakeSignal,
          snapshotFrames: new Set(missing),
          onFrame: async (frame, png) => {
            const put = await entry.cardCache.put(control.key, frame, png, () => !signal?.aborted);
            if (oneBatch) { shotChunk.push(frame); if (shotChunk.length >= 4) await flushChunk(); }
            return put;
          },
          // In an isolated project, the target clip is the only visible output, so matching `control.clipId`
          // in this frame's control list identifies this card's subtree. `data-pc-local-frame` is the
          // card's own local frame, consistent with the isolated project's frame number (clip is translated
          // to -phase), but the one carried in the snapshot result still prevails: Directories are
          // addressed by local frames.
          onSnapshot: async (frame, html, items) => {
            if (!target || signal?.aborted || !this.prerenderPicked(entry, control.clipId)) return;
            const own = (items || []).find(item => item.id === control.clipId);
            if (!own || !Number.isInteger(own.frame)) return;
            produced.push({ localFrame: own.frame, html: own.html });
          } });
        } catch (error) {
          // A pass stopped for yielding: Committed blocks are all in the store; no frames were pushed after
          // the moment of stopping (cancellation only takes effect between two frames)
          if (stop?.signal.aborted && !signal?.aborted && stoppedAfter !== null) { produced.length = 0; shotChunk.length = 0; return; }
          throw error;
        }
        const t2 = clock?.();
        if (timing) { add('bakeMs', t2 - t1); add('advancedFrames', Number(baked?.advancedFrames) || 0); add('shotFrames', localFrames.length); }
        if (oneBatch) await flushChunk();
        else {
          await commitProduced();
          if (onBatch && !signal?.aborted) onBatch({ control, first, frames: localFrames, snapshotFrames: missing });
        }
      };
      // Batches borrowed by the Agent dedicated instance and not yet completed (only present during `share`):
      // Must wait for them before finalizing (`finish`) this card
      const stolen = new Set();
      const pool = share && !range && !oneBatch ? this.openCardBatchPool({ control, pending, stolen, signal, runBatch }) : null;
      try {
        while (pending.size || stolen.size) {
          if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { cancelled: true });
          // The remaining batches are all held by the Agent dedicated instance: wait for one of them to settle
          // (batches that error while borrowed are returned to `pending`, and work resumes here)
          if (!pending.size) { await Promise.race([...stolen].map(item => item.done)); continue; }
          // Batch boundary: if an Agent task is waiting for this instance, let it run first (only queue
          // fine-grained tasks running on a dedicated instance have a `yieldPoint`)
          if (yieldPoint && shouldYield?.()) {
            const y0 = clock?.();
            await yieldPoint();
            if (timing) { add('yieldMs', clock() - y0); timing.yields = (timing.yields ?? 0) + 1; }
            if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { cancelled: true });
          }
          const first = oneBatch ? Math.min(...pending) : this.nextBatchStart(pending, control);
          const lastFirst = oneBatch ? Math.max(...pending) : first;
          const all = oneBatch ? [...pending] : null;
          if (oneBatch) pending.clear(); else pending.delete(first);
          stoppedAfter = null;
          await runBatch(bakery, first, lastFirst, oneBatch && yieldPoint ? new AbortController() : null);
          // Sequential push stops to yield: unexecuted batches (start point after the stopped frame) are
          // released back, and the next round yields first before resuming sequential push from them
          if (stoppedAfter !== null) for (const f of all) if (f > stoppedAfter) pending.add(f);
        }
      } finally {
        if (pool) this.closeCardBatchPool(pool);
        // Even if this pass is aborted, wait for borrowed batches to stop (they watch the same signal),
        // to avoid anything still writing to this card after finalization
        if (stolen.size) await Promise.allSettled([...stolen].map(item => item.done));
      }
      if (!signal?.aborted) {
        const f0 = clock?.();
        await entry.cardCache.finish(control);
        if (timing) add('finishMs', clock() - f0);
      }
    }
    // `fillCardControls` shares the background Chrome with the mandatory
    // complete-scene pass. Restore its normal project before snapshot/MOV.
    const r0 = clock?.();
    await bakery.reset(entry.project, this.emptyUrl(entry.project), { deferCards: true });
    await bakery.page.setViewport({ width: entry.project.width, height: entry.project.height, deviceScaleFactor: this.scaleForLane('background') });
    if (timing) add('restoreMs', clock() - r0);
    return skipped;
  },

  /**
   * Re-evaluate deferred cards once (Contract F.8 item 2; `mechanism/rendering.md`: local takes over
   * after the locking party has been stopped for a period of time).
   *
   * If there are still `'defer'` cards (`controls`, tracked by `clipId`) when the background pass
   * finishes, set a one-time `unref` timer that triggers after `cardLockIdleMs`. When triggered, all
   * three conditions must be satisfied simultaneously: this version's `signal` has not aborted, there
   * are still sessions whose current version is this entry, and these cards are still in the
   * prerender set: only then schedule a mini pass into the `this.background` serial chain: borrow
   * the `'background'` prerender room and run `fillCardControls` only for these cards (same
   * `signal`). Upon re-evaluation: deliver if the locking party is complete, take over if it has
   * become idle, and schedule once more if still fresh; the same version (the same entry) is
   * scheduled at most `CARD_LOCK_RETRY_MAX` times, then waits for the next version.
   *
   * The timer is cleared when `signal` aborts (this version is replaced) or on `close()`, so it will
   * not hang the process.
   */
  scheduleCardLockRetry(entry, controls, signal) {
    const clipIds = [...new Set((controls ?? []).map(control => control?.clipId).filter(Boolean))];
    if (!clipIds.length || this.closed || signal?.aborted || !entry) return false;
    const state = (entry.cardLockRetry ||= { count: 0, timer: null });
    if (state.count >= CARD_LOCK_RETRY_MAX) return false;
    state.count++;
    if (state.timer) { clearTimeout(state.timer); this.cardLockTimers?.delete(state.timer); }
    const onAbort = () => {
      if (!state.timer) return;
      clearTimeout(state.timer);
      this.cardLockTimers?.delete(state.timer);
      state.timer = null;
    };
    const timer = setTimeout(() => {
      this.cardLockTimers?.delete(timer);
      if (state.timer === timer) state.timer = null;
      signal?.removeEventListener?.('abort', onAbort);
      this.retryDeferredCards(entry, clipIds, signal);
    }, this.cardLockIdleMs ?? CARD_LOCK_IDLE_MS);
    timer.unref?.();
    state.timer = timer;
    this.cardLockTimers?.add(timer);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    return true;
  },

  /**
   * Timer triggers: schedule that mini pass only if all three conditions are met (see
   * `scheduleCardLockRetry`). Returns the Promise for the scheduled pass, or null if not scheduled.
   */
  retryDeferredCards(entry, clipIds, signal) {
    if (this.closed || signal?.aborted) return null;
    if (!this.ready.sessionsOn(entry.key).length) return null;
    const wanted = new Set(clipIds);
    const pick = () => (entry.cardPlan ?? []).filter(control => wanted.has(control?.clipId) && control.cacheable && this.prerenderPicked(entry, control.clipId));
    if (!pick().length) return null;
    const pass = this.background.catch(() => {}).then(async () => {
      if (this.closed || signal?.aborted) return;
      // During queuing, the card plan may have been recomputed (a new object): re-fetch from the current
      // plan by clipId
      const controls = pick();
      if (!controls.length) return;
      let bakery, skipped = controls;
      try {
        bakery = await this.acquire('background', entry.project);
        skipped = await this.fillCardControls(entry, bakery, signal, controls);
      } catch {
        // Yielded to playback, or unable to borrow a prerender room: these cards remain pending evaluation
        // and are still rescheduled (counted as usual)
        if (signal?.aborted) return;
      } finally {
        if (bakery && this.lanes.get('background')?.bakery === bakery) this.release('background');
      }
      if (skipped?.length) this.scheduleCardLockRetry(entry, skipped, signal);
    });
    this.background = pass;
    return pass;
  },

  /**
   * Frames pushed during page measurement are stored as shared snapshots (Contract F.3; semantics
   * `mechanism/rendering.md` "Reuse of prerender output"). All decisions for route
   * `PUT /api/frames/snapshot` are here. `control` is that item in entry's card plan, and the route
   * has already confirmed it is a shared-tier card marked `independent` in the review table. In
   * order:
   *
   *   1. Wait for lock store read to finish;
   *   2. Page fingerprint is not 16 lowercase hex characters → `ENV_MISSING`, do not write;
   *   3. Acquire lock by page fingerprint; if unavailable (locked on another environment) →
   *      `CARD_LOCKED`, with `lockedBy`;
   *   4. Write under page's own key `resultKeyOf(contentKey, pageFingerprint)`; if not even a single
   *      frame was indexed (over limit) → `OVER_LIMIT`;
   *   5. Rearrange card plan according to lock store (replace this card with page's key), emit
   *      layers;
   *   6. Return `{ ok, stored, indexed, count, envFingerprint, key }`.
   *
   * When the page fingerprint happens to match the local prerender fingerprint, step 3 acquires the
   * lock with the same fingerprint, step 4's key is local's own key, and results from both sides are
   * combined.
   */
  async acceptMeasuredSnapshot(entry, control, { envFingerprint, localFrame, html } = {}) {
    await this.ensureCardLocks();
    if (typeof envFingerprint !== 'string' || !/^[0-9a-f]{16}$/.test(envFingerprint)) return { ok: true, stored: false, reason: 'ENV_MISSING' };
    const contentKey = control?.contentKey;
    // Without a content key, there is no lock key, nor can the page key be computed (old shape of
    // card plan); do not store, let the prerender process produce it itself
    if (typeof contentKey !== 'string' || !/^[0-9a-f]{64}$/.test(contentKey) || !this.cardLockStore) return { ok: true, stored: false, reason: 'NO_CONTENT_KEY' };
    const { granted, lock } = this.cardLockStore.acquire(contentKey, envFingerprint, 'page');
    if (!granted) return { ok: true, stored: false, reason: 'CARD_LOCKED', lockedBy: lock?.envFingerprint ?? null };
    const key = resultKeyOf(contentKey, envFingerprint);
    const index = await this.snapshots().commitSnapshots({ tier: 'shared', key, clipId: control.clipId, capabilities: control.capabilities,
      items: [{ localFrame, html }] });
    if (!index.written.length) return { ok: true, stored: true, indexed: false, reason: 'OVER_LIMIT', envFingerprint, key };
    this.reapplyCardLocks(entry);
    this.publishLayer(entry, { clipId: control.clipId, snapshotKey: key }, 'shared', index.frames);
    // Other clips with the same content key (the same card placed multiple times) are also locked to
    // the page; their layers are switched to the page key together
    for (const item of entry?.cardPlan ?? []) {
      if (item?.clipId && item.clipId !== control.clipId && item.contentKey === contentKey && item.snapshotKey === key && this.prerenderPicked(entry, item.clipId)) {
        this.publishLayer(entry, item, 'shared', index.frames);
      }
    }
    return { ok: true, stored: true, indexed: true, count: index.count, envFingerprint, key };
  },

  async refreshSnapshots(entry) {
    // The separate background process flushes B before acknowledging yield.
    // Adopt those compressed blocks while preserving newer local samples.
    try {
      const archive = await this.loadArchive(entry);
      for (const frame of entry.html.keys()) if (!archive.frames.has(frame)) archive.frames.set(frame, entry.html.get(frame));
      for (const [id, frames] of entry.controls) {
        if (!archive.controls.has(id)) archive.controls.set(id, archive.createControl(id));
        for (const frame of frames.keys()) if (!archive.controls.get(id).has(frame)) archive.controls.get(id).set(frame, frames.get(frame));
      }
      const dispose = entry.disposeArchive;
      entry.html = archive.frames; entry.controls = archive.controls; entry.disposeArchive = archive.dispose;
      entry.createControl = archive.createControl;
      entry.recordVersion = (entry.recordVersion || 0) + 1;
      dispose?.();
    } catch { /* A missing/corrupt disposable archive cannot block playback. */ }
  },
};
