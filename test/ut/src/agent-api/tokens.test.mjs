import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import { hashPassword, randomId } from '../../../../dist/core/security.js';
import { actor as resolveSessionActor } from '../../../../dist/app/auth.js';
import { createSession } from '../../../../dist/identity/users.js';
import { assertCurrent, authorize } from '../../../../dist/identity/authorization.js';
import {
  AGENT_TOKEN_LIMITS,
  authenticateAgentToken,
  createAgentToken,
  getAgentTokenCacheStatsForTest,
  listAgentTokens,
  revokeAgentToken,
  setAgentTokenCacheLimitsForTest,
  updateAgentToken,
} from '../../../../dist/agent-api/tokens.js';
import { publicText } from '../../../../runner/credential-redaction.mjs';
import { scanPublicBoardText } from '../../../../dist/public-board/security-scan.js';

async function setupUser(store, { username = 'admin', role = 'super_admin' } = {}) {
  const id = randomId();
  const pw = await hashPassword('super-secret-password-123');
  await seed(store, 'INSERT INTO users(id,username,password_hash,role,active) VALUES(?,?,?,?,1)', id, username, pw, role);
  const sess = await createSession(store, id);
  const req = { headers: { cookie: `bot_session=${sess.token}` } };
  const user = resolveSessionActor(store, req);
  return { id, user, sess };
}

async function seedProject(store, id, fullName) {
  await seed(store, "INSERT OR IGNORE INTO accounts(id,name,type,credentials,created_at) VALUES('acc1','Test','bot_account','{}','2026-12-05T00:00:00Z')");
  await seed(store, 'INSERT INTO repositories(id,account_id,full_name,owner_id) VALUES(?,?,?,?)', id, 'acc1', fullName, '10');
  await seed(store, 'INSERT INTO policies(repository_id) VALUES(?)', id);
  await seed(store, "INSERT OR IGNORE INTO tenants(id,github_host,github_account_id,display_name) VALUES('github.com:10','github.com','10','owner')");
  await seed(store, "INSERT OR REPLACE INTO identity_projects(project_id,tenant_id) VALUES(?,'github.com:10')", id);
}

