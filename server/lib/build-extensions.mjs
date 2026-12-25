/**
 * Process-wide registry for optional build extensions populated by
 * `server/vite-plugins/vite-plugin-hosted-gate.ts` via `Symbol.for("promptcut.build-extensions")`.
 *
 * Keeps `server/routes/**` independent of `server/vite-plugins/**` and keeps
 * `vite-plugin-hosted-gate.ts` free of relative imports (required by BEXT7 temp-dir evaluation).
 */
const KEY = Symbol.for("promptcut.build-extensions");

/** @returns {Record<string, any>} */
export function getBuildExtensions() {
  return globalThis[KEY] ?? {};
}
