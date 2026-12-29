import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { ALLOWED_UPGRADE_ROUTES, createWebhookProxy } from '../../../webhook/main.mjs';
import { connectWs, upgradeHttpToWs } from '../../../runner/wire-protocol.mjs';

async function listenServer(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function rawHttpRequest(port, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers });
    req.on('upgrade', (res, socket, head) => resolve({ upgraded: true, status: res.statusCode, headers: res.headers, socket, head }));
    req.on('response', res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        upgraded: false,
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('webhook proxy forwards allowlisted /cluster/nodes/ws and /cluster/nodes/ssh-tunnel upgrades and rejects disallowed paths/headers', async t => {
  let upstreamUpgradeHits = 0;
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  upstream.on('upgrade', (req, socket, head) => {
    upstreamUpgradeHits++;
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/cluster/nodes/ws') {
      if (req.headers.authorization !== 'Bearer valid-session') {
        socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"error":"node_session_invalid"}');
        return;
      }
      const ws = upgradeHttpToWs(req, socket, head);
      if (!ws) return;
      ws.on('text', msg => {
        ws.sendText('echo:' + msg);
      });
      return;
    }
    if (url.pathname === '/cluster/nodes/ssh-tunnel') {
      socket.on('error', () => {});
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: bot-ssh-tunnel\r\n\r\n');
      if (head.length) socket.write(Buffer.concat([Buffer.from('head:'), head]));
      socket.on('data', chunk => socket.write(Buffer.concat([Buffer.from('raw:'), chunk])));
      // Node http.Server sets allowHalfOpen: true on accepted sockets; close write half when client sends FIN.
      socket.on('end', () => socket.end());
      return;
    }
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
  });
  const upstreamPort = await listenServer(upstream);
  t.after(() => new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections?.(); }));

  const { proxy, closeUpgrades } = createWebhookProxy({ upstreamHost: '127.0.0.1', upstreamPort });
  const proxyPort = await listenServer(proxy);
  t.after(() => new Promise(resolve => { closeUpgrades(); proxy.close(resolve); proxy.closeAllConnections?.(); }));

  // 1. Regular HTTP requests continue forwarding cleanly.
  const httpRes = await rawHttpRequest(proxyPort, 'GET', '/healthz');
  assert.equal(httpRes.status, 200);
  assert.deepEqual(JSON.parse(httpRes.body), { ok: true, path: '/healthz' });

  // 2. Disallowed upgrade paths are blocked with 403 before ever reaching upstream.
  const hitsBeforeBlocked = upstreamUpgradeHits;
  for (const blockedPath of ['/api/nodes', '/v1/ssh/tunnel/' + 'a'.repeat(48), '/cluster/nodes/other', '/']) {
    const res = await rawHttpRequest(proxyPort, 'GET', blockedPath, {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version': '13',
    });
    assert.equal(res.upgraded, false);
    assert.equal(res.status, 403, `path ${blockedPath} must be forbidden`);
    assert.equal(JSON.parse(res.body).error, 'upgrade_path_forbidden');
  }
  assert.equal(upstreamUpgradeHits, hitsBeforeBlocked, 'blocked upgrade paths must never touch upstream');

  // 3. Malformed upgrade headers on allowlisted path are rejected with 400.
  const badWsVersion = await rawHttpRequest(proxyPort, 'GET', '/cluster/nodes/ws', {
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version': '12',
  });
  assert.equal(badWsVersion.status, 400);
  assert.equal(JSON.parse(badWsVersion.body).error, 'invalid_upgrade_request');

  const wrongProtocol = await rawHttpRequest(proxyPort, 'GET', '/cluster/nodes/ws', {
    Connection: 'Upgrade',
    Upgrade: 'h2c',
  });
  assert.equal(wrongProtocol.status, 400);

  // 4. Upstream 401 rejection on /cluster/nodes/ws propagates cleanly back to the client.
  const unauth = await rawHttpRequest(proxyPort, 'GET', '/cluster/nodes/ws', {
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version': '13',
    Authorization: 'Bearer bad-session',
  });
  assert.equal(unauth.upgraded, false);
  assert.equal(unauth.status, 401);
  assert.equal(JSON.parse(unauth.body).error, 'node_session_invalid');

  // 5. Valid WebSocket upgrade on /cluster/nodes/ws exchanges bidirectional messages and pings cleanly.
  const ws = await connectWs({
    baseUrl: `http://127.0.0.1:${proxyPort}`,
    path: '/cluster/nodes/ws',
    token: 'valid-session',
  });
  ws.on('error', () => {});
  const reply = await new Promise((resolve, reject) => {
    ws.once('text', resolve);
    ws.once('error', reject);
    ws.sendText('hello-through-webhook');
  });
  assert.equal(reply, 'echo:hello-through-webhook');
  const pong = await new Promise((resolve, reject) => {
    ws.once('pong', buf => resolve(buf.toString('utf8')));
    ws.once('error', reject);
    ws.ping(Buffer.from('keepalive'));
  });
  assert.equal(pong, 'keepalive');
  ws.close(1000, 'done');

  // 6. Valid Upgrade: bot-ssh-tunnel on /cluster/nodes/ssh-tunnel forwards raw bidirectional bytes.
  const sshTunnel = await rawHttpRequest(proxyPort, 'GET', '/cluster/nodes/ssh-tunnel?path=/v1/ssh/tunnel/' + 'a'.repeat(48), {
    Connection: 'Upgrade',
    Upgrade: 'bot-ssh-tunnel',
    Authorization: 'Bearer valid-session',
  });
  assert.equal(sshTunnel.upgraded, true);
  assert.equal(sshTunnel.status, 101);
  const rawEcho = await new Promise((resolve, reject) => {
    sshTunnel.socket.once('data', buf => resolve(buf.toString('utf8')));
    sshTunnel.socket.once('error', reject);
    sshTunnel.socket.write('ssh-bytes');
  });
  assert.equal(rawEcho, 'raw:ssh-bytes');
  sshTunnel.socket.destroy();
});

