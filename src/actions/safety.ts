import type { Store } from '../storage/database.js';
import { taskInput } from '../storage/payloads.js';
import { covers, projectCeiling } from '../projects/ceiling.js';
import { readPolicy } from '../projects/repo/configuration.js';

// Configuration errors that stop Actions failure handling until an App manager or installation owner acts.
export const actionsConfigurationErrors = ['actions_permission_missing', 'actions_workflow_run_subscription_missing'];
/**
 * The first missing piece of the installation's Actions setup, or null. workflow_run is a webhook event subscription
 * (GitHub's "Workflow run"), not the Workflows permission: GitHub offers it only to an App with at least Actions read, so
 * an installation without Actions access is reported as such rather than as a missing subscription it cannot have.
 */
export function actionsConfigurationError(github: { installationPermissions: Record<string, string> | null; installationEvents: string[] | null }) {
  if (github.installationPermissions && !github.installationPermissions.actions) return 'actions_permission_missing';
  if (!github.installationEvents?.includes('workflow_run')) return 'actions_workflow_run_subscription_missing';
  return null;
}

// Revisions of a bot PR retain the original Issue's feature and approval boundary.
export async function actionsSourceIssue(store: Store, task: { repository_id: string; kind: string; object_number: number; input?: string }): Promise<number | null> {
  const sql = store.pg.sql;
  const filed = async () => (await sql`SELECT number FROM actions_failure_issues WHERE repository_id=${task.repository_id} AND number=${task.object_number}`)[0]?.number ?? null;
  if (task.kind.endsWith('.issue')) return filed();
  if (task.kind === 'task.request' && task.object_number != null) {
    let target: any = null;
    try { target = typeof task.input === 'string' ? taskInput(store, task.input)?.target : null; } catch { /* ignore */ }
    if (target?.type === 'issue') return filed();
  }
  const [row] = await sql`SELECT a.number FROM bot_pull_requests p JOIN tasks t ON t.id=p.source_task_id
    JOIN actions_failure_issues a ON a.repository_id=t.repository_id AND a.number=t.object_number
    WHERE p.repository_id=${task.repository_id} AND p.number=${task.object_number}
      AND (t.kind='development.issue' OR (t.kind='task.request' AND t.target_type='issue'))`;
  return row?.number ?? null;
}

/**
 * An Issue filed from an Actions failure is developed like any other the Manager judges (#1104): its classification, structure,
 * review conclusion and assignees are facts for the Manager, not gates. What stays are the project's switches: the project is
 * enabled, Actions failure handling is on, and the capability ceiling allows development.
 */
// A number that is not one (a payload without it) names no report; PostgreSQL would refuse it as a bigint.
export const actionsReport = async (store: Store, id: string, number: number) => Number.isSafeInteger(number)
  && (await store.pg.sql`SELECT 1 FROM actions_failure_issues WHERE repository_id=${id} AND number=${number}`).length > 0;
export async function actionsDevelopmentAllowed(store: Store, id: string, number: number, _issue?: any, _result?: any) {
  if (!await actionsReport(store, id, number)) return true;
  const policy = await readPolicy(store, id);
  return !!policy?.enabled && !!policy.actions_failures_enabled && covers(projectCeiling(store, id, policy), 'develop');
}
