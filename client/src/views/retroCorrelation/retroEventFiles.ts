import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { PromisePool } from '@supercharge/promise-pool';
import { ExecutionResult } from '../../helpers/processHelper';
import { Enveloper } from '../../models/enveloper';

export const RETRO_ENVELOPED_EVENTS_FILENAME = 'all_enveloped_events.jsonl';

function throwIfCanceled(token?: vscode.CancellationToken): void {
  if (token?.isCancellationRequested) throw new vscode.CancellationError();
}

function pathKey(filePath: string): string {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
}

/** A file selected alongside its parent directory must be imported only once. */
export async function discoverEvtxFiles(
  selectedPaths: string[], token?: vscode.CancellationToken
): Promise<string[]> {
  const files = new Map<string, string>();
  const directories = new Set<string>();
  const visit = async (selectedPath: string): Promise<void> => {
    throwIfCanceled(token);
    const realPath = await fs.promises.realpath(selectedPath);
    const stat = await fs.promises.stat(realPath);
    if (stat.isFile()) {
      if (realPath.toLowerCase().endsWith('.evtx')) files.set(pathKey(realPath), realPath);
    } else if (stat.isDirectory() && !directories.has(pathKey(realPath))) {
      directories.add(pathKey(realPath));
      const entries = await fs.promises.readdir(realPath, { withFileTypes: true });
      for (const entry of entries) {
        // Do not follow directory junctions recursively or escape into an unrelated tree.
        if (entry.isFile() || entry.isDirectory()) await visit(path.join(realPath, entry.name));
      }
    }
  };
  for (const selectedPath of selectedPaths) await visit(selectedPath);
  return [...files.values()];
}

export async function listConvertedEventFiles(directory: string): Promise<string[]> {
  return (await fs.promises.readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.json'))
    .map(entry => path.join(directory, entry.name));
}

export function convertedEventFilename(source: string): string {
  const key = pathKey(path.resolve(source));
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 20);
  return `${path.basename(source).slice(0, 100)}.${hash}.json`;
}

/** Convert privately, then publish the entire batch; failures preserve the previous import. */
export async function importEvtxFiles(options: {
  files: string[];
  directory: string;
  replace: boolean;
  token?: vscode.CancellationToken;
  convert: (source: string, output: string, token?: vscode.CancellationToken) => Promise<ExecutionResult>;
  getMessage?: (key: string, ...args: (string | number)[]) => string;
}): Promise<number> {
  throwIfCanceled(options.token);
  const files = [...new Map(options.files.map(file => [pathKey(path.resolve(file)), file])).values()];
  if (files.length === 0) return 0;
  // The backup must outlive the panel if an external process blocks rollback.
  const staging = await fs.promises.mkdtemp(path.join(path.dirname(options.directory), '.evtx-import-'));
  let retainRecovery = false;
  try {
    const { errors } = await PromisePool.withConcurrency(Math.max(1, Math.min(4, os.cpus().length)))
      .for(files).process(async (source, _index, pool) => {
        if (options.token?.isCancellationRequested) { pool.stop(); return; }
        const output = path.join(staging, convertedEventFilename(source));
        const result = await options.convert(source, output, options.token);
        if (result.isInterrupted) throw new vscode.CancellationError();
        if (result.exitCode !== 0) throw new Error(options.getMessage
          ? options.getMessage('View.CorrelateLogFiles.Message.ConversionFailed', source, result.exitCode)
          : `Could not convert EVTX file '${source}' (exit code ${result.exitCode})`);
        if (!(await fs.promises.lstat(output)).isFile()) throw new Error(options.getMessage
          ? options.getMessage('View.CorrelateLogFiles.Message.ConvertedFileMissing', source)
          : `No JSON output was created for '${source}'`);
        // Before moving any previous sources or cached envelopes, read the whole stream.
        await Enveloper.visitConvertedEvents(output, options.token);
      });
    throwIfCanceled(options.token);
    if (errors.length) throw (errors[0] as {raw?: unknown}).raw ?? errors[0];

    const names = files.map(convertedEventFilename);
    const oldFiles = await listConvertedEventFiles(options.directory);
    const probe = path.join(staging, '.link-probe');
    // Verify atomic publication is available on this volume before moving previous files.
    await fs.promises.link(path.join(staging, names[0]), probe);
    await fs.promises.unlink(probe);
    const backup = path.join(staging, 'previous');
    await fs.promises.mkdir(backup);
    const toBackup = oldFiles.filter(file => options.replace || names.includes(path.basename(file)));
    const enveloped = path.join(options.directory, RETRO_ENVELOPED_EVENTS_FILENAME);
    if (fs.existsSync(enveloped)) toBackup.push(enveloped);
    const saved: string[] = [];
    const published: { target: string; identity: fs.Stats }[] = [];
    try {
      throwIfCanceled(options.token);
      for (const file of toBackup) {
        throwIfCanceled(options.token);
        const info = await fs.promises.lstat(file);
        if (!info.isFile() || info.isSymbolicLink()) throw new Error('Unsupported file at ' + file);
        await fs.promises.rename(file, path.join(backup, path.basename(file)));
        saved.push(file);
      }
      for (const name of names) {
        throwIfCanceled(options.token);
        const staged = path.join(staging, name);
        const target = path.join(options.directory, name);
        const identity = await fs.promises.lstat(staged);
        // Unlike rename, link fails if another writer has created the target.
        await fs.promises.link(staged, target);
        published.push({ target, identity });
      }
    } catch (error) {
      const recoveryErrors: unknown[] = [];
      for (const { target, identity } of published.reverse()) {
        try {
          const info = await fs.promises.lstat(target);
          if (info.dev !== identity.dev || info.ino !== identity.ino || info.size !== identity.size || info.mtimeMs !== identity.mtimeMs) {
            throw new Error('Newer output retained at ' + target);
          }
          await fs.promises.unlink(target);
        } catch (rollbackError) {
          if (rollbackError.code !== 'ENOENT') recoveryErrors.push(rollbackError);
        }
      }
      for (const file of saved) {
        try {
          await fs.promises.link(path.join(backup, path.basename(file)), file);
        } catch (rollbackError) {
          recoveryErrors.push(rollbackError);
        }
      }
      if (recoveryErrors.length) {
        retainRecovery = true;
        throw new Error((options.getMessage
          ? options.getMessage('View.CorrelateLogFiles.Message.ImportRecovery', backup)
          : 'Previous converted files are retained for recovery at ' + backup) + ' (' + String(error) + ')');
      }
      throw error;
    }
    return files.length;
  } finally {
    // Every converter has finished before deleting this exact directory created by this call.
    if (!retainRecovery) await fs.promises.rm(staging, { recursive: true, force: true });
  }
}

/** A cancelled preparation must never leave a partial file offered as a reusable cache. */
export async function prepareRetroEvents(
  directory: string, token?: vscode.CancellationToken
): Promise<number> {
  throwIfCanceled(token);
  const staging = await fs.promises.mkdtemp(path.join(directory, '.enveloping-'));
  const output = path.join(staging, RETRO_ENVELOPED_EVENTS_FILENAME);
  try {
    await fs.promises.writeFile(output, '');
    let count = 0;
    for (const source of await listConvertedEventFiles(directory)) {
      throwIfCanceled(token);
      count += await Enveloper.streamEnvelopeJsonlEvents(source, output, 'utf8', token, true);
    }
    throwIfCanceled(token);
    await fs.promises.rename(output, path.join(directory, RETRO_ENVELOPED_EVENTS_FILENAME));
    return count;
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true });
  }
}
