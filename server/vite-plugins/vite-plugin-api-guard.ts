import type { Plugin } from "vite";
import { registerApiGuardRoutes } from "../routes/api-guard.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export { RAW_BODY_PREFIXES } from "../routes/api-guard.ts";

export function apiGuardPlugin(): Plugin {
  return {
    name: "promptcut-api-guard",
    configureServer(server) {
      registerApiGuardRoutes(viteServerToRouteContext(server));
    },
  };
}

export default apiGuardPlugin;
