/**
 * Narrow remote-asset & document-link state holder shared by `src/online/mediaUploadQueue.ts`
 * and `src/editor/media/assetTiers.ts`.
 *
 * Lives in `src/render/` so `src/online/` does not reach upward into `src/editor/`.
 */
import { tr } from "../i18n/index.ts";

export interface LinkLike {
  request(msg: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
}

export interface RemoteAssets {
  /** API base URL of the remote asset service, of the form `http://<ip>:<port>/api/asset` */
  base: string;
  /** Account cache identity is project scoped even when the public base is shared. */
  accountProjectId?: string;
  /** Get a read-only asset ticket; returns null if none is available (then it is omitted, and the asset service replies 401) */
  ticket?: (() => Promise<string | null>) & { info?: (opts?: { force?: boolean }) => Promise<{ ticket: string; exp: number } | null> };
}

let docLink: LinkLike | null = null;
let remote: RemoteAssets | null = null;
const remoteListeners = new Set<() => void>();

export function getDocLink(): LinkLike | null {
  return docLink;
}

export function setDocLink(next: LinkLike | null): void {
  docLink = next;
}

export function docRequest(msg: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
  if (!docLink) return Promise.reject(new Error(tr("Not connected to the document service")));
  return docLink.request(msg, timeoutMs);
}

export function hasDocLink(): boolean {
  return !!docLink;
}

export function getRemoteAssets(): RemoteAssets | null {
  return remote;
}

export function setRemoteAssetsState(next: RemoteAssets | null): void {
  remote = next;
}

/** Whether the current connection is a remote asset service (base URL); null for local */
export function remoteAssetBase(): string | null {
  return remote?.base ?? null;
}

/** Whether the current remote asset service belongs to an account cloud project; null otherwise */
export function remoteAccountProjectId(): string | null {
  return remote?.accountProjectId ?? null;
}

/** The current remote asset service's read-only ticket together with its expiry time; null for local */
export async function remoteAssetTicketInfo(force = false): Promise<{ ticket: string; exp: number } | null> {
  const info = remote?.ticket?.info;
  if (!info) return null;
  try { return await info({ force }); } catch { return null; }
}

/** The current remote asset service's read-only ticket; null for local */
export async function remoteAssetTicket(): Promise<string | null> {
  if (!remote?.ticket) return null;
  try { return (await remote.ticket()) || null; } catch { return null; }
}

/** Notified when the remote asset service changes (entering / leaving a shared project); returns an unsubscribe function */
export function subscribeRemoteAssets(cb: () => void): () => void {
  remoteListeners.add(cb);
  return () => { remoteListeners.delete(cb); };
}

export function notifyRemoteAssets(): void {
  for (const l of [...remoteListeners]) {
    try { l(); } catch { /* A broken subscriber does not affect the others */ }
  }
}

export function clearRemoteAssetListenersForTest(): void {
  remoteListeners.clear();
}

/** Request headers carrying the current asset ticket (`Authorization: Bearer`); an empty object for the local asset service */
export async function assetAuthHeaders(): Promise<Record<string, string>> {
  if (!remote?.ticket) return {};
  try {
    const t = await remote.ticket();
    return t ? { Authorization: `Bearer ${t}` } : {};
  } catch {
    return {};
  }
}
