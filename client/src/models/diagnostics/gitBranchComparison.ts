import * as path from 'path';
import * as fs from 'fs';
import {execFile, spawn} from 'child_process';
import {promisify} from 'util';
import {createHash} from 'crypto';
import type * as vscode from 'vscode';
import type {GitChange} from './gitChanges';
import {OperationCanceledException} from '../operationCanceledException';
import { isWithinRepositoryPath as inside } from '../../helpers/repositoryPaths';

export type GitContentChange = GitChange;
export interface BranchComparisonSnapshot {
  gitRoot: string;
  contentRoot: string;
  sourceRef: string;
  targetRef: string;
  sourceCommit: string;
  targetCommit: string;
  mergeBase: string;
  changes: GitContentChange[];
  /** Merge-base identities, not the current checkout's HEAD. */
  headFiles: Set<string>;
  fingerprint: string;
}
export interface GitBranchRef {name: string; fullName: string; commit: string; kind: 'local'|'remote'; remote?: string; upstream?: string;}
export interface GitBranchRefs {currentBranch?: string; headCommit?: string; refs: GitBranchRef[]; remotes: string[];}
export interface GitBranchTreeEntry {path: string; gitPath: string; oid: string; mode: '100644'|'100755';}
export interface GitBranchMaterializationProgress {completedFiles: number; totalFiles: number; bytes: number; path: string;}
export class GitBranchComparisonError extends Error {}
export class GitBranchComparisonChangedError extends GitBranchComparisonError {
  constructor() {super('The source or target Git ref changed. Refresh the comparison and retry.');}
}
const oidPattern = /^(?:[a-f\d]{40}|[a-f\d]{64})$/;
const canonical = (file: string) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const git = (root: string, args: string[], timeout = 30000) => promisify(execFile)('git', ['-C', root, ...args], {
  windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8',
  env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}
});
function refName(value: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new GitBranchComparisonError('Choose both a source and target Git ref.');
  if (/^[\s]*-/.test(value) || /[\x00-\x1f\x7f]/.test(value))
    throw new GitBranchComparisonError('Invalid Git ref.');
  return value.trim();
}
function commitOid(value: string): string {
  if (!oidPattern.test(value)) throw new GitBranchComparisonError('Invalid immutable Git commit ID.');
  return value;
}
function decodeGitText(bytes: Buffer): string {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes))
    throw new GitBranchComparisonError('Source is not valid UTF-8; review its original bytes manually.');
  return text;
}
async function context(root: string): Promise<{gitRoot: string; contentRoot: string}> {
  const contentRoot = path.resolve(root);
  const top = await git(contentRoot, ['rev-parse', '--show-toplevel']);
  const gitRoot = path.resolve(top.stdout.trim());
  if (!inside(gitRoot, contentRoot)) throw new GitBranchComparisonError('Content root lies outside the Git repository.');
  return {gitRoot, contentRoot};
}
async function resolveCommit(gitRoot: string, ref: string): Promise<string> {
  try {
    ref = refName(ref);
    if (!ref.startsWith('refs/') && !oidPattern.test(ref) && !/[~^:{}@]/.test(ref)) {
      const candidates = new Set(['refs/' + ref, 'refs/tags/' + ref, 'refs/heads/' + ref,
        'refs/remotes/' + ref, 'refs/remotes/' + ref + '/HEAD']);
      const matching = (await git(gitRoot, ['for-each-ref', '--format=%(refname)', '--', ...candidates])).stdout
        .split(/\r?\n/).filter(name => candidates.has(name));
      if (matching.length > 1) throw new GitBranchComparisonError('Ambiguous Git ref; choose its fully qualified name: ' + ref);
    }
    const resolved = await git(gitRoot, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']);
    if (/ambiguous/i.test(resolved.stderr)) throw new GitBranchComparisonError('Ambiguous Git ref; choose its fully qualified name: ' + ref);
    return commitOid(resolved.stdout.trim());
  } catch (error) {
    if (error instanceof GitBranchComparisonError) throw error;
    throw new GitBranchComparisonError('Git ref does not resolve to a commit: ' + ref);
  }
}
async function resolveCommits(gitRoot: string, sourceRef: string, targetRef: string): Promise<[string, string]> {
  const results = await Promise.allSettled([resolveCommit(gitRoot, sourceRef), resolveCommit(gitRoot, targetRef)]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  return results.map(result => (result as PromiseFulfilledResult<string>).value) as [string, string];
}
function absoluteGitPath(gitRoot: string, name: string): string {
  if (!name || name.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git') ||
      process.platform === 'win32' && /[\\:]/.test(name)) throw new GitBranchComparisonError('Unsafe path in Git tree.');
  const file = path.resolve(gitRoot, name);
  if (!inside(gitRoot, file) || path.isAbsolute(name)) throw new GitBranchComparisonError('Git returned a path outside the repository.');
  return file;
}
/** name-status -z uses separate status/path records; rename old/new order differs from porcelain. */
export function parseGitBranchChanges(output: string, gitRoot: string, contentRoot = gitRoot): GitContentChange[] {
  const records = output.split('\0');
  if (records.pop() !== '') throw new GitBranchComparisonError('Truncated Git diff path records.');
  const changes: GitContentChange[] = [];
  for (let i = 0; i < records.length;) {
    const status = records[i++];
    if (!/^(?:[MADT]|[RC]\d{1,3})$/.test(status)) throw new GitBranchComparisonError('Unsupported Git diff status: ' + status);
    const old = records[i++];
    if (old === undefined) throw new GitBranchComparisonError('Git diff is missing a path.');
    const previousPath = /^[RC]/.test(status) ? absoluteGitPath(gitRoot, old) : undefined;
    const name = previousPath ? records[i++] : old;
    if (name === undefined) throw new GitBranchComparisonError('Git rename is missing its destination.');
    const file = absoluteGitPath(gitRoot, name);
    if (inside(contentRoot, file)) changes.push({path: file, status: status[0] + ' ', ...(previousPath ? {previousPath} : {})});
    else if (previousPath && inside(contentRoot, previousPath)) changes.push({path: previousPath, status: 'D '});
  }
  return changes;
}
interface TreeRecord {path: string; gitPath: string; oid: string; mode: string; type: string;}
async function tree(gitRoot: string, commit: string): Promise<TreeRecord[]> {
  const output = (await git(gitRoot, ['ls-tree', '-r', '-z', '--full-tree', commitOid(commit)])).stdout;
  const records = output.split('\0');
  if (records.pop() !== '') throw new GitBranchComparisonError('Truncated Git tree records.');
  return records.map(record => {
    const match = /^(\d{6}) (blob|commit) ([a-f\d]{40}|[a-f\d]{64})\t([\s\S]+)$/.exec(record);
    if (!match) throw new GitBranchComparisonError('Invalid Git tree record.');
    return {mode: match[1], type: match[2], oid: match[3], gitPath: match[4], path: absoluteGitPath(gitRoot, match[4])};
  });
}
async function snapshotContext(root: string, snapshot: BranchComparisonSnapshot) {
  const scope = await context(root);
  if (canonical(scope.gitRoot) !== canonical(snapshot.gitRoot) || canonical(scope.contentRoot) !== canonical(snapshot.contentRoot))
    throw new GitBranchComparisonError('The comparison belongs to another content root.');
  commitOid(snapshot.sourceCommit); commitOid(snapshot.targetCommit); commitOid(snapshot.mergeBase);
  return scope;
}
export async function assertGitBranchComparisonCurrent(root: string, snapshot: BranchComparisonSnapshot): Promise<void> {
  const scope = await snapshotContext(root, snapshot);
  try {
    const [source, target] = await resolveCommits(scope.gitRoot, snapshot.sourceRef, snapshot.targetRef);
    if (source !== snapshot.sourceCommit || target !== snapshot.targetCommit) throw new GitBranchComparisonChangedError();
  } catch (error) {
    if (error instanceof GitBranchComparisonChangedError) throw error;
    throw new GitBranchComparisonChangedError();
  }
}
/** MR semantics: source-side changes since its common ancestor with the target, never working-tree bytes. */
export async function readGitBranchComparison(root: string, sourceRef: string, targetRef: string): Promise<BranchComparisonSnapshot> {
  sourceRef = refName(sourceRef); targetRef = refName(targetRef);
  const scope = await context(root);
  const [sourceCommit, targetCommit] = await resolveCommits(scope.gitRoot, sourceRef, targetRef);
  let mergeBase: string;
  try {
    const bases = (await git(scope.gitRoot, ['merge-base', '--all', sourceCommit, targetCommit])).stdout.trim().split(/\r?\n/);
    if (bases.length !== 1) throw new GitBranchComparisonError('The comparison has multiple merge bases; choose an unambiguous target.');
    mergeBase = commitOid(bases[0]);
  } catch (error) {
    if (error instanceof GitBranchComparisonError) throw error;
    throw new GitBranchComparisonError('The source and target refs have no common merge base.');
  }
  const changes = parseGitBranchChanges((await git(scope.gitRoot, ['diff', '--name-status', '-z', '--find-renames=50%',
    '--no-ext-diff', '--no-textconv', '--no-color', mergeBase, sourceCommit, '--'])).stdout, scope.gitRoot, scope.contentRoot);
  const headFiles = new Set(changes.length ? (await tree(scope.gitRoot, mergeBase)).map(item => canonical(item.path)) : []);
  const snapshot: BranchComparisonSnapshot = {...scope, sourceRef, targetRef, sourceCommit, targetCommit, mergeBase, changes, headFiles,
    fingerprint: createHash('sha256').update(JSON.stringify([scope, sourceRef, targetRef, sourceCommit, targetCommit, mergeBase, changes])).digest('hex')};
  await assertGitBranchComparisonCurrent(root, snapshot);
  return snapshot;
}
export async function listGitBranchRefs(root: string): Promise<GitBranchRefs> {
  const {gitRoot} = await context(root);
  const [listing, current, head, remotes] = await Promise.all([
    git(gitRoot, ['for-each-ref', '--sort=refname', '--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream)%00', 'refs/heads/', 'refs/remotes/']),
    git(gitRoot, ['symbolic-ref', '--quiet', 'HEAD']).then(value => {
      const name = value.stdout.trim(), prefix = 'refs/heads/';
      return name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
    }, error => {if (error.code === 1) return undefined; throw error;}),
    resolveCommit(gitRoot, 'HEAD').catch(() => undefined), git(gitRoot, ['remote'])
  ]);
  const refs = listing.stdout.split('\n').filter(Boolean).flatMap(line => {
    const [fullName, commit, symbolic, upstream] = line.split('\0');
    if (symbolic || !oidPattern.test(commit)) return [];
    const kind = fullName.startsWith('refs/heads/') ? 'local' as const : 'remote' as const;
    const name = fullName.slice(kind === 'local' ? 'refs/heads/'.length : 'refs/remotes/'.length);
    return [{name, fullName, commit, kind, ...(kind === 'remote' ? {remote: name.split('/')[0]} : {}),
      ...(upstream ? {upstream} : {})}];
  });
  return {currentBranch: current, headCommit: head, refs, remotes: remotes.stdout.split(/\r?\n/).filter(Boolean)};
}

/** Only a checked-out local source or a local branch tracking the exact remote source can receive edits. */
export function writableSourceBranch(listing: GitBranchRefs, snapshot: Pick<BranchComparisonSnapshot, 'sourceRef'|'sourceCommit'>): string | undefined {
  if (!listing.currentBranch || listing.headCommit !== snapshot.sourceCommit) return;
  const current = listing.refs.find(ref => ref.fullName === 'refs/heads/' + listing.currentBranch);
  const source = listing.refs.find(ref => ref.fullName === snapshot.sourceRef);
  if (current?.commit !== snapshot.sourceCommit || source?.commit !== snapshot.sourceCommit) return;
  if (current.fullName === source.fullName || source.kind === 'remote' && current.upstream === source.fullName)
    return current.fullName;
}
/** Explicit user action only. Update remote-tracking heads, not checkout, local heads, tags or submodules. */
export async function fetchGitBranchRefs(root: string, remote?: string): Promise<GitBranchRefs> {
  const scope = await context(root), before = await listGitBranchRefs(root);
  remote = remote ?? (before.remotes.includes('origin') ? 'origin' : before.remotes.length === 1 ? before.remotes[0] : undefined);
  if (!remote || !before.remotes.includes(remote) || remote.startsWith('-') || /[\x00-\x20\x7f\\:*?[\]]/.test(remote))
    throw new GitBranchComparisonError('Choose a configured Git remote to fetch.');
  await git(scope.gitRoot, ['fetch', '--no-tags', '--no-prune', '--no-recurse-submodules', '--no-auto-maintenance', '--no-write-fetch-head',
    '--refmap=', '--', remote, '+refs/heads/*:refs/remotes/' + remote + '/*'], 120000);
  return listGitBranchRefs(root);
}
export async function readGitBranchTree(root: string, snapshot: BranchComparisonSnapshot, side: 'source'|'base' = 'source'): Promise<GitBranchTreeEntry[]> {
  const scope = await snapshotContext(root, snapshot);
  const entries = (await tree(scope.gitRoot, side === 'source' ? snapshot.sourceCommit : snapshot.mergeBase))
    .filter(item => inside(scope.contentRoot, item.path));
  return entries.map(item => {
    if (item.type !== 'blob' || item.mode !== '100644' && item.mode !== '100755')
      throw new GitBranchComparisonError('Symlink or submodule cannot be reviewed as an ordinary source file: ' + item.gitPath);
    return {...item, mode: item.mode as '100644'|'100755'};
  });
}
export async function readGitComparisonSource(root: string, snapshot: BranchComparisonSnapshot, sourcePath: string,
  side: 'source'|'base' = 'source'): Promise<string | undefined> {
  const scope = await snapshotContext(root, snapshot), file = path.resolve(sourcePath);
  const oldRename = side === 'base' && snapshot.changes.some(change => change.previousPath && canonical(change.previousPath) === canonical(file));
  if (!inside(scope.gitRoot, file) || !inside(scope.contentRoot, file) && !oldRename)
    throw new GitBranchComparisonError('Source lies outside this comparison.');
  const commit = side === 'source' ? snapshot.sourceCommit : snapshot.mergeBase;
  const object = commitOid(commit) + ':' + path.relative(scope.gitRoot, file).split(path.sep).join('/');
  try {
    const output = await promisify(execFile)('git', ['-C', scope.gitRoot, 'cat-file', 'blob', object], {
      windowsHide: true, timeout: 30000, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer',
      env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}
    });
    return decodeGitText(output.stdout);
  }
  catch (error) {if (error.code === 128 && /does not exist|not a valid object name|exists on disk, but not in/i.test(error.stderr?.toString() ?? '')) return undefined; throw error;}
}

/** One request in flight; the consumer either retains a bounded slice or drains it without allocation. */
async function withGitBlobReader<T>(gitRoot: string, token: vscode.CancellationToken | undefined,
  action: (read: (oid: string, header: (size: number) => void, consume: (chunk: Buffer) => void) => Promise<number>) => Promise<T>): Promise<T> {
  const child = spawn('git', ['-C', gitRoot, 'cat-file', '--batch'], {windowsHide: true,
    env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}, stdio: ['pipe', 'pipe', 'pipe']});
  let failure: Error, stderr = '', timer: ReturnType<typeof setTimeout>, reading = false;
  const closed = new Promise<{code: number}>(resolve => child.once('close', code => resolve({code})));
  const fail = (error: Error) => {
    failure ??= error;
    child.stdin.destroy(); child.stdout.destroy();
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill();
  };
  const cancelled = () => {if (token?.isCancellationRequested) throw new OperationCanceledException('Git source reading cancelled');};
  const touch = () => {clearTimeout(timer); timer = setTimeout(() => fail(new GitBranchComparisonError('Git blob stream timed out.')), 30000);};
  child.on('error', fail); child.stdin.on('error', fail);
  child.stderr.on('data', data => {if (stderr.length < 8192) stderr += data.toString().slice(0, 8192 - stderr.length);});
  const subscription = token?.onCancellationRequested(() => fail(new OperationCanceledException('Git source reading cancelled')));
  const iterator = child.stdout[Symbol.asyncIterator]();
  let chunk = Buffer.alloc(0), offset = 0;
  const available = async () => {
    cancelled(); if (failure) throw failure;
    if (offset < chunk.length) return;
    const next = await iterator.next();
    if (failure) throw failure;
    if (next.done) throw new GitBranchComparisonError('Unexpected EOF in Git blob stream.');
    chunk = Buffer.from(next.value); offset = 0; touch();
  };
  const line = async () => {
    const parts: Buffer[] = []; let length = 0;
    while (true) {
      await available(); const newline = chunk.indexOf(10, offset), end = newline < 0 ? chunk.length : newline;
      const part = chunk.subarray(offset, end); parts.push(part); length += part.length;
      if (length > 1024) throw new GitBranchComparisonError('Oversized Git blob header.');
      offset = end + (newline < 0 ? 0 : 1);
      if (newline >= 0) return Buffer.concat(parts).toString('ascii');
    }
  };
  const read = async (oid: string, header: (size: number) => void, consume: (value: Buffer) => void): Promise<number> => {
    if (reading) throw new GitBranchComparisonError('Concurrent reads on one Git blob stream are not supported.');
    reading = true;
    try {
      cancelled(); commitOid(oid);
      await new Promise<void>((resolve, reject) => child.stdin.write(oid + '\n', error => error ? reject(error) : resolve()));
      const parsed = /^(\S+) blob (\d+)$/.exec(await line());
      if (!parsed || parsed[1] !== oid || !Number.isSafeInteger(Number(parsed[2]))) throw new GitBranchComparisonError('Unexpected Git blob response.');
      const size = Number(parsed[2]); header(size);
      let remaining = size;
      while (remaining) {
        await available(); const length = Math.min(remaining, chunk.length - offset);
        consume(chunk.subarray(offset, offset + length)); offset += length; remaining -= length;
      }
      await available();
      if (chunk[offset++] !== 10) throw new GitBranchComparisonError('Invalid Git blob delimiter.');
      return size;
    } finally {reading = false;}
  };
  touch();
  try {
    cancelled(); const result = await action(read); cancelled(); child.stdin.end();
    if (offset !== chunk.length || !(await iterator.next()).done) throw new GitBranchComparisonError('Unexpected trailing Git blob output.');
    const ended = await closed;
    if (failure) throw failure;
    if (ended.code !== 0) throw new GitBranchComparisonError('Git blob process failed: ' + stderr);
    return result;
  } catch (error) {fail(error); throw failure;}
  finally {
    clearTimeout(timer); subscription?.dispose();
    const drained = await Promise.race([closed.then(() => true), new Promise<false>(resolve => {timer = setTimeout(() => resolve(false), 10000);})]);
    clearTimeout(timer);
    if (!drained) throw new GitBranchComparisonError('Owned Git blob process did not close.');
  }
}

