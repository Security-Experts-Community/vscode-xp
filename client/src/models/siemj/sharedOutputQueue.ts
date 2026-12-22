import * as vscode from 'vscode';

import { RuntimeQueue } from './runtimeQueue';

/**
 * One queue for everything that mutates the shared output of a session (graphs, table DBs,
 * tmp/<root>): manual builds, unit/integration runs, MCP builds, shared results and Check MR.
 * Manual builds used to be guarded only by the UI's "a command is running" flag, so an MCP build,
 * a results run or a unit test from an editor could run meanwhile and have its artifacts or
 * tmp/<root> deleted under it. Reentrant: nested operations of the same chain do not wait.
 */
export function runInSharedOutput<T>(config: { getBaseOutputDirectoryPath?(): string }, operation: () => Promise<T> | Thenable<T>): Promise<T> {
  let key: string | undefined;
  // Without a resolvable output there is nothing shared to protect; the operation reports its own error.
  try { key = typeof config.getBaseOutputDirectoryPath === 'function' ? config.getBaseOutputDirectoryPath() : undefined; } catch { key = undefined; }
  if (!key) return Promise.resolve(operation());
  if (!RuntimeQueue.isBusy(key)) return RuntimeQueue.run(key, async () => operation());
  // Say why nothing happens yet instead of looking ignored.
  return Promise.resolve(vscode.window.withProgress({
    location: vscode.ProgressLocation.Window,
    title: vscode.env.language.startsWith('ru') ? 'XP: ожидание завершения другой операции SDK…' : 'XP: waiting for another SDK operation…'
  }, () => RuntimeQueue.run(key, async () => operation())));
}
