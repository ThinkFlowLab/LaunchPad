import test from 'node:test';
import assert from 'node:assert/strict';
import { seed } from '../../../fixtures/store.mjs';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';

const at = '2026-12-10T10:00:00.000Z', later = '2026-12-10T11:00:00.000Z';

async function object(store, repo, type, number, title, state = 'open') {
  await seed(store, `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen)
    VALUES(?,?,?,?,?,0,?,?,?,?)`, repo, type, number, title, state, at, at, at, at);
}
async function task(store, id, { repo = '101', kind = 'task.request', status, number = null, result = null, time = at, error = null, priority = 'P2' }) {
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,priority,summary,result,object_number,error_code,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`, id, repo, kind, status, priority, `summary of ${id}`, result && JSON.stringify(result), number, error, time, time);
}
async function link(store, issue, pr, title) {
  await store.pg.sql`INSERT INTO pull_request_links(repository_id,issue_number,pr_number,title,state,first_seen_at,last_seen_at)
    VALUES('101',${issue},${pr},${title},'open',${at},${at})`;
}
async function metrics(store, pr, state, author) {
  await store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,head_sha,mergeable_state,created_at,updated_at)
    VALUES('101',${pr},${'PR ' + pr},${state},0,0,${author},'main',${'feat/' + pr},${String(pr).padStart(40, 'a')},'clean',${at},${at})`;
}

// Every way one thing used to be counted twice, or a wait for the bot used to be counted as a wait for a person.
async function fixture(t) {
  const h = await harness(t), { admin } = await setup(h), owner = await account(admin), store = h.store;
  await repository(admin, owner.id, '101');
  await repository(admin, owner.id, '202');
  const password = testPassword();
  const user = (await admin('/api/users', 'POST', { username: 'member', password, repository_ids: ['101'] })).value.user;
  const member = h.client();
  await member('/api/auth/login', 'POST', { username: 'member', password });

  await object(store, '101', 'issue', 1, 'Needs a decision');
  await task(store, 'review-1', { kind: 'review.issue', status: 'succeeded', number: 1, priority: 'P1', result: {
    conclusion: 'human_decision_required',
    human_decision: { kind: 'decision', question: '选哪种路由方式？', options: [{ id: 'A', title: '直连', recommended: true }, { id: 'B', title: '转发', recommended: false }] },
  } });
  // A PR that waits for a review, and a stopped task about the same PR.
  await object(store, '101', 'pr', 10, 'Human change');
  await metrics(store, 10, 'open', 'alice');
  await task(store, 'review-10', { kind: 'review.pr', status: 'succeeded', number: 10, result: { conclusion: 'approve' } });
  await task(store, 'chat-10', { status: 'waiting_permission', number: 10 });
  // Two Issues delivered by one PR.
  await object(store, '101', 'issue', 2, 'First half');
  await object(store, '101', 'issue', 3, 'Second half');
  await object(store, '101', 'pr', 20, 'Both halves');
  await metrics(store, 20, 'open', 'bob');
  await task(store, 'review-20', { kind: 'review.pr', status: 'succeeded', number: 20, result: { conclusion: 'approve' } });
  await link(store, 2, 20, 'Both halves'); await link(store, 3, 20, 'Both halves');
  // A closed Issue whose PR is still open, sharing that PR with an open Issue.
  await object(store, '101', 'issue', 4, 'Closed early', 'closed');
  await object(store, '101', 'issue', 5, 'Still open');
  await object(store, '101', 'pr', 21, 'Follow-up');
  await metrics(store, 21, 'open', 'carol');
  await task(store, 'review-21', { kind: 'review.pr', status: 'succeeded', number: 21, result: { conclusion: 'approve' } });
  await link(store, 4, 21, 'Follow-up'); await link(store, 5, 21, 'Follow-up');
  // Tasks of their own: only the stopped ones wait for a person.
  await task(store, 'paused', { status: 'paused', priority: 'P0' });
  await task(store, 'help', { status: 'needs_help' });
  await task(store, 'unconfigured', { status: 'waiting_configuration', error: 'model_not_configured' });
  for (const status of ['queued', 'running', 'retry_wait']) await task(store, status, { status });
  await task(store, 'finished', { status: 'succeeded' });
  // A failure the bot is already working on again, and a stopped task about an Issue that only waits for the bot.
  await object(store, '101', 'issue', 6, 'Being retried');
  await task(store, 'failed-6', { status: 'failed', number: 6 });
  await task(store, 'develop-6', { kind: 'development.issue', status: 'running', number: 6, time: later });
  await object(store, '101', 'issue', 7, 'Waits for triage');
  await task(store, 'chat-7', { status: 'paused', number: 7 });
  // Finished, and another project's.
  await object(store, '101', 'issue', 8, 'Done', 'closed');
  await task(store, 'paused-202', { repo: '202', status: 'paused' });
  await seed(store, `INSERT INTO task_origins(task_id,source_kind,project_id,principal_id,owner_key,config_revision,created_at,executor_role)
    VALUES('help','operator','101',?,'user',0,?,'dev')`, user.id, at);
  return { h, admin, member, user };
}

