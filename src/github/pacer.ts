import type { Store } from '../storage/database.js';
import type { Bucket } from './rate-limits.js';

/**
 * Platform-level GitHub API request queue and proactive rate limiter, sized to 80% of GitHub's official REST & GraphQL
 * secondary rate-limit guidance (leaving a 20% safety margin):
 * - Mutating requests (REST POST/PATCH/PUT/DELETE content writes and GraphQL mutations) are strictly serialized per
 *   credential bucket (installation / user / app) with at least `minWriteIntervalMs` spacing (default 1200ms, adding
 *   a 20% buffer on top of GitHub's >= 1s recommendation).
 * - Content-creating writes obey proactive sliding-window budgets set to 80% of GitHub's official caps
 *   (`maxWritesPerMinute` = 64/min vs 80/min, `maxWritesPerHour` = 400/hr vs 500/hr) and per-bucket points budget
 *   (`maxPointsPerMinute` = 720 pts/min vs GitHub's 900 pts/min REST secondary limit, conservatively covering GraphQL's
 *   2,000 pts/min × 80% = 1,600 pts/min; 5 pts per mutating call, 1 pt per read). All non-GET/HEAD REST writes and
 *   GraphQL mutations (except token minting/revocation) are conservatively counted toward write caps because GitHub
 *   does not publish an official exemption list.
 * - Non-mutating reads (REST GET/HEAD, GraphQL queries, token minting) run through a bounded per-bucket FIFO queue
 *   (`maxReadConcurrency` = 4, well below GitHub's 100 concurrent request cap) plus a platform-wide pool
 *   (`maxGlobalReadConcurrency` = 12, `maxGlobalPointsPerMinute` = 2160, 3x the per-bucket limits).
 * - Active rate-limit windows (`blockedUntil`) are checked both before queueing and immediately before dispatch so queued
 *   callers never leak requests into an active 403/429 secondary limit.
 * - Waits within `maxInlineWaitMs` are paced transparently in the queue; longer waits throw `GithubPacerDeferredError`
 *   so tasks release their execution slot into `retry_wait` instead of blocking workers.
 */

