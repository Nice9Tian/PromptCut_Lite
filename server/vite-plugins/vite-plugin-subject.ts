import type { Plugin } from "vite";
import { registerSubjectRoutes } from "../routes/subject.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export type { SafeSide, SubjectBox, SubjectSample, SubjectJob } from "../routes/subject.ts";

export function subjectPlugin(): Plugin {
  return {
    name: "vite-plugin-subject",
    configureServer(server) {
      registerSubjectRoutes(viteServerToRouteContext(server));
    },
  };
}
