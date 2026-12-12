import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, pgPlan, pgStatements, seed } from '../../../fixtures/store.mjs';
import { botPrWakeRevisionFacts } from '../../../../dist/review/bot-pr-wake.js';

// Production (#1353): botPrWakeRevisionFacts built the revision facts of every check failure, conflict and patrol with
// one statement whose `(e.object_number=? OR t.object_number=?)` spanned two tables, so the only plan nested every task
// of the repository with every event of the repository: 3.5 s per call on 5k tasks and 13k events, called twice per wake
// event. The two halves of the OR are index-driven: the PR's wake events lead to their tasks, and the PR's own tasks
// lead to their linked wake events. The reads are PostgreSQL's (design/postgresql W11d).
const at = i => new Date(Date.parse('2026-11-24T00:00:00Z') + i * 1000).toISOString();

async function fixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('r1','o/r1','o','a')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('r2','o/r2','o','a')");
  const sql = store.pg.sql, events = [], tasks = [], links = [];
  const event = (id, repository, type, objectType, number, created, facts = {}) => events.push({ id, repository_id: repository, event_key: `${repository}:${id}`, type,
    source: 'github', object_type: objectType, object_number: number, summary: '', facts: JSON.stringify(facts), options: '[]', state: 'decided',
    thread_key: `${repository}:${objectType}:${number}`, created_at: created });
  const task = (id, repository, kind, number, created) => tasks.push({ id, repository_id: repository, kind, status: 'pr_opened', summary: 's', object_number: number,
    created_at: created, updated_at: created });
  const link = (taskId, eventId, created) => links.push({ task_id: taskId, event_id: eventId, relation: 'wake', created_at: created });
  // Written in one statement each, then the planner's statistics, as a database with history has them.
  const write = async () => {
    for (const [table, rows] of [['tasks', tasks], ['dispatch_events', events], ['task_events', links]]) {
      for (let i = 0; i < rows.length; i += 1000) await sql`INSERT INTO ${sql(table)} ${sql(rows.slice(i, i + 1000))}`;
      rows.length = 0;
    }
    await sql`ANALYZE tasks, dispatch_events, task_events`;
  };
  return { store, sql, event, task, link, write };
}