export interface GithubPacingConfig {
  minWriteIntervalMs: number;
  maxWritesPerMinute: number;
  maxWritesPerHour: number;
  maxPointsPerMinute: number;
  maxReadConcurrency: number;
  maxInlineWaitMs: number;
  /** Platform-wide concurrent read cap across all buckets in this quota pool (0 disables). */
  maxGlobalReadConcurrency?: number;
  /** Platform-wide points/min cap across all buckets in this quota pool (0 disables). */
  maxGlobalPointsPerMinute?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_GITHUB_PACING: Readonly<Omit<GithubPacingConfig, 'now' | 'sleep'>> = Object.freeze({
  // 20% safety buffer above GitHub's >= 1000ms recommendation between mutative requests.
  minWriteIntervalMs: 1200,
  // 80% of GitHub's official 80/min and 500/hr content-generating secondary rate limits.
  maxWritesPerMinute: 64,
  maxWritesPerHour: 400,
  // 80% of GitHub's official REST secondary limit (900 pts/min -> 720) and conservatively bounds GraphQL
  // (2,000 pts/min * 80% = 1,600) under a single per-bucket points window.
  maxPointsPerMinute: 720,
  maxReadConcurrency: 4,
  maxInlineWaitMs: 20_000,
  maxGlobalReadConcurrency: 12,
  // 3x the per-bucket points cap (matching the 12:4 global-to-bucket read concurrency ratio) so multi-installation
  // deployments are not prematurely throttled when 2-3 buckets burst concurrently.
  maxGlobalPointsPerMinute: 2160,
});

export const DISABLED_GITHUB_PACING: Readonly<Omit<GithubPacingConfig, 'now' | 'sleep'>> = Object.freeze({
  minWriteIntervalMs: 0,
  maxWritesPerMinute: 0,
  maxWritesPerHour: 0,
  maxPointsPerMinute: 0,
  maxReadConcurrency: 0,
  maxInlineWaitMs: DEFAULT_GITHUB_PACING.maxInlineWaitMs,
  maxGlobalReadConcurrency: 0,
  maxGlobalPointsPerMinute: 0,
});

export type GithubRequestLane = 'read' | 'write';
export type GithubPacingReason =
  | 'write_interval'
  | 'writes_per_minute'
  | 'writes_per_hour'
  | 'points_per_minute'
  | 'global_points_per_minute';

export interface GithubRequestSpec {
  lane: GithubRequestLane;
  points: number;
  countTowardsWriteCaps: boolean;
  resource: 'core' | 'graphql' | 'search';
}

export interface GithubPacingMinutePoint {
  minute: number;
  writes: number;
  reads: number;
  points: number;
  deferred: number;
  blocked: number;
}

export interface GithubPacerLimitsSnapshot {
  min_write_interval_ms: number;
  max_writes_per_minute: number;
  max_writes_per_hour: number;
  max_points_per_minute: number;
  max_read_concurrency: number;
  max_inline_wait_ms: number;
  max_global_read_concurrency: number;
  max_global_points_per_minute: number;
}

export interface GithubPacerSnapshot {
  queued_writes: number;
  active_write: boolean;
  queued_reads: number;
  active_reads: number;
  writes_last_minute: number;
  writes_last_hour: number;
  reads_last_minute: number;
  reads_last_hour: number;
  points_last_minute: number;
  deferred_last_hour: number;
  blocked_last_hour: number;
  next_write_at: number | null;
  next_write_reason: GithubPacingReason | null;
  limits: GithubPacerLimitsSnapshot;
}

export interface GithubPacerBucketMeta {
  key: string;
  kind: Bucket['kind'];
  account_id: string;
  installation_id: string | null;
  owner: string | null;
}

export interface GithubPacerOverview {
  limits: GithubPacerLimitsSnapshot;
  totals: {
    active_writes: number;
    queued_writes: number;
    active_reads: number;
    queued_reads: number;
    writes_last_minute: number;
    writes_last_hour: number;
    reads_last_minute: number;
    reads_last_hour: number;
    points_last_minute: number;
    deferred_last_hour: number;
    blocked_last_hour: number;
  };
  timeline: GithubPacingMinutePoint[];
  buckets: Array<GithubPacerBucketMeta & { pacing: GithubPacerSnapshot }>;
}

export class GithubPacerDeferredError extends Error {
  constructor(
    readonly waitMs: number,
    readonly reason: GithubPacingReason,
    readonly bucketKey: string,
  ) {
    super(`GitHub pacer deferred (${reason}) on ${bucketKey} for ${waitMs}ms`);
    this.name = 'GithubPacerDeferredError';
  }
}

export class GithubPacerBlockedError extends Error {
  constructor(
    readonly until: number,
    readonly bucketKey: string,
    readonly resource: 'core' | 'graphql' | 'search',
  ) {
    super(`GitHub bucket ${bucketKey} (${resource}) blocked until ${until}`);
    this.name = 'GithubPacerBlockedError';
  }
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

type NumericPacingField = keyof Omit<GithubPacingConfig, 'now' | 'sleep'>;

const PACING_ENV_OVERRIDES: ReadonlyArray<readonly [NumericPacingField, string]> = [
  ['minWriteIntervalMs', 'BOT_GITHUB_WRITE_INTERVAL_MS'],
  ['maxWritesPerMinute', 'BOT_GITHUB_WRITES_PER_MINUTE'],
  ['maxWritesPerHour', 'BOT_GITHUB_WRITES_PER_HOUR'],
  ['maxPointsPerMinute', 'BOT_GITHUB_POINTS_PER_MINUTE'],
  ['maxReadConcurrency', 'BOT_GITHUB_READ_CONCURRENCY'],
  ['maxInlineWaitMs', 'BOT_GITHUB_PACER_MAX_WAIT_MS'],
  ['maxGlobalReadConcurrency', 'BOT_GITHUB_GLOBAL_READ_CONCURRENCY'],
  ['maxGlobalPointsPerMinute', 'BOT_GITHUB_GLOBAL_POINTS_PER_MINUTE'],
];

function parseNonNegativeInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function initialGithubPacingConfig(env: NodeJS.ProcessEnv = process.env): GithubPacingConfig {
  const disabled = env.BOT_GITHUB_PACING_DISABLED;
  if (disabled === '1' || disabled === 'true') {
    return { ...DISABLED_GITHUB_PACING };
  }
  const cfg: GithubPacingConfig = { ...DEFAULT_GITHUB_PACING };
  for (const [field, envKey] of PACING_ENV_OVERRIDES) {
    const parsed = parseNonNegativeInt(env[envKey]);
    if (parsed !== undefined) {
      cfg[field] = parsed;
    }
  }
  return cfg;
}

let globalConfig: GithubPacingConfig = initialGithubPacingConfig();

export function githubPacingConfig(): Readonly<GithubPacingConfig> {
  return globalConfig;
}

export function configureGithubPacing(patch: Partial<GithubPacingConfig>): void {
  globalConfig = { ...globalConfig, ...patch };
}

export function resetGithubPacingConfig(): void {
  globalConfig = initialGithubPacingConfig();
}

export interface GraphqlDocumentInspection {
  valid: boolean;
  hasQuery: boolean;
  hasMutation: boolean;
  hasSubscription: boolean;
}

/**
 * Lexically scans a GraphQL executable document (handling `#` comments, `"..."` strings, and `"""..."""` block strings)
 * to inspect every top-level definition keyword. Used by both `classifyGithubRequest` and `validateProxyTarget` so
 * fragment-preceded or multi-operation mutations/subscriptions cannot bypass read-only classification.
 */
export function inspectGraphqlDocument(query: string): GraphqlDocumentInspection {
  let i = 0;
  const len = query.length;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let expectDefStart = true;
  let hasQuery = false;
  let hasMutation = false;
  let hasSubscription = false;
  let valid = true;

  while (i < len) {
    const ch = query[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',' || ch === '\ufeff') {
      i++;
      continue;
    }
    if (ch === '#') {
      i++;
      while (i < len && query[i] !== '\n' && query[i] !== '\r') i++;
      continue;
    }
    if (ch === '"' && query[i + 1] === '"' && query[i + 2] === '"') {
      i += 3;
      let closed = false;
      while (i < len) {
        if (query[i] === '\\' && query[i + 1] === '"' && query[i + 2] === '"' && query[i + 3] === '"') {
          i += 4;
          continue;
        }
        if (query[i] === '"' && query[i + 1] === '"' && query[i + 2] === '"') {
          i += 3;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        valid = false;
        break;
      }
      continue;
    }
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < len) {
        const c = query[i]!;
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === '\n' || c === '\r') {
          valid = false;
          break;
        }
        if (c === '"') {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        valid = false;
        break;
      }
      continue;
    }

    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && expectDefStart) {
      if (ch === '{') {
        hasQuery = true;
        braceDepth = 1;
        expectDefStart = false;
        i++;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        const start = i;
        i++;
        while (i < len && /[A-Za-z0-9_]/.test(query[i]!)) i++;
        const word = query.slice(start, i).toLowerCase();
        if (word === 'query') {
          hasQuery = true;
          expectDefStart = false;
        } else if (word === 'mutation') {
          hasMutation = true;
          expectDefStart = false;
        } else if (word === 'subscription') {
          hasSubscription = true;
          expectDefStart = false;
        } else if (word === 'fragment') {
          expectDefStart = false;
        } else {
          valid = false;
          expectDefStart = false;
        }
        continue;
      }
      valid = false;
      i++;
      continue;
    }

