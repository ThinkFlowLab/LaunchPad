import { readPolicy } from '../projects/repo/configuration.js';
import { guardRoleConfiguration } from '../roles/definition.js';
import { assertRequestPullRequest, isRequestedTask } from '../tasks/pull-request.js';
import { checkpoint } from '../tasks/checkpoint.js';
import { resumeParentTasks } from '../tasks/children.js';
import { hasActiveEventSubscriptions, nextEventSubscriptionTimeout, onSubscriptionWake, resumeExpiredEventSubscriptions } from '../tasks/event-subscriptions.js';
import { onEventTriggerTaskCreated } from '../triggers/engine.js';
import type { PublicBoards } from '../public-board/service.js';
import { taskReadScopes } from '../tasks/management.js';
import { claimQueuedTask, PREEMPTED_CLAIM, preemptedCode, selectFairRepository, type FairRepoCandidate } from '../tasks/priority.js';
import { resumeCoordinatedTasks, coordinationApi } from '../tasks/coordination.js';
import { taskConfiguration, executionRuleFiles, taskPermissions } from '../tasks/configuration.js';
import { TaskCommands } from '../tasks/commands.js';
import { authorize, resolvePrincipalActor } from '../identity/authorization.js';
import { assessRetryReport } from '../roles/retries.js';
import { ObsoleteSweep } from '../tasks/obsolete.js';
import { recordRetryFailure, retryFailureRecorded, resolveExecutionRetries } from '../tasks/retries.js';
import { roleConfig, roleExecutionModel } from '../roles/run.js';
import { pinRepositorySkillEntries, type PinnedRepositorySkills } from '../roles/skill-defaults.js';
import { mergeApi } from '../roles/merge.js';
import { roleApi, roleProbeApi } from '../roles/api.js';
import { interruptRuns, traceEvent, beginRun, endRun } from '../tasks/trace.js';
import { readTask, updateTask, updateTasks } from '../tasks/repo/tasks.js';
import { readRepository, savedDevelopmentCandidate } from '../tasks/repo/reads.js';
import { oldRow, oldRows } from '../tasks/repo/shape.js';
import { engineInstance, orphanedOwners } from '../tasks/repo/claims.js';
import { observation } from '../tasks/evidence.js';
import { runRequest } from '../tasks/request.js';
import { runEventTeam } from '../tasks/event-run.js';
import { assertManagedExecution } from '../tasks/management.js';
import { TaskRecords } from '../tasks/service.js';
import { evaluateDelivery, shouldRunQa, skipQa } from '../tasks/acceptance.js';
import { type Store, type Row } from '../storage/database.js';
import { insertTaskLog, logContent, storedInput, taskInput } from '../storage/payloads.js';
import { diskFull, floorBytes, taskUsageBytes } from '../storage/disk.js';
import { type Manager } from '../projects/service.js';
import { randomId, fail, HttpError, type Json } from '../core/security.js';
import { SingleFlightRunner } from '../core/single-flight.js';
import { type Actor, pgScope } from '../app/auth.js';
import { GitHub } from '../github/client.js';
import { repositoryExecutionDenied } from '../installations/archive.js';
import { assigneesOf } from '../review/queue.js';
import { issueClaims } from '../review/claims.js';
import { dueProgress, dueProgressWhereSql, progressGithubPermissions, schedulePrProgressCardRefresh, settleProgress, settleStuckMultiRoundProgress } from '../review/progress.js';
import { developmentApproved, developmentStopped, ownedPullRequest, developmentLabelForTask, queueDevelopment, type DevelopmentOffer, type GoAhead } from '../review/development.js';
import { BotPrWakeScanner, carryUnconsumedTaskUpdates } from '../review/bot-pr-wake.js';
import { emitReviewOverlapEvents } from '../review/pr-overlap.js';
import { settleReviewCheckRunOnTaskEnd } from '../review/check-run.js';
import { actionsDevelopmentAllowed, actionsSourceIssue } from '../actions/safety.js';
import { currentOperation, FinalizeFailed, VolumeFull, Workspace } from './workspace.js';
import { runningRole } from './runtime.js';
import { workspaceContext } from './workspace-tools.js';
import { roleBackendWorkspace } from '../roles/workspace.js';
import { recoverWithManager } from '../roles/manager-recovery.js';
import { automaticState, failureCause, isAttemptFailure } from './failures.js';
import { clip, Redactor, sha, operationId, stop, TaskError } from './common.js';
import { RuleService, resolveRules, ruleErrors, skillIndex, skillFilePath, computerRequest, projectLabels } from '../rules/service.js';
import { defaultConcurrency, platformConcurrency } from '../app/settings.js';
import { continueFinishedReview, resumeDormantDevelopments, resumeDormantDevelopmentTask, resumeFinishedReviews } from '../review/continuation.js';
import { type GitCache } from './git-cache.js';
import { covers, projectCeiling, stopAboveCeiling, taskRequiredCeiling } from '../projects/ceiling.js';
import { permissionWaitCode, resumePermissionWaits } from '../tasks/grants.js';
import { eventAdapterId, eventWork } from '../tasks/event-adapters.js';
import { runStewardTask, stewardTaskSettlement } from '../steward/execution.js';
import { readStewardTask } from '../steward/task-marker.js';
import { Dispatcher } from '../dispatch/worker.js';
import { managerDecision } from '../dispatch/manager.js';
import { releaseWorktrees } from '../projects/worktrees.js';
import { maintenancePaused, safeShutdown, type WorkItem } from '../maintenance/safe-shutdown.js';
// The modules that own active domain event work register it when loaded.
import '../releases/observe.js';
import '../releases/notes.js';
import '../caretaking/index.js';
import { measured } from '../db/query-stats.js';
import { guardStates } from '../tasks/guard-state.js';

export { actionableFinding } from '../review/development.js';

const terminal = ['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded'];
// The policy a task resolves its rules with, read after the rule fetch: a project's pending .bot/ import (#935) runs in
// that fetch and writes the imported texts into the project's policy and the snapshots of its unfinished tasks.
const rulePolicy = async (store: Store, task: Row) => (await taskConfiguration(store, task, ['rule_overrides']))?.policy ?? (await readPolicy(store, String(task.repository_id)))!;
const automaticRetry = new Set(['retry_wait', 'waiting_configuration', 'waiting_environment', 'waiting_pr_head']);
const retryCycleMs = 8 * 60 * 60 * 1000;
// How often tick() checkpoints running task clocks (tasks.runtime_ms); a restart loses at most this much per running task.
const metricsCheckpointMs = 30_000;

/**
 * Checkpoints `tasks.runtime_ms` for currently active tasks one row at a time with `FOR UPDATE SKIP LOCKED`
 * so rows held by running workers (`FOR SHARE` in `appendRunEvent` or `FOR UPDATE` in state transitions)
 * are skipped immediately without blocking or causing multi-row lock interlocking.
 */
export async function checkpointActiveTaskRuntimes(store: Store): Promise<{ checked: number; updated: number; skipped: number }> {
  const activeRows = await store.pg.sql`SELECT id FROM tasks WHERE active_since IS NOT NULL ORDER BY id`;
  if (!activeRows.length) return { checked: 0, updated: 0, skipped: 0 };
  let updated = 0;
  let skipped = 0;
  for (const row of activeRows) {
    const taskId = String(row.id);
    const res = await store.pg.sql`UPDATE tasks SET runtime_ms = runtime_ms + greatest(0, (extract(epoch FROM now() - active_since) * 1000)::bigint), active_since = now()
      WHERE id = (SELECT id FROM tasks WHERE id = ${taskId} AND active_since IS NOT NULL FOR UPDATE SKIP LOCKED)
        AND active_since IS NOT NULL
      RETURNING id`;
    if (res.length) updated++;
    else skipped++;
  }
  return { checked: activeRows.length, updated, skipped };
}

const engineKindList = ['release.observe', 'release.notes', 'task.request', 'task.development'];
// A task in one of these holds a claim while it runs; one without a live claim was left by a process that is gone.
const activeStatuses = ['running', 'preparing', 'implementing', 'validating', 'publishing', 'result_ready'];
// A task stopped here waits for the installation projection, not for a person: the installation was suspended or
// uninstalled, the repository left it, or its scope was being re-verified (scope_pending, set by every scope-changing
// webhook and by the first sync after an upgrade). The GitHub client stops on the same check before each request.
const installationWait = 'github_installation_access_revoked';
// Each engine tick lets such tasks go once the projection allows their repository again, whether the sync finished
// before or after a restart; while access stays denied they keep waiting. A released task is queued like any other, so
// its next checkpoint still applies the project's policy (a project an administrator disabled ends it there).
export async function resumeInstallationWaits(store: Store, active: (id: string) => boolean) {
  const denied = new Map<string, boolean>();
  for (const task of await store.pg.sql`SELECT id,repository_id FROM tasks WHERE kind=ANY(${engineKindList}) AND status='waiting_permission' AND error_code=${installationWait}`) {
    const repo = String(task.repository_id);
    if (active(task.id)) continue;
    if (!denied.has(repo)) denied.set(repo, await repositoryExecutionDenied(store, repo));
    if (denied.get(repo)) continue;
    await store.pg.transaction(async () => {
      const now = new Date().toISOString();
      if (!await updateTask(store, task.id, { status: 'queued', error_code: null, next_run_at: 0, updated_at: now }, sql => sql`status='waiting_permission' AND error_code=${installationWait}`)) return;
      await insertTaskLog(store, task, JSON.stringify({
        type: 'queued',
        repository_id: repo,
        code: installationWait,
        detail: '安装同步已确认仓库可以执行，任务自动恢复排队。',
      }), now);
      await traceEvent(store, task.id, 'installation_resumed', { code: installationWait, reason: 'Installation projection allows the repository again' }, null, 'framework');
    });
  }
}
/**
 * How many tasks each project may run at once (its own setting, else the platform default), in one PostgreSQL read; with
 * `refresh`, 0 for a project whose computer is being refreshed, which admits nothing until it is done.
 */
