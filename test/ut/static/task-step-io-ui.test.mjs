import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const consolePage = () => {
  const page = loadConsole(['static/app.js', 'static/views.js'], () => [200, {}]);
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  return page;
};
const flatten = (page, expression) => page.run(`(() => {
  const walk = node => [node.textContent, ...node.children.map(walk)].filter(Boolean).join('\\n');
  const nodes = ${expression};
  return walk({ textContent: '', children: Array.isArray(nodes) ? nodes : [nodes] });
})()`);
const json = (page, expression) => JSON.parse(page.run(`JSON.stringify(${expression})`));
const nodeText = node => [node.textContent, ...node.children.map(nodeText)].filter(Boolean).join('\n');

test('Pi Responses requests show only newly added entries for the next step and keep the full request expandable', () => {
  const page = consolePage();
  const first = {
    model: 'deepseek-flash', stream: true,
    input: [
      { role: 'developer', content: [{ type: 'input_text', text: 'SYSTEM PROMPT SHOULD NOT REPEAT' }] },
      { role: 'user', content: 'TASK INPUT' },
    ],
  };
  const second = {
    model: 'deepseek-flash', stream: true,
    input: [
      ...first.input,
      { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"src/login.ts"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'first file body' },
      { role: 'user', content: '运行中指导：请补一个回归测试。' },
      { type: 'reasoning', summary: [{ text: 'PRIVATE_REASONING' }] },
    ],
  };
  const summary = json(page, `summarizeModelRequest(${JSON.stringify(second)}, ${JSON.stringify(first)})`);
  assert.equal(summary.format, 'responses');
  assert.equal(summary.inherited, true);
  assert.deepEqual(summary.entries.map(entry => entry.kind), ['tool_call', 'tool_result', 'user']);
  assert.equal(summary.entries[0].tool, 'read_file');
  assert.match(summary.entries[0].args, /src\/login\.ts/);
  assert.equal(summary.entries[1].tool, 'read_file');
  assert.equal(summary.entries[1].text, 'first file body');
  assert.equal(summary.entries[2].text, '运行中指导：请补一个回归测试。');
  const serialized = JSON.stringify(summary);
  assert.ok(!serialized.includes('SYSTEM PROMPT SHOULD NOT REPEAT'));
  assert.ok(!serialized.includes('TASK INPUT'));
  assert.ok(!serialized.includes('PRIVATE_REASONING'));

  const rendered = flatten(page, `renderRequestSummaryNodes(${JSON.stringify(summary)}, ${JSON.stringify(second)})`);
  assert.match(rendered, /沿用前文，完整上下文见本棒输入/);
  assert.match(rendered, /工具调用/);
  assert.match(rendered, /read_file（读取文件）.*路径：src\/login\.ts/);
  assert.match(rendered, /工具返回 · read_file（读取文件）/);
  assert.match(rendered, /first file body/);
  assert.match(rendered, /运行中指导：请补一个回归测试/);
  assert.match(rendered, /完整请求/);
  assert.match(rendered, /记录格式：OpenAI Responses/);
  assert.ok(!rendered.includes('SYSTEM PROMPT SHOULD NOT REPEAT\nTASK INPUT') || rendered.includes('完整请求'));
});

test('Chat Completions requests normalize tool_calls and tool results for the incremental view', () => {
  const page = consolePage();
  const first = { model: 'm', messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'TASK' }] };
  const second = {
    model: 'm',
    messages: [
      ...first.messages,
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/a.js"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'chat file body' },
    ],
  };
  const summary = json(page, `summarizeModelRequest(${JSON.stringify(second)}, ${JSON.stringify(first)})`);
  assert.equal(summary.format, 'chat_completions');
  assert.equal(summary.inherited, true);
  assert.deepEqual(summary.entries.map(entry => entry.kind), ['tool_call', 'tool_result']);
  assert.equal(summary.entries[0].tool, 'read_file');
  assert.match(summary.entries[0].args, /src\/a\.js/);
  assert.equal(summary.entries[1].tool, 'read_file');
  assert.equal(summary.entries[1].text, 'chat file body');
  const rendered = flatten(page, `renderRequestSummaryNodes(${JSON.stringify(summary)}, ${JSON.stringify(second)})`);
  assert.match(rendered, /记录格式：Chat Completions/);
  assert.match(rendered, /chat file body/);
  assert.ok(!rendered.includes('SYS\nTASK') || rendered.includes('完整请求'));
});

