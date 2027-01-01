import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  defaultTaskBotBranch,
  normalizeGitBranchRef,
  resolveTaskBaseBranch,
  resolveTaskBotBranch,
  resolveTaskOwnedBotBranch,
  validateBotBranchName,
} from '../../../../dist/github/git-push.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

async function makeStore(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','2026-01-01')");
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/repo','1','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,development_enabled,capability_ceiling) VALUES('101',1,1,'develop')");
  return store;
}

test('normalizeGitBranchRef, resolveTaskOwnedBotBranch, and resolveTaskBaseBranch separate target merge base from owned bot head branch', () => {
  assert.equal(normalizeGitBranchRef('refs/heads/bot/issue-411'), 'bot/issue-411');
  assert.equal(normalizeGitBranchRef('refs/tags/v1.0.0'), null);
  assert.equal(normalizeGitBranchRef('a'.repeat(40)), null);

  // Normal issue task targeting non-default release branch keeps release/v2 as base_branch.
  const releaseIssue = {
    target: { type: 'issue', number: 10, ref: 'refs/heads/release/v2' },
    base_branch: 'release/v2',
    default_branch: 'main',
  };
  assert.equal(resolveTaskOwnedBotBranch(releaseIssue, 'main'), null);
  assert.equal(resolveTaskBaseBranch(releaseIssue, { defaultBranch: 'main' }), 'release/v2');

  // Legacy/polluted input where existing bot PR head branch was written into base_branch / target_meta.base_ref.
  const pollutedBotPr = {
    target: { type: 'issue', number: 411, ref: 'bot/issue-411' },
    target_meta: { type: 'issue', number: 411, base_ref: 'bot/issue-411' },
    base_branch: 'bot/issue-411',
    default_branch: 'main',
    bot_pr: { number: 55, draft: true, head: { ref: 'bot/issue-411' }, base: { ref: 'release/v2' } },
  };
  assert.equal(resolveTaskOwnedBotBranch(pollutedBotPr, 'main'), 'bot/issue-411');
  assert.equal(resolveTaskBaseBranch(pollutedBotPr, { defaultBranch: 'main' }), 'release/v2');
  assert.equal(defaultTaskBotBranch({ id: 't-1', kind: 'task.request' }, pollutedBotPr, 'main'), 'bot/issue-411');

  // Branch target pointing at bot/issue-411 without bot_pr recovers policyBase or defaultBranch as target merge base.
  const branchTarget = {
    target: { type: 'branch', ref: 'bot/issue-411' },
    base_branch: 'bot/issue-411',
    default_branch: 'main',
  };
  assert.equal(resolveTaskOwnedBotBranch(branchTarget, 'main', 'develop'), 'bot/issue-411');
  assert.equal(resolveTaskBaseBranch(branchTarget, { defaultBranch: 'main', policyBase: 'develop' }), 'develop');
  assert.equal(resolveTaskBaseBranch(branchTarget, { defaultBranch: 'main' }), 'main');

  // A protected base branch literally configured under bot/* is NEVER treated as an owned bot head branch.
  const protectedBotPolicy = {
    target: { type: 'branch', ref: 'bot/release' },
    base_branch: 'bot/release',
    default_branch: 'main',
  };
  assert.equal(resolveTaskOwnedBotBranch(protectedBotPolicy, 'main', 'bot/release'), null);
  assert.equal(resolveTaskBaseBranch(protectedBotPolicy, { defaultBranch: 'main', policyBase: 'bot/release' }), 'bot/release');
  assert.match(validateBotBranchName('bot/release', 'main', 'bot/release') || '', /protected\/base branch/);

  // A branch explicitly marked as non_bot_branch is never treated as an owned bot branch.
  const nonBotMarked = {
    target: { type: 'branch', ref: 'bot/alice-pr' },
    non_bot_branch: 'bot/alice-pr',
    base_branch: 'bot/alice-pr',
    default_branch: 'main',
  };
  assert.equal(resolveTaskOwnedBotBranch(nonBotMarked, 'main'), null);
  assert.equal(resolveTaskBaseBranch(nonBotMarked, { defaultBranch: 'main' }), 'bot/alice-pr');
});

