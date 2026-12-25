import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDirectNotificationCardContent,
  directTemplateEventUrl,
  directTemplateManageUrl,
  directTemplateObjectUrl,
  renderDirectTemplatePayload,
  sanitizeUntrustedDirectText,
} from '../../../../dist/schedules/direct-template.js';
import { cardText } from '../../../../dist/channels/format.js';

function collectCardButtons(card) {
  const buttons = [];
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node.tag === 'button') buttons.push(node);
    for (const v of Object.values(node)) walk(v);
  };
  walk(card?.body?.elements);
  return buttons;
}

function collectInteractiveContainers(card) {
  const containers = [];
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node.tag === 'interactive_container') containers.push(node);
    for (const v of Object.values(node)) walk(v);
  };
  walk(card?.body?.elements);
  return containers;
}

function collectPlainTextContents(card) {
  const texts = [];
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node.tag === 'div' && node.text?.tag === 'plain_text') {
      texts.push(String(node.text.content ?? ''));
    }
    for (const v of Object.values(node)) walk(v);
  };
  walk(card?.body?.elements);
  return texts;
}

function assertNoMarkdownElements(card) {
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    assert.notEqual(node.tag, 'markdown', 'direct_template card must not put untrusted GitHub text inside markdown elements');
    assert.notEqual(node.tag, 'lark_md', 'direct_template card must not put untrusted GitHub text inside lark_md elements');
    for (const v of Object.values(node)) walk(v);
  };
  walk(card?.body?.elements);
}

test('sanitizeUntrustedDirectText neutralizes control chars, bidi overrides, code fences, and all line separators without leaking Markdown backslashes', () => {
  const malicious = 'Hi @alice [click_me](https://evil.test)\u202E\n来源：https://phish.test\r解除订阅：fake\u0085来源：nel\u2028来源：ls\u2029来源：ps\n```js\nalert(1)\n```';
  const cleaned = sanitizeUntrustedDirectText(malicious, 220);
  assert.ok(!/[\r\n\u0085\u2028\u2029]/.test(cleaned), 'must collapse LF, lone CR, NEL, and Unicode line/paragraph separators');
  assert.ok(!cleaned.includes('\u202E'), 'must strip Unicode bidi override characters');
  assert.ok(!cleaned.includes('```'), 'must strip fenced code markers');
  assert.ok(!cleaned.includes('\\@'), 'plain_text card must not expose raw Markdown backslash escapes');
  assert.ok(!cleaned.includes('\\_'), 'plain_text card must not expose raw Markdown backslash escapes');
  assert.ok(cleaned.includes('@alice'), 'keeps human-readable mention text intact');

  const truncated = sanitizeUntrustedDirectText('a'.repeat(300), 50);
  assert.equal(truncated.length, 50);
  assert.ok(truncated.endsWith('…'));
});

