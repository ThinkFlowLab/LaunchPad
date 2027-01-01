import type { Store, Row } from '../storage/database.js';
import type { Json } from '../core/security.js';
import { Redactor, TaskError } from '../agent/common.js';
import { GitHub, revokeInstallationToken } from '../github/client.js';
import { pullRequestChangedFiles, touchedWorkflowFiles } from '../github/merge-enqueue.js';
import {
  enqueuePlatformMergeQueue,
  resolveMergeRoute,
  verifyPullRequestNoWorkflowChanges,
} from '../github/merge-dispatch.js';
import { autoMergePolicy, githubMaintainer, mergeNeedsRequest } from '../github/merge-policy.js';
import { approvalGateMergeDecision } from '../approval/gate/enqueue.js';
import { readAccount, readRepository, savedDevelopmentCandidate } from '../tasks/repo/reads.js';
import { readTask } from '../tasks/repo/tasks.js';
import { requestIntegration } from '../tasks/integration.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { covers, projectCeiling } from '../projects/ceiling.js';
import { recordMergeChecks } from '../tasks/external-links.js';
import { traceEvent } from '../tasks/trace.js';
import { notifyPlatformMergeQueueFailure, syncBotPullRequestState } from '../review/bot-pr-wake.js';
import { parseMergeQueueBranch } from '../review/merge-queue.js';
import {
  buildTempQueueBranch,
  isTempQueueBranch,
  type MergeQueueConfigRow,
  type MergeQueueEntryRow,
  type RequiredCheckRow,
} from './types.js';
import {
  claimQueueHead,
  countBotRepairReenqueues,
  listActiveTempBranches,
  listMergeQueueConfigs,
  listPendingQueueBranches,
  listRequiredChecks,
  listTempBranchSweepRepoIds,
  readActiveEntryForPr,
  readActiveEntryRank,
  readLatestFinishedEntryForPr,
  readLatestFinishedEntryForPrHead,
  readMergeQueueConfig,
  readQueueEntryById,
  removeActiveQueueEntry,
  settleMergedQueueEntry,
  updateQueueEntry,
} from './storage.js';
import {
  evaluateRequiredChecks,
  extractActionsRunId,
  isForkPullRequest,
  parseMergeQueueCommentCommand,
  statusContainsBaseSha,
  verifyForkPrMaintainerApproval,
} from './validation.js';

const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_ORPHAN_SWEEP_MS = 15 * 60_000;
const MAX_BASE_ADVANCE_ATTEMPTS = 20;
const DEFAULT_TREE_READ_RETRY_DELAYS_MS = [250, 750];
const FAILED_ACTION_RUN_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure']);
const PASSING_CHECK_WEBHOOK_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);
const REPAIRABLE_QUEUE_FAILURE_CODES = new Set([
  'required_checks_failed',
  'merge_conflict',
  'verification_timeout',
  'unverified_status_origin',
]);
const BOT_REPAIR_REENQUEUE_WINDOW_MS = 24 * 60 * 60_000;
const MAX_BOT_REPAIR_REENQUEUES_24H = 3;

/**
 * Explicit allowlist of queue failure codes whose internal `failure_reason` is authored solely from deterministic,
 * public-safe domain fields (PR number, branch, SHA prefix, check names, workflow paths, maintainer login).
 * Any code outside this set (such as `queue_execution_error` or `merge_rejected`, which may embed raw internal or
 * upstream exception text) is replaced with a fixed generic console-pointer message before posting to GitHub.
 */
const SAFE_PUBLIC_EVICTION_CODES = new Set([
  'required_checks_failed',
  'required_checks_empty',
  'max_reverify_attempts',
  'base_branch_missing',
  'merge_conflict',
  'verified_tree_unavailable',
  'base_advanced_reverify_required',
  'unverified_status_origin',
  'verification_timeout',
  'pr_not_found',
  'pr_closed',
  'pr_converted_to_draft',
  'head_sha_changed',
  'base_branch_changed',
  'github_workflow_merge_check_unavailable',
  'github_workflow_write_forbidden',
  'fork_approval_revoked',
  'capability_ceiling_insufficient',
  'approval_gate_blocked',
  'merge_not_confirmed',
]);

function formatPublicEvictionNotice(entry: Pick<MergeQueueEntryRow, 'pr_number'>, code: string, internalReason: string): string {
  if (SAFE_PUBLIC_EVICTION_CODES.has(code)) return internalReason;
  if (code === 'merge_rejected') {
    return `合入 PR #${entry.pr_number} 被 GitHub 拒绝，已移出合并队列。请在 LaunchPad 控制台查看队列失败原因与分支状态后重试。`;
  }
  return `PR #${entry.pr_number} 在合并队列处理过程中发生内部错误，已移出合并队列。请在 LaunchPad 控制台查看详细日志与队列状态后重试。`;
}

const registry = new WeakMap<Store, PlatformMergeQueueService>();

export function registerPlatformMergeQueue(store: Store, service: PlatformMergeQueueService): void {
  registry.set(store, service);
}

export function getPlatformMergeQueue(store: Store): PlatformMergeQueueService | undefined {
  return registry.get(store);
}

export interface PlatformMergeQueueOptions {
  githubUrl?: string;
  pollIntervalMs?: number;
  orphanSweepMs?: number;
  treeReadRetryDelaysMs?: number[];
  /** When false (used by isolated tests), disables background timer and `wake()` auto-processing; callers drive ticks explicitly. */
  automatic?: boolean;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
  /** Optional GitHub client factory for deterministic unit/system tests. */
  githubFactory?: (
    repository: Row,
    permissions: Record<string, string>,
    optionalPermissions?: Record<string, string>,
  ) => Promise<{ github: GitHub; close: () => Promise<void> }>;
}

function encodeRef(branch: string): string {
  return branch.split('/').map(encodeURIComponent).join('/');
}

function isTransientGithubError(error: unknown): boolean {
  if (error instanceof TaskError) {
    return error.code === 'github_rate_limited'
      || error.code === 'github_unavailable'
      || error.code === 'github_response_unknown'
      || /^github_http_5\d\d$/.test(error.code)
      || error.code === 'github_http_429';
  }
  return false;
}

function renderWorkflowInputs(template: Record<string, string>, ctx: { prNumber: number; headSha: string; baseBranch: string; baseSha: string }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, raw] of Object.entries(template)) {
    out[k] = raw
      .replaceAll('{{pr_number}}', String(ctx.prNumber))
      .replaceAll('{{head_sha}}', ctx.headSha)
      .replaceAll('{{base_branch}}', ctx.baseBranch)
      .replaceAll('{{base_sha}}', ctx.baseSha);
  }
  return out;
}

/**
 * Serial platform merge queue execution engine (#609):
 * - Guarantees at most one PR is preparing, verifying, or merging per `(repository_id, base_branch)`.
 * - Supports both `temp_branch` (universal private-repo combined verification branch `launchpad-queue/<base>/pr-<N>-<sha>`)
 *   and `pr_checks_reverify` (PR-context gate repos like DigitalMate with `status:` + `check:` required checks and
 *   optional `workflow_dispatch` re-verification when base advances).
 * - Recovers cleanly across control-plane restarts without double-merging (`merging` reconciles GitHub PR state first).
 * - Verifies `merge_commit.tree.sha === verified_tree_sha` after merge (compatible with squash/rebase/merge), pausing the
 *   branch queue and alerting maintainers immediately on any mismatch.
 */
export class PlatformMergeQueueService {
  private readonly githubUrl: string;
  private readonly pollIntervalMs: number;
  private readonly orphanSweepMs: number;
  private readonly treeReadRetryDelaysMs: number[];
  private readonly automatic: boolean;
  private readonly now: () => number;
  private readonly log: (entry: Record<string, unknown>) => void;
  private readonly githubFactory?: PlatformMergeQueueOptions['githubFactory'];

  private pollTimer?: ReturnType<typeof setInterval>;
  private orphanTimer?: ReturnType<typeof setInterval>;
  private closed = false;
  private readonly inFlightQueues = new Map<string, Promise<void>>();
  private readonly pendingRewake = new Set<string>();
  private readonly activeWork = new Map<string, Set<Promise<void>>>();
  private readonly handledCommentKeys = new Set<string>();

