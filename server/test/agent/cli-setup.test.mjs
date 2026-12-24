import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFileSync, spawn } from 'node:child_process';
import { resolveCli, cliCommand, cliEnv } from '../../runners/cli-runtime.mjs';
import { createSetupService, authUrlFrom, normalizeAuthCode } from '../../runners/setup.mjs';
import { installPlanFor, manualHintFor } from '../../runners/install.mjs';
import { probeAuth } from '../../runners/auth.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptcut-cli-test-'));
const previousRoot = process.env.PROMPTCUT_CLI_HOME;
process.env.PROMPTCUT_CLI_HOME = path.join(root, '中文 user & space');
test.after(() => {
  if (previousRoot === undefined) delete process.env.PROMPTCUT_CLI_HOME;
  else process.env.PROMPTCUT_CLI_HOME = previousRoot;
  const resolved = path.resolve(root);
  assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('promptcut-cli-test-'));
  fs.rmSync(resolved, { recursive: true, force: true });
});
const tick = () => new Promise(resolve => setTimeout(resolve, 10));
async function until(fn) { for (let i = 0; i < 100; i++) { if (fn()) return; await tick(); } assert.fail('timed out'); }
// One-click install differs by platform (`installPlanFor`: PowerShell on Windows, a shell script on
// macOS and Linux). The generic install tests below drive it with a fake `launch`, so they select
// the Windows flavour explicitly and run on every system, the same way the `resolveCli` tests pass
// `platform: 'win32'`. The shell flavour has its own tests further down.
function fakeService(options = {}) {
  const calls = [];
  const service = createSetupService({
    platform: 'win32',
    launch(command, args, opts) {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      // stdin is present only when the task requests piping standard input (stdio[0] === 'pipe'),
      // consistent with real spawn.
      if (opts?.stdio?.[0] === 'pipe') {
        child.stdin = new PassThrough();
        child.stdin.written = '';
        child.stdin.on('data', chunk => { child.stdin.written += chunk.toString(); });
      }
      child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('close', null)); };
      calls.push({ command, args, opts, child });
      return child;
    },
    verifyInstall: async () => {}, verifyVersion: async () => {},
    verifyAuth: async () => ({ loggedIn: true }), ...options,
  });
  return { service, calls };
}

test('finds a newly installed executable without PATH or cached misses', () => {
  const home = path.join(root, 'another 用户');
  const opts = { home, env: {}, root: path.join(root, 'managed'), platform: 'win32', lookup() { throw new Error('no PATH'); } };
  assert.equal(resolveCli('claude', opts), 'claude');
  const exe = path.join(home, '.local', 'bin', 'claude.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true }); fs.writeFileSync(exe, '');
  assert.equal(resolveCli('claude', opts), exe);
});

test('does not mistake Codex Desktop internal runtime for an installed CLI', () => {
  const local = path.join(root, 'LocalAppData');
  const desktop = path.join(local, 'OpenAI', 'Codex', 'bin', 'internal', 'codex.exe');
  fs.mkdirSync(path.dirname(desktop), { recursive: true }); fs.writeFileSync(desktop, '');
  const result = resolveCli('codex', {
    env: { LOCALAPPDATA: local }, home: path.join(root, 'home'), root: path.join(root, 'managed-missing'), platform: 'win32',
    lookup: () => desktop,
  });
  assert.equal(result, 'codex');
});

test('npm shim uses bundled Node and preserves JSON and shell metacharacters', () => {
  const bin = path.join(root, 'npm 中文 & spaced');
  const pkg = path.join(bin, 'node_modules', '@openai', 'codex');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { codex: 'cli.cjs' } }));
  fs.writeFileSync(path.join(pkg, 'cli.cjs'), 'console.log(JSON.stringify(process.argv.slice(2)))');
  const args = ['a & b', '配置文件', '{"path":"C:\\space here","value":"$HOME"}', 'a"b', 'line\nbreak'];
  const cmd = cliCommand(path.join(bin, 'codex.cmd'), args, 'win32');
  assert.equal(cmd.command, process.execPath);
  assert.deepEqual(JSON.parse(execFileSync(cmd.command, cmd.args, { encoding: 'utf8' })), args);
});

