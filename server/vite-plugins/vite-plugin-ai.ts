import type { Plugin } from "vite";
import { registerAiRoutes } from "../routes/ai.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export default function vitePluginAi(): Plugin {
  return {
    name: "vite-plugin-ai",
    configureServer(server) {
      registerAiRoutes(viteServerToRouteContext(server));
    },
  };
}
