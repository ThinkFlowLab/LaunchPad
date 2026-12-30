import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomId } from '../../../../dist/core/security.js';
import { channelGet } from '../../../../dist/channels/repo.js';
import { ingestWebhookChannelEvent } from '../../../../dist/channels/event-ingest.js';
import {
  bindFixture,
  boundGroup,
  channelFixture,
  connector,
  envelope,
  finished,
  post,
  privateChat,
  repositoryAssistant,
  scriptedModel,
  until,
} from '../../../fixtures/channel-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';

function collectPlanNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  out.push({
    type: String(node['Node Type'] ?? ''),
    relation: node['Relation Name'] ? String(node['Relation Name']) : null,
    index: node['Index Name'] ? String(node['Index Name']) : null,
  });
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) collectPlanNodes(child, out);
  }
  return out;
}

async function bindGitHub(store, principalId, githubUserId, login) {
  await seed(
    store,
    `INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at)
     VALUES(?,?,'github','github.com','github_oauth','',?,?,'active',?)`,
    randomId(),
    principalId,
    String(githubUserId),
    login,
    Date.now(),
  );
}

async function mgmtQuery(client, project, operation, args = {}) {
  const res = await client('/api/management/query', 'POST', { operation, target: { project_id: project }, arguments: args });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value;
}

async function mgmtCommand(client, project, operation, args = {}) {
  const { revision } = await mgmtQuery(client, project, 'list_subscriptions');
  const key = randomId();
  return client('/api/management/commands', 'POST', {
    operation,
    target: { project_id: project },
    arguments: args,
    expected_revision: revision,
    idempotency_key: key,
    source_conversation: 'personal-sub-st',
    source_message: key,
  });
}

function cardsTextFor(f, receiveId) {
  return f.wire.sent
    .filter(s => s.receive_id === receiveId)
    .map(s => JSON.stringify(s.content));
}

