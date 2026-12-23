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
  assert.ok(!rendered.includes('SYSTEM PROMPT SHOULD NOT REPEAT'));
  assert.ok(!rendered.includes('TASK INPUT'));
  assert.ok(!rendered.includes('PRIVATE_REASONING'));
  // The complete request stays available in its fold, still filtering reasoning entries.
  const fullRequest = page.run(`(() => {
    const nodes = renderRequestSummaryNodes(${JSON.stringify(summary)}, ${JSON.stringify(second)});
    const fold = nodes.find(node => node.classList?.contains('raw-request-fold'));
    fold.open = true;
    fold.listeners.toggle[0]();
    const walk = node => [node.textContent, ...node.children.map(walk)].filter(Boolean).join('\\n');
    return walk(fold);
  })()`);
  assert.match(fullRequest, /SYSTEM PROMPT SHOULD NOT REPEAT/);
  assert.match(fullRequest, /记录格式：OpenAI Responses/);
  assert.ok(!fullRequest.includes('PRIVATE_REASONING'));

  // The first request points to 本棒输入 instead of repeating the prompt inline.
  const firstSummary = json(page, `summarizeModelRequest(${JSON.stringify(first)}, null)`);
  assert.equal(firstSummary.initial, true);
  assert.deepEqual(firstSummary.entries, []);
  const firstRendered = flatten(page, `renderRequestSummaryNodes(${JSON.stringify(firstSummary)}, ${JSON.stringify(first)})`);
  assert.match(firstRendered, /首轮完整提示词见本棒输入/);
  assert.ok(!firstRendered.includes('SYSTEM PROMPT SHOULD NOT REPEAT'));
  assert.ok(!firstRendered.includes('TASK INPUT'));
  assert.match(firstRendered, /完整请求/);

  // When a previous request exists but cannot be read, do not mislabel this as the first request or hide its additions.
  const missingPrevious = json(page, `summarizeModelRequest(${JSON.stringify(second)}, null, { previousUnavailable: true })`);
  assert.equal(missingPrevious.initial, false);
  assert.equal(missingPrevious.previousUnavailable, true);
  assert.deepEqual(missingPrevious.entries.map(entry => entry.kind), ['system', 'user', 'tool_call', 'tool_result', 'user']);
  const missingPreviousText = flatten(page, `renderRequestSummaryNodes(${JSON.stringify(missingPrevious)}, ${JSON.stringify(second)})`);
  assert.match(missingPreviousText, /上一条请求记录不可读/);
  assert.match(missingPreviousText, /工具调用/);
  assert.match(missingPreviousText, /first file body/);
  assert.ok(!missingPreviousText.includes('首轮完整提示词见本棒输入'));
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
  assert.match(rendered, /完整请求/);
  assert.match(rendered, /chat file body/);
  assert.ok(!rendered.includes('SYS'));
  assert.ok(!rendered.includes('TASK'));
  const full = flatten(page, `renderFullRequestNodes(${JSON.stringify(second)})`);
  assert.match(full, /记录格式：Chat Completions/);
  assert.match(full, /SYS/);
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
  assert.match(rendered, /完整请求/);
  assert.match(rendered, /anthropic file body/);
  assert.ok(!rendered.includes('PRIVATE_THINKING'));
  const full = flatten(page, `renderFullRequestNodes(${JSON.stringify(second)})`);
  assert.match(full, /记录格式：Anthropic Messages/);
  assert.ok(!full.includes('PRIVATE_THINKING'));
  // Text-only Anthropic content blocks (no system field) are still recognized as Anthropic Messages.
  const textOnly = { model: 'claude', max_tokens: 1024, messages: [{ role: 'user', content: [{ type: 'text', text: 'ONLY TEXT BLOCK' }] }] };
  const textOnlySummary = json(page, `summarizeModelRequest(${JSON.stringify(textOnly)}, null)`);
  assert.equal(textOnlySummary.format, 'anthropic');
  assert.equal(textOnlySummary.initial, true);
  const textOnlyRendered = flatten(page, `renderRequestSummaryNodes(${JSON.stringify({ ...textOnlySummary, initial: false, entries: [{ kind: 'user', label: '用户消息', text: 'ONLY TEXT BLOCK', key: 'k' }] })}, ${JSON.stringify(textOnly)}, { includeFullRequest: false })`);
  assert.match(textOnlyRendered, /用户消息/);
  assert.match(textOnlyRendered, /ONLY TEXT BLOCK/);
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
  assert.ok(!toolOnlyText.includes('HIDDEN'));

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
  assert.ok(!flatten(page, `renderResponseNodes(${JSON.stringify(anthropic)})`).includes('HIDDEN'));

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
  assert.ok(!step.includes('原始记录'), 'the raw-record fold belongs to the role output, not the step');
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
  for (const expected of ['本棒输入', '候选：cand-12345678', '检查清单：', 'Missing tests', '本棒输出', 'QA 判定通过，未给出说明', '原始记录']) {
    assert.ok(roleText.includes(expected), expected);
  }
  assert.ok(!roleText.includes('1. Missing tests'), 'the ordered list supplies its own numbering');
  assert.ok(!roleText.includes('Lightweight gatekeeper QA passed.'));

  // A QA role_result uses the verdict renderer, never raw JSON or platform-derived fields, and adds no second raw fold.
  const qaStep = page.run(`(() => {
    const spec = summarizeHistoryStep({ id: 'qa-h1', kind: 'role_result', tool: 'submit_role_result', status: 'ok', arguments: null, output: ${JSON.stringify(verdict)} }, 1);
    const walk = node => typeof node === 'string' ? node : [node.textContent, ...node.children.map(walk)].filter(Boolean).join('\\n');
    return { text: walk({ textContent: '', children: [spec.caption || '', ...spec.io.output.nodes, ...spec.bodyNodes] }), bodyCount: spec.bodyNodes.length };
  })()`);
  assert.match(qaStep.text, /QA 判定：通过/);
  assert.match(qaStep.text, /QA 判定通过，未给出说明/);
  assert.ok(!qaStep.text.includes('Lightweight gatekeeper QA passed.'));
  assert.ok(!qaStep.text.includes('core_complete'));
  assert.ok(!qaStep.text.includes('"outcome"'));
  assert.equal(qaStep.bodyCount, 0, 'the role output keeps the one raw-record fold');

  const qaTimeline = loadConsole(['static/app.js', 'static/views.js'], () => [200, {}]);
  qaTimeline.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const qaRun = {
    run_id: 'qa-display', index_label: '2', name: 'QA', role: 'qa', kind: 'evaluator', state: 'completed', verdict_badge: '验收通过',
    summary: 'QA 判定通过，未给出说明', findings: [], harness: 'pi', model: 'gpt', duration_ms: 500, default_open: true,
    run_input: { role: 'qa', purpose: null, refs: [], goal: '修复登录按钮', candidate: { id: 'cand-12345678', revision: 2, artifacts: [] }, checklist: ['1. Missing tests', '2. Obvious mistakes'] },
    run_output: { summary: 'QA 判定通过，未给出说明', findings: [], verdict: { pass: true, outcome: 'pass', issues: [], reason: null, reason_was_default: true } },
    history_steps: [{ id: 'qa-h2', kind: 'role_result', tool: 'submit_role_result', created_at: '2026-11-24T08:05:00Z', status: 'ok', arguments: null, output: verdict }],
  };
  qaTimeline.run(`renderRoleRunTimeline({ id: 't-qa' }, [], [${JSON.stringify(qaRun)}], document.getElementById('role-runs-list'));`);
  const qaOuter = qaTimeline.$('role-runs-list').querySelector('details.role-run-fold');
  assert.equal(qaOuter.querySelectorAll('details.step-raw-record').length, 1, 'one raw-record fold per role');
  assert.match(flatten(qaTimeline, `document.getElementById('role-runs-list')`), /QA 判定：通过/);
  assert.ok(!flatten(qaTimeline, `document.getElementById('role-runs-list')`).includes('Lightweight gatekeeper QA passed.'));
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
  assert.match(steps[0].querySelector('.step-fold-caption').textContent, /模型请求 #1.*调用 read_file/);
  assert.match(steps[1].querySelector('.step-fold-caption').textContent, /模型请求 #2.*已完成修复。/);
  assert.equal(outer.querySelectorAll('details.step-raw-record').length, 1, 'one raw-record fold per role');

  // The first request does not repeat the full prompt inline; it points to 本棒输入 and keeps the request fold lazy.
  steps[0].open = true;
  steps[0].listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 20));
  const firstInput = steps[0].querySelectorAll('.step-io-body')[0];
  assert.match(nodeText(firstInput), /首轮完整提示词见本棒输入/);
  assert.ok(!nodeText(firstInput).includes('你是开发。'));
  assert.ok(!nodeText(firstInput).includes('请修复登录按钮。'));
  const firstFullRequest = firstInput.querySelector('details.raw-request-fold');
  assert.ok(firstFullRequest);
  assert.ok(!firstFullRequest.open);
  firstFullRequest.open = true;
  firstFullRequest.listeners.toggle[0]();
  assert.match(nodeText(firstFullRequest), /你是开发。/);
  assert.match(nodeText(firstFullRequest), /请修复登录按钮。/);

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
  assert.ok(!nodeText(fullRequest).includes('请修复登录按钮。'));
  fullRequest.open = true;
  fullRequest.listeners.toggle[0]();
  assert.match(nodeText(fullRequest), /请修复登录按钮。/);
  assert.equal(steps[2].querySelectorAll('details.step-raw-record').length, 0);
});


