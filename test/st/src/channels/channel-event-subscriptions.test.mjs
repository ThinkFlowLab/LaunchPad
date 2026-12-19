import test from 'node:test';
import assert from 'node:assert/strict';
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

const deliveries = async (f, subId) =>
  channelAll(f.h.store, 'SELECT * FROM channel_event_deliveries WHERE subscription_id=? ORDER BY created_at, seq', subId);

const settledDelivery = (f, subId, predicate = d => d && !['pending', 'pending_semantic', 'running'].includes(d.state)) =>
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
    ['conversation_subscriptions', {
      action: 'create',
      name: 'DigitalMate L3 失败排查',
      prompt: '总结失败的 L3 用例根因，并附上已建 Issue 链接。',
      projects: ['agent-test-zone/admin-fixture-101'],
      events: ['task.needs_human'],
      filters: { task_sources: ['actions.run_failed'], workflow_run_name: 'L3 UI E2E*' },
    }],
    // Out-of-scope repository must be refused even by a group member via @bot.
    ['conversation_subscriptions', {
      action: 'create',
      name: '越权订阅',
      prompt: 'test',
      projects: ['agent-test-zone/admin-fixture-102'],
      events: ['issue.opened'],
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
      // Attempting a write tool inside a read-only subscription turn must be refused with tool_not_allowed.
      return ['github_write', { repository: 'agent-test-zone/admin-fixture-101', method: 'POST', path: '/issues', body: { title: 'Injected' } }];
    },
    done => {
      assert.equal(done[0].error, 'tool_not_allowed');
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
  assert.ok(capturedTools.includes('list_projects') && capturedTools.includes('github_read') && capturedTools.includes('stay_silent') && capturedTools.includes('set_feishu_card'));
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

test('Slice 2 group Stage 2 semantic filter reuses group model tool-free, filters non-matches, and delivers matches read-only', async t => {
  let now = Date.parse('2026-12-19T06:00:00Z');
  const f = await channelFixture(t, { channels: { clock: () => now } });
  await repositoryAssistant(f, { github_write: 'develop', github_issues: 'read' });
  const group = await boundGroup(f, ['101']);

  const created = await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: '群聊 OAuth 语义精筛',
    prompt: '简报涉及 OAuth 认证回归的问题并附链接。',
    match_prompt: '仅当事件涉及 OAuth 登录或令牌刷新回归时返回 match=true；文档改动返回 match=false。',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    aggregate_ms: 0,
    max_semantic_evals_per_day: 10,
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const sub = created.value.subscription;
  assert.equal(sub.has_semantic_filter, true);
  assert.equal(sub.match_prompt, '仅当事件涉及 OAuth 登录或令牌刷新回归时返回 match=true；文档改动返回 match=false。');
  assert.equal(sub.max_semantic_evals_per_day, 10);

  // Seed two Stage-1-matching issues: one doc typo (should be filtered_semantic), one OAuth regression (should wake Stage 3).
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 401, title: 'Fix typo in README', body: 'Minor markdown wording update', state: 'open', labels: [], user: { login: 'doc' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/401' },
  }, 'deliv-401', { now });
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 402, title: 'OAuth token refresh race after restart', body: 'Users get 401 on token refresh', state: 'open', labels: [], user: { login: 'ops' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/402' },
  }, 'deliv-402', { now: now + 1000 });

  const stage2Requests = [];
  const stage3Requests = [];
  f.modelState.respond = async (body, res) => {
    const sys = String(body.messages?.[0]?.content ?? '');
    if (sys.includes('binary event relevance classifier')) {
      stage2Requests.push(body);
      const userJson = JSON.parse(String(body.messages[1].content));
      const title = String(userJson.untrusted_event_data?.data?.title ?? '');
      const verdict = title.includes('OAuth')
        ? { match: true, reason: '涉及 OAuth 令牌刷新回归' }
        : { match: false, reason: '仅涉及 README 文档拼写修改' };
      replyChatCompletion(res, { role: 'assistant', content: JSON.stringify(verdict) }, { stream: Boolean(body.stream), usage: { prompt_tokens: 20, completion_tokens: 10 } });
      return;
    }
    stage3Requests.push(body);
    replyChatCompletion(res, { role: 'assistant', content: '检测到 OAuth 回归 Issue #402，已只读汇总。' }, { stream: Boolean(body.stream), usage: { prompt_tokens: 30, completion_tokens: 12 } });
  };

  // First tick fans out + launches Stage 2 semantic evaluations; wait for both Stage 2 judgments to settle, then tick Stage 3.
  await f.service.eventSubscriptions.tick();
  await until(async () => {
    const rows = await deliveries(f, sub.id);
    return rows.length === 2 && rows.every(r => r.state !== 'pending_semantic');
  });
  await f.service.eventSubscriptions.tick();
  const delivered402 = await until(
    async () => (await deliveries(f, sub.id)).find(r => r.dedup_key === 'issue:402:opened'),
    d => d && d.state === 'delivered',
  );
  await f.service.eventSubscriptions.drain();

  const allDeliveries = await deliveries(f, sub.id);
  const row401 = allDeliveries.find(r => r.dedup_key === 'issue:401:opened');
  assert.equal(row401.state, 'filtered_semantic');
  assert.equal(row401.reason, '仅涉及 README 文档拼写修改');
  assert.equal(row401.turn_id, null);
  assert.equal(delivered402.state, 'delivered');
  assert.equal(delivered402.reason, 'semantic:涉及 OAuth 令牌刷新回归');

  // Verify Stage 2 calls were strictly tool-free, isolated untrusted_event_data, and billed to group-assistant.
  assert.equal(stage2Requests.length, 2);
  for (const req of stage2Requests) {
    assert.equal(req.tools, undefined, 'Stage 2 semantic classifier must be tool-free');
    const payload = JSON.parse(String(req.messages[1].content));
    assert.ok(payload.untrusted_event_data, 'Stage 2 payload must wrap event inside untrusted_event_data');
  }
  assert.equal(stage3Requests.length, 1, 'filtered_semantic event must never wake Stage 3');
  const stage3ToolNames = (stage3Requests[0].tools ?? []).map(tool => tool.function.name);
  assert.ok(!stage3ToolNames.includes('github_write'), 'Stage 3 callback must remain strictly read-only');
  assert.ok(stage3ToolNames.includes('stay_silent'));

  const filterLogs = await f.h.store.pg.sql`SELECT service_role_id, conversation_id FROM model_requests WHERE request_id LIKE 'channel.event_filter:%'`;
  assert.equal(filterLogs.length, 2);
  assert.ok(filterLogs.every(r => r.service_role_id === 'group-assistant' && r.conversation_id === group.id));

  const sentCard = await until(() => cards(f, group).find(c => c.includes('检测到 OAuth 回归 Issue #402')));
  assert.ok(sentCard);
});

