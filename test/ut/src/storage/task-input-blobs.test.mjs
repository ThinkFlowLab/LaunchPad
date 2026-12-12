import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { blobValue, runSnapshot, storedInput, taskInput } from '../../../../dist/storage/payloads.js';
import { objectFacts } from '../../../../dist/tasks/followups.js';
import { scheduledIssueWrite } from '../../../../dist/tasks/schedule-write.js';
import { softwareRequest, workflowChanges } from '../../../../dist/tasks/pull-request.js';
import { executionBaseline } from '../../../../dist/agent/common.js';
import { publicationScope } from '../../../../dist/github/publisher.js';
import { reviewWaitSatisfied } from '../../../../dist/tasks/priority.js';
import { createMutationTracker, createProjectConsolidationExecutor } from '../../../../dist/memory/consolidation-tools.js';
import { buildDeliveryContext, buildDeliveryHandoff } from '../../../../dist/tasks/delivery-context.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { beginRun, traceSource } from '../../../../dist/tasks/trace.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

// #1403, phase 3b: every top-level value of a task's input over 2 KiB is a blob. taskInput() reads them back; the file
// lists and context files stay references for blobValue; the fields SQL and store-less readers read stay next to the
// reference. Production (last 7 days): the copies of the webhook payload (object, pull_request, issue, review, bot_pr,
// comment, repository) are most of what remains inline after phase 3a.
const key = Buffer.alloc(32, 6);
const long = label => label + ':' + 'x'.repeat(3000);
const pr = (number, extra = {}) => ({ number, title: 'Fix the parser', state: 'open', draft: false, merged: false, html_url: `https://github.com/o/r/pull/${number}`,
  head: { ref: 'bot/issue-7', sha: 'a'.repeat(40), repo: { full_name: 'o/r' } }, body: long('body'), user: { id: 9, login: 'person' }, ...extra });
const input = () => ({
  generic: true, intent: 'development', delivery: 'pull_request', round: 2, wait_for_review: 'review-task', branch: 'bot/issue-7',
  request: long('Please fix the parser'), target: { type: 'pr', number: 12, ref: 'b'.repeat(40) },
  object: pr(12), pull_request: pr(12), bot_pr: pr(12), pr: pr(12), repository: { full_name: 'o/r', description: long('repo') },
  comment: { id: 5, body: long('comment'), user: { id: 9 } }, merged_updates: Array.from({ length: 30 }, (_, i) => ({ id: i, body: 'update '.repeat(20) })),
  contract: { goal: long('goal'), endpoint: 'reviewable_pull_request', source: { type: 'schedule', file_issues: true } },
  previous_result: { summary: long('summary'), finished_at: '2026-12-01T10:00:00.000Z' }, previous_delivery: { body: long('delivery'), finished_at: '2026-12-01T09:00:00.000Z' },
  recovery: { source_workspace_id: 'w'.repeat(48), notes: long('recovery') }, integration: { state: 'applied', source_workspace_id: 'v'.repeat(48), conflicts: [long('conflict')] },
  revision: { source: 'request', requests: [long('request')] }, snapshot_sha: 'c'.repeat(40),
  files: Array.from({ length: 60 }, (_, i) => ({ filename: i ? `src/f${i}.ts` : '.github/workflows/ci.yml', status: 'modified' })), context_files: { 'object.json': long('object') },
});
async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'task-input-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = await openStore(join(directory, 'control.sqlite'), key); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  await seed(store, "INSERT INTO repositories VALUES('101','o/r','10','a')");
  return store;
}
// Every path the SQL readers in src read inside tasks.input, as they read it.
const sqlPaths = ['$.target.type', '$.target.number', '$.target.ref', '$.intent', '$.delivery', '$.round', '$.wait_for_review', '$.branch', '$.contract.endpoint',
  '$.recovery.source_workspace_id', '$.integration.source_workspace_id', '$.previous_result.finished_at', '$.previous_delivery.finished_at', '$.pr.head.ref',
  '$.bot_pr.number', '$.bot_pr.head.ref', '$.bot_pr.head.sha', '$.bot_pr.title', '$.bot_pr.state', '$.bot_pr.draft', '$.bot_pr.merged', '$.bot_pr.html_url',
  '$.object.head.ref', '$.object.head.sha', '$.object.title', '$.object.state', '$.object.draft', '$.object.merged', '$.object.html_url'];
