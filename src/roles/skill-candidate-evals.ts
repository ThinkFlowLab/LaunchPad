import { oldSql } from '../db/old-sql.js';
import type { Row, Store } from '../storage/database.js';
import { fail, HttpError, randomId, type Json } from '../core/security.js';
import { superAdmin, repository, type Actor } from '../app/auth.js';
import { evalSkillCandidatesUiEnabled, evalSkillVariantsPairingEnabled } from '../app/settings.js';
import { openModel, type RuntimeModel } from '../agent/model.js';
import { TaskError } from '../agent/common.js';
import { getEvalTask } from '../eval/service.js';
import { evalHasContract, scoreEvalTask, type EvalScoreLayer } from '../eval/scoring.js';
import { resolveRunModel } from '../eval/run-service.js';
import { evalRunRoster, evalRunRosterCount } from '../eval/run-storage.js';
import { parseEvalSplit, type EvalSplit } from '../eval/storage.js';
import {
  evalCost,
  evalModelCompletion,
  evalRunAggregates,
  evalRunPrompt,
  observedFromCompletion,
  type EvalCompletionOutcome,
} from '../eval/run-completion.js';
import {
  beginSkillCandidateEvaluation,
  getSkillCandidate,
  recordSkillCandidateEvent,
  skillCandidateRelativePath,
  validateSkillCandidateProposal,
  type SkillCandidateDetail,
} from './skill-candidates.js';
import { getSkill, getSkillVersion, type SkillFileEncoding, type SkillVersionFile } from './skill-library.js';

/**
 * Paired skill-variant evaluation (docs/design/evaluation-and-rsi.md, RSI evolution step 3): a
 * candidate draft is replayed against an eval set arm-by-arm against its baseline, in one
 * synchronous super-admin call, and every artifact lands on the candidate entity.
 *
 * Red lines pinned by tests (test/ut/src/roles/skill-candidate-evals.test.mjs,
 * test/st/src/roles/skill-candidate-evals-api.test.mjs):
 *  - the whole surface sits behind `eval.skill_variants_pairing` (default off) and additionally
 *    requires the candidate switch: while either is off every endpoint fails closed with 409 and
 *    behavior is byte-identical to the pre-switch deployment;
 *  - the only state transition pairing activates is `draft -> evaluating`; `promoted` and every
 *    transition out of `evaluating` stay reserved for the promotion gate;
 *  - while a candidate is `evaluating` the baseline skill's `latest_version` is frozen
 *    (`skill_baseline_frozen` in src/roles/skill-library.ts), so a pairing run keeps comparing the
 *    variant against the exact version it snapshotted;
 *  - the stored proposal is re-validated end to end at eval start with the same pure validators
 *    that governed its creation (scope first, then the full skill contract) and the recomputed
 *    content hash must match: stored proposals are never trusted as declarations;
 *  - pairing means the same eval input runs twice — once with the baseline version injected, once
 *    with the candidate variant — with results recorded per arm and never merged; the baseline arm
 *    always replays the real baseline files, never the variant;
 *  - every artifact lives in the `skill_candidate_eval*` tables owned by the candidate: the
 *    `eval_runs` / `eval_run_results` / `eval_run_usage` history of the task bank is never written,
 *    and the production `model_requests` ledger never sees a single row from any of this.
 */

/** The paired-evaluation primitives: deterministic prompt injection, plus the stored-proposal re-validation shape. */

export const SKILL_CANDIDATE_EVAL_ARMS = ['baseline', 'candidate'] as const;
export type SkillCandidateEvalArm = typeof SKILL_CANDIDATE_EVAL_ARMS[number];

export const SKILL_CANDIDATE_EVAL_STATUSES = ['pending', 'running', 'completed', 'failed', 'cancelled'] as const;
export type SkillCandidateEvalStatus = typeof SKILL_CANDIDATE_EVAL_STATUSES[number];

export interface SkillCandidateEvalSummary {
  id: string;
  candidate_id: string;
  repository_id: string;
  skill_id: string;
  set_id: string;
  model_id: string;
  model_name: string;
  /** `null` when the pairing replays every active split of the set. */
  split: EvalSplit | null;
  status: SkillCandidateEvalStatus;
  /** The baseline `latest_version` snapshotted when the pairing was created. */
  baseline_version: number;
  tasks_total: number;
  tasks_skipped: number;
  baseline_scored: number;
  baseline_failed: number;
  baseline_passed: number;
  baseline_score_sum: number | null;
  candidate_scored: number;
  candidate_failed: number;
  candidate_passed: number;
  candidate_score_sum: number | null;
  coverage: number | null;
  baseline_complete: number | null;
  candidate_complete: number | null;
  baseline_valid: number | null;
  candidate_valid: number | null;
  error: string | null;
  created_at: string;
  created_by: string | null;
  started_at: string | null;
  finished_at: string | null;
}