    if (ch === '{') {
      braceDepth++;
      i++;
      continue;
    }
    if (ch === '}') {
      braceDepth--;
      if (braceDepth < 0) {
        valid = false;
        break;
      }
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        expectDefStart = true;
      }
      i++;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ')') {
      parenDepth--;
      if (parenDepth < 0) {
        valid = false;
        break;
      }
      i++;
      continue;
    }
    if (ch === '[') {
      bracketDepth++;
      i++;
      continue;
    }
    if (ch === ']') {
      bracketDepth--;
      if (bracketDepth < 0) {
        valid = false;
        break;
      }
      i++;
      continue;
    }
    i++;
  }

  if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0 || !expectDefStart) {
    valid = false;
  }
  return { valid, hasQuery, hasMutation, hasSubscription };
}

function isGraphqlMutation(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const query = typeof (body as any).query === 'string' ? (body as any).query : '';
  if (!query) return false;
  const inspected = inspectGraphqlDocument(query);
  return inspected.hasMutation || inspected.hasSubscription;
}

/** Classifies a GitHub REST or GraphQL request into read/write pacing lanes and point weight. */
export function classifyGithubRequest(method: string, path: string, body?: unknown): GithubRequestSpec {
  const upper = String(method || 'GET').toUpperCase();
  const cleanPath = String(path || '').split('?')[0] || '';
  if (cleanPath === '/rate_limit' && upper === 'GET') {
    return { lane: 'read', points: 0, countTowardsWriteCaps: false, resource: 'core' };
  }
  if (cleanPath === '/installation/token' && upper === 'DELETE') {
    return { lane: 'read', points: 0, countTowardsWriteCaps: false, resource: 'core' };
  }
  if (/^\/app\/installations\/[^/]+\/access_tokens$/.test(cleanPath) && upper === 'POST') {
    return { lane: 'read', points: 1, countTowardsWriteCaps: false, resource: 'core' };
  }
  if (cleanPath === '/graphql') {
    if (isGraphqlMutation(body)) {
      return { lane: 'write', points: 5, countTowardsWriteCaps: true, resource: 'graphql' };
    }
    return { lane: 'read', points: 1, countTowardsWriteCaps: false, resource: 'graphql' };
  }
  if ((cleanPath === '/search' || cleanPath.startsWith('/search/')) && (upper === 'GET' || upper === 'HEAD')) {
    return { lane: 'read', points: 1, countTowardsWriteCaps: false, resource: 'search' };
  }
  if (upper === 'GET' || upper === 'HEAD') {
    return { lane: 'read', points: 1, countTowardsWriteCaps: false, resource: 'core' };
  }
  return { lane: 'write', points: 5, countTowardsWriteCaps: true, resource: 'core' };
}

