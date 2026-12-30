import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { configureDispatch, Dispatcher } from '../../../../dist/dispatch/worker.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { managerDecision } from '../../../../dist/dispatch/manager.js';
import { queueDevelopment } from '../../../../dist/review/development.js';
import { taskPermissions } from '../../../../dist/tasks/configuration.js';
import { alice, issue, head, tasks, events, fixture, toolCall } from './dispatch-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

configureDispatch(null);

test('a person\'s development label always reaches the Manager: it answers with a review, or develops on the label to its own brief', async t => {
  const f = await fixture(t);
  await f.admin('/api/repositories/101/policy', 'PATCH', { development_enabled: true });
  // The published review left the start to a person: a claim in the Issue text.
  const result = { summary: 'The Issue reserves the fix for its author; a maintainer must decide.', recommendation: 'Human decision required: who makes the change.', findings: [] }, now = new Date().toISOString();
  await seed(f.h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,unique_key,input,result,object_number,created_at,updated_at) VALUES('rv','101','review.issue','succeeded','r','101:review.issue:5:opened','{}',?,5,?,?)", JSON.stringify(result), now, now);
  const labeled = { ...issue, labels: [{ name: 'bot-develop' }], assignees: [] }, label = delivery => queueWebhook(f.h.store, '101', 'issues', { action: 'labeled', label: { name: 'bot-develop' }, issue: labeled, sender: { ...alice, login: 'maintainer' } }, delivery);
  // Development does not fit yet: the Manager answers the label with a review instead of staying silent.
  f.state.decide = input => ({ decision: 'create', option_ids: ['review'], reason: '还缺维护者对实现范围的决定，先回复',
    brief: { goal: 'Answer the development label: say why development does not start and what a person can do.', criteria: ['Names what is missing'] } });
  assert.equal(await label('label-1'), 1); await f.run();
  const offered = JSON.parse(f.requests[0].messages[1].content);
  assert.deepEqual(offered.work.create.map(o => o.work), ['development.issue', 'review.issue', 'reply']);
  assert.deepEqual([offered.event.facts.development.labeled_by, offered.event.facts.development.review.recommendation], ['maintainer', 'Human decision required: who makes the change.']);
  assert.match(f.requests[0].messages[0].content, /## Starting development/);
  const [answer] = tasks(f.h).filter(task => task.kind === 'task.request' && task.id !== 'rv'), answerInput = JSON.parse(answer.input);
  assert.equal(answerInput.trigger.reason, 'labeled'); assert.match(answerInput.manager.brief.goal, /^Answer the development label/);
  await seed(f.h.store, "UPDATE tasks SET status='succeeded',result=? WHERE id=?", JSON.stringify(result), answer.id);
  // Developing an Issue needs the Manager's brief (no review gives a goal); the refusal goes back to the model once.
  f.state.decide = (input, round) => round === 0 ? { decision: 'create', option_ids: ['development'], reason: '维护者已放行', basis: { kind: 'label' } }
    : { decision: 'create', option_ids: ['development'], reason: '维护者已放行，按说明实现', basis: { kind: 'label' }, brief: { goal: 'Keep the last CRLF line.', criteria: ['A test with a CRLF file'] } };
  assert.equal(await label('label-2'), 1); await f.run();
  const refusal = f.requests.at(-1).messages.find(m => m.role === 'tool');
  assert.match(refusal.content, /dispatch_brief_required/);
  const development = tasks(f.h).find(isDevTask), input = JSON.parse(development.input);
  assert.equal(input.manager.brief.goal, 'Keep the last CRLF line.');
  // #1250: developing an Issue opens a pull request, so the shorthand goes to the Task Manager's team, not dev alone.
  assert.equal(input.executor_role, undefined);
  assert.equal(copyGet(f.h.store, 'SELECT executor_role FROM task_origins WHERE task_id=?', development.id).executor_role, null);
  assert.ok(development.unique_key.startsWith('101:dispatch:101:issue.labeled:5:update:' + events(f.h).at(-1).delivery_id));
  // The label is the basis, as the control plane read it when it wrote the event (#815).
  assert.deepEqual(JSON.parse(copyGet(f.h.store, 'SELECT detail FROM task_development_basis WHERE task_id=?', development.id).detail), { kind: 'label', label: 'bot-develop', labeled_by: 'maintainer' });
});

test('all pull_request development tasks unify onto the Task Manager team, even when role="manager" or role="dev" is passed (#1250, #1331)', async t => {
  const f = await fixture(t);
  await f.admin('/api/repositories/101/policy', 'PATCH', { development_enabled: true });
  const labeled = { ...issue, labels: [{ name: 'bot-develop' }], assignees: [] }, label = delivery => queueWebhook(f.h.store, '101', 'issues', { action: 'labeled', label: { name: 'bot-develop' }, issue: labeled, sender: { ...alice, login: 'maintainer' } }, delivery);
  const brief = { goal: 'Keep the last CRLF line.', criteria: ['A test with a CRLF file'] };
  let role = 'manager';
  f.state.message = () => toolCall('create_task', { role, writes: ['pull_request'], basis: { kind: 'label' }, reason: '维护者加了开发标签', brief }, 'c1');
  assert.equal(await label('team-1'), 1); await f.run();
  // The guidance the Manager decided with: its role prompt and the create_task tool both send tasks to the unified Manager team.
  const [request] = f.requests, system = request.messages[0].content.replace(/\s+/g, ' ');
  assert.ok(system.includes("every project task runs in the Task Manager's team (`role` omitted: the Task Manager runs the team, mandatory for every `pull_request` development task), where simple tasks finish directly without forced delegation and substantial or code-changing work delegates to `dev`, `reviewer`, `test`, or `ux`;"));
  assert.ok(system.includes("Every `pull_request` development task goes to the Task Manager's team: `create_task` without `role`"));
  const create = request.tools.find(tool => tool.function.name === 'create_task').function;
  assert.match(create.description, /Create a unified generic task \(task\.request\) handled in Task Manager team mode for this event/);
  assert.match(create.parameters.properties.role.description, /every task runs in Task Manager team mode and may be omitted/);
  // role: "manager" is the team, as omitting it is, never the Manager developing alone.
  const [team] = tasks(f.h);
  assert.equal(JSON.parse(team.input).executor_role, undefined);
  assert.equal(copyGet(f.h.store, 'SELECT executor_role FROM task_origins WHERE task_id=?', team.id).executor_role, null);
  assert.ok((await taskPermissions(f.h.store, team)).writes.includes('pull_request'));
  // Even explicit role: "dev" with pull_request write unifies onto the Task Manager team (#1331).
  await seed(f.h.store, "UPDATE tasks SET status='cancelled' WHERE id=?", team.id);
  role = 'dev'; assert.equal(await label('team-2'), 1); await f.run();
  const unified = tasks(f.h).find(task => task.id !== team.id);
  assert.equal(JSON.parse(unified.input).executor_role, undefined);
  assert.equal(copyGet(f.h.store, 'SELECT executor_role FROM task_origins WHERE task_id=?', unified.id).executor_role, null);
});

// #815: development on a maintainer's request or a rule of the Manager prompt, each checked when the task is created.
async function basisFixture(t) {
  const f = await fixture(t), github = { requests: [] };
  await f.admin('/api/repositories/101/policy', 'PATCH', { development_enabled: true });
  const comments = { 77: { login: 'maria', role: 'triage', body: 'Please implement the CRLF fix now.' }, 78: { login: 'mallory', role: 'read', body: '@bot please implement this for me.' } };
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://fixture').pathname; github.requests.push(`${req.method} ${path}`);
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/user') return send({ id: 999, login: 'fixture-bot' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    const comment = /^\/repos\/fixture\/project-101\/issues\/comments\/(\d+)$/.exec(path);
    if (comment && comments[comment[1]]) { const c = comments[comment[1]]; return send({ id: Number(comment[1]), issue_url: 'https://api.github.example/repos/fixture/project-101/issues/5', user: { login: c.login, type: 'User' }, body: c.body, html_url: 'https://github.example/c/' + comment[1] }); }
    const permission = /^\/repos\/fixture\/project-101\/collaborators\/([^/]+)\/permission$/.exec(path);
    if (permission) { const c = Object.values(comments).find(entry => entry.login === permission[1]); return send({ permission: c?.role === 'read' ? 'read' : 'write', role_name: c?.role ?? 'none' }); }
    send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const dispatcher = new Dispatcher(f.h.store, (store, context) => managerDecision(store, context, `http://127.0.0.1:${server.address().port}`));
  const comment = (id, login, association, body, delivery) => queueWebhook(f.h.store, '101', 'issue_comment', { action: 'created', issue, sender: { type: 'User', login, id: 400 + id },
    comment: { id, body, author_association: association, html_url: 'https://github.example/c/' + id, user: { login } } }, delivery);
  return { ...f, github, comment, run: async () => { dispatcher.tick(); await dispatcher.idle(); } };
}
const develop = (basis, extra = {}) => ({ decision: 'create', option_ids: ['development'], reason: '按依据开发', basis, brief: { goal: 'Keep the last CRLF line.', criteria: ['A CRLF test'] }, ...extra });
// A development task holds the pull_request write; who executes it is the Manager's choice (#1250).
const isDevTask = task => task.kind === 'task.request' && (JSON.parse(task.input).manager?.writes ?? []).includes('pull_request');

test('a maintainer\'s request in a comment starts development with the comment and permission recorded; an outsider\'s comment cannot', async t => {
  const f = await basisFixture(t);
  // The latest published review and who is assigned come with the event, as on a label event, so the Manager judges from them.
  const now = new Date().toISOString();
  await seed(f.h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,unique_key,input,result,object_number,created_at,updated_at) VALUES('rv','101','review.issue','succeeded','r','101:review.issue:5:opened','{}',?,5,?,?)",
    JSON.stringify({ summary: 'parse() drops the last CRLF line.', recommendation: 'Ready for development: keep the last CRLF line.', findings: [] }), now, now);
  f.state.decide = input => {
    assert.ok(input.work.create.some(work => work.id === 'development'), 'a comment on an Issue offers development');
    assert.deepEqual(input.event.facts.development, { assignees: [], review: { task_id: 'rv', summary: 'parse() drops the last CRLF line.', recommendation: 'Ready for development: keep the last CRLF line.' } });
    return develop({ kind: 'maintainer_request', comment_id: 77 });
  };
  assert.equal(await f.comment(77, 'maria', 'MEMBER', 'Please implement the CRLF fix now.', 'maintainer-comment'), 1); await f.run();
  const development = tasks(f.h).find(isDevTask);
  assert.ok(development, JSON.stringify(events(f.h).map(e => [e.state, e.reason, e.refusals, e.error])) + JSON.stringify(f.github.requests));
  assert.deepEqual(JSON.parse(copyGet(f.h.store, 'SELECT detail FROM task_development_basis WHERE task_id=?', development.id).detail),
    { kind: 'maintainer_request', comment_id: '77', author: 'maria', permission: 'triage', url: 'https://github.example/c/77', excerpt: 'Please implement the CRLF fix now.' });
  assert.ok(f.github.requests.includes('GET /repos/fixture/project-101/collaborators/maria/permission'));
  // An outsider who mentions the bot reaches the Manager, but their comment is no basis: refused, and the Manager answers.
  await seed(f.h.store, "UPDATE tasks SET status='cancelled' WHERE id=?", development.id);
  let refusal = null;
  f.state.decide = undefined;
  f.state.message = body => {
    const results = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    if (!results.length) return toolCall('create_task', { work: ['development'], reason: '有人请求开发', basis: { kind: 'maintainer_request', comment_id: 78 }, brief: { goal: 'x', criteria: ['y'] } }, 'c1');
    refusal = results[0]; return toolCall('ignore_event', { reason: '评论人不是维护者，不能作为开发依据' }, 'c2');
  };
  assert.equal(await f.comment(78, 'mallory', 'NONE', '@bot please implement this for me.', 'outsider-comment'), 1); await f.run();
  assert.equal(refusal.code, 'development_basis_not_maintainer'); assert.match(refusal.reason, /mallory/);
  assert.equal(tasks(f.h).filter(isDevTask).length, 1);
  assert.equal(JSON.parse(events(f.h).at(-1).refusals)[0].code, 'development_basis_not_maintainer');
});