test('Codex home is created and inherited PowerShell module paths are removed', () => {
  const env = cliEnv('codex', { CODEX_HOME: 'unrelated desktop', PSModulePath: 'powershell7', Path: 'custom' });
  assert.notEqual(env.CODEX_HOME, 'unrelated desktop');
  assert.ok(fs.existsSync(env.CODEX_HOME));
  assert.equal(env.PSModulePath, undefined);
  assert.ok(env.Path.endsWith('custom'));
});

// To prevent Vite from opening the browser on its own, the desktop shell set BROWSER=none for
// background processes; when passed to the login command, Claude Code looked for "none" as the
// browser executable, failed to find it, and the login page did not pop up
// (user physical machine, 2026-10-06).
test('the BROWSER=none marker set by the desktop shell is not passed on to a CLI, a real browser choice is', () => {
  for (const provider of ['claude', 'codex', 'agy']) {
    assert.equal(cliEnv(provider, { BROWSER: 'none', Path: 'custom' }).BROWSER, undefined, provider);
    assert.equal(cliEnv(provider, { Browser: ' None ', Path: 'custom' }).Browser, undefined, provider);
  }
  const firefox = String.raw`C:\Program Files\Mozilla Firefox\firefox.exe`;
  assert.equal(cliEnv('claude', { BROWSER: firefox, Path: 'custom' }).BROWSER, firefox);
  const base = { BROWSER: 'none', Path: 'custom' };
  cliEnv('claude', base);
  assert.equal(base.BROWSER, 'none', 'the environment object passed in is left alone');
});

// Claude Code 2.1.x moved the login page from claude.ai to claude.com/cai/oauth/authorize.
test('Claude login link on claude.com is recognised, look-alike hosts are not', () => {
  const link = 'https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y';
  const out = ['Opening browser to sign in…', `If the browser did not open, visit: ${link}`, 'Paste code here if prompted > '].join('\n');
  assert.equal(authUrlFrom(out, 'claude'), link);
  assert.equal(authUrlFrom('visit: https://claude.ai/oauth/authorize?x=1', 'claude'), 'https://claude.ai/oauth/authorize?x=1');
  assert.equal(authUrlFrom('https://claude.com.attacker.test/cai/oauth/authorize', 'claude'), undefined);
  assert.equal(authUrlFrom('https://evil-claude.com/cai/oauth/authorize', 'claude'), undefined);
  assert.equal(authUrlFrom(link, 'codex'), undefined);
});

test('deduplicates clicks and tracks providers independently', async () => {
  const { service, calls } = fakeService();
  const first = service.start('codex', 'install');
  assert.equal(service.start('codex', 'login').id, first.id);
  service.start('agy', 'install');
  assert.equal(calls.length, 2);
  calls[0].child.emit('close', 0);
  await until(() => service.list()[0].state === 'succeeded');
  assert.equal(service.list()[1].state, 'running');
  service.dispose(); await tick();
});

test('one-click install: PowerShell installer on Windows, the vendor\'s shell installer on macOS and Linux, nothing elsewhere', async () => {
  for (const id of ['claude', 'codex', 'agy']) {
    const win = installPlanFor(id, { platform: 'win32' });
    assert.equal(win.script, 'powershell');
    assert.match(win.url, /^https:\/\/[a-z.]+\/.*install\.ps1$/);
    for (const platform of ['linux', 'darwin']) {
      const posix = installPlanFor(id, { platform });
      assert.equal(posix.script, 'sh');
      assert.equal(posix.url, win.url.replace(/\.ps1$/, '.sh'), 'the same vendor address, the shell flavour');
      assert.equal(posix.label, win.label);
    }
    for (const platform of ['freebsd', 'aix', 'sunos']) assert.equal(installPlanFor(id, { platform }), null);
  }
  // The interpreter each vendor's script asks for in its first line
  assert.deepEqual(['claude', 'codex', 'agy'].map(id => installPlanFor(id, { platform: 'linux' }).shell), ['bash', 'sh', 'bash']);
  assert.equal(installPlanFor('api', { platform: 'win32' }), null);
  assert.equal(installPlanFor('__proto__', { platform: 'linux' }), null);
  assert.match(manualHintFor('codex', { platform: 'freebsd' }), /supports Windows, macOS and Linux/);
  for (const platform of ['win32', 'linux', 'darwin']) assert.doesNotMatch(manualHintFor('nope', { platform }), /supports Windows/);
  assert.doesNotMatch(manualHintFor('api', { platform: 'freebsd' }), /supports Windows/);

  // A platform with no installer: the job fails saying so, and nothing is started
  const { service, calls } = fakeService({ platform: 'freebsd' });
  service.start('codex', 'install');
  await until(() => service.list()[0].state === 'failed');
  assert.match(service.list()[0].message, /supports Windows, macOS and Linux/);
  assert.equal(calls.length, 0, 'no installer is started');
  // Login is not tied to the platform
  service.start('claude', 'login'); await until(() => calls.length === 1);
  service.dispose(); await tick();
});

