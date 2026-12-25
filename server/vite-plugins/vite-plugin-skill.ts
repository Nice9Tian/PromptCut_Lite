import type { Plugin } from "vite";
import { registerSkillRoutes } from "../routes/skill.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export function skillPlugin(): Plugin {
  return {
    name: "promptcut-skill",
    configureServer(server) {
      registerSkillRoutes(viteServerToRouteContext(server));
    },
  };
}

export default skillPlugin;
