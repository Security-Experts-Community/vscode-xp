import { ContentFileConflictError } from './contentFilePublisher';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { noteAgentWrite } from './agentWriteTracking';

export function validateTableDirectoryName(name: string): void {
  if (
    typeof name !== 'string' ||
    !/^[A-Za-z_][A-Za-z0-9_.]{0,63}$/.test(name) ||
    name.endsWith('.') ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  ) {
    throw new Error(
      'Некорректное имя табличного списка: до 64 латинских букв, цифр, _ и точек; начало - буква или _, без завершающей точки и системных имён Windows'
    );
  }
}

type SaveOptions = {
  parentDirectory: string;
  originalName?: string;
  expectedSourceDigest?: string;
  newName: string;
  save: (stagedDirectory: string) => Promise<void>;
  assertCanReplace?: (directory: string) => void;
};

const pendingSaves = new Map<string, Promise<void>>();
const stagePrefix = '.xp-table-save-';

function directChild(parent: string, name: string): string {
  const child = path.resolve(parent, name);
  if (!name || path.dirname(child) !== parent || name.includes('/') || name.includes('\\')) {
    throw new Error(`Путь табличного списка выходит из родительского каталога: ${name}`);
  }
  return child;
}

async function lstatIfExists(directory: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(directory);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

export async function sourceDigest(directory: string): Promise<string> {
  const directoryStats = await fs.promises.lstat(directory);
  if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) {
    throw new Error(`Ожидался обычный каталог без ссылки: ${directory}`);
  }
  const hash = crypto.createHash('sha256');
  const pending = [directory];
  while (pending.length > 0) {
    const current = pending.pop();
    const entries = await fs.promises.readdir(current, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const file = path.join(current, entry.name);
      const relative = path.relative(directory, file);
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
        throw new Error(
          `Сохранение каталога со ссылками/специальными файлами не поддерживается: ${file}`
        );
      }
      hash.update(JSON.stringify([entry.isDirectory() ? 'directory' : 'file', relative]));
      if (entry.isDirectory()) {
        pending.push(file);
      } else {
        const content = await fs.promises.readFile(file);
        hash.update(`${content.length}:`);
        hash.update(content);
      }
    }
  }
  return hash.digest('hex');
}

async function removeOwnedStage(parent: string, stage: string): Promise<void> {
  if (
    path.dirname(path.resolve(stage)) !== parent ||
    !path.basename(stage).startsWith(stagePrefix)
  ) {
    throw new Error(`Отказ от удаления каталога вне транзакции: ${stage}`);
  }
  const stats = await lstatIfExists(stage);
  if (!stats) {
    return;
  }
  if (
    !stats.isDirectory() ||
    stats.isSymbolicLink() ||
    path.dirname(await fs.promises.realpath(stage)) !== parent
  ) {
    throw new Error(`Каталог транзакции был подменён: ${stage}`);
  }
  await fs.promises.rm(stage, { recursive: true, force: true });
}

/** Stage a complete copy, then swap directories; never delete the user's source before saving. */
export async function saveTableDirectory(
  options: SaveOptions
): Promise<{ retainedBackup?: string }> {
  noteAgentWrite();
  validateTableDirectoryName(options.newName);
  const parent = await fs.promises.realpath(path.resolve(options.parentDirectory));
  const key = process.platform === 'win32' ? parent.toLowerCase() : parent;
  const previous = pendingSaves.get(key) || Promise.resolve();
  let release: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => {}).then(() => gate);
  pendingSaves.set(key, tail);
  await previous.catch(() => {});
  try {
    return await saveUnderLock(parent, options);
  } finally {
    release();
    if (pendingSaves.get(key) === tail) {
      pendingSaves.delete(key);
    }
  }
}

async function saveUnderLock(
  parent: string,
  options: SaveOptions
): Promise<{ retainedBackup?: string }> {
  const source = options.originalName ? directChild(parent, options.originalName) : undefined;
  const target = directChild(parent, options.newName);
  const sourceStats = source ? await lstatIfExists(source) : undefined;
  if (source && (!sourceStats?.isDirectory() || sourceStats.isSymbolicLink())) {
    throw new Error(
      `Исходный каталог табличного списка отсутствует или является ссылкой: ${source}`
    );
  }
  const checkTarget = async (): Promise<void> => {
    const stats = await lstatIfExists(target);
    if (!stats) {
      return;
    }
    const sameSource =
      sourceStats &&
      stats.isDirectory() &&
      !stats.isSymbolicLink() &&
      stats.dev === sourceStats.dev &&
      stats.ino === sourceStats.ino;
    if (!sameSource) {
      throw new ContentFileConflictError(`Каталог с новым именем уже существует: ${target}`);
    }
  };
  await checkTarget();
  if (source) {
    options.assertCanReplace?.(source);
  }
  options.assertCanReplace?.(target);
  const originalDigest = source ? await sourceDigest(source) : undefined;
  if (options.expectedSourceDigest !== undefined && options.expectedSourceDigest !== originalDigest) {
    throw new ContentFileConflictError('Table contents changed since the read.');
  }
  const stage = await fs.promises.mkdtemp(path.join(parent, stagePrefix));
  const stagedTable = directChild(stage, options.newName);
  const backup = path.join(stage, 'original-backup');
  let movedSource = false;
  let published = false;
  let keepStage = false;
  try {
    if (source) {
      await fs.promises.cp(source, stagedTable, {
        recursive: true,
        errorOnExist: true,
        force: false
      });
    } else {
      await fs.promises.mkdir(stagedTable);
    }
    // Refuse links copied/introduced after the original preflight before form writers run.
    const stagedDigest = await sourceDigest(stagedTable);
    if (source && stagedDigest !== originalDigest) {
      throw new ContentFileConflictError('Table contents changed during staging.');
    }
    await options.save(stagedTable);
    const completedDigest = await sourceDigest(stagedTable);
    if (source && (await sourceDigest(source)) !== originalDigest) {
      throw new Error(`Табличный список изменился на диске во время сохранения: ${source}`);
    }
    await checkTarget();
    if (source) {
      options.assertCanReplace?.(source);
    }
    options.assertCanReplace?.(target);
    // Nothing to publish. The source checks and cleanup still apply.
    if (source === target && completedDigest === originalDigest) return {};
    if (source) {
      await fs.promises.rename(source, backup);
      movedSource = true;
      // Compare the bytes actually moved away: an edit after the last digest would otherwise be
      // deleted with the stage (contentDirectoryTransaction checks the moved backup the same way).
      if ((await sourceDigest(backup)) !== originalDigest) {
        throw new Error(`Табличный список изменился на диске во время сохранения: ${source}`);
      }
    }
    await fs.promises.rename(stagedTable, target);
    published = true;
  } catch (error) {
    if (movedSource && !published) {
      try {
        await fs.promises.rename(backup, source);
      } catch (rollbackError) {
        keepStage = true;
        throw new Error(
          `Сохранение не завершено; восстановление требует проверки. Оригинал сохранён в ${backup}. Ошибка: ${error.message}; откат: ${rollbackError.message}`
        );
      }
    }
    throw error;
  } finally {
    if (!keepStage && !published) {
      await removeOwnedStage(parent, stage);
    }
  }
  try {
    await removeOwnedStage(parent, stage);
  } catch {
    return { retainedBackup: stage };
  }
  return {};
}
