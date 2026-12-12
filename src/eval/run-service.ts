import type { Row, Store } from '../storage/database.js';
import { fail, randomId, type Json } from '../core/security.js';
import { openModel, readVisibleModel, type RuntimeModel } from '../agent/model.js';
import { oldRow } from '../tasks/repo/shape.js';
import { oldSql } from '../db/old-sql.js';
import { TaskError } from '../agent/common.js';
import { getEvalTask } from './service.js';
import { evalHasContract, scoreEvalTask } from './scoring.js';
import {
  evalRunRoster,
  evalRunRosterCount,
  toEvalRunResultDetail,
  toEvalRunResultSummary,
  toEvalRunSummary,
  toEvalRunUsageSummary,
  type EvalRunResultDetail,
  type EvalRunResultSummary,
  type EvalRunSummary,
  type EvalRunUsageSummary,
} from './run-storage.js';
import { parseEvalSplit, type EvalSplit, type EvalTaskDetail } from './storage.js';
import {
  evalCost,
  evalModelCompletion,
  evalRunPrompt,
  evalRunAggregates,
  observedFromCompletion,
  type EvalCompletionOutcome,
} from './run-completion.js';

/**
 * Evaluation run orchestration (docs/design/evaluation-and-rsi.md, evolution step 2).
 *
 * Runs are dormant by construction: nothing in this module is reachable from a timer, a schedule,
 * a task hook or any other background path. `createEvalRun` only files a `pending` row; the run
 * moves and executes exclusively inside the super-admin start API call, which awaits the whole
 * serial loop before answering. Cancelling is cooperative: the cancel API flips the row's status
 * and aborts the in-flight completion of the start call currently executing this run.
 */

const nowIso = () => new Date().toISOString();

/** Abort handles of the runs a start call is currently executing in this process. */
const activeControllers = new Map<string, AbortController>();

// The runs, their results and their usage live in PostgreSQL with the task bank (db/migrations/control/0033_*), read in
// the shape the SQLite tables had (oldSql).
const statements = (store: Store) => oldSql(store.pg);

async function requireRun(store: Store, id: string): Promise<Row> {
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) fail(404, 'eval_run_not_found', 'id');
  const row = await statements(store).get('SELECT * FROM eval_runs WHERE id=?', id);
  if (!row) fail(404, 'eval_run_not_found', 'id');
  return row!;
}

async function requireSet(store: Store, setId: unknown): Promise<Row> {
  if (typeof setId !== 'string' || !setId || setId.includes('\0')) fail(400, 'eval_invalid_set_id', 'set_id');
  const [set] = await store.pg.sql`SELECT id, repository_id FROM eval_sets WHERE id=${setId as string}`;
  if (!set) fail(404, 'eval_set_not_found', 'set_id');
  return set as Row;
}

/**
 * Resolves the model a run replays its roster against: an explicit super-admin choice, or the
 * repository's configured default model. Strict failure-closed: the model must be visible to the
 * set's repository, and nothing silently falls back to another model.
 */
export async function resolveRunModel(store: Store, repositoryId: string, modelId: unknown): Promise<{ model_id: string; model_name: string }> {
  let id: string;
  if (modelId === undefined || modelId === null) {
    const [policy] = await store.pg.sql`SELECT model_id FROM policies WHERE repository_id=${repositoryId}`;
    id = String(policy?.model_id ?? '');
    if (!id) fail(400, 'eval_model_not_configured', 'model_id');
  } else {
    if (typeof modelId !== 'string' || !modelId.trim() || modelId.includes('\0')) fail(400, 'eval_invalid_model_id', 'model_id');
    id = modelId as string;
  }
  const row = await readVisibleModel(store, repositoryId, id);
  if (!row) fail(404, 'model_not_found', 'model_id');
  return { model_id: String(row!.id), model_name: String(row!.model_name) };
}

export async function createEvalRun(
  store: Store,
  input: { set_id?: unknown; model_id?: unknown; split?: unknown },
  actor: string,
): Promise<EvalRunSummary> {
  const set = await requireSet(store, input.set_id);
  const repositoryId = String(set.repository_id);
  const split = input.split === undefined || input.split === null ? null : parseEvalSplit(input.split);
  const model = await resolveRunModel(store, repositoryId, input.model_id);
  // The roster is fixed at start; a non-empty bank is validated here so a pending run cannot sit
  // on a set it would never be able to measure.
  if (await evalRunRosterCount(store, String(set.id), split) < 1) fail(400, 'eval_run_no_tasks', 'set_id');
  const id = randomId();
  await store.pg.transaction(async () => {
    await statements(store).run(
      'INSERT INTO eval_runs(id,repository_id,set_id,model_id,model_name,split,status,tasks_total,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)',
      id, repositoryId, String(set.id), model.model_id, model.model_name, split, 'pending', 0, nowIso(), actor,
    );
    store.audit(actor, 'eval.run_created', id, repositoryId);
  });
  return getEvalRun(store, id);
}