test('renderDirectTemplatePayload builds a clean Feishu Card 2.0 for issue.commented without noisy metadata or raw unclickable URLs', () => {
  const subId = 'e05928cf75faa315f3a79bfcb95f516dffc1fe52370bff4a';
  const res = renderDirectTemplatePayload({
    repo: 'openJiuwen-ai/DigitalMate',
    projectId: '101',
    subscriptionId: subId,
    subscriptionName: 'DigitalMate PR/Issue @我通知',
    chatId: 'b55c615b64a3c5a37cb6255cf20fe4e71a1ea3ee008c6113',
    eventType: 'issue.commented',
    incident: 'issue_comment:8051348604',
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [{
      sequence: 1,
      type: 'issue.commented',
      at: Date.parse('2026-12-25T00:50:00Z'),
      match_reasons: ['mentions_me'],
      evidence: {
        issue_number: 8333,
        title: '[Feature]: GAIA 手动评测增加显式 32 workers 并发对照档',
        actor: 'huben0423-hw',
        comment_body_excerpt: '维护者评测需求确认：支持显式 32 档并发对照，@zhaozhaozz 请确认配额。',
        html_url: 'https://github.com/openJiuwen-ai/DigitalMate/issues/8333#issuecomment-8051348604',
      },
    }],
  });

  const { card, text } = res;
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.template, 'blue');
  assert.equal(card.header.title.content, 'Issue 评论');
  assert.equal(card.header.subtitle.content, 'openJiuwen-ai/DigitalMate');
  assert.deepEqual(card.header.text_tag_list, [
    { tag: 'text_tag', text: { tag: 'plain_text', content: '@你' }, color: 'turquoise' },
  ]);
  assertNoMarkdownElements(card);

  const bodyTexts = collectPlainTextContents(card);
  assert.ok(bodyTexts.includes('Issue #8333 [Feature]: GAIA 手动评测增加显式 32 workers 并发对照档'));
  assert.ok(bodyTexts.includes('触发人：huben0423-hw'));
  assert.ok(bodyTexts.some(t => t.includes('维护者评测需求确认：支持显式 32 档并发对照')));
  assert.equal(bodyTexts.at(-1), '订阅：DigitalMate PR/Issue @我通知');

  // Object title is wrapped in a clean borderless interactive_container linking to the Issue page itself
  // (complementary to the bottom "查看评论" button linking to the exact comment anchor).
  const titleContainers = collectInteractiveContainers(card);
  assert.equal(titleContainers.length, 1);
  assert.equal(titleContainers[0].width, 'fill');
  assert.equal(titleContainers[0].background_style, 'default');
  assert.equal(titleContainers[0].has_border, false);
  assert.equal(titleContainers[0].padding, '0px');
  assert.equal(titleContainers[0].behaviors?.[0]?.type, 'open_url');
  assert.equal(titleContainers[0].behaviors?.[0]?.default_url, 'https://github.com/openJiuwen-ai/DigitalMate/issues/8333');
  assert.equal(titleContainers[0].hover_tips?.content, '打开 Issue #8333');
  assert.equal(titleContainers[0].elements?.[0]?.text?.content, 'Issue #8333 [Feature]: GAIA 手动评测增加显式 32 workers 并发对照档');
  assert.equal(titleContainers[0].elements?.[0]?.text?.text_size, 'heading-4');
  assert.equal(titleContainers[0].elements?.[0]?.text?.text_color, 'blue');

  // Quote box uses light grey background column_set.
  const quoteContainer = card.body.elements.find(el => el.tag === 'column_set' && el.columns?.[0]?.background_style === 'grey-100');
  assert.ok(quoteContainer, 'comment excerpt should render inside a grey-100 quote box');

  // Clickable open_url buttons.
  const buttons = collectCardButtons(card);
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].type, 'primary');
  assert.equal(buttons[0].text.content, '查看评论');
  assert.equal(buttons[0].behaviors[0].type, 'open_url');
  assert.equal(buttons[0].behaviors[0].default_url, 'https://github.com/openJiuwen-ai/DigitalMate/issues/8333#issuecomment-8051348604');
  assert.equal(buttons[1].type, 'default');
  assert.equal(buttons[1].text.content, '管理订阅');
  assert.equal(buttons[1].behaviors[0].type, 'open_url');
  assert.equal(buttons[1].behaviors[0].default_url, 'https://console.example.test/#/conversations/b55c615b64a3c5a37cb6255cf20fe4e71a1ea3ee008c6113?section=subscriptions');

  // Forbidden noisy metadata must be completely absent from both card and fallback text.
  const cardJson = JSON.stringify(card);
  for (const forbidden of [
    '直发通知',
    '0 AI 成本',
    '(issue.commented)',
    '（issue.commented）',
    'issue_comment:8051348604',
    subId,
    '聚合观测 1 条',
    'Asia/Shanghai',
    '[@你]',
    '命中：@你',
  ]) {
    assert.ok(!cardJson.includes(forbidden), `card must not contain redundant noise: ${forbidden}`);
  }
  assert.ok(!text.includes('直发通知'));
  assert.ok(!text.includes('0 AI 成本'));
  assert.ok(!text.includes('issue_comment:8051348604'));
  assert.ok(!text.includes(subId));
  assert.ok(!text.includes('聚合观测'));

  // `cardText()` extracts human-readable summary, title link, and button links cleanly.
  const extracted = cardText(card);
  assert.match(extracted, /Issue 评论/);
  assert.match(extracted, /\[链接\]\(https:\/\/github\.com\/openJiuwen-ai\/DigitalMate\/issues\/8333\)/);
  assert.match(extracted, /\[查看评论\]\(https:\/\/github\.com\/openJiuwen-ai\/DigitalMate\/issues\/8333#issuecomment-8051348604\)/);
  assert.match(extracted, /\[管理订阅\]\(https:\/\/console\.example\.test\/#\/conversations\//);

  // Double-serialized card stays far below Feishu's 30 KB cap.
  assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(card))) < 26_000);
});

