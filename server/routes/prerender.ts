import type { RouteServerContext } from "./context.ts";
import type { AddressInfo } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { isPrerender } from "../lib/render-role.mjs";
import { prerenderState, setPrerender } from "../lib/prerender-client.mjs";
import { repushMirror, replayReadySessions } from "../pipelines/mirror-service.mjs";
import { stageOriginsOf, stagePortsOf } from "../lib/stage-ports.mjs";
import { listenSafe } from "../lib/safe-port.mjs";
import { createSessionLineForwarder } from "../render-node/session-diag.mjs";
import { localPrerenderMode } from "../lib/prerender-mode.mjs";
import { createPrerenderProxyHandler } from "../lib/prerender-proxy.mjs";

/**
 * Spawns and supervises the prerender process (docs/archive/topics/decoupling-plan.md
 * Section 3 "Prerender", Phase 2).
 *
 * As soon as the dev server on the editor side starts listening, it spawns a second Vite instance
 * (vite.prerender.config.ts) using the same node on another port, with **process priority set to
 * below normal**. The render workers and Chrome instances it spawns inherit this priority
 * (on Windows, child processes inherit the parent's BELOW_NORMAL by default), so even if the Agent
 * opens several Chrome instances rendering concurrently, the system still allocates CPU first
 * to the editor and the UI's own pair of hot-standby renderers.
 *
 * The page gets its address from /api/prerender/info, and long-running requests (prerender,
 * animated GIFs, export progress) are sent directly to it.
 */

/**
 * Stops restarting after several consecutive crashes, avoiding endlessly respawning a process
 * that fails to start
 */
const MAX_RESTARTS = 5;

/**
 * Picks an available port for the prerender process. Cannot simply `listen(0)`: machines where
 * the dynamic port range is shifted low may get "bad ports" like 1719, 6000, or 6665, which
 * browsers reject with ERR_UNSAFE_PORT and Node fetch reports as bad port; no one can connect
 * even when the prerender process is up. `listenSafe` switches to another port if it hits a bad
 * one (server/safe-port.mjs).
 */
