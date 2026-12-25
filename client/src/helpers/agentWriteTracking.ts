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

export function assertAgentWriteCurrent(): void {
  const state = agentWriteContext.getStore();
  if (state && !state.wrote) state.assertCurrent();
}

export function markAgentWriteApplied(): void {
  const state = agentWriteContext.getStore();
  if (state) state.wrote = true;
}

/** For writers that commit to the operation before starting the write. */
export function noteAgentWrite(): void {
  assertAgentWriteCurrent();
  markAgentWriteApplied();
}
