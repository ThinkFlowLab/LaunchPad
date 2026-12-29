export interface SingleFlightOptions {
  /** Returns true when no new execution (including a coalesced follow-up) should start. */
  isStopped?: () => boolean;
  /** Optional error sink; when provided, errors from `work` are forwarded here instead of rejecting callers. */
  onError?: (error: unknown) => void;
}

/**
 * O(1) single-flight coalescing runner for periodic ticks and bursty async evaluations.
 *
 * - At most one execution of `work` runs at any time.
 * - Any number of concurrent `run()` calls arriving while an execution is in flight share a single
 *   `queued` Promise (zero extra Promise allocations per extra waiter, eliminating `while (await)` waiter herds).
 * - Once the in-flight execution settles (whether it resolved or rejected), at most one follow-up run starts
 *   to satisfy all coalesced waiters—unless the runner has been stopped, in which case waiters resolve immediately.
 */
export class SingleFlightRunner {
  private inFlight?: Promise<void>;
  private queued?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly work: () => Promise<void> | void,
    private readonly options: SingleFlightOptions = {},
  ) {}

  private isStopped(): boolean {
    return this.stopped || Boolean(this.options.isStopped?.());
  }

  /** Prevents any future execution or coalesced follow-up from starting. */
  stop(): void {
    this.stopped = true;
  }

  /** True while an execution or coalesced follow-up is active. */
  get active(): boolean {
    return this.inFlight !== undefined || this.queued !== undefined;
  }

  /** Runs `work` now if idle, or joins the single coalesced follow-up after the current execution settles. */
  run(): Promise<void> {
    if (this.isStopped()) return Promise.resolve();
    if (this.inFlight) {
      if (this.queued) return this.queued;
      const current = this.inFlight;
      const followUp: Promise<void> = current.then(
        (): Promise<void> => this.runQueued(followUp),
        (): Promise<void> => this.runQueued(followUp),
      );
      this.queued = followUp;
      return followUp;
    }
    return this.start();
  }

  /** Waits for any in-flight (and queued, if not stopped) execution to settle without triggering new work. */
  async drain(): Promise<void> {
    while (this.inFlight || this.queued) {
      const pending: Promise<void>[] = [];
      if (this.inFlight) pending.push(this.inFlight);
      if (this.queued) pending.push(this.queued);
      await Promise.allSettled(pending);
    }
  }

  private runQueued(token: Promise<void>): Promise<void> {
    if (this.queued === token) this.queued = undefined;
    if (this.isStopped()) return Promise.resolve();
    return this.run();
  }

  private start(): Promise<void> {
    if (this.isStopped()) return Promise.resolve();
    let resolveRun!: () => void;
    let rejectRun!: (reason: unknown) => void;
    const run = new Promise<void>((resolve, reject) => {
      resolveRun = resolve;
      rejectRun = reject;
    });
    this.inFlight = run;

    let base: Promise<void>;
    try {
      base = Promise.resolve(this.work());
    } catch (error) {
      base = Promise.reject(error);
    }

    base.then(
      () => {
        if (this.inFlight === run) this.inFlight = undefined;
        resolveRun();
      },
      error => {
        if (this.inFlight === run) this.inFlight = undefined;
        if (this.options.onError) {
          try { this.options.onError(error); } catch {}
          resolveRun();
        } else {
          rejectRun(error);
        }
      },
    );

    return run;
  }
}
