import type { Row, Store } from '../storage/database.js';
import { digest, fail, fields, randomId, text, type Json } from '../core/security.js';
import { localParts } from '../schedules/time.js';
import { oldSql } from '../db/old-sql.js';
import { holdModel } from '../models/repo.js';
import type { SettingValue } from '../app/platform-settings.js';

export type ConsolidationScopeKind = 'project' | 'group_assistant' | 'personal_assistant';
export type ConsolidationTrigger = 'nightly' | 'manual';
export type ConsolidationRunStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped';

export interface ConsolidationSettings {
  enabled: boolean;
  window_start: string;
  window_end: string;
  timezone: string;
  max_concurrency: number;
  model_id: string | null;
}

export interface ConsolidationFileChange {
  path: string;
  id?: string;
  revision?: number;
  action: 'created' | 'updated' | 'moved' | 'deleted';
}

export interface ConsolidationStateRow {
  scope_kind: ConsolidationScopeKind;
  scope_id: string;
  enabled_override: boolean | null;
  model_id: string | null;
  last_run_id: string | null;
  last_logical_day: string | null;
  last_completed_at: string | null;
  last_status: ConsolidationRunStatus | null;
  updated_at: string;
}

export interface ConsolidationRunRow {
  id: string;
  scope_kind: ConsolidationScopeKind;
  scope_id: string;
  logical_day: string;
  trigger: ConsolidationTrigger;
  status: ConsolidationRunStatus;
  model_id: string | null;
  started_at: string;
  finished_at: string | null;
  summary: string | null;
  changed_files: ConsolidationFileChange[];
  deleted_files: ConsolidationFileChange[];
  error_code: string | null;
  error_detail: string | null;
}

export const CONSOLIDATION_SETTINGS_KEY = 'memory_consolidation';
export const CONSOLIDATION_CONCURRENCY_BOUNDS = [1, 8] as const;
export const CONSOLIDATION_RUNS_MIN_RETENTION_DAYS = 90;

export const consolidationDefaults: ConsolidationSettings = {
  enabled: true,
  window_start: '02:00',
  window_end: '05:00',
  timezone: 'Asia/Shanghai',
  max_concurrency: 2,
  model_id: null,
};

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseClockMinutes(value: string): number {
  const match = TIME_PATTERN.exec(value);
  if (!match) return fail(400, 'invalid_consolidation_window');
  return Number(match[1]) * 60 + Number(match[2]);
}

function formatDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function previousCalendarDay(year: number, month: number, day: number): string {
  const date = new Date(Date.UTC(year, month - 1, day) - 86_400_000);
  return formatDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

/**
 * Evaluates whether `nowMs` falls inside the configured nightly window and computes the logical consolidation day.
 * Overnight wrap windows (e.g. `23:00`–`04:00`) assign pre-midnight and post-midnight hours of the same night to the
 * same logical day so each scope runs at most once per night.
 */
export function evaluateConsolidationWindow(
  nowMs: number,
  settings: Pick<ConsolidationSettings, 'window_start' | 'window_end' | 'timezone'>,
): { inWindow: boolean; logicalDay: string } {
  const [year, month, day, hour, minute] = localParts(nowMs, settings.timezone);
  const current = hour! * 60 + minute!;
  const start = parseClockMinutes(settings.window_start);
  const end = parseClockMinutes(settings.window_end);
  const today = formatDate(year!, month!, day!);
  if (start < end) {
    return { inWindow: current >= start && current < end, logicalDay: today };
  }
  if (start > end) {
    if (current >= start) return { inWindow: true, logicalDay: today };
    if (current < end) return { inWindow: true, logicalDay: previousCalendarDay(year!, month!, day!) };
    return { inWindow: false, logicalDay: today };
  }
  return { inWindow: false, logicalDay: today };
}

/** Deterministic per-night ordering hash so subjects spread across the window instead of colliding every night. */
export function consolidationStaggerKey(logicalDay: string, scopeKind: ConsolidationScopeKind, scopeId: string): string {
  return digest(`memory-consolidation:${logicalDay}:${scopeKind}:${scopeId}`);
}

export function personalScopeId(principalId: string, tenant: string): string {
  return tenant ? `${principalId}:${tenant}` : principalId;
}

export function parsePersonalScopeId(scopeId: string): { principalId: string; tenant: string } {
  const idx = scopeId.indexOf(':');
  if (idx < 0) return { principalId: scopeId, tenant: '' };
  return { principalId: scopeId.slice(0, idx), tenant: scopeId.slice(idx + 1) };
}

// The runs and per-scope state live in PostgreSQL (db/migrations/control/0020_project_operations.sql); the global settings
// stay in PostgreSQL's `settings` table (key memory_consolidation). At most one run of a scope is running and one nightly run exists
// per scope and logical day: partial unique indexes, so two control planes starting the same run get one row.

const constraint = (error: unknown) => (error as { code?: unknown; constraint_name?: unknown })?.code === '23505'
  ? String((error as { constraint_name?: unknown }).constraint_name ?? '') : undefined;

/** Marks the runs a stopped control plane left running as interrupted (one process runs consolidation). */
export async function interruptConsolidationRuns(store: Store, nowIso = new Date().toISOString()): Promise<number> {
  return store.pg.transaction(async sql => {
    const stale = await sql`UPDATE memory_consolidation_runs SET status='failed',error_code='consolidation_interrupted',finished_at=${nowIso}
      WHERE status='running' RETURNING id, scope_kind, scope_id`;
    for (const row of stale) {
      await sql`UPDATE memory_consolidation_state SET last_status='failed',updated_at=${nowIso}
        WHERE scope_kind=${row.scope_kind} AND scope_id=${row.scope_id} AND last_run_id=${row.id}`;
    }
    return stale.length;
  });
}

export function consolidationSettings(store: Store): ConsolidationSettings {
  const raw = store.settings.get(CONSOLIDATION_SETTINGS_KEY);
  // Each field is checked below; one that does not hold falls back to its default.
  const saved = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Partial<ConsolidationSettings>;
  const maxConcurrency = Number(saved.max_concurrency);
  const windowStart = typeof saved.window_start === 'string' && TIME_PATTERN.test(saved.window_start)
    ? saved.window_start : consolidationDefaults.window_start;
  const windowEnd = typeof saved.window_end === 'string' && TIME_PATTERN.test(saved.window_end)
    ? saved.window_end : consolidationDefaults.window_end;
  const timezone = typeof saved.timezone === 'string' && saved.timezone.trim()
    ? saved.timezone.trim() : consolidationDefaults.timezone;
  let validTimezone = consolidationDefaults.timezone;
  try { localParts(Date.now(), timezone); validTimezone = timezone; } catch { /* fallback */ }
  return {
    enabled: typeof saved.enabled === 'boolean' ? saved.enabled : consolidationDefaults.enabled,
    window_start: windowStart === windowEnd ? consolidationDefaults.window_start : windowStart,
    window_end: windowStart === windowEnd ? consolidationDefaults.window_end : windowEnd,
    timezone: validTimezone,
    max_concurrency: Number.isSafeInteger(maxConcurrency) && maxConcurrency >= CONSOLIDATION_CONCURRENCY_BOUNDS[0] && maxConcurrency <= CONSOLIDATION_CONCURRENCY_BOUNDS[1]
      ? maxConcurrency : consolidationDefaults.max_concurrency,
    model_id: typeof saved.model_id === 'string' && saved.model_id.trim() ? saved.model_id.trim() : null,
  };
}

export async function saveConsolidationSettings(store: Store, userId: string, input: Json): Promise<ConsolidationSettings> {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length) {
    fail(400, 'invalid_consolidation_settings');
  }
  fields(input, ['enabled', 'window_start', 'window_end', 'timezone', 'max_concurrency', 'model_id']);
  const next = consolidationSettings(store);
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') return fail(400, 'invalid_consolidation_settings', 'enabled');
    next.enabled = input.enabled;
  }
  if (input.window_start !== undefined) {
    if (typeof input.window_start !== 'string' || !TIME_PATTERN.test(input.window_start)) return fail(400, 'invalid_consolidation_window', 'window_start');
    next.window_start = input.window_start;
  }
  if (input.window_end !== undefined) {
    if (typeof input.window_end !== 'string' || !TIME_PATTERN.test(input.window_end)) return fail(400, 'invalid_consolidation_window', 'window_end');
    next.window_end = input.window_end;
  }
  if (next.window_start === next.window_end) return fail(400, 'invalid_consolidation_window', 'window_end');
  if (input.timezone !== undefined) {
    const tz = text(input.timezone, 100);
    try { localParts(Date.now(), tz); } catch { return fail(400, 'invalid_consolidation_timezone', 'timezone'); }
    next.timezone = tz;
  }
  if (input.max_concurrency !== undefined) {
    const value = Number(input.max_concurrency);
    if (!Number.isSafeInteger(value) || value < CONSOLIDATION_CONCURRENCY_BOUNDS[0] || value > CONSOLIDATION_CONCURRENCY_BOUNDS[1]) {
      return fail(400, 'invalid_consolidation_concurrency', 'max_concurrency');
    }
    next.max_concurrency = value;
  }
  if (input.model_id !== undefined) {
    if (input.model_id === null || input.model_id === '') {
      next.model_id = null;
    } else {
      next.model_id = text(input.model_id, 128);
    }
  }
  await store.pg.transaction(async () => {
    // The chosen model is checked in the saving transaction; FOR SHARE holds off its concurrent removal.
    if (input.model_id && next.model_id) {
      const [model] = await store.pg.sql`SELECT repository_id FROM models WHERE id=${next.model_id} FOR SHARE`;
      if (!model) return fail(404, 'model_not_found', 'model_id');
      if (model.repository_id !== null) return fail(400, 'shared_model_required', 'model_id');
    }
    await store.settings.set(CONSOLIDATION_SETTINGS_KEY, { ...next }, userId);
    store.audit(userId, 'memory.consolidation.settings.updated', CONSOLIDATION_SETTINGS_KEY);
  });
  return next;
}

