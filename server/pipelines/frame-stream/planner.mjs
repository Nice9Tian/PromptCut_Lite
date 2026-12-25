import { reachableMediaIds } from '../../../shared/kernel/cutIdentity.mjs';
import { flatPlanProject, isolatedFlatProject } from '../../../shared/kernel/cutFlatten.mjs';
import { stripOuterFrameExpr } from '../../../shared/kernel/frameExpr.mjs';
import { mountFrameOf } from '../../../shared/render/frameWindow.mjs';
import { resolveFrameSize } from '../../../shared/kernel/frameSize.mjs';
import { cardStreamIdentity } from '../../lib/card-identity.mjs';
import { resultKeyOf } from '../../render-node/fingerprint.mjs';
import { streamNeed } from '../../render-node/expand.mjs';
import { belowLayersOf, streamInputSig } from '../../../shared/render/streamInputSig.mjs';
import { isStreamOrigin, streamSegmentFirstFrame, streamSegmentFrameCount, streamSegmentLastFrame, streamSegmentOf, streamSegmentSpan } from '../../../shared/render/streamSegments.mjs';
import { belowStreamEligible, belowTargets, BELOW_STREAM_RULES, cardNodeOf, graphCardWithInputs, soloStreamKind, streamEligible } from '../../../shared/render/streamPlanRules.mjs';
import { groupStreams, peakConcurrency, stageStreamPixels, streamCodedPixels, streamCost } from '../../../shared/render/streamBudget.mjs';
import {
  SEGMENT_FRAMES,
  STREAM_DECODER_BUDGET,
  STREAM_CODE_VERSION,
  LOCAL_OVERFLOW_PX,
  belowStreamsEnabled,
  sha,
} from './config.mjs';
import { evenRect, intersectRect, padRect } from './fmp4-geometry.mjs';

export { groupStreams, peakConcurrency };

/*
 * The criteria for which card produces which stream (`streamEligible` for plane standalone cards,
 * `soloStreamKind` for the two categories forming solo streams, `belowStreamEligible` / `belowTargets`
 * for below-dependent streams, `BELOW_STREAM_RULES`, and `graphCardWithInputs`) have been moved to
 * `src/render/streamPlanRules.mjs`: online pages must compute budgets (`src/online/pageStreamPlan.ts`)
 * against the same rules when calculating which single-card streams this page produces.
 * Re-exported here under original names; behavior is completely unchanged.
 */
export { streamEligible, graphCardWithInputs, soloStreamKind, BELOW_STREAM_RULES, belowStreamEligible };

/**
 * Whether a source-dependent card's stream needs replay from the mount frame: required if this
 * card itself is motion-style (`streamNeedsReplay`); also required if there are other media effect
 * cards in its input chain: the implementation of those upstream cards is not available here
 * (the card plan only contains capabilities of output nodes), so conservatively treat them as
 * carrying history. Those connecting only to assets do not need it: assets fetch frames directly by time.
 */
function sourceNeedsReplay(project, clip, control) {
  if (streamNeedsReplay([control])) return true;
  const top = cardNodeOf(project, clip?.nodeId);
  if (!top) return false;
  const seen = new Set([top.id]);
  const queue = [top];
  while (queue.length) {
    const node = queue.shift();
    for (const ref of Object.values(node?.inputs ?? {})) {
      const id = typeof ref === 'string' ? ref : ref?.nodeId;
      if (typeof id !== 'string' || !id || seen.has(id)) continue;
      seen.add(id);
      // The clip's asset itself (`@clip/<id>/source`): fetches frames by time, with no history. When the
      // clip is not a media clip, this node is its card, but media effect cards do not connect to DOM cards
      if (/^@clip\/.+\/source$/.test(id)) continue;
      const upstream = cardNodeOf(project, id);
      if (upstream?.adapter === 'media') continue;
      if (!upstream || upstream.adapter === 'card') return true;
      queue.push(upstream);
    }
  }
  return false;
}

/**
 * All **visual layers** in the scene (card clips + visual media clips), sorted in painter's order:
 * like `FrameScene`, `project.tracks` are counted in reverse (the first track is on top),
 * and within the same track in clip order.
 * Group streams "consist only of cards adjacent in z-order": adjacency must take asset layers into account.
 */