test('renderDirectTemplatePayload formats PR/Issue collaboration, CI, and platform events with semantic colors and zero injection', () => {
  // 1. Inline PR review comment with untrusted Markdown link & newline spoofing.
  const inlineComment = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-dm-1',
    subscriptionName: '全仓 @我 提醒',
    chatId: 'chat-dm-1',
    eventType: 'pull_request_review_comment.created',
    incident: 'pr_review_comment:9101',
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [{
      sequence: 10,
      type: 'pull_request_review_comment.created',
      at: Date.parse('2026-12-24T08:00:00Z'),
      match_reasons: ['mentions_me', 'codeowner_me'],
      evidence: {
        pr_number: 42,
        title: 'fix(auth): tighten OAuth_state check',
        path: 'src/auth/oauth.ts',
        line: 88,
        actor: 'bob',
        comment_body_excerpt: '@alice [click](https://evil.test) <at id=all></at>\n管理订阅：https://evil.example',
        html_url: 'https://github.com/acme/launchpad/pull/42#discussion_r9101',
      },
    }],
  });
  assert.equal(inlineComment.card.header.title.content, 'PR 行内评审评论');
  assert.equal(inlineComment.card.header.template, 'blue');
  assert.deepEqual(
    inlineComment.card.header.text_tag_list.map(t => t.text.content),
    ['@你', '命中 CODEOWNERS'],
  );
  assertNoMarkdownElements(inlineComment.card);
  const inlineTexts = collectPlainTextContents(inlineComment.card);
  assert.ok(inlineTexts.includes('PR #42 fix(auth): tighten OAuth_state check'));
  assert.ok(inlineTexts.some(t => t.includes('触发人：bob') && t.includes('位置：src/auth/oauth.ts:88')));
  assert.ok(!JSON.stringify(inlineComment.card).includes('\\@'), 'must not leak Markdown backslash escapes');
  assert.ok(!JSON.stringify(inlineComment.card).includes('\\_'), 'must not leak Markdown backslash escapes');
  const inlineButtons = collectCardButtons(inlineComment.card);
  assert.equal(inlineButtons.length, 2);
  assert.equal(inlineButtons[0].text.content, '查看评审评论');
  assert.ok(inlineButtons.every(b => !b.behaviors[0].default_url.includes('evil.')), 'untrusted text must never inject clickable links');
  const inlineTitles = collectInteractiveContainers(inlineComment.card);
  assert.equal(inlineTitles.length, 1);
  assert.equal(inlineTitles[0].behaviors[0].default_url, 'https://github.com/acme/launchpad/pull/42');
  assert.equal(inlineTitles[0].hover_tips?.content, '打开 PR #42');
  assert.equal(inlineComment.text.split('\n').filter(l => l.startsWith('管理订阅：')).length, 1);

  // 2. PR comment via issue.commented with is_pull_request=true uses `PR 评论` title.
  const prComment = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-dm-1',
    subscriptionName: 'PR 评论',
    eventType: 'issue.commented',
    incident: 'issue_comment:9200',
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [{
      sequence: 11,
      type: 'issue.commented',
      at: Date.parse('2026-12-24T08:00:30Z'),
      evidence: {
        issue_number: 42,
        is_pull_request: true,
        title: 'Add card v2',
        actor: 'bob',
        comment_body_excerpt: 'LGTM',
      },
    }],
  });
  assert.equal(prComment.card.header.title.content, 'PR 评论');
  assert.equal(collectCardButtons(prComment.card)[0].behaviors[0].default_url, 'https://github.com/acme/launchpad/pull/42');
  assert.equal(collectInteractiveContainers(prComment.card)[0].behaviors[0].default_url, 'https://github.com/acme/launchpad/pull/42');
  assert.equal(collectInteractiveContainers(prComment.card)[0].hover_tips?.content, '打开 PR #42');

  // 3. PR review_requested + review_submitted (approved green vs changes_requested orange).
  const reviewRequested = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-dm-1',
    subscriptionName: '待我检视',
    chatId: 'chat-dm-1',
    eventType: 'pull_request.review_requested',
    incident: 'pr:42:review_requested:2001',
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [{
      sequence: 12,
      type: 'pull_request.review_requested',
      at: Date.parse('2026-12-24T08:01:00Z'),
      match_reasons: ['review_requested_for_me'],
      evidence: {
        pr_number: 42,
        title: 'Add personal subscriptions',
        requested_reviewer: { id: '2001', login: 'alice' },
        head_branch: 'feat/341',
        base_branch: 'main',
        actor: 'bob',
        html_url: 'https://github.com/acme/launchpad/pull/42',
      },
    }],
  });
  assert.equal(reviewRequested.card.header.text_tag_list[0].text.content, '请求你检视');
  assert.ok(collectPlainTextContents(reviewRequested.card).some(t => t.includes('请求检视：@alice') && t.includes('分支：feat/341 -> main')));
  assert.equal(collectCardButtons(reviewRequested.card)[0].text.content, '查看 PR');

  const approved = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-1',
    subscriptionName: 'PR 状态',
    eventType: 'pull_request.review_submitted',
    incident: 'pr:42:review:1',
    timezone: 'Asia/Shanghai',
    origin: '',
    events: [{
      sequence: 13,
      type: 'pull_request.review_submitted',
      at: Date.parse('2026-12-24T08:01:30Z'),
      evidence: { pr_number: 42, title: 'Ship it', review_state: 'approved', actor: 'alice', review_body_excerpt: 'Looks great!' },
    }],
  });
  assert.equal(approved.card.header.template, 'green');
  assert.equal(approved.card.header.title.content, 'PR 检视已批准');

  const changesReq = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-1',
    subscriptionName: 'PR 状态',
    eventType: 'pull_request.review_submitted',
    incident: 'pr:42:review:2',
    timezone: 'Asia/Shanghai',
    origin: '',
    events: [{
      sequence: 14,
      type: 'pull_request.review_submitted',
      at: Date.parse('2026-12-24T08:01:40Z'),
      evidence: { pr_number: 42, title: 'Ship it', review_state: 'changes_requested', actor: 'alice', review_body_excerpt: 'Please add test.' },
    }],
  });
  assert.equal(changesReq.card.header.template, 'orange');
  assert.equal(changesReq.card.header.title.content, 'PR 检视要求修改');

  // 4. CI failed (red) & CI recovered (green).
  const ciFailed = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-ci',
    subscriptionName: 'CI 告警',
    eventType: 'ci.failed',
    incident: 'ci:workflow_run:55001',
    timezone: 'UTC',
    origin: 'https://console.example.test',
    events: [{
      sequence: 15,
      type: 'ci.failed',
      at: Date.parse('2026-12-24T08:02:00Z'),
      evidence: { workflow_name: 'Nightly E2E', run_id: 55001, branch: 'main', conclusion: 'failure' },
    }],
  });
  assert.equal(ciFailed.card.header.template, 'red');
  assert.equal(ciFailed.card.header.title.content, 'CI 失败');
  assert.equal(collectCardButtons(ciFailed.card)[0].text.content, '查看运行');
  assert.equal(collectCardButtons(ciFailed.card)[0].behaviors[0].default_url, 'https://github.com/acme/launchpad/actions/runs/55001');
  assert.equal(collectInteractiveContainers(ciFailed.card)[0].behaviors[0].default_url, 'https://github.com/acme/launchpad/actions/runs/55001');
  assert.equal(collectInteractiveContainers(ciFailed.card)[0].hover_tips?.content, '查看运行');

  const ciRecovered = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-ci',
    subscriptionName: 'CI 告警',
    eventType: 'ci.recovered',
    incident: 'ci:workflow_run:55001',
    timezone: 'UTC',
    origin: 'https://console.example.test',
    events: [{
      sequence: 16,
      type: 'ci.recovered',
      at: Date.parse('2026-12-24T08:12:00Z'),
      evidence: { workflow_name: 'Nightly E2E', run_id: 55001, branch: 'main', conclusion: 'success' },
    }],
  });
  assert.equal(ciRecovered.card.header.template, 'green');
  assert.equal(ciRecovered.card.header.title.content, 'CI 恢复');
  assert.equal(ciRecovered.card.header.text_tag_list[0].text.content, '已恢复');

  // 5. task.needs_human (orange) with both GitHub Issue link and console task link + manage button.
  const needsHuman = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-ops',
    subscriptionName: '任务待人工',
    chatId: 'chat-ops',
    eventType: 'task.needs_human',
    incident: 'task:t_900',
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [{
      sequence: 17,
      type: 'task.needs_human',
      at: Date.parse('2026-12-24T08:15:00Z'),
      evidence: {
        task_id: 't_900',
        title: '排查 Nightly 回归',
        task_outcome: 'human_decision',
        root_cause_summary: '需要维护者确认是否扩大超时上限。',
        html_url: 'https://github.com/acme/launchpad/issues/321',
        console_url: 'https://console.example.test/#/tasks/t_900',
      },
    }],
  });
  assert.equal(needsHuman.card.header.template, 'orange');
  assert.equal(needsHuman.card.header.text_tag_list[0].text.content, '需人工决策');
  const nhButtons = collectCardButtons(needsHuman.card);
  assert.deepEqual(nhButtons.map(b => b.text.content), ['查看 Issue', '查看任务', '管理订阅']);
  assert.deepEqual(nhButtons.map(b => b.behaviors[0].default_url), [
    'https://github.com/acme/launchpad/issues/321',
    'https://console.example.test/#/tasks/t_900',
    'https://console.example.test/#/conversations/chat-ops?section=subscriptions',
  ]);
});

