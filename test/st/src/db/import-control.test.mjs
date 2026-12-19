import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from '../../../../dist/core/security.js';
import { DatabaseSync } from 'node:sqlite';
import { Database } from '../../../../dist/db/database.js';
import { loadMigrations, migrationsDir } from '../../../../dist/db/migrate.js';
import { importControl, controlImportSteps } from '../../../../dist/db/import/control.js';
import { testDatabase } from '../../../fixtures/postgres.mjs';
import { openStore, storeDatabase } from '../../../fixtures/store.mjs';
import { randomBytes } from 'node:crypto';

const controlSampleSql = readFileSync(new URL('../../../fixtures/import/control-sample.sql', import.meta.url), 'utf8');
let templateDir;
const templatePaths = {};
function sampleTemplate(clean) {
  const key = clean ? 'clean' : 'raw';
  if (templatePaths[key]) return templatePaths[key];
  templateDir ??= mkdtempSync(join(tmpdir(), 'import-control-tpl-'));
  const target = join(templateDir, `${key}.sqlite`), sqlite = new DatabaseSync(target);
  sqlite.exec('PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY');
  if (clean) sqlite.exec('PRAGMA foreign_keys = OFF');
  sqlite.exec('BEGIN');
  sqlite.exec(controlSampleSql);
  // Diagnostic conversions intentionally exercise bad rows. Cutover tests keep a coherent subset.
  if (clean) {
    const keep = new Set(['settings', 'identity_migrations', 'users', 'principals', 'accounts', 'repositories', 'tasks',
      'task_records', 'task_history', 'task_logs', 'task_runs', 'notification_subscriptions', 'channel_result_cursor',
      'external_clients', 'external_event_cursors']);
    for (const { name } of sqlite.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all())
      if (!keep.has(name)) sqlite.exec(`DELETE FROM "${name}"`);
    sqlite.exec(`DELETE FROM settings WHERE key IN ('feedback_box','project_tools.quota_gb');
      DELETE FROM principals WHERE kind <> 'human';
      DELETE FROM accounts WHERE id NOT IN ('app','bot');
      DELETE FROM repositories WHERE id='102';
      DELETE FROM external_clients WHERE id='client-orphan';
      DELETE FROM external_event_cursors WHERE client_id='client-orphan';`);
  }
  sqlite.exec('COMMIT');
  sqlite.close();
  return templatePaths[key] = target;
}
after(() => { if (templateDir) rmSync(templateDir, { recursive: true, force: true }); });

