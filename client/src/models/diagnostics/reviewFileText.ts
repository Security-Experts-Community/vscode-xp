import * as fs from 'fs';
import * as path from 'path';
import type * as vscode from 'vscode';
import {GitInventoryChangedError} from './gitChanges';
import {OperationCanceledException} from '../operationCanceledException';

const maxBytes = 1024 * 1024;
const canonical = (file: string) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const cancelled = (token?: vscode.CancellationToken) => {
  if (token?.isCancellationRequested) throw new OperationCanceledException('Content file review cancelled');
};
const sameFile = (before: fs.Stats, after: fs.Stats) => after.isFile() && !after.isSymbolicLink() &&
  before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
  before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;

/**
 * Read one saved source without following file/ancestor links or trusting a
 * path that changed after lstat. Missing means absent at the initial lstat
 * only; removal/replacement during the owned read must fail instead.
 */
export async function readReviewWorkingText(root: string, file: string,
  token?: vscode.CancellationToken): Promise<string | undefined> {
  cancelled(token);
  const contentRoot = path.resolve(root), absolute = path.resolve(file), relative = path.relative(contentRoot, absolute);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new Error('Review file is outside the content root.');
  let before: fs.Stats;
  try {before = await fs.promises.lstat(absolute);}
  catch (error) {
    cancelled(token);
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  cancelled(token);
  if (!before.isFile() || before.isSymbolicLink() || canonical(await fs.promises.realpath(absolute)) !== canonical(absolute))
    throw new Error('Cannot review linked or non-regular content.');
  if (before.size > maxBytes) throw new Error('File is larger than 1 MiB; open it separately.');
  cancelled(token);
  const handle = await fs.promises.open(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    cancelled(token);
    const opened = await handle.stat(), current = await fs.promises.lstat(absolute);
    if (!sameFile(before, opened) || !sameFile(before, current) ||
        canonical(await fs.promises.realpath(absolute)) !== canonical(absolute)) throw new GitInventoryChangedError();
    cancelled(token);
    const chunks: Buffer[] = [], buffer = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      cancelled(token);
      // Read at most the limit plus one byte even if another process keeps
      // growing the file. readFile() would allocate without this bound.
      const {bytesRead} = await handle.read(buffer, 0, Math.min(buffer.length, maxBytes + 1 - total), null);
      cancelled(token);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > maxBytes) throw new Error('File is larger than 1 MiB; open it separately.');
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    const ended = await handle.stat(), after = await fs.promises.lstat(absolute);
    cancelled(token);
    if (!sameFile(before, ended) || !sameFile(before, after) || total !== before.size ||
        canonical(await fs.promises.realpath(absolute)) !== canonical(absolute)) throw new GitInventoryChangedError();
    cancelled(token);
    const bytes = Buffer.concat(chunks, total), text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('Cannot safely compare text with undecodable UTF-8 bytes.');
    return text;
  } finally {await handle.close();}
}
