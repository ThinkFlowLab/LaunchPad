// #429: Same-head Bot blocking review awareness — injects `bot_review_blocking` into PR update facts,
// admits empty-body human APPROVED only when the current head_sha has an active Bot blocking review,
// deduplicates/merges consecutive approvals via review_id + standing rule continue_active + stale 0-LLM ignore,
// and coordinates end-to-end with #389 native Dismiss review and same-head pass re-reviews.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { configureDispatch, Dispatcher } from '../../../../dist/dispatch/worker.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { publishReviewDelivery } from '../../../../dist/review/publish-delivery.js';
import { postReviewTool, validateReviewDelivery } from '../../../../dist/review/post-review-input.js';
import { handleHumanReviewDismissal } from '../../../../dist/review/human-override.js';
import { querySameHeadBotReviewBlocking } from '../../../../dist/review/blocking-state.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { runTeam } from '../../../../dist/roles/team.js';
import { roleWorkspaces } from '../../../../dist/roles/workspace.js';
import { scriptedRoles } from '../../../fixtures/scripted-roles.mjs';
import '../../../fixtures/scripted-driver.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

configureDispatch(null);

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const author = { type: 'User', login: 'alice', id: 5 };
const maintainer = { type: 'User', login: 'bob', id: 6 };
const reviewer2 = { type: 'User', login: 'carol', id: 7 };
const stranger = { type: 'User', login: 'mallory', id: 9 };
const call = (name, args, id) => ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

async function createDispatchFixture(t) {
  const ghState = {
    headSha: HEAD_A,
    reviews: [],
    comments: [],
    checkRuns: [],
    dismissals: [],
    nextId: 500,
  };
  const githubServer = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, 'http://fixture');
    const path = url.pathname;
    const send = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };

    if (path === '/user') return send({ id: 999, login: 'fixture-bot' });
    if (path === '/repositories/101') {
      return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    }
    if (path === '/repos/fixture/project-101/pulls/7' && req.method === 'GET') {
      return send({
        number: 7,
        state: 'open',
        draft: false,
        title: 'Add parser fallback',
        body: 'Initial PR body',
        user: author,
        head: { sha: ghState.headSha, ref: 'fix/parser' },
        base: { ref: 'main', sha: '1'.repeat(40) },
        labels: [],
        html_url: 'https://github.invalid/fixture/project-101/pull/7',
      });
    }
    if (path === '/repos/fixture/project-101/pulls/7/files' && req.method === 'GET') {
      return send([{ filename: 'src/parser.ts', status: 'modified', patch: '@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n export { a };' }]);
    }
    if (path === '/repos/fixture/project-101/pulls/7/reviews' && req.method === 'GET') return send(ghState.reviews);
    if (path === '/repos/fixture/project-101/pulls/7/reviews' && req.method === 'POST') {
      const review = {
        id: ghState.nextId++,
        user: { id: 999, login: 'fixture-bot' },
        state: body.event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED',
        commit_id: body.commit_id,
        body: body.body,
        comments: Array.isArray(body.comments) ? body.comments : [],
      };
      ghState.reviews.push(review);
      return send(review, 200);
    }
    const dismissMatch = /^\/repos\/fixture\/project-101\/pulls\/7\/reviews\/(\d+)\/dismissals$/.exec(path);
    if (dismissMatch && req.method === 'PUT') {
      const target = ghState.reviews.find(r => String(r.id) === dismissMatch[1]);
      if (target) target.state = 'DISMISSED';
      ghState.dismissals.push({ id: Number(dismissMatch[1]), message: body.message });
      return send({ id: Number(dismissMatch[1]), state: 'DISMISSED' });
    }
    if (path === '/repos/fixture/project-101/pulls/7/comments' && req.method === 'GET') return send([]);
    if (/^\/repos\/fixture\/project-101\/pulls\/7\/reviews\/\d+\/comments$/.exec(path) && req.method === 'GET') return send([]);
    if (path === '/repos/fixture/project-101/issues/7/comments' && req.method === 'GET') return send(ghState.comments);
    if (path === '/repos/fixture/project-101/issues/7/comments' && req.method === 'POST') {
      const comment = { id: ghState.nextId++, user: { id: 999, login: 'fixture-bot' }, body: body.body, html_url: 'https://github.invalid/pull/7#issuecomment-1' };
      ghState.comments.push(comment);
      return send(comment, 201);
    }
    const patchComment = /^\/repos\/fixture\/project-101\/issues\/comments\/(\d+)$/.exec(path);
    if (patchComment && req.method === 'PATCH') {
      const target = ghState.comments.find(c => String(c.id) === patchComment[1]);
      if (target) target.body = body.body;
      return send(target ?? { id: Number(patchComment[1]), body: body.body, html_url: 'https://github.invalid/pull/7#issuecomment-1' });
    }
    if (path === '/repos/fixture/project-101/issues/7/labels' && req.method === 'POST') return send([]);
    if (path === '/repos/fixture/project-101/labels' && req.method === 'GET') return send([]);
    if (/^\/repos\/fixture\/project-101\/commits\/[a-f0-9]{40}\/check-runs$/.exec(path) && req.method === 'GET') {
      return send({ total_count: ghState.checkRuns.length, check_runs: ghState.checkRuns });
    }
    if (path === '/repos/fixture/project-101/check-runs' && req.method === 'POST') {
      const run = { id: ghState.nextId++, ...body };
      ghState.checkRuns.push(run);
      return send(run, 201);
    }
    const patchCheck = /^\/repos\/fixture\/project-101\/check-runs\/(\d+)$/.exec(path);
    if (patchCheck && req.method === 'GET') {
      const run = ghState.checkRuns.find(r => String(r.id) === patchCheck[1]);
      return run ? send(run) : send({ message: 'Not Found' }, 404);
    }
    if (patchCheck && req.method === 'PATCH') {
      const run = ghState.checkRuns.find(r => String(r.id) === patchCheck[1]);
      if (!run) return send({ message: 'Not Found' }, 404);
      Object.assign(run, body);
      return send(run);
    }
    if (path === '/graphql' && req.method === 'POST') {
      return send({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }, timelineItems: { nodes: [] } } } } });
    }
    if (path === '/installation/token' && req.method === 'DELETE') {
      res.writeHead(204);
      return res.end();
    }
    return send({ message: 'Not Found' }, 404);
  });
  githubServer.listen(0, '127.0.0.1');
  await once(githubServer, 'listening');
  t.after(() => new Promise(resolve => { githubServer.close(resolve); githubServer.closeAllConnections?.(); }));
  const githubUrl = `http://127.0.0.1:${githubServer.address().port}`;

  const h = await harness(t, undefined, { githubUrl });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await scriptedRoles(h.store, '101');
  await admin('/api/repositories/101/policy', 'PATCH', {
    review_enabled: true,
    delivery_gates: { review_request_changes_on_veto: true },
  });
  await h.store.pg.sql`INSERT INTO github_actors(account_id, actor_id, login, updated_at)
    VALUES (${a.id}, '999', 'fixture-bot', now())
    ON CONFLICT (account_id) DO UPDATE SET actor_id = excluded.actor_id, login = excluded.login`;

  const managerRequests = [];
  const state = { decide: null };
  const modelServer = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    managerRequests.push(body);
    const userPayload = JSON.parse(body.messages.find(m => m.role === 'user').content);
    const message = state.decide
      ? state.decide(userPayload, body)
      : call('ignore_event', { reason: '已查看' }, 'm-' + managerRequests.length);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 40, completion_tokens: 12 } }));
  });
  modelServer.listen(0, '127.0.0.1');
  await once(modelServer, 'listening');
  t.after(() => new Promise(resolve => { modelServer.close(resolve); modelServer.closeAllConnections?.(); }));

  const model = (await admin('/api/models', 'POST', {
    repository_id: '101',
    model_name: 'Manager fixture',
    api_url: `http://127.0.0.1:${modelServer.address().port}/v1`,
    api_key: 'manager-fixture-key',
  })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { model_id: model.id });

  const dispatcher = new Dispatcher(h.store, undefined, undefined, 1);
  const drain = async () => {
    for (let i = 0; i < 10; i++) {
      await dispatcher.tick();
      await dispatcher.idle();
      const pending = copyGet(h.store, "SELECT count(*) AS n FROM dispatch_events WHERE state IN ('pending','dispatching')").n;
      if (pending === 0) break;
    }
  };
  return { h, admin, account: a, githubUrl, ghState, managerRequests, state, drain };
}

