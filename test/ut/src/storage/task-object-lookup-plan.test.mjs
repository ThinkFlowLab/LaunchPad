import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, pgPlan, pgStatements, seed } from '../../../fixtures/store.mjs';
import { dispatchProjectTaskRows } from '../../../../dist/dispatch/manager.js';
import { readDispatchEvent } from '../../../../dist/dispatch/repo.js';
import { dispatchContext } from '../../../../dist/dispatch/store.js';
import { inspectLocalBotPrTasks } from '../../../../dist/review/bot-pr-wake.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { followupTarget, objectFacts } from '../../../../dist/tasks/followups.js';
import { boardIssueDetail } from '../../../../dist/board/issues.js';
import { boardPrDetail } from '../../../../dist/board/prs.js';

// Production (#1457, v0.4.16): the reads of an Issue's or a PR's tasks by its number walked every task of the
// repository: list_project_tasks with object_number averaged 5.8 s, the related tasks of a dispatch event 0.35 s, the PR
// tasks of a bot PR patrol 0.9 s. Each read below runs through its production function, and its PostgreSQL plan must
// start from the object's number (tasks_object), never from the repository's tasks alone.
const objectIndex = /(?:Index (?:Only )?Scan(?: Backward)? using|Bitmap Index Scan on) tasks_object\b[^\n]*\n\s+Index Cond: \(\(repository_id = \$\d+\) AND \(object_number = (?:\$\d+|ANY \(\$\d+\))\)/;
const repositoryWalk = /Index Cond: \(repository_id = \$\d+\)\n/;

async function fixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  const at = i => new Date(Date.parse('2026-11-24T00:00:00Z') + i * 1000).toISOString();
  // Inside `batch` the tasks are buffered and seeded with one statement, in order.
  let pending = null;
  const insert = rows => seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,input,created_at,updated_at)
    VALUES ${rows.map(() => '(?,?,?,?,?,?,?,?,?)').join(',')}`, ...rows.flat());
  const task = async (id, { repo = 'r1', kind = 'task.request', number = null, status = 'completed', created, updated = created, input = {} }) => {
    const row = [id, repo, kind, status, `task ${id}`, number, JSON.stringify(input), at(created), at(updated)];
    if (pending) pending.push(row); else await insert([row]);
  };
  const batch = async fn => {
    pending = [];
    try { await fn(); } catch (error) { pending = null; throw error; }
    const rows = pending; pending = null;
    if (rows.length) await insert(rows);
    // The planner's statistics, which autovacuum keeps; without them PostgreSQL guesses as SQLite did.
    await store.pg.sql`ANALYZE tasks`;
  };
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('r1','o/r1','o','a')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('r2','o/r2','o','a')");
  await batch(async () => {
    await seed(store, "INSERT INTO policies(repository_id,enabled,review_issues) VALUES('r1',1,1)");
    const kinds = ['review.issue', 'development.pr', 'task.request', 'review.pr'];
    for (let i = 0; i < 500; i++) await task(`noise-${i}`, { kind: kinds[i % 4], number: i % 100 + 1, created: i, input: { target: { type: 'issue', number: i % 100 + 1 } } });
  });
  const plan = statement => pgPlan(store, statement);
  // The statements reading tasks by an object's number.
  const byNumber = seen => seen.filter(text => /\bFROM tasks\b/.test(text) && /\bobject_number\s*=\s*(?:\$|ANY)/.test(text));
  return { store, at, task, batch, plan, byNumber };
}

const ids = rows => rows.map(row => row.id);

test('list_project_tasks with an object number reads that object’s tasks, in the same order and pages', async t => {
  const { store, batch, task, plan, byNumber } = await fixture(t);
  await batch(async () => {
    await task('a', { number: 4242, status: 'running', created: 1000, input: { generic: true, target: { type: 'issue', number: 4242 } } });
    await task('b', { kind: 'development.issue', number: 4242, status: 'pr_opened', created: 1001 });
    await task('c', { kind: 'review.issue', number: 4242, status: 'succeeded', created: 1001 }); // Same time as b: the id decides.
    await task('d', { number: 4242, status: 'queued', created: 1002, input: { generic: true, target: { type: 'pr', number: 4242 } } });
    await task('other-repository', { repo: 'r2', number: 4242, status: 'queued', created: 1003 });
    // A schedule's task.request has no target, and so neither an object_number nor a target.number.
    await task('scheduled', { status: 'queued', created: 1004, input: { request: 'Check the nightly build.' } });
  });

  const { result, seen } = await pgStatements(store, async () => [
    await dispatchProjectTaskRows(store, 'r1', { objectNumber: 4242 }, 21, 0),
    await dispatchProjectTaskRows(store, 'r1', { objectNumber: 4242, status: 'active' }, 21, 0),
    await dispatchProjectTaskRows(store, 'r1', { objectNumber: 4242 }, 2, 1),
  ]);
  assert.deepEqual(result.map(ids), [['d', 'c', 'b', 'a'], ['d', 'a'], ['c', 'b']]);
  // The statement this replaced, which also matched target.number in every input, returns the same pages: every
  // task.request for an Issue or a PR stores the number in object_number.
  const legacy = async (active, limit, offset) => ids(await store.pg.sql`SELECT t.id FROM tasks t LEFT JOIN task_records r ON r.task_id=t.id
     WHERE t.repository_id='r1'${active ? store.pg.sql` AND t.status NOT IN ('succeeded','pr_opened','completed','cancelled','superseded')` : store.pg.sql``}
       AND (t.object_number=4242 OR t.input #>> '{target,number}'='4242')
     ORDER BY t.created_at DESC,t.id DESC LIMIT ${limit} OFFSET ${offset}`);
  assert.deepEqual([await legacy(false, 21, 0), await legacy(true, 21, 0), await legacy(false, 2, 1)], result.map(ids));

  assert.equal(byNumber(seen).length, 3);
  for (const statement of byNumber(seen)) {
    const text = await plan(statement);
    assert.match(text, objectIndex, `${statement}\n${text}`);
    assert.doesNotMatch(text, repositoryWalk, `${statement}\n${text}`);
  }

  // Without a number the page is the repository's newest tasks, read in tasks_repo_created order without a sort.
  const { seen: unfiltered } = await pgStatements(store, () => dispatchProjectTaskRows(store, 'r1', {}, 21, 0));
  const listing = await plan(unfiltered.find(text => /FROM tasks t/.test(text)));
  assert.match(listing, /Index Scan using tasks_repo_created on tasks t/, listing);
  assert.doesNotMatch(listing, /Sort Key/, listing);
});

test('the bot PR patrol reads the PR’s tasks and the task that opened it by index, with the same rows as before', async t => {
  const { store, batch, task, plan, byNumber } = await fixture(t);
  await batch(async () => {
    // Bot PR #2468 was opened by the development of Issue #77.
    await task('dev-77', { kind: 'development.issue', number: 77, status: 'pr_opened', created: 1000, updated: 1013 });
    await seed(store, "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id) VALUES('r1',2468,'PR_1','99','r1','bot/77',?,'dev-77')", 'a'.repeat(40));
    // Twelve tasks of the PR (pr-6 updated with dev-77), and a task for the PR that is not its own work.
    for (let i = 0; i < 12; i++) {
      const kind = ['development.pr', 'review.pr', 'task.request'][i % 3];
      await task(`pr-${i}`, { kind, number: 2468, status: 'completed', created: 1001 + i, updated: 1001 + i * 2,
        input: kind === 'task.request' ? { generic: true, target: { type: 'pr', number: 2468 } } : {} });
    }
    await task('pr-issue-request', { number: 2468, status: 'completed', created: 1030, input: { generic: true, target: { type: 'issue', number: 2468 } } });
    await task('other-repository', { repo: 'r2', kind: 'development.pr', number: 2468, status: 'completed', created: 1031 });
    // An active development of Issue #77, read by the second statement.
    await task('dev-77-again', { kind: 'development.issue', number: 77, status: 'running', created: 1032 });
    // A source task without a number, as a schedule's task.request would be.
    await task('scheduled', { status: 'pr_opened', created: 1033, updated: 1040, input: { request: 'Check the nightly build.' } });
  });
  const verified = { number: 2468, headSha: 'a'.repeat(40), owned: { source_task_id: 'dev-77' } };
  const { result, calls } = await pgStatements(store, () => inspectLocalBotPrTasks(store, 'r1', verified, 77, 'thread', Date.parse('2026-11-25T00:00:00Z'), 7_200_000, false, undefined));
  assert.equal(result.lastPrTask.id, 'pr-11');
  assert.equal(result.hasActiveExecutingTask, true, 'the running development of the root Issue counts');

  const prTasks = calls.find(({ statement }) => /\bOR id=\$\d+\)/.test(statement));
  assert.ok(prTasks, calls.map(({ statement }) => statement).join('\n'));
  // The statement this replaced: the same rows in the same order, for a source task among the newest ten (dev-77), one
  // outside them (dev-77 when older), one that is also a task of the PR (counted once), one without a number, and none.
  const legacy = source => store.pg.sql`SELECT id FROM tasks WHERE repository_id='r1' AND (
       (object_number=2468 AND (kind LIKE '%.pr' OR (kind='task.request' AND input #>> '{target,type}'='pr')))
       OR id=${source}
     ) ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT 10`;
  const rows = source => store.pg.sql.unsafe(prTasks.statement, prTasks.parameters.map((value, index) => index === 2 ? source : value));
  const compare = async source => assert.deepEqual(ids(await rows(source)), ids(await legacy(source)), source);
  assert.deepEqual(ids(await store.pg.sql.unsafe(prTasks.statement, prTasks.parameters)),
    ['pr-11', 'pr-10', 'pr-9', 'pr-8', 'pr-7', 'pr-6', 'dev-77', 'pr-5', 'pr-4', 'pr-3']);
  for (const source of ['dev-77', 'pr-4', 'scheduled', '']) await compare(source);
  await store.pg.sql`UPDATE tasks SET updated_at=created_at WHERE id='dev-77'`;
  await compare('dev-77');

  // The PR's tasks by its number, the source task by its id.
  const prPlan = await plan(prTasks.statement);
  assert.match(prPlan, objectIndex, prPlan);
  assert.match(prPlan, /Bitmap Index Scan on tasks_pkey[^\n]*\n\s+Index Cond: \(id = \$\d+\)/, prPlan);
  assert.doesNotMatch(prPlan, repositoryWalk, prPlan);
  // The root Issue's active developments: by number as well.
  const issueActive = byNumber(calls.map(({ statement }) => statement)).filter(statement => statement !== prTasks.statement);
  assert.equal(issueActive.length, 1);
  const issuePlan = await plan(issueActive[0]);
  assert.match(issuePlan, objectIndex, issuePlan);
});

test('dispatch context, follow-ups and development offers read an object’s tasks by its number', async t => {
  const { store, batch, task, plan, byNumber } = await fixture(t);
  await batch(async () => {
    // Issue #77 with its bot PR #2468; ten tasks between them for the related list (eight shown), two at the same time.
    await task('dev-77', { kind: 'development.issue', number: 77, status: 'pr_opened', created: 1000 });
    await seed(store, "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id) VALUES('r1',2468,'PR_1','99','r1','bot/77',?,'dev-77')", 'a'.repeat(40));
    await task('review-77', { kind: 'review.issue', number: 77, status: 'succeeded', created: 1001, input: { issue: { title: 'Old', body: '', user: { id: 5, login: 'maria' } } } });
    await task('request-77', { number: 77, status: 'queued', created: 1002, input: { generic: true, target: { type: 'issue', number: 77 }, issue: { title: 'New', body: '', user: { id: 6, login: 'ines' } } } });
    await task('release-77', { kind: 'release.notes', number: 77, status: 'completed', created: 1003 });
    for (let i = 0; i < 6; i++) await task(`pr-${i}`, { kind: i % 2 ? 'review.pr' : 'development.pr', number: 2468, status: i === 4 ? 'running' : 'completed', created: 1004 + Math.min(i, 4) });
    await task('other-repository', { repo: 'r2', kind: 'development.pr', number: 2468, status: 'running', created: 1020 });
  });
  await seed(store, `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,merge,state,created_at)
    VALUES('e77','r1','r1:e77','issue.updated','github','issue',77,'','{}','[]',?,'pending',?)`, JSON.stringify({ kinds: ['development.issue', 'review.issue'] }), new Date().toISOString());
  const issueEvent = await readDispatchEvent(store, 'e77');
  const { result: context, seen: dispatch } = await pgStatements(store, () => dispatchContext(store, issueEvent));
  // Related: the newest eight of both objects without release work, ties by id, as the statement this replaced.
  const legacyRelated = ids(await store.pg.sql`SELECT id FROM tasks WHERE repository_id='r1' AND object_number IN (77,2468)
    AND kind NOT IN ('release.observe','release.notes','actions.failures') ORDER BY created_at DESC,id DESC LIMIT 8`);
  assert.deepEqual(ids(context.related), legacyRelated);
  assert.deepEqual(ids(context.related), ['pr-5', 'pr-4', 'pr-3', 'pr-2', 'pr-1', 'pr-0', 'request-77', 'review-77']);
  // Continuations: the Issue's queued request and its bot PR's running development.
  assert.deepEqual(context.continuations.map(option => option.task_id).sort(), ['pr-4', 'request-77']);

  // objectFacts and followupTarget read the tasks by (repository_id, object_number) as well.
  const { result: facts, seen: followups } = await pgStatements(store, async () => [
    await objectFacts(store, 'r1', { type: 'issue', number: 77 }),
    await followupTarget(store, { repository_id: 'r1' }, {}, {}, { issue_url: 'https://github.com/o/r1/issues/77' }),
  ]);
  assert.equal(facts[0].author, 'ines', 'the newest task’s copy of the Issue');
  assert.equal(facts[1].id, 'request-77');
  assert.equal(byNumber(followups).length, 2, followups.join('\n'));

  const { seen: webhook } = await pgStatements(store, () => queueWebhook(store, 'r1', 'issues', { action: 'opened', sender: { type: 'User', login: 'maria', id: 5 },
    issue: { number: 77, state: 'open', title: 'Crash', body: 'It crashes.', user: { login: 'maria', id: 5 }, assignees: [] } }, 'delivery-77'));

  const reads = byNumber([...dispatch, ...followups, ...webhook]);
  // related, the Issue's continuations, its bot PR's developments, the follow-ups and the development offer.
  assert.ok(reads.length >= 6, reads.join('\n'));
  for (const statement of reads) {
    const text = await plan(statement);
    assert.match(text, objectIndex, `${statement}\n${text}`);
    assert.doesNotMatch(text, repositoryWalk, `${statement}\n${text}`);
  }
});

test('boardIssueDetail and boardPrDetail read an object’s tasks in PostgreSQL through tasks_object', async t => {
  const { store, batch, at, task } = await fixture(t);
  await batch(async () => {
    await seed(store, "INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen) VALUES('r1','issue',4277,'Issue 4277','open',NULL,?)", at(1000));
    await seed(store, "INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen) VALUES('r1','pr',4288,'PR 4288','open',0,?)", at(1001));
    await seed(store, "INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen) VALUES('r1','pr',4289,'Bot PR 4289','open',0,?)", at(1002));
    await task('issue-4277-t1', { kind: 'review.issue', number: 4277, created: 1002 });
    await task('issue-4277-dev', { kind: 'development.issue', number: 4277, status: 'retry_wait', created: 1003, updated: 1010 });
    await task('pr-4288-t1', { kind: 'review.pr', number: 4288, created: 1003 });
    await task('pr-4289-rev', { kind: 'review.pr', number: 4289, created: 1004, updated: 1005 });
  });
  await seed(store,
    "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('r1',4289,'PR_4289','99','r1','bot/issue-4277',?,'issue-4277-dev',0)",
    'b'.repeat(40));
  const admin = { id: 'admin', role: 'super_admin', repositories: [] };
  const { result: [issueRes, prRes], seen } = await pgStatements(store, async () => [
    await boardIssueDetail(store, admin, 'r1', 4277), await boardPrDetail(store, admin, 'r1', 4288)]);
  const { result: botPrRes, seen: botPrSeen } = await pgStatements(store, () => boardPrDetail(store, admin, 'r1', 4289));
  assert.equal(issueRes.tasks_total, 2);
  assert.equal(prRes.tasks_total, 1);
  assert.equal(botPrRes.tasks_total, 2);
  assert.deepEqual(botPrRes.tasks.map(row => row.id), ['issue-4277-dev', 'pr-4289-rev']);
  assert.equal(botPrRes.pr.status, 'revising');

  const reads = [...seen, ...botPrSeen].filter(sql => /\bFROM tasks t\b/.test(sql) && /\bobject_number\s*=\s*\$/.test(sql));
  assert.equal(reads.length, 6, `expected count and list queries for the Issue, PR and bot PR details\n${[...seen, ...botPrSeen].join('\n')}`);
  await store.pg.sql`ANALYZE tasks`;
  for (const sql of reads) {
    const planText = await pgPlan(store, sql);
    assert.match(planText, /Index (Only )?Scan (Backward )?using tasks_object on tasks/, `${sql}\n${planText}`);
    assert.doesNotMatch(planText, /Seq Scan on tasks/, `${sql}\n${planText}`);
  }

  // The bot PR's source task is read by its primary key.
  const pkReads = botPrSeen.filter(sql => /\bFROM tasks\b/.test(sql) && /\bWHERE id\s*=\s*\$/.test(sql));
  assert.ok(pkReads.length >= 1, `expected a primary key lookup for the bot PR's source_task_id\n${botPrSeen.join('\n')}`);
  for (const sql of pkReads) {
    const planText = await pgPlan(store, sql);
    assert.match(planText, /Index (Only )?Scan using tasks_pkey on tasks/, `${sql}\n${planText}`);
    assert.doesNotMatch(planText, /Seq Scan on tasks/, `${sql}\n${planText}`);
  }
});
