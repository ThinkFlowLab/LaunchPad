import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { updateTrigger } from '../../../../dist/review/queue.js';
import {
  isEmptyApprovedPullRequestReview,
  querySameHeadBotReviewBlocking,
  querySameHeadBotReviewStatus,
  refreshPrBlockingFacts,
} from '../../../../dist/review/blocking-state.js';
import { setGrant } from '../../../../dist/tasks/grants.js';

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

async function createStore(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 9));
  t.after(() => store.close());
  await seed(
    store,
    "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-1','fixture-app','github_app','42',?,'2026-12-26T00:00:00.000Z')",
    store.secrets.seal({ token: 'ghs_fixture' }, 'account:acc-1'),
  );
  await seed(store, "INSERT INTO repositories VALUES('101','acme/demo','10','acc-1')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling) VALUES('101',1,'comment')");
  return store;
}

async function seedReviewTask(store, {
  id,
  prNumber = 7,
  headSha = HEAD_A,
  status = 'succeeded',
  result = null,
  input = null,
  createdAt = '2026-12-26T01:00:00.000Z',
  updatedAt = createdAt,
}) {
  const payload = input ?? { generic: true, intent: 'review', target: { type: 'pr', number: prNumber, ref: headSha } };
  await seed(
    store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,head_sha,created_at,updated_at)
     VALUES(?, '101', 'task.request', ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    status,
    `Review PR #${prNumber}`,
    JSON.stringify(payload),
    result ? JSON.stringify(result) : null,
    prNumber,
    headSha,
    createdAt,
    updatedAt,
  );
  await setGrant(store, { id, repository_id: '101' }, ['review'], 'role:manager', null);
}

test('updateTrigger admits empty-body human APPROVED only when allowEmptyApproval is enabled and keeps all other guards', () => {
  const pr = { number: 7, state: 'open', draft: false, head: { sha: HEAD_A }, user: { id: 5, login: 'author' } };
  const member = { type: 'User', login: 'reviewer', id: 6 };
  const emptyApproved = {
    action: 'submitted',
    sender: member,
    pull_request: pr,
    review: { id: 601, state: 'approved', body: '', author_association: 'MEMBER', html_url: 'https://github.invalid/pull/7#pullrequestreview-601' },
  };

  assert.equal(updateTrigger('pull_request_review', emptyApproved), null);
  const admitted = updateTrigger('pull_request_review', emptyApproved, false, { allowEmptyApproval: true });
  assert.ok(admitted);
  assert.equal(admitted.kind, 'review.pr');
  assert.equal(admitted.trigger.reason, 'review_submitted');
  assert.equal(admitted.trigger.state, 'approved');
  assert.equal(admitted.trigger.source.id, 601);

  // Uppercase APPROVED also accepted when enabled.
  assert.ok(updateTrigger('pull_request_review', {
    ...emptyApproved,
    review: { ...emptyApproved.review, state: 'APPROVED' },
  }, false, { allowEmptyApproval: true }));

  // Empty COMMENTED, otherBot, Bot sender, outsider, draft, and closed PR remain rejected.
  assert.equal(updateTrigger('pull_request_review', {
    ...emptyApproved,
    review: { ...emptyApproved.review, state: 'commented' },
  }, false, { allowEmptyApproval: true }), null);
  assert.equal(updateTrigger('pull_request_review', emptyApproved, true, { allowEmptyApproval: true }), null);
  assert.equal(updateTrigger('pull_request_review', {
    ...emptyApproved,
    sender: { type: 'Bot', login: 'helper[bot]', id: 77 },
  }, false, { allowEmptyApproval: true }), null);
  assert.equal(updateTrigger('pull_request_review', {
    ...emptyApproved,
    review: { ...emptyApproved.review, author_association: 'NONE' },
  }, false, { allowEmptyApproval: true }), null);
  assert.equal(updateTrigger('pull_request_review', {
    ...emptyApproved,
    pull_request: { ...pr, draft: true },
  }, false, { allowEmptyApproval: true }), null);
  assert.equal(updateTrigger('pull_request_review', {
    ...emptyApproved,
    pull_request: { ...pr, state: 'closed' },
  }, false, { allowEmptyApproval: true }), null);
});

