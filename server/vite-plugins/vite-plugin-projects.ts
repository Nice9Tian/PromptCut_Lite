import type { Plugin } from "vite";
import { registerProjectsRoutes } from "../routes/projects.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export { isValidDraftId, draftFileFor } from "../routes/projects.ts";

export function projectsPlugin(): Plugin {
  return {
    name: "promptcut-projects",
    configureServer(server) {
      registerProjectsRoutes(viteServerToRouteContext(server));
    },
  };
}

export default projectsPlugin;
