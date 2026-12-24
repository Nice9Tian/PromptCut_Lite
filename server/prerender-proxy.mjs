/**
 * Security allowlist, header sanitization, and resilient HTTP streaming handler
 * for `/api/prerender/proxy` in the editor dev server.
 *
 * Only explicit browser-needed prerender API endpoints are forwarded; static
 * files (e.g. `/out/docservice/...`, `/out/collaboration/...`, `/src/...`) and
 * internal server-to-server routes (`/api/frames/render-node`) are rejected
 * with 403.
 */
import http from "node:http";
import { apiPath } from "./http-guard.mjs";

export const FORBIDDEN_PROXY_PATH_BODY = JSON.stringify({
  ok: false,
  error: "Forbidden prerender proxy path",
});

/** Hop-by-hop and internal/spoofable headers stripped before forwarding. */
const STRIPPED_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "origin",
  "referer",
  "x-pc-internal-token",
  "x-pc-stage-client",
]);

/**
 * Validate whether a raw `req.url` mounted under `/api/prerender/proxy` is
 * allowed to be forwarded to the local prerender server.
 */
export function isAllowedPrerenderProxyPath(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  if (/[\r\n\0]/.test(rawUrl)) return false;

  const qIdx = rawUrl.indexOf("?");
  const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  if (!rawPath.startsWith("/")) return false;
  if (/(^|\/)\.\.(\/|$)/.test(rawPath)) return false;
  if (/\\|%00|%2e|%2f|%5c/i.test(rawPath)) return false;

  const normalized = apiPath(rawUrl);

  if (normalized.startsWith("/api/frames/")) {
    if (
      normalized === "/api/frames/render-node" ||
      normalized.startsWith("/api/frames/render-node/")
    ) {
      return false;
    }
    return true;
  }
  if (normalized === "/api/export" || normalized.startsWith("/api/export/")) return true;
  if (normalized.startsWith("/api/vision/")) return true;
  if (normalized === "/api/ai/visual" || normalized.startsWith("/api/ai/visual/")) return true;
  if (normalized === "/api/cards/dom" || normalized.startsWith("/api/cards/dom/")) return true;
  if (normalized === "/api/data/costs" || normalized.startsWith("/api/data/costs/")) return true;
  if (normalized === "/api/prerender/health") return true;

  return false;
}

/**
 * Build the sanitized upstream request path (collapsing duplicate slashes in
 * the pathname while preserving original casing and query string).
 */
export function buildUpstreamProxyPath(rawUrl) {
  const qIdx = rawUrl.indexOf("?");
  const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const query = qIdx >= 0 ? rawUrl.slice(qIdx) : "";
  return rawPath.replace(/\/{2,}/g, "/") + query;
}

/**
 * Copy incoming headers while stripping hop-by-hop headers (including any
 * listed in `Connection`) and internal/spoofable headers, then set `host`.
 */
export function sanitizePrerenderProxyHeaders(incomingHeaders, targetHost) {
  const blocked = new Set(STRIPPED_REQUEST_HEADERS);
  if (incomingHeaders && typeof incomingHeaders === "object") {
    for (const [k, v] of Object.entries(incomingHeaders)) {
      if (k.toLowerCase() !== "connection" || v === undefined) continue;
      const values = Array.isArray(v) ? v : [v];
      for (const entry of values) {
        for (const token of String(entry).split(",")) {
          const name = token.trim().toLowerCase();
          if (name) blocked.add(name);
        }
      }
    }
  }

  const out = {};
  if (incomingHeaders && typeof incomingHeaders === "object") {
    for (const [k, v] of Object.entries(incomingHeaders)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (lower === "host" || blocked.has(lower)) continue;
      out[lower] = v;
    }
  }
  out.host = targetHost;
  return out;
}

/**
 * Create the `/api/prerender/proxy` middleware handler with allowlist
 * enforcement, header sanitization, and full stream error/disconnect handling.
 */
export function createPrerenderProxyHandler(getState) {
  return (req, res) => {
    const s = getState();
    if (!s || !s.ready || !s.url) {
      res.statusCode = 503;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({ ok: false, error: "Prerender process is not ready" }));
      return;
    }

    const rawUrl = typeof req.url === "string" ? req.url : "";
    if (!isAllowedPrerenderProxyPath(rawUrl)) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(FORBIDDEN_PROXY_PATH_BODY);
      return;
    }

    let target;
    try {
      target = new URL(s.url);
    } catch {
      res.statusCode = 502;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({ ok: false, error: "Invalid prerender target URL" }));
      return;
    }

    const upstreamPath = buildUpstreamProxyPath(rawUrl);
    const headers = sanitizePrerenderProxyHeaders(req.headers, target.host);
    let activeProxyRes = null;

    const destroyUpstream = () => {
      if (!proxyReq.destroyed) proxyReq.destroy();
      if (activeProxyRes && !activeProxyRes.destroyed) activeProxyRes.destroy();
    };

    const proxyReq = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        method: req.method,
        path: upstreamPath,
        headers,
      },
      (proxyRes) => {
        activeProxyRes = proxyRes;
        proxyRes.on("error", () => {
          if (!res.destroyed) res.destroy();
        });
        if (res.destroyed || res.writableEnded) {
          if (!proxyRes.destroyed) proxyRes.destroy();
          return;
        }
        if (!res.headersSent) {
          res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        }
        proxyRes.pipe(res);
      },
    );

    proxyReq.on("error", (err) => {
      if (!res.headersSent && !res.destroyed) {
        res.statusCode = 502;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.end(JSON.stringify({ ok: false, error: `Prerender proxy error: ${err.message}` }));
      } else if (!res.destroyed) {
        res.destroy();
      }
    });

    req.on("error", () => {
      if (!proxyReq.destroyed) proxyReq.destroy();
    });

    res.on("error", () => {
      destroyUpstream();
    });

    res.on("close", () => {
      if (!res.writableEnded) {
        destroyUpstream();
      }
    });

    req.pipe(proxyReq);
  };
}
