/**
 * End-to-end MCP video export (`export_video` / `get_export_status`) and bounded CDP
 * screenshot / browser-close timeout tests (PromptCut_Community #61).
 *
 * Covers:
 *   1. Real MCP entry point (`server/mcp-server.mjs` over stdio JSON-RPC `tools/list` +
 *      `tools/call`) wired to a live PromptCut Vite server + bound `docservice` replica:
 *      - Multi-cut project (`cut-1` active blue card, `cut-2` parked red title overlay card +
 *        two mixed sine-wave WAV audio tracks at 440 Hz and 880 Hz, 320x180 @ 10 fps, 1.0s = 10 frames).
 *      - `export_video({ projectId, cutId: 'cut-2' })` returns promptly while rendering continues
 *        asynchronously, settles parked-cut duration from placeholder `30` to `1.0`, and captures
 *        submission `rev`.
 *      - Immediate MCP mutation after submit advances live `rev` without disturbing `activeCutId`
 *        (`cut-1`) or the exported snapshot's `rev`.
 *      - `get_export_status({ jobId })` polls until `status === "done"`, returning verified
 *        deliverable metadata and disk path (`preview.mp4`).
 *      - `ffprobe` verifies playable MP4 (`h264`, 320x180, 10 fps, exact `nb_frames === 10`,
 *        `aac` audio stream); decoded PCM confirms both 440 Hz and 880 Hz tones are mixed;
 *        decoded video frame confirms `cut-2` red title overlay was rendered, not `cut-1`.
 *   2. Actionable validation errors: mismatched `projectId`, non-existent `cutId`, unknown `jobId`,
 *      malformed `frames` / `jobId`.
 *   3. Bounded CDP screenshot timeout (`captureFrame`) and wedged-browser close guard
 *      (`closeBrowserBounded`) unit tests with no leaked timers or infinite hangs.
 *
 * Run: node --test server/test/mcp/mcp-video-export.test.mjs
 */
import '../../../src/testing/registerTs.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer as createVite } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { PNG } from 'pngjs';
import { captureFrame } from '../../bakery/capture-frame.mjs';
import { closeBrowserBounded } from '../../bakery/chrome.mjs';
import { findFfmpeg, ffprobeOf } from '../../bakery/ffmpeg.mjs';
import { rawEolPlugin } from '../../lib/raw-eol.mjs';
import { wsClient } from '../_helpers/fake-ws-kit.mjs';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..');
const MCP_SERVER = fileURLToPath(new URL('../../mcp-server.mjs', import.meta.url));

/** Generates a valid 16-bit PCM mono WAV buffer containing a pure sine wave. */
function makeSineWav(freqHz, durationSec, sampleRate = 48000, amplitude = 0.35) {
  const frames = Math.round(durationSec * sampleRate);
  const dataBytes = frames * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i++) {
    const sample = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude;
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(sample * 32767))), 44 + i * 2);
  }
  return buf;
}

/** Normalized DFT magnitude at a single target frequency (Goertzel-equivalent inner product). */
function toneMagnitude(samples, sampleRate, freqHz) {
  const n = samples.length;
  if (!n) return 0;
  let re = 0;
  let im = 0;
  const step = (2 * Math.PI * freqHz) / sampleRate;
  for (let i = 0; i < n; i++) {
    const angle = step * i;
    re += samples[i] * Math.cos(angle);
    im -= samples[i] * Math.sin(angle);
  }
  return (2 * Math.hypot(re, im)) / n;
}

function framePng(seed = 1) {
  const png = new PNG({ width: 16, height: 8 });
  for (let i = 0; i < png.data.length; i++) png.data[i] = (i * 31 + seed) & 0xff;
  return PNG.sync.write(png);
}

