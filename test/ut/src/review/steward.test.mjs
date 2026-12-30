// Unit tests for #47 PR Steward slice 1: default-branch health parsing, pause/resume state machine,
// deferred automatic PR maintenance events, deterministic bounded release, and webhook wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  STEWARD_RESUME_BATCH,
  deferStewardEvent,
  drainStewardPendingEvents,
  parseStewardDefaultBranchEvent,
  recordStewardDefaultBranchEvent,
  releaseStewardPendingEvents,
  shouldDeferStewardEvent,
  stewardDefaultBranch,
  stewardPauseState,
} from '../../../../dist/review/steward.js';
import { recordEvent } from '../../../../dist/dispatch/store.js';
import { queueWebhook } from '../../../../dist/review/queue.js';

const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);
const T0 = Date.parse('2026-12-18T00:00:00.000Z');

const pushPayload = (sha, branch = 'main') => ({ ref: `refs/heads/${branch}`, after: sha, deleted: false });
const workflowPayload = (sha, conclusion, id = 9, branch = 'main', status = 'completed') => ({
  action: 'completed',
  workflow_run: { id: 100 + id, workflow_id: id, name: `ci-${id}`, head_branch: branch, head_sha: sha, status, conclusion },
});
const checkSuitePayload = (sha, conclusion, id = 500, branch = 'main') => ({
  action: 'completed',
  check_suite: { id, head_branch: branch, head_sha: sha, status: 'completed', conclusion, app: { slug: 'github-actions' } },
});
const checkRunPayload = (sha, name, conclusion, id = 700, branch = 'main') => ({
  action: 'completed',
  check_run: { id, name, head_branch: branch, head_sha: sha, status: 'completed', conclusion, app: { slug: 'ci' } },
});
const statusPayload = (sha, state, branches = ['main'], context = 'ci/build') => ({ sha, state, branches: branches.map(name => ({ name })), context });

async function stewardStore(t) {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => { try { store.close(); } catch {} });
  const now = new Date(T0).toISOString();
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc','A','bot_account','{}',?)", now);
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','fixture/r','10','acc')");
  await seed(store, "INSERT INTO policies(repository_id,base_branch,enabled) VALUES('101','main',1)");
  return store;
}

const enable = async (store, enabled = 1) => seed(store, 'UPDATE policies SET steward_enabled=? WHERE repository_id=?', enabled, '101');

const deferredInput = (key, type = 'pull_request.checks_failed', overrides = {}) => ({
  repositoryId: '101',
  key,
  type,
  source: 'github',
  summary: `deferred ${key}`,
  facts: {},
  object: { type: 'pr', number: 7 },
  delivery: `delivery-${key}`,
  options: [],
  ...overrides,
});

test('parseStewardDefaultBranchEvent classifies push and default-branch CI outcomes only', () => {
  assert.equal(stewardDefaultBranch(undefined), 'main');
  assert.equal(stewardDefaultBranch({ base_branch: 'trunk' }), 'trunk');

  assert.deepEqual(parseStewardDefaultBranchEvent('push', pushPayload(SHA1), 'main'), { branch: 'main', headSha: SHA1, kind: 'push' });
  assert.equal(parseStewardDefaultBranchEvent('push', pushPayload(SHA1, 'feature'), 'main'), null);
  assert.equal(parseStewardDefaultBranchEvent('push', { ...pushPayload(SHA1), deleted: true }, 'main'), null);
  assert.equal(parseStewardDefaultBranchEvent('push', { ref: 'refs/heads/main', after: 'nope' }, 'main'), null);

  assert.deepEqual(parseStewardDefaultBranchEvent('workflow_run', workflowPayload(SHA1, 'failure'), 'main'),
    { branch: 'main', headSha: SHA1, kind: 'check', checkKey: 'workflow:9', checkStatus: 'red', conclusion: 'failure' });
  assert.equal(parseStewardDefaultBranchEvent('workflow_run', workflowPayload(SHA1, 'success', 9, 'main', 'in_progress'), 'main'), null);
  assert.equal(parseStewardDefaultBranchEvent('workflow_run', workflowPayload(SHA1, 'success', 9, 'feature'), 'main'), null);

  assert.equal(parseStewardDefaultBranchEvent('check_suite', checkSuitePayload(SHA1, 'success', 1), 'main').checkKey, 'suite:github-actions');
  assert.equal(parseStewardDefaultBranchEvent('check_suite', checkSuitePayload(SHA1, 'success', 2), 'main').checkKey, 'suite:github-actions');
  assert.equal(parseStewardDefaultBranchEvent('check_suite', checkSuitePayload(SHA1, 'timed_out', 1), 'main').checkStatus, 'red');

  assert.equal(parseStewardDefaultBranchEvent('check_run', checkRunPayload(SHA1, 'unit', 'success', 1), 'main').checkKey, 'check:unit');
  assert.equal(parseStewardDefaultBranchEvent('check_run', checkRunPayload(SHA1, 'unit', 'failure', 2), 'main').checkKey, 'check:unit');
  assert.equal(parseStewardDefaultBranchEvent('check_run', checkRunPayload(SHA1, 'unit', 'neutral', 1), 'main'), null);

  assert.equal(parseStewardDefaultBranchEvent('status', statusPayload(SHA1, 'failure'), 'main').checkStatus, 'red');
  assert.equal(parseStewardDefaultBranchEvent('status', statusPayload(SHA1, 'success'), 'main').checkKey, 'status:ci/build');
  assert.equal(parseStewardDefaultBranchEvent('status', statusPayload(SHA1, 'pending'), 'main'), null);
  assert.equal(parseStewardDefaultBranchEvent('status', statusPayload(SHA1, 'success', ['feature']), 'main'), null);
  assert.equal(parseStewardDefaultBranchEvent('issues', pushPayload(SHA1), 'main'), null);
});

