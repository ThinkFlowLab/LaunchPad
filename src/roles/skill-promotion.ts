import { lockProjectConfiguration } from '../projects/repo/configuration.js';
import { oldSql } from '../db/old-sql.js';
import type { Row, Store } from '../storage/database.js';
import { fail, HttpError, type Json } from '../core/security.js';
import { superAdmin, repository, type Actor } from '../app/auth.js';
import { evalSkillCandidatesUiEnabled, evalSkillPromotionEnabled } from '../app/settings.js';
import { evalRunAggregates } from '../eval/run-completion.js';
import {
  getSkillCandidate,
  recordSkillCandidateEvent,
  recordSkillCandidateTransition,
  SKILL_CANDIDATE_REASON_MAX,
  skillCandidateRelativePath,
  validateSkillCandidateProposal,
  type SkillCandidateDetail,
} from './skill-candidates.js';
import { storedProposalFiles } from './skill-candidate-evals.js';
import {
  getSkill,
  promoteSkillCandidateVersion,
  SKILL_ID_PATTERN,
  validateSkillFiles,
  type SkillVersionFile,
} from './skill-library.js';

/**
 * Skill promotion gate and rollback (docs/design/evaluation-and-rsi.md, RSI evolution step 4):
 * resolves an `evaluating` candidate by consuming the paired-evaluation evidence, promotes the
 * proposal as the skill's next immutable version, and can roll a promotion back by moving the
 * `latest_version` pointer without deleting anything.
 *
 * Red lines pinned by tests (test/ut/src/roles/skill-promotion.test.mjs,
 * test/st/src/roles/skill-promotion-api.test.mjs):
 *  - the whole surface sits behind `eval.skill_promotion` (default off, key absent reads as off)
 *    and additionally requires the candidate switch: while either is off every endpoint fails
 *    closed with 409 and nothing anywhere changes — no moved candidate, no bumped version, no
 *    audit row;
 *  - the gate rules are hardcoded constants with no configuration path: the consumed pairing must
 *    be `completed` with both arms fully scored on the validation split (the gate's split by
 *    doctrine), the candidate's `valid` must be strictly greater than the baseline's, and the
 *    candidate arm's evidence cost may not exceed the baseline arm's by more than
 *    `SKILL_PROMOTION_MAX_COST_RATIO`. No setting, environment variable or request field can relax
 *    any of them, and the verdict is recomputed from the stored per-task result rows — never from
 *    the pairing's summary columns;
 *  - promotion materializes through the library's ordinary version write: the stored proposal is
 *    re-validated end to end with the same pure validators that governed its creation (scope gate,
 *    file contract, content hash), the bump is pinned to the candidate's snapshotted baseline with
 *    an optimistic expected-version guard, and only console-authored skills are bumped — builtin
 *    and repository skills stay owned by their source, whose next sync would silently supersede a
 *    promoted version;
 *  - rollback keeps every trace: skill versions are immutable and stay, the candidate keeps its
 *    `promoted` status and gains a `rolled_back` trail event, the audit log records the pointer
 *    move. Rollback is a strict undo of the last step — it refuses unless `latest_version` is
 *    exactly the promoted version with the promoted content, so it never rewinds over later work.
 */

/** Hardcoded ceiling for the candidate arm's evidence cost relative to the baseline arm's. */
export const SKILL_PROMOTION_MAX_COST_RATIO = 2;

/** One arm's promotion evidence, recomputed from the stored per-task rows of the validation split. */
export interface SkillPromotionArmEvidence {
  scored: number;
  failed: number;
  /** Validation rows with no usable contract (`skipped`, unscored): the gate refuses them. */
  skipped: number;
  /** Mean weight-normalized score over the arm's scored validation tasks; null when nothing scored. */
  valid: number | null;
  /** Summed known cost of the arm's validation-split calls; null when any call's cost is unknown. */
  cost: number | null;
}

export interface SkillPromotionGateInput {
  pairing_status: string;
  baseline: SkillPromotionArmEvidence;
  candidate: SkillPromotionArmEvidence;
}

