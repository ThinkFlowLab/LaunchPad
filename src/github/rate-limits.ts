import type { Store } from '../storage/database.js';
import { storeGithubPacer } from './pacer.js';

// GitHub limits requests per credential and per hour-long window: an App's own JWT, each installation (one organization or
// user; its tokens are shared by everything working there, task agents included) and a bot account's user. Every response
// reports the window it counts against: the limit, what is left and when it resets. The latest report is kept per bucket
// and resource, so a task waits for the window to reset instead of sending into it, and the global settings show it.
export interface Bucket { key: string, kind: 'app' | 'installation' | 'user' | 'oauth' | 'anonymous', account_id: string, installation_id?: string | null, owner?: string | null }
export const appBucket = (accountId: string): Bucket => ({ key: 'app:' + accountId, kind: 'app', account_id: accountId });
// A Token account's requests count against its GitHub user, shared with every other token of that user; owner is the login.
export const userBucket = (accountId: string, login?: string | null): Bucket => ({ key: 'user:' + accountId, kind: 'user', account_id: accountId, owner: login || null });
export const installationBucket = (accountId: string, installationId: string, owner?: string | null): Bucket =>
  ({ key: 'installation:' + installationId, kind: 'installation', account_id: accountId, installation_id: installationId, owner: owner || null });
export const oauthBucket = (clientId?: string | null): Bucket =>
  ({ key: 'oauth:' + (clientId || 'default'), kind: 'oauth', account_id: '__oauth__', owner: clientId || null });
export const anonymousBucket = (): Bucket =>
  ({ key: 'anonymous:global', kind: 'anonymous', account_id: '__anonymous__', owner: null });
// The windows shown; GitHub reports others (code scanning uploads, manifests) that the bot does not use.
export const shownResources = ['core', 'graphql', 'search'];

interface Window { quota: number, remaining: number, used: number, reset_at: number | null }
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value
  : typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : null;
