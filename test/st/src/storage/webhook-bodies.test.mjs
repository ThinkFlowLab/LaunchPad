import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { DeliveryBodyError, transientBodyError } from '../../../../dist/storage/webhook-bodies.js';
import { openStore } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

// #1403: an accepted webhook body over 2 KiB is kept in its own file beside the database; the row keeps an empty
// payload, the file's path, its sha256 and size, and the few fields the delivery list shows. Every reader gets the bytes
// that were received, and a project's bodies go with the project.
const sha = text => createHash('sha256').update(text).digest('hex');
const large = { repository: { id: 101, full_name: 'fixture/project-101' }, action: 'opened', number: 5,
  pull_request: { number: 5, draft: false, head: { sha: 'b'.repeat(40) }, title: 'large change', body: 'B'.repeat(5000) } };
// Not the canonical JSON text: the file must hold the bytes as received, not a re-serialization.
const raw = JSON.stringify(large, null, 1);

async function fixture(t) {
  const h = await harness(t, undefined, { maxBodyBytes: 64 * 1024 });
  const { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  return { h, admin, a };
}

test('a large accepted body lives in its own file and the list and detail read it unchanged', async t => {
  const { h, admin, a } = await fixture(t);
  assert.equal((await h.hook(a.path, a.secret, 'large-pr', raw, { 'X-GitHub-Event': 'pull_request' })).status, 200);
  const small = { repository: { id: 101 }, action: 'opened', issue: { number: 7, title: 'small' } };
  assert.equal((await h.hook(a.path, a.secret, 'small-issue', small)).status, 200);
  const row = copyGet(h.store, "SELECT * FROM deliveries WHERE delivery_id='large-pr'"), inline = copyGet(h.store, "SELECT * FROM deliveries WHERE delivery_id='small-issue'");
  assert.equal(row.payload.length, 0); assert.equal(row.payload_bytes, Buffer.byteLength(raw)); assert.equal(row.payload_sha256, sha(raw)); assert.equal(row.payload_removed_at, null);
  const file = join(h.store.webhookBodiesDir, row.payload_ref);
  assert.equal(readFileSync(file, 'utf8'), raw); assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(row.payload_summary), { action: 'opened', number: 5, repository: { full_name: 'fixture/project-101' }, pull_request: { number: 5, title: 'large change', draft: false, head: { sha: 'b'.repeat(40) } } });
  assert.equal(Buffer.from(inline.payload).toString('utf8'), JSON.stringify(small), 'a body of at most 2 KiB stays in its row'); assert.equal(inline.payload_ref, null);
  // The list reads the summary: the same repository name and result as from the body itself.
  const list = await admin('/api/events?limit=10');
  const listed = list.value.events.find(event => event.id === row.id);
  assert.equal(listed.full_name, 'fixture/project-101'); assert.ok(listed.processing_result); assert.ok(!JSON.stringify(list.value).includes('B'.repeat(100)));
  const detail = await admin('/api/events/' + row.id);
  assert.deepEqual(JSON.parse(detail.value.event.payload), large); assert.equal(detail.value.event.payload_unreadable, undefined);
  // A body file that no longer matches its hash is refused: the detail says why.
  writeFileSync(file, raw.replace('large change', 'edited change'));
  const corrupt = await admin('/api/events/' + row.id);
  assert.equal(corrupt.status, 200); assert.equal(corrupt.value.event.payload, ''); assert.equal(corrupt.value.event.payload_unreadable, 'delivery_body_corrupt');
  // A file that is gone reads as missing.
  rmSync(file);
  assert.equal((await admin('/api/events/' + row.id)).value.event.payload_unreadable, 'delivery_body_missing');
});

test('only a read that failed for want of descriptors or memory is worth retrying', () => {
  const failed = code => new DeliveryBodyError('delivery_body_unreadable', 'x', { cause: Object.assign(new Error(code), { code }) });
  assert.deepEqual(['EMFILE', 'ENFILE', 'ENOMEM', 'EAGAIN', 'EACCES', 'EIO'].map(code => transientBodyError(failed(code))), [true, true, true, true, false, false]);
  assert.equal(transientBodyError(new DeliveryBodyError('delivery_body_corrupt', 'x')), false);
  assert.equal(transientBodyError(Object.assign(new Error('EMFILE'), { code: 'EMFILE' })), false, 'only a body read failure');
});

