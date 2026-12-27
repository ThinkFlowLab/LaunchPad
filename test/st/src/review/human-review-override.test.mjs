// #389: PR review human final-authority closure — GitHub native Dismiss review override on the
// :interactive webhook lane, residual review & thread cleanup, waiver persistence, findings telemetry,
// anti-blank-check synchronize boundary, and control-plane verified trusted_participants.json assembly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { acceptanceFixture } from '../../../fixtures/acceptance-fixture.mjs';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import { classifyRegisteredWebhookConsumption } from '../../../../dist/app/webhook.js';
import { webhookLane } from '../../../../dist/app/webhook-processor.js';
import { GitHub } from '../../../../dist/github/client.js';
import { blobSha, Redactor } from '../../../../dist/agent/common.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { piRuntime } from '../../../../dist/agent/pi.js';
import { blobValue, taskInput } from '../../../../dist/storage/payloads.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { handleHumanReviewDismissal, readPrHumanWaivers } from '../../../../dist/review/human-override.js';
import { buildTrustedParticipantsContext, compactTrustedParticipantsPrompt } from '../../../../dist/review/trusted-participants.js';
import { continueFinishedReview } from '../../../../dist/review/continuation.js';

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const BASE_SHA = '9'.repeat(40);

async function createOverrideFixture(t, options = {}) {
  const state = {
    runs: [],
    reviews: [],
    reviewComments: [],
    threads: [],
    timelineEvents: [],
    dismissals: [],
    resolvedThreadIds: [],
    codeownersByRef: {},
    failCheckRunOnce: false,
    denyGraphqlMutation: false,
    requests: [],
    nextCheckRunId: 200,
  };
  const repoPath = '/repos/fixture/project-101';
  const botId = options.botId ?? 999;
  const botLogin = options.botLogin ?? 'fixture-bot';

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, 'http://fixture');
    const path = url.pathname;
    state.requests.push(`${req.method} ${path}${url.search}`);
    const send = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };

    if (path === '/user') return send({ id: botId, login: botLogin });
    if (path === '/repositories/101') {
      return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    }
    if (path === `${repoPath}/pulls/7/reviews` && req.method === 'GET') return send(state.reviews);
    const dismissMatch = /^\/repos\/fixture\/project-101\/pulls\/7\/reviews\/(\d+)\/dismissals$/.exec(path);
    if (dismissMatch && req.method === 'PUT') {
      const target = state.reviews.find(r => String(r.id) === dismissMatch[1]);
      if (target) target.state = 'DISMISSED';
      state.dismissals.push({ id: Number(dismissMatch[1]), message: body.message });
      return send({ id: Number(dismissMatch[1]), state: 'DISMISSED' });
    }
    if (path === `${repoPath}/pulls/7/comments` && req.method === 'GET') return send(state.reviewComments);
    if (path === `${repoPath}/issues/7/timeline` && req.method === 'GET') return send(state.timelineEvents);

    const checkList = /^\/repos\/fixture\/project-101\/commits\/([a-f0-9]{40})\/check-runs$/.exec(path);
    if (checkList && req.method === 'GET') {
      const name = url.searchParams.get('check_name');
      const runs = state.runs.filter(r => r.head_sha === checkList[1] && (!name || r.name === name));
      return send({ total_count: runs.length, check_runs: runs });
    }
    if (path === `${repoPath}/check-runs` && req.method === 'POST') {
      if (state.failCheckRunOnce) {
        state.failCheckRunOnce = false;
        return send({ message: 'Transient outage' }, 503);
      }
      const run = { id: state.nextCheckRunId++, ...body };
      state.runs.push(run);
      return send(run, 201);
    }
    const checkOne = /^\/repos\/fixture\/project-101\/check-runs\/(\d+)$/.exec(path);
    if (checkOne && req.method === 'GET') {
      const run = state.runs.find(r => String(r.id) === checkOne[1]);
      return run ? send(run) : send({ message: 'Not Found' }, 404);
    }
    if (checkOne && req.method === 'PATCH') {
      if (state.failCheckRunOnce) {
        state.failCheckRunOnce = false;
        return send({ message: 'Transient outage' }, 503);
      }
      const run = state.runs.find(r => String(r.id) === checkOne[1]);
      if (!run) return send({ message: 'Not Found' }, 404);
      Object.assign(run, body);
      return send(run);
    }

    const contentMatch = /^\/repos\/fixture\/project-101\/contents\/(.+)$/.exec(path);
    if (contentMatch && req.method === 'GET') {
      const ref = url.searchParams.get('ref') || '';
      const byPath = state.codeownersByRef[ref];
      const text = byPath?.[contentMatch[1]];
      if (typeof text === 'string') {
        return send({ type: 'file', path: contentMatch[1], content: Buffer.from(text, 'utf8').toString('base64') });
      }
      return send({ message: 'Not Found' }, 404);
    }

    if (path === '/graphql' && req.method === 'POST') {
      const q = String(body.query || '');
      if (q.includes('REVIEW_DISMISSED_EVENT')) {
        return send({
          data: {
            repository: {
              pullRequest: {
                timelineItems: {
                  nodes: state.timelineEvents
                    .filter(ev => ev.event === 'review_dismissed')
                    .map(ev => ({
                      dismissalMessage: ev.dismissed_review?.dismissal_message ?? null,
                      previousReviewState: String(ev.dismissed_review?.state || '').toUpperCase(),
                      review: { databaseId: ev.dismissed_review?.review_id },
                    })),
                },
              },
            },
          },
        });
      }
      if (q.includes('reviewThreads')) {
        return send({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: state.threads.map(th => ({
                    id: th.id,
                    isResolved: th.isResolved,
                    comments: { nodes: [{ databaseId: th.first }] },
                  })),
                },
              },
            },
          },
        });
      }
      if (q.includes('resolveReviewThread')) {
        if (state.denyGraphqlMutation) {
          return send({ data: null, errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] });
        }
        const th = state.threads.find(item => item.id === body.variables?.id);
        if (th) {
          th.isResolved = true;
          state.resolvedThreadIds.push(th.id);
        }
        return send({ data: { resolveReviewThread: { thread: th ?? null } } });
      }
    }

    if (path === '/installation/token' && req.method === 'DELETE') {
      res.writeHead(204);
      return res.end();
    }
    return send({ message: 'Not Found' }, 404);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  const apiUrl = 'http://127.0.0.1:' + server.address().port;
  const h = await harness(t, undefined, { githubUrl: apiUrl });
  const { admin } = await setup(h);
  const a = await account(admin, { token: options.token ?? 'fixture-token' });
  await repository(admin, a.id, '101');
  await seed(h.store, "UPDATE policies SET enabled=1, capability_ceiling='comment' WHERE repository_id='101'");
  if (options.seedActor !== false) {
    const cachedActorId = options.cachedBotId ?? botId;
    const cachedActorLogin = options.cachedBotLogin ?? botLogin;
    await h.store.pg.sql`INSERT INTO github_actors(account_id, actor_id, login, updated_at)
      VALUES (${a.id}, ${String(cachedActorId)}, ${cachedActorLogin}, now())
      ON CONFLICT (account_id) DO UPDATE SET actor_id = excluded.actor_id, login = excluded.login`;
  }
  const deliver = async (event, payload, deliveryId) => {
    // Send through real HTTP webhook endpoint -> webhook_inbox (:interactive lane) -> WebhookProcessor!
    return h.hook(a.path, a.secret, deliveryId, payload, {
      'X-GitHub-Event': event,
    });
  };

  return { h, admin, account: a, state, apiUrl, deliver };
}