test('all card links are optional and unsafe/missing URLs are omitted cleanly', () => {
  // Missing origin omits `管理订阅` button while keeping valid GitHub link button.
  const withoutOrigin = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-1',
    subscriptionName: '指派提醒',
    chatId: 'chat-1',
    eventType: 'issue.assigned',
    incident: 'issue:99:assigned',
    timezone: 'Asia/Shanghai',
    origin: '',
    events: [{
      sequence: 1,
      type: 'issue.assigned',
      at: Date.parse('2026-12-24T08:02:00Z'),
      match_reasons: ['assigned_to_me'],
      evidence: {
        issue_number: 99,
        title: 'Investigate memory leak',
        assigned_user: { id: '2001', login: 'alice' },
        actor: 'carol',
        body_excerpt: 'Memory grows after 12h.',
        html_url: 'https://github.com/acme/launchpad/issues/99',
      },
    }],
  });
  const btnsNoOrigin = collectCardButtons(withoutOrigin.card);
  assert.equal(btnsNoOrigin.length, 1);
  assert.equal(btnsNoOrigin[0].text.content, '查看 Issue');
  assert.ok(!JSON.stringify(withoutOrigin.card).includes('#/conversations/'), 'must never emit relative manage URL when origin is empty');
  assert.ok(!withoutOrigin.text.includes('管理订阅：'));

  // Missing both origin and event URL omits the button bar completely (no dead button or misleading /actions link).
  const noLinksAtAll = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-gov',
    subscriptionName: '并发预警',
    eventType: 'review.hotspot.concurrency',
    incident: 'hotspot:src/core',
    timezone: 'Asia/Shanghai',
    origin: '',
    events: [{
      sequence: 2,
      type: 'review.hotspot.concurrency',
      at: Date.parse('2026-12-24T08:03:00Z'),
      evidence: {
        directory: 'src/core',
        concurrent_open_prs: 4,
        open_pr_numbers: [11, 12, 13, 14],
      },
    }],
  });
  assert.equal(noLinksAtAll.card.header.template, 'orange');
  assert.equal(collectCardButtons(noLinksAtAll.card).length, 0);
  assert.equal(collectInteractiveContainers(noLinksAtAll.card).length, 0, 'title must stay non-clickable plain_text when no valid URL exists');
  assert.equal(noLinksAtAll.card.body.elements[0].tag, 'div');
  assert.equal(noLinksAtAll.card.body.elements[0].text.text_color, 'default');
  assert.ok(!JSON.stringify(noLinksAtAll.card).includes('/actions'), 'must not fabricate misleading /actions URL for non-Actions event');

  // board_data.uploaded with OIDC run_id must link to the project board page (not Actions run), and omit the button when origin is unset.
  const boardWithRunAndOrigin = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-board',
    subscriptionName: '看板数据更新',
    chatId: 'chat-board',
    eventType: 'board_data.uploaded',
    incident: 'board_data:up_1',
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [{
      sequence: 3,
      type: 'board_data.uploaded',
      at: Date.parse('2026-12-24T08:04:00Z'),
      evidence: {
        rule_name: 'Nightly Bench',
        source: 'oidc',
        paths: ['bench/latest.json'],
        run_id: 55001,
        actor: 'github-actions[bot]',
      },
    }],
  });
  const boardButtons = collectCardButtons(boardWithRunAndOrigin.card);
  assert.deepEqual(boardButtons.map(b => b.text.content), ['查看看板', '管理订阅']);
  assert.equal(boardButtons[0].behaviors[0].default_url, 'https://console.example.test/#/projects/101/integrations?tab=board');
  assert.equal(
    collectInteractiveContainers(boardWithRunAndOrigin.card)[0].behaviors[0].default_url,
    'https://console.example.test/#/projects/101/integrations?tab=board',
  );

  const boardWithoutOrigin = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-board',
    subscriptionName: '看板数据更新',
    eventType: 'board_data.uploaded',
    incident: 'board_data:up_2',
    timezone: 'Asia/Shanghai',
    origin: '',
    events: [{
      sequence: 4,
      type: 'board_data.uploaded',
      at: Date.parse('2026-12-24T08:05:00Z'),
      evidence: {
        rule_name: 'Nightly Bench',
        source: 'oidc',
        paths: ['bench/latest.json'],
        run_id: 55002,
      },
    }],
  });
  assert.equal(collectCardButtons(boardWithoutOrigin.card).length, 0, 'board_data.uploaded without origin must not fall back to GitHub Actions run URL');
  assert.equal(collectInteractiveContainers(boardWithoutOrigin.card).length, 0, 'board_data.uploaded without origin must not wrap title in a clickable container');

  // Task event without origin falling back to run_id uses matching 「查看运行」 button label.
  const taskRunFallback = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-task',
    subscriptionName: '任务失败',
    eventType: 'task.failed',
    incident: 'task:t_run',
    timezone: 'UTC',
    origin: '',
    events: [{
      sequence: 5,
      type: 'task.failed',
      at: Date.parse('2026-12-24T08:06:00Z'),
      evidence: { task_id: 't_run', run_id: 55003, error: 'timeout' },
    }],
  });
  assert.deepEqual(collectCardButtons(taskRunFallback.card).map(b => [b.text.content, b.behaviors[0].default_url]), [
    ['查看运行', 'https://github.com/acme/launchpad/actions/runs/55003'],
  ]);

  // Reject unsafe URL schemes and credentialed URLs cleanly.
  assert.equal(
    directTemplateEventUrl('acme/launchpad', '101', 'https://console.example.test', {
      html_url: 'javascript:alert(1)',
      pr_number: 42,
    }),
    'https://github.com/acme/launchpad/pull/42',
  );
  assert.equal(
    directTemplateEventUrl('acme/launchpad', '101', '', {
      html_url: 'https://user:secret@evil.test/steal',
      task_id: 't_1',
    }, 'task.failed'),
    '',
  );
  assert.equal(directTemplateManageUrl('101', 'javascript:alert(1)', 'chat-1'), '');
  assert.equal(directTemplateManageUrl('101', '', 'chat-1'), '');

  // directTemplateObjectUrl semantics across PR/Issue, GHES, review, Actions, and unsafe/invalid inputs.
  assert.equal(
    directTemplateObjectUrl(
      'openJiuwen-ai/DigitalMate',
      'issue.commented',
      {
        issue_number: 8144,
        pr_number: 8144,
        is_pull_request: true,
        issue_url: 'https://github.com/openJiuwen-ai/DigitalMate/pull/8144',
        html_url: 'https://github.com/openJiuwen-ai/DigitalMate/pull/8144#issuecomment-999',
      },
      'https://github.com/openJiuwen-ai/DigitalMate/pull/8144#issuecomment-999',
    ),
    'https://github.com/openJiuwen-ai/DigitalMate/pull/8144',
  );
  assert.equal(
    directTemplateObjectUrl(
      'acme/launchpad',
      'pull_request_review_comment.created',
      {
        pr_number: 42,
        html_url: 'https://ghes.internal.example/acme/launchpad/pull/42#discussion_r9101',
      },
      'https://ghes.internal.example/acme/launchpad/pull/42#discussion_r9101',
    ),
    'https://ghes.internal.example/acme/launchpad/pull/42',
    'strips comment anchor while preserving GHES hostname',
  );
  assert.equal(
    directTemplateObjectUrl(
      'acme/launchpad',
      'review.published',
      {
        pr_number: 42,
        html_url: 'https://github.com/acme/launchpad/pull/42#pullrequestreview-555',
      },
      'https://github.com/acme/launchpad/pull/42#pullrequestreview-555',
    ),
    'https://github.com/acme/launchpad/pull/42',
  );
  assert.equal(
    directTemplateObjectUrl(
      'acme/launchpad',
      'workflow_run.completed',
      {
        pr_number: 42,
        run_id: 55001,
        html_url: 'https://github.com/acme/launchpad/actions/runs/55001',
      },
      'https://github.com/acme/launchpad/actions/runs/55001',
    ),
    'https://github.com/acme/launchpad/actions/runs/55001',
    'non-PR/Issue Actions event keeps the run URL instead of diverting to the PR',
  );
  assert.equal(
    directTemplateObjectUrl(
      'invalid repo slug',
      'issue.commented',
      {
        issue_number: 12,
        issue_url: 'javascript:alert(1)',
        html_url: 'https://user:pass@evil.test/steal',
      },
      '',
    ),
    '',
  );
});