export type SkillPromotionGateReason = 'gate_not_grounded' | 'gate_no_improvement' | 'gate_cost_unknown' | 'gate_cost_ratio';

export type SkillPromotionGateVerdict =
  | {
    verdict: 'promote';
    baseline_valid: number;
    candidate_valid: number;
    valid_delta: number;
    baseline_cost: number;
    candidate_cost: number;
    /** null when the baseline arm cost nothing and the candidate arm cost nothing either. */
    cost_ratio: number | null;
  }
  | {
    verdict: 'reject';
    reason: SkillPromotionGateReason;
    baseline_valid: number | null;
    candidate_valid: number | null;
    baseline_cost: number | null;
    candidate_cost: number | null;
  };

/**
 * The promotion gate as a pure function over the recomputed evidence. Hardcoded and deliberately
 * impossible to widen: the input carries nothing but numbers, so no request field, setting or
 * environment value can reach the verdict. The rules, in order:
 *
 *  1. `gate_not_grounded` — the pairing is not `completed`, or either arm failed a validation task,
 *     left one unscored (`skipped`: no usable contract) or scored nothing: the evidence is
 *     incomplete, so no promotion can be grounded in it (the validation split is the gate's split
 *     by doctrine);
 *  2. `gate_no_improvement` — the candidate's `valid` is not strictly greater than the baseline's;
 *     equality is a rejection, a tie never promotes;
 *  3. `gate_cost_unknown` — either arm has validation calls whose cost could not be metered;
 *     unverifiable cost fails the gate closed instead of promoting blind;
 *  4. `gate_cost_ratio` — the candidate arm's cost exceeds the baseline arm's by more than
 *     `SKILL_PROMOTION_MAX_COST_RATIO`.
 */
export function skillPromotionGate(input: SkillPromotionGateInput): SkillPromotionGateVerdict {
  const costs = { baseline_cost: input.baseline.cost, candidate_cost: input.candidate.cost };
  const valids = { baseline_valid: input.baseline.valid, candidate_valid: input.candidate.valid };
  const grounded = input.pairing_status === 'completed'
    && input.baseline.valid !== null && input.candidate.valid !== null
    && input.baseline.failed === 0 && input.candidate.failed === 0
    && input.baseline.skipped === 0 && input.candidate.skipped === 0;
  if (!grounded) return { verdict: 'reject', reason: 'gate_not_grounded', ...valids, ...costs };
  if (input.candidate.valid! <= input.baseline.valid!) {
    return { verdict: 'reject', reason: 'gate_no_improvement', ...valids, ...costs };
  }
  if (input.baseline.cost === null || input.candidate.cost === null) {
    return { verdict: 'reject', reason: 'gate_cost_unknown', ...valids, ...costs };
  }
  if (input.candidate.cost > input.baseline.cost * SKILL_PROMOTION_MAX_COST_RATIO) {
    return { verdict: 'reject', reason: 'gate_cost_ratio', ...valids, ...costs };
  }
  return {
    verdict: 'promote',
    baseline_valid: input.baseline.valid!,
    candidate_valid: input.candidate.valid!,
    valid_delta: input.candidate.valid! - input.baseline.valid!,
    baseline_cost: input.baseline.cost,
    candidate_cost: input.candidate.cost,
    cost_ratio: input.baseline.cost > 0 ? input.candidate.cost / input.baseline.cost : null,
  };
}

