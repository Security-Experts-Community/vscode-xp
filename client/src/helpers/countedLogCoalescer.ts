/** Batch informational messages only; callers must perform semantic work immediately. */
export class CountedLogCoalescer {
  private count = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private readonly emit: (count: number) => void, private readonly intervalMs = 150) {}

  add(): void {
    if (this.disposed) return;
    this.count++;
    // Anchor the window to its first event so continuous storms still flush.
    if (this.timer === undefined) this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed) return;
      const count = this.count;
      this.count = 0;
      this.emit(count);
    }, this.intervalMs);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.count = 0;
  }
}
