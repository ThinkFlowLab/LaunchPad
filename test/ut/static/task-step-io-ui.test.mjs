import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';
import { modelTextIdentity } from '../../../dist/storage/history-bodies.js';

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
const nodeText = node => [node.textContent, ...node.children.map(nodeText)].filter(Boolean).join('\\n');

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

test('completed role runs show input/output by default and keep their execution record folded with a readable summary', async () => {
  const sources = {
    'model_requests:r1:request': { input: [{ role: 'developer', content: '你是开发。' }, { role: 'user', content: '修复登录按钮' }] },
    'model_requests:r1:response': { id: 'resp-1', model: 'gpt-5.4', content: '我先读取文件。完整输出补充。', thinking: 'HIDDEN', tool_calls: [], stop_reason: 'completed', usage: {} },
  };
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    if (path.includes('/source?ref=')) {
      const ref = decodeURIComponent(path.slice(path.indexOf('/source?ref=') + '/source?ref='.length));
      return [200, { source: sources[ref] ?? { complete: false, missing_reason: 'not_captured_or_unavailable' } }];
    }
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const longResult = 'x'.repeat(700) + 'LONG-RESULT-END';
  const block = {
    run_id: 'r-dev', index_label: '1', name: 'Dev', role: 'dev', kind: 'writer', state: 'completed', verdict_badge: '已交回候选',
    summary: '已完成修复', findings: [], harness: 'pi', model: 'gpt-5.4', duration_ms: 65000, default_open: false,
    steps_loaded: true, steps_summary: { steps: 4, tools: 1, commands: 1, has_error: false },
    run_input: { role: 'dev', purpose: '修复登录按钮', refs: ['task_history:1'], goal: '修复登录按钮', criteria: ['按钮可用'] },
    run_output: {
      summary: '已完成修复', findings: [{ description: '发现 A' }],
      candidate: { id: 'cand-1', revision: 2, artifacts: [{ kind: 'code', reference: 'candidate', version: 'tree' }] },
    },
    prompt_source: 'model_requests:r1:request',
    raw_record: { summary: '已完成修复' },
    history_steps: [
      { id: 'm1', kind: 'model', tool: null, created_at: '2026-11-24T08:01:00Z', status: 'ok', input_source: 'model_requests:r1:request', output_source: 'model_requests:r1:response', model: 'gpt-5.4', output_preview: '我先读取文件。', output_preview_truncated: true },
      { id: 't1', kind: 'tool', tool: 'read_file', created_at: '2026-11-24T08:01:02Z', status: 'ok', arguments: { path: 'src/login.ts' }, output: { content: 'file body' }, input_source: 'task_history:1', output_source: 'task_history:2' },
      { id: 'm2', kind: 'model', tool: null, created_at: '2026-11-24T08:01:03Z', status: 'ok', input_source: 'model_requests:r2:request', output_source: 'model_requests:r2:response', model: 'gpt-5.4', output_preview: '已完成修复。', output_preview_truncated: false },
      { id: 't2', kind: 'tool', tool: 'run_command', created_at: '2026-11-24T08:01:04Z', status: 'ok', arguments: { command: 'npm test' }, output: longResult, input_source: 'task_history:3', output_source: 'task_history:4' },
    ],
  };
  page.run(`globalThis.__runs = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-render' }, [], __runs, document.getElementById('role-runs-list'));`);
  const container = page.$('role-runs-list');
  const outer = container.querySelector('details.role-run-fold');
  assert.ok(outer);
  assert.equal(outer.open, true, 'completed runs are expanded by default so input/output are visible');
  const io = outer.querySelector('.role-run-io');
  assert.deepEqual([...io.children].map(child => child.className.split(' ').slice(-1)[0]), ['role-run-input', 'role-middle-fold', 'role-run-output']);
  const roleText = flatten(page, `document.getElementById('role-runs-list')`);
  for (const expected of ['本棒输入', '委派说明：修复登录按钮', '任务目标：修复登录按钮', '完整提示词', '本棒输出', '本棒结论：', '已完成修复', '发现 A', '候选：cand-1', '原始记录']) {
    assert.ok(roleText.includes(expected), expected);
  }
  assert.equal(page.requests.filter(request => request.includes('/source?ref=')).length, 0, 'the initial view does not read sources');

  const middle = outer.querySelector('details.role-middle-fold');
  assert.ok(middle);
  assert.equal(middle.open, false, '中间过程 is collapsed by default');
  const middleSummary = nodeText(middle.querySelector('summary'));
  assert.match(middleSummary, /中间过程/);
  assert.match(middleSummary, /4 步/);
  assert.match(middleSummary, /工具 1/);
  assert.match(middleSummary, /命令 1/);
  assert.match(middleSummary, /1m 5s/);
  assert.match(middleSummary, /未出现错误/);

  middle.open = true;
  middle.listeners.toggle[0]();
  assert.equal(page.requests.filter(request => request.includes('/source?ref=')).length, 0, 'expanding the middle process does not fetch each step source');
  const middleText = nodeText(middle);
  const atModel = middleText.indexOf('我先读取文件。');
  const atCall = middleText.indexOf('read_file（读取文件）');
  const atResult = middleText.indexOf('file body');
  const atNextModel = middleText.indexOf('已完成修复。');
  assert.ok(atModel >= 0 && atCall > atModel && atResult > atCall && atNextModel > atResult, middleText.slice(0, 400));
  assert.match(middleText, /路径：src\/login\.ts/);
  assert.match(middleText, /命令：npm test/);
  assert.ok(!middleText.includes('"content": "file body"') && !middleText.includes('stop_reason'), 'only readable text is rendered');
  const longFold = middle.querySelector('details.exec-result-fold');
  assert.ok(longFold, 'long tool results are folded');
  assert.equal(longFold.open, false);
  assert.match(nodeText(longFold.querySelector('summary')), /查看结果全文/);
  assert.ok(nodeText(longFold).includes('LONG-RESULT-END'));

  const modelFold = middle.querySelector('details.exec-full-fold');
  assert.ok(modelFold, 'model text keeps a full-text fold');
  assert.equal(modelFold.open, false);
  modelFold.open = true;
  modelFold.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(nodeText(modelFold), /完整输出补充/);
  assert.ok(!nodeText(modelFold).includes('HIDDEN'));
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

test('role timeline polling preserves open state and lazy-loads older run steps per run without step sources', async () => {
  const sources = {};
  const requested = [];
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    requested.push(path);
    if (path === '/api/tasks/t-old/runs/run-old/steps') {
      return [200, {
        run_id: 'run-old', steps_loaded: true,
        steps_summary: { steps: 2, tools: 1, commands: 0, has_error: false },
        history_steps: [
          { id: 'old-m1', kind: 'model', tool: null, created_at: '2026-11-24T07:59:00Z', status: 'ok', input_source: 'model_requests:old:request', output_source: 'model_requests:old:response', model: 'gpt', output_preview: '较早一棒的模型文字。', output_preview_truncated: false },
          { id: 'old-t1', kind: 'tool', tool: 'read_file', created_at: '2026-11-24T07:59:02Z', status: 'ok', arguments: { path: 'src/old.ts' }, output: { content: 'old file body' }, input_source: 'task_history:1', output_source: 'task_history:2' },
        ],
        steering: [
          { guidance_id: 'g1', instruction: '先补回归测试', actor: 'u-1', source: 'console', status: 'absorbed', summary: '调整摘要：先补测试', at: '2026-11-24T07:59:03Z',
            phases: [{ phase: 'submitted', at: '2026-11-24T07:58:00Z' }, { phase: 'delivered', role: 'dev', attempt: 1, at: '2026-11-24T07:59:03Z' }, { phase: 'absorbed', role: 'dev', at: '2026-11-24T07:59:04Z', summary: '调整摘要：先补测试' }] },
        ],
      }];
    }
    if (path.includes('/source?ref=')) {
      const ref = decodeURIComponent(path.slice(path.indexOf('/source?ref=') + '/source?ref='.length));
      return [200, { source: sources[ref] ?? { complete: false, missing_reason: 'not_captured_or_unavailable' } }];
    }
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const clientLogs = [
    { id: 'l1', task_id: 't-old', created_at: '2026-11-24T07:58:00Z', content: JSON.stringify({ type: 'steering', phase: 'submitted', guidance_id: 'g1', instruction: '先补回归测试', actor: 'u-1', source: 'console' }) },
    { id: 'l2', task_id: 't-old', created_at: '2026-11-24T07:59:04Z', content: JSON.stringify({ type: 'steering', phase: 'absorbed', guidance_id: 'g1', instruction: '先补回归测试', summary: '调整摘要：先补测试', actor: 'role:dev', source: 'executing_role_reply' }) },
  ];
  const block = {
    run_id: 'run-old', index_label: '1', name: 'Dev', role: 'dev', kind: 'writer', state: 'completed', verdict_badge: '已交回候选',
    summary: '较早完成', findings: [], harness: 'pi', model: 'gpt', duration_ms: 120000,
    run_input: { role: 'dev', purpose: '修复旧问题', refs: [], goal: '修复旧问题' },
    run_output: { summary: '较早完成', findings: [] },
    prompt_source: 'model_requests:old:request',
    history_steps: [], steps_loaded: false,
    steps_summary: { steps: 2, tools: 1, commands: 0, has_error: false },
  };
  page.run(`globalThis.__runs = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-old' }, ${JSON.stringify(clientLogs)}, __runs, document.getElementById('role-runs-list'));`);
  await new Promise(resolve => setTimeout(resolve, 10));
  const outer = page.$('role-runs-list').querySelector('details.role-run-fold');
  assert.equal(outer.open, true);
  const roleText = flatten(page, `document.getElementById('role-runs-list')`);
  for (const expected of ['本棒输入', '完整提示词', '本棒输出', '中间过程', '2 步', '工具 1']) assert.ok(roleText.includes(expected), expected);
  assert.ok(!roleText.includes('较早一棒的模型文字。'), 'older run steps are not in the list payload');
  const middle = outer.querySelector('details.role-middle-fold');
  assert.equal(middle.open, false);
  assert.equal(requested.filter(path => path.includes('/runs/run-old/steps')).length, 0);

  middle.open = true;
  middle.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 20));
  const fetched = page.$('role-runs-list').querySelector('details.role-middle-fold');
  assert.equal(requested.filter(path => path.includes('/runs/run-old/steps')).length, 1, 'opening the middle process loads the run steps once');
  assert.equal(fetched.open, true);
  const text = nodeText(fetched);
  for (const expected of ['较早一棒的模型文字。', 'read_file（读取文件）', 'src/old.ts', 'old file body', '用户消息', '运行中指导', '先补回归测试', '已投递', '已吸收', '调整摘要：先补测试']) {
    assert.ok(text.includes(expected), expected);
  }
  assert.equal(requested.filter(path => path.includes('/source?ref=')).length, 0, 'required steps carry previews, results and steering without /source');
  // A later poll with the same completed block reuses cached steps and preserves the open state.
  page.run(`renderRoleRunTimeline({ id: 't-old' }, ${JSON.stringify(clientLogs)}, __runs, document.getElementById('role-runs-list'));`);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(page.$('role-runs-list').querySelector('details.role-middle-fold').open, true);
  assert.equal(requested.filter(path => path.includes('/runs/run-old/steps')).length, 1);
});