test('shell installer (macOS / Linux): what is started for each provider', async () => {
  const managed = process.env.PROMPTCUT_CLI_HOME;
  for (const platform of ['linux', 'darwin']) {
    const { service, calls } = fakeService({ platform });
    const jobs = Object.fromEntries(['claude', 'codex', 'agy'].map(id => [id, service.start(id, 'install')]));
    await until(() => calls.length === 3);
    const by = Object.fromEntries(calls.map(call => [call.child.setupJob.provider, call]));

    for (const [id, shell] of [['claude', 'bash'], ['codex', 'sh'], ['agy', 'bash']]) {
      const { command, args, opts } = by[id];
      assert.equal(command, '/bin/sh');
      assert.equal(args[0], '-c');
      const [, script, name, url, file, interpreter, ...extra] = args;
      assert.equal(name, 'promptcut-install');
      assert.equal(url, installPlanFor(id, { platform }).url);
      assert.equal(file, path.join(managed, 'installers', `${id}-${jobs[id].id}.sh`));
      assert.equal(interpreter, shell);
      // Nothing variable is part of the script text: the address, the file (its path has spaces
      // and an ampersand here) and the arguments are positional parameters
      assert.ok(!script.includes('http') && !script.includes(managed), 'the script text carries no address or path');
      assert.match(script, /exec "\$shell" "\$file" "\$@"/);
      assert.equal(opts.detached, true, 'its own process group, so a cancel stops everything it started');
      assert.equal(opts.stdio[0], 'ignore');
      if (id === 'agy') {
        const stage = path.join(managed, 'installers', `agy-${jobs.agy.id}`);
        assert.deepEqual(extra, ['--dir', stage], 'agy installs into a staging directory');
        assert.equal(opts.env.HOME, path.join(stage, 'home'), 'and gets a throwaway HOME for its shell-profile edits');
        assert.equal(fs.statSync(opts.env.HOME).isDirectory(), true);
      } else {
        assert.deepEqual(extra, []);
        assert.equal(opts.env.HOME, process.env.HOME, `${id} installs into the real home`);
      }
    }
    assert.equal(by.codex.opts.env.CODEX_NON_INTERACTIVE, '1');
    assert.equal(by.codex.opts.env.CODEX_INSTALL_DIR, path.join(managed, 'codex'));
    assert.equal(by.claude.opts.env.CODEX_INSTALL_DIR, undefined);
    service.dispose(); await tick();
  }

  // Windows is unchanged: PowerShell, no process group
  const { service, calls } = fakeService({ platform: 'win32' });
  service.start('agy', 'install'); await until(() => calls.length === 1);
  assert.equal(calls[0].command, 'powershell.exe');
  assert.equal(calls[0].opts.detached, undefined);
  assert.equal(calls[0].opts.env.HOME, process.env.HOME);
  service.dispose(); await tick();
});

test('spawn error is reported, and retry creates a fresh job', async () => {
  const { service, calls } = fakeService();
  const first = service.start('codex', 'install');
  calls[0].child.emit('error', new Error('ENOENT'));
  await until(() => service.list()[0].state === 'failed');
  assert.match(service.list()[0].message, /ENOENT/);
  assert.notEqual(service.start('codex', 'install').id, first.id);
  service.dispose(); await tick();
});

test('exit zero is insufficient without successful binary verification', async () => {
  const { service, calls } = fakeService({ verifyInstall: async () => { throw new Error('binary missing'); } });
  service.start('agy', 'install'); calls[0].child.emit('close', 0);
  await until(() => service.list()[0].state === 'failed');
  assert.match(service.list()[0].message, /binary missing/);
});

test('login URL survives split chunks; raw output is never returned', async () => {
  const { service, calls } = fakeService();
  service.start('codex', 'login'); await until(() => calls.length === 1);
  calls[0].child.stderr.write('secret-token-value\nhttps://auth.');
  calls[0].child.stderr.write('openai.com/oauth/authorize?state=example\n');
  assert.equal(service.list()[0].url, 'https://auth.openai.com/oauth/authorize?state=example');
  assert.ok(!JSON.stringify(service.list()).includes('secret-token-value'));
  calls[0].child.emit('close', 0);
  await until(() => service.list()[0].state === 'succeeded');
  assert.equal(service.list()[0].url, undefined);
});