// GitHub sends Retry-After as either integer seconds or an HTTP-date (RFC 9110).
export function parseRetryAfterMs(raw: string | null, now = Date.now()): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d{1,15}$/.test(trimmed)) return Number(trimmed) * 1000;
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) return Math.max(0, parsed - now);
  return null;
}
// Tracks consecutive silent secondary rate-limit refusals per (store, bucket, resource) so bucket-wide cooldowns back
// off exponentially (1m -> 2m -> 4m -> 8m -> 15m) per GitHub's secondary rate-limit guidance, resetting on any 2xx/3xx.
const secondaryStrikesByStore = new WeakMap<Store, Map<string, number>>();
function secondaryStrikes(store: Store): Map<string, number> {
  let map = secondaryStrikesByStore.get(store);
  if (!map) { map = new Map(); secondaryStrikesByStore.set(store, map); }
  return map;
}
export function clearSecondaryStrikes(store: Store, bucket: Bucket, resource = 'core'): void {
  secondaryStrikesByStore.get(store)?.delete(`${bucket.key}:${resource}`);
}
// Every GitHub response reports its window, mostly with the same numbers; one upsert and commit per response cost minutes a
// day under IO pressure (#1401). A report is stored when it changes what readers act on: a new window or quota, the window
// running out or coming back (blockedUntil), the bucket's names, or remaining moving by a step (1% of the quota). Otherwise
// it is stored once the stored one is older than refreshMs, so the console's numbers stay that fresh while requests flow.
const refreshMs = 30_000;
function unchanged(row: any, bucket: Bucket, window: Window, now: number): boolean {
  if (!row || row.quota === null || row.quota !== window.quota || row.reset_at !== window.reset_at) return false;
  if ((row.remaining === 0) !== (window.remaining === 0) || Math.abs(row.remaining - window.remaining) >= Math.max(1, Math.ceil(window.quota / 100))) return false;
  if (row.kind !== bucket.kind || row.account_id !== bucket.account_id || bucket.installation_id && row.installation_id !== bucket.installation_id || bucket.owner && row.owner !== bucket.owner) return false;
  return now - Date.parse(row.observed_at) < refreshMs;
}
export async function record(store: Store, bucket: Bucket, resource: string, window: Window, now = Date.now()): Promise<void> {
  resource = resource.slice(0, 40);
  // Rate-limit reports must survive rollback of the transaction that made the request.
  const sql = store.pg.inTransaction ? store.pg.independentSql : store.pg.pool;
  const [row] = await sql`SELECT kind,account_id,installation_id,owner,quota,remaining,reset_at,observed_at
    FROM github_rate_limits WHERE bucket=${bucket.key} AND resource=${resource}`;
  if (unchanged(row, bucket, window, now)) return;
  // Arrival order is unreliable. In one window, consumed quota can only move forward and exhaustion stays latched.
  await sql`INSERT INTO github_rate_limits AS current
    (bucket,resource,kind,account_id,installation_id,owner,quota,remaining,used,reset_at,observed_at)
    VALUES (${bucket.key},${resource},${bucket.kind},${bucket.account_id},${bucket.installation_id || null},${bucket.owner || null},
      ${window.quota},${window.remaining},${window.used},${window.reset_at},${new Date(now).toISOString()})
    ON CONFLICT (bucket, resource) DO UPDATE SET kind=excluded.kind,account_id=excluded.account_id,
      installation_id=coalesce(excluded.installation_id,current.installation_id),owner=coalesce(excluded.owner,current.owner),
      quota=excluded.quota,remaining=excluded.remaining,used=excluded.used,reset_at=excluded.reset_at,
      observed_at=greatest(current.observed_at,excluded.observed_at)
    WHERE excluded.reset_at > current.reset_at OR (current.reset_at IS NULL AND excluded.reset_at IS NOT NULL)
      OR (excluded.reset_at IS NOT DISTINCT FROM current.reset_at
        AND excluded.used >= coalesce(current.used,0)
        AND (current.remaining IS DISTINCT FROM 0 OR excluded.remaining=0)
        AND (current.quota IS DISTINCT FROM excluded.quota OR current.remaining IS NULL OR excluded.remaining<=current.remaining))`;
}
// The window a response reports in its x-ratelimit-* headers; a response without them changes nothing. A 401 means the
// credential was not accepted, and its headers describe the anonymous window, not the bucket's.
export async function observe(store: Store, bucket: Bucket, headers: Headers, status = 200, clearStrikes = true, now = Date.now()): Promise<void> {
  if (status === 401) return;
  const resource = (headers.get('x-ratelimit-resource') || 'core').slice(0, 40);
  if (clearStrikes && status >= 200 && status < 400) clearSecondaryStrikes(store, bucket, resource);
  const quota = count(headers.get('x-ratelimit-limit')), remaining = count(headers.get('x-ratelimit-remaining')), reset = count(headers.get('x-ratelimit-reset'));
  if (quota === null || remaining === null) return;
  await record(store, bucket, resource, { quota, remaining, used: count(headers.get('x-ratelimit-used')) ?? quota - remaining, reset_at: reset === null ? null : reset * 1000 }, now);
}
// The windows GET /rate_limit lists (that request is not counted against them).
export async function observeAll(store: Store, bucket: Bucket, body: any): Promise<void> {
  for (const resource of shownResources) {
    const value = body?.resources?.[resource], quota = count(value?.limit), remaining = count(value?.remaining), reset = count(value?.reset);
    if (quota !== null && remaining !== null) await record(store, bucket, resource, { quota, remaining, used: count(value?.used) ?? quota - remaining, reset_at: reset === null ? null : reset * 1000 });
  }
}
// A refused request: the bucket waits until the window resets when it is used up, otherwise (a secondary limit, for
// requests sent too fast) for as long as GitHub asks. Returns when requests may be sent again, and whether GitHub said
// so: without Retry-After or a reset the bucket pauses a minute, and the task that was refused backs off on its own.
// resource is the window the request counts against when GitHub's answer does not name it (REST core, or graphql).
export async function refused(store: Store, bucket: Bucket | undefined, headers: Headers, now = Date.now(), resource = 'core'): Promise<{ until: number, reported: boolean }> {
  const effectiveResource = (headers.get('x-ratelimit-resource') || resource).slice(0, 40);
  const retryAfter = parseRetryAfterMs(headers.get('retry-after'), now), reset = count(headers.get('x-ratelimit-reset')), remaining = count(headers.get('x-ratelimit-remaining'));
  const reported = retryAfter !== null || remaining === 0 && reset !== null && reset * 1000 > now;
  let silentBackoffMs = 60_000;
  if (!reported && bucket) {
    const strikes = secondaryStrikes(store);
    const key = `${bucket.key}:${effectiveResource}`;
    const n = (strikes.get(key) ?? 0) + 1;
    strikes.set(key, n);
    silentBackoffMs = Math.min(15 * 60_000, 60_000 * 2 ** (n - 1));
  }
  const until = retryAfter !== null ? now + retryAfter : reported ? reset! * 1000 : now + silentBackoffMs;
  if (!bucket) return { until, reported };
  await observe(store, bucket, headers, 429, true, now);
  const sql = store.pg.inTransaction ? store.pg.independentSql : store.pg.pool;
  // The stored block only ever grows; the answer is this refusal's own wait, so a strike reset shows at once.
  // blockedUntil still holds a sender back for a longer block another refusal stored.
  await sql`INSERT INTO github_rate_limits AS current
    (bucket,resource,kind,account_id,installation_id,owner,limited_until,observed_at)
    VALUES (${bucket.key},${effectiveResource},${bucket.kind},${bucket.account_id},
      ${bucket.installation_id || null},${bucket.owner || null},${until},${new Date(now).toISOString()})
    ON CONFLICT (bucket,resource) DO UPDATE SET limited_until=greatest(current.limited_until,excluded.limited_until)`;
  return { until, reported };
}
// When one of the bucket's windows can be used again, if it is used up or refused right now; null when requests may go.
// REST requests count against core and GraphQL queries against graphql: a used-up core window does not stop a query.
function windowBlock(row?: Record<string, unknown>): number {
  return row ? Math.max(Number(row.limited_until || 0), row.remaining === 0 ? Number(row.reset_at || 0) : 0) : 0;
}
export async function blockedUntil(store: Store, bucket: Bucket, now = Date.now(), resource = 'core'): Promise<number | null> {
  const sql = store.pg.inTransaction ? store.pg.independentSql : store.pg.pool;
  const [row] = await sql`SELECT remaining,reset_at,limited_until FROM github_rate_limits WHERE bucket=${bucket.key} AND resource=${resource}`;
  const until = windowBlock(row);
  return until > now ? until : null;
}
/**
 * Background quota fence: in addition to `blockedUntil`, yields the final 5% (capped at 200 requests, only for
 * buckets with primary quota >= 1000) of an hourly window to interactive tasks/reviews so bulk background traffic
 * (such as public-board refreshes) never starves interactive GitHub work.
 */
