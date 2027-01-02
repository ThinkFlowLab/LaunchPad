import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  channelFixture,
  privateChat,
  boundGroup,
  scriptedModel,
  repositoryAssistant,
  until,
  bindFixture,
  envelope,
  inGroup,
  post,
  finished,
} from '../../../fixtures/channel-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { replyChatCompletion } from '../../../fixtures/openai-sse.mjs';
import { channelAll, channelGet } from '../../../../dist/channels/repo.js';
import { HttpError } from '../../../../dist/core/security.js';
import {
  closeEventFilterSandbox,
  fromChannelEventItem,
  validateEventEnvelope,
} from '../../../../dist/events/index.js';
import {
  emitBoardDataUploadedChannelEvent,
  emitReviewPublishedChannelEvent,
  emitTaskChannelEvents,
  ingestWebhookChannelEvent,
  processPendingTaskChannelEvents,
} from '../../../../dist/channels/event-ingest.js';
import { recordWorkflowRunMetadata } from '../../../../dist/triggers/storage.js';
import { recordBotWorkflowDispatch } from '../../../../dist/tasks/workflow-dispatch.js';
import { insertTask, updateTask } from '../../../../dist/tasks/repo/tasks.js';
import { storedInput } from '../../../../dist/storage/payloads.js';
import { removeProjectRecords } from '../../../../dist/projects/removal.js';

after(async () => {
  await closeEventFilterSandbox();
});

const deliveries = async (f, subId) =>
  channelAll(f.h.store, 'SELECT * FROM channel_event_deliveries WHERE subscription_id=? ORDER BY created_at, seq', subId);

const settledDelivery = (f, subId, predicate = d => d && !['pending', 'running'].includes(d.state)) =>
  until(async () => (await deliveries(f, subId)).at(-1), predicate);

const cards = (f, chat) => f.wire.sent.filter(s => s.receive_id === chat.chat_id).map(s => JSON.stringify(s.content));
const offeredTools = f => (f.requests.at(-1).tools ?? []).map(tool => tool.function.name);

test('group conversation_subscriptions (scheme B): @bot configures L3 task.needs_human + workflow_run.completed and wakes strict read-only assistant', async t => {
  const f = await channelFixture(t);
  await seed(f.h.store, "UPDATE policies SET capability_ceiling='develop', development_enabled=1 WHERE repository_id='101'");
  await repositoryAssistant(f, {
    github_write: 'develop',
    github_issues: 'read',
    github_pull_requests: 'read',
    github_contents: 'read',
    github_actions: 'read',
    project_tasks: 'write',
    delegation: 'allow',
  });
  const group = await boundGroup(f, ['101']);

  // 1. Any group member via @bot manages subscriptions for this group, locked strictly to bound scope ['101'].
  scriptedModel(f, [
    ['platform_call', {
      action: 'call',
      endpoint: 'feishu/subscriptions',
      arguments: {
        action: 'create',
        name: 'DigitalMate L3 失败排查',
        prompt: '总结失败的 L3 用例根因，并附上已建 Issue 链接。',
        projects: ['agent-test-zone/admin-fixture-101'],
        events: ['task.needs_human'],
        filters: { task_sources: ['actions.run_failed'], workflow_run_name: 'L3 UI E2E*' },
      },
    }],
    // Out-of-scope repository must be refused even by a group member via @bot.
    ['platform_call', {
      action: 'call',
      endpoint: 'feishu/subscriptions',
      arguments: {
        action: 'create',
        name: '越权订阅',
        prompt: 'test',
        projects: ['agent-test-zone/admin-fixture-102'],
        events: ['issue.opened'],
      },
    }],
    done => `已创建订阅 ${done[0].subscription.id}，越权结果：${done[1].error}`,
  ]);
  const msg = await finished(f.h, (await post(f.h, f.id, inGroup(group.chat_id, '@bot 帮我订阅 L3 UI E2E 失败提报人工处理事件'))).value.operation_id);
  assert.equal(msg.state, 'completed', msg.error);
  const replyCard = await until(() => cards(f, group).find(c => c.includes('越权结果：channel_event_project_out_of_scope')));
  assert.ok(replyCard);

  const subRow = await channelGet(f.h.store, "SELECT * FROM channel_event_subscriptions WHERE chat_id=? AND state='active'", group.id);
  assert.ok(subRow);
  assert.equal(subRow.kind, 'group');
  assert.equal(subRow.write_policy, 'read_only');
  assert.ok(!String(subRow.prompt).includes('根因'), 'subscription prompt is sealed at rest');

  // 2. Seed workflow_run_metadata with dynamic display_title ("L3 UI E2E - Checkout") and trigger an actions.run_failed task
  //    that finishes after filing a GitHub Issue (no PR opened -> emits task.needs_human via PG trigger).
  const runId = 90001;
  await recordWorkflowRunMetadata(f.h.store, '101', 'workflow_run', {
    action: 'completed',
    workflow: { name: 'E2E Runner', path: '.github/workflows/e2e.yml' },
    workflow_run: {
      id: runId,
      name: 'E2E Runner',
      display_title: 'L3 UI E2E - Checkout',
      event: 'schedule',
      head_branch: 'main',
    },
  });

  const taskId = 'task-l3-fail-001';
  const nowIso = new Date().toISOString();
  await insertTask(f.h.store, {
    id: taskId,
    repository_id: '101',
    kind: 'task.request',
    status: 'queued',
    summary: 'Actions 失败分析 run 90001 / attempt 1',
    input: await storedInput(f.h.store, {
      run_id: runId,
      actions_failure: { attempt: 1, head_sha: 'a'.repeat(40), workflow: 'E2E Runner' },
      contract: { goal: '分析 L3 失败', source: { type: 'dispatch' }, endpoint: 'report' },
    }, '101'),
    created_at: nowIso,
    updated_at: nowIso,
  });

  // Update task to completed with root cause summary and filed Issue link -> triggers channel_event_tasks_on_change.
  let capturedSystem = '';
  let capturedPrompt = '';
  let capturedTools = [];
  scriptedModel(f, [
    (done, context) => {
      capturedSystem = f.requests.at(-1).messages[0].content;
      capturedPrompt = typeof context.request === 'string' ? context.request : JSON.stringify(context);
      capturedTools = offeredTools(f);
      // Inspect authorized endpoints via platform_call list in strict read-only mode.
      return ['platform_call', { action: 'list' }];
    },
    () => {
      // Attempting a write endpoint through platform_call inside a read-only subscription turn must be refused with tool_not_allowed.
      return ['platform_call', { action: 'call', endpoint: 'github/write', arguments: { repository: 'agent-test-zone/admin-fixture-101', method: 'POST', path: '/issues', body: { title: 'Injected' } } }];
    },
    () => {
      // Legacy standalone write tool name is also refused with tool_not_allowed.
      return ['github_write', { repository: 'agent-test-zone/admin-fixture-101', method: 'POST', path: '/issues', body: { title: 'Injected' } }];
    },
    done => {
      const listed = (done[0].endpoints ?? []).map(entry => entry.endpoint);
      assert.ok(!listed.includes('github/write'), 'read-only platform_call list must hide github/write');
      assert.ok(!listed.includes('tasks/create'), 'read-only platform_call list must hide tasks/create');
      assert.ok(!listed.includes('feishu/subscriptions'), 'read-only platform_call list must hide feishu/subscriptions');
      assert.ok(!listed.includes('feishu/send_message'), 'read-only platform_call list must hide feishu/send_message');
      assert.ok(listed.includes('feishu/card'), 'read-only platform_call list keeps feishu/card');
      assert.equal(done[1].error, 'tool_not_allowed');
      assert.equal(done[2].error, 'tool_not_allowed');
      return '检测到 L3 UI E2E - Checkout 失败，根因：结算页超时。已提 Issue：https://github.com/agent-test-zone/admin-fixture-101/issues/88';
    },
  ]);

  await updateTask(f.h.store, taskId, {
    status: 'completed',
    result: JSON.stringify({
      summary: '结算页按钮超时失败，已提报人工跟进 Issue。',
      issue_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/88',
      issue_number: 88,
    }),
    updated_at: new Date().toISOString(),
  });

  await f.service.eventSubscriptions.tick();
  const del = await settledDelivery(f, subRow.id);
  assert.equal(del.state, 'delivered', del.error);
  await f.service.tick();

  // Verify strict read-only isolation: NO write/command/schedule/subscription/web/stage tools exposed.
  for (const forbidden of [
    'github_write', 'create_project_task', 'manage_project_task', 'management_command',
    'conversation_schedules', 'conversation_subscriptions', 'send_message',
    'write_file', 'delete_file', 'run_command', 'checkout_repository', 'web_search', 'web_read', 'submit_feedback',
  ]) {
    assert.ok(!capturedTools.includes(forbidden), `read-only subscription turn must not expose ${forbidden}`);
  }
  assert.ok(capturedTools.includes('list_projects') && capturedTools.includes('github_read') && capturedTools.includes('stay_silent') && capturedTools.includes('platform_call'));
  assert.match(capturedSystem, /STRICT READ-ONLY MODE \(write_policy="read_only"\)/);
  assert.match(capturedPrompt, /untrusted_event_data/);
  assert.match(capturedPrompt, /L3 UI E2E - Checkout/);
  assert.match(capturedPrompt, /issues\/88/);

  const notice = await until(async () => {
    await f.service.tick();
    return cards(f, group).find(c => c.includes('事件订阅「DigitalMate L3 失败排查」') && c.includes('issues/88'));
  }, Boolean, 15000);
  assert.ok(notice);
  const groupOutbox = await until(
    async () => channelGet(f.h.store, 'SELECT state, last_error FROM channel_outbox WHERE id=?', del.outbox_id),
    r => r && r.state !== 'queued' && r.state !== 'sending',
    15000,
  );
  assert.equal(groupOutbox?.state, 'sent', `group event subscription outbox must settle as sent: ${groupOutbox?.last_error}`);

  // 3. workflow_run.completed with dynamic display_title, schedule_guard_fallback, and exclude_bot_dispatched.
  const wfCreated = await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: 'L3 Workflow 完成监控',
    prompt: '收到失败运行后给出链接，无异常则静默。',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['workflow_run.completed'],
    filters: {
      workflow_run_name: 'L3 UI E2E*',
      conclusions: ['failure'],
      trigger_events: ['schedule'],
      exclude_bot_dispatched: true,
    },
  });
  assert.equal(wfCreated.status, 201, JSON.stringify(wfCreated.value));
  const wfSub = wfCreated.value.subscription;

  // 3a. Bot-dispatched run must be excluded by exclude_bot_dispatched=true.
  await recordBotWorkflowDispatch(f.h.store, {
    repositoryId: '101',
    taskId: 'task-bot-rerun',
    source: 'task',
    dispatchKey: 'rerun-1',
    workflow: '.github/workflows/e2e.yml',
    ref: 'main',
    state: 'sent',
    runId: 90100,
    dispatchedAtMs: Date.now(),
  });
  await ingestWebhookChannelEvent(f.h.store, '101', 'workflow_run', {
    action: 'completed',
    workflow: { name: 'E2E Runner', path: '.github/workflows/e2e.yml' },
    workflow_run: {
      id: 90100,
      run_attempt: 1,
      name: 'E2E Runner',
      display_title: 'L3 UI E2E - Bot Rerun',
      event: 'schedule',
      head_branch: 'main',
      conclusion: 'failure',
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/actions/runs/90100',
    },
  }, 'deliv-90100');

  // 3b. Actions Schedule Guard fallback run (workflow_dispatch) MUST match trigger_events=['schedule'] and NOT be excluded!
  await seed(
    f.h.store,
    `INSERT INTO actions_schedule_guard_dispatches
      (id, repository_id, workflow_path, workflow_basename, default_branch, cycle_key, cycle_at_ms, next_cycle_at_ms,
       grace_minutes, state, dispatch_run_id, dispatched_at_ms, created_at, updated_at)
     VALUES ('sgd-1', '101', '.github/workflows/e2e.yml', 'e2e.yml', 'main', '2026-12-19T00:00Z', ?, ?, 15, 'dispatched', 90101, ?, ?, ?)`,
    Date.now() - 60_000, Date.now() + 3_540_000, Date.now() - 30_000, nowIso, nowIso,
  );
  await ingestWebhookChannelEvent(f.h.store, '101', 'workflow_run', {
    action: 'completed',
    workflow: { name: 'E2E Runner', path: '.github/workflows/e2e.yml' },
    workflow_run: {
      id: 90101,
      run_attempt: 1,
      name: 'E2E Runner',
      display_title: 'L3 UI E2E - Nightly Fallback',
      event: 'workflow_dispatch',
      head_branch: 'main',
      conclusion: 'failure',
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/actions/runs/90101',
    },
  }, 'deliv-90101');

  // Test stay_silent inside subscription turn (assistant chooses not to interrupt).
  const beforeQuiet = cards(f, group).length;
  scriptedModel(f, [['stay_silent', { reason: '已知偶发抖动，本次静默' }]]);
  await f.service.eventSubscriptions.tick();
  const wfDel = await settledDelivery(f, wfSub.id);
  assert.equal(wfDel.state, 'silent', wfDel.error);
  assert.equal(wfDel.dedup_key, 'workflow_run:90101:1');
  assert.equal((await deliveries(f, wfSub.id)).length, 1, 'bot-dispatched run 90100 must not be enqueued');
  await f.service.tick();
  assert.equal(cards(f, group).length, beforeQuiet, 'stay_silent sends no message to Feishu');
});

