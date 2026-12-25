/**
 * Universal translation lookup shared by browser and Node code without importing
 * any `node:` built-ins or browser DOM globals.
 *
 * Both `server/i18n.mjs` (request-scoped AsyncLocalStorage) and `src/i18n/index.ts`
 * (browser locale + translation table) populate `globalThis[Symbol.for('promptcut.i18n')]`.
 */
const state = (globalThis[Symbol.for('promptcut.i18n')] ??= { translate: null, known: new Set(['en']), locale: 'en' });
state.extra ??= {};
state.version ??= 0;

const fill = (text, args) =>
  args.length ? text.replace(/\{(\d+)\}/g, (hole, index) => (Number(index) < args.length ? String(args[Number(index)]) : hole)) : text;

export function tr(source, ...args) {
  const locale = state.current?.getStore?.() ?? state.locale ?? 'en';
  return state.translate ? state.translate(locale, source, args) : fill(source, args);
}
