import type { Plugin } from "vite";
import { registerSttRoutes } from "../routes/stt.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export {
  pythonMissing,
  pythonCandidates,
  findPython,
  sitePackagesDirs,
  spawnPython,
  dataDir,
  buildEnv,
  pipeToSse,
  readBody,
} from "../routes/stt.ts";

export function sttPlugin(): Plugin {
  return {
    name: "vite-plugin-stt",
    configureServer(server) {
      registerSttRoutes(viteServerToRouteContext(server));
    },
  };
}