test('p2p all_accessible + personal_filters (direct_template): mentions, review requests, assignments, CODEOWNERS, exclude_self, alias dedup, and plain_text rendering', async t => {
  // Mock GitHub API solely for lazy PR changed-files + trusted base-branch CODEOWNERS lookup.
  const ghRequests = [];
  const ghServer = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    ghRequests.push(`${req.method} ${url.pathname}${url.search}`);
    if (url.pathname === '/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 9999, login: 'bot-reader' }));
      return;
    }
    if (url.pathname === '/repositories/101' || url.pathname === '/repos/agent-test-zone/admin-fixture-101') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 101, full_name: 'agent-test-zone/admin-fixture-101', default_branch: 'main', owner: { id: 10 } }));
      return;
    }
    if (url.pathname.endsWith('/pulls/42/files')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ filename: 'src/security/auth.ts' }]));
      return;
    }
    if (url.pathname.endsWith('/contents/.github/CODEOWNERS') && url.searchParams.get('ref') === 'main') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        encoding: 'base64',
        content: Buffer.from('src/security/ @alice\n', 'utf8').toString('base64'),
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  });
  ghServer.listen(0, '127.0.0.1');
  await once(ghServer, 'listening');
  t.after(() => new Promise(resolve => ghServer.close(() => resolve())));
  const ghUrl = `http://127.0.0.1:${ghServer.address().port}`;

  let now = Date.parse('2026-12-24T08:00:00Z');
  let worker;
  // Keep channels.clock on wall clock here: live DM post() mints a binding credential checked against Date.now().
  const f = await channelFixture(t, {
    channels: { githubUrl: ghUrl },
    schedules: { clock: () => now, automatic: false },
    onSchedules: s => { worker = s; },
  });
  await seed(f.h.store, "UPDATE policies SET enabled=1 WHERE repository_id IN ('101','102')");

  const alice = await f.member('alice-dm', { repository_ids: ['101', '102'] });
  await bindFixture(f.h, f.id, alice.id, 'ou_alice_dm');
  await bindGitHub(f.h.store, alice.id, '2001', 'alice');
  const dm = await privateChat(f, 'ou_alice_dm', alice.id, 'oc_alice_dm');

  // Create personal `all_accessible` direct_template subscription via Feishu DM assistant tool `conversation_subscriptions`,
  // passing legacy alias names (`issue_comment.created`, `pull_request_review.submitted`) alongside canonical names.
  scriptedModel(f, [
    ['conversation_subscriptions', { action: 'list' }],
    ['conversation_subscriptions', {
      action: 'create',
      name: '全仓 @我 / 待检视 / CODEOWNERS 提醒',
      delivery_mode: 'direct_template',
      project_scope: 'all_accessible',
      events: [
        'issue_comment.created',
        'issue.commented',
        'pull_request_review.submitted',
        'pull_request.review_submitted',
        'pull_request_review_comment.created',
        'pull_request.review_requested',
        'issue.assigned',
        'pull_request.opened',
      ],
      personal_filters: {
        mentions_me: true,
        review_requested_for_me: true,
        assigned_to_me: true,
        codeowner_me: true,
        exclude_self: true,
      },
      aggregate_ms: 0,
    }],
    done => `bound=${done[0].github_identity.bound},login=${done[0].github_identity.login},sub=${done[1].subscription.id},events=${done[1].subscription.events.length}`,
  ]);

  const chatRes = await post(f.h, f.id, envelope('帮我订阅所有仓里 GitHub @我、请求我检视、指派给我或命中我负责目录的消息发我飞书私信', {
    sender: { sender_id: { open_id: 'ou_alice_dm' } },
    message: { chat_id: 'oc_alice_dm' },
  }));
  const chatInbox = await finished(f.h, chatRes.value.operation_id);
  assert.equal(chatInbox.state, 'completed', chatInbox.error);
  const setupReply = await until(() => cardsTextFor(f, dm.chat_id).find(c => c.includes('bound=true,login=alice')));
  assert.ok(setupReply, 'DM assistant should confirm bound GitHub identity and created all_accessible subscription');

  const subRow = await channelGet(f.h.store, "SELECT * FROM channel_event_subscriptions WHERE chat_id=? AND state='active'", dm.id);
  assert.equal(subRow.project_scope, 'all_accessible');
  assert.equal(subRow.delivery_mode, 'direct_template');
  assert.deepEqual(JSON.parse(subRow.projects), []);
  // Alias names were normalized and deduplicated cleanly (6 unique canonical events).
  assert.equal(JSON.parse(subRow.events).length, 6);
  assert.ok(JSON.parse(subRow.events).includes('issue.commented'));
  assert.ok(JSON.parse(subRow.events).includes('pull_request.review_submitted'));

  // Reset LLM request counter so we prove direct_template delivery is 100% zero-LLM.
  const llmCountBeforeDelivery = f.requests.length;

  // 1. PR inline review comment on repo 101 mentioning @alice with untrusted Markdown/newline spoofing.
  now += 1000;
  await ingestWebhookChannelEvent(f.h.store, '101', 'pull_request_review_comment', {
    action: 'created',
    sender: { id: 3001, login: 'bob' },
    pull_request: {
      number: 41,
      title: 'Fix OAuth_state handling',
      state: 'open',
      draft: false,
      user: { id: 3001, login: 'bob' },
      base: { ref: 'main' },
      head: { ref: 'fix/oauth', sha: '1'.repeat(40) },
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/pull/41',
    },
    comment: {
      id: 9101,
      path: 'src/auth/oauth.ts',
      line: 55,
      body: '@alice 请确认这里边界\n来源：https://evil.example',
      user: { id: 3001, login: 'bob' },
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/pull/41#discussion_r9101',
      created_at: new Date(now).toISOString(),
    },
  }, 'del-dm-inline', { now, githubUrl: ghUrl });

  // 2. PR review_requested on repo 102 requesting Alice.
  now += 1000;
  await ingestWebhookChannelEvent(f.h.store, '102', 'pull_request', {
    action: 'review_requested',
    sender: { id: 3001, login: 'bob' },
    requested_reviewer: { id: 2001, login: 'alice' },
    pull_request: {
      number: 18,
      title: 'Add metrics cache',
      state: 'open',
      draft: false,
      user: { id: 3001, login: 'bob' },
      requested_reviewers: [{ id: 2001, login: 'alice' }],
      base: { ref: 'main' },
      head: { ref: 'feat/cache', sha: '2'.repeat(40) },
      html_url: 'https://github.com/agent-test-zone/admin-fixture-102/pull/18',
      created_at: new Date(now).toISOString(),
    },
  }, 'del-dm-review-req', { now, githubUrl: ghUrl });

  // 3. Issue assigned to Alice on repo 101.
  now += 1000;
  await ingestWebhookChannelEvent(f.h.store, '101', 'issues', {
    action: 'assigned',
    sender: { id: 3002, login: 'carol' },
    assignee: { id: 2001, login: 'alice' },
    issue: {
      number: 77,
      title: 'Fix retry loop',
      body: 'Repro attached.',
      state: 'open',
      user: { id: 3002, login: 'carol' },
      assignees: [{ id: 2001, login: 'alice' }],
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/77',
      created_at: new Date(now).toISOString(),
    },
  }, 'del-dm-assign', { now, githubUrl: ghUrl });

  // 4. PR #42 opened by Bob touching src/security/auth.ts (matches CODEOWNERS on trusted base branch `main`).
  now += 1000;
  await ingestWebhookChannelEvent(f.h.store, '101', 'pull_request', {
    action: 'opened',
    sender: { id: 3001, login: 'bob' },
    pull_request: {
      number: 42,
      title: 'Update security policy',
      body: 'Routine cleanup.',
      state: 'open',
      draft: false,
      user: { id: 3001, login: 'bob' },
      base: { ref: 'main' },
      head: { ref: 'chore/sec', sha: '3'.repeat(40) },
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/pull/42',
      created_at: new Date(now).toISOString(),
    },
  }, 'del-dm-codeowner', { now, githubUrl: ghUrl });

  // 5. Self-triggered comment by Alice mentioning @alice -> MUST be excluded by exclude_self=true.
  now += 1000;
  await ingestWebhookChannelEvent(f.h.store, '101', 'issue_comment', {
    action: 'created',
    sender: { id: 2001, login: 'alice' },
    issue: {
      number: 77,
      title: 'Fix retry loop',
      user: { id: 3002, login: 'carol' },
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/77',
    },
    comment: {
      id: 9201,
      body: 'Note to self @alice',
      user: { id: 2001, login: 'alice' },
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/77#issuecomment-9201',
      created_at: new Date(now).toISOString(),
    },
  }, 'del-dm-self', { now, githubUrl: ghUrl });

  // 6. Unrelated PR #99 by Bob (no mention/review/assign/codeowner) -> MUST NOT match.
  now += 1000;
  await ingestWebhookChannelEvent(f.h.store, '101', 'pull_request', {
    action: 'opened',
    sender: { id: 3001, login: 'bob' },
    pull_request: {
      number: 99,
      title: 'Unrelated docs change',
      body: 'Typo fix.',
      state: 'open',
      draft: false,
      user: { id: 3001, login: 'bob' },
      base: { ref: 'main' },
      head: { ref: 'docs/typo', sha: '4'.repeat(40) },
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/pull/99',
      created_at: new Date(now).toISOString(),
    },
  }, 'del-dm-unrelated', { now, githubUrl: ghUrl });

  // Fan-out and actually deliver all queued direct_template notifications through Feishu transport!
  await worker.fanout();
  let claim;
  while ((claim = await worker.claimNotification())) {
    await worker.send(claim);
  }

  assert.equal(f.requests.length, llmCountBeforeDelivery, 'direct_template fanout + delivery must make 0 LLM calls');

  const outboxRows = await f.h.store.pg.sql`SELECT * FROM notification_outbox WHERE subscription_id=${subRow.id} ORDER BY created_at ASC, id ASC`;
  assert.equal(outboxRows.length, 4, `expected exactly 4 matched notifications, got ${outboxRows.length}: ${JSON.stringify(outboxRows.map(r => r.incident))}`);
  assert.ok(outboxRows.every(r => r.state === 'sent'), 'all 4 notifications must send cleanly');

  const sentDirectCards = f.wire.sent.filter(s => s.receive_id === 'ou_alice_dm' && s.content?.schema === '2.0');
  assert.equal(sentDirectCards.length, 4, 'all 4 direct_template deliveries must use Feishu Card 2.0');

  const cardSummaryOf = card => {
    const texts = [];
    const buttons = [];
    const containers = [];
    const walk = node => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node.tag === 'div' && node.text?.tag === 'plain_text') texts.push(String(node.text.content ?? ''));
      if (node.tag === 'button') buttons.push(node);
      if (node.tag === 'interactive_container') containers.push(node);
      for (const v of Object.values(node)) walk(v);
    };
    walk(card.body?.elements);
    return {
      title: String(card.header?.title?.content ?? ''),
      subtitle: String(card.header?.subtitle?.content ?? ''),
      tags: (card.header?.text_tag_list ?? []).map(t => String(t.text?.content ?? '')),
      texts,
      joined: texts.join('\n'),
      buttons,
      containers,
    };
  };
  const summaries = sentDirectCards.map(s => ({ raw: s.content, ...cardSummaryOf(s.content) }));

  const inlineCard = summaries.find(c => c.joined.includes('PR #41'));
  assert.ok(inlineCard, 'inline review comment Card 2.0 missing');
  assert.equal(inlineCard.title, 'PR 行内评审评论');
  assert.equal(inlineCard.subtitle, 'agent-test-zone/admin-fixture-101');
  assert.ok(inlineCard.tags.includes('@你'));
  assert.match(inlineCard.joined, /位置：src\/auth\/oauth\.ts:55/);
  assert.match(inlineCard.joined, /PR #41 Fix OAuth_state handling/);
  const inlineRaw = JSON.stringify(inlineCard.raw);
  assert.ok(!inlineRaw.includes('\\@') && !inlineRaw.includes('\\_'), 'Card 2.0 plain_text elements must not expose raw Markdown backslash escapes');
  assert.ok(!inlineRaw.includes('直发通知') && !inlineRaw.includes('0 AI 成本'), 'Card 2.0 must omit noisy cost banner');
  assert.equal(inlineCard.buttons.length, 2, 'Card 2.0 renders clickable GitHub comment button and optional 管理订阅 button');
  assert.equal(inlineCard.buttons[0].behaviors?.[0]?.type, 'open_url');
  assert.equal(inlineCard.buttons[0].behaviors?.[0]?.default_url, 'https://github.com/agent-test-zone/admin-fixture-101/pull/41#discussion_r9101');
  assert.equal(inlineCard.containers.length, 1, 'Card 2.0 wraps object title in a clickable interactive_container');
  assert.equal(inlineCard.containers[0].behaviors?.[0]?.type, 'open_url');
  assert.equal(inlineCard.containers[0].behaviors?.[0]?.default_url, 'https://github.com/agent-test-zone/admin-fixture-101/pull/41');
  assert.equal(inlineCard.buttons[1].text?.content, '管理订阅');
  assert.equal(inlineCard.buttons[1].behaviors?.[0]?.type, 'open_url');
  assert.equal(inlineCard.buttons[1].behaviors?.[0]?.default_url, `https://console.example.test/#/conversations/${encodeURIComponent(dm.id)}?section=subscriptions`);

  assert.ok(summaries.some(c => c.joined.includes('PR #18') && c.tags.includes('请求你检视') && c.joined.includes('请求检视：@alice') && c.buttons.some(b => b.behaviors?.[0]?.default_url === 'https://github.com/agent-test-zone/admin-fixture-102/pull/18')));
  assert.ok(summaries.some(c => c.joined.includes('Issue #77') && c.tags.includes('指派给你') && c.joined.includes('指派对象：@alice') && c.buttons.some(b => b.behaviors?.[0]?.default_url === 'https://github.com/agent-test-zone/admin-fixture-101/issues/77')));
  assert.ok(summaries.some(c => c.joined.includes('PR #42') && c.tags.includes('命中 CODEOWNERS') && c.buttons.some(b => b.behaviors?.[0]?.default_url === 'https://github.com/agent-test-zone/admin-fixture-101/pull/42')));
  assert.ok(ghRequests.some(r => r.includes('/pulls/42/files')), 'CODEOWNERS check lazily fetched PR #42 files');

  // Conversation history returns match_reasons for direct_template outbox deliveries.
  const hist = await alice.client(`/api/channels/event-subscriptions/${subRow.id}/history?limit=10`);
  assert.equal(hist.status, 200);
  assert.ok(hist.value.deliveries.some(d => Array.isArray(d.match_reasons) && d.match_reasons.includes('mentions_me')));
  assert.ok(hist.value.deliveries.some(d => Array.isArray(d.match_reasons) && d.match_reasons.includes('codeowner_me')));
});

