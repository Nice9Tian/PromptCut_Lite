import type { Plugin } from "vite";
import { registerShotsRoutes } from "../routes/shots.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export type { TransitionKind, Transition, ShotsJob } from "../routes/shots.ts";
export { shotsDir, shotsThumbMiddleware } from "../routes/shots.ts";

export function shotsPlugin(options: { projectStores?: any; projectAccess?: any } = {}): Plugin {
  return {
    name: "vite-plugin-shots",
    configureServer(server) {
      registerShotsRoutes(viteServerToRouteContext(server), options);
    },
  };
}
