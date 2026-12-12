import { createHash } from 'node:crypto';
import type { Row, Store } from '../storage/database.js';
import { fail, type Json } from '../core/security.js';
import { evalRunStorage } from './run-storage.js';

/**
 * Evaluation task bank: the fixed task set RSI candidates are judged against.
 *
 * `eval_sets` groups tasks for one repository. `eval_tasks` holds the public prompt/context plus a
 * benchmark-private `expected` payload that is never returned by list endpoints. `task_key` makes a
 * task occupy exactly one split, so the same prompt can never leak from validation into test.
 */
export const EVAL_SPLITS = ['train', 'validation', 'test'] as const;
export type EvalSplit = typeof EVAL_SPLITS[number];

export const EVAL_SOURCES = ['task_history', 'failure', 'manual', 'outcome', 'outcome_escape'] as const;
export type EvalSource = typeof EVAL_SOURCES[number];

export const EVAL_TASK_STATUSES = ['active', 'retired'] as const;
export type EvalTaskStatus = typeof EVAL_TASK_STATUSES[number];

export const EVAL_SET_NAME_MAX = 120;
export const EVAL_SET_DESCRIPTION_MAX = 2_000;
export const EVAL_TASK_TITLE_MAX = 200;
export const EVAL_TASK_PROMPT_MAX = 60_000;
export const EVAL_TASK_CONTEXT_MAX_BYTES = 256 * 1024;
export const EVAL_TASK_EXPECTED_MAX_BYTES = 256 * 1024;
export const EVAL_TASK_TAGS_MAX = 20;
export const EVAL_TASK_TAG_MAX = 40;

export interface EvalSetSummary {
  id: string;
  repository_id: string;
  name: string;
  description: string;
  created_at: string;
  created_by: string | null;
  task_counts: Record<EvalSplit, number>;
}

/** Public task shape: `expected` is deliberately absent so list/detail cannot leak answers. */
export interface EvalTaskSummary {
  id: string;
  set_id: string;
  repository_id: string;
  split: EvalSplit;
  title: string;
  prompt: string;
  context: Json;
  source: EvalSource;
  source_ref: string | null;
  tags: string[];
  status: EvalTaskStatus;
  created_at: string;
  created_by: string | null;
}

/** Detail view used by the evaluation runner (PR3), never by the public list endpoints. */
export interface EvalTaskDetail extends EvalTaskSummary {
  expected: Json;
}

