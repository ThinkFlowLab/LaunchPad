import type { Store, Row } from '../storage/database.js';
import { appJwt } from '../github/client.js';
import { appBucket, type Bucket } from '../github/rate-limits.js';
import { GithubPacerBlockedError, GithubPacerDeferredError, type GithubPacingConfig } from '../github/pacer.js';
import { DEFAULT_GITHUB_API_URL, GithubGatewayNetworkError, storeGithubGateway } from '../github/gateway.js';
import { accountRows } from './accounts.js';
import { isInstallationControlEvent, numericId } from '../installations/archive.js';
import { verifiedOrigin } from '../onboarding/public-url.js';
import { safeShutdown } from '../maintenance/safe-shutdown.js';
import { WEBHOOK_PRUNE_BATCH_SIZE } from './webhook-processor.js';

export const DEFAULT_WEBHOOK_RECOVERY_ENABLED = true;
export const DEFAULT_WEBHOOK_RECOVERY_STARTUP_DELAY_MS = 15_000;
export const MAX_WEBHOOK_RECOVERY_STARTUP_DELAY_MS = 60 * 60_000;
export const DEFAULT_WEBHOOK_RECOVERY_INTERVAL_MS = 10 * 60_000;
export const MAX_WEBHOOK_RECOVERY_INTERVAL_MS = 24 * 60 * 60_000;
export const DEFAULT_WEBHOOK_RECOVERY_LOOKBACK_MS = 60 * 60_000;
/** GitHub retains App webhook deliveries for redelivery up to 3 days. */
export const MAX_WEBHOOK_RECOVERY_LOOKBACK_MS = 3 * 24 * 60 * 60_000;
/** Node.js `setTimeout` / `setInterval` 32-bit signed integer upper bound (values above wrap to 1 ms). */
export const MAX_NODE_TIMER_MS = 2_147_483_647;
/** Default per-account safety page cap (50 x 100 = 5,000 deliveries/sweep covers busy Apps at 3k-4k/hr in one pass). */
export const DEFAULT_WEBHOOK_RECOVERY_MAX_PAGES = 50;
export const MAX_WEBHOOK_RECOVERY_MAX_PAGES = 200;
export const DEFAULT_WEBHOOK_RECOVERY_MAX_REDELIVERIES = 50;
/** Per-sweep cap on `GET /app/hook/deliveries/{id}` detail lookups so wrong-URL blocks never exhaust app quota. */
export const DEFAULT_WEBHOOK_RECOVERY_MAX_DETAIL_INSPECTIONS = 100;
export const DEFAULT_WEBHOOK_RECOVERY_MAX_ATTEMPTS_PER_GUID = 3;
export const DEFAULT_WEBHOOK_RECOVERY_RETRY_COOLDOWN_MS = 10 * 60_000;
export const MAX_WEBHOOK_RECOVERY_RETRY_COOLDOWN_MS = 60 * 60_000;
export const WEBHOOK_RECOVERY_ATTEMPTS_RETENTION_DAYS = 7;

const WEBHOOK_RECOVERY_ADVISORY_LOCK = 'webhook_recovery:scan';
const DELIVERIES_PER_PAGE = 100;
const JWT_REFRESH_MS = 5 * 60_000;

/**
 * Security, organization, and membership control events that remain relevant even without a registered repository
 * binding (aligned with `revokeWebhookAuthority` / `markWebhookMemberCacheDirty` in `src/app/webhook.ts`).
 */
const PERMISSION_AND_ORG_CONTROL_EVENTS = new Set([
  'github_app_authorization',
  'organization',
  'member',
  'membership',
  'team',
]);

/** High-volume CI events whose non-`completed` intermediate transitions are skipped during failure recovery. */
const COMPLETED_ONLY_CI_EVENTS = new Set([
  'workflow_job',
  'check_run',
  'check_suite',
]);

export interface WebhookRecoveryEnvConfig {
  enabled: boolean;
  startupDelayMs: number;
  intervalMs: number;
  lookbackMs: number;
  maxPages: number;
}

export interface WebhookRecoveryOptions {
  apiUrl?: string;
  publicOrigin?: string;
  enabled?: boolean;
  startupDelayMs?: number;
  intervalMs?: number;
  lookbackMs?: number;
  maxPages?: number;
  maxRedeliveries?: number;
  maxDetailInspections?: number;
  maxAttemptsPerGuid?: number;
  retryCooldownMs?: number;
  now?: () => number;
  fetcher?: typeof fetch;
  pacingConfig?: GithubPacingConfig;
  log?: (line: string) => void;
}

export interface GithubAppHookDelivery {
  id: number | string;
  guid: string;
  delivered_at: string;
  redelivery?: boolean;
  status_code?: number | null;
  status?: string | null;
  event?: string | null;
  action?: string | null;
  installation_id?: number | string | null;
  repository_id?: number | string | null;
  /** Present on detail responses (`GET /app/hook/deliveries/{id}`) and optionally in stubs/list items. */
  url?: string | null;
}

export interface RecoveryCandidate {
  guid: string;
  /** Canonical positive decimal delivery ID string (up to signed 64-bit) for `POST /app/hook/deliveries/{delivery_id}/attempts`. */
  deliveryId: string;
  /** Earliest failed `delivered_at` timestamp (ms) for causal ordering (`issues.opened` before `issues.labeled`). */
  firstFailedAtMs: number;
  /** Latest failed `delivered_at` timestamp (ms) for this guid. */
  lastFailedAtMs: number;
  event: string;
  action: string;
  repositoryId: string | null;
  /** Optional target URL if already supplied on the list item; otherwise resolved via the detail endpoint. */
  url: string | null;
}

export interface CandidateSelectionResult {
  candidates: RecoveryCandidate[];
  discarded: number;
}

export interface WebhookRecoveryRunResult {
  skipped?: 'disabled' | 'stopped' | 'pausing' | 'running' | 'locked';
  accountsScanned: number;
  accountsSkippedUrl: number;
  accountsHitPageCap: number;
  pagesScanned: number;
  discardedRecords: number;
  candidatesFound: number;
  redelivered: number;
  skippedLocal: number;
  skippedCooldown: number;
  skippedMaxAttempts: number;
  skippedUrl: number;
  skippedBudget: number;
  rateLimitedAccounts: number;
  erroredAccounts: number;
}

function emptyResult(skipped?: WebhookRecoveryRunResult['skipped']): WebhookRecoveryRunResult {
  return {
    ...(skipped ? { skipped } : {}),
    accountsScanned: 0,
    accountsSkippedUrl: 0,
    accountsHitPageCap: 0,
    pagesScanned: 0,
    discardedRecords: 0,
    candidatesFound: 0,
    redelivered: 0,
    skippedLocal: 0,
    skippedCooldown: 0,
    skippedMaxAttempts: 0,
    skippedUrl: 0,
    skippedBudget: 0,
    rateLimitedAccounts: 0,
    erroredAccounts: 0,
  };
}

function parseBoolEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') return true;
  if (normalized === '0' || normalized === 'false') return false;
  throw new Error(`${name} must be 0, 1, true, or false, got ${JSON.stringify(raw)}`);
}

function parseBoundedIntEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  options: { min: number; max?: number; allowZero?: boolean },
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  const value = /^-?\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  }
  if (options.allowZero && value === 0) return 0;
  if (value < options.min || (options.max !== undefined && value > options.max)) {
    const bound = options.max !== undefined ? `${options.min}..${options.max}` : `>= ${options.min}`;
    const prefix = options.allowZero ? `0 or ${bound}` : bound;
    throw new Error(`${name} must be ${prefix}, got ${JSON.stringify(raw)}`);
  }
  return value;
}

/**
 * Parses control-plane environment configuration for automatic GitHub App webhook failure recovery:
 * - `BOT_WEBHOOK_RECOVERY_ENABLED` (default `1`; `0`/`false` disables startup & periodic scans)
 * - `BOT_WEBHOOK_RECOVERY_STARTUP_DELAY_MS` (default `15000`; `0`..`3600000`)
 * - `BOT_WEBHOOK_RECOVERY_INTERVAL_MS` (default `600000`; `0` disables periodic scans after startup, or `60000`..`86400000`)
 * - `BOT_WEBHOOK_RECOVERY_LOOKBACK_MS` (default `3600000`; `60000`..`259200000`, capped at GitHub's 3-day retention)
 * - `BOT_WEBHOOK_RECOVERY_MAX_PAGES` (default `50`; `1`..`200`, 100 deliveries/page safety cap with cross-sweep resume)
 */
export function webhookRecoveryConfigFromEnv(env: NodeJS.ProcessEnv = process.env): WebhookRecoveryEnvConfig {
  return {
    enabled: parseBoolEnv(env, 'BOT_WEBHOOK_RECOVERY_ENABLED', DEFAULT_WEBHOOK_RECOVERY_ENABLED),
    startupDelayMs: parseBoundedIntEnv(env, 'BOT_WEBHOOK_RECOVERY_STARTUP_DELAY_MS', DEFAULT_WEBHOOK_RECOVERY_STARTUP_DELAY_MS, {
      min: 0,
      max: MAX_WEBHOOK_RECOVERY_STARTUP_DELAY_MS,
    }),
    intervalMs: parseBoundedIntEnv(env, 'BOT_WEBHOOK_RECOVERY_INTERVAL_MS', DEFAULT_WEBHOOK_RECOVERY_INTERVAL_MS, {
      min: 60_000,
      max: MAX_WEBHOOK_RECOVERY_INTERVAL_MS,
      allowZero: true,
    }),
    lookbackMs: parseBoundedIntEnv(env, 'BOT_WEBHOOK_RECOVERY_LOOKBACK_MS', DEFAULT_WEBHOOK_RECOVERY_LOOKBACK_MS, {
      min: 60_000,
      max: MAX_WEBHOOK_RECOVERY_LOOKBACK_MS,
    }),
    maxPages: parseBoundedIntEnv(env, 'BOT_WEBHOOK_RECOVERY_MAX_PAGES', DEFAULT_WEBHOOK_RECOVERY_MAX_PAGES, {
      min: 1,
      max: MAX_WEBHOOK_RECOVERY_MAX_PAGES,
    }),
  };
}

/**
 * Exponential backoff cooldown between consecutive redelivery attempts for the same `(account_id, guid)`:
 * with default `baseCooldownMs = 10 min` and `maxAttempts = 3`, attempts are spaced at 0m -> +10m -> +30m,
 * avoiding rapid exhaustion of all retry attempts while an edge outage is still ongoing.
 */
export function retryCooldownForAttempt(attempts: number, baseCooldownMs: number): number {
  if (baseCooldownMs <= 0 || attempts <= 0) return 0;
  const factor = 2 ** Math.min(attempts - 1, 6);
  const cap = Math.max(baseCooldownMs, MAX_WEBHOOK_RECOVERY_RETRY_COOLDOWN_MS);
  return Math.min(cap, baseCooldownMs * factor);
}

/** True only for transient transport/upstream failures: missing/0 status_code or >= 500 (excludes 2xx/3xx/4xx). */
export function isTransientDeliveryFailure(statusCode: unknown): boolean {
  if (statusCode === null || statusCode === undefined || statusCode === '') return true;
  const code = typeof statusCode === 'number' ? statusCode : Number(statusCode);
  if (!Number.isFinite(code)) return true;
  return code === 0 || code >= 500;
}

/** True when a delivery received a 2xx success HTTP status code. */
export function isSuccessfulDeliveryStatus(statusCode: unknown): boolean {
  if (statusCode === null || statusCode === undefined || statusCode === '') return false;
  const code = typeof statusCode === 'number' ? statusCode : Number(statusCode);
  return Number.isFinite(code) && code >= 200 && code < 300;
}

/** True for events skipped at list-scan time: `ping` and non-`completed` `workflow_job` / `check_run` / `check_suite`. */
export function isWebhookNoiseDelivery(event: unknown, action: unknown): boolean {
  const normalizedEvent = typeof event === 'string' ? event.trim().toLowerCase() : '';
  if (!normalizedEvent || normalizedEvent === 'ping') return true;
  if (COMPLETED_ONLY_CI_EVENTS.has(normalizedEvent)) {
    const normalizedAction = typeof action === 'string' ? action.trim().toLowerCase() : '';
    return normalizedAction !== 'completed';
  }
  return false;
}

/** True for installation, organization, or authorization/membership control events that apply beyond registered repos. */
export function isWebhookControlEvent(event: unknown): boolean {
  const normalizedEvent = typeof event === 'string' ? event.trim().toLowerCase() : '';
  return isInstallationControlEvent(normalizedEvent) || PERMISSION_AND_ORG_CONTROL_EVENTS.has(normalizedEvent);
}

export type EndpointUrlMatchResult =
  | { ok: true; endpointId: string }
  | { ok: false; reason: 'missing_url' | 'invalid_url' | 'origin_mismatch' | 'endpoint_mismatch'; actualOrigin?: string };

/**
 * Detailed variant of `matchesInstanceEndpointUrl` that returns a sanitized mismatch reason for diagnostics
 * (never exposing endpoint secrets, query strings, or credentials).
 */
export function evaluateInstanceEndpointUrl(
  rawUrl: unknown,
  accountId: string,
  endpointIds: ReadonlySet<string>,
  expectedOrigin?: string,
): EndpointUrlMatchResult {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return { ok: false, reason: 'missing_url' };
  if (!accountId || endpointIds.size === 0) return { ok: false, reason: 'endpoint_mismatch' };
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { ok: false, reason: 'invalid_url' };
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return { ok: false, reason: 'invalid_url' };
  if (expectedOrigin) {
    let expected: URL;
    try {
      expected = new URL(expectedOrigin);
    } catch {
      return { ok: false, reason: 'origin_mismatch', actualOrigin: parsed.origin };
    }
    if (parsed.origin !== expected.origin) {
      return { ok: false, reason: 'origin_mismatch', actualOrigin: parsed.origin };
    }
  }
  const prefix = `/hooks/github/${accountId}/`;
  if (!parsed.pathname.startsWith(prefix)) {
    return { ok: false, reason: 'endpoint_mismatch', actualOrigin: parsed.origin };
  }
  const endpointId = parsed.pathname.slice(prefix.length);
  if (!endpointId || endpointId.includes('/') || !endpointIds.has(endpointId)) {
    return { ok: false, reason: 'endpoint_mismatch', actualOrigin: parsed.origin };
  }
  return { ok: true, endpointId };
}