test('role inputs carry the manager wake reason while worker delegation and QA candidate/checklist stay readable', () => {
  const page = consolePage();
  const manager = {
    run_id: 'mgr-2', index_label: '3', name: 'Manager', state: 'running', findings: [],
    run_input: {
      role: 'manager', purpose: null, refs: [], goal: '修复登录按钮',
      wake_reason: 'dev 交回结果：已完成修复；独立 QA 验收退回：缺少回归测试', wake_source: 'dev、qa',
    },
    run_output: { summary: '处理中', findings: [] },
  };
  const managerText = page.run(`(() => {
    const node = buildRoleRunIoNodes({ id: 't' }, ${JSON.stringify(manager)}, [], async () => ({ complete: false, text: 'x' }));
    const walk = n => typeof n === 'string' ? n : [n.textContent, ...n.children.map(walk)].filter(Boolean).join('\\n');
    return walk(node);
  })()`);
  assert.match(managerText, /唤醒原因：dev 交回结果：已完成修复；独立 QA 验收退回：缺少回归测试/);

  const worker = {
    run_id: 'dev-1', index_label: '1', name: 'Dev', state: 'running', findings: [],
    run_input: { role: 'dev', purpose: '修复登录按钮并补测试', refs: ['task_history:9'], goal: '修复登录按钮' },
    run_output: { summary: '处理中', findings: [] },
  };
  const workerText = page.run(`(() => {
    const node = buildRoleRunIoNodes({ id: 't' }, ${JSON.stringify(worker)}, [], async () => ({ complete: false, text: 'x' }));
    const walk = n => typeof n === 'string' ? n : [n.textContent, ...n.children.map(walk)].filter(Boolean).join('\\n');
    return walk(node);
  })()`);
  assert.match(workerText, /委派说明：修复登录按钮并补测试/);
  assert.match(workerText, /参考记录：task_history:9/);

  const qa = {
    run_id: 'qa-1', index_label: '2', name: 'Independent QA', state: 'completed', findings: [],
    run_input: { role: 'qa', purpose: null, refs: [], goal: '修复登录按钮', candidate: { id: 'cand-123', revision: 2, artifacts: [] }, checklist: ['1. Missing tests'] },
    run_output: { summary: 'QA 判定通过，未给出说明', findings: [], verdict: { pass: true, outcome: 'pass', issues: [], reason: null, reason_was_default: true } },
  };
  const qaText = page.run(`(() => {
    const node = buildRoleRunIoNodes({ id: 't' }, ${JSON.stringify(qa)}, [], async () => ({ complete: false, text: 'x' }));
    const walk = n => typeof n === 'string' ? n : [n.textContent, ...n.children.map(walk)].filter(Boolean).join('\\n');
    return walk(node);
  })()`);
  for (const expected of ['候选：cand-123 · 修订 2', '检查清单：', 'Missing tests', 'QA 判定通过，未给出说明']) assert.ok(qaText.includes(expected), expected);
});

test('execution errors mark the middle summary and expand a failed result automatically', () => {
  const page = consolePage();
  const block = {
    run_id: 'r-err', index_label: '1', name: 'Dev', state: 'failed', verdict_badge: '中断',
    summary: null, findings: [], harness: 'pi', model: 'gpt', duration_ms: 13000,
    run_input: { role: 'dev', purpose: null, refs: [], goal: '修复' },
    run_output: { summary: null, findings: [] },
    steps_loaded: true,
    history_steps: [
      { id: 'bad', kind: 'tool', tool: 'run_command', created_at: '2026-11-24T08:01:00Z', status: 'error', arguments: { command: 'npm test' }, output: { error: 'boom', output: 'E'.repeat(700) }, input_source: 'task_history:1', output_source: 'task_history:2' },
    ],
  };
  page.run(`globalThis.__runs = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-err' }, [], __runs, document.getElementById('role-runs-list'));`);
  const middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  assert.equal(middle.open, false);
  assert.match(nodeText(middle.querySelector('summary')), /出现过错误/);
  const failed = middle.querySelector('details.exec-result-fold');
  assert.ok(failed);
  assert.equal(failed.open, true, 'a failed step result opens automatically');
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

test('middle process treats per-run steps as authoritative so a sparse rich log page cannot drop tool steps', async () => {
  const sourceRequests = [];
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    if (path.includes('/source?ref=')) sourceRequests.push(path);
    if (path === '/api/tasks/t-steps/runs/run-steps/steps') {
      return [200, {
        run_id: 'run-steps', steps_loaded: true,
        steps_summary: { steps: 3, tools: 3, commands: 0, has_error: false },
        history_steps: [
          { id: 's-a', kind: 'tool', tool: 'read_file', created_at: '2026-11-24T08:01:01Z', status: 'ok', arguments: { path: 'src/a.ts' }, output: { content: 'body A' }, input_source: 'task_history:1', output_source: 'task_history:2' },
          { id: 's-b', kind: 'tool', tool: 'read_file', created_at: '2026-11-24T08:01:02Z', status: 'ok', arguments: { path: 'src/b.ts' }, output: { content: 'body B' }, input_source: 'task_history:3', output_source: 'task_history:4' },
          { id: 's-c', kind: 'tool', tool: 'read_file', created_at: '2026-11-24T08:01:03Z', status: 'ok', arguments: { path: 'src/c.ts' }, output: { content: 'body C' }, input_source: 'task_history:5', output_source: 'task_history:6' },
        ],
      }];
    }
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const logs = [{ id: 'log-c', task_id: 't-steps', run_id: 'run-steps', created_at: '2026-11-24T08:01:03Z', content: JSON.stringify({ type: 'tool', name: 'read_file', arguments: { path: 'src/c.ts' }, result: { content: 'body C' } }) }];
  const block = {
    run_id: 'run-steps', index_label: '1', name: 'Dev', role: 'dev', state: 'completed', verdict_badge: '已完成',
    summary: '三步完成', findings: [], harness: 'pi', duration_ms: 3000,
    started_at: '2026-11-24T08:01:00Z', ended_at: '2026-11-24T08:01:05Z',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '读取三个文件' },
    run_output: { summary: '三步完成', findings: [] },
    steps_loaded: false, history_steps: [], steps_summary: { steps: 3, tools: 3, commands: 0, has_error: false },
  };
  page.run(`globalThis.__runs = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-steps' }, ${JSON.stringify(logs)}, __runs, document.getElementById('role-runs-list'));`);
  const middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  const before = nodeText(middle.querySelector('summary'));
  assert.match(before, /3 步/);
  assert.match(before, /工具 3/);
  middle.open = true;
  middle.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 20));
  const loadedMiddle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  const text = nodeText(loadedMiddle);
  for (const expected of ['src/a.ts', 'src/b.ts', 'src/c.ts', 'body A', 'body B', 'body C']) assert.ok(text.includes(expected), expected);
  assert.equal(text.split('src/c.ts').length - 1, 1, 'the sparse rich log does not duplicate or replace history step C');
  assert.equal(nodeText(loadedMiddle.querySelector('summary')), before, 'summary stays identical before and after loading steps');
  assert.equal(sourceRequests.length, 0);
});

test('unauthorized step bodies show an explicit permission reason and never request /source', async () => {
  const sourceRequests = [];
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    if (path.includes('/source?ref=')) sourceRequests.push(path);
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const steps = [
    { id: 'perm-model', kind: 'model', created_at: '2026-11-24T08:01:00Z', status: 'ok', body_omitted: true, output: null, output_source: null, source_ref: null, input_source: null, model: 'gpt-5.4' },
    { id: 'perm-tool', kind: 'tool', tool: 'read_file', created_at: '2026-11-24T08:01:01Z', status: 'ok', body_omitted: true, arguments: null, output: null, input_source: null, output_source: null, source_ref: null, input_omitted: true, output_omitted: true, oversize: true },
    { id: 'perm-event', kind: 'event', created_at: '2026-11-24T08:01:02Z', status: 'ok', body_omitted: true, source_ref: null, output: null, arguments: null },
  ];
  const block = {
    run_id: 'run-perm', index_label: '1', name: 'Dev', state: 'completed', findings: [], summary: '完成',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '修复' }, run_output: { summary: '完成', findings: [] },
    steps_loaded: true, steps_summary: { steps: 3, tools: 1, commands: 0, has_error: false }, history_steps: steps,
  };
  page.run(`globalThis.__runs = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-perm' }, [], __runs, document.getElementById('role-runs-list'));`);
  const middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  const text = nodeText(middle);
  assert.ok(!text.includes('模型未输出文字。'));
  assert.ok(!text.includes('没有返回内容。'));
  assert.ok((text.match(/当前授权看不到这条原始记录。/g) || []).length >= 3, text);
  assert.equal(sourceRequests.length, 0, 'permission-denied bodies do not read /source');
});

