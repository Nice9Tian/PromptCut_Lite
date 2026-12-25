/**
 * Nesting counter for Agent tools executing on the page.
 * Lives in `src/store/` so both `src/ai/mcpExecutor.ts` and `src/editor/userEditing.ts`
 * can access it without creating an `ai -> editor` reverse dependency.
 */
let agentToolDepth = 0;

export function beginAgentTool(): void {
  agentToolDepth += 1;
}

export function endAgentTool(): void {
  agentToolDepth = Math.max(0, agentToolDepth - 1);
}

/** Whether any tool that the Agent had the page run is currently executing. */
export function agentToolRunning(): boolean {
  return agentToolDepth > 0;
}
