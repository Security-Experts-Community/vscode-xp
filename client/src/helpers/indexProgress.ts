// A single traversal supports existing synchronous callers and responsive UI requests.
export function finishIndex<T>(steps: Generator<void, T>): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

export async function buildInTurns<T>(
  steps: Generator<void, T>,
  token?: { readonly isCancellationRequested: boolean }
): Promise<T | undefined> {
  let until = performance.now() + 20;
  while (!token?.isCancellationRequested) {
    const next = steps.next();
    if (next.done) return next.value;
    if (performance.now() >= until) {
      await new Promise<void>(resolve => setImmediate(resolve));
      until = performance.now() + 20;
    }
  }
  // Index steps hold only in-memory data. Never expose a partial index.
  return undefined;
}