/**
 * Verifies that a GitHub App webhook target URL belongs to one of this instance's configured endpoints for `accountId`
 * (matching `src/server.ts` route `/hooks/github/<account_id>/<endpoint_id>`), and when `expectedOrigin` is configured
 * also enforces exact `url.origin` equality to prevent cross-environment or legacy-URL redeliveries.
 */
export function matchesInstanceEndpointUrl(
  rawUrl: unknown,
  accountId: string,
  endpointIds: ReadonlySet<string>,
  expectedOrigin?: string,
): boolean {
  return evaluateInstanceEndpointUrl(rawUrl, accountId, endpointIds, expectedOrigin).ok;
}

/**
 * Extracts the next-page `cursor` parameter from a GitHub REST `Link` header (`rel="next"`), verifying that the target
 * link shares `apiUrl`'s origin and `/app/hook/deliveries` path so JWTs can never be redirected off-origin.
 */
export function parseNextDeliveryCursor(linkHeader: string | null | undefined, apiUrl = DEFAULT_GITHUB_API_URL): string | null {
  if (!linkHeader || typeof linkHeader !== 'string') return null;
  let base: URL;
  try {
    base = new URL((apiUrl || DEFAULT_GITHUB_API_URL).replace(/\/+$/, ''));
  } catch {
    return null;
  }
  const expectedPath = `${base.pathname.replace(/\/+$/, '')}/app/hook/deliveries`;
  const linkPattern = /<([^>]+)>\s*;\s*([^,]+)/g;
  for (const match of linkHeader.matchAll(linkPattern)) {
    const rawTarget = match[1]?.trim();
    const params = match[2] ?? '';
    if (!rawTarget || !/(?:^|;)\s*rel\s*=\s*"?next"?(?:\s*;|$)/i.test(params)) continue;
    let target: URL;
    try {
      target = new URL(rawTarget, base);
    } catch {
      continue;
    }
    if (target.origin !== base.origin) continue;
    if (target.pathname !== expectedPath) continue;
    const cursor = target.searchParams.get('cursor')?.trim();
    if (cursor) return cursor;
  }
  return null;
}

/** Maximum signed 64-bit integer stored by PostgreSQL `BIGINT` (`webhook_recovery_attempts.last_delivery_id`). */
export const MAX_PG_BIGINT_DELIVERY_ID = 9_223_372_036_854_775_807n;

const RAW_JSON_INTEGER_RE = /^-?(?:0|[1-9]\d*)$/;
const CANONICAL_POSITIVE_INT_RE = /^[1-9]\d{0,18}$/;

type JsonReviverContext = { source?: string };
type JsonParseWithContext = (
  text: string,
  reviver: (this: unknown, key: string, value: unknown, context?: JsonReviverContext) => unknown,
) => unknown;

/**
 * Parses a GitHub REST JSON response while preserving raw integer tokens outside JavaScript's IEEE-754 safe-integer
 * range (`|n| > Number.MAX_SAFE_INTEGER`) as exact base-10 strings via Node 22's `JSON.parse` reviver `context.source`.
 * Safe integers, floats, strings, booleans, nulls, arrays, and objects retain their standard JS types.
 */
export function parseGithubJsonPreservingLargeIds(text: string): unknown {
  return (JSON.parse as JsonParseWithContext)(text, (_key, value, context) => {
    if (
      typeof value === 'number'
      && !Number.isSafeInteger(value)
      && typeof context?.source === 'string'
      && RAW_JSON_INTEGER_RE.test(context.source)
    ) {
      return context.source;
    }
    return value;
  });
}

/**
 * Validates and normalizes a GitHub App webhook delivery ID to a canonical positive base-10 string within PostgreSQL
 * signed `BIGINT` range (`1..9223372036854775807`).
 *
 * - Safe positive JS `number` values (`1 <= v <= Number.MAX_SAFE_INTEGER`) are converted to `String(v)`.
 * - Already-corrupted unsafe JS `number` values (`!Number.isSafeInteger(v)`) are rejected fail-closed so rounded
 *   float64 IDs are never sent to GitHub detail or redelivery endpoints.
 * - Canonical positive decimal strings (`/^[1-9]\d{0,18}$/` and `<= 9223372036854775807n`) are returned verbatim.
 */
export function canonicalDeliveryId(raw: unknown): string | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 1 ? String(raw) : null;
  }
  if (typeof raw === 'string') {
    if (!CANONICAL_POSITIVE_INT_RE.test(raw)) return null;
    return BigInt(raw) <= MAX_PG_BIGINT_DELIVERY_ID ? raw : null;
  }
  return null;
}

/** Orders two canonical decimal ID strings numerically (`-1`, `0`, `1`) via `BigInt` without float64 precision loss. */
export function compareDecimalIds(a: string, b: string): number {
  const ba = BigInt(a);
  const bb = BigInt(b);
  return ba < bb ? -1 : ba > bb ? 1 : 0;
}

interface GuidGroup {
  guid: string;
  hasSuccess: boolean;
  latestAtMs: number;
  latestId: string;
  latestTransient: boolean;
  latestFailedId: string | null;
  latestFailedAtMs: number;
  earliestFailedAtMs: number;
  latestFailedUrl: string | null;
  hasFailureInWindow: boolean;
  event: string;
  action: string;
  repositoryId: string | null;
}

/**
 * Pure candidate selection over one account's scanned delivery pages, returning both the selected candidates and the
 * count of malformed/invalid-id records discarded so callers can log anomalies instead of dropping silently.
 */
