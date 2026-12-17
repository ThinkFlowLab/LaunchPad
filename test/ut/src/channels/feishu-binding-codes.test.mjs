import test from 'node:test';
import assert from 'node:assert/strict';
import { BINDING_CODE_ALPHABET, formatBindingCode, normalizeBindingCode } from '../../../../dist/channels/binding.js';
import { managementFailure } from '../../../../dist/management/presentation.js';

test('8-char Base32 binding code normalization ignores case, spaces and hyphens and rejects ambiguous characters', () => {
  assert.equal(BINDING_CODE_ALPHABET.length, 32);
  for (const ambiguous of ['0', 'O', '1', 'I', 'l']) {
    assert.ok(!BINDING_CODE_ALPHABET.includes(ambiguous), `alphabet must omit ${ambiguous}`);
  }
  assert.equal(normalizeBindingCode('K7M9-P2XR'), 'K7M9P2XR');
  assert.equal(normalizeBindingCode('k7m9p2xr'), 'K7M9P2XR');
  assert.equal(normalizeBindingCode('  k7m9  p2xr  '), 'K7M9P2XR');
  assert.equal(normalizeBindingCode('K7M9－P2XR'), 'K7M9P2XR');
  assert.equal(normalizeBindingCode('K7M9—P2XR'), 'K7M9P2XR');
  assert.equal(formatBindingCode('K7M9P2XR'), 'K7M9-P2XR');
  for (const invalid of ['', 'K7M9-P2X', 'K7M9-P2XRA', 'K7M0-P2XR', 'K7MO-P2XR', 'K7M1-P2XR', 'K7MI-P2XR', 'FSB-12345678', 'K7M9_P2XR']) {
    assert.equal(normalizeBindingCode(invalid), null, `expected invalid: ${invalid}`);
  }
});

test('managementFailure maps every Feishu binding failure code to a distinct actionable Chinese message', () => {
  const genericUnbound = managementFailure('external_binding_required');
  assert.match(genericUnbound, /尚未有效绑定/);
  const specific = [
    ['binding_code_invalid', /绑定码无效/],
    ['binding_wrong_connector', /不是为当前机器人生成/],
    ['binding_expired', /已过期/],
    ['binding_replayed', /已经使用过/],
    ['binding_superseded', /新生成的一条取代/],
    ['binding_rate_limited', /失败次数过多/],
    ['binding_session_changed', /登录会话已失效或已切换/],
    ['binding_private_chat_required', /私聊/],
    ['external_identity_conflict', /已绑定到其他平台账户/],
    ['channel_application_forbidden', /没有权限使用这个组织专属飞书应用/],
    ['channel_application_tenant_forbidden', /该组织还没有可访问的项目/],
    ['principal_inactive', /账户已停用/],
  ];
  const messages = new Set([genericUnbound]);
  for (const [code, pattern] of specific) {
    const text = managementFailure(code);
    assert.match(text, pattern, `${code} -> ${text}`);
    assert.notEqual(text, genericUnbound, `${code} must not be swallowed into external_binding_required`);
    assert.ok(!messages.has(text), `duplicate message for ${code}: ${text}`);
    messages.add(text);
  }
});