const sqlView = (store, id) => copyGet(store, `SELECT ${sqlPaths.map((path, i) => `json_extract(input,'${path}') AS p${i}`).join(',')} FROM tasks WHERE id=?`, id);
// What the readers without a store read, from the row as stored.
const storeless = row => [scheduledIssueWrite(row), softwareRequest(row), executionBaseline(row), publicationScope(row)];

test('values over 2 KiB are blobs with the fields SQL reads beside them, and taskInput reads them back', async t => {
  const store = await fixture(t), value = input(), text = await storedInput(store, value, '101'), stored = JSON.parse(text);
  for (const name of ['request', 'object', 'pull_request', 'bot_pr', 'pr', 'repository', 'comment', 'merged_updates', 'contract', 'previous_result', 'previous_delivery', 'recovery', 'integration', 'revision', 'files', 'context_files'])
    assert.match(String(stored[name]?.$blob), /^[a-f0-9]{64}$/, name);
  for (const name of ['generic', 'intent', 'delivery', 'round', 'wait_for_review', 'branch', 'target', 'snapshot_sha']) assert.deepEqual(stored[name], value[name], name);
  assert.ok(text.length < 4096, `${text.length} bytes stay in the row`);
  assert.equal(await storedInput(store, stored, '101'), text, 'storing a stored input again changes nothing');
  // Read back: every value except the file lists and context files, which stay references for blobValue.
  const read = taskInput(store, text);
  assert.deepEqual({ ...read, files: undefined, context_files: undefined }, { ...value, files: undefined, context_files: undefined });
  assert.ok(read.files.$blob && read.context_files.$blob);
  assert.deepEqual([blobValue(store, read.files), blobValue(store, read.context_files)], [value.files, value.context_files]);
  assert.deepEqual(taskInput(store, ''), {}); assert.deepEqual(taskInput(store, null), {});
  // SQL and the readers without a store read the same from the stored row as from the whole one.
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('whole','101','task.request','queued','Fixture',?),('stored','101','task.request','queued','Fixture',?)", JSON.stringify(value), text);
  assert.deepEqual(Object.values(sqlView(store, 'stored')), Object.values(sqlView(store, 'whole')));
  const whole = copyGet(store, "SELECT * FROM tasks WHERE id='whole'"), kept = copyGet(store, "SELECT * FROM tasks WHERE id='stored'");
  assert.deepEqual(storeless({ ...kept, id: 't' }), storeless({ ...whole, id: 't' }));
  assert.deepEqual(storeless({ ...whole, id: 't' }), ['allow', true, 'c'.repeat(40), 't:round:2']);
  // With a store the changed files are read too: the workflow file is in the list kept as a blob.
  assert.equal(await workflowChanges({ ...kept, input: JSON.stringify({ ...JSON.parse(kept.input), workflow_changes: undefined }) }, store), true);
});

test('project task contract reads large values from blob-backed input', async t => {
  const store = await fixture(t), value = input();
  const { files, context_files, ...contractInput } = value;
  const stored = await storedInput(store, contractInput, '101');
  assert.ok(JSON.parse(stored).request.$blob && JSON.parse(stored).comment.$blob);
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','101','task.request','queued','Fixture',?)", stored);
  const execute = createProjectConsolidationExecutor({
    store, repositoryId: '101', runId: 'fixture', guard: async () => {}, mutations: createMutationTracker(),
  });
  const read = await execute('read_project_task', { task_id: 't', section: 'contract' });
  assert.deepEqual(read.input, contractInput);
});