const rowsOf = async (client, query) => {
  const rows = [];
  for (let offset = 0; ; offset += 3) {
    const page = await client(`/api/board/delivery-progress?repository_id=101&limit=3&offset=${offset}${query}`);
    assert.equal(page.status, 200);
    rows.push(...page.value.items);
    if (!page.value.has_more) return { rows, last: page.value };
  }
};
const keyOf = row => row.object_type === 'task' ? row.task.id : `${row.object_type}:${row.number}`;

test('「等我处理」 is one number: sidebar, tab, rows and the project subtotal agree, and one thing counts once', async t => {
  const { admin, member } = await fixture(t);
  const expected = ['help', 'issue:1', 'issue:2', 'issue:5', 'issue:7', 'paused', 'pr:10', 'unconfigured'];
  for (const client of [admin, member]) {
    const [sidebar, global, { rows, last }] = await Promise.all([
      client('/api/board/attention?repository_id=101'), client('/api/board/attention'), rowsOf(client, '&bucket=needs_human'),
    ]);
    assert.deepEqual(rows.map(keyOf).sort(), expected);
    assert.equal(sidebar.value.total, rows.length);
    assert.equal(last.totals.needs_human, rows.length);
    assert.equal(last.total, rows.length);
    assert.equal(global.value.repositories.find(row => row.id === '101').total, rows.length);
    assert.equal(global.value.total, global.value.repositories.reduce((n, row) => n + row.total, 0));
    for (const kind of ['decide', 'review', 'stopped']) assert.equal(sidebar.value[kind], rows.filter(row => row.attention === kind).length, kind);
  }
  assert.deepEqual((await admin('/api/board/attention')).value.repositories.map(row => [row.id, row.total]), [['101', 8], ['202', 1]]);
  assert.deepEqual((await member('/api/board/attention')).value.repositories.map(row => row.id), ['101'], 'another project is not counted for a member');
  assert.equal((await member('/api/board/attention?repository_id=202')).status, 403);

  // A filter narrows the rows, never the tab numbers.
  const filtered = await member('/api/board/delivery-progress?repository_id=101&bucket=needs_human&q=decision');
  assert.deepEqual(filtered.value.items.map(keyOf), ['issue:1']);
  assert.equal(filtered.value.totals.needs_human, 8);
});

test('all projects: the tabs, the rows and the subtotals of 待处理 are the same number, start requests included', async t => {
  const { h, admin, member, user } = await fixture(t), owner = (await admin('/api/accounts')).value.accounts[0].id;
  // One repository waits for its start to be approved; the other left the installation after it was asked for.
  await h.store.pg.sql`INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,installed,synced_at) VALUES(${owner},'303','org/asked','10',true,${at})`;
  for (const [id, repo] of [['r-1', '303'], ['r-2', '404']]) {
    await h.store.pg.sql`INSERT INTO onboarding_requests(id,repository_id,requested_by,requested_at,state,updated_at) VALUES(${id},${repo},${user.id},${at},'pending',${at})`;
  }
  const list = (client, query = '') => client('/api/board/delivery-progress?bucket=needs_human&limit=100' + query);
  for (const [client, requests, total] of [[admin, 1, 10], [member, 0, 8]]) {
    const [attention, all] = [(await client('/api/board/attention')).value, (await list(client)).value];
    assert.deepEqual([attention.total, attention.requests, all.total, all.totals.needs_human, all.items.length], [total, requests, total, total, total]);
    const { sampled_at: _, ...numbers } = attention;
    assert.deepEqual(all.attention, numbers, 'the list brings the same numbers with its rows');
    assert.equal(attention.total, requests + attention.repositories.reduce((n, row) => n + row.total, 0));
    for (const kind of ['decide', 'review', 'stopped']) {
      const tab = (await list(client, '&attention=' + kind)).value;
      assert.equal(tab.total, attention[kind], kind);
      assert.ok(tab.items.every(row => row.attention === kind));
      assert.equal(tab.totals.needs_human, total, 'a tab never changes the number of the list');
    }
    assert.deepEqual([all.totals.done, all.totals.all, all.counts.done], [null, null, null], 'what is finished was not read');
  }
  const request = (await list(admin, '&q=asked')).value.items[0];
  assert.deepEqual([request.object_type, request.count_key, request.full_name, request.headline.waiting_on.label], ['request', 'request:r-1', 'org/asked', '等你同意启动']);
  assert.ok((await admin('/api/board/delivery-progress?bucket=done')).value.totals.done > 0, 'the finished things of all projects are read when asked for');
  assert.equal((await admin('/api/board/attention?repository_id=101')).value.requests, 0, 'a start request belongs to no project');
  assert.equal((await list(admin, '&attention=mine')).value.error, 'invalid_attention');

  // Trusting the organization lets its administrators start the repository themselves: nobody decides the request any more.
  await h.store.pg.sql`INSERT INTO trusted_organizations(owner_id,owner_login,trusted_by,trusted_at,capability_ceiling,updated_at) VALUES('10','org',${user.id},${at},'issue',${at})`;
  const trusted = (await admin('/api/board/attention')).value;
  assert.deepEqual([trusted.requests, trusted.total, (await list(admin)).value.total], [0, 9, 9], 'the number is right before anyone reads the requests');

  await admin('/api/project-admin-assignments', 'PUT', { user_id: user.id, repository_ids: [] });
  assert.deepEqual([(await member('/api/board/attention')).value.total, (await list(member)).value.total], [0, 0], 'nothing is left of a project the account lost');
});

