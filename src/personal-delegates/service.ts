import type { Store } from '../storage/database.js';
import { fail, randomId, type Json } from '../core/security.js';
import { parseSkillId } from '../roles/skill-library.js';
import {
  resolveGitHubNativeRepoRole,
  resolvePersonalIdentityByPrincipal,
} from '../identity/personal-identity.js';
import {
  ALLOWED_TRIGGER_EVENTS,
  normalizeAllowedActions,
  type PersonalDelegateTriggerEvent,
} from './guardrails.js';
import {
  EVENT_FILTER_DECISION_SET,
  EVENT_FILTER_LIMITS,
  buildCanonicalEventEnvelope,
  detectScriptDataDependencies,
  dryRunFilterScript,
  fromChannelEventItem,
  validateFilterScript,
  type CanonicalEventEnvelope,
  type EventDataDependency,
  type EventFilterDecision,
} from '../events/index.js';

export type PersonalDelegateMode = 'shadow' | 'active';
export type PersonalDelegateNotifyMode = 'always' | 'escalations_only' | 'silent';
export type PersonalDelegateRunState = 'queued' | 'running' | 'completed' | 'escalated' | 'skipped' | 'failed';

export interface PersonalDelegateTriggerConditions {
  exclude_draft: boolean;
  require_requested_reviewer: boolean;
  required_github_roles: Array<'admin' | 'maintain' | 'write' | 'triage' | 'read'>;
  required_checks_green: string[];
  required_labels_all: string[];
  required_labels_none: string[];
  require_no_changes_requested: boolean;
  require_codeowners_satisfied: boolean;
  changed_paths_any: string[];
  rebuttal_require_mention_owner: boolean;
  rebuttal_require_prior_delegate_review: boolean;
  rebuttal_max_rounds_per_head: number;
}

export interface PersonalDelegateModelOverride {
  model_id: string;
}

export interface PersonalDelegateRecord {
  id: string;
  owner_principal_id: string;
  name: string;
  enabled: boolean;
  mode: PersonalDelegateMode;
  repository_ids: string[];
  skill_ids: string[];
  instruction: string;
  model_override: PersonalDelegateModelOverride | null;
  trigger_events: PersonalDelegateTriggerEvent[];
  trigger_conditions: PersonalDelegateTriggerConditions;
  filter_script: string | null;
  max_script_error_escalations_per_day: number;
  allowed_actions: string[];
  human_only_paths: string[];
  max_changed_lines: number | null;
  allow_comment_rebuttal_override: boolean;
  notify_mode: PersonalDelegateNotifyMode;
  max_runs_per_day: number;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface PersonalDelegateRunRecord {
  id: string;
  delegate_id: string;
  owner_principal_id: string;
  repository_id: string;
  repository_full_name?: string;
  pr_number: number;
  head_sha: string;
  attempt: number;
  trigger_event: string;
  trigger_comment_id: number | null;
  trigger_context: Json | null;
  delivery_id: string | null;
  mode: PersonalDelegateMode;
  state: PersonalDelegateRunState;
  decision: Json | null;
  script_decision: EventFilterDecision | null;
  script_reason: string | null;
  script_tags: string[];
  script_error_code: string | null;
  script_error_line: number | null;
  script_error_fingerprint: string | null;
  executed_actions: Json[];
  escalation_reason: string | null;
  github_urls: string[];
  skill_versions: Json[];
  usage: Json | null;
  created_at: string;
  finished_at: string | null;
}

const VALID_NATIVE_ROLES = new Set(['admin', 'maintain', 'write', 'triage', 'read']);
const VALID_TRIGGER_EVENT_SET = new Set<string>(ALLOWED_TRIGGER_EVENTS);
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  return String(value ?? '');
}

function parseJsonValue<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value) as T; } catch { return fallback; }
  }
  return value as T;
}

export function defaultTriggerConditions(): PersonalDelegateTriggerConditions {
  return {
    exclude_draft: true,
    require_requested_reviewer: false,
    required_github_roles: [],
    required_checks_green: [],
    required_labels_all: [],
    required_labels_none: [],
    require_no_changes_requested: false,
    require_codeowners_satisfied: false,
    changed_paths_any: [],
    rebuttal_require_mention_owner: true,
    rebuttal_require_prior_delegate_review: true,
    rebuttal_max_rounds_per_head: 2,
  };
}

