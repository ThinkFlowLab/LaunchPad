import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, Script } from 'node:vm';

function textOf(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.nodeType === 3) return node.textContent || '';
  return (node.children || []).map(textOf).join(' ') + (node.textContent && !(node.children || []).length ? node.textContent : '');
}

function findAll(node, pred, out = []) {
  if (!node || typeof node === 'string') return out;
  if (pred(node)) out.push(node);
  for (const child of node.children || []) findAll(child, pred, out);
  return out;
}

function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    className: '',
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    type: '',
    href: '',
    children: [],
    dataset: {},
    attrs: {},
    listeners: {},
    parentElement: null,
    isConnected: true,
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    append(...items) {
      for (const item of items) {
        if (item == null || item === false) continue;
        if (typeof item === 'string' || typeof item === 'number') {
          this.children.push({ nodeType: 3, textContent: String(item), children: [] });
        } else {
          item.parentElement = this;
          this.children.push(item);
        }
      }
    },
    replaceChildren(...items) { this.children = []; this.textContent = ''; this.append(...items); },
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
    click() { this.onclick?.({ preventDefault() {} }); for (const fn of this.listeners.click || []) fn({ preventDefault() {} }); },
    submit() { this.onsubmit?.({ preventDefault() {} }); },
    querySelectorAll() { return []; },
  };
  return el;
}

function loadGuardModule() {
  const src = readFileSync(new URL('../../../static/actions-schedule-guard.js', import.meta.url), 'utf8');
  const ctx = createContext({
    document: { createElement: makeElement },
    element(tag, text = '', cls = '') {
      const el = makeElement(tag);
      if (cls) el.className = cls;
      if (text !== '' && text != null) el.textContent = String(text);
      return el;
    },
    note(text) {
      const p = makeElement('p');
      p.className = 'muted';
      p.textContent = String(text);
      return p;
    },
    button(label, fn, cls = '') {
      const b = makeElement('button');
      b.textContent = label;
      b.className = cls;
      if (fn) b.onclick = fn;
      return b;
    },
    field(label, control) {
      const w = makeElement('label');
      w.append(label, control);
      return w;
    },
    facts(pairs) {
      const dl = makeElement('dl');
      for (const [k, v] of pairs) {
        const dt = makeElement('dt'); dt.textContent = String(k);
        const dd = makeElement('dd'); dd.textContent = String(v);
        dl.append(dt, dd);
      }
      return dl;
    },
    timestamp(value) { return String(value); },
    readErrorText(err) { return err?.message || String(err); },
  });
  new Script(readFileSync(new URL('../../../static/schedules.js', import.meta.url),'utf8')).runInContext(ctx);
  new Script(src, { filename: 'static/actions-schedule-guard.js' }).runInContext(ctx);
  return ctx;
}