/** Per-arm result summary: never carries `expected`, never carries the raw `observed` payload. */
export interface SkillCandidateEvalResultSummary {
  id: string;
  eval_id: string;
  task_id: string;
  split: EvalSplit;
  arm: SkillCandidateEvalArm;
  status: 'scored' | 'skipped' | 'failed';
  passed: boolean | null;
  score: number | null;
  layers: EvalScoreLayer[] | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
}

/** Result detail: the one read that returns the `observed` payload handed to the scorer. */
export interface SkillCandidateEvalResultDetail extends SkillCandidateEvalResultSummary {
  observed: Json;
}

/** One metered model call of a pairing, kept in the candidate-owned usage ledger. */
export interface SkillCandidateEvalUsageSummary {
  id: string;
  eval_id: string;
  task_id: string | null;
  arm: SkillCandidateEvalArm;
  model_id: string;
  model_name: string;
  request_id: string;
  requested_at: string;
  duration_ms: number | null;
  http_status: number | null;
  state: 'received' | 'failed' | 'timeout' | 'cancelled';
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  currency: string | null;
  cost: number | null;
  error: string | null;
}

const nowIso = () => new Date().toISOString();

/**
 * Stored candidate rows carry bookkeeping keys (`sha256`/`bytes`) the raw proposal shape does not
 * have; the write gate only accepts `path`/`content`/`encoding`/`executable`. Re-validation at
 * eval start hands the files over in exactly the shape the write gate accepted, so the same pure
 * validators can run again on what is actually stored.
 */
export function storedProposalFiles(files: SkillVersionFile[]): Array<{ path: string; content: string; encoding: SkillFileEncoding; executable?: true }> {
  return files.map(file => ({
    path: file.path,
    content: file.content,
    encoding: file.encoding,
    ...(file.executable ? { executable: true as const } : {}),
  }));
}

/** Abort handles of the pairings a start call is currently executing in this process. */
const activeControllers = new Map<string, AbortController>();

// A synchronous request does not survive restart. Persist each interruption and its audit event atomically.
export async function skillCandidateEvalsStorage(store: Store): Promise<void> {
  await store.pg.transaction(async sql => {
    const interrupted = await sql`UPDATE skill_candidate_evals SET status='failed', error='eval_run_interrupted',
      finished_at=${nowIso()} WHERE status IN ('pending','running') AND finished_at IS NULL RETURNING id,candidate_id`;
    for (const row of interrupted) {
      await recordSkillCandidateEvent(store, String(row.candidate_id), 'eval_finished', 'evaluating',
        { eval_id: String(row.id), status: 'failed', error: 'eval_run_interrupted' }, 'system:init');
    }
  });
}

/**
 * The deterministic skill block injected into one pairing arm's prompt: the skill's own SKILL.md
 * content verbatim plus a sorted manifest of its remaining files. Both arms receive the same block
 * shape, so the prompts differ only in content — a blind pairing, with no version marker or arm
 * hint that could bias the model. Pure: same input, same bytes.
 */
