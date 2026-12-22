import { AsyncLocalStorage } from 'async_hooks';

/**
 * Links content writers to the agent request they run in (if any), without a dependency from the
 * write helpers on the agent API. The MCP coordinator checks its runtime generation right before
 * the first write and learns whether anything was written, so a reconfiguration is reported before
 * a write ("nothing applied, retry") and never after one ("applied", plus a warning).
 */
export interface AgentWriteState {
  /** Throws when the runtime changed since the request started. */
  assertCurrent(): void;
  wrote: boolean;
}

export const agentWriteContext = new AsyncLocalStorage<AgentWriteState>();

/** Called by content writers before they publish; a no-op outside agent requests. */
export function noteAgentWrite(): void {
  const state = agentWriteContext.getStore();
  if (!state) return;
  if (!state.wrote) state.assertCurrent();
  state.wrote = true;
}
