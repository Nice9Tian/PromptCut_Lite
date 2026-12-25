import type { IncomingMessage, ServerResponse } from "node:http";
import { loadCosts, loadTuning, saveTuning, upsertCosts, filterCosts } from "../lib/costs-store.mjs";
import { isPrerender } from "../lib/render-role.mjs";
import { prerenderState } from "../lib/prerender-client.mjs";
import type { RouteServerContext } from "./context.ts";

const MAX_BODY = 8 * 1024 * 1024;

function sendJson(res: ServerResponse, code: number, data: unknown) {
  if (res.headersSent) return;
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

function readBody(req: IncomingMessage, res: ServerResponse, then: (d: any) => void) {
  let body = "", size = 0, over = false;
  req.on("data", (c: Buffer) => {
    if (over) return;
    size += c.length;
    if (size > MAX_BODY) { over = true; sendJson(res, 413, { ok: false, error: "Probe record too large" }); req.destroy(); return; }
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

let forwardChain: Promise<unknown> = Promise.resolve();

function forwardToPrerender(urlPath: string, body: unknown) {
  if (isPrerender) return;
  const remote = prerenderState();
  if (!remote.ready || !remote.url) return;
  const url = remote.url + urlPath;
  forwardChain = forwardChain.then(async () => {
    try {
      await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch { /* Prerender not ready / restarting */ }
  }, () => {});
}

export function registerCostsRoutes(ctx: RouteServerContext): void {
  const root = ctx.root;
  ctx.middlewares.use("/api/data/costs", (req, res) => {
    const method = String(req.method || "GET").toUpperCase();
    let sub = "/";
    try { sub = new URL(req.url || "/", "http://127.0.0.1").pathname.replace(/\/+$/, "") || "/"; } catch { sub = "/"; }

    if (sub === "/tuning") {
      if (method !== "PUT" && method !== "POST") return sendJson(res, 405, { ok: false, error: "PUT only" });
      return readBody(req, res, (d) => {
        const raw = d && typeof d === "object" && "tuning" in d ? d.tuning : d;
        try {
          const tuning = saveTuning(root, raw);
          sendJson(res, 200, { ok: true, tuning });
          forwardToPrerender("/api/data/costs/tuning", { tuning: raw });
        } catch (e: any) {
          sendJson(res, 500, { ok: false, error: e?.message || String(e) });
        }
      });
    }
    if (sub !== "/") return sendJson(res, 404, { ok: false, error: `No such endpoint: ${sub}` });

    if (method === "GET") {
      const device = query(req, "device");
      const mode = query(req, "mode");
      const costs = filterCosts(loadCosts(root), device, mode);
      return sendJson(res, 200, { ok: true, device: device ?? null, mode: mode ?? null, costs, tuning: loadTuning(root) });
    }
    if (method !== "PUT" && method !== "POST") return sendJson(res, 405, { ok: false, error: "GET / PUT only" });
    readBody(req, res, (d) => {
      const records = Array.isArray(d?.records) ? d.records : Array.isArray(d) ? d : null;
      if (!records) return sendJson(res, 400, { ok: false, error: "Missing records:[]" });
      try {
        const out = upsertCosts(root, records);
        sendJson(res, 200, { ok: true, count: out.count, added: out.added, updated: out.updated });
        forwardToPrerender("/api/data/costs", { records });
      } catch (e: any) {
        sendJson(res, 500, { ok: false, error: e?.message || String(e) });
      }
    });
  });
}
