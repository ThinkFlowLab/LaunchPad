// #133: launchpad/code-review Check Run creation is idempotent per commit and reuses the installation checks permission.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { GitHub } from '../../../../dist/github/client.js';
import { Redactor } from '../../../../dist/agent/common.js';
import {
  concludeCodeReviewCheckRun,
  postCodeReviewCheckRun,
  settleReviewCheckRunOnTaskEnd,
  startCodeReviewCheckRun,
} from '../../../../dist/review/check-run.js';
import { publishReviewDelivery } from '../../../../dist/review/publish-delivery.js';
import { Publisher } from '../../../../dist/github/publisher.js';
import { setDeliveryGates, setGrant } from '../../../../dist/tasks/grants.js';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

async function fixture(t) {
  const headDefault = 'b'.repeat(40);
  const baseDefault = 'a'.repeat(40);
  const state = {
    runs: [], reviews: [], reviewComments: [], comments: [], dismissals: [], requests: [],
    next: 100, nextReview: 500, nextReviewComment: 900,
    headSha: headDefault, prTitle: 'PR #7', prBody: 'Test PR',
    prAuthor: { id: 800, login: 'contributor' },
  };
  const repo = '/repos/fixture/project-101';
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, 'http://fixture'), path = url.pathname;
    state.requests.push(`${req.method} ${path}${url.search}`);
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/user') return send({ id: 999, login: 'fixture-bot' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    if (path === repo + '/pulls/7') {
      return send({
        id: 7007, number: 7, state: 'open', draft: false, title: state.prTitle, body: state.prBody,
        user: state.prAuthor,
        head: { sha: state.headSha, ref: 'feat', repo: { id: 101 } },
        base: { ref: 'main', sha: baseDefault },
        labels: [],
      });
    }
    if (path === repo + '/pulls/7/files') return send([{ filename: 'src/app.ts', status: 'modified', patch: '@@ -1,2 +1,2 @@\n-old1\n-old2\n+new1\n+new2' }]);
    if (path === repo + '/pulls/7/comments') return send(state.reviewComments);
    if (path === repo + '/pulls/7/reviews') {
      if (req.method === 'POST') {
        if ((body.event === 'REQUEST_CHANGES' || body.event === 'APPROVE') && String(state.prAuthor?.id ?? '') === '999') {
          return send({ message: 'Unprocessable Entity', errors: ['Can not request changes on your own pull request'] }, 422);
        }
        const rev = { id: state.nextReview++, user: { id: 999 }, state: body.event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED', ...body };
        state.reviews.push(rev);
        for (const c of Array.isArray(body.comments) ? body.comments : []) {
          const cid = state.nextReviewComment++;
          state.reviewComments.push({
            id: cid,
            pull_request_review_id: rev.id,
            user: { id: 999 },
            html_url: `https://github.invalid/pull/7#discussion_r${cid}`,
            path: c.path,
            line: c.line,
            commit_id: body.commit_id,
            body: c.body,
          });
        }
        return send(rev, 200);
      }
      return send(state.reviews);
    }
    const revComments = /^\/repos\/fixture\/project-101\/pulls\/7\/reviews\/(\d+)\/comments$/.exec(path);
    if (revComments && req.method === 'GET') {
      return send(state.reviewComments.filter(c => String(c.pull_request_review_id) === revComments[1]));
    }
    const dismiss = /^\/repos\/fixture\/project-101\/pulls\/7\/reviews\/(\d+)\/dismissals$/.exec(path);
    if (dismiss && req.method === 'PUT') {
      const target = state.reviews.find(r => String(r.id) === dismiss[1]);
      if (target) target.state = 'DISMISSED';
      state.dismissals.push({ id: Number(dismiss[1]), message: body.message });
      return send({ id: Number(dismiss[1]), state: 'DISMISSED' });
    }
    if (path === repo + '/issues/7/comments') {
      if (req.method === 'POST') {
        const c = { id: 300 + state.comments.length, user: { id: 999 }, html_url: 'https://github.invalid/c/300', ...body };
        state.comments.push(c);
        return send(c, 201);
      }
      return send(state.comments);
    }
    const patchComment = /^\/repos\/fixture\/project-101\/issues\/comments\/(\d+)$/.exec(path);
    if (patchComment && req.method === 'PATCH') {
      const target = state.comments.find(c => String(c.id) === patchComment[1]);
      if (target) Object.assign(target, body);
      return send(target ?? { id: Number(patchComment[1]), user: { id: 999 }, ...body });
    }
    if (path === repo + '/labels') return send([]);
    if (path === repo + '/issues/7/labels') return send(req.method === 'POST' ? (body.labels || []).map(name => ({ name })) : []);
    const list = /^\/repos\/fixture\/project-101\/commits\/([a-f0-9]{40})\/check-runs$/.exec(path);
    if (list && req.method === 'GET') {
      const name = url.searchParams.get('check_name');
      const runs = state.runs.filter(r => r.head_sha === list[1] && (!name || r.name === name));
      return send({ total_count: runs.length, check_runs: runs });
    }
    if (path === repo + '/check-runs' && req.method === 'POST') {
      if (state.runs.some(r => r.external_id === body.external_id)) return send({ message: 'Check run already exists' }, 422);
      const run = { id: state.next++, ...body };
      state.runs.push(run);
      return send(run, 201);
    }
    const one = /^\/repos\/fixture\/project-101\/check-runs\/(\d+)$/.exec(path);
    if (one && req.method === 'GET') {
      const run = state.runs.find(r => String(r.id) === one[1]);
      return run ? send(run) : send({ message: 'Not Found' }, 404);
    }
    if (one && req.method === 'PATCH') {
      const run = state.runs.find(r => String(r.id) === one[1]);
      if (!run) return send({ message: 'Not Found' }, 404);
      if (run.status === 'completed' && body.status === 'in_progress') {
        return send({ message: 'Cannot transition completed check run to in_progress' }, 422);
      }
      Object.assign(run, body);
      return send(run);
    }
    if (path === '/installation/token' && req.method === 'DELETE') { res.writeHead(204); return res.end(); }
    return send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  const apiUrl = 'http://127.0.0.1:' + server.address().port;
  const h = await harness(t), { admin } = await setup(h), a = await account(admin, { token: 'fixture-token' });
  await repository(admin, a.id, '101');
  const github = new GitHub(h.store, copyGet(h.store, "SELECT * FROM repositories WHERE id='101'"), new Redactor(), async () => {}, apiUrl);
  await github.connect(false, undefined, { contents: 'read' });
  return { h, admin, state, github, apiUrl };
}

