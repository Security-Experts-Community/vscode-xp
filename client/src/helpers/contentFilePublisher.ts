import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export class ContentFileConflictError extends Error {
  constructor(message: string, public readonly recoveryPaths: string[] = []) {
    super(message + (recoveryPaths.length ? `; recovery: ${recoveryPaths.join(', ')}` : ''));
    this.name = 'ContentFileConflictError';
  }
}

export interface ContentFilePublishOptions {
  target: string;
  /** undefined means create-only, never replace an existing target. */
  expectedBytes: Buffer | undefined;
  stagedPath: string;
  recoveryDirectory?: string;
}

const canonical = (value: string) => process.platform === 'win32'
  ? path.resolve(value).toLowerCase() : path.resolve(value);

function directory(file: string): void {
  const info = fs.lstatSync(file);
  if (!info.isDirectory() || info.isSymbolicLink() || canonical(fs.realpathSync(file)) !== canonical(file))
    throw new ContentFileConflictError(`Content path traverses a link or non-directory: ${file}`);
}

function ordinary(file: string): fs.Stats {
  directory(path.dirname(path.resolve(file)));
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink())
    throw new ContentFileConflictError(`Content is not an ordinary file: ${file}`);
  return info;
}

const signature = (value: fs.Stats) => [value.dev, value.ino, value.size, value.mtimeMs, value.ctimeMs].join(':');

function bytes(file: string): { value: Buffer; info: fs.Stats } {
  const before = ordinary(file), value = fs.readFileSync(file), after = ordinary(file);
  if (signature(before) !== signature(after) || after.size !== value.length)
    throw new ContentFileConflictError(`Content changed during read: ${file}`, [file]);
  return { value, info: after };
}

function writable(file: string, info: fs.Stats): void {
  if (!(info.mode & 0o200)) throw new ContentFileConflictError(`Content is read-only: ${file}`);
}

function recoveryPath(target: string, requested?: string): string {
  const parent = path.dirname(target);
  let recovery = requested ? path.resolve(requested) : parent;
  directory(recovery);
  // rename is atomic only on the target volume. A receipt always returns the
  // real backup path; callers must not assume that it lives in requested output.
  if (fs.statSync(recovery).dev !== fs.statSync(parent).dev) recovery = parent;
  return path.join(recovery, `.${path.basename(target)}.xp-captured-${crypto.randomUUID()}.original`);
}

function conflict(message: string, target: string, backup?: string, stage?: string): ContentFileConflictError {
  return new ContentFileConflictError(message, [target, backup, stage].filter(file => file && fs.existsSync(file)));
}

/** Hard links are unavailable on exFAT/FAT32, vboxsf and some SMB/WebDAV mounts. */
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR', 'EINVAL', 'EXDEV']);

/**
 * Place `source` at an absent `target` without ever overwriting: a hard link where supported,
 * otherwise a rename into the still-absent pathname (the source is then consumed).
 * Returns whether the source was consumed.
 */
function placeAbsent(source: string, target: string): boolean {
  try { fs.linkSync(source, target); return false; }
  catch (error) {
    if (!LINK_UNSUPPORTED.has(error.code) || fs.existsSync(target)) throw error;
    fs.renameSync(source, target);
    return true;
  }
}

/** Restore only into an absent pathname. A concurrent recreated target is never overwritten. */
function restoreCaptured(target: string, backup: string): void {
  try { placeAbsent(backup, target); }
  catch (error) {
    // A competing version keeps the pathname; the captured bytes stay as recovery.
    if (error.code === 'EEXIST' || fs.existsSync(target)) return;
    // Any other link failure must not leave the original only as a hidden backup.
    fs.renameSync(backup, target);
  }
}

/**
 * Caller owns a cooperating-writer lease and the returned backup until its whole
 * transaction completes. The capture/verify/exclusive-publication region has no
 * await and never uses an overwriting rename for the replacement. This is not a
 * promise of OS-level CAS against an arbitrary already-open external file handle:
 * detected competing bytes are retained and surfaced as a recovery conflict.
 */
