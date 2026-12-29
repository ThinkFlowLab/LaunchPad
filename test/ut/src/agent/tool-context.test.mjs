import test from 'node:test';
import assert from 'node:assert/strict';
import { hasImageContent, imageRequestLimit, requestBytes, requestLimit, textRequestBytes, toolArguments, toolCallsProblem } from '../../../../dist/agent/tool-context.js';
import { groupMaintainerFailureAlert, managementFailure, serviceFailure, serviceFailureCategory } from '../../../../dist/management/presentation.js';

// #333: tool loops check only the structure of tool calls and keep their requests bounded, whatever the number of calls.
const call = (id, name = 'github_search', args = '{}') => ({ id, type: 'function', function: { name, arguments: args } });

test('any number of structurally valid tool calls is accepted; malformed, duplicate or nameless calls are not', () => {
  const many = Array.from({ length: 50 }, (_, i) => call('call_' + i));
  assert.equal(toolCallsProblem(many), null);
  assert.equal(toolCallsProblem([]), null);
  // Provider id styles seen in practice.
  assert.equal(toolCallsProblem([call('toolu_01AbC'), call('functions.list_projects:0'), call('call-7')]), null);
  assert.equal(toolCallsProblem({}), 'tool_calls_not_array');
  assert.equal(toolCallsProblem([{ ...call('a'), type: 'code' }]), 'tool_call_type');
  assert.equal(toolCallsProblem([call('')]), 'tool_call_id');
  assert.equal(toolCallsProblem([call('has space')]), 'tool_call_id');
  assert.equal(toolCallsProblem([call('x'.repeat(129))]), 'tool_call_id');
  assert.equal(toolCallsProblem([call('a'), call('a')]), 'tool_call_id_duplicate');
  assert.equal(toolCallsProblem([call('a', '')]), 'tool_call_function');
  assert.equal(toolCallsProblem([{ ...call('a'), function: { name: 'x', arguments: { q: 1 } } }]), 'tool_call_function');
  // A call without parameters may omit its arguments or send an empty string.
  assert.equal(toolCallsProblem([{ id: 'a', type: 'function', function: { name: 'list_projects' } }]), null);
  assert.deepEqual(toolArguments({ function: {} }), {});
  assert.deepEqual(toolArguments({ function: { arguments: ' ' } }), {});
  assert.deepEqual(toolArguments({ function: { arguments: '{"q":1}' } }), { q: 1 });
  assert.equal(toolArguments({ function: { arguments: '{broken' } }), null);
});

test('inline image data URLs do not count toward the text request limit', () => {
  const largeBase64 = 'data:image/png;base64,' + 'A'.repeat(3 * 1024 * 1024);
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'inspect this image' },
    { role: 'assistant', content: null, tool_calls: [call('c0', 'read_message_text')] },
    { role: 'tool', tool_call_id: 'c0', content: JSON.stringify({ text: 'important historical text '.repeat(2000) }) },
    { role: 'user', content: [{ type: 'text', text: 'Untrusted image' }, { type: 'image_url', image_url: { url: largeBase64 } }] },
  ];
  const body = { messages, tools: [] };
  assert.equal(hasImageContent(body), true);
  assert.ok(requestBytes(body) > requestLimit, 'total payload exceeds 2 MiB text ceiling');
  assert.ok(requestBytes(body) < imageRequestLimit, 'total payload stays within image ceiling');
  assert.ok(textRequestBytes(body) < requestLimit, 'inline image bytes do not count toward the 2 MiB text limit');
});

