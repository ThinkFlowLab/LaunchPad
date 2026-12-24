import { createHash } from 'node:crypto';
import type { Row, Store } from '../storage/database.js';
import {
  authorize,
  createProjectServicePrincipal,
  listEffectiveScopes,
  narrowActor,
  projectServicePrincipal,
  resolvePrincipalActor,
  resolveServiceActor,
  type ActorContext,
} from '../identity/authorization.js';
import { fail, HttpError, object, randomId, type Json } from '../core/security.js';
import { installationExecutionDenied } from '../installations/archive.js';
import { assertHumanBoardAdminActor } from '../public-board/management.js';
import { getBoardTaskDataRule } from '../public-board/task-data.js';
import { validateBoardDataPrefix } from '../public-board/data.js';
import { projectRefusal } from '../tasks/grants.js';
import { validateWorkflowDispatchPolicy } from '../tasks/workflow-dispatch.js';
import { liveRoleConfiguration } from '../roles/definition.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { oldSql } from '../db/old-sql.js';
import { matchesBranchPattern, matchesWorkflowPattern } from '../public-board/extension-triggers.js';
import {
  describeEventSchemas,
  detectScriptDataDependencies,
  dryRunFilterScript,
  fromChannelEventItem,
  fromProjectTriggerFacts,
  resolveCanonicalEventType,
  validateFilterScript,
  EVENT_FILTER_LIMITS,
  type CanonicalEventEnvelope,
  type EventSurface,
} from '../events/index.js';
import {
  EVENT_TRIGGER_ALLOWED_WRITES,
  EVENT_TRIGGER_BOARD_DATA_SOURCES,
  EVENT_TRIGGER_CONCLUSIONS,
  EVENT_TRIGGER_LIMITS,
  EVENT_TRIGGER_MANAGEMENT_COMMANDS,
  EVENT_TRIGGER_MANAGEMENT_COMMAND_SET,
  EVENT_TRIGGER_MANAGEMENT_QUERIES,
  EVENT_TRIGGER_MANAGEMENT_QUERY_SET,
  EVENT_TRIGGER_OVERLAP_POLICIES,
  EVENT_TRIGGER_TARGET_MODES,
  EVENT_TRIGGER_TYPES,
  type EventTriggerAllowedWrite,
  type EventTriggerBoardDataSource,
  type EventTriggerFilters,
  type EventTriggerGuardrails,
  type EventTriggerOverlapPolicy,
  type EventTriggerPreflightWarning,
  type EventTriggerRunRecord,
  type EventTriggerRunStatus,
  type EventTriggerSpec,
  type EventTriggerState,
  type EventTriggerTargetMode,
  type EventTriggerTaskConfig,
  type EventTriggerType,
  type EventTriggerView,
  type EventTriggerWebhookPreflight,
} from './types.js';

export {
  EVENT_TRIGGER_MANAGEMENT_COMMANDS,
  EVENT_TRIGGER_MANAGEMENT_COMMAND_SET,
  EVENT_TRIGGER_MANAGEMENT_QUERIES,
  EVENT_TRIGGER_MANAGEMENT_QUERY_SET,
};

const REQUIRED_SERVICE_CAPABILITIES = ['tasks.read', 'schedules.manage', 'tasks.write'] as const;
const EVENT_TYPE_SET = new Set<string>(EVENT_TRIGGER_TYPES);
const WRITE_SET = new Set<string>(EVENT_TRIGGER_ALLOWED_WRITES);
const CONCLUSION_SET = new Set<string>(EVENT_TRIGGER_CONCLUSIONS);
const BOARD_SOURCE_SET = new Set<string>(EVENT_TRIGGER_BOARD_DATA_SOURCES);
const OVERLAP_SET = new Set<string>(EVENT_TRIGGER_OVERLAP_POLICIES);
const TARGET_MODE_SET = new Set<string>(EVENT_TRIGGER_TARGET_MODES);

const MISSING_SERVICE_IDENTITY_MSG =
  'actor_id is not a service identity of this project. For a new event trigger pass actor_id "auto" to reuse or create the project service identity.';

function stableHash(value: unknown): string {
  const norm = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(norm)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, val]) => [k, norm(val)]))
        : v;
  return createHash('sha256').update(JSON.stringify(norm(value))).digest('hex').slice(0, 32);
}

function validateTriggerName(raw: unknown, field = 'name'): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_event_trigger_name', field);
  const name = raw.trim();
  if (!name || name.length > EVENT_TRIGGER_LIMITS.max_name_length || /[\x00-\x1f\x7f]/.test(name)) {
    return fail(400, 'invalid_event_trigger_name', field);
  }
  return name;
}

function validateOptionalPattern(raw: unknown, maxLen: number, field: string, allowWildcard = true): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') return fail(400, 'invalid_event_trigger_filters', field);
  let val = raw.trim();
  if (field === 'filters.branch' && val.startsWith('refs/heads/')) val = val.slice('refs/heads/'.length);
  if (!val) return undefined;
  if (val.length > maxLen || /[\x00-\x1f\x7f\\]/.test(val) || (!allowWildcard && val.includes('*'))) {
    return fail(400, 'invalid_event_trigger_filters', field);
  }
  return val;
}