test('isEmptyApprovedPullRequestReview detects only empty-body pull_request_review APPROVED events', () => {
  assert.equal(isEmptyApprovedPullRequestReview(
    { type: 'pull_request.updated' },
    { trigger: { reason: 'review_submitted', state: 'approved', body: '' }, review: { state: 'approved', body: '' } },
  ), true);
  assert.equal(isEmptyApprovedPullRequestReview(
    { type: 'pull_request.updated' },
    { trigger: { reason: 'review_submitted', state: 'APPROVED', body: '   ' }, review: { state: 'APPROVED', body: '  ' } },
  ), true);
  assert.equal(isEmptyApprovedPullRequestReview(
    { type: 'pull_request.updated' },
    { trigger: { reason: 'review_submitted', state: 'approved', body: 'LGTM with evidence checked' }, review: { state: 'approved', body: 'LGTM with evidence checked' } },
  ), false);
  assert.equal(isEmptyApprovedPullRequestReview(
    { type: 'pull_request.updated' },
    { trigger: { reason: 'review_submitted', state: 'changes_requested', body: '' }, review: { state: 'changes_requested', body: '' } },
  ), false);
  assert.equal(isEmptyApprovedPullRequestReview(
    { type: 'pull_request.updated' },
    { trigger: { reason: 'comment' }, comment: { body: '' } },
  ), false);
});