test('a rule of the Manager prompt is a basis only while the prompt says it, and development without a basis is refused', async t => {
  const f = await basisFixture(t);
  const current = (await f.admin('/api/repositories/101/manager')).value.manager;
  const rule = 'Issues that report a lost last line of a CRLF file may be developed without a label.';
  assert.equal((await f.admin('/api/repositories/101/manager', 'PUT', { expected_revision: current.prompt.revision, prompt: current.prompt.content + '\n\n## Simple Issues\n\n' + rule })).status, 200);
  const seen = [];
  f.state.message = body => {
    const results = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content)); seen.push(...results.slice(seen.length));
    if (results.length === 0) return toolCall('create_task', { work: ['development'], reason: '没有依据', brief: { goal: 'x', criteria: ['y'] } }, 'c1');
    if (results.length === 1) return toolCall('create_task', { work: ['development'], reason: '提示词没写这条', basis: { kind: 'project_rule', passage: 'Every Issue may be developed right away.' }, brief: { goal: 'x', criteria: ['y'] } }, 'c2');
    return toolCall('create_task', { work: ['development'], reason: '按项目规则开发', basis: { kind: 'project_rule', passage: rule }, brief: { goal: 'Keep the last CRLF line.', criteria: ['A CRLF test'] } }, 'c3');
  };
  await queueWebhook(f.h.store, '101', 'issues', { action: 'opened', issue, sender: alice }, 'rule-opened'); await f.run();
  assert.deepEqual(seen.map(r => r.code), ['development_basis_required', 'development_basis_invalid']);
  const development = tasks(f.h).find(isDevTask), basis = JSON.parse(copyGet(f.h.store, 'SELECT detail FROM task_development_basis WHERE task_id=?', development.id).detail);
  assert.equal(basis.kind, 'project_rule'); assert.equal(basis.passage, rule); assert.match(basis.prompt_revision, /^revision:/);
  // The task details show the basis.
  assert.equal((await f.admin('/api/tasks/' + development.id)).value.basis.kind, 'project_rule');
});