test('request captions include an ordinal so missing or identical responses stay distinguishable', () => {
  const page = consolePage();
  const same = { id: 'r', model: 'm', content: '相同输出', thinking: '', tool_calls: [], stop_reason: 'completed', usage: {} };
  const c1 = page.run(`modelRequestCaption('gpt', ${JSON.stringify(same)}, 1)`);
  const c2 = page.run(`modelRequestCaption('gpt', ${JSON.stringify(same)}, 2)`);
  assert.notEqual(c1, c2);
  assert.match(c1, /^模型请求 #1/);
  assert.match(c2, /^模型请求 #2/);
  const missing1 = page.run(`modelRequestCaption('gpt', null, 1)`);
  const missing2 = page.run(`modelRequestCaption('gpt', null, 2)`);
  assert.notEqual(missing1, missing2);
  assert.match(missing1, /^模型请求 #1/);
  assert.match(missing2, /^模型请求 #2/);
});

test('role timeline polling keeps the source cache, reuses step folds and preserves loaded content', async () => {
  const firstRequest = { model: 'gpt', input: [{ role: 'developer', content: '提示词' }, { role: 'user', content: '任务' }] };
  const firstResponse = { id: 'r1', model: 'gpt', content: '第一次回复', thinking: '', tool_calls: [], stop_reason: 'completed', usage: {} };
  const sources = {
    'model_requests:r1:request': firstRequest,
    'model_requests:r1:response': firstResponse,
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
    run_id: 'r-poll', index_label: '1', name: 'Dev', role: 'dev', kind: 'writer', state: 'running', verdict_badge: '正在执行',
    summary: '处理中', findings: [], harness: 'pi', model: 'gpt', duration_ms: 1000, default_open: true,
    run_input: { role: 'dev', purpose: '修复', refs: [], goal: '修复按钮' },
    run_output: { summary: '处理中', findings: [] },
    history_steps: [{ id: 'p1', kind: 'model', tool: null, created_at: '2026-11-24T08:01:05Z', status: 'ok', input_source: 'model_requests:r1:request', output_source: 'model_requests:r1:response', model: 'gpt', arguments: null, output: null }],
  };
  page.run(`globalThis.__runs = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-poll' }, [], __runs, document.getElementById('role-runs-list'));`);
  await new Promise(resolve => setTimeout(resolve, 20));
  const outer = page.$('role-runs-list').querySelector('details.role-run-fold');
  const stepList = outer.querySelector('.role-step-list');
  assert.equal(stepList.tagName, 'OL');
  assert.equal(stepList.children[0].tagName, 'LI');
  assert.ok(stepList.children[0].classList.contains('role-step-item'));
  const step = outer.querySelector('details.step-fold');
  assert.equal(stepList.children[0].children[0], step);
  step.open = true;
  step.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 20));
  const loadedText = nodeText(step.querySelectorAll('.step-io-body')[1]);
  assert.match(loadedText, /第一次回复/);
  const sourceReads = page.requests.filter(request => request.includes('/source?ref=')).length;
  assert.ok(sourceReads >= 2);

  const cmd = page.$('timeline-command');
  assert.equal(cmd.parentElement, outer.querySelector('.role-run-body'));
  const promptFold = outer.querySelector('details.role-run-prompt-fold');
  assert.ok(promptFold);
  promptFold.open = true;
  promptFold.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(nodeText(promptFold), /提示词/);
  page.run(`globalThis.__outer = document.getElementById('role-runs-list').querySelector('details.role-run-fold');
    globalThis.__body = __outer.querySelector('.role-run-body');
    globalThis.__summary = __outer.querySelector('summary');
    globalThis.__step = __outer.querySelector('details.step-fold');
    globalThis.__firstWrapper = __step.parentElement;
    globalThis.__stepSummary = __step.querySelector('summary');
    globalThis.__stepSummary.focus();
    globalThis.__inputBox = __outer.querySelector('.role-run-input');
    globalThis.__promptFold = __inputBox.querySelector('details.role-run-prompt-fold');
    globalThis.__promptBody = __promptFold.querySelector('.role-run-prompt-body');
    globalThis.__cmd = document.getElementById('timeline-command');
    globalThis.__replace = { body: 0, summary: 0 };
    const originalBodyReplace = __body.replaceChildren.bind(__body);
    __body.replaceChildren = (...nodes) => { __replace.body++; return originalBodyReplace(...nodes); };
    const originalSummaryReplace = __summary.replaceWith.bind(__summary);
    __summary.replaceWith = (...nodes) => { __replace.summary++; return originalSummaryReplace(...nodes); };
    __body.scrollTop = 37;
    __step.querySelector('.step-fold-body').scrollTop = 53;
    __inputBox.scrollTop = 17;
    __promptBody.scrollTop = 29;
    __cmd.scrollTop = 71;
    __runs[0].duration_ms = 4000;
    renderRoleRunTimeline({ id: 't-poll' }, [], __runs, document.getElementById('role-runs-list'));`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(json(page, '__replace'), { body: 0, summary: 0 }, 'a duration-only poll does not replace the body or summary');
  assert.equal(page.run(`__outer.querySelector('summary') === __summary`), true);
  assert.match(flatten(page, `__summary`), /4s/);
  assert.equal(page.run(`__outer.querySelector('.role-run-body') === __body`), true);
  assert.equal(page.run(`__body.scrollTop`), 37);
  assert.equal(page.run(`__step.querySelector('.step-fold-body').scrollTop`), 53);
  assert.equal(page.run(`__step === __outer.querySelector('details.step-fold')`), true);
  assert.equal(page.run(`__cmd.parentElement === __body && __cmd.scrollTop === 71`), true, 'the live command panel stays in place');

  page.run(`__runs[0].summary = '处理中（更新）';
    __runs[0].run_output = { summary: '处理中（更新）', findings: [{ description: '新发现' }] };
    renderRoleRunTimeline({ id: 't-poll' }, [], __runs, document.getElementById('role-runs-list'));`);
  await new Promise(resolve => setTimeout(resolve, 20));
  const again = page.$('role-runs-list').querySelector('details.role-run-fold');
  const stepAgain = again.querySelector('details.step-fold');
  assert.equal(page.run(`__step === document.getElementById('role-runs-list').querySelector('details.role-run-fold details.step-fold')`), true, 'the open step fold is reused');
  assert.equal(page.run(`__replace.body`), 0, 'updating role IO replaces only the changed IO section, not the whole body');
  assert.equal(page.run(`__replace.summary`), 0, 'summary text changes update in place');
  assert.equal(page.run(`__outer.querySelector('summary') === __summary`), true);
  assert.match(flatten(page, `__summary`), /处理中（更新）/);
  assert.equal(page.run(`__outer.querySelector('.role-run-input') === __inputBox`), true, 'unchanged input section and open prompt fold stay in place');
  assert.equal(page.run(`__inputBox.querySelector('details.role-run-prompt-fold') === __promptFold && __promptFold.open`), true);
  assert.match(nodeText(page.run(`__promptFold`)), /提示词/);
  assert.equal(page.run(`__inputBox.scrollTop === 17 && __promptBody.scrollTop === 29`), true);
  assert.equal(stepAgain.open, true);
  assert.match(nodeText(stepAgain.querySelectorAll('.step-io-body')[1]), /第一次回复/);
  assert.match(flatten(page, `document.getElementById('role-runs-list')`), /新发现/);
  assert.equal(page.run(`__cmd.parentElement === __body && __cmd.scrollTop === 71`), true);
  assert.equal(page.requests.filter(request => request.includes('/source?ref=')).length, sourceReads, 'polling does not refetch cached sources');

  // A new step and summary count change keep existing step/list nodes (and focus/scroll) in place.
  page.run(`__runs[0].summary = '处理中（新增步骤）';
    __runs[0].run_output = { summary: '处理中（新增步骤）', findings: [{ description: '新发现' }] };
    __runs[0].history_steps.push({ id: 'p2', kind: 'model', tool: null, created_at: '2026-11-24T08:01:15Z', status: 'ok', input_source: 'model_requests:r2:request', output_source: 'model_requests:r2:response', model: 'gpt', arguments: null, output: null });
    renderRoleRunTimeline({ id: 't-poll' }, [], __runs, document.getElementById('role-runs-list'));`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(page.run(`__outer.querySelector('summary') === __summary`), true);
  assert.match(flatten(page, `__summary`), /2 步/);
  assert.match(flatten(page, `__summary`), /处理中（新增步骤）/);
  assert.equal(page.run(`__replace.summary`), 0);
  const listAfter = page.$('role-runs-list').querySelector('.role-step-list');
  assert.equal(listAfter.children.length, 2);
  assert.equal(page.run(`__firstWrapper === document.getElementById('role-runs-list').querySelector('.role-step-list').children[0]`), true, 'the existing li wrapper stays in place');
  assert.equal(page.run(`__step === __firstWrapper.children[0]`), true, 'the existing step details stays in place');
  assert.equal(page.run(`document.getElementById('role-runs-list').querySelector('.role-step-list').children[1].children[0].dataset.stepKey`), 'p2');
  assert.equal(page.run(`__stepSummary.ownerFocus`), true, 'focus on the existing step summary is retained');
  assert.equal(page.run(`__step.querySelector('.step-fold-body').scrollTop === 53 && __body.scrollTop === 37`), true);
  assert.equal(page.run(`__cmd.parentElement === __body && __cmd.scrollTop === 71`), true);
});

test('a later request with an unreadable previous source shows its own entries instead of the first-request note', async () => {
  const secondRequest = {
    model: 'gpt', input: [
      { role: 'developer', content: '提示词' },
      { role: 'user', content: '任务' },
      { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"src/a.ts"}' },
      { type: 'function_call_output', call_id: 'call_1', output: '新增工具结果' },
    ],
  };
  const secondResponse = { id: 'r2', model: 'gpt', content: '完成', thinking: '', tool_calls: [], stop_reason: 'completed', usage: {} };
  const sources = { 'model_requests:r1:request': { complete: false, missing_reason: 'not_captured_or_unavailable' }, 'model_requests:r2:request': secondRequest, 'model_requests:r2:response': secondResponse };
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
    run_id: 'r-missing-prev', index_label: '1', name: 'Dev', role: 'dev', kind: 'writer', state: 'completed', verdict_badge: '已完成',
    summary: '完成', findings: [], harness: 'pi', model: 'gpt', duration_ms: 1000, default_open: true,
    run_input: { role: 'dev', purpose: null, refs: [], goal: '任务' }, run_output: { summary: '完成', findings: [] },
    history_steps: [
      { id: 'm1', kind: 'model', tool: null, created_at: '2026-11-24T08:01:00Z', status: 'ok', input_source: 'model_requests:r1:request', output_source: 'model_requests:r1:response', model: 'gpt', arguments: null, output: null },
      { id: 'm2', kind: 'model', tool: null, created_at: '2026-11-24T08:01:10Z', status: 'ok', input_source: 'model_requests:r2:request', output_source: 'model_requests:r2:response', model: 'gpt', arguments: null, output: null },
    ],
  };
  page.run(`globalThis.__runs = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-missing-prev' }, [], __runs, document.getElementById('role-runs-list'));`);
  await new Promise(resolve => setTimeout(resolve, 20));
  const steps = page.$('role-runs-list').querySelectorAll('details.step-fold');
  steps[1].open = true;
  steps[1].listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 20));
  const input = steps[1].querySelectorAll('.step-io-body')[0];
  assert.match(nodeText(input), /上一条请求记录不可读/);
  assert.ok(!nodeText(input).includes('首轮完整提示词见本棒输入'));
  const direct = input.querySelectorAll(':scope > .io-entry');
  assert.equal(direct.length, 4);
  assert.match(nodeText(direct[2]), /read_file（读取文件）/);
  assert.match(nodeText(direct[3]), /新增工具结果/);
});

test('a running role gains 本棒输入 完整提示词 when its first model request arrives', async () => {
  const request = { model: 'gpt', input: [{ role: 'developer', content: '系统提示词' }, { role: 'user', content: '任务' }] };
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    if (path.includes('/source?ref=')) {
      const ref = decodeURIComponent(path.slice(path.indexOf('/source?ref=') + '/source?ref='.length));
      return [200, { source: ref === 'model_requests:first:request' ? request : { complete: false, missing_reason: 'not_captured_or_unavailable' } }];
    }
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const block = {
    run_id: 'r-first', index_label: '1', name: 'Dev', role: 'dev', kind: 'writer', state: 'running', verdict_badge: '正在执行',
    summary: '处理中', findings: [], harness: 'pi', model: 'gpt', duration_ms: 500, default_open: true,
    run_input: { role: 'dev', purpose: null, refs: [], goal: '任务' }, run_output: { summary: '处理中', findings: [] },
    history_steps: [],
  };
  page.run(`globalThis.__runs = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-first-late' }, [], __runs, document.getElementById('role-runs-list'));`);
  await new Promise(resolve => setTimeout(resolve, 10));
  let outer = page.$('role-runs-list').querySelector('details.role-run-fold');
  assert.equal(outer.querySelector('details.role-run-prompt-fold'), null);
  page.run(`__runs[0].history_steps = [{ id: 'first', kind: 'model', tool: null, created_at: '2026-11-24T08:01:00Z', status: 'ok', input_source: 'model_requests:first:request', output_source: 'model_requests:first:response', model: 'gpt', arguments: null, output: null }];
    renderRoleRunTimeline({ id: 't-first-late' }, [], __runs, document.getElementById('role-runs-list'));`);
  await new Promise(resolve => setTimeout(resolve, 20));
  outer = page.$('role-runs-list').querySelector('details.role-run-fold');
  const promptFold = outer.querySelector('details.role-run-prompt-fold');
  assert.ok(promptFold, 'the first model request adds the 本棒输入 prompt fold');
  promptFold.open = true;
  promptFold.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(nodeText(promptFold), /系统提示词/);
});

test('writer output only shows a candidate when the run output carries one', () => {
  const page = consolePage();
  const base = { run_id: 'd1', name: 'Dev', state: 'failed', findings: [], run_input: { role: 'dev', purpose: null, refs: [], goal: '修复' }, run_output: { summary: null, findings: [] } };
  const failed = page.run(`(() => {
    const node = buildRoleRunIoNodes({ id: 't' }, ${JSON.stringify(base)}, [], async () => ({ complete: false, text: 'x' }));
    const walk = n => typeof n === 'string' ? n : [n.textContent, ...n.children.map(walk)].filter(Boolean).join('\\n');
    return walk(node);
  })()`);
  assert.ok(!failed.includes('候选：'));
  const produced = page.run(`(() => {
    const node = buildRoleRunIoNodes({ id: 't' }, ${JSON.stringify({ ...base, state: 'completed', run_output: { summary: '完成', findings: [], candidate: { id: 'cand-new', revision: 2, artifacts: [] } } })}, [], async () => ({ complete: false, text: 'x' }));
    const walk = n => typeof n === 'string' ? n : [n.textContent, ...n.children.map(walk)].filter(Boolean).join('\\n');
    return walk(node);
  })()`);
  assert.match(produced, /候选：cand-new · 修订 2/);
});
