import type { Plugin } from "vite";
import { registerTrackRoutes } from "../routes/track.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export function trackPlugin(): Plugin {
  return {
    name: "vite-plugin-track",
    configureServer(server) {
      registerTrackRoutes(viteServerToRouteContext(server));
    },
  };
}
