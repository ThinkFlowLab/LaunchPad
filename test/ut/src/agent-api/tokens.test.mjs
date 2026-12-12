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
  listAgentTokens,
  revokeAgentToken,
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