// The fixed sample (test/fixtures/import/control-sample.sql) imported into a database with every control migration.
async function setup(t, { clean = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'import-control-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'control.sqlite');
  copyFileSync(sampleTemplate(clean), source);
  const { url, drop } = await testDatabase(null);
  const db = new Database({ url, applicationName: 'import-test', log: () => {} });
  t.after(async () => { await db.close(); await drop(); });
  return { source, db };
}

test('the sample imports with its conversions, skips what does not validate and reports each table', async t => {
  const { source, db } = await setup(t);
  const report = await importControl(source, db, { steps: controlImportSteps });
  const orphan = account => `account "${account}" was not imported`;
  assert.deepEqual(report.tables.filter(table => !['tasks', 'trajectories', 'management', 'event-intake', 'board-models', 'channels', 'project-configuration', 'project-operations', 'schedules', 'cluster-environments', 'automation', 'audit'].includes(table.step)), [{ step: 'settings', table: 'settings', source_rows: 11, written: 8, sampled: 8,
    skipped: [{ row: 'feedback_box', reason: 'not a valid value: "not json"; the default applies' }, { row: 'onboarding.tunnel', reason: 'cleared (null): no row' },
      { row: 'project_tools.quota_gb', reason: 'not a valid value: "500"; the default applies' }] },
  { step: 'accounts', table: 'accounts', source_rows: 4, written: 2, sampled: 2, skipped: [
    { row: 'no-app-id', reason: 'a GitHub App without an app_id' }, { row: 'bad-time', reason: 'created_at is not a time: "yesterday"' }] },
  { step: 'accounts', table: 'endpoints', source_rows: 4, written: 3, sampled: 3, skipped: [{ row: 'hook-orphan', reason: orphan('no-app-id') }] },
  { step: 'accounts', table: 'github_actors', source_rows: 2, written: 1, sampled: 1, skipped: [{ row: 'deleted', reason: orphan('deleted') }] },
  { step: 'accounts', table: 'tenants', source_rows: 2, written: 1, sampled: 1,
    skipped: [{ row: 'github.com:legacy', reason: 'not a github.com account tenant: ["github.com","legacy"]' }] },
  { step: 'accounts', table: 'repositories', source_rows: 4, written: 3, sampled: 3, skipped: [{ row: '102', reason: orphan('no-app-id') }] },
  { step: 'installations', table: 'github_installations', source_rows: 2, written: 1, sampled: 1, skipped: [{ row: 'github.com/1001/78', reason: 'permissions is not JSON' }] },
  { step: 'installations', table: 'installation_repositories', source_rows: 2, written: 1, sampled: 1,
    skipped: [{ row: 'github.com/1001/78 103', reason: 'installation "github.com/1001/78" was not imported' }] },
  { step: 'installations', table: 'installation_events', source_rows: 2, written: 1, sampled: 1, skipped: [{ row: 'event-2', reason: 'received_at is not a time: "later"' }] },
  { step: 'installations', table: 'installed_repositories', source_rows: 4, written: 2, sampled: 2, skipped: [
    { row: 'bot 105', reason: 'events is not JSON' }, { row: 'no-app-id 104', reason: orphan('no-app-id') }] },
  { step: 'installations', table: 'repository_visibility', source_rows: 2, written: 2, sampled: 2, skipped: [] },
  { step: 'installations', table: 'account_syncs', source_rows: 3, written: 2, sampled: 2, skipped: [{ row: 'no-app-id', reason: orphan('no-app-id') }] },
  { step: 'installations', table: 'trusted_organizations', source_rows: 4, written: 3, sampled: 3, skipped: [{ row: '9003', reason: 'unknown capability_ceiling "everything"' }] },
  { step: 'identity', table: 'users', source_rows: 2, written: 2, sampled: 2, skipped: [] },
  { step: 'identity', table: 'sessions', source_rows: 2, written: 1, sampled: 1, skipped: [{ row: 'session-old', reason: 'expired' }] },
  { step: 'identity', table: 'principals', source_rows: 5, written: 4, sampled: 4, skipped: [{ row: 'robot', reason: 'unknown kind "robot"' }] },
  { step: 'identity', table: 'scoped_grants', source_rows: 6, written: 3, sampled: 3, skipped: [
    { row: 'bad-capabilities', reason: 'capabilities is not JSON' }, { row: 'bad-scope', reason: 'unknown scope "galaxy"' },
    { row: 'robot-grant', reason: 'principal "robot" was not imported' }] },
  { step: 'identity', table: 'external_identities', source_rows: 2, written: 1, sampled: 1, skipped: [{ row: 'identity-bad', reason: 'verification_issues is not JSON' }] },
  { step: 'identity', table: 'project_admin_assignments', source_rows: 1, written: 1, sampled: 1, skipped: [] },
  { step: 'identity', table: 'project_admin_organizations', source_rows: 1, written: 1, sampled: 1, skipped: [] },
  { step: 'member-cache', table: 'github_installation_member_cache', source_rows: 3, written: 2, sampled: 2,
    skipped: [{ row: 'github.com/1001/79', reason: 'synced_at is not a time: "soon"' }] },
  { step: 'member-cache', table: 'github_installation_owners', source_rows: 1, written: 1, sampled: 1, skipped: [] },
  { step: 'member-cache', table: 'github_repository_member_cache', source_rows: 2, written: 1, sampled: 1,
    skipped: [{ row: 'github.com/1001/77:103', reason: 'unknown tier "everyone"' }] },
  { step: 'member-cache', table: 'github_repository_collaborators', source_rows: 2, written: 1, sampled: 1,
    skipped: [{ row: 'github.com/1001/77:101:6', reason: 'unknown source "guess"' }] },
  { step: 'member-cache', table: 'github_repository_assignees', source_rows: 1, written: 1, sampled: 1, skipped: [] },
  { step: 'role-configuration', table: 'role_config_heads', source_rows: 1, written: 1, sampled: 1, skipped: [] }]);
  assert.deepEqual([...await db.sql`SELECT repository_id,revision,config FROM role_config_heads`],
    [{ repository_id: '101', revision: 0, config: '{"enabled":true}' }]);
  assert.deepEqual([...await db.sql`SELECT key, value FROM settings WHERE key <> 'sqlite_import' ORDER BY key`],
    [{ key: 'board_scripts_rev:101', value: 3 }, { key: 'identity.github_login', value: 'sealed-login' },
      { key: 'model_probe:model-1', value: { ok: true, version: 1, checked_at: '2026-03-01T00:00:00.000Z' } },
      { key: 'onboarding.app', value: { account_id: 'app', app_id: '1001', slug: 'launchpad' } }, { key: 'onboarding.complete', value: true },
      { key: 'retention_cleanup', value: { at: '2026-12-01T00:00:00Z' } }, { key: 'task_metrics_v1', value: '2026-03-01T00:00:00.000Z' },
      { key: 'tasks.concurrency', value: 4 }]);
  assert.equal((await db.sql`SELECT key FROM settings WHERE key='sqlite_import'`).length, 0);
  // Dirty counts stay; a retry wait of 0 becomes none.
  assert.deepEqual([...await db.sql`SELECT installation_ref, synced_at, dirty, failures, next_retry_at FROM github_installation_member_cache ORDER BY installation_ref`], [
    { installation_ref: 'github.com/1001/77', synced_at: new Date(1772697600000), dirty: 2, failures: 0, next_retry_at: null },
    { installation_ref: 'github.com/1001/78', synced_at: null, dirty: 1, failures: 3, next_retry_at: new Date(1772870400000) }]);
  assert.deepEqual([...await db.sql`SELECT repository_id, in_installation, private, sync_mode, dirty, next_retry_at FROM github_repository_member_cache`],
    [{ repository_id: '101', in_installation: true, private: false, sync_mode: 'assignees', dirty: 0, next_retry_at: null }]);
  assert.deepEqual([...await db.sql`SELECT id, type, app_id, credentials, credentials_revision::int AS revision, created_at FROM accounts ORDER BY id`], [
    { id: 'app', type: 'github_app', app_id: '1001', credentials: 'sealed-app', revision: 1, created_at: new Date('2026-03-01T08:00:00.000Z') },
    { id: 'bot', type: 'bot_account', app_id: null, credentials: 'sealed-bot', revision: 1, created_at: new Date('2026-03-02T08:00:00.000Z') }]);
  // The first entry by rowid stays first; PostgreSQL orders entries by creation.
  assert.deepEqual([...await db.sql`SELECT id, created_at FROM endpoints WHERE account_id = 'app' ORDER BY created_at, id`],
    [{ id: 'hook-first', created_at: new Date('2026-03-01T08:00:00.000Z') }, { id: 'hook-again', created_at: new Date('2026-03-01T08:00:00.001Z') }]);
  assert.deepEqual([...await db.sql`SELECT account_id, actor_id, login FROM github_actors`], [{ account_id: 'app', actor_id: '7001', login: 'launchpad[bot]' }]);
  // A project keeps its projected tenant or takes its owner's; an owner known only by name has none.
  assert.deepEqual([...await db.sql`SELECT id, full_name, owner_id, account_id, tenant_id FROM repositories ORDER BY id`], [
    { id: '101', full_name: 'acme/widgets', owner_id: '9001', account_id: 'app', tenant_id: 'github.com:9001' },
    { id: '106', full_name: 'acme/new', owner_id: '9001', account_id: 'bot', tenant_id: 'github.com:9001' },
    { id: '107', full_name: 'legacy/tool', owner_id: 'legacy', account_id: 'bot', tenant_id: null }]);
  const [installation] = await db.sql`SELECT permissions, events, scope_pending, history_missing, revision FROM github_installations`;
  assert.deepEqual({ ...installation }, { permissions: { metadata: 'read', contents: 'write' }, events: ['push'], scope_pending: false, history_missing: true, revision: 3 });
  assert.deepEqual([...await db.sql`SELECT sender, requester, signature_verified FROM installation_events`],
    [{ sender: { id: '5', login: 'octo', type: 'User' }, requester: null, signature_verified: true }]);
  assert.deepEqual([...await db.sql`SELECT account_id, permissions, events, private FROM installed_repositories ORDER BY account_id`], [
    { account_id: 'app', permissions: { contents: 'write' }, events: ['push'], private: false },
    { account_id: 'bot', permissions: { push: true }, events: null, private: false }]);
  // Hiding belongs to the repository now, whichever account's row carried it.
  assert.deepEqual([...await db.sql`SELECT repository_id, hidden_by FROM repository_visibility ORDER BY repository_id`],
    [{ repository_id: '101', hidden_by: 'migration' }, { repository_id: '104', hidden_by: 'migration' }]);
  assert.deepEqual([...await db.sql`SELECT account_id, generation, state, lease_token, next_attempt, last_error, synced_at, sync_error, repositories
    FROM account_syncs ORDER BY account_id`], [
    { account_id: 'app', generation: 4, state: 'pending', lease_token: null, next_attempt: new Date(0), last_error: null,
      synced_at: new Date('2026-03-05T08:00:00.000Z'), sync_error: null, repositories: 1 },
    { account_id: 'bot', generation: 2, state: 'retry', lease_token: null, next_attempt: new Date(1772697600000), last_error: 'github_http_502',
      synced_at: null, sync_error: 'github_http_502', repositories: null }]);
  assert.deepEqual([...await db.sql`SELECT owner_id, model_id, capability_ceiling FROM trusted_organizations ORDER BY owner_id`],
    [{ owner_id: '9001', model_id: null, capability_ceiling: 'merge' }, { owner_id: '9002', model_id: 'model-1', capability_ceiling: 'develop' },
      { owner_id: '9004', model_id: null, capability_ceiling: 'issue' }]);
  assert.deepEqual([...await db.sql`SELECT id, active FROM users ORDER BY id`], [{ id: 'admin', active: true }, { id: 'pat', active: false }]);
  assert.deepEqual([...await db.sql`SELECT token_hash, expires_at, tenant_id FROM sessions`],
    [{ token_hash: 'session-live', expires_at: new Date(4102444800000), tenant_id: 'github.com:9001' }]);
  // A deleted user's principal stays, inactive and without its user.
  assert.deepEqual([...await db.sql`SELECT id, user_id, active, authorization_revision::int AS revision FROM principals ORDER BY id`], [
    { id: 'admin', user_id: 'admin', active: true, revision: 3 }, { id: 'gone', user_id: null, active: false, revision: 5 },
    { id: 'pat', user_id: 'pat', active: false, revision: 2 }, { id: 'svc', user_id: null, active: true, revision: 1 }]);
  // A manual delegation's missing verification time is NULL; a grant waiting for verification expires at the epoch.
  assert.deepEqual([...await db.sql`SELECT id, capabilities, verified_at, expires_at, revoked_at, installation_revision::int AS installation_revision
    FROM scoped_grants ORDER BY id`], [
    { id: 'derived-1', capabilities: ['tasks.read', 'tasks.write'], verified_at: new Date(1772697600000), expires_at: new Date(0), revoked_at: null, installation_revision: 3 },
    { id: 'legacy:repo:pat:101', capabilities: ['config.write'], verified_at: null, expires_at: null, revoked_at: null, installation_revision: null },
    { id: 'svc-grant', capabilities: ['tasks.read'], verified_at: new Date(1772697600000), expires_at: null, revoked_at: new Date(1772784000000), installation_revision: null }]);
  assert.deepEqual([...await db.sql`SELECT id, verification_issues, expires_at FROM external_identities`],
    [{ id: 'identity-gh', verification_issues: [{ installation: 'github.com/1001/77', code: 'github_rate_limited' }], expires_at: new Date(4102444800000) }]);
});

test('imports do not silently truncate SQLite text at NUL or leave a completion marker on failure', async t => {
  const { source, db } = await setup(t, { clean: true });
  const sqlite = new DatabaseSync(source);
  try {
    sqlite.exec('CREATE TABLE "old""text" ("old""value" TEXT)');
    sqlite.exec(`INSERT INTO "old""text" VALUES (CAST(x'610062' AS TEXT))`);
    await assert.rejects(importControl(source, db), /SQLite source contains a NUL character/);
    assert.equal((await db.sql`SELECT key FROM settings`).length, 0);
    sqlite.exec(`UPDATE "old""text" SET "old""value" = x'610062'`);
    await importControl(source, db);
    assert.equal((await db.sql`SELECT key FROM settings WHERE key = 'sqlite_import'`).length, 1);
  } finally { sqlite.close(); }
});

test('the import refuses to strand assistant memory before the old version moves it to the assistant homes', async t => {
  const { source, db } = await setup(t, { clean: true });
  const sqlite = new DatabaseSync(source);
  try {
    sqlite.exec("CREATE TABLE service_role_memory (owner TEXT); INSERT INTO service_role_memory VALUES ('owner')");
    await assert.rejects(importControl(source, db), /still contains legacy assistant memory/);
    assert.equal((await db.sql`SELECT key FROM settings`).length, 0);
    sqlite.exec('DELETE FROM service_role_memory');
    await importControl(source, db);
    assert.equal((await db.sql`SELECT key FROM settings WHERE key = 'sqlite_import'`).length, 1);
  } finally { sqlite.close(); }
});

test('the import preserves archived project memory and its historical versions', async t => {
  const { source, db } = await setup(t);
  const sqlite = new DatabaseSync(source);
  try {
    sqlite.exec(`CREATE TABLE project_memories (id TEXT PRIMARY KEY, repository_id TEXT, fact_key TEXT, revision INTEGER, data TEXT, updated_at TEXT);
      CREATE TABLE project_memory_versions (memory_id TEXT, revision INTEGER, data TEXT, actor TEXT, reason TEXT, created_at TEXT);
      INSERT INTO project_memories VALUES ('memory-kept','101','historical',2,'{"body":"latest"}','2026-01-01'),
        ('memory-orphan','102','historical',1,'{"body":"orphan"}','2026-01-01');
      INSERT INTO project_memory_versions VALUES ('memory-kept',1,'{"body":"original"}','admin','create','2026-01-01'),
        ('memory-orphan',1,'{"body":"orphan"}','admin','create','2026-01-01');`);
  } finally { sqlite.close(); }
  const report = await importControl(source, db, { steps: controlImportSteps });
  for (const table of ['project_memories', 'project_memory_versions'])
    assert.equal(report.tables.find(entry => entry.table === table).written, 1);
  assert.deepEqual([...await db.sql`SELECT id, revision FROM project_memories`], [{ id: 'memory-kept', revision: 2 }]);
  assert.deepEqual([...await db.sql`SELECT memory_id, revision, data FROM project_memory_versions`],
    [{ memory_id: 'memory-kept', revision: 1, data: '{"body":"original"}' }]);
});

test('the audit and the project memory ledger stream through COPY with their times; a row whose time does not read is skipped', async t => {
  const { source, db } = await setup(t);
  const report = await importControl(source, db, { steps: controlImportSteps });
  assert.deepEqual(report.tables.filter(table => table.step === 'audit'), [
    { step: 'audit', table: 'audit', source_rows: 3, written: 2, sampled: 2, skipped: [{ row: 'audit-0', reason: 'created_at is not a time: ""' }] },
    { step: 'audit', table: 'project_memory_migrations', source_rows: 3, written: 2, sampled: 2,
      skipped: [{ row: 'memory-3', reason: 'migrated_at is not a time: "later"' }] }]);
  // The audit outlives what it names: the rows of a project that did not come over stay.
  assert.deepEqual([...await db.sql`SELECT id, user_id, repository_id, action, resource_id, created_at FROM audit ORDER BY created_at`], [
    { id: 'audit-1', user_id: 'admin', repository_id: '106', action: 'repository.added', resource_id: '106', created_at: new Date('2026-02-01T08:00:00.000Z') },
    { id: 'audit-2', user_id: 'admin', repository_id: '106', action: 'repository.policy', resource_id: '106', created_at: new Date('2026-02-02T08:00:00.000Z') }]);
  assert.deepEqual([...await db.sql`SELECT memory_id, repository_id, note_path, status, migrated_at FROM project_memory_migrations ORDER BY memory_id`], [
    { memory_id: 'memory-1', repository_id: '101', note_path: 'memory/widgets.md', status: 'migrated', migrated_at: new Date('2026-03-01T08:00:00.000Z') },
    { memory_id: 'memory-2', repository_id: '101', note_path: null, status: 'skipped', migrated_at: new Date('2026-03-01T08:00:01.000Z') }]);
});

test('literal code survives task and child JSON, real NULs and invalid child rows prevent cutover', async t => {
  const { source, db } = await setup(t, { clean: true });
  const literal = '\\u0000';
  const input = { nested: [{ [literal]: literal }] };
  const update = (table, column, where, value) => {
    const sqlite = new DatabaseSync(source);
    try { sqlite.prepare(`UPDATE ${table} SET ${column}=? WHERE ${where}`).run(JSON.stringify(value)); }
    finally { sqlite.close(); }
  };
  const refuse = async pattern => {
    await assert.rejects(importControl(source, db), pattern);
    for (const table of ['tasks', 'task_records', 'task_history', 'settings'])
      assert.equal((await db.sql`SELECT count(*) AS n FROM ${db.sql(table)}`)[0].n, 0, table);
  };
  for (const invalid of [{ nested: ['\0'] }, { nested: [{ ['a\0b']: 1 }] }]) {
    update('tasks', 'input', "id='t-review'", invalid);
    await refuse(/incomplete task import: tasks row t-review .*input holds/);
  }
  update('tasks', 'input', "id='t-review'", input);
  update('task_records', 'contract', "task_id='t-review'", { goal: '\0' });
  await refuse(/incomplete task import: task_records row t-review/);
  update('task_records', 'contract', "task_id='t-review'", { goal: literal });
  update('task_history', 'caused_by', 'id=10', [literal]);
  const report = await importControl(source, db);
  for (const table of report.tables.filter(t => t.step === 'tasks')) assert.equal(table.written, table.source_rows, table.table);
  const [row] = await db.sql`SELECT input, contract, caused_by FROM tasks t JOIN task_records r ON r.task_id=t.id
    JOIN task_history h ON h.task_id=t.id WHERE t.id='t-review' AND h.id=10`;
  assert.deepEqual(row.input, input);
  assert.deepEqual(row.contract, { goal: literal });
  assert.deepEqual(row.caused_by, [literal]);
  const [marker] = await db.sql`SELECT value FROM settings WHERE key = 'sqlite_import'`;
  assert.equal(marker.value.source, source);
  assert.equal(marker.value.rows, report.tables.reduce((sum, table) => sum + table.written, 0));
  assert.ok(Number.isFinite(Date.parse(marker.value.imported_at)));
});

test('diagnostic steps still report rejected tasks and child rows without marking cutover complete', async t => {
  const { source, db } = await setup(t);
  const sqlite = new DatabaseSync(source);
  sqlite.exec(String.raw`
INSERT INTO tasks(id,repository_id,kind,status,summary,created_at) VALUES('t-orphan','102','review','queued','Orphan','2026-03-06T08:00:00.000Z');
INSERT INTO tasks(id,repository_id,kind,status,summary,input,created_at) VALUES('t-text','101','review','failed','Text','not json','2026-03-06T08:00:00.000Z');
INSERT INTO tasks(id,repository_id,kind,status,summary,input,created_at) VALUES('t-nul','101','review','failed','Nul','{"a":"\u0000"}','2026-03-06T08:00:00.000Z');
INSERT INTO tasks(id,repository_id,kind,status,summary,created_at,priority) VALUES('t-urgent','101','review','queued','Urgent','2026-03-06T08:00:00.000Z','P9');
INSERT INTO task_records(task_id,contract) VALUES('t-orphan','{"goal":"Orphan"}');
INSERT INTO task_child_events VALUES(6,'t-text','t-run','failed','bad','2026-03-06T09:00:00.000Z');
INSERT INTO role_run_leases VALUES('scope-b','t-run',1,'run-2',NULL,'2026-03-06T09:00:00.000Z');
INSERT INTO task_history VALUES(12,'t-text','created','{}','2026-03-06T08:00:00.000Z',NULL,'system',NULL,'[]',1);
INSERT INTO task_history VALUES(13,'t-run','created','{}','yesterday',NULL,'system',NULL,'[]',1);
`);
  sqlite.close();
  await assert.rejects(importControl(source, db), /incomplete task import: tasks row t-orphan/);
  const report = await importControl(source, db, { steps: controlImportSteps });
  assert.equal((await db.sql`SELECT key FROM settings WHERE key='sqlite_import'`).length, 0);
  const gone = task => `task "${task}" was not imported`;
  assert.deepEqual(report.tables.filter(table => table.step === 'tasks'), [
    { step: 'tasks', table: 'tasks', source_rows: 9, written: 5, sampled: 5, skipped: [{ row: 't-orphan', reason: 'repository "102" was not imported' },
      { row: 't-text', reason: 'input is not JSON' }, { row: 't-nul', reason: 'input holds \\u0000, which PostgreSQL JSON refuses' },
      { row: 't-urgent', reason: 'unknown priority "P9"' }] },
    { step: 'tasks', table: 'task_records', source_rows: 2, written: 1, sampled: 1, skipped: [{ row: 't-orphan', reason: gone('t-orphan') }] },
    { step: 'tasks', table: 'role_run_leases', source_rows: 2, written: 1, sampled: 1, skipped: [{ row: 'scope-b', reason: 'epoch 1 of task t-run is held by another scope' }] },
    { step: 'tasks', table: 'role_run_tokens', source_rows: 1, written: 1, sampled: 1, skipped: [] },
    { step: 'tasks', table: 'task_history', source_rows: 4, written: 2, sampled: 2, skipped: [{ row: '12', reason: gone('t-text') },
      { row: '13', reason: 'created_at is not a time: "yesterday"' }] },
    { step: 'tasks', table: 'task_logs', source_rows: 2, written: 2, sampled: 2, skipped: [] },
    { step: 'tasks', table: 'task_children', source_rows: 1, written: 1, sampled: 1, skipped: [] },
    { step: 'tasks', table: 'task_child_events', source_rows: 2, written: 1, sampled: 1, skipped: [{ row: '6', reason: gone('t-text') }] },
    { step: 'tasks', table: 'task_merge_requests', source_rows: 1, written: 1, sampled: 1, skipped: [] }]);
  // Run time comes from task_metrics (a task without its row has none measured: incomplete); a ticket of 0 and an empty
  // update time stay what they meant.
  assert.deepEqual([...await db.sql`SELECT id, priority, queue_seq::int AS queue_seq, target_type, wait_for_task_id, next_run_at, updated_at, model_started,
      runtime_ms::int AS runtime_ms, active_since, runtime_complete, claim_token, result FROM tasks WHERE id IN ('t-review', 't-run') ORDER BY id`], [
    { id: 't-review', priority: 'P1', queue_seq: 7, target_type: 'pull_request', wait_for_task_id: 't-run', next_run_at: new Date(1772697600000),
      updated_at: new Date('2026-03-06T08:00:00.000Z'), model_started: true, runtime_ms: 0, active_since: null, runtime_complete: false, claim_token: null, result: null },
    { id: 't-run', priority: 'P2', queue_seq: 0, target_type: 'issue', wait_for_task_id: null, next_run_at: new Date(0),
      updated_at: new Date('2026-03-06T09:30:00.000Z'), model_started: false, runtime_ms: 5000, active_since: new Date(1772787600000), runtime_complete: false,
      claim_token: 'claim-1', result: { ok: true } }]);
  // No task is left out for its creation time: the update time, the project's first audit entry, then the epoch.
  assert.deepEqual([...await db.sql`SELECT id, created_at, updated_at FROM tasks WHERE id IN ('t-undated', 't-registered', 't-unknown') ORDER BY id`], [
    { id: 't-registered', created_at: new Date('2026-02-01T08:00:00.000Z'), updated_at: new Date('2026-02-01T08:00:00.000Z') },
    { id: 't-undated', created_at: new Date('2026-03-07T08:00:00.000Z'), updated_at: new Date('2026-03-07T08:00:00.000Z') },
    { id: 't-unknown', created_at: new Date(0), updated_at: new Date(0) }]);
  assert.deepEqual([...await db.sql`SELECT task_id FROM task_claims`], []);
  assert.deepEqual([...await db.sql`SELECT id::int AS id, caused_by FROM task_history ORDER BY id`], [{ id: 10, caused_by: [] }, { id: 11, caused_by: [{ id: 10 }] }]);
  assert.deepEqual([...await db.sql`SELECT id, repository_id FROM task_logs ORDER BY seq`], [{ id: 'log-b', repository_id: '101' }, { id: 'log-a', repository_id: '101' }]);
  assert.deepEqual([...await db.sql`SELECT next_run_at FROM task_merge_requests`], [{ next_run_at: new Date(0) }]);
  assert.deepEqual([...await db.sql`SELECT capabilities, issued_at, revoked_at FROM role_run_tokens`],
    [{ capabilities: ['github.read'], issued_at: new Date(1772787600000), revoked_at: null }]);
  // New tickets and ids follow the imported ones, and the trigger derives again.
  assert.deepEqual([...await db.sql`INSERT INTO tasks (id, repository_id, kind, status, summary, input) VALUES ('t-new', '101', 'review', 'queued', 'New',
    '{"target":{"type":"issue"}}') RETURNING queue_seq::int AS queue_seq, target_type`], [{ queue_seq: 8, target_type: 'issue' }]);
  assert.deepEqual([...await db.sql`INSERT INTO task_history (task_id, type, data) VALUES ('t-new', 'note', '{}') RETURNING id::int AS id`], [{ id: 12 }]);
  assert.deepEqual([...await db.sql`INSERT INTO task_child_events (parent_id, child_id, status) VALUES ('t-review', 't-new', 'queued') RETURNING id::int AS id`], [{ id: 6 }]);
});

test('the trajectory index imports with its times and counts; an open file comes without an owner, for the first sealer', async t => {
  const { source, db } = await setup(t);
  const report = await importControl(source, db, { steps: controlImportSteps });
  assert.deepEqual(report.tables.filter(table => table.step === 'trajectories'), [
    { step: 'trajectories', table: 'trajectory_files', source_rows: 3, written: 2, sampled: 2, skipped: [{ row: 'f-bad', reason: 'counts is not JSON' }] },
    { step: 'trajectories', table: 'trajectory_blobs', source_rows: 2, written: 1, sampled: 1,
      skipped: [{ row: '101:' + '2'.repeat(64), reason: 'created_at is not a time: "later"' }] },
    { step: 'trajectories', table: 'trajectory_usage', source_rows: 2, written: 2, sampled: 2, skipped: [] },
    { step: 'trajectories', table: 'tool_result_files', source_rows: 1, written: 1, sampled: 1, skipped: [] }]);
  assert.deepEqual([...await db.sql`SELECT id, owner, closed_at, bytes, counts, expired_at FROM trajectory_files ORDER BY id`], [
    { id: 'f-closed', owner: null, closed_at: new Date('2026-03-06T10:00:00.000Z'), bytes: 120, counts: { event: [2, 120] }, expired_at: new Date('2026-04-06T00:00:00.000Z') },
    { id: 'f-open', owner: null, closed_at: null, bytes: null, counts: null, expired_at: null }]);
  assert.deepEqual([...await db.sql`SELECT kind, count, bytes FROM trajectory_usage ORDER BY kind`], [{ kind: 'files', count: 1, bytes: 120 }, { kind: 'records:event', count: 2, bytes: 120 }]);
  assert.deepEqual([...await db.sql`SELECT file, owner, expires_at FROM tool_result_files`], [{ file: 'result:aaaa', owner: 'owner-1', expires_at: new Date('2026-03-07T09:00:00.000Z') }]);
});

test('the import refuses a database that has rows, lacks migrations, or a source without the markers it assumes', async t => {
  const { source, db } = await setup(t);
  await importControl(source, db, { steps: controlImportSteps });
  await assert.rejects(importControl(source, db), /table settings already has rows/);
  const migrations = loadMigrations(migrationsDir('control'));
  const ahead = [...migrations, { ...migrations.at(-1), version: migrations.at(-1).version + 1 }];
  await db.sql`DELETE FROM settings`;
  await assert.rejects(importControl(source, db, { migrations: ahead }), /the database is at migration \d+, not \d+/);
  const marked = { name: 'marked', requires: ['initialized', 'migration:never_ran'], read: () => [] };
  await assert.rejects(importControl(source, db, { steps: [marked] }), /missing markers: migration:never_ran/);
  // Nothing moves old task payloads out of rows after the move.
  let sqlite = new DatabaseSync(source); sqlite.exec("DELETE FROM settings WHERE key='trajectory_migration'"); sqlite.close();
  await assert.rejects(importControl(source, db), /the payload migration of the last SQLite version has not finished task_records_files, tasks_context_files, task_logs, tasks, /);
  // The removed migration also walked payloads whose references still live in SQLite.
  sqlite = new DatabaseSync(source); sqlite.exec('CREATE TABLE review_updates (data TEXT); INSERT INTO review_updates VALUES (\'{}\')'); sqlite.close();
  await assert.rejects(importControl(source, db, { steps: controlImportSteps.filter(step => step.name === 'trajectories') }),
    /the payload migration of the last SQLite version has not finished deliveries, model_requests, review_update_bodies/);
  // Users without their principals would arrive without authority.
  sqlite = new DatabaseSync(source); sqlite.exec('DELETE FROM identity_migrations'); sqlite.close();
  await assert.rejects(importControl(source, db), /has not run identity migration 1/);
});

test('a step that fails leaves nothing written by the steps before it', async t => {
  const { source, db } = await setup(t);
  const failing = { name: 'failing', read: () => [{ table: 'settings', key: ['key'], json: ['value'], sourceRows: 1, rows: [{ key: 'tasks.concurrency', value: 2 }], skipped: [] }] };
  await assert.rejects(importControl(source, db, { steps: [...controlImportSteps, failing] }), /duplicate key value/);
  assert.equal((await db.sql`SELECT count(*)::int AS n FROM settings`)[0].n, 0);
});

test('the control plane requires a completed import and keeps the SQLite source untouched', async t => {
  const { source } = await setup(t, { clean: true });
  const url = await storeDatabase(source);
  const db = new Database({ url, applicationName: 'import-test', log: () => {} });
  t.after(() => db.close());
  const key = randomBytes(32), before = readFileSync(source);
  await assert.rejects(openStore(source, key), /was never imported into PostgreSQL/);
  assert.equal((await db.sql`SELECT key FROM settings`).length, 0);
  await importControl(source, db);
  const store = await openStore(source, key);
  t.after(() => store.closeAsync());
  assert.ok(store.settings.get('sqlite_import'));
  assert.deepEqual((await store.pg.sql`SELECT id FROM users ORDER BY id`).map(row => row.id), ['admin', 'pat']);
  assert.deepEqual(readFileSync(source), before);
});

test('dispatch imports history in queue order with COPY and preserves review update identities and text', async t => {
  const { source, db } = await setup(t);
  const sqlite = new DatabaseSync(source);
  const text = '第一行,"quoted"\r\n第二行\\N';
  try {
    sqlite.exec(`
      CREATE TABLE dispatch_events(id TEXT PRIMARY KEY,repository_id TEXT,event_key TEXT,type TEXT,source TEXT,
        object_type TEXT,object_number INTEGER,summary TEXT,facts TEXT,options TEXT,created_at TEXT,thread_key TEXT);
      INSERT INTO dispatch_events VALUES('new','101','new','issue.opened','github','issue',1,'new','{}','[]','2026-03-05T00:00:02Z',NULL);
      INSERT INTO dispatch_events VALUES('old','101','old','issue.opened','github','issue',1,'old','{}','[]','2026-03-05T00:00:01Z',NULL);
      CREATE TABLE review_updates(id INTEGER PRIMARY KEY,task_id TEXT,event_key TEXT,data TEXT);
      CREATE TABLE task_events(task_id TEXT,event_id TEXT,relation TEXT,created_at TEXT);
      INSERT INTO task_events VALUES('t-review','missing-historical-event','created','2026-03-05T00:00:01Z');
      UPDATE settings SET value=json_set(value,'$.phases.review_update_bodies.finished_at','done',
        '$.phases.dispatch_event_payloads.finished_at','done') WHERE key='trajectory_migration';
    `);
    sqlite.prepare('INSERT INTO review_updates VALUES(?,?,?,?)').run(2001, 't-review', 'old-review', text);
    sqlite.prepare('INSERT INTO review_updates VALUES(?,?,?,?)').run(2002, 't-orphan', 'skipped-review', '{}');
  } finally { sqlite.close(); }
  const report = await importControl(source, db, { steps: controlImportSteps });
  assert.equal(report.tables.find(row => row.table === 'dispatch_events').written, 2);
  assert.equal(report.tables.find(row => row.table === 'review_updates').skipped.length, 1);
  assert.deepEqual([...await db.sql`SELECT id,seq,thread_key FROM dispatch_events ORDER BY seq`], [
    { id: 'old', seq: 1, thread_key: '101:issue:1' }, { id: 'new', seq: 2, thread_key: '101:issue:1' },
  ]);
  assert.deepEqual([...await db.sql`SELECT id,data FROM review_updates`], [{ id: 2001, data: text }]);
  assert.deepEqual([...await db.sql`SELECT event_id FROM task_events`], [{ event_id: 'missing-historical-event' }]);
  assert.deepEqual([...await db.sql`INSERT INTO review_updates (task_id,event_key,data) VALUES ('t-review','appended','{}') RETURNING id`], [{ id: 2002 }]);
});

test('review projections preserve old keys and copy only durable progress and publication state', async t => {
  const { source, db } = await setup(t);
  const sqlite = new DatabaseSync(source);
  try {
    sqlite.exec(`
      CREATE TABLE review_objects(repository_id TEXT,kind TEXT,object_number INTEGER,closed_at INTEGER);
      INSERT INTO review_objects VALUES('101','review.pr',7,3260);
      CREATE TABLE review_summaries(repository_id TEXT,object_number INTEGER,comment_id TEXT,updated_at TEXT);
      INSERT INTO review_summaries VALUES('101',7,'55','2026-03-05T00:00:00Z');
      CREATE TABLE bot_branches(repository_id TEXT,branch TEXT,task_id TEXT);
      INSERT INTO bot_branches VALUES('101','bot/pr-7','t-review');
      CREATE TABLE bot_pull_requests(repository_id TEXT,number INTEGER,pr_id TEXT,author_id TEXT,head_repository_id TEXT,branch TEXT,sha TEXT,source_task_id TEXT,revisions INTEGER);
      INSERT INTO bot_pull_requests VALUES('101',7,'7','9','101','bot/pr-7','head','t-review',3);
      CREATE TABLE bot_pr_states(repository_id TEXT,number INTEGER,state TEXT,head_sha TEXT,updated_at TEXT,branch_cleanup_status TEXT);
      INSERT INTO bot_pr_states VALUES('101',7,'closed','head','2026-03-05T00:00:00Z','pending');
      CREATE TABLE bot_pr_requests(repository_id TEXT,number INTEGER,source_type TEXT,source_id TEXT,author TEXT,author_id TEXT,author_type TEXT,
        url TEXT,state TEXT,task_id TEXT,created_at TEXT);
      INSERT INTO bot_pr_requests VALUES('101',7,'review_comment','21','alice','8','User','https://github.invalid/c/21','done','t-review','2026-03-05T00:00:00Z');
      CREATE TABLE issue_development_progress(task_id TEXT,repository_id TEXT,number INTEGER,language TEXT,posting INTEGER,created_at TEXT,updated_at TEXT);
      INSERT INTO issue_development_progress VALUES('t-review','101',3,'en',1,'2026-03-05T00:00:00Z','2026-03-05T00:00:00Z');
    `);
  } finally { sqlite.close(); }
  const report = await importControl(source, db, { steps: controlImportSteps });
  const review = report.tables.filter(row => row.step === 'review');
  assert.equal(review.length, 7);
  assert.ok(review.every(row => row.written === 1 && row.sampled === 1 && !row.skipped.length));
  assert.deepEqual([...await db.sql`SELECT sha FROM bot_pr_revision_heads`], [{ sha: 'head' }]);
  assert.deepEqual([...await db.sql`SELECT reconcile_token,branch_cleanup_token,branch_cleanup_status FROM bot_pr_states`],
    [{ reconcile_token: null, branch_cleanup_token: null, branch_cleanup_status: 'pending' }]);
  assert.equal((await db.sql`SELECT posting FROM issue_development_progress`)[0].posting, 1);
});

test('delivery COPY preserves write receipt order and bytes, and freezes ambiguous keys', async t => {
  const { source, db } = await setup(t);
  const sqlite = new DatabaseSync(source);
  const response = '第一行,"quoted"\r\n第二行\\N';
  try {
    sqlite.exec(`
      CREATE TABLE github_writes(id TEXT PRIMARY KEY,scope TEXT,key TEXT,repository_id TEXT,actor TEXT,method TEXT,path TEXT,
        request_digest TEXT,state TEXT,status INTEGER,html_url TEXT,response TEXT,error TEXT,created_at TEXT,updated_at TEXT,marker TEXT);
      CREATE TABLE release_preflights(token TEXT PRIMARY KEY,repository_id TEXT,actor_id TEXT,fingerprint TEXT,data TEXT,expires_at INTEGER);
      INSERT INTO release_preflights VALUES('ephemeral','101','user','hash','{}',0);
    `);
    const row = sqlite.prepare('INSERT INTO github_writes VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const [id, key, state] of [['z', 'maybe', 'unknown'], ['a', 'maybe', 'sent'], ['b', 'retry', 'refused'], ['c', 'sent', 'sent']])
      row.run(id, 'task:1', key, '101', '{}', 'POST', '/issues', 'digest', state, null, null, id === 'c' ? response : null, null,
        '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z', '');
  } finally { sqlite.close(); }
  const report = await importControl(source, db, { steps: controlImportSteps });
  assert.deepEqual([...await db.sql`SELECT id,seq,response FROM github_writes ORDER BY seq`], [
    { id: 'z', seq: 1, response: null }, { id: 'a', seq: 2, response: null },
    { id: 'b', seq: 3, response: null }, { id: 'c', seq: 4, response },
  ]);
  assert.deepEqual([...await db.sql`SELECT key,write_id,frozen FROM github_write_claims ORDER BY key`],
    [{ key: 'maybe', write_id: null, frozen: true }, { key: 'sent', write_id: 'c', frozen: false }]);
  assert.equal(report.tables.find(row => row.table === 'release_preflights').skipped.length, 1);
  assert.ok(!JSON.stringify(report).includes('ephemeral'));
  assert.deepEqual([...await db.sql`INSERT INTO github_writes (id,scope,key,repository_id,actor,method,path,request_digest,state,created_at,updated_at)
    VALUES ('next','task:1','next','101','{}','POST','/issues','digest','refused','now','now') RETURNING seq`], [{ seq: 5 }]);
});

test('streams skill versions , bundles and candidate proposals with their original JSON bytes and logical model references', async t => {
  const { source, db } = await setup(t);
  const sqlite = new DatabaseSync(source);
  const files = '[\n  {"path":"check.bin","encoding":"base64","content":"AP8=","executable":true},\n  {"path":"SKILL.md","content":"Use \\"quoted\\" text.\\n"}\n]';
  const created = '2026-12-05T19:00:00+02:00';
  sqlite.exec(`CREATE TABLE policies(repository_id TEXT PRIMARY KEY,model_id TEXT);
    CREATE TABLE skills(id TEXT PRIMARY KEY,scope_kind TEXT,repository_id TEXT,slug TEXT,origin TEXT,name TEXT,latest_version INTEGER,created_at TEXT,updated_at TEXT);
    CREATE TABLE skill_versions(skill_id TEXT,version INTEGER,name TEXT,content_hash TEXT,files TEXT,file_count INTEGER,total_bytes INTEGER,created_at TEXT,PRIMARY KEY(skill_id,version));
    CREATE TABLE skill_bundle_revisions(repository_id TEXT,id TEXT,revision INTEGER,source TEXT,files TEXT,content_hash TEXT,created_at TEXT,PRIMARY KEY(repository_id,id,revision));`);
  sqlite.prepare('INSERT INTO policies VALUES(?,?)').run('101', 'model-in-sqlite');
  sqlite.prepare('INSERT INTO skills VALUES(?,?,?,?,?,?,?,?,?)').run('console:101:check', 'project', '101', 'check', 'console', 'Check', 1, created, created);
  sqlite.prepare('INSERT INTO skill_versions VALUES(?,?,?,?,?,?,?,?)').run('console:101:check', 1, 'Check', 'skill-hash', files, 2, 22, created);
  sqlite.prepare('INSERT INTO skill_bundle_revisions VALUES(?,?,?,?,?,?,?)').run('101', 'bundle', 1, '{"type":"inline"}', files, 'bundle-hash', created);
  sqlite.exec(`CREATE TABLE skill_candidates(
    id TEXT PRIMARY KEY, repository_id TEXT, skill_id TEXT, slug TEXT, base_version_id TEXT, base_version INTEGER, name TEXT,
    description TEXT, files TEXT, file_count INTEGER, total_bytes INTEGER, content_hash TEXT, status TEXT, rejection_reason TEXT,
    created_at TEXT, created_by TEXT, updated_at TEXT, updated_by TEXT);
  CREATE TABLE skill_candidate_events(id TEXT PRIMARY KEY, candidate_id TEXT, event TEXT, from_status TEXT, to_status TEXT,
    detail TEXT, actor TEXT, created_at TEXT);
  INSERT INTO settings(key,value) VALUES('eval.skill_candidates_ui','1'),('eval.skill_variants_pairing','1');
  CREATE TABLE skill_candidate_evals AS SELECT 'pair' id, 'draft' candidate_id, '101' repository_id, 'console:101:check' skill_id,
    'set-1' set_id, 'model-in-sqlite' model_id, 'sample' model_name, 'completed' status, 1 baseline_version,
    1 tasks_total, 0 tasks_skipped, 1 baseline_scored, 0 baseline_failed, 1 baseline_passed, 1 candidate_scored,
    0 candidate_failed, 1 candidate_passed, '2026-12-01T08:00:00.000Z' created_at;
  CREATE TABLE skill_candidate_eval_results AS SELECT 'result' id, 'pair' eval_id, 'task' task_id, 'test' split,
    'candidate' arm, 'scored' status, 1 passed, 0.8 score, '2026-12-01T08:00:00.000Z' started_at;
  CREATE TABLE skill_candidate_eval_usage AS SELECT 'usage' id, 'pair' eval_id, 'task' task_id, 'candidate' arm,
    'model-in-sqlite' model_id, 'sample' model_name, 'req' request_id, 'received' state, 3 input_tokens,
    '2026-12-01T08:00:00.000Z' requested_at;`);
  const candidate = sqlite.prepare('INSERT INTO skill_candidates VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  candidate.run('draft', '101', 'console:101:check', 'check', 'console:101:check@1', 1, 'Check', '', files, 2, 22,
    'draft-hash', 'draft', null, created, 'admin', created, 'admin');
  candidate.run('foreign', '104', 'console:101:check', 'check', 'console:101:check@1', 1, 'Check', '', files, 2, 22,
    'other-hash', 'draft', null, created, 'admin', created, 'admin');
  const event = sqlite.prepare('INSERT INTO skill_candidate_events VALUES(?,?,?,?,?,?,?,?)');
  event.run('event', 'draft', 'created', null, 'draft', '{"base_version":1}', 'admin', created);
  event.run('another', 'draft', 'edited', 'draft', 'draft', '{}', 'admin', created);
  event.run('foreign-event', 'foreign', 'created', null, 'draft', '{}', 'admin', created);
  sqlite.exec(`INSERT INTO skill_candidate_evals(id,candidate_id,repository_id,set_id,created_at) VALUES
    ('other','foreign','101','set-1','2026-12-01'), ('bad-set','draft','101','absent','2026-12-01');
    INSERT INTO skill_candidate_eval_results(id,eval_id) VALUES ('other-result','other');
    INSERT INTO skill_candidate_eval_usage(id,eval_id) VALUES ('other-usage','bad-set')`);
  sqlite.close();
  const report = await importControl(source, db, { steps: controlImportSteps });
  assert.deepEqual(report.tables.filter(row => row.table.startsWith('skill_candidate_eval')).map(row => row.skipped.map(s => s.row)),
    [['bad-set', 'other'], ['other-result'], ['other-usage']]);
  const rows = report.tables.filter(row => row.step === 'role-configuration');
  assert.deepEqual(rows.map(({ table, written }) => [table, written]), [
    ['policies', 1], ['skills', 1], ['skill_versions', 1], ['skill_bundle_revisions', 1], ['role_config_heads', 1],
  ]);
  assert.equal((await db.sql`SELECT model_id FROM policies WHERE repository_id='101'`)[0].model_id, 'model-in-sqlite');
  assert.deepEqual(report.tables.filter(row => row.step === 'skill-candidates').map(row => [row.written, row.skipped.map(skip => skip.row)]),
    [[1, ['foreign']], [2, ['foreign-event']]]);
  assert.equal((await db.sql`SELECT value FROM settings WHERE key='eval.skill_candidates_ui'`)[0].value, true);
  assert.equal((await db.sql`SELECT value FROM settings WHERE key='eval.skill_variants_pairing'`)[0].value, true);
  assert.deepEqual([...await db.sql`SELECT e.candidate_id, r.score, u.input_tokens FROM skill_candidate_evals e
    JOIN skill_candidate_eval_results r ON r.eval_id=e.id JOIN skill_candidate_eval_usage u ON u.eval_id=e.id`],
    [{ candidate_id: 'draft', score: 0.8, input_tokens: 3 }]);
  assert.deepEqual([...await db.sql`SELECT id, candidate_id, from_status, to_status FROM skill_candidate_events ORDER BY created_at, seq`],
    [{ id: 'event', candidate_id: 'draft', from_status: null, to_status: 'draft' },
     { id: 'another', candidate_id: 'draft', from_status: 'draft', to_status: 'draft' }]);
  for (const table of ['skill_versions', 'skill_bundle_revisions', 'skill_candidates']) {
    const [row] = await db.sql`SELECT files,created_at FROM ${db.sql(table)}`;
    assert.equal(row.files, files);
    assert.deepEqual(row.created_at, new Date(created));
  }
});

test('role runtime import preserves sealed bytes and event IDs while retiring interrupted holders', async t => {
  const { source, db } = await setup(t);
  const sqlite = new DatabaseSync(source);
  sqlite.exec(`
    CREATE TABLE role_instances(id TEXT PRIMARY KEY,task_id TEXT,role TEXT,definition TEXT,harness TEXT,session TEXT,
      updated_at TEXT,conversation_id TEXT,project_id TEXT);
    CREATE TABLE role_conversations(id TEXT PRIMARY KEY,project_id TEXT,lease TEXT,lease_until INTEGER,created_at INTEGER);
    INSERT INTO role_conversations VALUES('chat','101','expired-holder',1000,100);
    CREATE TABLE role_conversation_turns(id TEXT PRIMARY KEY,conversation_id TEXT,source_message TEXT,project_id TEXT,role_id TEXT,
      principal_id TEXT,fence TEXT,snapshot_id TEXT,state TEXT,reply TEXT,error TEXT,created_at INTEGER,updated_at INTEGER);
    INSERT INTO role_conversation_turns VALUES('live','chat','msg1','101','reviewer',NULL,'f','s','running',NULL,NULL,100,101);
    CREATE TABLE role_conversation_events(id INTEGER PRIMARY KEY,turn_id TEXT,type TEXT,payload TEXT,created_at INTEGER);
    CREATE TABLE service_roles(id TEXT PRIMARY KEY,name TEXT,created_at TEXT,updated_at TEXT);
    INSERT INTO service_roles VALUES('assistant','Assistant','2026-12-06T00:00:00.000Z','2026-12-06T00:00:00.000Z');
    CREATE TABLE service_role_own_tasks(id TEXT PRIMARY KEY,service_role_id TEXT,owner_kind TEXT,owner_id TEXT,principal_id TEXT,
      fence TEXT,title TEXT,state TEXT,history TEXT,created_at INTEGER,updated_at INTEGER,error TEXT);
    CREATE TABLE service_harness_sessions(id TEXT PRIMARY KEY,service_role_id TEXT,turn_id TEXT,state TEXT,updated_at INTEGER);
    INSERT INTO service_harness_sessions VALUES('binding','assistant','turn','{}',123);
    INSERT INTO service_harness_sessions VALUES('binding2','assistant','turn','{}',123);
    CREATE TABLE service_harness_events(id INTEGER PRIMARY KEY,session_id TEXT,type TEXT,payload TEXT,created_at INTEGER);
  `);
  const privateSession=JSON.stringify([{role:'assistant',content:'visible',reasoning_content:'PRIVATE_MIGRATION_FIELD'}]);
  const cleanSession='[ { "role": "assistant", "content": "literal analysis text" } ]';
  for(const [id,role,session] of [['dirty','reviewer',privateSession],['clean','dev',cleanSession]])
    sqlite.prepare("INSERT INTO role_instances VALUES(?,NULL,?,'{}','pi',?,'2026-12-06T00:00:00.000Z','chat','101')").run(id,role,session);
  const sealed = 'sealed line\nwith "quotes" and trailing space ';
  sqlite.prepare("INSERT INTO role_conversation_turns VALUES('done','chat','msg2','101','reviewer',NULL,'f','s','completed',?,NULL,102,103)").run(sealed);
  sqlite.prepare("INSERT INTO role_conversation_events VALUES(41,'done','reply',?,104)").run(sealed);
  sqlite.prepare("INSERT INTO service_harness_events VALUES(94,'binding','event',?,105)").run(sealed);
  sqlite.prepare("INSERT INTO service_role_own_tasks(rowid,id,service_role_id,owner_kind,owner_id,principal_id,fence,title,state,history,created_at,updated_at,error) VALUES(70,'own','assistant','channel','chat','principal','f','title','running',?,100,106,NULL)").run(sealed);
  sqlite.close();

  const report = await importControl(source, db, { steps: controlImportSteps });
  const tables = report.tables.filter(table => table.step === 'role-runtime');
  assert.deepEqual(tables.map(table=>[table.table,table.written,table.sampled]), [
    ['role_instances',2,2],['role_conversations',1,1],['role_conversation_turns',2,2],['role_conversation_events',1,1],
    ['service_roles',1,1],['service_role_own_tasks',1,1],['service_harness_sessions',2,2],['service_harness_events',1,1],
  ]);
  assert.deepEqual([...await db.sql`SELECT id,session FROM role_instances ORDER BY id`],[
    {id:'clean',session:cleanSession},{id:'dirty',session:'[{"role":"assistant","content":"visible"}]'},
  ]);
  assert.deepEqual([...await db.sql`SELECT lease,lease_until FROM role_conversations`],[{lease:null,lease_until:0}]);
  assert.deepEqual([...await db.sql`SELECT state,reply FROM role_conversation_turns ORDER BY id`],[
    {state:'completed',reply:sealed},{state:'interrupted',reply:null},
  ]);
  assert.deepEqual([...await db.sql`SELECT seq,state,history FROM service_role_own_tasks`],[{seq:70,state:'failed',history:sealed}]);
  assert.deepEqual([...await db.sql`SELECT id,payload FROM service_harness_events`],[{id:94,payload:sealed}]);
  const [next] = await db.sql`INSERT INTO role_conversation_events(turn_id,type,payload,created_at) VALUES('done','event','{}',107) RETURNING id`;
  assert.equal(next.id,42);
});

test('management and onboarding import with their order, retire what was waiting or running, and continue their sequences', async t => {
  const { source, db } = await setup(t);
  const report = await importControl(source, db, { steps: controlImportSteps });
  assert.deepEqual(report.tables.filter(table => table.step === 'management').map(table => [table.table, table.source_rows, table.written, table.skipped]), [
    ['management_policies', 1, 1, []], ['management_commands', 2, 2, []], ['management_conversations', 1, 1, []],
    ['management_messages', 3, 2, [{ row: 'msg-bad', reason: 'created_at is not a time: "soon"' }]],
    ['management_events', 2, 1, [{ row: '41', reason: 'message_id msg-bad is not imported' }]],
    ['onboarding_sessions', 1, 1, []], ['onboarding_plans', 1, 1, []], ['onboarding_applications', 1, 1, []], ['onboarding_receipts', 2, 2, []],
    ['onboarding_requests', 1, 1, []], ['app_manifest_states', 1, 1, []]]);
  assert.deepEqual([...await db.sql`SELECT id,state,result FROM management_commands ORDER BY id`], [
    { id: 'cmd-done', state: 'succeeded', result: '{"ok":true}' },
    { id: 'cmd-wait', state: 'failed', result: JSON.stringify({ error: 'approval_retired', notice: '审批流程已取消，这条等待审批的命令没有执行；需要时请重新发起。' }) }]);
  assert.deepEqual([...await db.sql`SELECT id,state,seq,created_at FROM management_messages ORDER BY seq`], [
    { id: 'msg-z', state: 'completed', seq: 7, created_at: new Date('2026-03-06T09:00:00.000Z') },
    { id: 'msg-a', state: 'interrupted', seq: 9, created_at: new Date('2026-03-06T09:05:00.000Z') }]);
  assert.deepEqual([...await db.sql`SELECT item,state,error FROM onboarding_receipts ORDER BY position`], [
    { item: 'start', state: 'pending', error: 'start_approval_pending' }, { item: 'labels', state: 'failed', error: 'onboarding_item_interrupted' }]);
  assert.deepEqual([...await db.sql`SELECT state,status,expires_at,mode FROM app_manifest_states`], [{ state: 'manifest-1', status: 'failed', expires_at: 1772800000000, mode: 'onboarding' }]);
  // New rows continue after the imported ones.
  const [message] = await db.sql`INSERT INTO management_messages(id,conversation_id,source_message,input,state,authorization_revision,created_at,updated_at)
    VALUES('msg-new','conv-1','m9','{}','pending',1,now(),now()) RETURNING seq`;
  const [event] = await db.sql`INSERT INTO management_events(message_id,type,data,created_at) VALUES('msg-new','running','{}',now()) RETURNING sequence`;
  const [request] = await db.sql`INSERT INTO onboarding_requests(id,repository_id,requested_by,requested_at,state,updated_at) VALUES('req-2','104','p1',now(),'lapsed',now()) RETURNING seq`;
  assert.deepEqual([message.seq, event.sequence, request.seq], [10, 42, 6], 'event 41 was allocated even though its message could not be imported');
});

test('event intake imports deliveries with their bytes and order, releases the stopped process\'s claims and keeps terminal rows', async t => {
  const { source, db } = await setup(t);
  const report = await importControl(source, db, { steps: controlImportSteps });
  const project = 'repository 102 was not imported', delivery = 'delivery d-orphan was not imported';
  assert.deepEqual(report.tables.filter(table => table.step === 'event-intake').map(({ table, source_rows, written, skipped }) => [table, source_rows, written, skipped]), [
    ['deliveries', 5, 3, [{ row: 'd-orphan', reason: project }, { row: 'd-undated', reason: 'received_at is not a time: "later"' }]],
    ['processed_deliveries', 2, 2, []],
    ['webhook_inbox', 3, 2, [{ row: '9', reason: delivery }]],
    ['event_subscriptions', 3, 2, [{ row: 'sub-orphan', reason: 'task t-orphan was not imported' }]],
    ['external_clients', 2, 1, [{ row: 'client-orphan', reason: project }]],
    ['external_grants', 3, 2, [{ row: 'grant-orphan', reason: 'client client-orphan was not imported' }]],
    ['external_subscriptions', 1, 1, []],
    ['external_deliveries', 2, 1, [{ row: 'xd-orphan', reason: delivery }]],
    ['external_event_cursors', 2, 1, [{ row: 'client-orphan', reason: 'client client-orphan was not imported' }]],
    ['external_events', 2, 1, [{ row: '4', reason: delivery }]],
  ]);
  assert.deepEqual([...await db.sql`SELECT id, seq, received_at, payload, payload_ref, payload_removed_at FROM deliveries ORDER BY seq`], [
    { id: 'd-kept', seq: 11, received_at: new Date('2026-12-06T08:00:00.000Z'), payload: Buffer.from('{"n":1}'), payload_ref: null, payload_removed_at: null },
    { id: 'd-file', seq: 12, received_at: new Date('2026-12-06T08:01:00.000Z'), payload: Buffer.alloc(0), payload_ref: '101/d-/d-file', payload_removed_at: null },
    { id: 'd-refused', seq: 13, received_at: new Date('2026-12-06T08:02:00.000Z'), payload: Buffer.alloc(0), payload_ref: null,
      payload_removed_at: new Date('2026-12-07T08:00:00.000Z') }]);
  assert.deepEqual([...await db.sql`SELECT seq, state, attempts, lease, lease_until FROM webhook_inbox ORDER BY seq`], [
    { seq: 5, state: 'pending', attempts: 1, lease: null, lease_until: 0 }, { seq: 7, state: 'completed', attempts: 1, lease: null, lease_until: 0 }]);
  assert.deepEqual([...await db.sql`SELECT id, seq, state, created_at, resolved_at FROM event_subscriptions ORDER BY seq`], [
    { id: 'sub-active', seq: 3, state: 'active', created_at: new Date('2026-12-06T08:00:00.000Z'), resolved_at: null },
    { id: 'sub-matched', seq: 4, state: 'matched', created_at: new Date('2026-12-06T08:00:00.000Z'), resolved_at: new Date('2026-12-06T08:01:00.000Z') }]);
  assert.deepEqual([...await db.sql`SELECT id, created_at, expires_at FROM external_grants ORDER BY id`], [
    { id: 'grant-1', created_at: 1764979200000, expires_at: new Date('2026-12-06T01:00:00.000Z') }, { id: 'grant-2', created_at: 1764979300000, expires_at: null }]);
  assert.deepEqual([...await db.sql`SELECT id, state, attempts FROM external_deliveries`], [{ id: 'xd-1', state: 'retry', attempts: 1 }]);
  assert.deepEqual([...await db.sql`SELECT permissions, version FROM external_clients`], [{ permissions: '{"issues":"write"}', version: 2 }]);
  // The identities continue after the imported rows.
  const [next] = await db.sql`INSERT INTO deliveries (id, delivery_id, event, route, status, duplicate, received_at, http_status, request_headers,
    payload, body_complete, response) VALUES ('d-next', 'gh-9', 'issues', 'app', 'accepted', 0, now(), 202, '{}', '', 1, '{}') RETURNING seq`;
  assert.equal(next.seq, 14);
  assert.deepEqual([...await db.sql`INSERT INTO webhook_inbox (delivery_record_id, queue_key, account_id, endpoint_id, delivery_id, event, state,
    created_at, updated_at) VALUES ('d-next', 'repo:101', 'app', 'hook-first', 'gh-9', 'issues', 'pending', 0, 0) RETURNING seq`], [{ seq: 10 }]);
  assert.deepEqual([...await db.sql`INSERT INTO external_events (source_id, repository_id, delivery_id, received_at)
    VALUES ('d-next', '101', 'gh-9', now()) RETURNING sequence`], [{ sequence: 5 }]);
});

test('models, the ledger, the retired Kanban and the public board import with their times; rows of what did not come over are skipped', async t => {
  const { source, db } = await setup(t);
  const sqlite = new DatabaseSync(source);
  sqlite.exec(`INSERT INTO public_board_consents VALUES('app','106');
    UPDATE public_board_settings SET enabled_explicit=1 WHERE repository_id='106'`);
  sqlite.close();
  const report = await importControl(source, db, { steps: controlImportSteps });
  const project = 'repository 102 was not imported', account = 'account no-app-id was not imported';
  assert.deepEqual(report.tables.filter(table => table.step === 'board-models').map(({ table, source_rows, written, skipped }) => [table, source_rows, written, skipped]), [
    ['models', 4, 2, [{ row: 'm-orphan', reason: project }, { row: 'm-undated', reason: 'updated_at is not a time: "someday"' }]],
    ['model_projects', 3, 1, [{ row: 'm-orphan/101', reason: 'model m-orphan was not imported' }, { row: 'm-shared/102', reason: project }]],
    ['model_pricing', 2, 1, [{ row: 'm-orphan', reason: 'model m-orphan was not imported' }]],
    ['model_catalog_overrides', 1, 1, []],
    ['board_fields', 1, 1, []],
    ['board_options', 1, 1, []],
    ['board_values', 2, 1, [{ row: 'admin/101/issue/6/field-1', reason: 'option option-gone was not imported' }]],
    ['board_views', 1, 1, []],
    ['public_board_consents', 3, 2, [{ row: 'no-app-id/104', reason: account }]],
    ['public_board_jobs', 2, 1, [{ row: 'no-app-id/104', reason: account }]],
    ['public_board_settings', 2, 2, []],
    ['public_board_extensions', 2, 1, [{ row: 'ext-undated', reason: 'created_at is not a time: "soon"' }]],
    ['public_board_extension_runs', 3, 2, [{ row: 'run-orphan', reason: 'extension ext-undated was not imported' }]],
    ['model_requests', 5, 3, [{ row: 'r-orphan', reason: project }, { row: 'r-undated', reason: 'requested_at is not a time: "later"' }]],
  ]);
  assert.deepEqual([...await db.sql`SELECT id, repository_id, provider_name, api_key, version, updated_at, restricted FROM models ORDER BY id`], [
    { id: 'm-101', repository_id: '101', provider_name: 'acme', api_key: null, version: 1, updated_at: new Date('2026-12-01T09:00:00.000Z'), restricted: false },
    { id: 'm-shared', repository_id: null, provider_name: 'example', api_key: 'sealed-key', version: 2, updated_at: new Date('2026-12-01T08:00:00.000Z'), restricted: true }]);
  assert.deepEqual([...await db.sql`SELECT revision, fetched_at, last_attempt_at, last_error, rejected, skipped, data FROM model_catalog_snapshot`], [
    { revision: 4, fetched_at: new Date('2026-12-05T08:00:00.000Z'), last_attempt_at: new Date('2026-12-06T08:00:00.000Z'), last_error: 'catalog_http_503',
      rejected: 2, skipped: 1, data: '[{"ref":"example/gpt-x"}]' }]);
  // A request of a task that did not come over keeps its cost without the task; times and amounts come over exactly.
  assert.deepEqual([...await db.sql`SELECT id, task_id, repository_id, requested_at, finished_at, input_tokens, cost, request_snapshot, accounting_source
    FROM model_requests ORDER BY id`], [
    { id: 'r-gone', task_id: null, repository_id: '101', requested_at: new Date('2026-12-06T08:02:00.000Z'), finished_at: null, input_tokens: null, cost: null,
      request_snapshot: null, accounting_source: 'native' },
    { id: 'r-service', task_id: null, repository_id: null, requested_at: new Date('2026-12-06T08:01:00.000Z'), finished_at: null, input_tokens: null, cost: null,
      request_snapshot: null, accounting_source: 'codex_events' },
    { id: 'r-task', task_id: 't-run', repository_id: '101', requested_at: new Date('2026-12-06T08:00:00.000Z'), finished_at: new Date('2026-12-06T08:00:02.500Z'),
      input_tokens: 1200, cost: 0.0022375, request_snapshot: '{"messages":[]}', accounting_source: 'native' }]);
  assert.deepEqual([...await db.sql`SELECT account_id, generation, collected_generation, next_attempt, dirty_scopes FROM public_board_jobs`],
    [{ account_id: 'app', generation: 7, collected_generation: 6, next_attempt: 1765008000000, dirty_scopes: 'issues,pulls' }]);
  // Historical consent must not revive an explicit opt-out.
  assert.deepEqual([...await db.sql`SELECT repository_id, enabled, enabled_explicit, revision, updated_at FROM public_board_settings ORDER BY repository_id`], [
    { repository_id: '101', enabled: 1, enabled_explicit: 1, revision: 3, updated_at: new Date('2026-12-01T08:00:00.000Z') },
    { repository_id: '106', enabled: 0, enabled_explicit: 1, revision: 1, updated_at: null }]);
  // A build the stopped process was running stays running: the board service fails it as interrupted when it starts.
  assert.deepEqual([...await db.sql`SELECT id, status, started_at, created_at, output_bytes, output_files FROM public_board_extension_runs ORDER BY id`], [
    { id: 'run-1', status: 'running', started_at: 1765008000000, created_at: new Date('2026-12-06T08:00:00.000Z'), output_bytes: 0, output_files: 0 },
    { id: 'run-2', status: 'succeeded', started_at: 1765007000000, created_at: new Date('2026-12-06T07:43:20.000Z'), output_bytes: 1024, output_files: 3 }]);
  assert.deepEqual([...await db.sql`SELECT command, routing_mode, pending_trigger_at, created_at FROM public_board_extensions`],
    [{ command: 'npm run stats', routing_mode: 'static', pending_trigger_at: 1765008000000, created_at: new Date('2026-12-01T08:00:00.000Z') }]);
});

test('an adoption of the wizard\'s model an older release left pending is applied once the models are imported', async t => {
  const { source, db } = await setup(t);
  const sqlite = new DatabaseSync(source);
  sqlite.exec(`INSERT INTO settings VALUES('onboarding.model', '"m-shared"');
    CREATE TABLE service_roles(id TEXT PRIMARY KEY,name TEXT,model_id TEXT,created_at TEXT,updated_at TEXT);
    INSERT INTO service_roles VALUES('management-assistant','Management',NULL,'2026-12-06T00:00:00.000Z','2026-12-06T00:00:00.000Z');
    CREATE TABLE service_model_adoptions(operation_id TEXT PRIMARY KEY, model_id TEXT NOT NULL, user_id TEXT NOT NULL);
    INSERT INTO service_model_adoptions VALUES('op-1','m-shared','admin');`);
  sqlite.close();
  await importControl(source, db, { steps: controlImportSteps });
  assert.deepEqual([...await db.sql`SELECT model_id, revision FROM service_roles WHERE id='management-assistant'`], [{ model_id: 'm-shared', revision: 2 }]);
});

test('channels import with their sealed bytes and order, release what the stopped process held and continue their sequences', async t => {
  const { source, db } = await setup(t);
  const report = await importControl(source, db, { steps: controlImportSteps });
  assert.deepEqual(report.tables.filter(table => table.step === 'channels').map(({ table, source_rows, written, skipped }) => [table, source_rows, written, skipped]), [
    ['channel_credentials', 1, 1, []], ['channel_connectors', 1, 1, []], ['channel_inbox', 2, 2, []], ['channel_outbox', 1, 1, []],
    ['channel_chats', 1, 1, []], ['channel_personal_tasks', 2, 1, [{ row: 't-orphan', reason: 'task t-orphan was not imported' }]],
    ['channel_messages', 3, 1, [{ row: 'chat-1/om_bin', reason: 'payload holds binary data' }, { row: 'chat-gone/om_3', reason: 'channel_chats chat-gone was not imported' }]],
    ['channel_message_scopes', 2, 1, [{ row: 'chat-1/om_bin', reason: 'channel_messages chat-1/om_bin was not imported' }]],
    ['channel_sync_jobs', 1, 1, []], ['channel_service_turns', 2, 2, []],
    ['channel_service_events', 2, 1, [{ row: '18', reason: 'channel_service_turns turn-gone was not imported' }]],
    ['channel_task_results', 3, 2, [{ row: '7', reason: 'task t-orphan was not imported' }]],
  ]);
  assert.deepEqual([...await db.sql`SELECT sealed FROM channel_credentials`], [{ sealed: 'sealed-feishu-credential' }]);
  // A claimed event is inspected, not run again; a send under way is retried with its part receipts.
  assert.deepEqual([...await db.sql`SELECT id, state, error, payload FROM channel_inbox ORDER BY id`], [
    { id: 'in-done', state: 'completed', error: null, payload: 'sealed-event-1' },
    { id: 'in-run', state: 'failed', error: 'interrupted_check_operation', payload: 'sealed-event-2' }]);
  assert.deepEqual([...await db.sql`SELECT state, attempts::int, last_error FROM channel_outbox`], [{ state: 'retry', attempts: 1, last_error: 'delivery_interrupted' }]);
  assert.deepEqual([...await db.sql`SELECT message_id, payload FROM channel_messages`], [{ message_id: 'om_1', payload: 'sealed-message-1' }]);
  assert.deepEqual([...await db.sql`SELECT state, lease_token, lease_until::int FROM channel_sync_jobs`], [{ state: 'running', lease_token: null, lease_until: 0 }]);
  assert.deepEqual([...await db.sql`SELECT id, state, error, reply FROM channel_service_turns ORDER BY id`], [
    { id: 'turn-done', state: 'completed', error: null, reply: 'sealed-reply' },
    { id: 'turn-run', state: 'interrupted', error: 'conversation_interrupted', reply: null }]);
  // A callback whose turn completed replays without spending an attempt; one cut short counts the attempt.
  assert.deepEqual([...await db.sql`SELECT id::int, state, attempts::int, last_error FROM channel_task_results ORDER BY id`], [
    { id: 5, state: 'pending', attempts: 1, last_error: null }, { id: 6, state: 'pending', attempts: 1, last_error: 'task_result_interrupted' }]);
  assert.deepEqual([...await db.sql`SELECT sequence::int FROM channel_result_cursor`], [{ sequence: 42 }]);
  const [event] = await db.sql`INSERT INTO channel_service_events(turn_id, type, name, created_at) VALUES ('turn-done', 'reply', '', 1) RETURNING sequence::int`;
  const [result] = await db.sql`INSERT INTO channel_task_results(task_id) VALUES ('t-review') RETURNING id::int`;
  assert.deepEqual([event.sequence, result.id], [18, 43]);
});

test('the workbench retains the imported decision and delivery projection even when task results are gone', async t => {
  const { source, db } = await setup(t);
  const sqlite = new DatabaseSync(source);
  try {
    for (const name of ['board_issue_tasks', 'board_pr_tasks']) {
      sqlite.exec(`ALTER TABLE ${name} ADD COLUMN human_decision_json TEXT;
        ALTER TABLE ${name} ADD COLUMN diff_files_count INTEGER;
        ALTER TABLE ${name} ADD COLUMN workflows_touched INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE ${name} ADD COLUMN delivered_at TEXT;
        UPDATE ${name} SET human_decision_json='{"question":"keep this?"}', diff_files_count=0,
          workflows_touched=1, delivered_at='2026-03-06T09:30:00.000Z'`);
    }
    sqlite.exec(`ALTER TABLE board_pr_tasks ADD COLUMN findings_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE board_pr_tasks ADD COLUMN actionable_findings_count INTEGER NOT NULL DEFAULT 0;
      UPDATE board_pr_tasks SET findings_count=4, actionable_findings_count=2;
      UPDATE tasks SET result=NULL WHERE id IN ('t-run','t-review')`);
  } finally { sqlite.close(); }
  await importControl(source, db, { steps: controlImportSteps });
  for (const name of ['board_issue_tasks', 'board_pr_tasks']) {
    const [row] = await db.sql`SELECT * FROM ${db.sql(name)}`;
    assert.equal(row.human_decision_json, '{"question":"keep this?"}');
    assert.equal(row.diff_files_count, 0);
    assert.equal(row.workflows_touched, 1);
    assert.equal(row.delivered_at.toISOString(), '2026-03-06T09:30:00.000Z');
    if (name === 'board_pr_tasks') assert.deepEqual([row.findings_count, row.actionable_findings_count], [4, 2]);
  }
});

test('project configuration, rules, checks and the board import with their times and trusted commit; rows of what did not come over are skipped', async t => {
  const { source, db } = await setup(t);
  const report = await importControl(source, db, { steps: controlImportSteps });
  const project = 'repository 102 was not imported';
  assert.deepEqual(report.tables.filter(table => table.step === 'project-configuration').map(({ table, source_rows, written, skipped }) => [table, source_rows, written, skipped]), [
    ['worktrees', 2, 1, [{ row: '102/wt-gone', reason: project }]],
    ['worktree_bindings', 2, 1, [{ row: '8', reason: 'worktree 102/wt-gone was not imported' }]],
    ['worktree_plans', 1, 1, []],
    ['project_tool_state', 1, 1, []],
    ['project_tool_revisions', 1, 1, []],
    ['project_secret_environments', 1, 1, []],
    ['project_secret_variables', 3, 1, [{ row: 'var-bad', reason: 'a secret variable holds a plain value' }, { row: 'var-gone', reason: 'environment env-gone was not imported' }]],
    ['project_labels', 1, 1, []],
    ['repository_rule_sources', 1, 1, []],
    ['rule_imports', 1, 1, []],
    ['project_context', 1, 1, []],
    ['computer_console_specs', 1, 1, []],
    ['repo_integrations', 1, 1, []],
    ['commit_checks', 2, 1, [{ row: '101/1111111111111111111111111111111111111111/check:late', reason: 'updated_at is not a time: "tomorrow"' }]],
    ['board_objects', 2, 1, [{ row: '102/pr/9', reason: project }]],
    ['board_issue_tasks', 2, 1, [{ row: 't-orphan', reason: 'task t-orphan was not imported' }]],
    ['board_pr_tasks', 1, 1, []],
  ]);
  // A binding keeps its id, and the next one the control plane makes comes after it.
  assert.deepEqual([...await db.sql`SELECT id, task_id, bound_at, released_at FROM worktree_bindings`],
    [{ id: 7, task_id: 't-run', bound_at: new Date('2026-12-02T08:00:00.000Z'), released_at: null }]);
  const [next] = await db.sql`INSERT INTO worktree_bindings (repository_id, worktree_id, task_id, workspace_id, mode, head_sha, tree_sha, bound_at)
    SELECT repository_id, worktree_id, 't-review', 'ws-9', mode, head_sha, tree_sha, now() FROM worktree_bindings WHERE id=7 RETURNING id`;
  assert.equal(next.id, 8);
  assert.deepEqual([...await db.sql`SELECT state, decided_at FROM worktree_plans`], [{ state: 'planned', decided_at: null }]);
  // Values stay sealed: the secret's sealed text comes over unchanged, and no plain value with it.
  assert.deepEqual([...await db.sql`SELECT id, is_secret, value_plain, value_sealed FROM project_secret_variables`],
    [{ id: 'var-1', is_secret: 1, value_plain: null, value_sealed: 'sealed-token' }]);
  // The trusted commit the settings kept is a column now.
  assert.deepEqual([...await db.sql`SELECT sha, trusted_sha, updated_at FROM repository_rule_sources`],
    [{ sha: 'a'.repeat(40), trusted_sha: 'a'.repeat(40), updated_at: new Date('2026-12-05T08:00:00.000Z') }]);
  assert.deepEqual([...await db.sql`SELECT spec, spec_revision FROM computer_console_specs`], [{ spec: '{"cpus":2}', spec_revision: 0 }]);
  // The board holds what SQLite's projections held, not what the triggers derived while the tasks were written.
  assert.deepEqual([...await db.sql`SELECT repository_id, object_type, object_number, title, title_at, draft_at FROM board_objects`],
    [{ repository_id: '101', object_type: 'issue', object_number: 6, title: 'Widgets break', title_at: new Date('2026-12-05T08:00:00.000Z'), draft_at: null }]);
  assert.deepEqual([...await db.sql`SELECT task_id, role_kind, status FROM board_issue_tasks`], [{ task_id: 't-run', role_kind: 'development', status: 'running' }]);
  assert.deepEqual([...await db.sql`SELECT task_id, object_number FROM board_pr_tasks`], [{ task_id: 't-review', object_number: 5 }]);
});

test('evaluation, feedback, consolidation, caretaking and sync rows import with their order; rows of what did not come over are skipped', async t => {
  const { source, db } = await setup(t);
  const report = await importControl(source, db, { steps: controlImportSteps });
  assert.deepEqual(report.tables.filter(table => table.step === 'project-operations').map(({ table, source_rows, written, skipped }) => [table, source_rows, written, skipped]), [
    ['eval_sets', 2, 1, [{ row: 'set-gone', reason: 'repository 102 was not imported' }]],
    ['eval_tasks', 2, 1, [{ row: 'et-gone', reason: 'evaluation set set-gone was not imported' }]],
    // Feedback outlives its project.
    ['feedback_entries', 1, 1, []],
    // The newest running run of a scope stays running (the start marks it interrupted); an older second one is skipped.
    ['memory_consolidation_runs', 2, 1, [{ row: 'mc-old', reason: 'a second running run of project/101' }]],
    ['project_caretaking_goals', 1, 0, [{ row: 'gl-gone', reason: 'repository 102 was not imported' }]],
    ['project_caretaking_findings', 1, 1, []],
    ['sync_tokens', 1, 1, []],
  ]);
  assert.deepEqual([...await db.sql`SELECT context, expected, tags, created_at FROM eval_tasks`],
    [{ context: { files: 1 }, expected: { answer: 2 }, tags: ['a'], created_at: new Date('2026-12-01T08:00:00.000Z') }]);
  // A finding whose adopting goal did not come over loses the goal, as deleting the goal would have done.
  assert.deepEqual([...await db.sql`SELECT state, goal_id FROM project_caretaking_findings`], [{ state: 'adopted', goal_id: null }]);
  assert.deepEqual([...await db.sql`SELECT id, status, changed_files_json FROM memory_consolidation_runs`],
    [{ id: 'mc-new', status: 'running', changed_files_json: [{ path: 'INDEX.md' }] }]);
  assert.deepEqual([...await db.sql`SELECT grants, expires_at, revoked_at FROM sync_tokens`],
    [{ grants: [{ namespace: '*', scope: '*', mode: 'ro' }], expires_at: 1772697600000, revoked_at: null }]);
  // The order SQLite's rowid kept goes on: the next token comes after the imported one.
  const [next] = await db.sql`INSERT INTO sync_tokens (id, secret_hash, actor, actor_tag, grants, expires_at, created_at, created_by)
    VALUES ('bbbbbbbbbbbb', 'h', 'a', 'a', '[]', 1, now(), 'admin') RETURNING seq`;
  const [imported] = await db.sql`SELECT seq FROM sync_tokens WHERE id='aaaaaaaaaaaa'`;
  assert.ok(next.seq > imported.seq);
});

test('schedules and notifications import unchanged; rows of what did not come over are skipped and the identities continue', async t => {
  const { source, db } = await setup(t);
  const report = await importControl(source, db, { steps: controlImportSteps });
  const project = 'repository 102 was not imported';
  assert.deepEqual(report.tables.filter(table => table.step === 'schedules').map(({ table, source_rows, written, skipped }) => [table, source_rows, written, skipped]), [
    ['schedules', 2, 1, [{ row: 'sch-gone', reason: project }]],
    ['schedule_occurrences', 2, 1, [{ row: 'occ-gone', reason: project }]],
    ['schedule_business_runs', 2, 1, [{ row: 'run-gone', reason: 'occurrence_id occ-gone was not imported' }]],
    ['notification_subscriptions', 1, 1, []],
    ['schedule_events', 2, 1, [{ row: '9', reason: project }]],
    ['notification_outbox', 1, 1, []],
    ['notification_attempts', 2, 1, [{ row: '4', reason: 'outbox_id msg-gone was not imported' }]],
    ['schedule_operations', 1, 1, []],
    ['schedule_audit', 1, 1, []],
    ['schedule_budgets', 1, 1, []],
    ['schedule_usage', 1, 1, []],
    ['schedule_notification_slots', 1, 1, []],
    ['notification_channel_limits', 1, 1, []],
    ['schedule_migrations', 1, 1, []],
  ]);
  // A claim the stopped process held stays as it was: its lease runs out and the next worker takes it over.
  assert.deepEqual([...await db.sql`SELECT id, state, lease, lease_until, "authorization" FROM schedule_occurrences`],
    [{ id: 'occ-1', state: 'running', lease: 'w1:lease', lease_until: 1765000030000, authorization: '{"actor_id":"svc-101"}' }]);
  // The feed holds SQLite's events (none the deliveries' trigger derived), and its sequence and the others continue.
  assert.deepEqual([...await db.sql`SELECT sequence, event_key FROM schedule_events`], [{ sequence: 7, event_key: 'ci:d-old' }]);
  assert.deepEqual([...await db.sql`SELECT id, "authorization" FROM notification_attempts`], [{ id: 3, authorization: '{}' }]);
  const [event] = await db.sql`INSERT INTO schedule_events(event_key, project_id, type, incident, payload, created_at) VALUES ('k', '101', 't', 'i', '{}', 1) RETURNING sequence`;
  const [attempt] = await db.sql`INSERT INTO notification_attempts(outbox_id, attempt, worker, state, started_at) VALUES ('msg-1', 2, 'w2', 'sending', 1) RETURNING id`;
  const [audit] = await db.sql`INSERT INTO schedule_audit(project_id, resource_id, initiator, actor_id, authorization_revision, revision, source, action, detail, created_at)
    VALUES ('101', 'sch-1', 'a', 'b', 0, 0, 's', 'a', '{}', 1) RETURNING id`;
  assert.deepEqual([event.sequence, attempt.id, audit.id], [10, 5, 12]);
});

test('compute nodes, project computers, SSH targets and assistant homes import as they are; rows of what did not come over are skipped', async t => {
  const { source, db } = await setup(t);
  const report = await importControl(source, db, { steps: controlImportSteps });
  assert.deepEqual(report.tables.filter(table => table.step === 'cluster-environments').map(({ table, source_rows, written, skipped }) => [table, source_rows, written, skipped]), [
    ['compute_nodes', 2, 2, []],
    ['compute_node_sessions', 2, 1, [{ row: 's-gone', reason: 'node n-gone was not imported' }]],
    ['repository_node_bindings', 2, 1, [{ row: '102', reason: 'repository 102 was not imported' }]],
    ['project_environments', 1, 1, []],
    ['environment_operations', 2, 1, [{ row: 'op-gone', reason: 'repository 102 was not imported' }]],
    ['environment_operation_nodes', 2, 1, [{ row: 'op-gone', reason: 'operation op-gone was not imported' }]],
    ['ssh_targets', 2, 1, [{ row: 't-gone', reason: 'repository 102 was not imported' }]],
    ['ssh_target_projects', 2, 1, [{ row: '101/t-gone', reason: 'SSH target t-gone was not imported' }]],
    ['assistant_homes', 1, 1, []],
    ['assistant_home_sealed', 1, 1, []],
  ]);
  // A pending operation stays pending: the first reconcile pass sends it again with its id.
  assert.deepEqual([...await db.sql`SELECT id, state, input FROM environment_operations`], [{ id: 'op-1', state: 'pending', input: '{"operation_id":"op-1","generation":3}' }]);
  // Times, flags and revisions keep their SQLite values; a column the file lacked takes its default.
  assert.deepEqual([...await db.sql`SELECT revision, toolchain_pending FROM project_environments`], [{ revision: 5955722, toolchain_pending: 1 }]);
  assert.deepEqual([...await db.sql`SELECT id, route, allowed_roles, verified FROM ssh_targets`], [{ id: 't-shared', route: 'tunnel', allowed_roles: '[]', verified: 1 }]);
  assert.deepEqual([...await db.sql`SELECT owner, generation, bytes, active_at FROM assistant_homes`],
    [{ owner: 'group:feishu:t1:c1', generation: 2, bytes: 4096, active_at: 1772697600000 }]);
});

test('the schedule guard, triggers, evaluation runs, board ingest, agent tokens and review pacing import; rows of what did not come over are skipped', async t => {
  const { source, db } = await setup(t);
  const report = await importControl(source, db, { steps: controlImportSteps });
  const project = 'repository 102 was not imported';
  assert.deepEqual(report.tables.filter(table => table.step === 'automation').map(({ table, source_rows, written, sampled, skipped }) => [table, source_rows, written, sampled, skipped]), [
    ['actions_schedule_guard_settings', 2, 1, 1, [{ row: '102', reason: project }]],
    ['actions_schedule_guard_state', 1, 1, 1, []],
    ['actions_schedule_guard_workflows', 1, 1, 1, []],
    ['actions_schedule_guard_dispatches', 2, 1, 1, [{ row: 'asd-bad', reason: 'created_at is not a time: "never"' }]],
    ['actions_schedule_guard_cancels', 2, 1, 1, [{ row: 'asc-bad', reason: 'dispatch asd-bad was not imported' }]],
    ['bot_workflow_dispatches', 2, 1, 1, [{ row: 'bwd-gone', reason: project }]],
    ['project_event_triggers', 2, 1, 1, [{ row: 'trg-gone', reason: project }]],
    ['project_event_trigger_runs', 2, 1, 1, [{ row: 'trr-gone', reason: 'trigger trg-gone was not imported' }]],
    ['workflow_run_metadata', 2, 1, 1, [{ row: '102/7005', reason: project }]],
    ['eval_runs', 3, 2, 2, [{ row: 'evr-orphan', reason: 'evaluation set set-deleted was not imported' }]],
    ['eval_run_results', 2, 1, 1, [{ row: 'evres-orphan', reason: 'run evr-orphan was not imported' }]],
    ['eval_run_usage', 1, 1, 1, []],
    ['public_board_oidc_rules', 2, 1, 1, [{ row: 'oidc-gone', reason: project }]],
    ['public_board_oidc_uploads', 1, 1, 1, []],
    ['public_board_task_data_rules', 1, 1, 1, []],
    ['public_board_task_data_writes', 2, 1, 1, [{ row: 'tdw-gone', reason: project }]],
    ['agent_api_tokens', 3, 1, 1, [{ row: 'tok-gone', reason: 'user gone was not imported' }, { row: 'tok-revoked', reason: 'revoked' }]],
    ['review_publish_state', 2, 1, 1, [{ row: '102/9', reason: project }]],
  ]);
  // ISO text times become timestamptz; milliseconds, flags and JSON text stay as they were.
  assert.deepEqual([...await db.sql`SELECT state, dispatched_at, dispatched_at_ms, created_at FROM actions_schedule_guard_dispatches`],
    [{ state: 'dispatched', dispatched_at: new Date('2026-12-01T03:20:00.000Z'), dispatched_at_ms: 1764559200000, created_at: new Date('2026-12-01T03:20:00.000Z') }]);
  // Columns an older file lacked take their defaults; its projects scan again at once, and a dispatch's source follows from its key.
  assert.deepEqual([...await db.sql`SELECT event_branch_mismatch_jobs_json, concurrency_queue FROM actions_schedule_guard_workflows`],
    [{ event_branch_mismatch_jobs_json: '[]', concurrency_queue: 'unset' }]);
  assert.deepEqual([...await db.sql`SELECT scan_needed, last_scanned_sha, next_scan_at_ms, activated_at_ms FROM actions_schedule_guard_state`],
    [{ scan_needed: 1, last_scanned_sha: null, next_scan_at_ms: 0, activated_at_ms: 1764576000000 }]);
  assert.deepEqual([...await db.sql`SELECT source FROM bot_workflow_dispatches`], [{ source: 'schedule_guard' }]);
  assert.deepEqual([...await db.sql`SELECT revision, last_triggered_at, created_at FROM project_event_triggers`], [{ revision: 2, last_triggered_at: 1764576000000, created_at: 1764500000000 }]);
  // The run the stopped process left running stays so: the first start fails it (failInterruptedEvalRuns).
  assert.deepEqual([...await db.sql`SELECT id, status, score_sum, finished_at FROM eval_runs ORDER BY id`],
    [{ id: 'evr-1', status: 'completed', score_sum: 0.75, finished_at: new Date('2026-12-01T08:10:00.000Z') }, { id: 'evr-live', status: 'running', score_sum: null, finished_at: null }]);
  assert.deepEqual([...await db.sql`SELECT input_tokens, cost FROM eval_run_usage`], [{ input_tokens: 1000, cost: 0.00455 }]);
  assert.deepEqual([...await db.sql`SELECT enabled, allow_overwrite, refs_json FROM public_board_oidc_rules`], [{ enabled: 1, allow_overwrite: 0, refs_json: '["refs/heads/main"]' }]);
  assert.deepEqual([...await db.sql`SELECT id, token_encrypted, project_ids, expires_at, last_used_at FROM agent_api_tokens`],
    [{ id: 'tok-1', token_encrypted: 'sealed-1', project_ids: '["101"]', expires_at: 4102444800000, last_used_at: 1764576000000 }]);
  assert.deepEqual([...await db.sql`SELECT object_number, recent_publishes, updated_at FROM review_publish_state`],
    [{ object_number: 5, recent_publishes: '[1764572400000,1764576000000]', updated_at: new Date('2026-12-01T08:00:00.000Z') }]);
});

test('cutover restores pruned sequence watermarks, empty log times and only live project settings', async t => {
  const { source, db } = await setup(t, { clean: true });
  const sqlite = new DatabaseSync(source);
  sqlite.exec(`INSERT INTO settings VALUES('roles:deleted','obsolete');
    UPDATE task_logs SET created_at='' WHERE id='log-b';
    UPDATE tasks SET review_update_cursor=600 WHERE id='t-review';
    CREATE TABLE task_child_waits(parent_id TEXT PRIMARY KEY, after_event_id INTEGER);
    INSERT INTO task_child_waits VALUES('t-review',700);
    UPDATE external_event_cursors SET last_sequence=10000;
    UPDATE sqlite_sequence SET seq=12000 WHERE name='external_events';
    UPDATE notification_subscriptions SET event_cursor=800`);
  sqlite.close();
  const report = await importControl(source, db);
  assert.equal(report.tables.find(t => t.table === 'role_config_heads').skipped[0].row, 'deleted');
  assert.deepEqual([...await db.sql`SELECT repository_id FROM role_config_heads`], [{ repository_id: '101' }]);
  assert.deepEqual([...await db.sql`SELECT l.created_at=t.created_at AS same FROM task_logs l JOIN tasks t ON t.id=l.task_id WHERE l.id='log-b'`], [{ same: true }]);
  for (const [table, column, next] of [['external_events', 'sequence', 12001], ['schedule_events', 'sequence', 801],
    ['channel_task_results', 'id', 43], ['task_child_events', 'id', 701], ['review_updates', 'id', 601], ['worktree_bindings', 'id', 1]]) {
    const [row] = await db.sql`SELECT nextval(pg_get_serial_sequence(${table}, ${column})) AS n`;
    assert.equal(row.n, next, table);
  }
  assert.equal((await db.sql`SELECT tgname FROM pg_trigger WHERE tgenabled='D' AND tgname IN
    ('board_tasks_insert','board_deliveries_insert','schedule_ci_event','board_grants_insert')`).length, 0);
});

test('missing startup markers and unexpected non-task skips cannot certify a control database', async t => {
  const { source, db } = await setup(t, { clean: true });
  const sqlite = new DatabaseSync(source);
  try {
    sqlite.exec("DELETE FROM settings WHERE key='migration:1555:direct-skill-refs'");
    await assert.rejects(importControl(source, db), /missing markers: migration:1555/);
    sqlite.exec("INSERT INTO settings VALUES ('migration:1555:direct-skill-refs','1'); UPDATE settings SET value='' WHERE key='identity.github_login'");
    await assert.rejects(importControl(source, db), /incomplete settings import: settings row identity.github_login/);
    sqlite.exec("DELETE FROM settings WHERE key='identity.github_login'; PRAGMA ignore_check_constraints=ON; UPDATE users SET role='bad' WHERE id='pat'");
    await assert.rejects(importControl(source, db), /incomplete identity import: users row pat/);
    assert.deepEqual([...await db.sql`SELECT key FROM settings`], []);
  } finally { sqlite.close(); }
});

test('a pending channel result keeps its outbox identity when jsonb reorders the task result', async t => {
  const { source, db } = await setup(t);
  const sqlite = new DatabaseSync(source);
  const key = result => 'service-task-result:t-review:' + digest(JSON.stringify(['completed', result, null, 1]));
  const result = '{"summary":"done","a":1}';
  try {
    sqlite.prepare("UPDATE tasks SET status='completed',result=?,error_code=NULL WHERE id='t-review'").run(result);
    sqlite.prepare("UPDATE channel_outbox SET idempotency_key=? WHERE id='out-send'").run(key(result));
    sqlite.prepare('UPDATE channel_task_results SET snapshot_key=? WHERE id=6').run(key(result));
  } finally { sqlite.close(); }
  await importControl(source, db, { steps: controlImportSteps });
  const [task] = await db.sql`SELECT result FROM tasks WHERE id='t-review'`;
  const current = key(JSON.stringify(task.result));
  assert.notEqual(current, key(result));
  assert.equal((await db.sql`SELECT id FROM channel_outbox WHERE idempotency_key=${current}`)[0].id, 'out-send');
  assert.equal((await db.sql`SELECT snapshot_key FROM channel_task_results WHERE id=6`)[0].snapshot_key, current);
});

test('cutover preserves delivery metrics, tied event order and resumable backfill, and rejects corrupt input', async t => {
  const { source, db } = await setup(t, { clean: true });
  const sqlite = new DatabaseSync(source);
  try {
    sqlite.exec(readFileSync(new URL('../../../fixtures/import/pr-metrics.sql', import.meta.url), 'utf8'));
    sqlite.exec("UPDATE pr_lifecycle_events SET meta='{' WHERE id='z'");
    await assert.rejects(importControl(source, db), /invalid JSON in pr_lifecycle_events.meta/);
    assert.equal((await db.sql`SELECT id FROM repositories`).length, 0);
    sqlite.exec("UPDATE pr_lifecycle_events SET meta='{}' WHERE id='z'; UPDATE pr_metrics_backfill_jobs SET updated_at='bad'");
    await assert.rejects(importControl(source, db), /invalid timestamp in pr_metrics_backfill_jobs.updated_at/);
    assert.equal((await db.sql`SELECT id FROM pr_lifecycle_events`).length, 0);
    sqlite.exec("UPDATE pr_metrics_backfill_jobs SET updated_at='2026-01-01'");
  } finally { sqlite.close(); }
  const report = await importControl(source, db);
  const tables = report.tables.filter(table => table.step === 'pr-metrics');
  assert.equal(tables.length, 7);
  for (const table of tables) assert.equal(table.written, table.table === 'pr_lifecycle_events' ? 2 : 1);
  assert.equal((await db.sql`SELECT value FROM settings WHERE key='eval.skill_promotion'`)[0].value, true);
  assert.deepEqual([...await db.sql`SELECT id, meta FROM pr_lifecycle_events ORDER BY occurred_at, seq`],
    [{ id: 'z', meta: {} }, { id: 'a', meta: { push: 1 } }]);
  assert.deepEqual((await db.sql`SELECT high_risk_reasons FROM pr_lifecycle_metrics`)[0].high_risk_reasons, ['workflow']);
  assert.equal((await db.sql`SELECT release_overdue_days FROM repository_delivery_health`)[0].release_overdue_days, 3.14159265);
  assert.equal((await db.sql`SELECT run_id FROM repository_nightly_runs`)[0].run_id, 12345678901);
  assert.deepEqual((await db.sql`SELECT status, cursor, next_run_at FROM pr_metrics_backfill_jobs`)[0],
    { status: 'paused', cursor: 'continue-here', next_run_at: 1797152690926 });
});

test('high-volume tables stream through COPY preserving binary bytea, CSV metacharacters, empty strings and jsonb', async t => {
  const { source, db } = await setup(t, { clean: true });
  const sqlite = new DatabaseSync(source);
  const binary = Buffer.from([0x00, 0x0a, 0x0d, 0x22, 0x2c, 0x5c, 0x7f, 0x80, 0xff]);
  const tricky = 'line1,"quoted",\r\nline2\\N,';
  try {
    sqlite.exec(`
      CREATE TABLE task_tools(id TEXT PRIMARY KEY, task_id TEXT NOT NULL, state TEXT NOT NULL, request TEXT NOT NULL,
        request_ref TEXT, request_sha256 TEXT, result TEXT, result_ref TEXT);
    `);
    sqlite.prepare('INSERT INTO task_history VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(99, 't-run', 'note', tricky, '2026-03-06T09:10:00.000Z', null, '', null, JSON.stringify([{ id: 10, note: tricky }]), 1);
    sqlite.prepare('INSERT INTO task_logs VALUES(?,?,?,?,?,?,?)')
      .run('log-tricky', 't-run', tricky, '2026-03-06T09:11:00.000Z', null, null, '');
    sqlite.prepare('INSERT INTO task_tools VALUES(?,?,?,?,?,?,?,?)')
      .run('tool-1', 't-run', 'completed', tricky, null, 'sha', '', null);
    sqlite.prepare(`INSERT INTO deliveries(id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate,
      received_at, http_status, request_headers, payload, body_complete, response) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run('d-bin', 'app', 'hook-first', '101', 'gh-bin', 'push', 'app', 'accepted', 0,
        '2026-12-06T08:05:00.000Z', 202, '{"x":"1"}', binary, 1, tricky);
    sqlite.prepare(`INSERT INTO deliveries(id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate,
      received_at, http_status, request_headers, payload, body_complete, response) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run('d-empty', 'app', 'hook-first', '101', 'gh-empty', 'push', 'app', 'accepted', 0,
        '2026-12-06T08:06:00.000Z', 202, '{}', Buffer.alloc(0), 1, '');
    sqlite.prepare('INSERT INTO commit_checks VALUES(?,?,?,?,?,?,?,?)')
      .run('101', 'a'.repeat(40), 'check:copy', tricky, 'completed', 'success', null, '2026-12-06T08:07:00.000Z');
  } finally { sqlite.close(); }
  const logs = [];
  await importControl(source, db, { log: line => logs.push(line) });
  assert.deepEqual([...await db.sql`SELECT data, actor, run_id, caused_by FROM task_history WHERE id = 99`],
    [{ data: tricky, actor: '', run_id: null, caused_by: [{ id: 10, note: tricky }] }]);
  assert.deepEqual([...await db.sql`SELECT content, role, run_id FROM task_logs WHERE id = 'log-tricky'`],
    [{ content: tricky, role: '', run_id: null }]);
  assert.deepEqual([...await db.sql`SELECT request, result, result_ref FROM task_tools WHERE id = 'tool-1'`],
    [{ request: tricky, result: '', result_ref: null }]);
  assert.deepEqual([...await db.sql`SELECT id, payload, response FROM deliveries ORDER BY id`],
    [{ id: 'd-bin', payload: binary, response: tricky }, { id: 'd-empty', payload: Buffer.alloc(0), response: '' }]);
  assert.deepEqual([...await db.sql`SELECT name, details_url FROM commit_checks WHERE check_key = 'check:copy'`],
    [{ name: tricky, details_url: null }]);
  for (const table of ['task_history', 'task_logs', 'task_tools', 'deliveries', 'commit_checks']) {
    assert.ok(logs.some(line => line.includes(`[import] ${table}:`) && line.includes('(copy,')), `expected COPY progress log for ${table}`);
  }
});
