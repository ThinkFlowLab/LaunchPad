import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository, testPassword, fixtureClient } from '../../../fixtures/helpers.mjs';

const createUser = async (admin, username, extra = {}) => {
  const password = testPassword();
  const created = await admin('/api/users', 'POST', { username, password, ...extra });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const client = fixtureClient(admin.harness);
  const login = await client('/api/auth/login', 'POST', { username, password });
  assert.equal(login.status, 200, JSON.stringify(login.value));
  return { id: created.value.user.id, client, password };
};

test('user profile API: defaults, strict validation, patch/merge/clear, conflicts, size and deletion', async t => {
  const h = await harness(t), { admin } = await setup(h);
  const { id, client } = await createUser(admin, 'profile-user');

  const initial = await client('/api/me/profile');
  assert.equal(initial.status, 200, JSON.stringify(initial.value));
  assert.equal(initial.headers.get('cache-control'), 'private, no-store');
  assert.equal(initial.value.schema_version, 1);
  assert.equal(initial.value.revision, '0');
  assert.equal(initial.value.has_profile, false);
  assert.deepEqual(initial.value.profile, {});
  assert.equal(initial.value.unavailable_repository_count, 0);
  assert.equal(initial.value.updated_at, null);
  assert.equal(initial.value.effective.language, 'zh-CN');
  assert.equal(initial.value.effective.timezone, 'Asia/Shanghai');
  assert.equal(initial.value.effective.address, 'profile-user');
  assert.deepEqual(initial.value.effective.reporting, { detail: 'standard' });
  assert.deepEqual(initial.value.effective.quiet_hours, []);
  assert.deepEqual(initial.value.effective.focus, { topics: [], repository_ids: [] });
  // GET creates no tombstone row.
  assert.equal((await h.store.pg.sql`SELECT 1 FROM user_profiles WHERE user_id=${id}`).length, 0);

  // Validation errors map to the documented codes and leave nothing stored.
  assert.equal((await client('/api/me/profile', 'PUT', { patch: { language: 'en' } })).value.error, 'profile_revision_required');
  const malformed = await client('/api/me/profile', 'PUT', { revision: 'abc', patch: { language: 'en' } });
  assert.equal(malformed.value.error, 'profile_invalid');
  assert.equal(malformed.value.detail.current_revision, '0');
  assert.equal((await client('/api/me/profile', 'PUT', { revision: '-1', patch: { language: 'en' } })).value.error, 'profile_invalid');
  assert.equal((await client('/api/me/profile', 'PUT', { patch: { language: 'en' } })).value.error, 'profile_revision_required');
  assert.equal((await client('/api/me/profile', 'PUT', { patch: { language: 'en' } })).value.detail.current_revision, '0');
  assert.equal((await client('/api/me/profile', 'PUT', { revision: '0', patch: { language: 'fr' } })).value.error, 'profile_invalid');
  assert.equal((await client('/api/me/profile', 'PUT', { revision: '0', patch: { timezone: '+08:00' } })).value.error, 'profile_timezone_invalid');
  assert.equal((await client('/api/me/profile', 'PUT', { revision: '0', patch: { quiet_hours: [{ start: '22:00', end: '22:00', days: [1] }] } })).value.error, 'profile_quiet_hours_invalid');
  assert.equal((await client('/api/me/profile', 'PUT', { revision: '0', patch: {} })).value.error, 'profile_invalid');
  const big = await client('/api/me/profile', 'PUT', { revision: '0', patch: { background: 'x'.repeat(20000) } });
  assert.equal(big.status, 413);
  assert.equal(big.value.error, 'profile_payload_too_large');

  // First save: revision 1, NFC strings stored and returned; effective defaults fill unset fields.
  const saved = await client('/api/me/profile', 'PUT', { revision: '0', patch: {
    language: 'en', address: '  Alice  ', background: 'Builds distributed systems.',
    reporting: { detail: 'concise' }, quiet_hours: [{ start: '22:00', end: '08:00', days: [1, 2, 3, 4, 5] }],
  } });
  assert.equal(saved.status, 200, JSON.stringify(saved.value));
  assert.equal(saved.value.revision, '1');
  assert.equal(saved.value.has_profile, true);
  assert.equal(saved.value.profile.address, 'Alice');
  assert.deepEqual(saved.value.profile.reporting, { detail: 'concise' });
  assert.deepEqual(saved.value.effective, {
    language: 'en', timezone: 'Asia/Shanghai', address: 'Alice', background: 'Builds distributed systems.',
    reporting: { detail: 'concise' }, quiet_hours: [{ start: '22:00', end: '08:00', days: [1, 2, 3, 4, 5] }],
    focus: { topics: [], repository_ids: [] },
  });
  assert.ok(saved.value.updated_at);

  // A same-value patch is a no-op: revision stays, no audit row appended.
  const noop = await client('/api/me/profile', 'PUT', { revision: '1', patch: { language: 'en', address: 'Alice' } });
  assert.equal(noop.status, 200);
  assert.equal(noop.value.revision, '1');
  // A stale revision conflicts with the current revision and never echoes the old body.
  const conflict = await client('/api/me/profile', 'PUT', { revision: '0', patch: { language: 'en' } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.value.error, 'profile_revision_conflict');
  assert.equal(conflict.value.detail.current_revision, '1');
  assert.ok(!JSON.stringify(conflict.value).includes('distributed'));

  // Partial clear removes the field; revision increments and the next update must use it.
  const cleared = await client('/api/me/profile', 'PUT', { revision: '1', patch: { background: null, reporting: { detail: 'standard' } } });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.value));
  assert.equal(cleared.value.revision, '2');
  assert.equal(cleared.value.profile.background, undefined);
  assert.deepEqual(cleared.value.profile.reporting, { detail: 'standard' });
  assert.equal(cleared.value.effective.background, null);

  // The stored value is sealed (no plaintext), and profile audit rows record field names without values.
  const [row] = await h.store.pg.sql`SELECT profile_sealed, revision, privacy_epoch FROM user_profiles WHERE user_id=${id}`;
  assert.ok(row.profile_sealed);
  assert.ok(!String(row.profile_sealed).includes('Alice'));
  assert.ok(!String(row.profile_sealed).includes('Builds'));
  const audits = await h.store.pg.sql`SELECT action, actor_id, resource_id, revision, changed_field_names FROM profile_audit WHERE resource_id=${id} ORDER BY created_at, id`;
  assert.equal(audits.length, 2);
  assert.ok(audits.every(a => a.actor_id === id && a.resource_id === id));
  assert.ok(audits.some(a => Array.isArray(a.changed_field_names) && a.changed_field_names.includes('background')));
  const auditText = JSON.stringify(audits);
  assert.ok(!auditText.includes('Alice') && !auditText.includes('distributed') && !auditText.includes('Builds'));
  assert.equal((await admin('/api/audit')).value.audit.some(a => a.action.startsWith('profile.')), false);

  // DELETE needs a revision; plain DELETE has an empty body and clears the profile with a new revision.
  assert.equal((await client('/api/me/profile', 'DELETE')).value.error, 'profile_revision_required');
  const malformedDelete = await client('/api/me/profile?revision=abc', 'DELETE');
  assert.equal(malformedDelete.value.error, 'profile_invalid');
  assert.equal(malformedDelete.value.detail.current_revision, '2');
  const emptyDelete = await client('/api/me/profile?revision=2', 'DELETE');
  assert.equal(emptyDelete.status, 200, JSON.stringify(emptyDelete.value));
  assert.equal(emptyDelete.value.ok, true);
  assert.equal(emptyDelete.value.has_profile, false);
  assert.equal(emptyDelete.value.revision, '3');
  // The same clear is idempotent at the current revision, while an old one conflicts.
  const again = await client('/api/me/profile?revision=3', 'DELETE', {});
  assert.equal(again.status, 200);
  assert.equal(again.value.revision, '3');
  assert.equal((await client('/api/me/profile?revision=6', 'DELETE', {})).status, 409);
  const after = await client('/api/me/profile');
  assert.equal(after.value.has_profile, false);
  assert.equal(after.value.revision, '3');
  assert.deepEqual(after.value.profile, {});
  const auditAfter = await h.store.pg.sql`SELECT action, changed_field_names FROM profile_audit WHERE resource_id=${id} ORDER BY created_at, id`;
  assert.equal(auditAfter.at(-1).action, 'profile.clear');
  // Recreating after clearing uses the tombstone revision (no ABA to revision 0).
  const recreated = await client('/api/me/profile', 'PUT', { revision: '3', patch: { language: 'zh-CN' } });
  assert.equal(recreated.status, 200, JSON.stringify(recreated.value));
  assert.equal(recreated.value.revision, '4');
});

