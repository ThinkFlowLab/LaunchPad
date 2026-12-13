import { metrics, writeMetrics } from './repo.js';
import type { Row, Store } from '../storage/database.js';
import { Redactor, TaskError } from '../agent/common.js';
import { GitHub } from '../github/client.js';
import {
  DEFAULT_BACKFILL_LOOKBACK_DAYS,
  type BackfillJobRow,
  type PrLifecycleState,
} from './types.js';
import { ensureDeliveryHealthRow, mapBackfillJobRow } from './storage.js';
import {
  actorGithubId,
  isBotUser,
  normalizeMergeableState,
  recomputePrLifecycleFromEvents,
  recordPrLifecycleEvent,
  upsertPrLifecycleMetric,
} from './collector.js';
import {
  parseScheduledWorkflowFromYaml,
  recordMainBranchCiResult,
  recordNightlyWorkflowRun,
  recordReleasePublished,
  registerDiscoveredNightlyWorkflows,
  type DiscoveredScheduledWorkflow,
} from './nightly-release.js';

const BACKFILL_PULLS_QUERY = `
query BackfillPrMetrics($owner: String!, $name: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    pullRequests(first: $first, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        number
        title
        body
        state
        isDraft
        createdAt
        updatedAt
        mergedAt
        closedAt
        baseRefName
        headRefName
        headRefOid
        mergeCommit { oid }
        mergeable
        additions
        deletions
        changedFiles
        author {
          __typename
          login
          ... on User { databaseId }
          ... on Bot { id }
        }
        labels(first: 20) {
          nodes { name }
        }
        files(first: 50) {
          nodes { path }
        }
        reviews(first: 50) {
          nodes {
            databaseId
            state
            submittedAt
            body
            author {
              __typename
              login
              ... on User { databaseId }
              ... on Bot { id }
            }
          }
        }
        timelineItems(first: 30, itemTypes: [READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, REVIEW_DISMISSED_EVENT]) {
          nodes {
            __typename
            ... on ReadyForReviewEvent { createdAt }
            ... on ConvertToDraftEvent { createdAt }
            ... on ReviewDismissedEvent {
              createdAt
              review { databaseId }
            }
          }
        }
      }
    }
  }
}
`;

export interface BackfillGithubClient {
  defaultBranch: string;
  fullName: string;
  connect(development: boolean, requiredPermissions?: Record<string, string>, requestedPermissions?: Record<string, string>, identifyActor?: boolean): Promise<unknown>;
  graphql(query: string, variables: Record<string, unknown>): Promise<any>;
  request(method: string, path: string, body?: unknown, allow404?: boolean): Promise<any>;
  path(suffix?: string): string;
  revokeTokens(by: string): Promise<void>;
}

export interface PrMetricsBackfillOptions {
  apiUrl?: string;
  pollIntervalMs?: number;
  pageSize?: number;
  maxPagesPerTick?: number;
  lookbackDays?: number;
  automatic?: boolean;
  now?: () => number;
  log?: (line: string) => void;
  githubFactory?: (store: Store, repo: Row) => BackfillGithubClient;
}

export async function queueRepositoryBackfill(
  store: Store,
  repositoryId: string,
  options: { lookbackDays?: number; force?: boolean; nowMs?: number } = {},
): Promise<BackfillJobRow> {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const lookbackDays = Math.max(7, Math.min(365, Math.floor(options.lookbackDays ?? DEFAULT_BACKFILL_LOOKBACK_DAYS)));

  const existing = await metrics.get(store, 'SELECT * FROM pr_metrics_backfill_jobs WHERE repository_id=?', repositoryId);
  if (existing && !options.force) {
    return mapBackfillJobRow(existing);
  }

  await metrics.run(store,
    `INSERT INTO pr_metrics_backfill_jobs(
       repository_id, status, lookback_days, cursor, scanned_prs, attributed_outcomes,
       last_error, next_run_at, started_at, finished_at, updated_at
     ) VALUES(?, 'pending', ?, NULL, 0, 0, NULL, ?, NULL, NULL, ?)
     ON CONFLICT(repository_id) DO UPDATE SET
       status='pending',
       lookback_days=excluded.lookback_days,
       cursor=NULL,
       scanned_prs=0,
       attributed_outcomes=0,
       last_error=NULL,
       next_run_at=excluded.next_run_at,
       started_at=NULL,
       finished_at=NULL,
       updated_at=excluded.updated_at
     WHERE pr_metrics_backfill_jobs.status <> 'running' AND ? = 1`,
    repositoryId,
    lookbackDays,
    nowMs,
    nowIso,
    options.force ? 1 : 0,
  );
  return mapBackfillJobRow((await metrics.get(store, 'SELECT * FROM pr_metrics_backfill_jobs WHERE repository_id=?', repositoryId))!);
}

