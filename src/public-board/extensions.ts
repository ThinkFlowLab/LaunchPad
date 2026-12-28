import { oldSql } from '../db/old-sql.js';
import type { Row, Store } from '../storage/database.js';
import { fail, fields, object, randomId, type Json } from '../core/security.js';
import { configuredRedactor } from '../core/redaction.js';
import { validateSecretEnvironmentName } from '../projects/secrets.js';
import { localParts, nextTime, parseCron } from '../schedules/time.js';
import { BOARD_EXTENSION_LIMITS, BUILTIN_BOARD_TABS } from './config.js';
export { BOARD_EXTENSION_LIMITS };
import { independentBoardOrigin, resolveBoardNow } from './state.js';
import { scanPublicBoardText, validateBoardRelativePath } from './security-scan.js';
import { oldRows } from '../tasks/repo/shape.js';

export type BoardExtensionRoutingMode = 'static' | 'spa';
export type BoardExtensionRunMode = 'publish' | 'dry_run';
export type BoardExtensionTriggerKind = 'webhook' | 'schedule' | 'manual' | 'assistant' | 'oidc_ingest' | 'task_board_data';
export type BoardExtensionRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'rejected';

export interface BoardExtensionWebhookRule {
  event: 'workflow_run' | 'release' | 'push';
  action?: string;
  workflow?: string;
  branch?: string;
  conclusions?: string[];
  paths?: string[];
}

export interface BoardExtensionScheduleConfig {
  cron: string;
  timezone: string;
}

export interface BoardExtensionTriggers {
  webhooks: BoardExtensionWebhookRule[];
  schedule: BoardExtensionScheduleConfig | null;
  cooldown_ms: number;
}

export interface BoardExtensionRuntime {
  timeout_seconds: number;
  secret_environment: string | null;
  ssh_target_aliases: string[];
  github_read: boolean;
  max_output_bytes: number;
}

export interface BoardExtensionDraftOverride {
  command: string;
  output_dir: string | null;
  routing_mode: BoardExtensionRoutingMode;
  runtime: BoardExtensionRuntime;
}

export interface BoardExtensionRunView {
  id: string;
  extension_id: string;
  repository_id: string;
  mode: BoardExtensionRunMode;
  trigger_kind: BoardExtensionTriggerKind;
  trigger_ref: string | null;
  status: BoardExtensionRunStatus;
  started_at: number | null;
  finished_at: number | null;
  duration_ms: number | null;
  output_bytes: number;
  output_files: number;
  log_excerpt: string | null;
  preview: Json | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
}

export interface BoardExtensionView {
  id: string;
  repository_id: string;
  slug: string;
  title: string;
  sort_order: number;
  enabled: boolean;
  command: string;
  output_dir: string | null;
  routing_mode: BoardExtensionRoutingMode;
  revision: number;
  triggers: BoardExtensionTriggers;
  runtime: BoardExtensionRuntime;
  next_scheduled_at: number | null;
  last_collected_at: number | null;
  last_status: string | null;
  last_error: string | null;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface BoardExtensionDetailView extends BoardExtensionView {
  recent_runs: BoardExtensionRunView[];
}

export interface BoardManifestExtensionEntry {
  slug: string;
  title: string;
  sort_order: number;
  routing_mode: BoardExtensionRoutingMode;
  revision: number;
  published: boolean;
  last_collected_at: number | null;
  last_status: string | null;
  last_error: string | null;
  app_path: string;
}

export const BOARD_EXTENSION_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const RESERVED_SLUGS = new Set<string>(BUILTIN_BOARD_TABS);
const VALID_WEBHOOK_EVENTS = new Set(['workflow_run', 'release', 'push']);
const SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const VALID_CONCLUSIONS = new Set([
  'success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'stale', 'startup_failure',
]);

export function defaultBoardExtensionTriggers(): BoardExtensionTriggers {
  return {
    webhooks: [],
    schedule: null,
    cooldown_ms: BOARD_EXTENSION_LIMITS.default_cooldown_ms,
  };
}

export function defaultBoardExtensionRuntime(): BoardExtensionRuntime {
  return {
    timeout_seconds: BOARD_EXTENSION_LIMITS.default_timeout_seconds,
    secret_environment: null,
    ssh_target_aliases: [],
    github_read: false,
    max_output_bytes: BOARD_EXTENSION_LIMITS.default_max_output_bytes,
  };
}

export function validateBoardExtensionSlug(raw: unknown, field = 'slug'): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_board_extension_slug', field);
  const slug = raw.trim().toLowerCase();
  if (!BOARD_EXTENSION_SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) {
    return fail(400, 'invalid_board_extension_slug', field);
  }
  return slug;
}

