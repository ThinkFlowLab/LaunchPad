import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openStore, pgStatements, seed } from '../../../fixtures/store.mjs';
import { WorkspaceCleanup, useWorkspace, workspaceRemoving, unfinishedTaskWorkspaces, removableWorkspaces } from '../../../../dist/projects/workspace-cleanup.js';
import { reviewObjectState } from '../../../../dist/review/sessions.js';
import { listTaskDirectories, removeTaskDirectories } from '../../../../runner/task-dirs.mjs';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { planWorktree } from '../../../../dist/projects/worktrees.js';
import { storedTaskCandidate } from '../../../../dist/storage/payloads.js';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';

const id = () => randomBytes(24).toString('hex'), hour = 3600_000, day = 24 * hour, iso = time => new Date(time).toISOString();

// A control-plane store with project 101, and a stand-in manager whose project computer is a directory: its runner
// calls go to the real runner functions. Every runner request is kept in calls.
async function fixture(t, onRemove) {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-cleanup-')), tasks = join(dir, 'tasks'), worktrees = join(dir, 'worktrees'), store = await openStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(tasks); mkdirSync(worktrees);
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('a','Fixture','bot_account','{}',?)", iso(Date.now()));
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/project-101','10','a')"); await seed(store, "INSERT INTO policies(repository_id) VALUES('101')");
  const calls = [], manager = { async call(method, _path, input) {
    if (method === 'GET') return { repository_id: '101', state: 'ready', generation: 1 };
    const request = input.request; calls.push(request);
    if (request.type.endsWith('_remove')) await onRemove?.(request);
    // The shared worktrees (#769) are listed and removed the same way, in their own directory.
    const root = request.type.startsWith('worktrees_') ? worktrees : tasks;
    try { return { ok: true, result: request.type.endsWith('_list') ? await listTaskDirectories(root) : await removeTaskDirectories(request.entries, root, join(dir, 'store')) }; }
    catch (error) { return { ok: false, error: request.type + '_failed', detail: error.message }; }
  } };
  // A task directory last active `age` ago.
  const directory = (age, name = id()) => {
    mkdirSync(join(tasks, name, 'repo'), { recursive: true }); writeFileSync(join(tasks, name, 'repo', 'file'), 'x'.repeat(5000));
    const time = (Date.now() - age) / 1000; utimesSync(join(tasks, name, 'repo'), time, time); utimesSync(join(tasks, name), time, time); return name;
  };
  // A task last updated `age` ago that used its directory then, recorded as Workspace does before each runner call.
  const task = async (status, { age = 2 * day, kind = 'review.issue', number = 1, workspace = directory(age), taskId = id(), input = '{}' } = {}) => {
    await seed(store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,input,created_at,updated_at,workspace_id) VALUES(?,?,?,?,?,?,?,?,?,?)',
      taskId, '101', kind, status, '', number, input, iso(Date.now() - age), iso(Date.now() - age), workspace);
    await useWorkspace(store, { id: taskId, repository_id: '101', kind, object_number: number, workspace_id: workspace }, 'workspace_checkout', Date.now() - age);
    return { id: taskId, workspace };
  };
  const cleanup = new WorkspaceCleanup(store, manager, { firstDelayMs: hour, pauseMs: 0 });
  // A worktree last active `age` ago (no git registration: removal prunes nothing then).
  const worktree = (age, name = id()) => {
    mkdirSync(join(worktrees, name), { recursive: true }); writeFileSync(join(worktrees, name, 'file'), 'x'.repeat(5000));
    const time = (Date.now() - age) / 1000; utimesSync(join(worktrees, name), time, time); return name;
  };
  return { store, calls, directory, worktree, task, tasks, cleanup, sweep: () => cleanup.run(), left: () => readdirSync(tasks).sort(), worktrees: () => readdirSync(worktrees).sort(),
    released: workspace => copyAll(store, 'SELECT task_id,kind,release_reason,freed_bytes FROM task_workspaces WHERE workspace_id=? AND released_at IS NOT NULL', workspace) };
}
const sorted = (...names) => names.sort();

test('workspaces of tasks that are not finished stay whatever their age', async t => {
  const f = await fixture(t);
  const kept = [];
  for (const status of ['running', 'queued', 'preparing', 'publishing', 'retry_wait', 'waiting_environment', 'waiting_configuration', 'waiting_pr_head', 'paused', 'needs_replan'])
    kept.push((await f.task(status, { age: 30 * day })).workspace);
  await f.sweep();
  assert.deepEqual(f.left(), sorted(...kept));
  assert.deepEqual(f.calls.map(call => call.type), ['tasks_list', 'worktrees_list']);
});

test('finished tasks go after a day, failed ones after a week, and directories no task names after a day', async t => {
  const f = await fixture(t);
  const gone = [await f.task('succeeded'), await f.task('cancelled'), await f.task('superseded'), await f.task('completed', { kind: 'reply' }), await f.task('failed', { age: 8 * day })].map(task => task.workspace);
  const kept = [await f.task('succeeded', { age: 12 * hour }), await f.task('failed', { age: 6 * day })].map(task => task.workspace);
  const orphan = f.directory(2 * day), young = f.directory(12 * hour);
  // #769: a task directory's plan of the worktree it was to get goes with the directory.
  const plan = async (task, workspace) => await seed(f.store, "INSERT INTO worktree_plans(task_id,workspace_id,repository_id,head_sha,tree_sha,mode,state,created_at) VALUES(?,?,'101',?,?,'read','none',?)", task, workspace, 'a'.repeat(40), 'b'.repeat(40), iso(Date.now()));
  await plan('gone', gone[0]); await plan('kept', kept[0]);
  await f.sweep();
  assert.deepEqual(f.left(), sorted(...kept, young));
  assert.deepEqual(copyAll(f.store, 'SELECT task_id FROM worktree_plans').map(row => row.task_id), ['kept']);
  assert.deepEqual(f.released(gone[0]).map(row => row.release_reason), ['finished']); assert.ok(f.released(gone[0])[0].freed_bytes >= 4096);
  assert.deepEqual(f.released(gone[4]).map(row => row.release_reason), ['failed']);
  // A directory no record named is recorded when it goes.
  assert.deepEqual(f.released(orphan).map(({ task_id, kind, release_reason }) => ({ task_id, kind, release_reason })), [{ task_id: '', kind: 'unrecorded', release_reason: 'unowned' }]);
  // The age is the task's last update, not only the directory's: a task updated recently keeps an old directory.
  const updated = (await f.task('succeeded', { age: 12 * hour, workspace: f.directory(5 * day) })).workspace;
  await f.sweep(); assert.ok(f.left().includes(updated));
});

