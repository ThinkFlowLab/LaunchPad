import { openStore, pgStatements, seed } from '../../../fixtures/store.mjs';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { Dispatcher, configureDispatch } from '../../../../dist/dispatch/worker.js';
import { claimDispatchEvent } from '../../../../dist/dispatch/repo.js';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { saveAutomationRule } from '../../../../dist/triggers/automation-rules.js';
import { controlEventTrigger } from '../../../../dist/triggers/service.js';
import { lockProjectConfiguration } from '../../../../dist/projects/repo/configuration.js';
import { scriptedRoles } from '../../../fixtures/scripted-roles.mjs';
import { safeShutdown } from '../../../../dist/maintenance/safe-shutdown.js';

configureDispatch(null);

// The dispatcher claims due events from one bounded scan window. Events of one Issue are decided in order, so a backlog
// of that Issue cannot run anyway; it must not fill the window and hide the work of other objects and projects.
const offered = JSON.stringify([{ id: 'review', work: 'review.issue', title: '检视 Issue',
  spec: { type: 'object', kind: 'review.issue', number: 5, head: null, input: {}, delivery: null } }]);

async function add(store, row) {
  await seed(store, `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,lease,lease_until,next_run_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, row.id, row.repository, 'key-' + row.id, 'issue.updated', 'webhook', 'issue', row.number, '积压事件 ' + row.id, '{}',
    offered, row.state ?? 'pending', row.lease ?? null, row.leaseUntil ?? null, row.nextRunAt ?? 0, row.createdAt);
}
// A decider that never answers: claimed events stay dispatching, so a claim is visible without running a model.
function held() {
  const seen = [];
  // A claimed event reaches the decider once its context is read (PostgreSQL), after the scan that claimed it.
  const reached = async count => { for (const until = Date.now() + 10000; seen.length < count && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 5)); };
  return { seen, reached, decide: (store, context) => { seen.push(String(context.event.id)); return new Promise(() => {}); } };
}
async function projects(t) {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  return { h, admin, a };
}

test('a backlog of one Issue filling the scan window does not starve another project', async t => {
  const { h, admin, a } = await projects(t);
  await repository(admin, a.id, '101'); await repository(admin, a.id, '202');
  for (const id of ['101', '202']) await admin(`/api/repositories/${id}/policy`, 'PATCH', { review_enabled: true });
  const base = Date.parse('2026-11-11T00:00:00.000Z'), at = i => new Date(base + i * 1000).toISOString();
  // The Issue's oldest event waits for its next attempt; 200 later updates of it are due but cannot run before it.
  await add(h.store, { id: 'a-first', repository: '101', number: 5, createdAt: at(0), nextRunAt: Date.now() + 600000 });
  for (let i = 0; i < 200; i++) await add(h.store, { id: 'a-' + i, repository: '101', number: 5, createdAt: at(i + 1) });
  await add(h.store, { id: 'b', repository: '202', number: 9, createdAt: at(1000) });
  const decider = held(), dispatcher = new Dispatcher(h.store, decider.decide);
  dispatcher.tick(); await decider.reached(1);
  assert.deepEqual(decider.seen, ['b'], 'the scan reaches the other project instead of walking one Issue backlog');
  assert.equal(copyGet(h.store, 'SELECT state FROM dispatch_events WHERE id=?', 'b').state, 'dispatching');
  assert.deepEqual(copyAll(h.store, "SELECT id FROM dispatch_events WHERE id<>'b' AND state<>'pending'"), [], 'the blocked backlog keeps waiting');
});

test('a live lease and a waiting predecessor keep an object in order; an expired lease is taken over', async t => {
  const { h, admin, a } = await projects(t);
  for (const id of ['303', '404']) { await repository(admin, a.id, id); await admin(`/api/repositories/${id}/policy`, 'PATCH', { review_enabled: true }); }
  const base = Date.parse('2026-11-11T00:00:00.000Z'), at = i => new Date(base + i * 1000).toISOString(), now = Date.now();
  await add(h.store, { id: 'c-first', repository: '303', number: 7, createdAt: at(0), state: 'dispatching', lease: 'live-lease', leaseUntil: now + 60000 });
  await add(h.store, { id: 'c-later', repository: '303', number: 7, createdAt: at(1) });
  await add(h.store, { id: 'd-first', repository: '404', number: 8, createdAt: at(2), state: 'dispatching', lease: 'stale-lease', leaseUntil: now - 1000 });
  await add(h.store, { id: 'd-later', repository: '404', number: 8, createdAt: at(3) });
  const decider = held(), dispatcher = new Dispatcher(h.store, decider.decide);
  dispatcher.tick(); await decider.reached(1);
  assert.deepEqual(decider.seen, ['d-first'], 'only the event whose lease ran out is taken over');
  assert.equal(copyGet(h.store, 'SELECT lease FROM dispatch_events WHERE id=?', 'c-first').lease, 'live-lease', 'a valid lease is left alone');
  assert.equal(copyGet(h.store, 'SELECT state FROM dispatch_events WHERE id=?', 'c-later').state, 'pending', 'a waiting predecessor keeps the object in order');
  assert.equal(copyGet(h.store, 'SELECT state FROM dispatch_events WHERE id=?', 'd-later').state, 'pending', 'the successor waits for the event taken over before it');
  assert.notEqual(copyGet(h.store, 'SELECT lease FROM dispatch_events WHERE id=?', 'd-first').lease, 'stale-lease');
});

test('a scan with more runnable objects than slots still claims no more than the configured concurrency', async t => {
  const { h, admin, a } = await projects(t);
  const base = Date.parse('2026-11-11T00:00:00.000Z'), at = i => new Date(base + i * 1000).toISOString();
  for (let i = 0; i < 6; i++) {
    const id = String(500 + i);
    await repository(admin, a.id, id); await admin(`/api/repositories/${id}/policy`, 'PATCH', { review_enabled: true });
    await add(h.store, { id: 'e-' + i, repository: id, number: 20 + i, createdAt: at(i) });
  }
  const decider = held(), dispatcher = new Dispatcher(h.store, decider.decide, undefined, 2);
  dispatcher.tick(); await decider.reached(2);
  assert.equal(decider.seen.length, 2, 'two slots, two events');
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM dispatch_events WHERE state='dispatching'").n, 2);
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM dispatch_events WHERE state='pending'").n, 4);
  // While all concurrency slots are full, repeated tick() calls skip scanning dispatch_events for due events altogether.
  const { seen } = await pgStatements(h.store, () => dispatcher.tick());
  assert.equal(seen.filter(statement => /FROM dispatch_events\b/.test(statement)).length, 0,
    'tick() exits before querying dispatch_events when concurrency is saturated');
});

test('draining a synchronous ignore backlog yields to timers between batches and does not wake onApplied', async t => {
  const { h, admin, a } = await projects(t);
  await repository(admin, a.id, '701');
  await admin('/api/repositories/701/policy', 'PATCH', { review_enabled: true });
  const base = Date.parse('2026-11-11T00:00:00.000Z'), at = i => new Date(base + i * 1000).toISOString();
  // Insert 24 events with empty options/continuations: each resolves synchronously to ignore with zero LLM calls.
  for (let i = 0; i < 24; i++) {
    await seed(h.store,
      `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
       VALUES(?,'701',?,'issue.updated','github',NULL,NULL,?,'{}','[]',?,'pending',0,?)`,
      `noop-${i}`, `key-noop-${i}`, `noop event ${i}`, `701:noop:${i}`, at(i),
    );
  }
  let appliedCalls = 0;
  const dispatcher = new Dispatcher(h.store, async () => assert.fail('empty-option event must not call LLM'), () => { appliedCalls++; }, 4);
  t.after(() => dispatcher.close());
  let decidedWhenTimerFired = null;
  const timerRan = new Promise(resolve => {
    setTimeout(() => {
      decidedWhenTimerFired = Number(copyGet(h.store, "SELECT count(*) n FROM dispatch_events WHERE state='decided'").n);
      resolve();
    }, 0);
  });
  dispatcher.tick();
  await timerRan;
  assert.ok(decidedWhenTimerFired !== null && decidedWhenTimerFired < 24,
    `timer must run before the entire 24-event synchronous backlog drains (got ${decidedWhenTimerFired}/24)`);
  // Wait for the remaining scheduled macrotask batches to finish draining. A claimed event is no longer pending but is
  // decided only once its decision committed, so both states count as not drained (read in PostgreSQL, not the copy).
  const deadline = Date.now() + 5000, left = async () => Number((await h.store.pg.sql`SELECT count(*) n FROM dispatch_events WHERE state IN ('pending','dispatching')`)[0].n);
  while (await left() > 0) {
    assert.ok(Date.now() < deadline, 'backlog must finish draining');
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(Number((await h.store.pg.sql`SELECT count(*) n FROM dispatch_events WHERE state='decided' AND decision='ignore'`)[0].n), 24);
  assert.equal(appliedCalls, 0, 'pure ignore decisions must not trigger redundant engine ticks');
});

test('single materialized CTE scan claims due heads in arrival order while preserving per-thread and per-object order', async t => {
  const { h, admin, a } = await projects(t);
  for (const id of ['801', '802']) {
    await repository(admin, a.id, id);
    await admin(`/api/repositories/${id}/policy`, 'PATCH', { review_enabled: true });
  }
  const base = Date.parse('2026-11-11T00:00:00.000Z'), at = i => new Date(base + i * 1000).toISOString();
  const futureMs = Date.now() + 600_000;
  // Seed a delayed head on PR #7817 plus 10 delayed backlog threads before due core events.
  for (let i = 0; i < 10; i++) {
    await seed(
      h.store,
      `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
       VALUES(?,'801',?,'issue.updated','github','issue',?,?,'{}',?,?, 'pending',?,?)`,
      `delayed-${i}`, `key-delayed-${i}`, 10 + i, `delayed ${i}`, offered, `801:issue:${10 + i}`, futureMs, at(i),
    );
  }
  await seed(
    h.store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
     VALUES('head-pr-7817','801','key-head-pr-7817','pull_request.updated','github','pr',7817,'head 7817','{}',?,'801:pr:7817','pending',?,?)`,
    offered, futureMs, at(11),
  );
  // Later due events: one on the SAME PR #7817 (must wait behind head-pr-7817), one on another Issue in 801, one in repo 802.
  await seed(
    h.store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
     VALUES('same-pr-7817','801','key-same-pr-7817','pull_request.updated','github','pr',7817,'update 7817','{}',?,'801:pr:7817','pending',0,?),
           ('core-issue-801','801','key-core-issue-801','issue.updated','github','issue',100,'update 100','{}',?,'801:issue:100','pending',0,?),
           ('core-issue-802','802','key-core-issue-802','issue.updated','github','issue',200,'update 200','{}',?,'802:issue:200','pending',0,?)`,
    offered, at(12), offered, at(13), offered, at(14),
  );

  const decider = held(), dispatcher = new Dispatcher(h.store, decider.decide, undefined, 2);
  dispatcher.tick();
  await decider.reached(2);
  assert.deepEqual(
    decider.seen.sort(),
    ['core-issue-801', 'core-issue-802'],
    'due heads on other objects/repos must be claimed ahead of delayed threads',
  );
  assert.equal(
    copyGet(h.store, "SELECT state FROM dispatch_events WHERE id='same-pr-7817'").state,
    'pending',
    'same-PR event must still wait behind its earlier delayed head on the same thread/object',
  );
  // Passing an active head in `excluded` must still keep its later thread successor blocked in a single scan.
  await seed(
    h.store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
     VALUES('issue-300-head','801','key-issue-300-head','issue.updated','github','issue',300,'head 300','{}',?,'801:issue:300','pending',0,?),
           ('issue-300-next','801','key-issue-300-next','issue.updated','github','issue',300,'next 300','{}',?,'801:issue:300','pending',0,?)`,
    offered, at(15), offered, at(16),
  );
  const { result: excludedClaim, seen: claimSql } = await pgStatements(h.store, () => claimDispatchEvent(h.store, ['issue-300-head']));
  assert.equal(excludedClaim, undefined, 'excluded head still blocks later event on same thread');
  assert.equal(claimSql.filter(s => /WITH active AS MATERIALIZED/.test(s)).length, 1, 'single materialized CTE scan per claimDispatchEvent');
});