test('webhook proxy immediately aborts upstream GET when client disconnects before headers or mid-stream', async t => {
  let streamAborted = Promise.withResolvers();
  let pendingAborted = Promise.withResolvers();
  let pendingStarted = Promise.withResolvers();
  const timers = new Set();

  const upstream = http.createServer((req, res) => {
    if (req.url === '/stream') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write('chunk-0\n');
      const timer = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) res.write('chunk-n\n');
      }, 20);
      timers.add(timer);
      res.on('close', () => {
        clearInterval(timer);
        timers.delete(timer);
        if (!res.writableEnded) streamAborted.resolve(true);
      });
      return;
    }
    if (req.url === '/slow-headers') {
      pendingStarted.resolve(true);
      res.on('close', () => {
        if (!res.writableEnded) pendingAborted.resolve(true);
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamPort = await listenServer(upstream);
  t.after(() => {
    for (const timer of timers) clearInterval(timer);
    return new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections?.(); });
  });

  const { proxy, closeUpgrades } = createWebhookProxy({ upstreamHost: '127.0.0.1', upstreamPort });
  const proxyPort = await listenServer(proxy);
  t.after(() => new Promise(resolve => { closeUpgrades(); proxy.close(resolve); proxy.closeAllConnections?.(); }));

  // 1. Mid-stream GET disconnect must destroy upstream response/request immediately (not hang for 120s).
  await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'GET', path: '/stream' }, res => {
      res.once('data', chunk => {
        assert.equal(chunk.toString('utf8'), 'chunk-0\n');
        req.destroy();
        resolve();
      });
      res.on('error', () => {});
    });
    req.on('error', err => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
    req.end();
  });
  const midStreamDone = await Promise.race([
    streamAborted.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('upstream stream was not aborted promptly')), 2000)),
  ]);
  assert.equal(midStreamDone, true);

  // 2. Client disconnect while upstream has not yet sent response headers must also abort upstream immediately.
  const slowReq = http.request({ host: '127.0.0.1', port: proxyPort, method: 'GET', path: '/slow-headers' });
  slowReq.on('error', () => {});
  slowReq.end();
  await pendingStarted.promise;
  slowReq.destroy();
  const pendingDone = await Promise.race([
    pendingAborted.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('upstream pending GET was not aborted promptly')), 2000)),
  ]);
  assert.equal(pendingDone, true);

  // 3. Subsequent normal GET requests still succeed cleanly after aborted streams.
  const okRes = await rawHttpRequest(proxyPort, 'GET', '/ok');
  assert.equal(okRes.status, 200);
  assert.deepEqual(JSON.parse(okRes.body), { ok: true });
});