function validateFilters(event: EventTriggerType, raw: unknown): EventTriggerFilters {
  const input: Record<string, any> = raw === undefined || raw === null ? {} : object(raw);
  const allowedKeys = event === 'workflow_run'
    ? ['action', 'workflow', 'branch', 'conclusions', 'trigger_events']
    : event === 'workflow_job'
      ? ['action', 'workflow', 'job_name', 'branch', 'conclusions']
      : ['path_prefix', 'rule_ids', 'sources'];
  for (const key of Object.keys(input)) {
    if (!allowedKeys.includes(key)) {
      fail(400, 'invalid_event_trigger_filters', `filters.${key}`);
    }
  }

  const out: EventTriggerFilters = {};
  if (event === 'workflow_run' || event === 'workflow_job') {
    if (input.action !== undefined && input.action !== null && input.action !== '' && input.action !== 'completed') {
      fail(400, 'invalid_event_trigger_filters', 'filters.action');
    }
    out.action = 'completed';

    const workflow = validateOptionalPattern(input.workflow, EVENT_TRIGGER_LIMITS.max_workflow_length, 'filters.workflow', false);
    if (workflow) out.workflow = workflow;

    const branch = validateOptionalPattern(input.branch, EVENT_TRIGGER_LIMITS.max_branch_length, 'filters.branch', true);
    if (branch) out.branch = branch;

    if (event === 'workflow_job') {
      const jobName = validateOptionalPattern(input.job_name, EVENT_TRIGGER_LIMITS.max_job_name_length, 'filters.job_name', true);
      if (jobName) out.job_name = jobName;
    }

    if (input.conclusions !== undefined && input.conclusions !== null) {
      if (!Array.isArray(input.conclusions) || input.conclusions.length > EVENT_TRIGGER_CONCLUSIONS.length) {
        fail(400, 'invalid_event_trigger_filters', 'filters.conclusions');
      }
      if (input.conclusions.length > 0) {
        const seen = new Set<string>();
        const list: string[] = [];
        for (let i = 0; i < input.conclusions.length; i++) {
          const val = typeof input.conclusions[i] === 'string' ? input.conclusions[i].trim().toLowerCase() : '';
          if (!CONCLUSION_SET.has(val)) fail(400, 'invalid_event_trigger_filters', `filters.conclusions[${i}]`);
          if (!seen.has(val)) {
            seen.add(val);
            list.push(val);
          }
        }
        out.conclusions = list;
      }
    }

    if (event === 'workflow_run' && input.trigger_events !== undefined && input.trigger_events !== null) {
      if (!Array.isArray(input.trigger_events) || input.trigger_events.length > 16) {
        fail(400, 'invalid_event_trigger_filters', 'filters.trigger_events');
      }
      if (input.trigger_events.length > 0) {
        const seen = new Set<string>();
        const list: string[] = [];
        for (let i = 0; i < input.trigger_events.length; i++) {
          const val = typeof input.trigger_events[i] === 'string' ? input.trigger_events[i].trim().toLowerCase() : '';
          if (!val || !/^[a-z][a-z0-9_]{1,63}$/.test(val)) {
            fail(400, 'invalid_event_trigger_filters', `filters.trigger_events[${i}]`);
          }
          if (!seen.has(val)) {
            seen.add(val);
            list.push(val);
          }
        }
        out.trigger_events = list;
      }
    }
    return out;
  }

  // board_data.uploaded
  if (input.path_prefix !== undefined && input.path_prefix !== null && input.path_prefix !== '') {
    const prefix = validateBoardDataPrefix(input.path_prefix, 'filters.path_prefix');
    if (prefix) out.path_prefix = prefix;
  }
  if (input.rule_ids !== undefined && input.rule_ids !== null) {
    if (!Array.isArray(input.rule_ids) || input.rule_ids.length > 20) {
      fail(400, 'invalid_event_trigger_filters', 'filters.rule_ids');
    }
    if (input.rule_ids.length > 0) {
      const seen = new Set<string>();
      const list: string[] = [];
      for (let i = 0; i < input.rule_ids.length; i++) {
        const val = typeof input.rule_ids[i] === 'string' ? input.rule_ids[i].trim() : '';
        if (!val || val.length > 120 || /[\x00-\x1f\x7f]/.test(val)) {
          fail(400, 'invalid_event_trigger_filters', `filters.rule_ids[${i}]`);
        }
        if (!seen.has(val)) {
          seen.add(val);
          list.push(val);
        }
      }
      out.rule_ids = list;
    }
  }
  if (input.sources !== undefined && input.sources !== null) {
    if (!Array.isArray(input.sources) || input.sources.length === 0 || input.sources.length > EVENT_TRIGGER_BOARD_DATA_SOURCES.length) {
      fail(400, 'invalid_event_trigger_filters', 'filters.sources');
    }
    const seen = new Set<EventTriggerBoardDataSource>();
    const list: EventTriggerBoardDataSource[] = [];
    for (let i = 0; i < input.sources.length; i++) {
      const val = typeof input.sources[i] === 'string' ? input.sources[i].trim().toLowerCase() : '';
      if (!BOARD_SOURCE_SET.has(val)) fail(400, 'invalid_event_trigger_filters', `filters.sources[${i}]`);
      const typed = val as EventTriggerBoardDataSource;
      if (!seen.has(typed)) {
        seen.add(typed);
        list.push(typed);
      }
    }
    out.sources = list;
  } else {
    // Default to OIDC uploads only so AI task writes never cause self-recursion unless explicitly opted in.
    out.sources = ['oidc'];
  }
  return out;
}

function validateGuardrails(raw: unknown): EventTriggerGuardrails {
  const input: Record<string, any> = raw === undefined || raw === null ? {} : object(raw);
  for (const key of Object.keys(input)) {
    if (!['exclude_bot_dispatched', 'cooldown_ms', 'max_runs_per_day', 'concurrency', 'overlap_policy'].includes(key)) {
      fail(400, 'invalid_event_trigger_guardrails', `guardrails.${key}`);
    }
  }
  const excludeBotDispatched = input.exclude_bot_dispatched === undefined ? true : Boolean(input.exclude_bot_dispatched);
  const cooldownMs = input.cooldown_ms === undefined
    ? EVENT_TRIGGER_LIMITS.default_cooldown_ms
    : Number(input.cooldown_ms);
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > EVENT_TRIGGER_LIMITS.max_cooldown_ms) {
    fail(400, 'invalid_event_trigger_guardrails', 'guardrails.cooldown_ms');
  }
  const maxRunsPerDay = input.max_runs_per_day === undefined
    ? EVENT_TRIGGER_LIMITS.default_max_runs_per_day
    : Number(input.max_runs_per_day);
  if (!Number.isSafeInteger(maxRunsPerDay) || maxRunsPerDay < 1 || maxRunsPerDay > EVENT_TRIGGER_LIMITS.max_runs_per_day_cap) {
    fail(400, 'invalid_event_trigger_guardrails', 'guardrails.max_runs_per_day');
  }
  const concurrency = input.concurrency === undefined
    ? EVENT_TRIGGER_LIMITS.default_concurrency
    : Number(input.concurrency);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > EVENT_TRIGGER_LIMITS.max_concurrency) {
    fail(400, 'invalid_event_trigger_guardrails', 'guardrails.concurrency');
  }
  const overlapRaw = input.overlap_policy === undefined ? 'skip' : String(input.overlap_policy).trim().toLowerCase();
  if (!OVERLAP_SET.has(overlapRaw)) {
    fail(400, 'invalid_event_trigger_guardrails', 'guardrails.overlap_policy');
  }
  return {
    exclude_bot_dispatched: excludeBotDispatched,
    cooldown_ms: cooldownMs,
    max_runs_per_day: maxRunsPerDay,
    concurrency,
    overlap_policy: overlapRaw as EventTriggerOverlapPolicy,
  };
}

async function validateOptionalTriggerFilterScript(raw: unknown): Promise<string | null> {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return fail(400, 'invalid_event_trigger_filter_script', 'filter_script');
  if (!raw.trim()) return null;
  if (raw.includes('\0') || Buffer.byteLength(raw, 'utf8') > EVENT_FILTER_LIMITS.max_script_bytes) {
    return fail(400, 'invalid_event_trigger_filter_script', 'filter_script');
  }
  const checked = await validateFilterScript(raw);
  if (!checked.valid) {
    return fail(400, 'invalid_event_trigger_filter_script', 'filter_script', {
      error_code: checked.error_code ?? 'syntax_error',
      reason: checked.reason ?? 'Invalid filter script',
      line: checked.line ?? null,
    });
  }
  return raw;
}

function validateTriggerMaxScriptErrorEscalations(raw: unknown, fallback?: number): number {
  if (raw === undefined || raw === null) {
    return fallback ?? EVENT_TRIGGER_LIMITS.default_script_error_escalations_per_day;
  }
  const val = Number(raw);
  if (!Number.isSafeInteger(val) || val < 1 || val > EVENT_TRIGGER_LIMITS.max_script_error_escalations_per_day) {
    return fail(400, 'invalid_event_trigger_guardrails', 'max_script_error_escalations_per_day');
  }
  return val;
}