test("a pull request's workspaces stay while it is open and go at the next sweep after its merge is seen", async t => {
  const f = await fixture(t), long = 20 * day;
  // The development that opened PR #7 for Issue #3, a revision of the PR, a later development of the Issue that
  // continued the PR and failed, and a recent review of the PR.
  const opened = await f.task('pr_opened', { kind: 'development.issue', number: 3, age: long });
  await seed(f.store, "INSERT INTO bot_pull_requests VALUES('101',7,'pr7','99','101','bot/issue-3','sha',?,0)", opened.id);
  const revision = await f.task('completed', { kind: 'development.pr', number: 7, age: long }), later = await f.task('failed', { kind: 'development.issue', number: 3, age: long });
  const review = await f.task('succeeded', { kind: 'review.pr', number: 7, age: 2 * hour });
  // Another pull request, merged: its development goes although it finished an hour ago.
  const other = await f.task('pr_opened', { kind: 'development.issue', number: 4, age: hour });
  await seed(f.store, "INSERT INTO bot_pull_requests VALUES('101',8,'pr8','99','101','bot/issue-4','sha',?,0)", other.id);
  await reviewObjectState(f.store, '101', 'review.pr', 8, true);
  await f.sweep();
  assert.deepEqual(f.left(), sorted(opened.workspace, revision.workspace, later.workspace, review.workspace));
  assert.deepEqual(f.released(other.workspace).map(row => row.release_reason), ['pr_closed']);
  await reviewObjectState(f.store, '101', 'review.pr', 7, true);
  await f.sweep();
  assert.deepEqual(f.left(), []);
  assert.deepEqual(f.released(review.workspace).map(row => row.release_reason), ['pr_closed']);
});

test("#1122 generic task.request workspaces follow open/closed bot PR lifecycle for Issue developments, PR revisions, and PR reviews", async t => {
  const f = await fixture(t), long = 20 * day;
  const grant = async (taskId, writes) => await seed(f.store, "INSERT INTO task_write_grants VALUES(?,?,1,?)", taskId, JSON.stringify(writes), iso(Date.now() - long));
  // Generic Issue development that opened PR #17 for Issue #13, a generic PR revision on #17, a later generic Issue development on #13, and a generic PR review on #17.
  const opened = await f.task('pr_opened', { kind: 'task.request', number: 13, age: long, input: JSON.stringify({ target: { type: 'issue', number: 13 }, delivery: 'pull_request' }) });
  await grant(opened.id, ['pull_request']);
  await seed(f.store, "INSERT INTO bot_pull_requests VALUES('101',17,'pr17','99','101','bot/issue-13','sha',?,0)", opened.id);
  const revision = await f.task('pr_opened', { kind: 'task.request', number: 17, age: long, input: JSON.stringify({ target: { type: 'pr', number: 17 }, delivery: 'pull_request' }) });
  await grant(revision.id, ['pull_request']);
  const laterIssueDev = await f.task('failed', { kind: 'task.request', number: 13, age: long, input: JSON.stringify({ target: { type: 'issue', number: 13 } }) });
  await grant(laterIssueDev.id, ['pull_request']);
  const prReview = await f.task('succeeded', { kind: 'task.request', number: 17, age: 2 * hour, input: JSON.stringify({ target: { type: 'pr', number: 17 }, delivery: 'review' }) });
  await grant(prReview.id, ['review']);

  await f.sweep();
  assert.deepEqual(f.left(), sorted(opened.workspace, revision.workspace, laterIssueDev.workspace, prReview.workspace));

  await reviewObjectState(f.store, '101', 'review.pr', 17, true);
  await f.sweep();
  assert.deepEqual(f.left(), []);
  for (const ws of [opened.workspace, revision.workspace, laterIssueDev.workspace, prReview.workspace]) {
    assert.deepEqual(f.released(ws).map(row => row.release_reason), ['pr_closed']);
  }
});

test('a workspace another task reuses, one used in the last half hour and one written since the listing stay', async t => {
  let touched = null, during = [];
  const f = await fixture(t, request => {
    during = request.entries.map(entry => workspaceRemoving('101', entry.name));
    // Written between the listing and the removal call, as by a task taking it up right then.
    if (touched) { const time = Date.now() / 1000; utimesSync(join(f.tasks, touched), time, time); }
  });
  // A succeeded review whose workspace a running review of the same head reuses.
  const first = await f.task('succeeded', { age: 3 * day }); await f.task('running', { age: 3 * day, workspace: first.workspace });
  // A succeeded task whose workspace this process used a few minutes ago.
  const recent = await f.task('succeeded', { age: 3 * day });
  await useWorkspace(f.store, { id: 'another', repository_id: '101', conversation_id: 'c', workspace_id: recent.workspace }, 'workspace_read', Date.now() - 5 * 60_000);
  const written = await f.task('succeeded', { age: 3 * day }), gone = await f.task('succeeded', { age: 3 * day });
  touched = written.workspace;
  await f.sweep();
  assert.deepEqual(f.left(), sorted(first.workspace, recent.workspace, written.workspace));
  assert.deepEqual(f.calls.filter(call => call.type === 'tasks_remove').at(-1).entries.map(entry => entry.name).sort(), sorted(written.workspace, gone.workspace));
  assert.deepEqual(during, [true, true]); assert.equal(workspaceRemoving('101', gone.workspace), false);
  // A directory written since the listing keeps its record unreleased.
  assert.deepEqual(f.released(written.workspace), []);
});

