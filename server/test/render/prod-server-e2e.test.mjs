/**
 * End-to-end verification of the standalone production HTTP/WebSocket server (`server/prod-server.mjs`)
 * running against prebuilt `dist/` + `dist/server/ssr-host-bundle.mjs` with ZERO Vite Dev Server:
 *
 *   1. Static `dist/` serving, stage port proxies (+1/+2 with `Origin-Agent-Cluster: ?1`),
 *      stage allowlist (`/`, `/assets/*`, `/api/cards/user-sources`, `WS /__pc_ws`), and `fsDeny`
 *      rejection of `/package.json`, `/.env`, `/server/ssr-host-bundle.mjs`.
 *   2. `POST /api/cards/create` + live WebSocket `pc:card-sync` broadcast + `GET /api/cards/user-sources`
 *      + standalone Node SSR host card discovery (`list_cards`) + headless Chrome stage rendering
 *      with in-page compiled Tailwind arbitrary utility CSS (`bg-[#12ab34]`).
 *   3. `POST /api/cards/edit` + live WebSocket `pc:card-sync` + live page re-render with updated
 *      text & Tailwind color (`bg-[#5678cd]`).
 *   4. `POST /api/cards/install` (`.proc` bundled card installation + `_scopes.json` + user-sources).
 *   5. `POST /api/cards/audio` end-to-end through standalone prerender child process loading prebuilt
 *      `/assets/cardAudioHost.js` in headless Chrome, synthesizing a valid RIFF/WAVE clip.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { freePortRange } from "../_helpers/free-ports.mjs";
import { PNG } from "pngjs";
import { loadSsrHost } from "../../agent/ssr-host.mjs";
import { collectUserCardSources } from "../../routes/cards.ts";
import { killTreePosix } from "../../lib/process-tree.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..", "..");
const PROD_SERVER = path.join(ROOT, "server", "prod-server.mjs");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pc-prod-e2e-"));
const OVERRIDES_DIR = path.join(TMP, "card-overrides");
const DATA_DIR = path.join(TMP, "data");
const EXPORT_DIR = path.join(TMP, "out");
fs.mkdirSync(OVERRIDES_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(EXPORT_DIR, { recursive: true });

let child = null;
after(async () => {
  if (child && child.pid) {
    try {
      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 500));
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore" });
      } else {
        killTreePosix(child.pid, "SIGKILL");
      }
    } catch { /* ignore */ }
    child = null;
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

function ensurePrebuiltDist() {
  const required = [
    path.join(ROOT, "dist", "index.html"),
    path.join(ROOT, "dist", "assets", "cardAudioHost.js"),
    path.join(ROOT, "dist", "server", "ssr-host-bundle.mjs"),
  ];
  if (required.every((p) => fs.existsSync(p))) return;
  const viteBin = path.join(ROOT, "node_modules", "vite", "bin", "vite.js");
  for (const args of [[viteBin, "build"], [viteBin, "build", "--config", "vite.ssr.config.ts"]]) {
    const r = spawnSync(process.execPath, args, { cwd: ROOT, stdio: "inherit", timeout: 240_000 });
    assert.equal(r.status, 0, `Build failed for ${args.join(" ")}`);
  }
  for (const p of required) {
    assert.equal(fs.existsSync(p), true, `Missing build artifact: ${p}`);
  }
}

function rawUpgradeStatus(port, reqPath) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write([
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "",
        "",
      ].join("\r\n"));
    });
    let text = "";
    const done = () => {
      socket.destroy();
      resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1] ?? 0));
    };
    socket.on("data", (c) => {
      text += c.toString("latin1");
      if (text.includes("\r\n\r\n")) done();
    });
    socket.on("close", done);
    socket.on("error", done);
    setTimeout(done, 5000).unref();
  });
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await predicate();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`);
}

const CARD_ID = "e2e-prod-card";
const CARD_SOURCE = `import React from "react";
import "../../kernel/remotionStyle";
import type { CardDef } from "../../kernel/types";

export interface E2eProdParams {
  label: string;
}

export const e2eProdCard: CardDef<E2eProdParams> = {
  id: "${CARD_ID}",
  name: "E2E Prod Card",
  category: "badge",
  frameMode: "direct",
  description: "Standalone prod-server E2E test card",
  useWhen: "Verifying runtime TSX compilation and audio synthesis",
  defaults: { label: "Hello Prod" },
  controls: [{ key: "label", label: "Label", type: "text" }],
  audio(_inputs, { sampleRate, count, start = 0 }) {
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = 0.25 * Math.sin((2 * Math.PI * 440 * (start + i)) / sampleRate);
    }
    return out;
  },
  Component: ({ params }) => (
    <div data-e2e-badge="1" className="w-full h-full flex items-center justify-center bg-[#12ab34] text-white text-4xl font-bold">
      {params.label}
    </div>
  ),
};
`;

const INSTALLED_ID = "e2e-installed-card";
const INSTALLED_SOURCE = `import React from "react";
import "../../kernel/remotionStyle";
import type { CardDef } from "../../kernel/types";