  constructor(readonly store: Store, options: PlatformMergeQueueOptions = {}) {
    this.githubUrl = options.githubUrl || 'https://api.github.com';
    this.pollIntervalMs = Math.max(250, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.orphanSweepMs = Math.max(10_000, options.orphanSweepMs ?? DEFAULT_ORPHAN_SWEEP_MS);
    this.treeReadRetryDelaysMs = options.treeReadRetryDelaysMs ?? DEFAULT_TREE_READ_RETRY_DELAYS_MS;
    this.automatic = options.automatic !== false;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (entry => console.log(JSON.stringify({ scope: 'merge_queue', ...entry })));
    this.githubFactory = options.githubFactory;
    registerPlatformMergeQueue(store, this);
  }

  start(): void {
    if (this.closed) return;
    // Crash / restart recovery: immediately reconcile every active/in-flight queue.
    void this.recoverOnStartup().catch(error => {
      this.log({ event: 'startup_recovery_failed', error: String(error) });
    });
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        if (this.closed || this.store.isClosed) return;
        void this.tick().catch(error => this.log({ event: 'poll_failed', error: String(error) }));
      }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    }
    if (!this.orphanTimer) {
      this.orphanTimer = setInterval(() => {
        if (this.closed || this.store.isClosed) return;
        void this.sweepOrphanTempBranches().catch(error => this.log({ event: 'orphan_sweep_failed', error: String(error) }));
      }, this.orphanSweepMs);
      this.orphanTimer.unref?.();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = undefined; }
    if (this.orphanTimer) { clearInterval(this.orphanTimer); this.orphanTimer = undefined; }
    this.pendingRewake.clear();
    await Promise.allSettled([...this.inFlightQueues.values()]);
  }

  workingForProject(repositoryId: string): Promise<unknown>[] {
    return [...(this.activeWork.get(repositoryId) ?? [])];
  }

  /** Immediately wakes processing for a specific `(repositoryId, baseBranch)` queue (coalesced single-flight). */
  wake(repositoryId: string, baseBranch: string): void {
    if (this.closed || this.store.isClosed || !this.automatic) return;
    void this.runBranchSingleFlight(repositoryId, baseBranch, false);
  }

  /** Serializes all in-process runners for a given `(repositoryId, baseBranch)` so `wake`/`tick`/`recoverOnStartup` never race. */
  private async runBranchSingleFlight(repositoryId: string, baseBranch: string, waitForNextPass: boolean): Promise<void> {
    if (this.closed || this.store.isClosed) return;
    const key = `${repositoryId}:${baseBranch}`;
    const existing = this.inFlightQueues.get(key);
    if (existing) {
      if (waitForNextPass) {
        await existing;
        if (this.closed || this.store.isClosed) return;
        const again = this.inFlightQueues.get(key);
        if (again) {
          await again;
          return;
        }
      } else {
        this.pendingRewake.add(key);
        return existing;
      }
    }
    const run = this.processBranchQueue(repositoryId, baseBranch)
      .catch(error => {
        this.log({ event: 'branch_queue_error', repository_id: repositoryId, base_branch: baseBranch, error: String(error) });
      })
      .finally(() => {
        this.inFlightQueues.delete(key);
        const set = this.activeWork.get(repositoryId);
        if (set) {
          set.delete(run);
          if (!set.size) this.activeWork.delete(repositoryId);
        }
        if (!this.closed && !this.store.isClosed && this.pendingRewake.delete(key)) {
          void this.runBranchSingleFlight(repositoryId, baseBranch, false);
        }
      });
    this.inFlightQueues.set(key, run);
    let set = this.activeWork.get(repositoryId);
    if (!set) { set = new Set(); this.activeWork.set(repositoryId, set); }
    set.add(run);
    await run;
  }

  /** Runs one deterministic recovery pass over every active queue (used on startup and in tests). */
  async recoverOnStartup(): Promise<void> {
    if (this.closed || this.store.isClosed) return;
    const branches = await listPendingQueueBranches(this.store, { includeAllActive: true });
    for (const { repository_id, base_branch } of branches) {
      await this.runBranchSingleFlight(repository_id, base_branch, true);
    }
  }

  /** Runs one deterministic poll pass over every due queue (safe to invoke directly in tests). */
  async tick(): Promise<void> {
    if (this.closed || this.store.isClosed) return;
    const branches = await listPendingQueueBranches(this.store, { nowIso: new Date(this.now()).toISOString() });
    for (const { repository_id, base_branch } of branches) {
      await this.runBranchSingleFlight(repository_id, base_branch, true);
    }
  }

  /**
   * Handles GitHub webhook notifications for repositories using the platform merge queue:
   * - PR synchronize / draft / closed / base changed -> immediately evicts the PR and deletes its temp branch.
   * - PR review dismissed or changes_requested -> immediately re-checks Fork PR approval and evicts if revoked.
   * - check_run / check_suite / status / workflow_run -> wakes verification immediately.
   * - push to managed base branch -> wakes queue so base advance is noticed without waiting for poll.
   */
  async handleWebhook(repositoryId: string, event: string, payload: Json): Promise<void> {
    if (this.closed || this.store.isClosed || !repositoryId) return;
    try {
      if (event === 'pull_request') {
        const pr = payload.pull_request as any;
        const prNumber = Number(pr?.number);
        const action = String(payload.action || '').toLowerCase();
        if (!Number.isSafeInteger(prNumber) || prNumber < 1) return;
        const active = await readActiveEntryForPr(this.store, repositoryId, prNumber);
        if (!active) return;

        const liveHead = typeof pr?.head?.sha === 'string' ? pr.head.sha.toLowerCase() : '';
        const liveBase = typeof pr?.base?.ref === 'string' ? pr.base.ref : '';

        if (action === 'closed' && pr?.merged === true) {
          if (active.state === 'merging') {
            this.wake(repositoryId, active.base_branch);
          } else {
            await this.settleExternalMerge(active, typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : null);
          }
          return;
        }
        // Protect `merging` entries from concurrent webhook eviction; `stepMerge` re-runs preflightLivePr right before PUT /merge.
        if (active.state === 'merging') return;

        if (action === 'synchronize' || (liveHead && liveHead !== active.locked_head_sha)) {
          await this.evictEntry(active, 'head_sha_changed', `PR #${prNumber} 推送了新提交（${liveHead.slice(0, 12) || 'unknown'}），与入队锁定的 ${active.locked_head_sha.slice(0, 12)} 不一致，已移出队列。`);
          return;
        }
        if (action === 'converted_to_draft' || pr?.draft === true) {
          await this.evictEntry(active, 'pr_converted_to_draft', `PR #${prNumber} 已转为草稿（Draft），已移出合并队列。`);
          return;
        }
        if (action === 'closed') {
          await this.evictEntry(active, 'pr_closed', `PR #${prNumber} 已关闭未合入，已移出合并队列。`);
          return;
        }
        if (action === 'edited' && liveBase && liveBase !== active.base_branch) {
          await this.evictEntry(active, 'base_branch_changed', `PR #${prNumber} 目标分支已修改为 ${liveBase}，已移出 ${active.base_branch} 合并队列。`);
          return;
        }
      } else if (event === 'pull_request_review') {
        const pr = payload.pull_request as any;
        const review = payload.review as any;
        const prNumber = Number(pr?.number);
        const action = String(payload.action || '').toLowerCase();
        if (!Number.isSafeInteger(prNumber) || prNumber < 1) return;
        const active = await readActiveEntryForPr(this.store, repositoryId, prNumber);
        if (!active || active.state === 'merging') return;

        const reviewState = String(review?.state || '').toUpperCase();
        const reviewerId = review?.user?.id != null ? String(review.user.id) : '';
        const isHuman = review?.user?.type !== 'Bot' && Boolean(reviewerId);
        if (active.is_fork && isHuman && (action === 'dismissed' || reviewState === 'DISMISSED' || reviewState === 'CHANGES_REQUESTED')) {
          const isMaint = await githubMaintainer(this.store, repositoryId, reviewerId);
          if (isMaint) {
            const reason = reviewState === 'CHANGES_REQUESTED'
              ? `维护者 @${review?.user?.login || reviewerId} 对 Fork PR #${prNumber} 提交了修改要求（CHANGES_REQUESTED），已立即移出队列。`
              : `维护者 @${review?.user?.login || reviewerId} 撤销了对 Fork PR #${prNumber} 的批准，已立即移出队列。`;
            await this.evictEntry(active, 'fork_approval_revoked', reason);
            return;
          }
        }
      } else if (event === 'issue_comment') {
        await this.handleCommentCommand(repositoryId, payload);
      } else if (event === 'check_run' || event === 'check_suite' || event === 'status' || event === 'workflow_run') {
        let sha = '';
        let branch: string | null = null;
        let isGreenCompletion = false;
        if (event === 'status') {
          sha = typeof payload.sha === 'string' ? payload.sha.toLowerCase() : '';
          isGreenCompletion = String(payload.state || '').toLowerCase() === 'success';
        } else if (event === 'check_run') {
          const cr = payload.check_run as any;
          sha = typeof cr?.head_sha === 'string' ? cr.head_sha.toLowerCase() : '';
          branch = typeof cr?.check_suite?.head_branch === 'string' ? cr.check_suite.head_branch : null;
          isGreenCompletion = String(payload.action || '').toLowerCase() === 'completed'
            && PASSING_CHECK_WEBHOOK_CONCLUSIONS.has(String(cr?.conclusion || '').toLowerCase());
        } else if (event === 'check_suite') {
          const cs = payload.check_suite as any;
          sha = typeof cs?.head_sha === 'string' ? cs.head_sha.toLowerCase() : '';
          branch = typeof cs?.head_branch === 'string' ? cs.head_branch : null;
          isGreenCompletion = String(payload.action || '').toLowerCase() === 'completed'
            && PASSING_CHECK_WEBHOOK_CONCLUSIONS.has(String(cs?.conclusion || '').toLowerCase());
        } else if (event === 'workflow_run') {
          const wf = payload.workflow_run as any;
          sha = typeof wf?.head_sha === 'string' ? wf.head_sha.toLowerCase() : '';
          branch = typeof wf?.head_branch === 'string' ? wf.head_branch : null;
          isGreenCompletion = String(payload.action || '').toLowerCase() === 'completed'
            && PASSING_CHECK_WEBHOOK_CONCLUSIONS.has(String(wf?.conclusion || '').toLowerCase());
        }
        const parsedBranch = parseMergeQueueBranch(branch);
        if (parsedBranch) {
          this.wake(repositoryId, parsedBranch.baseRef);
          return;
        }
        if (sha) {
          const matches = await this.store.pg.sql`
            SELECT DISTINCT base_branch FROM merge_queue_entries
            WHERE repository_id = ${repositoryId}
              AND state IN ('verifying', 'preparing')
              AND (temp_commit_sha = ${sha} OR locked_head_sha = ${sha})
          `;
          for (const row of matches) {
            this.wake(repositoryId, String(row.base_branch));
          }
          if (!matches.length && isGreenCompletion && /^[a-f0-9]{40}$/.test(sha)) {
            await this.maybeAutoReenqueueRepairedBotPr(repositoryId, sha);
          }
        }
      } else if (event === 'push') {
        const ref = typeof payload.ref === 'string' ? payload.ref : '';
        if (!ref.startsWith('refs/heads/')) return;
        const pushedBranch = ref.slice('refs/heads/'.length);
        const afterSha = typeof payload.after === 'string' ? payload.after.toLowerCase() : '';
        if (!pushedBranch || !afterSha) return;
        const rows = await this.store.pg.sql`
          SELECT id, candidate_base_sha FROM merge_queue_entries
          WHERE repository_id = ${repositoryId} AND base_branch = ${pushedBranch}
            AND state IN ('preparing', 'verifying')
          LIMIT 1
        `;
        if (rows.length && String(rows[0]!.candidate_base_sha || '') !== afterSha) {
          this.wake(repositoryId, pushedBranch);
        }
      }
    } catch (error) {
      this.log({ event: 'webhook_error', repository_id: repositoryId, github_event: event, error: String(error) });
    }
  }

  /**
   * Handles deterministic PR comment commands (`/enqueue`, `/merge-queue`, `/dequeue`, `/merge-queue remove`)
   * posted by verified human repository maintainers (#609 Step 2). Only activates for repositories that have
   * enabled LaunchPad's platform merge queue (or hold an active queue entry for `/dequeue`).
   */
  private async handleCommentCommand(repositoryId: string, payload: Json): Promise<void> {
    if (String(payload.action || '').toLowerCase() !== 'created') return;
    const issue = payload.issue as any;
    const comment = payload.comment as any;
    if (!issue?.pull_request || !comment || typeof comment !== 'object') return;
    const prNumber = Number(issue.number);
    if (!Number.isSafeInteger(prNumber) || prNumber < 1) return;
    const body = typeof comment.body === 'string' ? comment.body : '';
    if (!body || /<!--\s*dept-bot[:-]/.test(body)) return;
    const commenter = comment.user as any;
    if (!commenter || commenter.type === 'Bot' || commenter.id == null) return;
    const commenterId = String(commenter.id);
    const commenterLogin = String(commenter.login || commenterId);
    if (commenterLogin.toLowerCase().endsWith('[bot]')) return;

    const cmd = parseMergeQueueCommentCommand(body);
    if (!cmd) return;

    const policy = await readPolicy(this.store, repositoryId);
    if (!policy?.enabled) return;

    const configs = await listMergeQueueConfigs(this.store, repositoryId);
    const hasEnabledQueue = configs.some(c => c.enabled);
    const existingActive = await readActiveEntryForPr(this.store, repositoryId, prNumber);
    if (!hasEnabledQueue && !existingActive) return;

    const isMaint = await githubMaintainer(this.store, repositoryId, commenterId);
    if (!isMaint) {
      this.store.audit('system', 'merge_queue.comment_denied', `${repositoryId}#${prNumber}:${cmd.action}:user=${commenterLogin}`, repositoryId);
      return;
    }

    const commentId = comment.id != null ? String(comment.id) : `${prNumber}:${Date.now()}`;
    const commentKey = `${repositoryId}:${commentId}`;
    const refTag = `github_comment:${commentId}`;
    const marker = `<!-- dept-bot:merge-queue-cmd:${commentId} -->`;
    const repo = await readRepository(this.store, repositoryId);
    if (!repo) return;

    // Fast in-process idempotency for redelivered webhooks across enqueue, refusal, and dequeue paths.
    if (this.handledCommentKeys.has(commentKey)) return;

    const markHandled = () => {
      this.handledCommentKeys.add(commentKey);
      if (this.handledCommentKeys.size > 2000) {
        const oldest = this.handledCommentKeys.values().next().value;
        if (oldest !== undefined) this.handledCommentKeys.delete(oldest);
      }
    };

    const alreadyRepliedOnGithub = async (github: GitHub): Promise<boolean> => {
      const existing = await github.pages(github.path(`/issues/${prNumber}/comments`)).catch(() => []);
      if (Array.isArray(existing) && existing.some(c => typeof c?.body === 'string' && c.body.includes(marker))) {
        markHandled();
        return true;
      }
      return false;
    };

    const postReply = async (github: GitHub, text: string) => {
      markHandled();
      await github.request('POST', github.path(`/issues/${prNumber}/comments`), {
        body: `${text}\n\n${marker}`,
      }).catch(error => {
        this.log({ event: 'comment_reply_failed', repository_id: repositoryId, pr_number: prNumber, error: String(error) });
      });
    };

    // GitHub App installation tokens require BOTH `issues: write` and `pull_requests: write` to post comments on a PR
    // via `POST /issues/{prNumber}/comments`; keep both in optionalPermissions so read-only/minimal installs still work.
    const prCommentOptionalPermissions = { issues: 'write', pull_requests: 'write' };

    if (cmd.action === 'dequeue') {
      await this.withGithub(repo, { metadata: 'read' }, async github => {
        if (await alreadyRepliedOnGithub(github)) return;
        if (!existingActive) {
          await postReply(github, `PR #${prNumber} 当前不在 LaunchPad 平台合并队列中。`);
          return;
        }
        if (existingActive.state === 'merging') {
          await postReply(github, `PR #${prNumber} 正在执行合入，暂不可移出合并队列。`);
          return;
        }
        const removed = await this.evictEntry(
          existingActive,
          'cancelled_by_user',
          `已由维护者 @${commenterLogin} 通过 PR 评论移出队列。`,
          'cancelled',
        );
        if (!removed) {
          const latest = await readQueueEntryById(this.store, repositoryId, existingActive.id);
          if (latest?.state === 'merging') {
            await postReply(github, `PR #${prNumber} 正在执行合入，暂不可移出合并队列。`);
          } else {
            await postReply(github, `PR #${prNumber} 当前已不在合并队列中。`);
          }
          return;
        }
        await postReply(github, `已由 @${commenterLogin} 将 PR #${prNumber} 移出 \`${existingActive.base_branch}\` 平台合并队列并清理临时分支。`);
      }, prCommentOptionalPermissions);
      return;
    }

    // Webhook redelivery idempotency: if this exact comment already enqueued an entry, skip quietly.
    const dup = await this.store.pg.sql`
      SELECT id FROM merge_queue_entries
      WHERE repository_id = ${repositoryId} AND merge_request_ref = ${refTag}
      LIMIT 1
    `;
    if (dup.length) {
      markHandled();
      return;
    }

    await this.withGithub(repo, { pull_requests: 'read', contents: 'read', metadata: 'read' }, async github => {
      if (await alreadyRepliedOnGithub(github)) return;
      if (!covers(projectCeiling(this.store, repositoryId, policy), 'merge')) {
        await postReply(github, `无法将 PR #${prNumber} 加入平台合并队列：当前项目权限上限低于「可合并」，请先在控制台「能力与交付权限」调整上限。`);
        return;
      }

      const pr = await github.request('GET', github.path(`/pulls/${prNumber}`), undefined, true);
      if (!pr || pr.state !== 'open' || pr.merged === true) {
        await postReply(github, `PR #${prNumber} 当前不是开放状态，无法加入平台合并队列。`);
        return;
      }
      if (pr.draft === true) {
        await postReply(github, `PR #${prNumber} 当前为草稿（Draft），请先标记为 Ready for review 后再入队。`);
        return;
      }
      if (pr.mergeable === false) {
        await postReply(github, `PR #${prNumber} 存在合并冲突，请先解决冲突后再入队。`);
        return;
      }
      const headSha = typeof pr.head?.sha === 'string' ? pr.head.sha.toLowerCase() : '';
      if (!/^[a-f0-9]{40}$/.test(headSha)) {
        await postReply(github, `无法读取 PR #${prNumber} 当前 head 提交，暂不能入队。`);
        return;
      }
      if (cmd.expectedSha && !headSha.startsWith(cmd.expectedSha)) {
        await postReply(github, `PR #${prNumber} 当前最新提交为 \`${headSha.slice(0, 12)}\`，与评论指定的 \`${cmd.expectedSha}\` 不一致，本次未入队。`);
        return;
      }

      const wfCheck = await verifyPullRequestNoWorkflowChanges(github, prNumber);
      if (!wfCheck.ok) {
        await postReply(github, `无法将 PR #${prNumber} 加入平台合并队列：${wfCheck.detail}`);
        return;
      }

      const baseBranch = String(pr.base?.ref || policy.base_branch || 'main');
      const routeResult = await resolveMergeRoute(this.store, github, repositoryId, baseBranch);
      if (!routeResult.ok) {
        await postReply(github, `无法将 PR #${prNumber} 加入合并队列：${routeResult.detail}`);
        return;
      }
      if (routeResult.route === 'github_native_queue') {
        await postReply(github, `目标分支 \`${baseBranch}\` 已启用 GitHub 原生 Merge Queue，请在 GitHub PR 页面直接使用「Merge when ready」入队。`);
        return;
      }
      if (routeResult.route !== 'platform_queue') {
        await postReply(github, `目标分支 \`${baseBranch}\` 尚未开启 LaunchPad 平台合并队列。`);
        return;
      }

      const gate = await approvalGateMergeDecision({
        store: this.store,
        repositoryId,
        prNumber,
        headSha,
        initiator: 'github_write',
        via: 'enqueue',
      });
      if (!gate.allowed) {
        await postReply(github, `审批门禁暂不允许 PR #${prNumber} 入队：${gate.detail}`);
        return;
      }

      // Fork PR TOCTOU & prefix-collision defense: a bare `/enqueue` or short-prefix comment cannot prove which
      // exact commit the maintainer reviewed (a fork author could craft a colliding short prefix and push before
      // webhook delivery). Allow explicit comment override on a Fork PR ONLY when the comment pins the full
      // 40-character commit SHA matching `headSha`; otherwise require an existing GitHub `APPROVED` review pinned
      // to `headSha`. Same-repository PRs may still use short 7–40 char prefixes or bare `/enqueue`.
      const isFork = isForkPullRequest(pr);
      const hasFullExactSha = Boolean(cmd.expectedSha && /^[0-9a-f]{40}$/.test(cmd.expectedSha) && cmd.expectedSha === headSha);
      const explicitApprover = !isFork || hasFullExactSha
        ? `explicit:comment:${commenterId}:${commenterLogin}`
        : null;

      const enqueued = await enqueuePlatformMergeQueue({
        store: this.store,
        reader: github,
        repositoryId,
        pr,
        headSha,
        baseBranch,
        enqueuedBy: `github_comment:${commenterLogin}`,
        enqueuedSource: 'github_write',
        mergeRequestRef: refTag,
        explicitMaintainerApprover: explicitApprover,
      });
      if (!enqueued.ok) {
        const extraHint = isFork && enqueued.code === 'fork_pr_maintainer_approval_required'
          ? `（请先对该提交提交 APPROVED 检视，或评论 \`/enqueue ${headSha}\` 锁定完整 40 位提交哈希后入队。）`
          : '';
        await postReply(github, `无法将 PR #${prNumber} 加入平台合并队列：${enqueued.detail}${extraHint}`);
        return;
      }

      const rank = enqueued.alreadyQueued ? await readActiveEntryRank(this.store, enqueued.entry) : enqueued.queueRank;
      const msg = enqueued.alreadyQueued
        ? `PR #${prNumber}（提交 \`${headSha.slice(0, 12)}\`）已在 \`${baseBranch}\` 平台合并队列中（当前排位 #${rank}）。`
        : `已由 @${commenterLogin} 将 PR #${prNumber}（提交 \`${headSha.slice(0, 12)}\`）加入 \`${baseBranch}\` 平台合并队列（当前排位 #${rank}）。平台将按序自动运行门禁，验证通过且主干与 PR 未变动后自动合入。`;
      this.store.audit('system', 'merge_queue.comment_enqueued', `${repositoryId}#${prNumber}@${headSha.slice(0, 12)}:by=${commenterLogin}`, repositoryId);
      await postReply(github, msg);
    }, prCommentOptionalPermissions);
  }

  /**
   * Automatically re-enqueues a repaired bot PR after a green check/status arrives on its new head SHA,
   * strictly when:
   * - The PR is an owned bot PR whose immediately preceding platform queue entry failed with a repairable
   *   failure (`required_checks_failed`, `merge_conflict`, `verification_timeout`, `unverified_status_origin`)
   *   within 24 hours on an older head SHA (never re-enqueuing manually cancelled, closed, or already-tried heads);
   * - Project policy allows automatic bot merging (`!mergeNeedsRequest(policy, true)` — only under `allow_all`,
   *   preserving human-control default under `disallow` / `non_bot_only`) and `capability_ceiling` covers `merge`;
   * - All unified hard gates pass (no `.github/workflows/`, non-draft, non-conflicted, `approvalGateMergeDecision`
   *   with `automatic: true`, and Mode B required checks green on the repaired head).
   */
  private async maybeAutoReenqueueRepairedBotPr(repositoryId: string, headSha: string): Promise<void> {
    const botRows = await this.store.pg.sql`
      SELECT number FROM bot_pull_requests
      WHERE repository_id = ${repositoryId} AND sha = ${headSha}
      LIMIT 5
    `;
    if (!botRows.length) return;

    const policy = await readPolicy(this.store, repositoryId);
    if (!policy?.enabled || !covers(projectCeiling(this.store, repositoryId, policy), 'merge')) return;
    if (mergeNeedsRequest(autoMergePolicy(this.store, repositoryId, policy), true)) return;

    const repo = await readRepository(this.store, repositoryId);
    if (!repo) return;
    const nowMs = this.now();
    const sinceIso = new Date(nowMs - BOT_REPAIR_REENQUEUE_WINDOW_MS).toISOString();

    for (const row of botRows) {
      const prNumber = Number(row.number);
      if (!Number.isSafeInteger(prNumber) || prNumber < 1) continue;
      if (await readActiveEntryForPr(this.store, repositoryId, prNumber)) continue;

      const prev = await readLatestFinishedEntryForPr(this.store, repositoryId, prNumber);
      if (!prev || prev.state !== 'removed' || !prev.failure_code || !REPAIRABLE_QUEUE_FAILURE_CODES.has(prev.failure_code)) continue;
      if (prev.locked_head_sha === headSha) continue;
      const finishedMs = prev.finished_at ? Date.parse(prev.finished_at) : NaN;
      if (!Number.isFinite(finishedMs) || nowMs - finishedMs > BOT_REPAIR_REENQUEUE_WINDOW_MS) continue;
      // Never auto-reenqueue a head that was already attempted and finished before.
      if (await readLatestFinishedEntryForPrHead(this.store, repositoryId, prNumber, headSha)) continue;
      if ((await countBotRepairReenqueues(this.store, repositoryId, prNumber, sinceIso)) >= MAX_BOT_REPAIR_REENQUEUES_24H) continue;

      const cfg = await readMergeQueueConfig(this.store, repositoryId, prev.base_branch);
      if (!cfg || !cfg.enabled || cfg.paused) continue;

      const gate = await approvalGateMergeDecision({
        store: this.store,
        repositoryId,
        prNumber,
        headSha,
        initiator: 'approval_check',
        via: 'enqueue',
        automatic: true,
      });
      if (!gate.allowed) continue;

      await this.withGithub(repo, { pull_requests: 'read', contents: 'read', checks: 'read', statuses: 'read', metadata: 'read' }, async github => {
        const pr = await github.request('GET', github.path(`/pulls/${prNumber}`), undefined, true);
        if (!pr || pr.state !== 'open' || pr.merged === true || pr.draft === true || pr.mergeable === false) return;
        const liveHead = typeof pr.head?.sha === 'string' ? pr.head.sha.toLowerCase() : '';
        if (liveHead !== headSha || String(pr.base?.ref || '') !== prev.base_branch) return;

        const wfCheck = await verifyPullRequestNoWorkflowChanges(github, prNumber);
        if (!wfCheck.ok) return;

        const routeResult = await resolveMergeRoute(this.store, github, repositoryId, prev.base_branch);
        if (!routeResult.ok || routeResult.route !== 'platform_queue') return;

        const requiredChecks = await listRequiredChecks(this.store, repositoryId, prev.base_branch);
        if (!requiredChecks.length) return;
        const { runs, statuses } = await this.fetchCommitChecks(github, repositoryId, headSha);
        const evalRes = evaluateRequiredChecks(requiredChecks, runs, statuses);
        if (cfg.validation_mode === 'pr_checks_reverify') {
          if (evalRes.overall !== 'passed') return;
        } else if (evalRes.overall === 'failed') {
          return;
        }

        const enqueued = await enqueuePlatformMergeQueue({
          store: this.store,
          reader: github,
          repositoryId,
          pr,
          headSha,
          baseBranch: prev.base_branch,
          enqueuedBy: 'bot_repair',
          enqueuedSource: 'github_write',
          mergeRequestRef: `bot_repair_reenqueue:${prev.id}`,
          explicitMaintainerApprover: null,
        });
        if (enqueued.ok && !enqueued.alreadyQueued) {
          this.store.audit('system', 'merge_queue.bot_repair_reenqueued', `${repositoryId}#${prNumber}@${headSha.slice(0, 12)}:prev=${prev.id}`, repositoryId);
        }
      });
    }
  }

  /** Cancels/removes an entry, settles pending console merge requests, deletes its temporary branch, and wakes the next queued PR. */
  async evictEntry(entry: MergeQueueEntryRow, failureCode: string, failureReason: string, outcome: 'removed' | 'cancelled' = 'removed'): Promise<MergeQueueEntryRow | null> {
    if (entry.state === 'merging') return null;
    const updated = await removeActiveQueueEntry(this.store, entry.repository_id, { entryId: entry.id }, outcome, failureCode, failureReason);
    if (!updated) return null;
    this.store.audit('system', `merge_queue.${outcome}`, `${entry.repository_id}#${entry.pr_number}:${failureCode}`, entry.repository_id);
    await this.settleUnmergedTaskMergeRequests(updated, outcome, failureCode);
    const tempBranch = updated.temp_branch || entry.temp_branch;
    if (tempBranch) {
      await this.cleanupTempBranchSafe(entry.repository_id, tempBranch);
    }
    if (outcome === 'removed' && updated.merge_request_ref?.startsWith('github_comment:')) {
      const repo = await readRepository(this.store, entry.repository_id);
      if (repo) {
        await this.postCommentEnqueuedEvictionNotice(repo, updated, failureCode, failureReason);
      }
    }
    this.wake(entry.repository_id, entry.base_branch);
    return updated;
  }

  /** Periodically deletes orphaned `launchpad-queue/*` branches across enabled AND disabled repos that ever used temp branches. */
  async sweepOrphanTempBranches(): Promise<{ scannedRepos: number; deletedBranches: string[] }> {
    const deletedBranches: string[] = [];
    const repoIds = await listTempBranchSweepRepoIds(this.store);
    for (const repoId of repoIds) {
      if (this.closed || this.store.isClosed) break;
      const repo = await readRepository(this.store, repoId);
      if (!repo) continue;
      try {
        const activeBranches = await listActiveTempBranches(this.store, repoId);
        await this.withGithub(repo, { contents: 'write', metadata: 'read' }, async github => {
          const refs = await github.request('GET', github.path('/git/matching-refs/heads/launchpad-queue/'), undefined, true);
          if (!Array.isArray(refs)) return;
          // Re-read active branches after listing so a newly created branch isn't treated as orphan.
          const freshActive = await listActiveTempBranches(this.store, repoId);
          for (const ref of refs) {
            const fullRef = typeof ref?.ref === 'string' ? ref.ref : '';
            if (!fullRef.startsWith('refs/heads/launchpad-queue/')) continue;
            const branch = fullRef.slice('refs/heads/'.length);
            if (activeBranches.has(branch) || freshActive.has(branch)) continue;
            await this.deleteTempBranch(github, branch);
            deletedBranches.push(`${repo.full_name}:${branch}`);
          }
        });
      } catch (error) {
        this.log({ event: 'orphan_sweep_repo_failed', repository_id: repoId, error: String(error) });
      }
    }
    return { scannedRepos: repoIds.length, deletedBranches };
  }

  /** Processes a single `(repositoryId, baseBranch)` serial queue until it blocks waiting on CI or becomes empty/paused. */
  async processBranchQueue(repositoryId: string, baseBranch: string): Promise<void> {
    const repo = await readRepository(this.store, repositoryId);
    if (!repo) return;
    const policy = await readPolicy(this.store, repositoryId);
    if (!policy?.enabled) return;

    // Loop within the branch so finishing/removing one entry immediately promotes the next queued PR.
    for (let step = 0; step < 32; step++) {
      if (this.closed || this.store.isClosed) return;
      const claimed = await claimQueueHead(this.store, repositoryId, baseBranch);
      if (!claimed) return;
      const { entry, config, requiredChecks } = claimed;
      let progressed = false;

      try {
        if (entry.state === 'preparing') {
          progressed = await this.stepPrepare(repo, entry, config, requiredChecks);
        } else if (entry.state === 'verifying') {
          progressed = await this.stepVerify(repo, entry, config, requiredChecks);
        } else if (entry.state === 'merging') {
          progressed = await this.stepMerge(repo, entry, config);
        }
      } catch (error) {
        if (isTransientGithubError(error)) {
          const retryMs = error instanceof TaskError && error.retryAfterMs
            ? Math.min(Math.max(error.retryAfterMs, 5_000), 15 * 60_000)
            : 30_000;
          await updateQueueEntry(this.store, entry.id, repositoryId, baseBranch, {
            nextPollAt: new Date(this.now() + retryMs).toISOString(),
          });
          this.log({
            event: 'transient_retry',
            repository_id: repositoryId,
            base_branch: baseBranch,
            pr_number: entry.pr_number,
            state: entry.state,
            retry_ms: retryMs,
            error: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        const reason = error instanceof Error ? error.message : String(error);
        this.log({
          event: 'queue_execution_error',
          repository_id: repositoryId,
          base_branch: baseBranch,
          pr_number: entry.pr_number,
          state: entry.state,
          error: reason,
        });
        await this.failAndRemove(repo, entry, 'queue_execution_error', `合并队列处理失败：${reason}`);
        progressed = true;
      }

      if (!progressed) return;
    }
  }

  private async stepPrepare(
    repo: Row,
    entry: MergeQueueEntryRow,
    config: MergeQueueConfigRow,
    requiredChecks: RequiredCheckRow[],
  ): Promise<boolean> {
    if (!requiredChecks.length) {
      await this.failAndRemove(repo, entry, 'required_checks_empty', `目标分支 ${entry.base_branch} 未配置任何必需检查，已移出队列。`);
      return true;
    }
    if (entry.attempt > MAX_BASE_ADVANCE_ATTEMPTS) {
      await this.failAndRemove(repo, entry, 'max_reverify_attempts', `PR #${entry.pr_number} 因主干连续前进重验超过 ${MAX_BASE_ADVANCE_ATTEMPTS} 次上限，已移出队列。`);
      return true;
    }

    const permissions: Record<string, string> = entry.validation_mode === 'temp_branch'
      ? { contents: 'write', pull_requests: 'read', checks: 'read', statuses: 'read', metadata: 'read' }
      : { contents: 'read', pull_requests: 'read', checks: 'read', statuses: 'read', ...(config.reverify_workflow ? { actions: 'write' } : {}), metadata: 'read' };

    return this.withGithub(repo, permissions, async github => {
      const checkPr = await this.preflightLivePr(github, entry);
      if (!checkPr.ok) {
        if (checkPr.alreadyMerged) {
          await this.settleExternalMerge(entry, checkPr.mergeCommitSha ?? null, github);
        } else {
          await this.failAndRemove(repo, entry, checkPr.code, checkPr.reason, github);
        }
        return true;
      }
      const pr = checkPr.pr;
      const baseRefObj = await github.request('GET', github.path(`/git/ref/heads/${encodeRef(entry.base_branch)}`));
      const liveBaseSha = String(baseRefObj?.object?.sha || '').toLowerCase();
      if (!/^[a-f0-9]{40}$/.test(liveBaseSha)) {
        await this.failAndRemove(repo, entry, 'base_branch_missing', `无法解析目标分支 ${entry.base_branch} 的最新提交。`, github);
        return true;
      }

      if (entry.validation_mode === 'temp_branch') {
        const tempBranch = buildTempQueueBranch(entry.base_branch, entry.pr_number, entry.locked_head_sha);
        // Clean up any stale branch of the same name before creating the combined commit.
        if (entry.temp_branch && entry.temp_branch !== tempBranch) {
          await this.deleteTempBranch(github, entry.temp_branch);
        }
        await this.deleteTempBranch(github, tempBranch);
        // Persist ownership of `tempBranch` BEFORE creating the Git ref so a concurrent orphan sweep cannot delete it.
        const claimedRef = await updateQueueEntry(this.store, entry.id, entry.repository_id, entry.base_branch, {
          candidateBaseSha: liveBaseSha,
          tempBranch,
        });
        if (!claimedRef || claimedRef.state !== 'preparing') {
          return true;
        }
        await github.request('POST', github.path('/git/refs'), {
          ref: `refs/heads/${tempBranch}`,
          sha: liveBaseSha,
        });

        let tempCommitSha = liveBaseSha;
        let verifiedTreeSha: string | null = null;
        try {
          const merged = await github.request('POST', github.path('/merges'), {
            base: tempBranch,
            head: entry.locked_head_sha,
            commit_message: `LaunchPad merge queue verification for PR #${entry.pr_number} (${entry.locked_head_sha.slice(0, 12)})`,
          });
          if (merged && typeof merged.sha === 'string') {
            tempCommitSha = merged.sha.toLowerCase();
            verifiedTreeSha = typeof merged.commit?.tree?.sha === 'string'
              ? merged.commit.tree.sha.toLowerCase()
              : null;
          }
        } catch (error) {
          await this.deleteTempBranch(github, tempBranch);
          if (error instanceof TaskError && error.code === 'github_http_409') {
            await this.failAndRemove(repo, entry, 'merge_conflict', `PR #${entry.pr_number} 与最新 ${entry.base_branch}（${liveBaseSha.slice(0, 12)}）存在合并冲突，已移出队列。`, github);
            return true;
          }
          throw error;
        }

        if (!verifiedTreeSha) {
          const commitObj = await github.request('GET', github.path(`/git/commits/${tempCommitSha}`), undefined, true);
          verifiedTreeSha = typeof commitObj?.tree?.sha === 'string' ? commitObj.tree.sha.toLowerCase() : null;
        }
        if (!verifiedTreeSha || !/^[a-f0-9]{40}$/.test(verifiedTreeSha)) {
          await this.deleteTempBranch(github, tempBranch);
          await this.failAndRemove(repo, entry, 'verified_tree_unavailable', `无法读取 PR #${entry.pr_number} 临时组合提交的树哈希，按一致性策略已移出队列。`, github);
          return true;
        }

        const nowIso = new Date(this.now()).toISOString();
        const updated = await updateQueueEntry(this.store, entry.id, entry.repository_id, entry.base_branch, {
          state: 'verifying',
          candidateBaseSha: liveBaseSha,
          tempBranch,
          tempCommitSha,
          verifiedTreeSha,
          verificationStartedAt: nowIso,
          nextPollAt: new Date(this.now() + this.pollIntervalMs).toISOString(),
        });
        if (!updated || updated.state !== 'verifying') {
          await this.deleteTempBranch(github, tempBranch);
          return true;
        }
        return false;
      }

      // Mode B: `pr_checks_reverify` — keep PR branch untouched, verify required checks on original PR `locked_head_sha`
      // and ensure checks cover the latest base commit (re-dispatching configured workflow when base advanced).
      if (pr.mergeable === false) {
        await this.failAndRemove(repo, entry, 'merge_conflict', `PR #${entry.pr_number} 与最新 ${entry.base_branch} 存在合并冲突，已移出队列。`, github);
        return true;
      }

      const compare = await github.request(
        'GET',
        github.path(`/compare/${liveBaseSha}...${entry.locked_head_sha}`),
        undefined,
        true,
      );
      const behindBy = Number(compare?.behind_by ?? 0);
      const prBaseSha = typeof pr.base?.sha === 'string' ? pr.base.sha.toLowerCase() : '';
      const baseAdvanced = behindBy > 0 || (Boolean(prBaseSha) && prBaseSha !== liveBaseSha);

      const verifiedTreeSha = await this.resolvePrVirtualMergeTree(github, pr, liveBaseSha, entry.locked_head_sha);

      const nowIso = new Date(this.now()).toISOString();
      if (baseAdvanced) {
        // Never trust pusher-controlled commit timestamps (`committer.date`/`author.date`) to reuse old green checks
        // after base advances; always dispatch the configured reverify workflow anchored to our server clock, or remove.
        if (config.reverify_workflow) {
          if (entry.reverify_dispatched_base_sha !== liveBaseSha) {
            const inputs = renderWorkflowInputs(config.reverify_workflow_inputs, {
              prNumber: entry.pr_number,
              headSha: entry.locked_head_sha,
              baseBranch: entry.base_branch,
              baseSha: liveBaseSha,
            });
            const workflowId = config.reverify_workflow.replace(/^\.github\/workflows\//, '');
            await github.request(
              'POST',
              github.path(`/actions/workflows/${encodeURIComponent(workflowId)}/dispatches`),
              { ref: entry.base_branch, ...(Object.keys(inputs).length ? { inputs } : {}) },
            );
            await updateQueueEntry(this.store, entry.id, entry.repository_id, entry.base_branch, {
              state: 'verifying',
              candidateBaseSha: liveBaseSha,
              verifiedTreeSha,
              reverifyDispatchedBaseSha: liveBaseSha,
              reverifyDispatchedAt: nowIso,
              verificationStartedAt: nowIso,
              nextPollAt: new Date(this.now() + this.pollIntervalMs).toISOString(),
            });
            return false;
          }
        } else {
          await this.failAndRemove(
            repo,
            entry,
            'base_advanced_reverify_required',
            `目标分支 ${entry.base_branch} 已前进至 ${liveBaseSha.slice(0, 12)}，PR #${entry.pr_number} 需基于新主干重新验证，但未配置复验工作流，已移出队列。`,
            github,
          );
          return true;
        }
      }

      await updateQueueEntry(this.store, entry.id, entry.repository_id, entry.base_branch, {
        state: 'verifying',
        candidateBaseSha: liveBaseSha,
        verifiedTreeSha,
        verificationStartedAt: entry.verification_started_at ?? nowIso,
        nextPollAt: new Date(this.now()).toISOString(),
      });
      // Immediately evaluate in the next loop iteration so already-green PRs (when base hasn't moved) merge right away.
      return true;
    });
  }

  private async stepVerify(
    repo: Row,
    entry: MergeQueueEntryRow,
    config: MergeQueueConfigRow,
    requiredChecks: RequiredCheckRow[],
  ): Promise<boolean> {
    if (!requiredChecks.length) {
      await this.failAndRemove(repo, entry, 'required_checks_empty', `目标分支 ${entry.base_branch} 未配置必需检查，已移出队列。`);
      return true;
    }

    const permissions: Record<string, string> = entry.validation_mode === 'temp_branch'
      ? { contents: 'write', pull_requests: 'read', checks: 'read', statuses: 'read', metadata: 'read' }
      : { contents: 'read', pull_requests: 'read', checks: 'read', statuses: 'read', metadata: 'read' };
    const optionalPermissions: Record<string, string> | undefined = entry.validation_mode === 'pr_checks_reverify'
      ? { actions: 'read' }
      : undefined;

    return this.withGithub(repo, permissions, async github => {
      const checkPr = await this.preflightLivePr(github, entry);
      if (!checkPr.ok) {
        if (checkPr.alreadyMerged) {
          await this.settleExternalMerge(entry, checkPr.mergeCommitSha ?? null, github);
        } else {
          await this.failAndRemove(repo, entry, checkPr.code, checkPr.reason, github);
        }
        return true;
      }
      const pr = checkPr.pr;

      // Check whether the target branch moved since verification started.
      const baseRefObj = await github.request('GET', github.path(`/git/ref/heads/${encodeRef(entry.base_branch)}`));
      const liveBaseSha = String(baseRefObj?.object?.sha || '').toLowerCase();
      if (liveBaseSha && entry.candidate_base_sha && liveBaseSha !== entry.candidate_base_sha) {
        if (entry.temp_branch) {
          await this.deleteTempBranch(github, entry.temp_branch);
        }
        await updateQueueEntry(this.store, entry.id, entry.repository_id, entry.base_branch, {
          state: 'preparing',
          candidateBaseSha: null,
          tempBranch: null,
          tempCommitSha: null,
          verifiedTreeSha: null,
          reverifyDispatchedBaseSha: null,
          reverifyDispatchedAt: null,
          verificationStartedAt: null,
          incrementAttempt: true,
          nextPollAt: new Date(this.now()).toISOString(),
        });
        return true;
      }

      const targetSha = entry.validation_mode === 'temp_branch'
        ? (entry.temp_commit_sha || '')
        : entry.locked_head_sha;
      if (!/^[a-f0-9]{40}$/.test(targetSha)) {
        // Recover broken verifying row by re-preparing cleanly.
        await updateQueueEntry(this.store, entry.id, entry.repository_id, entry.base_branch, {
          state: 'preparing',
          incrementAttempt: true,
          nextPollAt: new Date(this.now()).toISOString(),
        });
        return true;
      }

      const { runs, statuses } = await this.fetchCommitChecks(github, entry.repository_id, targetSha);
      const minUpdatedAtMs = entry.validation_mode === 'pr_checks_reverify' && entry.reverify_dispatched_at
        ? Date.parse(entry.reverify_dispatched_at)
        : null;
      const expectedBaseSha = entry.validation_mode === 'pr_checks_reverify' && minUpdatedAtMs !== null
        ? entry.candidate_base_sha
        : null;
      const verifiedActionRunIds = expectedBaseSha && minUpdatedAtMs !== null
        ? await this.resolveVerifiedActionRunIds(github, entry, requiredChecks, statuses, minUpdatedAtMs, expectedBaseSha)
        : undefined;
      const evalResult = evaluateRequiredChecks(requiredChecks, runs, statuses, {
        minUpdatedAtMs,
        expectedBaseSha,
        verifiedActionRunIds,
        repoFullName: github.fullName,
      });

      if (evalResult.overall === 'failed') {
        const failedNames = evalResult.failed.map(i => `${i.display_name}（${i.raw_conclusion || 'failure'}）`).join('、');
        await this.failAndRemove(
          repo,
          entry,
          'required_checks_failed',
          `必需检查未通过：${failedNames}，PR #${entry.pr_number} 已移出合并队列。`,
          github,
        );
        return true;
      }

      if (evalResult.overall === 'passed') {
        if (entry.validation_mode === 'pr_checks_reverify' && pr.mergeable === false) {
          await this.failAndRemove(repo, entry, 'merge_conflict', `PR #${entry.pr_number} 与最新 ${entry.base_branch} 存在合并冲突，已移出队列。`, github);
          return true;
        }
        let verifiedTreeSha = entry.verified_tree_sha;
        if (entry.validation_mode === 'pr_checks_reverify') {
          verifiedTreeSha = await this.resolvePrVirtualMergeTree(github, pr, liveBaseSha, entry.locked_head_sha);
        }
        if (!verifiedTreeSha || !/^[a-f0-9]{40}$/i.test(verifiedTreeSha)) {
          // Wait for GitHub to finish computing the PR's virtual merge commit & tree SHA rather than merging without a tree baseline.
          const startedMs = entry.verification_started_at ? Date.parse(entry.verification_started_at) : Date.parse(entry.created_at);
          const timeoutMs = config.timeout_minutes * 60_000;
          if (Number.isFinite(startedMs) && this.now() - startedMs >= timeoutMs) {
            await this.failAndRemove(
              repo,
              entry,
              'verified_tree_unavailable',
              `PR #${entry.pr_number} 必需检查已通过，但超过 ${config.timeout_minutes} 分钟仍未获取到可核验的合并树哈希，已按一致性策略移出队列。`,
              github,
            );
            return true;
          }
          await updateQueueEntry(this.store, entry.id, entry.repository_id, entry.base_branch, {
            nextPollAt: new Date(this.now() + this.pollIntervalMs).toISOString(),
          });
          return false;
        }
        await updateQueueEntry(this.store, entry.id, entry.repository_id, entry.base_branch, {
          state: 'merging',
          verifiedTreeSha,
          nextPollAt: new Date(this.now()).toISOString(),
        });
        return true;
      }

      // Still pending or missing required checks -> enforce configured timeout (missing NEVER treated as passed).
      const startedMs = entry.verification_started_at ? Date.parse(entry.verification_started_at) : Date.parse(entry.created_at);
      const timeoutMs = config.timeout_minutes * 60_000;
      if (Number.isFinite(startedMs) && this.now() - startedMs >= timeoutMs) {
        const missingNames = evalResult.missing.map(i => i.display_name);
        const unverifiedOriginNames = evalResult.pending.filter(i => i.raw_status === 'unverified_origin').map(i => i.display_name);
        const otherPendingNames = evalResult.pending.filter(i => i.raw_status !== 'unverified_origin').map(i => i.display_name);
        if (!missingNames.length && unverifiedOriginNames.length && !otherPendingNames.length) {
          await this.failAndRemove(
            repo,
            entry,
            'unverified_status_origin',
            `PR #${entry.pr_number} 复验后的必需 Commit Status（${unverifiedOriginNames.join('、')}）未携带可核验的主干提交（${entry.candidate_base_sha?.slice(0, 12) || 'latest'}）或新派发的 Actions 运行链接（target_url），无法确认其对应最新主干，已按安全策略移出合并队列。`,
            github,
          );
          return true;
        }
        const parts: string[] = [];
        if (missingNames.length) parts.push(`未上报：${missingNames.join('、')}`);
        if (otherPendingNames.length) parts.push(`未完成：${otherPendingNames.join('、')}`);
        if (unverifiedOriginNames.length) parts.push(`来源不可核验：${unverifiedOriginNames.join('、')}`);
        await this.failAndRemove(
          repo,
          entry,
          'verification_timeout',
          `PR #${entry.pr_number} 队列验证超过 ${config.timeout_minutes} 分钟未完成（${parts.join('；') || '检查未就绪'}），已移出合并队列。`,
          github,
        );
        return true;
      }

      await updateQueueEntry(this.store, entry.id, entry.repository_id, entry.base_branch, {
        nextPollAt: new Date(this.now() + this.pollIntervalMs).toISOString(),
      });
      return false;
    }, optionalPermissions);
  }

  /**
   * Verifies GitHub Actions workflow runs referenced by `status:` Commit Status `target_url` links after a Mode B
   * re-verification dispatch. Only runs that started at/after `minUpdatedAtMs`, match the dispatched base/PR target,
   * and have not failed are returned as verified provenance.
   */
  private async resolveVerifiedActionRunIds(
    github: GitHub,
    entry: MergeQueueEntryRow,
    requiredChecks: readonly RequiredCheckRow[],
    commitStatuses: readonly any[],
    minUpdatedAtMs: number,
    expectedBaseSha: string,
  ): Promise<Set<number>> {
    const verified = new Set<number>();
    const requiredStatusContexts = new Set<string>();
    const requiredUnprefixedLower = new Set<string>();
    for (const c of requiredChecks) {
      const key = typeof c.check_key === 'string' ? c.check_key.trim() : '';
      if (!key || key.startsWith('check:') || /^workflow:/i.test(key)) continue;
      if (key.startsWith('status:')) {
        const ctx = key.slice('status:'.length).trim();
        if (ctx) requiredStatusContexts.add(ctx);
      } else {
        requiredStatusContexts.add(key);
        requiredUnprefixedLower.add(key.toLowerCase());
      }
    }
    if (!requiredStatusContexts.size) return verified;

    // Pick newest status per required context (matching evaluateRequiredChecks selection).
    const latestByContext = new Map<string, any>();
    for (const st of commitStatuses) {
      if (!st || typeof st !== 'object') continue;
      const ctx = typeof st.context === 'string' ? st.context.trim() : '';
      if (!ctx || (!requiredStatusContexts.has(ctx) && !requiredUnprefixedLower.has(ctx.toLowerCase()))) continue;
      const prev = latestByContext.get(ctx);
      const curMs = Date.parse(String(st.updated_at || st.created_at || ''));
      const prevMs = prev ? Date.parse(String(prev.updated_at || prev.created_at || '')) : -Infinity;
      if (!prev || (Number.isFinite(curMs) && (!Number.isFinite(prevMs) || curMs >= prevMs))) {
        latestByContext.set(ctx, st);
      }
    }

    const floorSecMs = Math.floor(minUpdatedAtMs / 1000) * 1000;
    const candidateRunIds = new Set<number>();
    for (const st of latestByContext.values()) {
      const updatedMs = Date.parse(String(st.updated_at || st.created_at || ''));
      // GitHub status timestamps are whole seconds; allow same-second statuses into run verification.
      if (!Number.isFinite(updatedMs) || updatedMs < floorSecMs) continue;
      if (statusContainsBaseSha(st, expectedBaseSha)) continue;
      const runId = extractActionsRunId(st.target_url, github.fullName);
      if (runId !== null) candidateRunIds.add(runId);
    }

    for (const runId of candidateRunIds) {
      try {
        const run = await github.request('GET', github.path(`/actions/runs/${runId}`), undefined, true);
        if (!run || typeof run !== 'object') continue;
        const createdMs = Date.parse(String(run.created_at || ''));
        const startedMs = run.run_started_at ? Date.parse(String(run.run_started_at)) : createdMs;
        const conclusion = typeof run.conclusion === 'string' ? run.conclusion.toLowerCase() : null;
        if (conclusion && FAILED_ACTION_RUN_CONCLUSIONS.has(conclusion)) continue;

        const runEvent = String(run.event || '').toLowerCase();
        const runHeadSha = typeof run.head_sha === 'string' ? run.head_sha.toLowerCase() : '';
        const runHeadBranch = typeof run.head_branch === 'string' ? run.head_branch : '';
        let baseShaProven = false;
        if (runEvent === 'workflow_dispatch' || runEvent === 'pull_request_target' || runHeadBranch === entry.base_branch) {
          if (runHeadSha !== expectedBaseSha) continue;
          baseShaProven = true;
        } else if (runEvent === 'pull_request') {
          const prs = Array.isArray(run.pull_requests) ? run.pull_requests : [];
          const matchesPr = runHeadSha === entry.locked_head_sha || prs.some((p: any) => Number(p?.number) === entry.pr_number);
          if (!matchesPr) continue;
        } else if (runHeadSha && /^[0-9a-f]{40}$/.test(runHeadSha)) {
          if (runHeadSha !== expectedBaseSha && runHeadSha !== entry.locked_head_sha) continue;
          baseShaProven = runHeadSha === expectedBaseSha;
        }

        // GitHub REST API truncates `created_at` / `run_started_at` to whole seconds. When `run.head_sha` already
        // equals `expectedBaseSha`, an older base (`b1`) is cryptographically ruled out, so floor the dispatch
        // timestamp to whole seconds to accept genuine same-second runs; otherwise keep strict millisecond floor.
        const runMinMs = baseShaProven ? floorSecMs : minUpdatedAtMs;
        if (!Number.isFinite(createdMs) || createdMs < runMinMs) continue;
        if (Number.isFinite(startedMs) && startedMs < runMinMs) continue;

        verified.add(runId);
      } catch {
        // Fail closed on API/permission errors: unverified run IDs stay excluded.
      }
    }
    return verified;
  }

  private async stepMerge(
    repo: Row,
    entry: MergeQueueEntryRow,
    _config: MergeQueueConfigRow,
  ): Promise<boolean> {
    return this.withGithub(repo, { contents: 'write', pull_requests: 'write', metadata: 'read' }, async github => {
      // Crash-recovery first check: inspect live GitHub PR BEFORE issuing PUT /merge so restarts never double-merge.
      const pr = await github.request('GET', github.path(`/pulls/${entry.pr_number}`), undefined, true);
      if (!pr) {
        await this.failAndRemove(repo, entry, 'pr_not_found', `无法找到 PR #${entry.pr_number}，已移出合并队列。`, github);
        return true;
      }
      if (pr.merged === true) {
        await this.verifyTreeAndSettleMerge(repo, entry, typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : null, github);
        return true;
      }
      if (pr.state !== 'open') {
        await this.failAndRemove(repo, entry, 'pr_closed', `PR #${entry.pr_number} 已关闭未合入，已移出合并队列。`, github);
        return true;
      }

      // Final TOCTOU pre-merge re-verification: head SHA, draft, base branch, workflows, Fork approval, approval gate, and base SHA.
      const preflight = await this.preflightLivePr(github, entry, pr);
      if (!preflight.ok) {
        await this.failAndRemove(repo, entry, preflight.code, preflight.reason, github);
        return true;
      }

      const baseRefObj = await github.request('GET', github.path(`/git/ref/heads/${encodeRef(entry.base_branch)}`));
      const liveBaseSha = String(baseRefObj?.object?.sha || '').toLowerCase();
      if (entry.candidate_base_sha && liveBaseSha && liveBaseSha !== entry.candidate_base_sha) {
        // Base advanced right before merge -> discard stale verification and re-verify against the new base!
        if (entry.temp_branch) {
          await this.deleteTempBranch(github, entry.temp_branch);
        }
        await updateQueueEntry(this.store, entry.id, entry.repository_id, entry.base_branch, {
          state: 'preparing',
          candidateBaseSha: null,
          tempBranch: null,
          tempCommitSha: null,
          verifiedTreeSha: null,
          reverifyDispatchedBaseSha: null,
          reverifyDispatchedAt: null,
          verificationStartedAt: null,
          incrementAttempt: true,
          nextPollAt: new Date(this.now()).toISOString(),
        });
        return true;
      }

      // Final DB state confirmation immediately before PUT /merge so a concurrently settled row never triggers a stray merge.
      const [liveRow] = await this.store.pg.sql`
        SELECT state FROM merge_queue_entries WHERE id = ${entry.id} LIMIT 1
      `;
      if (!liveRow || String(liveRow.state) !== 'merging') {
        return true;
      }

      let mergeCommitSha: string | null = null;
      try {
        const merged = await github.request('PUT', github.path(`/pulls/${entry.pr_number}/merge`), {
          sha: entry.locked_head_sha,
          merge_method: entry.merge_method,
        });
        if (merged?.merged !== true) {
          await this.failAndRemove(repo, entry, 'merge_not_confirmed', `GitHub 未确认合入 PR #${entry.pr_number}。`, github);
          return true;
        }
        mergeCommitSha = typeof merged.sha === 'string' ? merged.sha.toLowerCase() : null;
      } catch (error) {
        if (isTransientGithubError(error)) throw error;
        // Reconcile whether PR was merged or base moved during the PUT attempt.
        const freshPr = await github.request('GET', github.path(`/pulls/${entry.pr_number}`), undefined, true).catch(() => null);
        if (freshPr?.merged === true) {
          await this.verifyTreeAndSettleMerge(repo, entry, typeof freshPr.merge_commit_sha === 'string' ? freshPr.merge_commit_sha : null, github);
          return true;
        }
        const freshBaseRef = await github.request('GET', github.path(`/git/ref/heads/${encodeRef(entry.base_branch)}`), undefined, true).catch(() => null);
        const freshBaseSha = String(freshBaseRef?.object?.sha || '').toLowerCase();
        if (entry.candidate_base_sha && freshBaseSha && freshBaseSha !== entry.candidate_base_sha) {
          if (entry.temp_branch) await this.deleteTempBranch(github, entry.temp_branch);
          await updateQueueEntry(this.store, entry.id, entry.repository_id, entry.base_branch, {
            state: 'preparing',
            candidateBaseSha: null,
            tempBranch: null,
            tempCommitSha: null,
            verifiedTreeSha: null,
            reverifyDispatchedBaseSha: null,
            reverifyDispatchedAt: null,
            verificationStartedAt: null,
            incrementAttempt: true,
            nextPollAt: new Date(this.now()).toISOString(),
          });
          return true;
        }
        const reason = error instanceof Error ? error.message : String(error);
        await this.failAndRemove(repo, entry, 'merge_rejected', `合入 PR #${entry.pr_number} 被 GitHub 拒绝：${reason}`, github);
        return true;
      }

      await this.verifyTreeAndSettleMerge(repo, entry, mergeCommitSha, github);
      return true;
    });
  }

  /**
   * Verifies `merge_commit.tree.sha === verified_tree_sha` (compatible with squash, rebase, and merge commits).
   * If a race condition caused the merged tree to diverge from the verified tree, immediately pauses the branch
   * queue and alerts maintainers.
   */
  private async verifyTreeAndSettleMerge(
    repo: Row,
    entry: MergeQueueEntryRow,
    mergeCommitSha: string | null,
    github: GitHub,
  ): Promise<void> {
    let actualTreeSha: string | null = null;
    if (mergeCommitSha && /^[a-f0-9]{40}$/i.test(mergeCommitSha)) {
      const delays = [0, ...this.treeReadRetryDelaysMs];
      for (const delayMs of delays) {
        if (delayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, delayMs));
        }
        try {
          const commit = await github.request('GET', github.path(`/git/commits/${mergeCommitSha}`), undefined, true);
          if (typeof commit?.tree?.sha === 'string' && /^[a-f0-9]{40}$/i.test(commit.tree.sha)) {
            actualTreeSha = commit.tree.sha.toLowerCase();
            break;
          }
        } catch {
          // Retry briefly on transient GitHub read failures before failing closed to pause the queue.
        }
      }
    }

    const hasExpected = Boolean(entry.verified_tree_sha && /^[a-f0-9]{40}$/i.test(entry.verified_tree_sha));
    const hasActual = Boolean(actualTreeSha && /^[a-f0-9]{40}$/i.test(actualTreeSha));
    const treeMismatch = !hasExpected || !hasActual || actualTreeSha !== entry.verified_tree_sha;
    const mismatchCode = hasExpected && hasActual ? 'tree_hash_mismatch' : 'tree_hash_unverifiable';
    const mismatchReason = treeMismatch
      ? hasExpected && hasActual
        ? `合入后树哈希不一致：已验证树 ${entry.verified_tree_sha!.slice(0, 12)}，实际合入提交 ${mergeCommitSha?.slice(0, 12)} 树为 ${actualTreeSha!.slice(0, 12)}。已自动暂停 ${entry.base_branch} 合并队列，请维护者核查主干代码。`
        : `合入后无法完成树哈希一致性核验（已验证树：${entry.verified_tree_sha?.slice(0, 12) || '缺失'}，实际合入树：${actualTreeSha?.slice(0, 12) || '缺失'}）。已按安全默认自动暂停 ${entry.base_branch} 合并队列，请维护者核查主干代码。`
      : null;

    // Atomically mark entry merged AND pause the branch queue on mismatch/unverifiable tree BEFORE any GitHub cleanup
    // so a transient 502 deleting the temp branch or a control-plane crash can never skip pausing the queue.
    await settleMergedQueueEntry(this.store, entry.id, entry.repository_id, entry.base_branch, {
      mergeCommitSha,
      treeMismatch,
      failureCode: treeMismatch ? mismatchCode : null,
      failureReason: mismatchReason,
    });

    if (treeMismatch && mismatchReason) {
      this.store.audit('system', 'merge_queue.paused_tree_mismatch', `${entry.repository_id}#${entry.pr_number}:${entry.verified_tree_sha}->${actualTreeSha}`, entry.repository_id);
    } else {
      this.store.audit('system', 'merge_queue.merged', `${entry.repository_id}#${entry.pr_number}@${mergeCommitSha?.slice(0, 12) || 'unknown'}`, entry.repository_id);
    }

    // Best-effort temp branch cleanup (orphan sweeper reconciles any transient failure).
    if (entry.temp_branch) {
      await this.deleteTempBranch(github, entry.temp_branch).catch(error => {
        this.log({ event: 'temp_branch_cleanup_failed', repository_id: entry.repository_id, temp_branch: entry.temp_branch, error: String(error) });
      });
    }

    await this.syncMergedTaskAndBotPr(entry, mergeCommitSha);

    if (treeMismatch && mismatchReason) {
      // Best-effort maintainer alert comment on the PR; GitHub App PR comments require both issues:write and pull_requests:write.
      await this.withGithub(repo, { metadata: 'read' }, commentGh =>
        commentGh.request('POST', commentGh.path(`/issues/${entry.pr_number}/comments`), {
          body: `⚠️ **LaunchPad 合并队列一致性告警**：${mismatchReason}`,
        }),
      { issues: 'write', pull_requests: 'write' }).catch(error => {
        this.log({ event: 'tree_mismatch_comment_failed', repository_id: entry.repository_id, pr_number: entry.pr_number, error: String(error) });
      });
    }
  }

  private async settleExternalMerge(entry: MergeQueueEntryRow, mergeCommitSha: string | null, github?: GitHub): Promise<void> {
    await updateQueueEntry(this.store, entry.id, entry.repository_id, entry.base_branch, {
      state: 'merged',
      mergeCommitSha,
      finished: true,
    });
    if (entry.temp_branch) {
      if (github) {
        await this.deleteTempBranch(github, entry.temp_branch).catch(error => {
          this.log({ event: 'temp_branch_cleanup_failed', repository_id: entry.repository_id, temp_branch: entry.temp_branch, error: String(error) });
        });
      } else {
        await this.cleanupTempBranchSafe(entry.repository_id, entry.temp_branch);
      }
    }
    await this.syncMergedTaskAndBotPr(entry, mergeCommitSha);
    this.wake(entry.repository_id, entry.base_branch);
  }

  private async syncMergedTaskAndBotPr(entry: MergeQueueEntryRow, mergeCommitSha: string | null): Promise<void> {
    await syncBotPullRequestState(this.store, entry.repository_id, {
      number: entry.pr_number,
      state: 'closed',
      merged: true,
      head: { sha: entry.locked_head_sha },
    }).catch(() => {});

    // Settle any pending (or temporarily pause-blocked) console `task_merge_requests` for this PR head.
    const rows = await this.store.pg.sql`
      SELECT m.task_id, m.actor
      FROM task_merge_requests m
      JOIN tasks t ON t.id = m.task_id
      WHERE t.repository_id = ${entry.repository_id}
        AND m.expected_sha = ${entry.locked_head_sha}
        AND m.state IN ('waiting', 'queued', 'blocked')
    `;
    for (const row of rows) {
      const taskId = String(row.task_id);
      const shaVal = mergeCommitSha || entry.locked_head_sha;
      await this.store.pg.transaction(async sql => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:' + taskId}, 0))`;
        const exists = await sql`
          SELECT id FROM task_history
          WHERE task_id = ${taskId} AND type = 'repository_evolved'
            AND task_history_field(data, 'head_sha') = ${entry.locked_head_sha}
            AND task_history_field(data, 'merge_sha') = ${shaVal}
        `;
        if (!exists.length) {
          await traceEvent(this.store, taskId, 'repository_evolved', {
            pr: entry.pr_number,
            head_sha: entry.locked_head_sha,
            merge_sha: shaVal,
            authorized_by: String(row.actor || entry.enqueued_by),
            via: 'platform_merge_queue',
          }, null, 'framework');
        }
        await sql`UPDATE task_merge_requests SET state = 'merged', error = NULL, updated_at = now() WHERE task_id = ${taskId}`;
      }).catch(() => {});
    }
  }

  private async settleUnmergedTaskMergeRequests(
    entry: MergeQueueEntryRow,
    outcome: 'removed' | 'cancelled',
    failureCode: string,
  ): Promise<void> {
    if (outcome === 'removed' && (failureCode === 'required_checks_failed' || failureCode === 'merge_conflict')) {
      // When a console-authorized task merge has a live integration snapshot, hand it back to same-contract
      // integration + fresh QA so the repaired head re-enqueues cleanly via `integratedPublication` (#609 Step 2).
      const pendingTasks = await this.store.pg.sql`
        SELECT m.task_id
        FROM task_merge_requests m
        JOIN tasks t ON t.id = m.task_id
        WHERE t.repository_id = ${entry.repository_id}
          AND m.expected_sha = ${entry.locked_head_sha}
          AND m.state IN ('waiting', 'queued')
      `;
      for (const row of pendingTasks) {
        const taskId = String(row.task_id);
        let handedOff = false;
        try {
          const task = await readTask(this.store, taskId);
          const candidate = task ? await savedDevelopmentCandidate(this.store, taskId) : null;
          const sourceWs = candidate?.source_workspace_id ?? task?.workspace_id;
          if (task && candidate?.local_sha && candidate.tree_sha && candidate.source_tree && sourceWs) {
            await requestIntegration(
              this.store,
              task,
              entry.candidate_base_sha || entry.base_branch,
              `merge_queue_combination_failed:${entry.temp_commit_sha || entry.locked_head_sha}`,
              { number: entry.pr_number, head: { sha: entry.locked_head_sha }, base: { ref: entry.base_branch } },
            );
            handedOff = true;
          }
        } catch {
          handedOff = false;
        }
        if (!handedOff) {
          await this.store.pg.sql`
            UPDATE task_merge_requests
            SET state = 'blocked', error = ${failureCode}, updated_at = now()
            WHERE task_id = ${taskId} AND expected_sha = ${entry.locked_head_sha} AND state IN ('waiting', 'queued')
          `.catch(() => {});
        }
      }
      return;
    }

    const nextState = outcome === 'cancelled' ? 'cancelled' : 'blocked';
    const errVal = outcome === 'cancelled' ? null : failureCode;
    await this.store.pg.sql`
      UPDATE task_merge_requests
      SET state = ${nextState}, error = ${errVal}, updated_at = now()
      WHERE task_id IN (SELECT id FROM tasks WHERE repository_id = ${entry.repository_id})
        AND expected_sha = ${entry.locked_head_sha}
        AND state IN ('waiting', 'queued')
    `.catch(() => {});
  }

  private async postCommentEnqueuedEvictionNotice(
    repo: Row,
    entry: MergeQueueEntryRow,
    code: string,
    internalReason: string,
  ): Promise<void> {
    if (!entry.merge_request_ref?.startsWith('github_comment:')) return;
    const publicReason = formatPublicEvictionNotice(entry, code, internalReason);
    const evictedMarker = `<!-- dept-bot:merge-queue-evicted:${entry.id} -->`;
    await this.withGithub(repo, { metadata: 'read' }, async commentGh => {
      const existing = await commentGh.pages(commentGh.path(`/issues/${entry.pr_number}/comments`)).catch(() => []);
      if (Array.isArray(existing) && existing.some(c => typeof c?.body === 'string' && c.body.includes(evictedMarker))) return;
      await commentGh.request('POST', commentGh.path(`/issues/${entry.pr_number}/comments`), {
        body: `⚠️ **LaunchPad 平台合并队列移出通知**：${publicReason}\n\n${evictedMarker}`,
      });
    }, { issues: 'write', pull_requests: 'write' }).catch(error => {
      this.log({ event: 'eviction_comment_failed', repository_id: entry.repository_id, pr_number: entry.pr_number, code, error: String(error) });
    });
  }

  private async failAndRemove(
    repo: Row,
    entry: MergeQueueEntryRow,
    code: string,
    reason: string,
    github?: GitHub,
  ): Promise<void> {
    // Only emit audits, bot-repair wakes, and PR notices when THIS call performed the terminal transition
    // (never overwrite or contradict an entry already settled by `/dequeue`, webhook eviction, or merge).
    const updated = await removeActiveQueueEntry(
      this.store,
      entry.repository_id,
      { entryId: entry.id },
      'removed',
      code,
      reason,
      { allowMerging: true },
    );
    if (!updated) return;
    this.store.audit('system', 'merge_queue.removed', `${repo.id}#${entry.pr_number}:${code}`, String(repo.id));
    await this.settleUnmergedTaskMergeRequests(updated, 'removed', code);
    if (REPAIRABLE_QUEUE_FAILURE_CODES.has(code)) {
      await notifyPlatformMergeQueueFailure(this.store, entry.repository_id, {
        prNumber: entry.pr_number,
        headSha: entry.locked_head_sha,
        baseBranch: entry.base_branch,
        baseSha: updated.candidate_base_sha,
        failureCode: code,
        failureReason: reason,
        tempBranch: updated.temp_branch,
        tempCommitSha: updated.temp_commit_sha,
        entryId: entry.id,
      }).catch(error => {
        this.log({ event: 'bot_pr_wake_failed', repository_id: entry.repository_id, pr_number: entry.pr_number, error: String(error) });
      });
    }
    // Best-effort temp branch cleanup (orphan sweeper reconciles transient DELETE failures so the eviction notice is never lost).
    const tempBranch = updated.temp_branch || entry.temp_branch;
    if (tempBranch) {
      if (github) {
        await this.deleteTempBranch(github, tempBranch).catch(error => {
          this.log({ event: 'temp_branch_cleanup_failed', repository_id: entry.repository_id, temp_branch: tempBranch, error: String(error) });
        });
      } else {
        await this.cleanupTempBranchSafe(entry.repository_id, tempBranch);
      }
    }
    await this.postCommentEnqueuedEvictionNotice(repo, updated, code, reason);
  }

  private async preflightLivePr(
    github: GitHub,
    entry: MergeQueueEntryRow,
    existingPr?: any,
  ): Promise<
    | { ok: true; pr: any }
    | { ok: false; alreadyMerged?: boolean; mergeCommitSha?: string | null; code: string; reason: string }
  > {
    const pr = existingPr ?? await github.request('GET', github.path(`/pulls/${entry.pr_number}`), undefined, true);
    if (!pr) return { ok: false, code: 'pr_not_found', reason: `找不到 PR #${entry.pr_number}，已移出合并队列。` };
    if (pr.merged === true) {
      return {
        ok: false,
        alreadyMerged: true,
        mergeCommitSha: typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : null,
        code: 'already_merged',
        reason: 'PR 已合入',
      };
    }
    if (pr.state !== 'open') {
      return { ok: false, code: 'pr_closed', reason: `PR #${entry.pr_number} 已关闭未合入，已移出合并队列。` };
    }
    if (pr.draft === true) {
      return { ok: false, code: 'pr_converted_to_draft', reason: `PR #${entry.pr_number} 为草稿状态，已移出合并队列。` };
    }
    const liveHead = String(pr.head?.sha || '').toLowerCase();
    if (liveHead !== entry.locked_head_sha) {
      return {
        ok: false,
        code: 'head_sha_changed',
        reason: `PR #${entry.pr_number} 已有新提交（${liveHead.slice(0, 12)}），与入队锁定提交 ${entry.locked_head_sha.slice(0, 12)} 不一致，已移出队列。`,
      };
    }
    const liveBase = String(pr.base?.ref || '');
    if (liveBase !== entry.base_branch) {
      return {
        ok: false,
        code: 'base_branch_changed',
        reason: `PR #${entry.pr_number} 目标分支已改为 ${liveBase}（原 ${entry.base_branch}），已移出合并队列。`,
      };
    }

    // Workflow file hard gate: never verify or merge workflow-modifying PRs.
    const prFiles = await pullRequestChangedFiles(github, entry.pr_number);
    if (!prFiles || prFiles.length >= 3000) {
      return {
        ok: false,
        code: 'github_workflow_merge_check_unavailable',
        reason: `无法核验 PR #${entry.pr_number} 是否修改了 .github/workflows/，已移出合并队列。`,
      };
    }
    const touchedWorkflows = touchedWorkflowFiles(prFiles);
    if (touchedWorkflows.length) {
      return {
        ok: false,
        code: 'github_workflow_write_forbidden',
        reason: `PR #${entry.pr_number} 修改了工作流文件（${touchedWorkflows.join(', ')}），严禁通过平台队列合入，已移出队列。`,
      };
    }

    // Fork PR security invariant: re-verify maintainer approval / non-veto at every phase.
    if (entry.is_fork || isForkPullRequest(pr)) {
      const forkCheck = await verifyForkPrMaintainerApproval(
        this.store,
        github,
        entry.repository_id,
        entry.pr_number,
        entry.locked_head_sha,
        { priorApprovedBy: entry.fork_approved_by },
      );
      if (!forkCheck.allowed) {
        return {
          ok: false,
          code: 'fork_approval_revoked',
          reason: forkCheck.reason || `Fork PR #${entry.pr_number} 的维护者放行已失效，已移出合并队列。`,
        };
      }
    }

    // Project capability ceiling hard gate: platform worker merges with the project's installation token,
    // so lowering the ceiling below `merge` (or disabling the project) immediately stops queued work.
    const livePolicy = await readPolicy(this.store, entry.repository_id);
    if (!livePolicy?.enabled || !covers(projectCeiling(this.store, entry.repository_id, livePolicy), 'merge')) {
      return {
        ok: false,
        code: 'capability_ceiling_insufficient',
        reason: `项目权限上限已低于「可合并」（或项目已停用），已停止 PR #${entry.pr_number} 队列合入并移出队列。`,
      };
    }

    // Enforced approval gate must still allow this exact head.
    const isAutomaticEntry = entry.enqueued_source === 'approval_gate'
      || Boolean(entry.merge_request_ref?.startsWith('bot_repair_reenqueue:'));
    const gateInitiator = entry.enqueued_source === 'console'
      ? 'console'
      : entry.enqueued_source === 'personal_delegate'
        ? 'personal_delegate'
        : isAutomaticEntry
          ? 'approval_check'
          : 'github_write';
    const gate = await approvalGateMergeDecision({
      store: this.store,
      repositoryId: entry.repository_id,
      prNumber: entry.pr_number,
      headSha: entry.locked_head_sha,
      initiator: gateInitiator,
      via: 'enqueue',
      automatic: isAutomaticEntry,
    });
    if (!gate.allowed) {
      return {
        ok: false,
        code: 'approval_gate_blocked',
        reason: `PR #${entry.pr_number} 未通过审批策略门禁（${gate.detail}），已移出合并队列。`,
      };
    }

    return { ok: true, pr };
  }

  /**
   * Resolves the verified tree SHA for a Mode B PR's virtual merge commit (`pr.merge_commit_sha`), ensuring GitHub's
   * computed test merge actually combines the current `liveBaseSha` and `lockedHeadSha` rather than a stale base.
   */
  private async resolvePrVirtualMergeTree(
    github: GitHub,
    pr: any,
    liveBaseSha: string,
    lockedHeadSha: string,
  ): Promise<string | null> {
    if (pr.mergeable === null || pr.mergeable === false) return null;
    const mergeSha = typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : '';
    if (!/^[a-f0-9]{40}$/i.test(mergeSha)) return null;
    const mergeObj = await github.request('GET', github.path(`/git/commits/${mergeSha}`), undefined, true);
    const treeSha = typeof mergeObj?.tree?.sha === 'string' ? mergeObj.tree.sha.toLowerCase() : '';
    if (!/^[a-f0-9]{40}$/.test(treeSha)) return null;
    if (Array.isArray(mergeObj?.parents) && mergeObj.parents.length >= 2) {
      const parentShas = new Set(
        mergeObj.parents
          .map((p: any) => (typeof p?.sha === 'string' ? p.sha.toLowerCase() : ''))
          .filter(Boolean),
      );
      if (!parentShas.has(liveBaseSha.toLowerCase()) || !parentShas.has(lockedHeadSha.toLowerCase())) {
        return null;
      }
    }
    return treeSha;
  }

  private async fetchCommitChecks(github: GitHub, repositoryId: string, commitSha: string): Promise<{ runs: any[]; statuses: any[] }> {
    const runs: any[] = [];
    for (let page = 1; page <= 10; page++) {
      const res = await github.request('GET', github.path(`/commits/${commitSha}/check-runs?filter=latest&per_page=100&page=${page}`), undefined, true);
      const batch = Array.isArray(res?.check_runs) ? res.check_runs : [];
      runs.push(...batch);
      if (batch.length < 100) break;
    }
    const statuses: any[] = [];
    for (let page = 1; page <= 10; page++) {
      const statusRes = await github.request('GET', github.path(`/commits/${commitSha}/status?per_page=100&page=${page}`), undefined, true);
      const batch = Array.isArray(statusRes?.statuses) ? statusRes.statuses : [];
      statuses.push(...batch);
      if (batch.length < 100) break;
    }
    await recordMergeChecks(this.store, repositoryId, commitSha, runs, statuses).catch(() => {});
    return { runs, statuses };
  }

  async deleteTempBranch(github: Pick<GitHub, 'request' | 'path'>, tempBranch: string): Promise<void> {
    if (!isTempQueueBranch(tempBranch)) return;
    try {
      await github.request('DELETE', github.path(`/git/refs/heads/${encodeRef(tempBranch)}`), undefined, true);
    } catch (error) {
      // 422 "Reference does not exist" is equivalent to already deleted.
      if (error instanceof TaskError && error.code === 'github_http_422') return;
      throw error;
    }
  }

  async cleanupTempBranchSafe(repositoryId: string, tempBranch: string): Promise<void> {
    if (!isTempQueueBranch(tempBranch)) return;
    const repo = await readRepository(this.store, repositoryId);
    if (!repo) return;
    try {
      await this.withGithub(repo, { contents: 'write', metadata: 'read' }, async github => {
        await this.deleteTempBranch(github, tempBranch);
      });
    } catch (error) {
      this.log({ event: 'temp_branch_cleanup_failed', repository_id: repositoryId, temp_branch: tempBranch, error: String(error) });
    }
  }

  private async withGithub<T>(
    repo: Row,
    permissions: Record<string, string>,
    fn: (github: GitHub) => Promise<T>,
    optionalPermissions?: Record<string, string>,
  ): Promise<T> {
    if (this.githubFactory) {
      const { github, close } = await this.githubFactory(repo, permissions, optionalPermissions);
      try {
        return await fn(github);
      } finally {
        await close();
      }
    }
    const account = await readAccount(this.store, String(repo.account_id));
    const isApp = account?.type === 'github_app';
    const github = new GitHub(this.store, repo, new Redactor(), async () => {}, this.githubUrl);
    github.purpose = 'platform_merge_queue';
    await github.connect(
      false,
      isApp ? permissions : undefined,
      isApp ? optionalPermissions : undefined,
      false,
    );
    try {
      return await fn(github);
    } finally {
      if (isApp && github.token) {
        await revokeInstallationToken(this.githubUrl, github.token).catch(() => false);
      }
    }
  }
}

/** Convenience webhook hook for `processWebhookDelivery`. Never throws. */
export async function platformMergeQueueWebhook(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
): Promise<void> {
  const service = getPlatformMergeQueue(store);
  if (!service) return;
  await service.handleWebhook(repositoryId, event, payload);
}
