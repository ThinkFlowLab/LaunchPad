import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { randomId } from '../../../../dist/core/security.js';
import { safeShutdown } from '../../../../dist/maintenance/safe-shutdown.js';
import { createWebhookProxy } from '../../../../webhook/main.mjs';
import { connectWs } from '../../../../runner/wire-protocol.mjs';

const execFileAsync = promisify(execFile);

async function listenServer(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function agentFetch(base, path, token, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      Connection: 'close',
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

function rawUpgradeAttempt(port, path, headers = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolvePromise({ upgraded: true, status: res.statusCode });
    });
    req.on('response', res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(body); } catch {}
        resolvePromise({ upgraded: false, status: res.statusCode, body, json });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function createWsReader(ws) {
  const queue = [];
  const waiters = [];
  const closed = Promise.withResolvers();
  ws.on('text', raw => {
    const msg = JSON.parse(raw);
    if (waiters.length) waiters.shift()(msg);
    else queue.push(msg);
  });
  ws.on('close', info => closed.resolve(info));
  ws.on('error', () => {});
  return {
    next(label = 'frame', timeoutMs = 5000) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(onMsg);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`timed out waiting for WS ${label}`));
        }, timeoutMs);
        const onMsg = msg => {
          clearTimeout(timer);
          resolvePromise(msg);
        };
        waiters.push(onMsg);
      });
    },
    closed: closed.promise,
  };
}

function openSse(baseUrl, path, token, extraHeaders = {}) {
  return new Promise((resolvePromise, reject) => {
    const target = new URL(path, baseUrl);
    const req = http.request(target, {
      method: 'GET',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        Accept: 'text/event-stream',
        ...extraHeaders,
      },
    });
    req.on('error', err => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
    req.on('response', res => {
      if (res.statusCode !== 200) {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(body); } catch {}
          resolvePromise({ status: res.statusCode, headers: res.headers, body, json, close: () => {} });
        });
        return;
      }
      let buffer = '';
      const frames = [];
      const waiters = [];
      const ended = Promise.withResolvers();
      let keepaliveCount = 0;

      const emit = frame => {
        if (waiters.length) waiters.shift()(frame);
        else frames.push(frame);
      };

      res.on('data', chunk => {
        buffer += chunk.toString('utf8');
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!block.trim()) continue;
          if (block.startsWith(':')) {
            keepaliveCount++;
            emit({ comment: block.slice(1).trim() });
            continue;
          }
          let event = 'message';
          let id = null;
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('id:')) id = line.slice(3).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
          }
          const rawData = dataLines.join('\n');
          let data = rawData;
          try { data = JSON.parse(rawData); } catch {}
          emit({ event, id, data });
        }
      });
      res.on('end', () => ended.resolve(true));
      res.on('close', () => ended.resolve(true));
      res.on('error', () => ended.resolve(true));

      resolvePromise({
        status: res.statusCode,
        headers: res.headers,
        get keepaliveCount() { return keepaliveCount; },
        next(timeoutMs = 5000) {
          if (frames.length) return Promise.resolve(frames.shift());
          return new Promise((resNext, rejNext) => {
            const timer = setTimeout(() => {
              const i = waiters.indexOf(onFrame);
              if (i >= 0) waiters.splice(i, 1);
              rejNext(new Error('timed out waiting for SSE frame'));
            }, timeoutMs);
            const onFrame = f => {
              clearTimeout(timer);
              resNext(f);
            };
            waiters.push(onFrame);
          });
        },
        ended: ended.promise,
        close() {
          req.destroy();
          res.destroy();
        },
      });
    });
    req.end();
  });
}

async function bindGitHub(store, principalId, userId, login) {
  await store.pg.sql`
    INSERT INTO external_identities (
      id, principal_id, provider, host, connector, external_tenant, external_actor,
      display_name, status, verified_at
    )
    VALUES (
      ${randomId()}, ${principalId}, 'github', 'github.com', 'oauth', 'github.com',
      ${String(userId)}, ${login}, 'active', now()
    )`;
  await store.changes.changed('external_identities');
}

