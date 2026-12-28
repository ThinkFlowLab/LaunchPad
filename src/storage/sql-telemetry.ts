import { subscribe } from 'node:diagnostics_channel';

export interface SlowSqlLaneSummary {
  count: number;
  total_ms: number;
  max_ms: number;
  p95_ms: number;
}

/** SQL shape without parameter or literal values, for slow-statement logs and telemetry. */
export function sqlFingerprint(sql: string): string {
  const normalized = sql
    .replace(/(\$(?:[A-Za-z_][A-Za-z_0-9]*)?\$)[\s\S]*?(?:\1|$)|--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|[eE]'(?:\\[\s\S]|''|[^'\\])*'?|[xX]'(?:''|[^'])*'?|'(?:''|[^'])*'?|"(?:""|[^"])*"?|\$\d+\b|\b(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g,
      token => (token.startsWith('--') || token.startsWith('/*') ? ' ' : '?'))
    .replace(/\s+/g, ' ')
    .replace(/(?:\?\s*,\s*){2,}\?/g, '?,?...')
    .trim();
  return normalized.length > 240 ? normalized.slice(0, 240) + '...' : normalized;
}

const HOUR_MS = 3_600_000;
const MAX_SAMPLES = 512;
const MAX_STATEMENTS_PER_HOUR = 200;