function sanitizeStringArray(raw: unknown, field: string, maxItems: number, maxLen: number): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > maxItems) return fail(400, 'invalid_trigger_conditions', field);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') fail(400, 'invalid_trigger_conditions', field);
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxLen || CONTROL_CHARS_RE.test(trimmed)) {
      fail(400, 'invalid_trigger_conditions', field);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function normalizeTriggerConditions(raw: unknown): PersonalDelegateTriggerConditions {
  if (raw === undefined || raw === null) return defaultTriggerConditions();
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(400, 'invalid_trigger_conditions');
  }
  const obj = raw as Record<string, unknown>;
  const allowedKeys = new Set([
    'exclude_draft',
    'require_requested_reviewer',
    'required_github_roles',
    'required_checks_green',
    'required_labels_all',
    'required_labels_none',
    'require_no_changes_requested',
    'require_codeowners_satisfied',
    'changed_paths_any',
    'rebuttal_require_mention_owner',
    'rebuttal_require_prior_delegate_review',
    'rebuttal_max_rounds_per_head',
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) fail(400, 'invalid_trigger_conditions', key);
  }
  const bool = (key: string, fallback: boolean): boolean => {
    const val = obj[key];
    if (val === undefined) return fallback;
    if (typeof val !== 'boolean') return fail(400, 'invalid_trigger_conditions', key);
    return val;
  };
  let rebuttalMaxRounds = 2;
  if (obj.rebuttal_max_rounds_per_head !== undefined && obj.rebuttal_max_rounds_per_head !== null) {
    const parsed = Number(obj.rebuttal_max_rounds_per_head);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 5) {
      return fail(400, 'invalid_trigger_conditions', 'rebuttal_max_rounds_per_head');
    }
    rebuttalMaxRounds = parsed;
  }
  const rolesRaw = obj.required_github_roles;
  const requiredRoles: PersonalDelegateTriggerConditions['required_github_roles'] = [];
  if (rolesRaw !== undefined && rolesRaw !== null) {
    if (!Array.isArray(rolesRaw) || rolesRaw.length > 5) return fail(400, 'invalid_trigger_conditions', 'required_github_roles');
    const seen = new Set<string>();
    for (const item of rolesRaw) {
      const role = typeof item === 'string' ? item.trim().toLowerCase() : '';
      if (!VALID_NATIVE_ROLES.has(role)) fail(400, 'invalid_trigger_conditions', 'required_github_roles');
      if (!seen.has(role)) {
        seen.add(role);
        requiredRoles.push(role as PersonalDelegateTriggerConditions['required_github_roles'][number]);
      }
    }
  }

  return {
    exclude_draft: bool('exclude_draft', true),
    require_requested_reviewer: bool('require_requested_reviewer', false),
    required_github_roles: requiredRoles,
    required_checks_green: sanitizeStringArray(obj.required_checks_green, 'required_checks_green', 20, 120),
    required_labels_all: sanitizeStringArray(obj.required_labels_all, 'required_labels_all', 20, 50),
    required_labels_none: sanitizeStringArray(obj.required_labels_none, 'required_labels_none', 20, 50),
    require_no_changes_requested: bool('require_no_changes_requested', false),
    require_codeowners_satisfied: bool('require_codeowners_satisfied', false),
    changed_paths_any: sanitizeStringArray(obj.changed_paths_any, 'changed_paths_any', 40, 256),
    rebuttal_require_mention_owner: bool('rebuttal_require_mention_owner', true),
    rebuttal_require_prior_delegate_review: bool('rebuttal_require_prior_delegate_review', true),
    rebuttal_max_rounds_per_head: rebuttalMaxRounds,
  };
}

function normalizeTriggerEvents(raw: unknown): PersonalDelegateTriggerEvent[] {
  if (!Array.isArray(raw) || raw.length > ALLOWED_TRIGGER_EVENTS.length) {
    return fail(400, 'invalid_trigger_events');
  }
  const out: PersonalDelegateTriggerEvent[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const val = typeof item === 'string' ? item.trim() : '';
    if (!VALID_TRIGGER_EVENT_SET.has(val)) fail(400, 'invalid_trigger_events');
    if (!seen.has(val)) {
      seen.add(val);
      out.push(val as PersonalDelegateTriggerEvent);
    }
  }
  return out;
}