async function projectLimits(store: Store, repositoryIds: string[], refresh = true): Promise<Map<string, number>> {
  if (!repositoryIds.length) return new Map();
  const rows = await store.pg.sql`SELECT r.id, p.task_concurrency,
      ${refresh ? store.pg.sql`EXISTS(SELECT 1 FROM environment_operations o WHERE o.repository_id=r.id AND o.action='refresh' AND o.state='pending')` : store.pg.sql`false`} AS refreshing
    FROM unnest(${repositoryIds}::text[]) AS r(id) LEFT JOIN policies p ON p.repository_id=r.id`;
  return new Map(rows.map(row => [String(row.id), row.refreshing ? 0 : row.task_concurrency == null ? defaultConcurrency(store) : Number(row.task_concurrency)]));
}
const computerSummary = (c: any) => c ? {
  cpus: c.cpus,
  memory_mb: c.memory_mb,
  network: c.network_policy,
  toolchain: c.build?.toolchain || null,
  extra_packages: c.packages || [],
  environment_variables: Object.keys(c.env || {}),
  setup: c.setup ? { state: c.setup.state, exit_code: c.setup.exit_code } : null,
  project_tools: c.applied_tools_revision ? { mount: '/opt/project-tools', bin_in_path_suffix: '/opt/project-tools/bin', read_only: true, revision: c.applied_tools_revision, pending_revision: c.tools_pending ? c.tools_revision : null } : null,
} : null;