export function validateBoardExtensionTitle(raw: unknown, field = 'title'): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_board_extension_title', field);
  const title = raw.trim();
  if (!title || title.length > BOARD_EXTENSION_LIMITS.title_max_length || /[\x00-\x1f\x7f]/.test(title)) {
    return fail(400, 'invalid_board_extension_title', field);
  }
  return title;
}

export function validateBoardExtensionRoutingMode(raw: unknown, field = 'routing_mode'): BoardExtensionRoutingMode {
  if (raw === 'static' || raw === 'spa') return raw;
  return fail(400, 'invalid_board_extension_routing_mode', field);
}

export function validateBoardExtensionSortOrder(raw: unknown, field = 'sort_order'): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > 10_000) {
    return fail(400, 'invalid_board_extension_sort_order', field);
  }
  return raw;
}

export function validateBoardExtensionOutputDir(raw: unknown, field = 'output_dir'): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return fail(400, 'invalid_board_extension_output_dir', field);
  let trimmed = raw.trim();
  if (!trimmed) return null;
  while (trimmed.startsWith('./')) trimmed = trimmed.slice(2);
  while (trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1);
  if (!trimmed) return fail(400, 'invalid_board_extension_output_dir', field);
  const checked = validateBoardRelativePath(trimmed, {
    forbidHidden: false,
    maxLength: BOARD_EXTENSION_LIMITS.output_dir_max_length,
  });
  if (!checked.ok) {
    return fail(400, 'invalid_board_extension_output_dir', field, { reason: checked.reason });
  }
  return checked.path;
}

function collectRedactorValues(store: Store, repositoryId: string): string[] {
  const values = new Set<string>();
  for (const v of configuredRedactor(store).values) values.add(v);
  for (const v of configuredRedactor(store, repositoryId).values) values.add(v);
  return [...values];
}

export function validateBoardExtensionCommand(
  raw: unknown,
  redactorValues: readonly string[] = [],
  field = 'command',
): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_board_extension_command', field);
  const cmd = raw.trim();
  if (!cmd || cmd.length > BOARD_EXTENSION_LIMITS.command_max_length || /[\x00-\x1f\x7f]/.test(cmd)) {
    return fail(400, 'invalid_board_extension_command', field);
  }
  const violation = scanPublicBoardText(cmd, field, redactorValues);
  if (violation) {
    return fail(400, 'board_extension_secret_in_source', field, { reason: violation.reason });
  }
  return cmd;
}

