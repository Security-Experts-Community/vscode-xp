import { AsyncLocalStorage } from 'async_hooks';
import { performance } from 'perf_hooks';
import { Log } from '../extension';

export interface PerformanceMeasurement {
  trace: number;
  phase: string;
  durationMs: number;
  success: boolean;
  details?: Record<string, string | number | boolean>;
}

/** Monotonic, phase-level timings. Logging must never change a workflow result. */
export class PerformanceTrace {
  private static nextId = 0;
  private static readonly current = new AsyncLocalStorage<number>();

  public static async measure<T>(
    phase: string,
    operation: () => T | Promise<T>,
    details?: PerformanceMeasurement['details']
  ): Promise<T> {
    const trace = this.current.getStore() ?? ++this.nextId;
    const started = performance.now();
    let success = false;
    try {
      const result = await this.current.run(trace, operation);
      success = true;
      return result;
    } finally {
      const measurement: PerformanceMeasurement = {
        trace, phase, durationMs: Math.round((performance.now() - started) * 1000) / 1000,
        success, ...(details ? { details } : {})
      };
      try { Log?.debug(`[XP PERF] ${JSON.stringify(measurement)}`); } catch { /* Diagnostic only. */ }
    }
  }
}