async function validateTaskConfig(
  store: Store,
  actor: ActorContext,
  projectId: string,
  raw: unknown,
  event: EventTriggerType,
): Promise<EventTriggerTaskConfig> {
  const input: Record<string, any> = object(raw);
  for (const key of Object.keys(input)) {
    if (!['instruction', 'summary_template', 'target_mode', 'target_branch', 'writes', 'workflow_dispatch_policy', 'board_data_rule_ids', 'file_issues', 'executor_role'].includes(key)) {
      fail(400, 'invalid_event_trigger_task', `task.${key}`);
    }
  }
  if (typeof input.instruction !== 'string' || !input.instruction.trim() || input.instruction.length > EVENT_TRIGGER_LIMITS.max_instruction_length) {
    fail(400, 'invalid_event_trigger_task', 'task.instruction');
  }
  const instruction = input.instruction.trim();

  let summaryTemplate: string | undefined;
  if (input.summary_template !== undefined && input.summary_template !== null && input.summary_template !== '') {
    if (typeof input.summary_template !== 'string' || input.summary_template.trim().length > EVENT_TRIGGER_LIMITS.max_summary_length) {
      fail(400, 'invalid_event_trigger_task', 'task.summary_template');
    }
    summaryTemplate = input.summary_template.trim();
  }

  let targetMode: EventTriggerTargetMode | undefined;
  if (input.target_mode !== undefined && input.target_mode !== null && input.target_mode !== '') {
    if (typeof input.target_mode !== 'string') fail(400, 'invalid_event_trigger_task', 'task.target_mode');
    const cleanMode = input.target_mode.trim().toLowerCase();
    if (!TARGET_MODE_SET.has(cleanMode)) fail(400, 'invalid_event_trigger_task', 'task.target_mode');
    if (cleanMode === 'pull_request' && event === 'board_data.uploaded') {
      fail(400, 'invalid_event_trigger_task', 'task.target_mode');
    }
    targetMode = cleanMode as EventTriggerTargetMode;
  }

  let targetBranch: string | undefined;
  if (input.target_branch !== undefined && input.target_branch !== null && input.target_branch !== '') {
    if (targetMode === 'pull_request') fail(400, 'invalid_event_trigger_task', 'task.target_branch');
    if (typeof input.target_branch !== 'string') fail(400, 'invalid_event_trigger_task', 'task.target_branch');
    const clean = input.target_branch.trim().replace(/^refs\/heads\//, '');
    if (clean.length > EVENT_TRIGGER_LIMITS.max_branch_length || /[\x00-\x1f\x7f\s\\~^:?[\]*]/.test(clean) || clean.includes('..')) {
      fail(400, 'invalid_event_trigger_task', 'task.target_branch');
    }
    if (clean) targetBranch = clean;
  }

  const writes: EventTriggerAllowedWrite[] = [];
  if (input.writes !== undefined && input.writes !== null) {
    if (!Array.isArray(input.writes) || input.writes.length > EVENT_TRIGGER_ALLOWED_WRITES.length) {
      fail(400, 'invalid_event_trigger_task', 'task.writes');
    }
    const seen = new Set<EventTriggerAllowedWrite>();
    for (let i = 0; i < input.writes.length; i++) {
      const w = typeof input.writes[i] === 'string' ? input.writes[i].trim() : '';
      if (!WRITE_SET.has(w)) {
        fail(400, 'invalid_event_trigger_writes', `task.writes[${i}]`, { allowed: [...EVENT_TRIGGER_ALLOWED_WRITES] });
      }
      const typed = w as EventTriggerAllowedWrite;
      if (!seen.has(typed)) {
        seen.add(typed);
        writes.push(typed);
      }
    }
  }

  const policy = await readPolicy(store, projectId);
  for (const w of writes) {
    const refusal = projectRefusal(store, projectId, w, policy);
    if (refusal) {
      fail(refusal.code === 'invalid_task_writes' ? 400 : 403, refusal.code, 'task.writes', { write: w, ...refusal });
    }
  }

  let workflowDispatchPolicy = undefined;
  if (writes.includes('workflow_dispatch') || input.workflow_dispatch_policy !== undefined) {
    if (input.workflow_dispatch_policy === undefined || input.workflow_dispatch_policy === null) {
      fail(400, 'workflow_dispatch_policy_required', 'task.workflow_dispatch_policy');
    }
    workflowDispatchPolicy = validateWorkflowDispatchPolicy(input.workflow_dispatch_policy, 'task.workflow_dispatch_policy');
  }

  let boardDataRuleIds: string[] | undefined;
  if (writes.includes('board_data') || (input.board_data_rule_ids !== undefined && input.board_data_rule_ids !== null)) {
    // Binding board_data write rules to an automated trigger requires human admin authority (same redline as board config).
    await assertHumanBoardAdminActor(store, actor);
    if (!Array.isArray(input.board_data_rule_ids) || input.board_data_rule_ids.length === 0 || input.board_data_rule_ids.length > 20) {
      fail(400, 'board_data_rules_required', 'task.board_data_rule_ids');
    }
    const seen = new Set<string>();
    boardDataRuleIds = [];
    for (let i = 0; i < input.board_data_rule_ids.length; i++) {
      const id = typeof input.board_data_rule_ids[i] === 'string' ? input.board_data_rule_ids[i].trim() : '';
      if (!id) fail(400, 'invalid_board_data_rule_ids', `task.board_data_rule_ids[${i}]`);
      const rule = await getBoardTaskDataRule(store, projectId, id);
      if (!rule) fail(404, 'board_task_data_rule_not_found', `task.board_data_rule_ids[${i}]`);
      if (!seen.has(id)) {
        seen.add(id);
        boardDataRuleIds.push(id);
      }
    }
  }

  let fileIssues: boolean | undefined;
  if (input.file_issues !== undefined && input.file_issues !== null) {
    if (typeof input.file_issues !== 'boolean') fail(400, 'invalid_event_trigger_task', 'task.file_issues');
    fileIssues = input.file_issues;
  }

  let executorRole: string | null | undefined;
  if (input.executor_role !== undefined && input.executor_role !== null && input.executor_role !== '') {
    if (typeof input.executor_role !== 'string') fail(400, 'invalid_event_trigger_task', 'task.executor_role');
    const cleanRole = input.executor_role.trim();
    const roleDef = (await liveRoleConfiguration(store, projectId)).roles.find(r => r.role_id === cleanRole && r.enabled && r.kind !== 'evaluator');
    if (!roleDef) fail(400, 'task_executor_unavailable', 'task.executor_role');
    executorRole = cleanRole;
  } else if (input.executor_role === null) {
    executorRole = null;
  }

  return {
    instruction,
    ...(summaryTemplate ? { summary_template: summaryTemplate } : {}),
    ...(targetMode ? { target_mode: targetMode } : {}),
    ...(targetBranch ? { target_branch: targetBranch } : {}),
    writes,
    ...(workflowDispatchPolicy ? { workflow_dispatch_policy: workflowDispatchPolicy } : {}),
    ...(boardDataRuleIds ? { board_data_rule_ids: boardDataRuleIds } : {}),
    ...(fileIssues !== undefined ? { file_issues: fileIssues } : {}),
    ...(executorRole !== undefined ? { executor_role: executorRole } : {}),
  };
}

/** Fails unless the project is enabled and its installation and account can still act for it, as PostgreSQL has them now. */
export async function verifyTriggerExecutionScope(store: Store, projectId: string): Promise<void> {
  const [p] = await store.pg.sql`SELECT r.account_id, p.enabled, a.id AS account, a.credentials,
      EXISTS(SELECT 1 FROM installed_repositories i WHERE i.account_id=r.account_id AND i.repository_id=r.id AND i.installed) AS installed
    FROM repositories r JOIN policies p ON p.repository_id=r.id LEFT JOIN accounts a ON a.id=r.account_id WHERE r.id=${projectId}`;
  if (!p?.enabled) return fail(403, 'event_trigger_project_disabled');
  if (await installationExecutionDenied(store, String(p.account_id), projectId) || !p.installed) {
    return fail(403, 'event_trigger_installation_unavailable');
  }
  if (!p.account) return fail(403, 'event_trigger_account_unavailable');
  const credential = store.secrets.open(p.credentials, 'account:' + p.account);
  if (!credential.token && !credential.private_key) return fail(403, 'event_trigger_account_credentials_revoked');
}

function captureTriggerServiceGrants(
  store: Store,
  actor: ActorContext,
  spec: EventTriggerSpec,
  projectId: string,
  existing?: Row,
): Row {
  authorize(actor, 'config.write', { project_id: projectId });
  // The identity directory (in memory) holds principals, users and grants.
  const found = store.directory.principal(spec.actor_id);
  const principal = found?.kind === 'service' && found.project_id === projectId ? found : undefined;
  if (!principal) {
    return fail(409, 'project_service_identity_missing', 'actor_id', { message: MISSING_SERVICE_IDENTITY_MSG });
  }
  if (!principal.maintenance) fail(403, 'service_paused');

  const people: [string, string][] = existing
    ? [['maintainer', spec.maintainer_id]]
    : [['owner', spec.owner_id], ['maintainer', spec.maintainer_id]];
  for (const [role, id] of people) {
    if (!store.directory.activePerson(id)) fail(403, 'event_trigger_' + role + '_required');
    try {
      authorize(resolvePrincipalActor(store, id, principal.tenant_id, projectId), 'schedules.manage', { project_id: projectId });
    } catch {
      return fail(403, 'event_trigger_' + role + '_required');
    }
  }
  const grants = listEffectiveScopes(store, spec.actor_id).filter(
    g =>
      g.state === 'active'
      && g.scope === 'project'
      && g.project_id === projectId
      && g.source === 'explicit_delegation'
      && !!store.directory.grant(g.grant_id)?.grantor_id,
  );
  if (REQUIRED_SERVICE_CAPABILITIES.some(c => !grants.some(g => g.capabilities.includes(c)))) {
    fail(403, 'event_trigger_service_delegation_required');
  }
  return {
    approver_id: actor.principal_id,
    grants: grants.map(g => ({
      ...g,
      grantor_id: store.directory.grant(g.grant_id)!.grantor_id,
    })),
    capabilities: [...REQUIRED_SERVICE_CAPABILITIES],
  };
}

/** Re-verifies the trigger's service principal and maintainer authority live before firing. */
export async function verifyTriggerExecutionActor(store: Store, row: Row, spec: EventTriggerSpec): Promise<ActorContext> {
  const actor = resolveServiceActor(store, spec.actor_id);
  const approved = JSON.parse(String(row.grant_snapshot || '{}'));
  if (REQUIRED_SERVICE_CAPABILITIES.some(c => !Array.isArray(approved.capabilities) || !approved.capabilities.includes(c))) {
    fail(403, 'event_trigger_capability_changed');
  }
  const principal = store.directory.principal(spec.actor_id);
  if (!principal || principal.project_id !== row.project_id || principal.tenant_id !== row.tenant_id) {
    fail(403, 'event_trigger_service_scope_changed');
  }
  const current = listEffectiveScopes(store, spec.actor_id);
  for (const g of approved.grants ?? []) {
    const actual = current.find(
      c => c.grant_id === g.grant_id && c.state === 'active' && c.project_id === row.project_id && c.source === 'explicit_delegation',
    );
    if (!actual || stableHash(actual.capabilities) !== stableHash(g.capabilities) || actual.verified_at !== g.verified_at || actual.expires_at !== g.expires_at) {
      fail(403, 'event_trigger_service_delegation_changed');
    }
  }
  const maintainer = resolvePrincipalActor(store, spec.maintainer_id, row.tenant_id, row.project_id, 'service');
  authorize(maintainer, 'schedules.manage', { project_id: row.project_id });
  for (const cap of REQUIRED_SERVICE_CAPABILITIES) {
    authorize(actor, cap, { project_id: row.project_id });
  }
  await verifyTriggerExecutionScope(store, String(row.project_id));
  return narrowActor(actor, [...REQUIRED_SERVICE_CAPABILITIES]);
}

export function projectEventTriggerRunRow(row: Row): EventTriggerRunRecord {
  let facts: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row.facts_json || '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) facts = parsed;
  } catch { /* ignore */ }
  let scriptTags: string[] = [];
  if (row.script_tags) {
    try {
      const parsedTags = typeof row.script_tags === 'string' ? JSON.parse(row.script_tags) : row.script_tags;
      if (Array.isArray(parsedTags)) scriptTags = parsedTags.filter((v): v is string => typeof v === 'string');
    } catch { /* ignore */ }
  }
  return {
    id: String(row.id),
    trigger_id: String(row.trigger_id),
    project_id: String(row.project_id),
    dedup_key: String(row.dedup_key),
    event_type: String(row.event_type),
    delivery_id: row.delivery_id ? String(row.delivery_id) : null,
    task_id: row.task_id ? String(row.task_id) : null,
    status: String(row.status) as EventTriggerRunStatus,
    reason: row.reason ? String(row.reason) : null,
    script_decision: row.script_decision ? String(row.script_decision) as EventTriggerRunRecord['script_decision'] : null,
    script_reason: row.script_reason ? String(row.script_reason) : null,
    script_tags: scriptTags,
    script_error_code: row.script_error_code ? String(row.script_error_code) : null,
    script_error_line: row.script_error_line != null ? Number(row.script_error_line) : null,
    script_error_fingerprint: row.script_error_fingerprint ? String(row.script_error_fingerprint) : null,
    facts,
    day: Number(row.day || 0),
    created_at_ms: Number(row.created_at_ms || 0),
    created_at: String(row.created_at || ''),
  };
}