test('#769 a shared worktree stays while any task that used it needs it, then goes by the same rules; its record follows', async t => {
  // While the sweep removes a worktree, a task that chooses it is told it does not exist instead of getting a vanishing directory.
  let chosen = null;
  const f = await fixture(t, async request => { if (request.type === 'worktrees_remove') chosen = await choose(request.entries.map(entry => entry.name).find(name => name === done)); }), bind = (task, worktree) => useWorkspace(f.store, { id: task.id, repository_id: '101', kind: 'review.issue', object_number: 1, workspace_id: worktree }, 'worktree', Date.now() - 3 * day);
  const record = async worktree => await seed(f.store, `INSERT INTO worktrees(repository_id,id,generation,head_sha,tree_sha,mode,state,created_by,created_at,used_at) VALUES('101',?,1,?,?,'read','ready','t',?,?)`,
    worktree, 'a'.repeat(40), 'b'.repeat(40), iso(Date.now() - 3 * day), iso(Date.now() - 3 * day));
  // Two reviews used one worktree; the second is still running.
  const shared = f.worktree(3 * day), done = f.worktree(3 * day), orphan = f.worktree(2 * day), young = f.worktree(12 * hour);
  for (const name of [shared, done]) await record(name);
  const ended = await f.task('succeeded', { age: 3 * day }), running = await f.task('running', { age: 3 * day }), finished = await f.task('succeeded', { age: 3 * day });
  await bind(ended, shared); await bind(running, shared); await bind(finished, done);
  // A recorded worktree whose directory is gone.
  const gone = id(); await record(gone); await bind(finished, gone);
  const chooser = { id: id(), repository_id: '101', kind: 'review.pr', generation: 1, attempt: 1, workspace_id: id() };
  await planWorktree(f.store, chooser, 'a'.repeat(40), 'b'.repeat(40), 'read', null);
  const choose = worktree => new Workspace(f.store, null, chooser, new Redactor(), async () => {}, () => {}).choose('use', { worktree_id: worktree, mode: 'read' }, 'manager');
  await f.sweep();
  assert.equal(chosen?.error, 'workspace_not_found');
  assert.equal(copyGet(f.store, 'SELECT count(*) n FROM worktree_bindings WHERE task_id=?', chooser.id).n, 0);
  assert.deepEqual(f.worktrees(), sorted(shared, young));
  assert.deepEqual(f.released(done).map(row => [row.kind, row.release_reason, row.freed_bytes > 0]), [['worktree', 'finished', true]]);
  assert.deepEqual(f.released(orphan).map(row => row.release_reason), ['unowned']);
  assert.deepEqual(copyAll(f.store, 'SELECT id,state,state_reason FROM worktrees ORDER BY id').map(row => [row.id, row.state, row.state_reason]),
    [[shared, 'ready', null], [done, 'removed', 'finished'], [gone, 'removed', 'missing']].sort((a, b) => a[0] < b[0] ? -1 : 1));
  // The task directories are swept on their own: none of them is a worktree.
  assert.deepEqual(f.calls.map(call => call.type), ['tasks_list', 'tasks_remove', 'worktrees_list', 'worktrees_remove']);
  await seed(f.store, "UPDATE tasks SET status='succeeded' WHERE id=?", running.id); await f.sweep();
  assert.deepEqual(f.worktrees(), [young]);
});

test("a follow-up that is not finished keeps its parent's workspace", async t => {
  const f = await fixture(t), parent = await f.task('succeeded', { age: 5 * day }), child = await f.task('queued', { age: 5 * day });
  await seed(f.store, "INSERT INTO task_followups VALUES(?,'candidate','issue',?)", parent.id, child.id);
  await f.sweep(); assert.deepEqual(f.left(), sorted(parent.workspace, child.workspace));
  await seed(f.store, "UPDATE tasks SET status='succeeded' WHERE id=?", child.id);
  await f.sweep(); assert.deepEqual(f.left(), []);
});