test('steward defaults to off and records no health while steward_enabled is 0', async t => {
  const store = await stewardStore(t);
  const [row] = await store.pg.sql`SELECT steward_enabled FROM policies WHERE repository_id='101'`;
  assert.equal(Number(row.steward_enabled), 0);
  assert.equal(await recordStewardDefaultBranchEvent(store, '101', 'workflow_run', workflowPayload(SHA1, 'failure')), null);
  const state = await stewardPauseState(store, '101');
  assert.deepEqual(state, { enabled: false, branch: 'main', paused: false, status: 'disabled', headSha: null });
  assert.equal(await shouldDeferStewardEvent(store, '101', deferredInput('e1')), false);
  const [health] = await store.pg.sql`SELECT count(*)::int AS n FROM steward_branch_health`;
  assert.equal(Number(health.n), 0);
});

test('red default-branch checks pause automatic PR repair and green checks resume deterministically', async t => {
  const store = await stewardStore(t);
  await enable(store);

  const pushed = await recordStewardDefaultBranchEvent(store, '101', 'push', pushPayload(SHA1), { nowMs: T0 });
  assert.equal(pushed.status, 'pending');
  assert.equal(pushed.paused, false);
  assert.equal(pushed.resumed, false);

  const firstRed = await recordStewardDefaultBranchEvent(store, '101', 'workflow_run', workflowPayload(SHA1, 'failure', 9), { nowMs: T0 + 1 });
  assert.equal(firstRed.status, 'red');
  assert.equal(firstRed.paused, true);
  assert.equal(firstRed.changed, true);
  assert.equal(firstRed.resumed, false);
  assert.equal(await shouldDeferStewardEvent(store, '101', deferredInput('e1')), true);
  assert.equal(await shouldDeferStewardEvent(store, '101', deferredInput('e2', 'pull_request.conflicted')), true);
  assert.equal(await shouldDeferStewardEvent(store, '101', deferredInput('e3', 'pull_request.patrol')), true);
  assert.equal(await shouldDeferStewardEvent(store, '101', deferredInput('e4', 'pull_request.opened')), false);

  // Another red check keeps the repository paused even after the first one turns green.
  const secondRed = await recordStewardDefaultBranchEvent(store, '101', 'check_run', checkRunPayload(SHA1, 'lint', 'failure'), { nowMs: T0 + 2 });
  assert.equal(secondRed.paused, true);
  const partialGreen = await recordStewardDefaultBranchEvent(store, '101', 'workflow_run', workflowPayload(SHA1, 'success', 9), { nowMs: T0 + 3 });
  assert.equal(partialGreen.paused, true);
  assert.equal(partialGreen.status, 'red');
  assert.equal(partialGreen.resumed, false);

  const resumed = await recordStewardDefaultBranchEvent(store, '101', 'check_run', checkRunPayload(SHA1, 'lint', 'success', 2), { nowMs: T0 + 4 });
  assert.equal(resumed.status, 'green');
  assert.equal(resumed.paused, false);
  assert.equal(resumed.resumed, true);
  assert.equal(await shouldDeferStewardEvent(store, '101', deferredInput('e1')), false);
  const state = await stewardPauseState(store, '101');
  assert.equal(state.enabled, true);
  assert.equal(state.paused, false);
  assert.equal(state.status, 'green');
  assert.equal(state.headSha, SHA1);
});