/** The view of a trigger row; `latest` is its newest run. */
export function projectEventTriggerRow(row: Row, latest: Row | undefined): EventTriggerView {
  const spec = JSON.parse(String(row.spec)) as EventTriggerSpec;
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    project_id: String(row.project_id),
    name: String(row.name),
    enabled: String(row.state) === 'active' && spec.enabled !== false,
    state: String(row.state) as EventTriggerState,
    reason: row.reason ? String(row.reason) : null,
    creator_id: String(row.creator_id),
    owner_id: String(row.owner_id),
    maintainer_id: String(row.maintainer_id),
    actor_id: String(row.actor_id),
    approver_id: row.approver_id ? String(row.approver_id) : null,
    authorization_revision: Number(row.authorization_revision || 0),
    revision: Number(row.revision || 1),
    spec,
    last_triggered_at: row.last_triggered_at != null ? Number(row.last_triggered_at) : null,
    latest_run: latest ? projectEventTriggerRunRow(latest) : null,
    created_at: Number(row.created_at || 0),
    updated_at: Number(row.updated_at || 0),
  };
}

/** Views of a project's trigger rows, with each one's newest run (a project keeps at most `max_runs_retained_per_repo`). */
async function eventTriggerViews(store: Store, projectId: string, rows: Row[]): Promise<EventTriggerView[]> {
  if (!rows.length) return [];
  const latest = new Map((await oldSql(store.pg).all(
    `SELECT DISTINCT ON (trigger_id) * FROM project_event_trigger_runs
      WHERE project_id=? ORDER BY trigger_id, created_at_ms DESC, id DESC`,
    projectId,
  )).map(run => [String(run.trigger_id), run]));
  return rows.map(row => projectEventTriggerRow(row, latest.get(String(row.id))));
}