export function paintLayers(project, fps) {
  const tracks = project?.tracks ?? [];
  const media = new Map((project?.media ?? []).map(m => [m.id, m]));
  const out = [];
  tracks.forEach((track, ti) => {
    if (track.hidden || track.sourceOnly) return;
    (track.clips ?? []).forEach((clip, ci) => {
      const card = !!clip.cardId;
      const m = clip.mediaId ? media.get(clip.mediaId) : null;
      if (!card && !(m && m.kind !== 'audio')) return;
      const from = card ? mountFrameOf(clip, fps) : Math.max(0, Math.floor(clip.start * fps));
      const to = Math.max(from, Math.ceil(clip.end * fps - 1e-9) - 1);
      out.push({ clipId: clip.id, card, order: (tracks.length - 1 - ti) * 1e6 + ci, from, to, trackIndex: ti, clipIndex: ci });
    });
  });
  return out.sort((a, b) => a.order - b.order);
}

/**
 * A card's wrapper layer box (expanded to integers) and where it is placed in the isolated
 * project (`offset`): centered when the box is smaller than the frame, leaving room on both sides
 * for overflow; aligned to the top-left corner when the box is the same size as the frame.
 */
export function localPlacement(clip, stage) {
  const size = resolveFrameSize(clip.frame, stage);
  const w = Math.max(2, Math.ceil(size.w)), h = Math.max(2, Math.ceil(size.h));
  const ox = Math.max(0, Math.floor((stage.width - w) / 2));
  const oy = Math.max(0, Math.floor((stage.height - h) / 2));
  // In the plane coordinate system, the range covered by the screenshot is [-ox, W - ox] × [-oy, H - oy]
  const view = { x: -ox || 0, y: -oy || 0, w: stage.width, h: stage.height };
  const bound = evenRect(intersectRect(view, padRect({ x: 0, y: 0, w, h }, LOCAL_OVERFLOW_PX)), view);
  return { box: { w, h }, offset: { x: ox, y: oy }, bound };
}

/**
 * Whether this stream needs replay from the mount frame when producing segments
 * (`docs/plan/prerender-products-contract.md` section 4.2).
 *
 * Required if any member is a motion-style (stateful) card: its visual carries the history of
 * preceding frames, and when a lease cannot be resumed, it can only be pushed frame-by-frame from
 * the mount frame. Omitted only when all members are remotion-style (`frameMode === 'direct'`:
 * visual is determined solely by time and parameters): landing directly on the target frame is
 * correct. The implementation reads `control.frameMode` carried in the card plan; inputs without
 * this field (legacy-shaped inputs) or those declaring `need_prerendering` are always treated as
 * stateful (better to replay more than to render incorrectly). The criteria match "stateful"
 * in `snapshotTier` of `snapshot-tier.mjs`.
 */
export function streamNeedsReplay(controls) {
  const list = Array.isArray(controls) ? controls : [];
  if (!list.length) return true;
  return list.some(control => {
    const caps = control?.capabilities;
    if ((control?.frameMode ?? caps?.frameMode) !== 'direct') return true;
    return caps?.need_prerendering === true || caps?.needPrerendering === true || control.needPrerendering === true;
  });
}

/**
 * Calculates all streams for this version based on entry (project + card plan + prerender
 * collection). Pure function (except `prerenderPicked` is provided by the caller). Returns
 * `[{ streamKey, contentKey, envFingerprint, kind, plane, clipIds, topClipId, offset, bound,
 * mountFrame, replay, firstFrame, lastFrame, originFrame, firstSegment, lastSegment, members }]`.
 * `replay`: whether segment production needs replay from the mount frame (`streamNeedsReplay`);
 * not included in any key: omitting replay does not alter the visual, as remotion-style card
 * visuals are determined solely by time and parameters.
 *
 * `originFrame`: this stream's own first frame (project frame number): for a single-card stream,
 * it is the clip's first frame; for a group stream, the earliest first frame among members; for
 * a below-dependent stream, the target card's first frame. Segments start from it every 15 frames
 * (`streamSegmentSpan`), so `firstSegment` is always 0; `originFrame` itself is not included in keys
 * (the keys already contain the sampling windows of members).
 *
 * M4 (contract E.4): `contentKey` is the stream content key (members take the **content key** from
 * the card plan, without environment), and `streamKey = resultKeyOf(contentKey, envFingerprint)` is
 * the result key for disk persistence and routing. For the same project across two environments,
 * `contentKey` is identical while `streamKey` differs. Without a fingerprint, no stream is produced
 * (returns `[]`), for the same reason as `CardFrameCache.plan()`.
 *
 * The two categories of cards that form solo streams (`soloStreamKind`: source-dependent cards, and
 * standalone cards whose box uses 3D) each produce a single-card stream with `kind: 'card'` and
 * `plane: 'local'`, also carrying `solo: 'source' | 'spatial'`, ordered after single-card streams
 * and group streams; they do not participate in group stream merging, but consume decoder budget.
 * When the project has neither category, the result is item-for-item identical to the original.
 *
 * `below` (defaults to `belowStreamsEnabled()`, **enabled by default**): heavy cards in the
 * prerender collection that are below-dependent, `context`, or unknown each produce a `kind: 'below'`
 * stream (`belowStreamSpec`), ordered after single-card streams and group streams; they do not
 * participate in group stream merging, but consume decoder budget. When passing `false`, the result
 * is item-for-item identical to having no such streams.
 */
