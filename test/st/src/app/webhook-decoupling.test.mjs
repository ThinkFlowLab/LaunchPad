import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { channelFixture, envelope, post as postFeishu } from '../../../fixtures/channel-fixture.mjs';
import { openStore, pgPlan, pgStatements, seed, storeDatabaseUrl } from '../../../fixtures/store.mjs';
import { Database } from '../../../../dist/db/database.js';
import { removeProjectRecords } from '../../../../dist/projects/removal.js';
import { RetentionCleanup } from '../../../../dist/storage/retention.js';
import { safeShutdown } from '../../../../dist/maintenance/safe-shutdown.js';
import { ChannelTurnMessages } from '../../../../dist/channels/turn-messages.js';
import { ciWebhookShard, classifyProcessingError, WebhookProcessor, webhookQueueKey, webhookQueueLane } from '../../../../dist/app/webhook-processor.js';
import { saveEventTrigger } from '../../../../dist/triggers/service.js';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { executeTaskSubscriptionTool } from '../../../../dist/tasks/event-subscriptions.js';
import { DeliveryBodyError } from '../../../../dist/storage/webhook-bodies.js';
import { dispatchPayloads } from '../../../../dist/storage/dispatch-payloads.js';
import { TaskError } from '../../../../dist/agent/common.js';
import { HttpError } from '../../../../dist/core/security.js';
import { setRepositoryPrivacy } from '../../../../dist/installations/repositories.js';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// tick() counts starts across pump passes. Hold the first wave after real claims so a
// fast completion cannot free a slot and wake another pass while tick is still running.
async function assertClaimedSlots(t, processor, ciSlots, ...priorityKeys) {
  const release = deferred();
  const keys = [];
  const runItem = processor.runItem.bind(processor);
  const held = t.mock.method(processor, 'runItem', async (item, key) => {
    keys.push(key);
    await release.promise;
    return runItem(item, key);
  });
  try {
    const expected = ciSlots + priorityKeys.length;
    assert.equal(await processor.tick(), expected);
    assert.equal(processor.stats().activeItems, expected);
    assert.equal(new Set(keys).size, expected, 'each slot must run a distinct queue');
    assert.equal(keys.filter(key => webhookQueueLane(key) === 'ci').length, ciSlots);
    assert.deepEqual(keys.filter(key => webhookQueueLane(key) !== 'ci'), priorityKeys);
  } finally {
    held.mock.restore();
    release.resolve();
  }
}

test('#1402 GitHub webhook accepts HTTP 200 without awaiting slow GitHub preflight and processes repos in parallel', async t => {
  const prReadStarted = deferred();
  const releasePrRead = deferred();
  const pull = {
    id: 700,
    number: 7,
    state: 'open',
    draft: false,
    title: 'Blocked preflight PR',
    head: { sha: 'b'.repeat(40), ref: 'feat', repo: { id: 101 } },
    base: { ref: 'main', repo: { id: 101 } },
  };
  const github = createServer((req, res) => {
    const path = new URL(req.url, 'http://fake').pathname;
    res.setHeader('Content-Type', 'application/json');
    if (path.endsWith('/installation')) {
      return res.end(JSON.stringify({ id: 9, account: { id: 10 }, permissions: { pull_requests: 'write', contents: 'write' } }));
    }
    if (path.endsWith('/access_tokens')) return res.end(JSON.stringify({ token: 'gh-tok' }));
    if (path === '/repositories/101') return res.end(JSON.stringify({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' }));
    if (path.endsWith('/pulls/7')) {
      prReadStarted.resolve();
      void releasePrRead.promise.then(() => res.end(JSON.stringify(pull)));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  github.listen(0, '127.0.0.1');
  await once(github, 'listening');
  t.after(() => new Promise(resolve => { github.close(resolve); github.closeAllConnections?.(); }));

  const h = await harness(t, undefined, { githubUrl: `http://127.0.0.1:${github.address().port}`, maxBodyBytes: 64 * 1024 });
  const { admin } = await setup(h);
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const a = await account(admin, { type: 'github_app', app_id: '1', private_key: pem, token: undefined });
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });
  await admin('/api/repositories/202/policy', 'PATCH', { review_enabled: true });

  // Open PR #7 first and mark its review succeeded so the follow-up mention needs GET /pulls/7 preflight.
  const openPayload = { repository: { id: 101 }, action: 'opened',
    pull_request: { ...pull, body: 'Archived PR body. '.repeat(256), head: { sha: 'a'.repeat(40), ref: 'feat', repo: { id: 101 } } } };
  const openPr = await h.hook(
    a.path,
    a.secret,
    'pr-7-open',
    openPayload,
    { 'X-GitHub-Event': 'pull_request' },
  );
  assert.equal(openPr.status, 200);
  assert.equal(openPr.value.tasks_created, 1);
  const openedEvent = copyGet(h.store, "SELECT * FROM dispatch_events WHERE delivery_id=? AND type='pull_request.opened'", openPr.value.record_id);
  const storedOption = JSON.parse(openedEvent.options).find(o => o.id === 'review');
  assert.match(storedOption.spec.input_ref.$dispatchBlob, /^[a-f0-9]{64}$/);
  assert.equal(storedOption.spec.input, undefined);
  assert.deepEqual(dispatchPayloads(h.store, openedEvent).options().find(o => o.id === 'review').spec.input, openPayload);
  const openedTaskId = copyGet(h.store, "SELECT id FROM tasks WHERE repository_id='101'").id;
  await seed(h.store, "UPDATE tasks SET status='succeeded' WHERE id=?", openedTaskId);

  // Send PR mention comment while GET /pulls/7 is blocked indefinitely; HTTP 200 must return immediately.
  const mentionPayload = {
    repository: { id: 101 },
    action: 'created',
    sender: { type: 'User' },
    issue: { number: 7, state: 'open', pull_request: { url: 'https://api.github.invalid/repos/fixture/project-101/pulls/7' } },
    comment: { id: 901, body: '@Agent-CI-Infra-Bot please review', html_url: 'https://github.invalid/issue/7#issuecomment-901' },
  };
  let accepted;
  try {
    accepted = await h.hookAsync(a.path, a.secret, 'pr-7-mention', mentionPayload, { 'X-GitHub-Event': 'issue_comment' });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.value.ok, true);
    assert.equal(accepted.value.accepted, true);
    assert.equal(accepted.value.queued, true);
    assert.equal(accepted.value.duplicate, false);

    // Background processor enters the GitHub preflight while HTTP 200 already succeeded.
    await prReadStarted.promise;
    const inboxWhileBlocked = copyGet(h.store, 'SELECT state FROM webhook_inbox WHERE delivery_record_id=?', accepted.value.record_id);
    assert.equal(inboxWhileBlocked.state, 'processing');
    const eventsWhileBlocked = (await admin('/api/events?repository_id=101')).value.events;
    assert.equal(eventsWhileBlocked.find(e => e.id === accepted.value.record_id).processing_result, 'queued');

    // While repo 101 is blocked on external GitHub I/O, repo 202's webhook still processes end-to-end without waiting.
    const repo202 = await h.hook(
      a.path,
      a.secret,
      'repo-202-open',
      { repository: { id: 202, full_name: 'fixture/project-202' }, action: 'opened', issue: { number: 5, title: 'Independent repo' } },
    );
    assert.equal(repo202.status, 200);
    assert.equal(repo202.value.tasks_created, 1);
  } finally {
    releasePrRead.resolve();
  }
  const settled = await h.webhooks.waitFor(accepted.value.record_id);
  assert.equal(settled.state, 'completed');
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?', openedTaskId).status, 'queued');
});

test('#1402 crash recovery replays webhook_inbox rows interrupted in processing state across restart', async t => {
  let automatic = false;
  const h = await harness(t, undefined, () => ({ webhooks: { automatic } }));
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });

  const accepted = await h.hookAsync(a.path, a.secret, 'crash-delivery', {
    repository: { id: 101, full_name: 'fixture/project-101' },
    action: 'opened',
    issue: { number: 19, title: 'Survives process crash' },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.value.queued, true);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n, 0);

  // Simulate SIGKILL after a previous process claimed the inbox row into 'processing'.
  await seed(h.store, "UPDATE webhook_inbox SET state='processing' WHERE delivery_record_id=?", accepted.value.record_id);
  await h.stop();

  automatic = true;
  await h.start();
  const recovered = await h.webhooks.waitFor(accepted.value.record_id);
  assert.equal(recovered.state, 'completed');
  assert.equal(recovered.response.tasks_created, 1);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks WHERE source_delivery_id=?', accepted.value.record_id).n, 1);
});

test('#1402 corrupt externalized delivery body marks webhook_inbox failed without infinite retry and reports processing_failed', async t => {
  const h = await harness(t, undefined, { maxBodyBytes: 64 * 1024, webhooks: { automatic: false } });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });

  const largePayload = {
    repository: { id: 101, full_name: 'fixture/project-101' },
    action: 'opened',
    issue: { number: 23, title: 'Large body', body: 'X'.repeat(4096) },
  };
  const accepted = await h.hookAsync(a.path, a.secret, 'corrupt-large', largePayload);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.value.queued, true);
  const row = copyGet(h.store, 'SELECT payload_ref FROM deliveries WHERE id=?', accepted.value.record_id);
  assert.ok(row.payload_ref, 'payload > 2 KiB should be stored in webhook-bodies directory');

  // Corrupt the externalized body file before WebhookProcessor reads it.
  writeFileSync(join(h.store.webhookBodiesDir, row.payload_ref), Buffer.from('corrupted-bytes'));
  await h.webhooks.start();
  const failed = await h.webhooks.waitFor(accepted.value.record_id);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.attempts, 1);
  assert.equal(failed.last_error, 'delivery_body_corrupt');

  const events = (await admin('/api/events?repository_id=101')).value.events;
  assert.equal(events.find(e => e.id === accepted.value.record_id).processing_result, 'processing_failed');
});

test('#1402 instant fail-closed security revocations take effect before HTTP 200 and rejections never enqueue inbox rows', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await seed(h.store, "UPDATE installed_repositories SET private=0 WHERE repository_id='101'");

  // Seed a GitHub-derived identity, grant, and active session for actor 777.
  const now = Date.now();
  await seed(h.store, "INSERT INTO principals(id,kind,active,authorization_revision) VALUES('p-777','human',1,1)");
  await seed(h.store, `INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at)
     VALUES('id-777','p-777','github','github.com','oauth','','777','alice','active',?)`,
    now,
  );
  await seed(h.store, `INSERT INTO scoped_grants(id,principal_id,project_id,scope,role,capabilities,source,policy,evidence,verified_at)
     VALUES('g-777','p-777','101','project','member','["tasks.read"]','github_derived','{}','{}',?)`,
    now,
  );
  const adminUserId = copyGet(h.store, "SELECT id FROM users WHERE username='administrator'").id;
  await seed(h.store, `INSERT INTO sessions(token_hash,user_id,csrf,expires_at,identity_id)
     VALUES('tok-777',?,'csrf-777',?,'id-777')`,
    adminUserId,
    now + 3600_000,
  );

  // Even with WebhookProcessor stopped, privatized repository and revoked authorization take effect synchronously.
  const privatized = await h.hookAsync(
    a.path,
    a.secret,
    'privatized-101',
    { action: 'privatized', repository: { id: 101, full_name: 'fixture/project-101', private: true } },
    { 'X-GitHub-Event': 'repository' },
  );
  assert.equal(privatized.status, 200);
  assert.equal(copyGet(h.store, "SELECT private FROM installed_repositories WHERE repository_id='101'").private, 1);

  const revoked = await h.hookAsync(
    a.path,
    a.secret,
    'auth-revoked-777',
    { action: 'revoked', sender: { id: 777, login: 'alice' } },
    { 'X-GitHub-Event': 'github_app_authorization' },
  );
  assert.equal(revoked.status, 200);
  assert.equal(copyGet(h.store, "SELECT status FROM external_identities WHERE id='id-777'").status, 'revoked');
  assert.ok(copyGet(h.store, "SELECT revoked_at FROM scoped_grants WHERE id='g-777'").revoked_at);
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM sessions WHERE identity_id='id-777'").n, 0);

  // Rejected deliveries (401, 400, 404, 413) never enqueue webhook_inbox rows.
  const beforeInbox = copyGet(h.store, 'SELECT count(*) n FROM webhook_inbox').n;
  assert.equal((await h.hookAsync(a.path, 'wrong-secret', 'bad-sig', { repository: { id: 101 } })).status, 401);
  assert.equal((await h.hookAsync(a.path, a.secret, 'bad-json', '{not-json')).status, 400);
  assert.equal((await h.hookAsync('/hooks/github/' + 'a'.repeat(48) + '/' + 'b'.repeat(48), a.secret, 'missing-ep', {})).status, 404);
  assert.equal((await h.hookAsync(a.path, a.secret, 'too-big', 'z'.repeat(4096))).status, 413);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM webhook_inbox').n, beforeInbox);
});

test('#1402 SafeShutdown pauses new webhook_inbox claims while still accepting HTTP 200 and resumes on cancel', async t => {
  t.after(() => safeShutdown.reset());
  const h = await harness(t);
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });

  safeShutdown.attach(h.store, 60_000);
  safeShutdown.begin({ by: 'test', waitMs: 60_000 });
  assert.equal(safeShutdown.current.state, 'paused');

  // Inbound webhook acceptance still commits HTTP 200 while paused, leaving processing queued.
  const accepted = await h.hookAsync(a.path, a.secret, 'during-pause', {
    repository: { id: 101, full_name: 'fixture/project-101' },
    action: 'opened',
    issue: { number: 31, title: 'Arrived during safe shutdown' },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.value.queued, true);
  assert.equal(await h.webhooks.tick(), 0, 'WebhookProcessor must not claim pending rows while safeShutdown is pausing');
  assert.equal(copyGet(h.store, 'SELECT state FROM webhook_inbox WHERE delivery_record_id=?', accepted.value.record_id).state, 'pending');
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n, 0);

  // Lifting the pause wakes WebhookProcessor via safeShutdown.onResume() and processes the queued delivery.
  safeShutdown.cancel('test');
  const settled = await h.webhooks.waitFor(accepted.value.record_id);
  assert.equal(settled.state, 'completed');
  assert.equal(settled.response.tasks_created, 1);
});

