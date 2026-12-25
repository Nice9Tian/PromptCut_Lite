import { LOCALES, translate } from "../../shared/i18n/index.ts";
import { localeMiddleware, useTranslator } from "../lib/i18n.mjs";
import type { RouteServerContext } from "./context.ts";

/** Ensures the server translator is installed and registers the per-request locale middleware. */
export function registerLocaleRoutes(ctx: RouteServerContext): void {
  useTranslator(translate, LOCALES.map((l) => l.id));
  ctx.middlewares.use(localeMiddleware);
}