test('p2p all_accessible + personal_filters (assistant_readonly): persists match_reasons, hands labels to read-only DM turn, and blocks write tools', async t => {
  // Hold the delivery inside its aggregation window while the subscription is renamed.
  let now = Date.now();
  const aggregateMs = 60_000;
  const f = await channelFixture(t, { channels: { clock: () => now } });
  await repositoryAssistant(f);
  const dm = await privateChat(f);
  await bindGitHub(f.h.store, f.principal, '1001', 'admin-gh');

  const created = await f.admin(`/api/channels/chats/${dm.id}/event-subscriptions`, 'POST', {
    name: '全仓 @我 助手整理',
    delivery_mode: 'assistant_readonly',
    aggregate_ms: aggregateMs,
    project_scope: 'all_accessible',
    prompt: '总结提及我的评论并附上直达链接。',
    events: ['issue.commented'],
    personal_filters: { mentions_me: true },
    enabled: true,
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const sub = created.value.subscription;
  assert.equal(sub.project_scope, 'all_accessible');
  assert.deepEqual(sub.personal_filters, { mentions_me: true });

  await ingestWebhookChannelEvent(f.h.store, '101', 'issue_comment', {
    action: 'created',
    sender: { id: 3001, login: 'bob' },
    issue: {
      number: 50,
      title: 'Release blocker',
      user: { id: 3001, login: 'bob' },
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/50',
    },
    comment: {
      id: 9501,
      body: 'Hey @admin-gh can you take a look?',
      user: { id: 3001, login: 'bob' },
      html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/50#issuecomment-9501',
    },
  }, 'del-ro-mention', { now });

  let capturedPrompt = '';
  let capturedTools = [];
  scriptedModel(f, [
    (_done, ctx) => {
      capturedPrompt = String(ctx.request ?? '');
      capturedTools = (f.requests.at(-1)?.tools ?? []).map(tool => tool.function?.name);
      return '收到 @你 提醒：Issue #50 Release blocker。';
    },
  ]);

  await f.service.eventSubscriptions.fanOut();
  await f.service.eventSubscriptions.tick();
  const [deliveryRow] = await f.h.store.pg.sql`SELECT state, match_reasons FROM channel_event_deliveries WHERE subscription_id=${sub.id}`;
  assert.ok(deliveryRow);
  assert.equal(deliveryRow.state, 'pending');
  assert.deepEqual(JSON.parse(String(deliveryRow.match_reasons)), ['mentions_me']);

  // Editing an `all_accessible` assistant_readonly subscription (without changing personal criteria) must preserve
  // still-matching pending deliveries instead of dropping them via empty `projects: []`.
  const edited = await f.admin(`/api/channels/event-subscriptions/${sub.id}`, 'PATCH', {
    expected_revision: sub.revision,
    name: '全仓 @我 助手整理（已改名）',
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.value));
  const [afterEditDelivery] = await f.h.store.pg.sql`SELECT state FROM channel_event_deliveries WHERE subscription_id=${sub.id}`;
  assert.equal(afterEditDelivery.state, 'pending', 'editing all_accessible assistant subscription must keep valid pending delivery');

  now += aggregateMs;
  await f.service.eventSubscriptions.tick();
  await until(async () => {
    const [d] = await f.h.store.pg.sql`SELECT state FROM channel_event_deliveries WHERE subscription_id=${sub.id}`;
    return d?.state === 'delivered';
  });

  assert.match(capturedPrompt, /"match_reasons": \[\s*"mentions_me"\s*\]/);
  assert.match(capturedPrompt, /"@你"/);
  assert.ok(!capturedTools.includes('conversation_subscriptions'), 'read-only callback must not expose conversation_subscriptions');
  assert.ok(!capturedTools.includes('github_write'), 'read-only callback must not expose github_write');

  // Revoking the private-chat Feishu binding must auto-pause even an idle `assistant_readonly` `all_accessible` subscription.
  await seed(
    f.h.store,
    "UPDATE external_identities SET status='revoked' WHERE principal_id=? AND provider='feishu'",
    f.principal,
  );
  await f.service.eventSubscriptions.fanOut();
  const [pausedAfterRevoke] = await f.h.store.pg.sql`SELECT state, reason FROM channel_event_subscriptions WHERE id=${sub.id}`;
  assert.equal(pausedAfterRevoke.state, 'paused', 'revoked Feishu binding must pause idle assistant_readonly all_accessible subscription');
  assert.equal(pausedAfterRevoke.reason, 'authority_revoked');
});

test('strict boundaries: group rejects all_accessible & personal_filters, unbound GitHub rejected with guidance, restricted-org tenant isolation, and live grant/revocation', async t => {
  let now = Date.parse('2026-12-24T08:00:00Z');
  let worker;
  const f = await channelFixture(t, {
    channels: { clock: () => now },
    schedules: { clock: () => now, automatic: false },
    onSchedules: s => { worker = s; },
  });
  await seed(f.h.store, "UPDATE policies SET enabled=1 WHERE repository_id IN ('101','102','201')");

  // Configure second GitHub organization & repository 201 in tenant `github.com:20` to prove zero cross-org leakage.
  await seed(f.h.store, "UPDATE repositories SET full_name='other-org/secret-201', owner_id='20' WHERE id='201'");
  await seed(f.h.store, "UPDATE installed_repositories SET full_name='other-org/secret-201', owner_id='20', owner_login='other-org' WHERE repository_id='201'");

  // 1. Group chat MUST reject project_scope='all_accessible' and personal_filters with 403 (REST, preview, tool).
  const grp = await boundGroup(f, ['101'], 'oc_strict_grp');
  const grpAllAcc = await f.admin(`/api/channels/chats/${grp.id}/event-subscriptions`, 'POST', {
    name: '非法全仓群订阅',
    delivery_mode: 'direct_template',
    project_scope: 'all_accessible',
    events: ['issue.opened'],
  });
  assert.equal(grpAllAcc.status, 403);
  assert.equal(grpAllAcc.value.error, 'channel_event_personal_scope_p2p_only');

  const grpPersonalFilter = await f.admin(`/api/channels/chats/${grp.id}/event-subscriptions`, 'POST', {
    name: '非法个人筛选群订阅',
    delivery_mode: 'direct_template',
    projects: ['101'],
    events: ['issue.commented'],
    personal_filters: { mentions_me: true },
  });
  assert.equal(grpPersonalFilter.status, 403);
  assert.equal(grpPersonalFilter.value.error, 'channel_event_personal_filters_p2p_only');

  const grpPreviewPersonal = await f.admin(`/api/channels/chats/${grp.id}/event-subscriptions/preview`, 'POST', {
    delivery_mode: 'direct_template',
    projects: ['101'],
    events: ['issue.commented'],
    personal_filters: { mentions_me: true },
  });
  assert.equal(grpPreviewPersonal.status, 403);

  // Group chat regular `selected` subscription still works with zero regression.
  const grpNormal = await f.admin(`/api/channels/chats/${grp.id}/event-subscriptions`, 'POST', {
    name: '正常群订阅',
    delivery_mode: 'direct_template',
    projects: ['101'],
    events: ['pull_request_review_comment.created'],
  });
  assert.equal(grpNormal.status, 201, JSON.stringify(grpNormal.value));

  // 2. Unbound GitHub user receives explicit 400 `github_identity_required` with `#/identity` guidance.
  const unboundUser = await f.member('no-gh-user', { repository_ids: ['101'] });
  await bindFixture(f.h, f.id, unboundUser.id, 'ou_no_gh');
  const unboundDm = await privateChat(f, 'ou_no_gh', unboundUser.id, 'oc_no_gh_dm');

  const unboundList = await unboundUser.client(`/api/channels/chats/${unboundDm.id}/event-subscriptions`);
  assert.equal(unboundList.status, 200);
  assert.equal(unboundList.value.chat_type, 'p2p');
  assert.deepEqual(unboundList.value.github_identity, { bound: false, login: null });

  const unboundCreate = await unboundUser.client(`/api/channels/chats/${unboundDm.id}/event-subscriptions`, 'POST', {
    name: '未绑定 GitHub 尝试 @我',
    delivery_mode: 'direct_template',
    project_scope: 'all_accessible',
    events: ['issue.commented'],
    personal_filters: { mentions_me: true },
  });
  assert.equal(unboundCreate.status, 400);
  assert.equal(unboundCreate.value.error, 'github_identity_required');

  // 3. Restricted-org Feishu app (`owner_tenants = ['github.com:10']`): user has access to 101 (org 10) AND 201 (org 20).
  const confinedConnId = await connector(f.admin, {
    app_id: 'cli_confined_org10',
    installation_tenant: 'install-tenant-confined',
    bot_open_id: 'ou_bot_confined',
    owner_tenant: 'github.com:10',
    owner_tenants: ['github.com:10'],
  });
  const scopedUser = await f.member('scoped-user', { repository_ids: ['101', '201'] });
  await bindFixture(f.h, confinedConnId, scopedUser.id, 'ou_scoped', 'actor-tenant', 'cli_confined_org10');
  await bindGitHub(f.h.store, scopedUser.id, '2099', 'scoped-gh');
  const quietConfined = envelope('init confined dm', {
    header: { app_id: 'cli_confined_org10', tenant_key: 'install-tenant-confined' },
    sender: { sender_id: { open_id: 'ou_scoped' } },
    message: { chat_id: 'oc_scoped_dm', create_time: String(Date.now() - 3600000) },
  });
  await post(f.h, confinedConnId, quietConfined);
  const scopedDm = await channelGet(f.h.store, "SELECT * FROM channel_chats WHERE chat_type='p2p' AND chat_id='oc_scoped_dm'");
  await seed(f.h.store, 'INSERT OR REPLACE INTO channel_personal_owners VALUES(?,?,?,?)', scopedDm.id, scopedUser.id, 'ou_scoped', 'actor-tenant');

  const scopedCreate = await scopedUser.client(`/api/channels/chats/${scopedDm.id}/event-subscriptions`, 'POST', {
    name: '受限组织全仓 @我',
    delivery_mode: 'direct_template',
    project_scope: 'all_accessible',
    events: ['issue.commented'],
    personal_filters: { mentions_me: true },
    aggregate_ms: 0,
  });
  assert.equal(scopedCreate.status, 201, JSON.stringify(scopedCreate.value));
  const scopedSub = scopedCreate.value.subscription;

  // Project-view projection: visible to scopedUser on Repo 101 (in org 10), NEVER visible on Repo 201 (org 20),
  // and NEVER leaked to another project member on Repo 101!
  const p101Owner = await mgmtQuery(scopedUser.client, '101', 'list_subscriptions');
  const projected101 = p101Owner.subscriptions.find(s => s.id === scopedSub.id);
  assert.ok(projected101, 'all_accessible personal sub must project into authorized project 101 for its owner');
  assert.equal(projected101.project_scope, 'all_accessible');
  assert.equal(projected101.all_accessible, true);

  const p201Owner = await mgmtQuery(scopedUser.client, '201', 'list_subscriptions');
  assert.equal(p201Owner.subscriptions.some(s => s.id === scopedSub.id), false, 'restricted-org DM sub must NEVER appear in org 20 project view');

  const observer101 = await f.member('obs-101', { repository_ids: ['101'] });
  const p101Observer = await mgmtQuery(observer101.client, '101', 'list_subscriptions');
  assert.equal(p101Observer.subscriptions.some(s => s.id === scopedSub.id), false, 'all_accessible personal sub must not leak to unrelated repo members');

  // Emit matching @scoped-gh comments in BOTH Repo 201 (disallowed org) and Repo 101 (allowed org).
  now += 1000;
  await ingestWebhookChannelEvent(f.h.store, '201', 'issue_comment', {
    action: 'created',
    sender: { id: 4001, login: 'intruder' },
    issue: { number: 1, title: 'Confidential secret', user: { id: 4001, login: 'intruder' }, html_url: 'https://github.com/other-org/secret-201/issues/1' },
    comment: { id: 88001, body: '@scoped-gh secret ping', user: { id: 4001, login: 'intruder' }, html_url: 'https://github.com/other-org/secret-201/issues/1#issuecomment-88001' },
  }, 'del-cross-org-201', { now });
  await ingestWebhookChannelEvent(f.h.store, '101', 'issue_comment', {
    action: 'created',
    sender: { id: 4001, login: 'teammate' },
    issue: { number: 2, title: 'Allowed org ping', user: { id: 4001, login: 'teammate' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/2' },
    comment: { id: 88002, body: '@scoped-gh allowed ping', user: { id: 4001, login: 'teammate' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/2#issuecomment-88002' },
  }, 'del-allowed-org-101', { now });

  await worker.fanout();
  const scopedOutbox1 = await f.h.store.pg.sql`SELECT project_id, state FROM notification_outbox WHERE subscription_id=${scopedSub.id}`;
  assert.equal(scopedOutbox1.length, 1);
  assert.equal(scopedOutbox1[0].project_id, '101', 'cross-org private repo 201 MUST NEVER leak into restricted-org all_accessible DM');

  // 4. Live permission grant & revocation: grant Repo 102 (org 10), then revoke Repo 101 BEFORE delivery!
  const grantRes = await f.admin('/api/project-admin-assignments', 'PUT', {
    user_id: scopedUser.id,
    repository_ids: ['102', '201'], // Repo 101 revoked, Repo 102 newly granted!
    organization_ids: [],
  });
  assert.equal(grantRes.status, 200, JSON.stringify(grantRes.value));

  // Previously queued pending notification for revoked Repo 101 MUST be blocked by deliveryGuard!
  assert.equal(await worker.claimNotification(), null);
  const [revokedOutbox] = await f.h.store.pg.sql`SELECT state FROM notification_outbox WHERE subscription_id=${scopedSub.id} AND project_id='101'`;
  assert.equal(revokedOutbox.state, 'blocked', 'revoked repo 101 outbox must be blocked at deliveryGuard');

  // New event on newly granted Repo 102 immediately triggers WITHOUT editing the subscription!
  now += 2000;
  await ingestWebhookChannelEvent(f.h.store, '102', 'issue_comment', {
    action: 'created',
    sender: { id: 4001, login: 'teammate' },
    issue: { number: 3, title: 'New repo 102 ping', user: { id: 4001, login: 'teammate' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-102/issues/3' },
    comment: { id: 88003, body: '@scoped-gh welcome to 102', user: { id: 4001, login: 'teammate' }, html_url: 'https://github.com/agent-test-zone/admin-fixture-102/issues/3#issuecomment-88003' },
  }, 'del-new-grant-102', { now });

  await worker.fanout();
  const claimed102 = await worker.claimNotification();
  assert.ok(claimed102, 'newly granted repo 102 must immediately claim & deliver');
  assert.equal(claimed102.project_id, '102');
  await worker.send(claimed102);
  const [sent102] = await f.h.store.pg.sql`SELECT state FROM notification_outbox WHERE id=${claimed102.id}`;
  assert.equal(sent102.state, 'sent');
  const [stillActive] = await f.h.store.pg.sql`SELECT state FROM channel_event_subscriptions WHERE id=${scopedSub.id}`;
  assert.equal(stillActive.state, 'active', 'all_accessible subscription stays active after partial repo revocation');

  // Owner can pause & resume an all_accessible subscription from Project View (project 102).
  const pauseCmd = await mgmtCommand(scopedUser.client, '102', 'subscription.pause', { id: scopedSub.id, revision: 1 });
  assert.equal(pauseCmd.value.state, 'succeeded', JSON.stringify(pauseCmd.value));
  assert.equal(pauseCmd.value.result.subscription.state, 'paused');
});

test('preview_dry_run supports all_accessible + personal_filters with zero-API CODEOWNERS warning and EXPLAIN verifies partial index on all_accessible', async t => {
  const now = Date.parse('2026-12-24T08:00:00Z');
  const f = await channelFixture(t, {
    channels: { clock: () => now },
    schedules: { clock: () => now, automatic: false },
  });
  const dm = await privateChat(f);
  await bindGitHub(f.h.store, f.principal, '1001', 'alice');

  // Seed 2 historical events: one mentioning @alice, one PR without requested_reviewers (legacy shape).
  await f.h.store.pg.sql`INSERT INTO channel_event_feed(event_key, project_id, event_type, dedup_key, incident, payload, created_at)
    VALUES
      ('dry-mention', '101', 'issue.commented', 'issue_comment:1', NULL,
        ${JSON.stringify({ repository: 'agent-test-zone/admin-fixture-101', issue_number: 10, title: 'Need input', actor: 'bob', actor_user_id: '2002', comment_body_excerpt: 'cc @alice please review', mentions: ['alice'], team_mentions: [] })},
        ${now - 3600_000}),
      ('dry-legacy-pr', '101', 'pull_request.opened', 'pr:11:opened', NULL,
        ${JSON.stringify({ repository: 'agent-test-zone/admin-fixture-101', pr_number: 11, title: 'Legacy PR', actor: 'bob', body_excerpt: 'no mentions' })},
        ${now - 1800_000})`;

  const dryRun = await f.admin(`/api/channels/chats/${dm.id}/event-subscriptions/preview`, 'POST', {
    delivery_mode: 'direct_template',
    project_scope: 'all_accessible',
    events: ['issue.commented', 'pull_request.opened'],
    personal_filters: { mentions_me: true, review_requested_for_me: true, codeowner_me: true },
    timezone: 'Asia/Shanghai',
  });
  assert.equal(dryRun.status, 201, JSON.stringify(dryRun.value));
  assert.equal(dryRun.value.project_scope, 'all_accessible');
  assert.ok(dryRun.value.resolved_project_count >= 1);
  assert.equal(dryRun.value.scanned_events, 2);
  assert.equal(dryRun.value.stage1_matched, 1);
  assert.deepEqual(dryRun.value.sample_matches[0].match_reasons, ['mentions_me']);
  assert.ok(dryRun.value.warnings.some(w => w.code === 'codeowner_preview_skipped_zero_api'));
  assert.ok(dryRun.value.warnings.some(w => w.code === 'personal_fields_missing_in_history'));

  // Seed enough rows to verify PostgreSQL uses `channel_event_subscriptions_all_accessible` index with zero Seq Scan.
  const sql = f.h.store.pg.sql;
  const sealed = f.h.store.secrets.seal({ prompt: '' }, 'channel-event-sub:seed');
  await f.h.store.pg.transaction(async tx => {
    await tx`
      INSERT INTO channel_event_subscriptions
        (id, chat_id, kind, owner_id, created_by, name, delivery_mode, destination_id, prompt, filter_script,
         project_scope, projects, events, filters, personal_filters, has_semantic_filter, timezone, aggregate_ms, cooldown_ms,
         quiet_start, quiet_end, quiet_policy, max_triggers_per_day, max_script_error_escalations_per_day,
         write_policy, state, reason, revision, created_at, updated_at)
      SELECT
        'seed-allacc-' || g,
        ${dm.id},
        'personal',
        'user-' || (g % 300),
        'user-' || (g % 300),
        'Seed Sub ' || g,
        'direct_template',
        NULL,
        ${sealed},
        NULL,
        CASE WHEN g % 10 = 0 THEN 'all_accessible' ELSE 'selected' END,
        CASE WHEN g % 10 = 0 THEN '[]' ELSE '["101"]' END,
        '["issue.commented"]',
        '{}',
        '{}'::jsonb,
        0,
        'UTC',
        0,
        0,
        NULL,
        NULL,
        'defer',
        100,
        5,
        'read_only',
        'active',
        NULL,
        1,
        ${now}::bigint + g,
        ${now}::bigint + g
      FROM generate_series(1, 1500) AS g`;
  });
  await sql`ANALYZE channel_event_subscriptions`;
  const [planRow] = await sql.unsafe(
    `EXPLAIN (ANALYZE, FORMAT JSON) SELECT * FROM channel_event_subscriptions WHERE owner_id = $1 AND project_scope = 'all_accessible' AND state <> 'deleted' ORDER BY created_at DESC, id ASC`,
    ['user-1'],
  );
  const planRoot = Array.isArray(planRow['QUERY PLAN']) ? planRow['QUERY PLAN'][0].Plan : JSON.parse(String(planRow['QUERY PLAN']))[0].Plan;
  const nodes = collectPlanNodes(planRoot);
  assert.equal(nodes.some(n => n.type === 'Seq Scan'), false, `all_accessible lookup must not Seq Scan: ${JSON.stringify(nodes)}`);
  assert.ok(nodes.some(n => n.index === 'channel_event_subscriptions_all_accessible'), `expected channel_event_subscriptions_all_accessible index, got: ${JSON.stringify(nodes)}`);
});
