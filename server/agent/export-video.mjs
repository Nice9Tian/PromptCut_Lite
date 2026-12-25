/**
 * Server-side implementation for the `export_video` and `get_export_status` MCP tools.
 *
 * Shared by both execution paths in the editor process:
 *   - Bound to a document service replica (`server/agent/agent-exec.mjs`): reads the replica
 *     snapshot and its exact integer `rev` without mutating the live project or switching
 *     `activeCutId`.
 *   - Unbound / mirrored / local `.proc` draft (`server/agent/service/instance.mjs`): reads from
 *     the editor data mirror or `.pc-projects/<projectId>.proc` draft.
 *
 * Keeps the SSR seam invariant intact (`server/test/accept-018-rest-ssr-seam.test.mjs`): this
 * module never imports from `src/` directly; frontend helpers (`cutLookView`, `durationRules`,
 * `assertProjectCardAudio`) come exclusively through `./ssr-host.mjs`.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { cutLookView } from './ssr-host.mjs';
import { DELIVERABLE_NAMES, describeExport, exportsRoot, resolveExportDir } from '../pipelines/exports-list.mjs';

const DRAFT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const JOB_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const FRAMES_RE = /^\s*(\d+)\s*-\s*(\d+)\s*$/;

function projectsDirOf(root) {
  return process.env.PROMPTCUT_PROJECTS_DIR || path.join(root, '.pc-projects');
}

function fallbackContentEndOf(tracks) {
  let end = 0;
  for (const track of Array.isArray(tracks) ? tracks : []) {
    for (const clip of Array.isArray(track?.clips) ? track.clips : []) {
      const clipEnd = Number(clip?.end);
      if (Number.isFinite(clipEnd) && clipEnd > end) end = clipEnd;
    }
  }
  return end;
}

function fallbackManualDurationFor(requested, contentEnd) {
  return contentEnd > 0 && requested < contentEnd ? requested : null;
}

function fallbackEffectiveDuration(contentEnd, current, manual) {
  if (contentEnd <= 0) return current;
  return manual === null ? contentEnd : Math.min(manual, contentEnd);
}

/**
 * Settles the exported cut view's duration without modifying the live project.
 *
 * - Parked cut (`active === false`): `target.duration` in `project.cuts` can still hold the initial
 *   placeholder `30` from `add_cut` or a stale value after parked-cut edits. Follow `contentEnd`
 *   when the cut has clips, falling back to its stored duration (or 30) when empty.
 * - Active cut (`active === true`): follow `effectiveDuration(contentEnd, current, manual)` so an
 *   explicit manual truncation via `set_project_meta({ duration })` is honored.
 */
export function settleExportCutDuration(look, durationRules = null) {
  const contentEndOf = durationRules?.contentEndOf ?? fallbackContentEndOf;
  const effectiveDuration = durationRules?.effectiveDuration ?? fallbackEffectiveDuration;
  const manualDurationFor = durationRules?.manualDurationFor ?? fallbackManualDurationFor;
  const tracks = Array.isArray(look?.project?.tracks) ? look.project.tracks : [];
  const current = Number(look?.project?.duration);
  const safeCurrent = Number.isFinite(current) && current > 0 ? current : 30;
  const contentEnd = contentEndOf(tracks);
  if (!look?.active) {
    return contentEnd > 0 ? contentEnd : safeCurrent;
  }
  const manual = manualDurationFor(safeCurrent, contentEnd);
  return effectiveDuration(contentEnd, safeCurrent, manual);
}

/**
 * Validates and normalizes `export_video` arguments.
 */
