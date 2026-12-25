import type { Plugin } from "vite";
import { registerExportsListRoutes } from "../routes/exports-list.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export function exportsListPlugin(): Plugin {
  return {
    name: "vite-plugin-exports-list",
    configureServer(server) {
      registerExportsListRoutes(viteServerToRouteContext(server));
    },
  };
}
