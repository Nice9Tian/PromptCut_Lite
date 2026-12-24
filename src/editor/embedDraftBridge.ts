import { tr } from "../i18n/index.ts";
import { actions, getState } from "../store/project";
import { getActiveDraftId, listDrafts, newDraftId, openDraft, saveDraft, setActiveDraftId } from "./io/drafts";
import { newProject } from "./io/proc";

export interface EmbedDraftBridge {
  emitDrafts(): Promise<void>;
  openDraft(id: string): Promise<void>;
  createDraft(rawName?: string): Promise<void>;
  renameDraft(id: string, rawName: string): Promise<void>;
  autoOpenInitialDraft(): Promise<void>;
}

interface EmbedDraftBridgeHost {
  postToParent(payload: Record<string, unknown>): void;
  emitState(force?: boolean): void;
  isDisposed(): boolean;
}

/**
 * Desktop-only multi-draft bridge for embed mode.
 *
 * Loaded dynamically from `embedMode.ts` only when `!ONLINE_BUILD` so online
 * builds prune all local-draft `/api/projects*` and `/api/cards/install` code.
 */
export function createEmbedDraftBridge({ postToParent, emitState, isDisposed }: EmbedDraftBridgeHost): EmbedDraftBridge {
  let draftOpBusy = false;

  const emitDrafts = async () => {
    if (isDisposed()) return;
    try {
      const list = await listDrafts();
      if (isDisposed()) return;
      const drafts = list
        .filter((d) => !d.broken)
        .map((d) => ({
          id: d.id,
          name: d.name,
          updatedAt: d.updatedAt,
          clipCount: d.clips,
        }));
      postToParent({
        type: "promptcut:drafts",
        activeDraftId: getActiveDraftId(),
        drafts,
      });
    } catch {
      // ignore if draft API is unavailable
    }
  };

  const autoSaveCurrentIfDirty = async () => {
    const curId = getActiveDraftId();
    if (curId && getState().dirty) {
      try {
        await saveDraft(curId);
      } catch {
        // best-effort autosave before switching
      }
    }
  };

  const handleOpenDraft = async (id: string) => {
    if (!id || draftOpBusy || isDisposed()) return;
    if (id === getActiveDraftId()) {
      await emitDrafts();
      return;
    }
    draftOpBusy = true;
    try {
      await autoSaveCurrentIfDirty();
      await openDraft(id);
      setActiveDraftId(id);
      if (!isDisposed()) {
        emitState(true);
        await emitDrafts();
      }
    } catch {
      await emitDrafts();
    } finally {
      draftOpBusy = false;
    }
  };

  const handleCreateDraft = async (rawName?: string) => {
    if (draftOpBusy || isDisposed()) return;
    draftOpBusy = true;
    try {
      await autoSaveCurrentIfDirty();
      const name = (rawName || "").trim() || tr("Untitled");
      const id = newDraftId();
      newProject(name);
      actions.addCardClip("blur-text", 0, {
        duration: 4,
        params: { text: name, subtext: tr("Created in workspace") },
      });
      actions.select([]);
      actions.seek(1.0);
      setActiveDraftId(id);
      await saveDraft(id);
      if (!isDisposed()) {
        emitState(true);
        await emitDrafts();
      }
    } catch {
      await emitDrafts();
    } finally {
      draftOpBusy = false;
    }
  };

  const handleRenameDraft = async (id: string, rawName: string) => {
    const name = rawName.trim();
    if (!id || !name || draftOpBusy || isDisposed()) return;
    draftOpBusy = true;
    try {
      if (id === getActiveDraftId()) {
        actions.setProjectMeta({ name });
        await saveDraft(id);
      } else {
        const res = await fetch(`/api/projects/${encodeURIComponent(id)}`);
        if (res.ok) {
          const doc = await res.json();
          if (doc && typeof doc === "object") {
            if (doc.project && typeof doc.project === "object") doc.project.name = name;
            else doc.name = name;
            await fetch(`/api/projects/${encodeURIComponent(id)}`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(doc),
            });
          }
        }
      }
      if (!isDisposed()) {
        emitState(true);
        await emitDrafts();
      }
    } catch {
      // ignore rename errors
    } finally {
      draftOpBusy = false;
    }
  };

  const autoOpenInitialDraft = async () => {
    if (isDisposed()) return;
    try {
      const list = await listDrafts();
      if (isDisposed()) return;
      const first = list.find((d) => !d.broken);
      if (first && !getActiveDraftId()) {
        await handleOpenDraft(first.id);
        return;
      }
      await emitDrafts();
    } catch {
      // ignore if draft API is unavailable
    }
  };

  return {
    emitDrafts,
    openDraft: handleOpenDraft,
    createDraft: handleCreateDraft,
    renameDraft: handleRenameDraft,
    autoOpenInitialDraft,
  };
}