test('tasks waiting since before records began keep their workspace and the one their retry restores from', async t => {
  const f = await fixture(t), own = f.directory(5 * day), saved = f.directory(5 * day), integrated = f.directory(5 * day), orphan = f.directory(5 * day), waiting = id();
  await seed(f.store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,input,created_at,updated_at,workspace_id) VALUES(?,'101','development.issue','retry_wait','',5,?,?,?,?)`,
    waiting, JSON.stringify({ recovery: { source_workspace_id: saved }, integration: { source_workspace_id: integrated } }), iso(Date.now() - 5 * day), iso(Date.now() - 5 * day), own);
  await f.sweep();
  assert.deepEqual(f.left(), sorted(own, saved, integrated));
  assert.deepEqual(copyAll(f.store, 'SELECT workspace_id,kind FROM task_workspaces WHERE task_id=? ORDER BY kind', waiting).map(row => ({ ...row })),
    [{ workspace_id: integrated, kind: 'integration' }, { workspace_id: saved, kind: 'recovery' }, { workspace_id: own, kind: 'task' }]);
  assert.equal(typeof f.store.settings.get('workspace_records_recovered'), 'string');
  assert.deepEqual(f.released(orphan).map(row => row.release_reason), ['unowned']);
});

test('a recorded workspace whose directory is gone is marked released', async t => {
  const f = await fixture(t), gone = id();
  await seed(f.store, "INSERT INTO task_workspaces(repository_id,workspace_id,task_id,kind,created_at) VALUES('101',?,'t','task',?)", gone, iso(Date.now() - 2 * hour));
  const fresh = id(); await seed(f.store, "INSERT INTO task_workspaces(repository_id,workspace_id,task_id,kind,created_at) VALUES('101',?,'t','task',?)", fresh, iso(Date.now()));
  await f.sweep();
  assert.deepEqual(f.released(gone).map(row => row.release_reason), ['missing']); assert.deepEqual(f.released(fresh), []);
});

test('the sweep starts after startup, removes ten directories per runner call and stops when closed', async t => {
  const f = await fixture(t), names = Array.from({ length: 23 }, () => f.directory(2 * day));
  const cleanup = new WorkspaceCleanup(f.store, { call: (...args) => f.cleanup.manager.call(...args) }, { firstDelayMs: 50, intervalMs: hour, pauseMs: 0 });
  t.after(() => cleanup.close());
  cleanup.start();
  assert.deepEqual(f.calls, []);
  for (let waited = 0; f.left().length && waited < 10_000; waited += 20) await new Promise(resolve => setTimeout(resolve, 20));
  await cleanup.run();
  assert.deepEqual(f.left(), []);
  const removals = f.calls.filter(call => call.type === 'tasks_remove');
  assert.deepEqual(removals.map(call => call.entries.length), [10, 10, 3]);
  assert.deepEqual(removals.flatMap(call => call.entries.map(entry => entry.name)).sort(), names.sort());
  cleanup.close(); const before = f.calls.length; await cleanup.run(); assert.equal(f.calls.length, before);
});

test('#1268 unfinished task with multiple attempts keeps only active/resumable/open-binding workspaces and releases superseded attempts', async t => {
  const f = await fixture(t), oldAge = 3 * hour;
  const currentWs = f.directory(oldAge);
  const oldAttempt1 = f.directory(oldAge);
  const oldAttempt2 = f.directory(oldAge);
  const recentSuperseded = f.directory(5 * 60_000); // within 30m quietMs guard -> stays
  const activeRoleWs = f.directory(oldAge);
  const retiredRoleWs = f.directory(oldAge);
  const cliStateWs = f.directory(oldAge);
  const openWt = f.worktree(oldAge);
  const closedWt = f.worktree(oldAge);

  const running = await f.task('running', { age: oldAge, workspace: currentWs });
  await seed(f.store, 'UPDATE tasks SET generation=1, attempt=4 WHERE id=?', running.id);
  for (const ws of [oldAttempt1, oldAttempt2, activeRoleWs, retiredRoleWs, cliStateWs]) {
    await useWorkspace(f.store, { id: running.id, repository_id: '101', kind: 'review.issue', object_number: 1, workspace_id: ws }, 'task', Date.now() - oldAge);
  }
  await useWorkspace(f.store, { id: running.id, repository_id: '101', kind: 'review.issue', object_number: 1, workspace_id: recentSuperseded }, 'task', Date.now() - 5 * 60_000);
  // Worktree records + bindings: openWt is still bound, closedWt has released_at set.
  for (const wt of [openWt, closedWt]) {
    await seed(f.store, `INSERT INTO worktrees(repository_id,id,generation,head_sha,tree_sha,mode,state,created_by,created_at,used_at) VALUES('101',?,1,?,?,'read','ready','t',?,?)`,
      wt, 'a'.repeat(40), 'b'.repeat(40), iso(Date.now() - oldAge), iso(Date.now() - oldAge));
    await useWorkspace(f.store, { id: running.id, repository_id: '101', kind: 'review.issue', object_number: 1, workspace_id: wt }, 'worktree', Date.now() - oldAge);
  }
  await seed(f.store, `INSERT INTO worktree_bindings(repository_id,worktree_id,task_id,workspace_id,mode,head_sha,tree_sha,bound_at,released_at) VALUES('101',?,?,?,'read',?,?,?,NULL)`,
    openWt, running.id, currentWs, 'a'.repeat(40), 'b'.repeat(40), iso(Date.now() - oldAge));
  await seed(f.store, `INSERT INTO worktree_bindings(repository_id,worktree_id,task_id,workspace_id,mode,head_sha,tree_sha,bound_at,released_at) VALUES('101',?,?,?,'read',?,?,?,?)`,
    closedWt, running.id, oldAttempt1, 'a'.repeat(40), 'b'.repeat(40), iso(Date.now() - oldAge), iso(Date.now() - 2 * hour));
  // Role instances: one active in gen 1 with persistent CLI state, one retired whose workspace should be freed.
  await seed(f.store, `INSERT INTO role_instances(id,task_id,role,definition,harness,updated_at,runtime,harness_state) VALUES('ri-dev',?,'developer','{}','pi',?,?,?)`,
    running.id, iso(Date.now() - oldAge), JSON.stringify({ generation: 1, workspace_id: activeRoleWs, guidance_retired: false }), JSON.stringify({ stateWorkspaceId: cliStateWs }));
  await seed(f.store, `INSERT INTO role_instances(id,task_id,role,definition,harness,updated_at,runtime,harness_state) VALUES('ri-rev',?,'reviewer','{}','pi',?,?,'{}')`,
    running.id, iso(Date.now() - oldAge), JSON.stringify({ generation: 1, workspace_id: retiredRoleWs, guidance_retired: true }));

  // Before sweep, unfinishedTaskWorkspaces shows total held vs active vs releasable directories.
  const beforeReport = await unfinishedTaskWorkspaces(f.store, '101', [
    { name: currentWs, bytes: 1000 }, { name: oldAttempt1, bytes: 2000 }, { name: oldAttempt2, bytes: 2000 },
  ]);
  assert.equal(beforeReport.length, 1);
  assert.equal(beforeReport[0].task_id, running.id);
  assert.equal(beforeReport[0].directories, 9);
  assert.equal(beforeReport[0].active, 4); // currentWs, openWt, activeRoleWs, cliStateWs
  assert.equal(beforeReport[0].releasable, 5); // oldAttempt1, oldAttempt2, recentSuperseded, retiredRoleWs, closedWt
  assert.equal(beforeReport[0].bytes, 5000);

  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try { await f.sweep(); } finally { console.log = origLog; }

  assert.deepEqual(f.left(), sorted(currentWs, activeRoleWs, cliStateWs, recentSuperseded));
  assert.deepEqual(f.worktrees(), [openWt]);
  for (const gone of [oldAttempt1, oldAttempt2, retiredRoleWs, closedWt]) {
    assert.deepEqual(f.released(gone).map(row => row.release_reason), ['superseded_attempt'], `${gone} released as superseded_attempt`);
  }
  assert.ok(logs.some(line => line.includes('[workspaces] project 101:') && line.includes('superseded_attempt=4')), `expected per-reason log, got: ${logs.join('\n')}`);
});

test('#1268 pending retry/recovery/integration and undecided role_candidate keep their source workspaces until resolved', async t => {
  const f = await fixture(t), oldAge = 3 * hour;
  const ownWs = f.directory(oldAge);
  const recoveryWs = f.directory(oldAge);
  const integrationWs = f.directory(oldAge);
  const devCandWs = f.directory(oldAge);
  const roleCandWs = f.directory(oldAge);
  const staleWs = f.directory(oldAge);
  const waiting = await f.task('retry_wait', {
    age: oldAge,
    kind: 'development.issue',
    workspace: ownWs,
    input: JSON.stringify({ recovery: { source_workspace_id: recoveryWs }, integration: { source_workspace_id: integrationWs } }),
  });
  for (const ws of [recoveryWs, integrationWs, devCandWs, roleCandWs, staleWs]) {
    await useWorkspace(f.store, { id: waiting.id, repository_id: '101', kind: 'development.issue', object_number: 1, workspace_id: ws }, 'task', Date.now() - oldAge);
  }
  await seed(f.store, `INSERT INTO development_candidates(task_id,data) VALUES(?,?)`,
    waiting.id, JSON.stringify({ source_workspace_id: devCandWs }));
  await seed(f.store, `INSERT INTO task_history(task_id,type,data,created_at) VALUES(?,'role_candidate',?,?)`,
    waiting.id, JSON.stringify({ role: 'developer', workspace_id: roleCandWs }), iso(Date.now() - oldAge));

  await f.sweep();
  assert.deepEqual(f.left(), sorted(ownWs, recoveryWs, integrationWs, devCandWs, roleCandWs));
  assert.deepEqual(f.released(staleWs).map(row => row.release_reason), ['superseded_attempt']);

  // Once acceptance decides the candidate, roleCandWs is no longer needed on the next sweep.
  await seed(f.store, `UPDATE task_records SET candidate=?,acceptance=? WHERE task_id=?`,
    JSON.stringify({ id: 'cand-1', artifacts: [] }), JSON.stringify({ candidate_id: 'cand-1', verdict: 'return' }), waiting.id);
  await f.sweep();
  assert.deepEqual(f.left(), sorted(ownWs, recoveryWs, integrationWs, devCandWs));
  assert.deepEqual(f.released(roleCandWs).map(row => row.release_reason), ['superseded_attempt']);
});

// #1403: an undecided candidate keeps its code file lists as blobs; the source workspace it names stays in the row, so the
// workspace is still kept until acceptance decides the candidate.
test('#1403 an undecided candidate whose file lists are blobs still keeps its source workspace', async t => {
  const f = await fixture(t), oldAge = 3 * hour;
  const ownWs = f.directory(oldAge), sourceWs = f.directory(oldAge);
  const waiting = await f.task('retry_wait', { age: oldAge, kind: 'development.issue', workspace: ownWs });
  await useWorkspace(f.store, { id: waiting.id, repository_id: '101', kind: 'development.issue', object_number: 1, workspace_id: sourceWs }, 'task', Date.now() - oldAge);
  const files = Array.from({ length: 80 }, (_, i) => ({ path: `src/module-${i}/file-${i}.ts`, sha: 'a'.repeat(40) }));
  const candidate = await storedTaskCandidate(f.store, { id: 'cand-big', revision: 1, evidence: [], artifacts: [{ kind: 'code', reference: 'task:x:candidate', version: 'b'.repeat(40),
    content: { files, snapshot_files: files, local_sha: 'c'.repeat(40), source_workspace_id: sourceWs } }] }, '101');
  assert.ok(candidate.artifacts[0].content.files.$blob, 'the file lists are blobs');
  await seed(f.store, 'UPDATE task_records SET candidate=? WHERE task_id=?', JSON.stringify(candidate), waiting.id);
  await f.sweep();
  assert.deepEqual(f.left(), sorted(ownWs, sourceWs));
});

// #1398: a task's role checkouts are read once through indexes, then only from the rows added since. What stays is what
// reading the whole history each time kept: the newest checkout of each role, whether its row has a run or not.
test('#1398 role checkouts read once and then from new rows keep the newest checkout of each role', async t => {
  const f = await fixture(t), old = 3 * hour;
  const kept = async names => {
    const planned = new Set((await removableWorkspaces(f.store, '101', names.map(name => ({ name, active_at: Date.now() - old })))).map(entry => entry.name));
    return names.filter(name => !planned.has(name)).sort();
  };
  const owned = async (task, count) => {
    const names = [];
    for (let i = 0; i < count; i++) {
      const name = f.directory(old);
      await useWorkspace(f.store, { id: task.id, repository_id: '101', kind: 'development.issue', object_number: 1, workspace_id: name }, 'task', Date.now() - old);
      names.push(name);
    }
    return names;
  };
  const history = async (task, type, data, runId) => await seed(f.store, 'INSERT INTO task_history(task_id,type,data,created_at,run_id) VALUES(?,?,?,?,?)',
    task.id, type, JSON.stringify(data), iso(Date.now() - old), runId);
  const a = await f.task('running', { age: old, kind: 'development.issue' }), b = await f.task('waiting_pr_head', { age: old, kind: 'development.issue', number: 2 });
  const [a1, a2, a3, a4, aWorktree] = await owned(a, 5), [b1] = await owned(b, 1);
  await history(a, 'role_candidate', { role: 'developer', workspace_id: a1 }, 'run-1');
  for (let i = 0; i < 30; i++) await history(a, 'tool_observation', { i }, i % 3 ? `run-${i % 4}` : null);
  await history(a, 'role_candidate', { role: 'developer', workspace_id: a2 }, 'run-2');
  await history(a, 'role_candidate', { role: 'qa', workspace_id: a3, worktree_id: aWorktree }, null);
  await history(b, 'role_candidate', { role: 'reviewer', workspace_id: b1 }, 'run-9');

  // Only a's directories are listed: b is not read yet.
  assert.deepEqual(await kept([a.workspace, a1, a2, a3, a4, aWorktree]), sorted(a.workspace, a2, a3, aWorktree));
  // A newer developer checkout replaces a2; b, whose candidate was written before a was read, is read in full when listed.
  await history(a, 'role_candidate', { role: 'developer', workspace_id: a4 }, 'run-3');
  await history(b, 'tool_observation', {}, 'run-9');
  assert.deepEqual(await kept([a.workspace, a1, a2, a3, a4, aWorktree]), sorted(a.workspace, a3, a4, aWorktree));
  assert.deepEqual(await kept([b.workspace, b1]), sorted(b.workspace, b1));
  // The summary on the storage page agrees.
  const summary = await unfinishedTaskWorkspaces(f.store, '101');
  assert.deepEqual(summary.map(({ task_id, active, releasable }) => [task_id, active, releasable]).sort(),
    [[a.id, 4, 2], [b.id, 2, 0]].sort());
});

test('#1268 multi-round review in round 2 releases round 1 workspace as superseded_round', async t => {
  const f = await fixture(t), round1Age = 5 * hour, round2Age = 2 * hour;
  const round1Ws = f.directory(round1Age);
  const round2Ws = f.directory(round2Age);
  const prevFinishedAt = iso(Date.now() - 4 * hour);
  const task = await f.task('running', {
    age: round2Age,
    kind: 'review.pr',
    number: 42,
    workspace: round2Ws,
    input: JSON.stringify({ round: 2, previous_result: { finished_at: prevFinishedAt } }),
  });
  // Round 1 workspace was recorded before previous_result.finished_at; round 1 also had a role_candidate.
  await seed(f.store, `INSERT INTO task_workspaces(repository_id,workspace_id,task_id,task_kind,object_number,kind,created_at) VALUES('101',?,?,'review.pr',42,'task',?)`,
    round1Ws, task.id, iso(Date.now() - round1Age));
  await seed(f.store, `INSERT INTO task_history(task_id,type,data,created_at) VALUES(?,'role_candidate',?,?)`,
    task.id, JSON.stringify({ role: 'reviewer', workspace_id: round1Ws }), iso(Date.now() - round1Age));

  await f.sweep();
  assert.deepEqual(f.left(), [round2Ws]);
  assert.deepEqual(f.released(round1Ws).map(row => row.release_reason), ['superseded_round']);
});

test('#1268 looping unfinished task with dozens of prior attempt dirs and closed worktrees shrinks on next sweep', async t => {
  const f = await fixture(t), oldAge = 3 * hour;
  const currentWs = f.directory(oldAge);
  const currentWt = f.worktree(oldAge);
  const looping = await f.task('retry_wait', { age: oldAge, kind: 'development.pr', number: 99, workspace: currentWs });
  await seed(f.store, 'UPDATE tasks SET attempt=15 WHERE id=?', looping.id);
  await seed(f.store, `INSERT INTO worktrees(repository_id,id,generation,head_sha,tree_sha,mode,state,created_by,created_at,used_at) VALUES('101',?,1,?,?,'write','ready','t',?,?)`,
    currentWt, 'a'.repeat(40), 'b'.repeat(40), iso(Date.now() - oldAge), iso(Date.now() - oldAge));
  await useWorkspace(f.store, { id: looping.id, repository_id: '101', kind: 'development.pr', object_number: 99, workspace_id: currentWt }, 'worktree', Date.now() - oldAge);
  await seed(f.store, `INSERT INTO worktree_bindings(repository_id,worktree_id,task_id,workspace_id,mode,head_sha,tree_sha,bound_at,released_at) VALUES('101',?,?,?,'write',?,?,?,NULL)`,
    currentWt, looping.id, currentWs, 'a'.repeat(40), 'b'.repeat(40), iso(Date.now() - oldAge));

  const staleDirs = [], staleWts = [];
  for (let i = 0; i < 12; i++) {
    const dir = f.directory(oldAge), wt = f.worktree(oldAge);
    staleDirs.push(dir); staleWts.push(wt);
    await useWorkspace(f.store, { id: looping.id, repository_id: '101', kind: 'development.pr', object_number: 99, workspace_id: dir }, 'task', Date.now() - oldAge);
    await seed(f.store, `INSERT INTO worktrees(repository_id,id,generation,head_sha,tree_sha,mode,state,created_by,created_at,used_at) VALUES('101',?,1,?,?,'write','ready','t',?,?)`,
      wt, 'a'.repeat(40), 'b'.repeat(40), iso(Date.now() - oldAge), iso(Date.now() - oldAge));
    await useWorkspace(f.store, { id: looping.id, repository_id: '101', kind: 'development.pr', object_number: 99, workspace_id: wt }, 'worktree', Date.now() - oldAge);
    await seed(f.store, `INSERT INTO worktree_bindings(repository_id,worktree_id,task_id,workspace_id,mode,head_sha,tree_sha,bound_at,released_at) VALUES('101',?,?,?,'write',?,?,?,?)`,
      wt, looping.id, dir, 'a'.repeat(40), 'b'.repeat(40), iso(Date.now() - oldAge), iso(Date.now() - 2 * hour));
  }

  await f.sweep();
  assert.deepEqual(f.left(), [currentWs]);
  assert.deepEqual(f.worktrees(), [currentWt]);
  for (const name of [...staleDirs, ...staleWts]) {
    assert.deepEqual(f.released(name).map(row => row.release_reason), ['superseded_attempt']);
  }
});

test('#1331 continuous multi-round bot PR task retains reused workspace, worktree, and CLI state while PR is open, sweeps stale round 1 observer checkout, and reclaims all when bot_pr_states closes', async t => {
  const f = await fixture(t), round1Age = 5 * hour, round2Age = 2 * hour;
  const sharedWs = f.directory(round1Age);
  const sharedWt = f.worktree(round1Age);
  const cliStateWs = f.directory(round1Age);
  const staleR1QaCheckout = f.directory(round1Age);
  const prevFinishedAt = iso(Date.now() - 4 * hour);

  // Task is dormant in `pr_opened` after round 1 opening PR #77
  const prTask = await f.task('pr_opened', {
    age: round1Age,
    kind: 'task.request',
    number: 42,
    workspace: sharedWs,
    input: JSON.stringify({ generic: true, target: { type: 'issue', number: 42 }, delivery: 'pull_request', round: 1 }),
  });
  await seed(f.store, "INSERT INTO bot_pull_requests VALUES('101',77,'5077','999','101','bot/issue-42',?,?,0)", 'a'.repeat(40), prTask.id);
  await seed(f.store, "INSERT INTO bot_pr_states(repository_id,number,state,draft,head_sha,updated_at) VALUES('101',77,'open',0,?,?)", 'a'.repeat(40), iso(Date.now() - round1Age));
  await seed(f.store, `INSERT INTO worktrees(repository_id,id,generation,head_sha,tree_sha,mode,state,created_by,created_at,used_at) VALUES('101',?,1,?,?,'write','ready',?,?,?)`,
    sharedWt, 'a'.repeat(40), 'b'.repeat(40), prTask.id, iso(Date.now() - round1Age), iso(Date.now() - round1Age));
  await useWorkspace(f.store, { id: prTask.id, repository_id: '101', kind: 'task.request', object_number: 42, workspace_id: sharedWt }, 'worktree', Date.now() - round1Age);
  await useWorkspace(f.store, { id: prTask.id, repository_id: '101', kind: 'task.request', object_number: 42, workspace_id: cliStateWs }, 'task', Date.now() - round1Age);
  await useWorkspace(f.store, { id: prTask.id, repository_id: '101', kind: 'task.request', object_number: 42, workspace_id: staleR1QaCheckout }, 'checkout', Date.now() - round1Age);
  await seed(f.store, `INSERT INTO worktree_bindings(repository_id,worktree_id,task_id,workspace_id,mode,head_sha,tree_sha,bound_at,released_at) VALUES('101',?,?,?,'write',?,?,?,NULL)`,
    sharedWt, prTask.id, sharedWs, 'a'.repeat(40), 'b'.repeat(40), iso(Date.now() - round1Age));
  await seed(f.store, `INSERT INTO role_instances(id,task_id,role,definition,harness,updated_at,runtime,harness_state) VALUES('ri-dev-1331',?,'dev','{}','pi',?,?,?)`,
    prTask.id, iso(Date.now() - round1Age), JSON.stringify({ generation: 1, workspace_id: sharedWs }), JSON.stringify({ harness: 'pi', sessionId: 'pi-1', stateWorkspaceId: cliStateWs }));

  // While dormant in pr_opened with PR #77 open, everything stays (`pr_open`).
  await f.sweep();
  assert.deepEqual(f.left(), sorted(sharedWs, cliStateWs, staleR1QaCheckout));
  assert.deepEqual(f.worktrees(), [sharedWt]);

  // Enter Round 2 (`running`, reusing SAME sharedWs/sharedWt/cliStateWs, previous_delivery.finished_at set):
  // sharedWs, sharedWt, and cliStateWs MUST stay (`active`), while staleR1QaCheckout is swept as `superseded_round`!
  await seed(f.store, "UPDATE tasks SET status='running', attempt=2, input=?, updated_at=? WHERE id=?",
    JSON.stringify({ generic: true, target: { type: 'issue', number: 42 }, round: 2, previous_delivery: { round: 1, finished_at: prevFinishedAt, pr_number: 77 } }),
    iso(Date.now() - round2Age),
    prTask.id,
  );
  await f.sweep();
  assert.deepEqual(f.left(), sorted(sharedWs, cliStateWs));
  assert.deepEqual(f.worktrees(), [sharedWt]);
  assert.deepEqual(f.released(staleR1QaCheckout).map(r => r.release_reason), ['superseded_round']);

  // Finish Round 2 (`completed`) and close PR #77 in bot_pr_states (even without a review_objects row!):
  // next sweep reclaims sharedWs, cliStateWs, and sharedWt promptly as `pr_closed`!
  await seed(f.store, "UPDATE tasks SET status='completed', updated_at=? WHERE id=?", iso(Date.now() - round2Age), prTask.id);
  await seed(f.store, "UPDATE bot_pr_states SET state='closed' WHERE repository_id='101' AND number=77");
  await f.sweep();
  assert.deepEqual(f.left(), []);
  assert.deepEqual(f.worktrees(), []);
  for (const name of [sharedWs, cliStateWs, sharedWt]) {
    assert.deepEqual(f.released(name).map(r => r.release_reason), ['pr_closed'], `${name} reclaimed as pr_closed`);
  }
});

test('task_records lookup extracts candidate ids and undecided artifacts in SQL without loading full candidate JSON and reuses cached summaries', async t => {
  const f = await fixture(t), oldAge = 3 * hour;
  const kept = async names => {
    const planned = new Set((await removableWorkspaces(f.store, '101', names.map(name => ({ name, active_at: Date.now() - oldAge })))).map(entry => entry.name));
    return names.filter(name => !planned.has(name)).sort();
  };
  const register = async (task, ...workspaces) => {
    for (const ws of workspaces) await useWorkspace(f.store, { id: task.id, repository_id: '101', kind: 'development.issue', object_number: 1, workspace_id: ws }, 'task', Date.now() - oldAge);
  };
  const addRoleCand = async (task, ws) => await seed(f.store, "INSERT INTO task_history(task_id,type,data,created_at) VALUES(?,'role_candidate',?,?)",
    task.id, JSON.stringify({ role: 'developer', workspace_id: ws }), iso(Date.now() - oldAge));

  const bigEvidence = [{ source: 'op:big', version: '1', verified: true, result: { output: 'E'.repeat(1_500_000) } }];

  // 1) Undecided candidate with both content.source_workspace_id and workspace:<48-hex> reference (plus mixed non-object elements).
  const tUndecided = await f.task('retry_wait', { age: oldAge, kind: 'development.issue', number: 10 });
  const undSrcWs = f.directory(oldAge), undRefWs = f.directory(oldAge), undRoleWs = f.directory(oldAge), undStaleWs = f.directory(oldAge);
  await register(tUndecided, undSrcWs, undRefWs, undRoleWs, undStaleWs);
  await addRoleCand(tUndecided, undRoleWs);
  await seed(f.store, 'UPDATE task_records SET candidate=?,acceptance=NULL,pending=NULL WHERE task_id=?', JSON.stringify({
    id: 'cand-undecided-1',
    artifacts: [null, 'str', 42, { content: 'not-an-object', reference: 'git:abc' }, { content: { source_workspace_id: undSrcWs }, reference: `workspace:${undRefWs}` }],
    evidence: bigEvidence,
  }), tUndecided.id);

  // 2) Decided candidate (acceptance.candidate_id === candidate.id, no pending, phase='prepare'):
  //    neither its artifacts nor its role_candidate should be kept, and artifacts must NEVER be scanned.
  const tDecided = await f.task('retry_wait', { age: oldAge, kind: 'development.issue', number: 11 });
  const decArtWs = f.directory(oldAge), decRoleWs = f.directory(oldAge);
  await register(tDecided, decArtWs, decRoleWs);
  await addRoleCand(tDecided, decRoleWs);
  await seed(f.store, 'UPDATE task_records SET candidate=?,acceptance=?,pending=NULL WHERE task_id=?',
    JSON.stringify({ id: 'cand-decided-1', artifacts: [{ content: { source_workspace_id: decArtWs }, reference: `workspace:${decArtWs}` }], evidence: bigEvidence }),
    JSON.stringify({ candidate_id: 'cand-decided-1', outcome: 'return' }),
    tDecided.id);

  // 3) Decided candidate whose `phase` is 'acceptance' or has non-null `pending` becomes undecided and keeps artifacts + role_candidate.
  const tPending = await f.task('running', { age: oldAge, kind: 'development.issue', number: 12 });
  const pendArtWs = f.directory(oldAge), pendRoleWs = f.directory(oldAge);
  await register(tPending, pendArtWs, pendRoleWs);
  await addRoleCand(tPending, pendRoleWs);
  await seed(f.store, 'UPDATE task_records SET candidate=?,acceptance=?,pending=? WHERE task_id=?',
    JSON.stringify({ id: 'cand-pending-1', artifacts: [{ reference: `workspace:${pendArtWs}` }] }),
    JSON.stringify({ candidate_id: 'cand-pending-1', outcome: 'pass' }),
    JSON.stringify({ staged: true }),
    tPending.id);

  // 4) Malformed JSON / JSON 'null' / NULL candidates: never crash, treated as no candidate (role_candidate stays).
  const tBroken = await f.task('running', { age: oldAge, kind: 'development.issue', number: 13 });
  const brokenRoleWs = f.directory(oldAge);
  await register(tBroken, brokenRoleWs);
  await addRoleCand(tBroken, brokenRoleWs);
  await seed(f.store, 'UPDATE task_records SET candidate=?,acceptance=?,pending=? WHERE task_id=?', '{not valid json', '{bad', '{bad', tBroken.id);

  const tJsonNull = await f.task('running', { age: oldAge, kind: 'development.issue', number: 14 });
  const nullRoleWs = f.directory(oldAge);
  await register(tJsonNull, nullRoleWs);
  await addRoleCand(tJsonNull, nullRoleWs);
  await seed(f.store, 'UPDATE task_records SET candidate=?,acceptance=?,pending=? WHERE task_id=?', 'null', 'null', 'null', tJsonNull.id);

  // 5) Non-object valid JSON candidate ('42') with no pending: decided (candidate != null && !undecided), so role_candidate is released.
  const tPrimitive = await f.task('running', { age: oldAge, kind: 'development.issue', number: 15 });
  const primRoleWs = f.directory(oldAge);
  await register(tPrimitive, primRoleWs);
  await addRoleCand(tPrimitive, primRoleWs);
  await seed(f.store, 'UPDATE task_records SET candidate=?,acceptance=NULL,pending=NULL WHERE task_id=?', '42', tPrimitive.id);

  const allDirs = [
    tUndecided.workspace, undSrcWs, undRefWs, undRoleWs, undStaleWs,
    tDecided.workspace, decArtWs, decRoleWs,
    tPending.workspace, pendArtWs, pendRoleWs,
    tBroken.workspace, brokenRoleWs,
    tJsonNull.workspace, nullRoleWs,
    tPrimitive.workspace, primRoleWs,
  ];

  // The task_records statements each pass sends to PostgreSQL: the candidate column is only measured or cut to its head,
  // and parsed there; its artifacts are walked only for the tasks named in the statement's parameters.
  const artifactsWalk = /jsonb_array_elements\(c\.value -> 'artifacts'\)/;
  const records = async names => {
    const { result, calls } = await pgStatements(f.store, () => kept(names));
    const queries = calls.filter(call => /FROM task_records\b/.test(call.statement));
    for (const { statement } of queries) assert.doesNotMatch(statement, /SELECT\s+(?:r\.)?task_id\s*,\s*(?:r\.)?candidate\b|\bto_jsonb\(r\)/i, 'must never select raw candidate column into V8');
    // An array parameter is sent as an array literal, {"id","id"}.
    const ids = literal => String(literal).replace(/^\{|\}$/g, '').split(',').map(id => id.replace(/^"|"$/g, ''));
    const walked = new Set(queries.filter(call => artifactsWalk.test(call.statement)).flatMap(call => call.parameters.flatMap(ids)));
    return { result, queries, walked };
  };

  // Pass 1 (cold): semantic equivalence across all 6 cases.
  const expectedKept = sorted(
    tUndecided.workspace, undSrcWs, undRefWs, undRoleWs,
    tDecided.workspace,
    tPending.workspace, pendArtWs, pendRoleWs,
    tBroken.workspace, brokenRoleWs,
    tJsonNull.workspace, nullRoleWs,
    tPrimitive.workspace,
  );
  const cold = await records(allDirs);
  assert.deepEqual(cold.result, expectedKept);
  assert.ok(cold.walked.has(tUndecided.id) && cold.walked.has(tPending.id), 'undecided candidates extract their artifacts');
  assert.equal(cold.walked.has(tDecided.id), false, 'decided task must not scan its artifacts on cold load');

  // Pass 2 (warm cache): zero candidate JSON extraction or artifacts queries!
  const warm = await records(allDirs);
  assert.deepEqual(warm.result, expectedKept);
  assert.equal(warm.queries.length, 1, 'warm repeat pass runs only the lightweight metadata query');
  assert.doesNotMatch(warm.queries[0].statement, /r\.candidate::jsonb/, 'warm pass must not parse candidate JSON');
  assert.doesNotMatch(warm.queries[0].statement, /'artifacts'/, 'warm pass must not rescan artifacts');

  // Transition 1: tDecided moves to phase='publish' -> lazily extracts its artifacts on demand and keeps decArtWs + decRoleWs.
  await seed(f.store, "UPDATE tasks SET phase='publish' WHERE id=?", tDecided.id);
  const lazy = await records(allDirs);
  assert.deepEqual(lazy.result, sorted(...expectedKept, decArtWs, decRoleWs));
  assert.equal(lazy.queries.filter(call => artifactsWalk.test(call.statement)).length, 1);
  assert.deepEqual([...lazy.walked], [tDecided.id], 'only the newly undecided task loads artifacts');

  // Transition 2: tUndecided gets accepted with matching candidate_id -> becomes decided, releasing undSrcWs/undRefWs/undRoleWs without re-parsing candidate.
  await seed(f.store, 'UPDATE task_records SET acceptance=? WHERE task_id=?', JSON.stringify({ candidate_id: 'cand-undecided-1', outcome: 'return' }), tUndecided.id);
  await seed(f.store, "UPDATE tasks SET phase='prepare' WHERE id=?", tDecided.id);
  const accepted = await records(allDirs);
  assert.deepEqual(
    accepted.result,
    sorted(
      tUndecided.workspace,
      tDecided.workspace,
      tPending.workspace, pendArtWs, pendRoleWs,
      tBroken.workspace, brokenRoleWs,
      tJsonNull.workspace, nullRoleWs,
      tPrimitive.workspace,
    ),
  );
  assert.equal(accepted.queries.length, 1, 'acceptance update reuses cached candidate summary without re-parsing candidate');

  // Transition 3: candidate column changes in place -> fingerprint invalidates cache and picks up the new artifact workspace.
  const newArtWs = f.directory(oldAge);
  await register(tUndecided, newArtWs);
  await seed(f.store, 'UPDATE task_records SET candidate=?,acceptance=NULL WHERE task_id=?',
    JSON.stringify({ id: 'cand-undecided-2', artifacts: [{ reference: `workspace:${newArtWs}` }] }),
    tUndecided.id);
  assert.ok((await kept([...allDirs, newArtWs])).includes(newArtWs), 'updated candidate invalidates cache and keeps new artifact workspace');
});
