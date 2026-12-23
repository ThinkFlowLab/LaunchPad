import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePresentation, resolveDelivery, resolvedProfileFor } from '../../../../dist/identity/profile/resolver.js';
import { defaultPresentationInstruction, presentationInstruction, privatePresentationContext, PRIVATE_PRESENTATION_BUDGET } from '../../../../dist/identity/profile/presentation.js';
import { decideDeferredDelivery, profileUnavailableBackoff } from '../../../../dist/identity/profile/delivery.js';
import {
  scrubProfileText, scrubProfileData, scrubManagementEvent, sanitizeToolArguments, withProfileIsolation,
} from '../../../../dist/identity/profile/isolation.js';
import { classifyChannelDelivery } from '../../../../dist/channels/delivery-class.js';
import { Redactor } from '../../../../dist/agent/common.js';

const PRIVATE = 'user-profile';

function fakeStore(profile, { identities = [], user = null } = {}) {
  return {
    directory: { identities: () => identities, user: () => user },
    secrets: { open: () => profile },
    pg: {
      sql: async (strings) => {
        const text = strings.join('');
        if (text.includes('FROM user_profiles')) {
          return [{ revision: '7', profile_sealed: 'sealed', privacy_epoch: '3', updated_at: null }];
        }
        throw new Error('unexpected query: ' + text);
      },
    },
  };
}

const basePolicy = () => ({
  language: 'zh-CN', detail: 'standard', address: '林夏', background: null,
  focus: { topics: [], repository_ids: [] },
});

test('presentation resolves explicit profile fields, defaults language/detail and filters repository focus by visibility', () => {
  const store = fakeStore({
    language: 'en', reporting: { detail: 'thorough' }, address: 'Lin', background: 'Works on compilers',
    focus: { topics: ['systems', 'docs'], repository_ids: ['101', '404', '102'] },
  }, { identities: [{ provider: 'github', host: 'github.com', status: 'active', display_name: 'GH Name', verified_at: 1 }] });
  const policy = resolvePresentation(store, 'u1', ['102', '101'], {
    language: 'en', reporting: { detail: 'thorough' }, address: 'Lin', background: 'Works on compilers',
    focus: { topics: ['systems', 'docs'], repository_ids: ['101', '404', '102'] },
  });
  assert.deepEqual(policy, {
    language: 'en', detail: 'thorough', address: 'Lin', background: 'Works on compilers',
    focus: { topics: ['systems', 'docs'], repository_ids: ['101', '102'] },
  });
  // A stored unavailable repository is filtered out, never surfaced from the profile.
  assert.equal(presentationInstruction(policy).includes('Lin'), false);
  assert.equal(presentationInstruction(policy).includes('systems'), false);
});

test('defaults use zh-CN, standard detail, Asia/Shanghai and the display name fallback chain', () => {
  const defaults = resolvePresentation(fakeStore({}, { identities: [], user: { username: 'hua' } }), 'u1', [], {});
  assert.deepEqual(defaults, {
    language: 'zh-CN', detail: 'standard', address: 'hua', background: null,
    focus: { topics: [], repository_ids: [] },
  });
  const github = resolvePresentation(fakeStore({}, {
    identities: [
      { provider: 'github', host: 'github.com', status: 'pending_verification', display_name: 'Pending', verified_at: 1 },
      { provider: 'github', host: 'github.com', status: 'active', display_name: 'Active', verified_at: 0 },
    ],
    user: { username: 'hua' },
  }), 'u1', [], {});
  assert.equal(github.address, 'Active');
  const anonymous = resolvePresentation(fakeStore({}, { identities: [], user: { username: 'github:123' } }), 'abcdef123456', [], {});
  assert.equal(anonymous.address, '账号 #abcdef12');
  const delivery = resolveDelivery({});
  assert.deepEqual(delivery, { timezone: 'Asia/Shanghai', quiet_hours: [] });
});

test('presentation and delivery policies stay separated', () => {
  const policy = resolvedProfileFor(fakeStore({ language: 'en', timezone: 'America/New_York' }), 'u1', [], {
    revision: 4n, privacyEpoch: 2n, hasProfile: true, updatedAt: null,
    profile: {
      language: 'en', timezone: 'America/New_York', address: 'Lin',
      quiet_hours: [{ start: '22:00', end: '07:00', days: [1, 2, 3, 4, 5] }],
    },
  });
  assert.equal('timezone' in policy.presentation, false);
  assert.equal('quiet_hours' in policy.presentation, false);
  assert.deepEqual(Object.keys(policy.delivery).sort(), ['quiet_hours', 'timezone']);
  assert.equal(policy.delivery.timezone, 'America/New_York');
  assert.equal(JSON.stringify(policy.delivery).includes('Lin'), false);
  assert.equal(policy.hasProfile, true);
  assert.equal(policy.revision, 4n);
  assert.equal(policy.privacyEpoch, 2n);
});

