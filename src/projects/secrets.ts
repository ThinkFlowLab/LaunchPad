import { repository, type Actor } from '../app/auth.js';
import { fail, fields, object, randomId, type Json } from '../core/security.js';
import { requireProjectConfigWrite } from './service.js';
import type { OldValue } from '../db/old-sql.js';
import type { Row, Store } from '../storage/database.js';
import { oldRows } from '../tasks/repo/shape.js';
import { lockProjectConfiguration } from './repo/configuration.js';
import type { Queryable } from '../db/database.js';

export const MAX_ENVIRONMENTS_PER_PROJECT = 50;
export const MAX_VARIABLES_PER_ENVIRONMENT = 100;
export const MAX_PLAIN_VALUE_BYTES = 16 * 1024;
export const MAX_SECRET_VALUE_BYTES = 64 * 1024;
export const MAX_SECRET_DESCRIPTION_LENGTH = 500;

export const SECRET_ENV_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const SECRET_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const idPattern = /^[a-f0-9]{48}$/;

export interface ProjectSecretVariableView {
  id: string;
  name: string;
  description: string;
  is_secret: boolean;
  has_value: boolean;
  /** Plaintext value ONLY when !is_secret && has_value; null otherwise. Never contains secret plaintext. */
  value: string | null;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface ProjectSecretEnvironmentView {
  id: string;
  repository_id: string;
  name: string;
  description: string;
  allow_untrusted_pr: boolean;
  version: number;
  variable_count: number;
  secret_count: number;
  pending_count: number;
  variables: ProjectSecretVariableView[];
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface AddProjectSecretsVariableInput {
  name: string;
  description?: string;
  is_secret: boolean;
  value?: string | null;
}

export interface AddProjectSecretsInput {
  environment: string;
  description?: string;
  variables: AddProjectSecretsVariableInput[];
}

export interface AddProjectSecretsResult {
  environment: ProjectSecretEnvironmentView;
  created_environment: boolean;
  added: string[];
  filled: string[];
  existing_pending: string[];
  pending_variables: string[];
  console_path: string;
}

export interface ResolvedProjectSecretValue {
  repository_id: string;
  environment_id: string;
  environment: string;
  variable_id: string;
  variable: string;
  is_secret: boolean;
  value: string;
}

export interface ResolvedProjectSecretEnv {
  repository_id: string;
  environment_id: string;
  environment: string;
  variables: Record<string, string>;
  secret_names: string[];
  pending: string[];
  console_path: string;
}

const now = () => new Date().toISOString();

export function projectSecretsConsolePath(repositoryId: string): string {
  return `#/projects/${repositoryId}/secrets`;
}

// The environments and variables live in PostgreSQL (design/postgresql W9a) and every write goes there (`writeSecrets`).
// The readers below and the task's secret resolution read them in PostgreSQL snapshots (`readSecrets`); the credential
// redactor reads the in-memory credential view (`src/core/credential-view.ts`), which follows each write before its
// transaction returns.

export function validateSecretEnvironmentName(value: unknown, field = 'name'): string {
  if (typeof value !== 'string') return fail(400, 'invalid_secret_env_name', field);
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0') || !SECRET_ENV_NAME_RE.test(trimmed)) {
    return fail(400, 'invalid_secret_env_name', field);
  }
  return trimmed;
}

export function validateSecretVariableName(value: unknown, field = 'name'): string {
  if (typeof value !== 'string') return fail(400, 'invalid_secret_var_name', field);
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0') || !SECRET_VAR_NAME_RE.test(trimmed)) {
    return fail(400, 'invalid_secret_var_name', field);
  }
  return trimmed;
}

function validateDescription(value: unknown, field = 'description'): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.includes('\0')) {
    return fail(400, 'invalid_secret_description', field);
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_SECRET_DESCRIPTION_LENGTH) {
    return fail(400, 'invalid_secret_description', field);
  }
  return trimmed;
}

function validateBoolean(value: unknown, field: string, fallback?: boolean): boolean {
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    return fail(400, 'invalid_field', field);
  }
  if (typeof value !== 'boolean') return fail(400, 'invalid_field', field);
  return value;
}

function validateExpectedVersion(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    return fail(400, 'expected_version_required', 'expected_version');
  }
  return Number(value);
}

function validateValueString(value: unknown, isSecret: boolean, field = 'value'): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    return fail(400, 'invalid_secret_value', field);
  }
  if (isSecret && value.length === 0) {
    return fail(400, 'invalid_secret_value', field);
  }
  const bytes = Buffer.byteLength(value, 'utf8');
  const limit = isSecret ? MAX_SECRET_VALUE_BYTES : MAX_PLAIN_VALUE_BYTES;
  if (bytes > limit) {
    return fail(400, isSecret ? 'secret_value_too_large' : 'plain_value_too_large', field, { limit, length: bytes });
  }
  return value;
}

function sealSecretValue(store: Store, varId: string, value: string): string {
  return store.secrets.seal({ value }, `project-secret:${varId}`);
}

export function openSecretVariableValue(store: Store, row: Row): string {
  if (row.has_value !== 1) return fail(409, 'secret_value_pending');
  if (row.is_secret === 1) {
    if (typeof row.value_sealed !== 'string' || !row.value_sealed) {
      return fail(500, 'secret_value_corrupted');
    }
    const opened = store.secrets.open(row.value_sealed, `project-secret:${String(row.id)}`);
    if (typeof opened?.value !== 'string') return fail(500, 'secret_value_corrupted');
    return opened.value;
  }
  return typeof row.value_plain === 'string' ? row.value_plain : '';
}