test('personal subscriptions, read-only DM turn, 7-day preview_dry_run, and group delegation via conversation_subscriptions', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const dm = await privateChat(f);
  const group = await boundGroup(f, ['101']);

  // Seed recent history events (PR with path_patterns, review.published, board_data.uploaded) for dry-run and delivery.
  await ingestWebhookChannelEvent(f.h.store, '101', 'pull_request', {
    action: 'opened',
    pull_request: {
      number: 42,
      title: 'Refactor auth session guard',
      body: 'Fixes token expiry edge case.',
      state: 'open',
      draft: false,
      labels: [{ name: 'security' }],
      user: { login: 'alice' },
      base: { ref: 'main' },
      head: { ref: 'fix/auth', sha: 'b'.repeat(40) },
      files: [{ filename: 'src/auth/session.ts' }],
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/pull/42',
    },
  }, 'deliv-pr-42');
  await emitReviewPublishedChannelEvent(f.h.store, {
    repositoryId: '101',
    taskId: 'task-rev-1',
    targetType: 'pr',
    targetNumber: 42,
    title: 'Refactor auth session guard',
    verdict: 'must_fix',
    findingsCount: 2,
    actionableFindingsCount: 1,
    requiresHumanDecision: false,
    summary: 'Found one race condition.',
    changedFiles: ['src/auth/session.ts'],
    htmlUrl: 'https://github.com/agent-test-zone/admin-fixture-101/pull/42#issuecomment-1',
  });
  await emitBoardDataUploadedChannelEvent(f.h.store, {
    repository_id: '101',
    upload_id: 'up-001',
    source: 'oidc',
    rule_id: 'rule-l3',
    rule_name: 'L3 Metrics',
    paths: ['reports/l3/latest.json'],
    total_bytes: 512,
    sha256: 'c'.repeat(64),
  });

  // In Feishu DM: preview_dry_run, create personal subscription, list manageable groups, and create a group subscription.
  scriptedModel(f, [
    ['conversation_subscriptions', {
      action: 'preview_dry_run',
      projects: ['agent-test-zone/admin-fixture-101'],
      events: ['pull_request.opened', 'review.published', 'board_data.uploaded'],
      filters: { path_patterns: ['src/auth/**', 'reports/l3/**'] },
    }],
    ['conversation_subscriptions', {
      action: 'create',
      name: '安全与 L3 关注',
      prompt: '简要汇报安全相关 PR 或 L3 数据上传。',
      projects: ['agent-test-zone/admin-fixture-101'],
      events: ['issue.opened'],
      filters: { labels_any: ['security'], keywords_any: ['token'] },
    }],
    ['conversation_subscriptions', { action: 'groups' }],
    done => ['conversation_subscriptions', {
      action: 'create',
      group_id: done[2].groups[0].group_id,
      name: '代管群订阅',
      prompt: '发版时同步群内。',
      projects: ['agent-test-zone/admin-fixture-101'],
      events: ['release.published'],
    }],
    done => `dry_run=${done[0].stage1_matched}, personal=${done[1].subscription.id}, group_sub=${done[3].subscription.id}`,
  ]);

  const row = await finished(f.h, (await post(f.h, f.id, envelope('帮我试跑并建个私聊订阅，顺便给群也建一个发版订阅'))).value.operation_id);
  assert.equal(row.state, 'completed', row.error);
  const replyText = await until(() => cards(f, dm).find(c => c.includes('dry_run=3')));
  assert.ok(replyText);

  const personalSub = await channelGet(f.h.store, "SELECT * FROM channel_event_subscriptions WHERE chat_id=? AND kind='personal'", dm.id);
  const groupSub = await channelGet(f.h.store, "SELECT * FROM channel_event_subscriptions WHERE chat_id=? AND kind='group'", group.id);
  assert.ok(personalSub && groupSub);

  // Another member without access to project 102 cannot subscribe to 102 or read admin's DM subscriptions.
  const member = await f.member('sub-member', { repository_ids: ['101'] });
  await bindFixture(f.h, f.id, member.id, 'ou_sub_member');
  assert.equal((await member.client('/api/channels/chats/' + dm.id + '/event-subscriptions')).value.error, 'channel_event_subscription_forbidden');

  // Trigger personal subscription with a matching issue.opened event and verify strict read-only DM turn.
  let dmTools = [];
  let dmSource = null;
  scriptedModel(f, [
    (done, context) => {
      dmTools = offeredTools(f);
      dmSource = context.message_source;
      return '关注提醒：新开安全 Issue #77（token 失效），链接：https://github.com/agent-test-zone/admin-fixture-101/issues/77';
    },
  ]);

  // First advance cursor past pre-existing events, then emit the new matching issue.
  await f.service.eventSubscriptions.fanOut();
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: {
      number: 77,
      title: 'Token rotation race condition',
      body: 'Details...',
      state: 'open',
      labels: [{ name: 'security' }],
      user: { login: 'bob' },
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/77',
    },
  }, 'deliv-issue-77');

  await f.service.eventSubscriptions.tick();
  const dmDel = await settledDelivery(f, personalSub.id);
  assert.equal(dmDel.state, 'delivered', dmDel.error);
  await f.service.tick();

  for (const forbidden of [
    'github_write', 'management_command', 'conversation_schedules', 'group_schedules',
    'conversation_subscriptions', 'send_message', 'start_repository', 'run_command', 'write_file',
  ]) {
    assert.ok(!dmTools.includes(forbidden), `read-only DM turn must not expose ${forbidden}`);
  }
  assert.ok(dmTools.includes('management_query') && dmTools.includes('github_read') && dmTools.includes('stay_silent'));
  assert.equal(dmSource?.kind, 'event_subscription');
  assert.equal(dmSource?.subscription_name, '安全与 L3 关注');
  await until(async () => {
    await f.service.tick();
    return cards(f, dm).find(c => c.includes('事件订阅「安全与 L3 关注」') && c.includes('issues/77'));
  }, Boolean, 15000);
  const dmOutbox = await until(
    async () => channelGet(f.h.store, 'SELECT state, last_error FROM channel_outbox WHERE id=?', dmDel.outbox_id),
    r => r && r.state !== 'queued' && r.state !== 'sending',
    15000,
  );
  assert.equal(dmOutbox?.state, 'sent', `personal event subscription outbox must settle as sent: ${dmOutbox?.last_error}`);
});