test('Personal Agent API tokens store only hashes, attenuate capabilities, enforce revocation/expiry, and trigger redaction/scanners', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tokens-ut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await fixtureStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => store.closeAsync());

  await seedProject(store, '101', 'owner/alpha');
  await seedProject(store, '102', 'owner/beta');
  const { id: userId, user } = await setupUser(store, { username: 'alice', role: 'super_admin' });

  // Create token with read + config pinned to repo 101
  const { token, record } = await createAgentToken(store, user, {
    name: 'Local Claude Code',
    scopes: ['read', 'config'],
    project_ids: ['101'],
    expires_in_days: 30,
  });

  assert.match(token, /^bpat_[a-f0-9]{12}\.[a-f0-9]{48}$/);
  assert.equal(record.token_prefix, token.slice(0, 17));
  assert.deepEqual(record.scopes, ['read', 'config']);
  assert.deepEqual(record.project_ids, ['101']);
  assert.equal(record.status, 'active');

  // Database never stores raw token plaintext
  const dbRow = copyGet(store, 'SELECT * FROM agent_api_tokens WHERE id=?', record.id);
  assert.ok(dbRow);
  assert.equal(JSON.stringify(dbRow).includes(token), false);

  // Listing returns metadata only (no raw token)
  const listed = await listAgentTokens(store, user);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, record.id);
  assert.equal('token' in listed[0], false);

  // Self-identifying redactor & public board security scanner both catch bpat_ tokens
  const cleaned = publicText(`Authorization: Bearer ${token}`);
  assert.equal(cleaned.includes(token), false);
  assert.match(cleaned, /\[REDACTED\]/);
  const violation = scanPublicBoardText(`TOKEN = "${token}"\n`, 'builders/test.py');
  assert.equal(violation?.code, 'board_output_secret_blocked', 'board security scanner blocks bpat_ tokens');

  // Authenticating resolves a live ActorContext attenuated strictly below super_admin platform privileges
  const auth = await authenticateAgentToken(store, `Bearer ${token}`);
  assert.equal(auth.user.id, userId);
  assert.equal(auth.actor.channel, 'api');
  // Allowed by token scopes ('read', 'config'):
  authorize(auth.actor, 'tasks.read', { project_id: '101' });
  authorize(auth.actor, 'config.write', { project_id: '101' });
  authorize(auth.actor, 'roles.edit', { project_id: '101' });
  authorize(auth.actor, 'schedules.manage', { project_id: '101' });
  // Denied even though owner is super_admin:
  assert.throws(() => authorize(auth.actor, 'platform.manage'), { code: 'capability_forbidden' });
  assert.throws(() => authorize(auth.actor, 'grants.manage'), { code: 'capability_forbidden' });
  assert.throws(() => authorize(auth.actor, 'tasks.write', { project_id: '101' }), { code: 'capability_forbidden' });
  assert.throws(() => authorize(auth.actor, 'knowledge.write', { project_id: '101' }), { code: 'capability_forbidden' });

  // Revoking hard-deletes the row, removes it from listAgentTokens, and fails both mid-flight and future auth
  const revoked = await revokeAgentToken(store, user, record.id);
  assert.equal(revoked.deleted, true);
  assert.equal(copyGet(store, 'SELECT * FROM agent_api_tokens WHERE id=?', record.id), undefined);
  assert.equal((await listAgentTokens(store, user)).length, 0);
  assert.throws(() => assertCurrent(auth.actor), { status: 401, code: 'invalid_agent_token' });
  await assert.rejects(authenticateAgentToken(store, `Bearer ${token}`), { status: 401, code: 'invalid_agent_token' });

  // Expired tokens fail authentication
  const { token: expToken, record: expRec } = await createAgentToken(store, user, {
    name: 'Expiring',
    scopes: ['read'],
    expires_in_days: 1,
  });
  await seed(store, 'UPDATE agent_api_tokens SET expires_at=? WHERE id=?', Date.now() - 1000, expRec.id);
  await assert.rejects(authenticateAgentToken(store, `Bearer ${expToken}`), { status: 401, code: 'invalid_agent_token' });

  // Disabling the owner user immediately invalidates all active tokens
  const { token: activeToken } = await createAgentToken(store, user, { name: 'Active', scopes: ['read'] });
  await authenticateAgentToken(store, `Bearer ${activeToken}`);
  await seed(store, 'UPDATE users SET active=0 WHERE id=?', userId);
  await assert.rejects(authenticateAgentToken(store, `Bearer ${activeToken}`), { status: 401, code: 'invalid_agent_token' });
});

test('Agent token creation validates scopes, project access, TTL bounds, and active token cap', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tokens-limits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await fixtureStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => store.closeAsync());

  await seedProject(store, '201', 'owner/one');
  await seedProject(store, '202', 'owner/two');
  const { user } = await setupUser(store, { username: 'bob', role: 'project_admin' });

  // project_admin without access to repo 201 cannot pin project_ids: ['201']
  await assert.rejects(createAgentToken(store, user, { name: 'Bad', scopes: ['read'], project_ids: ['201'] }), {
    status: 403,
    code: 'repository_forbidden',
  });
  await assert.rejects(createAgentToken(store, user, { name: 'Bad', scopes: [] }), {
    status: 400,
    code: 'invalid_token_scopes',
  });
  await assert.rejects(createAgentToken(store, user, { name: 'Bad', scopes: ['platform.manage'] }), {
    status: 400,
    code: 'invalid_token_scopes',
  });
  await assert.rejects(createAgentToken(store, user, { name: 'Bad', scopes: ['read'], expires_in_days: 999 }), {
    status: 400,
    code: 'invalid_expires_in_days',
  });

  // Active token cap
  for (let i = 0; i < AGENT_TOKEN_LIMITS.max_active_per_user; i++) {
    await createAgentToken(store, user, { name: `Token ${i}`, scopes: ['read'] });
  }
  await assert.rejects(createAgentToken(store, user, { name: 'Overflow', scopes: ['read'] }), {
    status: 409,
    code: 'agent_token_limit_reached',
  });
});