function normalizePathPatterns(raw: unknown, field: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 64) return fail(400, 'invalid_field', field);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') fail(400, 'invalid_field', field);
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 256 || CONTROL_CHARS_RE.test(trimmed)) {
      fail(400, 'invalid_field', field);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function mapDelegateRow(row: Record<string, unknown>): PersonalDelegateRecord {
  const rawConditions = parseJsonValue<Record<string, unknown>>(row.trigger_conditions, {});
  const rawMaxRounds = Number(rawConditions.rebuttal_max_rounds_per_head);
  const conditions: PersonalDelegateTriggerConditions = {
    ...defaultTriggerConditions(),
    ...rawConditions,
    required_github_roles: Array.isArray(rawConditions.required_github_roles) ? rawConditions.required_github_roles as PersonalDelegateTriggerConditions['required_github_roles'] : [],
    required_checks_green: Array.isArray(rawConditions.required_checks_green) ? rawConditions.required_checks_green.map(String) : [],
    required_labels_all: Array.isArray(rawConditions.required_labels_all) ? rawConditions.required_labels_all.map(String) : [],
    required_labels_none: Array.isArray(rawConditions.required_labels_none) ? rawConditions.required_labels_none.map(String) : [],
    changed_paths_any: Array.isArray(rawConditions.changed_paths_any) ? rawConditions.changed_paths_any.map(String) : [],
    rebuttal_require_mention_owner: rawConditions.rebuttal_require_mention_owner !== false,
    rebuttal_require_prior_delegate_review: rawConditions.rebuttal_require_prior_delegate_review !== false,
    rebuttal_max_rounds_per_head: Number.isSafeInteger(rawMaxRounds) && rawMaxRounds >= 1 && rawMaxRounds <= 5
      ? rawMaxRounds
      : 2,
  };
  const modelOverrideRaw = parseJsonValue<Record<string, unknown> | null>(row.model_override, null);
  return {
    id: String(row.id),
    owner_principal_id: String(row.owner_principal_id),
    name: String(row.name),
    enabled: Boolean(row.enabled),
    mode: String(row.mode) === 'active' ? 'active' : 'shadow',
    repository_ids: parseJsonValue<string[]>(row.repository_ids, []).map(String),
    skill_ids: parseJsonValue<string[]>(row.skill_ids, []).map(String),
    instruction: String(row.instruction ?? ''),
    model_override: modelOverrideRaw && typeof modelOverrideRaw.model_id === 'string' && modelOverrideRaw.model_id.trim()
      ? { model_id: modelOverrideRaw.model_id.trim() }
      : null,
    trigger_events: parseJsonValue<string[]>(row.trigger_events, []) as PersonalDelegateTriggerEvent[],
    trigger_conditions: conditions,
    filter_script: typeof row.filter_script === 'string' && row.filter_script.trim() ? String(row.filter_script) : null,
    max_script_error_escalations_per_day: Number(
      row.max_script_error_escalations_per_day ?? EVENT_FILTER_LIMITS.default_error_escalations_per_day,
    ),
    allowed_actions: parseJsonValue<string[]>(row.allowed_actions, []).map(String),
    human_only_paths: parseJsonValue<string[]>(row.human_only_paths, []).map(String),
    max_changed_lines: row.max_changed_lines == null ? null : Number(row.max_changed_lines),
    allow_comment_rebuttal_override: Boolean(row.allow_comment_rebuttal_override),
    notify_mode: (['always', 'escalations_only', 'silent'].includes(String(row.notify_mode))
      ? String(row.notify_mode)
      : 'escalations_only') as PersonalDelegateNotifyMode,
    max_runs_per_day: Number(row.max_runs_per_day ?? 50),
    revision: Number(row.revision ?? 1),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

export function mapDelegateRunRow(row: Record<string, unknown>): PersonalDelegateRunRecord {
  return {
    id: String(row.id),
    delegate_id: String(row.delegate_id),
    owner_principal_id: String(row.owner_principal_id),
    repository_id: String(row.repository_id),
    ...(row.repository_full_name ? { repository_full_name: String(row.repository_full_name) } : {}),
    pr_number: Number(row.pr_number),
    head_sha: String(row.head_sha),
    attempt: Number(row.attempt ?? 1),
    trigger_event: String(row.trigger_event),
    trigger_comment_id: row.trigger_comment_id == null ? null : Number(row.trigger_comment_id),
    trigger_context: parseJsonValue<Json | null>(row.trigger_context, null),
    delivery_id: row.delivery_id == null ? null : String(row.delivery_id),
    mode: String(row.mode) === 'active' ? 'active' : 'shadow',
    state: String(row.state) as PersonalDelegateRunState,
    decision: parseJsonValue<Json | null>(row.decision, null),
    script_decision: typeof row.script_decision === 'string' && EVENT_FILTER_DECISION_SET.has(row.script_decision)
      ? (row.script_decision as EventFilterDecision)
      : null,
    script_reason: row.script_reason == null ? null : String(row.script_reason),
    script_tags: parseJsonValue<string[]>(row.script_tags, []).map(String),
    script_error_code: row.script_error_code == null ? null : String(row.script_error_code),
    script_error_line: row.script_error_line == null ? null : Number(row.script_error_line),
    script_error_fingerprint: row.script_error_fingerprint == null ? null : String(row.script_error_fingerprint),
    executed_actions: parseJsonValue<Json[]>(row.executed_actions, []),
    escalation_reason: row.escalation_reason == null ? null : String(row.escalation_reason),
    github_urls: parseJsonValue<string[]>(row.github_urls, []).map(String),
    skill_versions: parseJsonValue<Json[]>(row.skill_versions, []),
    usage: parseJsonValue<Json | null>(row.usage, null),
    created_at: toIso(row.created_at),
    finished_at: row.finished_at == null ? null : toIso(row.finished_at),
  };
}

async function validateRepositoryIdsForOwner(
  store: Store,
  ownerPrincipalId: string,
  rawRepoIds: unknown,
): Promise<string[]> {
  if (!Array.isArray(rawRepoIds) || rawRepoIds.length > 100) {
    return fail(400, 'invalid_repository_ids');
  }
  const repoIds: string[] = [];
  const seen = new Set<string>();
  for (const item of rawRepoIds) {
    const id = typeof item === 'string' || typeof item === 'number' ? String(item).trim() : '';
    if (!id || id.length > 64) fail(400, 'invalid_repository_ids');
    if (!seen.has(id)) {
      seen.add(id);
      repoIds.push(id);
    }
  }
  if (!repoIds.length) return [];

  const profile = resolvePersonalIdentityByPrincipal(store, ownerPrincipalId);
  if (!profile?.github) {
    return fail(403, 'github_identity_required');
  }

  for (const repoId of repoIds) {
    const [repo] = await store.pg.sql`SELECT id, full_name FROM repositories WHERE id = ${repoId} LIMIT 1`;
    if (!repo) return fail(404, 'repository_not_found', repoId);
    const native = await resolveGitHubNativeRepoRole(store, repoId, profile.github.github_user_id);
    if (!native || native.github_role === 'none') {
      return fail(403, 'repository_access_required', String(repo.full_name));
    }
  }
  return repoIds;
}

async function validatePersonalSkillIdsForOwner(
  store: Store,
  ownerPrincipalId: string,
  rawSkillIds: unknown,
): Promise<string[]> {
  if (rawSkillIds === undefined || rawSkillIds === null) return [];
  if (!Array.isArray(rawSkillIds) || rawSkillIds.length > 32) {
    return fail(400, 'invalid_personal_skill_id');
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawSkillIds) {
    if (typeof raw !== 'string') fail(400, 'invalid_personal_skill_id');
    const trimmed = raw.trim();
    const parsed = parseSkillId(trimmed);
    if (!parsed || parsed.scope_kind !== 'personal' || parsed.owner_principal_id !== ownerPrincipalId) {
      fail(400, 'invalid_personal_skill_id', trimmed);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  if (!out.length) return [];
  const rows = await store.pg.sql`
    SELECT id FROM skills
    WHERE id = ANY(${out}::text[])
      AND scope_kind = 'personal'
      AND owner_principal_id = ${ownerPrincipalId}
  `;
  const existing = new Set(rows.map(r => String(r.id)));
  for (const id of out) {
    if (!existing.has(id)) fail(404, 'personal_skill_not_found', id);
  }
  return out;
}

async function validateModelOverride(
  store: Store,
  rawOverride: unknown,
  repositoryIds: readonly string[],
): Promise<PersonalDelegateModelOverride | null> {
  if (rawOverride === undefined || rawOverride === null) return null;
  if (typeof rawOverride !== 'object' || Array.isArray(rawOverride)) {
    return fail(400, 'invalid_model_override');
  }
  const modelId = typeof (rawOverride as Json).model_id === 'string'
    ? String((rawOverride as Json).model_id).trim()
    : '';
  if (!modelId) return null;
  const [model] = await store.pg.sql`
    SELECT id, repository_id, api_key IS NOT NULL AS key_configured FROM models WHERE id = ${modelId} LIMIT 1
  `;
  if (!model) return fail(404, 'model_not_found', modelId);
  if (!model.key_configured) return fail(400, 'model_not_configured', modelId);
  if (model.repository_id !== null && repositoryIds.length > 0 && !repositoryIds.includes(String(model.repository_id))) {
    return fail(403, 'model_not_authorized_for_repositories', modelId);
  }
  return { model_id: modelId };
}

export async function listPersonalDelegates(
  store: Store,
  ownerPrincipalId: string,
): Promise<PersonalDelegateRecord[]> {
  const rows = await store.pg.sql`
    SELECT * FROM personal_delegates
    WHERE owner_principal_id = ${ownerPrincipalId}
    ORDER BY updated_at DESC, id ASC
  `;
  return rows.map(row => mapDelegateRow(row as Record<string, unknown>));
}

export async function getPersonalDelegate(
  store: Store,
  ownerPrincipalId: string,
  delegateId: string,
): Promise<PersonalDelegateRecord> {
  const [row] = await store.pg.sql`
    SELECT * FROM personal_delegates
    WHERE id = ${delegateId} AND owner_principal_id = ${ownerPrincipalId}
    LIMIT 1
  `;
  if (!row) return fail(404, 'personal_delegate_not_found');
  return mapDelegateRow(row as Record<string, unknown>);
}

async function validateOptionalDelegateFilterScript(raw: unknown): Promise<string | null> {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    return fail(400, 'invalid_delegate_filter_script', 'filter_script must be a string');
  }
  if (!raw.trim()) return null;
  const validation = await validateFilterScript(raw);
  if (!validation.valid) {
    return fail(
      400,
      'invalid_delegate_filter_script',
      validation.reason ?? validation.error_code ?? 'invalid filter script',
      {
        error_code: validation.error_code ?? null,
        line: validation.line ?? null,
        column: validation.column ?? null,
        bytes: validation.bytes,
      },
    );
  }
  return raw;
}

function validateDelegateMaxScriptErrorEscalations(
  raw: unknown,
  fallback: number = EVENT_FILTER_LIMITS.default_error_escalations_per_day,
): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  if (
    !Number.isSafeInteger(parsed)
    || parsed < EVENT_FILTER_LIMITS.min_error_escalations_per_day
    || parsed > EVENT_FILTER_LIMITS.max_error_escalations_per_day
  ) {
    return fail(400, 'invalid_field', 'max_script_error_escalations_per_day');
  }
  return parsed;
}

export async function createPersonalDelegate(
  store: Store,
  ownerPrincipalId: string,
  input: Json,
): Promise<PersonalDelegateRecord> {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 120 || CONTROL_CHARS_RE.test(name)) {
    return fail(400, 'invalid_delegate_name');
  }
  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
  const modeRaw = input.mode === undefined ? 'shadow' : String(input.mode).trim();
  if (modeRaw !== 'shadow' && modeRaw !== 'active') return fail(400, 'invalid_delegate_mode');
  const repositoryIds = await validateRepositoryIdsForOwner(store, ownerPrincipalId, input.repository_ids ?? []);
  const skillIds = await validatePersonalSkillIdsForOwner(store, ownerPrincipalId, input.skill_ids ?? []);
  const instruction = typeof input.instruction === 'string' ? input.instruction.trim() : '';
  if (instruction.length > 16_000 || instruction.includes('\0')) fail(400, 'invalid_field', 'instruction');
  const modelOverride = await validateModelOverride(store, input.model_override, repositoryIds);
  const triggerEvents = normalizeTriggerEvents(input.trigger_events ?? []);
  const triggerConditions = normalizeTriggerConditions(input.trigger_conditions);
  const filterScript = await validateOptionalDelegateFilterScript(input.filter_script);
  const maxScriptErrorEscalations = validateDelegateMaxScriptErrorEscalations(input.max_script_error_escalations_per_day);
  const allowedActions = normalizeAllowedActions(input.allowed_actions ?? []);
  const humanOnlyPaths = normalizePathPatterns(input.human_only_paths, 'human_only_paths');
  let maxChangedLines: number | null = null;
  if (input.max_changed_lines !== undefined && input.max_changed_lines !== null && input.max_changed_lines !== '') {
    const parsed = Number(input.max_changed_lines);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1_000_000) {
      fail(400, 'invalid_field', 'max_changed_lines');
    }
    maxChangedLines = parsed;
  }
  const allowCommentRebuttalOverride = input.allow_comment_rebuttal_override === undefined
    ? false
    : typeof input.allow_comment_rebuttal_override === 'boolean'
      ? input.allow_comment_rebuttal_override
      : fail(400, 'invalid_field', 'allow_comment_rebuttal_override') as never;
  const notifyRaw = input.notify_mode === undefined ? 'escalations_only' : String(input.notify_mode).trim();
  if (!['always', 'escalations_only', 'silent'].includes(notifyRaw)) {
    fail(400, 'invalid_field', 'notify_mode');
  }
  const maxRunsRaw = input.max_runs_per_day === undefined ? 50 : Number(input.max_runs_per_day);
  if (!Number.isSafeInteger(maxRunsRaw) || maxRunsRaw < 1 || maxRunsRaw > 500) {
    fail(400, 'invalid_field', 'max_runs_per_day');
  }

  const id = randomId();
  const [inserted] = await store.pg.sql`
    INSERT INTO personal_delegates (
      id, owner_principal_id, name, enabled, mode,
      repository_ids, skill_ids, instruction, model_override,
      trigger_events, trigger_conditions, filter_script, max_script_error_escalations_per_day,
      allowed_actions, human_only_paths, max_changed_lines, allow_comment_rebuttal_override,
      notify_mode, max_runs_per_day,
      revision, created_at, updated_at
    ) VALUES (
      ${id}, ${ownerPrincipalId}, ${name}, ${enabled}, ${modeRaw},
      ${JSON.stringify(repositoryIds)}::text::jsonb,
      ${JSON.stringify(skillIds)}::text::jsonb,
      ${instruction},
      ${modelOverride ? JSON.stringify(modelOverride) : null}::text::jsonb,
      ${JSON.stringify(triggerEvents)}::text::jsonb,
      ${JSON.stringify(triggerConditions)}::text::jsonb,
      ${filterScript},
      ${maxScriptErrorEscalations},
      ${JSON.stringify(allowedActions)}::text::jsonb,
      ${JSON.stringify(humanOnlyPaths)}::text::jsonb,
      ${maxChangedLines},
      ${allowCommentRebuttalOverride},
      ${notifyRaw},
      ${maxRunsRaw},
      1, now(), now()
    )
    RETURNING *
  `;
  store.audit(ownerPrincipalId, 'personal_delegate.created', id, `${modeRaw}:${repositoryIds.length}`);
  return mapDelegateRow(inserted as Record<string, unknown>);
}

export async function updatePersonalDelegate(
  store: Store,
  ownerPrincipalId: string,
  delegateId: string,
  input: Json,
): Promise<PersonalDelegateRecord> {
  const current = await getPersonalDelegate(store, ownerPrincipalId, delegateId);
  if (input.expected_revision !== undefined && Number(input.expected_revision) !== current.revision) {
    return fail(409, 'personal_delegate_revision_conflict', undefined, { current_revision: current.revision });
  }

  const name = input.name === undefined ? current.name : String(input.name ?? '').trim();
  if (!name || name.length > 120 || CONTROL_CHARS_RE.test(name)) {
    return fail(400, 'invalid_delegate_name');
  }
  const enabled = input.enabled === undefined ? current.enabled : Boolean(input.enabled);
  const modeRaw = input.mode === undefined ? current.mode : String(input.mode).trim();
  if (modeRaw !== 'shadow' && modeRaw !== 'active') return fail(400, 'invalid_delegate_mode');

  const repositoryIds = input.repository_ids === undefined
    ? current.repository_ids
    : await validateRepositoryIdsForOwner(store, ownerPrincipalId, input.repository_ids);
  const skillIds = input.skill_ids === undefined
    ? current.skill_ids
    : await validatePersonalSkillIdsForOwner(store, ownerPrincipalId, input.skill_ids);
  const instruction = input.instruction === undefined
    ? current.instruction
    : (typeof input.instruction === 'string' ? input.instruction.trim() : fail(400, 'invalid_field', 'instruction') as never);
  if (instruction.length > 16_000 || instruction.includes('\0')) fail(400, 'invalid_field', 'instruction');
  const modelOverride = input.model_override === undefined
    ? current.model_override
    : await validateModelOverride(store, input.model_override, repositoryIds);
  const triggerEvents = input.trigger_events === undefined
    ? current.trigger_events
    : normalizeTriggerEvents(input.trigger_events);
  const triggerConditions = input.trigger_conditions === undefined
    ? current.trigger_conditions
    : normalizeTriggerConditions(input.trigger_conditions);
  const filterScript = input.filter_script === undefined
    ? current.filter_script
    : await validateOptionalDelegateFilterScript(input.filter_script);
  const maxScriptErrorEscalations = input.max_script_error_escalations_per_day === undefined
    ? current.max_script_error_escalations_per_day
    : validateDelegateMaxScriptErrorEscalations(
        input.max_script_error_escalations_per_day,
        current.max_script_error_escalations_per_day,
      );
  const allowedActions = input.allowed_actions === undefined
    ? current.allowed_actions
    : normalizeAllowedActions(input.allowed_actions);
  const humanOnlyPaths = input.human_only_paths === undefined
    ? current.human_only_paths
    : normalizePathPatterns(input.human_only_paths, 'human_only_paths');
  let maxChangedLines = current.max_changed_lines;
  if (input.max_changed_lines !== undefined) {
    if (input.max_changed_lines === null || input.max_changed_lines === '') {
      maxChangedLines = null;
    } else {
      const parsed = Number(input.max_changed_lines);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1_000_000) {
        fail(400, 'invalid_field', 'max_changed_lines');
      }
      maxChangedLines = parsed;
    }
  }
  const allowCommentRebuttalOverride = input.allow_comment_rebuttal_override === undefined
    ? current.allow_comment_rebuttal_override
    : typeof input.allow_comment_rebuttal_override === 'boolean'
      ? input.allow_comment_rebuttal_override
      : fail(400, 'invalid_field', 'allow_comment_rebuttal_override') as never;
  const notifyRaw = input.notify_mode === undefined ? current.notify_mode : String(input.notify_mode).trim();
  if (!['always', 'escalations_only', 'silent'].includes(notifyRaw)) {
    fail(400, 'invalid_field', 'notify_mode');
  }
  const maxRunsRaw = input.max_runs_per_day === undefined ? current.max_runs_per_day : Number(input.max_runs_per_day);
  if (!Number.isSafeInteger(maxRunsRaw) || maxRunsRaw < 1 || maxRunsRaw > 500) {
    fail(400, 'invalid_field', 'max_runs_per_day');
  }

  const [updated] = await store.pg.sql`
    UPDATE personal_delegates
    SET
      name = ${name},
      enabled = ${enabled},
      mode = ${modeRaw},
      repository_ids = ${JSON.stringify(repositoryIds)}::text::jsonb,
      skill_ids = ${JSON.stringify(skillIds)}::text::jsonb,
      instruction = ${instruction},
      model_override = ${modelOverride ? JSON.stringify(modelOverride) : null}::text::jsonb,
      trigger_events = ${JSON.stringify(triggerEvents)}::text::jsonb,
      trigger_conditions = ${JSON.stringify(triggerConditions)}::text::jsonb,
      filter_script = ${filterScript},
      max_script_error_escalations_per_day = ${maxScriptErrorEscalations},
      allowed_actions = ${JSON.stringify(allowedActions)}::text::jsonb,
      human_only_paths = ${JSON.stringify(humanOnlyPaths)}::text::jsonb,
      max_changed_lines = ${maxChangedLines},
      allow_comment_rebuttal_override = ${allowCommentRebuttalOverride},
      notify_mode = ${notifyRaw},
      max_runs_per_day = ${maxRunsRaw},
      revision = revision + 1,
      updated_at = now()
    WHERE id = ${delegateId}
      AND owner_principal_id = ${ownerPrincipalId}
      AND revision = ${current.revision}
    RETURNING *
  `;
  if (!updated) {
    return fail(409, 'personal_delegate_revision_conflict');
  }
  store.audit(ownerPrincipalId, 'personal_delegate.updated', delegateId, `${modeRaw}:enabled=${enabled}`);
  return mapDelegateRow(updated as Record<string, unknown>);
}

