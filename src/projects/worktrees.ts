import { type Store, type Row } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { oldRows } from '../tasks/repo/shape.js';
import { useWorkspace, workspaceRemoving } from './workspace-cleanup.js';

/*
 * The project computer's shared git worktrees (#769).
 *
 * A worktree is /workspace/worktrees/<id> on the computer, a git worktree of the computer's store; a task uses one through
 * the link /workspace/tasks/<workspace id>/repo (runner/workspace.mjs). `worktrees` records each one: the computer
 * generation it was made on, the commit it holds (HEAD and HEAD's tree), the mode it was made for and whether it may be
 * handed over (state). `worktree_bindings` records each time a task took one, with the commit it got: the evidence of which
 * worktree a run used.
 *
 * Until the controller chooses itself, the system chooses while a task prepares:
 * - a task that only reads (a review, event work) takes a worktree made for reading at the same commit that no unfinished
 *   task holds, after the runner checked its HEAD, tree and that it has no changes; otherwise it gets a new one;
 * - a task that writes (development, requests) gets a new worktree of its own, never handed to another task by the system.
 * A worktree that fails the check at a handover (changed by its last task, moved, gone) is not offered again.
 *
 * A binding holds until its task takes another workspace (a new attempt) or ends; one whose task ended is released when
 * found. Each binding also adds a task_workspaces row for the worktree, so the scheduled cleanup keeps it while any task
 * that used it needs it, by the same rules as task directories (src/projects/workspace-cleanup.ts).
 *
 * A task that prepares through the computer's git store gets no worktree right away: `worktree_plans` records the commit it
 * works on and the mode the system would give it. The task's controller (runTeam), or its agent when the task runs without
 * a role team, may choose (list_workspaces, use_workspace, create_workspace; src/agent/workspace-tools.ts); when the task
 * first needs its files without a choice, the system's choice above applies. A plan is `planned` until then and `bound`
 * once the task holds a worktree. A task that never needs its files never binds one.
 *
 * The three tables live in PostgreSQL (design/postgresql W9a), beside the tasks whose end releases a binding.
 */
export type WorktreeMode = 'read' | 'write';
const ended = ['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded', 'failed'];

const now = () => new Date();
const rows = (result: readonly Record<string, unknown>[]) => oldRows(result) as Row[];
// The bindings of a worktree whose task ended are released on the way (heldBy): a task row that is gone counts as ended.
const releaseEnded = (sql: Queryable, repo: string, worktree: string) => sql`UPDATE worktree_bindings b SET released_at=now(),release_reason='task_ended'
  WHERE repository_id=${repo} AND worktree_id=${worktree} AND released_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=b.task_id AND t.status<>ALL(${ended}::text[]))`;

/** The bindings of the worktree that still hold; those whose task ended are released on the way. */
export async function heldBy(store: Store, repo: string, worktree: string, sql: Queryable = store.pg.sql): Promise<Row[]> {
  await releaseEnded(sql, repo, worktree);
  return rows(await sql`SELECT * FROM worktree_bindings WHERE repository_id=${repo} AND worktree_id=${worktree} AND released_at IS NULL ORDER BY id`);
}

/** Releases the task's bindings, except the one of its current workspace when given. */
export async function releaseWorktrees(store: Store, taskId: string, reason: string, keepWorkspace?: string | null): Promise<void> {
  const sql = store.pg.sql;
  await sql`UPDATE worktree_bindings SET released_at=now(),release_reason=${reason} WHERE task_id=${taskId} AND released_at IS NULL
    ${keepWorkspace ? sql`AND workspace_id<>${keepWorkspace}` : sql``}`;
}

/** The task's binding for its current workspace, if it holds one. */
export async function taskWorktree(store: Store, task: Row): Promise<Row | undefined> {
  if (!task.workspace_id) return undefined;
  return rows(await store.pg.sql`SELECT * FROM worktree_bindings WHERE task_id=${String(task.id)} AND workspace_id=${String(task.workspace_id)} AND released_at IS NULL
    ORDER BY id DESC LIMIT 1`)[0];
}

/** What a task is to get when it first needs its files (#769), for its current workspace. */
export interface WorktreePlan { task_id: string; workspace_id: string; repository_id: string; head_sha: string; tree_sha: string; mode: WorktreeMode; author_email: string | null;
  state: 'planned' | 'bound'; decided_by: string | null }
