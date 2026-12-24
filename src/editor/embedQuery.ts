/**
 * Pure, side-effect-free URL query parameter helpers for embed mode.
 *
 * Kept separate from `embedMode.ts` so lightweight modules (such as
 * `previewMode.ts`) and Node unit tests can inspect embed query flags without
 * pulling in browser-only store, skin, or local-draft I/O modules.
 */

export function queryParams(): URLSearchParams | null {
  if (typeof location === "undefined") return null;
  try {
    return new URLSearchParams(location.search);
  } catch {
    return null;
  }
}

function truthyParam(q: URLSearchParams | null, name: string): boolean {
  if (!q) return false;
  const v = (q.get(name) || "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export function nonNegativePxParam(q: URLSearchParams | null, name: string): number {
  if (!q) return 0;
  const n = Number(q.get(name));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

export function isEmbedMode(): boolean {
  const q = queryParams();
  if (!q) return false;
  const embed = (q.get("embed") || "").trim().toLowerCase();
  if (embed && embed !== "0" && embed !== "false") return true;
  return truthyParam(q, "hideAi");
}

export function embedRailSide(): "left" | "right" {
  const q = queryParams();
  if (!q) return "left";
  return (q.get("rail") || "").trim().toLowerCase() === "right" ? "right" : "left";
}

export function embedHideRail(): boolean {
  const q = queryParams();
  if (!q) return false;
  if ((q.get("chrome") || "").trim().toLowerCase() === "host") return true;
  return truthyParam(q, "hideRail");
}

export function embedHideHeader(): boolean {
  const q = queryParams();
  if (!q) return false;
  if ((q.get("chrome") || "").trim().toLowerCase() === "host") return true;
  return truthyParam(q, "hideHeader");
}

export function isHostChrome(): boolean {
  return embedHideRail() && embedHideHeader();
}

export function embedSkinFamily(): string | undefined {
  const q = queryParams();
  if (!q) return undefined;
  const explicit = (q.get("skin") || "").trim().toLowerCase();
  if (explicit) return explicit;
  return isHostChrome() ? "minimal" : undefined;
}

export function embedThemeParam(): "light" | "dark" | null {
  const q = queryParams();
  if (!q) return null;
  const t = (q.get("theme") || "").trim().toLowerCase();
  if (t === "light" || t === "dark") return t;
  return null;
}
