import { createHash } from 'node:crypto';
import type { Row, Store } from '../storage/database.js';
import { fail, type Json } from '../core/security.js';
import { oldSql } from '../db/old-sql.js';

/**
 * Evaluation task bank: the fixed task set RSI candidates are judged against. Its tables live in PostgreSQL
 * (db/migrations/control/0020_project_operations.sql).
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

/**
 * Evaluation data lives in PostgreSQL: the bank in `eval_sets`/`eval_tasks`, the run tables in
 * src/eval/run-storage.ts, and the crash-recovery sweep of orphaned `running` rows in `failInterruptedEvalRuns`.
 */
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

export async function toEvalSetSummary(store: Store, row: Row): Promise<EvalSetSummary> {
  const counts: Record<EvalSplit, number> = { train: 0, validation: 0, test: 0 };
  for (const item of await oldSql(store.pg).all('SELECT split, count(*) n FROM eval_tasks WHERE set_id=? AND status=\'active\' GROUP BY split', row.id)) {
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