test('the work list holds every live task once, names who has the work and filters tasks', async t => {
  const { member } = await fixture(t);
  const { rows } = await rowsOf(member, '&bucket=all&include_done=1');
  assert.equal(new Set(rows.map(keyOf)).size, rows.length);
  const byKey = new Map(rows.map(row => [keyOf(row), row]));
  for (const id of ['queued', 'running', 'retry_wait']) assert.equal(byKey.get(id).bucket, 'bot_working');
  assert.equal(byKey.get('finished').bucket, 'done');
  assert.equal(byKey.get('issue:6').bucket, 'bot_working');
  assert.ok(!byKey.has('failed-6'), 'the bot already works on what failed');
  assert.ok(!byKey.has('chat-10'), 'the PR already waits for a person');
  assert.ok(!byKey.has('chat-7'), 'a stopped task moves the row of its Issue instead of adding one');
  assert.deepEqual([byKey.get('issue:7').attention, byKey.get('issue:7').task.id], ['stopped', 'chat-7']);
  assert.deepEqual(byKey.get('issue:2').shared_issues.map(issue => issue.number), [3]);
  assert.deepEqual(byKey.get('issue:5').shared_issues.map(issue => issue.number), [4], 'an open Issue heads the row it shares with a closed one');
  assert.deepEqual(byKey.get('pr:10').owner, { kind: 'person', name: 'alice' });
  assert.equal(byKey.get('help').owner.id, 'dev');
  assert.deepEqual(byKey.get('paused').stages, [], 'a task without an Issue or PR has no delivery stages');

  const first = await member('/api/board/delivery-progress?repository_id=101&bucket=needs_human&limit=1');
  assert.equal(keyOf(first.value.items[0]), 'paused', 'P0 comes first');
  const tasks = await member('/api/board/delivery-progress?repository_id=101&bucket=needs_human&object_type=task');
  assert.deepEqual(tasks.value.items.map(keyOf).sort(), ['help', 'paused', 'unconfigured']);
  assert.equal(tasks.value.counts.type_task, 3);
  const mine = await member('/api/board/delivery-progress?repository_id=101&bucket=needs_human&mine=1');
  assert.deepEqual(mine.value.items.map(keyOf), ['help']);
  assert.equal((await member('/api/board/delivery-progress?repository_id=101&mine=perhaps')).value.error, 'invalid_mine');
});