function projectVariableRow(row: Row): ProjectSecretVariableView {
  const isSecret = row.is_secret === 1;
  const hasValue = row.has_value === 1;
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    is_secret: isSecret,
    has_value: hasValue,
    value: !isSecret && hasValue ? String(row.value_plain ?? '') : null,
    created_by: String(row.created_by),
    updated_by: String(row.updated_by),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function projectEnvironmentRow(envRow: Row, varRows: Row[]): ProjectSecretEnvironmentView {
  const variables = varRows.map(projectVariableRow);
  let secretCount = 0;
  let pendingCount = 0;
  for (const item of variables) {
    if (item.is_secret) secretCount++;
    if (!item.has_value) pendingCount++;
  }
  return {
    id: String(envRow.id),
    repository_id: String(envRow.repository_id),
    name: String(envRow.name),
    description: String(envRow.description ?? ''),
    allow_untrusted_pr: envRow.allow_untrusted_pr === 1,
    version: Number(envRow.version),
    variable_count: variables.length,
    secret_count: secretCount,
    pending_count: pendingCount,
    variables,
    created_by: String(envRow.created_by),
    updated_by: String(envRow.updated_by),
    created_at: String(envRow.created_at),
    updated_at: String(envRow.updated_at),
  };
}

async function loadEnvironmentView(db: SecretRows, envRow: Row): Promise<ProjectSecretEnvironmentView> {
  const vars = await db.all(
    'SELECT * FROM project_secret_variables WHERE environment_id=? ORDER BY name_lower ASC, id ASC',
    String(envRow.id),
  );
  return projectEnvironmentRow(envRow, vars);
}

/**
 * The writers' statements, in SQLite's syntax as before, run in their PostgreSQL transaction: rows come back in the old
 * shape (ISO text for times), and an audit entry is written once the transaction commits.
 */
interface SecretRows {
  get(text: string, ...params: OldValue[]): Promise<Row | undefined>;
  all(text: string, ...params: OldValue[]): Promise<Row[]>;
  run(text: string, ...params: OldValue[]): Promise<{ changes: number }>;
  audit(actor: string, action: string, resource: string, repositoryId: string): Promise<void>;
}

/**
 * Runs a write of a project's secret environments in one PostgreSQL transaction (design/postgresql W9a). It takes the
 * project configuration lock first, so the writers of one project apply one at a time: the version checks, the name
 * checks and the per-project limits read what the previous writer committed. The credential redactor refreshes once it
 * commits.
 */
// `?` placeholders become `$n`; the statements hold no other question marks.
function placeholders(sql: Queryable, text: string, params: OldValue[]) {
  let n = 0;
  return sql.unsafe(text.replace(/\?/g, () => '$' + ++n), params as never[]);
}

/**
 * Runs the reads of one answer in a single snapshot, so an environment and its variables come from the same commit;
 * rows have the same old shape as the writers'.
 */
function readSecrets<T>(store: Store, work: (db: Pick<SecretRows, 'get' | 'all'>) => Promise<T>): Promise<T> {
  return store.pg.transaction(sql => {
    const query = (text: string, params: OldValue[]) => placeholders(sql, text, params);
    return work({
      get: async (text, ...params) => oldRows(await query(text, params))[0] as Row | undefined,
      all: async (text, ...params) => oldRows(await query(text, params)) as Row[],
    });
  }, { isolation: 'repeatable read', readOnly: true });
}

async function writeSecrets<T>(store: Store, repositoryId: string, work: (db: SecretRows) => Promise<T>): Promise<T> {
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const query = (text: string, params: OldValue[]) => placeholders(sql, text, params);
    const result = await work({
      get: async (text, ...params) => oldRows(await query(text, params))[0] as Row | undefined,
      all: async (text, ...params) => oldRows(await query(text, params)) as Row[],
      run: async (text, ...params) => ({ changes: (await query(text, params)).count }),
      audit: async (actor, action, resource, repository) => store.audit(actor, action, resource, repository),
    });
    await store.changes.changed('project_secret_variables');
    return result;
  });
}

/**
 * Lists project secret environments and variable metadata (plain values included; secret values are NEVER returned).
 * When `options.trusted === false`, environments with `allow_untrusted_pr = 0` are omitted.
 */
export async function listProjectSecretEnvironments(
  store: Store,
  repositoryId: string,
  options: { trusted?: boolean; environment?: string } = {},
): Promise<ProjectSecretEnvironmentView[]> {
  return (await projectSecretEnvironments(store, [repositoryId], options)).get(repositoryId) ?? [];
}

/** The environments of several projects (an assistant's whole scope) in two queries, by project. */
export async function projectSecretEnvironments(
  store: Store,
  repositoryIds: string[],
  options: { trusted?: boolean; environment?: string } = {},
): Promise<Map<string, ProjectSecretEnvironmentView[]>> {
  const byProject = new Map<string, ProjectSecretEnvironmentView[]>();
  if (!repositoryIds.length) return byProject;
  const trusted = options.trusted !== false;
  const envFilter = typeof options.environment === 'string' && options.environment.trim()
    ? options.environment.trim().toLowerCase()
    : null;
  // Byte order, as the SQLite copies sorted the names.
  const [envRows, varRows] = await readSecrets(store, async db => {
    const envRows = await db.all(
      `SELECT * FROM project_secret_environments
       WHERE repository_id=ANY(?::text[]) ${envFilter === null ? '' : 'AND name_lower=?'} ${trusted ? '' : 'AND allow_untrusted_pr=1'}
       ORDER BY name_lower COLLATE "C", id COLLATE "C"`,
      repositoryIds as never, ...(envFilter === null ? [] : [envFilter]),
    );
    if (!envRows.length) return [envRows, []];
    return [envRows, await db.all(
      `SELECT * FROM project_secret_variables WHERE environment_id=ANY(?::text[]) ORDER BY name_lower COLLATE "C", id COLLATE "C"`,
      envRows.map(row => String(row.id)) as never,
    )];
  });
  const byEnv = new Map<string, Row[]>();
  for (const row of varRows) {
    const envId = String(row.environment_id);
    let list = byEnv.get(envId);
    if (!list) {
      list = [];
      byEnv.set(envId, list);
    }
    list.push(row);
  }
  for (const envRow of envRows) {
    const project = String(envRow.repository_id);
    let list = byProject.get(project);
    if (!list) {
      list = [];
      byProject.set(project, list);
    }
    list.push(projectEnvironmentRow(envRow, byEnv.get(String(envRow.id)) ?? []));
  }
  return byProject;
}

export async function getProjectSecretEnvironment(store: Store, repositoryId: string, envId: string): Promise<ProjectSecretEnvironmentView | null> {
  if (!idPattern.test(envId)) return null;
  return readSecrets(store, async db => {
    const envRow = await db.get('SELECT * FROM project_secret_environments WHERE id=? AND repository_id=?', envId, repositoryId);
    if (!envRow) return null;
    return projectEnvironmentRow(envRow, await db.all('SELECT * FROM project_secret_variables WHERE environment_id=? ORDER BY name_lower COLLATE "C", id COLLATE "C"', envId));
  });
}