test('Creations at once never pass the active token cap', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tokens-race-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await fixtureStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => store.closeAsync());
  const { user } = await setupUser(store, { username: 'carol', role: 'super_admin' });
  for (let i = 0; i < AGENT_TOKEN_LIMITS.max_active_per_user - 2; i++) await createAgentToken(store, user, { name: `Token ${i}`, scopes: ['read'] });
  // Four creations race for the last two places: the user's row serializes them, so two succeed and two are refused.
  const outcomes = await Promise.allSettled([0, 1, 2, 3].map(i => createAgentToken(store, user, { name: `Race ${i}`, scopes: ['read'] })));
  assert.equal(outcomes.filter(o => o.status === 'fulfilled').length, 2);
  assert.deepEqual(outcomes.filter(o => o.status === 'rejected').map(o => o.reason.code), ['agent_token_limit_reached', 'agent_token_limit_reached']);
  assert.equal(copyGet(store, 'SELECT count(*) AS n FROM agent_api_tokens').n, AGENT_TOKEN_LIMITS.max_active_per_user);
});

test('A token deleted by another process, or with its user, stops the requests it authorized', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tokens-revoked-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await fixtureStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => store.closeAsync());
  await seedProject(store, '301', 'owner/gamma');
  const { id: userId, user } = await setupUser(store, { username: 'dave', role: 'super_admin' });
  const { token, record } = await createAgentToken(store, user, { name: 'Elsewhere', scopes: ['read'] });
  const auth = await authenticateAgentToken(store, `Bearer ${token}`);
  authorize(auth.actor, 'tasks.read', { project_id: '301' });
  // Another control plane process revokes it: this one hears the deletion and refuses the token's next authorization.
  await store.pg.sql`DELETE FROM agent_api_tokens WHERE id = ${record.id}`;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try { assertCurrent(auth.actor); } catch (error) { assert.equal(error.code, 'invalid_agent_token'); break; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.throws(() => assertCurrent(auth.actor), { status: 401, code: 'invalid_agent_token' });

  // Deleting the user deletes its tokens in the same transaction.
  await createAgentToken(store, user, { name: 'Kept until the user goes', scopes: ['read'] });
  assert.equal(copyGet(store, 'SELECT count(*) AS n FROM agent_api_tokens WHERE user_id=?', userId).n, 1);
  await seed(store, 'DELETE FROM users WHERE id=?', userId);
  assert.equal(copyGet(store, 'SELECT count(*) AS n FROM agent_api_tokens WHERE user_id=?', userId).n, 0);
});