const readTrigger = (store: Store, projectId: string, id: string) =>
  oldSql(store.pg).get('SELECT * FROM project_event_triggers WHERE id=? AND project_id=?', id, projectId);

function parseJsonStringArray(raw: unknown): string[] | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : null;
  } catch {
    return null;
  }
}

export async function computeEventTriggerWebhookPreflight(
  store: Store,
  projectId: string,
  eventsToCheck?: readonly EventTriggerType[],
): Promise<EventTriggerWebhookPreflight> {
  const repo = await oldSql(store.pg).get(
    `SELECT a.type AS account_type, ir.repository_id AS installed, ir.events,
            (SELECT gi.events FROM github_installations gi
              WHERE gi.account_id=r.account_id AND gi.installation_id=ir.installation_id ORDER BY gi.ref LIMIT 1) AS installation_events
       FROM repositories r
       LEFT JOIN accounts a ON a.id=r.account_id
       LEFT JOIN installed_repositories ir ON ir.account_id=r.account_id AND ir.repository_id=r.id
      WHERE r.id=?`,
    projectId,
  );
  const accountType = repo?.account_type ? String(repo.account_type) : null;

  let events: string[] | null = null;
  if (accountType === 'github_app' && repo?.installed != null) {
    events = parseJsonStringArray(repo.events);
    const giEvents = parseJsonStringArray(repo.installation_events);
    if (giEvents && (giEvents.length > 0 || !events)) {
      events = giEvents;
    }
  }

  const workflowRunWebhookOk = accountType === 'github_app' && events !== null ? events.includes('workflow_run') : null;
  const workflowJobWebhookOk = accountType === 'github_app' && events !== null ? events.includes('workflow_job') : null;

  let activeEventTypes: Set<string>;
  if (eventsToCheck !== undefined) {
    activeEventTypes = new Set(eventsToCheck);
  } else {
    const rows = await oldSql(store.pg).all(
      "SELECT DISTINCT event_type FROM project_event_triggers WHERE project_id=? AND state='active'",
      projectId,
    );
    activeEventTypes = new Set(rows.map(r => String(r.event_type)));
  }

  const warnings: EventTriggerPreflightWarning[] = [];
  if (activeEventTypes.has('workflow_job') && workflowJobWebhookOk === false) {
    warnings.push({
      code: 'workflow_job_webhook_missing',
      event: 'workflow_job',
      message: '当前 GitHub App 未订阅 workflow_job（Workflow job）Webhook 事件，workflow_job 事件触发器将无法收到 GitHub 回调；请在 GitHub App 设置中勾选「Subscribe to events → Workflow job」并同步项目接入，或改用 workflow_run 触发器。',
    });
  }
  if (activeEventTypes.has('workflow_run') && workflowRunWebhookOk === false) {
    warnings.push({
      code: 'workflow_run_webhook_missing',
      event: 'workflow_run',
      message: '当前 GitHub App 未订阅 workflow_run（Workflow run）Webhook 事件，workflow_run 事件触发器将无法收到 GitHub 回调；请在 GitHub App 设置中勾选「Subscribe to events → Workflow run」并同步项目接入。',
    });
  }

  return {
    account_type: accountType,
    workflow_run_webhook_ok: workflowRunWebhookOk,
    workflow_job_webhook_ok: workflowJobWebhookOk,
    warnings,
  };
}

