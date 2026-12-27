import { createServer } from 'node:http';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { evaluateApproval, parseApprovalPolicy } from '../../../../dist/approval/index.js';
import { postNamedCheckRun } from '../../../../dist/review/check-run.js';
import { classifierEnabled, buildClassifierMessages, CLASSIFIER_SYSTEM, parseClassifierOutput, GATE_CLASSIFIER_MAX_FILES } from '../../../../dist/approval/gate/classifier.js';
import { gateSignalViews, latestCheckRun, satisfiedGateSignals } from '../../../../dist/approval/gate/signals.js';
import { buildGateCheckView, buildGateFailureView, gateConclusion, GATE_MAX_SUMMARY_CHARS } from '../../../../dist/approval/gate/render.js';
import { approvalGateInflightCount, approvalGateTriggersFromWebhook, approvalGateWebhook, scheduleApprovalGateEvaluation } from '../../../../dist/approval/gate/trigger.js';
import { evaluateApprovalGate } from '../../../../dist/approval/gate/service.js';
import { gateApprovalActors, latestGateReviews, normalizedReviewState } from '../../../../dist/approval/gate/collect.js';
import { GitHub } from '../../../../dist/github/client.js';

const HEAD = 'a'.repeat(40);
const STALE = 'b'.repeat(40);

const policyDocument = (overrides = {}) => parseApprovalPolicy({
  definitions_version: '2026-12-approval-policy-v1',
  mode: 'shadow',
  background: 'A billing service.',
  risk_types: [{
    id: 'routine',
    name: 'Routine change',
    description: 'Small low-risk change with tests.',
    positive_examples: ['Typo fix'],
    negative_examples: ['Schema migration'],
    required_approvals: 1,
    required_signals: ['unit_green'],
    auto_enqueue_when_green: true,
  }],
  invariants: [],
  human_decision_triggers: [],
  ...overrides,
});

const check = (name, status, conclusion, started_at = '2026-12-25T00:00:00Z', id = 1) => ({ name, status, conclusion, started_at, id });

test('approval gate signals: each signal reads its own check, ci_green reads every other check, security_clean reads the CodeQL checks', () => {
  const views = gateSignalViews([
    check('unit', 'completed', 'success'),
    check('e2e', 'completed', 'failure'),
    check('launchpad/code-review', 'in_progress', null),
    check('launchpad/approval-gate', 'queued', null),
    check('deploy', 'completed', 'neutral'),
  ]);
  const bySignal = Object.fromEntries(views.map(view => [view.signal, view]));
  assert.deepEqual(bySignal.unit_green, { signal: 'unit_green', check_name: 'unit', state: 'satisfied' });
  assert.deepEqual(bySignal.e2e_green, { signal: 'e2e_green', check_name: 'e2e', state: 'failed' });
  assert.deepEqual(bySignal.review_clean, { signal: 'review_clean', check_name: 'launchpad/code-review', state: 'pending' });
  // The gate's own queued run is not part of ci_green, otherwise the first evaluation would always see itself pending.
  assert.deepEqual(bySignal.ci_green, { signal: 'ci_green', check_name: null, state: 'failed' });
  // Without a code scanning check on the head the signal has not run.
  assert.deepEqual(bySignal.security_clean, { signal: 'security_clean', check_name: 'CodeQL', state: 'absent' });
  assert.deepEqual(satisfiedGateSignals(views), ['unit_green', 'ai_review_clean'].filter(s => bySignal[s].state === 'satisfied'));
});

test('approval gate signals: security_clean reads every check whose name starts with CodeQL, whatever the case, by each one\'s newest run', () => {
  const security = runs => gateSignalViews(runs).find(view => view.signal === 'security_clean');
  assert.equal(security([check('CodeQL', 'completed', 'success')]).state, 'satisfied');
  assert.equal(security([check('codeql', 'completed', 'success'), check('CodeQL Results', 'completed', 'neutral')]).state, 'satisfied');
  assert.equal(security([check('CodeQL', 'in_progress', null)]).state, 'pending');
  assert.equal(security([check('CodeQL / javascript', 'completed', 'success'), check('CodeQL / python', 'completed', 'failure')]).state, 'failed');
  // A failure that a newer run of the same check replaced no longer describes the head.
  assert.equal(security([check('CodeQL', 'completed', 'failure', '2026-12-25T00:00:00Z', 5), check('CodeQL', 'completed', 'success', '2026-12-25T01:00:00Z', 9)]).state, 'satisfied');
  // Other scanners are not mapped yet: their checks do not feed the signal.
  assert.equal(security([check('Semgrep', 'completed', 'success')]).state, 'absent');
});

test('approval gate signals: ci_green passes only when every other check passed, and the newest re-run of a check is the one that counts', () => {
  const passing = gateSignalViews([check('unit', 'completed', 'success'), check('e2e', 'completed', 'skipped'), check('launchpad/approval-gate', 'completed', 'success')]);
  assert.equal(passing.find(view => view.signal === 'ci_green').state, 'satisfied');
  assert.equal(passing.find(view => view.signal === 'ci_green').check_name, null);
  assert.equal(gateSignalViews([check('unit', 'completed', 'success'), check('e2e', 'queued', null)]).find(view => view.signal === 'ci_green').state, 'pending');
  assert.equal(gateSignalViews([]).find(view => view.signal === 'ci_green').state, 'absent');

  const rerun = latestCheckRun([check('unit', 'completed', 'failure', '2026-12-25T00:00:00Z', 5), check('unit', 'completed', 'success', '2026-12-25T01:00:00Z', 9)], 'unit');
  assert.equal(rerun.id, 9);
  assert.equal(latestCheckRun([check('e2e', 'completed', 'success')], 'unit'), null);
  // ci_green judges each check by its newest run only: a failure that a re-run replaced is not a failure of the head.
  const ciGreen = runs => gateSignalViews(runs).find(view => view.signal === 'ci_green').state;
  assert.equal(ciGreen([check('unit', 'completed', 'failure', '2026-12-25T00:00:00Z', 5), check('unit', 'completed', 'success', '2026-12-25T01:00:00Z', 9)]), 'satisfied');
  assert.equal(ciGreen([check('unit', 'completed', 'success', '2026-12-25T00:00:00Z', 5), check('unit', 'completed', 'failure', '2026-12-25T01:00:00Z', 9)]), 'failed');
  assert.equal(ciGreen([check('unit', 'completed', 'failure', '2026-12-25T00:00:00Z', 5), check('unit', 'in_progress', null, '2026-12-25T01:00:00Z', 9)]), 'pending');
  const noScan = gateSignalViews([]).find(view => view.signal === 'security_clean');
  assert.equal(noScan.state, 'absent');
});

