import type { Row, Store } from '../../storage/database.js';
import { oldRow } from './shape.js';

// Rows of other domains that the task, dispatch, review, Actions and release modules read, from PostgreSQL in the old
// SQLite shape (W11d). Inside a transaction they read on its connection, so a read that decides a write sees what it holds.

/** A project's repository row, or undefined once it is gone. */
export async function readRepository(store: Store, id: string): Promise<Row | undefined> {
  const [row] = await store.pg.sql`SELECT * FROM repositories WHERE id=${id}`;
  return row ? oldRow(row) as Row : undefined;
}

/** An account's id, type and App id (never its sealed credentials unless asked for). */
export async function readAccount(store: Store, id: string, credentials = false): Promise<Row | undefined> {
  const sql = store.pg.sql;
  const [row] = await sql`SELECT id,name,type,app_id,${credentials ? sql`credentials` : sql`NULL AS credentials`} FROM accounts WHERE id=${id}`;
  return row ? oldRow(row) as Row : undefined;
}

/** Whether the project's account is a GitHub App. */
export async function repositoryOnApp(store: Store, repositoryId: string): Promise<boolean> {
  return (await store.pg.sql`SELECT 1 FROM repositories r JOIN accounts a ON a.id=r.account_id
    WHERE r.id=${repositoryId} AND a.type='github_app'`).length > 0;
}

/** The GitHub account the project's account acts as, as the client last identified it. */
export async function repositoryActor(store: Store, repositoryId: string): Promise<{ actor_id: string; login: string } | undefined> {
  const [row] = await store.pg.sql`SELECT a.actor_id,a.login FROM repositories r JOIN github_actors a ON a.account_id=r.account_id WHERE r.id=${repositoryId}`;
  return row ? { actor_id: String(row.actor_id), login: String(row.login) } : undefined;
}

/** The newest bot pull request a task opened in its repository. */
export async function taskBotPr(store: Store, repositoryId: string, taskId: string): Promise<Row | undefined> {
  const [row] = await store.pg.sql`SELECT * FROM bot_pull_requests WHERE repository_id=${repositoryId} AND source_task_id=${taskId}
    ORDER BY number DESC LIMIT 1`;
  return row ? oldRow(row) as Row : undefined;
}

/** Whether `number` is a pull request the bot opened in the repository. */
export async function isBotPr(store: Store, repositoryId: string, number: number): Promise<boolean> {
  return Number.isSafeInteger(number)
    && (await store.pg.sql`SELECT 1 FROM bot_pull_requests WHERE repository_id=${repositoryId} AND number=${number}`).length > 0;
}

/** The task's saved development candidate (its parsed `data`), or null. */
export async function savedDevelopmentCandidate(store: Store, taskId: string): Promise<any> {
  const [row] = await store.pg.sql`SELECT data FROM development_candidates WHERE task_id=${taskId}`;
  return row ? JSON.parse(String(row.data)) : null;
}
