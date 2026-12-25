import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { snapshotTier, rangeHas } from '../snapshot-store.mjs';
import { kindOfTier, wireSnapshotKey } from '../ready-index.mjs';
import { prerenderSetOfPlan } from '../../lib/prerender-set.mjs';
import { STREAM_CODE_VERSION, planStreams } from '../frame-stream.mjs';
import { applyResult, manifestKindOf, manifestKeyOf, manifestMatches, spansOf } from '../artifact-transfer.mjs';
import { resultKeyOf } from '../../render-node/fingerprint.mjs';
import { layerMapOf, streamCandidateKey, STREAM_CANDIDATE_PREFIX, layerMapKeyOf } from '../artifact-transfer.mjs';
import { PUSH_STREAM_SEGMENTS, STREAM_LOCKS_MAX, PUSH_LOW, ADOPT_CONCURRENCY, SPLIT_CANDIDATES_MAX } from './layout.mjs';

export const adoptionMethods = {

  /**
   * c10a Section 9 "online page pulls by manifest": online pages have no prerender process and
   * cannot compute keys for each heavy card (the key contains render node's environment fingerprint
   * and snapshot code hash). When acknowledging the next version of card plan, the render node
   * writes "clip → layer key, manifest result key, sample window" into the content store
   * (`layerMapOf` in `artifact-transfer.mjs`); the page fetches manifests segment by segment based
   * on it and pulls small bitmaps according to manifest's `small` table. Only written when push queue
   * is configured.
   */
  publishLayerMap(entry) {
    const queue = this.pushQueue;
    const projectId = entry?.project?.id;
    if (!queue || typeof queue.putLayerMap !== 'function' || !projectId || !Array.isArray(entry.cardPlan)) return false;
    try {
      const body = layerMapOf(entry, {
        picked: clipId => this.prerenderPicked(entry, clipId),
        fingerprint: this.envFingerprint,
        candidatesOf: control => this.splitCandidatesFor(control?.contentKey),
        ...this.layerMapStreamOptions(entry),
      });
      return queue.putLayerMap(projectId, body);
    } catch { return false; }
  },

  /**
   * Two things required by `streams` table in layer table (`layerStreamsOf` in
   * `artifact-transfer.mjs`; fifth location in `docs/plan/browser-stream-task.md`): streams of this
   * version, and the fingerprint that actually produced the key in the most recent split for each
   * stream. The online page looks up stream manifests per this table. Streams come from two sources:
   *
   *   1. Those to be produced by this machine itself for this version (`planStreams` with the same
   *      parameters as producer and queue split, so stream keys match): omitted when this machine
   *      has no producer or switch is off (`PROMPTCUT_STREAMS=0`). Encoders are not probed here
   *      (that is asynchronous): for streams listed but produced by no one, the page cannot fetch
   *      the manifest and switches snapshots every tick as usual. Render nodes on host produce
   *      streams according to project's "generate track stream" (task brief "Jia-3"): when project
   *      belonging to this version is currently not producing streams, executor records
   *      `ownStreamsOff` on entry (`plan` in `prerender-executor.mjs`), and this part is likewise
   *      omitted;
   *   2. Single-card streams where keys were issued to other fingerprints during split, and not
   *      produced by this machine itself (`issuedStreamSpecs`): manifest plan for online page only
   *      issues one stream task to browser (`listStreamSpecs`); when this machine has no producer,
   *      has stream switch off, or this card is not classified as heavy locally, it is absent from
   *      part 1, and omitting it would prevent other online pages from finding stream produced by
   *      browser. **Below-dependent streams** split out by manifest plan (issued only under
   *      splitter's own fingerprint and produced by splitter itself) are likewise listed here:
   *      cards in manifest are mostly not classified as heavy locally, and are absent from part 1.
   *
   * When both parts are empty, returns empty object, with no `streams` in layer table (verbatim
   * identical to before); when only part 1 exists, results are also verbatim identical to before.
   * Both places writing layer table (local push queue, standalone render host) pass through here.
   */
  layerMapStreamOptions(entry) {
    if (!entry) return {};
    const producer = this.streamProducer();
    let own = [];
    if (producer?.enabled && entry.ownStreamsOff !== true) {
      try {
        own = planStreams(entry, { picked: clipId => this.streamPicked(entry, clipId), budget: producer.budget,
          codeVersion: `${STREAM_CODE_VERSION}:${this.captureCode?.() || ''}`, envFingerprint: this.envFingerprint });
      } catch { own = []; }
    }
    const issued = this.issuedStreamSpecs(entry, own);
    const streams = issued.length ? [...own, ...issued] : own;
    if (!streams.length) return {};
    return { streams, streamCandidatesOf: spec => this.splitCandidatesFor(streamCandidateKey(spec?.contentKey)) };
  },

  /**
   * Single-card streams where keys were issued to other fingerprints during split, but absent from
   * `own` (streams to be produced by this machine itself in this version). Criterion is split
   * candidate records (`recordSplitCandidates`, recorded by executor after each split completion
   * based on stream tasks that were ultimately published successfully, key
   * `stream:<streamContentKey>`): if the content key of a single-card stream for a card in this
   * version is in records, it means "someone was dispatched this stream". Content key of a
   * single-card stream is determined solely by this card's content, sample window, frame rate, aspect
   * ratio, and code version, regardless of what other cards are in the same version; therefore,
   * they are not merged here by decoder budget (budget set to infinity), and single-card streams are
   * computed card by card to match against records; group streams are never dispatched to browsers
   * and will not match, so they are not listed. Below-dependent streams likewise match against
   * records (task brief "Wu-2", "lower layer four"): its content key is determined solely by target
   * card and layers beneath it; as long as manifest plan split out a task for it, list it; its
   * candidates are fingerprints in records (the splitter's own).
   *
   * Only considers cards in prerender set (clips from manifest plan are merged into set via
   * `addBackfill`, and layer table's `layers` contains its snapshot layer); cards that are already
   * members of an `own` stream are not listed again. Each item is tagged `ownCandidate: false`: this
   * machine does not produce it, and candidates in layer table only list fingerprints from records.
   * When there are no streams at all in records, directly returns empty (no stream plan calculated).
   */
  issuedStreamSpecs(entry, own = []) {
    let any = false;
    for (const key of this.loadSplitCandidates().keys()) if (key.startsWith(STREAM_CANDIDATE_PREFIX)) { any = true; break; }
    if (!any) return [];
    const covered = new Set(own.flatMap(spec => spec?.clipIds ?? []));
    let singles = [];
    try {
      singles = planStreams(entry, { picked: clipId => !covered.has(clipId) && this.prerenderPicked(entry, clipId), budget: Infinity,
        codeVersion: `${STREAM_CODE_VERSION}:${this.captureCode?.() || ''}`, envFingerprint: this.envFingerprint });
    } catch { singles = []; }
    return singles
      .filter(spec => (spec.kind === 'card' || spec.kind === 'below') && this.splitCandidatesFor(streamCandidateKey(spec.contentKey))?.length)
      .map(spec => ({ ...spec, ownCandidate: false }));
  },

  /**
   * M7 contract D12: after queue split completes, record the fingerprint that actually produced
   * the key for each shared tier card (`splitCandidatesOf` in `artifact-transfer.mjs`, content key →
   * fingerprint table, splitter's own first), and subsequent layer table writes (written by local
   * push queue, written by standalone render host) all list candidates according to it. Later entries
   * overwrite earlier ones; at most SPLIT_CANDIDATES_MAX cards are retained (evicted in recording
   * order). Persisted to `split-candidates.json` at store root (rewritten in full), still listing
   * candidates according to it after process restart: otherwise the first layer table write after
   * restart (preload, prerender retry registration) would leave only itself as candidate, and page
   * could not find the layer produced by itself (discovered by M7 acceptance check probe). Read/write
   * failures are simply treated as no records.
   */
  splitCandidatesPath() {
    return typeof this.root === 'string' && this.root ? path.join(this.root, 'split-candidates.json') : null;
  },

  loadSplitCandidates() {
    if (this._splitCandidates) return this._splitCandidates;
    this._splitCandidates = new Map();
    const file = this.splitCandidatesPath();
    if (!file) return this._splitCandidates;
    try {
      const body = JSON.parse(readFileSync(file, 'utf8'));
      for (const [contentKey, fps] of Array.isArray(body?.entries) ? body.entries : []) {
        if (typeof contentKey === 'string' && contentKey && Array.isArray(fps) && fps.every(fp => typeof fp === 'string' && fp)) this._splitCandidates.set(contentKey, [...fps]);
      }
    } catch { /* Missing or corrupted: treat as no records */ }
    return this._splitCandidates;
  },

  recordSplitCandidates(candidates) {
    if (!(candidates instanceof Map)) return 0;
    this.loadSplitCandidates();
    let n = 0;
    for (const [contentKey, fps] of candidates) {
      if (typeof contentKey !== 'string' || !contentKey || !Array.isArray(fps) || !fps.length) continue;
      this._splitCandidates.delete(contentKey);
      this._splitCandidates.set(contentKey, [...fps]);
      n++;
    }
    while (this._splitCandidates.size > SPLIT_CANDIDATES_MAX) this._splitCandidates.delete(this._splitCandidates.keys().next().value);
    const file = n > 0 ? this.splitCandidatesPath() : null;
    if (file) {
      try {
        writeFileSync(`${file}.tmp`, JSON.stringify({ v: 1, entries: [...this._splitCandidates.entries()] }));
        renameSync(`${file}.tmp`, file);
      } catch { /* Cannot persist to disk: still list from memory in this process */ }
    }
    return n;
  },

  /**
   * The fingerprint that actually produced the key in the most recent split for this card
   * (shared tier content key); returns null if unrecorded
   */
  splitCandidatesFor(contentKey) {
    const list = typeof contentKey === 'string' ? this.loadSplitCandidates().get(contentKey) : undefined;
    return list ? [...list] : null;
  },

  enqueueStreamPush(spec, segment) {
    const queue = this.pushQueue;
    if (!queue || !spec?.streamKey || !Number.isInteger(segment) || segment < 0) return false;
    const first = Number.isInteger(spec.firstSegment) && spec.firstSegment <= segment ? spec.firstSegment : 0;
    const span = PUSH_STREAM_SEGMENTS;
    const from = first + Math.floor((segment - first) / span) * span;
    const last = Number.isInteger(spec.lastSegment) && spec.lastSegment >= from ? spec.lastSegment : null;
    const to = last !== null ? Math.min(last, from + span - 1) : from + span - 1;
    // Contract Section 9 Item 1: enqueue takes effect synchronously; returned promise is write to
    // disk; hook does not wait for it
    void Promise.resolve(queue.enqueue({ kind: 'stream', resultKey: spec.streamKey, range: { from, to } }, PUSH_LOW)).catch(() => {});
    return true;
  },

  streamLocksPath() {
    return typeof this.root === 'string' && this.root ? path.join(this.root, 'stream-locks.json') : null;
  },

  loadStreamLocks() {
    const locks = new Map();
    const file = this.streamLocksPath();
    if (!file) return locks;
    try {
      const body = JSON.parse(readFileSync(file, 'utf8'));
      for (const [contentKey, fingerprint] of Array.isArray(body?.entries) ? body.entries : []) {
        if (typeof contentKey === 'string' && contentKey && typeof fingerprint === 'string' && fingerprint) locks.set(contentKey, fingerprint);
      }
    } catch { /* No records or unreadable: treat as no lock */ }
    return locks;
  },

  saveStreamLocks() {
    const file = this.streamLocksPath();
    if (!file) return;
    try {
      // Only keep the most recently recorded STREAM_LOCKS_MAX entries (Map insertion order)
      while (this.streamLocks.size > STREAM_LOCKS_MAX) this.streamLocks.delete(this.streamLocks.keys().next().value);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ v: 1, entries: [...this.streamLocks] }));
      renameSync(tmp, file);
    } catch { /* Cannot persist to disk: still use from memory in this process */ }
  },

  /**
   * Desktop side of "query first, produce only if absent" (task brief `render-refactor-task.md`
   * "Jia-2"): for single-card streams of this version that already have a **complete full density**
   * stream on asset service from another environment (produced by online page itself when there is no
   * split node, or other desktops), pull back to local stream store, and lock this stream to that
   * fingerprint (`streamLocks`: content key → fingerprint). Afterwards, local stream plan issues keys
   * per locks (`relockStreams`): producer does not re-produce, stage plays the pulled-back stream,
   * and candidate in layer table is that fingerprint; during split, only one copy is issued per lock
   * (`planForQueue` merges locks into `cardLocks`).
   *
   *   - Where candidates come from: layer table for this project in content store (fingerprints
   *     listed in rows with matching content key in `streams` table of `layers:<projectId>`), plus
   *     local split candidate records;
   *   - If this machine's own key already has the full stream, do not check or lock; if another
   *     candidate only has a partial stream, do not lock (produce under own key as usual);
   *   - Previously recorded locks are re-verified every time: if the pulled-back stream is incomplete
   *     in local stream store (e.g. purged), unlock and revert to own key.
   *
   * Returns `{ checked, locked, unlocked }` (how many streams checked, newly locked, unlocked);
   * errors are only recorded in `this.lastForeignStreams` without throwing.
   */
  async adoptForeignStreams(entry, content, client, { signal } = {}) {
    const report = { checked: 0, locked: 0, unlocked: 0, at: Date.now(), error: null };
    const own = this.envFingerprint;
    const producer = this.streamProducer();
    const projectId = entry?.project?.id;
    if (!own || !producer || !entry || !content || typeof content.get !== 'function' || !client) return report;
    let singles = [];
    try {
      // Calculated per this machine's own fingerprint (without locks); budget set to infinity: only
      // inspects single-card streams, one for each card eligible to enter a stream
      singles = planStreams({ ...entry, streamLocks: null }, { budget: Infinity, codeVersion: `${STREAM_CODE_VERSION}:${this.captureCode?.() || ''}`, envFingerprint: own })
        .filter(spec => spec.kind === 'card');
    } catch { singles = []; }
    if (!singles.length) return report;
    /** Whether the stream for this key is complete and full density in the local stream store */
    const complete = async (streamKey, spec) => {
      let manifest = null;
      try { manifest = producer.streams?.get(streamKey)?.manifest ?? await producer.store?.load(streamKey); } catch { manifest = null; }
      if (!manifest) return false;
      for (let n = spec.firstSegment; n <= spec.lastSegment; n++) if (!(manifest.segments?.[n]?.stride === 1)) return false;
      return true;
    };
    let changed = false;
    try {
      // Re-verify existing locks
      for (const spec of singles) {
        const fingerprint = this.streamLocks.get(spec.contentKey);
        if (!fingerprint || await complete(resultKeyOf(spec.contentKey, fingerprint), spec)) continue;
        this.streamLocks.delete(spec.contentKey);
        report.unlocked++;
        changed = true;
      }
      let rows = null;
      for (const spec of singles) {
        if (signal?.aborted || this.closed) break;
        if (this.streamLocks.has(spec.contentKey) || await complete(spec.streamKey, spec)) continue;
        if (rows === null) {
          rows = [];
          const key = layerMapKeyOf(projectId);
          if (key) {
            const body = (await content.get('snapshot-manifest', key))?.body;
            if (Array.isArray(body?.streams)) rows = body.streams;
          }
        }
        const listed = rows.filter(row => row?.kind === 'card' && row.contentKey === spec.contentKey).flatMap(row => (Array.isArray(row.candidates) ? row.candidates : []).map(c => c?.envFingerprint));
        const fingerprints = [...new Set([...listed, ...(this.splitCandidatesFor(streamCandidateKey(spec.contentKey)) ?? [])])].filter(fp => typeof fp === 'string' && fp && fp !== own);
        if (!fingerprints.length) continue;
        report.checked++;
        for (const fingerprint of fingerprints) {
          const resultKey = resultKeyOf(spec.contentKey, fingerprint);
          if (!await complete(resultKey, spec)) {
            // Pull the full stream only when every manifest exists, covers its segment, and is entirely full
            // density; discard this candidate if any is missing
            const bodies = [];
            for (const [from, to] of spansOf(spec.firstSegment, spec.lastSegment, PUSH_STREAM_SEGMENTS)) {
              const ref = { kind: 'stream', resultKey, range: { from, to } };
              const body = (await content.get('render-manifest', manifestKeyOf(ref)))?.body;
              let full = !!body && manifestMatches(body, ref);
              for (let n = from; full && n <= to; n++) if (!(body.segments?.[n]?.stride === 1)) full = false;
              if (!full) { bodies.length = 0; break; }
              bodies.push(body);
            }
            if (!bodies.length) continue;
            for (const body of bodies) await applyResult(this, client, body);
            if (!await complete(resultKey, spec)) continue;
          }
          this.streamLocks.set(spec.contentKey, fingerprint);
          report.locked++;
          changed = true;
          break;
        }
      }
    } catch (error) {
      report.error = String(error?.message ?? error).slice(0, 200);
    }
    if (changed) this.saveStreamLocks();
    this.lastForeignStreams = report;
    return report;
  },

  /**
   * C6.4 Section 5: cross-machine adoption. Given an active entry (card plan of a session's current
   * version), compute segment keys for each of its shared tier and local tier controls, as well as
   * each stream (same slicing method as push and queue fine-grained tasks), and fetch manifests
   * segment by segment via `content.get`; found items are handed to C6.2 `applyResult` to pull,
   * persist to disk, and publish. Segments already present locally are skipped, and segments not
   * found are also skipped (prerendered as usual by this machine).
   *
   * Returns `{ manifests, fetched, written }`: number of manifests found and submitted for pulling,
   * number of downloaded chunks (counting init), and actual number of frames / segments written to
   * disk. A failure pulling one segment is only recorded (`this.lastAdoption.failed`), without
   * affecting other segments; if content store disconnects, stop, and remaining segments are no
   * longer queried.
   */
  async adoptFromManifests(entry, content, client, { signal } = {}) {
    const out = { manifests: 0, fetched: 0, written: 0 };
    const report = { ...out, skipped: 0, missing: 0, failed: 0, at: Date.now() };
    if (!entry || !content || typeof content.get !== 'function' || !client) return out;
    const jobs = new Map();
    const add = job => {
      const kind = manifestKindOf(job.kind);
      const key = manifestKeyOf(job);
      if (kind && key && !jobs.has(`${kind}\u0000${key}`)) jobs.set(`${kind}\u0000${key}`, { ...job, manifestKind: kind, manifestKey: key });
    };
    const producer = this.streamProducer();
    if (producer?.enabled) {
      let specs = [];
      try {
        specs = planStreams(entry, { picked: clipId => this.streamPicked(entry, clipId), budget: producer.budget,
          codeVersion: `${STREAM_CODE_VERSION}:${this.captureCode?.() || ''}`, envFingerprint: this.envFingerprint });
      } catch { specs = []; }
      for (const spec of specs) {
        if (!spec?.streamKey) continue;
        for (const [from, to] of spansOf(spec.firstSegment, spec.lastSegment, PUSH_STREAM_SEGMENTS)) add({ kind: 'stream', resultKey: spec.streamKey, range: { from, to } });
      }
    }
    const store = this.snapshots();
    /** Whether this machine already has the complete segment */
    const haveLocally = async job => {
      const { from, to } = job.range;
      if (job.kind === 'snapshot') {
        const index = await store.snapshotIndex({ tier: job.tier, entryKey: job.entryKey ?? undefined, key: job.dirKey });
        for (let f = from; f <= to; f++) if (!rangeHas(index.frames, f) && !rangeHas(index.oversize, f)) return false;
        return true;
      }
      const manifest = producer?.streams?.get(job.resultKey)?.manifest ?? await producer?.store?.load(job.resultKey);
      if (!manifest) return false;
      for (let n = from; n <= to; n++) if (!manifest.segments?.[n]) return false;
      return true;
    };
    let offline = false;
    const list = [...jobs.values()];
    let next = 0;
    const lane = async () => {
      for (;;) {
        const job = list[next++];
        if (!job || offline || signal?.aborted || this.closed) return;
        try {
          if (await haveLocally(job)) { report.skipped++; continue; }
        } catch { /* Treat as not present locally */ }
        let item;
        try { item = await content.get(job.manifestKind, job.manifestKey); }
        catch (error) {
          if (error?.code === 'disconnected') offline = true;
          report.failed++;
          continue;
        }
        const body = item?.body;
        if (!body) { report.missing++; continue; }
        const sameTarget = job.kind !== 'snapshot' || (body.tier === job.tier && body.dirKey === job.dirKey && (job.tier !== 'local' || body.entryKey === job.entryKey));
        if (!manifestMatches(body, job) || !sameTarget) { report.missing++; continue; }
        out.manifests++;
        try {
          const applied = await applyResult(this, client, body);
          out.fetched += applied.fetched;
          out.written += applied.written;
        } catch {
          report.failed++;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(ADOPT_CONCURRENCY, list.length) }, lane));
    this.lastAdoption = { ...report, ...out, jobs: list.length, offline };
    return out;
  },

  /**
   * C6.2 (Contract Section 6): a segment of results produced by another node has landed in local
   * frame store; publish it into ready index.
   *
   *   - Snapshots: per the written `index.json`, attach wire key
   *     (`wireSnapshotKey(tier, entryKey, dirKey)`) into `stageByKey`, then perform a claim once for
   *     each entry (`claimSessions`): any entry whose card plan uses this key and currently has a
   *     session on this version receives `layer`. No need to know `clipId`: keys are
   *     content-addressed, and claiming maps keys back to clips according to card plan.
   *   - Track streams: published by `streamProducer().adoptSegments`; does nothing here.
   *
   * Returns `{ kind, key, ranges, claimed }` (`ranges` is ranges on disk for this key at this
   * moment, `claimed` is how many layers were merged).
   */
  async adoptResult(result) {
    if (!result || typeof result !== 'object' || result.v !== 1) throw new Error('Unknown artifact result');
    if (result.kind === 'stream') return { kind: 'stream', key: result.resultKey ?? null, ranges: null, claimed: 0 };
    if (result.kind !== 'snapshot') throw new Error(`Unknown artifact result kind ${result.kind}`);
    const { tier, dirKey } = result;
    const entryKey = tier === 'local' ? result.entryKey : null;
    const kind = kindOfTier(tier);
    const key = wireSnapshotKey(tier, entryKey, dirKey);
    if (!kind || !key) throw new Error('Snapshot result has no usable key');
    const index = await this.snapshots().snapshotIndex({ tier, entryKey, key: dirKey });
    if (index.frames.length) this.ready.stageByKey({ kind, key, ranges: index.frames });
    let claimed = 0;
    for (const entry of this.entries.values()) claimed += this.claimSessions(entry);
    return { kind, key, ranges: index.frames, claimed };
  },

  /**
   * F5 recovery after prerender process restart: on startup, first scan
   * `controls-html/<sharedKey>/index.json` and `controls-local/<entry.key>/<sharedKey>/index.json`
   * to rebuild C3 ready index.
   *
   * **Scanning disk yields only "key → range"**: directory names are shared keys with clipId
   * stripped off, so here they are only attached to keys (`stageByKey`, shared across all sessions)
   * without emitting `layer`; once the page's `preload` restores session version and recalculates
   * card plan, it reverse-looks up via `control.clipId` <-> `control.snapshotKey` and
   * merges into that session's index (`claimSessions`).
   *
   * The manifest for track streams (R8), `<storeRoot>/streams/<streamKey>/stream.json`, is likewise
   * scanned and attached to key (`kind: 'stream'`).
   */
  async rescanSnapshots() {
    // Contract F.3: finish reading lock store first: for cards locked by other environments,
    // claiming recognizes the locking party's key (`applyCardLocks`)
    await this.ensureCardLocks();
    let found = 0;
    try { found += (await this.streamProducer()?.rescan()) ?? 0; } catch {}
    return found;
  },

  /**
   * Card plan for this page version is in place (**called only by background pass of `preload`**,
   * Item 4): record plan + claim. Scanning disk yields only "key → range", whereas `layer` and the
   * page's `readyIndex` are indexed by clipId: therefore, we must wait for card plan to
   * reverse-lookup via `control.clipId` <-> `control.snapshotKey`. Table clearing is not done here:
   * `adoptSession` already reset when session switched versions. Other lanes only call
   * `recordCardPlan`.
   *
   * Incidentally records "which cards to produce" on entry (narrow interface of `prerenderSetOf`).
   * This set is the **consumer**: `prerenderPicked` wires it into `snapshotTargets` /
   * `missingSnapshotFrames` / `fillCardControls` / ready index claiming, so cards classified as light
   * across all positions produce nothing (pinned render 9).
   */
  adoptCardPlan(entry, plan) {
    this.recordCardPlan(entry, plan);
    // After recalculating with new costs, the set shrunk (cards were classified as light): their old
    // layers in session must be revoked. There is no "delete one layer" on wire, so we can only reset
    // and backfill in full: `staged` has all ranges emitted for this version and can backfill (Item 4)
    const claimed = entry.claimedSet;
    if (claimed instanceof Set && [...claimed].some(clipId => !this.prerenderPicked(entry, clipId))) {
      this.ready.resetOn(entry.key);
      if (entry.anchorsReady) this.ready.markDone(entry.key);
    }
    this.claimSessions(entry);
    // Claiming only backfills ranges attached from disk scan; group stream `groupClipIds` is not in
    // claim table: re-emitted once by producer per manifest (also passes the gate)
    this._streams?.republish();
    return plan;
  },

  /**
   * "Record plan on entry" (the split front half of Item 4): `entry.cardPlan` and prerender set.
   * **Can be called by any lane**, touching only this entry itself and not touching any session's
   * ready index: `cardRender` (Agent query, export, interactive frames) only performs this step.
   */
  recordCardPlan(entry, plan) {
    // Contract F.3: shared tier cards locked by other environments are replaced with the locking
    // party's key: subsequent delivery, claiming, and disk scan reconstruction all recognize this key
    this.applyCardLocks(plan);
    entry.cardPlan = plan;
    // K2 / K6: Actually compute from the planPipelines table (costs / tuning forwarded by the editor
    // process, landing in the local copy)
    entry.basePrerenderSet = prerenderSetOfPlan(plan, { fps: Number(entry.project?.fps) || 30, root: this.dataRoot, project: entry.project });
    entry.prerenderSet = entry.basePrerenderSet;
    // c10a contract section 17: Merge in clips registered for prerender retry (`addBackfill`)
    this.applyBackfill(entry);
    // Storage usage: Any lane using this version's plan has its keys recorded as in use
    this.usage?.touchEntry(entry);
    return plan;
  },

  /**
   * "Claim" (the second half of the split): Merges intervals attached to disk scans / track streams
   * into sessions whose **current version is exactly this entry**.
   * Does not reset (clearing the table is only done by `adoptSession` when a session switches
   * versions); other sessions are left untouched. Returns how many layers were merged in.
   */
  claimSessions(entry) {
    if (!entry?.cardPlan || !this.ready.sessionsOn(entry.key).length) return 0;
    const layers = [];
    for (const control of entry.cardPlan ?? []) {
      // pinned render 9: Cards classified as light at all positions do not enter the ready index
      if (!this.prerenderPicked(entry, control.clipId)) continue;
      const tier = control.snapshotKey ? (control.tier || snapshotTier(control.capabilities)) : 'none';
      const kind = kindOfTier(tier);
      const key = wireSnapshotKey(tier, entry.key, control.snapshotKey);
      if (kind && key && control.clipId) layers.push({ clipId: control.clipId, kind, key });
    }
    // R8: Streams belonging to this version held by producers are claimed together (stream keys
    // attached from F5 disk scans are also claimed here); cards classified as light are likewise
    // not claimed
    for (const layer of this._streams?.claimLayers(entry.key) ?? []) if (this.prerenderPicked(entry, layer.clipId)) layers.push(layer);
    // Record which set was used for this claim: If the set shrinks later, `adoptCardPlan` revokes
    // layers accordingly
    entry.claimedSet = entry.prerenderSet instanceof Set ? new Set(entry.prerenderSet) : undefined;
    try { return this.ready.claim(entry.key, layers); } catch { return 0; }
  },

  /**
   * Sets the page session's current version (**only called by `preload`**, Item 4 business decision 2).
   * When the version changes, the hub resets this session first (the page clears its table); if this
   * version's plan has already been computed (Agent query / another session rendered it first), claim
   * once immediately, without waiting for the background pass to be scheduled. `ticket` is the number
   * received upon entering preload; expired ones are not accepted.
   */
  adoptSession(session, entry, localRev, ticket) {
    let changed = false;
    // If this version's plan has not been computed yet, do not clear the page's table for now (`defer`):
    // Wait until the background pass computes the plan and claims, then reset + backfill layers
    try { changed = this.ready.adopt(session, entry.key, localRev, ticket, { defer: !entry.cardPlan }); } catch { return false; }
    if (changed && entry.cardPlan) {
      this.claimSessions(entry);
      if (this._streams?.entryKey === entry.key) this._streams.republish();
    }
    // Anchor frames for this version are already complete (run by another session first): Sessions
    // switching to it should likewise receive `done`
    if (changed && entry.anchorsReady) this.ready.markDone(entry.key);
    return changed;
  },

  /**
   * C3: Sends all currently ready intervals for a layer (full semantics, `ready-index.mjs`).
   * **All layer dispatches go through this single portal** (Item 4): Includes the `entry` it belongs
   * to, and only enters sessions whose current version is exactly this entry; late-arriving batches
   * from old versions and other versions rendered by Agent / export are all discarded. Returns how
   * many sessions were written to.
   */
  publishLayer(entry, control, tier, ranges) {
    // Cost records may reclassify a card as light while an old background batch is still in flight;
    // an old batch cannot restore revoked layers.
    if (!this.prerenderPicked(entry, control?.clipId)) return 0;
    const kind = kindOfTier(tier);
    const key = wireSnapshotKey(tier, entry?.key, control?.snapshotKey);
    if (!entry?.key || !kind || !key || !control?.clipId) return 0;
    return this.ready.publish(entry.key, { clipId: control.clipId, kind, key, ranges });
  },

  /**
   * Whole-layer key swap after the lock changes owner (contract F.3): Send a `layer` for each
   * shared-tier clip with the same content key, where the key is its current `snapshotKey` (from the
   * new locking party), and intervals are what currently exists under the new key (may be empty).
   * `setLayer` overwrites the entire entry by (clipId, kind), and the page drops frames from the old
   * environment accordingly. `control` itself is sent first.
   */
  publishRelocked(entry, controls, control, ranges) {
    const seen = new Set();
    for (const item of [control, ...(entry?.cardPlan ?? []), ...(Array.isArray(controls) ? controls : [])]) {
      if (!item?.clipId || seen.has(item.clipId) || item.contentKey !== control.contentKey) continue;
      if ((item.tier || snapshotTier(item.capabilities)) !== 'shared' || !item.snapshotKey || !this.prerenderPicked(entry, item.clipId)) continue;
      seen.add(item.clipId);
      this.publishLayer(entry, item, 'shared', ranges);
    }
  },
};
