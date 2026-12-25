import type { Plugin } from "vite";
import { registerCollectRoutes } from "../routes/collect.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export type { CollectStage, IngestedMedia, CollectItem, CollectJob } from "../routes/collect.ts";

export function collectPlugin(): Plugin {
  return {
    name: "vite-plugin-collect",
    configureServer(server) {
      registerCollectRoutes(viteServerToRouteContext(server));
    },
  };
}
