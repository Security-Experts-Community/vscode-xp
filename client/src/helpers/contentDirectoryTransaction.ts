import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { contentMutationMessage as message } from './contentMutationMessages';
import { assertAgentWriteCurrent, markAgentWriteApplied } from './agentWriteTracking';

const prefix = '.xp-content-edit-';
const pending = new Map<string, Promise<void>>();
export interface ContentDirectoryMutation {
  source: string;
  newName: string;
  duplicate?: boolean;
  /** Preserve every copied file and allow ordinary folder basenames during raw copies. */
  rawDirectoryCopy?: true;
  /** Copy only: publish into a different existing parent without a temporary live copy. */
  destinationParent?: string;
  transform: (stagedDirectory: string) => Promise<void>;
  assertCanReplace?: (directory: string) => void;
}

/** A path-component boundary, unlike substring matching, cannot select a sibling rule. */
export function isWithinContentDirectory(directory: string, file: string): boolean {
  const relative = path.relative(path.resolve(directory), path.resolve(file));
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

async function exists(file: string): Promise<fs.Stats | undefined> {
  try { return await fs.promises.lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

/** Windows indexers/watchers briefly deny directory moves even when every document is clean. */
async function renameWithBusyRetry(from: string, to: string, recheck: () => Promise<void>, beforeRename?: () => void): Promise<void> {
  const delays = [25, 50, 100, 200, 400, 600, 800];
  for (let attempt = 0; ; attempt++) {
    await recheck();
    beforeRename?.();
    try { await fs.promises.rename(from, to); return; }
    catch (error) {
      if (!['EBUSY', 'EPERM'].includes(error.code) || attempt >= delays.length) throw error;
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
  }
}

async function digest(directory: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  const walk = async (current: string): Promise<void> => {
    const stats = await fs.promises.lstat(current);
    if (stats.isSymbolicLink() || (!stats.isDirectory() && !stats.isFile()))
      throw new Error(message(`Каталог содержит ссылку или специальный файл: ${current}`, `The directory contains a link or special file: ${current}`));
    hash.update(JSON.stringify([path.relative(directory, current), stats.isDirectory()]));
    if (stats.isFile()) { hash.update(await fs.promises.readFile(current)); return; }
    for (const name of (await fs.promises.readdir(current)).sort()) await walk(path.join(current, name));
  };
  await walk(directory);
  return hash.digest('hex');
}

/** Complete staging and validation before moving the original; never overwrite a target. */
export async function mutateContentDirectory(options: ContentDirectoryMutation): Promise<{ directory: string; retainedBackup?: string }> {
  assertAgentWriteCurrent();
  const rawCopy = options.rawDirectoryCopy === true && options.duplicate === true;
  const invalidBasename = !options.newName || /[\x00-\x1f<>:"/\\|?*]|[. ]$/.test(options.newName);
  const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(options.newName);
  if ((options.rawDirectoryCopy && !rawCopy) || reserved ||
      (rawCopy ? invalidBasename : !/^[A-Za-z0-9_]+$/.test(options.newName)))
    throw new Error(message('Некорректное или системное имя каталога', 'Invalid or reserved directory name'));
  const source = path.resolve(options.source);
  if (options.destinationParent && !options.duplicate) throw new Error('A different destination parent is supported only for copies.');
  const parent = await fs.promises.realpath(options.destinationParent || path.dirname(source));
  if (isWithinContentDirectory(source, parent)) throw new Error('Cannot copy a directory into itself.');
  const key = process.platform === 'win32' ? parent.toLowerCase() : parent;
  const previous = pending.get(key) || Promise.resolve();
  let release: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.catch(() => {}).then(() => gate);
  pending.set(key, tail);
  await previous.catch(() => {});
  try { return await mutateUnderLock(parent, { ...options, source }); }
  finally { release(); if (pending.get(key) === tail) pending.delete(key); }
}

async function mutateUnderLock(parent: string, options: ContentDirectoryMutation): Promise<{ directory: string; retainedBackup?: string }> {
  const source = path.join(await fs.promises.realpath(path.dirname(options.source)), path.basename(options.source));
  const sourceStats = await exists(source);
  if (!sourceStats?.isDirectory() || sourceStats.isSymbolicLink()) throw new Error(message(`Исходный каталог отсутствует или является ссылкой: ${source}`, `The source directory is missing or is a link: ${source}`));
  const target = path.join(parent, options.newName);
  const checkTarget = async (allowOriginal = true) => {
    const stats = await exists(target);
    if (!stats) return;
    if (allowOriginal && !options.duplicate && stats.isDirectory() && !stats.isSymbolicLink() && stats.dev === sourceStats.dev && stats.ino === sourceStats.ino) return;
    throw new Error(message(`Каталог с новым именем уже существует: ${target}`, `The destination directory already exists: ${target}`));
  };
  await checkTarget();
  options.assertCanReplace?.(source);
  options.assertCanReplace?.(target);
  const originalDigest = await digest(source);
  const stage = await fs.promises.mkdtemp(path.join(parent, prefix));
  const staged = path.join(stage, options.newName);
  const backup = path.join(stage, 'original-backup');
  let moved = false;
  let published = false;
  let retain = false;
  const cleanup = async () => {
    const stats = await exists(stage);
    if (!stats) return;
    if (!stats.isDirectory() || stats.isSymbolicLink() || path.dirname(await fs.promises.realpath(stage)) !== parent || !path.basename(stage).startsWith(prefix))
      throw new Error(message(`Каталог транзакции был подменён: ${stage}`, `The transaction directory was replaced: ${stage}`));
    await fs.promises.rm(stage, { recursive: true, force: true });
  };
  try {
    await fs.promises.cp(source, staged, { recursive: true, errorOnExist: true, force: false });
    const copiedDigest = await digest(staged);
    if (copiedDigest !== originalDigest) throw new Error(message(
      'Исходный контент изменился во время копирования', 'The source content changed while it was copied'));
    await options.transform(staged);
    const stagedDigest = await digest(staged);
    if (options.rawDirectoryCopy && stagedDigest !== copiedDigest) throw new Error(message(
      'Подготовленная копия изменилась во время операции', 'The staged copy changed during the operation'));
    const checkSource = async () => {
      if (await digest(moved ? backup : source) !== originalDigest) throw new Error(message(`Исходный контент изменился во время операции: ${source}`, `The source content changed during the operation: ${source}`));
      options.assertCanReplace?.(source);
      options.assertCanReplace?.(target);
    };
    if (!options.duplicate) {
      await renameWithBusyRetry(source, backup, async () => {
        await checkSource();
        await checkTarget();
      }, assertAgentWriteCurrent);
      moved = true;
    }
    await renameWithBusyRetry(staged, target, async () => {
      await checkSource();
      await checkTarget(false);
      if (await digest(staged) !== stagedDigest) throw new Error(message(`Подготовленный контент изменился во время операции: ${staged}`, `The staged content changed during the operation: ${staged}`));
    }, options.duplicate ? assertAgentWriteCurrent : undefined);
    published = true;
    markAgentWriteApplied();
  } catch (error) {
    if (moved && !published) {
      try { await renameWithBusyRetry(backup, source, async () => {
        if (await exists(source)) throw new Error(message(`Нельзя заменить появившийся исходный каталог: ${source}`, `Cannot replace a newly created source directory: ${source}`));
        const stats = await exists(backup);
        if (!stats?.isDirectory() || stats.isSymbolicLink()) throw new Error(message(`Резервный каталог отсутствует или подменён: ${backup}`, `The backup directory is missing or was replaced: ${backup}`));
      }); }
      catch (rollback) {
        retain = true;
        throw new Error(message(`Операция не завершена; оригинал сохранён в ${backup}. Ошибка: ${error.message}; откат: ${rollback.message}`, `The operation failed; the original is retained at ${backup}. Error: ${error.message}; rollback: ${rollback.message}`));
      }
    }
    throw error;
  } finally { if (!published && !retain) await cleanup(); }
  try { await cleanup(); return { directory: target }; }
  catch { return { directory: target, retainedBackup: stage }; }
}
