import { defineConfig, type UserConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { localePlugin } from "./server/vite-plugins/vite-plugin-locale";
import { cardOverridesLoader } from "./server/vite-plugins/vite-plugin-cards";
import { editorRoutesBridgePlugin } from "./server/vite-plugins/vite-plugin-routes-bridge";
import { rawEolPlugin } from "./server/lib/raw-eol.mjs";
import { watchIgnored, DEP_SCAN_ENTRIES } from "./server/lib/vite-scan-ignore.mjs";
import { parseEmbedOrigins } from "./src/editor/embedOrigin";
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/** Project root: directory containing this file. Watch ignores are relative to it (`server/lib/vite-scan-ignore.mjs`). */
const ROOT = path.dirname(fileURLToPath(import.meta.url));

const fsDeny = [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/out/cookies/**", "**/out/docservice/**"];

const REACT_REFRESH_EXCLUDE = [/\/node_modules\//, /\/src\/cards\//, /\/src\/parts\//];

const allowedHostsEnv = (process.env.PROMPTCUT_ALLOWED_HOSTS || "").trim();
const allowedHostsOption =
  allowedHostsEnv === "1" || allowedHostsEnv === "true"
    ? true
    : allowedHostsEnv
      ? allowedHostsEnv.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined;

const embedOrigins = parseEmbedOrigins(process.env.PROMPTCUT_EMBED_ORIGINS);

const cardRuntimeDeps = () => {
  const require = createRequire(import.meta.url);
  const versionOf = (name: string) => {
    let dir = path.dirname(require.resolve(name));
    for (let i = 0; i < 6; i++) {
      const file = path.join(dir, "package.json");
      if (fs.existsSync(file)) { const pkg = JSON.parse(fs.readFileSync(file, "utf8")); if (pkg.name === name) return String(pkg.version); }
      dir = path.dirname(dir);
    }
    throw new Error(`Cannot get the version of ${name}`);
  };
  return { sucrase: versionOf("sucrase"), tailwindcss: versionOf("tailwindcss") };
};

const desktopConfig: UserConfig = {
  ...(process.env.PROMPTCUT_BASE ? { base: process.env.PROMPTCUT_BASE } : {}),
  ...(process.env.PROMPTCUT_VITE_CACHE_DIR ? { cacheDir: `${process.env.PROMPTCUT_VITE_CACHE_DIR}/editor` } : {}),
  define: {
    __PC_EMBED_ORIGINS__: JSON.stringify(embedOrigins),
    __PC_CARD_RUNTIME_DEPS__: JSON.stringify(cardRuntimeDeps()),
  },
  // Gates must come **before** all API routes: `editorRoutesBridgePlugin` mounts
  // frame-ancestors -> api-guard -> stage-ports -> all editor HTTP/WS routes in exact order.
  plugins: [
    localePlugin(),
    cardOverridesLoader(),
    editorRoutesBridgePlugin({ includeLocale: false, embedOrigins, includeLanOpen: false }),
    rawEolPlugin(),
    react({ exclude: REACT_REFRESH_EXCLUDE }),
    tailwindcss(),
  ],
  build: {
    rollupOptions: {
      preserveEntrySignatures: "exports-only",
      input: {
        main: path.resolve(ROOT, "index.html"),
        cardAudioHost: path.resolve(ROOT, "src/audio/cardAudioHost.ts"),
      },
      output: {
        entryFileNames: (chunkInfo) =>
          chunkInfo.name === "cardAudioHost" ? "assets/cardAudioHost.js" : "assets/[name]-[hash].js",
      },
    },
  },
  optimizeDeps: { entries: DEP_SCAN_ENTRIES },
  server: {
    ...(allowedHostsOption !== undefined ? { allowedHosts: allowedHostsOption } : {}),
    fs: { deny: fsDeny },
    watch: {
      ignored: [watchIgnored(ROOT)],
    },
  },
};

export default defineConfig(desktopConfig);