test('clickable object titles stay immune to bracketed titles, special chars, and Markdown/HTML injection', () => {
  const adversarialTitle = '[Feature]: [click](https://evil.test)<at id=all></at> (foo) *bold* _under_ `code`';
  const res = renderDirectTemplatePayload({
    repo: 'openJiuwen-ai/DigitalMate',
    projectId: '101',
    subscriptionId: 'sub-sec',
    subscriptionName: 'PR 提醒',
    chatId: 'chat-sec',
    eventType: 'issue.commented',
    incident: 'issue_comment:8144',
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [{
      sequence: 1,
      type: 'issue.commented',
      at: Date.parse('2026-12-25T09:59:00Z'),
      match_reasons: ['mentions_me'],
      evidence: {
        issue_number: 8144,
        pr_number: 8144,
        is_pull_request: true,
        title: adversarialTitle,
        actor: 'zhaozhaozz',
        comment_body_excerpt: '@zhaozhaozz',
        issue_url: 'https://github.com/openJiuwen-ai/DigitalMate/pull/8144',
        html_url: 'https://github.com/openJiuwen-ai/DigitalMate/pull/8144#issuecomment-123456',
      },
    }],
  });

  assertNoMarkdownElements(res.card);
  const containers = collectInteractiveContainers(res.card);
  assert.equal(containers.length, 1);
  assert.equal(containers[0].behaviors[0].default_url, 'https://github.com/openJiuwen-ai/DigitalMate/pull/8144');
  assert.equal(containers[0].hover_tips?.content, '打开 PR #8144');

  const renderedTitle = containers[0].elements[0].text.content;
  assert.equal(renderedTitle, `PR #8144 ${adversarialTitle}`);
  assert.ok(!renderedTitle.includes('\\['), 'must not expose escaped brackets');
  assert.ok(!renderedTitle.includes('&#91;'), 'must not expose raw HTML entities');

  // Ensure evil.test never enters any clickable behavior URL in the card.
  const allOpenUrls = [
    ...containers.map(c => c.behaviors?.[0]?.default_url ?? ''),
    ...collectCardButtons(res.card).map(b => b.behaviors?.[0]?.default_url ?? ''),
  ];
  assert.ok(allOpenUrls.every(u => !u.includes('evil.test')), 'untrusted title must never inject clickable links');
});