export async function taskPlan(store: Store, task: Row): Promise<WorktreePlan | undefined> {
  if (!task.workspace_id) return undefined;
  return rows(await store.pg.sql`SELECT * FROM worktree_plans WHERE task_id=${String(task.id)} AND workspace_id=${String(task.workspace_id)}`)[0] as WorktreePlan | undefined;
}
/** Records the plan of the task's current workspace; a plan made again (a retry of the same workspace) is replaced. */
export async function planWorktree(store: Store, task: Row, head: string, tree: string, mode: WorktreeMode, author: string | null): Promise<void> {
  await store.pg.sql`INSERT INTO worktree_plans(task_id,workspace_id,repository_id,head_sha,tree_sha,mode,author_email,state,created_at)
    VALUES(${String(task.id)},${String(task.workspace_id)},${String(task.repository_id)},${head},${tree},${mode},${author},'planned',${now()})
    ON CONFLICT(task_id,workspace_id) DO UPDATE SET head_sha=excluded.head_sha,tree_sha=excluded.tree_sha,mode=excluded.mode,author_email=excluded.author_email,
      state='planned',decided_by=NULL,reason=NULL,decided_at=NULL`;
}
/** The plan was carried out: the task holds its worktree (state bound). */
export async function decidePlan(store: Store, task: Row, state: 'planned' | 'bound', by: string): Promise<void> {
  await store.pg.sql`UPDATE worktree_plans SET state=${state},decided_by=${by},decided_at=${now()} WHERE task_id=${String(task.id)} AND workspace_id=${String(task.workspace_id)}`;
}
/**
 * A review moved to a new head of its pull request (#770): one without a worktree yet follows it by its plan alone, one
 * holding a worktree after the worktree moved in place. Either way the plan names the commit the task now works on.
 */
export async function movePlan(store: Store, task: Row, head: string, tree: string): Promise<void> {
  await store.pg.sql`UPDATE worktree_plans SET head_sha=${head},tree_sha=${tree} WHERE task_id=${String(task.id)} AND workspace_id=${String(task.workspace_id)}`;
}

/** The project's worktrees on the computer of this generation, newest use first, with the bindings that hold each. */
export async function listWorktrees(store: Store, repo: string, generation: number, limit = 30): Promise<(Row & { holders: Row[] })[]> {
  const found = rows(await store.pg.sql`SELECT * FROM worktrees WHERE repository_id=${repo} AND generation=${generation} AND state<>'removed'
    ORDER BY used_at DESC,id LIMIT ${limit}`).filter(row => !workspaceRemoving(repo, String(row.id)));
  const listed: (Row & { holders: Row[] })[] = [];
  for (const row of found) listed.push({ ...row, holders: await heldBy(store, repo, String(row.id)) });
  return listed;
}

/** Worktrees a reading task may take for this commit: made for reading, ready, held by no unfinished task, newest use first. */
export async function reusableWorktrees(store: Store, repo: string, generation: number, head: string): Promise<Row[]> {
  const found = rows(await store.pg.sql`SELECT * FROM worktrees WHERE repository_id=${repo} AND generation=${generation} AND head_sha=${head} AND state='ready' AND mode='read'
    ORDER BY used_at DESC,id LIMIT 20`).filter(row => !workspaceRemoving(repo, String(row.id)));
  const free: Row[] = [];
  for (const row of found) if (!(await heldBy(store, repo, String(row.id))).length) free.push(row);
  return free;
}

// The binding row and the worktree's last use. The cleanup's record that the task uses the worktree is added once the
// binding committed (`recordUse`).
async function bind(sql: Queryable, task: Row, worktree: string, mode: WorktreeMode, head: string, tree: string): Promise<number> {
  await sql`UPDATE worktrees SET used_at=${now()} WHERE repository_id=${String(task.repository_id)} AND id=${worktree}`;
  const [row] = await sql`INSERT INTO worktree_bindings(repository_id,worktree_id,task_id,workspace_id,mode,head_sha,tree_sha,bound_at)
    VALUES(${String(task.repository_id)},${worktree},${String(task.id)},${String(task.workspace_id)},${mode},${head},${tree},${now()}) RETURNING id`;
  return Number(row!.id);
}
const recordUse = (store: Store, task: Row, worktree: string) => useWorkspace(store, { ...task, workspace_id: worktree }, 'worktree');

/**
 * Takes an existing worktree for the task before the runner checks it, in one transaction with the check of who else holds
 * it: a writer only one nobody holds; a reader one no writer holds, and with `share` false (the system's own choice) one
 * nobody holds. The worktree row is locked first, so two claims of one worktree run one after the other and the second
 * sees the first one's binding. The binding records the commit the task asked for. Null when it is taken meanwhile (or gone).
 */
export async function claimWorktree(store: Store, task: Row, worktree: Row, mode: WorktreeMode, share = false, head = String(worktree.head_sha), tree = String(worktree.tree_sha)): Promise<number | null> {
  const repo = String(task.repository_id);
  const binding = await store.pg.transaction(async sql => {
    const [locked] = await sql`SELECT 1 FROM worktrees WHERE repository_id=${repo} AND id=${String(worktree.id)} FOR UPDATE`;
    if (!locked) return null;
    const held = (await heldBy(store, repo, String(worktree.id), sql)).filter(row => row.task_id !== task.id || row.workspace_id !== task.workspace_id);
    if (mode === 'write' || !share ? held.length : held.some(row => row.mode === 'write')) return null;
    return bind(sql, task, String(worktree.id), mode, head, tree);
  });
  if (binding !== null) await recordUse(store, task, String(worktree.id));
  return binding;
}

