import { Redactor } from '../agent/common.js';
import { randomId, type Json } from '../core/security.js';
import type { Row, Store } from '../storage/database.js';
import { effectiveRepositories, resolvePrincipalActor } from '../identity/authorization.js';
import { GitHub, revokeInstallationToken } from '../github/client.js';
import { readAccount, readRepository } from '../tasks/repo/reads.js';
import type { ChannelEventFilters } from '../channels/event-catalog.js';
import { readEventFeedRow } from '../channels/event-ingest.js';
import { buildCanonicalEventEnvelope } from '../events/envelope.js';
import {
  acquirePlatformEventFeedWindow,
  advanceEventFeedCursor,
  AGENT_EVENT_SUBSCRIPTIONS_CONSUMER_ID,
  readEventFeedCursor,
} from '../events/feed.js';
import { detectScriptDataDependencies } from '../events/schemas.js';
import {
  matchPersonalEventRules,
  type BatchPersonalEventRuleItem,
  type PersonalCodeownersResolver,
  type PersonalEventFilters,
  type PersonalMatchReason,
} from '../events/personal-matcher.js';
import {
  AGENT_EVENT_INBOX_NOTIFY_CHANNEL,
  AGENT_EVENT_LIMITS,
  pruneExpiredAgentEventInbox,
  trimPrincipalInboxOverflow,
} from './events-service.js';

const DEFAULT_FALLBACK_POLL_MS = 5_000;
const DEFAULT_RETENTION_SWEEP_MS = 10 * 60_000;
const FEED_BATCH_LIMIT = 100;
const MAX_PR_CHANGED_FILES = 300;
const MAX_PR_FILE_PAGES = 3;

const PR_EVENTS_WITH_FILES = new Set([
  'pull_request.opened',
  'pull_request.ready_for_review',
  'pull_request.merged',
  'pull_request.closed',
  'pull_request.review_submitted',
  'pull_request_review_comment.created',
  'pull_request.synchronize',
  'pull_request.review_requested',
  'pull_request.labeled',
  'pull_request.assigned',
  'pull_request.edited',
  'pull_request.reopened',
]);

export interface PersonalAgentEventConsumerOptions {
  clock?: () => number;
  githubUrl?: string;
  scriptTimeoutMs?: number;
  fallbackPollMs?: number;
  retentionSweepMs?: number;
  maxInboxItemsPerUser?: number;
  codeownersResolver?: PersonalCodeownersResolver;
}

interface ActiveSubscriptionRow {
  id: string;
  principal_id: string;
  project_scope: 'all_accessible' | 'selected';
  project_ids: string[];
  target_token_id: string | null;
  events: string[];
  personal_filters: PersonalEventFilters;
  filters: ChannelEventFilters;
  filter_script: string | null;
  created_feed_id: number;
  token_scopes: string[] | null;
  token_project_ids: string[] | null;
  token_expires_at: number | null;
  token_revoked_at: number | null;
  needs_pr_changed_files: boolean;
}

function asStringArray(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.map(v => String(v)) : [];
}

function asJsonObj(raw: unknown): Json {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Json;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Json;
    } catch {
      return {};
    }
  }
  return {};
}

function parseJsonStringArray(raw: unknown): string[] | null {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) return raw.map(v => String(v));
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(v => String(v)) : null;
    } catch {
      return null;
    }
  }
  return null;
}

function parseActiveSubscription(row: Row): ActiveSubscriptionRow {
  const filters = asJsonObj(row.filters) as ChannelEventFilters;
  const personalFilters = asJsonObj(row.personal_filters) as PersonalEventFilters;
  const filterScript = typeof row.filter_script === 'string' && row.filter_script.trim() ? row.filter_script : null;
  const needsPrChangedFiles = Boolean(
    !personalFilters.codeowner_me
    && (
      (Array.isArray(filters.path_patterns) && filters.path_patterns.length > 0)
      || (filterScript && detectScriptDataDependencies(filterScript).includes('pr.changed_files'))
    ),
  );
  return {
    id: String(row.id),
    principal_id: String(row.principal_id),
    project_scope: String(row.project_scope) === 'selected' ? 'selected' : 'all_accessible',
    project_ids: asStringArray(row.project_ids),
    target_token_id: row.target_token_id ? String(row.target_token_id) : null,
    events: asStringArray(row.events),
    personal_filters: personalFilters,
    filters,
    filter_script: filterScript,
    created_feed_id: Number(row.created_feed_id ?? 0),
    token_scopes: parseJsonStringArray(row.token_scopes),
    token_project_ids: parseJsonStringArray(row.token_project_ids),
    token_expires_at: row.token_expires_at === null || row.token_expires_at === undefined ? null : Number(row.token_expires_at),
    token_revoked_at: row.token_revoked_at === null || row.token_revoked_at === undefined ? null : Number(row.token_revoked_at),
    needs_pr_changed_files: needsPrChangedFiles,
  };
}