test('dedup, aggregation batching, quiet defer/drop, daily quota, authority revocation auto-pause, and maintainer failure alert (no direct template fallback)', async t => {
  let now = Date.parse('2026-12-19T02:00:00Z'); // 10:00 Asia/Shanghai (daytime)
  const f = await channelFixture(t, { channels: { clock: () => now } });
  await repositoryAssistant(f);
  const dm = await privateChat(f); // Maintainer DM for failure alert
  const group = await boundGroup(f, ['101']);

  // Create group subscription with 5-min aggregation window, 23:00-08:00 quiet defer, and daily quota = 1.
  const created = await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: '聚合与配额测试',
    prompt: '合并汇报批次中的所有 Issue。',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    timezone: 'Asia/Shanghai',
    aggregate_ms: 300_000,
    quiet_start: '23:00',
    quiet_end: '08:00',
    quiet_policy: 'defer',
    max_triggers_per_day: 1,
  });
  assert.equal(created.status, 201);
  const sub = created.value.subscription;

  // Emit 2 distinct issues + 1 duplicate delivery of issue #1 within the 5-min aggregation window.
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 1, title: 'Bug 1', state: 'open', labels: [], user: { login: 'u1' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/1' },
  }, 'deliv-1', { now });
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 1, title: 'Bug 1 duplicate', state: 'open', labels: [], user: { login: 'u1' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/1' },
  }, 'deliv-1-dup', { now: now + 10_000 });
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 2, title: 'Bug 2', state: 'open', labels: [], user: { login: 'u2' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/2' },
  }, 'deliv-2', { now: now + 30_000 });

  // Before aggregation window expires: fanOut enqueues 2 deduplicated pending rows, zero assistant wakes yet.
  await f.service.eventSubscriptions.tick();
  const pendingRows = await deliveries(f, sub.id);
  assert.equal(pendingRows.length, 2, 'duplicate issue #1 must be deduplicated');
  assert.ok(pendingRows.every(r => r.state === 'pending'));

  // Advance clock past aggregation window -> BOTH events merge into ONE read-only assistant turn (batch_size: 2).
  now += 305_000;
  let batchPrompt = '';
  scriptedModel(f, [
    (done, context) => {
      batchPrompt = typeof context.request === 'string' ? context.request : JSON.stringify(context);
      return '本批次共收到 2 条新 Issue（#1、#2）。';
    },
  ]);
  await f.service.eventSubscriptions.tick();
  await until(async () => (await deliveries(f, sub.id)).every(r => r.state === 'delivered'), Boolean, 15000);
  await f.service.eventSubscriptions.drain();
  await until(async () => {
    await f.service.tick();
    return cards(f, group).find(c => c.includes('本批次共收到 2 条新 Issue'));
  }, Boolean, 15000);
  assert.match(batchPrompt, /"batch_size": 2/);
  const hist = (await f.admin(`/api/channels/event-subscriptions/${sub.id}/history`)).value;
  assert.equal(hist.deliveries.length, 2);
  assert.equal(hist.deliveries[0].batch_id, hist.deliveries[1].batch_id);

  // Next event on the same local day exceeds max_triggers_per_day=1 -> suppressed with daily_quota_exceeded!
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 3, title: 'Bug 3 over quota', state: 'open', labels: [], user: { login: 'u3' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/3' },
  }, 'deliv-3', { now });
  await f.service.eventSubscriptions.fanOut();
  now += 305_000;
  await f.service.eventSubscriptions.tick();
  const overQuota = (await deliveries(f, sub.id)).find(r => r.dedup_key === 'issue:3:opened');
  assert.equal(overQuota.state, 'suppressed');
  assert.equal(overQuota.reason, 'daily_quota_exceeded');

  // Quiet drop policy test during 23:30 Asia/Shanghai (15:30Z).
  const dropSub = (await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: '夜间静默丢弃',
    prompt: '汇报',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    timezone: 'Asia/Shanghai',
    quiet_start: '23:00',
    quiet_end: '08:00',
    quiet_policy: 'drop',
  })).value.subscription;
  now = Date.parse('2026-12-19T15:30:00Z');
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 4, title: 'Night bug', state: 'open', labels: [], user: { login: 'u4' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/4' },
  }, 'deliv-4', { now });
  await f.service.eventSubscriptions.fanOut();
  const dropped = (await deliveries(f, dropSub.id)).find(r => r.dedup_key === 'issue:4:opened');
  assert.equal(dropped.state, 'suppressed');
  assert.equal(dropped.reason, 'quiet_dropped');
  const deferredNight = (await deliveries(f, sub.id)).find(r => r.dedup_key === 'issue:4:opened');
  assert.equal(deferredNight.state, 'pending');
  assert.ok(Number(deferredNight.deliver_after) >= Date.parse('2026-12-20T00:00:00Z'), 'quiet_policy=defer must postpone until 08:00 local time');

  // Next morning at 08:05 Asia/Shanghai: the deferred night event wakes cleanly after quiet hours end!
  now = Date.parse('2026-12-20T00:05:00Z');
  scriptedModel(f, ['早间补发：昨夜静默期延后的 Issue #4。']);
  await f.service.eventSubscriptions.tick();
  const deferredDone = await settledDelivery(f, sub.id, d => d && d.dedup_key === 'issue:4:opened' && d.state !== 'pending' && d.state !== 'running');
  assert.equal(deferredDone.state, 'delivered', deferredDone.error);
  await f.service.eventSubscriptions.drain();
  await until(async () => {
    await f.service.tick();
    return cards(f, group).find(c => c.includes('早间补发：昨夜静默期延后的 Issue #4'));
  }, Boolean, 15000);

  // At 09:00 Asia/Shanghai: simulate unrecoverable model failure -> NO direct template sent to group,
  // delivery marked failed, and group maintainer receives private failure alert.
  now = Date.parse('2026-12-20T01:00:00Z');
  const failSub = (await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: '模型故障告警测试',
    prompt: '汇报',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.closed'],
  })).value.subscription;
  const groupSentBefore = cards(f, group).length;
  f.modelState.respond = async (_body, res) => { res.statusCode = 401; res.end(JSON.stringify({ error: { message: 'bad key' } })); };
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'closed',
    issue: { number: 5, title: 'Closed bug', state: 'closed', labels: [], user: { login: 'u5' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/5' },
  }, 'deliv-5', { now });
  await f.service.eventSubscriptions.tick();
  const failedRow = await settledDelivery(f, failSub.id);
  assert.equal(failedRow.state, 'failed');
  assert.equal(failedRow.error, 'model_authentication_failed');
  await f.service.eventSubscriptions.drain();
  await until(async () => {
    await f.service.tick();
    return cards(f, dm).find(c => c.includes('群聊助手异常告警') && c.includes('事件订阅「模型故障告警测试」'));
  }, Boolean, 15000);
  assert.equal(cards(f, group).length, groupSentBefore, 'unrecoverable assistant failure must never fall back to direct template post in group');

  // Disable group binding -> next event triggers live authority recheck, suppresses delivery, and auto-pauses subscription.
  const binding = await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', group.id);
  assert.equal((await f.admin('/api/channels/chats/' + group.id + '/service-binding', 'PUT', { enabled: false, expected_revision: binding.revision })).status, 200);
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'closed',
    issue: { number: 6, title: 'After disable', state: 'closed', labels: [], user: { login: 'u6' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/6' },
  }, 'deliv-6', { now: now + 10_000 });
  await f.service.eventSubscriptions.tick();
  const revokedRow = await settledDelivery(f, failSub.id, d => d && d.dedup_key.startsWith('issue:6:') && d.state !== 'pending' && d.state !== 'running');
  assert.equal(revokedRow.state, 'suppressed');
  const pausedSub = await channelGet(f.h.store, 'SELECT state, reason FROM channel_event_subscriptions WHERE id=?', failSub.id);
  assert.equal(pausedSub.state, 'paused');
  assert.equal(pausedSub.reason, 'channel_service_binding_disabled');
});