export function evalStorage(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS eval_sets(
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      created_by TEXT
    );
    CREATE INDEX IF NOT EXISTS eval_sets_repository ON eval_sets(repository_id);
    CREATE TABLE IF NOT EXISTS eval_tasks(
      id TEXT PRIMARY KEY,
      set_id TEXT NOT NULL REFERENCES eval_sets(id) ON DELETE CASCADE,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      split TEXT NOT NULL CHECK(split IN ('train','validation','test')),
      task_key TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      context TEXT NOT NULL DEFAULT '{}',
      expected TEXT NOT NULL DEFAULT '{}',
      source TEXT NOT NULL CHECK(source IN ('task_history','failure','manual','outcome','outcome_escape')),
      source_ref TEXT,
      tags TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','retired')),
      created_at TEXT NOT NULL,
      created_by TEXT,
      UNIQUE(set_id, task_key)
    );
    CREATE INDEX IF NOT EXISTS eval_tasks_set_split ON eval_tasks(set_id, split, status);
    CREATE INDEX IF NOT EXISTS eval_tasks_repository ON eval_tasks(repository_id, status);
  `);
  // Safe SQLite table-rebuild migration for existing databases whose eval_tasks CHECK predates outcome / outcome_escape.
  const tableDef = store.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='eval_tasks'");
  if (typeof tableDef?.sql === 'string' && !tableDef.sql.includes("'outcome_escape'")) {
    store.db.exec('PRAGMA foreign_keys = OFF;');
    try {
      store.transaction(() => {
        store.db.exec(`
          CREATE TABLE eval_tasks_migrated(
            id TEXT PRIMARY KEY,
            set_id TEXT NOT NULL REFERENCES eval_sets(id) ON DELETE CASCADE,
            repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
            split TEXT NOT NULL CHECK(split IN ('train','validation','test')),
            task_key TEXT NOT NULL,
            title TEXT NOT NULL,
            prompt TEXT NOT NULL,
            context TEXT NOT NULL DEFAULT '{}',
            expected TEXT NOT NULL DEFAULT '{}',
            source TEXT NOT NULL CHECK(source IN ('task_history','failure','manual','outcome','outcome_escape')),
            source_ref TEXT,
            tags TEXT NOT NULL DEFAULT '[]',
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','retired')),
            created_at TEXT NOT NULL,
            created_by TEXT,
            UNIQUE(set_id, task_key)
          );
          INSERT INTO eval_tasks_migrated(
            id, set_id, repository_id, split, task_key, title, prompt, context, expected,
            source, source_ref, tags, status, created_at, created_by
          )
          SELECT
            id, set_id, repository_id, split, task_key, title, prompt, context, expected,
            source, source_ref, tags, status, created_at, created_by
          FROM eval_tasks;
          DROP TABLE eval_tasks;
          ALTER TABLE eval_tasks_migrated RENAME TO eval_tasks;
          CREATE INDEX IF NOT EXISTS eval_tasks_set_split ON eval_tasks(set_id, split, status);
          CREATE INDEX IF NOT EXISTS eval_tasks_repository ON eval_tasks(repository_id, status);
        `);
      });
    } finally {
      store.db.exec('PRAGMA foreign_keys = ON;');
    }
  }
  // Runs ride the same init: run tables plus the crash-recovery sweep for orphaned `running` rows
  // (src/eval/run-storage.ts). No run activity keeps both steps no-ops.
  evalRunStorage(store);
}

export function parseEvalSplit(value: unknown): EvalSplit {
  if (typeof value !== 'string' || !(EVAL_SPLITS as readonly string[]).includes(value)) fail(400, 'eval_invalid_split', 'split');
  return value as EvalSplit;
}

export function parseEvalSource(value: unknown): EvalSource {
  if (typeof value !== 'string' || !(EVAL_SOURCES as readonly string[]).includes(value)) fail(400, 'eval_invalid_source', 'source');
  return value as EvalSource;
}

export function evalText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) fail(400, 'eval_invalid_' + field, field);
  return value as string;
}

export function evalJsonObject(value: unknown, field: string, maxBytes: number): Json {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) fail(400, 'eval_invalid_' + field, field);
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    fail(400, 'eval_invalid_' + field, field);
  }
  if (Buffer.byteLength(serialized!) > maxBytes) fail(400, 'eval_invalid_' + field, field);
  return value as Json;
}

export function evalTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > EVAL_TASK_TAGS_MAX) fail(400, 'eval_invalid_tags', 'tags');
  const seen = new Set<string>();
  for (const raw of value as unknown[]) {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > EVAL_TASK_TAG_MAX || raw.includes('\0')) fail(400, 'eval_invalid_tags', 'tags');
    seen.add((raw as string).trim());
  }
  return [...seen];
}

/**
 * Stable identity for deduplication. Always keyed on the prompt itself, never on the source reference:
 * the same prompt imported from history and typed by hand must collide inside one set, otherwise the same
 * question could be filed in both `validation` and `test` and leak the answer between splits. `source_ref`
 * stays on the row for provenance only.
 */
export function evalTaskKey(prompt: string): string {
  return 'prompt:' + createHash('sha256').update(prompt.trim().replace(/\r\n/g, '\n')).digest('hex');
}

function parseJsonColumn(value: unknown): Json {
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseTagColumn(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === 'string') : [];
  } catch {
    return [];
  }
}

export function toEvalTaskSummary(row: Row): EvalTaskSummary {
  return {
    id: String(row.id),
    set_id: String(row.set_id),
    repository_id: String(row.repository_id),
    split: String(row.split) as EvalSplit,
    title: String(row.title),
    prompt: String(row.prompt),
    context: parseJsonColumn(row.context),
    source: String(row.source) as EvalSource,
    source_ref: row.source_ref == null ? null : String(row.source_ref),
    tags: parseTagColumn(row.tags),
    status: String(row.status) as EvalTaskStatus,
    created_at: String(row.created_at),
    created_by: row.created_by == null ? null : String(row.created_by),
  };
}

export function toEvalTaskDetail(row: Row): EvalTaskDetail {
  return { ...toEvalTaskSummary(row), expected: parseJsonColumn(row.expected) };
}

export function toEvalSetSummary(store: Store, row: Row): EvalSetSummary {
  const counts: Record<EvalSplit, number> = { train: 0, validation: 0, test: 0 };
  for (const item of store.all('SELECT split, count(*) n FROM eval_tasks WHERE set_id=? AND status=\'active\' GROUP BY split', row.id)) {
    if ((EVAL_SPLITS as readonly string[]).includes(String(item.split))) counts[String(item.split) as EvalSplit] = Number(item.n);
  }
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    name: String(row.name),
    description: String(row.description ?? ''),
    created_at: String(row.created_at),
    created_by: row.created_by == null ? null : String(row.created_by),
    task_counts: counts,
  };
}