function resolvePrincipalLiveRepos(store: Store, principalId: string, cache: Map<string, Set<string>>): Set<string> {
  const cached = cache.get(principalId);
  if (cached) return cached;
  if (!store.directory.activePerson(principalId)) {
    const empty = new Set<string>();
    cache.set(principalId, empty);
    return empty;
  }
  try {
    const actor = resolvePrincipalActor(store, principalId, null, undefined, 'api');
    const set = new Set(effectiveRepositories(store, actor));
    cache.set(principalId, set);
    return set;
  } catch {
    const empty = new Set<string>();
    cache.set(principalId, empty);
    return empty;
  }
}

function isSubscriptionEligibleForProject(
  store: Store,
  sub: ActiveSubscriptionRow,
  projectId: string,
  nowMs: number,
  principalRepoCache: Map<string, Set<string>>,
): boolean {
  if (sub.project_scope === 'selected' && !sub.project_ids.includes(projectId)) {
    return false;
  }
  if (sub.target_token_id) {
    if (sub.token_revoked_at !== null || sub.token_expires_at === null || sub.token_expires_at <= nowMs) {
      return false;
    }
    if (!sub.token_scopes?.includes('read')) {
      return false;
    }
    if (sub.token_project_ids && !sub.token_project_ids.includes(projectId)) {
      return false;
    }
  }
  const liveRepos = resolvePrincipalLiveRepos(store, sub.principal_id, principalRepoCache);
  return liveRepos.has(projectId);
}

async function fetchPrChangedFilesLazily(
  store: Store,
  projectId: string,
  prNumber: number,
  options: { githubUrl?: string; resolver?: PersonalCodeownersResolver },
): Promise<string[]> {
  const repo = await readRepository(store, projectId);
  if (!repo) return [];
  if (options.resolver?.fetchChangedFiles) {
    return await options.resolver.fetchChangedFiles({
      store,
      repository: repo,
      prNumber,
      githubUrl: options.githubUrl,
    }).catch(() => []);
  }
  const github = new GitHub(store, repo, new Redactor(), async () => {}, options.githubUrl);
  github.purpose = 'personal_agent_event_files';
  const account = await readAccount(store, String(repo.account_id));
  const isApp = account?.type === 'github_app';
  try {
    await github.connect(false, isApp ? { pull_requests: 'read', metadata: 'read' } : undefined, undefined, false);
    const seen = new Set<string>();
    const out: string[] = [];
    const push = (raw: unknown) => {
      const name = typeof raw === 'string' ? raw.trim().slice(0, 260) : '';
      if (!name || seen.has(name) || out.length >= MAX_PR_CHANGED_FILES) return;
      seen.add(name);
      out.push(name);
    };
    for (let page = 1; page <= MAX_PR_FILE_PAGES && out.length < MAX_PR_CHANGED_FILES; page++) {
      const res = await github.request('GET', github.path(`/pulls/${prNumber}/files?per_page=100&page=${page}`)).catch(() => null);
      if (!Array.isArray(res) || !res.length) break;
      for (const f of res) {
        push(f?.filename);
        push(f?.previous_filename);
      }
      if (res.length < 100) break;
    }
    return out;
  } catch {
    return [];
  } finally {
    if (github.token && isApp) {
      await revokeInstallationToken(options.githubUrl || 'https://api.github.com', github.token).catch(() => false);
    }
  }
}

/**
 * Background consumer that reads `channel_event_feed` under an independent cursor (`agent_event_subscriptions`),
 * evaluates active `agent_event_subscriptions` via the shared personal event matching kernel, enforces live
 * principal/repository/token permissions, writes redacted envelopes into `agent_event_inbox` (48h TTL + 5000 cap),
 * and sends PostgreSQL `NOTIFY agent_event_inbox` on commit.
 */