test('several stopped tasks on an Issue and its PR are one row that lists them all, also after it closed', async t => {
  const h = await harness(t), { admin } = await setup(h), owner = await account(admin), store = h.store;
  await repository(admin, owner.id, '101');
  // One thing: the PR is being worked on while tasks on both numbers stopped.
  await object(store, '101', 'issue', 40, 'Login fails');
  await object(store, '101', 'pr', 41, 'Fix login');
  await metrics(store, 41, 'open', 'alice'); await link(store, 40, 41, 'Fix login');
  await task(store, 'develop-41', { kind: 'development.pr', status: 'running', number: 41, time: later });
  await task(store, 'paused-40', { status: 'paused', number: 40, error: 'user_pause' });
  await task(store, 'unconfigured-40', { status: 'waiting_configuration', number: 40, error: 'model_not_configured', time: later });
  await task(store, 'paused-41', { status: 'paused', number: 41, time: later });
  // Closed, and a number the board has never seen.
  await object(store, '101', 'issue', 30, 'Closed', 'closed');
  await task(store, 'paused-30', { status: 'paused', number: 30 });
  await task(store, 'also-30', { status: 'paused', number: 30, time: later });
  await task(store, 'paused-90', { status: 'paused', number: 90 });
  await task(store, 'help-90', { status: 'needs_help', number: 90, time: later });
  // Closed, and the bot is at work again on what failed: nobody has to act.
  await object(store, '101', 'issue', 31, 'Retried after closing', 'closed');
  await task(store, 'failed-31', { status: 'failed', number: 31 });
  await task(store, 'again-31', { status: 'running', number: 31, time: later });

  const { rows } = await rowsOf(admin, '&bucket=needs_human');
  assert.deepEqual(rows.map(keyOf).sort(), ['help-90', 'issue:30', 'issue:40']);
  assert.equal((await admin('/api/board/attention?repository_id=101')).value.total, 3);
  const all = (await rowsOf(admin, '&bucket=all&include_done=1')).rows;
  assert.deepEqual(all.map(keyOf).sort(), ['help-90', 'issue:30', 'issue:31', 'issue:40'], 'no task of a thing has a second row in any tab');
  assert.equal(all.find(row => row.number === 31).bucket, 'bot_working');

  const login = rows.find(row => row.number === 40);
  assert.equal(login.headline.waiting_on.label, '等你决定是否继续');
  assert.equal(login.headline.blocked_on, null, 'a pause is not a fault');
  assert.equal(login.working_task_id, 'develop-41', 'the running task stays reachable');
  const opened = async path => (await admin(`/api/board/delivery-progress/101/${path}`)).value.attention;
  const ids = ({ blockers, decisions }) => [...blockers, ...decisions].map(entry => entry.task_id).sort();
  assert.deepEqual(ids(await opened('issue/40')), ['paused-40', 'paused-41', 'unconfigured-40']);
  assert.deepEqual(ids(await opened('issue/30')), ['also-30', 'paused-30']);
  assert.deepEqual(ids(await opened('task/help-90')), ['help-90', 'paused-90']);
  const found = await admin('/api/board/delivery-progress?repository_id=101&q=paused-41');
  assert.deepEqual(found.value.items.map(keyOf), ['issue:40'], 'the id of any of its tasks finds the thing');
});

test('a row opens to its question or to why it stopped, and only a writer may answer', async t => {
  const { admin, member, user } = await fixture(t);
  const issue = (await member('/api/board/delivery-progress/101/issue/1')).value.attention;
  assert.equal(issue.decisions[0].decision.question, '选哪种路由方式？');
  assert.equal(issue.can_write_tasks, true);
  const pr = (await member('/api/board/delivery-progress/101/pr/10')).value.attention;
  assert.deepEqual(pr.blockers.map(blocker => blocker.task_id), ['chat-10'], 'the stopped task folded into the PR is shown there');
  const help = (await member('/api/board/delivery-progress/101/task/help')).value.attention;
  assert.deepEqual(help.decisions.map(decision => [decision.task_id, decision.can_respond_directly]), [['help', true]]);
  const model = (await member('/api/board/delivery-progress/101/task/unconfigured')).value.attention;
  assert.equal(model.blockers[0].fix_route, '#/projects/101/model');
  assert.equal((await member('/api/board/delivery-progress/202/task/paused-202')).status, 403);
  assert.deepEqual((await member('/api/board/delivery-progress/101/task/paused-202')).value.attention.blockers, [], 'a task of another project is not read through this one');

  await admin('/api/project-admin-assignments', 'PUT', { user_id: user.id, repository_ids: [] });
  await admin('/api/identity/grants', 'POST', { principal_id: user.id, tenant_id: 'github.com:10', project_id: '101', capabilities: ['tasks.read'] });
  const reader = (await member('/api/board/delivery-progress/101/task/help')).value.attention;
  assert.equal(reader.can_write_tasks, false);
  assert.equal((await member('/api/board/attention?repository_id=101')).value.total, 8, 'a reader sees the same number');
  assert.equal((await member('/api/repositories/101/workbench/status')).value.can_write_tasks, false);
});
