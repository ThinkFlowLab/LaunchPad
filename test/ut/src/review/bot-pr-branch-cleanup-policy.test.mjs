// Unit tests for #1424 Bot PR remote temporary branch cleanup policy, schema migration,
// index usage, state-machine transitions, ref encoding, and active-task / open-PR guards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../../../../dist/storage/database.js';
import { openStore, pgPlan, seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import { BOT_PR_CLOSED_BRANCH_RETENTION_MS, computeBotPrBranchCleanupPlan, encodeGitRefPath, findActiveTasksBoundToBranch, hasOtherOpenLocalBotPrOnBranch } from '../../../../dist/review/bot-pr-branch-cleanup.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

async function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bot-pr-branch-cleanup-ut-'));
  const dbPath = join(dir, 'control.sqlite');
  const store = await openStore(dbPath, randomBytes(32));
  t.after(() => {
    try { store.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, dbPath };
}

test('computeBotPrBranchCleanupPlan handles merged immediate, unmerged 48h retention, reopen cancel, idempotency, and re-close', () => {
  assert.equal(BOT_PR_CLOSED_BRANCH_RETENTION_MS, 2 * DAY);

  const t0 = Date.parse('2026-11-28T00:00:00.000Z');
  const t0Iso = new Date(t0).toISOString();

  // 1. Merged PR schedules immediate deletion.
  const mergedPlan = computeBotPrBranchCleanupPlan(
    { state: 'open', merged: 0, branch_cleanup_status: null },
    'closed',
    { state: 'closed', merged: true, merged_at: '2026-11-27T23:59:50.000Z', closed_at: '2026-11-27T23:59:50.000Z' },
    t0Iso,
    t0,
  );
  assert.deepEqual(mergedPlan, {
    merged: 1,
    closedAt: '2026-11-27T23:59:50.000Z',
    branchDeleteDueAt: t0,
    branchCleanupStatus: 'pending',
    branchCleanupReason: 'merged',
    branchCleanupAt: null,
    branchCleanupAttempts: 0,
    cancelledPending: false,
  });

  // 2. Unmerged closed PR schedules deletion at closed_at + 48h.
  const closedAt = '2026-11-27T12:00:00.000Z';
  const unmergedPlan = computeBotPrBranchCleanupPlan(
    { state: 'open', merged: 0, branch_cleanup_status: null },
    'closed',
    { state: 'closed', merged: false, closed_at: closedAt },
    t0Iso,
    t0,
  );
  assert.deepEqual(unmergedPlan, {
    merged: 0,
    closedAt,
    branchDeleteDueAt: Date.parse(closedAt) + 48 * HOUR,
    branchCleanupStatus: 'pending',
    branchCleanupReason: 'closed_retention_wait',
    branchCleanupAt: null,
    branchCleanupAttempts: 0,
    cancelledPending: false,
  });

  // 3. Reopening a pending closed PR clears schedule and flags cancelledPending.
  const reopenedPlan = computeBotPrBranchCleanupPlan(
    {
      state: 'closed',
      merged: 0,
      closed_at: closedAt,
      branch_delete_due_at: Date.parse(closedAt) + 48 * HOUR,
      branch_cleanup_status: 'pending',
      branch_cleanup_reason: 'closed_retention_wait',
      branch_cleanup_attempts: 2,
    },
    'open',
    { state: 'open' },
    new Date(t0 + HOUR).toISOString(),
    t0 + HOUR,
  );
  assert.deepEqual(reopenedPlan, {
    merged: 0,
    closedAt: null,
    branchDeleteDueAt: null,
    branchCleanupStatus: null,
    branchCleanupReason: null,
    branchCleanupAt: null,
    branchCleanupAttempts: 0,
    cancelledPending: true,
  });

  // 4. Duplicate sync on a pending PR with active backoff preserves retry schedule & attempt counter.
  const backoffDue = t0 + 15 * 60_000;
  const dupBackoff = computeBotPrBranchCleanupPlan(
    {
      state: 'closed',
      merged: 1,
      closed_at: t0Iso,
      branch_delete_due_at: backoffDue,
      branch_cleanup_status: 'pending',
      branch_cleanup_reason: 'github_unavailable',
      branch_cleanup_at: t0Iso,
      branch_cleanup_attempts: 3,
    },
    'closed',
    { state: 'closed', merged: true, closed_at: t0Iso },
    new Date(t0 + 1000).toISOString(),
    t0 + 1000,
  );
  assert.equal(dupBackoff.branchDeleteDueAt, backoffDue);
  assert.equal(dupBackoff.branchCleanupAttempts, 3);
  assert.equal(dupBackoff.branchCleanupReason, 'github_unavailable');

  // 5. Duplicate sync on an already-terminal cleanup state never resets back to pending.
  for (const terminal of ['deleted', 'already_deleted', 'skipped', 'blocked']) {
    const keepTerminal = computeBotPrBranchCleanupPlan(
      {
        state: 'closed',
        merged: 1,
        closed_at: t0Iso,
        branch_delete_due_at: null,
        branch_cleanup_status: terminal,
        branch_cleanup_reason: 'done_reason',
        branch_cleanup_at: t0Iso,
        branch_cleanup_attempts: 0,
      },
      'closed',
      { state: 'closed', merged: true, closed_at: t0Iso },
      new Date(t0 + HOUR).toISOString(),
      t0 + HOUR,
    );
    assert.equal(keepTerminal.branchCleanupStatus, terminal);
    assert.equal(keepTerminal.branchDeleteDueAt, null);
    assert.equal(keepTerminal.branchCleanupReason, 'done_reason');
  }

  // 6. Partial closed payload without `merged` preserves previously known `merged=1`.
  const partialMerged = computeBotPrBranchCleanupPlan(
    {
      state: 'closed',
      merged: 1,
      closed_at: t0Iso,
      branch_delete_due_at: t0,
      branch_cleanup_status: 'pending',
      branch_cleanup_reason: 'merged',
      branch_cleanup_attempts: 0,
    },
    'closed',
    { state: 'closed' },
    new Date(t0 + 5000).toISOString(),
    t0 + 5000,
  );
  assert.equal(partialMerged.merged, 1);

  // 7. Re-closed PR with a strictly newer closed_at (e.g. missed reopen webhook) starts a fresh 48h window.
  const t2 = t0 + 5 * DAY;
  const t2Iso = new Date(t2).toISOString();
  const reclosed = computeBotPrBranchCleanupPlan(
    {
      state: 'closed',
      merged: 0,
      closed_at: closedAt,
      branch_delete_due_at: null,
      branch_cleanup_status: 'skipped',
      branch_cleanup_reason: 'head_sha_changed',
      branch_cleanup_at: t0Iso,
      branch_cleanup_attempts: 0,
    },
    'closed',
    { state: 'closed', merged: false, closed_at: t2Iso },
    t2Iso,
    t2,
  );
  assert.equal(reclosed.branchCleanupStatus, 'pending');
  assert.equal(reclosed.closedAt, t2Iso);
  assert.equal(reclosed.branchDeleteDueAt, t2 + 48 * HOUR);
});

test('encodeGitRefPath preserves slash separators while percent-encoding segment characters', () => {
  assert.equal(encodeGitRefPath('bot/issue-42'), 'bot/issue-42');
  assert.equal(encodeGitRefPath('bot/issue-42/fix-1'), 'bot/issue-42/fix-1');
  assert.equal(encodeGitRefPath('bot/issue#42/a b'), 'bot/issue%2342/a%20b');
});

test('findActiveTasksBoundToBranch and hasOtherOpenLocalBotPrOnBranch isolate active bindings from terminal records', async t => {
  const { store } = await tempStore(t);
  const now = '2026-11-28T00:00:00.000Z';
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc','A','bot_account','{}',?)", now);
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','fixture/r','10','acc')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('202','fixture/other','10','acc')");

  const owned = { repository_id: '101', number: 88, branch: 'bot/issue-42', source_task_id: 't-src' };

  const addTask = async (id, repo, kind, status, objectNumber, input) => {
    await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,input,created_at,updated_at) VALUES(?,?,?,?,?,'" + (objectNumber ?? '') + "',?,?,?)",
      id,
      repo,
      kind,
      status,
      id,
      typeof input === 'string' ? input : JSON.stringify(input ?? {}),
      now,
      now,
    );
    if (objectNumber == null) await seed(store, 'UPDATE tasks SET object_number=NULL WHERE id=?', id);
    else await seed(store, 'UPDATE tasks SET object_number=? WHERE id=?', objectNumber, id);
  };

  // Terminal tasks + corrupt JSON task + other-repo active task must NOT block cleanup.
  await addTask('t-src', '101', 'task.request', 'pr_opened', 42, { target: { type: 'issue', number: 42 } });
  await addTask('t-done', '101', 'task.request', 'completed', 88, { target: { type: 'pr', number: 88 } });
  await addTask('t-failed', '101', 'task.request', 'failed', 88, { branch: 'bot/issue-42' });
  await addTask('t-cancelled', '101', 'development.pr', 'cancelled', 88, { branch: 'bot/issue-42' });
  await addTask('t-corrupt', '101', 'task.request', 'running', null, '{bad-json');
  await addTask('t-other-repo', '202', 'task.request', 'running', 88, { branch: 'bot/issue-42' });
  assert.deepEqual(await findActiveTasksBoundToBranch(store, '101', 88, 'bot/issue-42', owned), []);

  // Each active binding mechanism independently blocks cleanup.
  await addTask('t-branch-input', '101', 'task.request', 'queued', null, { target: { type: 'branch', ref: 'bot/issue-42' } });
  assert.deepEqual((await findActiveTasksBoundToBranch(store, '101', 88, 'bot/issue-42', owned)).map(r => r.id), ['t-branch-input']);
  await seed(store, "UPDATE tasks SET status='completed' WHERE id='t-branch-input'");

  await addTask('t-bot-branch-owner', '101', 'task.request', 'waiting_environment', null, {});
  await seed(store, "INSERT INTO bot_branches VALUES('101','bot/issue-42','t-bot-branch-owner')");
  assert.deepEqual((await findActiveTasksBoundToBranch(store, '101', 88, 'bot/issue-42', owned)).map(r => r.id), ['t-bot-branch-owner']);
  await seed(store, "UPDATE tasks SET status='cancelled' WHERE id='t-bot-branch-owner'");

  await addTask('t-cand', '101', 'task.request', 'paused', null, {});
  await seed(store, "INSERT INTO development_candidates VALUES('t-cand',?)", JSON.stringify({ branch: 'bot/issue-42' }));
  assert.deepEqual((await findActiveTasksBoundToBranch(store, '101', 88, 'bot/issue-42', owned)).map(r => r.id), ['t-cand']);
  await seed(store, "UPDATE tasks SET status='superseded' WHERE id='t-cand'");

  await addTask('t-pr-target', '101', 'task.request', 'running', 88, { target: { type: 'pr', number: 88 } });
  assert.deepEqual((await findActiveTasksBoundToBranch(store, '101', 88, 'bot/issue-42', owned)).map(r => r.id), ['t-pr-target']);
  await seed(store, "UPDATE tasks SET status='succeeded' WHERE id='t-pr-target'");

  await seed(store, "UPDATE tasks SET status='implementing' WHERE id='t-src'");
  assert.deepEqual((await findActiveTasksBoundToBranch(store, '101', 88, 'bot/issue-42', owned)).map(r => r.id), ['t-src']);

  // Local other open bot PR check: blocks both shared head branch AND stacked open PR whose base_ref is this branch.
  await seed(store, "INSERT INTO bot_pull_requests VALUES('101',88,'5088','999','101','bot/issue-42',?,'t-src',0)", 'a'.repeat(40));
  await seed(store, "INSERT INTO bot_pull_requests VALUES('101',89,'5089','999','101','bot/issue-42',?,'t-src',0)", 'a'.repeat(40));
  await seed(store, "INSERT INTO bot_pull_requests VALUES('101',90,'5090','999','101','bot/stacked-90',?,'t-src',0)", 'b'.repeat(40));
  await seed(store, "INSERT INTO bot_pr_states(repository_id,number,state,draft,base_ref,updated_at) VALUES('101',88,'closed',0,'main',?)", now);
  await seed(store, "INSERT INTO bot_pr_states(repository_id,number,state,draft,base_ref,updated_at) VALUES('101',89,'closed',0,'main',?)", now);
  await seed(store, "INSERT INTO bot_pr_states(repository_id,number,state,draft,base_ref,updated_at) VALUES('101',90,'closed',0,'bot/issue-42',?)", now);
  assert.equal(await hasOtherOpenLocalBotPrOnBranch(store, '101', 'bot/issue-42', 88), false);
  await seed(store, "UPDATE bot_pr_states SET state='open' WHERE repository_id='101' AND number=89");
  assert.equal(await hasOtherOpenLocalBotPrOnBranch(store, '101', 'bot/issue-42', 88), true);
  await seed(store, "UPDATE bot_pr_states SET state='closed' WHERE repository_id='101' AND number=89");
  await seed(store, "UPDATE bot_pr_states SET state='open' WHERE repository_id='101' AND number=90");
  assert.equal(await hasOtherOpenLocalBotPrOnBranch(store, '101', 'bot/issue-42', 88), true);
});