export async function backgroundQuotaBlockedUntil(store: Store, bucket: Bucket, now = Date.now(), resource = 'core'): Promise<number | null> {
  // One read serves both fences: the hard block and the reserve.
  const sql = store.pg.inTransaction ? store.pg.independentSql : store.pg.pool;
  const [row] = await sql`SELECT quota,remaining,reset_at,limited_until FROM github_rate_limits WHERE bucket=${bucket.key} AND resource=${resource}`;
  const hard = windowBlock(row);
  if (hard > now) return hard;
  if (!row || row.quota === null || row.remaining === null || row.reset_at === null) return null;
  const quota = Number(row.quota), remaining = Number(row.remaining), resetAt = Number(row.reset_at);
  if (!Number.isFinite(quota) || !Number.isFinite(remaining) || !Number.isFinite(resetAt) || resetAt <= now) return null;
  const reserve = quota >= 1000 ? Math.min(200, Math.floor(quota * 0.05)) : 0;
  return reserve > 0 && remaining <= reserve ? resetAt : null;
}

export async function rateLimitOwner(store: Store, account: string): Promise<string | null> {
  const [row] = await store.pg.sql`SELECT owner FROM github_rate_limits WHERE bucket=${'user:' + account}
    AND owner IS NOT NULL ORDER BY observed_at DESC LIMIT 1`;
  return row ? String(row.owner) : null;
}
// Whose requests share the bucket, as messages and the console name it.
export function bucketName(bucket: Bucket): string {
  if (bucket.kind === 'app') return 'GitHub App 自身（JWT）';
  if (bucket.kind === 'user') return `Token 用户 ${bucket.owner || '（登录名未读到）'}`;
  if (bucket.kind === 'oauth') return 'GitHub OAuth 登录校验';
  if (bucket.kind === 'anonymous') return 'GitHub 匿名请求（全局）';
  return `${bucket.owner ? bucket.owner + ' 上的 ' : ''}App 安装（${bucket.installation_id}）`;
}
export const utcTime = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