test('presentation instruction carries only trusted enum values and never profile free text', () => {
  const policy = { ...basePolicy(), language: 'en', detail: 'concise', address: '林夏', background: '秘密背景', focus: { topics: ['私密主题'], repository_ids: ['101'] } };
  const en = presentationInstruction(policy);
  const zh = presentationInstruction({ ...basePolicy(), language: 'zh-CN', detail: 'thorough' });
  assert.match(en, /Reply in English\./);
  assert.match(en, /concise/);
  assert.match(zh, /Simplified Chinese/);
  assert.match(zh, /thorough/);
  assert.equal(en.includes('Lin'), false);
  assert.equal(en.includes('林夏'), false);
  assert.equal(en.includes('秘密背景'), false);
  assert.equal(en.includes('私密主题'), false);
  assert.equal(en.includes('101'), false);
  // Non-profile sub-turns such as Own Task receive the fixed default enum instruction (zh-CN, standard).
  const ownDefault = defaultPresentationInstruction();
  assert.match(ownDefault, /Reply in Simplified Chinese \(zh-CN\)\./);
  assert.match(ownDefault, /Default detail level: standard/);
  assert.equal(ownDefault.includes('林夏'), false);
});

test('private presentation context is bounded JSON with whole-item focus trimming', () => {
  const valid = {
    ...basePolicy(), address: '林夏', background: '构建分布式系统',
    focus: { topics: Array.from({ length: 10 }, (_, i) => `主题${i}-` + 'x'.repeat(33)), repository_ids: ['101', '102'] },
  };
  const parsedValid = JSON.parse(privatePresentationContext(valid));
  assert.equal(parsedValid.address, '林夏');
  assert.equal(parsedValid.focus.topics.length, 10);
  assert.equal(Array.from(privatePresentationContext(valid)).length <= PRIVATE_PRESENTATION_BUDGET, true);
  // Out-of-schema growth is still bounded by dropping whole trailing items, never truncating JSON.
  const policy = {
    ...basePolicy(), address: '林夏', background: '构建分布式系统',
    focus: { topics: Array.from({ length: 10 }, (_, i) => `主题${i}-` + 'x'.repeat(200)), repository_ids: ['101', '102'] },
  };
  const raw = privatePresentationContext(policy);
  const parsed = JSON.parse(raw);
  assert.equal(parsed.address, '林夏');
  assert.equal(parsed.background, '构建分布式系统');
  assert.ok(Array.from(raw).length <= PRIVATE_PRESENTATION_BUDGET);
  assert.ok(parsed.focus.topics.length < 10);
  assert.ok(parsed.focus.topics.length > 0);
  // Every included topic is a complete original item; the serialized value is valid JSON.
  for (const topic of parsed.focus.topics) assert.equal(policy.focus.topics.includes(topic), true);
  assert.equal(raw.includes('…'), false);
  assert.equal(privatePresentationContext({ ...basePolicy(), address: '林夏' }), JSON.stringify({ address: '林夏' }));
  const none = new Redactor(); none.add('sk-very-secret-token');
  assert.equal(privatePresentationContext({ ...basePolicy(), address: 'sk-very-secret-token' }, none), null);
});

test('credentials in free text are removed from the private projection and refused by redaction', () => {
  const redactor = new Redactor();
  redactor.add('sk-very-secret-token');
  const blocked = privatePresentationContext({ ...basePolicy(), address: 'call sk-very-secret-token', background: 'plain' }, redactor);
  assert.deepEqual(JSON.parse(blocked), { background: 'plain' });
  redactor.add('ghp_fixture_registered_token_123456');
  const token = privatePresentationContext({ ...basePolicy(), address: 'use ghp_fixture_registered_token_123456' }, redactor);
  assert.equal(token, null);
  // A redactor without this term leaves an ordinary value intact.
  assert.equal(privatePresentationContext({ ...basePolicy(), address: '林夏' }, new Redactor()), JSON.stringify({ address: '林夏' }));
});

