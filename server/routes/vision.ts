import { isPrerender } from "../lib/render-role.mjs";
import { onCardSourceChange } from "../lib/card-overrides.mjs";
import { invalidateWorkers, killWorker, renderWorkers } from "../vision/worker-pool.ts";
import { registerEditorSide, registerPrerenderSide } from "../vision/routes.ts";
import type { RouteServerContext } from "./context.ts";

export { bakeTarget } from "../vision/bake.ts";

export function registerVisionRoutes(ctx: RouteServerContext): void {
  const root = ctx.root;
  onCardSourceChange(() => invalidateWorkers());
  ctx.httpServer?.on("close", () => {
    for (const w of [...renderWorkers]) killWorker(w, new Error("Service shut down"));
  });

  if (!isPrerender) {
    registerEditorSide(ctx, root);
    return;
  }
  registerPrerenderSide(ctx, root);
}