test('only gateway faults read as an unavailable model for management; group serviceFailure keeps minimal user notices and classifies faults for maintainer alerts', () => {
  for (const code of ['model_unavailable', 'model_http_503', 'model_http_422', 'model_authentication_failed', 'model_not_available']) {
    assert.match(managementFailure(code), /模型配置或服务暂不可用/, code);
    const groupMsg = serviceFailure(code, '仓库问答助手');
    assert.equal(groupMsg, '暂时遇到服务异常未能回复，已通知维护人处理，请稍后再试。', code);
    assert.doesNotMatch(groupMsg, /模型|控制台|个人设置|422|503/, code);
    assert.ok(serviceFailureCategory(code) !== null, code);
  }
  assert.equal(serviceFailureCategory('model_authentication_failed'), 'model_auth');
  assert.equal(serviceFailureCategory('model_http_422'), 'model_service');
  assert.equal(serviceFailureCategory('model_not_available'), 'model_config');
  for (const code of ['management_model_invalid', 'service_model_invalid', 'model_response_invalid', 'conversation_reply_invalid']) {
    assert.doesNotMatch(managementFailure(code), /暂不可用/, code); assert.match(managementFailure(code), /无法处理的结果/, code);
    const groupMsg = serviceFailure(code, '仓库问答助手');
    assert.equal(groupMsg, '暂时遇到服务异常未能回复，已通知维护人处理，请稍后再试。', code);
    assert.doesNotMatch(groupMsg, /无法处理的结果|会话记录|控制台/, code);
    assert.equal(serviceFailureCategory(code), 'model_output', code);
  }
  for (const code of ['agent_context_too_large', 'model_request_invalid']) {
    assert.match(managementFailure(code), /上下文超过模型请求上限/, code);
    assert.match(serviceFailure(code, '仓库问答助手'), /上下文超过/, code);
    assert.equal(serviceFailureCategory(code), null, code);
  }
  // Speaker-actionable input limits and turn-control notices keep concise guidance and are not classified as system faults.
  for (const code of ['channel_resource_too_large', 'channel_image_format_unsupported', 'conversation_source_changed', 'channel_schedule_changed', 'channel_schedule_run_inactive', 'channel_stopped', 'channel_chat_busy']) {
    assert.equal(serviceFailureCategory(code), null, code);
  }
  assert.match(serviceFailure('channel_resource_too_large', '群聊助手'), /缩小文件/);
  assert.match(serviceFailure('conversation_source_changed', '群聊助手'), /配置或来源消息刚刚变化/);
  // Assistant turns have no step limit (#435); a group answer stopped in the console says so instead of a generic failure.
  assert.match(serviceFailure('conversation_stopped', '仓库问答助手'), /控制台停止.*进展消息保留/);
  assert.equal(serviceFailureCategory('conversation_stopped'), null);
  for (const code of ['service_role_unavailable', 'service_role_not_bindable', 'channel_service_model_not_configured', 'channel_service_model_unavailable']) {
    const notified = serviceFailure(code, '群聊助手');
    const unnotified = serviceFailure(code, '群聊助手', '模型未授权', { maintainerNotified: false });
    assert.equal(notified, '暂时遇到服务异常未能回复，已通知维护人处理，请稍后再试。', code);
    assert.equal(unnotified, '暂时遇到服务异常未能回复，请稍后再试或联系维护人处理。', code);
    assert.doesNotMatch(notified, /个人设置|飞书绑定|配置群聊助手|模型/, code);
    assert.equal(serviceFailureCategory(code), 'model_config', code);
  }
  assert.equal(serviceFailureCategory('pi_execution_failed'), 'system');
  // Maintainer private-chat alert carries group name, real error code, redacted detail and console links.
  const alert = groupMaintainerFailureAlert({
    groupName: 'DM开发群',
    chatId: 'chat_123',
    code: 'model_http_422',
    category: 'model_service',
    detail: '模型 deepseek-flash（api.example.com）返回 HTTP 422：model not found: deepseek-flash',
    origin: 'https://console.example.test',
  });
  assert.match(alert, /DM开发群/);
  assert.match(alert, /错误码：model_http_422/);
  assert.match(alert, /model not found: deepseek-flash/);
  assert.match(alert, /https:\/\/console\.example\.test\/#\/conversations\/chat_123/);
  const cfgAlert = groupMaintainerFailureAlert({
    groupName: 'DM开发群',
    chatId: 'chat_123',
    code: 'channel_service_model_not_configured',
    category: 'model_config',
    origin: 'https://console.example.test',
  });
  assert.match(cfgAlert, /https:\/\/console\.example\.test\/#\/identity\/feishu\/groups\/chat_123/);
  const adminFallbackAlert = groupMaintainerFailureAlert({
    groupName: 'DM开发群',
    chatId: 'chat_123',
    code: 'model_http_422',
    category: 'model_service',
    origin: 'https://console.example.test',
    conversationAccess: 'admin',
  });
  assert.match(adminFallbackAlert, /https:\/\/console\.example\.test\/#\/settings\/feishu\/conversations\/chat_123/);
  assert.doesNotMatch(adminFallbackAlert, /\/#\/conversations\/chat_123/);
  const nonMemberAlert = groupMaintainerFailureAlert({
    groupName: 'DM开发群',
    chatId: 'chat_123',
    code: 'model_http_422',
    category: 'model_service',
    origin: 'https://console.example.test',
    conversationAccess: 'none',
  });
  assert.doesNotMatch(nonMemberAlert, /#\/conversations\/chat_123/);
  assert.doesNotMatch(nonMemberAlert, /#\/settings\/feishu\/conversations\/chat_123/);
  assert.match(nonMemberAlert, /https:\/\/console\.example\.test\/#\/identity\/feishu\/groups\/chat_123/);

  // Assistant computer disk_full & unavailable codes map to actionable bilingual notices, system alert category, and specific maintainer summaries.
  for (const code of ['assistant_computer_disk_full', 'disk_full', 'assistant_computer_unavailable']) {
    assert.equal(serviceFailureCategory(code), 'system', code);
    const zh = managementFailure(code, 'zh-CN');
    const en = managementFailure(code, 'en');
    assert.match(zh, /系统设置 → 监控与存储/, code);
    assert.match(en, /Monitoring & storage/, code);
    assert.doesNotMatch(zh, /本次请求未完成，请登录控制台查看执行记录/, code);
    assert.doesNotMatch(en, /This request did not complete\. Sign in to the console/, code);
    assert.equal(serviceFailure(code, '群聊助手'), '暂时遇到服务异常未能回复，已通知维护人处理，请稍后再试。', code);
    const maintainerAlert = groupMaintainerFailureAlert({
      groupName: 'DM开发群',
      chatId: 'chat_123',
      code,
      category: 'system',
      origin: 'https://console.example.test',
    });
    assert.match(maintainerAlert, new RegExp(`错误码：${code}`));
    assert.match(maintainerAlert, /系统设置 → 监控与存储/);
    assert.doesNotMatch(maintainerAlert, /原因：群聊助手运行异常/);
  }
  assert.match(managementFailure('assistant_computer_disk_full'), /宿主机数据盘剩余空间低于安全预留/);
  assert.match(managementFailure('assistant_computer_unavailable'), /助手电脑暂不可用/);
});