export function planStreams(entry, { picked = () => true, budget = STREAM_DECODER_BUDGET, codeVersion = '', envFingerprint, below = belowStreamsEnabled(), projectId = null, projectScoped = false } = {}) {
  if (typeof envFingerprint !== 'string' || !envFingerprint) return [];
  // Replace cut segments with their internal cards (`src/kernel/cutFlatten.mjs`; unchanged when
  // there are no cut segments): virtual clips from the card plan can be found in this view
  const project = flatPlanProject(entry?.project);
  const plan = entry?.cardPlan;
  if (!project || !Array.isArray(plan) || !plan.length) return [];
  const scopeProjectId = typeof projectId === 'string' && projectId
    ? projectId
    : (projectScoped && typeof entry?.projectId === 'string' && entry.projectId ? entry.projectId : null);
  if (scopeProjectId && typeof entry?.projectId === 'string' && entry.projectId && entry.projectId !== scopeProjectId) {
    throw Object.assign(new Error('project-mismatch'), { code: 'project-mismatch' });
  }
  const effectiveCodeVersion = scopeProjectId ? `${codeVersion}|project:${scopeProjectId}` : codeVersion;
  const projectTag = scopeProjectId ? { projectId: scopeProjectId } : {};
  const fps = Number(project.fps) || 30;
  const stage = { width: Number(project.width) || 1920, height: Number(project.height) || 1080, camera3dFov: project.camera3dFov };
  const total = Math.max(1, Math.floor((Number(project.duration) || 0) * fps));
  const where = new Map();
  (project.tracks ?? []).forEach((track, ti) => (track.clips ?? []).forEach((clip, ci) => where.set(clip.id, { track, clip, ti, ci })));
  const layers = paintLayers(project, fps);
  const orderOf = new Map(layers.map(l => [l.clipId, l.order]));
  const singles = [];
  // The two categories of cards forming solo streams (`soloStreamKind`: source-dependent cards,
  // standalone cards whose box uses 3D): each gets a single-card stream, not participating in
  // group stream merging, but each consumes one decoder
  const solos = [];
  const soloSeen = new Set();
  for (const control of plan) {
    if (!picked(control.clipId)) continue;
    const at = where.get(control.clipId);
    if (!at) continue;
    const flat = streamEligible(control, at.clip, at.track, project);
    const solo = flat ? null : soloStreamKind(control, at.clip, at.track, project);
    if (!flat && !solo) continue;
    if (solo && soloSeen.has(control.clipId)) continue;
    const firstFrame = control.sampling?.firstFrame ?? Math.ceil(at.clip.start * fps - 1e-9);
    const lastFrame = Math.min(total - 1, firstFrame + control.count - 1);
    if (lastFrame < firstFrame) continue;
    const mountFrame = mountFrameOf(mountClipOf(at.clip), fps);
    // Cost: pixels to decode per second (encoded aspect ratio × frame rate, `src/render/streamBudget.mjs`).
    // Single-card streams are calculated by their rectangle upper bound
    const bound = localPlacement(at.clip, stage).bound;
    const item = { control, clip: at.clip, clipIds: [control.clipId], order: orderOf.get(control.clipId) ?? 0, from: Math.min(mountFrame, firstFrame), to: lastFrame,
      cost: streamCost(streamCodedPixels(bound.w, bound.h), fps) };
    if (solo) { soloSeen.add(control.clipId); solos.push({ ...item, solo }); } else singles.push(item);
  }
  singles.sort((a, b) => a.order - b.order);
  solos.sort((a, b) => a.order - b.order);
  const byClip = new Map(singles.map(s => [s.clipIds[0], s]));
  // Target cards of below-dependent streams (empty when `below: false`): do not participate in
  // group stream merging, but each consumes one decoder. Cards that have already formed solo streams
  // no longer produce such streams
  const belows = below ? belowTargets(plan, { picked, where, fps, total, orderOf, taken: soloSeen, project }) : [];
  // For streams produced in stage coordinates (group streams, below-dependent streams),
  // the rectangle upper bound is the entire frame
  const stageCost = streamCost(stageStreamPixels(stage), fps);
  const fixed = [...solos, ...belows.map(b => ({ ...b, cost: stageCost }))];
  const grouped = groupStreams(singles, layers, budget, fixed, stageCost);
  const specs = [];
  /**
   * Single-card stream of a card (wrapper layer's own coordinate system; appearance is not in the
   * stream): plane standalone cards and the two categories of cards forming solo streams are of this kind
   */
  const cardSpec = (m, base) => {
    const placement = localPlacement(m.clip, stage);
    // Member keys take the content key without the code fingerprint for generate snapshots
    // (`streamMemberKey`: modifying generate snapshots code should not invalidate streams);
    // fallback after `??` is only for legacy-shaped inputs without this field (uses legacy
    // content key, then legacy `snapshotKey || key`)
    const contentKey = cardStreamIdentity({ kind: 'card', fps, stage, codeVersion: effectiveCodeVersion,
      members: [{ key: m.control.streamMemberKey ?? m.control.contentKey ?? (m.control.snapshotKey || m.control.key), sampling: m.control.sampling, count: m.control.count }] });
    const streamKey = resultKeyOf(contentKey, envFingerprint);
    return { ...base, ...projectTag, streamKey, contentKey, envFingerprint, kind: 'card', plane: 'local', offset: placement.offset, bound: placement.bound, box: placement.box, members: [m.control] };
  };
  for (const g of grouped) {
    const members = g.clipIds.map(id => byClip.get(id));
    const first = Math.min(...members.map(m => m.from));
    const last = Math.max(...members.map(m => m.to));
    const firstVisible = Math.min(...members.map(m => m.control.sampling?.firstFrame ?? m.from));
    const base = {
      clipIds: [...g.clipIds], topClipId: g.clipIds[g.clipIds.length - 1], mountFrame: first,
      firstFrame: firstVisible, lastFrame: last,
      ...streamSegmentSpan(firstVisible, last),
      fps, stage, total,
      replay: streamNeedsReplay(members.map(m => m.control)),
    };
    if (members.length === 1) {
      specs.push(cardSpec(members[0], base));
    } else {
      const view = { x: 0, y: 0, w: stage.width, h: stage.height };
      const contentKey = cardStreamIdentity({ kind: 'group', fps, stage, codeVersion: effectiveCodeVersion,
        members: members.map(m => ({ key: m.control.cacheContentKey ?? m.control.key, sampling: m.control.sampling, count: m.control.count })) });
      const streamKey = resultKeyOf(contentKey, envFingerprint);
      specs.push({ ...base, ...projectTag, streamKey, contentKey, envFingerprint, kind: 'group', plane: 'stage', offset: { x: 0, y: 0 }, bound: evenRect(view, view), members: members.map(m => m.control) });
    }
  }
  // The two categories of cards forming solo streams: same shape as single-card streams, with
  // an added `solo` (which category; the splitter uses this to omit the browser copy). Replay for
  // source-dependent cards additionally inspects their input chain
  for (const m of solos) {
    const firstVisible = m.control.sampling?.firstFrame ?? m.from;
    specs.push({ ...cardSpec(m, {
      clipIds: [...m.clipIds], topClipId: m.clipIds[0], mountFrame: m.from,
      firstFrame: firstVisible, lastFrame: m.to,
      ...streamSegmentSpan(firstVisible, m.to),
      fps, stage, total,
      replay: m.solo === 'source' ? sourceNeedsReplay(project, m.clip, m.control) : streamNeedsReplay([m.control]),
    }), solo: m.solo });
  }
  if (belows.length) {
    specs.push(...belowStreamSpecs(entry, belows, { fps, stage, total, codeVersion: effectiveCodeVersion, envFingerprint }).map(s => ({ ...s, ...projectTag })));
  }
  return relockStreams(specs, entry?.streamLocks);
}