test('Anthropic Messages requests normalize tool_use and tool_result and hide thinking', () => {
  const page = consolePage();
  const first = { model: 'claude', system: 'SYS', messages: [{ role: 'user', content: 'TASK' }] };
  const second = {
    model: 'claude', system: 'SYS',
    messages: [
      ...first.messages,
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'PRIVATE_THINKING' },
          { type: 'text', text: '先读取文件' },
          { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'src/anth.ts' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'anthropic file body' }] }] },
    ],
  };
  const summary = json(page, `summarizeModelRequest(${JSON.stringify(second)}, ${JSON.stringify(first)})`);
  assert.equal(summary.format, 'anthropic');
  assert.equal(summary.inherited, true);
  assert.deepEqual(summary.entries.map(entry => entry.kind), ['assistant', 'tool_call', 'tool_result']);
  assert.equal(summary.entries[1].tool, 'read_file');
  assert.match(summary.entries[1].args, /src\/anth\.ts/);
  assert.equal(summary.entries[2].tool, 'read_file');
  assert.equal(summary.entries[2].text, 'anthropic file body');
  assert.ok(!JSON.stringify(summary).includes('PRIVATE_THINKING'));
  const rendered = flatten(page, `renderRequestSummaryNodes(${JSON.stringify(summary)}, ${JSON.stringify(second)})`);
  assert.match(rendered, /记录格式：Anthropic Messages/);
  assert.match(rendered, /anthropic file body/);
  assert.ok(!rendered.includes('PRIVATE_THINKING') || rendered.includes('完整请求'));
});

test('response normalization covers gateway summary, all provider raw forms and unknown fallback', () => {
  const page = consolePage();
  const summary = {
    id: 'resp_secret_id', model: 'm', content: '已完成修复。', thinking: 'SECRET_THINKING',
    tool_calls: [{ id: 'call_1', name: 'read_file', arguments: '{"path":"src/a.ts"}' }],
    stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 },
  };
  const normalized = json(page, `modelResponseView(${JSON.stringify(summary)})`);
  assert.equal(normalized.format, 'gateway_summary');
  assert.equal(normalized.content, '已完成修复。');
  assert.equal(normalized.tool_calls[0].name, 'read_file');
  assert.match(normalized.tool_calls[0].arguments, /src\/a\.ts/);
  const normalizedText = flatten(page, `renderResponseNodes(${JSON.stringify(summary)})`);
  assert.match(normalizedText, /已完成修复。/);
  assert.match(normalizedText, /read_file（读取文件）.*路径：src\/a\.ts/);
  for (const hidden of ['resp_secret_id', 'stop_reason', 'input_tokens', 'SECRET_THINKING']) assert.ok(!normalizedText.includes(hidden), hidden);

  const toolOnly = { id: 'resp_2', model: 'm', content: '', thinking: 'HIDDEN', tool_calls: [{ id: 'c1', name: 'run_command', arguments: '{"command":"npm test"}' }], stop_reason: 'tool_use', usage: {} };
  const toolOnlyText = flatten(page, `renderResponseNodes(${JSON.stringify(toolOnly)})`);
  assert.match(toolOnlyText, /未输出文字，调用了 run_command/);
  assert.match(toolOnlyText, /run_command（执行命令）.*命令：npm test/);
  assert.ok(!toolOnlyText.includes('stop_reason'));

  const chat = { id: 'chatcmpl', choices: [{ message: { content: 'chat reply', tool_calls: [{ id: 'c', type: 'function', function: { name: 'write_file', arguments: '{"path":"a.txt"}' } }] }, finish_reason: 'tool_calls' }], usage: {} };
  const chatView = json(page, `modelResponseView(${JSON.stringify(chat)})`);
  assert.equal(chatView.format, 'chat_completions');
  assert.equal(chatView.content, 'chat reply');
  assert.equal(chatView.tool_calls[0].name, 'write_file');

  const anthropic = { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'thinking', thinking: 'HIDDEN' }, { type: 'text', text: 'anthropic reply' }, { type: 'tool_use', id: 'tu', name: 'read_file', input: { path: 'b.ts' } }], stop_reason: 'end_turn', usage: {} };
  const anthropicView = json(page, `modelResponseView(${JSON.stringify(anthropic)})`);
  assert.equal(anthropicView.format, 'anthropic_messages');
  assert.equal(anthropicView.content, 'anthropic reply');
  assert.equal(anthropicView.tool_calls[0].name, 'read_file');

  const responses = { id: 'resp_raw', object: 'response', output: [{ type: 'reasoning', summary: [{ text: 'HIDDEN' }] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'responses reply' }] }, { type: 'function_call', call_id: 'c1', name: 'run_command', arguments: '{"command":"ls"}' }], status: 'completed' };
  const responsesView = json(page, `modelResponseView(${JSON.stringify(responses)})`);
  assert.equal(responsesView.format, 'openai_responses');
  assert.equal(responsesView.content, 'responses reply');
  assert.equal(responsesView.tool_calls[0].name, 'run_command');

  const unknown = { unexpected: 'shape' };
  const unknownView = json(page, `modelResponseView(${JSON.stringify(unknown)})`);
  assert.equal(unknownView.format, 'unknown');
  const unknownText = flatten(page, `renderResponseNodes(${JSON.stringify(unknown)})`);
  assert.match(unknownText, /未识别的记录格式/);
  assert.match(unknownText, /"unexpected": "shape"/);

  const unknownRequest = json(page, `summarizeModelRequest({"foo":"bar"}, null)`);
  assert.equal(unknownRequest.format, 'unknown');
  assert.equal(unknownRequest.unknown, true);
  const unknownRequestText = flatten(page, `renderRequestSummaryNodes(${JSON.stringify(unknownRequest)}, {"foo":"bar"})`);
  assert.match(unknownRequestText, /未识别的记录格式/);
});

