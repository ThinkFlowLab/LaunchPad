import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { historyBody, inlineHistoryBytes } from '../../../../dist/storage/history-bodies.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { beginRun, traceSource } from '../../../../dist/tasks/trace.js';
import { blobValue, candidateWithBodies, historyData, resolvedTaskCandidate, runSnapshot, storedInput, storedTaskCandidate } from '../../../../dist/storage/payloads.js';
import { taskTrace } from '../../../../dist/tasks/trace.js';
import { mergeTargetContextFiles } from '../../../../dist/tasks/request.js';
import { storedContextFileNames } from '../../../../dist/tasks/acceptance.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

// #1403: a submitted candidate keeps the file lists of its code and files artifacts as blobs, in the task_records row
// and in its task_history copy; a task's context files are a blob too. Readers that need the files get them back.
const files = (count, sha = 'a') => Array.from({ length: count }, (_, i) => ({ path: `src/module-${i}/file-${i}.ts`, sha: sha.repeat(40), status: 'modified' }));
async function fixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 4)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/project','o','a')");
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt) VALUES('t','101','development.issue','running','Fixture','{}',1)");
  return store;
}
const candidateArtifacts = () => [
  { kind: 'report', reference: 'task:t:report', version: 'r1', content: { summary: 'done', files: files(60, 'r') } },
  { kind: 'code', reference: 'task:t:candidate', version: 'b'.repeat(40), content: { files: files(60), snapshot_files: files(80, 'c'), skipped_files: [], local_sha: 'd'.repeat(40), source_workspace_id: 'w'.repeat(48) } },
];

test('a candidate keeps its large file lists as blobs and reads back exactly as submitted', async t => {
  const store = await fixture(t), candidate = { id: 'c', revision: 1, artifacts: candidateArtifacts(), evidence: [], claims: {} };
  const stored = await storedTaskCandidate(store, candidate, '101'), content = stored.artifacts[1].content;
  assert.ok(content.files.$blob && content.snapshot_files.$blob, 'the code artifact file lists are blobs');
  assert.deepEqual(content.skipped_files, [], 'a small list stays');
  assert.deepEqual([content.local_sha, content.source_workspace_id], ['d'.repeat(40), 'w'.repeat(48)], 'small fields stay in the row');
  assert.ok(stored.artifacts[0].content.files.$blob, 'a large value of a report is a blob too (#1403, phase 3b)');
  assert.equal(stored.artifacts[0].content.summary, 'done', 'a small value stays');
  assert.deepEqual(candidateWithBodies(store, stored).artifacts[0].content, candidate.artifacts[0].content, 'a report is read back with the record');
  assert.ok(candidateWithBodies(store, stored).artifacts[1].content.files.$blob, 'file lists stay references until a reader resolves them');
  assert.equal(JSON.stringify(resolvedTaskCandidate(store, stored)), JSON.stringify(candidate), 'read back in the same shape and key order');
  const small = { id: 'c', artifacts: [{ kind: 'code', content: { files: files(1) } }] };
  assert.equal(await storedTaskCandidate(store, small, '101'), small, 'nothing to move: the same object');
  assert.equal(resolvedTaskCandidate(store, small), small);
});

