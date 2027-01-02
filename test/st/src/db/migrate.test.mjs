import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { loadMigrations, migrate, migrationsDir } from '../../../../dist/db/migrate.js';
import { testDatabase } from '../../../fixtures/postgres.mjs';

function directory(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}
async function connect(t) {
  const { url, drop } = await testDatabase(null, { empty: true });
  const sql = postgres(url, { max: 3, onnotice: () => {} });
  const pools = [sql];
  t.after(async () => { await Promise.all(pools.map(pool => pool.end())); await drop(); });
  return { sql, url, pools };
}
const versions = async sql => (await sql`SELECT version FROM schema_migrations ORDER BY version`).map(r => r.version);

test('pending migrations run once, in order, and are recorded', async t => {
  const { sql } = await connect(t);
  const dir = directory(t, {
    '0002_add_column.sql': 'ALTER TABLE things ADD COLUMN size integer;',
    '0001_create.sql': 'CREATE TABLE things(id text PRIMARY KEY);\nCREATE INDEX things_id ON things(id);',
    'README.md': 'not a migration',
  });
  const log = [];
  assert.deepEqual((await migrate(sql, loadMigrations(dir), line => log.push(line))).applied, ['0001_create.sql', '0002_add_column.sql']);
  assert.deepEqual(await versions(sql), [1, 2]);
  assert.equal(log.length, 2);
  assert.deepEqual(await migrate(sql, loadMigrations(dir), () => {}), { applied: [], current: 2 });
});

test('a retired version cannot be inserted behind the latest applied migration', async t => {
  const { sql } = await connect(t);
  const dir = directory(t, { '0001_create.sql': 'CREATE TABLE a(id int);', '0003_next.sql': 'SELECT 1;' });
  await migrate(sql, loadMigrations(dir), () => {});
  writeFileSync(join(dir, '0002_retired.sql'), 'SELECT 1;');
  await assert.rejects(migrate(sql, loadMigrations(dir), () => {}), /out of order/);
  assert.deepEqual(await versions(sql), [1, 3]);
});

test('a migration that fails leaves nothing behind and names its file', async t => {
  const { sql } = await connect(t);
  const dir = directory(t, { '0001_ok.sql': 'CREATE TABLE a(id int);', '0002_broken.sql': 'CREATE TABLE b(id int);\nSELECT * FROM missing;' });
  await assert.rejects(migrate(sql, loadMigrations(dir), () => {}), /migration 0002_broken\.sql failed: .*missing/);
  assert.deepEqual(await versions(sql), [1]);
  assert.equal((await sql`SELECT to_regclass('b') AS b`)[0].b, null);
});

test('an edited migration or one from a newer build stops the start', async t => {
  const { sql } = await connect(t);
  const dir = directory(t, { '0001_create.sql': 'CREATE TABLE a(id int);' });
  await migrate(sql, loadMigrations(dir), () => {});
  writeFileSync(join(dir, '0001_create.sql'), 'CREATE TABLE a(id bigint);');
  await assert.rejects(migrate(sql, loadMigrations(dir), () => {}), /0001_create\.sql changed after it ran/);
  await sql`INSERT INTO schema_migrations(version, name, checksum) VALUES (7, 'future', 'x')`;
  await assert.rejects(migrate(sql, loadMigrations(directory(t, { '0001_create.sql': 'CREATE TABLE a(id int);' })), () => {}), /migration 7 \(future\) that this build does not know/);
});

// A migration merged after higher numbers moves to the next free version with its name and content (#249).
const late = 'CREATE TABLE late(id int);\nINSERT INTO late VALUES (1);';
const oldLayout = { '0001_create.sql': 'CREATE TABLE a(id int);', '0002_late.sql': late, '0003_next.sql': 'CREATE TABLE next(id int);' };
const newLayout = { '0001_create.sql': 'CREATE TABLE a(id int);', '0003_next.sql': 'CREATE TABLE next(id int);', '0004_late.sql': late };