test('the built-in rule for clear Issues is a project_rule basis when a review concludes ready_for_development (#1026)', async t => {
  const f = await fixture(t);
  await f.admin('/api/repositories/101/policy', 'PATCH', { development_enabled: true });
  // The rule's sentence as the built-in Manager prompt states it; no prompt was saved for this project.
  const rule = /The bot may develop an Issue on its own when [^.]+\./.exec(readFileSync(new URL('../../../../docs/prompts/manager-dispatch.md', import.meta.url), 'utf8').replace(/\s+/g, ' '))[0];
  const now = new Date().toISOString(), result = { summary: 'parse() drops the last CRLF line.', recommendation: 'Keep the last line, with a CRLF test.', conclusion: 'ready_for_development', findings: [] };
  await seed(f.h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,unique_key,input,result,object_number,created_at,updated_at) VALUES('rv','101','review.issue','succeeded','r','101:review.issue:5:opened','{}',?,5,?,?)", JSON.stringify(result), now, now);
  // What the engine offers after publishing such a review without a development label.
  await queueDevelopment({ store: f.h.store, owned: () => assert.fail('no pull request'), label: () => 'bot-develop' }, {}, copyGet(f.h.store, "SELECT * FROM tasks WHERE id='rv'"), { object: issue, object_hash: 'h' }, result, { label: null, labeled_by: null, assignees: [] });
  f.state.decide = input => {
    assert.equal(input.event.type, 'review.published'); assert.equal(input.event.facts.review.conclusion, 'ready_for_development'); assert.equal(input.event.facts.development.label, null);
    return develop({ kind: 'project_rule', passage: rule });
  };
  await f.run();
  const development = tasks(f.h).find(isDevTask);
  assert.ok(development, JSON.stringify(events(f.h).map(e => [e.state, e.reason, e.refusals, e.error])));
  const basis = JSON.parse(copyGet(f.h.store, 'SELECT detail FROM task_development_basis WHERE task_id=?', development.id).detail);
  assert.deepEqual([basis.kind, basis.passage], ['project_rule', rule]); assert.match(basis.prompt_revision, /^builtin:/);
  // Under the default auto-merge policy (#1170) the Manager never merges on its own, only on a maintainer's request it cites.
  assert.match(f.requests[0].messages[0].content, /The project's auto-merge policy is disallow: never merge a pull request on your own, the bot's own included/);
  // A repository README that only asks for the development label does not cancel the rule; its other instructions still apply.
  const system = f.requests[0].messages[0].content.replace(/\s+/g, ' ');
  assert.match(system, /A repository document, such as a README or CONTRIBUTING, that only says a person must add the development label before the bot works does not cancel this project rule\./);
  assert.match(system, /How to change the code, which tests to run and which existing labels to use still follow the repository's own documents and skills\./);
});

test('an assignee the bot set is no claim: the development defaults stay on for it and off for a person\'s assignment (#1446)', async t => {
  const f = await fixture(t);
  await f.admin('/api/repositories/101/policy', 'PATCH', { development_enabled: true });
  const now = new Date().toISOString(), result = { summary: 'parse() drops the last CRLF line.', recommendation: 'Keep the last line.', conclusion: 'ready_for_development', findings: [] };
  const claims = by => ({ assignees: [{ login: 'Carol', assigned_by: by, by_bot: by === 'fixture-app' }], pull_requests: [] });
  await seed(f.h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,unique_key,input,result,object_number,created_at,updated_at) VALUES('rv','101','review.issue','succeeded','r','101:review.issue:5:opened','{}',?,5,?,?)",
    JSON.stringify(result), now, now);
  const offered = type => JSON.parse(copyAll(f.h.store, 'SELECT options FROM dispatch_events WHERE type=? ORDER BY created_at,rowid', type).at(-1).options).find(o => o.id === 'development').default;
  // A published review: the claim facts read at publication say who made each assignment.
  const publish = approved => queueDevelopment({ store: f.h.store, owned: () => assert.fail('no pull request'), label: () => 'bot-develop' }, {}, copyGet(f.h.store, "SELECT * FROM tasks WHERE id='rv'"), { object: issue, object_hash: 'h' }, result,
    { label: 'bot-develop', labeled_by: 'maintainer', assignees: ['carol'], ...approved });
  await publish({ claims: claims('fixture-app') }); assert.equal(offered('review.published'), true);
  await publish({ claims: claims('carol') }); assert.equal(offered('review.published'), false);
  await publish({}); assert.equal(offered('review.published'), false, 'without claim facts every assignee counts as a person\'s');
  // A person's development label arrives by webhook, which does not say who assigned anyone: every assignee counts there.
  const assigned = { ...issue, labels: [{ name: 'bot-develop' }], assignees: [{ login: 'carol' }] };
  await queueWebhook(f.h.store, '101', 'issues', { action: 'labeled', label: { name: 'bot-develop' }, issue: assigned, sender: { ...alice, login: 'maintainer' } }, 'labeled-assigned');
  assert.equal(offered('issue.labeled'), false);
});

