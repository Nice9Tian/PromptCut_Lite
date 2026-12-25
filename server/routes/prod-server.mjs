/**
 * Standalone lightweight production HTTP + WebSocket server (`startProdServer`).
 *
 * Serves prebuilt `dist/` static assets, handles `/__pc_ws` push notifications via the
 * zero-dependency RFC 6455 helper (`server/lib/ws.mjs`), loads the prebuilt Node SSR bundle
 * (`dist/server/ssr-host-bundle.mjs`) on demand for AI/MCP tools, and mounts the exact same
 * `server/routes/*` stack used by Vite Dev Server — with zero Vite runtime dependency.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { acceptUpgrade, rejectUpgrade } from "../lib/ws.mjs";
import { viaStagePort } from "../lib/http-guard.mjs";
import { stageRequestAllowed } from "../lib/stage-gate.mjs";
import { createMiddlewareStack } from "./middleware-stack.ts";
import { mountEditorRoutes, mountPrerenderRoutes } from "./mount.ts";
import { STAGE_PORTS_INJECT_MARK } from "./stage-ports.ts";
import { collectUserCardSources } from "./cards.ts";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

const DENIED_EXT = /\.(pem|crt)$/i;

/** Reject traversal, null bytes, backslashes, dot-files (`.env*`, `.git`), and cert/key files. */
function isUnsafeStaticPath(rawPath) {
  if (!rawPath || !rawPath.startsWith("/")) return true;
  if (/\\|%2e|%2f|%5c|%00|\0/i.test(rawPath)) return true;
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return true;
  }
  if (/\\|\0/.test(decoded)) return true;
  const parts = decoded.split("/");
  for (const seg of parts) {
    if (!seg) continue;
    if (seg === "." || seg === ".." || seg.startsWith(".")) return true;
  }
  if (DENIED_EXT.test(decoded)) return true;
  return false;
}

function injectStagePortsHtml(html, ports) {
  const tag = `<script>window.${STAGE_PORTS_INJECT_MARK}=${JSON.stringify(ports)};</script>`;
  const headMatch = /<head\b[^>]*>/i.exec(html);
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length;
    return html.slice(0, idx) + tag + html.slice(idx);
  }
  return tag + html;
}

/**
 * Parse CLI arguments matching Tauri sidecar and prerender child-process conventions.
 * @param {string[]} argv
 */
export function parseProdServerArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--strictPort") {
      opts.strictPort = true;
    } else if (a === "--port" && argv[i + 1] !== undefined) {
      opts.port = Number(argv[++i]);
    } else if (a.startsWith("--port=")) {
      opts.port = Number(a.slice("--port=".length));
    } else if (a === "--host" && argv[i + 1] !== undefined) {
      opts.host = String(argv[++i]);
    } else if (a.startsWith("--host=")) {
      opts.host = a.slice("--host=".length);
    } else if (a === "--role" && argv[i + 1] !== undefined) {
      opts.role = String(argv[++i]);
    } else if (a.startsWith("--role=")) {
      opts.role = a.slice("--role=".length);
    } else if (a === "--root" && argv[i + 1] !== undefined) {
      opts.root = path.resolve(argv[++i]);
    } else if (a.startsWith("--root=")) {
      opts.root = path.resolve(a.slice("--root=".length));
    } else if (a === "--dist" && argv[i + 1] !== undefined) {
      opts.distDir = path.resolve(argv[++i]);
    } else if (a.startsWith("--dist=")) {
      opts.distDir = path.resolve(a.slice("--dist=".length));
    }
  }
  return opts;
}

function listenWithFallback(httpServer, host, port, strictPort) {
  return new Promise((resolve, reject) => {
    let attemptPort = port;
    let tries = 0;
    const maxTries = strictPort || port === 0 ? 1 : 20;

    const onError = (err) => {
      if (err && err.code === "EADDRINUSE" && tries < maxTries) {
        attemptPort += 1;
        tries += 1;
        httpServer.listen(attemptPort, host);
        return;
      }
      httpServer.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      httpServer.off("error", onError);
      const addr = httpServer.address();
      resolve(typeof addr === "object" && addr ? addr.port : attemptPort);
    };

    httpServer.on("error", onError);
    httpServer.once("listening", onListening);
    tries += 1;
    httpServer.listen(attemptPort, host);
  });
}

/**
 * Start the standalone PromptCut production server.
 * @param {{
 *   root?: string;
 *   distDir?: string;
 *   host?: string;
 *   port?: number;
 *   strictPort?: boolean;
 *   role?: 'editor' | 'prerender';
 *   beforeRoutes?: (ctx: any) => void | Promise<void>;
 *   buildExtensions?: Record<string, any>;
 *   stagePorts?: boolean;
 *   includeLanOpen?: boolean;
 *   quiet?: boolean;
 * }} [options]
 */