export async function listEventTriggers(
  store: Store,
  projectId: string,
  options: { offset?: number; limit?: number; includeDeleted?: boolean } = {},
): Promise<{
  triggers: EventTriggerView[];
  total: number;
  next_offset: number | null;
  limits: typeof EVENT_TRIGGER_LIMITS;
  preflight: EventTriggerWebhookPreflight;
}> {
  const preflight = await computeEventTriggerWebhookPreflight(store, projectId);
  const offset = typeof options.offset === 'number' && Number.isSafeInteger(options.offset) && options.offset >= 0 ? options.offset : 0;
  const limit = typeof options.limit === 'number' && Number.isSafeInteger(options.limit) && options.limit >= 1
    ? Math.min(options.limit, 100)
    : 50;
  const stateClause = options.includeDeleted ? '' : "AND state<>'deleted'";
  const db = oldSql(store.pg);
  const total = Number(
    (await db.get(`SELECT COUNT(*) AS count FROM project_event_triggers WHERE project_id=? ${stateClause}`, projectId))?.count ?? 0,
  );
  const rows = await db.all(
    `SELECT * FROM project_event_triggers WHERE project_id=? ${stateClause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    projectId,
    limit,
    offset,
  );
  const triggers = await eventTriggerViews(store, projectId, rows);
  const nextOffset = offset + triggers.length < total ? offset + triggers.length : null;
  return { triggers, total, next_offset: nextOffset, limits: EVENT_TRIGGER_LIMITS, preflight };
}

export async function listEventTriggerRuns(
  store: Store,
  projectId: string,
  options: { triggerId?: string; offset?: number; limit?: number } = {},
): Promise<{ runs: EventTriggerRunRecord[]; total: number; next_offset: number | null }> {
  const offset = typeof options.offset === 'number' && Number.isSafeInteger(options.offset) && options.offset >= 0 ? options.offset : 0;
  const limit = typeof options.limit === 'number' && Number.isSafeInteger(options.limit) && options.limit >= 1
    ? Math.min(options.limit, 100)
    : 30;
  const where = options.triggerId ? 'WHERE project_id=? AND trigger_id=?' : 'WHERE project_id=?';
  const params = options.triggerId ? [projectId, options.triggerId] : [projectId];
  const db = oldSql(store.pg);
  const total = Number(
    (await db.get(`SELECT COUNT(*) AS count FROM project_event_trigger_runs ${where}`, ...params))?.count ?? 0,
  );
  const rows = await db.all(
    `SELECT * FROM project_event_trigger_runs ${where} ORDER BY created_at_ms DESC, id DESC LIMIT ? OFFSET ?`,
    ...params,
    limit,
    offset,
  );
  const runs = rows.map(projectEventTriggerRunRow);
  const nextOffset = offset + runs.length < total ? offset + runs.length : null;
  return { runs, total, next_offset: nextOffset };
}

export async function saveEventTrigger(
  store: Store,
  actor: ActorContext,
  projectId: string,
  rawArgs: unknown,
  clock: () => number = Date.now,
): Promise<{ trigger: EventTriggerView; preflight: EventTriggerWebhookPreflight }> {
  authorize(actor, 'schedules.manage', { project_id: projectId });
  authorize(actor, 'config.write', { project_id: projectId });

  const args = object(rawArgs);
  const rawId = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined;
  const rawSpec = args.trigger && typeof args.trigger === 'object' && !Array.isArray(args.trigger)
    ? (args.trigger as Record<string, unknown>)
    : args;

  const existing = rawId ? await readTrigger(store, projectId, rawId) : undefined;
  if (rawId && !existing) fail(404, 'event_trigger_not_found');
  const checkLimit = async () => {
    const count = Number(
      (await oldSql(store.pg).get("SELECT COUNT(*) AS count FROM project_event_triggers WHERE project_id=? AND state<>'deleted'", projectId))?.count ?? 0,
    );
    if (count >= EVENT_TRIGGER_LIMITS.max_triggers_per_repo) {
      fail(400, 'event_trigger_limit_reached', undefined, { max: EVENT_TRIGGER_LIMITS.max_triggers_per_repo });
    }
  };
  if (existing) {
    if (existing.state === 'deleted') fail(409, 'event_trigger_revision_conflict');
    const expectedRev = args.revision ?? rawSpec.revision;
    if (expectedRev !== undefined && Number(expectedRev) !== Number(existing.revision)) {
      fail(409, 'event_trigger_revision_conflict');
    }
  } else {
    await checkLimit();
  }

  const existingSpec = existing ? (JSON.parse(String(existing.spec)) as EventTriggerSpec) : undefined;
  const name = rawSpec.name !== undefined ? validateTriggerName(rawSpec.name) : existingSpec?.name ?? fail(400, 'invalid_event_trigger_name', 'name');
  const eventRaw = rawSpec.event !== undefined ? String(rawSpec.event).trim() : existingSpec?.event ?? '';
  if (!EVENT_TYPE_SET.has(eventRaw)) {
    fail(400, 'invalid_event_trigger_event', 'event', { allowed: [...EVENT_TRIGGER_TYPES] });
  }
  const event = eventRaw as EventTriggerType;
  const enabled = rawSpec.enabled !== undefined ? Boolean(rawSpec.enabled) : existingSpec?.enabled ?? true;

  let actorId = existing
    ? String(existing.actor_id)
    : typeof rawSpec.actor_id === 'string' && rawSpec.actor_id.trim()
      ? rawSpec.actor_id.trim()
      : 'auto';
  if (!existing && actorId === 'auto') {
    // Created in its own PostgreSQL transaction before the trigger row, as a schedule registration does: a save that fails
    // afterwards leaves the identity for the next one.
    actorId = projectServicePrincipal(store, projectId)
      ?? await createProjectServicePrincipal(store, actor, projectId, '项目事件触发器');
  }
  const ownerId = existing
    ? String(existing.owner_id)
    : !rawSpec.owner_id || rawSpec.owner_id === 'self'
      ? actor.principal_id
      : String(rawSpec.owner_id);
  const maintainerId = !rawSpec.maintainer_id || rawSpec.maintainer_id === 'self'
    ? (existing ? String(existing.maintainer_id) : actor.principal_id)
    : String(rawSpec.maintainer_id);

  if (existing && (rawSpec.actor_id && rawSpec.actor_id !== existing.actor_id || rawSpec.owner_id && rawSpec.owner_id !== existing.owner_id)) {
    fail(403, 'event_trigger_identity_immutable');
  }

  const filters = validateFilters(event, rawSpec.filters !== undefined ? rawSpec.filters : existingSpec?.filters);
  const filterScript = rawSpec.filter_script !== undefined
    ? await validateOptionalTriggerFilterScript(rawSpec.filter_script)
    : (existingSpec?.filter_script ?? null);
  const maxScriptErrorEscalations = validateTriggerMaxScriptErrorEscalations(
    rawSpec.max_script_error_escalations_per_day,
    existingSpec?.max_script_error_escalations_per_day,
  );
  const guardrails = validateGuardrails(rawSpec.guardrails !== undefined ? rawSpec.guardrails : existingSpec?.guardrails);
  const taskConfig = await validateTaskConfig(
    store,
    actor,
    projectId,
    rawSpec.task !== undefined ? rawSpec.task : existingSpec?.task,
    event,
  );

  const spec: EventTriggerSpec = {
    name,
    enabled,
    event,
    actor_id: actorId,
    owner_id: ownerId,
    maintainer_id: maintainerId,
    filters,
    ...(filterScript ? { filter_script: filterScript } : {}),
    max_script_error_escalations_per_day: maxScriptErrorEscalations,
    guardrails,
    task: taskConfig,
  };

  const grant = captureTriggerServiceGrants(store, actor, spec, projectId, existing);
  const tenant = store.directory.project(projectId)!.tenant_id;
  const execution = await verifyTriggerExecutionActor(
    store,
    { tenant_id: tenant, project_id: projectId, grant_snapshot: JSON.stringify(grant) },
    spec,
  );

  return store.pg.transaction(async sql => {
    // The checks above awaited: a save or control of the same trigger in between makes this one stale. The row lock
    // (or, for a new trigger, the project's trigger lock that keeps two creations from both passing the limit) holds the
    // checked state until the write commits.
    if (existing) {
      const [current] = await sql`SELECT state, revision FROM project_event_triggers
        WHERE id=${String(existing.id)} AND project_id=${projectId} FOR UPDATE`;
      if (!current || current.state === 'deleted' || Number(current.revision) !== Number(existing.revision)) {
        fail(409, 'event_trigger_revision_conflict');
      }
    } else {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'event-triggers:' + projectId}, 0))`;
      await checkLimit();
    }
    const db = oldSql(store.pg);
    const nowMs = clock();
    const id = existing ? String(existing.id) : `evt_${randomId().slice(0, 16)}`;
    const nextState: EventTriggerState = enabled ? 'active' : 'paused';
    if (existing) {
      await db.run(
        `UPDATE project_event_triggers
            SET name=?,
                event_type=?,
                maintainer_id=?,
                grant_snapshot=?,
                approver_id=?,
                authorization_revision=?,
                spec=?,
                revision=revision+1,
                state=?,
                reason=NULL,
                updated_at=?
          WHERE id=? AND project_id=?`,
        name,
        event,
        maintainerId,
        JSON.stringify(grant),
        grant.approver_id,
        execution.authorization_revision,
        JSON.stringify(spec),
        nextState,
        nowMs,
        id,
        projectId,
      );
      store.audit(actor.principal_id, 'event_trigger.updated', `${id}:${event}:${name}`, projectId);
    } else {
      await db.run(
        `INSERT INTO project_event_triggers
          (id, tenant_id, project_id, name, event_type, creator_id, owner_id, maintainer_id, actor_id,
           approver_id, authorization_revision, grant_snapshot, spec, revision, state, reason, last_triggered_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, NULL, ?, ?)`,
        id,
        tenant,
        projectId,
        name,
        event,
        actor.principal_id,
        ownerId,
        maintainerId,
        actorId,
        grant.approver_id,
        execution.authorization_revision,
        JSON.stringify(grant),
        JSON.stringify(spec),
        nextState,
        nowMs,
        nowMs,
      );
      store.audit(actor.principal_id, 'event_trigger.created', `${id}:${event}:${name}`, projectId);
    }
    const row = (await readTrigger(store, projectId, id))!;
    const preflight = await computeEventTriggerWebhookPreflight(store, projectId, enabled ? [event] : []);
    return { trigger: (await eventTriggerViews(store, projectId, [row]))[0]!, preflight };
  });
}

