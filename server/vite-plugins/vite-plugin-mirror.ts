import type { Plugin, ViteDevServer } from "vite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isPrerender } from "../lib/render-role.mjs";
import {
  mirrorStore,
  readySessionRegistry,
  forwardMirror,
  latestMirror,
  getMirror,
  latestPlayhead,
  ensureMirror,
  repushMirror,
  reportReadySession,
  readySessionList,
  replayReadySessions,
} from "../pipelines/mirror-service.mjs";

export type MirrorVersion = { session: string; localRev: number; project: any; hash: string; at: number };
/** C4: "which layers are currently missing near playhead" reported by the page, up to 8 entries */
export type WantedFrame = { clipId: string; frame: number };

export {
  latestMirror,
  getMirror,
  latestPlayhead,
  ensureMirror,
  repushMirror,
  reportReadySession,
  readySessionList,
  replayReadySessions,
};

/* ---------------------------------------------------------------- HTTP */

function sendJson(res: ServerResponse, code: number, data: unknown) {
  if (res.headersSent) return;
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

function readBody(req: IncomingMessage, res: ServerResponse, limit: number, then: (d: any) => void) {
  let body = "", size = 0, over = false;
  req.on("data", (c: Buffer) => {
    if (over) return;
    size += c.length;
    if (size > limit) { over = true; sendJson(res, 413, { ok: false, error: "Push body too large" }); req.destroy(); return; }
    body += c;
  });
  req.on("end", () => {
    if (over) return;
    try { then(JSON.parse(body || "{}")); }
    catch (e: any) { sendJson(res, 400, { ok: false, error: e?.message || String(e) }); }
  });
}

function query(req: IncomingMessage, key: string): string | null {
  try { return new URL(req.url || "/", "http://127.0.0.1").searchParams.get(key); } catch { return null; }
}

export function mirrorPlugin(): Plugin {
  return {
    name: "promptcut-mirror",
    configureServer(server: ViteDevServer) {
      /* Full push + read by key */
      server.middlewares.use("/api/data/project", (req, res) => {
        if (req.method === "GET") {
          const session = query(req, "session");
          const localRev = query(req, "localRev");
          const v = session ? getMirror(session, localRev) : latestMirror();
          if (!v) return sendJson(res, 404, { ok: false, error: "No mirror yet: the editor page has never been opened, or this version has already slid out of the window" });
          const head = latestPlayhead();
          // rev / t are legacy field names, kept for callers that have not yet updated
          return sendJson(res, 200, { ok: true, session: v.session, localRev: v.localRev, rev: v.localRev, projectHash: v.hash, at: v.at, t: head?.t ?? 0, project: v.project });
        }
        if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "GET / POST only" });
        readBody(req, res, 64 * 1024 * 1024, (d) => {
          try {
            const session = String(d.session || "");
            const localRev = Number(d.localRev ?? d.rev) || 0;
            const out = mirrorStore.pushFull({ session, localRev, project: d.project });
            sendJson(res, 200, { ok: true, session, localRev: out.localRev, projectHash: out.hash, ...(out.status === "stale" ? { stale: true } : {}) });
            /*
             * Full pushes are **always** forwarded, even on `stale`: after the page receives a 409
             * MIRROR_MISSING for a frame request, it re-pushes the full copy once, and the editor side
             * most likely already has this version (what lacks it is the prerender side). If not forwarded
             * here, the "re-push" only loops within the editor, and prerender will never catch up on that
             * version. The forwarded full copy carries its own baseline; if it arrives late, the other side
             * drops it itself via `stale` without corrupting the sequence (patches cannot do this: they need
             * a baseline, so they are only forwarded on `ok`).
             */
            const payload = { session, localRev, project: d.project };
            forwardMirror("/api/data/project", payload, () => payload);
          } catch (e: any) {
            sendJson(res, 400, { ok: false, error: e?.message || String(e) });
          }
        });
      });

      /* Two-level diff */
      server.middlewares.use("/api/data/diff", (req, res) => {
        if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "POST only" });
        readBody(req, res, 16 * 1024 * 1024, (d) => {
          try {
            const session = String(d.session || "");
            const out = mirrorStore.pushDiff({ session, fromLocalRev: d.fromLocalRev, toLocalRev: d.toLocalRev, hash: d.projectHash, patch: d.patch });
            if (out.status === "resync") {
              return sendJson(res, 409, { ok: false, code: "MIRROR_RESYNC", reason: out.reason, localRev: out.localRev, error: `Mirror mismatch (${out.reason}), push the whole project again` });
            }
            sendJson(res, 200, { ok: true, session, localRev: out.localRev, projectHash: out.hash, ...(out.status === "stale" ? { stale: true } : {}) });
            if (out.status === "ok") {
              const payload = { session, fromLocalRev: d.fromLocalRev, toLocalRev: d.toLocalRev, projectHash: d.projectHash, patch: d.patch };
              forwardMirror("/api/data/diff", payload, () => {
                const v = getMirror(session, out.localRev);
                return v ? { session, localRev: v.localRev, project: v.project } : null;
              });
            }
          } catch (e: any) {
            sendJson(res, 400, { ok: false, error: e?.message || String(e) });
          }
        });
      });

      /*
       * Session version registry (Item 4 Option A): the prerender process checks in here every time
       * it accepts a preload. Registered only in the editor process: it is the parent process of the
       * prerender process, and after prerender crashes and restarts, it replays preloads from the table.
       */
      server.middlewares.use("/api/data/ready-session", (req, res) => {
        if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "POST only" });
        if (isPrerender) return sendJson(res, 404, { ok: false, error: "Session versions are only registered in the editor process" });
        readBody(req, res, 4 * 1024, (d) => {
          const session = typeof d.session === "string" ? d.session : "";
          if (!session || session.length > 200) return sendJson(res, 400, { ok: false, error: "Invalid session parameter" });
          sendJson(res, 200, { ok: true, changed: readySessionRegistry.record(session, d.localRev) });
        });
      });

      /*
       * The playhead takes a separate path. Its cadence is completely different from the project:
       * the project is "push only on change", while the playhead is "report current time once when
       * stopped": if mixed together, scrubbing the playhead would send the whole project on another
       * round trip.
       *
       * C4's `wanted` rides on the same path (up to 8 `{clipId, frame}` entries): the page reports
       * at most once every 100 ms "which layers are currently missing near the playhead", and the
       * editor process **forwards it as-is, just like diffs**, to the prerender process without waiting
       * for a reply, so that `latestPlayhead()` in the prerender process can include it.
       * Omitting `wanted` from the forwarded body means silently dropping the entire hint, so the
       * whitelist here and in `setPlayhead` must be updated together.
       */
      server.middlewares.use("/api/data/playhead", (req, res) => {
        if (req.method === "GET") {
          const head = latestPlayhead();
          return sendJson(res, head ? 200 : 404, head ? { ok: true, ...head } : { ok: false, error: "No playhead yet" });
        }
        if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "GET / POST only" });
        readBody(req, res, 64 * 1024, (d) => {
          try {
            const session = String(d.session || "");
            const head = mirrorStore.setPlayhead(session, d.t, d.playing, d.wanted);
            sendJson(res, 200, { ok: true, ...head });
            forwardMirror("/api/data/playhead", { session, t: head.t, playing: head.playing, ...(head.wanted ? { wanted: head.wanted } : {}) }, () => null);
          } catch (e: any) {
            sendJson(res, 400, { ok: false, error: e?.message || String(e) });
          }
        });
      });
    },
  };
}

export default mirrorPlugin;