test('delivery context and handoff read the same fallbacks with inline and blob-backed input', async t => {
  const store = await fixture(t);
  const candidate = { artifacts: [], claims: {} };
  const task = { id: 't', repository_id: '101', kind: 'task.request', object_number: 12 };
  const value = { request: long('goal'), delivery: 'pull_request', target: { type: 'pr', number: 12 },
    bot_pr: pr(12, { base: { ref: 'release/next' } }), object: pr(12) };
  const whole = { ...task, input: JSON.stringify(value) };
  const kept = { ...task, input: await storedInput(store, value, '101') };
  const stored = JSON.parse(kept.input);
  assert.ok(stored.bot_pr.$blob);
  assert.equal(stored.bot_pr.base, undefined);
  const context = await buildDeliveryContext(store, whole), handoff = await buildDeliveryHandoff(store, whole, candidate);
  assert.equal(context.base_branch, 'release/next');
  assert.match(context.pr_base_semantics, /release\/next/);
  assert.equal(context.goal, value.request);
  assert.equal(handoff.goal, value.request);
  assert.deepEqual(await buildDeliveryContext(store, kept), context);
  assert.deepEqual(await buildDeliveryHandoff(store, kept, candidate), handoff);

  const authorFallback = { ...value, bot_pr: undefined, target_meta: { type: 'pr', number: 12, bot_actor_id: 9, details: long('target') } };
  const authorTask = { ...task, input: await storedInput(store, authorFallback, '101') };
  assert.ok(JSON.parse(authorTask.input).object.$blob && JSON.parse(authorTask.input).target_meta.$blob);
  assert.equal((await buildDeliveryContext(store, authorTask)).bot_pull_request, true);
  assert.equal((await buildDeliveryHandoff(store, authorTask, candidate)).bot_pull_request, true);
});

test('review readiness reads the inline dependency without opening input blobs', async t => {
  const store = await fixture(t), stored = await storedInput(store, { wait_for_review: 'review-task', request: long('goal') }, '101');
  const read = t.mock.method(store.trajectories, 'getBlob');
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('review-task','101','review.pr','queued','Fixture','{}'),('waiting','101','task.request','queued','Fixture',?)", stored);
  // The scheduler's rule (queueEligible, roleBoard) reads the dependency PostgreSQL keeps beside the input (wait_for_task_id).
  const satisfied = async () => (await store.pg.sql`SELECT ${reviewWaitSatisfied(store.pg.sql)} AS ok FROM tasks t WHERE t.id='waiting'`)[0].ok;
  assert.equal(await satisfied(), false);
  await seed(store, "UPDATE tasks SET status='succeeded' WHERE id='review-task'");
  assert.equal(await satisfied(), true);
  assert.equal(read.mock.callCount(), 0);
});

test('run context trace resolves both copies of recovery from the captured input', async t => {
  const store = await fixture(t), recovery = input().recovery;
  const stored = await storedInput(store, { recovery }, '101');
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','101','task.request','running','Fixture',?)", stored);
  await new TaskRecords(store).contract('t', { goal: 'Recover work', scope: [], criteria: [], endpoint: 'pull_request', source: 'request' });
  const run = await beginRun(store, { id: 't' }, 'execution', {});
  const snapshot = (await store.pg.sql`SELECT context_snapshot FROM task_runs WHERE id=${run.id}`)[0].context_snapshot;
  const captured = JSON.parse(await runSnapshot(store, snapshot)).data;
  assert.equal(captured.recovery.$blob, JSON.parse(stored).recovery.$blob);
  assert.deepEqual(captured.recovery, captured.input.recovery);
  const restored = (await traceSource(store, 't', `task_runs:${run.id}:context`)).data;
  assert.deepEqual(restored.input.recovery, recovery);
  assert.deepEqual(restored.recovery, recovery);
});

test('objectFacts reads the authors of an object from inputs that keep it as a blob', async t => {
  const store = await fixture(t), value = input();
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,created_at) VALUES('whole','101','task.request','queued','Fixture',?,12,'2026-12-01T00:00:00Z')", JSON.stringify(value));
  const whole = await objectFacts(store, '101', { type: 'pull_request', number: 12 });
  await seed(store, "UPDATE tasks SET input=? WHERE id='whole'", await storedInput(store, value, '101'));
  assert.deepEqual(await objectFacts(store, '101', { type: 'pull_request', number: 12 }), whole);
  assert.match(JSON.stringify(whole), /Fix the parser/);
});
