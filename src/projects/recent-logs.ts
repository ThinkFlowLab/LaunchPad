import type { Row, Store } from '../storage/database.js';
import { oldRows } from '../tasks/repo/shape.js';

/** How many of a project's newest logs the computer page looks through for its recent commands. */
const RECENT_LOGS = 500;

export interface RecentProjectLogsInput { repository_id: string }

/**
 * A project's newest logs with their task's kind and number, newest first. The logs live in PostgreSQL, where each row
 * carries its project: the (repository_id, seq) index reads the newest ones of a busy and of a quiet project alike (#1527).
 */
export async function recentProjectLogs(store: Store, input: RecentProjectLogsInput): Promise<Row[]> {
  return oldRows(await store.pg.sql`SELECT l.task_id,l.content,l.content_ref,l.created_at,t.kind,t.object_number FROM task_logs l
    JOIN tasks t ON t.id=l.task_id WHERE l.repository_id=${input.repository_id} ORDER BY l.seq DESC LIMIT ${RECENT_LOGS}`);
}