export async function deletePersonalDelegate(
  store: Store,
  ownerPrincipalId: string,
  delegateId: string,
): Promise<{ deleted: true; id: string }> {
  const rows = await store.pg.sql`
    DELETE FROM personal_delegates
    WHERE id = ${delegateId} AND owner_principal_id = ${ownerPrincipalId}
    RETURNING id
  `;
  if (!rows.length) return fail(404, 'personal_delegate_not_found');
  store.audit(ownerPrincipalId, 'personal_delegate.deleted', delegateId);
  return { deleted: true, id: delegateId };
}

export async function listPersonalDelegateRuns(
  store: Store,
  ownerPrincipalId: string,
  delegateId: string,
  options: { limit?: number; offset?: number; state?: string } = {},
): Promise<{ runs: PersonalDelegateRunRecord[]; total: number }> {
  await getPersonalDelegate(store, ownerPrincipalId, delegateId);
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 30)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const stateFilter = options.state && ['queued', 'running', 'completed', 'escalated', 'skipped', 'failed'].includes(options.state)
    ? options.state
    : null;

  const [countRow] = stateFilter
    ? await store.pg.sql`
        SELECT count(*)::int AS total FROM personal_delegate_runs
        WHERE delegate_id = ${delegateId} AND owner_principal_id = ${ownerPrincipalId} AND state = ${stateFilter}
      `
    : await store.pg.sql`
        SELECT count(*)::int AS total FROM personal_delegate_runs
        WHERE delegate_id = ${delegateId} AND owner_principal_id = ${ownerPrincipalId}
      `;

  const rows = stateFilter
    ? await store.pg.sql`
        SELECT r.*, repo.full_name AS repository_full_name
        FROM personal_delegate_runs r
        LEFT JOIN repositories repo ON repo.id = r.repository_id
        WHERE r.delegate_id = ${delegateId} AND r.owner_principal_id = ${ownerPrincipalId} AND r.state = ${stateFilter}
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT ${limit} OFFSET ${offset}
      `
    : await store.pg.sql`
        SELECT r.*, repo.full_name AS repository_full_name
        FROM personal_delegate_runs r
        LEFT JOIN repositories repo ON repo.id = r.repository_id
        WHERE r.delegate_id = ${delegateId} AND r.owner_principal_id = ${ownerPrincipalId}
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT ${limit} OFFSET ${offset}
      `;

  return {
    runs: rows.map(r => mapDelegateRunRow(r as Record<string, unknown>)),
    total: Number(countRow?.total ?? 0),
  };
}