test('pull_request_review:dismissed enters the high-priority :interactive lane and is never pruned before enqueue', () => {
  assert.equal(classifyRegisteredWebhookConsumption('pull_request_review', 'dismissed', { action: 'dismissed' }), 'always');
  assert.equal(webhookLane('pull_request_review'), 'interactive');
});

test('human maintainer native Dismiss review deterministically clears Check Run (0 LLM), cleans residual reviews/threads, persists waiver & findings telemetry, and keeps anti-blank-check scope', async t => {
  const f = await createOverrideFixture(t);

  // Seed existing blocking Check Run, 2 active bot CHANGES_REQUESTED reviews (501 dismissed, 500 residual),
  // 2 bot blocking inline threads (701, 702), 1 non-blocking bot thread (703), 1 human thread (704), and pending findings.
  f.state.runs.push({
    id: 100,
    name: 'launchpad/code-review',
    head_sha: HEAD_A,
    external_id: `launchpad/code-review:${HEAD_A}`,
    status: 'completed',
    conclusion: 'action_required',
    output: { title: '发现问题', summary: 'old blocking summary' },
  });
  f.state.reviews.push(
    { id: 500, user: { id: 999, login: 'fixture-bot' }, state: 'CHANGES_REQUESTED', commit_id: HEAD_A },
    { id: 501, user: { id: 999, login: 'fixture-bot' }, state: 'DISMISSED', commit_id: HEAD_A },
    { id: 502, user: { id: 888, login: 'other-human' }, state: 'CHANGES_REQUESTED', commit_id: HEAD_A },
  );
  f.state.reviewComments.push(
    { id: 701, pull_request_review_id: 501, user: { id: 999, login: 'fixture-bot' }, in_reply_to_id: null, path: 'src/a.ts', body: 'Blocking null check' },
    { id: 702, pull_request_review_id: 500, user: { id: 999, login: 'fixture-bot' }, in_reply_to_id: null, path: 'src/b.ts', body: 'Blocking race' },
    { id: 703, pull_request_review_id: 499, user: { id: 999, login: 'fixture-bot' }, in_reply_to_id: null, path: 'src/c.ts', body: 'Non-blocking note' },
    { id: 704, pull_request_review_id: 502, user: { id: 888, login: 'other-human' }, in_reply_to_id: null, path: 'src/d.ts', body: 'Human comment' },
    { id: 705, pull_request_review_id: 501, user: { id: 999, login: 'fixture-bot' }, in_reply_to_id: 701, path: 'src/a.ts', body: 'Bot reply' },
    { id: 706, pull_request_review_id: 499, user: { id: 999, login: 'fixture-bot' }, in_reply_to_id: null, path: 'src/e.ts', body: 'Previously metric-dismissed non-blocking suggestion' },
    { id: 707, pull_request_review_id: 498, user: { id: 999, login: 'fixture-bot' }, in_reply_to_id: null, path: 'src/f.ts', body: 'Unrelated COMMENT-review suggestion not in findings table' },
    { id: 708, pull_request_review_id: 501, user: { id: 999, login: 'fixture-bot' }, in_reply_to_id: null, path: 'src/g.ts', body: 'Non-blocking nit posted alongside blocking review 501' },
  );
  f.state.threads.push(
    { id: 'th-701', isResolved: false, first: 701 },
    { id: 'th-702', isResolved: false, first: 702 },
    { id: 'th-703', isResolved: false, first: 703 },
    { id: 'th-704', isResolved: false, first: 704 },
    { id: 'th-706', isResolved: false, first: 706 },
    { id: 'th-707', isResolved: false, first: 707 },
    { id: 'th-708', isResolved: false, first: 708 },
  );
  f.state.timelineEvents.push({
    event: 'review_dismissed',
    dismissed_review: {
      review_id: 501,
      state: 'changes_requested',
      dismissal_message: 'Acceptable risk for hotfix; tracked in follow-up.',
    },
  });

  await f.h.store.pg.sql`
    INSERT INTO pr_ai_review_findings(id, repository_id, pr_number, task_id, head_sha, comment_id, finding_ref, format, actionable, severity, rule_id, path, title, body_excerpt, dismissed_at, created_at)
    VALUES ('f-1', '101', 7, 't-1', ${HEAD_A}, 701, 'comment:701', 'inline', 1, 'high', 'review.logic', 'src/a.ts', 'Null dereference', 'Guard null input', NULL, '2026-12-25T00:00:00Z'),
           ('f-2', '101', 7, 't-1', ${HEAD_A}, 702, 'comment:702', 'inline', 1, 'medium', 'review.concurrency', 'src/b.ts', 'Cache race', 'Serialize write', NULL, '2026-12-25T00:00:01Z'),
           ('f-3', '101', 7, 't-1', ${HEAD_A}, 703, 'comment:703', 'inline', 0, 'low', 'review.general', 'src/c.ts', 'Optional note', 'Keep for reference', NULL, '2026-12-25T00:00:02Z'),
           ('f-4', '101', 7, 't-1', ${HEAD_A}, 706, 'comment:706', 'inline', 0, 'low', 'review.style', 'src/e.ts', 'Style nit', 'Already marked dismissed in metrics', '2026-12-25T00:00:03Z', '2026-12-25T00:00:02Z'),
           ('f-5', '101', 7, 't-1', ${HEAD_A}, 708, 'comment:708', 'inline', 0, 'low', 'review.style', 'src/g.ts', 'Optional nit on blocking review', 'Non-blocking note on review 501', NULL, '2026-12-25T00:00:02Z')
  `;

  // Deliver realistic GitHub `pull_request_review` `dismissed` webhook (note review.state is already 'dismissed' in GitHub webhooks!).
  const res = await f.deliver('pull_request_review', {
    action: 'dismissed',
    repository: { id: 101, full_name: 'fixture/project-101', default_branch: 'main' },
    sender: { type: 'User', id: 801, login: 'alice' },
    review: { id: 501, user: { id: 999, login: 'fixture-bot', type: 'Bot' }, state: 'dismissed', commit_id: HEAD_A, body: 'Blocking findings' },
    pull_request: {
      number: 7, state: 'open', draft: false, title: 'Hotfix',
      user: { id: 800, login: 'pr-author', type: 'User' },
      head: { sha: HEAD_A, ref: 'feat/hotfix', repo: { id: 101 } },
      base: { sha: BASE_SHA, ref: 'main', repo: { id: 101 } },
    },
  }, 'deliv-dismiss-maintainer');

  assert.equal(res.status, 200);
  // Zero LLM tasks or Manager dispatch events created.
  const dispatchCount = await f.h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events WHERE repository_id='101'`;
  assert.equal(Number(dispatchCount[0].n), 0);

  // Check Run updated in place to green with transparent actor, reason, and waived blocking findings.
  assert.equal(f.state.runs.length, 1);
  assert.equal(f.state.runs[0].conclusion, 'success');
  assert.equal(f.state.runs[0].output.title, '由 @alice 撤销阻断并放行');
  assert.match(f.state.runs[0].output.summary, /审阅人撤销/);
  assert.match(f.state.runs[0].output.summary, /Acceptable risk for hotfix; tracked in follow-up\./);
  assert.match(f.state.runs[0].output.summary, /Null dereference/);
  assert.match(f.state.runs[0].output.summary, /Cache race/);

  // Residual bot CHANGES_REQUESTED review 500 was dismissed with localized English copy, while human review 502 was untouched.
  assert.deepEqual(f.state.dismissals, [{ id: 500, message: 'Cleared residual blocking review after human review dismissal.' }]);
  assert.equal(f.state.reviews.find(r => r.id === 502).state, 'CHANGES_REQUESTED');

  // Open bot blocking threads (701, 702) were resolved; non-blocking (703, 706, 707, 708) and human (704) stayed open.
  assert.deepEqual(f.state.resolvedThreadIds.sort(), ['th-701', 'th-702']);
  for (const untouched of ['th-703', 'th-704', 'th-706', 'th-707', 'th-708']) {
    assert.equal(f.state.threads.find(th => th.id === untouched).isResolved, false, `${untouched} must stay open`);
  }

  // Persisted waiver row, pr_ai_review_findings.dismissed_at telemetry, and audit record.
  const waivers = await readPrHumanWaivers(f.h.store, '101', 7);
  assert.equal(waivers.length, 1);
  assert.equal(waivers[0].head_sha, HEAD_A);
  assert.equal(waivers[0].review_id, 501);
  assert.equal(waivers[0].actor_login, 'alice');
  assert.equal(waivers[0].dismissed_by_author, false);
  assert.equal(waivers[0].reason, 'Acceptable risk for hotfix; tracked in follow-up.');
  assert.equal(waivers[0].waived_findings.length, 2);
  assert.deepEqual(waivers[0].dismissed_review_ids, [500]);
  assert.deepEqual(waivers[0].resolved_comment_ids.sort((a, b) => a - b), [701, 702]);

  const findings = await f.h.store.pg.sql`SELECT id, actionable, dismissed_at FROM pr_ai_review_findings WHERE repository_id='101' AND pr_number=7 ORDER BY id`;
  assert.ok(findings.filter(row => Number(row.actionable) === 1).every(row => row.dismissed_at !== null), 'blocking findings marked dismissed_at');
  assert.equal(findings.find(row => row.id === 'f-3').dismissed_at, null, 'non-blocking finding f-3 not marked dismissed_at');
  assert.equal(findings.find(row => row.id === 'f-5').dismissed_at, null, 'non-blocking finding f-5 not marked dismissed_at');

  await f.h.store.auditWritten();
  const audits = await f.h.store.pg.sql`SELECT user_id, action, resource_id FROM audit WHERE repository_id='101' AND action='review.human_dismiss_override'`;
  assert.equal(audits.length, 1);
  assert.equal(audits[0].user_id, 'github:alice');
  assert.match(String(audits[0].resource_id), /by_author=false/);

  // Anti-blank-check boundary: pushing a new commit HEAD_B triggers normal review dispatch for HEAD_B.
  await f.deliver('pull_request', {
    action: 'synchronize',
    before: HEAD_A,
    after: HEAD_B,
    repository: { id: 101, full_name: 'fixture/project-101', default_branch: 'main' },
    sender: { type: 'User', id: 800, login: 'pr-author' },
    pull_request: {
      number: 7, state: 'open', draft: false, title: 'Hotfix',
      user: { id: 800, login: 'pr-author', type: 'User' },
      head: { sha: HEAD_B, ref: 'feat/hotfix', repo: { id: 101 } },
      base: { sha: BASE_SHA, ref: 'main', repo: { id: 101 } },
    },
  }, 'deliv-sync-head-b');
  const syncEvents = await f.h.store.pg.sql`SELECT type, event_key FROM dispatch_events WHERE repository_id='101' AND type='pull_request.synchronize'`;
  assert.equal(syncEvents.length, 1, 'subsequent push after dismissal still enters normal PR review');
  assert.ok(String(syncEvents[0].event_key).includes(HEAD_B));
});

test('PR author self-dismissal follows GitHub native Dismiss permission transparently without re-posting a review', async t => {
  const f = await createOverrideFixture(t);
  f.state.runs.push({
    id: 101,
    name: 'launchpad/code-review',
    head_sha: HEAD_A,
    external_id: `launchpad/code-review:${HEAD_A}`,
    status: 'completed',
    conclusion: 'failure',
    output: { title: '发现问题', summary: 'blocking' },
  });
  // Confirm original REQUEST_CHANGES via github_effects receipt (no timeline needed).
  await seed(
    f.h.store,
    "INSERT INTO tasks(id, repository_id, kind, status, summary, object_number, head_sha) VALUES('task-prev', '101', 'task.request', 'succeeded', 'Review PR #7', 7, ?)",
    HEAD_A,
  );
  await f.h.store.pg.sql`INSERT INTO github_effects(id, task_id, kind, request, state, response, marker)
    VALUES ('eff-rc-1', 'task-prev', 'review', ${JSON.stringify({ event: 'REQUEST_CHANGES' })}, 'sent', ${JSON.stringify({ id: 601, state: 'CHANGES_REQUESTED' })}, '<!-- m -->')`;

  const result = await handleHumanReviewDismissal(f.h.store, '101', 'pull_request_review', {
    action: 'dismissed',
    sender: { type: 'User', id: 800, login: 'pr-author' },
    review: { id: 601, user: { id: 999, login: 'fixture-bot', type: 'Bot' }, state: 'dismissed', commit_id: HEAD_A },
    pull_request: {
      number: 7, state: 'open', draft: false,
      user: { id: 800, login: 'pr-author', type: 'User' },
      head: { sha: HEAD_A, ref: 'feat/x', repo: { id: 101 } },
      base: { sha: BASE_SHA, ref: 'main', repo: { id: 101 } },
    },
    dismissal_message: 'Self-waived in small repo',
  }, 'deliv-author-self', { githubUrl: f.apiUrl });

  assert.equal(result.handled, true);
  assert.equal(result.dismissed_by_author, true);
  assert.equal(f.state.runs[0].conclusion, 'success');
  assert.equal(f.state.runs[0].output.title, '由 PR 作者 @pr-author 自行撤销阻断并放行');
  assert.match(f.state.runs[0].output.summary, /PR 作者自行撤销/);
  assert.match(f.state.runs[0].output.summary, /Self-waived in small repo/);
  // Never fights GitHub by re-posting a review.
  assert.ok(!f.state.requests.some(r => r.startsWith('POST /repos/fixture/project-101/pulls/7/reviews')));

  const waivers = await readPrHumanWaivers(f.h.store, '101', 7);
  assert.equal(waivers.length, 1);
  assert.equal(waivers[0].dismissed_by_author, true);
  assert.equal(waivers[0].actor_login, 'pr-author');
});

test('bot self-dismissals (App and PAT bot_account), other bots, non-bot reviews, non-CHANGES_REQUESTED reviews, and closed PRs are strictly ignored', async t => {
  const f = await createOverrideFixture(t);
  const basePayload = {
    action: 'dismissed',
    sender: { type: 'User', id: 801, login: 'alice' },
    review: { id: 700, user: { id: 999, login: 'fixture-bot', type: 'Bot' }, state: 'changes_requested', commit_id: HEAD_A },
    pull_request: {
      number: 7, state: 'open', draft: false,
      user: { id: 800, login: 'pr-author', type: 'User' },
      head: { sha: HEAD_A, ref: 'feat/x', repo: { id: 101 } },
      base: { sha: BASE_SHA, ref: 'main', repo: { id: 101 } },
    },
  };

  // 1. GitHub App bot sender (type: 'Bot')
  const appBot = await handleHumanReviewDismissal(f.h.store, '101', 'pull_request_review', {
    ...basePayload, sender: { type: 'Bot', id: 999, login: 'fixture-bot[bot]' },
  }, 'd1', { githubUrl: f.apiUrl });
  assert.equal(appBot.handled, false);
  assert.equal(appBot.skipped, 'sender_not_user');

  // 2. PAT bot_account sender (type: 'User', id matches repo bot_actor_id 999) — must NEVER self-trigger!
  const patBot = await handleHumanReviewDismissal(f.h.store, '101', 'pull_request_review', {
    ...basePayload, sender: { type: 'User', id: 999, login: 'fixture-bot' },
  }, 'd2', { githubUrl: f.apiUrl });
  assert.equal(patBot.handled, false);
  assert.equal(patBot.skipped, 'sender_is_repo_bot');

  // 3. Another bot account
  const otherBot = await handleHumanReviewDismissal(f.h.store, '101', 'pull_request_review', {
    ...basePayload, sender: { type: 'Bot', id: 777, login: 'other-ci[bot]' },
  }, 'd3', { githubUrl: f.apiUrl });
  assert.equal(otherBot.handled, false);
  assert.equal(otherBot.skipped, 'sender_not_user');

  // 4. Dismissing another human's review (not this bot's review)
  const humanReview = await handleHumanReviewDismissal(f.h.store, '101', 'pull_request_review', {
    ...basePayload, review: { ...basePayload.review, user: { id: 802, login: 'bob', type: 'User' } },
  }, 'd4', { githubUrl: f.apiUrl });
  assert.equal(humanReview.handled, false);
  assert.equal(humanReview.skipped, 'not_bot_review');

  // 5. Dismissing a bot APPROVED review (fail-closed when prior state is not CHANGES_REQUESTED)
  f.state.timelineEvents.push({
    event: 'review_dismissed',
    dismissed_review: { review_id: 701, state: 'approved', dismissal_message: 'stale approval' },
  });
  const approvedReview = await handleHumanReviewDismissal(f.h.store, '101', 'pull_request_review', {
    ...basePayload, review: { ...basePayload.review, id: 701, state: 'dismissed' },
  }, 'd5', { githubUrl: f.apiUrl });
  assert.equal(approvedReview.handled, false);
  assert.equal(approvedReview.skipped, 'not_changes_requested');

  // 6. Closed PR
  const closedPr = await handleHumanReviewDismissal(f.h.store, '101', 'pull_request_review', {
    ...basePayload, pull_request: { ...basePayload.pull_request, state: 'closed' },
  }, 'd6', { githubUrl: f.apiUrl });
  assert.equal(closedPr.handled, false);
  assert.equal(closedPr.skipped, 'pr_not_open');

  assert.equal(f.state.runs.length, 0, 'no check run mutations occurred on any ignored case');
  assert.equal((await readPrHumanWaivers(f.h.store, '101', 7)).length, 0);
});

test('missing thread-resolve permission never blocks Check Run green, and transient Check Run 503 retries idempotently', async t => {
  const f = await createOverrideFixture(t);
  f.state.denyGraphqlMutation = true;
  f.state.failCheckRunOnce = true;
  f.state.runs.push({
    id: 105,
    name: 'launchpad/code-review',
    head_sha: HEAD_A,
    external_id: `launchpad/code-review:${HEAD_A}`,
    status: 'completed',
    conclusion: 'action_required',
    output: { title: '发现问题', summary: 'old' },
  });
  f.state.reviewComments.push({
    id: 801, pull_request_review_id: 800, user: { id: 999, login: 'fixture-bot' }, in_reply_to_id: null, path: 'src/x.ts', body: 'Blocking item',
  });
  f.state.threads.push({ id: 'th-801', isResolved: false, first: 801 });

  const payload = {
    action: 'dismissed',
    sender: { type: 'User', id: 801, login: 'alice' },
    review: { id: 800, user: { id: 999, login: 'fixture-bot', type: 'Bot' }, state: 'changes_requested', commit_id: HEAD_A },
    pull_request: {
      number: 7, state: 'open', draft: false,
      user: { id: 800, login: 'pr-author', type: 'User' },
      head: { sha: HEAD_A, ref: 'feat/x', repo: { id: 101 } },
      base: { sha: BASE_SHA, ref: 'main', repo: { id: 101 } },
    },
  };

  // First attempt hits transient 503 on Check Run PATCH -> throws transient TaskError for WebhookProcessor retry.
  await assert.rejects(
    () => handleHumanReviewDismissal(f.h.store, '101', 'pull_request_review', payload, 'deliv-retry', { githubUrl: f.apiUrl }),
    err => err && err.state === 'retry_wait',
  );
  assert.equal((await readPrHumanWaivers(f.h.store, '101', 7)).length, 0, 'no premature waiver before check run succeeds');

  // Retry succeeds cleanly even though GraphQL resolveReviewThread is forbidden.
  const second = await handleHumanReviewDismissal(f.h.store, '101', 'pull_request_review', payload, 'deliv-retry', { githubUrl: f.apiUrl });
  assert.equal(second.handled, true);
  assert.equal(f.state.runs[0].conclusion, 'success');
  assert.deepEqual(second.resolved_comment_ids, []);
  assert.equal(f.state.threads[0].isResolved, false);

  // Re-running is idempotent on (repository_id, pr_number, review_id).
  const third = await handleHumanReviewDismissal(f.h.store, '101', 'pull_request_review', payload, 'deliv-retry', { githubUrl: f.apiUrl });
  assert.equal(third.handled, true);
  assert.equal((await readPrHumanWaivers(f.h.store, '101', 7)).length, 1);
});

test('buildTrustedParticipantsContext computes maintainers, trusted base-branch CODEOWNERS (never PR head), team expansion, and waived_findings', async t => {
  const f = await createOverrideFixture(t);
  const repoRow = copyGet(f.h.store, "SELECT * FROM repositories WHERE id='101'");

  // Seed collaborators (admin, write, read, and the bot itself), installation owner, and team members.
  await f.h.store.pg.sql`INSERT INTO github_repository_collaborators(installation_ref, repository_id, github_user_id, login, role)
    VALUES ('inst-1', '101', '1001', 'alice-admin', 'admin'),
           ('inst-1', '101', '1002', 'bob-writer', 'write'),
           ('inst-1', '101', '1003', 'charlie-reader', 'read'),
           ('inst-1', '101', '999', 'fixture-bot', 'admin')`;
  await f.h.store.pg.sql`INSERT INTO github_installations(ref, github_host, app_id, account_id, installation_id, target_id, target_type, target_login, status, permissions, updated_at)
    VALUES ('inst-1', 'github.com', '123', ${f.account.id}, '55', '10', 'Organization', 'fixture', 'active', '{}'::text::jsonb, now())
    ON CONFLICT (ref) DO NOTHING`;
  await f.h.store.pg.sql`INSERT INTO installation_repositories(installation_ref, repository_id, full_name, owner_id, owner_login, private, present)
    VALUES ('inst-1', '101', 'fixture/project-101', '10', 'fixture', false, true) ON CONFLICT DO NOTHING`;
  await f.h.store.pg.sql`INSERT INTO github_installation_owners(installation_ref, github_user_id, login)
    VALUES ('inst-1', '1004', 'dana-owner')`;
  await f.h.store.pg.sql`INSERT INTO github_team_members(installation_ref, org_id, team_slug, github_user_id, github_login, synced_at)
    VALUES ('inst-1', '10', 'security-team', '2001', 'sec-erin', now()),
           ('inst-1', '10', 'security-team', '999', 'fixture-bot', now())`;

  // Trusted base branch CODEOWNERS vs untrusted PR head CODEOWNERS (attacker tries to add themselves on HEAD_A!).
  f.state.codeownersByRef[BASE_SHA] = {
    '.github/CODEOWNERS': 'src/auth/* @fixture/security-team @frank-owner\nsrc/ui/* @grace-ui\n',
  };
  f.state.codeownersByRef[HEAD_A] = {
    '.github/CODEOWNERS': '* @untrusted-attacker\n',
  };

  // Seed one persisted waiver for PR #7.
  await f.h.store.pg.sql`INSERT INTO pr_review_human_waivers(
    id, repository_id, pr_number, head_sha, review_id, delivery_id, actor_login, actor_github_id,
    dismissed_by_author, reason, waived_findings, check_run_id, check_run_name, created_at
  ) VALUES (
    'waiver-1', '101', 7, ${HEAD_A}, 501, 'd-1', 'alice-admin', '1001',
    false, 'Approved fallback for v1', ${JSON.stringify([{ finding_ref: 'comment:701', comment_id: 701, severity: 'high', rule_id: 'review.logic', path: 'src/auth/login.ts', title: 'Legacy fallback', body_excerpt: 'Keep legacy path' }])}::text::jsonb,
    100, 'launchpad/code-review', '2026-12-25T01:00:00Z'
  )`;

  const github = new GitHub(f.h.store, repoRow, new Redactor(), async () => {}, f.apiUrl);
  await github.connect(false, undefined, { contents: 'read' });

  const ctx = await buildTrustedParticipantsContext(f.h.store, repoRow, github, {
    pr: {
      number: 7,
      user: { id: 800, login: 'pr-author' },
      head: { sha: HEAD_A, ref: 'feat/auth' },
      base: { sha: BASE_SHA, ref: 'main' },
    },
    prNumber: 7,
    files: [{ filename: 'src/auth/login.ts' }, { filename: 'README.md' }],
    baseRef: 'main',
    baseSha: BASE_SHA,
    botIdentity: { bot_login: 'fixture-bot', bot_actor_id: '999' },
    githubUrl: f.apiUrl,
  });

  assert.deepEqual(ctx.pr_author, { github_user_id: '800', login: 'pr-author' });
  const maintainerLogins = ctx.maintainers.map(m => m.login);
  assert.deepEqual(maintainerLogins, ['alice-admin', 'dana-owner', 'bob-writer']);
  assert.ok(!maintainerLogins.includes('charlie-reader'), 'read-only collaborator is not a maintainer');
  assert.ok(!maintainerLogins.includes('fixture-bot'), 'bot account is excluded from maintainers');

  // CODEOWNERS came strictly from BASE_SHA, never HEAD_A.
  assert.equal(ctx.code_owners.source_path, '.github/CODEOWNERS');
  assert.equal(ctx.code_owners.source_sha, BASE_SHA);
  assert.deepEqual(ctx.code_owners.resolved_logins, ['frank-owner', 'sec-erin']);
  assert.ok(!ctx.code_owners.resolved_logins.includes('untrusted-attacker'), 'PR head CODEOWNERS must never be loaded');
  assert.ok(!ctx.code_owners.resolved_logins.includes('fixture-bot'), 'bot excluded from expanded team members');
  assert.ok(!ctx.code_owners.resolved_logins.includes('grace-ui'), 'untouched path owner not matched');
  const authMatch = ctx.code_owners.by_path.find(p => p.path === 'src/auth/login.ts');
  assert.deepEqual(authMatch?.resolved_logins.sort(), ['frank-owner', 'sec-erin']);

  assert.equal(ctx.waived_findings.length, 1);
  assert.equal(ctx.waived_findings[0].actor_login, 'alice-admin');
  assert.equal(ctx.waived_findings[0].waived_findings[0].title, 'Legacy fallback');

  const compact = compactTrustedParticipantsPrompt(ctx);
  assert.equal(compact.pr_author, 'pr-author');
  assert.deepEqual(compact.maintainers, ['alice-admin', 'dana-owner', 'bob-writer']);
  assert.equal(compact.context_file, '../context/trusted_participants.json');
});

test('PR review TaskEngine run injects ../context/trusted_participants.json and prompt.trusted_participants from trusted base branch', async t => {
  const treeSha = 'c'.repeat(40);
  const headTreeSha = 'e'.repeat(40);
  const baseCodeownersBuf = Buffer.from('src/auth/* @owner-base\n', 'utf8');
  const headCodeownersBuf = Buffer.from('* @evil-head\n', 'utf8');
  const codeownersBlobSha = blobSha(baseCodeownersBuf);
  const headCodeownersBlobSha = blobSha(headCodeownersBuf);
  const capturedContext = {};
  const capturedConfigs = [];

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://fixture');
    const path = decodeURIComponent(url.pathname);
    const send = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const repo = '/repos/fixture/project-101';
    if (path === '/app') return send({ id: 123, slug: 'fixture-app' });
    if (path === `${repo}/installation`) {
      return send({ id: 55, account: { id: 10 }, permissions: { contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', metadata: 'read' } });
    }
    if (path === '/app/installations/55/access_tokens') {
      return send({ token: 'ghs_fixture', expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write' } }, 201);
    }
    if (path === '/users/fixture-app[bot]') return send({ id: 999, login: 'fixture-app[bot]' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    if (path === `${repo}/pulls/7`) {
      return send({
        id: 7007, number: 7, state: 'open', draft: false, title: 'Auth change', body: 'Test PR',
        user: { id: 800, login: 'contributor' },
        head: { sha: HEAD_A, ref: 'feat/auth', repo: { id: 101 } },
        base: { sha: BASE_SHA, ref: 'main', repo: { id: 101 } },
        labels: [],
      });
    }
    if (path === `${repo}/git/ref/heads/main`) return send({ object: { sha: BASE_SHA } });
    if (path === `${repo}/git/commits/${BASE_SHA}`) return send({ sha: BASE_SHA, tree: { sha: treeSha } });
    if (path === `${repo}/git/commits/${HEAD_A}`) return send({ sha: HEAD_A, tree: { sha: headTreeSha } });
    if (path === `${repo}/git/trees/${treeSha}`) {
      return send({ sha: treeSha, tree: [{ path: '.github/CODEOWNERS', mode: '100644', type: 'blob', sha: codeownersBlobSha, size: baseCodeownersBuf.length }], truncated: false });
    }
    if (path === `${repo}/git/trees/${headTreeSha}`) {
      return send({ sha: headTreeSha, tree: [{ path: '.github/CODEOWNERS', mode: '100644', type: 'blob', sha: headCodeownersBlobSha, size: headCodeownersBuf.length }], truncated: false });
    }
    if (path === `${repo}/git/blobs/${codeownersBlobSha}`) {
      return send({ sha: codeownersBlobSha, encoding: 'base64', content: baseCodeownersBuf.toString('base64') });
    }
    if (path === `${repo}/git/blobs/${headCodeownersBlobSha}`) {
      return send({ sha: headCodeownersBlobSha, encoding: 'base64', content: headCodeownersBuf.toString('base64') });
    }
    if (path === `${repo}/pulls/7/files`) return send([{ filename: 'src/auth/login.ts', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' }]);
    if (path === `${repo}/pulls/7/reviews`) return send(req.method === 'POST' ? { id: 1, user: { id: 999 } } : []);
    if (path === `${repo}/pulls/7/reviews/1/comments`) return send([]);
    if (path === `${repo}/pulls/7/comments`) return send([]);
    if (path === `${repo}/issues/7/comments`) return send(req.method === 'POST' ? { id: 2, user: { id: 999 }, html_url: 'https://github.invalid/c/2' } : [], req.method === 'POST' ? 201 : 200);
    if (path === `${repo}/labels` || path === `${repo}/issues/7/labels`) return send([]);
    if (path === `${repo}/commits/${HEAD_A}/check-runs`) return send({ total_count: 0, check_runs: [] });
    if (path === `${repo}/check-runs` && req.method === 'POST') return send({ id: 900, ...JSON.parse(raw) }, 201);
    if (/^\/repos\/fixture\/project-101\/check-runs\/\d+$/.test(path)) return send({ id: 900, status: 'in_progress', external_id: `launchpad/code-review:${HEAD_A}`, ...(raw ? JSON.parse(raw) : {}) });
    if (path === '/installation/token' && req.method === 'DELETE') { res.writeHead(204); return res.end(); }
    return send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));

  const manager = {
    call: async (_method, path, body) => {
      if (path.endsWith('/parallel')) return { parallel: body.tasks };
      if (!path.endsWith('/execute')) return { repository_id: '101', state: 'ready', generation: 1, desired: 'ready', revision: 1, computer: {} };
      const type = body.request.type;
      if (type === 'workspace_agent_runtime') return { ok: true, result: { ...piRuntime } };
      if (type === 'workspace_snapshot') return { ok: true, result: { tree_sha: body.request.tree_sha } };
      if (type === 'workspace_finalize') return { ok: true, result: { tree_sha: 'e'.repeat(40), local_sha: HEAD_A, files: [] } };
      if (type === 'workspace_context') {
        const ctxPath = String(body.request.path || '');
        const chunk = Buffer.from(String(body.request.base64 || ''), 'base64').toString('utf8');
        capturedContext[ctxPath] = body.request.offset ? (capturedContext[ctxPath] || '') + chunk : chunk;
        return { ok: true, result: { written: true } };
      }
      if (type === 'workspace_agent_config') {
        capturedConfigs.push(JSON.parse(Buffer.from(body.request.base64, 'base64').toString('utf8')));
        return { ok: true, result: { written: true } };
      }
      if (type === 'workspace_agent_start') return { ok: true, result: { started: true } };
      if (type === 'workspace_agent_gateway') return { ok: true, result: { written: true } };
      if (type === 'workspace_agent_poll') {
        return { ok: true, result: { state: 'completed', result: { submitted: true, submission_name: 'post_review', submission: { summary: 'Looks good.', findings: [] } } } };
      }
      return { ok: true, result: {} };
    },
  };

  let engine;
  const h = await harness(t, manager, store => ({
    engine: engine = new TaskEngine(store, manager, 'http://127.0.0.1:' + server.address().port, undefined, acceptanceFixture),
  }));
  t.after(() => engine.close());
  const { admin } = await setup(h);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const a = await account(admin, { type: 'github_app', app_id: '123', private_key: privateKey, token: undefined });
  await repository(admin, a.id, '101');
  const model = (await admin('/api/models', 'POST', { repository_id: '101', api_url: 'https://model.invalid/v1', api_key: 'fixture-model-key', model_name: 'fixture' })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true, model_id: model.id });

  await h.store.pg.sql`INSERT INTO github_repository_collaborators(installation_ref, repository_id, github_user_id, login, role)
    VALUES ('inst-1', '101', '1001', 'alice-maint', 'maintain')`;
  await h.store.pg.sql`INSERT INTO pr_review_human_waivers(
    id, repository_id, pr_number, head_sha, review_id, delivery_id, actor_login, actor_github_id,
    dismissed_by_author, reason, waived_findings, check_run_id, check_run_name, created_at
  ) VALUES (
    'w-pr7', '101', 7, ${HEAD_B}, 555, 'd-prev', 'alice-maint', '1001',
    false, 'Waived earlier nit', '[]'::jsonb, 900, 'launchpad/code-review', '2026-12-25T00:00:00Z'
  )`;

  const taskId = 'review-pr-trusted-7';
  await seed(
    h.store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES(?,'101','task.request','queued','Review PR #7',7,?,?)",
    taskId, HEAD_A, JSON.stringify({ generic: true, intent: 'review', target: { type: 'pr', number: 7, ref: HEAD_A }, request: 'Review PR #7' }),
  );
  await setGrant(h.store, copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', taskId), ['review'], 'fixture', null);

  await engine.tick();
  await engine.active.get(taskId);
  const done = copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  assert.equal(done.status, 'succeeded', done.error_code);

  const savedInput = taskInput(h.store, done.input);
  const ctxFiles = blobValue(h.store, savedInput.context_files);
  assert.ok(ctxFiles['trusted_participants.json'], 'trusted_participants.json must be written to context_files');
  const parsedCtx = JSON.parse(ctxFiles['trusted_participants.json']);
  assert.equal(parsedCtx.pr_author.login, 'contributor');
  assert.deepEqual(parsedCtx.maintainers.map(m => m.login), ['alice-maint']);
  assert.deepEqual(parsedCtx.code_owners.resolved_logins, ['owner-base']);
  assert.equal(parsedCtx.waived_findings.length, 1);
  assert.equal(parsedCtx.waived_findings[0].actor_login, 'alice-maint');

  assert.ok(capturedContext['trusted_participants.json'], 'trusted_participants.json staged to workspace context');
  assert.ok(capturedConfigs.length > 0);
  const promptObj = JSON.parse(capturedConfigs[0].prompt);
  assert.equal(promptObj.trusted_participants.pr_author, 'contributor');
  assert.deepEqual(promptObj.trusted_participants.maintainers, ['alice-maint']);
  assert.deepEqual(promptObj.trusted_participants.code_owners.resolved_logins, ['owner-base']);
  assert.equal(promptObj.trusted_participants.waived_findings.length, 1);
  assert.ok(promptObj.context_files.includes('../context/trusted_participants.json'));
});

test('live actor identification catches rotated PAT bot_account self-dismissal and recovers from stale or missing github_actors cache', async t => {
  // Stale github_actors cache still points to old id 888, while live PAT token belongs to rotated account 991.
  const f = await createOverrideFixture(t, {
    token: 'rotated-pat-token-991',
    botId: 991,
    botLogin: 'rotated-pat-bot',
    cachedBotId: 888,
    cachedBotLogin: 'stale-old-bot',
  });
  f.state.runs.push({
    id: 109,
    name: 'launchpad/code-review',
    head_sha: HEAD_A,
    external_id: `launchpad/code-review:${HEAD_A}`,
    status: 'completed',
    conclusion: 'action_required',
    output: { title: '发现问题', summary: 'old' },
  });

  // 1. Rotated PAT bot (sender.type === 'User', id 991) dismisses its own review -> MUST be rejected via live /user lookup!
  const selfDismiss = await handleHumanReviewDismissal(f.h.store, '101', 'pull_request_review', {
    action: 'dismissed',
    sender: { type: 'User', id: 991, login: 'rotated-pat-bot' },
    review: { id: 901, user: { id: 991, login: 'rotated-pat-bot', type: 'User' }, state: 'changes_requested', commit_id: HEAD_A },
    pull_request: {
      number: 7, state: 'open', draft: false,
      user: { id: 800, login: 'pr-author', type: 'User' },
      head: { sha: HEAD_A, ref: 'feat/x', repo: { id: 101 } },
      base: { sha: BASE_SHA, ref: 'main', repo: { id: 101 } },
    },
  }, 'deliv-rotated-pat-self', { githubUrl: f.apiUrl });
  assert.equal(selfDismiss.handled, false);
  assert.equal(selfDismiss.skipped, 'sender_is_repo_bot');
  assert.equal(f.state.runs[0].conclusion, 'action_required', 'rotated PAT self-dismissal never clears Check Run');
  assert.ok(f.state.requests.includes('GET /user'), 'live connect identified current PAT actor');

  // 2. Empty github_actors cache + legitimate human dismissal of rotated PAT review -> MUST succeed via live actor identity!
  await f.h.store.pg.sql`DELETE FROM github_actors WHERE account_id = ${f.account.id}`;
  const humanDismiss = await handleHumanReviewDismissal(f.h.store, '101', 'pull_request_review', {
    action: 'dismissed',
    sender: { type: 'User', id: 801, login: 'alice' },
    review: { id: 901, user: { id: 991, login: 'rotated-pat-bot', type: 'User' }, state: 'changes_requested', commit_id: HEAD_A },
    pull_request: {
      number: 7, state: 'open', draft: false,
      user: { id: 800, login: 'pr-author', type: 'User' },
      head: { sha: HEAD_A, ref: 'feat/x', repo: { id: 101 } },
      base: { sha: BASE_SHA, ref: 'main', repo: { id: 101 } },
    },
    dismissal_message: 'Verified after token rotation',
  }, 'deliv-rotated-pat-human', { githubUrl: f.apiUrl });
  assert.equal(humanDismiss.handled, true);
  assert.equal(f.state.runs[0].conclusion, 'success');
  assert.equal(f.state.runs[0].output.title, '由 @alice 撤销阻断并放行');
});

test('human Dismiss review localizes residual dismissal for Chinese PRs and resolves Round 2 COMMENT-review blocking threads when #437 reused Round 1 CHANGES_REQUESTED', async t => {
  const f = await createOverrideFixture(t);

  // Round 1 posted blocking CHANGES_REQUESTED #501 on HEAD_A (plus legacy duplicate #500);
  // Round 2 on HEAD_B reused #501 and posted new blocking inline comment #709 on COMMENT review #502.
  f.state.runs.push({
    id: 112,
    name: 'launchpad/code-review',
    head_sha: HEAD_B,
    external_id: `launchpad/code-review:${HEAD_B}`,
    status: 'completed',
    conclusion: 'action_required',
    output: { title: '发现问题', summary: 'Round 2 blocker on HEAD_B' },
  });
  f.state.reviews.push(
    { id: 500, user: { id: 999, login: 'fixture-bot' }, state: 'CHANGES_REQUESTED', commit_id: HEAD_A },
    { id: 501, user: { id: 999, login: 'fixture-bot' }, state: 'DISMISSED', commit_id: HEAD_A },
    { id: 502, user: { id: 999, login: 'fixture-bot' }, state: 'COMMENTED', commit_id: HEAD_B },
  );
  f.state.reviewComments.push(
    { id: 709, pull_request_review_id: 502, user: { id: 999, login: 'fixture-bot' }, in_reply_to_id: null, path: 'src/b.ts', body: '次轮行内阻塞问题' },
    { id: 710, pull_request_review_id: 502, user: { id: 999, login: 'fixture-bot' }, in_reply_to_id: null, path: 'src/c.ts', body: '次轮非阻塞建议' },
  );
  f.state.threads.push(
    { id: 'th-709', isResolved: false, first: 709 },
    { id: 'th-710', isResolved: false, first: 710 },
  );
  f.state.timelineEvents.push({
    event: 'review_dismissed',
    dismissed_review: {
      review_id: 501,
      state: 'changes_requested',
      dismissal_message: '已确认风险可控，维持当前实现。',
    },
  });
  await f.h.store.pg.sql`
    INSERT INTO pr_ai_review_findings(id, repository_id, pr_number, task_id, head_sha, comment_id, finding_ref, format, actionable, severity, rule_id, path, title, body_excerpt, dismissed_at, created_at)
    VALUES ('f-r2-block', '101', 7, 't-r2', ${HEAD_B}, 709, 'comment:709', 'inline', 1, 'high', 'review.logic', 'src/b.ts', '次轮行内阻塞问题', '次轮行内阻塞问题', NULL, '2026-12-26T00:00:00Z'),
           ('f-r2-nit', '101', 7, 't-r2', ${HEAD_B}, 710, 'comment:710', 'inline', 0, 'low', 'review.style', 'src/c.ts', '次轮非阻塞建议', '次轮非阻塞建议', NULL, '2026-12-26T00:00:01Z')
  `;

  const res = await handleHumanReviewDismissal(f.h.store, '101', 'pull_request_review', {
    action: 'dismissed',
    sender: { type: 'User', id: 801, login: 'alice' },
    review: { id: 501, user: { id: 999, login: 'fixture-bot', type: 'Bot' }, state: 'dismissed', commit_id: HEAD_A },
    pull_request: {
      number: 7, state: 'open', draft: false, title: '修复多轮评审状态同步', body: '中文说明',
      user: { id: 800, login: 'pr-author', type: 'User' },
      head: { sha: HEAD_B, ref: 'fix/review-state', repo: { id: 101 } },
      base: { sha: BASE_SHA, ref: 'main', repo: { id: 101 } },
    },
  }, 'deliv-zh-cross-round', { githubUrl: f.apiUrl });

  assert.equal(res.handled, true);
  assert.equal(f.state.runs[0].conclusion, 'success', 'HEAD_B Check Run flips green when Round 1 CHANGES_REQUESTED is dismissed');
  assert.deepEqual(f.state.dismissals, [{ id: 500, message: '人工已撤销阻断评审，同步清理其余历史阻断评审。' }]);
  assert.deepEqual(f.state.resolvedThreadIds, ['th-709'], 'blocking inline thread on Round 2 COMMENT review is resolved while non-blocking nit stays open');
  assert.equal(f.state.threads.find(th => th.id === 'th-710').isResolved, false);
  const waivers = await readPrHumanWaivers(f.h.store, '101', 7);
  assert.equal(waivers.length, 1);
  assert.equal(waivers[0].head_sha, HEAD_B);
  assert.equal(waivers[0].waived_findings.some(item => item.comment_id === 709), true);
});

test('PR review Round 2 prepare and boundary refresh overwrite bot_inline_comments.json with [] once all bot inline threads close', async t => {
  const treeSha = 'c'.repeat(40);
  const headTreeSha = 'e'.repeat(40);
  let threadResolved = false;
  let triggerBoundaryOnce = false;
  let boundarySent = false;
  const capturedContext = {};
  const capturedConfigs = [];

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://fixture');
    const path = decodeURIComponent(url.pathname);
    const send = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const repo = '/repos/fixture/project-101';
    if (path === '/app') return send({ id: 123, slug: 'fixture-app' });
    if (path === `${repo}/installation`) {
      return send({ id: 55, account: { id: 10 }, permissions: { contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', metadata: 'read' } });
    }
    if (path === '/app/installations/55/access_tokens') {
      return send({ token: 'ghs_fixture', expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write' } }, 201);
    }
    if (path === '/users/fixture-app[bot]') return send({ id: 999, login: 'fixture-app[bot]' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    if (path === `${repo}/pulls/7`) {
      return send({
        id: 7007, number: 7, state: 'open', draft: false, title: 'Auth change', body: 'Test PR',
        user: { id: 800, login: 'contributor' },
        head: { sha: HEAD_A, ref: 'feat/auth', repo: { id: 101 } },
        base: { sha: BASE_SHA, ref: 'main', repo: { id: 101 } },
        labels: [],
      });
    }
    if (path === `${repo}/git/ref/heads/main`) return send({ object: { sha: BASE_SHA } });
    if (path === `${repo}/git/commits/${BASE_SHA}`) return send({ sha: BASE_SHA, tree: { sha: treeSha } });
    if (path === `${repo}/git/commits/${HEAD_A}`) return send({ sha: HEAD_A, tree: { sha: headTreeSha } });
    if (path === `${repo}/git/trees/${treeSha}`) return send({ sha: treeSha, tree: [], truncated: false });
    if (path === `${repo}/git/trees/${headTreeSha}`) return send({ sha: headTreeSha, tree: [], truncated: false });
    if (path === `${repo}/pulls/7/files`) return send([{ filename: 'src/auth/login.ts', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' }]);
    if (path === `${repo}/pulls/7/reviews`) return send(req.method === 'POST' ? { id: 1, user: { id: 999 } } : []);
    if (path === `${repo}/pulls/7/reviews/1/comments`) return send([]);
    if (path === `${repo}/pulls/7/comments`) {
      return send([{
        id: 7001,
        in_reply_to_id: null,
        user: { id: 999, login: 'fixture-app[bot]', type: 'Bot' },
        path: 'src/auth/login.ts',
        line: 1,
        side: 'RIGHT',
        body: 'Validate token expiry.\n\n<!-- dept-bot-finding:F1 -->\n<!-- dept-bot-meta:%7B%22title%22%3A%22Validate%20token%20expiry%22%2C%22severity%22%3A%22medium%22%7D -->',
      }]);
    }
    if (path === '/graphql' && req.method === 'POST') {
      return send({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{
                  id: 'PRRT_7001',
                  isResolved: threadResolved,
                  isOutdated: false,
                  comments: { nodes: [{ databaseId: 7001 }] },
                }],
              },
            },
          },
        },
      });
    }
    if (path === `${repo}/issues/7/comments`) return send(req.method === 'POST' ? { id: 2, user: { id: 999 }, html_url: 'https://github.invalid/c/2' } : [], req.method === 'POST' ? 201 : 200);
    if (path === `${repo}/issues/comments/2` && req.method === 'PATCH') return send({ id: 2, user: { id: 999 }, html_url: 'https://github.invalid/c/2' });
    if (path === `${repo}/labels` || path === `${repo}/issues/7/labels`) return send([]);
    if (path === `${repo}/commits/${HEAD_A}/check-runs`) return send({ total_count: 0, check_runs: [] });
    if (path === `${repo}/check-runs` && req.method === 'POST') return send({ id: 900, ...JSON.parse(raw) }, 201);
    if (/^\/repos\/fixture\/project-101\/check-runs\/\d+$/.test(path)) return send({ id: 900, status: 'in_progress', external_id: `launchpad/code-review:${HEAD_A}`, ...(raw ? JSON.parse(raw) : {}) });
    if (path === '/installation/token' && req.method === 'DELETE') { res.writeHead(204); return res.end(); }
    return send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));

  const manager = {
    call: async (_method, path, body) => {
      if (path.endsWith('/parallel')) return { parallel: body.tasks };
      if (!path.endsWith('/execute')) return { repository_id: '101', state: 'ready', generation: 1, desired: 'ready', revision: 1, computer: {} };
      const type = body.request.type;
      if (type === 'workspace_agent_runtime') return { ok: true, result: { ...piRuntime } };
      if (type === 'workspace_snapshot') return { ok: true, result: { tree_sha: body.request.tree_sha } };
      if (type === 'workspace_finalize') return { ok: true, result: { tree_sha: 'e'.repeat(40), local_sha: HEAD_A, files: [] } };
      if (type === 'workspace_context') {
        const ctxPath = String(body.request.path || '');
        const chunk = Buffer.from(String(body.request.base64 || ''), 'base64').toString('utf8');
        capturedContext[ctxPath] = body.request.offset ? (capturedContext[ctxPath] || '') + chunk : chunk;
        return { ok: true, result: { written: true } };
      }
      if (type === 'workspace_agent_config') {
        capturedConfigs.push(JSON.parse(Buffer.from(body.request.base64, 'base64').toString('utf8')));
        return { ok: true, result: { written: true } };
      }
      if (type === 'workspace_agent_start') return { ok: true, result: { started: true } };
      if (type === 'workspace_agent_gateway') return { ok: true, result: { written: true } };
      if (type === 'workspace_agent_boundary') return { ok: true, result: { written: true } };
      if (type === 'workspace_agent_poll') {
        if (triggerBoundaryOnce && !boundarySent) {
          boundarySent = true;
          threadResolved = true;
          return { ok: true, result: { state: 'running', boundary: { id: 'b'.repeat(48), stage: 'start' } } };
        }
        return { ok: true, result: { state: 'completed', result: { submitted: true, submission_name: 'post_review', submission: { summary: 'Looks good.', findings: [] } } } };
      }
      return { ok: true, result: {} };
    },
  };

  let engine;
  const h = await harness(t, manager, store => ({
    engine: engine = new TaskEngine(store, manager, 'http://127.0.0.1:' + server.address().port, undefined, acceptanceFixture),
  }));
  t.after(() => engine.close());
  const { admin } = await setup(h);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const a = await account(admin, { type: 'github_app', app_id: '123', private_key: privateKey, token: undefined });
  await repository(admin, a.id, '101');
  const model = (await admin('/api/models', 'POST', { repository_id: '101', api_url: 'https://model.invalid/v1', api_key: 'fixture-model-key', model_name: 'fixture' })).value.model;
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true, model_id: model.id });

  const taskId = 'review-pr-inline-clear-7';
  await seed(
    h.store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES(?,'101','task.request','queued','Review PR #7',7,?,?)",
    taskId, HEAD_A, JSON.stringify({ generic: true, intent: 'review', target: { type: 'pr', number: 7, ref: HEAD_A }, request: 'Review PR #7' }),
  );
  await setGrant(h.store, copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', taskId), ['review'], 'fixture', null);

  // Round 1: thread 7001 is open -> bot_inline_comments.json and prompt.bot_inline_comments include comment_id 7001.
  await engine.tick();
  await engine.active.get(taskId);
  const round1 = copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  assert.equal(round1.status, 'succeeded', round1.error_code);
  const input1 = taskInput(h.store, round1.input);
  assert.deepEqual(JSON.parse(capturedContext['bot_inline_comments.json']).map(c => c.comment_id), [7001]);
  assert.deepEqual(JSON.parse(blobValue(h.store, input1.context_files)['bot_inline_comments.json']).map(c => c.comment_id), [7001]);
  assert.deepEqual(JSON.parse(capturedConfigs.at(-1).prompt).bot_inline_comments.map(c => c.comment_id), [7001]);

  // Round 2: thread 7001 is resolved -> prepare overwrites bot_inline_comments.json with [] and clears input.bot_inline_comments.
  threadResolved = true;
  await seed(h.store, "INSERT INTO review_updates(task_id,event_key,data) VALUES(?,'r2-resolved',?)", taskId, JSON.stringify({ reason: 'comment', actor: 'contributor' }));
  assert.equal(await continueFinishedReview(h.store, taskId), true);
  await engine.tick();
  await engine.active.get(taskId);
  const round2 = copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  assert.equal(round2.status, 'succeeded', round2.error_code);
  const input2 = taskInput(h.store, round2.input);
  assert.deepEqual(JSON.parse(capturedContext['bot_inline_comments.json']), [], 'Round 2 workspace bot_inline_comments.json must be overwritten with []');
  assert.deepEqual(JSON.parse(blobValue(h.store, input2.context_files)['bot_inline_comments.json']), [], 'Round 2 persisted context_files must overwrite stale bot_inline_comments.json with []');
  assert.equal(input2.bot_inline_comments, undefined);
  assert.equal(JSON.parse(capturedConfigs.at(-1).prompt).bot_inline_comments, undefined);

  // Round 3: thread 7001 is open at prepare, then closes before boundary('start') -> boundary refresh overwrites both disk and persisted context_files with [].
  threadResolved = false;
  triggerBoundaryOnce = true;
  boundarySent = false;
  await seed(h.store, "INSERT INTO review_updates(task_id,event_key,data) VALUES(?,'r3-boundary',?)", taskId, JSON.stringify({ reason: 'comment', actor: 'contributor' }));
  assert.equal(await continueFinishedReview(h.store, taskId), true);
  await engine.tick();
  await engine.active.get(taskId);
  const round3 = copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', taskId);
  assert.equal(round3.status, 'succeeded', round3.error_code);
  const input3 = taskInput(h.store, round3.input);
  assert.equal(boundarySent, true, 'boundary refresh must have executed');
  assert.deepEqual(JSON.parse(capturedContext['bot_inline_comments.json']), [], 'boundary refresh must overwrite workspace bot_inline_comments.json with []');
  assert.deepEqual(JSON.parse(blobValue(h.store, input3.context_files)['bot_inline_comments.json']), [], 'boundary refresh must overwrite persisted context_files bot_inline_comments.json with []');
  assert.equal(input3.bot_inline_comments, undefined);
});
