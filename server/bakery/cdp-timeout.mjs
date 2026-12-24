/**
 * Bounded timeout wrappers for Chrome DevTools Protocol (CDP) `beginFrame` / screenshot calls
 * and browser shutdown (`browser.close()`).
 *
 * # Why this exists (PromptCut_Community #61)
 *
 * In headless Chrome, a screenshot CDP call (`HeadlessExperimental.beginFrame({ screenshot })` /
 * `Page.captureScreenshot`) can occasionally fail to return a response even while page evaluation
 * succeeded, leaving an unbounded `await client.send(...)` hanging indefinitely and stalling
 * FFmpeg / export jobs forever. Worse, once CDP is wedged, `browser.close()` itself can hang
 * waiting on CDP `Browser.close` unless raced against a short bounded timer with a forced process
 * kill fallback.
 *
 * Every timer created here is unreffed and cleared in `finally` so no stray handles remain on the
 * event loop.
 */
import { spawn } from 'node:child_process';

/** Default per-call upper bound for CDP screenshot / compositor ticks (ms). */
export const DEFAULT_SCREENSHOT_TIMEOUT_MS = 20_000;

/** Default upper bound for graceful `browser.close()` before force-killing Chrome (ms). */
export const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

function positiveMs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Resolves the active CDP screenshot / beginFrame timeout in milliseconds.
 * Precedence: explicit `opts.screenshotTimeoutMs` > `bakery.screenshotTimeoutMs` >
 * `PROMPTCUT_SCREENSHOT_TIMEOUT_MS` env > `DEFAULT_SCREENSHOT_TIMEOUT_MS`.
 */
export function resolveScreenshotTimeoutMs(opts = null, bakery = null, env = process.env) {
  return positiveMs(opts?.screenshotTimeoutMs)
    ?? positiveMs(bakery?.screenshotTimeoutMs)
    ?? positiveMs(env?.PROMPTCUT_SCREENSHOT_TIMEOUT_MS)
    ?? DEFAULT_SCREENSHOT_TIMEOUT_MS;
}

/**
 * Resolves the bounded `browser.close()` timeout in milliseconds.
 */
export function resolveCloseTimeoutMs(opts = null, env = process.env) {
  return positiveMs(opts?.closeTimeoutMs)
    ?? positiveMs(env?.PROMPTCUT_BROWSER_CLOSE_TIMEOUT_MS)
    ?? DEFAULT_CLOSE_TIMEOUT_MS;
}

/**
 * Builds a structured screenshot timeout error. Callers set `browserLost: true` when retries are
 * exhausted or the CDP transport itself stopped responding so `retryOnBrowserLoss` can restart the
 * shard in a fresh Chrome process.
 */
export function screenshotTimeoutError(timeoutMs, label = 'Chrome screenshot', { browserLost = false, detail = '' } = {}) {
  const suffix = detail ? ` (${detail})` : '';
  return Object.assign(
    new Error(`${label} timed out after ${timeoutMs}ms${suffix}`),
    {
      code: 'SCREENSHOT_TIMEOUT',
      timeoutMs,
      ...(browserLost ? { browserLost: true } : {}),
    },
  );
}

/**
 * Runs a CDP call (promise or thunk returning a promise) under a strict timeout and optional
 * `AbortSignal`. Always clears the timer and detaches the abort listener in `finally`, and
 * attaches a no-op rejection handler on the underlying promise so late rejections after a timeout
 * never surface as unhandled rejections.
 */
export async function withCdpTimeout(promiseOrFn, timeoutMs, { signal, label = 'Chrome screenshot', browserLost = false } = {}) {
  const cancelled = () => Object.assign(new Error('Frame request cancelled'), { cancelled: true });
  if (signal?.aborted) throw cancelled();
  const limit = positiveMs(timeoutMs) ?? DEFAULT_SCREENSHOT_TIMEOUT_MS;
  const work = Promise.resolve().then(() => (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn));
  // If the timeout or abort settles first, the original CDP call may reject later when the browser
  // is killed; suppress unhandledRejection without swallowing it when `work` settles first.
  work.catch(() => {});

  let timer = null;
  let onAbort = null;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(screenshotTimeoutError(limit, label, { browserLost })), limit);
      timer.unref?.();
      if (signal) {
        onAbort = () => reject(cancelled());
        signal.addEventListener('abort', onAbort, { once: true });
      }
      work.then(resolve, reject);
    });
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Force-kills a Chrome child process tree if it has not exited yet.
 */
export function forceKillBrowserProcess(browser, { platform = process.platform, kill = null } = {}) {
  const proc = browser?.process?.();
  if (!proc) return false;
  if (proc.exitCode !== null && proc.exitCode !== undefined) return false;
  if (proc.signalCode) return false;
  if (typeof kill === 'function') {
    kill(proc);
    return true;
  }
  if (platform === 'win32' && proc.pid) {
    try {
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      /* Fall through to proc.kill */
    }
  }
  try {
    proc.kill('SIGKILL');
    return true;
  } catch {
    return false;
  }
}

/**
 * Closes a Puppeteer browser with a bounded timeout. If CDP is wedged and `browser.close()` does
 * not settle within `timeoutMs` (or throws), force-kills `browser.process()` so callers never hang
 * indefinitely waiting on a dead/stuck DevTools socket.
 */
export async function closeBrowserBounded(browser, { timeoutMs = resolveCloseTimeoutMs(), platform = process.platform, kill = null } = {}) {
  if (!browser) return;
  const limit = positiveMs(timeoutMs) ?? DEFAULT_CLOSE_TIMEOUT_MS;
  let closePromise;
  try {
    closePromise = Promise.resolve(browser.close?.());
  } catch {
    forceKillBrowserProcess(browser, { platform, kill });
    return;
  }
  closePromise.catch(() => {});

  let timer = null;
  let timedOut = false;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, limit);
      timer.unref?.();
      closePromise.then(resolve, reject);
    });
  } catch {
    forceKillBrowserProcess(browser, { platform, kill });
    return;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  if (timedOut) {
    forceKillBrowserProcess(browser, { platform, kill });
  }
}
