import * as vscode from 'vscode';
import { AsyncLocalStorage } from 'async_hooks';

import { AgentError } from './contracts';
import { agentWriteContext, AgentWriteState } from '../helpers/agentWriteTracking';

/**
 * Shared UI/MCP operation coordination.
 *
 * Serializing only MCP jobs would leave UI runs competing for the same
 * runtime, so coordination is built above the existing mechanisms instead of
 * replacing them:
 * - `RuntimeQueue` (inside the replay/diagnostic seams) still serializes
 *   mutable SDK runtimes per output directory - both UI and MCP runs funnel
 *   through the very same queue keys.
 * - `ExtensionState`/`CommandHelper.singleExecutionCommand` keep guarding the
 *   full build commands.
 * - This coordinator adds generation fencing (KBT/output/product changes
 *   invalidate running jobs), request rejection after shutdown, and drain.
 *
 * Independent reads never wait for a long correlation run: they touch source
 * files, which SDK runs do not modify.
 */
export class OperationCoordinator implements vscode.Disposable {
  private generation = 0;
  private lastInvalidationReason: string | undefined;
  private disposed = false;
  private readonly onInvalidatedHandlers = new Array<(reason: string) => void>();
  private readonly calls = new Set<Promise<unknown>>();
  private readonly cancellations = new Set<vscode.CancellationTokenSource>();
  private readonly context = new AsyncLocalStorage<vscode.CancellationToken>();

  /** Own foreground RPCs as well as background jobs, including SDK import previews. */
  public async run<T>(operation: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    this.assertAcceptingRequests();
    const generation = this.generation, cancellation = new vscode.CancellationTokenSource();
    const abort = () => cancellation.cancel();
    signal?.addEventListener('abort', abort, {once: true});
    if (signal?.aborted) abort();
    this.cancellations.add(cancellation);
    const reconfigured = () => new AgentError('RECONFIGURATION_REQUIRED', 'The runtime changed while the request was running; nothing was written.');
    const writes: AgentWriteState = { wrote: false, assertCurrent: () => { if (generation !== this.generation) throw reconfigured(); } };
    const running = Promise.resolve().then(() => this.context.run(cancellation.token, () => agentWriteContext.run(writes, async () => {
      this.assertAcceptingRequests();
      if (cancellation.token.isCancellationRequested) throw new AgentError('CANCELLED', 'The MCP request was cancelled.');
      const result = await operation();
      if (generation !== this.generation) {
        // Before a write the request is refused (the writers check the generation first). After one,
        // the content was changed: reporting an error would invite a second, duplicate apply.
        if (!writes.wrote) throw reconfigured();
        const warning = 'The runtime was reconfigured while this request ran; its change WAS applied. Re-run previews before further edits.';
        if (result && typeof result === 'object' && !Array.isArray(result)) {
          const value = result as Record<string, unknown>;
          return { ...value, reconfigured: true, warnings: [...(Array.isArray(value.warnings) ? value.warnings : []), warning] } as T;
        }
      }
      return result;
    })));
    this.calls.add(running);
    try { return await running; }
    finally {this.calls.delete(running); this.cancellations.delete(cancellation); signal?.removeEventListener('abort', abort); cancellation.dispose();}
  }

  public token(): vscode.CancellationToken | undefined { return this.context.getStore(); }
  public async drain(): Promise<void> { await Promise.allSettled([...this.calls]); }

  /** Registers a callback fired on runtime reconfiguration (jobs go stale). */
  public onInvalidated(handler: (reason: string) => void): void {
    this.onInvalidatedHandlers.push(handler);
  }

  public currentGeneration(): number {
    return this.generation;
  }

  /** Marks running agent state stale; never silently mixes old and new worlds. */
  public invalidate(reason: string): void {
    this.generation += 1;
    this.lastInvalidationReason = reason;
    for (const cancellation of this.cancellations) cancellation.cancel();
    for (const handler of [...this.onInvalidatedHandlers]) {
      try {
        handler(reason);
      } catch {
        // Invalidation handlers must not break each other.
      }
    }
  }

  public invalidationReason(): string | undefined {
    return this.lastInvalidationReason;
  }

  /** Rejects new work after shutdown. */
  public assertAcceptingRequests(): void {
    if (this.disposed) {
      throw new AgentError('CAPABILITY_NOT_READY', 'The agent API is shutting down.');
    }
    if (!vscode.workspace.isTrusted) throw new AgentError('CAPABILITY_NOT_READY', 'The workspace must be trusted before agent tools can run.');
    if (this.token()?.isCancellationRequested) throw new AgentError('CANCELLED', 'The MCP request was cancelled.');
  }

  public dispose(): void {
    this.disposed = true;
    for (const cancellation of this.cancellations) cancellation.cancel();
  }
}

/**
 * Watches the settings that change the effective runtime world and bumps the
 * coordinator generation. The existing extension handler still
 * resets caches and offers a reload; this listener only fences agent state.
 */
export function watchAgentReconfiguration(
  coordinator: OperationCoordinator,
  subscriptions: vscode.Disposable[]
): void {
  const watchedSettings = [
    'xpConfig.kbtBaseDirectory',
    'xpConfig.kbtVersionsDirectory',
    'xpConfig.outputDirectoryPath',
    'xpConfig.toolExecutionMode',
    'xpConfig.lspMode',
    'xpConfig.lspServerExecutablePath',
    'xpConfig.formatterExecutablePath',
    'xpConfig.graphAppendixSource',
    'xpConfig.normalizationUnitAppendix',
    'xpConfig.docker'
  ];
  const watcher = vscode.workspace.onDidChangeConfiguration((event) => {
    if (watchedSettings.some((setting) => event.affectsConfiguration(setting))) {
      coordinator.invalidate('configuration-changed');
    }
  });
  // Losing trust requires a reload anyway; gaining it back re-enables work.
  const trustWatcher = vscode.workspace.onDidGrantWorkspaceTrust(() => {
    coordinator.invalidate('workspace-trust-changed');
  });
  const folderWatcher = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    coordinator.invalidate('workspace-folders-changed');
  });
  subscriptions.push(watcher, trustWatcher, folderWatcher);
}
