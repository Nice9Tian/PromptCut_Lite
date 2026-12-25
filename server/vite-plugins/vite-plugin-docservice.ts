import type { Plugin } from "vite";
import {
  registerDocserviceRoutes,
  localDocumentDir,
  prepareLocalDocumentDir,
  type DocServicePluginOptions,
} from "../routes/docservice.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export { localDocumentDir, prepareLocalDocumentDir, type DocServicePluginOptions };

export function docServicePlugin(options: DocServicePluginOptions = {}): Plugin {
  return {
    name: "promptcut-docservice",
    apply: "serve",
    configureServer(server) {
      registerDocserviceRoutes(viteServerToRouteContext(server), options);
    },
  };
}

export { docServicePlugin as docservicePlugin };
export default docServicePlugin;
