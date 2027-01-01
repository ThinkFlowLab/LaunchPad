import type { Queryable } from '../../db/database.js';
import type { Store } from '../../storage/database.js';
import type { ApprovalGateActionRecord, ApprovalGateEvaluationRecord } from './types.js';
import { schedulePrProgressCardRefreshSql } from '../../review/progress-refresh.js';

/**
 * Writes one head's evaluation. A later evaluation of the same head replaces the stored result and counts itself, so
 * the row always describes the latest evaluation of that head.
 */
export async function writeApprovalGateEvaluation(sql: Queryable, repositoryId: string, record: ApprovalGateEvaluationRecord): Promise<void> {
  await sql`INSERT INTO approval_gate_evaluations(
      repository_id, head_sha, pr_number, policy_revision, policy_definitions_version, mode, trigger_source, outcome, conclusion,
      required_approvals, qualifying_approvals, missing_approvals, would_auto_enqueue, platform_floor_triggered,
      platform_floor_hits, matched_risk_types, signals, missing_signals, classifier_error_category, error_category,
      check_run_id, evaluated_at)
    VALUES(${repositoryId}, ${record.head_sha}, ${record.pr_number}, ${record.policy_revision}, ${record.policy_definitions_version},
      ${record.mode}, ${record.trigger_source}, ${record.outcome}, ${record.conclusion},
      ${record.required_approvals}, ${record.qualifying_approvals}, ${record.missing_approvals},
      ${record.would_auto_enqueue ? 1 : 0}, ${record.platform_floor_triggered ? 1 : 0},
      ${JSON.stringify(record.platform_floor_hits)}::text::jsonb, ${JSON.stringify(record.matched_risk_types)}::text::jsonb,
      ${JSON.stringify(record.signals)}::text::jsonb, ${JSON.stringify(record.missing_signals)}::text::jsonb,
      ${record.classifier_error_category}, ${record.error_category}, ${record.check_run_id}, ${record.evaluated_at})
    ON CONFLICT (repository_id, head_sha) DO UPDATE SET
      pr_number=EXCLUDED.pr_number, policy_revision=EXCLUDED.policy_revision,
      policy_definitions_version=EXCLUDED.policy_definitions_version, mode=EXCLUDED.mode, trigger_source=EXCLUDED.trigger_source,
      outcome=EXCLUDED.outcome, conclusion=EXCLUDED.conclusion, required_approvals=EXCLUDED.required_approvals,
      qualifying_approvals=EXCLUDED.qualifying_approvals, missing_approvals=EXCLUDED.missing_approvals,
      would_auto_enqueue=EXCLUDED.would_auto_enqueue, platform_floor_triggered=EXCLUDED.platform_floor_triggered,
      platform_floor_hits=EXCLUDED.platform_floor_hits, matched_risk_types=EXCLUDED.matched_risk_types,
      signals=EXCLUDED.signals, missing_signals=EXCLUDED.missing_signals,
      classifier_error_category=EXCLUDED.classifier_error_category, error_category=EXCLUDED.error_category,
      check_run_id=EXCLUDED.check_run_id, evaluated_at=EXCLUDED.evaluated_at,
      evaluation_count=approval_gate_evaluations.evaluation_count + 1`;
  await schedulePrProgressCardRefreshSql(sql, repositoryId, record.pr_number);
}

/**
 * Records one gate action. Repeating the same action with the same outcome on the same head updates the existing row
 * (latest target commit, latest Check Run, one more occurrence) instead of adding a duplicate.
 */
export async function recordApprovalGateAction(
  sql: Queryable,
  repositoryId: string,
  record: ApprovalGateActionRecord,
): Promise<void> {
  await sql`INSERT INTO approval_gate_actions(
      repository_id, pr_number, head_sha, target_sha, action, outcome, initiator, check_run_id, detail)
    VALUES(${repositoryId}, ${record.pr_number}, ${record.head_sha}, ${record.target_sha}, ${record.action},
      ${record.outcome}, ${record.initiator}, ${record.check_run_id}, ${JSON.stringify(record.detail)}::text::jsonb)
    ON CONFLICT (repository_id, pr_number, head_sha, action, outcome, initiator) DO UPDATE SET
      target_sha=EXCLUDED.target_sha, check_run_id=EXCLUDED.check_run_id, detail=EXCLUDED.detail,
      occurrence_count=approval_gate_actions.occurrence_count + 1, last_at=now()`;
}

export async function upsertApprovalGateEvaluation(store: Pick<Store, 'pg'>, repositoryId: string, record: ApprovalGateEvaluationRecord): Promise<void> {
  await writeApprovalGateEvaluation(store.pg.sql, repositoryId, record);
}
