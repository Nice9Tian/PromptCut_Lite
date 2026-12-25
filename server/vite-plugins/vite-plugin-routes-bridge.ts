/**
 * Thin Vite Dev Server bridge mounting `server/routes/*` in exact security order for `npm run dev`.
 */
import path from "node:path";
import type { Plugin, ViteDevServer } from "vite";
import { overridesRoot, repoFileForOverride } from "../lib/card-overrides.mjs";
import { toRel, USER_OVERLAY_MODULE, userOverlayModuleCode } from "../pipelines/card-authoring.ts";
import type { RouteServerContext } from "../routes/context.ts";
import { mountEditorRoutes, mountPrerenderRoutes, type MountEditorOptions, type MountPrerenderOptions } from "../routes/mount.ts";
import { STAGE_PORTS_INJECT_MARK, type StagePortsHandle } from "../routes/stage-ports.ts";
import { viteServerToRouteContext as baseViteContext } from "./vite-context.ts";

/** Full Vite context with card overlay invalidation and build extensions. */
export function viteServerToRouteContext(server: ViteDevServer | any): RouteServerContext {
  const root = server?.config?.root || process.cwd();
  let overlayListing = overridesRoot() ? userOverlayModuleCode(root) : "";
  const reloadUserOverlay = () => {
    if (!overridesRoot()) return;
    const next = userOverlayModuleCode(root);
    if (next === overlayListing) return;
    overlayListing = next;
    const stub = path.join(root, USER_OVERLAY_MODULE).split(path.sep).join("/");
    for (const m of server?.moduleGraph?.getModulesByFile?.(stub) ?? []) {
      server.moduleGraph.invalidateModule(m);
      void server.reloadModule?.(m)?.catch?.(() => { /* Nothing to HMR if page is not open */ });
    }
  };

  if (server?.watcher?.on) {
    const onUserDirSetChange = (file: string) => {
      const repo = repoFileForOverride(root, file) ?? file;
      if (toRel(root, repo).startsWith("src/cards/user/")) reloadUserOverlay();
    };
    server.watcher.on("add", onUserDirSetChange);
    server.watcher.on("unlink", onUserDirSetChange);
  }

  return baseViteContext(server, {
    onCardFileWritten(abs: string, written?: string) {
      if (written && written !== abs) {
        const norm = abs.split(path.sep).join("/");
        for (const m of server?.moduleGraph?.getModulesByFile?.(norm) ?? []) {
          server.moduleGraph.invalidateModule(m);
        }
        server?.watcher?.emit?.("change", abs);
        reloadUserOverlay();
      }
    },
  });
}

export function editorRoutesBridgePlugin(opts: MountEditorOptions = {}): Plugin {
  let stagePorts: StagePortsHandle | null = null;
  return {
    name: "promptcut-editor-routes-bridge",
    apply: "serve",
    async configureServer(server) {
      const ctx = viteServerToRouteContext(server);
      const mounted = await mountEditorRoutes(ctx, opts);
      stagePorts = mounted.stagePorts;
    },
    async transformIndexHtml() {
      if (!stagePorts) return;
      await stagePorts.waitReady();
      return [{
        tag: "script",
        injectTo: "head-prepend" as const,
        children: `window.${STAGE_PORTS_INJECT_MARK}=${JSON.stringify(stagePorts.getPorts())};`,
      }];
    },
  };
}

export function prerenderRoutesBridgePlugin(opts: MountPrerenderOptions = {}): Plugin {
  return {
    name: "promptcut-prerender-routes-bridge",
    apply: "serve",
    async configureServer(server) {
      const ctx = viteServerToRouteContext(server);
      await mountPrerenderRoutes(ctx, opts);
    },
  };
}