export async function controlEventTrigger(
  store: Store,
  actor: ActorContext,
  projectId: string,
  action: 'pause' | 'resume' | 'delete',
  id: string,
  revision: number | undefined,
  clock: () => number = Date.now,
): Promise<{ trigger: EventTriggerView; preflight: EventTriggerWebhookPreflight }> {
  authorize(actor, 'schedules.manage', { project_id: projectId });
  authorize(actor, 'config.write', { project_id: projectId });

  const row = await readTrigger(store, projectId, id);
  if (!row) return fail(404, 'event_trigger_not_found');
  if (row.state === 'deleted' || (revision !== undefined && Number(row.revision) !== Number(revision))) {
    fail(409, 'event_trigger_revision_conflict');
  }
  const spec = JSON.parse(String(row.spec)) as EventTriggerSpec;
  const nextState: EventTriggerState = action === 'delete' ? 'deleted' : action === 'resume' ? 'active' : 'paused';
  if (nextState === 'active') {
    await verifyTriggerExecutionActor(store, row, spec);
  }
  spec.enabled = nextState === 'active';
  return store.pg.transaction(async sql => {
    // The resume check awaited: a change of the trigger in between makes this control stale. The row lock also waits
    // out a firing of the trigger, so a pause or delete that commits is never followed by a firing that read it active.
    const [current] = await sql`SELECT state, revision FROM project_event_triggers WHERE id=${id} AND project_id=${projectId} FOR UPDATE`;
    if (!current || current.state === 'deleted' || Number(current.revision) !== Number(row.revision)) {
      fail(409, 'event_trigger_revision_conflict');
    }
    const nowMs = clock();
    await oldSql(store.pg).run(
      `UPDATE project_event_triggers
          SET state=?,
              reason=?,
              spec=?,
              revision=revision+1,
              updated_at=?
        WHERE id=? AND project_id=?`,
      nextState,
      nextState === 'active' ? null : `user_${nextState}`,
      JSON.stringify(spec),
      nowMs,
      id,
      projectId,
    );
    store.audit(actor.principal_id, `event_trigger.${action}`, `${id}:${spec.event}:${spec.name}`, projectId);
    const updated = (await readTrigger(store, projectId, id))!;
    const preflight = await computeEventTriggerWebhookPreflight(
      store,
      projectId,
      action === 'resume' ? [spec.event] : undefined,
    );
    return { trigger: (await eventTriggerViews(store, projectId, [updated]))[0]!, preflight };
  });
}

function structuredMatchesTriggerEnvelope(
  event: EventTriggerType,
  filters: EventTriggerFilters,
  env: CanonicalEventEnvelope,
): boolean {
  const d = env.data;
  if (event === 'workflow_run' || event === 'workflow_job') {
    const wfName = String(d.workflow_name ?? d.workflow ?? '');
    const wfPath = String(d.workflow_path ?? '');
    const branch = String(d.branch ?? '');
    const conclusion = typeof d.conclusion === 'string' ? d.conclusion.toLowerCase() : '';
    const triggerEvent = typeof d.trigger_event === 'string' ? d.trigger_event.toLowerCase() : '';
    const jobName = String(d.job_name ?? '');
    if (filters.workflow && !matchesWorkflowPattern(wfName, wfPath, filters.workflow)) return false;
    if (event === 'workflow_job' && filters.job_name && !matchesBranchPattern(jobName.toLowerCase(), filters.job_name.toLowerCase())) return false;
    if (filters.branch && !matchesBranchPattern(branch, filters.branch)) return false;
    if (filters.conclusions?.length && (!conclusion || !filters.conclusions.includes(conclusion))) return false;
    if (event === 'workflow_run' && filters.trigger_events?.length) {
      const matched = Boolean(triggerEvent && filters.trigger_events.includes(triggerEvent));
      const fallback = Boolean(d.schedule_guard_fallback && triggerEvent === 'workflow_dispatch' && filters.trigger_events.includes('schedule'));
      if (!matched && !fallback) return false;
    }
    return true;
  }
  const sources = filters.sources?.length ? filters.sources : ['oidc'];
  const source = typeof d.source === 'string' ? d.source.toLowerCase() : '';
  if (!sources.includes(source as EventTriggerBoardDataSource)) return false;
  if (filters.rule_ids?.length && !filters.rule_ids.includes(String(d.rule_id ?? ''))) return false;
  const paths = Array.isArray(d.paths) ? d.paths.map(String) : [];
  if (filters.path_prefix && !paths.some(p => p === filters.path_prefix || p.startsWith(`${filters.path_prefix}/`))) return false;
  return true;
}