function assertEnvVersion(envRow: Row | undefined, expectedVersion: number): Row {
  if (!envRow) return fail(404, 'project_secret_env_not_found');
  const current = Number(envRow.version);
  if (current !== expectedVersion) {
    return fail(409, 'project_secret_version_conflict', 'expected_version', { current_version: current });
  }
  return envRow;
}

function prepareNewVariable(
  store: Store,
  raw: unknown,
  indexField: string,
): {
  id: string;
  name: string;
  nameLower: string;
  description: string;
  isSecret: boolean;
  hasValue: boolean;
  valuePlain: string | null;
  valueSealed: string | null;
} {
  const item = object(raw);
  fields(item, ['name', 'description', 'is_secret', 'value']);
  const name = validateSecretVariableName(item.name, `${indexField}.name`);
  const description = validateDescription(item.description, `${indexField}.description`);
  const isSecret = validateBoolean(item.is_secret, `${indexField}.is_secret`, false);
  const id = randomId();
  let hasValue = false;
  let valuePlain: string | null = null;
  let valueSealed: string | null = null;
  if (item.value !== undefined && item.value !== null) {
    const checked = validateValueString(item.value, isSecret, `${indexField}.value`);
    hasValue = true;
    if (isSecret) valueSealed = sealSecretValue(store, id, checked);
    else valuePlain = checked;
  }
  return { id, name, nameLower: name.toLowerCase(), description, isSecret, hasValue, valuePlain, valueSealed };
}

function computeVariableUpdate(
  store: Store,
  existing: Row,
  input: {
    name?: unknown;
    description?: unknown;
    is_secret?: unknown;
    value?: unknown;
    clear_value?: unknown;
  },
  fieldPrefix = '',
): {
  name: string;
  nameLower: string;
  description: string;
  isSecret: boolean;
  hasValue: boolean;
  valuePlain: string | null;
  valueSealed: string | null;
  rotatedSecret: boolean;
} {
  const prefix = fieldPrefix ? `${fieldPrefix}.` : '';
  const name = input.name !== undefined
    ? validateSecretVariableName(input.name, `${prefix}name`)
    : String(existing.name);
  const description = input.description !== undefined
    ? validateDescription(input.description, `${prefix}description`)
    : String(existing.description ?? '');
  const prevSecret = existing.is_secret === 1;
  const prevHasValue = existing.has_value === 1;
  const isSecret = input.is_secret !== undefined
    ? validateBoolean(input.is_secret, `${prefix}is_secret`)
    : prevSecret;
  const clearValue = input.clear_value !== undefined
    ? validateBoolean(input.clear_value, `${prefix}clear_value`)
    : false;
  if (clearValue && input.value !== undefined && input.value !== null) {
    return fail(400, 'invalid_secret_value', `${prefix}value`);
  }

  const clearing = clearValue || input.value === null;
  const supplyingValue = !clearing && input.value !== undefined;
  const varId = String(existing.id);

  let hasValue = prevHasValue;
  let valuePlain: string | null = existing.value_plain === null || existing.value_plain === undefined ? null : String(existing.value_plain);
  let valueSealed: string | null = existing.value_sealed === null || existing.value_sealed === undefined ? null : String(existing.value_sealed);
  let rotatedSecret = false;

  if (clearing) {
    hasValue = false;
    valuePlain = null;
    valueSealed = null;
  } else if (prevSecret && !isSecret) {
    // Secret -> plain transition MUST NEVER disclose the previously sealed secret.
    if (supplyingValue) {
      const checked = validateValueString(input.value, false, `${prefix}value`);
      hasValue = true;
      valuePlain = checked;
      valueSealed = null;
    } else if (prevHasValue) {
      return fail(400, 'secret_to_plain_requires_value', `${prefix}value`);
    } else {
      hasValue = false;
      valuePlain = null;
      valueSealed = null;
    }
  } else if (!prevSecret && isSecret) {
    // Plain -> secret transition.
    if (supplyingValue) {
      const checked = validateValueString(input.value, true, `${prefix}value`);
      hasValue = true;
      valuePlain = null;
      valueSealed = sealSecretValue(store, varId, checked);
    } else if (prevHasValue) {
      const existingPlain = String(existing.value_plain ?? '');
      const checked = validateValueString(existingPlain, true, `${prefix}value`);
      hasValue = true;
      valuePlain = null;
      valueSealed = sealSecretValue(store, varId, checked);
    } else {
      hasValue = false;
      valuePlain = null;
      valueSealed = null;
    }
  } else if (isSecret) {
    // Secret -> secret.
    if (supplyingValue) {
      const checked = validateValueString(input.value, true, `${prefix}value`);
      rotatedSecret = prevHasValue;
      hasValue = true;
      valuePlain = null;
      valueSealed = sealSecretValue(store, varId, checked);
    }
  } else {
    // Plain -> plain.
    if (supplyingValue) {
      const checked = validateValueString(input.value, false, `${prefix}value`);
      hasValue = true;
      valuePlain = checked;
      valueSealed = null;
    }
  }

  return {
    name,
    nameLower: name.toLowerCase(),
    description,
    isSecret,
    hasValue,
    valuePlain,
    valueSealed,
    rotatedSecret,
  };
}

