import type { Actor } from '../app/auth.js';
import type { Store } from '../storage/database.js';
import type { Json } from '../core/security.js';

/** Only the current principal's evidence. Never join on mutable usernames or expose event payloads. */
export async function myContributions(store: Store, user: Actor, repo: string): Promise<Json> {
  const principal = user.context?.principal_id ?? user.id;
  const github = store.directory.identities(principal)
    .filter(i => i.provider === 'github' && i.host === 'github.com' && i.status === 'active' && /^[1-9]\d*$/.test(i.external_actor))
    .map(i => i.external_actor);
  const sql = store.pg.sql;
  const rows = await sql`
    WITH evidence AS (
      SELECT p.number, m.merged_at, m.state, m.target_is_default_branch,
        coalesce(o.principal_id, a.principal_id) = ${principal} AS initiated,
        EXISTS (
          SELECT 1 FROM audit s WHERE s.action='task.steering' AND s.repository_id=p.repository_id
            AND s.resource_id=t.id AND s.user_id=${principal}
        ) AS steered,
        EXISTS (
          SELECT 1 FROM pr_lifecycle_events e
          WHERE e.repository_id=p.repository_id AND e.pr_number=p.number
            AND e.actor_github_id=ANY(${github}::text[]) AND e.actor_is_bot=0
            AND e.actor_github_id <> p.author_id
            AND e.event_type IN ('human_approved','human_review_commented','human_changes_requested')
        ) AS reviewed,
        EXISTS (
          SELECT 1 FROM review_learnings l WHERE l.repository_id=p.repository_id AND l.source_pr_number=p.number
            AND l.source_actor_id=ANY(${github}::text[]) AND l.status='active' AND l.deleted_at IS NULL
        ) AS learned
      FROM bot_pull_requests p
      LEFT JOIN tasks t ON t.id=p.source_task_id AND t.repository_id=p.repository_id
      LEFT JOIN task_origins o ON o.task_id=t.id AND o.project_id=p.repository_id
      LEFT JOIN task_authorizations a ON a.task_id=t.id AND a.project_id=p.repository_id
      LEFT JOIN pr_lifecycle_metrics m ON m.repository_id=p.repository_id AND m.pr_number=p.number
      WHERE p.repository_id=${repo}
    )
    SELECT number::int AS pr_number, coalesce(initiated,false) AS initiated, steered, reviewed, learned,
      CASE WHEN merged_at IS NULL OR state <> 'merged' OR target_is_default_branch <> 1 THEN 'unavailable'
        WHEN EXISTS (
          SELECT 1 FROM pr_outcome_attributions r
          WHERE r.repository_id=${repo} AND r.target_pr_number=evidence.number AND r.outcome_kind='revert'
            AND r.confidence <> 'manual_dismissed'
            AND r.detected_at BETWEEN merged_at AND least(now(), merged_at + interval '720 hours')
        ) THEN 'reverted'
        WHEN merged_at + interval '720 hours' > now() THEN 'observing'
        ELSE 'no_revert'
      END AS outcome
    FROM evidence WHERE initiated OR steered OR reviewed OR learned
    ORDER BY number DESC LIMIT 50`;
  return { items: rows.map(r => ({
    pr_number: r.pr_number, initiated: r.initiated, steered: r.steered,
    reviewed: r.reviewed, learned: r.learned, outcome: r.outcome,
  })) };
}
