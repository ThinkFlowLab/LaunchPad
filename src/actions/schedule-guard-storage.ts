import type { Row, Store } from '../storage/database.js';
import { oldSql } from '../db/old-sql.js';
import { fail, randomId, type Json } from '../core/security.js';
import { installationExecutionDenied } from '../installations/archive.js';
import { covers, projectCeiling, type Ceiling } from '../projects/ceiling.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { resolveBotIdentity } from '../github/identity.js';
import {
  buildWorkflowRecommendations,
  formatEventBranchMismatchJobs,
  nextWorkflowCycleAt,
  normalizeGuardWorkflowPath,
  parseEventBranchMismatchJobsJson,
  resolveWorkflowCycle,
  workflowBasename,
  type CancelInProgressMode,
  type ConcurrencyQueueMode,
  type EventBranchMismatchJob,
  type ParsedScheduledWorkflow,
  type WorkflowRecommendation,
} from './schedule-guard-parser.js';
import type { WorkflowGitHubState } from './schedule-guard-workflows.js';

export { githubWorkflowState, type WorkflowGitHubState } from './schedule-guard-workflows.js';

export const ACTIONS_SCHEDULE_GUARD_REQUIRED_CEILING: Ceiling = 'issue';

export const ACTIONS_SCHEDULE_GUARD_DEFAULTS = {
  enabled: true,
  grace_minutes: 15,
  cancel_late_duplicate: true,
  min_grace_minutes: 1,
  max_grace_minutes: 720,
  max_excluded_workflows: 200,
  max_dispatches_retained: 200,
  max_cancels_retained: 200,
} as const;

export const ACTIONS_SCHEDULE_GUARD_MANAGEMENT_QUERIES = [
  'get_actions_schedule_guard',
  'list_actions_schedule_guard_dispatches',
] as const;

export const ACTIONS_SCHEDULE_GUARD_MANAGEMENT_COMMANDS = [
  'actions_schedule_guard.update',
  'actions_schedule_guard.scan',
] as const;

export const ACTIONS_SCHEDULE_GUARD_MANAGEMENT_QUERY_SET = new Set<string>(ACTIONS_SCHEDULE_GUARD_MANAGEMENT_QUERIES);
export const ACTIONS_SCHEDULE_GUARD_MANAGEMENT_COMMAND_SET = new Set<string>(ACTIONS_SCHEDULE_GUARD_MANAGEMENT_COMMANDS);

export interface ActionsScheduleGuardSettings {
  repository_id: string;
  enabled: boolean;
  grace_minutes: number;
  cancel_late_duplicate: boolean;
  excluded_workflows: string[];
  revision: number;
  updated_by: string | null;
  updated_at: string | null;
}

export interface ActionsScheduleGuardStateRow {
  repository_id: string;
  activated_at_ms: number;
  default_branch: string | null;
  last_scanned_sha: string | null;
  last_scanned_at_ms: number;
  next_scan_at_ms: number;
  scan_needed: number;
  account_type: string | null;
  actions_permission: string | null;
  contents_permission: string | null;
  has_workflow_run_webhook: number | null;
  has_push_webhook: number | null;
  last_error: string | null;
  lease: string | null;
  lease_until: number;
  updated_at: string;
}

export type GuardWorkflowReadiness =
  | 'ready'
  | 'excluded'
  | 'github_disabled'
  | 'missing_workflow_dispatch'
  | 'required_inputs_missing_default'
  | 'event_branch_mismatch'
  | 'invalid_cron'
  | 'invalid_yaml'
  | 'blocked_by_project_preflight';

export type GuardDispatchState = 'inflight' | 'dispatched' | 'skipped' | 'failed' | 'unknown';

export type GuardCancelDecision =
  | 'pending'
  | 'cancelled'
  | 'preserved_run_a_cancelled'
  | 'preserved_run_a_failed'
  | 'preserved_run_a_unconfirmed'
  | 'preserved_cancel_disabled'
  | 'preserved_permission_missing'
  | 'already_completed'
  | 'cancel_failed';

export interface ActionsScheduleGuardPreflight {
  project_enabled: boolean;
  guard_enabled: boolean;
  capability_ceiling: Ceiling;
  required_ceiling: Ceiling;
  ceiling_ok: boolean;
  account_type: string | null;
  installation_denied: boolean;
  actions_write_ok: boolean | null;
  actions_permission: string | null;
  contents_read_ok: boolean | null;
  contents_permission: string | null;
  workflow_run_webhook_ok: boolean | null;
  push_webhook_ok: boolean | null;
  ready_for_dispatch: boolean;
  ready_for_cancel: boolean;
  blockers: Array<{ code: string; message: string }>;
  warnings: Array<{ code: string; message: string }>;
}

