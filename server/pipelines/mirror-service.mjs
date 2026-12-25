import { createMirrorStore } from "../lib/mirror-store.mjs";
import { isPrerender } from "../lib/render-role.mjs";
import { prerenderState } from "../lib/prerender-client.mjs";
import { createReadySessionRegistry, replayReadySessions as replaySessions } from "../lib/ready-session-registry.mjs";

/**
 * Process-level mirror store and ready-session RPC helpers shared across the editor and prerender
 * processes. Kept free of Vite dependencies so mid-tier services (such as `frame-service.mjs`)
 * and plugins can share a single mirror instance without importing `vite-plugin-mirror.ts`.
 */

export const mirrorStore = createMirrorStore();

/** Latest version of current editor page session */
export function latestMirror() { return mirrorStore.latestMirror(); }
globalThis.__PC_LATEST_MIRROR__ = latestMirror;

/** Fetch by `{session, localRev}`. Omitting `localRev` = latest version of that session */
export function getMirror(session, localRev) {
  return mirrorStore.getMirror(session, localRev);
}

/** Playhead of current editor page session */
export function latestPlayhead() {
  return mirrorStore.latestPlayhead();
}

/** Address on editor side (only prerender process has it); omitted in `agent` mode */
function editorUrl() { return String(process.env.PROMPTCUT_EDITOR_URL || "").replace(/\/+$/, ""); }

const pulling = new Map();

/**
 * Get a project version; if not in this process, pull back once via `PROMPTCUT_EDITOR_URL`.
 * Returns null if unavailable: callers (prologue of frame plugin) use this
 * to return 409 `MIRROR_MISSING`.
 */
export async function ensureMirror(session, localRev) {
  if (!session) return null;
  const hit = getMirror(session, localRev);
  if (hit) return hit;
  const base = editorUrl();
  if (!base) return null;
  const key = `${session}@${localRev ?? ""}`;
  let inFlight = pulling.get(key);
  if (!inFlight) {
    inFlight = (async () => {
      try {
        const query = `session=${encodeURIComponent(session)}` + (localRev === undefined || localRev === null || localRev === "" ? "" : `&localRev=${encodeURIComponent(String(localRev))}`);
        const res = await fetch(`${base}/api/data/project?${query}`, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) return null;
        const data = await res.json();
        if (!data?.ok || !data.project) return null;
        // What is pulled back is by definition "the version missing in this process",
        // often older than the latest in hand: use insert,
        // bypass pushFull's stale gate (that gate blocks out-of-order pushes;
        // if it blocks pull-backs, it can never be recovered)
        mirrorStore.insert({ session: data.session || session, localRev: data.localRev, project: data.project });
        return getMirror(data.session || session, data.localRev);
      } catch { return null; }
      finally { pulling.delete(key); }
    })();
    pulling.set(key, inFlight);
  }
  return inFlight;
}

/* ---------------------------------------------------------------- Forwarding */

let forwardChain = Promise.resolve();

async function postJson(url, body, timeoutMs = 15000) {
  const headers = { "Content-Type": "application/json" };
  if (process.env.PROMPTCUT_INTERNAL_TOKEN) headers["x-pc-internal-token"] = process.env.PROMPTCUT_INTERNAL_TOKEN;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

/** Forward this push to the prerender process. Only the editor process does this */
export function forwardMirror(pathname, payload, fallbackFull) {
  if (isPrerender) return;
  const remote = prerenderState();
  if (!remote.ready || !remote.url) return;
  const url = remote.url;
  forwardChain = forwardChain.then(async () => {
    try {
      const { status } = await postJson(url + pathname, payload);
      // It just restarted and has no baseline: backfill a full copy,
      // otherwise every subsequent patch will miss the baseline
      if (status === 409) {
        const full = fallbackFull();
        if (full) await postJson(url + "/api/data/project", full);
      }
    } catch { /* Prerender not ready / restarting: pull-back and catch-up push can still cover it */ }
  }, () => {});
}

/** After prerender process restarts: push the latest full copy of each session to catch up */
export async function repushMirror(url) {
  const all = mirrorStore.allLatest();
  for (const v of all) {
    try { await postJson(url + "/api/data/project", { session: v.session, localRev: v.localRev, project: v.project }); }
    catch { /* If catch-up fails, wait for the next push or pull-back */ }
  }
}

/* ------------------------------------------------ Session version registry (Item 4 Option A) */

/**
 * The last preload accepted by the prerender process for each page session
 * (`server/lib/ready-session-registry.mjs`). Only populated in the editor process;
 * replayed by `replayReadySessions` after the prerender process restarts.
 */
export const readySessionRegistry = createReadySessionRegistry();

/**
 * Prerender process accepted a preload: report to editor process to register.
 * What editor process receives itself is registered in place.
 * Fire and forget: registration is only for restart recovery, dropping one does not matter
 * (the next preload will report again).
 */
export function reportReadySession(session, localRev) {
  if (!session) return;
  if (!isPrerender) { readySessionRegistry.record(session, localRev); return; }
  const base = editorUrl();
  if (!base) return;
  void postJson(base + "/api/data/ready-session", { session, localRev }, 3000).catch(() => {});
}

/** For testing / diagnostics */
export function readySessionList() { return readySessionRegistry.list(); }

/**
 * After prerender process restarts and mirror catch-up push finishes: serially replay preload
 * per registry (one at a time, most recently active first).
 * `isCurrent`: if prerender process changes again during replay (restarts again),
 * stop and hand off to the next round.
 */
export async function replayReadySessions(url, isCurrent = () => true) {
  return replaySessions({
    sessions: readySessionRegistry.list(),
    resolve: (session, localRev) => (getMirror(session, localRev) ?? getMirror(session))?.localRev ?? null,
    preload: async ({ session, localRev }) => {
      const { status, data } = await postJson(url + "/api/frames/preload", { session, localRev, lane: "background" }, 10000);
      return { ok: status >= 200 && status < 300, status: data?.status ?? status };
    },
    isCurrent,
  });
}