test('oversized tool arguments and role event bodies keep on-demand source folds', async () => {
  const hugeArgs = 'ARG-BLOB-' + 'A'.repeat(70000) + '-ARG-END';
  const hugeOutput = 'OUT-BLOB-' + 'B'.repeat(70000) + '-OUT-END';
  const hugeEvent = 'EVENT-BLOB-' + 'C'.repeat(70000) + '-EVENT-END';
  const sources = {
    'task_history:10': { data: { name: 'write_big', arguments: { blob: hugeArgs } } },
    'task_history:11': { data: { observation: { data: { content: hugeOutput } } } },
    'task_history:12': { data: { type: 'message', data: { text: hugeEvent } } },
  };
  const sourceRequests = [];
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    if (path.includes('/source?ref=')) {
      sourceRequests.push(path);
      const ref = decodeURIComponent(path.slice(path.indexOf('/source?ref=') + '/source?ref='.length));
      return [200, { source: sources[ref] ?? { complete: false, missing_reason: 'not_captured_or_unavailable' } }];
    }
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const steps = [
    { id: 'big-tool', kind: 'tool', tool: 'write_big', created_at: '2026-11-24T08:01:00Z', status: 'ok', arguments: null, input_omitted: true, input_source: 'task_history:10', output: null, output_omitted: true, output_source: 'task_history:11', oversize: true, body_omitted: false, source_ref: 'task_history:10' },
    { id: 'big-event', kind: 'event', created_at: '2026-11-24T08:01:01Z', status: 'ok', body_omitted: true, oversize: true, source_ref: 'task_history:12', arguments: null, output: null },
  ];
  const block = {
    run_id: 'run-big', index_label: '1', name: 'Dev', state: 'completed', findings: [], summary: '大步骤',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '大结果' }, run_output: { summary: '大步骤', findings: [] },
    steps_loaded: true, steps_summary: { steps: 2, tools: 1, commands: 0, has_error: false }, history_steps: steps,
  };
  page.run(`globalThis.__runs = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-big' }, [], __runs, document.getElementById('role-runs-list'));`);
  const middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(sourceRequests.length, 0, 'oversized steps do not fetch their sources until the reader opens a fold');
  const text = nodeText(middle);
  assert.match(text, /查看完整调用参数/);
  assert.match(text, /查看失败结果全文|查看结果全文/);
  assert.match(text, /查看原始记录/);
  const argsFold = middle.querySelector('details.exec-args-fold');
  assert.ok(argsFold);
  assert.equal(argsFold.open, false);
  argsFold.open = true;
  argsFold.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(nodeText(argsFold).includes('ARG-BLOB-'));
  const resultFold = middle.querySelectorAll('details.exec-result-fold').find(fold => fold !== argsFold && nodeText(fold).includes('OUT-END') === false);
  // Open both source result/event folds on demand.
  for (const fold of middle.querySelectorAll('details.exec-result-fold')) {
    if (fold === argsFold) continue;
    if (nodeText(fold).includes('展开后读取')) {
      fold.open = true;
      fold.listeners.toggle[0]();
    }
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  const loaded = nodeText(middle);
  assert.ok(loaded.includes('OUT-BLOB-'));
  assert.ok(loaded.includes('EVENT-BLOB-'));
  assert.ok(resultFold, 'a folded result or event source exists');
});

test('oversized Pi native merged tool steps keep args/result source folds without becoming a generic event', () => {
  const page = consolePage();
  const block = {
    run_id: 'run-pi-huge-ui', index_label: '1', name: 'Dev', state: 'completed', findings: [], summary: '完成',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '读取大文件' }, run_output: { summary: '完成', findings: [] },
    steps_loaded: true, steps_summary: { steps: 2, tools: 1, commands: 1, has_error: true },
    history_steps: [
      { id: 'huge-ok', kind: 'tool', tool: 'read', call_id: 'huge-ok', created_at: '2026-11-24T08:01:01Z', status: 'ok', arguments: { path: 'big.txt' }, output: null, output_omitted: true, oversize: true, input_source: 'task_history:1', output_source: 'task_history:2' },
      { id: 'huge-fail', kind: 'tool', tool: 'bash', call_id: 'huge-fail', created_at: '2026-11-24T08:01:02Z', status: 'error', arguments: { command: 'npm test' }, output: null, output_omitted: true, oversize: true, input_source: 'task_history:3', output_source: 'task_history:4' },
    ],
  };
  page.run(`globalThis.__hugeRuns = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-pi-huge-ui' }, [], __hugeRuns, document.getElementById('role-runs-list'));`);
  const middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  const text = nodeText(middle);
  assert.equal(middle.querySelectorAll('.exec-tool').length, 2, 'merged oversized completions do not add generic event entries');
  assert.ok(text.includes('big.txt'));
  assert.ok(text.includes('npm test'));
  assert.ok(text.includes('失败'));
  assert.equal(middle.querySelectorAll('details.exec-result-fold').length, 2, 'oversized results keep on-demand source folds');
  assert.ok(nodeText(middle.querySelector('summary')).includes('2 步'));
  assert.ok(nodeText(middle.querySelector('summary')).includes('工具 1'));
  assert.ok(nodeText(middle.querySelector('summary')).includes('命令 1'));
  assert.ok(nodeText(middle.querySelector('summary')).includes('出现过错误'));
  const resultSource = page.run(`stepSourceText('task_history:4', { schema_version: 1, data: { type: 'tool_result', data: { result: { content: [{ type: 'text', text: 'HUGE-PI-RESULT' }] } } } })`);
  assert.equal(resultSource, 'HUGE-PI-RESULT', 'the oversized completion source unfolds to readable Pi result text');
  const argsSource = page.run(`stepSourceText('task_history:3', { schema_version: 1, data: { type: 'tool_call', data: { arguments: { command: 'npm test' } } } })`);
  assert.match(argsSource, /"command": "npm test"/);
});

test('protocol tool results render readable text while raw JSON stays in the raw-record fold', () => {
  const page = consolePage();
  const steps = [
    { id: 'proto-delegate', kind: 'tool', tool: 'delegate_role', created_at: '2026-11-24T08:01:00Z', status: 'ok', arguments: { role: 'dev', purpose: '修复登录按钮' }, output: { result_ref: 'task_history:99', summary: '已委派 dev 修复登录按钮', findings: [] }, input_source: 'task_history:1', output_source: 'task_history:2' },
    { id: 'proto-accept', kind: 'tool', tool: 'submit_acceptance', created_at: '2026-11-24T08:01:01Z', status: 'ok', arguments: { pass: true, issues: [] }, output: { submitted: true, submission: { pass: true, issues: [] }, submission_name: 'submit_acceptance' }, input_source: 'task_history:3', output_source: 'task_history:4' },
  ];
  const block = {
    run_id: 'run-proto', index_label: '1', name: 'Manager', state: 'completed', findings: [], summary: '委派完成',
    run_input: { role: 'manager', purpose: null, refs: [], goal: '修复' }, run_output: { summary: '委派完成', findings: [] },
    steps_loaded: true, steps_summary: { steps: 2, tools: 2, commands: 0, has_error: false }, history_steps: steps,
  };
  page.run(`globalThis.__runs = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-proto' }, [], __runs, document.getElementById('role-runs-list'));`);
  const middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  const resultBoxes = middle.querySelectorAll('.exec-tool-result');
  assert.equal(resultBoxes.length, 2);
  const first = nodeText(resultBoxes[0]);
  const second = nodeText(resultBoxes[1]);
  assert.match(first, /结果记录：task_history:99/);
  assert.match(first, /摘要：已委派 dev 修复登录按钮/);
  assert.ok(!first.includes('"result_ref"') && !first.includes('"summary"'));
  assert.match(second, /QA 判定：通过/);
  assert.ok(!second.includes('"submitted"') && !second.includes('"outcome"'));
  const rawFolds = middle.querySelectorAll('details.step-raw-record');
  assert.equal(rawFolds.length, 2);
  assert.ok(rawFolds.every(fold => fold.open === false && nodeText(fold.querySelector('summary')).includes('原始记录')));
});

test('empty model text renders one weak hint instead of an empty model card or full-output fold', () => {
  const sourceRequests = [];
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    if (path.includes('/source?ref=')) sourceRequests.push(path);
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const block = {
    run_id: 'run-empty-model', index_label: '1', name: 'Dev', state: 'completed', findings: [], summary: '完成',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '修复' }, run_output: { summary: '完成', findings: [] },
    steps_loaded: true, steps_summary: { steps: 1, tools: 0, commands: 0, has_error: false },
    history_steps: [{ id: 'empty-model', kind: 'model', tool: null, created_at: '2026-11-24T08:01:00Z', status: 'ok', input_source: 'model_requests:e:request', output_source: 'model_requests:e:response', model: 'gpt-5.4', output_preview: '', output_preview_truncated: false, body_omitted: false }],
  };
  page.run(`globalThis.__runs = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-empty-model' }, [], __runs, document.getElementById('role-runs-list'));`);
  const middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  const text = nodeText(middle);
  assert.ok(!text.includes('模型未输出文字。'));
  assert.ok(!text.includes('模型可见文字'));
  assert.ok(!text.includes('查看完整输出'));
  assert.ok(text.includes('本回合未输出可见文字。'));
  assert.equal(sourceRequests.length, 0);
});

test('polling keeps nested result and full-text folds open and restores middle scroll position', async () => {
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    if (path.includes('/source?ref=')) return [200, { source: { id: 'resp', model: 'gpt', content: 'FULL-MODEL-TEXT', tool_calls: [], stop_reason: 'completed', usage: {} } }];
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const longResult = 'R'.repeat(700) + 'LONG-FOLD-END';
  const block = {
    run_id: 'run-live-fold', index_label: '1', name: 'Dev', state: 'running', findings: [], summary: '执行中',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '修复' }, run_output: { summary: '执行中', findings: [] },
    steps_loaded: true, steps_summary: { steps: 2, tools: 1, commands: 0, has_error: false },
    history_steps: [
      { id: 'fold-model', kind: 'model', created_at: '2026-11-24T08:01:00Z', status: 'ok', input_source: 'model_requests:m:request', output_source: 'model_requests:m:response', model: 'gpt', output_preview: '模型预览文字', output_preview_truncated: true },
      { id: 'fold-tool', kind: 'tool', tool: 'read_file', created_at: '2026-11-24T08:01:01Z', status: 'ok', arguments: { path: 'src/a.ts' }, output: { content: longResult }, input_source: 'task_history:1', output_source: 'task_history:2' },
    ],
  };
  page.run(`globalThis.__runs = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-live-fold' }, [], __runs, document.getElementById('role-runs-list'));`);
  let middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 10));
  const fullFold = middle.querySelector('details.exec-full-fold');
  const resultFold = middle.querySelector('details.exec-result-fold');
  assert.ok(fullFold && resultFold);
  fullFold.open = true;
  fullFold.listeners.toggle[0]();
  resultFold.open = true;
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(nodeText(fullFold), /FULL-MODEL-TEXT/);
  // The real page scroll container is an ancestor of the middle body (in the browser it is the document scroller), never
  // the non-scrollable `.role-middle-body` itself. Simulate the browser clamping that scroller while the list is replaced.
  page.run(`globalThis.__scrollRoot = document.getElementById('role-runs-list').parentElement;
    __scrollRoot.scrollHeight = 4000; __scrollRoot.clientHeight = 600; __scrollRoot.scrollTop = 137;
    document.scrollingElement = __scrollRoot; window.scrollY = 240;
    globalThis.__middleBody = document.getElementById('role-runs-list').querySelector('details.role-middle-fold .role-middle-body');
    const originalReplace = __middleBody.replaceChildren.bind(__middleBody);
    __middleBody.replaceChildren = (...nodes) => { __scrollRoot.scrollTop = 0; window.scrollY = 0; return originalReplace(...nodes); };`);
  page.run(`__runs[0].history_steps.push({ id: 'fold-new', kind: 'tool', tool: 'read_file', created_at: '2026-11-24T08:01:02Z', status: 'ok', arguments: { path: 'src/b.ts' }, output: { content: 'new body' }, input_source: 'task_history:3', output_source: 'task_history:4' });
    __runs[0].steps_summary = { steps: 3, tools: 2, commands: 0, has_error: false };
    renderRoleRunTimeline({ id: 't-live-fold' }, [], __runs, document.getElementById('role-runs-list'));`);
  await new Promise(resolve => setTimeout(resolve, 20));
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  assert.equal(middle.open, true, 'the middle fold stays open across polling');
  const restoredFull = middle.querySelector('details.exec-full-fold');
  const restoredResult = middle.querySelector('details.exec-result-fold');
  assert.equal(restoredFull.open, true, 'an opened full-text fold stays open after a new step rebuilds the entry list');
  assert.equal(restoredResult.open, true, 'an opened long-result fold stays open after polling');
  assert.equal(page.run('__scrollRoot.scrollTop'), 137, 'the actual page scroll container position is restored');
  assert.equal(page.run('window.scrollY'), 240, 'the window scroll position is restored');
  assert.match(nodeText(middle), /src\/b\.ts/);
});