export function parseBoardExtensionTriggersInput(
  raw: unknown,
  current: BoardExtensionTriggers = defaultBoardExtensionTriggers(),
  field = 'triggers',
): BoardExtensionTriggers {
  if (raw === undefined) return current;
  const obj = object(raw);
  fields(obj, ['webhooks', 'schedule', 'cooldown_ms']);

  let webhooks = current.webhooks;
  if (obj.webhooks !== undefined) {
    if (!Array.isArray(obj.webhooks) || obj.webhooks.length > BOARD_EXTENSION_LIMITS.max_webhooks_per_extension) {
      return fail(400, 'invalid_board_extension_webhooks', `${field}.webhooks`, {
        limit: BOARD_EXTENSION_LIMITS.max_webhooks_per_extension,
      });
    }
    webhooks = obj.webhooks.map((entry, idx) => {
      const rule = object(entry);
      fields(rule, ['event', 'action', 'workflow', 'branch', 'conclusions', 'paths']);
      if (typeof rule.event !== 'string' || !VALID_WEBHOOK_EVENTS.has(rule.event)) {
        return fail(400, 'invalid_board_extension_webhook_event', `${field}.webhooks[${idx}].event`);
      }
      const parsed: BoardExtensionWebhookRule = { event: rule.event as BoardExtensionWebhookRule['event'] };
      if (rule.action !== undefined && rule.action !== null && rule.action !== '') {
        if (typeof rule.action !== 'string' || rule.action.trim().length > 64 || /[\x00-\x1f\x7f]/.test(rule.action)) {
          return fail(400, 'invalid_field', `${field}.webhooks[${idx}].action`);
        }
        parsed.action = rule.action.trim();
      } else if (parsed.event === 'workflow_run') {
        parsed.action = 'completed';
      }
      if (rule.workflow !== undefined && rule.workflow !== null && rule.workflow !== '') {
        if (typeof rule.workflow !== 'string' || rule.workflow.trim().length > 200 || /[\x00-\x1f\x7f]/.test(rule.workflow)) {
          return fail(400, 'invalid_field', `${field}.webhooks[${idx}].workflow`);
        }
        parsed.workflow = rule.workflow.trim();
      }
      if (rule.branch !== undefined && rule.branch !== null && rule.branch !== '') {
        if (typeof rule.branch !== 'string' || rule.branch.trim().length > 160 || /[\x00-\x1f\x7f]/.test(rule.branch)) {
          return fail(400, 'invalid_field', `${field}.webhooks[${idx}].branch`);
        }
        parsed.branch = rule.branch.trim();
      }
      if (rule.conclusions !== undefined && rule.conclusions !== null) {
        if (!Array.isArray(rule.conclusions) || rule.conclusions.length > 12) {
          return fail(400, 'invalid_field', `${field}.webhooks[${idx}].conclusions`);
        }
        const cleaned: string[] = [];
        for (const c of rule.conclusions) {
          if (typeof c !== 'string' || !VALID_CONCLUSIONS.has(c.trim().toLowerCase())) {
            return fail(400, 'invalid_field', `${field}.webhooks[${idx}].conclusions`);
          }
          const lower = c.trim().toLowerCase();
          if (!cleaned.includes(lower)) cleaned.push(lower);
        }
        if (cleaned.length) parsed.conclusions = cleaned;
      }
      if (rule.paths !== undefined && rule.paths !== null) {
        if (!Array.isArray(rule.paths) || rule.paths.length > BOARD_EXTENSION_LIMITS.max_paths_per_webhook) {
          return fail(400, 'invalid_field', `${field}.webhooks[${idx}].paths`);
        }
        const cleaned: string[] = [];
        for (const p of rule.paths) {
          if (typeof p !== 'string') return fail(400, 'invalid_field', `${field}.webhooks[${idx}].paths`);
          const pattern = p.trim();
          if (!pattern || pattern.length > 200 || /[\x00-\x1f\x7f\\]/.test(pattern)) {
            return fail(400, 'invalid_field', `${field}.webhooks[${idx}].paths`);
          }
          if (!cleaned.includes(pattern)) cleaned.push(pattern);
        }
        if (cleaned.length) parsed.paths = cleaned;
      }
      return parsed;
    });
  }

  let schedule = current.schedule;
  if (obj.schedule !== undefined) {
    if (obj.schedule === null) {
      schedule = null;
    } else {
      const s = object(obj.schedule);
      fields(s, ['cron', 'timezone']);
      if (typeof s.cron !== 'string' || !s.cron.trim() || s.cron.trim().length > 120) {
        return fail(400, 'invalid_schedule_cron', `${field}.schedule.cron`);
      }
      const cron = s.cron.trim();
      parseCron(cron);
      const timezone = s.timezone === undefined || s.timezone === null || s.timezone === ''
        ? 'UTC'
        : (typeof s.timezone === 'string' ? s.timezone.trim() : '');
      if (!timezone || timezone.length > 80) {
        return fail(400, 'invalid_schedule_timezone', `${field}.schedule.timezone`);
      }
      localParts(Date.now(), timezone);
      schedule = { cron, timezone };
    }
  }

  let cooldownMs = current.cooldown_ms;
  if (obj.cooldown_ms !== undefined) {
    if (
      typeof obj.cooldown_ms !== 'number'
      || !Number.isSafeInteger(obj.cooldown_ms)
      || obj.cooldown_ms < BOARD_EXTENSION_LIMITS.min_cooldown_ms
      || obj.cooldown_ms > BOARD_EXTENSION_LIMITS.max_cooldown_ms
    ) {
      return fail(400, 'invalid_board_extension_cooldown', `${field}.cooldown_ms`);
    }
    cooldownMs = obj.cooldown_ms;
  }

  return { webhooks, schedule, cooldown_ms: cooldownMs };
}