test('a new default-branch push stays paused until the previously red checks pass on the new head', async t => {
  const store = await stewardStore(t);
  await enable(store);

  await recordStewardDefaultBranchEvent(store, '101', 'push', pushPayload(SHA1), { nowMs: T0 });
  await recordStewardDefaultBranchEvent(store, '101', 'workflow_run', workflowPayload(SHA1, 'failure', 9), { nowMs: T0 + 1 });
  await recordStewardDefaultBranchEvent(store, '101', 'check_suite', checkSuitePayload(SHA1, 'failure', 1), { nowMs: T0 + 2 });

  const pushed = await recordStewardDefaultBranchEvent(store, '101', 'push', pushPayload(SHA2), { nowMs: T0 + 3 });
  assert.equal(pushed.status, 'pending');
  assert.equal(pushed.paused, true);

  // A check reported for the old head is stale and ignored.
  const stale = await recordStewardDefaultBranchEvent(store, '101', 'workflow_run', workflowPayload(SHA1, 'success', 9), { nowMs: T0 + 4 });
  assert.equal(stale.ignored, 'stale_head');
  assert.equal(stale.paused, true);

  // One green check on the new head is not enough while the other previously red check has not reported.
  const oneOfTwo = await recordStewardDefaultBranchEvent(store, '101', 'workflow_run', workflowPayload(SHA2, 'success', 9), { nowMs: T0 + 5 });
  assert.equal(oneOfTwo.paused, true);
  assert.equal(oneOfTwo.status, 'pending');
  assert.equal(oneOfTwo.resumed, false);

  const bothGreen = await recordStewardDefaultBranchEvent(store, '101', 'check_suite', checkSuitePayload(SHA2, 'success', 2), { nowMs: T0 + 6 });
  assert.equal(bothGreen.paused, false);
  assert.equal(bothGreen.status, 'green');
  assert.equal(bothGreen.resumed, true);
});

test('releaseStewardPendingEvents waits while paused and replays in deterministic bounded batches', async t => {
  const store = await stewardStore(t);
  await enable(store);
  await recordStewardDefaultBranchEvent(store, '101', 'push', pushPayload(SHA1), { nowMs: T0 });
  await recordStewardDefaultBranchEvent(store, '101', 'workflow_run', workflowPayload(SHA1, 'failure', 9), { nowMs: T0 + 1 });

  await deferStewardEvent(store, deferredInput('e2'), T0 + 200);
  await deferStewardEvent(store, deferredInput('e1'), T0 + 100);
  await deferStewardEvent(store, deferredInput('e4'), T0 + 400);
  await deferStewardEvent(store, deferredInput('e3'), T0 + 300);
  // Give e4 an approval-style higher priority to exercise the priority-first ordering seam.
  await store.pg.sql`UPDATE steward_pending_events SET priority=5 WHERE repository_id='101' AND event_key='e4'`;

  const whilePaused = [];
  assert.equal(await releaseStewardPendingEvents(store, '101', async input => { whilePaused.push(input.key); return 1; }), 0);
  assert.deepEqual(whilePaused, []);
  assert.equal(Number((await store.pg.sql`SELECT count(*)::int AS n FROM steward_pending_events`)[0].n), 4);

  await recordStewardDefaultBranchEvent(store, '101', 'workflow_run', workflowPayload(SHA1, 'success', 9), { nowMs: T0 + 2 });
  assert.equal(STEWARD_RESUME_BATCH, 3);
  const firstBatch = [];
  assert.equal(await releaseStewardPendingEvents(store, '101', async input => { firstBatch.push(input.key); return 1; }), 3);
  assert.deepEqual(firstBatch, ['e4', 'e1', 'e2']);

  const secondBatch = [];
  assert.equal(await releaseStewardPendingEvents(store, '101', async input => { secondBatch.push(input.key); return 1; }), 1);
  assert.deepEqual(secondBatch, ['e3']);
  assert.equal(Number((await store.pg.sql`SELECT count(*)::int AS n FROM steward_pending_events`)[0].n), 0);
});