interface MinuteCounters {
  writes: number;
  reads: number;
  points: number;
  deferred: number;
  blocked: number;
}

interface BucketState {
  meta?: GithubPacerBucketMeta;
  writeTail: Promise<void>;
  queuedWrites: number;
  activeWrite: boolean;
  lastWriteAt: number;
  activeReads: number;
  readWaiters: Array<() => void>;
  writeTimestamps: number[];
  readTimestamps: number[];
  pointEvents: Array<{ at: number; points: number }>;
  minutes: Map<number, MinuteCounters>;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const TIMELINE_MINUTES = 60;

function minuteBucketStart(ts: number): number {
  return Math.floor(ts / MINUTE_MS) * MINUTE_MS;
}

function limitsSnapshot(cfg: GithubPacingConfig): GithubPacerLimitsSnapshot {
  return {
    min_write_interval_ms: cfg.minWriteIntervalMs,
    max_writes_per_minute: cfg.maxWritesPerMinute,
    max_writes_per_hour: cfg.maxWritesPerHour,
    max_points_per_minute: cfg.maxPointsPerMinute,
    max_read_concurrency: cfg.maxReadConcurrency,
    max_inline_wait_ms: cfg.maxInlineWaitMs,
    max_global_read_concurrency: cfg.maxGlobalReadConcurrency ?? 0,
    max_global_points_per_minute: cfg.maxGlobalPointsPerMinute ?? 0,
  };
}

export class GithubPacer {
  private readonly buckets = new Map<string, BucketState>();
  private globalActiveReads = 0;
  private readonly globalReadWaiters: Array<() => void> = [];
  private readonly globalPointEvents: Array<{ at: number; points: number }> = [];

  private state(bucketKey: string, bucket?: Bucket): BucketState {
    let s = this.buckets.get(bucketKey);
    if (!s) {
      s = {
        writeTail: Promise.resolve(),
        queuedWrites: 0,
        activeWrite: false,
        lastWriteAt: 0,
        activeReads: 0,
        readWaiters: [],
        writeTimestamps: [],
        readTimestamps: [],
        pointEvents: [],
        minutes: new Map(),
      };
      this.buckets.set(bucketKey, s);
    }
    if (bucket) {
      s.meta = {
        key: bucket.key,
        kind: bucket.kind,
        account_id: bucket.account_id,
        installation_id: bucket.installation_id ?? s.meta?.installation_id ?? null,
        owner: bucket.owner ?? s.meta?.owner ?? null,
      };
    }
    return s;
  }