/**
 * "Same stream produced with another fingerprint exists in stream store" (task brief
 * `render-refactor-task.md` "Jia-2"): when a single-card stream's content key is in `locks`
 * (content key → environment fingerprint), this stream's key is produced using that fingerprint
 * (`streamKey = content key × that fingerprint`, `envFingerprint` also replaced with it, and local
 * recorded in `ownEnvFingerprint`). Locks are recorded only after the pipeline pulls that entire stream
 * back to the local stream store (`FramePipeline.adoptForeignStreams`), recorded on each entry's
 * `streamLocks`; therefore, streams keyed according to locks are guaranteed complete locally:
 * the producer does not re-produce, the stage plays the pulled-back stream, and splitting emits only
 * one copy per lock. Group streams and below-dependent streams are not swapped (not produced in other
 * environments). Returns the same array unchanged when there are no locks.
 */
export function relockStreams(specs, locks) {
  if (!locks || typeof locks.get !== 'function' || !locks.size) return specs;
  return specs.map(spec => {
    const fingerprint = spec?.kind === 'card' ? locks.get(spec.contentKey) : null;
    if (typeof fingerprint !== 'string' || !fingerprint || fingerprint === spec.envFingerprint) return spec;
    return { ...spec, streamKey: resultKeyOf(spec.contentKey, fingerprint), envFingerprint: fingerprint, ownEnvFingerprint: spec.envFingerprint };
  });
}

