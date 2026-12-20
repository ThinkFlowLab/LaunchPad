import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

// The bundled page reader (crawl4ai, web_read): only bot reaches it, nothing is published, it runs locked down, and it
// authenticates bot with a token the deployment draws itself.
const compose = parse(readFileSync('docker/compose.yaml', 'utf8'));
const { bot, crawl4ai } = compose.services;
const keyInit = compose.services['key-init'];
const mounts = service => (service.volumes ?? []).filter(volume => volume.startsWith('web-read-keys:'));

test('crawl4ai is a pinned, unpublished service on its own network shared only with bot', () => {
  assert.ok(crawl4ai, 'docker/compose.yaml defines crawl4ai');
  assert.match(crawl4ai.image, /^ghcr\.io\/thinkflowlab\/mirror\/crawl4ai:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/, 'a fixed release tag and digest from the GHCR mirror, never latest');
  assert.equal(crawl4ai.ports, undefined); assert.equal(crawl4ai.expose, undefined);
  assert.deepEqual(crawl4ai.networks, ['webread']);
  // A bridge network (not internal): the reader's browser loads the pages itself.
  assert.deepEqual(compose.networks.webread, { driver: 'bridge' });
  assert.ok(bot.networks.includes('webread'));
  for (const [name, service] of Object.entries(compose.services)) {
    if (name !== 'bot' && name !== 'crawl4ai') assert.ok(!JSON.stringify(service.networks ?? []).includes('webread'), name + ' stays off the webread network');
  }
  // bot starts without it; web_read then answers with a tool error. Empty BOT_CRAWL4AI_URL turns reading off.
  assert.equal(bot.depends_on.crawl4ai, undefined);
  assert.equal(bot.environment.BOT_CRAWL4AI_URL, '${BOT_CRAWL4AI_URL-http://crawl4ai:11235}');
});

test('crawl4ai runs unprivileged on a read-only root with resource limits and a health check', () => {
  assert.equal(crawl4ai.user, '999:999');
  assert.equal(crawl4ai.read_only, true);
  assert.deepEqual(crawl4ai.cap_drop, ['ALL']);
  assert.deepEqual(crawl4ai.security_opt, ['no-new-privileges:true']);
  assert.ok(crawl4ai.mem_limit && crawl4ai.cpus && crawl4ai.pids_limit && crawl4ai.shm_size);
  assert.equal(crawl4ai.init, true);
  for (const path of ['/tmp', '/var/lib/redis', '/var/lib/crawl4ai', '/home/appuser/.crawl4ai', '/home/appuser/.config'])
    assert.ok(crawl4ai.tmpfs.some(entry => entry.startsWith(path + ':')), path + ' is a tmpfs');
  // The browsers live in ~/.cache/ms-playwright: a tmpfs over the whole home would hide them.
  assert.ok(!crawl4ai.tmpfs.some(entry => /^\/home\/appuser(?:\/\.cache)?:/.test(entry)));
  assert.match(crawl4ai.healthcheck.test.join(' '), /\/health/);
  // Hooks, JavaScript execution and internal addresses stay off (their defaults); no escape hatch is set.
  for (const name of ['CRAWL4AI_HOOKS_ENABLED', 'CRAWL4AI_EXECUTE_JS_ENABLED', 'CRAWL4AI_ALLOW_INTERNAL_URLS', 'CRAWL4AI_ALLOW_INSECURE_TLS', 'CRAWL4AI_API_TOKEN'])
    assert.equal(crawl4ai.environment?.[name], undefined, name);
});

test('the reader token is drawn by key-init and shared read-only with bot and crawl4ai alone', () => {
  assert.equal(keyInit.environment.BOT_CRAWL4AI_TOKEN_FILE, '/web-read/api_token');
  assert.deepEqual(mounts(keyInit), ['web-read-keys:/web-read']);
  assert.deepEqual(mounts(bot), ['web-read-keys:/web-read:ro']);
  assert.equal(bot.environment.BOT_CRAWL4AI_TOKEN_FILE, '/web-read/api_token');
  // crawl4ai's entrypoint reads /run/secrets/api_token; without a token it would listen on its own loopback only.
  assert.deepEqual(mounts(crawl4ai), ['web-read-keys:/run/secrets:ro']);
  assert.equal(crawl4ai.depends_on['key-init'].condition, 'service_completed_successfully');
  for (const [name, service] of Object.entries(compose.services))
    if (!['key-init', 'bot', 'crawl4ai'].includes(name)) assert.deepEqual(mounts(service), [], name + ' does not mount the reader token');
  assert.ok(Object.hasOwn(compose.volumes, 'web-read-keys'));
  // The volume takes its owner from the control-plane image's /web-read on first use.
  assert.match(readFileSync('docker/control-plane.Dockerfile', 'utf8'), /mkdir -p [^\n]*\/web-read[\s\S]*chown bot:bot [^\n]*\/web-read[\s\S]*chmod 755 [^\n]*\/web-read/);
});

test('key-init draws a text token once, readable by the reader\'s own user, and keeps one an operator wrote', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keygen-reader-')), file = join(dir, 'web-read', 'api_token');
  try {
    const run = () => execFileSync(process.execPath, ['dist/keygen.js', join(dir, 'keys', 'master.key')],
      { env: { ...process.env, BOT_TOOL_RESULTS_DIR: '', BOT_CRAWL4AI_TOKEN_FILE: file }, stdio: 'pipe' });
    run();
    const token = readFileSync(file, 'utf8');
    assert.match(token, /^[0-9a-f]{64}\n$/);
    assert.equal(statSync(file).mode & 0o777, 0o644);
    assert.equal(statSync(join(dir, 'web-read')).mode & 0o777, 0o755);
    // The master key keeps its own private mode.
    assert.equal(statSync(join(dir, 'keys', 'master.key')).mode & 0o777, 0o600);
    run(); assert.equal(readFileSync(file, 'utf8'), token);
    writeFileSync(file, 'operator-chosen-token\n'); run();
    assert.equal(readFileSync(file, 'utf8'), 'operator-chosen-token\n');
    writeFileSync(file, '  \n');
    assert.throws(run, /empty reader token file/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
