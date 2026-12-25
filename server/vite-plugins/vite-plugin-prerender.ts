import type { Plugin } from "vite";
import { registerPrerenderRoutes } from "../routes/prerender.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export function prerenderPlugin(): Plugin {
  return {
    name: "promptcut-prerender",
    configureServer(server) {
      registerPrerenderRoutes(viteServerToRouteContext(server));
    },
  };
}

export default prerenderPlugin;