/**
 * A stream passed to splitting (`streams` in `render-node/split.mjs`): besides stream key and
 * segment range, it carries this stream's shape: written into the task's `input.stream` when
 * splitting emits the browser copy of a single-card stream (`docs/plan/browser-stream-task.md`
 * section 1; the page does not calculate these itself). Member card information is not here:
 * splitting retrieves it from the same card plan by `topClipId` (where cardId and hypervolume
 * flags reside).
 */
export function queueStreamOf(spec) {
  return {
    streamKey: spec.streamKey, contentKey: spec.contentKey, topClipId: spec.topClipId,
    originFrame: spec.originFrame, firstSegment: spec.firstSegment, lastSegment: spec.lastSegment,
    kind: spec.kind, plane: spec.plane, clipIds: [...(spec.clipIds ?? [])], fps: spec.fps,
    bound: spec.bound ? { ...spec.bound } : null, offset: spec.offset ? { ...spec.offset } : null,
    firstFrame: spec.firstFrame, lastFrame: spec.lastFrame, total: spec.total,
    // Replay start point: the splitter expands the subset of this stream using it (`streamNeed`
    // in `render-node/expand.mjs`), calculating the same subset as the stream-producing node does
    // from the full stream
    ...(Number.isFinite(spec.mountFrame) ? { mountFrame: spec.mountFrame } : {}),
    ...(spec.projectId ? { projectId: spec.projectId } : {}),
    // Below-dependent streams additionally carry lower layers included in the key (the splitter uses
    // this to know that this stream requires whole-scene lower layers and assets); other streams omit
    // this field, retaining their original shape
    ...(spec.kind === 'below' ? { belowClipIds: [...(spec.belowClipIds ?? [])] } : {}),
    // The two categories of cards forming solo streams (`soloStreamKind`) include which category:
    // the splitter uses this to omit the browser copy
    ...(spec.solo ? { solo: spec.solo } : {}),
  };
}

/**
 * Used for the online page's manifest plan: calculates streams solely based on clips in the
 * manifest (`picked` = in the manifest), regardless of whether classified as heavy locally or
 * whether the local machine can produce streams: which streams emit the splitter's own copy and
 * which emit only for the browser is determined by `listPlanOverrides` in `render-node/local-node.mjs`
 * (single-card streams and below-dependent streams emit their own copies when capable of producing
 * streams locally; group streams are marked only as `browserOnly`). Returns `planStreams` result;
 * `clips` is a Set or array of clip IDs.
 */
export function planListStreams(entry, clips, options = {}) {
  const listed = clips instanceof Set ? clips : new Set(Array.isArray(clips) ? clips : []);
  return planStreams(entry, { ...options, picked: clipId => listed.has(clipId) });
}

/**
 * **Isolated project** for this stream (G4 "How single-card pixels are isolated": stream version
 * of `isolatedCardProject`).
 *
 * Keeps only this stream's cards visible (one card for a single-card stream, a group for a group
 * stream); other clips on the same track and other tracks become hidden `sourceOnly` tracks: they do
 * not render visuals, but media effect cards can still find them when resolving inputs by source clip.
 * **Time is not shifted** (clips remain at their original timeline positions in the isolated project,
 * pushing frames by project frame number when producing segments; segment indices are converted from
 * `originFrame`); transparent background is guaranteed by the export page itself.
 *
 * Single-card streams also strip the wrapper layer appearance (box placed at `offset`, no scaling
 * or rotation, opacity / fade / motion / emphasis are all removed): these are added by the wrapper
 * layer on stage. Group streams are preserved as-is (appearance is rendered into the stream).
 */