  private prune(s: BucketState, now: number): void {
    const hourCutoff = now - HOUR_MS;
    while (s.writeTimestamps.length > 0 && s.writeTimestamps[0]! <= hourCutoff) {
      s.writeTimestamps.shift();
    }
    while (s.readTimestamps.length > 0 && s.readTimestamps[0]! <= hourCutoff) {
      s.readTimestamps.shift();
    }
    const minCutoff = now - MINUTE_MS;
    while (s.pointEvents.length > 0 && s.pointEvents[0]!.at <= minCutoff) {
      s.pointEvents.shift();
    }
    while (this.globalPointEvents.length > 0 && this.globalPointEvents[0]!.at <= minCutoff) {
      this.globalPointEvents.shift();
    }
    const oldestMinute = minuteBucketStart(now) - (TIMELINE_MINUTES - 1) * MINUTE_MS;
    for (const minute of s.minutes.keys()) {
      if (minute < oldestMinute) s.minutes.delete(minute);
    }
  }

  private bumpMinute(s: BucketState, at: number, delta: Partial<MinuteCounters>): void {
    const key = minuteBucketStart(at);
    let bin = s.minutes.get(key);
    if (!bin) {
      bin = { writes: 0, reads: 0, points: 0, deferred: 0, blocked: 0 };
      s.minutes.set(key, bin);
    }
    if (delta.writes) bin.writes += delta.writes;
    if (delta.reads) bin.reads += delta.reads;
    if (delta.points) bin.points += delta.points;
    if (delta.deferred) bin.deferred += delta.deferred;
    if (delta.blocked) bin.blocked += delta.blocked;
  }

  /** Records a request short-circuited by an active `blockedUntil` fence before entering the queue. */
  recordBlocked(bucket: Bucket | undefined, now = Date.now()): void {
    if (!bucket) return;
    const s = this.state(bucket.key, bucket);
    this.prune(s, now);
    this.bumpMinute(s, now, { blocked: 1 });
  }

  private computeWait(s: BucketState, spec: GithubRequestSpec, cfg: GithubPacingConfig, now: number): { waitUntil: number; reason: GithubPacingReason | null } {
    this.prune(s, now);
    let waitUntil = now;
    let reason: GithubPacingReason | null = null;
    const consider = (candidate: number, why: GithubPacingReason) => {
      if (candidate > waitUntil) {
        waitUntil = candidate;
        reason = why;
      }
    };

    if (spec.lane === 'write' && cfg.minWriteIntervalMs > 0 && s.lastWriteAt > 0) {
      consider(s.lastWriteAt + cfg.minWriteIntervalMs, 'write_interval');
    }

    if (spec.countTowardsWriteCaps) {
      if (cfg.maxWritesPerMinute > 0) {
        const minCutoff = now - MINUTE_MS;
        let firstIdx = 0;
        while (firstIdx < s.writeTimestamps.length && s.writeTimestamps[firstIdx]! <= minCutoff) firstIdx++;
        const countInMin = s.writeTimestamps.length - firstIdx;
        if (countInMin >= cfg.maxWritesPerMinute) {
          const expireIdx = s.writeTimestamps.length - cfg.maxWritesPerMinute;
          consider(s.writeTimestamps[expireIdx]! + MINUTE_MS, 'writes_per_minute');
        }
      }
      if (cfg.maxWritesPerHour > 0 && s.writeTimestamps.length >= cfg.maxWritesPerHour) {
        const expireIdx = s.writeTimestamps.length - cfg.maxWritesPerHour;
        consider(s.writeTimestamps[expireIdx]! + HOUR_MS, 'writes_per_hour');
      }
    }

    if (spec.points > 0 && cfg.maxPointsPerMinute > 0) {
      let total = 0;
      for (const e of s.pointEvents) total += e.points;
      if (total + spec.points > cfg.maxPointsPerMinute) {
        let remaining = total + spec.points;
        let releaseAt = now + MINUTE_MS;
        for (const e of s.pointEvents) {
          remaining -= e.points;
          if (remaining <= cfg.maxPointsPerMinute) {
            releaseAt = e.at + MINUTE_MS;
            break;
          }
        }
        consider(releaseAt, 'points_per_minute');
      }
    }

    const globalPointsCap = cfg.maxGlobalPointsPerMinute ?? 0;
    if (spec.points > 0 && globalPointsCap > 0) {
      let total = 0;
      for (const e of this.globalPointEvents) total += e.points;
      if (total + spec.points > globalPointsCap) {
        let remaining = total + spec.points;
        let releaseAt = now + MINUTE_MS;
        for (const e of this.globalPointEvents) {
          remaining -= e.points;
          if (remaining <= globalPointsCap) {
            releaseAt = e.at + MINUTE_MS;
            break;
          }
        }
        consider(releaseAt, 'global_points_per_minute');
      }
    }

    return { waitUntil, reason };
  }