export async function createManualShadowTestRun(
  store: Store,
  ownerPrincipalId: string,
  delegateId: string,
  input: { repository_id: string; pr_number: number; head_sha?: string },
): Promise<PersonalDelegateRunRecord> {
  const delegate = await getPersonalDelegate(store, ownerPrincipalId, delegateId);
  const repoId = String(input.repository_id || '').trim();
  const prNumber = Number(input.pr_number);
  if (!repoId || !Number.isSafeInteger(prNumber) || prNumber < 1) {
    return fail(400, 'invalid_test_run_target');
  }
  const profile = resolvePersonalIdentityByPrincipal(store, ownerPrincipalId);
  if (!profile?.github) return fail(403, 'github_identity_required');
  const native = await resolveGitHubNativeRepoRole(store, repoId, profile.github.github_user_id);
  if (!native || native.github_role === 'none') return fail(403, 'repository_access_required');

  const headSha = typeof input.head_sha === 'string' && input.head_sha.trim()
    ? input.head_sha.trim()
    : 'pending';

  const runId = randomId();
  const [inserted] = await store.pg.transaction(async sql => {
    const [maxRow] = await sql`
      SELECT COALESCE(MAX(attempt), 0)::int AS max_attempt
      FROM personal_delegate_runs
      WHERE delegate_id = ${delegate.id}
        AND repository_id = ${repoId}
        AND pr_number = ${prNumber}
        AND head_sha = ${headSha}
    `;
    const nextAttempt = Number(maxRow?.max_attempt ?? 0) + 1;
    return sql`
      INSERT INTO personal_delegate_runs (
        id, delegate_id, owner_principal_id, repository_id, pr_number, head_sha,
        attempt, trigger_event, delivery_id, mode, state, created_at
      ) VALUES (
        ${runId}, ${delegate.id}, ${ownerPrincipalId}, ${repoId}, ${prNumber}, ${headSha},
        ${nextAttempt}, 'manual.test_run', NULL, 'shadow', 'queued', now()
      )
      RETURNING *
    `;
  });

  store.audit(ownerPrincipalId, 'personal_delegate.test_run_queued', `${delegate.id}:${runId}`, repoId);
  return mapDelegateRunRow(inserted as Record<string, unknown>);
}

