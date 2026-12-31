import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { createWebhookProxy, startWebhookGateway } from '../../../webhook/main.mjs';
import {
  DEFAULT_WEBHOOK_SPOOL_CONFIG,
  encodeSpoolEntry,
  parseSpoolConfigFromEnv,
  WebhookSpool,
} from '../../../webhook/spool.mjs';

const ACCOUNT_ID = 'a'.repeat(48);
const ENDPOINT_ID = 'b'.repeat(48);
const VALID_WEBHOOK_PATH = `/hooks/github/${ACCOUNT_ID}/${ENDPOINT_ID}`;
const WEBHOOK_SECRET = 'edge-spool-test-secret-0123456789';

function signPayload(secret, body) {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

function makeWebhookHeaders(body, {
  deliveryId = 'del-1',
  event = 'issues',
  secret = WEBHOOK_SECRET,
  extra = {},
} = {}) {
  return {
    'content-type': 'application/json; charset=utf-8',
    'x-github-delivery': deliveryId,
    'x-github-event': event,
    'x-hub-signature-256': signPayload(secret, body),
    'x-github-hook-id': '12345',
    'x-github-hook-installation-target-id': '67890',
    'x-github-hook-installation-target-type': 'integration',
    'user-agent': 'GitHub-Hookshot/test',
    ...extra,
  };
}

async function listenServer(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function closeServer(server) {
  return new Promise(resolve => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

async function getUnusedPort() {
  const probe = http.createServer();
  const port = await listenServer(probe);
  await closeServer(probe);
  return port;
}

function sendHttpRequest({ port, method = 'POST', path, headers = {}, body = null, chunked = false }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    const buf = body === null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(body));
    if (buf !== null && !chunked && reqHeaders['content-length'] === undefined) {
      reqHeaders['content-length'] = String(buf.length);
    }
    if (chunked) {
      delete reqHeaders['content-length'];
      reqHeaders['transfer-encoding'] = 'chunked';
    }
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: reqHeaders }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', err => {
      // If server sent 413 with Connection: close before client finished writing a huge chunk, wait for response if available.
      reject(err);
    });
    if (buf === null) {
      req.end();
    } else if (chunked) {
      const half = Math.max(1, Math.floor(buf.length / 2));
      req.write(buf.subarray(0, half));
      req.end(buf.subarray(half));
    } else {
      req.end(buf);
    }
  });
}