/** Records a new worktree for the task before the runner makes it, so the cleanup knows whose it is if making it fails. */
export async function registerWorktree(store: Store, task: Row, worktree: string, mode: WorktreeMode, head: string, tree: string): Promise<number> {
  const binding = await store.pg.transaction(async sql => {
    await sql`INSERT INTO worktrees(repository_id,id,generation,head_sha,tree_sha,mode,state,created_by,created_at,used_at)
      VALUES(${String(task.repository_id)},${worktree},${Number(task.generation)},${head},${tree},${mode},'ready',${String(task.id)},${now()},${now()})`;
    return bind(sql, task, worktree, mode, head, tree);
  });
  await recordUse(store, task, worktree);
  return binding;
}

/** One binding ends; the worktree stays as it is (the task needs another commit, for example). */
export async function releaseBinding(store: Store, binding: number, reason: string): Promise<void> {
  await store.pg.sql`UPDATE worktree_bindings SET released_at=${now()},release_reason=${reason} WHERE id=${binding} AND released_at IS NULL`;
}

/** A handover or creation failed: the binding ends, and the worktree is not offered again. */
export async function refuseWorktree(store: Store, repo: string, worktree: string, binding: number, reason: string): Promise<void> {
  await store.pg.transaction(async sql => {
    await sql`UPDATE worktree_bindings SET released_at=${now()},release_reason=${reason} WHERE id=${binding} AND released_at IS NULL`;
    await sql`UPDATE worktrees SET state=${reason === 'workspace_missing' ? 'removed' : 'refused'},state_reason=${reason}
      WHERE repository_id=${repo} AND id=${worktree} AND state='ready'`;
  });
}

/** A handover with reset restored the worktree to the commit the task asked for: it may be handed over again. */
export async function worktreeRestored(store: Store, repo: string, worktree: string, head: string, tree: string): Promise<void> {
  await store.pg.sql`UPDATE worktrees SET head_sha=${head},tree_sha=${tree},state='ready',state_reason=NULL,used_at=${now()}
    WHERE repository_id=${repo} AND id=${worktree} AND state<>'removed'`;
}

/** The worktree moved to another commit while its task held it (#770); later handovers check against the new one. */
export async function worktreeMoved(store: Store, repo: string, worktree: string, head: string, tree: string): Promise<void> {
  await store.pg.sql`UPDATE worktrees SET head_sha=${head},tree_sha=${tree},used_at=${now()} WHERE repository_id=${repo} AND id=${worktree}`;
}

/** The cleanup removed these worktrees from the computer, or found them gone. */
export async function worktreesRemoved(sql: Queryable, repo: string, ids: string[], reason: string): Promise<void> {
  if (!ids.length) return;
  await sql`UPDATE worktrees SET state='removed',state_reason=${reason} WHERE repository_id=${repo} AND id=ANY(${ids}::text[])`;
  await sql`UPDATE worktree_bindings SET released_at=now(),release_reason='worktree_removed' WHERE repository_id=${repo} AND released_at IS NULL
    AND worktree_id=ANY(${ids}::text[])`;
}

/** A worktree of the project on the computer of this generation, unless removed. */
export async function liveWorktree(store: Store, repo: string, id: string, generation: number): Promise<Row | undefined> {
  return rows(await store.pg.sql`SELECT * FROM worktrees WHERE repository_id=${repo} AND id=${id} AND generation=${generation} AND state<>'removed'`)[0];
}

/**
 * A development round of a task whose binding ended with its last round takes the worktree back, unless the task holds
 * one already or another unfinished task took it meanwhile. The worktree row is locked as a claim locks it.
 */
export async function reopenWorktree(store: Store, taskId: string, repo: string, workspaceId: string): Promise<void> {
  const sql = store.pg.sql;
  if ((await sql`SELECT 1 FROM worktree_bindings WHERE task_id=${taskId} AND workspace_id=${workspaceId} AND released_at IS NULL`).length) return;
  const [last] = await sql`SELECT b.id,b.worktree_id FROM worktree_bindings b JOIN worktrees w ON w.repository_id=b.repository_id AND w.id=b.worktree_id
    WHERE b.task_id=${taskId} AND b.workspace_id=${workspaceId} AND b.release_reason='task_ended' AND w.state<>'removed' ORDER BY b.id DESC LIMIT 1 FOR UPDATE OF w`;
  if (last && !(await heldBy(store, repo, String(last.worktree_id), sql)).length)
    await sql`UPDATE worktree_bindings SET released_at=NULL,release_reason=NULL WHERE id=${last.id}`;
}
