/**
 * Vite SSR bundle configuration producing `dist/server/ssr-host-bundle.mjs` for standalone
 * Node execution (`server/prod-server.mjs` -> `server/agent/ssr-host.mjs`) with zero Vite Dev
 * Server at runtime and zero frontend packages required in `runtime/app/node_modules`.
 */
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { cardOverridesLoader } from "./server/vite-plugins/vite-plugin-cards.ts";
import { rawEolPlugin } from "./server/lib/raw-eol.mjs";

const ENTRY_ID = "virtual:pc-ssr-host-entry";
const VIRTUAL_ID = "\0pc-ssr-host-entry";

const SSR_MODULES = [
  "/src/cards/index.ts",
  "/src/parts/index.ts",
  "/src/store/core.ts",
  "/src/mcp/api.ts",
  "/src/mcp/routes.mjs",
  "/src/kernel/diffProject.ts",
  "/src/mcp/common.ts",
  "/src/mcp/apiUrl.ts",
  "/src/kernel/duration.ts",
  "/src/kernel/registry.ts",
  "/src/kernel/cardSourceParse.mjs",
  "/src/store/project.ts",
  "/src/audio/soundRequest.ts",
  "/src/audio/soundGeneration.ts",
  "/src/kernel/soundEffects.ts",
  "/src/store/actions/cardAudio.ts",
  "/src/audio/cardAudio.ts",
  "/src/kernel/project.ts",
  "/src/kernel/layout.ts",
] as const;

function ssrHostEntryPlugin(): Plugin {
  return {
    name: "promptcut-ssr-host-entry",
    enforce: "pre",
    resolveId(id) {
      if (id === ENTRY_ID || id === VIRTUAL_ID || id.endsWith("/" + ENTRY_ID) || id.endsWith("\\" + ENTRY_ID)) {
        return VIRTUAL_ID;
      }
      // Avoid pulling browser-only Tailwind/Sucrase cardRuntime into the Node SSR bundle
      if (/online\/cardRuntime\/desktopRuntime(?:\.ts)?$/.test(id)) {
        return "\0pc-ssr-noop-desktop-runtime";
      }
      return null;
    },
    load(id) {
      if (id === "\0pc-ssr-noop-desktop-runtime") {
        return "export function startDesktopCardRuntime() { return Promise.resolve(); }\nexport function ensureDesktopCardsReady() { return Promise.resolve(); }\nexport function reloadDesktopUserCards() { return Promise.resolve(); }\n";
      }
      if (id !== VIRTUAL_ID) return null;
      const imports = SSR_MODULES.map((spec, i) => `import * as m${i} from ${JSON.stringify(spec)};`).join("\n");
      const tableEntries = SSR_MODULES.map((spec, i) => `  ${JSON.stringify(spec)}: m${i},`).join("\n");
      const registryIdx = SSR_MODULES.indexOf("/src/kernel/registry.ts");
      const cardParseIdx = SSR_MODULES.indexOf("/src/kernel/cardSourceParse.mjs");
      return `${imports}

export const ssrModules = {
${tableEntries}
};

const registry = m${registryIdx};
const cardParse = m${cardParseIdx};

// Snapshot built-in cards once before any runtime user-card refresh (excluding initial build-time user cards)
const initialUserFileOf = registry.userCardSources().fileOf ?? {};
const builtinSnapshot = registry.allCards().filter(
  (c) => !Object.prototype.hasOwnProperty.call(initialUserFileOf, c.id),
);

const baseOfEntry = (entry) => entry.replace(/^src\\/cards\\/user\\//, "").replace(/\\.tsx$/, "");

/**
 * Refresh the Node SSR card registry from active disk/overlay \`src/cards/user/*\` sources
 * (without executing untrusted user TSX in Node — metadata only via \`parseCardSource\`).
 */
export function refreshNodeUserCards(userSources) {
  const entries = Array.isArray(userSources?.entries) ? userSources.entries : [];
  const files = userSources?.files && typeof userSources.files === "object" ? userSources.files : {};

  registry.resetCards();
  registry.registerCards(builtinSnapshot);

  const taken = new Set(registry.allCards().map((c) => c.id));
  const userDefs = [];
  const userFiles = {};
  const userFileOf = {};
  const userDeps = {};

  for (const [rel, item] of Object.entries(files)) {
    if (!item || typeof item.body !== "string") continue;
    userDeps["/" + rel] = item.body;
    if (/^src\\/cards\\/user\\/[^/]+\\.tsx$/.test(rel)) {
      userFiles[baseOfEntry(rel)] = item.body;
    }
  }

  const readFile = (k) => files[k]?.body ?? null;
  for (const entry of entries) {
    const item = files[entry];
    if (!item || typeof item.body !== "string") continue;
    let parsed = [];
    try {
      parsed = cardParse.parseCardSource(item.body, { key: entry, files: readFile }) ?? [];
    } catch {
      parsed = [];
    }
    const base = baseOfEntry(entry);
    for (const p of parsed) {
      if (!p || typeof p.id !== "string" || !p.id || taken.has(p.id)) continue;
      taken.add(p.id);
      userFileOf[p.id] = base;
      userDefs.push({
        id: p.id,
        name: p.name || p.id,
        description: typeof p.description === "string" ? p.description : "",
        source: "user",
        defaults: p.defaults && typeof p.defaults === "object" ? p.defaults : {},
        controls: Array.isArray(p.controls) ? p.controls : [],
        Component: () => null,
        ...(p.embeddedAudio ? { audio: () => new Float32Array(0) } : {}),
      });
    }
  }

  if (userDefs.length > 0) registry.registerCards(userDefs);
  registry.setUserCardSources(userFiles, userFileOf, userDeps);
}
`;
    },
  };
}

export default defineConfig({
  define: {
    __PC_EMBED_ORIGINS__: JSON.stringify([]),
    __PC_CARD_RUNTIME_DEPS__: JSON.stringify({ sucrase: "ssr", tailwindcss: "ssr" }),
  },
  plugins: [
    cardOverridesLoader(),
    rawEolPlugin(),
    ssrHostEntryPlugin(),
    react(),
  ],
  ssr: {
    noExternal: true,
  },
  build: {
    ssr: ENTRY_ID,
    outDir: "dist/server",
    emptyOutDir: false,
    target: "node22",
    rollupOptions: {
      output: {
        entryFileNames: "ssr-host-bundle.mjs",
        format: "es",
      },
    },
  },
});