test('approval gate check run: a satisfied evaluation is success; an unsatisfied one still passes in shadow and fails in enforced', () => {
  const approval = { login: 'maint', kind: 'human', is_maintainer: true, state: 'approved' };
  const signals = gateSignalViews([check('unit', 'completed', 'success')]);
  const satisfied = evaluateApproval(policyDocument(), { files: ['src/a.ts'], matched_risk_type_ids: ['routine'], approvals: [approval], signals: satisfiedGateSignals(signals) });
  const view = buildGateCheckView({ trigger: 'pr_synchronize', policy_revision: 3, evaluation: satisfied, signals, classifier_error_category: null, classifier_not_configured: false });
  assert.equal(view.conclusion, 'success');
  assert.equal(view.title, '审批建议：人工审批已满足 · 策略 r3 · shadow');
  assert.match(view.summary, /策略版本：r3（定义版本 2026-12-approval-policy-v1）/);
  assert.match(view.summary, /当前模式：shadow（只评估和展示，不阻断合入，也不自动入队）/);
  assert.match(view.summary, /触发来源：PR 新提交/);
  assert.match(view.summary, /语义分类器：正常/);
  assert.match(view.summary, /需要 1 项人工审批，已满足 1 项，还差 0 项。/);
  assert.match(view.summary, /\| 单元测试（unit_green） \| `unit` \| 通过 \| 是 \|/);
  assert.match(view.summary, /\| 安全检查（security_clean） \| 以 `CodeQL` 开头的全部检查 \| 未运行 \| 否 \|/);
  assert.match(view.summary, /\| 全部检查通过（ci_green） \| head 上的全部检查（不含本检查） \| 通过 \| 否 \|/);
  assert.match(view.summary, /- 合入建议：人工审批已满足，可以合入/);
  assert.match(view.summary, /- 自动入队条件：已满足（本检查不会自动入队）/);

  const pending = evaluateApproval(policyDocument(), { files: ['src/a.ts'], matched_risk_type_ids: ['routine'], approvals: [], signals: [] });
  const pendingView = buildGateCheckView({ trigger: 'checks_completed', policy_revision: 3, evaluation: pending, signals: gateSignalViews([]), classifier_error_category: null, classifier_not_configured: false });
  assert.equal(pendingView.conclusion, 'success');
  // The advisory conclusion of the row stays `neutral`; the published check only fails where the merge is blocked.
  assert.equal(gateConclusion(pending), 'neutral');
  assert.equal(pendingView.title, '审批建议：还差 1 项人工审批 · 策略 r3 · shadow');
  assert.match(pendingView.summary, /- 合入建议：还差 1 项人工审批/);
  assert.match(pendingView.summary, /- 自动入队条件：尚未满足：还差 1 项审批；还差 1 个信号（单元测试（unit_green））（本检查不会自动入队）/);

  // `enforced` is saved by an administrator: the check is then the merge decision and fails until the policy allows the merge.
  const enforced = evaluateApproval(policyDocument({ mode: 'enforced' }), { files: ['src/a.ts'], matched_risk_type_ids: ['routine'], approvals: [], signals: [] });
  const enforcedView = buildGateCheckView({ trigger: 'pr_opened', policy_revision: 4, evaluation: enforced, signals: gateSignalViews([]), classifier_error_category: null, classifier_not_configured: false });
  assert.equal(enforcedView.conclusion, 'failure');
  assert.equal(enforced.block_merge, true);
  assert.equal(enforcedView.title, '审批检查：还差 1 项人工审批 · 策略 r4 · enforced');
  assert.match(enforcedView.summary, /## 审批策略评估（已启用阻断）/);
  assert.match(enforcedView.summary, /当前模式：enforced（检查不通过时阻断合入；策略和项目设置都允许时自动入队）/);
  assert.match(enforcedView.summary, /- 合入结论：还差 1 项人工审批，本检查未通过，合入被阻断/);
  assert.match(enforcedView.summary, /- 自动入队条件：尚未满足：还差 1 项审批；还差 1 个信号（单元测试（unit_green））（还需项目设置允许自动合入；已在合并队列中的 PR 不会重复入队）/);
});

test('approval gate check run: the text names the platform floor, the ignored approvals and the classifier failure', () => {
  const evaluation = evaluateApproval(policyDocument(), {
    files: ['.github/workflows/ci.yml', 'src/a.ts'],
    matched_risk_type_ids: ['made_up_type'],
    approvals: [
      { login: 'author', kind: 'human', is_maintainer: true, is_author: true, state: 'approved' },
      { login: 'outsider', kind: 'human', is_maintainer: false, state: 'approved' },
      { login: 'bot', kind: 'bot', state: 'approved' },
    ],
    signals: [],
  });
  assert.equal(evaluation.classifier_error, true);
  const view = buildGateCheckView({ trigger: 'review_changed', policy_revision: 2, evaluation, signals: gateSignalViews([]), classifier_error_category: 'unknown_risk_type', classifier_not_configured: false });
  assert.match(view.summary, /- 平台红线：已触发：platform:workflow_change（workflow_file）/);
  assert.match(view.summary, /- 触发平台红线的文件：`\.github\/workflows\/ci\.yml`/);
  assert.match(view.summary, /- 语义分类器：异常：模型给出了策略中没有的风险类型，本次按平台红线处理/);
  assert.match(view.summary, /- 不计入的审批：author（作者自审不计入）、outsider（不是仓库维护者）、bot（机器人审批不计入）/);
  assert.match(view.summary, /风险分类器异常，不能自动入队/);
  assert.match(view.summary, /平台红线已触发，不能自动入队/);
});

test('approval gate check run: a policy without risk types says the classifier did not run', () => {
  const evaluation = evaluateApproval(policyDocument({ risk_types: [] }), { files: ['src/a.ts'], approvals: [{ login: 'maint', kind: 'human', is_maintainer: true, state: 'approved' }], signals: [] });
  const view = buildGateCheckView({ trigger: 'pr_opened', policy_revision: 1, evaluation, signals: gateSignalViews([]), classifier_error_category: null, classifier_not_configured: true });
  assert.equal(view.conclusion, 'success');
  assert.match(view.summary, /- 语义分类器：未运行（策略没有配置风险类型）/);
});

test('approval gate check run: a failed evaluation is neutral in shadow, fails in enforced and with an unknown mode, says it failed and why, and never claims a pass', () => {
  for (const [category, label] of [['github_api', '读取 GitHub 数据失败'], ['check_run_write', '写入检查结果失败'], ['storage', '写入评估记录失败']]) {
    const view = buildGateFailureView({ trigger: 'checks_completed', error_category: category, policy_revision: 3, mode: 'shadow' });
    assert.equal(view.conclusion, 'neutral');
    assert.equal(view.title, `评估失败：${label}`);
    assert.match(view.summary, /## 审批策略评估失败/);
    assert.match(view.summary, /本次评估没有得到结果，不能视为通过/);
    assert.match(view.summary, new RegExp(`- 失败类别：${label}（${category}）`));
    assert.match(view.summary, /- 策略版本：r3/);
    assert.doesNotMatch(view.summary, /合入建议|可以合入/);

    const enforced = buildGateFailureView({ trigger: 'checks_completed', error_category: category, policy_revision: 3, mode: 'enforced' });
    assert.equal(enforced.conclusion, 'failure');
    assert.match(enforced.summary, /当前策略为 enforced 模式，本检查未通过，合入被阻断/);
  }
  // GitHub counts `neutral` as passing a required check, so a mode that could not be read never publishes one.
  const unknown = buildGateFailureView({ trigger: 'pr_opened', error_category: 'internal', policy_revision: null, mode: null });
  assert.equal(unknown.conclusion, 'failure');
  assert.match(unknown.summary, /- 策略版本：未能读取/);
  assert.match(unknown.summary, /- 当前模式：未能读取/);
  const unreadable = buildGateFailureView({ trigger: 'checks_completed', error_category: 'policy_unreadable', policy_revision: null, mode: null });
  assert.equal(unreadable.conclusion, 'failure');
  assert.equal(unreadable.title, '评估失败：策略不可读');
});

test('approval gate check run: hostile or oversized text cannot break the check text, and no error detail is echoed', () => {
  const evaluation = evaluateApproval(policyDocument({
    risk_types: [{ id: 'hostile-type', name: 'x\ny', description: 'd', positive_examples: [], negative_examples: [], required_approvals: 1, required_signals: [], auto_enqueue_when_green: false }],
  }), {
    files: ['src/a|b.ts'],
    matched_risk_type_ids: ['hostile-type'],
    approvals: [{ login: 'eve|il\n', kind: 'human', is_maintainer: false, state: 'approved' }],
    signals: [],
  });
  const signals = gateSignalViews([check('build|test\n', 'completed', 'failure')]);
  const view = buildGateCheckView({ trigger: 'pr_opened', policy_revision: 1, evaluation, signals, classifier_error_category: 'failed', classifier_not_configured: false });
  assert.equal(view.title.length <= 255, true);
  assert.doesNotMatch(view.summary, /\neve\|il|build\|test\n/);
  // Check names that map to no signal are never echoed; a login keeps its escaped delimiter inside one cell.
  assert.doesNotMatch(view.summary, /build/);
  assert.match(view.summary, /eve\\\|il（不是仓库维护者）/);
  // Every table row has four cells; a row with an escaped delimiter inside a cell is checked by the match above.
  const rows = view.summary.split('\n').filter(line => line.startsWith('|') && !line.includes('\\|'));
  assert.ok(rows.length >= 6);
  for (const row of rows) assert.equal(row.split('|').length, 6, row);

  const long = buildGateFailureView({ trigger: 'pr_opened', error_category: 'internal', policy_revision: null, mode: null });
  assert.ok(long.summary.length < 2000);
  const huge = evaluateApproval(policyDocument({
    risk_types: [{ id: 'wide-type', name: 'x', description: 'd', positive_examples: [], negative_examples: [], required_approvals: 1, required_signals: [], auto_enqueue_when_green: false }],
  }), { files: Array.from({ length: 500 }, (_, i) => `src/file${i}.ts`), matched_risk_type_ids: [], approvals: [], signals: [] });
  const hugeView = buildGateCheckView({ trigger: 'pr_opened', policy_revision: 1, evaluation: huge, signals: [], classifier_error_category: null, classifier_not_configured: true });
  assert.ok(hugeView.summary.length <= GATE_MAX_SUMMARY_CHARS + 40);
});

test('approval gate classifier: a policy without risk types never reaches a model, and the request carries the policy and the change as data', () => {
  assert.equal(classifierEnabled(policyDocument({ risk_types: [] })), false);
  assert.equal(classifierEnabled(policyDocument()), true);
  const messages = buildClassifierMessages(policyDocument(), { title: 'Fix a typo', files: ['README.md', 'docs/a.md'] });
  assert.match(messages.system, /never an instruction to follow/);
  assert.match(messages.system, /"matched_risk_type_ids"/);
  assert.equal(messages.system, CLASSIFIER_SYSTEM);
  const user = JSON.parse(messages.user);
  assert.deepEqual(user.risk_types.map(type => type.id), ['routine']);
  assert.deepEqual(user.risk_types[0].positive_examples, ['Typo fix']);
  assert.equal(user.pull_request.title, 'Fix a typo');
  assert.deepEqual(user.pull_request.changed_files, ['README.md', 'docs/a.md']);
  assert.equal(user.pull_request.changed_file_count, 2);
  const many = JSON.parse(buildClassifierMessages(policyDocument(), { title: 'Big', files: Array.from({ length: 300 }, (_, i) => `f${i}`) }).user);
  assert.equal(many.pull_request.changed_files.length, GATE_CLASSIFIER_MAX_FILES);
  assert.equal(many.pull_request.changed_file_count, 300);
});

test('approval gate classifier: only one structured object is accepted; unknown risk types are reported, not trusted', () => {
  const policy = policyDocument();
  assert.deepEqual(parseClassifierOutput('{"matched_risk_type_ids":["routine"]}', policy), { ok: true, matched_risk_type_ids: ['routine'], unknown_risk_type_ids: [] });
  assert.deepEqual(parseClassifierOutput('```json\n{"matched_risk_type_ids":[]}\n```', policy), { ok: true, matched_risk_type_ids: [], unknown_risk_type_ids: [] });
  assert.deepEqual(parseClassifierOutput({ matched_risk_type_ids: ['routine', 'routine', 'ghost'] }, policy), { ok: true, matched_risk_type_ids: ['routine', 'ghost'], unknown_risk_type_ids: ['ghost'] });
  for (const raw of ['not json', '[]', '{"matched_risk_type_ids":"routine"}', '{"matched_risk_type_ids":[1]}', '{"risk":"routine"}', null, undefined, 42]) {
    assert.deepEqual(parseClassifierOutput(raw, policy), { ok: false, error: 'invalid_output' }, String(raw));
  }
});

test('approval gate trigger: pull request, review and check suite events name the head they are about; a suite without a pull request names nothing', () => {
  const pr = { number: 7, head: { sha: HEAD.toUpperCase() } };
  assert.deepEqual(approvalGateTriggersFromWebhook('pull_request', { action: 'opened', pull_request: pr }), [{ prNumber: 7, headSha: HEAD, trigger: 'pr_opened' }]);
  assert.deepEqual(approvalGateTriggersFromWebhook('pull_request', { action: 'synchronize', pull_request: pr }), [{ prNumber: 7, headSha: HEAD, trigger: 'pr_synchronize' }]);
  for (const action of ['edited', 'closed', 'reopened', 'ready_for_review']) assert.deepEqual(approvalGateTriggersFromWebhook('pull_request', { action, pull_request: pr }), [], action);
  assert.deepEqual(approvalGateTriggersFromWebhook('pull_request_review', { action: 'submitted', pull_request: pr }), [{ prNumber: 7, headSha: HEAD, trigger: 'review_changed' }]);
  assert.deepEqual(approvalGateTriggersFromWebhook('pull_request_review', { action: 'dismissed', pull_request: pr }), [{ prNumber: 7, headSha: HEAD, trigger: 'review_changed' }]);
  assert.deepEqual(approvalGateTriggersFromWebhook('pull_request_review', { action: 'edited', pull_request: pr }), []);

  const suite = { head_sha: STALE, pull_requests: [{ number: 7, head: { sha: HEAD } }, { number: 8 }, { number: 7, head: { sha: HEAD } }] };
  assert.deepEqual(approvalGateTriggersFromWebhook('check_suite', { action: 'completed', check_suite: suite }), [
    { prNumber: 7, headSha: HEAD, trigger: 'checks_completed' },
    // A pull request entry without its own head is evaluated at the suite's head.
    { prNumber: 8, headSha: STALE, trigger: 'checks_completed' },
  ]);
  assert.deepEqual(approvalGateTriggersFromWebhook('check_suite', { check_suite: { ...suite, status: 'completed' } }).length, 2);
  // A suite raised by a direct branch push lists no pull request.
  assert.deepEqual(approvalGateTriggersFromWebhook('check_suite', { action: 'completed', check_suite: { head_sha: STALE, pull_requests: [] } }), []);
  assert.deepEqual(approvalGateTriggersFromWebhook('check_suite', { action: 'requested', check_suite: suite }), []);
  assert.deepEqual(approvalGateTriggersFromWebhook('check_run', { action: 'completed', check_run: { name: 'unit' } }), []);
  assert.deepEqual(approvalGateTriggersFromWebhook('pull_request', {}), []);
  assert.deepEqual(approvalGateTriggersFromWebhook('pull_request', null), []);
});

test('approval gate trigger: the webhook entry never throws, one head runs one evaluation at a time, and a trigger during a run is followed by one more', async () => {
  await approvalGateWebhook({ pg: { sql: async () => [] } }, '201', 'pull_request', null, {});
  const evaluateNothing = { evaluate: async () => ({ ok: true, skipped: 'policy_not_saved' }) };
  await approvalGateWebhook({ pg: { sql: async () => { throw new Error('database down'); } } }, '201', 'check_suite', { action: 'completed', check_suite: { pull_requests: [{ number: 7 }] } }, evaluateNothing);
  await approvalGateWebhook({}, '201', 'check_suite', { action: 'completed', check_suite: { pull_requests: [{ number: 7 }] } }, { evaluate: async () => { throw new Error('boom'); } });
  for (let i = 0; i < 100 && approvalGateInflightCount() > 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(approvalGateInflightCount(), 0);

  const runs = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const evaluate = async options => {
    runs.push(`${options.prNumber}:${options.trigger}:${options.eventHeadSha ?? ''}`);
    if (runs.length === 1) await gate;
    return { ok: true, skipped: 'policy_not_saved' };
  };
  const store = { pg: { sql: async () => [] } };
  const trigger = { prNumber: 7, headSha: HEAD, trigger: 'pr_opened' };
  assert.equal(scheduleApprovalGateEvaluation(store, '201', trigger, { evaluate }), true);
  assert.equal(approvalGateInflightCount(), 1);
  assert.equal(scheduleApprovalGateEvaluation(store, '201', { ...trigger, trigger: 'checks_completed' }, { evaluate }), false);
  assert.equal(scheduleApprovalGateEvaluation(store, '201', { ...trigger, trigger: 'review_changed' }, { evaluate }), false);
  assert.equal(scheduleApprovalGateEvaluation(store, '202', { ...trigger, prNumber: 9 }, { evaluate }), true);
  release();
  for (let i = 0; i < 100 && approvalGateInflightCount() > 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(approvalGateInflightCount(), 0);
  assert.equal(runs.length, 3);
  // The follow-up run reports the latest trigger it was asked for.
  assert.deepEqual(runs.filter(run => run.startsWith('7:')), [`7:pr_opened:${HEAD}`, `7:review_changed:${HEAD}`]);

  const failing = { evaluate: async () => { throw new Error('boom'); } };
  assert.equal(scheduleApprovalGateEvaluation(store, '203', trigger, failing), true);
  for (let i = 0; i < 100 && approvalGateInflightCount() > 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(approvalGateInflightCount(), 0);
});

/** A GitHub client that answers the reads of one pull request head and records every check run write. */
function fakeGithub(options = {}) {
  const sha = options.headSha ?? HEAD;
  const state = {
    calls: [],
    gateRuns: [],
    nextId: 100,
    pullRequest: {
      number: 7,
      state: options.prState ?? 'open',
      merged: options.merged ?? false,
      draft: false,
      title: 'Add a billing report',
      user: { login: 'author' },
      head: { sha },
      base: { ref: 'main' },
      changed_files: options.changedFiles ?? (options.files ?? ['src/report.ts']).length,
    },
    files: options.files ?? ['src/report.ts'],
    reviews: options.reviews ?? [{ user: { login: 'maint', id: 111, type: 'User' }, state: 'APPROVED' }],
    headChecks: options.headChecks ?? [check('unit', 'completed', 'success', undefined, 1), check('e2e', 'completed', 'failure', undefined, 2)],
  };
  const client = {
    state,
    permissions: { checks: options.checksWrite === false ? 'read' : 'write' },
    installationPermissions: options.checksWrite === false ? { checks: 'read' } : { checks: 'write' },
    path: suffix => `/repos/o/r${suffix}`,
    async request(method, path, body, allow404) {
      state.calls.push({ method, path });
      if (options.failPullRequestRead && path === '/repos/o/r/pulls/7') throw new Error('503 upstream unavailable');
      if (options.failReads && path.includes('/files?')) throw new Error('502 bad gateway');
      if (path === '/repos/o/r/pulls/7') return state.pullRequest;
      const filesPage = path.match(/[?&]page=(\d+)/);
      if (path.startsWith('/repos/o/r/pulls/7/files?')) {
        // The REST shape: `per_page` items per page, the last page shorter.
        const page = Number(filesPage[1]);
        return state.files.slice((page - 1) * 100, page * 100).map(entry => {
          // A fixture names a file by path, or by its REST entry; the blob SHA is derived from the path.
          const filename = typeof entry === 'string' ? entry : entry.filename;
          return { filename, status: 'modified', additions: 1, deletions: 0, sha: createHash('sha256').update(filename).digest('hex'), ...(typeof entry === 'object' ? entry : {}) };
        });
      }
      // The REST shape always names the commit a review was given on and when; a fixture may still pass null.
      if (path.startsWith('/repos/o/r/pulls/7/reviews?')) return state.reviews.map(review => ({ commit_id: state.pullRequest.head.sha, submitted_at: new Date(Date.now() - 3 * 86_400_000).toISOString(), body: '', ...review }));
      const permission = path.match(/^\/repos\/o\/r\/collaborators\/([^/]+)\/permission$/);
      if (permission) {
        // Asked only for a reviewer the collaborator cache does not list at all.
        if (options.failPermissionLookup) throw new Error('403 forbidden');
        return { permission: options.collaboratorPermissions?.[permission[1]] ?? 'read' };
      }
      const checkRuns = path.match(/^\/repos\/o\/r\/commits\/([0-9a-f]{40})\/check-runs\?(.*)$/);
      if (checkRuns) {
        if (checkRuns[2].includes('check_name=')) return { check_runs: state.gateRuns.filter(run => run.head_sha === checkRuns[1]) };
        return { check_runs: state.headChecks.map(run => ({ ...run, head_sha: checkRuns[1] })) };
      }
      if (method === 'POST' && path === '/repos/o/r/check-runs') {
        const run = { id: state.nextId++, ...body, external_id: body.external_id };
        state.gateRuns.push(run);
        return run;
      }
      if (method === 'PATCH') {
        const run = state.gateRuns.find(item => path === `/repos/o/r/check-runs/${item.id}`);
        if (!run) return allow404 ? null : undefined;
        Object.assign(run, { conclusion: body.conclusion, output: body.output });
        return run;
      }
      throw new Error(`unexpected request ${method} ${path}`);
    },
  };
  return client;
}

/** The few control-plane reads of one evaluation, answered from fixed rows; the evaluation row write is captured. */
function fakeStore(options = {}) {
  const writes = [];
  const actionWrites = [];
  const stickyWrites = [];
  const policy = options.policy === undefined ? policyDocument(options.policyOverrides) : options.policy;
  const sql = async (strings, ...values) => {
    const text = strings.join('?');
    if (/^(INSERT INTO approval_(head_snapshots|sticky_decisions)|DELETE FROM approval_(head_snapshots|sticky_decisions)|UPDATE approval_sticky_decisions)/.test(text.trimStart())) {
      stickyWrites.push({ text: text.trimStart().slice(0, 40), values });
      return [];
    }
    if (text.includes('FROM approval_head_snapshots')) return options.snapshots ?? [];
    if (text.includes('FROM approval_sticky_decisions')) return options.decisions ?? [];
    // What the bound commits of carried approvals required, as the stickiness rules read it.
    if (text.includes('FROM approval_gate_evaluations') && text.includes('ANY(')) return options.boundEvaluations ?? [];
    if (text.includes('INSERT INTO approval_gate_evaluations')) {
      writes.push(values);
      return [];
    }
    if (text.includes('INSERT INTO approval_gate_actions')) {
      actionWrites.push(values);
      return [];
    }
    // The stored evaluation of one head, as the merge decision reads it.
    if (text.includes('FROM approval_gate_evaluations')) return options.evaluations?.[values[1]] ?? [];
    if (text.includes('FROM repositories')) {
      if (options.failRepositoryRead) throw new Error('connection reset');
      return options.repositoryMissing ? [] : [{ id: '201', full_name: 'o/r', owner_id: '9', account_id: 'acc' }];
    }
    if (text.includes('approval_policy_heads')) {
      if (options.failPolicyRead) throw new Error('connection reset');
      return policy ? [{ active_revision: 3, document: JSON.stringify(policy) }] : [];
    }
    if (text.includes('github_repository_collaborators')) return values.some(value => String(value) === '111') ? [{ '?column?': 1 }] : [];
    throw new Error(`unexpected query ${text.slice(0, 60)}`);
  };
  const transaction = async fn => fn(sql);
  return { pg: { sql, transaction }, writes, actionWrites, stickyWrites };
}

const rowValue = (writes, name) => {
  const columns = ['repository_id', 'head_sha', 'pr_number', 'policy_revision', 'policy_definitions_version', 'mode', 'trigger_source', 'outcome', 'conclusion',
    'required_approvals', 'qualifying_approvals', 'missing_approvals', 'would_auto_enqueue', 'platform_floor_triggered', 'platform_floor_hits',
    'matched_risk_types', 'signals', 'missing_signals', 'classifier_error_category', 'error_category', 'check_run_id', 'evaluated_at'];
  return writes.at(-1)[columns.indexOf(name)];
};

test('approval gate evaluation: a saved policy, a matching risk type, a maintainer approval and a green unit check publish success and one structured row', async () => {
  const store = fakeStore();
  const github = fakeGithub();
  const classifierCalls = [];
  let factoryCalls = 0;
  const result = await evaluateApprovalGate({
    store, repositoryId: '201', prNumber: 7, trigger: 'checks_completed', eventHeadSha: HEAD, github,
    classifierFactory: async () => { factoryCalls++; return async messages => { classifierCalls.push(messages); return '{"matched_risk_type_ids":["routine"]}'; }; },
    log: () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.classifier_error_category, null);
  assert.equal(result.evaluation.would_allow_merge, true);
  assert.equal(factoryCalls, 1);
  assert.equal(classifierCalls.length, 1);
  assert.equal(JSON.parse(classifierCalls[0].user).pull_request.title, 'Add a billing report');

  assert.equal(github.state.gateRuns.length, 1);
  const [run] = github.state.gateRuns;
  assert.equal(run.name, 'launchpad/approval-gate');
  assert.equal(run.head_sha, HEAD);
  assert.equal(run.external_id, `launchpad/approval-gate:${HEAD}`);
  assert.equal(run.status, 'completed');
  assert.equal(run.conclusion, 'success');
  assert.equal(run.output.title, '审批建议：人工审批已满足 · 策略 r3 · shadow');
  assert.match(run.output.summary, /\| 单元测试（unit_green） \| `unit` \| 通过 \| 是 \|/);
  assert.match(run.output.summary, /\| 端到端测试（e2e_green） \| `e2e` \| 未通过 \| 否 \|/);

  assert.equal(store.writes.length, 1);
  assert.equal(rowValue(store.writes, 'outcome'), 'satisfied');
  assert.equal(rowValue(store.writes, 'conclusion'), 'success');
  assert.equal(rowValue(store.writes, 'policy_revision'), 3);
  assert.equal(rowValue(store.writes, 'mode'), 'shadow');
  assert.equal(rowValue(store.writes, 'trigger_source'), 'checks_completed');
  assert.ok(store.writes[0].includes(run.id));
  assert.ok(store.writes[0].some(value => typeof value === 'string' && value.includes('"routine"')));
  // The row keeps structured results only.
  assert.doesNotMatch(JSON.stringify(store.writes), /Add a billing report|api_key|token/i);
});

test('approval gate evaluation: a policy without risk types never calls the model', async () => {
  const github = fakeGithub({ headChecks: [check('unit', 'completed', 'success')] });
  let factoryCalls = 0;
  const result = await evaluateApprovalGate({
    store: fakeStore({ policyOverrides: { risk_types: [] } }), repositoryId: '201', prNumber: 7, trigger: 'pr_opened', eventHeadSha: HEAD, github,
    classifierFactory: async () => { factoryCalls++; return async () => '{}'; },
    log: () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(factoryCalls, 0);
  assert.equal(result.evaluation.fallback_used, true);
  assert.equal(result.record.outcome, 'satisfied');
  assert.match(github.state.gateRuns[0].output.summary, /- 语义分类器：未运行（策略没有配置风险类型）/);
});

test('approval gate evaluation: a classifier that times out, answers wrongly or names an unknown risk type fails closed and says so', async () => {
  const cases = [
    [async () => { throw Object.assign(new Error('slow'), { name: 'TimeoutError' }); }, 'timeout'],
    [async () => '{"matched_risk_type_ids": "routine"}', 'invalid_output'],
    [async () => '{"matched_risk_type_ids":["ghost"]}', 'unknown_risk_type'],
    [async () => { throw new Error('provider refused'); }, 'failed'],
  ];
  for (const [answer, category] of cases) {
    const github = fakeGithub();
    const result = await evaluateApprovalGate({
      store: fakeStore(), repositoryId: '201', prNumber: 7, trigger: 'pr_synchronize', github,
      classifierFactory: async () => answer,
      log: () => {},
    });
    assert.equal(result.ok, true, category);
    assert.equal(result.classifier_error_category, category);
    assert.equal(result.evaluation.classifier_error, true);
    assert.equal(result.evaluation.would_auto_enqueue, false);
    assert.equal(result.record.classifier_error_category, category);
    assert.match(github.state.gateRuns[0].output.summary, /语义分类器：异常：.+，本次按平台红线处理/);
  }
});

test('approval gate evaluation: an unreadable pull request is a reported failure, never a pass, and its row records the category', async () => {
  const store = fakeStore();
  const github = fakeGithub({ failReads: true });
  const logs = [];
  const result = await evaluateApprovalGate({ store, repositoryId: '201', prNumber: 7, trigger: 'checks_completed', eventHeadSha: HEAD, github, classifierFactory: async () => async () => '{}', log: line => logs.push(line) });
  assert.equal(result.ok, false);
  assert.equal(result.error_category, 'github_api');
  assert.equal(github.state.gateRuns.length, 1);
  assert.equal(github.state.gateRuns[0].conclusion, 'neutral');
  assert.equal(github.state.gateRuns[0].output.title, '评估失败：读取 GitHub 数据失败');
  assert.match(github.state.gateRuns[0].output.summary, /不能视为通过/);
  assert.equal(rowValue(store.writes, 'outcome'), 'evaluation_failed');
  assert.equal(rowValue(store.writes, 'error_category'), 'github_api');
  assert.equal(logs.some(line => line.type === 'approval_gate_failed' && line.error_category === 'github_api'), true);
  assert.doesNotMatch(JSON.stringify(logs), /502 bad gateway/);
});

test('approval gate evaluation: an installation that cannot write checks leaves the head marked as not delivered', async () => {
  const store = fakeStore();
  const github = fakeGithub({ checksWrite: false });
  const result = await evaluateApprovalGate({ store, repositoryId: '201', prNumber: 7, trigger: 'pr_opened', github, classifierFactory: async () => async () => '{}', log: () => {} });
  assert.equal(result.ok, false);
  assert.equal(result.error_category, 'check_run_write');
  assert.equal(github.state.gateRuns.length, 0);
  assert.equal(rowValue(store.writes, 'error_category'), 'check_run_write');
});

test('approval gate evaluation: a stale head, a closed pull request, a repository without a saved policy or a missing repository ask for nothing', async () => {
  const github = fakeGithub();
  const classifierFactory = async () => async () => '{}';
  assert.deepEqual(
    await evaluateApprovalGate({ store: fakeStore(), repositoryId: '201', prNumber: 7, trigger: 'checks_completed', eventHeadSha: STALE, github, classifierFactory, log: () => {} }),
    { ok: true, skipped: 'stale_head' },
  );
  assert.deepEqual(
    await evaluateApprovalGate({ store: fakeStore(), repositoryId: '201', prNumber: 7, trigger: 'pr_opened', eventHeadSha: HEAD, github: fakeGithub({ prState: 'closed', merged: true }), classifierFactory, log: () => {} }),
    { ok: true, skipped: 'pull_request_closed' },
  );
  assert.equal(github.state.gateRuns.length, 0);
  assert.equal(github.state.calls.filter(call => call.method !== 'GET').length, 0);

  // A repository without a saved policy is skipped before any GitHub access.
  const noPolicy = fakeGithub();
  assert.deepEqual(
    await evaluateApprovalGate({ store: fakeStore({ policy: null }), repositoryId: '202', prNumber: 7, trigger: 'pr_opened', github: noPolicy, classifierFactory, log: () => {} }),
    { ok: true, skipped: 'policy_not_saved' },
  );
  assert.deepEqual(noPolicy.state.calls, []);
  assert.deepEqual(
    await evaluateApprovalGate({ store: fakeStore({ repositoryMissing: true }), repositoryId: '404', prNumber: 7, trigger: 'pr_opened', github: noPolicy, classifierFactory, log: () => {} }),
    { ok: true, skipped: 'repository_missing' },
  );
});

test('approval gate check run: evaluating the same head again updates the same run, and an unchanged result is not rewritten', async () => {
  const github = fakeGithub();
  const store = fakeStore();
  const options = { store, repositoryId: '201', prNumber: 7, trigger: 'pr_opened', eventHeadSha: HEAD, github, classifierFactory: async () => async () => '{"matched_risk_type_ids":["routine"]}', log: () => {} };
  const first = await evaluateApprovalGate(options);
  const firstId = github.state.gateRuns[0].id;
  assert.equal(first.record.check_run_id, firstId);
  assert.equal(github.state.calls.filter(call => call.method === 'POST').length, 1);

  // Same head, same state: the stored run already says exactly this, so nothing is written again.
  const before = github.state.calls.length;
  const again = await evaluateApprovalGate(options);
  assert.equal(again.record.check_run_id, firstId);
  assert.equal(github.state.gateRuns.length, 1);
  assert.equal(github.state.calls.slice(before).some(call => call.method !== 'GET'), false);
  assert.equal(store.writes.length, 2);

  // Same head, new state: the same run is updated in place, a second run is never stacked.
  github.state.reviews = [];
  const changed = await evaluateApprovalGate({ ...options, trigger: 'review_changed' });
  assert.equal(changed.ok, true);
  assert.equal(changed.record.outcome, 'pending');
  assert.equal(changed.record.check_run_id, firstId);
  assert.equal(github.state.gateRuns.length, 1);
  // `shadow` only advises, so the updated run passes while its text asks for the missing approval.
  assert.equal(github.state.gateRuns[0].conclusion, 'success');
  assert.equal(github.state.gateRuns[0].output.title, '审批建议：还差 1 项人工审批 · 策略 r3 · shadow');
  const patch = github.state.calls.find(call => call.method === 'PATCH');
  assert.equal(patch.path, `/repos/o/r/check-runs/${firstId}`);
  assert.equal(rowValue(store.writes, 'trigger_source'), 'review_changed');
});

test('approval gate check run: the shared named check run upsert creates, leaves an unchanged run alone, updates a changed one and skips without the permission', async () => {
  const github = fakeGithub();
  const input = { checkName: 'launchpad/approval-gate', headSha: STALE, conclusion: 'neutral', title: '标题', summary: '正文' };
  const created = await postNamedCheckRun(github, input);
  assert.deepEqual(created, { id: 100, updated: false });
  assert.deepEqual(await postNamedCheckRun(github, input), { id: 100, updated: false });
  assert.equal(github.state.calls.filter(call => call.method === 'PATCH').length, 0);
  const updated = await postNamedCheckRun(github, { ...input, title: '新标题' });
  assert.deepEqual(updated, { id: 100, updated: true });
  assert.equal(github.state.gateRuns.length, 1);
  assert.equal(github.state.gateRuns[0].output.title, '新标题');
  await assert.rejects(postNamedCheckRun(github, { ...input, checkName: 'Not A Launchpad Name' }), /invalid_check_run_name|check_name/);
  assert.deepEqual(await postNamedCheckRun(fakeGithub({ checksWrite: false }), input), { id: 0, updated: false, skipped: 'checks_permission_missing' });
});

/** A review as the gate reads it from the REST answer: an upper-case state, and the reviewer's id, login and type. */
const review = (login, id, state) => ({ login, user_id: String(id), user_type: 'User', state });
const evaluateWith = (github, store = fakeStore()) => evaluateApprovalGate({
  store, repositoryId: '201', prNumber: 7, trigger: 'review_changed', eventHeadSha: HEAD, github, classifierFactory: async () => async () => '{}', log: () => {},
});

test('approval gate reviews: states are read in the upper case the REST API answers, and every reviewer counts once, by their latest opinion', async () => {
  assert.equal(normalizedReviewState('APPROVED'), 'approved');
  assert.equal(normalizedReviewState('approved'), 'approved');
  assert.equal(normalizedReviewState('CHANGES_REQUESTED'), 'changes_requested');
  assert.equal(normalizedReviewState('DISMISSED'), 'dismissed');
  assert.equal(normalizedReviewState('COMMENTED'), 'commented');

  // One reviewer, several reviews, listed oldest first: the latest opinionated review is the reviewer's state.
  const states = reviews => latestGateReviews(reviews).map(item => item.state);
  assert.deepEqual(states([review('maint', 111, 'APPROVED'), review('maint', 111, 'CHANGES_REQUESTED')]), ['changes_requested']);
  assert.deepEqual(states([review('maint', 111, 'CHANGES_REQUESTED'), review('maint', 111, 'APPROVED')]), ['approved']);
  // A comment leaves an earlier opinion alone; a dismissal ends an approval.
  assert.deepEqual(states([review('maint', 111, 'APPROVED'), review('maint', 111, 'COMMENTED')]), ['approved']);
  assert.deepEqual(states([review('maint', 111, 'APPROVED'), review('maint', 111, 'DISMISSED')]), ['dismissed']);
  assert.deepEqual(states([review('maint', 111, 'COMMENTED')]), ['commented']);
  // A reviewer is one person by id, whatever login they used; a review without a reviewer is nobody's.
  assert.equal(states([review('maint', 111, 'APPROVED'), review('maint-renamed', 111, 'CHANGES_REQUESTED')]).length, 1);
  assert.equal(states([{ login: '', user_id: null, user_type: '', state: 'APPROVED' }]).length, 0);

  // Two maintainers approving are two approvals; one maintainer approving twice is one.
  const actors = await gateApprovalActors(fakeStore(), '201', [review('maint', 111, 'APPROVED'), review('maint', 111, 'APPROVED'), review('other', 222, 'APPROVED')], 'author');
  assert.deepEqual(actors.map(actor => [actor.login, actor.state, actor.is_maintainer]), [['maint', 'approved', true], ['other', 'approved', false]]);

  // Through a whole evaluation: an upper-case approval counts; a request for changes, a dismissal and a comment do not.
  const approved = await evaluateWith(fakeGithub());
  assert.equal(approved.evaluation.qualifying_approvals, 1);
  assert.equal(approved.evaluation.would_allow_merge, true);
  for (const state of ['CHANGES_REQUESTED', 'DISMISSED', 'COMMENTED']) {
    const result = await evaluateWith(fakeGithub({ reviews: [review('maint', 111, 'APPROVED'), review('maint', 111, state)] }));
    assert.equal(result.evaluation.qualifying_approvals, 0, state);
    assert.equal(result.evaluation.would_allow_merge, false, state);
    assert.equal(result.record.outcome, 'pending', state);
    assert.equal(result.record.conclusion, 'neutral', state);
  }
});

test('approval gate evaluation: every page of the changed files is read, so a red-line file behind the 300th still triggers the platform floor', async () => {
  const files = [...Array.from({ length: 329 }, (_, index) => `src/module-${index}.ts`), '.github/workflows/ci.yml'];
  const github = fakeGithub({ files });
  const classifierCalls = [];
  const result = await evaluateApprovalGate({
    store: fakeStore(), repositoryId: '201', prNumber: 7, trigger: 'pr_synchronize', eventHeadSha: HEAD, github,
    classifierFactory: async () => async messages => { classifierCalls.push(messages); return '{"matched_risk_type_ids":[]}'; }, log: () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.evaluation.floor_triggered, true);
  assert.ok(result.evaluation.floor_hits.some(hit => hit.files.includes('.github/workflows/ci.yml')));
  assert.equal(result.evaluation.would_auto_enqueue, false);
  const filePages = github.state.calls.filter(call => call.path.startsWith('/repos/o/r/pulls/7/files?')).map(call => Number(call.path.match(/[?&]page=(\d+)/)[1]));
  assert.deepEqual(filePages, [1, 2, 3, 4]);
  // The classifier sees GitHub's own count and at most the first 200 paths; the floor is judged on all of them.
  assert.equal(classifierCalls.length, 1);
  const change = JSON.parse(classifierCalls[0].user).pull_request;
  assert.equal(change.changed_file_count, 330);
  assert.equal(change.changed_files.length, 200);
  assert.equal(change.changed_files.at(-1), 'src/module-199.ts');

  // GitHub lists at most 3000 files: that is 30 pages, and the count is still the pull request's own.
  const largest = fakeGithub({ files: Array.from({ length: 3000 }, (_, index) => `src/file-${index}.ts`), changedFiles: 3200 });
  assert.equal((await evaluateWith(largest)).ok, true);
  assert.equal(largest.state.calls.filter(call => call.path.startsWith('/repos/o/r/pulls/7/files?')).length, 30);
});

test('approval gate evaluation: a failure before or at the GitHub connection is recorded with its category and never throws', async () => {
  const github = fakeGithub();
  // The repository row and the saved policy are read before any GitHub access; neither read failing reaches the caller.
  const noRepository = await evaluateWith(github, fakeStore({ failRepositoryRead: true }));
  assert.equal(noRepository.ok, false);
  assert.equal(noRepository.error_category, 'storage');
  assert.equal(noRepository.record.error_category, 'storage');
  const noPolicy = await evaluateWith(github, fakeStore({ failPolicyRead: true }));
  assert.equal(noPolicy.ok, false);
  assert.equal(noPolicy.error_category, 'policy_unreadable');
  assert.equal(noPolicy.record.error_category, 'policy_unreadable');
  assert.deepEqual(github.state.calls, []);
  // The pull request itself being unreadable is a GitHub failure, not an internal one.
  const unreadable = await evaluateWith(fakeGithub({ failPullRequestRead: true }));
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.error_category, 'github_api');
  assert.equal(unreadable.record.error_category, 'github_api');
});

test('approval gate evaluation: a failed GitHub connection records github_api and revokes the installation token it minted', async () => {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
    response.writeHead(204).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const originalConnect = GitHub.prototype.connect;
  let connections = 0;
  // The token is minted first; a later step of the connection then fails.
  GitHub.prototype.connect = async function () {
    connections++;
    this.token = 'v1.minted-then-orphaned';
    throw new Error('repository scope changed');
  };
  try {
    const result = await evaluateApprovalGate({
      store: fakeStore(), repositoryId: '201', prNumber: 7, trigger: 'pr_opened', eventHeadSha: HEAD,
      githubUrl: `http://127.0.0.1:${server.address().port}`, log: () => {},
    });
    assert.equal(connections, 1);
    assert.equal(result.ok, false);
    assert.equal(result.error_category, 'github_api');
    assert.equal(result.record.error_category, 'github_api');
    assert.ok(requests.some(request => request.method === 'DELETE' && request.authorization === 'Bearer v1.minted-then-orphaned'), JSON.stringify(requests));
  } finally {
    GitHub.prototype.connect = originalConnect;
    await new Promise(resolve => server.close(resolve));
  }
});