/** Zero-LLM 7-day dry-run of an event trigger's structured filters + optional QuickJS filter_script. */
export async function previewEventTriggerScript(
  store: Store,
  projectId: string,
  rawArgs: Record<string, any>,
  clock: () => number = Date.now,
): Promise<Json> {
  const eventRaw = typeof rawArgs.event === 'string' ? rawArgs.event.trim() : '';
  if (!EVENT_TYPE_SET.has(eventRaw)) {
    return fail(400, 'invalid_event_trigger_event', 'event', { allowed: [...EVENT_TRIGGER_TYPES] });
  }
  const event = eventRaw as EventTriggerType;
  const filters = validateFilters(event, rawArgs.filters);
  const filterScript = await validateOptionalTriggerFilterScript(rawArgs.filter_script);
  const canonicalType = resolveCanonicalEventType(event)!;
  const nowMs = clock();
  const windowDays = 7;
  const sinceMs = nowMs - windowDays * 86_400_000;
  const repository = String(store.directory.project(projectId)?.full_name ?? projectId);

  const feedRows = await store.pg.sql`
    SELECT project_id, event_type, dedup_key, payload, created_at
    FROM channel_event_feed
    WHERE project_id = ${projectId}
      AND event_type = ${canonicalType}
      AND created_at >= ${sinceMs}
    ORDER BY created_at DESC, id DESC
    LIMIT 501
  `;
  const truncated = feedRows.length > 500;
  const envelopes: Array<{ envelope: CanonicalEventEnvelope; created_at: number }> = [];
  const seenDedup = new Set<string>();
  for (const row of feedRows.slice(0, 500)) {
    let payload: Json = {};
    try { payload = JSON.parse(String(row.payload || '{}')) as Json; } catch { continue; }
    const dedupKey = String(row.dedup_key);
    seenDedup.add(dedupKey);
    envelopes.push({
      envelope: fromChannelEventItem({
        project_id: projectId,
        repository,
        event_type: canonicalType,
        dedup_key: dedupKey,
        created_at: Number(row.created_at),
        payload,
      }, store),
      created_at: Number(row.created_at),
    });
  }

  // Supplement with recent project_event_trigger_runs facts when channel_event_feed has gaps.
  if (envelopes.length < 500) {
    const runRows = await store.pg.sql`
      SELECT dedup_key, event_type, facts_json, created_at_ms
      FROM project_event_trigger_runs
      WHERE project_id = ${projectId}
        AND event_type = ${event}
        AND created_at_ms >= ${sinceMs}
      ORDER BY created_at_ms DESC, id DESC
      LIMIT ${500 - envelopes.length}
    `;
    for (const row of runRows) {
      const dedupKey = String(row.dedup_key);
      if (seenDedup.has(dedupKey)) continue;
      let facts: Record<string, unknown> = {};
      try { facts = JSON.parse(String(row.facts_json || '{}')) as Record<string, unknown>; } catch { continue; }
      seenDedup.add(dedupKey);
      envelopes.push({
        envelope: fromProjectTriggerFacts({
          project_id: projectId,
          repository,
          event_type: event,
          dedup_key: dedupKey,
          facts,
          occurred_at_ms: Number(row.created_at_ms),
          store,
        }),
        created_at: Number(row.created_at_ms),
      });
    }
  }

  const matched = envelopes.filter(entry => structuredMatchesTriggerEnvelope(event, filters, entry.envelope));
  let scriptCounts: { ignore: number; match: number; unknown: number; error: number } | null = null;
  let scriptEvaluated = 0;
  let scriptTruncated = false;
  let estimatedTriggers = matched.length;
  const samples: Json[] = [];

  if (filterScript) {
    const dryRun = await dryRunFilterScript(filterScript, matched.map(m => m.envelope));
    scriptCounts = dryRun.counts;
    scriptEvaluated = dryRun.results.length;
    scriptTruncated = dryRun.truncated_by_budget;
    estimatedTriggers = dryRun.counts.match + dryRun.counts.unknown + dryRun.counts.error;
    for (let i = 0; i < dryRun.results.length && samples.length < 25; i++) {
      const m = matched[i]!;
      const res = dryRun.results[i]!;
      const d = m.envelope.data;
      samples.push({
        event_type: m.envelope.event_type,
        dedup_key: m.envelope.dedup_key,
        created_at: m.created_at,
        title: String(d.display_title ?? d.job_name ?? d.workflow_name ?? d.rule_name ?? m.envelope.dedup_key),
        html_url: typeof d.html_url === 'string' ? d.html_url : null,
        script_decision: res.decision,
        script_reason: res.reason,
        script_tags: res.tags,
        script_error_code: res.error_code ?? null,
        script_error_line: res.line ?? null,
      });
    }
  } else {
    for (const m of matched.slice(0, 25)) {
      const d = m.envelope.data;
      samples.push({
        event_type: m.envelope.event_type,
        dedup_key: m.envelope.dedup_key,
        created_at: m.created_at,
        title: String(d.display_title ?? d.job_name ?? d.workflow_name ?? d.rule_name ?? m.envelope.dedup_key),
        html_url: typeof d.html_url === 'string' ? d.html_url : null,
      });
    }
  }

  return {
    window_days: windowDays,
    event,
    canonical_event_type: canonicalType,
    scanned_events: envelopes.length,
    truncated,
    structured_matched: matched.length,
    script_evaluated: scriptEvaluated,
    script_counts: scriptCounts,
    script_dependencies: filterScript ? detectScriptDataDependencies(filterScript) : [],
    script_truncated: scriptTruncated,
    estimated_triggers: estimatedTriggers,
    samples,
  };
}

export async function runEventTriggerManagementQuery(
  store: Store,
  actor: ActorContext,
  operation: string,
  projectId: string,
  args: Record<string, any>,
  projectRevision: string,
): Promise<Json> {
  if (operation === 'describe_event_schemas') {
    if (projectId !== 'platform') authorize(actor, 'tasks.read', { project_id: projectId });
    const surface = typeof args.surface === 'string' ? (args.surface as EventSurface) : undefined;
    const events = Array.isArray(args.events) ? args.events.map(String) : undefined;
    const includeExamples = typeof args.include_examples === 'boolean' ? args.include_examples : true;
    return {
      revision: projectRevision,
      ...describeEventSchemas({ surface, event_types: events, include_examples: includeExamples }),
    } as Json;
  }
  authorize(actor, 'tasks.read', { project_id: projectId });
  if (operation === 'preview_event_trigger_script') {
    const preview = await previewEventTriggerScript(store, projectId, args);
    return {
      revision: projectRevision,
      ...preview,
    } as Json;
  }
  if (operation === 'list_event_triggers') {
    const listed = await listEventTriggers(store, projectId, {
      offset: typeof args.offset === 'number' ? args.offset : 0,
      limit: typeof args.limit === 'number' ? args.limit : 50,
    });
    return {
      revision: projectRevision,
      ...listed,
      allowed_events: [...EVENT_TRIGGER_TYPES],
      allowed_writes: [...EVENT_TRIGGER_ALLOWED_WRITES],
      allowed_conclusions: [...EVENT_TRIGGER_CONCLUSIONS],
    } as unknown as Json;
  }
  if (operation === 'list_event_trigger_runs') {
    const listed = await listEventTriggerRuns(store, projectId, {
      triggerId: typeof args.trigger_id === 'string' && args.trigger_id.trim() ? args.trigger_id.trim() : undefined,
      offset: typeof args.offset === 'number' ? args.offset : 0,
      limit: typeof args.limit === 'number' ? args.limit : 30,
    });
    return {
      revision: projectRevision,
      ...listed,
    } as unknown as Json;
  }
  return fail(400, 'unsupported_management_query');
}

export async function executeEventTriggerManagementCommand(
  store: Store,
  actor: ActorContext,
  operation: string,
  projectId: string,
  args: Record<string, any>,
): Promise<Json> {
  if (operation === 'event_trigger.save') {
    return await saveEventTrigger(store, actor, projectId, args) as unknown as Json;
  }
  if (operation === 'event_trigger.pause' || operation === 'event_trigger.resume' || operation === 'event_trigger.delete') {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) fail(400, 'invalid_management_arguments', 'id');
    const action = operation.slice('event_trigger.'.length) as 'pause' | 'resume' | 'delete';
    const revision = args.revision !== undefined ? Number(args.revision) : undefined;
    return await controlEventTrigger(store, actor, projectId, action, id, revision) as unknown as Json;
  }
  return fail(400, 'unsupported_management_operation');
}

export function reasonCodeOf(err: unknown): string {
  return err instanceof HttpError ? err.code : 'event_trigger_auth_failed';
}
