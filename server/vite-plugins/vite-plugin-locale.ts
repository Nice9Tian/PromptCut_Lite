import type { Plugin } from "vite";
import { LOCALES, translate } from "../../shared/i18n/index.ts";
import { useTranslator } from "../lib/i18n.mjs";
import { registerLocaleRoutes } from "../routes/locale.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

/** Runs first, so every later middleware sees the request's language (server/lib/i18n.mjs). */
export function localePlugin(): Plugin {
  useTranslator(translate, LOCALES.map((l) => l.id));
  return {
    name: "promptcut-locale",
    configureServer(server) {
      registerLocaleRoutes(viteServerToRouteContext(server));
    },
  };
}