test('a renumbered migration runs once on fresh and gapped databases and is only re-recorded where it already ran', async t => {
  const fresh = await connect(t);
  assert.deepEqual((await migrate(fresh.sql, loadMigrations(directory(t, newLayout)), () => {})).applied, ['0001_create.sql', '0003_next.sql', '0004_late.sql']);

  // Migrated before the late migration was merged: the gap is filled by its new number.
  const gapped = await connect(t);
  await migrate(gapped.sql, loadMigrations(directory(t, { '0001_create.sql': newLayout['0001_create.sql'], '0003_next.sql': newLayout['0003_next.sql'] })), () => {});
  assert.deepEqual((await migrate(gapped.sql, loadMigrations(directory(t, newLayout)), () => {})).applied, ['0004_late.sql']);
  assert.deepEqual(await versions(gapped.sql), [1, 3, 4]);

  // Ran the late migration under its old number: the row moves, the file does not run again and its data stays.
  const moved = await connect(t);
  await migrate(moved.sql, loadMigrations(directory(t, oldLayout)), () => {});
  const before = (await moved.sql`SELECT applied_at FROM schema_migrations WHERE version = 2`)[0].applied_at;
  await moved.sql`INSERT INTO late VALUES (2)`;
  const log = [];
  assert.deepEqual(await migrate(moved.sql, loadMigrations(directory(t, newLayout)), line => log.push(line)), { applied: [], current: 4 });
  assert.deepEqual(log, ['[db] migration 0004_late.sql already ran as version 2; recorded under its new version']);
  assert.deepEqual(await versions(moved.sql), [1, 3, 4]);
  assert.deepEqual((await moved.sql`SELECT applied_at FROM schema_migrations WHERE version = 4`)[0].applied_at, before);
  assert.deepEqual((await moved.sql`SELECT id FROM late ORDER BY id`).map(r => r.id), [1, 2]);
  assert.deepEqual(await migrate(moved.sql, loadMigrations(directory(t, newLayout)), () => {}), { applied: [], current: 4 });
});

test('a database that stopped at the old number still runs the migrations between the old and the new number', async t => {
  const { sql } = await connect(t);
  await migrate(sql, loadMigrations(directory(t, { '0001_create.sql': oldLayout['0001_create.sql'], '0002_late.sql': late })), () => {});
  assert.deepEqual((await migrate(sql, loadMigrations(directory(t, newLayout)), () => {})).applied, ['0003_next.sql']);
  assert.deepEqual(await versions(sql), [1, 3, 4]);
});

test('only the same name and content under a higher free version counts as a renumbering', async t => {
  const { sql } = await connect(t);
  await migrate(sql, loadMigrations(directory(t, oldLayout)), () => {});
  // Edited while moving: still a version this build does not know.
  await assert.rejects(migrate(sql, loadMigrations(directory(t, { ...newLayout, '0004_late.sql': `${late}\nSELECT 1;` })), () => {}),
    /migration 2 \(late\) that this build does not know/);
  // Same content under another name.
  const { '0004_late.sql': content, ...rest } = newLayout;
  await assert.rejects(migrate(sql, loadMigrations(directory(t, { ...rest, '0004_later.sql': content })), () => {}), /migration 2 \(late\) that this build does not know/);
  // A move to a lower version is not a renumbering either.
  const lower = await connect(t);
  await migrate(lower.sql, loadMigrations(directory(t, newLayout)), () => {});
  await assert.rejects(migrate(lower.sql, loadMigrations(directory(t, oldLayout)), () => {}), /migration 4 \(late\) that this build does not know/);
  assert.deepEqual(await versions(sql), [1, 2, 3]);
  assert.deepEqual(await versions(lower.sql), [1, 3, 4]);
});

test('a renumbering is not recorded when another migration would run out of order', async t => {
  const { sql } = await connect(t);
  const next = 'CREATE TABLE next(id int);';
  await migrate(sql, loadMigrations(directory(t, { '0001_create.sql': oldLayout['0001_create.sql'], '0002_late.sql': late, '0005_next.sql': next })), () => {});
  const build = { '0001_create.sql': oldLayout['0001_create.sql'], '0003_retired.sql': 'SELECT 1;', '0005_next.sql': next, '0006_late.sql': late };
  await assert.rejects(migrate(sql, loadMigrations(directory(t, build)), () => {}), /0003_retired\.sql would run out of order/);
  assert.deepEqual(await versions(sql), [1, 2, 5]);
});

