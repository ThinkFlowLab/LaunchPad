import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsoleShell } from '../../fixtures/console-shell.mjs';

function collectText(node) {
  if (!node) return '';
  const parts = [];
  if (node.textContent) parts.push(node.textContent);
  for (const child of node.children || []) parts.push(collectText(child));
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

test('isPrTask, objectLabel, and githubUrl use lightweight target without confusing task.request PRs with Issues', () => {
  const page = loadConsoleShell();

  // task.request targeting a PR whose summary does not match legacy "PR #..." regex
  const prReq = {
    id: 't-pr-req',
    kind: 'task.request',
    full_name: 'agent-CI-Infra/bot',
    object_number: 1325,
    target: { type: 'pr', number: 1325 },
    summary: 'Fix failing test on workspace sync',
  };
  assert.equal(page.run(`isPrTask(${JSON.stringify(prReq)})`), true);
  assert.equal(page.run(`objectLabel(${JSON.stringify(prReq)})`), 'PR #1325');
  assert.equal(page.run(`githubUrl(${JSON.stringify(prReq)})`), 'https://github.com/agent-CI-Infra/bot/pull/1325');

  // task.request targeting an Issue whose summary mentions "PR #999" must NOT be misclassified as a PR
  const issueReq = {
    id: 't-issue-req',
    kind: 'task.request',
    full_name: 'agent-CI-Infra/bot',
    object_number: 1237,
    target: { type: 'issue', number: 1237 },
    summary: 'PR #999 follow-up issue',
  };
  assert.equal(page.run(`isPrTask(${JSON.stringify(issueReq)})`), false);
  assert.equal(page.run(`objectLabel(${JSON.stringify(issueReq)})`), 'Issue #1237');
  assert.equal(page.run(`githubUrl(${JSON.stringify(issueReq)})`), 'https://github.com/agent-CI-Infra/bot/issues/1237');

  // task.request with target.number even when object_number is null
  const noObjNumPr = {
    id: 't-pr-no-obj',
    kind: 'task.request',
    full_name: 'agent-CI-Infra/bot',
    object_number: null,
    target: { type: 'pr', number: 1400 },
    summary: 'Inspect changes',
  };
  assert.equal(page.run(`isPrTask(${JSON.stringify(noObjNumPr)})`), true);
  assert.equal(page.run(`objectLabel(${JSON.stringify(noObjNumPr)})`), 'PR #1400');
  assert.equal(page.run(`githubUrl(${JSON.stringify(noObjNumPr)})`), 'https://github.com/agent-CI-Infra/bot/pull/1400');

  // Legacy kinds keep exact classification
  assert.equal(page.run(`isPrTask({ kind: 'review.pr', object_number: 12, summary: 'Check' })`), true);
  assert.equal(page.run(`isPrTask({ kind: 'development.pr', object_number: 12, summary: 'Check' })`), true);
  assert.equal(page.run(`isPrTask({ kind: 'development.issue', object_number: 12, summary: 'PR #99 regression' })`), false);
});

test('the facts of a task name the issue, the pull request and the checks it has, and leave out what it has not', () => {
  const page = loadConsoleShell();
  const sha = 'a'.repeat(40);

  // 1. Running task.request on bot PR #1325 with resolved root Issue #1237 and Actions checks
  const botPrTask = {
    id: 't-bot-pr',
    repository_id: '101',
    full_name: 'agent-CI-Infra/bot',
    kind: 'task.request',
    status: 'running',
    object_number: 1325,
    target: { type: 'pr', number: 1325, ref: sha },
    summary: 'Address review feedback',
    external: {
      issue: { number: 1237, title: 'Support incremental sync', state: 'open', url: 'https://github.com/agent-CI-Infra/bot/issues/1237' },
      pull_request: { number: 1325, title: 'fix(#1237)', state: 'open', draft: false, branch: 'bot/issue-1237', head_sha: sha, url: 'https://github.com/agent-CI-Infra/bot/pull/1325' },
      actions: { status: 'running', head_sha: sha, total: 1, passed: 0, running: 1, failed: 0, checks: [{ name: 'unit', status: 'in_progress', conclusion: null, details_url: 'https://github.com/agent-CI-Infra/bot/runs/1' }], url: 'https://github.com/agent-CI-Infra/bot/pull/1325/checks' },
    },
  };
  page.run(`renderTaskHeader(${JSON.stringify(botPrTask)}, {}); renderTaskAbout(${JSON.stringify(botPrTask)}, {})`);
  assert.equal(page.$('task-title').textContent, 'PR #1325 · Address review feedback');
  const bar1 = page.$('task-external-bar');
  const titles = bar => bar.children.map(child => child.querySelector('h2').textContent);
  assert.deepEqual(titles(bar1), ['Issue', 'PR', '检查', '优先级']);
  const [issueText1, prText1, actText1] = bar1.children.map(collectText);
  assert.match(issueText1, /#1237 · Support incremental sync/);
  assert.doesNotMatch(issueText1, /#1325/);
  assert.match(prText1, /#1325 进行中 bot\/issue-1237/);
  assert.match(actText1, /unit 运行中/);
  assert.match(actText1, /重新读取/);

  // 2. Non-bot external PR #1400 with ext.issue = null has no issue part (never #1400)
  const extPrTask = {
    id: 't-ext-pr',
    repository_id: '101',
    full_name: 'agent-CI-Infra/bot',
    kind: 'task.request',
    status: 'running',
    object_number: 1400,
    target: { type: 'pr', number: 1400 },
    summary: 'Inspect dependency bump',
    external: {
      issue: null,
      pull_request: { number: 1400, title: 'chore: bump deps', state: 'open', draft: false, branch: 'chore/deps', head_sha: sha, url: 'https://github.com/agent-CI-Infra/bot/pull/1400' },
      actions: { status: 'none', head_sha: sha, total: 0, passed: 0, running: 0, failed: 0, checks: [], url: 'https://github.com/agent-CI-Infra/bot/pull/1400/checks' },
    },
  };
  page.run(`renderTaskHeader(${JSON.stringify(extPrTask)}, {}); renderTaskAbout(${JSON.stringify(extPrTask)}, {})`);
  assert.equal(page.$('task-title').textContent, 'PR #1400 · Inspect dependency bump');
  const bar2 = page.$('task-external-bar');
  assert.deepEqual(titles(bar2), ['PR', '检查', '优先级']);
  assert.match(collectText(bar2.children[0]), /#1400 进行中 chore\/deps/);

  // 3. Fallback when external is omitted on a PR-targeted task.request must still route to the PR, never to an issue
  const fallbackPrTask = {
    id: 't-fb-pr',
    repository_id: '101',
    full_name: 'agent-CI-Infra/bot',
    kind: 'task.request',
    status: 'queued',
    object_number: 1325,
    target: { type: 'pr', number: 1325 },
    summary: 'Queued revision',
  };
  page.run(`renderTaskAbout(${JSON.stringify(fallbackPrTask)}, {})`);
  const bar3 = page.$('task-external-bar');
  assert.deepEqual(titles(bar3), ['PR', '优先级']);
  const prLink3 = bar3.children[0].querySelector('a');
  assert.equal(prLink3.href, 'https://github.com/agent-CI-Infra/bot/pull/1325');

  // 4. Fallback when external is omitted on an Issue-targeted task.request keeps the issue link and says nothing about a PR
  const fallbackIssueTask = {
    id: 't-fb-issue',
    repository_id: '101',
    full_name: 'agent-CI-Infra/bot',
    kind: 'task.request',
    status: 'queued',
    object_number: 1237,
    target: { type: 'issue', number: 1237 },
    summary: 'Implement feature',
  };
  page.run(`renderTaskAbout(${JSON.stringify(fallbackIssueTask)}, {})`);
  const bar4 = page.$('task-external-bar');
  assert.deepEqual(titles(bar4), ['Issue', '优先级']);
  assert.match(collectText(bar4.children[0]), /#1237/);
  assert.equal(bar4.children[0].querySelector('a').href, 'https://github.com/agent-CI-Infra/bot/issues/1237');
});

test('workspace task list row and role board chip label classify task.request PRs accurately', () => {
  const page = loadConsoleShell();

  // Bot PR row: shows both root Issue #1237 and PR #1325
  const botPrRow = {
    id: 't-row-bot',
    kind: 'task.request',
    status: 'running',
    priority: 'P1',
    object_number: 1325,
    target: { type: 'pr', number: 1325 },
    summary: 'Revise bot PR',
    external: {
      issue: { number: 1237 },
      pull_request: { number: 1325, state: 'open', draft: false },
    },
    updated_at: '2026-11-24T09:00:00Z',
  };
  const elBot = page.run(`renderWorkbenchTaskRow(${JSON.stringify(botPrRow)})`);
  const botTags = elBot.querySelectorAll('.task-assoc-tag').map(n => n.textContent);
  assert.deepEqual(botTags, ['Issue #1237', 'PR #1325']);

  // Non-bot PR row (ext.issue is null): shows PR #1400 ONLY (never Issue #1400)
  const extPrRow = {
    id: 't-row-ext',
    kind: 'task.request',
    status: 'running',
    priority: 'P2',
    object_number: 1400,
    target: { type: 'pr', number: 1400 },
    summary: 'Review changes',
    external: {
      issue: null,
      pull_request: { number: 1400, state: 'open', draft: false },
    },
    updated_at: '2026-11-24T09:00:00Z',
  };
  const elExt = page.run(`renderWorkbenchTaskRow(${JSON.stringify(extPrRow)})`);
  const extTags = elExt.querySelectorAll('.task-assoc-tag').map(n => n.textContent);
  assert.deepEqual(extTags, ['PR #1400']);

  // Fallback without external on a PR task.request shows PR #1325 ONLY
  const fbRow = {
    id: 't-row-fb',
    kind: 'task.request',
    status: 'queued',
    priority: 'P2',
    object_number: 1325,
    target: { type: 'pr', number: 1325 },
    summary: 'Queued PR revision',
    updated_at: '2026-11-24T09:00:00Z',
  };
  const elFb = page.run(`renderWorkbenchTaskRow(${JSON.stringify(fbRow)})`);
  assert.deepEqual(elFb.querySelectorAll('.task-assoc-tag').map(n => n.textContent), ['PR #1325']);

  // Role board chip labels
  assert.equal(page.run(`roleTaskRefLabel({ task_id: 't1', kind: 'task.request', object_number: 1325, target: { type: 'pr', number: 1325 }, summary: 'Fix' })`), 'PR#1325');
  assert.equal(page.run(`roleTaskRefLabel({ task_id: 't2', kind: 'task.request', object_number: 1237, target: { type: 'issue', number: 1237 }, summary: 'PR #99 follow-up' })`), '#1237');
});

test('the five stages come from delivery_mainline and are left out without it; a skipped check never counts as passed (#608)', () => {
  const page = loadConsoleShell();
  const sha = 'b'.repeat(40);
  const mainline = {
    object_type: 'issue',
    number: 1237,
    bucket: 'needs_human',
    detail_url: '#/projects/101/delivery/issue/1237',
    stages: [
      { key: 'issue', title: 'Issue', state: 'done', label: '已打开' },
      { key: 'pr', title: 'PR', state: 'done', label: 'PR #1325 已开' },
      { key: 'gate', title: '门禁', state: 'failed', label: '必需检查 1 失败' },
      { key: 'review', title: '检视', state: 'waiting', label: '待人工检视' },
      { key: 'merge', title: '合入', state: 'waiting', label: '未合入' },
    ],
    headline: {
      now: 'PR #1325 必需检查失败',
      blocked_on: 'Gate / Merge 未通过',
      waiting_on: { actor: 'human', label: '等待你处理', since: '2026-12-10T09:00:00Z' },
    },
  };
  const task = {
    id: 't-ml-1',
    repository_id: '101',
    full_name: 'acme/app',
    kind: 'development.issue',
    status: 'running',
    object_number: 1237,
    summary: 'Implement incremental sync',
    external: {
      issue: { number: 1237, title: 'Incremental sync', state: 'open', url: 'https://github.com/acme/app/issues/1237' },
      pull_request: { number: 1325, title: 'feat: sync', state: 'open', draft: false, branch: 'bot/issue-1237', head_sha: sha, url: 'https://github.com/acme/app/pull/1325' },
      actions: {
        status: 'passed',
        head_sha: sha,
        total: 3,
        passed: 1,
        running: 0,
        failed: 1,
        checks: [
          { name: 'lint', status: 'completed', conclusion: 'success', details_url: 'https://ci.example/1' },
          { name: 'docs-only', status: 'completed', conclusion: 'skipped', details_url: 'https://ci.example/2' },
          { name: 'Gate / Merge', status: 'completed', conclusion: 'failure', details_url: 'https://ci.example/3' },
        ],
        url: 'https://github.com/acme/app/pull/1325/checks',
      },
    },
  };

  page.run(`ensureTaskDetailView(); renderTaskMainline(${JSON.stringify({ delivery_mainline: mainline, delivery_task_stage: 'pr' })})`);
  const mlBar = page.$('task-mainline-bar');
  assert.equal(mlBar.hidden, false);
  const mlText = collectText(mlBar);
  assert.match(mlText, /所属交付主线/);
  assert.match(mlText, /Issue #1237/);
  assert.match(mlText, /这个任务在做：开发与 PR/);
  assert.match(mlText, /PR #1325 必需检查失败/);
  assert.match(mlText, /卡点：Gate \/ Merge 未通过/);
  const mlLink = mlBar.querySelectorAll('a').find(a => a.dataset?.testid === 'task-mainline-link');
  assert.equal(mlLink.href, '#/projects/101/delivery/issue/1237');
  assert.equal(mlBar.querySelectorAll('.dm-stage-pill').length, 5);

  // The line says which stage the task itself works on, as the server names it.
  for (const [stage, words] of [['review', '检视'], ['issue', 'Issue'], ['gate', '检查'], ['merge', '合入']]) {
    page.run(`renderTaskMainline(${JSON.stringify({ delivery_mainline: mainline, delivery_task_stage: stage })})`);
    assert.ok(collectText(mlBar).includes('这个任务在做：' + words), words);
  }

  // needs_help has a caption of its own; the raw state is never shown.
  const needsHelpBadgeText = page.run(`state('needs_help').textContent`);
  assert.equal(needsHelpBadgeText, '需要人工介入');

  // What failed comes first; a skipped check says so and never carries the mark of a passed one.
  page.run(`renderTaskAbout(${JSON.stringify(task)}, {})`);
  const extBar = page.$('task-external-bar');
  const pills = extBar.querySelectorAll('.task-check-pill');
  assert.deepEqual(pills.map(pill => pill.textContent), ['Gate / Merge ✕', 'lint ✓', 'docs-only 跳过']);
  assert.deepEqual(pills.map(pill => pill.className.split(' ').at(-1)), ['check-pill-fail', 'check-pill-pass', 'check-pill-skipped']);

  // Standalone task with delivery_mainline = null hides #task-mainline-bar
  page.run('renderTaskMainline({ delivery_mainline: null })');
  assert.equal(mlBar.hidden, true);
});
