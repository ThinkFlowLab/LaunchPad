import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ANTIGRAVITY_TOKEN_REL_PATH,
  buildAntigravityPlaceholderToken,
  extractOAuthUrl,
  normalizeAuthCodeInput,
  parseAntigravityAcpModelOptions,
  parseAntigravityAcpThoughtLevel,
  parseAntigravityModelsOutput,
  parseAntigravityTokenDir,
  parseAntigravityUsageJson,
  probeAntigravityAcpModels,
  writeAntigravityTokenDir,
} from '../../../../dist/subscriptions/antigravity.js';
import { parseAntigravityRelayRoute } from '../../../../dist/subscriptions/gateway.js';

test('extractOAuthUrl parses Google OAuth URLs, strips ANSI escapes and trailing punctuation', () => {
  const sample = '\x1b[32mOpen this URL in your browser:\x1b[0m\n  https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&scope=openid+email.\n';
  assert.equal(
    extractOAuthUrl(sample),
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&scope=openid+email',
  );
  assert.equal(extractOAuthUrl('no link here'), null);
});

test('normalizeAuthCodeInput validates and trims codes / callback URLs while rejecting control characters', () => {
  assert.equal(normalizeAuthCodeInput('  4/0AbCdEfGh  '), '4/0AbCdEfGh');
  assert.equal(normalizeAuthCodeInput('http://localhost:8080/oauth?code=xyz&state=1'), 'http://localhost:8080/oauth?code=xyz&state=1');
  assert.equal(normalizeAuthCodeInput(''), null);
  assert.equal(normalizeAuthCodeInput('   '), null);
  assert.equal(normalizeAuthCodeInput('abc\ndef'), null);
  assert.equal(normalizeAuthCodeInput('x'.repeat(5000)), null);
  assert.equal(normalizeAuthCodeInput(123), null);
});

test('parseAntigravityTokenDir and writeAntigravityTokenDir round-trip consumer tokens with 0600 mode and JWT email fallback', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-token-ut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const jwtPayload = Buffer.from(JSON.stringify({ email: 'jwt-user@example.com' })).toString('base64url');
  const fakeJwt = `eyJhbGciOiJSUzI1NiJ9.${jwtPayload}.sig`;

  writeAntigravityTokenDir(dir, {
    version: 1,
    access_token: 'ya29.real-access-token',
    refresh_token: '1//real-refresh-token',
    token_type: 'Bearer',
    expiry: '2099-05-01T12:00:00.000Z',
    auth_method: 'consumer',
    id_token: fakeJwt,
    project_id: 'proj-123',
    region: 'us-central1',
    user_tier: 'Google AI Ultra',
  });

  const tokenFile = join(dir, '.gemini', ANTIGRAVITY_TOKEN_REL_PATH);
  assert.equal(existsSync(tokenFile), true);
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);

  const parsed = parseAntigravityTokenDir(dir);
  assert.equal(parsed.access_token, 'ya29.real-access-token');
  assert.equal(parsed.refresh_token, '1//real-refresh-token');
  assert.equal(parsed.auth_method, 'consumer');
  assert.equal(parsed.id_token_email, 'jwt-user@example.com');
  assert.equal(parsed.project_id, 'proj-123');
  assert.equal(parsed.user_tier, 'Google AI Ultra');
  assert.equal(parsed.expiry, '2099-05-01T12:00:00.000Z');
  assert.ok(parsed.files?.[ANTIGRAVITY_TOKEN_REL_PATH]);
});

test('buildAntigravityPlaceholderToken contains ONLY run token, empty refresh_token, and omits unified: true', () => {
  const placeholder = buildAntigravityPlaceholderToken('rrt_short_lived_run_token', {
    auth_method: 'consumer',
    email: 'dev@example.com',
    project_id: 'proj-1',
    region: 'us-central1',
    user_tier: 'Google AI Pro',
  });
  assert.equal(placeholder.token.access_token, 'rrt_short_lived_run_token');
  assert.equal(placeholder.token.token_type, 'Bearer');
  assert.equal(placeholder.token.refresh_token, '');
  assert.equal(placeholder.token.expiry, '2099-01-01T00:00:00Z');
  assert.equal(placeholder.auth_method, 'consumer');
  assert.equal(placeholder.id_token_email, 'dev@example.com');
  assert.equal('unified' in placeholder, false, 'unified must be omitted when refresh_token is empty');
  assert.equal('id_token' in placeholder, false);
});