async function seedCompletedBlockingReview(f, {
  taskId = 'rev-pr-7',
  prNumber = 7,
  headSha = HEAD_A,
  at = '2026-12-26T01:00:00.000Z',
} = {}) {
  const input = { generic: true, intent: 'review', target: { type: 'pr', number: prNumber, ref: headSha } };
  await seed(
    f.h.store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,head_sha,created_at,updated_at)
     VALUES(?, '101', 'task.request', 'running', ?, ?, ?, ?, ?, ?)`,
    taskId,
    `Review PR #${prNumber}`,
    JSON.stringify(input),
    prNumber,
    headSha,
    at,
    at,
  );
  await setGrant(f.h.store, { id: taskId, repository_id: '101' }, ['review'], 'role:manager', null);
  const taskRow = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  const reviewDelivery = {
    target: { type: 'pr', number: prNumber },
    summary: 'Missing verification output and maintainer confirmation.',
    findings: [
      {
        id: 'F1',
        title: 'Confirm fallback behavior with maintainer',
        body: 'Need maintainer sign-off before merge.',
        format: 'discussion',
        actionable: true,
        severity: 'high',
        requires_human_decision: true,
        human_action: 'Maintainer please approve fallback choice.',
      },
    ],
    resolved_comments: [],
    labels: [],
    key: 'r1',
  };
  const published = await publishReviewDelivery(f.h.store, taskRow, reviewDelivery, new Redactor(), async () => {}, () => {}, f.githubUrl);
  assert.equal(published.ok, true);
  assert.equal(published.blocking, true);
  assert.equal(published.review_event, 'REQUEST_CHANGES');
  assert.equal(published.check_run?.conclusion, 'action_required');

  const finalResult = { review_delivery: reviewDelivery, ...published, reviewed_sha: headSha };
  await seed(
    f.h.store,
    "UPDATE tasks SET status='succeeded', phase='done', result=?, updated_at=? WHERE id=?",
    JSON.stringify(finalResult),
    at,
    taskId,
  );
  await seed(
    f.h.store,
    `INSERT INTO task_history(task_id,type,actor,source_ref,caused_by,data,created_at)
     VALUES(?,'delivery','framework','task_history:r1','[]',?,?)`,
    taskId,
    JSON.stringify(finalResult),
    at,
  );
  return { taskId, published, finalResult };
}