export class PersonalAgentEventConsumer {
  private readonly clock: () => number;
  private readonly maxInboxItemsPerUser: number;
  private stopped = false;
  private started = false;
  private ticking: Promise<void> | undefined;
  private wakeAgain = false;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private retentionTimer: ReturnType<typeof setInterval> | undefined;
  private unlistenFeed: (() => Promise<void>) | undefined;

  constructor(
    readonly store: Store,
    readonly options: PersonalAgentEventConsumerOptions = {},
  ) {
    this.clock = options.clock ?? Date.now;
    this.maxInboxItemsPerUser = options.maxInboxItemsPerUser ?? AGENT_EVENT_LIMITS.max_inbox_items_per_user;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;

    void this.store.notifications.listen(
      'channel_event_feed',
      () => this.wake(),
      () => this.wake(),
    ).then(unlisten => {
      if (this.stopped) {
        void unlisten().catch(() => {});
      } else {
        this.unlistenFeed = unlisten;
      }
    }).catch(error => {
      console.error('[agent-events] listen channel_event_feed failed:', error instanceof Error ? error.message : String(error));
    });

    const pollMs = Math.max(250, this.options.fallbackPollMs ?? DEFAULT_FALLBACK_POLL_MS);
    this.pollTimer = setInterval(() => this.wake(), pollMs);
    this.pollTimer.unref?.();

    const retentionMs = Math.max(10_000, this.options.retentionSweepMs ?? DEFAULT_RETENTION_SWEEP_MS);
    this.retentionTimer = setInterval(() => {
      if (this.stopped || this.store.isClosed) return;
      void this.pruneExpired().catch(error => {
        console.error('[agent-events] retention sweep failed:', error instanceof Error ? error.message : String(error));
      });
    }, retentionMs);
    this.retentionTimer.unref?.();

    this.wake();
  }

  wake(): void {
    if (this.stopped || this.store.isClosed) return;
    if (this.ticking) {
      this.wakeAgain = true;
      return;
    }
    this.ticking = this.store.pg.outside(() => this.drainLoop()).finally(() => {
      this.ticking = undefined;
      if (this.wakeAgain && !this.stopped && !this.store.isClosed) {
        this.wakeAgain = false;
        this.wake();
      }
    });
  }

  private async drainLoop(): Promise<void> {
    try {
      await this.fanOut({ waitForWriters: true });
    } catch (error) {
      if (!this.stopped && !this.store.isClosed) {
        console.error('[agent-events] fanOut failed:', error instanceof Error ? error.message : String(error));
      }
    }
  }

  async pruneExpired(nowMs?: number): Promise<{ expired_removed: number; cap_removed: number }> {
    return await pruneExpiredAgentEventInbox(this.store, {
      nowMs: nowMs ?? this.clock(),
      maxInboxItemsPerUser: this.maxInboxItemsPerUser,
    });
  }

