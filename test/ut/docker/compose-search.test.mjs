import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

// The bundled SearXNG (#1533): only bot reaches it, nothing is published, it runs locked down, and a release pulls it.
const compose = parse(readFileSync('docker/compose.yaml', 'utf8'));
const { bot, searxng } = compose.services;

test('searxng is a pinned, unpublished service on its own network shared only with bot', () => {
  assert.ok(searxng, 'docker/compose.yaml defines searxng');
  assert.match(searxng.image, /^ghcr\.io\/thinkflowlab\/mirror\/searxng:\d{4}\.\d{1,2}\.\d{1,2}-[0-9a-f]{7,}@sha256:[0-9a-f]{64}$/, 'a fixed release tag and digest from the GHCR mirror, never latest');
  assert.equal(searxng.ports, undefined); assert.equal(searxng.expose, undefined);
  assert.deepEqual(searxng.networks, ['search']);
  // A bridge network (not internal): SearXNG queries the search engines itself.
  assert.deepEqual(compose.networks.search, { driver: 'bridge' });
  assert.deepEqual(bot.networks, ['control', 'search', 'webread', 'database']);
  for (const [name, service] of Object.entries(compose.services)) {
    if (name !== 'bot' && name !== 'searxng') assert.ok(!JSON.stringify(service.networks ?? []).includes('search'), name + ' stays off the search network');
  }
  // bot starts without it; web_search then answers with a tool error.
  assert.equal(bot.depends_on.searxng, undefined);
  assert.equal(bot.environment.BOT_SEARXNG_URL, '${BOT_SEARXNG_URL-http://searxng:8080}');
});

test('searxng runs unprivileged on a read-only root with resource limits and a health check', () => {
  assert.equal(searxng.user, '977:977');
  assert.equal(searxng.read_only, true);
  assert.deepEqual(searxng.cap_drop, ['ALL']);
  assert.deepEqual(searxng.security_opt, ['no-new-privileges:true']);
  assert.ok(searxng.mem_limit && searxng.cpus && searxng.pids_limit);
  for (const path of ['/etc/searxng', '/var/cache/searxng', '/tmp']) assert.ok(searxng.tmpfs.some(entry => entry.startsWith(path + ':')), path + ' is a tmpfs');
  assert.match(searxng.healthcheck.test.join(' '), /\/healthz/);
  // The settings reach the tmpfs at start, and the secret key is drawn there: nothing sensitive is in the file.
  assert.match(searxng.entrypoint.join(' '), /SEARXNG_BOT_SETTINGS.*> \/etc\/searxng\/settings\.yml/);
  assert.match(searxng.entrypoint.join(' '), /SEARXNG_SECRET=\$\$\(od -An -N32 -tx1 \/dev\/urandom/);
});

test('the SearXNG settings answer JSON to an internal caller and keep a fixed engine set', () => {
  const settings = parse(searxng.environment.SEARXNG_BOT_SETTINGS);
  assert.ok(settings.search.formats.includes('json'));
  assert.equal(settings.server.limiter, false);
  assert.equal(settings.server.public_instance, false);
  assert.equal(settings.server.image_proxy, false);
  assert.equal(settings.server.secret_key, undefined);
  const engines = settings.use_default_settings.engines.keep_only;
  for (const name of ['github', 'stackoverflow', '360search', 'bing']) assert.ok(engines.includes(name), name);
  // Every engine switched on below is one that is kept.
  for (const engine of settings.engines) assert.ok(engines.includes(engine.name), engine.name);
});

test('a release pulls every image of compose.yaml, searxng included', () => {
  const release = readFileSync('.github/workflows/release.yml', 'utf8');
  assert.match(release, /timeout -k 30s 15m docker compose pull\s*\n/, 'the pull is not limited to a list of services');
  assert.match(release, /docker compose up -d/);
  assert.doesNotMatch(release, /docker compose up [^\n]*--force-recreate/);
});
