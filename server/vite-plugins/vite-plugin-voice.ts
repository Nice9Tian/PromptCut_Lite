import type { Plugin } from "vite";
import { registerVoiceRoutes } from "../routes/voice.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export { resolveCloneSource, prepareCloneAudio } from "../routes/voice.ts";

export function voicePlugin(): Plugin {
  return {
    name: "vite-plugin-voice",
    configureServer(server) {
      registerVoiceRoutes(viteServerToRouteContext(server));
    },
  };
}
