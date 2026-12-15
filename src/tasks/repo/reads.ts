import type { Row, Store } from '../../storage/database.js';
import { historyData, taskInput } from '../../storage/payloads.js';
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

/**
 * The task's candidate/publication metadata, or null.
 * Reads historical `development_candidates` rows when present (read-only compatibility), and otherwise derives the
 * equivalent metadata from `branch_pushed` / `pr_written` history, `task_records.candidate`, `tasks`, and `bot_pull_requests`.
 */
export async function savedDevelopmentCandidate(store: Store, taskId: string): Promise<any> {
  const sql = store.pg.sql;
  const [legacy] = await sql`SELECT data FROM development_candidates WHERE task_id=${taskId}`;
  if (legacy?.data) return JSON.parse(String(legacy.data));

  const [taskRow] = await sql`SELECT id,repository_id,workspace_id,head_sha,input,result FROM tasks WHERE id=${taskId}`;
  if (!taskRow) return null;
  const [[recordRow], [pushRow], [prRow], [ownedPr]] = await Promise.all([
    sql`SELECT candidate FROM task_records WHERE task_id=${taskId}`,
    sql`SELECT data FROM task_history WHERE task_id=${taskId} AND type='branch_pushed' ORDER BY id DESC LIMIT 1`,
    sql`SELECT data FROM task_history WHERE task_id=${taskId} AND type='pr_written' ORDER BY id DESC LIMIT 1`,
    sql`SELECT number,branch,sha FROM bot_pull_requests WHERE repository_id=${String(taskRow.repository_id)} AND source_task_id=${taskId} ORDER BY number DESC LIMIT 1`,
  ]);

  let pushed: any = null;
  if (pushRow) { try { pushed = JSON.parse(await historyData(store, pushRow)); } catch { pushed = null; } }
  let writtenPr: any = null;
  if (prRow) { try { writtenPr = JSON.parse(await historyData(store, prRow)); } catch { writtenPr = null; } }
  const result = (() => {
    if (!taskRow.result) return null;
    if (typeof taskRow.result === 'object') return taskRow.result as Record<string, any>;
    try { return JSON.parse(String(taskRow.result)); } catch { return null; }
  })();
  const candidateObj = (() => {
    if (!recordRow?.candidate) return null;
    if (typeof recordRow.candidate === 'object') return recordRow.candidate as Record<string, any>;
    try { return JSON.parse(String(recordRow.candidate)); } catch { return null; }
  })();
  const codeArtifact = Array.isArray(candidateObj?.artifacts)
    ? candidateObj.artifacts.find((a: any) => a?.kind === 'code')?.content ?? null
    : null;
  if (!pushed && !codeArtifact && !result?.sha && !result?.pr_number && !ownedPr) return null;

  let input: any = {};
  try { input = taskInput(store, taskRow.input); } catch { input = {}; }
  const remoteSha = pushed?.remote_sha ?? result?.sha ?? ownedPr?.sha ?? null;
  const localSha = pushed?.head_sha ?? codeArtifact?.local_sha ?? codeArtifact?.head_sha ?? result?.local_sha ?? remoteSha ?? null;
  const treeSha = pushed?.tree_sha ?? codeArtifact?.tree_sha ?? result?.tree_sha ?? null;
  const baseSha = pushed?.base_sha ?? codeArtifact?.base_sha ?? input?.snapshot_sha ?? taskRow.head_sha ?? null;
  const sourceTree = codeArtifact?.source_tree ?? input?.source_tree ?? input?.snapshot_tree ?? null;
  const branch = pushed?.branch ?? codeArtifact?.branch ?? result?.branch ?? ownedPr?.branch ?? input?.bot_pr?.head?.ref ?? null;
  const prNumber = writtenPr?.number ?? pushed?.existing_pr_number ?? result?.pr_number ?? ownedPr?.number ?? input?.bot_pr?.number ?? null;

  return {
    source_workspace_id: taskRow.workspace_id ?? codeArtifact?.source_workspace_id ?? input?.recovery?.source_workspace_id ?? input?.integration?.source_workspace_id ?? null,
    local_sha: localSha,
    tree_sha: treeSha,
    source_tree: sourceTree,
    base_sha: baseSha,
    branch,
    remote_sha: remoteSha,
    created_commit_sha: remoteSha ?? localSha,
    created_tree_sha: treeSha,
    published_tree_sha: treeSha,
    ...(remoteSha ? { branch_confirmed: { sha: remoteSha } } : {}),
    pr_number: prNumber != null ? Number(prNumber) : null,
    expected_sha: input?.integration?.previous_head ?? input?.bot_pr?.head?.sha ?? null,
  };
}
