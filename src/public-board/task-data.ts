import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import type { Row, Store } from '../storage/database.js';
import { fail, fields, HttpError, object, randomId, type Json } from '../core/security.js';
import { effectiveWrites, heldWriteRefusal } from '../tasks/grants.js';
import { taskInput } from '../storage/payloads.js';
import { BOARD_EXTENSION_SLUG_RE, listBoardExtensions } from './extensions.js';
import {
  BOARD_DATA_LIMITS,
  BOARD_TASK_DATA_ALLOWED_EXTENSIONS,
  BOARD_TASK_DATA_DEFAULT_EXTENSIONS,
  BOARD_TASK_DATA_LIMITS,
  saveBoardDataBatch,
  validateBoardDataPath,
  validateBoardDataPrefix,
  type BoardTaskDataAllowedExtension,
} from './data.js';
import { independentBoardOrigin, publishedRepositories, resolveBoardNow } from './state.js';
import { oldSql } from '../db/old-sql.js';
import { lockProjectConfiguration } from '../projects/repo/configuration.js';

export {
  BOARD_TASK_DATA_ALLOWED_EXTENSIONS,
  BOARD_TASK_DATA_DEFAULT_EXTENSIONS,
  BOARD_TASK_DATA_LIMITS,
  type BoardTaskDataAllowedExtension,
};

const ALLOWED_EXT_SET = new Set<string>(BOARD_TASK_DATA_ALLOWED_EXTENSIONS);

export interface BoardTaskDataRuleView {
  id: string;
  repository_id: string;
  name: string;
  enabled: boolean;
  path_prefix: string;
  allow_overwrite: boolean;
  allowed_extensions: BoardTaskDataAllowedExtension[];
  max_file_bytes: number;
  trigger_extensions: string[];
  last_used_at: number | null;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface BoardTaskDataWriteRecord {
  id: string;
  repository_id: string;
  rule_id: string;
  rule_name: string;
  task_id: string;
  path: string;
  bytes: number;
  sha256: string;
  status: 'written' | 'rejected';
  error_code: string | null;
  triggered_extensions: string[];
  created_at_ms: number;
  created_at: string;
}

export interface TaskBoardDataUploadNotice {
  repository_id: string;
  upload_id: string;
  source: 'task';
  rule_id: string;
  rule_name: string;
  task_id: string;
  source_trigger_id: string | null;
  paths: string[];
  bytes: number;
  sha256: string;
  created_at_ms: number;
}

export const writeBoardDataTool = {
  type: 'function',
  function: {
    name: 'write_board_data',
    description:
      'Write a pure data file (such as JSON or Markdown analysis summary) into this repository\'s public board data directory ($BOARD_DATA_DIR) under an administrator-approved Task Board Data Rule. Only offered when this task holds the board_data write grant. The control plane enforces path_prefix, allowed data file extensions, size/overwrite limits, and fail-closed credential/private-key/presigned-URL scanning; on success, linked custom board tabs in trigger_extensions are automatically queued for deterministic rebuild and atomic publish. Never attempt to write scripts, HTML/JS assets, or secrets.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          maxLength: BOARD_DATA_LIMITS.max_path_length,
          description: 'Relative POSIX path inside $BOARD_DATA_DIR matching an authorized rule\'s path_prefix (e.g. "gaia-analysis/latest.json").',
        },
        content: {
          type: 'string',
          description: 'UTF-8 file content (must contain no secrets, private keys, or presigned URLs).',
        },
        rule_id: {
          type: 'string',
          maxLength: 120,
          description: 'Optional Task Board Data Rule id when multiple rules are authorized for this task.',
        },
        trigger: {
          type: 'boolean',
          description: 'Whether to enqueue the rule\'s trigger_extensions for automatic rebuild after writing (defaults to true).',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
};

function validateRuleName(raw: unknown, field = 'name'): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_board_task_data_name', field);
  const name = raw.trim();
  if (!name || name.length > BOARD_TASK_DATA_LIMITS.max_name_length || /[\x00-\x1f\x7f]/.test(name)) {
    return fail(400, 'invalid_board_task_data_name', field);
  }
  return name;
}

function validateRequiredPrefix(raw: unknown, field = 'path_prefix'): string {
  const prefix = validateBoardDataPrefix(raw, field);
  if (!prefix) {
    return fail(400, 'invalid_board_task_data_prefix', field, {
      reason: 'Task board data rules require a non-empty path_prefix (e.g. "gaia-analysis").',
    });
  }
  return prefix;
}

function validateAllowedExtensions(raw: unknown, field = 'allowed_extensions'): BoardTaskDataAllowedExtension[] {
  if (raw === undefined || raw === null) return [...BOARD_TASK_DATA_DEFAULT_EXTENSIONS];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > BOARD_TASK_DATA_ALLOWED_EXTENSIONS.length) {
    return fail(400, 'invalid_board_task_data_extensions', field, {
      allowed: [...BOARD_TASK_DATA_ALLOWED_EXTENSIONS],
    });
  }
  const seen = new Set<BoardTaskDataAllowedExtension>();
  const out: BoardTaskDataAllowedExtension[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (typeof raw[i] !== 'string') {
      return fail(400, 'invalid_board_task_data_extensions', `${field}[${i}]`);
    }
    let ext = raw[i].trim().toLowerCase();
    if (ext && !ext.startsWith('.')) ext = `.${ext}`;
    if (!ALLOWED_EXT_SET.has(ext)) {
      return fail(400, 'invalid_board_task_data_extensions', `${field}[${i}]`, {
        allowed: [...BOARD_TASK_DATA_ALLOWED_EXTENSIONS],
      });
    }
    const typed = ext as BoardTaskDataAllowedExtension;
    if (!seen.has(typed)) {
      seen.add(typed);
      out.push(typed);
    }
  }
  return out;
}