test('webhook proxy allowlists /api/agent/v1/events/ws WebSocket upgrades and streams text/event-stream SSE responses', async t => {
  assert.equal(ALLOWED_UPGRADE_ROUTES['/api/agent/v1/events/ws'], 'websocket');

  const upstream = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/api/agent/v1/events/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        'X-Accel-Buffering': 'no',
      });
      res.write('event: hello\ndata: {"ok":true}\n\n');
      res.write('id: 1\nevent: message\ndata: {"seq":1}\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  upstream.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname !== '/api/agent/v1/events/ws') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    if (req.headers.authorization !== 'Bearer bpat_test') {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"error":"invalid_agent_token"}');
      return;
    }
    const ws = upgradeHttpToWs(req, socket, head);
    if (!ws) return;
    ws.sendJson({ type: 'hello', consumer_id: url.searchParams.get('consumer_id') });
    ws.on('text', raw => {
      const msg = JSON.parse(raw);
      if (msg.type === 'ping') ws.sendJson({ type: 'pong', ts: msg.ts });
    });
  });
  const upstreamPort = await listenServer(upstream);
  t.after(() => new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections?.(); }));

  const { proxy, closeUpgrades } = createWebhookProxy({ upstreamHost: '127.0.0.1', upstreamPort });
  const proxyPort = await listenServer(proxy);
  t.after(() => new Promise(resolve => { closeUpgrades(); proxy.close(resolve); proxy.closeAllConnections?.(); }));

  // 1. Unauthorized /api/agent/v1/events/ws upgrade propagates 401 cleanly.
  const denied = await rawHttpRequest(proxyPort, 'GET', '/api/agent/v1/events/ws', {
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version': '13',
  });
  assert.equal(denied.upgraded, false);
  assert.equal(denied.status, 401);
  assert.equal(JSON.parse(denied.body).error, 'invalid_agent_token');

  // 2. Authorized /api/agent/v1/events/ws upgrade exchanges JSON frames over WebSocket.
  const ws = await connectWs({
    baseUrl: `http://127.0.0.1:${proxyPort}`,
    path: '/api/agent/v1/events/ws?consumer_id=edge-check',
    token: 'bpat_test',
  });
  ws.on('error', () => {});
  const hello = JSON.parse(await new Promise((resolve, reject) => {
    ws.once('text', resolve);
    ws.once('error', reject);
  }));
  assert.deepEqual(hello, { type: 'hello', consumer_id: 'edge-check' });
  const pong = JSON.parse(await new Promise((resolve, reject) => {
    ws.once('text', resolve);
    ws.once('error', reject);
    ws.sendJson({ type: 'ping', ts: 99 });
  }));
  assert.deepEqual(pong, { type: 'pong', ts: 99 });
  ws.close(1000, 'done');

  // 3. SSE text/event-stream passes through transparently.
  const sseRes = await rawHttpRequest(proxyPort, 'GET', '/api/agent/v1/events/stream', {
    Authorization: 'Bearer bpat_test',
    Accept: 'text/event-stream',
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers['content-type'] || '', /text\/event-stream/);
  assert.match(sseRes.body, /event: hello/);
  assert.match(sseRes.body, /id: 1/);
});

test('gateway gives a request body 120 seconds, so a 5 MiB upload fits a slow tunnel, and keeps the header limit short (#476)', () => {
  const { proxy } = createWebhookProxy();
  assert.ok(proxy.requestTimeout >= 5 * 1024 * 1024 / (64 * 1024) * 1000, '5 MiB must fit at 64 KiB/s');
  assert.ok(proxy.requestTimeout <= 120_000, 'a stalled body must not hold a connection for longer');
  assert.equal(proxy.headersTimeout, 10_000);
});
