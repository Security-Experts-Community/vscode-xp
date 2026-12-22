import * as path from 'path';
import * as vscode from 'vscode';
import {
  buildContentRelationsIndex, ContentRelationsBuildOptions, ContentRelationsIndex,
  isContentRelationsInventoryPath, isContentRelationsSourcePath
} from '../models/contentRelations';
import { AgentError } from './contracts';

export interface AgentRelationsSnapshot {
  index: ContentRelationsIndex;
  assertCurrent(): void;
}

interface IndexJob {
  token: vscode.CancellationTokenSource;
  promise: Promise<ContentRelationsIndex>;
  readers: number;
  settled: boolean;
}

/** Only saved-source reads can share an index. Dirty overlays remain request-local. */
export class AgentRelationsIndex implements vscode.Disposable {
  private root?: string;
  private watcher?: vscode.FileSystemWatcher;
  private subscriptions: vscode.Disposable[] = [];
  private epoch = 0;
  private disposed = false;
  private saved?: { revision: number; epoch: number; job: IndexJob };
  private readonly dirty = new Set<vscode.CancellationTokenSource>();

  constructor(
    private readonly contentRevision: () => number,
    private readonly build = buildContentRelationsIndex,
    private readonly watch = (root: string) => vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '**/*'))
  ) {}

  public async read(root: string, token?: vscode.CancellationToken,
    readOverrides?: () => ReadonlyMap<string, string>): Promise<AgentRelationsSnapshot> {
    root = path.resolve(root);
    if (this.disposed) throw new AgentError('CAPABILITY_NOT_READY', 'Relations index is closed.');
    if (token?.isCancellationRequested) throw this.cancelled();
    this.watchRoot(root);
    const epoch = this.epoch, revision = this.contentRevision();
    const overrides = new Map(readOverrides?.());
    const current = () => this.epoch === epoch && this.contentRevision() === revision && !this.disposed;
    const assertCurrent = () => {
      this.requireCurrent(current, token);
      if (!readOverrides) return;
      const latest = readOverrides();
      if (latest.size !== overrides.size || [...overrides].some(([file, source]) => latest.get(file) !== source)) {
        throw this.changed();
      }
    };
    if (overrides.size) {
      const cancellation = new vscode.CancellationTokenSource();
      const listener = token?.onCancellationRequested(() => cancellation.cancel());
      this.dirty.add(cancellation);
      if (token?.isCancellationRequested) cancellation.cancel();
      try {
        const options: ContentRelationsBuildOptions = { sourceOverrides: overrides };
        const index = await this.build(root, cancellation.token, options);
        assertCurrent();
        return { index, assertCurrent };
      } catch (error) {
        assertCurrent();
        throw error;
      } finally {
        this.dirty.delete(cancellation);
        listener?.dispose();
        cancellation.dispose();
      }
    }
    if (!this.saved || this.saved.revision !== revision || this.saved.epoch !== epoch ||
        this.saved.job.token.token.isCancellationRequested) {
      this.saved?.job.token.cancel();
      const cancellation = new vscode.CancellationTokenSource();
      const job: IndexJob = { token: cancellation, readers: 0, settled: false,
        promise: Promise.resolve().then(() => this.build(root, {
          get isCancellationRequested() {
            if (!current()) cancellation.cancel();
            return cancellation.token.isCancellationRequested;
          },
          onCancellationRequested: cancellation.token.onCancellationRequested
        })).then(result => {
          this.requireCurrent(current, cancellation.token);
          if (!result.completed && this.saved?.job === job) this.saved = undefined;
          return result;
        }).catch(error => {
          if (this.saved?.job === job) this.saved = undefined;
          throw error;
        }).finally(() => { job.settled = true; cancellation.dispose(); }) };
      this.saved = { revision, epoch, job };
    }
    try {
      const index = await this.join(this.saved.job, token);
      assertCurrent();
      return { index, assertCurrent };
    } catch (error) {
      assertCurrent();
      throw error;
    }
  }

  private join(job: IndexJob, token?: vscode.CancellationToken): Promise<ContentRelationsIndex> {
    job.readers++;
    return new Promise((resolve, reject) => {
      let cancelled: vscode.Disposable | undefined;
      let done = false;
      const finish = (complete: () => void) => {
        if (done) return;
        done = true;
        cancelled?.dispose();
        if (--job.readers === 0 && !job.settled) job.token.cancel();
        complete();
      };
      cancelled = token?.onCancellationRequested(() => finish(() => reject(this.cancelled())));
      job.promise.then(result => finish(() => resolve(result)), error => finish(() => reject(error)));
      if (token?.isCancellationRequested) finish(() => reject(this.cancelled()));
    });
  }

  private watchRoot(root: string): void {
    if (this.root === root) return;
    this.clear();
    const watcher = this.watch(root);
    this.root = root;
    this.watcher = watcher;
    const contentChanged = (uri: vscode.Uri) => {
      if (this.watcher === watcher && uri.scheme === 'file' && isContentRelationsInventoryPath(root, uri.fsPath)) {
        this.invalidate();
      }
    };
    this.subscriptions = [watcher.onDidCreate(contentChanged), watcher.onDidDelete(contentChanged),
      watcher.onDidChange(uri => {
        if (isContentRelationsSourcePath(root, uri.fsPath)) contentChanged(uri);
      })];
  }

  private invalidate(): void {
    this.epoch++;
    for (const cancellation of this.dirty) cancellation.cancel();
    this.saved?.job.token.cancel();
    this.saved = undefined;
  }

  private requireCurrent(current: () => boolean, token?: vscode.CancellationToken): void {
    if (!current()) throw this.changed();
    if (token?.isCancellationRequested) throw this.cancelled();
  }

  private changed(): AgentError {
    return new AgentError('WORKSPACE_CHANGED', 'Sources changed while finding relations. Retry the request.');
  }

  private cancelled(): AgentError {
    return new AgentError('CANCELLED', 'The relations request was cancelled.');
  }

  public clear(): void {
    this.invalidate();
    this.root = undefined;
    this.subscriptions.forEach(subscription => subscription.dispose());
    this.subscriptions = [];
    this.watcher?.dispose();
    this.watcher = undefined;
  }

  public dispose(): void {
    this.disposed = true;
    this.clear();
  }
}