test('#1402 RetentionCleanup protects pending webhook_inbox delivery bodies, prunes old terminal rows, and ProjectRemoval cleans webhook_inbox', async t => {
  const h = await harness(t, undefined, { maxBodyBytes: 64 * 1024, webhooks: { automatic: false } });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');

  const makePayload = (repoId, number) => ({
    repository: { id: Number(repoId), full_name: `fixture/project-${repoId}` },
    action: 'opened',
    issue: { number, title: `Retention ${number}`, body: 'R'.repeat(4096) },
  });

  const pendingDelivery = await h.hookAsync(a.path, a.secret, 'ret-pending', makePayload('101', 1));
  const completedDelivery = await h.hookAsync(a.path, a.secret, 'ret-done', makePayload('202', 2));
  assert.equal(pendingDelivery.status, 200);
  assert.equal(completedDelivery.status, 200);

  // Process only 202's delivery, leaving 101's pending in webhook_inbox.
  const oldIso = new Date(Date.now() - 40 * 24 * 3600_000).toISOString();
  const oldMs = Date.now() - 40 * 24 * 3600_000;
  await seed(h.store, "UPDATE webhook_inbox SET state='completed', updated_at=? WHERE delivery_record_id=?", oldMs, completedDelivery.value.record_id);
  await seed(h.store, 'UPDATE deliveries SET received_at=? WHERE id IN (?,?)', oldIso, pendingDelivery.value.record_id, completedDelivery.value.record_id);

  await admin('/api/storage/retention', 'PUT', { webhook_payload_days: 7 });
  const retention = new RetentionCleanup(h.store, undefined, { batch: 50 });
  const summary = await retention.run();
  assert.equal(summary.webhook_inbox.count, 1, 'old completed webhook_inbox row should be pruned');

  // Pending inbox row's body must remain intact; completed old row's body must be cleared and inbox row removed.
  const kept = copyGet(h.store, 'SELECT payload_ref,payload_removed_at FROM deliveries WHERE id=?', pendingDelivery.value.record_id);
  assert.ok(kept.payload_ref && kept.payload_removed_at === null, 'pending webhook_inbox delivery body must not be stripped');
  const cleared = copyGet(h.store, 'SELECT payload_ref,payload_removed_at FROM deliveries WHERE id=?', completedDelivery.value.record_id);
  assert.equal(cleared.payload_ref, null);
  assert.ok(cleared.payload_removed_at);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM webhook_inbox WHERE delivery_record_id=?', completedDelivery.value.record_id).n, 0);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM webhook_inbox WHERE delivery_record_id=?', pendingDelivery.value.record_id).n, 1);

  // ProjectRemoval deletes pending webhook_inbox rows for project 101 without FK errors, and allows clean re-activation.
  await removeProjectRecords(h.store, '101', { files: true });
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM webhook_inbox WHERE repository_id='101'").n, 0);
  await repository(admin, a.id, '101');
  assert.ok(copyGet(h.store, "SELECT id FROM repositories WHERE id='101'"));
});

test('#1402 inbox hot paths use indexes and Feishu accepts while outbound APIs are blocked', async t => {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  new ChannelTurnMessages(store);

  // webhook_inbox hot queries reach their rows through the inbox's partial indexes, never by scanning terminal rows.
  const whHeads = await pgPlan(store, "SELECT DISTINCT ON (queue_key) seq FROM webhook_inbox WHERE state IN ('pending', 'processing') ORDER BY queue_key, seq");
  // Only open rows are read; sorting them by queue is bounded by the open backlog, not by the table.
  assert.match(whHeads, /webhook_inbox_queue_open/, whHeads);
  assert.doesNotMatch(whHeads, /Seq Scan/, whHeads);
  const whHead = await pgPlan(store, "SELECT seq FROM webhook_inbox WHERE queue_key = $1 AND state IN ('pending', 'processing') ORDER BY seq LIMIT 1");
  assert.match(whHead, /webhook_inbox_queue_open/, whHead);
  assert.doesNotMatch(whHead, /Sort/, whHead);
  const whRepo = await pgPlan(store, 'SELECT delivery_record_id FROM webhook_inbox WHERE repository_id = $1');
  assert.match(whRepo, /webhook_inbox_repository/, whRepo);
  const whPrune = await pgPlan(store, "SELECT seq FROM webhook_inbox WHERE state IN ('completed', 'failed') AND updated_at < $1 ORDER BY updated_at, seq LIMIT 500");
  assert.match(whPrune, /webhook_inbox_terminal/, whPrune);
  assert.doesNotMatch(whPrune, /Sort/, whPrune);

  // Feishu channel_inbox hot queries: active tick, unique dedup lookups, and recovery lookup. An empty table's plans tie
  // between the two unique indexes; a few thousand analyzed rows, mostly finished, are what a running inbox holds.
  await store.pg.sql`INSERT INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,created_at,chat_ref)
    SELECT 'noise-' || i, 'c' || (i % 5), 'e' || i, 'k' || i, '', CASE WHEN i % 100 = 0 THEN 'queued' ELSE 'completed' END, i, 'chat' || (i % 50)
    FROM generate_series(1, 3000) i`;
  await store.pg.sql`ANALYZE channel_inbox`;
  const fsActive = await pgPlan(store, "SELECT * FROM channel_inbox WHERE state IN ('queued','submitted') ORDER BY created_at, seq LIMIT 50", { bitmap: false });
  assert.match(fsActive, /channel_inbox_active/, fsActive);
  assert.doesNotMatch(fsActive, /Sort/, fsActive);

  const fsEventDedup = await pgPlan(store, "SELECT id,state FROM channel_inbox WHERE connector_id=$1 AND event_id=$2");
  assert.match(fsEventDedup, /channel_inbox_connector_id_event_id_key/, fsEventDedup);

  const fsKeyDedup = await pgPlan(store, "SELECT id,state FROM channel_inbox WHERE connector_id=$1 AND dedup_key=$2");
  assert.match(fsKeyDedup, /channel_inbox_connector_id_dedup_key_key/, fsKeyDedup);

  // The chat's pending index, or a skip scan of the nearly unique dedup key over the few connectors: both read a handful of rows.
  const fsRecoverChat = await pgPlan(store, "SELECT 1 FROM channel_inbox WHERE chat_ref=$1 AND dedup_key=$2");
  assert.match(fsRecoverChat, /Index (Only )?Scan using (channel_inbox_chat_pending|channel_inbox_connector_id_dedup_key_key)/, fsRecoverChat);
  assert.doesNotMatch(fsRecoverChat, /Seq Scan/, fsRecoverChat);

  // Verify Feishu inbound HTTP acceptance returns HTTP 200 immediately even while outbound Feishu APIs are blocked.
  const f = await channelFixture(t);
  const blockOutbound = deferred();
  try {
    f.wire.state.authGate = blockOutbound.promise;
    f.wire.state.profileGate = blockOutbound.promise;
    const sentBefore = f.wire.sent.length;
    const accepted = await postFeishu(f.h, f.id, envelope('测试快速入站确认'), { signal: AbortSignal.timeout(5000) });
    assert.equal(accepted.status, 200);
    assert.ok(accepted.value.operation_id);
    assert.equal(f.wire.sent.length, sentBefore, 'Feishu inbound acceptance must acknowledge without sending outbound messages');
    // The inbox consumer can start authentication before the client observes HTTP 200.
    // The gate guarantees authentication has not returned when the delivery is acknowledged.
    // Duplicate delivery returns duplicate: true via indexed lookup.
    const data = envelope('重复投递测试');
    const first = await postFeishu(f.h, f.id, data);
    const dup = await postFeishu(f.h, f.id, data);
    assert.equal(first.status, 200);
    assert.equal(dup.status, 200);
    assert.equal(dup.value.duplicate, true);
    assert.equal(dup.value.operation_id, first.value.operation_id);
  } finally {
    // Release outbound gates before channelFixture's t.after(() => h.stop()) awaits channels.drain().
    blockOutbound.resolve();
  }
});

test('#1402 transient GitHub 429 Retry-After stays pending past maxAttempts, honors Retry-After, and recovers without event loss', async t => {
  let pr7Mode = 'rate_limit';
  const pull7 = {
    id: 707,
    number: 7,
    state: 'open',
    draft: false,
    title: 'Rate-limited PR',
    head: { sha: 'c'.repeat(40), ref: 'feat', repo: { id: 101 } },
    base: { ref: 'main', repo: { id: 101 } },
  };
  const github = createServer((req, res) => {
    const path = new URL(req.url, 'http://fake').pathname;
    res.setHeader('Content-Type', 'application/json');
    if (path.endsWith('/installation')) {
      return res.end(JSON.stringify({ id: 9, account: { id: 10 }, permissions: { pull_requests: 'write', contents: 'write' } }));
    }
    if (path.endsWith('/access_tokens')) return res.end(JSON.stringify({ token: 'gh-tok' }));
    if (path === '/repositories/101') return res.end(JSON.stringify({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' }));
    if (path.endsWith('/pulls/7')) {
      if (pr7Mode === 'rate_limit') {
        res.statusCode = 429;
        res.setHeader('Retry-After', '3600');
        return res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
      }
      return res.end(JSON.stringify(pull7));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: 'Not Found' }));
  });
  github.listen(0, '127.0.0.1');
  await once(github, 'listening');
  t.after(() => new Promise(resolve => { github.close(resolve); github.closeAllConnections?.(); }));

  let clock = Date.now();
  const h = await harness(t, undefined, {
    githubUrl: `http://127.0.0.1:${github.address().port}`,
    webhooks: { retryBaseMs: 10, retryMaxMs: 50, maxAttempts: 2, now: () => clock },
  });
  const { admin } = await setup(h);
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const a = await account(admin, { type: 'github_app', app_id: '1', private_key: pem, token: undefined });
  await repository(admin, a.id, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });

  // Open PR #7 and mark it succeeded so a follow-up mention triggers GET /pulls/7 preflight.
  const openPr = await h.hook(
    a.path,
    a.secret,
    'pr-7-rl-open',
    { repository: { id: 101 }, action: 'opened', pull_request: { ...pull7, head: { sha: 'a'.repeat(40), ref: 'feat', repo: { id: 101 } } } },
    { 'X-GitHub-Event': 'pull_request' },
  );
  assert.equal(openPr.value.tasks_created, 1);
  const taskId = copyGet(h.store, "SELECT id FROM tasks WHERE repository_id='101'").id;
  await seed(h.store, "UPDATE tasks SET status='succeeded' WHERE id=?", taskId);

  const mention = {
    repository: { id: 101 },
    action: 'created',
    sender: { type: 'User' },
    issue: { number: 7, state: 'open', pull_request: { url: 'https://api.github.invalid/repos/fixture/project-101/pulls/7' } },
    comment: { id: 911, body: '@Agent-CI-Infra-Bot re-review after rate limit', html_url: 'https://github.invalid/issue/7#issuecomment-911' },
  };
  const accepted = await h.hookAsync(a.path, a.secret, 'pr-7-rl-mention', mention, { 'X-GitHub-Event': 'issue_comment' });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.value.queued, true);

  // Attempt 1 hits HTTP 429 + Retry-After: 3600; next_attempt_at must honor the full 3600s instead of clamping to retryMaxMs=50.
  const first = await h.webhooks.waitFor(accepted.value.record_id);
  assert.equal(first.state, 'pending');
  assert.equal(first.attempts, 1);
  assert.equal(first.last_error, 'github_rate_limited');
  assert.ok(first.next_attempt_at >= clock + 3_500_000, `expected Retry-After ~3600s, got ${first.next_attempt_at - clock}ms`);

  // Keep hitting transient 429s well beyond maxAttempts=2 (up to 5 attempts); the event must NEVER become terminal 'failed'.
  for (let expectedAttempts = 2; expectedAttempts <= 5; expectedAttempts++) {
    const before = copyGet(h.store, 'SELECT state,attempts,next_attempt_at FROM webhook_inbox WHERE delivery_record_id=?', accepted.value.record_id);
    if (expectedAttempts % 2 === 0) {
      // Simulate rate-limit bucket clearing so the request hits the fake GitHub 429 + Retry-After again.
      await seed(h.store, 'DELETE FROM github_rate_limits');
    }
    clock = Number(before.next_attempt_at);
    await h.webhooks.drain(15_000, clock);
    const after = copyGet(h.store, 'SELECT state,attempts,next_attempt_at,last_error FROM webhook_inbox WHERE delivery_record_id=?', accepted.value.record_id);
    assert.equal(after.state, 'pending', `attempt ${expectedAttempts} must remain pending on transient rate limit`);
    assert.equal(after.attempts, expectedAttempts);
    assert.equal(after.last_error, 'github_rate_limited');
    assert.ok(Number(after.next_attempt_at) > clock, 'next_attempt_at must advance past current clock');
  }
  const eventsWhileLimited = (await admin('/api/events?repository_id=101')).value.events;
  assert.equal(eventsWhileLimited.find(e => e.id === accepted.value.record_id).processing_result, 'queued');

  // Once GitHub recovers (200) and the backoff window elapses, the accepted event completes and re-queues the review task.
  pr7Mode = 'ok';
  await seed(h.store, 'DELETE FROM github_rate_limits');
  const beforeRecover = copyGet(h.store, 'SELECT next_attempt_at FROM webhook_inbox WHERE delivery_record_id=?', accepted.value.record_id);
  clock = Number(beforeRecover.next_attempt_at);
  await h.webhooks.drain(15_000, clock);

  const recovered = copyGet(h.store, 'SELECT state,attempts,last_error FROM webhook_inbox WHERE delivery_record_id=?', accepted.value.record_id);
  assert.equal(recovered.state, 'completed');
  assert.equal(recovered.attempts, 6);
  assert.equal(recovered.last_error, null);
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?', taskId).status, 'queued');

  // By contrast, a non-retryable permanent 404 on preflight still fails immediately without wedging the repo queue.
  const openPr99 = await h.hook(
    a.path,
    a.secret,
    'pr-99-open',
    { repository: { id: 101 }, action: 'opened', pull_request: { ...pull7, id: 799, number: 99, head: { sha: 'd'.repeat(40), ref: 'gone', repo: { id: 101 } } } },
    { 'X-GitHub-Event': 'pull_request' },
  );
  assert.equal(openPr99.value.tasks_created, 1);
  const task99 = copyGet(h.store, "SELECT id FROM tasks WHERE repository_id='101' AND id<>?", taskId).id;
  await seed(h.store, "UPDATE tasks SET status='succeeded' WHERE id=?", task99);

  const missingMention = await h.hookAsync(
    a.path,
    a.secret,
    'pr-99-404-mention',
    {
      repository: { id: 101 },
      action: 'created',
      sender: { type: 'User' },
      issue: { number: 99, state: 'open', pull_request: { url: 'https://api.github.invalid/repos/fixture/project-101/pulls/99' } },
      comment: { id: 999, body: '@Agent-CI-Infra-Bot check missing pr', html_url: 'https://github.invalid/issue/99#issuecomment-999' },
    },
    { 'X-GitHub-Event': 'issue_comment' },
  );
  const failed404 = await h.webhooks.waitFor(missingMention.value.record_id);
  assert.equal(failed404.state, 'failed');
  assert.equal(failed404.attempts, 1);
  assert.equal(failed404.last_error, 'github_permission_404');
  assert.equal(failed404.response.review_outcome, 'processing_failed');

  // Verify error-tier classification for transient body/network/SQLite/408/5xx vs permanent vs unexpected bounded errors.
  assert.equal(classifyProcessingError(new DeliveryBodyError('delivery_body_unreadable', 'x', { cause: Object.assign(new Error('too many open files'), { code: 'EMFILE' }) })).kind, 'transient');
  assert.equal(classifyProcessingError(new DeliveryBodyError('delivery_body_unreadable', 'x', { cause: Object.assign(new Error('table overflow'), { code: 'ENFILE' }) })).kind, 'transient');
  assert.equal(classifyProcessingError(new DeliveryBodyError('delivery_body_missing', 'x')).kind, 'permanent');
  assert.equal(classifyProcessingError(new TaskError('github_http_408', 'failed')).kind, 'transient');
  assert.equal(classifyProcessingError(new TaskError('github_rate_limited', 'retry_wait', '', 3_600_000)).retryAfterMs, 3_600_000);
  assert.equal(classifyProcessingError(new HttpError(503, 'upstream_down')).kind, 'transient');
  assert.equal(classifyProcessingError(new HttpError(400, 'bad_request')).kind, 'permanent');
  for (const code of ['40001', '40P01', '55P03'])
    assert.equal(classifyProcessingError(Object.assign(new Error('database contention'), { code })).kind, 'transient');
  assert.equal(classifyProcessingError(Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })).kind, 'transient');
  assert.equal(classifyProcessingError(new SyntaxError('bad json')).kind, 'permanent');
  assert.equal(classifyProcessingError(new Error('unexpected runtime failure')).kind, 'bounded_retry');
});