function mapStateRow(row: Row | undefined, scopeKind: ConsolidationScopeKind, scopeId: string): ConsolidationStateRow {
  if (!row) {
    return {
      scope_kind: scopeKind,
      scope_id: scopeId,
      enabled_override: null,
      model_id: null,
      last_run_id: null,
      last_logical_day: null,
      last_completed_at: null,
      last_status: null,
      updated_at: '',
    };
  }
  return {
    scope_kind: row.scope_kind as ConsolidationScopeKind,
    scope_id: String(row.scope_id),
    enabled_override: row.enabled_override === null || row.enabled_override === undefined ? null : Number(row.enabled_override) === 1,
    model_id: row.model_id ? String(row.model_id) : null,
    last_run_id: row.last_run_id ? String(row.last_run_id) : null,
    last_logical_day: row.last_logical_day ? String(row.last_logical_day) : null,
    last_completed_at: row.last_completed_at ? String(row.last_completed_at) : null,
    last_status: row.last_status ? (String(row.last_status) as ConsolidationRunStatus) : null,
    updated_at: String(row.updated_at || ''),
  };
}

function parseFileChanges(raw: unknown): ConsolidationFileChange[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item): ConsolidationFileChange[] => {
      if (typeof item === 'string' && item) return [{ path: item, action: 'updated' }];
      if (item && typeof item === 'object' && typeof (item as any).path === 'string') {
        const entry: ConsolidationFileChange = {
          path: String((item as any).path),
          action: ['created', 'updated', 'moved', 'deleted'].includes(String((item as any).action))
            ? (String((item as any).action) as ConsolidationFileChange['action'])
            : 'updated',
        };
        if (typeof (item as any).id === 'string' && (item as any).id) entry.id = String((item as any).id);
        if (Number.isSafeInteger((item as any).revision)) entry.revision = Number((item as any).revision);
        return [entry];
      }
      return [];
    });
  } catch {
    return [];
  }
}