export function parseBoardExtensionRuntimeInput(
  raw: unknown,
  current: BoardExtensionRuntime = defaultBoardExtensionRuntime(),
  options: { isSuperAdmin?: boolean; field?: string; allowLegacyFields?: boolean } = {},
): BoardExtensionRuntime {
  if (raw === undefined) return current;
  const field = options.field ?? 'runtime';
  const obj = object(raw);
  fields(obj, [
    'timeout_seconds',
    'secret_environment',
    'ssh_target_aliases',
    'github_read',
    'max_output_bytes',
    ...(options.allowLegacyFields ? ['checkout_default_branch'] : []),
  ]);

  let timeoutSeconds = current.timeout_seconds;
  if (obj.timeout_seconds !== undefined) {
    if (
      typeof obj.timeout_seconds !== 'number'
      || !Number.isSafeInteger(obj.timeout_seconds)
      || obj.timeout_seconds < BOARD_EXTENSION_LIMITS.min_timeout_seconds
      || obj.timeout_seconds > BOARD_EXTENSION_LIMITS.max_timeout_seconds
    ) {
      return fail(400, 'invalid_board_extension_timeout', `${field}.timeout_seconds`);
    }
    timeoutSeconds = obj.timeout_seconds;
  }

  let secretEnvironment = current.secret_environment;
  if (obj.secret_environment !== undefined) {
    if (obj.secret_environment === null || obj.secret_environment === '') {
      secretEnvironment = null;
    } else {
      secretEnvironment = validateSecretEnvironmentName(obj.secret_environment, `${field}.secret_environment`);
    }
  }

  let sshTargetAliases = current.ssh_target_aliases;
  if (obj.ssh_target_aliases !== undefined) {
    if (!Array.isArray(obj.ssh_target_aliases) || obj.ssh_target_aliases.length > BOARD_EXTENSION_LIMITS.max_ssh_targets_per_extension) {
      return fail(400, 'invalid_board_extension_ssh_targets', `${field}.ssh_target_aliases`);
    }
    const dedup: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < obj.ssh_target_aliases.length; i++) {
      const val = obj.ssh_target_aliases[i];
      if (typeof val !== 'string' || !SSH_ALIAS_RE.test(val.trim())) {
        return fail(400, 'invalid_board_extension_ssh_targets', `${field}.ssh_target_aliases[${i}]`);
      }
      const trimmed = val.trim();
      const lower = trimmed.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        dedup.push(trimmed);
      }
    }
    sshTargetAliases = dedup;
  }

  let githubRead = current.github_read;
  if (obj.github_read !== undefined) {
    if (typeof obj.github_read !== 'boolean') return fail(400, 'invalid_field', `${field}.github_read`);
    githubRead = obj.github_read;
  }

  let maxOutputBytes = current.max_output_bytes;
  if (obj.max_output_bytes !== undefined) {
    if (
      typeof obj.max_output_bytes !== 'number'
      || !Number.isSafeInteger(obj.max_output_bytes)
      || obj.max_output_bytes < BOARD_EXTENSION_LIMITS.min_max_output_bytes
      || obj.max_output_bytes > BOARD_EXTENSION_LIMITS.max_output_bytes_super_admin
    ) {
      return fail(400, 'invalid_board_extension_output_limit', `${field}.max_output_bytes`);
    }
    if (
      !options.isSuperAdmin
      && obj.max_output_bytes > BOARD_EXTENSION_LIMITS.max_output_bytes_project_admin
      && obj.max_output_bytes !== current.max_output_bytes
    ) {
      return fail(403, 'board_extension_output_limit_super_admin_only', `${field}.max_output_bytes`, {
        project_admin_limit: BOARD_EXTENSION_LIMITS.max_output_bytes_project_admin,
        super_admin_limit: BOARD_EXTENSION_LIMITS.max_output_bytes_super_admin,
      });
    }
    maxOutputBytes = obj.max_output_bytes;
  }

  return {
    timeout_seconds: timeoutSeconds,
    secret_environment: secretEnvironment,
    ssh_target_aliases: sshTargetAliases,
    github_read: githubRead,
    max_output_bytes: maxOutputBytes,
  };
}

export function normalizeStoredTriggers(raw: unknown): BoardExtensionTriggers {
  const defaults = defaultBoardExtensionTriggers();
  if (typeof raw !== 'string' || !raw.trim()) return defaults;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults;
    return parseBoardExtensionTriggersInput(parsed, defaults);
  } catch {
    return defaults;
  }
}

export function normalizeStoredRuntime(raw: unknown): BoardExtensionRuntime {
  const defaults = defaultBoardExtensionRuntime();
  if (typeof raw !== 'string' || !raw.trim()) return defaults;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults;
    return parseBoardExtensionRuntimeInput(parsed, defaults, { isSuperAdmin: true, allowLegacyFields: true });
  } catch {
    return defaults;
  }
}

export function computeNextScheduledAt(
  enabled: boolean,
  triggers: BoardExtensionTriggers,
  nowMs: number,
): number | null {
  if (!enabled || !triggers.schedule) return null;
  return nextTime(
    {
      cron: triggers.schedule.cron,
      timezone: triggers.schedule.timezone,
      start_at: nowMs,
    },
    nowMs,
  );
}