test('deferred delivery keeps profile and subscription policy clocks separate and combines quiet windows', async () => {
  const quietProfile = {
    timezone: 'Asia/Shanghai',
    quiet_hours: [{ start: '22:00', end: '07:00', days: [1, 2, 3, 4, 5, 6, 7] }],
  };
  const store = fakeStore(quietProfile);
  // 2026-01-01T14:30Z is 22:30 in Asia/Shanghai. Profile allows at 07:00 Shanghai = 23:00Z.
  const now = Date.parse('2026-01-01T14:30:00Z');
  const alone = await decideDeferredDelivery(store, 'u1', now);
  assert.equal(alone.kind, 'quiet');
  assert.equal(alone.profileUntil, Date.parse('2026-01-01T23:00:00Z'));
  assert.equal(alone.policyUntil, 0);
  assert.equal(alone.combinedUntil, Date.parse('2026-01-01T23:00:00Z'));

  // 2026-01-01T22:30Z is 06:30 Jan 2 in Asia/Shanghai (profile allows 23:00Z) and inside a 22:00-08:00 UTC subscription window (allows 08:00Z).
  const late = Date.parse('2026-01-01T22:30:00Z');
  const combined = await decideDeferredDelivery(store, 'u1', late, { timezone: 'UTC', quiet_start: '22:00', quiet_end: '08:00' });
  assert.equal(combined.kind, 'quiet');
  assert.equal(combined.profileUntil, Date.parse('2026-01-01T23:00:00Z'));
  assert.equal(combined.policyUntil, Date.parse('2026-01-02T08:00:00Z'));
  assert.equal(combined.combinedUntil, Date.parse('2026-01-02T08:00:00Z'));
  assert.equal(combined.delaySeconds, Math.round((combined.combinedUntil - late) / 1000));

  // Already inside the allowed window: no deferral on either clock.
  const allowed = await decideDeferredDelivery(store, 'u1', Date.parse('2026-01-01T23:00:00Z'));
  assert.equal(allowed.kind, 'allowed');
  assert.equal(allowed.profileUntil, 0);
  assert.equal(allowed.policyUntil, 0);
  assert.equal(allowed.delaySeconds, 0);
});

test('no common allowed window re-evaluates in 24 hours without forcing delivery or losing clocks', async () => {
  // Profile quiet 00:00-12:00 every day allows 12:00-24:00; subscription quiet 12:00-00:00 UTC allows 00:00-12:00.
  const store = fakeStore({
    timezone: 'UTC',
    quiet_hours: [{ start: '00:00', end: '12:00', days: [1, 2, 3, 4, 5, 6, 7] }],
  });
  const now = Date.parse('2026-01-01T13:00:00Z');
  const decision = await decideDeferredDelivery(store, 'u1', now, { timezone: 'UTC', quiet_start: '12:00', quiet_end: '00:00' });
  assert.equal(decision.kind, 'quiet');
  assert.equal(decision.combinedUntil, now + 24 * 3600_000);
  assert.equal(decision.profileUntil, now + 24 * 3600_000);
  assert.equal(decision.policyUntil, Date.parse('2026-01-02T00:00:00Z'));
  assert.equal(decision.delaySeconds, 86400);
  // A subscription that allows now keeps policyUntil at 0 while the profile horizon still caps re-evaluation at 24h.
  // Near-full-week profile only allows Sunday 23:58-24:00; the subscription quiet 23:58-00:00 blocks exactly that
  // allowed minute every day while allowing Thursday noon, so there is no common window yet no policy deferral.
  const nearFullWeek = fakeStore({
    timezone: 'UTC',
    quiet_hours: [
      { start: '00:00', end: '23:59', days: [1, 2, 3, 4, 5, 6] },
      { start: '23:59', end: '23:58', days: [1, 2, 3, 4, 5, 6] },
    ],
  });
  const thursdayNoon = Date.parse('2026-01-01T12:00:00Z'); // Thursday
  const allowedNow = await decideDeferredDelivery(nearFullWeek, 'u1', thursdayNoon, { timezone: 'UTC', quiet_start: '23:58', quiet_end: '00:00' });
  assert.equal(allowedNow.kind, 'quiet');
  assert.equal(allowedNow.combinedUntil, thursdayNoon + 24 * 3600_000);
  assert.equal(allowedNow.profileUntil, thursdayNoon + 24 * 3600_000);
  assert.equal(allowedNow.policyUntil, 0);
  assert.equal(allowedNow.delaySeconds, 86400);

  // Near-full-week profile quiet combined with a subscription that is quiet now and blocks the remaining minute:
  // both non-zero clocks and the re-evaluation cap stay within 24h.
  const capped = await decideDeferredDelivery(nearFullWeek, 'u1', thursdayNoon, { timezone: 'UTC', quiet_start: '23:58', quiet_end: '23:57' });
  assert.equal(capped.kind, 'quiet');
  assert.equal(capped.combinedUntil, thursdayNoon + 24 * 3600_000);
  assert.equal(capped.profileUntil, thursdayNoon + 24 * 3600_000);
  assert.ok(capped.policyUntil <= thursdayNoon + 24 * 3600_000);
  assert.equal(capped.delaySeconds, 86400);
});