function mapRunRow(row: Row): ConsolidationRunRow {
  return {
    id: String(row.id),
    scope_kind: row.scope_kind as ConsolidationScopeKind,
    scope_id: String(row.scope_id),
    logical_day: String(row.logical_day),
    trigger: row.trigger as ConsolidationTrigger,
    status: row.status as ConsolidationRunStatus,
    model_id: row.model_id ? String(row.model_id) : null,
    started_at: String(row.started_at),
    finished_at: row.finished_at ? String(row.finished_at) : null,
    summary: row.summary ? String(row.summary) : null,
    changed_files: parseFileChanges(row.changed_files_json),
    deleted_files: parseFileChanges(row.deleted_files_json),
    error_code: row.error_code ? String(row.error_code) : null,
    error_detail: row.error_detail ? String(row.error_detail) : null,
  };
}

export async function getConsolidationState(store: Store, scopeKind: ConsolidationScopeKind, scopeId: string): Promise<ConsolidationStateRow> {
  const row = await oldSql(store.pg).get('SELECT * FROM memory_consolidation_state WHERE scope_kind=? AND scope_id=?', scopeKind, scopeId);
  return mapStateRow(row, scopeKind, scopeId);
}

export async function isConsolidationEnabledForScope(store: Store, scopeKind: ConsolidationScopeKind, scopeId: string): Promise<boolean> {
  const global = consolidationSettings(store);
  const state = await getConsolidationState(store, scopeKind, scopeId);
  return state.enabled_override === null ? global.enabled : state.enabled_override;
}

export async function saveConsolidationScopeConfig(
  store: Store,
  scopeKind: ConsolidationScopeKind,
  scopeId: string,
  input: { enabled_override?: boolean | null; model_id?: string | null },
  userId: string,
  repositoryId: string | null = null,
): Promise<ConsolidationStateRow> {
  const nowIso = new Date().toISOString();
  await store.pg.transaction(async sql => {
    // A model being deleted waits for this commit, or this finds it gone (its deletion clears the references it sees).
    const modelId = input.model_id !== undefined ? (input.model_id ? input.model_id : null) : undefined;
    if (modelId && !await holdModel(sql, modelId)) fail(404, 'model_not_found', 'model_id');
    // Only the fields the input names change, so concurrent saves of different fields both stay.
    await sql`INSERT INTO memory_consolidation_state ${sql({ scope_kind: scopeKind, scope_id: scopeId,
      enabled_override: input.enabled_override === undefined || input.enabled_override === null ? null : input.enabled_override ? 1 : 0,
      model_id: modelId ?? null, updated_at: nowIso })}
      ON CONFLICT (scope_kind, scope_id) DO UPDATE SET
        enabled_override=${input.enabled_override === undefined ? sql`memory_consolidation_state.enabled_override` : sql`excluded.enabled_override`},
        model_id=${modelId === undefined ? sql`memory_consolidation_state.model_id` : sql`excluded.model_id`},
        updated_at=excluded.updated_at`;
    store.audit(userId, `memory.consolidation.${scopeKind}.updated`, scopeId, repositoryId);
  });
  return getConsolidationState(store, scopeKind, scopeId);
}

export async function hasNightlyRunForDay(store: Store, scopeKind: ConsolidationScopeKind, scopeId: string, logicalDay: string): Promise<boolean> {
  return Boolean(await oldSql(store.pg).get(
    "SELECT 1 FROM memory_consolidation_runs WHERE scope_kind=? AND scope_id=? AND logical_day=? AND trigger='nightly'",
    scopeKind, scopeId, logicalDay,
  ));
}

export async function runningConsolidationRun(store: Store, scopeKind: ConsolidationScopeKind, scopeId: string): Promise<ConsolidationRunRow | null> {
  const row = await oldSql(store.pg).get(
    "SELECT * FROM memory_consolidation_runs WHERE scope_kind=? AND scope_id=? AND status='running' ORDER BY started_at DESC LIMIT 1",
    scopeKind, scopeId,
  );
  return row ? mapRunRow(row) : null;
}

