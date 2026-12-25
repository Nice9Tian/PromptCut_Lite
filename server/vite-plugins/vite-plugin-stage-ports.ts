import type { Plugin } from "vite";
import {
  registerStagePortsRoutes,
  projectMediaHashes,
  currentProjectMediaHashes,
  STAGE_PORTS_INJECT_MARK,
  type StagePortsHandle,
} from "../routes/stage-ports.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export { projectMediaHashes, currentProjectMediaHashes };

export function stagePortsPlugin(): Plugin {
  let handle: StagePortsHandle | null = null;
  return {
    name: "promptcut-stage-ports",
    apply: "serve",
    configureServer(server) {
      handle = registerStagePortsRoutes(viteServerToRouteContext(server));
    },
    async transformIndexHtml() {
      if (!handle) return;
      await handle.waitReady();
      return [{
        tag: "script",
        injectTo: "head-prepend" as const,
        children: `window.${STAGE_PORTS_INJECT_MARK}=${JSON.stringify(handle.getPorts())};`,
      }];
    },
  };
}

export default stagePortsPlugin;
