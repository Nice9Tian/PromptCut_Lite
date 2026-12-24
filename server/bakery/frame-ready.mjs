import { resolveScreenshotTimeoutMs, withCdpTimeout } from './cdp-timeout.mjs';

/** Keep compositor callbacks moving while async controls/fonts/images load,
 * without advancing the timeline. Never turn a readiness timeout into success.
 */
export async function waitFrameReady(bakery, signal, opts = {}) {
  let done = false, failure;
  const task = bakery.page.evaluate(async () => {
    do {
      await window.__bfSettle?.();
      await window.__pcFrameReady?.();
      // Force layout first so newly mounted text initiates font loading.
      document.documentElement.getBoundingClientRect();
      await document.fonts.ready;
      await Promise.all([...document.images].filter(img => img.getAttribute('src') || img.getAttribute('srcset'))
        .map(img => img.decode().catch(() => {})));
      await window.__bfSettle?.();
      // Finishing one loader can mount another control in the React commit.
    } while ((window.__pcFrameWorkStatus?.().length || 0) > 0 || document.fonts.status !== 'loaded');
  }).catch(e => { failure = e; }).finally(() => { done = true; });
  const start = Date.now();
  const cdpLimit = resolveScreenshotTimeoutMs(opts, bakery);
  while (!done) {
    // Usually the gate completes without an extra tick. Async loaders that
    // depend on rAF must get ticks while their promise is pending.
    let waitTimer;
    try {
      await Promise.race([task, new Promise(resolve => { waitTimer = setTimeout(resolve, 4); waitTimer.unref?.(); })]);
    } finally {
      clearTimeout(waitTimer);
    }
    if (signal?.aborted) throw Object.assign(new Error('Frame request cancelled'), { cancelled: true });
    if (!done) {
      const remaining = 20000 - (Date.now() - start);
      if (remaining <= 0) throw new Error('Controls, fonts or images were not ready within 20 seconds, screenshot stopped');
      await withCdpTimeout(
        () => bakery.beginFrame(),
        Math.max(50, Math.min(cdpLimit, remaining)),
        { signal, label: 'Chrome frame-ready compositor tick', browserLost: true },
      );
    }
  }
  await task;
  if (failure) throw failure;
  await bakery.waitNet?.();
}