export async function beginConsolidationRun(
  store: Store,
  input: {
    scope_kind: ConsolidationScopeKind;
    scope_id: string;
    logical_day: string;
    trigger: ConsolidationTrigger;
    model_id: string | null;
    started_at?: string;
    initial_status?: ConsolidationRunStatus;
    error_code?: string | null;
    error_detail?: string | null;
    summary?: string | null;
  },
): Promise<ConsolidationRunRow | null> {
  const id = randomId();
  const startedAt = input.started_at ?? new Date().toISOString();
  const status = input.initial_status ?? 'running';
  const finishedAt = status === 'running' ? null : startedAt;
  try {
    await store.pg.transaction(async sql => {
      await sql`INSERT INTO memory_consolidation_runs ${sql({ id, scope_kind: input.scope_kind, scope_id: input.scope_id, logical_day: input.logical_day,
        trigger: input.trigger, status, model_id: input.model_id, started_at: startedAt, finished_at: finishedAt, summary: input.summary ?? null,
        error_code: input.error_code ?? null, error_detail: input.error_detail ?? null })}`;
      await sql`INSERT INTO memory_consolidation_state ${sql({ scope_kind: input.scope_kind, scope_id: input.scope_id, last_run_id: id,
        last_logical_day: input.logical_day, last_completed_at: status === 'completed' ? finishedAt : null, last_status: status, updated_at: startedAt })}
        ON CONFLICT (scope_kind, scope_id) DO UPDATE SET
          last_run_id=excluded.last_run_id,
          last_logical_day=${input.trigger === 'nightly' ? sql`excluded.last_logical_day` : sql`memory_consolidation_state.last_logical_day`},
          last_status=excluded.last_status,
          updated_at=excluded.updated_at`;
    });
  } catch (error) {
    // Another start of the scope's run committed first: one already running, or tonight's nightly run already recorded.
    const name = constraint(error);
    if (name === 'memory_consolidation_running') fail(409, 'consolidation_already_running');
    if (name === 'memory_consolidation_nightly_day' && input.trigger === 'nightly') return null;
    throw error;
  }
  const row = await oldSql(store.pg).get('SELECT * FROM memory_consolidation_runs WHERE id=?', id);
  return row ? mapRunRow(row) : null;
}

export async function finishConsolidationRun(
  store: Store,
  runId: string,
  input: {
    status: Exclude<ConsolidationRunStatus, 'running'>;
    model_id?: string | null;
    summary?: string | null;
    changed_files?: ConsolidationFileChange[];
    deleted_files?: ConsolidationFileChange[];
    error_code?: string | null;
    error_detail?: string | null;
    finished_at?: string;
  },
): Promise<ConsolidationRunRow | null> {
  const finishedAt = input.finished_at ?? new Date().toISOString();
  await store.pg.transaction(async sql => {
    const [existing] = await sql`UPDATE memory_consolidation_runs SET status=${input.status},
        model_id=${input.model_id !== undefined ? sql`${input.model_id}` : sql`model_id`},
        finished_at=${finishedAt}, summary=${input.summary ?? null},
        changed_files_json=${JSON.stringify(input.changed_files ?? [])}::jsonb, deleted_files_json=${JSON.stringify(input.deleted_files ?? [])}::jsonb,
        error_code=${input.error_code ?? null}, error_detail=${input.error_detail ?? null}
      WHERE id=${runId} RETURNING scope_kind, scope_id`;
    if (!existing) return;
    await sql`UPDATE memory_consolidation_state
      SET last_status=${input.status},
          last_completed_at=${input.status === 'completed' ? sql`${finishedAt}` : sql`last_completed_at`},
          updated_at=${finishedAt}
      WHERE scope_kind=${existing.scope_kind} AND scope_id=${existing.scope_id} AND last_run_id=${runId}`;
  });
  const row = await oldSql(store.pg).get('SELECT * FROM memory_consolidation_runs WHERE id=?', runId);
  return row ? mapRunRow(row) : null;
}