test('control migration 0077 runs once on a database recorded up to 0076 and is re-recorded where it ran as 0051', async t => {
  const control = loadMigrations(migrationsDir('control'));
  const profile = control.find(m => m.name === 'user_profile_and_quiet_hours');
  assert.equal(profile.version, 77);
  const upTo77 = control.filter(m => m.version <= 77);

  const gapped = await connect(t);
  await migrate(gapped.sql, upTo77.filter(m => m !== profile), () => {});
  assert.deepEqual((await migrate(gapped.sql, upTo77, () => {})).applied, [profile.file]);

  // As the build of #122 recorded it: version 51, after 0050 and before 0052.
  const asMerged = await connect(t);
  await migrate(asMerged.sql, upTo77.map(m => m === profile ? { ...m, version: 51, file: '0051_user_profile_and_quiet_hours.sql' } : m).sort((a, b) => a.version - b.version), () => {});
  assert.deepEqual(await migrate(asMerged.sql, upTo77, () => {}), { applied: [], current: 77 });
  assert.deepEqual(await versions(asMerged.sql), upTo77.map(m => m.version));
});

test('control migration 0078 narrows external_identities uniqueness to non-revoked rows and cleans up stale delegations', async t => {
  const control = loadMigrations(migrationsDir('control'));
  const before78 = control.filter(m => m.version < 78);
  const upTo78 = control.filter(m => m.version <= 78);
  const { sql } = await connect(t);
  await migrate(sql, before78, () => {});

  await sql`INSERT INTO users (id, username, password_hash, role) VALUES ('u-admin', 'admin', 'hash', 'super_admin'), ('u-other', 'other', 'hash', 'project_admin')`;
  await sql`INSERT INTO principals (id, kind, user_id) VALUES ('u-admin', 'human', 'u-admin'), ('u-other', 'human', 'u-other')`;
  await sql`INSERT INTO accounts (id, name, type, app_id, credentials, created_at) VALUES ('acc-1', 'Work App 1', 'github_app', '100', 'sealed', now()), ('acc-2', 'Work App 2', 'github_app', '200', 'sealed', now())`;
  await sql`INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
    VALUES ('id-revoked-1', 'u-admin', 'github', 'github.com', '', '', '42', 'octocat', 'revoked', now())`;
  await sql`INSERT INTO personal_github_delegations (id, principal_id, account_id, auth_kind, identity_id, github_user_id, github_login, app_id, credentials, status)
    VALUES ('pgd-reuse', 'u-admin', 'acc-1', 'login_app_reuse', 'id-revoked-1', '42', 'octocat', '100', NULL, 'active'),
           ('pgd-oauth', 'u-admin', 'acc-2', 'working_app_oauth', NULL, '42', 'octocat', '200', 'sealed-token', 'active')`;

  // Before 0078, the full-table UNIQUE constraint blocked binding the same actor even though the old row was revoked.
  await assert.rejects(
    sql`INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
      VALUES ('id-blocked', 'u-other', 'github', 'github.com', '', '', '42', 'octocat', 'active', now())`,
    err => err.code === '23505',
  );

  assert.deepEqual((await migrate(sql, upTo78, () => {})).applied, ['0078_external_identities_active_unique.sql']);

  // Stale delegations attached to the previously revoked GitHub identity are revoked and stripped of credentials.
  const delegations = await sql`SELECT id, status, credentials, revoked_at FROM personal_github_delegations ORDER BY id`;
  assert.deepEqual(delegations.map(r => [r.id, r.status, r.credentials, r.revoked_at !== null]), [
    ['pgd-oauth', 'revoked', null, true],
    ['pgd-reuse', 'revoked', null, true],
  ]);

  // After 0078, the revoked row no longer blocks a new active binding for another principal...
  await sql`INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
    VALUES ('id-active-new', 'u-other', 'github', 'github.com', '', '', '42', 'octocat', 'active', now())`;
  // ...and another historical revoked row for the same subject is also allowed...
  await sql`INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
    VALUES ('id-revoked-2', 'u-admin', 'github', 'github.com', '', '', '42', 'octocat', 'revoked', now())`;
  // ...while a second non-revoked row (active or pending_verification) is still strictly rejected!
  for (const status of ['active', 'pending_verification']) {
    await assert.rejects(
      sql`INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
        VALUES (${'id-dup-' + status}, 'u-admin', 'github', 'github.com', '', '', '42', 'octocat', ${status}, now())`,
      err => err.code === '23505',
    );
  }
});