async function waitFor(predicate, { timeoutMs = 5_000, intervalMs = 15, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function readStreamBytes(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

test('healthy upstream passes GitHub webhooks straight through (2xx/4xx/500) without writing to spool', async t => {
  const spoolDir = mkdtempSync(join(tmpdir(), 'webhook-spool-direct-'));
  t.after(() => rmSync(spoolDir, { recursive: true, force: true }));

  const received = [];
  let nextResponse = { status: 200, body: { ok: true, accepted: true } };
  const upstream = http.createServer(async (req, res) => {
    const raw = await readStreamBytes(req);
    received.push({ method: req.method, url: req.url, headers: req.headers, raw });
    res.writeHead(nextResponse.status, { 'Content-Type': 'application/json', 'X-Upstream-Echo': 'yes' });
    res.end(JSON.stringify(nextResponse.body));
  });
  const upstreamPort = await listenServer(upstream);
  t.after(() => closeServer(upstream));

  const spool = new WebhookSpool({ spoolDir, upstreamHost: '127.0.0.1', upstreamPort, retryBaseMs: 25, retryMaxMs: 100 });
  assert.equal(spool.start(), true);
  t.after(() => spool.stop());

  const { proxy, closeUpgrades } = createWebhookProxy({ upstreamHost: '127.0.0.1', upstreamPort, spool });
  const proxyPort = await listenServer(proxy);
  t.after(() => { closeUpgrades(); return closeServer(proxy); });

  for (const [idx, spec] of [
    { status: 200, body: { ok: true, record_id: 'r1' } },
    { status: 401, body: { ok: false, error: 'invalid_signature' } },
    { status: 404, body: { ok: false, error: 'unknown_endpoint' } },
    { status: 500, body: { ok: false, error: 'internal_error' } },
  ].entries()) {
    nextResponse = spec;
    const raw = Buffer.from(JSON.stringify({ action: 'opened', seq: idx, text: '中文原文\r\n保留空格  ' }), 'utf8');
    const headers = makeWebhookHeaders(raw, { deliveryId: `direct-${idx}`, event: 'issues' });
    const res = await sendHttpRequest({ port: proxyPort, path: VALID_WEBHOOK_PATH, headers, body: raw });
    assert.equal(res.status, spec.status);
    assert.equal(res.headers['x-upstream-echo'], 'yes');
    assert.deepEqual(JSON.parse(res.body), spec.body);
    assert.equal(received[idx].raw.equals(raw), true);
    assert.equal(received[idx].headers['x-launchpad-edge-replay'], undefined);
  }

  assert.deepEqual(readdirSync(spoolDir), []);
  assert.deepEqual(spool.stats(), {
    enabled: true,
    queued: 0,
    bytes: 0,
    replayed: 0,
    dropped: 0,
    rejected: 0,
    last_error_at: null,
  });
});

test('spools on connection error, 502/503/504, and timeout with 202, then replays strictly FIFO with byte-exact HMAC and allowlisted headers', async t => {
  const spoolDir = mkdtempSync(join(tmpdir(), 'webhook-spool-replay-'));
  t.after(() => rmSync(spoolDir, { recursive: true, force: true }));

  const upstreamPort = await getUnusedPort();
  const spool = new WebhookSpool({
    spoolDir,
    upstreamHost: '127.0.0.1',
    upstreamPort,
    retryBaseMs: 30,
    retryMaxMs: 120,
    replayTimeoutMs: 200,
  });
  assert.equal(spool.start(), true);
  t.after(() => spool.stop());

  const { proxy, closeUpgrades } = createWebhookProxy({
    upstreamHost: '127.0.0.1',
    upstreamPort,
    spool,
    upstreamTimeoutMs: 150,
  });
  const proxyPort = await listenServer(proxy);
  t.after(() => { closeUpgrades(); return closeServer(proxy); });

  const sentBodies = [];
  const sendOne = async (deliveryId, payloadObj) => {
    // Include raw whitespace & multi-byte UTF-8 so any JSON re-serialization would break HMAC verification.
    const raw = Buffer.from(`{  "id": "${deliveryId}",\n  "note": "中文签名校验-${payloadObj.tag}"  }`, 'utf8');
    sentBodies.push({ deliveryId, raw });
    const headers = makeWebhookHeaders(raw, {
      deliveryId,
      event: 'pull_request',
      extra: {
        authorization: 'Bearer should-never-be-spooled',
        cookie: 'session=should-never-be-spooled',
        'x-forwarded-for': '203.0.113.9',
      },
    });
    return sendHttpRequest({ port: proxyPort, path: VALID_WEBHOOK_PATH, headers, body: raw });
  };

  // 1. Upstream down (ECONNREFUSED): two deliveries buffered -> 202 Accepted.
  const r1 = await sendOne('fifo-1', { tag: 'connrefused-1' });
  const r2 = await sendOne('fifo-2', { tag: 'connrefused-2' });
  assert.equal(r1.status, 202);
  assert.deepEqual(JSON.parse(r1.body), { ok: true, buffered: true, delivery_id: 'fifo-1' });
  assert.equal(r2.status, 202);
  assert.deepEqual(JSON.parse(r2.body), { ok: true, buffered: true, delivery_id: 'fifo-2' });

  const filesBeforeRecovery = readdirSync(spoolDir);
  assert.equal(filesBeforeRecovery.length, 2);
  assert.ok(filesBeforeRecovery.every(name => name.endsWith('.wh')));
  assert.equal(statSync(join(spoolDir, filesBeforeRecovery[0])).mode & 0o777, 0o600);

  // 2. Start upstream returning transient 502, 503, 504, and slow timeout before switching to healthy 200.
  let mode = '502';
  const replayed = [];
  const upstream = http.createServer(async (req, res) => {
    const raw = await readStreamBytes(req);
    if (req.headers['x-launchpad-edge-replay'] === '1') {
      if (mode !== 'healthy') {
        res.writeHead(503);
        res.end('restarting');
        return;
      }
      const sig = req.headers['x-hub-signature-256'];
      assert.equal(sig, signPayload(WEBHOOK_SECRET, raw), 'HMAC signature must verify byte-for-byte after spool replay');
      replayed.push({
        url: req.url,
        deliveryId: req.headers['x-github-delivery'],
        headers: req.headers,
        raw,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (mode === '502' || mode === '503' || mode === '504') {
      res.writeHead(Number(mode));
      res.end('transient');
      return;
    }
    if (mode === 'timeout') {
      // Hold open longer than upstreamTimeoutMs (150ms) without sending headers.
      setTimeout(() => { if (!res.destroyed) { res.writeHead(200); res.end(); } }, 500).unref();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, direct: true }));
  });
  upstream.listen(upstreamPort, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => closeServer(upstream));

  mode = '502';
  assert.equal((await sendOne('fifo-3', { tag: 'http-502' })).status, 202);
  mode = '503';
  assert.equal((await sendOne('fifo-4', { tag: 'http-503' })).status, 202);
  mode = '504';
  assert.equal((await sendOne('fifo-5', { tag: 'http-504' })).status, 202);
  mode = 'timeout';
  assert.equal((await sendOne('fifo-6', { tag: 'upstream-timeout' })).status, 202);

  assert.equal(spool.stats().queued, 6);
  assert.ok(spool.stats().bytes > 0);

  // 3. Switch upstream to healthy -> all 6 items must replay strictly FIFO and delete from disk.
  mode = 'healthy';
  await waitFor(() => replayed.length === 6 && spool.stats().queued === 0, { label: 'all 6 spooled items replayed' });

  assert.deepEqual(replayed.map(item => item.deliveryId), ['fifo-1', 'fifo-2', 'fifo-3', 'fifo-4', 'fifo-5', 'fifo-6']);
  for (let i = 0; i < sentBodies.length; i++) {
    assert.equal(replayed[i].url, VALID_WEBHOOK_PATH);
    assert.equal(replayed[i].raw.equals(sentBodies[i].raw), true);
    assert.equal(replayed[i].headers['x-launchpad-edge-replay'], '1');
    assert.equal(replayed[i].headers['x-github-event'], 'pull_request');
    assert.equal(replayed[i].headers['x-github-hook-id'], '12345');
    assert.equal(replayed[i].headers['x-github-hook-installation-target-id'], '67890');
    assert.equal(replayed[i].headers['x-github-hook-installation-target-type'], 'integration');
    assert.equal(replayed[i].headers['user-agent'], 'GitHub-Hookshot/test');
    assert.equal(replayed[i].headers.authorization, undefined);
    assert.equal(replayed[i].headers.cookie, undefined);
    assert.equal(replayed[i].headers['x-forwarded-for'], undefined);
  }
  assert.deepEqual(readdirSync(spoolDir), []);
  assert.equal(spool.stats().replayed, 6);
  assert.equal(spool.stats().dropped, 0);
  assert.equal(spool.stats().bytes, 0);
});

test('a successful direct forward wakes a backed-off spool immediately', async t => {
  const spoolDir = mkdtempSync(join(tmpdir(), 'webhook-spool-wake-'));
  t.after(() => rmSync(spoolDir, { recursive: true, force: true }));

  const upstreamPort = await getUnusedPort();
  const spool = new WebhookSpool({
    spoolDir,
    upstreamHost: '127.0.0.1',
    upstreamPort,
    retryBaseMs: 30_000,
    retryMaxMs: 30_000,
  });
  spool.start();
  t.after(() => spool.stop());

  const { proxy, closeUpgrades } = createWebhookProxy({ upstreamHost: '127.0.0.1', upstreamPort, spool });
  const proxyPort = await listenServer(proxy);
  t.after(() => { closeUpgrades(); return closeServer(proxy); });

  const bufferedBody = Buffer.from('{"buffered":true}');
  const res1 = await sendHttpRequest({
    port: proxyPort,
    path: VALID_WEBHOOK_PATH,
    headers: makeWebhookHeaders(bufferedBody, { deliveryId: 'wake-buffered' }),
    body: bufferedBody,
  });
  assert.equal(res1.status, 202);
  await waitFor(() => spool.backoffAttempts >= 1, { label: 'initial replay backoff scheduled' });

  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    await readStreamBytes(req);
    seen.push({ id: req.headers['x-github-delivery'], replay: req.headers['x-launchpad-edge-replay'] === '1' });
    res.writeHead(200);
    res.end('{"ok":true}');
  });
  upstream.listen(upstreamPort, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => closeServer(upstream));

  const liveBody = Buffer.from('{"live":true}');
  const res2 = await sendHttpRequest({
    port: proxyPort,
    path: VALID_WEBHOOK_PATH,
    headers: makeWebhookHeaders(liveBody, { deliveryId: 'wake-live' }),
    body: liveBody,
  });
  assert.equal(res2.status, 200);

  await waitFor(() => spool.stats().queued === 0 && spool.stats().replayed === 1, { timeoutMs: 2_000, label: 'immediate wake replay' });
  assert.ok(seen.some(item => item.id === 'wake-buffered' && item.replay));
});

test('terminal 4xx deletes spooled items immediately while 5xx retains and backs off exponentially', async t => {
  const spoolDir = mkdtempSync(join(tmpdir(), 'webhook-spool-status-'));
  t.after(() => rmSync(spoolDir, { recursive: true, force: true }));

  const terminalStatuses = [400, 401, 403, 404, 413, 422];
  const attempts = new Map();
  const retryDelays = [];
  let retryCountFor5xx = 0;

  const upstream = http.createServer(async (req, res) => {
    await readStreamBytes(req);
    const id = String(req.headers['x-github-delivery'] || '');
    const count = (attempts.get(id) || 0) + 1;
    attempts.set(id, count);
    if (id.startsWith('term-')) {
      res.writeHead(Number(id.slice('term-'.length)));
      res.end('terminal');
      return;
    }
    if (id === 'retry-5xx') {
      retryCountFor5xx += 1;
      if (retryCountFor5xx <= 2) {
        res.writeHead(retryCountFor5xx === 1 ? 500 : 503);
        res.end('try again');
        return;
      }
      res.writeHead(200);
      res.end('ok');
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });
  const upstreamPort = await listenServer(upstream);
  t.after(() => closeServer(upstream));

  const spool = new WebhookSpool({
    spoolDir,
    upstreamHost: '127.0.0.1',
    upstreamPort,
    retryBaseMs: 20,
    retryMaxMs: 35,
    logger: { warn() {}, error() {} },
    setTimeoutImpl(fn, ms) {
      if (ms > 0) retryDelays.push(ms);
      return setTimeout(fn, ms);
    },
  });
  spool.start();
  t.after(() => spool.stop());

  for (const status of terminalStatuses) {
    const body = Buffer.from(JSON.stringify({ status }));
    const res = await spool.enqueue({
      path: VALID_WEBHOOK_PATH,
      headers: makeWebhookHeaders(body, { deliveryId: `term-${status}` }),
      deliveryId: `term-${status}`,
      event: 'issues',
      body,
    });
    assert.equal(res.ok, true);
  }
  const retryBody = Buffer.from('{"retry":true}');
  assert.equal((await spool.enqueue({
    path: VALID_WEBHOOK_PATH,
    headers: makeWebhookHeaders(retryBody, { deliveryId: 'retry-5xx' }),
    deliveryId: 'retry-5xx',
    event: 'issues',
    body: retryBody,
  })).ok, true);

  await waitFor(() => spool.stats().queued === 0, { label: 'all 4xx dropped and 5xx retried to 200' });

  for (const status of terminalStatuses) {
    assert.equal(attempts.get(`term-${status}`), 1, `HTTP ${status} must not be retried`);
  }
  assert.equal(attempts.get('retry-5xx'), 3, '5xx delivery must be retried until 200');
  // Exponential backoff: attempt 1 -> 20ms, attempt 2 -> min(35, 40) = 35ms (capped).
  assert.deepEqual(retryDelays.filter(ms => ms <= 35), [20, 35]);
  assert.equal(spool.stats().replayed, 1);
  assert.equal(spool.stats().dropped, terminalStatuses.length);
  assert.ok(spool.stats().last_error_at !== null);
  assert.deepEqual(readdirSync(spoolDir), []);
});

test('restart recovers spooled items from disk, cleans .tmp remnants, expires old entries, and drops corrupt files', async t => {
  const spoolDir = mkdtempSync(join(tmpdir(), 'webhook-spool-restart-'));
  t.after(() => rmSync(spoolDir, { recursive: true, force: true }));

  let fakeNow = 1_700_000_100_000;
  const deadPort = await getUnusedPort();

  // Phase 1: write two deliveries with instance #1 while upstream is unreachable, then stop instance #1.
  const spool1 = new WebhookSpool({
    spoolDir,
    upstreamHost: '127.0.0.1',
    upstreamPort: deadPort,
    retryBaseMs: 60_000,
    now: () => fakeNow,
  });
  spool1.start();
  const body1 = Buffer.from('{"order":1}');
  const body2 = Buffer.from('{"order":2}');
  await spool1.enqueue({ path: VALID_WEBHOOK_PATH, headers: makeWebhookHeaders(body1, { deliveryId: 'recover-1' }), deliveryId: 'recover-1', event: 'issues', body: body1 });
  fakeNow += 5;
  await spool1.enqueue({ path: VALID_WEBHOOK_PATH, headers: makeWebhookHeaders(body2, { deliveryId: 'recover-2' }), deliveryId: 'recover-2', event: 'issues', body: body2 });
  spool1.stop();

  // Plant: (a) leftover .tmp file, (b) corrupt .wh file sorted first, (c) expired .wh file sorted second.
  writeFileSync(join(spoolDir, '.tmp-12345-000000001-deadbeef'), 'partial');
  writeFileSync(join(spoolDir, '0001700000000001-000000001-aaaaaaaa.wh'), 'not-a-valid-spool-envelope');

  const expiredAt = fakeNow - 10_000;
  const expiredBody = Buffer.from('{"expired":true}');
  const expiredEncoded = encodeSpoolEntry({
    v: 1,
    createdAt: expiredAt,
    path: VALID_WEBHOOK_PATH,
    deliveryId: 'expired-old',
    event: 'issues',
    headers: makeWebhookHeaders(expiredBody, { deliveryId: 'expired-old' }),
    bodyBytes: expiredBody.length,
  }, expiredBody);
  writeFileSync(
    join(spoolDir, `${String(expiredAt).padStart(16, '0')}-000000001-bbbbbbbb.wh`),
    Buffer.concat([expiredEncoded.headerBuf, expiredBody]),
  );

  // Phase 2: start instance #2 against a healthy upstream with maxAgeMs = 5000.
  const replayed = [];
  const upstream = http.createServer(async (req, res) => {
    const raw = await readStreamBytes(req);
    replayed.push({ id: req.headers['x-github-delivery'], raw: raw.toString('utf8') });
    res.writeHead(200);
    res.end('ok');
  });
  const upstreamPort = await listenServer(upstream);
  t.after(() => closeServer(upstream));

  const spool2 = new WebhookSpool({
    spoolDir,
    upstreamHost: '127.0.0.1',
    upstreamPort,
    maxAgeMs: 5_000,
    retryBaseMs: 20,
    now: () => fakeNow,
    logger: { warn() {}, error() {} },
  });
  assert.equal(spool2.start(), true);
  t.after(() => spool2.stop());

  await waitFor(() => spool2.stats().queued === 0 && replayed.length === 2, { label: 'restart recovery replay' });

  assert.deepEqual(replayed, [
    { id: 'recover-1', raw: '{"order":1}' },
    { id: 'recover-2', raw: '{"order":2}' },
  ]);
  assert.equal(spool2.stats().replayed, 2);
  assert.equal(spool2.stats().dropped, 2, 'corrupt file and expired entry both dropped');
  assert.deepEqual(readdirSync(spoolDir), [], 'leftover .tmp and all processed .wh files removed');
});

test('rejects >maxPayloadBytes with 413 without spooling, and fails closed with 503 when spool is disabled or limits are exceeded', async t => {
  const deadPort = await getUnusedPort();

  // 1. Disabled spool: transient upstream failure returns 503 fail-closed; oversized returns 413.
  const { proxy: noSpoolProxy, closeUpgrades: closeNoSpool } = createWebhookProxy({
    upstreamHost: '127.0.0.1',
    upstreamPort: deadPort,
    spool: null,
    maxPayloadBytes: 256,
  });
  const noSpoolPort = await listenServer(noSpoolProxy);
  t.after(() => { closeNoSpool(); return closeServer(noSpoolProxy); });

  const smallBody = Buffer.from('{"ok":true}');
  const disabledRes = await sendHttpRequest({
    port: noSpoolPort,
    path: VALID_WEBHOOK_PATH,
    headers: makeWebhookHeaders(smallBody, { deliveryId: 'no-spool-1' }),
    body: smallBody,
  });
  assert.equal(disabledRes.status, 503);
  assert.equal(JSON.parse(disabledRes.body).error, 'spool_unavailable');

  // Oversized with Content-Length -> 413.
  const oversized = Buffer.alloc(300, 'x');
  const overClRes = await sendHttpRequest({
    port: noSpoolPort,
    path: VALID_WEBHOOK_PATH,
    headers: makeWebhookHeaders(oversized, { deliveryId: 'over-cl' }),
    body: oversized,
  });
  assert.equal(overClRes.status, 413);
  assert.equal(JSON.parse(overClRes.body).error, 'payload_too_large');

  // Oversized with chunked transfer encoding (no Content-Length) -> 413.
  const overChunkedRes = await sendHttpRequest({
    port: noSpoolPort,
    path: VALID_WEBHOOK_PATH,
    headers: makeWebhookHeaders(oversized, { deliveryId: 'over-chunked' }),
    body: oversized,
    chunked: true,
  });
  assert.equal(overChunkedRes.status, 413);
  assert.equal(JSON.parse(overChunkedRes.body).error, 'payload_too_large');

  // Default 2 MiB payload cap rejects > 2 MiB cleanly with 413.
  const { proxy: defaultLimitProxy, closeUpgrades: closeDefaultLimit } = createWebhookProxy({
    upstreamHost: '127.0.0.1',
    upstreamPort: deadPort,
    spool: null,
  });
  const defaultLimitPort = await listenServer(defaultLimitProxy);
  t.after(() => { closeDefaultLimit(); return closeServer(defaultLimitProxy); });
  const over2MiB = Buffer.alloc(DEFAULT_WEBHOOK_SPOOL_CONFIG.maxPayloadBytes + 64, 'z');
  const over2MiBRes = await sendHttpRequest({
    port: defaultLimitPort,
    path: VALID_WEBHOOK_PATH,
    headers: makeWebhookHeaders(over2MiB, { deliveryId: 'over-2mib' }),
    body: over2MiB,
  });
  assert.equal(over2MiBRes.status, 413);
  assert.equal(JSON.parse(over2MiBRes.body).error, 'payload_too_large');

  // 2. maxItems limit (including concurrent burst).
  const itemsDir = mkdtempSync(join(tmpdir(), 'webhook-spool-items-'));
  t.after(() => rmSync(itemsDir, { recursive: true, force: true }));
  const itemsSpool = new WebhookSpool({
    spoolDir: itemsDir,
    upstreamHost: '127.0.0.1',
    upstreamPort: deadPort,
    maxItems: 2,
    retryBaseMs: 60_000,
  });
  itemsSpool.start();
  t.after(() => itemsSpool.stop());
  const { proxy: itemsProxy, closeUpgrades: closeItems } = createWebhookProxy({
    upstreamHost: '127.0.0.1',
    upstreamPort: deadPort,
    spool: itemsSpool,
  });
  const itemsPort = await listenServer(itemsProxy);
  t.after(() => { closeItems(); return closeServer(itemsProxy); });

  const burst = await Promise.all([1, 2, 3, 4].map(n => {
    const body = Buffer.from(JSON.stringify({ n }));
    return sendHttpRequest({
      port: itemsPort,
      path: VALID_WEBHOOK_PATH,
      headers: makeWebhookHeaders(body, { deliveryId: `burst-${n}` }),
      body,
    });
  }));
  assert.equal(burst.filter(r => r.status === 202).length, 2);
  assert.equal(burst.filter(r => r.status === 503).length, 2);
  assert.equal(readdirSync(itemsDir).filter(f => f.endsWith('.wh')).length, 2);

  // 3. maxBytes limit.
  const bytesDir = mkdtempSync(join(tmpdir(), 'webhook-spool-bytes-'));
  t.after(() => rmSync(bytesDir, { recursive: true, force: true }));
  const bytesSpool = new WebhookSpool({
    spoolDir: bytesDir,
    upstreamHost: '127.0.0.1',
    upstreamPort: deadPort,
    maxBytes: 900,
    retryBaseMs: 60_000,
  });
  bytesSpool.start();
  t.after(() => bytesSpool.stop());
  const { proxy: bytesProxy, closeUpgrades: closeBytes } = createWebhookProxy({
    upstreamHost: '127.0.0.1',
    upstreamPort: deadPort,
    spool: bytesSpool,
  });
  const bytesPort = await listenServer(bytesProxy);
  t.after(() => { closeBytes(); return closeServer(bytesProxy); });

  const mediumBody = Buffer.alloc(200, 'a');
  const b1 = await sendHttpRequest({ port: bytesPort, path: VALID_WEBHOOK_PATH, headers: makeWebhookHeaders(mediumBody, { deliveryId: 'b1' }), body: mediumBody });
  assert.equal(b1.status, 202);
  const b2 = await sendHttpRequest({ port: bytesPort, path: VALID_WEBHOOK_PATH, headers: makeWebhookHeaders(mediumBody, { deliveryId: 'b2' }), body: mediumBody });
  assert.equal(b2.status, 503);
  assert.equal(JSON.parse(b2.body).error, 'spool_bytes_limit_exceeded');
  assert.ok(bytesSpool.stats().bytes <= 900);

  // 4. maxPerMinute sliding window rate limit.
  const rateDir = mkdtempSync(join(tmpdir(), 'webhook-spool-rate-'));
  t.after(() => rmSync(rateDir, { recursive: true, force: true }));
  let clock = 1_700_000_000_000;
  const rateSpool = new WebhookSpool({
    spoolDir: rateDir,
    upstreamHost: '127.0.0.1',
    upstreamPort: deadPort,
    maxPerMinute: 2,
    retryBaseMs: 60_000,
    now: () => clock,
  });
  rateSpool.start();
  t.after(() => rateSpool.stop());
  const { proxy: rateProxy, closeUpgrades: closeRate } = createWebhookProxy({
    upstreamHost: '127.0.0.1',
    upstreamPort: deadPort,
    spool: rateSpool,
  });
  const ratePort = await listenServer(rateProxy);
  t.after(() => { closeRate(); return closeServer(rateProxy); });

  assert.equal((await sendHttpRequest({ port: ratePort, path: VALID_WEBHOOK_PATH, headers: makeWebhookHeaders(smallBody, { deliveryId: 'rate-1' }), body: smallBody })).status, 202);
  assert.equal((await sendHttpRequest({ port: ratePort, path: VALID_WEBHOOK_PATH, headers: makeWebhookHeaders(smallBody, { deliveryId: 'rate-2' }), body: smallBody })).status, 202);
  const limited = await sendHttpRequest({ port: ratePort, path: VALID_WEBHOOK_PATH, headers: makeWebhookHeaders(smallBody, { deliveryId: 'rate-3' }), body: smallBody });
  assert.equal(limited.status, 503);
  assert.equal(JSON.parse(limited.body).error, 'spool_rate_limited');

  clock += 60_001;
  const afterWindow = await sendHttpRequest({ port: ratePort, path: VALID_WEBHOOK_PATH, headers: makeWebhookHeaders(smallBody, { deliveryId: 'rate-4' }), body: smallBody });
  assert.equal(afterWindow.status, 202);

  // 5. Disk write failure (read-only spool directory) fails closed with 503.
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const roDir = mkdtempSync(join(tmpdir(), 'webhook-spool-ro-'));
    t.after(() => {
      try { chmodSync(roDir, 0o700); } catch {}
      rmSync(roDir, { recursive: true, force: true });
    });
    const roSpool = new WebhookSpool({ spoolDir: roDir, upstreamHost: '127.0.0.1', upstreamPort: deadPort, retryBaseMs: 60_000 });
    assert.equal(roSpool.start(), true);
    t.after(() => roSpool.stop());
    chmodSync(roDir, 0o500);
    const writeFail = await roSpool.enqueue({
      path: VALID_WEBHOOK_PATH,
      headers: makeWebhookHeaders(smallBody, { deliveryId: 'ro-1' }),
      deliveryId: 'ro-1',
      event: 'issues',
      body: smallBody,
    });
    assert.equal(writeFail.ok, false);
    assert.equal(writeFail.reason, 'spool_write_failed');
  }
});

test('non-GitHub paths and invalid webhook headers never enter the spool', async t => {
  const spoolDir = mkdtempSync(join(tmpdir(), 'webhook-spool-scope-'));
  t.after(() => rmSync(spoolDir, { recursive: true, force: true }));

  const deadPort = await getUnusedPort();
  const spool = new WebhookSpool({ spoolDir, upstreamHost: '127.0.0.1', upstreamPort: deadPort, retryBaseMs: 60_000 });
  spool.start();
  t.after(() => spool.stop());

  const { proxy, closeUpgrades } = createWebhookProxy({ upstreamHost: '127.0.0.1', upstreamPort: deadPort, spool });
  const proxyPort = await listenServer(proxy);
  t.after(() => { closeUpgrades(); return closeServer(proxy); });

  const body = Buffer.from('{"action":"opened"}');
  const validHeaders = makeWebhookHeaders(body, { deliveryId: 'scope-1' });

  const neverSpoolCases = [
    { method: 'GET', path: VALID_WEBHOOK_PATH, headers: validHeaders, body: null },
    { method: 'POST', path: `/hooks/github/${ACCOUNT_ID}/too-short`, headers: validHeaders, body },
    { method: 'POST', path: `${VALID_WEBHOOK_PATH}?extra=1`, headers: validHeaders, body },
    { method: 'POST', path: `/hooks/feishu/${ACCOUNT_ID}`, headers: validHeaders, body },
    { method: 'POST', path: '/api/login', headers: validHeaders, body },
    { method: 'POST', path: VALID_WEBHOOK_PATH, headers: { ...validHeaders, 'x-hub-signature-256': 'sha1=' + 'a'.repeat(40) }, body },
    { method: 'POST', path: VALID_WEBHOOK_PATH, headers: { ...validHeaders, 'x-hub-signature-256': '' }, body },
    { method: 'POST', path: VALID_WEBHOOK_PATH, headers: { ...validHeaders, 'x-github-delivery': '' }, body },
    { method: 'POST', path: VALID_WEBHOOK_PATH, headers: { ...validHeaders, 'x-github-delivery': '   ' }, body },
    { method: 'POST', path: VALID_WEBHOOK_PATH, headers: { ...validHeaders, 'x-github-delivery': 'x'.repeat(201) }, body },
    { method: 'POST', path: VALID_WEBHOOK_PATH, headers: { ...validHeaders, 'x-github-event': 'PullRequest' }, body },
    { method: 'POST', path: VALID_WEBHOOK_PATH, headers: { ...validHeaders, 'x-github-event': 'pull-request' }, body },
  ];

  for (const tc of neverSpoolCases) {
    const res = await sendHttpRequest({ port: proxyPort, method: tc.method, path: tc.path, headers: tc.headers, body: tc.body });
    assert.equal(res.status, 502, `${tc.method} ${tc.path} must bypass spool and return 502 when upstream is down`);
  }
  assert.equal(spool.stats().queued, 0);
  assert.deepEqual(readdirSync(spoolDir), []);
});

test('startWebhookGateway exposes non-sensitive GET /spool metrics and exits cleanly on SIGTERM with active spool', async t => {
  const spoolDir = mkdtempSync(join(tmpdir(), 'webhook-spool-gateway-'));
  t.after(() => rmSync(spoolDir, { recursive: true, force: true }));

  // Upstream hangs on replay so SIGTERM must abort the in-flight replay request promptly.
  let replayHit = Promise.withResolvers();
  const upstream = http.createServer((req, res) => {
    if (req.headers['x-launchpad-edge-replay'] === '1') {
      replayHit.resolve(true);
      // Intentionally keep connection open to verify SIGTERM aborts it cleanly.
      return;
    }
    res.writeHead(503);
    res.end('restarting');
  });
  const upstreamPort = await listenServer(upstream);
  t.after(() => closeServer(upstream));

  const signals = new Map();
  const exitCodes = [];
  const exitDone = Promise.withResolvers();

  const { proxy, metrics, spool } = startWebhookGateway({
    upstreamHost: '127.0.0.1',
    upstreamPort,
    proxyHost: '127.0.0.1',
    proxyPort: 0,
    metricsHost: '127.0.0.1',
    metricsPort: 0,
    env: {
      BOT_WEBHOOK_SPOOL_DIR: spoolDir,
      BOT_WEBHOOK_SPOOL_MAX_BYTES: '1048576',
      BOT_WEBHOOK_SPOOL_MAX_ITEMS: '50',
      BOT_WEBHOOK_SPOOL_MAX_PAYLOAD_BYTES: '65536',
      BOT_WEBHOOK_SPOOL_MAX_PER_MINUTE: '100',
      BOT_WEBHOOK_SPOOL_MAX_AGE_MS: '3600000',
    },
    spoolOptions: { retryBaseMs: 50, replayTimeoutMs: 30_000 },
    processImpl: {
      on(sig, fn) { signals.set(sig, fn); },
      exit(code) { exitCodes.push(code); exitDone.resolve(code); },
    },
  });

  await Promise.all([once(proxy, 'listening'), once(metrics, 'listening')]);
  const proxyPort = proxy.address().port;
  const metricsPort = metrics.address().port;
  t.after(() => {
    spool?.stop();
    proxy.close();
    proxy.closeAllConnections?.();
    metrics.close();
    metrics.closeAllConnections?.();
  });

  // Trigger spooling of one delivery with sensitive-looking payload & headers.
  const secretMarker = 'super-secret-body-marker-9999';
  const body = Buffer.from(JSON.stringify({ secret: secretMarker }));
  const bufRes = await sendHttpRequest({
    port: proxyPort,
    path: VALID_WEBHOOK_PATH,
    headers: makeWebhookHeaders(body, { deliveryId: 'metrics-del-1' }),
    body,
  });
  assert.equal(bufRes.status, 202);

  // Wait until background replay request is actively in flight against the hanging upstream.
  await replayHit.promise;

  // Check GET /spool returns non-sensitive counts only.
  const metricsRes = await sendHttpRequest({ port: metricsPort, method: 'GET', path: '/spool' });
  assert.equal(metricsRes.status, 200);
  const parsed = JSON.parse(metricsRes.body);
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.queued, 1);
  assert.ok(parsed.bytes > 0);
  assert.equal(parsed.replayed, 0);
  assert.equal(parsed.dropped, 0);
  assert.ok(Object.hasOwn(parsed, 'last_error_at'));
  assert.ok(!metricsRes.body.includes(secretMarker));
  assert.ok(!metricsRes.body.includes('metrics-del-1'));
  assert.ok(!metricsRes.body.includes(ACCOUNT_ID));
  assert.ok(!metricsRes.body.includes(spoolDir));

  // Non-GET on /spool is rejected with 404.
  const postMetrics = await sendHttpRequest({ port: metricsPort, method: 'POST', path: '/spool', body: '{}' });
  assert.equal(postMetrics.status, 404);

  // Trigger SIGTERM: must stop spool, abort in-flight replay, close servers, and exit 0 quickly.
  const startedAt = Date.now();
  signals.get('SIGTERM')();
  const code = await Promise.race([
    exitDone.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('SIGTERM shutdown hung')), 2_000)),
  ]);
  assert.equal(code, 0);
  assert.deepEqual(exitCodes, [0]);
  assert.ok(Date.now() - startedAt < 2_000, 'shutdown completes well below Docker 10s stop_grace_period');
  // Unconfirmed delivery remains safely on disk for the next start.
  assert.equal(readdirSync(spoolDir).filter(f => f.endsWith('.wh')).length, 1);
});