test('large bodies still reach the board and the CI events, which read the summary kept in the row', async t => {
  const { h, a } = await fixture(t);
  const pad = 'L'.repeat(4000), hook = (id, event, body) => h.hook(a.path, a.secret, id, body, { 'X-GitHub-Event': event });
  const board = (type, number) => ({ ...copyGet(h.store, 'SELECT title,github_state,draft FROM board_objects WHERE repository_id=? AND object_type=? AND object_number=?', '101', type, number) });
  assert.equal((await hook('issue-opened', 'issues', { action: 'opened', repository: { id: 101 }, issue: { number: 31, title: 'Large issue', state: 'open', body: pad } })).status, 200);
  assert.ok(copyGet(h.store, "SELECT payload_ref FROM deliveries WHERE delivery_id='issue-opened'").payload_ref, 'the body went to its own file');
  assert.deepEqual(board('issue', 31), { title: 'Large issue', github_state: 'open', draft: null });
  assert.equal((await hook('issue-closed', 'issues', { action: 'closed', repository: { id: 101 }, issue: { number: 31, title: 'Renamed issue', state: 'closed', body: pad } })).status, 200);
  assert.deepEqual(board('issue', 31), { title: 'Renamed issue', github_state: 'closed', draft: null });
  assert.equal((await hook('pr-draft', 'pull_request', { action: 'opened', number: 32, repository: { id: 101 }, pull_request: { number: 32, title: 'Draft change', state: 'open', draft: true, head: { sha: 'c'.repeat(40) }, body: pad } })).status, 200);
  assert.deepEqual(board('pr', 32), { title: 'Draft change', github_state: 'open', draft: 1 });
  // A check run names the pull requests it ran for.
  assert.equal((await hook('check-pr', 'check_run', { action: 'created', repository: { id: 101 }, check_run: { id: 5, status: 'queued', output: { text: pad }, pull_requests: [{ number: 33, head: { sha: 'd'.repeat(40) } }] } })).status, 200);
  assert.ok(copyGet(h.store, "SELECT 1 FROM board_objects WHERE repository_id='101' AND object_type='pr' AND object_number=33"));
  // A failed workflow run opens a CI incident and its success closes it.
  const run = conclusion => ({ action: 'completed', repository: { id: 101 }, workflow_run: { id: 77, status: 'completed', conclusion, name: 'CI', logs: pad } });
  assert.equal((await hook('ci-failed', 'workflow_run', run('failure'))).status, 200);
  assert.equal((await hook('ci-recovered', 'workflow_run', run('success'))).status, 200);
  assert.deepEqual(
    (await h.store.pg.sql`SELECT event_type AS type, incident FROM channel_event_feed WHERE project_id='101' AND event_type LIKE 'ci.%' ORDER BY created_at, event_type`).map(row => ({ type: String(row.type), incident: String(row.incident) })),
    [{ type: 'ci.failed', incident: 'ci:workflow_run:77' }, { type: 'ci.recovered', incident: 'ci:workflow_run:77' }],
  );
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM deliveries WHERE delivery_id LIKE 'ci-%' AND payload_ref IS NOT NULL").n, 2);
});

test('legacy schedule_ci_event and schedule_task_event triggers are replaced by unified application/feed triggers', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 5));
  t.after(() => store.closeAsync());
  const legacy = await store.pg.sql`SELECT tgname FROM pg_trigger WHERE tgname IN ('schedule_ci_event', 'schedule_task_event') AND NOT tgisinternal`;
  assert.equal(legacy.length, 0, 'legacy schedule_ci_event and schedule_task_event triggers must be dropped');
  const [merged] = await store.pg.sql`SELECT pg_get_functiondef('channel_event_enqueue_task'::regproc) AS body`;
  assert.match(merged.body, /channel_event_feed/);
  assert.match(merged.body, /task\.failed/);
});

test('deleting a project removes its webhook body files', async t => {
  const { h, admin, a } = await fixture(t);
  assert.equal((await h.hook(a.path, a.secret, 'large-pr', raw, { 'X-GitHub-Event': 'pull_request' })).status, 200);
  const file = join(h.store.webhookBodiesDir, copyGet(h.store, "SELECT payload_ref FROM deliveries WHERE delivery_id='large-pr'").payload_ref);
  assert.equal(existsSync(file), true);
  assert.equal((await admin('/api/projects/101', 'DELETE', { confirm: true })).status, 200);
  assert.equal(existsSync(file), false); assert.equal(existsSync(join(h.store.webhookBodiesDir, '101')), false);
});