test('control migration 0082 drops responsibility and decision tables, functions and triggers cleanly', async t => {
  const control = loadMigrations(migrationsDir('control'));
  const before82 = control.filter(m => m.version < 82);
  const upTo82 = control.filter(m => m.version <= 82);
  const { sql } = await connect(t);
  await migrate(sql, before82, () => {});

  // Seed data across both 0052 (responsibilities) and 0068 (decisions) tables and fire deferred triggers.
  await sql`INSERT INTO users (id, username, password_hash, role) VALUES ('u-1', 'owner', 'hash', 'super_admin')`;
  await sql`INSERT INTO principals (id, kind, user_id) VALUES ('u-1', 'human', 'u-1')`;
  await sql`INSERT INTO accounts (id, name, type, app_id, credentials, created_at) VALUES ('acc-1', 'App', 'github_app', '100', 'sealed', now())`;
  await sql`INSERT INTO repositories (id, full_name, owner_id, account_id) VALUES ('101', 'org/repo', '1', 'acc-1')`;
  await sql`INSERT INTO tasks (id, repository_id, kind, status, summary) VALUES ('t-1', '101', 'task.request', 'needs_help', 'Need input')`;
  await sql`INSERT INTO task_records (task_id, contract) VALUES ('t-1', '{"goal":"test"}'::jsonb)`;
  await sql`INSERT INTO board_objects (repository_id, object_type, object_number, title, github_state, last_seen)
    VALUES ('101', 'issue', 1, 'Issue 1', 'open', now())`;
  await sql`INSERT INTO project_responsibility_sets (repository_id, revision) VALUES ('101', 1)`;
  await sql`INSERT INTO project_components (id, repository_id, name, name_key) VALUES ('c-1', '101', 'API', 'api')`;
  await sql`INSERT INTO project_responsibilities (id, repository_id, principal_id, role, component_id, assigned_by)
    VALUES ('r-1', '101', 'u-1', 'component_se', 'c-1', 'u-1')`;
  await sql`INSERT INTO decision_items (id, repository_id, source_key, source_fingerprint, source_type, task_id, due_at)
    VALUES ('d-1', '101', 'task:t-1', 'fp', 'task', 't-1', now() + interval '1 day')`;
  await sql`INSERT INTO decision_item_components (item_id, repository_id, component_id) VALUES ('d-1', '101', 'c-1')`;
  await sql`INSERT INTO decision_assignments (id, item_id, principal_id, reason_code, assigned_by)
    VALUES ('da-1', 'd-1', 'u-1', 'component_se', 'u-1')`;
  await sql`INSERT INTO decision_events (item_id, kind, actor_id) VALUES ('d-1', 'created', 'u-1')`;

  assert.deepEqual((await migrate(sql, upTo82, () => {})).applied, ['0082_drop_responsibilities_and_decisions.sql']);

  const droppedTables = [
    'decision_events', 'decision_assignments', 'decision_item_components', 'decision_items', 'decision_sync_jobs',
    'project_responsibilities', 'project_components', 'project_responsibility_sets',
  ];
  for (const table of droppedTables) {
    assert.equal((await sql`SELECT to_regclass(${table}) AS rel`)[0].rel, null, `table ${table} should be dropped`);
  }
  const remainingFunctions = await sql`
    SELECT proname FROM pg_proc
    WHERE proname LIKE 'decision_%' AND pg_function_is_visible(oid)
    ORDER BY proname`;
  assert.deepEqual(remainingFunctions.map(r => r.proname), []);
  const remainingTriggers = await sql`
    SELECT tgname FROM pg_trigger
    WHERE NOT tgisinternal AND tgname LIKE 'decision_%'
    ORDER BY tgname`;
  assert.deepEqual(remainingTriggers.map(r => r.tgname), []);

  // Core tables remain clean and writable with no leftover triggers referencing dropped objects.
  await sql`UPDATE tasks SET status = 'queued' WHERE id = 't-1'`;
  await sql`UPDATE task_records SET revision = 2 WHERE task_id = 't-1'`;
  await sql`UPDATE board_objects SET github_state = 'closed' WHERE repository_id = '101' AND object_type = 'issue' AND object_number = 1`;
  await sql`UPDATE users SET active = false WHERE id = 'u-1'`;
  await sql`UPDATE principals SET active = false WHERE id = 'u-1'`;
});

