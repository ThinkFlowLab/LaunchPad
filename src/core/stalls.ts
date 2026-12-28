import { hourFloor, percentile } from '../storage/sql-telemetry.js';

// The control plane runs on one thread: a synchronous piece of work (a heavy query, a huge JSON value) blocks every
// request, timer and task until it returns, and requests started before it can time out afterwards. This finds the
// work. A one-second timer notices that it ran late and logs how long the thread was blocked, with the HTTP requests that
// finished while it was blocked (a request whose handler blocks the thread finishes just before the timer runs, so it is
// usually the cause) and those still in flight; a request that took long is logged with its method and path. A block
// with neither came from background work (engine, timers). Paths only: query strings can carry values that must not be
// logged.
interface InFlight { method: string; path: string; started: number }
interface Finished extends InFlight { finished: number }

export interface StallEvent {
  lateMs: number;
  at: number;
  during: string;
  inFlight: string;
}

export interface StallHourSummary {
  hour: string;
  stall_count: number;
  blocked_ms: number;
  blocked_seconds: number;
  max_ms: number;
  p95_ms: number;
  slow_request_count: number;
}

export interface StallSummary {
  window_hours: number;
  stall_threshold_ms: number;
  slow_request_threshold_ms: number;
  totals: {
    stall_count: number;
    blocked_ms: number;
    blocked_seconds: number;
    max_ms: number;
    p95_ms: number;
    slow_request_count: number;
  };
  hours: StallHourSummary[];
}

interface StallBucket {
  hourMs: number;
  stallCount: number;
  blockedMs: number;
  maxMs: number;
  samples: number[];
  slowRequestCount: number;
}

const HOUR_MS = 3_600_000;
const MAX_SAMPLES = 512;

export class StallMonitor {
  private readonly active = new Map<number, InFlight>();
  private readonly recent: Finished[] = [];
  private readonly buckets = new Map<number, StallBucket>();
  private readonly listeners = new Set<(event: StallEvent) => void>();
  private sequence = 0;
  private timer?: ReturnType<typeof setInterval>;
  private lastTick = 0;
  private intervalMs = 1000;
  readonly windowHours: number;

  constructor(private readonly options: {
    stallMs?: number;
    slowMs?: number;
    windowHours?: number;
    log?: (line: string) => void;
    now?: () => number;
    onStall?: (event: StallEvent) => void;
  } = {}) {
    this.windowHours = Math.max(1, Math.min(168, options.windowHours ?? 24));
    if (options.onStall) this.listeners.add(options.onStall);
  }