test('code-review check run supports in_progress -> failure/success in place, never reopens completed runs, and writes annotations', async t => {
  const f = await fixture(t);
  const head = 'b'.repeat(40);
  const scanPass = { status: 'pass', findings: [], truncated: false, changed_files: 2, scanned_files: 2 };

  // 1. Start in_progress check run on a fresh commit.
  const started = await startCodeReviewCheckRun(f.github, { headSha: head, detail: '正在检视 PR #7' });
  assert.equal(started.updated, false);
  assert.equal(started.status, 'in_progress');
  assert.equal(f.state.runs.length, 1);
  assert.equal(f.state.runs[0].status, 'in_progress');
  assert.equal(f.state.runs[0].external_id, 'launchpad/code-review:' + head);

  // 2. Publish blocking review reuses existingCheckRunId -> default conclusion 'action_required' + inline annotations.
  const first = await postCodeReviewCheckRun(f.github, {
    headSha: head,
    source: 'review',
    totalFindings: 1,
    actionableFindings: 1,
    scan: scanPass,
    existingCheckRunId: started.id,
    annotations: [{ path: 'src/app.ts', start_line: 1, end_line: 2, annotation_level: 'failure', title: 'Null check', message: 'Guard null' }],
  });
  assert.equal(first.updated, true);
  assert.equal(first.id, started.id);
  assert.equal(first.conclusion, 'action_required');
  assert.equal(f.state.runs.length, 1);
  assert.equal(f.state.runs[0].status, 'completed');
  assert.equal(f.state.runs[0].conclusion, 'action_required');
  assert.equal(f.state.runs[0].output.title, '发现问题');
  assert.doesNotMatch(f.state.runs[0].output.title, /阻塞/);
  assert.equal(f.state.runs[0].output.annotations.length, 1);

  // 3. Re-calling startCodeReviewCheckRun on an already-completed run must NOT attempt completed -> in_progress (422).
  const restart = await startCodeReviewCheckRun(f.github, { headSha: head });
  assert.equal(restart.skipped, 'already_completed');
  assert.equal(restart.id, first.id);
  assert.equal(f.state.runs[0].status, 'completed');

  // 4. Re-review turning green updates the same check run in place.
  const second = await postCodeReviewCheckRun(f.github, {
    headSha: head,
    source: 'review',
    totalFindings: 0,
    actionableFindings: 0,
    scan: scanPass,
    existingCheckRunId: restart.id,
  });
  assert.equal(second.updated, true);
  assert.equal(second.conclusion, 'success');
  assert.equal(f.state.runs.length, 1, 're-review of the same commit updates the existing run');
  assert.equal(f.state.runs[0].id, first.id);
  assert.equal(f.state.runs[0].conclusion, 'success');
  assert.equal(f.state.runs[0].output.title, '检视通过：未发现问题');
  assert.doesNotMatch(f.state.runs[0].output.title, /阻塞/);
  assert.ok(f.state.requests.some(r => r === `PATCH /repos/fixture/project-101/check-runs/${first.id}`));

  // 5. A different head gets its own green run for the Bot PR's internal QA pass.
  const other = await postCodeReviewCheckRun(f.github, { headSha: 'c'.repeat(40), source: 'bot', qaOutcome: 'pass' });
  assert.equal(other.conclusion, 'success');
  assert.equal(other.updated, false);
  assert.equal(f.state.runs.length, 2);
  assert.match(f.state.runs[1].output.summary, /QA/);
});