test('a no-transaction migration can build an index concurrently', async t => {
  const { sql } = await connect(t);
  const dir = directory(t, {
    '0001_create.sql': 'CREATE TABLE a(id int);',
    '0002_index.sql': '-- migrate: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS a_id ON a(id);',
  });
  assert.equal(loadMigrations(dir)[1].transactional, false);
  await migrate(sql, loadMigrations(dir), () => {});
  assert.equal((await sql`SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = 'a_id'::regclass`)[0].valid, true);
});

test('two processes migrating at once apply each migration once', async t => {
  const { url, pools } = await connect(t);
  const dir = directory(t, { '0001_slow.sql': 'SELECT pg_sleep(0.3);\nCREATE TABLE a(id int);' });
  const racing = [postgres(url, { max: 1, onnotice: () => {} }), postgres(url, { max: 1, onnotice: () => {} })];
  pools.push(...racing);
  const results = await Promise.all(racing.map(pool => migrate(pool, loadMigrations(dir), () => {})));
  assert.deepEqual(results.map(r => r.applied.length).sort(), [0, 1]);
});

test('file names must be NNNN_<name>.sql with distinct versions', t => {
  assert.throws(() => loadMigrations(directory(t, { '1_short.sql': '' })), /is not named NNNN_<lowercase_name>\.sql/);
  assert.throws(() => loadMigrations(directory(t, { '0001_a.sql': '', '0001_b.sql': '' })), /two migrations share version 0001/);
});

test('migrationsDir points at db/migrations/<target> of the repository', () => {
  assert.equal(migrationsDir('control'), fileURLToPath(new URL('../../../../db/migrations/control/', import.meta.url)));
});

