import { probeAuth } from './auth.mjs';
import { getClaudeProvider, startRun as startClaude } from './claude.mjs';
import { getAgyProvider, startRun as startAgy } from './agy.mjs';
import { getCodexProvider, startRun as startCodex } from './codex.mjs';

import { cliEnv } from './cli-runtime.mjs';
import { codexAuthState } from './codex-auth-state.mjs';
export { resolveExe, probeVersion, lineSplitter, truncate, spawnCli } from './cli-helpers.mjs';

let providersCache = null;
let providersCacheTime = 0;
let providersCacheKey = '';

export async function listProviders(opts = {}) {
  const now = Date.now();
  const cacheKey = JSON.stringify([cliEnv('codex').CODEX_HOME, codexAuthState().snapshot().revision]);
  if (!opts.refresh && providersCacheKey === cacheKey && providersCache && now - providersCacheTime < 5000) {
    return providersCache;
  }
  // Resolve paths afresh: installers can create launchers without updating this process's PATH.

  const baseProviders = await Promise.all([
    getClaudeProvider(),
    getAgyProvider(),
    getCodexProvider()
  ]);
  
  await Promise.all(baseProviders.map(async (p) => {
    p.auth = p.available ? await probeAuth(p.id, { refresh: !!opts.refresh }) : { loggedIn: false, detail: tr("Please install first") };
  }));

  const providers = [...baseProviders];

  try {
    const mod = await import('./api.mjs');
    const p = await mod.getApiProvider();
    providers.push({ label: tr("Direct API"), ...p, id: 'api' });
  } catch {
    providers.push({
      id: 'api',
      label: tr("Direct API"),
      available: false,
      note: 'api runner missing',
      auth: { loggedIn: false, detail: tr("api runner is not ready yet") }
    });
  }

  const apiEntry = providers.find(p => p.id === 'api');
  if (apiEntry && !apiEntry.auth) {
    try {
      const aiConfig = await import('../lib/ai-config.mjs');
      const cfg = aiConfig.publicConfig();
      apiEntry.auth = {
        loggedIn: cfg.api.apiKey.set,
        detail: cfg.api.apiKey.set ? '' : tr("API key not set yet")
      };
    } catch {
      apiEntry.auth = { loggedIn: false, detail: tr("Failed to get config") };
    }
  }

  // Compose at return time too: invalidation can happen while providers are probing.
  const codex = providers.find(p => p.id === 'codex');
  if (cacheKey !== JSON.stringify([cliEnv('codex').CODEX_HOME, codexAuthState().snapshot().revision]) && codexAuthState().snapshot().state === 'normal') return listProviders({ refresh: true });
  if (codex) codex.auth = codexAuthState().effective(codex.auth);
  if (cacheKey === JSON.stringify([cliEnv('codex').CODEX_HOME, codexAuthState().snapshot().revision])) {
    providersCache = providers;
    providersCacheTime = now;
    providersCacheKey = cacheKey;
  }
  return providersCache;
}

import { startCliLoop } from './cli-loop.mjs';
import { tr } from '../lib/i18n.mjs';

export function startRun(opts) {
  if (opts.provider === 'claude') return startClaude(opts);
  // Review loop runs via agy: launch agy once per role turn (see cli-loop.mjs). Toggle rules are the
  // same as direct API
  if (opts.provider === 'agy' && (opts.reviewLoop ?? !!opts.deepAuto)) return startCliLoop(opts, startAgy);
  if (opts.provider === 'agy') return startAgy(opts);
  if (opts.provider === 'codex') return startCodex(opts);
  if (opts.provider === 'api') {
    let inner = null;
    let aborted = false;
    const done = (async () => {
      let mod;
      try {
        mod = await import('./api.mjs');
      } catch {
        try { opts.onEvent({ type: 'error', message: tr("Direct API is not ready: server/runners/api.mjs is missing or failed to load") }); } catch {}
        return;
      }
      if (aborted) return;
      try {
        inner = mod.startRun(opts);
      } catch (e) {
        try { opts.onEvent({ type: 'error', message: String(e.message) }); } catch {}
        return;
      }
      if (aborted) {
        try { inner.abort(); } catch {}
      }
      try {
        await inner.done;
      } catch (e) {
        try { opts.onEvent({ type: 'error', message: String(e.message) }); } catch {}
      }
    })();
    return {
      abort() {
        aborted = true;
        if (inner) {
          try { inner.abort(); } catch {}
        }
      },
      done
    };
  }
  throw new Error(`Unknown provider: ${opts.provider}`);
}
