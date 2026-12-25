import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createHash } from 'crypto';
import { isWithinRepositoryPath as inside } from '../../helpers/repositoryPaths';
import { contentCheckPathKey } from './contentCheckPathKey';

export interface GitChange { path: string; status: string; previousPath?: string; }
export interface GitChangeSnapshot {
  changes: GitChange[];
  headFiles: Set<string>;
  headRevision?: string;
  fingerprint: string;
  /** Index identity is retained so explicit expectation writes cannot bless an unrelated staged change. */
  indexFingerprint?:string;
}
export class GitInventoryChangedError extends Error {
  constructor(){super('Git HEAD, index or changed file list changed during inventory. Refresh the list and retry.');}
}
const git = (cwd: string, args: string[]) => promisify(execFile)('git', ['-C', cwd, ...args],
  {windowsHide: true, maxBuffer: 32 * 1024 * 1024, env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}});

/** NUL records preserve spaces, Unicode and quoted-looking filenames; never split by lines. */
export function parseGitChanges(output: string, gitRoot: string, contentRoot = gitRoot): GitChange[] {
  const records = output.split('\0'), result: GitChange[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    if (record.length < 4 || record[2] !== ' ') throw new Error('Invalid Git status record.');
    const status = record.slice(0, 2), file = path.resolve(gitRoot, record.slice(3));
    if (/[RC]/.test(status) && !records[i + 1]) throw new Error('Git rename is missing its source path.');
    const previousPath = /[RC]/.test(status) ? path.resolve(gitRoot, records[++i] ?? '') : undefined;
    if (!inside(gitRoot, file) || previousPath && !inside(gitRoot, previousPath))
      throw new Error('Git returned a path outside the repository.');
    if (inside(contentRoot, file)) result.push({path: file, status, previousPath});
    else if (previousPath && inside(contentRoot, previousPath)) result.push({path: previousPath, status: ' D'});
  }
  return result;
}

async function context(root:string):Promise<{gitRoot:string;contentRoot:string;pathspec?:string}>{
  const top = await git(root, ['rev-parse', '--show-toplevel']);
  const gitRoot = path.resolve(top.stdout.trim());
  const contentRoot=path.resolve(root);
  if(!inside(gitRoot,contentRoot))throw new Error('Content root lies outside Git repository.');
  return{gitRoot,contentRoot,pathspec:path.relative(gitRoot,contentRoot)===''?undefined:
    ':(literal)'+path.relative(gitRoot,contentRoot).split(path.sep).join('/')};
}

async function status({gitRoot,contentRoot,pathspec}:Awaited<ReturnType<typeof context>>):Promise<GitChange[]>{
  if(!pathspec){
    const status = await git(gitRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    return parseGitChanges(status.stdout,gitRoot,contentRoot);
  }
  // Preserve tracked rename/copy identities across the content boundary, but do
  // not recursively discover untracked files in unrelated sibling workspaces.
  const [tracked,scoped]=await Promise.all([
    git(gitRoot,['status','--porcelain=v1','-z','--untracked-files=no']),
    git(gitRoot,['status','--porcelain=v1','-z','--untracked-files=all','--',pathspec])
  ]);
  const result=parseGitChanges(tracked.stdout,gitRoot,contentRoot);
  result.push(...parseGitChanges(scoped.stdout,gitRoot,contentRoot).filter(change=>change.status==='??'));
  return [...new Map(result.map(change=>[path.resolve(change.path),change])).values()];
}

async function headRevision(gitRoot:string):Promise<string|undefined>{
  return git(gitRoot,['rev-parse','--verify','--quiet','HEAD']).then(value=>value.stdout.trim(),error=>{
    if(error.code===1)return undefined;throw error;
  });
}
async function revision({gitRoot,pathspec}:Awaited<ReturnType<typeof context>>):Promise<{head?:string;index:string}>{
  const [head,index]=await Promise.all([
    headRevision(gitRoot),
    // Index object IDs detect staged-content changes even when porcelain status
    // letters and filenames remain identical. Read metadata, not all KB bytes.
    git(gitRoot,['ls-files','--stage','-z',...(pathspec?['--',pathspec]:[])])
  ]);
  return{head,index:createHash('sha256').update(index.stdout).digest('hex')};
}

async function headFiles(gitRoot:string,revision:string|undefined):Promise<Set<string>>{
  if(revision===undefined)return new Set();
  const tree = await git(gitRoot, ['ls-tree', '-r', '-z', '--name-only', revision]);
  return new Set(tree.stdout.split('\0').filter(Boolean).map(file => contentCheckPathKey(path.resolve(gitRoot, file))));
}

async function snapshot(root:string,includeHeadFiles:boolean):Promise<GitChangeSnapshot>{
  const scope=await context(root),before=await revision(scope);
  const changes=await status(scope);
  // No changed owner can consume HEAD identities in a clean list. Otherwise
  // ls-tree must use the resolved object, never a moving HEAD symbolic name.
  const files=includeHeadFiles&&changes.length?await headFiles(scope.gitRoot,before.head):new Set<string>();
  const confirmed=await status(scope),after=await revision(scope);
  if(JSON.stringify(before)!==JSON.stringify(after)||JSON.stringify(changes)!==JSON.stringify(confirmed))
    throw new GitInventoryChangedError();
  return{changes,headFiles:files,headRevision:before.head,indexFingerprint:before.index,
    fingerprint:createHash('sha256').update(JSON.stringify([before,changes])).digest('hex')};
}

/** Optimistic stable inventory; concurrent Git writers are rejected, never merged. */
export async function readGitChangeSnapshot(root:string,options?:{includeHeadFiles?:boolean}):Promise<GitChangeSnapshot>{
  return snapshot(root,options?.includeHeadFiles!==false);
}
export async function assertGitChangeSnapshotCurrent(root:string,value:GitChangeSnapshot):Promise<void>{
  if((await snapshot(root,false)).fingerprint!==value.fingerprint)throw new GitInventoryChangedError();
}
export async function readGitChanges(root: string): Promise<GitChange[]> {return(await snapshot(root,false)).changes;}
export async function readGitHeadFiles(root: string): Promise<Set<string>> {
  const scope=await context(root);return headFiles(scope.gitRoot,await headRevision(scope.gitRoot));
}

export async function readGitHeadSource(root: string, source: string, headRevision='HEAD'): Promise<string | undefined> {
  const gitRoot = path.resolve((await git(root, ['rev-parse', '--show-toplevel'])).stdout.trim());
  if (!inside(gitRoot, source)) throw new Error('Source lies outside Git repository');
  try { return (await git(gitRoot, ['show', headRevision+':' + path.relative(gitRoot, source).split(path.sep).join('/')])).stdout; }
  catch (error) { if (error.code === 128) return undefined; throw error; }
}
