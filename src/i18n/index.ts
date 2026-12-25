import { type Locale, LOCALES, matchLocale, addRows, translate } from "../../shared/i18n/index.ts";

export { type Locale, LOCALES, matchLocale, addRows, translate };

/**
 * Browser interface language. English is the source language: the text in the code is the lookup key
 * into shared/i18n/table.json, which holds the Chinese and Japanese for each English string.
 *
 * The language is fixed for the life of the page. It is read once, before anything else asks
 * for text, and switching it reloads the page. That is what makes tr() safe to call at module
 * level (menus and option lists are module constants) without a re-render subscription.
 *
 * Text drawn into a rendered frame must never go through tr(): the same project has to render
 * the same pixels on every machine, whatever language its interface is in.
 */

const STORAGE_KEY = "pc.locale";

/** Order: ?lang= in the address (probes and screenshots), the saved choice, the browser's list, English */
function detectLocale(): Locale {
  // Node: tests and the server always use the source text, even when a test fakes a document
  if (typeof document === "undefined" || typeof location === "undefined" || typeof navigator === "undefined") return "en";
  const fromUrl = new URLSearchParams(location.search).get("lang");
  if (fromUrl) {
    const hit = matchLocale(fromUrl);
    if (hit) return hit;
  }
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && LOCALES.some((l) => l.id === saved)) return saved as Locale;
  } catch {
    // ignore
  }
  for (const tag of navigator.languages ?? []) {
    const hit = matchLocale(tag);
    if (hit) return hit;
  }
  return "en";
}

const locale = detectLocale();
if (typeof document !== "undefined") document.documentElement.lang = locale;

export function getLocale(): Locale {
  return locale;
}

/**
 * Saves the choice and reloads, which is the only way the language changes (see the file header).
 * `url` is where the page comes back to: callers with a project open point it at that project.
 */
export function switchLocale(next: Locale, url: URL = new URL(location.href)): void {
  if (next === locale) return;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // ignore
  }
  url.searchParams.delete("lang");
  location.replace(url);
}

const shared = ((globalThis as Record<symbol, any>)[Symbol.for("promptcut.i18n")] ??= { translate: null, known: new Set(["en"]), locale: "en" });
shared.extra ??= {};
shared.version ??= 0;

/** Tells the server which language to answer in (server/i18n.mjs). Installed once, from main.tsx. */
export function installLocaleHeader(): void {
  const send = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return send(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set("x-pc-locale", locale);
    return send(input, { ...init, headers });
  };
}

/**
 * Text for the interface. `{0}`, `{1}` in the source are filled from `args`.
 * A string missing from the table shows as English rather than failing.
 */
export function tr(source: string, ...args: ReadonlyArray<unknown>): string {
  return translate(locale, source, args);
}

// Universal modules that also run in the page (shared/auth/client.mjs, shared/render-node/) translate
// through shared/i18n/tr.mjs, with this page's language and this lookup
shared.translate = translate;
shared.known = new Set(LOCALES.map((l) => l.id));
shared.locale = locale;
