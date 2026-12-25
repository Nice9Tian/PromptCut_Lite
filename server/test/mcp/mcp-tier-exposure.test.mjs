/**
 * Issue #79 Phase 2: scenario-based tiered MCP tool exposure, sectioned `card_authoring_guide`
 * loading, dynamic profile expansion via `get_skill_guide({ activateProfile })`, and first-turn
 * payload footprint benchmark.
 *
 * Run: node --test server/test/mcp/mcp-tier-exposure.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MCP_PROFILES,
  TOOL_TAGS,
  TOOL_TIERS,
  resolveMcpProfile,
  selectToolsForProfile,
  tools,
} from '../../lib/mcp-tools.mjs';
import {
  GUIDE_SECTIONS,
  buildTieredSystemPrompt,
  extractGuideSection,
  measureMcpPayloadFootprint,
} from '../../pipelines/prompt-tiers.mjs';
import { GUIDE_TOOL, SKILL_INSTRUCTIONS, skillGuide } from '../../agent/desktop-mcp.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const MCP_SERVER = path.join(ROOT, 'server', 'mcp-server.mjs');
const GUIDE_MD = fs.readFileSync(path.join(ROOT, 'server', 'card-authoring-guide.md'), 'utf8');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-mcp-tier-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

function fakeEditor() {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      try { bodies.push(JSON.parse(raw || '{}')); } catch { bodies.push({ raw }); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: [] }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        bodies,
        close: () => server.close(),
      });
    });
  });
}

function portFile(port) {
  const f = path.join(TMP, `port-${port}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(f, JSON.stringify({ port, host: '127.0.0.1', pid: process.pid }));
  return f;
}

function mcpClient(env = {}, extraArgs = []) {
  const child = spawn(process.execPath, [MCP_SERVER, ...extraArgs], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  const notifications = [];
  let seq = 1;
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      } else if (msg.method) {
        notifications.push(msg);
      }
    }
  });
  return {
    notifications,
    call(method, params) {
      const id = seq++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP call timed out: ${method}`));
        }, 15_000);
        pending.set(id, {
          resolve: (msg) => { clearTimeout(timer); resolve(msg); },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    kill() { child.kill(); },
  };
}

test('MT-1 partition completeness: all 138 tools have valid tiers/tags and profile unions match expectations', () => {
  assert.equal(tools.length, 138);
  const validTiers = new Set(['core', 'authoring', 'advanced']);
  const counts = { core: 0, authoring: 0, advanced: 0 };
  for (const t of tools) {
    assert.ok(validTiers.has(t.tier), `${t.name} must carry a valid tier`);
    assert.equal(TOOL_TIERS[t.name], t.tier);
    assert.ok(Array.isArray(t.tags));
    assert.equal(TOOL_TAGS[t.name], t.tags);
    counts[t.tier] += 1;
  }
  assert.equal(counts.core, 27);
  assert.equal(counts.authoring, 31);
  assert.equal(counts.advanced, 80);

  assert.equal(selectToolsForProfile(undefined).length, 138);
  assert.equal(selectToolsForProfile('full').length, 138);
  assert.equal(selectToolsForProfile('advanced').length, 138);

  const coreTools = selectToolsForProfile('core');
  assert.equal(coreTools.length, 27);
  const coreNames = new Set(coreTools.map((t) => t.name));
  for (const expected of ['get_project', 'add_clip', 'update_clip', 'export_video', 'get_export_status', 'fill_captions', 'report_progress']) {
    assert.ok(coreNames.has(expected), `core profile must include ${expected}`);
  }
  assert.equal(coreNames.has('create_card'), false);
  assert.equal(coreNames.has('see_frames'), false);

  const authoringTools = selectToolsForProfile('authoring');
  assert.equal(authoringTools.length, 58);
  assert.ok(authoringTools.some((t) => t.name === 'create_card'));
  assert.ok(authoringTools.some((t) => t.name === 'card_authoring_guide'));
  assert.ok(authoringTools.some((t) => t.name === 'list_parts'));
  assert.equal(authoringTools.some((t) => t.name === 'web_open'), false);

  const corePerception = selectToolsForProfile('core,perception');
  assert.equal(corePerception.length, 27 + 10);
  assert.ok(corePerception.some((t) => t.name === 'see_frames'));
  assert.ok(corePerception.some((t) => t.name === 'detect_shots'));
  assert.equal(corePerception.some((t) => t.name === 'set_camera3d'), false);

  const coreAuthoring3d = selectToolsForProfile('core,authoring,3d');
  assert.equal(coreAuthoring3d.length, 58 + 8);
  assert.ok(coreAuthoring3d.some((t) => t.name === 'set_camera3d'));
  assert.ok(coreAuthoring3d.some((t) => t.name === 'add_camera'));
  assert.ok(coreAuthoring3d.some((t) => t.name === 'create_card'));
  assert.equal(coreAuthoring3d.some((t) => t.name === 'collect_download'), false);

  assert.throws(() => resolveMcpProfile('core,nonexistent', { strict: true }), /Unknown MCP profile token "nonexistent"/);
  assert.ok(MCP_PROFILES.core && MCP_PROFILES.authoring && MCP_PROFILES.perception && MCP_PROFILES['3d']);
});

test('MT-2 live stdio mcp-server: default exposes 139 desktop / 138 CLI; PROMPTCUT_MCP_PROFILE=core skips list_parts and expands dynamically with list_changed', async () => {
  const ed = await fakeEditor();
  const pf = portFile(ed.port);
  const desktopFull = mcpClient({ PROMPTCUT_PORT_FILE: pf });
  const cliFull = mcpClient({ PROMPTCUT_CALLER: 'cli', PROMPTCUT_PORT: String(ed.port), PROMPTCUT_AGENT: 'conv-tier' });
  const desktopCore = mcpClient({ PROMPTCUT_PORT_FILE: pf, PROMPTCUT_MCP_PROFILE: 'core' });
  try {
    const initFull = await desktopFull.call('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'claude-code' } });
    assert.equal(initFull.result.capabilities.tools.listChanged, true);
    assert.ok(SKILL_INSTRUCTIONS.length <= 2000);

    const listDesktopFull = await desktopFull.call('tools/list', {});
    assert.equal(listDesktopFull.result.tools.length, 139);
    assert.equal(listDesktopFull.result.tools[0].name, GUIDE_TOOL.name);

    await cliFull.call('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'claude-code' } });
    const listCliFull = await cliFull.call('tools/list', {});
    assert.equal(listCliFull.result.tools.length, 138);
    assert.equal(listCliFull.result.tools.some((t) => t.name === GUIDE_TOOL.name), false);

    // Core profile session: skips list_parts round-trip
    ed.bodies.length = 0;
    await desktopCore.call('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'claude-code' } });
    const listCore = await desktopCore.call('tools/list', {});
    assert.equal(listCore.result.tools.length, 28, 'get_skill_guide + 27 core tools');
    assert.equal(listCore.result.tools[0].name, GUIDE_TOOL.name);
    assert.equal(ed.bodies.some((b) => b.tool === 'list_cards'), true, 'core includes add_clip/update_clip so list_cards runs');
    assert.equal(ed.bodies.some((b) => b.tool === 'list_parts'), false, 'core omits part tools so list_parts schema fetch is skipped');

    // Invalid profile activation returns isError without mutating active profile
    const badAct = await desktopCore.call('tools/call', { name: GUIDE_TOOL.name, arguments: { activateProfile: 'bogus_tier' } });
    assert.equal(badAct.result.isError, true);
    assert.match(badAct.result.content[0].text, /Unknown MCP profile token/);

    // Dynamic expansion: core -> authoring emits notifications/tools/list_changed
    const actAuth = await desktopCore.call('tools/call', { name: GUIDE_TOOL.name, arguments: { activateProfile: 'authoring', section: 'tiers' } });
    assert.equal(actAuth.result.isError, undefined);
    assert.match(actAuth.result.content[0].text, /Active MCP profile: `authoring` \(59 tools exposed\)/);
    assert.ok(desktopCore.notifications.some((n) => n.method === 'notifications/tools/list_changed'), 'must emit notifications/tools/list_changed on expansion');

    ed.bodies.length = 0;
    const listAuth = await desktopCore.call('tools/list', {});
    assert.equal(listAuth.result.tools.length, 59, 'get_skill_guide + 58 core+authoring tools');
    assert.equal(ed.bodies.some((b) => b.tool === 'list_parts'), true, 'authoring includes part tools so list_parts runs');

    // Expand to full
    const prevNotifCount = desktopCore.notifications.length;
    const actFull = await desktopCore.call('tools/call', { name: GUIDE_TOOL.name, arguments: { activateProfile: 'full' } });
    assert.match(actFull.result.content[0].text, /Active MCP profile: `full` \(139 tools exposed\)/);
    assert.ok(desktopCore.notifications.length > prevNotifCount);
    const listExpandedFull = await desktopCore.call('tools/list', {});
    assert.equal(listExpandedFull.result.tools.length, 139);
  } finally {
    desktopFull.kill();
    cliFull.kill();
    desktopCore.kill();
    ed.close();
  }
});

test('MT-3 extractGuideSection & skillGuide sections return compact targeted slices and reject invalid sections with 400', () => {
  const catalog = '## Magic UI Catalog\n- mu-test: sample component';
  const fullDefault = extractGuideSection(GUIDE_MD, undefined, catalog);
  const fullExplicit = extractGuideSection(GUIDE_MD, 'full', catalog);
  assert.equal(fullDefault, `${GUIDE_MD}\n${catalog}`);
  assert.equal(fullExplicit, fullDefault);

  const summary = extractGuideSection(GUIDE_MD, 'summary', catalog);
  const overview = extractGuideSection(GUIDE_MD, 'overview', catalog);
  assert.equal(overview, summary);
  assert.match(summary, /## 0\./);
  assert.match(summary, /## 1\./);
  assert.match(summary, /`remotion`/);
  assert.ok(summary.length < fullDefault.length * 0.25, 'summary slice must be much smaller than full guide');

  const remotion = extractGuideSection(GUIDE_MD, 'remotion', catalog);
  assert.match(remotion, /## 2\. Writing remotion-style cards/);
  assert.doesNotMatch(remotion, /## 3\. The motion style/);

  const motion = extractGuideSection(GUIDE_MD, 'motion', catalog);
  assert.match(motion, /## 3\. The motion style/);
  assert.doesNotMatch(motion, /## 4\. The CardDef contract/);

  const effects = extractGuideSection(GUIDE_MD, 'effects', catalog);
  assert.match(effects, /### 4\.3 The media effect card route/);
  assert.doesNotMatch(effects, /### 4\.4 Part tree/);

  const catSlice = extractGuideSection(GUIDE_MD, 'catalog', catalog);
  assert.match(catSlice, /mu-test/);

  for (const key of Object.keys(GUIDE_SECTIONS)) {
    const out = extractGuideSection(GUIDE_MD, key, catalog);
    assert.ok(out.length > 0, `section ${key} must be non-empty`);
  }

  assert.throws(() => extractGuideSection(GUIDE_MD, 'does-not-exist', catalog), (err) => {
    assert.equal(err.status, 400);
    assert.match(err.message, /Unknown card_authoring_guide section/);
    return true;
  });

  // skillGuide covers all 5 creativity tiers and section filtering
  const prot = skillGuide({ section: 'protection' });
  assert.match(prot, /`low`.*`medium`.*`high`.*`xhigh`.*`max`/);
  assert.match(prot, /talking-head/i);
  assert.doesNotMatch(prot, /## Reporting progress/);
});

test('MT-4 measured first-turn MCP payload benchmark: core achieves >=75% reduction in total bytes/tokens and tools/list JSON bytes vs full', () => {
  const full = measureMcpPayloadFootprint({ profile: 'full' });
  const authoring = measureMcpPayloadFootprint({ profile: 'authoring' });
  const core = measureMcpPayloadFootprint({ profile: 'core' });

  const corePrompt = buildTieredSystemPrompt({ profile: 'core' });
  const authPrompt = buildTieredSystemPrompt({ profile: 'authoring' });
  assert.ok(corePrompt.length < authPrompt.length);
  assert.ok(authPrompt.length < full.promptBytes);

  const toolsReduction = (full.toolsJsonBytes - core.toolsJsonBytes) / full.toolsJsonBytes;
  const totalReduction = (full.totalBytes - core.totalBytes) / full.totalBytes;
  const tokenReduction = (full.estimatedTokens - core.estimatedTokens) / full.estimatedTokens;

  console.log('\n[MCP First-Turn Payload Benchmark]');
  console.log('| Profile | Tools | tools/list Bytes | Prompt Bytes | Guide Bytes | Total Bytes | Est. Tokens | vs Full |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of [full, authoring, core]) {
    const pct = row === full ? 'baseline' : `-${(((full.totalBytes - row.totalBytes) / full.totalBytes) * 100).toFixed(1)}%`;
    console.log(`| ${row.profile} | ${row.toolsCount} | ${row.toolsJsonBytes} | ${row.promptBytes} | ${row.guideBytes} | ${row.totalBytes} | ${row.estimatedTokens} | ${pct} |`);
  }

  assert.ok(toolsReduction >= 0.75, `expected core tools/list JSON bytes >=75% smaller than full, got ${(toolsReduction * 100).toFixed(1)}%`);
  assert.ok(totalReduction >= 0.75, `expected core total first-turn bytes >=75% smaller than full, got ${(totalReduction * 100).toFixed(1)}%`);
  assert.ok(tokenReduction >= 0.75, `expected core estimated tokens >=75% smaller than full, got ${(tokenReduction * 100).toFixed(1)}%`);
});