test('querySameHeadBotReviewBlocking detects active blocking deliveries, active round-2 continuations, veto-only blocks, and redacts secrets', async t => {
  const store = await createStore(t);
  await seed(
    store,
    "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m-1','101','http://127.0.0.1:9/v1','fixture',?,'2026-12-26T00:00:00.000Z')",
    store.secrets.seal({ value: 'sk-secret-token-429-value' }, 'model:m-1'),
  );

  // 1. Clean PR with no prior blocking review -> null.
  assert.equal(await querySameHeadBotReviewBlocking(store, '101', 7, HEAD_A), null);

  // 2. Round 1 blocking delivery with REQUEST_CHANGES + actionable findings (one needs_human, one with secret).
  const deliveryData = {
    reviewed_sha: HEAD_A,
    blocking: true,
    review_event: 'REQUEST_CHANGES',
    check_run: { id: 100, check_name: 'launchpad/code-review', conclusion: 'action_required' },
    review_delivery: {
      target: { type: 'pr', number: 7 },
      summary: 'Need runtime proof and owner confirmation.',
      findings: [
        {
          id: 'F1',
          title: 'Missing owner sign-off for sk-secret-token-429-value migration',
          body: 'Confirm rollout plan.',
          format: 'inline',
          actionable: true,
          severity: 'high',
          requires_human_decision: true,
          human_action: 'Maintainer please confirm.',
          path: 'src/migration.ts',
          comment_id: 701,
        },
        {
          id: 'F2',
          title: 'Attach test output for edge case',
          body: 'Please share verification log.',
          format: 'discussion',
          actionable: true,
          severity: 'medium',
          requires_human_decision: false,
        },
        {
          id: 'F3',
          title: 'Non-blocking informational note',
          body: 'FYI only.',
          format: 'discussion',
          actionable: false,
          severity: 'low',
          requires_human_decision: false,
        },
      ],
    },
    outputs: [{ id: 501, state: 'CHANGES_REQUESTED' }, { id: 801 }],
  };
  await seedReviewTask(store, { id: 'rev-1', headSha: HEAD_A, status: 'succeeded', result: deliveryData, createdAt: '2026-12-26T01:00:00.000Z' });
  await seed(
    store,
    `INSERT INTO task_history(task_id,type,actor,source_ref,caused_by,data,created_at)
     VALUES('rev-1','delivery','framework','task_history:1','[]',?,'2026-12-26T01:00:05.000Z')`,
    JSON.stringify(deliveryData),
  );
  await seed(
    store,
    `INSERT INTO github_effects(id,task_id,kind,request,state,response,marker)
     VALUES('eff-1','rev-1','review',?,'sent',?,'<!-- dept-bot:eff-1 -->')`,
    JSON.stringify({ commit_id: HEAD_A, event: 'REQUEST_CHANGES', body: 'blocked' }),
    JSON.stringify({ id: 501, state: 'CHANGES_REQUESTED' }),
  );

  const stateA = await querySameHeadBotReviewBlocking(store, '101', 7, HEAD_A);
  assert.ok(stateA);
  assert.equal(stateA.blocking, true);
  assert.equal(stateA.head_sha, HEAD_A);
  assert.equal(stateA.has_changes_requested, true);
  assert.equal(stateA.has_blocking_check_run, true);
  assert.equal(stateA.pending_blockers.length, 2);
  assert.equal(stateA.pending_blockers[0].needs_human, true);
  assert.equal(stateA.pending_blockers[0].severity, 'high');
  assert.equal(stateA.pending_blockers[0].path, 'src/migration.ts');
  assert.ok(!stateA.pending_blockers[0].title.includes('sk-secret-token-429-value'), 'secret must be redacted from pending_blockers');
  assert.equal(stateA.pending_blockers[1].needs_human, false);

  // 3. Old-head blocking state MUST NOT leak onto a newer commit HEAD_B.
  assert.equal(await querySameHeadBotReviewBlocking(store, '101', 7, HEAD_B), null);

  // 4. While Round 2 is queued/running (tasks.result cleared to NULL), Round 1's delivery history still reports blocking=true.
  await seed(store, "UPDATE tasks SET status='running', result=NULL, updated_at='2026-12-26T01:02:00.000Z' WHERE id='rev-1'");
  const stillBlocking = await querySameHeadBotReviewBlocking(store, '101', 7, HEAD_A);
  assert.equal(stillBlocking?.blocking, true);
  assert.equal(stillBlocking?.pending_blockers.length, 2);

  // 5. Round 2 passes cleanly on HEAD_A -> blocking clears to null even though Round 1's github_effects row stays in DB.
  const passData = {
    reviewed_sha: HEAD_A,
    blocking: false,
    review_event: 'COMMENT',
    check_run: { id: 100, check_name: 'launchpad/code-review', conclusion: 'success' },
    review_delivery: { target: { type: 'pr', number: 7 }, summary: 'Evidence verified; all clear.', findings: [], verdict: 'pass' },
    outputs: [{ id: 801 }],
  };
  await seed(store, "UPDATE tasks SET status='succeeded', result=?, updated_at='2026-12-26T01:05:00.000Z' WHERE id='rev-1'", JSON.stringify(passData));
  await seed(
    store,
    `INSERT INTO task_history(task_id,type,actor,source_ref,caused_by,data,created_at)
     VALUES('rev-1','delivery','framework','task_history:2','[]',?,'2026-12-26T01:05:00.000Z')`,
    JSON.stringify(passData),
  );
  assert.equal(await querySameHeadBotReviewBlocking(store, '101', 7, HEAD_A), null);

  // 6. Veto-only blocking review with 0 findings on PR #8 synthesizes human_decision / summary blocker.
  const vetoData = {
    reviewed_sha: HEAD_A,
    blocking: true,
    review_event: 'COMMENT',
    check_run: { id: 108, check_name: 'launchpad/code-review', conclusion: 'action_required' },
    review_delivery: {
      target: { type: 'pr', number: 8 },
      summary: 'Waiting for owner approval.',
      findings: [],
      verdict: 'veto',
      human_decision: { kind: 'approval', question: 'Confirm breaking API change is intentional' },
    },
  };
  await seedReviewTask(store, { id: 'rev-8', prNumber: 8, headSha: HEAD_A, status: 'succeeded', result: vetoData });
  const state8 = await querySameHeadBotReviewBlocking(store, '101', 8, HEAD_A);
  assert.ok(state8);
  assert.equal(state8.has_changes_requested, false);
  assert.equal(state8.has_blocking_check_run, true);
  assert.deepEqual(state8.pending_blockers, [
    { title: 'Confirm breaking API change is intentional', severity: 'high', needs_human: true },
  ]);

  // 7. Peer-attributed veto-only blocking review with 0 findings and no human_decision synthesizes summary blocker
  //    and remains blocking during round-2 fallback when tasks.result is cleared and previous_result carries verdict/blocking (#546).
  await seedReviewTask(store, {
    id: 'rev-8b',
    prNumber: 12,
    headSha: HEAD_A,
    status: 'queued',
    result: null,
    input: {
      generic: true,
      intent: 'review',
      round: 2,
      target: { type: 'pr', number: 12, ref: HEAD_A },
      previous_result: {
        round: 1,
        reviewed_sha: HEAD_A,
        finished_at: '2026-12-26T01:00:00.000Z',
        verdict: 'veto',
        blocking: true,
        summary: 'Holding launchpad/code-review for verified high-severity SQL injection raised by @peer.',
        findings: [],
        published: [],
      },
    },
  });
  const state12 = await querySameHeadBotReviewBlocking(store, '101', 12, HEAD_A);
  assert.ok(state12);
  assert.equal(state12.blocking, true);
  assert.equal(state12.has_blocking_check_run, true);
  assert.deepEqual(state12.pending_blockers, [
    {
      title: 'Holding launchpad/code-review for verified high-severity SQL injection raised by @peer.',
      severity: 'high',
      needs_human: false,
    },
  ]);
});

