import type { Plugin } from "vite";
import { registerMediaRoutes } from "../routes/media.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export * from "../routes/media.ts";

export function mediaPlugin(): Plugin {
  return {
    name: "vite-plugin-media",
    async configureServer(server) {
      await registerMediaRoutes(viteServerToRouteContext(server));
    },
  };
}