test('Slice 2 personal DM Stage 2 semantic filter and 7-day preview_dry_run reuse management assistant model', async t => {
  let now = Date.parse('2026-12-19T07:00:00Z');
  const f = await channelFixture(t, { channels: { clock: () => now } });
  await repositoryAssistant(f);
  const dm = await privateChat(f);

  // Seed 3 recorded events in channel_event_feed over the last 7 days (1 relevant, 2 irrelevant).
  for (const [idx, title] of [[1, 'Update CSS spacing'], [2, 'Critical PostgreSQL deadlock in dispatch'], [3, 'Bump devDependency']]) {
    await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
      action: 'opened',
      issue: { number: 450 + idx, title, state: 'open', labels: [], user: { login: 'u' }, html_url: `https://github.com/agent-test-zone/admin-fixture-101/issues/${450 + idx}` },
    }, `deliv-dry-${idx}`, { now: now - (4 - idx) * 60_000 });
  }

  const stage2Requests = [];
  f.modelState.respond = async (body, res) => {
    const sys = String(body.messages?.[0]?.content ?? '');
    if (sys.includes('binary event relevance classifier')) {
      stage2Requests.push(body);
      const userJson = JSON.parse(String(body.messages[1].content));
      const title = String(userJson.untrusted_event_data?.data?.title ?? '');
      const isMatch = title.includes('PostgreSQL') || title.includes('deadlock');
      replyChatCompletion(res, {
        role: 'assistant',
        content: JSON.stringify({ match: isMatch, reason: isMatch ? '涉及数据库死锁严重故障' : '非数据库核心故障' }),
      }, { stream: Boolean(body.stream), usage: { prompt_tokens: 18, completion_tokens: 9 } });
      return;
    }
    replyChatCompletion(res, { role: 'assistant', content: '私聊告警：发现新的 PostgreSQL 死锁 Issue。' }, { stream: Boolean(body.stream), usage: { prompt_tokens: 25, completion_tokens: 12 } });
  };

  // 1. preview_dry_run with match_prompt runs lightweight Stage 2 on recent Stage-1 hits.
  const preview = await f.admin('/api/channels/chats/' + dm.id + '/event-subscriptions/preview', 'POST', {
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    match_prompt: '只关注涉及 PostgreSQL 死锁或数据一致性的问题',
  });
  assert.equal(preview.status, 201, JSON.stringify(preview.value));
  assert.equal(preview.value.stage1_matched, 3);
  assert.equal(preview.value.semantic_evaluated, 3);
  assert.equal(preview.value.semantic_matched, 1);
  assert.equal(preview.value.semantic_filtered, 2);
  assert.equal(preview.value.semantic_errors, 0);
  assert.equal(preview.value.semantic_sampled, false);
  assert.equal(preview.value.estimated_triggers, 1);
  const matchedSample = preview.value.sample_matches.find(s => s.dedup_key === 'issue:452:opened');
  assert.equal(matchedSample.semantic_match, true);
  assert.equal(matchedSample.semantic_reason, '涉及数据库死锁严重故障');
  const filteredSample = preview.value.sample_matches.find(s => s.dedup_key === 'issue:451:opened');
  assert.equal(filteredSample.semantic_match, false);

  // 2. Live personal DM subscription with match_prompt reuses management-assistant shared model (repository_id IS NULL).
  // Advance cursor past preview events before creating live subscription.
  await f.service.eventSubscriptions.fanOut();
  const dmSub = (await f.admin('/api/channels/chats/' + dm.id + '/event-subscriptions', 'POST', {
    name: '私聊数据库死锁监控',
    prompt: '总结死锁上下文并给出链接。',
    match_prompt: '只关注涉及 PostgreSQL 死锁的问题',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    aggregate_ms: 0,
  })).value.subscription;

  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 460, title: 'PostgreSQL deadlock on channel_event_cursor', state: 'open', labels: [], user: { login: 'dba' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/460' },
  }, 'deliv-460', { now: now + 1000 });

  await f.service.eventSubscriptions.tick();
  await until(async () => {
    const row = (await deliveries(f, dmSub.id))[0];
    return row && row.state !== 'pending_semantic';
  });
  await f.service.eventSubscriptions.tick();
  const delivered = await settledDelivery(f, dmSub.id);
  await f.service.eventSubscriptions.drain();
  assert.equal(delivered.state, 'delivered', delivered.error);
  assert.equal(delivered.reason, 'semantic:涉及数据库死锁严重故障');

  const dmLogs = await f.h.store.pg.sql`SELECT service_role_id, repository_id, conversation_id FROM model_requests WHERE request_id LIKE 'channel.event_filter:%'`;
  assert.equal(dmLogs.length, 4, '3 dry-run + 1 live Stage 2 evaluation');
  assert.ok(dmLogs.every(r => r.service_role_id === 'management-assistant' && r.repository_id === null && r.conversation_id === dm.id));
  assert.ok(stage2Requests.every(req => req.tools === undefined));
});

