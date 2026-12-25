import type { Plugin, ViteDevServer } from 'vite';
import type { ServerResponse } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { extractGuideSection } from '../pipelines/prompt-tiers.mjs';
import { originOk as guardOriginOk, viaStagePort } from '../lib/http-guard.mjs';
import { isPrerender } from '../lib/render-role.mjs';
import { proxyToPrerender } from '../lib/prerender-client.mjs';
import {
  readEffective, writeCardFile, overridesRoot, overrideFileFor, repoFileForOverride,
  effectiveIsFile, userCardDirEntries, overlayOnlyUserFiles,
  setCardHasher, setCardIdentifier, emitCardSourceChange,
} from '../lib/card-overrides.mjs';
import { createCardSync, isSyncablePath, sourceHash } from '../pipelines/card-sync.mjs';
import { remotionLockSuffix } from '../../shared/remotionLock.mjs';
import { tr } from '../lib/i18n.mjs';
import type { DomNode } from '../pipelines/card-authoring.ts';
import {
  MAX_EDIT_BYTES,
  toRel,
  isEditablePath,
  findCardFile,
  localImports,
  importClosure,
  sharedByCounts,
  hasCardDefObject,
  checkSourceEdit,
  backupBeforeEdit,
  decodeMappings,
  originalPosition,
  formatDomTree,
  EXTRACT_DOM,
  isolateClipForDom,
  MAX_SOURCE_BYTES,
  ID_RE,
  readCatalogSource,
  renderCatalog,
  translateCardSource,
  stripComments,
  reviewCardSource,
  suggestControls,
  checkCardSource,
  checkMonolithCard,
  applyCardPatch,
  MAX_BUNDLED_CARDS,
  installBundledCards,
  createUserCard,
  builtinCardIds,
  installSyncedFile,
  cardSyncKeys,
  cardCodeIdentity,
  createHostCardSync,
  USER_OVERLAY_MODULE,
  resolveOverlayOnly,
  userOverlayModuleCode,
} from '../pipelines/card-authoring.ts';

export type {
  DomNode,
  CardFinding,
  CardCheck,
  CardInstallResult,
  CreateUserCardResult,
  SyncedInstallResult,
  HostCardSync,
} from '../pipelines/card-authoring.ts';

export {
  isEditablePath,
  findCardFile,
  localImports,
  importClosure,
  sharedByCounts,
  hasCardDefObject,
  checkSourceEdit,
  backupBeforeEdit,
  decodeMappings,
  originalPosition,
  formatDomTree,
  isolateClipForDom,
  readCatalogSource,
  renderCatalog,
  translateCardSource,
  stripComments,
  reviewCardSource,
  suggestControls,
  checkCardSource,
  checkMonolithCard,
  applyCardPatch,
  MAX_BUNDLED_CARDS,
  installBundledCards,
  createUserCard,
  builtinCardIds,
  installSyncedFile,
  cardSyncKeys,
  cardCodeIdentity,
  createHostCardSync,
  USER_OVERLAY_MODULE,
  resolveOverlayOnly,
  userOverlayModuleCode,
};