async function freePort(): Promise<number> {
  const s = net.createServer();
  s.unref();
  const port = await listenSafe(s, "127.0.0.1");
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

/** Different ways the browser might open the editor side: prerender cross-origin allowlist */
/**
 * Origins allowed for the prerender process. The editor's own origin, **plus origins for the two
 * stage ports** (E1): when the page inside the stage iframe calls the prerender process (snapshot
 * bytes in J3, SSE in C3), its Origin header carries its own origin, not the editor's: missing it
 * results in blanket 403s.
 */
function editorOrigins(server: RouteServerContext): string[] {
  const addr = server.httpServer?.address() as AddressInfo | null;
  const port = addr?.port || server.serverPort || 5190;
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`, ...stageOriginsOf(port)];
}

/**
 * Where the bin used to spawn the second Vite instance is located.
 *
 * Check `<root>/node_modules/vite/bin/vite.js` first (standard installation); **resolve as a module
 * if not found**: a git worktree has no `node_modules` of its own (Node traverses up to the main
 * repository's copy), and the same applies to pnpm's non-hoisted layout. Hardcoding paths prevents
 * the prerender process from starting at all in either case, and the only symptom is "never ready",
 * making it hard to diagnose as a resolution problem.
 *
 * Vite's `exports` does not allow `./bin/vite.js`, so resolve the main entry point and walk back
 * to the package root.
 */
function viteBin(root: string): string {
  const local = path.join(root, "node_modules", "vite", "bin", "vite.js");
  if (fs.existsSync(local)) return local;
  try {
    const main = createRequire(import.meta.url).resolve("vite");
    const at = main.lastIndexOf(`${path.sep}vite${path.sep}`);
    if (at < 0) return local;
    const guess = path.join(main.slice(0, at + 6), "bin", "vite.js");
    return fs.existsSync(guess) ? guess : local;
  } catch { return local; }
}

function killTree(child: ChildProcess | null) {
  if (!child || child.exitCode !== null || !child.pid) return;
  // Prerender also manages render workers and Chrome; killing only it leaves orphans
  if (process.platform === "win32") spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  else child.kill("SIGKILL");
}

export function registerPrerenderRoutes(server: RouteServerContext): void {
      if (isPrerender) return;
      const root = server.root;

      server.middlewares.use("/api/prerender/info", (_req, res) => {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        const s = prerenderState();
        // `mode`: mode passed when spawning (`prerender-mode.mjs`), with just one extra key
        // `proxyUrl`: same-origin proxy path for embed / remote-proxy clients (avoid hardcoding
        // `/api/prerender/proxy` in `src/render/prerender.ts`, which `cardSourceFiles.mjs` embeds raw)
        res.end(JSON.stringify({ ok: true, url: s.url, proxyUrl: "/api/prerender/proxy", ready: s.ready, error: s.error, mode }));
      });

      // Same-origin reverse proxy to the local prerender process for embed / remote-proxy clients
      // (where the browser cannot reach `127.0.0.1:<prerenderPort>` directly due to CORS or remote host).
      // Enforces an explicit API allowlist, strips hop-by-hop/internal headers, and handles stream errors.
      server.middlewares.use("/api/prerender/proxy", createPrerenderProxyHandler(prerenderState));

      /*
       * Mode of the prerender process (docs/semantics/mechanism/rendering.md "Query rendering and
       * prerender process"; cloud-task.md I4(a)):
       * User machines default to one process: `full` when a local Agent is present, `user` when not.
       * The editor process always hosts a local Agent (`vite-plugin-ai`), so it defaults to `full`;
       * if `PROMPTCUT_PRERENDER_MODE` is explicitly set in the editor environment, follow it
       * (`localPrerenderMode`).
       */
      const mode = localPrerenderMode(process.env);

      let child: ChildProcess | null = null;
      let closing = false;
      const tail: string[] = [];

      const start = async () => {
        const port = await freePort();
        const url = `http://127.0.0.1:${port}`;
        const addr = server.httpServer?.address() as AddressInfo | null;
        const editorPort = addr?.port || server.serverPort || 5190;
        const stagePorts = stagePortsOf(editorPort);
        const internalToken = process.env.PROMPTCUT_INTERNAL_TOKEN || (globalThis as any).__PC_INTERNAL_TOKEN__ || (() => {
          const tok = ((globalThis as any).__PC_INTERNAL_TOKEN__ = "pc-tok-" + Math.random().toString(36).slice(2) + Date.now().toString(36));
          return tok;
        })();
        process.env.PROMPTCUT_INTERNAL_TOKEN = internalToken;
        const spawnArgs = server.standalone
          ? [path.join(root, "server", "prod-server.mjs"), "--role", "prerender", "--port", String(port), "--strictPort", "--host", "127.0.0.1"]
          : [viteBin(root), "--config", path.join(root, "vite.prerender.config.ts"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"];
        child = spawn(process.execPath, spawnArgs, {
          cwd: root,
          env: {
            ...process.env,
            PROMPTCUT_ROLE: "prerender",
            PROMPTCUT_PRERENDER_MODE: mode,
            PROMPTCUT_CORS_ORIGINS: editorOrigins(server).join(","),
            PROMPTCUT_STAGE_PORTS: stagePorts.join(","),
            PROMPTCUT_INTERNAL_TOKEN: internalToken,
            /*
             * Address of the editor side, used by the mirror plugin to pull back the whole project (A7).
             * The frame request body only contains `{session, localRev}`; when a forwarded push is dropped
             * or this process just started up, it uses this key to `GET /api/data/project?session=&localRev=`
             * and fetch that version back.
             *
             * [ruling] Included in all three modes. The plan (cloud-task.md I1, I4(a)) specified that `agent`
             * mode would not include it and the project would be pushed by the Agent server (I2), but I2's push
             * is not yet here: today local Agent queries only include `{session, localRev}` and rely on this
             * address to pull back; the asset service base URL (`assetServiceOrigin` in `asset-client.ts`)
             * is also still this. Without it, `agent` mode launched locally cannot query a single image.
             * Remove it as planned once I2 push and I3 "tell asset service address on launch" land.
             */
            PROMPTCUT_EDITOR_URL: editorOrigins(server)[0],
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        try {
          os.setPriority(child.pid!, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch { /* Failure to set priority does not affect functionality, just loses a layer of protection */ }
        const keep = (c: Buffer) => { tail.push(c.toString()); if (tail.length > 30) tail.shift(); };
        /*
         * Prerender process output only keeps the tail for error reporting on crash; among these,
         * queue node and session event lines pushing queues to the document service
         * (`[queue-node] docservice.session.*`, throttled by event at source, see `vite-plugin-frames.ts`)
         * are forwarded into the editor process logs, so "detach, resume, rebuild" can be seen from
         * the editor side during chaos tests. Lines contain no session IDs or credentials.
         */
        const forwardOut = createSessionLineForwarder((line: string) => console.info(`[prerender] ${line}`));
        const forwardErr = createSessionLineForwarder((line: string) => console.info(`[prerender] ${line}`));
        child.stdout?.on("data", keep);
        child.stderr?.on("data", keep);
        child.stdout?.on("data", forwardOut);
        child.stderr?.on("data", forwardErr);
        // Host render service worker process: records of the page request gate in the prerender process
        // (`[page-gate] …`, rate-limited at source) are forwarded as-is, showing what was blocked
        // in the management process logs
        if (process.env.PROMPTCUT_RENDER_BROKER) {
          let gateTail = "";
          child.stdout?.on("data", (c: Buffer) => {
            const lines = (gateTail + c.toString()).split(/\r?\n/);
            gateTail = (lines.pop() ?? "").slice(-4000);
            for (const line of lines) if (line.startsWith("[page-gate]")) console.info(line.slice(0, 2000));
          });
        }
        /*
         * For troubleshooting (disabled by default): when `PROMPTCUT_PRERENDER_LOG=<file>`, appends all
         * output of the prerender process as-is into this file, each chunk prefixed with the received
         * timestamp (used in `docs/archive/agent-reports/AGENT-uc-latency.md` to investigate tab switching
         * freezes). Does nothing if unset.
         */
        const fullLog = String(process.env.PROMPTCUT_PRERENDER_LOG || "").trim();
        if (fullLog) {
          const tee = (c: Buffer) => { try { fs.appendFileSync(fullLog, `@${Date.now()} ${c.toString()}`); } catch { /* Ignore if unable to write */ } };
          child.stdout?.on("data", tee);
          child.stderr?.on("data", tee);
        }
        setPrerender({ url, ready: false, error: null });

        const me = child;
        me.on("exit", (code) => {
          if (child === me) child = null;
          setPrerender({ ready: false, error: `Prerender process exited (code ${code}): ${tail.join("").trim().slice(-400)}` });
          if (closing) return;
          const n = prerenderState().restarts + 1;
          setPrerender({ restarts: n });
          if (n <= MAX_RESTARTS) setTimeout(() => { if (!closing) start().catch(() => {}); }, 1000 * n);
        });

        // Ready = its own health-check endpoint responds (vite-plugin-vision registered on the
        // prerender side)
        const t0 = Date.now();
        while (child === me && Date.now() - t0 < 120000) {
          try {
            const r = await fetch(`${url}/api/prerender/health`, { signal: AbortSignal.timeout(2000) });
            if (r.ok) {
              setPrerender({ ready: true, error: null, restarts: 0 });
              /*
               * It just started up (or just restarted after a crash) and has no projects at hand.
               * Push the latest version of each session as a catch-up; otherwise, the next frame request must
               * fall back to a pull-back: a pull-back is an extra round trip, and crash-restarts often coincide
               * with the user scrubbing the timeline.
               */
              /*
               * After catch-up pushing the mirror, replay preloads serially according to the session version
               * registry (Item 4 Option A): the prerender process only recognizes session versions brought by
               * preload; after a crash and restart, it relies on this step to learn each session's version again,
               * with no action needed from the page. If it restarts again during replay (`child !== me`), stop
               * and hand off to the next round.
               */
              void repushMirror(url)
                .then(() => replayReadySessions(url, () => child === me))
                .then((results) => { if (results.length) console.log(`[prerender] Replaying preload after restart: ${JSON.stringify(results)}`); })
                .catch(() => {});
              return;
            }
          } catch { /* Not up yet */ }
          await new Promise((r) => setTimeout(r, 300));
        }
      };

      server.httpServer?.once("listening", () => {
        start().catch((e) => setPrerender({ ready: false, error: e?.message || String(e) }));
      });
      const stop = () => { closing = true; killTree(child); };
      server.httpServer?.on("close", stop);
      process.once("exit", stop);
}