export interface GuardDispatchRecordView {
  id: string;
  repository_id: string;
  workflow_path: string;
  workflow_basename: string;
  default_branch: string;
  cycle_key: string;
  cycle_at: string;
  next_cycle_at: string;
  grace_minutes: number;
  state: GuardDispatchState;
  reason: string | null;
  bot_dispatch_id: string | null;
  dispatch_run_id: number | null;
  dispatch_html_url: string | null;
  observed_run_id: number | null;
  dispatched_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface GuardCancelRecordView {
  id: string;
  repository_id: string;
  dispatch_id: string;
  workflow_path: string;
  cycle_key: string;
  late_run_id: number;
  late_run_created_at: string;
  late_run_html_url: string | null;
  dispatch_run_id: number | null;
  dispatch_run_status: string | null;
  dispatch_run_conclusion: string | null;
  decision: GuardCancelDecision;
  detail: string | null;
  created_at: string;
  updated_at: string;
}

export interface GuardWorkflowView {
  workflow_path: string;
  workflow_basename: string;
  workflow_name: string;
  crons: string[];
  invalid_crons: string[];
  has_workflow_dispatch: boolean;
  required_inputs_missing_default: string[];
  event_branch_mismatch_jobs: EventBranchMismatchJob[];
  has_concurrency: boolean;
  concurrency_group: string | null;
  cancel_in_progress: CancelInProgressMode;
  /** Top-level `concurrency.queue`: `max` (or an expression) gets the `concurrency_queue_max` recommendation. */
  concurrency_queue: ConcurrencyQueueMode;
  has_schedule_guard: boolean;
  parse_error: string | null;
  excluded: boolean;
  /** The workflow's state on GitHub (`active`, `disabled_manually`, ...); null until a scan finds it there. */
  github_state: string | null;
  /** The workflow's `updated_at` on GitHub when its state was read: since when it has had that state. */
  github_state_at: string | null;
  readiness: GuardWorkflowReadiness;
  readiness_reason: string;
  recommendations: WorkflowRecommendation[];
  next_cycle_at: string | null;
  first_seen_at: string;
  updated_at: string;
  latest_dispatch: GuardDispatchRecordView | null;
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

export function normalizeExcludedWorkflows(list: readonly unknown[], field = 'excluded_workflows'): string[] {
  if (list.length > ACTIONS_SCHEDULE_GUARD_DEFAULTS.max_excluded_workflows) {
    return fail(400, 'invalid_actions_schedule_guard_settings', field);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < list.length; i++) {
    const normalized = normalizeGuardWorkflowPath(list[i]);
    if (!normalized) return fail(400, 'invalid_actions_schedule_guard_settings', `${field}[${i}]`);
    const key = normalized.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(normalized);
    }
  }
  out.sort((a, b) => a.localeCompare(b, 'en'));
  return out;
}

export async function getActionsScheduleGuardSettings(store: Store, repositoryId: string): Promise<ActionsScheduleGuardSettings> {
  const row = await oldSql(store.pg).get('SELECT * FROM actions_schedule_guard_settings WHERE repository_id=?', repositoryId);
  if (!row) {
    return {
      repository_id: repositoryId,
      enabled: ACTIONS_SCHEDULE_GUARD_DEFAULTS.enabled,
      grace_minutes: ACTIONS_SCHEDULE_GUARD_DEFAULTS.grace_minutes,
      cancel_late_duplicate: ACTIONS_SCHEDULE_GUARD_DEFAULTS.cancel_late_duplicate,
      excluded_workflows: [],
      revision: 0,
      updated_by: null,
      updated_at: null,
    };
  }
  return {
    repository_id: repositoryId,
    enabled: Boolean(row.enabled),
    grace_minutes: Number(row.grace_minutes),
    cancel_late_duplicate: Boolean(row.cancel_late_duplicate),
    excluded_workflows: parseJsonStringArray(row.excluded_workflows),
    revision: Number(row.revision || 0),
    updated_by: row.updated_by ? String(row.updated_by) : null,
    updated_at: row.updated_at ? String(row.updated_at) : null,
  };
}

export interface UpdateActionsScheduleGuardInput {
  enabled?: boolean;
  grace_minutes?: number;
  cancel_late_duplicate?: boolean;
  excluded_workflows?: string[];
  exclude_workflow?: string;
  include_workflow?: string;
}

export async function updateActionsScheduleGuardSettings(
  store: Store,
  repositoryId: string,
  input: UpdateActionsScheduleGuardInput,
  actorId: string,
  nowMs = Date.now(),
): Promise<ActionsScheduleGuardSettings> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return fail(400, 'invalid_actions_schedule_guard_settings');
  }
  // One update of a project's settings at a time, from the settings it read to the revision it writes: a concurrent
  // exclude_workflow is never lost, also before the project has a settings row to lock.
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'actions_schedule_guard_settings:' + repositoryId}, 0))`;
    return writeActionsScheduleGuardSettings(store, repositoryId, input, actorId, nowMs, await getActionsScheduleGuardSettings(store, repositoryId));
  });
}

async function writeActionsScheduleGuardSettings(
  store: Store,
  repositoryId: string,
  input: UpdateActionsScheduleGuardInput,
  actorId: string,
  nowMs: number,
  current: ActionsScheduleGuardSettings,
): Promise<ActionsScheduleGuardSettings> {
  const db = oldSql(store.pg);

  let enabled = current.enabled;
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') return fail(400, 'invalid_actions_schedule_guard_settings', 'enabled');
    enabled = input.enabled;
  }

  let graceMinutes = current.grace_minutes;
  if (input.grace_minutes !== undefined) {
    if (
      typeof input.grace_minutes !== 'number'
      || !Number.isSafeInteger(input.grace_minutes)
      || input.grace_minutes < ACTIONS_SCHEDULE_GUARD_DEFAULTS.min_grace_minutes
      || input.grace_minutes > ACTIONS_SCHEDULE_GUARD_DEFAULTS.max_grace_minutes
    ) {
      return fail(400, 'invalid_actions_schedule_guard_settings', 'grace_minutes');
    }
    graceMinutes = input.grace_minutes;
  }

  let cancelLateDuplicate = current.cancel_late_duplicate;
  if (input.cancel_late_duplicate !== undefined) {
    if (typeof input.cancel_late_duplicate !== 'boolean') {
      return fail(400, 'invalid_actions_schedule_guard_settings', 'cancel_late_duplicate');
    }
    cancelLateDuplicate = input.cancel_late_duplicate;
  }

  let excluded = [...current.excluded_workflows];
  if (input.excluded_workflows !== undefined) {
    if (!Array.isArray(input.excluded_workflows)) {
      return fail(400, 'invalid_actions_schedule_guard_settings', 'excluded_workflows');
    }
    excluded = normalizeExcludedWorkflows(input.excluded_workflows, 'excluded_workflows');
  }
  if (input.exclude_workflow !== undefined) {
    const normalized = normalizeGuardWorkflowPath(input.exclude_workflow);
    if (!normalized) return fail(400, 'invalid_actions_schedule_guard_settings', 'exclude_workflow');
    if (!excluded.some(w => w.toLowerCase() === normalized.toLowerCase())) {
      excluded = normalizeExcludedWorkflows([...excluded, normalized], 'exclude_workflow');
    }
  }
  if (input.include_workflow !== undefined) {
    const normalized = normalizeGuardWorkflowPath(input.include_workflow);
    if (!normalized) return fail(400, 'invalid_actions_schedule_guard_settings', 'include_workflow');
    excluded = excluded.filter(w => w.toLowerCase() !== normalized.toLowerCase());
  }

  const nowIso = new Date(nowMs).toISOString();
  const nextRevision = current.revision + 1;
  await db.run(
    `INSERT INTO actions_schedule_guard_settings
      (repository_id, enabled, grace_minutes, cancel_late_duplicate, excluded_workflows, revision, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repository_id) DO UPDATE SET
      enabled=excluded.enabled,
      grace_minutes=excluded.grace_minutes,
      cancel_late_duplicate=excluded.cancel_late_duplicate,
      excluded_workflows=excluded.excluded_workflows,
      revision=excluded.revision,
      updated_by=excluded.updated_by,
      updated_at=excluded.updated_at`,
    repositoryId,
    Number(enabled),
    graceMinutes,
    Number(cancelLateDuplicate),
    JSON.stringify(excluded),
    nextRevision,
    actorId,
    nowIso,
  );

  // Re-arming from disabled -> enabled advances the baseline so stale pre-enable cycles never burst-fire.
  if (enabled && !current.enabled) {
    await db.run(
      `INSERT INTO actions_schedule_guard_state(repository_id, activated_at_ms, scan_needed, next_scan_at_ms, updated_at)
       VALUES (?, ?, 1, 0, ?)
       ON CONFLICT(repository_id) DO UPDATE SET activated_at_ms=excluded.activated_at_ms, scan_needed=1, next_scan_at_ms=0, updated_at=excluded.updated_at`,
      repositoryId,
      nowMs,
      nowIso,
    );
  }

  store.audit(
    actorId,
    'actions_schedule_guard.updated',
    `enabled=${enabled} grace=${graceMinutes}m cancel_late=${cancelLateDuplicate} excluded=${excluded.length}`,
    repositoryId,
  );
  return getActionsScheduleGuardSettings(store, repositoryId);
}

export async function ensureScheduleGuardState(store: Store, repositoryId: string, nowMs = Date.now()): Promise<ActionsScheduleGuardStateRow> {
  const db = oldSql(store.pg);
  const existing = await db.get('SELECT * FROM actions_schedule_guard_state WHERE repository_id=?', repositoryId);
  if (existing) return existing as unknown as ActionsScheduleGuardStateRow;
  const nowIso = new Date(nowMs).toISOString();
  await db.run(
    `INSERT INTO actions_schedule_guard_state(repository_id, activated_at_ms, scan_needed, next_scan_at_ms, updated_at)
     VALUES (?, ?, 1, 0, ?) ON CONFLICT DO NOTHING`,
    repositoryId,
    nowMs,
    nowIso,
  );
  return await db.get('SELECT * FROM actions_schedule_guard_state WHERE repository_id=?', repositoryId) as unknown as ActionsScheduleGuardStateRow;
}

export async function requestScheduleGuardScan(store: Store, repositoryId: string, nowMs = Date.now(), resetBaseline = false): Promise<void> {
  const nowIso = new Date(nowMs).toISOString();
  await oldSql(store.pg).run(
    `INSERT INTO actions_schedule_guard_state(repository_id, activated_at_ms, scan_needed, next_scan_at_ms, updated_at)
     VALUES (?, ?, 1, 0, ?)
     ON CONFLICT(repository_id) DO UPDATE SET
       ${resetBaseline ? 'activated_at_ms=excluded.activated_at_ms,' : ''}
       scan_needed=1,
       next_scan_at_ms=0,
       updated_at=excluded.updated_at`,
    repositoryId,
    nowMs,
    nowIso,
  );
}

export async function saveScannedScheduledWorkflows(
  store: Store,
  repositoryId: string,
  commitSha: string | null,
  workflows: readonly ParsedScheduledWorkflow[],
  nowMs = Date.now(),
): Promise<void> {
  const nowIso = new Date(nowMs).toISOString();
  const db = oldSql(store.pg);
  await store.pg.transaction(async sql => {
    await sql`DELETE FROM actions_schedule_guard_workflows
      WHERE repository_id=${repositoryId} AND workflow_path <> ALL(${workflows.map(w => w.workflow_path)}::text[])`;
    for (const wf of workflows) {
      await db.run(
        `INSERT INTO actions_schedule_guard_workflows
          (repository_id, workflow_path, workflow_basename, workflow_name, crons_json, invalid_crons_json,
           has_workflow_dispatch, required_inputs_missing_default_json, event_branch_mismatch_jobs_json,
           has_concurrency, concurrency_group, cancel_in_progress, concurrency_queue, has_schedule_guard, parse_error,
           first_seen_at_ms, last_seen_sha, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repository_id, workflow_path) DO UPDATE SET
           workflow_basename=excluded.workflow_basename,
           workflow_name=excluded.workflow_name,
           crons_json=excluded.crons_json,
           invalid_crons_json=excluded.invalid_crons_json,
           has_workflow_dispatch=excluded.has_workflow_dispatch,
           required_inputs_missing_default_json=excluded.required_inputs_missing_default_json,
           event_branch_mismatch_jobs_json=excluded.event_branch_mismatch_jobs_json,
           has_concurrency=excluded.has_concurrency,
           concurrency_group=excluded.concurrency_group,
           cancel_in_progress=excluded.cancel_in_progress,
           concurrency_queue=excluded.concurrency_queue,
           has_schedule_guard=excluded.has_schedule_guard,
           parse_error=excluded.parse_error,
           last_seen_sha=excluded.last_seen_sha,
           updated_at=excluded.updated_at`,
        repositoryId,
        wf.workflow_path,
        wf.workflow_basename,
        wf.workflow_name,
        JSON.stringify(wf.crons),
        JSON.stringify(wf.invalid_crons),
        Number(wf.has_workflow_dispatch),
        JSON.stringify(wf.required_inputs_missing_default),
        JSON.stringify(wf.event_branch_mismatch_jobs),
        Number(wf.has_concurrency),
        wf.concurrency_group,
        wf.cancel_in_progress,
        wf.concurrency_queue,
        Number(wf.has_schedule_guard),
        wf.parse_error,
        nowMs,
        commitSha,
        nowIso,
      );
    }
  });
}

/**
 * Whether GitHub reports the workflow as not active (`disabled_manually`, `disabled_inactivity`, `disabled_fork`, ...):
 * GitHub then runs neither its schedule nor a workflow_dispatch of it. An unknown state (null) is not inactive.
 */
export const workflowInactiveOnGitHub = (state: unknown): boolean => typeof state === 'string' && state !== '' && state !== 'active';

/**
 * Records the states GitHub reports for a repository's scheduled workflows, keyed by lower-cased workflow path. With
 * `complete` (GitHub's whole list) a stored workflow missing from it goes back to unknown. A workflow that turns active
 * after GitHub reported another state is re-armed from `nowMs`: the cycles it missed meanwhile are never dispatched.
 */
export async function saveWorkflowGitHubStates(
  store: Store,
  repositoryId: string,
  states: ReadonlyMap<string, WorkflowGitHubState>,
  nowMs: number,
  complete: boolean,
): Promise<void> {
  const paths = [...states.keys()];
  const values = [...states.values()];
  await store.pg.sql`UPDATE actions_schedule_guard_workflows w SET
      github_enabled_at_ms = CASE WHEN s.state = 'active' AND w.github_state <> 'active' THEN ${nowMs}::bigint ELSE w.github_enabled_at_ms END,
      github_state = s.state,
      github_state_at = s.at
    FROM (SELECT o.workflow_path, t.state, t.at FROM actions_schedule_guard_workflows o
      LEFT JOIN unnest(${paths}::text[], ${values.map(v => v.state)}::text[], ${values.map(v => v.updated_at)}::timestamptz[]) AS t(path, state, at)
        ON t.path = lower(o.workflow_path)
      WHERE o.repository_id = ${repositoryId} AND (${complete}::boolean OR t.path IS NOT NULL)) s
    WHERE w.repository_id = ${repositoryId} AND w.workflow_path = s.workflow_path`;
}

/** `2026-12-15 03:10 UTC`: a time in a readiness reason, which the console shows as plain text. */
const utcMinute = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

const jsonObject = (raw: unknown): Record<string, unknown> | null =>
  raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
const stringList = (raw: unknown): string[] => Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];

async function readCachedInstallationGrants(store: Store, repositoryId: string): Promise<{
  accountType: string | null;
  actionsPermission: string | null;
  contentsPermission: string | null;
  workflowRunWebhook: boolean | null;
  pushWebhook: boolean | null;
}> {
  // The account, the repository's listing and its installation, from PostgreSQL in one read.
  const [row] = await store.pg.sql`SELECT a.type, i.repository_id IS NOT NULL AS listed, i.permissions, i.events,
      g.found IS NOT NULL AS installed, g.permissions AS installation_permissions, g.events AS installation_events
    FROM repositories r LEFT JOIN accounts a ON a.id = r.account_id
    LEFT JOIN installed_repositories i ON i.account_id = r.account_id AND i.repository_id = r.id
    LEFT JOIN LATERAL (SELECT true AS found, permissions, events FROM github_installations
      WHERE account_id = r.account_id AND installation_id = i.installation_id ORDER BY ref LIMIT 1) g ON true
    WHERE r.id = ${repositoryId}`;
  const accountType = row?.type ? String(row.type) : null;
  let perms: Record<string, unknown> | null = null;
  let events: string[] | null = null;
  if (row?.listed) {
    perms = jsonObject(row.permissions);
    if (row.events) events = stringList(row.events);
    if (row.installed) {
      const giPerms = jsonObject(row.installation_permissions);
      if (giPerms && Object.keys(giPerms).length) perms = giPerms;
      if (stringList(row.installation_events).length) events = stringList(row.installation_events);
    }
  }

  if (accountType === 'bot_account') {
    if (!perms) {
      return { accountType, actionsPermission: null, contentsPermission: null, workflowRunWebhook: null, pushWebhook: null };
    }
    const canWrite = perms.admin === true || perms.maintain === true || perms.push === true;
    const canRead = canWrite || perms.pull === true || perms.triage === true;
    return {
      accountType,
      actionsPermission: canWrite ? 'write' : canRead ? 'read' : 'none',
      contentsPermission: canWrite ? 'write' : canRead ? 'read' : 'none',
      workflowRunWebhook: null,
      pushWebhook: null,
    };
  }

  return {
    accountType,
    actionsPermission: typeof perms?.actions === 'string' ? perms.actions : perms && Object.keys(perms).length ? 'none' : null,
    contentsPermission: typeof perms?.contents === 'string' ? perms.contents : perms && Object.keys(perms).length ? 'none' : null,
    workflowRunWebhook: events ? events.includes('workflow_run') : null,
    pushWebhook: events ? events.includes('push') : null,
  };
}

export async function computeScheduleGuardPreflight(store: Store, repositoryId: string): Promise<ActionsScheduleGuardPreflight> {
  const repo = store.directory.project(repositoryId);
  const policy = await readPolicy(store, repositoryId);
  const settings = await getActionsScheduleGuardSettings(store, repositoryId);
  const state = await oldSql(store.pg).get('SELECT * FROM actions_schedule_guard_state WHERE repository_id=?', repositoryId) as
    ActionsScheduleGuardStateRow | undefined;

  const projectEnabled = Boolean(policy?.enabled);
  const ceiling = projectCeiling(store, repositoryId, policy);
  const ceilingOk = covers(ceiling, ACTIONS_SCHEDULE_GUARD_REQUIRED_CEILING);
  const installationDenied = repo ? await installationExecutionDenied(store, repo.account_id, repositoryId) : true;
  const cached = repo
    ? await readCachedInstallationGrants(store, repositoryId)
    : { accountType: null, actionsPermission: null, contentsPermission: null, workflowRunWebhook: null, pushWebhook: null };

  const accountType = state?.account_type ?? cached.accountType;
  const actionsPermission = state?.actions_permission ?? cached.actionsPermission;
  const contentsPermission = state?.contents_permission ?? cached.contentsPermission;
  const workflowRunWebhookOk = state?.has_workflow_run_webhook != null
    ? Boolean(state.has_workflow_run_webhook)
    : cached.workflowRunWebhook;
  const pushWebhookOk = state?.has_push_webhook != null
    ? Boolean(state.has_push_webhook)
    : cached.pushWebhook;

  const actionsWriteOk = actionsPermission === null
    ? null
    : actionsPermission === 'write' || actionsPermission === 'admin';
  const contentsReadOk = contentsPermission === null
    ? null
    : ['read', 'write', 'admin'].includes(contentsPermission);

  const blockers: Array<{ code: string; message: string }> = [];
  const warnings: Array<{ code: string; message: string }> = [];

  if (!projectEnabled) {
    blockers.push({ code: 'project_disabled', message: '项目当前未启用，定时 Actions 延迟兜底已暂停。' });
  }
  if (!settings.enabled) {
    blockers.push({ code: 'guard_disabled', message: '项目已关闭定时 Actions 延迟兜底总开关。' });
  }
  if (!ceilingOk) {
    blockers.push({
      code: 'capability_ceiling_insufficient',
      message: `项目权限上限当前为「${ceiling}」，确定性补触发/安全取消至少需要「可提 Issue」（issue）档位（无需拉高到「可开 PR」develop）。`,
    });
  }
  if (installationDenied) {
    blockers.push({
      code: 'installation_unavailable',
      message: 'GitHub App 安装当前不可用、已暂停或待同步范围，暂不执行自动补触发。',
    });
  }
  if (actionsWriteOk === false) {
    blockers.push({
      code: 'actions_write_missing',
      message: `当前 GitHub 凭据缺少 Actions 写权限（actions: write，当前为 ${actionsPermission || 'none'}），无法调用 workflow_dispatch 补触发或取消迟到重复 run。`,
    });
  } else if (actionsWriteOk === null && accountType === 'github_app') {
    warnings.push({
      code: 'actions_permission_pending',
      message: '尚未同步到 GitHub App 的 actions 权限快照；首次扫描或同步安装后将自动核验 actions: write。',
    });
  }
  if (contentsReadOk === false) {
    blockers.push({
      code: 'contents_read_missing',
      message: '缺少仓库 Contents 只读权限（contents: read），无法扫描默认分支的 .github/workflows/*.yml。',
    });
  }
  if (accountType === 'github_app' && workflowRunWebhookOk === false) {
    warnings.push({
      code: 'workflow_run_webhook_missing',
      message: 'GitHub App 尚未订阅 workflow_run 事件：补触发仍可通过定时巡检工作，但迟到重复 schedule 的实时自动取消会退化为低频巡检。',
    });
  }
  if (accountType === 'github_app' && pushWebhookOk === false) {
    warnings.push({
      code: 'push_webhook_missing',
      message: 'GitHub App 尚未订阅 push 事件：默认分支修改 .github/workflows/ 后将依赖周期巡检（或手动点击「立即扫描」）刷新。',
    });
  }
  if (state?.last_error) {
    warnings.push({
      code: 'last_scan_error',
      message: `最近一次巡检/扫描遇到异常（${state.last_error}），将在下次巡检自动重试。`,
    });
  }

  const readyForDispatch = projectEnabled
    && settings.enabled
    && ceilingOk
    && !installationDenied
    && actionsWriteOk !== false
    && contentsReadOk !== false;
  const readyForCancel = readyForDispatch && settings.cancel_late_duplicate;

  return {
    project_enabled: projectEnabled,
    guard_enabled: settings.enabled,
    capability_ceiling: ceiling,
    required_ceiling: ACTIONS_SCHEDULE_GUARD_REQUIRED_CEILING,
    ceiling_ok: ceilingOk,
    account_type: accountType,
    installation_denied: installationDenied,
    actions_write_ok: actionsWriteOk,
    actions_permission: actionsPermission,
    contents_read_ok: contentsReadOk,
    contents_permission: contentsPermission,
    workflow_run_webhook_ok: workflowRunWebhookOk,
    push_webhook_ok: pushWebhookOk,
    ready_for_dispatch: readyForDispatch,
    ready_for_cancel: readyForCancel,
    blockers,
    warnings,
  };
}

export function formatDispatchRecord(row: Row): GuardDispatchRecordView {
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    workflow_path: String(row.workflow_path),
    workflow_basename: String(row.workflow_basename),
    default_branch: String(row.default_branch),
    cycle_key: String(row.cycle_key),
    cycle_at: new Date(Number(row.cycle_at_ms)).toISOString(),
    next_cycle_at: new Date(Number(row.next_cycle_at_ms)).toISOString(),
    grace_minutes: Number(row.grace_minutes),
    state: String(row.state) as GuardDispatchState,
    reason: row.reason ? String(row.reason) : null,
    bot_dispatch_id: row.bot_dispatch_id ? String(row.bot_dispatch_id) : null,
    dispatch_run_id: row.dispatch_run_id != null ? Number(row.dispatch_run_id) : null,
    dispatch_html_url: row.dispatch_html_url ? String(row.dispatch_html_url) : null,
    observed_run_id: row.observed_run_id != null ? Number(row.observed_run_id) : null,
    dispatched_at: row.dispatched_at ? String(row.dispatched_at) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function formatCancelRecord(row: Row): GuardCancelRecordView {
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    dispatch_id: String(row.dispatch_id),
    workflow_path: String(row.workflow_path),
    cycle_key: String(row.cycle_key),
    late_run_id: Number(row.late_run_id),
    late_run_created_at: String(row.late_run_created_at),
    late_run_html_url: row.late_run_html_url ? String(row.late_run_html_url) : null,
    dispatch_run_id: row.dispatch_run_id != null ? Number(row.dispatch_run_id) : null,
    dispatch_run_status: row.dispatch_run_status ? String(row.dispatch_run_status) : null,
    dispatch_run_conclusion: row.dispatch_run_conclusion ? String(row.dispatch_run_conclusion) : null,
    decision: String(row.decision) as GuardCancelDecision,
    detail: row.detail ? String(row.detail) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export async function buildActionsScheduleGuardView(
  store: Store,
  repositoryId: string,
  revision: string,
  options: { limit?: number; nowMs?: number } = {},
) {
  const nowMs = options.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(100, options.limit ?? 20));
  const db = oldSql(store.pg);
  const settings = await getActionsScheduleGuardSettings(store, repositoryId);
  const preflight = await computeScheduleGuardPreflight(store, repositoryId);
  const state = await db.get('SELECT * FROM actions_schedule_guard_state WHERE repository_id=?', repositoryId) as
    ActionsScheduleGuardStateRow | undefined;

  const excludedSet = new Set(settings.excluded_workflows.map(w => w.toLowerCase()));
  // COLLATE "C": SQLite ordered the paths by their bytes.
  const workflowRows = await db.all(
    'SELECT * FROM actions_schedule_guard_workflows WHERE repository_id=? ORDER BY workflow_path COLLATE "C" ASC',
    repositoryId,
  );

  const latestByWorkflow = new Map<string, GuardDispatchRecordView>();
  for (const row of await db.all(
    'SELECT * FROM actions_schedule_guard_dispatches WHERE repository_id=? ORDER BY cycle_at_ms DESC, created_at DESC LIMIT 200',
    repositoryId,
  )) {
    const wfKey = String(row.workflow_path).toLowerCase();
    if (!latestByWorkflow.has(wfKey)) latestByWorkflow.set(wfKey, formatDispatchRecord(row));
  }

  const workflows: GuardWorkflowView[] = workflowRows.map(row => {
    const wfPath = String(row.workflow_path);
    const crons = parseJsonStringArray(row.crons_json);
    const invalidCrons = parseJsonStringArray(row.invalid_crons_json);
    const hasDispatch = Boolean(row.has_workflow_dispatch);
    const missingRequired = parseJsonStringArray(row.required_inputs_missing_default_json);
    const eventBranchMismatchJobs = parseEventBranchMismatchJobsJson(row.event_branch_mismatch_jobs_json);
    const hasConcurrency = Boolean(row.has_concurrency);
    const cancelInProgress = (String(row.cancel_in_progress || 'unset') as CancelInProgressMode);
    const concurrencyQueue = (String(row.concurrency_queue || 'unset') as ConcurrencyQueueMode);
    const hasScheduleGuard = Boolean(row.has_schedule_guard);
    const parseError = row.parse_error ? String(row.parse_error) : null;
    const excluded = excludedSet.has(wfPath.toLowerCase());
    const githubState = row.github_state ? String(row.github_state) : null;
    const githubStateAt = row.github_state_at ? new Date(String(row.github_state_at)).toISOString() : null;

    let readiness: GuardWorkflowReadiness;
    let readinessReason: string;
    if (excluded) {
      readiness = 'excluded';
      readinessReason = '已在项目黑名单中排除，不执行自动补触发与迟到取消。';
    } else if (workflowInactiveOnGitHub(githubState)) {
      readiness = 'github_disabled';
      readinessReason = `GitHub 上已停用（${githubState}${githubStateAt ? `，${utcMinute(githubStateAt)} 起` : ''}）：`
        + 'GitHub 不运行已停用 workflow 的 schedule，也不接受它的 workflow_dispatch，因此不补触发；在 GitHub 上重新启用后，下次扫描自动恢复托管。';
    } else if (parseError) {
      readiness = 'invalid_yaml';
      readinessReason = `YAML 解析失败：${parseError}`;
    } else if (!crons.length) {
      readiness = 'invalid_cron';
      readinessReason = `未找到可解析的 UTC Cron（${invalidCrons.join(', ') || '无'}）。`;
    } else if (!hasDispatch) {
      readiness = 'missing_workflow_dispatch';
      readinessReason = '未声明 on.workflow_dispatch，无法由控制面补触发。';
    } else if (missingRequired.length) {
      readiness = 'required_inputs_missing_default';
      readinessReason = `存在无默认值的必填 workflow_dispatch inputs：${missingRequired.join('、')}（已跳过避免 422）。`;
    } else if (eventBranchMismatchJobs.length) {
      readiness = 'event_branch_mismatch';
      readinessReason = `schedule 与无参 workflow_dispatch 会触发不同 job（${formatEventBranchMismatchJobs(eventBranchMismatchJobs)}），已自动跳过补触发与迟到取消以防误触发。`;
    } else if (!preflight.ready_for_dispatch) {
      readiness = 'blocked_by_project_preflight';
      readinessReason = preflight.blockers[0]?.message || '项目前置条件未满足，暂不补触发。';
    } else {
      readiness = 'ready';
      readinessReason = `已纳管：超过 ${settings.grace_minutes} 分钟未触发时自动补触发。`;
    }

    const recommendations = buildWorkflowRecommendations({
      parse_error: parseError,
      crons,
      invalid_crons: invalidCrons,
      has_workflow_dispatch: hasDispatch,
      required_inputs_missing_default: missingRequired,
      event_branch_mismatch_jobs: eventBranchMismatchJobs,
      has_concurrency: hasConcurrency,
      cancel_in_progress: cancelInProgress,
      concurrency_queue: concurrencyQueue,
      has_schedule_guard: hasScheduleGuard,
    });
    const nextAt = crons.length ? nextWorkflowCycleAt(crons, nowMs) : null;

    return {
      workflow_path: wfPath,
      workflow_basename: String(row.workflow_basename),
      workflow_name: String(row.workflow_name),
      crons,
      invalid_crons: invalidCrons,
      has_workflow_dispatch: hasDispatch,
      required_inputs_missing_default: missingRequired,
      event_branch_mismatch_jobs: eventBranchMismatchJobs,
      has_concurrency: hasConcurrency,
      concurrency_group: row.concurrency_group ? String(row.concurrency_group) : null,
      cancel_in_progress: cancelInProgress,
      concurrency_queue: concurrencyQueue,
      has_schedule_guard: hasScheduleGuard,
      parse_error: parseError,
      excluded,
      github_state: githubState,
      github_state_at: githubStateAt,
      readiness,
      readiness_reason: readinessReason,
      recommendations,
      next_cycle_at: nextAt !== null ? new Date(nextAt).toISOString() : null,
      first_seen_at: new Date(Number(row.first_seen_at_ms)).toISOString(),
      updated_at: String(row.updated_at),
      latest_dispatch: latestByWorkflow.get(wfPath.toLowerCase()) ?? null,
    };
  });

  const dispatches = (await db.all(
    'SELECT * FROM actions_schedule_guard_dispatches WHERE repository_id=? ORDER BY cycle_at_ms DESC, created_at DESC LIMIT ?',
    repositoryId,
    limit,
  )).map(formatDispatchRecord);
  const cancels = (await db.all(
    'SELECT * FROM actions_schedule_guard_cancels WHERE repository_id=? ORDER BY created_at DESC LIMIT ?',
    repositoryId,
    limit,
  )).map(formatCancelRecord);

  return {
    project_id: repositoryId,
    revision,
    settings,
    preflight,
    scan: {
      default_branch: state?.default_branch ?? null,
      last_scanned_sha: state?.last_scanned_sha ?? null,
      last_scanned_at: state && Number(state.last_scanned_at_ms) > 0 ? new Date(Number(state.last_scanned_at_ms)).toISOString() : null,
      scan_needed: state ? Boolean(state.scan_needed) : true,
      last_error: state?.last_error ?? null,
    },
    summary: {
      total_workflows: workflows.length,
      ready_workflows: workflows.filter(w => w.readiness === 'ready').length,
      excluded_workflows: workflows.filter(w => w.readiness === 'excluded').length,
      github_disabled_workflows: workflows.filter(w => w.readiness === 'github_disabled').length,
      ineligible_workflows: workflows.filter(w => !['ready', 'excluded', 'github_disabled'].includes(w.readiness)).length,
      warnings_count: workflows.reduce((sum, w) => sum + w.recommendations.filter(r => r.severity === 'warn').length, 0),
    },
    workflows,
    dispatches,
    cancels,
  };
}

export async function pruneScheduleGuardHistory(store: Store, repositoryId: string, nowMs = Date.now()): Promise<void> {
  const minKeepAgeMs = nowMs - 7 * 86_400_000;
  const db = oldSql(store.pg);
  await db.run(
    `DELETE FROM actions_schedule_guard_dispatches
     WHERE repository_id=? AND next_cycle_at_ms < ?
       AND id NOT IN (
         SELECT id FROM actions_schedule_guard_dispatches
         WHERE repository_id=?
         ORDER BY cycle_at_ms DESC, created_at DESC
         LIMIT ?
       )`,
    repositoryId,
    minKeepAgeMs,
    repositoryId,
    ACTIONS_SCHEDULE_GUARD_DEFAULTS.max_dispatches_retained,
  );
  await db.run(
    `DELETE FROM actions_schedule_guard_cancels
     WHERE repository_id=? AND decision <> 'pending'
       AND id NOT IN (
         SELECT id FROM actions_schedule_guard_cancels
         WHERE repository_id=?
         ORDER BY created_at DESC
         LIMIT ?
       )`,
    repositoryId,
    repositoryId,
    ACTIONS_SCHEDULE_GUARD_DEFAULTS.max_cancels_retained,
  );
}

function pushTouchesWorkflows(payload: any): boolean {
  const commits = Array.isArray(payload?.commits) ? payload.commits : null;
  // GitHub caps webhook commits at 20 and omits commits on some force-pushes; rescan when uncertain.
  if (!commits || commits.length === 0 || commits.length >= 20) return true;
  for (const commit of commits) {
    for (const bucket of [commit?.added, commit?.modified, commit?.removed]) {
      if (!Array.isArray(bucket)) continue;
      for (const filePath of bucket) {
        if (typeof filePath === 'string' && filePath.toLowerCase().startsWith('.github/workflows/')) {
          return true;
        }
      }
    }
  }
  return false;
}

async function resolveWebhookWorkflowPath(store: Store, repositoryId: string, payload: any): Promise<string | null> {
  const rawPath = payload?.workflow?.path || payload?.workflow_run?.path;
  const direct = normalizeGuardWorkflowPath(rawPath);
  if (direct) return direct;
  const name = typeof payload?.workflow?.name === 'string'
    ? payload.workflow.name.trim()
    : typeof payload?.workflow_run?.name === 'string'
      ? payload.workflow_run.name.trim()
      : '';
  if (!name) return null;
  const matches = await oldSql(store.pg).all(
    'SELECT workflow_path FROM actions_schedule_guard_workflows WHERE repository_id=? AND lower(workflow_name)=lower(?)',
    repositoryId,
    name,
  );
  return matches.length === 1 ? String(matches[0]!.workflow_path) : null;
}

export interface ScheduleGuardFallbackMatch {
  dispatch_id: string;
  workflow_path: string;
  cycle_key: string;
  cycle_at_ms: number;
  dispatched_at: string | null;
}

/**
 * Looks up whether a GitHub Actions `run_id` belongs to a deterministic delayed-schedule fallback
 * run dispatched by `ActionsScheduleGuard`. Used by event triggers so fallback runs are treated
 * as scheduled cycle runs (never blocked by `exclude_bot_dispatched` and compatible with
 * `trigger_events: ["schedule"]`).
 */
export async function findScheduleGuardFallbackByRunId(
  store: Store,
  repositoryId: string,
  runId: number | null,
): Promise<ScheduleGuardFallbackMatch | null> {
  if (runId === null || !Number.isSafeInteger(runId) || runId < 1) return null;
  // NULLS LAST: SQLite sorted a dispatch without a time last.
  const row = await oldSql(store.pg).get(
    `SELECT id, workflow_path, cycle_key, cycle_at_ms, dispatched_at
       FROM actions_schedule_guard_dispatches
      WHERE repository_id=?
        AND dispatch_run_id=?
        AND state IN ('inflight','dispatched','unknown')
      ORDER BY dispatched_at_ms DESC NULLS LAST
      LIMIT 1`,
    repositoryId,
    runId,
  );
  if (!row) return null;
  return {
    dispatch_id: String(row.id),
    workflow_path: String(row.workflow_path),
    cycle_key: String(row.cycle_key),
    cycle_at_ms: Number(row.cycle_at_ms),
    dispatched_at: row.dispatched_at ? String(row.dispatched_at) : null,
  };
}

/**
 * Phase-B webhook handler run by `processWebhookDelivery` before the delivery's own transaction.
 * Never performs outbound HTTP: marks default-branch workflow rescans, records observed `schedule` runs,
 * backfills `dispatch_run_id`, and enqueues pending late-duplicate cancel evaluations for async processing.
 * Its rows are keyed by run and cycle, so a retried delivery writes nothing twice.
 */
export async function scheduleGuardWebhook(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  nowMs = Date.now(),
  options: { policy?: Row | null } = {},
): Promise<{ wake: boolean }> {
  if (event !== 'push' && event !== 'workflow_run') return { wake: false };
  const p = payload as any;
  if (event === 'workflow_run') {
    const run = p?.workflow_run;
    const runId = Number(run?.id);
    const headBranch = typeof run?.head_branch === 'string' ? run.head_branch.trim() : '';
    const triggerEvent = typeof run?.event === 'string' ? run.event.toLowerCase() : '';
    if (!Number.isSafeInteger(runId) || runId < 1 || !headBranch || (triggerEvent !== 'schedule' && triggerEvent !== 'workflow_dispatch')) {
      return { wake: false };
    }
  } else if (typeof p?.ref !== 'string' || !p.ref.startsWith('refs/heads/') || !pushTouchesWorkflows(p)) {
    return { wake: false };
  }

  const policy = options.policy !== undefined ? options.policy : await readPolicy(store, repositoryId);
  if (!policy?.enabled) return { wake: false };

  const db = oldSql(store.pg);
  const state = await db.get('SELECT default_branch FROM actions_schedule_guard_state WHERE repository_id=?', repositoryId);
  const payloadDefaultBranch = typeof p?.repository?.default_branch === 'string' && p.repository.default_branch.trim()
    ? p.repository.default_branch.trim()
    : null;
  const defaultBranch = payloadDefaultBranch || (state?.default_branch ? String(state.default_branch) : null);

  if (event === 'push') {
    const ref = typeof p?.ref === 'string' ? p.ref : '';
    if (!defaultBranch || ref !== `refs/heads/${defaultBranch}`) return { wake: false };
    if (!pushTouchesWorkflows(p)) return { wake: false };
    await requestScheduleGuardScan(store, repositoryId, nowMs, false);
    return { wake: true };
  }

  if (event !== 'workflow_run') return { wake: false };
  const run = p?.workflow_run;
  const runId = Number(run?.id);
  if (!Number.isSafeInteger(runId) || runId < 1) return { wake: false };
  const headBranch = typeof run?.head_branch === 'string' ? run.head_branch.trim() : '';
  if (!headBranch || (defaultBranch && headBranch !== defaultBranch)) return { wake: false };

  const triggerEvent = typeof run?.event === 'string' ? run.event.toLowerCase() : '';
  if (triggerEvent !== 'schedule' && triggerEvent !== 'workflow_dispatch') return { wake: false };

  const workflowPath = await resolveWebhookWorkflowPath(store, repositoryId, p);
  if (!workflowPath) return { wake: false };

  const createdStr = typeof run?.created_at === 'string' ? run.created_at : '';
  const runCreatedMs = createdStr && Number.isFinite(Date.parse(createdStr)) ? Date.parse(createdStr) : nowMs;
  const htmlUrl = typeof run?.html_url === 'string' && /^https:\/\//.test(run.html_url) ? run.html_url : null;
  const nowIso = new Date(nowMs).toISOString();

  // Backfill dispatch_run_id when GitHub previously answered 204 without workflow_run_id.
  if (triggerEvent === 'workflow_dispatch') {
    // ILIKE: SQLite's LIKE ignored the case of ASCII letters.
    const claimedByOtherDispatch = Boolean(await db.get(
      `SELECT 1 FROM bot_workflow_dispatches
        WHERE repository_id=? AND run_id=?
          AND source <> 'schedule_guard' AND dispatch_key NOT ILIKE 'schedule_guard:%'
        LIMIT 1`,
      repositoryId,
      runId,
    ));
    if (claimedByOtherDispatch) {
      return { wake: false };
    }
    // The bot's actor id is known once GitHub reported it (null until then: no comparison).
    const botActorId = (await resolveBotIdentity(store, repositoryId)).bot_actor_id;
    const webhookActorId = run?.triggering_actor?.id ?? run?.actor?.id ?? p?.sender?.id ?? null;
    if (botActorId && webhookActorId != null && String(botActorId) !== String(webhookActorId)) {
      return { wake: false };
    }
    const unmatched = await db.get(
      `SELECT id, bot_dispatch_id FROM actions_schedule_guard_dispatches
       WHERE repository_id=?
         AND lower(workflow_path)=lower(?)
         AND default_branch=?
         AND dispatch_run_id IS NULL
         AND state IN ('inflight','dispatched','unknown')
         AND dispatched_at_ms BETWEEN ? AND ?
       ORDER BY dispatched_at_ms DESC LIMIT 1`,
      repositoryId,
      workflowPath,
      headBranch,
      runCreatedMs - 10 * 60_000,
      runCreatedMs + 60_000,
    );
    if (unmatched) {
      // The run goes to the dispatch only if no other delivery's run took it meanwhile, and to its bot record with it.
      await store.pg.transaction(async () => {
        const claimed = await db.run(
          `UPDATE actions_schedule_guard_dispatches
           SET dispatch_run_id=?, dispatch_html_url=COALESCE(dispatch_html_url, ?),
               state=CASE WHEN state='unknown' THEN 'dispatched' ELSE state END,
               updated_at=?
           WHERE id=? AND dispatch_run_id IS NULL`,
          runId,
          htmlUrl,
          nowIso,
          String(unmatched.id),
        );
        if (claimed.changes && unmatched.bot_dispatch_id) {
          await db.run(
            'UPDATE bot_workflow_dispatches SET run_id=?, html_url=COALESCE(html_url, ?), updated_at=? WHERE id=? AND run_id IS NULL',
            runId,
            htmlUrl,
            nowIso,
            unmatched.bot_dispatch_id,
          );
        }
      });
    }
    return { wake: false };
  }

  // triggerEvent === 'schedule':
  // 1. Check whether this schedule run belongs to a logical cycle [cycleAt, nextCycleAt) that LaunchPad already fallback-dispatched.
  const matchedDispatch = await db.get(
    `SELECT * FROM actions_schedule_guard_dispatches
     WHERE repository_id=?
       AND lower(workflow_path)=lower(?)
       AND default_branch=?
       AND state IN ('inflight','dispatched','unknown')
       AND cycle_at_ms <= ?
       AND next_cycle_at_ms > ?
     ORDER BY cycle_at_ms DESC LIMIT 1`,
    repositoryId,
    workflowPath,
    headBranch,
    runCreatedMs,
    runCreatedMs,
  );
  if (matchedDispatch && Number(matchedDispatch.dispatch_run_id || 0) !== runId) {
    const settings = await getActionsScheduleGuardSettings(store, repositoryId);
    const excluded = settings.excluded_workflows.some(w => w.toLowerCase() === workflowPath.toLowerCase());
    if (excluded) return { wake: false };
    const wfMeta = await db.get(
      'SELECT event_branch_mismatch_jobs_json FROM actions_schedule_guard_workflows WHERE repository_id=? AND lower(workflow_path)=lower(?)',
      repositoryId,
      workflowPath,
    );
    if (wfMeta && parseEventBranchMismatchJobsJson(wfMeta.event_branch_mismatch_jobs_json).length > 0) {
      return { wake: false };
    }

    const runStatus = typeof run?.status === 'string' ? run.status.toLowerCase() : '';
    let initialDecision: GuardCancelDecision = 'pending';
    let initialDetail: string | null = null;
    if (runStatus === 'completed') {
      initialDecision = 'already_completed';
      initialDetail = '迟到的 schedule 运行到达时已完成，无需取消。';
    } else if (!settings.enabled || !settings.cancel_late_duplicate) {
      initialDecision = 'preserved_cancel_disabled';
      initialDetail = '项目已关闭定时兜底或迟到重复自动取消开关，已放行该运行。';
    }

    const cancelId = `asgc_${randomId().slice(0, 16)}`;
    const inserted = await db.run(
      `INSERT INTO actions_schedule_guard_cancels
        (id, repository_id, dispatch_id, workflow_path, cycle_key, late_run_id, late_run_created_at, late_run_html_url,
         dispatch_run_id, decision, detail, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      cancelId,
      repositoryId,
      String(matchedDispatch.id),
      String(matchedDispatch.workflow_path),
      String(matchedDispatch.cycle_key),
      runId,
      new Date(runCreatedMs).toISOString(),
      htmlUrl,
      matchedDispatch.dispatch_run_id ?? null,
      initialDecision,
      initialDetail,
      nowIso,
      nowIso,
    );
    return { wake: initialDecision === 'pending' && Number(inserted.changes) > 0 };
  }

  // 2. Otherwise record this on-time schedule run against its logical cycle so the grace check needs 0 GitHub calls.
  const wfRow = await db.get(
    'SELECT workflow_path, workflow_basename, crons_json FROM actions_schedule_guard_workflows WHERE repository_id=? AND lower(workflow_path)=lower(?)',
    repositoryId,
    workflowPath,
  );
  if (wfRow) {
    const crons = parseJsonStringArray(wfRow.crons_json);
    const cycle = resolveWorkflowCycle(crons, runCreatedMs);
    if (cycle) {
      const settings = await getActionsScheduleGuardSettings(store, repositoryId);
      await db.run(
        `INSERT INTO actions_schedule_guard_dispatches
          (id, repository_id, workflow_path, workflow_basename, default_branch, cycle_key,
           cycle_at_ms, next_cycle_at_ms, grace_minutes, state, reason, observed_run_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'skipped', 'schedule_observed', ?, ?, ?) ON CONFLICT DO NOTHING`,
        `asgd_${randomId().slice(0, 16)}`,
        repositoryId,
        String(wfRow.workflow_path),
        String(wfRow.workflow_basename),
        headBranch,
        cycle.cycleKey,
        cycle.cycleAtMs,
        cycle.nextCycleAtMs,
        settings.grace_minutes,
        runId,
        nowIso,
        nowIso,
      );
    }
  }
  return { wake: false };
}