export function isolatedStreamProject(project, spec) {
  if (spec?.kind === 'below') return isolatedBelowProject(project, spec);
  // Cards flattened from cut segments (`solo: 'flat'`): isolated along with this cut segment chain,
  // nested scenes calculate preroll as usual (`isolatedFlatProject` in `src/kernel/cutFlatten.mjs`)
  if (spec?.solo === 'flat') {
    const isolated = isolatedFlatProject(project, spec.topClipId, c => localClip(c, spec));
    if (!isolated) throw new Error(`Isolated project: the project has no clip ${spec.topClipId} in its cut segments`);
    return isolated;
  }
  const members = new Set(spec.clipIds);
  const ids = new Set((project.tracks ?? []).map(t => t.id));
  const tracks = [];
  for (const track of project.tracks ?? []) {
    const own = (track.clips ?? []).filter(c => members.has(c.id));
    if (!own.length) { tracks.push({ ...structuredClone(track), hidden: true, sourceOnly: true }); continue; }
    const clips = own.map(c => spec.plane === 'local' ? localClip(c, spec) : structuredClone(c));
    tracks.push({ ...structuredClone(track), hidden: false, sourceOnly: false, clips });
    const siblings = (track.clips ?? []).filter(c => !members.has(c.id));
    if (siblings.length) {
      let id = `__pc_source_${track.id}`, n = 1;
      while (ids.has(id)) id = `__pc_source_${track.id}_${n++}`;
      ids.add(id);
      tracks.push({ ...structuredClone(track), id, hidden: true, sourceOnly: true, clips: structuredClone(siblings) });
    }
  }
  const cloned = structuredClone(project);
  if (spec.plane === 'local' && Array.isArray(cloned.cuts)) {
    delete cloned.cutKind;
    for (const c of cloned.cuts) {
      if (c && (!cloned.activeCutId || c.id === cloned.activeCutId)) {
        delete c.kind;
        delete c.cameras;
      }
    }
  }
  return { ...cloned, tracks, _cardRender: { mode: 'final', frames: {}, missing: {} } };
}

/**
 * Which moment replay mounts from: clips flattened from cut segments (carrying `flat`) mount from
 * the earliest moment the nested scene was mounted (`flat.mount`, preroll will not be earlier
 * than this); other clips use their own mount time.
 */
function mountClipOf(clip) {
  const mount = clip?.flat?.mount;
  return Number.isFinite(mount) ? { ...clip, start: Math.min(clip.start, mount) } : clip;
}

function localClip(clip, spec) {
  const out = structuredClone(clip);
  delete out.motion; delete out.opacity; delete out.fadeIn; delete out.fadeOut; delete out.emphasis;
  const sizeExpr = stripOuterFrameExpr(clip.frameExpr);
  if (sizeExpr) out.frameExpr = sizeExpr;
  else delete out.frameExpr;
  const size = resolveFrameSize(clip.frame, spec.stage);
  // Top-left of the box = (x, y) - anchor offset; when anchor is [0,0], it is (x, y) itself
  out.frame = clip.frame || spec.offset.x || spec.offset.y
    ? { x: spec.offset.x, y: spec.offset.y, w: size.w, h: size.h, anchor: [0, 0] }
    : undefined;
  if (out.frame === undefined) delete out.frame;
  return out;
}

/* ======================================================================== *
 * Below-dependent streams (`kind: 'below'`, `docs/plan/prerender-products-contract.md` sections 5.1 and 5.2)
 *
 * This section contains only planning, keys, and isolated projects. How pixels in the stream
 * are retrieved (section 5.3: differential layer extraction) is in `./bakery/capture-below.mjs`,
 * hooked up by `StreamProducer.runSegment`; how they are pasted back onto the stage (section 5.4)
 * is on the page side (`src/render/Stage.tsx`, `streamPlayer.ts`). Whether to emit such streams is
 * governed by `belowStreamsEnabled`, enabled by default.
 * ======================================================================== */

/**
 * Project data not covered by a layer's cached content key (`control.cacheContentKey`) that would
 * still alter the layer's visual; returns undefined if none (this entry will not appear in the digest).
 *
 * Currently there is only one such item: **pixel maps** attached to media clips (`clip.pixelMap`,
 * the corresponding definition in the project, and other assets referenced in the definition).
 * Cached content keys originate from the card graph (`projectCardGraph` in `src/kernel/cardGraph.mjs`),
 * which chains only filters, audio effects, and emphasis into nodes, leaving pixel maps out of the graph;
 * without supplementing this item, modifying a lower-layer asset's pixel map would leave the
 * below-dependent stream's key unchanged, causing the stale stream to keep being pasted.
 */
export function belowLayerExtra(project, clip) {
  const ref = clip?.pixelMap;
  if (!ref) return undefined;
  const def = (project?.pixelMaps ?? []).find(x => x?.id === ref.id) ?? null;
  const ids = new Set();
  const walk = value => {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (!value || typeof value !== 'object') return;
    for (const [name, inner] of Object.entries(value)) {
      if (name === 'mediaId' && typeof inner === 'string' && inner) ids.add(inner);
      else walk(inner);
    }
  };
  walk(def);
  const media = [...ids].sort().map(id => {
    const m = (project?.media ?? []).find(x => x?.id === id);
    return [id, m ? (m.hash ?? m.url ?? m.path ?? null) : null];
  });
  return { pixelMap: ref, def, media };
}