export function skillInjectionBlock(slug: string, files: SkillVersionFile[]): string {
  const sorted = [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const skillMd = sorted.find(file => file.path === 'SKILL.md');
  const others = sorted.filter(file => file.path !== 'SKILL.md');
  const lines = [`<skill name="${slug}">`];
  if (skillMd) lines.push(String(skillMd.content).trimEnd());
  if (others.length) {
    lines.push('');
    lines.push('<skill-files>');
    for (const file of others) lines.push(`- ${file.path} (${Number(file.bytes)} bytes)`);
    lines.push('</skill-files>');
  }
  lines.push('</skill>');
  return lines.join('\n');
}

/** The full pairing prompt for one task and arm: the bank's prompt/context, then the skill block. */
export function evalPairingPrompt(prompt: string, context: Json, skillBlock: string): string {
  return evalRunPrompt(prompt, context) + '\n\n' + skillBlock;
}

function toEvalSummary(row: Row): SkillCandidateEvalSummary {
  const number = (value: unknown): number | null => value === null || value === undefined ? null : Number(value);
  const armCounters = (arm: 'baseline' | 'candidate') => ({
    scored: Number(row[`${arm}_scored`] ?? 0),
    failed: Number(row[`${arm}_failed`] ?? 0),
    passed: Number(row[`${arm}_passed`] ?? 0),
    score_sum: number(row[`${arm}_score_sum`]),
    complete: number(row[`${arm}_complete`]),
    valid: number(row[`${arm}_valid`]),
  });
  const baseline = armCounters('baseline');
  const candidate = armCounters('candidate');
  return {
    id: String(row.id),
    candidate_id: String(row.candidate_id),
    repository_id: String(row.repository_id),
    skill_id: String(row.skill_id),
    set_id: String(row.set_id),
    model_id: String(row.model_id),
    model_name: String(row.model_name),
    split: row.split === null || row.split === undefined ? null : String(row.split) as EvalSplit,
    status: String(row.status) as SkillCandidateEvalStatus,
    baseline_version: Number(row.baseline_version),
    tasks_total: Number(row.tasks_total ?? 0),
    tasks_skipped: Number(row.tasks_skipped ?? 0),
    baseline_scored: baseline.scored,
    baseline_failed: baseline.failed,
    baseline_passed: baseline.passed,
    baseline_score_sum: baseline.score_sum,
    baseline_complete: baseline.complete,
    baseline_valid: baseline.valid,
    candidate_scored: candidate.scored,
    candidate_failed: candidate.failed,
    candidate_passed: candidate.passed,
    candidate_score_sum: candidate.score_sum,
    candidate_complete: candidate.complete,
    candidate_valid: candidate.valid,
    coverage: number(row.coverage),
    error: row.error == null ? null : String(row.error),
    created_at: String(row.created_at),
    created_by: row.created_by == null ? null : String(row.created_by),
    started_at: row.started_at == null ? null : String(row.started_at),
    finished_at: row.finished_at == null ? null : String(row.finished_at),
  };
}

function toPairResultSummary(row: Row): SkillCandidateEvalResultSummary {
  let layers: EvalScoreLayer[] | null = null;
  if (typeof row.layers === 'string' && row.layers.trim()) {
    try { const parsed = JSON.parse(row.layers); layers = Array.isArray(parsed) ? parsed : null; } catch { layers = null; }
  }
  return {
    id: String(row.id),
    eval_id: String(row.eval_id),
    task_id: String(row.task_id),
    split: String(row.split) as EvalSplit,
    arm: String(row.arm) as SkillCandidateEvalArm,
    status: String(row.status) as 'scored' | 'skipped' | 'failed',
    passed: row.passed === null || row.passed === undefined ? null : Number(row.passed) === 1,
    score: row.score === null || row.score === undefined ? null : Number(row.score),
    layers,
    error: row.error == null ? null : String(row.error),
    started_at: String(row.started_at),
    finished_at: row.finished_at == null ? null : String(row.finished_at),
  };
}

function toPairResultDetail(row: Row): SkillCandidateEvalResultDetail {
  let observed: Json = {};
  if (typeof row.observed === 'string' && row.observed.trim()) {
    try { const parsed = JSON.parse(row.observed); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) observed = parsed; } catch { observed = {}; }
  }
  return { ...toPairResultSummary(row), observed };
}

function toPairUsageSummary(row: Row): SkillCandidateEvalUsageSummary {
  const number = (value: unknown): number | null => value === null || value === undefined ? null : Number(value);
  return {
    id: String(row.id),
    eval_id: String(row.eval_id),
    task_id: row.task_id == null ? null : String(row.task_id),
    arm: String(row.arm) as SkillCandidateEvalArm,
    model_id: String(row.model_id),
    model_name: String(row.model_name),
    request_id: String(row.request_id),
    requested_at: String(row.requested_at),
    duration_ms: number(row.duration_ms),
    http_status: number(row.http_status),
    state: String(row.state) as 'received' | 'failed' | 'timeout' | 'cancelled',
    input_tokens: number(row.input_tokens),
    output_tokens: number(row.output_tokens),
    cached_input_tokens: number(row.cached_input_tokens),
    currency: row.currency == null ? null : String(row.currency),
    cost: number(row.cost),
    error: row.error == null ? null : String(row.error),
  };
}

async function requireCandidate(store: Store, repositoryId: string, skillId: string, candidateId: string): Promise<SkillCandidateDetail> {
  // includeContent stays off for reads: only the start path needs the stored files.
  return await getSkillCandidate(store, repositoryId, skillId, candidateId, { includeContent: false });
}

async function requireEval(store: Store, candidateId: string, evalId: string): Promise<Row> {
  if (typeof evalId !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(evalId)) fail(404, 'eval_pairing_not_found', 'eval_id');
  const row = await oldSql(store.pg).get('SELECT * FROM skill_candidate_evals WHERE id=? AND candidate_id=?', evalId, candidateId);
  if (!row) fail(404, 'eval_pairing_not_found', 'eval_id');
  return row!;
}

async function requireEvalSet(store: Store, setId: unknown, repositoryId: string): Promise<Row> {
  if (typeof setId !== 'string' || !setId || setId.includes('\0')) fail(400, 'eval_invalid_set_id', 'set_id');
  const set = await oldSql(store.pg).get('SELECT * FROM eval_sets WHERE id=?', setId as string);
  if (!set) fail(404, 'eval_set_not_found', 'set_id');
  // A pairing borrows a bank of one repository: the candidate's repository must match the set's.
  if (String(set!.repository_id) !== repositoryId) fail(400, 'eval_set_repository_mismatch', 'set_id');
  return set!;
}