export function projectExtensionRow(row: Row): BoardExtensionView {
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    slug: String(row.slug),
    title: String(row.title),
    sort_order: Number(row.sort_order),
    enabled: Boolean(row.enabled),
    command: String(row.command ?? ''),
    output_dir: typeof row.output_dir === 'string' && row.output_dir ? row.output_dir : null,
    routing_mode: row.routing_mode === 'spa' ? 'spa' : 'static',
    revision: Number(row.revision),
    triggers: normalizeStoredTriggers(row.triggers_json),
    runtime: normalizeStoredRuntime(row.runtime_json),
    next_scheduled_at: row.next_scheduled_at != null ? Number(row.next_scheduled_at) : null,
    last_collected_at: row.last_collected_at != null ? Number(row.last_collected_at) : null,
    last_status: typeof row.last_status === 'string' && row.last_status ? row.last_status : null,
    last_error: typeof row.last_error === 'string' && row.last_error ? row.last_error : null,
    created_by: String(row.created_by),
    updated_by: String(row.updated_by),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function projectExtensionRunRow(row: Row): BoardExtensionRunView {
  let preview: Json | null = null;
  if (typeof row.preview_json === 'string' && row.preview_json.trim()) {
    try {
      const parsed = JSON.parse(row.preview_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) preview = parsed as Json;
    } catch {
      preview = null;
    }
  }
  return {
    id: String(row.id),
    extension_id: String(row.extension_id),
    repository_id: String(row.repository_id),
    mode: row.mode === 'dry_run' ? 'dry_run' : 'publish',
    trigger_kind: (row.trigger_kind as BoardExtensionTriggerKind) || 'manual',
    trigger_ref: typeof row.trigger_ref === 'string' && row.trigger_ref ? row.trigger_ref : null,
    status: (row.status as BoardExtensionRunStatus) || 'failed',
    started_at: row.started_at != null ? Number(row.started_at) : null,
    finished_at: row.finished_at != null ? Number(row.finished_at) : null,
    duration_ms: row.duration_ms != null ? Number(row.duration_ms) : null,
    output_bytes: Number(row.output_bytes ?? 0),
    output_files: Number(row.output_files ?? 0),
    log_excerpt: typeof row.log_excerpt === 'string' ? row.log_excerpt : null,
    preview,
    error_code: typeof row.error_code === 'string' && row.error_code ? row.error_code : null,
    error_message: typeof row.error_message === 'string' && row.error_message ? row.error_message : null,
    created_at: String(row.created_at),
  };
}

export async function listBoardExtensions(store: Store, repositoryId: string): Promise<BoardExtensionView[]> {
  return (await oldSql(store.pg).all(
    `SELECT * FROM public_board_extensions
      WHERE repository_id=?
      ORDER BY sort_order ASC, slug ASC`,
    repositoryId,
  ) as Row[]).map(projectExtensionRow);
}

export async function getBoardExtensionRow(store: Store, repositoryId: string, slug: string): Promise<Row | undefined> {
  const normalized = slug.trim().toLowerCase();
  if (!BOARD_EXTENSION_SLUG_RE.test(normalized)) return undefined;
  return await oldSql(store.pg).get(
    'SELECT * FROM public_board_extensions WHERE repository_id=? AND slug=?',
    repositoryId,
    normalized,
  ) as Row | undefined;
}

export async function listBoardExtensionRuns(
  store: Store,
  extensionId: string,
  limit = 25,
  offset = 0,
): Promise<BoardExtensionRunView[]> {
  // NaN and other non-numbers fall back to the defaults before they reach the query.
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(101, Math.floor(limit))) : 25;
  const safeOffset = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  return (await oldSql(store.pg).all(
    `SELECT * FROM public_board_extension_runs
      WHERE extension_id=?
      ORDER BY COALESCE(started_at, 0) DESC, created_at DESC, id DESC
      LIMIT ? OFFSET ?`,
    extensionId,
    safeLimit,
    safeOffset,
  ) as Row[]).map(projectExtensionRunRow);
}

