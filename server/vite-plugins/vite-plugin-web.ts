import type { Plugin } from "vite";
import { registerWebRoutes } from "../routes/web.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export { findBundledChrome } from "../routes/web.ts";

export function webPlugin(): Plugin {
  return {
    name: "vite-plugin-web",
    configureServer(server) {
      registerWebRoutes(viteServerToRouteContext(server));
    },
  };
}