test('actions schedule guard UI renders preflight, workflows, recommendations, audit records, and dispatches management commands', async () => {
  const ctx = loadGuardModule();
  const commands = [];
  const panel = makeElement('div');

  const payload = {
    project_id: '101',
    revision: 'rev-asg-1',
    settings: {
      enabled: true,
      grace_minutes: 15,
      cancel_late_duplicate: true,
      excluded_workflows: ['.github/workflows/excluded.yml'],
      revision: 2,
    },
    preflight: {
      project_enabled: true,
      guard_enabled: true,
      capability_ceiling: 'issue',
      required_ceiling: 'issue',
      ceiling_ok: true,
      actions_write_ok: true,
      actions_permission: 'write',
      contents_read_ok: true,
      contents_permission: 'read',
      workflow_run_webhook_ok: true,
      push_webhook_ok: false,
      ready_for_dispatch: true,
      ready_for_cancel: true,
      blockers: [],
      warnings: [{ code: 'push_webhook_missing', message: 'GitHub App 尚未订阅 push 事件' }],
    },
    scan: {
      default_branch: 'main',
      last_scanned_sha: 'abcdef1234567890abcdef1234567890abcdef12',
      last_scanned_at: '2026-12-08T02:00:00.000Z',
      scan_needed: false,
      last_error: null,
    },
    summary: { total_workflows: 4, ready_workflows: 1, excluded_workflows: 1, ineligible_workflows: 2, warnings_count: 3 },
    workflows: [
      {
        workflow_path: '.github/workflows/nightly.yml',
        workflow_basename: 'nightly.yml',
        workflow_name: 'Nightly CI',
        crons: ['0 2 * * *'],
        invalid_crons: [],
        has_workflow_dispatch: true,
        required_inputs_missing_default: [],
        event_branch_mismatch_jobs: [],
        has_concurrency: true,
        concurrency_group: 'nightly',
        cancel_in_progress: 'true',
        has_schedule_guard: false,
        parse_error: null,
        excluded: false,
        readiness: 'ready',
        readiness_reason: '已纳管：超过 15 分钟未触发时自动补触发。',
        recommendations: [
          { code: 'concurrency_cancel_in_progress_true', severity: 'warn', message: '检测到 concurrency.cancel-in-progress 为 true' },
        ],
        next_cycle_at: '2026-12-09T02:00:00.000Z',
        latest_dispatch: { state: 'dispatched', cycle_key: '2026-12-08T02:00:00.000Z', dispatch_run_id: 9001 },
      },
      {
        workflow_path: '.github/workflows/inputs.yml',
        workflow_basename: 'inputs.yml',
        workflow_name: 'Deploy Check',
        crons: ['0 4 * * *'],
        invalid_crons: [],
        has_workflow_dispatch: true,
        required_inputs_missing_default: ['target_env'],
        event_branch_mismatch_jobs: [],
        has_concurrency: false,
        concurrency_group: null,
        cancel_in_progress: 'unset',
        has_schedule_guard: false,
        parse_error: null,
        excluded: false,
        readiness: 'required_inputs_missing_default',
        readiness_reason: '存在无默认值的必填 workflow_dispatch inputs：target_env（已跳过避免 422）。',
        recommendations: [
          { code: 'required_inputs_missing_default', severity: 'warn', message: '存在无默认值的必填项（target_env）' },
        ],
        next_cycle_at: '2026-12-09T04:00:00.000Z',
        latest_dispatch: null,
      },
      {
        workflow_path: '.github/workflows/ci-operations.yml',
        workflow_basename: 'ci-operations.yml',
        workflow_name: 'CI Operations',
        crons: ['*/30 * * * *'],
        invalid_crons: [],
        has_workflow_dispatch: true,
        required_inputs_missing_default: [],
        event_branch_mismatch_jobs: [
          { job_id: 'arkts-lint', job_name: '2 · ArkTS Lint', kind: 'dispatch_only' },
          { job_id: 'automation-limits-audit', job_name: 'Automation Limits periodic audit', kind: 'schedule_only' },
        ],
        has_concurrency: false,
        concurrency_group: null,
        cancel_in_progress: 'unset',
        has_schedule_guard: false,
        parse_error: null,
        excluded: false,
        readiness: 'event_branch_mismatch',
        readiness_reason: 'schedule 与无参 workflow_dispatch 会触发不同 job（arkts-lint（仅无参 dispatch 运行）、automation-limits-audit（仅 schedule 运行）），已自动跳过补触发与迟到取消以防误触发。',
        recommendations: [
          { code: 'event_branch_mismatch', severity: 'warn', message: '检测到 schedule 与无参 workflow_dispatch 会执行不同的 job，已自动跳过补触发与迟到取消以防误触发。' },
          { code: 'concurrency_missing', severity: 'info', message: '建议补充顶层 concurrency' },
        ],
        next_cycle_at: '2026-12-08T02:30:00.000Z',
        latest_dispatch: null,
      },
      {
        workflow_path: '.github/workflows/excluded.yml',
        workflow_basename: 'excluded.yml',
        workflow_name: 'Manual Cleanup',
        crons: ['0 6 * * *'],
        invalid_crons: [],
        has_workflow_dispatch: true,
        required_inputs_missing_default: [],
        event_branch_mismatch_jobs: [],
        has_concurrency: true,
        concurrency_group: 'cleanup',
        cancel_in_progress: 'false',
        has_schedule_guard: true,
        parse_error: null,
        excluded: true,
        readiness: 'excluded',
        readiness_reason: '已在项目黑名单中排除。',
        recommendations: [],
        next_cycle_at: '2026-12-09T06:00:00.000Z',
        latest_dispatch: null,
      },
    ],
    dispatches: [
      {
        id: 'asgd_1',
        workflow_basename: 'nightly.yml',
        cycle_key: '2026-12-08T02:00:00.000Z',
        state: 'dispatched',
        reason: 'delayed_schedule_fallback',
        dispatch_run_id: 9001,
        dispatch_html_url: 'https://github.com/org/repo/actions/runs/9001',
        dispatched_at: '2026-12-08T02:15:05.000Z',
        created_at: '2026-12-08T02:15:05.000Z',
      },
    ],
    cancels: [
      {
        id: 'asgc_1',
        workflow_path: '.github/workflows/nightly.yml',
        late_run_id: 9002,
        late_run_html_url: 'https://github.com/org/repo/actions/runs/9002',
        dispatch_run_id: 9001,
        dispatch_run_status: 'completed',
        dispatch_run_conclusion: 'cancelled',
        decision: 'preserved_run_a_cancelled',
        detail: '已放行迟到 schedule 运行防双杀',
        created_at: '2026-12-08T02:20:00.000Z',
        updated_at: '2026-12-08T02:20:02.000Z',
      },
    ],
  };

  ctx.renderActionsScheduleGuard(panel, {
    project: '101',
    read: async (op) => {
      assert.equal(op, 'get_actions_schedule_guard');
      return payload;
    },
    command: async (op, args, rev) => { commands.push({ op, args, rev }); },
    busy: () => false,
    invalidate: () => false,
    active: () => true,
  });

  await new Promise(resolve => setImmediate(resolve));
  const txt = textOf(panel);
  assert.match(txt, /定时 Actions 延迟兜底触发/);
  assert.match(txt, /前置就绪/);
  assert.match(txt, /Nightly CI/);
  assert.match(txt, /target_env/);
  assert.match(txt, /事件分支不一致（已跳过）/);
  assert.match(txt, /arkts-lint（仅无参 dispatch 运行）/);
  assert.match(txt, /automation-limits-audit（仅 schedule 运行）/);
  assert.match(txt, /cancel-in-progress: true/);
  assert.match(txt, /已放行防双杀/);
  assert.match(txt, /补触发 run #9001/);

  // Event-branch mismatch card hides the generic concurrency+guard snippet fold.
  const opsCard = findAll(panel, n => n.dataset?.workflowPath === '.github/workflows/ci-operations.yml')[0];
  assert.ok(opsCard);
  assert.equal(findAll(opsCard, n => n.tagName === 'DETAILS').length, 0);

  // Test exclude & include workflow buttons.
  const excludeBtns = findAll(panel, n => n.tagName === 'BUTTON' && n.textContent === '排除托管');
  const restoreBtns = findAll(panel, n => n.tagName === 'BUTTON' && n.textContent === '恢复托管');
  assert.equal(excludeBtns.length, 3);
  assert.equal(restoreBtns.length, 1);
  excludeBtns[0].click();
  restoreBtns[0].click();

  // Test immediate scan button.
  const scanBtn = findAll(panel, n => n.tagName === 'BUTTON' && n.textContent === '立即扫描默认分支')[0];
  assert.ok(scanBtn);
  scanBtn.click();

  // Test saving updated settings via form submit.
  const graceInput = findAll(panel, n => n.attrs?.['data-testid'] === 'asg-grace-minutes')[0];
  const cancelLateCb = findAll(panel, n => n.attrs?.['data-testid'] === 'asg-cancel-late')[0];
  const form = findAll(panel, n => n.tagName === 'FORM')[0];
  graceInput.value = '25';
  cancelLateCb.checked = false;
  form.submit();

  assert.deepEqual(JSON.parse(JSON.stringify(commands)), [
    { op: 'actions_schedule_guard.update', args: { exclude_workflow: '.github/workflows/nightly.yml' }, rev: 'rev-asg-1' },
    { op: 'actions_schedule_guard.update', args: { include_workflow: '.github/workflows/excluded.yml' }, rev: 'rev-asg-1' },
    { op: 'actions_schedule_guard.scan', args: {}, rev: 'rev-asg-1' },
    { op: 'actions_schedule_guard.update', args: { enabled: true, grace_minutes: 25, cancel_late_duplicate: false }, rev: 'rev-asg-1' },
  ]);
});

test('actions schedule guard UI shows a workflow disabled on GitHub with its state and since when, and its skipped cycle', async () => {
  const ctx = loadGuardModule();
  const panel = makeElement('div');
  const workflow = (path, name, extra) => ({
    workflow_path: path,
    workflow_basename: path.split('/').pop(),
    workflow_name: name,
    crons: ['0 2 * * *'],
    invalid_crons: [],
    has_workflow_dispatch: true,
    required_inputs_missing_default: [],
    event_branch_mismatch_jobs: [],
    has_concurrency: true,
    concurrency_group: 'nightly',
    cancel_in_progress: 'false',
    has_schedule_guard: false,
    parse_error: null,
    excluded: false,
    recommendations: [],
    next_cycle_at: '2026-12-16T02:00:00.000Z',
    latest_dispatch: null,
    ...extra,
  });
  const payload = {
    project_id: '101',
    revision: 'rev-asg-2',
    settings: { enabled: true, grace_minutes: 15, cancel_late_duplicate: true, excluded_workflows: [], revision: 1 },
    preflight: { project_enabled: true, guard_enabled: true, capability_ceiling: 'issue', ready_for_dispatch: true, blockers: [], warnings: [] },
    scan: { default_branch: 'main', last_scanned_sha: null, last_scanned_at: '2026-12-15T20:00:00.000Z', scan_needed: false, last_error: null },
    summary: { total_workflows: 3, ready_workflows: 1, excluded_workflows: 0, github_disabled_workflows: 1, ineligible_workflows: 0, warnings_count: 0 },
    workflows: [
      workflow('.github/workflows/gaia-nightly-schedule.yml', 'GAIA Nightly', {
        github_state: 'disabled_manually',
        github_state_at: '2026-12-15T03:10:27.000Z',
        readiness: 'github_disabled',
        readiness_reason: 'GitHub 上已停用（disabled_manually，2026-12-15 03:10 UTC 起）：在 GitHub 上重新启用后，下次扫描自动恢复托管。',
      }),
      workflow('.github/workflows/nightly.yml', 'Nightly', {
        github_state: 'active', github_state_at: '2026-12-01T00:00:00.000Z', readiness: 'ready', readiness_reason: '已纳管',
      }),
      workflow('.github/workflows/new.yml', 'New', { github_state: null, github_state_at: null, readiness: 'ready', readiness_reason: '已纳管' }),
    ],
    dispatches: [{
      id: 'asgd_2',
      workflow_basename: 'gaia-nightly-schedule.yml',
      cycle_key: '2026-12-15T20:00:00.000Z',
      state: 'skipped',
      reason: 'workflow_disabled',
      dispatch_run_id: null,
      dispatched_at: null,
      created_at: '2026-12-15T20:15:00.000Z',
    }],
    cancels: [],
  };
  ctx.renderActionsScheduleGuard(panel, {
    project: '101',
    read: async () => payload,
    command: async () => {},
    busy: () => false,
    invalidate: () => false,
    active: () => true,
  });
  await new Promise(resolve => setImmediate(resolve));

  // The GitHub state row of each card: disabled with its state and since when, active, or not yet read.
  const githubStateOf = path => {
    const card = findAll(panel, n => n.dataset?.workflowPath === path)[0];
    const terms = findAll(card, n => n.tagName === 'DT');
    const index = terms.findIndex(dt => dt.textContent === 'GitHub 状态');
    return findAll(card, n => n.tagName === 'DD')[index]?.textContent;
  };
  const disabledCard = findAll(panel, n => n.dataset?.workflowPath === '.github/workflows/gaia-nightly-schedule.yml')[0];
  assert.ok(findAll(disabledCard, n => n.tagName === 'SPAN' && n.textContent === 'GitHub 上已停用' && /status-warning/.test(n.className)).length);
  assert.match(textOf(disabledCard), /disabled_manually，2026-12-15 03:10 UTC 起/);
  assert.equal(githubStateOf('.github/workflows/gaia-nightly-schedule.yml'), '已停用（disabled_manually · 2026-12-15T03:10:27.000Z 起）');
  assert.equal(githubStateOf('.github/workflows/nightly.yml'), '已启用（active）');
  assert.equal(githubStateOf('.github/workflows/new.yml'), '待扫描同步');

  const txt = textOf(panel);
  assert.match(txt, /托管就绪 1 条 · 黑名单已排除 0 条 · GitHub 上已停用 1 条 · 暂不可托管 0 条/);
  assert.match(txt, /gaia-nightly-schedule\.yml · 周期 2026-12-15T20:00:00\.000Z · 已跳过\s*（该 workflow 在 GitHub 上已停用，未补触发）/);
});

test('actions schedule guard UI flags concurrency.queue: max next to cancel-in-progress and offers the latest-only snippet', async () => {
  const ctx = loadGuardModule();
  const panel = makeElement('div');
  const queueMaxMessage = '检测到 concurrency.queue 为 max 或表达式：等待中的运行全部保留（最多 100 个），不会被更新的运行顶掉。';
  const workflow = (path, extra) => ({
    workflow_path: path,
    workflow_basename: path.split('/').pop(),
    workflow_name: path.split('/').pop(),
    crons: ['0 16 * * *'],
    invalid_crons: [],
    has_workflow_dispatch: true,
    required_inputs_missing_default: [],
    event_branch_mismatch_jobs: [],
    has_concurrency: true,
    concurrency_group: 'nightly-${{ github.ref_name }}',
    cancel_in_progress: 'false',
    concurrency_queue: 'unset',
    has_schedule_guard: true,
    parse_error: null,
    excluded: false,
    github_state: 'active',
    github_state_at: null,
    readiness: 'ready',
    readiness_reason: '已纳管',
    recommendations: [],
    next_cycle_at: '2026-12-17T16:00:00.000Z',
    latest_dispatch: null,
    ...extra,
  });
  const payload = {
    project_id: '101',
    revision: 'rev-asg-3',
    settings: { enabled: true, grace_minutes: 15, cancel_late_duplicate: true, excluded_workflows: [], revision: 1 },
    preflight: { project_enabled: true, guard_enabled: true, capability_ceiling: 'issue', ready_for_dispatch: true, blockers: [], warnings: [] },
    scan: { default_branch: 'main', last_scanned_sha: null, last_scanned_at: '2026-12-16T20:00:00.000Z', scan_needed: false, last_error: null },
    summary: { total_workflows: 4, ready_workflows: 4, excluded_workflows: 0, github_disabled_workflows: 0, ineligible_workflows: 0, warnings_count: 3 },
    workflows: [
      workflow('.github/workflows/nightly.yml', {
        concurrency_queue: 'max',
        recommendations: [{ code: 'concurrency_queue_max', severity: 'warn', message: queueMaxMessage }],
      }),
      workflow('.github/workflows/both.yml', {
        cancel_in_progress: 'true',
        concurrency_queue: 'max',
        recommendations: [
          { code: 'concurrency_cancel_in_progress_true', severity: 'warn', message: '检测到 concurrency.cancel-in-progress 为 true' },
          { code: 'concurrency_queue_max', severity: 'warn', message: queueMaxMessage },
        ],
      }),
      workflow('.github/workflows/dynamic.yml', {
        concurrency_queue: 'expression',
        recommendations: [{ code: 'concurrency_queue_max', severity: 'warn', message: queueMaxMessage }],
      }),
      workflow('.github/workflows/single.yml', { concurrency_queue: 'single' }),
    ],
    dispatches: [],
    cancels: [],
  };
  ctx.renderActionsScheduleGuard(panel, {
    project: '101',
    read: async () => payload,
    command: async () => {},
    busy: () => false,
    invalidate: () => false,
    active: () => true,
  });
  await new Promise(resolve => setImmediate(resolve));

  const cardOf = path => findAll(panel, n => n.dataset?.workflowPath === path)[0];
  const concurrencyOf = path => {
    const card = cardOf(path);
    const index = findAll(card, n => n.tagName === 'DT').findIndex(dt => dt.textContent === '并发策略');
    return findAll(card, n => n.tagName === 'DD')[index]?.textContent;
  };
  assert.equal(concurrencyOf('.github/workflows/nightly.yml'), '风险：queue: max，等待中的运行不会被新的顶掉，可能堆积（group: nightly-${{ github.ref_name }}）');
  assert.equal(concurrencyOf('.github/workflows/both.yml'), '风险：已设为 cancel-in-progress: true 和 queue: max（group: nightly-${{ github.ref_name }}）');
  assert.equal(concurrencyOf('.github/workflows/dynamic.yml'), '注意：queue 使用表达式，可能为 max（group: nightly-${{ github.ref_name }}）');
  assert.equal(concurrencyOf('.github/workflows/single.yml'), '安全：cancel-in-progress: false（group: nightly-${{ github.ref_name }}）');

  // The queue warning sits with the recommendations and opens the snippet fold, whose concurrency block is the latest-only one.
  const nightly = cardOf('.github/workflows/nightly.yml');
  assert.ok(findAll(nightly, n => n.tagName === 'P' && n.textContent === queueMaxMessage && /asg-alert-warn/.test(n.className)).length);
  const snippet = findAll(nightly, n => n.tagName === 'PRE')[0]?.textContent || '';
  assert.match(snippet, /concurrency:\n {2}group: nightly-\$\{\{ github\.ref_name \}\}.*\n {2}cancel-in-progress: false.*\n {2}# 不加 queue: max/);
  assert.doesNotMatch(snippet, /^\s*queue:/m);
  assert.equal(findAll(cardOf('.github/workflows/both.yml'), n => n.tagName === 'P' && n.textContent === queueMaxMessage).length, 1);
  assert.equal(findAll(cardOf('.github/workflows/single.yml'), n => n.tagName === 'DETAILS').length, 0);
});
