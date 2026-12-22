/** A bounded work queue; only workerCount operations are scheduled at once. */
export async function runWithConcurrency<T>(
  items: readonly T[],
  workerCount: number,
  action: (item: T) => Promise<unknown>
): Promise<void> {
  if (!Number.isInteger(workerCount) || workerCount < 1) {
    throw new Error('workerCount must be a positive integer');
  }
  let nextIndex = 0;
  let failed = false;
  let failure: unknown;
  await Promise.all(
    Array.from({ length: Math.min(workerCount, items.length) }, async () => {
      while (!failed && nextIndex < items.length) {
        const item = items[nextIndex++];
        try {
          await action(item);
        } catch (error) {
          if (!failed) failure = error;
          failed = true;
        }
      }
    })
  );
  if (failed) throw failure;
}

/** Process a LIFO queue whose active work can discover more items. Drain active work on failure. */
export async function drainWithConcurrency<T>(
  pending: T[], workerCount: number, action: (item: T) => Promise<void>
): Promise<void> {
  if (!Number.isInteger(workerCount) || workerCount < 1)
    throw new Error('workerCount must be a positive integer');
  await new Promise<void>((resolve, reject) => {
    let active = 0, failed = false, failure: unknown;
    const pump = () => {
      while (!failed && active < workerCount && pending.length) {
        const item = pending.pop();
        active++;
        void run(item);
      }
      if (!active) {
        if (failed) reject(failure);
        else resolve();
      }
    };
    const run = async (item: T) => {
      try { await action(item); }
      catch (error) { if (!failed) { failed = true; failure = error; } }
      finally { active--; pump(); }
    };
    pump();
  });
}