export async function parseBoardExtensionDraftOverride(
  store: Store,
  repositoryId: string,
  slug: string,
  rawDraft: unknown,
  isSuperAdmin: boolean,
): Promise<BoardExtensionDraftOverride> {
  const draft = object(rawDraft);
  fields(draft, ['command', 'output_dir', 'routing_mode', 'runtime']);
  const extRow = await getBoardExtensionRow(store, repositoryId, slug);
  if (!extRow) return fail(404, 'board_extension_not_found');
  const ext = projectExtensionRow(extRow);

  const redactorValues = collectRedactorValues(store, repositoryId);
  const command = draft.command !== undefined
    ? validateBoardExtensionCommand(draft.command, redactorValues, 'draft.command')
    : ext.command;
  const outputDir = draft.output_dir !== undefined
    ? validateBoardExtensionOutputDir(draft.output_dir, 'draft.output_dir')
    : ext.output_dir;
  const routingMode = draft.routing_mode !== undefined
    ? validateBoardExtensionRoutingMode(draft.routing_mode, 'draft.routing_mode')
    : ext.routing_mode;
  const runtime = draft.runtime !== undefined
    ? parseBoardExtensionRuntimeInput(draft.runtime, ext.runtime, { isSuperAdmin, field: 'draft.runtime' })
    : ext.runtime;
  await assertBoardExtensionGithubReadSupported(store, repositoryId, runtime.github_read, 'draft.runtime.github_read');

  return {
    command,
    output_dir: outputDir,
    routing_mode: routingMode,
    runtime,
  };
}

export async function getBoardExtensionRun(store: Store, extensionId: string, runId: string): Promise<BoardExtensionRunView | null> {
  const row = await oldSql(store.pg).get(
    'SELECT * FROM public_board_extension_runs WHERE extension_id=? AND id=?',
    extensionId,
    runId,
  ) as Row | undefined;
  return row ? projectExtensionRunRow(row) : null;
}

export async function getBoardExtensionDetail(
  store: Store,
  repositoryId: string,
  slug: string,
): Promise<BoardExtensionDetailView | null> {
  const row = await getBoardExtensionRow(store, repositoryId, slug);
  if (!row) return null;
  const base = projectExtensionRow(row);
  return {
    ...base,
    recent_runs: await listBoardExtensionRuns(store, base.id, 20),
  };
}

/** The account type of the project's account, else of the account that last listed the repository, in one read. */
async function repositoryAccountType(store: Store, repositoryId: string): Promise<string | null> {
  const [row] = await store.pg.sql`SELECT coalesce(
      (SELECT a.type FROM repositories r JOIN accounts a ON a.id=r.account_id WHERE r.id=${repositoryId}),
      (SELECT a.type FROM installed_repositories i JOIN accounts a ON a.id=i.account_id WHERE i.repository_id=${repositoryId}
        ORDER BY i.installed DESC, i.synced_at DESC LIMIT 1)) AS type`;
  return row?.type ? String(row.type) : null;
}

/**
 * Ensures `runtime.github_read` is only enabled on GitHub App repositories where short-lived,
 * read-only installation tokens can be minted safely (never injecting a long-lived `bot_account` PAT).
 */
export async function assertBoardExtensionGithubReadSupported(
  store: Store,
  repositoryId: string,
  githubRead: boolean,
  field = 'runtime.github_read',
): Promise<void> {
  if (!githubRead) return;
  if (await repositoryAccountType(store, repositoryId) !== 'github_app') {
    fail(400, 'board_github_read_requires_github_app', field);
  }
}

