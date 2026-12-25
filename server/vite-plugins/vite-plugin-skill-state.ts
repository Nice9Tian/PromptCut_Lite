import type { Plugin } from "vite";
import { registerSkillStateRoutes } from "../routes/skill-state.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export { acquireLock, releaseLock } from "../routes/skill-state.ts";

export function skillStatePlugin(): Plugin {
  return {
    name: "promptcut-skill-state",
    configureServer(server) {
      registerSkillStateRoutes(viteServerToRouteContext(server));
    },
  };
}

export default skillStatePlugin;