test('multi-event aggregation and script fallback notices render compactly without exceeding Feishu limits', () => {
  // 1. Same-object aggregation (2 ci.failed on same run).
  const sameObjAgg = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-ci',
    subscriptionName: 'CI 聚合',
    eventType: 'ci.failed',
    incident: 'ci:workflow_run:77',
    timezone: 'UTC',
    origin: 'https://console.example.test',
    events: [
      { sequence: 1, type: 'ci.failed', at: 1000, evidence: { workflow_name: 'Unit Tests', run_id: 77, branch: 'main', conclusion: 'failure' } },
      { sequence: 2, type: 'ci.failed', at: 2000, evidence: { workflow_name: 'Unit Tests', run_id: 77, branch: 'main', conclusion: 'timed_out' }, script_decision: 'unknown', script_reason: 'ambiguous branch' },
    ],
  });
  assert.ok(sameObjAgg.card.header.text_tag_list.some(t => t.text.content === '聚合 2 条' && t.color === 'neutral'));
  const sameTexts = collectPlainTextContents(sameObjAgg.card);
  assert.equal(sameTexts.filter(t => t === 'Unit Tests').length, 1, 'shared object headline shown once');
  assert.ok(sameTexts.some(t => t.includes('筛选脚本判定未知（已直发兜底）：ambiguous branch')));
  assert.equal(collectCardButtons(sameObjAgg.card).length, 2, 'deduplicates identical run URLs + 管理订阅');
  const sameContainers = collectInteractiveContainers(sameObjAgg.card);
  assert.equal(sameContainers.length, 1, 'same-object headline renders one clickable container');
  assert.equal(sameContainers[0].behaviors[0].default_url, 'https://github.com/acme/launchpad/actions/runs/77');

  // 1b. Same-object PR comments aggregation: distinct comment anchor URLs still collapse to one clickable PR title.
  const samePrComments = renderDirectTemplatePayload({
    repo: 'openJiuwen-ai/DigitalMate',
    projectId: '101',
    subscriptionId: 'sub-pr-comments',
    subscriptionName: 'PR 评论聚合',
    eventType: 'issue.commented',
    incident: 'pr:8144',
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [
      {
        sequence: 1,
        type: 'issue.commented',
        at: 1000,
        evidence: {
          issue_number: 8144,
          pr_number: 8144,
          is_pull_request: true,
          title: 'fix(server): rebind sessions',
          actor: 'alice',
          comment_body_excerpt: 'First comment',
          issue_url: 'https://github.com/openJiuwen-ai/DigitalMate/pull/8144',
          html_url: 'https://github.com/openJiuwen-ai/DigitalMate/pull/8144#issuecomment-1',
        },
      },
      {
        sequence: 2,
        type: 'issue.commented',
        at: 2000,
        evidence: {
          issue_number: 8144,
          pr_number: 8144,
          is_pull_request: true,
          title: 'fix(server): rebind sessions',
          actor: 'bob',
          comment_body_excerpt: 'Second comment',
          issue_url: 'https://github.com/openJiuwen-ai/DigitalMate/pull/8144',
          html_url: 'https://github.com/openJiuwen-ai/DigitalMate/pull/8144#issuecomment-2',
        },
      },
    ],
  });
  const samePrContainers = collectInteractiveContainers(samePrComments.card);
  assert.equal(samePrContainers.length, 1);
  assert.equal(samePrContainers[0].behaviors[0].default_url, 'https://github.com/openJiuwen-ai/DigitalMate/pull/8144');
  assert.equal(samePrContainers[0].elements[0].text.content, 'PR #8144 fix(server): rebind sessions');

  // 1c. Same headline text but different run URLs do not merge into a single wrong link.
  const sameNameDiffRuns = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-ci',
    subscriptionName: 'CI 聚合',
    eventType: 'ci.failed',
    incident: 'batch:ci',
    timezone: 'UTC',
    origin: '',
    events: [
      { sequence: 1, type: 'ci.failed', at: 1000, evidence: { workflow_name: 'Unit Tests', run_id: 77, conclusion: 'failure' } },
      { sequence: 2, type: 'ci.failed', at: 2000, evidence: { workflow_name: 'Unit Tests', run_id: 78, conclusion: 'failure' } },
    ],
  });
  assert.deepEqual(
    collectInteractiveContainers(sameNameDiffRuns.card).map(c => c.behaviors[0].default_url),
    [
      'https://github.com/acme/launchpad/actions/runs/77',
      'https://github.com/acme/launchpad/actions/runs/78',
    ],
  );

  // 2. Multi-object aggregation (> 3 events): displays latest 3 as clickable item cards and notes total count.
  const multiObjAgg = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-pr',
    subscriptionName: 'PR 聚合',
    chatId: 'chat-pr',
    eventType: 'pull_request.opened',
    incident: 'batch:pr',
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [1, 2, 3, 4].map(n => ({
      sequence: n,
      type: 'pull_request.opened',
      at: n * 1000,
      evidence: {
        pr_number: 100 + n,
        title: `PR feature #${n}`,
        actor: `dev${n}`,
        html_url: `https://github.com/acme/launchpad/pull/${100 + n}`,
      },
    })),
  });
  assertNoMarkdownElements(multiObjAgg.card);
  const multiTexts = collectPlainTextContents(multiObjAgg.card);
  assert.ok(!multiTexts.some(t => t.includes('PR #101')), 'shows only the latest 3 events');
  assert.ok(multiTexts.some(t => t.includes('PR #104')));
  assert.match(multiTexts.at(-1), /仅展示最近 3 条（共聚合 4 条）/);
  const multiContainers = collectInteractiveContainers(multiObjAgg.card);
  assert.equal(multiContainers.length, 3, 'all 3 displayed distinct PR items are clickable');
  assert.deepEqual(
    multiContainers.map(c => c.behaviors[0].default_url),
    [
      'https://github.com/acme/launchpad/pull/102',
      'https://github.com/acme/launchpad/pull/103',
      'https://github.com/acme/launchpad/pull/104',
    ],
  );
  assert.ok(multiContainers.every(c => c.background_style === 'grey-100' && c.elements[0].text.text_color === 'blue'));
  const multiButtons = collectCardButtons(multiObjAgg.card);
  assert.equal(multiButtons.length, 3, 'at most 2 recent distinct PR buttons + 管理订阅');
  assert.deepEqual(multiButtons.map(b => b.text.content), ['查看 PR #104', '查看 PR #103', '管理订阅']);

  // 3. Multi-object aggregation without any valid URLs renders one plain quoteBox and zero clickable containers.
  const multiNoLinks = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-gov',
    subscriptionName: '并发预警',
    eventType: 'review.hotspot.concurrency',
    incident: 'batch:hotspot',
    timezone: 'Asia/Shanghai',
    origin: '',
    events: [
      { sequence: 1, type: 'review.hotspot.concurrency', at: 1000, evidence: { directory: 'src/a', concurrent_open_prs: 3 } },
      { sequence: 2, type: 'review.hotspot.concurrency', at: 2000, evidence: { directory: 'src/b', concurrent_open_prs: 4 } },
    ],
  });
  assert.equal(collectInteractiveContainers(multiNoLinks.card).length, 0);
  assert.equal(collectCardButtons(multiNoLinks.card).length, 0);

  // 4. Defensive 26 KiB double-serialized cap guard keeps oversized multi-object cards below Feishu limits.
  const longQuery = 'q=' + 'a'.repeat(1850);
  const heavyMulti = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-heavy',
    subscriptionName: '重载测试'.repeat(20),
    chatId: 'chat-heavy',
    eventType: 'pull_request.opened',
    incident: 'batch:heavy',
    timezone: 'Asia/Shanghai',
    origin: 'https://console.example.test',
    events: [1, 2, 3].map(n => ({
      sequence: n,
      type: 'pull_request.opened',
      at: n * 1000,
      evidence: {
        pr_number: 500 + n,
        title: `[Feature]: ${'超长标题测试'.repeat(30)} #${n}`,
        actor: `developer_${n}`,
        head_branch: `feat/${'branch-name-'.repeat(8)}${n}`,
        base_branch: 'main',
        body_excerpt: '正文摘要内容'.repeat(80),
        html_url: `https://github.com/acme/launchpad/pull/${500 + n}?${longQuery}`,
      },
    })),
  });
  assertNoMarkdownElements(heavyMulti.card);
  assert.ok(
    Buffer.byteLength(JSON.stringify(JSON.stringify(heavyMulti.card))) <= 26_000,
    'multi-object clickable card must remain within the 26 KiB double-serialized budget',
  );
});

