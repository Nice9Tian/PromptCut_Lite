import type { Plugin } from "vite";
import { registerVisionRoutes } from "../routes/vision.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export { bakeTarget } from "../routes/vision.ts";

export function visionPlugin(): Plugin {
  return {
    name: "promptcut-vision",
    configureServer(server) {
      registerVisionRoutes(viteServerToRouteContext(server));
    },
  };
}

export default visionPlugin;