async function insertPairResult(
  store: Store,
  evalId: string,
  task: { id: string; split: EvalSplit },
  arm: SkillCandidateEvalArm,
  result: { status: 'scored' | 'skipped' | 'failed'; passed?: boolean; score?: number; layers?: EvalScoreLayer[]; observed?: Json; error?: string; started: string },
): Promise<void> {
  await oldSql(store.pg).run(
    `INSERT INTO skill_candidate_eval_results(id,eval_id,task_id,split,arm,status,passed,score,layers,observed,error,started_at,finished_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    randomId(), evalId, task.id, task.split, arm, result.status,
    result.passed === undefined ? null : result.passed ? 1 : 0,
    result.score ?? null,
    result.layers ? JSON.stringify(result.layers) : null,
    result.observed ? JSON.stringify(result.observed) : null,
    result.error ?? null,
    result.started, nowIso(),
  );
}

async function pairUsageRow(store: Store, evalId: string, arm: SkillCandidateEvalArm, taskId: string, model: RuntimeModel, outcome: EvalCompletionOutcome): Promise<void> {
  const tokens = outcome.ok ? outcome.usage : { input_tokens: null, output_tokens: null, cached_input_tokens: null };
  const pricing = model.pricing;
  const cost = evalCost(pricing, tokens);
  await oldSql(store.pg).run(
    `INSERT INTO skill_candidate_eval_usage(id,eval_id,task_id,arm,model_id,model_name,request_id,requested_at,duration_ms,http_status,state,
      input_tokens,output_tokens,cached_input_tokens,currency,input_per_million,output_per_million,cache_per_million,cost,error)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    randomId(), evalId, taskId, arm, model.id, model.model, randomId(), nowIso(),
    outcome.ok ? outcome.duration_ms : null,
    outcome.http_status,
    outcome.ok ? 'received' : outcome.state,
    tokens.input_tokens, tokens.output_tokens, tokens.cached_input_tokens,
    pricing?.currency ?? null, pricing?.input_per_million ?? null, pricing?.output_per_million ?? null, pricing?.cache_per_million ?? null,
    cost, outcome.ok ? null : outcome.error,
  );
}

/** Executes one roster task for both arms: baseline first, then the candidate variant. */
async function executePairTask(
  store: Store,
  evalId: string,
  task: { id: string; split: EvalSplit; prompt: string; context: Json; expected: Json },
  blocks: Record<SkillCandidateEvalArm, string>,
  model: RuntimeModel,
  signal: AbortSignal,
): Promise<void> {
  const started = nowIso();
  if (!evalHasContract(task.expected)) {
    // No legal contract: nothing to measure, so neither arm spends a model call on it.
    for (const arm of SKILL_CANDIDATE_EVAL_ARMS) await insertPairResult(store, evalId, task, arm, { status: 'skipped', started });
    return;
  }
  for (const arm of SKILL_CANDIDATE_EVAL_ARMS) {
    if (signal.aborted) return; // cancelled between arms: finished results stay, the rest never runs
    const outcome = await evalModelCompletion(model, evalPairingPrompt(task.prompt, task.context, blocks[arm]), signal);
    await pairUsageRow(store, evalId, arm, task.id, model, outcome);
    if (outcome.ok) {
      const observed = observedFromCompletion(outcome.text);
      // The contract was verified above, so the score is non-null here; a null would mean the two
      // parses disagree, which is a runner fault and fails the whole pairing rather than faking a result.
      const score = scoreEvalTask(task.expected, observed);
      if (!score) throw new Error('eval_contract_drift');
      await insertPairResult(store, evalId, task, arm, {
        status: 'scored', passed: score.passed, score: score.score, layers: score.layers, observed, started,
      });
      continue;
    }
    if (outcome.state === 'cancelled') return; // the pairing was cancelled mid-task: the usage stays, no result row
    await insertPairResult(store, evalId, task, arm, { status: 'failed', error: outcome.error, started });
  }
}

interface ArmCounters { scored: number; failed: number; passed: number; scoreSum: number }

async function armCounters(store: Store, evalId: string, arm: SkillCandidateEvalArm): Promise<ArmCounters> {
  const row = (await oldSql(store.pg).get(
    `SELECT count(*) AS total,
      sum(CASE WHEN status='scored' THEN 1 ELSE 0 END) AS scored,
      sum(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
      sum(CASE WHEN status='scored' AND passed=1 THEN 1 ELSE 0 END) AS passed,
      coalesce(sum(CASE WHEN status='scored' THEN score ELSE 0 END),0) AS score_sum
     FROM skill_candidate_eval_results WHERE eval_id=? AND arm=?`, evalId, arm))!;
  return {
    scored: Number(row.scored ?? 0),
    failed: Number(row.failed ?? 0),
    passed: Number(row.passed ?? 0),
    scoreSum: Number(row.score_sum ?? 0),
  };
}