export async function createBoardExtension(
  store: Store,
  repositoryId: string,
  rawInput: unknown,
  actorId: string,
  options: { isSuperAdmin?: boolean } = {},
): Promise<BoardExtensionDetailView> {
  const input = object(rawInput);
  fields(input, [
    'slug',
    'title',
    'sort_order',
    'enabled',
    'command',
    'output_dir',
    'routing_mode',
    'triggers',
    'runtime',
  ]);
  const slug = validateBoardExtensionSlug(input.slug, 'slug');
  const title = validateBoardExtensionTitle(input.title, 'title');
  const sortOrder = input.sort_order === undefined ? 100 : validateBoardExtensionSortOrder(input.sort_order, 'sort_order');
  const enabled = input.enabled === undefined ? true : (typeof input.enabled === 'boolean' ? input.enabled : fail(400, 'invalid_field', 'enabled'));
  if (enabled && !independentBoardOrigin(store)) {
    return fail(409, 'board_origin_required', 'enabled');
  }
  const redactorValues = collectRedactorValues(store, repositoryId);
  const command = validateBoardExtensionCommand(input.command, redactorValues, 'command');
  const outputDir = validateBoardExtensionOutputDir(input.output_dir, 'output_dir');
  const routingMode = input.routing_mode === undefined ? 'static' : validateBoardExtensionRoutingMode(input.routing_mode, 'routing_mode');
  const triggers = parseBoardExtensionTriggersInput(input.triggers, defaultBoardExtensionTriggers(), 'triggers');
  const runtime = parseBoardExtensionRuntimeInput(input.runtime, defaultBoardExtensionRuntime(), {
    isSuperAdmin: options.isSuperAdmin,
    field: 'runtime',
  });
  await assertBoardExtensionGithubReadSupported(store, repositoryId, runtime.github_read, 'runtime.github_read');

  const nowMs = resolveBoardNow(store);
  const now = new Date(nowMs);
  const nextScheduledAt = computeNextScheduledAt(enabled, triggers, nowMs);

  await store.pg.transaction(async sql => {
    // One repository's tabs are created one at a time, so the limit holds.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'board-extensions:' + repositoryId}, 0))`;
    const [counted] = await sql`SELECT count(*)::int AS count FROM public_board_extensions WHERE repository_id=${repositoryId}`;
    if (Number(counted?.count ?? 0) >= BOARD_EXTENSION_LIMITS.max_extensions_per_repo) {
      return fail(400, 'board_extension_limit_reached', 'slug', {
        limit: BOARD_EXTENSION_LIMITS.max_extensions_per_repo,
      });
    }
    const id = randomId();
    const created = await sql`INSERT INTO public_board_extensions
        (id, repository_id, slug, title, sort_order, enabled, command, output_dir, routing_mode, revision,
         triggers_json, runtime_json, next_scheduled_at, created_by, updated_by, created_at, updated_at)
       VALUES (${id}, ${repositoryId}, ${slug}, ${title}, ${sortOrder}, ${enabled ? 1 : 0}, ${command}, ${outputDir}, ${routingMode}, 1,
         ${JSON.stringify(triggers)}, ${JSON.stringify(runtime)}, ${nextScheduledAt}, ${actorId}, ${actorId}, ${now}, ${now})
       ON CONFLICT (repository_id, slug) DO NOTHING RETURNING id`;
    if (!created.length) return fail(409, 'board_extension_exists', 'slug');
    store.audit(actorId, 'repository.board.extension_created', `${repositoryId}/${slug}`, repositoryId);
  });
  return (await getBoardExtensionDetail(store, repositoryId, slug))!;
}

export async function updateBoardExtension(
  store: Store,
  repositoryId: string,
  slug: string,
  rawInput: unknown,
  actorId: string,
  options: { isSuperAdmin?: boolean } = {},
): Promise<{ detail: BoardExtensionDetailView; metadataChanged: boolean }> {
  const input = object(rawInput);
  fields(input, [
    'expected_revision',
    'title',
    'sort_order',
    'enabled',
    'command',
    'output_dir',
    'routing_mode',
    'triggers',
    'runtime',
  ]);
  if (typeof input.expected_revision !== 'number' || !Number.isSafeInteger(input.expected_revision) || input.expected_revision < 1) {
    return fail(400, 'expected_revision_required', 'expected_revision');
  }
  const expectedRevision = input.expected_revision;
  const redactorValues = collectRedactorValues(store, repositoryId);

  const normalized = slug.trim().toLowerCase();
  const saved = await store.pg.transaction(async sql => {
    const [existingRow] = BOARD_EXTENSION_SLUG_RE.test(normalized) ? oldRows(await sql`SELECT * FROM public_board_extensions
      WHERE repository_id=${repositoryId} AND slug=${normalized} FOR UPDATE`) as Row[] : [];
    if (!existingRow) return fail(404, 'board_extension_not_found');
    const current = projectExtensionRow(existingRow);
    if (current.revision !== expectedRevision) {
      return fail(409, 'board_extension_revision_conflict', 'expected_revision', {
        current_revision: current.revision,
      });
    }

    const title = input.title !== undefined ? validateBoardExtensionTitle(input.title, 'title') : current.title;
    const sortOrder = input.sort_order !== undefined ? validateBoardExtensionSortOrder(input.sort_order, 'sort_order') : current.sort_order;
    const enabled = input.enabled !== undefined
      ? (typeof input.enabled === 'boolean' ? input.enabled : fail(400, 'invalid_field', 'enabled'))
      : current.enabled;
    if (enabled && !independentBoardOrigin(store)) {
      return fail(409, 'board_origin_required', 'enabled');
    }
    const command = input.command !== undefined
      ? validateBoardExtensionCommand(input.command, redactorValues, 'command')
      : current.command;
    const outputDir = input.output_dir !== undefined
      ? validateBoardExtensionOutputDir(input.output_dir, 'output_dir')
      : current.output_dir;
    const routingMode = input.routing_mode !== undefined
      ? validateBoardExtensionRoutingMode(input.routing_mode, 'routing_mode')
      : current.routing_mode;
    const triggers = parseBoardExtensionTriggersInput(input.triggers, current.triggers, 'triggers');
    const runtime = parseBoardExtensionRuntimeInput(input.runtime, current.runtime, {
      isSuperAdmin: options.isSuperAdmin,
      field: 'runtime',
    });
    await assertBoardExtensionGithubReadSupported(store, repositoryId, runtime.github_read, 'runtime.github_read');

    const nowMs = resolveBoardNow(store);
    const scheduleChanged =
      enabled !== current.enabled
      || JSON.stringify(triggers.schedule) !== JSON.stringify(current.triggers.schedule);
    const nextScheduledAt = scheduleChanged
      ? computeNextScheduledAt(enabled, triggers, nowMs)
      : current.next_scheduled_at;

    const updated = await sql`UPDATE public_board_extensions
          SET title=${title},
              sort_order=${sortOrder},
              enabled=${enabled ? 1 : 0},
              command=${command},
              output_dir=${outputDir},
              routing_mode=${routingMode},
              revision=revision+1,
              triggers_json=${JSON.stringify(triggers)},
              runtime_json=${JSON.stringify(runtime)},
              next_scheduled_at=${nextScheduledAt},
              pending_trigger_json=CASE WHEN ${enabled} THEN pending_trigger_json END,
              pending_trigger_at=CASE WHEN ${enabled} THEN pending_trigger_at END,
              updated_by=${actorId},
              updated_at=${new Date(nowMs)}
        WHERE id=${current.id} AND revision=${expectedRevision}`;
    if (!updated.count) {
      return fail(409, 'board_extension_revision_conflict', 'expected_revision');
    }
    store.audit(actorId, 'repository.board.extension_updated', `${repositoryId}/${current.slug}`, repositoryId);
    const metadataChanged =
      title !== current.title
      || sortOrder !== current.sort_order
      || enabled !== current.enabled
      || routingMode !== current.routing_mode;
    return { slug: current.slug, metadataChanged };
  });
  return { detail: (await getBoardExtensionDetail(store, repositoryId, saved.slug))!, metadataChanged: saved.metadataChanged };
}

