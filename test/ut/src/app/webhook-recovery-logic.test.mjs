import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WEBHOOK_RECOVERY_ENABLED,
  DEFAULT_WEBHOOK_RECOVERY_INTERVAL_MS,
  DEFAULT_WEBHOOK_RECOVERY_LOOKBACK_MS,
  DEFAULT_WEBHOOK_RECOVERY_MAX_PAGES,
  DEFAULT_WEBHOOK_RECOVERY_STARTUP_DELAY_MS,
  evaluateInstanceEndpointUrl,
  isSuccessfulDeliveryStatus,
  isTransientDeliveryFailure,
  isWebhookControlEvent,
  isWebhookNoiseDelivery,
  matchesInstanceEndpointUrl,
  MAX_NODE_TIMER_MS,
  MAX_WEBHOOK_RECOVERY_INTERVAL_MS,
  MAX_WEBHOOK_RECOVERY_LOOKBACK_MS,
  MAX_WEBHOOK_RECOVERY_MAX_PAGES,
  MAX_WEBHOOK_RECOVERY_STARTUP_DELAY_MS,
  parseNextDeliveryCursor,
  retryCooldownForAttempt,
  selectRecoveryCandidates,
  selectRecoveryCandidatesWithStats,
  webhookRecoveryConfigFromEnv,
} from '../../../../dist/app/webhook-recovery.js';

test('isTransientDeliveryFailure matches only missing/0 or >= 500 status codes', () => {
  for (const code of [null, undefined, '', 0, '0', 500, 502, 503, 504, 520, 524]) {
    assert.equal(isTransientDeliveryFailure(code), true, `expected transient for ${String(code)}`);
  }
  for (const code of [200, 201, 202, 204, 301, 302, 307, 400, 401, 403, 404, 408, 413, 422, 429]) {
    assert.equal(isTransientDeliveryFailure(code), false, `expected non-transient for ${String(code)}`);
  }
  assert.equal(isSuccessfulDeliveryStatus(200), true);
  assert.equal(isSuccessfulDeliveryStatus(202), true);
  assert.equal(isSuccessfulDeliveryStatus(299), true);
  assert.equal(isSuccessfulDeliveryStatus(301), false);
  assert.equal(isSuccessfulDeliveryStatus(0), false);
  assert.equal(isSuccessfulDeliveryStatus(null), false);
});

test('isWebhookNoiseDelivery and isWebhookControlEvent classify list items accurately', () => {
  assert.equal(isWebhookNoiseDelivery('ping', null), true);
  assert.equal(isWebhookNoiseDelivery('', null), true);
  assert.equal(isWebhookNoiseDelivery('workflow_job', 'queued'), true);
  assert.equal(isWebhookNoiseDelivery('workflow_job', 'in_progress'), true);
  assert.equal(isWebhookNoiseDelivery('workflow_job', 'completed'), false);
  assert.equal(isWebhookNoiseDelivery('check_run', 'created'), true);
  assert.equal(isWebhookNoiseDelivery('check_run', 'rerequested'), true);
  assert.equal(isWebhookNoiseDelivery('check_run', 'completed'), false);
  assert.equal(isWebhookNoiseDelivery('check_suite', 'requested'), true);
  assert.equal(isWebhookNoiseDelivery('check_suite', 'completed'), false);
  assert.equal(isWebhookNoiseDelivery('workflow_run', 'requested'), false);
  assert.equal(isWebhookNoiseDelivery('issues', 'opened'), false);
  assert.equal(isWebhookNoiseDelivery('pull_request', 'synchronize'), false);
  assert.equal(isWebhookNoiseDelivery('status', null), false);

  for (const ev of ['installation', 'installation_repositories', 'installation_target', 'github_app_authorization', 'organization', 'member', 'membership', 'team']) {
    assert.equal(isWebhookControlEvent(ev), true, `expected control event: ${ev}`);
  }
  for (const ev of ['issues', 'pull_request', 'push', 'workflow_run', 'check_run', 'status']) {
    assert.equal(isWebhookControlEvent(ev), false, `expected non-control event: ${ev}`);
  }
});

