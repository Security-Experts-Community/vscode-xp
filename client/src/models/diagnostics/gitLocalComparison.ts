import * as fs from 'fs';
import * as path from 'path';
import {createHash} from 'crypto';
import {execFile, spawn} from 'child_process';
import {promisify} from 'util';
import type * as vscode from 'vscode';
import {OperationCanceledException} from '../operationCanceledException';
import { isWithinRepositoryPath as inside } from '../../helpers/repositoryPaths';
import {assertGitBranchComparisonCurrent, BranchComparisonSnapshot, GitBranchComparisonError,
  parseGitBranchChanges, readGitBranchComparison} from './gitBranchComparison';
import {GitChange, GitChangeSnapshot, GitInventoryChangedError, readGitChangeSnapshot} from './gitChanges';

/** The source is saved local bytes; the baseline is the target/HEAD merge base. No checkout or snapshot is created. */
export interface GitLocalComparisonSnapshot {
  branch: BranchComparisonSnapshot;
  working: GitChangeSnapshot;
  changes: GitChange[];
  /** Exact identities for changed/dirty saved paths only; never a full-KB byte inventory. */
  savedFiles: Record<string, string>;
  /** Includes net tracked diff bytes and untracked blobs, not just porcelain status letters. */
  fingerprint: string;
}
const canonical = (file: string) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const cancelled = (token?: vscode.CancellationToken) => {
  if (token?.isCancellationRequested) throw new OperationCanceledException('Local Git comparison cancelled');
};
const GIT_TIMEOUT_MS = 120000;
const git = async (root: string, args: string[]) => {
  try {
    return await promisify(execFile)('git', ['-C', root, ...args], {
      windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8',
      env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}
    });
  } catch (error) {
    // execFile reports its own timeout as a bare "Command failed" with empty stderr.
    if ((error as {killed?: boolean}).killed)
      throw new GitBranchComparisonError(`git ${args[0]} did not finish in ${GIT_TIMEOUT_MS / 1000} s.`);
    throw error;
  }
};

/** A streaming digest avoids retaining an arbitrarily large patch in the extension host. */
async function trackedDigest(branch: BranchComparisonSnapshot, token?: vscode.CancellationToken): Promise<string> {
  cancelled(token);
  const hash = createHash('sha256');
  const child = spawn('git', ['-C', branch.gitRoot, 'diff', '--binary', '--full-index', '--no-renames', '--no-relative',
    '--no-ext-diff', '--no-textconv', '--no-color', branch.mergeBase, '--',
    ':(literal)' + path.relative(branch.gitRoot, branch.contentRoot).split(path.sep).join('/')], {
    windowsHide: true, env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}, stdio: ['ignore', 'pipe', 'pipe']
  });
  let failure: Error, stderr = '', timer: ReturnType<typeof setTimeout>;
  const close = new Promise<number>(resolve => child.once('close', resolve));
  const fail = (error: Error) => {
    failure ??= error;
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill();
  };
  const touch = () => {clearTimeout(timer); timer = setTimeout(() => fail(new GitBranchComparisonError('Local Git diff timed out.')), 30000);};
  child.on('error', fail); child.stdout.on('error', fail); child.stderr.on('error', fail);
  child.stdout.on('data', (chunk: Buffer) => {hash.update(chunk); touch();});
  child.stderr.on('data', (chunk: Buffer) => {if (stderr.length < 8192) stderr += chunk.toString().slice(0, 8192 - stderr.length); touch();});
  const subscription = token?.onCancellationRequested(() => fail(new OperationCanceledException('Local Git comparison cancelled')));
  touch();
  try {
    if (token?.isCancellationRequested) fail(new OperationCanceledException('Local Git comparison cancelled'));
    const code = await close;
    if (failure) throw failure;
    if (code !== 0) throw new GitBranchComparisonError('Could not read the local Git diff: ' + stderr);
    cancelled(token); return hash.digest('hex');
  } finally {clearTimeout(timer); subscription?.dispose();}
}

/**
 * The full tree of a large KB is ~20 MB: a buffered execFile with a 30 s total timeout failed Check MR
 * on a loaded machine. Stream it with an inactivity watchdog, limited to the content root.
 */
