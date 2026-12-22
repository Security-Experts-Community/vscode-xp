import * as vscode from 'vscode';

import { Guid } from 'guid-typescript';

import { AgentError, isCancellationError, OUTPUT_LIMITS, XpErrorCode } from './contracts';

/** Job lifecycle states, independent of test verdicts. */
export type AgentJobState =
  | 'queued'
  | 'preparing'
  | 'running'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'stale';

export interface AgentJobProgress {
  phase?: string;
  completed?: number;
  total?: number;
  unit?: string;
  message?: string;
}

/** The observable snapshot of a job, safe to hand to an MCP client. */
export interface AgentJobSnapshot {
  jobId: string;
  kind: string;
  state: AgentJobState;
  description?: string;
  progress?: AgentJobProgress;
  counts?: Record<string, number>;
  timingsMs?: Record<string, number>;
  createdAt: string;
  updatedAt: string;
  error?: { code: XpErrorCode; message: string };
  /** Present when the job finished with a structured result payload. */
  resultAvailable?: boolean;
}

/** Handle the executor uses to report progress and observe cancellation. */
export interface AgentJobHandle {
  readonly jobId: string;
  readonly token: vscode.CancellationToken;
  update(patch: { state?: 'preparing' | 'running'; progress?: AgentJobProgress; counts?: Record<string, number>; description?: string }): void;
  addTiming(phase: string, milliseconds: number): void;
  isCancellationRequested(): boolean;
}

/**
 * Background job registry shared by UI and MCP runs.
 *
 * Jobs own a cancellation token, report phase/counts/timings and keep their
 * latest structured result. The registry is process-local: after a window
 * reload job ids are meaningless, which is why every id is opaque.
 */
export class AgentJobRegistry implements vscode.Disposable {
  private readonly jobs = new Map<string, AgentJob>();
  private readonly active = new Set<AgentJob>();
  private disposed = false;

  /**
   * Starts a background job and returns immediately with its handle.
   * The returned job is 'queued' until the executor begins running.
   */
  public start<T>(
    kind: string,
    description: string,
    executor: (job: AgentJobHandle) => Promise<T>
  ): AgentJob {
    if (this.disposed) {
      throw new AgentError('CAPABILITY_NOT_READY', 'The agent API is shutting down.');
    }
    const job = new AgentJob(kind, description);
    this.jobs.set(job.jobId, job);
    this.active.add(job);
    void this.runToCompletion(job, executor);
    this.trimHistory();
    return job;
  }

  public get(jobId: string): AgentJob | undefined {
    return this.jobs.get(jobId);
  }

  public list(): AgentJobSnapshot[] {
    return [...this.jobs.values()].map((job) => job.snapshot());
  }

  /** Cancels an active job; the final state is set by the executor's drain. */
  public cancel(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job || !job.isActive()) {
      return false;
    }
    job.requestCancel();
    return true;
  }

  /** Marks every active job stale (KBT/output/product changed). */
  public markAllStale(reason: string): void {
    for (const job of this.active) {
      job.markStale(reason);
      job.tokenSource.cancel();
    }
  }

  /** Stops accepting new jobs, cancels active ones and waits for their drain. */
  public async drain(timeoutMs: number): Promise<void> {
    this.disposed = true;
    for (const job of this.active) {
      job.requestCancel();
    }
    const deadline = Date.now() + timeoutMs;
    while (this.active.size > 0 && Date.now() < deadline) {
      await Promise.race([Promise.all([...this.active].map((job) => job.settled)), sleep(100)]);
    }
  }

  public dispose(): void {
    this.disposed = true;
    for (const job of this.active) {
      job.requestCancel();
    }
    void this.drain(0);
  }

  private async runToCompletion<T>(job: AgentJob, executor: (job: AgentJobHandle) => Promise<T>): Promise<void> {
    try {
      job.begin();
      const result = await executor(job.handle());
      job.complete(result);
    } catch (error) {
      if (job.staleReason) {
        // Reconfiguration outranks the failure text: the operation ran on a world that is gone.
        job.markStale(job.staleReason);
      } else if (job.cancelRequested || isCancellationError(error)) {
        job.cancelled(error);
      } else {
        job.failed(error);
      }
    } finally {
      this.active.delete(job);
      job.finish();
      this.trimHistory();
    }
  }

  /** Keeps a bounded history of finished jobs; active jobs are never trimmed. */
  private trimHistory(): void {
    if (this.jobs.size <= OUTPUT_LIMITS.jobHistory) {
      return;
    }
    const finished = [...this.jobs.values()].filter((job) => !this.active.has(job));
    const excess = this.jobs.size - OUTPUT_LIMITS.jobHistory;
    for (const job of finished.slice(0, Math.max(0, excess))) {
      this.jobs.delete(job.jobId);
    }
  }
}