test('multi-project dedup, mixed-batch leader promotion, Feishu chat_id target, pending re-eval on edit, context_revision bump, renamed files, due-order scheduling, and project deletion cleanup', async t => {
  let now = Date.parse('2026-12-19T04:00:00Z');
  const f = await channelFixture(t, { channels: { clock: () => now } });
  await repositoryAssistant(f);
  const dm = await privateChat(f);
  const group = await boundGroup(f, ['101', '102']);

  // F6: conversation_subscriptions accepts external Feishu oc_... chat_id AND matching (group_id + external chat_id).
  const groupsRes = await f.service.eventSubscriptions.conversation(dm.id, { actor: f.service.personalActor(f.principal, dm, 'api') }, { action: 'groups' });
  assert.equal(groupsRes.groups.length, 1);
  assert.equal(groupsRes.groups[0].group_id, group.id);
  assert.equal(groupsRes.groups[0].chat_id, group.id);
  assert.equal(groupsRes.groups[0].feishu_chat_id, group.chat_id);

  const actor = f.service.personalActor(f.principal, dm, 'api');
  const byExternal = await f.service.eventSubscriptions.conversation(null, { actor }, {
    action: 'create',
    chat_id: group.chat_id, // external oc_...
    group_id: group.id,     // internal id referring to same chat
    name: '跨仓 Issue 监控',
    prompt: '汇总两仓的新 Issue。',
    projects: ['agent-test-zone/admin-fixture-101', 'agent-test-zone/admin-fixture-102'],
    events: ['issue.opened', 'pull_request.opened'],
    aggregate_ms: 60_000,
  });
  const multiSub = byExternal.subscription;

  // F1: Both repo 101 and repo 102 open Issue #42 -> neither is dropped by dedup!
  await ingestWebhookChannelEvent(f.h.store, '102', 'issues', {
    action: 'opened',
    issue: { number: 42, title: 'Repo 102 #42', state: 'open', labels: [], user: { login: 'u102' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-102/issues/42' },
  }, 'deliv-102-42', { now });
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 42, title: 'Repo 101 #42', state: 'open', labels: [], user: { login: 'u101' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/42' },
  }, 'deliv-101-42', { now: now + 5_000 });

  await f.service.eventSubscriptions.fanOut();
  const multiPending = await deliveries(f, multiSub.id);
  assert.equal(multiPending.length, 2, 'same issue number in two different repos must NOT collide on dedup');

  // F4: Shrink group binding scope to only ['101'] BEFORE the mixed batch fires -> oldest item (102, initial leader)
  // is suppressed while 101 is promoted to leader and delivered cleanly!
  const binding = await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', group.id);
  assert.equal((await f.admin('/api/channels/chats/' + group.id + '/service-binding', 'PUT', {
    scope: { kind: 'repositories', repositories: ['101'] },
    enabled: true,
    expected_revision: binding.revision,
  })).status, 200);

  now += 70_000;
  scriptedModel(f, ['已仅汇报授权仓库 101 的 Issue #42。']);
  await f.service.eventSubscriptions.tick();
  await until(async () => (await deliveries(f, multiSub.id)).every(r => !['pending', 'running', 'batched'].includes(r.state)), Boolean, 15000);
  await f.service.eventSubscriptions.drain();
  const afterMixed = await deliveries(f, multiSub.id);
  const d102 = afterMixed.find(r => r.project_id === '102');
  const d101 = afterMixed.find(r => r.project_id === '101');
  assert.equal(d102.state, 'suppressed');
  assert.equal(d102.reason, 'authority_revoked');
  assert.equal(d101.state, 'delivered', d101.error);
  await until(async () => {
    await f.service.tick();
    return cards(f, group).find(c => c.includes('已仅汇报授权仓库 101 的 Issue #42'));
  }, Boolean, 15000);

  // F12: PR rename (previous_filename) matches path_patterns on old path; F7: editing subscription suppresses pending mismatch.
  const pathSub = (await f.admin('/api/channels/chats/' + dm.id + '/event-subscriptions', 'POST', {
    name: '路径与编辑校验',
    prompt: '汇报核心目录改动。',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['pull_request.opened'],
    filters: { path_patterns: ['legacy/auth/**'] },
    aggregate_ms: 120_000,
  })).value.subscription;
  await ingestWebhookChannelEvent(f.h.store, '101', 'pull_request', {
    action: 'opened',
    pull_request: {
      number: 99,
      title: 'Move auth module',
      state: 'open',
      user: { login: 'dev' },
      base: { ref: 'main' },
      head: { ref: 'move-auth', sha: 'd'.repeat(40) },
      files: [{ filename: 'src/auth/new.ts', previous_filename: 'legacy/auth/old.ts' }],
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/pull/99',
    },
  }, 'deliv-pr-99', { now });
  await f.service.eventSubscriptions.fanOut();
  const renamedPending = await deliveries(f, pathSub.id);
  assert.equal(renamedPending.length, 1, 'previous_filename must match path_patterns');
  assert.equal(renamedPending[0].state, 'pending');

  // Edit filter so PR #99 no longer matches -> pending delivery immediately suppressed as subscription_updated.
  const patched = await f.admin('/api/channels/event-subscriptions/' + pathSub.id, 'PATCH', {
    expected_revision: pathSub.revision,
    filters: { path_patterns: ['docs/**'] },
  });
  assert.equal(patched.status, 200);
  const afterEdit = await deliveries(f, pathSub.id);
  assert.equal(afterEdit[0].state, 'suppressed');
  assert.equal(afterEdit[0].reason, 'subscription_updated');

  // F9 + F13: Personal DM subscription succeeds even after channel_chats.context_revision bumps, AND an older
  // future-deferred pending row never blocks a newer already-due row!
  const dmSub = (await f.admin('/api/channels/chats/' + dm.id + '/event-subscriptions', 'POST', {
    name: '私聊恢复与排序测试',
    prompt: '简报新 Issue。',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    aggregate_ms: 300_000,
  })).value.subscription;
  // Create a session linked to DM with an earlier inbox row, then bump context_revision to simulate retention cleanup.
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 201, title: 'Future deferred', state: 'open', labels: [], user: { login: 'u' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/201' },
  }, 'deliv-201', { now });
  await f.service.eventSubscriptions.fanOut();
  // Shrink aggregate_ms to 0 so a newer event is immediately due while older #201 is still deferred 5 min in the future.
  const shrunk = (await f.admin('/api/channels/event-subscriptions/' + dmSub.id, 'PATCH', {
    expected_revision: dmSub.revision,
    aggregate_ms: 0,
  })).value.subscription;
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 202, title: 'Immediately due', state: 'open', labels: [], user: { login: 'u' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/202' },
  }, 'deliv-202', { now: now + 1000 });
  await seed(f.h.store, 'UPDATE channel_chats SET context_revision = context_revision + 1 WHERE id = ?', dm.id);

  scriptedModel(f, ['已即时推送到期 Issue #202。']);
  await f.service.eventSubscriptions.tick();
  const due202 = await settledDelivery(f, shrunk.id, d => d && d.dedup_key === 'issue:202:opened' && d.state !== 'pending' && d.state !== 'running');
  assert.equal(due202.state, 'delivered', due202.error);
  const stillFuture201 = (await deliveries(f, shrunk.id)).find(r => r.dedup_key === 'issue:201:opened');
  assert.equal(stillFuture201.state, 'pending', 'future-deferred #201 stays pending without blocking due #202');

  // F10: preview_dry_run returns truncated flag cleanly.
  const dryRun = await f.admin('/api/channels/chats/' + dm.id + '/event-subscriptions/preview', 'POST', {
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
  });
  assert.equal(dryRun.status, 201);
  assert.equal(typeof dryRun.value.truncated, 'boolean');

  // F11: Removing repository 101 pauses single-project subscriptions referencing only 101 with reason='project_deleted'.
  await removeProjectRecords(f.h.store, '101', { files: false });
  const afterRemove = await channelGet(f.h.store, 'SELECT state, reason, projects FROM channel_event_subscriptions WHERE id=?', shrunk.id);
  assert.equal(afterRemove.state, 'paused');
  assert.equal(afterRemove.reason, 'project_deleted');
  assert.equal(afterRemove.projects, '[]');
});

