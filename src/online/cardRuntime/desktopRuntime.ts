/**
 * Desktop standalone-production user-card runtime (`!import.meta.env.DEV && !ONLINE`).
 *
 * Replaces Vite Dev Server HMR for `src/cards/user/*` when the packaged desktop app runs against
 * prebuilt `dist/` on `server/prod-server.mjs`:
 *   1. Fetches active user-card TSX/TS/MJS/CSS sources from `GET /api/cards/user-sources`
 *      (merging checkout files and `card-overrides.mjs` overlay).
 *   2. Compiles them in-page via the self-contained `cardRuntime` pipeline (`bundleCards`:
 *      syntax `precheck` + `remotionLockSuffix` + `sucrase` closure transpile + user `.css`
 *      + Tailwind CSS) and loads them via `createCardLoader` + `stageHostModules`.
 *   3. Injects/replaces `<style data-pc-card-style="...">` in `document.head`, registers user
 *      cards into `src/kernel/registry.ts` (with built-in collision protection), updates
 *      `setUserCardSources`, refreshes card audio hooks, and notifies subscribers via
 *      `noteCardsUpdated` + `pc-cards-synced`.
 *   4. Connects to `ws://<host>/__pc_ws` with auto-reconnect to receive live `pc:card-sync`
 *      and `pc:render-node` push notifications (forwarding them via `CustomEvent` so
 *      `src/online/**` stays strictly below `src/editor/**` in `src/layering.test.mjs`).
 */
import type { CardDef } from "../../kernel/types.ts";
import {
  allCards,
  noteCardsUpdated,
  registerCards,
  resetCards,
  setUserCardSources,
} from "../../kernel/registry.ts";
import { bundleCards, CARD_RUNTIME_VERSION } from "./transpile.browser.ts";
import { createCardLoader, type CardLoader } from "./loader.ts";
import { stageHostModules } from "./hostModules.ts";
import type { CardBundle } from "./protocol.ts";

const STYLE_ATTR = "data-pc-card-style";
const DESKTOP_PROD = !import.meta.env.DEV && import.meta.env.VITE_PC_ONLINE !== "1" && typeof window !== "undefined";

export interface DesktopCardRuntimeOptions {
  builtinCards: readonly CardDef<any>[];
  onReloaded?: () => void;
}

interface UserSourcesResponse {
  ok?: boolean;
  entries?: string[];
  files?: Record<string, { body: string; hash: string }>;
}