/** Spawns `server/mcp-server.mjs` over stdio and exposes simple JSON-RPC helpers. */
function startMcpClient(port, envExtra = {}) {
  const child = spawn(process.execPath, [MCP_SERVER], {
    env: {
      ...process.env,
      PROMPTCUT_PORT: String(port),
      PROMPTCUT_CALLER: 'cli',
      PROMPTCUT_AGENT: 'mcp-export-test',
      ...envExtra,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let nextId = 1;
  let buf = '';
  const pending = new Map();
  let stderrText = '';

  child.stderr.on('data', (chunk) => {
    stderrText = (stderrText + chunk.toString()).slice(-4000);
  });
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });

  const request = (method, params = {}, timeoutMs = 30_000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP ${method} timed out after ${timeoutMs}ms (stderr: ${stderrText})`));
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  const callTool = async (name, args = {}, timeoutMs = 30_000) => {
    const msg = await request('tools/call', { name, arguments: args }, timeoutMs);
    assert.ok(msg.result, `Expected MCP result for ${name}, got: ${JSON.stringify(msg)}`);
    const text = msg.result.content?.[0]?.text ?? '';
    if (msg.result.isError) return { isError: true, text, raw: msg.result };
    return { isError: false, text, data: JSON.parse(text), raw: msg.result };
  };

  const close = () => {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    try { child.kill(); } catch {}
  };

  return { request, callTool, close };
}

/* ======================================================================== *
 * 1. CDP screenshot timeout & wedged-browser close guard unit tests
 * ======================================================================== */

test('captureFrame rejects promptly when CDP beginFrame({ screenshot }) hangs forever', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const never = () => new Promise(() => {});
  const bakery = { beginFrame: never };
  const started = Date.now();
  await assert.rejects(
    () => captureFrame(bakery, { format: 'png' }, undefined, { screenshotTimeoutMs: 80 }),
    (err) => err?.code === 'SCREENSHOT_TIMEOUT'
      && err?.browserLost === true
      && /timed out after 80ms/i.test(err.message),
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `Expected prompt timeout rejection (<1500ms), took ${elapsed}ms`);
});

test('captureFrame retries once when page evaluation still responds after a screenshot timeout, then succeeds or fails boundedly', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const valid = framePng(7);
  let calls = 0;
  const recoveringBakery = {
    page: {
      evaluate: async () => 1,
    },
    beginFrame: () => {
      calls += 1;
      if (calls === 1) return new Promise(() => {}); // 1st screenshot hangs like #61
      return Promise.resolve({ screenshotData: valid.toString('base64') });
    },
  };
  const got = await captureFrame(recoveringBakery, { format: 'png' }, undefined, { prime: false, screenshotTimeoutMs: 60 });
  assert.deepEqual(got, valid);
  assert.equal(calls, 2);

  // If page evaluation passes waitFrameReady then hangs during responsiveness probe (wedged CDP socket),
  // fail on the very first screenshot timeout with browserLost without wasting retries.
  let wedgedCalls = 0;
  let evalCalls = 0;
  const wedgedBakery = {
    page: {
      evaluate: () => {
        evalCalls += 1;
        return evalCalls === 1 ? Promise.resolve() : new Promise(() => {});
      },
    },
    beginFrame: () => {
      wedgedCalls += 1;
      return new Promise(() => {});
    },
  };
  const started = Date.now();
  await assert.rejects(
    () => captureFrame(wedgedBakery, { format: 'png' }, undefined, { prime: false, screenshotTimeoutMs: 60 }),
    (err) => err?.code === 'SCREENSHOT_TIMEOUT' && err?.browserLost === true && /stopped responding/i.test(err.message),
  );
  assert.equal(wedgedCalls, 1, 'Should not waste extra screenshot retries when CDP transport is unresponsive');
  assert.ok(Date.now() - started < 1500);

  // If page evaluation already hangs during waitFrameReady, its compositor tick also respects screenshotTimeoutMs.
  const readyHangStarted = Date.now();
  await assert.rejects(
    () => captureFrame({
      page: { evaluate: () => new Promise(() => {}) },
      beginFrame: () => new Promise(() => {}),
    }, { format: 'png' }, undefined, { prime: false, screenshotTimeoutMs: 60 }),
    (err) => err?.code === 'SCREENSHOT_TIMEOUT' && err?.browserLost === true,
  );
  assert.ok(Date.now() - readyHangStarted < 1500);
});

test('closeBrowserBounded force-kills browser.process() promptly when browser.close() hangs', async () => {
  const signals = [];
  const fakeBrowser = {
    close: () => new Promise(() => {}), // hangs over wedged CDP socket
    process: () => ({
      pid: 999999,
      exitCode: null,
      signalCode: null,
      kill(sig) { signals.push(sig); },
    }),
  };
  const started = Date.now();
  await closeBrowserBounded(fakeBrowser, { timeoutMs: 80, platform: 'linux' });
  const elapsed = Date.now() - started;
  assert.deepEqual(signals, ['SIGKILL'], 'Expected SIGKILL fallback on wedged browser.close()');
  assert.ok(elapsed < 1000, `Expected bounded close (<1000ms), took ${elapsed}ms`);
});

/* ======================================================================== *
 * 2. End-to-end MCP stdio export_video + get_export_status verification
 * ======================================================================== */

test('MCP export_video and get_export_status render parked cut with title overlay, mixed audio, exact frame count, and preserved revision', { timeout: 180_000 }, async (t) => {
  const ffmpegCmd = await findFfmpeg();
  const ffprobeCmd = ffprobeOf(ffmpegCmd);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-mcp-export-'));
  const savedEnv = {
    PROMPTCUT_EXPORT_DIR: process.env.PROMPTCUT_EXPORT_DIR,
    PROMPTCUT_MEDIA_DIR: process.env.PROMPTCUT_MEDIA_DIR,
    PROMPTCUT_DATA_DIR: process.env.PROMPTCUT_DATA_DIR,
    PROMPTCUT_PROJECTS_DIR: process.env.PROMPTCUT_PROJECTS_DIR,
    PROMPTCUT_NO_PORT_FILE: process.env.PROMPTCUT_NO_PORT_FILE,
    PROMPTCUT_NO_STAGE_PORTS: process.env.PROMPTCUT_NO_STAGE_PORTS,
    PROMPTCUT_EXPORT_WORKERS: process.env.PROMPTCUT_EXPORT_WORKERS,
  };
  process.env.PROMPTCUT_EXPORT_DIR = path.join(tmpDir, 'exports');
  process.env.PROMPTCUT_MEDIA_DIR = path.join(tmpDir, 'media');
  process.env.PROMPTCUT_DATA_DIR = path.join(tmpDir, 'data');
  process.env.PROMPTCUT_PROJECTS_DIR = path.join(tmpDir, 'projects');
  process.env.PROMPTCUT_NO_PORT_FILE = '1';
  process.env.PROMPTCUT_NO_STAGE_PORTS = '1';
  process.env.PROMPTCUT_EXPORT_WORKERS = '1';

  let vite = null;
  let mcp = null;
  let ws = null;
  t.after(async () => {
    mcp?.close();
    ws?.close();
    if (vite) await vite.close().catch(() => {});
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  // Dynamic imports run after registerTs.mjs has installed its extensionless-.ts resolver hook.
  const [
    { apiGuardPlugin },
    { exportPlugin },
    { mirrorPlugin },
    { mediaPlugin },
    { default: vitePluginAi },
    { default: vitePluginCards },
    { docservicePlugin },
    { projectsPlugin },
  ] = await Promise.all([
    import('../../vite-plugins/vite-plugin-api-guard.ts'),
    import('../../vite-plugins/vite-plugin-export.ts'),
    import('../../vite-plugins/vite-plugin-mirror.ts'),
    import('../../vite-plugins/vite-plugin-media.ts'),
    import('../../vite-plugins/vite-plugin-ai.ts'),
    import('../../vite-plugins/vite-plugin-cards.ts'),
    import('../../vite-plugins/vite-plugin-docservice.ts'),
    import('../../vite-plugins/vite-plugin-projects.ts'),
  ]);

  // Start a live single-process PromptCut Vite server on an ephemeral loopback port.
  vite = await createVite({
    configFile: false,
    root: ROOT,
    logLevel: 'silent',
    define: { __PC_EMBED_ORIGINS__: JSON.stringify([]) },
    plugins: [
      apiGuardPlugin(),
      react({ exclude: [/\/node_modules\//, /\/src\/cards\//, /\/src\/parts\//] }),
      tailwindcss(),
      exportPlugin(),
      mirrorPlugin(),
      mediaPlugin(),
      vitePluginAi(),
      vitePluginCards(),
      rawEolPlugin(),
      projectsPlugin(),
      docservicePlugin(),
    ],
    server: {
      host: '127.0.0.1',
      port: 0,
      hmr: false,
      watch: null,
    },
  });
  await vite.listen();
  const port = vite.httpServer.address().port;
  const origin = `http://127.0.0.1:${port}`;

  // Upload two distinct sine-wave WAV audio assets (440 Hz and 880 Hz) into the isolated media store.
  const uploadWav = async (filename, freqHz) => {
    const wav = makeSineWav(freqHz, 1.0, 48000, 0.35);
    const res = await fetch(`${origin}/api/media/upload/${encodeURIComponent(filename)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: wav,
    });
    assert.equal(res.status, 200, `Failed to upload ${filename}: ${res.status}`);
    return await res.json();
  };
  const tone440 = await uploadWav('tone-440.wav', 440);
  const tone880 = await uploadWav('tone-880.wav', 880);

  // Build a multi-cut project:
  //   - cut-1 (ACTIVE): bright BLUE punch-pill card ("CUT ONE")
  //   - cut-2 (PARKED, placeholder duration 30): bright RED punch-pill title overlay ("CUT TWO")
  //     plus both 440 Hz and 880 Hz audio clips on separate tracks, 320x180 @ 10 fps for 1.0s (10 frames).
  const projectId = 'proj-mcp-export-61';
  const initialProject = {
    version: 1,
    id: projectId,
    name: 'MCP Export Initial Snapshot',
    width: 320,
    height: 180,
    fps: 10,
    duration: 1,
    themeId: 'midnight',
    activeCutId: 'cut-1',
    media: [
      {
        id: 'aud-440',
        name: 'tone-440.wav',
        kind: 'audio',
        url: tone440.url,
        hash: tone440.hash,
        path: tone440.path,
        duration: 1,
      },
      {
        id: 'aud-880',
        name: 'tone-880.wav',
        kind: 'audio',
        url: tone880.url,
        hash: tone880.hash,
        path: tone880.path,
        duration: 1,
      },
    ],
    tracks: [
      {
        id: 'track-cut1-v',
        name: 'Cut 1 Visual',
        clips: [
          {
            id: 'clip-cut1-blue',
            cardId: 'punch-pill',
            start: 0,
            end: 1,
            params: { text: 'CUT ONE', accent: '#0044ff', position: 'center' },
          },
        ],
      },
    ],
    cuts: [
      { id: 'cut-1', name: 'Cut 1' },
      {
        id: 'cut-2',
        name: 'Cut 2',
        // Intentional stale placeholder duration from add_cut: export_video must settle it to 1.0s (10 frames).
        duration: 30,
        tracks: [
          {
            id: 'track-cut2-title',
            name: 'Cut 2 Title Overlay',
            clips: [
              {
                id: 'clip-cut2-red',
                cardId: 'punch-pill',
                start: 0,
                end: 1,
                params: { text: 'CUT TWO', accent: '#ff2200', position: 'center' },
              },
            ],
          },
          {
            id: 'track-cut2-a1',
            name: 'Tone 440',
            clips: [
              { id: 'clip-a440', mediaId: 'aud-440', start: 0, end: 1, mediaOffset: 0, audioVolume: 1 },
            ],
          },
          {
            id: 'track-cut2-a2',
            name: 'Tone 880',
            clips: [
              { id: 'clip-a880', mediaId: 'aud-880', start: 0, end: 1, mediaOffset: 0, audioVolume: 1 },
            ],
          },
        ],
        transitions: [],
      },
    ],
    transitions: [],
  };

  // Seed docservice with the initial project and bind the Agent replica to it.
  ws = wsClient(`ws://127.0.0.1:${port}/docservice`);
  await ws.opened;
  ws.send({ type: 'project.open', projectId, reqId: 'open-1' });
  await ws.next((m) => m.type === 'project.state', 5000);
  ws.send({
    type: 'project.op',
    projectId,
    opId: 'seed-1',
    session: 'page-seed',
    ops: [{ op: 'set', path: '', value: initialProject }],
    reqId: 'seed-1',
  });
  const seeded = await ws.next((m) => m.reqId === 'seed-1', 5000);
  assert.equal(seeded.type, 'project.op.ok');
  const initialRev = seeded.rev;

  const bindRes = await fetch(`${origin}/api/agent/bind`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId, mode: 'local' }),
  });
  assert.equal(bindRes.status, 200);
  assert.equal((await bindRes.json()).ok, true);

  // Connect through the normal stdio MCP entry point (`server/mcp-server.mjs`).
  mcp = startMcpClient(port);
  const init = await mcp.request('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'test-client', version: '1.0' } });
  assert.equal(init.result.serverInfo.name, 'promptcut');

  const listed = await mcp.request('tools/list');
  const toolNames = new Set(listed.result.tools.map((entry) => entry.name));
  assert.ok(toolNames.has('export_video'), 'tools/list must expose export_video');
  assert.ok(toolNames.has('get_export_status'), 'tools/list must expose get_export_status');

  // --- Validation & error checks through MCP ---
  const wrongProj = await mcp.callTool('export_video', { projectId: 'wrong-project-id', cutId: 'cut-2' });
  assert.equal(wrongProj.isError, true);
  assert.match(wrongProj.text, new RegExp(projectId), 'Mismatched projectId error must name the currently open project ID');

  const badCut = await mcp.callTool('export_video', { projectId, cutId: 'cut-does-not-exist' });
  assert.equal(badCut.isError, true);
  assert.match(badCut.text, /cut-1/, 'Non-existent cutId error must list available cuts');
  assert.match(badCut.text, /cut-2/, 'Non-existent cutId error must list available cuts');

  const badJob = await mcp.callTool('get_export_status', { jobId: '20990101-000000' });
  assert.equal(badJob.isError, true);
  assert.match(badJob.text, /not found/i);

  const badFrames = await mcp.callTool('export_video', { projectId, cutId: 'cut-2', frames: '10-2' });
  assert.equal(badFrames.isError, true);
  assert.match(badFrames.text, /frames/i);

  const badJobId = await mcp.callTool('get_export_status', { jobId: '../etc/passwd' });
  assert.equal(badJobId.isError, true);
  assert.match(badJobId.text, /invalid export jobId/i);

  // --- Submit export_video for parked Cut 2 (using editor defaults: no fps/frames/workers override) ---
  const submitStarted = Date.now();
  const submitted = await mcp.callTool('export_video', { projectId, cutId: 'cut-2' });
  const submitElapsed = Date.now() - submitStarted;
  assert.equal(submitted.isError, false, `export_video failed: ${submitted.text}`);
  const job = submitted.data;
  assert.equal(job.ok, true);
  assert.ok(typeof job.jobId === 'string' && job.jobId.length > 0);
  assert.equal(job.status, 'running');
  assert.equal(job.projectId, projectId);
  assert.equal(job.cutId, 'cut-2');
  assert.deepEqual(job.cut, { id: 'cut-2', name: 'Cut 2' });
  assert.equal(job.rev, initialRev, 'export_video must capture the exact project revision');
  assert.equal(job.fps, 10);
  assert.equal(job.width, 320);
  assert.equal(job.height, 180);
  assert.equal(job.duration, 1, 'Parked cut duration must settle to content end (1s), not placeholder 30s');
  assert.equal(job.expectedFrames, 10);
  assert.ok(submitElapsed < 10_000, `export_video should return promptly while rendering continues asynchronously (took ${submitElapsed}ms)`);

  // --- Mutate the live project immediately after submit ---
  const mutated = await mcp.callTool('set_project_meta', { name: 'Mutated After Export Submit' });
  assert.equal(mutated.isError, false, `set_project_meta failed: ${mutated.text}`);
  assert.ok(mutated.data.rev > initialRev, 'Live project revision must advance after post-submit write');

  const liveProject = await mcp.callTool('get_project', {});
  assert.equal(liveProject.isError, false);
  assert.equal(liveProject.data.activeCutId, 'cut-1', 'export_video must NEVER switch activeCutId');
  assert.equal(liveProject.data.name, 'Mutated After Export Submit');
  assert.equal(liveProject.data.rev, mutated.data.rev);

  // --- Poll get_export_status until done ---
  let finalStatus = null;
  const pollDeadline = Date.now() + 120_000;
  while (Date.now() < pollDeadline) {
    const polled = await mcp.callTool('get_export_status', { jobId: job.jobId });
    assert.equal(polled.isError, false, `get_export_status failed: ${polled.text}`);
    const st = polled.data;
    assert.equal(st.jobId, job.jobId);
    assert.equal(st.rev, initialRev, 'get_export_status must preserve the submission rev even after later project writes');
    assert.equal(st.cutId, 'cut-2');
    if (st.status === 'done') {
      finalStatus = st;
      break;
    }
    if (st.status === 'error' || st.status === 'cancelled') {
      assert.fail(`Export job ended with ${st.status}: ${st.error || st.message}`);
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  assert.ok(finalStatus, 'Export job did not reach status "done" before timeout');
  assert.equal(finalStatus.expectedFrames, 10);
  assert.equal(finalStatus.deliverable?.name, 'preview.mp4');
  assert.ok(finalStatus.deliverable.bytes > 0, 'preview.mp4 must be non-empty');
  assert.ok(fs.existsSync(finalStatus.deliverable.path), 'deliverable.path must exist on disk');

  // Verify the exported snapshot on disk preserved the pre-mutation project name.
  const exportedProjectJson = JSON.parse(
    fs.readFileSync(path.join(path.dirname(finalStatus.deliverable.path), 'project.json'), 'utf8'),
  );
  assert.equal(exportedProjectJson.name, 'MCP Export Initial Snapshot');
  assert.equal(exportedProjectJson.activeCutId, 'cut-2');

  // --- Probe preview.mp4 with ffprobe: container, h264, 320x180, 10fps, exact 10 frames, AAC audio ---
  const probeRun = spawnSync(
    ffprobeCmd,
    ['-v', 'error', '-count_frames', '-show_format', '-show_streams', '-of', 'json', finalStatus.deliverable.path],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(probeRun.status, 0, `ffprobe failed: ${probeRun.stderr}`);
  const probe = JSON.parse(probeRun.stdout);
  assert.match(String(probe.format?.format_name || ''), /mp4/, 'Output must be a playable MP4 container');

  const vStream = probe.streams.find((s) => s.codec_type === 'video');
  assert.ok(vStream, 'Expected a video stream in preview.mp4');
  assert.equal(vStream.codec_name, 'h264');
  assert.equal(Number(vStream.width), 320);
  assert.equal(Number(vStream.height), 180);
  const [fpsNum, fpsDen] = String(vStream.r_frame_rate || vStream.avg_frame_rate).split('/').map(Number);
  assert.equal(fpsNum / (fpsDen || 1), 10, `Expected 10 fps, got ${vStream.r_frame_rate}`);
  const frameCount = Number(vStream.nb_read_frames || vStream.nb_frames);
  assert.equal(frameCount, 10, `Expected exact encoded frame count 10, got ${frameCount}`);

  const aStream = probe.streams.find((s) => s.codec_type === 'audio');
  assert.ok(aStream, 'Expected a mixed audio stream in preview.mp4');
  assert.equal(aStream.codec_name, 'aac');

  // --- Verify mixed audio contains BOTH 440 Hz and 880 Hz tones (non-silent mix) ---
  const pcmRun = spawnSync(
    ffmpegCmd,
    ['-v', 'error', '-i', finalStatus.deliverable.path, '-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-'],
    { windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
  );
  assert.equal(pcmRun.status, 0, `ffmpeg PCM decode failed: ${pcmRun.stderr?.toString()}`);
  const pcmBuf = pcmRun.stdout;
  const sampleCount = Math.floor(pcmBuf.byteLength / 4);
  assert.ok(sampleCount >= 24000, `Expected ~1s of decoded PCM audio, got ${sampleCount} samples`);
  const samples = new Float32Array(pcmBuf.buffer, pcmBuf.byteOffset, sampleCount);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) sumSq += samples[i] * samples[i];
  const rms = Math.sqrt(sumSq / sampleCount);
  assert.ok(rms > 0.05, `Expected non-silent mixed audio (RMS > 0.05), got ${rms.toFixed(4)}`);

  // Analyze the steady middle portion (0.15s..0.85s) to avoid AAC encoder priming/fade edge effects.
  const mid = samples.subarray(Math.floor(sampleCount * 0.15), Math.floor(sampleCount * 0.85));
  const mag440 = toneMagnitude(mid, 48000, 440);
  const mag880 = toneMagnitude(mid, 48000, 880);
  const mag660 = toneMagnitude(mid, 48000, 660);
  assert.ok(mag440 > 0.05, `Expected strong 440 Hz tone in mixed audio, got ${mag440.toFixed(4)}`);
  assert.ok(mag880 > 0.05, `Expected strong 880 Hz tone in mixed audio, got ${mag880.toFixed(4)}`);
  assert.ok(mag440 > mag660 * 5, `Expected 440 Hz (${mag440.toFixed(4)}) >> off-tone 660 Hz (${mag660.toFixed(4)})`);
  assert.ok(mag880 > mag660 * 5, `Expected 880 Hz (${mag880.toFixed(4)}) >> off-tone 660 Hz (${mag660.toFixed(4)})`);

  // --- Verify decoded frame pixels match Cut 2's red title overlay, NOT Cut 1's blue card ---
  const rgbRun = spawnSync(
    ffmpegCmd,
    ['-v', 'error', '-i', finalStatus.deliverable.path, '-vf', 'select=eq(n\\,5)', '-vframes', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
  );
  assert.equal(rgbRun.status, 0, `ffmpeg RGB decode failed: ${rgbRun.stderr?.toString()}`);
  const rgb = rgbRun.stdout;
  assert.equal(rgb.byteLength, 320 * 180 * 3, 'Expected a full 320x180 RGB24 frame');
  let redPixels = 0;
  let bluePixels = 0;
  for (let i = 0; i < rgb.byteLength; i += 3) {
    const r = rgb[i];
    const g = rgb[i + 1];
    const b = rgb[i + 2];
    if (r > 150 && r - b > 70 && r - g > 40) redPixels += 1;
    if (b > 150 && b - r > 70) bluePixels += 1;
  }
  assert.ok(redPixels > 500, `Expected Cut 2 red title overlay pixels (>500), got red=${redPixels}, blue=${bluePixels}`);
  assert.ok(redPixels > bluePixels * 5, `Expected Cut 2 (red=${redPixels}) instead of Cut 1 (blue=${bluePixels})`);
});
