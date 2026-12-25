import table from "./table.json" with { type: "json" };

/**
 * Pure universal i18n lookup shared between browser and Node.
 * Zero DOM globals (`document`, `window`, `location`, `navigator`, `localStorage`) and zero Node built-ins.
 */
export type Locale = "en" | "zh-CN" | "ja";

export const LOCALES: ReadonlyArray<{ id: Locale; label: string }> = [
  { id: "en", label: "English" },
  { id: "zh-CN", label: "简体中文" },
  { id: "ja", label: "日本語" },
];

/** Maps a BCP 47 tag to a supported language. Traditional Chinese falls back to zh-CN. */
export function matchLocale(tag: string): Locale | null {
  const lower = tag.toLowerCase();
  if (lower.startsWith("zh")) return "zh-CN";
  if (lower.startsWith("ja")) return "ja";
  if (lower.startsWith("en")) return "en";
  return null;
}

export type TranslationRow = { zh: string; ja: string };
const rows = table as Record<string, TranslationRow>;

const shared = ((globalThis as Record<symbol, any>)[Symbol.for("promptcut.i18n")] ??= { translate: null, known: new Set(["en"]), locale: "en" });
shared.extra ??= {};
shared.version ??= 0;

/**
 * Rows kept outside table.json, for code that ships its own table. They are looked up after
 * table.json, which wins when both have the same English. server/i18n.mjs has the same function
 * for server code; a row added on either side is found by both.
 */
export function addRows(more: Record<string, TranslationRow>): void {
  Object.assign(shared.extra, more);
  shared.version++;
}

let byChinese = new Map<string, string>();
let builtFor = -1;
function rowOf(source: string): [string | undefined, TranslationRow | undefined] {
  const extra: Record<string, TranslationRow> = shared.extra;
  if (Object.hasOwn(rows, source)) return [source, rows[source]];
  if (Object.hasOwn(extra, source)) return [source, extra[source]];
  if (builtFor !== shared.version) {
    // table.json goes in last, so its rows win when an added row has the same Chinese
    byChinese = new Map([...Object.entries(extra), ...Object.entries(rows)].map(([en, row]) => [row.zh, en]));
    builtFor = shared.version;
  }
  const en = byChinese.get(source);
  return en === undefined ? [undefined, undefined] : [en, Object.hasOwn(rows, en) ? rows[en] : extra[en]];
}

/** Pure lookup, so tests and server plugins can cover every language without a browser page. */
export function translate(target: Locale, source: string, args: ReadonlyArray<unknown> = []): string {
  const [key, row] = rowOf(source);
  const text = (target === "en" ? key : target === "zh-CN" ? row?.zh : row?.ja) || source;
  if (args.length === 0) return text;
  return text.replace(/\{(\d+)\}/g, (hole, index: string) => (Number(index) < args.length ? String(args[Number(index)]) : hole));
}