test('matchesInstanceEndpointUrl enforces account/endpoint path and optional origin isolation', () => {
  const acct = 'a'.repeat(48);
  const ep = 'b'.repeat(48);
  const eps = new Set([ep]);

  assert.equal(matchesInstanceEndpointUrl(`https://prod.example.com/hooks/github/${acct}/${ep}`, acct, eps), true);
  assert.equal(matchesInstanceEndpointUrl(`https://prod.example.com/hooks/github/${acct}/${ep}`, acct, eps, 'https://prod.example.com'), true);
  // Different origin when expectedOrigin is configured -> rejected.
  assert.equal(matchesInstanceEndpointUrl(`https://staging.example.com/hooks/github/${acct}/${ep}`, acct, eps, 'https://prod.example.com'), false);
  assert.equal(matchesInstanceEndpointUrl(`http://prod.example.com/hooks/github/${acct}/${ep}`, acct, eps, 'https://prod.example.com'), false);
  // Wrong account, unknown endpoint, extra path segment, trailing slash, query, hash, credentials, invalid URL.
  assert.equal(matchesInstanceEndpointUrl(`https://prod.example.com/hooks/github/${'c'.repeat(48)}/${ep}`, acct, eps), false);
  assert.equal(matchesInstanceEndpointUrl(`https://prod.example.com/hooks/github/${acct}/${'d'.repeat(48)}`, acct, eps), false);
  assert.equal(matchesInstanceEndpointUrl(`https://prod.example.com/hooks/github/${acct}/${ep}/`, acct, eps), false);
  assert.equal(matchesInstanceEndpointUrl(`https://prod.example.com/hooks/github/${acct}/${ep}/extra`, acct, eps), false);
  assert.equal(matchesInstanceEndpointUrl(`https://prod.example.com/hooks/github/${acct}/${ep}?x=1`, acct, eps), false);
  assert.equal(matchesInstanceEndpointUrl(`https://prod.example.com/hooks/github/${acct}/${ep}#frag`, acct, eps), false);
  assert.equal(matchesInstanceEndpointUrl(`https://user:pass@prod.example.com/hooks/github/${acct}/${ep}`, acct, eps), false);
  assert.equal(matchesInstanceEndpointUrl(`ftp://prod.example.com/hooks/github/${acct}/${ep}`, acct, eps), false);
  assert.equal(matchesInstanceEndpointUrl('not-a-url', acct, eps), false);
  assert.equal(matchesInstanceEndpointUrl('', acct, eps), false);
  assert.equal(matchesInstanceEndpointUrl(null, acct, eps), false);
});

test('parseNextDeliveryCursor parses valid same-origin Link headers and rejects off-origin/non-delivery links', () => {
  assert.equal(
    parseNextDeliveryCursor(
      '<https://api.github.com/app/hook/deliveries?cursor=v1_abc123&per_page=100>; rel="next", <https://api.github.com/app/hook/deliveries?cursor=v1_prev>; rel="prev"',
      'https://api.github.com',
    ),
    'v1_abc123',
  );
  assert.equal(
    parseNextDeliveryCursor(
      '<http://127.0.0.1:18080/app/hook/deliveries?per_page=100&cursor=page-2>; rel=next',
      'http://127.0.0.1:18080',
    ),
    'page-2',
  );
  assert.equal(
    parseNextDeliveryCursor(
      '<https://ghe.example.com/api/v3/app/hook/deliveries?cursor=ghe-2>; rel="next"',
      'https://ghe.example.com/api/v3',
    ),
    'ghe-2',
  );
  // Off-origin link is refused.
  assert.equal(
    parseNextDeliveryCursor(
      '<https://evil.example.com/app/hook/deliveries?cursor=steal>; rel="next"',
      'https://api.github.com',
    ),
    null,
  );
  // Non-deliveries path or missing cursor or prev-only link returns null.
  assert.equal(
    parseNextDeliveryCursor('<https://api.github.com/app/installations?cursor=x>; rel="next"', 'https://api.github.com'),
    null,
  );
  assert.equal(
    parseNextDeliveryCursor('<https://api.github.com/app/hook/deliveries?cursor=v1_prev>; rel="prev"', 'https://api.github.com'),
    null,
  );
  assert.equal(parseNextDeliveryCursor(null, 'https://api.github.com'), null);
});

