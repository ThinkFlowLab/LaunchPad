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
  allowed_actions: string[];
  human_only_paths: string[];
  max_changed_lines: number | null;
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
  delivery_id: string | null;
  mode: PersonalDelegateMode;
  state: PersonalDelegateRunState;
  decision: Json | null;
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
  const conditions: PersonalDelegateTriggerConditions = {
    ...defaultTriggerConditions(),
    ...rawConditions,
    required_github_roles: Array.isArray(rawConditions.required_github_roles) ? rawConditions.required_github_roles as PersonalDelegateTriggerConditions['required_github_roles'] : [],
    required_checks_green: Array.isArray(rawConditions.required_checks_green) ? rawConditions.required_checks_green.map(String) : [],
    required_labels_all: Array.isArray(rawConditions.required_labels_all) ? rawConditions.required_labels_all.map(String) : [],
    required_labels_none: Array.isArray(rawConditions.required_labels_none) ? rawConditions.required_labels_none.map(String) : [],
    changed_paths_any: Array.isArray(rawConditions.changed_paths_any) ? rawConditions.changed_paths_any.map(String) : [],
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
    allowed_actions: parseJsonValue<string[]>(row.allowed_actions, []).map(String),
    human_only_paths: parseJsonValue<string[]>(row.human_only_paths, []).map(String),
    max_changed_lines: row.max_changed_lines == null ? null : Number(row.max_changed_lines),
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
    delivery_id: row.delivery_id == null ? null : String(row.delivery_id),
    mode: String(row.mode) === 'active' ? 'active' : 'shadow',
    state: String(row.state) as PersonalDelegateRunState,
    decision: parseJsonValue<Json | null>(row.decision, null),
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
      trigger_events, trigger_conditions, allowed_actions,
      human_only_paths, max_changed_lines, notify_mode, max_runs_per_day,
      revision, created_at, updated_at
    ) VALUES (
      ${id}, ${ownerPrincipalId}, ${name}, ${enabled}, ${modeRaw},
      ${JSON.stringify(repositoryIds)}::text::jsonb,
      ${JSON.stringify(skillIds)}::text::jsonb,
      ${instruction},
      ${modelOverride ? JSON.stringify(modelOverride) : null}::text::jsonb,
      ${JSON.stringify(triggerEvents)}::text::jsonb,
      ${JSON.stringify(triggerConditions)}::text::jsonb,
      ${JSON.stringify(allowedActions)}::text::jsonb,
      ${JSON.stringify(humanOnlyPaths)}::text::jsonb,
      ${maxChangedLines},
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
      allowed_actions = ${JSON.stringify(allowedActions)}::text::jsonb,
      human_only_paths = ${JSON.stringify(humanOnlyPaths)}::text::jsonb,
      max_changed_lines = ${maxChangedLines},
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