test('#1402 per-repository FIFO head-of-line wait prevents later deliveries from overtaking a retrying delivery while other repos proceed', async t => {
  let failPull7 = true;
  const pull7 = {
    id: 710,
    number: 7,
    state: 'open',
    draft: false,
    title: 'FIFO PR',
    head: { sha: 'e'.repeat(40), ref: 'fifo', repo: { id: 101 } },
    base: { ref: 'main', repo: { id: 101 } },
  };
  const github = createServer((req, res) => {
    const path = new URL(req.url, 'http://fake').pathname;
    res.setHeader('Content-Type', 'application/json');
    if (path.endsWith('/installation')) {
      return res.end(JSON.stringify({ id: 9, account: { id: 10 }, permissions: { pull_requests: 'write', contents: 'write' } }));
    }
    if (path.endsWith('/access_tokens')) return res.end(JSON.stringify({ token: 'gh-tok' }));
    if (path === '/repositories/101') return res.end(JSON.stringify({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' }));
    if (path.endsWith('/pulls/7')) {
      if (failPull7) {
        res.statusCode = 500;
        return res.end(JSON.stringify({ message: 'Internal Server Error' }));
      }
      return res.end(JSON.stringify(pull7));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  github.listen(0, '127.0.0.1');
  await once(github, 'listening');
  t.after(() => new Promise(resolve => { github.close(resolve); github.closeAllConnections?.(); }));

  let clock = Date.now();
  const h = await harness(t, undefined, {
    githubUrl: `http://127.0.0.1:${github.address().port}`,
    webhooks: { retryBaseMs: 5_000, retryMaxMs: 60_000, now: () => clock },
  });
  const { admin } = await setup(h);
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const a = await account(admin, { type: 'github_app', app_id: '1', private_key: pem, token: undefined });
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });
  await admin('/api/repositories/202/policy', 'PATCH', { review_enabled: true });

  // Open PR #7 and finish its review so Delivery A needs GET /pulls/7 preflight.
  const openPr = await h.hook(
    a.path,
    a.secret,
    'pr-7-fifo-open',
    { repository: { id: 101 }, action: 'opened', pull_request: { ...pull7, head: { sha: 'a'.repeat(40), ref: 'fifo', repo: { id: 101 } } } },
    { 'X-GitHub-Event': 'pull_request' },
  );
  assert.equal(openPr.value.tasks_created, 1);
  const prTaskId = copyGet(h.store, "SELECT id FROM tasks WHERE repository_id='101'").id;
  await seed(h.store, "UPDATE tasks SET status='succeeded' WHERE id=?", prTaskId);

  // Record the commit order of the completions of the three deliveries below.
  await h.store.pg.sql.unsafe(`
    CREATE TABLE fifo_completion_log(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, delivery_record_id text NOT NULL);
    CREATE FUNCTION log_webhook_complete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO fifo_completion_log(delivery_record_id) VALUES (NEW.delivery_record_id); RETURN NULL; END $$;
    CREATE TRIGGER log_webhook_complete AFTER UPDATE OF state ON webhook_inbox FOR EACH ROW WHEN (NEW.state = 'completed')
      EXECUTE FUNCTION log_webhook_complete();
  `);

  // Delivery A for repo 101 hits transient GitHub 500 and is scheduled for backoff retry (next_attempt_at = clock + 5000).
  const deliveryA = await h.hookAsync(
    a.path,
    a.secret,
    'repo-101-fifo-a',
    {
      repository: { id: 101 },
      action: 'created',
      sender: { type: 'User' },
      issue: { number: 7, state: 'open', pull_request: { url: 'https://api.github.invalid/repos/fixture/project-101/pulls/7' } },
      comment: { id: 921, body: '@Agent-CI-Infra-Bot fifo check', html_url: 'https://github.invalid/issue/7#issuecomment-921' },
    },
    { 'X-GitHub-Event': 'issue_comment' },
  );
  const aAfterFail = await h.webhooks.waitFor(deliveryA.value.record_id);
  assert.equal(aAfterFail.state, 'pending');
  assert.equal(aAfterFail.attempts, 1);
  assert.equal(aAfterFail.last_error, 'github_http_500');
  assert.ok(aAfterFail.next_attempt_at >= clock + 5_000);

  // While Delivery A is waiting in retry backoff, Delivery B arrives for the SAME repo 101 and Delivery C arrives for repo 202.
  const deliveryB = await h.hookAsync(a.path, a.secret, 'repo-101-fifo-b', {
    repository: { id: 101, full_name: 'fixture/project-101' },
    action: 'opened',
    issue: { number: 55, title: 'Must wait behind retrying Delivery A' },
  });
  const deliveryC = await h.hookAsync(a.path, a.secret, 'repo-202-fifo-c', {
    repository: { id: 202, full_name: 'fixture/project-202' },
    action: 'opened',
    issue: { number: 66, title: 'Independent repo must not be blocked' },
  });

  // Drain at current clock: Delivery C completes immediately while Delivery B MUST NOT overtake Delivery A.
  await h.webhooks.drain(15_000, clock);
  const rowA = copyGet(h.store, 'SELECT state,attempts,next_attempt_at FROM webhook_inbox WHERE delivery_record_id=?', deliveryA.value.record_id);
  const rowB = copyGet(h.store, 'SELECT state,attempts FROM webhook_inbox WHERE delivery_record_id=?', deliveryB.value.record_id);
  const rowC = copyGet(h.store, 'SELECT state,attempts FROM webhook_inbox WHERE delivery_record_id=?', deliveryC.value.record_id);
  assert.equal(rowC.state, 'completed', 'repo 202 must proceed without cross-repo head-of-line blocking');
  assert.equal(rowA.state, 'pending');
  assert.equal(rowA.attempts, 1);
  assert.equal(rowB.state, 'pending', 'later delivery for repo 101 must wait behind retrying earlier delivery');
  assert.equal(rowB.attempts, 0, 'Delivery B must not even be attempted ahead of Delivery A');
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM tasks WHERE source_delivery_id=?", deliveryB.value.record_id).n, 0);
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM tasks WHERE source_delivery_id=?", deliveryC.value.record_id).n, 1);

  // Recover GitHub and advance clock to A's retry time: A must complete strictly BEFORE B.
  failPull7 = false;
  clock = Number(rowA.next_attempt_at);
  await h.webhooks.drain(15_000, clock);

  assert.equal(copyGet(h.store, 'SELECT state FROM webhook_inbox WHERE delivery_record_id=?', deliveryA.value.record_id).state, 'completed');
  assert.equal(copyGet(h.store, 'SELECT state FROM webhook_inbox WHERE delivery_record_id=?', deliveryB.value.record_id).state, 'completed');
  assert.equal(copyGet(h.store, 'SELECT status FROM tasks WHERE id=?', prTaskId).status, 'queued');
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks WHERE source_delivery_id=?', deliveryB.value.record_id).n, 1);

  const completionOrder = (await h.store.pg.sql`SELECT delivery_record_id FROM fifo_completion_log ORDER BY id`).map(r => r.delivery_record_id);
  assert.deepEqual(completionOrder, [deliveryC.value.record_id, deliveryA.value.record_id, deliveryB.value.record_id]);
});

test('#364 interactive lane bypasses CI backlog and legacy repo queue, respects priority order and reserved slot', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false, concurrency: 1 } });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });

  await h.store.pg.sql.unsafe(`
    CREATE TABLE lane_completion_log(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, delivery_record_id text NOT NULL, queue_key text NOT NULL);
    CREATE FUNCTION log_lane_complete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO lane_completion_log(delivery_record_id, queue_key) VALUES (NEW.delivery_record_id, NEW.queue_key); RETURN NULL; END $$;
    CREATE TRIGGER log_lane_complete AFTER UPDATE OF state ON webhook_inbox FOR EACH ROW WHEN (NEW.state = 'completed')
      EXECUTE FUNCTION log_lane_complete();
  `);

  const sha = 'a'.repeat(40);
  // 1. Seed a legacy pre-upgrade bare `repo:101` row (earliest seq) simulating existing CI backlog before upgrade.
  const legacyId = 'legacy-ci-row-1';
  const legacyPayload = JSON.stringify({
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    check_run: { id: 1, name: 'legacy-job', head_sha: sha, status: 'completed', conclusion: 'success' },
  });
  await h.store.pg.sql`INSERT INTO deliveries (id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate, received_at, http_status,
    request_headers, payload, body_complete, response) VALUES (${legacyId}, ${a.id}, ${a.endpoints[0].id}, '101', 'legacy-1', 'check_run', 'check_run.completed',
    'accepted', 0, now(), 200, '{}', ${Buffer.from(legacyPayload)}, 1, '{"ok":true,"queued":true}')`;
  await h.store.pg.sql`INSERT INTO webhook_inbox (delivery_record_id, queue_key, account_id, endpoint_id, repository_id, delivery_id, event, action, state, created_at, updated_at)
    VALUES (${legacyId}, 'repo:101', ${a.id}, ${a.endpoints[0].id}, '101', 'legacy-1', 'check_run', 'completed', 'pending', ${Date.now() - 60_000}, ${Date.now() - 60_000})`;

  // 2. Enqueue new CI events (`repo:101:ci`), then a default-lane event (`repo:101:default`), then an interactive
  //    `issue_comment.created` (`repo:101:interactive`) LAST so it has the highest seq.
  const ci1 = await h.hookAsync(a.path, a.secret, 'ci-storm-1', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    check_run: { id: 10, name: 'ci-1', head_sha: sha, status: 'completed', conclusion: 'success' },
  }, { 'X-GitHub-Event': 'check_run' });
  const ci2 = await h.hookAsync(a.path, a.secret, 'ci-storm-2', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    check_run: { id: 11, name: 'ci-2', head_sha: sha, status: 'completed', conclusion: 'success' },
  }, { 'X-GitHub-Event': 'check_run' });
  const defPush = await h.hookAsync(a.path, a.secret, 'default-push-1', {
    ref: 'refs/heads/main',
    after: sha,
    repository: { id: 101, full_name: 'fixture/project-101' },
    commits: [],
  }, { 'X-GitHub-Event': 'push' });
  const comment = await h.hookAsync(a.path, a.secret, 'human-comment-1', {
    action: 'created',
    repository: { id: 101, full_name: 'fixture/project-101' },
    sender: { id: 50, login: 'alice', type: 'User' },
    issue: { number: 42, title: 'Urgent bug', state: 'open', user: { id: 50, login: 'alice', type: 'User' } },
    comment: { id: 4201, body: '@bob please take a look', user: { id: 50, login: 'alice', type: 'User' }, html_url: 'https://github.com/fixture/project-101/issues/42#issuecomment-4201' },
  }, { 'X-GitHub-Event': 'issue_comment' });

  const expectedCiQueueKey = webhookQueueKey('101', a.id, 'check_run', { check_run: { id: 10, head_sha: sha } });
  assert.match(expectedCiQueueKey, /^repo:101:ci:[0-7]$/);
  assert.equal(copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', ci1.value.record_id).queue_key, expectedCiQueueKey);
  assert.equal(copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', ci2.value.record_id).queue_key, expectedCiQueueKey);
  assert.equal(copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', defPush.value.record_id).queue_key, webhookQueueKey('101', a.id, 'push'));
  assert.equal(copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', comment.value.record_id).queue_key, webhookQueueKey('101', a.id, 'issue_comment'));

  // With concurrency=1, the first tick MUST claim interactive ahead of default, ci, and legacy despite higher seq!
  await h.webhooks.tick();
  const commentSettled = await h.webhooks.waitFor(comment.value.record_id);
  assert.equal(commentSettled.state, 'completed');
  const [feedRow] = await h.store.pg.sql`SELECT event_type, dedup_key FROM channel_event_feed WHERE event_type='issue.commented' AND dedup_key='issue_comment:4201'`;
  assert.ok(feedRow, 'interactive issue_comment must reach channel_event_feed immediately');

  // Drain remaining items and verify exact priority order: interactive -> default -> ci (FIFO) -> legacy!
  await h.webhooks.drain();
  const order = (await h.store.pg.sql`SELECT delivery_record_id, queue_key FROM lane_completion_log ORDER BY id`).map(r => [r.delivery_record_id, r.queue_key]);
  assert.deepEqual(order, [
    [comment.value.record_id, 'repo:101:interactive'],
    [defPush.value.record_id, 'repo:101:default'],
    [ci1.value.record_id, expectedCiQueueKey],
    [ci2.value.record_id, expectedCiQueueKey],
    [legacyId, 'repo:101'],
  ]);

  // Verify low-priority slot reservation with concurrency=2: 2 ready CI repos only occupy 1 slot so interactive gets the 2nd slot.
  await repository(admin, a.id, '202');
  const slowProcessor = new WebhookProcessor(h.store, { concurrency: 2 });
  t.after(() => slowProcessor.close());
  const c101 = await h.hookAsync(a.path, a.secret, 'slot-ci-101', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    check_run: { id: 201, name: 'slot-a', head_sha: sha, status: 'completed', conclusion: 'success' },
  }, { 'X-GitHub-Event': 'check_run' });
  const c202 = await h.hookAsync(a.path, a.secret, 'slot-ci-202', {
    action: 'completed',
    repository: { id: 202, full_name: 'fixture/project-202' },
    check_run: { id: 202, name: 'slot-b', head_sha: sha, status: 'completed', conclusion: 'success' },
  }, { 'X-GitHub-Event': 'check_run' });
  assert.equal(c101.value.queued, true);
  assert.equal(c202.value.queued, true);
  await assertClaimedSlots(t, slowProcessor, 1);
  await slowProcessor.drain();

  // With 1 interactive + 2 CI lanes ready simultaneously and concurrency=2, tick() claims 1 interactive + 1 CI = 2!
  await h.hookAsync(a.path, a.secret, 'slot-mix-ci-101', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    check_run: { id: 203, name: 'slot-c', head_sha: sha, status: 'completed', conclusion: 'success' },
  }, { 'X-GitHub-Event': 'check_run' });
  await h.hookAsync(a.path, a.secret, 'slot-mix-ci-202', {
    action: 'completed',
    repository: { id: 202, full_name: 'fixture/project-202' },
    check_run: { id: 204, name: 'slot-d', head_sha: sha, status: 'completed', conclusion: 'success' },
  }, { 'X-GitHub-Event': 'check_run' });
  await h.hookAsync(a.path, a.secret, 'slot-mix-int-101', {
    action: 'opened',
    repository: { id: 101, full_name: 'fixture/project-101' },
    sender: { id: 50, login: 'alice', type: 'User' },
    issue: { number: 78, title: 'Uses reserved fast-lane slot', state: 'open', user: { id: 50, login: 'alice', type: 'User' } },
  }, { 'X-GitHub-Event': 'issues' });
  await assertClaimedSlots(t, slowProcessor, 1, 'repo:101:interactive');
  await slowProcessor.drain();

  // Verify same-repo CI backoff NEVER blocks interactive lane on the same repository.
  const blockedCi = await h.hookAsync(a.path, a.secret, 'ci-backoff-101', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    check_run: { id: 301, name: 'stuck', head_sha: sha, status: 'completed', conclusion: 'success' },
  }, { 'X-GitHub-Event': 'check_run' });
  const farFuture = Date.now() + 3_600_000;
  await seed(h.store, 'UPDATE webhook_inbox SET next_attempt_at=? WHERE delivery_record_id=?', farFuture, blockedCi.value.record_id);
  const urgentIssue = await h.hookAsync(a.path, a.secret, 'urgent-issue-101', {
    action: 'opened',
    repository: { id: 101, full_name: 'fixture/project-101' },
    sender: { id: 50, login: 'alice', type: 'User' },
    issue: { number: 77, title: 'Not blocked by CI backoff', state: 'open', user: { id: 50, login: 'alice', type: 'User' } },
  }, { 'X-GitHub-Event': 'issues' });
  await h.webhooks.drain();
  assert.equal(copyGet(h.store, 'SELECT state FROM webhook_inbox WHERE delivery_record_id=?', urgentIssue.value.record_id).state, 'completed');
  assert.equal(copyGet(h.store, 'SELECT state FROM webhook_inbox WHERE delivery_record_id=?', blockedCi.value.record_id).state, 'pending');
});