test('profile storage failure fails closed and backoff grows without consuming sends', async () => {
  const broken = { pg: { sql: async () => { throw new Error('storage down'); } }, secrets: { open: () => ({}) } };
  const decision = await decideDeferredDelivery(broken, 'u1', 1000);
  assert.deepEqual(decision, { kind: 'unavailable', profileUntil: 0, policyUntil: 0, combinedUntil: 0, delaySeconds: 0 });
  let last = null; let now = 1_000_000;
  const delays = [];
  for (let i = 0; i < 8; i++) {
    const next = profileUnavailableBackoff(last, now);
    delays.push(next.until - now);
    last = next.lastError;
    now = next.until;
  }
  assert.deepEqual(delays, [60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 1_920_000, 1_920_000]);
  assert.equal(last, 'profile_unavailable:6');
  assert.equal(profileUnavailableBackoff('socket_hang', 0).lastError, 'profile_unavailable:1');
});

const context = {
  injected: true, values: ['林夏', '秘密背景', '101'], projection: '{"address":"林夏"}',
  revision: '7', privacyEpoch: '3', language: 'zh-CN', detail: 'standard',
};

test('isolation scrubs exact profile values and escaped JSON without touching longer numbers', () => {
  withProfileIsolation(context, () => {
    const text = scrubProfileText('用户 林夏 的背景：秘密背景，仓库101，样式1010');
    assert.equal(text, '用户 [profile] 的背景：[profile]，仓库[profile]，样式1010');
    const data = scrubProfileData({
      system: 'ctx: 林夏 / 秘密背景', nested: { '林夏': ['hide 林夏'] },
      escaped: JSON.stringify({ note: '林夏 says 秘密背景' }), count: 3,
    });
    assert.equal(data.system, 'ctx: [profile] / [profile]');
    assert.deepEqual(data.nested, { '林夏': ['hide [profile]'] });
    assert.equal(data.escaped, JSON.stringify({ note: '[profile] says [profile]' }));
    assert.equal(data.count, 3);
    assert.equal(data.system.includes('林夏'), false);
    assert.equal(JSON.stringify(data.nested).includes('林夏'), true);
  });
  assert.equal(scrubProfileText('林夏'), '林夏');
});

test('short ASCII profile values redact whole tokens and sentences while preserving paths', () => {
  const shortContext = {
    ...context, values: ['Lin', 'api', 'X', '林夏'], projection: null,
  };
  withProfileIsolation(shortContext, () => {
    assert.equal(scrubProfileText('Link Linear src/api/x.ts lin Lin API'), 'Link Linear src/api/x.ts lin [profile] API');
    assert.equal(scrubProfileText('Lin'), '[profile]');
    assert.equal(scrubProfileText('api'), '[profile]');
    assert.equal(scrubProfileText('X'), '[profile]');
    assert.equal(scrubProfileText('X marks the spot'), 'X marks the spot');
    assert.equal(scrubProfileText('apifoo api_v2'), 'apifoo api_v2');
    assert.equal(scrubProfileText('ask api or Lin. done'), 'ask [profile] or [profile]. done');
    assert.equal(scrubProfileText('run src/api/x.ts and api.ts'), 'run src/api/x.ts and api.ts');
    assert.equal(scrubProfileText('用户 林夏 在这里'), '用户 [profile] 在这里');
    assert.deepEqual(
      sanitizeToolArguments({ path: 'src/api/x.ts', name: 'Linus', topic: 'api', who: 'Lin' }, 'none'),
      { path: 'src/api/x.ts', name: 'Linus', topic: '[profile]', who: '[profile]' },
    );
  });
  const longContext = { ...context, values: ['Linear', 'secret topic'], projection: null };
  withProfileIsolation(longContext, () => {
    assert.equal(scrubProfileText('Linearize Linear'), 'Linearize [profile]');
    assert.equal(scrubProfileText('a secret topic here'), 'a [profile] here');
  });
});