test('hourly Dispatcher filtered pruning drains bursts above the 500-row batch cap', async t => {
  const { h, admin, a } = await projects(t);
  await repository(admin, a.id, '901');
  const expiredAt = new Date(Date.now() - 8 * 86_400_000).toISOString();
  const freshAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
  await h.store.pg.sql`
    INSERT INTO dispatch_events(id,repository_id,event_key,type,source,summary,facts,options,thread_key,state,created_at)
    SELECT 'filt-old-' || n, '901', 'filt-old-' || n, 'issue.updated', 'github', 'old', '{}', '[]', '901:t:' || n, 'filtered', ${expiredAt}
    FROM generate_series(1, 620) n
    UNION ALL
    SELECT 'filt-fresh-' || n, '901', 'filt-fresh-' || n, 'issue.updated', 'github', 'fresh', '{}', '[]', '901:f:' || n, 'filtered', ${freshAt}
    FROM generate_series(1, 5) n
  `;
  const dispatcher = new Dispatcher(h.store, async () => ({ action: 'ignore', reason: 'noop' }));
  await dispatcher.tick();
  await dispatcher.close();
  const [{ n }] = await h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events WHERE repository_id='901' AND state='filtered'`;
  assert.equal(n, 5, 'all 620 expired filtered events across multiple 500-row batches must drain while fresh filtered rows stay');
});

async function waitUntil(check, timeoutMs = 10_000, message = 'condition timed out') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(typeof message === 'function' ? message() : message);
}

function controllableDecider() {
  const seen = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const gates = new Map();
  const decide = async (_store, context) => {
    const id = String(context.event.id);
    seen.push({ id, type: String(context.event.type), facts: context.facts });
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    gates.set(id, release);
    try {
      const decision = await promise;
      return decision ?? { decision: 'ignore', option_ids: [], model: 'fixture-llm', reason: 'llm done' };
    } finally {
      inFlight--;
      gates.delete(id);
    }
  };
  return {
    seen,
    get inFlight() { return inFlight; },
    get maxInFlight() { return maxInFlight; },
    decide,
    release(id, decision) { gates.get(id)?.(decision); },
    releaseAll(decision) { for (const fn of [...gates.values()]) fn(decision); },
    reached: count => waitUntil(() => seen.length >= count, 10_000, () => `expected ${count} LLM calls, got ${seen.length}`),
  };
}

test('fast lane settles unrelated deterministic events while LLM slots are saturated, keeps same-PR order, enforces dispatch_ai cap, and wakes on new events (#519)', async t => {
  const { h, admin, a } = await projects(t);
  await repository(admin, a.id, '1001');
  await scriptedRoles(h.store, '1001');
  const policyRes = await admin('/api/repositories/1001/policy', 'PATCH', {
    enabled: true,
    capability_ceiling: 'develop',
    review_pull_requests: true,
    review_issues: true,
  });
  assert.equal(policyRes.status, 200, JSON.stringify(policyRes));
  const adminUser = copyGet(h.store, "SELECT id FROM users WHERE role='super_admin'");
  const adminActor = resolvePrincipalActor(h.store, adminUser.id);
  const managerState = (await admin('/api/repositories/1001/manager')).value.manager;
  const mgrPutRes = await admin('/api/repositories/1001/manager', 'PUT', {
    expected_revision: managerState.prompt.revision,
    events: { 'issue.labels': ['noise-ignore', 'force-ai'] },
  });
  assert.equal(mgrPutRes.status, 200, JSON.stringify(mgrPutRes));

  // Standing ignore rule (deterministic 0-LLM).
  await saveAutomationRule(h.store, adminActor, '1001', {
    name: 'Ignore noise-ignore label',
    event: 'issue.labeled',
    priority: 10,
    filters: { labels_any: ['noise-ignore'] },
    action_mode: 'ignore',
    reason: 'standing ignore rule',
  });
  // Explicit dispatch_ai rule (must NEVER bypass LLM concurrency cap).
  await saveAutomationRule(h.store, adminActor, '1001', {
    name: 'Force AI for force-ai label',
    event: 'issue.labeled',
    priority: 15,
    filters: { labels_any: ['force-ai'] },
    action_mode: 'dispatch_ai',
    dispatch_ai: { instruction: 'Handle force-ai carefully' },
    reason: 'route force-ai to Manager AI',
  });

  const alice = { type: 'User', login: 'alice', id: 5 };
  const headA = 'a'.repeat(40);
  const headB = 'b'.repeat(40);
  const base = Date.parse('2026-12-29T00:00:00.000Z');
  const at = i => new Date(base + i * 1000).toISOString();

  // 1) Seed 2 slow LLM events occupying concurrency = 2:
  //    - llm-1 on PR #10 (pull_request.mention -> needs LLM)
  //    - llm-2 on Issue #11 (issue.mention -> needs LLM)
  await queueWebhook(h.store, '1001', 'pull_request_review', {
    action: 'submitted',
    sender: alice,
    pull_request: { number: 10, state: 'open', draft: false, title: 'PR 10', body: '', user: alice, head: { sha: headA, ref: 'fix-10' }, base: { ref: 'main' } },
    review: { id: 1001, state: 'commented', body: '@bot please check PR 10', author_association: 'MEMBER', user: alice },
  }, 'deliv-llm-pr-10');
  await queueWebhook(h.store, '1001', 'issue_comment', {
    action: 'created',
    sender: alice,
    issue: { number: 11, state: 'open', title: 'Issue 11', body: '', user: alice, labels: [] },
    comment: { id: 1002, body: '@bot please check Issue 11', author_association: 'MEMBER' },
  }, 'deliv-llm-issue-11');

  const decider = controllableDecider();
  let appliedCalls = 0;
  const dispatcher = new Dispatcher(h.store, decider.decide, () => { appliedCalls++; }, 2);
  try {
  dispatcher.start();
  await decider.reached(2);
  assert.equal(decider.inFlight, 2);
  assert.equal(decider.maxInFlight, 2);

  // Let initial fast-lane pass finish scanning so fastPassDirty is clean, then confirm zero dispatch_events queries.
  await dispatcher.tick();
  const { seen: quietScan } = await pgStatements(h.store, () => dispatcher.tick());
  assert.equal(quietScan.filter(s => /FROM dispatch_events\b/.test(s)).length, 0,
    'repeated tick() while LLM saturated with no fast-lane candidates must execute zero dispatch_events queries');

  // 2) While BOTH LLM slots are held, enqueue:
  //    a) Same PR #10 deterministic push (MUST wait behind llm-1 on PR #10 — no overtaking!)
  //    b) Unrelated PR #20 opened (built-in pull-request-opened -> MUST settle immediately in fast lane!)
  //    c) Unrelated Issue #21 with label 'noise-ignore' (standing ignore -> MUST settle immediately!)
  //    d) Unrelated empty-options event (MUST settle immediately as ignore!)
  //    e) Unrelated Issue #22 with stale unblocked empty APPROVED PR review (MUST settle immediately as ignore!)
  //    f) Unrelated Issue #23 with label 'force-ai' (action_mode='dispatch_ai' -> MUST wait for LLM slot!)
  await queueWebhook(h.store, '1001', 'pull_request', {
    action: 'synchronize',
    before: headA,
    pull_request: { number: 10, state: 'open', draft: false, title: 'PR 10', body: '', user: alice, head: { sha: headB, ref: 'fix-10' }, base: { ref: 'main' } },
    sender: alice,
  }, 'deliv-same-pr-10-push');
  await queueWebhook(h.store, '1001', 'pull_request', {
    action: 'opened',
    pull_request: { number: 20, state: 'open', draft: false, title: 'PR 20', body: '', user: alice, head: { sha: headA, ref: 'feat-20' }, base: { ref: 'main' } },
    sender: alice,
  }, 'deliv-pr-20-open');
  await queueWebhook(h.store, '1001', 'issues', {
    action: 'labeled',
    label: { name: 'noise-ignore' },
    issue: { number: 21, state: 'open', title: 'Noise 21', body: '', user: alice, labels: [{ name: 'noise-ignore' }] },
    sender: alice,
  }, 'deliv-noise-21');
  await seed(h.store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
     VALUES('empty-opt-22','1001','key-empty-opt-22','issue.updated','github',NULL,NULL,'empty opt','{}','[]','1001:empty:22','pending',0,?)`,
    at(10),
  );
  await seed(h.store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
     VALUES('stale-approved-24','1001','key-stale-approved-24','pull_request.updated','github','pr',24,'empty approved',?,?, '1001:pr:24','pending',0,?)`,
    JSON.stringify({
      object: { number: 24, head: headA },
      trigger: { reason: 'review_submitted', state: 'approved', body: '' },
      review: { state: 'approved', body: '' },
      bot_pull_request: false,
      bot_review_blocking: { blocking: true, head_sha: headA },
    }),
    offered,
    at(11),
  );
  await queueWebhook(h.store, '1001', 'issues', {
    action: 'labeled',
    label: { name: 'force-ai' },
    issue: { number: 23, state: 'open', title: 'AI 23', body: '', user: alice, labels: [{ name: 'force-ai' }] },
    sender: alice,
  }, 'deliv-dispatch-ai-23');

  // All 4 unrelated deterministic events must settle immediately while LLM slots remain completely saturated!
  await waitUntil(async () => {
    const rows = await h.store.pg.sql`
      SELECT id, state, decision, rule
        FROM dispatch_events
       WHERE (delivery_id IN ('deliv-pr-20-open', 'deliv-noise-21') OR id IN ('empty-opt-22', 'stale-approved-24'))
         AND state = 'decided'
    `;
    return rows.length === 4 && appliedCalls >= 1;
  }, 10_000, () => `all 4 unrelated deterministic events must settle and invoke onApplied while LLM is saturated (appliedCalls=${appliedCalls})`);

  const pr20Row = (await h.store.pg.sql`SELECT state, decision, model, rule FROM dispatch_events WHERE delivery_id='deliv-pr-20-open'`)[0];
  assert.equal(pr20Row.state, 'decided');
  assert.equal(pr20Row.decision, 'create');
  assert.equal(pr20Row.model, null);
  assert.equal(JSON.parse(pr20Row.rule).id, 'pull-request-opened');
  assert.ok(appliedCalls >= 1, 'task-creating fast-lane event must invoke onApplied');

  const noiseRow = (await h.store.pg.sql`SELECT state, decision, model FROM dispatch_events WHERE delivery_id='deliv-noise-21'`)[0];
  assert.deepEqual([noiseRow.state, noiseRow.decision, noiseRow.model], ['decided', 'ignore', null]);

  const emptyRow = (await h.store.pg.sql`SELECT state, decision, model FROM dispatch_events WHERE id='empty-opt-22'`)[0];
  assert.deepEqual([emptyRow.state, emptyRow.decision, emptyRow.model], ['decided', 'ignore', null]);

  const staleApprovedRow = (await h.store.pg.sql`SELECT state, decision, model FROM dispatch_events WHERE id='stale-approved-24'`)[0];
  assert.deepEqual([staleApprovedRow.state, staleApprovedRow.decision, staleApprovedRow.model], ['decided', 'ignore', null]);

  // Same PR #10 deterministic push MUST still be pending behind in-flight llm-1!
  const samePr10 = (await h.store.pg.sql`SELECT state, attempts FROM dispatch_events WHERE delivery_id='deliv-same-pr-10-push'`)[0];
  assert.equal(samePr10.state, 'pending', 'same-PR deterministic event must strictly wait behind in-flight LLM event');
  assert.equal(Number(samePr10.attempts), 0);

  // dispatch_ai event MUST NOT bypass LLM concurrency cap, must remain pending with attempts=0 and 0 trigger runs!
  const ai23 = (await h.store.pg.sql`SELECT id, state, attempts FROM dispatch_events WHERE delivery_id='deliv-dispatch-ai-23'`)[0];
  assert.equal(ai23.state, 'pending', 'dispatch_ai rule must wait for an LLM slot');
  assert.equal(Number(ai23.attempts), 0, 'deferred dispatch_ai event must not bump attempts');
  const [{ runs: ai23Runs }] = await h.store.pg.sql`SELECT count(*)::int AS runs FROM project_event_trigger_runs WHERE dispatch_event_id=${ai23.id}`;
  assert.equal(ai23Runs, 0, 'read-only precheck must not record trigger runs for deferred dispatch_ai');
  assert.equal(decider.maxInFlight, 2, 'LLM concurrency must never exceed configured limit');

  // After fast lane drains and classifies ai23 as deferred, repeated tick() must again execute ZERO dispatch_events queries!
  await waitUntil(async () => {
    const { seen } = await pgStatements(h.store, () => dispatcher.tick());
    return seen.filter(s => /FROM dispatch_events\b/.test(s)).length === 0;
  }, 5_000, 'once fast lane settles, repeated tick() must return to zero dispatch_events queries');
  const { seen: quietAfterFast } = await pgStatements(h.store, () => dispatcher.tick());
  assert.equal(quietAfterFast.filter(s => /FROM dispatch_events\b/.test(s)).length, 0);

  // 3) New fast-lane event arriving AFTER quiet state must immediately wake fast lane via onDispatchEvent/PG notify!
  await queueWebhook(h.store, '1001', 'pull_request', {
    action: 'opened',
    pull_request: { number: 25, state: 'open', draft: false, title: 'PR 25', body: '', user: alice, head: { sha: headA, ref: 'feat-25' }, base: { ref: 'main' } },
    sender: alice,
  }, 'deliv-pr-25-wake');
  await waitUntil(async () => {
    const [r] = await h.store.pg.sql`SELECT state, decision FROM dispatch_events WHERE delivery_id='deliv-pr-25-wake'`;
    return r?.state === 'decided' && r?.decision === 'create';
  }, 10_000, 'new fast-lane event arriving during LLM saturation must immediately wake and settle');

  // 4) Release llm-1 (PR #10): both same-PR #10 push (now head!) AND deferred dispatch_ai (Issue #23) must now settle!
  const llmPr10Id = decider.seen.find(s => s.facts?.object?.number === 10)?.id;
  assert.ok(llmPr10Id, 'expected PR #10 LLM event');
  decider.release(llmPr10Id);
  await waitUntil(async () => {
    const [r10] = await h.store.pg.sql`SELECT state, decision FROM dispatch_events WHERE delivery_id='deliv-same-pr-10-push'`;
    return r10?.state === 'decided' && r10?.decision === 'create';
  }, 10_000, 'PR #10 push must settle once earlier PR #10 LLM event completes');

  await decider.reached(3);
  assert.equal(decider.maxInFlight, 2, 'LLM concurrency must remain <= 2 when dispatch_ai enters freed slot');
  const ai23Call = decider.seen.find(s => s.id === String(ai23.id));
  assert.ok(ai23Call, 'deferred dispatch_ai event must run once an LLM slot opens');
  assert.equal(ai23Call.facts?.automation_rule?.instruction, 'Handle force-ai carefully');
  decider.releaseAll();
  await waitUntil(async () => {
    const [{ n }] = await h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events WHERE repository_id='1001' AND state IN ('pending','dispatching')`;
    return n === 0;
  }, 10_000, 'all events must drain after releasing LLM slots');
  } finally {
    decider.releaseAll();
    await dispatcher.close();
  }
});