export async function createProjectSecretEnvironment(
  store: Store,
  repositoryId: string,
  rawInput: unknown,
  actorId: string,
): Promise<ProjectSecretEnvironmentView> {
  const input = object(rawInput);
  fields(input, ['name', 'description', 'allow_untrusted_pr', 'variables']);
  const name = validateSecretEnvironmentName(input.name, 'name');
  const nameLower = name.toLowerCase();
  const description = validateDescription(input.description, 'description');
  const allowUntrustedPr = validateBoolean(input.allow_untrusted_pr, 'allow_untrusted_pr', false);

  let preparedVars: ReturnType<typeof prepareNewVariable>[] = [];
  if (input.variables !== undefined) {
    if (!Array.isArray(input.variables)) return fail(400, 'invalid_field', 'variables');
    if (input.variables.length > MAX_VARIABLES_PER_ENVIRONMENT) {
      return fail(400, 'project_secret_var_limit', 'variables', { limit: MAX_VARIABLES_PER_ENVIRONMENT });
    }
    const seen = new Set<string>();
    preparedVars = input.variables.map((item, idx) => {
      const prepared = prepareNewVariable(store, item, `variables[${idx}]`);
      if (seen.has(prepared.nameLower)) {
        return fail(400, 'duplicate_secret_variable', `variables[${idx}].name`);
      }
      seen.add(prepared.nameLower);
      return prepared;
    });
  }

  return writeSecrets(store, repositoryId, async db => {
    const count = Number((await db.get('SELECT COUNT(*) AS count FROM project_secret_environments WHERE repository_id=?', repositoryId))?.count ?? 0);
    if (count >= MAX_ENVIRONMENTS_PER_PROJECT) {
      return fail(400, 'project_secret_env_limit', 'name', { limit: MAX_ENVIRONMENTS_PER_PROJECT });
    }
    const duplicate = await db.get(
      'SELECT id FROM project_secret_environments WHERE repository_id=? AND name_lower=?',
      repositoryId,
      nameLower,
    );
    if (duplicate) return fail(409, 'project_secret_env_exists', 'name');

    const envId = randomId();
    const ts = now();
    await db.run(
      `INSERT INTO project_secret_environments
        (id, repository_id, name, name_lower, description, allow_untrusted_pr, version, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      envId,
      repositoryId,
      name,
      nameLower,
      description,
      allowUntrustedPr ? 1 : 0,
      actorId,
      actorId,
      ts,
      ts,
    );
    for (const v of preparedVars) {
      await db.run(
        `INSERT INTO project_secret_variables
          (id, environment_id, repository_id, name, name_lower, description, is_secret, has_value, value_plain, value_sealed, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        v.id,
        envId,
        repositoryId,
        v.name,
        v.nameLower,
        v.description,
        v.isSecret ? 1 : 0,
        v.hasValue ? 1 : 0,
        v.valuePlain,
        v.valueSealed,
        actorId,
        actorId,
        ts,
        ts,
      );
    }
    await db.audit(actorId, 'project_secret_env.created', envId, repositoryId);
    const created = (await db.get('SELECT * FROM project_secret_environments WHERE id=?', envId))!;
    return await loadEnvironmentView(db, created);
  });
}