test('control migration 0106 upgrades legacy built-in pull-request-opened rules to continue_or_create idempotently', async t => {
  const control = loadMigrations(migrationsDir('control'));
  const target = control.find(m => m.name === 'pull_request_opened_continue_or_create');
  assert.ok(target, 'migration pull_request_opened_continue_or_create must exist');
  const before = control.filter(m => m.version < target.version);
  const upTo = control.filter(m => m.version <= target.version);
  const { sql } = await connect(t);
  await migrate(sql, before, () => {});

  await sql`INSERT INTO accounts (id, name, type, app_id, credentials, created_at) VALUES ('acc-1', 'App', 'github_app', '100', 'sealed', now())`;
  await sql`INSERT INTO repositories (id, full_name, owner_id, account_id) VALUES
    ('repo-default', 'org/default', '1', 'acc-1'),
    ('repo-paused', 'org/paused', '1', 'acc-1'),
    ('repo-ignore', 'org/ignore', '1', 'acc-1'),
    ('repo-custom-action', 'org/custom', '1', 'acc-1')`;

  const nowMs = Date.now();
  const insertRule = async ({ id, repo, key, event, mode, action, reason, state }) => {
    const spec = {
      name: key === 'issue-opened' ? '内置：新 Issue 自动检视' : '内置：新 PR 自动检视',
      enabled: state === 'active',
      event,
      action_mode: mode,
      dispatch_action: action,
      writes: mode === 'task' ? ['review'] : [],
      permissions: { github_write_tier: 'none', capabilities: mode === 'task' ? ['review'] : [] },
      reason,
      actor_id: 'system',
      owner_id: 'system',
      maintainer_id: 'system',
      filters: {},
      guardrails: { exclude_bot_dispatched: true, cooldown_ms: 0, max_runs_per_day: 500, concurrency: 10, overlap_policy: 'queue' },
    };
    await sql`
      INSERT INTO project_event_triggers (
        id, tenant_id, project_id, name, event_type, action_mode, github_write_tier,
        script_revision, script_self_heal_mode, priority, rule_origin, builtin_key,
        standing_rule_id, stop_on_match,
        creator_id, owner_id, maintainer_id, actor_id, approver_id, authorization_revision,
        grant_snapshot, spec, revision, state, reason, last_triggered_at, created_at, updated_at
      ) VALUES (
        ${id}, 'default', ${repo}, ${spec.name}, ${event}, ${mode}, 'none',
        0, 'auto_apply', 510, 'builtin', ${key}, ${key}, true,
        'system', 'system', 'system', 'system', NULL, 0, '{}',
        ${JSON.stringify(spec)}, 1, ${state}, ${state === 'paused' ? 'policy_disabled' : null}, NULL, ${nowMs}, ${nowMs}
      )`;
  };

  await insertRule({ id: 'r-pr-default', repo: 'repo-default', key: 'pull-request-opened', event: 'pull_request.opened', mode: 'task', action: 'create', reason: '常设规则：新 PR 交由 Manager 团队检视。', state: 'active' });
  await insertRule({ id: 'r-issue-default', repo: 'repo-default', key: 'issue-opened', event: 'issue.opened', mode: 'task', action: 'create', reason: '常设规则：新 Issue 交由 Manager 团队检视。', state: 'active' });
  await insertRule({ id: 'r-pr-paused', repo: 'repo-paused', key: 'pull-request-opened', event: 'pull_request.opened', mode: 'task', action: 'create', reason: '自定义原因说明', state: 'paused' });
  await insertRule({ id: 'r-pr-ignore', repo: 'repo-ignore', key: 'pull-request-opened', event: 'pull_request.opened', mode: 'ignore', action: 'ignore', reason: '人工改为忽略', state: 'active' });
  await insertRule({ id: 'r-pr-continue', repo: 'repo-custom-action', key: 'pull-request-opened', event: 'pull_request.opened', mode: 'task', action: 'continue', reason: '仅续接', state: 'active' });

  assert.deepEqual((await migrate(sql, upTo, () => {})).applied, [target.file]);

  const readAll = async () => Object.fromEntries(
    (await sql`SELECT id, action_mode, state, revision, spec FROM project_event_triggers ORDER BY id`)
      .map(r => [r.id, { action_mode: r.action_mode, state: r.state, revision: Number(r.revision), spec: JSON.parse(r.spec) }]),
  );
  const afterFirst = await readAll();
  assert.equal(afterFirst['r-pr-default'].spec.dispatch_action, 'continue_or_create');
  assert.match(afterFirst['r-pr-default'].spec.reason, /转为 Ready 时续接已有检视/);
  assert.equal(afterFirst['r-pr-default'].revision, 2);

  assert.equal(afterFirst['r-pr-paused'].spec.dispatch_action, 'continue_or_create');
  assert.equal(afterFirst['r-pr-paused'].spec.reason, '自定义原因说明', 'custom reason is preserved');
  assert.equal(afterFirst['r-pr-paused'].state, 'paused');
  assert.equal(afterFirst['r-pr-paused'].revision, 2);

  assert.equal(afterFirst['r-issue-default'].spec.dispatch_action, 'create');
  assert.equal(afterFirst['r-issue-default'].revision, 1);

  assert.equal(afterFirst['r-pr-ignore'].action_mode, 'ignore');
  assert.equal(afterFirst['r-pr-ignore'].spec.dispatch_action, 'ignore');
  assert.equal(afterFirst['r-pr-ignore'].revision, 1);

  assert.equal(afterFirst['r-pr-continue'].spec.dispatch_action, 'continue');
  assert.equal(afterFirst['r-pr-continue'].revision, 1);

  // Idempotency: executing the SQL again updates 0 rows and leaves revisions intact.
  await sql.unsafe(target.sql).simple();
  const afterSecond = await readAll();
  assert.deepEqual(afterSecond, afterFirst);
});