export async function listAvailableModelsForPersonalDelegate(
  store: Store,
  ownerPrincipalId: string,
  repositoryIds: readonly string[],
): Promise<Array<{ id: string; provider_name: string | null; model_name: string; repository_id: string | null }>> {
  const profile = resolvePersonalIdentityByPrincipal(store, ownerPrincipalId);
  const authorizedRepoIds: string[] = [];
  if (profile?.github && repositoryIds.length) {
    for (const repoId of repositoryIds) {
      const native = await resolveGitHubNativeRepoRole(store, repoId, profile.github.github_user_id);
      if (native && native.github_role !== 'none') authorizedRepoIds.push(repoId);
    }
  }
  const rows = authorizedRepoIds.length
    ? await store.pg.sql`
        SELECT id, provider_name, model_name, repository_id
        FROM models
        WHERE api_key IS NOT NULL
          AND (repository_id IS NULL OR repository_id = ANY(${authorizedRepoIds}::text[]))
        ORDER BY repository_id NULLS FIRST, model_name ASC, id ASC
      `
    : await store.pg.sql`
        SELECT id, provider_name, model_name, repository_id
        FROM models
        WHERE api_key IS NOT NULL AND repository_id IS NULL
        ORDER BY model_name ASC, id ASC
      `;
  return rows.map(r => ({
    id: String(r.id),
    provider_name: r.provider_name == null ? null : String(r.provider_name),
    model_name: String(r.model_name),
    repository_id: r.repository_id == null ? null : String(r.repository_id),
  }));
}