function validateTriggerExtensions(raw: unknown, field = 'trigger_extensions'): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > BOARD_TASK_DATA_LIMITS.max_trigger_extensions) {
    return fail(400, 'invalid_board_task_data_trigger_extensions', field);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (typeof raw[i] !== 'string') {
      return fail(400, 'invalid_board_task_data_trigger_extensions', `${field}[${i}]`);
    }
    const slug = raw[i].trim().toLowerCase();
    if (!BOARD_EXTENSION_SLUG_RE.test(slug)) {
      return fail(400, 'invalid_board_task_data_trigger_extensions', `${field}[${i}]`);
    }
    if (!seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

function validateMaxFileBytes(raw: unknown, field = 'max_file_bytes'): number {
  if (raw === undefined || raw === null) return BOARD_TASK_DATA_LIMITS.default_max_file_bytes;
  if (
    typeof raw !== 'number'
    || !Number.isSafeInteger(raw)
    || raw < BOARD_TASK_DATA_LIMITS.min_file_bytes
    || raw > BOARD_TASK_DATA_LIMITS.max_file_bytes
  ) {
    return fail(400, 'invalid_board_task_data_max_file_bytes', field);
  }
  return raw;
}

export function projectTaskDataRuleRow(row: Row): BoardTaskDataRuleView {
  let allowedExts: BoardTaskDataAllowedExtension[] = [...BOARD_TASK_DATA_DEFAULT_EXTENSIONS];
  let triggerExtensions: string[] = [];
  try {
    const parsed = JSON.parse(String(row.allowed_extensions_json || '[]'));
    if (Array.isArray(parsed)) {
      const filtered = parsed.filter(x => typeof x === 'string' && ALLOWED_EXT_SET.has(x)) as BoardTaskDataAllowedExtension[];
      if (filtered.length) allowedExts = filtered;
    }
  } catch { /* ignore */ }
  try {
    const parsed = JSON.parse(String(row.trigger_extensions_json || '[]'));
    if (Array.isArray(parsed)) triggerExtensions = parsed.filter(x => typeof x === 'string');
  } catch { /* ignore */ }
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    name: String(row.name),
    enabled: Number(row.enabled) === 1,
    path_prefix: String(row.path_prefix || ''),
    allow_overwrite: Number(row.allow_overwrite) !== 0,
    allowed_extensions: allowedExts,
    max_file_bytes: Number(row.max_file_bytes || BOARD_TASK_DATA_LIMITS.default_max_file_bytes),
    trigger_extensions: triggerExtensions,
    last_used_at: row.last_used_at != null ? Number(row.last_used_at) : null,
    created_by: String(row.created_by),
    updated_by: String(row.updated_by),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function projectTaskDataWriteRow(row: Row): BoardTaskDataWriteRecord {
  let triggeredExtensions: string[] = [];
  try {
    const parsed = JSON.parse(String(row.triggered_extensions_json || '[]'));
    if (Array.isArray(parsed)) triggeredExtensions = parsed.filter(x => typeof x === 'string');
  } catch { /* ignore */ }
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    rule_id: String(row.rule_id),
    rule_name: String(row.rule_name),
    task_id: String(row.task_id),
    path: String(row.path),
    bytes: Number(row.bytes || 0),
    sha256: String(row.sha256 || ''),
    status: String(row.status) === 'rejected' ? 'rejected' : 'written',
    error_code: typeof row.error_code === 'string' && row.error_code ? row.error_code : null,
    triggered_extensions: triggeredExtensions,
    created_at_ms: Number(row.created_at_ms || 0),
    created_at: String(row.created_at || ''),
  };
}

export async function listBoardTaskDataRules(store: Store, repositoryId: string): Promise<BoardTaskDataRuleView[]> {
  return (await oldSql(store.pg).all(
    `SELECT * FROM public_board_task_data_rules
      WHERE repository_id=?
      ORDER BY created_at ASC, id ASC`,
    repositoryId,
  )).map(projectTaskDataRuleRow);
}

export async function getBoardTaskDataRule(store: Store, repositoryId: string, ruleId: string): Promise<BoardTaskDataRuleView | null> {
  const row = await oldSql(store.pg).get(
    'SELECT * FROM public_board_task_data_rules WHERE repository_id=? AND id=?',
    repositoryId,
    ruleId,
  );
  return row ? projectTaskDataRuleRow(row) : null;
}

export async function createBoardTaskDataRule(
  store: Store,
  repositoryId: string,
  rawInput: unknown,
  actorId: string,
): Promise<BoardTaskDataRuleView> {
  const input = object(rawInput);
  fields(input, [
    'name',
    'enabled',
    'path_prefix',
    'allow_overwrite',
    'allowed_extensions',
    'max_file_bytes',
    'trigger_extensions',
  ]);
  const name = validateRuleName(input.name);
  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
  const pathPrefix = validateRequiredPrefix(input.path_prefix);
  const allowOverwrite = input.allow_overwrite === undefined ? true : Boolean(input.allow_overwrite);
  const allowedExtensions = validateAllowedExtensions(input.allowed_extensions);
  const maxFileBytes = validateMaxFileBytes(input.max_file_bytes);
  const triggerExtensions = validateTriggerExtensions(input.trigger_extensions);

  // The project's configuration lock serializes rule writes, so two creations cannot both pass the per-project limit.
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const db = oldSql(store.pg);
    const existingCount = Number(
      (await db.get('SELECT COUNT(*) AS count FROM public_board_task_data_rules WHERE repository_id=?', repositoryId))?.count ?? 0,
    );
    if (existingCount >= BOARD_TASK_DATA_LIMITS.max_rules_per_repo) {
      fail(400, 'board_task_data_rule_limit_reached', undefined, { max: BOARD_TASK_DATA_LIMITS.max_rules_per_repo });
    }
    const id = `btr_${randomId().slice(0, 16)}`;
    const now = new Date().toISOString();
    await db.run(
      `INSERT INTO public_board_task_data_rules
        (id, repository_id, name, enabled, path_prefix, allow_overwrite, allowed_extensions_json,
         max_file_bytes, trigger_extensions_json, last_used_at, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      id,
      repositoryId,
      name,
      enabled ? 1 : 0,
      pathPrefix,
      allowOverwrite ? 1 : 0,
      JSON.stringify(allowedExtensions),
      maxFileBytes,
      JSON.stringify(triggerExtensions),
      actorId,
      actorId,
      now,
      now,
    );
    store.audit(actorId, 'repository.board.task_data_rule_created', `${repositoryId}:${id}:${pathPrefix}`, repositoryId);
    return (await getBoardTaskDataRule(store, repositoryId, id))!;
  });
}

export async function updateBoardTaskDataRule(
  store: Store,
  repositoryId: string,
  ruleId: string,
  rawInput: unknown,
  actorId: string,
): Promise<BoardTaskDataRuleView> {
  const input = object(rawInput);
  fields(input, [
    'name',
    'enabled',
    'path_prefix',
    'allow_overwrite',
    'allowed_extensions',
    'max_file_bytes',
    'trigger_extensions',
  ]);
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const existing = await getBoardTaskDataRule(store, repositoryId, ruleId);
    if (!existing) return fail(404, 'board_task_data_rule_not_found');
    const name = input.name !== undefined ? validateRuleName(input.name) : existing.name;
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing.enabled;
    const pathPrefix = input.path_prefix !== undefined ? validateRequiredPrefix(input.path_prefix) : existing.path_prefix;
    const allowOverwrite = input.allow_overwrite !== undefined ? Boolean(input.allow_overwrite) : existing.allow_overwrite;
    const allowedExtensions = input.allowed_extensions !== undefined
      ? validateAllowedExtensions(input.allowed_extensions)
      : existing.allowed_extensions;
    const maxFileBytes = input.max_file_bytes !== undefined
      ? validateMaxFileBytes(input.max_file_bytes)
      : existing.max_file_bytes;
    const triggerExtensions = input.trigger_extensions !== undefined
      ? validateTriggerExtensions(input.trigger_extensions)
      : existing.trigger_extensions;

    const now = new Date().toISOString();
    await oldSql(store.pg).run(
      `UPDATE public_board_task_data_rules
          SET name=?,
              enabled=?,
              path_prefix=?,
              allow_overwrite=?,
              allowed_extensions_json=?,
              max_file_bytes=?,
              trigger_extensions_json=?,
              updated_by=?,
              updated_at=?
        WHERE repository_id=? AND id=?`,
      name,
      enabled ? 1 : 0,
      pathPrefix,
      allowOverwrite ? 1 : 0,
      JSON.stringify(allowedExtensions),
      maxFileBytes,
      JSON.stringify(triggerExtensions),
      actorId,
      now,
      repositoryId,
      ruleId,
    );
    store.audit(actorId, 'repository.board.task_data_rule_updated', `${repositoryId}:${ruleId}:${pathPrefix}`, repositoryId);
    return (await getBoardTaskDataRule(store, repositoryId, ruleId))!;
  });
}

export async function deleteBoardTaskDataRule(
  store: Store,
  repositoryId: string,
  ruleId: string,
  actorId: string,
): Promise<{ deleted: true; id: string }> {
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const [existing] = await sql`DELETE FROM public_board_task_data_rules WHERE repository_id=${repositoryId} AND id=${ruleId} RETURNING path_prefix`;
    if (!existing) return fail(404, 'board_task_data_rule_not_found');
    store.audit(actorId, 'repository.board.task_data_rule_deleted', `${repositoryId}:${ruleId}:${String(existing.path_prefix)}`, repositoryId);
    return { deleted: true, id: ruleId };
  });
}

export async function listBoardTaskDataWrites(
  store: Store,
  repositoryId: string,
  options: { offset?: number; limit?: number; taskId?: string } = {},
): Promise<{ writes: BoardTaskDataWriteRecord[]; total: number; next_offset: number | null }> {
  const offset = typeof options.offset === 'number' && Number.isSafeInteger(options.offset) && options.offset >= 0 ? options.offset : 0;
  const limit = typeof options.limit === 'number' && Number.isSafeInteger(options.limit) && options.limit >= 1
    ? Math.min(options.limit, 100)
    : 20;
  const where = options.taskId ? 'WHERE repository_id=? AND task_id=?' : 'WHERE repository_id=?';
  const params = options.taskId ? [repositoryId, options.taskId] : [repositoryId];
  const db = oldSql(store.pg);
  const total = Number((await db.get(`SELECT COUNT(*) AS count FROM public_board_task_data_writes ${where}`, ...params))?.count ?? 0);
  const rows = await db.all(
    `SELECT * FROM public_board_task_data_writes
      ${where}
      ORDER BY created_at_ms DESC, id DESC
      LIMIT ? OFFSET ?`,
    ...params,
    limit,
    offset,
  );
  const writes = rows.map(projectTaskDataWriteRow);
  const nextOffset = offset + writes.length < total ? offset + writes.length : null;
  return { writes, total, next_offset: nextOffset };
}

export async function buildBoardTaskDataConfigView(store: Store, repositoryId: string): Promise<Json> {
  return {
    rules: await listBoardTaskDataRules(store, repositoryId) as unknown as Json,
    allowed_extensions: [...BOARD_TASK_DATA_ALLOWED_EXTENSIONS],
    default_extensions: [...BOARD_TASK_DATA_DEFAULT_EXTENSIONS],
    limits: BOARD_TASK_DATA_LIMITS as unknown as Json,
  };
}

function pathMatchesPrefix(cleanPath: string, prefix: string): boolean {
  if (!prefix) return false;
  return cleanPath === prefix || cleanPath.startsWith(`${prefix}/`);
}

async function enqueueTaskBoardTriggeredExtensions(
  store: Store,
  repositoryId: string,
  slugs: readonly string[],
  context: {
    writeId: string;
    taskId: string;
    rule: BoardTaskDataRuleView;
    path: string;
    sha256: string;
  },
  nowMs: number,
): Promise<string[]> {
  if (!slugs.length || !independentBoardOrigin(store)) return [];
  const isPublished = (await publishedRepositories(store, repositoryId)).some(row => String(row.repository_id) === repositoryId);
  if (!isPublished) return [];

  const bySlug = new Map((await listBoardExtensions(store, repositoryId)).map(ext => [ext.slug, ext]));
  const triggered: string[] = [];
  const pending: { id: string; payload: string; eligibleAt: number }[] = [];
  for (const slug of slugs) {
    const ext = bySlug.get(slug);
    if (!ext || !ext.enabled) continue;
    const cooldownUntil = ext.last_collected_at && ext.triggers.cooldown_ms > 0
      ? ext.last_collected_at + ext.triggers.cooldown_ms
      : 0;
    const eligibleAt = Math.max(nowMs, cooldownUntil);
    const pendingPayload = JSON.stringify({
      triggerKind: 'task_board_data',
      triggerRef: `task_board_data:${context.writeId}`,
      triggerContext: {
        kind: 'task_board_data',
        write_id: context.writeId,
        task_id: context.taskId,
        rule_id: context.rule.id,
        rule_name: context.rule.name,
        path: context.path,
        sha256: context.sha256,
      },
    });
    pending.push({ id: ext.id, payload: pendingPayload, eligibleAt });
    triggered.push(ext.slug);
  }
  // Same coalescing as a webhook trigger (extension-triggers.ts), in the caller's transaction (the write's receipt records
  // what was queued).
  if (pending.length) await store.pg.transaction(async sql => {
    for (const item of pending) await sql`UPDATE public_board_extensions
          SET pending_trigger_json=${item.payload},
              pending_trigger_at=CASE
                WHEN pending_trigger_at IS NOT NULL AND pending_trigger_at < ${item.eligibleAt} THEN pending_trigger_at
                ELSE ${item.eligibleAt}::bigint
              END
        WHERE id=${item.id} AND enabled=1`;
  });
  return triggered;
}

async function pruneTaskDataWrites(store: Store, repositoryId: string): Promise<void> {
  await oldSql(store.pg).run(
    `DELETE FROM public_board_task_data_writes
      WHERE repository_id=?
        AND id NOT IN (
          SELECT id FROM public_board_task_data_writes
           WHERE repository_id=?
           ORDER BY created_at_ms DESC, id DESC
           LIMIT ?
        )`,
    repositoryId,
    repositoryId,
    BOARD_TASK_DATA_LIMITS.max_writes_retained_per_repo,
  );
}

export interface ExecuteTaskBoardDataWriteOptions {
  store: Store;
  task: Row;
  boardDirectory: string | null | undefined;
  args: unknown;
  pokeExtensions?: () => void;
  onUploaded?: (notice: TaskBoardDataUploadNotice) => Promise<void> | void;
  now?: () => number;
}

/**
 * Controlled tool executor for `write_board_data(path, content)` inside a project task.
 * Enforces task grant, admin-configured Task Board Data Rules, non-executable data extensions,
 * fail-closed credential/presigned-URL scanning, rate/size budgets, audit logging, and automatic
 * `trigger_extensions` rebuild enqueuing.
 */
export async function executeTaskBoardDataWrite(opts: ExecuteTaskBoardDataWriteOptions): Promise<Record<string, unknown>> {
  const { store, task, boardDirectory, args } = opts;
  const repoId = String(task.repository_id);
  const taskId = String(task.id);

  if (!(await effectiveWrites(store, task)).includes('board_data')) {
    const why = await heldWriteRefusal(store, task, 'board_data');
    return {
      error: 'delivery_not_granted',
      cause: why?.cause ?? 'not_granted',
      detail: why?.message ?? 'This task does not hold the board_data write grant.',
    };
  }
  if (!boardDirectory) {
    return { error: 'board_service_unavailable', detail: 'Public board storage is not configured in this control plane.' };
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { error: 'invalid_arguments', detail: 'write_board_data requires path (string) and content (string).' };
  }
  const input = args as Record<string, unknown>;
  if (typeof input.path !== 'string' || !input.path.trim() || typeof input.content !== 'string') {
    return { error: 'invalid_arguments', detail: 'write_board_data requires non-empty path (string) and content (string).' };
  }
  if (input.rule_id !== undefined && (typeof input.rule_id !== 'string' || !input.rule_id.trim())) {
    return { error: 'invalid_arguments', detail: 'rule_id must be a non-empty string when provided.' };
  }
  if (input.trigger !== undefined && typeof input.trigger !== 'boolean') {
    return { error: 'invalid_arguments', detail: 'trigger must be a boolean when provided.' };
  }

  let cleanPath: string;
  try {
    cleanPath = validateBoardDataPath(input.path, 'path');
  } catch (err) {
    return {
      error: err instanceof HttpError ? err.code : 'invalid_board_data_path',
      detail: 'Invalid board data path. Must be a relative POSIX path without hidden segments or "..".',
    };
  }

  const parsedTaskInput = (() => {
    try { return taskInput(store, task.input); } catch { return {}; }
  })();
  const pinnedRuleIds: string[] | null = Array.isArray(parsedTaskInput?.board_data_rule_ids)
    ? parsedTaskInput.board_data_rule_ids.filter((id: unknown): id is string => typeof id === 'string' && !!id.trim())
    : null;

  const allEnabledRules = (await listBoardTaskDataRules(store, repoId)).filter(r => r.enabled);
  let candidateRules = pinnedRuleIds
    ? allEnabledRules.filter(r => pinnedRuleIds.includes(r.id))
    : allEnabledRules;
  if (typeof input.rule_id === 'string' && input.rule_id.trim()) {
    candidateRules = candidateRules.filter(r => r.id === input.rule_id);
  }
  if (!candidateRules.length) {
    return {
      error: 'board_task_data_rule_forbidden',
      detail: 'No enabled administrator-approved Task Board Data Rule is authorized for this task.',
    };
  }

  const matchedRule = candidateRules.find(r => pathMatchesPrefix(cleanPath, r.path_prefix));
  if (!matchedRule) {
    return {
      error: 'board_task_data_path_forbidden',
      detail: `Path "${cleanPath}" is outside authorized path_prefix (${candidateRules.map(r => r.path_prefix + '/').join(', ')}).`,
    };
  }

  const ext = extname(cleanPath).toLowerCase();
  if (!ext || !ALLOWED_EXT_SET.has(ext) || !matchedRule.allowed_extensions.includes(ext as BoardTaskDataAllowedExtension)) {
    return {
      error: 'board_task_data_extension_forbidden',
      detail: `File extension "${ext || '(none)'}" is not allowed by rule "${matchedRule.name}" (allowed: ${matchedRule.allowed_extensions.join(', ')}).`,
    };
  }

  const bytes = Buffer.from(input.content, 'utf8');
  if (bytes.length > matchedRule.max_file_bytes) {
    return {
      error: 'board_data_file_too_large',
      detail: `Content size (${bytes.length} bytes) exceeds rule limit (${matchedRule.max_file_bytes} bytes).`,
    };
  }

  const nowMs = opts.now ? opts.now() : resolveBoardNow(store);
  const windowStart = nowMs - 3600_000;
  // Counted before the file is written, outside any transaction: writes that run at the same time may each pass a limit
  // the last one fills.
  const db = oldSql(store.pg);
  const taskWriteCount = Number(
    (await db.get(
      "SELECT COUNT(*) AS count FROM public_board_task_data_writes WHERE task_id=? AND status='written'",
      taskId,
    ))?.count ?? 0,
  );
  if (taskWriteCount >= BOARD_TASK_DATA_LIMITS.max_writes_per_task) {
    return {
      error: 'board_task_data_rate_limited',
      detail: `This task has reached its maximum board data write limit (${BOARD_TASK_DATA_LIMITS.max_writes_per_task}).`,
    };
  }
  const repoHourlyCount = Number(
    (await db.get(
      "SELECT COUNT(*) AS count FROM public_board_task_data_writes WHERE repository_id=? AND status='written' AND created_at_ms>=?",
      repoId,
      windowStart,
    ))?.count ?? 0,
  );
  if (repoHourlyCount >= BOARD_TASK_DATA_LIMITS.max_writes_per_repo_hour) {
    return {
      error: 'board_task_data_rate_limited',
      detail: `Repository hourly task board data write limit (${BOARD_TASK_DATA_LIMITS.max_writes_per_repo_hour}/hour) exceeded.`,
    };
  }

  const writeId = `btw_${randomId().slice(0, 16)}`;
  const createdIso = new Date(nowMs).toISOString();
  const contentSha = createHash('sha256').update(bytes).digest('hex');

  let saved;
  try {
    saved = await saveBoardDataBatch(
      store,
      boardDirectory,
      repoId,
      [{ path: cleanPath, bytes }],
      `task:${taskId}`,
      {
        allowOverwrite: matchedRule.allow_overwrite,
        maxFileBytes: matchedRule.max_file_bytes,
        skipAudit: true,
      },
    );
  } catch (err) {
    const code = err instanceof HttpError ? err.code : 'board_data_write_failed';
    const detail = err instanceof HttpError
      ? code === 'board_data_secret_blocked'
        ? 'Content was rejected fail-closed by the public board credential/private-key/presigned-URL scanner. Remove all credentials, keys, tokens, or presigned URLs before writing.'
        : code === 'board_data_already_exists'
          ? `File "${cleanPath}" already exists and rule "${matchedRule.name}" forbids overwriting.`
          : `Board data write failed (${code}).`
      : 'Board data write failed.';
    await store.pg.transaction(async () => {
      await db.run(
        `INSERT INTO public_board_task_data_writes
          (id, repository_id, rule_id, rule_name, task_id, path, bytes, sha256, status, error_code,
           triggered_extensions_json, created_at_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'rejected', ?, '[]', ?, ?)`,
        writeId,
        repoId,
        matchedRule.id,
        matchedRule.name,
        taskId,
        cleanPath,
        bytes.length,
        contentSha,
        code,
        nowMs,
        createdIso,
      );
      await pruneTaskDataWrites(store, repoId);
      store.audit(`task:${taskId}`, 'repository.board.task_data_rejected', `${repoId}/${cleanPath} (${code})`, repoId);
    });
    return { error: code, detail, rule: { id: matchedRule.id, name: matchedRule.name }, path: cleanPath };
  }

  const writtenFile = saved.files[0]!;
  const shouldTrigger = input.trigger !== false;
  // The receipt and the tabs it queues for a rebuild commit together; the file is written before it. The board_data.uploaded
  // triggers are evaluated once it committed (onUploaded).
  const triggered = await store.pg.transaction(async () => {
    const queued = shouldTrigger
      ? await enqueueTaskBoardTriggeredExtensions(
          store,
          repoId,
          matchedRule.trigger_extensions,
          { writeId, taskId, rule: matchedRule, path: writtenFile.path, sha256: writtenFile.sha256 },
          nowMs,
        )
      : [];
    await db.run('UPDATE public_board_task_data_rules SET last_used_at=? WHERE id=?', nowMs, matchedRule.id);
    await db.run(
      `INSERT INTO public_board_task_data_writes
        (id, repository_id, rule_id, rule_name, task_id, path, bytes, sha256, status, error_code,
         triggered_extensions_json, created_at_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'written', NULL, ?, ?, ?)`,
      writeId,
      repoId,
      matchedRule.id,
      matchedRule.name,
      taskId,
      writtenFile.path,
      writtenFile.bytes,
      writtenFile.sha256,
      JSON.stringify(queued),
      nowMs,
      createdIso,
    );
    await pruneTaskDataWrites(store, repoId);
    store.audit(`task:${taskId}`, 'repository.board.task_data_written', `${repoId}/${writtenFile.path}`, repoId);
    return queued;
  });

  if (triggered.length) {
    opts.pokeExtensions?.();
  }
  // The tool answers only after the board_data.uploaded triggers were evaluated.
  await opts.onUploaded?.({
    repository_id: repoId,
    upload_id: writeId,
    source: 'task',
    rule_id: matchedRule.id,
    rule_name: matchedRule.name,
    task_id: taskId,
    source_trigger_id: typeof parsedTaskInput?.event_trigger_id === 'string' ? parsedTaskInput.event_trigger_id : null,
    paths: [writtenFile.path],
    bytes: writtenFile.bytes,
    sha256: writtenFile.sha256,
    created_at_ms: nowMs,
  });

  return {
    ok: true,
    write_id: writeId,
    path: writtenFile.path,
    bytes: writtenFile.bytes,
    sha256: writtenFile.sha256,
    revision: saved.revision,
    rule: { id: matchedRule.id, name: matchedRule.name, path_prefix: matchedRule.path_prefix },
    triggered_extensions: triggered,
  };
}