test('a stale lazy step response cannot repaint another task after navigation', async () => {
  let release;
  const pending = new Promise(resolve => { release = () => resolve([200, {
    run_id: 'run-a', steps_loaded: true,
    steps_summary: { steps: 1, tools: 1, commands: 0, has_error: false },
    history_steps: [{ id: 'stale-a', kind: 'tool', tool: 'read_file', created_at: '2026-11-24T08:01:00Z', status: 'ok', arguments: { path: 'src/stale-a.ts' }, output: { content: 'TASK_A_STALE' }, input_source: 'task_history:1', output_source: 'task_history:2' }],
  }]); });
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    if (path === '/api/tasks/t-a/runs/run-a/steps') return pending;
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section',''); openTaskId = 't-a';");
  const blockA = {
    run_id: 'run-a', index_label: '1', name: 'Dev A', state: 'completed', findings: [], summary: 'A',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '任务 A' }, run_output: { summary: 'A', findings: [] },
    steps_loaded: false, history_steps: [], steps_summary: { steps: 1, tools: 1, commands: 0, has_error: false },
  };
  page.run(`globalThis.__runsA = [${JSON.stringify(blockA)}]; renderRoleRunTimeline({ id: 't-a' }, [], __runsA, document.getElementById('role-runs-list'));`);
  let middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 5));
  page.run("openTaskId = 't-b';");
  const blockB = {
    run_id: 'run-b', index_label: '1', name: 'Dev B', state: 'completed', findings: [], summary: 'B',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '任务 B' }, run_output: { summary: 'B', findings: [] },
    steps_loaded: true, history_steps: [], steps_summary: { steps: 0, tools: 0, commands: 0, has_error: false },
  };
  page.run(`globalThis.__runsB = [${JSON.stringify(blockB)}]; renderRoleRunTimeline({ id: 't-b' }, [], __runsB, document.getElementById('role-runs-list'));`);
  release();
  await new Promise(resolve => setTimeout(resolve, 20));
  const text = nodeText(page.$('role-runs-list'));
  assert.ok(text.includes('任务 B'));
  assert.ok(text.includes('Dev B'));
  assert.ok(!text.includes('TASK_A_STALE'), 'the stale task A steps must not repaint the task B list');
  assert.equal(page.run('openTaskId'), 't-b');
});


test('Pi native tool steps show arguments, readable results and failures, including log-only start/completion pairs', () => {
  const page = consolePage();
  const historyBlock = {
    run_id: 'run-pi-history', index_label: '1', name: 'Dev', state: 'completed', findings: [], summary: '完成',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '修复' }, run_output: { summary: '完成', findings: [] },
    steps_loaded: true, steps_summary: { steps: 2, tools: 1, commands: 1, has_error: true },
    history_steps: [
      { id: 'pi-read', kind: 'tool', tool: 'read', call_id: 'pi-read-1', created_at: '2026-11-24T08:01:01Z', status: 'ok', arguments: { path: 'src/pi.ts' }, output: { content: [{ type: 'text', text: 'PI-NATIVE-BODY' }] }, input_source: 'task_history:1', output_source: 'task_history:2' },
      { id: 'pi-cmd', kind: 'tool', tool: 'bash', call_id: 'pi-cmd-2', created_at: '2026-11-24T08:01:02Z', status: 'error', arguments: { command: 'npm test' }, output: { content: [{ type: 'text', text: 'PI-NATIVE-FAIL' }] }, input_source: 'task_history:3', output_source: 'task_history:4' },
    ],
  };
  page.run(`globalThis.__piRuns = [${JSON.stringify(historyBlock)}]; renderRoleRunTimeline({ id: 't-pi-ui' }, [], __piRuns, document.getElementById('role-runs-list'));`);
  let middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  const text = nodeText(middle);
  for (const expected of ['src/pi.ts', 'PI-NATIVE-BODY', 'npm test', 'PI-NATIVE-FAIL', '失败']) assert.ok(text.includes(expected), expected);
  assert.ok(!text.includes('"content"'), 'Pi content arrays render as readable text, not raw JSON');
  assert.ok(nodeText(middle.querySelector(':scope > summary')).includes('2 步'));
  assert.ok(nodeText(middle.querySelector(':scope > summary')).includes('工具 1'));
  assert.ok(nodeText(middle.querySelector(':scope > summary')).includes('命令 1'));

  const logBlock = {
    run_id: 'run-pi-log', index_label: '1', name: 'Dev', state: 'completed', findings: [], summary: '完成',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '修复' }, run_output: { summary: '完成', findings: [] },
    steps_loaded: true, history_steps: [], steps_summary: { steps: 0, tools: 0, commands: 0, has_error: false },
  };
  const logs = [
    { id: 'log-pi-start', task_id: 't-pi-ui', created_at: '2026-11-24T08:02:00Z', content: JSON.stringify({ type: 'tool', phase: 'started', name: 'read', call_id: 'log-pi-1', arguments: { path: 'src/log-pi.ts' } }) },
    { id: 'log-pi-end', task_id: 't-pi-ui', created_at: '2026-11-24T08:02:01Z', content: JSON.stringify({ type: 'tool', phase: 'completed', name: 'read', call_id: 'log-pi-1', result: { content: [{ type: 'text', text: 'LOG-PI-BODY' }] }, isError: true }) },
  ];
  page.run(`globalThis.__piLogRuns = [${JSON.stringify(logBlock)}]; renderRoleRunTimeline({ id: 't-pi-ui' }, ${JSON.stringify(logs)}, __piLogRuns, document.getElementById('role-runs-list'));`);
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  const logText = nodeText(middle);
  for (const expected of ['src/log-pi.ts', 'LOG-PI-BODY', '失败']) assert.ok(logText.includes(expected), expected);
  assert.equal(middle.querySelectorAll('.exec-tool').length, 1, 'started/completed logs with the same call_id merge into one entry');
});

test('history steps keep log-only tool steps while deduplicating overlapping calls', () => {
  const page = consolePage();
  const logOnlyBlock = {
    run_id: 'run-log-only', index_label: '1', name: 'Dev', state: 'completed', findings: [], summary: '完成',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '修复' }, run_output: { summary: '完成', findings: [] },
    steps_loaded: true, steps_summary: { steps: 1, tools: 0, commands: 0, has_error: false },
    history_steps: [
      { id: 'model-only', kind: 'model', created_at: '2026-11-24T08:00:00Z', status: 'ok', arguments: null, output: 'HISTORY-MODEL-TEXT', output_source: null },
    ],
  };
  const logOnlyLogs = [
    { id: 'log-only-tool', task_id: 't-log-only', created_at: '2026-11-24T08:00:05Z', content: JSON.stringify({ type: 'tool', name: 'read_file', arguments: { path: 'src/log-only.ts' }, result: { content: 'LOG-ONLY-BODY' } }) },
  ];
  page.run(`globalThis.__logOnlyRuns = [${JSON.stringify(logOnlyBlock)}]; renderRoleRunTimeline({ id: 't-log-only' }, ${JSON.stringify(logOnlyLogs)}, __logOnlyRuns, document.getElementById('role-runs-list'));`);
  let middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  let text = nodeText(middle);
  for (const expected of ['HISTORY-MODEL-TEXT', 'src/log-only.ts', 'LOG-ONLY-BODY']) assert.ok(text.includes(expected), expected);
  assert.ok(nodeText(middle.querySelector(':scope > summary')).includes('2 步'));
  assert.ok(nodeText(middle.querySelector(':scope > summary')).includes('工具 1'));

  const mixedBlock = {
    run_id: 'run-mixed', index_label: '1', name: 'Dev', state: 'completed', findings: [], summary: '完成',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '修复' }, run_output: { summary: '完成', findings: [] },
    steps_loaded: true, steps_summary: { steps: 2, tools: 1, commands: 0, has_error: false },
    history_steps: [
      { id: 'mixed-model', kind: 'model', created_at: '2026-11-24T08:00:00Z', status: 'ok', output: 'MIXED-MODEL', output_source: null },
      { id: 'mixed-shared', kind: 'tool', tool: 'read_file', created_at: '2026-11-24T08:00:05Z', status: 'ok', arguments: { path: 'src/shared.ts' }, output: { content: 'SHARED-BODY' }, input_source: 'task_history:1', output_source: 'task_history:2' },
    ],
  };
  const mixedLogs = [
    { id: 'mixed-dup', task_id: 't-mixed', created_at: '2026-11-24T08:00:06Z', content: JSON.stringify({ type: 'tool', name: 'read_file', arguments: { path: 'src/shared.ts' }, result: { content: 'SHARED-BODY' } }) },
    { id: 'mixed-extra', task_id: 't-mixed', created_at: '2026-11-24T08:00:07Z', content: JSON.stringify({ type: 'tool', name: 'read_file', arguments: { path: 'src/extra.ts' }, result: { content: 'EXTRA-BODY' } }) },
  ];
  page.run(`globalThis.__mixedRuns = [${JSON.stringify(mixedBlock)}]; renderRoleRunTimeline({ id: 't-mixed' }, ${JSON.stringify(mixedLogs)}, __mixedRuns, document.getElementById('role-runs-list'));`);
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  text = nodeText(middle);
  assert.ok(text.includes('MIXED-MODEL'));
  assert.equal(text.split('src/shared.ts').length - 1, 1, 'the overlapping task_log tool is not duplicated');
  for (const expected of ['src/extra.ts', 'EXTRA-BODY']) assert.ok(text.includes(expected), expected);
  assert.ok(nodeText(middle.querySelector(':scope > summary')).includes('3 步'));
  assert.ok(nodeText(middle.querySelector(':scope > summary')).includes('工具 2'));
});

