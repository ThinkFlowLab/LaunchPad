import type { ImportStep } from './engine.js';
import { hasSourceTable, importJson, importTime } from './convert.js';

const tables = [
  {
    table: 'pr_lifecycle_metrics', key: ['repository_id', 'pr_number'],
    columns: `
      repository_id, pr_number, pr_node_id, title, state, is_draft, is_bot_pr, author_github_id, author_login,
      base_ref, target_is_default_branch, head_ref, head_sha, merge_commit_sha, mergeable_state, created_at,
      ready_for_review_at, first_push_at, first_ai_review_at, first_human_review_at, first_approved_at, merged_at,
      closed_at, deployed_at, push_count, review_rounds, ai_review_rounds, human_approver_ids, bot_approver_ids,
      formal_non_author_approved, human_approvals_count, human_participants_tier, is_high_risk, high_risk_source,
      high_risk_reasons, latest_ai_review_verdict, latest_security_verdict, approval_policy_mode,
      policy_required_humans, policy_risk_types, is_revert, reverts_pr_number, reverted_by_pr_number, reverted_at,
      fix_forward_of_pr_number, fixed_forward_by_count, linked_incident_count, changed_files, additions, deletions,
      source, updated_at
    `,
    json: ['human_approver_ids', 'bot_approver_ids', 'high_risk_reasons', 'policy_risk_types'],
    times: ['created_at', 'ready_for_review_at', 'first_push_at', 'first_ai_review_at', 'first_human_review_at', 'first_approved_at', 'merged_at', 'closed_at', 'deployed_at', 'reverted_at', 'updated_at'],
  },
  {
    table: 'pr_lifecycle_events', key: ['id'],
    columns: `
      id, repository_id, pr_number, event_type, actor_github_id, actor_is_bot, head_sha, external_ref, meta,
      occurred_at
    `,
    json: ['meta'],
    times: ['occurred_at'],
  },
  {
    table: 'pr_outcome_attributions', key: ['id'],
    columns: `
      id, repository_id, target_pr_number, outcome_kind, evidence_type, evidence_ref, confidence, reason,
      detected_at, reviewed_by, reviewed_at
    `,
    json: [],
    times: ['detected_at', 'reviewed_at'],
  },
  {
    table: 'repository_delivery_health', key: ['repository_id'],
    columns: `
      repository_id, default_branch, main_ci_status, main_ci_broken_since, main_ci_broken_sha,
      main_ci_failing_workflows, main_ci_workflow_states, main_ci_last_green_at, main_ci_last_green_sha,
      release_cadence_days, next_planned_release_at, last_release_tag, last_release_at, release_overdue_days, merge_p90_target_hours,
      conflict_ratio_target_pct, high_risk_sla_hours, main_ci_red_sla_hours, high_risk_patterns, updated_at
    `,
    json: ['main_ci_failing_workflows', 'main_ci_workflow_states', 'high_risk_patterns'],
    times: ['main_ci_broken_since', 'main_ci_last_green_at', 'next_planned_release_at', 'last_release_at', 'updated_at'],
  },
  {
    table: 'repository_nightly_health', key: ['repository_id', 'workflow_path'],
    columns: `
      repository_id, workflow_path, workflow_name, is_primary, enabled, runs_7d_total, runs_7d_passed,
      distinct_days_7d, consecutive_failures, last_run_id, last_run_conclusion, last_run_at, last_success_at,
      last_success_sha, updated_at
    `,
    json: [],
    times: ['last_run_at', 'last_success_at', 'updated_at'],
  },
  {
    table: 'repository_nightly_runs', key: ['repository_id', 'workflow_path', 'run_id'],
    columns: `
      repository_id, workflow_path, run_id, event, head_branch, head_sha, conclusion, occurred_at
    `,
    json: [],
    times: ['occurred_at'],
  },
  {
    table: 'pr_metrics_backfill_jobs', key: ['repository_id'],
    columns: `
      repository_id, status, lookback_days, cursor, scanned_prs, attributed_outcomes, last_error, next_run_at,
      started_at, finished_at, updated_at
    `,
    json: [],
    times: ['started_at', 'finished_at', 'updated_at'],
  },
];

/** Copy source rows in batches. Missing tables predate delivery tracking, invalid rows must abort the cutover. */
export const prMetricsImport: ImportStep = {
  name: 'pr-metrics',
  read(source) {
    return tables.filter(({ table }) => hasSourceTable(source, table)).map(({ table, key, columns, json, times }) => {
      const sourceRows = Number(source.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);
      function* batches() {
        for (const row of source.prepare(`SELECT ${columns} FROM ${table} ORDER BY rowid`).iterate()) {
          const converted: Record<string, unknown> = { ...row };
          for (const name of times) {
            if (row[name] === null) continue;
            const time = importTime(row[name]);
            if (!time) throw new Error(`invalid timestamp in ${table}.${name}`);
            converted[name] = time;
          }
          for (const name of json) {
            const decoded = importJson(row[name]);
            if (!decoded) throw new Error(`invalid JSON in ${table}.${name}`);
            converted[name] = decoded.value;
          }
          yield [converted];
        }
      }
      return { table, key, json, sourceRows, skipped: [], rows: [], copy: true, batches };
    });
  },
};