export function hourFloor(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

export function percentile(samples: readonly number[], p: number): number {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return Math.round(sorted[index]!);
}

interface LaneAccumulator {
  count: number;
  totalMs: number;
  maxMs: number;
  samples: number[];
}

const emptyLane = (): LaneAccumulator => ({ count: 0, totalMs: 0, maxMs: 0, samples: [] });

function addSample(acc: LaneAccumulator, ms: number): void {
  acc.count++;
  acc.totalMs += ms;
  if (ms > acc.maxMs) acc.maxMs = ms;
  acc.samples.push(ms);
  if (acc.samples.length > MAX_SAMPLES) acc.samples.shift();
}

function mergeLane(target: LaneAccumulator, src: LaneAccumulator): void {
  target.count += src.count;
  target.totalMs += src.totalMs;
  if (src.maxMs > target.maxMs) target.maxMs = src.maxMs;
  for (const s of src.samples) {
    target.samples.push(s);
    if (target.samples.length > MAX_SAMPLES * 2) target.samples.shift();
  }
}

function summarizeLane(acc: LaneAccumulator): SlowSqlLaneSummary {
  return {
    count: acc.count,
    total_ms: Math.round(acc.totalMs),
    max_ms: Math.round(acc.maxMs),
    p95_ms: percentile(acc.samples, 0.95),
  };
}

// --- PostgreSQL statements -------------------------------------------------------------------------------------------

/** What the driver's `tracing:postgres:query` channel publishes (performance.now() times). */
export interface PgQueryTrace {
  query?: string | null;
  command?: string | null;
  sent?: number | null;
  complete?: number | null;
  error?: unknown;
}

export interface SlowStatementSample { ms: number; fingerprint: string; command: string; at: number }
export interface SlowStatementSummary extends SlowSqlLaneSummary { fingerprint: string; command: string }
export interface SlowStatementHour extends SlowSqlLaneSummary { hour: string; top_statements: SlowStatementSummary[] }
export interface SlowStatementsSummary {
  window_hours: number;
  threshold_ms: number;
  log_ms: number;
  totals: SlowSqlLaneSummary;
  hours: SlowStatementHour[];
  top_statements: SlowStatementSummary[];
}

interface StatementAccumulator extends LaneAccumulator { fingerprint: string; command: string }
interface StatementBucket { hourMs: number; lane: LaneAccumulator; statements: Map<string, StatementAccumulator> }

const summarizeStatement = (acc: StatementAccumulator): SlowStatementSummary =>
  ({ fingerprint: acc.fingerprint, command: acc.command, ...summarizeLane(acc) });
const byCost = (a: SlowStatementSummary, b: SlowStatementSummary) =>
  b.total_ms - a.total_ms || b.max_ms - a.max_ms || b.count - a.count || a.fingerprint.localeCompare(b.fingerprint);

/**
 * The PostgreSQL statements of this process that took at least `thresholdMs` from being sent to their last row, per hour
 * over a rolling window, by statement shape. Only fingerprints and timings are kept, never parameter values; statements
 * from `logMs` on are logged as `[slow-sql]`. The time includes waiting for locks but not waiting for a pool connection.
 */
export class SlowStatements {
  private readonly buckets = new Map<number, StatementBucket>();
  private readonly slowListeners = new Set<(sample: SlowStatementSample) => void>();
  readonly windowHours: number;
  readonly thresholdMs: number;
  readonly logMs: number;
  private readonly log: (line: string) => void;
  private readonly wallClock: () => number;

  constructor(options: {
    windowHours?: number;
    thresholdMs?: number;
    logMs?: number;
    log?: (line: string) => void;
    wallClock?: () => number;
    onSlow?: (sample: SlowStatementSample) => void;
  } = {}) {
    this.windowHours = Math.max(1, Math.min(168, options.windowHours ?? 24));
    this.thresholdMs = Math.max(0, options.thresholdMs ?? 100);
    this.logMs = Math.max(this.thresholdMs, options.logMs ?? 1000);
    this.log = options.log ?? (line => console.warn(line));
    this.wallClock = options.wallClock ?? Date.now;
    if (options.onSlow) this.slowListeners.add(options.onSlow);
  }

  subscribeSlow(listener: (sample: SlowStatementSample) => void): () => void {
    this.slowListeners.add(listener);
    return () => { this.slowListeners.delete(listener); };
  }

  /** Records a finished statement from the driver's trace; one never sent (no connection) took no database time. */
  observe(trace: PgQueryTrace): void {
    if (typeof trace.sent !== 'number' || typeof trace.complete !== 'number') return;
    const ms = trace.complete - trace.sent;
    if (!(ms >= this.thresholdMs)) return;
    const query = trace.query ?? '';
    const fingerprint = sqlFingerprint(query) || '(unknown)';
    const command = trace.command || (trace.error ? 'ERROR' : /^[A-Za-z]+/.exec(fingerprint)?.[0].toUpperCase() ?? 'QUERY');
    this.record({ ms, fingerprint, command, at: this.wallClock() });
    if (ms >= this.logMs) this.log(`[slow-sql] ${Math.round(ms)} ms ${command} ${fingerprint}`);
  }

  record(sample: SlowStatementSample): void {
    const { ms, at } = sample;
    if (!Number.isFinite(ms) || ms < 0 || !Number.isFinite(at)) return;
    const h = hourFloor(at);
    let bucket = this.buckets.get(h);
    if (!bucket) {
      this.buckets.set(h, bucket = { hourMs: h, lane: emptyLane(), statements: new Map() });
      this.prune(at);
    }
    addSample(bucket.lane, ms);
    const key = `${sample.command}:${sample.fingerprint}`;
    let statement = bucket.statements.get(key);
    if (!statement) {
      // A full hour gives way only to a statement costlier than its cheapest one.
      if (bucket.statements.size >= MAX_STATEMENTS_PER_HOUR) {
        let victim: string | undefined, cheapest = Infinity;
        for (const [k, v] of bucket.statements) if (v.totalMs < cheapest) { cheapest = v.totalMs; victim = k; }
        if (victim === undefined || cheapest >= ms) return;
        bucket.statements.delete(victim);
      }
      bucket.statements.set(key, statement = { ...emptyLane(), fingerprint: sample.fingerprint, command: sample.command });
    }
    addSample(statement, ms);
    if (ms >= this.logMs && this.slowListeners.size > 0) {
      for (const listener of [...this.slowListeners]) {
        try { listener(sample); } catch {}
      }
    }
  }

  private prune(nowMs: number): void {
    const cutoff = hourFloor(nowMs) - (this.windowHours - 1) * HOUR_MS;
    for (const h of this.buckets.keys()) if (h < cutoff) this.buckets.delete(h);
  }

  summary(nowMs = this.wallClock(), topLimit = 10): SlowStatementsSummary {
    this.prune(nowMs);
    const total = emptyLane(), merged = new Map<string, StatementAccumulator>();
    const hours = [...this.buckets.values()].sort((a, b) => b.hourMs - a.hourMs).map(bucket => {
      mergeLane(total, bucket.lane);
      for (const [key, statement] of bucket.statements) {
        let into = merged.get(key);
        if (!into) merged.set(key, into = { ...emptyLane(), fingerprint: statement.fingerprint, command: statement.command });
        mergeLane(into, statement);
      }
      const top = [...bucket.statements.values()].map(summarizeStatement).sort(byCost).slice(0, Math.min(5, topLimit));
      return { hour: new Date(bucket.hourMs).toISOString(), ...summarizeLane(bucket.lane), top_statements: top };
    });
    return {
      window_hours: this.windowHours, threshold_ms: this.thresholdMs, log_ms: this.logMs, totals: summarizeLane(total), hours,
      top_statements: [...merged.values()].map(summarizeStatement).sort(byCost).slice(0, topLimit),
    };
  }
}

/** This process's slow PostgreSQL statements, fed by the driver's tracing channel (the storage page shows them). */
export const slowStatements = new SlowStatements();
subscribe('tracing:postgres:query:asyncEnd', trace => slowStatements.observe(trace as PgQueryTrace));