test('login is not marked successful without verified authentication', async () => {
  const { service, calls } = fakeService({ verifyAuth: async () => ({ loggedIn: false }) });
  service.start('claude', 'login'); await until(() => calls.length === 1);
  calls[0].child.emit('close', 0);
  await until(() => service.list()[0].state === 'failed');
});

test('Antigravity login uses a hidden ConPTY helper, never a visible shell', async () => {
  const { service, calls } = fakeService();
  service.start('agy', 'login'); await until(() => calls.length === 1);
  assert.equal(calls[0].command, process.execPath);
  assert.ok(calls[0].args[0].endsWith('agy-login.mjs'));
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.detached, undefined);
  calls[0].child.emit('close', 0);
  await until(() => service.list()[0].state === 'succeeded');
});

test('timeout stops the child and makes the operation retryable', async () => {
  const { service, calls } = fakeService({ timeoutMs: 30 });
  service.start('agy', 'install');
  await until(() => service.list()[0].state === 'failed');
  assert.equal(calls[0].child.killed, true);
  assert.match(service.list()[0].message, /timed out/);
});

test('cancel waits for child exit before allowing retry', async () => {
  const { service, calls } = fakeService();
  const first = service.start('codex', 'install'); service.cancel('codex');
  assert.equal(service.start('codex', 'install').id, first.id);
  await until(() => service.list()[0].state === 'failed');
  assert.equal(calls[0].child.killed, true);
});

test('rejects arbitrary providers and untrusted login URL hosts', () => {
  const { service } = fakeService();
  assert.throws(() => service.start('__proto__', 'install'));
  assert.throws(() => service.start('codex & whoami', 'login'));
  assert.equal(authUrlFrom('https://auth.openai.com.attacker.test/login', 'codex'), undefined);
  assert.equal(authUrlFrom('https://user:pass@auth.openai.com/login', 'codex'), undefined);
});