test('F5 busy requeue preserves cooldown, F8 task-queue retries and recovers processing rows, and F10 dry-run scans newest 500 events', async t => {
  let now = Date.parse('2026-12-19T05:00:00Z');
  const f = await channelFixture(t, { channels: { clock: () => now } });
  await repositoryAssistant(f);
  const dm = await privateChat(f);
  const group = await boundGroup(f, ['101']);

  // F5: group subscription with cooldown_ms = 60s (> 2s requeue delay) hits channel_chat_busy inside host.exclusive().
  // It must restore last_triggered_at so the re-queued delivery is NOT swallowed by cooldown_active 2.5s later.
  const busySub = (await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: '忙碌回队与冷却恢复测试',
    prompt: '简报新 Issue。',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    cooldown_ms: 60_000,
  })).value.subscription;

  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 301, title: 'Busy collision issue', state: 'open', labels: [], user: { login: 'u301' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/301' },
  }, 'deliv-301', { now });

  const realExclusive = f.service.exclusive.bind(f.service);
  let injectedBusy = false;
  f.service.exclusive = async (chatId, work) => {
    if (!injectedBusy && chatId === group.id) {
      injectedBusy = true;
      throw new HttpError(409, 'channel_chat_busy');
    }
    return realExclusive(chatId, work);
  };

  await f.service.eventSubscriptions.tick();
  await f.service.eventSubscriptions.drain();
  assert.equal(injectedBusy, true, 'expected channel_chat_busy injection to run');

  const afterBusyRow = (await deliveries(f, busySub.id)).find(r => r.dedup_key === 'issue:301:opened');
  assert.equal(afterBusyRow.state, 'pending', 'channel_chat_busy must requeue delivery back to pending');
  assert.equal(Number(afterBusyRow.deliver_after), now + 2000);
  const afterBusySub = await channelGet(f.h.store, 'SELECT last_triggered_at FROM channel_event_subscriptions WHERE id=?', busySub.id);
  assert.equal(afterBusySub.last_triggered_at, null, 'last_triggered_at must be restored when busy requeue happens');

  // Advance only 2.5s (well within cooldown_ms=60s) -> must deliver cleanly instead of cooldown_active!
  now += 2500;
  scriptedModel(f, ['忙碌回队后成功投递 Issue #301。']);
  await f.service.eventSubscriptions.tick();
  const deliveredAfterBusy = await settledDelivery(f, busySub.id);
  assert.equal(deliveredAfterBusy.state, 'delivered', deliveredAfterBusy.error || deliveredAfterBusy.reason);
  await f.service.eventSubscriptions.drain();

  // F10: Insert 501 feed events across project 101 in one statement -> preview_dry_run scans the NEWEST 500
  // (truncated=true, scanned_events=500, sample_matches[0] is #501, oldest #1 excluded).
  await f.h.store.pg.sql`DELETE FROM channel_event_feed WHERE project_id='101' AND event_type='issue.labeled'`;
  const baseTs = now - 600_000;
  await f.h.store.pg.sql`INSERT INTO channel_event_feed (event_key, project_id, event_type, dedup_key, payload, created_at)
    SELECT 'gh:issue.labeled:101:bulk-' || g,
           '101',
           'issue.labeled',
           'issue:' || g || ':labeled',
           json_build_object('repository', 'agent-test-zone/admin-fixture-101', 'title', 'Bulk Issue #' || g, 'labels', json_build_array('bug'))::text,
           ${baseTs}::bigint + g::bigint * 1000
    FROM generate_series(1, 501) AS g`;

  const bulkPreview = await f.admin('/api/channels/chats/' + dm.id + '/event-subscriptions/preview', 'POST', {
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.labeled'],
    filters: { labels_any: ['bug'] },
  });
  assert.equal(bulkPreview.status, 201, JSON.stringify(bulkPreview.value));
  assert.equal(bulkPreview.value.truncated, true, '501 events must mark preview truncated=true');
  assert.equal(bulkPreview.value.scanned_events, 500);
  assert.equal(bulkPreview.value.stage1_matched, 500);
  assert.equal(bulkPreview.value.sample_matches[0].dedup_key, 'issue:501:labeled', 'preview must scan newest 500 events, not oldest 500');
  assert.ok(!bulkPreview.value.sample_matches.some(m => m.dedup_key === 'issue:1:labeled'));

  // Stop background ChannelService polling so direct channel_event_task_queue assertions below are 100% deterministic.
  await f.service.close();

  // F8: channel_event_task_queue retries with backoff on emitTask failure, marks failed at attempt cap,
  // and recover() resets stale `processing` rows left by a process crash back to `pending`.
  const nowIso = new Date(now).toISOString();
  await insertTask(f.h.store, {
    id: 'task-f8-retry',
    repository_id: '101',
    kind: 'task.request',
    summary: 'Retry queue test task',
    status: 'queued',
    created_at: nowIso,
    updated_at: nowIso,
    input: await storedInput(f.h.store, {}, '101'),
  });
  await updateTask(f.h.store, 'task-f8-retry', { status: 'needs_help', result: JSON.stringify({ summary: 'Needs human check' }), updated_at: nowIso });

  // Simulate process crash leaving the queue row stuck in `processing`, then verify recover() restores `pending`.
  await f.h.store.pg.sql`UPDATE channel_event_task_queue SET state='processing' WHERE task_id='task-f8-retry'`;
  await f.service.eventSubscriptions.recover();
  const [recoveredQ] = await f.h.store.pg.sql`SELECT state, next_attempt FROM channel_event_task_queue WHERE task_id='task-f8-retry' ORDER BY id DESC LIMIT 1`;
  assert.equal(recoveredQ.state, 'pending');
  assert.equal(Number(recoveredQ.next_attempt), 0);

  // Attempt 1 throws -> row returns to `pending` with attempts=1 and backoff next_attempt > now.
  let failOnce = true;
  const emitted0 = await processPendingTaskChannelEvents(f.h.store, {
    nowMs: now,
    emitTask: async (store, taskId, opts) => {
      if (failOnce && taskId === 'task-f8-retry') {
        failOnce = false;
        throw new Error('simulated_transient_failure');
      }
      return emitTaskChannelEvents(store, taskId, opts);
    },
  });
  assert.equal(emitted0, 0);
  const [afterFailQ] = await f.h.store.pg.sql`SELECT state, attempts, next_attempt FROM channel_event_task_queue WHERE task_id='task-f8-retry' ORDER BY id DESC LIMIT 1`;
  assert.equal(afterFailQ.state, 'pending');
  assert.equal(Number(afterFailQ.attempts), 1);
  assert.ok(Number(afterFailQ.next_attempt) > now, 'failed task queue row must schedule backoff');

  // Before backoff expires -> skipped; once clock reaches next_attempt -> retries and emits into channel_event_feed!
  assert.equal(await processPendingTaskChannelEvents(f.h.store, { nowMs: now + 500 }), 0);
  const emitted1 = await processPendingTaskChannelEvents(f.h.store, { nowMs: Number(afterFailQ.next_attempt) });
  assert.equal(emitted1, 1);
  const [afterRetryQ] = await f.h.store.pg.sql`SELECT state, attempts FROM channel_event_task_queue WHERE task_id='task-f8-retry' ORDER BY id DESC LIMIT 1`;
  assert.equal(afterRetryQ.state, 'processed');
  const [emittedFeed] = await f.h.store.pg.sql`SELECT event_type, dedup_key FROM channel_event_feed WHERE project_id='101' AND event_type='task.needs_human' AND dedup_key LIKE 'task:task-f8-retry:%'`;
  assert.ok(emittedFeed, 'retried task queue row must emit task.needs_human into channel_event_feed');

  // Exhausting max attempts (5) transitions queue row to terminal `failed`.
  await f.h.store.pg.sql`INSERT INTO channel_event_task_queue (task_id, task_status, state, attempts, next_attempt, created_at)
    VALUES ('task-f8-retry', 'needs_help', 'pending', 4, 0, ${now})`;
  await processPendingTaskChannelEvents(f.h.store, {
    nowMs: now,
    emitTask: async () => { throw new Error('permanent_failure'); },
  });
  const [exhaustedQ] = await f.h.store.pg.sql`SELECT state, attempts FROM channel_event_task_queue WHERE task_id='task-f8-retry' ORDER BY id DESC LIMIT 1`;
  assert.equal(exhaustedQ.state, 'failed');
  assert.equal(Number(exhaustedQ.attempts), 5);
});

