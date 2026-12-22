import * as path from 'path';
import {execFile} from 'child_process';
import type * as vscode from 'vscode';
import type {GitChange} from './gitChanges';
import {BranchComparisonSnapshot, GitBranchComparisonError, readGitComparisonSources} from './gitBranchComparison';
import {OperationCanceledException} from '../operationCanceledException';
import { isWithinRepositoryPath as inside } from '../../helpers/repositoryPaths';

const canonical = (file: string) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const cancelled = (token?: vscode.CancellationToken) => {
  if (token?.isCancellationRequested) throw new OperationCanceledException('Git HEAD source review cancelled');
};

async function repositoryRoot(root: string, token?: vscode.CancellationToken): Promise<string> {
  cancelled(token);
  let finish: (result: {error?: Error; stdout: string}) => void;
  const completed = new Promise<{error?: Error; stdout: string}>(resolve => {finish = resolve;});
  const child = execFile('git', ['-C', root, 'rev-parse', '--show-toplevel'], {
    windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024, encoding: 'utf8',
    env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}
  }, (error, stdout) => finish({error, stdout}));
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const stop = () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill();
  };
  const subscription = token?.onCancellationRequested(stop);
  try {
    if (token?.isCancellationRequested) stop();
    const result = await completed; await closed; cancelled(token);
    if (result.error) throw result.error;
    if (!result.stdout.trim()) throw new GitBranchComparisonError('Git repository root is missing.');
    const gitRoot = path.resolve(result.stdout.trim());
    if (!inside(gitRoot, root)) throw new GitBranchComparisonError('Content root lies outside the Git repository.');
    return gitRoot;
  } finally {
    subscription?.dispose(); if (token?.isCancellationRequested) stop(); await closed;
  }
}

/**
 * Bulk semantic-review baseline for uncommitted content. The immutable HEAD
 * object is supplied by the inventory owner; no ref resolution, checkout or
 * source snapshot is created. The established bulk reader preserves exact
 * UTF-8 (including a literal U+FFFD), blob type and bounded-memory guards.
 * Ordinary failures remain per-file errors so semantic review stays
 * conservative. Cancellation, unlike a source problem, aborts publication.
 */
export async function readGitHeadReviewSources(root: string, headRevision: string | undefined,
  files: readonly string[], changes: readonly GitChange[], token?: vscode.CancellationToken): Promise<Map<string, string | undefined | Error>> {
  cancelled(token);
  const contentRoot = path.resolve(root), requested = new Map<string, string>();
  const result = new Map<string, string | undefined | Error>();
  for (const file of files) {
    const absolute = path.resolve(file), key = canonical(absolute);
    if (!inside(contentRoot, absolute) || absolute.includes('\0'))
      result.set(key, new GitBranchComparisonError('Source lies outside the content review root.'));
    else requested.set(key, absolute);
  }
  if (!requested.size) return result;
  if (headRevision === undefined) {
    for (const key of requested.keys()) result.set(key, undefined);
    return result;
  }
  try {
    if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/.test(headRevision))
      throw new GitBranchComparisonError('Invalid pinned HEAD object identity.');
    const gitRoot = await repositoryRoot(contentRoot, token);
    const snapshot: BranchComparisonSnapshot = {
      gitRoot, contentRoot, sourceRef: headRevision, targetRef: headRevision,
      sourceCommit: headRevision, targetCommit: headRevision, mergeBase: headRevision,
      changes: [...changes], headFiles: new Set(), fingerprint: 'head-review:' + headRevision
    };
    const values = await readGitComparisonSources(contentRoot, snapshot, [...requested.values()], 'base', token);
    cancelled(token);
    for (const [key, value] of values) result.set(key, value);
  } catch (error) {
    if (error instanceof OperationCanceledException) throw error;
    cancelled(token);
    const problem = error instanceof Error ? error : new GitBranchComparisonError(String(error));
    for (const key of requested.keys()) result.set(key, problem);
  }
  return result;
}