export function parseExportArgs(args) {
  const projectId = typeof args?.projectId === 'string' ? args.projectId.trim() : '';
  if (!projectId) {
    throw new Error('projectId is required and must be a non-empty string (get it from get_project).');
  }
  const cutId = typeof args?.cutId === 'string' ? args.cutId.trim() : '';
  if (!cutId) {
    throw new Error('cutId is required and must be a non-empty string (get it from list_cuts or get_project).');
  }

  let fps;
  if (args?.fps !== undefined && args?.fps !== null) {
    if (typeof args.fps !== 'number' || !Number.isFinite(args.fps) || args.fps <= 0) {
      throw new Error(`fps must be a positive number, received ${JSON.stringify(args.fps)}.`);
    }
    fps = args.fps;
  }

  let frames;
  let frameRange = null;
  if (args?.frames !== undefined && args?.frames !== null) {
    if (typeof args.frames !== 'string') {
      throw new Error(`frames must be an inclusive string range "start-end" (e.g. "0-89"), received ${JSON.stringify(args.frames)}.`);
    }
    const m = FRAMES_RE.exec(args.frames);
    if (!m) {
      throw new Error(`Invalid frames range ${JSON.stringify(args.frames)}: expected "start-end" with non-negative integers (e.g. "0-89").`);
    }
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      throw new Error(`Invalid frames range ${JSON.stringify(args.frames)}: start (${start}) must be >= 0 and <= end (${end}).`);
    }
    frames = `${start}-${end}`;
    frameRange = { start, end };
  }

  let workers;
  if (args?.workers !== undefined && args?.workers !== null) {
    if (typeof args.workers !== 'number' || !Number.isInteger(args.workers) || args.workers < 1) {
      throw new Error(`workers must be a positive integer (>= 1), received ${JSON.stringify(args.workers)}.`);
    }
    workers = args.workers;
  }

  return { projectId, cutId, fps, frames, frameRange, workers };
}

/**
 * Normalizes and validates a `jobId` for `get_export_status`. Accepts either bare `<id>` or
 * `export-<id>` and rejects path traversal or malformed strings.
 */
export function normalizeExportJobId(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('jobId is required and must be a non-empty string returned by export_video.');
  }
  const trimmed = raw.trim();
  const bare = trimmed.startsWith('export-') ? trimmed.slice('export-'.length) : trimmed;
  if (!bare || !JOB_ID_RE.test(bare) || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new Error(`Invalid export jobId ${JSON.stringify(raw)}: expected an export job ID returned by export_video.`);
  }
  return bare;
}

async function readLocalDraft(root, projectId) {
  if (!root || !DRAFT_ID_RE.test(projectId)) return null;
  const file = path.join(projectsDirOf(root), `${projectId}.proc`);
  try {
    const raw = await fs.readFile(file, 'utf8');
    const doc = JSON.parse(raw);
    const project = doc?.project && typeof doc.project === 'object' ? doc.project : doc;
    if (!project || typeof project !== 'object') return null;
    const rev = Number.isSafeInteger(doc?.rev) ? doc.rev : 0;
    return { project, rev };
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw new Error(`Failed to read local project draft "${projectId}.proc": ${err?.message || err}`);
  }
}

/**
 * Lightweight fallback check for embedded card audio when the SSR host is unavailable.
 */
function assertCardAudioFallback(project) {
  const mediaById = new Map((Array.isArray(project?.media) ? project.media : []).map((m) => [m?.id, m]));
  for (const track of Array.isArray(project?.tracks) ? project.tracks : []) {
    if (!track || track.hidden || track.muted) continue;
    for (const clip of Array.isArray(track.clips) ? track.clips : []) {
      if (!clip || clip.audioMuted) continue;
      if (clip.embeddedAudio === true || clip.cardAudio) {
        const mediaId = clip.cardAudio?.mediaId;
        const asset = mediaId ? mediaById.get(mediaId) : null;
        if (!asset || !asset.url) {
          throw new Error(`Card audio for clip "${clip.id}" is missing its generated WAV rendition. Run render_card_audio first before exporting.`);
        }
      }
    }
  }
}

async function readJsonOrText(res) {
  const text = await res.text();
  try {
    return { data: JSON.parse(text), text };
  } catch {
    return { data: null, text };
  }
}

function extractErrorMessage(data, text, status) {
  if (data && typeof data === 'object') {
    if (typeof data.message === 'string' && data.message) return data.message;
    if (typeof data.error === 'string' && data.error) return data.error;
  }
  const trimmed = String(text || '').trim();
  return trimmed || `Export service returned HTTP ${status}`;
}

async function statDeliverablesOnDisk(absDir, id) {
  const deliverables = [];
  for (const name of DELIVERABLE_NAMES) {
    const file = path.resolve(absDir, name);
    if (!file.startsWith(path.resolve(absDir) + path.sep)) continue;
    try {
      const st = await fs.stat(file);
      if (st.isFile()) {
        deliverables.push({
          name,
          path: file,
          url: `/api/export/${id}/file/${name}`,
          bytes: st.size,
        });
      }
    } catch {
      /* File absent */
    }
  }
  return deliverables;
}

