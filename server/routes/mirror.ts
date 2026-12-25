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
import type { RouteServerContext } from "./context.ts";

export type MirrorVersion = { session: string; localRev: number; project: any; hash: string; at: number };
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

export function registerMirrorRoutes(ctx: RouteServerContext): void {
  ctx.middlewares.use("/api/data/project", (req, res) => {
    if (req.method === "GET") {
      const session = query(req, "session");
      const localRev = query(req, "localRev");
      const v = session ? getMirror(session, localRev) : latestMirror();
      if (!v) return sendJson(res, 404, { ok: false, error: "No mirror yet: the editor page has never been opened, or this version has already slid out of the window" });
      const head = latestPlayhead();
      return sendJson(res, 200, { ok: true, session: v.session, localRev: v.localRev, rev: v.localRev, projectHash: v.hash, at: v.at, t: head?.t ?? 0, project: v.project });
    }
    if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "GET / POST only" });
    readBody(req, res, 64 * 1024 * 1024, (d) => {
      try {
        const session = String(d.session || "");
        const localRev = Number(d.localRev ?? d.rev) || 0;
        const out = mirrorStore.pushFull({ session, localRev, project: d.project });
        sendJson(res, 200, { ok: true, session, localRev: out.localRev, projectHash: out.hash, ...(out.status === "stale" ? { stale: true } : {}) });
        const payload = { session, localRev, project: d.project };
        forwardMirror("/api/data/project", payload, () => payload);
      } catch (e: any) {
        sendJson(res, 400, { ok: false, error: e?.message || String(e) });
      }
    });
  });

  ctx.middlewares.use("/api/data/diff", (req, res) => {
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

  ctx.middlewares.use("/api/data/ready-session", (req, res) => {
    if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "POST only" });
    if (isPrerender) return sendJson(res, 404, { ok: false, error: "Session versions are only registered in the editor process" });
    readBody(req, res, 4 * 1024, (d) => {
      const session = typeof d.session === "string" ? d.session : "";
      if (!session || session.length > 200) return sendJson(res, 400, { ok: false, error: "Invalid session parameter" });
      sendJson(res, 200, { ok: true, changed: readySessionRegistry.record(session, d.localRev) });
    });
  });

  ctx.middlewares.use("/api/data/playhead", (req, res) => {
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
}