/** Recomputes one arm's validation-split evidence from the stored per-task rows and usage ledger. */
async function promotionArmEvidence(store: Store, evalId: string, arm: 'baseline' | 'candidate'): Promise<SkillPromotionArmEvidence> {
  const counters = (await oldSql(store.pg).get(
    `SELECT sum(CASE WHEN status='scored' THEN 1 ELSE 0 END) AS scored,
      sum(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
      sum(CASE WHEN status='skipped' THEN 1 ELSE 0 END) AS skipped,
      coalesce(sum(CASE WHEN status='scored' THEN score ELSE 0 END),0) AS score_sum
     FROM skill_candidate_eval_results WHERE eval_id=? AND arm=? AND split='validation'`,
    evalId, arm,
  ))!;
  const scored = Number(counters.scored ?? 0);
  const failed = Number(counters.failed ?? 0);
  const skipped = Number(counters.skipped ?? 0);
  const scoreSum = Number(counters.score_sum ?? 0);
  const { valid } = evalRunAggregates({ total: scored + failed + skipped, scored, skipped, failed, scoreSum });
  const usage = (await oldSql(store.pg).get(
    `SELECT count(*) AS calls, sum(CASE WHEN cost IS NULL THEN 1 ELSE 0 END) AS unknown_cost, sum(cost) AS cost
     FROM skill_candidate_eval_usage
     WHERE eval_id=? AND arm=?
       AND task_id IN (SELECT task_id FROM skill_candidate_eval_results WHERE eval_id=? AND arm=? AND split='validation')`,
    evalId, arm, evalId, arm,
  ))!;
  const calls = Number(usage.calls ?? 0);
  const unknown = Number(usage.unknown_cost ?? 0);
  return { scored, failed, skipped, valid, cost: calls > 0 && unknown === 0 ? Number(usage.cost) : null };
}

async function readPromotionEvidence(store: Store, evalId: string): Promise<SkillPromotionGateInput> {
  const row = (await oldSql(store.pg).get('SELECT status FROM skill_candidate_evals WHERE id=?', evalId))!;
  return {
    pairing_status: String(row.status),
    baseline: await promotionArmEvidence(store, evalId, 'baseline'),
    candidate: await promotionArmEvidence(store, evalId, 'candidate'),
  };
}

const EVAL_ID_PATTERN = /^[A-Za-z0-9_-]{1,120}$/;

async function requireCandidateEval(store: Store, candidateId: string, evalId: string): Promise<Row> {
  const row = await oldSql(store.pg).get('SELECT * FROM skill_candidate_evals WHERE id=? AND candidate_id=?', evalId, candidateId);
  if (!row) fail(404, 'eval_pairing_not_found', 'eval_id');
  return row!;
}
/**
 * Re-runs the stored proposal through the exact validators that governed its creation: the pure
 * scope gate first, then the full skill-library contract, then the content-hash identity check.
 * Stored proposals are never trusted as declarations of what was checked.
 */
function revalidateStoredProposal(store: Store, repositoryId: string, candidate: SkillCandidateDetail, actor: string) {
  let revalidated: ReturnType<typeof validateSkillCandidateProposal>;
  try {
    revalidated = validateSkillCandidateProposal(candidate.slug, storedProposalFiles(candidate.files as SkillVersionFile[]));
  } catch (error) {
    if (error instanceof HttpError && error.code === 'skill_candidate_invalid_scope') {
      store.audit(actor, 'skill_candidate_eval.scope_rejected', candidate.id, repositoryId);
    }
    throw error;
  }
  if (revalidated.content_hash !== candidate.content_hash) {
    store.audit(actor, 'skill_candidate_eval.content_drift', candidate.id, repositoryId);
    fail(409, 'skill_candidate_content_drift', 'candidate_id');
  }
  return revalidated;
}

/**
 * Re-anchors the revalidated proposal files to the library's skill-relative shape and re-runs the
 * library contract on them: version rows store skill-relative paths and hashes computed the same
 * way as every other version write, so dedup and later comparisons stay consistent.
 */
function libraryValidatedFiles(slug: string, revalidated: ReturnType<typeof validateSkillCandidateProposal>) {
  return validateSkillFiles(revalidated.files.map(file => ({
    path: skillCandidateRelativePath(slug, file.path),
    content: file.content,
    encoding: file.encoding,
    ...(file.executable ? { executable: true as const } : {}),
  })), { field: 'files' });
}

const nowIso = () => new Date().toISOString();