export async function updateProjectSecretEnvironment(
  store: Store,
  repositoryId: string,
  envId: string,
  rawInput: unknown,
  actorId: string,
): Promise<ProjectSecretEnvironmentView> {
  if (!idPattern.test(envId)) return fail(404, 'project_secret_env_not_found');
  const input = object(rawInput);
  fields(input, ['expected_version', 'name', 'description', 'allow_untrusted_pr', 'variables']);
  const expectedVersion = validateExpectedVersion(input.expected_version);
  const nextName = input.name !== undefined ? validateSecretEnvironmentName(input.name, 'name') : undefined;
  const nextDescription = input.description !== undefined ? validateDescription(input.description, 'description') : undefined;
  const nextAllowUntrusted = input.allow_untrusted_pr !== undefined ? validateBoolean(input.allow_untrusted_pr, 'allow_untrusted_pr') : undefined;
  if (input.variables !== undefined) {
    if (!Array.isArray(input.variables)) return fail(400, 'invalid_field', 'variables');
    if (input.variables.length > MAX_VARIABLES_PER_ENVIRONMENT) {
      return fail(400, 'project_secret_var_limit', 'variables', { limit: MAX_VARIABLES_PER_ENVIRONMENT });
    }
  }

  return writeSecrets(store, repositoryId, async db => {
    const existing = assertEnvVersion(
      await db.get('SELECT * FROM project_secret_environments WHERE id=? AND repository_id=?', envId, repositoryId),
      expectedVersion,
    );
    const name = nextName ?? String(existing.name);
    const nameLower = name.toLowerCase();
    const description = nextDescription ?? String(existing.description ?? '');
    const allowUntrusted = nextAllowUntrusted !== undefined ? nextAllowUntrusted : existing.allow_untrusted_pr === 1;

    if (nameLower !== String(existing.name_lower)) {
      const conflict = await db.get(
        'SELECT id FROM project_secret_environments WHERE repository_id=? AND name_lower=? AND id!=?',
        repositoryId,
        nameLower,
        envId,
      );
      if (conflict) return fail(409, 'project_secret_env_exists', 'name');
    }

    const ts = now();
    if (input.variables !== undefined) {
      const existingVars = await db.all('SELECT * FROM project_secret_variables WHERE environment_id=?', envId);
      const byId = new Map(existingVars.map(row => [String(row.id), row]));
      const seenNames = new Set<string>();
      const keptIds = new Set<string>();
      const toUpdate: Array<{ id: string; computed: ReturnType<typeof computeVariableUpdate> }> = [];
      const toInsert: Array<ReturnType<typeof prepareNewVariable>> = [];

      for (let idx = 0; idx < (input.variables as unknown[]).length; idx++) {
        const item = object((input.variables as unknown[])[idx]);
        fields(item, ['id', 'name', 'description', 'is_secret', 'value', 'clear_value']);
        if (item.id !== undefined && item.id !== null) {
          if (typeof item.id !== 'string' || !idPattern.test(item.id) || !byId.has(item.id) || keptIds.has(item.id)) {
            return fail(400, 'project_secret_var_not_found', `variables[${idx}].id`);
          }
          const current = byId.get(item.id)!;
          const computed = computeVariableUpdate(store, current, item, `variables[${idx}]`);
          if (seenNames.has(computed.nameLower)) {
            return fail(400, 'duplicate_secret_variable', `variables[${idx}].name`);
          }
          seenNames.add(computed.nameLower);
          keptIds.add(item.id);
          toUpdate.push({ id: item.id, computed });
        } else {
          if (item.clear_value !== undefined) return fail(400, 'unknown_field', `variables[${idx}].clear_value`);
          const prepared = prepareNewVariable(store, {
            name: item.name,
            ...(item.description !== undefined ? { description: item.description } : {}),
            ...(item.is_secret !== undefined ? { is_secret: item.is_secret } : {}),
            ...(item.value !== undefined ? { value: item.value } : {}),
          }, `variables[${idx}]`);
          if (seenNames.has(prepared.nameLower)) {
            return fail(400, 'duplicate_secret_variable', `variables[${idx}].name`);
          }
          seenNames.add(prepared.nameLower);
          toInsert.push(prepared);
        }
      }

      // Delete omitted variables first so renamed variables do not hit UNIQUE(environment_id, name_lower).
      for (const old of existingVars) {
        if (!keptIds.has(String(old.id))) {
          await db.run('DELETE FROM project_secret_variables WHERE id=?', String(old.id));
        }
      }
      // Temporarily park existing names if renaming in-place to avoid swap collisions.
      for (const entry of toUpdate) {
        await db.run(
          'UPDATE project_secret_variables SET name_lower=? WHERE id=?',
          `__tmp_${entry.id}`,
          entry.id,
        );
      }
      for (const entry of toUpdate) {
        const c = entry.computed;
        await db.run(
          `UPDATE project_secret_variables
           SET name=?, name_lower=?, description=?, is_secret=?, has_value=?, value_plain=?, value_sealed=?, updated_by=?, updated_at=?
           WHERE id=?`,
          c.name,
          c.nameLower,
          c.description,
          c.isSecret ? 1 : 0,
          c.hasValue ? 1 : 0,
          c.valuePlain,
          c.valueSealed,
          actorId,
          ts,
          entry.id,
        );
      }
      for (const v of toInsert) {
        await db.run(
          `INSERT INTO project_secret_variables
            (id, environment_id, repository_id, name, name_lower, description, is_secret, has_value, value_plain, value_sealed, created_by, updated_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          v.id,
          envId,
          repositoryId,
          v.name,
          v.nameLower,
          v.description,
          v.isSecret ? 1 : 0,
          v.hasValue ? 1 : 0,
          v.valuePlain,
          v.valueSealed,
          actorId,
          actorId,
          ts,
          ts,
        );
      }
    }

    const updated = await db.run(
      `UPDATE project_secret_environments
       SET name=?, name_lower=?, description=?, allow_untrusted_pr=?, version=version+1, updated_by=?, updated_at=?
       WHERE id=? AND repository_id=? AND version=?`,
      name,
      nameLower,
      description,
      allowUntrusted ? 1 : 0,
      actorId,
      ts,
      envId,
      repositoryId,
      expectedVersion,
    );
    if (!updated.changes) {
      return fail(409, 'project_secret_version_conflict', 'expected_version');
    }
    await db.audit(actorId, 'project_secret_env.updated', envId, repositoryId);
    const fresh = (await db.get('SELECT * FROM project_secret_environments WHERE id=?', envId))!;
    return await loadEnvironmentView(db, fresh);
  });
}

export async function deleteProjectSecretEnvironment(
  store: Store,
  repositoryId: string,
  envId: string,
  rawInput: unknown,
  actorId: string,
): Promise<{ deleted: true; id: string }> {
  if (!idPattern.test(envId)) return fail(404, 'project_secret_env_not_found');
  const input = object(rawInput);
  fields(input, ['expected_version']);
  const expectedVersion = validateExpectedVersion(input.expected_version);

  return writeSecrets(store, repositoryId, async db => {
    assertEnvVersion(
      await db.get('SELECT * FROM project_secret_environments WHERE id=? AND repository_id=?', envId, repositoryId),
      expectedVersion,
    );
    await db.run('DELETE FROM project_secret_variables WHERE environment_id=?', envId);
    const removed = await db.run(
      'DELETE FROM project_secret_environments WHERE id=? AND repository_id=? AND version=?',
      envId,
      repositoryId,
      expectedVersion,
    );
    if (!removed.changes) return fail(409, 'project_secret_version_conflict', 'expected_version');
    await db.audit(actorId, 'project_secret_env.deleted', envId, repositoryId);
    return { deleted: true, id: envId };
  });
}

export async function createProjectSecretVariable(
  store: Store,
  repositoryId: string,
  envId: string,
  rawInput: unknown,
  actorId: string,
): Promise<{ environment: ProjectSecretEnvironmentView; variable: ProjectSecretVariableView }> {
  if (!idPattern.test(envId)) return fail(404, 'project_secret_env_not_found');
  const input = object(rawInput);
  fields(input, ['expected_version', 'name', 'description', 'is_secret', 'value']);
  const expectedVersion = validateExpectedVersion(input.expected_version);
  const prepared = prepareNewVariable(store, {
    name: input.name,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.is_secret !== undefined ? { is_secret: input.is_secret } : {}),
    ...(input.value !== undefined ? { value: input.value } : {}),
  }, 'variable');

  return writeSecrets(store, repositoryId, async db => {
    assertEnvVersion(
      await db.get('SELECT * FROM project_secret_environments WHERE id=? AND repository_id=?', envId, repositoryId),
      expectedVersion,
    );
    const count = Number((await db.get('SELECT COUNT(*) AS count FROM project_secret_variables WHERE environment_id=?', envId))?.count ?? 0);
    if (count >= MAX_VARIABLES_PER_ENVIRONMENT) {
      return fail(400, 'project_secret_var_limit', 'name', { limit: MAX_VARIABLES_PER_ENVIRONMENT });
    }
    const existing = await db.get(
      'SELECT id FROM project_secret_variables WHERE environment_id=? AND name_lower=?',
      envId,
      prepared.nameLower,
    );
    if (existing) return fail(409, 'project_secret_var_exists', 'name');

    const ts = now();
    await db.run(
      `INSERT INTO project_secret_variables
        (id, environment_id, repository_id, name, name_lower, description, is_secret, has_value, value_plain, value_sealed, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      prepared.id,
      envId,
      repositoryId,
      prepared.name,
      prepared.nameLower,
      prepared.description,
      prepared.isSecret ? 1 : 0,
      prepared.hasValue ? 1 : 0,
      prepared.valuePlain,
      prepared.valueSealed,
      actorId,
      actorId,
      ts,
      ts,
    );
    const bumped = await db.run(
      'UPDATE project_secret_environments SET version=version+1, updated_by=?, updated_at=? WHERE id=? AND repository_id=? AND version=?',
      actorId,
      ts,
      envId,
      repositoryId,
      expectedVersion,
    );
    if (!bumped.changes) return fail(409, 'project_secret_version_conflict', 'expected_version');
    await db.audit(actorId, 'project_secret_env.variable_created', `${envId}:${prepared.name}`, repositoryId);
    const envRow = (await db.get('SELECT * FROM project_secret_environments WHERE id=?', envId))!;
    const varRow = (await db.get('SELECT * FROM project_secret_variables WHERE id=?', prepared.id))!;
    return {
      environment: await loadEnvironmentView(db, envRow),
      variable: projectVariableRow(varRow),
    };
  });
}

export async function updateProjectSecretVariable(
  store: Store,
  repositoryId: string,
  envId: string,
  varId: string,
  rawInput: unknown,
  actorId: string,
): Promise<{ environment: ProjectSecretEnvironmentView; variable: ProjectSecretVariableView }> {
  if (!idPattern.test(envId)) return fail(404, 'project_secret_env_not_found');
  if (!idPattern.test(varId)) return fail(404, 'project_secret_var_not_found');
  const input = object(rawInput);
  fields(input, ['expected_version', 'name', 'description', 'is_secret', 'value', 'clear_value']);
  const expectedVersion = validateExpectedVersion(input.expected_version);

  return writeSecrets(store, repositoryId, async db => {
    assertEnvVersion(
      await db.get('SELECT * FROM project_secret_environments WHERE id=? AND repository_id=?', envId, repositoryId),
      expectedVersion,
    );
    const existing = await db.get(
      'SELECT * FROM project_secret_variables WHERE id=? AND environment_id=? AND repository_id=?',
      varId,
      envId,
      repositoryId,
    );
    if (!existing) return fail(404, 'project_secret_var_not_found');

    const computed = computeVariableUpdate(store, existing, input);
    if (computed.nameLower !== String(existing.name_lower)) {
      const conflict = await db.get(
        'SELECT id FROM project_secret_variables WHERE environment_id=? AND name_lower=? AND id!=?',
        envId,
        computed.nameLower,
        varId,
      );
      if (conflict) return fail(409, 'project_secret_var_exists', 'name');
    }

    const ts = now();
    await db.run(
      `UPDATE project_secret_variables
       SET name=?, name_lower=?, description=?, is_secret=?, has_value=?, value_plain=?, value_sealed=?, updated_by=?, updated_at=?
       WHERE id=?`,
      computed.name,
      computed.nameLower,
      computed.description,
      computed.isSecret ? 1 : 0,
      computed.hasValue ? 1 : 0,
      computed.valuePlain,
      computed.valueSealed,
      actorId,
      ts,
      varId,
    );
    const bumped = await db.run(
      'UPDATE project_secret_environments SET version=version+1, updated_by=?, updated_at=? WHERE id=? AND repository_id=? AND version=?',
      actorId,
      ts,
      envId,
      repositoryId,
      expectedVersion,
    );
    if (!bumped.changes) return fail(409, 'project_secret_version_conflict', 'expected_version');
    await db.audit(
      actorId,
      computed.rotatedSecret ? 'project_secret_env.secret_rotated' : 'project_secret_env.variable_updated',
      `${envId}:${computed.name}`,
      repositoryId,
    );
    const envRow = (await db.get('SELECT * FROM project_secret_environments WHERE id=?', envId))!;
    const varRow = (await db.get('SELECT * FROM project_secret_variables WHERE id=?', varId))!;
    return {
      environment: await loadEnvironmentView(db, envRow),
      variable: projectVariableRow(varRow),
    };
  });
}

export async function deleteProjectSecretVariable(
  store: Store,
  repositoryId: string,
  envId: string,
  varId: string,
  rawInput: unknown,
  actorId: string,
): Promise<{ environment: ProjectSecretEnvironmentView }> {
  if (!idPattern.test(envId)) return fail(404, 'project_secret_env_not_found');
  if (!idPattern.test(varId)) return fail(404, 'project_secret_var_not_found');
  const input = object(rawInput);
  fields(input, ['expected_version']);
  const expectedVersion = validateExpectedVersion(input.expected_version);

  return writeSecrets(store, repositoryId, async db => {
    assertEnvVersion(
      await db.get('SELECT * FROM project_secret_environments WHERE id=? AND repository_id=?', envId, repositoryId),
      expectedVersion,
    );
    const existing = await db.get(
      'SELECT id, name FROM project_secret_variables WHERE id=? AND environment_id=? AND repository_id=?',
      varId,
      envId,
      repositoryId,
    );
    if (!existing) return fail(404, 'project_secret_var_not_found');
    await db.run('DELETE FROM project_secret_variables WHERE id=?', varId);
    const ts = now();
    const bumped = await db.run(
      'UPDATE project_secret_environments SET version=version+1, updated_by=?, updated_at=? WHERE id=? AND repository_id=? AND version=?',
      actorId,
      ts,
      envId,
      repositoryId,
      expectedVersion,
    );
    if (!bumped.changes) return fail(409, 'project_secret_version_conflict', 'expected_version');
    await db.audit(actorId, 'project_secret_env.variable_deleted', `${envId}:${String(existing.name)}`, repositoryId);
    const envRow = (await db.get('SELECT * FROM project_secret_environments WHERE id=?', envId))!;
    return { environment: await loadEnvironmentView(db, envRow) };
  });
}

/**
 * Additive creation used by `bot-secret add`, project task tools, and the management assistant.
 * Creates the environment if absent (always with allow_untrusted_pr=0), adds new variables (with or without values),
 * optionally fills existing pending placeholders (without downgrading secret->plain), and NEVER overwrites
 * already-filled variables.
 */
export async function addProjectSecretVariables(
  store: Store,
  repositoryId: string,
  rawInput: unknown,
  actorId: string,
): Promise<AddProjectSecretsResult> {
  const input = object(rawInput);
  fields(input, ['environment', 'description', 'variables']);
  const envName = validateSecretEnvironmentName(input.environment, 'environment');
  const envNameLower = envName.toLowerCase();
  const envDescription = validateDescription(input.description, 'description');

  const rawVars = input.variables === undefined ? [] : input.variables;
  if (!Array.isArray(rawVars)) return fail(400, 'invalid_field', 'variables');
  if (rawVars.length > MAX_VARIABLES_PER_ENVIRONMENT) {
    return fail(400, 'project_secret_var_limit', 'variables', { limit: MAX_VARIABLES_PER_ENVIRONMENT });
  }

  const seen = new Set<string>();
  const preparedVars = rawVars.map((item, idx) => {
    const obj = object(item);
    fields(obj, ['name', 'description', 'is_secret', 'value']);
    const name = validateSecretVariableName(obj.name, `variables[${idx}].name`);
    const nameLower = name.toLowerCase();
    if (seen.has(nameLower)) return fail(400, 'duplicate_secret_variable', `variables[${idx}].name`);
    seen.add(nameLower);
    const description = validateDescription(obj.description, `variables[${idx}].description`);
    const isSecret = validateBoolean(obj.is_secret, `variables[${idx}].is_secret`, false);
    let hasValue = false;
    let rawValue: string | null = null;
    if (obj.value !== undefined && obj.value !== null) {
      rawValue = validateValueString(obj.value, isSecret, `variables[${idx}].value`);
      hasValue = true;
    }
    return { name, nameLower, description, isSecret, hasValue, rawValue };
  });

  return writeSecrets(store, repositoryId, async db => {
    const repo = await db.get('SELECT id FROM repositories WHERE id=?', repositoryId);
    if (!repo) return fail(404, 'repository_not_found');

    const ts = now();
    let envRow = await db.get(
      'SELECT * FROM project_secret_environments WHERE repository_id=? AND name_lower=?',
      repositoryId,
      envNameLower,
    );
    let createdEnvironment = false;
    if (!envRow) {
      const envCount = Number((await db.get('SELECT COUNT(*) AS count FROM project_secret_environments WHERE repository_id=?', repositoryId))?.count ?? 0);
      if (envCount >= MAX_ENVIRONMENTS_PER_PROJECT) {
        return fail(400, 'project_secret_env_limit', 'environment', { limit: MAX_ENVIRONMENTS_PER_PROJECT });
      }
      const envId = randomId();
      await db.run(
        `INSERT INTO project_secret_environments
          (id, repository_id, name, name_lower, description, allow_untrusted_pr, version, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?)`,
        envId,
        repositoryId,
        envName,
        envNameLower,
        envDescription,
        actorId,
        actorId,
        ts,
        ts,
      );
      envRow = (await db.get('SELECT * FROM project_secret_environments WHERE id=?', envId))!;
      createdEnvironment = true;
      await db.audit(actorId, 'project_secret_env.created', envId, repositoryId);
    }

    const envId = String(envRow.id);
    const existingVars = await db.all('SELECT * FROM project_secret_variables WHERE environment_id=?', envId);
    const existingByLower = new Map(existingVars.map(r => [String(r.name_lower), r]));

    // Validate conflicts and limits before writing.
    const conflicts: string[] = [];
    let newCount = 0;
    for (const item of preparedVars) {
      const existing = existingByLower.get(item.nameLower);
      if (existing) {
        if (existing.has_value === 1) {
          conflicts.push(String(existing.name));
        } else if (existing.is_secret === 1 && !item.isSecret) {
          // Never downgrade an existing secret placeholder to plain via additive add.
          conflicts.push(String(existing.name));
        }
      } else {
        newCount++;
      }
    }
    if (conflicts.length) {
      return fail(409, 'project_secret_var_exists', 'variables', { variables: conflicts });
    }
    if (existingVars.length + newCount > MAX_VARIABLES_PER_ENVIRONMENT) {
      return fail(400, 'project_secret_var_limit', 'variables', { limit: MAX_VARIABLES_PER_ENVIRONMENT });
    }

    const added: string[] = [];
    const filled: string[] = [];
    const existingPending: string[] = [];

    for (const item of preparedVars) {
      const existing = existingByLower.get(item.nameLower);
      if (existing) {
        if (item.hasValue && item.rawValue !== null) {
          const isSecret = existing.is_secret === 1 || item.isSecret;
          const varId = String(existing.id);
          const valuePlain = isSecret ? null : item.rawValue;
          const valueSealed = isSecret ? sealSecretValue(store, varId, item.rawValue) : null;
          const desc = item.description || String(existing.description ?? '');
          await db.run(
            `UPDATE project_secret_variables
             SET description=?, is_secret=?, has_value=1, value_plain=?, value_sealed=?, updated_by=?, updated_at=?
             WHERE id=?`,
            desc,
            isSecret ? 1 : 0,
            valuePlain,
            valueSealed,
            actorId,
            ts,
            varId,
          );
          filled.push(String(existing.name));
        } else {
          existingPending.push(String(existing.name));
        }
      } else {
        const varId = randomId();
        const valuePlain = !item.isSecret && item.hasValue ? item.rawValue : null;
        const valueSealed = item.isSecret && item.hasValue && item.rawValue !== null
          ? sealSecretValue(store, varId, item.rawValue)
          : null;
        await db.run(
          `INSERT INTO project_secret_variables
            (id, environment_id, repository_id, name, name_lower, description, is_secret, has_value, value_plain, value_sealed, created_by, updated_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          varId,
          envId,
          repositoryId,
          item.name,
          item.nameLower,
          item.description,
          item.isSecret ? 1 : 0,
          item.hasValue ? 1 : 0,
          valuePlain,
          valueSealed,
          actorId,
          actorId,
          ts,
          ts,
        );
        added.push(item.name);
      }
    }

    if (!createdEnvironment && (added.length || filled.length)) {
      await db.run(
        'UPDATE project_secret_environments SET version=version+1, updated_by=?, updated_at=? WHERE id=?',
        actorId,
        ts,
        envId,
      );
      await db.audit(actorId, 'project_secret_env.variables_added', envId, repositoryId);
    }

    const freshEnv = (await db.get('SELECT * FROM project_secret_environments WHERE id=?', envId))!;
    const view = await loadEnvironmentView(db, freshEnv);
    return {
      environment: view,
      created_environment: createdEnvironment,
      added,
      filled,
      existing_pending: existingPending,
      pending_variables: view.variables.filter(v => !v.has_value).map(v => v.name),
      console_path: projectSecretsConsolePath(repositoryId),
    };
  });
}

export async function resolveProjectSecretValue(
  store: Store,
  repositoryId: string,
  environmentName: unknown,
  variableName: unknown,
  options: { trusted: boolean },
): Promise<ResolvedProjectSecretValue> {
  const envName = validateSecretEnvironmentName(environmentName, 'environment');
  const varName = validateSecretVariableName(variableName, 'variable');
  const [envRow, varRow] = await readSecrets(store, async db => {
    const envRow = await db.get(
      'SELECT * FROM project_secret_environments WHERE repository_id=? AND name_lower=?',
      repositoryId,
      envName.toLowerCase(),
    );
    return [envRow, envRow && await db.get(
      'SELECT * FROM project_secret_variables WHERE environment_id=? AND name_lower=?',
      String(envRow.id),
      varName.toLowerCase(),
    )] as const;
  });
  if (!envRow) return fail(404, 'project_secret_env_not_found');
  if (!options.trusted && envRow.allow_untrusted_pr !== 1) {
    return fail(403, 'secret_untrusted_denied');
  }
  if (!varRow) return fail(404, 'project_secret_var_not_found');
  if (varRow.has_value !== 1) {
    return fail(409, 'secret_value_pending', 'variable', {
      environment: String(envRow.name),
      variable: String(varRow.name),
      console_path: projectSecretsConsolePath(repositoryId),
    });
  }
  return {
    repository_id: repositoryId,
    environment_id: String(envRow.id),
    environment: String(envRow.name),
    variable_id: String(varRow.id),
    variable: String(varRow.name),
    is_secret: varRow.is_secret === 1,
    value: openSecretVariableValue(store, varRow),
  };
}

export async function resolveProjectSecretEnv(
  store: Store,
  repositoryId: string,
  environmentName: unknown,
  options: { trusted: boolean; only?: unknown },
): Promise<ResolvedProjectSecretEnv> {
  const envName = validateSecretEnvironmentName(environmentName, 'environment');
  let onlyFilter: string[] | null = null;
  if (options.only !== undefined && options.only !== null) {
    if (!Array.isArray(options.only) || options.only.length > MAX_VARIABLES_PER_ENVIRONMENT) {
      return fail(400, 'invalid_field', 'only');
    }
    onlyFilter = options.only.map((item, idx) => validateSecretVariableName(item, `only[${idx}]`));
    if (onlyFilter.length === 0) onlyFilter = null;
  }

  const [envRow, varRows] = await readSecrets(store, async db => {
    const envRow = await db.get(
      'SELECT * FROM project_secret_environments WHERE repository_id=? AND name_lower=?',
      repositoryId,
      envName.toLowerCase(),
    );
    return [envRow, envRow ? await db.all(
      'SELECT * FROM project_secret_variables WHERE environment_id=? ORDER BY name_lower COLLATE "C", id COLLATE "C"',
      String(envRow.id),
    ) : []] as const;
  });
  if (!envRow) return fail(404, 'project_secret_env_not_found');
  if (!options.trusted && envRow.allow_untrusted_pr !== 1) {
    return fail(403, 'secret_untrusted_denied');
  }
  const byLower = new Map(varRows.map(r => [String(r.name_lower), r]));

  let selected: Row[];
  if (onlyFilter) {
    selected = [];
    const seen = new Set<string>();
    for (const wanted of onlyFilter) {
      const key = wanted.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const row = byLower.get(key);
      if (!row) return fail(404, 'project_secret_var_not_found', 'only', { variable: wanted });
      selected.push(row);
    }
  } else {
    selected = varRows;
  }

  const variables: Record<string, string> = {};
  const secretNames: string[] = [];
  const pending: string[] = [];

  for (const row of selected) {
    const name = String(row.name);
    if (row.has_value !== 1) {
      pending.push(name);
      continue;
    }
    variables[name] = openSecretVariableValue(store, row);
    if (row.is_secret === 1) secretNames.push(name);
  }

  if (onlyFilter && pending.length) {
    return fail(409, 'secret_value_pending', 'only', {
      environment: String(envRow.name),
      variables: pending,
      console_path: projectSecretsConsolePath(repositoryId),
    });
  }

  return {
    repository_id: repositoryId,
    environment_id: String(envRow.id),
    environment: String(envRow.name),
    variables,
    secret_names: secretNames,
    pending,
    console_path: projectSecretsConsolePath(repositoryId),
  };
}

/**
 * Strips secret plaintext values from `project_secrets.add` arguments before persisting into
 * `management_commands` or returning management receipts.
 */
export function sanitizeProjectSecretsAddArguments(args: Json): Json {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const rawVars = (args as Record<string, unknown>).variables;
  if (!Array.isArray(rawVars)) return args;
  return {
    ...args,
    variables: rawVars.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const entry = item as Record<string, unknown>;
      if (entry.is_secret === true && entry.value !== undefined && entry.value !== null) {
        const { value: _omitted, ...rest } = entry;
        return { ...rest, value: '[redacted]' };
      }
      return entry;
    }),
  };
}

/**
 * Console REST API under `/api/repositories/:id/secrets`.
 * Requires `config.write` (super admin or project administrator) for every GET and mutation.
 */
export async function projectSecretsApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
  onMutate?: () => void,
): Promise<Json | undefined> {
  const match = /^\/api\/repositories\/([1-9]\d{0,19})\/secrets(?:\/([a-f0-9]{48})(?:\/variables(?:\/([a-f0-9]{48}))?)?)?$/.exec(url.pathname);
  if (!match) return undefined;
  const [, projectId, envId, varId] = match;
  if (!projectId) return undefined;

  repository(store, user, projectId);
  requireProjectConfigWrite(user, projectId);

  const isVariablesCollection = envId !== undefined && varId === undefined && url.pathname.endsWith('/variables');

  if (!envId) {
    if (method === 'GET') {
      return {
        repository_id: projectId,
        can_configure: true,
        environments: await listProjectSecretEnvironments(store, projectId, { trusted: true }),
        limits: {
          max_environments: MAX_ENVIRONMENTS_PER_PROJECT,
          max_variables_per_environment: MAX_VARIABLES_PER_ENVIRONMENT,
          max_plain_bytes: MAX_PLAIN_VALUE_BYTES,
          max_secret_bytes: MAX_SECRET_VALUE_BYTES,
        },
      };
    }
    if (method === 'POST') {
      const environment = await createProjectSecretEnvironment(store, projectId, input, user.id);
      onMutate?.();
      return { environment };
    }
    return fail(405, 'method_not_allowed');
  }

  if (isVariablesCollection) {
    if (method === 'POST') {
      const result = await createProjectSecretVariable(store, projectId, envId, input, user.id);
      onMutate?.();
      return result;
    }
    return fail(405, 'method_not_allowed');
  }

  if (varId) {
    if (method === 'PUT') {
      const result = await updateProjectSecretVariable(store, projectId, envId, varId, input, user.id);
      onMutate?.();
      return result;
    }
    if (method === 'DELETE') {
      const result = await deleteProjectSecretVariable(store, projectId, envId, varId, input, user.id);
      onMutate?.();
      return result;
    }
    return fail(405, 'method_not_allowed');
  }

  // `/api/repositories/:id/secrets/:envId`
  if (method === 'GET') {
    const environment = await getProjectSecretEnvironment(store, projectId, envId);
    if (!environment) return fail(404, 'project_secret_env_not_found');
    return { environment };
  }
  if (method === 'PUT') {
    const environment = await updateProjectSecretEnvironment(store, projectId, envId, input, user.id);
    onMutate?.();
    return { environment };
  }
  if (method === 'DELETE') {
    const result = await deleteProjectSecretEnvironment(store, projectId, envId, input, user.id);
    onMutate?.();
    return result;
  }
  return fail(405, 'method_not_allowed');
}