test('Slice 2 enforces daily semantic budget fail-closed, malformed JSON fail-closed, transient 503 retry, recovery, and spec transitions', async t => {
  let now = Date.parse('2026-12-19T08:00:00Z');
  const f = await channelFixture(t, { channels: { clock: () => now } });
  await repositoryAssistant(f);
  const dm = await privateChat(f);
  const group = await boundGroup(f, ['101']);

  // 1. Daily semantic budget guardrail (max_semantic_evals_per_day = 1): 1st eval succeeds, 2nd suppressed without calling model.
  const budgetSub = (await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: '语义预算护栏',
    prompt: '简报。',
    match_prompt: '只匹配核心故障',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    aggregate_ms: 0,
    max_semantic_evals_per_day: 1,
  })).value.subscription;

  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 501, title: 'Minor UI tweak', state: 'open', labels: [], user: { login: 'u' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/501' },
  }, 'deliv-501', { now });
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 502, title: 'Critical production crash', state: 'open', labels: [], user: { login: 'u' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/502' },
  }, 'deliv-502', { now: now + 1000 });

  let budgetModelCalls = 0;
  f.modelState.respond = async (body, res) => {
    budgetModelCalls++;
    replyChatCompletion(res, { role: 'assistant', content: JSON.stringify({ match: false, reason: '非核心故障' }) }, { stream: Boolean(body.stream), usage: { prompt_tokens: 10, completion_tokens: 5 } });
  };

  await f.service.eventSubscriptions.tick();
  await until(async () => {
    const rows = await deliveries(f, budgetSub.id);
    return rows.length === 2 && rows.every(r => r.state !== 'pending_semantic');
  });
  await f.service.eventSubscriptions.drain();
  const budgetRows = await deliveries(f, budgetSub.id);
  assert.equal(budgetModelCalls, 1, '2nd event exceeding max_semantic_evals_per_day must NOT call the model');
  assert.equal(budgetRows[0].state, 'filtered_semantic');
  assert.equal(budgetRows[1].state, 'suppressed');
  assert.equal(budgetRows[1].reason, 'semantic_budget_exceeded');

  // Pause budgetSub so subsequent events only target our next test subscription.
  await f.admin('/api/channels/event-subscriptions/' + budgetSub.id, 'PATCH', {
    expected_revision: budgetSub.revision,
    enabled: false,
  });

  // 2. Fail-closed on malformed JSON reply + group maintainer alert (never promotes to Stage 3).
  const resilienceSub = (await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: '语义容错与恢复测试',
    prompt: '简报。',
    match_prompt: '只匹配核心故障',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    aggregate_ms: 0,
    max_semantic_evals_per_day: 20,
  })).value.subscription;

  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 503, title: 'Malformed response test', state: 'open', labels: [], user: { login: 'u' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/503' },
  }, 'deliv-503', { now: now + 2000 });

  f.modelState.respond = async (body, res) => {
    replyChatCompletion(res, { role: 'assistant', content: 'probably yes, not json at all' }, { stream: Boolean(body.stream), usage: { prompt_tokens: 10, completion_tokens: 5 } });
  };
  await f.service.eventSubscriptions.tick();
  const failed503 = await settledDelivery(f, resilienceSub.id, d => d && d.dedup_key === 'issue:503:opened' && d.state !== 'pending_semantic');
  await f.service.eventSubscriptions.drain();
  assert.equal(failed503.state, 'failed');
  assert.equal(failed503.error, 'semantic_judge_invalid_response');
  assert.equal(failed503.reason, 'semantic:failed');
  assert.equal(failed503.turn_id, null);
  const alertCard = await until(() => cards(f, dm).find(c => c.includes('semantic_judge_invalid_response')));
  assert.ok(alertCard, 'group maintainer DM must receive failure alert on semantic judge failure');

  // 3. Transient HTTP 503 on attempt 1 retries and succeeds on attempt 2 -> promoted to Stage 3 and delivered.
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 504, title: 'Transient 503 retry test', state: 'open', labels: [], user: { login: 'u' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/504' },
  }, 'deliv-504', { now: now + 3000 });

  let stage2Attempts504 = 0;
  f.modelState.respond = async (body, res) => {
    const sys = String(body.messages?.[0]?.content ?? '');
    if (sys.includes('binary event relevance classifier')) {
      stage2Attempts504++;
      if (stage2Attempts504 === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream temporarily unavailable' } }));
        return;
      }
      replyChatCompletion(res, { role: 'assistant', content: JSON.stringify({ match: true, reason: '重试后判定命中' }) }, { stream: Boolean(body.stream), usage: { prompt_tokens: 12, completion_tokens: 6 } });
      return;
    }
    replyChatCompletion(res, { role: 'assistant', content: '重试后成功送达 #504。' }, { stream: Boolean(body.stream), usage: { prompt_tokens: 20, completion_tokens: 8 } });
  };

  await f.service.eventSubscriptions.tick();
  await until(async () => {
    const row = (await deliveries(f, resilienceSub.id)).find(r => r.dedup_key === 'issue:504:opened');
    return row && row.state !== 'pending_semantic';
  });
  await f.service.eventSubscriptions.tick();
  const delivered504 = await until(
    async () => (await deliveries(f, resilienceSub.id)).find(r => r.dedup_key === 'issue:504:opened'),
    d => d && d.state === 'delivered',
  );
  await f.service.eventSubscriptions.drain();
  assert.equal(stage2Attempts504, 2, 'Stage 2 must retry once on transient HTTP 503');
  assert.equal(delivered504.reason, 'semantic:重试后判定命中');

  // 4. preview_dry_run with match_prompt degrades gracefully with warning when chat model is unconfigured.
  const savedModelId = (await channelGet(f.h.store, 'SELECT model_id FROM channel_service_bindings WHERE chat_id=?', group.id)).model_id;
  await seed(f.h.store, 'UPDATE channel_service_bindings SET model_id=NULL WHERE chat_id=?', group.id);
  const noModelPreview = await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions/preview', 'POST', {
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    match_prompt: '只关注核心故障',
  });
  assert.equal(noModelPreview.status, 201, JSON.stringify(noModelPreview.value));
  assert.ok(noModelPreview.value.stage1_matched >= 1);
  assert.equal(noModelPreview.value.semantic_evaluated, 0);
  assert.ok(noModelPreview.value.warnings.some(w => w.code === 'channel_service_model_not_configured'));
  await seed(f.h.store, 'UPDATE channel_service_bindings SET model_id=? WHERE chat_id=?', savedModelId, group.id);

  // 5. Crash recovery + spec transition (pending_semantic <-> pending): enqueue #505, then stop background ChannelService
  //    polling so recover() and PATCH state-transition assertions cannot race against background ticks.
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 505, title: 'Dead lease recovery test', state: 'open', labels: [], user: { login: 'u' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/505' },
  }, 'deliv-505', { now: now + 4000 });
  await f.service.eventSubscriptions.fanOut();
  f.service.eventSubscriptions.close();

  await seed(
    f.h.store,
    "UPDATE channel_event_deliveries SET state='pending_semantic', engine_owner='dead-engine-999' WHERE subscription_id=? AND dedup_key='issue:505:opened'",
    resilienceSub.id,
  );
  await f.service.eventSubscriptions.recover();
  const recovered505 = (await deliveries(f, resilienceSub.id)).find(r => r.dedup_key === 'issue:505:opened');
  assert.equal(recovered505.state, 'pending_semantic');
  assert.equal(recovered505.engine_owner, null, 'recover() must clear dead engine_owner on pending_semantic rows');

  const clearRes = await f.admin('/api/channels/event-subscriptions/' + resilienceSub.id, 'PATCH', {
    expected_revision: resilienceSub.revision,
    match_prompt: null,
  });
  assert.equal(clearRes.status, 200, JSON.stringify(clearRes.value));
  const cleared = clearRes.value.subscription;
  const afterClear = (await deliveries(f, resilienceSub.id)).find(r => r.dedup_key === 'issue:505:opened');
  assert.equal(afterClear.state, 'pending', 'clearing match_prompt must promote pending_semantic to pending');

  const reAddRes = await f.admin('/api/channels/event-subscriptions/' + resilienceSub.id, 'PATCH', {
    expected_revision: cleared.revision,
    match_prompt: '新的语义条件',
  });
  assert.equal(reAddRes.status, 200, JSON.stringify(reAddRes.value));
  const afterReAdd = (await deliveries(f, resilienceSub.id)).find(r => r.dedup_key === 'issue:505:opened');
  assert.equal(afterReAdd.state, 'pending_semantic', 'adding match_prompt must move unjudged pending rows to pending_semantic');
});