test('parseAntigravityUsageJson parses real agy 1.6.7 command.data envelope and rejects unrecognized payloads', () => {
  // Exact real `agy --no-server usage --json` envelope from agy 1.6.7:
  // top-level `usage` holds token counters while quota lives under `command.data`.
  const realEnvelope = JSON.stringify({
    status: 'SUCCESS',
    response: 'Quota summary for Google AI Ultra',
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    command: {
      name: 'usage',
      data: {
        plan: 'Google AI Ultra',
        groups: [
          {
            name: 'Gemini Models',
            description: 'Gemini 3.1 Pro and Flash',
            buckets: [
              { id: 'a', name: '5 Hour Limit', window: '5h', remaining_fraction: 0.824, reset_time: '2026-12-31T18:00:00Z' },
              { id: 'b', name: 'Weekly Limit', window: 'weekly', remaining_fraction: 0.61, reset_time: '2027-01-05T00:00:00Z' },
            ],
          },
          {
            name: 'Claude / GPT',
            buckets: [
              { id: 'c', name: '5 Hour Limit', window: '5h', remaining_fraction: 0.45, reset_time: '2026-12-31T16:30:00Z' },
              { id: 'd', name: 'Weekly Limit', window: 'weekly', remaining_fraction: 0.9, reset_time: '2027-01-05T00:00:00Z' },
            ],
          },
        ],
        credits: { total_remaining: 980, balance: 1200, unit: 'credits', overage_enabled: true },
      },
    },
  });

  const snap = parseAntigravityUsageJson(realEnvelope);
  assert.equal(snap.supported, true);
  assert.equal(snap.plan, 'Google AI Ultra');
  assert.equal(snap.groups.length, 2);
  assert.equal(snap.groups[0].display_name, 'Gemini Models');
  assert.equal(snap.groups[0].buckets[0].id, 'a');
  assert.equal(snap.groups[0].buckets[0].label, '5 Hour Limit');
  assert.equal(snap.groups[0].buckets[0].window, '5h');
  assert.equal(snap.groups[0].buckets[0].remaining_percent, 82.4);
  assert.equal(snap.groups[0].buckets[0].reset_time, '2026-12-31T18:00:00.000Z');
  assert.equal(snap.groups[0].buckets[1].label, 'Weekly Limit');
  assert.equal(snap.groups[0].buckets[1].window, 'weekly');
  assert.equal(snap.groups[0].buckets[1].remaining_percent, 61);
  assert.equal(snap.groups[1].buckets[0].remaining_percent, 45);
  assert.equal(snap.credits?.remaining, 980);
  assert.equal(snap.credits?.overage_enabled, true);

  // Explicit empty groups inside real usage command envelope (Enterprise / PAYG plan).
  const enterprise = parseAntigravityUsageJson(JSON.stringify({
    status: 'SUCCESS',
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    command: {
      name: 'usage',
      data: {
        plan: 'Enterprise PAYG',
        groups: [],
        message: 'Pay-as-you-go billing does not use fixed 5h/weekly quota buckets.',
        credits: { balance: 500, unit: 'USD' },
      },
    },
  }));
  assert.equal(enterprise.supported, false);
  assert.equal(enterprise.groups.length, 0);
  assert.match(enterprise.note ?? '', /Pay-as-you-go/);
  assert.equal(enterprise.credits?.balance, 500);

  // Unrecognized payload (no command.data, only token counters) MUST throw instead of masquerading as no buckets.
  assert.throws(
    () => parseAntigravityUsageJson(JSON.stringify({ status: 'SUCCESS', usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } })),
    /unrecognized_usage_payload/,
  );
  assert.throws(
    () => parseAntigravityUsageJson(JSON.stringify({ status: 'ERROR', response: 'upstream failure' })),
    /usage_command_failed/,
  );
  assert.throws(() => parseAntigravityUsageJson(''), /empty_usage_json/);
});

test('parseAntigravityModelsOutput parses real agy 1.6.7 tab-separated output without misparsing parenthesized display names', () => {
  // Exact output shape from real `agy --no-server models` in 1.6.7 (`<id>\t<Display Name>`).
  const realCliText = [
    'gemini-3.1-pro-high\tGemini 3.1 Pro (High)',
    'gemini-3-flash\tGemini 3 Flash',
    'claude-sonnet-4-6\tClaude Sonnet 4.6 (recommended)',
  ].join('\n');
  const parsed = parseAntigravityModelsOutput(realCliText);
  assert.deepEqual(parsed, [
    { id: 'gemini-3.1-pro-high', display_name: 'Gemini 3.1 Pro (High)', efforts: [], default_effort: null },
    { id: 'gemini-3-flash', display_name: 'Gemini 3 Flash', efforts: [], default_effort: null },
    { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', efforts: [], default_effort: null, recommended: true },
  ]);

  // Ensure display names with `(High)` on non-tab lines never get parsed as ID `"High"`.
  const multiSpace = 'gemini-3.1-pro-high    Gemini 3.1 Pro (High)\n';
  assert.equal(parseAntigravityModelsOutput(multiSpace)[0].id, 'gemini-3.1-pro-high');
});

test('parseAntigravityAcpModelOptions and parseAntigravityAcpThoughtLevel extract real ACP configOptions accurately', () => {
  const withThought = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'gemini-3.1-pro',
      options: [
        { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
        { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thought Level',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra High' },
      ],
    },
  ];
  assert.deepEqual(parseAntigravityAcpModelOptions(withThought), {
    models: [
      { id: 'gemini-3.1-pro', display_name: 'Gemini 3.1 Pro' },
      { id: 'gemini-3-flash', display_name: 'Gemini 3 Flash' },
    ],
    currentModelId: 'gemini-3.1-pro',
  });
  assert.deepEqual(parseAntigravityAcpThoughtLevel(withThought), {
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
  });

  // Model without selectable thought_level yields empty efforts (never 6 fabricated defaults).
  const withoutThought = [withThought[0]];
  assert.deepEqual(parseAntigravityAcpThoughtLevel(withoutThought), {
    efforts: [],
    defaultEffort: null,
  });
});

