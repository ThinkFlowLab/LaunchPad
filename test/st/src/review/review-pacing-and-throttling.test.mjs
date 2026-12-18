import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { GitHub } from '../../../../dist/github/client.js';
import { Publisher } from '../../../../dist/github/publisher.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { configureGithubPacing, DISABLED_GITHUB_PACING } from '../../../../dist/github/pacer.js';
import { configureReviewPacing, recordReviewPublishState } from '../../../../dist/review/pacing.js';
import { blockedUntil, rateLimitView } from '../../../../dist/github/rate-limits.js';
import { publishReviewDelivery } from '../../../../dist/tasks/github-write.js';
import { configureDispatch, Dispatcher, ruleDecider } from '../../../../dist/dispatch/worker.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { scriptedRoles } from '../../../fixtures/scripted-roles.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

const restorePacing = () => {
  configureGithubPacing({ ...DISABLED_GITHUB_PACING, now: undefined, sleep: undefined });
  configureReviewPacing({ pushDebounceMs: 0, maxPushDebounceMs: 0, reviewCooldownMs: 0, maxRoundsPerHour: 0, burstCooldownMs: 0, now: undefined });
};

test('executePostReview skips redundant label POST when review_label is already present and skips no-op summary PATCH when unchanged', async t => {
  t.after(restorePacing);
  const head = 'a'.repeat(40);
  const state = {
    labels: [],
    comments: [],
    labelPosts: 0,
    commentPosts: 0,
    commentPatches: 0,
    nextId: 100,
  };
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const path = new URL(req.url, 'http://fixture').pathname;
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/user') return send({ id: 999, login: 'dept-bot' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    if (path === '/repos/fixture/project-101/pulls/7') {
      return send({
        number: 7,
        state: 'open',
        draft: false,
        title: 'Parser fix',
        body: 'Fixes parser',
        head: { sha: head, ref: 'feat/parser' },
        base: { ref: 'main' },
        labels: state.labels.map(name => ({ name })),
      });
    }
    if (path === '/repos/fixture/project-101/pulls/7/files') return send([]);
    if (path === '/repos/fixture/project-101/issues/7/comments' && req.method === 'POST') {
      state.commentPosts += 1;
      const c = { id: state.nextId++, body: body.body, user: { id: 999 }, html_url: `https://github.invalid/pull/7#issuecomment-${state.nextId}` };
      state.comments.push(c);
      return send(c, 201);
    }
    if (path === '/repos/fixture/project-101/issues/7/comments' && req.method === 'GET') return send(state.comments);
    const patchMatch = /^\/repos\/fixture\/project-101\/issues\/comments\/(\d+)$/.exec(path);
    if (patchMatch && req.method === 'PATCH') {
      state.commentPatches += 1;
      const c = state.comments.find(x => String(x.id) === patchMatch[1]);
      if (!c) return send({ message: 'Not Found' }, 404);
      c.body = body.body;
      return send(c, 200);
    }
    if (path === '/repos/fixture/project-101/issues/7/labels' && req.method === 'POST') {
      state.labelPosts += 1;
      for (const name of body.labels || []) if (!state.labels.includes(name)) state.labels.push(name);
      return send(state.labels.map(name => ({ name })), 200);
    }
    return send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;

  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await seed(h.store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES('rev-1','101','task.request','running','Review PR #7',7,?,?)",
    head,
    JSON.stringify({ generic: true, intent: 'review', target: { type: 'pr', number: 7, ref: head }, round: 1 }),
  );
  const task1 = copyGet(h.store, "SELECT * FROM tasks WHERE id='rev-1'");
  await setGrant(h.store, task1, ['review'], 'role:manager', null);

  const logs = [];
  const baseNormalized = summary => ({
    target: { type: 'pr', number: 7 },
    summary,
    findings: [],
    resolved_comments: [],
    labels: [],
    requires_code_change: false,
    clarification_required: false,
  });
  const res1 = await publishReviewDelivery(
    h.store,
    task1,
    baseNormalized('Clean change with no issues.'),
    new Redactor(),
    async () => {},
    entry => logs.push(entry),
    url,
  );
  assert.equal(res1.ok, true);
  assert.equal(state.commentPosts, 1);
  assert.equal(state.commentPatches, 0);
  assert.equal(state.labelPosts, 1, 'round 1 applies bot-reviewed once');
  assert.deepEqual(state.labels, ['bot-reviewed']);

  // Round 2 on the exact same head and identical semantic summary: skips BOTH label POST and no-op summary PATCH.
  await seed(h.store, "UPDATE tasks SET input=json_set(input,'$.round',2) WHERE id='rev-1'");
  const task2 = copyGet(h.store, "SELECT * FROM tasks WHERE id='rev-1'");
  const res2 = await publishReviewDelivery(
    h.store,
    task2,
    baseNormalized('Clean change with no issues.'),
    new Redactor(),
    async () => {},
    entry => logs.push(entry),
    url,
  );
  assert.equal(res2.ok, true);
  assert.equal(state.labelPosts, 1, 'round 2 must not re-POST existing bot-reviewed label');
  assert.equal(state.commentPatches, 0, 'round 2 with unchanged summary skips redundant PATCH');
  assert.ok(res2.summary_url, 'skipped unchanged summary keeps existing summary_url');
  assert.ok(logs.some(l => l.type === 'summary_comment_unchanged'));

  // Round 3 with updated summary text: edits summary in place via PATCH, still 0 extra label POSTs.
  await seed(h.store, "UPDATE tasks SET input=json_set(input,'$.round',3) WHERE id='rev-1'");
  const task3 = copyGet(h.store, "SELECT * FROM tasks WHERE id='rev-1'");
  const res3 = await publishReviewDelivery(
    h.store,
    task3,
    baseNormalized('Found one edge case after discussion.'),
    new Redactor(),
    async () => {},
    entry => logs.push(entry),
    url,
  );
  assert.equal(res3.ok, true);
  assert.equal(state.labelPosts, 1, 'round 3 still skips already-present bot-reviewed label');
  assert.equal(state.commentPatches, 1, 'round 3 with changed summary sends PATCH');
});