test('log-only and history protocol tools render readable results and failures instead of raw JSON', () => {
  const page = consolePage();
  const logBlock = {
    run_id: 'run-proto-log', index_label: '1', name: 'Dev', state: 'completed', findings: [], summary: '完成',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '修复' }, run_output: { summary: '完成', findings: [] },
    steps_loaded: true, history_steps: [], steps_summary: { steps: 0, tools: 0, commands: 0, has_error: false },
  };
  const logs = [
    { id: 'proto-ok', task_id: 't-proto-ui', created_at: '2026-11-24T08:01:00Z', content: JSON.stringify({ type: 'tool', name: 'submit_role_result', arguments: { summary: 'LOG-PROTOCOL-SUMMARY' }, result: { ok: true, summary: 'LOG-PROTOCOL-SUMMARY', findings: [], candidate_id: 'cand-9' } }) },
    { id: 'proto-fail', task_id: 't-proto-ui', created_at: '2026-11-24T08:01:01Z', content: JSON.stringify({ type: 'tool', name: 'submit_role_result', arguments: { summary: 'bad' }, result: { error: 'invalid_submission', code: 'invalid_submission', message: '缺少 summary 字段', instruction: '补充 summary 后重试' } }) },
  ];
  page.run(`globalThis.__protoLogRuns = [${JSON.stringify(logBlock)}]; renderRoleRunTimeline({ id: 't-proto-ui' }, ${JSON.stringify(logs)}, __protoLogRuns, document.getElementById('role-runs-list'));`);
  let middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  let text = nodeText(middle);
  for (const expected of ['LOG-PROTOCOL-SUMMARY', '候选：cand-9', '失败', '缺少 summary 字段', '处理建议：补充 summary 后重试']) assert.ok(text.includes(expected), expected);
  assert.ok(!text.includes('操作已完成，返回中没有可读摘要'));
  const resultBoxes = middle.querySelectorAll('.exec-tool-result');
  assert.equal(resultBoxes.length, 2);
  assert.ok(!nodeText(resultBoxes[0]).includes('"candidate_id"'), 'readable protocol output does not dump raw JSON into the result body');
  assert.ok(!nodeText(resultBoxes[1]).includes('"instruction"'));
  const rawFolds = middle.querySelectorAll('details.step-raw-record');
  assert.equal(rawFolds.length, 2);
  assert.ok(rawFolds.every(fold => fold.open === false));
  assert.ok(nodeText(rawFolds[0]).includes('"candidate_id"'), 'the raw record fold keeps the full JSON');
  assert.ok(nodeText(rawFolds[1]).includes('"invalid_submission"'));

  const historyBlock = {
    run_id: 'run-proto-history', index_label: '1', name: 'Dev', state: 'completed', findings: [], summary: '完成',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '修复' }, run_output: { summary: '完成', findings: [] },
    steps_loaded: true,
    history_steps: [
      { id: 'proto-hist-fail', kind: 'tool', tool: 'submit_role_result', created_at: '2026-11-24T08:02:00Z', status: 'error', arguments: { summary: 'bad' }, output: { error: 'stale_candidate', code: 'stale_candidate', message: '候选已更新', instruction: '读取最新候选后重试' }, input_source: 'task_history:1', output_source: 'task_history:2' },
    ],
  };
  page.run(`globalThis.__protoHistRuns = [${JSON.stringify(historyBlock)}]; renderRoleRunTimeline({ id: 't-proto-ui' }, [], __protoHistRuns, document.getElementById('role-runs-list'));`);
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  text = nodeText(middle);
  for (const expected of ['失败', 'stale_candidate', '候选已更新', '处理建议：读取最新候选后重试']) assert.ok(text.includes(expected), expected);
  assert.ok(!text.includes('操作已完成，返回中没有可读摘要'));
  const historyRaw = middle.querySelector('details.step-raw-record');
  assert.ok(historyRaw && historyRaw.open === false && nodeText(historyRaw).includes('"stale_candidate"'));
});

test('lazy step response still repaints the same terminal task after a poll advances the read version', async () => {
  let release;
  const pending = new Promise(resolve => { release = () => resolve([200, {
    run_id: 'run-term', steps_loaded: true,
    steps_summary: { steps: 1, tools: 1, commands: 0, has_error: false },
    history_steps: [{ id: 'term-step', kind: 'tool', tool: 'read_file', created_at: '2026-11-24T08:01:00Z', status: 'ok', arguments: { path: 'src/terminal.ts' }, output: { content: 'TERMINAL-STEP-BODY' }, input_source: 'task_history:1', output_source: 'task_history:2' }],
  }]); });
  let stepRequests = 0;
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    if (path === '/api/tasks/t-term/runs/run-term/steps') { stepRequests++; return pending; }
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section',''); openTaskId = 't-term'; taskReadVersion = 1;");
  const original = {
    run_id: 'run-term', index_label: '1', name: 'Dev', state: 'completed', findings: [], summary: '完成',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '终态任务' }, run_output: { summary: '完成', findings: [] },
    steps_loaded: false, history_steps: [], steps_summary: { steps: 1, tools: 1, commands: 0, has_error: false },
  };
  page.run(`globalThis.__termRuns = [${JSON.stringify(original)}]; renderRoleRunTimeline({ id: 't-term' }, [], __termRuns, document.getElementById('role-runs-list'));`);
  let middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 5));
  // A poll finished while the lazy steps request was in flight: new task/run objects and a newer read version are live.
  const polled = { ...original };
  page.run(`globalThis.__termRuns[0] = ${JSON.stringify(polled)};
    taskLogState = { id: 't-term', logs: [], roleRuns: __termRuns, task: { id: 't-term', status: 'completed' } };
    taskReadVersion = 2;`);
  release();
  await new Promise(resolve => setTimeout(resolve, 20));
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  const text = nodeText(middle);
  assert.ok(text.includes('src/terminal.ts') && text.includes('TERMINAL-STEP-BODY'), 'the same-task lazy response must not be discarded as stale');
  assert.ok(!text.includes('展开后读取本棒中间过程'), 'the terminal task is not left on the unloaded placeholder');
  assert.equal(page.run('__termRuns[0].steps_loaded'), true);
  assert.equal(stepRequests, 1, 'the cached per-run steps are used once');
});


