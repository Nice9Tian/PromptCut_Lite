/**
 * Unified route mounting for both Vite Dev Server (via `vite-plugin-routes-bridge.ts`) and
 * standalone production HTTP/WS server (`server/routes/prod-server.mjs`).
 *
 * Preserves the exact security-critical middleware registration order:
 *   Editor:
 *     locale -> frame-ancestors -> api-guard -> stage-ports -> export -> exports-list -> mirror
 *     -> costs -> frames -> ai -> stt -> shots -> track -> subject -> media -> chats -> cards
 *     -> projects -> vision -> skill -> skill-state -> collect -> web -> prerender -> voice
 *     -> audio -> docservice -> optional lan-open
 *   Prerender:
 *     prerender-gate -> cors-for-editor -> api-guard -> export -> mirror -> costs -> frames
 *     -> (editorUrl ? asset-proxy : media) -> cards -> vision
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createFrameAncestorsMiddleware } from "../lib/embed-csp.mjs";
import { isPrerenderRequestAllowed, PRERENDER_DENY_BODY } from "../lib/prerender-gate.mjs";
import { createAssetProxyMiddleware } from "../lib/asset-client.ts";
import type { RouteServerContext } from "./context.ts";
import { registerLocaleRoutes } from "./locale.ts";
import { registerApiGuardRoutes } from "./api-guard.ts";
import { registerStagePortsRoutes, type StagePortsHandle } from "./stage-ports.ts";
import { registerExportRoutes } from "./export.ts";
import { registerExportsListRoutes } from "./exports-list.ts";
import { registerMirrorRoutes } from "./mirror.ts";
import { registerCostsRoutes } from "./costs.ts";
import { registerFramesRoutes } from "./frames.ts";
import { registerAiRoutes } from "./ai.ts";
import { registerSttRoutes } from "./stt.ts";
import { registerShotsRoutes } from "./shots.ts";
import { registerTrackRoutes } from "./track.ts";
import { registerSubjectRoutes } from "./subject.ts";
import { registerMediaRoutes } from "./media.ts";
import { registerChatsRoutes } from "./chats.ts";
import { registerCardsRoutes } from "./cards.ts";
import { registerProjectsRoutes } from "./projects.ts";
import { registerVisionRoutes } from "./vision.ts";
import { registerSkillRoutes } from "./skill.ts";
import { registerSkillStateRoutes } from "./skill-state.ts";
import { registerCollectRoutes } from "./collect.ts";
import { registerWebRoutes } from "./web.ts";
import { registerPrerenderRoutes } from "./prerender.ts";
import { registerVoiceRoutes } from "./voice.ts";
import { registerAudioRoutes } from "./audio.ts";
import { registerDocserviceRoutes } from "./docservice.ts";

function parseSimpleOrigins(raw: unknown): string[] {
  const entries = typeof raw === "string" ? raw.split(",") : Array.isArray(raw) ? raw : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of entries) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed === "*" || trimmed.toLowerCase() === "null" || /\s/.test(trimmed)) continue;
    try {
      const u = new URL(trimmed);
      if ((u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && (u.pathname === "/" || u.pathname === "") && !u.search && !u.hash && u.origin && u.origin !== "null") {
        if (!seen.has(u.origin)) {
          seen.add(u.origin);
          out.push(u.origin);
        }
      }
    } catch { /* ignore invalid origin */ }
  }
  return out;
}

export interface MountEditorOptions {
  /** Whether to register locale middleware (set false when already mounted by Vite's localePlugin). */
  includeLocale?: boolean;
  /** Whether to register embed frame-ancestors CSP middleware (default true). */
  includeFrameAncestors?: boolean;
  /** Explicit CSP frame-ancestors value or list of embed origins. */
  embedOrigins?: string[];
  /** Whether to register stage-ports reverse proxies (defaults to `process.env.PROMPTCUT_NO_STAGE_PORTS !== "1"`). */
  stagePorts?: boolean;
  /** Whether to load optional `server/lan/open-routes.mjs` if present (default true). */
  includeLanOpen?: boolean;
}

export interface MountedEditor {
  stagePorts: StagePortsHandle | null;
}

