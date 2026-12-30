import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { testDatabase } from '../../../fixtures/postgres.mjs';
import { loadMigrations, migrate, migrationsDir } from '../../../../dist/db/migrate.js';
import { publicAddress } from '../../../../dist/onboarding/public-url.js';

const RETIRED_EXTERNAL_TABLES = [
  'external_clients',
  'external_grants',
  'external_subscriptions',
  'external_deliveries',
  'external_event_cursors',
  'external_events',
];

test('publicAddress permits only globally routed IPv4 and IPv6 addresses', () => {
  for (const ip of [
    '127.0.0.1',
    '10.0.0.1',
    '192.168.1.1',
    '172.16.0.1',
    '169.254.169.254',
    '100.100.100.200',
    '0.0.0.0',
    '224.0.0.1',
    '198.18.0.1',
    '::1',
    '::ffff:8.8.8.8',
    'fc00::1',
    'fe80::1',
    '2001:db8::1',
    '2002::1',
    'not-an-ip',
  ]) {
    assert.equal(publicAddress(ip), false, ip);
  }
  assert.equal(publicAddress('8.8.8.8'), true);
  assert.equal(publicAddress('1.1.1.1'), true);
  assert.equal(publicAddress('2606:4700:4700::1111'), true);
});

test('retired external executor public, static and management routes return 404 while Agent API and board OIDC stay intact', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');

  // Public unauthenticated external executor routes return 404 (not 503).
  for (const [method, path, body] of [
    ['POST', '/external/token', { client_id: 'a'.repeat(48), request_id: 'r'.repeat(16) }],
    ['POST', '/external/revoke', { grant_id: 'g'.repeat(48), token: 'tok' }],
    ['GET', '/external/events', null],
    ['GET', '/external.js', null],
    ['GET', '/docs/external-token-api.md', null],
  ]) {
    const res = await fetch(h.webhook + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(res.status, 404, `${method} ${path} must return 404`);
  }

  // Authenticated management API routes for retired external executors return 404.
  for (const [method, path, body] of [
    ['GET', '/api/external/settings', undefined],
    ['PUT', '/api/external/settings', { token_audience: 'https://bot.invalid/external/token' }],
    ['GET', '/api/external/clients', undefined],
    ['POST', '/api/external/clients', { name: 'x', repository_id: '101', auth_type: 'private_key_jwt' }],
    ['GET', '/api/external/subscriptions', undefined],
    ['GET', '/api/external/deliveries', undefined],
    ['GET', '/api/external/grants', undefined],
    ['GET', '/api/repositories/101/external/clients', undefined],
    ['GET', '/api/repositories/101/external/subscriptions', undefined],
    ['GET', '/api/repositories/101/external/deliveries', undefined],
    ['GET', '/api/repositories/101/external/grants', undefined],
  ]) {
    const res = await admin(path, method, body);
    assert.equal(res.status, 404, `${method} ${path} must return 404`);
    assert.equal(res.value.error, 'not_found');
  }

  // Retained surfaces remain live: Agent API docs, Agent API endpoint, and public-board OIDC ingest endpoint.
  const agentDocs = await fetch(h.webhook + '/docs/agent-api.md');
  assert.equal(agentDocs.status, 200, 'GET /docs/agent-api.md must stay available');
  const agentMe = await fetch(h.webhook + '/api/agent/v1/me');
  assert.equal(agentMe.status, 401, 'GET /api/agent/v1/me must still be routed by Agent API');
  const boardIngest = await fetch(h.webhook + '/api/board-ingest/v1');
  assert.equal(boardIngest.status, 200, 'GET /api/board-ingest/v1 must stay available');

  // Migrated control database has none of the retired external_* tables, while retaining external_identities.
  const present = (await h.store.pg.sql`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = ANY(${[...RETIRED_EXTERNAL_TABLES, 'external_identities']}::text[])
    ORDER BY table_name
  `).map(r => String(r.table_name));
  assert.deepEqual(present, ['external_identities']);
});

test('migration 0114 drops populated external_* tables and external_token_audience setting idempotently', async t => {
  const { url, drop } = await testDatabase(null, { empty: true });
  const sql = postgres(url, { max: 3, onnotice: () => {} });
  t.after(async () => { await sql.end(); await drop(); });

  const allMigrations = loadMigrations(migrationsDir('control'));
  const before = allMigrations.filter(m => m.version < 114);
  const dropMigration = allMigrations.find(m => m.version === 114);
  assert.ok(dropMigration, '0114_drop_external_executors.sql must exist');

  // Bring DB up to migration 0113 and seed legacy external_* rows and setting.
  await migrate(sql, before, () => {});
  const now = new Date().toISOString();
  await sql`INSERT INTO accounts(id, name, type, app_id, credentials, created_at) VALUES('acc-1', 'App', 'github_app', '1001', 'sealed', ${now})`;
  await sql`INSERT INTO repositories(id, full_name, owner_id, account_id) VALUES('101', 'acme/app', '10', 'acc-1')`;
  await sql`INSERT INTO deliveries(id, account_id, repository_id, delivery_id, event, route, status, duplicate, received_at, http_status, request_headers, payload, body_complete, response)
    VALUES('del-1', 'acc-1', '101', 'gh-1', 'issues', 'issue.opened', 'accepted', 0, ${now}, 200, '{}', ${Buffer.from('{}')}, 1, '{}')`;
  await sql`INSERT INTO external_clients(id, repository_id, name, auth_type, trust, created_at, permissions)
    VALUES('client-1', '101', 'Legacy', 'private_key_jwt', '{}', ${now}, '{}')`;
  await sql`INSERT INTO external_grants(id, client_id, request_id, created_at, state)
    VALUES('grant-1', 'client-1', 'req-1', 1000, 'issued')`;
  await sql`INSERT INTO external_subscriptions(id, client_id, repository_id, name, url, secret, filters, created_at)
    VALUES('sub-1', 'client-1', '101', 'Legacy hook', 'https://example.invalid/hook', 'sealed', '{}', ${now})`;
  await sql`INSERT INTO external_deliveries(id, subscription_id, repository_id, source_id, version, created_at)
    VALUES('ed-1', 'sub-1', '101', 'del-1', 1, ${now})`;
  await sql`INSERT INTO external_event_cursors(client_id, last_sequence) VALUES('client-1', 1)`;
  await sql`INSERT INTO external_events(source_id, repository_id, delivery_id, received_at) VALUES('del-1', '101', 'gh-1', ${now})`;
  await sql`INSERT INTO settings(key, value) VALUES('external_token_audience', ${sql.json('https://bot.invalid/external/token')})`;

  // Apply migration 0114: all 6 tables and the setting must be gone, while deliveries & repositories survive.
  await migrate(sql, allMigrations, () => {});
  const remainingTables = await sql`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = ANY(${RETIRED_EXTERNAL_TABLES}::text[])
  `;
  assert.equal(remainingTables.length, 0);
  const remainingSetting = await sql`SELECT key FROM settings WHERE key = 'external_token_audience'`;
  assert.equal(remainingSetting.length, 0);
  assert.equal((await sql`SELECT count(*)::int AS n FROM deliveries WHERE id = 'del-1'`)[0].n, 1);
  assert.equal((await sql`SELECT count(*)::int AS n FROM repositories WHERE id = '101'`)[0].n, 1);

  // Re-running the SQL directly is idempotent and does not fail on an already-cleaned database.
  const migrationSql = readFileSync(join(migrationsDir('control'), '0114_drop_external_executors.sql'), 'utf8');
  await sql.unsafe(migrationSql);
});