test('QuickJS filter_script four-state routing (ignore/match/unknown), read-only script assist, and Feishu card confirmation loop', async t => {
  let now = Date.parse('2026-12-22T06:00:00Z');
  const f = await channelFixture(t, { channels: { clock: () => now } });
  await repositoryAssistant(f, { github_write: 'develop', github_issues: 'read' });
  const dm = await privateChat(f);
  const group = await boundGroup(f, ['101']);

  const initialScript = `
function filter(event, helpers) {
  const title = helpers.lower(event.data.title);
  if (title.includes('typo') || title.includes('readme')) {
    return { decision: 'ignore', reason: '文档拼写类变更无需打扰群聊', tags: ['docs'] };
  }
  if (title.includes('oauth')) {
    return { decision: 'match', reason: '涉及 OAuth 认证核心流程', tags: ['auth'] };
  }
  return { decision: 'unknown', reason: '暂未覆盖的新问题类型，需助手研判并完善脚本', tags: ['triage'] };
}
`.trim();

  // Reject syntactically invalid filter_script on creation.
  const badCreate = await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: '语法错误测试',
    prompt: '简报。',
    filter_script: 'function filter(event) { return { ; }',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
  });
  assert.equal(badCreate.status, 400);
  assert.equal(badCreate.value.error, 'channel_event_filter_script_invalid');

  const created = await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: '群聊 OAuth 脚本筛选',
    prompt: '简报涉及 OAuth 认证回归的问题并附链接。',
    filter_script: initialScript,
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    aggregate_ms: 0,
    max_script_error_escalations_per_day: 5,
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const sub = created.value.subscription;
  assert.equal(sub.has_filter_script, true);
  assert.equal(sub.filter_script, initialScript);
  assert.equal(sub.max_script_error_escalations_per_day, 5);

  // 1. Seed `ignore` (doc typo) and `match` (OAuth regression).
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 401, title: 'Fix typo in README', body: 'Minor markdown wording update', state: 'open', labels: [], user: { login: 'doc' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/401' },
  }, 'deliv-401', { now });
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 402, title: 'OAuth token refresh race after restart', body: 'Users get 401 on token refresh', state: 'open', labels: [], user: { login: 'ops' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/402' },
  }, 'deliv-402', { now: now + 1000 });

  const wakeRequests = [];
  f.modelState.respond = async (body, res) => {
    wakeRequests.push(body);
    replyChatCompletion(res, { role: 'assistant', content: '检测到 OAuth 回归 Issue #402，已只读汇总。' }, { stream: Boolean(body.stream), usage: { prompt_tokens: 30, completion_tokens: 12 } });
  };

  await f.service.eventSubscriptions.tick();
  const delivered402 = await until(
    async () => (await deliveries(f, sub.id)).find(r => r.dedup_key === 'issue:402:opened'),
    d => d && d.state === 'delivered',
  );
  await f.service.eventSubscriptions.drain();

  const rowsAfter2 = await deliveries(f, sub.id);
  const row401 = rowsAfter2.find(r => r.dedup_key === 'issue:401:opened');
  assert.equal(row401.state, 'filtered_script');
  assert.equal(row401.script_decision, 'ignore');
  assert.equal(row401.script_reason, '文档拼写类变更无需打扰群聊');
  assert.equal(row401.turn_id, null);
  assert.equal(delivered402.state, 'delivered');
  assert.equal(delivered402.script_decision, 'match');
  assert.equal(wakeRequests.length, 1, 'ignored event must spend 0 LLM calls');

  // Verify strict read-only boundary: platform_call (with feishu/script_assist) is available, write tools & conversation_subscriptions are NOT.
  const toolNames = (wakeRequests[0].tools ?? []).map(tool => tool.function.name);
  assert.ok(toolNames.includes('platform_call'));
  assert.ok(toolNames.includes('stay_silent'));
  assert.ok(!toolNames.includes('conversation_subscriptions'), 'read-only callback must NOT expose conversation_subscriptions write tool');
  assert.ok(!toolNames.includes('github_write'));
  assert.ok(!toolNames.includes('management_command'));

  // 2. Seed `unknown` event -> wakes assistant WITH current script + diagnostic + Event JSON Schema.
  //    Assistant tests a refined script via preview_dry_run and proposes ONE Feishu confirmation card (2nd proposal blocked).
  const refinedScript = `
function filter(event, helpers) {
  const title = helpers.lower(event.data.title);
  if (title.includes('typo') || title.includes('readme')) {
    return { decision: 'ignore', reason: '文档变更忽略' };
  }
  if (title.includes('oauth') || title.includes('session')) {
    return { decision: 'match', reason: '涉及认证或会话核心流程', tags: ['auth'] };
  }
  return { decision: 'ignore', reason: '其他常规问题忽略' };
}
`.trim();

  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 403, title: 'Session cookie expires unexpectedly', body: 'Session lost after reload', state: 'open', labels: ['bug'], user: { login: 'qa' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/403' },
  }, 'deliv-403', { now: now + 2000 });

  let capturedUnknownPrompt = '';
  let step = 0;
  let secondProposalResult = null;
  let schemaToolResult = null;
  let dryRunToolResult = null;
  f.modelState.respond = async (body, res) => {
    const toolMsgs = (body.messages ?? []).filter(m => m.role === 'tool');
    if (step === 0) {
      capturedUnknownPrompt = String(body.messages.find(m => m.role === 'user')?.content ?? '');
      step++;
      replyChatCompletion(res, {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'platform_call', arguments: JSON.stringify({ action: 'call', endpoint: 'feishu/script_assist', arguments: { action: 'describe_schema' } }) } }],
      }, { stream: Boolean(body.stream) });
      return;
    }
    if (step === 1) {
      schemaToolResult = JSON.parse(String(toolMsgs.at(-1).content));
      step++;
      replyChatCompletion(res, {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c2', type: 'function', function: { name: 'platform_call', arguments: JSON.stringify({ action: 'call', endpoint: 'feishu/script_assist', arguments: { action: 'preview_dry_run', filter_script: refinedScript } }) } }],
      }, { stream: Boolean(body.stream) });
      return;
    }
    if (step === 2) {
      dryRunToolResult = JSON.parse(String(toolMsgs.at(-1).content));
      step++;
      replyChatCompletion(res, {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'c3',
          type: 'function',
          function: {
            name: 'platform_call',
            arguments: JSON.stringify({
              action: 'call',
              endpoint: 'feishu/script_assist',
              arguments: {
                action: 'propose_script_update',
                filter_script: refinedScript,
                summary: '将 session 过期类问题纳入认证匹配规则，避免继续归为 unknown。',
              },
            }),
          },
        }],
      }, { stream: Boolean(body.stream) });
      return;
    }
    if (step === 3) {
      step++;
      replyChatCompletion(res, {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'c4',
          type: 'function',
          function: {
            name: 'platform_call',
            arguments: JSON.stringify({
              action: 'call',
              endpoint: 'feishu/script_assist',
              arguments: {
                action: 'propose_script_update',
                filter_script: refinedScript,
                summary: '二次刷屏提案应被拒绝',
              },
            }),
          },
        }],
      }, { stream: Boolean(body.stream) });
      return;
    }
    secondProposalResult = JSON.parse(String(toolMsgs.at(-1).content));
    replyChatCompletion(res, { role: 'assistant', content: '已分析 Issue #403（Session 过期）并发送了筛选脚本更新确认卡片，请确认是否应用。' }, { stream: Boolean(body.stream) });
  };

  await f.service.eventSubscriptions.tick();
  const delivered403 = await until(
    async () => (await deliveries(f, sub.id)).find(r => r.dedup_key === 'issue:403:opened'),
    d => d && d.state === 'delivered',
  );
  await f.service.eventSubscriptions.drain();

  assert.equal(delivered403.script_decision, 'unknown');
  assert.match(capturedUnknownPrompt, /FILTER SCRIPT EVOLUTION NOTICE/);
  assert.match(capturedUnknownPrompt, /暂未覆盖的新问题类型/);
  assert.match(capturedUnknownPrompt, /issue\.opened/);
  assert.ok(schemaToolResult.events.some(e => e.event_type === 'issue.opened'));
  assert.equal(dryRunToolResult.comparison.before.unknown, 1);
  assert.equal(dryRunToolResult.comparison.after.unknown, 0);
  assert.equal(dryRunToolResult.comparison.after.match, 2);
  assert.equal(secondProposalResult.error, 'channel_event_script_proposal_limit', 'at most 1 script proposal card per callback turn');

  // Verify the subscription itself has NOT been mutated yet (anti-prompt-injection)!
  const beforeClick = await channelGet(f.h.store, 'SELECT filter_script, revision FROM channel_event_subscriptions WHERE id=?', sub.id);
  assert.equal(beforeClick.filter_script, initialScript);
  assert.equal(Number(beforeClick.revision), 1);

  // Inspect the interactive Feishu Card 2.0 proposal sent to the group and verify button payload uses `{ card, act }`.
  const proposal = await channelGet(f.h.store, 'SELECT * FROM channel_event_script_proposals WHERE subscription_id=?', sub.id);
  assert.ok(proposal);
  assert.equal(proposal.status, 'pending');
  const sentProposalCard = f.wire.sent.find(s => s.receive_id === group.chat_id && JSON.stringify(s.content).includes(`escript:${proposal.id}`));
  assert.ok(sentProposalCard, 'proposal Feishu card must be delivered to the group');
  assert.ok(JSON.stringify(sentProposalCard.content).includes(`"card":"escript:${proposal.id}"`), 'button callback must use value.card for FeishuAdapter.normalize');

  const makeCardTriggerBody = (eventId, actorOpenId, act) => {
    const e = envelope();
    e.header.event_id = eventId;
    e.header.event_type = 'card.action.trigger';
    e.event = {
      operator: { open_id: actorOpenId, tenant_key: 'actor-tenant' },
      context: { open_chat_id: group.chat_id, open_message_id: 'om_prop_1' },
      action: { tag: 'button', value: { card: `escript:${proposal.id}`, act } },
    };
    return e;
  };

  // 3a. Unbound stranger clicking Apply is rejected with warning toast; subscription unchanged.
  const strangerRes = await post(f.h, f.id, makeCardTriggerBody('ev_card_stranger', 'ou_unbound_stranger', 'apply'));
  assert.equal(strangerRes.status, 200);
  assert.equal(strangerRes.value.toast.type, 'warning');
  assert.equal(Number((await channelGet(f.h.store, 'SELECT revision FROM channel_event_subscriptions WHERE id=?', sub.id)).revision), 1);

  // 3b. Authorized admin clicking Apply updates filter_script, increments revision, marks proposal applied, and returns receipt card.
  const adminOwner = await channelGet(f.h.store, 'SELECT actor_id FROM channel_personal_owners WHERE chat_id=?', dm.id);
  const applyRes = await post(f.h, f.id, makeCardTriggerBody('ev_card_admin_apply', adminOwner.actor_id, 'apply'));
  assert.equal(applyRes.status, 200, JSON.stringify(applyRes.value));
  assert.equal(applyRes.value.toast.type, 'success');
  assert.ok(applyRes.value.card?.data?.header?.template === 'green');

  const afterClick = await channelGet(f.h.store, 'SELECT filter_script, revision FROM channel_event_subscriptions WHERE id=?', sub.id);
  assert.equal(afterClick.filter_script, refinedScript);
  assert.equal(Number(afterClick.revision), 2);
  const proposalAfter = await channelGet(f.h.store, 'SELECT status, consumed_by_principal_id FROM channel_event_script_proposals WHERE id=?', proposal.id);
  assert.equal(proposalAfter.status, 'applied');
  assert.ok(proposalAfter.consumed_by_principal_id);

  // 3c. Re-clicking Apply on an already-applied proposal is idempotent.
  const replayApply = await post(f.h, f.id, makeCardTriggerBody('ev_card_admin_replay', adminOwner.actor_id, 'apply'));
  assert.equal(replayApply.status, 200);
  assert.equal(replayApply.value.toast.type, 'info');
  assert.equal(Number((await channelGet(f.h.store, 'SELECT revision FROM channel_event_subscriptions WHERE id=?', sub.id)).revision), 2);
});