test('concludeCodeReviewCheckRun and settleReviewCheckRunOnTaskEnd enforce neutral on supersede/closed and fail-closed on failure', async t => {
  const f = await fixture(t);
  const shaSuperseded = '1'.repeat(40);
  const shaFailed = '2'.repeat(40);
  const shaFailOpen = '3'.repeat(40);
  const shaAlreadyGreen = '4'.repeat(40);

  // Start in_progress runs for superseded, failed, and fail-open commits; complete one green run.
  const runSup = await startCodeReviewCheckRun(f.github, { headSha: shaSuperseded });
  const runFail = await startCodeReviewCheckRun(f.github, { headSha: shaFailed });
  const runOpen = await startCodeReviewCheckRun(f.github, { headSha: shaFailOpen });
  const runGreen = await postCodeReviewCheckRun(f.github, { headSha: shaAlreadyGreen, source: 'review', totalFindings: 0, actionableFindings: 0 });

  // onlyIfInProgress / onlyIfNotCompleted never clobber a completed check run.
  assert.equal((await concludeCodeReviewCheckRun(f.github, { headSha: shaAlreadyGreen, conclusion: 'neutral', title: 't', summary: 's', existingCheckRunId: runGreen.id, onlyIfInProgress: true })).skipped, 'not_in_progress');
  assert.equal((await concludeCodeReviewCheckRun(f.github, { headSha: shaAlreadyGreen, conclusion: 'failure', title: 't', summary: 's', existingCheckRunId: runGreen.id, onlyIfNotCompleted: true })).skipped, 'already_completed');
  assert.equal(f.state.runs.find(r => r.id === runGreen.id).conclusion, 'success');

  // Seed review tasks and verify settleReviewCheckRunOnTaskEnd across states.
  const seedTask = async (id, sha, checkId) => {
    await seed(f.h.store,
      "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input,publication_started) VALUES(?,'101','task.request','running','Review PR #7',7,?,?,0)",
      id, sha, JSON.stringify({ target: { type: 'pr', number: 7, ref: sha }, intent: 'review', review_check_run: { head_sha: sha, check_name: 'launchpad/code-review', id: checkId } }),
    );
    await setGrant(f.h.store, copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', id), ['review'], 'fixture', null);
    return copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', id);
  };

  const tSup = await seedTask('t-sup', shaSuperseded, runSup.id);
  const resSup = await settleReviewCheckRunOnTaskEnd(f.h.store, tSup, 'superseded', 'pull_request_head_changed', f.apiUrl);
  assert.equal(resSup?.conclusion, 'neutral');
  assert.equal(f.state.runs.find(r => r.id === runSup.id).conclusion, 'neutral');

  const tFail = await seedTask('t-fail', shaFailed, runFail.id);
  const resFail = await settleReviewCheckRunOnTaskEnd(f.h.store, tFail, 'failed', 'model_timeout', f.apiUrl);
  assert.equal(resFail?.conclusion, 'failure');
  assert.equal(f.state.runs.find(r => r.id === runFail.id).conclusion, 'failure');

  // Disable fail-closed on project policy -> terminal failure closes lingering in_progress run as neutral.
  await setDeliveryGates(f.h.store, '101', { review_check_fail_closed: false }, 'operator');
  const tOpen = await seedTask('t-open', shaFailOpen, runOpen.id);
  const resOpen = await settleReviewCheckRunOnTaskEnd(f.h.store, tOpen, 'failed', 'model_timeout', f.apiUrl);
  assert.equal(resOpen?.conclusion, 'neutral');
  assert.equal(f.state.runs.find(r => r.id === runOpen.id).conclusion, 'neutral');
});

test('publishReviewDelivery enforces review_request_changes_on_veto policy and auto-dismisses prior bot blocking reviews on pass', async t => {
  const f = await fixture(t);
  const head = 'b'.repeat(40);
  await seed(f.h.store, "UPDATE policies SET capability_ceiling='comment' WHERE repository_id='101'");

  const makeTask = async id => {
    await seed(f.h.store,
      "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES(?,'101','task.request','running','Review PR #7',7,?,?)",
      id, head, JSON.stringify({ target: { type: 'pr', number: 7, ref: head }, intent: 'review' }),
    );
    await setGrant(f.h.store, copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', id), ['review'], 'fixture', null);
    return copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', id);
  };

  // 1. Default policy (review_request_changes_on_veto: false): REQUEST_CHANGES is downgraded to COMMENT, check run still blocks.
  const t1 = await makeTask('t-rev-1');
  const out1 = await publishReviewDelivery(f.h.store, t1, {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: '总分 55/100，未达门槛，否决。',
    findings: [],
    labels: [],
    verdict: 'veto',
    review_event: 'REQUEST_CHANGES',
    recommendation: 'comment',
    resolved_comments: [],
    skipped_files: [],
    overlapping_work: [],
  }, new Redactor(), async () => {}, () => {}, f.apiUrl);
  assert.equal(out1.ok, true);
  assert.equal(f.state.runs.length, 1);
  assert.equal(f.state.runs[0].conclusion, 'action_required');
  assert.equal(f.state.reviews.length, 0, '0-inline veto does not post REQUEST_CHANGES when policy disables it');

  // 2. Enable review_request_changes_on_veto + verify audit & failure opt-in.
  await setDeliveryGates(f.h.store, '101', { review_request_changes_on_veto: true, review_check_blocking_conclusion: 'failure' }, 'operator');
  await f.h.store.auditWritten();
  const audits = await f.h.store.pg.sql`SELECT resource_id FROM audit WHERE action='policy.delivery_gates' AND repository_id='101'`;
  assert.ok(audits.some(a => String(a.resource_id).includes('review_request_changes_on_veto: false -> true')));
  assert.ok(audits.some(a => String(a.resource_id).includes('review_check_blocking_conclusion: action_required -> failure')));

  const t2 = await makeTask('t-rev-2');
  const out2 = await publishReviewDelivery(f.h.store, t2, {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: '总分 55/100，未达门槛，否决。',
    findings: [],
    labels: [],
    verdict: 'veto',
    review_event: 'REQUEST_CHANGES',
    recommendation: 'comment',
    resolved_comments: [],
    skipped_files: [],
    overlapping_work: [],
  }, new Redactor(), async () => {}, () => {}, f.apiUrl);
  assert.equal(out2.ok, true);
  assert.equal(f.state.runs[0].conclusion, 'failure');
  assert.equal(f.state.reviews.length, 1);
  assert.equal(f.state.reviews[0].event, 'REQUEST_CHANGES');
  assert.equal(f.state.reviews[0].state, 'CHANGES_REQUESTED');

  // 2b. Repeat blocking review without new inline comments reuses the existing active CHANGES_REQUESTED (no stacking).
  const t2b = await makeTask('t-rev-2b');
  const out2b = await publishReviewDelivery(f.h.store, t2b, {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: '仍未达门槛，继续阻断。',
    findings: [],
    labels: [],
    verdict: 'veto',
    review_event: 'REQUEST_CHANGES',
    recommendation: 'comment',
    resolved_comments: [],
    skipped_files: [],
    overlapping_work: [],
  }, new Redactor(), async () => {}, () => {}, f.apiUrl);
  assert.equal(out2b.ok, true);
  assert.equal(f.state.reviews.length, 1, 'still-blocking re-review with 0 new inline comments must not stack another CHANGES_REQUESTED');
  assert.equal(out2b.review_id, f.state.reviews[0].id);

  // 2c. Blocking review WITH a new inline comment reuses the existing active CHANGES_REQUESTED and posts the new inline
  // comment as COMMENT (zero self-dismissals, preserving inline_comments mapping).
  const logs2c = [];
  const t2c = await makeTask('t-rev-2c');
  const out2c = await publishReviewDelivery(f.h.store, t2c, {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: '发现一条新的行内阻塞问题。',
    findings: [{
      id: 'F1', body: 'Broken branch condition.', format: 'inline', path: 'src/app.ts', line: 1, side: 'RIGHT',
      actionable: true, severity: 'high', requires_human_decision: false,
    }],
    labels: [],
    verdict: 'veto',
    review_event: 'REQUEST_CHANGES',
    recommendation: 'comment',
    resolved_comments: [],
    skipped_files: [],
    overlapping_work: [],
  }, new Redactor(), async () => {}, entry => logs2c.push(entry), f.apiUrl);
  assert.equal(out2c.ok, true);
  assert.equal(f.state.reviews.length, 2);
  assert.equal(f.state.reviews[0].state, 'CHANGES_REQUESTED', 'existing CHANGES_REQUESTED review is reused untouched');
  assert.equal(f.state.reviews[1].event, 'COMMENT', 'new inline findings post as COMMENT when an active CHANGES_REQUESTED already exists');
  assert.equal(f.state.reviews[1].state, 'COMMENTED');
  assert.equal(f.state.reviews.filter(r => r.state === 'CHANGES_REQUESTED').length, 1, 'at most one active CHANGES_REQUESTED review stays open');
  assert.equal(f.state.dismissals.length, 0, 'reusing active CHANGES_REQUESTED must not trigger bot self-dismissal');
  assert.equal(out2c.outputs[0].inline_comments?.length, 1);
  assert.equal(out2c.outputs[0].inline_comments[0].finding_id, 'F1');
  assert.ok(logs2c.some(e => e.type === 'blocking_review_reused' && e.review_id === f.state.reviews[0].id && e.inline_review_id === f.state.reviews[1].id));

  // 3. Subsequent non-blocking pass submits COMMENT (not REQUEST_CHANGES), turns check green, and auto-dismisses the single active bot CHANGES_REQUESTED review with a localized Chinese message.
  const t3 = await makeTask('t-rev-3');
  const out3 = await publishReviewDelivery(f.h.store, t3, {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: '总分 92/100，问题已全部修复，通过。',
    findings: [],
    labels: [],
    verdict: 'pass',
    recommendation: 'comment',
    resolved_comments: [],
    skipped_files: [],
    overlapping_work: [],
  }, new Redactor(), async () => {}, () => {}, f.apiUrl);
  assert.equal(out3.ok, true);
  assert.equal(f.state.runs[0].conclusion, 'success');
  assert.equal(f.state.dismissals.length, 1);
  assert.equal(f.state.dismissals[0].id, f.state.reviews[0].id);
  assert.equal(f.state.dismissals[0].message, '最新一轮检视已通过，自动解除旧阻断评审。');
  assert.equal(f.state.reviews[0].state, 'DISMISSED');
});

test('blocking inline reviews post REQUEST_CHANGES on round 1, reuse with COMMENT on round 2, stay idempotent on replay, and re-post REQUEST_CHANGES after dismiss_stale_reviews', async t => {
  const f = await fixture(t);
  await seed(f.h.store, "UPDATE policies SET capability_ceiling='comment' WHERE repository_id='101'");
  await setDeliveryGates(f.h.store, '101', { review_request_changes_on_veto: true }, 'operator');
  await f.h.store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, state, head_sha, created_at, updated_at)
    VALUES ('101', 7, 'open', ${f.state.headSha}, now(), now())`;

  const makeTask = async (id, sha = f.state.headSha) => {
    await seed(f.h.store,
      "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES(?,'101','task.request','running','Review PR #7',7,?,?)",
      id, sha, JSON.stringify({ target: { type: 'pr', number: 7, ref: sha }, intent: 'review' }),
    );
    await setGrant(f.h.store, copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', id), ['review'], 'fixture', null);
    return copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', id);
  };

  // Round 1: no active CHANGES_REQUESTED -> inline blocking review posts REQUEST_CHANGES with 0 dismissals.
  const logs1 = [];
  const t1 = await makeTask('t-inline-r1');
  const out1 = await publishReviewDelivery(f.h.store, t1, {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: '首轮发现行内阻塞缺陷。',
    findings: [{
      id: 'F1', body: 'Missing null guard.', format: 'inline', path: 'src/app.ts', line: 1, side: 'RIGHT',
      actionable: true, severity: 'high', requires_human_decision: false,
    }],
    labels: [], verdict: 'veto', review_event: 'REQUEST_CHANGES',
    recommendation: 'comment', resolved_comments: [], skipped_files: [], overlapping_work: [],
  }, new Redactor(), async () => {}, entry => logs1.push(entry), f.apiUrl);
  assert.equal(out1.ok, true);
  assert.equal(f.state.reviews.length, 1);
  assert.equal(f.state.reviews[0].event, 'REQUEST_CHANGES');
  assert.equal(f.state.reviews[0].state, 'CHANGES_REQUESTED');
  assert.equal(f.state.dismissals.length, 0);
  assert.equal(out1.outputs[0].inline_comments?.[0]?.finding_id, 'F1');
  assert.equal(logs1.some(e => e.type === 'blocking_review_reused'), false);

  // Replay of Round 1 (same task scope) must NOT mistake its own review for a prior blocking review or re-post.
  const replayLogs = [];
  const replayPub = new Publisher(f.h.store, f.github, t1, async () => {}, undefined, entry => replayLogs.push(entry));
  await replayPub.review({
    summary: '首轮发现行内阻塞缺陷。',
    findings: [{
      id: 'F1', body: 'Missing null guard.', format: 'inline', path: 'src/app.ts', line: 1, side: 'RIGHT',
      actionable: true, severity: 'high', requires_human_decision: false,
    }],
    resolved_comments: [],
    reviewed_sha: f.state.headSha,
    coverage: ['PR #7（1 个文件）'],
  }, [{ filename: 'src/app.ts', status: 'modified', patch: '@@ -1,2 +1,2 @@\n-old\n+new' }], {
    language: 'zh',
    target: { type: 'pr', number: 7 },
    reviewEvent: 'REQUEST_CHANGES',
  });
  assert.equal(f.state.reviews.length, 1, 'replaying round 1 must not post a duplicate review');
  assert.equal(replayLogs.some(e => e.type === 'blocking_review_reused'), false, 'round 1 must not treat its own marker review as reused');

  // Round 2: new inline blocking finding while Round 1 CHANGES_REQUESTED is active -> posts COMMENT, 0 dismissals,
  // records inline comment id in pr_ai_review_findings.
  const logs2 = [];
  const t2 = await makeTask('t-inline-r2');
  const out2 = await publishReviewDelivery(f.h.store, t2, {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: '复审又发现一条新的行内阻塞缺陷。',
    findings: [{
      id: 'F2', body: 'Unhandled rejection path.', format: 'inline', path: 'src/app.ts', line: 2, side: 'RIGHT',
      actionable: true, severity: 'high', requires_human_decision: false,
    }],
    labels: [], verdict: 'veto', review_event: 'REQUEST_CHANGES',
    recommendation: 'comment', resolved_comments: [], skipped_files: [], overlapping_work: [],
  }, new Redactor(), async () => {}, entry => logs2.push(entry), f.apiUrl);
  assert.equal(out2.ok, true);
  assert.equal(f.state.reviews.length, 2);
  assert.equal(f.state.reviews[0].state, 'CHANGES_REQUESTED');
  assert.equal(f.state.reviews[1].event, 'COMMENT');
  assert.equal(f.state.reviews[1].state, 'COMMENTED');
  assert.equal(f.state.dismissals.length, 0);
  assert.equal(out2.outputs[0].inline_comments?.[0]?.finding_id, 'F2');
  assert.ok(logs2.some(e => e.type === 'blocking_review_reused' && e.review_id === f.state.reviews[0].id && e.inline_review_id === f.state.reviews[1].id));
  const f2CommentId = out2.outputs[0].inline_comments[0].id;
  const recordedF2 = await f.h.store.pg.sql`SELECT comment_id, actionable FROM pr_ai_review_findings WHERE repository_id='101' AND pr_number=7 AND comment_id=${f2CommentId}`;
  assert.equal(recordedF2.length, 1);
  assert.equal(Number(recordedF2[0].actionable), 1);

  // Round 3: GitHub branch protection dismiss_stale_reviews automatically dismissed Round 1 on a new push ->
  // Bot detects 0 active CHANGES_REQUESTED and posts a fresh REQUEST_CHANGES review.
  f.state.reviews[0].state = 'DISMISSED';
  f.state.headSha = 'c'.repeat(40);
  const t3 = await makeTask('t-inline-r3', f.state.headSha);
  const out3 = await publishReviewDelivery(f.h.store, t3, {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: '新提交仍存在行内阻塞问题。',
    findings: [{
      id: 'F3', body: 'Regression in new commit.', format: 'inline', path: 'src/app.ts', line: 1, side: 'RIGHT',
      actionable: true, severity: 'high', requires_human_decision: false,
    }],
    labels: [], verdict: 'veto', review_event: 'REQUEST_CHANGES',
    recommendation: 'comment', resolved_comments: [], skipped_files: [], overlapping_work: [],
  }, new Redactor(), async () => {}, () => {}, f.apiUrl);
  assert.equal(out3.ok, true);
  assert.equal(f.state.reviews.length, 3);
  assert.equal(f.state.reviews[2].event, 'REQUEST_CHANGES');
  assert.equal(f.state.reviews[2].state, 'CHANGES_REQUESTED');
  assert.equal(f.state.dismissals.length, 0);
});

test('stacked legacy CHANGES_REQUESTED reviews deduplicate once to 1 and localize dismissal messages for zh and en', async t => {
  const f = await fixture(t);
  await seed(f.h.store, "UPDATE policies SET capability_ceiling='comment' WHERE repository_id='101'");
  await setDeliveryGates(f.h.store, '101', { review_request_changes_on_veto: true }, 'operator');
  await f.h.store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, state, head_sha, created_at, updated_at)
    VALUES ('101', 7, 'open', ${f.state.headSha}, now(), now())`;

  const makeTask = async id => {
    await seed(f.h.store,
      "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES(?,'101','task.request','running','Review PR #7',7,?,?)",
      id, f.state.headSha, JSON.stringify({ target: { type: 'pr', number: 7, ref: f.state.headSha }, intent: 'review' }),
    );
    await setGrant(f.h.store, copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', id), ['review'], 'fixture', null);
    return copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', id);
  };

  // --- Chinese PR: 2 legacy bot CHANGES_REQUESTED (#490, #495) + 1 human CHANGES_REQUESTED (#496) ---
  f.state.reviews.push(
    { id: 490, user: { id: 999 }, state: 'CHANGES_REQUESTED', body: 'old-1' },
    { id: 495, user: { id: 999 }, state: 'CHANGES_REQUESTED', body: 'old-2' },
    { id: 496, user: { id: 888 }, state: 'CHANGES_REQUESTED', body: 'human-block' },
  );
  const zhLogs = [];
  const outZh = await publishReviewDelivery(f.h.store, await makeTask('t-dedupe-zh-1'), {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: '发现新的行内阻塞缺陷。',
    findings: [{
      id: 'FZ1', body: '缺少边界检查。', format: 'inline', path: 'src/app.ts', line: 1, side: 'RIGHT',
      actionable: true, severity: 'high', requires_human_decision: false,
    }],
    labels: [], verdict: 'veto', review_event: 'REQUEST_CHANGES',
    recommendation: 'comment', resolved_comments: [], skipped_files: [], overlapping_work: [],
  }, new Redactor(), async () => {}, entry => zhLogs.push(entry), f.apiUrl);
  assert.equal(outZh.ok, true);
  assert.equal(f.state.reviews.find(r => r.id === 490).state, 'DISMISSED', 'older duplicate bot review dismissed once');
  assert.equal(f.state.reviews.find(r => r.id === 495).state, 'CHANGES_REQUESTED', 'latest bot review kept active');
  assert.equal(f.state.reviews.find(r => r.id === 496).state, 'CHANGES_REQUESTED', 'human review untouched');
  assert.equal(f.state.reviews.at(-1).event, 'COMMENT');
  assert.equal(f.state.dismissals.length, 1);
  assert.deepEqual(f.state.dismissals[0], { id: 490, message: '已清理早先重复的阻断评审，保留最新一条。' });
  assert.ok(zhLogs.some(e => e.type === 'blocking_review_reused' && e.review_id === 495 && JSON.stringify(e.dismissed_duplicates) === '[490]'));

  // Follow-up Chinese inline blocking round: only 1 active bot CHANGES_REQUESTED remains -> 0 dismissals.
  const outZh2 = await publishReviewDelivery(f.h.store, await makeTask('t-dedupe-zh-2'), {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: '仍有另一处行内阻塞缺陷。',
    findings: [{
      id: 'FZ2', body: '存在空指针风险。', format: 'inline', path: 'src/app.ts', line: 2, side: 'RIGHT',
      actionable: true, severity: 'high', requires_human_decision: false,
    }],
    labels: [], verdict: 'veto', review_event: 'REQUEST_CHANGES',
    recommendation: 'comment', resolved_comments: [], skipped_files: [], overlapping_work: [],
  }, new Redactor(), async () => {}, () => {}, f.apiUrl);
  assert.equal(outZh2.ok, true);
  assert.equal(f.state.reviews.at(-1).event, 'COMMENT');
  assert.equal(f.state.dismissals.length, 1, 'steady state with 1 active blocking review performs zero dismissals');

  // Chinese pass round dismisses the single active bot review (#495) with Chinese copy.
  const outPassZh = await publishReviewDelivery(f.h.store, await makeTask('t-pass-zh'), {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: '全部阻塞问题已修复，检视通过。',
    findings: [], labels: [], verdict: 'pass',
    recommendation: 'comment', resolved_comments: [], skipped_files: [], overlapping_work: [],
  }, new Redactor(), async () => {}, () => {}, f.apiUrl);
  assert.equal(outPassZh.ok, true);
  assert.equal(f.state.dismissals.length, 2);
  assert.deepEqual(f.state.dismissals[1], { id: 495, message: '最新一轮检视已通过，自动解除旧阻断评审。' });
  assert.equal(f.state.reviews.find(r => r.id === 496).state, 'CHANGES_REQUESTED');

  // --- English PR: verify localized English deduplication & pass-clear copy (no "Superseded by...") ---
  f.state.reviews.push(
    { id: 491, user: { id: 999 }, state: 'CHANGES_REQUESTED', body: 'en-old-1' },
    { id: 497, user: { id: 999 }, state: 'CHANGES_REQUESTED', body: 'en-old-2' },
  );
  const outEn = await publishReviewDelivery(f.h.store, await makeTask('t-dedupe-en'), {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: 'Found a blocking edge case in English PR.',
    findings: [{
      id: 'FE1', body: 'Guard empty input.', format: 'inline', path: 'src/app.ts', line: 1, side: 'RIGHT',
      actionable: true, severity: 'high', requires_human_decision: false,
    }],
    labels: [], verdict: 'veto', review_event: 'REQUEST_CHANGES',
    recommendation: 'comment', resolved_comments: [], skipped_files: [], overlapping_work: [],
  }, new Redactor(), async () => {}, () => {}, f.apiUrl);
  assert.equal(outEn.ok, true);
  assert.equal(f.state.dismissals.length, 3);
  assert.deepEqual(f.state.dismissals[2], { id: 491, message: 'Deduplicated earlier blocking review; one active blocking review remains.' });
  assert.equal(f.state.reviews.find(r => r.id === 497).state, 'CHANGES_REQUESTED');

  const outPassEn = await publishReviewDelivery(f.h.store, await makeTask('t-pass-en'), {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: 'All blockers fixed; looks good to merge.',
    findings: [], labels: [], verdict: 'pass',
    recommendation: 'comment', resolved_comments: [], skipped_files: [], overlapping_work: [],
  }, new Redactor(), async () => {}, () => {}, f.apiUrl);
  assert.equal(outPassEn.ok, true);
  assert.equal(f.state.dismissals.length, 4);
  assert.deepEqual(f.state.dismissals[3], { id: 497, message: 'Blocking review findings were cleared in the latest review.' });
  assert.ok(f.state.dismissals.every(d => !/Superseded by/i.test(d.message)), 'legacy hardcoded Superseded copy must not be used');
});

// #133: an inline suggestion that cannot anchor a review comment degrades into the summary comment's fenced block
// instead of the delivery being rejected; the check run stays blocking but gets no annotation for the unverified
// position, which would fail the whole annotation batch.
test('publishReviewDelivery degrades an unanchorable suggested replacement into the summary comment', async t => {
  const f = await fixture(t);
  const head = 'b'.repeat(40);
  await seed(f.h.store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES(?,'101','task.request','running','Review PR #7',7,?,?)",
    't-rev-degrade', head, JSON.stringify({ target: { type: 'pr', number: 7, ref: head }, intent: 'review' }),
  );
  const row = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', 't-rev-degrade');
  await setGrant(f.h.store, row, ['review'], 'fixture', null);
  const out = await publishReviewDelivery(f.h.store, row, {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: 'One deterministic fix.',
    findings: [{
      id: 'F1', body: 'Off by one: `b` should be `a`.', format: 'inline', path: 'src/missing.ts', line: 3, side: 'RIGHT',
      suggested_replacement: 'const b = a;', actionable: true, requires_human_decision: false,
    }],
    labels: [], resolved_comments: [], skipped_files: [], overlapping_work: [],
  }, new Redactor(), async () => {}, () => {}, f.apiUrl);
  assert.equal(out.ok, true);
  // No inline review comment was posted (nothing could anchor); the block rides the summary comment, indented
  // inside the pending-details fence of the summary rendering.
  assert.equal(f.state.reviews.length, 0);
  assert.equal(f.state.comments.length, 1);
  assert.ok(/```suggestion\n\s*const b = a;\n\s*```/.test(String(f.state.comments[0].body)), JSON.stringify(f.state.comments[0].body));
  assert.equal(out.summary_comment_id, f.state.comments[0].id);
  // The check run is still blocking (one actionable finding) but carries no annotation for the unverified position.
  assert.equal(f.state.runs.length, 1);
  assert.equal(f.state.runs[0].conclusion, 'action_required');
  assert.equal((f.state.runs[0].output.annotations || []).length, 0);
});

test('installations without checks:write skip the check run without failing the caller', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin, { token: 'fixture-token' });
  await repository(admin, a.id, '101');
  const github = new GitHub(h.store, copyGet(h.store, "SELECT * FROM repositories WHERE id='101'"), new Redactor(), async () => {}, 'http://127.0.0.1:1');
  github.installationPermissions = { contents: 'read', issues: 'write', pull_requests: 'write', metadata: 'read' };
  const result = await postCodeReviewCheckRun(github, { headSha: 'd'.repeat(40), source: 'bot', qaOutcome: 'pass' });
  assert.equal(result.skipped, 'checks_permission_missing');
  assert.equal(result.conclusion, 'success');
});

