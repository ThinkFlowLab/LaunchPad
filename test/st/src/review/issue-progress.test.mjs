import test from 'node:test';
import assert from 'node:assert/strict';
import { credentialExamples, maskedExamples, pgpBlock } from '../../../fixtures/public-credentials.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { GitHub } from '../../../../dist/github/client.js';
import { Redactor, sha, TaskError } from '../../../../dist/agent/common.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { clearProgressSettleMetricsForTest, dueProgress, progressGithubPermissions, progressSettleMetrics, renderProgress, reportMilestone, schedulePrProgressCardRefreshForWebhook, settleProgress, settleStuckMultiRoundProgress, startProgress } from '../../../../dist/review/progress.js';
import { Publisher } from '../../../../dist/github/publisher.js';
import { publishReviewDelivery } from '../../../../dist/tasks/github-write.js';
import { recordBasis } from '../../../../dist/dispatch/basis.js';
import { insertTaskLog } from '../../../../dist/storage/payloads.js';
import { configurePublicBoard } from '../../../../dist/public-board/state.js';
import { readPrProgressCards } from '../../../../dist/review/pr-progress-card.js';

import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
// #1047: what an Issue development shows on its Issue. A fake GitHub for Issue #5: labels by name, the Issue's labels and
// comments, comment edits. `lose` drops the answer of the next comment POST after GitHub stored it; `fail` answers 500.
async function fixture(t) {
  const state = { requests: [], comments: [], labels: [], repositoryLabels: [], created: [], pullBodies: {}, pullStates: {}, next: 100, lose: false, fail: false, onPatch: null };
  const repo = '/repos/fixture/project-101';
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {}, path = decodeURIComponent(new URL(req.url, 'http://fixture').pathname);
    state.requests.push(`${req.method} ${path}`);
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (state.fail && path.startsWith(repo)) return send({ message: 'Server Error' }, 500);
    if (path === '/user') return send({ id: 999, login: 'fixture-bot' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    const named = /^\/repos\/fixture\/project-101\/labels\/(.+)$/.exec(path);
    if (named) return state.repositoryLabels.includes(named[1]) ? send({ name: named[1] }) : send({ message: 'Not Found' }, 404);
    if (path === repo + '/issues/5' && req.method === 'GET') return send({ number: 5, title: 'parsePairs', body: 'body', state: 'open', labels: state.labels.map(name => ({ name })) });
    const pullMatch = /^\/repos\/fixture\/project-101\/pulls\/(\d+)$/.exec(path);
    if (pullMatch && req.method === 'GET') {
      const prState = state.pullStates[pullMatch[1]] ?? {};
      return send({ number: Number(pullMatch[1]), body: Object.prototype.hasOwnProperty.call(state.pullBodies, pullMatch[1]) ? state.pullBodies[pullMatch[1]] : '',
        state: prState.state ?? 'open', merged: prState.merged ?? false });
    }
    if (path === repo + '/labels' && req.method === 'GET') return send(state.repositoryLabels.map(name => ({ name, description: '' })));
    if (path === repo + '/labels' && req.method === 'POST') { state.created.push(body); state.repositoryLabels.push(body.name); return send(body, 201); }
    if (path === repo + '/issues/5/labels' && req.method === 'POST') { for (const name of body.labels) if (!state.labels.includes(name)) state.labels.push(name); return send(state.labels.map(name => ({ name }))); }
    const label = /^\/repos\/fixture\/project-101\/issues\/5\/labels\/(.+)$/.exec(path);
    if (label && req.method === 'DELETE') { if (!state.labels.includes(label[1])) return send({ message: 'Label does not exist' }, 404); state.labels = state.labels.filter(name => name !== label[1]); return send(state.labels.map(name => ({ name }))); }
    const issueCommentsPath = /^\/repos\/fixture\/project-101\/issues\/(\d+)\/comments$/.exec(path);
    if (issueCommentsPath) {
      const issueNumber = Number(issueCommentsPath[1]);
      if (req.method === 'GET') return send(state.comments.filter(c => c.issue === issueNumber));
      const value = { id: state.next++, body: body.body, user: { id: 999 }, issue: issueNumber, html_url: `https://github.invalid/fixture/project-101/pull/${issueNumber}#issuecomment-${state.next - 1}` };
      state.comments.push(value);
      if (state.lose) { state.lose = false; res.destroy(); return; }
      return send(value, 201);
    }
    const comment = /^\/repos\/fixture\/project-101\/issues\/comments\/(\d+)$/.exec(path);
    if (comment && req.method === 'GET') { const found = state.comments.find(c => String(c.id) === comment[1]); return found ? send(found) : send({ message: 'Not Found' }, 404); }
    if (comment && req.method === 'PATCH') {
      const found = state.comments.find(c => String(c.id) === comment[1]);
      if (!found) return send({ message: 'Not Found' }, 404);
      found.body = body.body;
      if (typeof state.onPatch === 'function') await state.onPatch(found);
      return send(found);
    }
    send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const h = await harness(t), { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
  const url = 'http://127.0.0.1:' + server.address().port;
  const github = new GitHub(h.store, copyGet(h.store, "SELECT * FROM repositories WHERE id='101'"), new Redactor(), async () => {}, url);
  Object.assign(github, { token: 'ghs_fixture', fullName: 'fixture/project-101', actorId: '999' });
  let n = 0;
  // A development of Issue #5 the Manager started on its rule, with its brief.
  const task = async (status = 'running', extra = {}) => {
    const id = String(++n).padStart(48, 'd'), now = new Date().toISOString();
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,created_at,updated_at) VALUES(?,'101','development.issue',?,'dev',?,5,?,?)", id, status,
      JSON.stringify({ manager: { reason: '检视结论为可开发，无人认领', brief: { goal: 'Keep "=" inside values.', criteria: ['A save/load test with "abc=="'] } } }), now, now);
    await recordBasis(h.store, id, { kind: 'project_rule', passage: 'The bot may develop an Issue on its own when …', prompt_revision: 'builtin:x' });
    if (Object.keys(extra).length) await seed(h.store, `UPDATE tasks SET ${Object.keys(extra).map(key => key + '=?').join(',')} WHERE id=?`, ...Object.values(extra), id);
    return copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', id);
  };
  const set = async (id, fields) => await seed(h.store, `UPDATE tasks SET ${Object.keys(fields).map(key => key + '=?').join(',')} WHERE id=?`, ...Object.values(fields), id);
  const row = async id => (await h.store.pg.sql`SELECT * FROM issue_development_progress WHERE task_id=${id}`)[0];
  const issue = { number: 5, title: 'parsePairs cuts values that contain "="', body: 'token=abc== loads as abc.' };
  const setPrBody = (number, body) => { state.pullBodies[String(number)] = body; };
  const setPrState = (number, patch) => { state.pullStates[String(number)] = { ...(state.pullStates[String(number)] ?? {}), ...patch }; };
  return { h, admin, state, github, url, task, set, row, issue, setPrBody, setPrState };
}
const posts = state => state.requests.filter(r => r === 'POST /repos/fixture/project-101/issues/5/comments').length;
const prReminders = (state, number) => state.comments.filter(c => c.issue === number && String(c.body).includes(`dept-bot:closing-keyword:`)).length;
const patches = state => state.requests.filter(r => r.startsWith('PATCH /repos/fixture/project-101/issues/comments/')).length;

test('the development status comment masks credentials before clipping, sending and hashing the body', async t => {
  const f = await fixture(t), store = f.h.store;
  const task = await f.task('running', {input:JSON.stringify({manager:{brief:{goal:'Investigate '+credentialExamples+'.'}}})});
  await startProgress(store, task, f.issue);
  assert.equal(await settleProgress(store, task.id, f.github), true);
  assert.ok(f.state.comments[0].body.includes('Investigate '+maskedExamples+'.'));
  const longKey = pgpBlock.replace('example material','sensitive example '.repeat(100));
  const plan = {milestone:'plan', conclusion:'Keep public context '+longKey+' intact.', changes:['Document body and opaque-installation-example.']};
  assert.equal((await reportMilestone(store, task.id, plan)).recorded, true);
  f.github.redactor.add('opaque-installation-example');
  assert.equal(await settleProgress(store, task.id, async () => f.github, { now: Date.now() + 61_000 }), true);
  const body = f.state.comments[0].body;
  assert.ok(body.includes('Keep public context [REDACTED] intact.'));
  assert.ok(body.includes('Document body and [REDACTED].'));
  assert.equal((await f.row(task.id)).body_sha, sha(body));
  assert.equal(await settleProgress(store, task.id, f.github), true);
  assert.equal(posts(f.state), 1); assert.equal(patches(f.state), 1);
});

test('a development puts the developing label on, creating it first, and keeps one comment it only edits until its pull request', async t => {
  const f = await fixture(t), task = await f.task();
  await startProgress(f.h.store, task, f.issue);
  assert.equal(await settleProgress(f.h.store, task.id, f.github), true);
  // The repository had no such label: it is created with its color and meaning, then put on the Issue.
  assert.deepEqual(f.state.created, [{ name: 'bot-developing', color: 'fbca04', description: 'The bot is developing this Issue; removed when its pull request is opened or it stops' }]);
  assert.deepEqual(f.state.labels, ['bot-developing']);
  assert.equal(f.state.comments.length, 1);
  const start = f.state.comments[0].body;
  assert.match(start, /\*\*Status\*\*: In development/); assert.match(start, /\*\*Started on\*\*: a rule of the project's Manager prompt/);
  assert.match(start, /\*\*Goal\*\*: Keep "=" inside values\./); assert.match(start, /- A save\/load test with "abc=="/);
  assert.ok(start.endsWith(`<!-- dept-bot:development-status:${task.id} -->`));
  // Nothing changed: no request at all, and a client that would have to connect first is not even made.
  const before = f.state.requests.length; assert.equal(await settleProgress(f.h.store, task.id, f.github), true); assert.equal(f.state.requests.length, before);
  assert.equal(await settleProgress(f.h.store, task.id, () => assert.fail('nothing to write')), true);
  // The plan is an edit of the same comment. A routine "developing" report or an incomplete plan is refused.
  assert.equal((await reportMilestone(f.h.store, task.id, { milestone: 'developing' })).error, 'milestone_invalid');
  assert.equal((await reportMilestone(f.h.store, task.id, { milestone: 'plan', conclusion: 'cut at every "="' })).error, 'milestone_invalid');
  // The comment is in the Issue's language: a milestone in another one is sent back to be written again.
  assert.equal((await reportMilestone(f.h.store, task.id, { milestone: 'plan', conclusion: 'parsePairs 在每个 "=" 处切分。', changes: ['改用 splitOnce'] })).error, 'milestone_language');
  assert.deepEqual(await reportMilestone(f.h.store, task.id, { milestone: 'plan', conclusion: 'parsePairs splits at every "=". <!-- dept-bot:fake -->', decisions: [{ decision: 'Reuse splitOnce', reason: 'It already splits once' }],
    changes: ['parsePairs uses splitOnce'], acceptance: ['save/load test'] }), { recorded: true, milestone: 'plan' });
  await settleProgress(f.h.store, task.id, f.github, { now: Date.now() + 61_000 });
  assert.equal(posts(f.state), 1); assert.equal(patches(f.state), 1);
  assert.match(f.state.comments[0].body, /#### Analysis and plan/); assert.match(f.state.comments[0].body, /- Reuse splitOnce: It already splits once/);
  // Agent text cannot start an HTML comment and fake the bot's marker.
  assert.match(f.state.comments[0].body, /&lt;!-- dept-bot:fake -->/);
  // The completed milestone waits for the pull request; once it exists the label comes off and the comment shows it.
  await reportMilestone(f.h.store, task.id, { milestone: 'completed', delivery_status: 'complete', changes: ['Values keep every "="'], tests: ['npm test: 9 passed'] });
  await settleProgress(f.h.store, task.id, f.github); assert.equal(patches(f.state), 1);
  assert.deepEqual(f.state.labels, ['bot-developing']);
  f.state.labels.push('bug');
  f.setPrBody(12, 'Closes #5');
  await f.set(task.id, { status: 'pr_opened', result: JSON.stringify({ summary: 'Keep "=".', pr_number: 12, pr_url: 'https://github.invalid/pull/12', validation: { source: 'agent', command: 'npm test' }, test_command: 'npm test' }) });
  assert.equal(await settleProgress(f.h.store, task.id, f.github), true);
  assert.deepEqual(f.state.labels, ['bug', 'bot-developed']); assert.equal(posts(f.state), 1);
  assert.equal(await settleProgress(f.h.store, task.id, () => assert.fail('already settled')), true);
  const done = f.state.comments[0].body;
  assert.match(done, /\*\*Status\*\*: Pull request #12 opened/); assert.match(done, /\[#12\]\(https:\/\/github\.invalid\/pull\/12\)/);
  assert.match(done, /- Values keep every "="/); assert.match(done, /- npm test: 9 passed/);
  assert.deepEqual([(await f.row(task.id)).final, (await f.row(task.id)).label_on], [1, 0]);
  assert.equal((await dueProgress(f.h.store)).length, 0);
  // A label the repository already has is not created again.
  const second = await f.task(); await startProgress(f.h.store, second, f.issue); await settleProgress(f.h.store, second.id, f.github);
  assert.deepEqual(f.state.created.map(label => label.name), ['bot-developing', 'bot-developed']);
  assert.deepEqual(f.state.labels, ['bug', 'bot-developed', 'bot-developing']);
  await f.set(second.id, { status: 'cancelled', error_code: 'user_cancel' });
  await settleProgress(f.h.store, second.id, f.github);
  assert.deepEqual(f.state.labels, ['bug', 'bot-developed']);
});

test('an existing bot PR marks its source Issue even with no in-progress label; a lost label response retries only the label', async t => {
  const f = await fixture(t);
  await f.admin('/api/repositories/101/policy', 'PATCH', { developing_label: '' });
  f.state.repositoryLabels.push('bot-developed');
  const task = await f.task();
  await startProgress(f.h.store, task, f.issue);
  await settleProgress(f.h.store, task.id, f.github);
  await reportMilestone(f.h.store, task.id, { milestone: 'completed', delivery_status: 'complete', changes: ['Fixed.'], tests: ['npm test: 9 passed'] });
  f.setPrBody(12, 'Closes #5');
  await f.set(task.id, { status: 'completed', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12' }) });

  const request = f.github.request.bind(f.github);
  f.github.request = async (method, path, body, ...rest) => {
    const result = await request(method, path, body, ...rest);
    if (method === 'POST' && body?.labels?.includes('bot-developed')) throw new TaskError('github_response_unknown');
    return result;
  };
  assert.equal(await settleProgress(f.h.store, task.id, f.github), false);
  const row = (await f.row(task.id));
  assert.deepEqual((await dueProgress(f.h.store, row.next_at)).map(r => r.task_id), [task.id]);
  assert.deepEqual(f.state.labels, ['bot-developed']);
  assert.match(f.state.comments[0].body, /Pull request #12 updated/);
  f.github.request = request;
  assert.equal(await settleProgress(f.h.store, task.id, f.github), true);
  assert.deepEqual(f.state.labels, ['bot-developed']);
  assert.deepEqual(f.state.created, []);
  assert.equal(posts(f.state), 1); assert.equal(patches(f.state), 1);
  assert.equal((await f.row(task.id)).final, 1);
});

test('a failing comment edit does not delay the completion label or make retries add it again', async t => {
  const f = await fixture(t), task = await f.task();
  await startProgress(f.h.store, task, f.issue);
  await settleProgress(f.h.store, task.id, f.github);
  await reportMilestone(f.h.store, task.id, { milestone: 'completed', delivery_status: 'complete', changes: ['Fixed.'], tests: ['npm test: 9 passed'] });
  f.setPrBody(12, 'Closes #5');
  await f.set(task.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12' }) });
  const request = f.github.request.bind(f.github);
  f.github.request = async (method, ...args) => {
    if (method === 'PATCH') throw new TaskError('github_http_403');
    return request(method, ...args);
  };
  assert.equal(await settleProgress(f.h.store, task.id, f.github), false);
  assert.deepEqual(f.state.labels, ['bot-developed']);
  const at = f.state.requests.length;
  f.github.request = request;
  assert.equal(await settleProgress(f.h.store, task.id, f.github), true);
  assert.deepEqual(f.state.requests.slice(at), ['GET /repos/fixture/project-101/pulls/12', 'GET /repos/fixture/project-101/issues/comments/101', `PATCH /repos/fixture/project-101/issues/comments/${(await f.row(task.id)).comment_id}`]);
});

test('a retry after a lost answer finds the comment it made instead of creating a second one, and failures wait longer each time', async t => {
  const f = await fixture(t), task = await f.task();
  await startProgress(f.h.store, task, f.issue); f.state.repositoryLabels.push('bot-developing');
  f.state.lose = true;
  assert.equal(await settleProgress(f.h.store, task.id, f.github), false);
  let row = (await f.row(task.id));
  assert.deepEqual([row.posting, row.comment_id, row.failures, row.pending, row.error], [1, null, 1, 1, 'github_response_unknown']);
  assert.ok(row.next_at > Date.now() + 20_000);
  // Not due before its wait; then the retry finds the comment by its marker.
  assert.equal((await dueProgress(f.h.store)).length, 0);
  assert.equal((await dueProgress(f.h.store, row.next_at)).length, 1);
  assert.equal(await settleProgress(f.h.store, task.id, f.github), true);
  assert.equal(posts(f.state), 1); assert.equal(f.state.comments.length, 1);
  row = (await f.row(task.id)); assert.deepEqual([row.posting, row.comment_id, row.failures, row.error], [0, String(f.state.comments[0].id), 0, null]);
  // GitHub refusing every write: each failure doubles the wait, and after twelve the Issue is given up; the task is not touched.
  f.state.fail = true; await reportMilestone(f.h.store, task.id, { milestone: 'stopped', reason: 'x' }); await f.set(task.id, { status: 'failed', error_code: 'create_pull_request_required' });
  const waits = [];
  for (let i = 0; i < 12; i++) { const at = Date.now(); assert.equal(await settleProgress(f.h.store, task.id, f.github), false); waits.push((await f.row(task.id)).next_at - at); }
  assert.ok(waits[1] > waits[0] * 1.5 && waits.at(-1) <= 3600_000 + 1000, JSON.stringify(waits));
  assert.equal((await f.row(task.id)).final, 1); assert.equal(copyGet(f.h.store, 'SELECT status FROM tasks WHERE id=?', task.id).status, 'failed');
  assert.equal((await dueProgress(f.h.store, Date.now() + 7200_000)).length, 0, 'a development given up is not swept again');
});

test('a development that stops without a pull request takes the developing label off, marks needs-human when actionable and says why', async t => {
  const f = await fixture(t);
  const cases = [
    // The agent's own reason wins; else the summary of an unchanged tree; else the control plane's stop.
    [{ status: 'completed', result: JSON.stringify({ status: 'no_changes', summary: 'The change needs a decision on the file format.' }) }, null, /\*\*Status\*\*: Ended \(no pull request\)[\s\S]*The change needs a decision on the file format\./, true],
    [{ status: 'failed', error_code: 'create_pull_request_required' }, { milestone: 'stopped', reason: 'Two designs fit; a maintainer must pick one.', human_action: 'Choose escaping or splitting at the first "=".' },
      /\*\*Reason\*\*: Two designs fit; a maintainer must pick one\.[\s\S]*\*\*What a person needs to do\*\*: Choose escaping/, true],
    [{ status: 'cancelled', error_code: 'object_closed_or_draft' }, null, /The Issue was closed, so the development was cancelled\./, false],
    [{ status: 'cancelled', error_code: 'user_cancel' }, null, /Someone cancelled this development in the console\./, false],
    [{ status: 'waiting_permission', error_code: 'development_not_approved' }, null, /The development label was removed[\s\S]*Add the development label again/, true],
    [{ status: 'failed', error_code: 'model_http_400' }, null, /The development failed \(model_http_400\)\.[\s\S]*press Retry/, true],
  ];
  for (const [state, milestone, expected, expectNeedsHuman] of cases) {
    const task = await f.task();
    // Pass live Issue labels as real GitHub fetches do: starting development clears any prior bot-needs-human label.
    await startProgress(f.h.store, task, { ...f.issue, labels: f.state.labels.map(name => ({ name })) });
    await settleProgress(f.h.store, task.id, f.github);
    assert.deepEqual(f.state.labels, ['bot-developing']);
    if (milestone) assert.equal((await reportMilestone(f.h.store, task.id, milestone)).recorded, true);
    // The development ended outside a run (or the run left it): the sweep finds it by its status.
    await f.set(task.id, state);
    assert.deepEqual((await dueProgress(f.h.store)).map(row => row.task_id), [task.id]);
    assert.equal(await settleProgress(f.h.store, task.id, f.github), true);
    assert.deepEqual(f.state.labels, expectNeedsHuman ? ['bot-needs-human'] : [], JSON.stringify(state));
    assert.match(f.state.comments.at(-1).body, expected);
    assert.equal(f.state.comments.filter(c => c.body.includes(task.id)).length, 1);
  }
  // A paused development waits for a person: the developing label comes off and needs-human goes on; retried, it flips back.
  const paused = await f.task(); await startProgress(f.h.store, paused, { ...f.issue, labels: f.state.labels.map(name => ({ name })) }); await settleProgress(f.h.store, paused.id, f.github);
  assert.deepEqual(f.state.labels, ['bot-developing']);
  await f.set(paused.id, { status: 'paused', error_code: 'user_pause' }); await settleProgress(f.h.store, paused.id, f.github);
  assert.deepEqual(f.state.labels, ['bot-needs-human']); assert.match(f.state.comments.at(-1).body, /\*\*Status\*\*: Paused[\s\S]*Press Retry/);
  assert.equal((await f.row(paused.id)).final, 0, 'a pause is not the end');
  await f.set(paused.id, { status: 'running', error_code: null });
  await startProgress(f.h.store, copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', paused.id), f.issue); await settleProgress(f.h.store, paused.id, f.github);
  assert.deepEqual(f.state.labels, ['bot-developing']); assert.match(f.state.comments.at(-1).body, /\*\*Status\*\*: In development/);
  assert.doesNotMatch(f.state.comments.at(-1).body, /#### Stopped/);

  // Disabling needs_human_label leaves no label even when development fails.
  assert.equal((await f.admin('/api/repositories/101/policy', 'PATCH', { needs_human_label: '' })).status, 200);
  f.state.labels = [];
  const disabledTask = await f.task(); await startProgress(f.h.store, disabledTask, f.issue); await settleProgress(f.h.store, disabledTask.id, f.github);
  await f.set(disabledTask.id, { status: 'failed', error_code: 'model_http_400' });
  await settleProgress(f.h.store, disabledTask.id, f.github);
  assert.deepEqual(f.state.labels, []);
});

test('the comment speaks the Issue\'s language, and a project without a developing label gets the comment only', async t => {
  const f = await fixture(t), task = await f.task();
  await startProgress(f.h.store, task, { number: 5, title: 'parsePairs 截断带等号的值', body: '保存后读回来值少了一截。' });
  const body = renderProgress((await f.row(task.id)), copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', task.id));
  assert.match(body, /### bot 开发进展/); assert.match(body, /\*\*状态\*\*：开发中/); assert.match(body, /\*\*开始依据\*\*：项目 Manager 提示词里的规则允许 bot 自行开发。检视结论为可开发，无人认领/);
  assert.equal((await reportMilestone(f.h.store, task.id, { milestone: 'stopped', reason: 'The format needs a decision.' })).error, 'milestone_language');
  assert.equal((await reportMilestone(f.h.store, task.id, { milestone: 'stopped', reason: '文件格式要由人决定（`parsePairs`）。' })).recorded, true);
  assert.equal((await f.admin('/api/repositories/101/policy', 'PATCH', { developing_label: '' })).status, 200);
  const unlabeled = await f.task(); await startProgress(f.h.store, unlabeled, f.issue); await settleProgress(f.h.store, unlabeled.id, f.github);
  assert.equal((await f.row(unlabeled.id)).label, null); assert.deepEqual(f.state.labels, []); assert.equal(f.state.comments.length, 1);
});

test('the engine sweep settles a development that ended outside its run', async t => {
  const f = await fixture(t), task = await f.task();
  await startProgress(f.h.store, task, f.issue); await settleProgress(f.h.store, task.id, f.github);
  assert.deepEqual(f.state.labels, ['bot-developing']);
  // A person cancelled it in the console: no run of it will settle the Issue; the engine's tick does.
  await f.set(task.id, { status: 'cancelled', error_code: 'user_cancel' });
  const engine = new TaskEngine(f.h.store, { call: async () => ({ state: 'ready', generation: 1 }) }, f.url);
  t.after(() => engine.close());
  await engine.tick(); await engine.progressSweep;
  assert.deepEqual(f.state.labels, []); assert.match(f.state.comments[0].body, /Someone cancelled this development/);
  assert.equal((await f.row(task.id)).final, 1);
});

test('Issue post_review adds needs_human_label on needs_information/human_decision_required and removes it when ready (#1215)', async t => {
  const f = await fixture(t);
  // Seed token/account/installation details so publishReviewDelivery connects to the fake GitHub server.
  const reviewTask = async (id) => {
    const now = new Date().toISOString();
    await seed(f.h.store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,head_sha,created_at,updated_at) VALUES(?,'101','task.request','running','review',?,5,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',?,?)`,
      id, JSON.stringify({ target: { type: 'issue', number: 5 } }), now, now,
    );
    await seed(f.h.store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', id, JSON.stringify(['review']), now);
    return copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', id);
  };

  // Round 1: needs_information -> creates & adds bot-needs-human + bot-reviewed, and renders status header
  const t1 = await reviewTask('rev-nh-1');
  const out1 = await publishReviewDelivery(f.h.store, t1, {
    target: { type: 'issue', number: 5 },
    key: null,
    summary: '缺少复现步骤。',
    findings: [{ id: 'F1', format: 'discussion', body: '请补充复现输入', requires_human_decision: true, human_action: '补充复现输入' }],
    resolved_comments: [],
    labels: [],
    conclusion: 'needs_information',
    recommendation: '需要补充复现步骤。',
  }, new Redactor(), async () => {}, () => {}, f.url);
  assert.equal(out1.ok, true);
  assert.ok(f.state.labels.includes('bot-reviewed'));
  assert.ok(f.state.labels.includes('bot-needs-human'));
  assert.ok(f.state.created.some(l => l.name === 'bot-needs-human' && l.color === 'd93f0b'));
  assert.match(f.state.comments[0].body, /\*\*自动开发状态\*\*：暂不可开发（需补充信息）/);

  // Round 2: ready_for_development -> removes bot-needs-human and updates status header
  const t2 = await reviewTask('rev-nh-2');
  const out2 = await publishReviewDelivery(f.h.store, t2, {
    target: { type: 'issue', number: 5 },
    key: null,
    summary: '问题已确认，可以直接修复。',
    findings: [],
    resolved_comments: [],
    labels: [],
    conclusion: 'ready_for_development',
    recommendation: '可直接开发。',
  }, new Redactor(), async () => {}, () => {}, f.url);
  assert.equal(out2.ok, true);
  assert.ok(f.state.labels.includes('bot-reviewed'));
  assert.equal(f.state.labels.includes('bot-needs-human'), false);
  assert.match(f.state.comments[0].body, /\*\*自动开发状态\*\*：可开发/);
});

test('Issue review replies lead with conclusion, brief and human guidance, with expandable missing info and confirmed basis for all three cases (#81)', async t => {
  const f = await fixture(t);
  const reviewTask = async (id) => {
    const now = new Date().toISOString();
    await seed(f.h.store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,head_sha,created_at,updated_at) VALUES(?,'101','task.request','running','review',?,5,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',?,?)`,
      id, JSON.stringify({ target: { type: 'issue', number: 5 } }), now, now);
    await seed(f.h.store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', id, JSON.stringify(['review']), now);
    return copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', id);
  };
  const publish = async (id, payload) => {
    const task = await reviewTask(id);
    return publishReviewDelivery(f.h.store, task, { target: { type: 'issue', number: 5 }, key: null, resolved_comments: [], labels: [], ...payload }, new Redactor(), async () => {}, () => {}, f.url);
  };

  // 1. A directly answerable question: conclusion, brief and next step, with the basis collapsed.
  const answer = await publish('rev-answer', {
    summary: '可以，parsePairs 按第一个等号切分，当前行为符合预期。',
    findings: [{ id: 'F1', format: 'discussion', title: '已确认行为', body: '当前实现按第一个等号切分，并保留后面的等号。' }],
    conclusion: 'no_code_change',
    recommendation: '按当前行为使用即可，无需改代码。',
  });
  assert.equal(answer.ok, true);
  let body = f.state.comments[0].body;
  assert.match(body, /^\*\*自动开发状态\*\*：无需改代码/);
  assert.ok(body.indexOf('当前行为符合预期') < body.indexOf('<details>'), 'conclusion/brief precedes expandable details');
  assert.match(body, /\*\*建议下一步\*\*：按当前行为使用即可，无需改代码。/);
  assert.match(body, /<details>\n<summary><strong>已确认依据（1）<\/strong><\/summary>[\s\S]*当前实现按第一个等号切分/);
  assert.equal((body.match(/<details/g) || []).length, 1, 'Issue review uses single-layer <details> without nested details');
  assert.ok(!body.includes('<summary>详情</summary>') && !body.includes('**交付摘要**'), body);
  assert.ok(!body.includes('待补充'), 'a direct answer has no missing-info group');
  assert.equal(f.state.comments.length, 1);

  // 2. Missing information: the question and next step stay visible; missing items and confirmed findings are expandable.
  const needs = await publish('rev-needs', {
    summary: '目前只能确认预览在窄屏下可能遮挡按钮，需要补充窗口宽度。',
    findings: [
      { id: 'F1', format: 'discussion', body: '请补充出现遮挡时的窗口宽度。', title: '窗口宽度', requires_human_decision: true, human_action: '补充复现输入' },
      { id: 'F2', format: 'discussion', body: '两列内容在窄屏下会相互挤压。', title: '两列内容相互挤压' },
    ],
    conclusion: 'needs_information',
    recommendation: '请补充窗口宽度后重新检视。',
    human_decision: { kind: 'missing_info', question: '出现遮挡时窗口宽度是多少像素？', context: '已确认窄屏下两列内容会相互挤压。', missing_items: ['窗口宽度'] },
  });
  assert.equal(needs.ok, true);
  body = f.state.comments[0].body;
  assert.match(body, /\*\*自动开发状态\*\*：暂不可开发（需补充信息）/);
  assert.match(body, /> \[!IMPORTANT\]\n> 需要人工处理 1 项：补充复现输入/);
  assert.ok(body.includes('出现遮挡时窗口宽度是多少像素？'));
  assert.ok(body.indexOf('出现遮挡时窗口宽度是多少像素？') < body.indexOf('<details open>'), 'key question is visible without expanding');
  assert.ok(body.indexOf('请补充窗口宽度后重新检视。') < body.indexOf('<details open>'), 'next step is visible without expanding');
  assert.match(body, /<details open>\n<summary><strong>待补充（1）<\/strong><\/summary>[\s\S]*窗口宽度[\s\S]*补充复现输入[\s\S]*请补充出现遮挡时的窗口宽度/);
  assert.match(body, /<details>\n<summary><strong>已确认依据（2）<\/strong><\/summary>[\s\S]*两列内容相互挤压[\s\S]*已确认窄屏下两列内容会相互挤压/);
  assert.equal((body.match(/<details/g) || []).length, 2, 'Issue missing + confirmed use single-layer <details>');
  assert.ok(!body.includes('<summary>详情</summary>') && !body.includes('### 需要人工处理') && !body.includes('汇总见文末') && !body.includes('**交付摘要**'), body);
  assert.equal(f.state.comments.length, 1, 'still edits the same summary comment');
  const patchesBefore = patches(f.state);

  // 3. Human decision required: prominent notice/question/next step plus expandable background and options.
  const decision = await publish('rev-decision', {
    summary: '旧解析器是否保留为回退路径会影响现有调用方，需要维护者决定。',
    findings: [{ id: 'F1', format: 'discussion', body: '保留旧解析器会让测试矩阵翻倍，但移除会破坏现有调用方。', title: '旧解析器去留', requires_human_decision: true, human_action: '决定旧解析器是否保留为回退路径' }],
    conclusion: 'human_decision_required',
    recommendation: '建议保留回退路径并补充兼容性测试。',
    human_decision: { kind: 'decision', question: '旧解析器是否保留为回退路径？', context: '现有调用方仍依赖旧路径。',
      options: [{ id: 'A', title: '保留回退路径', summary: '继续导出旧解析器', pros: '兼容现有调用方', cons: '测试矩阵翻倍', recommended: true }] },
  });
  assert.equal(decision.ok, true);
  body = f.state.comments[0].body;
  assert.match(body, /\*\*自动开发状态\*\*：暂不可开发（需人工决定）/);
  assert.match(body, /> \[!IMPORTANT\]\n> 需要人工处理 1 项：决定旧解析器是否保留为回退路径/);
  assert.ok(body.includes('旧解析器是否保留为回退路径？'));
  assert.ok(body.indexOf('旧解析器是否保留为回退路径？') < body.indexOf('<details>'), 'key decision is visible without expanding');
  assert.ok(body.indexOf('建议保留回退路径并补充兼容性测试。') < body.indexOf('<details>'), 'recommended next step is visible without expanding');
  assert.match(body, /<details>\n<summary><strong>已确认依据（3）<\/strong><\/summary>[\s\S]*旧解析器去留[\s\S]*A\. 保留回退路径（推荐）/);
  assert.equal((body.match(/<details/g) || []).length, 1, 'Issue decision basis uses single-layer <details>');
  assert.ok(!body.includes('<summary>详情</summary>') && !body.includes('### 需要人工处理') && !body.includes('汇总见文末') && !body.includes('**交付摘要**'), body);
  assert.equal(f.state.comments.length, 1, 'all Issue rounds keep one summary comment');
  assert.ok(patches(f.state) > patchesBefore, 'the latest round PATCHed the same summary comment');
});

test('#1122 generic Issue task.request reconciles needs_human_label and newer development prevents stale older task from re-adding it (#1215)', async t => {
  const f = await fixture(t);
  const genericDev = async (id, createdAt) => {
    await seed(f.h.store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,created_at,updated_at) VALUES(?,'101','task.request','running','dev',?,5,?,?)`,
      id, JSON.stringify({ target: { type: 'issue', number: 5 }, executor_role: 'dev', intent: 'development' }), createdAt, createdAt,
    );
    await seed(f.h.store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', id, JSON.stringify(['pull_request']), createdAt);
    return copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', id);
  };

  // Issue starts with bot-needs-human from an earlier review; generic task.request removes it when starting
  f.state.labels = ['bot-needs-human'];
  const dev1 = await genericDev('req-dev-1', '2026-11-20T10:00:00.000Z');
  await startProgress(f.h.store, dev1, { ...f.issue, labels: [{ name: 'bot-needs-human' }] });
  await settleProgress(f.h.store, dev1.id, f.github);
  assert.deepEqual(f.state.labels, ['bot-developing']);

  // Generic development fails -> adds bot-needs-human and drops bot-developing
  await f.set(dev1.id, { status: 'failed', error_code: 'model_http_400' });
  await settleProgress(f.h.store, dev1.id, f.github);
  assert.deepEqual(f.state.labels, ['bot-needs-human']);

  // A newer generic development starts on the same Issue -> removes bot-needs-human and adds bot-developing
  const dev2 = await genericDev('req-dev-2', '2026-11-20T10:10:00.000Z');
  await startProgress(f.h.store, dev2, { ...f.issue, labels: [] }); // even if issue.labels snapshot was stale, prior progress row had needs_human_on=1
  await settleProgress(f.h.store, dev2.id, f.github);
  assert.deepEqual(f.state.labels, ['bot-developing']);

  // If the older failed development is settled again now, it MUST NOT re-add bot-needs-human or remove bot-developing
  await f.h.store.pg.sql`UPDATE issue_development_progress SET final=0,pending=1,needs_human_on=0 WHERE task_id=${dev1.id}`;
  await settleProgress(f.h.store, dev1.id, f.github);
  assert.deepEqual(f.state.labels, ['bot-developing']);

  // When the newer generic development opens a PR -> removes bot-developing, keeps bot-needs-human off, adds bot-developed
  await reportMilestone(f.h.store, dev2.id, { milestone: 'completed', delivery_status: 'complete', changes: ['Fixed.'], tests: ['npm test: 9 passed'] });
  f.setPrBody(18, 'Closes #5');
  await f.set(dev2.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 18, pr_url: 'https://github.invalid/fixture/project-101/pull/18', summary: 'Fixed.' }) });
  await settleProgress(f.h.store, dev2.id, f.github);
  assert.deepEqual(f.state.labels, ['bot-developed']);
});

test('stopped milestone renders structured candidate options with pros/cons and preserves decision text beyond the old 1500-char limit (#1306)', async t => {
  const f = await fixture(t);

  // Chinese Issue with structured options and a long human_action (>1500 chars, exceeding the previous maxText=1500 limit).
  const zhTask = await f.task();
  await startProgress(f.h.store, zhTask, { number: 5, title: '支持导出月度报表 PDF', body: '需要一个导出 PDF 按钮。' });
  const longAction = '请维护者在下方方案中拍板，并补充验收口径：' + '详细权衡说明与兼容边界核对。'.repeat(130) + 'TAIL_MARKER_ZH';
  assert.ok(longAction.length > 1800, 'fixture must exceed old 1500-char truncation cap');
  const zhRec = await reportMilestone(f.h.store, zhTask.id, {
    milestone: 'stopped',
    reason: '已核对 package.json，仓库没有 PDF 库，新增依赖未在 Issue 授权。',
    options: [
      { option: '方案 A：浏览器 window.print() 配合打印样式', recommended: true, pros: '零新依赖，改动小，可立即交付', cons: '文件名和分页依赖浏览器打印对话框' },
      { option: '方案 B：引入 pdfkit 服务端生成 PDF', recommended: false, pros: '直接下载标准 PDF 文件且排版可控', cons: '需维护者批准新增依赖并配置字体' },
    ],
    human_action: longAction,
  });
  assert.deepEqual(zhRec, { recorded: true, milestone: 'stopped' });
  await f.set(zhTask.id, { status: 'failed', error_code: 'create_pull_request_required' });
  const zhBody = renderProgress((await f.row(zhTask.id)), copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', zhTask.id));
  assert.match(zhBody, /\*\*备选方案\*\*/);
  assert.match(zhBody, /- \*\*方案 A：浏览器 window\.print\(\) 配合打印样式\*\*（推荐）：优点：零新依赖，改动小，可立即交付；缺点：文件名和分页依赖浏览器打印对话框/);
  assert.match(zhBody, /- \*\*方案 B：引入 pdfkit 服务端生成 PDF\*\*：优点：直接下载标准 PDF 文件且排版可控；缺点：需维护者批准新增依赖并配置字体/);
  assert.ok(zhBody.includes('TAIL_MARKER_ZH'), 'stopped human_action beyond 1500 chars must not be silently truncated');

  // English Issue with structured options.
  const enTask = await f.task();
  await startProgress(f.h.store, enTask, f.issue);
  const enRec = await reportMilestone(f.h.store, enTask.id, {
    milestone: 'stopped',
    reason: 'Two public-API compatibility paths exist for "=" inside values.',
    options: [
      { option: 'Option A: split on first "=" only', recommended: true, pros: 'Backward-compatible for existing configs', cons: 'Keys still cannot contain "="' },
      { option: 'Option B: support quoted escaping', recommended: false, pros: 'Handles arbitrary keys and values', cons: 'Changes parser contract for existing callers' },
    ],
    human_action: 'Pick Option A (recommended) or Option B.',
  });
  assert.deepEqual(enRec, { recorded: true, milestone: 'stopped' });
  await f.set(enTask.id, { status: 'failed', error_code: 'create_pull_request_required' });
  const enBody = renderProgress((await f.row(enTask.id)), copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', enTask.id));
  assert.match(enBody, /\*\*Candidate options\*\*/);
  assert.match(enBody, /- \*\*Option A: split on first "=" only\*\* \(Recommended\): Pros: Backward-compatible for existing configs; Cons: Keys still cannot contain "="/);
  assert.match(enBody, /- \*\*Option B: support quoted escaping\*\*: Pros: Handles arbitrary keys and values; Cons: Changes parser contract for existing callers/);

  // Single-path blocker without options omits the Candidate options section cleanly.
  const singleTask = await f.task();
  await startProgress(f.h.store, singleTask, f.issue);
  assert.deepEqual(await reportMilestone(f.h.store, singleTask.id, {
    milestone: 'stopped',
    reason: 'The GitHub App installation lacks Workflows: Read and write.',
    human_action: 'Grant Workflows: Read and write on the installation and retry.',
  }), { recorded: true, milestone: 'stopped' });
  await f.set(singleTask.id, { status: 'failed', error_code: 'create_pull_request_required' });
  const singleBody = renderProgress((await f.row(singleTask.id)), copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', singleTask.id));
  assert.doesNotMatch(singleBody, /\*\*Candidate options\*\*/);
  assert.match(singleBody, /\*\*Reason\*\*: The GitHub App installation lacks Workflows: Read and write\./);
});

test('completed task missing result.pr_url yet owning an open bot PR in bot_pull_requests never misreports no-PR or adds bot-needs-human (#1543)', async t => {
  const f = await fixture(t);
  const openTask = await f.task();
  await startProgress(f.h.store, openTask, f.issue);
  await settleProgress(f.h.store, openTask.id, f.github);
  assert.deepEqual(f.state.labels, ['bot-developing']);

  // Seed an open PR owned by this task in bot_pull_requests + bot_pr_states, while tasks.result lacks pr_url.
  await seed(f.h.store, "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',42,'9042','999','101','bot/issue-5',?,?,0)", 'a'.repeat(40), openTask.id);
  await seed(f.h.store, "INSERT INTO bot_pr_states(repository_id,number,state,draft,base_ref,base_sha,head_sha,html_url,updated_at) VALUES('101',42,'open',0,'main',?,?,?,?)", '0'.repeat(40), 'a'.repeat(40), 'https://github.invalid/fixture/project-101/pull/42', new Date().toISOString());
  await reportMilestone(f.h.store, openTask.id, { milestone: 'completed', delivery_status: 'complete', changes: ['Fixed CI.'], tests: ['npm test: 9 passed'] });
  f.setPrBody(42, 'Closes #5');
  await f.set(openTask.id, { status: 'completed', result: JSON.stringify({ delivery: 'report', summary: 'CI passed on PR #42.' }) });

  assert.equal(await settleProgress(f.h.store, openTask.id, f.github), true);
  assert.deepEqual(f.state.labels, ['bot-developed']);
  const openComment = f.state.comments.find(c => c.issue === 5).body;
  assert.match(openComment, /\*\*Status\*\*: Pull request #42 opened/);
  assert.match(openComment, /\[#42\]\(https:\/\/github\.invalid\/fixture\/project-101\/pull\/42\)/);
  assert.doesNotMatch(openComment, /Ended \(no pull request\)/);

  // If the owned PR is closed, the safety net must NOT falsely report an opened PR.
  f.state.labels = [];
  const closedTask = await f.task();
  await startProgress(f.h.store, closedTask, f.issue);
  await settleProgress(f.h.store, closedTask.id, f.github);
  await seed(f.h.store, "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',43,'9043','999','101','bot/issue-5-closed',?,?,0)", 'b'.repeat(40), closedTask.id);
  await seed(f.h.store, "INSERT INTO bot_pr_states(repository_id,number,state,draft,base_ref,base_sha,head_sha,html_url,updated_at) VALUES('101',43,'closed',0,'main',?,?,?,?)", '0'.repeat(40), 'b'.repeat(40), 'https://github.invalid/fixture/project-101/pull/43', new Date().toISOString());
  await f.set(closedTask.id, { status: 'completed', result: JSON.stringify({ delivery: 'report', summary: 'PR #43 was closed.' }) });
  assert.equal(await settleProgress(f.h.store, closedTask.id, f.github), true);
  assert.deepEqual(f.state.labels, ['bot-needs-human']);
  assert.match(f.state.comments.at(-1).body, /\*\*Status\*\*: Ended \(no pull request\)/);
});

test('one throttled progress card per task: 60s coalescing, PR handoff to the single summary anchor, frozen Issue card and whitelist (#49 S2)', async t => {
  const f = await fixture(t), store = f.h.store;
  configurePublicBoard(store, { publicOrigin: 'https://console.invalid' });
  const task = await f.task();
  await startProgress(store, task, f.issue);
  const t0 = Date.now();
  assert.equal(await settleProgress(store, task.id, f.github, { now: t0 }), true);
  const issueComment = f.state.comments[0];
  assert.equal(issueComment.issue, 5);
  assert.match(issueComment.body, /\*\*Stage\*\*: Understanding and plan/);
  assert.match(issueComment.body, /\[Open task progress\]\(https:\/\/console\.invalid\/#\/tasks\//);

  // Two plan updates inside 60s coalesce into one in-place edit scheduled at lastWrite + 60s.
  await reportMilestone(store, task.id, { milestone: 'plan', conclusion: 'First plan SECRET-PRIVATE', changes: ['src/early.js'] });
  assert.equal(await settleProgress(store, task.id, f.github, { now: t0 + 10_000 }), true);
  assert.equal(patches(f.state), 0);
  let row = await f.row(task.id);
  assert.deepEqual([row.pending, Number(row.next_at)], [1, t0 + 60_000]);
  assert.deepEqual((await dueProgress(store, t0 + 59_999)).map(item => item.task_id), []);
  assert.deepEqual((await dueProgress(store, t0 + 60_000)).map(item => item.task_id), [task.id]);
  await reportMilestone(store, task.id, { milestone: 'plan', conclusion: 'Latest plan', changes: ['src/one.js', 'src/two.js'], acceptance: ['npm test passes'] });
  assert.equal(await settleProgress(store, task.id, f.github, { now: t0 + 30_000 }), true);
  assert.equal(patches(f.state), 0);
  await reportMilestone(store, task.id, { milestone: 'completed', changes: ['Values keep every "="'], tests: ['npm test: 9 passed'] });
  await insertTaskLog(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', task.id), JSON.stringify({ type: 'command', command: 'npm test', exit_code: 0 }), '2026-12-19T06:34:00Z');
  await insertTaskLog(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', task.id), JSON.stringify({ type: 'model', content: 'PRIVATE_REASONING_AND_OUTPUT' }), '2026-12-19T06:34:01Z');
  assert.equal(await settleProgress(store, task.id, f.github, { now: t0 + 60_000 }), true);
  assert.equal(patches(f.state), 1);
  const card = f.state.comments[0].body;
  assert.match(card, /#### Analysis and plan[\s\S]*Latest plan/);
  assert.match(card, /src\/one\.js[\s\S]*src\/two\.js/);
  assert.match(card, /npm test/);
  assert.doesNotMatch(card, /First plan|src\/early\.js|PRIVATE_REASONING|SECRET-PRIVATE/);

  // Opening the PR hands off once: one live PR summary card under review_summaries, frozen Issue card linked to it.
  await f.set(task.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12', summary: 'PRIVATE_RESULT_SUMMARY', validation: { source: 'agent', command: 'npm test' }, test_command: 'npm test' }) });
  assert.equal(await settleProgress(store, task.id, f.github, { now: t0 + 70_000 }), true);
  const prComments = f.state.comments.filter(comment => comment.issue === 12);
  assert.equal(prComments.length, 1);
  const prCard = prComments[0];
  assert.match(prCard.body, /dept-bot:progress-card:/);
  assert.match(prCard.body, /Latest plan/);
  assert.match(prCard.body, /Values keep every "="/);
  assert.match(prCard.body, /npm test: 9 passed/);
  assert.match(prCard.body, /console\.invalid\/#\/tasks\//);
  assert.doesNotMatch(prCard.body, /PRIVATE_RESULT_SUMMARY|PRIVATE_REASONING/);
  const frozenBody = f.state.comments.find(comment => comment.issue === 5).body;
  assert.match(frozenBody, /This card is frozen and handed off to the \[pull request #12 progress card\]/);
  assert.ok(frozenBody.includes(`#issuecomment-${prCard.id}`));
  row = await f.row(task.id);
  assert.deepEqual([Number(row.handoff_pr), row.final], [12, 1]);
  const anchor = await store.pg.sql`SELECT comment_id FROM review_summaries WHERE repository_id='101' AND object_number=12`;
  assert.equal(String(anchor[0].comment_id), String(prCard.id));

  // Idempotent repeat: same content creates no comment and makes no request, even with a lazy client.
  const before = f.state.comments.length, requests = f.state.requests.length;
  assert.equal(await settleProgress(store, task.id, () => assert.fail('nothing to write'), { now: t0 + 130_000 }), true);
  assert.equal(f.state.comments.length, before); assert.equal(f.state.requests.length, requests);

  // A second task whose PR already has a review summary comment reuses that anchor instead of adding another PR comment.
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',12,'9012','999','101','bot/issue-5',?,?,0)`, 'a'.repeat(40), task.id);
  const cards = await readPrProgressCards(store, '101', 12);
  assert.equal(cards.length, 1);
  assert.match(cards[0], /dept-bot:progress-card:/);
  assert.match(cards[0], /Latest plan/);

  f.state.comments.push({ id: 500, issue: 18, body: 'Review summary overview.\n\n<!-- dept-bot:review:1 -->', user: { id: 999 }, html_url: 'https://github.invalid/fixture/project-101/pull/18#issuecomment-500' });
  await store.pg.sql`INSERT INTO review_summaries(repository_id,object_number,comment_id,updated_at) VALUES('101',18,'500',${new Date(t0).toISOString()})`;
  const second = await f.task();
  await startProgress(store, second, f.issue);
  assert.equal(await settleProgress(store, second.id, f.github, { now: t0 + 140_000 }), true);
  await f.set(second.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 18, pr_url: 'https://github.invalid/pull/18' }) });
  assert.equal(await settleProgress(store, second.id, f.github, { now: t0 + 150_000 }), true);
  const reused = f.state.comments.filter(comment => comment.issue === 18);
  assert.equal(reused.length, 1);
  assert.equal(reused[0].id, 500);
  assert.match(reused[0].body, /^<!-- dept-bot:progress-card:[\s\S]*Review summary overview\./);
  const secondFrozen = f.state.comments.filter(comment => comment.issue === 5).find(comment => comment.body.includes(second.id));
  assert.ok(secondFrozen.body.includes('pull/18#issuecomment-500'));

  // Repository isolation: another repository never reads this PR's card.
  assert.deepEqual(await readPrProgressCards(store, '102', 12), []);

  // Once the card has handed off, stopping the task edits only the live PR card; the frozen Issue card keeps its content.
  await reportMilestone(store, task.id, { milestone: 'stopped', reason: 'Blocked on API', human_action: 'Pick an option' });
  await f.set(task.id, { status: 'failed', error_code: 'create_pull_request_required' });
  assert.equal(await settleProgress(store, task.id, f.github, { now: t0 + 160_000 }), true);
  const stoppedPr = f.state.comments.filter(comment => comment.issue === 12);
  assert.equal(stoppedPr.length, 1);
  assert.match(stoppedPr[0].body, /\*\*Status\*\*: Stopped/);
  assert.match(stoppedPr[0].body, /Blocked on API/);
  assert.doesNotMatch(stoppedPr[0].body, /Pull request #12 opened/);
  const stoppedCards = await readPrProgressCards(store, '101', 12);
  assert.match(stoppedCards[0], /Stopped/);
  assert.doesNotMatch(stoppedCards[0], /Pull request #12 opened/);
  assert.equal(f.state.comments.find(comment => comment.issue === 5 && comment.body.includes(task.id)).body, frozenBody);

  // A summary comment written by another GitHub App (non-rate-limit 403 on PATCH) is replaced by the updated body as the
  // new single summary anchor, and review_summaries is rebound to it.
  assert.equal((await reportMilestone(store, second.id, { milestone: 'plan', conclusion: 'Updated plan after handoff', changes: ['src/later.js'] })).recorded, true);
  const oldAnchorBody = f.state.comments.find(comment => comment.id === 500).body;
  const baseRequest = f.github.request.bind(f.github);
  f.github.request = async (method, path, body, ...rest) => {
    if (method === 'PATCH') throw new TaskError('github_permission_403');
    return baseRequest(method, path, body, ...rest);
  };
  assert.equal(await settleProgress(store, second.id, f.github, { now: t0 + 400_000 }), true);
  f.github.request = baseRequest;
  const pr18 = f.state.comments.filter(comment => comment.issue === 18);
  assert.equal(pr18.length, 2);
  assert.equal(f.state.comments.find(comment => comment.id === 500).body, oldAnchorBody);
  const rebound = pr18.find(comment => comment.id !== 500);
  assert.match(rebound.body, /Updated plan after handoff/);
  assert.match(rebound.body, /Review summary overview\./);
  const reboundAnchor = await store.pg.sql`SELECT comment_id FROM review_summaries WHERE repository_id='101' AND object_number=18`;
  assert.equal(String(reboundAnchor[0].comment_id), String(rebound.id));
});

test('the development status comment appends delivery_summary and edits it only when its content changes (#49 S5)', async t => {
  const f = await fixture(t), task = await f.task();
  await seed(f.h.store, "UPDATE task_records SET contract=? WHERE task_id=?", JSON.stringify({ goal: 'Keep "=" inside values.', criteria: ['A save/load test'], constraints: ['Read-only'] }), task.id);
  await startProgress(f.h.store, task, f.issue);
  await reportMilestone(f.h.store, task.id, { milestone: 'plan', conclusion: 'parsePairs splits at every "=".', changes: ['parsePairs uses splitOnce'] });
  await insertTaskLog(f.h.store, copyGet(f.h.store, 'SELECT * FROM tasks WHERE id=?', task.id), JSON.stringify({ type: 'command', command: 'npm test', exit_code: 0 }), '2026-12-19T06:34:00Z');
  assert.equal(await settleProgress(f.h.store, task.id, f.github), true);
  const first = f.state.comments[0].body;
  assert.match(first, /#### Analysis and plan/);
  assert.match(first, /\*\*Delivery summary\*\*/);
  assert.match(first, /\*\*Change intent\*\*: Keep "=" inside values\./);
  assert.match(first, /\*\*Process milestones\*\*:/);
  assert.match(first, /\*\*Verification evidence\*\*: passed 1 /);
  const row1 = await f.row(task.id), posts1 = posts(f.state), patches1 = patches(f.state);
  // Polling with unchanged content does not edit the comment or change body_sha.
  assert.equal(await settleProgress(f.h.store, task.id, f.github), true);
  assert.equal(posts(f.state), posts1); assert.equal(patches(f.state), patches1);
  assert.equal((await f.row(task.id)).body_sha, row1.body_sha);
  // A new risk changes the summary, edits the same comment and updates body_sha without dropping existing blocks.
  await seed(f.h.store, "UPDATE tasks SET result=? WHERE id=?", JSON.stringify({ unknowns: ['Needs human confirmation'] }), task.id);
  assert.equal(await settleProgress(f.h.store, task.id, f.github, { now: Date.now() + 61_000 }), true);
  assert.equal(patches(f.state), patches1 + 1);
  const edited = f.state.comments[0].body;
  assert.match(edited, /#### Analysis and plan/);
  assert.match(edited, /\*\*Known risks and assumptions\*\*: Needs human confirmation/);
  assert.equal((await f.row(task.id)).body_sha, sha(edited));
  assert.notEqual((await f.row(task.id)).body_sha, row1.body_sha);
});

test('completed milestone delivery declaration validates status, remaining items and blocked_by and persists them', async t => {
  const f = await fixture(t), task = await f.task();
  await startProgress(f.h.store, task, f.issue);
  await settleProgress(f.h.store, task.id, f.github);
  assert.equal((await reportMilestone(f.h.store, task.id, { milestone: 'completed', delivery_status: 'done', changes: ['x'], tests: ['y'] })).error, 'milestone_invalid');
  assert.equal((await reportMilestone(f.h.store, task.id, { milestone: 'completed', delivery_status: 'partial', changes: ['x'], tests: ['y'] })).error, 'milestone_invalid');
  assert.deepEqual(await reportMilestone(f.h.store, task.id, { milestone: 'completed', delivery_status: 'partial', remaining_items: ['Wire sandbox mount'], blocked_by: ['#77'], changes: ['x'], tests: ['y'] }),
    { recorded: true, milestone: 'completed' });
  const milestones = JSON.parse((await f.row(task.id)).milestones);
  assert.deepEqual([milestones.completed.delivery_status, milestones.completed.remaining_items, milestones.completed.blocked_by], ['partial', ['Wire sandbox mount'], ['#77']]);
});

test('a complete delivery without a closing keyword holds bot-developed, cleans a misapplied label, reminds once on the PR, and settles after the keyword lands', async t => {
  const f = await fixture(t), task = await f.task();
  await startProgress(f.h.store, task, f.issue);
  await settleProgress(f.h.store, task.id, f.github);
  f.state.labels.push('bot-developed');
  await reportMilestone(f.h.store, task.id, { milestone: 'completed', delivery_status: 'complete', changes: ['Implemented fix'], tests: ['npm test: 4 passed'] });
  f.setPrBody(12, 'Refs #5');
  await f.set(task.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12', summary: 'PR opened.' }) });
  assert.equal(await settleProgress(f.h.store, task.id, f.github), true);
  let row = await f.row(task.id);
  assert.deepEqual(f.state.labels, []);
  assert.deepEqual([row.pending, row.final, row.error, row.developed_on, row.closing_keyword_ok], [1, 0, 'pr_body_missing_closing_keyword', 0, 0]);
  assert.equal(prReminders(f.state, 12), 1);
  assert.match(f.state.comments.find(c => c.issue === 12).body, /Closes #5/);
  const issueComment = f.state.comments.find(c => c.issue === 5).body;
  assert.match(issueComment, /Pull request #12 opened \(missing Closes #5\)/);
  assert.match(issueComment, /Add Closes #5 to the pull request body/);
  assert.equal(issueComment.includes('dept-bot:progress-card:'), false, 'Issue card stays unfrozen while the keyword is missing');
  const due = await dueProgress(f.h.store, Number(row.next_at));
  assert.deepEqual(due.map(item => item.task_id), [task.id]);
  const patchesAfterHold = patches(f.state);
  assert.equal(await settleProgress(f.h.store, task.id, f.github, { now: Number(row.next_at) + 1 }), true);
  assert.equal(prReminders(f.state, 12), 1, 'reminder is posted once per PR');
  assert.equal(patches(f.state), patchesAfterHold, 'unchanged hold does not keep editing the Issue comment');
  f.setPrBody(12, 'Closes #5');
  assert.equal(await settleProgress(f.h.store, task.id, f.github, { now: Number(row.next_at) + 61_000 }), true);
  row = await f.row(task.id);
  assert.deepEqual(f.state.labels, ['bot-developed']);
  assert.deepEqual([row.pending, row.final, row.error, row.developed_on, row.closing_keyword_pr, row.closing_keyword_ok], [0, 1, null, 1, 12, 1]);
  assert.equal(prReminders(f.state, 12), 1);
  assert.match(f.state.comments.find(c => c.issue === 5).body, /Closes #5/);
  assert.match(f.state.comments.find(c => c.issue === 12).body, /Closes #5/);
  assert.equal((await dueProgress(f.h.store, Number(row.next_at) + 120_000)).length, 0);
});

test('a complete delivery with a null PR body is normalized to empty and takes the fail-safe hold/reminder path', async t => {
  const f = await fixture(t), task = await f.task();
  await startProgress(f.h.store, task, f.issue);
  await settleProgress(f.h.store, task.id, f.github);
  f.state.labels.push('bot-developed');
  await reportMilestone(f.h.store, task.id, { milestone: 'completed', delivery_status: 'complete', changes: ['Implemented fix'], tests: ['npm test: 4 passed'] });
  f.setPrBody(12, null);
  await f.set(task.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12' }) });
  assert.equal(await settleProgress(f.h.store, task.id, f.github), true);
  const row = await f.row(task.id);
  assert.deepEqual(f.state.labels, []);
  assert.deepEqual([row.pending, row.final, row.error, row.developed_on, row.closing_keyword_ok], [1, 0, 'pr_body_missing_closing_keyword', 0, 0]);
  assert.equal(prReminders(f.state, 12), 1);
});

test('a partial delivery renders remaining items, blocked dependencies and next step, never labels bot-developed and removes a misapplied label', async t => {
  const f = await fixture(t), task = await f.task();
  await startProgress(f.h.store, task, f.issue);
  await settleProgress(f.h.store, task.id, f.github);
  await reportMilestone(f.h.store, task.id, {
    milestone: 'completed', delivery_status: 'partial', remaining_items: ['Mount read-only directory', 'Wire session reload'],
    blocked_by: ['#77'], changes: ['Add path input'], tests: ['npm test: 3 passed'],
  });
  f.state.labels.push('bot-developed');
  f.setPrBody(12, 'Refs #5');
  await f.set(task.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12', summary: 'Partial PR opened.' }) });
  assert.equal(await settleProgress(f.h.store, task.id, f.github), true);
  const row = await f.row(task.id);
  assert.deepEqual(f.state.labels, []);
  assert.deepEqual([row.pending, row.final, row.developed_on, row.closing_keyword_pr, row.closing_keyword_ok], [0, 1, 0, null, 0]);
  assert.equal(prReminders(f.state, 12), 0, 'partial delivery does not post a closing-keyword reminder');
  const issueComment = f.state.comments.find(c => c.issue === 5).body;
  assert.match(issueComment, /\*\*Status\*\*: Partial pull request #12 opened/);
  assert.match(issueComment, /\[#12\]\(https:\/\/github\.invalid\/pull\/12\) · Refs #5/);
  assert.match(issueComment, /\*\*Delivery\*\*: Partial delivery \(in progress\)/);
  assert.match(issueComment, /\*\*Remaining\*\*[\s\S]*- Mount read-only directory[\s\S]*- Wire session reload/);
  assert.match(issueComment, /\*\*Blocked by\*\*: #77/);
  assert.match(issueComment, /\*\*Next step\*\*: Wait for the blocking dependency to merge/);
  const prCard = f.state.comments.find(c => c.issue === 12).body;
  assert.match(prCard, /Partial delivery \(in progress\)/);
  assert.match(prCard, /#12 · Refs #5/);
  assert.match(prCard, /Mount read-only directory/);
  assert.match(prCard, /Blocked by\*\*: #77|Blocked by\*\*： #77|\*\*Blocked by\*\*: #77/);
  assert.ok(prCard.includes('dept-bot:progress-card:'));
});

test('a missing delivery declaration is treated as incomplete and never labels bot-developed', async t => {
  const f = await fixture(t), task = await f.task();
  await startProgress(f.h.store, task, f.issue);
  await settleProgress(f.h.store, task.id, f.github);
  await reportMilestone(f.h.store, task.id, { milestone: 'completed', changes: ['Changes without declaration'], tests: ['npm test: 2 passed'] });
  f.setPrBody(12, 'Closes #5');
  await f.set(task.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12' }) });
  assert.equal(await settleProgress(f.h.store, task.id, f.github), true);
  const row = await f.row(task.id);
  assert.deepEqual(f.state.labels, []);
  assert.deepEqual([row.developed_on, row.final], [0, 1]);
  const issueComment = f.state.comments.find(c => c.issue === 5).body;
  assert.match(issueComment, /Partial pull request #12 opened/);
  assert.doesNotMatch(issueComment, /Refs #5/);
  assert.match(issueComment, /Delivery declaration missing \(treated as incomplete\)/);
  assert.match(issueComment, /Confirm whether this pull request completes Issue #5/);
  assert.doesNotMatch(issueComment, /delivery_status|remaining_items/);
  const prCard = f.state.comments.find(c => c.issue === 12).body;
  assert.doesNotMatch(prCard, /Refs #5/);
  assert.match(prCard, /Delivery declaration missing \(treated as incomplete\)/);
});

test('round > 1 can correct a partial completed declaration to complete without resending changes/tests and leaves other milestones untouched', async t => {
  const f = await fixture(t), store = f.h.store, task = await f.task();
  await startProgress(store, task, f.issue);
  await settleProgress(store, task.id, f.github);
  await reportMilestone(store, task.id, { milestone: 'plan', conclusion: 'Plan stays.', changes: ['src/fix.js'] });
  await reportMilestone(store, task.id, {
    milestone: 'completed', delivery_status: 'partial', remaining_items: ['Finish part two'], blocked_by: ['#77'],
    changes: ['Part one'], tests: ['npm test: 3 passed'],
  });
  f.setPrBody(12, 'Refs #5');
  await f.set(task.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12', summary: 'Partial PR.' }) });
  assert.equal(await settleProgress(store, task.id, f.github), true);
  assert.deepEqual(f.state.labels, []);
  const before = JSON.parse((await f.row(task.id)).milestones);
  const beforeStart = JSON.stringify(before.start), beforePlan = JSON.stringify(before.plan);
  assert.deepEqual(before.completed.remaining_items, ['Finish part two']);

  await f.set(task.id, { input: JSON.stringify({ round: 2, target: { type: 'issue', number: 5 } }) });
  f.setPrBody(12, 'Closes #5');
  assert.deepEqual(await reportMilestone(store, task.id, { milestone: 'completed', delivery_status: 'complete' }), { recorded: true, milestone: 'completed' });
  let row = await f.row(task.id);
  assert.deepEqual([row.pending, row.final, row.settled_status], [1, 0, null]);
  const updated = JSON.parse(row.milestones);
  assert.deepEqual([updated.completed.delivery_status, updated.completed.changes, updated.completed.tests], ['complete', ['Part one'], ['npm test: 3 passed']]);
  assert.deepEqual([updated.completed.remaining_items, updated.completed.blocked_by], [undefined, undefined]);
  assert.equal(JSON.stringify(updated.start), beforeStart);
  assert.equal(JSON.stringify(updated.plan), beforePlan);
  assert.equal((await reportMilestone(store, task.id, { milestone: 'plan', conclusion: 'Late plan', changes: ['src/late.js'] })).error, 'milestone_unavailable');

  assert.equal(await settleProgress(store, task.id, f.github, { now: Date.now() + 61_000 }), true);
  row = await f.row(task.id);
  assert.deepEqual(f.state.labels, ['bot-developed']);
  assert.deepEqual([row.pending, row.final, row.settled_status, row.developed_on], [0, 1, 'pr_opened', 1]);
  const issueComment = f.state.comments.find(c => c.issue === 5).body;
  const prCard = f.state.comments.find(c => c.issue === 12).body;
  assert.match(issueComment, /This card is frozen and handed off/);
  assert.match(prCard, /Complete delivery \(closes the Issue on merge\)/);
  assert.match(prCard, /Closes #5/);
  assert.doesNotMatch(prCard, /Finish part two/);
});

test('an undeclared delivery never claims Refs #N, removes a legacy misapplied label, and recovers when round 2 declares complete', async t => {
  const f = await fixture(t), store = f.h.store, task = await f.task();
  await startProgress(store, task, f.issue);
  await settleProgress(store, task.id, f.github);
  await reportMilestone(store, task.id, { milestone: 'completed', changes: ['Legacy fix'], tests: ['npm test: 2 passed'] });
  f.setPrBody(12, 'Closes #5');
  await f.set(task.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12', summary: 'PR opened.' }) });
  assert.equal(await settleProgress(store, task.id, f.github), true);
  assert.deepEqual(f.state.labels, []);
  assert.equal((await f.row(task.id)).developed_on, 0);
  assert.doesNotMatch(f.state.comments.find(c => c.issue === 5).body, /Refs #5/);
  assert.doesNotMatch(f.state.comments.find(c => c.issue === 12).body, /Refs #5/);

  // Simulate a migrated in-flight row created before #288: old settlement had applied bot-developed although no
  // delivery declaration was ever recorded. Its next round fails safe (removes the label) without claiming Refs #5.
  await store.pg.sql`UPDATE issue_development_progress SET developed_on=1 WHERE task_id=${task.id}`;
  f.state.labels.push('bot-developed');
  await f.set(task.id, { input: JSON.stringify({ round: 2, target: { type: 'issue', number: 5 } }) });
  assert.equal(await settleProgress(store, task.id, f.github, { now: Date.now() + 61_000 }), true);
  let row = await f.row(task.id);
  assert.deepEqual(f.state.labels, []);
  assert.deepEqual([row.developed_on, row.final], [0, 1]);
  assert.doesNotMatch(f.state.comments.find(c => c.issue === 5).body, /Refs #5/);
  assert.doesNotMatch(f.state.comments.find(c => c.issue === 12).body, /Refs #5/);

  // Round 3 updates the completed declaration, falling back to the existing changes/tests, and restores the label.
  await f.set(task.id, { input: JSON.stringify({ round: 3, target: { type: 'issue', number: 5 } }) });
  assert.deepEqual(await reportMilestone(store, task.id, { milestone: 'completed', delivery_status: 'complete' }), { recorded: true, milestone: 'completed' });
  assert.equal(await settleProgress(store, task.id, f.github, { now: Date.now() + 122_000 }), true);
  row = await f.row(task.id);
  assert.deepEqual(f.state.labels, ['bot-developed']);
  assert.deepEqual([row.developed_on, row.final, row.pending], [1, 1, 0]);
  const issueComment = f.state.comments.find(c => c.issue === 5).body;
  const prCard = f.state.comments.find(c => c.issue === 12).body;
  assert.match(issueComment, /Closes #5/);
  assert.match(prCard, /Closes #5/);
  assert.doesNotMatch(issueComment, /Refs #5/);
  assert.doesNotMatch(prCard, /Refs #5/);
});

test('open-PR missing closing keyword rechecks back off exponentially, cap at one hour, respect dueProgress and reset after settlement', async t => {
  const f = await fixture(t), store = f.h.store, task = await f.task();
  await startProgress(store, task, f.issue);
  await settleProgress(store, task.id, f.github);
  await reportMilestone(store, task.id, { milestone: 'completed', delivery_status: 'complete', changes: ['Implemented fix'], tests: ['npm test: 4 passed'] });
  f.setPrBody(12, 'Refs #5');
  await f.set(task.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12' }) });
  let now = 1_800_000_000_000;
  assert.equal(await settleProgress(store, task.id, f.github, { now }), true);
  let row = await f.row(task.id);
  assert.deepEqual([row.closing_keyword_polls, Number(row.next_at) - now], [1, 60_000]);
  const waits = [];
  for (let polls = 2; polls <= 8; polls++) {
    now = Number(row.next_at) + 1;
    assert.equal(await settleProgress(store, task.id, f.github, { now }), true);
    row = await f.row(task.id);
    assert.equal(row.closing_keyword_polls, polls);
    waits.push(Number(row.next_at) - now);
  }
  assert.deepEqual(waits, [120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000]);
  assert.equal(prReminders(f.state, 12), 1);
  assert.deepEqual((await dueProgress(store, Number(row.next_at) - 1)).map(item => item.task_id), []);
  assert.deepEqual((await dueProgress(store, Number(row.next_at))).map(item => item.task_id), [task.id]);
  f.setPrBody(12, 'Closes #5');
  assert.equal(await settleProgress(store, task.id, f.github, { now: Number(row.next_at) }), true);
  row = await f.row(task.id);
  assert.deepEqual([row.closing_keyword_polls, row.pending, row.final, row.error, row.developed_on], [0, 0, 1, null, 1]);
  assert.deepEqual(f.state.labels, ['bot-developed']);
});

test('a missing closing keyword finalizes when the PR is closed or merged instead of polling forever', async t => {
  for (const [label, prState] of [['closed', { state: 'closed', merged: false }], ['merged', { state: 'open', merged: true }]]) {
    await t.test(label, async t2 => {
      const f = await fixture(t2), store = f.h.store, task = await f.task();
      await startProgress(store, task, f.issue);
      await settleProgress(store, task.id, f.github);
      await reportMilestone(store, task.id, { milestone: 'completed', delivery_status: 'complete', changes: ['Implemented fix'], tests: ['npm test: 4 passed'] });
      f.setPrBody(12, 'Refs #5');
      await f.set(task.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12' }) });
      const t0 = 1_800_000_000_000;
      assert.equal(await settleProgress(store, task.id, f.github, { now: t0 }), true);
      let row = await f.row(task.id);
      assert.deepEqual([row.pending, row.final, row.error, row.closing_keyword_polls], [1, 0, 'pr_body_missing_closing_keyword', 1]);
      f.setPrState(12, prState);
      const at = Number(row.next_at) + 1;
      assert.equal(await settleProgress(store, task.id, f.github, { now: at }), true);
      row = await f.row(task.id);
      assert.deepEqual([row.pending, row.final, row.error, row.developed_on, row.closing_keyword_pr, row.closing_keyword_ok, row.closing_keyword_polls],
        [0, 1, null, 0, 12, 0, 0]);
      assert.deepEqual(f.state.labels, []);
      assert.equal(prReminders(f.state, 12), 1);
      assert.equal((await dueProgress(store, at + 7 * 24 * 3600_000)).length, 0);
      assert.match(f.state.comments.find(c => c.issue === 5).body, /missing Closes #5/);
    });
  }
});

test('an older PR-producing row superseded by a newer complete development does not remove or re-add the newer bot-developed label', async t => {
  const f = await fixture(t);
  const older = await f.task();
  await startProgress(f.h.store, older, f.issue);
  await settleProgress(f.h.store, older.id, f.github);
  const newer = await f.task();
  await startProgress(f.h.store, newer, f.issue);
  await settleProgress(f.h.store, newer.id, f.github);
  await reportMilestone(f.h.store, newer.id, { milestone: 'completed', delivery_status: 'complete', changes: ['Newer fix'], tests: ['npm test'] });
  f.setPrBody(18, 'Closes #5');
  await f.set(newer.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 18, pr_url: 'https://github.invalid/fixture/project-101/pull/18' }) });
  assert.equal(await settleProgress(f.h.store, newer.id, f.github), true);
  assert.deepEqual(f.state.labels, ['bot-developed']);
  // The older row settles later as a partial PR; without the superseded guard it would DELETE the newer task's label.
  await reportMilestone(f.h.store, older.id, { milestone: 'completed', delivery_status: 'partial', remaining_items: ['Old leftover'], changes: ['Older fix'], tests: ['npm test'] });
  f.setPrBody(12, 'Refs #5');
  await f.set(older.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/fixture/project-101/pull/12' }) });
  const labelRequestsBefore = f.state.requests.filter(r => r.includes('/labels')).length;
  assert.equal(await settleProgress(f.h.store, older.id, f.github), true);
  assert.deepEqual(f.state.labels, ['bot-developed']);
  const labelRequestsAfter = f.state.requests.filter(r => r.includes('/labels')).length;
  assert.equal(labelRequestsAfter, labelRequestsBefore, 'superseded older row must not mutate bot-developed');
  assert.equal((await f.row(older.id)).developed_on, 0);
});

test('round > 1 settlement re-checks the PR closing keyword and reconciles bot-developed when it is removed and restored', async t => {
  const f = await fixture(t), task = await f.task();
  await startProgress(f.h.store, task, f.issue);
  await settleProgress(f.h.store, task.id, f.github);
  await reportMilestone(f.h.store, task.id, { milestone: 'completed', delivery_status: 'complete', changes: ['Implemented fix'], tests: ['npm test: 4 passed'] });
  f.setPrBody(12, 'Closes #5');
  await f.set(task.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12' }) });
  assert.equal(await settleProgress(f.h.store, task.id, f.github), true);
  assert.deepEqual(f.state.labels, ['bot-developed']);
  assert.equal((await f.row(task.id)).final, 1);
  // Round 2 edits the PR body and drops the closing keyword.
  await f.set(task.id, { input: JSON.stringify({ round: 2, target: { type: 'issue', number: 5 } }) });
  f.setPrBody(12, 'Refs #5');
  assert.equal(await settleProgress(f.h.store, task.id, f.github, { now: Date.now() + 61_000 }), true);
  let row = await f.row(task.id);
  assert.deepEqual(f.state.labels, []);
  assert.deepEqual([row.pending, row.final, row.error, row.developed_on, row.closing_keyword_ok], [1, 0, 'pr_body_missing_closing_keyword', 0, 0]);
  assert.equal(prReminders(f.state, 12), 1);
  // Round 2 restores the closing keyword: the row settles and the label returns without another reminder.
  f.setPrBody(12, 'Closes #5');
  assert.equal(await settleProgress(f.h.store, task.id, f.github, { now: Number(row.next_at) + 61_000 }), true);
  row = await f.row(task.id);
  assert.deepEqual(f.state.labels, ['bot-developed']);
  assert.deepEqual([row.pending, row.final, row.error, row.developed_on, row.closing_keyword_ok], [0, 1, null, 1, 1]);
  assert.equal(prReminders(f.state, 12), 1);
});

test('round > 1 settle short-circuits before task_logs/task_history scans, clears pending/final without mutating settled_status, and avoids tight loops', async t => {
  const f = await fixture(t), store = f.h.store;
  const scannedTables = [];
  const origPool = store.pg.pool;
  const wrappedPool = new Proxy(origPool, {
    apply(fn, thisArg, args) {
      const first = args[0];
      if (Array.isArray(first) && 'raw' in first) {
        const sqlText = first.join('?');
        if (/\btask_logs\b|\btask_history\b/.test(sqlText)) scannedTables.push(sqlText);
      }
      return Reflect.apply(fn, thisArg, args);
    },
  });
  Object.defineProperty(store.pg, 'pool', { value: wrappedPool, configurable: true, writable: true });
  t.after(() => { Object.defineProperty(store.pg, 'pool', { value: origPool, configurable: true, writable: true }); });

  // Case A: round > 1 with settled_status = 'pr_opened' and pending = 1, final = 0 -> finalizes without scanning logs/history or calling GitHub.
  const tOpened = await f.task('queued', {
    kind: 'task.request',
    input: JSON.stringify({ round: 2, target: { type: 'issue', number: 5 } }),
  });
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,settled_status,pending,final,failures,next_at,error,created_at,updated_at)
    VALUES(${tOpened.id},'101',5,'en','{}','pr_opened',1,0,3,0,'progress_write_failed','2026-12-20T00:00:00Z','2026-12-20T00:00:00Z')`;
  assert.deepEqual((await dueProgress(store)).map(r => r.task_id), [tOpened.id]);

  scannedTables.length = 0;
  assert.equal(await settleProgress(store, tOpened.id, () => assert.fail('must not connect GitHub for settled round>1')), true);
  assert.deepEqual(scannedTables, [], 'round>1 early return must not scan task_logs or task_history');

  let rowA = await f.row(tOpened.id);
  assert.equal(rowA.settled_status, 'pr_opened', 'must preserve settled_status = pr_opened');
  assert.deepEqual([rowA.pending, rowA.final, rowA.failures, Number(rowA.next_at), rowA.error], [0, 1, 0, 0, null]);
  assert.equal((await dueProgress(store)).length, 0, 'finalized round>1 row must not re-enter dueProgress');

  // Subsequent round>1 milestone or startProgress calls must never flip final=1 back to pending=1.
  const msRes = await reportMilestone(store, tOpened.id, { milestone: 'plan', conclusion: 'Round 2 note', changes: ['src/x.ts'] });
  assert.equal(msRes.error, 'milestone_unavailable');
  await startProgress(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', tOpened.id), f.issue);
  rowA = await f.row(tOpened.id);
  assert.deepEqual([rowA.settled_status, rowA.pending, rowA.final], ['pr_opened', 0, 1]);

  // Case B: round > 1 with settled_status !== 'pr_opened' and !now.pr -> clears pending=0, keeps settled_status & final=0, and does not loop.
  const tNoPr = await f.task('queued', {
    kind: 'task.request',
    input: JSON.stringify({ round: 2, target: { type: 'issue', number: 5 } }),
  });
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,label,milestones,settled_status,pending,final,failures,next_at,error,created_at,updated_at)
    VALUES(${tNoPr.id},'101',5,'en','bot-developing','{}','running',1,0,2,0,'github_http_500','2026-12-20T00:01:00Z','2026-12-20T00:01:00Z')`;
  assert.deepEqual((await dueProgress(store)).map(r => r.task_id), [tNoPr.id]);

  scannedTables.length = 0;
  assert.equal(await settleProgress(store, tNoPr.id, () => assert.fail('must not connect GitHub while !now.pr in round>1')), true);
  assert.deepEqual(scannedTables, [], 'round>1 !now.pr early return must not scan task_logs or task_history');

  const rowB = await f.row(tNoPr.id);
  assert.equal(rowB.settled_status, 'running', 'must preserve prior settled_status when !now.pr');
  assert.deepEqual([rowB.pending, rowB.final, rowB.failures, Number(rowB.next_at), rowB.error], [0, 0, 0, 0, null]);
  assert.equal((await dueProgress(store)).length, 0, 'cleared round>1 !now.pr row must not tight-loop in dueProgress');

  // Even if the round>1 task ends without a PR (no_changes), it stays out of dueProgress.
  await f.set(tNoPr.id, { status: 'completed', result: JSON.stringify({ status: 'no_changes', summary: 'No edits needed.' }) });
  assert.equal((await dueProgress(store)).length, 0);

  // Once the round>1 task actually opens a PR, it re-enters dueProgress and settles normally.
  await f.h.store.pg.sql`UPDATE issue_development_progress SET milestones=${JSON.stringify({ completed: { changes: ['Done.'], tests: ['npm test'], delivery_status: 'complete' } })} WHERE task_id=${tNoPr.id}`;
  f.setPrBody(77, 'Closes #5');
  await f.set(tNoPr.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 77, pr_url: 'https://github.invalid/fixture/project-101/pull/77', summary: 'Opened PR.' }) });
  assert.deepEqual((await dueProgress(store)).map(r => r.task_id), [tNoPr.id]);
  assert.equal(await settleProgress(store, tNoPr.id, f.github), true);
  const settledB = await f.row(tNoPr.id);
  assert.deepEqual([settledB.settled_status, settledB.pending, settledB.final], ['pr_opened', 0, 1]);
  assert.ok(f.state.labels.includes('bot-developed'));
  assert.equal((await dueProgress(store)).length, 0);
});

test('round > 1 settlement preserves PR progress card stage, verification counts, commands and changed files while updating delivery', async t => {
  const f = await fixture(t), store = f.h.store, task = await f.task();
  await startProgress(store, task, f.issue);
  await settleProgress(store, task.id, f.github);
  await insertTaskLog(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', task.id), JSON.stringify({ type: 'tool', name: 'write_file', arguments: { path: 'src/fix.js' }, result: {} }), '2026-12-19T06:33:00Z');
  await insertTaskLog(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', task.id), JSON.stringify({ type: 'command', command: 'npm test', exit_code: 0 }), '2026-12-19T06:34:00Z');
  await reportMilestone(store, task.id, { milestone: 'plan', conclusion: 'Keep "=" intact.', changes: ['src/fix.js'] });
  await reportMilestone(store, task.id, {
    milestone: 'completed', delivery_status: 'partial', remaining_items: ['Finish docs'], changes: ['Fix parser'], tests: ['npm test: 9 passed'],
  });
  f.setPrBody(12, 'Refs #5');
  await f.set(task.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12', summary: 'Partial PR.' }) });
  assert.equal(await settleProgress(store, task.id, f.github, { now: Date.now() }), true);
  const before = f.state.comments.find(c => c.issue === 12).body;
  for (const pattern of [/\*\*Stage\*\*: Publish/, /passed 1 \/ failed 0 \/ running 0/, /`npm test`/, /`src\/fix\.js`/, /Partial delivery \(in progress\)/]) assert.match(before, pattern);

  await f.set(task.id, { input: JSON.stringify({ round: 2, target: { type: 'issue', number: 5 } }) });
  f.setPrBody(12, 'Closes #5');
  assert.deepEqual(await reportMilestone(store, task.id, { milestone: 'completed', delivery_status: 'complete' }), { recorded: true, milestone: 'completed' });
  assert.equal(await settleProgress(store, task.id, f.github, { now: Date.now() + 61_000 }), true);
  const after = f.state.comments.find(c => c.issue === 12).body;
  for (const pattern of [/\*\*Stage\*\*: Publish/, /passed 1 \/ failed 0 \/ running 0/, /`npm test`/, /`src\/fix\.js`/, /Complete delivery \(closes the Issue on merge\)/, /Closes #5/]) assert.match(after, pattern);
  assert.doesNotMatch(after, /Finish docs/);
  assert.deepEqual(f.state.labels, ['bot-developed']);
});

test('settleStuckMultiRoundProgress and TaskEngine startup idempotently settle pre-existing stuck round > 1 rows', async t => {
  const f = await fixture(t), store = f.h.store;
  const tStuckOpened = await f.task('completed', {
    kind: 'task.request',
    input: JSON.stringify({ round: 2, target: { type: 'issue', number: 5 } }),
  });
  const tStuckNoPr = await f.task('queued', {
    kind: 'task.request',
    input: JSON.stringify({ round: 3, target: { type: 'issue', number: 5 } }),
  });
  const tRound1Active = await f.task('running', {
    kind: 'task.request',
    input: JSON.stringify({ round: 1, target: { type: 'issue', number: 5 } }),
  });
  const tRound2WithPr = await f.task('pr_opened', {
    kind: 'task.request',
    input: JSON.stringify({ round: 2, target: { type: 'issue', number: 5 } }),
    result: JSON.stringify({ pr_number: 88, pr_url: 'https://github.invalid/fixture/project-101/pull/88' }),
  });
  const ts = '2026-12-20T00:00:00Z';
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,settled_status,pending,final,failures,next_at,error,created_at,updated_at) VALUES
    (${tStuckOpened.id},'101',5,'en','{}','pr_opened',1,0,4,10,'err',${ts},${ts}),
    (${tStuckNoPr.id},'101',5,'en','{}','running',1,0,2,10,'err',${ts},${ts}),
    (${tRound1Active.id},'101',5,'en','{}',NULL,1,0,0,0,NULL,${ts},${ts}),
    (${tRound2WithPr.id},'101',5,'en','{}','running',1,0,0,0,NULL,${ts},${ts})`;

  assert.equal(await settleStuckMultiRoundProgress(store), 2);
  assert.equal(await settleStuckMultiRoundProgress(store), 0, 'startup cleanup must be idempotent');

  const r1 = await f.row(tStuckOpened.id);
  assert.deepEqual([r1.settled_status, r1.pending, r1.final, r1.failures, Number(r1.next_at), r1.error], ['pr_opened', 0, 1, 0, 0, null]);
  const r2 = await f.row(tStuckNoPr.id);
  assert.deepEqual([r2.settled_status, r2.pending, r2.final, r2.failures, Number(r2.next_at), r2.error], ['running', 0, 0, 0, 0, null]);
  const r3 = await f.row(tRound1Active.id);
  assert.deepEqual([r3.pending, r3.final], [1, 0]);
  const r4 = await f.row(tRound2WithPr.id);
  assert.deepEqual([r4.pending, r4.final], [1, 0]);
  assert.deepEqual((await dueProgress(store)).map(r => r.task_id).sort(), [tRound1Active.id, tRound2WithPr.id].sort());

  // Also verify TaskEngine.start() runs the startup cleanup before its first tick sweeps progress.
  await f.set(tStuckNoPr.id, { status: 'cancelled' });
  await f.set(tRound1Active.id, { status: 'cancelled' });
  const tEngineStuck = await f.task('completed', {
    kind: 'task.request',
    input: JSON.stringify({ round: 4, target: { type: 'issue', number: 5 } }),
  });
  await store.pg.sql`DELETE FROM issue_development_progress WHERE task_id IN (${tRound1Active.id}, ${tRound2WithPr.id})`;
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,settled_status,pending,final,failures,next_at,error,created_at,updated_at)
    VALUES(${tEngineStuck.id},'101',5,'en','{}','pr_opened',1,0,5,0,'stale',${ts},${ts})`;
  const engine = new TaskEngine(store, { call: async () => ({ state: 'ready', generation: 1 }) }, f.url);
  t.after(() => engine.close());
  engine.start();
  await engine.tick();
  await engine.close();
  const rEngine = await f.row(tEngineStuck.id);
  assert.deepEqual([rEngine.settled_status, rEngine.pending, rEngine.final, rEngine.failures, Number(rEngine.next_at), rEngine.error], ['pr_opened', 0, 1, 0, 0, null]);
  assert.equal((await dueProgress(store)).length, 0);
});

test('progressGithubPermissions grants pull_requests:write so PR card handoff and closing-keyword reminders succeed under fine-grained GitHub App enforcement', async t => {
  assert.deepEqual(progressGithubPermissions, { issues: 'write', pull_requests: 'write', metadata: 'read' });

  const minted = [];
  const tokenPerms = new Map();
  const comments = [];
  const labels = [];
  const pullBodies = { 12: 'Closes #5', 13: 'Refs #5' };
  let nextCommentId = 500;
  const repoPath = '/repos/fixture/project-101';
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const path = decodeURIComponent(new URL(req.url, 'http://fixture').pathname);
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const authToken = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const perms = tokenPerms.get(authToken) ?? null;

    if (path === '/app') return send({ id: 123, slug: 'fixture-app' });
    if (path === repoPath + '/installation') {
      return send({ id: 55, account: { id: 10 }, permissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' } });
    }
    if (path === '/app/installations/55/access_tokens' && req.method === 'POST') {
      minted.push(body.permissions);
      const token = `ghs_progress_perm_token_${minted.length}_12345678901234567890`;
      tokenPerms.set(token, { ...body.permissions });
      return send({ token, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: body.permissions }, 201);
    }
    if (path === '/users/fixture-app[bot]') return send({ id: 999, login: 'fixture-app[bot]' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });

    const pullMatch = /^\/repos\/fixture\/project-101\/pulls\/(\d+)$/.exec(path);
    if (pullMatch && req.method === 'GET') {
      if (!perms || !['read', 'write'].includes(perms.pull_requests)) return send({ message: 'Resource not accessible by integration' }, 403);
      return send({ number: Number(pullMatch[1]), body: pullBodies[pullMatch[1]] ?? '', state: 'open', merged: false });
    }
    const namedLabel = /^\/repos\/fixture\/project-101\/labels\/(.+)$/.exec(path);
    if (namedLabel && req.method === 'GET') return send({ name: namedLabel[1] });
    if (path === repoPath + '/issues/5/labels' && req.method === 'POST') {
      if (perms?.issues !== 'write') return send({ message: 'Resource not accessible by integration' }, 403);
      for (const name of body.labels) if (!labels.includes(name)) labels.push(name);
      return send(labels.map(name => ({ name })));
    }
    const delLabel = /^\/repos\/fixture\/project-101\/issues\/5\/labels\/(.+)$/.exec(path);
    if (delLabel && req.method === 'DELETE') {
      if (perms?.issues !== 'write') return send({ message: 'Resource not accessible by integration' }, 403);
      const idx = labels.indexOf(delLabel[1]);
      if (idx >= 0) labels.splice(idx, 1);
      return send(labels.map(name => ({ name })));
    }
    const commentsMatch = /^\/repos\/fixture\/project-101\/issues\/(\d+)\/comments$/.exec(path);
    if (commentsMatch) {
      const targetNum = Number(commentsMatch[1]);
      const isPr = targetNum === 12 || targetNum === 13;
      if (req.method === 'GET') {
        const readable = isPr ? ['read', 'write'].includes(perms?.pull_requests) : ['read', 'write'].includes(perms?.issues);
        if (!readable) return send({ message: 'Resource not accessible by integration' }, 403);
        return send(comments.filter(c => c.issue === targetNum));
      }
      if (req.method === 'POST') {
        // Mirror GitHub fine-grained App enforcement: PR conversation comments require pull_requests:write.
        const writable = isPr ? perms?.pull_requests === 'write' : perms?.issues === 'write';
        if (!writable) return send({ message: 'Resource not accessible by integration' }, 403);
        const id = nextCommentId++;
        const created = { id, issue: targetNum, body: body.body, user: { id: 999 }, html_url: `https://github.invalid/fixture/project-101/pull/${targetNum}#issuecomment-${id}` };
        comments.push(created);
        return send(created, 201);
      }
    }
    const commentById = /^\/repos\/fixture\/project-101\/issues\/comments\/(\d+)$/.exec(path);
    if (commentById) {
      const found = comments.find(c => String(c.id) === commentById[1]);
      if (!found) return send({ message: 'Not Found' }, 404);
      const isPr = found.issue === 12 || found.issue === 13;
      if (req.method === 'GET') return send(found);
      if (req.method === 'PATCH') {
        const writable = isPr ? perms?.pull_requests === 'write' : perms?.issues === 'write';
        if (!writable) return send({ message: 'Resource not accessible by integration' }, 403);
        found.body = body.body;
        return send(found);
      }
    }
    send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const h = await harness(t), { admin } = await setup(h);
  const appAcc = await account(admin, { name: 'Progress App', type: 'github_app', app_id: '123', private_key: pem, token: undefined });
  await repository(admin, appAcc.id, '101');
  const store = h.store, now = new Date().toISOString();

  // 1) TaskEngine sweep mints progressGithubPermissions and hands off PR #12 progress card without 403.
  const taskHandoffId = 'a'.repeat(48);
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,'101','task.request','pr_opened','handoff',?,?,5,?,?)",
    taskHandoffId,
    JSON.stringify({ round: 1, target: { type: 'issue', number: 5 } }),
    JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/fixture/project-101/pull/12', summary: 'Implemented fix.' }),
    now, now);
  await startProgress(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', taskHandoffId), { number: 5, title: 'Fix bug', body: 'details' });
  await reportMilestone(store, taskHandoffId, { milestone: 'completed', delivery_status: 'complete', changes: ['Fix parser'], tests: ['npm test'] });

  const engine = new TaskEngine(store, { call: async () => ({ state: 'ready', generation: 1 }) }, apiUrl);
  t.after(() => engine.close());
  await engine.tick();
  const deadline = Date.now() + 5000;
  let handoffRow;
  while (Date.now() < deadline) {
    [handoffRow] = await store.pg.sql`SELECT * FROM issue_development_progress WHERE task_id=${taskHandoffId}`;
    if (Number(handoffRow?.final) === 1) break;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  await engine.close();

  assert.ok(minted.length >= 1);
  assert.deepEqual(minted[0], { issues: 'write', pull_requests: 'write', metadata: 'read' });
  assert.deepEqual([Number(handoffRow.final), Number(handoffRow.handoff_pr), Number(handoffRow.developed_on), handoffRow.error], [1, 12, 1, null]);
  assert.ok(comments.some(c => c.issue === 12 && c.body.includes(`dept-bot:progress-card:${taskHandoffId}`)), 'PR #12 progress card must be posted');
  assert.ok(comments.some(c => c.issue === 5 && c.body.includes('This card is frozen and handed off')), 'Issue #5 card must be frozen after handoff');
  assert.deepEqual(labels, ['bot-developed']);

  // 2) Missing closing keyword reminder comment on PR #13 also succeeds with pull_requests:write.
  const taskReminderId = 'b'.repeat(48);
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at) VALUES(?,'101','task.request','pr_opened','reminder',?,?,5,?,?)",
    taskReminderId,
    JSON.stringify({ round: 1, target: { type: 'issue', number: 5 } }),
    JSON.stringify({ pr_number: 13, pr_url: 'https://github.invalid/fixture/project-101/pull/13', summary: 'Missing keyword.' }),
    now, now);
  await startProgress(store, copyGet(store, 'SELECT * FROM tasks WHERE id=?', taskReminderId), { number: 5, title: 'Fix bug', body: 'details' });
  await reportMilestone(store, taskReminderId, { milestone: 'completed', delivery_status: 'complete', changes: ['Fix parser'], tests: ['npm test'] });

  const repoRow = copyGet(store, "SELECT * FROM repositories WHERE id='101'");
  const connected = await settleProgress(store, taskReminderId, async () => {
    const gh = new GitHub(store, repoRow, new Redactor(), async () => {}, apiUrl);
    gh.purpose = 'task';
    await gh.connect(false, undefined, progressGithubPermissions);
    return gh;
  });
  assert.equal(connected, true);
  const [reminderRow] = await store.pg.sql`SELECT * FROM issue_development_progress WHERE task_id=${taskReminderId}`;
  assert.deepEqual([reminderRow.error, Number(reminderRow.closing_keyword_reminder_pr), Number(reminderRow.final)], ['pr_body_missing_closing_keyword', 13, 0]);
  assert.ok(comments.some(c => c.issue === 13 && c.body.includes(`dept-bot:closing-keyword:${taskReminderId}:13`)), 'PR #13 closing-keyword reminder must be posted');
});

test('deferProgress logs a concise sanitized diagnostic warning without exposing secrets or raw tokens', async t => {
  const f = await fixture(t), store = f.h.store, task = await f.task();
  await startProgress(store, task, f.issue);

  const mintedToken = 'ghs_MintedSecretToken123456789012345678901234';
  const customSecret = 'opaque-runtime-secret-value-987654';
  f.github.token = mintedToken;
  f.github.redactor.add(customSecret);
  f.github.request = async () => {
    throw new TaskError(
      'github_permission_403',
      'waiting_permission',
      `GitHub 请求 POST /repos/fixture/project-101/issues/12/comments 返回 HTTP 403：Authorization: Bearer ghs_InlineHeaderToken987654321098765432109876 ${mintedToken} ${customSecret}\nResource not accessible by integration`,
    );
  };

  const logs = [];
  assert.equal(await settleProgress(store, task.id, f.github, { log: line => logs.push(line) }), false);
  const row = await f.row(task.id);
  assert.equal(logs.length, 1);
  const line = logs[0];
  assert.match(line, /^\[issue-progress\] deferred /);
  assert.ok(line.includes(`task_id=${task.id}`));
  assert.ok(line.includes('repository_id=101'));
  assert.ok(line.includes('error=github_permission_403'));
  assert.ok(line.includes('failures=1'));
  assert.ok(line.includes(`next_at=${row.next_at}`));
  assert.ok(line.includes('detail='));
  assert.ok(!line.includes('\n'), 'diagnostic log must stay single-line');
  assert.ok(!line.includes(mintedToken), 'must never expose minted GitHub token');
  assert.ok(!line.includes('ghs_InlineHeaderToken987654321098765432109876'), 'must never expose inline Bearer token');
  assert.ok(!line.includes(customSecret), 'must never expose registered redactor secrets');
  assert.ok(line.includes('[REDACTED]'));
});

test('round > 1 with final=0, settled_status=pr_opened, developed_on=1 and complete delivery never spins in non-PR states and settles once PR reopens', async t => {
  const f = await fixture(t), store = f.h.store;
  t.after(() => clearProgressSettleMetricsForTest(store));
  clearProgressSettleMetricsForTest(store);

  const task = await f.task('waiting_event', {
    kind: 'task.request',
    input: JSON.stringify({ round: 2, target: { type: 'issue', number: 5 } }),
  });
  const ts = '2026-12-29T00:00:00Z';
  const completeMilestones = JSON.stringify({
    start: { goal: 'Fix issue #5' },
    completed: { delivery_status: 'complete', changes: ['Applied fix'], tests: ['npm test: pass'] },
  });
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,settled_status,developed_on,pending,final,failures,next_at,error,created_at,updated_at)
    VALUES(${task.id},'101',5,'en',${completeMilestones},'pr_opened',1,1,0,3,0,'github_permission_403',${ts},${ts})`;

  // 1) Startup cleanup clears dirty pending/error fields WITHOUT prematurely finalizing final=1,
  // and also clears stuck round>1 non-PR rows whose settled_status is NULL (guarding against SQL NULL three-valued logic).
  const nullSettledTask = await f.task('queued', {
    kind: 'task.request',
    input: JSON.stringify({ round: 2, target: { type: 'issue', number: 5 } }),
  });
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,settled_status,developed_on,pending,final,failures,next_at,error,created_at,updated_at)
    VALUES(${nullSettledTask.id},'101',5,'en','{}',NULL,0,1,0,1,0,'err',${ts},${ts})`;
  assert.equal(await settleStuckMultiRoundProgress(store), 2);
  assert.equal(await settleStuckMultiRoundProgress(store), 0, 'startup cleanup must remain idempotent');
  const nullRow = await f.row(nullSettledTask.id);
  assert.deepEqual([nullRow.settled_status, Number(nullRow.pending), Number(nullRow.final), Number(nullRow.failures), nullRow.error], [null, 0, 0, 0, null]);
  await store.pg.sql`DELETE FROM issue_development_progress WHERE task_id=${nullSettledTask.id}`;
  let row = await f.row(task.id);
  assert.deepEqual([row.settled_status, Number(row.developed_on), Number(row.pending), Number(row.final), Number(row.failures), Number(row.next_at), row.error],
    ['pr_opened', 1, 0, 0, 0, 0, null]);
  assert.equal((await dueProgress(store)).length, 0, 'cleared round>1 row with !now.pr must not re-enter dueProgress');

  // 2) Even if pending=1 is set while round>1 is in non-PR states, one settle clears pending=0 and subsequent ticks never spin.
  await store.pg.sql`UPDATE issue_development_progress SET pending=1,failures=1,error='github_permission_403',next_at=0 WHERE task_id=${task.id}`;
  assert.deepEqual((await dueProgress(store)).map(r => r.task_id), [task.id]);
  const t0 = Date.now();
  assert.equal(await settleProgress(store, task.id, () => assert.fail('must not connect GitHub while !now.pr'), { now: t0 }), true);
  row = await f.row(task.id);
  assert.deepEqual([row.settled_status, Number(row.developed_on), Number(row.pending), Number(row.final), row.error], ['pr_opened', 1, 0, 0, null]);
  assert.deepEqual(progressSettleMetrics(store, t0 + 1000), { attempts: 1, no_progress_attempts: 0, progressed: 1 });

  for (const nonPrStatus of ['waiting_event', 'running', 'paused', 'failed', 'cancelled']) {
    await f.set(task.id, { status: nonPrStatus, result: null });
    assert.equal((await dueProgress(store)).length, 0, `round>1 non-PR status ${nonPrStatus} must stay out of dueProgress`);
  }

  // Verify TaskEngine.tick() (which reuses dueProgressWhereSql) performs zero settle attempts when row is idle
  // (keep an active future event_subscription so waiting_event stays parked, and also verify paused).
  await f.set(task.id, { status: 'waiting_event', result: null });
  await store.pg.sql`INSERT INTO event_subscriptions(id,task_id,repository_id,events,hints,state,timeout_at,created_at,updated_at)
    VALUES('sub-issue-555',${task.id},'101','["check_suite"]','{}','active',${Date.now() + 3600_000},${ts},${ts})`;
  const engine = new TaskEngine(store, { call: async () => ({ state: 'ready', generation: 1 }) }, f.url);
  t.after(() => engine.close());
  for (let i = 0; i < 3; i++) await engine.tick();
  await f.set(task.id, { status: 'paused', result: null });
  for (let i = 0; i < 2; i++) await engine.tick();
  await engine.close();
  assert.deepEqual(progressSettleMetrics(store, t0 + 2000), { attempts: 1, no_progress_attempts: 0, progressed: 1 }, 'TaskEngine ticks must not spin on idle round>1 row');

  // 3) Once round 2 reaches pr_opened (even with settled_status already 'pr_opened' and pending=0), dueProgress picks it up and settles PR card handoff + label + final=1.
  f.state.labels.push('bot-developed');
  f.setPrBody(12, 'Closes #5');
  await f.set(task.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/fixture/project-101/pull/12', summary: 'Round 2 PR ready.' }) });
  assert.deepEqual((await dueProgress(store)).map(r => r.task_id), [task.id]);
  assert.equal(await settleProgress(store, task.id, f.github, { now: t0 + 3000 }), true);
  row = await f.row(task.id);
  assert.deepEqual([row.settled_status, Number(row.final), Number(row.pending), Number(row.developed_on), Number(row.handoff_pr), row.error],
    ['pr_opened', 1, 0, 1, 12, null]);
  assert.ok(f.state.comments.some(c => c.issue === 12 && c.body.includes(`dept-bot:progress-card:${task.id}`)));
  assert.equal((await dueProgress(store)).length, 0);

  // 4) Round 1 settledNoop invariant: status change with identical rendered body advances settled_status without calling GitHub or spinning.
  const r1Task = await f.task('queued');
  await startProgress(store, r1Task, f.issue);
  assert.equal(await settleProgress(store, r1Task.id, f.github, { now: t0 + 4000 }), true);
  assert.equal((await f.row(r1Task.id)).settled_status, 'queued');
  await f.set(r1Task.id, { status: 'retry_wait' });
  assert.deepEqual((await dueProgress(store)).map(r => r.task_id), [r1Task.id]);
  assert.equal(await settleProgress(store, r1Task.id, () => assert.fail('unchanged body must not connect GitHub'), { now: t0 + 5000 }), true);
  assert.equal((await f.row(r1Task.id)).settled_status, 'retry_wait');
  assert.equal((await dueProgress(store)).length, 0, 'round 1 noop transition must advance settled_status and exit dueProgress');
});

test('multi-PR partial deliveries show the PR chain, and reaching max_partial_prs escalates to bot-needs-human with chain/remaining summary', async t => {
  const f = await fixture(t), store = f.h.store;
  assert.equal((await f.admin('/api/repositories/101/policy', 'PATCH', { max_partial_prs: 2 })).status, 200);
  const stage = async (prNumber, remaining) => {
    const task = await f.task('pr_opened', { result: JSON.stringify({ pr_number: prNumber, pr_url: `https://github.invalid/pull/${prNumber}`, summary: `Stage ${prNumber}` }) });
    await startProgress(store, task, f.issue);
    const completed = await reportMilestone(store, task.id, {
      milestone: 'completed', delivery_status: 'partial', remaining_items: remaining,
      changes: [`Stage ${prNumber}`], tests: ['npm test: 5 passed'],
    });
    assert.equal(completed.recorded, true);
    assert.equal(await settleProgress(store, task.id, f.github), true);
    return task;
  };
  const t1 = await stage(10, ['Finish stage 3']);
  assert.equal(Number((await f.row(t1.id)).budget_escalated), 0);
  const t2 = await stage(11, ['Finish stage 3']);
  // The second partial reaches max_partial_prs=2: settlement of the PR triggers escalation instead of continuation.
  let row = await f.row(t2.id);
  assert.deepEqual([Number(row.budget_escalated), Number(row.pending), Number(row.final)], [1, 1, 0]);
  // Next settlement applies bot-needs-human and updates the PR progress card with the full chain and budget summary.
  assert.equal(await settleProgress(store, t2.id, f.github, { now: Date.now() + 61_000 }), true);
  row = await f.row(t2.id);
  assert.deepEqual([Number(row.budget_escalated), Number(row.pending), Number(row.final), Number(row.needs_human_on)], [1, 0, 1, 1]);
  assert.ok(f.state.labels.includes('bot-needs-human'));
  assert.ok(!f.state.labels.includes('bot-developed'), 'partial deliveries must never receive bot-developed');
  const issueComment = f.state.comments.find(c => c.issue === 5 && String(c.body).includes(`dept-bot:development-status:${t2.id}`) && !String(c.body).includes('dept-bot:closing-keyword'));
  assert.ok(issueComment, 'latest stage Issue status comment exists');
  assert.match(issueComment.body, /#### Opened \/ merged pull requests/);
  assert.match(issueComment.body, /\[#10\].*partial · open · Refs #5/);
  assert.match(issueComment.body, /\[#11\].*partial · open · Refs #5/);
  assert.match(issueComment.body, /- Stage 11\n/);
  assert.match(issueComment.body, /- npm test: 5 passed/);
  assert.match(issueComment.body, /- Finish stage 3/);
  assert.match(issueComment.body, /#### Needs a person to continue/);
  assert.match(issueComment.body, /2 consecutive partial delivery pull requests reached the limit of 2/);
  assert.match(issueComment.body, /\*\*Next step\*\*: Consecutive partial delivery limit reached \(2\/2\)/);
  assert.equal(f.state.comments.filter(c => c.issue === 5 && String(c.body).includes(`dept-bot:development-status:${t2.id}`)).length, 1, 'frozen Issue card is edited in place, not duplicated');
  const prCard = f.state.comments.find(c => c.issue === 11 && String(c.body).includes(`dept-bot:progress-card:${t2.id}:start`));
  assert.ok(prCard, 'latest stage PR progress card exists');
  assert.match(prCard.body, /#### Opened \/ merged pull requests/);
  assert.match(prCard.body, /\[#10\].*partial · open · Refs #5/);
  assert.match(prCard.body, /\[#11\].*partial · open · Refs #5/);
  assert.match(prCard.body, /#### Needs a person to continue/);
  assert.match(prCard.body, /2 consecutive partial delivery pull requests reached the limit of 2/);
  assert.match(prCard.body, /- Finish stage 3/);
  assert.match(prCard.body, /\*\*Next step\*\*: Consecutive partial delivery limit reached \(2\/2\)/);
  // Re-settling the escalated task is idempotent: same single Issue card and PR card, no duplicate comment.
  const issueBodyAfterEscalation = issueComment.body, prCardBodyAfterEscalation = prCard.body;
  assert.equal(await settleProgress(store, t2.id, f.github, { now: Date.now() + 122_000 }), true);
  assert.equal(f.state.comments.filter(c => c.issue === 5 && String(c.body).includes(`dept-bot:development-status:${t2.id}`)).length, 1);
  assert.equal(f.state.comments.find(c => c.issue === 5 && String(c.body).includes(`dept-bot:development-status:${t2.id}`)).body, issueBodyAfterEscalation);
  assert.equal(f.state.comments.find(c => c.issue === 11 && String(c.body).includes(`dept-bot:progress-card:${t2.id}:start`)).body, prCardBodyAfterEscalation);
  // A human-started development clears the needs-human label and starts a fresh streak.
  const human = await f.task();
  await seed(store, 'UPDATE task_development_basis SET kind=?,detail=? WHERE task_id=?', 'label', JSON.stringify({ kind: 'label', label: 'bot-develop', labeled_by: 'alice' }), human.id);
  await startProgress(store, human, { ...f.issue, labels: f.state.labels.map(name => ({ name })) });
  await settleProgress(store, human.id, f.github);
  assert.ok(!f.state.labels.includes('bot-needs-human'), 'a fresh human-started development removes bot-needs-human');
  assert.deepEqual(await reportMilestone(store, human.id, { milestone: 'completed', delivery_status: 'partial', remaining_items: ['Final item'], changes: ['Human stage'], tests: ['npm test'] }), { recorded: true, milestone: 'completed' });
  await f.set(human.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12' }) });
  assert.equal(await settleProgress(store, human.id, f.github, { now: Date.now() + 122_000 }), true);
  assert.equal(Number((await f.row(human.id)).budget_escalated), 0, 'human label basis resets the consecutive partial streak');
});

test('handed-off PR progress card updates live across review publish -> check failure (throttled) -> PR merge (immediate) with zero CJK on en cards (#608)', async t => {
  const f = await fixture(t), store = f.h.store;
  const headSha = 'a'.repeat(40);
  const t0 = Date.now();

  // Seed Issue #5 + PR #12 in board_objects, pr_lifecycle_metrics, and bot_pull_requests
  await seed(store,
    `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen) VALUES
      ('101','issue',5,'parsePairs','open',0,'2026-12-10T08:00:00Z','2026-12-10T08:00:00Z','2026-12-10T08:00:00Z','2026-12-10T08:00:00Z'),
      ('101','pr',12,'fix: parsePairs','open',0,'2026-12-10T08:10:00Z','2026-12-10T08:10:00Z','2026-12-10T08:10:00Z','2026-12-10T08:10:00Z')`);
  await store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,head_sha,mergeable_state,created_at,updated_at)
    VALUES('101',12,'fix: parsePairs','open',0,1,'fixture-bot','main','bot/issue-5',${headSha},'clean','2026-12-10T08:10:00Z','2026-12-10T08:10:00Z')`;

  const devTask = await f.task();
  await startProgress(store, devTask, f.issue);
  await settleProgress(store, devTask.id, f.github, { now: t0 });
  await reportMilestone(store, devTask.id, { milestone: 'completed', delivery_status: 'complete', changes: ['Fixed parsePairs'], tests: ['npm test: passed'] });
  f.setPrBody(12, 'Closes #5');
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',12,'pr-12','999','101','bot/issue-5',?,?,0)`, headSha, devTask.id);
  await f.set(devTask.id, { status: 'pr_opened', result: JSON.stringify({ pr_number: 12, pr_url: 'https://github.invalid/pull/12', summary: 'Fixed parsePairs.' }) });
  assert.equal(await settleProgress(store, devTask.id, f.github, { now: t0 + 1000 }), true);

  let row = await f.row(devTask.id);
  assert.deepEqual([Number(row.handoff_pr), Number(row.pending), Number(row.final)], [12, 0, 1]);
  // Frozen Issue comment must NOT freeze a stale live Delivery Mainline block while keeping handoff link intact
  const frozenIssueComment = f.state.comments.find(c => c.issue === 5);
  assert.ok(frozenIssueComment, 'frozen Issue #5 comment exists');
  assert.match(frozenIssueComment.body, /This card is frozen and handed off/);
  assert.doesNotMatch(frozenIssueComment.body, /\*\*Delivery mainline\*\*|\*\*Mainline status\*\*|\*\*交付主线\*\*|\*\*主线状态\*\*/, 'frozen Issue card must omit stale live mainline state');
  const prComment = () => f.state.comments.find(c => c.issue === 12);
  assert.ok(prComment(), 'PR #12 summary comment exists');
  assert.doesNotMatch(prComment().body, /[\u4e00-\u9fff]/, 'initial en PR card must contain no CJK');
  assert.match(prComment().body, /PR #12 opened/);
  assert.match(prComment().body, /Merge \(pending merge\)/);

  // 1) Review publishes while review task is still `running`: embedded card MUST reflect completed review (NEVER "AI reviewing" / "Bot reviewing")!
  const revTask = await f.task('running', {
    kind: 'review.pr',
    object_number: 12,
    head_sha: headSha,
    input: JSON.stringify({ target: { type: 'pr', number: 12 }, language: 'en' }),
  });
  const pub = new Publisher(store, f.github, { ...revTask, repository_id: '101', object_number: 12, kind: 'review.pr' }, async () => {});
  await pub.review({
    summary: 'Looks clean after checking edge cases.',
    findings: [],
    coverage: ['src/pairs.ts'],
    reviewed_sha: headSha,
  }, [], { language: 'en', target: { type: 'pr', number: 12 } });
  assert.doesNotMatch(prComment().body, /[\u4e00-\u9fff]/, 'published review PR card must contain no CJK');
  assert.doesNotMatch(prComment().body, /AI reviewing|Bot reviewing/, 'completing review comment must not claim this review is still running');
  assert.match(prComment().body, /Review \(awaiting human review\)/);
  // Mark review task finished; pr_card_sha was already synced by Publisher, so settling with unchanged state is a 0-HTTP noop!
  await f.set(revTask.id, { status: 'succeeded', result: JSON.stringify({ conclusion: 'approve', findings: [] }) });

  // 2) Live check failure within 60 s throttle: re-armed by webhook, throttled inside 60 s, then updated once throttle passes!
  //    AND while that check-failure PATCH is in flight, a PR merge webhook arrives concurrently -> MUST NOT be lost!
  await seed(store, `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at) VALUES('101',?,'check:unit','unit','completed','failure','https://ci.invalid/unit','2026-12-10T08:15:00Z')`, headSha);
  const armed = await schedulePrProgressCardRefreshForWebhook(store, '101', 'check_run', { check_run: { head_sha: headSha, pull_requests: [{ number: 12 }] } }, { now: t0 + 10_000 });
  assert.equal(armed, 1);
  row = await f.row(devTask.id);
  assert.deepEqual([Number(row.pending), Number(row.final)], [1, 0]);
  // Still inside 60 s throttle window -> settleProgress defers without patching GitHub
  const reqsBeforeThrottle = f.state.requests.length;
  assert.equal(await settleProgress(store, devTask.id, f.github, { now: t0 + 15_000 }), true);
  assert.equal(f.state.requests.length, reqsBeforeThrottle, 'non-terminal refresh within 60 s must not patch GitHub');
  assert.equal((await f.row(devTask.id)).pending, 1);
  // Past 60 s throttle window -> dueProgress picks it up; inject concurrent PR merge MID-PATCH!
  const afterThrottle = Number((await f.row(devTask.id)).next_at) + 1;
  const mergeNow = afterThrottle + 500;
  let injectedMerge = false;
  f.state.onPatch = async () => {
    if (injectedMerge) return;
    injectedMerge = true;
    await store.pg.sql`UPDATE pr_lifecycle_metrics SET state='merged', merged_at='2026-12-10T08:20:00Z', closed_at='2026-12-10T08:20:00Z', updated_at='2026-12-10T08:20:00Z' WHERE repository_id='101' AND pr_number=12`;
    await store.pg.sql`UPDATE board_objects SET github_state='closed' WHERE repository_id='101' AND object_type='pr' AND object_number=12`;
    await store.pg.sql`UPDATE bot_pr_states SET state='closed', merged=1 WHERE repository_id='101' AND number=12`;
    const mergedArmed = await schedulePrProgressCardRefreshForWebhook(store, '101', 'pull_request', { action: 'closed', pull_request: { number: 12, merged: true, head: { sha: headSha } } }, { now: mergeNow });
    assert.equal(mergedArmed, 1);
  };
  assert.deepEqual((await dueProgress(store, afterThrottle)).map(r => r.task_id), [devTask.id]);
  assert.equal(await settleProgress(store, devTask.id, f.github, { now: afterThrottle }), true);
  f.state.onPatch = null;
  assert.equal(injectedMerge, true, 'concurrent merge was delivered during in-flight PATCH');
  assert.doesNotMatch(prComment().body, /[\u4e00-\u9fff]/);
  assert.match(prComment().body, /Gate \(1 check failed\)/);

  // 3) Because refresh_seq advanced during the PATCH, settledFromRow MUST NOT clear pending/final; the follow-up merge refresh stays immediately due!
  const midRow = await f.row(devTask.id);
  assert.deepEqual([Number(midRow.pending), Number(midRow.final), Number(midRow.next_at)], [1, 0, 0], 'concurrent merge refresh arriving during PATCH must not be cleared');
  assert.deepEqual((await dueProgress(store, mergeNow)).map(r => r.task_id), [devTask.id], 'merged PR refresh must remain immediately due after concurrent PATCH');
  assert.equal(await settleProgress(store, devTask.id, f.github, { now: mergeNow }), true);
  assert.doesNotMatch(prComment().body, /[\u4e00-\u9fff]/, 'merged en PR card must contain no CJK');
  assert.match(prComment().body, /✓ Merge \(merged\)/);
  assert.match(prComment().body, /\*\*Mainline status\*\*: PR #12 merged/);
  assert.deepEqual([Number((await f.row(devTask.id)).pending), Number((await f.row(devTask.id)).final)], [0, 1]);
  assert.equal((await dueProgress(store, mergeNow + 1000)).length, 0);

  // 4) Backoff preservation & max-failure exhaustion guard (F10):
  //    a) A backing-off row (failures > 0, future next_at) must keep its exponential backoff when webhooks arrive.
  const futureBackoff = mergeNow + 600_000;
  await store.pg.sql`UPDATE issue_development_progress SET failures=3, pending=1, final=0, next_at=${futureBackoff} WHERE task_id=${devTask.id}`;
  assert.equal(await schedulePrProgressCardRefreshForWebhook(store, '101', 'check_run', { check_run: { head_sha: headSha, pull_requests: [{ number: 12 }] } }, { now: mergeNow + 2000 }), 1);
  assert.equal(Number((await f.row(devTask.id)).next_at), futureBackoff, 'non-immediate refresh must preserve existing exponential backoff');
  //    b) An exhausted row (failures >= 12, final=1) must NEVER be resurrected by refresh scheduling!
  await store.pg.sql`UPDATE issue_development_progress SET failures=12, pending=0, final=1, next_at=${futureBackoff} WHERE task_id=${devTask.id}`;
  assert.equal(await schedulePrProgressCardRefreshForWebhook(store, '101', 'pull_request', { action: 'closed', pull_request: { number: 12, merged: true, head: { sha: headSha } } }, { now: mergeNow + 3000 }), 0);
  const exhausted = await f.row(devTask.id);
  assert.deepEqual([Number(exhausted.pending), Number(exhausted.final), Number(exhausted.failures)], [0, 1, 12]);
});
