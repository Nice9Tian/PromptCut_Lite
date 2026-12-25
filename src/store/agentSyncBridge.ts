/**
 * Narrow bridge allowing `src/ai/mcpExecutor.ts` to call sync-layer hooks registered by
 * `src/editor/sync/syncManager.ts` without importing `src/editor/` from `src/ai/`.
 */
export interface AgentSyncHooks {
  issueAgentTicket(req: { reqId?: unknown; projectId?: unknown; conversation?: unknown }): Promise<void>;
  pageOpMark(): number | null;
  pageOpIdsSince(mark: number | null): string[];
}

const DEFAULT_HOOKS: AgentSyncHooks = {
  issueAgentTicket: async () => {},
  pageOpMark: () => null,
  pageOpIdsSince: () => [],
};

let hooks: AgentSyncHooks = DEFAULT_HOOKS;

export function registerAgentSyncHooks(next: AgentSyncHooks): void {
  hooks = next;
}

export function issueAgentTicket(req: { reqId?: unknown; projectId?: unknown; conversation?: unknown }): Promise<void> {
  return hooks.issueAgentTicket(req);
}

export function pageOpMark(): number | null {
  return hooks.pageOpMark();
}

export function pageOpIdsSince(mark: number | null): string[] {
  return hooks.pageOpIdsSince(mark);
}
