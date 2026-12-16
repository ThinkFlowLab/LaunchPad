import type { Row, Store } from '../storage/database.js';
import { oldSql } from '../db/old-sql.js';
import { randomId } from '../core/security.js';
import { registeredRedactor } from '../core/redaction.js';
import { stop, TaskError } from '../agent/common.js';
import type { GitCache } from '../agent/git-cache.js';
import { GitHub, renewBeforeMs } from '../github/client.js';
import { executionDenials } from '../installations/archive.js';
import { registeredProject } from '../projects/registry.js';
import { readAccount } from '../tasks/repo/reads.js';
import { covers, projectCeiling } from '../projects/ceiling.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { recordBotWorkflowDispatch } from '../tasks/workflow-dispatch.js';
import {
  isWorkflowFilePath,
  parseEventBranchMismatchJobsJson,
  parseScheduledWorkflowYaml,
  resolveDueWorkflowCycle,
  type ParsedScheduledWorkflow,
} from './schedule-guard-parser.js';
import {
  ACTIONS_SCHEDULE_GUARD_DEFAULTS,
  ACTIONS_SCHEDULE_GUARD_REQUIRED_CEILING,
  ensureScheduleGuardState,
  getActionsScheduleGuardSettings,
  githubWorkflowState,
  pruneScheduleGuardHistory,
  requestScheduleGuardScan,
  saveScannedScheduledWorkflows,
  saveWorkflowGitHubStates,
  workflowInactiveOnGitHub,
  type ActionsScheduleGuardSettings,
  type ActionsScheduleGuardStateRow,
  type GuardCancelDecision,
  type WorkflowGitHubState,
} from './schedule-guard-storage.js';
import { oldRows } from '../tasks/repo/shape.js';

export const DEFAULT_SCHEDULE_GUARD_TICK_MS = 15_000;
export const DEFAULT_SCHEDULE_GUARD_SCAN_INTERVAL_MS = 30 * 60_000;
export const DEFAULT_SCHEDULE_GUARD_LATE_CHECK_INTERVAL_MS = 5 * 60_000;
const MAX_WORKFLOW_FILES = 200;
const MAX_WORKFLOW_FILE_BYTES = 512 * 1024;
const LEASE_TTL_MS = 120_000;
const MAX_WORKFLOW_STATE_PAGES = 3;
// A run GitHub still holds or runs: it will run unless it is cancelled. `pending` waits for its concurrency group (with
// `queue: max` several wait in turn), `waiting` for an environment's protection rules, `requested` to be scheduled.
const ACTIVE_RUN_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);
const ACTIVE_RUN_STATUS_TEXT: Record<string, string> = {
  queued: '排队中',
  in_progress: '运行中',
  waiting: '等待环境保护规则放行',
  requested: '已创建、等待调度',
  pending: '在并发组中排队等待',
};
// A read of workflow states that GitHub answers with an error leaves the stored states as they were.
const WORKFLOW_STATE_READ_FAILURE = /^github_(?:http_\d+|permission_\d+|unavailable|invalid_response)$/;

// Workflow states read from GitHub, keyed by lower-cased path. Only a complete listing shows that a stored workflow
// missing from it is gone from GitHub.
type WorkflowStateListing = { states: Map<string, WorkflowGitHubState>; complete: boolean };

type Connected = {
  github: GitHub;
  scan: { lease: string };
  credentials: unknown;
  installation: unknown;
  repoPermissions: Record<string, unknown> | null;
};

const installationRevision = async (store: Store, repo: Row) => {
  const [row] = await store.pg.sql`SELECT i.revision FROM installed_repositories r
     JOIN github_installations i ON i.account_id=r.account_id AND i.installation_id=r.installation_id
     WHERE r.account_id=${String(repo.account_id)} AND r.repository_id=${String(repo.id)} ORDER BY i.ref LIMIT 1`;
  return row ? Number(row.revision) : null;
};
// An enabled project's repository row (id, full name, owner, account), from the identity directory.
const enabledProject = (store: Store, id: string) => store.directory.project(id)?.enabled ? registeredProject(store, id) : undefined;

export interface ActionsScheduleGuardOptions {
  apiUrl?: string;
  gitCache?: GitCache;
  now?: () => number;
  tickIntervalMs?: number;
  scanIntervalMs?: number;
  lateCheckIntervalMs?: number;
  dispatchLookupDelayMs?: number;
  cancelSettleMs?: number;
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Deterministic control-plane guard for delayed GitHub Actions `on.schedule` workflows.
 *
 * - Discovers scheduled workflows exclusively from the repository's trusted default branch (GitCache hit first,
 *   then GitHub REST Contents/Blob API fallback; never reads PRs or unmerged refs).
 * - Enabled by default for enabled projects when the project ceiling reaches `issue` and credentials grant
 *   `actions: write`, degrading quietly with structured preflight diagnostics when prerequisites are absent.
 * - Deterministically dispatches `workflow_dispatch` with zero LLM/task overhead after the configured grace period,
 *   confirming live on GitHub that the logical cycle has neither a `schedule` run nor an active/succeeded run, and that
 *   the workflow is still active on GitHub (a disabled workflow is never dispatched; see `readWorkflowStates`).
 * - Safely cancels late duplicate `schedule` runs (`runB`) only after live-checking the fallback run (`runA`) on GitHub
 *   and confirming `runA` is still held or running (`ACTIVE_RUN_STATUSES`) or `completed` with `success` (preserving
 *   `runB` if `runA` was cancelled, failed, timed out, or unconfirmed to prevent double-kill).
 */
export class ActionsScheduleGuard {
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private pendingWake = false;
  private closing = false;
  private readonly clients = new Map<string, Connected>();
  private readonly apiUrl: string;
  private readonly gitCache?: GitCache;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly scanIntervalMs: number;
  private readonly lateCheckIntervalMs: number;
  private readonly dispatchLookupDelayMs: number;
  private readonly cancelSettleMs: number;

  /** The guard's statements on PostgreSQL; each one outside a transaction commits on its own. */
  private get db() { return oldSql(this.store.pg); }

  constructor(readonly store: Store, options: ActionsScheduleGuardOptions = {}) {
    this.apiUrl = options.apiUrl || 'https://api.github.com';
    this.gitCache = options.gitCache;
    this.now = options.now ?? (() => Date.now());
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_SCHEDULE_GUARD_TICK_MS;
    this.scanIntervalMs = options.scanIntervalMs ?? DEFAULT_SCHEDULE_GUARD_SCAN_INTERVAL_MS;
    this.lateCheckIntervalMs = options.lateCheckIntervalMs ?? DEFAULT_SCHEDULE_GUARD_LATE_CHECK_INTERVAL_MS;
    this.dispatchLookupDelayMs = options.dispatchLookupDelayMs ?? 1200;
    this.cancelSettleMs = options.cancelSettleMs ?? 2000;
  }