test('selectRecoveryCandidates deduplicates by guid, filters noise/unregistered repos, and preserves causal order', () => {
  const baseMs = Date.parse('2026-12-31T02:00:00.000Z');
  const iso = offsetSec => new Date(baseMs + offsetSec * 1000).toISOString();
  const registeredRepoIds = new Set(['101']);

  const deliveries = [
    // Newest-first as returned by GitHub GET /app/hook/deliveries.
    // Same guid succeeded later -> skip.
    { id: 20, guid: 'g-recovered', delivered_at: iso(50), status_code: 200, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 19, guid: 'g-recovered', delivered_at: iso(10), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
    // Same guid failed 502 then got explicit 401 -> skip (non-transient terminal latest).
    { id: 18, guid: 'g-later-401', delivered_at: iso(45), status_code: 401, event: 'issues', action: 'opened', repository_id: 101 },
    { id: 17, guid: 'g-later-401', delivered_at: iso(15), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
    // Noise events -> skip.
    { id: 16, guid: 'g-ping', delivered_at: iso(40), status_code: 502, event: 'ping', action: null, repository_id: 101 },
    { id: 15, guid: 'g-job-queued', delivered_at: iso(39), status_code: 502, event: 'workflow_job', action: 'queued', repository_id: 101 },
    { id: 14, guid: 'g-check-created', delivered_at: iso(38), status_code: 503, event: 'check_run', action: 'created', repository_id: 101 },
    { id: 13, guid: 'g-suite-req', delivered_at: iso(37), status_code: 504, event: 'check_suite', action: 'requested', repository_id: 101 },
    // Unregistered repo regular event -> skip.
    { id: 12, guid: 'g-unreg', delivered_at: iso(36), status_code: 502, event: 'issues', action: 'opened', repository_id: 999 },
    // Unregistered repo control event -> keep!
    { id: 11, guid: 'g-member-ctrl', delivered_at: iso(35), status_code: 502, event: 'member', action: 'removed', repository_id: 999 },
    // Completed CI event on registered repo -> keep!
    { id: 10, guid: 'g-check-done', delivered_at: iso(30), status_code: 0, event: 'check_run', action: 'completed', repository_id: 101 },
    // Causal pair: issues.labeled failed AFTER issues.opened, while issues.opened failed twice (id=5 at +10s, id=9 at +25s).
    { id: 9, guid: 'g-opened', delivered_at: iso(25), status_code: 503, event: 'issues', action: 'opened', repository_id: 101, redelivery: true },
    { id: 8, guid: 'g-labeled', delivered_at: iso(20), status_code: null, event: 'issues', action: 'labeled', repository_id: 101 },
    { id: 5, guid: 'g-opened', delivered_at: iso(10), status_code: 502, event: 'issues', action: 'opened', repository_id: 101, redelivery: false },
    // Outside lookback window -> skip.
    { id: 2, guid: 'g-too-old', delivered_at: iso(-120), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
  ];

  const selected = selectRecoveryCandidates(deliveries, { cutoffMs: baseMs, registeredRepoIds });
  assert.deepEqual(
    selected.map(c => ({ guid: c.guid, deliveryId: c.deliveryId, event: c.event, action: c.action })),
    [
      // g-opened has earliest failure at +10s (so ordered before g-labeled at +20s) and uses latest failed delivery id=9.
      { guid: 'g-opened', deliveryId: 9, event: 'issues', action: 'opened' },
      { guid: 'g-labeled', deliveryId: 8, event: 'issues', action: 'labeled' },
      { guid: 'g-check-done', deliveryId: 10, event: 'check_run', action: 'completed' },
      { guid: 'g-member-ctrl', deliveryId: 11, event: 'member', action: 'removed' },
    ],
  );
});

test('webhookRecoveryConfigFromEnv parses defaults, valid overrides, and rejects invalid or overflowing values', () => {
  assert.deepEqual(webhookRecoveryConfigFromEnv({}), {
    enabled: DEFAULT_WEBHOOK_RECOVERY_ENABLED,
    startupDelayMs: DEFAULT_WEBHOOK_RECOVERY_STARTUP_DELAY_MS,
    intervalMs: DEFAULT_WEBHOOK_RECOVERY_INTERVAL_MS,
    lookbackMs: DEFAULT_WEBHOOK_RECOVERY_LOOKBACK_MS,
    maxPages: DEFAULT_WEBHOOK_RECOVERY_MAX_PAGES,
  });
  assert.deepEqual(
    webhookRecoveryConfigFromEnv({
      BOT_WEBHOOK_RECOVERY_ENABLED: 'false',
      BOT_WEBHOOK_RECOVERY_STARTUP_DELAY_MS: '0',
      BOT_WEBHOOK_RECOVERY_INTERVAL_MS: '0',
      BOT_WEBHOOK_RECOVERY_LOOKBACK_MS: '120000',
      BOT_WEBHOOK_RECOVERY_MAX_PAGES: '100',
    }),
    { enabled: false, startupDelayMs: 0, intervalMs: 0, lookbackMs: 120_000, maxPages: 100 },
  );
  assert.throws(() => webhookRecoveryConfigFromEnv({ BOT_WEBHOOK_RECOVERY_ENABLED: 'maybe' }));
  assert.throws(() => webhookRecoveryConfigFromEnv({ BOT_WEBHOOK_RECOVERY_INTERVAL_MS: '5000' }));
  assert.throws(() => webhookRecoveryConfigFromEnv({ BOT_WEBHOOK_RECOVERY_INTERVAL_MS: String(MAX_WEBHOOK_RECOVERY_INTERVAL_MS + 1) }));
  assert.throws(() => webhookRecoveryConfigFromEnv({ BOT_WEBHOOK_RECOVERY_INTERVAL_MS: String(MAX_NODE_TIMER_MS + 1) }));
  assert.throws(() => webhookRecoveryConfigFromEnv({ BOT_WEBHOOK_RECOVERY_LOOKBACK_MS: '5000' }));
  assert.throws(() => webhookRecoveryConfigFromEnv({ BOT_WEBHOOK_RECOVERY_LOOKBACK_MS: String(MAX_WEBHOOK_RECOVERY_LOOKBACK_MS + 1) }));
  assert.throws(() => webhookRecoveryConfigFromEnv({ BOT_WEBHOOK_RECOVERY_STARTUP_DELAY_MS: '-1' }));
  assert.throws(() => webhookRecoveryConfigFromEnv({ BOT_WEBHOOK_RECOVERY_STARTUP_DELAY_MS: String(MAX_WEBHOOK_RECOVERY_STARTUP_DELAY_MS + 1) }));
  assert.throws(() => webhookRecoveryConfigFromEnv({ BOT_WEBHOOK_RECOVERY_STARTUP_DELAY_MS: String(MAX_NODE_TIMER_MS + 1) }));
  assert.throws(() => webhookRecoveryConfigFromEnv({ BOT_WEBHOOK_RECOVERY_MAX_PAGES: '0' }));
  assert.throws(() => webhookRecoveryConfigFromEnv({ BOT_WEBHOOK_RECOVERY_MAX_PAGES: String(MAX_WEBHOOK_RECOVERY_MAX_PAGES + 1) }));
});

test('retryCooldownForAttempt backs off exponentially and caps safely', () => {
  const tenMin = 10 * 60_000;
  assert.equal(retryCooldownForAttempt(0, tenMin), 0);
  assert.equal(retryCooldownForAttempt(1, tenMin), tenMin);
  assert.equal(retryCooldownForAttempt(2, tenMin), 20 * 60_000);
  assert.equal(retryCooldownForAttempt(3, tenMin), 40 * 60_000);
  assert.equal(retryCooldownForAttempt(4, tenMin), 60 * 60_000);
  assert.equal(retryCooldownForAttempt(10, tenMin), 60 * 60_000);
  assert.equal(retryCooldownForAttempt(2, 0), 0);
});

test('selectRecoveryCandidatesWithStats counts unsafe-integer and malformed records and evaluateInstanceEndpointUrl explains mismatches', () => {
  const baseMs = Date.parse('2026-12-31T02:00:00.000Z');
  const res = selectRecoveryCandidatesWithStats(
    [
      { id: Number.MAX_SAFE_INTEGER + 2, guid: 'g-unsafe', delivered_at: new Date(baseMs + 1000).toISOString(), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
      { id: 1, guid: '', delivered_at: new Date(baseMs + 2000).toISOString(), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
      { id: 2, guid: 'g-bad-time', delivered_at: 'not-a-date', status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
      { id: 3, guid: 'g-valid', delivered_at: new Date(baseMs + 3000).toISOString(), status_code: 502, event: 'issues', action: 'opened', repository_id: 101 },
    ],
    { cutoffMs: baseMs, registeredRepoIds: new Set(['101']) },
  );
  assert.equal(res.discarded, 3);
  assert.deepEqual(res.candidates.map(c => c.guid), ['g-valid']);

  const acct = 'a'.repeat(48);
  const ep = 'b'.repeat(48);
  const eps = new Set([ep]);
  assert.deepEqual(evaluateInstanceEndpointUrl('', acct, eps, 'https://prod.example.com'), { ok: false, reason: 'missing_url' });
  assert.deepEqual(evaluateInstanceEndpointUrl(`https://other.example.com/hooks/github/${acct}/${ep}`, acct, eps, 'https://prod.example.com'), {
    ok: false,
    reason: 'origin_mismatch',
    actualOrigin: 'https://other.example.com',
  });
  assert.deepEqual(evaluateInstanceEndpointUrl(`https://prod.example.com/hooks/github/${acct}/${'c'.repeat(48)}`, acct, eps, 'https://prod.example.com'), {
    ok: false,
    reason: 'endpoint_mismatch',
    actualOrigin: 'https://prod.example.com',
  });
});
