import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { STAGE_PORTS, stagePortsOf } from "../lib/stage-ports.mjs";
import { STAGE_CLIENT_HEADER, viaStagePort } from "../lib/http-guard.mjs";
import { stageRequestAllowed, stageGateLog, STAGE_DENY_BODY, setStageMediaHashesGetter } from "../lib/stage-gate.mjs";
import type { RouteServerContext } from "./context.ts";

export const STAGE_PORTS_INJECT_MARK = "__PC_STAGE_PORTS__";

export function projectMediaHashes(project: any): Set<string> {
  const hashes = new Set<string>();
  if (!project || !Array.isArray(project.media)) return hashes;
  for (const m of project.media) {
    if (typeof m.hash === "string" && m.hash) hashes.add(m.hash.toLowerCase());
    if (typeof m.tiers?.original === "string" && m.tiers.original) hashes.add(m.tiers.original.toLowerCase());
    if (typeof m.tiers?.small === "string" && m.tiers.small) hashes.add(m.tiers.small.toLowerCase());
    if (typeof m.url === "string") {
      const match = /\/@media\/([0-9a-fA-F]{64})/i.exec(m.url);
      if (match) hashes.add(match[1].toLowerCase());
    }
  }
  return hashes;
}

export function currentProjectMediaHashes(): Set<string> | null {
  const getter = (globalThis as any).__PC_LATEST_MIRROR__;
  const m = typeof getter === "function" ? getter() : null;
  if (!m || !m.project) return null;
  return projectMediaHashes(m.project);
}

export interface StagePortsHandle {
  getPorts(): number[];
  waitReady(): Promise<void>;
  stop(): void;
}

export function registerStagePortsRoutes(ctx: RouteServerContext): StagePortsHandle {
  let ports: number[] = [];
  const servers: http.Server[] = [];
  let ready: Promise<void> = Promise.resolve();

  const forwardHeaders = (req: http.IncomingMessage) => ({ ...req.headers, [STAGE_CLIENT_HEADER]: req.socket.remoteAddress || "" });

  const makeProxy = (listenHost: string, listenPort: number, targetPort: number): Promise<http.Server | null> =>
    new Promise((resolve) => {
      const proxy = http.createServer((req, res) => {
        const ok = stageRequestAllowed(req.method, req.url, { headers: req.headers, projectMediaHashes: currentProjectMediaHashes });
        stageGateLog(req.method, req.url, false, ok);
        if (!ok) {
          res.writeHead(403, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "origin-agent-cluster": "?1", connection: "close" });
          res.end(STAGE_DENY_BODY);
          return;
        }
        const up = http.request(
          { host: "127.0.0.1", port: targetPort, method: req.method, path: req.url, headers: forwardHeaders(req) },
          (pres) => {
            res.writeHead(pres.statusCode ?? 502, { ...pres.headers, "origin-agent-cluster": "?1" });
            pres.pipe(res);
          },
        );
        up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
        req.pipe(up);
      });
      proxy.on("upgrade", (req, socket: Duplex, head: Buffer) => {
        const ok = stageRequestAllowed(req.method, req.url, { upgrade: true, headers: req.headers });
        stageGateLog(req.method, req.url, true, ok);
        if (!ok) {
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        const up = http.request({ host: "127.0.0.1", port: targetPort, method: req.method, path: req.url, headers: forwardHeaders(req) });
        up.on("upgrade", (pres, psocket, phead) => {
          const lines = [`HTTP/1.1 ${pres.statusCode} ${pres.statusMessage}`];
          for (const [k, v] of Object.entries(pres.headers)) {
            for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`);
          }
          socket.write(lines.join("\r\n") + "\r\n\r\n");
          if (phead?.length) socket.write(phead);
          psocket.pipe(socket);
          socket.pipe(psocket);
          psocket.on("error", () => socket.destroy());
          socket.on("error", () => psocket.destroy());
        });
        up.on("error", () => socket.destroy());
        if (head?.length) up.write(head);
        up.end();
      });
      proxy.on("error", () => resolve(null));
      proxy.listen(listenPort, listenHost, () => resolve(proxy));
    });

  setStageMediaHashesGetter(currentProjectMediaHashes);

  ctx.middlewares.use((req, res, next) => {
    if (!viaStagePort(req) || stageRequestAllowed(req.method, req.url, { headers: req.headers, projectMediaHashes: currentProjectMediaHashes })) return next();
    res.statusCode = 403;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(STAGE_DENY_BODY);
  });

  ctx.middlewares.use("/api/stage/ports", (_req, res) => {
    void ready.then(() => {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({ ok: true, count: STAGE_PORTS, ports }));
    });
  });

  const startProxies = () => {
    const addr = ctx.httpServer?.address() as AddressInfo | null;
    if (!addr || typeof addr === "string") return;
    const host = addr.address;
    ready = (async () => {
      for (const p of stagePortsOf(addr.port)) {
        const s = await makeProxy(host, p, addr.port);
        if (s) { servers.push(s); ports.push(p); }
        else ctx.logger.warn(`[stage-ports] Port ${p} could not start (probably in use), this stage falls back to same-origin`);
      }
      if (ports.length) ctx.logger.info(`[stage-ports] Stage ports ${ports.join(" / ")} (with Origin-Agent-Cluster: ?1)`);
    })();
  };

  if (ctx.httpServer?.listening) startProxies();
  else ctx.httpServer?.on("listening", startProxies);

  const stop = () => {
    for (const s of servers) s.close();
    servers.length = 0;
    ports = [];
  };
  ctx.httpServer?.on("close", stop);
  ctx.onClose?.(stop);

  return {
    getPorts: () => ports,
    waitReady: () => ready,
    stop,
  };
}