test('postCodeReviewCheckRun creates a fresh check run instead of reusing a stale pre-PR run and clamps completed_at >= minCompletedAt', async t => {
  const f = await fixture(t);
  const head = 'e'.repeat(40);
  const prePrTime = new Date(Date.now() - 60_000).toISOString();
  const prCreatedAt = new Date(Date.now() + 2_000).toISOString();

  // Seed a stale pre-PR check run created before the PR existed (completed_at < prCreatedAt, pull_requests: []).
  f.state.runs.push({
    id: f.state.next++,
    name: 'launchpad/code-review',
    head_sha: head,
    external_id: 'launchpad/code-review:' + head,
    status: 'completed',
    conclusion: 'success',
    started_at: prePrTime,
    completed_at: prePrTime,
    pull_requests: [],
    output: { title: 'stale', summary: 'stale' },
  });

  // Publishing for PR #11 with minCompletedAt = prCreatedAt MUST create a new check run via POST instead of patching the stale run.
  const fresh = await postCodeReviewCheckRun(f.github, {
    headSha: head,
    source: 'bot',
    qaOutcome: 'pass',
    prNumber: 11,
    minCompletedAt: prCreatedAt,
  });
  assert.equal(fresh.updated, false, 'stale pre-PR check run must not be reused via PATCH');
  assert.equal(fresh.conclusion, 'success');
  assert.equal(f.state.runs.length, 2);
  const createdRun = f.state.runs[1];
  assert.equal(createdRun.id, fresh.id);
  assert.equal(createdRun.external_id, `launchpad/code-review:${head}:pr-11`);
  assert.ok(Date.parse(createdRun.completed_at) >= Date.parse(prCreatedAt), `expected completed_at >= prCreatedAt: ${createdRun.completed_at} vs ${prCreatedAt}`);
  assert.ok(Date.parse(createdRun.started_at) >= Date.parse(prCreatedAt), `expected started_at >= prCreatedAt: ${createdRun.started_at} vs ${prCreatedAt}`);
  // Simulate GitHub associating PR #11 on the newly created check run.
  createdRun.pull_requests = [{ number: 11 }];

  // Re-posting for the same PR #11 now finds the fresh PR-scoped run and updates it in place idempotently.
  const updated = await postCodeReviewCheckRun(f.github, {
    headSha: head,
    source: 'bot',
    qaOutcome: 'pass_with_issues',
    prNumber: 11,
    minCompletedAt: prCreatedAt,
  });
  assert.equal(updated.updated, true, 'fresh PR-linked check run should be updated in place');
  assert.equal(updated.id, createdRun.id);
  assert.equal(f.state.runs.length, 2, 'must not stack extra check runs once PR-linked run exists');
  assert.match(f.state.runs[1].output.summary, /pass_with_issues/);
});