test('management event scrubbing preserves user-visible reply/text and scrubs trace and state payloads', () => {
  withProfileIsolation(context, () => {
    // The user's own 1:1 conversation keeps personalization in reply and streamed text events.
    assert.deepEqual(
      scrubManagementEvent('reply', { text: '林夏，背景：秘密背景', authority: 'advisory; see tool receipts' }),
      { text: '林夏，背景：秘密背景', authority: 'advisory; see tool receipts' },
    );
    assert.deepEqual(scrubManagementEvent('text', { delta: '我是 林夏', provisional: true }), { delta: '我是 林夏', provisional: true });
    const payloads = [
      ['message', { text: '我是 林夏，背景：秘密背景' }],
      ['tool_call', { name: 'x', arguments: { note: '秘密背景' } }],
      ['tool_result', { result: '林夏 101' }],
      ['model_retry', { retry: 1, retries: 2, error: 'model_retry', delay_ms: 100 }],
      ['error', { error: 'profile_unavailable', detail: '林夏 101' }],
      ['done', { state: 'completed', note: '秘密背景' }],
    ];
    for (const [type, payload] of payloads) {
      const scrubbed = JSON.stringify(scrubManagementEvent(type, payload));
      assert.equal(scrubbed.includes('林夏'), false, type + ' ' + scrubbed);
      assert.equal(scrubbed.includes('秘密背景'), false, type + ' ' + scrubbed);
      assert.equal(scrubbed.includes('101'), false, type + ' ' + scrubbed);
    }
  });
});

test('tool argument sanitization strips profile values unless the user stated them this turn', () => {
  withProfileIsolation(context, () => {
    assert.deepEqual(
      sanitizeToolArguments({ query: '联系 林夏', repo: '101', hidden: '秘密背景', num: 101 }, '请写一个报告'),
      { query: '联系 [profile]', repo: '[profile]', hidden: '[profile]', num: 101 },
    );
    assert.deepEqual(
      sanitizeToolArguments({ query: '联系 林夏', repo: '101' }, '给 林夏 建一个任务，仓库101'),
      { query: '联系 林夏', repo: '101' },
    );
  });
  // Without an injected profile the arguments are untouched.
  assert.deepEqual(sanitizeToolArguments({ query: '林夏' }, ''), { query: '林夏' });
});

test('channel producers map to explicit delivery classes', () => {
  const rows = [
    [{ kind: 'personal_task' }, { chat_type: 'p2p' }, 'async_personal'],
    [{ kind: 'personal_conversation', stage: 'progress' }, { chat_type: 'p2p' }, 'interactive'],
    [{ kind: 'personal_conversation', task_id: 't1', chat_id: 'c1' }, { chat_type: 'p2p' }, 'async_personal'],
    [{ kind: 'personal_conversation', task_id: 't1', chat_id: 'c1' }, { chat_type: 'group' }, 'interactive'],
    [{ kind: 'personal_conversation', task_id: 't1' }, { chat_type: 'p2p' }, 'interactive'],
    [{ kind: 'group_failure_alert' }, { chat_type: 'p2p' }, 'security'],
    [{ kind: 'platform_alert' }, { chat_type: 'p2p' }, 'security'],
    [{ kind: 'onboarding_request' }, { chat_type: 'p2p' }, 'interactive'],
    [{ kind: 'card_update' }, { chat_type: 'p2p' }, 'interactive'],
    [{ kind: 'channel_schedule', binding_id: 'b1' }, { chat_type: 'group' }, 'group'],
    [{ kind: 'channel_schedule' }, { chat_type: 'p2p' }, 'timer'],
    [{ kind: 'service_task' }, { chat_type: 'p2p' }, 'group'],
    [{ kind: 'service_binding' }, { chat_type: 'p2p' }, 'group'],
    [{ kind: 'service_binding_notice' }, { chat_type: 'p2p' }, 'group'],
    [{ kind: 'employee' }, { chat_type: 'p2p' }, 'group'],
    [{ kind: 'unknown_kind' }, { chat_type: 'group' }, 'group'],
    [{ kind: 'unknown_kind' }, { chat_type: 'p2p' }, 'interactive'],
    [{ stage: 'progress' }, { chat_type: 'group' }, 'interactive'],
    [{}, { chat_type: 'group' }, 'group'],
    [null, { chat_type: 'p2p' }, 'interactive'],
    [undefined, undefined, 'interactive'],
  ];
  for (const [protection, event, expected] of rows) {
    assert.equal(classifyChannelDelivery(protection, event), expected, JSON.stringify({ protection, event }));
  }
});