test('GitHub client paces writes, exposes pacing telemetry in rateLimitView, defers over-budget writes, and catches GraphQL secondary limits', async t => {
  t.after(restorePacing);
  const writes = [];
  let graphqlMode = 'ok';
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, 'http://fixture').pathname;
    const send = (value, status = 200) => {
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': '4990',
        'x-ratelimit-reset': String(Math.floor((Date.now() + 3600_000) / 1000)),
        'x-ratelimit-resource': path === '/graphql' ? 'graphql' : 'core',
      });
      res.end(JSON.stringify(value));
    };
    if (path === '/user') return send({ id: 77, login: 'paced-bot' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    if (path === '/repos/fixture/project-101/issues/1/comments' && req.method === 'POST') {
      writes.push({ at: Date.now(), body: JSON.parse(raw) });
      return send({ id: writes.length, html_url: 'https://github.invalid/c/' + writes.length }, 201);
    }
    if (path === '/graphql') {
      if (graphqlMode === 'secondary') {
        return send({ errors: [{ message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }] });
      }
      return send({ data: { viewer: { login: 'paced-bot' } } });
    }
    return send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;

  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');

  configureGithubPacing({
    minWriteIntervalMs: 40,
    maxWritesPerMinute: 2,
    maxWritesPerHour: 400,
    maxPointsPerMinute: 720,
    maxReadConcurrency: 2,
    maxInlineWaitMs: 500,
  });

  const gh = new GitHub(h.store, copyGet(h.store, "SELECT * FROM repositories WHERE id='101'"), new Redactor(), async () => {}, url);
  await gh.connect(false);

  // Two concurrent writes serialize and space by >= 35ms (minWriteIntervalMs=40ms).
  await Promise.all([
    gh.request('POST', gh.path('/issues/1/comments'), { body: 'first' }),
    gh.request('POST', gh.path('/issues/1/comments'), { body: 'second' }),
  ]);
  assert.equal(writes.length, 2);
  assert.ok(writes[1].at - writes[0].at >= 30, `expected serialized spacing, got ${writes[1].at - writes[0].at}ms`);

  // Third write hits maxWritesPerMinute=2 (> 500ms wait) -> defers cleanly as github_rate_limited without hitting server.
  await assert.rejects(
    gh.request('POST', gh.path('/issues/1/comments'), { body: 'third' }),
    err => err.code === 'github_rate_limited' && err.state === 'retry_wait' && /平台排队限流/.test(err.detail),
  );
  assert.equal(writes.length, 2, 'deferred write must not hit GitHub');

  // rateLimitView includes live pacing telemetry for the bucket.
  const view = await rateLimitView(h.store);
  const bucketView = view.accounts[0].buckets[0];
  assert.equal(bucketView.pacing.writes_last_minute, 2);
  assert.equal(bucketView.pacing.limits.max_writes_per_minute, 2);

  // GraphQL secondary rate limit on HTTP 200 records limited_until and escalates on repeated hits without 200 resetting strikes.
  graphqlMode = 'secondary';
  const gBucket = { key: 'user:' + a.id, kind: 'user', account_id: a.id };
  const t1 = Date.now();
  await assert.rejects(
    gh.graphql('query{viewer{login}}', {}),
    err => err.code === 'github_rate_limited' && err.state === 'retry_wait',
  );
  const firstUntil = await blockedUntil(h.store, gBucket, t1, 'graphql');
  assert.ok(firstUntil >= t1 + 55_000 && firstUntil <= t1 + 70_000, `expected ~1m first GraphQL backoff, got ${firstUntil - t1}ms`);

  // Clear persisted limited_until to simulate expiry, then hit a second GraphQL 200 secondary limit -> escalates to ~2m.
  await h.store.pg.sql`UPDATE github_rate_limits SET limited_until=0 WHERE bucket=${gBucket.key} AND resource='graphql'`;
  const t2 = Date.now();
  await assert.rejects(
    gh.graphql('query{viewer{login}}', {}),
    err => err.code === 'github_rate_limited' && err.state === 'retry_wait',
  );
  const secondUntil = await blockedUntil(h.store, gBucket, t2, 'graphql');
  assert.ok(secondUntil >= t2 + 115_000 && secondUntil <= t2 + 130_000, `expected ~2m escalated GraphQL backoff, got ${secondUntil - t2}ms`);

  // A successful GraphQL query resets the strike counter back to ~1m.
  await h.store.pg.sql`UPDATE github_rate_limits SET limited_until=0 WHERE bucket=${gBucket.key} AND resource='graphql'`;
  graphqlMode = 'ok';
  const viewer = await gh.graphql('query{viewer{login}}', {});
  assert.equal(viewer.viewer.login, 'paced-bot');
  graphqlMode = 'secondary';
  const t3 = Date.now();
  await assert.rejects(gh.graphql('query{viewer{login}}', {}), err => err.code === 'github_rate_limited');
  const resetUntil = await blockedUntil(h.store, gBucket, t3, 'graphql');
  assert.ok(resetUntil >= t3 + 55_000 && resetUntil <= t3 + 70_000, `expected reset ~1m GraphQL backoff, got ${resetUntil - t3}ms`);
});