test('submit stores the lists as blobs in the row and the history copy; get() does not expand them, readers do', async t => {
  const store = await fixture(t), records = new TaskRecords(store);
  await records.contract('t', { goal: 'Change files', scope: ['code'], criteria: ['Files change'], endpoint: 'pull_request', source: 'request' });
  const evidence = [{ source: 'executor', version: 'v1', verified: false, result: 'ok' }];
  const submitted = await records.submit('t', candidateArtifacts(), evidence, { summary: 'done' });
  assert.ok(Array.isArray(submitted.artifacts[1].content.files), 'the caller gets the candidate it submitted');
  const row = JSON.parse(copyGet(store, "SELECT candidate FROM task_records WHERE task_id='t'").candidate);
  assert.ok(row.artifacts[1].content.files.$blob && row.artifacts[1].content.snapshot_files.$blob);
  assert.ok(copyGet(store, "SELECT length(candidate) n FROM task_records WHERE task_id='t'").n < JSON.stringify(submitted).length / 2, 'the code file lists left the row');
  const history = copyGet(store, "SELECT * FROM task_history WHERE task_id='t' AND type='candidate'");
  assert.equal(JSON.parse(history.data).artifacts[1].content.files.$blob, row.artifacts[1].content.files.$blob, 'the history copy shares the blobs');
  assert.equal(await historyData(store, history), JSON.stringify(submitted), 'the history reads back as the full candidate');
  assert.ok((await traceSource(store, 't', 'task_history:' + history.id)).data.artifacts[1].content.files.length === 60);
  const record = await records.get('t');
  assert.ok(record.candidate.artifacts[1].content.files.$blob, 'get() leaves the references for small-field readers');
  assert.equal(record.candidate.id, submitted.id);
  assert.equal((await records.submit('t', candidateArtifacts(), evidence, { summary: 'done' })).id, submitted.id, 'the id hashes the full artifacts');
  // A run's context snapshot keeps the candidate as stored; its source view gives the files back.
  const run = await beginRun(store, { id: 't' }, 'execution', { prompt: 'p' });
  const stored = JSON.parse(await runSnapshot(store, (await store.pg.sql`SELECT context_snapshot FROM task_runs WHERE id=${run.id}`)[0].context_snapshot));
  assert.ok(stored.data.input_candidate.artifacts[1].content.files.$blob, 'the snapshot keeps the references');
  assert.deepEqual((await traceSource(store, 't', `task_runs:${run.id}:context`)).data.input_candidate.artifacts[1].content.files, files(60));
});

test('context files kept as a blob are merged, inherited and listed as the files they stand for', async t => {
  const store = await fixture(t), big = { 'object.json': JSON.stringify({ body: 'x'.repeat(3000) }), 'comments.json': '[]' };
  const stored = JSON.parse(await storedInput(store, { request: 'r', context_files: big }, '101'));
  assert.ok(stored.context_files.$blob, 'large context files become a blob');
  assert.equal(await storedInput(store, stored, '101'), JSON.stringify(stored), 'a reference is kept as it is, never wrapped again');
  // A later round merges the target's files over the stored ones, then stores the merged map.
  const merged = mergeTargetContextFiles(store, stored, { 'files.json': '[]' });
  assert.deepEqual(Object.keys(merged), ['object.json', 'comments.json', 'files.json']);
  const again = JSON.parse(await storedInput(store, { ...stored, context_files: merged }, '101'));
  assert.deepEqual(blobValue(store, again.context_files), merged);
  // Acceptance lists the files of a task and of its parent by their names.
  assert.deepEqual(storedContextFileNames(store, stored, { context_files: { 'parent.md': 'p' } }), ['../context/object.json', '../context/comments.json', '../context/parent.md']);
  assert.equal(createHash('sha256').update(JSON.stringify(big)).digest('hex'), stored.context_files.$blob);
});