export async function getEvalRun(store: Store, id: string): Promise<EvalRunSummary> {
  return toEvalRunSummary(await requireRun(store, id));
}

export async function listEvalRuns(
  store: Store,
  options: { repositoryId?: string; setId?: string; offset?: number; limit?: number } = {},
): Promise<{ runs: EvalRunSummary[]; total: number; next_offset: number | null }> {
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (options.repositoryId) { clauses.push('repository_id=?'); args.push(options.repositoryId); }
  if (options.setId) { clauses.push('set_id=?'); args.push(options.setId); }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const total = Number((await statements(store).get(`SELECT count(*) AS n FROM eval_runs ${where}`, ...(args as any[])))?.n ?? 0);
  const rows = await statements(store).all(`SELECT * FROM eval_runs ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, ...(args as any[]), limit, offset);
  return { runs: rows.map(toEvalRunSummary), total, next_offset: offset + rows.length < total ? offset + rows.length : null };
}

async function markRunFailed(store: Store, id: string, error: string): Promise<void> {
  await statements(store).run("UPDATE eval_runs SET status='failed', error=?, finished_at=? WHERE id=? AND status IN ('pending','running')",
    error.slice(0, 500), nowIso(), id);
}

/**
 * Opens the run's model right before the start transition. A configuration broken after creation
 * (model deleted, key revoked, insecure URL) fails the whole run closed instead of half-starting
 * it; nothing falls back to another model.
 */
async function openRunModel(store: Store, id: string, modelRow: Row): Promise<RuntimeModel> {
  try {
    return openModel(store, modelRow);
  } catch (error) {
    const reason = error instanceof TaskError ? String(error.code) : 'model_configuration_invalid';
    await markRunFailed(store, id, 'eval_model_unavailable: ' + reason);
    return fail(409, 'eval_model_unavailable', 'model_id');
  }
}

async function usageRow(
  store: Store,
  runId: string,
  taskId: string | null,
  model: RuntimeModel,
  outcome: EvalCompletionOutcome,
): Promise<void> {
  const id = randomId();
  const tokens = outcome.ok ? outcome.usage : { input_tokens: null, output_tokens: null, cached_input_tokens: null };
  const pricing = model.pricing;
  const cost = evalCost(pricing, tokens);
  await statements(store).run(
    `INSERT INTO eval_run_usage(id,run_id,task_id,model_id,model_name,request_id,requested_at,duration_ms,http_status,state,
      input_tokens,output_tokens,cached_input_tokens,currency,input_per_million,output_per_million,cache_per_million,cost,error)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, runId, taskId, model.id, model.model, randomId(), nowIso(),
    outcome.ok ? outcome.duration_ms : null,
    outcome.ok ? outcome.http_status : outcome.http_status,
    outcome.ok ? 'received' : outcome.state,
    tokens.input_tokens, tokens.output_tokens, tokens.cached_input_tokens,
    pricing?.currency ?? null, pricing?.input_per_million ?? null, pricing?.output_per_million ?? null, pricing?.cache_per_million ?? null,
    cost, outcome.ok ? null : outcome.error,
  );
}