test('bot PR wake facts read the PR’s own events and tasks, never the repository board and event lists', async t => {
  const { store, sql, event, task, link, write } = await fixture(t);
  // A production-sized repository before v0.4.14: thousands of unrelated tasks (some only reviewed) and events.
  for (let i = 0; i < 2500; i++) task(`noise-task-${i}`, 'r1', 'review.pr', i % 200 + 1, at(i));
  for (let i = 0; i < 2500; i++) event(`noise-event-${i}`, 'r1', 'issue_comment.created', 'issue', i % 200 + 1, at(i));
  for (let i = 0; i < 2500; i++) link(`noise-task-${i}`, `noise-event-${i}`, at(i));
  for (let i = 0; i < 200; i++) event(`other-pr-wake-${i}`, 'r1', 'pull_request.checks_failed', 'pr', 3000 + i, at(2500 + i));
  // The PR's wake event reaches a task that is numbered for its root Issue: the event branch alone selects it.
  event('wake-conflict', 'r1', 'pull_request.conflicted', 'pr', 2468, at(5000));
  task('task-event-only', 'r1', 'task.request', 2000, at(5001));
  link('task-event-only', 'wake-conflict', at(5002));
  // A task numbered for the PR is selected by the task branch even when its linked wake event is another PR's.
  task('task-number-only', 'r1', 'development.pr', 2468, at(5003));
  link('task-number-only', 'other-pr-wake-0', at(5004));
  // Both branches select the PR's own task, which must appear once and group both wake types into one round.
  task('task-overlap', 'r1', 'development.pr', 2468, at(5005));
  event('wake-patrol', 'r1', 'pull_request.patrol', 'pr', 2468, at(5006));
  link('task-overlap', 'wake-conflict', at(5007));
  link('task-overlap', 'wake-patrol', at(5008));
  // Not a wake type: the task branch must not match every event of the PR.
  task('task-issue-only', 'r1', 'review.pr', 2468, at(5009));
  event('issue-update', 'r1', 'issue.updated', 'issue', 2468, at(5010));
  link('task-issue-only', 'issue-update', at(5011));
  // Wake events and tasks of another repository never match.
  event('r2-wake', 'r2', 'pull_request.conflicted', 'pr', 2468, at(5012));
  task('r2-task', 'r2', 'development.pr', 2468, at(5013));
  link('r2-task', 'r2-wake', at(5014));
  await write();

  const { result: facts, calls } = await pgStatements(store, () => botPrWakeRevisionFacts(store, 'r1', 2468));
  // The statement the production path runs, not a copy of it, is the one under test.
  const rows = calls.find(({ statement }) => /FROM tasks t WHERE t\.repository_id=\$1 AND t\.id IN \(/.test(statement));
  assert.ok(rows, calls.map(({ statement }) => statement).join('\n'));
  const ids = result => result.map(row => row.id);
  assert.deepEqual(ids(await sql.unsafe(rows.statement, rows.parameters)), ['task-event-only', 'task-number-only', 'task-overlap'],
    'the event branch, the task branch and their overlap (once) in created_at order');
  // The statement this replaced returns the same rows for the same shapes.
  const legacy = `SELECT DISTINCT t.id, t.created_at FROM tasks t JOIN task_events te ON te.task_id=t.id JOIN dispatch_events e ON e.id=te.event_id
    WHERE t.repository_id=$1 AND e.repository_id=$1
      AND e.type IN ('pull_request.checks_failed','pull_request.conflicted','pull_request.patrol')
      AND (e.object_number=$2 OR t.object_number=$2)
    ORDER BY t.created_at ASC, t.id ASC`;
  assert.deepEqual(ids(await sql.unsafe(rows.statement, rows.parameters)), ids(await sql.unsafe(legacy, ['r1', 2468])));
  // The number-only task row is selected by the OR, as before, but its wake links belong to another PR, so it adds no
  // round: the facts only ever counted the PR's own wake events.
  assert.deepEqual(facts.rounds.map(round => [round.task_id, round.triggers.join(',')]), [
    ['task-event-only', 'pull_request.conflicted'],
    ['task-overlap', 'pull_request.conflicted,pull_request.patrol'],
  ], 'one round per task, both wake types of the overlapping task grouped');
  assert.equal(facts.for_conflicts, 2);
  assert.equal(facts.for_checks_failed, 0);
  assert.equal(facts.for_patrol, 1);

  // The PR's events through their object index and the PR's tasks through theirs, both by number; the links by event and
  // by task. Nothing reads the repository's events or tasks by repository alone.
  const plan = await pgPlan(store, rows.statement);
  assert.match(plan, /Index (?:Only )?Scan using dispatch_events_object on dispatch_events e\b[^\n]*\n\s+Index Cond: \(\(repository_id = \$\d+\) AND \(object_type = 'pr'::text\) AND \(object_number = \$\d+\)\)/, plan);
  assert.match(plan, /Index (?:Only )?Scan using tasks_object on tasks s\b[^\n]*\n\s+Index Cond: \(\(repository_id = \$\d+\) AND \(object_number = \$\d+\)\)/, plan);
  assert.match(plan, /using task_events_event on task_events/, plan);
  assert.match(plan, /using task_events_pkey on task_events/, plan);
  assert.doesNotMatch(plan, /Index Cond: \(repository_id = \$\d+\)/, plan);
  // The statement this replaced can only test its OR once a task and an event are joined: no index takes the PR's number.
  const legacyPlan = await pgPlan(store, legacy);
  assert.match(legacyPlan, /Filter: \(\(e\.object_number = \$2\) OR \(t\.object_number = \$2\)\)/, legacyPlan);
  assert.match(legacyPlan, /Index Cond: \(repository_id = \$1\)/, legacyPlan);
  assert.doesNotMatch(legacyPlan, /Index Cond: [^\n]*object_number/, legacyPlan);
});

// Production (#1401): the wake facts read the human comments on a bot PR and its Issue with `repository_id=? AND
// object_number IN (…)`, which without the object type read every event of the repository, about 40 KB each.
test('bot PR wake facts read the comments on the PR and its Issue through the object index', async t => {
  const { store, event, write } = await fixture(t);
  const comment = (id, body) => ({ comment: { id, author: 'maria', body, url: null }, trigger: { actor_type: 'User', actor_id: 5 } });
  // Bot PR #2468 was opened for Issue #77.
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at) VALUES('dev-77','r1','development.issue','pr_opened','s',77,?,?)", at(0), at(0));
  await seed(store, "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id) VALUES('r1',2468,'PR_1','99','r1','bot/77',?,'dev-77')", 'a'.repeat(40));
  for (let i = 0; i < 2500; i++) event(`noise-${i}`, 'r1', i % 2 ? 'issue.updated' : 'pull_request.updated', i % 2 ? 'issue' : 'pr', 1000 + i % 200, at(i + 1), comment(i, 'another discussion'));
  event('on-pr', 'r1', 'pull_request.updated', 'pr', 2468, at(3000), comment(9001, 'Please also cover the empty list.'));
  event('on-issue', 'r1', 'issue.mention', 'issue', 77, at(3001), comment(9002, 'The CLI needs the same fix.'));
  await write();

  const { result: facts, seen } = await pgStatements(store, () => botPrWakeRevisionFacts(store, 'r1', 2468));
  assert.deepEqual(facts.new_human_comments.map(c => c.body_excerpt), ['Please also cover the empty list.', 'The CLI needs the same fix.']);
  const statement = seen.find(text => /FROM dispatch_events\s+WHERE repository_id=\$1 AND object_type IN \('pr','issue'\)/.test(text));
  assert.ok(statement, seen.join('\n'));
  const plan = await pgPlan(store, statement);
  assert.match(plan, /(?:using|Bitmap Index Scan on) dispatch_events_object\b/, plan);
  assert.match(plan, /Index Cond: \(\(repository_id = \$\d+\) AND \(object_type = ANY \('\{pr,issue\}'::text\[\]\)\) AND \(object_number = ANY/, plan);
  assert.doesNotMatch(plan, /dispatch_events_repository/, plan);
});