/**
 * The promoted version's identity comes from the candidate's own trail, not from arithmetic on
 * `base_version`: after a rollback the library allocates the next version above the retained
 * history, so a later candidate's promoted version is not necessarily `base_version + 1`. A trail
 * without a well-formed promoted version fails the rollback closed.
 */
async function promotedVersionFromTrail(store: Store, candidateId: string): Promise<number> {
  const row = await oldSql(store.pg).get(
    "SELECT detail FROM skill_candidate_events WHERE candidate_id=? AND event='promoted' AND to_status='promoted' ORDER BY created_at DESC, seq DESC LIMIT 1",
    candidateId,
  );
  if (!row) fail(409, 'skill_rollback_conflict', 'latest_version');
  let detail: Json = {};
  try { const parsed = JSON.parse(String(row!.detail)); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed; } catch { detail = {}; }
  const version = Number((detail as Record<string, unknown>).version);
  if (!Number.isSafeInteger(version) || version < 1) fail(409, 'skill_rollback_conflict', 'latest_version');
  return version;
}

/** Refuses any still-evaluating sibling: the baseline freeze lifts only when no pairing is in flight. */
async function refuseFrozenBaseline(store: Store, skillId: string, exemptCandidateId?: string): Promise<void> {
  const frozenBy = await oldSql(store.pg).get(
    `SELECT id FROM skill_candidates WHERE skill_id=? AND status='evaluating'${exemptCandidateId ? ' AND id<>?' : ''} ORDER BY created_at, id LIMIT 1`,
    ...(exemptCandidateId ? [skillId, exemptCandidateId] as const : [skillId] as const),
  );
  if (frozenBy) fail(409, 'skill_baseline_frozen', 'id', { candidate_id: String(frozenBy.id) });
}

/**
 * Promotes an `evaluating` candidate: the named pairing's evidence must pass the hardcoded gate,
 * the stored proposal must re-validate to its own hash, and the proposal becomes the skill's next
 * immutable version inside one transaction — status move, version bump and trail event commit or
 * roll back together. The gate verdict rides the transition event, so the promotion's evidence is
 * traceable forever.
 */
export async function promoteSkillCandidate(
  store: Store,
  repositoryId: string,
  skillId: string,
  candidateId: string,
  input: { eval_id?: unknown },
  actor: string,
): Promise<Json> {
  if (typeof skillId !== 'string' || !SKILL_ID_PATTERN.test(skillId)) fail(400, 'invalid_skill_id', 'skill_id');
  const candidate = await getSkillCandidate(store, repositoryId, skillId, candidateId);
  if (candidate.status !== 'evaluating') fail(409, 'skill_candidate_not_evaluating', 'status');
  const evalId = typeof input.eval_id === 'string' && EVAL_ID_PATTERN.test(input.eval_id) ? input.eval_id : fail(400, 'invalid_skill_candidate_eval_id', 'eval_id');
  await requireCandidateEval(store, candidateId, evalId);

  const verdict = skillPromotionGate(await readPromotionEvidence(store, evalId));
  if (verdict.verdict === 'reject') {
    fail(409, 'skill_promotion_gate_failed', 'eval_id', { eval_id: evalId, ...verdict });
  }

  const revalidated = revalidateStoredProposal(store, repositoryId, candidate, actor);
  const { skill } = await getSkill(store, repositoryId, skillId, { include_content: false });
  if (skill.origin !== 'console') {
    fail(409, 'skill_promotion_origin_readonly', 'origin', { origin: skill.origin });
  }
  if (Number(skill.latest_version) !== candidate.base_version) {
    fail(409, 'skill_candidate_base_stale', 'base_version', { base_version: candidate.base_version, latest_version: skill.latest_version });
  }
  const versionValidated = libraryValidatedFiles(candidate.slug, revalidated);

  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    await sql`SELECT id FROM skills WHERE id=${skillId} FOR UPDATE`;
    const current = await oldSql(store.pg).get('SELECT status FROM skill_candidates WHERE id=? FOR UPDATE', candidateId);
    if (!current || String(current.status) !== 'evaluating') fail(409, 'skill_candidate_not_evaluating', 'status');
    await refuseFrozenBaseline(store, skillId, candidateId);
    const bump = await promoteSkillCandidateVersion(store, repositoryId, skillId, {
      validated: versionValidated,
      expectedVersion: candidate.base_version,
      sourceMeta: { origin: 'promotion', candidate_id: candidateId, eval_id: evalId },
      freezeExemptCandidateId: candidateId,
      actor,
    });
    const moved = await oldSql(store.pg).run(
      "UPDATE skill_candidates SET status='promoted', updated_at=?, updated_by=? WHERE id=? AND status='evaluating'",
      nowIso(), actor, candidateId,
    );
    if (!moved.changes) fail(409, 'skill_candidate_not_evaluating', 'status');
    await recordSkillCandidateTransition(store, candidateId, 'promoted', 'evaluating', 'promoted', {
      eval_id: evalId,
      version: bump.version.version,
      previous_version: candidate.base_version,
      created: bump.created,
      gate: verdict,
    }, actor);
    store.audit(actor, 'skill_candidate.promoted', candidateId, repositoryId);
    return {
      candidate: await getSkillCandidate(store, repositoryId, skillId, candidateId),
      promotion: {
        eval_id: evalId,
        version: bump.version.version,
        previous_version: candidate.base_version,
        created: bump.created,
        gate: verdict,
      },
    } as unknown as Json;
  });
}