  private recordDispatch(s: BucketState, spec: GithubRequestSpec, at: number): void {
    this.prune(s, at);
    if (spec.countTowardsWriteCaps) {
      s.writeTimestamps.push(at);
      this.bumpMinute(s, at, { writes: 1, points: spec.points });
    } else if (spec.points > 0) {
      s.readTimestamps.push(at);
      this.bumpMinute(s, at, { reads: 1, points: spec.points });
    }
    if (spec.points > 0) {
      s.pointEvents.push({ at, points: spec.points });
      this.globalPointEvents.push({ at, points: spec.points });
    }
  }

  private async awaitBudget(
    bucketKey: string,
    s: BucketState,
    spec: GithubRequestSpec,
    cfg: GithubPacingConfig,
    options: { guard?: () => Promise<void>; checkBlocked?: BlockedCheck },
  ): Promise<void> {
    const nowFn = cfg.now ?? Date.now;
    const sleepFn = cfg.sleep ?? defaultSleep;
    for (;;) {
      if (options.guard) await options.guard();
      const pending = blockedNow(options.checkBlocked);
      const blocked = pending instanceof Promise ? await pending : pending;
      const now = nowFn();
      if (blocked && blocked > now) {
        this.prune(s, now);
        this.bumpMinute(s, now, { blocked: 1 });
        throw new GithubPacerBlockedError(blocked, bucketKey, spec.resource);
      }

      const { waitUntil, reason } = this.computeWait(s, spec, cfg, now);
      const waitMs = waitUntil - now;
      if (waitMs <= 0 || !reason) {
        this.recordDispatch(s, spec, now);
        return;
      }
      if (waitMs > cfg.maxInlineWaitMs) {
        this.prune(s, now);
        this.bumpMinute(s, now, { deferred: 1 });
        throw new GithubPacerDeferredError(waitMs, reason, bucketKey);
      }
      await sleepFn(waitMs);
    }
  }