/** Pinned bulk read, with no per-file subprocess or mutable-ref lookup. Keys are filesystem identities. */
export async function readGitComparisonSources(root: string, snapshot: BranchComparisonSnapshot, sourcePaths: readonly string[],
  side: 'source'|'base' = 'source', token?: vscode.CancellationToken,
  progress?: (value: GitBranchMaterializationProgress) => void): Promise<Map<string, string|undefined|Error>> {
  const cancelled = () => {if (token?.isCancellationRequested) throw new OperationCanceledException('Git source reading cancelled');};
  cancelled();
  const scope = await snapshotContext(root, snapshot);
  const requested = new Map(sourcePaths.map(file => [canonical(file), path.resolve(file)]));
  const result = new Map<string, string|undefined|Error>();
  if (!requested.size) return result;
  const records = await tree(scope.gitRoot, side === 'source' ? snapshot.sourceCommit : snapshot.mergeBase);
  const byPath = new Map<string, TreeRecord|Error>();
  for (const item of records) {
    const key = canonical(item.path);
    byPath.set(key, byPath.has(key) ? new GitBranchComparisonError('Git paths have an ambiguous filesystem identity.') : item);
  }
  const previous = new Set(snapshot.changes.flatMap(change => change.previousPath ? [canonical(change.previousPath)] : []));
  const pending: Array<{key: string; item: TreeRecord}> = [];
  for (const [key, file] of requested) {
    cancelled();
    if (!inside(scope.gitRoot, file) || !inside(scope.contentRoot, file) && !(side === 'base' && previous.has(key)) || file.includes('\0')) {
      result.set(key, new GitBranchComparisonError('Source lies outside this comparison.')); continue;
    }
    const item = byPath.get(key);
    if (!item || item instanceof Error) {result.set(key, item as Error|undefined); continue;}
    if (item.type !== 'blob' || item.mode !== '100644' && item.mode !== '100755') {
      result.set(key, new GitBranchComparisonError('Symlink or submodule is not an ordinary source file.')); continue;
    }
    pending.push({key, item});
  }
  let completedFiles = result.size, bytes = 0, retained = 0;
  progress?.({completedFiles, totalFiles: requested.size, bytes, path: ''}); cancelled();
  if (!pending.length) return result;
  const maxFileBytes = 1024 * 1024, maxRetainedBytes = 16 * 1024 * 1024;
  return withGitBlobReader(scope.gitRoot, token, async read => {
    for (const {key, item} of pending) {
      cancelled(); let problem: Error, parts: Buffer[] = [];
      bytes += await read(item.oid, size => {
        if (size > maxFileBytes) problem = new GitBranchComparisonError('Source exceeds the 1 MiB semantic-review limit.');
        else if (retained + size > maxRetainedBytes) problem = new GitBranchComparisonError('Source exceeds the 16 MiB retained-review budget.');
      }, chunk => {if (!problem) parts.push(Buffer.from(chunk));});
      if (!problem) {
        try {
          const text = decodeGitText(Buffer.concat(parts)), size = Buffer.byteLength(text, 'utf8');
          if (retained + size > maxRetainedBytes) problem = new GitBranchComparisonError('Decoded source exceeds the retained-review budget.');
          else {retained += size; result.set(key, text);}
        } catch (error) {problem = error;}
      }
      parts = undefined;
      if (problem) result.set(key, problem);
      progress?.({completedFiles: ++completedFiles, totalFiles: requested.size, bytes, path: path.relative(scope.contentRoot, item.path)});
    }
    return result;
  });
}

