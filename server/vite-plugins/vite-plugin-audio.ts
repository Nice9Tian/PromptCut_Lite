import type { Plugin } from "vite";
import { registerAudioRoutes } from "../routes/audio.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export { audioMediaUrl } from "../routes/audio.ts";

export function audioPlugin(): Plugin {
  return {
    name: "vite-plugin-audio",
    configureServer(server) {
      registerAudioRoutes(viteServerToRouteContext(server));
    },
  };
}
