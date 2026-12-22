import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Stats } from 'fs';
import { Worker } from 'worker_threads';

export interface BuildSourceInventory {
  normalizations: string[];
  aggregations: string[];
  enrichments: string[];
  correlations: Map<string, string[]>;
  tables: string[];
  macros: string[];
  tableDependencies: string[];
  tableLinks: string[];
}

interface Directory {
  directory: string;
  physical: string;
  parent?: Directory;
  tableDependencies?: boolean;
}

export type BuildSourceStat = Pick<Stats, 'size' | 'mtimeMs' | 'ctimeMs' | 'dev' | 'ino'>;
type FormatStat = (stat: BuildSourceStat) => string;
type SourceRow = [file: string, size: number, mtimeMs: number, ctimeMs: number, dev: number, ino: number, digest: string];
const sourceGroups = ['normalizations', 'aggregations', 'enrichments', 'tables', 'macros', 'tableDependencies'] as const;
type WorkerSnapshot = Record<typeof sourceGroups[number], SourceRow[]> & {
  correlations: Map<string, SourceRow[]>;
  tableLinks: string[];
};

interface WorkerResult {
  snapshot: WorkerSnapshot;
  pending?: Directory[];
}

interface Job {
  context?: vscode.ExtensionContext;
  execute(): Promise<void>;
  cancel(): void;
}

const MAX_WORKERS = 6;
const MAX_PENDING = 64;
const WORKER_IDLE_MS = 8000;
const registrations = new WeakSet<vscode.ExtensionContext>();
const disposedContexts = new WeakSet<vscode.ExtensionContext>();
const pending: Job[] = [];
let active: Job | undefined;
let resident: InventoryThread | undefined;

export function buildSourceStatSignature(stat: BuildSourceStat): string {
  return `${stat.size}|${stat.mtimeMs}|${stat.ctimeMs}|${stat.dev}|${stat.ino}`;
}

function progressQueue(): void {
  if (active || !pending.length) return;
  active = pending.shift();
  void active.execute().finally(() => { active = undefined; progressQueue(); });
}

function runWorker(workerFile: string, workerData: unknown): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    const thread = new Worker(workerFile, { workerData, execArgv: [] });
    let result: WorkerResult | undefined;
    let failure: Error | undefined;
    thread.once('message', value => { result = value; });
    thread.once('error', error => { failure = error; });
    // A reply is only accepted after exit. Failed or cancelled scans cannot
    // leave a worker using the filesystem after its caller has resumed.
    thread.once('exit', status => {
      if (!status && result && !failure) resolve(result);
      else reject(failure ?? new Error(`Build source inventory worker exited without a result (${status}).`));
    });
  });
}

class InventoryThread {
  private readonly worker: Worker;
  private readonly drained: Promise<void>;
  private idle?: NodeJS.Timeout;
  private current?: { resolve(value: WorkerResult): void; reject(error: Error): void };
  private failure?: Error;
  public closing = false;

  constructor(readonly file: string, readonly context: vscode.ExtensionContext) {
    this.worker = new Worker(file, { workerData: { resident: true }, execArgv: [] });
    this.drained = new Promise(resolve => this.worker.once('exit', status => {
      this.closing = true;
      clearTimeout(this.idle);
      this.current?.reject(this.failure ?? new Error(`Build source inventory worker exited without a result (${status}).`));
      this.current = undefined;
      resolve();
    }));
    this.worker.once('error', error => { this.failure = error; });
    this.worker.on('message', ({ result, error }: { result?: WorkerResult; error?: Error }) => {
      const current = this.current;
      this.current = undefined;
      // The worker has returned from inventory() and closed every descriptor.
      // Only its thread is reused. The next request receives a new snapshot.
      this.waitForUse();
      if (error || !result) current?.reject(error ?? new Error('Empty build source inventory reply.'));
      else current?.resolve(result);
    });
    this.waitForUse();
  }

  run(data: unknown): Promise<WorkerResult> {
    if (this.closing || this.current) return Promise.reject(new Error('Build source inventory worker is unavailable.'));
    clearTimeout(this.idle);
    this.worker.ref();
    return new Promise((resolve, reject) => {
      this.current = { resolve, reject };
      try { this.worker.postMessage(data); }
      catch (error) {
        this.current = undefined;
        void this.close();
        reject(error);
      }
    });
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.closing = true;
      clearTimeout(this.idle);
      // Termination waits for the worker's exit; do not resolve a pending run early.
      this.worker.ref();
      void this.worker.terminate().catch(error => { this.failure ??= error; });
    }
    return this.drained;
  }

  private waitForUse(): void {
    this.worker.unref();
    if (!this.closing) this.idle = setTimeout(() => { void this.close(); }, WORKER_IDLE_MS).unref();
  }
}

async function plannerFor(file: string, context: vscode.ExtensionContext | undefined): Promise<InventoryThread | undefined> {
  if (resident && (resident.closing || resident.file !== file || resident.context !== context)) {
    await resident.close();
    resident = undefined;
  }
  if (!context?.subscriptions || disposedContexts.has(context)) return undefined;
  return resident ??= new InventoryThread(file, context);
}

