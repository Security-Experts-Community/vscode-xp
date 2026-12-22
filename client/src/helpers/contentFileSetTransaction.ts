import { ContentFileAdmission } from './contentFileAdmission';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { FileSystemHelper } from './fileSystemHelper';
import { publishContentFileCAS, removeContentFileCAS } from './contentFilePublisher';
import { withContentWriteLock } from './resourceWriteCoordinator';
import { contentMutationMessage as message } from './contentMutationMessages';

export interface ContentFileSetWrite {
  file: string;
  content: string | Buffer;
  /** Omitted: capture under the write lock. Explicit undefined: target must remain absent. */
  expectedBytes?: Buffer;
}

export interface ContentFileSetOptions {
  /** Existing owner directory, shared with EditorDocumentSession (not its tests/i18n subdirectory). */
  root: string;
  writes: readonly ContentFileSetWrite[];
  deletes?: readonly string[];
  admission?: ContentFileAdmission;
  assertCanReplace?: () => void;
  /** Called after staging, before the final byte check or any mutation of a target. */
  verifyBeforeCommit?: () => Promise<void>;
}

interface PlannedFile {
  file: string;
  before?: Buffer;
  mode?: number;
  after?: Buffer;
  staged?: string;
  original?: string;
}

export class ContentFileSetRecoveryError extends Error {
  constructor(public readonly recoveryPaths: readonly string[], public readonly originalError: unknown,
    public readonly cleanupError?: unknown) {
    super(message(
      `Сохранение не завершено. Более новые файлы не перезаписаны. Резервные данные для восстановления: ${recoveryPaths.join(', ')}. Причина: ${String((originalError as Error)?.message || originalError)}`,
      `Save did not complete. Newer files were not overwritten. Recovery data: ${recoveryPaths.join(', ')}. Cause: ${String((originalError as Error)?.message || originalError)}`
    ) + (cleanupError && cleanupError !== originalError ? message(
      `; ошибка очистки: ${String((cleanupError as Error)?.message || cleanupError)}`,
      `; cleanup failure: ${String((cleanupError as Error)?.message || cleanupError)}`
    ) : ''));
    this.name = 'ContentFileSetRecoveryError';
  }
}

const stagePrefix = '.xp-file-set-';
const key = (file: string) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const equal = (left?: Buffer, right?: Buffer) => left === undefined || right === undefined
  ? left === right : left.equals(right);

