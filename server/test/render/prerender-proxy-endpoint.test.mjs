/**
 * Unit and HTTP integration tests for `/api/prerender/proxy` security allowlist,
 * header sanitization, resilient stream error/disconnect handling, `embed-csp.mjs`,
 * and `vite.prerender.config.ts` `fsDeny`.
 *
 * Run: node --test server/test/prerender-proxy-endpoint.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import {
  isAllowedPrerenderProxyPath,
  sanitizePrerenderProxyHeaders,
  createPrerenderProxyHandler,
} from "../../lib/prerender-proxy.mjs";
import { createFrameAncestorsMiddleware } from "../../lib/embed-csp.mjs";
import { STAGE_CLIENT_HEADER } from "../../lib/http-guard.mjs";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");

function listenOnLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test("isAllowedPrerenderProxyPath allows only explicit browser-needed prerender API paths", () => {
  const allowed = [
    "/api/frames/status",
    "/api/frames/stream?session=s1&url=http%3A%2F%2F127.0.0.1%3A5190",
    "/api/frames/job/AbC123",
    "/api/export",
    "/api/export/start",
    "/api/export/media/job-1",
    "/api/export/audio-mix/mix-1",
    "/api/vision/check",
    "/api/ai/visual",
    "/api/ai/visual/frame-1.png",
    "/api/cards/dom",
    "/api/cards/dom/render",
    "/api/data/costs",
    "/api/data/costs/summary",
    "/api/prerender/health",
    "/api/prerender/health?ts=1",
  ];
  for (const p of allowed) {
    assert.equal(isAllowedPrerenderProxyPath(p), true, `Expected allowed: ${p}`);
  }
});

test("isAllowedPrerenderProxyPath rejects static files, internal render-node routes, and traversal tricks", () => {
  const blocked = [
    "",
    "/",
    "api/frames/status",
    "/out/docservice/projects.log",
    "/out/collaboration/rooms.json",
    "/out/cookies/bilibili.txt",
    "/src/main.tsx",
    "/.env",
    "/api/ai/config",
    "/api/projects",
    "/api/frames/render-node",
    "/api/frames/render-node/",
    "/api/frames/render-node/unbind",
    "/api/frames/RENDER-NODE",
    "//api/frames/render-node",
    "/api/frames//render-node",
    "/api/frames/../out/docservice/log",
    "/api/frames/%2e%2e/out/docservice/log",
    "/api/frames/%2E%2E/out/collaboration/state",
    "/api/frames/foo%2f..%2fbar",
    "/api/frames/foo%5cbar",
    "/api/frames/foo\\bar",
    "/api/frames/foo%00bar",
    "/api/frames/foo\0bar",
    "/api/frames/status\r\nX-Injected: 1",
    "/api/export-evil",
    "/api/ai/visual-evil",
    "/api/cards/dom-evil",
    "/api/data/costs-evil",
    "/api/prerender/health/extra",
    "/api/frames",
    "/api/vision",
  ];
  for (const p of blocked) {
    assert.equal(isAllowedPrerenderProxyPath(p), false, `Expected blocked: ${JSON.stringify(p)}`);
  }
});

test("sanitizePrerenderProxyHeaders strips hop-by-hop and internal/spoofable headers and sets host", () => {
  const sanitized = sanitizePrerenderProxyHeaders(
    {
      Host: "evil.example",
      Origin: "http://127.0.0.1:5190",
      Referer: "http://127.0.0.1:5190/?embed=1",
      "X-Pc-Internal-Token": "secret-token",
      "X-Pc-Stage-Client": "127.0.0.1",
      Connection: "keep-alive, x-custom-hop",
      "Keep-Alive": "timeout=5",
      "Proxy-Authenticate": "Basic",
      "Proxy-Authorization": "Basic abc",
      TE: "trailers",
      Trailer: "Expires",
      "Transfer-Encoding": "chunked",
      Upgrade: "websocket",
      "X-Custom-Hop": "should-be-stripped",
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Range: "bytes=0-99",
    },
    "127.0.0.1:54321",
  );

  assert.deepEqual(sanitized, {
    host: "127.0.0.1:54321",
    "content-type": "application/json",
    accept: "text/event-stream",
    range: "bytes=0-99",
  });
});

test("createPrerenderProxyHandler enforces 403 allowlist, forwards allowed requests, and strips forbidden headers", async () => {
  const received = [];
  const upstream = http.createServer((req, res) => {
    received.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  const upstreamPort = await listenOnLoopback(upstream);

  const handler = createPrerenderProxyHandler(() => ({
    ready: true,
    url: `http://127.0.0.1:${upstreamPort}`,
  }));
  const proxy = http.createServer(handler);
  const proxyPort = await listenOnLoopback(proxy);

  try {
    // Disallowed paths return 403 JSON without touching upstream
    for (const blockedPath of [
      "/out/docservice/secret.jsonl",
      "/out/collaboration/state.json",
      "/api/frames/render-node",
      "/api/frames/%2e%2e/out/docservice/x",
      "/src/main.tsx",
    ]) {
      const r = await fetch(`http://127.0.0.1:${proxyPort}${blockedPath}`);
      assert.equal(r.status, 403, blockedPath);
      assert.match(r.headers.get("content-type") || "", /^application\/json/i);
      assert.equal(r.headers.get("cache-control"), "no-store");
      assert.deepEqual(await r.json(), { ok: false, error: "Forbidden prerender proxy path" });
    }
    assert.equal(received.length, 0, "Blocked requests must never reach upstream");

    // Allowed path forwards cleanly with sanitized headers
    const okRes = await fetch(`http://127.0.0.1:${proxyPort}/api/frames/Status?id=AbC`, {
      headers: {
        Origin: "http://127.0.0.1:5190",
        Referer: "http://127.0.0.1:5190/?embed=1",
        "x-pc-internal-token": "spoofed",
        "x-pc-stage-client": "127.0.0.1",
        "x-test-pass": "kept",
      },
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { ok: true, path: "/api/frames/Status?id=AbC" });
    assert.equal(received.length, 1);
    assert.equal(received[0].headers.host, `127.0.0.1:${upstreamPort}`);
    assert.equal(received[0].headers.origin, undefined);
    assert.equal(received[0].headers.referer, undefined);
    assert.equal(received[0].headers["x-pc-internal-token"], undefined);
    assert.equal(received[0].headers["x-pc-stage-client"], undefined);
    assert.equal(received[0].headers["x-test-pass"], "kept");
  } finally {
    await closeServer(proxy);
    await closeServer(upstream);
  }
});

test("createPrerenderProxyHandler survives mid-stream upstream connection reset and client disconnect without crashing", async () => {
  let upstreamMode = "reset-mid-stream";
  let upstreamClosed = false;
  let upstreamResolveClosed;
  const upstreamClosedPromise = new Promise((resolve) => { upstreamResolveClosed = resolve; });

  const upstream = http.createServer((req, res) => {
    if (upstreamMode === "reset-mid-stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: first-chunk\n\n");
      setTimeout(() => {
        // Abruptly reset socket mid-stream (simulating prerender crash)
        req.socket.destroy(new Error("ECONNRESET"));
      }, 20);
      return;
    }
    if (upstreamMode === "hang-for-client-abort") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: open\n\n");
      res.on("close", () => {
        upstreamClosed = true;
        upstreamResolveClosed();
      });
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamPort = await listenOnLoopback(upstream);

  const handler = createPrerenderProxyHandler(() => ({
    ready: true,
    url: `http://127.0.0.1:${upstreamPort}`,
  }));
  const proxy = http.createServer(handler);
  const proxyPort = await listenOnLoopback(proxy);

  try {
    // 1. Mid-stream upstream socket reset must not crash the proxy process
    await assert.rejects(async () => {
      const r = await fetch(`http://127.0.0.1:${proxyPort}/api/frames/stream`);
      await r.text();
    });

    // 2. Client disconnect mid-stream destroys upstream request/response
    upstreamMode = "hang-for-client-abort";
    const ac = new AbortController();
    await new Promise((resolve) => {
      const req = http.get(`http://127.0.0.1:${proxyPort}/api/frames/stream`, { signal: ac.signal }, (res) => {
        res.once("data", () => {
          ac.abort();
          resolve();
        });
        res.on("error", () => {});
      });
      req.on("error", () => {});
    });
    await Promise.race([
      upstreamClosedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Upstream stream was not closed after client disconnect")), 2000)),
    ]);
    assert.equal(upstreamClosed, true);

    // 3. Proxy server remains healthy and serves subsequent requests
    upstreamMode = "ok";
    const healthy = await fetch(`http://127.0.0.1:${proxyPort}/api/prerender/health`);
    assert.equal(healthy.status, 200);
    assert.deepEqual(await healthy.json(), { ok: true });

    // 4. Synthetic req error event is handled without throwing
    const fakeReq = Object.assign(new EventEmitter(), {
      url: "/api/frames/status",
      method: "GET",
      headers: {},
      pipe(dest) { return dest; },
    });
    const fakeRes = Object.assign(new EventEmitter(), {
      headersSent: false,
      destroyed: false,
      writableEnded: false,
      setHeader() {},
      end() { this.writableEnded = true; },
      destroy() { this.destroyed = true; },
    });
    assert.doesNotThrow(() => {
      handler(fakeReq, fakeRes);
      fakeReq.emit("error", new Error("client upload aborted"));
      fakeRes.emit("error", new Error("response socket error"));
    });
  } finally {
    await closeServer(proxy);
    await closeServer(upstream);
  }
});

test("vite.prerender.config.ts fsDeny blocks out/docservice and out/collaboration", () => {
  const src = fs.readFileSync(path.join(ROOT, "vite.prerender.config.ts"), "utf8");
  const match = src.match(/const\s+fsDeny\s*=\s*\[([^\]]+)\]/);
  assert.ok(match, "fsDeny declaration not found in vite.prerender.config.ts");
  assert.ok(match[1].includes("**/out/docservice/**"), "fsDeny must include **/out/docservice/**");
  assert.ok(match[1].includes("**/out/collaboration/**"), "fsDeny must include **/out/collaboration/**");
});

test("createFrameAncestorsMiddleware sets CSP on HTML responses only and skips stage port requests", () => {
  const csp = "frame-ancestors 'self' https://host.example";
  const mw = createFrameAncestorsMiddleware(csp);

  const runCase = ({ reqHeaders = {}, resHeaders = {}, writeHeadHeaders = null }) => {
    const store = new Map(Object.entries(resHeaders).map(([k, v]) => [k.toLowerCase(), v]));
    const res = {
      headersSent: false,
      getHeader(k) { return store.get(String(k).toLowerCase()); },
      setHeader(k, v) { store.set(String(k).toLowerCase(), v); },
      writeHead(_code, headers) {
        if (headers && !Array.isArray(headers)) {
          for (const [k, v] of Object.entries(headers)) store.set(k.toLowerCase(), v);
        }
        this.headersSent = true;
      },
      end() { this.headersSent = true; },
    };
    mw({ headers: reqHeaders }, res, () => {
      if (writeHeadHeaders) res.writeHead(200, writeHeadHeaders);
      res.end("ok");
    });
    return store.get("content-security-policy");
  };

  assert.equal(runCase({ resHeaders: { "Content-Type": "text/html; charset=utf-8" } }), csp);
  assert.equal(runCase({ writeHeadHeaders: { "Content-Type": "text/html" } }), csp);
  assert.equal(runCase({ resHeaders: { "Content-Type": "application/json" } }), undefined);
  assert.equal(
    runCase({
      resHeaders: {
        "Content-Type": "text/html",
        "Content-Security-Policy": "frame-ancestors 'none'",
      },
    }),
    "frame-ancestors 'none'",
  );
  // Stage port requests must be skipped so editor -> stage iframes keep working
  assert.equal(
    runCase({
      reqHeaders: { [STAGE_CLIENT_HEADER]: "127.0.0.1" },
      resHeaders: { "Content-Type": "text/html" },
    }),
    undefined,
  );
});