export function selectRecoveryCandidatesWithStats(
  deliveries: readonly GithubAppHookDelivery[],
  options: {
    cutoffMs: number;
    registeredRepoIds: ReadonlySet<string>;
  },
): CandidateSelectionResult {
  const groups = new Map<string, GuidGroup>();
  let discarded = 0;

  for (const raw of deliveries) {
    if (!raw || typeof raw !== 'object') {
      discarded++;
      continue;
    }
    const guid = typeof raw.guid === 'string' ? raw.guid.trim() : '';
    const deliveryId = canonicalDeliveryId(raw.id);
    const deliveredAtMs = typeof raw.delivered_at === 'string' ? Date.parse(raw.delivered_at) : NaN;
    if (
      !guid
      || deliveryId === null
      || !Number.isFinite(deliveredAtMs)
      || (typeof raw.repository_id === 'number' && !Number.isSafeInteger(raw.repository_id))
    ) {
      discarded++;
      continue;
    }

    const succeeded = isSuccessfulDeliveryStatus(raw.status_code);
    const transient = !succeeded && isTransientDeliveryFailure(raw.status_code);
    const event = typeof raw.event === 'string' ? raw.event.trim().toLowerCase() : '';
    const action = typeof raw.action === 'string' ? raw.action.trim().toLowerCase() : '';
    const repoId = numericId(raw.repository_id);
    const itemUrl = typeof raw.url === 'string' && raw.url.trim() ? raw.url.trim() : null;

    let group = groups.get(guid);
    if (!group) {
      group = {
        guid,
        hasSuccess: succeeded,
        latestAtMs: deliveredAtMs,
        latestId: deliveryId,
        latestTransient: transient,
        latestFailedId: transient ? deliveryId : null,
        latestFailedAtMs: transient ? deliveredAtMs : -Infinity,
        earliestFailedAtMs: transient ? deliveredAtMs : Infinity,
        latestFailedUrl: transient ? itemUrl : null,
        hasFailureInWindow: transient && deliveredAtMs >= options.cutoffMs,
        event,
        action,
        repositoryId: repoId,
      };
      groups.set(guid, group);
      continue;
    }

    if (succeeded) group.hasSuccess = true;
    if (
      deliveredAtMs > group.latestAtMs
      || (deliveredAtMs === group.latestAtMs && compareDecimalIds(deliveryId, group.latestId) > 0)
    ) {
      group.latestAtMs = deliveredAtMs;
      group.latestId = deliveryId;
      group.latestTransient = transient;
      if (event) group.event = event;
      if (action || !group.action) group.action = action;
      if (repoId !== null) group.repositoryId = repoId;
    }
    if (transient) {
      if (deliveredAtMs >= options.cutoffMs) group.hasFailureInWindow = true;
      if (deliveredAtMs < group.earliestFailedAtMs) group.earliestFailedAtMs = deliveredAtMs;
      if (
        group.latestFailedId === null
        || deliveredAtMs > group.latestFailedAtMs
        || (deliveredAtMs === group.latestFailedAtMs && compareDecimalIds(deliveryId, group.latestFailedId) > 0)
      ) {
        group.latestFailedId = deliveryId;
        group.latestFailedAtMs = deliveredAtMs;
        group.latestFailedUrl = itemUrl;
      }
    }
  }

  const candidates: RecoveryCandidate[] = [];
  for (const group of groups.values()) {
    if (group.hasSuccess || !group.latestTransient || !group.hasFailureInWindow || group.latestFailedId === null) {
      continue;
    }
    if (isWebhookNoiseDelivery(group.event, group.action)) continue;
    if (group.repositoryId !== null && !isWebhookControlEvent(group.event) && !options.registeredRepoIds.has(group.repositoryId)) {
      continue;
    }
    candidates.push({
      guid: group.guid,
      deliveryId: group.latestFailedId,
      firstFailedAtMs: group.earliestFailedAtMs,
      lastFailedAtMs: group.latestFailedAtMs,
      event: group.event,
      action: group.action,
      repositoryId: group.repositoryId,
      url: group.latestFailedUrl,
    });
  }

  candidates.sort((a, b) => (a.firstFailedAtMs - b.firstFailedAtMs) || compareDecimalIds(a.deliveryId, b.deliveryId));
  return { candidates, discarded };
}

/**
 * Pure candidate selection over one account's scanned delivery pages:
 * - Groups all scanned records by `guid` (`X-GitHub-Delivery`).
 * - Excludes any `guid` that has at least one `2xx` delivery anywhere in the scanned pages.
 * - Excludes any `guid` whose latest delivery is non-transient (e.g. a later `3xx`/`4xx` explicit rejection).
 * - Requires at least one transient failure (`status_code` missing/`0`/`>= 500`) inside the lookback window (`>= cutoffMs`).
 * - Filters list-level noise (`ping`, non-`completed` `workflow_job` / `check_run` / `check_suite`).
 * - For non-control events carrying `repository_id`, keeps only repositories registered under this account.
 * - Orders candidates oldest-first by earliest failed `delivered_at` (tie-breaking on `deliveryId`) to preserve causal order.
 */
export function selectRecoveryCandidates(
  deliveries: readonly GithubAppHookDelivery[],
  options: {
    cutoffMs: number;
    registeredRepoIds: ReadonlySet<string>;
  },
): RecoveryCandidate[] {
  return selectRecoveryCandidatesWithStats(deliveries, options).candidates;
}

/** Removes old `webhook_recovery_attempts` rows in bounded batches using `webhook_recovery_attempts_last_attempt`. */
export async function pruneWebhookRecoveryAttempts(
  store: Store,
  before: Date | number,
  limit = WEBHOOK_PRUNE_BATCH_SIZE,
): Promise<number> {
  const cutoff = before instanceof Date ? before : new Date(before);
  const removed = await store.pg.sql`DELETE FROM webhook_recovery_attempts a USING (
      SELECT account_id, guid FROM webhook_recovery_attempts
      WHERE last_attempt_at < ${cutoff}
      ORDER BY last_attempt_at, account_id, guid
      LIMIT ${limit}
    ) old
    WHERE a.account_id = old.account_id
      AND a.guid = old.guid`;
  return removed.count;
}

/**
 * Automatic recovery of transiently failed GitHub App webhook deliveries missed during control-plane restarts,
 * upgrades, or edge/network outage windows (#566).
 *
 * Reuses the unified GitHub gateway (`storeGithubGateway`), `appJwt`, `appBucket`, `accountRows`, and existing
 * `deliveries` / `processed_deliveries` / `endpoints` / `repositories` tables. Redeliveries are triggered via
 * GitHub's official `POST /app/hook/deliveries/{delivery_id}/attempts` so all replayed events pass through normal
 * `acceptWebhook` HMAC verification, idempotent deduplication, and `webhook_inbox` scheduling.
 */
export class WebhookRecovery {
  private readonly apiUrl: string;
  private readonly publicOrigin?: string;
  private readonly enabled: boolean;
  private readonly startupDelayMs: number;
  private readonly intervalMs: number;
  private readonly lookbackMs: number;
  private readonly maxPages: number;
  private readonly maxRedeliveries: number;
  private readonly maxDetailInspections: number;
  private readonly maxAttemptsPerGuid: number;
  private readonly retryCooldownMs: number;
  private readonly now: () => number;
  private readonly fetcher?: typeof fetch;
  private readonly pacingConfig?: GithubPacingConfig;
  private readonly log: (line: string) => void;

  private readonly warnedUrlMismatch = new Map<string, string>();
  private startupTimer?: ReturnType<typeof setTimeout>;
  private intervalTimer?: ReturnType<typeof setInterval>;
  private activeRun: Promise<WebhookRecoveryRunResult> | null = null;
  private started = false;
  private stopped = false;

  constructor(private readonly store: Store, options: WebhookRecoveryOptions = {}) {
    this.apiUrl = (options.apiUrl || DEFAULT_GITHUB_API_URL).replace(/\/+$/, '');
    this.publicOrigin = options.publicOrigin?.trim() || undefined;
    this.enabled = options.enabled ?? DEFAULT_WEBHOOK_RECOVERY_ENABLED;
    this.startupDelayMs = Math.max(
      0,
      Math.min(MAX_NODE_TIMER_MS, Math.floor(options.startupDelayMs ?? DEFAULT_WEBHOOK_RECOVERY_STARTUP_DELAY_MS)),
    );
    this.intervalMs = Math.max(
      0,
      Math.min(MAX_NODE_TIMER_MS, Math.floor(options.intervalMs ?? DEFAULT_WEBHOOK_RECOVERY_INTERVAL_MS)),
    );
    this.lookbackMs = Math.max(
      1000,
      Math.min(MAX_WEBHOOK_RECOVERY_LOOKBACK_MS, Math.floor(options.lookbackMs ?? DEFAULT_WEBHOOK_RECOVERY_LOOKBACK_MS)),
    );
    this.maxPages = Math.max(
      1,
      Math.min(MAX_WEBHOOK_RECOVERY_MAX_PAGES, Math.floor(options.maxPages ?? DEFAULT_WEBHOOK_RECOVERY_MAX_PAGES)),
    );
    this.maxRedeliveries = Math.max(1, Math.floor(options.maxRedeliveries ?? DEFAULT_WEBHOOK_RECOVERY_MAX_REDELIVERIES));
    this.maxDetailInspections = Math.max(
      1,
      Math.floor(options.maxDetailInspections ?? DEFAULT_WEBHOOK_RECOVERY_MAX_DETAIL_INSPECTIONS),
    );
    this.maxAttemptsPerGuid = Math.max(1, Math.floor(options.maxAttemptsPerGuid ?? DEFAULT_WEBHOOK_RECOVERY_MAX_ATTEMPTS_PER_GUID));
    this.retryCooldownMs = Math.max(0, Math.floor(options.retryCooldownMs ?? DEFAULT_WEBHOOK_RECOVERY_RETRY_COOLDOWN_MS));
    this.now = options.now ?? (() => Date.now());
    this.fetcher = options.fetcher;
    this.pacingConfig = options.pacingConfig;
    this.log = options.log ?? (line => console.log(`[webhook-recovery] ${line}`));
  }