/** Writes the outcome back onto the candidate entity: one `eval_finished` event with the summary. */
async function recordEvalOutcome(store: Store, evalId: string, actor: string): Promise<void> {
  const row = await oldSql(store.pg).get('SELECT * FROM skill_candidate_evals WHERE id=?', evalId);
  if (!row) return;
  const baseline = await armCounters(store, evalId, 'baseline');
  const candidate = await armCounters(store, evalId, 'candidate');
  await recordSkillCandidateEvent(store, String(row.candidate_id), 'eval_finished', 'evaluating', {
    eval_id: evalId,
    status: String(row.status),
    ...(row.error ? { error: String(row.error) } : {}),
    baseline_version: Number(row.baseline_version),
    baseline: { scored: baseline.scored, failed: baseline.failed, passed: baseline.passed },
    candidate: { scored: candidate.scored, failed: candidate.failed, passed: candidate.passed },
  }, actor);
}

async function markEvalFailed(store: Store, evalId: string, error: string): Promise<void> {
  const updated = await oldSql(store.pg).run(
    "UPDATE skill_candidate_evals SET status='failed', error=?, finished_at=? WHERE id=? AND status IN ('pending','running')",
    error.slice(0, 500), nowIso(), evalId,
  );
  if (updated.changes) await recordEvalOutcome(store, evalId, 'system:runner');
}

/** Writes the progress counters, and — for a pairing that finished its loop — the aggregates. */
async function finalizePairEval(store: Store, evalId: string): Promise<void> {
  await store.pg.transaction(async () => {
    const row = await oldSql(store.pg).get('SELECT status FROM skill_candidate_evals WHERE id=? FOR UPDATE', evalId);
    if (!row) return;
    const status = String(row.status);
    if (status !== 'running' && status !== 'cancelled') return;
    const skipped = Number((await oldSql(store.pg).get("SELECT count(DISTINCT task_id) AS n FROM skill_candidate_eval_results WHERE eval_id=? AND status='skipped'", evalId))?.n ?? 0);
    const baseline = await armCounters(store, evalId, 'baseline');
    const candidate = await armCounters(store, evalId, 'candidate');
    const shared = `
      tasks_skipped=?, baseline_scored=?, baseline_failed=?, baseline_passed=?, baseline_score_sum=?,
      candidate_scored=?, candidate_failed=?, candidate_passed=?, candidate_score_sum=?`;
    const args = [skipped, baseline.scored, baseline.failed, baseline.passed, baseline.scoreSum,
      candidate.scored, candidate.failed, candidate.passed, candidate.scoreSum];
    if (status === 'running') {
      const total = Number((await oldSql(store.pg).get('SELECT tasks_total FROM skill_candidate_evals WHERE id=?', evalId))?.tasks_total ?? 0);
      const contracted = total - skipped;
      const baselineAggregates = evalRunAggregates({ total, scored: baseline.scored, skipped, failed: baseline.failed, scoreSum: baseline.scoreSum });
      const candidateAggregates = evalRunAggregates({ total, scored: candidate.scored, skipped, failed: candidate.failed, scoreSum: candidate.scoreSum });
      await oldSql(store.pg).run(
        `UPDATE skill_candidate_evals SET status='completed', finished_at=?, coverage=?, baseline_complete=?, candidate_complete=?,
          baseline_valid=?, candidate_valid=?, ${shared} WHERE id=? AND status='running'`,
        nowIso(), total > 0 ? contracted / total : null,
        baselineAggregates.complete, candidateAggregates.complete, baselineAggregates.valid, candidateAggregates.valid,
        ...args, evalId,
      );
    } else {
      // A cancelled pairing measures nothing: progress counters stay, aggregates stay NULL.
      await oldSql(store.pg).run(
        `UPDATE skill_candidate_evals SET finished_at=coalesce(finished_at,?), ${shared} WHERE id=? AND status='cancelled'`,
        nowIso(), ...args, evalId,
      );
    }
    await recordEvalOutcome(store, evalId, 'system:runner');
  });
}

/**
 * Starts one paired evaluation of a draft candidate and executes it synchronously inside this call:
 * the set's active roster (optionally pinned to one split) is replayed twice per task — the
 * baseline version's prompt and the candidate variant's prompt — every result and metered call
 * persisted per arm as it happens. The caller's request answer is the terminal pairing summary.
 */
