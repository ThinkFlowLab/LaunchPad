import type { Store } from '../storage/database.js';
import { updateTasks } from '../tasks/repo/tasks.js';

const finished = ['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded', 'failed'];
const legacyKinds = ['review.issue', 'review.pr', 'development.issue', 'development.pr', 'workflow.issue', 'workflow.pr', 'actions.failures'];

/** Cancels the unfinished tasks of the retired work types at every start; their rows stay for read-only display. */
export async function retireLegacyTasks(store: Store): Promise<void> {
  const now = new Date().toISOString(), retired = { status: 'cancelled', claim_token: null, next_run_at: 0, updated_at: now };
  await store.pg.transaction(async () => {
    await updateTasks(store, sql => sql`kind = 'gate.onboarding' AND status <> ALL(${finished})`, { ...retired, error_code: 'work_removed' });
    // Lingering legacy single-agent tasks from before the generic task engine.
    await updateTasks(store, sql => sql`kind = ANY(${legacyKinds}) AND status <> ALL(${finished})`, { ...retired, error_code: 'legacy_work_retired' });
  });
}