const baseOfEntry = (entry: string) =>
  entry.replace(/^src\/cards\/user\//, "").replace(/\.tsx$/, "");

let started = false;
let builtinSnapshot: readonly CardDef<any>[] = [];
let onReloadedHook: (() => void) | undefined;
let loader: CardLoader | null = null;
let inflight: Promise<void> | null = null;
let pendingReload = false;
let initialDone = false;
let lastSourceSig: string | null = null;
let wsStarted = false;

function ensureLoader(): CardLoader {
  if (loader) return loader;
  const doc = document;
  loader = createCardLoader({
    runtime: CARD_RUNTIME_VERSION,
    host: stageHostModules,
    onStyles(entry, cssFiles) {
      const previous = [...doc.head.querySelectorAll<HTMLStyleElement>(`style[${STYLE_ATTR}]`)].filter(
        (style) => style.getAttribute(STYLE_ATTR) === entry,
      );
      const anchor = previous[0] ?? null;
      for (const css of cssFiles) {
        if (!css) continue;
        const style = doc.createElement("style");
        style.setAttribute(STYLE_ATTR, entry);
        style.textContent = css;
        doc.head.insertBefore(style, anchor);
      }
      for (const style of previous) style.remove();
    },
  });
  return loader;
}

async function runReloadPass(): Promise<void> {
  if (!DESKTOP_PROD || typeof window === "undefined") return;
  let data: UserSourcesResponse;
  try {
    const res = await fetch("/api/cards/user-sources", { cache: "no-store" });
    if (!res.ok) return;
    data = (await res.json()) as UserSourcesResponse;
  } catch {
    return;
  }
  const entries = Array.isArray(data.entries) ? data.entries : [];
  const files = data.files && typeof data.files === "object" ? data.files : {};
  const sig = JSON.stringify([entries, Object.keys(files).sort().map((k) => [k, files[k]?.hash ?? ""])]);
  if (initialDone && sig === lastSourceSig) return;
  lastSourceSig = sig;

  const bundled = entries.length
    ? await bundleCards({ entries, read: (key) => files[key] ?? null })
    : [];

  const okBundles: CardBundle[] = [];
  for (const r of bundled) {
    if (r.ok) {
      okBundles.push(r.bundle);
    } else {
      console.warn("[desktopCardRuntime] Failed to transpile user card:", r.entry, r.state);
    }
  }

  const cardLoader = ensureLoader();
  const loadResults = await cardLoader.setBundles(okBundles);
  for (const r of loadResults) {
    if (!r.ok) {
      console.warn("[desktopCardRuntime] Failed to load user card:", r.entry, r.state);
    }
  }

  // Reinstall built-in cards + newly loaded user cards (preserving built-in collision priority)
  resetCards();
  registerCards([...builtinSnapshot]);
  const taken = new Set(allCards().map((c) => c.id));
  const safeUserDefs = cardLoader.cards().filter((c) => {
    if (taken.has(c.id)) {
      console.warn(`[desktopCardRuntime] Card id "${c.id}" collides with an existing card; skipped.`);
      return false;
    }
    taken.add(c.id);
    return true;
  });
  registerCards(safeUserDefs);

  // Sync raw user sources into registry for .proc packing and cardAudio sourceVersion
  const userFiles: Record<string, string> = {};
  const userFileOf: Record<string, string> = {};
  const userDeps: Record<string, string> = {};
  for (const [rel, item] of Object.entries(files)) {
    if (!item || typeof item.body !== "string") continue;
    userDeps[`/${rel}`] = item.body;
    if (/^src\/cards\/user\/[^/]+\.tsx$/.test(rel)) {
      userFiles[baseOfEntry(rel)] = item.body;
    }
  }
  for (const r of loadResults) {
    if (!r.ok) continue;
    const base = baseOfEntry(r.entry);
    for (const id of r.cardIds) {
      if (!userFileOf[id]) userFileOf[id] = base;
    }
  }
  setUserCardSources(userFiles, userFileOf, userDeps);
  onReloadedHook?.();
  noteCardsUpdated(Date.now());
  window.dispatchEvent(new Event("pc-cards-synced"));
  initialDone = true;
}

export function reloadDesktopUserCards(): Promise<void> {
  if (!DESKTOP_PROD || typeof window === "undefined") return Promise.resolve();
  if (inflight) {
    pendingReload = true;
    return inflight.then(() => (inflight ?? Promise.resolve()));
  }
  const run = async () => {
    try {
      do {
        pendingReload = false;
        await runReloadPass();
      } while (pendingReload);
    } finally {
      inflight = null;
    }
  };
  inflight = run();
  return inflight;
}

function connectStandaloneWs(): void {
  if (!DESKTOP_PROD || typeof window === "undefined" || wsStarted) return;
  wsStarted = true;
  let backoff = 400;

  const open = () => {
    let ws: WebSocket;
    try {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(`${proto}//${window.location.host}/__pc_ws`);
    } catch {
      setTimeout(open, backoff);
      backoff = Math.min(backoff * 2, 10_000);
      return;
    }
    ws.addEventListener("open", () => {
      backoff = 400;
    });
    ws.addEventListener("message", (ev) => {
      let msg: any;
      try {
        msg = JSON.parse(String(ev.data ?? ""));
      } catch {
        return;
      }
      if (!msg || msg.type !== "custom" || typeof msg.event !== "string") return;
      if (msg.event === "pc:card-sync") {
        const data = msg.data && typeof msg.data === "object" ? msg.data : {};
        window.dispatchEvent(new CustomEvent("pc:ws-card-sync", { detail: data }));
        const noticeType = data.notice && typeof data.notice === "object" ? data.notice.type : null;
        if (data.type === "changed" || (data.type === "notice" && (noticeType === "installed" || noticeType === "conflict"))) {
          void reloadDesktopUserCards();
        }
      } else if (msg.event === "pc:render-node") {
        window.dispatchEvent(new CustomEvent("pc:ws-render-node", { detail: msg.data ?? {} }));
      }
    });
    ws.addEventListener("close", () => {
      setTimeout(open, backoff);
      backoff = Math.min(backoff * 2, 10_000);
    });
    ws.addEventListener("error", () => {
      try { ws.close(); } catch { /* ignore */ }
    });
  };

  open();
}

export function startDesktopCardRuntime(opts: DesktopCardRuntimeOptions): Promise<void> {
  if (!DESKTOP_PROD || typeof window === "undefined") return Promise.resolve();
  builtinSnapshot = opts.builtinCards;
  onReloadedHook = opts.onReloaded;
  if (!started) {
    started = true;
    connectStandaloneWs();
    return reloadDesktopUserCards();
  }
  return inflight ?? Promise.resolve();
}

export async function ensureDesktopCardsReady(opts?: { refresh?: boolean }): Promise<void> {
  if (!DESKTOP_PROD || typeof window === "undefined") return;
  if (opts?.refresh || !initialDone) {
    await reloadDesktopUserCards();
    return;
  }
  if (inflight) await inflight;
}