export async function deleteBoardExtensionRecord(
  store: Store,
  repositoryId: string,
  slug: string,
  actorId: string,
): Promise<{ deleted: true; id: string; slug: string }> {
  return store.pg.transaction(async sql => {
    const normalized = slug.trim().toLowerCase();
    if (!BOARD_EXTENSION_SLUG_RE.test(normalized)) return fail(404, 'board_extension_not_found');
    // The tab's runs go with it (foreign key).
    const [existing] = await sql`DELETE FROM public_board_extensions WHERE repository_id=${repositoryId} AND slug=${normalized} RETURNING id, slug`;
    if (!existing) return fail(404, 'board_extension_not_found');
    const id = String(existing.id), normalizedSlug = String(existing.slug);
    store.audit(actorId, 'repository.board.extension_deleted', `${repositoryId}/${normalizedSlug}`, repositoryId);
    return { deleted: true as const, id, slug: normalizedSlug };
  });
}

export async function pruneBoardExtensionRuns(
  store: Store,
  extensionId: string,
  keep = BOARD_EXTENSION_LIMITS.max_runs_retained_per_extension,
): Promise<void> {
  const safeKeep = Math.max(1, Math.floor(keep));
  const sql = store.pg.sql;
  await sql`DELETE FROM public_board_extension_runs
      WHERE extension_id=${extensionId}
        AND status NOT IN ('queued','running')
        AND id NOT IN (
          SELECT id FROM public_board_extension_runs
           WHERE extension_id=${extensionId}
           ORDER BY COALESCE(started_at, 0) DESC, created_at DESC, id DESC
           LIMIT ${safeKeep}
        )`;
}

/**
 * Builds the `extensions` array for `board/data/manifest.json`.
 * Custom static-site tabs are only advertised when an independent public-board origin is configured.
 */
export async function buildManifestExtensions(
  store: Store,
  repositoryId: string,
  publishedSlugs: ReadonlySet<string>,
): Promise<BoardManifestExtensionEntry[]> {
  const hasIndependentOrigin = Boolean(independentBoardOrigin(store));
  if (!hasIndependentOrigin) return [];
  const out: BoardManifestExtensionEntry[] = [];
  for (const ext of await listBoardExtensions(store, repositoryId)) {
    if (!ext.enabled || RESERVED_SLUGS.has(ext.slug)) continue;
    out.push({
      slug: ext.slug,
      title: ext.title,
      sort_order: ext.sort_order,
      routing_mode: ext.routing_mode,
      revision: ext.revision,
      published: publishedSlugs.has(ext.slug),
      last_collected_at: ext.last_collected_at,
      last_status: ext.last_status,
      last_error: ext.last_error,
      app_path: `./apps/${ext.slug}/`,
    });
  }
  return out;
}