test('fast lane runs action_mode=script only under a valid lease without duplicate execution, and safely rolls back TOCTOU claims without exceeding LLM concurrency (#519)', async t => {
  const { h, admin, a } = await projects(t);
  await repository(admin, a.id, '1002');
  await scriptedRoles(h.store, '1002');
  const policyRes = await admin('/api/repositories/1002/policy', 'PATCH', {
    enabled: true,
    capability_ceiling: 'develop',
    review_pull_requests: true,
    review_issues: true,
  });
  assert.equal(policyRes.status, 200, JSON.stringify(policyRes));
  const adminUser = copyGet(h.store, "SELECT id FROM users WHERE role='super_admin'");
  const adminActor = resolvePrincipalActor(h.store, adminUser.id);
  const managerState = (await admin('/api/repositories/1002/manager')).value.manager;
  const mgrPutRes = await admin('/api/repositories/1002/manager', 'PUT', {
    expected_revision: managerState.prompt.revision,
    events: { 'issue.labels': ['run-script', 'toctou-race'] },
  });
  assert.equal(mgrPutRes.status, 200, JSON.stringify(mgrPutRes));

  // Deterministic action_mode='script' rule (priority 10): must execute ONCE strictly after lease acquisition!
  const scriptRule = (await saveAutomationRule(h.store, adminActor, '1002', {
    name: 'Fast-lane script rule',
    event: 'issue.labeled',
    priority: 10,
    filters: { labels_any: ['run-script'] },
    action_mode: 'script',
    permissions: { github_write_tier: 'none', capabilities: [] },
    script: { code: 'async function run(e, ctx) { return { outcome: "done", summary: "fast-lane script ok #" + e.data.number }; }' },
  })).rule;

  // TOCTOU race rule: filter_script matches on precheck (clock <= 2000) and ignores on post-claim run() (clock > 2000),
  // deterministically exercising fast-lane claim -> held-lease re-check needs LLM -> returnDispatchClaim rollback!
  await saveAutomationRule(h.store, adminActor, '1002', {
    name: 'TOCTOU race ignore rule',
    event: 'issue.labeled',
    priority: 12,
    filters: { labels_any: ['toctou-race'] },
    filter_script: 'function filter(event) { return Date.parse(event.occurred_at) < 2000 ? { decision: "match", reason: "precheck" } : { decision: "ignore", reason: "post-claim" }; }',
    action_mode: 'ignore',
    reason: 'toctou precheck match',
  });

  const alice = { type: 'User', login: 'alice', id: 5 };
  // Saturate concurrency = 1 with a slow LLM mention event.
  await queueWebhook(h.store, '1002', 'issue_comment', {
    action: 'created',
    sender: alice,
    issue: { number: 50, state: 'open', title: 'Issue 50', body: '', user: alice, labels: [] },
    comment: { id: 5001, body: '@bot hold slot', author_association: 'MEMBER' },
  }, 'deliv-hold-slot-50');

  let clockCalls = 0;
  let toctouMode = false;
  const now = () => {
    if (!toctouMode) return 1000;
    // 1st call in pollFastLane (listDueDispatchHeads -> 1000), 2nd call in canSettleDeterministically (precheck -> 1000 < 2000),
    // 3rd call in run() evaluateUnifiedDispatchRules (post-claim -> 3000 >= 2000 => TOCTOU!).
    clockCalls++;
    return clockCalls <= 2 ? 1000 : 3000;
  };

  const decider = controllableDecider();
  const dispatcher = new Dispatcher(h.store, decider.decide, () => {}, 1, now);
  try {
  dispatcher.start();
  await decider.reached(1);
  assert.equal(decider.inFlight, 1);

  // safeShutdown must report the in-flight dispatch event and resume cleanly on cancel.
  const holdId = decider.seen[0].id;
  const pauseStatus = safeShutdown.begin({ by: 'test', waitMs: 5000 });
  assert.ok(
    pauseStatus.working.some(w => w.kind === 'dispatch_event' && w.id === holdId),
    `safeShutdown must track in-flight dispatch event ${holdId}: ${JSON.stringify(pauseStatus.working)}`,
  );
  safeShutdown.cancel('test');

  // 1) Enqueue action_mode='script' event while LLM slot is occupied.
  await queueWebhook(h.store, '1002', 'issues', {
    action: 'labeled',
    label: { name: 'run-script' },
    issue: { number: 51, state: 'open', title: 'Script 51', body: '', user: alice, labels: [{ name: 'run-script' }] },
    sender: alice,
  }, 'deliv-script-51');

  await waitUntil(async () => {
    const [row] = await h.store.pg.sql`SELECT state, decision FROM dispatch_events WHERE delivery_id='deliv-script-51'`;
    return row?.state === 'decided';
  }, 10_000, 'action_mode=script event must settle via fast lane while LLM slot is full');

  const [scriptEv] = await h.store.pg.sql`SELECT id, state, decision, attempts, model FROM dispatch_events WHERE delivery_id='deliv-script-51'`;
  assert.equal(scriptEv.state, 'decided');
  assert.equal(scriptEv.decision, 'ignore');
  assert.equal(Number(scriptEv.attempts), 1, 'script event must be claimed under a real lease once');
  assert.equal(scriptEv.model, null);
  const scriptRuns = await h.store.pg.sql`
    SELECT status, script_outcome, dispatch_event_id
      FROM project_event_trigger_runs
     WHERE trigger_id = ${scriptRule.id}
  `;
  assert.equal(scriptRuns.length, 1, 'script rule must execute exactly once under lease (no precheck side effect)');
  assert.equal(scriptRuns[0].status, 'script_done');
  assert.equal(scriptRuns[0].script_outcome, 'done');
  assert.equal(String(scriptRuns[0].dispatch_event_id), String(scriptEv.id));
  assert.equal(decider.maxInFlight, 1);

  // Wait until fast lane settles clean before activating deterministic TOCTOU clock.
  await waitUntil(async () => {
    const { seen } = await pgStatements(h.store, () => dispatcher.tick());
    return seen.filter(s => /FROM dispatch_events\b/.test(s)).length === 0;
  }, 5_000, 'fast lane must become clean before TOCTOU test');

  // 2) Enqueue TOCTOU event: precheck returns deterministic (1000 < 2000), claim succeeds,
  //    held-lease run() sees 3000 >= 2000 -> needs LLM -> LLM full -> returnDispatchClaim!
  toctouMode = true;
  clockCalls = 0;
  await queueWebhook(h.store, '1002', 'issues', {
    action: 'labeled',
    label: { name: 'toctou-race' },
    issue: { number: 52, state: 'open', title: 'TOCTOU 52', body: '', user: alice, labels: [{ name: 'toctou-race' }] },
    sender: alice,
  }, 'deliv-toctou-52');

  await waitUntil(async () => {
    const [row] = await h.store.pg.sql`SELECT state, attempts FROM dispatch_events WHERE delivery_id='deliv-toctou-52'`;
    // Wait until clockCalls >= 3 (meaning run() actually ran post-claim and returned the claim back to pending!).
    return clockCalls >= 3 && row?.state === 'pending' && Number(row.attempts) === 0;
  }, 10_000, 'TOCTOU fast-lane claim must safely returnDispatchClaim with attempts refunded to 0');

  assert.equal(decider.maxInFlight, 1, 'TOCTOU fallback must never exceed LLM concurrency limit');
  assert.equal(decider.seen.length, 1, 'TOCTOU event must not call LLM while slot is full');

  // Release the held LLM slot: the returned TOCTOU event must now run in normal LLM lane and settle cleanly!
  decider.releaseAll();
  await decider.reached(2);
  assert.equal(decider.maxInFlight, 1);
  decider.releaseAll();
  await waitUntil(async () => {
    const [{ n }] = await h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events WHERE repository_id='1002' AND state IN ('pending','dispatching')`;
    return n === 0;
  }, 10_000, 'TOCTOU event must drain once LLM slot frees up');
  } finally {
    safeShutdown.reset();
    decider.releaseAll();
    await dispatcher.close();
  }
});

test('deferredLlmIds avoids O(N^2) re-prechecks across sequential LLM completions and re-evaluates immediately when a rule is resumed (#519)', async t => {
  const { h, admin, a } = await projects(t);
  await repository(admin, a.id, '1003');
  await scriptedRoles(h.store, '1003');
  const policyRes = await admin('/api/repositories/1003/policy', 'PATCH', {
    enabled: true,
    capability_ceiling: 'develop',
    review_pull_requests: true,
    review_issues: true,
  });
  assert.equal(policyRes.status, 200, JSON.stringify(policyRes));
  const adminUser = copyGet(h.store, "SELECT id FROM users WHERE role='super_admin'");
  const adminActor = resolvePrincipalActor(h.store, adminUser.id);
  const managerState = (await admin('/api/repositories/1003/manager')).value.manager;
  const mgrPutRes = await admin('/api/repositories/1003/manager', 'PUT', {
    expected_revision: managerState.prompt.revision,
    events: { 'issue.labels': ['pause-resume-ignore'] },
  });
  assert.equal(mgrPutRes.status, 200, JSON.stringify(mgrPutRes));

  // Create a standing ignore rule and pause it immediately so matching events initially defer as LLM heads.
  const createdRule = (await saveAutomationRule(h.store, adminActor, '1003', {
    name: 'Paused ignore rule',
    event: 'issue.labeled',
    priority: 10,
    filters: { labels_any: ['pause-resume-ignore'] },
    action_mode: 'ignore',
    reason: 'resumed standing ignore rule',
  })).rule;
  const pausedRule = (await controlEventTrigger(h.store, adminActor, '1003', 'pause', createdRule.id, createdRule.revision)).trigger;
  assert.equal(pausedRule.state, 'paused');

  const alice = { type: 'User', login: 'alice', id: 5 };
  // Enqueue 8 LLM-requiring events on distinct Issues: 2 will run concurrently, 6 will be classified into deferredLlmIds.
  for (let i = 1; i <= 7; i++) {
    await queueWebhook(h.store, '1003', 'issue_comment', {
      action: 'created',
      sender: alice,
      issue: { number: 100 + i, state: 'open', title: `Issue ${100 + i}`, body: '', user: alice, labels: [] },
      comment: { id: 6000 + i, body: `@bot analyze ${i}`, author_association: 'MEMBER' },
    }, `deliv-backlog-${i}`);
  }
  // 8th event matches the currently-paused ignore rule -> initially classified into deferredLlmIds.
  await queueWebhook(h.store, '1003', 'issues', {
    action: 'labeled',
    label: { name: 'pause-resume-ignore' },
    issue: { number: 199, state: 'open', title: 'Paused rule target', body: '', user: alice, labels: [{ name: 'pause-resume-ignore' }] },
    sender: alice,
  }, 'deliv-paused-rule-199');

  const decider = controllableDecider();
  const dispatcher = new Dispatcher(h.store, decider.decide, () => {}, 2);
  try {
    dispatcher.start();
    await decider.reached(2);
    // Wait until initial fast-lane pass has classified all 6 remaining pending heads into deferredLlmIds.
    await waitUntil(async () => {
      const { seen } = await pgStatements(h.store, () => dispatcher.tick());
      return seen.filter(s => /FROM dispatch_events\b/.test(s)).length === 0;
    }, 5_000, 'initial fast-lane pass must finish classifying the 6 deferred heads');

    // Release 2 LLM events sequentially while 4+ deferred LLM events remain in backlog:
    // each LLM completion must NOT re-precheck the remaining still-deferred heads (only 1 rule lookup per newly
    // claimed event inside run(), NOT O(N) fast-lane prechecks across the remaining backlog!).
    const { seen: step1Sql } = await pgStatements(h.store, async () => {
      decider.release(decider.seen[0].id);
      await decider.reached(3);
      await dispatcher.tick();
    });
    const ruleQueries1 = step1Sql.filter(s => /FROM project_event_triggers[\s\S]*AND event_type =/.test(s)).length;
    assert.ok(ruleQueries1 <= 1, `releasing 1st LLM event must not re-precheck the 5 still-deferred heads (got ${ruleQueries1} rule queries)`);

    const { seen: step2Sql } = await pgStatements(h.store, async () => {
      decider.release(decider.seen[1].id);
      await decider.reached(4);
      await dispatcher.tick();
    });
    const ruleQueries2 = step2Sql.filter(s => /FROM project_event_triggers[\s\S]*AND event_type =/.test(s)).length;
    assert.ok(ruleQueries2 <= 1, `releasing 2nd LLM event must not re-precheck the 4 still-deferred heads (got ${ruleQueries2} rule queries)`);

    // Now resume the paused ignore rule via controlEventTrigger: the 'dispatch' ('rules') notification must
    // clear deferredLlmIds and settle Issue #199 immediately in the fast lane while both LLM slots stay occupied!
    const resumed = (await controlEventTrigger(h.store, adminActor, '1003', 'resume', pausedRule.id, pausedRule.revision)).trigger;
    assert.equal(resumed.state, 'active');
    await waitUntil(async () => {
      const [row] = await h.store.pg.sql`SELECT state, decision, model FROM dispatch_events WHERE delivery_id='deliv-paused-rule-199'`;
      return row?.state === 'decided' && row?.decision === 'ignore' && row?.model === null;
    }, 10_000, 'resuming a rule via controlEventTrigger must invalidate deferredLlmIds and settle Issue #199 in fast lane');

    assert.equal(decider.maxInFlight, 2, 'LLM concurrency must stay capped at 2');
    // Drain remaining events cleanly.
    for (let safety = 0; safety < 20; safety++) {
      decider.releaseAll();
      const [{ n }] = await h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events WHERE repository_id='1003' AND state IN ('pending','dispatching')`;
      if (n === 0) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const [{ left }] = await h.store.pg.sql`SELECT count(*)::int AS left FROM dispatch_events WHERE repository_id='1003' AND state IN ('pending','dispatching')`;
    assert.equal(left, 0, 'all backlog events must drain cleanly');
  } finally {
    decider.releaseAll();
    await dispatcher.close();
  }
});

test('normal-path fast-lane handoff enforces fastConcurrency bound and never exhausts a 20-connection PostgreSQL pool when applyDecision blocks (#519)', async t => {
  const store = await openStore(':memory:', randomBytes(32), { poolMax: 20 });
  t.after(() => store.closeAsync());
  const nowIso = '2026-12-29T00:00:00.000Z';
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc','Account','bot_account','{}',?)", nowIso);
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('1004','fixture/project-1004','10','acc')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,review_enabled,capability_ceiling) VALUES('1004',1,1,'comment')");

  // Seed 40 empty-option deterministic events across distinct threads in repo 1004.
  await store.pg.sql`
    INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
    SELECT 'blocked-' || n, '1004', 'key-blocked-' || n, 'issue.updated', 'github', NULL, NULL, 'blocked ' || n, '{}', '[]', '1004:blocked:' || n, 'pending', 0, ${nowIso}
    FROM generate_series(1, 40) n
  `;

  // Hold the project-configuration lock that applyDecision() acquires, simulating a slow/blocked DB write path.
  let releaseLock;
  const lockReleased = new Promise(resolve => { releaseLock = resolve; });
  let lockHeld;
  const lockReady = new Promise(resolve => { lockHeld = resolve; });
  const holder = store.pg.transaction(async tx => {
    await lockProjectConfiguration(tx, '1004');
    lockHeld();
    await lockReleased;
  });
  await lockReady;

  const concurrency = 4;
  const fastConcurrency = Math.max(concurrency * 2, 8);
  const maxInFlight = concurrency + fastConcurrency; // 12 < 20 pool connections
  const dispatcher = new Dispatcher(store, async () => assert.fail('empty-option events must never call LLM'), () => {}, concurrency);
  try {
    dispatcher.start();
    // Wait until the dispatcher saturates its bounded in-flight cap (normal + fast lane), then let several ticks run.
    await waitUntil(async () => {
      const [{ n }] = await store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events WHERE repository_id='1004' AND state='dispatching'`;
      return n >= maxInFlight;
    }, 10_000, 'dispatcher must claim up to bounded concurrency + fastConcurrency');

    // Run extra ticks to confirm no runaway claims occur past the cap.
    for (let i = 0; i < 4; i++) {
      await dispatcher.tick();
      await new Promise(resolve => setTimeout(resolve, 40));
    }

    const [{ dispatching, pending }] = await store.pg.sql`
      SELECT count(*) FILTER (WHERE state = 'dispatching')::int AS dispatching,
             count(*) FILTER (WHERE state = 'pending')::int AS pending
        FROM dispatch_events
       WHERE repository_id = '1004'
    `;
    assert.ok(
      dispatching <= maxInFlight,
      `in-flight dispatching count (${dispatching}) must stay <= concurrency + fastConcurrency (${maxInFlight})`,
    );
    assert.equal(dispatching, maxInFlight, 'exact bounded cap reached (4 normal + 8 fast)');
    assert.equal(pending, 40 - maxInFlight);

    // An unrelated query on the same 20-connection pool must still respond promptly (never starved!).
    const started = performance.now();
    const [{ ok }] = await store.pg.sql`SELECT 1 AS ok`;
    const elapsedMs = performance.now() - started;
    assert.equal(ok, 1);
    assert.ok(elapsedMs < 500, `unrelated SELECT 1 must not be starved by blocked fast-lane applyDecision (took ${elapsedMs.toFixed(1)} ms)`);

    // Release the project-configuration lock and verify all 40 events drain cleanly.
    releaseLock();
    await holder;
    await waitUntil(async () => {
      const [{ n }] = await store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events WHERE repository_id='1004' AND state IN ('pending','dispatching')`;
      return n === 0;
    }, 10_000, 'all 40 events must drain once the configuration lock releases');
    const [{ decided }] = await store.pg.sql`SELECT count(*)::int AS decided FROM dispatch_events WHERE repository_id='1004' AND state='decided' AND decision='ignore'`;
    assert.equal(decided, 40);
  } finally {
    releaseLock();
    await holder.catch(() => {});
    await dispatcher.close();
  }
});