test('non-blocking PR keeps 0-LLM drop for empty-body APPROVED, while blocked same-head PR injects bot_review_blocking and unblocks on Round 2 pass', async t => {
  const f = await createDispatchFixture(t);
  const pr = {
    number: 7,
    state: 'open',
    draft: false,
    title: 'Add parser fallback',
    body: 'Initial PR body',
    user: author,
    head: { sha: HEAD_A, ref: 'fix/parser' },
    base: { ref: 'main' },
  };

  // 1. No Bot blocking review yet -> empty-body APPROVED is dropped silently (0 dispatch_events, 0 LLM).
  const createdBefore = await queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'submitted',
      repository: { id: 101 },
      sender: maintainer,
      pull_request: pr,
      review: { id: 600, state: 'approved', body: '', author_association: 'MEMBER', user: maintainer },
    },
    'del-no-block',
  );
  await f.drain();
  assert.equal(createdBefore, 0);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) AS n FROM dispatch_events').n, 0);
  assert.equal(f.managerRequests.length, 0);

  // 2. Bot publishes blocking review on HEAD_A (CHANGES_REQUESTED + action_required Check Run).
  const { taskId } = await seedCompletedBlockingReview(f);
  assert.equal(f.ghState.reviews.some(r => r.state === 'CHANGES_REQUESTED'), true);
  assert.equal(f.ghState.checkRuns.at(-1)?.conclusion, 'action_required');

  // 3. Human maintainer submits empty-body APPROVED on same HEAD_A -> admitted with bot_review_blocking -> Manager continues task!
  let seenFacts = null;
  f.state.decide = payload => {
    seenFacts = payload.event.facts;
    const continuable = payload.work.continue.find(c => c.task_id === taskId);
    assert.ok(continuable, 'finished PR review task must be offered in work.continue');
    return call('continue_task', { task_id: taskId, reason: '当前 head 存在 Bot 阻塞评审，收到维护者 APPROVED 后续接同 head 复检解阻。' }, 'c-1');
  };

  const queuedApproved = await queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'submitted',
      repository: { id: 101 },
      sender: maintainer,
      pull_request: pr,
      review: { id: 601, state: 'approved', body: '', author_association: 'MEMBER', user: maintainer, html_url: 'https://github.invalid/pull/7#pullrequestreview-601' },
    },
    'del-approved-1',
  );
  assert.equal(queuedApproved, 1);

  // 4. Duplicate replay of review #601 under a different delivery ID deduplicates cleanly at event_key.
  const replayed = await queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'submitted',
      repository: { id: 101 },
      sender: maintainer,
      pull_request: pr,
      review: { id: 601, state: 'approved', body: '', author_association: 'MEMBER', user: maintainer },
    },
    'del-approved-1-replay',
  );
  assert.equal(replayed, 0);

  // 5. Second reviewer submits empty-body APPROVED (#602) right behind #601:
  //    #601 transitions rev-pr-7 to queued via Manager; #602 then hits standing rule continue_active (0 extra Manager LLM calls!).
  const queuedApproved2 = await queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'submitted',
      repository: { id: 101 },
      sender: reviewer2,
      pull_request: pr,
      review: { id: 602, state: 'approved', body: '', author_association: 'COLLABORATOR', user: reviewer2 },
    },
    'del-approved-2',
  );
  assert.equal(queuedApproved2, 1);

  await f.drain();

  assert.equal(f.managerRequests.length, 1, 'second approval must merge via standing rule continue_active with 0 extra LLM calls');
  assert.equal(seenFacts?.bot_pull_request, false);
  assert.equal(seenFacts?.bot_review_blocking?.blocking, true);
  assert.equal(seenFacts?.bot_review_blocking?.head_sha, HEAD_A);
  assert.equal(seenFacts?.bot_review_blocking?.has_changes_requested, true);
  assert.equal(seenFacts?.bot_review_blocking?.has_blocking_check_run, true);
  assert.deepEqual(seenFacts?.bot_review_blocking?.pending_blockers, [
    { title: 'Confirm fallback behavior with maintainer', severity: 'high', needs_human: true },
  ]);

  // Verify the single review task woke for Round 2 and merged the second approval without spawning a second task.
  assert.equal(copyGet(f.h.store, 'SELECT count(*) AS n FROM tasks').n, 1);
  const resumedTask = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  assert.equal(resumedTask.status, 'queued');
  const resumedInput = JSON.parse(resumedTask.input);
  assert.equal(resumedInput.round, 2);
  assert.equal(resumedInput.trigger?.reason, 'review_submitted');
  assert.equal(resumedInput.trigger?.state, 'approved');
  assert.equal(resumedInput.merged_updates?.some(u => u.actor === 'carol' && u.state === 'approved'), true);

  const events = await f.h.store.pg.sql`SELECT event_key, decision, model, rule FROM dispatch_events ORDER BY seq ASC`;
  assert.equal(events.length, 2);
  assert.equal(events[0].decision, 'continue');
  assert.equal(events[0].model, 'Manager fixture');
  assert.equal(events[1].decision, 'continue');
  assert.equal(events[1].model, null);
  assert.equal(JSON.parse(String(events[1].rule)).id, 'pull-request-update');

  // 6. Round 2 publishes a clean pass -> dismisses old CHANGES_REQUESTED and flips launchpad/code-review green!
  const passDelivery = {
    target: { type: 'pr', number: 7 },
    summary: 'Maintainer approved fallback choice; all blockers resolved.',
    findings: [],
    verdict: 'pass',
    resolved_comments: [],
    labels: [],
    key: 'r2',
  };
  const passOut = await publishReviewDelivery(f.h.store, resumedTask, passDelivery, new Redactor(), async () => {}, () => {}, f.githubUrl);
  assert.equal(passOut.ok, true);
  assert.equal(passOut.blocking, false);
  assert.equal(passOut.check_run?.conclusion, 'success');
  assert.equal(f.ghState.dismissals.length, 1, 'old bot CHANGES_REQUESTED review must be dismissed on pass');
  assert.equal(f.ghState.checkRuns.at(-1)?.conclusion, 'success');

  const passAt = '2026-12-26T01:10:00.000Z';
  const passResult = { review_delivery: passDelivery, ...passOut, reviewed_sha: HEAD_A };
  await seed(
    f.h.store,
    "UPDATE tasks SET status='succeeded', phase='done', result=?, updated_at=? WHERE id=?",
    JSON.stringify(passResult),
    passAt,
    taskId,
  );
  await seed(
    f.h.store,
    `INSERT INTO task_history(task_id,type,actor,source_ref,caused_by,data,created_at)
     VALUES(?,'delivery','framework','task_history:r2','[]',?,?)`,
    taskId,
    JSON.stringify(passResult),
    passAt,
  );

  // 7. After Round 2 cleared the blocker, a subsequent empty-body APPROVED on HEAD_A is dropped at ingress (0 LLM)!
  const afterClear = await queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'submitted',
      repository: { id: 101 },
      sender: reviewer2,
      pull_request: pr,
      review: { id: 603, state: 'approved', body: '', author_association: 'MEMBER', user: reviewer2 },
    },
    'del-approved-after-clear',
  );
  await f.drain();
  assert.equal(afterClear, 0);
  assert.equal(f.managerRequests.length, 1);
});