  start(): void {
    if (this.timer || this.closing) return;
    this.timer = setInterval(() => { void this.tick(); }, this.tickIntervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  wake(): void {
    if (this.closing) return;
    if (this.active) {
      this.pendingWake = true;
      return;
    }
    void this.tick();
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.active;
    await Promise.all([...this.clients.keys()].map(id => this.drop(id)));
  }

  async tick(): Promise<void> {
    if (this.closing) return;
    if (this.active) return this.active;
    const run = (async () => {
      do {
        this.pendingWake = false;
        await this.work();
      } while (this.pendingWake && !this.closing);
    })().finally(() => { this.active = undefined; });
    this.active = run;
    return run;
  }

  /** Immediately forces a trusted default-branch scan for a single repository (used by console/management API). */
  async scanRepository(repositoryId: string, options: { force?: boolean } = {}): Promise<{ scanned: boolean; error?: string | null }> {
    const repo = enabledProject(this.store, repositoryId);
    if (!repo) return { scanned: false, error: 'project_disabled' };
    const nowMs = this.now();
    await ensureScheduleGuardState(this.store, repositoryId, nowMs);
    if (options.force !== false) await requestScheduleGuardScan(this.store, repositoryId, nowMs, false);
    const lease = randomId();
    if (!await this.claimLease(repositoryId, lease, nowMs)) {
      return { scanned: false, error: 'schedule_guard_busy' };
    }
    try {
      const connected = await this.client(repo, lease, options.force !== false);
      await this.syncPreflightMetadata(repo, connected);
      await this.scanWorkflows(connected.github, repo, lease, options.force !== false);
      return { scanned: true, error: null };
    } catch (error) {
      await this.drop(repositoryId);
      const code = error instanceof TaskError ? error.code : 'schedule_guard_scan_failed';
      await this.db.run(
        'UPDATE actions_schedule_guard_state SET last_error=?, next_scan_at_ms=?, scan_needed=0, updated_at=? WHERE repository_id=? AND lease=?',
        code,
        this.now() + this.scanIntervalMs,
        new Date(this.now()).toISOString(),
        repositoryId,
        lease,
      );
      return { scanned: false, error: code };
    } finally {
      await this.releaseLease(repositoryId, lease);
    }
  }

  /**
   * Takes the repository's lease unless another scan or tick holds an unexpired one. One conditional UPDATE: PostgreSQL
   * locks the row, and a concurrent claim re-reads it after this one commits and then finds the lease taken.
   */
  private async claimLease(repositoryId: string, lease: string, nowMs: number): Promise<boolean> {
    return (await this.db.run(
      'UPDATE actions_schedule_guard_state SET lease=?, lease_until=? WHERE repository_id=? AND lease_until<=?',
      lease,
      nowMs + LEASE_TTL_MS,
      repositoryId,
      nowMs,
    )).changes > 0;
  }

  private async releaseLease(repositoryId: string, lease: string): Promise<void> {
    await this.db.run('UPDATE actions_schedule_guard_state SET lease=NULL, lease_until=0 WHERE repository_id=? AND lease=?', repositoryId, lease);
  }

  private async work(): Promise<void> {
    const repos = this.store.directory.projects().filter(p => p.enabled).map(p => registeredProject(this.store, p.id)!);
    // Every project's installation in one read; the GitHub client checks it again before each request.
    const denied = await executionDenials(this.store, repos.map(r => ({ account_id: String(r.account_id), repository_id: String(r.id) })));
    const enabledIds = new Set(repos.map(r => String(r.id)));
    for (const id of [...this.clients.keys()]) {
      if (!enabledIds.has(id)) await this.drop(id);
    }

    const activeRepos = repos.filter(repo => !denied.has(`${repo.account_id}\n${repo.id}`));
    for (const repo of repos) {
      if (denied.has(`${repo.account_id}\n${repo.id}`)) await this.drop(String(repo.id));
    }
    if (!activeRepos.length) return;
    const activeIds = activeRepos.map(r => String(r.id));
    const batchNowMs = this.now();
    const cutoff = batchNowMs - this.lateCheckIntervalMs;
    const minDispatched = batchNowMs - 6 * 3600_000;
    // Batch the per-repository readiness reads into 6 O(1) queries instead of 6 * N queries every tick.
    const [stateRows, settingsRows, pendingCancelRows, policyRows, workflowRows, latePollRows] = await Promise.all([
      this.store.pg.sql`SELECT * FROM actions_schedule_guard_state WHERE repository_id = ANY(${activeIds}::text[])`,
      this.store.pg.sql`SELECT * FROM actions_schedule_guard_settings WHERE repository_id = ANY(${activeIds}::text[])`,
      this.store.pg.sql<{ repository_id: string }[]>`SELECT DISTINCT repository_id FROM actions_schedule_guard_cancels
        WHERE repository_id = ANY(${activeIds}::text[]) AND decision='pending'`,
      this.store.pg.sql`SELECT * FROM policies WHERE repository_id = ANY(${activeIds}::text[])`,
      this.store.pg.sql`SELECT repository_id, workflow_path, crons_json, has_workflow_dispatch, required_inputs_missing_default_json,
        event_branch_mismatch_jobs_json, parse_error, first_seen_at_ms, github_state, github_enabled_at_ms
        FROM actions_schedule_guard_workflows WHERE repository_id = ANY(${activeIds}::text[])`,
      this.store.pg.sql<{ repository_id: string }[]>`SELECT DISTINCT repository_id FROM actions_schedule_guard_dispatches
        WHERE repository_id = ANY(${activeIds}::text[])
          AND state='dispatched'
          AND next_cycle_at_ms > ${batchNowMs}
          AND dispatched_at_ms >= ${minDispatched}
          AND last_late_check_at_ms <= ${cutoff}`,
    ]);
    const stateByRepo = new Map<string, ActionsScheduleGuardStateRow>(
      oldRows(stateRows).map(row => [String(row.repository_id), row as unknown as ActionsScheduleGuardStateRow]),
    );
    const settingsByRepo = new Map<string, ActionsScheduleGuardSettings>(
      oldRows(settingsRows).map(row => [String(row.repository_id), {
        repository_id: String(row.repository_id),
        enabled: Boolean(row.enabled),
        grace_minutes: Number(row.grace_minutes),
        cancel_late_duplicate: Boolean(row.cancel_late_duplicate),
        excluded_workflows: parseJsonStringArray(row.excluded_workflows),
        revision: Number(row.revision || 0),
        updated_by: row.updated_by ? String(row.updated_by) : null,
        updated_at: row.updated_at ? String(row.updated_at) : null,
      }]),
    );
    const pendingCancelRepos = new Set(pendingCancelRows.map(row => String(row.repository_id)));
    const policyByRepo = new Map<string, Row>(oldRows(policyRows).map(row => [String(row.repository_id), row]));
    const workflowsByRepo = new Map<string, Row[]>();
    for (const row of oldRows(workflowRows)) {
      const id = String(row.repository_id);
      let list = workflowsByRepo.get(id);
      if (!list) workflowsByRepo.set(id, list = []);
      list.push(row);
    }
    const latePollRepos = new Set(latePollRows.map(row => String(row.repository_id)));

    for (const repo of activeRepos) {
      if (this.closing) break;
      const repoId = String(repo.id);
      const nowMs = this.now();
      const state = stateByRepo.get(repoId) ?? await ensureScheduleGuardState(this.store, repoId, nowMs);
      const settings: ActionsScheduleGuardSettings = settingsByRepo.get(repoId) ?? {
        repository_id: repoId,
        enabled: ACTIONS_SCHEDULE_GUARD_DEFAULTS.enabled,
        grace_minutes: ACTIONS_SCHEDULE_GUARD_DEFAULTS.grace_minutes,
        cancel_late_duplicate: ACTIONS_SCHEDULE_GUARD_DEFAULTS.cancel_late_duplicate,
        excluded_workflows: [],
        revision: 0,
        updated_by: null,
        updated_at: null,
      };

      const needsScan = Boolean(state.scan_needed) || (settings.enabled && Number(state.next_scan_at_ms) <= nowMs);
      const hasPendingCancel = pendingCancelRepos.has(repoId);
      const hasDueDispatch = settings.enabled && await this.hasLocalDueCandidate(repoId, settings, state, nowMs, policyByRepo.get(repoId), workflowsByRepo.get(repoId) ?? []);
      const hasLateFallbackPoll = settings.enabled && settings.cancel_late_duplicate && latePollRepos.has(repoId);

      if (!needsScan && !hasPendingCancel && !hasDueDispatch && !hasLateFallbackPoll) continue;

      const lease = randomId();
      if (!await this.claimLease(repoId, lease, nowMs)) continue;

      try {
        await this.processRepository(repo, lease, { needsScan, hasPendingCancel, hasDueDispatch, hasLateFallbackPoll });
      } catch (error) {
        await this.drop(repoId);
        const code = error instanceof TaskError ? error.code : 'schedule_guard_failed';
        const backoffMs = error instanceof TaskError && error.code === 'github_rate_limited' && error.retryAfterMs
          ? Math.max(60_000, Math.min(error.retryAfterMs, this.scanIntervalMs))
          : this.scanIntervalMs;
        await this.db.run(
          'UPDATE actions_schedule_guard_state SET last_error=?, next_scan_at_ms=?, scan_needed=0, updated_at=? WHERE repository_id=? AND lease=?',
          code,
          this.now() + backoffMs,
          new Date(this.now()).toISOString(),
          repoId,
          lease,
        );
      } finally {
        await this.releaseLease(repoId, lease);
      }
    }
  }

  private async hasLocalDueCandidate(
    repoId: string,
    settings: ActionsScheduleGuardSettings,
    state: ActionsScheduleGuardStateRow,
    nowMs: number,
    prefetchedPolicy?: Row,
    prefetchedWorkflows?: Row[],
  ): Promise<boolean> {
    const policy = prefetchedPolicy !== undefined ? prefetchedPolicy : await readPolicy(this.store, repoId);
    if (!policy?.enabled || !covers(projectCeiling(this.store, repoId, policy), ACTIONS_SCHEDULE_GUARD_REQUIRED_CEILING)) {
      return false;
    }
    if (state.actions_permission && !['write', 'admin'].includes(state.actions_permission)) return false;

    const rows = prefetchedWorkflows ?? await this.db.all(
      `SELECT workflow_path, crons_json, has_workflow_dispatch, required_inputs_missing_default_json, event_branch_mismatch_jobs_json, parse_error,
         first_seen_at_ms, github_state, github_enabled_at_ms FROM actions_schedule_guard_workflows WHERE repository_id=?`,
      repoId,
    );
    if (!rows.length) return false;
    const excluded = new Set(settings.excluded_workflows.map(w => w.toLowerCase()));
    const graceMs = settings.grace_minutes * 60_000;
    const maxStaleLagMs = Math.max(graceMs + 2 * 3600_000, 3 * 3600_000);

    for (const row of rows) {
      const wfPath = String(row.workflow_path);
      if (excluded.has(wfPath.toLowerCase())) continue;
      if (workflowInactiveOnGitHub(row.github_state)) continue;
      if (row.parse_error || !row.has_workflow_dispatch) continue;
      if (parseJsonStringArray(row.required_inputs_missing_default_json).length > 0) continue;
      if (parseEventBranchMismatchJobsJson(row.event_branch_mismatch_jobs_json).length > 0) continue;
      const crons = parseJsonStringArray(row.crons_json);
      if (!crons.length) continue;
      const baselineMs = this.cycleBaseline(state, row);
      const due = resolveDueWorkflowCycle(crons, nowMs, graceMs, baselineMs, maxStaleLagMs);
      if (!due) continue;
      if (await this.cycleHandled(repoId, wfPath, due, nowMs - graceMs)) continue;
      return true;
    }
    return false;
  }

  /**
   * The time before which a workflow's cycles are never dispatched: when the guard was (re-)enabled, when the workflow
   * was first seen, and when GitHub reported it active again after it was disabled there.
   */
  private cycleBaseline(state: ActionsScheduleGuardStateRow, row: Row): number {
    return Math.max(Number(state.activated_at_ms), Number(row.first_seen_at_ms), Number(row.github_enabled_at_ms || 0));
  }

  /**
   * Whether the due cycle already has a dispatch row (dispatched, skipped or observed), or, inside the grace period, the
   * workflow has a recent fallback dispatch.
   */
  private async cycleHandled(repoId: string, wfPath: string, due: { cycleKey: string; subGrace?: boolean }, recentAfterMs: number): Promise<boolean> {
    if (await this.db.get(
      'SELECT 1 FROM actions_schedule_guard_dispatches WHERE repository_id=? AND workflow_path=? AND cycle_key=?',
      repoId,
      wfPath,
      due.cycleKey,
    )) {
      return true;
    }
    return Boolean(due.subGrace && await this.db.get(
      `SELECT 1 FROM actions_schedule_guard_dispatches
       WHERE repository_id=? AND workflow_path=? AND state IN ('inflight','dispatched','unknown') AND dispatched_at_ms > ?`,
      repoId,
      wfPath,
      recentAfterMs,
    ));
  }

  private async client(repo: Row, lease: string, refresh = false): Promise<Connected> {
    const repoId = String(repo.id);
    const account = await readAccount(this.store, String(repo.account_id), true);
    const installation = await installationRevision(this.store, repo);
    const held = this.clients.get(repoId);
    if (held) {
      const known = held.github.repository;
      const permissionsIncomplete = held.github.isAppInstallation
        && (held.github.installationPermissions?.actions !== 'write' || !held.github.installationPermissions?.contents);
      if (
        !refresh
        && !permissionsIncomplete
        && known.account_id === repo.account_id
        && known.owner_id === repo.owner_id
        && known.full_name === repo.full_name
        && held.credentials === account?.credentials
        && held.installation === installation
        && (!held.github.expiresAt || Date.parse(held.github.expiresAt) - this.now() > renewBeforeMs)
      ) {
        held.scan.lease = lease;
        return held;
      }
      await this.drop(repoId);
    }
    if (!account) return stop('github_account_missing');
    const scan = { lease };
    const guard = async () => {
      if (this.closing) stop('schedule_guard_closing');
      const policy = await readPolicy(this.store, repoId);
      if (!policy?.enabled) stop('repository_policy_disabled');
      const nowMs = this.now();
      if (
        !(await this.db.run(
          'UPDATE actions_schedule_guard_state SET lease_until=? WHERE repository_id=? AND lease=? AND lease_until>?',
          nowMs + LEASE_TTL_MS,
          repoId,
          scan.lease,
          nowMs,
        )).changes
      ) {
        stop('schedule_guard_lease_lost');
      }
    };
    const github = new GitHub(this.store, repo, registeredRedactor(this.store), guard, this.apiUrl);
    github.purpose = 'actions_schedule_guard';
    const connected: Connected = {
      github,
      scan,
      credentials: account.credentials,
      installation,
      repoPermissions: null,
    };
    this.clients.set(repoId, connected);
    const liveRepo = await github.connect(false, undefined, { metadata: 'read', contents: 'read', actions: 'read' });
    connected.repoPermissions = liveRepo?.permissions && typeof liveRepo.permissions === 'object'
      ? liveRepo.permissions as Record<string, unknown>
      : null;
    return connected;
  }

  private async drop(repoId: string): Promise<void> {
    const held = this.clients.get(repoId);
    if (!held) return;
    this.clients.delete(repoId);
    await held.github.revokeTokens('actions_schedule_guard');
  }

  private async syncPreflightMetadata(repo: Row, connected: Connected): Promise<ActionsScheduleGuardStateRow> {
    const repoId = String(repo.id);
    const account = await readAccount(this.store, String(repo.account_id));
    const accountType = account?.type ? String(account.type) : null;
    const github = connected.github;
    let actionsPermission: string | null = null;
    let contentsPermission: string | null = null;
    let hasWorkflowRunWebhook: number | null = null;
    let hasPushWebhook: number | null = null;

    if (accountType === 'github_app') {
      actionsPermission = github.installationPermissions?.actions ?? 'none';
      contentsPermission = github.installationPermissions?.contents ?? 'none';
      hasWorkflowRunWebhook = github.installationEvents ? Number(github.installationEvents.includes('workflow_run')) : null;
      hasPushWebhook = github.installationEvents ? Number(github.installationEvents.includes('push')) : null;
    } else if (accountType === 'bot_account') {
      const rp = connected.repoPermissions;
      if (rp) {
        const canWrite = rp.admin === true || rp.maintain === true || rp.push === true;
        const canRead = canWrite || rp.pull === true || rp.triage === true;
        actionsPermission = canWrite ? 'write' : canRead ? 'read' : 'none';
        contentsPermission = canWrite ? 'write' : canRead ? 'read' : 'none';
      }
    }

    await this.db.run(
      `UPDATE actions_schedule_guard_state
       SET default_branch=?, account_type=?, actions_permission=?, contents_permission=?,
           has_workflow_run_webhook=?, has_push_webhook=?, updated_at=?
       WHERE repository_id=?`,
      github.defaultBranch,
      accountType,
      actionsPermission,
      contentsPermission,
      hasWorkflowRunWebhook,
      hasPushWebhook,
      new Date(this.now()).toISOString(),
      repoId,
    );
    return this.state(repoId);
  }

  private async state(repoId: string): Promise<ActionsScheduleGuardStateRow> {
    return await this.db.get('SELECT * FROM actions_schedule_guard_state WHERE repository_id=?', repoId) as unknown as ActionsScheduleGuardStateRow;
  }

  private canWriteActions(state: ActionsScheduleGuardStateRow): boolean {
    if (state.account_type === 'github_app') {
      return state.actions_permission === 'write' || state.actions_permission === 'admin';
    }
    if (state.actions_permission === null) return true;
    return state.actions_permission === 'write' || state.actions_permission === 'admin';
  }

  private canReadContents(state: ActionsScheduleGuardStateRow): boolean {
    if (state.contents_permission === null) return true;
    return ['read', 'write', 'admin'].includes(state.contents_permission);
  }

  private async processRepository(
    repo: Row,
    lease: string,
    work: { needsScan: boolean; hasPendingCancel: boolean; hasDueDispatch: boolean; hasLateFallbackPoll: boolean },
  ): Promise<void> {
    const repoId = String(repo.id);
    const connected = await this.client(repo, lease);
    const state = await this.syncPreflightMetadata(repo, connected);
    const github = connected.github;

    if (work.needsScan) {
      await this.scanWorkflows(github, repo, lease, Boolean(state.scan_needed));
    }

    const freshSettings = await getActionsScheduleGuardSettings(this.store, repoId);
    const freshState = await this.state(repoId);

    if (freshSettings.enabled) {
      await this.checkDueWorkflows(github, repo, freshSettings, freshState);
    }
    if (freshSettings.enabled && freshSettings.cancel_late_duplicate && work.hasLateFallbackPoll) {
      await this.discoverMissedLateScheduleRuns(github, repo, freshSettings, freshState);
    }
    await this.processPendingCancels(github, repo, freshSettings, freshState);
  }

  private async scanWorkflows(github: GitHub, repo: Row, lease: string, force: boolean): Promise<void> {
    const repoId = String(repo.id);
    const nowMs = this.now();
    const state = await this.state(repoId);
    // Records the scan only while it still holds the lease; the workflows it found and their states on GitHub replace the
    // stored ones in the same transaction, so a scan that lost its lease writes nothing.
    const finish = (
      sha: string | null | undefined,
      workflows?: readonly ParsedScheduledWorkflow[],
      listing?: WorkflowStateListing | null,
    ) => this.store.pg.transaction(async () => {
      const held = await this.db.run(
        `UPDATE actions_schedule_guard_state
         SET ${sha === undefined ? '' : 'last_scanned_sha=?, '}last_scanned_at_ms=?, next_scan_at_ms=?, scan_needed=0, last_error=NULL, updated_at=?
         WHERE repository_id=? AND lease=?`,
        ...(sha === undefined ? [] : [sha]),
        nowMs,
        nowMs + this.scanIntervalMs,
        new Date(nowMs).toISOString(),
        repoId,
        lease,
      );
      if (held.changes && workflows) await saveScannedScheduledWorkflows(this.store, repoId, sha ?? null, workflows, nowMs);
      if (held.changes && listing) await saveWorkflowGitHubStates(this.store, repoId, listing.states, nowMs, listing.complete);
    });
    if (!this.canReadContents(state)) {
      await finish(undefined);
      return;
    }

    const refObj = await github.ref(github.defaultBranch);
    const headSha = typeof refObj?.object?.sha === 'string' && /^[a-f0-9]{40}$/.test(refObj.object.sha)
      ? refObj.object.sha
      : null;

    if (!headSha) {
      await finish(null, []);
      return;
    }

    // Disabling or enabling a workflow on GitHub makes no commit, so its state is read on every scan, also when the
    // default branch has not moved; a repository without scheduled workflows needs no read.
    if (!force && state.last_scanned_sha === headSha && Number(state.last_scanned_at_ms) > 0) {
      const managed = await this.db.get('SELECT 1 FROM actions_schedule_guard_workflows WHERE repository_id=? LIMIT 1', repoId);
      await finish(undefined, undefined, managed ? await this.readWorkflowStates(github) : null);
      return;
    }

    const files = await this.readWorkflowFilesFromTrustedCommit(github, repoId, headSha);
    const parsed: ParsedScheduledWorkflow[] = [];
    for (const file of files) {
      const wf = parseScheduledWorkflowYaml(file.path, file.content);
      if (wf) parsed.push(wf);
    }
    parsed.sort((a, b) => a.workflow_path.localeCompare(b.workflow_path, 'en'));
    await finish(headSha, parsed, parsed.length ? await this.readWorkflowStates(github) : null);
  }

  /**
   * Every workflow's state on GitHub (`GET /actions/workflows`, one page of 100 for most repositories), keyed by
   * lower-cased path. Null when GitHub answers with an error: the stored states then stay as they were. The listing is
   * complete only when it reached its end (a short page, or a numeric `total_count` it covers). One cut off after
   * MAX_WORKFLOW_STATE_PAGES updates the workflows it lists and leaves the stored states of the others alone; their
   * dispatches still get the live check.
   */
  private async readWorkflowStates(github: GitHub): Promise<WorkflowStateListing | null> {
    const states = new Map<string, WorkflowGitHubState>();
    try {
      for (let page = 1; page <= MAX_WORKFLOW_STATE_PAGES; page++) {
        const listing = await github.request('GET', github.path(`/actions/workflows?per_page=100&page=${page}`), undefined, true);
        if (!listing) return null;
        const items: unknown[] = Array.isArray(listing.workflows) ? listing.workflows : [];
        for (const item of items) {
          const path = (item as { path?: unknown } | null)?.path;
          const state = githubWorkflowState(item);
          if (typeof path === 'string' && path && state) states.set(path.toLowerCase(), state);
        }
        const total = listing.total_count;
        if (items.length < 100 || (typeof total === 'number' && page * 100 >= total)) return { states, complete: true };
      }
    } catch (error) {
      if (error instanceof TaskError && WORKFLOW_STATE_READ_FAILURE.test(error.code)) return null;
      throw error;
    }
    return { states, complete: false };
  }

  /** One workflow's state on GitHub right now; undefined when GitHub does not know the workflow file. */
  private async liveWorkflowState(github: GitHub, wfBasename: string): Promise<WorkflowGitHubState | null | undefined> {
    const workflow = await github.request('GET', github.path(`/actions/workflows/${encodeURIComponent(wfBasename)}`), undefined, true);
    return workflow ? githubWorkflowState(workflow) : undefined;
  }

  /** Records the due cycle of a workflow GitHub reports as not active as skipped: GitHub would refuse its dispatch. */
  private async skipDisabledCycle(
    repoId: string,
    wfPath: string,
    wfBasename: string,
    defaultBranch: string,
    due: { cycleAtMs: number; nextCycleAtMs: number; cycleKey: string },
    graceMinutes: number,
  ): Promise<void> {
    const nowIso = new Date(this.now()).toISOString();
    await this.db.run(
      `INSERT INTO actions_schedule_guard_dispatches
        (id, repository_id, workflow_path, workflow_basename, default_branch, cycle_key,
         cycle_at_ms, next_cycle_at_ms, grace_minutes, state, reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'skipped', 'workflow_disabled', ?, ?) ON CONFLICT DO NOTHING`,
      `asgd_${randomId().slice(0, 16)}`,
      repoId,
      wfPath,
      wfBasename,
      defaultBranch,
      due.cycleKey,
      due.cycleAtMs,
      due.nextCycleAtMs,
      graceMinutes,
      nowIso,
      nowIso,
    );
    await pruneScheduleGuardHistory(this.store, repoId, this.now());
  }

  private async readWorkflowFilesFromTrustedCommit(
    github: GitHub,
    repositoryId: string,
    commitSha: string,
  ): Promise<Array<{ path: string; content: string }>> {
    // 1. Prefer existing local GitCache commit (0 extra GitHub API calls).
    if (this.gitCache) {
      try {
        const listing = await this.gitCache.listing(repositoryId, commitSha);
        const candidates = listing.tree
          .filter(
            e => e.type === 'blob'
              && ['100644', '100755'].includes(e.mode)
              && isWorkflowFilePath(e.path)
              && (e.size ?? 0) <= MAX_WORKFLOW_FILE_BYTES,
          )
          .slice(0, MAX_WORKFLOW_FILES);
        const out: Array<{ path: string; content: string }> = [];
        let complete = true;
        for (const entry of candidates) {
          const blob = await this.gitCache.blob(repositoryId, entry.sha);
          if (!blob) { complete = false; break; }
          if (blob.length <= MAX_WORKFLOW_FILE_BYTES) {
            out.push({ path: entry.path, content: blob.toString('utf8') });
          }
        }
        if (complete) return out;
      } catch {
        // Cache miss or unavailable: fall back cleanly to GitHub REST API for `.github/workflows`.
      }
    }

    // 2. Fallback to GitHub Contents + immutable Blob API pinned to the trusted default-branch commit SHA.
    const dir = await github.request(
      'GET',
      github.path('/contents/.github/workflows?ref=' + encodeURIComponent(commitSha)),
      undefined,
      true,
    );
    if (!Array.isArray(dir)) return [];

    const out: Array<{ path: string; content: string }> = [];
    for (const item of dir) {
      if (out.length >= MAX_WORKFLOW_FILES) break;
      if (!item || item.type !== 'file') continue;
      const path = typeof item.path === 'string' ? item.path : '';
      if (!isWorkflowFilePath(path)) continue;
      if (Number(item.size || 0) > MAX_WORKFLOW_FILE_BYTES) continue;

      if (typeof item.content === 'string') {
        const buf = Buffer.from(item.content, item.encoding === 'base64' ? 'base64' : 'utf8');
        if (buf.length <= MAX_WORKFLOW_FILE_BYTES) out.push({ path, content: buf.toString('utf8') });
        continue;
      }
      const sha = typeof item.sha === 'string' ? item.sha : '';
      if (!/^[a-f0-9]{40}$/.test(sha)) continue;
      const blob = await github.snapshotBlob(sha);
      if (!blob || blob.skipped || typeof blob.content !== 'string') continue;
      const buf = Buffer.from(blob.content, blob.encoding === 'base64' ? 'base64' : 'utf8');
      if (buf.length <= MAX_WORKFLOW_FILE_BYTES) out.push({ path, content: buf.toString('utf8') });
    }
    return out;
  }

  private async checkDueWorkflows(
    github: GitHub,
    repo: Row,
    settings: ActionsScheduleGuardSettings,
    state: ActionsScheduleGuardStateRow,
  ): Promise<void> {
    const repoId = String(repo.id);
    const policy = await readPolicy(this.store, repoId);
    if (!policy?.enabled || !settings.enabled) return;
    if (!covers(projectCeiling(this.store, repoId, policy), ACTIONS_SCHEDULE_GUARD_REQUIRED_CEILING)) return;
    if (!this.canWriteActions(state)) return;

    // COLLATE "C": SQLite ordered the paths by their bytes.
    const rows = await this.db.all(
      'SELECT * FROM actions_schedule_guard_workflows WHERE repository_id=? ORDER BY workflow_path COLLATE "C" ASC',
      repoId,
    );
    const excluded = new Set(settings.excluded_workflows.map(w => w.toLowerCase()));
    const graceMs = settings.grace_minutes * 60_000;
    const maxStaleLagMs = Math.max(graceMs + 2 * 3600_000, 3 * 3600_000);
    const defaultBranch = github.defaultBranch;

    for (const row of rows) {
      if (this.closing) break;
      const wfPath = String(row.workflow_path);
      const wfBasename = String(row.workflow_basename);
      if (excluded.has(wfPath.toLowerCase())) continue;
      if (workflowInactiveOnGitHub(row.github_state)) continue;
      if (row.parse_error || !row.has_workflow_dispatch) continue;
      if (parseJsonStringArray(row.required_inputs_missing_default_json).length > 0) continue;
      if (parseEventBranchMismatchJobsJson(row.event_branch_mismatch_jobs_json).length > 0) continue;
      const crons = parseJsonStringArray(row.crons_json);
      if (!crons.length) continue;

      const nowMs = this.now();
      const baselineMs = this.cycleBaseline(state, row);
      const due = resolveDueWorkflowCycle(crons, nowMs, graceMs, baselineMs, maxStaleLagMs);
      if (!due) continue;
      if (await this.cycleHandled(repoId, wfPath, due, nowMs - graceMs)) continue;

      // Confirm live on GitHub right before dispatching.
      const listing = await github.request(
        'GET',
        github.path(`/actions/workflows/${encodeURIComponent(wfBasename)}/runs?branch=${encodeURIComponent(defaultBranch)}&per_page=30`),
        undefined,
        true,
      );
      if (!listing) {
        // Workflow file not found on GitHub Actions API: schedule a fresh default-branch scan.
        await requestScheduleGuardScan(this.store, repoId, nowMs, false);
        continue;
      }
      const runs = Array.isArray(listing.workflow_runs) ? listing.workflow_runs : [];
      const windowStartMs = due.cycleAtMs - 30_000;
      const windowEndMs = due.subGrace ? nowMs + 60_000 : due.nextCycleAtMs;
      const cycleRuns = runs.filter((r: any) => {
        if (String(r?.head_branch || '') !== defaultBranch) return false;
        const createdMs = typeof r?.created_at === 'string' ? Date.parse(r.created_at) : NaN;
        return Number.isFinite(createdMs) && createdMs >= windowStartMs && createdMs < windowEndMs;
      });

      const scheduleRun = cycleRuns.find((r: any) => String(r?.event || '').toLowerCase() === 'schedule');
      if (scheduleRun) {
        const nowIso = new Date(this.now()).toISOString();
        await this.db.run(
          `INSERT INTO actions_schedule_guard_dispatches
            (id, repository_id, workflow_path, workflow_basename, default_branch, cycle_key,
             cycle_at_ms, next_cycle_at_ms, grace_minutes, state, reason, observed_run_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'skipped', 'schedule_already_ran', ?, ?, ?) ON CONFLICT DO NOTHING`,
          `asgd_${randomId().slice(0, 16)}`,
          repoId,
          wfPath,
          wfBasename,
          defaultBranch,
          due.cycleKey,
          due.cycleAtMs,
          due.nextCycleAtMs,
          settings.grace_minutes,
          Number(scheduleRun.id) || null,
          nowIso,
          nowIso,
        );
        await pruneScheduleGuardHistory(this.store, repoId, this.now());
        continue;
      }

      const activeOrSuccess = cycleRuns.find((r: any) => {
        const st = String(r?.status || '').toLowerCase();
        const conc = String(r?.conclusion || '').toLowerCase();
        return ACTIVE_RUN_STATUSES.has(st) || (st === 'completed' && conc === 'success');
      });
      if (activeOrSuccess) {
        const st = String(activeOrSuccess.status || '').toLowerCase();
        const nowIso = new Date(this.now()).toISOString();
        await this.db.run(
          `INSERT INTO actions_schedule_guard_dispatches
            (id, repository_id, workflow_path, workflow_basename, default_branch, cycle_key,
             cycle_at_ms, next_cycle_at_ms, grace_minutes, state, reason, observed_run_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'skipped', ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          `asgd_${randomId().slice(0, 16)}`,
          repoId,
          wfPath,
          wfBasename,
          defaultBranch,
          due.cycleKey,
          due.cycleAtMs,
          due.nextCycleAtMs,
          settings.grace_minutes,
          st === 'completed' ? 'cycle_already_succeeded' : 'cycle_run_active',
          Number(activeOrSuccess.id) || null,
          nowIso,
          nowIso,
        );
        await pruneScheduleGuardHistory(this.store, repoId, this.now());
        continue;
      }

      // Re-verify live policy/settings immediately before sending workflow_dispatch: the policy PostgreSQL has now.
      const recheckPolicy = await readPolicy(this.store, repoId);
      const recheckSettings = await getActionsScheduleGuardSettings(this.store, repoId);
      if (
        !recheckPolicy?.enabled
        || !recheckSettings.enabled
        || !covers(projectCeiling(this.store, repoId, recheckPolicy), ACTIONS_SCHEDULE_GUARD_REQUIRED_CEILING)
        || recheckSettings.excluded_workflows.some(w => w.toLowerCase() === wfPath.toLowerCase())
      ) {
        continue;
      }

      // The workflow may have been disabled on GitHub since the last scan: GitHub would answer the dispatch with 422.
      const live = await this.liveWorkflowState(github, wfBasename);
      if (live === undefined) {
        await requestScheduleGuardScan(this.store, repoId, nowMs, false);
        continue;
      }
      if (live) await saveWorkflowGitHubStates(this.store, repoId, new Map([[wfPath.toLowerCase(), live]]), this.now(), false);
      if (live && workflowInactiveOnGitHub(live.state)) {
        await this.skipDisabledCycle(repoId, wfPath, wfBasename, defaultBranch, due, recheckSettings.grace_minutes);
        continue;
      }

      await this.dispatchFallbackRun(github, repoId, wfPath, wfBasename, defaultBranch, due, recheckSettings.grace_minutes);
    }
  }

  private async dispatchFallbackRun(
    github: GitHub,
    repoId: string,
    wfPath: string,
    wfBasename: string,
    defaultBranch: string,
    due: { cycleAtMs: number; nextCycleAtMs: number; cycleKey: string },
    graceMinutes: number,
  ): Promise<void> {
    const dispatchId = `asgd_${randomId().slice(0, 16)}`;
    const dispatchedAtMs = this.now();
    const nowIso = new Date(dispatchedAtMs).toISOString();
    const dispatchKey = `schedule_guard:${wfPath}:${due.cycleKey}`;

    // Claims the cycle: the in-flight row (unique per workflow and cycle) and its bot dispatch record commit together
    // before GitHub is called; a concurrent claim of the same cycle waits for this one and then inserts nothing.
    const botDispatchId = await this.store.pg.transaction(async () => {
      const inserted = await this.db.run(
        `INSERT INTO actions_schedule_guard_dispatches
          (id, repository_id, workflow_path, workflow_basename, default_branch, cycle_key,
           cycle_at_ms, next_cycle_at_ms, grace_minutes, state, dispatched_at_ms, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'inflight', ?, ?, ?) ON CONFLICT DO NOTHING`,
        dispatchId,
        repoId,
        wfPath,
        wfBasename,
        defaultBranch,
        due.cycleKey,
        due.cycleAtMs,
        due.nextCycleAtMs,
        graceMinutes,
        dispatchedAtMs,
        nowIso,
        nowIso,
      );
      if (!inserted.changes) return null;
      const botId = await recordBotWorkflowDispatch(this.store, {
        repositoryId: repoId,
        taskId: null,
        triggerId: null,
        source: 'schedule_guard',
        dispatchKey,
        workflow: wfPath,
        ref: defaultBranch,
        state: 'inflight',
        dispatchedAtMs,
      });
      await this.db.run('UPDATE actions_schedule_guard_dispatches SET bot_dispatch_id=? WHERE id=?', botId, dispatchId);
      return botId;
    });
    if (botDispatchId === null) return;

    try {
      const response = await github.withPermissions({ actions: 'write' }, writeToken =>
        github.request(
          'POST',
          github.path(`/actions/workflows/${encodeURIComponent(wfBasename)}/dispatches`),
          { ref: defaultBranch, return_run_details: true },
          false,
          writeToken,
        ),
      );

      let runId: number | null = Number.isSafeInteger(Number(response?.workflow_run_id)) && Number(response.workflow_run_id) > 0
        ? Number(response.workflow_run_id)
        : null;
      let htmlUrl: string | null = typeof response?.html_url === 'string' && /^https:\/\//.test(response.html_url)
        ? response.html_url
        : typeof response?.run_url === 'string' && /^https:\/\//.test(response.run_url)
          ? response.run_url
          : null;

      if (runId === null) {
        const found = await this.lookupDispatchedRunBestEffort(github, repoId, wfBasename, defaultBranch, dispatchedAtMs);
        if (found) {
          runId = found.runId;
          htmlUrl = htmlUrl ?? found.htmlUrl;
        }
      }

      const doneMs = this.now();
      const doneIso = new Date(doneMs).toISOString();
      // Both records and the audit of the dispatch commit together.
      await this.store.pg.transaction(async () => {
        await this.db.run(
          `UPDATE actions_schedule_guard_dispatches
           SET state='dispatched', reason='delayed_schedule_fallback', dispatch_run_id=?, dispatch_html_url=?,
               dispatched_at_ms=?, dispatched_at=?, updated_at=?
           WHERE id=?`,
          runId,
          htmlUrl,
          dispatchedAtMs,
          nowIso,
          doneIso,
          dispatchId,
        );
        await this.db.run(
          "UPDATE bot_workflow_dispatches SET state='sent', run_id=?, html_url=?, updated_at=? WHERE id=?",
          runId,
          htmlUrl,
          doneIso,
          botDispatchId,
        );
        this.store.audit(
          'system:actions_schedule_guard',
          'actions_schedule_guard.dispatched',
          `${wfPath}@${defaultBranch} cycle=${due.cycleKey}${runId ? ` #${runId}` : ''}`,
          repoId,
        );
      });
      await pruneScheduleGuardHistory(this.store, repoId, doneMs);
    } catch (error) {
      const errIso = new Date(this.now()).toISOString();
      if (error instanceof TaskError && error.code === 'github_rate_limited') {
        // Request was not sent when blocked by rate limiter; clear inflight so retry runs after backoff.
        await this.store.pg.transaction(async () => {
          await this.db.run('DELETE FROM actions_schedule_guard_dispatches WHERE id=? AND state=?', dispatchId, 'inflight');
          await this.db.run('DELETE FROM bot_workflow_dispatches WHERE id=? AND state=?', botDispatchId, 'inflight');
        });
        throw error;
      }
      const code = error instanceof TaskError ? error.code : 'dispatch_failed';
      // A 422 also answers a dispatch of a workflow disabled since the check above. Once GitHub confirms the workflow is
      // not active, the cycle is skipped, not failed: GitHub refused the dispatch, so no run exists and the bot
      // dispatch record goes. When the confirmation cannot be read the 422 stays failed; a rate limit on it is rethrown
      // once the cycle is recorded, so the tick backs off instead of asking for a rescan at once.
      let confirmLimited: unknown;
      if (code === 'github_http_422') {
        let live: WorkflowGitHubState | null | undefined = null;
        try {
          live = await this.liveWorkflowState(github, wfBasename);
        } catch (confirmError) {
          if (confirmError instanceof TaskError && confirmError.code === 'github_rate_limited') confirmLimited = confirmError;
        }
        if (live && workflowInactiveOnGitHub(live.state)) {
          await this.store.pg.transaction(async () => {
            await this.db.run(
              "UPDATE actions_schedule_guard_dispatches SET state='skipped', reason='workflow_disabled', bot_dispatch_id=NULL, updated_at=? WHERE id=?",
              errIso,
              dispatchId,
            );
            await this.db.run('DELETE FROM bot_workflow_dispatches WHERE id=?', botDispatchId);
            await saveWorkflowGitHubStates(this.store, repoId, new Map([[wfPath.toLowerCase(), live]]), this.now(), false);
          });
          await pruneScheduleGuardHistory(this.store, repoId, this.now());
          return;
        }
      }
      const isUnknown = error instanceof TaskError && error.code === 'github_response_unknown';
      await this.store.pg.transaction(async () => {
        await this.db.run(
          'UPDATE actions_schedule_guard_dispatches SET state=?, reason=?, updated_at=? WHERE id=?',
          isUnknown ? 'unknown' : 'failed',
          code,
          errIso,
          dispatchId,
        );
        await this.db.run(
          'UPDATE bot_workflow_dispatches SET state=?, updated_at=? WHERE id=?',
          isUnknown ? 'unknown' : 'failed',
          errIso,
          botDispatchId,
        );
      });
      if (confirmLimited) throw confirmLimited;
      if (code === 'github_http_422' || code === 'github_permission_404') {
        await requestScheduleGuardScan(this.store, repoId, this.now(), false);
      }
    }
  }

  private async lookupDispatchedRunBestEffort(
    github: GitHub,
    repoId: string,
    workflowBasename: string,
    defaultBranch: string,
    dispatchedAtMs: number,
  ): Promise<{ runId: number; htmlUrl: string | null } | null> {
    const attempts = this.dispatchLookupDelayMs > 0 ? 2 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0 && this.dispatchLookupDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, this.dispatchLookupDelayMs));
      }
      let listing: any;
      try {
        listing = await github.request(
          'GET',
          github.path(`/actions/workflows/${encodeURIComponent(workflowBasename)}/runs?event=workflow_dispatch&branch=${encodeURIComponent(defaultBranch)}&per_page=10`),
          undefined,
          true,
        );
      } catch {
        return null;
      }
      const runs = Array.isArray(listing?.workflow_runs) ? listing.workflow_runs : [];
      const claimedIds = await this.claimedRunIds(repoId, runs.map((r: any) => Number(r?.id)));
      const matching = runs
        .filter((r: any) => {
          const id = Number(r?.id);
          if (!Number.isSafeInteger(id) || id < 1 || claimedIds.has(id)) return false;
          if (String(r?.head_branch || '') !== defaultBranch) return false;
          const createdMs = typeof r?.created_at === 'string' ? Date.parse(r.created_at) : NaN;
          if (!Number.isFinite(createdMs) || createdMs < dispatchedAtMs - 15_000 || createdMs > dispatchedAtMs + 10 * 60_000) {
            return false;
          }
          if (github.actorId && r?.triggering_actor?.id != null && String(r.triggering_actor.id) !== String(github.actorId)) {
            return false;
          }
          return true;
        })
        .sort((a: any, b: any) => Date.parse(String(b?.created_at || 0)) - Date.parse(String(a?.created_at || 0)));
      if (matching.length > 0) {
        const top = matching[0];
        return {
          runId: Number(top.id),
          htmlUrl: typeof top.html_url === 'string' && /^https:\/\//.test(top.html_url) ? top.html_url : null,
        };
      }
    }
    return null;
  }

  /**
   * The listed runs a fallback or bot dispatch already claimed, looked up by run rather than reading every claimed run id
   * of the repository.
   */
  private async claimedRunIds(repoId: string, listed: number[]): Promise<Set<number>> {
    const ids = listed.filter(id => Number.isSafeInteger(id) && id > 0).map(String);
    if (!ids.length) return new Set();
    const sql = this.store.pg.sql;
    const rows = await sql`SELECT dispatch_run_id AS run_id FROM actions_schedule_guard_dispatches
        WHERE repository_id=${repoId} AND dispatch_run_id = ANY(${ids}::bigint[])
      UNION SELECT run_id FROM bot_workflow_dispatches WHERE repository_id=${repoId} AND run_id = ANY(${ids}::bigint[])`;
    return new Set(rows.map(row => Number(row.run_id)));
  }

  /**
   * Low-frequency fallback discovery of late duplicate `schedule` runs for active fallback cycles
   * (covers installations where `workflow_run` webhook delivery was dropped or not subscribed).
   */
  private async discoverMissedLateScheduleRuns(
    github: GitHub,
    repo: Row,
    settings: ActionsScheduleGuardSettings,
    state: ActionsScheduleGuardStateRow,
  ): Promise<void> {
    const repoId = String(repo.id);
    if (!this.canWriteActions(state)) return;
    const nowMs = this.now();
    const cutoff = nowMs - this.lateCheckIntervalMs;
    const minDispatched = nowMs - 6 * 3600_000;
    const activeDispatches = await this.db.all(
      `SELECT * FROM actions_schedule_guard_dispatches
       WHERE repository_id=?
         AND state='dispatched'
         AND next_cycle_at_ms > ?
         AND dispatched_at_ms >= ?
         AND last_late_check_at_ms <= ?
       ORDER BY dispatched_at_ms DESC
       LIMIT 10`,
      repoId,
      nowMs,
      minDispatched,
      cutoff,
    );
    const excluded = new Set(settings.excluded_workflows.map(w => w.toLowerCase()));
    const nowIso = new Date(nowMs).toISOString();

    for (const d of activeDispatches) {
      if (this.closing) break;
      const wfPath = String(d.workflow_path);
      await this.db.run(
        'UPDATE actions_schedule_guard_dispatches SET last_late_check_at_ms=?, updated_at=? WHERE id=?',
        nowMs,
        nowIso,
        String(d.id),
      );
      if (excluded.has(wfPath.toLowerCase())) continue;
      const wfMeta = await this.db.get(
        'SELECT event_branch_mismatch_jobs_json FROM actions_schedule_guard_workflows WHERE repository_id=? AND lower(workflow_path)=lower(?)',
        repoId,
        wfPath,
      );
      if (wfMeta && parseEventBranchMismatchJobsJson(wfMeta.event_branch_mismatch_jobs_json).length > 0) continue;
      let listing: any;
      try {
        listing = await github.request(
          'GET',
          github.path(`/actions/workflows/${encodeURIComponent(String(d.workflow_basename))}/runs?event=schedule&branch=${encodeURIComponent(String(d.default_branch))}&per_page=10`),
          undefined,
          true,
        );
      } catch (error) {
        if (error instanceof TaskError && error.code === 'github_rate_limited') throw error;
        continue;
      }
      const runs = Array.isArray(listing?.workflow_runs) ? listing.workflow_runs : [];
      for (const r of runs) {
        const lateId = Number(r?.id);
        if (!Number.isSafeInteger(lateId) || lateId < 1 || lateId === Number(d.dispatch_run_id || 0)) continue;
        if (String(r?.event || '').toLowerCase() !== 'schedule') continue;
        if (String(r?.head_branch || '') !== String(d.default_branch)) continue;
        const createdMs = typeof r?.created_at === 'string' ? Date.parse(r.created_at) : NaN;
        if (!Number.isFinite(createdMs)) continue;
        if (createdMs < Number(d.cycle_at_ms) || createdMs >= Number(d.next_cycle_at_ms)) continue;
        const st = String(r?.status || '').toLowerCase();
        if (st === 'completed') continue;
        const htmlUrl = typeof r?.html_url === 'string' && /^https:\/\//.test(r.html_url) ? r.html_url : null;
        await this.db.run(
          `INSERT INTO actions_schedule_guard_cancels
            (id, repository_id, dispatch_id, workflow_path, cycle_key, late_run_id, late_run_created_at, late_run_html_url,
             dispatch_run_id, decision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT DO NOTHING`,
          `asgc_${randomId().slice(0, 16)}`,
          repoId,
          String(d.id),
          wfPath,
          String(d.cycle_key),
          lateId,
          new Date(createdMs).toISOString(),
          htmlUrl,
          d.dispatch_run_id ?? null,
          nowIso,
          nowIso,
        );
      }
    }
  }

  /**
   * Processes queued late-duplicate `schedule` run candidates with strict fail-closed anti-double-kill verification:
   * 1. Confirms same repo, workflow, default branch, `event === 'schedule'`, `runB.id !== runA.id`, and
   *    `runB.created_at` strictly inside LaunchPad's dispatched logical cycle `[cycleAt, nextCycleAt)`.
   * 2. Re-fetches `runA`'s live GitHub status immediately before cancelling `runB`.
   * 3. Cancels `runB` ONLY when `runA` is confirmed held or running (`queued`, `pending`, `waiting`, `requested`,
   *    `in_progress`) or `completed` with `conclusion === 'success'`; preserves `runB` whenever `runA` is `cancelled`,
   *    `failure`, `timed_out`, another non-success conclusion, or unconfirmed.
   */
  private async processPendingCancels(
    github: GitHub,
    repo: Row,
    settings: ActionsScheduleGuardSettings,
    state: ActionsScheduleGuardStateRow,
  ): Promise<void> {
    const repoId = String(repo.id);
    const pending = await this.db.all(
      "SELECT * FROM actions_schedule_guard_cancels WHERE repository_id=? AND decision='pending' ORDER BY created_at ASC LIMIT 20",
      repoId,
    );
    if (!pending.length) return;

    // A candidate's first decision is final (the lease makes this tick its only processor); the audit of a decision
    // commits with it.
    const recordDecision = (
      cancelId: string,
      decision: GuardCancelDecision,
      detail: string,
      runAInfo?: { id?: number | null; status?: string | null; conclusion?: string | null },
      audit?: { action: string; resource: string },
    ) => this.store.pg.transaction(async () => {
      const recorded = await this.db.run(
        `UPDATE actions_schedule_guard_cancels
         SET decision=?, detail=?,
             dispatch_run_id=COALESCE(?, dispatch_run_id),
             dispatch_run_status=COALESCE(?, dispatch_run_status),
             dispatch_run_conclusion=COALESCE(?, dispatch_run_conclusion),
             updated_at=?
         WHERE id=? AND decision='pending'`,
        decision,
        detail,
        runAInfo?.id ?? null,
        runAInfo?.status ?? null,
        runAInfo?.conclusion ?? null,
        new Date(this.now()).toISOString(),
        cancelId,
      );
      if (recorded.changes && audit) this.store.audit('system:actions_schedule_guard', audit.action, audit.resource, repoId);
    });

    for (const item of pending) {
      if (this.closing) break;
      const cancelId = String(item.id);
      const lateRunId = Number(item.late_run_id);
      const dispatch = await this.db.get('SELECT * FROM actions_schedule_guard_dispatches WHERE id=?', String(item.dispatch_id));
      if (!dispatch) {
        await recordDecision(cancelId, 'preserved_run_a_unconfirmed', '未找到关联的补触发周期记录，已放行迟到运行。');
        continue;
      }

      const policy = await readPolicy(this.store, repoId);
      const latestSettings = await getActionsScheduleGuardSettings(this.store, repoId);
      const excluded = latestSettings.excluded_workflows.some(w => w.toLowerCase() === String(dispatch.workflow_path).toLowerCase());
      if (!policy?.enabled || !latestSettings.enabled || !latestSettings.cancel_late_duplicate || excluded) {
        await recordDecision(cancelId, 'preserved_cancel_disabled', '项目停用、已排除该工作流或已关闭迟到重复自动取消开关，已放行该运行。');
        continue;
      }
      const wfCancelMeta = await this.db.get(
        'SELECT event_branch_mismatch_jobs_json FROM actions_schedule_guard_workflows WHERE repository_id=? AND lower(workflow_path)=lower(?)',
        repoId,
        String(dispatch.workflow_path),
      );
      if (wfCancelMeta && parseEventBranchMismatchJobsJson(wfCancelMeta.event_branch_mismatch_jobs_json).length > 0) {
        await recordDecision(cancelId, 'preserved_cancel_disabled', '该工作流 schedule 与无参 workflow_dispatch 事件分支不一致，已放行原生 schedule 运行。');
        continue;
      }
      if (!covers(projectCeiling(this.store, repoId, policy), ACTIONS_SCHEDULE_GUARD_REQUIRED_CEILING) || !this.canWriteActions(state)) {
        await recordDecision(cancelId, 'preserved_permission_missing', '项目能力上限不足（需 issue 档位）或缺少 actions: write 权限，已放行该运行。');
        continue;
      }

      // Resolve runA ID if the initial dispatch returned 204 without workflow_run_id.
      let runAId: number | null = dispatch.dispatch_run_id != null ? Number(dispatch.dispatch_run_id) : null;
      if (runAId === null && dispatch.dispatched_at_ms != null) {
        const found = await this.lookupDispatchedRunBestEffort(
          github,
          repoId,
          String(dispatch.workflow_basename),
          String(dispatch.default_branch),
          Number(dispatch.dispatched_at_ms),
        );
        if (found) {
          runAId = found.runId;
          const nowIso = new Date(this.now()).toISOString();
          await this.store.pg.transaction(async () => {
            await this.db.run(
              "UPDATE actions_schedule_guard_dispatches SET dispatch_run_id=?, dispatch_html_url=COALESCE(dispatch_html_url, ?), state=CASE WHEN state='unknown' THEN 'dispatched' ELSE state END, updated_at=? WHERE id=?",
              runAId,
              found.htmlUrl,
              nowIso,
              String(dispatch.id),
            );
            if (dispatch.bot_dispatch_id) {
              await this.db.run(
                'UPDATE bot_workflow_dispatches SET run_id=?, html_url=COALESCE(html_url, ?), updated_at=? WHERE id=? AND run_id IS NULL',
                runAId,
                found.htmlUrl,
                nowIso,
                dispatch.bot_dispatch_id,
              );
            }
          });
        }
      }

      if (runAId === null || !Number.isSafeInteger(runAId) || runAId < 1 || runAId === lateRunId) {
        await recordDecision(
          cancelId,
          'preserved_run_a_unconfirmed',
          runAId === lateRunId
            ? '目标运行与补触发运行 ID 相同，拒绝取消。'
            : '未能确认补触发运行 runA 的 run_id，按安全原则放行迟到 schedule 运行防误杀。',
          { id: runAId },
        );
        continue;
      }

      // 1. Live-verify runB invariants first.
      let liveRunB: any;
      try {
        liveRunB = await github.request('GET', github.path('/actions/runs/' + lateRunId), undefined, true);
      } catch (error) {
        if (error instanceof TaskError && error.code === 'github_rate_limited') throw error;
        await recordDecision(cancelId, 'preserved_run_a_unconfirmed', `无法核验迟到运行 #${lateRunId} 的最新状态，已放行。`, { id: runAId });
        continue;
      }
      if (
        !liveRunB
        || Number(liveRunB.id) !== lateRunId
        || (liveRunB.repository?.id != null && String(liveRunB.repository.id) !== repoId)
      ) {
        await recordDecision(cancelId, 'preserved_run_a_unconfirmed', `迟到运行 #${lateRunId} 不存在或仓库身份不匹配，已放弃取消。`, { id: runAId });
        continue;
      }
      const liveBEvent = String(liveRunB.event || '').toLowerCase();
      const liveBBranch = String(liveRunB.head_branch || '');
      const liveBCreatedMs = typeof liveRunB.created_at === 'string' ? Date.parse(liveRunB.created_at) : NaN;
      const liveBStatus = String(liveRunB.status || '').toLowerCase();

      if (
        liveBEvent !== 'schedule'
        || liveBBranch !== String(dispatch.default_branch)
        || !Number.isFinite(liveBCreatedMs)
        || liveBCreatedMs < Number(dispatch.cycle_at_ms)
        || liveBCreatedMs >= Number(dispatch.next_cycle_at_ms)
      ) {
        await recordDecision(
          cancelId,
          'preserved_run_a_unconfirmed',
          `实时核验发现运行 #${lateRunId}（event=${liveBEvent || 'unknown'}, branch=${liveBBranch || 'unknown'}）不完全归属已补触发周期 ${dispatch.cycle_key}，已放行。`,
          { id: runAId },
        );
        continue;
      }
      if (liveBStatus === 'completed') {
        await recordDecision(cancelId, 'already_completed', `迟到运行 #${lateRunId} 已结束（conclusion=${liveRunB.conclusion || 'unknown'}），无需取消。`, { id: runAId });
        continue;
      }

      // If the workflow has a concurrency group and runB just appeared, wait briefly before reading runA so GitHub's
      // concurrency engine finishes preempting runA if it was going to: cancel-in-progress cancels a running runA, and
      // without `queue: max` the new run replaces a runA still pending in the group, whatever cancel-in-progress says.
      const wfRow = await this.db.get(
        'SELECT has_concurrency, cancel_in_progress FROM actions_schedule_guard_workflows WHERE repository_id=? AND lower(workflow_path)=lower(?)',
        repoId,
        String(dispatch.workflow_path),
      );
      if (
        this.cancelSettleMs > 0
        && wfRow
        && (Boolean(wfRow.has_concurrency) || wfRow.cancel_in_progress === 'true' || wfRow.cancel_in_progress === 'expression')
      ) {
        const ageMs = this.now() - liveBCreatedMs;
        if (ageMs >= 0 && ageMs < this.cancelSettleMs) {
          await new Promise(resolve => setTimeout(resolve, this.cancelSettleMs - ageMs));
        }
      }

      // 2. MANDATORY LIVE RE-CHECK OF runA immediately before calling cancel on runB.
      let liveRunA: any;
      try {
        liveRunA = await github.request('GET', github.path('/actions/runs/' + runAId), undefined, true);
      } catch (error) {
        if (error instanceof TaskError && error.code === 'github_rate_limited') throw error;
        await recordDecision(
          cancelId,
          'preserved_run_a_unconfirmed',
          `无法实时回查补触发运行 #${runAId} 的 GitHub 状态，按防双杀原则放行迟到运行 #${lateRunId}。`,
          { id: runAId },
        );
        continue;
      }
      if (
        !liveRunA
        || Number(liveRunA.id) !== runAId
        || (liveRunA.repository?.id != null && String(liveRunA.repository.id) !== repoId)
      ) {
        await recordDecision(
          cancelId,
          'preserved_run_a_unconfirmed',
          `补触发运行 #${runAId} 在 GitHub 不可查或仓库不匹配，按防双杀原则放行迟到运行 #${lateRunId}。`,
          { id: runAId },
        );
        continue;
      }

      const statusA = String(liveRunA.status || '').toLowerCase();
      const conclusionA = liveRunA.conclusion ? String(liveRunA.conclusion).toLowerCase() : null;
      // runA replaces runB when it will still run (a fallback held in its concurrency queue is `pending`) or already
      // succeeded.
      const runASafeToReplaceLate = ACTIVE_RUN_STATUSES.has(statusA)
        || (statusA === 'completed' && conclusionA === 'success');

      if (!runASafeToReplaceLate) {
        let decision: GuardCancelDecision;
        let detail: string;
        if (conclusionA === 'cancelled') {
          decision = 'preserved_run_a_cancelled';
          detail = `实时核验发现补触发运行 #${runAId} 已被取消（可能由仓库 cancel-in-progress: true 抢占导致），已放行迟到 schedule 运行 #${lateRunId} 作为兜底，防止双杀导致零执行。`;
        } else if (conclusionA && ['failure', 'timed_out', 'startup_failure', 'action_required', 'stale'].includes(conclusionA)) {
          decision = 'preserved_run_a_failed';
          detail = `实时核验发现补触发运行 #${runAId} 状态为 ${statusA}/${conclusionA}（未成功），已放行迟到 schedule 运行 #${lateRunId} 作为兜底。`;
        } else {
          decision = 'preserved_run_a_unconfirmed';
          detail = `实时核验发现补触发运行 #${runAId} 状态为 ${statusA || 'unknown'}${conclusionA ? `/${conclusionA}` : ''}，不符合安全取消条件，已放行迟到 schedule 运行 #${lateRunId}。`;
        }
        await recordDecision(cancelId, decision, detail, { id: runAId, status: statusA || null, conclusion: conclusionA }, {
          action: 'actions_schedule_guard.late_preserved',
          resource: `${dispatch.workflow_path} late=#${lateRunId} runA=#${runAId}(${statusA || 'unknown'}${conclusionA ? '/' + conclusionA : ''}) decision=${decision}`,
        });
        continue;
      }

      // 3. All safety invariants verified live: cancel runB with least-privilege actions: write token.
      try {
        await github.withPermissions({ actions: 'write' }, writeToken =>
          github.request('POST', github.path(`/actions/runs/${lateRunId}/cancel`), undefined, false, writeToken),
        );
        const statusText = statusA === 'completed' ? '已成功' : ACTIVE_RUN_STATUS_TEXT[statusA];
        await recordDecision(
          cancelId,
          'cancelled',
          `已实时确认补触发运行 #${runAId} 为 ${statusA}${conclusionA ? `/${conclusionA}` : ''}（${statusText}），安全取消同周期迟到 schedule 运行 #${lateRunId}。`,
          { id: runAId, status: statusA, conclusion: conclusionA },
          {
            action: 'actions_schedule_guard.late_cancelled',
            resource: `${dispatch.workflow_path} late=#${lateRunId} kept=#${runAId}(${statusA}${conclusionA ? '/' + conclusionA : ''})`,
          },
        );
      } catch (error) {
        if (error instanceof TaskError && error.code === 'github_rate_limited') throw error;
        if (error instanceof TaskError && error.code === 'github_http_409') {
          await recordDecision(
            cancelId,
            'already_completed',
            `取消迟到运行 #${lateRunId} 时 GitHub 返回 409（运行可能已结束或已取消）。`,
            { id: runAId, status: statusA, conclusion: conclusionA },
          );
          continue;
        }
        const code = error instanceof TaskError ? error.code : 'cancel_failed';
        await recordDecision(
          cancelId,
          'cancel_failed',
          `尝试取消迟到运行 #${lateRunId} 失败（${code}），迟到运行未被确认取消。`,
          { id: runAId, status: statusA, conclusion: conclusionA },
        );
      }
    }
    await pruneScheduleGuardHistory(this.store, repoId, this.now());
  }
}