  /**
   * Executes `fn` inside the bucket's GitHub request queue (strictly serialized for writes, bounded FIFO concurrency
   * for reads) while enforcing secondary rate-limit budgets and active `blockedUntil` fences.
   */
  async run<T>(
    bucket: Bucket | undefined,
    spec: GithubRequestSpec,
    fn: () => Promise<T>,
    options: { guard?: () => Promise<void>; checkBlocked?: BlockedCheck; config?: GithubPacingConfig } = {},
  ): Promise<T> {
    if (!bucket) return fn();
    const cfg = options.config ?? globalConfig;
    const nowFn = cfg.now ?? Date.now;
    const s = this.state(bucket.key, bucket);
    const prePending = blockedNow(options.checkBlocked);
    const preBlocked = prePending instanceof Promise ? await prePending : prePending;
    const preNow = nowFn();
    if (preBlocked && preBlocked > preNow) {
      this.prune(s, preNow);
      this.bumpMinute(s, preNow, { blocked: 1 });
      throw new GithubPacerBlockedError(preBlocked, bucket.key, spec.resource);
    }
    if (spec.lane === 'write') {
      s.queuedWrites += 1;
      const previous = s.writeTail;
      let releaseTurn!: () => void;
      const current = new Promise<void>(resolve => { releaseTurn = resolve; });
      s.writeTail = current;
      try {
        await previous;
        s.queuedWrites = Math.max(0, s.queuedWrites - 1);
        await this.awaitBudget(bucket.key, s, spec, cfg, options);
        s.activeWrite = true;
        let dispatched = false;
        try {
          dispatched = true;
          return await fn();
        } finally {
          s.activeWrite = false;
          if (dispatched) s.lastWriteAt = Math.max(s.lastWriteAt, nowFn());
        }
      } catch (error) {
        // Ensure queuedWrites does not stay elevated if previous somehow rejected (never happens) or before decrement.
        throw error;
      } finally {
        releaseTurn();
      }
    }

    // Read lane: bounded per-bucket FIFO concurrency semaphore + unified global read pool semaphore.
    if (cfg.maxReadConcurrency > 0 && s.activeReads >= cfg.maxReadConcurrency) {
      await new Promise<void>(resolve => {
        s.readWaiters.push(resolve);
      });
    }
    s.activeReads += 1;
    const globalReadCap = cfg.maxGlobalReadConcurrency ?? 0;
    let acquiredGlobal = false;
    try {
      if (globalReadCap > 0 && this.globalActiveReads >= globalReadCap) {
        await new Promise<void>(resolve => {
          this.globalReadWaiters.push(resolve);
        });
      }
      this.globalActiveReads += 1;
      acquiredGlobal = true;
      await this.awaitBudget(bucket.key, s, spec, cfg, options);
      return await fn();
    } finally {
      if (acquiredGlobal) {
        this.globalActiveReads = Math.max(0, this.globalActiveReads - 1);
        const nextGlobal = this.globalReadWaiters.shift();
        if (nextGlobal) nextGlobal();
      }
      s.activeReads = Math.max(0, s.activeReads - 1);
      const next = s.readWaiters.shift();
      if (next) next();
    }
  }

  snapshot(bucketKey: string, now = Date.now(), cfg: GithubPacingConfig = globalConfig): GithubPacerSnapshot {
    const s = this.buckets.get(bucketKey);
    const limits = limitsSnapshot(cfg);
    if (!s) {
      return {
        queued_writes: 0,
        active_write: false,
        queued_reads: 0,
        active_reads: 0,
        writes_last_minute: 0,
        writes_last_hour: 0,
        reads_last_minute: 0,
        reads_last_hour: 0,
        points_last_minute: 0,
        deferred_last_hour: 0,
        blocked_last_hour: 0,
        next_write_at: null,
        next_write_reason: null,
        limits,
      };
    }
    this.prune(s, now);
    const minCutoff = now - MINUTE_MS;
    let writesLastMinute = 0;
    for (let i = s.writeTimestamps.length - 1; i >= 0; i--) {
      if (s.writeTimestamps[i]! > minCutoff) writesLastMinute++;
      else break;
    }
    let readsLastMinute = 0;
    for (let i = s.readTimestamps.length - 1; i >= 0; i--) {
      if (s.readTimestamps[i]! > minCutoff) readsLastMinute++;
      else break;
    }
    let pointsLastMinute = 0;
    for (const e of s.pointEvents) pointsLastMinute += e.points;
    let deferredLastHour = 0;
    let blockedLastHour = 0;
    for (const bin of s.minutes.values()) {
      deferredLastHour += bin.deferred;
      blockedLastHour += bin.blocked;
    }
    const writeProbe = this.computeWait(s, { lane: 'write', points: 5, countTowardsWriteCaps: true, resource: 'core' }, cfg, now);
    return {
      queued_writes: s.queuedWrites,
      active_write: s.activeWrite,
      queued_reads: s.readWaiters.length,
      active_reads: s.activeReads,
      writes_last_minute: writesLastMinute,
      writes_last_hour: s.writeTimestamps.length,
      reads_last_minute: readsLastMinute,
      reads_last_hour: s.readTimestamps.length,
      points_last_minute: pointsLastMinute,
      deferred_last_hour: deferredLastHour,
      blocked_last_hour: blockedLastHour,
      next_write_at: writeProbe.waitUntil > now ? writeProbe.waitUntil : null,
      next_write_reason: writeProbe.waitUntil > now ? writeProbe.reason : null,
      limits,
    };
  }