test('evidence comments, PR body edits, and body-carrying APPROVED inject bot_review_blocking; stale queued approval short-circuits at 0 LLM after dismissal or pass', async t => {
  const f = await createDispatchFixture(t);
  const pr = {
    number: 7,
    state: 'open',
    draft: false,
    title: 'Add parser fallback',
    body: 'Initial PR body',
    user: author,
    head: { sha: HEAD_A, ref: 'fix/parser' },
    base: { ref: 'main' },
  };
  await seedCompletedBlockingReview(f);

  // 1. Author posts an evidence comment on PR #7 (same head_sha) -> facts.bot_review_blocking is attached.
  const commentQueued = await queueWebhook(
    f.h.store,
    '101',
    'issue_comment',
    {
      action: 'created',
      repository: { id: 101 },
      sender: author,
      issue: { number: 7, state: 'open', title: pr.title, body: pr.body, user: author, pull_request: { url: 'https://api.github.invalid/pulls/7' } },
      comment: { id: 701, body: 'Attached test run output proving fallback works.', author_association: 'CONTRIBUTOR', user: author, html_url: 'https://github.invalid/pull/7#issuecomment-701' },
    },
    'del-evidence-comment',
    pr,
  );
  assert.equal(commentQueued, 1);
  const commentEvent = copyGet(f.h.store, "SELECT facts FROM dispatch_events WHERE delivery_id='del-evidence-comment'");
  assert.equal(JSON.parse(commentEvent.facts).bot_review_blocking?.blocking, true);
  assert.equal(JSON.parse(commentEvent.facts).bot_review_blocking?.head_sha, HEAD_A);

  // 2. Author edits PR body on PR #7 (same head_sha) -> facts.bot_review_blocking is attached.
  const editQueued = await queueWebhook(
    f.h.store,
    '101',
    'pull_request',
    {
      action: 'edited',
      repository: { id: 101 },
      sender: author,
      pull_request: { ...pr, body: 'Initial PR body\n\nVerification: npm test passed.' },
      changes: { body: { from: pr.body } },
    },
    'del-pr-body-edit',
  );
  assert.equal(editQueued, 1);
  const editEvent = copyGet(f.h.store, "SELECT facts FROM dispatch_events WHERE delivery_id='del-pr-body-edit'");
  assert.equal(JSON.parse(editEvent.facts).bot_review_blocking?.blocking, true);

  // 3. Body-carrying APPROVED review on PR #7 (same head_sha) -> facts.bot_review_blocking is attached.
  const bodyApproveQueued = await queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'submitted',
      repository: { id: 101 },
      sender: maintainer,
      pull_request: pr,
      review: { id: 610, state: 'approved', body: 'Approved fallback choice.', author_association: 'OWNER', user: maintainer },
    },
    'del-approved-body',
  );
  assert.equal(bodyApproveQueued, 1);
  const bodyApproveEvent = copyGet(f.h.store, "SELECT facts FROM dispatch_events WHERE delivery_id='del-approved-body'");
  assert.equal(JSON.parse(bodyApproveEvent.facts).bot_review_blocking?.blocking, true);

  // Clear those 3 pending events before testing stale-unblocked empty approval short-circuit.
  await seed(f.h.store, "UPDATE dispatch_events SET state='decided', decision='ignore'");

  // 4. Queue an empty-body APPROVED while blocked, then clear the blocker via #389 native Dismiss review BEFORE dispatch runs.
  const staleQueued = await queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'submitted',
      repository: { id: 101 },
      sender: reviewer2,
      pull_request: pr,
      review: { id: 611, state: 'approved', body: '', author_association: 'MEMBER', user: reviewer2 },
    },
    'del-stale-approved',
  );
  assert.equal(staleQueued, 1);

  const botReviewId = f.ghState.reviews.find(r => r.state === 'CHANGES_REQUESTED').id;
  const dismissRes = await handleHumanReviewDismissal(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'dismissed',
      repository: { id: 101 },
      sender: maintainer,
      pull_request: pr,
      review: { id: botReviewId, user: { id: 999, login: 'fixture-bot' }, state: 'dismissed' },
      dismissal_message: 'Human override via Dismiss review',
    },
    'del-dismiss-389',
    { githubUrl: f.githubUrl, nowMs: Date.parse('2026-12-26T01:20:00.000Z') },
  );
  assert.equal(dismissRes.handled, true);

  // Drain: refreshPrBlockingFacts strips stale bot_review_blocking and Dispatcher ignores the empty approval with 0 LLM calls!
  await f.drain();
  assert.equal(f.managerRequests.length, 0, 'stale unblocked empty-body approval must settle at 0 LLM');
  const staleDecided = copyGet(f.h.store, "SELECT state, decision, model, reason FROM dispatch_events WHERE delivery_id='del-stale-approved'");
  assert.equal(staleDecided.state, 'decided');
  assert.equal(staleDecided.decision, 'ignore');
  assert.equal(staleDecided.model, null);
  assert.match(staleDecided.reason, /阻塞评审已解除/);

  // 5. After native #389 dismissal, a NEW empty-body APPROVED on HEAD_A is dropped at ingress (0 events, 0 LLM).
  const postDismiss = await queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'submitted',
      repository: { id: 101 },
      sender: maintainer,
      pull_request: pr,
      review: { id: 612, state: 'approved', body: '', author_association: 'MEMBER', user: maintainer },
    },
    'del-post-dismiss-approved',
  );
  assert.equal(postDismiss, 0);
});

test('empty-body APPROVED on blocked PR still filters outsider, Bot sender, PAT bot account, draft/closed PR, and new head_sha', async t => {
  const f = await createDispatchFixture(t);
  const pr = {
    number: 7,
    state: 'open',
    draft: false,
    title: 'Add parser fallback',
    body: 'Initial PR body',
    user: author,
    head: { sha: HEAD_A, ref: 'fix/parser' },
    base: { ref: 'main' },
  };
  await seedCompletedBlockingReview(f);

  const sendApproval = (delivery, overrides) => queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'submitted',
      repository: { id: 101 },
      sender: maintainer,
      pull_request: pr,
      review: { id: 700, state: 'approved', body: '', author_association: 'MEMBER', user: maintainer },
      ...overrides,
    },
    delivery,
  );

  // Outsider (NONE) is filtered with outsider_comment, 0 tasks, 0 LLM.
  assert.equal(await sendApproval('del-outsider', {
    sender: stranger,
    review: { id: 701, state: 'approved', body: '', author_association: 'NONE', user: stranger },
  }), 0);
  const outsiderRow = copyGet(f.h.store, "SELECT state, result FROM dispatch_events WHERE delivery_id='del-outsider'");
  assert.equal(outsiderRow?.state, 'filtered');
  assert.equal(JSON.parse(outsiderRow.result).filtered, 'outsider_comment');

  // Bot sender, PAT repo bot account (type User matching github_actors), draft PR, closed PR, and newer HEAD_B are dropped silently.
  for (const [delivery, overrides] of [
    ['del-bot-sender', { sender: { type: 'Bot', login: 'ci[bot]', id: 888 }, review: { id: 702, state: 'approved', body: '', author_association: 'NONE' } }],
    ['del-pat-bot', { sender: { type: 'User', login: 'fixture-bot', id: 999 }, review: { id: 703, state: 'approved', body: '', author_association: 'MEMBER' } }],
    ['del-draft', { pull_request: { ...pr, draft: true }, review: { id: 704, state: 'approved', body: '', author_association: 'MEMBER' } }],
    ['del-closed', { pull_request: { ...pr, state: 'closed' }, review: { id: 705, state: 'approved', body: '', author_association: 'MEMBER' } }],
    ['del-new-head', { pull_request: { ...pr, head: { sha: HEAD_B, ref: 'fix/parser' } }, review: { id: 706, state: 'approved', body: '', author_association: 'MEMBER' } }],
  ]) {
    assert.equal(await sendApproval(delivery, overrides), 0, delivery);
    assert.equal(copyGet(f.h.store, 'SELECT * FROM dispatch_events WHERE delivery_id=?', delivery), undefined, `${delivery} should produce no dispatch event`);
  }

  await f.drain();
  assert.equal(f.managerRequests.length, 0);
});