test('publishReviewDelivery and Publisher.review downgrade REQUEST_CHANGES to COMMENT on bot-authored PRs without hitting HTTP 422 while preserving blocking Check Run (#457)', async t => {
  const f = await fixture(t);
  await setDeliveryGates(f.h.store, '101', {
    review_request_changes_on_veto: true,
    review_check_blocking_conclusion: 'action_required',
  }, 'admin');

  // Case 1: PR #7 is authored by the acting bot account (user.id === 999 === github.actorId), even without a
  // `bot_pull_requests` row. Blocking review with inline finding + verdict: 'veto' + review_event: 'REQUEST_CHANGES'
  // MUST downgrade to COMMENT (no 422), keep blocking: true, and still publish action_required Check Run.
  f.state.prAuthor = { id: 999, login: 'fixture-bot' };
  const logs1 = [];
  const task1 = {
    id: 'rev-self-pr-inline',
    repository_id: '101',
    kind: 'task.request',
    object_number: 7,
    head_sha: f.state.headSha,
    input: JSON.stringify({ target: { type: 'pr', number: 7 }, round: 1 }),
  };
  await seed(
    f.h.store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES(?,?,?,?,?,?,?,?)",
    task1.id, '101', 'task.request', 'running', 'Review self PR #7', 7, f.state.headSha, task1.input,
  );
  await setGrant(f.h.store, { id: task1.id, repository_id: '101' }, ['review'], 'role:manager', null);

  const out1 = await publishReviewDelivery(f.h.store, task1, {
    target: { type: 'pr', number: 7 },
    key: 'self-inline',
    summary: 'Found a blocking bug in self-authored PR.',
    findings: [{
      id: 'F1',
      body: 'Null check missing before dereference.',
      format: 'inline',
      path: 'src/app.ts',
      line: 1,
      side: 'RIGHT',
      actionable: true,
      severity: 'high',
      requires_human_decision: false,
    }],
    labels: [],
    verdict: 'veto',
    review_event: 'REQUEST_CHANGES',
    recommendation: 'comment',
    resolved_comments: [],
    skipped_files: [],
    overlapping_work: [],
  }, new Redactor(), async () => {}, entry => logs1.push(entry), f.apiUrl);

  assert.equal(out1.ok, true);
  assert.equal(out1.blocking, true);
  assert.equal(out1.review_event, 'COMMENT');
  assert.equal(f.state.reviews.length, 1);
  assert.equal(f.state.reviews[0].event, 'COMMENT');
  assert.equal(f.state.reviews[0].state, 'COMMENTED');
  assert.equal(out1.check_run?.conclusion, 'action_required');
  assert.equal(f.state.runs.at(-1)?.conclusion, 'action_required');
  assert.ok(logs1.some(entry => entry.type === 'review_event_downgraded' && entry.from === 'REQUEST_CHANGES' && entry.to === 'COMMENT' && entry.reason === 'bot_authored_pull_request'));

  // Case 2: PR #7 recorded in `bot_pull_requests`, discussion-only veto (no inline comments):
  // MUST NOT submit a top-level REQUEST_CHANGES review (no 422), posts summary + action_required Check Run.
  await seed(
    f.h.store,
    "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',7,'7007','999','101','bot/issue-7',?,'dev-7',0)",
    f.state.headSha,
  );
  const task2 = {
    id: 'rev-self-pr-veto-only',
    repository_id: '101',
    kind: 'task.request',
    object_number: 7,
    head_sha: f.state.headSha,
    input: JSON.stringify({ target: { type: 'pr', number: 7 }, round: 1 }),
  };
  await seed(
    f.h.store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES(?,?,?,?,?,?,?,?)",
    task2.id, '101', 'task.request', 'running', 'Review self PR #7 (veto only)', 7, f.state.headSha, task2.input,
  );
  await setGrant(f.h.store, { id: task2.id, repository_id: '101' }, ['review'], 'role:manager', null);

  const out2 = await publishReviewDelivery(f.h.store, task2, {
    target: { type: 'pr', number: 7 },
    key: 'self-veto-only',
    summary: 'Missing required regression test before merge.',
    findings: [],
    labels: [],
    verdict: 'veto',
    review_event: 'REQUEST_CHANGES',
    recommendation: 'comment',
    resolved_comments: [],
    skipped_files: [],
    overlapping_work: [],
  }, new Redactor(), async () => {}, () => {}, f.apiUrl);

  assert.equal(out2.ok, true);
  assert.equal(out2.blocking, true);
  assert.equal(out2.review_event, 'COMMENT');
  assert.equal(f.state.reviews.length, 1, 'discussion-only blocking review on self PR must not POST a REQUEST_CHANGES review');
  assert.equal(out2.check_run?.conclusion, 'action_required');

  // Case 3: Direct Publisher.review() defense-in-depth also downgrades REQUEST_CHANGES on a bot-owned PR.
  const task3 = {
    id: 'rev-self-pr-direct-pub',
    repository_id: '101',
    kind: 'task.request',
    object_number: 7,
    head_sha: f.state.headSha,
    input: JSON.stringify({ target: { type: 'pr', number: 7 }, round: 1 }),
  };
  await seed(
    f.h.store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES(?,?,?,?,?,?,?,?)",
    task3.id, '101', 'task.request', 'running', 'Direct publisher self PR #7', 7, f.state.headSha, task3.input,
  );
  await setGrant(f.h.store, { id: task3.id, repository_id: '101' }, ['review'], 'role:manager', null);
  const publisher = new Publisher(f.h.store, f.github, task3, async () => {});
  await publisher.review(
    { summary: 'Direct publisher check.', findings: [], resolved_comments: [], reviewed_sha: f.state.headSha, reviewed_heads: [], coverage: ['PR #7 (1 file)'] },
    [{ filename: 'src/app.ts', status: 'modified', patch: '@@ -1,2 +1,2 @@\n-old1\n-old2\n+new1\n+new2' }],
    { language: 'en', target: { type: 'pr', number: 7 }, prAuthorId: 999, reviewEvent: 'REQUEST_CHANGES' },
  );
  assert.equal(f.state.reviews.length, 1, 'direct Publisher.review must also refuse to POST REQUEST_CHANGES on a bot-authored PR');
});

