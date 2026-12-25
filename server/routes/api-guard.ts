import { originOk, jsonContentType, apiPath, isAssetServicePath, fromLocalClient, lanApiAllowed } from "../lib/http-guard.mjs";
import { tr } from "../lib/i18n.mjs";
import type { RouteServerContext } from "./context.ts";

/** Route prefixes where body is raw bytes and Content-Type is determined by file type */
export const RAW_BODY_PREFIXES = [
  "/api/media/upload/",
  "/api/export/media/",
  "/api/chats/attach/upload",
  "/api/stt/upload/",
  "/api/export/audio-mix/",
  "/api/prerender/proxy/api/export/media/",
  "/api/prerender/proxy/api/export/audio-mix/",
];

/** Same-origin and Content-Type guard for `/api/**`. Must be mounted before all API routes. */
export function registerApiGuardRoutes(ctx: RouteServerContext): void {
  ctx.middlewares.use((req, res, next) => {
    const url = apiPath(req.url);
    if (!url.startsWith("/api/")) return next();
    if (isAssetServicePath(req.url)) return next();

    const deny = (error: string) => {
      res.statusCode = 403;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({ ok: false, error }));
    };

    if (!lanApiAllowed() && !fromLocalClient(req)) {
      return deny(tr("LAN devices can only access the asset service; to open up other endpoints, set PROMPTCUT_LAN_API=1 at startup"));
    }

    if (!originOk(req)) {
      return deny(tr("Cross-origin request rejected (Origin: {0})", req.headers.origin));
    }

    const method = String(req.method || "GET").toUpperCase();
    const hasCt = !!req.headers["content-type"];
    const rawBody = RAW_BODY_PREFIXES.some((p) => url.startsWith(p));
    if (method !== "GET" && method !== "HEAD" && hasCt && !rawBody && !jsonContentType(req)) {
      return deny("This endpoint only accepts Content-Type: application/json");
    }

    next();
  });
}
