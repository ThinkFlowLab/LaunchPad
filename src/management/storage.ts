import type { Store } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { changedModelRequests } from '../models/repo.js';
import { recoverConversationPurges } from './purge.js';

/**
 * What the control plane settles when it starts, as the only process that runs management turns and applies onboarding
 * plans: a turn or an item that was running did not finish, a command left waiting for the retired approval failed, and
 * history cleans recorded before a stop reach PostgreSQL.
 */
export async function settleManagementState(store: Store): Promise<void> {
  const sql = store.pg.sql;
  // No turn of this process runs yet: nothing follows these messages' states.
  await sql`UPDATE management_messages SET state='interrupted' WHERE state IN ('pending','running')`;
  // A deletion whose files could not be removed when it ran is finished here, and every five minutes by src/main.ts.
  await recoverConversationPurges(store);
  await sql`UPDATE onboarding_receipts SET state='failed',error='onboarding_item_interrupted',updated_at=now() WHERE state='running'`;
  // A command still waiting for approval from before the approval flow was retired never runs: it ends as failed.
  await store.pg.transaction(async tx => {
    const rows = [...await tx`UPDATE management_commands SET state='failed',
      result=${JSON.stringify({ error: 'approval_retired', notice: '审批流程已取消，这条等待审批的命令没有执行；需要时请重新发起。' })},updated_at=now()
      WHERE state='awaiting_approval' RETURNING id,principal_id,project_id`];
    for (const row of rows) store.audit(row.principal_id, 'management.failed', row.id, row.project_id);
  });
}

/** The onboarding conversations of a repository, whose usage its start bills to it (adoptOnboardingUsage). */
export async function onboardingConversations(store: Store, repositoryId: string): Promise<string[]> {
  return (await store.pg.sql`SELECT DISTINCT conversation_id FROM onboarding_sessions WHERE repository_id=${repositoryId}`).map(row => String(row.conversation_id));
}

/** Starting a project bills its onboarding usage so far to it (#930): those turns ran before the project existed. */
export async function adoptOnboardingUsage(store: Store, repositoryId: string, conversations: string[]): Promise<void> {
  if (!conversations.length) return;
  const adopted = await store.pg.sql`UPDATE model_requests SET repository_id=${repositoryId} WHERE repository_id IS NULL
    AND service_role_id='management-assistant' AND conversation_id=ANY(${conversations}::text[]) RETURNING id`;
  await changedModelRequests(store, adopted.map(row => row.id));
}

/** A repository's onboarding rows (#930, #932, #933), when it is removed; its conversations stay with the people who held them. */
export async function deleteOnboarding(sql: Queryable, repositoryId: string): Promise<void> {
  await sql`DELETE FROM onboarding_requests WHERE repository_id=${repositoryId}`;
  await sql`DELETE FROM onboarding_receipts WHERE application_id IN (SELECT id FROM onboarding_applications WHERE repository_id=${repositoryId})`;
  await sql`DELETE FROM onboarding_applications WHERE repository_id=${repositoryId}`;
  await sql`DELETE FROM onboarding_plans WHERE repository_id=${repositoryId}`;
  await sql`DELETE FROM onboarding_sessions WHERE repository_id=${repositoryId}`;
}
