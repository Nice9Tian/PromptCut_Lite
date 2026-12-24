import { useSyncExternalStore } from "react";
import { tr } from "../i18n/index.ts";
import { getSkinMode, setSkinMode, subscribeSkin } from "../skins/useSkin";
import { actions, getState, subscribe as subscribeProject } from "../store/project";
import { isRailCollapsed, setRailCollapsed, subscribeRails } from "./sideRails";
import { effectiveActive, isSectionItem, SECTION_IDS, type SectionId } from "./dock/railLayout";
import { activateRailItem, getRailLayout, subscribeRailLayout } from "./dock/railStore";
import type { EmbedDraftBridge } from "./embedDraftBridge";
import {
  isAllowedParentOrigin,
  normalizeHttpOrigin,
  parseEmbedOrigins,
  resolveParentTargetOrigin,
} from "./embedOrigin";
import {
  embedHideHeader,
  embedHideRail,
  embedRailSide,
  embedSkinFamily,
  embedThemeParam,
  isEmbedMode,
  isHostChrome,
  nonNegativePxParam,
  queryParams,
} from "./embedQuery";

declare const __PC_EMBED_ORIGINS__: readonly string[] | undefined;

const ONLINE_BUILD = typeof import.meta.env !== "undefined" && import.meta.env.VITE_PC_ONLINE === "1";

let activeParentOrigin: string | null = null;

function configuredEmbedOrigins(): string[] {
  if (ONLINE_BUILD) return [];
  const raw = typeof __PC_EMBED_ORIGINS__ !== "undefined" ? __PC_EMBED_ORIGINS__ : [];
  return parseEmbedOrigins(raw);
}

export {
  embedHideHeader,
  embedHideRail,
  embedRailSide,
  embedSkinFamily,
  embedThemeParam,
  isEmbedMode,
  isHostChrome,
};

/**
 * Embed mode detection and parent-shell bridge for hosting PromptCut inside an
 * external workspace shell (such as OpenCode / yj-studio) where an external
 * agent drives PromptCut via MCP and the built-in AI chat sidebar is hidden.
 *
 * Query parameters (all opt-in; standalone behavior is unchanged when absent):
 *   - `?embed=1` (or any non-empty value other than `0` / `false`) or `?hideAi=1`
 *     enables embed mode and hides the built-in AI chat sidebar.
 *   - `?rail=right` places the tool drawer (and icon rail, if visible) on the
 *     right side of the preview canvas instead of the left.
 *   - `?chrome=host` (or individual `?hideRail=1` and `?hideHeader=1`) lets the
 *     host shell render its own unified top bar and tool rail while delegating
 *     the actual editing drawers and native dialogs to PromptCut.
 *   - `?skin=minimal` selects the neutral monochrome studio skin (`minimal-dark` /
 *     `minimal-light`); auto-enabled when `chrome=host`.
 *   - `?theme=light|dark` applies an initial light/dark skin without overwriting
 *     the user's standalone localStorage skin preference.
 *   - `?leftInset=<px>&rightInset=<px>` reserves horizontal space on the upper
 *     editor row for host-rendered sidebars while letting the bottom timeline
 *     span 100% full width.
 *
 * Host <-> iframe postMessage protocol:
 *   Incoming (parent -> iframe):
 *     - `{ type: "promptcut:setTheme" | "promptcut:set-theme" | "yj-studio:theme", theme: "light" | "dark" }`
 *     - `{ type: "promptcut:setSection", section: SectionId | null, toggle?: boolean }`
 *     - `{ type: "promptcut:command", command: "undo" | "redo" | "openProjects" | "openVoice" | "openExport" | "save" }`
 *     - `{ type: "promptcut:setInsets", left?: number, right?: number }`
 *     - `{ type: "promptcut:listDrafts" }`
 *     - `{ type: "promptcut:openDraft", id: string }`
 *     - `{ type: "promptcut:createDraft", name?: string }`
 *     - `{ type: "promptcut:renameDraft", id: string, name: string }`
 *     - `{ type: "promptcut:ping" | "yj-studio:ping" }`
 *   Outgoing (iframe -> parent):
 *     - `{ type: "promptcut:ready", embed: true, theme, rail, hostChrome }`
 *     - `{ type: "promptcut:state", activeSection, drawerOpen, projectName, dirty, canUndo, canRedo, theme, sections }`
 *     - `{ type: "promptcut:layout", upperHeight }`
 *     - `{ type: "promptcut:drafts", activeDraftId, drafts: [{ id, name, updatedAt, clipCount }] }`
 */

function normalizeTheme(value: unknown): "light" | "dark" | null {
  if (value === "light" || value === "dark") return value;
  return null;
}

// ── Upper-row host insets (for full-width bottom timeline) ───────────
export interface HostInsets {
  left: number;
  right: number;
}

function readInitialInsets(): HostInsets {
  const q = queryParams();
  return {
    left: nonNegativePxParam(q, "leftInset"),
    right: nonNegativePxParam(q, "rightInset"),
  };
}