/** Stage the pinned source into an empty caller-owned lease. Partial files remain caller-owned on failure. */
export async function materializeGitBranchSource(root: string, snapshot: BranchComparisonSnapshot, destination: string,
  token?: vscode.CancellationToken, progress?: (value: GitBranchMaterializationProgress) => void): Promise<{root: string; files: number; bytes: number; sourceCommit: string}> {
  const cancelled = () => {if (token?.isCancellationRequested) throw new OperationCanceledException('Git source materialization cancelled');};
  cancelled();
  const scope = await snapshotContext(root, snapshot), targetRoot = path.resolve(destination);
  if (inside(scope.gitRoot, targetRoot) || inside(targetRoot, scope.gitRoot))
    throw new GitBranchComparisonError('Materialization destination must be outside the source Git repository.');
  const targetStat = await fs.promises.lstat(targetRoot);
  if (!targetStat.isDirectory() || targetStat.isSymbolicLink() || canonical(await fs.promises.realpath(targetRoot)) !== canonical(targetRoot) ||
      (await fs.promises.readdir(targetRoot)).length) throw new GitBranchComparisonError('Materialization requires an empty, non-linked owned directory.');
  const files = await readGitBranchTree(root, snapshot);
  const targets = new Set<string>();
  for (const item of files) {
    const relative = path.relative(scope.contentRoot, item.path), target = path.join(targetRoot, relative);
    if (!inside(targetRoot, target) || targets.has(canonical(target))) throw new GitBranchComparisonError('Git paths collide or escape the destination.');
    if (process.platform === 'win32' && relative.split(path.sep).some(part => /[<>:"|?*\x00-\x1f]|[. ]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new GitBranchComparisonError('Git path is not a safe Windows file name.');
    targets.add(canonical(target));
  }
  cancelled();
  await assertGitBranchComparisonCurrent(root, snapshot);
  let count = 0, bytes = 0;
  progress?.({completedFiles: count, totalFiles: files.length, bytes, path: ''});
  if (!files.length) return {root: targetRoot, files: 0, bytes, sourceCommit: snapshot.sourceCommit};
  const child = spawn('git', ['-C', scope.gitRoot, 'cat-file', '--batch'], {windowsHide: true,
    env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}, stdio: ['pipe', 'pipe', 'pipe']});
  let failure: Error, stderr = '', timer: ReturnType<typeof setTimeout>;
  const closed = new Promise<{code: number; signal: string}>(resolve => child.once('close', (code, signal) => resolve({code, signal})));
  const fail = (error: Error) => {
    failure ??= error;
    child.stdin.destroy(); child.stdout.destroy();
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill();
  };
  const touch = () => {clearTimeout(timer); timer = setTimeout(() => fail(new GitBranchComparisonError('Git blob stream timed out.')), 30000);};
  child.on('error', fail); child.stdin.on('error', fail);
  child.stderr.on('data', data => {if (stderr.length < 8192) stderr += data.toString().slice(0, 8192 - stderr.length);});
  const subscription = token?.onCancellationRequested(() => fail(new OperationCanceledException('Git source materialization cancelled')));
  const iterator = child.stdout[Symbol.asyncIterator]();
  let chunk = Buffer.alloc(0), offset = 0;
  const available = async () => {
    if (failure) throw failure;
    if (offset < chunk.length) return;
    const next = await iterator.next();
    if (failure) throw failure;
    if (next.done) throw new GitBranchComparisonError('Unexpected EOF in Git blob stream.');
    chunk = Buffer.from(next.value); offset = 0; touch();
  };
  const line = async () => {
    const parts: Buffer[] = []; let length = 0;
    while (true) {
      await available(); const newline = chunk.indexOf(10, offset), end = newline < 0 ? chunk.length : newline;
      const part = chunk.subarray(offset, end); parts.push(part); length += part.length;
      if (length > 1024) throw new GitBranchComparisonError('Oversized Git blob header.');
      offset = end + (newline < 0 ? 0 : 1);
      if (newline >= 0) return Buffer.concat(parts).toString('ascii');
    }
  };
  touch();
  // Stream every request while the responses are read: one write-and-wait round trip per file made
  // a full-KB snapshot (~124k files) take ~12 minutes. Backpressure via 'drain'; any failure stops both.
  const requests = (async () => {
    for (const item of files) {
      if (failure || token?.isCancellationRequested) return;
      if (!child.stdin.write(item.oid + '\n')) await new Promise<void>(resolve => {
        const done = () => { child.stdin.off('drain', done); child.stdin.off('close', done); resolve(); };
        child.stdin.once('drain', done); child.stdin.once('close', done);
      });
    }
  })().catch(fail);
  // Each new parent directory is created and its containment verified once, not for every file.
  const verifiedParents = new Set<string>();
  // Small blobs are buffered and written by a bounded pool: creating ~124k files one at a time
  // dominated the snapshot on Windows. Large blobs keep the streaming path below.
  const SMALL_BLOB = 1024 * 1024, WRITERS = 32;
  const writing = new Set<Promise<void>>();
  let writeFailure: Error | undefined;
  const schedule = (target: string, data: Buffer, mode: number) => {
    const job = fs.promises.writeFile(target, data, {flag: 'wx', mode})
      .catch(error => { writeFailure ??= error; })
      .finally(() => { writing.delete(job); if (!failure) touch(); }); // a finished write is progress too
    writing.add(job);
  };
  try {
    cancelled();
    for (const item of files) {
      cancelled();
      const header = /^(\S+) blob (\d+)$/.exec(await line());
      if (!header || header[1] !== item.oid || !Number.isSafeInteger(Number(header[2]))) throw new GitBranchComparisonError('Unexpected Git blob response.');
      let remaining = Number(header[2]);
      const target = path.join(targetRoot, path.relative(scope.contentRoot, item.path)), parent = path.dirname(target);
      if (!verifiedParents.has(parent)) {
        await fs.promises.mkdir(parent, {recursive: true});
        if (!inside(targetRoot, await fs.promises.realpath(parent))) throw new GitBranchComparisonError('Materialization parent escaped its lease.');
        verifiedParents.add(parent);
      }
      const mode = item.mode === '100755' ? 0o755 : 0o644;
      if (writeFailure) throw writeFailure;
      if (remaining <= SMALL_BLOB) {
        const data = Buffer.allocUnsafe(remaining);
        let filled = 0;
        while (filled < data.length) {
          cancelled(); await available();
          const length = Math.min(data.length - filled, chunk.length - offset);
          chunk.copy(data, filled, offset, offset + length);
          filled += length; offset += length;
        }
        bytes += data.length;
        schedule(target, data, mode);
        if (writing.size >= WRITERS) await Promise.race(writing);
        await available();
        if (chunk[offset++] !== 10) throw new GitBranchComparisonError('Invalid Git blob delimiter.');
        count++;
        progress?.({completedFiles: count, totalFiles: files.length, bytes, path: path.relative(targetRoot, target)});
        continue;
      }
      const file = await fs.promises.open(target, 'wx', mode);
      try {
        while (remaining) {
          cancelled(); await available(); const length = Math.min(remaining, chunk.length - offset);
          let written = 0;
          while (written < length) {
            const result = await file.write(chunk, offset + written, length - written);
            if (!result.bytesWritten) throw new GitBranchComparisonError('Could not write the Git source snapshot.');
            written += result.bytesWritten; touch();
          }
          offset += length; remaining -= length; bytes += length;
        }
      } finally {await file.close();}
      await available();
      if (chunk[offset++] !== 10) throw new GitBranchComparisonError('Invalid Git blob delimiter.');
      count++;
      progress?.({completedFiles: count, totalFiles: files.length, bytes, path: path.relative(targetRoot, target)});
    }
    await requests;
    await Promise.all(writing);
    if (writeFailure) throw writeFailure;
    child.stdin.end();
    if (offset !== chunk.length || !(await iterator.next()).done) throw new GitBranchComparisonError('Unexpected trailing Git blob output.');
    const result = await closed;
    if (failure) throw failure;
    if (result.code !== 0) throw new GitBranchComparisonError('Git blob process failed: ' + stderr);
    cancelled(); await assertGitBranchComparisonCurrent(root, snapshot);
    return {root: targetRoot, files: count, bytes, sourceCommit: snapshot.sourceCommit};
  } catch (error) {
    fail(error); await Promise.allSettled(writing); throw failure;
  } finally {
    clearTimeout(timer); subscription?.dispose();
    let drained = await Promise.race([closed.then(() => true), new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), 10000);
    })]);
    clearTimeout(timer);
    if (!drained && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      drained = await Promise.race([closed.then(() => true), new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), 5000);
      })]);
      clearTimeout(timer);
    }
    // Never replace the real cause (timeout, cancellation, write error) with this cleanup symptom.
    if (!drained && !failure) throw new GitBranchComparisonError('Owned Git blob process did not close.');
  }
}
