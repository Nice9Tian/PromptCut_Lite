import { newId, type Cut, type Project, type Track } from "./projectTypes.ts";

/**
 * Default cut count: new projects and legacy files without a `cuts` field only get "Cut 1" added;
 * the rest are created by the user or Agent (user decision, 2026-10-20: "3 cuts by default is
 * unexpected: the user didn't create that many, so keeping just one is enough").
 * Projects that already carry `cuts` are kept as is without pruning.
 */
export const DEFAULT_CUT_COUNT = 1;
const DEFAULT_CUT_DURATION = 30;

function emptyTracks(): Track[] {
  return [
    { id: newId("t"), name: "Track 1", clips: [] },
    { id: newId("t"), name: "Track 2", clips: [] },
  ];
}

/** Next default name: Cut N, N = max of existing "Cut numbers" + 1 */
export function nextCutName(cuts: Cut[]): string {
  let max = 0;
  for (const c of cuts) {
    const m = /^(?:剪辑|Cut)\s*(\d+)$/.exec(c.name.trim()); // i18n-allow
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return `Cut ${max + 1}`;
}

/**
 * Normalizes project into a valid multi-cut shape. Idempotent, called once on load:
 *   - No `cuts`: current `tracks` becomes "Cut 1" (no empty cuts added when `DEFAULT_CUT_COUNT` is 1);
 *   - `activeCutId` not in `cuts`: take the first cut;
 *   - The active cut entry should not carry `tracks` (content lives on `Project`). If it does and
 *     `Project.tracks` is empty, bring it in: this happens when the file was manually edited,
 *     preferring to preserve content; otherwise drop what is in the entry;
 *   - Parked cut entries missing `tracks` / `duration` get empty ones padded.
 */
export function normalizeCuts(p: Project): Project {
  let cuts: Cut[] = Array.isArray(p.cuts) ? p.cuts.map((c) => ({ ...c })) : [];
  let tracks = p.tracks;
  let duration = p.duration;

  if (cuts.length === 0) {
    cuts = [{ id: "cut-1", name: "Cut 1" }];
    for (let i = 2; i <= DEFAULT_CUT_COUNT; i++) {
      cuts.push({ id: `cut-${i}`, name: `Cut ${i}`, tracks: emptyTracks(), duration: DEFAULT_CUT_DURATION });
    }
  }
  let activeId = p.activeCutId;
  if (!activeId || !cuts.some((c) => c.id === activeId)) activeId = cuts[0].id;

  cuts = cuts.map((c) => {
    if (c.id === activeId) {
      if (c.tracks && tracks.length === 0) {
        tracks = c.tracks;
        if (typeof c.duration === "number") duration = c.duration;
      }
      const { tracks: _t, duration: _d, transitions: _x, ...rest } = c;
      return rest;
    }
    return {
      ...c,
      tracks: Array.isArray(c.tracks) ? c.tracks : emptyTracks(),
      duration: typeof c.duration === "number" && c.duration > 0 ? c.duration : DEFAULT_CUT_DURATION,
      transitions: Array.isArray(c.transitions) ? c.transitions : [],
    };
  });

  return { ...p, tracks, duration, cuts, activeCutId: activeId };
}

/**
 * Switch to another cut. Current content (`tracks` / `duration` / playhead `t`) is saved back to
 * its entry, and the target's content is swapped in.
 * Returns new project and target playhead when last left. Returns as is if target is current.
 */
export function switchCut(p: Project, cutId: string, t: number): { project: Project; t: number } {
  const q = normalizeCuts(p);
  if (cutId === q.activeCutId) return { project: q, t };
  const target = q.cuts!.find((c) => c.id === cutId);
  if (!target) throw new Error(`Cut not found ${cutId}`);

  const cuts = q.cuts!.map((c) => {
    if (c.id === q.activeCutId) return { ...c, tracks: q.tracks, duration: q.duration, transitions: q.transitions ?? [], t };
    if (c.id === cutId) {
      const { tracks: _t, duration: _d, transitions: _x, t: _pt, ...rest } = c;
      return rest;
    }
    return c;
  });
  return {
    project: { ...q, tracks: target.tracks ?? emptyTracks(), duration: target.duration ?? DEFAULT_CUT_DURATION, transitions: target.transitions ?? [], cuts, activeCutId: cutId },
    t: target.t ?? 0,
  };
}
