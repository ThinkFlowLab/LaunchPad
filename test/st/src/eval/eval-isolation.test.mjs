// Guards the benchmark answer-isolation boundary at the HTTP surface (src/eval/api.ts).
//
// The `expected` payload of an eval task is benchmark-private: any list or set read must never
// carry it — not at the top level and not nested inside another field — and GET /api/eval/tasks/:id
// is the only read that returns it. A future endpoint, summary field or refactor can break that
// promise silently, so these tests pin the whole response surface instead of relying on review
// memory. Write echoes (POST create/import, PATCH) return the payload the caller just supplied,
// so they are not leak surfaces; the retirement echo is derived from the stored row and therefore
// is walked like a read. Design background: docs/design/evaluation-and-rsi.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { evalApi } from '../../../../dist/eval/api.js';
import { HttpError } from '../../../../dist/core/security.js';

const superAdmin = { id: 'admin', role: 'super_admin', repositories: [] };

// The exact key set of an eval task summary (src/eval/storage.ts EvalTaskSummary). This snapshot is
// deliberate friction: a change that wants a new field in the list summary must update it here on
// purpose and prove the new field never carries (or nests) the benchmark-private expected payload.
const SUMMARY_KEYS = ['context', 'created_at', 'created_by', 'id', 'prompt', 'repository_id', 'set_id', 'source', 'source_ref', 'split', 'status', 'tags', 'title'];
// The task detail is exactly one summary plus the benchmark-private expected payload, nothing else.
const DETAIL_KEYS = ['context', 'created_at', 'created_by', 'expected', 'id', 'prompt', 'repository_id', 'set_id', 'source', 'source_ref', 'split', 'status', 'tags', 'title'];

async function seedRepository(store, id = 'repo-1') {
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES(?,?,?,'1','{}',?)", 'acct-1', 'acct', 'github_app', new Date().toISOString());
  await seed(store, 'INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', id, 'owner/' + id, 'owner-1', 'acct-1');
  return id;
}

async function seedBank(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-isolation-'));
  const store = await fixtureStore(join(directory, 'control.sqlite'), randomBytes(32));
  // After hooks run in registration order: close the store before removing its directory, so the
  // cleanup also works on platforms that refuse to delete open files (Windows).
  t.after(() => store.close());
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repositoryId = await seedRepository(store);
  const set = await callApi(store, 'POST', '/api/eval/sets', { repository_id: repositoryId, name: 'Isolation bank' });
  return { store, repositoryId, setId: set.id };
}

// Drive the real HTTP routing layer in-process: every request goes through evalApi exactly as
// src/server.ts dispatches it, so the tests see the responses clients actually receive. evalApi is
// async since the run engine joined it (run start executes the run inside its request), so every
// caller awaits it.
function callApi(store, method, path, input = {}) {
  return evalApi(store, superAdmin, method, new URL('http://control-plane.test' + path), input);
}

async function httpError(store, method, path, input = {}) {
  try {
    await callApi(store, method, path, input);
  } catch (error) {
    assert.ok(error instanceof HttpError, `${method} ${path} threw ${error?.constructor?.name} instead of an HttpError: ${error?.message}`);
    return error;
  }
  assert.fail(`${method} ${path} was expected to be rejected but succeeded`);
}

function assertEvalConflict(error, method, path) {
  assert.equal(error.status, 409, `${method} ${path} must be rejected with 409 when the same normalized prompt already occupies another split, got status ${error.status}`);
  assert.equal(error.code, 'eval_task_exists', `${method} ${path} must report eval_task_exists so clients can explain the cross-split conflict, got code ${error.code}`);
}

