import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { hashPassword, randomId } from '../../../../dist/core/security.js';
import { actor as resolveSessionActor } from '../../../../dist/app/auth.js';
import { createSession } from '../../../../dist/identity/users.js';
import {
  AGENT_API_SCOPE_CATALOG,
  AGENT_TOOL_MAP,
  AGENT_EVENT_LIMITS,
  PersonalAgentEventConsumer,
  PersonalAgentEventsService,
  authenticateAgentToken,
  createAgentToken,
  pruneExpiredAgentEventInbox,
  revokeAgentToken,
} from '../../../../dist/agent-api/index.js';
import { appendPlatformEvent } from '../../../../dist/events/feed.js';

async function setupUser(store, { username = 'admin', role = 'super_admin', githubLogin = null, githubUserId = null } = {}) {
  const id = randomId();
  const pw = await hashPassword('super-secret-password-123');
  await seed(store, 'INSERT INTO users(id,username,password_hash,role,active) VALUES(?,?,?,?,1)', id, username, pw, role);
  const sess = await createSession(store, id);
  const req = { headers: { cookie: `bot_session=${sess.token}` } };
  const user = resolveSessionActor(store, req);
  if (githubLogin && githubUserId) {
    const extId = randomId();
    await store.pg.sql`
      INSERT INTO external_identities (
        id, principal_id, provider, host, connector, external_tenant, external_actor,
        display_name, status, verified_at
      )
      VALUES (
        ${extId}, ${user.context.principal_id}, 'github', 'github.com', 'oauth', 'github.com',
        ${String(githubUserId)}, ${githubLogin}, 'active', now()
      )`;
    await store.changes.changed('external_identities');
  }
  return { id, principalId: user.context.principal_id, user, sess };
}

async function seedProject(store, id, fullName) {
  await seed(store, "INSERT OR IGNORE INTO accounts(id,name,type,credentials,created_at) VALUES('acc1','Test','bot_account','{}','2026-12-05T00:00:00Z')");
  await seed(store, 'INSERT INTO repositories(id,account_id,full_name,owner_id) VALUES(?,?,?,?)', id, 'acc1', fullName, '10');
  await seed(store, 'INSERT INTO policies(repository_id) VALUES(?)', id);
  await seed(store, "INSERT OR IGNORE INTO tenants(id,github_host,github_account_id,display_name) VALUES('github.com:10','github.com','10','owner')");
  await seed(store, "INSERT OR REPLACE INTO identity_projects(project_id,tenant_id) VALUES(?,'github.com:10')", id);
}

async function grantRepoAccess(store, principalId, repoId, grantorId) {
  const grantId = randomId();
  await store.pg.sql`
    INSERT INTO scoped_grants (
      id, principal_id, tenant_id, project_id, scope, role, capabilities,
      source, grantor_id, policy, evidence, verified_at
    )
    VALUES (
      ${grantId}, ${principalId}, 'github.com:10', ${repoId}, 'project', 'project_admin',
      ${store.pg.sql.json(['tasks.read', 'knowledge.read', 'audit.read'])},
      'explicit_delegation', ${grantorId}, 'project_delegation', 'test', now()
    )`;
  await store.changes.changed('scoped_grants');
  return grantId;
}

test('catalog metadata marks personal event writes read_only: false under read scope with clear exception note', () => {
  const readScope = AGENT_API_SCOPE_CATALOG.find(s => s.id === 'read');
  assert.ok(readScope);
  assert.match(readScope.summary, /personal Agent event subscriptions/i);

  for (const [name, expectedReadOnly] of [
    ['events_subscriptions_list', true],
    ['events_subscription_dry_run', true],
    ['events_inbox', true],
    ['events_subscription_save', false],
    ['events_subscription_delete', false],
    ['events_ack', false],
  ]) {
    const tool = AGENT_TOOL_MAP.get(name);
    assert.ok(tool, `missing tool ${name}`);
    assert.equal(tool.scope, 'read', `${name} must belong to read scope`);
    assert.equal(tool.category, 'events', `${name} must have category events`);
    assert.equal(tool.read_only, expectedReadOnly, `${name} read_only mismatch`);
  }
});