test('reusing an earlier CHANGES_REQUESTED while posting Round 2 inline findings as COMMENT keeps same-head blocking state active on HEAD_B', async t => {
  const f = await createDispatchFixture(t);
  await seedCompletedBlockingReview(f, { taskId: 'rev-r1', headSha: HEAD_A, at: '2026-12-26T01:00:00.000Z' });
  assert.equal(f.ghState.reviews.length, 1);
  assert.equal(f.ghState.reviews[0].state, 'CHANGES_REQUESTED');

  // Author pushes HEAD_B while Round 1 CHANGES_REQUESTED stays active (no dismiss_stale_reviews).
  f.ghState.headSha = HEAD_B;
  const r2At = '2026-12-26T01:05:00.000Z';
  const r2TaskId = 'rev-r2';
  await seed(
    f.h.store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,head_sha,created_at,updated_at)
     VALUES(?, '101', 'task.request', 'running', 'Review PR #7 round 2', ?, 7, ?, ?, ?)`,
    r2TaskId,
    JSON.stringify({ generic: true, intent: 'review', target: { type: 'pr', number: 7, ref: HEAD_B } }),
    HEAD_B,
    r2At,
    r2At,
  );
  await setGrant(f.h.store, { id: r2TaskId, repository_id: '101' }, ['review'], 'role:manager', null);
  const r2Task = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', r2TaskId);
  const r2Delivery = {
    target: { type: 'pr', number: 7 },
    summary: 'Found a new inline blocker on HEAD_B.',
    findings: [{
      id: 'F2',
      title: 'Guard null fallback in parser',
      body: 'Guard null fallback in parser.',
      format: 'inline',
      path: 'src/parser.ts',
      line: 2,
      side: 'RIGHT',
      actionable: true,
      severity: 'high',
      requires_human_decision: false,
    }],
    verdict: 'veto',
    review_event: 'REQUEST_CHANGES',
    resolved_comments: [],
    labels: [],
    key: 'r2-inline',
  };
  const published = await publishReviewDelivery(f.h.store, r2Task, r2Delivery, new Redactor(), async () => {}, () => {}, f.githubUrl);
  assert.equal(published.ok, true);
  assert.equal(published.blocking, true);
  assert.equal(published.review_event, 'REQUEST_CHANGES');
  assert.equal(f.ghState.dismissals.length, 0, 'Round 2 reuses Round 1 CHANGES_REQUESTED without self-dismissing');
  assert.equal(f.ghState.reviews.length, 2);
  assert.equal(f.ghState.reviews[0].state, 'CHANGES_REQUESTED');
  assert.equal(f.ghState.reviews[1].state, 'COMMENTED');

  const r2Result = { review_delivery: r2Delivery, ...published, reviewed_sha: HEAD_B };
  await seed(
    f.h.store,
    "UPDATE tasks SET status='succeeded', phase='done', result=?, updated_at=? WHERE id=?",
    JSON.stringify(r2Result),
    r2At,
    r2TaskId,
  );
  await seed(
    f.h.store,
    `INSERT INTO task_history(task_id,type,actor,source_ref,caused_by,data,created_at)
     VALUES(?,'delivery','framework','task_history:r2-inline','[]',?,?)`,
    r2TaskId,
    JSON.stringify(r2Result),
    r2At,
  );

  // Same-head blocking state on HEAD_B remains fully active and admits empty-body human APPROVED.
  const blocking = await querySameHeadBotReviewBlocking(f.h.store, '101', 7, HEAD_B);
  assert.ok(blocking, 'HEAD_B must still be recognized as blocked');
  assert.equal(blocking.head_sha, HEAD_B);
  assert.equal(blocking.has_changes_requested, true);
  assert.equal(blocking.has_blocking_check_run, true);
  assert.equal(blocking.pending_blockers[0]?.title, 'Guard null fallback in parser');

  const queued = await queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'submitted',
      repository: { id: 101 },
      sender: maintainer,
      pull_request: {
        number: 7, state: 'open', draft: false, title: 'Add parser fallback', body: 'Initial PR body',
        user: author, head: { sha: HEAD_B, ref: 'fix/parser' }, base: { ref: 'main' },
      },
      review: { id: 620, state: 'approved', body: '', author_association: 'MEMBER', user: maintainer },
    },
    'del-approved-head-b-reused',
  );
  assert.equal(queued, 1);
  const ev = copyGet(f.h.store, "SELECT facts FROM dispatch_events WHERE delivery_id='del-approved-head-b-reused'");
  assert.equal(JSON.parse(ev.facts).bot_review_blocking?.has_changes_requested, true);
});

test('passed same-head PR injects bot_review_passed for other reviewers\' COMMENTED reviews without control-plane hard drops, and drops it on a newer unreviewed head (#510)', async t => {
  const f = await createDispatchFixture(t);
  const pr = {
    number: 7,
    state: 'open',
    draft: false,
    title: 'Add parser fallback',
    body: 'Initial PR body',
    user: author,
    head: { sha: HEAD_A, ref: 'fix/parser' },
    base: { ref: 'main' },
  };

  // 1. Seed a clean passing PR review on HEAD_A (non-blocking COMMENT + green launchpad/code-review).
  const taskId = 'rev-pass-7';
  const passAt = '2026-12-26T02:00:00.000Z';
  await seed(
    f.h.store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,head_sha,created_at,updated_at)
     VALUES(?, '101', 'task.request', 'running', 'Review PR #7', ?, 7, ?, ?, ?)`,
    taskId,
    JSON.stringify({ generic: true, intent: 'review', target: { type: 'pr', number: 7, ref: HEAD_A } }),
    HEAD_A,
    passAt,
    passAt,
  );
  await setGrant(f.h.store, { id: taskId, repository_id: '101' }, ['review'], 'role:manager', null);
  const taskRow = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  const passDelivery = {
    target: { type: 'pr', number: 7 },
    summary: 'Clean change with solid test coverage.',
    findings: [],
    verdict: 'pass',
    resolved_comments: [],
    labels: [],
    key: 'pass-r1',
  };
  const published = await publishReviewDelivery(f.h.store, taskRow, passDelivery, new Redactor(), async () => {}, () => {}, f.githubUrl);
  assert.equal(published.ok, true);
  assert.equal(published.blocking, false);
  assert.equal(published.check_run?.conclusion, 'success');

  const finalResult = { review_delivery: passDelivery, ...published, reviewed_sha: HEAD_A };
  await seed(
    f.h.store,
    "UPDATE tasks SET status='succeeded', phase='done', result=?, updated_at=? WHERE id=?",
    JSON.stringify(finalResult),
    passAt,
    taskId,
  );
  await seed(
    f.h.store,
    `INSERT INTO task_history(task_id,type,actor,source_ref,caused_by,data,created_at)
     VALUES(?,'delivery','framework','task_history:pass-r1','[]',?,?)`,
    taskId,
    JSON.stringify(finalResult),
    passAt,
  );

  // 2. Another reviewer posts an ordinary COMMENTED review on the already-passed HEAD_A (no @bot, no new commit).
  //    No hard control-plane drop: it reaches Object Manager with objective facts.bot_review_passed so Manager can ignore_event.
  let seenFacts = null;
  f.state.decide = payload => {
    seenFacts = payload.event.facts;
    return call('ignore_event', { reason: '当前 head 已通过 Bot 检视且无阻塞，其他评审人的普通评论默认不重复复检。' }, 'm-pass-ignore');
  };

  const queued = await queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'submitted',
      repository: { id: 101 },
      sender: reviewer2,
      pull_request: pr,
      review: { id: 801, state: 'commented', body: 'Small follow-up suggestion for an edge-case unit test.', author_association: 'MEMBER', user: reviewer2 },
    },
    'del-commented-on-passed',
  );
  assert.equal(queued, 1);
  await f.drain();

  assert.equal(f.managerRequests.length, 1);
  assert.equal(seenFacts?.bot_pull_request, false);
  assert.equal('bot_review_blocking' in seenFacts, false);
  assert.deepEqual(seenFacts?.bot_review_passed, {
    passed: true,
    head_sha: HEAD_A,
    via: 'review',
    has_passing_check_run: true,
  });
  const decided = copyGet(f.h.store, "SELECT state, decision FROM dispatch_events WHERE delivery_id='del-commented-on-passed'");
  assert.equal(decided.state, 'decided');
  assert.equal(decided.decision, 'ignore');

  // 3. When a comment arrives after the PR moved to a newer unreviewed HEAD_B, facts.bot_review_passed is absent.
  const queuedHeadB = await queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'submitted',
      repository: { id: 101 },
      sender: reviewer2,
      pull_request: { ...pr, head: { sha: HEAD_B, ref: 'fix/parser' } },
      review: { id: 802, state: 'commented', body: 'Please review the new commit.', author_association: 'MEMBER', user: reviewer2 },
    },
    'del-commented-on-unreviewed-b',
  );
  assert.equal(queuedHeadB, 1);
  const headBEvent = copyGet(f.h.store, "SELECT facts FROM dispatch_events WHERE delivery_id='del-commented-on-unreviewed-b'");
  assert.equal('bot_review_passed' in JSON.parse(headBEvent.facts), false);
  assert.equal('bot_review_blocking' in JSON.parse(headBEvent.facts), false);
});

