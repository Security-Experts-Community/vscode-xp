import * as fs from 'fs';
import * as path from 'path';
import { execFile, spawn } from 'child_process';
import { withContentWriteLock } from '../../helpers/resourceWriteCoordinator';
import { isWithinRepositoryPath as contains } from '../../helpers/repositoryPaths';

export interface MergedMetadataStageTarget { file: string; after: string; }
export interface MergedMetadataStageResult { staged: string[]; failed: {file: string; message: string}[]; }

/** These execution failures abort the batch; ordinary path-specific Git errors do not. */
class GitExecutionError extends Error {
  constructor(message: string, public readonly reason: 'timeout' | 'output-limit') {
    super(message); this.name = 'GitExecutionError';
  }
}

const samePath = (left: string, right: string) => process.platform === 'win32'
  ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
  : path.resolve(left) === path.resolve(right);

/** Do not let an inherited alternate index/work tree redirect the user's explicit add. */
function gitEnvironment(): NodeJS.ProcessEnv {
  const env = {...process.env};
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  return {...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0'};
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let expired = false, closed = false, stopRequested = false, outputBytes = 0;
    let failure: Error | undefined;
    let stopping = Promise.resolve();
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    // Match ProcessHelper ownership: POSIX children get their own process group;
    // Windows stops only this spawned Git process tree, never all Git processes.
    const child = spawn('git', ['-C', cwd, ...args], {windowsHide: true,
      env: gitEnvironment(), detached: process.platform !== 'win32'});
    const stop = () => {
      if (closed || stopRequested) return;
      stopRequested = true;
      if (process.platform === 'win32' && child.pid) {
        stopping = new Promise<void>(done => {
          execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], {windowsHide: true, timeout: 5000},
            error => { if (error) child.kill(); done(); });
        });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
      }
    };
    const deadline = setTimeout(() => {
      expired = true; stop();
    }, 30000);
    const fail = (error: Error) => { failure ??= error; stop(); };
    const append = (chunks: Buffer[], chunk: Buffer) => {
      if (failure) return;
      outputBytes += chunk.length;
      if (outputBytes > 1024 * 1024) fail(new GitExecutionError('Git command output exceeded its 1 MiB limit.', 'output-limit'));
      else chunks.push(chunk);
    };
    child.stdout.on('data', (chunk: Buffer) => append(stdout, chunk));
    child.stderr.on('data', (chunk: Buffer) => append(stderr, chunk));
    child.once('error', fail); child.stdin.once('error', fail);
    child.stdout.once('error', fail); child.stderr.once('error', fail);
    child.once('close', code => {
      closed = true; clearTimeout(deadline);
      void stopping.then(() => {
        if (expired) reject(new GitExecutionError('Git command timed out after 30 seconds. Staging was not confirmed; inspect the Git index before retrying.', 'timeout'));
        else if (failure) reject(failure);
        else if (code !== 0) reject(new Error(Buffer.concat(stderr).toString('utf8').trim() || `Git command failed with exit code ${code ?? -1}.`));
        else resolve(Buffer.concat(stdout).toString('utf8'));
      });
    });
    child.stdin.end();
  });
}

/** Reject links/junctions in the entire path, not just in the metadata leaf. */
function assertPlainPath(file: string, directory: boolean): string {
  let current = path.parse(file).root;
  for (const component of file.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw new Error('Symlinked metadata paths are not supported.');
    if (!samePath(current, file) && !stat.isDirectory()) throw new Error('Metadata parent is not a directory.');
  }
  const stat = fs.lstatSync(file);
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error('Metadata path has an unexpected file type.');
  const real = fs.realpathSync.native(file);
  if (!samePath(real, file)) throw new Error('Metadata path changed its canonical location.');
  return real;
}

/**
 * Stage only already-saved, verified metadata from the captured KB root. The
 * caller must gate this external-tool action on workspace trust (Git filters
 * may execute programs). Git owns its index lock; no retry, rollback or cleanup
 * of another process's index is attempted here.
 */
export async function stageMergedMetadata(targets: readonly MergedMetadataStageTarget[], root: string,
  onProgress: (completed: number, total: number) => void = () => {},
  isActive: () => boolean = () => true): Promise<MergedMetadataStageResult> {
  const requested = targets.map(target => ({file: target.file, after: target.after}));
  const result: MergedMetadataStageResult = {staged: [], failed: []};
  const finished = new Set<MergedMetadataStageTarget>();
  if (!requested.length) return result;
  const assertActive = () => {
    if (!isActive()) throw new Error('Metadata staging was stopped because its preview or workspace context is no longer active.');
  };
  const failAll = (error: unknown) => {
    for (const target of requested) if (!finished.has(target))
      result.failed.push({file: target.file, message: String((error as { message?: unknown }).message ?? error)});
    return result;
  };
  try {
    assertActive();
    if (!path.isAbsolute(root)) throw new Error('The captured KB root must be absolute.');
    const contentRoot = path.resolve(root), canonicalRoot = assertPlainPath(contentRoot, true);
    return await withContentWriteLock(contentRoot, async () => {
      assertActive();
      const gitRoot = path.resolve((await git(contentRoot, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, ''));
      assertActive();
      if (!contains(gitRoot, canonicalRoot)) throw new Error('The captured KB root is outside its Git work tree.');
      const keys = requested.map(target => path.isAbsolute(target.file)
        ? (process.platform === 'win32' ? path.resolve(target.file).toLowerCase() : path.resolve(target.file)) : target.file);
      for (const [index, target] of requested.entries()) {
        onProgress(index, requested.length);
        try {
          assertActive();
          if (!path.isAbsolute(target.file)) throw new Error('Metadata paths must be absolute.');
          const file = path.resolve(target.file);
          if (keys.indexOf(keys[index]) !== keys.lastIndexOf(keys[index])) throw new Error('Duplicate metadata staging target.');
          if (!contains(contentRoot, file) || !/^metainfo\.ya?ml$/i.test(path.basename(file)))
            throw new Error('Only selected metainfo.yml/metainfo.yaml files inside the captured KB root can be staged.');
          assertPlainPath(file, false);
          const owner = path.resolve((await git(path.dirname(file), ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, ''));
          if (!samePath(owner, gitRoot)) throw new Error('Metadata belongs to a different or nested Git repository.');
          // No await between the final path/byte fence and launching git add.
          if (!samePath(assertPlainPath(contentRoot, true), canonicalRoot) || !contains(canonicalRoot, assertPlainPath(file, false)))
            throw new Error('Metadata moved outside the captured KB root.');
          if (!fs.readFileSync(file).equals(Buffer.from(target.after, 'utf8')))
            throw new Error('Saved metadata changed before staging; review and stage it manually.');
          assertActive();
          await git(gitRoot, ['--literal-pathspecs', 'add', '--', path.relative(gitRoot, file).split(path.sep).join('/')]);
          result.staged.push(target.file);
        } catch (error) {
          result.failed.push({file: target.file, message: String(error.message ?? error)});
          // Do not spend another deadline per file on the same stalled/noisy
          // tool. Preserve completed adds and report untouched targets below.
          if (error instanceof GitExecutionError) { finished.add(target); throw error; }
        }
        finished.add(target);
        onProgress(index + 1, requested.length);
      }
      return result;
    });
  } catch (error) { return failAll(error); }
}