test('script proposal card: a governor of the bound scope may confirm it, an administrator of another project may not', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f, { github_write: 'develop', github_issues: 'read' });
  const group = await boundGroup(f, ['101']);

  const initialScript = 'function filter(event) { return { decision: "unknown", reason: "待研判" }; }';
  const refinedScript = 'function filter(event) { return { decision: "match", reason: "认证相关" }; }';
  const created = await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: '群聊脚本筛选',
    prompt: '简报。',
    filter_script: initialScript,
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const sub = created.value.subscription;

  // The card the assistant would have sent: a pending proposal at the subscription's current revision.
  const proposalId = 'proposal-governor';
  await seed(f.h.store, `INSERT INTO channel_event_script_proposals
      (id, subscription_id, chat_id, connector_id, expected_revision, current_script, proposed_script, summary, status, expires_at, created_at)
    VALUES(?,?,?,?,?,?,?,?,'pending',?,?)`,
  proposalId, sub.id, group.id, group.connector_id, 1, initialScript, refinedScript, '把未知问题归入认证类', Date.now() + 3600000, Date.now());

  const click = (eventId, openId, act) => {
    const e = envelope();
    e.header.event_id = eventId;
    e.header.event_type = 'card.action.trigger';
    e.event = {
      operator: { open_id: openId, tenant_key: 'actor-tenant' },
      context: { open_chat_id: group.chat_id, open_message_id: 'om_proposal' },
      action: { tag: 'button', value: { card: `escript:${proposalId}`, act } },
    };
    return e;
  };
  const revision = async () => Number((await channelGet(f.h.store, 'SELECT revision FROM channel_event_subscriptions WHERE id=?', sub.id)).revision);

  // Neither of them owns the binding or administers the platform: their authority is a project grant, which only the
  // chat's own resources may be checked against.
  const governor = await f.member('script-proposal-governor', { repository_ids: ['101'] });
  await bindFixture(f.h, f.id, governor.id, 'ou_governor');
  const outsider = await f.member('script-proposal-outsider', { repository_ids: ['201'] });
  await bindFixture(f.h, f.id, outsider.id, 'ou_outsider');

  const refused = await post(f.h, f.id, click('ev_card_outsider', 'ou_outsider', 'apply'));
  assert.equal(refused.status, 200);
  assert.equal(refused.value.toast.type, 'error');
  assert.equal(refused.value.toast.content, '你没有管理当前会话事件订阅的权限');
  assert.equal(await revision(), 1);
  assert.equal((await channelGet(f.h.store, 'SELECT status FROM channel_event_script_proposals WHERE id=?', proposalId)).status, 'pending');

  const applied = await post(f.h, f.id, click('ev_card_governor', 'ou_governor', 'apply'));
  assert.equal(applied.status, 200, JSON.stringify(applied.value));
  assert.equal(applied.value.toast.type, 'success', JSON.stringify(applied.value));
  assert.equal(await revision(), 2);
  assert.equal((await channelGet(f.h.store, 'SELECT filter_script FROM channel_event_subscriptions WHERE id=?', sub.id)).filter_script, refinedScript);
  const consumed = await channelGet(f.h.store, 'SELECT status, consumed_by_principal_id FROM channel_event_script_proposals WHERE id=?', proposalId);
  assert.equal(consumed.status, 'applied');
  assert.equal(consumed.consumed_by_principal_id, governor.id);
});

test('QuickJS filter_script error fingerprint folding, daily circuit breaker alert, and edited-script pending reconciliation', async t => {
  let now = Date.parse('2026-12-22T08:00:00Z');
  const f = await channelFixture(t, { channels: { clock: () => now } });
  await repositoryAssistant(f, { github_write: 'develop', github_issues: 'read' });
  const dm = await privateChat(f);
  const group = await boundGroup(f, ['101']);

  const buggyScript = `
function filter(event) {
  const mode = event.data.title;
  if (mode.startsWith('ERR_A')) throw new TypeError('alpha missing field ' + event.data.issue_number);
  if (mode.startsWith('ERR_B')) {
    const fn = null;
    return fn();
  }
  if (mode.startsWith('ERR_C')) return { decision: 'bogus', reason: 'bad' };
  if (mode.startsWith('ERR_D')) return null;
  return { decision: 'match', reason: 'ok' };
}
`.trim();

  const sub = (await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: '脚本报错折叠与熔断测试',
    prompt: '处理并修复报错。',
    filter_script: buggyScript,
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    aggregate_ms: 0,
    max_script_error_escalations_per_day: 2,
  })).value.subscription;

  let wokenCount = 0;
  f.modelState.respond = async (body, res) => {
    wokenCount++;
    replyChatCompletion(res, { role: 'assistant', content: `收到脚本报错第 ${wokenCount} 次` }, { stream: Boolean(body.stream) });
  };

  // Emit 5 errors:
  // #501 ERR_A (1st unique fingerprint -> escalate 1/2)
  // #502 ERR_A (same fingerprint -> FOLD, 0 LLM calls)
  // #503 ERR_B (2nd unique fingerprint -> escalate 2/2)
  // #504 ERR_C (3rd unique fingerprint -> CIRCUIT OPEN + first_trip maintainer alert, 0 LLM calls)
  // #505 ERR_D (4th unique fingerprint -> CIRCUIT OPEN without duplicate alert, 0 LLM calls)
  const issues = [
    [501, 'ERR_A one'],
    [502, 'ERR_A two'],
    [503, 'ERR_B one'],
    [504, 'ERR_C one'],
    [505, 'ERR_D one'],
  ];
  for (const [num, title] of issues) {
    await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
      action: 'opened',
      issue: { number: num, title, state: 'open', labels: [], user: { login: 'u' }, html_url: `https://github.com/agent-test-zone/admin-fixture-101/issues/${num}` },
    }, `deliv-err-${num}`, { now: now + num * 10 });
  }

  await f.service.eventSubscriptions.tick();
  await until(async () => {
    const rows = await deliveries(f, sub.id);
    return rows.length === 5 && rows.every(r => !['pending', 'running', 'batched'].includes(r.state));
  });
  await f.service.eventSubscriptions.drain();

  const rows = await deliveries(f, sub.id);
  const byNum = n => rows.find(r => r.dedup_key === `issue:${n}:opened`);

  assert.equal(byNum(501).state, 'delivered');
  assert.equal(byNum(501).script_decision, 'error');
  assert.equal(byNum(501).script_error_line, 3);
  assert.equal(byNum(502).state, 'suppressed');
  assert.equal(byNum(502).reason, 'script_error_folded');
  assert.equal(byNum(502).script_error_fingerprint, byNum(501).script_error_fingerprint);
  assert.equal(byNum(503).state, 'delivered');
  assert.equal(byNum(503).script_error_line, 6);
  assert.equal(byNum(504).state, 'suppressed');
  assert.equal(byNum(504).reason, 'script_error_circuit_open');
  assert.equal(byNum(505).state, 'suppressed');
  assert.equal(byNum(505).reason, 'script_error_circuit_open');

  // Verify maintainer DM received exactly ONE circuit-open alert.
  const circuitAlert = await until(() => cards(f, dm).find(c => c.includes('script_error_circuit_open') || c.includes('脚本错误熔断')));
  assert.ok(circuitAlert, 'maintainer must receive alert when script error daily circuit breaker trips');

  // Pause err sub and test edited-script pending reconciliation: queued pending delivery must NOT bypass an edited filter_script!
  await f.admin('/api/channels/event-subscriptions/' + sub.id, 'PATCH', {
    expected_revision: sub.revision,
    enabled: false,
  });

  const editSub = (await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: '编辑脚本防绕过测试',
    prompt: '简报。',
    filter_script: 'function filter() { return { decision: "match", reason: "初版放行" }; }',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    aggregate_ms: 300_000,
  })).value.subscription;

  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 601, title: 'Noisy issue queued in aggregation window', state: 'open', labels: [], user: { login: 'u' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/601' },
  }, 'deliv-601', { now: now + 10_000 });

  await f.service.eventSubscriptions.fanOut();
  assert.equal((await deliveries(f, editSub.id))[0].state, 'pending');

  // Edit filter_script to ignore this issue while it is still waiting in the aggregation window.
  await f.admin('/api/channels/event-subscriptions/' + editSub.id, 'PATCH', {
    expected_revision: editSub.revision,
    filter_script: 'function filter() { return { decision: "ignore", reason: "新版脚本拦截" }; }',
  });

  const wokenBefore = wokenCount;
  now += 320_000;
  await f.service.eventSubscriptions.tick();
  await f.service.eventSubscriptions.drain();

  const row601 = (await deliveries(f, editSub.id))[0];
  assert.equal(row601.state, 'filtered_script');
  assert.equal(row601.script_decision, 'ignore');
  assert.equal(row601.script_reason, '新版脚本拦截');
  assert.equal(wokenCount, wokenBefore, 'edited filter_script must filter pending deliveries before waking assistant');
});