test('publishReviewDelivery with only non-blocking (actionable: false) findings stays green, posts COMMENT, and skips failure annotations (#458)', async t => {
  const f = await fixture(t);
  const head = f.state.headSha;
  await seed(f.h.store, "UPDATE policies SET capability_ceiling='comment' WHERE repository_id='101'");
  await setDeliveryGates(f.h.store, '101', { review_request_changes_on_veto: true }, 'operator');
  await seed(f.h.store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input) VALUES(?,'101','task.request','running','Review PR #7',7,?,?)",
    't-non-blocking', head, JSON.stringify({ target: { type: 'pr', number: 7, ref: head }, intent: 'review' }),
  );
  const row = copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', 't-non-blocking');
  await setGrant(f.h.store, row, ['review'], 'fixture', null);

  const out = await publishReviewDelivery(f.h.store, row, {
    target: { type: 'pr', number: 7 },
    key: null,
    summary: '改动没有阻塞缺陷，附一条可选优化建议。',
    findings: [{
      id: 'F1',
      title: '可选精简局部变量命名',
      severity: 'low',
      rule_id: 'review.simpler',
      body: '可以将临时变量改名以提升可读性。',
      format: 'inline',
      path: 'src/app.ts',
      line: 1,
      side: 'RIGHT',
      actionable: false,
      requires_human_decision: false,
    }],
    labels: [],
    resolved_comments: [],
    skipped_files: [],
    overlapping_work: [],
  }, new Redactor(), async () => {}, () => {}, f.apiUrl);

  assert.equal(out.ok, true);
  assert.equal(out.blocking, false);
  assert.equal(out.review_event, 'COMMENT');
  assert.equal(f.state.reviews.length, 1);
  assert.equal(f.state.reviews[0].event, 'COMMENT');
  assert.equal(f.state.reviews[0].state, 'COMMENTED');
  assert.ok(f.state.reviewComments[0].body.startsWith('**[非阻塞建议]** '), f.state.reviewComments[0].body);
  assert.match(f.state.comments[0].body, /可选精简局部变量命名[\s\S]*非阻塞建议/);
  assert.equal(f.state.runs.length, 1);
  assert.equal(f.state.runs[0].conclusion, 'success');
  assert.equal((f.state.runs[0].output.annotations || []).length, 0);
});