test('user profile ownership, repository visibility and super-admin metadata stay scoped', async t => {
  const h = await harness(t), { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '102');
  const { id: aliceId, client: alice } = await createUser(admin, 'alice');
  const { id: bobId, client: bob } = await createUser(admin, 'bob');

  // Adding a repository outside the user's current scope is refused.
  const forbidden = await alice('/api/me/profile', 'PUT', { revision: '0', patch: { focus: { repository_ids: ['101'] } } });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.value.error, 'profile_repository_forbidden');
  // A visible repository is stored; an unavailable one already kept in the profile is hidden on GET.
  const member = await createUser(admin, 'carol', { repository_ids: ['102'] });
  const saved = await member.client('/api/me/profile', 'PUT', { revision: '0', patch: { focus: { repository_ids: ['102'], topics: ['distributed systems'] } } });
  assert.equal(saved.status, 200, JSON.stringify(saved.value));
  const grantRemove = await admin('/api/project-admin-assignments', 'PUT', { user_id: member.id, repository_ids: [] });
  assert.equal(grantRemove.status, 200, JSON.stringify(grantRemove.value));
  const filtered = await member.client('/api/me/profile');
  assert.deepEqual(filtered.value.profile.focus.repository_ids, []);
  assert.equal(filtered.value.unavailable_repository_count, 1);
  assert.deepEqual(filtered.value.effective.focus.topics, ['distributed systems']);

  // Profile endpoints only ever concern the authenticated principal: body user_id is not accepted.
  const spoof = await alice('/api/me/profile', 'PUT', { revision: '0', user_id: bobId, patch: { language: 'en' } });
  assert.equal(spoof.status, 400);
  assert.equal((await bob('/api/me/profile')).value.has_profile, false);

  // Only a platform-managing super administrator reads metadata, and it never includes the profile body.
  const metaForbidden = await alice(`/api/users/${member.id}/profile-meta`);
  assert.equal(metaForbidden.status, 403);
  const meta = await admin(`/api/users/${member.id}/profile-meta`);
  assert.equal(meta.status, 200, JSON.stringify(meta.value));
  assert.equal(meta.value.has_profile, true);
  assert.ok(meta.value.updated_at);
  assert.deepEqual(Object.keys(meta.value).sort(), ['has_profile', 'updated_at']);
  assert.ok(!JSON.stringify(meta.value).includes('distributed'));
  const nobodyMeta = await admin(`/api/users/${aliceId}/profile-meta`);
  assert.equal(nobodyMeta.value.has_profile, false);
  assert.equal(nobodyMeta.value.updated_at, null);
  assert.equal((await admin('/api/users/no-such-user/profile-meta')).status, 404);

  // The user list carries batch metadata without profile contents (no per-user decrypt).
  const list = await admin('/api/users');
  const rows = Object.fromEntries(list.value.users.map(row => [row.id, row]));
  assert.equal(rows[member.id].profile_meta.has_profile, true);
  assert.ok(rows[member.id].profile_meta.updated_at);
  assert.equal(rows[aliceId].profile_meta.has_profile, false);
  assert.equal(rows[aliceId].profile_meta.updated_at, null);
  assert.ok(!JSON.stringify(list.value).includes('distributed'));
});