test('veto-only (0 inline) and single consolidated discussion reviews drive blocking state, restrain peer COMMENTED/edited reviews, and unblock via continuation pass or native Dismiss (#546)', async t => {
  const f = await createDispatchFixture(t);
  const pr = {
    number: 7,
    state: 'open',
    draft: false,
    title: 'Add parser fallback',
    body: 'Initial PR body',
    user: author,
    head: { sha: HEAD_A, ref: 'fix/parser' },
    base: { ref: 'main' },
  };

  // 1. Round 1 publishes verdict: "veto" with 0 findings (no duplicated peer inline comments).
  const taskId = 'rev-veto-546';
  const at1 = '2026-12-30T01:00:00.000Z';
  await seed(
    f.h.store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,head_sha,created_at,updated_at)
     VALUES(?, '101', 'task.request', 'running', 'Review PR #7', ?, 7, ?, ?, ?)`,
    taskId,
    JSON.stringify({ generic: true, intent: 'review', target: { type: 'pr', number: 7, ref: HEAD_A } }),
    HEAD_A,
    at1,
    at1,
  );
  await setGrant(f.h.store, { id: taskId, repository_id: '101' }, ['review'], 'role:manager', null);
  const taskRow = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  const vetoDelivery = {
    target: { type: 'pr', number: 7 },
    summary: 'No independent defects found by LaunchPad; holding launchpad/code-review for the verified high-severity parser crash raised by @carol (https://github.invalid/pull/7#pullrequestreview-900).',
    findings: [],
    verdict: 'veto',
    resolved_comments: [],
    labels: [],
    key: 'veto-r1',
  };
  const pub1 = await publishReviewDelivery(f.h.store, taskRow, vetoDelivery, new Redactor(), async () => {}, () => {}, f.githubUrl);
  assert.equal(pub1.ok, true);
  assert.equal(pub1.blocking, true);
  assert.equal(pub1.verdict, 'veto');
  assert.equal(pub1.review_event, 'REQUEST_CHANGES');
  assert.equal(pub1.check_run?.conclusion, 'action_required');
  assert.equal(f.ghState.reviews.length, 1);
  assert.equal(f.ghState.reviews[0].state, 'CHANGES_REQUESTED');
  assert.equal(f.ghState.comments.length, 1);

  const finalResult1 = { review_delivery: vetoDelivery, ...pub1, reviewed_sha: HEAD_A };
  await seed(
    f.h.store,
    "UPDATE tasks SET status='succeeded', phase='done', result=?, updated_at=? WHERE id=?",
    JSON.stringify(finalResult1),
    at1,
    taskId,
  );
  await seed(
    f.h.store,
    `INSERT INTO task_history(task_id,type,actor,source_ref,caused_by,data,created_at)
     VALUES(?,'delivery','framework','task_history:veto-r1','[]',?,?)`,
    taskId,
    JSON.stringify(finalResult1),
    at1,
  );

  const blocked = await querySameHeadBotReviewBlocking(f.h.store, '101', 7, HEAD_A);
  assert.ok(blocked);
  assert.equal(blocked.blocking, true);
  assert.equal(blocked.has_changes_requested, true);
  assert.equal(blocked.has_blocking_check_run, true);
  assert.equal(blocked.pending_blockers.length, 1);
  assert.match(blocked.pending_blockers[0].title, /@carol/);

  // 2. Peer submits and then edits a COMMENTED review on the already-blocked same HEAD_A (no new commit, no @bot).
  //    Control plane delivers both with facts.bot_review_blocking so Manager ignores them without spawning a new round.
  const seenTriggers = [];
  f.state.decide = payload => {
    seenTriggers.push({
      reason: payload.event.facts.trigger?.reason,
      edited: Boolean(payload.event.facts.trigger?.edited),
      state: payload.event.facts.trigger?.state,
      blocking: payload.event.facts.bot_review_blocking?.blocking,
    });
    return call('ignore_event', { reason: '当前 head 已处于阻断态，他人新增/编辑 COMMENTED 评审默认等待作者新提交统一复核。' }, 'm-546-' + seenTriggers.length);
  };

  assert.equal(await queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'submitted',
      repository: { id: 101 },
      sender: reviewer2,
      pull_request: pr,
      review: { id: 901, state: 'commented', body: 'Also please rename variable x.', author_association: 'MEMBER', user: reviewer2 },
    },
    'del-peer-commented-on-blocked',
  ), 1);
  assert.equal(await queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'edited',
      repository: { id: 101 },
      sender: reviewer2,
      pull_request: pr,
      changes: { body: { from: 'Also please rename variable x.' } },
      review: { id: 901, state: 'commented', body: 'Also please rename variable x and add a docstring.', author_association: 'MEMBER', user: reviewer2 },
    },
    'del-peer-commented-edited-on-blocked',
  ), 1);
  await f.drain();
  assert.deepEqual(seenTriggers, [
    { reason: 'review_submitted', edited: false, state: 'commented', blocking: true },
    { reason: 'review_edited', edited: true, state: 'commented', blocking: true },
  ]);
  assert.equal(copyGet(f.h.store, 'SELECT status FROM tasks WHERE id=?', taskId).status, 'succeeded', 'ignored peer COMMENTED reviews must not wake the finished review task');

  // 3. Same-head maintainer APPROVED wakes Round 2 via continuation, preserving previous_result.verdict/blocking,
  //    and Round 2 pass dismisses CHANGES_REQUESTED + flips launchpad/code-review green.
  f.state.decide = payload => call('continue_task', { task_id: taskId, reason: '维护者 APPROVED，续接同 head 复核解阻。' }, 'm-546-approve');
  assert.equal(await queueWebhook(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'submitted',
      repository: { id: 101 },
      sender: maintainer,
      pull_request: pr,
      review: { id: 902, state: 'approved', body: '', author_association: 'MEMBER', user: maintainer },
    },
    'del-maintainer-approved-veto',
  ), 1);
  await f.drain();
  const round2Task = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  assert.equal(round2Task.status, 'queued');
  const round2Input = JSON.parse(round2Task.input);
  assert.equal(round2Input.round, 2);
  assert.equal(round2Input.previous_result?.verdict, 'veto');
  assert.equal(round2Input.previous_result?.blocking, true);

  const passOut = await publishReviewDelivery(f.h.store, round2Task, {
    target: { type: 'pr', number: 7 },
    summary: 'Maintainer approved and signed off on the remaining concern.',
    findings: [],
    verdict: 'pass',
    resolved_comments: [],
    labels: [],
    key: 'veto-r2-pass',
  }, new Redactor(), async () => {}, () => {}, f.githubUrl);
  assert.equal(passOut.ok, true);
  assert.equal(passOut.blocking, false);
  assert.equal(passOut.check_run?.conclusion, 'success');
  assert.equal(f.ghState.dismissals.length, 1);

  // 4. Consolidated single format: "discussion" (actionable: true) on HEAD_B also drives blocking state cleanly
  //    with 0 inline comments and unlocks immediately via native GitHub Dismiss review.
  f.ghState.headSha = HEAD_B;
  const discTaskId = 'rev-disc-546';
  const at2 = '2026-12-30T01:20:00.000Z';
  await seed(
    f.h.store,
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,head_sha,created_at,updated_at)
     VALUES(?, '101', 'task.request', 'running', 'Review PR #7 on HEAD_B', ?, 7, ?, ?, ?)`,
    discTaskId,
    JSON.stringify({ generic: true, intent: 'review', target: { type: 'pr', number: 7, ref: HEAD_B } }),
    HEAD_B,
    at2,
    at2,
  );
  await setGrant(f.h.store, { id: discTaskId, repository_id: '101' }, ['review'], 'role:manager', null);
  const discRow = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', discTaskId);
  const discDelivery = {
    target: { type: 'pr', number: 7 },
    summary: 'No independent defects found by LaunchPad; holding gate for verified high-severity defect raised by @carol.',
    findings: [{
      id: 'F1',
      title: 'Unfixed null dereference reported by @carol',
      severity: 'high',
      rule_id: 'review.logic',
      format: 'discussion',
      actionable: true,
      body: 'Verified against src/parser.ts (raised in @carol review): fallback crashes deterministically on empty input.',
    }],
    resolved_comments: [],
    labels: [],
    key: 'disc-r1',
  };
  const discPub = await publishReviewDelivery(f.h.store, discRow, discDelivery, new Redactor(), async () => {}, () => {}, f.githubUrl);
  assert.equal(discPub.ok, true);
  assert.equal(discPub.blocking, true);
  assert.equal(discPub.review_event, 'REQUEST_CHANGES');
  assert.equal(discPub.check_run?.conclusion, 'action_required');
  const discResult = { review_delivery: discDelivery, ...discPub, reviewed_sha: HEAD_B };
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', phase='done', result=?, updated_at=? WHERE id=?", JSON.stringify(discResult), at2, discTaskId);
  await seed(f.h.store, `INSERT INTO task_history(task_id,type,actor,source_ref,caused_by,data,created_at) VALUES(?,'delivery','framework','task_history:disc-r1','[]',?,?)`, discTaskId, JSON.stringify(discResult), at2);

  const activeBlockingReview = f.ghState.reviews.find(r => r.state === 'CHANGES_REQUESTED');
  assert.ok(activeBlockingReview);
  const dismissRes = await handleHumanReviewDismissal(
    f.h.store,
    '101',
    'pull_request_review',
    {
      action: 'dismissed',
      repository: { id: 101 },
      sender: maintainer,
      pull_request: { ...pr, head: { sha: HEAD_B, ref: 'fix/parser' } },
      review: { id: activeBlockingReview.id, user: { id: 999, login: 'fixture-bot' }, state: 'dismissed' },
      dismissal_message: 'Risk accepted by maintainer',
    },
    'del-dismiss-546',
    { githubUrl: f.githubUrl, nowMs: Date.parse('2026-12-30T01:25:00.000Z') },
  );
  assert.equal(dismissRes.handled, true);
  assert.equal(f.ghState.checkRuns.at(-1)?.conclusion, 'success');
  assert.equal(await querySameHeadBotReviewBlocking(f.h.store, '101', 7, HEAD_B), null);
});

