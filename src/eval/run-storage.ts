import type { Row, Store } from '../storage/database.js';
import type { Json } from '../core/security.js';
import type { EvalScoreLayer } from './scoring.js';
import type { EvalSplit } from './storage.js';

/**
 * Evaluation runs: the Target/Gate execution layer of the RSI plan (docs/design/evaluation-and-rsi.md).
 *
 * A run replays the active tasks of one eval set through the resolved model, scores every observed
 * result with the deterministic scorer and stores three aggregates (`complete` / `valid` / `coverage`).
 * Every model call is metered in the run-private `eval_run_usage` ledger, which is never written by
 * or read by the production `model_requests` accounting paths.
 *
 * Runs are strictly dormant: nothing here is started by a timer, a schedule, a task hook or any
 * other background path. The only way a run leaves `pending` is the explicit super-admin start API
 * (`src/eval/run-service.ts`), which executes synchronously inside that one HTTP request.
 */

export const EVAL_RUN_STATUSES = ['pending', 'running', 'completed', 'failed', 'cancelled'] as const;
export type EvalRunStatus = typeof EVAL_RUN_STATUSES[number];

export const EVAL_RUN_RESULT_STATUSES = ['scored', 'skipped', 'failed'] as const;
export type EvalRunResultStatus = typeof EVAL_RUN_RESULT_STATUSES[number];

export const EVAL_RUN_USAGE_STATES = ['received', 'failed', 'timeout', 'cancelled'] as const;
export type EvalRunUsageState = typeof EVAL_RUN_USAGE_STATES[number];

export interface EvalRunSummary {
  id: string;
  repository_id: string;
  set_id: string;
  model_id: string;
  model_name: string;
  /** `null` when the run replays every active split of the set. */
  split: EvalSplit | null;
  status: EvalRunStatus;
  tasks_total: number;
  tasks_scored: number;
  tasks_skipped: number;
  tasks_failed: number;
  tasks_passed: number;
  score_sum: number | null;
  /** See evalRunAggregates in run-completion.ts: coverage is defined whenever the roster is non-empty. */
  coverage: number | null;
  complete: number | null;
  valid: number | null;
  error: string | null;
  created_at: string;
  created_by: string | null;
  started_at: string | null;
  finished_at: string | null;
}

/** Run result summary: never carries `expected`, never carries the raw `observed` payload. */
export interface EvalRunResultSummary {
  id: string;
  run_id: string;
  task_id: string;
  split: EvalSplit;
  status: EvalRunResultStatus;
  passed: boolean | null;
  score: number | null;
  layers: EvalScoreLayer[] | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
}

/** Result detail: the one read that returns the `observed` payload handed to the scorer. */
export interface EvalRunResultDetail extends EvalRunResultSummary {
  observed: Json;
}

/** One metered model call of a run, kept in the run-private usage ledger. */
export interface EvalRunUsageSummary {
  id: string;
  run_id: string;
  task_id: string | null;
  model_id: string;
  model_name: string;
  request_id: string;
  requested_at: string;
  duration_ms: number | null;
  http_status: number | null;
  state: EvalRunUsageState;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  currency: string | null;
  cost: number | null;
  error: string | null;
}

/**
 * A start request executes its run inside one HTTP request, so a run still `running` when the control plane starts was
 * interrupted by a crash or a stop: it fails closed. Only the control plane opens the store (src/main.ts), before it
 * accepts requests.
 */
export async function failInterruptedEvalRuns(store: Store): Promise<void> {
  await store.pg.sql`UPDATE eval_runs SET status='failed', error='eval_run_interrupted', finished_at=now()
    WHERE status='running' AND finished_at IS NULL`;
}

function optionalNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function optionalText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function parseStoredJson(value: unknown): Json {
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Json : {};
  } catch {
    return {};
  }
}

function parseStoredLayers(value: unknown): EvalScoreLayer[] | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed as EvalScoreLayer[] : null;
  } catch {
    return null;
  }
}

export function toEvalRunSummary(row: Row): EvalRunSummary {
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    set_id: String(row.set_id),
    model_id: String(row.model_id),
    model_name: String(row.model_name),
    split: row.split === null || row.split === undefined ? null : String(row.split) as EvalSplit,
    status: String(row.status) as EvalRunStatus,
    tasks_total: Number(row.tasks_total ?? 0),
    tasks_scored: Number(row.tasks_scored ?? 0),
    tasks_skipped: Number(row.tasks_skipped ?? 0),
    tasks_failed: Number(row.tasks_failed ?? 0),
    tasks_passed: Number(row.tasks_passed ?? 0),
    score_sum: optionalNumber(row.score_sum),
    coverage: optionalNumber(row.coverage),
    complete: optionalNumber(row.complete),
    valid: optionalNumber(row.valid),
    error: optionalText(row.error),
    created_at: String(row.created_at),
    created_by: optionalText(row.created_by),
    started_at: optionalText(row.started_at),
    finished_at: optionalText(row.finished_at),
  };
}

export function toEvalRunResultSummary(row: Row): EvalRunResultSummary {
  return {
    id: String(row.id),
    run_id: String(row.run_id),
    task_id: String(row.task_id),
    split: String(row.split) as EvalSplit,
    status: String(row.status) as EvalRunResultStatus,
    passed: row.passed === null || row.passed === undefined ? null : Number(row.passed) === 1,
    score: optionalNumber(row.score),
    layers: parseStoredLayers(row.layers),
    error: optionalText(row.error),
    started_at: String(row.started_at),
    finished_at: optionalText(row.finished_at),
  };
}

export function toEvalRunResultDetail(row: Row): EvalRunResultDetail {
  return { ...toEvalRunResultSummary(row), observed: parseStoredJson(row.observed) };
}

export function toEvalRunUsageSummary(row: Row): EvalRunUsageSummary {
  return {
    id: String(row.id),
    run_id: String(row.run_id),
    task_id: optionalText(row.task_id),
    model_id: String(row.model_id),
    model_name: String(row.model_name),
    request_id: String(row.request_id),
    requested_at: String(row.requested_at),
    duration_ms: optionalNumber(row.duration_ms),
    http_status: optionalNumber(row.http_status),
    state: String(row.state) as EvalRunUsageState,
    input_tokens: optionalNumber(row.input_tokens),
    output_tokens: optionalNumber(row.output_tokens),
    cached_input_tokens: optionalNumber(row.cached_input_tokens),
    currency: optionalText(row.currency),
    cost: optionalNumber(row.cost),
    error: optionalText(row.error),
  };
}

/** The active roster of a run: every active task of the set (the bank lives in PostgreSQL), optionally pinned to one split. */
export async function evalRunRoster(store: Store, setId: string, split: EvalSplit | null, offset = 0, limit: number | null = null): Promise<Row[]> {
  const sql = store.pg.sql;
  return await sql`SELECT id, split FROM eval_tasks WHERE set_id=${setId} AND status='active' AND ${split ? sql`split=${split}` : sql`true`}
    ORDER BY created_at, id LIMIT ${limit} OFFSET ${offset}` as Row[];
}

export async function evalRunRosterCount(store: Store, setId: string, split: EvalSplit | null): Promise<number> {
  const sql = store.pg.sql;
  const [row] = await sql`SELECT count(*)::integer AS n FROM eval_tasks WHERE set_id=${setId} AND status='active'
    AND ${split ? sql`split=${split}` : sql`true`}`;
  return Number(row?.n ?? 0);
}