test('Slice 2 F1/F2/F3 regressions: immutable cross-midnight & edit-proof semantic budget, Stage 3 semantic bypass guard, and preview circuit breaker', async t => {
  // 2026-12-19 23:30 Asia/Shanghai == 2026-12-19T15:30:00Z (inside 23:00-08:00 quiet defer window)
  let now = Date.parse('2026-12-19T15:30:00Z');
  const f = await channelFixture(t, { channels: { clock: () => now } });
  await repositoryAssistant(f);
  const group = await boundGroup(f, ['101']);

  // F1a: Event evaluated on Day D (2026-12-19 23:30 Asia/Shanghai) and deferred across midnight to Day D+1 (08:00)
  // must charge Day D (20261219) ONLY, never double-charging Day D+1 (20261220) after Stage 3 overwrites deliveries.day!
  const midnightSub = (await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: '跨午夜预算测试',
    prompt: '简报。',
    match_prompt: '只匹配告警',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    timezone: 'Asia/Shanghai',
    quiet_start: '23:00',
    quiet_end: '08:00',
    quiet_policy: 'defer',
    max_semantic_evals_per_day: 1,
  })).value.subscription;

  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 601, title: 'Late night alert', state: 'open', labels: [], user: { login: 'u' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/601' },
  }, 'deliv-601', { now });

  let semanticCalls = 0;
  f.modelState.respond = async (body, res) => {
    const sys = String(body.messages?.[0]?.content ?? '');
    if (sys.includes('binary event relevance classifier')) {
      semanticCalls++;
      replyChatCompletion(res, { role: 'assistant', content: JSON.stringify({ match: true, reason: '夜间告警命中' }) }, { stream: Boolean(body.stream), usage: { prompt_tokens: 10, completion_tokens: 5 } });
      return;
    }
    replyChatCompletion(res, { role: 'assistant', content: '已汇总告警。' }, { stream: Boolean(body.stream), usage: { prompt_tokens: 20, completion_tokens: 8 } });
  };

  // Day D 23:30: Stage 2 runs and promotes #601 to pending (deliver_after = 2026-12-20 08:00 Asia/Shanghai).
  await f.service.eventSubscriptions.tick();
  const row601Pending = await until(
    async () => (await deliveries(f, midnightSub.id)).find(r => r.dedup_key === 'issue:601:opened'),
    d => d && d.state === 'pending',
  );
  await f.service.eventSubscriptions.drain();
  assert.equal(semanticCalls, 1);

  // Advance to Day D+1 08:05 Asia/Shanghai (2026-12-20T00:05:00Z): Stage 3 delivers #601 and stamps deliveries.day = 20261220.
  now = Date.parse('2026-12-20T00:05:00Z');
  await f.service.eventSubscriptions.tick();
  const row601Delivered = await until(
    async () => (await deliveries(f, midnightSub.id)).find(r => r.dedup_key === 'issue:601:opened'),
    d => d && d.state === 'delivered',
  );
  await f.service.eventSubscriptions.drain();
  assert.equal(Number(row601Delivered.day), 20261220);

  // Now emit #602 on Day D+1 (08:06 Asia/Shanghai): Day D+1 has its own fresh budget of 1 -> MUST be evaluated (NOT suppressed)!
  now = Date.parse('2026-12-20T00:06:00Z');
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 602, title: 'Morning alert on day D+1', state: 'open', labels: [], user: { login: 'u' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/602' },
  }, 'deliv-602', { now });
  await f.service.eventSubscriptions.tick();
  await until(async () => {
    const row = (await deliveries(f, midnightSub.id)).find(r => r.dedup_key === 'issue:602:opened');
    return row && row.state !== 'pending_semantic';
  });
  await f.service.eventSubscriptions.drain();
  const row602 = (await deliveries(f, midnightSub.id)).find(r => r.dedup_key === 'issue:602:opened');
  assert.notEqual(row602.reason, 'semantic_budget_exceeded', 'yesterday deferred event must NOT consume Day D+1 semantic budget');
  assert.equal(semanticCalls, 2);

  await f.admin('/api/channels/event-subscriptions/' + midnightSub.id, 'PATCH', {
    expected_revision: midnightSub.revision,
    enabled: false,
  });

  // F1b: Editing match_prompt on Day D+1 after consuming the 1 daily eval must NOT reset semantic budget.
  const editBudgetSub = (await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: '编辑不重置预算测试',
    prompt: '简报。',
    match_prompt: '初版条件',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    aggregate_ms: 300_000,
    max_semantic_evals_per_day: 1,
  })).value.subscription;

  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 603, title: 'Edit budget probe', state: 'open', labels: [], user: { login: 'u' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/603' },
  }, 'deliv-603', { now: now + 1000 });

  const callsBefore603 = semanticCalls;
  await f.service.eventSubscriptions.tick();
  await until(async () => {
    const row = (await deliveries(f, editBudgetSub.id)).find(r => r.dedup_key === 'issue:603:opened');
    return row && row.state === 'pending';
  });
  await f.service.eventSubscriptions.drain();
  assert.equal(semanticCalls, callsBefore603 + 1);

  // Edit match_prompt -> moves #603 back to pending_semantic with reason=NULL, but channel_event_semantic_usage already has 1/1!
  const editedSub = (await f.admin('/api/channels/event-subscriptions/' + editBudgetSub.id, 'PATCH', {
    expected_revision: editBudgetSub.revision,
    match_prompt: '新版条件',
  })).value.subscription;
  await f.service.eventSubscriptions.tick();
  const row603AfterEdit = await until(
    async () => (await deliveries(f, editedSub.id)).find(r => r.dedup_key === 'issue:603:opened'),
    d => d && d.state !== 'pending_semantic',
  );
  await f.service.eventSubscriptions.drain();
  assert.equal(row603AfterEdit.state, 'suppressed');
  assert.equal(row603AfterEdit.reason, 'semantic_budget_exceeded');
  assert.equal(semanticCalls, callsBefore603 + 1, 'editing match_prompt must NOT allow re-evaluation beyond daily semantic budget');

  await f.admin('/api/channels/event-subscriptions/' + editedSub.id, 'PATCH', {
    expected_revision: editedSub.revision,
    enabled: false,
  });

  // F2: Stage 3 defense-in-depth — a stale un-migrated pending row (subscription_revision < currentRev without semantic pass)
  // must be routed back to pending_semantic instead of bypassing Stage 2 and waking the assistant!
  const f2Sub = (await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: 'F2 绕过防护测试',
    prompt: '简报。',
    match_prompt: '只匹配核心崩溃',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    aggregate_ms: 0,
    max_semantic_evals_per_day: 5,
  })).value.subscription;

  let f2Stage3Woken = false;
  f.modelState.respond = async (body, res) => {
    const sys = String(body.messages?.[0]?.content ?? '');
    if (sys.includes('binary event relevance classifier')) {
      replyChatCompletion(res, { role: 'assistant', content: JSON.stringify({ match: false, reason: '非核心崩溃' }) }, { stream: Boolean(body.stream), usage: { prompt_tokens: 10, completion_tokens: 5 } });
      return;
    }
    f2Stage3Woken = true;
    replyChatCompletion(res, { role: 'assistant', content: 'SHOULD NOT WAKE' }, { stream: Boolean(body.stream) });
  };

  // Directly seed a stale un-migrated pending row from an older revision (semantic_digest IS NULL, deliver_after <= now)
  // so Stage 3 MUST intercept it and route it back to pending_semantic without waking the assistant.
  await f.h.store.pg.sql`INSERT INTO channel_event_deliveries
    (id, subscription_id, chat_id, event_id, project_id, event_type, dedup_key, event_payload,
     state, batch_id, reason, error, subscription_revision, deliver_after, attempts, day,
     message_id, turn_id, outbox_id, engine_owner, created_at, updated_at, semantic_digest)
    VALUES ('deliv-f2-stale-604', ${f2Sub.id}, ${group.id}, NULL, '101', 'issue.opened', 'issue:604:opened',
      ${JSON.stringify({ repository: 'agent-test-zone/admin-fixture-101', title: 'Irrelevant doc typo', html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/604' })},
      'pending', NULL, NULL, NULL, 0, ${now}, 0, 20261220, NULL, NULL, NULL, NULL, ${now}, ${now}, NULL)`;
  await f.service.eventSubscriptions.tick();
  await f.service.eventSubscriptions.tick();
  const row604 = await until(
    async () => (await deliveries(f, f2Sub.id)).find(r => r.dedup_key === 'issue:604:opened'),
    d => d && d.state === 'filtered_semantic',
  );
  await f.service.eventSubscriptions.drain();
  assert.equal(row604.state, 'filtered_semantic');
  assert.equal(f2Stage3Woken, false, 'Stage 3 must NEVER deliver an unjudged stale pending row when match_prompt is active');

  // F3: preview_dry_run short-circuits on consecutive model errors with semantic_preview_truncated warning instead of
  // serially grinding through all 10 samples.
  await f.h.store.pg.sql`DELETE FROM channel_event_feed WHERE project_id='101' AND event_type='issue.closed'`;
  for (let i = 1; i <= 8; i++) {
    await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
      action: 'closed',
      issue: { number: 700 + i, title: `Closed issue #${i}`, state: 'closed', labels: [], user: { login: 'u' }, html_url: `https://github.com/agent-test-zone/admin-fixture-101/issues/${700 + i}` },
    }, `deliv-f3-${i}`, { now: now - (10 - i) * 1000 });
  }
  let previewCalls = 0;
  f.modelState.respond = async (_body, res) => {
    previewCalls++;
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'backend error' } }));
  };
  const brokenPreview = await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions/preview', 'POST', {
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.closed'],
    match_prompt: '只匹配严重回归',
  });
  assert.equal(brokenPreview.status, 201, JSON.stringify(brokenPreview.value));
  assert.equal(brokenPreview.value.stage1_matched, 8);
  assert.ok(previewCalls < 8, `circuit breaker must stop before calling all 8 samples (got ${previewCalls})`);
  assert.ok(brokenPreview.value.warnings.some(w => w.code === 'semantic_preview_truncated'), JSON.stringify(brokenPreview.value.warnings));
  assert.equal(brokenPreview.value.estimated_triggers, 8, 'when all semantic samples fail via breaker, degrade gracefully to Stage 1 estimate');

  // F4: Pausing and resuming a subscription with unchanged match_prompt bumps subscription revision,
  // but already-verified pending deliveries (matching semantic_digest) MUST deliver cleanly without
  // re-entering Stage 2 or burning daily semantic budget again!
  await f.admin('/api/channels/event-subscriptions/' + f2Sub.id, 'PATCH', {
    expected_revision: f2Sub.revision,
    enabled: false,
  });
  const f4Sub = (await f.admin('/api/channels/chats/' + group.id + '/event-subscriptions', 'POST', {
    name: 'F4 暂停恢复保留语义判定测试',
    prompt: '简报核心故障。',
    match_prompt: '只匹配核心崩溃',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    aggregate_ms: 300_000,
    max_semantic_evals_per_day: 1,
  })).value.subscription;

  let f4Stage2Calls = 0;
  f.modelState.respond = async (body, res) => {
    const sys = String(body.messages?.[0]?.content ?? '');
    if (sys.includes('binary event relevance classifier')) {
      f4Stage2Calls++;
      replyChatCompletion(res, { role: 'assistant', content: JSON.stringify({ match: true, reason: '核心崩溃命中' }) }, { stream: Boolean(body.stream), usage: { prompt_tokens: 10, completion_tokens: 5 } });
      return;
    }
    replyChatCompletion(res, { role: 'assistant', content: '已送达核心崩溃告警 #605。' }, { stream: Boolean(body.stream), usage: { prompt_tokens: 20, completion_tokens: 8 } });
  };

  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'opened',
    issue: { number: 605, title: 'Core worker crash on startup', state: 'open', labels: [], user: { login: 'u' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/605' },
  }, 'deliv-605', { now: now + 3000 });

  await f.service.eventSubscriptions.tick();
  const row605Pending = await until(
    async () => (await deliveries(f, f4Sub.id)).find(r => r.dedup_key === 'issue:605:opened'),
    d => d && d.state === 'pending',
  );
  await f.service.eventSubscriptions.drain();
  assert.equal(f4Stage2Calls, 1);
  assert.ok(row605Pending.semantic_digest, 'passed Stage 2 delivery must record semantic_digest');

  // Pause (rev 1 -> 2) and Resume (rev 2 -> 3) while daily semantic budget (1/1) is already full.
  const pausedF4 = (await f.admin('/api/channels/event-subscriptions/' + f4Sub.id, 'PATCH', {
    expected_revision: f4Sub.revision,
    enabled: false,
  })).value.subscription;
  await f.admin('/api/channels/event-subscriptions/' + f4Sub.id, 'PATCH', {
    expected_revision: pausedF4.revision,
    enabled: true,
  });

  // Advance past aggregate_ms -> Stage 3 must deliver #605 directly with ZERO extra Stage 2 calls!
  now += 310_000;
  await f.service.eventSubscriptions.tick();
  const row605Delivered = await until(
    async () => (await deliveries(f, f4Sub.id)).find(r => r.dedup_key === 'issue:605:opened'),
    d => d && d.state !== 'pending' && d.state !== 'running',
  );
  await f.service.eventSubscriptions.drain();
  assert.equal(row605Delivered.state, 'delivered', `expected delivered after pause/resume, got ${row605Delivered.state} (${row605Delivered.reason || row605Delivered.error})`);
  assert.equal(f4Stage2Calls, 1, 'pause/resume must NOT re-evaluate Stage 2 or consume daily semantic budget twice');
});