async function stat(file: string): Promise<fs.Stats | undefined> {
  try { return await fs.promises.lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

async function readOrdinary(file: string): Promise<{ bytes?: Buffer; mode?: number }> {
  const info = await stat(file);
  if (!info) return {};
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(message(
    `Ожидался обычный файл без ссылки: ${file}`, `Expected an ordinary file without a link: ${file}`));
  return { bytes: await fs.promises.readFile(file), mode: info.mode & 0o777 };
}

function assertWritable(file: PlannedFile): void {
  // Respect the declared ReadOnly/mode contract even for elevated users able to replace it.
  if (file.before !== undefined && !(file.mode & 0o200)) throw new Error(message(
    `Файл доступен только для чтения; сохранение не начато: ${file.file}`,
    `The file is read-only; saving has not started: ${file.file}`));
}

/** Validate every existing ancestor, without following links outside the owner. */
async function assertParents(root: string, file: string): Promise<void> {
  const relative = path.relative(root, file);
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
    throw new Error(message(`Путь записи находится вне каталога контента: ${file}`, `Write path is outside the content directory: ${file}`));
  let current = root;
  for (const part of path.dirname(relative).split(path.sep).filter(part => part && part !== '.')) {
    current = path.join(current, part);
    const info = await stat(current);
    if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new Error(message(
      `Каталог записи отсутствует или является ссылкой: ${current}`, `Write parent is not an ordinary directory: ${current}`));
  }
}

async function unchanged(root: string, files: readonly PlannedFile[], guard: () => void): Promise<void> {
  guard();
  for (const file of files) {
    await assertParents(root, file.file);
    const current = await readOrdinary(file.file);
    if (!equal(current.bytes, file.before) || current.mode !== file.mode) throw new Error(message(
      `Файл изменился во время подготовки сохранения: ${file.file}`, `The file changed while preparing to save: ${file.file}`));
  }
  guard();
}

/** A recoverable multi-file mutation; no target changes before every target and staged write is ready. */
export async function publishContentFileSet(options: ContentFileSetOptions): Promise<void> {
  return withContentWriteLock(options.root, async () => {
    const root = path.resolve(options.root);
    const rootInfo = await stat(root);
    if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) throw new Error(message(
      `Каталог контента отсутствует или является ссылкой: ${root}`, `Content root is missing or is a link: ${root}`));
    const realRoot = await fs.promises.realpath(root);
    if (key(realRoot) !== key(root)) throw new Error(message(
      `Сохранение через ссылку на каталог не поддерживается: ${root}`, `Saving through a directory link is unsupported: ${root}`));
    const guard = () => {
      FileSystemHelper.assertNoDirtyDocuments(root, true);
      options.assertCanReplace?.();
    };
    guard();
    const planned: PlannedFile[] = [];
    const observed: PlannedFile[] = [];
    const seen = new Set<string>();
    for (const write of options.writes) {
      const file = path.resolve(write.file);
      if (seen.has(key(file))) throw new Error(message(`Файл указан дважды: ${file}`, `File occurs more than once: ${file}`));
      seen.add(key(file));
      await assertParents(root, file);
      const current = await readOrdinary(file);
      if (Object.prototype.hasOwnProperty.call(write, 'expectedBytes') && !equal(current.bytes, write.expectedBytes))
        throw new Error(message(`Файл изменился после предварительного просмотра: ${file}`, `File changed after preview: ${file}`));
      const after = Buffer.isBuffer(write.content) ? Buffer.from(write.content) : Buffer.from(write.content, 'utf8');
      observed.push({ file, before: current.bytes, mode: current.mode });
      options.admission?.plan(file, current.bytes, after);
      if (equal(current.bytes, after)) continue;
      const item = { file, before: current.bytes, mode: current.mode, after };
      assertWritable(item);
      planned.push(item);
    }
    for (const target of options.deletes || []) {
      const file = path.resolve(target);
      if (seen.has(key(file))) throw new Error(message(`Файл указан дважды: ${file}`, `File occurs more than once: ${file}`));
      seen.add(key(file));
      await assertParents(root, file);
      const current = await readOrdinary(file);
      observed.push({ file, before: current.bytes, mode: current.mode });
      options.admission?.plan(file, current.bytes, undefined);
      if (current.bytes === undefined) continue;
      const item = { file, before: current.bytes, mode: current.mode };
      assertWritable(item);
      planned.push(item);
    }
    if (!planned.length) return;
    // All read-only/path/dirty checks above precede even the creation of the staging directory.
    const stage = await fs.promises.mkdtemp(path.join(root, stagePrefix));
    const recovery = path.join(stage, 'recovery');
    const published: PlannedFile[] = [];
    const receipts: { file: string; expectedBytes: Buffer }[] = [];
    const createdDirectories: string[] = [];
    let retain = false;
    let failure: unknown;
    const recordReceipt = (backupPath: string | undefined, expectedBytes: Buffer | undefined) => {
      if (backupPath) receipts.push({ file: backupPath, expectedBytes });
    };
    const retainCleanupFailure = (error: unknown) => {
      retain = true;
      const paths = [...new Set([stage, ...receipts.map(receipt => receipt.file), ...createdDirectories,
        ...((failure as { recoveryPaths?: string[] })?.recoveryPaths || [])])].filter(file => fs.existsSync(file));
      failure = new ContentFileSetRecoveryError(paths.length ? paths : [root], failure || error, error);
    };
    const verifyCapturedVersions = async () => {
      for (const receipt of receipts) {
        const captured = await readOrdinary(receipt.file);
        if (!equal(captured.bytes, receipt.expectedBytes)) throw new Error(message(
          `Захваченная резервная версия изменилась; очистка отменена: ${receipt.file}`,
          `A captured backup changed; cleanup was cancelled: ${receipt.file}`));
      }
    };
    const cleanup = async () => {
      const info = await stat(stage);
      if (info) {
        if (!info.isDirectory() || info.isSymbolicLink() || path.dirname(await fs.promises.realpath(stage)) !== realRoot)
          throw new Error(message(`Каталог восстановления был подменён: ${stage}`, `Recovery directory was replaced: ${stage}`));
        await fs.promises.rm(stage, { recursive: true, force: true });
      }
      // A CAS helper can return an adjacent same-volume backup instead of our recovery directory.
      for (const { file } of receipts) if (!key(file).startsWith(key(stage) + path.sep)) await fs.promises.rm(file, { force: true });
    };
    try {
      await fs.promises.mkdir(recovery);
      for (const [index, file] of planned.entries()) {
        if (file.before !== undefined) {
          file.original = path.join(stage, index + '-original');
          await fs.promises.writeFile(file.original, file.before, { flag: 'wx', mode: file.mode });
          await fs.promises.chmod(file.original, file.mode);
        }
        if (file.after !== undefined) {
          file.staged = path.join(stage, index + '-replacement');
          await fs.promises.writeFile(file.staged, file.after, { flag: 'wx', mode: file.mode ?? 0o666 });
          if (file.mode !== undefined) await fs.promises.chmod(file.staged, file.mode);
        }
      }
      await fs.promises.writeFile(path.join(stage, 'journal.json'), JSON.stringify(planned.map(file => ({
        target: file.file, mode: file.mode,
        before: file.before && crypto.createHash('sha256').update(file.before).digest('hex'),
        after: file.after && crypto.createHash('sha256').update(file.after).digest('hex'),
        original: file.original, staged: file.staged
      })), null, 2));
      if (options.verifyBeforeCommit) {
        guard();
        await options.verifyBeforeCommit();
      }
      await unchanged(root, observed, guard);
      // Create only missing ordinary parents, after every target has passed the complete preflight.
      for (const file of planned) {
        let current = root;
        for (const part of path.dirname(path.relative(root, file.file)).split(path.sep).filter(part => part && part !== '.')) {
          current = path.join(current, part);
          if (!await stat(current)) {
            try { await fs.promises.mkdir(current); createdDirectories.push(current); }
            catch (error) { if (error.code !== 'EEXIST') throw error; }
          }
        }
        await assertParents(root, file.file);
      }
      for (const file of planned) {
        guard();
        const receipt = file.after !== undefined
          ? await publishContentFileCAS({ target: file.file, expectedBytes: file.before, stagedPath: file.staged, recoveryDirectory: recovery })
          : await removeContentFileCAS({ target: file.file, expectedBytes: file.before, recoveryDirectory: recovery });
        recordReceipt(receipt.backupPath, file.before);
        published.push(file);
      }
    } catch (error) {
      const recoveryPaths = new Set<string>((error as { recoveryPaths?: string[] }).recoveryPaths || []);
      for (const file of [...published].reverse()) {
        try {
          const receipt = file.before !== undefined
            ? await publishContentFileCAS({ target: file.file, expectedBytes: file.after, stagedPath: file.original, recoveryDirectory: recovery })
            : await removeContentFileCAS({ target: file.file, expectedBytes: file.after, recoveryDirectory: recovery });
          recordReceipt(receipt.backupPath, file.after);
        } catch (rollback) {
          recoveryPaths.add(file.file);
          for (const recoveryPath of (rollback as { recoveryPaths?: string[] }).recoveryPaths || []) recoveryPaths.add(recoveryPath);
        }
      }
      if (recoveryPaths.size) {
        retain = true;
        recoveryPaths.add(stage);
        failure = new ContentFileSetRecoveryError([...recoveryPaths], error);
      } else {
        failure = error;
      }
    } finally {
      if (!retain) {
        try {
          // A captured inode can still be edited through an older external handle while
          // later files publish. Detect that before deleting ANY captured recovery data.
          // This phase never blindly rolls back a completed set of publications.
          await verifyCapturedVersions();
          await cleanup();
        } catch (error) { retainCleanupFailure(error); }
      }
      for (const directory of [...createdDirectories].reverse()) {
        try { await fs.promises.rmdir(directory); }
        catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) retainCleanupFailure(error); }
      }
    }
    if (failure) throw failure;
  });
}