async function lsTree(branch: BranchComparisonSnapshot, token?: vscode.CancellationToken): Promise<string> {
  cancelled(token);
  const relative = path.relative(branch.gitRoot, branch.contentRoot).split(path.sep).join('/');
  const child = spawn('git', ['-C', branch.gitRoot, 'ls-tree', '-r', '-z', '--full-tree', branch.mergeBase,
    ...(relative ? ['--', ':(literal)' + relative] : [])], {
    windowsHide: true, env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}, stdio: ['ignore', 'pipe', 'pipe']
  });
  const chunks: Buffer[] = [];
  let failure: Error, stderr = '', timer: ReturnType<typeof setTimeout>;
  const close = new Promise<number>(resolve => child.once('close', resolve));
  const fail = (error: Error) => {
    failure ??= error;
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill();
  };
  const touch = () => {clearTimeout(timer); timer = setTimeout(() =>
    fail(new GitBranchComparisonError(`git ls-tree produced no output for ${GIT_TIMEOUT_MS / 1000} s.`)), GIT_TIMEOUT_MS);};
  child.on('error', fail); child.stdout.on('error', fail); child.stderr.on('error', fail);
  child.stdout.on('data', (chunk: Buffer) => {chunks.push(chunk); touch();});
  child.stderr.on('data', (chunk: Buffer) => {if (stderr.length < 8192) stderr += chunk.toString().slice(0, 8192 - stderr.length); touch();});
  const subscription = token?.onCancellationRequested(() => fail(new OperationCanceledException('Local Git comparison cancelled')));
  touch();
  try {
    if (token?.isCancellationRequested) fail(new OperationCanceledException('Local Git comparison cancelled'));
    const code = await close;
    if (failure) throw failure;
    if (code !== 0) throw new GitBranchComparisonError('Could not read the Git tree: ' + stderr);
    cancelled(token);
    return Buffer.concat(chunks).toString('utf8');
  } finally {clearTimeout(timer); subscription?.dispose();}
}

interface BaseEntry {path: string; oid: string; mode: string;}
/** A merge-base commit never changes: load and the currency check share one listing per commit and root. */
const baseEntriesCache: {key: string; entries: BaseEntry[]}[] = [];
/** Metadata only: an unrelated tracked symlink/submodule is not a reason to reject local ordinary-source review. */
async function baseEntries(branch: BranchComparisonSnapshot, token?: vscode.CancellationToken): Promise<BaseEntry[]> {
  const key = JSON.stringify([canonical(branch.gitRoot), canonical(branch.contentRoot), branch.mergeBase]);
  const cached = baseEntriesCache.find(item => item.key === key);
  if (cached) return cached.entries;
  const entries = parseBaseEntries(branch, await lsTree(branch, token));
  baseEntriesCache.unshift({key, entries});
  baseEntriesCache.length = Math.min(baseEntriesCache.length, 2);
  return entries;
}

function parseBaseEntries(branch: BranchComparisonSnapshot, stdout: string): BaseEntry[] {
  const records = stdout.split('\0');
  if (records.pop() !== '') throw new GitBranchComparisonError('Truncated Git tree records.');
  return records.flatMap(record => {
    const match = /^(\d{6}) (?:blob|commit) ([a-f\d]{40}|[a-f\d]{64})\t([\s\S]+)$/.exec(record);
    if (!match || match[3].split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git') ||
        path.isAbsolute(match[3]) || process.platform === 'win32' && /[\\:]/.test(match[3]))
      throw new GitBranchComparisonError('Unsafe path in Git tree.');
    const file = path.resolve(branch.gitRoot, match[3]);
    if (!inside(branch.gitRoot, file)) throw new GitBranchComparisonError('Git returned a path outside the repository.');
    return inside(branch.contentRoot, file) ? [{path: file, mode: match[1], oid: match[2]}] : [];
  });
}

async function ordinaryBlob(file: string, branch: Pick<BranchComparisonSnapshot, 'gitRoot' | 'contentRoot' | 'sourceCommit'>, token?: vscode.CancellationToken): Promise<string> {
  cancelled(token);
  if (!inside(branch.contentRoot, file) || !inside(branch.gitRoot, file)) throw new GitBranchComparisonError('Local source lies outside this comparison.');
  const before = await fs.promises.lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || canonical(await fs.promises.realpath(file)) !== canonical(file))
    throw new GitBranchComparisonError('Local source must be an ordinary, non-linked file: ' + file);
  // Git blob identity is exact raw bytes, without executing user-configured clean filters.
  const hash = createHash(branch.sourceCommit.length === 64 ? 'sha256' : 'sha1');
  hash.update('blob ' + before.size + '\0');
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat(), current = await fs.promises.lstat(file);
    if (!opened.isFile() || current.isSymbolicLink() || before.dev !== opened.dev || before.ino !== opened.ino ||
        before.size !== opened.size || before.mtimeMs !== opened.mtimeMs || before.ctimeMs !== opened.ctimeMs ||
        canonical(await fs.promises.realpath(file)) !== canonical(file)) throw new GitInventoryChangedError();
    // Open first, validate that exact handle, then read it: a later path/link swap cannot redirect this read.
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      cancelled(token);
      const {bytesRead} = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    const after = await fs.promises.lstat(file), ended = await handle.stat();
    if (!after.isFile() || after.isSymbolicLink() || before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs || before.ino !== after.ino || before.size !== ended.size ||
        before.mtimeMs !== ended.mtimeMs || before.ctimeMs !== ended.ctimeMs) throw new GitInventoryChangedError();
  } finally {await handle.close();}
  return hash.digest('hex');
}