/**
 * One **below-dependent stream** per target card. `targets` is the result of `belowTargets`;
 * each returned item follows the shape of a group stream (stage coordinates, `plane: 'stage'`,
 * zero `offset`, `bound` covers the entire frame, leaving tightening to be measured during the
 * stream production pass), plus:
 *
 *   - `clipIds` has only the target card (this stream is attached to it); `belowClipIds` are the
 *     lower layers included in the key, in painter's order (bottom first);
 *   - Key: `cardStreamIdentity({ kind: 'below' })`. Lower layers use `belowLayersOf` (sharing
 *     the same determination as the page's input signature and isolated project), with each layer
 *     using its cached content key in the card plan plus its sampling window, plus `belowLayerExtra`.
 *     If any layer cannot find a key in the card plan (a card unrecognized by prerender), the
 *     entire stream falls back to whole-scene keys (`belowScene: true`; coarser, but never wrong):
 *     since 0.7.19, computed from the subset expanded by this stream (`entry.subsetKey`), while
 *     legacy entries without it fall back to `entry.key`; if neither exists, omit this stream;
 *   - `replay` / `mountFrame`: replay is required if the target card or any card clip in lower
 *     layers (including media effect card clips hosting nodes) is motion-style, starting from the
 *     earliest mount frame among these stateful cards (cards not found in the card plan are treated
 *     as stateful). Pure media clips fetch frames directly by time and do not count;
 *   - `hasMedia`: whether the project has visual assets (if so, the stream production pass must
 *     wait for assets to be ready before taking screenshots, `bakeStream`'s `hasMedia`; hidden
 *     source clips also count, as media effect cards may connect to them).
 */
function belowStreamSpecs(entry, targets, { fps, stage, total, codeVersion, envFingerprint }) {
  const project = flatPlanProject(entry.project);
  const controlOf = new Map();
  for (const control of entry.cardPlan ?? []) if (control?.clipId && !controlOf.has(control.clipId)) controlOf.set(control.clipId, control);
  const visualMedia = new Set((project.media ?? []).filter(m => m && m.kind !== 'audio').map(m => m.id));
  // Assets inside cut segments also count (`kernel/cutIdentity.mjs`): must wait for them
  // to be ready before capturing screenshots
  const hasMedia = [...reachableMediaIds(entry.project)].some(id => visualMedia.has(id));
  const view = { x: 0, y: 0, w: stage.width, h: stage.height };
  const specs = [];
  for (const target of targets) {
    const { control, clip } = target;
    const found = belowLayersOf(project, control.clipId);
    const targetKey = control.cacheContentKey ?? control.key;
    if (!found || typeof targetKey !== 'string' || !targetKey) continue;
    const layers = [];
    let whole = false;
    for (const layer of found.below) {
      const lower = controlOf.get(layer.id);
      const key = lower?.cacheContentKey ?? lower?.key;
      if (typeof key !== 'string' || !key) { whole = true; break; }
      layers.push({ key, sampling: lower.sampling, count: lower.count, extra: belowLayerExtra(project, layer.clip) });
    }
    // If a layer cannot find a key in the card plan: fall back to the whole-scene key. Since 0.7.19,
    // this key is calculated from the subset expanded by this stream (same algorithm across both modes,
    // publisher, and nodes; `entry.subsetKey`, attached when `frame-pipeline.mjs` creates an entry),
    // no longer using the whole project's `entry.key`: changes in the project unrelated to this stream
    // no longer invalidate it. Entries without `subsetKey` (legacy callers, test doubles) use
    // `entry.key` as before
    const sceneKey = !whole ? null : typeof entry.subsetKey === 'function'
      ? entry.subsetKey(streamNeed({ fps, mountFrame: target.from, firstFrame: target.firstFrame, lastFrame: target.to, clipIds: [control.clipId], belowClipIds: found.below.map(layer => layer.id) }))
      : entry.key;
    if (whole && (typeof sceneKey !== 'string' || !sceneKey)) continue;
    const contentKey = cardStreamIdentity({ kind: 'below', fps, stage, codeVersion,
      members: [{ key: targetKey, sampling: control.sampling, count: control.count, extra: belowLayerExtra(project, clip) }],
      below: whole ? { scene: sceneKey } : { layers } });
    let mountFrame = target.from;
    const stateful = [control];
    for (const layer of found.below) {
      if (!layer.clip.cardId && !layer.clip.nodeId) continue;
      const lower = controlOf.get(layer.id) ?? null;
      stateful.push(lower);
      // Layers flattened from cut segments are pushed starting from the earliest moment
      // the nested scene was mounted (`mountClipOf`)
      if (streamNeedsReplay([lower])) mountFrame = Math.min(mountFrame, mountFrameOf(mountClipOf(layer.clip), fps));
    }
    specs.push({
      clipIds: [control.clipId], topClipId: control.clipId, mountFrame,
      firstFrame: target.firstFrame, lastFrame: target.to,
      ...streamSegmentSpan(target.firstFrame, target.to),
      fps, stage, total,
      replay: streamNeedsReplay(stateful),
      streamKey: resultKeyOf(contentKey, envFingerprint), contentKey, envFingerprint,
      kind: 'below', plane: 'stage', offset: { x: 0, y: 0 }, bound: evenRect(view, view),
      members: [control],
      belowClipIds: found.below.map(layer => layer.id), belowScene: whole, hasMedia,
      // Input signature of this stream in this project version: passed to the page when publishing layers
      // (`StreamProducer.publish`); the page computes the same signature against its own project, and a
      // mismatch indicates that lower layers have changed while the prerender process has not yet switched
      // versions: stale streams are not pasted (`src/editor/snapshotFeed.ts`). Omitted if uncomputable
      inputSig: streamInputSig(project, { clipIds: [control.clipId], kind: 'below' }),
    });
  }
  return specs;
}