export class AgentJob {
  public readonly jobId: string = `job-${Guid.create().toString()}`;
  public readonly tokenSource = new vscode.CancellationTokenSource();
  public readonly createdAt = new Date().toISOString();

  private state: AgentJobState = 'queued';
  private description: string;
  private progress: AgentJobProgress | undefined;
  private counts: Record<string, number> | undefined;
  private timingsMs: Record<string, number> | undefined;
  private error: { code: XpErrorCode; message: string } | undefined;
  private result: unknown | undefined;
  private updatedAt = this.createdAt;
  public staleReason: string | undefined;
  public cancelRequested = false;
  private readonly settledPromise: Promise<void>;
  private settle!: () => void;

  constructor(public readonly kind: string, description: string) {
    this.description = description;
    this.settledPromise = new Promise<void>((resolve) => {
      this.settle = resolve;
    });
  }

  public get settled(): Promise<void> {
    return this.settledPromise;
  }

  public isActive(): boolean {
    return this.state === 'queued' || this.state === 'preparing' || this.state === 'running' || this.state === 'cancelling';
  }

  public snapshot(): AgentJobSnapshot {
    return {
      jobId: this.jobId,
      kind: this.kind,
      state: this.state,
      ...(this.description ? { description: this.description } : {}),
      ...(this.progress ? { progress: { ...this.progress } } : {}),
      ...(this.counts ? { counts: { ...this.counts } } : {}),
      ...(this.timingsMs ? { timingsMs: { ...this.timingsMs } } : {}),
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      ...(this.error ? { error: { ...this.error } } : {}),
      ...(this.state === 'completed' ? { resultAvailable: true } : {})
    };
  }

  /** The structured result; only meaningful after 'completed'. */
  public resultSnapshot(): unknown {
    return this.result;
  }

  public handle(): AgentJobHandle {
    return {
      jobId: this.jobId,
      token: this.tokenSource.token,
      update: (patch) => this.update(patch),
      addTiming: (phase, milliseconds) => this.addTiming(phase, milliseconds),
      isCancellationRequested: () => this.tokenSource.token.isCancellationRequested
    };
  }

  public begin(): void {
    if (this.state === 'queued') {
      this.state = 'running';
      this.touch();
    }
  }

  public requestCancel(): void {
    if (!this.isActive()) {
      return;
    }
    this.cancelRequested = true;
    this.state = 'cancelling';
    this.tokenSource.cancel();
    this.touch();
  }

  public markStale(reason: string): void {
    this.staleReason = reason;
    if (this.isActive()) {
      this.state = 'stale';
      this.tokenSource.cancel();
      this.touch();
    }
  }

  public complete(result: unknown): void {
    // An executor may return normally after observing cancellation. Never turn
    // a stale/cancelled operation into a fresh successful result at that boundary.
    if (this.staleReason) { this.state = 'stale'; this.touch(); return; }
    if (this.cancelRequested) { this.state = 'cancelled'; this.touch(); return; }
    this.state = 'completed';
    this.result = result;
    this.touch();
    this.settle();
  }

  /** Always settle after the executor has drained, including the stale-error path. */
  public finish(): void { this.settle(); this.tokenSource.dispose(); }

  public failed(error: unknown): void {
    this.state = 'failed';
    this.error = toErrorSnapshot(error);
    this.touch();
    this.settle();
  }

  public cancelled(error: unknown): void {
    this.state = 'cancelled';
    this.error = { ...toErrorSnapshot(error), code: 'CANCELLED' };
    this.touch();
    this.settle();
  }

  private update(patch: { state?: 'preparing' | 'running'; progress?: AgentJobProgress; counts?: Record<string, number>; description?: string }): void {
    if (this.state === 'queued' || this.state === 'preparing' || this.state === 'running') {
      if (patch.state) {
        this.state = patch.state;
      }
      if (patch.progress) {
        this.progress = { ...this.progress, ...patch.progress };
      }
      if (patch.counts) {
        this.counts = { ...this.counts, ...patch.counts };
      }
      if (patch.description !== undefined) {
        this.description = patch.description;
      }
      this.touch();
    }
  }

  private addTiming(phase: string, milliseconds: number): void {
    this.timingsMs = { ...(this.timingsMs ?? {}), [phase]: Math.round(milliseconds) };
  }

  private touch(): void {
    this.updatedAt = new Date().toISOString();
  }
}

function toErrorSnapshot(error: unknown): { code: XpErrorCode; message: string } {
  if (error instanceof AgentError) {
    return { code: error.code, message: error.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (isCancellationError(error)) {
    return { code: 'CANCELLED', message };
  }
  return { code: 'INTERNAL_ERROR', message };
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