/**
 * Rejects an `evaluating` candidate with a reason: the gate's other resolution. The paired
 * evidence is not consulted — rejection is the super-admin's explicit verdict, recorded on the
 * trail with the reason and in the audit log.
 */
export async function rejectEvaluatingSkillCandidate(
  store: Store,
  repositoryId: string,
  skillId: string,
  candidateId: string,
  input: { reason?: unknown },
  actor: string,
): Promise<SkillCandidateDetail> {
  if (typeof skillId !== 'string' || !SKILL_ID_PATTERN.test(skillId)) fail(400, 'invalid_skill_id', 'skill_id');
  await getSkillCandidate(store, repositoryId, skillId, candidateId, { includeContent: false });
  const reason = input?.reason;
  if (typeof reason !== 'string' || !reason.trim() || reason.length > SKILL_CANDIDATE_REASON_MAX || reason.includes('\0')) {
    fail(400, 'invalid_skill_candidate_reason', 'reason');
  }
  const rejectionReason = (reason as string).trim();
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    await sql`SELECT id FROM skills WHERE id=${skillId} FOR UPDATE`;
    const moved = await oldSql(store.pg).run(
      "UPDATE skill_candidates SET status='rejected', rejection_reason=?, updated_at=?, updated_by=? WHERE id=? AND status='evaluating'",
      rejectionReason, nowIso(), actor, candidateId,
    );
    if (!moved.changes) fail(409, 'skill_candidate_not_evaluating', 'status');
    await recordSkillCandidateTransition(store, candidateId, 'rejected', 'evaluating', 'rejected', { reason: rejectionReason }, actor);
    store.audit(actor, 'skill_candidate.rejected', candidateId, repositoryId);
    return await getSkillCandidate(store, repositoryId, skillId, candidateId);
  });
}

/**
 * Rolls a promotion back: moves `latest_version` back to the candidate's snapshotted baseline.
 * Nothing is deleted — versions stay immutable, the candidate stays `promoted` and gains a
 * `rolled_back` trail event, the audit log records the move. Strictly an undo of the last step:
 * the current `latest_version` must still be exactly the promoted version carrying the promoted
 * content, so a library that moved after the promotion can only be rewound deliberately, never
 * silently over later work.
 */