async function observe(workerFile: string, context: vscode.ExtensionContext | undefined, root: string,
  includeRules: boolean, correlationRoots: readonly string[] | undefined,
  cancelled: Int32Array, formatStat: FormatStat): Promise<BuildSourceInventory> {
  const check = () => { if (Atomics.load(cancelled, 0)) throw new vscode.CancellationError(); };
  const cpus = os.availableParallelism?.() ?? os.cpus().length;
  const parallelism = Math.max(1, Math.min(MAX_WORKERS, cpus));
  const common = { abort: cancelled.buffer, includeRules, correlationRoots };
  check();
  const planner = await plannerFor(workerFile, context);
  check();
  const plan = { ...common, root, parallelism };
  const { snapshot, pending: directories = [] } = await (planner ? planner.run(plan) : runWorker(workerFile, plan));
  check();
  // Keep siblings adjacent before round-robin assignment, independent of the
  // file system's enumeration order or the depth at which the planner stopped.
  const ordered = directories.map(directory => ({ directory,
    key: process.platform === 'win32' ? directory.directory.toLowerCase() : directory.directory }));
  ordered.sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
  const buckets = Array.from({ length: Math.min(directories.length, parallelism) }, () => [] as Directory[]);
  for (const [index, { directory }] of ordered.entries()) buckets[index % buckets.length].push(directory);
  let firstFailure: unknown;
  const completed = await Promise.allSettled(buckets.map((bucket, index) => {
    const data = { ...common, directories: bucket };
    return planner && index === 0 ? planner.run(data) : runWorker(workerFile, data);
  }).map(work => work.catch(error => {
    firstFailure ??= error;
    Atomics.store(cancelled, 0, 1);
    throw error;
  })));
  if (firstFailure) throw firstFailure;
  check();
  for (const worker of completed) {
    if (worker.status === 'rejected') throw worker.reason;
    for (const [name, files] of worker.value.snapshot.correlations) {
      if (snapshot.correlations.has(name)) throw new Error('Ambiguous correlation directory identity: ' + name);
      snapshot.correlations.set(name, files);
    }
    for (const name of sourceGroups) {
      for (const line of worker.value.snapshot[name]) snapshot[name].push(line);
    }
    for (const link of worker.value.snapshot.tableLinks) snapshot.tableLinks.push(link);
  }
  const lines = (rows: SourceRow[]) => rows.map(([file, size, mtimeMs, ctimeMs, dev, ino, digest]) =>
    `${file}|${formatStat({ size, mtimeMs, ctimeMs, dev, ino })}|${digest}`).sort();
  return {
    normalizations: lines(snapshot.normalizations), aggregations: lines(snapshot.aggregations), enrichments: lines(snapshot.enrichments),
    correlations: new Map([...snapshot.correlations].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([directory, rows]) => [directory, lines(rows)])),
    tables: lines(snapshot.tables), macros: lines(snapshot.macros), tableDependencies: lines(snapshot.tableDependencies),
    tableLinks: snapshot.tableLinks.sort()
  };
}

export async function collectBuildSourceInventory(context: vscode.ExtensionContext | undefined, root: string, includeRules: boolean,
  correlationRoots?: readonly string[], token?: vscode.CancellationToken, formatStat: FormatStat = buildSourceStatSignature): Promise<BuildSourceInventory> {
  if (token?.isCancellationRequested || context && disposedContexts.has(context)) throw new vscode.CancellationError();
  if (pending.length >= MAX_PENDING) throw new Error('Too many pending XP source scans. Try again after the current scans finish.');
  if (context?.subscriptions && !registrations.has(context)) {
    registrations.add(context);
    context.subscriptions.push({ dispose: () => {
      disposedContexts.add(context);
      if (active?.context === context) active.cancel();
      for (const job of pending.slice()) if (job.context === context) job.cancel();
      if (resident?.context === context) void resident.close();
    } });
  }
  // The host bundle lives in client/out, and tsc tests preserve the helpers subfolder.
  const extensionPath = context?.extensionPath ?? path.resolve(__dirname, path.basename(__dirname) === 'helpers' ? '../../..' : '../..');
  const workerFile = path.join(extensionPath, 'tools', 'xp-build-source-inventory.cjs');
  const cancelled = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  let subscription: vscode.Disposable | undefined;
  return new Promise((resolve, reject) => {
    const job: Job = {
      context,
      execute: async () => {
        try {
          const result = await observe(workerFile, context, root, includeRules, correlationRoots, cancelled, formatStat);
          if (Atomics.load(cancelled, 0)) throw new vscode.CancellationError();
          resolve(result);
        } catch (error) {
          // A worker I/O failure may also signal its siblings to stop. Keep
          // that original error unless this job itself was explicitly cancelled.
          reject(explicitCancellation ? new vscode.CancellationError() : error);
        } finally {
          subscription?.dispose();
        }
      },
      cancel: () => {
        explicitCancellation = true;
        Atomics.store(cancelled, 0, 1);
        const index = pending.indexOf(job);
        if (index >= 0) {
          pending.splice(index, 1);
          subscription?.dispose();
          reject(new vscode.CancellationError());
        }
      }
    };
    let explicitCancellation = false;
    subscription = token?.onCancellationRequested?.(job.cancel);
    pending.push(job);
    if (explicitCancellation || token?.isCancellationRequested) job.cancel();
    progressQueue();
  });
}