export async function startProdServer(options = {}) {
  const root = path.resolve(options.root ?? DEFAULT_ROOT);
  const distDir = path.resolve(options.distDir ?? path.join(root, "dist"));
  const role = options.role ?? (process.env.PROMPTCUT_ROLE === "prerender" ? "prerender" : "editor");
  if (role === "prerender" && !process.env.PROMPTCUT_ROLE) {
    process.env.PROMPTCUT_ROLE = "prerender";
  }

  const host = role !== "prerender" && process.env.PROMPTCUT_LAN_HOST === "1"
    ? "0.0.0.0"
    : (options.host || "127.0.0.1");
  const requestedPort = Number.isFinite(options.port) ? options.port : 5210;
  const strictPort = options.strictPort === true;

  const stack = createMiddlewareStack();
  const wsClients = new Set();
  const closeHooks = [];

  const httpServer = http.createServer((req, res) => {
    stack.handle(req, res, (err) => {
      if (err) {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.end(err instanceof Error ? err.message : String(err));
        } else if (!res.writableEnded) {
          res.end();
        }
        return;
      }
      if (!res.writableEnded && !res.headersSent) {
        res.statusCode = 404;
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("Not Found");
      }
    });
  });
  httpServer.setMaxListeners(32);

  // WebSocket `/__pc_ws` push channel (never intercepts `/docservice` or other upgrade paths)
  httpServer.on("upgrade", (req, socket, head) => {
    const pathname = String(req.url || "/").split("?")[0];
    if (pathname !== "/__pc_ws") return;
    if (viaStagePort(req) && !stageRequestAllowed(req.method, req.url, { upgrade: true, headers: req.headers })) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    const conn = acceptUpgrade(req, socket, head, { maxPayload: 1024 * 1024 });
    if (!conn) return;
    wsClients.add(conn);
    conn.on("close", () => wsClients.delete(conn));
  });

  // Standalone SSR module loader backed by prebuilt `dist/server/ssr-host-bundle.mjs`
  let ssrBundlePromise = null;
  let ssrUserCardsDirty = true;
  const loadSsrBundle = () => {
    if (!ssrBundlePromise) {
      const bundlePath = path.join(distDir, "server", "ssr-host-bundle.mjs");
      ssrBundlePromise = import(pathToFileURL(bundlePath).href);
    }
    return ssrBundlePromise;
  };

  const ssrLoadModule = async (id) => {
    if (id.startsWith("/server/")) {
      return import(pathToFileURL(path.join(root, id.slice(1))).href);
    }
    const bundle = await loadSsrBundle();
    if (ssrUserCardsDirty && typeof bundle.refreshNodeUserCards === "function") {
      ssrUserCardsDirty = false;
      bundle.refreshNodeUserCards(collectUserCardSources(root));
    }
    if (bundle.ssrModules && Object.prototype.hasOwnProperty.call(bundle.ssrModules, id)) {
      return bundle.ssrModules[id];
    }
    throw new Error(`Standalone SSR bundle does not include module: ${id}`);
  };

  const logger = {
    info: (msg) => { if (!options.quiet) console.info(msg); },
    warn: (msg) => { if (!options.quiet) console.warn(msg); },
    error: (msg) => { console.error(msg); },
  };

  const ctx = {
    root,
    standalone: true,
    serverPort: requestedPort,
    middlewares: stack,
    httpServer,
    ws: {
      clients: wsClients,
      send(payload) {
        const text = JSON.stringify(payload);
        for (const conn of wsClients) {
          try { conn.send(text); } catch { /* ignore broken socket */ }
        }
      },
    },
    logger,
    ssrLoadModule,
    onCardFileWritten() {
      ssrUserCardsDirty = true;
    },
    onClose(fn) {
      closeHooks.push(fn);
    },
    ...(options.buildExtensions ? { buildExtensions: options.buildExtensions } : {}),
  };

  if (typeof options.beforeRoutes === "function") {
    await options.beforeRoutes(ctx);
  }

  let stagePortsHandle = null;
  if (role === "prerender") {
    await mountPrerenderRoutes(ctx);
  } else {
    const mounted = await mountEditorRoutes(ctx, {
      stagePorts: options.stagePorts,
      includeLanOpen: options.includeLanOpen,
    });
    stagePortsHandle = mounted.stagePorts;
  }

  // Static file serving strictly confined to `distDir`
  const distPrefix = distDir.endsWith(path.sep) ? distDir : distDir + path.sep;
  const indexHtmlPath = path.join(distDir, "index.html");

  const serveIndexHtml = async (req, res) => {
    if (!fs.existsSync(indexHtmlPath)) {
      res.statusCode = 503;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Prebuilt dist/index.html not found. Run npm run build first.");
      return;
    }
    let html = fs.readFileSync(indexHtmlPath, "utf8");
    if (stagePortsHandle) {
      await stagePortsHandle.waitReady();
      html = injectStagePortsHtml(html, stagePortsHandle.getPorts());
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    if (req.method === "HEAD") return res.end();
    res.end(html);
  };

  stack.use(async (req, res, next) => {
    const method = String(req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") return next();

    const rawUrl = String(req.originalUrl || req.url || "/");
    const rawPath = rawUrl.split("?")[0] || "/";
    if (isUnsafeStaticPath(rawPath)) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Forbidden");
      return;
    }

    if (rawPath === "/" || rawPath === "/index.html") {
      await serveIndexHtml(req, res);
      return;
    }

    const decoded = decodeURIComponent(rawPath);
    const rel = decoded.replace(/^\/+/, "");
    // Never serve dist/server/* (internal Node SSR bundle) over HTTP
    if (rel === "server" || rel.startsWith("server/")) {
      res.statusCode = 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Not Found");
      return;
    }

    const abs = path.resolve(distDir, rel);
    if (abs !== distDir && !abs.startsWith(distPrefix)) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Forbidden");
      return;
    }

    let stat = null;
    try {
      stat = fs.statSync(abs);
    } catch {
      stat = null;
    }

    if (stat && stat.isFile()) {
      const ext = path.extname(abs).toLowerCase();
      const mime = MIME_TYPES[ext] || "application/octet-stream";
      res.setHeader("Content-Type", mime);
      const isImmutableAsset = rel.startsWith("assets/") && rel !== "assets/cardAudioHost.js" && /-[A-Za-z0-9_-]{6,}\./.test(path.basename(rel));
      res.setHeader("Cache-Control", isImmutableAsset ? "public, max-age=31536000, immutable" : "no-cache");
      res.setHeader("Accept-Ranges", "bytes");

      const rangeHeader = req.headers.range;
      if (rangeHeader && method === "GET") {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
        if (m) {
          const start = m[1] ? Number(m[1]) : Math.max(0, stat.size - Number(m[2]));
          const end = m[2] ? Math.min(stat.size - 1, Number(m[2])) : stat.size - 1;
          if (start >= 0 && start <= end && end < stat.size) {
            res.statusCode = 206;
            res.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
            res.setHeader("Content-Length", String(end - start + 1));
            fs.createReadStream(abs, { start, end }).pipe(res);
            return;
          }
        }
      }

      res.statusCode = 200;
      res.setHeader("Content-Length", String(stat.size));
      if (method === "HEAD") return res.end();
      fs.createReadStream(abs).pipe(res);
      return;
    }

    // SPA fallback for HTML navigations outside /api/, /@, /assets/, /catalog/
    const accept = String(req.headers.accept || "");
    const hasExt = path.extname(rel).length > 0;
    if (
      !hasExt &&
      accept.includes("text/html") &&
      !rawPath.startsWith("/api/") &&
      !rawPath.startsWith("/@") &&
      !rawPath.startsWith("/assets/") &&
      !rawPath.startsWith("/catalog/")
    ) {
      await serveIndexHtml(req, res);
      return;
    }

    next();
  });

  const actualPort = await listenWithFallback(httpServer, host, requestedPort, strictPort);
  ctx.serverPort = actualPort;

  if (stagePortsHandle) {
    await stagePortsHandle.waitReady();
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const fn of closeHooks) {
      try { await fn(); } catch { /* ignore */ }
    }
    for (const conn of [...wsClients]) {
      try { conn.closeNow(); } catch { /* ignore */ }
    }
    wsClients.clear();
    await new Promise((resolve) => {
      try { httpServer.close(() => resolve()); } catch { resolve(); }
      setTimeout(resolve, 2000).unref();
    });
  };

  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const url = `http://${displayHost}:${actualPort}`;
  if (!options.quiet) {
    console.log(`PromptCut production server (${role}) listening on http://${host}:${actualPort}`);
  }

  return {
    root,
    distDir,
    role,
    host,
    port: actualPort,
    url,
    httpServer,
    stagePorts: stagePortsHandle,
    ssrLoadModule,
    ws: ctx.ws,
    close,
  };
}
