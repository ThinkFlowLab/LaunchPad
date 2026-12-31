import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

// PostgreSQL in the bundled deployment: only its clients reach it, nothing is published, it runs locked down, and each
// login's password volume is mounted only where that login is used.
const compose = parse(readFileSync('docker/compose.yaml', 'utf8'));
const { postgres, 'db-init': init, 'key-init': keyInit, bot, manager } = compose.services;
const mounts = service => (service.volumes ?? []).map(volume => volume.split(':')[0]);

test('postgres is a pinned, unpublished, locked-down service on an internal network shared only with its clients', () => {
  assert.match(postgres.image, /^ghcr\.io\/thinkflowlab\/mirror\/postgres:\d+\.\d+-alpine@sha256:[0-9a-f]{64}$/, 'a fixed minor version and digest from the GHCR mirror, never latest');
  assert.equal(postgres.ports, undefined); assert.equal(postgres.expose, undefined);
  assert.deepEqual(postgres.networks, ['database']);
  assert.deepEqual(compose.networks.database, { driver: 'bridge', internal: true });
  const onDatabase = Object.entries(compose.services).filter(([, service]) => JSON.stringify(service.networks ?? []).includes('database')).map(([name]) => name).sort();
  assert.deepEqual(onDatabase, ['bot', 'db-init', 'manager', 'postgres']);
  assert.equal(postgres.user, '70:70');
  assert.equal(postgres.read_only, true);
  assert.deepEqual(postgres.cap_drop, ['ALL']);
  assert.ok(postgres.command.includes('shared_preload_libraries=pg_stat_statements'));
  assert.equal(postgres.shm_size, '${BOT_POSTGRES_SHM_SIZE:-1g}');
  assert.ok(postgres.command.includes('max_wal_size=${BOT_POSTGRES_MAX_WAL_SIZE:-4GB}'));
  assert.ok(postgres.command.includes('random_page_cost=${BOT_POSTGRES_RANDOM_PAGE_COST:-4.0}'));
});

test('key-init writes the three passwords and each volume reaches only the containers that log in with it', () => {
  assert.deepEqual([keyInit.environment.POSTGRES_PASSWORD_FILE, keyInit.environment.BOT_DATABASE_PASSWORD_FILE, keyInit.environment.MANAGER_DATABASE_PASSWORD_FILE],
    ['/database-keys/postgres/password', '/database-keys/bot/password', '/database-keys/manager/password']);
  const holders = name => Object.entries(compose.services).filter(([, service]) => mounts(service).includes(name)).map(([service]) => service).sort();
  assert.deepEqual(holders('database-keys-postgres'), ['db-init', 'key-init', 'postgres']);
  assert.deepEqual(holders('database-keys-bot'), ['bot', 'db-init', 'key-init']);
  assert.deepEqual(holders('database-keys-manager'), ['db-init', 'key-init', 'manager']);
  assert.equal(bot.environment.BOT_DATABASE_URL, 'postgres://bot@postgres:5432/bot');
  assert.equal(bot.environment.BOT_DATABASE_POOL_MAX, '${BOT_DATABASE_POOL_MAX:-32}');
  assert.equal(manager.environment.MANAGER_DATABASE_URL, 'postgres://bot_manager@postgres:5432/bot_manager');
  assert.equal(manager.environment.MANAGER_DATABASE_POOL_MAX, '${MANAGER_DATABASE_POOL_MAX:-20}');
  for (const service of [bot, manager]) assert.equal(service.depends_on['db-init'].condition, 'service_completed_successfully');
  assert.equal(init.depends_on.postgres.condition, 'service_healthy');
  assert.deepEqual(compose.services['db-init'].command, ['node', 'dist/db-init.js']);
});

test('bot control-plane sets glibc malloc arena limit, configurable Node.js heap limit, and approval gate bounds', () => {
  assert.equal(bot.environment.MALLOC_ARENA_MAX, '2');
  assert.equal(bot.environment.NODE_OPTIONS, '${BOT_NODE_OPTIONS:---max-old-space-size=4096}');
  assert.equal(bot.environment.BOT_APPROVAL_GATE_MAX_CONCURRENCY, '${BOT_APPROVAL_GATE_MAX_CONCURRENCY:-4}');
  assert.equal(bot.environment.BOT_APPROVAL_GATE_MAX_QUEUE, '${BOT_APPROVAL_GATE_MAX_QUEUE:-128}');
  assert.equal(bot.environment.BOT_CI_DELIVERY_PAYLOAD_DAYS, '${BOT_CI_DELIVERY_PAYLOAD_DAYS:-3}');
  assert.equal(bot.environment.BOT_CI_DELIVERY_RETENTION_DAYS, '${BOT_CI_DELIVERY_RETENTION_DAYS:-7}');
  assert.equal(bot.environment.BOT_WEBHOOK_RECOVERY_ENABLED, '${BOT_WEBHOOK_RECOVERY_ENABLED:-1}');
  assert.equal(bot.environment.BOT_WEBHOOK_RECOVERY_STARTUP_DELAY_MS, '${BOT_WEBHOOK_RECOVERY_STARTUP_DELAY_MS:-15000}');
  assert.equal(bot.environment.BOT_WEBHOOK_RECOVERY_INTERVAL_MS, '${BOT_WEBHOOK_RECOVERY_INTERVAL_MS:-600000}');
  assert.equal(bot.environment.BOT_WEBHOOK_RECOVERY_LOOKBACK_MS, '${BOT_WEBHOOK_RECOVERY_LOOKBACK_MS:-3600000}');
  assert.equal(bot.environment.BOT_WEBHOOK_RECOVERY_MAX_PAGES, '${BOT_WEBHOOK_RECOVERY_MAX_PAGES:-50}');
  assert.equal(bot.environment.BOT_RUNTIME_HEALTH_MEMORY_WATCH_HEAP_PCT, '${BOT_RUNTIME_HEALTH_MEMORY_WATCH_HEAP_PCT:-50}');
  assert.equal(bot.environment.BOT_RUNTIME_HEALTH_MEMORY_WATCH_RSS_MIB, '${BOT_RUNTIME_HEALTH_MEMORY_WATCH_RSS_MIB:-2048}');
  assert.equal(bot.environment.BOT_RUNTIME_HEALTH_MEMORY_DIAG_INTERVAL_MS, '${BOT_RUNTIME_HEALTH_MEMORY_DIAG_INTERVAL_MS:-900000}');
});
