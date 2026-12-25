// Unit tests for GET /api/stt/status without Python, fake-Python ready status,
// 503 preservation on install/transcribe, and embed/missing-Python UI gating.
// Run: node --test server/test/stt-status.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const ts = require_('typescript');
const ROOT = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-stt-status-test-'));

const SAVED_PYTHON = process.env.PROMPTCUT_PYTHON;
const SAVED_FAKE_INSTALLED = process.env.PROMPTCUT_FAKE_STT_INSTALLED;
const SAVED_LOCATION = Object.getOwnPropertyDescriptor(globalThis, 'location');
const SAVED_STORAGE = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

after(() => {
  if (SAVED_PYTHON === undefined) delete process.env.PROMPTCUT_PYTHON;
  else process.env.PROMPTCUT_PYTHON = SAVED_PYTHON;
  if (SAVED_FAKE_INSTALLED === undefined) delete process.env.PROMPTCUT_FAKE_STT_INSTALLED;
  else process.env.PROMPTCUT_FAKE_STT_INSTALLED = SAVED_FAKE_INSTALLED;
  if (SAVED_LOCATION) Object.defineProperty(globalThis, 'location', SAVED_LOCATION);
  else delete globalThis.location;
  if (SAVED_STORAGE) Object.defineProperty(globalThis, 'localStorage', SAVED_STORAGE);
  else delete globalThis.localStorage;
  fs.rmSync(OUT, { recursive: true, force: true });
});

function compileTs(srcText, outName, extraCompilerOptions = {}) {
  const js = ts.transpileModule(srcText, {
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      ...extraCompilerOptions,
    },
  }).outputText;
  const file = path.join(OUT, outName);
  fs.writeFileSync(file, js);
  return pathToFileURL(file).href;
}

const serverI18nUrl = pathToFileURL(path.join(ROOT, 'server', 'lib', 'i18n.mjs')).href;
const processTreeUrl = pathToFileURL(path.join(ROOT, 'server', 'lib', 'process-tree.mjs')).href;
const clientI18nUrl = pathToFileURL(path.join(ROOT, 'src', 'i18n', 'index.ts')).href;