  subscribeStall(listener: (event: StallEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private get now() { return this.options.now ?? Date.now; }
  private get stallMs() { return this.options.stallMs ?? 2000; }
  private get slowMs() { return this.options.slowMs ?? 5000; }
  private log(line: string) { (this.options.log ?? console.warn)(line); }

  start(intervalMs = 1000) {
    this.intervalMs = intervalMs;
    this.lastTick = this.now();
    this.timer = setInterval(() => this.check(), intervalMs);
    this.timer.unref?.();
  }

  /** Evaluates one timer tick; called by the periodic interval and directly by deterministic clock tests. */
  check(now = this.now()): void {
    if (!this.lastTick) { this.lastTick = now; return; }
    const late = now - this.lastTick - this.intervalMs;
    this.lastTick = now;
    if (late >= this.stallMs) {
      this.recordStall(late, now);
      const during = this.recent.filter(row => row.finished >= now - late - this.intervalMs);
      const duringText = during.length ? this.list(during, row => row.finished) : 'none';
      const inFlightText = this.describe(now);
      this.log(`[stall] event loop blocked ~${(late / 1000).toFixed(1)} s; requests finished while blocked: ${duringText}; requests in flight: ${inFlightText}`);
      if (this.listeners.size > 0) {
        const event: StallEvent = { lateMs: late, at: now, during: duringText, inFlight: inFlightText };
        for (const listener of [...this.listeners]) {
          try { listener(event); } catch {}
        }
      }
    }
  }

  stop() { if (this.timer) clearInterval(this.timer); }

  /** Tracks one HTTP request; the returned function marks it finished. */
  request(method: string, url: string | undefined): () => void {
    const id = ++this.sequence, started = this.now(), path = (url || '/').split('?')[0]!.slice(0, 200);
    this.active.set(id, { method, path, started });
    let finished = false;
    return () => {
      if (finished) return; finished = true; this.active.delete(id);
      const finishedAt = this.now(), ms = finishedAt - started;
      this.recent.push({ method, path, started, finished: finishedAt }); if (this.recent.length > 20) this.recent.shift();
      if (ms >= this.slowMs) {
        this.recordSlowRequest(finishedAt);
        this.log(`[slow] ${method} ${path} ${ms} ms`);
      }
    };
  }

  private bucketFor(at: number): StallBucket {
    const h = hourFloor(at);
    let bucket = this.buckets.get(h);
    if (!bucket) {
      bucket = { hourMs: h, stallCount: 0, blockedMs: 0, maxMs: 0, samples: [], slowRequestCount: 0 };
      this.buckets.set(h, bucket);
      this.prune(at);
    }
    return bucket;
  }

  private recordStall(lateMs: number, at: number): void {
    if (!Number.isFinite(lateMs) || lateMs < 0 || !Number.isFinite(at)) return;
    const bucket = this.bucketFor(at);
    bucket.stallCount++;
    bucket.blockedMs += lateMs;
    if (lateMs > bucket.maxMs) bucket.maxMs = lateMs;
    bucket.samples.push(lateMs);
    if (bucket.samples.length > MAX_SAMPLES) bucket.samples.shift();
  }

  private recordSlowRequest(at: number): void {
    if (!Number.isFinite(at)) return;
    this.bucketFor(at).slowRequestCount++;
  }

  private prune(nowMs: number): void {
    const cutoff = hourFloor(nowMs) - (this.windowHours - 1) * HOUR_MS;
    for (const h of this.buckets.keys()) {
      if (h < cutoff) this.buckets.delete(h);
    }
  }

  /** Rolling hourly summary of event-loop stalls and slow HTTP requests for the storage diagnostics view. */
  summary(nowMs = this.now()): StallSummary {
    this.prune(nowMs);
    const ordered = [...this.buckets.values()].sort((a, b) => b.hourMs - a.hourMs);
    let totalStalls = 0, totalBlocked = 0, totalMax = 0, totalSlow = 0;
    const allSamples: number[] = [];
    const hours: StallHourSummary[] = ordered.map(bucket => {
      totalStalls += bucket.stallCount;
      totalBlocked += bucket.blockedMs;
      if (bucket.maxMs > totalMax) totalMax = bucket.maxMs;
      totalSlow += bucket.slowRequestCount;
      for (const s of bucket.samples) {
        allSamples.push(s);
        if (allSamples.length > MAX_SAMPLES * 2) allSamples.shift();
      }
      const blockedMs = Math.round(bucket.blockedMs);
      return {
        hour: new Date(bucket.hourMs).toISOString(),
        stall_count: bucket.stallCount,
        blocked_ms: blockedMs,
        blocked_seconds: Number((blockedMs / 1000).toFixed(1)),
        max_ms: Math.round(bucket.maxMs),
        p95_ms: percentile(bucket.samples, 0.95),
        slow_request_count: bucket.slowRequestCount,
      };
    });
    const totalBlockedMs = Math.round(totalBlocked);
    return {
      window_hours: this.windowHours,
      stall_threshold_ms: this.stallMs,
      slow_request_threshold_ms: this.slowMs,
      totals: {
        stall_count: totalStalls,
        blocked_ms: totalBlockedMs,
        blocked_seconds: Number((totalBlockedMs / 1000).toFixed(1)),
        max_ms: Math.round(totalMax),
        p95_ms: percentile(allSamples, 0.95),
        slow_request_count: totalSlow,
      },
      hours,
    };
  }

  private describe(now: number) {
    const rows = [...this.active.values()];
    return rows.length ? this.list(rows, () => now) : 'none';
  }

  private list<T extends InFlight>(rows: T[], end: (row: T) => number) {
    const sorted = [...rows].sort((a, b) => a.started - b.started);
    return sorted.slice(0, 5).map(row => `${row.method} ${row.path} (${((end(row) - row.started) / 1000).toFixed(1)} s)`).join(', ') + (sorted.length > 5 ? ` and ${sorted.length - 5} more` : '');
  }
}