  /**
   * Consumes new `channel_event_feed` entries through the independent `agent_event_subscriptions` cursor,
   * matching active personal subscriptions with live permission verification and writing redacted envelopes
   * to `agent_event_inbox` + PG `NOTIFY agent_event_inbox`.
   */
  async fanOut(options: { waitForWriters?: boolean } = {}): Promise<number> {
    if (this.stopped || this.store.isClosed) return 0;

    // Fast-path check without acquiring the shared `channel_event_feed` advisory lock:
    // when no personal agent subscriptions are enabled, skip immediately so we never contend
    // with `ChannelEventSubscriptions` or `Scheduler` feed horizon probes.
    const hasActive = await this.store.pg.sql`
      SELECT 1 FROM agent_event_subscriptions WHERE enabled = true LIMIT 1`;
    if (!hasActive.length) return 0;

    const window = await acquirePlatformEventFeedWindow(this.store, AGENT_EVENT_SUBSCRIPTIONS_CONSUMER_ID, {
      waitForWriters: options.waitForWriters ?? true,
      maxWaitMs: 2_000,
      isStopped: () => this.stopped || this.store.isClosed,
    });
    if (!window || window.horizon <= window.cursor) return 0;

    let cursor = window.cursor;
    let written = 0;

    while (cursor < window.horizon && !this.stopped && !this.store.isClosed) {
      const activeSubRows = await this.store.pg.sql`
        SELECT
          s.*,
          t.scopes AS token_scopes,
          t.project_ids AS token_project_ids,
          t.expires_at AS token_expires_at,
          t.revoked_at AS token_revoked_at
        FROM agent_event_subscriptions s
        LEFT JOIN agent_api_tokens t ON t.id = s.target_token_id
        WHERE s.enabled = true
        ORDER BY s.created_at ASC, s.id ASC`;

      if (!activeSubRows.length) {
        const nowMs = this.clock();
        await this.store.pg.transaction(async sql => {
          await advanceEventFeedCursor(sql, AGENT_EVENT_SUBSCRIPTIONS_CONSUMER_ID, window.horizon, nowMs);
        });
        break;
      }

      const feedBatch = await this.store.pg.sql`
        SELECT id, event_key, project_id, event_type, dedup_key, incident, payload, created_at
        FROM channel_event_feed
        WHERE id > ${cursor} AND id <= ${window.horizon}
        ORDER BY id ASC
        LIMIT ${FEED_BATCH_LIMIT}`;

      if (!feedBatch.length) {
        const nowMs = this.clock();
        await this.store.pg.transaction(async sql => {
          await advanceEventFeedCursor(sql, AGENT_EVENT_SUBSCRIPTIONS_CONSUMER_ID, window.horizon, nowMs);
        });
        break;
      }

      const subs = activeSubRows.map(parseActiveSubscription);
      const nowMs = this.clock();
      const lastId = Number(feedBatch[feedBatch.length - 1]!.id);
      const principalRepoCache = new Map<string, Set<string>>();

      interface PreparedInboxEntry {
        sub: ActiveSubscriptionRow;
        eventKey: string;
        projectId: string;
        eventType: string;
        matchReasons: PersonalMatchReason[];
        envelope: Json;
      }
      const prepared: PreparedInboxEntry[] = [];

      for (const rawRow of feedBatch) {
        const parsed = readEventFeedRow(rawRow);
        const eventKey = String(rawRow.event_key);
        const candidates = subs.filter(sub =>
          parsed.id > sub.created_feed_id
          && sub.events.includes(parsed.event_type)
          && isSubscriptionEligibleForProject(this.store, sub, parsed.project_id, nowMs, principalRepoCache),
        );
        if (!candidates.length) continue;

        let effectivePayload = parsed.payload;
        const existingFiles = Array.isArray(effectivePayload.changed_files) ? effectivePayload.changed_files : [];
        if (
          existingFiles.length === 0
          && PR_EVENTS_WITH_FILES.has(parsed.event_type)
          && candidates.some(sub => sub.needs_pr_changed_files)
        ) {
          const prNumber = Number(effectivePayload.pr_number || (effectivePayload.is_pull_request ? effectivePayload.issue_number : 0));
          if (Number.isSafeInteger(prNumber) && prNumber > 0) {
            const fetched = await fetchPrChangedFilesLazily(this.store, parsed.project_id, prNumber, {
              githubUrl: this.options.githubUrl,
              resolver: this.options.codeownersResolver,
            });
            if (fetched.length > 0) {
              effectivePayload = { ...effectivePayload, changed_files: fetched };
            }
          }
        }

        const repoName = String(
          effectivePayload.repository
          ?? this.store.directory.project(parsed.project_id)?.full_name
          ?? parsed.project_id,
        );

        const ruleItems: BatchPersonalEventRuleItem[] = candidates.map(sub => ({
          id: sub.id,
          target: sub.principal_id,
          rule: {
            events: sub.events,
            personal_filters: sub.personal_filters,
            filters: sub.filters,
            filter_script: sub.filter_script,
          },
        }));

        const { results, context } = await matchPersonalEventRules(
          this.store,
          ruleItems,
          {
            project_id: parsed.project_id,
            repository: repoName,
            event_type: parsed.event_type,
            dedup_key: parsed.dedup_key,
            created_at: parsed.created_at,
            payload: effectivePayload,
          },
          {
            githubUrl: this.options.githubUrl,
            scriptTimeoutMs: this.options.scriptTimeoutMs,
            scriptNonMatchPolicy: 'fail_closed',
            codeownersResolver: this.options.codeownersResolver,
          },
        );

        const subById = new Map(candidates.map(s => [s.id, s]));
        let cachedEnvelope: Json | null = null;
        for (const { id: subId, result } of results) {
          if (!result.matched) continue;
          const sub = subById.get(subId)!;
          if (!cachedEnvelope) {
            const env = buildCanonicalEventEnvelope({
              event_type: parsed.event_type,
              occurred_at: parsed.created_at,
              project_id: parsed.project_id,
              repository: repoName,
              dedup_key: parsed.dedup_key,
              data: {
                ...effectivePayload,
                repository: repoName,
                event_type: parsed.event_type,
              },
              store: this.store,
            });
            cachedEnvelope = env as unknown as Json;
            void context;
          }
          prepared.push({
            sub,
            eventKey,
            projectId: parsed.project_id,
            eventType: parsed.event_type,
            matchReasons: result.match_reasons,
            envelope: cachedEnvelope,
          });
        }
      }

      const commitNowMs = this.clock();
      const createdAt = new Date(commitNowMs);
      const expiresAt = new Date(commitNowMs + AGENT_EVENT_LIMITS.inbox_retention_ms);

      await this.store.pg.transaction(async sql => {
        const cur = await readEventFeedCursor(sql, AGENT_EVENT_SUBSCRIPTIONS_CONSUMER_ID, { forUpdate: true });
        if (cur.sequence >= lastId) return;

        // Fresh live-permission cache right before commit so concurrent grant revocations are enforced immediately.
        const freshRepoCache = new Map<string, Set<string>>();
        const notifiedPrincipals = new Map<string, number>();

        for (const entry of prepared) {
          if (!isSubscriptionEligibleForProject(this.store, entry.sub, entry.projectId, commitNowMs, freshRepoCache)) {
            continue;
          }
          // Re-verify target token still exists and is unexpired right before writing when pinned.
          if (entry.sub.target_token_id) {
            const [liveTok] = await sql`
              SELECT scopes, project_ids, expires_at
              FROM agent_api_tokens
              WHERE id = ${entry.sub.target_token_id} AND revoked_at IS NULL`;
            if (!liveTok || Number(liveTok.expires_at) <= commitNowMs) continue;
            const scopes = parseJsonStringArray(liveTok.scopes);
            const projIds = parseJsonStringArray(liveTok.project_ids);
            if (!scopes?.includes('read')) continue;
            if (projIds && !projIds.includes(entry.projectId)) continue;
          }
          // Ensure subscription still exists and remains enabled.
          const [liveSub] = await sql`
            SELECT enabled, target_token_id FROM agent_event_subscriptions WHERE id = ${entry.sub.id}`;
          if (!liveSub?.enabled) continue;

          const inboxId = randomId();
          const inserted = await sql`
            INSERT INTO agent_event_inbox (
              id, principal_id, subscription_id, target_token_id, repository_id,
              event_key, event_type, match_reasons, payload_json, created_at, expires_at
            )
            VALUES (
              ${inboxId}, ${entry.sub.principal_id}, ${entry.sub.id},
              ${liveSub.target_token_id ? String(liveSub.target_token_id) : null},
              ${entry.projectId}, ${entry.eventKey}, ${entry.eventType},
              ${entry.matchReasons}::text[], ${sql.json(entry.envelope as never)},
              ${createdAt}, ${expiresAt}
            )
            ON CONFLICT (principal_id, subscription_id, event_key) DO NOTHING
            RETURNING seq`;
          if (inserted.length) {
            const seq = Number(inserted[0]!.seq);
            written++;
            const prevMax = notifiedPrincipals.get(entry.sub.principal_id) ?? 0;
            if (seq > prevMax) notifiedPrincipals.set(entry.sub.principal_id, seq);
          }
        }

        for (const [principalId, maxSeq] of notifiedPrincipals) {
          await trimPrincipalInboxOverflow(sql, principalId, this.maxInboxItemsPerUser, createdAt);
          await sql`SELECT pg_notify(${AGENT_EVENT_INBOX_NOTIFY_CHANNEL}, ${JSON.stringify({ principal_id: principalId, max_seq: maxSeq })})`;
        }

        await advanceEventFeedCursor(sql, AGENT_EVENT_SUBSCRIPTIONS_CONSUMER_ID, lastId, commitNowMs);
      });

      cursor = lastId;
    }

    return written;
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.wakeAgain = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = undefined;
    }
    const unlisten = this.unlistenFeed;
    this.unlistenFeed = undefined;
    if (unlisten) {
      try { await unlisten(); } catch {}
    }
    if (this.ticking) {
      try { await this.ticking; } catch {}
    }
  }
}