test('Personal Agent events end-to-end: REST + MCP CRUD/dry-run, Webhook -> Inbox -> WS/SSE through edge proxy, real-time revocation, permission tightening, and safe shutdown', async t => {
  t.after(() => safeShutdown.reset());

  let agentEventsRuntime;
  const h = await harness(t, undefined, () => ({
    publicOrigin: 'https://bot.example.test',
    maxBodyBytes: 64 * 1024,
    agentEvents: {
      keepaliveMs: 350,
      maxConnectionsPerUser: 3,
    },
    onAgentEvents: rt => { agentEventsRuntime = rt; },
  }));

  const { admin } = await setup(h);
  const acc = await account(admin);
  const repoA = await repository(admin, acc.id, '101');
  const repoB = await repository(admin, acc.id, '102');
  await seed(h.store, "UPDATE policies SET enabled=1 WHERE repository_id IN ('101','102')");

  const adminPrincipalId = h.store.directory.principalOfUser(h.store.directory.users()[0].id).id;
  await bindGitHub(h.store, adminPrincipalId, '10001', 'alice');

  // Put real webhook edge proxy in front of the control plane listener to verify ALLOWED_UPGRADE_ROUTES + SSE passthrough.
  const upstreamPort = Number(new URL(h.admin).port);
  const { proxy, closeUpgrades } = createWebhookProxy({ upstreamHost: '127.0.0.1', upstreamPort });
  const proxyPort = await listenServer(proxy);
  const proxyBase = `http://127.0.0.1:${proxyPort}`;
  t.after(() => new Promise(res => { closeUpgrades(); proxy.close(res); proxy.closeAllConnections?.(); }));

  // 1. Discovery & Bootstrap Docs advertise personal events endpoints and Bearer-only rule
  const disc = await agentFetch(h.admin, '/api/agent/v1', null);
  assert.equal(disc.status, 200);
  assert.equal(disc.json.endpoints.events_subscriptions, 'https://bot.example.test/api/agent/v1/events/subscriptions');
  assert.equal(disc.json.endpoints.events_inbox, 'https://bot.example.test/api/agent/v1/events/inbox');
  assert.equal(disc.json.endpoints.events_ack, 'https://bot.example.test/api/agent/v1/events/ack');
  assert.equal(disc.json.endpoints.events_ws, 'wss://bot.example.test/api/agent/v1/events/ws');
  assert.equal(disc.json.endpoints.events_stream, 'https://bot.example.test/api/agent/v1/events/stream');

  const bootstrapDoc = await agentFetch(h.admin, '/docs/agent-bootstrap.md', null);
  assert.equal(bootstrapDoc.status, 200);
  assert.match(bootstrapDoc.text, /\/api\/agent\/v1\/events\/ws/);
  assert.match(bootstrapDoc.text, /\/api\/agent\/v1\/events\/stream/);

  // 2. Create read-only token and tasks-only token (tasks-only MUST be denied on all events endpoints!)
  const readTok = (await admin('/api/identity/tokens', 'POST', { name: 'Local Reviewer', scopes: ['read'] })).value;
  const tasksOnlyTok = (await admin('/api/identity/tokens', 'POST', { name: 'Tasks Only', scopes: ['tasks'] })).value;

  assert.equal((await agentFetch(h.admin, '/api/agent/v1/events/subscriptions', tasksOnlyTok.token)).status, 403);
  assert.equal((await agentFetch(h.admin, '/api/agent/v1/events/inbox', tasksOnlyTok.token)).status, 403);
  assert.equal((await rawUpgradeAttempt(proxyPort, '/api/agent/v1/events/ws', { Authorization: `Bearer ${tasksOnlyTok.token}` })).status, 403);
  assert.equal((await openSse(proxyBase, '/api/agent/v1/events/stream', tasksOnlyTok.token)).status, 403);

  // 3. Query-string tokens are strictly refused on WS (upgrade & plain HTTP) and SSE
  for (const badPath of [
    `/api/agent/v1/events/ws?token=${readTok.token}`,
    `/api/agent/v1/events/ws?access_token=abc`,
    `/api/agent/v1/events/ws?custom=${readTok.token}`,
  ]) {
    const res = await rawUpgradeAttempt(proxyPort, badPath, { Authorization: `Bearer ${readTok.token}` });
    assert.equal(res.upgraded, false);
    assert.equal(res.status, 400);
    assert.equal(res.json?.error, 'query_token_forbidden');
  }
  const sseQueryReject = await openSse(proxyBase, `/api/agent/v1/events/stream?token=${readTok.token}`, readTok.token);
  assert.equal(sseQueryReject.status, 400);
  assert.equal(sseQueryReject.json?.error, 'query_token_forbidden');

  // Plain non-upgrade HTTP GET to /events/ws returns 426
  const plainWs = await agentFetch(h.admin, '/api/agent/v1/events/ws', readTok.token);
  assert.equal(plainWs.status, 426);
  assert.equal(plainWs.json?.error, 'websocket_upgrade_required');

  // 4. MCP tools/list exposes events_* under read scope with accurate readOnlyHint annotations
  const mcpList = await agentFetch(h.admin, '/api/agent/v1/mcp', readTok.token, {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} },
  });
  assert.equal(mcpList.status, 200);
  const byName = new Map(mcpList.json.result.tools.map(tool => [tool.name, tool]));
  assert.equal(byName.get('events_subscriptions_list')?.annotations?.readOnlyHint, true);
  assert.equal(byName.get('events_subscription_dry_run')?.annotations?.readOnlyHint, true);
  assert.equal(byName.get('events_inbox')?.annotations?.readOnlyHint, true);
  assert.equal(byName.get('events_subscription_save')?.annotations?.readOnlyHint, false);
  assert.equal(byName.get('events_subscription_delete')?.annotations?.readOnlyHint, false);
  assert.equal(byName.get('events_ack')?.annotations?.readOnlyHint, false);

  // 5. Send a historical webhook first so we can verify zero-LLM dry-run BEFORE saving a subscription
  const repoObjA = { id: 101, full_name: repoA.full_name, owner: { id: 10 } };
  const basePr = {
    number: 77,
    title: 'feat(agent-events): real-time push',
    body: 'Please review',
    draft: false,
    state: 'open',
    labels: [{ name: 'urgent' }],
    user: { id: 10002, login: 'bob' },
    assignees: [],
    requested_reviewers: [{ id: 10001, login: 'alice' }],
    requested_teams: [],
    base: { ref: 'main' },
    head: { ref: 'feat/ws', sha: '1111111111111111111111111111111111111111' },
    html_url: `https://github.com/${repoA.full_name}/pull/77`,
    created_at: '2026-12-24T07:00:00Z',
    updated_at: '2026-12-24T07:00:00Z',
  };
  assert.equal(
    (await h.hook(acc.path, acc.secret, 'hist-pr-rr-1', {
      action: 'review_requested',
      repository: repoObjA,
      sender: { id: 10002, login: 'bob' },
      requested_reviewer: { id: 10001, login: 'alice' },
      pull_request: basePr,
    }, { 'X-GitHub-Event': 'pull_request' })).status,
    200,
  );

  const dryRun = await agentFetch(h.admin, '/api/agent/v1/events/subscriptions/dry-run', readTok.token, {
    method: 'POST',
    body: {
      project_scope: 'all_accessible',
      events: ['pull_request.review_requested', 'pull_request_review_comment.created'],
      personal_filters: { review_requested_for_me: true, mentions_me: true, exclude_self: true },
      filter_script: 'function filter(event) { return { decision: "match", reason: "ok", tags: ["checked"] }; }',
    },
  });
  assert.equal(dryRun.status, 200, JSON.stringify(dryRun.json));
  assert.equal(dryRun.json.result.matched_count, 1);
  assert.deepEqual(dryRun.json.result.sample_matches[0].match_reasons, ['review_requested_for_me']);
  assert.equal(dryRun.json.result.script_counts.match, 1);

  // 6. Create personal subscription via REST POST and update via MCP tools/call
  const createdSub = await agentFetch(h.admin, '/api/agent/v1/events/subscriptions', readTok.token, {
    method: 'POST',
    body: {
      name: 'Watch Reviews & Mentions',
      project_scope: 'all_accessible',
      events: ['pull_request.review_requested', 'pull_request_review_comment.created', 'issue.commented'],
      personal_filters: { review_requested_for_me: true, mentions_me: true, exclude_self: true },
    },
  });
  assert.equal(createdSub.status, 201, JSON.stringify(createdSub.json));
  const subId = createdSub.json.result.subscription.id;

  const mcpPatch = await agentFetch(h.admin, '/api/agent/v1/mcp', readTok.token, {
    method: 'POST',
    body: {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'events_subscription_save',
        arguments: {
          id: subId,
          expected_revision: 1,
          name: 'Watch Reviews & Mentions v2',
        },
      },
    },
  });
  assert.equal(mcpPatch.status, 200);
  assert.equal(mcpPatch.json.result.isError, false);
  assert.equal(mcpPatch.json.result.structuredContent.subscription.revision, 2);

  // Historical event ingested BEFORE subscription creation must NOT spam the new inbox
  await agentEventsRuntime.consumer.fanOut({ waitForWriters: true });
  const emptyInbox = await agentFetch(h.admin, '/api/agent/v1/events/inbox', readTok.token);
  assert.equal(emptyInbox.status, 200);
  assert.equal(emptyInbox.json.result.items.length, 0);

  // 7. Connect WebSocket THROUGH edge webhook proxy (/api/agent/v1/events/ws) + SSE (/api/agent/v1/events/stream)
  const ws = await connectWs({
    baseUrl: proxyBase,
    path: '/api/agent/v1/events/ws?consumer_id=local-ws',
    token: readTok.token,
  });
  t.after(() => ws.destroy());
  const wsReader = createWsReader(ws);
  const hello = await wsReader.next();
  assert.equal(hello.type, 'hello');
  assert.equal(hello.consumer_key, 'consumer:local-ws');
  assert.equal(hello.cursor_seq, 0);
  assert.equal(hello.retention_hours, 48);
  assert.equal(hello.expired_gap, false);

  // Ping/pong frame works over WS
  ws.sendJson({ type: 'ping', ts: 424242 });
  const pong = await wsReader.next();
  assert.deepEqual(pong, { type: 'pong', ts: 424242 });

  // Open SSE stream through edge proxy as well
  const sse = await openSse(proxyBase, '/api/agent/v1/events/stream?consumer_id=local-sse', readTok.token);
  t.after(() => sse.close());
  assert.equal(sse.status, 200);
  assert.match(sse.headers['content-type'] || '', /text\/event-stream/);
  const sseHello = await sse.next();
  assert.equal(sseHello.event, 'hello');
  assert.equal(sseHello.data.consumer_key, 'consumer:local-sse');

  // 8. Deliver 3 live webhooks:
  //    (a) review_requested for alice -> matches
  //    (b) inline comment mentioning @alice from alice herself -> excluded by exclude_self
  //    (c) inline comment mentioning @alice from bob -> matches
  assert.equal(
    (await h.hook(acc.path, acc.secret, 'live-pr-rr-1', {
      action: 'review_requested',
      repository: repoObjA,
      sender: { id: 10002, login: 'bob' },
      requested_reviewer: { id: 10001, login: 'alice' },
      pull_request: { ...basePr, number: 78 },
    }, { 'X-GitHub-Event': 'pull_request' })).status,
    200,
  );
  assert.equal(
    (await h.hook(acc.path, acc.secret, 'live-self-comment', {
      action: 'created',
      repository: repoObjA,
      sender: { id: 10001, login: 'alice' },
      pull_request: { ...basePr, number: 78 },
      comment: {
        id: 8001,
        path: 'src/index.ts',
        line: 10,
        body: 'Self note @alice',
        user: { id: 10001, login: 'alice' },
        html_url: `https://github.com/${repoA.full_name}/pull/78#discussion_r8001`,
      },
    }, { 'X-GitHub-Event': 'pull_request_review_comment' })).status,
    200,
  );
  assert.equal(
    (await h.hook(acc.path, acc.secret, 'live-bob-comment', {
      action: 'created',
      repository: repoObjA,
      sender: { id: 10002, login: 'bob' },
      pull_request: { ...basePr, number: 78 },
      comment: {
        id: 8002,
        path: 'src/index.ts',
        line: 12,
        body: '@alice please double check this edge case',
        user: { id: 10002, login: 'bob' },
        html_url: `https://github.com/${repoA.full_name}/pull/78#discussion_r8002`,
      },
    }, { 'X-GitHub-Event': 'pull_request_review_comment' })).status,
    200,
  );

  // Both WS and SSE receive the 2 matched events in order (skipping the self-triggered comment)
  const wsEv1 = await wsReader.next();
  const wsEv2 = await wsReader.next();
  assert.equal(wsEv1.type, 'event');
  assert.equal(wsEv1.event.event_type, 'pull_request.review_requested');
  assert.deepEqual(wsEv1.event.match_reasons, ['review_requested_for_me']);
  assert.equal(wsEv2.type, 'event');
  assert.equal(wsEv2.event.event_type, 'pull_request_review_comment.created');
  assert.deepEqual(wsEv2.event.match_reasons, ['mentions_me', 'review_requested_for_me']);
  assert.ok(wsEv2.seq > wsEv1.seq);

  // Pull SSE frames (skipping any keepalive comments interleaved)
  const nextSseMessage = async stream => {
    for (;;) {
      const f = await stream.next();
      if (f.comment) continue;
      return f;
    }
  };
  const sseEv1 = await nextSseMessage(sse);
  const sseEv2 = await nextSseMessage(sse);
  assert.equal(sseEv1.id, String(wsEv1.seq));
  assert.equal(sseEv1.data.event_type, 'pull_request.review_requested');
  assert.equal(sseEv2.id, String(wsEv2.seq));
  assert.equal(sseEv2.data.event_type, 'pull_request_review_comment.created');

  // Verify SSE keepalive arrives within keepaliveMs (configured 350ms)
  let sawKeepalive = sse.keepaliveCount > 0;
  if (!sawKeepalive) {
    const f = await sse.next(2000);
    sawKeepalive = Boolean(f.comment === 'keepalive');
  }
  assert.equal(sawKeepalive, true, 'SSE must emit : keepalive heartbeat');

  // 9. WS ACK advances cursor; out-of-range ACK returns error frame without dropping connection
  ws.sendJson({ type: 'ack', seq: wsEv1.seq });
  const ackOk = await wsReader.next();
  assert.equal(ackOk.type, 'ack_ok');
  assert.equal(ackOk.seq, wsEv1.seq);
  assert.equal(ackOk.consumer_key, 'consumer:local-ws');

  ws.sendJson({ type: 'ack', seq: 9999999 });
  const ackErr = await wsReader.next();
  assert.equal(ackErr.type, 'error');
  assert.equal(ackErr.code, 'agent_event_ack_out_of_range');

  // Disconnect WS, reconnect with same consumer_id -> replays ONLY wsEv2 (seq > wsEv1.seq)
  ws.close(1000, 'reconnect');
  await wsReader.closed;

  const wsReconnect = await connectWs({
    baseUrl: proxyBase,
    path: '/api/agent/v1/events/ws?consumer_id=local-ws',
    token: readTok.token,
  });
  t.after(() => wsReconnect.destroy());
  const wsReconnectReader = createWsReader(wsReconnect);
  const hello2 = await wsReconnectReader.next();
  assert.equal(hello2.type, 'hello');
  assert.equal(hello2.cursor_seq, wsEv1.seq);
  assert.equal(hello2.latest_seq, wsEv2.seq);
  const replayed = await wsReconnectReader.next();
  assert.equal(replayed.type, 'event');
  assert.equal(replayed.seq, wsEv2.seq);

  // Verify SSE Last-Event-ID resumes strictly after wsEv1.seq
  sse.close();
  const sseResume = await openSse(proxyBase, '/api/agent/v1/events/stream', readTok.token, {
    'Last-Event-ID': String(wsEv1.seq),
  });
  t.after(() => sseResume.close());
  const sseResumeHello = await sseResume.next();
  assert.equal(sseResumeHello.data.cursor_seq, wsEv1.seq);
  const sseReplayed = await nextSseMessage(sseResume);
  assert.equal(sseReplayed.id, String(wsEv2.seq));

  // 10. Per-user concurrency limit (configured maxConnectionsPerUser: 3)
  // Currently 2 open (wsReconnect + sseResume); open 3rd -> succeeds; 4th -> 429!
  const sse3 = await openSse(proxyBase, '/api/agent/v1/events/stream', readTok.token);
  t.after(() => sse3.close());
  assert.equal(sse3.status, 200);
  const sse4 = await openSse(proxyBase, '/api/agent/v1/events/stream', readTok.token);
  assert.equal(sse4.status, 429);
  assert.equal(sse4.json?.error, 'agent_event_connection_limit_reached');
  const ws4 = await rawUpgradeAttempt(proxyPort, '/api/agent/v1/events/ws', { Authorization: `Bearer ${readTok.token}` });
  assert.equal(ws4.status, 429);
  assert.equal(ws4.json?.error, 'agent_event_connection_limit_reached');

  // 11. Token revocation immediately terminates active WS (4401) and SSE connections
  const revokeRes = await admin(`/api/identity/tokens/${readTok.record.id}`, 'DELETE', {});
  assert.equal(revokeRes.status, 200);

  const closedWsFrame = await wsReconnectReader.next();
  assert.equal(closedWsFrame.type, 'error');
  assert.equal(closedWsFrame.code, 'agent_token_revoked');
  const wsCloseInfo = await wsReconnectReader.closed;
  assert.equal(wsCloseInfo.code, 4401);
  await Promise.race([
    sseResume.ended,
    new Promise((_, rej) => setTimeout(() => rej(new Error('SSE did not close on token revocation')), 3000)),
  ]);
  sse3.close();

  // 12. Real-time repository permission loss & user disable enforcement for non-super-admin Bob
  const bobPw = testPassword();
  const createdBob = await admin('/api/users', 'POST', {
    username: 'bob-watcher',
    password: bobPw,
    repository_ids: [repoA.id, repoB.id],
  });
  assert.equal(createdBob.status, 201);
  const bobUserId = createdBob.value.user.id;
  const bobPrincipalId = h.store.directory.principalOfUser(bobUserId).id;
  await bindGitHub(h.store, bobPrincipalId, '10002', 'bob');

  const bobClient = h.client();
  assert.equal((await bobClient('/api/auth/login', 'POST', { username: 'bob-watcher', password: bobPw })).status, 200);
  const bobTok = (await bobClient('/api/identity/tokens', 'POST', { name: 'Bob Agent', scopes: ['read'] })).value;

  const bobSub = await agentFetch(h.admin, '/api/agent/v1/events/subscriptions', bobTok.token, {
    method: 'POST',
    body: {
      name: 'Bob All Accessible',
      project_scope: 'all_accessible',
      events: ['issue.commented'],
      personal_filters: { mentions_me: true, exclude_self: true },
    },
  });
  assert.equal(bobSub.status, 201);

  const repoObjB = { id: 102, full_name: repoB.full_name, owner: { id: 10 } };
  for (const [delId, repoObj] of [['bob-repo-a-1', repoObjA], ['bob-repo-b-1', repoObjB]]) {
    assert.equal(
      (await h.hook(acc.path, acc.secret, delId, {
        action: 'created',
        repository: repoObj,
        sender: { id: 10001, login: 'alice' },
        issue: { number: 12, title: 'Ping Bob', state: 'open', user: { id: 10001, login: 'alice' }, html_url: `https://github.com/${repoObj.full_name}/issues/12` },
        comment: { id: delId === 'bob-repo-a-1' ? 9101 : 9102, body: 'Hey @bob take a look', user: { id: 10001, login: 'alice' }, html_url: `https://github.com/${repoObj.full_name}/issues/12#issuecomment-1` },
      }, { 'X-GitHub-Event': 'issue_comment' })).status,
      200,
    );
  }
  await agentEventsRuntime.consumer.fanOut({ waitForWriters: true });

  const bobInboxBefore = await agentFetch(h.admin, '/api/agent/v1/events/inbox', bobTok.token);
  assert.equal(bobInboxBefore.status, 200);
  assert.deepEqual(bobInboxBefore.json.result.items.map(i => i.repository_id).sort(), ['101', '102']);

  // Open WS for Bob, then revoke Bob's access to repoB!
  const bobWs = await connectWs({
    baseUrl: proxyBase,
    path: `/api/agent/v1/events/ws?after_seq=${bobInboxBefore.json.result.latest_seq}`,
    token: bobTok.token,
  });
  t.after(() => bobWs.destroy());
  const bobWsReader = createWsReader(bobWs);
  assert.equal((await bobWsReader.next()).type, 'hello');

  assert.equal((await admin('/api/project-admin-assignments', 'PUT', { user_id: bobUserId, repository_ids: [repoA.id] })).status, 200);

  // Historical repoB event MUST vanish from Bob's inbox immediately!
  const bobInboxAfter = await agentFetch(h.admin, '/api/agent/v1/events/inbox', bobTok.token);
  assert.equal(bobInboxAfter.status, 200);
  assert.deepEqual(bobInboxAfter.json.result.items.map(i => i.repository_id), ['101']);

  // New event in repoB MUST NOT be pushed to Bob; new event in repoA STILL arrives on the same live WS!
  assert.equal(
    (await h.hook(acc.path, acc.secret, 'bob-repo-b-after-revoke', {
      action: 'created',
      repository: repoObjB,
      sender: { id: 10001, login: 'alice' },
      issue: { number: 13, title: 'Secret Beta', state: 'open', user: { id: 10001, login: 'alice' }, html_url: `https://github.com/${repoB.full_name}/issues/13` },
      comment: { id: 9103, body: 'Hey @bob secret beta', user: { id: 10001, login: 'alice' }, html_url: `https://github.com/${repoB.full_name}/issues/13#issuecomment-1` },
    }, { 'X-GitHub-Event': 'issue_comment' })).status,
    200,
  );
  assert.equal(
    (await h.hook(acc.path, acc.secret, 'bob-repo-a-after-revoke', {
      action: 'created',
      repository: repoObjA,
      sender: { id: 10001, login: 'alice' },
      issue: { number: 14, title: 'Allowed Alpha', state: 'open', user: { id: 10001, login: 'alice' }, html_url: `https://github.com/${repoA.full_name}/issues/14` },
      comment: { id: 9104, body: 'Hey @bob allowed alpha', user: { id: 10001, login: 'alice' }, html_url: `https://github.com/${repoA.full_name}/issues/14#issuecomment-1` },
    }, { 'X-GitHub-Event': 'issue_comment' })).status,
    200,
  );
  const bobLiveEv = await bobWsReader.next();
  assert.equal(bobLiveEv.type, 'event');
  assert.equal(bobLiveEv.event.repository_id, '101', 'must never push revoked repoB event');

  // Disabling Bob immediately disconnects his live WS with 4403!
  assert.equal((await admin(`/api/users/${bobUserId}`, 'PATCH', { active: false })).status, 200);
  const disabledFrame = await bobWsReader.next();
  assert.equal(disabledFrame.type, 'error');
  assert.equal(disabledFrame.code, 'principal_inactive');
  const bobClose = await bobWsReader.closed;
  assert.equal(bobClose.code, 4403);

  // 13. Safe shutdown gracefully notifies and closes active WS & SSE streams and rejects new ones with 503
  const readTok2 = (await admin('/api/identity/tokens', 'POST', { name: 'Shutdown Check', scopes: ['read'] })).value;
  // Also verify bundled Python Skill CLI works with events_subscriptions_list
  const cliPath = resolve('agent-skill/launchpad/scripts/launchpad.py');
  const { stdout: cliOut } = await execFileAsync('python3', ['-B', cliPath, 'call', 'events_subscriptions_list'], {
    env: { ...process.env, LAUNCHPAD_URL: h.admin, LAUNCHPAD_TOKEN: readTok2.token },
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(cliOut).ok, true);

  const maintWs = await connectWs({
    baseUrl: proxyBase,
    path: `/api/agent/v1/events/ws?after_seq=${wsEv2.seq}`,
    token: readTok2.token,
  });
  t.after(() => maintWs.destroy());
  const maintWsReader = createWsReader(maintWs);
  assert.equal((await maintWsReader.next()).type, 'hello');

  const maintSse = await openSse(proxyBase, `/api/agent/v1/events/stream?after_seq=${wsEv2.seq}`, readTok2.token);
  t.after(() => maintSse.close());
  assert.equal((await maintSse.next()).event, 'hello');

  safeShutdown.begin({ waitMs: 5000, by: 'test' });
  const closingWsFrame = await maintWsReader.next();
  assert.deepEqual(closingWsFrame, { type: 'closing', reason: 'maintenance' });
  assert.equal((await maintWsReader.closed).code, 1001);

  const closingSseFrame = await nextSseMessage(maintSse);
  assert.equal(closingSseFrame.event, 'closing');
  assert.equal(closingSseFrame.data.reason, 'maintenance');
  await maintSse.ended;

  assert.equal((await rawUpgradeAttempt(proxyPort, '/api/agent/v1/events/ws', { Authorization: `Bearer ${readTok2.token}` })).status, 503);
  assert.equal((await openSse(proxyBase, '/api/agent/v1/events/stream', readTok2.token)).status, 503);
  safeShutdown.cancel('test');

  // 14. Live token permission updates via PATCH immediately narrow project push and terminate streams when `read` is removed
  const dynTok = (await admin('/api/identity/tokens', 'POST', {
    name: 'Dynamic Stream Token',
    scopes: ['read', 'tasks'],
    project_ids: [repoA.id, repoB.id],
    expires_in_days: 7,
  })).value;
  const dynSub = await agentFetch(h.admin, '/api/agent/v1/events/subscriptions', dynTok.token, {
    method: 'POST',
    body: {
      name: 'Dynamic All Accessible',
      project_scope: 'all_accessible',
      target_token_id: 'self',
      events: ['issue.commented'],
      personal_filters: { mentions_me: true, exclude_self: true },
    },
  });
  assert.equal(dynSub.status, 201);
  const dynWs = await connectWs({
    baseUrl: proxyBase,
    path: `/api/agent/v1/events/ws?subscription_id=${dynSub.json.result.subscription.id}`,
    token: dynTok.token,
  });
  t.after(() => dynWs.destroy());
  const dynWsReader = createWsReader(dynWs);
  assert.equal((await dynWsReader.next()).type, 'hello');

  // Narrow project_ids to repoA only via PATCH: repoB event MUST NOT be pushed, repoA event MUST arrive.
  assert.equal((await admin(`/api/identity/tokens/${dynTok.record.id}`, 'PATCH', {
    project_ids: [repoA.id],
    extend_days: 30,
  })).status, 200);
  await new Promise(resolve => setTimeout(resolve, 60));

  for (const [delId, repoObj, num] of [['dyn-repo-b-1', repoObjB, 21], ['dyn-repo-a-1', repoObjA, 22]]) {
    assert.equal(
      (await h.hook(acc.path, acc.secret, delId, {
        action: 'created',
        repository: repoObj,
        sender: { id: 10002, login: 'bob' },
        issue: { number: num, title: `Dyn ${num}`, state: 'open', user: { id: 10002, login: 'bob' }, html_url: `https://github.com/${repoObj.full_name}/issues/${num}` },
        comment: { id: 9200 + num, body: 'Ping @alice check dynamic scope', user: { id: 10002, login: 'bob' }, html_url: `https://github.com/${repoObj.full_name}/issues/${num}#issuecomment-1` },
      }, { 'X-GitHub-Event': 'issue_comment' })).status,
      200,
    );
  }
  const dynEv = await dynWsReader.next();
  assert.equal(dynEv.type, 'event');
  assert.equal(dynEv.event.repository_id, repoA.id, 'live WS must drop narrowed-out repoB after token PATCH');

  // Removing `read` scope via PATCH immediately closes the active WS stream with 4403 token_scope_forbidden!
  assert.equal((await admin(`/api/identity/tokens/${dynTok.record.id}`, 'PATCH', {
    scopes: ['tasks'],
  })).status, 200);
  const scopeLostFrame = await dynWsReader.next();
  assert.equal(scopeLostFrame.type, 'error');
  assert.equal(scopeLostFrame.code, 'token_scope_forbidden');
  assert.equal((await dynWsReader.closed).code, 4403);

  // 15. REST DELETE removes the subscription cleanly
  const delRes = await agentFetch(h.admin, `/api/agent/v1/events/subscriptions/${subId}`, readTok2.token, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json.result.deleted, true);
});