// The windows grouped by account, with how many tasks wait for each one to reset.
export async function rateLimitView(store: Store, now = Date.now()) {
  // A task counts against the window that refused it (an App's JWT window or its installation's, say); a task stopped
  // before that was recorded counts against its repository's installation, or the Token account's user.
  const waiting = new Map<string, number>();
  for (const row of await store.pg.sql`SELECT COALESCE(t.rate_limit_bucket,CASE WHEN ir.installation_id IS NOT NULL THEN 'installation:'||ir.installation_id ELSE 'user:'||a.id END) AS bucket,
      count(*) AS n FROM tasks t JOIN repositories r ON r.id=t.repository_id JOIN accounts a ON a.id=r.account_id
      LEFT JOIN installed_repositories ir ON ir.account_id=r.account_id AND ir.repository_id=r.id
      WHERE t.status='retry_wait' AND t.error_code='github_rate_limited' GROUP BY 1`)
    waiting.set(String(row.bucket), Number(row.n));
  const pacer = storeGithubPacer(store);
  const accounts = new Map<string, any>();
  const accountNames = new Map<string, string>(
    (await store.pg.sql`SELECT id,name FROM accounts`).map(row => [String(row.id), String(row.name || '')]),
  );
  // Each bucket's block over the windows shown, from one read rather than a query per bucket and window.
  const blocks = new Map<string, number>();
  for (const row of await store.pg.sql`SELECT bucket,remaining,reset_at,limited_until FROM github_rate_limits WHERE resource=ANY(${shownResources}::text[])`)
    blocks.set(String(row.bucket), Math.max(blocks.get(String(row.bucket)) ?? 0, windowBlock(row)));
  const bucketBlockUntil = (key: string) => { const max = blocks.get(key) ?? 0; return max > now ? max : null; };
  const mergedPacingBuckets = new Map<string, any>();
  for (const row of await store.pg.sql`SELECT l.*,a.name AS account_name,a.type AS account_type FROM github_rate_limits l JOIN accounts a ON a.id=l.account_id
      ORDER BY a.created_at,a.id,CASE l.kind WHEN 'app' THEN 0 WHEN 'user' THEN 1 ELSE 2 END,l.owner,l.bucket,l.resource`) {
    let account = accounts.get(row.account_id);
    if (!account) accounts.set(row.account_id, account = { account_id: row.account_id, name: row.account_name, type: row.account_type, buckets: [] });
    let bucket = account.buckets.find((b: any) => b.key === row.bucket);
    if (!bucket) {
      const snap = pacer.snapshot(row.bucket, now);
      account.buckets.push(bucket = { key: row.bucket, kind: row.kind, installation_id: row.installation_id, owner: row.owner, windows: [],
        blocked_until: null, waiting_tasks: waiting.get(String(row.bucket)) || 0, pacing: snap });
      mergedPacingBuckets.set(row.bucket, {
        key: row.bucket,
        kind: row.kind,
        account_id: row.account_id,
        account_name: row.account_name,
        installation_id: row.installation_id,
        owner: row.owner,
        blocked_until: bucketBlockUntil(row.bucket),
        waiting_tasks: waiting.get(String(row.bucket)) || 0,
        pacing: snap,
      });
    }
    if (row.resource === 'core') { const until = windowBlock(row); bucket.blocked_until = until > now ? until : null; }
    // A window whose reset has passed was replaced by a fresh one GitHub has not reported yet: its numbers are history.
    if (row.quota !== null) bucket.windows.push({ resource: row.resource, quota: row.quota, remaining: row.remaining, used: row.used,
      reset_at: row.reset_at, expired: !!row.reset_at && row.reset_at <= now, observed_at: row.observed_at });
  }
  const overview = pacer.overview(now);
  for (const liveBucket of overview.buckets) {
    if (!mergedPacingBuckets.has(liveBucket.key)) {
      mergedPacingBuckets.set(liveBucket.key, {
        key: liveBucket.key,
        kind: liveBucket.kind,
        account_id: liveBucket.account_id,
        account_name: accountNames.get(liveBucket.account_id) || null,
        installation_id: liveBucket.installation_id,
        owner: liveBucket.owner,
        blocked_until: bucketBlockUntil(liveBucket.key),
        waiting_tasks: waiting.get(liveBucket.key) || 0,
        pacing: liveBucket.pacing,
      });
    }
  }
  const pacingBuckets = [...mergedPacingBuckets.values()].sort((a, b) =>
    Number(!!b.blocked_until) - Number(!!a.blocked_until)
    || (b.pacing.queued_writes + b.pacing.queued_reads) - (a.pacing.queued_writes + a.pacing.queued_reads)
    || b.pacing.points_last_minute - a.pacing.points_last_minute
    || b.pacing.writes_last_hour - a.pacing.writes_last_hour
    || String(a.owner || a.key).localeCompare(String(b.owner || b.key)),
  );
  const blockedBuckets = pacingBuckets.filter(b => !!b.blocked_until).length;
  let totalWaitingTasks = 0;
  for (const n of waiting.values()) totalWaitingTasks += n;
  return {
    now,
    accounts: [...accounts.values()],
    pacing: {
      limits: overview.limits,
      totals: { ...overview.totals, blocked_buckets: blockedBuckets, waiting_tasks: totalWaitingTasks },
      timeline: overview.timeline,
      buckets: pacingBuckets,
    },
  };
}
