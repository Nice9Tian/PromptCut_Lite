import { execFileSync, spawn } from 'node:child_process';
import { resolveCli, cliCommand, cliEnv } from './cli-runtime.mjs';
import { tr } from '../lib/i18n.mjs';

export const resolveExe = resolveCli;

/**
 * Detect CLI version. Global npm installs produce .cmd wrappers, while Node due to security
 * restrictions does not allow execFile to execute .cmd/.bat directly (either shell: true, or invoke
 * cmd.exe manually): without this workaround, a CLI installed via the "Install" button would
 * constantly be deemed "not installed".
 * Returns version string; throws if it cannot run, recorded into note by the caller.
 */
export function probeVersion(exePath, args = ['--version']) {
  const opts = { timeout: 15000, encoding: 'utf8', windowsHide: true, env: cliEnv(), stdio: ['ignore', 'pipe', 'pipe'] };
  const invocation = cliCommand(exePath, args);
  return execFileSync(invocation.command, invocation.args, opts);
}

export function lineSplitter(onLine) {
  let buffer = '';
  return (chunk) => {
    buffer += chunk.toString('utf8');
    let i = 0;
    while ((i = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
    }
  };
}

export function truncate(s, maxLength) {
  if (typeof s !== 'string') return s;
  return s.length > maxLength ? s.slice(0, maxLength) + '...' : s;
}

export function spawnCli(exePath, args, opts, onEvent, providerName) {
  const safeOnEvent = (ev) => {
    try { onEvent(ev); } catch {}
  };

  const { command: actualCmd, args: actualArgs } = cliCommand(exePath, args);

  const child = spawn(actualCmd, actualArgs, {
    cwd: opts.cwd,
    env: cliEnv(undefined, opts.env || process.env),
    windowsHide: true,
    shell: false
  });

  safeOnEvent({ type: 'status', text: tr("Started {0}", providerName || 'CLI') });

  let stderrBuffer = '';
  let hasDone = false;
  let isAborted = false;
  let closed = false;
  let stopTimer;
  const stopChild = () => {
    if (closed || !child.pid) return;
    if (process.platform === 'win32') {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      killer.on('error', () => { if (!closed) child.kill('SIGKILL'); });
      killer.on('exit', code => { if (code && !closed) child.kill('SIGKILL'); });
    } else child.kill('SIGKILL');
  };

  let resolveDone;
  const donePromise = new Promise(r => { resolveDone = r; });
  let debounceTimer = null;

  const flushStderr = () => {
    if (stderrBuffer) {
      safeOnEvent({ type: 'status', text: truncate(stderrBuffer, 2048) });
      stderrBuffer = '';
    }
  };

  const finish = (ev) => {
    if (hasDone) return;
    hasDone = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    if (ev?.authReason) stderrBuffer = '';
    else flushStderr();
    if (ev && !isAborted) safeOnEvent(ev);
    if (opts.stopOnFinish && !closed) {
      stopChild();
      // The turn event can precede process exit; done waits for actual cleanup.
      stopTimer = setTimeout(stopChild, 2000);
      stopTimer.unref();
    } else resolveDone();
  };

  child.stderr.on('data', (data) => {
    if (hasDone || isAborted) return;
    stderrBuffer += data.toString('utf8');
    if (stderrBuffer.length > 2048) {
       stderrBuffer = truncate(stderrBuffer, 2048);
    }
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
       flushStderr();
    }, 200);
  });

  child.on('close', (code) => {
    closed = true;
    clearTimeout(stopTimer);
    if (hasDone) { resolveDone(); return; }
    if (isAborted) {
      finish();
      return;
    }
    if (code !== 0 && !hasDone) {
      finish({ type: 'error', message: `Process exited with code ${code}.` });
    } else {
      finish();
    }
  });

  child.on('error', (err) => {
      if (!child.pid) closed = true;
      if (!hasDone) finish({ type: 'error', message: `Spawn failed: ${err.message}` });
  });

  let abortTimer;

  const abort = () => {
    if (isAborted || hasDone) return;
    isAborted = true;
    safeOnEvent({ type: 'status', text: tr("Aborted") });

    try { stopChild(); } catch {}

    abortTimer = setTimeout(() => {
      if (!hasDone) {
         if (!opts.stopOnFinish) { hasDone = true; resolveDone(); }
         else stopChild();
      }
    }, 2000);
  };

  const cleanupAbortTimer = () => {
    if (abortTimer) clearTimeout(abortTimer);
  };

  child.on('close', cleanupAbortTimer);
  child.on('error', cleanupAbortTimer);

  return { child, safeOnEvent, finish, abort, donePromise };
}