async function executeRunTask(store: Store, runId: string, task: EvalTaskDetail, model: RuntimeModel, signal: AbortSignal): Promise<void> {
  const started = nowIso();
  if (!evalHasContract(task.expected)) {
    // No legal contract: nothing to measure, so the runner does not spend a model call on it.
    await statements(store).run(
      `INSERT INTO eval_run_results(id,run_id,task_id,split,status,passed,score,layers,observed,error,started_at,finished_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      randomId(), runId, task.id, task.split, 'skipped', null, null, null, null, null, started, nowIso(),
    );
    return;
  }
  const outcome = await evalModelCompletion(model, evalRunPrompt(task.prompt, task.context), signal);
  await usageRow(store, runId, task.id, model, outcome);
  if (outcome.ok) {
    const observed = observedFromCompletion(outcome.text);
    // The contract was verified above, so the score is non-null here; a null would mean the two
    // parses disagree, which is a runner fault and fails the task rather than faking a result.
    const score = scoreEvalTask(task.expected, observed);
    if (!score) throw new Error('eval_contract_drift');
    await statements(store).run(
      `INSERT INTO eval_run_results(id,run_id,task_id,split,status,passed,score,layers,observed,error,started_at,finished_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      randomId(), runId, task.id, task.split, 'scored', score.passed ? 1 : 0, score.score,
      JSON.stringify(score.layers), JSON.stringify(observed), null, started, nowIso(),
    );
    return;
  }
  if (outcome.state === 'cancelled') return; // the run was cancelled mid-task: the usage stays, no result row
  await statements(store).run(
    `INSERT INTO eval_run_results(id,run_id,task_id,split,status,passed,score,layers,observed,error,started_at,finished_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    randomId(), runId, task.id, task.split, 'failed', null, null, null, null, outcome.error, started, nowIso(),
  );
}

/** Writes the progress counters, and — for a run that finished its loop — the terminal aggregates. */
async function finalizeRun(store: Store, id: string): Promise<void> {
  await store.pg.transaction(async () => {
    // Locked: a cancellation committing meanwhile waits, and the counters below match the status they are written for.
    const row = await statements(store).get('SELECT status FROM eval_runs WHERE id=? FOR UPDATE', id);
    if (!row) return;
    const status = String(row.status);
    if (status !== 'running' && status !== 'cancelled') return;
    const counters = (await statements(store).get(
      `SELECT count(*) AS total,
        sum(CASE WHEN status='scored' THEN 1 ELSE 0 END) AS scored,
        sum(CASE WHEN status='skipped' THEN 1 ELSE 0 END) AS skipped,
        sum(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
        sum(CASE WHEN status='scored' AND passed=1 THEN 1 ELSE 0 END) AS passed,
        coalesce(sum(CASE WHEN status='scored' THEN score ELSE 0 END),0) AS score_sum
       FROM eval_run_results WHERE run_id=?`, id))!;
    const total = Number(counters.total ?? 0);
    const scored = Number(counters.scored ?? 0);
    const skipped = Number(counters.skipped ?? 0);
    const failed = Number(counters.failed ?? 0);
    const passed = Number(counters.passed ?? 0);
    const scoreSum = Number(counters.score_sum ?? 0);
    const aggregates = evalRunAggregates({ total, scored, skipped, failed, scoreSum });
    if (status === 'running') {
      await statements(store).run(
        `UPDATE eval_runs SET status='completed', finished_at=?, tasks_scored=?, tasks_skipped=?, tasks_failed=?,
          tasks_passed=?, score_sum=?, coverage=?, complete=?, valid=? WHERE id=? AND status='running'`,
        nowIso(), scored, skipped, failed, passed, scoreSum, aggregates.coverage, aggregates.complete, aggregates.valid, id,
      );
    } else {
      // A cancelled run measures nothing: progress counters stay, aggregates stay NULL.
      await statements(store).run(
        `UPDATE eval_runs SET finished_at=coalesce(finished_at,?), tasks_scored=?, tasks_skipped=?, tasks_failed=?,
          tasks_passed=?, score_sum=? WHERE id=? AND status='cancelled'`,
        nowIso(), scored, skipped, failed, passed, scoreSum, id,
      );
    }
  });
}

/**
 * Explicitly starts a pending run and executes it synchronously inside this call: the roster is
 * replayed serially, one completion per contracted task, every result and metered call persisted
 * as it happens. The caller's request answer is the terminal run summary.
 */
export async function startEvalRun(store: Store, id: string, actor: string): Promise<EvalRunSummary> {
  const run = await requireRun(store, id);
  if (String(run.status) !== 'pending') fail(409, 'eval_run_not_pending', 'id');
  const repositoryId = String(run.repository_id);
  const split = (run.split === null || run.split === undefined ? null : String(run.split)) as EvalSplit | null;

  const [found] = await store.pg.sql`SELECT * FROM models WHERE id=${String(run.model_id)}`;
  // openModel reads the row in its old SQLite shape, as every PostgreSQL reader of models hands it over.
  const modelRow = found ? oldRow(found) as Row : undefined;
  if (!modelRow) {
    await markRunFailed(store, id, 'eval_model_unavailable: model_not_found');
    fail(409, 'eval_model_unavailable', 'model_id');
  }
  const model = await openRunModel(store, id, modelRow!);

  const roster = await evalRunRoster(store, String(run.set_id), split);
  // Only one start moves a pending run: a second one finds no pending row to update.
  const transitioned = await store.pg.transaction(async () => {
    const { changes } = await statements(store).run(
      `UPDATE eval_runs SET status='running', started_at=?, tasks_total=?
       WHERE id=? AND status='pending'`,
      nowIso(), roster.length, id,
    );
    if (!changes) return false;
    store.audit(actor, 'eval.run_started', id, repositoryId);
    return true;
  });
  if (!transitioned) fail(409, 'eval_run_not_pending', 'id');

  const controller = new AbortController();
  activeControllers.set(id, controller);
  try {
    for (const item of roster) {
      if (controller.signal.aborted) break;
      if (String((await statements(store).get('SELECT status FROM eval_runs WHERE id=?', id))?.status) !== 'running') break;
      const task = await getEvalTask(store, String(item.id));
      await executeRunTask(store, id, task, model, controller.signal);
    }
  } catch (error) {
    // A runner fault fails the whole run; per-task failures are results, never exceptions.
    const detail = error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 300) : String(error);
    await markRunFailed(store, id, 'eval_run_error: ' + detail);
    return await getEvalRun(store, id);
  } finally {
    activeControllers.delete(id);
  }
  await finalizeRun(store, id);
  return getEvalRun(store, id);
}

export async function cancelEvalRun(store: Store, id: string, actor: string): Promise<EvalRunSummary> {
  const run = await requireRun(store, id);
  const status = String(run.status);
  if (status !== 'pending' && status !== 'running') fail(409, 'eval_run_not_cancellable', 'id');
  await store.pg.transaction(async () => {
    const { changes } = await statements(store).run(
      "UPDATE eval_runs SET status='cancelled', error='eval_run_cancelled', finished_at=? WHERE id=? AND status IN ('pending','running')", nowIso(), id);
    if (!changes) fail(409, 'eval_run_not_cancellable', 'id');
    store.audit(actor, 'eval.run_cancelled', id, String(run.repository_id));
  });
  // Aborts the in-flight completion of a start call executing this run in this process; the loop
  // notices the cancelled row at its next checkpoint and finalizes the progress counters.
  activeControllers.get(id)?.abort();
  return getEvalRun(store, id);
}

export async function getEvalRunResult(store: Store, id: string): Promise<EvalRunResultDetail> {
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) fail(404, 'eval_run_result_not_found', 'id');
  const row = await statements(store).get('SELECT * FROM eval_run_results WHERE id=?', id);
  if (!row) fail(404, 'eval_run_result_not_found', 'id');
  return toEvalRunResultDetail(row!);
}

async function evalRunUsageTotals(store: Store, runId: string): Promise<Json> {
  // sum() of a bigint column is numeric, which arrives as text: every total goes through Number below.
  const totals = (await statements(store).get(
    `SELECT count(*) AS calls,
      sum(CASE WHEN state='received' THEN 1 ELSE 0 END) AS received,
      sum(CASE WHEN state='failed' THEN 1 ELSE 0 END) AS failed_calls,
      sum(CASE WHEN state='timeout' THEN 1 ELSE 0 END) AS timeout_calls,
      sum(CASE WHEN state='cancelled' THEN 1 ELSE 0 END) AS cancelled_calls,
      sum(input_tokens) AS input_tokens,
      sum(output_tokens) AS output_tokens,
      sum(cached_input_tokens) AS cached_input_tokens,
      sum(CASE WHEN input_tokens IS NULL THEN 1 ELSE 0 END) AS calls_without_usage,
      sum(duration_ms) AS duration_ms
     FROM eval_run_usage WHERE run_id=?`, runId))!;
  const costs = (await statements(store).all(
    'SELECT currency, sum(cost) AS amount FROM eval_run_usage WHERE run_id=? AND cost IS NOT NULL GROUP BY currency ORDER BY currency', runId,
  )).map(row => ({ currency: String(row.currency), amount: Number(row.amount) }));
  const number = (value: unknown): number | null => value === null || value === undefined ? null : Number(value);
  return {
    calls: Number(totals.calls ?? 0),
    received: number(totals.received),
    failed: number(totals.failed_calls),
    timeout: number(totals.timeout_calls),
    cancelled: number(totals.cancelled_calls),
    input_tokens: number(totals.input_tokens),
    output_tokens: number(totals.output_tokens),
    cached_input_tokens: number(totals.cached_input_tokens),
    calls_without_usage: number(totals.calls_without_usage),
    duration_ms: number(totals.duration_ms),
    costs,
  };
}

/** Run report: the terminal run summary, every per-task result (no raw observed) and usage totals. */
export async function getEvalRunReport(store: Store, id: string): Promise<Json> {
  const run = await requireRun(store, id);
  const results: EvalRunResultSummary[] = (await statements(store)
    .all('SELECT * FROM eval_run_results WHERE run_id=? ORDER BY started_at, id', id))
    .map(toEvalRunResultSummary);
  const usage: EvalRunUsageSummary[] = (await statements(store)
    .all('SELECT * FROM eval_run_usage WHERE run_id=? ORDER BY requested_at, id', id))
    .map(toEvalRunUsageSummary);
  return { run: toEvalRunSummary(run), results, usage: await evalRunUsageTotals(store, id), usage_rows: usage };
}