test('Codex auth accepts status on stderr (actual child process)', { skip: process.platform !== 'win32' }, async () => {
  const appdata = path.join(root, 'roaming');
  const bin = path.join(appdata, 'npm'); const pkg = path.join(bin, 'node_modules', '@openai', 'codex');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex.cmd'), '@echo off');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { codex: 'cli.cjs' } }));
  fs.writeFileSync(path.join(pkg, 'cli.cjs'), 'console.error("Logged in using ChatGPT")');
  const before = { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA };
  process.env.APPDATA = appdata; process.env.LOCALAPPDATA = path.join(root, 'local');
  try { assert.equal((await probeAuth('codex', { refresh: true })).loggedIn, true); }
  finally { for (const [k,v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
});

test('Codex Desktop under Programs\ is excluded too, not just the where.exe hit', () => {
  // This path was previously in the candidate table and returned directly as a valid CLI, while
  // the exclusion was only written in the where.exe branch: hitting the candidate table returns
  // immediately, so that exclusion was never reached for it.
  const local = path.join(root, 'LocalAppData-programs');
  const desktop = path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
  fs.mkdirSync(path.dirname(desktop), { recursive: true }); fs.writeFileSync(desktop, '');
  const result = resolveCli('codex', {
    env: { LOCALAPPDATA: local }, home: path.join(root, 'home'), root: path.join(root, 'managed-missing'), platform: 'win32',
    lookup: () => desktop,
  });
  assert.equal(result, 'codex');
});

// ---- Paste authorization code: login task connects standard input (user custom request, 2026-10-21) ----
// The string below is an arbitrary placeholder value made up for testing, not any real authorization code.
const FAKE_CODE = 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA_-.~#c3RhdGUtc3RhdGUtc3RhdGU9';

test('only Claude login gets a stdin pipe; other logins and installs keep stdin ignored', async () => {
  const { service, calls } = fakeService();
  service.start('claude', 'login'); service.start('codex', 'login'); service.start('agy', 'login');
  await until(() => calls.length === 3);
  const byProvider = new Map(calls.map(c => [c.child.setupJob.provider, c]));
  assert.equal(byProvider.get('claude').opts.stdio[0], 'pipe');
  assert.equal(byProvider.get('codex').opts.stdio[0], 'ignore');
  assert.equal(byProvider.get('agy').opts.stdio[0], 'ignore');
  for (const c of calls) assert.equal(c.opts.windowsHide, true);
  service.dispose(); await tick();
});

test('install jobs never get a stdin pipe', async () => {
  const { service, calls } = fakeService();
  service.start('claude', 'install'); await until(() => calls.length === 1);
  assert.equal(calls[0].opts.stdio[0], 'ignore');
  assert.equal(service.list()[0].acceptsCode, undefined);
  service.dispose(); await tick();
});

test('submitted code reaches the login process stdin as one line and is not exposed anywhere', async () => {
  const { service, calls } = fakeService();
  service.start('claude', 'login'); await until(() => calls.length === 1);
  const child = calls[0].child;
  assert.equal(service.list()[0].acceptsCode, true);
  const seen = [];
  const spies = ['log', 'info', 'warn', 'error', 'debug'].map(name => { const orig = console[name]; console[name] = (...a) => seen.push(a.join(' ')); return [name, orig]; });
  const origWrite = process.stdout.write; process.stdout.write = (chunk) => { seen.push(String(chunk)); return true; };
  let view;
  try {
    view = service.submitCode('claude', '  ' + FAKE_CODE + '\n');
    // When the CLI echoes the code or writes it into an error, it must not leak through external task fields.
    child.stdout.write('Paste code here if prompted > ' + FAKE_CODE + '\n');
    child.stderr.write('code ' + FAKE_CODE + ' rejected\n');
    await tick();
  } finally {
    process.stdout.write = origWrite;
    for (const [name, orig] of spies) console[name] = orig;
  }
  assert.equal(child.stdin.written, FAKE_CODE + '\n');
  assert.ok(!JSON.stringify(view).includes(FAKE_CODE));
  assert.ok(!JSON.stringify(service.list()).includes(FAKE_CODE));
  assert.ok(!seen.join('\n').includes(FAKE_CODE), 'the code must not be logged');
  service.dispose(); await tick();
});

test('malformed codes are refused before anything is written to the child', async () => {
  const { service, calls } = fakeService();
  service.start('claude', 'login'); await until(() => calls.length === 1);
  const bad = [
    '', '   ', 'short', 'a'.repeat(15), 'a'.repeat(513),
    FAKE_CODE.slice(0, 20) + ' ' + FAKE_CODE.slice(20),   // Spaces in the middle
    FAKE_CODE.slice(0, 20) + '\n' + 'calc.exe',            // Multiple lines: the second line becomes command-line input
    FAKE_CODE.slice(0, 20) + '\r\n' + FAKE_CODE.slice(20),
    FAKE_CODE + '"; whoami; "', FAKE_CODE + '&& dir', FAKE_CODE + '\x00', FAKE_CODE + '\x1b[31m',
    '密'.repeat(20), undefined, null, 12345678901234567890, { toString: () => FAKE_CODE }, [FAKE_CODE],
  ];
  for (const code of bad) {
    let message = '';
    assert.throws(() => service.submitCode('claude', code), error => { message = error.message; return /Invalid authorization code format/.test(message); });
    assert.ok(!message.includes(FAKE_CODE.slice(0, 20)), 'the error must not echo the input');
  }
  assert.equal(calls[0].child.stdin.written, '');
  assert.equal(normalizeAuthCode('  ' + FAKE_CODE + '  '), FAKE_CODE);
  service.dispose(); await tick();
});

test('code is refused when no login job is waiting for it', async () => {
  const { service, calls } = fakeService();
  assert.throws(() => service.submitCode('claude', FAKE_CODE), /No login task is currently waiting for an authorization code/);
  assert.throws(() => service.submitCode('__proto__', FAKE_CODE), /No login task is currently waiting for an authorization code/);
  service.start('codex', 'login'); await until(() => calls.length === 1);
  assert.throws(() => service.submitCode('codex', FAKE_CODE), /No login task is currently waiting for an authorization code/, 'codex login has no stdin pipe');
  service.start('claude', 'install'); await until(() => calls.length === 2);
  assert.throws(() => service.submitCode('claude', FAKE_CODE), /No login task is currently waiting for an authorization code/, 'install jobs never accept a code');
  calls[1].child.emit('close', 0);
  await until(() => service.list().find(j => j.provider === 'claude').state === 'succeeded');
  service.start('claude', 'login'); await until(() => calls.length === 3);
  service.cancel('claude');
  assert.throws(() => service.submitCode('claude', FAKE_CODE), /No login task is currently waiting for an authorization code/, 'a cancelled login no longer accepts a code');
  await until(() => service.list().find(j => j.provider === 'claude').state === 'failed');
  service.dispose(); await tick();
});

test('stdin is closed when the login finishes, fails, times out, is cancelled, or cannot start', async () => {
  for (const how of ['success', 'failure', 'timeout', 'cancel', 'error']) {
    const { service, calls } = fakeService(how === 'timeout' ? { timeoutMs: 30 } : {});
    service.start('claude', 'login'); await until(() => calls.length === 1);
    const { child } = calls[0];
    assert.equal(child.stdin.destroyed, false, how);
    if (how === 'success') child.emit('close', 0);
    else if (how === 'failure') child.emit('close', 1);
    else if (how === 'cancel') service.cancel('claude');
    else if (how === 'error') child.emit('error', new Error('boom'));
    await until(() => service.list()[0].state !== 'running');
    assert.equal(child.stdin.destroyed, true, how + ': stdin destroyed');
    assert.equal(service.list()[0].acceptsCode, false, how + ': no longer accepts a code');
    assert.throws(() => service.submitCode('claude', FAKE_CODE), /No login task is currently waiting for an authorization code/, how);
    service.dispose(); await tick();
  }
});

test('dispose closes the stdin of a running login too', async () => {
  const { service, calls } = fakeService();
  service.start('claude', 'login'); await until(() => calls.length === 1);
  service.dispose();
  await until(() => service.list()[0].state !== 'running');
  assert.equal(calls[0].child.stdin.destroyed, true);
});

test('a child that exits early does not crash the service when a code is written (EPIPE)', async () => {
  const { service, calls } = fakeService();
  service.start('claude', 'login'); await until(() => calls.length === 1);
  calls[0].child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  service.submitCode('claude', FAKE_CODE);
  calls[0].child.emit('close', 0);
  await until(() => service.list()[0].state === 'succeeded');
});

test('code submissions per login are capped', async () => {
  const { service, calls } = fakeService();
  service.start('claude', 'login'); await until(() => calls.length === 1);
  for (let i = 0; i < 5; i++) service.submitCode('claude', FAKE_CODE);
  assert.throws(() => service.submitCode('claude', FAKE_CODE), /Too many authorization code submissions/);
  assert.equal(calls[0].child.stdin.written, (FAKE_CODE + '\n').repeat(5));
  service.dispose(); await tick();
});

test('a retried login starts with a clean submission count and a fresh stdin', async () => {
  const { service, calls } = fakeService();
  service.start('claude', 'login'); await until(() => calls.length === 1);
  for (let i = 0; i < 5; i++) service.submitCode('claude', FAKE_CODE);
  calls[0].child.emit('close', 1);
  await until(() => service.list()[0].state === 'failed');
  service.start('claude', 'login'); await until(() => calls.length === 2);
  service.submitCode('claude', FAKE_CODE);
  assert.equal(calls[1].child.stdin.written, FAKE_CODE + '\n');
  service.dispose(); await tick();
});

test('real child process: the pasted code arrives on its stdin, and an unfinished login ends when stdin closes', async () => {
  // Actually spawns a Node process as the "login command": reads one line from standard input,
  // and exits with 0 only if it matches the expected value.
  const script = `
    process.stdout.write('Paste code here if prompted > ');
    let data = '';
    process.stdin.on('data', c => { data += c; if (data.includes(String.fromCharCode(10))) process.exit(data.trim() === process.env.EXPECT_CODE ? 0 : 3); });
    process.stdin.on('end', () => process.exit(4));
  `;
  const real = (env) => createSetupService({
    launch: (_cmd, _args, opts) => spawn(process.execPath, ['-e', script], { ...opts, env: { ...process.env, ...env } }),
    verifyVersion: async () => {}, verifyAuth: async () => ({ loggedIn: true }),
  });
  const ok = real({ EXPECT_CODE: FAKE_CODE });
  ok.start('claude', 'login');
  await until(() => ok.list()[0]?.acceptsCode === true);
  ok.submitCode('claude', FAKE_CODE);
  await until(() => ok.list()[0].state !== 'running'); assert.equal(ok.list()[0].state, 'succeeded', ok.list()[0].message);
  assert.equal(ok.list()[0].acceptsCode, false);

  // Invalid code: process exits with 3, task fails, and the failure message received by the UI
  // contains no code
  const wrong = real({ EXPECT_CODE: 'something-else-entirely' });
  wrong.start('claude', 'login');
  await until(() => wrong.list()[0]?.acceptsCode === true);
  wrong.submitCode('claude', FAKE_CODE);
  await until(() => wrong.list()[0].state === 'failed');
  assert.ok(!JSON.stringify(wrong.list()).includes(FAKE_CODE));

  // Cancellation: standard input is closed along with the task, leaving no lingering process
  const cancelled = real({ EXPECT_CODE: FAKE_CODE });
  cancelled.start('claude', 'login');
  await until(() => cancelled.list()[0]?.acceptsCode === true);
  cancelled.cancel('claude');
  await until(() => cancelled.list()[0].state === 'failed');
});

// ---------------------------------------------------------------------------------------------
// The shell wrapper for real (macOS / Linux): /bin/sh, curl or wget, a process group. The
// "vendor installers" are scripts this test serves from its own HTTP server; no vendor is contacted.

const hasProgram = name => { try { execFileSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore' }); return true; } catch { return false; } };
const SHELL_TESTS_SKIPPED = process.platform === 'win32' ? 'the shell installer is for macOS and Linux'
  : !(hasProgram('curl') || hasProgram('wget')) ? 'neither curl nor wget is installed' : false;

/** Serves installer scripts by path; `failFirst` paths answer 500 once before serving */
async function installerServer(t, scripts, { failFirst = [] } = {}) {
  const http = await import('node:http');
  const hits = {};
  const server = http.createServer((req, res) => {
    hits[req.url] = (hits[req.url] || 0) + 1;
    if (failFirst.includes(req.url) && hits[req.url] === 1) { res.statusCode = 500; res.end('try again'); return; }
    if (!Object.hasOwn(scripts, req.url)) { res.statusCode = 404; res.end(); return; }
    res.setHeader('content-type', 'text/x-sh');
    res.end(scripts[req.url]);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return { origin: `http://127.0.0.1:${server.address().port}`, hits };
}
/** A service with the real `launch` whose installers come from `origin`; verification runs the installed file */
function realShellService(origin, paths, options = {}) {
  return createSetupService({
    platform: process.platform,
    planFor: (id) => ({ id, label: id, url: origin + paths[id], script: 'sh', shell: id === 'codex' ? 'sh' : 'bash', command: 'test' }),
    verifyAuth: async () => ({ loggedIn: true }), timeoutMs: 20_000, ...options,
  });
}
const settled = async (service, provider) => { for (let i = 0; i < 800; i++) { const job = service.list().find(j => j.provider === provider); if (job.state !== 'running') return job; await tick(); } assert.fail('the install job did not finish'); };
const fakeBinary = version => `#!/bin/sh\necho "${version}"\n`;

test('shell installer, real run: downloads (with a retry), installs codex into the managed directory and verifies it', { skip: SHELL_TESTS_SKIPPED }, async (t) => {
  const managed = process.env.PROMPTCUT_CLI_HOME;
  const record = path.join(root, 'codex-run.txt');
  const { origin, hits } = await installerServer(t, {
    // What the vendor's script does with the two variables it is given, reduced to its effect
    '/codex/install.sh': `#!/bin/sh\nset -e\n[ "$CODEX_NON_INTERACTIVE" = "1" ]\nmkdir -p "$CODEX_INSTALL_DIR"\ncat > "$CODEX_INSTALL_DIR/codex" <<'BIN'\n${fakeBinary('codex-cli 9.9.9')}BIN\nchmod +x "$CODEX_INSTALL_DIR/codex"\nprintf '%s|%s' "$#" "$0" > '${record}'\necho "installed codex"\n`,
  }, { failFirst: ['/codex/install.sh'] });
  const service = realShellService(origin, { codex: '/codex/install.sh' });
  const started = service.start('codex', 'install');
  const job = await settled(service, 'codex');
  assert.equal(job.state, 'succeeded', job.message);
  assert.equal(hits['/codex/install.sh'], 2, 'the first download failed and was retried');
  const installed = path.join(managed, 'codex', 'codex');
  assert.equal(execFileSync(installed, ['--version'], { encoding: 'utf8' }).trim(), 'codex-cli 9.9.9');
  assert.equal(resolveCli('codex'), installed, 'and the CLI lookup finds it there');
  const downloaded = path.join(managed, 'installers', `codex-${started.id}.sh`);
  assert.equal(fs.readFileSync(record, 'utf8'), `0|${downloaded}`, 'run as a file, with no extra arguments');
  assert.equal(fs.existsSync(downloaded), false, 'the downloaded installer is deleted afterwards');
  assert.match(job.logs.join(''), /installed codex/);
  service.dispose(); await tick();
});

test('shell installer, real run: agy goes through a staging directory with its own HOME, then into the managed directory', { skip: SHELL_TESTS_SKIPPED }, async (t) => {
  const managed = process.env.PROMPTCUT_CLI_HOME;
  const record = path.join(root, 'agy-run.txt');
  const { origin } = await installerServer(t, {
    // Like the vendor's: takes --dir, writes the binary there, then edits the shell profile in $HOME
    '/cli/install.sh': `#!/bin/bash\nset -euo pipefail\n[ "$1" = "--dir" ]\ndir="$2"\nmkdir -p "$dir"\ncat > "$dir/agy" <<'BIN'\n${fakeBinary('agy 1.2.3')}BIN\nchmod +x "$dir/agy"\necho "export PATH=$dir:\\$PATH" >> "$HOME/.bashrc"\nprintf '%s\\n%s\\n' "$HOME" "$dir" > '${record}'\n`,
  });
  // A broken binary already in the managed directory: the vendor's installer would skip it, the staged install replaces it
  fs.mkdirSync(path.join(managed, 'agy'), { recursive: true });
  fs.writeFileSync(path.join(managed, 'agy', 'agy'), 'broken', { mode: 0o755 });
  const realProfile = path.join(process.env.HOME ?? root, '.bashrc');
  const profileBefore = fs.existsSync(realProfile) ? fs.readFileSync(realProfile, 'utf8') : null;

  const service = realShellService(origin, { agy: '/cli/install.sh' });
  const started = service.start('agy', 'install');
  const job = await settled(service, 'agy');
  assert.equal(job.state, 'succeeded', job.message);
  const stage = path.join(managed, 'installers', `agy-${started.id}`);
  assert.deepEqual(fs.readFileSync(record, 'utf8').trim().split('\n'), [path.join(stage, 'home'), stage], 'the installer saw the throwaway HOME and the staging directory');
  assert.equal(fs.existsSync(stage), false, 'the staging directory, with that HOME and its profile edits, is gone');
  assert.equal(execFileSync(path.join(managed, 'agy', 'agy'), ['--version'], { encoding: 'utf8' }).trim(), 'agy 1.2.3', 'the managed binary was replaced and is executable');
  assert.equal(fs.existsSync(realProfile) ? fs.readFileSync(realProfile, 'utf8') : null, profileBefore, 'the real shell profile is untouched');
  service.dispose(); await tick();
});

test('shell installer, real run: a failing installer and a missing one are reported with what they printed', { skip: SHELL_TESTS_SKIPPED }, async (t) => {
  const { origin, hits } = await installerServer(t, { '/bad/install.sh': '#!/bin/sh\necho "disk full" >&2\nexit 3\n' });
  const service = realShellService(origin, { codex: '/bad/install.sh', claude: '/missing/install.sh' });
  service.start('codex', 'install');
  const failed = await settled(service, 'codex');
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /Installer exited \(3\)[\s\S]*disk full/);

  // 404 three times (two seconds apart), then give up
  service.start('claude', 'install');
  const missing = await settled(service, 'claude');
  assert.equal(missing.state, 'failed');
  assert.equal(hits['/missing/install.sh'], 3);
  assert.match(missing.message, /Could not download/);
  service.dispose(); await tick();
});

test('shell installer, real run: cancelling stops the installer and everything it started', { skip: SHELL_TESTS_SKIPPED }, async (t) => {
  const pidFile = path.join(root, 'installer-child.pid');
  const { origin } = await installerServer(t, { '/slow/install.sh': `#!/bin/sh\nsleep 300 &\necho $! > '${pidFile}'\nwait\n` });
  const service = realShellService(origin, { codex: '/slow/install.sh' });
  service.start('codex', 'install');
  await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim());
  const child = Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => { try { process.kill(child, 'SIGKILL'); } catch { /* Already gone, as it should be */ } });
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.equal(alive(child), true);
  service.cancel('codex');
  const job = await settled(service, 'codex');
  assert.equal(job.state, 'failed');
  assert.match(job.message, /Canceled/);
  await until(() => !alive(child));
  service.dispose(); await tick();
});