test('querySameHeadBotReviewBlocking respects human dismissal waivers (#389), post-waiver re-blocks, findings, commit_checks, and bot PR exclusions', async t => {
  const store = await createStore(t);

  // 1. Seed blocking delivery + open pr_ai_review_findings + blocking commit_check on PR #9 at T1.
  const blockingData = {
    reviewed_sha: HEAD_A,
    blocking: true,
    review_event: 'REQUEST_CHANGES',
    check_run: { id: 209, check_name: 'launchpad/code-review', conclusion: 'action_required' },
    review_delivery: {
      target: { type: 'pr', number: 9 },
      summary: 'Blocked pending confirmation.',
      findings: [{ id: 'F1', title: 'Confirm rollout window', actionable: true, severity: 'high', requires_human_decision: true, comment_id: 901 }],
    },
  };
  await seedReviewTask(store, { id: 'rev-9', prNumber: 9, headSha: HEAD_A, result: blockingData, createdAt: '2026-12-26T02:00:00.000Z' });
  await seed(
    store,
    `INSERT INTO task_history(task_id,type,actor,source_ref,caused_by,data,created_at)
     VALUES('rev-9','delivery','framework','task_history:9','[]',?,'2026-12-26T02:00:00.000Z')`,
    JSON.stringify(blockingData),
  );
  await seed(
    store,
    `INSERT INTO github_effects(id,task_id,kind,request,state,response,marker)
     VALUES('eff-9','rev-9','review',?,'sent',?,'<!-- dept-bot:eff-9 -->')`,
    JSON.stringify({ commit_id: HEAD_A, event: 'REQUEST_CHANGES' }),
    JSON.stringify({ id: 509, state: 'CHANGES_REQUESTED' }),
  );
  await store.pg.sql`
    INSERT INTO pr_ai_review_findings(id,repository_id,pr_number,task_id,head_sha,comment_id,finding_ref,format,actionable,severity,title,body_excerpt,created_at)
    VALUES('f-9','101',9,'rev-9',${HEAD_A},901,'comment:901','inline',1,'high','Confirm rollout window','Please confirm.','2026-12-26T02:00:00.000Z')
  `;
  await seed(
    store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,updated_at)
     VALUES('101',?,'check:launchpad/code-review','launchpad/code-review','completed','action_required','2026-12-26T02:00:01.000Z')`,
    HEAD_A,
  );

  assert.equal((await querySameHeadBotReviewBlocking(store, '101', 9, HEAD_A))?.blocking, true);

  // 2. Human dismiss waiver recorded at T2 >= T1 clears blocking state (even before check_run webhook updates commit_checks,
  //    and even if rev-9 later restarts Round 2 updating tasks.updated_at > T2 without publishing a new blocking delivery).
  await store.pg.sql`
    INSERT INTO pr_review_human_waivers(id,repository_id,pr_number,head_sha,review_id,delivery_id,actor_login,actor_github_id,dismissed_by_author,reason,created_at)
    VALUES('w-9','101',9,${HEAD_A},509,'del-w9','maintainer','42',false,'Accepted risk','2026-12-26T02:05:00.000Z')
  `;
  await seed(store, "UPDATE tasks SET status='running', result=NULL, updated_at='2026-12-26T02:06:00.000Z' WHERE id='rev-9'");
  assert.equal(await querySameHeadBotReviewBlocking(store, '101', 9, HEAD_A), null);

  // 3. A brand-new blocking delivery strictly AFTER T2 re-enables blocking state on HEAD_A.
  const reblockData = {
    reviewed_sha: HEAD_A,
    blocking: true,
    review_event: 'REQUEST_CHANGES',
    check_run: { id: 209, check_name: 'launchpad/code-review', conclusion: 'action_required' },
    review_delivery: {
      target: { type: 'pr', number: 9 },
      summary: 'New blocker found.',
      findings: [{ id: 'F2', title: 'Race condition in cleanup', actionable: true, severity: 'high', requires_human_decision: false }],
    },
  };
  await seed(
    store,
    `INSERT INTO task_history(task_id,type,actor,source_ref,caused_by,data,created_at)
     VALUES('rev-9','delivery','framework','task_history:9b','[]',?,'2026-12-26T02:10:00.000Z')`,
    JSON.stringify(reblockData),
  );
  const reblocked = await querySameHeadBotReviewBlocking(store, '101', 9, HEAD_A);
  assert.equal(reblocked?.blocking, true);
  assert.equal(reblocked?.pending_blockers[0]?.title, 'Race condition in cleanup');

  // 4. launchpad/approval-gate failure alone MUST NOT count as bot code-review blocking.
  await seed(
    store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,updated_at)
     VALUES('101',?,'check:launchpad/approval-gate','launchpad/approval-gate','completed','failure','2026-12-26T03:00:00.000Z')`,
    HEAD_B,
  );
  assert.equal(await querySameHeadBotReviewBlocking(store, '101', 10, HEAD_B), null);

  // 5. launchpad/code-review failure in commit_checks alone DOES report blocking.
  await seed(
    store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,updated_at)
     VALUES('101',?,'check:launchpad/code-review','launchpad/code-review','completed','failure','2026-12-26T03:00:00.000Z')`,
    HEAD_B,
  );
  const checkOnly = await querySameHeadBotReviewBlocking(store, '101', 10, HEAD_B);
  assert.equal(checkOnly?.blocking, true);
  assert.equal(checkOnly?.has_blocking_check_run, true);
  assert.equal(checkOnly?.has_changes_requested, false);

  // 6. Bot-owned PR is always excluded.
  await seed(store, "INSERT INTO bot_pull_requests VALUES('101',10,'1010','999','101','bot/issue-1',?,'src-10',0)", HEAD_B);
  assert.equal(await querySameHeadBotReviewBlocking(store, '101', 10, HEAD_B), null);

  // 7. refreshPrBlockingFacts strips stale bot_review_blocking when blocking state was cleared on a fresh commit.
  const HEAD_C = 'c'.repeat(40);
  const staleFacts = {
    bot_pull_request: false,
    object: { number: 11, head: HEAD_C },
    bot_review_blocking: { blocking: true, head_sha: HEAD_C, has_changes_requested: true, has_blocking_check_run: true, pending_blockers: [] },
  };
  const refreshed = await refreshPrBlockingFacts(
    store,
    { repository_id: '101', type: 'pull_request.updated', object_type: 'pr', object_number: 11 },
    staleFacts,
  );
  assert.equal('bot_review_blocking' in refreshed, false);
  assert.equal('bot_review_passed' in refreshed, false);
});

test('querySameHeadBotReviewStatus distinguishes unreviewed, passed (review/waiver/check_run), blocking, and head transitions without false positives (#510)', async t => {
  const store = await createStore(t);
  const HEAD_C = 'c'.repeat(40);
  const HEAD_D = 'd'.repeat(40);

  // 1. Unreviewed head -> neither blocking nor passed.
  assert.deepEqual(await querySameHeadBotReviewStatus(store, '101', 20, HEAD_A), { blocking: null, passed: null });

  // 2. Non-review submit_report or failed publication (ok: false) MUST NOT mark head as passed.
  await seedReviewTask(store, {
    id: 'rep-20',
    prNumber: 20,
    headSha: HEAD_A,
    status: 'succeeded',
    result: { delivery: 'report', summary: 'Read-only log analysis completed.' },
    createdAt: '2026-12-26T04:00:00.000Z',
  });
  assert.deepEqual(await querySameHeadBotReviewStatus(store, '101', 20, HEAD_A), { blocking: null, passed: null });

  await seedReviewTask(store, {
    id: 'fail-pub-20',
    prNumber: 20,
    headSha: HEAD_A,
    status: 'succeeded',
    result: { ok: false, reviewed_sha: HEAD_A, blocking: false },
    createdAt: '2026-12-26T04:01:00.000Z',
  });
  assert.deepEqual(await querySameHeadBotReviewStatus(store, '101', 20, HEAD_A), { blocking: null, passed: null });

  // 3. Passing launchpad/approval-gate or unrelated custom launchpad/* checks alone MUST NOT mark code review as passed.
  await seed(
    store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,updated_at)
     VALUES('101',?,'check:launchpad/approval-gate','launchpad/approval-gate','completed','success','2026-12-26T04:02:00.000Z')`,
    HEAD_A,
  );
  await seed(
    store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,updated_at)
     VALUES('101',?,'check:launchpad/custom-check','launchpad/custom-check','completed','success','2026-12-26T04:02:30.000Z')`,
    HEAD_A,
  );
  assert.deepEqual(await querySameHeadBotReviewStatus(store, '101', 20, HEAD_A), { blocking: null, passed: null });

  // 4. Clean non-blocking review delivery on HEAD_A marks passed via 'review' (even when check_run was skipped).
  const passNoCheck = {
    ok: true,
    reviewed_sha: HEAD_A,
    blocking: false,
    review_event: 'COMMENT',
    check_run: { skipped: true },
    review_delivery: { target: { type: 'pr', number: 20 }, summary: 'Looks solid.', findings: [], verdict: 'pass' },
  };
  await seedReviewTask(store, {
    id: 'rev-20',
    prNumber: 20,
    headSha: HEAD_A,
    status: 'succeeded',
    result: passNoCheck,
    createdAt: '2026-12-26T04:05:00.000Z',
  });
  await seed(
    store,
    `INSERT INTO task_history(task_id,type,actor,source_ref,caused_by,data,created_at)
     VALUES('rev-20','delivery','framework','task_history:20','[]',?,'2026-12-26T04:05:05.000Z')`,
    JSON.stringify(passNoCheck),
  );
  assert.deepEqual(await querySameHeadBotReviewStatus(store, '101', 20, HEAD_A), {
    blocking: null,
    passed: { passed: true, head_sha: HEAD_A, via: 'review', has_passing_check_run: false },
  });

  // 5. Same-head passed status stays intact while a follow-up round is running (tasks.result cleared),
  //    and NEVER leaks onto a newer commit HEAD_B.
  await seed(store, "UPDATE tasks SET status='running', result=NULL, updated_at='2026-12-26T04:06:00.000Z' WHERE id='rev-20'");
  assert.deepEqual(await querySameHeadBotReviewStatus(store, '101', 20, HEAD_A), {
    blocking: null,
    passed: { passed: true, head_sha: HEAD_A, via: 'review', has_passing_check_run: false },
  });
  assert.deepEqual(await querySameHeadBotReviewStatus(store, '101', 20, HEAD_B), { blocking: null, passed: null });

  // 6. Passing launchpad/code-review check_run in commit_checks alone marks passed via 'check_run'.
  await seed(
    store,
    `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,updated_at)
     VALUES('101',?,'check:launchpad/code-review','launchpad/code-review','completed','success','2026-12-26T04:10:00.000Z')`,
    HEAD_B,
  );
  assert.deepEqual(await querySameHeadBotReviewStatus(store, '101', 21, HEAD_B), {
    blocking: null,
    passed: { passed: true, head_sha: HEAD_B, via: 'check_run', has_passing_check_run: true },
  });

  // 7. Human dismissal waiver (#389) clears blocking and marks head as passed via 'waiver'.
  const block22 = {
    ok: true,
    reviewed_sha: HEAD_C,
    blocking: true,
    review_event: 'REQUEST_CHANGES',
    check_run: { id: 322, check_name: 'launchpad/code-review', conclusion: 'action_required' },
    review_delivery: {
      target: { type: 'pr', number: 22 },
      summary: 'Need confirmation.',
      findings: [{ id: 'F1', title: 'Confirm rollout', actionable: true, severity: 'high', requires_human_decision: true }],
    },
  };
  await seedReviewTask(store, { id: 'rev-22', prNumber: 22, headSha: HEAD_C, result: block22, createdAt: '2026-12-26T05:00:00.000Z' });
  await seed(
    store,
    `INSERT INTO task_history(task_id,type,actor,source_ref,caused_by,data,created_at)
     VALUES('rev-22','delivery','framework','task_history:22','[]',?,'2026-12-26T05:00:00.000Z')`,
    JSON.stringify(block22),
  );
  const blocked22 = await querySameHeadBotReviewStatus(store, '101', 22, HEAD_C);
  assert.equal(blocked22.blocking?.blocking, true);
  assert.equal(blocked22.passed, null);

  await store.pg.sql`
    INSERT INTO pr_review_human_waivers(id,repository_id,pr_number,head_sha,review_id,delivery_id,actor_login,actor_github_id,dismissed_by_author,reason,created_at)
    VALUES('w-22','101',22,${HEAD_C},622,'del-w22','maintainer','42',false,'Accepted risk','2026-12-26T05:05:00.000Z')
  `;
  const waived22 = await querySameHeadBotReviewStatus(store, '101', 22, HEAD_C);
  assert.equal(waived22.blocking, null);
  assert.deepEqual(waived22.passed, { passed: true, head_sha: HEAD_C, via: 'waiver', has_passing_check_run: false });

  // 8. refreshPrBlockingFacts transitions cleanly between blocking -> passed -> blocking -> unreviewed.
  const event22 = { repository_id: '101', type: 'pull_request.updated', object_type: 'pr', object_number: 22 };
  const refreshedToPassed = await refreshPrBlockingFacts(store, event22, {
    bot_pull_request: false,
    object: { number: 22, head: HEAD_C },
    bot_review_blocking: blocked22.blocking,
  });
  assert.equal('bot_review_blocking' in refreshedToPassed, false);
  assert.deepEqual(refreshedToPassed.bot_review_passed, { passed: true, head_sha: HEAD_C, via: 'waiver', has_passing_check_run: false });

  // A new blocking delivery after waiver flips facts back to bot_review_blocking and strips bot_review_passed.
  await seed(
    store,
    `INSERT INTO task_history(task_id,type,actor,source_ref,caused_by,data,created_at)
     VALUES('rev-22','delivery','framework','task_history:22b','[]',?,'2026-12-26T05:10:00.000Z')`,
    JSON.stringify(block22),
  );
  const refreshedBackToBlocking = await refreshPrBlockingFacts(store, event22, refreshedToPassed);
  assert.equal('bot_review_passed' in refreshedBackToBlocking, false);
  assert.equal(refreshedBackToBlocking.bot_review_blocking?.blocking, true);

  // Moving to an unreviewed head HEAD_D strips stale bot_review_passed / bot_review_blocking.
  const refreshedUnreviewed = await refreshPrBlockingFacts(store, event22, {
    bot_pull_request: false,
    object: { number: 22, head: HEAD_D },
    bot_review_passed: { passed: true, head_sha: HEAD_C, via: 'review', has_passing_check_run: true },
  });
  assert.equal('bot_review_passed' in refreshedUnreviewed, false);
  assert.equal('bot_review_blocking' in refreshedUnreviewed, false);

  // 9. Bot-owned PR never reports bot_review_passed either.
  await seed(store, "INSERT INTO bot_pull_requests VALUES('101',21,'1021','999','101','bot/issue-21',?,'src-21',0)", HEAD_B);
  assert.deepEqual(await querySameHeadBotReviewStatus(store, '101', 21, HEAD_B), { blocking: null, passed: null });
});
