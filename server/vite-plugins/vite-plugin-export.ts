import type { Plugin } from "vite";
import { registerExportRoutes } from "../routes/export.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export { normalizeExportMedia, dropSkippedMediaClips } from "../routes/export.ts";

export function exportPlugin(): Plugin {
  return {
    name: "vite-plugin-export",
    configureServer(server) {
      registerExportRoutes(viteServerToRouteContext(server));
    },
  };
}