// Transpile server/vite-plugins/vite-plugin-stt.ts
const sttPluginSrc = fs.readFileSync(path.join(ROOT, 'server', 'vite-plugins', 'vite-plugin-stt.ts'), 'utf8')
  .replace(/from (['"])\.\.\/lib\/i18n\.mjs\1/g, (_m, q) => `from ${q}${serverI18nUrl}${q}`)
  .replace(/from (['"])\.\.\/lib\/process-tree\.mjs\1/g, (_m, q) => `from ${q}${processTreeUrl}${q}`);
const { sttPlugin } = await import(compileTs(sttPluginSrc, 'vite-plugin-stt.mjs'));

// Transpile src/editor/embedQuery.ts
const embedQueryUrl = compileTs(
  fs.readFileSync(path.join(ROOT, 'src', 'editor', 'embedQuery.ts'), 'utf8'),
  'embedQuery.mjs',
);
const { isEmbedMode } = await import(embedQueryUrl);

// Extract and transpile viewStt from src/StartPage.tsx
const startPageSrc = fs.readFileSync(path.join(ROOT, 'src', 'StartPage.tsx'), 'utf8');
const startPageAst = ts.createSourceFile('StartPage.tsx', startPageSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let viewSttText = '';
for (const stmt of startPageAst.statements) {
  if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === 'viewStt') {
    viewSttText = startPageSrc.slice(stmt.getStart(startPageAst), stmt.getEnd());
    break;
  }
}
assert.ok(viewSttText, 'Could not find viewStt in src/StartPage.tsx');
const { viewStt } = await import(
  compileTs(`import { tr } from ${JSON.stringify(clientI18nUrl)};\nexport ${viewSttText}\n`, 'view-stt.mjs')
);

// Minimal React hook & JSX runtime harness to execute DependencyPrompt and TranscribePanel in Node
const reactStubCode = `
let states = [];
let stateIdx = 0;
let effects = [];

export function __resetHooks() {
  states = [];
  stateIdx = 0;
  effects = [];
}

export function __beginRender() {
  stateIdx = 0;
  effects = [];
}

export function __runEffects() {
  const ran = effects.slice();
  effects = [];
  for (const fn of ran) fn();
}

export function useState(init) {
  const idx = stateIdx++;
  if (!(idx in states)) {
    states[idx] = typeof init === 'function' ? init() : init;
  }
  const setState = (next) => {
    states[idx] = typeof next === 'function' ? next(states[idx]) : next;
  };
  return [states[idx], setState];
}

export function useEffect(fn) {
  effects.push(fn);
}

export function useRef(init) {
  const idx = stateIdx++;
  if (!(idx in states)) states[idx] = { current: init };
  return states[idx];
}

export const Fragment = Symbol.for('pc.test.fragment');

export function createElement(type, props, ...children) {
  return { type, props: props || {}, children: children.flat(Infinity) };
}

export default { createElement, Fragment, useState, useEffect, useRef };
`;
const reactStubFile = path.join(OUT, 'react-stub.mjs');
fs.writeFileSync(reactStubFile, reactStubCode);
const reactStubUrl = pathToFileURL(reactStubFile).href;
const reactStub = await import(reactStubUrl);

const sttStubCode = `
export let sttStatusCalls = 0;
let impl = async () => { throw new Error('sttStatus mock not configured'); };
export function __setSttStatusImpl(fn) { impl = fn; sttStatusCalls = 0; }
export async function sttStatus() { sttStatusCalls++; return impl(); }
export async function sttInstall() { return { ok: true, log: [] }; }
export async function transcribeMedia() { return { segments: [] }; }
`;
const sttStubFile = path.join(OUT, 'stt-stub.mjs');
fs.writeFileSync(sttStubFile, sttStubCode);
const sttStubUrl = pathToFileURL(sttStubFile).href;
const sttStub = await import(sttStubUrl);

const miscStubCode = `
export const motion = { div: 'motion.div' };
export function AnimatePresence({ children }) { return children; }
export function runSttInstall() {}
export function useInstallJobs() { return []; }
export function SttInstallProgress() { return null; }
export function onlinePage() { return false; }
export function onlineUnsupported(name) { return name; }
`;
const miscStubFile = path.join(OUT, 'misc-stub.mjs');
fs.writeFileSync(miscStubFile, miscStubCode);
const miscStubUrl = pathToFileURL(miscStubFile).href;

// Transpile DependencyPrompt.tsx against real embedQuery + real i18n + stubs
const depPromptSrc = `import React from ${JSON.stringify(reactStubUrl)};\n` + fs.readFileSync(path.join(ROOT, 'src', 'editor', 'DependencyPrompt.tsx'), 'utf8')
  .replace(/import\s+["']\.\/DependencyPrompt\.css["'];?\s*/g, '')
  .replace(/from\s+["']react["']/g, `from ${JSON.stringify(reactStubUrl)}`)
  .replace(/from\s+["']motion\/react["']/g, `from ${JSON.stringify(miscStubUrl)}`)
  .replace(/from\s+["']\.\/io\/stt["']/g, `from ${JSON.stringify(sttStubUrl)}`)
  .replace(/from\s+["']\.\/embedQuery["']/g, `from ${JSON.stringify(embedQueryUrl)}`)
  .replace(/from\s+["']\.\/io\/runSttInstall["']/g, `from ${JSON.stringify(miscStubUrl)}`)
  .replace(/from\s+["']\.\.\/ai\/sttInstallStore["']/g, `from ${JSON.stringify(miscStubUrl)}`)
  .replace(/from\s+["']\.\/right\/SttInstallProgress["']/g, `from ${JSON.stringify(miscStubUrl)}`)
  .replace(/from\s+["']\.\.\/i18n\/index\.ts["']/g, `from ${JSON.stringify(clientI18nUrl)}`);
const { DependencyPrompt } = await import(
  compileTs(depPromptSrc, 'DependencyPrompt.mjs', {
    jsx: ts.JsxEmit.React,
    jsxFactory: 'React.createElement',
    jsxFragmentFactory: 'React.Fragment',
  })
);

// Transpile TranscribePanel.tsx against real i18n + stubs
const transcribePanelSrc = `import React from ${JSON.stringify(reactStubUrl)};\n` + fs.readFileSync(path.join(ROOT, 'src', 'editor', 'left', 'TranscribePanel.tsx'), 'utf8')
  .replace(/from\s+["']react["']/g, `from ${JSON.stringify(reactStubUrl)}`)
  .replace(/from\s+["']\.\.\/io\/stt["']/g, `from ${JSON.stringify(sttStubUrl)}`)
  .replace(/from\s+["']\.\.\/\.\.\/online\/pageFlag["']/g, `from ${JSON.stringify(miscStubUrl)}`)
  .replace(/from\s+["']\.\.\/\.\.\/online\/onlineUnsupported["']/g, `from ${JSON.stringify(miscStubUrl)}`)
  .replace(/from\s+["']\.\.\/\.\.\/i18n\/index\.ts["']/g, `from ${JSON.stringify(clientI18nUrl)}`);
const { TranscribePanel } = await import(
  compileTs(transcribePanelSrc, 'TranscribePanel.mjs', {
    jsx: ts.JsxEmit.React,
    jsxFactory: 'React.createElement',
    jsxFragmentFactory: 'React.Fragment',
  })
);

function findNodes(tree, pred, acc = []) {
  if (!tree || typeof tree !== 'object') return acc;
  if (Array.isArray(tree)) {
    for (const item of tree) findNodes(item, pred, acc);
    return acc;
  }
  if (pred(tree)) acc.push(tree);
  if (tree.children) findNodes(tree.children, pred, acc);
  return acc;
}

function collectText(tree) {
  if (tree == null || typeof tree === 'boolean') return '';
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
  if (Array.isArray(tree)) return tree.map(collectText).join('');
  if (typeof tree === 'object' && tree.children) return collectText(tree.children);
  return '';
}

function handlerOf(rootDir) {
  const plugin = sttPlugin();
  let fn;
  plugin.configureServer({
    config: { root: rootDir },
    middlewares: { use(f) { fn = f; } },
  });
  assert.ok(fn, 'sttPlugin did not register middleware');
  return fn;
}

function call(fn, method, url, body) {
  const req = Readable.from(body == null ? [] : [Buffer.from(JSON.stringify(body))]);
  req.url = url;
  req.method = method;
  req.headers = body == null ? {} : { 'content-type': 'application/json' };
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      headersSent: false,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(code) { this.statusCode = code; },
      write() {},
      end(payload) {
        this.headersSent = true;
        let json;
        try { json = payload ? JSON.parse(String(payload)) : undefined; } catch { json = String(payload); }
        resolve({ status: this.statusCode, json, headers: this.headers });
      },
      on() {},
    };
    fn(req, res, () => reject(new Error('Fell through to next(): ' + url)));
  });
}

function makeFakePython() {
  if (process.platform === 'win32') {
    const script = path.join(OUT, 'fake-stt-python.cmd');
    fs.writeFileSync(
      script,
      [
        '@echo off',
        'if "%PROMPTCUT_FAKE_STT_INSTALLED%"=="1" (',
        '  echo {"python":"3.11.9","engines":{"faster-whisper":{"installed":true,"version":"1.0.3"},"whisper":{"installed":false}},"cuda":false,"models":[]}',
        ') else (',
        '  echo {"python":"3.11.9","engines":{"faster-whisper":{"installed":false},"whisper":{"installed":false}},"cuda":false,"models":[]}',
        ')',
      ].join('\r\n') + '\r\n',
    );
    return script;
  }
  const script = path.join(OUT, 'fake-stt-python.sh');
  fs.writeFileSync(
    script,
    [
      '#!/bin/sh',
      'if [ "$PROMPTCUT_FAKE_STT_INSTALLED" = "1" ]; then',
      '  printf \'{"python":"3.11.9","engines":{"faster-whisper":{"installed":true,"version":"1.0.3"},"whisper":{"installed":false}},"cuda":false,"models":[]}\\n\'',
      'else',
      '  printf \'{"python":"3.11.9","engines":{"faster-whisper":{"installed":false},"whisper":{"installed":false}},"cuda":false,"models":[]}\\n\'',
      'fi',
    ].join('\n') + '\n',
  );
  fs.chmodSync(script, 0o755);
  return script;
}

const EMPTY_ROOT = path.join(OUT, 'empty-root');
fs.mkdirSync(EMPTY_ROOT, { recursive: true });

test('GET /api/stt/status without Python returns HTTP 200 with structured unavailable payload', async () => {
  delete process.env.PROMPTCUT_PYTHON;
  const fn = handlerOf(EMPTY_ROOT);
  const res = await call(fn, 'GET', '/api/stt/status');

  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /application\/json/);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.ready, false);
  assert.equal(res.json.python, null);
  assert.equal(typeof res.json.reason, 'string');
  assert.ok(res.json.reason.length > 0);
  assert.equal(res.json.engines['faster-whisper'].installed, false);
  assert.equal(res.json.engines.whisper.installed, false);
  assert.equal(res.json.cuda, false);
  assert.deepEqual(res.json.models, []);
});

test('GET /api/stt/status with fake Python reports ready: false vs ready: true and python version', async () => {
  const fakePy = makeFakePython();
  process.env.PROMPTCUT_PYTHON = fakePy;
  const fn = handlerOf(EMPTY_ROOT);

  try {
    process.env.PROMPTCUT_FAKE_STT_INSTALLED = '0';
    const uninstalled = await call(fn, 'GET', '/api/stt/status');
    assert.equal(uninstalled.status, 200);
    assert.equal(uninstalled.json.ok, true);
    assert.equal(uninstalled.json.ready, false);
    assert.equal(uninstalled.json.python, '3.11.9');
    assert.equal(uninstalled.json.engines['faster-whisper'].installed, false);
    assert.equal(uninstalled.json.engines.whisper.installed, false);

    process.env.PROMPTCUT_FAKE_STT_INSTALLED = '1';
    const installed = await call(fn, 'GET', '/api/stt/status');
    assert.equal(installed.status, 200);
    assert.equal(installed.json.ok, true);
    assert.equal(installed.json.ready, true);
    assert.equal(installed.json.python, '3.11.9');
    assert.equal(installed.json.engines['faster-whisper'].installed, true);
  } finally {
    delete process.env.PROMPTCUT_PYTHON;
    delete process.env.PROMPTCUT_FAKE_STT_INSTALLED;
  }
});

test('GET /api/stt/status handles spawn error gracefully with HTTP 200 unavailable payload', { skip: process.platform === 'win32' }, async () => {
  const brokenExec = path.join(OUT, 'non-executable-python');
  fs.writeFileSync(brokenExec, '#!/bin/sh\necho hi\n');
  fs.chmodSync(brokenExec, 0o644);
  process.env.PROMPTCUT_PYTHON = brokenExec;
  const fn = handlerOf(EMPTY_ROOT);

  try {
    const res = await call(fn, 'GET', '/api/stt/status');
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.ready, false);
    assert.equal(res.json.python, null);
    assert.equal(typeof res.json.reason, 'string');
    assert.ok(res.json.reason.length > 0);
    assert.equal(res.json.engines['faster-whisper'].installed, false);
    assert.equal(res.json.engines.whisper.installed, false);
  } finally {
    delete process.env.PROMPTCUT_PYTHON;
  }
});

test('POST /api/stt/install and POST /api/stt/transcribe still return HTTP 503 without Python', async () => {
  delete process.env.PROMPTCUT_PYTHON;
  const fn = handlerOf(EMPTY_ROOT);

  const installRes = await call(fn, 'POST', '/api/stt/install', { engine: 'faster-whisper' });
  assert.equal(installRes.status, 503);
  assert.equal(typeof installRes.json.error, 'string');
  assert.ok(installRes.json.error.length > 0);

  const transcribeRes = await call(fn, 'POST', '/api/stt/transcribe', { jobId: 'job-1', engine: 'faster-whisper' });
  assert.equal(transcribeRes.status, 503);
  assert.equal(typeof transcribeRes.json.error, 'string');
  assert.ok(transcribeRes.json.error.length > 0);
});

test('isEmbedMode and DependencyPrompt skip startup probe in embed mode and hide banner without Python', async () => {
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };

  const setSearch = (search) => {
    Object.defineProperty(globalThis, 'location', { value: { search }, configurable: true, writable: true });
  };

  setSearch('?embed=1');
  assert.equal(isEmbedMode(), true);
  reactStub.__resetHooks();
  sttStub.__setSttStatusImpl(async () => { throw new Error('must not be called in embed mode'); });
  reactStub.__beginRender();
  DependencyPrompt();
  reactStub.__runEffects();
  assert.equal(sttStub.sttStatusCalls, 0);

  setSearch('?hideAi=1');
  assert.equal(isEmbedMode(), true);
  reactStub.__resetHooks();
  sttStub.__setSttStatusImpl(async () => { throw new Error('must not be called with hideAi=1'); });
  reactStub.__beginRender();
  DependencyPrompt();
  reactStub.__runEffects();
  assert.equal(sttStub.sttStatusCalls, 0);

  setSearch('');
  assert.equal(isEmbedMode(), false);

  // Missing Python (python: null) suppresses the startup install banner
  reactStub.__resetHooks();
  sttStub.__setSttStatusImpl(async () => ({
    ok: true,
    ready: false,
    python: null,
    reason: 'Bundled Python not found',
    engines: { 'faster-whisper': { installed: false }, whisper: { installed: false } },
    cuda: false,
    models: [],
  }));
  reactStub.__beginRender();
  DependencyPrompt();
  reactStub.__runEffects();
  await new Promise((r) => setImmediate(r));
  assert.equal(sttStub.sttStatusCalls, 1);
  reactStub.__beginRender();
  const missingPythonTree = DependencyPrompt();
  assert.equal(findNodes(missingPythonTree, (n) => n.props?.className === 'dep-prompt').length, 0);

  // Bare Python present without STT engines shows the install banner
  reactStub.__resetHooks();
  sttStub.__setSttStatusImpl(async () => ({
    ok: true,
    ready: false,
    python: '3.11.9',
    engines: { 'faster-whisper': { installed: false }, whisper: { installed: false } },
    cuda: false,
    models: [],
  }));
  reactStub.__beginRender();
  DependencyPrompt();
  reactStub.__runEffects();
  await new Promise((r) => setImmediate(r));
  reactStub.__beginRender();
  const missingEngineTree = DependencyPrompt();
  assert.equal(findNodes(missingEngineTree, (n) => n.props?.className === 'dep-prompt').length, 1);
});

test('StartPage viewStt and TranscribePanel suppress install prompts when python is null', async () => {
  const noPythonWithReason = {
    ok: true,
    ready: false,
    python: null,
    reason: 'Custom missing Python reason',
    engines: { 'faster-whisper': { installed: false }, whisper: { installed: false } },
    cuda: false,
    models: [],
  };
  const v1 = viewStt(noPythonWithReason);
  assert.equal(v1.headline, 'Unavailable');
  assert.equal(v1.note, 'Custom missing Python reason');
  assert.equal(v1.tone, 'danger');
  assert.equal(v1.offerInstall, false);

  const v2 = viewStt({ ...noPythonWithReason, reason: undefined });
  assert.equal(v2.headline, 'Unavailable');
  assert.equal(v2.note, 'Built-in Python not found');
  assert.equal(v2.tone, 'danger');
  assert.equal(v2.offerInstall, false);

  const v3 = viewStt({
    ok: true,
    ready: false,
    python: '3.11.9',
    engines: { 'faster-whisper': { installed: false }, whisper: { installed: false } },
    cuda: false,
    models: [],
  });
  assert.equal(v3.offerInstall, true);
  assert.equal(v3.tone, 'muted');

  const v4 = viewStt({
    ok: true,
    ready: true,
    python: '3.11.9',
    engines: { 'faster-whisper': { installed: true, version: '1.0.3' }, whisper: { installed: false } },
    cuda: false,
    models: [],
  });
  assert.equal(v4.offerInstall, false);
  assert.equal(v4.tone, 'ok');

  // TranscribePanel with python: null surfaces reason and hides install button
  reactStub.__resetHooks();
  sttStub.__setSttStatusImpl(async () => noPythonWithReason);
  reactStub.__beginRender();
  TranscribePanel({ mediaId: 'm1', onClose: () => {} });
  reactStub.__runEffects();
  await new Promise((r) => setImmediate(r));
  reactStub.__beginRender();
  const noPythonPanel = TranscribePanel({ mediaId: 'm1', onClose: () => {} });
  assert.equal(findNodes(noPythonPanel, (n) => n.props?.['data-pc'] === 'install-engine-btn').length, 0);
  assert.ok(collectText(noPythonPanel).includes('Custom missing Python reason'));

  // TranscribePanel with python present and no engine installed shows install button
  reactStub.__resetHooks();
  sttStub.__setSttStatusImpl(async () => ({
    ok: true,
    ready: false,
    python: '3.11.9',
    engines: { 'faster-whisper': { installed: false }, whisper: { installed: false } },
    cuda: false,
    models: [],
  }));
  reactStub.__beginRender();
  TranscribePanel({ mediaId: 'm1', onClose: () => {} });
  reactStub.__runEffects();
  await new Promise((r) => setImmediate(r));
  reactStub.__beginRender();
  const installablePanel = TranscribePanel({ mediaId: 'm1', onClose: () => {} });
  assert.equal(findNodes(installablePanel, (n) => n.props?.['data-pc'] === 'install-engine-btn').length, 1);
});