let hostInsets: HostInsets = readInitialInsets();
const insetListeners = new Set<() => void>();

export function getHostInsets(): HostInsets {
  return hostInsets;
}

export function setHostInsets(next: Partial<HostInsets>): void {
  const left = typeof next.left === "number" && Number.isFinite(next.left) ? Math.max(0, Math.round(next.left)) : hostInsets.left;
  const right = typeof next.right === "number" && Number.isFinite(next.right) ? Math.max(0, Math.round(next.right)) : hostInsets.right;
  if (left === hostInsets.left && right === hostInsets.right) return;
  hostInsets = { left, right };
  for (const fn of insetListeners) fn();
}

function subscribeHostInsets(fn: () => void): () => void {
  insetListeners.add(fn);
  return () => { insetListeners.delete(fn); };
}

export function useHostInsets(): HostInsets {
  return useSyncExternalStore(subscribeHostInsets, getHostInsets, getHostInsets);
}

let lastReportedUpperHeight = -1;

/** Report the live upper-row pixel height so the host shell can align its sidebars with the bottom timeline. */
export function reportUpperRowHeight(height: number): void {
  if (!isEmbedMode()) return;
  const rounded = Math.max(0, Math.round(height));
  if (rounded <= 0 || rounded === lastReportedUpperHeight) return;
  lastReportedUpperHeight = rounded;
  postToParent({ type: "promptcut:layout", upperHeight: rounded });
}

/** Notify the embedding host shell when the user quotes a clip/overlay/transition in mobile embed mode. */
export function emitQuoteClip(detail: { clipId: string; label: string; cardId?: string; kind?: string }): void {
  if (!isEmbedMode()) return;
  postToParent({ type: "promptcut:quoteClip", ...detail });
}

function sectionDescriptors(): { id: SectionId; label: string }[] {
  const labels: Record<SectionId, string> = {
    library: tr("Media library"),
    animations: tr("Animation"),
    effects: tr("Effects"),
    edit: tr("Edit"),
    captions: tr("Captions"),
  };
  return SECTION_IDS.map((id) => ({ id, label: labels[id] }));
}

const COMMAND_MAP: Record<string, string> = {
  undo: "undo",
  redo: "redo",
  openProjects: "open-projects",
  openVoice: "open-voice",
  openExport: "export-video",
  save: "save-project",
};

function postToParent(payload: Record<string, unknown>): void {
  try {
    if (typeof window === "undefined" || !window.parent || window.parent === window) return;
    const selfOrigin = typeof window.location !== "undefined" ? window.location.origin : null;
    const targetOrigin = resolveParentTargetOrigin(activeParentOrigin, selfOrigin, configuredEmbedOrigins());
    if (!targetOrigin) return;
    window.parent.postMessage(payload, targetOrigin);
  } catch {
    // ignore cross-origin postMessage errors
  }
}

function readHostState() {
  const layout = getRailLayout();
  const rawActive = effectiveActive(layout, "left");
  const activeSection: SectionId | null = rawActive && isSectionItem(rawActive) ? rawActive : null;
  const drawerOpen = !isRailCollapsed("left") && activeSection !== null;
  const store = getState();
  return {
    type: "promptcut:state",
    activeSection,
    drawerOpen,
    projectName: store.project.name || tr("Untitled"),
    dirty: !!store.dirty,
    canUndo: actions.canUndo(),
    canRedo: actions.canRedo(),
    theme: getSkinMode(),
    sections: sectionDescriptors(),
  };
}

/**
 * Initializes query-param theme/skin sync and parent <-> iframe postMessage bridge.
 * Safe no-op when not in embed mode.
 */