export async function startSkillCandidateEval(
  store: Store,
  repositoryId: string,
  skillId: string,
  candidateId: string,
  input: { set_id?: unknown; model_id?: unknown; split?: unknown },
  actor: string,
): Promise<SkillCandidateEvalSummary> {
  const candidate = await getSkillCandidate(store, repositoryId, skillId, candidateId);
  if (candidate.status !== 'draft') fail(409, 'skill_candidate_not_draft', 'status');

  // Re-validate the stored proposal end to end instead of trusting what was declared at generation
  // time: the same pure scope gate and the same skill-library contract run again here, and the
  // recomputed hash must still be the proposal's identity. Stored rows carry bookkeeping keys
  // (sha256/bytes) the raw proposal shape does not have, so the files are handed over in exactly
  // the shape the write gate accepted.
  let revalidated: ReturnType<typeof validateSkillCandidateProposal>;
  try {
    revalidated = validateSkillCandidateProposal(candidate.slug, storedProposalFiles(candidate.files as SkillVersionFile[]));
  } catch (error) {
    if (error instanceof HttpError && error.code === 'skill_candidate_invalid_scope') {
      store.audit(actor, 'skill_candidate_eval.scope_rejected', candidateId, repositoryId);
    }
    throw error;
  }
  if (revalidated.content_hash !== candidate.content_hash) {
    store.audit(actor, 'skill_candidate_eval.content_drift', candidateId, repositoryId);
    fail(409, 'skill_candidate_content_drift', 'candidate_id');
  }

  const set = await requireEvalSet(store, input.set_id, repositoryId);
  const split = input.split === undefined || input.split === null ? null : parseEvalSplit(input.split);
  if (await evalRunRosterCount(store, String(set.id), split) < 1) fail(400, 'eval_run_no_tasks', 'set_id');

  // The baseline is the skill's current latest_version, snapshotted onto the pairing. A stale
  // proposal (the skill moved after the draft was created) would compare the variant against a
  // version it was not derived from — refused instead of silently re-anchored.
  const { skill } = await getSkill(store, repositoryId, skillId, { include_content: false });
  const baselineVersion = Number(skill.latest_version);
  if (candidate.base_version !== baselineVersion) {
    fail(409, 'skill_candidate_base_stale', 'base_version', { base_version: candidate.base_version, latest_version: baselineVersion });
  }
  const baseline = (await getSkillVersion(store, repositoryId, skillId, baselineVersion)).version;

  const model = await resolveRunModel(store, repositoryId, input.model_id);
  const modelRow = await oldSql(store.pg).get('SELECT * FROM models WHERE id=?', model.model_id);
  if (!modelRow) fail(409, 'eval_model_unavailable', 'model_id');
  // The model opens before anything is written: a configuration broken after the draft was created
  // fails this request closed and leaves no half-created pairing and no moved candidate.
  let runtime: RuntimeModel;
  try {
    runtime = openModel(store, modelRow!);
  } catch (error) {
    const reason = error instanceof TaskError ? String(error.code) : 'model_configuration_invalid';
    return fail(409, 'eval_model_unavailable', 'model_id', { reason });
  }

  const roster = await evalRunRoster(store, String(set.id), split);
  const id = randomId();
  await store.pg.transaction(async () => {
    await beginSkillCandidateEvaluation(store, repositoryId, skillId, candidateId, {
      eval_id: id, set_id: String(set.id), model_id: model.model_id, model_name: model.model_name,
      split, baseline_version: baselineVersion, tasks_total: roster.length,
    }, actor);
    await oldSql(store.pg).run(
      `INSERT INTO skill_candidate_evals(id,candidate_id,repository_id,skill_id,set_id,model_id,model_name,split,status,baseline_version,tasks_total,created_at,created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, candidateId, repositoryId, skillId, String(set.id), model.model_id, model.model_name, split, 'pending',
      baselineVersion, roster.length, nowIso(), actor,
    );
    store.audit(actor, 'skill_candidate_eval.started', id, repositoryId);
  });
  const transitioned = await store.pg.transaction(async () => {
    const current = await oldSql(store.pg).get('SELECT status FROM skill_candidate_evals WHERE id=? FOR UPDATE', id);
    if (!current || String(current.status) !== 'pending') return false;
    await oldSql(store.pg).run("UPDATE skill_candidate_evals SET status='running', started_at=? WHERE id=? AND status='pending'", nowIso(), id);
    return true;
  });
  if (!transitioned) fail(409, 'eval_pairing_not_pending', 'eval_id');

  // Both arms inject the same block shape built from skill-relative files, so the prompts differ
  // only in content: the baseline arm replays the real baseline version, never the variant.
  const baselineBlock = skillInjectionBlock(candidate.slug, baseline.files);
  const candidateRelativeFiles: SkillVersionFile[] = revalidated.files.map(file => ({
    ...file, path: skillCandidateRelativePath(candidate.slug, file.path),
  }));
  const candidateBlock = skillInjectionBlock(candidate.slug, candidateRelativeFiles);

  const controller = new AbortController();
  activeControllers.set(id, controller);
  try {
    for (const item of roster) {
      if (controller.signal.aborted) break;
      if (String((await oldSql(store.pg).get('SELECT status FROM skill_candidate_evals WHERE id=?', id))?.status) !== 'running') break;
      const task = await getEvalTask(store, String(item.id));
      await executePairTask(store, id, task, { baseline: baselineBlock, candidate: candidateBlock }, runtime, controller.signal);
    }
  } catch (error) {
    // A runner fault fails the whole pairing; per-task failures are results, never exceptions.
    const detail = error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 300) : String(error);
    await store.pg.transaction(async () => await markEvalFailed(store, id, 'eval_run_error: ' + detail));
    return toEvalSummary(await requireEval(store, candidateId, id));
  } finally {
    activeControllers.delete(id);
  }
  await finalizePairEval(store, id);
  return toEvalSummary(await requireEval(store, candidateId, id));
}

export async function getSkillCandidateEval(
  store: Store,
  repositoryId: string,
  skillId: string,
  candidateId: string,
  evalId: string,
): Promise<SkillCandidateEvalSummary> {
  await requireCandidate(store, repositoryId, skillId, candidateId);
  return toEvalSummary(await requireEval(store, candidateId, evalId));
}

export async function listSkillCandidateEvals(
  store: Store,
  repositoryId: string,
  skillId: string,
  candidateId: string,
  options: { offset?: number; limit?: number } = {},
): Promise<{ candidate_id: string; evals: SkillCandidateEvalSummary[]; total: number; next_offset: number | null }> {
  await requireCandidate(store, repositoryId, skillId, candidateId);
  const total = Number((await oldSql(store.pg).get('SELECT count(*) AS n FROM skill_candidate_evals WHERE candidate_id=?', candidateId))?.n ?? 0);
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const rows = await oldSql(store.pg).all(
    'SELECT * FROM skill_candidate_evals WHERE candidate_id=? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
    candidateId, limit, offset,
  );
  const evals = rows.map(toEvalSummary);
  return { candidate_id: candidateId, evals, total, next_offset: offset + evals.length < total ? offset + evals.length : null };
}

export async function cancelSkillCandidateEval(
  store: Store,
  repositoryId: string,
  skillId: string,
  candidateId: string,
  evalId: string,
  actor: string,
): Promise<SkillCandidateEvalSummary> {
  await requireCandidate(store, repositoryId, skillId, candidateId);
  const row = await requireEval(store, candidateId, evalId);
  const status = String(row.status);
  if (status !== 'pending' && status !== 'running') fail(409, 'eval_pairing_not_cancellable', 'eval_id');
  await store.pg.transaction(async () => {
    const current = await oldSql(store.pg).get('SELECT status FROM skill_candidate_evals WHERE id=? FOR UPDATE', evalId);
    if (!current || !['pending', 'running'].includes(String(current.status))) fail(409, 'eval_pairing_not_cancellable', 'eval_id');
    await oldSql(store.pg).run("UPDATE skill_candidate_evals SET status='cancelled', error='eval_run_cancelled', finished_at=? WHERE id=?", nowIso(), evalId);
    store.audit(actor, 'skill_candidate_eval.cancelled', evalId, repositoryId);
  });
  // Aborts the in-flight completion of a start call executing this pairing in this process; the
  // loop notices the cancelled row at its next checkpoint and finalizes the progress counters.
  activeControllers.get(evalId)?.abort();
  return await getSkillCandidateEval(store, repositoryId, skillId, candidateId, evalId);
}

export async function getSkillCandidateEvalReport(
  store: Store,
  repositoryId: string,
  skillId: string,
  candidateId: string,
  evalId: string,
): Promise<Json> {
  await requireCandidate(store, repositoryId, skillId, candidateId);
  const row = await requireEval(store, candidateId, evalId);
  // Results are paired per task: two arms, separately recorded, never merged into one number.
  const pairs = new Map<string, { task_id: string; split: EvalSplit; baseline: SkillCandidateEvalResultSummary | null; candidate: SkillCandidateEvalResultSummary | null }>();
  for (const result of (await oldSql(store.pg).all('SELECT * FROM skill_candidate_eval_results WHERE eval_id=? ORDER BY started_at, id', evalId))) {
    const summary = toPairResultSummary(result);
    let pair = pairs.get(summary.task_id);
    if (!pair) {
      pair = { task_id: summary.task_id, split: summary.split, baseline: null, candidate: null };
      pairs.set(summary.task_id, pair);
    }
    pair[summary.arm] = summary;
  }
  const usageTotals = async (arm: SkillCandidateEvalArm): Promise<Json> => {
    const totals = (await oldSql(store.pg).get(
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
       FROM skill_candidate_eval_usage WHERE eval_id=? AND arm=?`, evalId, arm))!;
    const number = (value: unknown): number | null => value === null || value === undefined ? null : Number(value);
    const costs = (await oldSql(store.pg).all(
      'SELECT currency, sum(cost) AS amount FROM skill_candidate_eval_usage WHERE eval_id=? AND arm=? AND cost IS NOT NULL GROUP BY currency ORDER BY currency', evalId, arm,
    )).map(costRow => ({ currency: String(costRow.currency), amount: Number(costRow.amount) }));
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
  };
  return {
    eval: toEvalSummary(row),
    results: [...pairs.values()],
    usage: { baseline: await usageTotals('baseline'), candidate: await usageTotals('candidate') },
    usage_rows: (await oldSql(store.pg).all('SELECT * FROM skill_candidate_eval_usage WHERE eval_id=? ORDER BY requested_at, id', evalId)).map(toPairUsageSummary),
  };
}