test('resolveTaskBotBranch allows pushing to continued open/draft bot PR branch while rejecting protected base branches and unowned bot branches', async t => {
  const store = await makeStore(t);
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number) VALUES('orig-411','101','task.request','pr_opened','orig',411)");
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number) VALUES('follow-411','101','task.request','running','follow',411)");
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number) VALUES('other-99','101','task.request','running','other',99)");
  await seed(store, "INSERT INTO bot_branches(repository_id,branch,task_id) VALUES('101','bot/issue-411','orig-411')");
  await seed(store, "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',55,'5500','999','101','bot/issue-411',?,'orig-411',0)", 'a'.repeat(40));
  await seed(store, "INSERT INTO bot_pr_states(repository_id,number,state,draft,base_ref,base_sha,head_sha,updated_at) VALUES('101',55,'open',1,'release/v2',?,?,'now')", 'b'.repeat(40), 'a'.repeat(40));

  const followTask = copyGet(store, "SELECT * FROM tasks WHERE id='follow-411'");
  const otherTask = copyGet(store, "SELECT * FROM tasks WHERE id='other-99'");

  // 1. Polluted baseBranch === 'bot/issue-411' on a task continuing bot/issue-411 recovers PR #55 and baseBranch 'release/v2'.
  const continued = await resolveTaskBotBranch(
    store,
    followTask,
    { target: { type: 'branch', ref: 'bot/issue-411' }, base_branch: 'bot/issue-411', default_branch: 'main' },
    'bot/issue-411',
    'main',
    'bot/issue-411',
  );
  assert.equal(continued.ok, true, JSON.stringify(continued));
  assert.equal(continued.branch, 'bot/issue-411');
  assert.equal(continued.baseBranch, 'release/v2');
  assert.equal(continued.ownerTaskId, 'orig-411');
  assert.equal(Number(continued.existingPr?.number), 55);

  // 2. Pushing to a different branch while attached to bot/issue-411 is still refused.
  const wrongBranch = await resolveTaskBotBranch(
    store,
    followTask,
    { target: { type: 'branch', ref: 'bot/issue-411' }, base_branch: 'release/v2', default_branch: 'main' },
    'bot/issue-411-other',
    'main',
    'release/v2',
  );
  assert.equal(wrongBranch.ok, false);
  assert.equal(wrongBranch.error, 'branch_not_owned');

  // 3. Pushing directly to default branch or PR target base branch is strictly refused.
  for (const forbidden of ['main', 'release/v2', 'feature/direct']) {
    const res = await resolveTaskBotBranch(store, followTask, { base_branch: 'release/v2' }, forbidden, 'main', 'release/v2');
    assert.equal(res.ok, false, forbidden);
    assert.equal(res.error, 'branch_not_owned', forbidden);
  }

  // 4. An unrelated task that did NOT target bot/issue-411 cannot hijack another task's open bot PR branch.
  const hijack = await resolveTaskBotBranch(
    store,
    otherTask,
    { target: { type: 'issue', number: 99 }, base_branch: 'main', default_branch: 'main' },
    'bot/issue-411',
    'main',
    'main',
  );
  assert.equal(hijack.ok, false);
  assert.equal(hijack.error, 'branch_not_owned');
  assert.match(hijack.detail, /owned by another task/);

  // 5. If policies.base_branch is itself a bot/* name, direct pushes to it remain strictly refused.
  await seed(store, "UPDATE policies SET base_branch='bot/protected-base' WHERE repository_id='101'");
  const protectedPush = await resolveTaskBotBranch(
    store,
    followTask,
    { target: { type: 'branch', ref: 'bot/protected-base' }, base_branch: 'bot/protected-base', default_branch: 'main' },
    'bot/protected-base',
    'main',
    'bot/protected-base',
  );
  assert.equal(protectedPush.ok, false);
  assert.equal(protectedPush.error, 'branch_not_owned');
  assert.match(protectedPush.detail, /protected\/base branch/);
});


test('a continuation stage task gets its own deterministic stage branch and never adopts the older partial PR', async t => {
  const store = await makeStore(t);
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number) VALUES('old-stage','101','task.request','pr_opened','old',411)");
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number) VALUES('new-stage','101','task.request','queued','new',411)");
  await seed(store, "INSERT INTO bot_branches(repository_id,branch,task_id) VALUES('101','bot/issue-411','old-stage')");
  await seed(store, "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',55,'5500','999','101','bot/issue-411',?,'old-stage',0)", 'a'.repeat(40));
  await seed(store, "INSERT INTO bot_pr_states(repository_id,number,state,draft,base_ref,base_sha,head_sha,updated_at) VALUES('101',55,'open',0,'main',?,?,'now')", 'b'.repeat(40), 'a'.repeat(40));
  const newTask = copyGet(store, "SELECT * FROM tasks WHERE id='new-stage'");
  const input = { target: { type: 'issue', number: 411 }, default_branch: 'main', delivery_continuation: { issue_number: 411, trigger: 'partial_pr_opened', stage: 2, previous_pr: { number: 55 } } };
  assert.equal(defaultTaskBotBranch(newTask, input, 'main'), 'bot/issue-411-stage-2');
  const resolved = await resolveTaskBotBranch(store, newTask, input, undefined, 'main', 'main');
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  assert.equal(resolved.branch, 'bot/issue-411-stage-2');
  assert.equal(resolved.existingPr, null, 'stage 2 must not adopt the earlier partial PR on bot/issue-411');
  assert.equal(resolved.ownerTaskId, 'new-stage');
  assert.equal(defaultTaskBotBranch(newTask, { ...input, base_branch: 'release/v2' }, 'main'), 'bot/issue-411-stage-2-release-v2');
});
