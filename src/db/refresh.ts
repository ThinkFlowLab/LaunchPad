/** One in-flight read and at most one queued read. Never serve a snapshot after losing an invalidation. */
export class RefreshQueue {
  private running?: Promise<void>;
  private queued?: Promise<void>;
  private retry?: NodeJS.Timeout;
  private delay = 100;
  private stopped = false;
  private stale = false;
  constructor(private readonly name: string, private readonly read: (recovering: boolean) => Promise<void>) {}

  start(): void { this.stopped = false; }
  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    this.retry = undefined;
  }
  check(): void {
    if (this.stale) throw new Error(`the ${this.name} view is stale after a failed refresh`);
  }
  refresh(): Promise<void> {
    if (this.queued) return this.queued;
    if (!this.running) return this.run();
    const next = () => { this.queued = undefined; return this.run(); };
    return this.queued = this.running.then(next, next);
  }
  private run(): Promise<void> {
    return this.running = this.read(this.stale).then(() => {
      this.stale = false;
      clearTimeout(this.retry);
      this.retry = undefined;
      this.delay = 100;
    }, error => {
      this.stale = true;
      if (!this.stopped && !this.retry) {
        this.retry = setTimeout(() => {
          this.retry = undefined;
          void this.refresh().catch(failure => console.error(`[${this.name}] refresh retry failed:`, failure));
        }, this.delay);
        this.retry.unref();
        this.delay = Math.min(30_000, 2 * this.delay);
      }
      throw error;
    }).finally(() => { this.running = undefined; });
  }
}