export interface PersonalDelegateScriptPreviewResult {
  window_days: number;
  scanned_events: number;
  truncated: boolean;
  script_evaluated: number;
  script_counts: Record<EventFilterDecision, number>;
  script_dependencies: EventDataDependency[];
  estimated_triggers: number;
  samples: Array<{
    event_type: string;
    project_id: string;
    repository: string;
    dedup_key: string;
    occurred_at: string;
    decision: EventFilterDecision;
    reason: string;
    tags: string[];
    error_code?: string;
    line?: number | null;
  }>;
}

/**
 * Runs a zero-LLM 7-day dry-run of a candidate personal delegate `filter_script` against recent PR/Check/Review
 * events from `channel_event_feed` and the owner's own historical `personal_delegate_runs`.
 */
export async function previewPersonalDelegateFilterScript(
  store: Store,
  ownerPrincipalId: string,
  input: Json,
): Promise<PersonalDelegateScriptPreviewResult> {
  const repositoryIds = await validateRepositoryIdsForOwner(store, ownerPrincipalId, input.repository_ids ?? []);
  const rawEvents = input.trigger_events;
  const triggerEvents = rawEvents === undefined || rawEvents === null || (Array.isArray(rawEvents) && rawEvents.length === 0)
    ? [...ALLOWED_TRIGGER_EVENTS]
    : normalizeTriggerEvents(rawEvents);
  const filterScript = await validateOptionalDelegateFilterScript(input.filter_script);
  const windowDaysRaw = input.window_days === undefined ? 7 : Number(input.window_days);
  const windowDays = Number.isFinite(windowDaysRaw) ? Math.max(1, Math.min(7, Math.floor(windowDaysRaw))) : 7;
  const limitRaw = input.limit === undefined ? 200 : Number(input.limit);
  const limit = Number.isFinite(limitRaw)
    ? Math.max(1, Math.min(EVENT_FILTER_LIMITS.max_dry_run_events, Math.floor(limitRaw)))
    : 200;

  const emptyCounts: Record<EventFilterDecision, number> = { ignore: 0, match: 0, unknown: 0, error: 0 };
  const deps = filterScript ? detectScriptDataDependencies(filterScript) : [];
  if (!repositoryIds.length) {
    return {
      window_days: windowDays,
      scanned_events: 0,
      truncated: false,
      script_evaluated: 0,
      script_counts: emptyCounts,
      script_dependencies: deps,
      estimated_triggers: 0,
      samples: [],
    };
  }

  const repoRows = await store.pg.sql`
    SELECT id, full_name FROM repositories WHERE id = ANY(${repositoryIds}::text[])
  `;
  const repoNameById = new Map(repoRows.map(r => [String(r.id), String(r.full_name)]));

  const nowMs = Date.now();
  const cutoffMs = nowMs - windowDays * 86_400_000;
  const triggerSet = new Set<string>(triggerEvents);
  const feedEventTypes = new Set<string>(triggerEvents);
  if (triggerSet.has('pull_request_review.submitted')) {
    feedEventTypes.add('pull_request.review_submitted');
  }
  if (triggerSet.has('issue_comment.created')) {
    feedEventTypes.add('issue.commented');
  }

  const envelopes: CanonicalEventEnvelope[] = [];
  const seenDedup = new Set<string>();
  let truncated = false;

  const feedRows = await store.pg.sql`
    SELECT project_id, event_type, dedup_key, payload, created_at
    FROM channel_event_feed
    WHERE project_id = ANY(${repositoryIds}::text[])
      AND event_type = ANY(${[...feedEventTypes]}::text[])
      AND created_at >= ${cutoffMs}
    ORDER BY created_at DESC
    LIMIT ${limit + 1}
  `;
  if (feedRows.length > limit) truncated = true;

  for (const row of feedRows.slice(0, limit)) {
    const projectId = String(row.project_id);
    const repository = repoNameById.get(projectId) ?? projectId;
    const rawEventType = String(row.event_type);
    const payload = parseJsonValue<Json>(row.payload, {});
    const dedupKey = String(row.dedup_key);
    if (rawEventType === 'issue.commented') {
      if (!payload.is_pull_request) continue;
      const prNum = Number(payload.issue_number);
      if (!Number.isSafeInteger(prNum) || prNum < 1) continue;
      seenDedup.add(dedupKey);
      const commentAuthor = typeof payload.author === 'string'
        ? payload.author
        : typeof payload.actor === 'string'
          ? payload.actor
          : null;
      const commentId = Number(payload.comment_id);
      envelopes.push(buildCanonicalEventEnvelope({
        event_type: 'issue_comment.created',
        occurred_at: Number(row.created_at),
        project_id: projectId,
        repository,
        actor: commentAuthor,
        dedup_key: dedupKey,
        data: {
          repository,
          event_type: 'issue_comment.created',
          pr_number: prNum,
          title: typeof payload.title === 'string' ? payload.title.slice(0, 300) : null,
          draft: false,
          state: 'open',
          labels: Array.isArray(payload.labels) ? payload.labels.map(String).slice(0, 30) : [],
          author: typeof payload.issue_author === 'string' ? payload.issue_author : null,
          pr_author: typeof payload.issue_author === 'string' ? payload.issue_author : null,
          comment_id: Number.isSafeInteger(commentId) && commentId >= 1 ? commentId : null,
          comment_author: commentAuthor,
          comment_body_excerpt: typeof payload.comment_body_excerpt === 'string'
            ? payload.comment_body_excerpt.slice(0, 1200)
            : null,
          comment_url: typeof payload.html_url === 'string' ? payload.html_url : null,
          actor: commentAuthor,
          html_url: typeof payload.issue_url === 'string'
            ? payload.issue_url
            : typeof payload.html_url === 'string'
              ? payload.html_url
              : null,
        },
        store,
      }));
      continue;
    }
    const mappedEventType = rawEventType === 'pull_request.review_submitted' && triggerSet.has('pull_request_review.submitted')
      ? 'pull_request_review.submitted'
      : rawEventType;
    seenDedup.add(dedupKey);
    envelopes.push(fromChannelEventItem({
      project_id: projectId,
      repository,
      event_type: mappedEventType,
      dedup_key: dedupKey,
      created_at: Number(row.created_at),
      payload,
    }, store));
  }

  const remaining = limit - envelopes.length;
  if (remaining > 0) {
    const runRows = await store.pg.sql`
      SELECT id, repository_id, pr_number, head_sha, trigger_event, trigger_comment_id, trigger_context, delivery_id, created_at
      FROM personal_delegate_runs
      WHERE owner_principal_id = ${ownerPrincipalId}
        AND repository_id = ANY(${repositoryIds}::text[])
        AND trigger_event = ANY(${triggerEvents}::text[])
        AND created_at >= ${new Date(cutoffMs)}
      ORDER BY created_at DESC
      LIMIT ${remaining + 1}
    `;
    if (runRows.length > remaining) truncated = true;
    for (const row of runRows.slice(0, remaining)) {
      const projectId = String(row.repository_id);
      const repository = repoNameById.get(projectId) ?? projectId;
      const evType = String(row.trigger_event);
      const prNumber = Number(row.pr_number);
      const headSha = String(row.head_sha ?? '');
      const triggerCommentId = row.trigger_comment_id == null ? null : Number(row.trigger_comment_id);
      const triggerCtx = parseJsonValue<Json | null>(row.trigger_context, null);
      const dedupKey = evType === 'issue_comment.created' && triggerCommentId
        ? `delegate:${evType}:pr:${prNumber}:comment:${triggerCommentId}`
        : `delegate:${evType}:pr:${prNumber}:${headSha || String(row.id)}`;
      if (seenDedup.has(dedupKey)) continue;
      seenDedup.add(dedupKey);
      const commentData = evType === 'issue_comment.created'
        ? {
            comment_id: triggerCommentId,
            comment_author: typeof triggerCtx?.author_login === 'string' ? triggerCtx.author_login : null,
            comment_body_excerpt: typeof triggerCtx?.body === 'string' ? triggerCtx.body.slice(0, 1200) : null,
            comment_url: typeof triggerCtx?.html_url === 'string' ? triggerCtx.html_url : null,
          }
        : {};
      envelopes.push(buildCanonicalEventEnvelope({
        event_type: evType,
        occurred_at: row.created_at instanceof Date ? row.created_at : String(row.created_at),
        project_id: projectId,
        repository,
        actor: typeof triggerCtx?.author_login === 'string' ? triggerCtx.author_login : null,
        dedup_key: dedupKey,
        data: {
          repository,
          event_type: evType,
          pr_number: prNumber,
          head_sha: headSha || null,
          draft: false,
          state: 'open',
          labels: [],
          changed_files: [],
          changed_lines: 0,
          check_conclusions: {},
          latest_reviews: [],
          ...commentData,
        },
        store,
      }));
    }
  }

  if (!filterScript) {
    return {
      window_days: windowDays,
      scanned_events: envelopes.length,
      truncated,
      script_evaluated: 0,
      script_counts: { ignore: 0, match: envelopes.length, unknown: 0, error: 0 },
      script_dependencies: [],
      estimated_triggers: envelopes.length,
      samples: envelopes.slice(0, 20).map(ev => ({
        event_type: ev.event_type,
        project_id: ev.project.id,
        repository: ev.project.repository,
        dedup_key: ev.dedup_key,
        occurred_at: ev.occurred_at,
        decision: 'match',
        reason: '未配置筛选脚本，按基础触发条件放行',
        tags: [],
      })),
    };
  }

  const dry = await dryRunFilterScript(filterScript, envelopes);
  return {
    window_days: windowDays,
    scanned_events: envelopes.length,
    truncated: truncated || dry.truncated_by_budget,
    script_evaluated: dry.evaluated,
    script_counts: dry.counts,
    script_dependencies: dry.dependencies,
    estimated_triggers: dry.counts.match + dry.counts.unknown + dry.counts.error,
    samples: dry.results.slice(0, 20).map(item => ({
      event_type: item.event_type,
      project_id: item.project_id,
      repository: item.repository,
      dedup_key: item.dedup_key,
      occurred_at: item.occurred_at,
      decision: item.decision,
      reason: item.reason,
      tags: item.tags,
      ...(item.error_code ? { error_code: item.error_code } : {}),
      ...(item.line != null ? { line: item.line } : {}),
    })),
  };
}