test('delegated team reviewer submit_role_result with verdict: veto flows through nominate_delivery to a blocking Check Run with zero inline comments (#546)', { timeout: 90000 }, async t => {
  const f = await createDispatchFixture(t);
  const root = mkdtempSync(join(tmpdir(), 'bot-delegated-veto-'));
  const manager = new LocalManager('101', root);
  t.after(async () => {
    await manager.recover();
    rmSync(root, { recursive: true, force: true });
  });

  const env = await manager.call('PUT', '/v1/projects/101');
  const taskId = 'rev-delegated-veto-546';
  const at = '2026-12-30T02:00:00.000Z';
  const input = {
    generic: true,
    intent: 'review',
    execution_mode: 'team',
    target: { type: 'pr', number: 7, ref: HEAD_A },
  };
  await seed(
    f.h.store,
    `INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,object_number,head_sha,attempt,generation,workspace_id,created_at,updated_at)
     VALUES(?, '101', 'task.request', 'running', 'model', 'Team review PR #7', ?, 7, ?, 1, ?, ?, ?, ?)`,
    taskId,
    JSON.stringify(input),
    HEAD_A,
    env.generation,
    randomBytes(24).toString('hex'),
    at,
    at,
  );
  await new TaskRecords(f.h.store).contract(taskId, {
    goal: 'Review PR #7 without duplicating peer inline comments',
    scope: ['src/parser.ts'],
    criteria: ['Hold launchpad/code-review if peer COMMENTED raised an unfixed verified high defect'],
    endpoint: 'review',
  });
  await setGrant(f.h.store, { id: taskId, repository_id: '101' }, ['review'], 'role:manager', null);

  const taskRow = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  const redactor = new Redactor();
  const guard = async () => {};
  const workspace = new Workspace(f.h.store, manager, taskRow, redactor, guard, () => {});
  await workspace.call('init', { type: 'workspace_init' });
  await workspace.write('seed-file', 'src/parser.ts', Buffer.from('const a = 1;\nconst b = 2;\nexport { a };\n'));
  assert.equal((await workspace.call('seed-git', {
    type: 'workspace_command',
    command: 'git init -q && git add src/parser.ts && git -c user.name=Fixture -c user.email=fixture@example.test commit -qm baseline',
    timeout_ms: 10000,
  })).exit_code, 0);

  const spaces = roleWorkspaces(workspace);
  let offeredSubmitSchema = null;
  let seq = 0;
  f.state.decide = (_payload, body) => {
    const toolNames = (body.tools ?? []).map(tool => tool.function.name);
    if (toolNames.includes('nominate_delivery')) {
      const receipts = body.messages
        .filter(m => m.role === 'tool')
        .map(m => JSON.parse(typeof m.content === 'string' ? m.content : m.content.map(c => c.text ?? '').join('')));
      const delegated = receipts.find(r => r.result_ref);
      if (delegated) return call('nominate_delivery', { result_ref: delegated.result_ref }, 'm-nom-' + ++seq);
      return call('delegate_role', { role: 'reviewer', purpose: 'Review PR #7 and verify peer high-severity defect', refs: [] }, 'm-del-' + ++seq);
    }
    const submitTool = (body.tools ?? []).find(tool => tool.function.name === 'submit_role_result');
    assert.ok(submitTool, 'delegated reviewer must receive submit_role_result');
    offeredSubmitSchema = submitTool.function.parameters;
    return call('submit_role_result', {
      summary: 'No independent defects found by LaunchPad; holding merge gate for verified unfixed high-severity defect raised by @carol in https://github.invalid/fixture/project-101/pull/7#pullrequestreview-901.',
      findings: [],
      verdict: 'veto',
      inspected_scope: ['src/parser.ts'],
      unknowns: [],
    }, 'r-sub-' + ++seq);
  };

  const nominated = await runTeam({
    store: f.h.store,
    task: taskRow,
    redactor,
    guard,
    system: 'Coordinate PR review',
    prompt: JSON.stringify({ target: { type: 'pr', number: 7 } }),
    tools: [postReviewTool],
    execute: async () => ({ error: 'unexpected_tool' }),
    finish: {
      name: 'post_review',
      validate: value => {
        const checked = validateReviewDelivery(taskRow, value);
        if (checked.ok === false) throw new Error(JSON.stringify(checked.error));
        return { summary: checked.value.summary, delivery: 'review', review_delivery: checked.value };
      },
    },
    finalizationTools: ['post_review'],
  }, { ...spaces, workspace, entry: 'review' });

  assert.ok(offeredSubmitSchema, 'delegated reviewer must have run');
  assert.equal(offeredSubmitSchema.additionalProperties, false);
  assert.deepEqual(offeredSubmitSchema.properties.verdict?.enum, ['pass', 'veto']);
  assert.equal(nominated.delivery, 'review');
  assert.equal(nominated.review_delivery.verdict, 'veto');
  assert.deepEqual(nominated.review_delivery.findings, []);

  const published = await publishReviewDelivery(f.h.store, taskRow, nominated.review_delivery, redactor, guard, () => {}, f.githubUrl);
  assert.equal(published.ok, true);
  assert.equal(published.blocking, true);
  assert.equal(published.verdict, 'veto');
  assert.equal(published.review_event, 'REQUEST_CHANGES');
  assert.equal(published.check_run?.conclusion, 'action_required');
  assert.equal(f.ghState.reviews.some(r => r.state === 'CHANGES_REQUESTED'), true);
  assert.equal(f.ghState.reviews.every(r => (r.comments ?? []).length === 0), true, 'delegated veto-only review must publish 0 inline comments');

  const finalResult = { ...nominated, ...published, reviewed_sha: HEAD_A };
  await seed(f.h.store, "UPDATE tasks SET status='succeeded', phase='done', result=?, updated_at=? WHERE id=?", JSON.stringify(finalResult), at, taskId);
  await seed(f.h.store, `INSERT INTO task_history(task_id,type,actor,source_ref,caused_by,data,created_at) VALUES(?,'delivery','framework','task_history:delegated-veto','[]',?,?)`, taskId, JSON.stringify(finalResult), at);

  const blocking = await querySameHeadBotReviewBlocking(f.h.store, '101', 7, HEAD_A);
  assert.ok(blocking && blocking.blocking === true, 'delegated veto must activate same-head blocking state');
  assert.equal(blocking.has_changes_requested, true);
  assert.equal(blocking.has_blocking_check_run, true);
  assert.equal(blocking.pending_blockers.length, 1);
});