export async function seedMissingBackfillJobs(store: Store, lookbackDays = DEFAULT_BACKFILL_LOOKBACK_DAYS, nowMs = Date.now()): Promise<number> {
  const nowIso = new Date(nowMs).toISOString();
  const rows = await metrics.all(store,
    `SELECT r.id
     FROM repositories r
     LEFT JOIN policies p ON p.repository_id = r.id
     LEFT JOIN pr_metrics_backfill_jobs j ON j.repository_id = r.id
     WHERE COALESCE(p.enabled, 1) = 1 AND j.repository_id IS NULL`,
  );
  let seeded = 0;
  for (const r of rows) {
    const res = await metrics.run(store,
      `INSERT OR IGNORE INTO pr_metrics_backfill_jobs(
         repository_id, status, lookback_days, cursor, scanned_prs, attributed_outcomes,
         last_error, next_run_at, updated_at
       ) VALUES(?, 'pending', ?, NULL, 0, 0, NULL, ?, ?)`,
      String(r.id),
      lookbackDays,
      nowMs,
      nowIso,
    );
    if (Number(res.changes || 0) > 0) seeded++;
  }
  return seeded;
}

export class PrMetricsBackfillWorker {
  private readonly apiUrl: string;
  private readonly pollIntervalMs: number;
  private readonly pageSize: number;
  private readonly maxPagesPerTick: number;
  private readonly lookbackDays: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly githubFactory: (store: Store, repo: Row) => BackfillGithubClient;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly store: Store, options: PrMetricsBackfillOptions = {}) {
    this.apiUrl = options.apiUrl || 'https://api.github.com';
    this.pollIntervalMs = Math.max(500, options.pollIntervalMs ?? 30_000);
    this.pageSize = Math.max(1, Math.min(50, options.pageSize ?? 50));
    this.maxPagesPerTick = Math.max(1, Math.min(20, options.maxPagesPerTick ?? 4));
    this.lookbackDays = Math.max(7, Math.min(365, options.lookbackDays ?? DEFAULT_BACKFILL_LOOKBACK_DAYS));
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (line => console.log(`[pr-metrics-backfill] ${line}`));
    this.githubFactory = options.githubFactory ?? ((store, repo) => {
      const gh = new GitHub(store, repo, new Redactor(), async () => {
        if (this.stopped) throw new Error('backfill_stopped');
      }, this.apiUrl);
      gh.purpose = 'pr_metrics_backfill';
      // Always use background priority so low-watermark hourly quota stays reserved for interactive tasks.
      gh.priority = 'background';
      return gh;
    });
  }

  async start(): Promise<void> {
    if (this.timer) return;
    this.stopped = false;
    // Recover any interrupted 'running' job from a previous restart
    {
      const nowMs = this.now();
      await metrics.run(this.store,
        "UPDATE pr_metrics_backfill_jobs SET status='paused', last_error=NULL, next_run_at=?, updated_at=? WHERE status='running'",
        nowMs,
        new Date(nowMs).toISOString(),
      );
      await seedMissingBackfillJobs(this.store, this.lookbackDays, nowMs);
    }
    this.timer = setInterval(() => {
      if (this.stopped || this.inflight) return;
      this.inflight = this.tick().then(() => undefined, err => {
        this.log(`tick failed: ${err instanceof Error ? err.message : String(err)}`);
      }).finally(() => {
        this.inflight = null;
      });
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  async close(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inflight) {
      await this.inflight.catch(() => {});
    }
  }

  async tick(): Promise<boolean> {
    if (this.stopped) return false;
    await seedMissingBackfillJobs(this.store, this.lookbackDays, this.now());
    const nowMs = this.now();
    const jobRow = await metrics.get(this.store,
      `SELECT j.*
       FROM pr_metrics_backfill_jobs j
       INNER JOIN repositories r ON r.id = j.repository_id
       LEFT JOIN policies p ON p.repository_id = r.id
       WHERE j.status IN ('pending','paused')
         AND j.next_run_at <= ?
         AND COALESCE(p.enabled, 1) = 1
       ORDER BY j.next_run_at ASC, j.updated_at ASC
       LIMIT 1`,
      nowMs,
    );
    if (!jobRow) return false;
    await this.processJob(String(jobRow.repository_id));
    return true;
  }

  /**
   * Executes up to `maxPagesPerTick` checkpointed pages for a repository backfill job.
   * Exposed for deterministic integration testing and manual single-repo runs.
   */
  async processJob(repositoryId: string): Promise<BackfillJobRow | null> {
    const repoRow = await metrics.get(this.store, 'SELECT * FROM repositories WHERE id=?', repositoryId);
    if (!repoRow) return null;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    // Manual triggers and the periodic tick can race. Only the claimant may fetch or advance a page.
    const jobRow = await metrics.get(this.store,
      `UPDATE pr_metrics_backfill_jobs SET status='running', started_at=COALESCE(started_at, ?), last_error=NULL, updated_at=?
       WHERE repository_id=? AND status IN ('pending','paused') RETURNING *`,
      nowIso, nowIso, repositoryId,
    );
    if (!jobRow) return null;
    const job = mapBackfillJobRow(jobRow);

    const [owner, name] = String(repoRow.full_name || '').split('/');
    if (!owner || !name) {
      await metrics.run(this.store,
        `UPDATE pr_metrics_backfill_jobs SET status='failed', last_error='invalid_repository_name', updated_at=? WHERE repository_id=?`,
        nowIso,
        repositoryId,
      );
      return mapBackfillJobRow((await metrics.get(this.store, 'SELECT * FROM pr_metrics_backfill_jobs WHERE repository_id=?', repositoryId))!);
    }

    const github = this.githubFactory(this.store, repoRow);
    let cursor = job.cursor;
    let scannedPrs = job.scanned_prs;
    let attributedOutcomes = job.attributed_outcomes;
    let reachedCutoff = false;
    let hasMorePages = true;

    const cutoffIso = new Date(nowMs - job.lookback_days * 86_400_000).toISOString();

    try {
      await github.connect(
        false,
        { metadata: 'read', pull_requests: 'read' },
        { contents: 'read', issues: 'read', actions: 'read', checks: 'read' },
        false,
      );
      let defaultBranch = github.defaultBranch || 'main';
      await ensureDeliveryHealthRow(this.store, repositoryId, defaultBranch, nowIso);

      let pagesThisTick = 0;
      while (!this.stopped && hasMorePages && !reachedCutoff && pagesThisTick < this.maxPagesPerTick) {
        const data = await github.graphql(BACKFILL_PULLS_QUERY, {
          owner,
          name,
          first: this.pageSize,
          after: cursor,
        });
        const repoData = data?.repository;
        if (typeof repoData?.defaultBranchRef?.name === 'string' && repoData.defaultBranchRef.name.trim()) {
          defaultBranch = repoData.defaultBranchRef.name.trim();
          await ensureDeliveryHealthRow(this.store, repositoryId, defaultBranch, nowIso);
        }
        const pulls = repoData?.pullRequests;
        const nodes: any[] = Array.isArray(pulls?.nodes) ? pulls.nodes : [];

        // Ingest this page atomically and checkpoint the cursor
        const pageRes = await writeMetrics(this.store, repositoryId, async () => {
          let pageScanned = 0;
          let pageAttributed = 0;
          let hitCutoff = false;
          for (const node of nodes) {
            if (!node || typeof node !== 'object') continue;
            const updatedAt = typeof node.updatedAt === 'string' ? node.updatedAt : '';
            const isOpen = String(node.state || '').toUpperCase() === 'OPEN';
            if (!isOpen && updatedAt && updatedAt < cutoffIso) {
              hitCutoff = true;
              continue;
            }
            const res = await ingestBackfillPrNode(this.store, repositoryId, defaultBranch, node, nowIso);
            pageScanned++;
            pageAttributed += res.attributed;
          }
          return { pageScanned, pageAttributed, hitCutoff };
        });

        scannedPrs += pageRes.pageScanned;
        attributedOutcomes += pageRes.pageAttributed;
        reachedCutoff = pageRes.hitCutoff;
        hasMorePages = pulls?.pageInfo?.hasNextPage === true && typeof pulls?.pageInfo?.endCursor === 'string';
        cursor = hasMorePages ? String(pulls.pageInfo.endCursor) : null;
        pagesThisTick++;

        await metrics.run(this.store,
          `UPDATE pr_metrics_backfill_jobs
           SET cursor=?, scanned_prs=?, attributed_outcomes=?, updated_at=?
           WHERE repository_id=?`,
          cursor,
          scannedPrs,
          attributedOutcomes,
          new Date(this.now()).toISOString(),
          repositoryId,
        );
      }

      if (reachedCutoff || !hasMorePages) {
        // Lightweight Nightly discovery + default-branch CI + releases snapshot (fail-soft if optional perms absent)
        await this.syncNightlyMainCiAndReleases(github, repositoryId, defaultBranch);
        const doneIso = new Date(this.now()).toISOString();
        await metrics.run(this.store,
          `UPDATE pr_metrics_backfill_jobs
           SET status='completed', cursor=NULL, scanned_prs=?, attributed_outcomes=?,
               last_error=NULL, finished_at=?, updated_at=?
           WHERE repository_id=?`,
          scannedPrs,
          attributedOutcomes,
          doneIso,
          doneIso,
          repositoryId,
        );
      } else {
        // Yield between ticks so online tasks are never starved; resume from saved cursor cleanly.
        const nextRunAt = this.now() + this.pollIntervalMs;
        await metrics.run(this.store,
          `UPDATE pr_metrics_backfill_jobs
           SET status='paused', cursor=?, scanned_prs=?, attributed_outcomes=?,
               last_error=NULL, next_run_at=?, updated_at=?
           WHERE repository_id=?`,
          cursor,
          scannedPrs,
          attributedOutcomes,
          nextRunAt,
          new Date(this.now()).toISOString(),
          repositoryId,
        );
      }
    } catch (error) {
      const errNow = this.now();
      const errIso = new Date(errNow).toISOString();
      const message = formatBackfillError(error);

      if (error instanceof TaskError && (error.code === 'github_rate_limited' || error.state === 'retry_wait')) {
        const waitMs = Math.max(30_000, Math.min(3_600_000, error.retryAfterMs ?? 120_000));
        await metrics.run(this.store,
          `UPDATE pr_metrics_backfill_jobs
           SET status='paused', cursor=?, scanned_prs=?, attributed_outcomes=?,
               last_error=?, next_run_at=?, updated_at=?
           WHERE repository_id=?`,
          cursor,
          scannedPrs,
          attributedOutcomes,
          message,
          errNow + waitMs,
          errIso,
          repositoryId,
        );
      } else if (error instanceof TaskError && error.state === 'waiting_permission') {
        await metrics.run(this.store,
          `UPDATE pr_metrics_backfill_jobs
           SET status='paused', cursor=?, scanned_prs=?, attributed_outcomes=?,
               last_error=?, next_run_at=?, updated_at=?
           WHERE repository_id=?`,
          cursor,
          scannedPrs,
          attributedOutcomes,
          message,
          errNow + 15 * 60_000,
          errIso,
          repositoryId,
        );
      } else {
        await metrics.run(this.store,
          `UPDATE pr_metrics_backfill_jobs
           SET status='failed', cursor=?, scanned_prs=?, attributed_outcomes=?,
               last_error=?, next_run_at=?, updated_at=?
           WHERE repository_id=?`,
          cursor,
          scannedPrs,
          attributedOutcomes,
          message,
          errNow + 30 * 60_000,
          errIso,
          repositoryId,
        );
      }
    } finally {
      await github.revokeTokens('pr_metrics_backfill').catch(() => {});
    }

    const finalRow = await metrics.get(this.store, 'SELECT * FROM pr_metrics_backfill_jobs WHERE repository_id=?', repositoryId);
    return finalRow ? mapBackfillJobRow(finalRow) : null;
  }

  private async syncNightlyMainCiAndReleases(
    github: BackfillGithubClient,
    repositoryId: string,
    defaultBranch: string,
  ): Promise<void> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    // 1. Discover scheduled workflows from .github/workflows/*.yml
    try {
      const entries = await github.request('GET', github.path(`/contents/.github/workflows?ref=${encodeURIComponent(defaultBranch)}`), undefined, true);
      if (Array.isArray(entries)) {
        const discovered: DiscoveredScheduledWorkflow[] = [];
        const yamlFiles = entries
          .filter((e: any) => e && e.type === 'file' && typeof e.path === 'string' && /\.ya?ml$/i.test(e.path))
          .slice(0, 30);
        for (const file of yamlFiles) {
          try {
            const detail = await github.request('GET', github.path(`/contents/${String(file.path).split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(defaultBranch)}`), undefined, true);
            if (detail && typeof detail.content === 'string') {
              const raw = Buffer.from(detail.content.replace(/\s+/g, ''), 'base64').toString('utf8');
              const parsed = parseScheduledWorkflowFromYaml(String(file.path), raw);
              if (parsed) discovered.push(parsed);
            }
          } catch (inner) {
            if (inner instanceof TaskError && inner.code === 'github_rate_limited') throw inner;
          }
        }
        if (discovered.length) {
          await writeMetrics(this.store, repositoryId, async () => await registerDiscoveredNightlyWorkflows(this.store, repositoryId, discovered, nowIso));
        }
      }
    } catch (error) {
      if (error instanceof TaskError && error.code === 'github_rate_limited') throw error;
    }

    // 2. Backfill recent scheduled workflow runs (last 14 days)
    try {
      const res = await github.request('GET', github.path('/actions/runs?event=schedule&status=completed&per_page=100'), undefined, true);
      const runs = Array.isArray(res?.workflow_runs) ? res.workflow_runs : [];
      if (runs.length) {
        const cutoff = nowMs - 14 * 86_400_000;
        await writeMetrics(this.store, repositoryId, async () => {
          for (const run of runs) {
            const occurredAt = String(run.updated_at || run.created_at || '');
            if (!occurredAt || Date.parse(occurredAt) < cutoff) continue;
            const wfPath = String(run.path || run.name || '').trim();
            if (!wfPath) continue;
            await recordNightlyWorkflowRun(
              this.store,
              repositoryId,
              {
                workflowPath: wfPath,
                workflowName: String(run.name || wfPath),
                runId: Number(run.id),
                event: 'schedule',
                headBranch: String(run.head_branch || defaultBranch),
                headSha: typeof run.head_sha === 'string' ? run.head_sha : null,
                conclusion: String(run.conclusion || ''),
                occurredAt,
              },
              nowMs,
            );
          }
        });
      }
    } catch (error) {
      if (error instanceof TaskError && error.code === 'github_rate_limited') throw error;
    }

    // 2b. Backfill default-branch workflow_dispatch runs for registered scheduled workflows
    // (captures actions_schedule_guard fallback runs and manual re-runs when late schedule runs are cancelled).
    const hasTrackedNightly = !!await metrics.get(this.store,
      'SELECT 1 FROM repository_nightly_health WHERE repository_id=? AND enabled=1 LIMIT 1',
      repositoryId,
    );
    if (hasTrackedNightly) {
      try {
        const res = await github.request(
          'GET',
          github.path(`/actions/runs?event=workflow_dispatch&branch=${encodeURIComponent(defaultBranch)}&status=completed&per_page=100`),
          undefined,
          true,
        );
        const runs = Array.isArray(res?.workflow_runs) ? res.workflow_runs : [];
        if (runs.length) {
          const cutoff = nowMs - 14 * 86_400_000;
          await writeMetrics(this.store, repositoryId, async () => {
            for (const run of runs) {
              const occurredAt = String(run.updated_at || run.created_at || '');
              if (!occurredAt || Date.parse(occurredAt) < cutoff) continue;
              const wfPath = String(run.path || run.name || '').trim();
              if (!wfPath) continue;
              await recordNightlyWorkflowRun(
                this.store,
                repositoryId,
                {
                  workflowPath: wfPath,
                  workflowName: String(run.name || wfPath),
                  runId: Number(run.id),
                  event: 'workflow_dispatch',
                  headBranch: String(run.head_branch || defaultBranch),
                  headSha: typeof run.head_sha === 'string' ? run.head_sha : null,
                  conclusion: String(run.conclusion || ''),
                  occurredAt,
                },
                nowMs,
              );
            }
          });
        }
      } catch (error) {
        if (error instanceof TaskError && error.code === 'github_rate_limited') throw error;
      }
    }

    // 3. Backfill recent default-branch CI runs (oldest -> newest so broken_since anchors accurately)
    try {
      const res = await github.request(
        'GET',
        github.path(`/actions/runs?branch=${encodeURIComponent(defaultBranch)}&status=completed&per_page=30`),
        undefined,
        true,
      );
      const runs = Array.isArray(res?.workflow_runs) ? [...res.workflow_runs].reverse() : [];
      if (runs.length) {
        await writeMetrics(this.store, repositoryId, async () => {
          for (const run of runs) {
            const event = String(run.event || '');
            if (event === 'schedule') continue;
            const wfPath = String(run.path || run.name || '').trim();
            if (!wfPath) continue;
            await recordMainBranchCiResult(
              this.store,
              repositoryId,
              {
                workflowKey: wfPath,
                workflowName: String(run.name || wfPath),
                event,
                headBranch: String(run.head_branch || ''),
                headSha: typeof run.head_sha === 'string' ? run.head_sha : null,
                conclusion: String(run.conclusion || ''),
                concludedAt: String(run.updated_at || run.created_at || nowIso),
                defaultBranch,
              },
              nowMs,
            );
          }
        });
      }
    } catch (error) {
      if (error instanceof TaskError && error.code === 'github_rate_limited') throw error;
    }

    // 4. Backfill recent releases
    try {
      const releases = await github.request('GET', github.path('/releases?per_page=10'), undefined, true);
      if (Array.isArray(releases)) {
        await writeMetrics(this.store, repositoryId, async () => {
          for (const rel of releases) {
            if (!rel || typeof rel !== 'object') continue;
            await recordReleasePublished(
              this.store,
              repositoryId,
              {
                tagName: String(rel.tag_name || ''),
                publishedAt: String(rel.published_at || rel.created_at || ''),
                draft: rel.draft === true,
                prerelease: rel.prerelease === true,
              },
              nowMs,
            );
          }
        });
      }
    } catch (error) {
      if (error instanceof TaskError && error.code === 'github_rate_limited') throw error;
    }
  }
}

