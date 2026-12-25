import type { Plugin } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import { overridesRoot, overrideFileFor } from '../lib/card-overrides.mjs';
import { remotionLockSuffix } from '../../shared/remotionLock.mjs';
import { toRel, USER_OVERLAY_MODULE, resolveOverlayOnly, userOverlayModuleCode } from '../pipelines/card-authoring.ts';
import { registerCardsRoutes } from '../routes/cards.ts';
import { viteServerToRouteContext } from './vite-plugin-routes-bridge.ts';

export type {
  DomNode,
  CardFinding,
  CardCheck,
  CardInstallResult,
  CreateUserCardResult,
  SyncedInstallResult,
  HostCardSync,
} from '../routes/cards.ts';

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
  collectUserCardSources,
} from '../routes/cards.ts';

export function cardOverridesLoader(): Plugin {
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
      if (/[?&]raw\b/.test(id)) return `export default ${JSON.stringify(text.replace(/\r\n/g, "\n"))}`;
      return text;
    },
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
    configureServer(server) {
      registerCardsRoutes(viteServerToRouteContext(server));
    },
  }];
}