export async function publishContentFileCAS(options: ContentFilePublishOptions): Promise<{ backupPath?: string }> {
  const target = path.resolve(options.target), staged = path.resolve(options.stagedPath);
  if (canonical(target) === canonical(staged)) throw new ContentFileConflictError('Stage cannot be the content target');
  directory(path.dirname(target));
  const prepared = bytes(staged);
  let previous: fs.Stats | undefined;
  try { previous = ordinary(target); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (options.expectedBytes === undefined && previous)
    throw conflict(`Content already exists: ${target}`, target);
  if (options.expectedBytes !== undefined && !previous)
    throw conflict(`Content disappeared before publication: ${target}`, target);
  if (previous) writable(target, previous);

  // Prepare a same-volume exclusive file before the critical region. Keep the
  // source stage intact for transaction recovery, including cross-volume output.
  const local = path.join(path.dirname(target), `.${path.basename(target)}.xp-publish-${crypto.randomUUID()}.tmp`);
  let backup: string | undefined;
  let published = false;
  let created = false, stageReady = false;
  try {
    const descriptor = fs.openSync(local, 'wx', previous?.mode ?? prepared.info.mode);
    created = true;
    try { fs.writeFileSync(descriptor, prepared.value); }
    finally { fs.closeSync(descriptor); }
    if (previous) fs.chmodSync(local, previous.mode & 0o777);
    stageReady = true;
    if (!bytes(local).value.equals(prepared.value)) throw conflict('Local stage changed before publication', target, undefined, local);
    if (options.expectedBytes !== undefined) {
      backup = recoveryPath(target, options.recoveryDirectory);
      fs.renameSync(target, backup);
      // Validate the bytes actually removed, not an earlier pathname read.
      const captured = bytes(backup);
      if (!captured.value.equals(options.expectedBytes) || (captured.info.mode & 0o777) !== (previous.mode & 0o777)) {
        restoreCaptured(target, backup);
        throw conflict('Content changed before publication; the competing version was preserved', target, backup, local);
      }
    }
    // Atomic no-replace creation. EEXIST is a conflict, never an overwrite fallback.
    let consumed = false;
    try { consumed = placeAbsent(local, target); published = true; }
    catch (error) {
      if (backup) restoreCaptured(target, backup);
      throw conflict(`Content publication conflict (${error.code ?? error.message})`, target, backup, local);
    }
    if (!bytes(target).value.equals(prepared.value) ||
        (backup && !bytes(backup).value.equals(options.expectedBytes)))
      throw conflict('Content changed during publication; versions retained for recovery', target, backup, consumed ? undefined : local);
    if (!consumed) fs.unlinkSync(local);
    return { backupPath: backup };
  } catch (error) {
    // A failed preparation has not captured any original bytes. Remove only our
    // exclusive unused stage; later conflicts keep every version for recovery.
    if (created && !stageReady) {
      try { fs.unlinkSync(local); } catch { /* The error below exposes the retained stage. */ }
    }
    if (backup && !published) {
      try { restoreCaptured(target, backup); } catch { /* Retain captured bytes and report all paths. */ }
    }
    // Stages and captured versions are retained on conflict, never silently cleaned.
    if (error instanceof ContentFileConflictError) throw error;
    throw conflict(`Content publication failed: ${error.message}`, target, backup, local);
  }
}

export async function removeContentFileCAS(options: {
  target: string; expectedBytes: Buffer; recoveryDirectory?: string;
}): Promise<{ backupPath: string }> {
  const target = path.resolve(options.target), info = ordinary(target);
  writable(target, info);
  const backup = recoveryPath(target, options.recoveryDirectory);
  fs.renameSync(target, backup);
  try {
    const captured = bytes(backup);
    if (!captured.value.equals(options.expectedBytes) || (captured.info.mode & 0o777) !== (info.mode & 0o777) || fs.existsSync(target)) {
      restoreCaptured(target, backup);
      throw conflict('Content changed before removal; versions retained for recovery', target, backup);
    }
    return { backupPath: backup };
  } catch (error) {
    try { restoreCaptured(target, backup); } catch { /* Keep both versions if restoration is blocked. */ }
    if (error instanceof ContentFileConflictError) throw error;
    throw conflict(`Content removal failed: ${error.message}`, target, backup);
  }
}