export function formatBackfillError(error: unknown): string {
  if (error instanceof TaskError) {
    const detail = typeof error.detail === 'string' ? error.detail.trim() : '';
    return (detail && detail !== error.code ? `${error.code}: ${detail}` : error.code).slice(0, 500);
  }
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

export async function ingestBackfillPrNode(
  store: Store,
  repositoryId: string,
  defaultBranch: string,
  node: Record<string, any>,
  nowIso: string,
): Promise<{ attributed: number }> {
  const prNumber = Number(node.number);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return { attributed: 0 };

  const rawState = String(node.state || 'OPEN').toUpperCase();
  const state: PrLifecycleState = rawState === 'MERGED' ? 'merged' : rawState === 'CLOSED' ? 'closed' : 'open';
  const isDraft = node.isDraft === true;
  const createdAt = typeof node.createdAt === 'string' ? node.createdAt : nowIso;
  const mergedAt = typeof node.mergedAt === 'string' ? node.mergedAt : null;
  const closedAt = typeof node.closedAt === 'string' ? node.closedAt : null;

  const files = Array.isArray(node.files?.nodes)
    ? node.files.nodes.map((f: any) => String(f?.path || '')).filter(Boolean)
    : undefined;
  const labels = Array.isArray(node.labels?.nodes)
    ? node.labels.nodes.map((l: any) => String(l?.name || '')).filter(Boolean)
    : undefined;

  let readyForReviewAt: string | null = !isDraft ? createdAt : null;
  const timelineNodes = Array.isArray(node.timelineItems?.nodes) ? node.timelineItems.nodes : [];
  for (const item of timelineNodes) {
    if (item?.__typename === 'ReadyForReviewEvent' && typeof item.createdAt === 'string') {
      readyForReviewAt = item.createdAt;
    }
  }

  const upsertRes = await upsertPrLifecycleMetric(store, {
    repositoryId,
    prNumber,
    prNodeId: typeof node.id === 'string' ? node.id : null,
    title: typeof node.title === 'string' ? node.title : '',
    body: typeof node.body === 'string' ? node.body : '',
    state,
    isDraft,
    isBotPr: isBotUser(node.author) ? true : undefined,
    authorGithubId: actorGithubId(node.author),
    authorLogin: typeof node.author?.login === 'string' ? node.author.login : null,
    baseRef: typeof node.baseRefName === 'string' ? node.baseRefName : '',
    defaultBranch,
    headRef: typeof node.headRefName === 'string' ? node.headRefName : '',
    headSha: typeof node.headRefOid === 'string' ? node.headRefOid : null,
    mergeCommitSha: typeof node.mergeCommit?.oid === 'string' ? node.mergeCommit.oid : null,
    mergeableState: normalizeMergeableState(node.mergeable),
    createdAt,
    readyForReviewAt,
    mergedAt,
    closedAt,
    changedFiles: typeof node.changedFiles === 'number' ? node.changedFiles : null,
    additions: typeof node.additions === 'number' ? node.additions : null,
    deletions: typeof node.deletions === 'number' ? node.deletions : null,
    files,
    labels,
    source: 'backfill',
    updatedAt: nowIso,
  });

  // Ingest formal reviews + dismissals into pr_lifecycle_events so formal approval math is identical to webhooks
  const reviews = Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : [];
  for (let i = 0; i < reviews.length; i++) {
    const rev = reviews[i];
    if (!rev || typeof rev !== 'object') continue;
    const revState = String(rev.state || '').toUpperCase();
    const submittedAt = typeof rev.submittedAt === 'string' ? rev.submittedAt : createdAt;
    const bot = isBotUser(rev.author);
    const revId = rev.databaseId != null ? String(rev.databaseId) : `bf_${i}`;
    const actorId = actorGithubId(rev.author);
    const actorLogin = typeof rev.author?.login === 'string' ? rev.author.login : undefined;

    if (revState === 'APPROVED') {
      await recordPrLifecycleEvent(store, {
        repositoryId,
        prNumber,
        eventType: bot ? 'bot_approved' : 'human_approved',
        actorGithubId: actorId,
        actorIsBot: bot,
        externalRef: `review:${revId}`,
        meta: { review_id: revId, review_state: 'approved', actor_login: actorLogin },
        occurredAt: submittedAt,
      });
    } else if (revState === 'CHANGES_REQUESTED') {
      await recordPrLifecycleEvent(store, {
        repositoryId,
        prNumber,
        eventType: 'human_changes_requested',
        actorGithubId: actorId,
        actorIsBot: bot,
        externalRef: `review:${revId}`,
        meta: { review_id: revId, review_state: 'changes_requested', actor_login: actorLogin, has_comments: true },
        occurredAt: submittedAt,
      });
    } else if (revState === 'COMMENTED') {
      await recordPrLifecycleEvent(store, {
        repositoryId,
        prNumber,
        eventType: 'human_review_commented',
        actorGithubId: actorId,
        actorIsBot: bot,
        externalRef: `review:${revId}`,
        meta: {
          review_id: revId,
          review_state: 'commented',
          actor_login: actorLogin,
          has_comments: typeof rev.body === 'string' && rev.body.trim().length > 0,
        },
        occurredAt: submittedAt,
      });
    } else if (revState === 'DISMISSED') {
      // GitHub returns current state='DISMISSED' for a dismissed review; record dismissal so it never counts as APPROVED.
      await recordPrLifecycleEvent(store, {
        repositoryId,
        prNumber,
        eventType: 'review_dismissed',
        actorGithubId: actorId,
        actorIsBot: bot,
        externalRef: `review_dismissed:${revId}`,
        meta: { review_id: revId, review_state: 'dismissed', actor_login: actorLogin },
        occurredAt: submittedAt,
      });
    }
  }

  for (let i = 0; i < timelineNodes.length; i++) {
    const item = timelineNodes[i];
    if (item?.__typename === 'ReviewDismissedEvent' && typeof item.createdAt === 'string') {
      const dismissedId = item.review?.databaseId != null ? String(item.review.databaseId) : `bf_tl_${i}`;
      await recordPrLifecycleEvent(store, {
        repositoryId,
        prNumber,
        eventType: 'review_dismissed',
        actorGithubId: null,
        actorIsBot: false,
        externalRef: `review_dismissed:${dismissedId}:timeline`,
        meta: { review_id: dismissedId },
        occurredAt: item.createdAt,
      });
    }
  }

  await recomputePrLifecycleFromEvents(store, repositoryId, prNumber, nowIso);
  return upsertRes;
}