// The bot's own pull request #12 for Issue #5 (#1104), opened by the development 'dev' with its brief.
async function botPullRequest(f) {
  await seed(f.h.store, "UPDATE policies SET development_enabled=1,capability_ceiling='develop' WHERE repository_id='101'");
  await seed(f.h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number) VALUES('dev','101','development.issue','pr_opened','dev',?,5)",
    JSON.stringify({ manager: { brief: { goal: 'Keep the last CRLF line.' } } }));
  await seed(f.h.store, "INSERT INTO bot_pull_requests VALUES('101',12,'pr-12','999','101','bot/issue-5-dev',?,'dev',0)", head);
  return { number: 12, state: 'open', draft: false, title: 'Keep the last CRLF line', body: 'Fixes #5.', user: { id: 999, login: 'fixture-bot[bot]', type: 'Bot' }, head: { sha: head } };
}

test('the bot\'s own pull request and its own pushes are not reviewed again; a person\'s push to its branch is (#1104)', async t => {
  const f = await fixture(t), pr = await botPullRequest(f), bot = { type: 'Bot', login: 'fixture-bot[bot]', id: 999 }, next = 'b'.repeat(40);
  f.state.decide = () => ({ decision: 'ignore', reason: 'fixture' });
  assert.equal(await queueWebhook(f.h.store, '101', 'pull_request', { action: 'opened', pull_request: pr, sender: bot }, 'own-open'), 0);
  assert.equal(await queueWebhook(f.h.store, '101', 'pull_request', { action: 'synchronize', pull_request: { ...pr, head: { sha: next } }, before: head, after: next, sender: bot }, 'own-push'), 0);
  // An opening that arrives before the ownership record is recognized by the publication marker in its description.
  const effect = 'e'.repeat(48);
  await seed(f.h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number) VALUES('dev-13','101','development.issue','publishing','dev',6)");
  await seed(f.h.store, "INSERT INTO github_effects VALUES(?,'dev-13','pull_request',?,'inflight',NULL,?)", effect, JSON.stringify({ head: 'bot/issue-6-dev-13', base: 'main' }), `<!-- dept-bot:${effect} -->`);
  // The fixture account is a bot account, an ordinary GitHub user: the client recorded whom it acts as when it identified itself.
  await seed(f.h.store, "INSERT INTO github_actors SELECT account_id,'999','fixture-bot',? FROM repositories WHERE id='101'", new Date().toISOString());
  const marked = { ...pr, number: 13, user: { id: 999, login: 'fixture-bot', type: 'User' }, body: `Fixes #6.\n\n<!-- dept-bot:${effect} -->`, head: { sha: head, ref: 'bot/issue-6-dev-13', repo: { id: 101 } } };
  assert.equal(await queueWebhook(f.h.store, '101', 'pull_request', { action: 'opened', pull_request: marked, sender: { ...bot, type: 'User' } }, 'own-open-13'), 0);
  assert.deepEqual(events(f.h).map(e => [e.state, JSON.parse(e.result).filtered]), [['filtered', 'bot_own_pull_request'], ['filtered', 'bot_own_pull_request'], ['filtered', 'bot_own_pull_request']]);
  assert.match(events(f.h)[0].reason, /独立检视、测试和 QA/);
  // A copied marker is not the bot's pull request: a person's, or one from another branch, is reviewed as usual (#1104 review).
  // Because `marked.body` links `Fixes #6.` while `dev-13` is actively publishing Issue #6, each non-bot PR also emits an
  // `issue.linked_pull_request` convergence event on Issue #6's Manager thread alongside its own `pull_request.opened` event.
  assert.equal(await queueWebhook(f.h.store, '101', 'pull_request', { action: 'opened', pull_request: { ...marked, number: 15, user: { id: 5, login: 'alice', type: 'User' } }, sender: alice }, 'copied-by-person'), 2);
  assert.equal(await queueWebhook(f.h.store, '101', 'pull_request', { action: 'opened', pull_request: { ...marked, number: 16, head: { ...marked.head, ref: 'feature/x' } }, sender: bot }, 'copied-other-branch'), 2);
  const otherApp = { id: 1234, login: 'other-app[bot]', type: 'Bot' };
  assert.equal(await queueWebhook(f.h.store, '101', 'pull_request', { action: 'opened', pull_request: { ...marked, number: 17, user: otherApp }, sender: otherApp }, 'copied-by-app'), 2);
  // Someone else's push to the bot's branch, and a person's own pull request, still reach the Manager.
  assert.equal(await queueWebhook(f.h.store, '101', 'pull_request', { action: 'synchronize', pull_request: { ...pr, head: { sha: 'c'.repeat(40) } }, sender: alice }, 'person-push'), 1);
  assert.equal(await queueWebhook(f.h.store, '101', 'pull_request', { action: 'opened', pull_request: { ...pr, number: 14, body: 'Mine.', user: { id: 5 } }, sender: alice }, 'person-open'), 1);
  // The dispatcher claims at most four events at a time and serializes events on `101:issue:6`.
  for (let i = 0; i < 4; i++) await f.run();
  assert.equal(f.requests.length, 8);
  assert.equal(events(f.h).filter(e => e.type === 'issue.linked_pull_request' && e.thread_key === '101:issue:6').length, 3);
});