test('model logs added in history mode are counted, hidden-preview requests dedupe one-to-one, and only control tools allow transport-id fallback', () => {
  const page = consolePage();
  // (a) history has a role_result step + an unmatched model log: summary counts both steps.
  const baseBlock = {
    run_id: 'run-model-log', index_label: '1', name: 'Dev', state: 'completed', findings: [], summary: '完成',
    run_input: { role: 'dev', purpose: null, refs: [], goal: '修复' }, run_output: { summary: '完成', findings: [] },
    steps_loaded: true, steps_summary: { steps: 1, tools: 0, commands: 0, has_error: false },
    history_steps: [
      { id: 'rr', kind: 'role_result', tool: 'submit_role_result', created_at: '2026-11-24T08:01:00Z', status: 'ok', arguments: null, output: { summary: 'done', findings: [] }, source_ref: 'task_history:1' },
    ],
  };
  const modelLog = [{ id: 'm-log', task_id: 't-model-log', run_id: 'run-model-log', created_at: '2026-11-24T08:00:30Z', content: JSON.stringify({ type: 'model', content: 'MODEL-ONLY-IN-LOG' }) }];
  page.run(`globalThis.__modelLogRuns = [${JSON.stringify(baseBlock)}]; renderRoleRunTimeline({ id: 't-model-log' }, ${JSON.stringify(modelLog)}, __modelLogRuns, document.getElementById('role-runs-list'));`);
  let middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  assert.ok(nodeText(middle).includes('MODEL-ONLY-IN-LOG'));
  assert.ok(nodeText(middle.querySelector('summary')).includes('2 步'));
  assert.ok(nodeText(middle.querySelector('summary')).includes('工具 0'));

  // (b) read-only viewer history request (hidden preview) + public model log are one request, not two entries.
  const viewerBlock = {
    ...baseBlock,
    run_id: 'run-viewer-model',
    steps_summary: { steps: 1, tools: 0, commands: 0, has_error: false },
    history_steps: [
      { id: 'hidden-model', kind: 'model', created_at: '2026-11-24T08:01:00Z', status: 'ok', body_omitted: true, input_source: null, output_source: null, source_ref: null, model: 'gpt-5.4', output: null },
    ],
  };
  const viewerLogs = [{ id: 'view-log', task_id: 't-viewer', run_id: 'run-viewer-model', created_at: '2026-11-24T08:01:05Z', content: JSON.stringify({ type: 'model', content: 'PUBLIC MODEL TEXT' }) }];
  page.run(`globalThis.__viewerRuns = [${JSON.stringify(viewerBlock)}]; renderRoleRunTimeline({ id: 't-viewer' }, ${JSON.stringify(viewerLogs)}, __viewerRuns, document.getElementById('role-runs-list'));`);
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  const viewerText = nodeText(middle);
  assert.equal(viewerText.includes('当前授权看不到这条原始记录。'), true);
  assert.equal(viewerText.includes('PUBLIC MODEL TEXT'), false, 'the same request is not shown twice');
  assert.equal(middle.querySelectorAll('.exec-model').length, 1);
  assert.ok(nodeText(middle.querySelector('summary')).includes('1 步'));

  // (c) mismatched explicit call ids are different calls even with identical tool/path; the extra log is kept.
  const distinctBlock = {
    ...baseBlock,
    run_id: 'run-call-ids',
    steps_summary: { steps: 1, tools: 1, commands: 0, has_error: false },
    history_steps: [
      { id: 'hist-a', kind: 'tool', tool: 'read_file', call_id: 'call-a', created_at: '2026-11-24T08:00:05Z', status: 'ok', arguments: { path: 'src/same.ts' }, output: { content: 'A' }, input_source: 'task_history:1', output_source: 'task_history:2' },
    ],
  };
  const distinctLogs = [
    { id: 'log-b', task_id: 't-call-ids', run_id: 'run-call-ids', created_at: '2026-11-24T08:00:06Z', content: JSON.stringify({ type: 'tool', name: 'read_file', call_id: 'call-b', arguments: { path: 'src/same.ts' }, result: { content: 'B' } }) },
  ];
  page.run(`globalThis.__callIdRuns = [${JSON.stringify(distinctBlock)}]; renderRoleRunTimeline({ id: 't-call-ids' }, ${JSON.stringify(distinctLogs)}, __callIdRuns, document.getElementById('role-runs-list'));`);
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  const distinctText = nodeText(middle);
  assert.ok(distinctText.includes('B'), 'the log-only call with a different call_id must be retained');
  assert.equal(distinctText.split('src/same.ts').length - 1, 2);
  assert.ok(nodeText(middle.querySelector('summary')).includes('2 步'));
  assert.ok(nodeText(middle.querySelector('summary')).includes('工具 2'));

  // (d) legacy logs without call ids consume history steps one-to-one instead of one history step swallowing both.
  const noIdLogs = [
    { id: 'legacy-1', task_id: 't-call-ids', run_id: 'run-call-ids', created_at: '2026-11-24T08:00:05Z', content: JSON.stringify({ type: 'tool', name: 'read_file', arguments: { path: 'src/same.ts' }, result: { content: 'A' } }) },
    { id: 'legacy-2', task_id: 't-call-ids', run_id: 'run-call-ids', created_at: '2026-11-24T08:00:05Z', content: JSON.stringify({ type: 'tool', name: 'read_file', arguments: { path: 'src/same.ts' }, result: { content: 'A' } }) },
  ];
  page.run(`globalThis.__legacyRuns = [${JSON.stringify(distinctBlock)}]; renderRoleRunTimeline({ id: 't-call-ids' }, ${JSON.stringify(noIdLogs)}, __legacyRuns, document.getElementById('role-runs-list'));`);
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  assert.equal(middle.querySelectorAll('.exec-tool').length, 2, 'one duplicated log remains after the history step is consumed');
  assert.ok(nodeText(middle.querySelector('summary')).includes('2 步'));

  // (e) Control-plane tools still match one-to-one when an older transport recorded distinct mailbox and Pi ids.
  const controlBlock = {
    ...baseBlock,
    run_id: 'run-control-fallback',
    steps_summary: { steps: 1, tools: 1, commands: 0, has_error: false },
    history_steps: [
      { id: 'hist-control', kind: 'tool', tool: 'delegate_role', call_id: 'a'.repeat(48), transport: 'mailbox', created_at: '2026-11-24T08:00:05Z', status: 'ok', arguments: { role: 'dev', reason: 'implement' }, output: { ok: true }, input_source: 'task_history:1', output_source: 'task_history:2' },
    ],
  };
  const controlLogs = [
    { id: 'log-control', task_id: 't-call-ids', run_id: 'run-control-fallback', created_at: '2026-11-24T08:00:06Z', content: JSON.stringify({ type: 'tool', name: 'delegate_role', call_id: 'pi-control-1', arguments: { role: 'dev', reason: 'implement' }, result: { ok: true } }) },
  ];
  page.run(`globalThis.__controlRuns = [${JSON.stringify(controlBlock)}]; renderRoleRunTimeline({ id: 't-call-ids' }, ${JSON.stringify(controlLogs)}, __controlRuns, document.getElementById('role-runs-list'));`);
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  assert.equal(middle.querySelectorAll('.exec-tool').length, 1, 'one control-plane call is one step across mailbox/Pi ids');
  assert.ok(nodeText(middle.querySelector('summary')).includes('1 步'));
  assert.ok(nodeText(middle.querySelector('summary')).includes('工具 1'));

  // (f) With the transport fix, history and task_logs share the same Pi call id and match directly even if time drifts.
  const sharedBlock = {
    ...controlBlock,
    run_id: 'run-control-shared',
    history_steps: [
      { ...controlBlock.history_steps[0], call_id: 'pi-control-2', created_at: '2026-11-24T08:00:05Z' },
    ],
  };
  const sharedLogs = [
    { id: 'log-shared', task_id: 't-call-ids', run_id: 'run-control-shared', created_at: '2026-11-24T08:05:00Z', content: JSON.stringify({ type: 'tool', name: 'delegate_role', call_id: 'pi-control-2', arguments: { role: 'reviewer' }, result: { ok: true } }) },
  ];
  page.run(`globalThis.__sharedRuns = [${JSON.stringify(sharedBlock)}]; renderRoleRunTimeline({ id: 't-call-ids' }, ${JSON.stringify(sharedLogs)}, __sharedRuns, document.getElementById('role-runs-list'));`);
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  middle.open = true;
  middle.listeners.toggle[0]();
  assert.equal(middle.querySelectorAll('.exec-tool').length, 1, 'equal Pi call ids match directly');
  assert.ok(nodeText(middle.querySelector('summary')).includes('1 步'));
});

test('collapsed and expanded summaries both include log-only tool/command/model steps', async () => {
  const stepsByRun = {
    'run-mixed-summary': {
      run_id: 'run-mixed-summary', steps_loaded: true,
      steps_summary: { steps: 2, tools: 1, commands: 0, has_error: false },
      history_steps: [
        { id: 'm1', kind: 'model', created_at: '2026-11-24T08:00:50Z', status: 'ok', input_source: 'model_requests:r:request', output_source: 'model_requests:r:response', model: 'gpt-5.4', output_preview: '读取文件。', output_preview_truncated: false, arguments: null, output: null },
        { id: 't1', kind: 'tool', tool: 'read_file', created_at: '2026-11-24T08:00:55Z', status: 'ok', arguments: { path: 'src/a.ts' }, output: { content: 'body' }, input_source: 'task_history:1', output_source: 'task_history:2' },
      ],
    },
    'run-mixed-tool-model': {
      run_id: 'run-mixed-tool-model', steps_loaded: true,
      steps_summary: { steps: 1, tools: 1, commands: 0, has_error: false },
      history_steps: [
        { id: 't-only', kind: 'tool', tool: 'read_file', created_at: '2026-11-24T08:00:55Z', status: 'ok', arguments: { path: 'src/a.ts' }, output: { content: 'body' }, input_source: 'task_history:1', output_source: 'task_history:2' },
      ],
    },
    'run-mixed-model-tool': {
      run_id: 'run-mixed-model-tool', steps_loaded: true,
      steps_summary: { steps: 1, tools: 0, commands: 0, has_error: false },
      history_steps: [
        { id: 'm-only', kind: 'model', created_at: '2026-11-24T08:00:50Z', status: 'ok', input_source: 'model_requests:r:request', output_source: 'model_requests:r:response', model: 'gpt-5.4', output_preview: '读取文件。', output_preview_truncated: false, arguments: null, output: null },
      ],
    },
  };
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    const match = /^\/api\/tasks\/t-mixed-summary\/runs\/([^/]+)\/steps$/.exec(path);
    if (match && stepsByRun[match[1]]) return [200, stepsByRun[match[1]]];
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const logs = [
    { id: 'c-log', task_id: 't-mixed-summary', run_id: 'run-mixed-summary', created_at: '2026-11-24T08:00:58Z', content: JSON.stringify({ type: 'command', command: 'npm test', output: 'ok', exit_code: 0 }) },
  ];
  const block = {
    run_id: 'run-mixed-summary', index_label: '1', name: 'Dev', role: 'dev', state: 'completed', verdict_badge: '已完成',
    summary: '完成', findings: [], harness: 'pi', model: 'gpt', duration_ms: 3000,
    run_input: { role: 'dev', purpose: null, refs: [], goal: '混合摘要' }, run_output: { summary: '完成', findings: [] },
    steps_loaded: false, history_steps: [], steps_summary: { steps: 2, tools: 1, commands: 0, has_error: false },
  };
  page.run(`globalThis.__mixedSummaryRuns = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-mixed-summary' }, ${JSON.stringify(logs)}, __mixedSummaryRuns, document.getElementById('role-runs-list'));`);
  let middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  const before = nodeText(middle.querySelector('summary'));
  assert.ok(before.includes('3 步'), before);
  assert.ok(before.includes('工具 1'), before);
  assert.ok(before.includes('命令 1'), before);
  middle.open = true;
  middle.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 25));
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  assert.equal(nodeText(middle.querySelector('summary')), before, 'collapsed and expanded summaries use the same merged counts');
  const text = nodeText(middle);
  for (const expected of ['npm test', 'read_file', '读取文件。']) assert.ok(text.includes(expected), expected);

  // History tool only + log-only model: the added model log is counted in both collapsed and expanded summaries.
  const toolOnlyBlock = {
    ...block,
    run_id: 'run-mixed-tool-model',
    steps_summary: { steps: 1, tools: 1, commands: 0, has_error: false },
  };
  const modelLog = [{ id: 'm-log', task_id: 't-mixed-summary', run_id: 'run-mixed-tool-model', created_at: '2026-11-24T08:00:30Z', content: JSON.stringify({ type: 'model', content: 'MODEL-ONLY-IN-LOG' }) }];
  page.run(`globalThis.__toolModelRuns = [${JSON.stringify(toolOnlyBlock)}];
    renderRoleRunTimeline({ id: 't-mixed-summary' }, ${JSON.stringify(modelLog)}, __toolModelRuns, document.getElementById('role-runs-list'));`);
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  const modelBefore = nodeText(middle.querySelector('summary'));
  assert.ok(modelBefore.includes('2 步'), modelBefore);
  assert.ok(modelBefore.includes('工具 1'), modelBefore);
  middle.open = true;
  middle.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 25));
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  assert.equal(nodeText(middle.querySelector('summary')), modelBefore, 'model log count stays identical after expanding');
  assert.ok(nodeText(middle).includes('MODEL-ONLY-IN-LOG'));

  // History model only + log-only tool: the added tool log is counted in both collapsed and expanded summaries.
  const modelOnlyBlock = {
    ...block,
    run_id: 'run-mixed-model-tool',
    steps_summary: { steps: 1, tools: 0, commands: 0, has_error: false },
  };
  const toolLog = [{ id: 't-log', task_id: 't-mixed-summary', run_id: 'run-mixed-model-tool', created_at: '2026-11-24T08:00:58Z', content: JSON.stringify({ type: 'tool', name: 'write_file', arguments: { path: 'src/b.ts' }, result: { content: 'WRITTEN' } }) }];
  page.run(`globalThis.__modelToolRuns = [${JSON.stringify(modelOnlyBlock)}];
    renderRoleRunTimeline({ id: 't-mixed-summary' }, ${JSON.stringify(toolLog)}, __modelToolRuns, document.getElementById('role-runs-list'));`);
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  const toolBefore = nodeText(middle.querySelector('summary'));
  assert.ok(toolBefore.includes('2 步'), toolBefore);
  assert.ok(toolBefore.includes('工具 1'), toolBefore);
  middle.open = true;
  middle.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 25));
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  assert.equal(nodeText(middle.querySelector('summary')), toolBefore, 'tool log count stays identical after expanding');
  assert.ok(nodeText(middle).includes('WRITTEN'));
});