test('personal event subscription CRUD enforces optimistic lock, per-user cap, target_token_id isolation, and filter_script validation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-events-crud-ut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await fixtureStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => store.closeAsync());

  await seedProject(store, '101', 'owner/alpha');
  await seedProject(store, '102', 'owner/beta');
  const alice = await setupUser(store, { username: 'alice', role: 'super_admin', githubLogin: 'alice', githubUserId: '10001' });

  const tokA = await createAgentToken(store, alice.user, { name: 'TokA', scopes: ['read'], project_ids: ['101'] });
  const tokB = await createAgentToken(store, alice.user, { name: 'TokB', scopes: ['read'] });
  const authA = await authenticateAgentToken(store, `Bearer ${tokA.token}`);
  const authB = await authenticateAgentToken(store, `Bearer ${tokB.token}`);

  const svc = new PersonalAgentEventsService(store);

  // Token pinned to repo 101 cannot select repo 102
  await assert.rejects(
    svc.saveSubscription(authA, {
      name: 'Forbidden repo',
      project_scope: 'selected',
      project_ids: ['owner/beta'],
      events: ['issue.commented'],
    }),
    { status: 403, code: 'token_project_forbidden' },
  );

  // Invalid QuickJS filter_script is rejected before saving
  await assert.rejects(
    svc.saveSubscription(authB, {
      name: 'Bad script',
      project_scope: 'all_accessible',
      events: ['issue.commented'],
      filter_script: 'function filter(event { return {',
    }),
    { status: 400, code: 'agent_event_filter_script_invalid' },
  );

  // Create token-pinned subscription for tokA via target_token_id: 'self'
  const createdPinned = await svc.saveSubscription(authA, {
    name: 'Alpha pinned to TokA',
    project_scope: 'selected',
    project_ids: ['owner/alpha'],
    target_token_id: 'self',
    events: ['pull_request.review_requested'],
    personal_filters: { review_requested_for_me: true },
  });
  const pinnedId = createdPinned.subscription.id;
  assert.equal(createdPinned.subscription.target_token_id, tokA.record.id);
  assert.deepEqual(createdPinned.subscription.project_ids, ['101']);
  assert.equal(createdPinned.subscription.revision, 1);

  // tokB MUST NOT see, update, or delete tokA's pinned subscription
  const listB = await svc.listSubscriptions(authB);
  assert.equal(listB.subscriptions.length, 0);
  await assert.rejects(
    svc.saveSubscription(authB, { id: pinnedId, expected_revision: 1, name: 'Hijack' }),
    { status: 404, code: 'agent_event_subscription_not_found' },
  );
  await assert.rejects(
    svc.deleteSubscription(authB, { id: pinnedId }),
    { status: 404, code: 'agent_event_subscription_not_found' },
  );

  // tokA updates with optimistic concurrency check
  await assert.rejects(
    svc.saveSubscription(authA, { id: pinnedId, expected_revision: 99, name: 'Stale' }),
    err => err.status === 409 && err.code === 'agent_event_subscription_revision_conflict' && err.detail?.current_revision === 1,
  );
  const updated = await svc.saveSubscription(authA, {
    id: pinnedId,
    expected_revision: 1,
    name: 'Alpha renamed',
    events: ['pull_request.review_requested', 'pull_request_review_comment.created'],
  });
  assert.equal(updated.subscription.revision, 2);
  assert.equal(updated.subscription.name, 'Alpha renamed');

  // Revoking tokA cascades deletion of its pinned subscription (never widens to tokB!)
  await revokeAgentToken(store, alice.user, tokA.record.id);
  const remaining = await store.pg.sql`SELECT id FROM agent_event_subscriptions WHERE id = ${pinnedId}`;
  assert.equal(remaining.length, 0);

  // Per-user quota cap (30) holds under concurrent creates
  for (let i = 0; i < AGENT_EVENT_LIMITS.max_subscriptions_per_user - 2; i++) {
    await svc.saveSubscription(authB, {
      name: `Sub ${i}`,
      project_scope: 'all_accessible',
      events: ['issue.commented'],
    });
  }
  const race = await Promise.allSettled(
    [0, 1, 2, 3].map(i =>
      svc.saveSubscription(authB, {
        name: `Race ${i}`,
        project_scope: 'all_accessible',
        events: ['issue.commented'],
      }),
    ),
  );
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 2);
  assert.deepEqual(
    race.filter(r => r.status === 'rejected').map(r => r.reason.code),
    ['agent_event_subscription_limit_reached', 'agent_event_subscription_limit_reached'],
  );
});