test('a member\'s comment on the bot\'s pull request reaches the Manager as a revision it can start, once per comment (#1104)', async t => {
  const f = await fixture(t), pr = await botPullRequest(f);
  const comment = (id, body) => ({ action: 'created', sender: alice, issue: { number: 12, state: 'open', title: pr.title, pull_request: {}, user: { id: 999 } },
    comment: { id, body, author_association: 'MEMBER', html_url: `https://github.invalid/pull/12#issuecomment-${id}`, user: { login: 'alice', type: 'User' } } });
  let seen = null;
  f.state.decide = input => { seen = input; return { decision: 'create', option_ids: ['development'], reason: '成员要求修改错误信息' }; };
  assert.equal(await queueWebhook(f.h.store, '101', 'issue_comment', await comment(301, 'Please name the SKU in the error.'), 'c-301', pr), 1);
  await f.run();
  // Beside a review and a reply, the Manager could revise the pull request; no review stands in between.
  assert.equal(seen.event.facts.bot_pull_request, true);
  // The Manager prompt says what such a comment calls for, and that the bot's own pull requests are not reviewed again.
  const system = f.requests[0].messages[0].content.replace(/\s+/g, ' ');
  assert.match(system, /The bot's own pull requests and its own pushes do not come here/);
  assert.match(system, /On the bot's own pull request \(`facts\.bot_pull_request`\), each open bot PR is one continuous multi-round development task: prioritize `continue_task` on its resumable task in `work\.continue`/);
  assert.match(system, /`facts\.revisions` says how often the pull request was already revised for comments \(`for_requests`\) and for this author \(`for_this_author`\); when another review bot keeps asking after the bot already revised for it and no person joined, answer it instead of revising again/);
  assert.match(system, /Issue review published: start development \(`writes: \["pull_request"\]`, omitting `role`\) when the review concludes `ready_for_development`/);
  assert.deepEqual(seen.event.facts.revisions, { for_requests: 0, for_this_author: 0 });
  assert.equal(seen.work.create.find(o => o.id === 'development')?.work, 'development.pr'); assert.ok(seen.work.create.some(o => o.id === 'review'));
  const revision = tasks(f.h).find(isDevTask);
  assert.ok(revision, JSON.stringify(events(f.h).map(e => [e.state, e.reason, e.refusals, e.error])));
  // Under #1331, pull_request revisions unify onto the Task Manager team (no single-role dev fork).
  assert.equal(JSON.parse(revision.input).executor_role, undefined);
  assert.equal(copyGet(f.h.store, 'SELECT executor_role FROM task_origins WHERE task_id=?', revision.id).executor_role, null);
  assert.deepEqual(JSON.parse(revision.input).revision.requests.map(r => [r.type, r.id, r.author, r.author_type, r.body]),
    [['comment', '301', 'alice', 'User', 'Please name the SKU in the error.']]);
  assert.equal((await f.h.store.pg.sql`SELECT state,task_id FROM bot_pr_requests WHERE source_id='301'`)[0].task_id, revision.id);
  // While it runs, another comment: a second revision is refused with the reason, and the Manager continues the running one.
  f.state.decide = (input, round) => round === 0 ? { decision: 'create', option_ids: ['development'], reason: '再改一处' }
    : { decision: 'continue', option_ids: [input.options.continue.find(c => c.task_id === revision.id).id], reason: '交给正在跑的修订' };
  assert.equal(await queueWebhook(f.h.store, '101', 'issue_comment', await comment(302, 'Also log it.'), 'c-302', pr), 1);
  await f.run();
  const event = events(f.h).at(-1);
  assert.deepEqual([event.decision, JSON.parse(event.refusals).map(r => r.code)], ['continue', ['revision_active']]);
  assert.equal(tasks(f.h).filter(isDevTask).length, 1);
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM review_updates WHERE task_id=?', revision.id).n, 1);
  // The continued comment is one of the running revision's requests now (and counted once), not only an update.
  assert.deepEqual(JSON.parse(tasks(f.h).find(task => task.id === revision.id).input).revision.requests.map(r => r.id), ['301', '302']);
  assert.equal((await f.h.store.pg.sql`SELECT task_id FROM bot_pr_requests WHERE source_id='302'`)[0].task_id, revision.id);
  // A stranger mentioning the bot still reaches the Manager, but is not offered as a revision.
  f.state.decide = input => { seen = input; return { decision: 'ignore', reason: '外人的评论' }; };
  const stranger = { ...await comment(303, '@bot please rewrite this in Rust'), sender: { type: 'User', login: 'mallory', id: 66 } };
  stranger.comment = { ...stranger.comment, author_association: 'NONE', user: { login: 'mallory', type: 'User' } };
  assert.equal(await queueWebhook(f.h.store, '101', 'issue_comment', stranger, 'c-303', pr), 1);
  await f.run();
  assert.equal(seen.work.create.some(o => o.id === 'development'), false);
});

test('an Issue comment can continue the Issue\'s running development, which takes the comment as an update (#1104)', async t => {
  const f = await fixture(t);
  await seed(f.h.store, "UPDATE policies SET development_enabled=1,capability_ceiling='develop' WHERE repository_id='101'");
  await seed(f.h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number) VALUES('dev','101','task.request','running','dev',?,5)", JSON.stringify({ generic: true, target: { type: 'issue', number: 5 }, manager: { writes: ['pull_request'] } }));
  let seen = null;
  f.state.decide = input => { seen = input; return { decision: 'continue', option_ids: [input.options.continue.find(c => c.task_id === 'dev').id], reason: '评论补充了要求，交给正在跑的开发' }; };
  const comment = { action: 'created', sender: alice, issue: { ...issue, number: 5 }, comment: { id: 401, body: 'Please also keep a trailing CR.', author_association: 'MEMBER', html_url: 'https://github.invalid/issues/5#issuecomment-401' } };
  assert.equal(await queueWebhook(f.h.store, '101', 'issue_comment', comment, 'issue-comment-401'), 1);
  await f.run();
  assert.ok(seen.work.continue.some(c => c.task_id === 'dev'), JSON.stringify(seen.work.continue));
  assert.equal(events(f.h).at(-1).decision, 'continue');
  assert.equal(copyGet(f.h.store, "SELECT count(*) n FROM review_updates WHERE task_id='dev'").n, 1);
});

test('dispatch passes github.bot_login and every PR event explicitly reports facts.bot_pull_request as a boolean', async t => {
  const f = await fixture(t), botPr = await botPullRequest(f);
  const current = (await f.admin('/api/repositories/101/manager')).value.manager;
  assert.equal((await f.admin('/api/repositories/101/manager', 'PUT', {
    expected_revision: current.prompt.revision,
    events: { 'pull_request.labels': ['ci-ready'] },
  })).status, 200);

  const seenInputs = [];
  f.state.decide = input => {
    seenInputs.push(input);
    return { decision: 'ignore', reason: 'fixture capture' };
  };

  // 1) Before github_actors has an entry for the repository account, github.bot_login is null.
  const humanPr = {
    number: 25,
    state: 'open',
    draft: false,
    title: 'Human feature PR',
    body: 'Human changes.',
    user: { id: 5, login: 'alice', type: 'User' },
    head: { sha: head, ref: 'alice/feat' },
    base: { ref: 'main' },
  };
  assert.equal(await queueWebhook(f.h.store, '101', 'pull_request', { action: 'opened', pull_request: humanPr, sender: alice }, 'human-pr-opened'), 1);
  await f.run();
  assert.equal(seenInputs.at(-1).github.bot_login, null);
  assert.equal(seenInputs.at(-1).event.type, 'pull_request.opened');
  assert.strictEqual(seenInputs.at(-1).event.facts.bot_pull_request, false);
  // Assert the real assembled Manager system prompt sent to the model carries all tuned dispatch clauses.
  const assembledSystem = f.requests[0].messages[0].content.replace(/\s+/g, ' ');
  assert.ok(assembledSystem.includes('`facts.bot_pull_request === false` means it is never the bot\'s own PR regardless of author name or comment style—never start `writes: ["pull_request"]` on it'));
  assert.ok(assembledSystem.includes('compared against `github.bot_login`, including the Issue author self-assigning'));
  assert.ok(assembledSystem.includes('do not use other historical Issues to override the current Issue\'s claim or assignee'));
  assert.ok(assembledSystem.includes('check `list_project_tasks` (`status: "active"`) first to avoid parallel overlapping PRs'));

  // 2) Once github_actors records the repository account login, github.bot_login exposes it.
  await seed(f.h.store, "INSERT OR REPLACE INTO github_actors SELECT account_id,'999','fixture-bot[bot]',? FROM repositories WHERE id='101'", new Date().toISOString());
  const nextHead = 'd'.repeat(40);
  assert.equal(await queueWebhook(f.h.store, '101', 'pull_request', { action: 'synchronize', pull_request: { ...humanPr, head: { sha: nextHead, ref: 'alice/feat' } }, before: head, after: nextHead, sender: alice }, 'human-pr-sync'), 1);
  assert.equal(await queueWebhook(f.h.store, '101', 'pull_request', { action: 'labeled', pull_request: humanPr, label: { name: 'ci-ready' }, sender: alice }, 'human-pr-labeled'), 1);
  assert.equal(await queueWebhook(f.h.store, '101', 'issue_comment', {
    action: 'created',
    sender: alice,
    issue: { number: 25, state: 'open', title: humanPr.title, pull_request: {}, user: { id: 5, login: 'alice' } },
    comment: { id: 501, body: '@bot please check this', author_association: 'MEMBER', html_url: 'https://github.invalid/pull/25#issuecomment-501', user: { login: 'alice', type: 'User' } },
  }, 'human-pr-mention', humanPr), 1);
  assert.equal(await queueWebhook(f.h.store, '101', 'issue_comment', {
    action: 'created',
    sender: alice,
    issue: { number: 25, state: 'open', title: humanPr.title, pull_request: {}, user: { id: 5, login: 'alice' } },
    comment: { id: 502, body: 'Updated description.', author_association: 'MEMBER', html_url: 'https://github.invalid/pull/25#issuecomment-502', user: { login: 'alice', type: 'User' } },
  }, 'human-pr-updated', humanPr), 1);
  // 3) Bot PR events carry explicit bot_pull_request: true (including human push synchronize, labeled, mention, updated).
  assert.equal(await queueWebhook(f.h.store, '101', 'pull_request', { action: 'synchronize', pull_request: { ...botPr, head: { sha: 'e'.repeat(40) } }, before: head, after: 'e'.repeat(40), sender: alice }, 'bot-pr-human-sync'), 1);
  assert.equal(await queueWebhook(f.h.store, '101', 'pull_request', { action: 'labeled', pull_request: botPr, label: { name: 'ci-ready' }, sender: alice }, 'bot-pr-labeled'), 1);
  assert.equal(await queueWebhook(f.h.store, '101', 'issue_comment', {
    action: 'created',
    sender: alice,
    issue: { number: 12, state: 'open', title: botPr.title, pull_request: {}, user: { id: 999 } },
    comment: { id: 503, body: '@bot please check tests', author_association: 'MEMBER', html_url: 'https://github.invalid/pull/12#issuecomment-503', user: { login: 'alice', type: 'User' } },
  }, 'bot-pr-mention', botPr), 1);
  // 4) Non-PR Issue event omits bot_pull_request.
  assert.equal(await queueWebhook(f.h.store, '101', 'issue_comment', {
    action: 'created',
    sender: alice,
    issue: { ...issue, number: 5 },
    comment: { id: 504, body: 'Issue note', author_association: 'MEMBER', html_url: 'https://github.invalid/issues/5#issuecomment-504', user: { login: 'alice', type: 'User' } },
  }, 'issue-updated-check'), 1);

  for (let i = 0; i < 6; i++) await f.run();

  const byDelivery = new Map(events(f.h).map(e => [e.delivery_id, e]));
  for (const delivery of ['human-pr-opened', 'human-pr-sync', 'human-pr-labeled', 'human-pr-mention', 'human-pr-updated']) {
    const ev = byDelivery.get(delivery);
    assert.ok(ev, `missing event for ${delivery}`);
    assert.strictEqual(JSON.parse(ev.facts).bot_pull_request, false, `${delivery} must explicitly set bot_pull_request: false`);
  }
  for (const delivery of ['bot-pr-human-sync', 'bot-pr-labeled', 'bot-pr-mention']) {
    const ev = byDelivery.get(delivery);
    assert.ok(ev, `missing event for ${delivery}`);
    assert.strictEqual(JSON.parse(ev.facts).bot_pull_request, true, `${delivery} must explicitly set bot_pull_request: true`);
  }
  const issueEv = byDelivery.get('issue-updated-check');
  assert.ok(issueEv);
  assert.equal('bot_pull_request' in JSON.parse(issueEv.facts), false, 'issue events should not carry bot_pull_request');
  assert.ok(seenInputs.slice(1).every(input => input.github.bot_login === 'fixture-bot[bot]'), 'subsequent dispatches receive github.bot_login from github_actors');
});

test('event on a batched Issue reaches the Manager with target-less task contract before PR opens and open bot PR body after PR opens (#536)', async t => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { TaskRecords } = await import('../../../../dist/tasks/service.js');
  const f = await fixture(t);
  await f.admin('/api/repositories/101/policy', 'PATCH', { development_enabled: true });
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  await seed(
    f.h.store,
    "UPDATE accounts SET type='github_app',app_id='77',credentials=? WHERE id=?",
    f.h.store.secrets.seal({ private_key: pem }, `account:${f.a.id}`),
    f.a.id,
  );
  await seed(f.h.store, "INSERT OR REPLACE INTO installed_repositories(account_id,repository_id,full_name,owner_id,installed,synced_at) VALUES(?,'101','fixture/project-101','10',1,'now')", f.a.id);

  const openPulls = [];
  const githubServer = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture');
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (url.pathname === '/user') return send({ id: 999, login: 'fixture-bot' });
    if (url.pathname === '/app') return send({ id: 77, slug: 'fixture-app' });
    if (url.pathname === '/installation/token' && req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
    if (url.pathname === '/app/installations/555/access_tokens' && req.method === 'POST') {
      return send({ token: 'ghs_fixture_read_token', expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { pull_requests: 'read', issues: 'read', contents: 'read', metadata: 'read' } }, 201);
    }
    if (url.pathname === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    if (url.pathname === '/repos/fixture/project-101/installation') {
      return send({ id: 555, account: { id: 10, login: 'fixture' }, permissions: { pull_requests: 'read', issues: 'read', contents: 'read', metadata: 'read' } });
    }
    if (url.pathname === '/repos/fixture/project-101/pulls') return send(openPulls);
    return send({ message: 'Not Found' }, 404);
  });
  githubServer.listen(0, '127.0.0.1');
  await once(githubServer, 'listening');
  t.after(() => new Promise(r => { githubServer.close(r); githubServer.closeAllConnections(); }));
  const ghUrl = `http://127.0.0.1:${githubServer.address().port}`;
  const dispatcher = new Dispatcher(f.h.store, (store, context) => managerDecision(store, context, ghUrl));
  const runDispatch = async () => { dispatcher.tick(); await dispatcher.idle(); };

  // Seed a target-less multi-issue cohesive batch task (object_number = null) covering #101 and #102.
  const now = new Date().toISOString();
  const batchTaskId = 'batch-536';
  await seed(
    f.h.store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,unique_key,input,object_number,created_at,updated_at) VALUES(?,'101','task.request','running','Batch fix calc.mjs validation bugs','managed:batch-536',?,NULL,?,?)",
    batchTaskId,
    JSON.stringify({ generic: true, intent: 'development', request: 'Batch fix Issues #101 and #102 in calc.mjs via one PR with Closes #101 and Closes #102.' }),
    now,
    now,
  );
  await seed(f.h.store, 'INSERT INTO task_write_grants VALUES(?,?,1,?)', batchTaskId, JSON.stringify(['pull_request']), now);
  await new TaskRecords(f.h.store).contract(batchTaskId, {
    goal: 'Fix Issues #101 and #102 together in calc.mjs and open one PR closing both.',
    scope: ['calc.mjs', 'Issues #101, #102'],
    criteria: ['Fix #101 and #102', 'PR body includes Closes #101 and Closes #102'],
    endpoint: 'reviewable_pull_request',
  });

  // Phase 1 (BEFORE PR opens): Issue #101 receives a development label event.
  // Verify the Manager receives the Option A instructions, finds the target-less task via list_project_tasks(status:"active") without object_number,
  // reads its full contract via read_project_task, and ignores the event without spawning a duplicate task.
  let seenListedTasks = null;
  let seenTaskDetail = null;
  let seenListWithObjectFilter = null;
  f.state.message = body => {
    const toolMsgs = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    if (toolMsgs.length === 0) return toolCall('list_project_tasks', { status: 'active', object_number: 101 }, 'c-obj');
    if (toolMsgs.length === 1) {
      seenListWithObjectFilter = toolMsgs[0];
      return toolCall('list_project_tasks', { status: 'active' }, 'c-all');
    }
    if (toolMsgs.length === 2) {
      seenListedTasks = toolMsgs[1];
      const batch = seenListedTasks.tasks.find(x => x.object_number === null && x.writes.includes('pull_request'));
      return toolCall('read_project_task', { task_id: batch.id }, 'c-read');
    }
    seenTaskDetail = toolMsgs[2];
    return toolCall('ignore_event', { reason: '已有无 target 合批开发任务覆盖 #101 与 #102，不再另开平行 PR。' }, 'c-ign');
  };
  const issue101 = { ...issue, number: 101, title: 'calc.mjs rejects empty input', labels: [{ name: 'bot-develop' }], assignees: [] };
  assert.equal(await queueWebhook(f.h.store, '101', 'issues', { action: 'labeled', label: { name: 'bot-develop' }, issue: issue101, sender: { ...alice, login: 'maintainer' } }, 'batch-before-pr-101'), 1);
  await runDispatch();

  const phase1System = f.requests[0].messages[0].content.replace(/\s+/g, ' ');
  assert.match(phase1System, /call `list_project_tasks` with `status: "active"` without `object_number`.*`read_project_task`.*`github_read` for `Closes #<N>`/i);
  assert.match(phase1System, /call list_project_tasks with status:"active" and NO object_number filter.*read_project_task.*github_read \(path: "\/pulls\?state=open"\)/i);
  const listToolDesc = f.requests[0].tools.find(tool => tool.function.name === 'list_project_tasks').function.description;
  assert.match(listToolDesc, /omit object_number when checking for target-less multi-issue development tasks/i);
  assert.equal(seenListWithObjectFilter.tasks.length, 0, 'filtering by object_number: 101 alone misses target-less batch tasks');
  assert.ok(seenListedTasks.tasks.some(x => x.id === batchTaskId && x.object_number === null && x.writes.includes('pull_request')));
  assert.match(seenTaskDetail.task.goal, /#101.*#102/);
  assert.equal(tasks(f.h).filter(x => x.id !== batchTaskId).length, 0, 'no duplicate development task created before PR opens');

  // Phase 2 (AFTER PR opens): batch task settles to `pr_opened` and bot PR #50 is open with `Closes #101` and `Closes #102`.
  await seed(f.h.store, "UPDATE tasks SET status='pr_opened',result=? WHERE id=?", JSON.stringify({ pr_number: 50, branch: `bot/task-${batchTaskId}` }), batchTaskId);
  await seed(f.h.store, "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',50,'pr-50','999','101',?,?,?,0)", `bot/task-${batchTaskId}`, head, batchTaskId);
  openPulls.push({
    number: 50,
    state: 'open',
    title: 'fix(calc): resolve #101 and #102',
    body: 'Cohesive calc.mjs fix.\n\nCloses #101\nCloses #102',
    user: { id: 999, login: 'fixture-bot' },
    head: { ref: `bot/task-${batchTaskId}`, sha: head },
    base: { ref: 'main', sha: head },
  });

  let seenActiveAfterOpen = null;
  let seenOpenPrs = null;
  f.state.message = body => {
    const toolMsgs = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    if (toolMsgs.length === 0) return toolCall('list_project_tasks', { status: 'active' }, 'c2-list');
    if (toolMsgs.length === 1) {
      seenActiveAfterOpen = toolMsgs[0];
      return toolCall('github_read', { path: '/pulls?state=open' }, 'c2-prs');
    }
    seenOpenPrs = toolMsgs[1];
    return toolCall('ignore_event', { reason: '开放中的 bot PR #50 正文已写明 Closes #102，不再重复派发开发。' }, 'c2-ign');
  };
  const issue102 = { ...issue, number: 102, title: 'calc.mjs trims whitespace', labels: [{ name: 'bot-develop' }], assignees: [] };
  assert.equal(await queueWebhook(f.h.store, '101', 'issues', { action: 'labeled', label: { name: 'bot-develop' }, issue: issue102, sender: { ...alice, login: 'maintainer' } }, 'batch-after-pr-102'), 1);
  await runDispatch();

  assert.equal(seenActiveAfterOpen.tasks.length, 0, 'settled pr_opened batch task is no longer in status: active');
  const openPrList = Array.isArray(seenOpenPrs) ? seenOpenPrs : seenOpenPrs?.body ?? seenOpenPrs?.data ?? [];
  assert.ok(Array.isArray(openPrList) && openPrList.some(pr => pr.number === 50 && /Closes #102/.test(pr.body)), `Manager must observe open bot PR #50 body with Closes #102: ${JSON.stringify(seenOpenPrs)}`);
  assert.equal(tasks(f.h).filter(x => x.id !== batchTaskId).length, 0, 'no duplicate development task created after PR opens');
});