test('parseAntigravityRelayRoute enforces an explicit method allowlist and rejects mutating/unmetered RPCs and traversal tricks', () => {
  // Allowed metered generation methods
  for (const gen of ['/v1internal:streamGenerateContent?alt=sse', '/v1internal:generateContent']) {
    const parsed = parseAntigravityRelayRoute(gen, 'POST');
    assert.ok(parsed, `expected ${gen} to be allowed`);
    assert.equal(parsed.isGeneration, true);
  }
  // Allowed read-only bootstrap/metadata methods
  for (const ro of [
    '/v1internal:loadCodeAssist',
    '/v1internal:listExperiments',
    '/v1internal:fetchAdminControls',
    '/v1internal:retrieveUserQuotaSummary',
    '/v1internal:retrieveUserQuota',
    '/v1internal:fetchAvailableModels',
    '/v1internal:fetchUserInfo',
    '/v1internal:listModelConfigs',
    '/v1internal:getCodeAssistGlobalUserSetting',
    '/v1internal:fetchCodeCustomizationState',
    '/v1internal:countTokens',
  ]) {
    const parsed = parseAntigravityRelayRoute(ro, 'POST');
    assert.ok(parsed, `expected ${ro} to be allowed`);
    assert.equal(parsed.isGeneration, false);
  }

  // Account-mutating RPCs MUST be rejected
  for (const mutating of [
    '/v1internal:setUserSettings',
    '/v1internal:setCodeAssistGlobalUserSetting',
    '/v1internal:claimBankedQuotaReset',
    '/v1internal:deleteInstance',
    '/v1internal:updateInstance',
    '/v1internal:revokeAuthorizedDevice',
    '/v1internal:streamProxyCommand',
    '/v1internal:proxyCommand',
    '/v1internal:onboardUser',
    '/v1internal:writeTrajectoryAcls',
    '/v1internal:registerWebPush',
  ]) {
    assert.equal(parseAntigravityRelayRoute(mutating, 'POST'), null, `mutating method ${mutating} must be rejected`);
  }

  // Alternate / unmetered generation RPCs MUST be rejected
  for (const unmetered of [
    '/v1internal:generateChat',
    '/v1internal:streamGenerateChat',
    '/v1internal:internalAtomicAgenticChat',
    '/v1internal:generateCode',
    '/v1internal:generateVideo',
    '/v1internal:completeCode',
    '/v1internal:tabChat',
    '/v1internal:transformCode',
  ]) {
    assert.equal(parseAntigravityRelayRoute(unmetered, 'POST'), null, `unmetered generation method ${unmetered} must be rejected`);
  }

  // Non-POST, traversal, query injection, and foreign path checks
  assert.equal(parseAntigravityRelayRoute('/v1internal:loadCodeAssist', 'GET'), null);
  assert.equal(parseAntigravityRelayRoute('/v1/chat/completions', 'POST'), null);
  assert.equal(parseAntigravityRelayRoute('/v1internal:loadCodeAssist/../other', 'POST'), null);
  assert.equal(parseAntigravityRelayRoute('/v1internal:loadCodeAssist%2fother', 'POST'), null);
  assert.equal(parseAntigravityRelayRoute('/v1internal:loadCodeAssist?evil=1', 'POST'), null);
  assert.equal(parseAntigravityRelayRoute('/v1internal:loadCodeAssist@evil.com', 'POST'), null);
});

test('probeAntigravityAcpModels handles immediate CLI exit without unhandled stdin EPIPE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-agy-probe-epipe-'));
  const stub = join(dir, 'agy-exit-now.sh');
  writeFileSync(stub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  chmodSync(stub, 0o755);
  try {
    for (let i = 0; i < 5; i += 1) {
      const result = await probeAntigravityAcpModels(stub, dir, process.env, 5000);
      assert.equal(result, null);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