// Phase 3b: every other value of a candidate over 2 KiB (claims, evidence results, report text) is a blob as well. A
// task record reads them back, so readers of claims, evidence and reports see the candidate as submitted; the file lists
// stay references; the history copy reads back as the whole candidate.
test('claims, evidence results and report text over 2 KiB are blobs, and the record reads them back', async t => {
  const store = await fixture(t), records = new TaskRecords(store);
  await records.contract('t', { goal: 'Review', scope: ['report'], criteria: ['Reported'], endpoint: 'report', source: 'request' });
  const long = label => label + ' '.repeat(1) + 'x'.repeat(3000);
  const artifacts = [{ kind: 'report', reference: 'task:t:report', version: 'r1', content: long('report text') },
    { kind: 'report', reference: 'task:t:review', version: 'r2', content: { summary: long('summary'), findings: [{ title: 'short' }], review_delivery: { body: long('review') } } },
    { kind: 'code', reference: 'task:t:candidate', version: 'b'.repeat(40), content: { files: files(60), summary: long('code summary'), local_sha: 'd'.repeat(40) } }];
  const evidence = [{ source: 'task_history:1', version: 'r1', verified: true, result: { digest: 'f'.repeat(64), output: long('log') } },
    { source: 'task_history:2', version: 'r1', verified: false, result: 'small' }];
  const claims = { summary: long('claims'), change_title: 'Fix it' };
  const submitted = await records.submit('t', artifacts, evidence, claims);
  const row = JSON.parse(copyGet(store, "SELECT candidate FROM task_records WHERE task_id='t'").candidate);
  assert.ok(row.artifacts[0].content.$blob && row.artifacts[1].content.summary.$blob && row.artifacts[1].content.review_delivery.$blob && row.artifacts[2].content.summary.$blob);
  assert.deepEqual(row.artifacts[1].content.findings, [{ title: 'short' }]);
  assert.ok(row.evidence[0].result.$blob); assert.equal(row.evidence[1].result, 'small');
  assert.ok(row.claims.summary.$blob); assert.equal(row.claims.change_title, 'Fix it');
  assert.ok(JSON.stringify(row).length < 2500, 'no large value left in the row: ' + JSON.stringify(row).length);
  // The record gives the bodies back; only the code file list stays a reference.
  const record = (await records.get('t')).candidate;
  assert.deepEqual([record.artifacts[0], record.artifacts[1], record.evidence, record.claims], [submitted.artifacts[0], submitted.artifacts[1], submitted.evidence, submitted.claims]);
  assert.equal(record.artifacts[2].content.summary, submitted.artifacts[2].content.summary);
  assert.ok(record.artifacts[2].content.files.$blob);
  assert.equal(JSON.stringify(resolvedTaskCandidate(store, record)), JSON.stringify(submitted), 'read back whole, in the same key order');
  // A content or claims kept whole (not an object) is one reference, read back as the value.
  const whole = { id: 'w', artifacts: [{ kind: 'report', reference: 'r', version: 'v', content: long('text') }], evidence: [], claims: long('claims as text') };
  const kept = await storedTaskCandidate(store, whole, '101');
  assert.ok(kept.artifacts[0].content.$blob && kept.claims.$blob);
  assert.deepEqual(candidateWithBodies(store, kept), whole);
  // A repeated submission returns the whole candidate, file lists included.
  assert.deepEqual(await records.submit('t', artifacts, evidence, claims), submitted);
  // The history copy reads back as the submitted candidate, and the events list counts its whole size.
  const history = copyGet(store, "SELECT * FROM task_history WHERE task_id='t' AND type='candidate'");
  assert.equal(await historyData(store, history), JSON.stringify(submitted));
  const listed = (await taskTrace(store, 't', new URL('http://local/api/tasks/t/events?type=candidate'), 'events')).events[0];
  assert.equal(listed.data.characters, JSON.stringify(submitted).length, 'the list shows the size of the whole candidate');
  // Reads come from a cache of the bodies, and every reader gets its own copy.
  (await records.get('t')).candidate.claims.summary = 'changed by a reader';
  assert.equal((await records.get('t')).candidate.claims.summary, submitted.claims.summary);
});

test('a candidate history body over 8 KiB still lists its whole size when referenced', async t => {
  const store = await fixture(t), records = new TaskRecords(store);
  await records.contract('t', { goal: 'Review', scope: ['report'], criteria: ['Reported'], endpoint: 'report', source: 'request' });
  // Many small evidence entries keep the row above 8 KiB after its large values moved.
  const evidence = Array.from({ length: 60 }, (_, i) => ({ source: 'task_history:' + i, version: 'v', verified: true, result: { exit_code: 0, command: 'npm test -- ' + 'x'.repeat(100) } }));
  const submitted = await records.submit('t', [{ kind: 'code', reference: 'task:t:candidate', version: 'b'.repeat(40), content: { files: files(60), local_sha: 'd'.repeat(40) } }], evidence, { summary: 'done' });
  const row = copyGet(store, "SELECT type,data FROM task_history WHERE task_id='t' AND type='candidate'");
  assert.match(JSON.parse(row.data).$historyBody, /^[a-f0-9]{64}$/);
  assert.ok(Buffer.byteLength(row.data) <= inlineHistoryBytes);
  const stored = historyBody(store, row.data).length;
  assert.ok(stored > 8192 && stored < 65536, String(stored));
  assert.equal(await historyData(store, row), JSON.stringify(submitted));
  const listed = (await taskTrace(store, 't', new URL('http://local/api/tasks/t/events?type=candidate'), 'events')).events[0];
  assert.equal(listed.data.characters, JSON.stringify(submitted).length);
});
