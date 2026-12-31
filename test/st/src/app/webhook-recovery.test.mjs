import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { pgPlan, pgStatements } from '../../../fixtures/store.mjs';
import { WebhookRecovery } from '../../../../dist/app/webhook-recovery.js';
import { DISABLED_GITHUB_PACING } from '../../../../dist/github/pacer.js';
import { appBucket, record as recordRateLimit } from '../../../../dist/github/rate-limits.js';
import { RetentionCleanup } from '../../../../dist/storage/retention.js';
import { safeShutdown } from '../../../../dist/maintenance/safe-shutdown.js';

function makePem() {
  return generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

async function startFakeGithub(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

function sendSignedWebhook(baseUrl, path, secret, guid, event, payload) {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const sig = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
  return fetch(baseUrl + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Connection: 'close',
      'X-GitHub-Delivery': guid,
      'X-GitHub-Event': event,
      'X-Hub-Signature-256': sig,
    },
    body: raw,
  });
}

test('recovers 5xx and status_code=0/null failures in causal order, replays through acceptWebhook, and skips on subsequent pass', async t => {
  const nowMs = Date.parse('2026-12-31T02:30:00.000Z');
  const iso = offsetSec => new Date(nowMs + offsetSec * 1000).toISOString();
  const redeliveredIds = [];
  const authHeaders = [];

  let hookUrl = '';
  let deliveriesById = new Map();
  let listResponse = [];
  let replayTarget = null;

  const githubUrl = await startFakeGithub(t, async (req, res) => {
    const parsed = new URL(req.url, 'http://fake');
    authHeaders.push(req.headers.authorization || '');
    res.setHeader('Content-Type', 'application/json');

    if (req.method === 'GET' && parsed.pathname === '/app/hook/config') {
      res.end(JSON.stringify({ url: hookUrl, content_type: 'json', insecure_ssl: '0' }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/app/hook/deliveries') {
      res.end(JSON.stringify(listResponse));
      return;
    }
    const detailMatch = /^\/app\/hook\/deliveries\/(\d+)$/.exec(parsed.pathname);
    if (req.method === 'GET' && detailMatch) {
      const entry = deliveriesById.get(Number(detailMatch[1]));
      if (!entry) { res.statusCode = 404; res.end('{}'); return; }
      res.end(JSON.stringify({ ...entry, url: hookUrl }));
      return;
    }
    const attemptMatch = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(parsed.pathname);
    if (req.method === 'POST' && attemptMatch) {
      const id = Number(attemptMatch[1]);
      redeliveredIds.push(id);
      const entry = deliveriesById.get(id);
      if (replayTarget && entry) {
        const resp = await sendSignedWebhook(
          replayTarget.baseUrl,
          replayTarget.path,
          replayTarget.secret,
          entry.guid,
          entry.event,
          entry.payload,
        );
        assert.equal(resp.status, 200);
      }
      res.statusCode = 202;
      res.end('{}');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const h = await harness(t, undefined, { githubUrl });
  const { admin } = await setup(h);
  const appAcct = await account(admin, { type: 'github_app', app_id: '42', private_key: makePem(), token: undefined });
  // A bot_account must be ignored by GitHub App webhook recovery.
  await account(admin, { type: 'bot_account', name: 'PAT Account', token: 'ghp_test_token_ignored' });
  await repository(admin, appAcct.id, '101');

  hookUrl = `${h.webhook}${appAcct.path}`;
  replayTarget = { baseUrl: h.webhook, path: appAcct.path, secret: appAcct.secret };

  const items = [
    { id: 300, guid: 'guid-pr-open', delivered_at: iso(-60), status_code: null, event: 'pull_request', action: 'opened', repository_id: 101,
      payload: { action: 'opened', repository: { id: 101 }, pull_request: { number: 3, state: 'open', draft: false, head: { sha: 'a'.repeat(40) }, base: { ref: 'main' } } } },
    { id: 200, guid: 'guid-issue-labeled', delivered_at: iso(-120), status_code: 0, event: 'issues', action: 'labeled', repository_id: 101,
      payload: { action: 'labeled', repository: { id: 101 }, issue: { number: 1, state: 'open' }, label: { name: 'bug' } } },
    { id: 100, guid: 'guid-issue-opened', delivered_at: iso(-180), status_code: 502, event: 'issues', action: 'opened', repository_id: 101,
      payload: { action: 'opened', repository: { id: 101 }, issue: { number: 1, state: 'open', title: 'Missed during restart' } } },
  ];
  deliveriesById = new Map(items.map(item => [item.id, item]));
  listResponse = items.map(({ payload: _p, ...summary }) => summary);

  let clock = nowMs;
  const recovery = new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: h.webhook,
    now: () => clock,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: () => {},
  });

  const first = await recovery.runOnce();
  assert.equal(first.accountsScanned, 1);
  assert.equal(first.candidatesFound, 3);
  assert.equal(first.redelivered, 3);
  assert.deepEqual(redeliveredIds, [100, 200, 300], 'must replay oldest-first to preserve causal order');
  assert.ok(authHeaders.length > 0 && authHeaders.every(h => /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(h)));

  // Replayed webhooks landed in local deliveries and processed_deliveries via acceptWebhook.
  for (const guid of ['guid-issue-opened', 'guid-issue-labeled', 'guid-pr-open']) {
    const [pd] = await h.store.pg.sql`SELECT count(*)::int AS n FROM processed_deliveries WHERE delivery_id=${guid}`;
    const [del] = await h.store.pg.sql`SELECT count(*)::int AS n FROM deliveries WHERE delivery_id=${guid} AND status='accepted'`;
    assert.equal(pd.n, 1);
    assert.equal(del.n, 1);
  }
  const attempts = await h.store.pg.sql`SELECT guid, attempts, last_delivery_id::text AS last_delivery_id FROM webhook_recovery_attempts WHERE account_id=${appAcct.id} ORDER BY last_delivery_id`;
  assert.deepEqual(attempts.map(r => [r.guid, Number(r.attempts), String(r.last_delivery_id)]), [
    ['guid-issue-opened', 1, '100'],
    ['guid-issue-labeled', 1, '200'],
    ['guid-pr-open', 1, '300'],
  ]);

  // Even past the retry cooldown, a subsequent sweep sees all 3 guids in local DB and issues zero redeliveries.
  clock += 20 * 60_000;
  redeliveredIds.length = 0;
  const second = await recovery.runOnce();
  assert.equal(second.redelivered, 0);
  assert.equal(second.skippedLocal, 3);
  assert.deepEqual(redeliveredIds, []);
});

test('skips 2xx/3xx/4xx, red-to-green guids, local deliveries rows without processed_deliveries, and still recovers after prior rejected row', async t => {
  const nowMs = Date.parse('2026-12-31T03:00:00.000Z');
  const iso = offsetSec => new Date(nowMs + offsetSec * 1000).toISOString();
  const redeliveredIds = [];
  let hookUrl = '';
  let listResponse = [];

  const githubUrl = await startFakeGithub(t, (req, res) => {
    const parsed = new URL(req.url, 'http://fake');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && parsed.pathname === '/app/hook/config') {
      res.end(JSON.stringify({ url: hookUrl }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/app/hook/deliveries') {
      res.end(JSON.stringify(listResponse));
      return;
    }
    const detail = /^\/app\/hook\/deliveries\/(\d+)$/.exec(parsed.pathname);
    if (req.method === 'GET' && detail) {
      res.end(JSON.stringify({ id: Number(detail[1]), url: hookUrl }));
      return;
    }
    const attempt = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(parsed.pathname);
    if (req.method === 'POST' && attempt) {
      redeliveredIds.push(Number(attempt[1]));
      res.statusCode = 202;
      res.end('{}');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const h = await harness(t, undefined, { githubUrl });
  const { admin } = await setup(h);
  const appAcct = await account(admin, { type: 'github_app', app_id: '43', private_key: makePem(), token: undefined });
  await repository(admin, appAcct.id, '101');
  hookUrl = `https://prod.example.com${appAcct.path}`;

  // Seed one delivery only in `deliveries` (status='accepted', no processed_deliveries row) and one rejected delivery.
  const endpointId = appAcct.path.split('/').at(-1);
  await h.store.pg.sql`INSERT INTO deliveries
    (id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate, received_at, http_status, request_headers, payload, body_complete, response)
    VALUES
    ('rec-accepted', ${appAcct.id}, ${endpointId}, '101', 'guid-local-only', 'issues', 'issue.opened', 'accepted', 0, ${new Date(nowMs - 30_000)}, 200, '{}', ${Buffer.from('{}')}, 1, '{}'),
    ('rec-rejected', ${appAcct.id}, ${endpointId}, NULL, 'guid-prior-reject', 'issues', 'issue.opened', 'invalid_signature', 0, ${new Date(nowMs - 30_000)}, 401, '{}', ${Buffer.from('{}')}, 1, '{}')`;

  listResponse = [
    { id: 10, guid: 'guid-200', delivered_at: iso(-10), status_code: 200, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 11, guid: 'guid-302', delivered_at: iso(-20), status_code: 302, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 12, guid: 'guid-400', delivered_at: iso(-30), status_code: 400, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 13, guid: 'guid-401', delivered_at: iso(-40), status_code: 401, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 14, guid: 'guid-404', delivered_at: iso(-50), status_code: 404, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 15, guid: 'guid-422', delivered_at: iso(-60), status_code: 422, event: 'issues', action: 'opened', repository_id: 101 },
    // Red-to-green: newer 200 cancels older 502 for same guid.
    { id: 16, guid: 'guid-red-to-green', delivered_at: iso(-15), status_code: 200, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 17, guid: 'guid-red-to-green', delivered_at: iso(-70), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
    // Locally accepted in deliveries table -> skip.
    { id: 18, guid: 'guid-local-only', delivered_at: iso(-80), status_code: 503, event: 'issues', action: 'opened', repository_id: 101 },
    // Prior rejected row in deliveries (status='invalid_signature') does NOT suppress recovery of a 502 delivery.
    { id: 19, guid: 'guid-prior-reject', delivered_at: iso(-90), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
  ];

  const recovery = new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    now: () => nowMs,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: () => {},
  });

  const res = await recovery.runOnce();
  assert.equal(res.redelivered, 1);
  assert.equal(res.skippedLocal, 1);
  assert.deepEqual(redeliveredIds, [19]);
});

test('enforces multi-environment URL isolation on both hook config and per-delivery target URL, honoring verifiedOrigin', async t => {
  const nowMs = Date.parse('2026-12-31T03:10:00.000Z');
  const iso = offsetSec => new Date(nowMs + offsetSec * 1000).toISOString();
  let deliveriesListCalls = 0;
  let detailCalls = [];
  const redeliveredIds = [];
  let configUrl = '';
  let detailUrlById = new Map();
  let listResponse = [];

  const githubUrl = await startFakeGithub(t, (req, res) => {
    const parsed = new URL(req.url, 'http://fake');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && parsed.pathname === '/app/hook/config') {
      res.end(JSON.stringify({ url: configUrl }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/app/hook/deliveries') {
      deliveriesListCalls++;
      res.end(JSON.stringify(listResponse));
      return;
    }
    const detail = /^\/app\/hook\/deliveries\/(\d+)$/.exec(parsed.pathname);
    if (req.method === 'GET' && detail) {
      const id = Number(detail[1]);
      detailCalls.push(id);
      res.end(JSON.stringify({ id, url: detailUrlById.get(id) ?? null }));
      return;
    }
    const attempt = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(parsed.pathname);
    if (req.method === 'POST' && attempt) {
      redeliveredIds.push(Number(attempt[1]));
      res.statusCode = 202;
      res.end('{}');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const h = await harness(t, undefined, { githubUrl });
  const { admin } = await setup(h);
  const appAcct = await account(admin, { type: 'github_app', app_id: '44', private_key: makePem(), token: undefined });
  await repository(admin, appAcct.id, '101');

  const logs = [];
  const recovery = new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    now: () => nowMs,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: line => logs.push(line),
  });

  // Case A: App config points to a staging origin -> entire account skipped with one diagnostic log (deduplicated).
  configUrl = `https://staging.example.com${appAcct.path}`;
  const resWrongOrigin = await recovery.runOnce();
  assert.equal(resWrongOrigin.accountsSkippedUrl, 1);
  assert.equal(deliveriesListCalls, 0);
  assert.equal(logs.filter(l => l.includes('origin mismatch')).length, 1);
  await recovery.runOnce();
  assert.equal(logs.filter(l => l.includes('origin mismatch')).length, 1, 'repeated identical mismatch does not spam logs');

  // Case B: App config points to same origin but unknown endpoint -> entire account skipped.
  configUrl = `https://prod.example.com/hooks/github/${appAcct.id}/${'f'.repeat(48)}`;
  const resWrongEndpoint = await recovery.runOnce();
  assert.equal(resWrongEndpoint.accountsSkippedUrl, 1);
  assert.equal(deliveriesListCalls, 0);

  // Case C: App config matches prod, but deliveries include pre-cutover failures targeting old origin / wrong endpoint / missing URL.
  configUrl = `https://prod.example.com${appAcct.path}`;
  listResponse = [
    { id: 301, guid: 'guid-old-origin', delivered_at: iso(-90), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 302, guid: 'guid-inline-wrong-ep', delivered_at: iso(-80), status_code: 502, event: 'issues', action: 'opened', repository_id: 101,
      url: `https://prod.example.com/hooks/github/${appAcct.id}/${'e'.repeat(48)}` },
    { id: 303, guid: 'guid-missing-detail-url', delivered_at: iso(-70), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 304, guid: 'guid-good', delivered_at: iso(-60), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
  ];
  detailUrlById = new Map([
    [301, `https://staging.example.com${appAcct.path}`],
    [303, null],
    [304, `https://prod.example.com${appAcct.path}`],
  ]);

  const resMixed = await recovery.runOnce();
  assert.equal(resMixed.redelivered, 1);
  assert.equal(resMixed.skippedUrl, 3);
  assert.deepEqual(redeliveredIds, [304]);
  assert.ok(!detailCalls.includes(302), 'list item with inline url skips redundant detail fetch');

  // Case D: Wizard verifiedOrigin overrides BOT_PUBLIC_ORIGIN.
  await h.store.settings.set('onboarding.public', { origin: 'https://verified.example.com' });
  deliveriesListCalls = 0;
  const resVerifiedOverride = await recovery.runOnce();
  assert.equal(resVerifiedOverride.accountsSkippedUrl, 1);
  assert.equal(deliveriesListCalls, 0);
});

test('filters noise events and unregistered repositories while keeping control events and completed CI events', async t => {
  const nowMs = Date.parse('2026-12-31T03:20:00.000Z');
  const iso = offsetSec => new Date(nowMs + offsetSec * 1000).toISOString();
  const redeliveredIds = [];
  let hookUrl = '';
  let listResponse = [];

  const githubUrl = await startFakeGithub(t, (req, res) => {
    const parsed = new URL(req.url, 'http://fake');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && parsed.pathname === '/app/hook/config') {
      res.end(JSON.stringify({ url: hookUrl }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/app/hook/deliveries') {
      res.end(JSON.stringify(listResponse));
      return;
    }
    const attempt = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(parsed.pathname);
    if (req.method === 'POST' && attempt) {
      redeliveredIds.push(Number(attempt[1]));
      res.statusCode = 202;
      res.end('{}');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const h = await harness(t, undefined, { githubUrl });
  const { admin } = await setup(h);
  const appAcct = await account(admin, { type: 'github_app', app_id: '45', private_key: makePem(), token: undefined });
  await repository(admin, appAcct.id, '101');
  hookUrl = `https://prod.example.com${appAcct.path}`;

  listResponse = [
    { id: 1, guid: 'g-ping', delivered_at: iso(-100), status_code: 502, event: 'ping', action: null, repository_id: 101, url: hookUrl },
    { id: 2, guid: 'g-job-q', delivered_at: iso(-95), status_code: 502, event: 'workflow_job', action: 'queued', repository_id: 101, url: hookUrl },
    { id: 3, guid: 'g-job-c', delivered_at: iso(-90), status_code: 502, event: 'workflow_job', action: 'completed', repository_id: 101, url: hookUrl },
    { id: 4, guid: 'g-cr-new', delivered_at: iso(-85), status_code: 502, event: 'check_run', action: 'created', repository_id: 101, url: hookUrl },
    { id: 5, guid: 'g-cr-c', delivered_at: iso(-80), status_code: 502, event: 'check_run', action: 'completed', repository_id: 101, url: hookUrl },
    { id: 6, guid: 'g-cs-req', delivered_at: iso(-75), status_code: 502, event: 'check_suite', action: 'requested', repository_id: 101, url: hookUrl },
    { id: 7, guid: 'g-cs-c', delivered_at: iso(-70), status_code: 502, event: 'check_suite', action: 'completed', repository_id: 101, url: hookUrl },
    { id: 8, guid: 'g-unreg', delivered_at: iso(-65), status_code: 502, event: 'issues', action: 'opened', repository_id: 202, url: hookUrl },
    { id: 9, guid: 'g-reg', delivered_at: iso(-60), status_code: 502, event: 'issues', action: 'opened', repository_id: 101, url: hookUrl },
    { id: 10, guid: 'g-install', delivered_at: iso(-55), status_code: 502, event: 'installation', action: 'suspend', repository_id: null, url: hookUrl },
    { id: 11, guid: 'g-member', delivered_at: iso(-50), status_code: 502, event: 'member', action: 'removed', repository_id: 202, url: hookUrl },
    { id: 12, guid: 'g-auth-rev', delivered_at: iso(-45), status_code: 502, event: 'github_app_authorization', action: 'revoked', repository_id: null, url: hookUrl },
  ];

  const recovery = new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    now: () => nowMs,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: () => {},
  });

  const res = await recovery.runOnce();
  assert.equal(res.redelivered, 7);
  assert.deepEqual(redeliveredIds, [3, 5, 7, 9, 10, 11, 12]);
});

test('supports cursor Link pagination, cutoff early stop, maxPages cap, and maxRedeliveries cap', async t => {
  const nowMs = Date.parse('2026-12-31T03:30:00.000Z');
  const iso = offsetMin => new Date(nowMs + offsetMin * 60_000).toISOString();
  const seenCursors = [];
  const redeliveredIds = [];
  let hookUrl = '';
  let pages = new Map();

  let githubUrl = '';
  githubUrl = await startFakeGithub(t, (req, res) => {
    const parsed = new URL(req.url, 'http://fake');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && parsed.pathname === '/app/hook/config') {
      res.end(JSON.stringify({ url: hookUrl }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/app/hook/deliveries') {
      const cursor = parsed.searchParams.get('cursor') || 'page1';
      seenCursors.push(cursor);
      const page = pages.get(cursor);
      if (page?.next) {
        res.setHeader('Link', `<${githubUrl}/app/hook/deliveries?cursor=${page.next}&per_page=100>; rel="next"`);
      }
      res.end(JSON.stringify(page?.items ?? []));
      return;
    }
    const attempt = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(parsed.pathname);
    if (req.method === 'POST' && attempt) {
      redeliveredIds.push(Number(attempt[1]));
      res.statusCode = 202;
      res.end('{}');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const h = await harness(t, undefined, { githubUrl });
  const { admin } = await setup(h);
  const appAcct = await account(admin, { type: 'github_app', app_id: '46', private_key: makePem(), token: undefined });
  await repository(admin, appAcct.id, '101');
  hookUrl = `https://prod.example.com${appAcct.path}`;

  pages = new Map([
    ['page1', {
      next: 'page2',
      items: [
        { id: 404, guid: 'g4', delivered_at: iso(-5), status_code: 502, event: 'issues', action: 'opened', repository_id: 101, url: hookUrl },
      ],
    }],
    ['page2', {
      next: 'page3',
      items: [
        { id: 403, guid: 'g3', delivered_at: iso(-20), status_code: 502, event: 'issues', action: 'opened', repository_id: 101, url: hookUrl },
      ],
    }],
    ['page3', {
      next: 'page4',
      items: [
        { id: 402, guid: 'g2', delivered_at: iso(-40), status_code: 502, event: 'issues', action: 'opened', repository_id: 101, url: hookUrl },
        // Older than 60m lookback -> stops pagination before page4.
        { id: 401, guid: 'g1', delivered_at: iso(-70), status_code: 502, event: 'issues', action: 'opened', repository_id: 101, url: hookUrl },
      ],
    }],
    ['page4', {
      items: [
        { id: 400, guid: 'g0', delivered_at: iso(-90), status_code: 502, event: 'issues', action: 'opened', repository_id: 101, url: hookUrl },
      ],
    }],
  ]);

  // First check maxRedeliveries=2 across 3 pages (stops before page4 due to cutoff).
  const recovery = new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    lookbackMs: 60 * 60_000,
    maxPages: 5,
    maxRedeliveries: 2,
    now: () => nowMs,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: () => {},
  });
  const res = await recovery.runOnce();
  assert.deepEqual(seenCursors, ['page1', 'page2', 'page3'], 'stops after hitting lookback cutoff without fetching page4');
  assert.equal(res.pagesScanned, 3);
  assert.equal(res.redelivered, 2);
  assert.equal(res.skippedBudget, 1);
  assert.deepEqual(redeliveredIds, [402, 403], 'oldest two in-window deliveries redelivered first within budget');

  // Verify maxPages=2 records hitPageCap, persists continuation cursor, and resumes page3 on the next sweep.
  seenCursors.length = 0;
  const capLogs = [];
  const pageCapped = new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    lookbackMs: 60 * 60_000,
    maxPages: 2,
    maxRedeliveries: 10,
    now: () => nowMs,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: line => capLogs.push(line),
  });
  const res2 = await pageCapped.runOnce();
  assert.deepEqual(seenCursors, ['page1', 'page2']);
  assert.equal(res2.pagesScanned, 2);
  assert.equal(res2.accountsHitPageCap, 1);
  assert.ok(capLogs.some(l => l.includes('reached max_pages=2 before lookback cutoff')));
  // g4 (id=404) was left over from budget cap in pass 1 and now gets redelivered; g3 is in cooldown.
  assert.equal(res2.redelivered, 1);
  assert.equal(res2.skippedCooldown, 1);
  assert.deepEqual(redeliveredIds, [402, 403, 404]);

  // Next sweep resumes from saved `page3`, reaches cutoff, clears continuation state, and resumes head scan afterwards.
  seenCursors.length = 0;
  const res3 = await pageCapped.runOnce();
  assert.deepEqual(seenCursors, ['page3']);
  assert.equal(res3.accountsHitPageCap, 0);
  const savedRows = await h.store.pg.sql`SELECT * FROM webhook_recovery_state WHERE account_id=${appAcct.id}`;
  assert.equal(savedRows.length, 0);
});

test('busy App with >500 newer deliveries ahead of an in-window failure recovers it both in one default sweep and across capped sweeps', async t => {
  let clock = Date.parse('2026-12-31T03:45:00.000Z');
  const seenCursors = [];
  const redeliveredIds = [];
  const logs = [];
  let hookUrl = '';
  let rejectSavedCursorOnce = false;

  // Build 6 pages x 100 = 600 deliveries inside the 60-minute lookback window (550 newer 200/noise deliveries ahead of
  // an in-window 502 failure at index 550, followed by an out-of-window delivery at index 599).
  const pages = new Map();
  let githubUrl = '';
  const buildPages = () => {
    pages.clear();
    for (let p = 0; p < 6; p++) {
      const items = [];
      for (let i = 0; i < 100; i++) {
        const globalIdx = p * 100 + i;
        const id = 10_000 - globalIdx;
        if (globalIdx === 550) {
          items.push({
            id,
            guid: 'guid-behind-550-newer',
            delivered_at: new Date(clock - 45 * 60_000).toISOString(),
            status_code: 502,
            event: 'issues',
            action: 'opened',
            repository_id: 101,
            url: hookUrl,
          });
        } else if (globalIdx === 599) {
          items.push({
            id,
            guid: 'guid-older-than-window',
            delivered_at: new Date(clock - 75 * 60_000).toISOString(),
            status_code: 200,
            event: 'push',
            action: null,
            repository_id: 101,
            url: hookUrl,
          });
        } else {
          items.push({
            id,
            guid: `guid-noise-${globalIdx}`,
            delivered_at: new Date(clock - Math.floor((globalIdx / 600) * 40 * 60_000) - 10_000).toISOString(),
            status_code: globalIdx % 3 === 0 ? 502 : 200,
            event: globalIdx % 3 === 0 ? 'workflow_job' : 'check_run',
            action: globalIdx % 3 === 0 ? 'queued' : 'completed',
            repository_id: 101,
            url: hookUrl,
          });
        }
      }
      pages.set(p === 0 ? 'head' : `c${p}`, { items, next: p < 5 ? `c${p + 1}` : null });
    }
  };

  githubUrl = await startFakeGithub(t, (req, res) => {
    const parsed = new URL(req.url, 'http://fake');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && parsed.pathname === '/app/hook/config') {
      res.end(JSON.stringify({ url: hookUrl }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/app/hook/deliveries') {
      const cursor = parsed.searchParams.get('cursor') || 'head';
      seenCursors.push(cursor);
      if (rejectSavedCursorOnce && cursor !== 'head') {
        rejectSavedCursorOnce = false;
        res.statusCode = 422;
        res.end(JSON.stringify({ message: 'Invalid cursor' }));
        return;
      }
      const page = pages.get(cursor);
      if (page?.next) {
        res.setHeader('Link', `<${githubUrl}/app/hook/deliveries?cursor=${page.next}&per_page=100>; rel="next"`);
      }
      res.end(JSON.stringify(page?.items ?? []));
      return;
    }
    const attempt = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(parsed.pathname);
    if (req.method === 'POST' && attempt) {
      redeliveredIds.push(Number(attempt[1]));
      res.statusCode = 202;
      res.end('{}');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const h = await harness(t, undefined, { githubUrl });
  const { admin } = await setup(h);
  const appAcct = await account(admin, { type: 'github_app', app_id: '49', private_key: makePem(), token: undefined });
  await repository(admin, appAcct.id, '101');
  hookUrl = `https://prod.example.com${appAcct.path}`;
  buildPages();

  // Part 1: Default maxPages (50) covers all 6 pages (>500 newer deliveries) in a single sweep and redelivers id=9450.
  const defaultRecovery = new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    lookbackMs: 60 * 60_000,
    now: () => clock,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: line => logs.push(line),
  });
  const singlePass = await defaultRecovery.runOnce();
  assert.equal(singlePass.pagesScanned, 6);
  assert.equal(singlePass.accountsHitPageCap, 0);
  assert.equal(singlePass.redelivered, 1);
  assert.deepEqual(redeliveredIds, [9450]);

  // Reset attempts so Part 2 verifies cross-sweep continuation when maxPages (2) is smaller than the backlog depth (6).
  await h.store.pg.sql`DELETE FROM webhook_recovery_attempts WHERE account_id=${appAcct.id}`;
  redeliveredIds.length = 0;
  seenCursors.length = 0;
  logs.length = 0;

  const cappedRecovery = () => new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    lookbackMs: 60 * 60_000,
    maxPages: 2,
    now: () => clock,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: line => logs.push(line),
  });

  // Sweep 1 (T=0): pages 0..1 hit cap -> warns and saves cursor c2.
  const s1 = await cappedRecovery().runOnce();
  assert.deepEqual(seenCursors, ['head', 'c1']);
  assert.equal(s1.accountsHitPageCap, 1);
  assert.equal(s1.redelivered, 0);
  assert.ok(logs.some(l => l.includes('reached max_pages=2 before lookback cutoff')));

  // Sweep 2 (T=+10m): resumes at c2..c3, still above cutoff -> advances cursor to c4.
  clock += 10 * 60_000;
  seenCursors.length = 0;
  const s2 = await cappedRecovery().runOnce();
  assert.deepEqual(seenCursors, ['c2', 'c3']);
  assert.equal(s2.accountsHitPageCap, 1);
  assert.equal(s2.redelivered, 0);

  // Sweep 3 (T=+20m): resumes at c4..c5, preserves original cutoff, finds and redelivers id=9450 behind 550 newer items!
  clock += 10 * 60_000;
  seenCursors.length = 0;
  const s3 = await cappedRecovery().runOnce();
  assert.deepEqual(seenCursors, ['c4', 'c5']);
  assert.equal(s3.accountsHitPageCap, 0);
  assert.equal(s3.redelivered, 1);
  assert.deepEqual(redeliveredIds, [9450]);
  assert.equal((await h.store.pg.sql`SELECT count(*)::int AS n FROM webhook_recovery_state WHERE account_id=${appAcct.id}`)[0].n, 0);

  // Part 3: an expired/invalid saved cursor (HTTP 422) resets cleanly to head scan without failing the sweep.
  await h.store.pg.sql`INSERT INTO webhook_recovery_state (account_id, resume_cursor, resume_cutoff_at, updated_at)
    VALUES (${appAcct.id}, 'expired-cursor', ${new Date(clock - 60 * 60_000)}, ${new Date(clock)})`;
  seenCursors.length = 0;
  rejectSavedCursorOnce = true;
  const s4 = await cappedRecovery().runOnce();
  assert.deepEqual(seenCursors, ['expired-cursor', 'head', 'c1']);
  assert.equal(s4.erroredAccounts, 0);
  assert.ok(logs.some(l => l.includes('saved resume cursor rejected with HTTP 422')));
});

test('bounds detail URL inspections and persists url_mismatch skips so wrong-URL prefixes never livelock recovery', async t => {
  let clock = Date.parse('2026-12-31T03:50:00.000Z');
  const iso = offsetSec => new Date(clock + offsetSec * 1000).toISOString();
  const detailCalls = [];
  const redeliveredIds = [];
  let hookUrl = '';
  let stagingUrl = '';
  let listResponse = [];
  let detailUrls = new Map();

  const githubUrl = await startFakeGithub(t, (req, res) => {
    const parsed = new URL(req.url, 'http://fake');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && parsed.pathname === '/app/hook/config') {
      res.end(JSON.stringify({ url: hookUrl }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/app/hook/deliveries') {
      res.end(JSON.stringify(listResponse));
      return;
    }
    const detail = /^\/app\/hook\/deliveries\/(\d+)$/.exec(parsed.pathname);
    if (req.method === 'GET' && detail) {
      const id = Number(detail[1]);
      detailCalls.push(id);
      res.end(JSON.stringify({ id, url: detailUrls.get(id) ?? null }));
      return;
    }
    const attempt = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(parsed.pathname);
    if (req.method === 'POST' && attempt) {
      redeliveredIds.push(Number(attempt[1]));
      res.statusCode = 202;
      res.end('{}');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const h = await harness(t, undefined, { githubUrl });
  const { admin } = await setup(h);
  const appAcct = await account(admin, { type: 'github_app', app_id: '50', private_key: makePem(), token: undefined });
  await repository(admin, appAcct.id, '101');
  hookUrl = `https://prod.example.com${appAcct.path}`;
  stagingUrl = `https://staging.example.com${appAcct.path}`;

  // Realistic GitHub list response: NO inline `url` field. 5 older staging failures sit ahead of 2 prod failures.
  listResponse = [
    { id: 807, guid: 'g-prod-2', delivered_at: iso(-10), status_code: 502, event: 'issues', action: 'labeled', repository_id: 101 },
    { id: 806, guid: 'g-prod-1', delivered_at: iso(-20), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 805, guid: 'g-stg-5', delivered_at: iso(-30), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 804, guid: 'g-stg-4', delivered_at: iso(-40), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 803, guid: 'g-stg-3', delivered_at: iso(-50), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 802, guid: 'g-stg-2', delivered_at: iso(-60), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 801, guid: 'g-stg-1', delivered_at: iso(-70), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
  ];
  detailUrls = new Map([
    [801, stagingUrl],
    [802, stagingUrl],
    [803, stagingUrl],
    [804, stagingUrl],
    [805, stagingUrl],
    [806, hookUrl],
    [807, hookUrl],
  ]);

  const makeRecovery = () => new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    maxDetailInspections: 3,
    now: () => clock,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: () => {},
  });

  // Sweep 1: inspects only 3 oldest staging deliveries, persists url_mismatch skip for them, defers remaining 4.
  const r1 = await makeRecovery().runOnce();
  assert.deepEqual(detailCalls, [801, 802, 803]);
  assert.equal(r1.skippedUrl, 3);
  assert.equal(r1.skippedBudget, 4);
  assert.equal(r1.redelivered, 0);

  // Sweep 2: skips 801..803 with zero detail GETs, inspects 804..806 (2 staging + 1 prod), redelivers 806, defers 807.
  detailCalls.length = 0;
  const r2 = await makeRecovery().runOnce();
  assert.deepEqual(detailCalls, [804, 805, 806]);
  assert.equal(r2.skippedUrl, 5);
  assert.equal(r2.redelivered, 1);
  assert.equal(r2.skippedBudget, 1);
  assert.deepEqual(redeliveredIds, [806]);

  // Sweep 3: skips 801..805 with zero detail GETs, skips 806 (cooldown), inspects 807 once and redelivers it.
  detailCalls.length = 0;
  const r3 = await makeRecovery().runOnce();
  assert.deepEqual(detailCalls, [807]);
  assert.equal(r3.skippedUrl, 5);
  assert.equal(r3.skippedCooldown, 1);
  assert.equal(r3.redelivered, 1);
  assert.equal(r3.skippedBudget, 0);
  assert.deepEqual(redeliveredIds, [806, 807]);
  assert.equal((await h.store.pg.sql`SELECT count(*)::int AS n FROM webhook_recovery_state WHERE account_id=${appAcct.id}`)[0].n, 0);
});

test('fresh-head capped scan with budget-deferred candidates stays at head with original cutoff before advancing to nextCursor', async t => {
  let clock = Date.parse('2026-12-31T03:55:00.000Z');
  const startClock = clock;
  const seenCursors = [];
  const redeliveredIds = [];
  let hookUrl = '';
  let githubUrl = '';

  const pages = new Map([
    ['head', {
      next: 'p2',
      items: [
        { id: 906, guid: 'f-6', delivered_at: new Date(startClock - 5 * 60_000).toISOString(), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
        { id: 905, guid: 'f-5', delivered_at: new Date(startClock - 10 * 60_000).toISOString(), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
        { id: 904, guid: 'f-4', delivered_at: new Date(startClock - 15 * 60_000).toISOString(), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
        { id: 903, guid: 'f-3', delivered_at: new Date(startClock - 20 * 60_000).toISOString(), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
      ],
    }],
    ['p2', {
      next: 'p3',
      items: [
        { id: 902, guid: 'f-2', delivered_at: new Date(startClock - 55 * 60_000).toISOString(), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
      ],
    }],
    ['p3', {
      next: null,
      items: [
        { id: 901, guid: 'f-1', delivered_at: new Date(startClock - 58 * 60_000).toISOString(), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
        { id: 900, guid: 'f-old', delivered_at: new Date(startClock - 70 * 60_000).toISOString(), status_code: 200, event: 'push', action: null, repository_id: 101 },
      ],
    }],
  ]);

  githubUrl = await startFakeGithub(t, (req, res) => {
    const parsed = new URL(req.url, 'http://fake');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && parsed.pathname === '/app/hook/config') {
      res.end(JSON.stringify({ url: hookUrl }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/app/hook/deliveries') {
      const cursor = parsed.searchParams.get('cursor') || 'head';
      seenCursors.push(cursor);
      const page = pages.get(cursor);
      if (page?.next) {
        res.setHeader('Link', `<${githubUrl}/app/hook/deliveries?cursor=${page.next}&per_page=100>; rel="next"`);
      }
      res.end(JSON.stringify(page?.items ?? []));
      return;
    }
    const detail = /^\/app\/hook\/deliveries\/(\d+)$/.exec(parsed.pathname);
    if (req.method === 'GET' && detail) {
      res.end(JSON.stringify({ id: Number(detail[1]), url: hookUrl }));
      return;
    }
    const attempt = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(parsed.pathname);
    if (req.method === 'POST' && attempt) {
      redeliveredIds.push(Number(attempt[1]));
      res.statusCode = 202;
      res.end('{}');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const h = await harness(t, undefined, { githubUrl });
  const { admin } = await setup(h);
  const appAcct = await account(admin, { type: 'github_app', app_id: '51', private_key: makePem(), token: undefined });
  await repository(admin, appAcct.id, '101');
  hookUrl = `https://prod.example.com${appAcct.path}`;

  const makeRecovery = () => new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    lookbackMs: 60 * 60_000,
    maxPages: 2,
    maxRedeliveries: 3,
    retryCooldownMs: 30 * 60_000,
    now: () => clock,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: () => {},
  });

  // Sweep 1 (T=0): fresh head scans head+p2 (5 candidates > budget 3), redelivers oldest 3 (902,903,904),
  // defers 905,906, and persists resume_cursor=NULL (head restart) with original cutoff rather than skipping to p3!
  const s1 = await makeRecovery().runOnce();
  assert.deepEqual(seenCursors, ['head', 'p2']);
  assert.equal(s1.redelivered, 3);
  assert.equal(s1.skippedBudget, 2);
  assert.deepEqual(redeliveredIds, [902, 903, 904]);
  const [st1] = await h.store.pg.sql`SELECT resume_cursor, resume_cutoff_at FROM webhook_recovery_state WHERE account_id=${appAcct.id}`;
  assert.equal(st1.resume_cursor, null, 'must keep head restart state instead of skipping deferred candidates');
  assert.equal(new Date(st1.resume_cutoff_at).getTime(), startClock - 60 * 60_000);

  // Sweep 2 (T=+10m): restarts head+p2 using pinned original cutoff, skips 902..904 (cooldown), redelivers remaining
  // 905,906, and ONLY NOW advances saved cursor to p3!
  clock += 10 * 60_000;
  seenCursors.length = 0;
  const s2 = await makeRecovery().runOnce();
  assert.deepEqual(seenCursors, ['head', 'p2']);
  assert.equal(s2.redelivered, 2);
  assert.equal(s2.skippedBudget, 0);
  assert.deepEqual(redeliveredIds, [902, 903, 904, 905, 906]);
  const [st2] = await h.store.pg.sql`SELECT resume_cursor FROM webhook_recovery_state WHERE account_id=${appAcct.id}`;
  assert.equal(st2.resume_cursor, 'p3');

  // Sweep 3 (T=+20m): resumes p3 under pinned original cutoff (even though 901 is now 78m old > 60m), recovers 901,
  // reaches cutoff, and clears continuation state!
  clock += 10 * 60_000;
  seenCursors.length = 0;
  const s3 = await makeRecovery().runOnce();
  assert.deepEqual(seenCursors, ['p3']);
  assert.equal(s3.redelivered, 1);
  assert.deepEqual(redeliveredIds, [902, 903, 904, 905, 906, 901]);
  assert.equal((await h.store.pg.sql`SELECT count(*)::int AS n FROM webhook_recovery_state WHERE account_id=${appAcct.id}`)[0].n, 0);
});

test('enforces persistent retry cooldown & max attempts across restarts, advisory lock exclusion, and RetentionCleanup pruning', async t => {
  let clock = Date.parse('2026-12-31T04:00:00.000Z');
  const redeliveredIds = [];
  let hookUrl = '';
  let listResponse = [];

  const githubUrl = await startFakeGithub(t, (req, res) => {
    const parsed = new URL(req.url, 'http://fake');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && parsed.pathname === '/app/hook/config') {
      res.end(JSON.stringify({ url: hookUrl }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/app/hook/deliveries') {
      res.end(JSON.stringify(listResponse));
      return;
    }
    const attempt = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(parsed.pathname);
    if (req.method === 'POST' && attempt) {
      redeliveredIds.push(Number(attempt[1]));
      res.statusCode = 202;
      res.end('{}');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const h = await harness(t, undefined, { githubUrl });
  const { admin } = await setup(h);
  const appAcct = await account(admin, { type: 'github_app', app_id: '47', private_key: makePem(), token: undefined });
  await repository(admin, appAcct.id, '101');
  hookUrl = `https://prod.example.com${appAcct.path}`;

  listResponse = [
    { id: 501, guid: 'guid-persistent-fail', delivered_at: new Date(clock - 60_000).toISOString(), status_code: 502, event: 'issues', action: 'opened', repository_id: 101, url: hookUrl },
  ];

  const makeRecovery = () => new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    maxAttemptsPerGuid: 3,
    retryCooldownMs: 10 * 60_000,
    now: () => clock,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: () => {},
  });

  // Pass 1 (T=0): 1st redelivery attempt.
  const pass1 = await makeRecovery().runOnce();
  assert.equal(pass1.redelivered, 1);
  assert.deepEqual(redeliveredIds, [501]);

  // Pass 2 (T=+5m, fresh instance simulating restart inside 10m cooldown): skipped by cooldown.
  clock += 5 * 60_000;
  const pass2 = await makeRecovery().runOnce();
  assert.equal(pass2.redelivered, 0);
  assert.equal(pass2.skippedCooldown, 1);
  assert.deepEqual(redeliveredIds, [501]);

  // Pass 3 (T=+11m, past 10m cooldown): 2nd redelivery attempt.
  clock += 6 * 60_000;
  const pass3 = await makeRecovery().runOnce();
  assert.equal(pass3.redelivered, 1);
  assert.deepEqual(redeliveredIds, [501, 501]);

  // Pass 4 (T=+25m, +14m after 2nd attempt — still inside doubled 20m backoff cooldown): skipped by cooldown.
  clock += 14 * 60_000;
  const pass4 = await makeRecovery().runOnce();
  assert.equal(pass4.redelivered, 0);
  assert.equal(pass4.skippedCooldown, 1);
  assert.deepEqual(redeliveredIds, [501, 501]);

  // Pass 5 (T=+32m, +21m after 2nd attempt — past 20m backoff cooldown): 3rd (final) redelivery attempt.
  clock += 7 * 60_000;
  const pass5 = await makeRecovery().runOnce();
  assert.equal(pass5.redelivered, 1);
  assert.deepEqual(redeliveredIds, [501, 501, 501]);

  // Pass 6 (T=+37m, still inside 60m lookback window): capped at maxAttemptsPerGuid=3 regardless of cooldown.
  clock += 5 * 60_000;
  const pass6 = await makeRecovery().runOnce();
  assert.equal(pass6.redelivered, 0);
  assert.equal(pass6.skippedMaxAttempts, 1);
  assert.deepEqual(redeliveredIds, [501, 501, 501]);

  // PostgreSQL session advisory lock held by a separate backend connection prevents overlapping sweeps.
  const lockedConn = await h.store.pg.pool.reserve();
  try {
    const [got] = await lockedConn`SELECT pg_try_advisory_lock(hashtextextended('webhook_recovery:scan', 0)) AS ok`;
    assert.equal(got.ok, true);
    const lockedRes = await makeRecovery().runOnce();
    assert.equal(lockedRes.skipped, 'locked');
  } finally {
    await lockedConn`SELECT pg_advisory_unlock(hashtextextended('webhook_recovery:scan', 0))`.catch(() => {});
    lockedConn.release();
  }

  // RetentionCleanup prunes attempts older than 7 days via index and keeps recent attempts.
  const dayMs = 24 * 3600_000;
  await h.store.pg.sql`INSERT INTO webhook_recovery_attempts (account_id, guid, last_delivery_id, attempts, last_attempt_at)
    VALUES
    (${appAcct.id}, 'guid-old-1', 1, 2, ${new Date(clock - 8 * dayMs)}),
    (${appAcct.id}, 'guid-old-2', 2, 1, ${new Date(clock - 10 * dayMs)})`;

  const cleanup = new RetentionCleanup(h.store, undefined, { now: () => clock, batch: 100 });
  const { result: summary, seen: statements } = await pgStatements(h.store, () => cleanup.run());
  assert.deepEqual(summary.webhook_recovery_attempts, { count: 2, failed: 0 });
  const remaining = await h.store.pg.sql`SELECT guid FROM webhook_recovery_attempts WHERE account_id=${appAcct.id} ORDER BY guid`;
  assert.deepEqual(remaining.map(r => r.guid), ['guid-persistent-fail']);

  const pruneStmt = statements.find(s => s.startsWith('DELETE FROM webhook_recovery_attempts'));
  assert.ok(pruneStmt, 'expected DELETE FROM webhook_recovery_attempts statement');
  const plan = await pgPlan(h.store, pruneStmt, { bitmap: false });
  assert.match(plan, /webhook_recovery_attempts_last_attempt/, plan);
});

test('handles rate limits, network errors, 422 convergence, safeShutdown pause, and graceful close without throwing', async t => {
  const nowMs = Date.parse('2026-12-31T05:00:00.000Z');
  const iso = offsetSec => new Date(nowMs + offsetSec * 1000).toISOString();
  let hookUrl = '';
  let mode = 'rate_limit_429';
  let attemptCalls = 0;

  const githubUrl = await startFakeGithub(t, (req, res) => {
    const parsed = new URL(req.url, 'http://fake');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && parsed.pathname === '/app/hook/config') {
      res.end(JSON.stringify({ url: hookUrl }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/app/hook/deliveries') {
      if (mode === 'rate_limit_429') {
        res.statusCode = 429;
        res.setHeader('Retry-After', '60');
        res.end(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }));
        return;
      }
      if (mode === 'pacer_deferred') {
        res.end(JSON.stringify([
          { id: 701, guid: 'guid-def-1', delivered_at: iso(-120), status_code: 502, event: 'issues', action: 'opened', repository_id: 101, url: hookUrl },
          { id: 702, guid: 'guid-def-2', delivered_at: iso(-60), status_code: 502, event: 'issues', action: 'labeled', repository_id: 101, url: hookUrl },
        ]));
        return;
      }
      res.end(JSON.stringify([
        { id: 601, guid: 'guid-422', delivered_at: iso(-60), status_code: 502, event: 'issues', action: 'opened', repository_id: 101, url: hookUrl },
      ]));
      return;
    }
    if (req.method === 'POST' && parsed.pathname === '/app/hook/deliveries/701/attempts') {
      res.statusCode = 202;
      res.end('{}');
      return;
    }
    if (req.method === 'POST' && parsed.pathname === '/app/hook/deliveries/601/attempts') {
      attemptCalls++;
      res.statusCode = 422;
      res.end(JSON.stringify({ message: 'Validation Failed' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const h = await harness(t, undefined, { githubUrl });
  const { admin } = await setup(h);
  const appAcct = await account(admin, { type: 'github_app', app_id: '48', private_key: makePem(), token: undefined });
  await repository(admin, appAcct.id, '101');
  hookUrl = `https://prod.example.com${appAcct.path}`;

  // 1. Pre-blocked bucket triggers GithubPacerBlockedError -> gracefully reported without hitting network.
  await recordRateLimit(h.store, appBucket(appAcct.id), 'core', {
    quota: 5000,
    remaining: 0,
    used: 5000,
    reset_at: Date.now() + 300_000,
  });
  const blockedRecovery = new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    now: () => nowMs,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: () => {},
  });
  const blockedRes = await blockedRecovery.runOnce();
  assert.equal(blockedRes.rateLimitedAccounts, 1);
  assert.equal(blockedRes.redelivered, 0);

  // Clear rate limit block so 429 response path is tested.
  await h.store.pg.sql`DELETE FROM github_rate_limits WHERE bucket=${appBucket(appAcct.id).key}`;
  mode = 'rate_limit_429';
  const r429 = await blockedRecovery.runOnce();
  assert.equal(r429.rateLimitedAccounts, 1);

  // Clear rate limit block and test network failure (GithubGatewayNetworkError).
  await h.store.pg.sql`DELETE FROM github_rate_limits WHERE bucket=${appBucket(appAcct.id).key}`;
  const netRecovery = new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    now: () => nowMs,
    fetcher: async () => { throw new Error('ECONNRESET'); },
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: () => {},
  });
  const rNet = await netRecovery.runOnce();
  assert.equal(rNet.erroredAccounts, 1);

  // 2b. GithubPacerDeferredError on second write halts gently without throwing.
  mode = 'pacer_deferred';
  const deferredRecovery = new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    now: () => nowMs,
    pacingConfig: {
      ...DISABLED_GITHUB_PACING,
      minWriteIntervalMs: 60_000,
      maxInlineWaitMs: 1,
    },
    log: () => {},
  });
  const deferredRes = await deferredRecovery.runOnce();
  assert.equal(deferredRes.redelivered, 1);
  assert.equal(deferredRes.rateLimitedAccounts, 1);

  // 422 from POST /attempts records attempt so it stops retrying after maxAttemptsPerGuid=1.
  mode = 'return_422';
  const r422Recovery = new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    maxAttemptsPerGuid: 1,
    retryCooldownMs: 0,
    now: () => nowMs,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: () => {},
  });
  const r422First = await r422Recovery.runOnce();
  assert.equal(r422First.redelivered, 0);
  assert.equal(attemptCalls, 1);
  const r422Second = await r422Recovery.runOnce();
  assert.equal(r422Second.skippedMaxAttempts, 1);
  assert.equal(attemptCalls, 1);

  // safeShutdown pausing skips sweeps cleanly.
  safeShutdown.begin({ waitMs: 5000, by: 'test' });
  t.after(() => safeShutdown.cancel('test'));
  const pausedRes = await r422Recovery.runOnce();
  assert.equal(pausedRes.skipped, 'pausing');
  safeShutdown.cancel('test');

  // start() + close() arms and tears down timers cleanly.
  const lifecycle = new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    startupDelayMs: 60_000,
    intervalMs: 60_000,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: () => {},
  });
  lifecycle.start();
  await lifecycle.close();
  const afterClose = await lifecycle.runOnce();
  assert.equal(afterClose.skipped, 'stopped');
});

test('preserves 19-digit 64-bit delivery IDs end-to-end across raw JSON, URL paths, PG BIGINT, and url_mismatch re-checks', async t => {
  let clock = Date.parse('2026-12-31T06:00:00.000Z');
  const iso = offsetSec => new Date(clock + offsetSec * 1000).toISOString();
  const detailIds = [];
  const redeliveredIds = [];
  let hookUrl = '';
  let stagingUrl = '';
  let rawListBody = '[]';
  let detailUrlById = new Map();

  // Raw fake GitHub server keeping IDs as exact decimal strings (never passing 19-digit IDs through JS Number).
  const githubUrl = await startFakeGithub(t, (req, res) => {
    const parsed = new URL(req.url, 'http://fake');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && parsed.pathname === '/app/hook/config') {
      res.end(JSON.stringify({ url: hookUrl }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/app/hook/deliveries') {
      res.end(rawListBody);
      return;
    }
    const detail = /^\/app\/hook\/deliveries\/(\d+)$/.exec(parsed.pathname);
    if (req.method === 'GET' && detail) {
      const id = detail[1];
      detailIds.push(id);
      const url = detailUrlById.get(id) ?? null;
      res.end(`{"id":${id},"url":${JSON.stringify(url)}}`);
      return;
    }
    const attempt = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(parsed.pathname);
    if (req.method === 'POST' && attempt) {
      redeliveredIds.push(attempt[1]);
      res.statusCode = 202;
      res.end('{}');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const h = await harness(t, undefined, { githubUrl });
  const { admin } = await setup(h);
  const appAcct = await account(admin, { type: 'github_app', app_id: '52', private_key: makePem(), token: undefined });
  // Register a >MAX_SAFE_INTEGER repository ID to verify 64-bit repository_id preservation as well.
  const largeRepoId = '9007199254740993';
  await repository(admin, appAcct.id, largeRepoId);
  hookUrl = `https://prod.example.com${appAcct.path}`;
  stagingUrl = `https://staging.example.com${appAcct.path}`;

  // Adjacent 19-digit IDs that collide to the exact same float64 (3862680830706983000) under plain JSON.parse:
  // - g-pair shares timestamp: ...912 (502) and ...913 (503) -> must select exact ...913.
  // - g-tie-hi (...915) and g-tie-lo (...914) share timestamp -> must replay ...914 before ...915.
  // - g-wrong-url-max uses exact signed PG BIGINT max (9223372036854775807) targeting stagingUrl -> persisted skip.
  // - g-wrong-url-upgrade initially fails on ...916 (stagingUrl), then sweep 2 sees adjacent ...917 (hookUrl)
  //   which collides in float64 with ...916 -> proves exact string equality triggers re-inspection and redelivery!
  // - g-overflow (9223372036854775808 = INT64_MAX + 1) -> discarded fail-closed.
  const id912 = '3862680830706982912';
  const id913 = '3862680830706982913';
  const id914 = '3862680830706982914';
  const id915 = '3862680830706982915';
  const id916 = '3862680830706982916';
  const id917 = '3862680830706982917';
  const idInt64Max = '9223372036854775807';
  const idOverflow = '9223372036854775808';

  assert.equal(JSON.parse(id912), JSON.parse(id913));
  assert.equal(JSON.parse(id916), JSON.parse(id917));

  const tPair = iso(-180);
  const tTie = iso(-120);
  const tSkipMax = iso(-90);
  const tUpgrade = iso(-60);
  const tOverflow = iso(-30);

  rawListBody = `[
    {"id":${idOverflow},"guid":"g-overflow","delivered_at":"${tOverflow}","status_code":502,"event":"issues","action":"opened","repository_id":${largeRepoId}},
    {"id":${id916},"guid":"g-wrong-url-upgrade","delivered_at":"${tUpgrade}","status_code":502,"event":"issues","action":"opened","repository_id":${largeRepoId}},
    {"id":${idInt64Max},"guid":"g-wrong-url-max","delivered_at":"${tSkipMax}","status_code":502,"event":"issues","action":"opened","repository_id":${largeRepoId}},
    {"id":${id915},"guid":"g-tie-hi","delivered_at":"${tTie}","status_code":502,"event":"issues","action":"labeled","repository_id":${largeRepoId}},
    {"id":${id914},"guid":"g-tie-lo","delivered_at":"${tTie}","status_code":502,"event":"issues","action":"opened","repository_id":${largeRepoId}},
    {"id":${id913},"guid":"g-pair","delivered_at":"${tPair}","status_code":503,"event":"issues","action":"opened","repository_id":${largeRepoId}},
    {"id":${id912},"guid":"g-pair","delivered_at":"${tPair}","status_code":502,"event":"issues","action":"opened","repository_id":${largeRepoId}}
  ]`;

  detailUrlById = new Map([
    [id913, hookUrl],
    [id914, hookUrl],
    [id915, hookUrl],
    [idInt64Max, stagingUrl],
    [id916, stagingUrl],
    [id917, hookUrl],
  ]);

  const makeRecovery = () => new WebhookRecovery(h.store, {
    apiUrl: githubUrl,
    publicOrigin: 'https://prod.example.com',
    retryCooldownMs: 10 * 60_000,
    now: () => clock,
    pacingConfig: { ...DISABLED_GITHUB_PACING },
    log: () => {},
  });

  // Sweep 1: exact 19-digit IDs hit detail & attempt URLs, PG BIGINT stores exact values, INT64_MAX+1 is discarded.
  const r1 = await makeRecovery().runOnce();
  assert.equal(r1.discardedRecords, 1);
  assert.equal(r1.candidatesFound, 5);
  assert.equal(r1.redelivered, 3);
  assert.equal(r1.skippedUrl, 2);
  assert.deepEqual(detailIds, [id913, id914, id915, idInt64Max, id916]);
  assert.deepEqual(redeliveredIds, [id913, id914, id915]);

  // Verify PostgreSQL BIGINT stored all exact 19-digit delivery IDs without rounding.
  const rows1 = await h.store.pg.sql`
    SELECT guid, attempts, last_delivery_id::text AS last_delivery_id, skip_reason
    FROM webhook_recovery_attempts
    WHERE account_id = ${appAcct.id}
    ORDER BY last_delivery_id`;
  assert.deepEqual(rows1.map(r => [r.guid, Number(r.attempts), String(r.last_delivery_id), r.skip_reason]), [
    ['g-pair', 1, id913, null],
    ['g-tie-lo', 1, id914, null],
    ['g-tie-hi', 1, id915, null],
    ['g-wrong-url-upgrade', 0, id916, 'url_mismatch'],
    ['g-wrong-url-max', 0, idInt64Max, 'url_mismatch'],
  ]);

  // Sweep 2 (inside cooldown): reading back 19-digit PG BIGINT rows must NOT throw parseInt8 RangeError.
  // - g-pair, g-tie-lo, g-tie-hi hit cooldown with 0 detail calls.
  // - g-wrong-url-max (9223372036854775807) stays skipped with 0 detail calls.
  // - g-wrong-url-upgrade now gets an adjacent newer delivery id917 (...917) with matching hookUrl -> must NOT be
  //   confused with id916 (...916); re-inspects detail once and redelivers exact id917!
  detailIds.length = 0;
  redeliveredIds.length = 0;
  clock += 60_000;
  rawListBody = `[
    {"id":${id917},"guid":"g-wrong-url-upgrade","delivered_at":"${iso(-10)}","status_code":502,"event":"issues","action":"opened","repository_id":${largeRepoId}},
    {"id":${id916},"guid":"g-wrong-url-upgrade","delivered_at":"${tUpgrade}","status_code":502,"event":"issues","action":"opened","repository_id":${largeRepoId}},
    {"id":${idInt64Max},"guid":"g-wrong-url-max","delivered_at":"${tSkipMax}","status_code":502,"event":"issues","action":"opened","repository_id":${largeRepoId}},
    {"id":${id915},"guid":"g-tie-hi","delivered_at":"${tTie}","status_code":502,"event":"issues","action":"labeled","repository_id":${largeRepoId}},
    {"id":${id914},"guid":"g-tie-lo","delivered_at":"${tTie}","status_code":502,"event":"issues","action":"opened","repository_id":${largeRepoId}},
    {"id":${id913},"guid":"g-pair","delivered_at":"${tPair}","status_code":503,"event":"issues","action":"opened","repository_id":${largeRepoId}}
  ]`;

  const r2 = await makeRecovery().runOnce();
  assert.equal(r2.erroredAccounts, 0);
  assert.equal(r2.skippedCooldown, 3);
  assert.equal(r2.skippedUrl, 1);
  assert.equal(r2.redelivered, 1);
  assert.deepEqual(detailIds, [id917]);
  assert.deepEqual(redeliveredIds, [id917]);

  const [upgraded] = await h.store.pg.sql`
    SELECT attempts, last_delivery_id::text AS last_delivery_id, skip_reason
    FROM webhook_recovery_attempts
    WHERE account_id = ${appAcct.id} AND guid = 'g-wrong-url-upgrade'`;
  assert.deepEqual([Number(upgraded.attempts), String(upgraded.last_delivery_id), upgraded.skip_reason], [1, id917, null]);
});