test('A revocation not heard while the listening connection was down stops the token once it listens again', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tokens-relisten-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await fixtureStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => store.closeAsync());
  await seedProject(store, '302', 'owner/delta');
  const { user } = await setupUser(store, { username: 'erin', role: 'super_admin' });
  const { token, record } = await createAgentToken(store, user, { name: 'Unheard', scopes: ['read'] });
  const auth = await authenticateAgentToken(store, `Bearer ${token}`);
  // Deleted without its notification, as one sent while the connection was down is lost.
  await store.pg.transaction(async sql => {
    await sql`ALTER TABLE agent_api_tokens DISABLE TRIGGER agent_api_tokens_revoked`;
    await sql`DELETE FROM agent_api_tokens WHERE id = ${record.id}`;
    await sql`ALTER TABLE agent_api_tokens ENABLE TRIGGER agent_api_tokens_revoked`;
  });
  await new Promise(resolve => setTimeout(resolve, 100));
  assertCurrent(auth.actor);
  await store.pg.sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = current_database() AND query ILIKE 'listen%' AND pid <> pg_backend_pid()`;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try { assertCurrent(auth.actor); } catch (error) { assert.equal(error.code, 'invalid_agent_token'); break; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.throws(() => assertCurrent(auth.actor), { status: 401, code: 'invalid_agent_token' });
});

test('Agent tokens support updating name, scopes, project_ids, and extending expiry with live invalidation and cap enforcement', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tokens-update-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await fixtureStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => store.closeAsync());

  await seedProject(store, '401', 'owner/one');
  await seedProject(store, '402', 'owner/two');
  const { id: adminId, user: admin } = await setupUser(store, { username: 'alice', role: 'super_admin' });
  const { user: other } = await setupUser(store, { username: 'bob', role: 'project_admin' });

  const { token, record } = await createAgentToken(store, admin, {
    name: 'Initial Read',
    scopes: ['read'],
    project_ids: ['401'],
    expires_in_days: 10,
  });
  const initialExpMs = Date.parse(record.expires_at);

  // Stale authenticated actor sees authorization_changed immediately once permissions/projects/expiry update.
  const authBefore = await authenticateAgentToken(store, `Bearer ${token}`);
  assertCurrent(authBefore.actor);

  // Update name, expand scopes + projects, and extend by 30 days (10 + 30 = 40 days from creation).
  const updated = await updateAgentToken(store, admin, record.id, {
    name: 'Expanded Agent',
    scopes: ['read', 'tasks', 'config'],
    project_ids: ['401', '402'],
    extend_days: 30,
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.record.name, 'Expanded Agent');
  assert.deepEqual(updated.record.scopes, ['read', 'tasks', 'config']);
  assert.deepEqual(updated.record.project_ids, ['401', '402']);
  const extendedExpMs = Date.parse(updated.record.expires_at);
  assert.ok(extendedExpMs >= initialExpMs + 29 * 24 * 3600_000, 'extend_days adds onto existing expires_at');
  assert.throws(() => assertCurrent(authBefore.actor), { status: 409, code: 'authorization_changed' });

  // Fresh authentication immediately reflects the expanded scopes and projects.
  const authExpanded = await authenticateAgentToken(store, `Bearer ${token}`);
  authorize(authExpanded.actor, 'tasks.write', { project_id: '402' });
  authorize(authExpanded.actor, 'config.write', { project_id: '401' });

  // Switch project_ids back to null (all authorized projects) and narrow scopes back to ['read'].
  const narrowed = await updateAgentToken(store, admin, record.id, {
    scopes: ['read'],
    project_ids: null,
  });
  assert.deepEqual(narrowed.record.scopes, ['read']);
  assert.equal(narrowed.record.project_ids, null);
  assert.throws(() => assertCurrent(authExpanded.actor), { status: 409, code: 'authorization_changed' });

  const authNarrowed = await authenticateAgentToken(store, `Bearer ${token}`);
  authorize(authNarrowed.actor, 'tasks.read', { project_id: '402' });
  assert.throws(() => authorize(authNarrowed.actor, 'tasks.write', { project_id: '401' }), { code: 'capability_forbidden' });

  // Cross-process SQL update fires PG agent_token_updated trigger and invalidates cached in-flight actor.
  await store.pg.sql`UPDATE agent_api_tokens SET scopes = ${JSON.stringify(['tasks'])} WHERE id = ${record.id}`;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try { assertCurrent(authNarrowed.actor); } catch (error) { assert.equal(error.code, 'authorization_changed'); break; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.throws(() => assertCurrent(authNarrowed.actor), { status: 409, code: 'authorization_changed' });

  // Validation checks: empty body, null/empty scopes, conflicting TTL fields, exceeding 365d limit, unauthorized repo, cross-user.
  await assert.rejects(updateAgentToken(store, admin, record.id, {}), { status: 400, code: 'invalid_field' });
  await assert.rejects(updateAgentToken(store, admin, record.id, { scopes: [] }), { status: 400, code: 'invalid_token_scopes' });
  await assert.rejects(updateAgentToken(store, admin, record.id, { scopes: null }), { status: 400, code: 'invalid_token_scopes' });
  await assert.rejects(updateAgentToken(store, admin, record.id, { extend_days: 10, expires_in_days: 30 }), { status: 400, code: 'invalid_expires_in_days' });
  await assert.rejects(updateAgentToken(store, admin, record.id, { extend_days: 365 }), { status: 400, code: 'agent_token_expiry_exceeds_limit' });
  await assert.rejects(updateAgentToken(store, other, record.id, { extend_days: 7 }), { status: 404, code: 'agent_token_not_found' });

  // expires_in_days resets expiry to 365 days from now cleanly.
  const toppedUp = await updateAgentToken(store, admin, record.id, { expires_in_days: 365 });
  assert.ok(Date.parse(toppedUp.record.expires_at) > Date.now() + 364 * 24 * 3600_000);

  // Expired token reactivation via extend_days works when under active cap, and is blocked when at cap.
  const { token: expToken, record: expRec } = await createAgentToken(store, admin, { name: 'Expired One', scopes: ['read'], expires_in_days: 1 });
  // Expiring this token is setup, not part of the missed-update scenario below: suppress its notification so it cannot
  // arrive after authReactivated authenticates and bump the token version a second time.
  await store.pg.transaction(async sql => {
    await sql`ALTER TABLE agent_api_tokens DISABLE TRIGGER agent_api_tokens_updated`;
    await sql`UPDATE agent_api_tokens SET expires_at = ${Date.now() - 5000} WHERE id = ${expRec.id}`;
    await sql`ALTER TABLE agent_api_tokens ENABLE TRIGGER agent_api_tokens_updated`;
  });
  await assert.rejects(authenticateAgentToken(store, `Bearer ${expToken}`), { status: 401, code: 'invalid_agent_token' });

  // Fill remaining active slots up to max_active_per_user (already have 1 active: `record`).
  const activeCountNow = Number(copyGet(store, 'SELECT count(*) AS n FROM agent_api_tokens WHERE user_id=? AND expires_at>?', adminId, Date.now()).n);
  for (let i = activeCountNow; i < AGENT_TOKEN_LIMITS.max_active_per_user; i++) {
    await createAgentToken(store, admin, { name: `Filler ${i}`, scopes: ['read'] });
  }
  await assert.rejects(updateAgentToken(store, admin, expRec.id, { extend_days: 7 }), {
    status: 409,
    code: 'agent_token_limit_reached',
  });

  // Deleting one active token allows reactivating the expired token via extend_days.
  await revokeAgentToken(store, admin, record.id);
  // Suppress the reactivation notification likewise: it is a legitimate setup update whose delayed delivery must not
  // invalidate the fresh actor before the deliberate trigger-disabled update below.
  const reactivated = await store.pg.transaction(async sql => {
    await sql`ALTER TABLE agent_api_tokens DISABLE TRIGGER agent_api_tokens_updated`;
    const result = await updateAgentToken(store, admin, expRec.id, { extend_days: 14 });
    await sql`ALTER TABLE agent_api_tokens ENABLE TRIGGER agent_api_tokens_updated`;
    return result;
  });
  assert.equal(reactivated.record.status, 'active');
  assert.ok(Date.parse(reactivated.record.expires_at) >= Date.now() + 13 * 24 * 3600_000);
  const authReactivated = await authenticateAgentToken(store, `Bearer ${expToken}`);
  assert.equal(authReactivated.token.id, expRec.id);

  // An update missed while the LISTEN connection was down is detected once listening resumes without racing revocations.
  await store.pg.transaction(async sql => {
    await sql`ALTER TABLE agent_api_tokens DISABLE TRIGGER agent_api_tokens_updated`;
    await sql`UPDATE agent_api_tokens SET scopes = ${JSON.stringify(['tasks'])} WHERE id = ${expRec.id}`;
    await sql`ALTER TABLE agent_api_tokens ENABLE TRIGGER agent_api_tokens_updated`;
  });
  await new Promise(resolve => setTimeout(resolve, 100));
  assertCurrent(authReactivated.actor);
  await store.pg.sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = current_database() AND query ILIKE 'listen%' AND pid <> pg_backend_pid()`;
  const relistenDeadline = Date.now() + 5000;
  while (Date.now() < relistenDeadline) {
    try { assertCurrent(authReactivated.actor); } catch (error) { assert.equal(error.code, 'authorization_changed'); break; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.throws(() => assertCurrent(authReactivated.actor), { status: 409, code: 'authorization_changed' });

  // Regression: a fresh authentication observing a missed update before LISTEN reconnect must NOT mask the update
  // for older in-flight actors; older actors are invalidated immediately while the fresh actor remains valid across reconnect.
  const authBeforeMask = await authenticateAgentToken(store, `Bearer ${expToken}`);
  assertCurrent(authBeforeMask.actor);
  await store.pg.transaction(async sql => {
    await sql`ALTER TABLE agent_api_tokens DISABLE TRIGGER agent_api_tokens_updated`;
    await sql`UPDATE agent_api_tokens SET scopes = ${JSON.stringify(['read'])} WHERE id = ${expRec.id}`;
    await sql`ALTER TABLE agent_api_tokens ENABLE TRIGGER agent_api_tokens_updated`;
  });
  const authFreshAfterMissed = await authenticateAgentToken(store, `Bearer ${expToken}`);
  assertCurrent(authFreshAfterMissed.actor);
  assert.throws(() => assertCurrent(authBeforeMask.actor), { status: 409, code: 'authorization_changed' });
  await store.pg.sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = current_database() AND query ILIKE 'listen%' AND pid <> pg_backend_pid()`;
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.throws(() => assertCurrent(authBeforeMask.actor), { status: 409, code: 'authorization_changed' });
  assertCurrent(authFreshAfterMissed.actor);
});

test('Agent token in-memory revocation and tracking caches enforce capacity bounds fail-closed and prune expired entries', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tokens-bounds-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await fixtureStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => {
    setAgentTokenCacheLimitsForTest(null);
    return store.closeAsync();
  });

  setAgentTokenCacheLimitsForTest({ maxTrackedTokens: 3, maxRevokedTokens: 3, unknownRevokedRetentionMs: 50 });
  await seedProject(store, '501', 'owner/bounded');
  const { user } = await setupUser(store, { username: 'frank', role: 'super_admin' });

  const created = [];
  for (let i = 0; i < 5; i++) {
    const res = await createAgentToken(store, user, { name: `Cap ${i}`, scopes: ['read'], expires_in_days: 1 });
    const auth = await authenticateAgentToken(store, `Bearer ${res.token}`);
    created.push({ ...res, auth });
  }

  let stats = getAgentTokenCacheStatsForTest(store);
  assert.ok(stats.authenticated <= 3, `authenticated exceeded bound: ${stats.authenticated}`);
  assert.ok(stats.fingerprints <= 3, `fingerprints exceeded bound: ${stats.fingerprints}`);
  assert.ok(stats.versions <= 3, `versions exceeded bound: ${stats.versions}`);
  // Evicted oldest in-flight actor fails closed with authorization_changed instead of silently bypassing checks.
  assert.throws(() => assertCurrent(created[0].auth.actor), { status: 409, code: 'authorization_changed' });
  assertCurrent(created[4].auth.actor);

  for (const item of created) {
    await revokeAgentToken(store, user, item.record.id);
  }
  stats = getAgentTokenCacheStatsForTest(store);
  assert.ok(stats.revoked <= 3, `revoked cache exceeded bound: ${stats.revoked}`);
  assert.equal(stats.authenticated, 0);
  assert.equal(stats.fingerprints, 0);

  // Advancing past token expiry clears all revoked entries automatically.
  const futureStats = getAgentTokenCacheStatsForTest(store, Date.now() + 2 * 24 * 3600_000);
  assert.equal(futureStats.revoked, 0);
});