export async function savedIdentity(file: string, branch: Pick<BranchComparisonSnapshot, 'gitRoot' | 'contentRoot' | 'sourceCommit'>, token?: vscode.CancellationToken): Promise<string> {
  cancelled(token);
  const stat = await fs.promises.lstat(file).catch(error => {if (error.code === 'ENOENT') return undefined; throw error;});
  if (!stat) return 'missing';
  // Do not follow local links into user-owned/external data. Git compares the link target, not its destination bytes.
  if (stat.isSymbolicLink()) return 'link:' + await fs.promises.readlink(file);
  if (stat.isDirectory()) return 'directory'; // Git submodule state is fenced by its diff; never traverse it here.
  return 'file:' + await ordinaryBlob(file, branch, token);
}

async function aggregate(branch: BranchComparisonSnapshot, working: GitChangeSnapshot, base: readonly BaseEntry[],
  token?: vscode.CancellationToken): Promise<{changes: GitChange[]; savedFiles: Record<string, string>; fingerprint: string}> {
  cancelled(token);
  const result = await git(branch.gitRoot, ['diff', '--name-status', '-z', '--find-renames=50%', '--no-relative',
    '--no-ext-diff', '--no-textconv', '--no-color', branch.mergeBase, '--']);
  const changes = parseGitBranchChanges(result.stdout, branch.gitRoot, branch.contentRoot);
  const byPath = new Map(changes.map(change => [canonical(change.path), change]));
  const baseline = new Map(base.map(item => [canonical(item.path), item]));
  const candidates = [...new Map([...changes, ...working.changes].map(change => [canonical(change.path), change.path])).entries()]
    .sort(([a], [b]) => a.localeCompare(b));
  const saved = new Map<string, string>();
  for (const [key, file] of candidates) saved.set(key, await savedIdentity(file, branch, token));
  const blobs: Array<{path: string; oid: string}> = [];
  for (const change of working.changes.filter(change => change.status === '??').sort((a, b) => canonical(a.path).localeCompare(canonical(b.path)))) {
    const key = canonical(change.path), identity = saved.get(key), prior = baseline.get(key);
    if (!identity.startsWith('file:')) throw new GitBranchComparisonError('Untracked source must be an ordinary, non-linked file: ' + change.path);
    const oid = identity.slice('file:'.length);
    blobs.push({path: key, oid});
    // A committed deletion can be recreated as untracked. Compare its actual bytes, not the deletion in the index.
    if (prior?.oid === oid && /^(?:100644|100755)$/.test(prior.mode)) byPath.delete(key);
    else byPath.set(key, {path: change.path, status: prior ? 'M ' : 'A '});
  }
  // Git cannot detect an unstaged rename into an untracked destination. Preserve exact one-to-one identities safely.
  const deletedByOid = new Map<string, GitChange[]>();
  for (const change of byPath.values()) if (change.status[0] === 'D') {
    const prior = baseline.get(canonical(change.path));
    if (prior && /^(?:100644|100755)$/.test(prior.mode)) deletedByOid.set(prior.oid, [...deletedByOid.get(prior.oid) ?? [], change]);
  }
  const addedByOid = new Map<string, typeof blobs>();
  for (const blob of blobs) if (byPath.get(blob.path)?.status[0] === 'A')
    addedByOid.set(blob.oid, [...addedByOid.get(blob.oid) ?? [], blob]);
  for (const [oid, additions] of addedByOid) {
    const deleted = deletedByOid.get(oid);
    if (additions.length !== 1 || deleted?.length !== 1) continue;
    const addition = byPath.get(additions[0].path);
    byPath.delete(canonical(deleted[0].path));
    byPath.set(additions[0].path, {...addition, status: 'R ', previousPath: deleted[0].path});
  }
  const net = [...byPath.values()].sort((a, b) => canonical(a.path).localeCompare(canonical(b.path)));
  const diff = await trackedDigest(branch, token);
  return {changes: net, savedFiles: Object.fromEntries(saved),
    fingerprint: createHash('sha256').update(JSON.stringify([branch.fingerprint, working.fingerprint, net, diff, blobs, [...saved]])).digest('hex')};
}

