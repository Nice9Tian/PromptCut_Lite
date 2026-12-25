import type { Plugin } from "vite";
import { registerCostsRoutes } from "../routes/costs.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export function costsPlugin(): Plugin {
  return {
    name: "promptcut-costs",
    configureServer(server) {
      registerCostsRoutes(viteServerToRouteContext(server));
    },
  };
}

export default costsPlugin;