  /** Aggregated platform-wide pacing totals, 60-minute timeline, and per-bucket live states. */
  overview(now = Date.now(), cfg: GithubPacingConfig = globalConfig): GithubPacerOverview {
    const limits = limitsSnapshot(cfg);
    const currentMin = minuteBucketStart(now);
    const startMin = currentMin - (TIMELINE_MINUTES - 1) * MINUTE_MS;
    const timeline: GithubPacingMinutePoint[] = [];
    for (let i = 0; i < TIMELINE_MINUTES; i++) {
      timeline.push({ minute: startMin + i * MINUTE_MS, writes: 0, reads: 0, points: 0, deferred: 0, blocked: 0 });
    }
    const totals = {
      active_writes: 0,
      queued_writes: 0,
      active_reads: 0,
      queued_reads: 0,
      writes_last_minute: 0,
      writes_last_hour: 0,
      reads_last_minute: 0,
      reads_last_hour: 0,
      points_last_minute: 0,
      deferred_last_hour: 0,
      blocked_last_hour: 0,
    };
    const buckets: Array<GithubPacerBucketMeta & { pacing: GithubPacerSnapshot }> = [];
    for (const [key, s] of this.buckets.entries()) {
      const snap = this.snapshot(key, now, cfg);
      if (snap.active_write) totals.active_writes += 1;
      totals.queued_writes += snap.queued_writes;
      totals.active_reads += snap.active_reads;
      totals.queued_reads += snap.queued_reads;
      totals.writes_last_minute += snap.writes_last_minute;
      totals.writes_last_hour += snap.writes_last_hour;
      totals.reads_last_minute += snap.reads_last_minute;
      totals.reads_last_hour += snap.reads_last_hour;
      totals.points_last_minute += snap.points_last_minute;
      totals.deferred_last_hour += snap.deferred_last_hour;
      totals.blocked_last_hour += snap.blocked_last_hour;
      for (const [minute, bin] of s.minutes.entries()) {
        const idx = Math.round((minute - startMin) / MINUTE_MS);
        if (idx >= 0 && idx < TIMELINE_MINUTES) {
          const point = timeline[idx]!;
          point.writes += bin.writes;
          point.reads += bin.reads;
          point.points += bin.points;
          point.deferred += bin.deferred;
          point.blocked += bin.blocked;
        }
      }
      if (s.meta) {
        buckets.push({ ...s.meta, pacing: snap });
      }
    }
    return { limits, totals, timeline, buckets };
  }
}

/** When the bucket's window may be used again, or null; the rate-limit rows live in PostgreSQL, so it may be a query. */
export type BlockedCheck = () => number | null | Promise<number | null>;
// A synchronous check is not awaited, so callers without a query keep their order into the queue.
function blockedNow(check?: BlockedCheck): number | null | Promise<number | null> {
  const value = check?.() ?? null;
  return value instanceof Promise ? value.then(until => until ?? null) : value;
}

const storePacers = new WeakMap<Store, GithubPacer>();
const fallbackPacer = new GithubPacer();

/** Returns the process-wide GitHub pacer scoped to a Store instance (shared across all clients using that store). */
export function storeGithubPacer(store?: Store | null): GithubPacer {
  if (!store) return fallbackPacer;
  let pacer = storePacers.get(store);
  if (!pacer) {
    pacer = new GithubPacer();
    storePacers.set(store, pacer);
  }
  return pacer;
}

export function pacingReasonLabel(reason: GithubPacingReason): string {
  switch (reason) {
    case 'write_interval': return '写请求间隔限流';
    case 'writes_per_minute': return '每分钟写入配额限流';
    case 'writes_per_hour': return '每小时写入配额限流';
    case 'points_per_minute': return '每分钟 API 积分限流';
    case 'global_points_per_minute': return '全局每分钟 API 积分限流';
  }
}
