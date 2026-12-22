/** Serialize reveals and coalesce stale resolutions: an older tab must never win last. */
export class ContentTreeSelection<T> {
  private revision = 0;
  private handled = 0;
  private file?: string;
  private visible = true;
  private disposed = false;
  private running?: Promise<void>;

  constructor(private resolve: (file: string) => Promise<T | undefined>,
    private reveal: (item: T, select: boolean) => PromiseLike<unknown>, private error: (error: unknown) => void,
    private fallback?: () => Promise<T | undefined>, private recover?: () => PromiseLike<unknown> | void,
    private isSelected?: (item:T) => boolean | PromiseLike<boolean>) {}

  request(file?: string): Promise<void> {
    this.file = file;
    this.revision++;
    if (!this.running && !this.disposed) {
      this.running = Promise.resolve().then(() => this.drain()).finally(() => {
        this.running = undefined;
        if (!this.disposed && this.handled !== this.revision) void this.request(this.file);
      });
    }
    return this.running ?? Promise.resolve();
  }

  refresh(): Promise<void> { return this.request(this.file); }
  setVisible(visible: boolean): Promise<void> { this.visible = visible; return this.refresh(); }
  dispose(): void { this.disposed = true; this.revision++; }

  private async drain(): Promise<void> {
    while (!this.disposed && this.handled !== this.revision) {
      const revision = this.revision, file = this.file;
      this.handled = revision;
      if (!this.visible || (!file && !this.fallback)) continue;
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          if (this.disposed || !this.visible || revision !== this.revision) break;
          let item = file ? await this.resolve(file) : undefined;
          const select = !!item;
          if (!item && this.fallback) item = await this.fallback();
          if (this.disposed || !this.visible || revision !== this.revision) break;
          try {
            if (item) {
              await this.reveal(item, select);
              if (this.disposed || !this.visible || revision !== this.revision) break;
              // Native reveal may resolve successfully when a discarded/hidden
              // subtree no longer contains the handle. Treat that no-op like a
              // stale-handle failure, not a completed navigation.
              if (select && this.isSelected && !await this.isSelected(item))
                throw new Error('Cannot resolve tree item: reveal did not apply the requested selection');
            }
            break;
          } catch (error) {
            if (this.disposed || !this.visible || revision !== this.revision) break;
            // VS Code can retain a handle in the extension host after the native
            // tree has dropped it. Re-resolving alone reuses that broken handle;
            // a root refresh clears both sides before the one bounded retry.
            if (attempt || !/Cannot resolve tree item|Data tree node not found/i.test(String(error instanceof Error ? error.message : error))) throw error;
            await this.recover?.();
          }
        }
      } catch (error) { if (!this.disposed && revision === this.revision) this.error(error); }
    }
  }
}
