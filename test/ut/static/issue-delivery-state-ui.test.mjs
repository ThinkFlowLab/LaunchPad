import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/app.js', 'static/views.js', 'static/workspace.js'];
const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');

function render(item) {
  const page = loadConsole(scripts, () => [200, {}]);
  const row = page.run(`renderWorkbenchIssueRow(${JSON.stringify(item)}, { expanded: false, detail: null, loading: false, err: null, onToggle() {} })`);
  return { page, row, text: textOf(row) };
}

test('complete PR and partial delivery rows use distinct badges and show remaining items, blocked dependencies and next step', () => {
  const complete = render({
    number: 21, title: 'Complete PR issue', status: 'pr_opened', pr: { number: 121, url: 'https://github.invalid/pull/121' },
    delivery: { status: 'complete', declared: true, remaining_items: [], blocked_by: [], pr_number: 121, closing_keyword: true },
    reason: '已完整开出 PR #121（合入关单 · 开放中）', next_step: 'PR 合入后自动关闭本 Issue',
  });
  assert.match(complete.text, /已完整开 PR/);
  assert.match(complete.text, /→ PR #121/);
  assert.match(complete.text, /PR 合入后自动关闭本 Issue/);

  const partial = render({
    number: 22, title: 'Partial delivery issue', status: 'developing', pr: { number: 122, url: 'https://github.invalid/pull/122' },
    delivery: { status: 'partial', declared: true, remaining_items: ['Stage 2 mount', 'Session reload'], blocked_by: ['#99'], pr_number: 122, closing_keyword: null },
    reason: '已开出部分 PR #122（分步开发中 · 阻塞于 #99 · 剩余 2 项 · 开放中）',
    next_step: '等待前置 #99 合入后继续剩余开发',
  });
  assert.match(partial.text, /已开部分 PR/);
  assert.doesNotMatch(partial.text, /已完整开 PR/);
  assert.match(partial.text, /→ 部分 PR #122/);
  assert.match(partial.text, /剩余项：Stage 2 mount；Session reload/);
  assert.match(partial.text, /阻塞依赖：#99/);
  assert.match(partial.text, /下一步：等待前置 #99 合入后继续剩余开发/);

  const missingKeyword = render({
    number: 23, title: 'Missing keyword issue', status: 'pr_opened', pr: { number: 123, url: 'https://github.invalid/pull/123' },
    delivery: { status: 'complete', declared: true, remaining_items: [], blocked_by: [], pr_number: 123, closing_keyword: false },
    reason: '已完整开出 PR #123，但 PR 正文缺少 Closes #23（开放中）',
    next_step: '在 PR 正文补充 Closes #23（或 Fixes/Resolves #23）后完成结算',
  });
  assert.match(missingKeyword.text, /待补关单关键词/);
  assert.match(missingKeyword.text, /补充 Closes #23/);
});

test('undeclared legacy PRs and blocked rows do not get partial-delivery badges that override the resolved status', () => {
  const legacy = render({
    number: 24, title: 'Legacy PR issue', status: 'developing', pr: { number: 124, url: 'https://github.invalid/pull/124' },
    delivery: { status: 'partial', declared: false, remaining_items: [], blocked_by: [], pr_number: 124, closing_keyword: null },
    reason: '已开出 PR #124（未声明交付完整度，按不完整处理 · 开放中）',
    next_step: '请确认该 PR 是否完整解决本 Issue（完整交付需在 PR 正文写 Closes #24，部分交付请说明剩余事项）',
  });
  assert.match(legacy.text, /未声明交付完整度/);
  assert.doesNotMatch(legacy.text, /已开部分 PR|已完整开 PR/);
  assert.match(legacy.text, /→ PR #124/);
  assert.match(legacy.text, /下一步：请确认该 PR 是否完整解决本 Issue/);
  assert.doesNotMatch(legacy.text, /delivery_status|remaining_items/);

  const blocked = render({
    number: 25, title: 'Blocked issue with old PR', status: 'blocked', pr: { number: 125, url: 'https://github.invalid/pull/125' },
    delivery: { status: 'partial', declared: true, remaining_items: ['Stage 2'], blocked_by: [], pr_number: 125, closing_keyword: null },
    reason: '开发受阻（failed）', next_step: '打开开发任务查看原因并决定是否重试',
  });
  assert.match(blocked.text, /开发受阻/);
  assert.doesNotMatch(blocked.text, /已开部分 PR/);
});

test('an actively running development with an older PR keeps the 开发中 badge instead of a stale delivery override', () => {
  const active = render({
    number: 26, title: 'Active continuation issue', status: 'developing', pr: { number: 126, url: 'https://github.invalid/pull/126' },
    development: { status: 'running' }, delivery: null,
    reason: '正在开发（执行中）', next_step: null,
  });
  assert.match(active.text, /开发中/);
  assert.match(active.text, /→ PR #126/);
  assert.doesNotMatch(active.text, /未声明交付完整度|已开部分 PR|已完整开 PR/);

  // Defensive UI guard: even a stale delivery payload paired with an active development state cannot override the badge.
  const stale = render({
    number: 27, title: 'Defensive active issue', status: 'developing', pr: { number: 127, url: 'https://github.invalid/pull/127' },
    development: { status: 'implementing' },
    delivery: { status: 'partial', declared: false, remaining_items: [], blocked_by: [], pr_number: 127, closing_keyword: null },
    reason: '正在开发（修改代码）', next_step: null,
  });
  assert.match(stale.text, /开发中/);
  assert.doesNotMatch(stale.text, /未声明交付完整度|已开部分 PR/);
});

test('Issue progress group captions keep stable status ids while splitting complete PR from partial delivery', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  assert.deepEqual(JSON.parse(page.run('JSON.stringify(workspaceIssueGroups)')).map(([id, caption]) => [id, caption]), [
    ['all', '全部'],
    ['pr_opened', '已完整开 PR'],
    ['developing', '开发中 / 部分交付'],
    ['needs_human', '开发不了 · 需人工'],
    ['skipped', '无需 / 暂不开发'],
    ['pending', '待检视'],
  ]);
  assert.equal(JSON.parse(page.run('JSON.stringify(issueStatusMeta.pr_opened[0])')), '已完整开 PR');
  assert.equal(JSON.parse(page.run('JSON.stringify(issueStatusMeta.developing[0])')), '开发中');
});

test('multi-PR delivery rows render the PR chain with merged/open states and budget escalation notice', () => {
  const chain = render({
    number: 40, title: 'Multi-PR issue', status: 'blocked', pr: { number: 141, url: 'https://github.invalid/pull/141' },
    delivery: {
      status: 'partial', declared: true, remaining_items: ['Stage 3'], blocked_by: [], pr_number: 141,
      closing_keyword: null, partial_count: 2, max_partial_prs: 2, budget_escalated: true,
      prs: [
        { number: 140, url: 'https://github.invalid/pull/140', state: 'merged', merged: true, status: 'partial', declared: true, remaining_items: ['Stage 2'], blocked_by: [], closing_keyword: 'refs', task_id: 't1', stage: 1 },
        { number: 141, url: 'https://github.invalid/pull/141', state: 'open', merged: false, status: 'partial', declared: true, remaining_items: ['Stage 3'], blocked_by: [], closing_keyword: 'refs', task_id: 't2', stage: 2 },
      ],
    },
    reason: '连续部分交付 PR 已达到上限（2/2）：#140、#141，已转 bot-needs-human',
    next_step: '等待人工决定如何拆分或继续剩余验收项；确认后可重新开始开发',
  });
  assert.match(chain.text, /部分交付预算已满/);
  assert.match(chain.text, /PR 链：\s*#140（已合入）\s*→\s*#141（开放中）/);
  assert.equal((chain.text.match(/PR 链：/g) ?? []).length, 1, 'the PR chain is rendered once per row');
  assert.match(chain.text, /连续部分交付 PR 已达到上限（2\/2）：#140、#141，已转 bot-needs-human/);
  assert.doesNotMatch(chain.text, /部分交付预算：已连续/, 'budget summary is not duplicated in the reason column');
  assert.match(chain.text, /剩余项：Stage 3/);
  assert.match(chain.text, /等待人工决定如何拆分或继续剩余验收项/);
});