test('QA default reason is not shown as the QA verdict, platform derived fields stay out of readable output, and protocol tools have Chinese labels', () => {
  const page = consolePage();
  const verdict = { pass: true, issues: [], outcome: 'pass', reason: 'Lightweight gatekeeper QA passed.', gaps: [], residuals: [], core_complete: true, required_evidence_complete: true, acceptable_risk: true };
  const text = flatten(page, `qaVerdictNodes(${JSON.stringify(verdict)})`);
  assert.match(text, /QA 判定：通过/);
  assert.match(text, /QA 判定通过，未给出说明/);
  assert.ok(!text.includes('Lightweight gatekeeper QA passed.'));
  assert.ok(!text.includes('core_complete'));
  assert.ok(!text.includes('required_evidence_complete'));

  const acceptanceOutput = { verdict: { ...verdict } };
  const step = page.run(`(() => {
    const spec = summarizeHistoryStep({ id: 'h1', kind: 'acceptance', tool: 'acceptance', status: 'ok', output: ${JSON.stringify(acceptanceOutput)} }, 1);
    const walk = node => typeof node === 'string' ? node : [node.textContent, ...node.children.map(walk)].filter(Boolean).join('\\n');
    return walk({ textContent: '', children: [spec.caption || '', ...spec.io.output.nodes, ...spec.bodyNodes] }) + '\\n' + spec.caption;
  })()`);
  assert.match(step, /提交独立验收结论/);
  assert.match(step, /QA 判定通过，未给出说明/);
  assert.match(step, /原始记录/);
  assert.ok(!step.includes('Lightweight gatekeeper QA passed.'));

  const sanitized = page.run(`JSON.stringify(sanitizeRecordForDisplay(${JSON.stringify({ verdict, raw: 'Lightweight gatekeeper QA passed.' })}))`);
  assert.ok(!sanitized.includes('Lightweight gatekeeper QA passed.'));

  assert.equal(page.run('stepToolLabels.submit_acceptance'), '提交独立验收结论');
  assert.match(page.run('describeToolCall("submit_acceptance", {pass:true,issues:[]})'), /^submit_acceptance（提交独立验收结论）/);

  // The role-run block renders readable input/output plus its raw-record fold without treating the platform default as QA output.
  const qaBlock = {
    run_id: 'qa-run', name: 'Independent QA', state: 'completed', summary: 'QA 判定通过，未给出说明', findings: [],
    run_input: {
      role: 'qa', purpose: null, refs: [], goal: '修复登录按钮',
      candidate: { id: 'cand-12345678', revision: 2, artifacts: [{ kind: 'code', reference: 'candidate', version: 'tree' }] },
      checklist: ['1. Missing tests', '2. Obvious mistakes'],
    },
    run_output: {
      summary: 'QA 判定通过，未给出说明', findings: [],
      verdict: { pass: true, outcome: 'pass', issues: [], reason: null, reason_was_default: true },
    },
  };
  const rawSpec = { roleResultKind: 'acceptance', rawData: acceptanceOutput };
  page.run(`globalThis.__qaBlock = buildRoleRunIoNodes({ id: 't' }, ${JSON.stringify(qaBlock)}, [${JSON.stringify(rawSpec)}], async () => ({ complete: false, text: 'unavailable' }))`);
  const roleText = flatten(page, `__qaBlock`);
  for (const expected of ['本棒输入', '候选：cand-12345678', '检查清单：', '1. Missing tests', '本棒输出', 'QA 判定通过，未给出说明', '原始记录']) {
    assert.ok(roleText.includes(expected), expected);
  }
  assert.ok(!roleText.includes('Lightweight gatekeeper QA passed.'));
});