export async function getSkillCandidateEvalResult(
  store: Store,
  repositoryId: string,
  skillId: string,
  candidateId: string,
  evalId: string,
  resultId: string,
): Promise<SkillCandidateEvalResultDetail> {
  await requireCandidate(store, repositoryId, skillId, candidateId);
  await requireEval(store, candidateId, evalId);
  if (typeof resultId !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(resultId)) fail(404, 'eval_pairing_result_not_found', 'result_id');
  const row = await oldSql(store.pg).get('SELECT * FROM skill_candidate_eval_results WHERE id=? AND eval_id=?', resultId, evalId);
  if (!row) fail(404, 'eval_pairing_result_not_found', 'result_id');
  return toPairResultDetail(row!);
}

const pairingRoute = /^\/api\/repositories\/([^/]+)\/skills\/([^/]+)\/candidates\/([^/]+)\/(evaluate|evaluations)(?:\/([A-Za-z0-9_-]{1,120})(?:\/([A-Za-z0-9_-]{1,120})(?:\/([A-Za-z0-9_-]{1,120}))?)?)?$/;

function pairingPage(url: URL) {
  const page = (raw: string | null, fallback: number, max: number): number => {
    if (raw === null || raw === '') return fallback;
    if (!/^\d+$/.test(raw)) fail(400, 'invalid_pagination');
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value > max) fail(400, 'invalid_pagination');
    return value;
  };
  return { offset: page(url.searchParams.get('offset'), 0, 1_000_000), limit: page(url.searchParams.get('limit'), 50, 100) };
}

