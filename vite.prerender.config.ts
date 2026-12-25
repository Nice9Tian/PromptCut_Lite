import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { cardOverridesLoader } from "./server/vite-plugins/vite-plugin-cards";
import { prerenderRoutesBridgePlugin } from "./server/vite-plugins/vite-plugin-routes-bridge";
import { prerenderGatePlugin } from "./server/lib/prerender-gate.mjs";
import { rawEolPlugin } from "./server/lib/raw-eol.mjs";
import { watchIgnored, DEP_SCAN_ENTRIES } from "./server/lib/vite-scan-ignore.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fsDeny = [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/out/cookies/**", "**/out/docservice/**", "**/out/collaboration/**"];

export default defineConfig({
  cacheDir: process.env.PROMPTCUT_VITE_CACHE_DIR
    ? `${process.env.PROMPTCUT_VITE_CACHE_DIR}/${process.env.PROMPTCUT_HEADLESS === "1" ? "prerender-headless" : "prerender"}`
    : process.env.PROMPTCUT_HEADLESS === "1" ? "node_modules/.vite-prerender-headless" : "node_modules/.vite-prerender",
  clearScreen: false,
  optimizeDeps: { entries: DEP_SCAN_ENTRIES },
  plugins: [
    prerenderGatePlugin(),
    cardOverridesLoader(),
    prerenderRoutesBridgePlugin({ includeLocale: false, includePrerenderGate: false }),
    rawEolPlugin(),
    react(),
    tailwindcss(),
  ],
  server: {
    hmr: false,
    fs: { deny: fsDeny },
    watch: { ignored: [watchIgnored(path.dirname(fileURLToPath(import.meta.url)))] },
  },
});