test('same-category mixed history and log steps keep one merged summary when collapsed and expanded', async () => {
  const stepsByRun = {
    'run-command-command': {
      run_id: 'run-command-command', steps_loaded: true,
      steps_summary: { steps: 2, tools: 0, commands: 2, has_error: false },
      history_steps: [
        { id: 'cmd-history', kind: 'tool', tool: 'run_command', call_id: 'hist-cmd-1', created_at: '2026-11-24T08:00:40Z', status: 'ok', arguments: { command: 'npm test' }, output: { content: 'tests passed' }, input_source: 'task_history:1', output_source: 'task_history:2' },
      ],
    },
    'run-tool-tool': {
      run_id: 'run-tool-tool', steps_loaded: true,
      steps_summary: { steps: 2, tools: 2, commands: 0, has_error: false },
      history_steps: [
        { id: 'tool-history', kind: 'tool', tool: 'read_file', call_id: 'hist-tool-1', created_at: '2026-11-24T08:00:40Z', status: 'ok', arguments: { path: 'src/a.ts' }, output: { content: 'A' }, input_source: 'task_history:1', output_source: 'task_history:2' },
      ],
    },
  };
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    const match = /^\/api\/tasks\/t-same-category\/runs\/([^/]+)\/steps$/.exec(path);
    if (match && stepsByRun[match[1]]) return [200, stepsByRun[match[1]]];
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const render = async (runId, summary, logs) => {
    const block = {
      run_id: runId, index_label: '1', name: 'Dev', role: 'dev', state: 'completed', verdict_badge: '已完成',
      summary: '完成', findings: [], harness: 'pi', model: 'gpt', duration_ms: 3000,
      run_input: { role: 'dev', purpose: null, refs: [], goal: '同类摘要' }, run_output: { summary: '完成', findings: [] },
      steps_loaded: false, history_steps: [], steps_summary: summary,
    };
    page.run(`globalThis.__sameCategoryRuns = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-same-category' }, ${JSON.stringify(logs)}, __sameCategoryRuns, document.getElementById('role-runs-list'));`);
    let middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
    const before = nodeText(middle.querySelector('summary'));
    middle.open = true;
    middle.listeners.toggle[0]();
    await new Promise(resolve => setTimeout(resolve, 25));
    middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
    const after = nodeText(middle.querySelector('summary'));
    return { middle, before, after };
  };
  const commandLog = [{ id: 'log-cmd-2', task_id: 't-same-category', run_id: 'run-command-command', created_at: '2026-11-24T08:00:50Z', content: JSON.stringify({ type: 'command', command: 'npm run lint', output: 'lint ok', exit_code: 0 }) }];
  const commands = await render('run-command-command', { steps: 2, tools: 0, commands: 2, has_error: false }, commandLog);
  assert.ok(commands.before.includes('2 步'), commands.before);
  assert.ok(commands.before.includes('命令 2'), commands.before);
  assert.equal(commands.after, commands.before, 'command+command collapsed and expanded summaries match');
  assert.ok(nodeText(commands.middle).includes('npm test'));
  assert.ok(nodeText(commands.middle).includes('npm run lint'));

  const toolLog = [{ id: 'log-tool-2', task_id: 't-same-category', run_id: 'run-tool-tool', created_at: '2026-11-24T08:00:50Z', content: JSON.stringify({ type: 'tool', name: 'read_file', call_id: 'log-tool-2', arguments: { path: 'src/b.ts' }, result: { content: 'B' } }) }];
  const tools = await render('run-tool-tool', { steps: 2, tools: 2, commands: 0, has_error: false }, toolLog);
  assert.ok(tools.before.includes('2 步'), tools.before);
  assert.ok(tools.before.includes('工具 2'), tools.before);
  assert.equal(tools.after, tools.before, 'tool+tool collapsed and expanded summaries match');
  assert.ok(nodeText(tools.middle).includes('src/a.ts'));
  assert.ok(nodeText(tools.middle).includes('src/b.ts'));
});

test('legacy task logs with NULL run_id use run-time attribution so collapsed and expanded summaries stay equal', async () => {
  const stepsByRun = {
    'run-legacy-null': {
      run_id: 'run-legacy-null', steps_loaded: true,
      steps_summary: { steps: 2, tools: 0, commands: 2, has_error: false },
      history_steps: [
        { id: 'legacy-hist-cmd', kind: 'tool', tool: 'run_command', call_id: 'legacy-hist-1', created_at: '2026-11-24T08:01:00Z', status: 'ok', arguments: { command: 'npm test' }, output: { content: 'tests passed' }, input_source: 'task_history:1', output_source: 'task_history:2' },
      ],
    },
  };
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    const match = /^\/api\/tasks\/t-legacy-null\/runs\/([^/]+)\/steps$/.exec(path);
    if (match && stepsByRun[match[1]]) return [200, stepsByRun[match[1]]];
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const block = {
    run_id: 'run-legacy-null', index_label: '1', name: 'Dev', role: 'dev', state: 'completed', verdict_badge: '已完成',
    started_at: '2026-11-24T08:00:00Z', ended_at: '2026-11-24T08:05:00Z',
    summary: '完成', findings: [], harness: 'pi', model: 'gpt', duration_ms: 3000,
    run_input: { role: 'dev', purpose: null, refs: [], goal: 'legacy 日志摘要' }, run_output: { summary: '完成', findings: [] },
    steps_loaded: false, history_steps: [], steps_summary: { steps: 2, tools: 0, commands: 2, has_error: false },
  };
  const logs = [
    { id: 'legacy-null-cmd', task_id: 't-legacy-null', run_id: null, created_at: '2026-11-24T08:01:30Z', content: JSON.stringify({ type: 'command', command: 'npm run lint', output: 'lint ok', exit_code: 0 }) },
  ];
  page.run(`globalThis.__legacyNullRuns = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-legacy-null' }, ${JSON.stringify(logs)}, __legacyNullRuns, document.getElementById('role-runs-list'));`);
  let middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  const before = nodeText(middle.querySelector('summary'));
  assert.ok(before.includes('2 步'), before);
  assert.ok(before.includes('命令 2'), before);
  middle.open = true;
  middle.listeners.toggle[0]();
  await new Promise(resolve => setTimeout(resolve, 25));
  middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  assert.equal(nodeText(middle.querySelector('summary')), before, 'legacy NULL-run_id log is counted identically before and after expanding');
  assert.ok(nodeText(middle).includes('npm test'));
  assert.ok(nodeText(middle).includes('npm run lint'));
});