test('docker/compose.yaml and control-plane.Dockerfile wire webhook-spool and decoupled edge tags without widening security boundaries', () => {
  const compose = parseYaml(readFileSync('docker/compose.yaml', 'utf8'));
  const dockerfile = readFileSync('docker/control-plane.Dockerfile', 'utf8');
  const { webhook, tunnel } = compose.services;

  // Decoupled edge image tags fall back to BOT_IMAGE_TAG:-latest for 100% backward compatibility.
  assert.equal(webhook.image, 'ghcr.io/thinkflowlab/bot-control-plane:${BOT_WEBHOOK_IMAGE_TAG:-${BOT_IMAGE_TAG:-latest}}');
  assert.equal(tunnel.image, 'ghcr.io/thinkflowlab/bot-cloudflare-tunnel:${BOT_TUNNEL_IMAGE_TAG:-${BOT_IMAGE_TAG:-latest}}');

  // Security boundaries stay strictly intact.
  assert.equal(webhook.read_only, true);
  assert.deepEqual(webhook.cap_drop, ['ALL']);
  assert.deepEqual(webhook.security_opt, ['no-new-privileges:true']);
  assert.equal(webhook.init, true);
  assert.deepEqual(webhook.networks, ['control', 'edge']);
  assert.deepEqual(webhook.volumes, ['webhook-spool:/spool']);
  assert.ok(Object.hasOwn(compose.volumes, 'webhook-spool'));

  // No other service mounts webhook-spool.
  for (const [name, service] of Object.entries(compose.services)) {
    if (name === 'webhook') continue;
    const vols = (service.volumes || []).map(v => String(v).split(':')[0]);
    assert.ok(!vols.includes('webhook-spool'), `${name} must not mount webhook-spool`);
  }

  // Env var defaults in compose.yaml stay synchronized with DEFAULT_WEBHOOK_SPOOL_CONFIG.
  assert.ok(
    DEFAULT_WEBHOOK_SPOOL_CONFIG.upstreamTimeoutMs > 0 && DEFAULT_WEBHOOK_SPOOL_CONFIG.upstreamTimeoutMs < 10_000,
    'default upstream first-byte timeout must stay strictly below GitHub 10s webhook timeout',
  );
  assert.equal(webhook.environment.BOT_WEBHOOK_SPOOL_DIR, '/spool');
  assert.equal(webhook.environment.BOT_WEBHOOK_SPOOL_MAX_BYTES, `\${BOT_WEBHOOK_SPOOL_MAX_BYTES:-${DEFAULT_WEBHOOK_SPOOL_CONFIG.maxBytes}}`);
  assert.equal(webhook.environment.BOT_WEBHOOK_SPOOL_MAX_ITEMS, `\${BOT_WEBHOOK_SPOOL_MAX_ITEMS:-${DEFAULT_WEBHOOK_SPOOL_CONFIG.maxItems}}`);
  assert.equal(webhook.environment.BOT_WEBHOOK_SPOOL_MAX_PAYLOAD_BYTES, `\${BOT_WEBHOOK_SPOOL_MAX_PAYLOAD_BYTES:-${DEFAULT_WEBHOOK_SPOOL_CONFIG.maxPayloadBytes}}`);
  assert.equal(webhook.environment.BOT_WEBHOOK_SPOOL_MAX_PER_MINUTE, `\${BOT_WEBHOOK_SPOOL_MAX_PER_MINUTE:-${DEFAULT_WEBHOOK_SPOOL_CONFIG.maxPerMinute}}`);
  assert.equal(webhook.environment.BOT_WEBHOOK_SPOOL_MAX_AGE_MS, `\${BOT_WEBHOOK_SPOOL_MAX_AGE_MS:-${DEFAULT_WEBHOOK_SPOOL_CONFIG.maxAgeMs}}`);
  assert.equal(webhook.environment.BOT_WEBHOOK_UPSTREAM_TIMEOUT_MS, `\${BOT_WEBHOOK_UPSTREAM_TIMEOUT_MS:-${DEFAULT_WEBHOOK_SPOOL_CONFIG.upstreamTimeoutMs}}`);

  // parseSpoolConfigFromEnv falls back cleanly on empty/invalid values.
  const parsed = parseSpoolConfigFromEnv({
    BOT_WEBHOOK_SPOOL_DIR: '/spool',
    BOT_WEBHOOK_SPOOL_MAX_BYTES: 'not-a-number',
    BOT_WEBHOOK_SPOOL_MAX_ITEMS: '0',
    BOT_WEBHOOK_SPOOL_MAX_PAYLOAD_BYTES: '-5',
    BOT_WEBHOOK_UPSTREAM_TIMEOUT_MS: 'bad',
  }, { warn() {} });
  assert.equal(parsed.spoolDir, '/spool');
  assert.equal(parsed.maxBytes, DEFAULT_WEBHOOK_SPOOL_CONFIG.maxBytes);
  assert.equal(parsed.maxItems, DEFAULT_WEBHOOK_SPOOL_CONFIG.maxItems);
  assert.equal(parsed.maxPayloadBytes, DEFAULT_WEBHOOK_SPOOL_CONFIG.maxPayloadBytes);
  assert.equal(parsed.upstreamTimeoutMs, DEFAULT_WEBHOOK_SPOOL_CONFIG.upstreamTimeoutMs);

  // Dockerfile prepares /spool owned by bot:bot (UID 10001) mode 0700 and copies webhook/spool.mjs.
  assert.match(dockerfile, /mkdir -p [^\n]*\/spool[\s\S]*chown bot:bot [^\n]*\/spool[\s\S]*chmod 700 [^\n]*\/spool/);
  assert.match(dockerfile, /COPY webhook\/main\.mjs webhook\/spool\.mjs \.\/webhook\//);
});

test('spools and replays when sender disconnects after full body while upstream is stalled, but never spools mid-body aborts', async t => {
  const spoolDir = mkdtempSync(join(tmpdir(), 'webhook-spool-disconnect-'));
  t.after(() => rmSync(spoolDir, { recursive: true, force: true }));

  let mode = 'stall';
  const upstreamArrived = Promise.withResolvers();
  const replayed = [];
  const stalledSockets = new Set();

  const upstream = http.createServer(async (req, res) => {
    const raw = await readStreamBytes(req);
    if (req.headers['x-launchpad-edge-replay'] === '1') {
      if (mode !== 'healthy') {
        res.writeHead(503);
        res.end('still stalled');
        return;
      }
      replayed.push({ id: req.headers['x-github-delivery'], raw: raw.toString('utf8') });
      res.writeHead(200);
      res.end('ok');
      return;
    }
    if (mode === 'stall') {
      stalledSockets.add(res);
      upstreamArrived.resolve(true);
      // Accept request and stay silent well past sender disconnect.
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });
  const upstreamPort = await listenServer(upstream);
  t.after(() => {
    for (const res of stalledSockets) { try { res.destroy(); } catch {} }
    return closeServer(upstream);
  });

  const spool = new WebhookSpool({
    spoolDir,
    upstreamHost: '127.0.0.1',
    upstreamPort,
    retryBaseMs: 30,
    retryMaxMs: 100,
    logger: { warn() {}, error() {} },
  });
  spool.start();
  t.after(() => spool.stop());

  const { proxy, closeUpgrades } = createWebhookProxy({
    upstreamHost: '127.0.0.1',
    upstreamPort,
    spool,
    upstreamTimeoutMs: 6_000,
  });
  const proxyPort = await listenServer(proxy);
  t.after(() => { closeUpgrades(); return closeServer(proxy); });

  // 1. Sender sends the complete body, then disconnects before the 6s upstream timeout fires.
  const fullBody = Buffer.from('{"action":"opened","stalled":true}', 'utf8');
  const stalledReq = http.request({
    host: '127.0.0.1',
    port: proxyPort,
    method: 'POST',
    path: VALID_WEBHOOK_PATH,
    headers: {
      ...makeWebhookHeaders(fullBody, { deliveryId: 'disconnect-after-body' }),
      'content-length': String(fullBody.length),
    },
  });
  stalledReq.on('error', () => {});
  stalledReq.end(fullBody);

  await upstreamArrived.promise;
  // Simulate GitHub giving up before upstream answers.
  stalledReq.destroy();

  await waitFor(() => spool.stats().queued === 1, { label: 'stalled delivery spooled after client disconnect' });
  assert.equal(readdirSync(spoolDir).filter(f => f.endsWith('.wh')).length, 1);

  // 2. Sender aborts mid-body (incomplete payload): must NOT be spooled.
  const partialBody = Buffer.from('{"truncated":', 'utf8');
  const midBodyReq = http.request({
    host: '127.0.0.1',
    port: proxyPort,
    method: 'POST',
    path: VALID_WEBHOOK_PATH,
    headers: {
      ...makeWebhookHeaders(Buffer.from('{"truncated":true}'), { deliveryId: 'abort-mid-body' }),
      'content-length': '128',
    },
  });
  midBodyReq.on('error', () => {});
  midBodyReq.write(partialBody);
  await new Promise(resolve => setTimeout(resolve, 40));
  midBodyReq.destroy();
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(spool.stats().queued, 1, 'incomplete mid-body abort must not enter spool');

  // 3. Upstream recovers -> the spooled delivery replays cleanly.
  mode = 'healthy';
  await waitFor(() => spool.stats().queued === 0 && spool.stats().replayed === 1, { label: 'replayed after recovery' });
  assert.deepEqual(replayed, [{ id: 'disconnect-after-body', raw: '{"action":"opened","stalled":true}' }]);
});

test('a single persistently-503 poison delivery is deferred once /readyz confirms upstream is healthy, while whole-upstream 503 outages preserve strict FIFO', async t => {
  // 1. Healthy control plane (/readyz -> 200), but one poison delivery consistently triggers 503 (matching src/server.ts uncaught error mapping).
  const poisonDir = mkdtempSync(join(tmpdir(), 'webhook-spool-poison-'));
  t.after(() => rmSync(poisonDir, { recursive: true, force: true }));

  const replayedHealthy = [];
  let poisonAttempts = 0;
  let readyzProbes = 0;

  const healthyUpstream = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/readyz') {
      readyzProbes += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    await readStreamBytes(req);
    const id = String(req.headers['x-github-delivery'] || '');
    if (id === 'poison-1') {
      poisonAttempts += 1;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'service_unavailable' }));
      return;
    }
    replayedHealthy.push(id);
    res.writeHead(200);
    res.end('ok');
  });
  const healthyPort = await listenServer(healthyUpstream);
  t.after(() => closeServer(healthyUpstream));

  const poisonSpool = new WebhookSpool({
    spoolDir: poisonDir,
    upstreamHost: '127.0.0.1',
    upstreamPort: healthyPort,
    retryBaseMs: 15,
    retryMaxMs: 30,
    poisonRotateThreshold: 3,
    logger: { warn() {}, error() {} },
  });
  poisonSpool.start();
  t.after(() => poisonSpool.stop());

  for (const id of ['poison-1', 'healthy-1', 'healthy-2', 'healthy-3']) {
    const body = Buffer.from(JSON.stringify({ id }));
    const res = await poisonSpool.enqueue({
      path: VALID_WEBHOOK_PATH,
      headers: makeWebhookHeaders(body, { deliveryId: id }),
      deliveryId: id,
      event: 'issues',
      body,
    });
    assert.equal(res.ok, true);
  }

  await waitFor(() => poisonSpool.stats().replayed === 3, { label: 'healthy deliveries replayed past 503 poison head' });
  assert.deepEqual(replayedHealthy, ['healthy-1', 'healthy-2', 'healthy-3']);
  assert.ok(poisonAttempts >= 3, 'poison entry retried poisonRotateThreshold times before deferral');
  assert.ok(readyzProbes >= 1, '/readyz probed before deferring 503 head');
  assert.equal(poisonSpool.stats().queued, 1, 'poison entry remains queued for later retry or TTL expiry');

  // 2. Whole-upstream outage (/readyz -> 503 service_unavailable and all deliveries -> 503 for > poisonRotateThreshold cycles):
  // must NOT reorder the head, so recovery delivers strictly in original FIFO order.
  const outageDir = mkdtempSync(join(tmpdir(), 'webhook-spool-outage-fifo-'));
  t.after(() => rmSync(outageDir, { recursive: true, force: true }));

  let outageActive = true;
  let outageAttempts = 0;
  let outageReadyzProbes = 0;
  const outageReplayed = [];

  const outageUpstream = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/readyz') {
      outageReadyzProbes += 1;
      if (outageActive) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'service_unavailable' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    await readStreamBytes(req);
    const id = String(req.headers['x-github-delivery'] || '');
    if (outageActive) {
      outageAttempts += 1;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'service_unavailable' }));
      return;
    }
    outageReplayed.push(id);
    res.writeHead(200);
    res.end('ok');
  });
  const outagePort = await listenServer(outageUpstream);
  t.after(() => closeServer(outageUpstream));

  const outageSpool = new WebhookSpool({
    spoolDir: outageDir,
    upstreamHost: '127.0.0.1',
    upstreamPort: outagePort,
    retryBaseMs: 15,
    retryMaxMs: 25,
    poisonRotateThreshold: 3,
    logger: { warn() {}, error() {} },
  });
  outageSpool.start();
  t.after(() => outageSpool.stop());

  for (const id of ['outage-1', 'outage-2', 'outage-3']) {
    const body = Buffer.from(JSON.stringify({ id }));
    const res = await outageSpool.enqueue({
      path: VALID_WEBHOOK_PATH,
      headers: makeWebhookHeaders(body, { deliveryId: id }),
      deliveryId: id,
      event: 'issues',
      body,
    });
    assert.equal(res.ok, true);
  }

  // Let at least two full poisonRotateThreshold cycles pass while upstream and /readyz both return 503.
  await waitFor(() => outageAttempts >= 6 && outageReadyzProbes >= 2, { label: 'multiple outage 503 cycles and /readyz probes' });
  outageActive = false;

  await waitFor(() => outageSpool.stats().queued === 0 && outageSpool.stats().replayed === 3, { label: 'strict FIFO replay after 503 outage' });
  assert.deepEqual(outageReplayed, ['outage-1', 'outage-2', 'outage-3']);
});