export const e2eInstalledCard: CardDef<{ text: string }> = {
  id: "${INSTALLED_ID}",
  name: "E2E Installed Card",
  category: "badge",
  frameMode: "direct",
  description: "Installed from bundled .proc payload",
  useWhen: "Verifying /api/cards/install on prod-server",
  defaults: { text: "Installed OK" },
  controls: [{ key: "text", label: "Text", type: "text" }],
  Component: ({ params }) => <div className="p-4 text-white">{params.text}</div>,
};
`;

test("standalone prod-server E2E: dist/, stage gate, fsDeny, create/edit/install card, WS live reload, SSR host, DOM Tailwind render, and /api/cards/audio", { timeout: 240_000 }, async () => {
  ensurePrebuiltDist();

  const basePort = await freePortRange(3);
  const stagePort1 = basePort + 1;
  const stagePort2 = basePort + 2;
  const origin = `http://127.0.0.1:${basePort}`;

  const logs = [];
  child = spawn(process.execPath, [PROD_SERVER, "--port", String(basePort), "--strictPort", "--host", "127.0.0.1"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PROMPTCUT_NO_PORT_FILE: "1",
      PROMPTCUT_CARD_OVERRIDES: OVERRIDES_DIR,
      PROMPTCUT_DATA_DIR: DATA_DIR,
      PROMPTCUT_EXPORT_DIR: EXPORT_DIR,
      PROMPTCUT_PRERENDER_MODE: "agent",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => logs.push(d.toString()));
  child.stderr.on("data", (d) => logs.push(d.toString()));

  // Wait for editor server + standalone prerender child process to become ready
  await waitFor(async () => {
    const r = await fetch(`${origin}/api/prerender/info`);
    if (!r.ok) return null;
    const j = await r.json();
    return j.ready ? j : null;
  }, 45_000, `prod-server prerender ready (logs: ${logs.join("").slice(-400)})`);

  // ── 1. Static dist/ + Stage Gate + fsDeny ──────────────────────────
  const indexRes = await fetch(`${origin}/`);
  assert.equal(indexRes.status, 200);
  const indexHtml = await indexRes.text();
  assert.ok(indexHtml.includes(`window.__PC_STAGE_PORTS__=[${stagePort1},${stagePort2}]`), "index.html injects stage ports");
  assert.match(indexHtml, /\/assets\/(?:main|index)-[^"]+\.js/, "index.html references prebuilt /assets/ bundle");

  // Stage ports (+1, +2) allow read-only dist/assets/user-sources and WS /__pc_ws with OAC header, reject writes & repo files
  for (const sp of [stagePort1, stagePort2]) {
    const sOrigin = `http://127.0.0.1:${sp}`;
    const rRoot = await fetch(`${sOrigin}/`);
    assert.equal(rRoot.status, 200);
    assert.equal(rRoot.headers.get("origin-agent-cluster"), "?1");

    const rAsset = await fetch(`${sOrigin}/assets/cardAudioHost.js`);
    assert.equal(rAsset.status, 200);
    assert.equal(rAsset.headers.get("origin-agent-cluster"), "?1");

    const rSources = await fetch(`${sOrigin}/api/cards/user-sources`);
    assert.equal(rSources.status, 200);
    assert.equal(rSources.headers.get("origin-agent-cluster"), "?1");

    const wsStatus = await rawUpgradeStatus(sp, "/__pc_ws");
    assert.equal(wsStatus, 101, `stage port ${sp} should allow WS /__pc_ws upgrade`);

    const rCreate = await fetch(`${sOrigin}/api/cards/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: sOrigin },
      body: JSON.stringify({ id: "blocked", source: "x" }),
    });
    assert.equal(rCreate.status, 403, `stage port ${sp} must reject POST /api/cards/create`);

    const rPkg = await fetch(`${sOrigin}/package.json`);
    assert.equal(rPkg.status, 403, `stage port ${sp} must reject /package.json`);
  }

  // Direct editor port rejects non-dist repo files & dot-files & dist/server/*
  for (const forbidden of ["/package.json", "/.env", "/.git/HEAD", "/server/ssr-host-bundle.mjs"]) {
    const r = await fetch(`${origin}${forbidden}`);
    assert.ok(r.status === 403 || r.status === 404, `direct editor must reject ${forbidden}, got ${r.status}`);
  }

  // ── 2. WebSocket /__pc_ws + POST /api/cards/create + SSR host + DOM render ─
  const wsMessages = [];
  const ws = new WebSocket(`ws://127.0.0.1:${basePort}/__pc_ws`);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (e) => reject(e), { once: true });
    setTimeout(() => reject(new Error("WS open timeout")), 5000).unref();
  });
  ws.addEventListener("message", (ev) => {
    try { wsMessages.push(JSON.parse(String(ev.data))); } catch { /* ignore */ }
  });

  const createRes = await fetch(`${origin}/api/cards/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ id: CARD_ID, source: CARD_SOURCE, overwrite: true }),
  });
  const createJson = await createRes.json();
  assert.equal(createRes.status, 200, JSON.stringify(createJson));
  assert.equal(createJson.ok, true);

  // Assert WebSocket received pc:card-sync changed notification
  const createdEvent = await waitFor(
    () => wsMessages.find((m) => m?.type === "custom" && m?.event === "pc:card-sync" && m?.data?.type === "changed"),
    5000,
    "WS pc:card-sync changed event after create_card",
  );
  assert.ok(createdEvent.data.file.includes(CARD_ID));

  // Assert GET /api/cards/user-sources includes the new card with SHA-256 hash
  const sources1 = await (await fetch(`${origin}/api/cards/user-sources`)).json();
  assert.equal(sources1.ok, true);
  const entryKey = `src/cards/user/${CARD_ID}.tsx`;
  assert.ok(sources1.entries.includes(entryKey), "user-sources entries includes newly created card");
  assert.match(sources1.files[entryKey].hash, /^[0-9a-f]{64}$/);
  assert.ok(sources1.files[entryKey].body.includes("bg-[#12ab34]"));

  // Assert standalone SSR host bundle refreshes and lists the newly created user card
  const prevOverrides = process.env.PROMPTCUT_CARD_OVERRIDES;
  process.env.PROMPTCUT_CARD_OVERRIDES = OVERRIDES_DIR;
  try {
    const ssrBundle = await import(pathToFileURL(path.join(ROOT, "dist", "server", "ssr-host-bundle.mjs")).href);
    ssrBundle.refreshNodeUserCards(collectUserCardSources(ROOT));
    const host = await loadSsrHost(async (id) => ssrBundle.ssrModules[id]);
    assert.ok(host.cardIds().includes(CARD_ID), "standalone SSR host lists newly created user card");
    const listed = await host.callRoute("list_cards", {});
    const listArr = Array.isArray(listed) ? listed : (listed?.cards ?? listed?.items ?? []);
    assert.ok(listArr.some((c) => c.id === CARD_ID), `MCP list_cards route includes newly created user card: ${JSON.stringify(listed).slice(0, 200)}`);
  } finally {
    if (prevOverrides === undefined) delete process.env.PROMPTCUT_CARD_OVERRIDES;
    else process.env.PROMPTCUT_CARD_OVERRIDES = prevOverrides;
  }

  // Render on standalone prerender server via /api/cards/dom AND verify compiled Tailwind bg-[#12ab34]
  const sampleProject = {
    version: 1,
    id: "p-prod-e2e",
    name: "Prod E2E",
    width: 1280,
    height: 720,
    fps: 30,
    duration: 4,
    themeId: "editorial-dark",
    media: [],
    tracks: [
      {
        id: "t1",
        name: "Track 1",
        clips: [
          { id: "c1", cardId: CARD_ID, start: 0, end: 2, params: { label: "Hello Prod" } },
        ],
      },
    ],
  };

  const dom1Res = await fetch(`${origin}/api/cards/dom`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ project: sampleProject, clipId: "c1", t: 0.5, depth: 5 }),
  });
  const dom1 = await dom1Res.json();
  assert.equal(dom1Res.status, 200, JSON.stringify(dom1));
  assert.equal(dom1.ok, true, JSON.stringify(dom1));
  assert.match(dom1.text, /Hello Prod/, "runtime-compiled user card rendered text on standalone prerender stage");

  // Also verify compiled Tailwind arbitrary color bg-[#12ab34] (rgb(18, 171, 52)) in actual rendered pixels
  const snap1Res = await fetch(`${origin}/api/vision/snapshot`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ project: sampleProject, t: 0.5, quality: "preview" }),
  });
  const snap1 = await snap1Res.json();
  assert.equal(snap1Res.status, 200, JSON.stringify(snap1));
  assert.equal(snap1.ok, true, JSON.stringify(snap1));
  const png1 = PNG.sync.read(Buffer.from(snap1.__image.base64, "base64"));
  const idx1 = (10 * png1.width + 10) * 4;
  assert.ok(
    Math.abs(png1.data[idx1] - 18) <= 6 && Math.abs(png1.data[idx1 + 1] - 171) <= 6 && Math.abs(png1.data[idx1 + 2] - 52) <= 6,
    `Expected compiled Tailwind bg-[#12ab34] (~18,171,52), got (${png1.data[idx1]}, ${png1.data[idx1 + 1]}, ${png1.data[idx1 + 2]})`,
  );

  // ── 3. POST /api/cards/edit + WS broadcast + updated render ────────
  wsMessages.length = 0;
  const editRes = await fetch(`${origin}/api/cards/edit`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({
      id: CARD_ID,
      find: `<div data-e2e-badge="1" className="w-full h-full flex items-center justify-center bg-[#12ab34] text-white text-4xl font-bold">\n      {params.label}\n    </div>`,
      replace: `<div data-e2e-badge="1" className="w-full h-full flex items-center justify-center bg-[#5678cd] text-white text-4xl font-bold">\n      {params.label} :: EDITED\n    </div>`,
    }),
  });
  const editJson = await editRes.json();
  assert.equal(editRes.status, 200, JSON.stringify(editJson));
  assert.equal(editJson.ok, true);

  await waitFor(
    () => wsMessages.find((m) => m?.type === "custom" && m?.event === "pc:card-sync" && m?.data?.type === "changed"),
    5000,
    "WS pc:card-sync changed event after edit_card",
  );

  const sources2 = await (await fetch(`${origin}/api/cards/user-sources`)).json();
  assert.notEqual(sources2.files[entryKey].hash, sources1.files[entryKey].hash);
  assert.ok(sources2.files[entryKey].body.includes("bg-[#5678cd]"));

  const dom2Res = await fetch(`${origin}/api/cards/dom`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({
      project: { ...sampleProject, tracks: [{ id: "t1", name: "Track 1", clips: [{ id: "c1", cardId: CARD_ID, start: 0, end: 2, params: { label: "Updated" } }] }] },
      clipId: "c1",
      t: 0.5,
      depth: 5,
    }),
  });
  const dom2 = await dom2Res.json();
  assert.equal(dom2Res.status, 200, JSON.stringify(dom2));
  assert.equal(dom2.ok, true, JSON.stringify(dom2));
  assert.match(dom2.text, /Updated :: EDITED/, "edited user card text re-rendered on standalone stage");

  const snap2Res = await fetch(`${origin}/api/vision/snapshot`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({
      project: { ...sampleProject, tracks: [{ id: "t1", name: "Track 1", clips: [{ id: "c1", cardId: CARD_ID, start: 0, end: 2, params: { label: "Updated" } }] }] },
      t: 0.5,
      quality: "preview",
    }),
  });
  const snap2 = await snap2Res.json();
  assert.equal(snap2Res.status, 200, JSON.stringify(snap2));
  assert.equal(snap2.ok, true, JSON.stringify(snap2));
  const png2 = PNG.sync.read(Buffer.from(snap2.__image.base64, "base64"));
  const idx2 = (10 * png2.width + 10) * 4;
  assert.ok(
    Math.abs(png2.data[idx2] - 86) <= 6 && Math.abs(png2.data[idx2 + 1] - 120) <= 6 && Math.abs(png2.data[idx2 + 2] - 205) <= 6,
    `Expected edited Tailwind bg-[#5678cd] (~86,120,205), got (${png2.data[idx2]}, ${png2.data[idx2 + 1]}, ${png2.data[idx2 + 2]})`,
  );

  // ── 4. POST /api/cards/install ─────────────────────────────────────
  const installRes = await fetch(`${origin}/api/cards/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({
      projectId: "p-prod-e2e",
      cards: [{ id: INSTALLED_ID, source: INSTALLED_SOURCE }],
    }),
  });
  const installJson = await installRes.json();
  assert.equal(installRes.status, 200, JSON.stringify(installJson));
  assert.equal(installJson.ok, true);
  assert.equal(installJson.results[0].status, "written");

  const scopesJson = await (await fetch(`${origin}/api/cards/scopes`)).json();
  assert.equal(scopesJson.scopes?.[INSTALLED_ID]?.projectId, "p-prod-e2e");

  const sources3 = await (await fetch(`${origin}/api/cards/user-sources`)).json();
  assert.ok(sources3.entries.includes(`src/cards/user/${INSTALLED_ID}.tsx`));

  // ── 5. POST /api/cards/audio via prebuilt /assets/cardAudioHost.js ─
  const audioRes = await fetch(`${origin}/api/cards/audio`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ project: sampleProject, clipId: "c1", force: true }),
  });
  const audioJson = await audioRes.json();
  assert.equal(audioRes.status, 200, JSON.stringify(audioJson));
  assert.equal(audioJson.ok, true, JSON.stringify(audioJson));
  assert.ok(audioJson.bytes > 44, `expected WAV bytes > 44, got ${audioJson.bytes}`);
  const wavBuf = Buffer.from(audioJson.wav, "base64");
  assert.equal(wavBuf.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wavBuf.subarray(8, 12).toString("ascii"), "WAVE");

  ws.close();
});