export async function mountEditorRoutes(
  ctx: RouteServerContext,
  opts: MountEditorOptions = {},
): Promise<MountedEditor> {
  if (opts.includeLocale !== false) {
    registerLocaleRoutes(ctx);
  }
  if (opts.includeFrameAncestors !== false) {
    const origins = opts.embedOrigins ?? parseSimpleOrigins(process.env.PROMPTCUT_EMBED_ORIGINS);
    const csp = origins.length > 0 ? `frame-ancestors 'self' ${origins.join(" ")}` : "frame-ancestors 'self'";
    ctx.middlewares.use(createFrameAncestorsMiddleware(csp));
  }

  // Security gates MUST precede all API routes
  registerApiGuardRoutes(ctx);

  const enableStagePorts = opts.stagePorts ?? (process.env.PROMPTCUT_NO_STAGE_PORTS !== "1");
  const stagePorts = enableStagePorts ? registerStagePortsRoutes(ctx) : null;

  registerExportRoutes(ctx);
  registerExportsListRoutes(ctx);
  registerMirrorRoutes(ctx);
  registerCostsRoutes(ctx);
  registerFramesRoutes(ctx);
  registerAiRoutes(ctx);
  registerSttRoutes(ctx);
  registerShotsRoutes(ctx);
  registerTrackRoutes(ctx);
  registerSubjectRoutes(ctx);
  await registerMediaRoutes(ctx);
  registerChatsRoutes(ctx);
  registerCardsRoutes(ctx);
  registerProjectsRoutes(ctx);
  registerVisionRoutes(ctx);
  registerSkillRoutes(ctx);
  registerSkillStateRoutes(ctx);
  registerCollectRoutes(ctx);
  registerWebRoutes(ctx);
  registerPrerenderRoutes(ctx);
  registerVoiceRoutes(ctx);
  registerAudioRoutes(ctx);
  await registerDocserviceRoutes(ctx);

  if (opts.includeLanOpen !== false) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const lanOpenFile = path.resolve(here, "..", "lan", "open-routes.mjs");
    if (fs.existsSync(lanOpenFile)) {
      try {
        const mod: any = await import(pathToFileURL(lanOpenFile).href);
        mod?.registerLanOpenRoutes?.(ctx);
      } catch { /* LAN routes optional (absent in Lite) */ }
    }
  }

  return { stagePorts };
}

export interface MountPrerenderOptions {
  /** Whether to register locale middleware (default true in standalone). */
  includeLocale?: boolean;
  /** Whether to register prerender-gate middleware (default true). */
  includePrerenderGate?: boolean;
  /** Origins allowed for editor->prerender CORS (defaults to `PROMPTCUT_CORS_ORIGINS`). */
  corsOrigins?: string[];
  /** Editor asset-service origin for media proxying (defaults to `PROMPTCUT_EDITOR_URL`). */
  editorUrl?: string;
}

export async function mountPrerenderRoutes(
  ctx: RouteServerContext,
  opts: MountPrerenderOptions = {},
): Promise<void> {
  if (opts.includeLocale !== false) {
    registerLocaleRoutes(ctx);
  }
  if (opts.includePrerenderGate !== false) {
    ctx.middlewares.use((req, res, next) => {
      const check = isPrerenderRequestAllowed(req);
      if (!check.ok) {
        res.statusCode = 403;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        return res.end(PRERENDER_DENY_BODY);
      }
      next();
    });
  }

  const allowedOrigins = new Set(
    opts.corsOrigins ?? String(process.env.PROMPTCUT_CORS_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean),
  );
  ctx.middlewares.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Max-Age", "600");
      if (req.method === "OPTIONS") {
        res.statusCode = 204;
        return res.end();
      }
    }
    next();
  });

  registerApiGuardRoutes(ctx);
  registerExportRoutes(ctx);
  registerMirrorRoutes(ctx);
  registerCostsRoutes(ctx);
  registerFramesRoutes(ctx);

  const editor = String(opts.editorUrl ?? process.env.PROMPTCUT_EDITOR_URL ?? "").trim();
  if (editor) {
    ctx.middlewares.use(createAssetProxyMiddleware(editor));
  } else {
    await registerMediaRoutes(ctx);
  }

  registerCardsRoutes(ctx);
  registerVisionRoutes(ctx);
}