test('a failed replay is deferred again and drain skips paused projects', async t => {
  const store = await stewardStore(t);
  await enable(store);
  await recordStewardDefaultBranchEvent(store, '101', 'push', pushPayload(SHA1), { nowMs: T0 });
  await recordStewardDefaultBranchEvent(store, '101', 'workflow_run', workflowPayload(SHA1, 'failure', 9), { nowMs: T0 + 1 });
  await deferStewardEvent(store, deferredInput('failed-1'), T0 + 100);
  await deferStewardEvent(store, deferredInput('failed-2'), T0 + 200);

  const pausedDrain = [];
  assert.equal(await drainStewardPendingEvents(store, async input => { pausedDrain.push(input.key); return 1; }), 0);
  assert.deepEqual(pausedDrain, []);

  await recordStewardDefaultBranchEvent(store, '101', 'workflow_run', workflowPayload(SHA1, 'success', 9), { nowMs: T0 + 2 });
  await assert.rejects(releaseStewardPendingEvents(store, '101', async input => {
    if (input.key === 'failed-1') throw new Error('replay failed');
    return 1;
  }), /replay failed/);
  const remaining = (await store.pg.sql`SELECT event_key FROM steward_pending_events ORDER BY event_key`).map(row => String(row.event_key));
  assert.deepEqual(remaining, ['failed-1']);

  const drained = [];
  assert.equal(await drainStewardPendingEvents(store, async input => { drained.push(input.key); return 1; }), 1);
  assert.deepEqual(drained, ['failed-1']);
});

test('recordEvent defers automatic PR maintenance while paused and queueWebhook resumes and releases it', async t => {
  const store = await stewardStore(t);
  await enable(store);

  await queueWebhook(store, '101', 'push', pushPayload(SHA1), 'd-push', undefined, { now: T0 });
  await queueWebhook(store, '101', 'workflow_run', workflowPayload(SHA1, 'failure', 9), 'd-fail', undefined, { now: T0 + 1 });

  assert.equal(await recordEvent(store, deferredInput('deferred-1')), 0);
  const pending = await store.pg.sql`SELECT event_key,event_type,object_number FROM steward_pending_events WHERE repository_id='101'`;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].event_key, 'deferred-1');
  assert.equal(pending[0].event_type, 'pull_request.checks_failed');
  assert.equal(Number(pending[0].object_number), 7);

  const green = await queueWebhook(store, '101', 'workflow_run', workflowPayload(SHA1, 'success', 9), 'd-green', undefined, { now: T0 + 2 });
  assert.equal(green, 0);
  const state = await stewardPauseState(store, '101');
  assert.equal(state.paused, false);
  assert.equal(state.status, 'green');
  const after = await store.pg.sql`SELECT count(*)::int AS n FROM steward_pending_events WHERE repository_id='101'`;
  assert.equal(Number(after[0].n), 0);
});

test('#549 concurrent first default-branch checks across CI shards never collide with 23505 on steward_branch_health', async t => {
  const store = await stewardStore(t);
  await enable(store);
  // Fire 4 concurrent first checks on a fresh repository with no steward_branch_health row yet.
  const results = await Promise.all([
    recordStewardDefaultBranchEvent(store, '101', 'check_run', checkRunPayload(SHA1, 'unit', 'success', 1), { nowMs: T0 + 1 }),
    recordStewardDefaultBranchEvent(store, '101', 'check_run', checkRunPayload(SHA1, 'lint', 'failure', 2), { nowMs: T0 + 2 }),
    recordStewardDefaultBranchEvent(store, '101', 'workflow_run', workflowPayload(SHA1, 'success', 9), { nowMs: T0 + 3 }),
    recordStewardDefaultBranchEvent(store, '101', 'check_suite', checkSuitePayload(SHA1, 'success', 10), { nowMs: T0 + 4 }),
  ]);
  assert.equal(results.filter(Boolean).length, 4);
  const pause = await stewardPauseState(store, '101');
  assert.equal(pause.paused, true, 'failing lint check must leave default branch paused even under concurrent first inserts');
  assert.equal(pause.status, 'red');
  const checks = await store.pg.sql`SELECT check_key, status FROM steward_check_states WHERE repository_id='101' AND branch='main' AND head_sha=${SHA1}`;
  assert.equal(checks.length, 4);
});