/** Include committed branch work and saved local edits, excluding changes only on the target branch. */
export async function readGitLocalComparison(root: string, targetRef: string,
  token?: vscode.CancellationToken): Promise<GitLocalComparisonSnapshot> {
  cancelled(token);
  const working = await readGitChangeSnapshot(root, {includeHeadFiles: false});
  const branch = await readGitBranchComparison(root, 'HEAD', targetRef);
  if (working.headRevision !== branch.sourceCommit) throw new GitInventoryChangedError();
  const base = await baseEntries(branch, token);
  branch.headFiles = new Set(base.map(item => canonical(item.path)));
  const before = await aggregate(branch, working, base, token);
  const confirmed = await readGitChangeSnapshot(root, {includeHeadFiles: false});
  if (confirmed.fingerprint !== working.fingerprint) throw new GitInventoryChangedError();
  const after = await aggregate(branch, confirmed, base, token);
  if (before.fingerprint !== after.fingerprint) throw new GitInventoryChangedError();
  await assertGitBranchComparisonCurrent(root, branch); cancelled(token);
  return {branch, working, ...after};
}

/** Reject ref, index, path-list and actual saved-byte changes before displaying or applying results. */
export async function assertGitLocalComparisonCurrent(root: string, snapshot: GitLocalComparisonSnapshot,
  token?: vscode.CancellationToken): Promise<void> {
  cancelled(token); await assertGitBranchComparisonCurrent(root, snapshot.branch);
  const working = await readGitChangeSnapshot(root, {includeHeadFiles: false});
  if (working.fingerprint !== snapshot.working.fingerprint || working.headRevision !== snapshot.branch.sourceCommit)
    throw new GitInventoryChangedError();
  const base = await baseEntries(snapshot.branch, token);
  const value = await aggregate(snapshot.branch, working, base, token);
  if (value.fingerprint !== snapshot.fingerprint) throw new GitInventoryChangedError();
  const confirmed = await readGitChangeSnapshot(root, {includeHeadFiles: false});
  if (confirmed.fingerprint !== working.fingerprint) throw new GitInventoryChangedError();
  await assertGitBranchComparisonCurrent(root, snapshot.branch); cancelled(token);
}

/** Advance only explicitly CAS-verified expectation paths; never bless unrelated changes during an Apply transaction. */
export async function assertGitLocalComparisonUnchangedExcept(root: string, snapshot: GitLocalComparisonSnapshot,
  allowedPaths: readonly string[], token?: vscode.CancellationToken): Promise<GitLocalComparisonSnapshot> {
  cancelled(token); await assertGitBranchComparisonCurrent(root, snapshot.branch);
  if (!Array.isArray(allowedPaths) || !allowedPaths.length)
    throw new GitBranchComparisonError('Choose the exact expectation files that this transaction may update.');
  const allowed = new Set<string>();
  for (const file of allowedPaths) {
    cancelled(token);
    if (typeof file !== 'string' || !file || file.includes('\0') || !path.isAbsolute(file) ||
        !inside(snapshot.branch.contentRoot, file) || !inside(snapshot.branch.gitRoot, file) ||
        path.relative(snapshot.branch.gitRoot, file).split(path.sep).some(part => part.toLowerCase() === '.git'))
      throw new GitBranchComparisonError('Allowed expectation path lies outside this comparison.');
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || canonical(await fs.promises.realpath(file)) !== canonical(file))
      throw new GitBranchComparisonError('Allowed expectation path must be an ordinary, non-linked file.');
    allowed.add(canonical(file));
  }
  const current = await readGitLocalComparison(root, snapshot.branch.targetRef, token);
  for (const file of allowed) if (current.savedFiles[file] && !current.savedFiles[file].startsWith('file:'))
    throw new GitInventoryChangedError();
  if (current.branch.fingerprint !== snapshot.branch.fingerprint ||
      current.working.headRevision !== snapshot.working.headRevision ||
      current.working.indexFingerprint !== snapshot.working.indexFingerprint) throw new GitInventoryChangedError();
  const outsideChanges = (changes: readonly GitChange[]) => changes
    // A rename/copy is a relationship between both paths. No one allowed endpoint grants permission for the other.
    .filter(change => !allowed.has(canonical(change.path)) || !!change.previousPath)
    .map(change => ({path: canonical(change.path), status: change.status,
      ...(change.previousPath ? {previousPath: canonical(change.previousPath)} : {})}))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const outsideSaved = (saved: Record<string, string>) => Object.entries(saved ?? {})
    .filter(([file]) => !allowed.has(canonical(file)))
    .map(([file, identity]) => [canonical(file), identity])
    .sort(([a], [b]) => a.localeCompare(b));
  if (!snapshot.savedFiles || JSON.stringify(outsideChanges(current.working.changes)) !== JSON.stringify(outsideChanges(snapshot.working.changes)) ||
      JSON.stringify(outsideChanges(current.changes)) !== JSON.stringify(outsideChanges(snapshot.changes)) ||
      JSON.stringify(outsideSaved(current.savedFiles)) !== JSON.stringify(outsideSaved(snapshot.savedFiles)))
    throw new GitInventoryChangedError();
  // No mutation occurs here. The caller must separately verify allowed paths with its exact before/after CAS contract.
  return current;
}