test('disabling a user clears the sealed profile and increments privacy state; deletion cascades', async t => {
  const h = await harness(t), { admin } = await setup(h);
  const { id, client, password } = await createUser(admin, 'disable-me');
  const saved = await client('/api/me/profile', 'PUT', { revision: '0', patch: { background: 'private background', language: 'en' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.value));
  const before = await h.store.pg.sql`SELECT revision, privacy_epoch FROM user_profiles WHERE user_id=${id}`;
  const disabled = await admin(`/api/users/${id}`, 'PATCH', { active: false });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.value));
  const [afterRow] = await h.store.pg.sql`SELECT profile_sealed, revision, privacy_epoch FROM user_profiles WHERE user_id=${id}`;
  assert.equal(afterRow.profile_sealed, null);
  assert.ok(BigInt(afterRow.revision) > BigInt(before[0].revision));
  assert.ok(BigInt(afterRow.privacy_epoch) > BigInt(before[0].privacy_epoch));
  const audit = await h.store.pg.sql`SELECT action FROM profile_audit WHERE resource_id=${id} ORDER BY created_at, id`;
  assert.equal(audit.at(-1).action, 'profile.disabled');
  // The disabled user cannot read or write their profile.
  assert.equal((await client('/api/me/profile')).status, 401);
  // Re-enabling does not restore the cleared profile.
  assert.equal((await admin(`/api/users/${id}`, 'PATCH', { active: true })).status, 200);
  const relogin = await client('/api/auth/login', 'POST', { username: 'disable-me', password });
  assert.equal(relogin.status, 200);
  const restored = await client('/api/me/profile');
  assert.equal(restored.status, 200);
  assert.equal(restored.value.has_profile, false);
  assert.equal(restored.value.revision, String(afterRow.revision));

  // Deletion removes the profile row through the users foreign key.
  await client('/api/me/profile', 'PUT', { revision: restored.value.revision, patch: { language: 'en' } });
  const deleted = await admin(`/api/users/${id}`, 'DELETE', { confirm: true });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.value));
  assert.equal((await h.store.pg.sql`SELECT 1 FROM user_profiles WHERE user_id=${id}`).length, 0);
});

test('profile API refuses private payloads over 16 KiB including DELETE bodies', async t => {
  const h = await harness(t), { admin } = await setup(h);
  const { client } = await createUser(admin, 'size-user');
  const saved = await client('/api/me/profile', 'PUT', { revision: '0', patch: { language: 'en' } });
  assert.equal(saved.status, 200);
  // A non-empty DELETE body is bounded too and must be valid JSON.
  const raw = await fetch(h.admin + '/api/me/profile?revision=1', { method: 'DELETE', headers: {
    'Content-Type': 'application/json', Cookie: client.cookie(), 'X-CSRF-Token': client.csrf(),
  }, body: JSON.stringify({ padding: 'x'.repeat(17000) }) });
  assert.equal(raw.status, 413);
  assert.equal((await raw.json()).error, 'profile_payload_too_large');
  // Without application/json, a mutation is still refused as json_required.
  const noType = await fetch(h.admin + '/api/me/profile', { method: 'PUT', headers: { Cookie: client.cookie(), 'X-CSRF-Token': client.csrf() }, body: '{}' });
  assert.equal(noType.status, 415);
});