/**
 * Super-admin REST surface for paired skill-variant evaluations, mounted in the skill-candidate
 * namespace ahead of the candidate API (its routes reach one segment deeper):
 *
 *  - `POST /api/repositories/:id/skills/:skillId/candidates/:candidate/evaluate`                 start (synchronous)
 *  - `GET  /api/repositories/:id/skills/:skillId/candidates/:candidate/evaluations`              list pairings
 *  - `GET  /api/repositories/:id/skills/:skillId/candidates/:candidate/evaluations/:eval`        pairing status
 *  - `GET  /api/repositories/:id/skills/:skillId/candidates/:candidate/evaluations/:eval/report` paired report
 *  - `POST /api/repositories/:id/skills/:skillId/candidates/:candidate/evaluations/:eval/cancel` cooperative cancel
 *  - `GET  /api/repositories/:id/skills/:skillId/candidates/:candidate/evaluations/:eval/results/:result` one observed read
 *
 * Every route is gated three times: `super_admin` first (non-admins get 403 and learn nothing about
 * the feature), then the `eval.skill_variants_pairing` switch, then the candidate switch — while
 * either is off every endpoint fails closed with 409, so an upgraded deployment behaves exactly as
 * it did before the switch existed.
 */
export async function skillCandidateEvalsApi(store: Store, user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
  const match = pairingRoute.exec(url.pathname);
  if (!match) return undefined;
  superAdmin(user);
  if (!evalSkillVariantsPairingEnabled(store)) fail(409, 'skill_candidate_pairing_disabled');
  if (!evalSkillCandidatesUiEnabled(store)) fail(409, 'skill_candidates_disabled');
  const repo = match[1]!;
  repository(store, user, repo);
  let skillId: string;
  try {
    skillId = decodeURIComponent(match[2]!);
  } catch {
    return fail(400, 'invalid_skill_id', 'skill_id');
  }
  const candidateId = match[3]!;
  const verb = match[4]!;

  if (verb === 'evaluate') {
    if (match[5]) return fail(404, 'not_found');
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    if (Object.keys(input).some(key => !['set_id', 'model_id', 'split'].includes(key))) fail(400, 'unknown_field');
    return await startSkillCandidateEval(store, repo, skillId, candidateId,
      { set_id: input.set_id, model_id: input.model_id, split: input.split }, user.id) as unknown as Json;
  }

  const evalId = match[5];
  if (!evalId) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return await listSkillCandidateEvals(store, repo, skillId, candidateId, pairingPage(url)) as unknown as Json;
  }
  const sub = match[6];
  if (!sub) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return await getSkillCandidateEval(store, repo, skillId, candidateId, evalId) as unknown as Json;
  }
  if (sub === 'report') {
    if (match[7]) return fail(404, 'not_found');
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return await getSkillCandidateEvalReport(store, repo, skillId, candidateId, evalId) as unknown as Json;
  }
  if (sub === 'cancel') {
    if (match[7]) return fail(404, 'not_found');
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return await cancelSkillCandidateEval(store, repo, skillId, candidateId, evalId, user.id) as unknown as Json;
  }
  if (sub === 'results') {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    if (!match[7]) return fail(404, 'eval_pairing_result_not_found', 'result_id');
    return await getSkillCandidateEvalResult(store, repo, skillId, candidateId, evalId, match[7]!) as unknown as Json;
  }
  return fail(404, 'not_found');
}
