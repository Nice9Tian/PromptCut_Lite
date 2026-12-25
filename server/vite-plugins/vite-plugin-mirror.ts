import type { Plugin } from "vite";
import { registerMirrorRoutes } from "../routes/mirror.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export type { MirrorVersion, WantedFrame } from "../routes/mirror.ts";
export {
  latestMirror,
  getMirror,
  latestPlayhead,
  ensureMirror,
  repushMirror,
  reportReadySession,
  readySessionList,
  replayReadySessions,
} from "../routes/mirror.ts";

export function mirrorPlugin(): Plugin {
  return {
    name: "promptcut-mirror",
    configureServer(server) {
      registerMirrorRoutes(viteServerToRouteContext(server));
    },
  };
}

export default mirrorPlugin;