test('Schema APIs, 7-day four-state preview_dry_run (0 LLM cost), on-demand PR changed_files fetch for scripts, and feed drift check', async t => {
  let now = Date.parse('2026-12-22T09:00:00Z');
  const f = await channelFixture(t, { channels: { clock: () => now } });
  await repositoryAssistant(f);
  const dm = await privateChat(f);

  // 1. Both platform-level `/api/events/schemas` and `/api/channels/event-schemas` expose Draft 2020-12 Event JSON Schemas.
  const platformSchemas = await f.admin('/api/events/schemas?surface=channel_subscription&events=pull_request.opened,workflow_run.completed');
  assert.equal(platformSchemas.status, 200);
  assert.equal(platformSchemas.value.json_schema_draft, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(platformSchemas.value.events.length, 2);

  const channelSchemas = await f.admin('/api/channels/event-schemas?events=pull_request.opened');
  assert.equal(channelSchemas.status, 200);
  assert.equal(channelSchemas.value.events[0].event_type, 'pull_request.opened');
  assert.ok(channelSchemas.value.events[0].optional_dependencies.some(d => d.key === 'pr.changed_files'));

  // 2. Seed 4 historical events and run 7-day four-state preview_dry_run (assert 0 model calls!).
  let modelCalls = 0;
  f.modelState.respond = async () => { modelCalls++; throw new Error('preview_dry_run must NEVER call an LLM'); };

  for (const [idx, title] of [[1, 'Update CSS'], [2, 'Critical PostgreSQL deadlock'], [3, 'Maybe auth?'], [4, 'CRASH_ME']]) {
    await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
      action: 'opened',
      issue: { number: 700 + idx, title, state: 'open', labels: [], user: { login: 'u' }, html_url: `https://github.com/agent-test-zone/admin-fixture-101/issues/${700 + idx}` },
    }, `deliv-dry-${idx}`, { now: now - (5 - idx) * 60_000 });
  }

  const preview = await f.admin('/api/channels/chats/' + dm.id + '/event-subscriptions/preview', 'POST', {
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    filter_script: `
      function filter(event) {
        const t = event.data.title || '';
        if (t.includes('CSS')) return { decision: 'ignore', reason: '样式忽略' };
        if (t.includes('PostgreSQL')) return { decision: 'match', reason: '数据库死锁命中', tags: ['db'] };
        if (t.includes('CRASH_ME')) throw new Error('simulated crash');
        return { decision: 'unknown', reason: '待确认' };
      }
    `,
  });
  assert.equal(preview.status, 201, JSON.stringify(preview.value));
  assert.equal(modelCalls, 0, 'QuickJS script dry-run must use 0 LLM calls');
  assert.equal(preview.value.stage1_matched, 4);
  assert.deepEqual(preview.value.script_counts, { ignore: 1, match: 1, unknown: 1, error: 1 });
  assert.equal(preview.value.estimated_triggers, 3, 'match + unknown + error escalate; ignore is dropped');

  // 3. Verify all ingested feed rows produced by event-ingest strictly validate against Event JSON Schema (drift check).
  const feedRows = await f.h.store.pg.sql`SELECT project_id, event_type, dedup_key, payload, created_at FROM channel_event_feed`;
  assert.ok(feedRows.length >= 4);
  for (const row of feedRows) {
    const env = fromChannelEventItem({
      project_id: String(row.project_id),
      event_type: String(row.event_type),
      dedup_key: String(row.dedup_key),
      created_at: Number(row.created_at),
      payload: JSON.parse(String(row.payload)),
    }, f.h.store);
    const check = validateEventEnvelope(env);
    assert.equal(check.valid, true, `ingested ${row.event_type} drifted from schema: ${check.errors.join('; ')}`);
  }

  // 4. Verify `needsPrPathFetch` triggers on-demand PR file fetch when an active subscription's filter_script references changed_files.
  let fetchedPrFiles = false;
  const ghServer = createServer((req, res) => {
    const url = new URL(req.url, 'http://gh.fixture');
    if (req.method === 'GET' && url.pathname.endsWith('/pulls/88/files')) {
      fetchedPrFiles = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ filename: 'src/auth/session.ts' }]));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 77777, login: 'launchpad[bot]' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: '101',
      full_name: 'agent-test-zone/admin-fixture-101',
      default_branch: 'main',
      owner: { id: '10' },
    }));
  });
  ghServer.listen(0, '127.0.0.1');
  await once(ghServer, 'listening');
  t.after(() => new Promise(resolve => { ghServer.close(resolve); ghServer.closeAllConnections?.(); }));
  const ghUrl = `http://127.0.0.1:${ghServer.address().port}`;

  const prSub = (await f.admin('/api/channels/chats/' + dm.id + '/event-subscriptions', 'POST', {
    name: 'PR 路径脚本依赖自动拉取',
    prompt: '总结认证路径 PR。',
    filter_script: 'function filter(event, helpers) { return helpers.anyPathMatch(event.data.changed_files, ["src/auth/**"]) ? { decision: "match", reason: "auth" } : { decision: "ignore", reason: "other" }; }',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['pull_request.opened'],
  })).value.subscription;
  assert.deepEqual(prSub.script_dependencies, ['pr.changed_files']);

  await ingestWebhookChannelEvent(f.h.store, '101', 'pull_request', {
    action: 'opened',
    pull_request: {
      number: 88,
      title: 'Tighten session cookie flags',
      body: 'Security fix',
      draft: false,
      state: 'open',
      labels: [],
      user: { login: 'alice' },
      assignees: [],
      base: { ref: 'main' },
      head: { ref: 'fix/session', sha: 'a'.repeat(40) },
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/pull/88',
      created_at: '2026-12-22T09:00:00Z',
    },
  }, 'deliv-pr-88', { now, githubUrl: ghUrl });
  assert.equal(fetchedPrFiles, true, 'active filter_script referencing changed_files must trigger on-demand PR files fetch');
});

test('personal conversation_subscriptions supports describe_schema and smoothly reads legacy sealed rows', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const dm = await privateChat(f);

  const sub = (await f.admin('/api/channels/chats/' + dm.id + '/event-subscriptions', 'POST', {
    name: '旧库兼容测试',
    prompt: '简报。',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
  })).value.subscription;

  // Simulate a legacy pre-0079 sealed prompt row containing `{ prompt, match_prompt }`.
  const legacySealed = f.h.store.secrets.seal({ prompt: '历史提示词', match_prompt: '已废弃旧语义条件' }, 'channel-event-sub:' + sub.id);
  await seed(f.h.store, 'UPDATE channel_event_subscriptions SET prompt=? WHERE id=?', legacySealed, sub.id);

  const listed = await f.admin('/api/channels/chats/' + dm.id + '/event-subscriptions');
  assert.equal(listed.status, 200);
  const found = listed.value.subscriptions.find(s => s.id === sub.id);
  assert.equal(found.prompt, '历史提示词');
  assert.equal(found.filter_script, null);
  assert.equal('match_prompt' in found, false);

  // Verify conversational tool `describe_schema` works cleanly.
  const schemaOut = await f.service.eventSubscriptions.conversation(dm.id, { actor: f.h.adminActor }, {
    action: 'describe_schema',
    events: ['workflow_run.completed'],
  });
  assert.equal(schemaOut.events.length, 1);
  assert.equal(schemaOut.events[0].event_type, 'workflow_run.completed');
  assert.ok(schemaOut.contract.helpers['helpers.pathGlob(filePath, pattern)']);
});

test('script proposal card: a restricted app confines the clicking person to its allowlisted organizations', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f, { github_write: 'develop', github_issues: 'read' });
  const allowed = await boundGroup(f, ['101'], 'oc_group_allowed');
  const foreign = await boundGroup(f, ['201'], 'oc_group_foreign');

  const initialScript = 'function filter(event) { return { decision: "unknown", reason: "待研判" }; }';
  const refinedScript = 'function filter(event) { return { decision: "match", reason: "认证相关" }; }';
  const subscribe = async (group, project) => {
    const created = await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
      name: '群聊脚本筛选',
      prompt: '简报。',
      filter_script: initialScript,
      projects: ['agent-test-zone/admin-fixture-' + project],
      events: ['issue.opened'],
    });
    assert.equal(created.status, 201, JSON.stringify(created.value));
    return created.value.subscription;
  };
  const subAllowed = await subscribe(allowed, '101');
  const subForeign = await subscribe(foreign, '201');

  // The app is restricted to the organization of project 101 after both bindings exist: the second group's binding still
  // names a project of another organization, which that group's own reach reports as outside the application (#424).
  const tenant = id => f.h.store.directory.project(id)?.tenant_id;
  assert.ok(tenant('101') && tenant('201') && tenant('101') !== tenant('201'), 'the fixture has two organizations');
  await seed(f.h.store, 'UPDATE channel_connectors SET owner_tenants=? WHERE id=?', JSON.stringify([tenant('101')]), allowed.connector_id);

  const proposal = (id, group, sub) => seed(f.h.store, `INSERT INTO channel_event_script_proposals
      (id, subscription_id, chat_id, connector_id, expected_revision, current_script, proposed_script, summary, status, expires_at, created_at)
    VALUES(?,?,?,?,?,?,?,?,'pending',?,?)`,
  id, sub.id, group.id, group.connector_id, 1, initialScript, refinedScript, '把未知问题归入认证类', Date.now() + 3600000, Date.now());
  await proposal('proposal-allowed', allowed, subAllowed);
  await proposal('proposal-foreign', foreign, subForeign);

  const click = (eventId, openId, chat, proposalId, act) => {
    const e = envelope();
    e.header.event_id = eventId;
    e.header.event_type = 'card.action.trigger';
    e.event = {
      operator: { open_id: openId, tenant_key: 'actor-tenant' },
      context: { open_chat_id: chat.chat_id, open_message_id: 'om_proposal' },
      action: { tag: 'button', value: { card: `escript:${proposalId}`, act } },
    };
    return e;
  };
  const revision = async id => Number((await channelGet(f.h.store, 'SELECT revision FROM channel_event_subscriptions WHERE id=?', id)).revision);

  const governor = await f.member('script-proposal-allowed-governor', { repository_ids: ['101'] });
  await bindFixture(f.h, f.id, governor.id, 'ou_allowed_governor');
  const stranger = await f.member('script-proposal-foreign-stranger', { repository_ids: ['201'] });
  await bindFixture(f.h, f.id, stranger.id, 'ou_foreign_stranger');

  // The person of the other organization holds config.write over the whole scope of that group's binding and still may not
  // confirm its proposal: the app is restricted to the first organization, so their authority does not reach this chat.
  const refused = await post(f.h, f.id, click('ev_card_foreign', 'ou_foreign_stranger', foreign, 'proposal-foreign', 'apply'));
  assert.equal(refused.status, 200, JSON.stringify(refused.value));
  assert.equal(refused.value.toast.type, 'error', JSON.stringify(refused.value));
  assert.equal(refused.value.toast.content, '你没有管理当前会话事件订阅的权限');
  assert.equal(await revision(subForeign.id), 1);
  assert.equal((await channelGet(f.h.store, 'SELECT status FROM channel_event_script_proposals WHERE id=?', 'proposal-foreign')).status, 'pending');

  // The governor of the allowlisted organization confirms that group's own proposal.
  const applied = await post(f.h, f.id, click('ev_card_allowed', 'ou_allowed_governor', allowed, 'proposal-allowed', 'apply'));
  assert.equal(applied.status, 200, JSON.stringify(applied.value));
  assert.equal(applied.value.toast.type, 'success', JSON.stringify(applied.value));
  assert.equal(await revision(subAllowed.id), 2);
  assert.equal((await channelGet(f.h.store, 'SELECT filter_script FROM channel_event_subscriptions WHERE id=?', subAllowed.id)).filter_script, refinedScript);
  const consumed = await channelGet(f.h.store, 'SELECT status, consumed_by_principal_id FROM channel_event_script_proposals WHERE id=?', 'proposal-allowed');
  assert.equal(consumed.status, 'applied');
  assert.equal(consumed.consumed_by_principal_id, governor.id);
});
