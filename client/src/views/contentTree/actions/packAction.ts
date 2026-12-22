import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { publishContentFileCAS, ContentFileConflictError } from '../../../helpers/contentFilePublisher';
import { withContentWriteLock } from '../../../helpers/resourceWriteCoordinator';
import { FileSystemHelper } from '../../../helpers/fileSystemHelper';
import { contentMutationMessage } from '../../../helpers/contentMutationMessages';
import { load, YAMLException } from 'js-yaml';

/** kbpack can report success when only the contracts were packed. */
export async function hasPackageDescriptor(directory: string): Promise<boolean> {
  const metadata = path.join(directory, '_meta');
  const file = path.join(metadata, 'metainfo.yaml');
  try {
    if (!(await fs.promises.lstat(metadata)).isDirectory() || !(await fs.promises.lstat(file)).isFile()) return false;
    const value = load(await fs.promises.readFile(file, 'utf8'));
    return !!value && typeof value === 'object' && !Array.isArray(value);
  } catch (error) {
    if (error instanceof YAMLException || ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code)) return false;
    throw error;
  }
}

export interface PackAction {
  run(packagePath: string, emitter: vscode.EventEmitter<string>, token?: vscode.CancellationToken): Promise<void>;
}

export function throwIfPackingCanceled(token?: vscode.CancellationToken): void {
  if (token?.isCancellationRequested) throw new vscode.CancellationError();
}

export interface PackageDestination { path: string; bytes?: Buffer; }

export async function capturePackageDestination(targetPath: string): Promise<PackageDestination> {
  const target = path.resolve(targetPath);
  FileSystemHelper.assertNoDirtyDocuments(target);
  let stat: fs.Stats;
  try { stat = await fs.promises.lstat(target); }
  catch (error) {
    if (error.code === 'ENOENT') return { path: target };
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new ContentFileConflictError(contentMutationMessage(
      'Для сохранения пакета нужен обычный файл.', 'A package destination must be an ordinary file.'));
  return { path: target, bytes: await fs.promises.readFile(target) };
}

/** A save dialog authorizes replacing only the version selected before packing. */
export async function publishPackedFile(stagedFile: string, targetPath: string, token?: vscode.CancellationToken,
  baseline?: PackageDestination): Promise<void> {
  throwIfPackingCanceled(token);
  const target = path.resolve(targetPath);
  const previous = baseline ?? await capturePackageDestination(target);
  const temporary = path.join(path.dirname(target), '.' + path.basename(target) + '.xp-' + randomUUID() + '.tmp');
  let owned = false;
  try {
    const handle = await fs.promises.open(temporary, 'wx');
    owned = true;
    await handle.close();
    await fs.promises.copyFile(stagedFile, temporary);
    throwIfPackingCanceled(token);
    await withContentWriteLock(target, async () => {
      const current = await capturePackageDestination(target);
      if (previous.path !== target || (previous.bytes === undefined
        ? current.bytes !== undefined : !current.bytes?.equals(previous.bytes)))
        throw new ContentFileConflictError(contentMutationMessage(
          'Пока собирался пакет, файл назначения изменился. Выберите другой путь или повторите операцию.',
          'The destination changed during packing. Choose another path or retry.'));
      throwIfPackingCanceled(token);
      FileSystemHelper.assertNoDirtyDocuments(target);
      const receipt = await publishContentFileCAS({ target, stagedPath: temporary, expectedBytes: previous.bytes });
      if (receipt.backupPath) {
        if (!previous.bytes || !fs.readFileSync(receipt.backupPath).equals(previous.bytes))
          throw new ContentFileConflictError('The previous package changed during publication.', [receipt.backupPath]);
        fs.unlinkSync(receipt.backupPath);
      }
    });
  } finally {
    if (owned) await fs.promises.rm(temporary, { force: true });
  }
}

/** Task Stop and notification Cancel own the same operation, including its child process. */
export async function withPackingProgress(
  title: string,
  taskToken: vscode.CancellationToken | undefined,
  run: (progress: vscode.Progress<{ message?: string; increment?: number }>, token: vscode.CancellationToken) => Promise<void>
): Promise<void> {
  throwIfPackingCanceled(taskToken);
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, cancellable: true, title },
    async (progress, progressToken) => {
      const cancellation = new vscode.CancellationTokenSource();
      const subscriptions = [
        taskToken?.onCancellationRequested(() => cancellation.cancel()),
        progressToken.onCancellationRequested(() => cancellation.cancel())
      ];
      if (taskToken?.isCancellationRequested || progressToken.isCancellationRequested) cancellation.cancel();
      try {
        throwIfPackingCanceled(cancellation.token);
        await run(progress, cancellation.token);
      } finally {
        subscriptions.forEach(subscription => subscription?.dispose());
        cancellation.dispose();
      }
    });
}