export async function rollbackPromotedSkillCandidate(
  store: Store,
  repositoryId: string,
  skillId: string,
  candidateId: string,
  actor: string,
): Promise<Json> {
  if (typeof skillId !== 'string' || !SKILL_ID_PATTERN.test(skillId)) fail(400, 'invalid_skill_id', 'skill_id');
  const candidate = await getSkillCandidate(store, repositoryId, skillId, candidateId);
  if (candidate.status !== 'promoted') fail(409, 'skill_candidate_not_promoted', 'status');
  const revalidated = revalidateStoredProposal(store, repositoryId, candidate, actor);
  const { skill } = await getSkill(store, repositoryId, skillId, { include_content: false });
  if (skill.origin !== 'console') {
    fail(409, 'skill_promotion_origin_readonly', 'origin', { origin: skill.origin });
  }
  const latest = Number(skill.latest_version);
  const promotedVersion = await promotedVersionFromTrail(store, candidateId);
  const latestHash = (await oldSql(store.pg).get('SELECT content_hash FROM skill_versions WHERE skill_id=? AND version=?', skillId, latest))?.content_hash;
  if (latest !== promotedVersion || typeof latestHash !== 'string' || latestHash !== libraryValidatedFiles(candidate.slug, revalidated).content_hash) {
    fail(409, 'skill_rollback_conflict', 'latest_version', { latest_version: latest, base_version: candidate.base_version });
  }
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    await sql`SELECT id FROM skills WHERE id=${skillId} FOR UPDATE`;
    await refuseFrozenBaseline(store, skillId);
    const moved = await oldSql(store.pg).run(
      'UPDATE skills SET latest_version=?, updated_at=?, updated_by=? WHERE id=? AND latest_version=?',
      candidate.base_version, nowIso(), actor, skillId, latest,
    );
    if (!moved.changes) fail(409, 'skill_rollback_conflict', 'latest_version');
    await recordSkillCandidateEvent(store, candidateId, 'rolled_back', 'promoted', {
      from_version: latest,
      to_version: candidate.base_version,
    }, actor);
    store.audit(actor, 'skill_candidate.rolled_back', candidateId, repositoryId);
    return {
      candidate: await getSkillCandidate(store, repositoryId, skillId, candidateId),
      rollback: { version: candidate.base_version, previous_version: latest },
    } as unknown as Json;
  });
}

const promotionRoute = /^\/api\/repositories\/([^/]+)\/skills\/([^/]+)\/candidates\/([^/]+)\/(promote|reject|rollback)$/;

/**
 * Super-admin REST surface for the promotion gate, mounted in the skill-candidate namespace:
 *
 *  - `POST /api/repositories/:id/skills/:skillId/candidates/:candidate/promote`  gate -> promoted + version bump
 *  - `POST /api/repositories/:id/skills/:skillId/candidates/:candidate/reject`   evaluating -> rejected
 *  - `POST /api/repositories/:id/skills/:skillId/candidates/:candidate/rollback` undo a promotion by pointer
 *
 * Every route is gated twice: `super_admin` first (non-admins get 403 and learn nothing about the
 * feature), then the `eval.skill_promotion` switch, then the candidate switch — while either is
 * off every endpoint fails closed with 409, so an upgraded deployment behaves exactly as before.
 */
export async function skillPromotionApi(store: Store, user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
  const match = promotionRoute.exec(url.pathname);
  if (!match) return undefined;
  superAdmin(user);
  if (!evalSkillPromotionEnabled(store)) fail(409, 'skill_promotion_disabled');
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
  const action = match[4]!;
  if (method !== 'POST') return fail(405, 'method_not_allowed');
  if (action === 'promote') {
    if (Object.keys(input).some(key => key !== 'eval_id')) fail(400, 'unknown_field');
    return await promoteSkillCandidate(store, repo, skillId, candidateId, { eval_id: input.eval_id }, user.id);
  }
  if (action === 'reject') {
    if (Object.keys(input).some(key => key !== 'reason')) fail(400, 'unknown_field');
    return await rejectEvaluatingSkillCandidate(store, repo, skillId, candidateId, { reason: input.reason }, user.id) as unknown as Json;
  }
  return await rollbackPromotedSkillCandidate(store, repo, skillId, candidateId, user.id);
}