test('history message model logs stay distinct while model_request logs dedupe by request time', async () => {
  const stepsByRun = {
    'run-distinct-ui': {
      run_id: 'run-distinct-ui', steps_loaded: true,
      steps_summary: { steps: 2, tools: 0, commands: 0, has_error: false },
      history_steps: [
        { id: 'hist-msg', kind: 'model', tool: null, created_at: '2026-11-24T08:01:00Z', status: 'ok', input_missing: true, arguments: null, output: 'HISTORY-A', output_source: null },
      ],
    },
    'run-request-ui': {
      run_id: 'run-request-ui', steps_loaded: true,
      steps_summary: { steps: 1, tools: 0, commands: 0, has_error: false },
      history_steps: [
        { id: 'hist-req', kind: 'model', tool: null, created_at: '2026-11-24T08:01:00Z', status: 'ok', input_source: 'model_requests:r:request', output_source: 'model_requests:r:response', model: 'gpt', output_preview: 'FIRST BLOCK\nSECOND BLOCK', output_preview_truncated: false, arguments: null, output: null },
      ],
    },
  };
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    const match = /^\/api\/tasks\/t-model-match\/runs\/([^/]+)\/steps$/.exec(path);
    if (match && stepsByRun[match[1]]) return [200, stepsByRun[match[1]]];
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const baseBlock = {
    index_label: '1', name: 'Dev', role: 'dev', state: 'completed', verdict_badge: '已完成',
    summary: '完成', findings: [], harness: 'pi', model: 'gpt', duration_ms: 3000,
    run_input: { role: 'dev', purpose: null, refs: [], goal: '模型匹配' }, run_output: { summary: '完成', findings: [] },
  };
  const renderRun = async (block, logs) => {
    page.run(`globalThis.__matchRuns = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-model-match' }, ${JSON.stringify(logs)}, __matchRuns, document.getElementById('role-runs-list'));`);
    let middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
    const before = nodeText(middle.querySelector('summary'));
    middle.open = true;
    middle.listeners.toggle[0]();
    await new Promise(resolve => setTimeout(resolve, 25));
    middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
    return { middle, before, after: nodeText(middle.querySelector('summary')) };
  };

  const distinctBlock = { ...baseBlock, run_id: 'run-distinct-ui', steps_loaded: false, history_steps: [], steps_summary: { steps: 2, tools: 0, commands: 0, has_error: false } };
  const distinctLogs = [{ id: 'distinct-log', task_id: 't-model-match', run_id: 'run-distinct-ui', created_at: '2026-11-24T08:01:10Z', content: JSON.stringify({ type: 'model', content: 'DISTINCT-LOG-B' }) }];
  const distinct = await renderRun(distinctBlock, distinctLogs);
  assert.ok(distinct.before.includes('2 步'), distinct.before);
  assert.ok(distinct.after.includes('2 步'), distinct.after);
  assert.equal(distinct.middle.querySelectorAll('.exec-model').length, 2, 'a distinct log-only model entry stays in the expanded timeline');
  assert.ok(nodeText(distinct.middle).includes('HISTORY-A'));
  assert.ok(nodeText(distinct.middle).includes('DISTINCT-LOG-B'));

  const requestBlock = { ...baseBlock, run_id: 'run-request-ui', steps_loaded: false, history_steps: [], steps_summary: { steps: 1, tools: 0, commands: 0, has_error: false } };
  const requestLogs = [{ id: 'request-log', task_id: 't-model-match', run_id: 'run-request-ui', created_at: '2026-11-24T08:01:10Z', content: JSON.stringify({ type: 'model', content: 'FIRSTBLOCKSECONDBLOCK' }) }];
  const request = await renderRun(requestBlock, requestLogs);
  assert.ok(request.before.includes('1 步'), request.before);
  assert.ok(request.after.includes('1 步'), request.after);
  assert.equal(request.middle.querySelectorAll('.exec-model').length, 1, 'multi-block model_request dedupes the joined task_log model entry');
});
test('read-only hidden previews, truncated model logs, and long shared-prefix messages stay consistent between collapsed and expanded views', async () => {
  const prefix = 'P'.repeat(1200);
  const longA = `${prefix}A`;
  const longB = `${longA}-EXTRA`;
  const history = (id, extra) => ({
    id, kind: 'model', tool: null, created_at: '2026-11-24T08:01:00Z', status: 'ok',
    input_missing: true, arguments: null, output_source: null, ...extra,
  });
  const stepsByRun = {
    'run-readonly-msg': {
      run_id: 'run-readonly-msg', steps_loaded: true,
      steps_summary: { steps: 1, tools: 0, commands: 0, has_error: false },
      history_steps: [history('hidden-msg', { output: null, body_omitted: true, input_source: null })],
    },
    'run-truncated-log': {
      run_id: 'run-truncated-log', steps_loaded: true,
      steps_summary: { steps: 1, tools: 0, commands: 0, has_error: false },
      history_steps: [history('full-msg', { output: 'FULL-MODEL-TEXT', body_omitted: false })],
    },
    'run-long-hash': {
      run_id: 'run-long-hash', steps_loaded: true,
      steps_summary: { steps: 2, tools: 0, commands: 0, has_error: false },
      history_steps: [history('long-hash-msg', { output: longA, output_text_hash: modelTextIdentity(longA), body_omitted: false })],
    },
    'run-long-nohash': {
      run_id: 'run-long-nohash', steps_loaded: true,
      steps_summary: { steps: 2, tools: 0, commands: 0, has_error: false },
      history_steps: [history('long-nohash-msg', { output: longA, body_omitted: false })],
    },
    'run-long-same': {
      run_id: 'run-long-same', steps_loaded: true,
      steps_summary: { steps: 1, tools: 0, commands: 0, has_error: false },
      history_steps: [history('long-same-msg', { output: longA, output_text_hash: modelTextIdentity(longA), body_omitted: false })],
    },
  };
  const logsByRun = {
    'run-readonly-msg': [{ id: 'log-readonly-msg', run_id: 'run-readonly-msg', created_at: '2026-11-24T08:01:05Z', content: JSON.stringify({ type: 'model', content: 'PUBLIC MESSAGE TEXT' }) }],
    'run-truncated-log': [{ id: 'log-truncated', run_id: 'run-truncated-log', created_at: '2026-11-24T08:01:05Z', content: JSON.stringify({ type: 'model', truncated: true }) }],
    'run-long-hash': [{ id: 'log-long-hash', run_id: 'run-long-hash', created_at: '2026-11-24T08:01:10Z', content: JSON.stringify({ type: 'model', content: longB }) }],
    'run-long-nohash': [{ id: 'log-long-nohash', run_id: 'run-long-nohash', created_at: '2026-11-24T08:01:10Z', content: JSON.stringify({ type: 'model', content: longB }) }],
    'run-long-same': [{ id: 'log-long-same', run_id: 'run-long-same', created_at: '2026-11-24T08:01:10Z', content: JSON.stringify({ type: 'model', content: longA }) }],
  };
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    const match = /^\/api\/tasks\/t-model-edge\/runs\/([^/]+)\/steps$/.exec(path);
    if (match && stepsByRun[match[1]]) return [200, stepsByRun[match[1]]];
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const baseBlock = {
    index_label: '1', name: 'Dev', role: 'dev', state: 'completed', verdict_badge: '已完成',
    summary: '完成', findings: [], harness: 'pi', model: 'gpt', duration_ms: 3000,
    run_input: { role: 'dev', purpose: null, refs: [], goal: '模型匹配' }, run_output: { summary: '完成', findings: [] },
  };
  const renderRun = async (runId, stepsCount) => {
    const block = { ...baseBlock, run_id: runId, steps_loaded: false, history_steps: [], steps_summary: { steps: stepsCount, tools: 0, commands: 0, has_error: false } };
    const logs = logsByRun[runId].map(item => ({ ...item, task_id: 't-model-edge' }));
    page.run(`globalThis.__edgeRuns = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-model-edge' }, ${JSON.stringify(logs)}, __edgeRuns, document.getElementById('role-runs-list'));`);
    let middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
    const before = nodeText(middle.querySelector('summary'));
    middle.open = true;
    middle.listeners.toggle[0]();
    await new Promise(resolve => setTimeout(resolve, 25));
    middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
    return { middle, before, after: nodeText(middle.querySelector('summary')) };
  };

  for (const [runId, stepsCount] of [['run-readonly-msg', 1], ['run-truncated-log', 1], ['run-long-same', 1]]) {
    const result = await renderRun(runId, stepsCount);
    assert.ok(result.before.includes(`${stepsCount} 步`), `${runId}: ${result.before}`);
    assert.ok(result.after.includes(`${stepsCount} 步`), `${runId}: ${result.after}`);
    assert.equal(result.middle.querySelectorAll('.exec-model').length, 1, `${runId} consumes the duplicate model log one-to-one`);
  }
  for (const runId of ['run-long-hash', 'run-long-nohash']) {
    const result = await renderRun(runId, 2);
    assert.ok(result.before.includes('2 步'), `${runId}: ${result.before}`);
    assert.ok(result.after.includes('2 步'), `${runId}: ${result.after}`);
    assert.equal(result.middle.querySelectorAll('.exec-model').length, 2, `${runId} keeps distinct shared-prefix messages in the expanded timeline`);
    assert.ok(nodeText(result.middle).includes('-EXTRA'), `${runId} renders the distinct log message`);
  }
});
test('backend matched_log_ids keep read-only hidden model history and public logs consistent', async () => {
  const hidden = {
    id: 'hidden-model', kind: 'model', tool: null, created_at: '2026-11-24T08:01:00Z', status: 'ok',
    input_missing: true, body_omitted: true, arguments: null, output: null, output_source: null, input_source: null, source_ref: null,
  };
  const stepsByRun = {
    'run-hidden-distinct': {
      run_id: 'run-hidden-distinct', steps_loaded: true, matched_log_ids: [],
      steps_summary: { steps: 2, tools: 0, commands: 0, has_error: false },
      history_steps: [hidden],
    },
    'run-hidden-same': {
      run_id: 'run-hidden-same', steps_loaded: true, matched_log_ids: ['log-hidden-same'],
      steps_summary: { steps: 1, tools: 0, commands: 0, has_error: false },
      history_steps: [hidden],
    },
  };
  const logsByRun = {
    'run-hidden-distinct': [{ id: 'log-hidden-distinct', run_id: 'run-hidden-distinct', created_at: '2026-11-24T08:01:10Z', content: JSON.stringify({ type: 'model', content: 'PUBLIC-DISTINCT-MODEL-LOG' }) }],
    'run-hidden-same': [{ id: 'log-hidden-same', run_id: 'run-hidden-same', created_at: '2026-11-24T08:01:10Z', content: JSON.stringify({ type: 'model', content: 'PUBLIC-SAME-MODEL-LOG' }) }],
  };
  const page = loadConsole(['static/app.js', 'static/views.js'], (_method, path) => {
    const match = /^\/api\/tasks\/t-hidden-match\/runs\/([^/]+)\/steps$/.exec(path);
    if (match && stepsByRun[match[1]]) return [200, stepsByRun[match[1]]];
    return [200, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  const baseBlock = {
    index_label: '1', name: 'Dev', role: 'dev', state: 'completed', verdict_badge: '已完成',
    summary: '完成', findings: [], harness: 'pi', model: 'gpt', duration_ms: 3000,
    run_input: { role: 'dev', purpose: null, refs: [], goal: '隐藏预览' }, run_output: { summary: '完成', findings: [] },
  };
  const renderRun = async (runId, stepsCount) => {
    const block = { ...baseBlock, run_id: runId, steps_loaded: false, history_steps: [], steps_summary: { steps: stepsCount, tools: 0, commands: 0, has_error: false } };
    const logs = logsByRun[runId].map(item => ({ ...item, task_id: 't-hidden-match' }));
    page.run(`globalThis.__hiddenMatchRuns = [${JSON.stringify(block)}]; renderRoleRunTimeline({ id: 't-hidden-match' }, ${JSON.stringify(logs)}, __hiddenMatchRuns, document.getElementById('role-runs-list'));`);
    let middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
    const before = nodeText(middle.querySelector('summary'));
    middle.open = true;
    middle.listeners.toggle[0]();
    await new Promise(resolve => setTimeout(resolve, 25));
    middle = page.$('role-runs-list').querySelector('details.role-middle-fold');
    return { middle, before, after: nodeText(middle.querySelector('summary')) };
  };

  const distinct = await renderRun('run-hidden-distinct', 2);
  assert.ok(distinct.before.includes('2 步'), distinct.before);
  assert.ok(distinct.after.includes('2 步'), distinct.after);
  assert.equal(distinct.middle.querySelectorAll('.exec-model').length, 2, 'hidden history placeholder and unmatched public log both render');
  assert.ok(nodeText(distinct.middle).includes('PUBLIC-DISTINCT-MODEL-LOG'));
  assert.ok(nodeText(distinct.middle).includes('当前授权看不到这条原始记录。'));

  const same = await renderRun('run-hidden-same', 1);
  assert.ok(same.before.includes('1 步'), same.before);
  assert.ok(same.after.includes('1 步'), same.after);
  assert.equal(same.middle.querySelectorAll('.exec-model').length, 1, 'backend-marked matching log is not rendered twice');
  assert.equal(nodeText(same.middle).includes('PUBLIC-SAME-MODEL-LOG'), false);

  // Running detail inline block uses the same backend matched_log_ids field.
  const liveBlock = {
    ...baseBlock, run_id: 'run-hidden-live', state: 'running', steps_loaded: true, matched_log_ids: [],
    steps_summary: { steps: 2, tools: 0, commands: 0, has_error: false }, history_steps: [hidden],
  };
  const liveLogs = [{ id: 'log-hidden-live', task_id: 't-hidden-match', run_id: 'run-hidden-live', created_at: '2026-11-24T08:01:10Z', content: JSON.stringify({ type: 'model', content: 'PUBLIC-LIVE-MODEL-LOG' }) }];
  page.run(`globalThis.__hiddenLiveRuns = [${JSON.stringify(liveBlock)}]; renderRoleRunTimeline({ id: 't-hidden-match' }, ${JSON.stringify(liveLogs)}, __hiddenLiveRuns, document.getElementById('role-runs-list'));`);
  const liveMiddle = page.$('role-runs-list').querySelector('details.role-middle-fold');
  assert.ok(nodeText(liveMiddle.querySelector('summary')).includes('2 步'));
  assert.equal(liveMiddle.querySelectorAll('.exec-model').length, 2);
  assert.ok(nodeText(liveMiddle).includes('PUBLIC-LIVE-MODEL-LOG'));
});