test('#364 zero-consumer webhooks skip webhook_inbox while preserving deliveries, dedup, public boards, and dynamic subscribers', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');
  await admin('/api/repositories/202/policy', 'PATCH', { enabled: false });

  // 1. Registered enabled repo (101): intermediate workflow_job, check_suite.requested, ping, and unconsumed events skip inbox.
  const skippedRegistered = [
    ['wf-job-queued', 'workflow_job', { action: 'queued', repository: { id: 101 }, workflow_job: { id: 1, run_id: 10, status: 'queued' } }],
    ['wf-job-progress', 'workflow_job', { action: 'in_progress', repository: { id: 101 }, workflow_job: { id: 1, run_id: 10, status: 'in_progress' } }],
    ['cs-requested', 'check_suite', { action: 'requested', repository: { id: 101 }, check_suite: { id: 2, status: 'queued' } }],
    ['reg-ping', 'ping', { repository: { id: 101 }, zen: 'ok' }],
    ['reg-create', 'create', { repository: { id: 101 }, ref_type: 'branch', ref: 'tmp' }],
  ];
  for (const [deliveryId, event, body] of skippedRegistered) {
    const res = await h.hookAsync(a.path, a.secret, deliveryId, body, { 'X-GitHub-Event': event });
    assert.equal(res.status, 200, deliveryId);
    assert.equal(res.value.queued, false, `${deliveryId} should not enqueue into webhook_inbox`);
    assert.equal(copyGet(h.store, 'SELECT count(*) n FROM webhook_inbox WHERE delivery_id=?', deliveryId).n, 0);
    assert.equal(copyGet(h.store, 'SELECT count(*) n FROM deliveries WHERE delivery_id=?', deliveryId).n, 1);
    assert.equal(copyGet(h.store, 'SELECT count(*) n FROM processed_deliveries WHERE delivery_id=?', deliveryId).n, 1);
  }
  // Redelivering a skipped delivery still deduplicates via processed_deliveries!
  const redelivered = await h.hookAsync(a.path, a.secret, 'wf-job-queued', skippedRegistered[0][2], { 'X-GitHub-Event': 'workflow_job' });
  assert.equal(redelivered.status, 200);
  assert.equal(redelivered.value.duplicate, true);
  assert.equal(redelivered.value.queued, false);

  // Completed workflow_job, check_suite, check_run, and workflow_run on enabled repo 101 MUST still enqueue into repo:101:ci:<shard>.
  for (const [deliveryId, event, body] of [
    ['wf-job-done', 'workflow_job', { action: 'completed', repository: { id: 101 }, workflow_job: { id: 1, run_id: 10, status: 'completed', conclusion: 'success' } }],
    ['cs-done', 'check_suite', { action: 'completed', repository: { id: 101 }, check_suite: { id: 2, status: 'completed', conclusion: 'success' } }],
    ['cr-done', 'check_run', { action: 'completed', repository: { id: 101 }, check_run: { id: 3, name: 'unit', head_sha: 'b'.repeat(40), status: 'completed', conclusion: 'success' } }],
  ]) {
    const res = await h.hookAsync(a.path, a.secret, deliveryId, body, { 'X-GitHub-Event': event });
    assert.equal(res.status, 200, deliveryId);
    assert.equal(res.value.queued, true, `${deliveryId} must enqueue`);
    assert.equal(
      copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_id=?', deliveryId).queue_key,
      webhookQueueKey('101', a.id, event, body),
    );
  }

  // Intermediate check_run.created without dynamic subscribers skips webhook_inbox via Phase A fast-path while still updating commit_checks.
  const crCreated = await h.hookAsync(a.path, a.secret, 'cr-created', {
    action: 'created',
    repository: { id: 101 },
    check_run: { id: 4, name: 'lint', head_sha: 'd'.repeat(40), status: 'queued', html_url: 'https://github.com/fixture/project-101/runs/4' },
  }, { 'X-GitHub-Event': 'check_run' });
  assert.equal(crCreated.status, 200);
  assert.equal(crCreated.value.queued, false, 'check_run.created without matching subscriber should take Phase A fast-path');
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM webhook_inbox WHERE delivery_id=?', 'cr-created').n, 0);
  const [fastCheck] = await h.store.pg.sql`SELECT name, status FROM commit_checks WHERE repository_id='101' AND head_sha=${'d'.repeat(40)} AND check_key='check:lint'`;
  assert.deepEqual({ ...fastCheck }, { name: 'lint', status: 'queued' });

  // Disabled registered repo (202): workflow_job.completed skips inbox with project_disabled outcome.
  const disabledWfJob = await h.hookAsync(a.path, a.secret, 'wf-job-disabled-202', {
    action: 'completed',
    repository: { id: 202 },
    workflow_job: { id: 5, run_id: 50, status: 'completed', conclusion: 'success' },
  }, { 'X-GitHub-Event': 'workflow_job' });
  assert.equal(disabledWfJob.status, 200);
  assert.equal(disabledWfJob.value.queued, false);
  assert.equal(disabledWfJob.value.review_outcome, 'project_disabled');
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM webhook_inbox WHERE delivery_id=?', 'wf-job-disabled-202').n, 0);

  // 2. When a dynamic subscriber (`event_subscriptions`) is active on repo 101, even intermediate `workflow_job.in_progress` enqueues!
  const nowIso = new Date().toISOString();
  await seed(
    h.store,
    `INSERT INTO tasks(id, repository_id, kind, status, summary, input, created_at, updated_at)
     VALUES('t-sub-364', '101', 'task.request', 'waiting_event', 'Wait for job progress', '{}', ?, ?)`,
    nowIso,
    nowIso,
  );
  const sub = await executeTaskSubscriptionTool(
    h.store,
    { id: 't-sub-364', repository_id: '101', status: 'waiting_event', kind: 'task.request' },
    'subscribe_event',
    { events: ['workflow_job'], hints: { action: 'in_progress' }, timeout_seconds: 3600, release_slot: false, note: 'Watch in_progress' },
  );
  assert.equal(sub.subscribed, true);
  const dynamicWfJob = await h.hookAsync(a.path, a.secret, 'wf-job-dynamic-sub', {
    action: 'in_progress',
    repository: { id: 101 },
    workflow_job: { id: 9, run_id: 90, name: 'build', status: 'in_progress' },
  }, { 'X-GitHub-Event': 'workflow_job' });
  assert.equal(dynamicWfJob.value.queued, true, 'active task wait subscription must keep intermediate workflow_job queued');

  // 3. Unregistered repositories (`repository_id IS NULL`):
  // (a) Unknown/uninstalled repo 999 never enqueues into `account:<id>`.
  const unknownRes = await h.hookAsync(a.path, a.secret, 'uninstalled-999', {
    action: 'completed',
    repository: { id: 999, full_name: 'ext/uninstalled', private: false },
    check_run: { id: 99, name: 'ci', head_sha: 'c'.repeat(40), status: 'completed' },
  }, { 'X-GitHub-Event': 'check_run' });
  assert.equal(unknownRes.status, 200);
  assert.equal(unknownRes.value.queued, false);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM webhook_inbox WHERE delivery_id=?', 'uninstalled-999').n, 0);

  // (b) Installed unregistered public repo 777 without independentBoardOrigin skips CI & issue webhooks,
  //     unless repository visibility flips private -> public!
  await seed(
    h.store,
    `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at)
     VALUES(?,?,?,?,?,1,1,?)`,
    a.id, '777', 'fixture/unregistered-777', '10', 'fixture', new Date().toISOString(),
  );
  const privNoise = await h.hookAsync(a.path, a.secret, 'unreg-777-priv-ci', {
    action: 'completed',
    repository: { id: 777, full_name: 'fixture/unregistered-777', private: true },
    check_run: { id: 701, name: 'ci', head_sha: 'c'.repeat(40), status: 'completed' },
  }, { 'X-GitHub-Event': 'check_run' });
  assert.equal(privNoise.value.queued, false);

  const flipPublic = await h.hookAsync(a.path, a.secret, 'unreg-777-flip-pub', {
    action: 'completed',
    repository: { id: 777, full_name: 'fixture/unregistered-777', private: false },
    check_run: { id: 702, name: 'ci', head_sha: 'c'.repeat(40), status: 'completed' },
  }, { 'X-GitHub-Event': 'check_run' });
  assert.equal(flipPublic.value.queued, true, 'private -> public transition on installed unregistered repo must still enqueue');
  await h.webhooks.drain();
  assert.equal(copyGet(h.store, "SELECT private FROM installed_repositories WHERE repository_id='777'").private, 0);

  // (c) With independentBoardOrigin configured on public installed repo 777:
  //     CI noise (check_run/workflow_job/check_suite/status/workflow_run.requested) skips inbox,
  //     while board-consumed events (workflow_run.completed, issues) enqueue into account:<id>:<lane>.
  await h.store.settings.set('onboarding.public', { origin: 'https://console.example.test' });
  await h.store.settings.set('public_board.origin', { origin: 'https://boards.example.test', checked_at: new Date().toISOString() });
  for (const [deliveryId, event, body] of [
    ['unreg-777-cr', 'check_run', { action: 'completed', repository: { id: 777, private: false } }],
    ['unreg-777-wj', 'workflow_job', { action: 'completed', repository: { id: 777, private: false } }],
    ['unreg-777-cs', 'check_suite', { action: 'completed', repository: { id: 777, private: false } }],
    ['unreg-777-wr-req', 'workflow_run', { action: 'requested', repository: { id: 777, private: false } }],
  ]) {
    const r = await h.hookAsync(a.path, a.secret, deliveryId, body, { 'X-GitHub-Event': event });
    assert.equal(r.value.queued, false, `${deliveryId} noise must not enqueue for unregistered board repo`);
  }
  const boardIssue = await h.hookAsync(a.path, a.secret, 'unreg-777-issue', {
    action: 'opened',
    repository: { id: 777, full_name: 'fixture/unregistered-777', private: false },
    issue: { number: 1 },
  }, { 'X-GitHub-Event': 'issues' });
  assert.equal(boardIssue.value.queued, true);
  assert.equal(copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', boardIssue.value.record_id).queue_key, `account:${a.id}:interactive`);
  const boardWfDone = await h.hookAsync(a.path, a.secret, 'unreg-777-wf-done', {
    action: 'completed',
    repository: { id: 777, full_name: 'fixture/unregistered-777', private: false },
    workflow_run: { id: 88, status: 'completed', conclusion: 'success' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  assert.equal(boardWfDone.value.queued, true);
  assert.equal(
    copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', boardWfDone.value.record_id).queue_key,
    webhookQueueKey(null, a.id, 'workflow_run', { workflow_run: { id: 88 } }),
  );
});

test('#364 findReadyHeads recursive loose index scan stays indexed and O(K log N) under a 5k CI backlog', async t => {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  const sql = store.pg.sql;
  const now = Date.now();

  await store.pg.transaction(async tx => {
    await tx`INSERT INTO deliveries (id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate, received_at, http_status,
        request_headers, payload, body_complete, response)
      SELECT 'ci-bulk-' || g, 'acc-1', 'ep-1', NULL, 'ci-bulk-' || g, 'check_run', 'check_run.completed', 'accepted', 0, now(), 200, '{}', '{}'::bytea, 1, '{}'
      FROM generate_series(1, 5000) AS g`;
    await tx`INSERT INTO webhook_inbox (delivery_record_id, queue_key, account_id, endpoint_id, repository_id, delivery_id, event, action, state, next_attempt_at, created_at, updated_at)
      SELECT 'ci-bulk-' || g, 'repo:101:ci', 'acc-1', 'ep-1', '101', 'ci-bulk-' || g, 'check_run', 'completed', 'pending', ${now + 3_600_000}::bigint, ${now}::bigint + g, ${now}::bigint + g
      FROM generate_series(1, 5000) AS g`;
    await tx`INSERT INTO deliveries (id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate, received_at, http_status,
        request_headers, payload, body_complete, response)
      VALUES ('interactive-1', 'acc-1', 'ep-1', NULL, 'interactive-1', 'issue_comment', 'issue_comment.created', 'accepted', 0, now(), 200, '{}', '{}'::bytea, 1, '{}')`;
    await tx`INSERT INTO webhook_inbox (delivery_record_id, queue_key, account_id, endpoint_id, repository_id, delivery_id, event, action, state, next_attempt_at, created_at, updated_at)
      VALUES ('interactive-1', 'repo:101:interactive', 'acc-1', 'ep-1', '101', 'interactive-1', 'issue_comment', 'created', 'pending', ${now + 3_600_000}::bigint, ${now + 99999}, ${now + 99999})`;
  });
  await sql`ANALYZE webhook_inbox`;

  const processor = new WebhookProcessor(store, { now: () => now });
  t.after(() => processor.close());
  const { calls } = await pgStatements(store, () => processor.tick(now));
  const headQuery = calls.find(c => /WITH RECURSIVE heads AS/.test(c.statement));
  assert.ok(headQuery, `expected recursive loose index scan query, saw: ${calls.map(c => c.statement).join('\n')}`);
  const rows = await sql.unsafe(headQuery.statement, headQuery.parameters);
  assert.deepEqual(
    rows.map(r => [r.delivery_record_id, r.queue_key]),
    [
      ['ci-bulk-1', 'repo:101:ci'],
      ['interactive-1', 'repo:101:interactive'],
    ],
  );
  const [{ 'QUERY PLAN': [profile] }] = await sql.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${headQuery.statement}`, headQuery.parameters);
  const collectNodes = node => [node, ...(node.Plans ?? []).flatMap(collectNodes)];
  const nodes = collectNodes(profile.Plan);
  assert.equal(nodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'webhook_inbox'), false, JSON.stringify(nodes));
  assert.ok(nodes.some(n => n['Index Name'] === 'webhook_inbox_queue_open'), JSON.stringify(nodes));
  const totalIndexRows = nodes
    .filter(n => n['Index Name'] === 'webhook_inbox_queue_open')
    .reduce((sum, n) => sum + Number(n['Actual Rows'] ?? 0) * Number(n['Actual Loops'] ?? 1), 0);
  assert.ok(totalIndexRows <= 10, `expected loose index scan to read <= 10 rows across 2 queues, read ${totalIndexRows}`);
  assert.ok(profile['Execution Time'] < 200, `loose index scan too slow: ${profile['Execution Time']} ms`);
});

test('#454 private repo webhooks skip installed_repositories FOR UPDATE / UPDATE and nested savepoint when already private, while still synchronizing public->private transitions', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  const { admin } = await setup(h);
  const a1 = await account(admin, { name: 'primary-account' });
  const a2 = await account(admin, { name: 'secondary-account' });
  await repository(admin, a1.id, '101');
  await seed(
    h.store,
    `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at)
     VALUES(?, '101', 'fixture/project-101', '10', 'fixture', 1, 1, ?)
     ON CONFLICT(account_id, repository_id) DO UPDATE SET private=1, installed=1`,
    a1.id, new Date().toISOString(),
  );
  await seed(
    h.store,
    `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at)
     VALUES(?, '101', 'fixture/project-101', '10', 'fixture', 1, 1, ?)
     ON CONFLICT(account_id, repository_id) DO UPDATE SET private=1, installed=1`,
    a2.id, new Date().toISOString(),
  );

  const changedEvents = [];
  h.store.changes.observe(async tables => {
    if (tables.includes('installed_repositories')) changedEvents.push([...tables]);
  });

  // 1. Already-private repo receives high-frequency CI webhook (check_run) and non-queued intermediate webhook (workflow_job.in_progress):
  //    must NOT take FOR UPDATE on installed_repositories, must NOT UPDATE, and must NOT emit installed_repositories change notification.
  const { result: privCheckRun, seen: checkRunSql } = await pgStatements(h.store, () => h.hookAsync(
    a1.path,
    a1.secret,
    'priv-454-check-run',
    {
      action: 'completed',
      repository: { id: 101, full_name: 'fixture/project-101', private: true, owner: { id: 10, login: 'fixture' } },
      check_run: { id: 4541, name: 'ci', head_sha: 'a'.repeat(40), status: 'completed', conclusion: 'success' },
    },
    { 'X-GitHub-Event': 'check_run' },
  ));
  assert.equal(privCheckRun.status, 200);
  assert.equal(privCheckRun.value.queued, true);
  assert.equal(checkRunSql.some(s => /installed_repositories[\s\S]*FOR UPDATE/i.test(s)), false, checkRunSql.join('\n'));
  assert.equal(checkRunSql.some(s => /UPDATE\s+installed_repositories/i.test(s)), false, checkRunSql.join('\n'));
  assert.equal(changedEvents.length, 0);

  const { result: privWfInProgress, seen: wfSql } = await pgStatements(h.store, () => h.hookAsync(
    a1.path,
    a1.secret,
    'priv-454-wf-in-progress',
    {
      action: 'in_progress',
      repository: { id: 101, full_name: 'fixture/project-101', private: true, owner: { id: 10, login: 'fixture' } },
      workflow_job: { id: 4542, run_id: 9001, name: 'unit', status: 'in_progress' },
    },
    { 'X-GitHub-Event': 'workflow_job' },
  ));
  assert.equal(privWfInProgress.status, 200);
  assert.equal(privWfInProgress.value.queued, false);
  assert.equal(wfSql.some(s => /\bSAVEPOINT\b/i.test(s)), false, wfSql.join('\n'));
  assert.equal(wfSql.some(s => /installed_repositories[\s\S]*FOR UPDATE/i.test(s)), false, wfSql.join('\n'));
  assert.equal(wfSql.some(s => /UPDATE\s+installed_repositories/i.test(s)), false, wfSql.join('\n'));
  assert.equal(changedEvents.length, 0);

  // 2. Public -> private transition (both accounts public, then mixed account state):
  //    reuses outer transaction (no SAVEPOINT around installed_repositories), locks FOR UPDATE, updates all account rows, and notifies changes.
  await seed(h.store, "UPDATE installed_repositories SET private=0 WHERE repository_id='101'");
  assert.equal(h.store.directory.project('101')?.private, false);
  changedEvents.length = 0;

  const { result: privatized, seen: privatizeSql } = await pgStatements(h.store, () => h.hookAsync(
    a1.path,
    a1.secret,
    'priv-454-transition',
    {
      action: 'in_progress',
      repository: { id: 101, full_name: 'fixture/project-101', private: true, owner: { id: 10, login: 'fixture' } },
      workflow_job: { id: 4543, run_id: 9002, name: 'unit', status: 'in_progress' },
    },
    { 'X-GitHub-Event': 'workflow_job' },
  ));
  assert.equal(privatized.status, 200);
  assert.equal(privatizeSql.some(s => /\bSAVEPOINT\b/i.test(s)), false, privatizeSql.join('\n'));
  assert.equal(privatizeSql.some(s => /installed_repositories[\s\S]*FOR UPDATE/i.test(s)), true, privatizeSql.join('\n'));
  assert.equal(privatizeSql.some(s => /UPDATE\s+installed_repositories\s+SET\s+private\s*=/i.test(s)), true, privatizeSql.join('\n'));
  assert.equal(changedEvents.length, 1);
  assert.deepEqual(
    copyAll(h.store, "SELECT account_id, private FROM installed_repositories WHERE repository_id='101' ORDER BY account_id").map(r => r.private),
    [1, 1],
  );
  assert.equal(h.store.directory.project('101')?.private, true);

  // Partial mismatch (one account private, another still public) also updates the stale row on webhook arrival.
  await seed(h.store, "UPDATE installed_repositories SET private=0 WHERE repository_id='101' AND account_id=?", a2.id);
  changedEvents.length = 0;
  const { result: partialSync, seen: partialSql } = await pgStatements(h.store, () => h.hookAsync(
    a1.path,
    a1.secret,
    'priv-454-partial',
    {
      action: 'completed',
      repository: { id: 101, full_name: 'fixture/project-101', private: true, owner: { id: 10, login: 'fixture' } },
      check_run: { id: 4544, name: 'ci', head_sha: 'b'.repeat(40), status: 'completed', conclusion: 'success' },
    },
    { 'X-GitHub-Event': 'check_run' },
  ));
  assert.equal(partialSync.status, 200);
  assert.equal(partialSql.some(s => /UPDATE\s+installed_repositories\s+SET\s+private\s*=/i.test(s)), true, partialSql.join('\n'));
  assert.equal(changedEvents.length, 1);
  assert.deepEqual(
    copyAll(h.store, "SELECT account_id, private FROM installed_repositories WHERE repository_id='101' ORDER BY account_id").map(r => r.private),
    [1, 1],
  );

  // 3. Direct setRepositoryPrivacy contract: preserves ordered `before` list, skips transaction/lock on no-op,
  //    and reuses caller's txSql without creating a SAVEPOINT.
  const orderedIds = [a1.id, a2.id].sort();
  changedEvents.length = 0;
  // The harness pool can also BEGIN a directory refresh after the webhooks above.
  // Observe every statement on a dedicated pool against the same rows, including any unexpected BEGIN.
  const noopSql = [];
  const pg = new Database({
    url: storeDatabaseUrl(h.database), applicationName: 'privacy-noop', max: 1,
    log: () => {}, onStatement: statement => noopSql.push(statement),
  });
  const noopBefore = await setRepositoryPrivacy({ pg, changes: h.store.changes }, '101', true).finally(() => pg.close());
  assert.ok(noopSql.some(s => /FROM\s+installed_repositories/i.test(s)), noopSql.join('\n'));
  assert.deepEqual(noopBefore, orderedIds.map(account_id => ({ account_id, private: true })));
  assert.equal(noopSql.some(s => /\bBEGIN\b|FOR UPDATE|UPDATE\s+installed_repositories/i.test(s)), false, noopSql.join('\n'));
  assert.equal(changedEvents.length, 0);

  const { result: flipToPublic, seen: flipPublicSql } = await pgStatements(h.store, () => setRepositoryPrivacy(h.store, '101', false));
  assert.deepEqual(flipToPublic, orderedIds.map(account_id => ({ account_id, private: true })));
  assert.equal(flipPublicSql.some(s => /installed_repositories[\s\S]*FOR UPDATE/i.test(s)), true, flipPublicSql.join('\n'));
  assert.equal(changedEvents.length, 1);
  assert.equal(h.store.directory.project('101')?.private, false);

  changedEvents.length = 0;
  const { result: flipInOuterTx, seen: outerTxSql } = await pgStatements(h.store, () => h.store.pg.transaction(sql => setRepositoryPrivacy(h.store, '101', true, sql)));
  assert.deepEqual(flipInOuterTx, orderedIds.map(account_id => ({ account_id, private: false })));
  assert.equal(outerTxSql.some(s => /\bSAVEPOINT\b/i.test(s)), false, outerTxSql.join('\n'));
  assert.equal(outerTxSql.some(s => /UPDATE\s+installed_repositories\s+SET\s+private\s*=/i.test(s)), true, outerTxSql.join('\n'));
  assert.equal(changedEvents.length, 1);
  assert.equal(h.store.directory.project('101')?.private, true);
});

test('#479 CI intermediate filtering, Phase A fast-path, unregistered extension action matching, dynamic subscription precision, and zero-savepoint enqueue', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { enabled: true });

  const sha = 'e'.repeat(40);
  const nowIso = new Date().toISOString();

  // 1. Registered enabled repo: intermediate workflow_run (push) & check_run.created skip webhook_inbox,
  //    keep workflow_run_metadata + commit_checks up to date, and produce zero channel_event_feed noise.
  const wfReq = await h.hookAsync(a.path, a.secret, '479-wf-req-push', {
    action: 'requested',
    repository: { id: 101, full_name: 'fixture/project-101' },
    workflow: { id: 90, name: 'CI', path: '.github/workflows/ci.yml' },
    workflow_run: {
      id: 9001,
      workflow_id: 90,
      name: 'CI',
      path: '.github/workflows/ci.yml',
      display_title: 'Run CI',
      event: 'push',
      head_branch: 'main',
      head_sha: sha,
      status: 'queued',
      html_url: 'https://github.com/fixture/project-101/actions/runs/9001',
    },
  }, { 'X-GitHub-Event': 'workflow_run' });
  assert.equal(wfReq.status, 200);
  assert.equal(wfReq.value.queued, false);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM webhook_inbox WHERE delivery_id=?', '479-wf-req-push').n, 0);
  const [wfMeta] = await h.store.pg.sql`SELECT workflow_path, workflow_name, trigger_event, head_branch FROM workflow_run_metadata WHERE repository_id='101' AND run_id=9001`;
  assert.deepEqual({ ...wfMeta }, { workflow_path: '.github/workflows/ci.yml', workflow_name: 'CI', trigger_event: 'push', head_branch: 'main' });
  const [wfCheckQueued] = await h.store.pg.sql`SELECT name, status FROM commit_checks WHERE repository_id='101' AND head_sha=${sha} AND check_key='workflow:90'`;
  assert.deepEqual({ ...wfCheckQueued }, { name: 'CI', status: 'queued' });

  const wfProg = await h.hookAsync(a.path, a.secret, '479-wf-prog-push', {
    action: 'in_progress',
    repository: { id: 101, full_name: 'fixture/project-101' },
    workflow: { id: 90, name: 'CI', path: '.github/workflows/ci.yml' },
    workflow_run: {
      id: 9001,
      workflow_id: 90,
      name: 'CI',
      path: '.github/workflows/ci.yml',
      display_title: 'Run CI',
      event: 'push',
      head_branch: 'main',
      head_sha: sha,
      status: 'in_progress',
      html_url: 'https://github.com/fixture/project-101/actions/runs/9001',
    },
  }, { 'X-GitHub-Event': 'workflow_run' });
  assert.equal(wfProg.status, 200);
  assert.equal(wfProg.value.queued, false);
  const [wfCheckProg] = await h.store.pg.sql`SELECT name, status FROM commit_checks WHERE repository_id='101' AND head_sha=${sha} AND check_key='workflow:90'`;
  assert.deepEqual({ ...wfCheckProg }, { name: 'CI', status: 'in_progress' });
  const [feedCount] = await h.store.pg.sql`SELECT count(*)::int AS n FROM channel_event_feed WHERE project_id='101'`;
  assert.equal(feedCount.n, 0);

  // 2. Schedule / workflow_dispatch intermediate workflow_run MUST still enqueue so actionsScheduleGuard runs,
  //    and acceptWebhook must enqueue with ZERO nested SAVEPOINT.
  const { result: wfSched, seen: schedSql } = await pgStatements(h.store, () => h.hookAsync(a.path, a.secret, '479-wf-req-sched', {
    action: 'requested',
    repository: { id: 101, full_name: 'fixture/project-101', default_branch: 'main' },
    workflow: { id: 91, name: 'Nightly', path: '.github/workflows/nightly.yml' },
    workflow_run: {
      id: 9002,
      workflow_id: 91,
      name: 'Nightly',
      path: '.github/workflows/nightly.yml',
      event: 'schedule',
      head_branch: 'main',
      head_sha: sha,
      status: 'queued',
    },
  }, { 'X-GitHub-Event': 'workflow_run' }));
  assert.equal(wfSched.status, 200);
  assert.equal(wfSched.value.queued, true, 'schedule workflow_run.requested must enqueue for actionsScheduleGuard');
  assert.equal(schedSql.some(s => /\bSAVEPOINT\b/i.test(s)), false, `acceptWebhook enqueue must not open nested savepoints: ${schedSql.join('\n')}`);

  const wfDispatch = await h.hookAsync(a.path, a.secret, '479-wf-prog-dispatch', {
    action: 'in_progress',
    repository: { id: 101, full_name: 'fixture/project-101', default_branch: 'main' },
    workflow: { id: 91, name: 'Nightly', path: '.github/workflows/nightly.yml' },
    workflow_run: {
      id: 9003,
      workflow_id: 91,
      name: 'Nightly',
      path: '.github/workflows/nightly.yml',
      event: 'workflow_dispatch',
      head_branch: 'main',
      head_sha: sha,
      status: 'in_progress',
    },
  }, { 'X-GitHub-Event': 'workflow_run' });
  assert.equal(wfDispatch.value.queued, true, 'workflow_dispatch workflow_run.in_progress must enqueue for actionsScheduleGuard');

  // 3. Dynamic subscription precision: unrelated active event_subscriptions MUST NOT pull
  //    intermediate CI webhooks into webhook_inbox; only matching event+action subscriptions may enqueue them.
  await seed(
    h.store,
    `INSERT INTO tasks(id, repository_id, kind, status, summary, input, created_at, updated_at)
     VALUES('t-479-pr-wait', '101', 'task.request', 'waiting_event', 'Wait for PR', '{}', ?, ?),
           ('t-479-wj-done', '101', 'task.request', 'waiting_event', 'Wait for job completion', '{}', ?, ?)`,
    nowIso, nowIso, nowIso, nowIso,
  );
  await executeTaskSubscriptionTool(
    h.store,
    { id: 't-479-pr-wait', repository_id: '101', status: 'waiting_event', kind: 'task.request' },
    'subscribe_event',
    { events: ['pull_request'], timeout_seconds: 3600, release_slot: false, note: 'PR only' },
  );
  await executeTaskSubscriptionTool(
    h.store,
    { id: 't-479-wj-done', repository_id: '101', status: 'waiting_event', kind: 'task.request' },
    'subscribe_event',
    { events: ['workflow_job'], timeout_seconds: 3600, release_slot: false, note: 'Default completed only' },
  );

  for (const [deliveryId, event, body] of [
    ['479-wj-queued-ignored', 'workflow_job', { action: 'queued', repository: { id: 101 }, workflow_job: { id: 501, run_id: 9001, status: 'queued' } }],
    ['479-wj-prog-ignored', 'workflow_job', { action: 'in_progress', repository: { id: 101 }, workflow_job: { id: 501, run_id: 9001, status: 'in_progress' } }],
    ['479-cr-created-ignored', 'check_run', { action: 'created', repository: { id: 101 }, check_run: { id: 601, name: 'build', head_sha: sha, status: 'queued' } }],
    ['479-wr-prog-ignored', 'workflow_run', { action: 'in_progress', repository: { id: 101 }, workflow_run: { id: 9004, event: 'pull_request', head_sha: sha, status: 'in_progress' } }],
  ]) {
    const res = await h.hookAsync(a.path, a.secret, deliveryId, body, { 'X-GitHub-Event': event });
    assert.equal(res.status, 200, deliveryId);
    assert.equal(res.value.queued, false, `${deliveryId} must NOT enqueue for unrelated pull_request / default-completed subscriptions`);
  }

  // Now register an explicit check_run.created wait subscription -> check_run.created MUST enqueue, while workflow_job.in_progress STILL skips!
  await seed(
    h.store,
    `INSERT INTO tasks(id, repository_id, kind, status, summary, input, created_at, updated_at)
     VALUES('t-479-cr-created', '101', 'task.request', 'waiting_event', 'Wait for check_run.created', '{}', ?, ?)`,
    nowIso, nowIso,
  );
  await executeTaskSubscriptionTool(
    h.store,
    { id: 't-479-cr-created', repository_id: '101', status: 'waiting_event', kind: 'task.request' },
    'subscribe_event',
    { events: ['check_run'], hints: { action: 'created' }, timeout_seconds: 3600, release_slot: false, note: 'Watch check_run created' },
  );
  const crCreatedMatched = await h.hookAsync(a.path, a.secret, '479-cr-created-matched', {
    action: 'created',
    repository: { id: 101 },
    check_run: { id: 602, name: 'build', head_sha: sha, status: 'queued' },
  }, { 'X-GitHub-Event': 'check_run' });
  assert.equal(crCreatedMatched.value.queued, true, 'explicit check_run.created subscription must enqueue');

  const wjStillIgnored = await h.hookAsync(a.path, a.secret, '479-wj-still-ignored', {
    action: 'in_progress',
    repository: { id: 101 },
    workflow_job: { id: 502, run_id: 9001, status: 'in_progress' },
  }, { 'X-GitHub-Event': 'workflow_job' });
  assert.equal(wjStillIgnored.value.queued, false, 'check_run.created subscription must not pull workflow_job.in_progress into inbox');

  // 4. Unregistered public repo with enabled public-board extension: only matching workflow_run action enqueues.
  await h.store.settings.set('onboarding.public', { origin: 'https://console.example.test' });
  await h.store.settings.set('public_board.origin', { origin: 'https://boards.example.test', checked_at: nowIso });
  await seed(
    h.store,
    `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at)
     VALUES(?,?,?,?,?,0,1,?)`,
    a.id, '888', 'fixture/unreg-ext-888', '10', 'fixture', nowIso,
  );
  // Extension #1 watches workflow_run with default action (completed only).
  await h.store.pg.sql`INSERT INTO public_board_extensions(id, repository_id, slug, title, enabled, triggers_json, created_by, updated_by, created_at, updated_at)
    VALUES ('ext-888-default', '888', 'bench', 'Bench', 1, ${JSON.stringify({ webhooks: [{ event: 'workflow_run', workflow: 'bench.yml' }], schedule: null, cooldown_ms: 0 })}, 'admin', 'admin', now(), now())`;

  const unregReq = await h.hookAsync(a.path, a.secret, '479-unreg-wf-req', {
    action: 'requested',
    repository: { id: 888, full_name: 'fixture/unreg-ext-888', private: false },
    workflow: { name: 'Bench', path: '.github/workflows/bench.yml' },
    workflow_run: { id: 8801, name: 'Bench', path: '.github/workflows/bench.yml', head_branch: 'main', status: 'queued' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  assert.equal(unregReq.status, 200);
  assert.equal(unregReq.value.queued, false, 'unregistered repo with completed-only extension must not enqueue workflow_run.requested');

  const unregProg = await h.hookAsync(a.path, a.secret, '479-unreg-wf-prog', {
    action: 'in_progress',
    repository: { id: 888, full_name: 'fixture/unreg-ext-888', private: false },
    workflow: { name: 'Bench', path: '.github/workflows/bench.yml' },
    workflow_run: { id: 8801, name: 'Bench', path: '.github/workflows/bench.yml', head_branch: 'main', status: 'in_progress' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  assert.equal(unregProg.value.queued, false, 'unregistered repo with completed-only extension must not enqueue workflow_run.in_progress');

  const unregDone = await h.hookAsync(a.path, a.secret, '479-unreg-wf-done', {
    action: 'completed',
    repository: { id: 888, full_name: 'fixture/unreg-ext-888', private: false },
    workflow: { name: 'Bench', path: '.github/workflows/bench.yml' },
    workflow_run: { id: 8801, name: 'Bench', path: '.github/workflows/bench.yml', head_branch: 'main', status: 'completed', conclusion: 'success' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  assert.equal(unregDone.value.queued, true, 'unregistered repo workflow_run.completed must still enqueue');

  // Extension #2 explicitly subscribes to workflow_run.in_progress for live-ci.yml -> ONLY matching action+workflow enqueues!
  await h.store.pg.sql`INSERT INTO public_board_extensions(id, repository_id, slug, title, enabled, triggers_json, created_by, updated_by, created_at, updated_at)
    VALUES ('ext-888-prog', '888', 'live', 'Live', 1, ${JSON.stringify({ webhooks: [{ event: 'workflow_run', action: 'in_progress', workflow: 'live-ci.yml' }], schedule: null, cooldown_ms: 0 })}, 'admin', 'admin', now(), now())`;

  const unregProgOther = await h.hookAsync(a.path, a.secret, '479-unreg-wf-prog-other', {
    action: 'in_progress',
    repository: { id: 888, full_name: 'fixture/unreg-ext-888', private: false },
    workflow: { name: 'Bench', path: '.github/workflows/bench.yml' },
    workflow_run: { id: 8802, name: 'Bench', path: '.github/workflows/bench.yml', head_branch: 'main', status: 'in_progress' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  assert.equal(unregProgOther.value.queued, false, 'non-matching workflow must still skip inbox');

  const unregProgMatch = await h.hookAsync(a.path, a.secret, '479-unreg-wf-prog-match', {
    action: 'in_progress',
    repository: { id: 888, full_name: 'fixture/unreg-ext-888', private: false },
    workflow: { name: 'Live CI', path: '.github/workflows/live-ci.yml' },
    workflow_run: { id: 8803, name: 'Live CI', path: '.github/workflows/live-ci.yml', head_branch: 'main', status: 'in_progress' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  assert.equal(unregProgMatch.value.queued, true, 'explicitly subscribed workflow_run.in_progress extension must enqueue');
});

test('#483 status webhook routes to default lane (priority 1) and bypasses large :ci backlog and :ci backoff', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false, concurrency: 1 } });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');
  const sha = 'c'.repeat(40);
  const now = Date.now();

  await h.store.pg.sql.unsafe(`
    CREATE TABLE status_lane_completion_log (id BIGSERIAL PRIMARY KEY, delivery_record_id TEXT NOT NULL, queue_key TEXT NOT NULL);
    CREATE FUNCTION log_status_lane_complete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO status_lane_completion_log(delivery_record_id, queue_key) VALUES (NEW.delivery_record_id, NEW.queue_key);
      RETURN NEW;
    END $$;
    CREATE TRIGGER log_status_lane_complete AFTER UPDATE OF state ON webhook_inbox FOR EACH ROW WHEN (NEW.state = 'completed')
      EXECUTE FUNCTION log_status_lane_complete();
  `);

  // 1. Seed a 300-row pending :ci backlog on repo 101 (earliest seqs) simulating a CI burst.
  await h.store.pg.transaction(async tx => {
    await tx`INSERT INTO deliveries (id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate, received_at, http_status,
        request_headers, payload, body_complete, response)
      SELECT 'ci-burst-483-' || g, ${a.id}, ${a.endpoints[0].id}, '101', 'ci-burst-483-' || g, 'check_run', 'check_run.completed', 'accepted', 0, now(), 200,
        '{}', ${Buffer.from(JSON.stringify({ action: 'completed', repository: { id: 101, full_name: 'fixture/project-101' }, check_run: { id: 9000, name: 'unit', head_sha: sha, status: 'completed', conclusion: 'success' } }))}, 1, '{"ok":true,"queued":true}'
      FROM generate_series(1, 300) AS g`;
    await tx`INSERT INTO webhook_inbox (delivery_record_id, queue_key, account_id, endpoint_id, repository_id, delivery_id, event, action, state, next_attempt_at, created_at, updated_at)
      SELECT 'ci-burst-483-' || g, 'repo:101:ci', ${a.id}, ${a.endpoints[0].id}, '101', 'ci-burst-483-' || g, 'check_run', 'completed', 'pending', 0, ${now - 60_000}::bigint + g, ${now - 60_000}::bigint + g
      FROM generate_series(1, 300) AS g`;
  });

  // 2. Enqueue a status (Gate / Merge) webhook LAST -> must enter repo:101:default, NOT repo:101:ci.
  const statusHook = await h.hookAsync(a.path, a.secret, 'status-gate-483', {
    id: 48301,
    context: 'Gate / Merge',
    state: 'success',
    description: 'All required checks passed',
    sha,
    repository: { id: 101, full_name: 'fixture/project-101' },
    sender: { id: 99, login: 'gate-bot' },
  }, { 'X-GitHub-Event': 'status' });
  assert.equal(statusHook.status, 200);
  assert.equal(statusHook.value.queued, true);
  assert.equal(
    copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', statusHook.value.record_id).queue_key,
    'repo:101:default',
  );

  // 3. With concurrency=1, the VERY FIRST tick() must claim and complete the status event ahead of all 300 queued :ci rows!
  await h.webhooks.tick();
  const statusSettled = await h.webhooks.waitFor(statusHook.value.record_id);
  assert.equal(statusSettled.state, 'completed');
  await h.webhooks.close();
  const [firstCompleted] = await h.store.pg.sql`SELECT delivery_record_id, queue_key FROM status_lane_completion_log ORDER BY id LIMIT 1`;
  assert.deepEqual(
    [firstCompleted?.delivery_record_id, firstCompleted?.queue_key],
    [statusHook.value.record_id, 'repo:101:default'],
    'status (:default) must complete strictly first ahead of the entire 300-row :ci backlog',
  );

  // 4. With concurrency=2 and 2 ready :ci repos + 1 ready status event, status immediately uses the reserved high-priority slot!
  await h.hookAsync(a.path, a.secret, 'ci-202-483', {
    action: 'completed',
    repository: { id: 202, full_name: 'fixture/project-202' },
    check_run: { id: 9202, name: 'ci-202', head_sha: sha, status: 'completed', conclusion: 'success' },
  }, { 'X-GitHub-Event': 'check_run' });
  const statusSlotHook = await h.hookAsync(a.path, a.secret, 'status-slot-483', {
    id: 48302,
    context: 'Gate / Merge',
    state: 'success',
    sha,
    repository: { id: 101, full_name: 'fixture/project-101' },
    sender: { id: 99, login: 'gate-bot' },
  }, { 'X-GitHub-Event': 'status' });
  const proc2 = new WebhookProcessor(h.store, { concurrency: 2 });
  t.after(() => proc2.close());
  await assertClaimedSlots(t, proc2, 1, 'repo:101:default');
  const slotSettled = await proc2.waitFor(statusSlotHook.value.record_id);
  assert.equal(slotSettled.state, 'completed');

  // 5. Same-repo :ci retry backoff NEVER blocks status on :default.
  await proc2.close();
  await seed(h.store, "UPDATE webhook_inbox SET next_attempt_at=? WHERE queue_key='repo:101:ci' AND state='pending'", Date.now() + 3_600_000);
  const proc3 = new WebhookProcessor(h.store, { concurrency: 2 });
  t.after(() => proc3.close());
  const statusUnderBackoff = await h.hookAsync(a.path, a.secret, 'status-backoff-483', {
    id: 48303,
    context: 'Gate / Merge',
    state: 'success',
    sha,
    repository: { id: 101, full_name: 'fixture/project-101' },
    sender: { id: 99, login: 'gate-bot' },
  }, { 'X-GitHub-Event': 'status' });
  await proc3.tick();
  assert.equal((await proc3.waitFor(statusUnderBackoff.value.record_id)).state, 'completed');
});

test('#549 CI affinity sharding parallelizes across 8 shards with 2 reserved high-priority slots, trims unregistered workflow_run noise, and reduces CI delivery DB round-trips', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');

  // Find 8 distinct 40-hex SHAs that hash onto each of the 8 shards 0..7.
  const shasByShard = new Map();
  for (let i = 1; shasByShard.size < 8; i++) {
    const candidate = i.toString(16).padStart(40, '0');
    const shard = ciWebhookShard(`sha:${candidate}`, 8);
    if (!shasByShard.has(shard)) shasByShard.set(shard, candidate);
  }
  const shardShas = Array.from({ length: 8 }, (_, s) => shasByShard.get(s));

  // 1. Default WebhookProcessor (concurrency=8, 2 reserved high-priority slots):
  //    8 ready CI shards on the SAME repo run up to 6 in parallel while strictly reserving 2 slots.
  const proc = new WebhookProcessor(h.store);
  t.after(() => proc.close());
  for (let s = 0; s < 8; s++) {
    const r = await h.hookAsync(a.path, a.secret, `549-burst-a-${s}`, {
      action: 'completed',
      repository: { id: 101, full_name: 'fixture/project-101' },
      check_run: { id: 54900 + s, name: `ci-${s}`, head_sha: shardShas[s], status: 'completed', conclusion: 'success' },
    }, { 'X-GitHub-Event': 'check_run' });
    assert.equal(r.value.queued, true);
    assert.equal(
      copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', r.value.record_id).queue_key,
      `repo:101:ci:${s}`,
    );
  }
  await assertClaimedSlots(t, proc, 6);
  await proc.drain();

  // With 8 CI shards + 1 interactive + 1 default ready simultaneously, tick() fills all 8 slots (2 high-priority + 6 CI).
  for (let s = 0; s < 8; s++) {
    await h.hookAsync(a.path, a.secret, `549-burst-b-${s}`, {
      action: 'completed',
      repository: { id: 101, full_name: 'fixture/project-101' },
      check_run: { id: 54910 + s, name: `ci-b-${s}`, head_sha: shardShas[s], status: 'completed', conclusion: 'success' },
    }, { 'X-GitHub-Event': 'check_run' });
  }
  await h.hookAsync(a.path, a.secret, '549-high-int', {
    action: 'opened',
    repository: { id: 101, full_name: 'fixture/project-101' },
    sender: { id: 50, login: 'alice', type: 'User' },
    issue: { number: 549, title: 'Uses reserved slot 1', state: 'open', user: { id: 50, login: 'alice', type: 'User' } },
  }, { 'X-GitHub-Event': 'issues' });
  await h.hookAsync(a.path, a.secret, '549-high-def', {
    id: 54999,
    context: 'Gate / Merge',
    state: 'success',
    sha: shardShas[0],
    repository: { id: 202, full_name: 'fixture/project-202' },
    sender: { id: 99, login: 'gate-bot' },
  }, { 'X-GitHub-Event': 'status' });
  await assertClaimedSlots(t, proc, 6, 'repo:101:interactive', 'repo:202:default');
  await proc.drain();

  // 2. Same head_sha routes check_run, workflow_job, check_suite, workflow_run onto the SAME shard,
  //    while legacy unsharded repo:101:ci rows still drain cleanly alongside sharded rows.
  const affinitySha = shardShas[3];
  const now = Date.now();
  await seed(
    h.store,
    `INSERT INTO deliveries(id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,body_complete,response)
     VALUES('549-legacy-ci',?,?,?, '549-legacy-ci','check_run','check_run.completed','accepted',0,?,200,'{}',?,1,'{"ok":true}')`,
    a.id, a.endpoints[0].id, '101', new Date(now).toISOString(),
    Buffer.from(JSON.stringify({ action: 'completed', repository: { id: 101, full_name: 'fixture/project-101' }, check_run: { id: 54920, name: 'legacy', head_sha: affinitySha, status: 'completed', conclusion: 'success' } })),
  );
  await seed(
    h.store,
    `INSERT INTO webhook_inbox(delivery_record_id,queue_key,account_id,endpoint_id,repository_id,delivery_id,event,action,state,next_attempt_at,created_at,updated_at)
     VALUES('549-legacy-ci','repo:101:ci',?,?,?, '549-legacy-ci','check_run','completed','pending',0,?,?)`,
    a.id, a.endpoints[0].id, '101', now, now,
  );
  const sameShaIds = [];
  for (const [id, event, payload] of [
    ['549-aff-cr', 'check_run', { action: 'completed', repository: { id: 101 }, check_run: { id: 54921, name: 'u', head_sha: affinitySha, status: 'completed', conclusion: 'success' } }],
    ['549-aff-wj', 'workflow_job', { action: 'completed', repository: { id: 101 }, workflow_job: { id: 54922, run_id: 54924, head_sha: affinitySha, status: 'completed', conclusion: 'success' } }],
    ['549-aff-cs', 'check_suite', { action: 'completed', repository: { id: 101 }, check_suite: { id: 54923, head_sha: affinitySha, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } } }],
    ['549-aff-wr', 'workflow_run', { action: 'completed', repository: { id: 101 }, workflow_run: { id: 54924, head_sha: affinitySha, status: 'completed', conclusion: 'success' } }],
  ]) {
    const r = await h.hookAsync(a.path, a.secret, id, payload, { 'X-GitHub-Event': event });
    assert.equal(r.value.queued, true, id);
    assert.equal(copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', r.value.record_id).queue_key, 'repo:101:ci:3');
    sameShaIds.push(r.value.record_id);
  }
  await proc.drain();
  assert.equal(copyGet(h.store, "SELECT state FROM webhook_inbox WHERE delivery_record_id='549-legacy-ci'").state, 'completed');
  for (const rid of sameShaIds) {
    assert.equal(copyGet(h.store, 'SELECT state FROM webhook_inbox WHERE delivery_record_id=?', rid).state, 'completed');
  }

  // 3. Unregistered-repo workflow_run filtering: secondary account for a repo already registered under primary account,
  //    or empty-action workflow_run whose status is not 'completed', skips webhook_inbox even with independentBoardOrigin.
  await h.store.settings.set('onboarding.public', { origin: 'https://console.example.test' });
  await h.store.settings.set('public_board.origin', { origin: 'https://boards.example.test', checked_at: new Date().toISOString() });
  const a2 = await account(admin, { name: 'Secondary account' });
  await seed(
    h.store,
    `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at)
     VALUES(?,?,?,?,?,0,1,?)`,
    a2.id, '101', 'fixture/project-101', '10', 'fixture', new Date().toISOString(),
  );
  const dupAccountWf = await h.hookAsync(a2.path, a2.secret, '549-sec-acc-wf', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101', private: false },
    workflow_run: { id: 54930, head_sha: shardShas[1], status: 'completed', conclusion: 'success' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  assert.equal(dupAccountWf.value.queued, false, 'secondary account must not enqueue board workflow_run for a repo owned by primary account');

  await seed(
    h.store,
    `INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at)
     VALUES(?,?,?,?,?,0,1,?)`,
    a.id, '778', 'fixture/unreg-778', '10', 'fixture', new Date().toISOString(),
  );
  const nonCompletedEmptyAction = await h.hookAsync(a.path, a.secret, '549-unreg-wf-inprog', {
    repository: { id: 778, full_name: 'fixture/unreg-778', private: false },
    workflow_run: { id: 54931, head_sha: shardShas[2], status: 'in_progress' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  assert.equal(nonCompletedEmptyAction.value.queued, false, 'empty-action workflow_run with status != completed must skip inbox');

  // 4. Streamlined processWebhookDelivery: GitHub Actions check_suite.completed takes ZERO pr-metrics advisory lock
  //    and ZERO delivery_health queries, reads policies at most once, and completes deliveries+webhook_inbox in one CTE.
  const csHook = await h.hookAsync(a.path, a.secret, '549-gha-cs-fast', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    check_suite: {
      id: 54940,
      head_sha: shardShas[4],
      head_branch: 'main',
      status: 'completed',
      conclusion: 'success',
      app: { slug: 'github-actions' },
    },
  }, { 'X-GitHub-Event': 'check_suite' });
  assert.equal(csHook.value.queued, true);
  const { seen, calls } = await pgStatements(h.store, () => proc.drain());
  assert.equal(
    calls.filter(c => c.parameters.some(p => String(p).startsWith('pr-metrics:'))).length,
    0,
    'GitHub Actions check_suite.completed must skip pr-metrics advisory lock entirely',
  );
  assert.equal(
    seen.filter(s => /repository_delivery_health|repository_nightly_health/i.test(s)).length,
    0,
    'GitHub Actions check_suite.completed must not query delivery/nightly health tables',
  );
  assert.ok(
    seen.filter(s => /FROM policies\b/i.test(s)).length <= 1,
    `expected <= 1 policies read during CI delivery, saw:\n${seen.filter(s => /FROM policies\b/i.test(s)).join('\n')}`,
  );
  assert.equal(
    seen.some(s => /UPDATE deliveries\b[\s\S]*UPDATE webhook_inbox\b/i.test(s)),
    true,
    'final delivery response + webhook_inbox completion must be combined into a single CTE statement',
  );
});

test('#549 parallel CI shards preserve action_mode=script cooldown and daily budget without duplicate GitHub writes, and settleAll keeps deliveries active until sibling consumers finish', async t => {
  const issueCreates = [];
  const ghUrls = [];
  let issuePostDelayMs = 120;
  let blockIssuePost = null;
  let issuePostStarted = null;
  let nextIssueNumber = 500;
  const ghServer = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = req.url || '';
    ghUrls.push(`${req.method} ${url}`);
    if (req.method === 'GET' && url === '/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 77777, login: 'fixture-bot', type: 'User' }));
      return;
    }
    if (req.method === 'GET' && (url === '/repos/fixture/project-101' || url === '/repositories/101')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 101, full_name: 'fixture/project-101', default_branch: 'main', private: false, owner: { id: 10, login: 'fixture' } }));
      return;
    }
    if (req.method === 'POST' && url === '/repos/fixture/project-101/issues') {
      const body = raw ? JSON.parse(raw) : {};
      issueCreates.push(body);
      issuePostStarted?.resolve();
      if (blockIssuePost) {
        await blockIssuePost.promise;
      } else if (issuePostDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, issuePostDelayMs));
      }
      const num = ++nextIssueNumber;
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: num, number: num, html_url: `https://github.com/fixture/project-101/issues/${num}` }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  ghServer.listen(0, '127.0.0.1');
  await once(ghServer, 'listening');
  t.after(() => new Promise(resolve => { ghServer.close(resolve); ghServer.closeAllConnections(); }));
  const githubUrl = `http://127.0.0.1:${ghServer.address().port}`;

  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await seed(h.store, "UPDATE policies SET enabled=1, capability_ceiling='issue' WHERE repository_id='101'");

  // Pick 6 SHAs that deterministically hash onto 6 distinct CI shards.
  const shardShas = [];
  const usedShards = new Set();
  for (let i = 1; shardShas.length < 6; i++) {
    const candidate = (0x549000 + i).toString(16).padStart(40, '0');
    const shard = ciWebhookShard(`sha:${candidate}`, 8);
    if (!usedShards.has(shard)) {
      usedShards.add(shard);
      shardShas.push(candidate);
    }
  }

  const [adminUser] = await h.store.pg.sql`SELECT id FROM users WHERE role='super_admin' LIMIT 1`;
  const adminActor = resolvePrincipalActor(h.store, String(adminUser.id));
  const scriptCode = `
    async function run(event, helpers) {
      const wr = await helpers.github.write({
        method: 'POST',
        path: '/issues',
        body: { title: 'CI failure ' + event.dedup_key },
        key: 'ci-fail:' + event.dedup_key,
      });
      if (!wr.ok) return { outcome: 'escalate', reason: 'write_failed:' + wr.error };
      return { outcome: 'done', summary: 'created issue for ' + event.dedup_key };
    }
  `;

  // 1. Cooldown guardrail (60 s): two concurrent workflow_run.completed deliveries on distinct CI shards
  //    must execute the script and send POST /issues ONLY ONCE, recording one script_done + one skipped_cooldown.
  const cooldownRule = await saveEventTrigger(h.store, adminActor, '101', {
    name: 'CI Cooldown Script',
    event: 'workflow_run',
    action_mode: 'script',
    actor_id: 'auto',
    filters: { workflow: 'cooldown-ci', conclusions: ['failure'] },
    permissions: { github_write_tier: 'issue', capabilities: [] },
    guardrails: { cooldown_ms: 60_000, max_runs_per_day: 50 },
    script: { code: scriptCode, self_heal_mode: 'disabled', fallback_role: 'dev' },
  });

  const proc = new WebhookProcessor(h.store, { githubUrl, concurrency: 8 });
  t.after(() => proc.close());

  const cd1 = await h.hookAsync(a.path, a.secret, '549-cd-1', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    workflow_run: { id: 7001, run_attempt: 1, name: 'cooldown-ci', head_branch: 'feat-a', head_sha: shardShas[0], status: 'completed', conclusion: 'failure' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  const cd2 = await h.hookAsync(a.path, a.secret, '549-cd-2', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    workflow_run: { id: 7002, run_attempt: 1, name: 'cooldown-ci', head_branch: 'feat-b', head_sha: shardShas[1], status: 'completed', conclusion: 'failure' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  assert.notEqual(
    copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', cd1.value.record_id).queue_key,
    copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', cd2.value.record_id).queue_key,
    'test deliveries must land on distinct CI shards',
  );
  await proc.drain();
  const cdRuns = await h.store.pg.sql`SELECT status, reason, script_error_code, script_reason FROM project_event_trigger_runs WHERE trigger_id=${cooldownRule.trigger.id} ORDER BY status`;
  assert.equal(
    issueCreates.length,
    1,
    `cooldown must allow strictly 1 real POST /issues across parallel shards, saw ${issueCreates.length}; runs=${JSON.stringify(cdRuns)} ghUrls=${JSON.stringify(ghUrls)}`,
  );
  const cdStatuses = cdRuns.map(r => String(r.status));
  assert.deepEqual(cdStatuses, ['script_done', 'skipped_cooldown']);

  // 2. Daily budget guardrail (max_runs_per_day = 1, cooldown = 0): two concurrent deliveries on distinct CI shards
  //    must send POST /issues ONLY ONCE and record one script_done + one skipped_budget.
  issueCreates.length = 0;
  const budgetRule = await saveEventTrigger(h.store, adminActor, '101', {
    name: 'CI Budget Script',
    event: 'workflow_run',
    action_mode: 'script',
    actor_id: 'auto',
    filters: { workflow: 'budget-ci', conclusions: ['failure'] },
    permissions: { github_write_tier: 'issue', capabilities: [] },
    guardrails: { cooldown_ms: 0, max_runs_per_day: 1 },
    script: { code: scriptCode, self_heal_mode: 'disabled', fallback_role: 'dev' },
  });
  await h.hookAsync(a.path, a.secret, '549-budget-1', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    workflow_run: { id: 7011, run_attempt: 1, name: 'budget-ci', head_branch: 'feat-c', head_sha: shardShas[2], status: 'completed', conclusion: 'failure' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  await h.hookAsync(a.path, a.secret, '549-budget-2', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    workflow_run: { id: 7012, run_attempt: 1, name: 'budget-ci', head_branch: 'feat-d', head_sha: shardShas[3], status: 'completed', conclusion: 'failure' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  await proc.drain();
  assert.equal(issueCreates.length, 1, `daily budget must allow strictly 1 real POST /issues across parallel shards, saw ${issueCreates.length}`);
  const budgetStatuses = (await h.store.pg.sql`SELECT status FROM project_event_trigger_runs WHERE trigger_id=${budgetRule.trigger.id} ORDER BY status`).map(r => String(r.status));
  assert.deepEqual(budgetStatuses, ['script_done', 'skipped_budget']);

  // 3. settleAll: when a sibling CI consumer fails while the script's GitHub write is still in flight,
  //    WebhookProcessor MUST keep the delivery active (workingForProject & activeItems) until the script settles!
  issueCreates.length = 0;
  issuePostDelayMs = 0;
  blockIssuePost = deferred();
  issuePostStarted = deferred();
  const settleRule = await saveEventTrigger(h.store, adminActor, '101', {
    name: 'CI Settle Script',
    event: 'workflow_run',
    action_mode: 'script',
    actor_id: 'auto',
    filters: { workflow: 'settle-ci', conclusions: ['failure'] },
    permissions: { github_write_tier: 'issue', capabilities: [] },
    guardrails: { cooldown_ms: 0, max_runs_per_day: 50 },
    script: { code: scriptCode, self_heal_mode: 'disabled', fallback_role: 'dev' },
  });
  await seed(h.store, "UPDATE policies SET steward_enabled=1, base_branch='main' WHERE repository_id='101'");
  // Inject a one-shot failure on the first insert into steward_branch_health (triggered by runQueue)
  // while runTriggersAndActions is blocked inside its in-flight GitHub POST /issues.
  // A PostgreSQL sequence is non-transactional so nextval() stays incremented even after the rollback.
  await h.store.pg.sql.unsafe(`
    CREATE SEQUENCE steward_fail_once_seq;
    CREATE FUNCTION fail_steward_insert_once() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('steward_fail_once_seq') = 1 THEN
        RAISE EXCEPTION 'injected_steward_transient_failure';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER trg_fail_steward_insert_once
      BEFORE INSERT ON steward_branch_health
      FOR EACH ROW EXECUTE FUNCTION fail_steward_insert_once();
  `);

  const settleHook = await h.hookAsync(a.path, a.secret, '549-settle-1', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101', default_branch: 'main' },
    workflow_run: { id: 7021, run_attempt: 1, name: 'settle-ci', head_branch: 'main', head_sha: shardShas[4], status: 'completed', conclusion: 'failure' },
  }, { 'X-GitHub-Event': 'workflow_run' });

  await proc.tick();
  await issuePostStarted.promise;
  // Give the failing sibling consumer (steward_branch_health) plenty of time to reject.
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(proc.stats().activeItems, 1, 'delivery must remain in activeItems while sibling script consumer is still in flight');
  assert.equal(proc.workingForProject('101').length, 1, 'workingForProject must stay non-empty until all started consumers settle');

  // Unblock the script write; first attempt fails and schedules retry, then retry completes cleanly without duplicate write.
  blockIssuePost.resolve();
  blockIssuePost = null;
  issuePostStarted = null;
  await proc.waitFor(settleHook.value.record_id);
  assert.equal(proc.stats().activeItems, 0);
  assert.equal(proc.workingForProject('101').length, 0);
  // Make the scheduled retry immediately due and drain cleanly.
  await seed(h.store, 'UPDATE webhook_inbox SET next_attempt_at=0 WHERE delivery_record_id=?', settleHook.value.record_id);
  await proc.drain();
  assert.equal(copyGet(h.store, 'SELECT state FROM webhook_inbox WHERE delivery_record_id=?', settleHook.value.record_id).state, 'completed');
  assert.equal(issueCreates.length, 1, 'retry after first-attempt failure must never duplicate the already-settled script write');
  const [settleRun] = await h.store.pg.sql`SELECT status FROM project_event_trigger_runs WHERE trigger_id=${settleRule.trigger.id}`;
  assert.equal(String(settleRun?.status), 'script_done');

  // 4. Cross-process exclusion: two separate OS processes sharing the same PostgreSQL database claiming
  //    distinct CI shards simultaneously must still serialize script admission via PostgreSQL session
  //    advisory lock and send strictly 1 real POST /issues for both cooldown and daily budget guardrails.
  const workerFile = join(h.directory, 'xproc-worker.mjs');
  const distUrl = rel => pathToFileURL(resolve(rel)).href;
  writeFileSync(workerFile, `
    import { Database } from ${JSON.stringify(distUrl('dist/db/database.js'))};
    import { Store } from ${JSON.stringify(distUrl('dist/storage/database.js'))};
    import { claimWebhookHead } from ${JSON.stringify(distUrl('dist/app/webhook-processor.js'))};
    import { processWebhookDelivery } from ${JSON.stringify(distUrl('dist/app/webhook-delivery.js'))};
    const db = new Database({ url: process.env.DB_URL, applicationName: 'proc-549-' + process.env.WORKER_ID, max: 4, log: () => {} });
    const store = await Store.open(process.env.STORE_PATH, Buffer.from(process.env.KEY_HEX, 'hex'), { database: db, readWorkers: 0 });
    try {
      const claimed = await claimWebhookHead(store, process.env.QUEUE_KEY, Date.now());
      if (!claimed) throw new Error('expected pending head for ' + process.env.QUEUE_KEY);
      process.stdout.write('READY\\n');
      await new Promise(resolve => {
        let buf = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', chunk => {
          buf += chunk;
          if (buf.includes('GO')) resolve();
        });
      });
      const res = await processWebhookDelivery(store, claimed, {
        githubUrl: process.env.GITHUB_URL,
        lease: claimed.lease,
      });
      if (!res.processed) throw new Error('delivery not processed');
    } finally {
      await store.closeAsync();
      await db.close();
    }
  `, 'utf8');

  const runTwoProcesses = async (queueKey1, queueKey2) => {
    assert.notEqual(queueKey1, queueKey2, 'cross-process deliveries must land on distinct CI shards');
    const dbUrl = storeDatabaseUrl(h.database);
    assert.ok(dbUrl, 'fixture database URL must exist');
    const keyHex = h.key.toString('hex');
    const spawnWorker = (workerId, queueKey) => {
      const child = spawn(process.execPath, [workerFile], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          DB_URL: dbUrl,
          STORE_PATH: h.database,
          KEY_HEX: keyHex,
          GITHUB_URL: githubUrl,
          QUEUE_KEY: queueKey,
          WORKER_ID: workerId,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      const ready = deferred();
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        out += chunk;
        if (out.includes('READY')) ready.resolve();
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { err += chunk; });
      const exited = new Promise((resolve, reject) => {
        child.on('error', errObj => { ready.reject(errObj); reject(errObj); });
        child.on('exit', code => {
          if (code === 0) resolve();
          else {
            const e = new Error(`worker ${workerId} exited with code ${code}: ${err}`);
            ready.reject(e);
            reject(e);
          }
        });
      });
      return { child, ready: ready.promise, exited };
    };
    const w1 = spawnWorker('1', queueKey1);
    const w2 = spawnWorker('2', queueKey2);
    try {
      await Promise.all([w1.ready, w2.ready]);
      w1.child.stdin.end('GO\n');
      w2.child.stdin.end('GO\n');
      await Promise.all([w1.exited, w2.exited]);
    } catch (error) {
      w1.child.kill('SIGKILL');
      w2.child.kill('SIGKILL');
      await Promise.allSettled([w1.exited, w2.exited]);
      throw error;
    }
  };

  issuePostDelayMs = 300;
  // 4a. Two OS processes, 60 s cooldown.
  issueCreates.length = 0;
  const xprocCooldownRule = await saveEventTrigger(h.store, adminActor, '101', {
    name: 'CI Cross-Process Cooldown Script',
    event: 'workflow_run',
    action_mode: 'script',
    actor_id: 'auto',
    filters: { workflow: 'xproc-cooldown-ci', conclusions: ['failure'] },
    permissions: { github_write_tier: 'issue', capabilities: [] },
    guardrails: { cooldown_ms: 60_000, max_runs_per_day: 50 },
    script: { code: scriptCode, self_heal_mode: 'disabled', fallback_role: 'dev' },
  });
  const xpCd1 = await h.hookAsync(a.path, a.secret, '549-xp-cd-1', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    workflow_run: { id: 7101, run_attempt: 1, name: 'xproc-cooldown-ci', head_branch: 'feat-xp-a', head_sha: shardShas[0], status: 'completed', conclusion: 'failure' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  const xpCd2 = await h.hookAsync(a.path, a.secret, '549-xp-cd-2', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    workflow_run: { id: 7102, run_attempt: 1, name: 'xproc-cooldown-ci', head_branch: 'feat-xp-b', head_sha: shardShas[1], status: 'completed', conclusion: 'failure' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  await runTwoProcesses(
    copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', xpCd1.value.record_id).queue_key,
    copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', xpCd2.value.record_id).queue_key,
  );
  const xpCdRuns = await h.store.pg.sql`SELECT status, reason, script_error_code, script_reason FROM project_event_trigger_runs WHERE trigger_id=${xprocCooldownRule.trigger.id} ORDER BY status`;
  assert.equal(
    issueCreates.length,
    1,
    `cross-process cooldown must send strictly 1 POST /issues, saw ${issueCreates.length}; runs=${JSON.stringify(xpCdRuns)} ghUrls=${JSON.stringify(ghUrls.slice(-10))}`,
  );
  assert.deepEqual(
    xpCdRuns.map(r => String(r.status)),
    ['script_done', 'skipped_cooldown'],
  );

  // 4b. Two OS processes, max_runs_per_day = 1 (cooldown = 0).
  issueCreates.length = 0;
  const xprocBudgetRule = await saveEventTrigger(h.store, adminActor, '101', {
    name: 'CI Cross-Process Budget Script',
    event: 'workflow_run',
    action_mode: 'script',
    actor_id: 'auto',
    filters: { workflow: 'xproc-budget-ci', conclusions: ['failure'] },
    permissions: { github_write_tier: 'issue', capabilities: [] },
    guardrails: { cooldown_ms: 0, max_runs_per_day: 1 },
    script: { code: scriptCode, self_heal_mode: 'disabled', fallback_role: 'dev' },
  });
  const xpBg1 = await h.hookAsync(a.path, a.secret, '549-xp-bg-1', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    workflow_run: { id: 7111, run_attempt: 1, name: 'xproc-budget-ci', head_branch: 'feat-xp-c', head_sha: shardShas[2], status: 'completed', conclusion: 'failure' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  const xpBg2 = await h.hookAsync(a.path, a.secret, '549-xp-bg-2', {
    action: 'completed',
    repository: { id: 101, full_name: 'fixture/project-101' },
    workflow_run: { id: 7112, run_attempt: 1, name: 'xproc-budget-ci', head_branch: 'feat-xp-d', head_sha: shardShas[3], status: 'completed', conclusion: 'failure' },
  }, { 'X-GitHub-Event': 'workflow_run' });
  await runTwoProcesses(
    copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', xpBg1.value.record_id).queue_key,
    copyGet(h.store, 'SELECT queue_key FROM webhook_inbox WHERE delivery_record_id=?', xpBg2.value.record_id).queue_key,
  );
  const xpBgRuns = await h.store.pg.sql`SELECT status, reason, script_error_code, script_reason FROM project_event_trigger_runs WHERE trigger_id=${xprocBudgetRule.trigger.id} ORDER BY status`;
  assert.equal(
    issueCreates.length,
    1,
    `cross-process daily budget must send strictly 1 POST /issues, saw ${issueCreates.length}; runs=${JSON.stringify(xpBgRuns)} ghUrls=${JSON.stringify(ghUrls.slice(-10))}`,
  );
  assert.deepEqual(
    xpBgRuns.map(r => String(r.status)),
    ['script_done', 'skipped_budget'],
  );
});