export async function listConsolidationRuns(
  store: Store,
  filter: { scope_kind?: ConsolidationScopeKind; scope_id?: string; offset?: number; limit?: number } = {},
): Promise<{ runs: ConsolidationRunRow[]; total: number; has_more: boolean; next_offset: number | null }> {
  const db = oldSql(store.pg);
  const offset = filter.offset ?? 0;
  const limit = filter.limit ?? 20;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    fail(400, 'invalid_pagination');
  }
  const where: string[] = [];
  const args: (string | number | null)[] = [];
  if (filter.scope_kind) { where.push('scope_kind=?'); args.push(filter.scope_kind); }
  if (filter.scope_id) { where.push('scope_id=?'); args.push(filter.scope_id); }
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = Number((await db.get(`SELECT count(*) AS n FROM memory_consolidation_runs ${clause}`, ...args))?.n ?? 0);
  const rows = await db.all(
    `SELECT * FROM memory_consolidation_runs ${clause} ORDER BY started_at DESC, seq DESC LIMIT ? OFFSET ?`,
    ...args, limit, offset,
  );
  const hasMore = offset + rows.length < total;
  return {
    runs: rows.map(mapRunRow),
    total,
    has_more: hasMore,
    next_offset: hasMore ? offset + rows.length : null,
  };
}

/** Deletes all consolidation state and run history for a removed project or unbound group. */
export async function deleteConsolidationScope(store: Store, scopeKind: ConsolidationScopeKind, scopeId: string): Promise<void> {
  await store.pg.transaction(async sql => {
    await sql`DELETE FROM memory_consolidation_runs WHERE scope_kind=${scopeKind} AND scope_id=${scopeId}`;
    await sql`DELETE FROM memory_consolidation_state WHERE scope_kind=${scopeKind} AND scope_id=${scopeId}`;
  });
}

/**
 * Clears references to deleted model(s) from the global consolidation settings, in the caller's transaction: the row is
 * read FOR UPDATE, so a settings save that commits meanwhile is not overwritten with its old model.
 */
export async function releaseConsolidationModels(store: Store, modelIds: string[], userId: string): Promise<void> {
  if (!modelIds.length) return;
  await store.pg.transaction(async sql => {
    const [row] = await sql<{ value: SettingValue }[]>`SELECT value FROM settings WHERE key=${CONSOLIDATION_SETTINGS_KEY} FOR UPDATE`;
    const saved = row?.value;
    if (!saved || typeof saved !== 'object' || Array.isArray(saved) || typeof saved.model_id !== 'string' || !modelIds.includes(saved.model_id)) return;
    await store.settings.set(CONSOLIDATION_SETTINGS_KEY, { ...saved, model_id: null }, userId);
    store.audit(userId, 'memory.consolidation.model_cleared', CONSOLIDATION_SETTINGS_KEY);
  });
}

/**
 * Clears the scopes' references to deleted model(s), in the transaction that deletes them: a save that holds the model
 * (`holdModel`) commits before it, and one after finds the model gone.
 */
export async function clearConsolidationModels(store: Store, modelIds: string[], userId = 'system'): Promise<void> {
  if (!modelIds.length) return;
  const rows = await store.pg.sql`UPDATE memory_consolidation_state SET model_id=NULL, updated_at=now()
    WHERE model_id = ANY(${modelIds}::text[]) RETURNING scope_kind, scope_id`;
  if (rows.length) await store.pg.afterCommit(() => {
    for (const row of rows) {
      store.audit(userId, 'memory.consolidation.model_cleared', `${row.scope_kind}:${row.scope_id}`,
        row.scope_kind === 'project' ? String(row.scope_id) : null);
    }
  });
}

/** Deletes finished consolidation runs older than `beforeIso` in bounded batches (used by RetentionCleanup). */
export async function pruneConsolidationRuns(
  store: Store,
  beforeIso: string,
  options: { scope_kind?: ConsolidationScopeKind; scope_id?: string; limit?: number } = {},
): Promise<number> {
  const limit = options.limit ?? 500;
  const where = ["status<>'running'", 'coalesce(finished_at,started_at)<?'];
  const args: (string | number | null)[] = [beforeIso];
  if (options.scope_kind) { where.push('scope_kind=?'); args.push(options.scope_kind); }
  if (options.scope_id) { where.push('scope_id=?'); args.push(options.scope_id); }
  return (await oldSql(store.pg).run(
    `DELETE FROM memory_consolidation_runs WHERE id IN (SELECT id FROM memory_consolidation_runs WHERE ${where.join(' AND ')} ORDER BY coalesce(finished_at,started_at),id LIMIT ?)`,
    ...args, limit,
  )).changes;
}