test('PR push debounce, review cooldown, @bot immediate wakeup, and edited-comment routing to Manager work end-to-end', async t => {
  configureDispatch(null);
  t.after(() => {
    configureDispatch(ruleDecider);
    restorePacing();
  });

  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await scriptedRoles(h.store, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });

  const managerCalls = [];
  const provider = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    managerCalls.push(JSON.parse(raw));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'm1', type: 'function', function: { name: 'ignore_event', arguments: JSON.stringify({ reason: '仅格式修改，忽略' }) } }] } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }));
  });
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  t.after(() => new Promise(resolve => { provider.close(resolve); provider.closeAllConnections(); }));
  const model = (await admin('/api/models', 'POST', { repository_id: '101', model_name: 'Mgr', api_url: `http://127.0.0.1:${provider.address().port}/v1`, api_key: 'k' })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { model_id: model.id });

  let now = Date.parse('2026-12-05T12:00:00.000Z');
  configureReviewPacing({
    pushDebounceMs: 60_000,
    maxPushDebounceMs: 180_000,
    reviewCooldownMs: 300_000,
    maxRoundsPerHour: 4,
    burstCooldownMs: 900_000,
    now: () => now,
  });

  const dispatcher = new Dispatcher(h.store);
  const runDispatch = async () => { dispatcher.tick(); await dispatcher.idle(); };
  const alice = { type: 'User', login: 'alice', id: 5 };
  const sha1 = '1'.repeat(40), sha2 = '2'.repeat(40), sha3 = '3'.repeat(40);
  const pr = sha => ({ number: 21, state: 'open', draft: false, title: 'Feature', body: 'Adds feature', user: alice, head: { sha, ref: 'feat' }, base: { ref: 'main' } });

  // 1) Initial push on PR without existing task -> debounced 60s.
  await queueWebhook(h.store, '101', 'pull_request', { action: 'synchronize', before: '0'.repeat(40), pull_request: pr(sha1), sender: alice }, 'push-1');
  await runDispatch();
  let task = copyGet(h.store, "SELECT * FROM tasks WHERE object_number=21");
  assert.equal(task.status, 'queued');
  assert.equal(task.next_run_at, now + 60_000);

  // 2) Second push 30s later coalesces into the same queued review task and slides debounce forward.
  now += 30_000;
  await queueWebhook(h.store, '101', 'pull_request', { action: 'synchronize', before: sha1, pull_request: pr(sha2), sender: alice }, 'push-2');
  await runDispatch();
  task = copyGet(h.store, "SELECT * FROM tasks WHERE object_number=21");
  assert.equal(task.next_run_at, now + 60_000);
  assert.equal(JSON.parse(task.input).move_to_sha, sha2);

  // 3) Edited comment while task is active MUST NOT be auto-merged by standing rule continue_active: it goes to Manager.
  await queueWebhook(h.store, '101', 'issue_comment', {
    action: 'edited',
    sender: alice,
    issue: { number: 21, state: 'open', title: 'Feature', body: 'Adds feature', user: alice, pull_request: {} },
    comment: { id: 501, body: 'Small wording tweak.', author_association: 'MEMBER' },
    changes: { body: { from: 'Small wording tweek.' } },
  }, 'edit-501', pr(sha2));
  await runDispatch();
  const editEvent = copyGet(h.store, "SELECT * FROM dispatch_events WHERE delivery_id='edit-501'");
  assert.equal(editEvent.rule, null, 'edited comment must reach Manager instead of standing rule continue_active');
  assert.equal(editEvent.decision, 'ignore');
  assert.equal(managerCalls.length, 1);

  // 4) Mark round 1 published now; a follow-up push 10s later waits reviewCooldownMs (5m - 10s = 290s).
  await recordReviewPublishState(h.store, '101', 21, 'sum-1', now);
  await seed(h.store, "UPDATE tasks SET status='succeeded', review_update_cursor=coalesce((SELECT max(id) FROM review_updates WHERE task_id=tasks.id),0), updated_at=? WHERE id=?", new Date(now).toISOString(), task.id);
  now += 10_000;
  await queueWebhook(h.store, '101', 'pull_request', { action: 'synchronize', before: sha2, pull_request: pr(sha3), sender: alice }, 'push-3');
  await runDispatch();
  task = copyGet(h.store, "SELECT * FROM tasks WHERE object_number=21");
  assert.equal(task.status, 'queued');
  assert.equal(JSON.parse(task.input).round, 2);
  assert.equal(task.next_run_at, now + 290_000, 'round 2 waits out remaining 5m post-review cooldown');

  // 5) Explicit @bot mention while waiting in cooldown immediately wakes the queued review (next_run_at = 0).
  // idle() leaves a follow-up poll scheduled. Drain it before handing the mention to the simulated Manager.
  await dispatcher.close();
  await queueWebhook(h.store, '101', 'issue_comment', {
    action: 'created',
    sender: alice,
    issue: { number: 21, state: 'open', title: 'Feature', body: 'Adds feature', user: alice, pull_request: {} },
    comment: { id: 502, body: '@bot please check now', author_association: 'MEMBER' },
  }, 'mention-502', pr(sha3));
  // Standing rule does not cover pull_request.mention; Manager continues the queued task.
  await seed(h.store, 'UPDATE tasks SET next_run_at=? WHERE id=?', now + 290_000, task.id);
  const mentionEv = copyGet(h.store, "SELECT * FROM dispatch_events WHERE delivery_id='mention-502'");
  assert.ok(mentionEv);
  assert.equal(mentionEv.state, 'pending');
  // Simulate Manager deciding continue on the mention event directly via ruleDecider.
  const { applyDecision, dispatchContext } = await import('../../../../dist/dispatch/store.js');
  const ctx = await dispatchContext(h.store, mentionEv);
  await applyDecision(h.store, mentionEv, { decision: 'continue', option_ids: [ctx.continuations[0].id], reason: '回应 @bot', model: 'Mgr' }, null);
  task = copyGet(h.store, "SELECT * FROM tasks WHERE object_number=21");
  assert.equal(task.next_run_at, 0, '@bot mention immediately clears review cooldown');
});