/**
 * Two additional fields on the layer emitted to the page for below-dependent streams (`layer`
 * in ready index, `kind: 'stream'`); other streams return an empty object, leaving emitted
 * layers completely unchanged.
 *
 *   - `streamKind: 'below'`: the page uses this to attach the stream's plane under the stage root
 *     and paste it in stage coordinates (contract section 5.4), without mounting into wrapper layers;
 *   - `inputSig`: input signature of the project version that produced this stream (computed by
 *     `belowStreamSpecs`). Provided only to this stream's own target card; omitted if uncomputable
 *     (the page skips comparison).
 */
export function belowLayerMark(spec, clipId) {
  if (spec?.kind !== 'below') return {};
  const sig = clipId === spec.topClipId && typeof spec.inputSig === 'string' && spec.inputSig ? { inputSig: spec.inputSig } : {};
  return { streamKind: 'below', ...sig };
}

/**
 * **Isolated project** for below-dependent streams (contract section 5.3 first paragraph): preserves
 * the target card and all layers ordered below it in painter's order, hiding only layers above it.
 * `isolatedStreamProject` branches here when encountering `kind: 'below'` streams; the single-card
 * and group stream approach (hiding all non-members) remains unchanged.
 *
 *   - Tracks above target card: entire track becomes a hidden `sourceOnly` track (does not render,
 *     but media effect cards can still find them when resolving inputs by source clip);
 *   - Track containing target card: clips before it (below it in painter's order) and target card
 *     itself are kept, clips after it are moved to a hidden `sourceOnly` track;
 *   - Tracks below target card: unchanged (originally hidden tracks remain hidden), cards, assets,
 *     and their appearances are untouched;
 *   - Target card's appearance is kept as-is (this stream is produced in stage coordinates, with
 *     appearance rendered into the stream); time is not shifted.
 * "Above / below" shares the same painter's order as stream keys and input signatures
 * (`belowLayersOf` in `src/render/streamInputSig.mjs`).
 *
 * `withTarget: false`: hides even the target card (moved into that hidden track), leaving only lower
 * layers: the frame "without target card" required for differential layer extraction.
 */
export function isolatedBelowProject(project, spec, { withTarget = true } = {}) {
  const targetId = spec?.topClipId ?? spec?.clipIds?.[0];
  const source = project.tracks ?? [];
  let ti = -1, ci = -1;
  source.forEach((track, i) => (track.clips ?? []).forEach((clip, j) => { if (ti < 0 && clip.id === targetId) { ti = i; ci = j; } }));
  if (ti < 0) throw new Error(`Isolated project: the project has no clip ${targetId}`);
  const ids = new Set(source.map(t => t.id));
  const tracks = [];
  source.forEach((track, i) => {
    if (i < ti) { tracks.push({ ...structuredClone(track), hidden: true, sourceOnly: true }); return; }
    if (i > ti) { tracks.push(structuredClone(track)); return; }
    const clips = track.clips ?? [];
    const kept = clips.filter((_, j) => j < ci || (j === ci && withTarget));
    const hiddenClips = clips.filter((_, j) => j > ci || (j === ci && !withTarget));
    tracks.push({ ...structuredClone(track), hidden: false, sourceOnly: false, clips: structuredClone(kept) });
    if (hiddenClips.length) {
      let id = `__pc_source_${track.id}`, n = 1;
      while (ids.has(id)) id = `__pc_source_${track.id}_${n++}`;
      ids.add(id);
      tracks.push({ ...structuredClone(track), id, hidden: true, sourceOnly: true, clips: structuredClone(hiddenClips) });
    }
  });
  return { ...structuredClone(project), tracks, _cardRender: { mode: 'final', frames: {}, missing: {} } };
}