/**
 * Creates a server-side export client bound to this editor/Vite process.
 *
 * Uses the prerender process when active (`prerenderState().ready`), otherwise submits directly
 * to the local Vite server's `/api/export` endpoint (e.g. single-process dev/test servers).
 * Remembers which origin owns each submitted `jobId` so `get_export_status` always queries the
 * matching process, and falls back to on-disk export directories (`exportsRoot`) if a job is no
 * longer in memory.
 */
export function createExportService({
  root,
  localOrigin,
  getPrerenderState = null,
  waitPrerenderReady = null,
  fetchImpl = fetch,
} = {}) {
  /** jobId -> HTTP origin that owns this job */
  const jobOrigins = new Map();
  /** jobId -> submission metadata for deterministic reporting and disk fallback */
  const submitted = new Map();

  function originOfLocal() {
    const base = typeof localOrigin === 'function' ? localOrigin() : localOrigin;
    return typeof base === 'string' && base ? base.replace(/\/+$/, '') : null;
  }

  async function resolveSubmitOrigin() {
    const st = typeof getPrerenderState === 'function' ? getPrerenderState() : null;
    if (st?.ready && st.url) return st.url.replace(/\/+$/, '');
    if (st?.url && typeof waitPrerenderReady === 'function') {
      try {
        const ready = await waitPrerenderReady(15_000);
        if (ready) return String(ready).replace(/\/+$/, '');
      } catch {
        /* Fall back to local server */
      }
    }
    const local = originOfLocal();
    if (!local) throw new Error('No export service origin is available.');
    return local;
  }

  function statusOriginsFor(id) {
    const list = [];
    const seen = new Set();
    const push = (u) => {
      if (typeof u !== 'string' || !u) return;
      const clean = u.replace(/\/+$/, '');
      if (seen.has(clean)) return;
      seen.add(clean);
      list.push(clean);
    };
    push(jobOrigins.get(id));
    const st = typeof getPrerenderState === 'function' ? getPrerenderState() : null;
    if (st?.ready && st.url) push(st.url);
    push(originOfLocal());
    return list;
  }

  async function readDiskFallback(id) {
    if (!root) return null;
    const base = exportsRoot(root);
    const resolved = await resolveExportDir(base, `export-${id}`);
    if (!resolved.ok) return null;
    const desc = await describeExport(resolved.abs, `export-${id}`);
    let proj = null;
    try {
      proj = JSON.parse(await fs.readFile(path.join(resolved.abs, 'project.json'), 'utf8'));
    } catch {
      /* Optional project.json */
    }
    const remembered = submitted.get(id);
    const deliverables = await statDeliverablesOnDisk(resolved.abs, id);
    const preview = deliverables.find((d) => d.name === 'preview.mp4') ?? null;
    const fps = remembered?.fps ?? (Number(proj?.fps) > 0 ? Number(proj.fps) : 30);
    const width = remembered?.width ?? (Number(proj?.width) > 0 ? Number(proj.width) : 1920);
    const height = remembered?.height ?? (Number(proj?.height) > 0 ? Number(proj.height) : 1080);
    const duration = remembered?.duration ?? (Number(proj?.duration) || 0);
    const expectedFrames = remembered?.expectedFrames ?? Math.max(1, Math.floor(duration * fps));
    const projectId = remembered?.projectId ?? desc.projectId ?? (typeof proj?.id === 'string' ? proj.id : null);
    const cutId = remembered?.cutId ?? (typeof proj?.activeCutId === 'string' ? proj.activeCutId : null);
    const cutName = remembered?.cut?.name
      ?? (Array.isArray(proj?.cuts) ? proj.cuts.find((c) => c?.id === cutId)?.name : null)
      ?? cutId;
    const cut = cutId ? { id: cutId, name: cutName || cutId } : null;
    const rev = remembered?.rev ?? null;
    const outDir = remembered?.outDir ?? (process.env.PROMPTCUT_EXPORT_DIR ? resolved.abs : `out/export-${id}`);

    if (preview && preview.bytes > 0) {
      return {
        ok: true,
        jobId: id,
        status: 'done',
        stage: 'compose',
        done: expectedFrames,
        total: expectedFrames,
        progress: 1,
        expectedFrames,
        projectId,
        cutId,
        cut,
        rev,
        fps,
        width,
        height,
        duration,
        outDir,
        deliverable: preview,
        deliverables,
      };
    }
    if (desc.running) {
      return {
        ok: true,
        jobId: id,
        status: 'running',
        stage: 'render',
        done: 0,
        total: expectedFrames,
        progress: 0,
        expectedFrames,
        projectId,
        cutId,
        cut,
        rev,
        fps,
        width,
        height,
        duration,
        outDir,
      };
    }
    const message = 'Export directory exists on disk, but preview.mp4 is missing or empty.';
    return {
      ok: true,
      jobId: id,
      status: 'error',
      stage: 'compose',
      done: 0,
      total: expectedFrames,
      progress: 0,
      expectedFrames,
      error: message,
      message,
      projectId,
      cutId,
      cut,
      rev,
      fps,
      width,
      height,
      duration,
      outDir,
    };
  }

  return {
    root,

    async exportVideo(args, { snapshot = null, loadHost = null } = {}) {
      const { projectId, cutId, fps, frames, frameRange, workers } = parseExportArgs(args);

      let project = null;
      let rev = 0;
      const liveProject = snapshot?.project && typeof snapshot.project === 'object' ? snapshot.project : null;
      const liveId = typeof liveProject?.id === 'string' && liveProject.id ? liveProject.id : null;
      const boundId = typeof snapshot?.boundProjectId === 'string' && snapshot.boundProjectId ? snapshot.boundProjectId : null;

      if (liveProject && (projectId === liveId || (boundId && projectId === boundId))) {
        project = liveProject;
        rev = Number.isSafeInteger(snapshot?.rev) ? snapshot.rev : 0;
      } else {
        const draft = await readLocalDraft(root, projectId);
        if (draft) {
          project = draft.project;
          rev = draft.rev;
        } else {
          const openId = liveId || boundId;
          if (openId) {
            throw new Error(
              `Project "${projectId}" does not match the currently open project "${openId}" (and no local draft "${projectId}.proc" was found). ` +
              `Pass projectId: "${openId}" from get_project to export the active project.`,
            );
          }
          throw new Error(
            `Project "${projectId}" was not found: no project is currently open and no local draft "${projectId}.proc" exists.`,
          );
        }
      }

      // Build the cut view without mutating the live project or changing activeCutId.
      const look = cutLookView(project, cutId);
      const host = typeof loadHost === 'function' ? await loadHost().catch(() => null) : null;
      const exportProject = JSON.parse(JSON.stringify(look.project));
      const settledDuration = settleExportCutDuration(look, host?.durationRules ?? null);
      exportProject.duration = settledDuration;

      // Fail fast when a sound motion-graphics card is missing its generated WAV rendition.
      try {
        if (typeof host?.cardAudio?.assertProjectCardAudio === 'function') {
          host.cardAudio.assertProjectCardAudio(exportProject);
        } else {
          assertCardAudioFallback(exportProject);
        }
      } catch (err) {
        const msg = err?.message || String(err);
        throw new Error(
          /render_card_audio/i.test(msg)
            ? msg
            : `${msg} Run render_card_audio first before calling export_video.`,
        );
      }

      const effectiveFps = fps ?? (Number(exportProject.fps) > 0 ? Number(exportProject.fps) : 30);
      const width = Number(exportProject.width) > 0 ? Number(exportProject.width) : 1920;
      const height = Number(exportProject.height) > 0 ? Number(exportProject.height) : 1080;
      const expectedFrames = frameRange
        ? Math.max(1, frameRange.end - frameRange.start + 1)
        : Math.max(1, Math.floor(settledDuration * effectiveFps));

      const base = await resolveSubmitOrigin();
      const res = await fetchImpl(`${base}/api/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project: exportProject,
          ...(fps !== undefined ? { fps: effectiveFps } : {}),
          ...(frames !== undefined ? { frames } : {}),
          ...(workers !== undefined ? { workers } : {}),
          meta: {
            projectId,
            projectName: typeof exportProject.name === 'string' ? exportProject.name : undefined,
            cutId: look.cut.id,
            cutName: look.cut.name,
            rev,
          },
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const { data, text } = await readJsonOrText(res);
      if (!res.ok || !data?.id) {
        throw new Error(extractErrorMessage(data, text, res.status));
      }

      const jobId = String(data.id);
      const outDir = typeof data.outDir === 'string' ? data.outDir : `out/export-${jobId}`;
      const skippedMedia = Array.isArray(data.skippedMedia) ? data.skippedMedia : [];
      const record = {
        projectId,
        cutId: look.cut.id,
        cut: { id: look.cut.id, name: look.cut.name },
        rev,
        fps: effectiveFps,
        width,
        height,
        duration: settledDuration,
        expectedFrames,
        outDir,
      };
      jobOrigins.set(jobId, base);
      submitted.set(jobId, record);

      return {
        ok: true,
        jobId,
        status: typeof data.status === 'string' ? data.status : 'running',
        ...record,
        skippedMedia,
      };
    },

    async getExportStatus(args) {
      const id = normalizeExportJobId(args?.jobId);
      let job = null;
      for (const base of statusOriginsFor(id)) {
        let res;
        try {
          res = await fetchImpl(`${base}/api/export/${encodeURIComponent(id)}`, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(15_000),
          });
        } catch {
          continue;
        }
        if (res.status === 404) continue;
        const { data, text } = await readJsonOrText(res);
        if (!res.ok || !data || typeof data !== 'object') {
          throw new Error(extractErrorMessage(data, text, res.status));
        }
        job = data;
        jobOrigins.set(id, base);
        break;
      }

      if (!job) {
        const fromDisk = await readDiskFallback(id);
        if (fromDisk) return fromDisk;
        throw new Error(`Export job "${args.jobId}" was not found. Call export_video first and pass the returned jobId.`);
      }

      const remembered = submitted.get(id);
      const meta = job.meta && typeof job.meta === 'object' ? job.meta : null;
      const projectId = meta?.projectId ?? remembered?.projectId ?? null;
      const cutId = meta?.cutId ?? remembered?.cutId ?? null;
      const cutName = meta?.cutName ?? remembered?.cut?.name ?? cutId;
      const cut = cutId ? { id: cutId, name: cutName || cutId } : (remembered?.cut ?? null);
      const rev = meta && Object.hasOwn(meta, 'rev') ? meta.rev : (remembered?.rev ?? null);
      const fps = Number(job.fps) > 0 ? Number(job.fps) : (remembered?.fps ?? 30);
      const width = Number(job.width) > 0 ? Number(job.width) : (remembered?.width ?? 1920);
      const height = Number(job.height) > 0 ? Number(job.height) : (remembered?.height ?? 1080);
      const duration = Number.isFinite(Number(job.duration)) ? Number(job.duration) : (remembered?.duration ?? 0);
      const expectedFrames = Number(job.expectedFrames) > 0
        ? Number(job.expectedFrames)
        : (remembered?.expectedFrames ?? Math.max(1, Number(job.total) || 1));
      const done = Number.isFinite(Number(job.done)) ? Number(job.done) : 0;
      const total = Number(job.total) > 0 ? Number(job.total) : expectedFrames;
      const stage = job.stage || 'render';
      const outDir = typeof job.outDir === 'string' ? job.outDir : (remembered?.outDir ?? `out/export-${id}`);
      const status = typeof job.status === 'string' ? job.status : 'running';
      const progress = status === 'done'
        ? 1
        : Math.max(0, Math.min(1, total > 0 ? done / total : 0));

      const baseResult = {
        ok: true,
        jobId: id,
        status,
        stage,
        done,
        total,
        progress,
        expectedFrames,
        projectId,
        cutId,
        cut,
        rev,
        fps,
        width,
        height,
        duration,
        outDir,
      };

      if (status === 'running') {
        return baseResult;
      }

      if (status === 'error' || status === 'cancelled') {
        const message = typeof job.message === 'string' && job.message.trim()
          ? job.message.trim()
          : (status === 'cancelled' ? 'Export was cancelled.' : 'Export failed without a detailed error message.');
        return { ...baseResult, error: message, message };
      }

      // status === 'done': verify preview.mp4 exists and is non-empty on disk.
      const absDir = root ? path.resolve(exportsRoot(root), `export-${id}`) : null;
      const deliverables = absDir
        ? await statDeliverablesOnDisk(absDir, id)
        : (Array.isArray(job.deliverables) ? job.deliverables : []);
      const preview = deliverables.find((d) => d.name === 'preview.mp4') ?? null;
      if (!preview || !(preview.bytes > 0)) {
        const message = 'Export finished with exit code 0, but preview.mp4 is missing or empty on disk.';
        return { ...baseResult, status: 'error', progress: 0, error: message, message };
      }

      return {
        ...baseResult,
        progress: 1,
        deliverable: preview,
        deliverables,
      };
    },
  };
}