  /** Arms the post-startup recovery pass and periodic fallback sweep (no-op when disabled or already started). */
  start(): void {
    if (!this.enabled || this.started || this.stopped) return;
    this.started = true;
    const trigger = () => {
      if (this.stopped || this.store.isClosed) return;
      void this.runOnce().catch(error => {
        const reason = error instanceof Error ? error.message : String(error);
        this.log(`scan failed: ${reason}`);
      });
    };
    this.startupTimer = setTimeout(() => {
      this.startupTimer = undefined;
      trigger();
    }, this.startupDelayMs);
    this.startupTimer.unref?.();
    if (this.intervalMs > 0) {
      this.intervalTimer = setInterval(trigger, this.intervalMs);
      this.intervalTimer.unref?.();
    }
  }

  /** Stops all timers and waits for any in-flight recovery pass to finish cleanly before shutdown. */
  async close(): Promise<void> {
    this.stopped = true;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
    if (this.activeRun) {
      await this.activeRun.catch(() => {});
    }
  }

  /** Runs a single recovery sweep across all configured GitHub App accounts under a PostgreSQL advisory lock. */
  async runOnce(): Promise<WebhookRecoveryRunResult> {
    if (!this.enabled) return emptyResult('disabled');
    if (this.stopped || this.store.isClosed) return emptyResult('stopped');
    if (safeShutdown.pausing) return emptyResult('pausing');
    if (this.activeRun) return emptyResult('running');

    const run = this.executeWithLock().finally(() => {
      if (this.activeRun === run) this.activeRun = null;
    });
    this.activeRun = run;
    return run;
  }

  private isInterrupted(): boolean {
    return this.stopped || this.store.isClosed || safeShutdown.pausing;
  }

  private expectedOrigin(): string | undefined {
    return verifiedOrigin(this.store) || this.publicOrigin;
  }

  private logUrlMismatchOnce(accountId: string, key: string, detail: string): void {
    if (this.warnedUrlMismatch.get(accountId) === key) return;
    this.warnedUrlMismatch.set(accountId, key);
    this.log(`account ${accountId}: skipped webhook recovery (${detail})`);
  }