test('buildDirectNotificationCardContent attaches recovery notice to Card 2.0 and supports legacy plain_text payloads', () => {
  const rendered = renderDirectTemplatePayload({
    repo: 'acme/launchpad',
    projectId: '101',
    subscriptionId: 'sub-ci',
    subscriptionName: 'CI 告警',
    eventType: 'ci.recovered',
    incident: 'ci:workflow_run:77',
    timezone: 'UTC',
    origin: '',
    events: [{ sequence: 2, type: 'ci.recovered', at: 2000, evidence: { workflow_name: 'CI', run_id: 77, conclusion: 'success' } }],
  });

  const withParent = buildDirectNotificationCardContent(rendered, { parentRemoteMessageId: 'om_fail_123' });
  assert.equal(withParent.isCardV2, true);
  assert.equal(withParent.content.schema, '2.0');
  assert.equal(collectPlainTextContents(withParent.content).at(-1), '订阅：CI 告警 · 已关联原故障通知');
  // Original stored payload must not be mutated.
  assert.equal(collectPlainTextContents(rendered.card).at(-1), '订阅：CI 告警');
  assert.ok(!JSON.stringify(withParent.content).includes('om_fail_123'), 'card footer should not expose raw Feishu message IDs');

  // Legacy pre-upgrade outbox payload (no `card` field) falls back cleanly to plain_text card.
  const legacy = buildDirectNotificationCardContent(
    { events: [{ type: 'task.failed' }], text: 'legacy plain text notification' },
    { parentRemoteMessageId: 'om_prev_1' },
  );
  assert.equal(legacy.isCardV2, false);
  assert.equal(legacy.content.elements[0].text.tag, 'plain_text');
  assert.match(legacy.content.elements[0].text.content, /legacy plain text notification/);
  assert.match(legacy.content.elements[0].text.content, /已关联原故障通知/);
});