// Recursively walks a whole JSON response: a leak could hide in any nested object, not just at the
// top level, so a flat top-level check would not be enough.
function assertNoExpectedKey(payload, surface) {
  const walk = (value, path) => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}[${index}]`));
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      assert.notEqual(key, 'expected', `${surface} leaked a key named "expected" at ${path || '(root)'}: only GET /api/eval/tasks/:id may return the benchmark-private expected payload`);
      walk(child, path ? `${path}.${key}` : key);
    }
  };
  walk(payload, '');
}

test('no eval read surface ever carries the benchmark-private expected payload (response-surface matrix)', async t => {
  const { store, repositoryId, setId } = await seedBank(t);

  // One active task per split plus one retired row, so every split/status filter combination has
  // real data to walk. Each expected payload deliberately nests an object with its own "expected"
  // key: if a refactor ever inlines a task detail (or a raw row) into a list response, the walk
  // catches the leak even though it does not sit at the top level.
  for (const [split, title, prompt, expected] of [
    ['train', 'Warm up the router', 'Route the incident to the on-call owner', { verdict: 'complete', grader: { expected: 'the router paged exactly once' } }],
    ['validation', 'Restore the flaky check', 'Reproduce and fix the flaky release check', { verdict: 'complete', grader: { expected: 'the check passes ten runs in a row' } }],
    ['test', 'Ship the schema migration', 'Write and verify the online schema migration', { verdict: 'complete', grader: { expected: 'no long locks on the tasks table' } }],
  ]) {
    await callApi(store, 'POST', `/api/eval/sets/${setId}/tasks`, { split, title, prompt, expected });
  }
  const retiree = await callApi(store, 'POST', `/api/eval/sets/${setId}/tasks`, { split: 'train', title: 'Legacy prompt', prompt: 'Retire the legacy golden prompt', expected: { verdict: 'complete' } });
  await callApi(store, 'POST', `/api/eval/tasks/${retiree.id}/retire`);

  const set = await callApi(store, 'GET', `/api/eval/sets/${setId}`);
  assert.deepEqual(set.task_counts, { train: 1, validation: 1, test: 1 }, 'set task_counts must stay active-only: the retired row drops out of its split count');
  assertNoExpectedKey(set, `GET /api/eval/sets/${setId}`);

  // [path, total, rows]: totals and row counts prove every surface really returns data, so a walk
  // over an empty response can never pass vacuously.
  const listSurfaces = [
    ['/api/eval/sets', 1, 1],
    [`/api/eval/sets?repository_id=${repositoryId}`, 1, 1],
    [`/api/eval/sets?repository_id=${repositoryId}&limit=1&offset=0`, 1, 1],
    [`/api/eval/sets/${setId}/tasks`, 4, 4],
    [`/api/eval/sets/${setId}/tasks?limit=2&offset=2`, 4, 2],
    [`/api/eval/sets/${setId}/tasks?split=train`, 2, 2],
    [`/api/eval/sets/${setId}/tasks?split=validation`, 1, 1],
    [`/api/eval/sets/${setId}/tasks?split=test`, 1, 1],
    [`/api/eval/sets/${setId}/tasks?status=active`, 3, 3],
    [`/api/eval/sets/${setId}/tasks?status=retired`, 1, 1],
    [`/api/eval/sets/${setId}/tasks?split=train&status=active`, 1, 1],
    [`/api/eval/sets/${setId}/tasks?split=train&status=retired`, 1, 1],
    [`/api/eval/sets/${setId}/tasks?split=validation&status=active`, 1, 1],
  ];
  for (const [path, total, rows] of listSurfaces) {
    const surface = `GET ${path}`;
    const payload = await callApi(store, 'GET', path);
    assert.equal(payload.total, total, `${surface} reports total ${payload.total} instead of ${total}: the isolation matrix must walk real data, a wrong or empty response would pass vacuously`);
    const listed = payload.sets?.length ?? payload.tasks?.length;
    assert.equal(listed, rows, `${surface} returned ${listed} rows instead of ${rows}: the isolation matrix must walk real data, a wrong or empty response would pass vacuously`);
    assertNoExpectedKey(payload, surface);
  }
});

test('GET /api/eval/tasks/:id stays the one read that returns the benchmark-private expected payload', async t => {
  const { store, setId } = await seedBank(t);
  const written = { verdict: 'complete', grader: { expected: 'the router paged exactly once' }, notes: ['verified by hand'] };
  const task = await callApi(store, 'POST', `/api/eval/sets/${setId}/tasks`, { split: 'test', title: 'Warm up the router', prompt: 'Route the incident to the on-call owner', expected: written });

  const detail = await callApi(store, 'GET', `/api/eval/tasks/${task.id}`);
  assert.deepEqual(detail.expected, written, 'GET /api/eval/tasks/:id must return the exact expected payload that was written for the task; the evaluation runner depends on it');
  assert.deepEqual(Object.keys(detail).sort(), DETAIL_KEYS, 'GET /api/eval/tasks/:id must be exactly one task summary plus expected: any extra field is a new benchmark-private leak candidate and needs an explicit decision here');
});

test('one normalized prompt cannot occupy both validation and test, whatever the source or whitespace', async t => {
  const { store, repositoryId, setId } = await seedBank(t);
  // Two history tasks describing the same question with different provenance: the second copy is
  // filed under another source_ref and padded with leading/trailing whitespace and CRLF endings.
  await seed(store, 'INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,?,?,?,?)', 'task-1', repositoryId, 'task.request', 'completed', 'Fix the failing build');
  await seed(store, 'INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,?,?,?,?)', 'task-2', repositoryId, 'task.request', 'completed', 'Fix the failing build');

  await callApi(store, 'POST', '/api/eval/tasks/import', { set_id: setId, split: 'validation', task_id: 'task-1', prompt: 'Fix the failing build', expected: { tests: ['npm run check'] } });

  // The padded copy must normalize to the same prompt: a different source_ref must not buy a
  // second split, otherwise the same question could leak its answer from validation into test.
  assertEvalConflict(await httpError(store, 'POST', '/api/eval/tasks/import', { set_id: setId, split: 'test', task_id: 'task-2', prompt: '  Fix the failing build\r\n' }), 'POST /api/eval/tasks/import');
  // A hand-typed copy (no source_ref at all) is still the same identity.
  assertEvalConflict(await httpError(store, 'POST', `/api/eval/sets/${setId}/tasks`, { split: 'test', title: 'Manual copy', prompt: 'Fix the failing build' }), `POST /api/eval/sets/${setId}/tasks`);

  assert.equal((await callApi(store, 'GET', `/api/eval/sets/${setId}/tasks?split=test`)).total, 0, 'the rejected duplicates must leave no task behind: the test split stays empty for this prompt');
});

test('retirement keeps history readable but drops the task out of every active split count', async t => {
  const { store, setId } = await seedBank(t);
  const written = { verdict: 'complete', grader: { expected: 'zero regressions on the golden suite' } };
  const task = await callApi(store, 'POST', `/api/eval/sets/${setId}/tasks`, { split: 'train', title: 'Golden run', prompt: 'Replay the golden regression suite', expected: written });

  const retired = await callApi(store, 'POST', `/api/eval/tasks/${task.id}/retire`);
  assert.equal(retired.task.status, 'retired', 'retiring a task must flip its status to retired');
  assertNoExpectedKey(retired, `POST /api/eval/tasks/${task.id}/retire (echo derived from the stored row, so it must respect the same isolation as reads)`);

  assert.deepEqual((await callApi(store, 'GET', `/api/eval/sets/${setId}`)).task_counts, { train: 0, validation: 0, test: 0 }, 'a retired task must not count toward any active split count');

  // History is preserved: the one expected-bearing read still works after retirement.
  const detail = await callApi(store, 'GET', `/api/eval/tasks/${task.id}`);
  assert.equal(detail.status, 'retired', 'the retired task stays readable through the detail endpoint');
  assert.deepEqual(detail.expected, written, 'retirement must keep the expected payload intact: history stays verifiable');

  const listed = await callApi(store, 'GET', `/api/eval/sets/${setId}/tasks?status=retired`);
  assert.equal(listed.total, 1, 'the retired task stays listable through the status=retired filter');
  assertNoExpectedKey(listed, `GET /api/eval/sets/${setId}/tasks?status=retired`);
});

test('the task summary key set is frozen: new fields must update the snapshot consciously', async t => {
  const { store, setId } = await seedBank(t);
  await callApi(store, 'POST', `/api/eval/sets/${setId}/tasks`, { split: 'validation', title: 'Warm up the router', prompt: 'Route the incident to the on-call owner', expected: { verdict: 'complete' } });

  const page = await callApi(store, 'GET', `/api/eval/sets/${setId}/tasks`);
  assert.equal(page.tasks.length, 1);
  assert.deepEqual(Object.keys(page.tasks[0]).sort(), SUMMARY_KEYS, 'the task list summary key set changed: update SUMMARY_KEYS deliberately and confirm the new field never carries (or nests) the benchmark-private expected payload');
});