  private async executeWithLock(): Promise<WebhookRecoveryRunResult> {
    if (this.isInterrupted()) return emptyResult(this.stopped || this.store.isClosed ? 'stopped' : 'pausing');
    let reserved;
    try {
      reserved = await this.store.pg.pool.reserve();
    } catch (error) {
      if (this.isInterrupted()) return emptyResult('stopped');
      throw error;
    }
    let locked = false;
    try {
      const [lockRow] = await reserved<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_lock(hashtextextended(${WEBHOOK_RECOVERY_ADVISORY_LOCK}, 0)) AS acquired`;
      locked = Boolean(lockRow?.acquired);
      if (!locked) return emptyResult('locked');
      return await this.scanAllAccounts();
    } finally {
      if (locked) {
        await reserved`SELECT pg_advisory_unlock(hashtextextended(${WEBHOOK_RECOVERY_ADVISORY_LOCK}, 0))`.catch(() => {});
      }
      reserved.release();
    }
  }

  private async scanAllAccounts(): Promise<WebhookRecoveryRunResult> {
    const result = emptyResult();
    const accounts = await accountRows(this.store);
    const appAccounts = accounts.filter(account => account.type === 'github_app' && numericId(account.app_id));
    const budget = { redeliveries: this.maxRedeliveries, detailInspections: this.maxDetailInspections };

    for (const account of appAccounts) {
      if (this.isInterrupted() || budget.redeliveries <= 0) break;
      try {
        await this.scanAccount(account, budget, result);
      } catch (error) {
        result.erroredAccounts++;
        const reason = error instanceof Error ? error.message : String(error);
        this.log(`account ${String(account.id)}: scan failed (${reason})`);
      }
    }

    if (
      result.redelivered > 0
      || result.accountsHitPageCap > 0
      || result.discardedRecords > 0
      || result.rateLimitedAccounts > 0
      || result.erroredAccounts > 0
    ) {
      this.log(
        `sweep done: accounts=${result.accountsScanned} skipped_acct_url=${result.accountsSkippedUrl} `
        + `hit_page_cap=${result.accountsHitPageCap} pages=${result.pagesScanned} discarded=${result.discardedRecords} `
        + `candidates=${result.candidatesFound} redelivered=${result.redelivered} skipped_local=${result.skippedLocal} `
        + `skipped_cooldown=${result.skippedCooldown} skipped_max=${result.skippedMaxAttempts} skipped_url=${result.skippedUrl} `
        + `skipped_budget=${result.skippedBudget} rate_limited=${result.rateLimitedAccounts} errors=${result.erroredAccounts}`,
      );
    }
    return result;
  }

  private async scanAccount(
    account: Row,
    budget: { redeliveries: number; detailInspections: number },
    result: WebhookRecoveryRunResult,
  ): Promise<void> {
    const accountId = String(account.id);
    const appId = String(account.app_id);

    let privateKey = '';
    try {
      const secrets = this.store.secrets.open(account.credentials, `account:${accountId}`);
      privateKey = typeof secrets.private_key === 'string' ? secrets.private_key : '';
    } catch {
      result.erroredAccounts++;
      this.log(`account ${accountId}: unable to open sealed credentials; skipping`);
      return;
    }
    if (!privateKey) return;

    const endpointRows = await this.store.pg.sql<{ id: string }[]>`
      SELECT id FROM endpoints WHERE account_id = ${accountId} ORDER BY created_at, id`;
    const endpointIds = new Set(endpointRows.map(row => String(row.id)));
    if (endpointIds.size === 0) return;

    const expectedOrigin = this.expectedOrigin();
    const bucket = appBucket(accountId);
    let jwt = '';
    let jwtAt = 0;
    const getJwt = (): string => {
      const now = this.now();
      if (!jwt || now - jwtAt >= JWT_REFRESH_MS) {
        jwt = appJwt(appId, privateKey);
        jwtAt = now;
      }
      return jwt;
    };

    result.accountsScanned++;

    // Pre-check current App webhook URL: GitHub always redelivers to the App's currently configured hook URL, so if
    // the App no longer points at one of this instance's endpoints (or points to another origin), skip the whole account.
    const configCheck = await this.gatewayJson('GET', '/app/hook/config', getJwt, bucket);
    if (configCheck.kind === 'rate_limited') {
      result.rateLimitedAccounts++;
      return;
    }
    if (configCheck.kind === 'network_error') {
      result.erroredAccounts++;
      return;
    }
    if (configCheck.kind === 'http_error') {
      if (configCheck.status !== 404) {
        result.erroredAccounts++;
        this.log(`account ${accountId}: GET /app/hook/config returned HTTP ${configCheck.status}`);
      } else {
        result.accountsSkippedUrl++;
        this.logUrlMismatchOnce(accountId, 'config_404', 'GET /app/hook/config returned HTTP 404');
      }
      return;
    }
    const configuredUrl = configCheck.body && typeof configCheck.body === 'object'
      ? (configCheck.body as Record<string, unknown>).url
      : undefined;
    const configMatch = evaluateInstanceEndpointUrl(configuredUrl, accountId, endpointIds, expectedOrigin);
    if (!configMatch.ok) {
      result.accountsSkippedUrl++;
      const detail = configMatch.reason === 'origin_mismatch'
        ? `hook config origin mismatch (expected=${expectedOrigin ?? 'any'}, actual=${configMatch.actualOrigin ?? 'invalid'})`
        : `hook config URL ${configMatch.reason}`;
      this.logUrlMismatchOnce(accountId, `${configMatch.reason}:${configMatch.actualOrigin ?? ''}:${expectedOrigin ?? ''}`, detail);
      return;
    }
    this.warnedUrlMismatch.delete(accountId);

    const nowMs = this.now();
    const retentionFloorMs = nowMs - MAX_WEBHOOK_RECOVERY_LOOKBACK_MS;
    const savedState = await this.loadScanState(accountId);
    const hadSavedState = savedState !== null;
    let resumeCursor: string | null = null;
    let cutoffMs = nowMs - this.lookbackMs;
    if (savedState && savedState.resumeCutoffAtMs !== null) {
      if (savedState.resumeCutoffAtMs >= retentionFloorMs) {
        // `resumeCursor === null` with a persisted `resumeCutoffAtMs` means a previous fresh-head scan deferred
        // candidates due to redelivery/detail budget; restart from head while pinning the original lookback cutoff.
        resumeCursor = savedState.resumeCursor;
        cutoffMs = savedState.resumeCutoffAtMs;
      } else {
        // Previous continuation window aged past GitHub's 3-day redelivery retention; reset to a fresh head scan.
        await this.clearScanState(accountId);
      }
    }

    const pageScan = await this.fetchDeliveryPages(accountId, getJwt, bucket, {
      startCursor: resumeCursor,
      cutoffMs,
      result,
    });
    if (pageScan.aborted) return;

    let accountSkippedBudget = 0;
    let deliveryLoopAborted = false;
    if (pageScan.deliveries.length > 0 && !this.isInterrupted()) {
      const repoRows = await this.store.pg.sql<{ id: string }[]>`
        SELECT id FROM repositories WHERE account_id = ${accountId}`;
      const registeredRepoIds = new Set(repoRows.map(row => String(row.id)));

      const selection = selectRecoveryCandidatesWithStats(pageScan.deliveries, { cutoffMs, registeredRepoIds });
      if (selection.discarded > 0) {
        result.discardedRecords += selection.discarded;
        this.log(`account ${accountId}: discarded ${selection.discarded} malformed or invalid-id delivery record(s)`);
      }

      const candidates = selection.candidates;
      result.candidatesFound += candidates.length;
      if (candidates.length > 0 && !this.isInterrupted()) {
        const candidateGuids = candidates.map(c => c.guid);
        const localGuids = await this.findLocalDeliveredGuids(accountId, endpointIds, candidates, cutoffMs);
        const attemptMap = await this.loadRecoveryAttempts(accountId, candidateGuids);

        for (const candidate of candidates) {
          if (this.isInterrupted()) break;
          if (localGuids.has(candidate.guid)) {
            result.skippedLocal++;
            continue;
          }
          const attempt = attemptMap.get(candidate.guid);
          if (attempt) {
            // A delivery already verified to target another environment/endpoint never changes its historical URL;
            // skip immediately with zero GitHub detail GETs unless a newer delivery_id arrived for this guid.
            if (attempt.skipReason === 'url_mismatch' && attempt.lastDeliveryId === candidate.deliveryId) {
              result.skippedUrl++;
              continue;
            }
            if (attempt.attempts >= this.maxAttemptsPerGuid) {
              result.skippedMaxAttempts++;
              continue;
            }
            const requiredCooldownMs = retryCooldownForAttempt(attempt.attempts, this.retryCooldownMs);
            if (attempt.attempts > 0 && this.now() - attempt.lastAttemptAtMs < requiredCooldownMs) {
              result.skippedCooldown++;
              continue;
            }
          }
          if (budget.redeliveries <= 0) {
            result.skippedBudget++;
            accountSkippedBudget++;
            continue;
          }

          // Verify the failed delivery's original target URL matches this instance & account (protects against replaying
          // pre-cutover failures from another environment or deleted endpoint). Detail GETs are strictly budgeted and
          // URL-mismatch verdicts are persisted so large old-origin backlogs make monotonic progress without livelock.
          let targetUrl = candidate.url;
          if (!targetUrl) {
            if (budget.detailInspections <= 0) {
              result.skippedBudget++;
              accountSkippedBudget++;
              continue;
            }
            budget.detailInspections--;
            const detail = await this.gatewayJson('GET', `/app/hook/deliveries/${candidate.deliveryId}`, getJwt, bucket);
            if (detail.kind === 'rate_limited') {
              result.rateLimitedAccounts++;
              deliveryLoopAborted = true;
              break;
            }
            if (detail.kind === 'network_error') {
              result.erroredAccounts++;
              deliveryLoopAborted = true;
              break;
            }
            if (detail.kind === 'http_error') {
              // 404/422 means the delivery cannot be inspected or is gone; fail-closed and persist skip for this id.
              if (detail.status >= 500) {
                result.erroredAccounts++;
                deliveryLoopAborted = true;
                break;
              }
              await this.recordUrlMismatchSkip(accountId, candidate.guid, candidate.deliveryId, this.now());
              result.skippedUrl++;
              continue;
            }
            const detailUrl = detail.body && typeof detail.body === 'object'
              ? (detail.body as Record<string, unknown>).url
              : undefined;
            targetUrl = typeof detailUrl === 'string' && detailUrl.trim() ? detailUrl.trim() : null;
          }
          if (!matchesInstanceEndpointUrl(targetUrl, accountId, endpointIds, expectedOrigin)) {
            await this.recordUrlMismatchSkip(accountId, candidate.guid, candidate.deliveryId, this.now());
            result.skippedUrl++;
            continue;
          }

          const redeliver = await this.gatewayJson('POST', `/app/hook/deliveries/${candidate.deliveryId}/attempts`, getJwt, bucket);
          if (redeliver.kind === 'rate_limited') {
            result.rateLimitedAccounts++;
            deliveryLoopAborted = true;
            break;
          }
          if (redeliver.kind === 'network_error') {
            result.erroredAccounts++;
            deliveryLoopAborted = true;
            break;
          }
          if (redeliver.kind === 'http_error') {
            if (redeliver.status >= 500) {
              result.erroredAccounts++;
              deliveryLoopAborted = true;
              break;
            }
            // Non-rate-limit 4xx (e.g. 422 expired/unredeliverable, 404, 400): record attempt so it cools down and caps out.
            await this.recordAttempt(accountId, candidate.guid, candidate.deliveryId, this.now());
            budget.redeliveries--;
            this.log(`account ${accountId}: redeliver delivery ${candidate.deliveryId} (${candidate.event}) returned HTTP ${redeliver.status}`);
            continue;
          }

          await this.recordAttempt(accountId, candidate.guid, candidate.deliveryId, this.now());
          budget.redeliveries--;
          result.redelivered++;
        }
      }
    }

    // Persist or clear scan continuation state so busy Apps that exceed `maxPages` before reaching `cutoffMs` resume
    // through older unscanned pages on the next sweep, while any chunk with budget-deferred candidates (including a
    // fresh head chunk where `effectiveStartCursor === null`) stays restartable at the original cutoff instead of
    // skipping ahead to `nextCursor`.
    if (!this.isInterrupted() && !deliveryLoopAborted) {
      if (accountSkippedBudget > 0) {
        if (pageScan.hitPageCap) result.accountsHitPageCap++;
        await this.saveScanState(accountId, pageScan.effectiveStartCursor, cutoffMs, this.now());
      } else if (pageScan.hitPageCap && pageScan.nextCursor) {
        result.accountsHitPageCap++;
        const oldestIso = pageScan.oldestDeliveredAtMs !== null ? new Date(pageScan.oldestDeliveredAtMs).toISOString() : 'unknown';
        const cutoffIso = new Date(cutoffMs).toISOString();
        this.log(
          `account ${accountId}: reached max_pages=${this.maxPages} before lookback cutoff `
          + `(oldest_scanned=${oldestIso}, cutoff=${cutoffIso}); saved cursor to continue older deliveries on next sweep`,
        );
        await this.saveScanState(accountId, pageScan.nextCursor, cutoffMs, this.now());
      } else if (hadSavedState) {
        await this.clearScanState(accountId);
      }
    }
  }

  private async fetchDeliveryPages(
    accountId: string,
    getJwt: () => string,
    bucket: Bucket,
    options: { startCursor: string | null; cutoffMs: number; result: WebhookRecoveryRunResult },
  ): Promise<{
    aborted: boolean;
    deliveries: GithubAppHookDelivery[];
    hitPageCap: boolean;
    nextCursor: string | null;
    oldestDeliveredAtMs: number | null;
    effectiveStartCursor: string | null;
  }> {
    const deliveries: GithubAppHookDelivery[] = [];
    const seenCursors = new Set<string>();
    let effectiveStartCursor = options.startCursor;
    let cursor = options.startCursor;
    let hitPageCap = false;
    let nextCursorOut: string | null = null;
    let oldestDeliveredAtMs: number | null = null;

    for (let page = 0; page < this.maxPages; page++) {
      if (this.isInterrupted()) {
        return { aborted: true, deliveries, hitPageCap: false, nextCursor: null, oldestDeliveredAtMs, effectiveStartCursor };
      }
      const path = cursor
        ? `/app/hook/deliveries?per_page=${DELIVERIES_PER_PAGE}&cursor=${encodeURIComponent(cursor)}`
        : `/app/hook/deliveries?per_page=${DELIVERIES_PER_PAGE}`;
      let pageResult = await this.gatewayJson('GET', path, getJwt, bucket);

      // If a persisted continuation cursor expired/became invalid on GitHub, clear it and fall back to a head scan.
      if (page === 0 && cursor !== null && pageResult.kind === 'http_error' && (pageResult.status === 400 || pageResult.status === 404 || pageResult.status === 422)) {
        this.log(`account ${accountId}: saved resume cursor rejected with HTTP ${pageResult.status}; resetting to head scan`);
        await this.clearScanState(accountId);
        cursor = null;
        effectiveStartCursor = null;
        pageResult = await this.gatewayJson('GET', `/app/hook/deliveries?per_page=${DELIVERIES_PER_PAGE}`, getJwt, bucket);
      }

      if (pageResult.kind === 'rate_limited') {
        options.result.rateLimitedAccounts++;
        return { aborted: true, deliveries, hitPageCap: false, nextCursor: null, oldestDeliveredAtMs, effectiveStartCursor };
      }
      if (pageResult.kind === 'network_error') {
        options.result.erroredAccounts++;
        return { aborted: true, deliveries, hitPageCap: false, nextCursor: null, oldestDeliveredAtMs, effectiveStartCursor };
      }
      if (pageResult.kind === 'http_error') {
        options.result.erroredAccounts++;
        this.log(`account ${accountId}: GET /app/hook/deliveries returned HTTP ${pageResult.status}`);
        return { aborted: true, deliveries, hitPageCap: false, nextCursor: null, oldestDeliveredAtMs, effectiveStartCursor };
      }
      options.result.pagesScanned++;

      if (!Array.isArray(pageResult.body) || pageResult.body.length === 0) break;
      let reachedCutoff = false;
      for (const item of pageResult.body) {
        if (!item || typeof item !== 'object') {
          deliveries.push(item as GithubAppHookDelivery);
          continue;
        }
        const delivery = item as GithubAppHookDelivery;
        deliveries.push(delivery);
        const ts = typeof delivery.delivered_at === 'string' ? Date.parse(delivery.delivered_at) : NaN;
        if (Number.isFinite(ts)) {
          if (oldestDeliveredAtMs === null || ts < oldestDeliveredAtMs) oldestDeliveredAtMs = ts;
          if (ts < options.cutoffMs) reachedCutoff = true;
        }
      }
      if (reachedCutoff) break;

      const nextCursor = parseNextDeliveryCursor(pageResult.headers.get('link'), this.apiUrl);
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      if (page + 1 >= this.maxPages) {
        hitPageCap = true;
        nextCursorOut = nextCursor;
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return { aborted: false, deliveries, hitPageCap, nextCursor: nextCursorOut, oldestDeliveredAtMs, effectiveStartCursor };
  }

  private async gatewayJson(
    method: 'GET' | 'POST',
    path: string,
    getJwt: () => string,
    bucket: Bucket,
  ): Promise<
    | { kind: 'ok'; status: number; headers: Headers; body: unknown }
    | { kind: 'http_error'; status: number; headers: Headers }
    | { kind: 'rate_limited' }
    | { kind: 'network_error' }
  > {
    try {
      const { response, rateLimited } = await storeGithubGateway(this.store).request({
        apiUrl: this.apiUrl,
        method,
        path,
        token: getJwt(),
        bucket,
        timeoutMs: 30_000,
        priority: 'background',
        checkBlocked: true,
        observeRateLimit: true,
        recordRefusal: true,
        fetcher: this.fetcher,
        pacingConfig: this.pacingConfig,
      });
      if (rateLimited) {
        await response.body?.cancel().catch(() => {});
        return { kind: 'rate_limited' };
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { kind: 'http_error', status: response.status, headers: response.headers };
      }
      const text = await response.text().catch(() => '');
      if (!text.trim()) {
        return { kind: 'ok', status: response.status, headers: response.headers, body: null };
      }
      try {
        return {
          kind: 'ok',
          status: response.status,
          headers: response.headers,
          body: parseGithubJsonPreservingLargeIds(text),
        };
      } catch {
        return { kind: 'http_error', status: 502, headers: response.headers };
      }
    } catch (error) {
      if (error instanceof GithubPacerDeferredError || error instanceof GithubPacerBlockedError) {
        return { kind: 'rate_limited' };
      }
      if (error instanceof GithubGatewayNetworkError) {
        return { kind: 'network_error' };
      }
      throw error;
    }
  }

  private async findLocalDeliveredGuids(
    accountId: string,
    endpointIds: ReadonlySet<string>,
    candidates: readonly RecoveryCandidate[],
    cutoffMs: number,
  ): Promise<Set<string>> {
    const found = new Set<string>();
    if (candidates.length === 0) return found;

    const allGuids = candidates.map(c => c.guid);
    const endpointIdList = [...endpointIds];

    // Fast PK lookup on `processed_deliveries(account_id, endpoint_id, delivery_id)` (7-day retention).
    const processedRows = await this.store.pg.sql<{ delivery_id: string }[]>`
      SELECT DISTINCT delivery_id
      FROM processed_deliveries
      WHERE account_id = ${accountId}
        AND endpoint_id = ANY(${endpointIdList}::text[])
        AND delivery_id = ANY(${allGuids}::text[])`;
    for (const row of processedRows) found.add(String(row.delivery_id));

    const remaining = candidates.filter(c => !found.has(c.guid));
    if (remaining.length === 0) return found;

    const remainingGuids = remaining.map(c => c.guid);
    const repoIds = [...new Set(remaining.map(c => c.repositoryId).filter((id): id is string => id !== null))];

    // Indexed lookup on `deliveries(repository_id, delivery_id)` covers accepted rows regardless of age.
    if (repoIds.length > 0) {
      const repoDeliveryRows = await this.store.pg.sql<{ delivery_id: string }[]>`
        SELECT DISTINCT delivery_id
        FROM deliveries
        WHERE account_id = ${accountId}
          AND status = 'accepted'
          AND repository_id = ANY(${repoIds}::text[])
          AND delivery_id = ANY(${remainingGuids}::text[])`;
      for (const row of repoDeliveryRows) found.add(String(row.delivery_id));
    }

    const stillRemaining = remaining.filter(c => !found.has(c.guid));
    if (stillRemaining.length === 0) return found;

    // Time-bounded indexed lookup on `deliveries(received_at, id)` covers repository_id IS NULL (e.g. control events)
    // and any accepted delivery recorded directly in `deliveries` without scanning historical partitions.
    let earliestMs = cutoffMs;
    for (const c of stillRemaining) {
      if (c.firstFailedAtMs < earliestMs) earliestMs = c.firstFailedAtMs;
    }
    const receivedFloor = new Date(earliestMs - 10 * 60_000);
    const timeBoundedRows = await this.store.pg.sql<{ delivery_id: string }[]>`
      SELECT DISTINCT delivery_id
      FROM deliveries
      WHERE account_id = ${accountId}
        AND status = 'accepted'
        AND received_at >= ${receivedFloor}
        AND delivery_id = ANY(${stillRemaining.map(c => c.guid)}::text[])`;
    for (const row of timeBoundedRows) found.add(String(row.delivery_id));

    return found;
  }

  private async loadScanState(accountId: string): Promise<{ resumeCursor: string | null; resumeCutoffAtMs: number | null } | null> {
    const [row] = await this.store.pg.sql<{ resume_cursor: string | null; resume_cutoff_at: Date | string | null }[]>`
      SELECT resume_cursor, resume_cutoff_at
      FROM webhook_recovery_state
      WHERE account_id = ${accountId}`;
    if (!row) return null;
    const cursor = typeof row.resume_cursor === 'string' && row.resume_cursor.trim() ? row.resume_cursor.trim() : null;
    const ts = row.resume_cutoff_at instanceof Date
      ? row.resume_cutoff_at.getTime()
      : row.resume_cutoff_at
        ? Date.parse(String(row.resume_cutoff_at))
        : NaN;
    return { resumeCursor: cursor, resumeCutoffAtMs: Number.isFinite(ts) ? ts : null };
  }

  private async saveScanState(accountId: string, resumeCursor: string | null, cutoffMs: number, nowMs: number): Promise<void> {
    await this.store.pg.sql`
      INSERT INTO webhook_recovery_state (account_id, resume_cursor, resume_cutoff_at, updated_at)
      VALUES (${accountId}, ${resumeCursor}, ${new Date(cutoffMs)}, ${new Date(nowMs)})
      ON CONFLICT (account_id) DO UPDATE SET
        resume_cursor = excluded.resume_cursor,
        resume_cutoff_at = excluded.resume_cutoff_at,
        updated_at = excluded.updated_at`;
  }

  private async clearScanState(accountId: string): Promise<void> {
    await this.store.pg.sql`DELETE FROM webhook_recovery_state WHERE account_id = ${accountId}`;
  }

  private async loadRecoveryAttempts(
    accountId: string,
    guids: readonly string[],
  ): Promise<Map<string, { attempts: number; lastAttemptAtMs: number; lastDeliveryId: string | null; skipReason: string | null }>> {
    const map = new Map<string, { attempts: number; lastAttemptAtMs: number; lastDeliveryId: string | null; skipReason: string | null }>();
    if (guids.length === 0) return map;
    const rows = await this.store.pg.sql<{
      guid: string;
      attempts: number;
      last_attempt_at: Date | string;
      last_delivery_id: string | null;
      skip_reason: string | null;
    }[]>`
      SELECT guid, attempts, last_attempt_at, last_delivery_id::text AS last_delivery_id, skip_reason
      FROM webhook_recovery_attempts
      WHERE account_id = ${accountId}
        AND guid = ANY(${guids}::text[])`;
    for (const row of rows) {
      const ts = row.last_attempt_at instanceof Date
        ? row.last_attempt_at.getTime()
        : Date.parse(String(row.last_attempt_at));
      map.set(String(row.guid), {
        attempts: Number(row.attempts ?? 0),
        lastAttemptAtMs: Number.isFinite(ts) ? ts : 0,
        lastDeliveryId: row.last_delivery_id == null ? null : canonicalDeliveryId(String(row.last_delivery_id)),
        skipReason: row.skip_reason == null ? null : String(row.skip_reason),
      });
    }
    return map;
  }

  private async recordAttempt(accountId: string, guid: string, deliveryId: string, nowMs: number): Promise<void> {
    const at = new Date(nowMs);
    await this.store.pg.sql`
      INSERT INTO webhook_recovery_attempts (account_id, guid, last_delivery_id, attempts, skip_reason, last_attempt_at)
      VALUES (${accountId}, ${guid}, ${deliveryId}::bigint, 1, NULL, ${at})
      ON CONFLICT (account_id, guid) DO UPDATE SET
        last_delivery_id = excluded.last_delivery_id,
        attempts = webhook_recovery_attempts.attempts + 1,
        skip_reason = NULL,
        last_attempt_at = excluded.last_attempt_at`;
  }

  private async recordUrlMismatchSkip(accountId: string, guid: string, deliveryId: string, nowMs: number): Promise<void> {
    const at = new Date(nowMs);
    await this.store.pg.sql`
      INSERT INTO webhook_recovery_attempts (account_id, guid, last_delivery_id, attempts, skip_reason, last_attempt_at)
      VALUES (${accountId}, ${guid}, ${deliveryId}::bigint, 0, 'url_mismatch', ${at})
      ON CONFLICT (account_id, guid) DO UPDATE SET
        last_delivery_id = excluded.last_delivery_id,
        skip_reason = 'url_mismatch',
        last_attempt_at = excluded.last_attempt_at`;
  }
}