test('the role-run timeline hydrates incremental request steps, distinct captions and role input/output from real sources', async () => {
  const firstRequest = {
    model: 'gpt-5.4', input: [
      { role: 'developer', content: [{ type: 'input_text', text: '你是开发。' }] },
      { role: 'user', content: '请修复登录按钮。' },
    ],
  };
  const secondRequest = {
    model: 'gpt-5.4', input: [
      ...firstRequest.input,
      { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"src/login.ts"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'first file body' },
    ],
  };
  const firstResponse = { id: 'resp-1', model: 'gpt-5.4', content: '', thinking: 'HIDDEN', tool_calls: [{ id: 'call_1', name: 'read_file', arguments: '{"path":"src/login.ts"}' }], stop_reason: 'tool_use', usage: {} };
  const secondResponse = { id: 'resp-2', model: 'gpt-5.4', content: '已完成修复。', thinking: '', tool_calls: [], stop_reason: 'completed', usage: {} };
  const sources = {
    'model_requests:r1:request': firstRequest,
    'model_requests:r1:response': firstResponse,
    'model_requests:r2:request': secondRequest,
    'model_requests:r2:response': secondResponse,
  };
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    const marker = '/source?ref=';
    const at = path.indexOf(marker);
    if (at >= 0) {
      const ref = decodeURIComponent(path.slice(at + marker.length));
      return [200, { source: sources[ref] ?? { complete: false, missing_reason: 'not_captured_or_unavailable' } }];
    }
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const block = {
    run_id: 'r-dev', index_label: '1', name: 'Dev', role: 'dev', kind: 'writer', state: 'succeeded', verdict_badge: '已交回候选',
    summary: '已完成修复', findings: [], harness: 'pi', model: 'gpt-5.4', duration_ms: 1000, default_open: true,
    run_input: { role: 'dev', purpose: '修复登录按钮', refs: ['task_history:1'], goal: '修复登录按钮', criteria: ['按钮可用'] },
    run_output: {
      summary: '已完成修复', findings: [{ description: '发现 A' }, '发现 B'],
      candidate: { id: 'cand-1', revision: 2, artifacts: [{ kind: 'code', reference: 'candidate', version: 'tree' }] },
    },
    history_steps: [
      { id: 'h1', kind: 'model', tool: null, created_at: '2026-11-24T08:01:05Z', status: 'ok', input_source: 'model_requests:r1:request', output_source: 'model_requests:r1:response', model: 'gpt-5.4', arguments: null, output: null },
      { id: 'h2', kind: 'model', tool: null, created_at: '2026-11-24T08:01:15Z', status: 'ok', input_source: 'model_requests:r2:request', output_source: 'model_requests:r2:response', model: 'gpt-5.4', arguments: null, output: null },
      { id: 'h3', kind: 'role_result', tool: 'submit_role_result', created_at: '2026-11-24T08:01:20Z', status: 'ok', arguments: null, output: { summary: '已完成修复', findings: [{ description: '发现 A' }] } },
    ],
  };
  page.run(`globalThis.__runs = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-render' }, [], __runs, document.getElementById('role-runs-list'));`);
  await new Promise(resolve => setTimeout(resolve, 20));
  const container = page.$('role-runs-list');
  const outer = container.querySelector('details.role-run-fold');
  assert.ok(outer);
  assert.equal(outer.open, true);
  const roleText = flatten(page, `document.getElementById('role-runs-list')`);
  for (const expected of ['本棒输入', '委派说明：修复登录按钮', '任务目标：修复登录按钮', '完整提示词', '本棒输出', '本棒结论：', '已完成修复', '发现 A', '候选：cand-1', '原始记录']) {
    assert.ok(roleText.includes(expected), expected);
  }
  const steps = outer.querySelectorAll('details.step-fold');
  assert.equal(steps.length, 3);
  assert.match(steps[0].querySelector('.step-fold-caption').textContent, /调用 read_file/);
  assert.match(steps[1].querySelector('.step-fold-caption').textContent, /已完成修复。/);

  // Expand the second request: only the newly added tool call and returned result are direct entries.
  steps[1].open = true;
  steps[1].listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 20));
  const inputBody = steps[1].querySelectorAll('.step-io-body')[0];
  const direct = inputBody.querySelectorAll(':scope > .io-entry');
  assert.equal(direct.length, 2);
  assert.match(nodeText(direct[0]), /工具调用/);
  assert.match(nodeText(direct[0]), /read_file（读取文件）/);
  assert.match(nodeText(direct[0]), /src\/login\.ts/);
  assert.match(nodeText(direct[1]), /工具返回/);
  assert.match(nodeText(direct[1]), /first file body/);
  assert.ok(nodeText(inputBody).includes('沿用前文，完整上下文见本棒输入。'));
  const outputBody = steps[1].querySelectorAll('.step-io-body')[1];
  assert.match(nodeText(outputBody), /已完成修复。/);
  const fullRequest = inputBody.querySelector('details.raw-request-fold');
  assert.ok(fullRequest);
  assert.ok(!fullRequest.open);
  assert.match(nodeText(fullRequest), /请修复登录按钮。/);
  const rawRecord = steps[2].querySelector('details.step-raw-record');
  assert.ok(rawRecord);
  assert.equal(rawRecord.querySelector('summary').textContent, '原始记录');
});