// A repository's tasks share its one project computer: up to its concurrency (project value, else the global default) run
// at once, each in its own workspace and under its own claim; the rest stay queued.
export class TaskEngine {
  // Running work by task id, and the task ids running on each repository's computer.
  readonly active = new Map<string, Promise<void>>();
  private readonly running = new Map<string, Set<string>>();
  // Repositories whose last running task is clearing the computer; nothing starts there until it is done.
  private readonly clearing = new Set<string>();
  // Running tasks that have reached their release: they need the computer no longer, so they never keep another task's
  // release from being the last one. They leave this set when they leave `running`.
  private readonly finishing = new Set<string>();
  // The parallel runner calls last granted by the manager, per repository.
  private readonly granted = new Map<string, number>();
  // Fair-share round-robin cursor across repositories (#493): incremented each time a repository claims a task.
  private readonly repoServedSeq = new Map<string, number>();
  private fairServeCounter = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private scheduledTick: ReturnType<typeof setImmediate> | undefined;
  private closing = false;
  private unpause: (() => void)[] = [];
  private readonly merging = new Map<string, Promise<unknown>>();
  // When tick() last moved running clocks into tasks.runtime_ms, and last looked for claims of engine instances that are gone.
  private metricsCheckpointAt = 0;
  private orphanCheckAt = 0;
  // The start's recovery, which claiming waits for; one tick at a time, and a tick asked for while one runs runs after it.
  private started: Promise<void> | undefined;
  private readonly tickRunner: SingleFlightRunner;
  readonly rules: RuleService;
  // #713: moves tasks nobody needs to act on out of 待处理; main.ts runs it in the background, run() for its own work.
  readonly obsolete: ObsoleteSweep;
  readonly botPrWake: BotPrWakeScanner;
  // Decides the Manager events in the background; a decided event's new tasks start on the next tick.
  readonly dispatcher: Dispatcher;
  boards?: PublicBoards;
  constructor(readonly store: Store, readonly manager: Manager, readonly githubUrl?: string, readonly gitCache?: GitCache, readonly evaluate = evaluateDelivery) {
    this.rules = new RuleService(store, manager, githubUrl);
    this.obsolete = new ObsoleteSweep(store);
    this.botPrWake = new BotPrWakeScanner(store, githubUrl);
    this.dispatcher = new Dispatcher(store, (s, context) => managerDecision(s, context, githubUrl, manager), () => this.scheduleTick());
    this.tickRunner = new SingleFlightRunner(() => this.store.pg.outside(() => this.tickOnce()), {
      isStopped: () => this.closing,
      onError: error => console.error(`[engine] tick: ${(error as Error)?.message}`),
    });
    // Safe shutdown (#1463): while paused nothing new starts here; the work still running is what the pause waits for.
    this.unpause = [safeShutdown.provide('engine', () => this.pausingWork()), safeShutdown.onResume(() => this.scheduleTick())];
  }
  private scheduleTick() {
    if (this.closing || this.store.isClosed || safeShutdown.pausing || this.scheduledTick) return;
    this.store.pg.outside(() => {
      this.scheduledTick = setImmediate(() => {
        this.scheduledTick = undefined;
        void this.tick();
      });
      this.scheduledTick.unref?.();
    });
  }
  // The running tasks of one repository, for callers that must wait until they have stopped.
  working(repositoryId: string): Promise<void>[] {
    return [...this.running.get(repositoryId) || []].map(id => this.active.get(id)).filter((work): work is Promise<void> => !!work);
  }
  /** Starts in the background: claiming waits for the recovery of what a stopped process left (see `started`). */
  start() {
    this.started = this.recover().catch(error => console.error(`[engine] start: ${(error as Error)?.message}`));
    onSubscriptionWake(() => this.scheduleTick());
    onEventTriggerTaskCreated(() => this.scheduleTick());
    this.timer = setInterval(() => void this.tick(), 1000);
    void this.tick();
    this.dispatcher.start();
  }
  private async recover() {
    await this.rules.imported;
    await engineInstance(this.store).start(this.store.pg);
    await this.recoverClaims(true);
    await resumeFinishedReviews(this.store);
    await resumeDormantDevelopments(this.store);
    const settledStuck = await settleStuckMultiRoundProgress(this.store);
    if (settledStuck) console.log(`[engine] settled ${settledStuck} stuck multi-round issue progress row(s)`);
    const paused = Number((await this.store.pg.sql`SELECT count(*)::int AS n FROM tasks WHERE kind=ANY(${engineKindList}) AND status='queued' AND error_code=${maintenancePaused}`)[0]?.n ?? 0);
    if (paused) console.log(`[engine] ${paused} task(s) paused for maintenance continue now (#1463)`);
  }
  /**
   * Work whose engine instance is gone goes back to the queue (design/postgresql W2 §5.2): at the start every running
   * task without a live claim (a process that stopped, this one before its restart), later the claims of instances
   * that ended while this one runs. Claims of instances that are alive are left alone.
   */
  private async recoverClaims(startup: boolean) {
    const sql = this.store.pg.sql;
    const orphaned = await orphanedOwners(this.store, (await sql`SELECT DISTINCT owner FROM task_claims`).map(row => String(row.owner)));
    if (!startup && !orphaned.length) return;
    // Claims lock the task before changing ownership. A conflicting recovery retries with a fresh snapshot.
    await this.store.pg.serializable(async sql => {
      const ids = (startup
        ? await sql`SELECT id FROM tasks WHERE kind=ANY(${engineKindList}) AND status=ANY(${activeStatuses})
            AND NOT EXISTS (SELECT 1 FROM task_claims c WHERE c.task_id=tasks.id AND c.owner<>ALL(${orphaned})) ORDER BY id FOR UPDATE`
        : await sql`SELECT t.id FROM tasks t JOIN task_claims c ON c.task_id=t.id WHERE c.owner=ANY(${orphaned}) ORDER BY t.id FOR UPDATE OF t,c`).map(row => String(row.id));
      // A process may have stopped between checkpoints; never charge its downtime as task runtime. At the start that is
      // every open clock without a live claim, of any kind (one this engine does not run, too); later the released ones.
      if (startup) await updateTasks(this.store, sql => sql`active_since IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM task_claims c WHERE c.task_id=tasks.id AND c.owner<>ALL(${orphaned})) `, { active_since: null, runtime_complete: 0 });
      else if (ids.length) await updateTasks(this.store, sql => sql`id=ANY(${ids}) AND active_since IS NOT NULL`, { active_since: null, runtime_complete: 0 });
      if (ids.length) await updateTasks(this.store, sql => sql`id=ANY(${ids}) AND status=ANY(${activeStatuses})`, { status: 'queued', claim_token: null });
      await sql`DELETE FROM task_claims WHERE owner=ANY(${orphaned})`;
      await interruptRuns(this.store, startup ? undefined : ids);
    });
  }
  /** Runs one tick after the one running now, if any; resolves when it has run. */
  tick(): Promise<void> {
    return this.store.pg.outside(() => this.tickRunner.run());
  }
  private async tickOnce() {
    // Safe shutdown (#1463): no task, merge continuation or progress sweep starts while the control plane is paused.
    if (this.closing || this.store.isClosed || safeShutdown.pausing) return;
    // After start(), nothing is claimed before the recovery of what a stopped process left; an engine that was never
    // started (an embedding that drives tick() itself) has nothing to recover.
    await this.started;
    if (this.closing) return;
    const tickNowMs = Date.now(), tickNowDate = new Date(tickNowMs);
    // One round trip checks every idle task queue and wake condition; only matching branches query further.
    const [probe] = await this.store.pg.sql<{
      parent_waits: boolean; coord_waits: boolean; event_waits: boolean; install_waits: boolean;
      perm_waits: boolean; merges: boolean; replans: boolean; progress: boolean; due_tasks: boolean;
    }[]>`SELECT
      EXISTS(SELECT 1 FROM tasks t JOIN task_child_waits w ON w.parent_id=t.id
        WHERE t.status='waiting_coordination' AND t.error_code='task_children_pending'
          AND EXISTS(SELECT 1 FROM task_child_events e WHERE e.parent_id=t.id AND e.id>w.after_event_id)) AS parent_waits,
      EXISTS(SELECT 1 FROM tasks WHERE status='waiting_coordination' AND coalesce(error_code,'')<>'task_children_pending') AS coord_waits,
      (EXISTS(SELECT 1 FROM event_subscriptions WHERE state='active' AND timeout_at<=${tickNowMs})
        OR EXISTS(SELECT 1 FROM tasks t WHERE t.status='waiting_event'
          AND NOT EXISTS(SELECT 1 FROM event_subscriptions s WHERE s.task_id=t.id AND s.state='active'))) AS event_waits,
      EXISTS(SELECT 1 FROM tasks WHERE kind=ANY(${engineKindList}) AND status='waiting_permission' AND error_code=${installationWait}) AS install_waits,
      EXISTS(SELECT 1 FROM task_permission_waits w JOIN tasks t ON t.id=w.task_id
        WHERE w.resumed_at IS NULL AND t.status='waiting_permission' AND t.error_code=${permissionWaitCode}) AS perm_waits,
      EXISTS(SELECT 1 FROM task_merge_requests m JOIN tasks t ON t.id=m.task_id
        WHERE m.state IN ('waiting','queued','cancelling') AND m.next_run_at<=now()
          AND (m.state='cancelling' OR t.status IN ('pr_opened','completed'))) AS merges,
      EXISTS(SELECT 1 FROM tasks WHERE kind=ANY(${engineKindList}) AND status='needs_replan'
        AND error_code NOT IN ('development_not_approved','actions_development_not_approved')) AS replans,
      EXISTS(SELECT 1 FROM issue_development_progress p JOIN tasks t ON t.id=p.task_id
        WHERE ${dueProgressWhereSql(this.store.pg.sql, tickNowMs)}) AS progress,
      EXISTS(SELECT 1 FROM tasks WHERE kind=ANY(${engineKindList})
        AND status IN ('queued','retry_wait','waiting_configuration','waiting_environment','waiting_pr_head')
        AND next_run_at<=${tickNowDate}) AS due_tasks`;
    let wokeAny = false;
    if (probe?.parent_waits) { await resumeParentTasks(this.store, id => this.active.has(id)); wokeAny = true; }
    if (probe?.coord_waits) { await resumeCoordinatedTasks(this.store, id => this.active.has(id)); wokeAny = true; }
    if (probe?.event_waits) { await resumeExpiredEventSubscriptions(this.store, id => this.active.has(id)); wokeAny = true; }
    if (probe?.install_waits) { await resumeInstallationWaits(this.store, id => this.active.has(id)); wokeAny = true; }
    // Deliveries waiting for a write (#1540) go on once it is held again: no retry needed.
    if (probe?.perm_waits) { await resumePermissionWaits(this.store, id => this.active.has(id)); wokeAny = true; }
    if (probe?.merges) {
      for (const request of oldRows(await this.store.pg.sql`SELECT m.* FROM task_merge_requests m JOIN tasks t ON t.id=m.task_id WHERE m.state IN ('waiting','queued','cancelling')
        AND m.next_run_at<=now() AND (m.state='cancelling' OR t.status IN ('pr_opened','completed'))`)) {
        const taskId = String(request.task_id);
        if (this.active.has(taskId) || this.merging.has(taskId)) continue;
        await this.store.pg.sql`UPDATE task_merge_requests SET next_run_at=${new Date(Date.now() + 15000)} WHERE task_id=${taskId}`;
        const work = this.continueMerge(request).finally(() => this.merging.delete(taskId));
        this.merging.set(taskId, work);
      }
    }
    // Recoverable parked tasks return facts to the Manager for replanning.
    if (probe?.replans) {
      wokeAny = true;
      for (const parked of oldRows(await this.store.pg.sql`SELECT * FROM tasks WHERE kind=ANY(${engineKindList}) AND status='needs_replan'
        AND error_code NOT IN ('development_not_approved','actions_development_not_approved')`) as Row[]) {
        if (this.active.has(parked.id)) continue;
        const input = taskInput(this.store, parked.input);
        await this.store.pg.transaction(async () => {
          if (!await updateTask(this.store, parked.id, { status: 'queued', phase: 'prepare', next_run_at: 0,
            input: await storedInput(this.store, { ...input, manager_feedback: { code: parked.error_code, detail: 'Legacy parked task: review original records before deciding how to continue. Existing candidates and effects are retained.' } }, parked.repository_id) },
            sql => sql`status='needs_replan'`)) return;
          await traceEvent(this.store, parked.id, 'manager_recovery_queued', { previous_status: 'needs_replan', code: parked.error_code }, null, 'framework');
        });
      }
    }
    if (probe?.progress) this.sweepProgress();
    // Readers add the running interval since active_since themselves (withTaskMetrics, the statistics), so this checkpoint
    // only bounds what a restart loses: the start drops running intervals. It runs every 30 s, and updates each active
    // task independently with FOR UPDATE SKIP LOCKED so it never interlocks with running task workers.
    const checkpointAt = Date.now();
    if (checkpointAt - this.metricsCheckpointAt >= metricsCheckpointMs) {
      this.metricsCheckpointAt = checkpointAt;
      await checkpointActiveTaskRuntimes(this.store);
    }
    // Another control plane process that ended leaves its claims behind; its tasks go back to the queue here.
    if (checkpointAt - this.orphanCheckAt >= 60_000) {
      this.orphanCheckAt = checkpointAt;
      await this.recoverClaims(false);
    }
    if (!probe?.due_tasks && !wokeAny) return;
    // Read due task queues per repository alongside live platform-wide running claim counts so multi-repo claiming
    // enforces `tasks.platform_concurrency` and refreshes each repository's live head priority/queue_seq after every
    // claim within the same tick (#493).
    const nowDate = new Date(Date.now());
    const [dueRows, runningClaimRows] = await Promise.all([
      this.store.pg.sql`SELECT id, repository_id, priority, queue_seq
        FROM tasks
        WHERE kind=ANY(${engineKindList})
          AND status IN ('queued','retry_wait','waiting_configuration','waiting_environment','waiting_pr_head') AND next_run_at<=${nowDate}
        ORDER BY priority, queue_seq, id`,
      this.store.pg.sql`SELECT c.repository_id, count(*)::int AS n
        FROM task_claims c JOIN tasks t ON t.id=c.task_id
        WHERE t.status='running'
        GROUP BY c.repository_id`,
    ]);
    if (!dueRows.length) return;
    const dueRepoIds = [...new Set(dueRows.map(row => String(row.repository_id)))];
    const limits = await projectLimits(this.store, dueRepoIds);
    const platformLimit = platformConcurrency(this.store);
    const repoRunning = new Map<string, number>();
    let totalRunning = 0;
    for (const row of runningClaimRows) {
      const count = Number(row.n);
      repoRunning.set(String(row.repository_id), count);
      totalRunning += count;
    }
    const pendingRepos = new Map<string, Array<{ id: string; priority: string; queueSeq: number }>>();
    for (const row of dueRows) {
      const repo = String(row.repository_id);
      if (this.clearing.has(repo)) continue;
      const limit = limits.get(repo) ?? 0;
      if (limit <= 0) continue;
      let queue = pendingRepos.get(repo);
      if (!queue) {
        queue = [];
        pendingRepos.set(repo, queue);
      }
      queue.push({
        id: String(row.id),
        priority: String(row.priority ?? 'P2'),
        queueSeq: Number(row.queue_seq ?? 0),
      });
    }
    while (pendingRepos.size > 0) {
      const candidates: FairRepoCandidate[] = [];
      for (const [repo, queue] of pendingRepos) {
        const head = queue[0];
        if (!head) continue;
        const liveRunning = Math.max(repoRunning.get(repo) ?? 0, this.running.get(repo)?.size ?? 0);
        // When the platform guardrail is full, only a project with running work may still attempt a zero-net-growth
        // same-project priority preemption (#476, total or non-review bucket cap); over-limit deployments drain first.
        if (platformLimit !== null) {
          if (totalRunning > platformLimit) continue;
          if (totalRunning >= platformLimit && liveRunning <= 0) continue;
        }
        candidates.push({
          repositoryId: repo,
          running: liveRunning,
          minPriority: head.priority,
          lastServedSeq: this.repoServedSeq.get(repo) ?? 0,
          minQueueSeq: head.queueSeq,
        });
      }
      const next = selectFairRepository(candidates);
      if (!next) break;
      const repo = next.repositoryId;
      const queue = pendingRepos.get(repo)!;
      const limit = limits.get(repo)!;
      const running = this.running.get(repo) || new Set<string>();
      const liveRunning = Math.max(repoRunning.get(repo) ?? 0, running.size);
      const task = await claimQueuedTask(this.store, repo, engineKindList, limit, Date.now(), [...this.active.keys()], true, platformLimit);
      if (!task) {
        pendingRepos.delete(repo);
        continue;
      }
      const token = String(task.claim_token);
      running.add(task.id);
      this.running.set(repo, running);
      this.repoServedSeq.set(repo, ++this.fairServeCounter);
      if (!(task as any)[PREEMPTED_CLAIM]) {
        repoRunning.set(repo, liveRunning + 1);
        totalRunning++;
      }
      const claimedIdx = queue.findIndex(item => item.id === String(task.id));
      if (claimedIdx >= 0) queue.splice(claimedIdx, 1);
      else queue.shift();
      if (!queue.length) pendingRepos.delete(repo);
      const work = this.store.withoutAuthorizationGuard(() => this.run(task.id, token).finally(async () => {
        try {
          await this.store.pg.sql`DELETE FROM task_claims WHERE task_id=${String(task.id)} AND token=${token}`;
        } catch (error) { console.error(`[engine] task ${task.id} claim release: ${(error as Error)?.message}`); }
        this.active.delete(task.id);
        this.finishing.delete(task.id);
        running.delete(task.id);
        if (!running.size && this.running.get(repo) === running) this.running.delete(repo);
        // #770 & #409: updates that joined a review or a dormant bot PR development while its finishing run still held
        // `task_claims` start its next round once the claim is released.
        if (isRequestedTask(task)) {
          try {
            const wokeReview = await continueFinishedReview(this.store, task.id);
            const wokeDev = !wokeReview && await resumeDormantDevelopmentTask(this.store, task.id);
            if (wokeReview || wokeDev) this.scheduleTick();
          } catch (error) { console.error(`[engine] task ${task.id} next round: ${(error as Error)?.message}`); }
        }
      }));
      this.active.set(task.id, work);
    }
  }
  private async continueMerge(request: Row) {
    try {
      const user = JSON.parse(String(request.actor)) as Actor;
      if (user.context) {
        const project = String((await this.store.pg.sql`SELECT repository_id FROM tasks WHERE id=${String(request.task_id)}`)[0]?.repository_id);
        const tenant = user.context.tenant_id ?? this.store.directory.project(project)?.tenant_id ?? '';
        const context = resolvePrincipalActor(this.store, user.context.principal_id, tenant, project);
        authorize(context, 'tasks.write', { project_id: project });
        user.context = context;
      }
      await mergeApi(this.store, user, request.state === 'cancelling' ? 'DELETE' : 'POST', new URL('http://local/api/tasks/' + request.task_id + '/merge'), request.state === 'cancelling' ? {} : { expected_sha: request.expected_sha, merge_method: request.method }, this.githubUrl);
    } catch (error) {
      const code = (error as any).code ?? 'merge_runtime_failure';
      const waiting = ['merge_checks_not_green', 'merge_checks_unavailable', 'merge_base_advanced', 'merge_base_unavailable', 'github_response_unknown', 'github_rate_limited', 'github_http_429', 'github_http_500', 'github_http_502', 'github_http_503', 'github_http_504'].includes(code);
      // A queued poll can finish after another caller already integrated/cancelled this intent.
      // Its old failure must not overwrite the new state or strand the replacement candidate.
      await this.store.pg.transaction(async sql => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'task:' + request.task_id},0))`;
        const [live] = await sql`SELECT state, expected_sha, error FROM task_merge_requests WHERE task_id=${String(request.task_id)} FOR UPDATE`;
        if (!live || live.state !== request.state || live.expected_sha !== request.expected_sha) return;
        const previous = live.error;
        await sql`UPDATE task_merge_requests SET error=${code},state=${waiting ? String(request.state) : 'blocked'},updated_at=now() WHERE task_id=${String(request.task_id)}`;
        if (previous !== code) await traceEvent(this.store, String(request.task_id), 'merge_wait', { code, automatic: waiting, action: waiting ? 'retry scheduled' : 'operator attention required' }, null, 'framework');
      });
    }
  }
  // The manager lets as many runner calls share a computer as tasks may run on it, and never fewer than run there now,
  // so lowering the setting lets running tasks finish instead of starving them.
  private async share(repositoryId: string) {
    const tasks = Math.max((await projectLimits(this.store, [repositoryId], false)).get(repositoryId)!, this.running.get(repositoryId)?.size || 1);
    if (this.granted.get(repositoryId) === tasks) return;
    await this.manager.call('PUT', `/v1/projects/${repositoryId}/parallel`, { tasks }).then(() => this.granted.set(repositoryId, tasks), () => {});
  }
  // A task that is not the last one on its computer ends only its own processes; the last one clears the computer and
  // holds back new work on it until that is done. Tasks finishing together each count the others as finishing, so the
  // last of them to get here still clears the computer.
  private async release(workspace: Workspace | undefined, task: Row) {
    if (!workspace) return;
    const repo = String(task.repository_id), running = this.running.get(repo);
    const idle = ![...running || []].some(other => other !== task.id && !this.finishing.has(other));
    if (running?.has(task.id)) this.finishing.add(task.id);
    if (idle) this.clearing.add(repo);
    try { await workspace.release(idle); } finally { if (idle) this.clearing.delete(repo); }
  }
  // The engine's work a safe shutdown still waits for: running tasks (with what they are doing), merges and the sweep.
  // What a safe shutdown shows for each running task: its row (this run's own copy, which update() keeps current) and the
  // role of its newest role run running in this process (runningRole), since the provider answers synchronously.
  private readonly runningTasks = new Map<string, Row>();
  private pausingWork(): WorkItem[] {
    const ids = [...this.active.keys()];
    const tasks = ids.map(id => {
      const task = this.runningTasks.get(id), command = currentOperation(id)?.request, role = runningRole(id);
      return { kind: 'task', id, label: `${task?.kind ?? 'task'}${task?.object_number != null ? ' #' + task.object_number : ''}`,
        detail: [task?.phase, role, command?.type === 'workspace_command' || command?.type === 'command' ? 'running ' + String(command.command ?? '').slice(0, 80) : null].filter(Boolean).join(', ') };
    });
    return [...tasks, ...[...this.merging.keys()].map(id => ({ kind: 'merge', id })), ...(this.progressSweep ? [{ kind: 'issue_progress', id: 'sweep' }] : [])];
  }
  async close() {
    this.closing = true;
    this.tickRunner.stop();
    for (const off of this.unpause.splice(0)) off();
    onSubscriptionWake(null);
    if (this.scheduledTick) { clearImmediate(this.scheduledTick); this.scheduledTick = undefined; }
    if (this.timer) clearInterval(this.timer);
    await this.started;
    await this.tickRunner.drain();
    await this.botPrWake.close();
    await this.dispatcher.close();
    await Promise.allSettled([...this.active.values(), ...this.merging.values()]);
    await this.progressSweep;
  }
  // Issues whose development is not shown as it is (#1047): a write to retry, or a development that ended or paused outside a
  // run (a person cancelled it, the Issue was closed). A running development settles its Issue itself. One sweep at a time,
  // with one GitHub client per project.
  private progressSweep: Promise<void> | undefined;
  private sweepProgress() {
    if (this.progressSweep || this.closing) return;
    this.progressSweep = (async () => {
      const due = (await dueProgress(this.store)).filter(row => !this.active.has(row.task_id));
      for (const repositoryId of new Set(due.map(row => row.repository_id))) {
        let connected: Promise<GitHub> | undefined;
        const client = () => connected ??= (async () => {
          const repo = await readRepository(this.store, repositoryId);
          if (!repo) throw new Error('repository_missing');
          const github = new GitHub(this.store, repo!, new Redactor(), async () => {}, this.githubUrl);
          github.purpose = 'task';
          await github.connect(false, undefined, progressGithubPermissions);
          return github;
        })();
        for (const row of due.filter(row => row.repository_id === repositoryId)) {
          if (this.closing) return;
          await settleProgress(this.store, row.task_id, client);
        }
      }
    })().catch(error => console.error(`[engine] issue progress sweep: ${(error as Error)?.message}`)).finally(() => { this.progressSweep = undefined; });
  }
  async run(id: string, token: string) {
    // The task's guard state stays in memory while it runs here (src/tasks/guard-state.ts).
    const release = guardStates(this.store).hold(id);
    try { return await this.runHeld(id, token); } finally { release(); this.runningTasks.delete(id); }
  }
  private async runHeld(id: string, token: string) {
    const task = (await readTask(this.store, id))! as Row;
    this.runningTasks.set(id, task);
    const records = new TaskRecords(this.store);
    const redactor = new Redactor();
    const adapterId = eventAdapterId(task), event = adapterId ? eventWork(adapterId) : undefined, requestMode = isRequestedTask(task) && !event;
    // A task request that carries the steward marker is no agent run: it goes to the steward's own entry (runStewardTask).
    const stewardTask = readStewardTask(this.store, task).state !== 'absent';
    // Log lines are written in the order they were logged, one after the other, while the run goes on; the run waits
    // for the last of them before it ends. A line that cannot be written is reported, never the run's failure.
    let logged: Promise<void> = Promise.resolve();
    const log = (value: any) => {
      const clean = redactor.clean(value), attempt = task.attempt;
      logged = logged.then(() => writeLog(value, clean, attempt)).catch(error => console.error(`[engine] task ${id} log: ${(error as Error)?.message}`));
    };
    const writeLog = async (value: any, clean: any, attempt: unknown) => {
      if (value.type === 'tool') clean.attempt = attempt;
      // A waiting retry can re-enter a phase. Keep one start per attempt (or policy operation).
      if (value.type === 'phase') {
        clean.phase_key = operationId(`${attempt}:${value.phase}:${value.operation_id || ''}`);
        if ((await this.store.pg.sql`SELECT id FROM task_logs WHERE task_id=${id} AND task_history_json(content)->>'phase_key'=${clean.phase_key} LIMIT 1`).length) return;
      }
      let content = JSON.stringify(clean);
      // Never slice serialized JSON: that used to hide the entire reason in the console.
      if (content.length > 70000) {
        content = JSON.stringify({
          type: clean.type,
          state: clean.state,
          code: clean.code,
          step: clean.step,
          detail_sha: clean.detail_sha,
          phase: clean.phase,
          phase_key: clean.phase_key,
          sha: clean.sha,
          files: clean.files,
          bytes: clean.bytes,
          skipped: clean.skipped,
          directory_fallback: clean.directory_fallback,
          source: clean.source,
          cache: clean.cache,
          detail: clip(clean.detail, 6000),
          output: clip(content, 6000),
          truncated: true,
        });
      }
      if (value.type === 'snapshot') {
        const [last] = await this.store.pg.sql`SELECT content,content_ref FROM task_logs WHERE task_id=${id} AND task_history_json(content)->>'type'='snapshot' ORDER BY seq DESC LIMIT 1`;
        try { if (last && await logContent(this.store, oldRow(last)) === content) return; } catch {}
      }
      await insertTaskLog(this.store, task, content);
    };
    const guard = () => measured('task_guard', check);
    // What the checks below read stays kept while its basis is unchanged: for the installation check, the identity
    // directory's revision (it reloads on every write of projects, installations and their listings, in any process) and a
    // 30-second window for the account's own fields; else the project facts the guard read (a new object after every
    // change of the project's configuration) and a 30-second window, as the guard state keeps a task's own facts
    // (src/tasks/guard-state.ts). The project computer as the manager last described it is kept for up to 30 seconds,
    // unless it no longer matches the task.
    const kept = new Map<string, { basis: unknown; stamp: string; value: unknown }>();
    const keep = <T>(key: string, basis: unknown, stamp: string, read: () => T): T => {
      const found = kept.get(key);
      if (found && found.basis === basis && found.stamp === stamp) return found.value as T;
      const value = read();
      kept.set(key, { basis, stamp, value });
      // A read of PostgreSQL is kept as its promise; one that failed is read again.
      if (value instanceof Promise) value.catch(() => { if (kept.get(key)?.value === value) kept.delete(key); });
      return value;
    };
    const window = () => String(Math.floor(Date.now() / 30_000));
    let parsed: { text: unknown; input: any } | undefined;
    const inputOf = (text: unknown) => { if (parsed?.text !== text) parsed = { text, input: taskInput(this.store, text as string) }; return parsed!.input; };
    let computer: { at: number; environment: any } | undefined;
    const environmentOf = async () => {
      const usable = computer && Date.now() - computer.at <= 30_000 && computer.environment?.generation === task.generation && ['ready', 'busy'].includes(computer.environment?.state);
      if (!usable) computer = { at: Date.now(), environment: await this.manager.call('GET', '/v1/projects/' + task.repository_id) };
      return computer!.environment;
    };
    const check = async () => {
      try { await assertManagedExecution(this.store, task, await guardRoleConfiguration(this.store, task)); } catch (error) {
        if (error instanceof HttpError) stop(error.code, error.code === 'channel_employee_revalidation_required' ? 'retry_wait' : 'waiting_permission');
        throw error;
      }
      // Only this task's own claim counts; other tasks on the same computer hold their own.
      const { row: current, claim } = await guardStates(this.store).task(id);
      // #476: the scheduler gave this task's slot to strictly higher priority work. It waits in the queue at its own
      // ticket, keeping its attempt, workspace and configuration, and continues when a slot frees; this is not a cancel.
      if (current?.status === 'queued' && current.error_code === preemptedCode && claim !== token) {
        stop(preemptedCode, 'queued', '有更高优先级的任务需要使用这个仓库的并发名额，任务已回到原排队位置；保留本轮进度，不消耗尝试次数，并发名额空出后自动继续。');
      }
      if (current?.claim_token !== token || claim !== token || ['cancelled', 'superseded'].includes(String(current.status))) {
        stop('task_claim_revoked', 'cancelled', `任务 ${id} 的执行权已撤销或状态已变为 ${current?.status || '不存在'}。`);
      }
      if (requestMode) {
        const { execution, role } = await keep('authorization', null, window(), async () => {
          const [found] = await this.store.pg.sql`SELECT a.*, (SELECT source_kind FROM task_origins WHERE task_id=a.task_id) AS origin_kind
            FROM task_authorizations a WHERE a.task_id=${id}`;
          const execution = found ? oldRow(found) as Row : undefined;
          return { execution, role: !!execution && execution.origin_kind === 'role' };
        });
        if (execution && !role) {
          try { authorize(resolvePrincipalActor(this.store, execution.principal_id, execution.tenant_id, task.repository_id), execution.capability); }
          catch { stop('task_actor_permission_revoked', 'waiting_permission', '发起人的当前任务管理权限已失效。'); }
        }
      }
      const { policy } = await guardStates(this.store).project(id, task.repository_id);
      if (await keep('denied', null, `${this.store.directory.revision}:${window()}`, () => repositoryExecutionDenied(this.store, task.repository_id))) {
        stop(installationWait, 'waiting_permission', '安装已失效或正在核实范围，任务等待安装同步。');
      }
      const actionsIssue = await keep('actions', null, window(), () => actionsSourceIssue(this.store, task as { repository_id: string; kind: string; object_number: number; input?: string }));
      const isDevTask = task.kind === 'task.development' || (task.kind === 'task.request' && (() => { try { return inputOf(task.input)?.intent === 'development'; } catch { return false; } })());
      if (actionsIssue !== null && (!policy?.actions_failures_enabled || (isDevTask && !await keep('actions_development', policy, window(), () => actionsDevelopmentAllowed(this.store, task.repository_id, actionsIssue))))) {
        stop('actions_development_disabled', 'cancelled');
      }
      if (!policy?.actions_failures_enabled && requestMode && inputOf(current!.input).actions_failure) {
        stop('actions_failures_disabled', 'cancelled');
      }
      if (!policy?.enabled) stop('repository_policy_disabled', 'cancelled', `仓库 ${task.repository_id} 已停用。`);
      // A capability ceiling lowered below what this task needs (#850) stops it before its next tool call, with its work kept;
      // raising the ceiling again lets it be retried. It is never cancelled for this.
      await stopAboveCeiling(this.store, task.repository_id, taskRequiredCeiling(task), 'capability_ceiling_lowered', policy);
      if (task.kind === 'task.development') await assertRequestPullRequest(this.store, task);
      // An event that moved on (a release no longer waiting) ends its task at once.
      if (event) await event.validate(this.store, current!, inputOf(current!.input));
      if (task.generation) {
        const environment = await environmentOf();
        const preparingContinuousRound = task.kind === 'task.request' && task.phase === 'prepare' && Number((() => { try { return inputOf(task.input).round || 1; } catch { return 1; } })()) > 1;
        if (!environment || (!preparingContinuousRound && environment.generation !== task.generation)) {
          stop('environment_generation_changed', 'waiting_environment', `项目电脑 generation 已变化：任务为 ${task.generation}，当前为 ${environment?.generation ?? '不存在'}。`);
        }
        if (!['ready', 'busy'].includes(environment.state)) {
          stop('environment_not_ready', 'waiting_environment', `项目电脑尚未就绪，当前状态=${environment.state}。`);
        }
      }
    };
    const update = (values: Record<string, unknown>) => records.atomic(async () => {
      // A revoked claim may record only its own cancellation; the SQL claim_token fence still protects a new owner.
      if (!(values.status === 'cancelled' && values.error_code === 'task_claim_revoked')) await records.assertClaim(id, token);
      // A steward task delivers no candidate: what it did is in the steward's ledger, so its success needs no acceptance.
      if (!stewardTask && ['succeeded', 'pr_opened', 'completed'].includes(String(values.status))) {
        const record = await records.get(id);
        const accepted = record.pending || record.acceptance;
        if (!record.candidate || accepted?.candidate_id !== record.candidate.id || accepted?.revision !== record.revision || !['pass', 'pass_with_issues'].includes(accepted?.outcome)) {
          stop('acceptance_required', 'retry_wait', '交付必须先通过独立验收。');
        }
        if (record.pending) await records.decide(id, record.candidate!.id, record.revision, record.pending, String(values.status), true, token);
        await records.history(id, 'delivery', { status: values.status, result: values.result ? JSON.parse(String(values.result)) : null, candidate_id: record.candidate!.id });
      }
      if (values.status && (terminal.includes(String(values.status)) || values.status === 'needs_replan')) {
        Object.assign(values, { retry_cycle_started_at: null, retry_error_code: null, retry_count: 0 });
      }
      Object.assign(task, values);
      await updateTask(this.store, id, { ...values, updated_at: new Date().toISOString() }, sql => sql`claim_token=${token}`);
    });
    let workspace: Workspace | undefined;
    let attemptRun: Row | null = null;
    try {
      await guard();
      if (!requestMode && !event) {
        stop('legacy_work_retired', 'cancelled', `旧单 Agent 任务类型 ${task.kind} 已退役，请改用统一的 Manager 团队任务（task.request）。`);
      }
      if (stewardTask) {
        // The steward's entry decides from the steward's ledger and does what the ledger allows; the task only records how
        // that ended. The steward reads the pull request's author and fork from GitHub, with nothing more than reading
        // pull requests.
        const repo = (await readRepository(this.store, String(task.repository_id)))!;
        const github = new GitHub(this.store, repo, redactor, guard, this.githubUrl);
        await github.connect(false, undefined, { pull_requests: 'read' }, false);
        // The task's own guard goes along: a task that was cancelled, or whose claim moved, writes nothing more.
        const result = await runStewardTask(this.store, task, repo, github, { guard, ...(this.githubUrl ? { apiUrl: this.githubUrl } : {}) });
        const ended = stewardTaskSettlement(result);
        await update({ result: JSON.stringify(result), phase: 'done', status: ended.status, error_code: ended.error_code });
        log({ type: 'completed', status: ended.status });
        return;
      }
      const config = await roleExecutionModel(this.store, task, (await roleConfig(this.store, task)).controller.role);
      redactor.add(config.key);
      await this.share(task.repository_id);
      attemptRun = await beginRun(this.store, task, 'attempt', {
        phase: task.phase,
        kind: task.kind,
        model: { id: config.id, name: config.model, version: config.version },
        policy: await readPolicy(this.store, task.repository_id),
      });
      task.trace_run_id = attemptRun?.id;
      // #713: older tasks of this same work that wait for a person are obsolete once a newer one runs.
      if (task.object_number != null) await this.obsolete.run({ repository_id: String(task.repository_id), kind: String(task.kind), object_number: Number(task.object_number) });
      const repo = (await readRepository(this.store, String(task.repository_id)))!;
      await recoverWithManager(
        this.store,
        task,
        guard,
        redactor,
        async () => (requestMode
          ? { request: taskInput(this.store, task.input).request, contract: (await records.get(id)).contract }
          : { event_adapter: adapterId, contract: (await records.get(id)).contract }),
        async (instance, resolved) => {
          if (!['pi', 'codex', 'claude_code'].includes(resolved.snapshot.harness.id)) return;
          const environment = await this.manager.call('GET', '/v1/projects/' + task.repository_id);
          if (!environment || !['ready', 'busy'].includes(environment.state)) stop('environment_not_ready', 'waiting_environment', 'Manager backend is waiting for the configured project computer.');
          return roleBackendWorkspace(new Workspace(this.store, this.manager, { ...task, generation: environment.generation }, redactor, guard, log), undefined, { ephemeral: true })(instance, resolved);
        },
        async () => {
          const reader = new GitHub(this.store, repo, redactor, guard, this.githubUrl);
          const scopes = await taskReadScopes(this.store, task);
          if (!scopes.includes('contents')) stop('github_read_token_not_allowed', 'waiting_permission');
          await reader.connect(false, undefined, { contents: 'read', ...(scopes.includes('pull_requests') ? { pull_requests: 'read' } : {}) }, false);
          return reader;
        },
      );
      // A task waiting for its computer retries every few seconds, so it checks the computer before it asks GitHub for
      // anything: four such tasks once used up their installation's hourly GitHub quota while their computer was down.
      let environment: any = null;
      if (task.phase === 'prepare') {
        environment = await this.manager.call('GET', '/v1/projects/' + task.repository_id);
        if (!environment) {
          environment = await this.manager.call('PUT', '/v1/projects/' + task.repository_id);
          this.granted.delete(task.repository_id);
          await this.share(task.repository_id);
        }
        if (!['ready', 'busy'].includes(environment.state)) stop('environment_not_ready', 'waiting_environment', `准备工作区时项目电脑尚未就绪，当前状态=${environment.state}。`);
        // A task does not start writing its workspaces, mirror and trajectories while less than its floor is left on the data
        // disk (#671), which in the Compose deployment also holds the project computers' volumes.
        const disk = this.store.disk?.check(), used = taskUsageBytes(this.store, task.repository_id), floor = disk ? floorBytes(disk.total_bytes, used) : 0, gib = (bytes: number) => (bytes / 2 ** 30).toFixed(1) + ' GiB';
        if (disk && disk.free_bytes < floor) {
          stop('disk_full', 'waiting_environment', `数据盘只剩 ${gib(disk.free_bytes)}，低于任务开始所需的 ${gib(floor)}${used ? `（本项目最近单个任务在项目电脑上最多占用 ${gib(used)}）` : ''}，任务等有空间后再准备工作区。`);
        }
      }
      if (requestMode) {
        await runRequest(this.store, this.manager, task, redactor, guard, log, this.githubUrl, this.gitCache, {
          rules: this.rules,
          boards: this.boards,
          evaluate: this.evaluate,
          releaseWorkspace: ws => this.release(ws, task),
          onReviewPublished: async (gh, publishedTask, publishedInput, publishedResult) => {
            const number = Number(publishedInput?.target?.number ?? publishedTask.object_number ?? 0);
            if (publishedInput?.target?.type === 'pr') {
              if (Array.isArray(publishedResult?.overlapping_work) && publishedResult.overlapping_work.length) {
                await emitReviewOverlapEvents(this.store, publishedTask, publishedInput, publishedResult.overlapping_work);
              }
              return;
            }
            if (publishedInput?.target?.type !== 'issue' || !Number.isSafeInteger(number) || number < 1) return;
            const policy = await readPolicy(this.store, publishedTask.repository_id) ?? {};
            if (!covers(projectCeiling(this.store, publishedTask.repository_id, policy), 'develop')) return;
            const issueTask = { ...publishedTask, kind: 'review.issue', object_number: number };
            let approved: DevelopmentOffer | null = await this.developmentApproved(gh, issueTask).catch(() => null);
            const issue = await gh.object('review.issue', number).catch(() => null);
            if (!approved && issue) approved = { label: null, labeled_by: null, assignees: assigneesOf(issue) };
            if (approved) { approved = { ...approved, claims: await issueClaims(gh, this.store, issue ?? { number }, { comments: true }) }; }
            await this.queueDevelopment(gh, publishedTask, publishedInput, publishedResult, approved);
          },
        });
        return;
      }

      // Active domain event adapters (`release.observe`, `release.notes`, `caretaking.evaluate`) execute on the unified Manager team runtime.
      const writes = (await taskPermissions(this.store, task)).writes, eventState: Record<string, any> = {};
      const github = new GitHub(this.store, repo, redactor, guard, this.githubUrl);
      github.purpose = 'task';
      const requestedScopes: Record<string, string> = adapterId === 'caretaking.evaluate'
        ? { contents: 'read', actions: 'read', checks: 'read', statuses: 'read', issues: 'read', pull_requests: 'read', metadata: 'read' }
        : { contents: 'read', actions: 'read', checks: 'read', statuses: 'read', issues: 'write', pull_requests: 'read' };
      await github.connect(false, undefined, requestedScopes);
      let input = taskInput(this.store, task.input), result = task.result ? JSON.parse(task.result) : null;
      const validate = async () => {
        await guard();
        await event!.validate(this.store, task, input);
      };
      workspace = new Workspace(this.store, this.manager, task, redactor, guard, log);
      await assessRetryReport(this.store, task, workspace, github, guard, redactor);
      let validatedPhase: 'model' | undefined;
      const acceptReport = async (value: any) => {
        await logged;
        const sql = this.store.pg.sql;
        const evidence = [
          ...await Promise.all(oldRows(await sql`SELECT id,content,content_ref FROM task_logs WHERE task_id=${id} AND task_history_json(content)->>'type'='tool'
            AND task_history_json(content)->>'name' IN ('run_command','read_file','bash','manage_background','read','write','edit','grep','find','ls')
            AND COALESCE(task_history_json(content)->>'phase','completed') <> 'started'
            AND task_history_json(content)->>'attempt'=${String(task.attempt)} ORDER BY seq`).map(async row => {
            const content = await logContent(this.store, row);
            return observation('task_log:' + row.id, sha(content), content);
          })),
          ...(await sql`SELECT id,data FROM task_history WHERE task_id=${id} AND type IN ('memory_read','memory_search') AND run_id IN (SELECT id FROM task_runs WHERE task_id=${id} AND kind='execution' AND attempt=${Number(task.attempt)}) ORDER BY id`)
            .map(row => observation('task_history:' + row.id, sha(row.data), row.data)),
          ...(await sql`SELECT id,data FROM task_history WHERE task_id=${id} AND type='role_result' AND task_history_field(data,'role') NOT IN ('manager','qa') ORDER BY id`)
            .map(row => observation('task_history:' + row.id, sha(row.data), row.data)),
        ];
        const inputNow = taskInput(this.store, task.input);
        const before = await records.get(id);
        const contract = inputNow.contract || {
          goal: `${task.kind}: ${task.summary}`,
          scope: [task.kind],
          criteria: ['Deliver the requested result, supported by verifiable evidence; do not invent observations.'],
          endpoint: 'report',
          source: { kind: task.kind, object_number: task.object_number, delivery_id: task.source_delivery_id },
          completeness: 'derived_from_source',
        };
        if (before.contract.completeness === 'unspecified' || before.contract.completeness === 'legacy_unknown') await records.contract(id, contract);
        const version = sha(JSON.stringify(value));
        const artifacts = [{ kind: 'report', reference: `task:${id}:candidate`, version, content: redactor.clean(value) }];
        const candidate = await records.submit(id, artifacts, evidence, redactor.clean({ summary: value.summary ?? value.advice ?? task.summary }), token);
        const savedDecision = await records.get(id);
        const existing = savedDecision.pending || savedDecision.acceptance;
        if (existing && existing.candidate_id === candidate.id && ['pass', 'pass_with_issues'].includes(existing.outcome)) return;
        const access = await taskPermissions(this.store, task);
        const verdict = this.evaluate === evaluateDelivery && !await shouldRunQa(this.store, task, candidate)
          ? await skipQa(this.store, task, candidate)
          : await this.evaluate(this.store, task, workspace!, redactor, guard, access.workspace.shell);
        await validate();
        if (['pass', 'pass_with_issues'].includes(verdict.outcome)) {
          await records.stage(id, candidate.id, candidate.revision, verdict, token);
          return;
        }
        await records.decide(id, candidate.id, candidate.revision, verdict, 'running', false, token);
        if (verdict.outcome === 'needs_human') await traceEvent(this.store, id, 'qa_help_suggestion', { reason: verdict.reason, gaps: verdict.gaps }, task.trace_run_id, 'role:qa');
        await this.release(workspace, task);
        await update({ phase: 'prepare', workspace_id: null, generation: null, result: null, model_started: 0, publication_started: 0, attempt: task.attempt + 1 });
        stop(`acceptance_${verdict.outcome}`, 'queued', verdict.reason + ' ' + (verdict.gaps?.join('; ') ?? ''));
      };

      if (task.phase === 'prepare') {
        await update({ generation: environment.generation, workspace_id: task.workspace_id || randomId() });
        await validate();
        const target = await event!.prepare(this.store, github, task, input, redactor);
        const eventPolicy = (await taskConfiguration(this.store, task, []))?.policy ?? await readPolicy(this.store, String(task.repository_id));
        const configuredEventBase = String(eventPolicy?.base_branch || '').trim();
        let eventRuleBranch = configuredEventBase || github.defaultBranch;
        let ruleSha = (await github.ref(eventRuleBranch))?.object?.sha;
        if (!ruleSha && configuredEventBase && configuredEventBase !== github.defaultBranch) {
          eventRuleBranch = github.defaultBranch;
          ruleSha = (await github.ref(eventRuleBranch))?.object?.sha;
        }
        if (!ruleSha) stop('repository_has_no_commit', 'waiting_configuration', `可信基准分支 ${configuredEventBase || github.defaultBranch} 没有可读取的提交，请先初始化仓库或检查基准分支配置。`);
        const mirror = this.gitCache && github.cloneUrl
          ? await this.gitCache.open(task.repository_id, { url: github.cloneUrl, token: github.token, commits: [target.sha, ruleSha], refs: [`refs/heads/${eventRuleBranch}`] })
          : undefined;
        let effectiveRules: ReturnType<typeof resolveRules>;
        let pinnedEventSkills: PinnedRepositorySkills | null = null;
        let eventTrustedAgentsMd: string | null = null;
        let eventTrustedClaudeMd: string | null = null;
        const eventCheckoutTrusted = Boolean(target.sha === ruleSha && !target.context?.pull_request);
        try {
          const ruleFiles = await this.rules.fetch(github, ruleSha, mirror, task.repository_id);
          await this.rules.cache(task.repository_id, ruleSha, ruleFiles);
          const fixedEventRuleFiles = await executionRuleFiles(this.store, task, ruleFiles, ruleSha);
          effectiveRules = resolveRules(await rulePolicy(this.store, task), fixedEventRuleFiles, await this.rules.consoleComputer(task.repository_id, environment.computer), await projectLabels(this.store, task.repository_id));
          pinnedEventSkills = await pinRepositorySkillEntries(this.store, task.repository_id, ruleSha, fixedEventRuleFiles);
          if (typeof fixedEventRuleFiles['AGENTS.md'] === 'string' && fixedEventRuleFiles['AGENTS.md'].trim()) eventTrustedAgentsMd = fixedEventRuleFiles['AGENTS.md'];
          if (typeof fixedEventRuleFiles['CLAUDE.md'] === 'string' && fixedEventRuleFiles['CLAUDE.md'].trim()) eventTrustedClaudeMd = fixedEventRuleFiles['CLAUDE.md'];
        } catch (error) {
          if (error instanceof HttpError && ruleErrors.has(error.code)) {
            const detail = (error as HttpError & { detail?: string }).detail;
            stop(error.code, 'waiting_configuration', `加载仓库 skill 失败（${error.code}）${detail ? '：' + detail : ''}，请检查 .agents/skills/。`);
          }
          throw error;
        }
        let snapshot: any = mirror ? await workspace.plan(github, target.sha, mirror, [], 'read') : null;
        if (!snapshot) {
          if (mirror?.has(target.sha)) await update({ workspace_id: randomId() });
          snapshot = await workspace.prepare(github, target.sha, mirror);
        }
        const computer = computerRequest(effectiveRules.computer, environment.computer);
        if (computer) {
          await this.rules.rememberComputer(task.repository_id, environment.computer);
          environment = await this.manager.call('POST', `/v1/projects/${task.repository_id}/configure`, { operation_id: randomId(), generation: environment.generation, request: redactor.clean(computer) }, 35 * 60000);
          environment = await this.manager.call('GET', '/v1/projects/' + task.repository_id);
        }
        const skills = skillIndex(effectiveRules.files);
        await workspace.context({ ...target.files, ...Object.fromEntries(effectiveRules.files.filter((f: any) => skillFilePath(f.path)).map((f: any) => ['skills/' + f.path.slice('.agents/skills/'.length), f.effective])) });
        input = {
          ...input,
          snapshot_sha: target.sha,
          workspace_base_head_sha: snapshot.local_sha || target.sha,
          snapshot_tree: snapshot.tree_sha,
          source_tree: snapshot.source_tree_sha,
          snapshot_files: snapshot.files,
          skipped_files: snapshot.skipped_files,
          coverage: snapshot.coverage,
          checkout_trusted: eventCheckoutTrusted,
          trusted_agents_md: eventTrustedAgentsMd,
          trusted_claude_md: eventTrustedClaudeMd,
          repository_skill_bundle: pinnedEventSkills,
          context: {
            mode: 'event',
            repository: github.fullName,
            reviewed_sha: target.sha,
            context_files: target.contextFiles,
            skills: skills.map(({ name, description, path, support_files }) => ({ name, description, path, ...(support_files ? { support_files } : {}) })),
            ...(snapshot.worktree === null ? { workspace: workspaceContext({ head_sha: target.sha, mode: 'read' }) } : {}),
            effective_rules: effectiveRules,
            computer: computerSummary(environment.computer),
            ...managerContext(input),
            ...target.context,
          },
        };
        await update({ input: await storedInput(this.store, redactor.clean(input), task.repository_id), head_sha: target.sha, phase: 'model' });
        await validate();
        validatedPhase = 'model';
        log({ type: 'prepared', sha: target.sha });
      }

      const initial = await records.get(id);
      if (['unspecified', 'legacy_unknown'].includes(initial.contract.completeness || '')) {
        const goal = input.context?.work_prompt || input.context?.workflow_prompt || `${task.kind}: ${task.summary}`;
        await records.contract(id, input.contract || {
          goal,
          scope: [task.kind],
          criteria: ['Deliver the requested result, inspect relevant artifacts, and support conclusions with verifiable evidence.'],
          endpoint: 'report',
          source: { kind: task.kind, object_number: task.object_number, delivery_id: task.source_delivery_id },
          completeness: 'derived_from_source',
        });
      }

      if (task.phase === 'model') {
        if (validatedPhase !== 'model') await validate();
        validatedPhase = undefined;
        log({ type: 'phase', phase: 'model', mode: adapterId, detail: `Agent 开始执行：${input.context?.work_name || adapterId}…` });
        input.context = { ...input.context, acceptance_feedback: (await records.get(id)).acceptance };
        result = await runEventTeam({
          store: this.store,
          task,
          repo,
          workspace,
          redactor,
          guard,
          log,
          githubUrl: this.githubUrl,
          adapterId: adapterId!,
          event: event!,
          input,
          writes,
          eventState,
        });
        await acceptReport(result);
        const kept = await event!.finish(this.store, task, input, result, eventState);
        await update({ result: JSON.stringify(redactor.clean(kept)), phase: 'done', status: 'succeeded', error_code: null });
      }
      await this.release(workspace, task);
      log({ type: 'completed', status: task.status });
    } catch (error) {
      // An unexpected error keeps its message and where it was thrown (the top stack frames), in the task log and in the
      // control plane's log; both pass through the task's redactor.
      if (!(error instanceof TaskError)) {
        const message = redactor.text(String((error as Error)?.message || 'runtime failure')).slice(0, 2000);
        const where = redactor.text(String((error as Error)?.stack || '')).split('\n').slice(1, 6).map(line => line.trim()).join('\n').slice(0, 2000);
        log({ type: 'runtime_fault', message, ...(where ? { where } : {}) });
        console.error(`[engine] task ${id} runtime fault in ${task.phase}: ${message}${where ? '\n  ' + where.replace(/\n/g, '\n  ') : ''}`);
      }
      await this.release(workspace, task);
      // A write that failed because the disk is full waits for space (#671) instead of counting as a runtime fault.
      const failure = error instanceof TaskError
        ? error
        : diskFull(error)
          ? new TaskError('disk_full', 'waiting_environment', `任务在 ${task.phase} 阶段写入失败：数据盘空间不足（${redactor.text(String((error as Error)?.message || '')).replace(/\s+/g, ' ').slice(0, 200)}）。`)
          : new TaskError('task_runtime_failure', String((error as Error)?.message).includes('manager') ? 'waiting_environment' : 'failed', `任务在 ${task.phase} 阶段发生运行异常：${redactor.text(String((error as Error)?.message || '未知错误')).replace(/\s+/g, ' ').slice(0, 300)}`);
      const [current] = oldRows(await this.store.pg.sql`SELECT * FROM tasks WHERE id=${id}`);
      // Safe shutdown (#1463): the run stopped at a safe point, its session and workspace kept. The task waits queued with its
      // phase, workspace, generation, attempt and retry counters unchanged; it is no fault and no failed attempt. The paused
      // process claims nothing, so the next process (or this one, once the pause is lifted) continues it.
      if (failure.code === maintenancePaused && current?.claim_token === token && !['cancelled', 'superseded'].includes(String(current.status))) {
        await update({ status: 'queued', error_code: maintenancePaused, next_run_at: 0 });
        log({ type: 'paused', code: maintenancePaused, phase: task.phase, workspace_id: task.workspace_id ?? null });
        await traceEvent(this.store, id, 'maintenance_paused', { phase: task.phase, attempt: task.attempt, workspace_id: task.workspace_id ?? null }, attemptRun?.id, 'framework');
        safeShutdown.noted({ kind: 'task', id, label: `${task.kind}${task.object_number != null ? ' #' + task.object_number : ''}`, detail: String(task.phase ?? '') });
        return;
      }
      const limited = failure.code === 'github_rate_limited';
      if ((failure.state === 'needs_replan' || failure.code === 'manager_execution_stopped' || ['stage_budget_exhausted', 'role_budget_exhausted'].includes(failure.code)) && !['development_not_approved', 'actions_development_not_approved'].includes(failure.code)) {
        const saved = taskInput(this.store, current?.input);
        await update({ input: await storedInput(this.store, { ...saved, manager_feedback: { code: failure.code, detail: redactor.text(String(failure.detail || '')), at: new Date().toISOString() } }, task.repository_id) });
      }
      const headMoved = failure.code === 'pull_request_head_changed' && failure.state === 'needs_replan' && current?.claim_token === token;
      if (headMoved && workspace && task.phase === 'model' && task.workspace_id) {
        try { await checkpoint(this.store, task, workspace); } catch (saved) { await records.history(id, 'checkpoint_fault', { phase: 'head_change', code: (saved as any).code || 'snapshot_failed' }); }
      }
      if (current?.claim_token === token && (headMoved || (['branch_head_changed', 'branch_disappeared', 'publication_receipt_mismatch'].includes(failure.code) && failure.state === 'needs_replan'))) {
        const candidate = await savedDevelopmentCandidate(this.store, id);
        const saved = taskInput(this.store, oldRows(await this.store.pg.sql`SELECT input FROM tasks WHERE id=${id}`)[0]?.input);
        const recovery = candidate?.local_sha
          ? { source_workspace_id: candidate.source_workspace_id ?? task.workspace_id, base_sha: candidate.base_sha, revision: (await records.get(id)).revision, sha: candidate.local_sha, tree_sha: candidate.tree_sha, created_at: new Date().toISOString() }
          : saved.recovery;
        const discovery = { discovery: { tool: 'read_publication_context', arguments: {} } };
        await update({
          input: await storedInput(this.store, { ...saved, recovery, manager_feedback: { code: failure.code, detail: redactor.text(String(failure.detail || '')), ...discovery } }, task.repository_id),
          phase: 'prepare',
          workspace_id: null,
          generation: null,
          result: null,
          model_started: 0,
          publication_started: 0,
          attempt: task.attempt + 1,
        });
        await traceEvent(this.store, id, 'manager_recovery_queued', { code: failure.code, previous_status: current?.status, ...discovery }, attemptRun?.id, 'framework');
      }
      const [managerFault] = await this.store.pg.sql`SELECT role,status FROM task_runs WHERE task_id=${id} AND attempt=${Number(task.attempt)} AND role IS NOT NULL ORDER BY seq DESC LIMIT 1`;
      const permanentModelRejection = /^model_http_4\d\d$/.test(failure.code) && failureCause(failure.code, failure.state) === 'model';
      const transientInfraOrModel = ['model_unavailable', 'execution_interrupted', 'model_response_invalid', 'environment_not_ready', 'environment_generation_changed'].includes(failure.code)
        || /^model_http_(408|429|5\d\d)$/.test(failure.code)
        || /^github_http_5\d\d$/.test(failure.code);
      const managerRetry = !permanentModelRejection && !transientInfraOrModel && (failure.state === 'needs_replan' || failure.code === 'manager_execution_stopped' || (managerFault?.role === (await roleConfig(this.store, task)).controller.role && managerFault?.status === 'fault'));
      const subscriptionAlreadyWoken = failure.code === 'event_subscription_pending' && !await hasActiveEventSubscriptions(this.store, id);
      const state = subscriptionAlreadyWoken ? 'queued' : managerRetry && failure.state === 'failed' ? 'retry_wait' : automaticState(failure.code, failure.state);
      const retrying = automaticRetry.has(state), counted = isAttemptFailure(failure.code, state), now = Date.now();
      const retryGroup = 'execution:' + failure.code;
      // A prepared failure before beginRun has no attempt run yet; hash the claim token so repeated handling of the same
      // failed claim dedupes without exposing the token, while a started run keeps its trace run id.
      const retryOccurrence = attemptRun?.id ?? 'claim:' + sha(token);
      const failureRecorded = counted && current?.claim_token === token && !['cancelled', 'superseded'].includes(String(current.status))
        && await retryFailureRecorded(this.store, id, retryGroup, retryOccurrence);
      const previousCode = current?.retry_error_code || current?.error_code;
      const retries = headMoved ? 0 : counted ? failureRecorded ? Number(current?.retry_count || 0) : (previousCode === failure.code ? Number(current?.retry_count || 0) : 0) + 1 : retrying ? Number(current?.retry_count || 0) : 0;
      const cycle = failureRecorded ? ((current?.retry_cycle_started_at as number | null | undefined) ?? null) : managerRetry || headMoved ? null : retrying ? ((current?.retry_cycle_started_at as number | null | undefined) ?? (counted && retries >= 5 ? now : null)) : null;
      const waits = failureRecorded ? Number(current?.wait_count || 0) : current?.error_code === failure.code ? Number(current?.wait_count || 0) + 1 : 0;
      const grow = (base: number, cap: number) => Math.min(base * 2 ** waits, cap);
      const delay = subscriptionAlreadyWoken
        ? 0
        : state === 'waiting_event'
          ? Math.max(1000, ((await nextEventSubscriptionTimeout(this.store, id)) ?? (now + 60000)) - now)
          : failure.code === 'manager_deferred'
            ? Math.max(5000, failure.retryAfterMs ?? 30000)
            : limited
              ? (failure.retryAfterMs ?? grow(60000, 15 * 60000)) + Math.floor(Math.random() * 5000)
              : counted && cycle != null
                ? cycle + (Math.floor(Math.max(0, now - cycle) / retryCycleMs) + 1) * retryCycleMs - now
                : state === 'waiting_configuration'
                  ? grow(30000, 30 * 60000)
                  : state === 'retry_wait'
                    ? Math.min(5000 * 3 ** (retries - 1), 300000)
                    : grow(5000, 5 * 60000);
      // The module of event work hears that its task ended without a result (a waiting or retried task has not ended).
      if (event && current?.claim_token === token && ['failed', 'cancelled', 'superseded', 'needs_replan'].includes(state)) {
        await event.ended?.(this.store, task, failure.code, redactor.text(String(failure.detail || '')));
      }
      if (current?.claim_token === token && !failureRecorded && !['cancelled', 'superseded'].includes(String(current.status))) {
        await update({
          status: state,
          error_code: subscriptionAlreadyWoken ? null : failure.code,
          retry_count: retries,
          wait_count: subscriptionAlreadyWoken ? 0 : waits,
          retry_error_code: headMoved ? null : counted ? failure.code : retrying ? current?.retry_error_code ?? null : null,
          retry_cycle_started_at: cycle,
          rate_limit_bucket: limited ? failure.bucket ?? null : null,
          next_run_at: now + delay,
          ...(subscriptionAlreadyWoken ? { attempt: task.attempt + 1 } : {}),
        });
        if (state === 'failed') await carryUnconsumedTaskUpdates(this.store, String(task.id), task.head_sha ? String(task.head_sha) : null);
      }
      if (failure.code === 'development_not_approved' && state === 'waiting_permission' && current?.claim_token === token && !['cancelled', 'superseded'].includes(String(current.status))) {
        await developmentStopped(this.store, { ...task, input: oldRows(await this.store.pg.sql`SELECT input FROM tasks WHERE id=${id}`)[0]?.input ?? task.input }, redactor.text(String(failure.detail || '')));
      }
      if (counted && current?.claim_token === token && !['cancelled', 'superseded'].includes(String(current.status))) {
        await recordRetryFailure(this.store, task, { group: retryGroup, occurrence: retryOccurrence, code: failure.code, detail: redactor.text(String(failure.detail || '')) }, failure instanceof FinalizeFailed ? failure.operation : undefined);
      }
      if (
        current?.claim_token === token
        && !failureRecorded
        && !['cancelled', 'superseded'].includes(String(current.status))
        && !['cancelled', 'superseded'].includes(state)
        && state !== 'waiting_coordination'
        && state !== 'needs_help'
        && failure.code !== 'role_capacity'
        && ((!requestMode && task.phase === 'model') || ((['execution_interrupted', 'tool_operation_conflict', 'operation_result_expired', 'disk_full'].includes(failure.code) || failure instanceof VolumeFull) && task.phase !== 'publish'))
      ) {
        log({ type: 'restart_attempt', preserved_workspace: task.workspace_id });
        await update({ phase: 'prepare', workspace_id: null, generation: null, result: null, model_started: 0, publication_started: 0, attempt: task.attempt + 1 });
      }
      await logged;
      const [previous] = await this.store.pg.sql`SELECT content FROM task_logs WHERE task_id=${id} AND task_history_json(content)->>'type'='fault' ORDER BY seq DESC LIMIT 1`;
      const last = previous ? JSON.parse(previous.content) : null, detail = redactor.clean(failure.detail);
      if (current?.error_code !== failure.code || last?.code !== failure.code || last?.state !== state || last?.retry_cycle_started_at !== (cycle ?? undefined) || (last?.detail_sha || sha(last?.detail || '')) !== sha(detail || '')) {
        log({ type: 'fault', state, code: failure.code, ...(cycle != null ? { retry_cycle_started_at: cycle } : {}), ...(detail ? { detail, detail_sha: sha(detail) } : {}) });
      }
    } finally {
      const [current] = await this.store.pg.sql`SELECT status,error_code,publication_started,head_sha,input FROM tasks WHERE id=${id}`;
      if (['completed', 'succeeded', 'pr_opened'].includes(current?.status)) await resolveExecutionRetries(this.store, id);
      if (current && ['superseded', 'failed', 'cancelled', 'needs_replan'].includes(String(current.status))) {
        await settleReviewCheckRunOnTaskEnd(
          this.store,
          { ...task, publication_started: current.publication_started ?? task.publication_started, head_sha: current.head_sha ?? task.head_sha, input: current.input ?? task.input },
          String(current.status),
          current.error_code ?? null,
          this.githubUrl,
        ).catch(() => null);
      }
      // Settle Issue progress (developing & needs_human labels + status comment) after catch writes the final/waiting status.
      if (current && !['queued', 'running', 'preparing', 'implementing', 'validating', 'publishing'].includes(String(current.status)) ) {
        const progressRepo = await readRepository(this.store, String(task.repository_id));
        if (progressRepo) {
          await settleProgress(this.store, id, async () => {
            const gh = new GitHub(this.store, progressRepo, new Redactor(), async () => {}, this.githubUrl);
            gh.purpose = 'task';
            await gh.connect(false, undefined, progressGithubPermissions);
            return gh;
          }).catch(() => false);
        }
        // If a PR task (review or PR follow-up) finished, re-arm any handed-off progress card on that PR
        // so live review/delivery state stays current even when no new summary comment was published.
        const parsedEndedInput = (() => {
          const raw = current.input ?? task.input;
          if (raw && typeof raw === 'object') return raw as Record<string, any>;
          if (typeof raw !== 'string' || !raw.trim()) return null;
          try { const p = JSON.parse(raw); return p && typeof p === 'object' ? p as Record<string, any> : null; } catch { return null; }
        })();
        const endedTarget = parsedEndedInput?.target;
        const endedPrNum = endedTarget?.type === 'pr'
          ? Number(endedTarget.number ?? task.object_number)
          : String(task.kind || '').endsWith('.pr')
            ? Number(task.object_number)
            : null;
        if (endedPrNum && Number.isSafeInteger(endedPrNum) && endedPrNum >= 1) {
          await schedulePrProgressCardRefresh(this.store, String(task.repository_id), endedPrNum).catch(() => 0);
        }
      }
      // A task that ended lets go of its worktree (#769); one that waits or retries keeps it until it prepares again.
      if (['completed', 'succeeded', 'pr_opened', 'failed', 'cancelled', 'superseded'].includes(current?.status)) await releaseWorktrees(this.store, id, 'task_ended');
      await endRun(this.store, attemptRun, ['completed', 'succeeded', 'pr_opened'].includes(current?.status) ? 'succeeded' : 'stopped', current?.error_code);
      await logged;
    }
  }
  // The command a running task is executing right now, with its output so far, read from the project computer.
  async live(user: Actor, id: string, url: URL): Promise<Json> {
    const sql = this.store.pg.sql, [found] = await sql`SELECT * FROM tasks WHERE id=${id} AND ${pgScope(sql, user, 'repository_id')}`, task = found ? oldRow(found) as Row : undefined;
    if (!task) return fail(404, 'task_not_found');
    const tool = task.status === 'running' ? currentOperation(task.id) : null;
    const request = tool?.request ?? null;
    const offset = Number(url.searchParams.get('offset')) || 0;
    if (!Number.isSafeInteger(offset) || offset < 0) fail(400, 'invalid_offset');
    if (!tool || !['workspace_command', 'command'].includes(request?.type)) {
      if (task.status !== 'running' || task.phase !== 'model' || !task.workspace_id || !task.generation) return { running: false };
      const live = await this.manager.call('POST', `/v1/projects/${task.repository_id}/execute`, { operation_id: randomId(), generation: task.generation, request: { type: 'workspace_agent_live', workspace_id: task.workspace_id, offset } }).catch(() => null);
      return live?.ok ? live.result : { running: false };
    }
    const output = await this.manager.call('GET', `/v1/projects/${task.repository_id}/output/${tool.id}?offset=${offset}`).catch(() => null);
    return {
      running: true,
      operation_id: tool.id,
      command: request.command,
      timeout_ms: request.timeout_ms,
      keep_background: !!request.keep_background,
      output: output?.data ?? '',
      offset: output?.offset ?? offset,
      state: output?.state ?? 'unavailable',
    };
  }
  // Preserve the engine's entrypoints while the review module owns development admission and follow-up.
  owned(github: GitHub, task: Row, pr: any): Promise<Row> { return ownedPullRequest(this.store, github, task, pr); }
  label(task: Row) { return developmentLabelForTask(this.store, task); }
  async developmentApproved(github: GitHub, task: Row): Promise<GoAhead | null> { return developmentApproved(this, github, task); }
  queueDevelopment(github: GitHub, task: Row, input: any, result: any, approved: DevelopmentOffer | null = null) { return queueDevelopment(this, github, task, input, result, approved); }
  async api(user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
    const coordination = await coordinationApi(this.store, user, method, url, input);
    if (coordination !== undefined) return coordination;
    const merge = await mergeApi(this.store, user, method, url, input, this.githubUrl);
    if (merge !== undefined) return merge;
    const probed = await roleProbeApi(this.store, user, method, url, input);
    if (probed !== undefined) return probed;
    let cliConfig: import('../harness/subscription.js').CliConfigSnapshot | null | undefined;
    const roleGet = method === 'GET' ? /^\/api\/repositories\/([^/]+)\/roles$/.exec(url.pathname) : null;
    if (roleGet && this.manager) {
      cliConfig = await this.manager.call('GET', `/v1/projects/${roleGet[1]}/cli-config`, undefined, 2000).catch(() => null);
    }
    const roles = await roleApi(this.store, user, method, url, input, cliConfig);
    if (roles !== undefined) return roles;
    const live = /^\/api\/tasks\/([^/]+)\/live$/.exec(url.pathname);
    if (live && method === 'GET') return this.live(user, live[1]!, url);
    return new TaskCommands(this.store, { active: id => this.active.has(id), tick: () => this.tick() }).api(user, method, url, input);
  }
}

// Why the Manager created this task, and its brief: shown as an explanation, never as scope or authority.
const managerContext = (input: any) => input?.manager ? { manager: { reason: String(input.manager.reason || ''), brief: input.manager.brief ?? null } } : {};