test('expired_gap, 48h retention, 5000-cap trimming, redaction, and monotonic bounded ack stay exact without cross-principal or cross-token leakage', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-events-gap-ut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await fixtureStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => store.closeAsync());

  let nowMs = Date.parse('2026-12-24T00:00:00Z');
  const clock = () => nowMs;

  await seedProject(store, '101', 'owner/alpha');
  await seedProject(store, '102', 'owner/beta');
  const alice = await setupUser(store, { username: 'alice', role: 'super_admin', githubLogin: 'alice', githubUserId: '10001' });
  const bob = await setupUser(store, { username: 'bob', role: 'project_admin', githubLogin: 'bob', githubUserId: '10002' });
  await grantRepoAccess(store, bob.principalId, '102', alice.principalId);

  const tokAliceA = await createAgentToken(store, alice.user, { name: 'Alice-Alpha', scopes: ['read'], project_ids: ['101'] });
  const tokAliceB = await createAgentToken(store, alice.user, { name: 'Alice-Beta', scopes: ['read'], project_ids: ['102'] });
  const tokAliceAll = await createAgentToken(store, alice.user, { name: 'Alice-All', scopes: ['read'] });
  const tokBob = await createAgentToken(store, bob.user, { name: 'Bob-Beta', scopes: ['read'], project_ids: ['102'] });

  const authAliceA = await authenticateAgentToken(store, `Bearer ${tokAliceA.token}`);
  const authAliceB = await authenticateAgentToken(store, `Bearer ${tokAliceB.token}`);
  const authAliceAll = await authenticateAgentToken(store, `Bearer ${tokAliceAll.token}`);
  const authBob = await authenticateAgentToken(store, `Bearer ${tokBob.token}`);

  const svc = new PersonalAgentEventsService(store, { clock, maxInboxItemsPerUser: 4 });
  const consumer = new PersonalAgentEventConsumer(store, { clock, maxInboxItemsPerUser: 4 });

  await svc.saveSubscription(authAliceAll, {
    name: 'Alice mentions',
    project_scope: 'all_accessible',
    events: ['issue.commented'],
    personal_filters: { mentions_me: true, exclude_self: true },
  });
  await svc.saveSubscription(authBob, {
    name: 'Bob mentions',
    project_scope: 'all_accessible',
    events: ['issue.commented'],
    personal_filters: { mentions_me: true, exclude_self: true },
  });

  const emitComment = async (eventKey, repoId, repoName, body, actor = 'carol') => {
    await store.pg.transaction(sql => appendPlatformEvent(sql, {
      event_key: eventKey,
      project_id: repoId,
      event_type: 'issue.commented',
      dedup_key: eventKey,
      payload: JSON.stringify({
        repository: repoName,
        event_type: 'issue.commented',
        issue_number: 1,
        actor,
        actor_user_id: '99999',
        comment_body_excerpt: body,
        mentions: body.includes('@alice') && body.includes('@bob') ? ['alice', 'bob'] : body.includes('@alice') ? ['alice'] : ['bob'],
      }),
      created_at: nowMs,
    }));
    await consumer.fanOut({ waitForWriters: true });
  };

  // Emit event 1 (repo 101 for Alice, includes a bpat_ token that MUST be redacted!)
  await emitComment('ev-1', '101', 'owner/alpha', `hi @alice secret ${tokAliceAll.token}`);
  // Emit event 2 (repo 102 for Alice AND Bob)
  await emitComment('ev-2', '102', 'owner/beta', 'hi @alice and @bob');

  const inboxAliceA1 = await svc.readInbox(authAliceA);
  assert.equal(inboxAliceA1.items.length, 1);
  assert.equal(inboxAliceA1.items[0].repository_id, '101');
  assert.equal(inboxAliceA1.expired_gap, false);
  // Credential redaction check
  assert.equal(JSON.stringify(inboxAliceA1.items[0].payload).includes(tokAliceAll.token), false);
  assert.match(JSON.stringify(inboxAliceA1.items[0].payload), /\[REDACTED\]/);

  const seqAlpha1 = inboxAliceA1.items[0].seq;
  const inboxBob1 = await svc.readInbox(authBob);
  assert.equal(inboxBob1.items.length, 1);
  const seqBob1 = inboxBob1.items[0].seq;
  assert.ok(seqBob1 > seqAlpha1);

  // Cross-principal & cross-token ACK bounds: Alice-Alpha MUST NOT ack Bob's seq or repo 102's seq!
  await assert.rejects(
    svc.ackCursor(authAliceA, { seq: seqBob1 }),
    err => err.status === 400 && err.code === 'agent_event_ack_out_of_range' && err.detail?.max_ackable_seq === seqAlpha1,
  );
  await assert.rejects(
    svc.ackCursor(authAliceA, { seq: 999999 }),
    { status: 400, code: 'agent_event_ack_out_of_range' },
  );

  // Monotonic ACK for Alice-Alpha (token:<tokAliceA.id>)
  const ack1 = await svc.ackCursor(authAliceA, { seq: seqAlpha1 });
  assert.equal(ack1.advanced, true);
  assert.equal(ack1.last_acked_seq, seqAlpha1);
  assert.equal(ack1.consumer_key, `token:${tokAliceA.record.id}`);

  // Repeating lower seq never regresses cursor
  const ackLower = await svc.ackCursor(authAliceA, { seq: 0 });
  assert.equal(ackLower.advanced, false);
  assert.equal(ackLower.last_acked_seq, seqAlpha1);

  // Consumer isolation: custom consumer_id starts at 0 independently of token cursor
  const inboxCustom = await svc.readInbox(authAliceA, { consumer_id: 'script-2' });
  assert.equal(inboxCustom.consumer_key, 'consumer:script-2');
  assert.equal(inboxCustom.items.length, 1);

  // Advance clock by 49 hours (> 48h TTL) BEFORE running sweep!
  nowMs += 49 * 3600_000;

  // 1) Alice-Alpha already ACKed seqAlpha1; Bob's & Alice-Beta's events expired, but Alice-Alpha did NOT miss anything -> expired_gap MUST be false!
  const aliceACaughtUp = await svc.readInbox(authAliceA);
  assert.equal(aliceACaughtUp.items.length, 0);
  assert.equal(aliceACaughtUp.expired_gap, false, 'caught-up token must NOT get false expired_gap from other tokens or principals');

  // 2) Alice-Beta never ACKed its repo-102 event -> expired_gap MUST be true even BEFORE background sweep!
  const aliceBLagBeforeSweep = await svc.readInbox(authAliceB);
  assert.equal(aliceBLagBeforeSweep.items.length, 0);
  assert.equal(aliceBLagBeforeSweep.expired_gap, true, 'expired event > cursor must set expired_gap before sweep');

  // 3) Run 48h retention sweep -> expired rows deleted & watermarks persisted
  const pruned = await pruneExpiredAgentEventInbox(store, { nowMs, maxInboxItemsPerUser: 4 });
  assert.equal(pruned.expired_removed, 3);

  // After sweep: Alice-Alpha still false, Alice-Beta still true!
  assert.equal((await svc.readInbox(authAliceA)).expired_gap, false);
  const aliceBLagAfterSweep = await svc.readInbox(authAliceB);
  assert.equal(aliceBLagAfterSweep.expired_gap, true, 'expired_gap must remain true after sweep via watermark');
  assert.ok(aliceBLagAfterSweep.next_seq > 0);

  // Alice-Beta acknowledges next_seq -> expired_gap cleanly clears!
  const ackGap = await svc.ackCursor(authAliceB, { seq: aliceBLagAfterSweep.next_seq });
  assert.equal(ackGap.advanced, true);
  assert.equal((await svc.readInbox(authAliceB)).expired_gap, false);

  // New event for Alice-Alpha after expiry: still expired_gap=false for Alice-Alpha!
  await emitComment('ev-3', '101', 'owner/alpha', 'new ping @alice');
  const aliceANew = await svc.readInbox(authAliceA);
  assert.equal(aliceANew.items.length, 1);
  assert.equal(aliceANew.expired_gap, false);
  await svc.ackCursor(authAliceA, { seq: aliceANew.items[0].seq });

  // 4) Per-user cap trimming (configured maxInboxItemsPerUser = 4):
  // Insert 5 more events for Alice in repo 101 -> oldest 2 get trimmed into watermarks!
  for (let i = 4; i <= 8; i++) {
    nowMs += 1000;
    await emitComment(`ev-${i}`, '101', 'owner/alpha', `burst ${i} @alice`);
  }
  const aliceBurst = await svc.readInbox(authAliceA);
  assert.equal(aliceBurst.items.length, 4, 'per-user cap keeps only 4 newest items');
  assert.equal(aliceBurst.expired_gap, true, 'trimmed unconsumed items above per-user cap must report expired_gap: true');
});