function sendJson(res: ServerResponse, code: number, data: unknown) {
  if (res.headersSent) return;
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

/**
 * Only accept same-origin requests, consistent with AI write endpoints. Uses the same check
 * in http-guard: the prerender process must also allow the origin from the editor side
 * (/api/cards/dom runs on prerender, and the editor page fallback path will connect directly
 * cross-origin); writing separate versions in two places will inevitably lead to discrepancies.
 */
function originOk(req: { headers: Record<string, any> }): boolean {
  return guardOriginOk(req);
}

/**
 * Load hook for card overlay layer (card-overrides.mjs): for cards/parts modified in the installed
 * app, loading yields the overlay layer copy, while original repository files act as read-only base
 * versions. Both editor Vite and prerender Vite mount this plugin, so both see identical copies.
 *
 * Separate plugin with `enforce: 'pre'` (C6.6 field test): loading `?raw` is handled by Vite's own
 * `vite:asset` plugin, which runs before standard plugins. This hook, originally mounted on the
 * main plugin, was never reached for `?raw`: custom card source code in the registry (bundling
 * .proc, source version, identity key) always read the base version; changes in the overlay layer
 * took visual effect, but identity keys never changed, so probes skipped catch-up tests. Moving it
 * to pre runs it before `vite:asset`. The main plugin cannot be switched wholesale to pre: its API
 * middleware must run after the `/api/**` same-origin guard.
 */
function cardOverridesLoader(): Plugin {
  let projectRoot = process.cwd();
  return {
    name: 'promptcut-card-overrides',
    enforce: 'pre',
    configResolved(config) {
      projectRoot = config.root;
    },
    resolveId(source, importer) {
      return resolveOverlayOnly(projectRoot, source, importer);
    },
    load(id) {
      if (!overridesRoot()) return null;
      const file = id.split('?')[0];
      if (!path.isAbsolute(file)) return null;
      if (!id.includes('?') && path.resolve(file) === path.resolve(projectRoot, USER_OVERLAY_MODULE)) return userOverlayModuleCode(projectRoot);
      const o = overrideFileFor(projectRoot, file);
      if (!o || !fs.existsSync(o)) return null;
      this.addWatchFile(o);
      const text = fs.readFileSync(o, 'utf8');
      // `?raw` expects the source string (used by cards/user/index.ts when bundling .proc), not the module
      // itself. If passed as-is, Vite runs TSX source as the JS of this ?raw module. Line endings are
      // normalized to LF (same as `raw-eol.mjs`): source version / identity key does not change with
      // checkout method.
      if (/[?&]raw\b/.test(id)) return `export default ${JSON.stringify(text.replace(/\r\n/g, "\n"))}`;
      return text;
    },
    /*
     * Locks top level as read-only upon loading (remotion-style framework, second of three read-only
     * barriers): for files under user card directory "declared as remotion-style and referencing the
     * framework", appends a call at the end of source code to freeze top-level objects when module loads
     * (runtime half lives in `src/kernel/remotionStyle/lock.ts`, call target is determined by
     * `shared/remotionLock.mjs`). Appended strictly at the end without altering a single character
     * before it, so no new source map is produced (`map: null` = reuse original), keeping `inspect_card_dom`
     * line numbers unaffected. Other files remain strictly as-is: cards created before the framework existed
     * cannot reference it, and built-in cards are not in the user card directory.
     */
    transform(code, id) {
      if (/[?&](raw|url|inline|worker|sharedworker)\b/.test(id)) return null;
      const file = id.split('?')[0];
      if (!/\.tsx?$/.test(file) || !path.isAbsolute(file)) return null;
      const rel = toRel(projectRoot, file);
      if (!rel.startsWith('src/cards/user/')) return null;
      const suffix = remotionLockSuffix(rel, code);
      return suffix ? { code: code + suffix, map: null } : null;
    },
  };
}

export default function vitePluginCards(): Plugin[] {
  return [cardOverridesLoader(), {
    name: 'promptcut-cards',
    configureServer(server: ViteDevServer) {
      const userDir = path.join(server.config.root, 'src', 'cards', 'user');

      /*
       * Card code hash → render cache key (cardCodeHash in card-overrides.mjs).
       * Computed from active contents of "definition file + dependency closure"; any change to card/part
       * source clears entire table, recomputed upon next use.
       */
      const hashCache = new Map<string, string>();
      // Card code identity (c66-host-cards): used by frame pipeline whole-scene key, queue split requires.cardSources, and node cardSourceVersions
      setCardIdentifier((cardId: string) => cardCodeIdentity(server.config.root, cardId));
      setCardHasher((cardId: string) => {
        const hit = hashCache.get(cardId);
        if (hit !== undefined) return hit;
        const root = server.config.root;
        const def = findCardFile(root, cardId);
        let h = '';
        if (def) {
          const sha = crypto.createHash('sha1');
          for (const f of importClosure(root, def)) {
            sha.update(f);
            try { sha.update(readEffective(root, path.join(root, f))); } catch { /* Unreadable files are not included */ }
          }
          h = sha.digest('hex').slice(0, 12);
        }
        hashCache.set(cardId, h);
        return h;
      });
      const isCardSource = (file: string) => {
        const rel = toRel(server.config.root, file);
        return rel.startsWith('src/cards/') || rel.startsWith('src/parts/');
      };
      const onSource = (file: string) => {
        const over = repoFileForOverride(server.config.root, file);
        if (over) {
          // File in overlay layer changed: Vite watches original file, so manually invalidate module and rerun HMR on original file
          for (const m of server.moduleGraph.getModulesByFile(over.split(path.sep).join('/')) ?? []) server.moduleGraph.invalidateModule(m);
          hashCache.clear();
          server.watcher.emit('change', over);
          return;
        }
        if (!isCardSource(file)) return;
        hashCache.clear();
        emitCardSourceChange(file);
      };
      server.watcher.on('change', onSource);
      server.watcher.on('add', onSource);
      server.watcher.on('unlink', onSource);

      /*
       * Manifest of user cards in overlay layer "not in base version" (`src/cards/userOverlay.ts`,
       * generated by cardOverridesLoader): when files are added or removed in user card directory (base
       * version or overlay layer), if manifest changed, reload this module, and HMR bubbles up along user
       * card loading entry to be handled by src/cards/index.ts. If manifest did not change (existing file
       * content modified, or added/removed files are not source code, e.g. ownership table), do not reload:
       * that path is handled per-file by onSource above. The "manifest" is compared by generated module body.
       */
      let overlayListing = overridesRoot() ? userOverlayModuleCode(server.config.root) : '';
      const reloadUserOverlay = () => {
        if (!overridesRoot()) return;
        const next = userOverlayModuleCode(server.config.root);
        if (next === overlayListing) return;
        overlayListing = next;
        const stub = path.join(server.config.root, USER_OVERLAY_MODULE).split(path.sep).join('/');
        for (const m of server.moduleGraph.getModulesByFile(stub) ?? []) {
          server.moduleGraph.invalidateModule(m);
          void server.reloadModule(m).catch(() => { /* Nothing to HMR if page is not open */ });
        }
      };
      const onUserDirSetChange = (file: string) => {
        const repo = repoFileForOverride(server.config.root, file) ?? file;
        if (toRel(server.config.root, repo).startsWith('src/cards/user/')) reloadUserOverlay();
      };
      server.watcher.on('add', onUserDirSetChange);
      server.watcher.on('unlink', onUserDirSetChange);
      const top = overridesRoot();
      if (top) {
        try { fs.mkdirSync(top, { recursive: true }); server.watcher.add(top); } catch { /* Failure to create just means no HMR */ }
      }

      /*
       * Card ownership table: which custom card belongs to which project.
       *
       * Why it is needed: src/cards/user/ is **a global directory**, and index.ts scans the entire
       * directory with import.meta.glob, so previously cards created by an Agent for project A would still
       * appear in list_cards when opening project B. In the user's exact words: "ThreeJS assets leaked to
       * him again from the previous project": that logo-3d-9tian card was made for a specific client;
       * crossing over into someone else's video is both noise and a risk.
       *
       * Why not write into the card file itself: the registry receives the imported CardDef object, not
       * file text, and cannot read comments in the file header. A side table is the most direct approach.
       *
       * Ownership only records "who created it"; **whether to share is another matter** (scope field),
       * because cross-project reuse is sometimes exactly what is wanted (you still want your own brand card
       * in the next video). Default project = not shared; users can change it to shared in the chat panel.
       *
       * Follows the overlay layer just like card files (reads the active copy, writes via writeCardFile):
       * with an overlay layer, not a single file is written to the checkout directory, and the ownership
       * table lives alongside the cards it registers (user cards not originally local also live only in the
       * overlay layer). When not yet in the overlay layer, reads the checkout copy; the first write writes
       * existing entries into the overlay layer together with new ones.
       */
      const scopeFile = path.join(server.config.root, 'src', 'cards', 'user', '_scopes.json');
      type CardScope = { scope: 'project' | 'custom'; projectId?: string; createdAt?: string };
      const readScopes = (): Record<string, CardScope> => {
        try { return JSON.parse(readEffective(server.config.root, scopeFile)); } catch { return {}; }
      };
      const writeScopes = (m: Record<string, CardScope>) => {
        try { writeCardFile(server.config.root, scopeFile, JSON.stringify(m, null, 2)); } catch { /* Write failure should not cause card creation to fail */ }
      };

      /** HMR after writing card file: base version watched by Vite is unchanged when written to overlay layer, so manually invalidate and rerun HMR as if base version changed */
      const afterWrite = (abs: string, written: string | undefined) => {
        if (written && written !== abs) {
          for (const m of server.moduleGraph.getModulesByFile(abs.split(path.sep).join('/')) ?? []) server.moduleGraph.invalidateModule(m);
          server.watcher.emit('change', abs);
          // User cards not originally local written only to overlay layer: update loading entry manifest (userOverlay) without waiting for watcher add
          reloadUserOverlay();
        }
        emitCardSourceChange(abs);
        // Project object has not changed; page must explicitly remeasure this card after HMR lands.
        server.ws.send({ type: 'custom', event: 'pc:card-sync', data: { type: 'changed', key: toRel(server.config.root, abs) } });
      };

      /*
       * ---------------- Card source sync (C6.6 Section 5, server/card-sync.mjs) ----------------
       *
       * The editor process connects to the document service itself; after each save of a card file
       * (edit_card, create_card, install), content.put puts it into the content store of the current
       * project space;
       * In shared projects, content.list / content.watch additionally installs other members' versions
       * according to rules (installSyncedFile, the same path as installing cards when opening .proc);
       * After installation, it hot-updates following the edit_card approach and emits change
       * notifications (render worker discards the standby page, prerender code hash changes accordingly),
       * then tells the page to retest via HMR.
       *
       * Bindings are provided by the page (at the same time as /api/agent/bind, see
       * src/editor/sync/cardSync.ts):
       *   POST /api/cards/sync/bind   { mode: 'local' | 'ticket', projectId?, url?, ticket?, cardIds? }
       *     - local: local project, connects to the local space of local /docservice, upload only
       *       (the sync half is a no-op, cardRev increments as usual);
       *     - ticket: shared project, connects with a page-role connection ticket signed by the page;
       *       tickets expire in two minutes; on reconnect, requests another ticket from the page via HMR
       *       (`pc:card-sync` with { type: 'ticket', reqId, projectId }, returned by the page via
       *       POST /api/cards/sync/ticket);
       *     - account: account cloud project, same rules as ticket, except the ticket is retrieved by
       *       the page via login from the account session API (subprotocol
       *       `promptcut.account.<ticket>`, `server/account-card-link.mjs`), requested anew whenever a new
       *       session is created;
       *       this connection can only be used until the ticket expires (the lifetime of the account
       *       access token); the page includes `expiresAt` when returning the ticket, switching to a new
       *       session before expiration;
       *     - cardIds: cards used in the project; user cards and modified built-in cards (along with
       *       files they use) that do not yet exist on the service will be uploaded.
       *   POST /api/cards/sync/unbind  returns to local space
       *   GET  /api/cards/sync/status  diagnostics: bindings, bookkeeping, recent notifications
       * Before the page binds, it is attached to local space (connected as soon as the editor starts
       * up). The prerender process does not sync.
       */
      const syncEnabled = !isPrerender && process.env.PROMPTCUT_CARD_SYNC !== '0';
      // Bookkeeping follows the overlay layer: in the installed version, the overlay layer is in the
      // data directory (not lost when patches overwrite runtime/app completely); bookkeeping is also
      // stored there so the two match up
      const overTop = overridesRoot();
      const syncDir = overTop ? path.join(path.dirname(overTop), 'card-sync') : path.join(server.config.root, '.pc-work', 'card-sync');
      const editedFile = path.join(syncDir, 'edited.json');
      const readEdited = (): Set<string> => {
        try { return new Set((JSON.parse(fs.readFileSync(editedFile, 'utf8')) as unknown[]).filter((x): x is string => typeof x === 'string')); } catch { return new Set(); }
      };
      /**
       * No overlay layer during development: modified built-in files are recorded here (in the
       * installed version, checking whether it exists in the overlay layer is enough).
       */
      const noteEdited = (rel: string) => {
        if (rel.startsWith('src/cards/user/') || overridesRoot()) return;
        const s = readEdited();
        if (s.has(rel)) return;
        s.add(rel);
        try { fs.mkdirSync(syncDir, { recursive: true }); fs.writeFileSync(editedFile, JSON.stringify([...s].sort(), null, 2), 'utf8'); } catch { /* Failure to record only affects the "has it been modified" check */ }
      };
      /**
       * User card (exists is enough) or modified built-in card / part (present in the overlay layer, or
       * recorded during development).
       */
      const locallyChanged = (rel: string): boolean => {
        const abs = path.join(server.config.root, rel);
        if (rel.startsWith('src/cards/user/')) return fs.existsSync(abs) || !!(overrideFileFor(server.config.root, abs) && fs.existsSync(overrideFileFor(server.config.root, abs)!));
        const o = overrideFileFor(server.config.root, abs);
        if (o && fs.existsSync(o)) return true;
        return readEdited().has(rel);
      };
      const keysForCards = (cardIds: unknown): string[] => cardSyncKeys(server.config.root, cardIds, locallyChanged);
      const syncLog = (event: string, fields: object = {}) => {
        try { console.info('[cards]', event, JSON.stringify(fields)); } catch { console.info('[cards]', event); }
      };
      /**
       * Requests a page-role connection ticket from the page (the page signs it on its own shared
       * project connection).
       */
      let ticketSeq = 0;
      type PageTicket = { ticket: string; expiresAt?: number };
      const ticketWaiters = new Map<string, { resolve: (t: PageTicket) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
      const requestPageTicket = (projectId: string) => new Promise<PageTicket>((resolve, reject) => {
        const reqId = `ct${++ticketSeq}`;
        const timer = setTimeout(() => {
          ticketWaiters.delete(reqId);
          reject(new Error('The page did not return a connection ticket within 10 seconds'));
        }, 10_000);
        ticketWaiters.set(reqId, { resolve, reject, timer });
        server.ws.send({ type: 'custom', event: 'pc:card-sync', data: { type: 'ticket', reqId, projectId } });
      });
      let syncProjectId: string | null = null;
      const cardSync = syncEnabled ? createCardSync({
        stateDir: syncDir,
        files: {
          read: (rel: string) => {
            try { return readEffective(server.config.root, path.join(server.config.root, rel)); } catch { return null; }
          },
          changed: (rel: string) => locallyChanged(rel),
          backup: (rel: string, content: string) => backupBeforeEdit(server.config.root, rel, content),
          install: (rel: string, source: string) => {
            const root = server.config.root;
            const r = installSyncedFile({ root, historyDir: path.join(root, '.pc-work', 'card-history'), rel, source });
            if (r.ok && r.abs && r.status !== 'unchanged') {
              afterWrite(r.abs, r.written);
              if (!rel.startsWith('src/cards/user/')) noteEdited(rel);
              // User cards that did not originally exist locally: recorded under this shared project (included
              // when saving .proc)
              if (r.status === 'written' && r.userCardId) {
                const m = readScopes();
                if (!m[r.userCardId]) {
                  m[r.userCardId] = { scope: 'project', createdAt: new Date().toISOString(), ...(syncProjectId ? { projectId: syncProjectId } : {}) };
                  writeScopes(m);
                }
              }
            }
            return { ok: r.ok, error: r.error };
          },
        },
        notify: (e: object) => {
          try { server.ws.send({ type: 'custom', event: 'pc:card-sync', data: { type: 'notice', notice: e } }); } catch { /* If there is no page, skip it; still visible in the diagnostics endpoint */ }
        },
        log: syncLog,
      }) : null;
      const localDocUrl = () => {
        const port = (server.httpServer?.address() as any)?.port;
        return port ? `ws://127.0.0.1:${port}/docservice` : null;
      };
      const bindLocal = () => {
        const url = localDocUrl();
        if (!cardSync || !url) return;
        syncProjectId = null;
        cardSync.bind({ local: true, url, protocols: () => ['promptcut.v1'] });
      };
      if (cardSync) {
        if (server.httpServer?.listening) bindLocal();
        else server.httpServer?.once('listening', bindLocal);
        server.httpServer?.once('close', () => cardSync.close());
      }
      /** A card file was saved locally: bookkeeping, upload */
      const savedCardFile = (rel: string) => {
        if (!rel.startsWith('src/cards/user/')) noteEdited(rel);
        cardSync?.saved(rel);
      };

      /*
       * The three endpoints bind, unbind, and submit ticket are only for the editor page; code in the
       * stage window (user cards, potentially written by other members) is not allowed to touch them:
       * they determine where the editor process connects using the member's own connection ticket. The
       * stage port is same-origin to the stage window, so `originOk` cannot block it; thus it is blocked
       * separately by checking "whether it came through the stage port".
       */
      const fromStage = (req: any, res: any): boolean => {
        if (!viaStagePort(req)) return false;
        sendJson(res, 403, { ok: false, error: tr("Stage windows cannot call this endpoint") });
        return true;
      };
      server.middlewares.use('/api/cards/sync/bind', (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        if (!originOk(req as any)) return sendJson(res, 403, { ok: false, error: 'Origin rejected' });
        if (fromStage(req, res)) return;
        let body = '';
        req.on('data', (c) => { body += c; if (body.length > 256 * 1024) req.destroy(); });
        req.on('end', () => {
          try {
            if (!cardSync) return sendJson(res, 200, { ok: true, enabled: false });
            JSON.parse(body || '{}');
            bindLocal();
            return sendJson(res, 200, { ok: true, enabled: true, ...cardSync.status(), notices: undefined });
          } catch (e: any) {
            sendJson(res, 400, { ok: false, error: e?.message || String(e) });
          }
        });
      });
      server.middlewares.use('/api/cards/sync/unbind', (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        if (!originOk(req as any)) return sendJson(res, 403, { ok: false, error: 'Origin rejected' });
        if (fromStage(req, res)) return;
        req.resume();
        req.on('end', () => {
          bindLocal();
          sendJson(res, 200, { ok: true });
        });
      });
      server.middlewares.use('/api/cards/sync/ticket', (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        if (!originOk(req as any)) return sendJson(res, 403, { ok: false, error: 'Origin rejected' });
        if (fromStage(req, res)) return;
        let body = '';
        req.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
        req.on('end', () => {
          let data: any = {};
          try { data = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { ok: false, error: 'Request body is not JSON' }); }
          const w = typeof data?.reqId === 'string' ? ticketWaiters.get(data.reqId) : undefined;
          if (!w) return sendJson(res, 404, { ok: false, error: 'Nothing is waiting for this ticket' });
          ticketWaiters.delete(data.reqId);
          clearTimeout(w.timer);
          if (typeof data.ticket === 'string' && data.ticket.length > 0 && data.ticket.length <= 2048) w.resolve({ ticket: data.ticket, ...(Number.isSafeInteger(data.expiresAt) ? { expiresAt: data.expiresAt } : {}) });
          else w.reject(new Error(typeof data.error === 'string' ? `Page failed to sign a ticket: ${data.error}` : 'Ticket returned by the page is invalid'));
          sendJson(res, 200, { ok: true });
        });
      });
      // Clicked "Merge" on a card in "conflict merge": reinstall locally following the source code on my
      // side and upload (`card-sync.mjs` takeMine; page side `src/editor/sync/cardSync.ts`)
      server.middlewares.use('/api/cards/sync/take-mine', (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        if (!originOk(req as any)) return sendJson(res, 403, { ok: false, error: 'Origin rejected' });
        if (fromStage(req, res)) return;
        let body = '';
        req.on('data', (c) => { body += c; if (body.length > MAX_SOURCE_BYTES * 2) req.destroy(); });
        req.on('end', () => {
          let data: any = {};
          try { data = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { ok: false, error: 'Request body is not JSON' }); }
          if (!cardSync) return sendJson(res, 409, { ok: false, error: tr("Card source sync is not enabled") });
          void cardSync.takeMine(String(data?.key ?? ''), data?.source).then((r: { ok: boolean; error?: string }) => sendJson(res, r.ok ? 200 : 400, r));
        });
      });
      server.middlewares.use('/api/cards/sync/status', (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' });
        res.setHeader('Cache-Control', 'no-store');
        sendJson(res, 200, cardSync ? { ok: true, enabled: true, ...cardSync.status() } : { ok: true, enabled: false });
      });

      // GET reads the full table / POST { cardId, scope } modifies a card's tier (used by the two
      // checkboxes in the chat panel)
      server.middlewares.use('/api/cards/scopes', (req, res) => {
        if (req.method === 'GET') return sendJson(res, 200, { ok: true, scopes: readScopes() });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'GET or POST' });
        if (!originOk(req as any)) return sendJson(res, 403, { ok: false, error: 'Origin rejected' });
        let body = '';
        req.on('data', (c) => { body += c; if (body.length > 64 * 1024) req.destroy(); });
        req.on('end', () => {
          try {
            const { cardId, scope, projectId } = JSON.parse(body || '{}');
            if (typeof cardId !== 'string' || (scope !== 'project' && scope !== 'custom')) {
              return sendJson(res, 400, { ok: false, error: 'cardId is required, and scope must be project or custom' });
            }
            const m = readScopes();
            m[cardId] = { ...m[cardId], scope, ...(projectId ? { projectId } : {}) };
            writeScopes(m);
            sendJson(res, 200, { ok: true, scopes: m });
          } catch (e: any) {
            sendJson(res, 400, { ok: false, error: e?.message || String(e) });
          }
        });
      });

      // Card creation rules are fetched on demand via a dedicated endpoint rather than stuffed into the
      // system prompt of every chat:
      // they are only needed when "creating a new card"; keeping them resident would waste thousands of
      // tokens.
      /**
       * Asset files: /catalog/lottie/<name>.json, /catalog/particles/<name>.json.
       * The src of Lottie cards and config of particle cards directly use this URL; both editor preview
       * and the export page fetch from here (same-origin fetch; pauseIfNetworkFetchesPending in the
       * export script will wait for the fetch to complete before advancing virtual time).
       * Only names registered in index.json are allowed; URLs are not used to read other files.
       */
      server.middlewares.use('/catalog', (req, res, next) => {
        const m = /^\/(lottie|particles)\/([A-Za-z0-9-]+)\.json$/.exec((req.url || '').split('?')[0]);
        if (!m) return next();
        const [, kind, name] = m;
        try {
          const index = JSON.parse(fs.readFileSync(new URL(`../catalog/${kind}/index.json`, import.meta.url), 'utf8'));
          if (!index.items.some((it: { name: string }) => it.name === name)) return sendJson(res, 404, { ok: false, error: `The ${kind} asset catalog has no "${name}"` });
          const body = fs.readFileSync(new URL(`../catalog/${kind}/${name}.json`, import.meta.url));
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache');
          res.end(body);
        } catch (e: any) {
          sendJson(res, 500, { ok: false, error: e?.message || String(e) });
        }
      });

      server.middlewares.use('/api/cards/guide', (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' });
        try {
          const urlObj = new URL(req.url || '/', 'http://localhost');
          const section = urlObj.searchParams.get('section') || undefined;
          const guide = fs.readFileSync(new URL('../card-authoring-guide.md', import.meta.url), 'utf-8');
          // Attach the porting catalog: the model only sees existing cards in the library and does not know
          // which MagicUI components have not been ported yet or what they do.
          // The catalog is produced by running the review gate (server/catalog/magicui/index.json); tiers are
          // not hand-written.
          const body = extractGuideSection(guide, section, renderCatalog());
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
          res.end(body);
        } catch (e: any) {
          if (e?.status === 400) return sendJson(res, 400, { ok: false, error: e.message });
          sendJson(res, 500, { ok: false, error: e?.message || String(e) });
        }
      });

      /**
       * Reads back the source code of a card. Built-in cards can also be read since 0.4 (see the header
       * "Agent can read and modify original source code of all cards" for rationale).
       *
       * Without this endpoint, modifying cards was only possible via create_card + overwrite: that was
       * a full rewrite; the model did not have the current version on hand and had to reconstruct from
       * memory, causing unmentioned details to drift each round. Only by reading back first can we
       * speak of "modifying".
       *
       * Returns definition file source code, plus files: card / part files used along the way by this
       * card, each with sharedBy (shared by how many cards).
       * Passing file reads that specific one: source locations marked by inspect_card_dom often land in
       * shared parts or vendor files.
       * If an id is neither a user card nor a registered card, it still falls back to the Magic UI
       * porting catalog (used for "port third-party components").
       */
      server.middlewares.use('/api/cards/source', (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' });
        const q = new URL(req.url || '', 'http://x').searchParams;
        const id = q.get('id') || '';
        const wantFile = q.get('file') || '';
        if (!ID_RE.test(id)) return sendJson(res, 400, { ok: false, error: `Card id "${id}" is invalid.` });
        const root = server.config.root;
        const defFile = findCardFile(root, id);
        if (!defFile) {
          // Not a card → check if it is a MagicUI component in the porting catalog. What is returned is the
          // **upstream original source**,
          // not yet wrapped into CardDef; after receiving it, the model wraps it according to "port
          // third-party components" in the guide and calls create_card with the same id.
          const cat = readCatalogSource(id);
          if (cat) {
            return sendJson(res, 200, {
              ok: true, id, file: cat.entry.file, source: cat.source, lines: cat.source.split('\n').length,
              catalog: true, tier: cat.entry.tier, blockers: cat.entry.blockers, props: cat.entry.props,
              hint: `This is raw source from the Magic UI catalog (MIT), not a card yet. Wrap it as a CardDef, write "Source: https://magicui.design/docs/components/${cat.name}" and MIT in the file header, then create the card with create_card using id "${id}". ${cat.entry.blockers.length ? 'Handle this first:' + cat.entry.blockers.join(', ') : ''}`,
            });
          }
          return sendJson(res, 404, {
            ok: false,
            error: `Cannot find the source of card "${id}". Use list_cards to confirm the id; for components in the Magic UI catalog that have not been ported yet, read them as mu-<name> (see the catalog at the end of card_authoring_guide). Media wrapper cards (lottie-* / particles-*) are generated per asset catalog and have no separate source file; to change how they draw, read the lottie / particles cards.`,
          });
        }
        const closure = importClosure(root, defFile);
        const target = wantFile || defFile;
        if (!closure.includes(target)) {
          return sendJson(res, 400, { ok: false, error: `"${target}" is not in the source files of card ${id}. Readable files: ${closure.join(', ')}` });
        }
        const counts = sharedByCounts(root);
        // Effective content: modified cards in the installed version read the copy from the overlay layer
        // (see card-overrides.mjs)
        const source = readEffective(root, path.join(root, target));
        const builtin = !defFile.startsWith('src/cards/user/');
        sendJson(res, 200, {
          ok: true, id, file: target, source, lines: source.split('\n').length, builtin,
          files: closure.map((f) => ({ file: f, sharedBy: counts.get(f) || 1 })),
          ...(builtin ? { hint: 'This is a built-in card. Change it with edit_card (you can pass file to change the parts / vendor files it uses); files with sharedBy > 1 are shared by several cards, and changing them changes all of them. After editing, check the result with see_frames.' } : {}),
        });
      });

      /**
       * In-place replacement card editing: provide a find segment and a replace segment, modifying only
       * that single location. Works for both user cards and built-in cards; passing file allows modifying
       * part files.
       *
       * Its significance compared to create_card + overwrite is not saving words, but that **unmentioned
       * parts are guaranteed to remain unchanged**.
       * Therefore find must match uniquely: 0 matches indicates the caller holds an outdated version;
       * multiple matches indicates it is unclear which occurrence was intended to be modified: both
       * should error out to ask it to read back source code first, rather than guessing on its behalf.
       *
       * Only the source closure of this card can be modified (definition file + card / part files it
       * uses), and only source / style files.
       * Definition files for user cards go through the same validation as card creation; built-in /
       * shared files go through checkSourceEdit (syntax + no newly added code that does not follow frames
       * + CardDef exports and id must not be touched), backed up to out/card-edits/ before modification.
       */
      server.middlewares.use('/api/cards/edit', async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        if (!req.headers['content-type']?.startsWith('application/json')) {
          return sendJson(res, 415, { ok: false, error: 'JSON required' });
        }
        if (!originOk(req as any)) return sendJson(res, 403, { ok: false, error: 'Origin rejected' });

        let body = '';
        req.on('data', (c) => { body += c; if (body.length > MAX_EDIT_BYTES * 2) req.destroy(); });
        req.on('end', () => {
          try {
            const input = JSON.parse(body || '{}');
            const { id, file, find, replace, replaceAll } = input;
            if (typeof id !== 'string' || typeof find !== 'string' || typeof replace !== 'string') {
              return sendJson(res, 400, { ok: false, error: 'id, find and replace must all be strings' });
            }
            if (!ID_RE.test(id)) return sendJson(res, 400, { ok: false, error: `Card id "${id}" is invalid.` });

            const root = server.config.root;
            const defFile = findCardFile(root, id);
            if (!defFile) {
              return sendJson(res, 404, { ok: false, error: `Cannot find the source of card "${id}". Confirm the id and the editable files with get_card_source first.` });
            }
            const closure = importClosure(root, defFile);
            const target = typeof file === 'string' && file ? file : defFile;
            if (!closure.includes(target) || !isEditablePath(target)) {
              return sendJson(res, 400, { ok: false, error: `"${target}" is not a source file of card ${id} and cannot be changed. Editable files: ${closure.join(', ')}` });
            }

            const abs = path.join(root, target);
            // Modifying the effective copy: in the installed version, the previous modification is in the
            // overlay layer; subsequent modifications must proceed from there, not from the base file
            const before = readEffective(root, abs);
            const patch = applyCardPatch(before, find, replace, replaceAll === true);
            if (!patch.ok) return sendJson(res, 400, { ok: false, error: patch.error });
            const { after, replaced } = patch;

            const isUserDef = target === defFile && defFile.startsWith('src/cards/user/');
            // User card definition files use the same validation as create: in-place replacement can likewise
            // modify files until they fail to compile
            const check = isUserDef ? checkCardSource(id, after, [], { mode: 'author', before }) : checkSourceEdit(target, before, after);
            if (!check.ok) {
              return sendJson(res, 400, { ok: false, error: check.errors.join('\n'), errors: check.errors });
            }

            // B2 (cloud-task.md): user cards are also backed up; recovered from out/card-edits/ when overwritten
            // by sync or corrupted
            const backup = backupBeforeEdit(root, target, before);
            /*
             * Where to write is decided by card-overrides: the installed version writes to the overlay layer
             * (modifications are not lost when patches overwrite runtime/app), while development writes
             * directly to repository files. When writing to the overlay layer, the original file watched by
             * Vite does not change, so it will not hot update on its own:
             * manually invalidate that module, and then run through the same hot update as if "the original
             * file changed" (the load hook will provide the content from the overlay layer).
             */
            const written = writeCardFile(root, abs, after);
            afterWrite(abs, written);
            savedCardFile(target);
            const sharedBy = sharedByCounts(root).get(target) || 1;
            sendJson(res, 200, {
              ok: true,
              id,
              file: target,
              replaced,
              source: after,
              builtin: !defFile.startsWith('src/cards/user/'),
              sharedBy,
              ...(backup ? { backup } : {}),
              hint: sharedBy > 1
                ? `Rewritten and hot-reloaded. This file is shared by ${sharedBy} cards, and all of them will change with it. After editing, check the result with see_frames.`
                : 'Rewritten and hot-reloaded. After editing, check the result with see_frames, then decide whether to keep tuning.',
            });
          } catch (e: any) {
            sendJson(res, 400, { ok: false, error: e?.message || String(e) });
          }
        });
      });

      /*
       * Read-only DOM tree (server side of inspect_card_dom).
       *
       * Uses the same render pipeline as export (server/bakery/) to render this individual clip to the
       * specified frame, samples the tree with collapsed wrapper layers in the page, and uses source maps
       * to map the rendered position of each node back to source line numbers.
       * **Borrows the single bakery from agent lane** (`FramePipeline.runAgentTask`, T1a review #12):
       * queues up together with the `see_frames` agent batch, `/api/cards/layout`, and D3 entity
       * rectangles; only one task drives that page at any given moment;
       * idle shutdown is also centrally managed by the pipeline (cloud-task.md I1: one Chrome, close
       * after 10 minutes idle).
       * Previously, a bakery was kept here separately with its own `domChain`, which opened separate
       * Chrome instances with in-flight `see_frames` without queueing together.
       * Trees for the same moment are cached: when the model "looks down" at a ref, it does not need to
       * rerender. When source code changes, the cache is completely cleared.
       */
      const domTrees = new Map<string, { nodes: DomNode[]; header: string }>();
      const mapCache = new Map<string, number[][][] | null>();
      server.watcher?.on('change', () => { mapCache.clear(); domTrees.clear(); });
      const mapFor = async (urlPath: string) => {
        if (mapCache.has(urlPath)) return mapCache.get(urlPath) ?? null;
        let decoded: number[][][] | null = null;
        try {
          const env = (server as any).environments?.client;
          const r = env?.transformRequest ? await env.transformRequest(urlPath) : await server.transformRequest(urlPath);
          const m = r?.map as any;
          if (m && typeof m.mappings === 'string') decoded = decodeMappings(m.mappings);
        } catch { /* Fall back to the transformed line number if unavailable, and mark it */ }
        mapCache.set(urlPath, decoded);
        return decoded;
      };
      /*
       * Project JSON is kept in memory under a short id for the page to pull, using the same approach as
       * /@export/<id>/project.json in vite-plugin-vision.
       * Not stuffed into the URL: when card props contain long text or data: images, the request line
       * exceeds Node's 16 KB header limit, and the page returns 431 immediately.
       */
      const domProjects = new Map<string, string>();
      server.middlewares.use('/@cards-dom', (req, res, next) => {
        const id = (req.url || '').split('/')[1] || '';
        const body = domProjects.get(id);
        if (!body) return next();
        res.setHeader('Content-Type', 'application/json');
        res.end(body);
      });
      /*
       * FramePipeline of this process (the same instance as `/api/frames/*` and `/api/cards/layout` in
       * vite-plugin-frames).
       * Lazy import: unit tests transpile this file alone into a temporary directory before importing;
       * static import of sibling .ts files would fail to resolve.
       */
      const agentPipeline = async () => {
        const { frameService } = await import('../pipelines/frame-service.mjs');
        const port = (server.httpServer?.address() as any)?.port;
        return frameService(server.config.root, `http://127.0.0.1:${port}`);
      };
      /**
       * `lease`: bakery borrowing function passed in by `runAgentTask`; bakery return and idle shutdown
       * are both managed by pipeline.
       */
      const renderDomTree = async (origin: string, isoProject: any, frame: number, lease: (project: any, opts?: { asIs?: boolean }) => Promise<any>): Promise<DomNode[]> => {
        const pid = crypto.randomBytes(8).toString('hex');
        domProjects.clear(); // Only renders one at a time (queued in agent lane); the previous one is no longer needed
        domProjects.set(pid, JSON.stringify(isoProject));
        const url = `${origin}/?export=1&timeline=/@cards-dom/${pid}/project.json`;
        const mod = await import(pathToFileURL(path.join(server.config.root, 'server', 'bakery', 'index.mjs')).href);
        // `asIs`: resets to the DOM page immediately without needing to reset by project first. `project`
        // must be the object here (`acquire` reads `project.width` during cold start) and cannot be
        // retrieved as a string from `domProjects` (cloud-task.md I1).
        const bakery = await lease(isoProject, { asIs: true });
        await bakery.reset(null, url);
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-dom-'));
        try {
          await mod.bakeFrames(bakery, { out: tmp, targetFrames: [frame], format: 'jpeg', quality: 40 });
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
        const nodes: DomNode[] = await bakery.page.evaluate(EXTRACT_DOM);
        for (const n of nodes) {
          if (!n.site) continue;
          const dec = await mapFor(n.site.path);
          const o = dec ? originalPosition(dec, n.site.line, n.site.col) : null;
          n.where = `${n.site.path.slice(1)}:${o ? o.line : `${n.site.line}(line number after transform)`}`;
        }
        return nodes;
      };

      server.middlewares.use('/api/cards/dom', (req, res) => {
        // The editor side does not render: forwards as-is to the prerender process (it has its own Chrome
        // and does not take up processes or connections on the editor side)
        if (!isPrerender) return proxyToPrerender(req, res);
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        if (!req.headers['content-type']?.startsWith('application/json')) {
          return sendJson(res, 415, { ok: false, error: 'JSON required' });
        }
        if (!originOk(req as any)) return sendJson(res, 403, { ok: false, error: 'Origin rejected' });
        let body = '';
        req.on('data', (c) => { body += c; if (body.length > 32 * 1024 * 1024) req.destroy(); });
        req.on('end', () => {
          // Only renders one at a time: borrows bakery from agent lane, queueing together with
          // see_frames / layout (#12)
          void agentPipeline().then(pipeline => pipeline.runAgentTask(async (lease: any) => {
            try {
              const { project, clipId, t, ref, depth } = JSON.parse(body || '{}');
              if (!project || typeof clipId !== 'string') return sendJson(res, 400, { ok: false, error: 'project and clipId are required' });
              const iso = isolateClipForDom(project, clipId);
              if (!iso) return sendJson(res, 404, { ok: false, error: `Clip ${clipId} not found in the project` });
              const fps = Number(project.fps) || 30;
              const { clip } = iso;
              const tt = typeof t === 'number' && Number.isFinite(t)
                ? Math.min(Math.max(t, clip.start), clip.end - 1 / fps)
                : (clip.start + clip.end) / 2;
              const frame = Math.max(0, Math.round(tt * fps));
              /*
               * Shift to a fixed starting line before rendering: export advances sequentially from frame 0, so
               * a clip placed at second 50 would otherwise have to advance over a thousand frames first. The card
               * visual is independent of its absolute position on the timeline (commit 4edf40e verified 34/34
               * cards individually), so shift it to 0.5 seconds:
               * not shifting to 0 because frame 0 has warmup, and cards touching frame 0 would undergo an extra
               * segment (tested in the same commit).
               * In-clip position is converted using integer frame numbers rather than subtracting seconds
               * (floating-point subtraction can calculate two different keys for the same frame).
               */
              const LEAD_IN = 15; // 0.5s @30fps; given in frame counts so it remains an integer frame count when changing fps
              const clipStartFrame = Math.round(clip.start * fps);
              const inClip = frame - clipStartFrame;
              const shiftedStart = LEAD_IN / fps;
              const shifted = { ...clip, start: shiftedStart, end: shiftedStart + (clip.end - clip.start) };
              const renderProject = {
                ...iso.project,
                duration: shifted.end + 1,
                tracks: iso.project.tracks.map((tr: any) => ({ ...tr, clips: [shifted] })),
              };
              const renderFrame = LEAD_IN + inClip;
              const key = crypto.createHash('sha1').update(JSON.stringify(renderProject)).digest('hex') + '@' + renderFrame;
              let entry = domTrees.get(key);
              const cached = !!entry;
              if (!entry) {
                const nodes = await renderDomTree(`http://${req.headers.host}`, renderProject, renderFrame, lease);
                entry = { nodes, header: `Clip ${clipId} (${clip.cardId ?? 'media'}), frame ${frame} (t=${(frame / fps).toFixed(3)}s, frame ${inClip} within the clip), ${nodes.length} nodes after collapsing wrapper layers.` };
                domTrees.set(key, entry);
                if (domTrees.size > 20) domTrees.delete(domTrees.keys().next().value as string);
              }
              const refNum = typeof ref === 'string' ? Number(ref.replace(/^ref_/, '')) : ref;
              const from = Number.isInteger(refNum) && entry.nodes[refNum] ? refNum : 0;
              const d = Math.max(1, Math.min(8, Number(depth) || 3));
              const text = entry.nodes.length
                ? formatDomTree(entry.nodes, from, d)
                : '(Nothing on the stage: at this moment the card has not entered yet or has already exited)';
              sendJson(res, 200, {
                ok: true, clipId, frame, t: frame / fps, nodes: entry.nodes.length, cached,
                text: `${entry.header}${from ? `from ref_${from} ` : ''}down ${d} levels:\n${text}`,
                hint: 'This tree is read-only: the HTML on the stage is rendered from source. To change a node, read the file it points to with get_card_source, then edit that line with edit_card (with file).',
              });
            } catch (e: any) {
              sendJson(res, 500, { ok: false, error: e?.message || String(e) });
            }
          })).catch((e: any) => {
            // Return truthfully if unable to enter the queue (e.g. this process has no Agent lane)
            sendJson(res, Number(e?.status) || 500, { ok: false, code: e?.code, retryable: e?.retryable, error: e?.message || String(e) });
          });
        });
      });

      /**
       * `/api/cards/audio`: generates a card audio snippet on behalf of Cloud Agent (the cloud path of
       * `render_card_audio`; contract cloud-agent-contract.md Section 9.4c).
       *
       * The card's `audio()` is evaluated inside the **render page** (`src/audio/cardAudioHost.ts`, the
       * same evaluation and recording as the desktop app), not in Node, and certainly not in the Agent
       * service process. Like `/api/cards/dom`, it borrows the single bakery from agent lane and queues
       * in the same line; in the host's worker processes, this endpoint only accepts requests forwarded
       * by the manager process (`hosted-render/vite-gate.mjs`: passphrase for the visual inspection
       * endpoints), returning 403 for browser requests as usual.
       * Returns `{ ok, clipId, expectedClip, reusable? | { name, bytes, rendition, wav: <base64> } }`;
       * WAV chunks are retrieved back from the page.
       */
      const CARD_AUDIO_MAX_BYTES = 32 * 1024 * 1024;
      server.middlewares.use('/api/cards/audio', (req, res) => {
        if (!isPrerender) return proxyToPrerender(req, res);
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        if (!req.headers['content-type']?.startsWith('application/json')) {
          return sendJson(res, 415, { ok: false, error: 'JSON required' });
        }
        if (!originOk(req as any)) return sendJson(res, 403, { ok: false, error: 'Origin rejected' });
        let body = '';
        req.on('data', (c) => { body += c; if (body.length > 32 * 1024 * 1024) req.destroy(); });
        req.on('end', () => {
          void agentPipeline().then(pipeline => pipeline.runAgentTask(async (lease: any) => {
            try {
              const { project, clipId, force } = JSON.parse(body || '{}');
              if (!project || typeof clipId !== 'string') return sendJson(res, 400, { ok: false, error: 'project and clipId are required' });
              const pid = crypto.randomBytes(8).toString('hex');
              domProjects.clear();
              domProjects.set(pid, JSON.stringify(project));
              const bakery = await lease(project, { asIs: true });
              await bakery.reset(null, `http://${req.headers.host}/?export=1&timeline=/@cards-dom/${pid}/project.json`);
              // The two snippets running in the page are written as strings: they bypass the transpiler, and
              // dynamic import paths are not treated as dependencies of this file by the bundler
              const arg = JSON.stringify({ url: `/@cards-dom/${pid}/project.json`, clipId, force: force === true, maxBytes: CARD_AUDIO_MAX_BYTES });
              const meta: any = await bakery.page.evaluate(`(async () => { const a = ${arg}; try {
                const mod = await import('/src/audio/cardAudioHost.ts');
                const p = await (await fetch(a.url)).json();
                return await mod.renderClipCardAudio(p, a.clipId, { force: a.force, maxBytes: a.maxBytes });
              } catch (e) { return { ok: false, error: String((e && e.message) || e).slice(0, 400) }; } })()`);
              if (!meta || meta.ok !== true) return sendJson(res, 200, { ok: false, code: 'CARD_AUDIO_FAILED', error: meta?.error || tr("Card audio was not generated") });
              if (meta.reusable) return sendJson(res, 200, meta);
              const total = Number(meta.bytes);
              if (!Number.isSafeInteger(total) || total < 45 || total > CARD_AUDIO_MAX_BYTES) return sendJson(res, 200, { ok: false, code: 'CARD_AUDIO_FAILED', error: tr("The card audio size is wrong") });
              const CHUNK = 3 * 1024 * 1024;
              const parts: string[] = [];
              for (let from = 0; from < total; from += CHUNK) {
                parts.push(await bakery.page.evaluate(`import('/src/audio/cardAudioHost.ts').then((m) => m.takeCardAudioChunk(${from}, ${CHUNK}))`));
              }
              // 3 MiB per chunk is a multiple of 3: base64 of each chunk has no padding and can be concatenated
              // directly
              sendJson(res, 200, { ...meta, wav: parts.join('') });
            } catch (e: any) {
              sendJson(res, 500, { ok: false, error: e?.message || String(e) });
            } finally {
              domProjects.clear();
            }
          })).catch((e: any) => {
            sendJson(res, Number(e?.status) || 500, { ok: false, code: e?.code, retryable: e?.retryable, error: e?.message || String(e) });
          });
        });
      });

      /**
       * Installs back custom cards bundled in .proc when opening a project. Rules are in
       * installBundledCards;
       * only three things are handled here: receiving requests, manually triggering hot updates when
       * writing to the overlay layer, and applying ownership stamps to cards that did not originally
       * exist locally.
       */
      server.middlewares.use('/api/cards/install', (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        if (!req.headers['content-type']?.startsWith('application/json')) {
          return sendJson(res, 415, { ok: false, error: 'JSON required' });
        }
        if (!originOk(req as any)) return sendJson(res, 403, { ok: false, error: 'Origin rejected' });

        let body = '';
        req.on('data', (c) => { body += c; if (body.length > MAX_SOURCE_BYTES * (MAX_BUNDLED_CARDS + 4)) req.destroy(); });
        req.on('end', () => {
          try {
            const { cards, projectId, existingIds } = JSON.parse(body || '{}');
            const root = server.config.root;
            const results = installBundledCards({
              root,
              historyDir: path.join(root, '.pc-work', 'card-history'),
              cards,
              existingIds: Array.isArray(existingIds) ? existingIds.filter((x: unknown) => typeof x === 'string') : [],
            });
            for (const r of results) {
              if (!r.abs) continue;
              // When writing to the overlay layer, the base file watched by Vite does not change; like edit_card,
              // manually invalidate and then run hot update as if the base file changed
              afterWrite(r.abs, r.written);
              // Cards installed / updated by opening .proc also count as a save: enters the content store of the
              // current space
              if (r.status === 'written' || r.status === 'updated') savedCardFile(`src/cards/user/${r.id}.tsx`);
            }
            // Cards that did not originally exist locally: recorded under this project. Existing entries are
            // untouched: sharing settings configured by the user should not be wiped out by an open operation
            const m = readScopes();
            let stamped = false;
            for (const r of results) {
              if (r.status !== 'written' || m[r.id]) continue;
              m[r.id] = { scope: 'project', createdAt: new Date().toISOString(), ...(typeof projectId === 'string' && projectId ? { projectId } : {}) };
              stamped = true;
            }
            if (stamped) writeScopes(m);
            sendJson(res, 200, { ok: true, results: results.map(({ abs: _a, written: _w, ...r }) => r) });
          } catch (e: any) {
            sendJson(res, 400, { ok: false, error: e?.message || String(e) });
          }
        });
      });

      server.middlewares.use('/api/cards/create', async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        if (!req.headers['content-type']?.startsWith('application/json')) {
          return sendJson(res, 415, { ok: false, error: 'JSON required' });
        }
        if (!originOk(req as any)) return sendJson(res, 403, { ok: false, error: 'Origin rejected' });

        let body = '';
        req.on('data', (c) => { body += c; if (body.length > MAX_SOURCE_BYTES * 2) req.destroy(); });
        req.on('end', () => {
          try {
            const input = JSON.parse(body || '{}');
            const { id, source, existingIds, overwrite, projectId } = input;
            const created = createUserCard({ root: server.config.root, id, source, existingIds, overwrite });
            if (!created.ok) return sendJson(res, created.code, created.body);
            const { target, written, already, translated, finalSource, suggestedControls } = created;
            afterWrite(target, written);
            savedCardFile(`src/cards/user/${id}.tsx`);

            /*
             * Apply ownership stamp. Default project = only appears in the project where it was created: this
             * is the screening safeguard:
             * custom cards are mostly made for a specific client / specific video; default sharing is the
             * counter-intuitive choice.
             * To reuse across projects, simply change it to "Custom media" in the chat panel.
             * Do not touch existing tiers during overwrite, lest sharing configured by the user be wiped out
             * by a card modification.
             */
            {
              const m = readScopes();
              if (!m[id]) {
                m[id] = { scope: "project", createdAt: new Date().toISOString(), ...(typeof projectId === "string" && projectId ? { projectId } : {}) };
                writeScopes(m);
              }
            }
            sendJson(res, 200, {
              ok: true,
              id,
              file: `src/cards/user/${id}.tsx`,
              overwritten: already,
              rewrites: translated.rewrites,
              suggestedControls,
              // Return the source code as-is to the caller after saving to disk. Without this step, the next time
              // the model wants to edit this card it will not have the current version on hand, and can only
              // rewrite the whole file from memory: in testing, that caused unmentioned details to drift slightly
              // with each rewrite (font size of the same card drifted 42→56→42→32).
              source: finalSource,
              lines: finalSource.split('\n').length,
              hint: 'Written and hot-reloaded. To change it again, use edit_card for a partial replacement; do not rewrite the whole file with create_card.',
            });
          } catch (e: any) {
            sendJson(res, 400, { ok: false, error: e?.message || String(e) });
          }
        });
      });
    },
  }];
}