export function initEmbedBridge(): () => void {
  const family = embedSkinFamily();
  const initialTheme = embedThemeParam();
  if (initialTheme || family) {
    setSkinMode(initialTheme ?? getSkinMode(), { persist: false, family });
  }
  if (!isEmbedMode() || typeof window === "undefined") {
    return () => {};
  }

  document.documentElement.dataset.pcEmbed = "1";
  if (embedRailSide() === "right") document.documentElement.dataset.pcEmbedRail = "right";
  if (isHostChrome()) document.documentElement.dataset.pcHostChrome = "1";

  activeParentOrigin = null;
  let disposed = false;
  let lastStateJson = "";
  const emitState = (force = false) => {
    const state = readHostState();
    const json = JSON.stringify(state);
    if (!force && json === lastStateJson) return;
    lastStateJson = json;
    postToParent(state);
  };

  let draftBridgePromise: Promise<EmbedDraftBridge> | null = null;
  const getDraftBridge = (): Promise<EmbedDraftBridge> | null => {
    if (ONLINE_BUILD) return null;
    return (draftBridgePromise ??= import("./embedDraftBridge").then((m) =>
      m.createEmbedDraftBridge({ postToParent, emitState, isDisposed: () => disposed }),
    ));
  };

  const notifyReady = () => {
    postToParent({
      type: "promptcut:ready",
      embed: true,
      theme: getSkinMode(),
      rail: embedRailSide(),
      hostChrome: isHostChrome(),
    });
    emitState(true);
    if (lastReportedUpperHeight > 0) {
      postToParent({ type: "promptcut:layout", upperHeight: lastReportedUpperHeight });
    }
    if (!ONLINE_BUILD) {
      void getDraftBridge()?.then((b) => b.emitDrafts()).catch(() => {});
    }
  };

  const handleSetSection = (section: unknown, toggle: boolean) => {
    if (section === null || section === "") {
      setRailCollapsed("left", true);
      return;
    }
    if (typeof section !== "string" || !isSectionItem(section)) return;
    const active = effectiveActive(getRailLayout(), "left");
    if (toggle && !isRailCollapsed("left") && active === section) {
      setRailCollapsed("left", true);
      return;
    }
    activateRailItem(section, { expand: true });
  };

  const handleCommand = (command: unknown) => {
    if (typeof command !== "string") return;
    const mapped = COMMAND_MAP[command];
    if (!mapped) return;
    window.dispatchEvent(new CustomEvent("pc-titlebar-command", { detail: mapped }));
  };

  const onMessage = (event: MessageEvent) => {
    if (!window.parent || window.parent === window || event.source !== window.parent) return;
    const selfOrigin = typeof window.location !== "undefined" ? window.location.origin : null;
    if (!isAllowedParentOrigin(event.origin, selfOrigin, configuredEmbedOrigins())) return;
    activeParentOrigin = normalizeHttpOrigin(event.origin);
    const data = event.data;
    if (!data || typeof data !== "object") return;
    const msg = data as {
      type?: unknown;
      theme?: unknown;
      section?: unknown;
      toggle?: unknown;
      command?: unknown;
      left?: unknown;
      right?: unknown;
      id?: unknown;
      name?: unknown;
    };
    if (msg.type === "promptcut:setTheme" || msg.type === "promptcut:set-theme" || msg.type === "yj-studio:theme") {
      const next = normalizeTheme(msg.theme);
      if (next) setSkinMode(next, { persist: false, family });
    } else if (msg.type === "promptcut:setSection") {
      handleSetSection(msg.section, Boolean(msg.toggle));
    } else if (msg.type === "promptcut:command") {
      handleCommand(msg.command);
    } else if (msg.type === "promptcut:setInsets") {
      setHostInsets({
        ...(typeof msg.left === "number" ? { left: msg.left } : {}),
        ...(typeof msg.right === "number" ? { right: msg.right } : {}),
      });
    } else if (!ONLINE_BUILD && msg.type === "promptcut:listDrafts") {
      void getDraftBridge()?.then((b) => b.emitDrafts()).catch(() => {});
    } else if (!ONLINE_BUILD && msg.type === "promptcut:openDraft" && typeof msg.id === "string") {
      const id = msg.id;
      void getDraftBridge()?.then((b) => b.openDraft(id)).catch(() => {});
    } else if (!ONLINE_BUILD && msg.type === "promptcut:createDraft") {
      const name = typeof msg.name === "string" ? msg.name : undefined;
      void getDraftBridge()?.then((b) => b.createDraft(name)).catch(() => {});
    } else if (!ONLINE_BUILD && msg.type === "promptcut:renameDraft" && typeof msg.id === "string" && typeof msg.name === "string") {
      const id = msg.id;
      const name = msg.name;
      void getDraftBridge()?.then((b) => b.renameDraft(id, name)).catch(() => {});
    } else if (msg.type === "yj-studio:ping" || msg.type === "promptcut:ping") {
      notifyReady();
    }
  };

  window.addEventListener("message", onMessage);
  const unsubProject = subscribeProject(() => emitState(false));
  const unsubRail = subscribeRailLayout(() => emitState(false));
  const unsubCollapse = subscribeRails(() => emitState(false));
  const unsubSkin = subscribeSkin(() => emitState(false));

  // In host-chrome mode, if no explicit ?draft= / ?open= / ?join= was given and local drafts exist,
  // auto-open the first draft so the workspace sidebar highlights an active real draft immediately.
  const q = queryParams();
  if (!ONLINE_BUILD && isHostChrome() && q && !q.has("draft") && !q.has("open") && !q.has("join")) {
    void getDraftBridge()?.then((b) => b.autoOpenInitialDraft()).catch(() => {});
  }

  notifyReady();

  return () => {
    disposed = true;
    activeParentOrigin = null;
    window.removeEventListener("message", onMessage);
    unsubProject();
    unsubRail();
    unsubCollapse();
    unsubSkin();
    delete document.documentElement.dataset.pcEmbed;
    delete document.documentElement.dataset.pcEmbedRail;
    delete document.documentElement.dataset.pcHostChrome;
  };
}