test('control migration 0131 pauses legacy enabled Mode B configs with a visible reason while preserving temp_branch configs', async t => {
  const control = loadMigrations(migrationsDir('control'));
  const target = control.find(m => m.name === 'platform_merge_queue_speculative');
  assert.ok(target, 'migration platform_merge_queue_speculative must exist');
  const before = control.filter(m => m.version < target.version);
  const upTo = control.filter(m => m.version <= target.version);
  const { sql } = await connect(t);
  await migrate(sql, before, () => {});

  await sql`INSERT INTO accounts (id, name, type, app_id, credentials, created_at) VALUES ('acc-mq', 'App', 'github_app', '100', 'sealed', now())`;
  await sql`INSERT INTO repositories (id, full_name, owner_id, account_id) VALUES
    ('repo-mode-b', 'org/mode-b', '1', 'acc-mq'),
    ('repo-mode-b-off', 'org/mode-b-off', '1', 'acc-mq'),
    ('repo-temp', 'org/temp', '1', 'acc-mq')`;

  await sql`
    INSERT INTO merge_queue_configs (
      repository_id, base_branch, enabled, validation_mode, merge_method, timeout_minutes,
      reverify_workflow, reverify_workflow_inputs, paused, paused_reason
    ) VALUES
      ('repo-mode-b', 'main', TRUE, 'pr_checks_reverify', 'squash', 30, 'ci.yml', '{"env":"ci"}'::jsonb, FALSE, NULL),
      ('repo-mode-b-off', 'main', FALSE, 'pr_checks_reverify', 'squash', 30, 'ci.yml', '{"env":"ci"}'::jsonb, FALSE, NULL),
      ('repo-temp', 'main', TRUE, 'temp_branch', 'rebase', 45, NULL, '{}'::jsonb, FALSE, NULL)
  `;

  assert.deepEqual((await migrate(sql, upTo, () => {})).applied, [target.file]);

  const rows = Object.fromEntries(
    (await sql`
      SELECT repository_id, enabled, validation_mode, build_concurrency, reverify_workflow, reverify_workflow_inputs, paused, paused_reason
      FROM merge_queue_configs ORDER BY repository_id
    `).map(r => [r.repository_id, r]),
  );

  assert.equal(rows['repo-mode-b'].enabled, false, 'legacy enabled Mode B config must be disabled during migration');
  assert.equal(rows['repo-mode-b'].paused, true, 'legacy enabled Mode B config must be paused during migration');
  assert.match(String(rows['repo-mode-b'].paused_reason || ''), /launchpad-queue\/\*\*/);
  assert.equal(rows['repo-mode-b'].validation_mode, 'temp_branch');
  assert.equal(rows['repo-mode-b'].build_concurrency, 5);
  assert.equal(rows['repo-mode-b'].reverify_workflow, null);
  assert.deepEqual(rows['repo-mode-b'].reverify_workflow_inputs, {});

  assert.equal(rows['repo-mode-b-off'].enabled, false);
  assert.equal(rows['repo-mode-b-off'].paused, false, 'already-disabled Mode B config stays unpaused');
  assert.equal(rows['repo-mode-b-off'].validation_mode, 'temp_branch');
  assert.equal(rows['repo-mode-b-off'].reverify_workflow, null);

  assert.equal(rows['repo-temp'].enabled, true, 'existing temp_branch config stays enabled');
  assert.equal(rows['repo-temp'].paused, false, 'existing temp_branch config stays unpaused');
  assert.equal(rows['repo-temp'].build_concurrency, 5);
});
