import { AsyncLocalStorage } from 'async_hooks';

/** Serializes workflows that share mutable graphs/DB/output; nested SDK calls are reentrant. */
export class RuntimeQueue {
  private static readonly tails = new Map<string, Promise<void>>();
  private static readonly active = new AsyncLocalStorage<Map<string, { held: boolean }>>();

  /** True when another operation holds (or waits for) this key outside the caller's own chain. */
  public static isBusy(key: string): boolean {
    return this.tails.has(key) && !this.active.getStore()?.get(key)?.held;
  }

  public static async run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const inherited = this.active.getStore();
    if (inherited?.get(key)?.held) return operation();
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.tails.set(key, current);
    await previous;
    // Timers and promises created in this context can outlive its ownership.
    // Share the lease object with nested scopes, including scopes for other keys.
    const lease = { held: true };
    try {
      return await this.active.run(new Map(inherited).set(key, lease), operation);
    } finally {
      lease.held = false;
      release();
      if (this.tails.get(key) === current) this.tails.delete(key);
    }
  }
}
