import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  evaluatePersonalEventMatch,
  fromChannelEventItem,
  matchPersonalEventRules,
  PERSONAL_SUBSCRIPTION_EVENT_TYPES,
  validateEventEnvelope,
} from '../../../../dist/events/index.js';
import { CHANNEL_EVENT_TYPES } from '../../../../dist/channels/event-catalog.js';
import { ingestWebhookChannelEvent, readEventFeedRow } from '../../../../dist/channels/event-ingest.js';
import { createUser, usersChanged } from '../../../../dist/identity/users.js';
import { invalidateGitHubTeamMembers, readGitHubTeamMembers, upsertGitHubTeamMembers } from '../../../../dist/identity/codeowners.js';
import { GitHubPermissions } from '../../../../dist/identity/github-permissions.js';
import { generateKeyPairSync } from 'node:crypto';
import { channelFixture, privateChat } from '../../../fixtures/channel-fixture.mjs';
import { openStore, seed } from '../../../fixtures/store.mjs';

test('unified event feed ingests all 11 newly added GitHub events with schema compliance and zero regression on 22 Feishu events', async t => {
  let now = Date.parse('2026-12-24T08:00:00Z');
  let scheduleWorker;
  const f = await channelFixture(t, {
    channels: { clock: () => now },
    schedules: { clock: () => now, automatic: false },
    onSchedules: s => { scheduleWorker = s; },
  });
  await seed(f.h.store, "UPDATE policies SET enabled=1 WHERE repository_id='101'");
  const dm = await privateChat(f);

  // Verify /api/events/schemas exposes the unified 33 events across both channel_subscription and personal_subscription surfaces.
  const channelSchemas = await f.admin('/api/events/schemas?surface=channel_subscription');
  assert.equal(channelSchemas.status, 200);
  assert.equal(channelSchemas.value.events.length, CHANNEL_EVENT_TYPES.length);
  assert.equal(channelSchemas.value.events.length, 33);

  const personalSchemas = await f.admin('/api/events/schemas?surface=personal_subscription');
  assert.equal(personalSchemas.status, 200);
  assert.equal(personalSchemas.value.events.length, PERSONAL_SUBSCRIPTION_EVENT_TYPES.length);
  assert.equal(personalSchemas.value.events.length, 33);

  // Register a traditional Feishu subscription watching issue.opened to ensure zero regression.
  const createSub = await f.admin('/api/channels/chats/' + dm.id + '/event-subscriptions', 'POST', {
    name: 'Legacy issue opened watch',
    prompt: 'Summarize opened issues',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['issue.opened'],
    filters: {},
    enabled: true,
  });
  assert.equal(createSub.status, 201, JSON.stringify(createSub.value));

  const repo = { id: 101, full_name: 'agent-test-zone/admin-fixture-101', owner: { id: 10 } };
  const basePr = {
    number: 55,
    title: 'feat(events): personal matching',
    body: 'Initial PR body cc @alice and @agent-test-zone/sec-team',
    draft: false,
    state: 'open',
    labels: [{ name: 'feature' }],
    user: { id: 10001, login: 'alice' },
    assignees: [{ id: 10002, login: 'bob' }],
    requested_reviewers: [{ id: 10002, login: 'bob' }],
    requested_teams: [{ slug: 'sec-team' }],
    base: { ref: 'main' },
    head: { ref: 'feat/personal', sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    html_url: 'https://github.com/agent-test-zone/admin-fixture-101/pull/55',
    created_at: '2026-12-24T07:50:00Z',
    updated_at: '2026-12-24T08:00:00Z',
  };
  const baseIssue = {
    number: 88,
    title: 'Track personal notifications',
    body: 'Tracking issue cc @bob, ignore `@charlie` and test@example.com',
    state: 'open',
    labels: [{ name: 'enhancement' }],
    user: { id: 10001, login: 'alice' },
    assignees: [{ id: 10002, login: 'bob' }],
    html_url: 'https://github.com/agent-test-zone/admin-fixture-101/issues/88',
    created_at: '2026-12-24T07:50:00Z',
    updated_at: '2026-12-24T08:00:00Z',
  };

  const deliveries = [
    // Traditional event (verifies legacy fanOut still works)
    ['del-issue-open', 'issues', { action: 'opened', repository: repo, sender: { id: 10001, login: 'alice' }, issue: baseIssue }],
    // 11 newly ingested events:
    ['del-pr-rc', 'pull_request_review_comment', {
      action: 'created',
      repository: repo,
      sender: { id: 10002, login: 'bob' },
      pull_request: basePr,
      comment: {
        id: 7001,
        path: 'src/events/personal-matcher.ts',
        line: 120,
        original_line: 118,
        side: 'RIGHT',
        commit_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        in_reply_to_id: null,
        body: '@alice Please check null handling here (not bob@example.com).',
        user: { id: 10002, login: 'bob' },
        html_url: 'https://github.com/agent-test-zone/admin-fixture-101/pull/55#discussion_r7001',
        created_at: '2026-12-24T08:01:00Z',
      },
    }],
    ['del-pr-sync', 'pull_request', {
      action: 'synchronize',
      repository: repo,
      sender: { id: 10001, login: 'alice' },
      pull_request: { ...basePr, head: { ref: 'feat/personal', sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } },
    }],
    // Two distinct review_requested events on the same head SHA must BOTH be ingested without dedup collision!
    ['del-pr-rr-1', 'pull_request', {
      action: 'review_requested',
      repository: repo,
      sender: { id: 10001, login: 'alice' },
      requested_reviewer: { id: 10002, login: 'bob' },
      pull_request: basePr,
    }],
    ['del-pr-rr-2', 'pull_request', {
      action: 'review_requested',
      repository: repo,
      sender: { id: 10001, login: 'alice' },
      requested_reviewer: { id: 10003, login: 'carol' },
      pull_request: {
        ...basePr,
        requested_reviewers: [{ id: 10002, login: 'bob' }, { id: 10003, login: 'carol' }],
      },
    }],
    // Two distinct labeled events on the same head SHA must BOTH be ingested!
    ['del-pr-lbl-1', 'pull_request', {
      action: 'labeled',
      repository: repo,
      sender: { id: 10002, login: 'bob' },
      label: { name: 'ready' },
      pull_request: { ...basePr, labels: [{ name: 'feature' }, { name: 'ready' }] },
    }],
    ['del-pr-lbl-2', 'pull_request', {
      action: 'labeled',
      repository: repo,
      sender: { id: 10002, login: 'bob' },
      label: { name: 'priority' },
      pull_request: { ...basePr, labels: [{ name: 'feature' }, { name: 'ready' }, { name: 'priority' }] },
    }],
    ['del-pr-assign', 'pull_request', {
      action: 'assigned',
      repository: repo,
      sender: { id: 10001, login: 'alice' },
      assignee: { id: 10003, login: 'carol' },
      pull_request: { ...basePr, assignees: [{ id: 10002, login: 'bob' }, { id: 10003, login: 'carol' }] },
    }],
    ['del-pr-edit', 'pull_request', {
      action: 'edited',
      repository: repo,
      sender: { id: 10001, login: 'alice' },
      changes: { body: { from: 'old body' } },
      pull_request: { ...basePr, body: 'Edited body cc @carol' },
    }],
    ['del-pr-reopen', 'pull_request', {
      action: 'reopened',
      repository: repo,
      sender: { id: 10001, login: 'alice' },
      pull_request: basePr,
    }],
    ['del-issue-assign', 'issues', {
      action: 'assigned',
      repository: repo,
      sender: { id: 10001, login: 'alice' },
      assignee: { id: 10003, login: 'carol' },
      issue: { ...baseIssue, assignees: [{ id: 10002, login: 'bob' }, { id: 10003, login: 'carol' }] },
    }],
    ['del-issue-edit', 'issues', {
      action: 'edited',
      repository: repo,
      sender: { id: 10001, login: 'alice' },
      changes: { title: { from: 'Old title' } },
      issue: { ...baseIssue, title: 'Updated title @carol' },
    }],
    ['del-issue-reopen', 'issues', {
      action: 'reopened',
      repository: repo,
      sender: { id: 10003, login: 'carol' },
      issue: baseIssue,
    }],
    ['del-check-run', 'check_run', {
      action: 'completed',
      repository: repo,
      sender: { id: 99999, login: 'github-actions[bot]' },
      check_run: {
        id: 88001,
        name: 'unit',
        status: 'completed',
        conclusion: 'failure',
        head_sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        check_suite: { head_branch: 'feat/personal' },
        pull_requests: [{ number: 55, head: { sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }, base: { ref: 'main' } }],
        html_url: 'https://github.com/agent-test-zone/admin-fixture-101/runs/88001',
        started_at: '2026-12-24T08:00:00Z',
        completed_at: '2026-12-24T08:02:00Z',
      },
    }],
  ];

  for (const [deliveryId, event, payload] of deliveries) {
    const res = await f.h.hook(f.a.path, f.a.secret, deliveryId, payload, { 'X-GitHub-Event': event });
    assert.equal(res.status, 200, `webhook ${deliveryId} failed`);
  }

  // Re-ingesting an already-recorded delivery must remain idempotent (returns null, no duplicate row).
  const dupId = await ingestWebhookChannelEvent(f.h.store, '101', 'pull_request_review_comment', deliveries[1][2], 'del-pr-rc', { now });
  assert.equal(dupId, null, 'duplicate delivery must be idempotent on event_key');

  const feedRows = await f.h.store.pg.sql`SELECT id, project_id, event_type, dedup_key, payload, created_at FROM channel_event_feed ORDER BY id ASC`;
  const byType = new Map();
  for (const row of feedRows) {
    const parsed = readEventFeedRow(row);
    const list = byType.get(parsed.event_type) ?? [];
    list.push(parsed);
    byType.set(parsed.event_type, list);

    // Every single feed row MUST strictly validate against Draft 2020-12 Event JSON Schema!
    const env = fromChannelEventItem(parsed, f.h.store);
    const check = validateEventEnvelope(env);
    assert.equal(check.valid, true, `feed row ${parsed.event_type} failed schema validation: ${check.errors.join('; ')}`);
  }

  for (const expectedType of [
    'issue.opened',
    'pull_request_review_comment.created',
    'pull_request.synchronize',
    'pull_request.review_requested',
    'pull_request.labeled',
    'pull_request.assigned',
    'pull_request.edited',
    'pull_request.reopened',
    'issue.assigned',
    'issue.edited',
    'issue.reopened',
    'check_run.completed',
    'ci.failed',
  ]) {
    assert.ok((byType.get(expectedType)?.length ?? 0) >= 1, `expected ${expectedType} in channel_event_feed`);
  }
  assert.equal(byType.get('pull_request.review_requested').length, 2, 'two review_requested events on same head_sha must not collide');
  assert.equal(byType.get('pull_request.labeled').length, 2, 'two labeled events on same head_sha must not collide');

  // Verify inline comment fields & extracted personal facts.
  const inlineEv = byType.get('pull_request_review_comment.created')[0].payload;
  assert.equal(inlineEv.comment_id, 7001);
  assert.equal(inlineEv.pr_number, 55);
  assert.equal(inlineEv.path, 'src/events/personal-matcher.ts');
  assert.equal(inlineEv.line, 120);
  assert.equal(inlineEv.original_line, 118);
  assert.equal(inlineEv.author, 'bob');
  assert.equal(inlineEv.author_user_id, '10002');
  assert.equal(inlineEv.pr_author, 'alice');
  assert.equal(inlineEv.pr_author_user_id, '10001');
  assert.deepEqual(inlineEv.mentions, ['alice']);
  assert.deepEqual(inlineEv.team_mentions, []);

  // Verify existing Feishu fan-out still delivers ONLY the subscribed issue.opened event with zero errors.
  await Promise.all([f.service.eventSubscriptions.fanOut(), scheduleWorker.fanout()]);
  const deliveriesRows = await f.h.store.pg.sql`SELECT event_type FROM channel_event_deliveries WHERE subscription_id=${createSub.value.subscription.id}`;
  assert.deepEqual(deliveriesRows.map(r => String(r.event_type)), ['issue.opened']);
});

test('personal-matcher supports all 6 personal_filters, immutable user_id matching, team expansion, generic filters, and QuickJS filter_script', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());

  await seed(
    store,
    "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-app','Work App','github_app','1001',?,'2026-12-24T00:00:00Z')",
    store.secrets.seal({ private_key: 'k' }, 'account:acc-app'),
  );
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-1','acme/widget','5000','acc-app')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo-2','other-org/app','9999','acc-app')");

  // Users: alice renamed from 'alice-old' -> 'alice-new' keeping immutable user_id '10001'.
  await createUser(store.pg.sql, { id: 'p-alice', username: 'alice', passwordHash: '!x', role: 'project_admin' });
  await createUser(store.pg.sql, { id: 'p-bob', username: 'bob', passwordHash: '!x', role: 'project_admin' });
  await createUser(store.pg.sql, { id: 'p-carol', username: 'carol', passwordHash: '!x', role: 'project_admin' });
  await createUser(store.pg.sql, { id: 'p-unbound', username: 'unbound', passwordHash: '!x', role: 'project_admin' });
  await store.pg.sql`INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at,credentials) VALUES
    ('id-gh-alice','p-alice','github','github.com','','','10001','alice-new','active',now(),'sealed'),
    ('id-gh-bob','p-bob','github','github.com','','','10002','bob','active',now(),'sealed'),
    ('id-gh-carol','p-carol','github','github.com','','','10003','carol','active',now(),'sealed')`;
  await usersChanged(store);
  await store.changes.changed('external_identities');

  // Seed team memberships under acme (org 5000) and a same-named team under other-org (org 9999) to test org isolation.
  await upsertGitHubTeamMembers(store, 'github.com:1001:900', '5000', 'sec-team', [
    { github_user_id: '10001', github_login: 'alice-old' },
    { github_user_id: '10003', github_login: 'carol' },
  ]);
  await upsertGitHubTeamMembers(store, 'github.com:1001:901', '9999', 'sec-team', [
    { github_user_id: '10002', github_login: 'bob' },
  ]);

  // 1. mentions_me: direct @login + team mention expansion + cross-org fail-closed.
  const inlineCommentEvent = {
    project_id: 'repo-1',
    repository: 'acme/widget',
    event_type: 'pull_request_review_comment.created',
    dedup_key: 'pr_review_comment:901',
    created_at: Date.parse('2026-12-24T08:00:00Z'),
    payload: {
      repository: 'acme/widget',
      event_type: 'pull_request_review_comment.created',
      pr_number: 42,
      title: 'Fix auth nonce',
      comment_id: 901,
      path: 'src/auth/nonce.ts',
      line: 18,
      comment_body_excerpt: 'cc @alice-new and @acme/sec-team and @other-org/sec-team',
      labels: ['security'],
      author: 'bob',
      author_user_id: '10002',
      pr_author: 'alice-old',
      pr_author_user_id: '10001',
      assignees: [],
      assignees_detail: [],
      requested_reviewers: [],
      requested_teams: [],
      mentions: ['alice-new'],
      team_mentions: ['acme/sec-team', 'other-org/sec-team'],
      base_branch: 'main',
      head_branch: 'fix/nonce',
      branch: 'fix/nonce',
      actor: 'bob',
      actor_user_id: '10002',
      html_url: 'https://github.com/acme/widget/pull/42#discussion_r901',
      pr_url: 'https://github.com/acme/widget/pull/42',
    },
  };

  // Alice matches BOTH mentions_me and authored_by_me (via immutable pr_author_user_id '10001' despite rename!).
  const aliceMulti = await evaluatePersonalEventMatch(
    store,
    'p-alice',
    { personal_filters: { mentions_me: true, authored_by_me: true, assigned_to_me: true } },
    inlineCommentEvent,
  );
  assert.equal(aliceMulti.matched, true);
  assert.deepEqual(aliceMulti.match_reasons, ['mentions_me', 'authored_by_me']);

  // Carol matches mentions_me via @acme/sec-team expansion.
  const carolTeamMention = await evaluatePersonalEventMatch(
    store,
    'p-carol',
    { personal_filters: { mentions_me: true } },
    inlineCommentEvent,
  );
  assert.equal(carolTeamMention.matched, true);
  assert.deepEqual(carolTeamMention.match_reasons, ['mentions_me']);

  // Bob must NOT match @other-org/sec-team on acme/widget (org mismatch) AND must NOT match authored_by_me even with exclude_self=false (bob is commenter, not PR author!).
  const bobNoCrossOrg = await evaluatePersonalEventMatch(
    store,
    'p-bob',
    { personal_filters: { mentions_me: true, authored_by_me: true, exclude_self: false } },
    inlineCommentEvent,
  );
  assert.equal(bobNoCrossOrg.matched, false);

  // 2. exclude_self: defaults to true (preferring immutable actor_user_id), can be disabled with exclude_self=false.
  const selfEvent = {
    project_id: 'repo-1',
    repository: 'acme/widget',
    event_type: 'issue.commented',
    dedup_key: 'issue_comment:902',
    created_at: Date.parse('2026-12-24T08:05:00Z'),
    payload: {
      repository: 'acme/widget',
      event_type: 'issue.commented',
      issue_number: 10,
      is_pull_request: false,
      comment_id: 902,
      comment_body_excerpt: 'Note to self @alice-new',
      labels: [],
      author: 'alice-old',
      author_user_id: '10001',
      issue_author: 'alice-old',
      issue_author_user_id: '10001',
      assignees: [],
      assignees_detail: [],
      mentions: ['alice-new'],
      team_mentions: [],
      actor: 'alice-old',
      actor_user_id: '10001',
    },
  };
  const selfExcluded = await evaluatePersonalEventMatch(
    store,
    'p-alice',
    { personal_filters: { mentions_me: true, authored_by_me: true } },
    selfEvent,
  );
  assert.equal(selfExcluded.matched, false);
  assert.equal(selfExcluded.stage, 'exclude_self');

  const selfIncluded = await evaluatePersonalEventMatch(
    store,
    'p-alice',
    { personal_filters: { mentions_me: true, authored_by_me: true, exclude_self: false } },
    selfEvent,
  );
  assert.equal(selfIncluded.matched, true);
  assert.deepEqual(selfIncluded.match_reasons, ['mentions_me', 'authored_by_me']);

  // 3. review_requested_for_me: incremental review_requested targets ONLY the newly requested reviewer/team, not existing reviewers; immutable ID survives rename.
  const reviewRequestedEvent = {
    project_id: 'repo-1',
    repository: 'acme/widget',
    event_type: 'pull_request.review_requested',
    dedup_key: 'pr:42:review_requested:user:10001:d1',
    created_at: Date.parse('2026-12-24T08:10:00Z'),
    payload: {
      repository: 'acme/widget',
      event_type: 'pull_request.review_requested',
      pr_number: 42,
      title: 'Fix auth nonce',
      draft: false,
      labels: ['security'],
      author: 'bob',
      author_user_id: '10002',
      pr_author: 'bob',
      pr_author_user_id: '10002',
      assignees: [],
      assignees_detail: [],
      requested_reviewer: { id: '10001', login: 'alice-old' },
      requested_reviewers: [
        { id: '10003', login: 'carol' },
        { id: '10001', login: 'alice-old' },
      ],
      requested_teams: [],
      mentions: [],
      team_mentions: [],
      actor: 'bob',
      actor_user_id: '10002',
    },
  };
  const aliceRequested = await evaluatePersonalEventMatch(
    store,
    'p-alice',
    { personal_filters: { review_requested_for_me: true } },
    reviewRequestedEvent,
  );
  assert.equal(aliceRequested.matched, true);
  assert.deepEqual(aliceRequested.match_reasons, ['review_requested_for_me']);

  const carolAlreadyRequested = await evaluatePersonalEventMatch(
    store,
    'p-carol',
    { personal_filters: { review_requested_for_me: true } },
    reviewRequestedEvent,
  );
  assert.equal(carolAlreadyRequested.matched, false, 'incremental review_requested should not re-notify pre-existing reviewers');

  // Team review request hits carol via sec-team.
  const teamReviewRequest = {
    ...reviewRequestedEvent,
    payload: {
      ...reviewRequestedEvent.payload,
      requested_reviewer: null,
      requested_team: 'sec-team',
      requested_teams: ['sec-team'],
    },
  };
  const carolTeamRequested = await evaluatePersonalEventMatch(
    store,
    'p-carol',
    { personal_filters: { review_requested_for_me: true } },
    teamReviewRequest,
  );
  assert.equal(carolTeamRequested.matched, true);
  assert.deepEqual(carolTeamRequested.match_reasons, ['review_requested_for_me']);

  // 4. assigned_to_me: incremental issue.assigned targets assigned_user; non-assigned events check assignees_detail.
  const issueAssignedEvent = {
    project_id: 'repo-1',
    repository: 'acme/widget',
    event_type: 'issue.assigned',
    dedup_key: 'issue:10:assigned:10001:d1',
    created_at: Date.parse('2026-12-24T08:15:00Z'),
    payload: {
      repository: 'acme/widget',
      event_type: 'issue.assigned',
      issue_number: 10,
      title: 'Triage bug',
      labels: ['bug'],
      author: 'bob',
      author_user_id: '10002',
      issue_author: 'bob',
      issue_author_user_id: '10002',
      assignees: ['carol', 'alice-old'],
      assignees_detail: [
        { id: '10003', login: 'carol' },
        { id: '10001', login: 'alice-old' },
      ],
      assigned_user: { id: '10001', login: 'alice-old' },
      mentions: [],
      team_mentions: [],
      actor: 'bob',
      actor_user_id: '10002',
    },
  };
  const aliceAssigned = await evaluatePersonalEventMatch(
    store,
    'p-alice',
    { personal_filters: { assigned_to_me: true } },
    issueAssignedEvent,
  );
  assert.equal(aliceAssigned.matched, true);
  assert.deepEqual(aliceAssigned.match_reasons, ['assigned_to_me']);

  const carolOldAssignee = await evaluatePersonalEventMatch(
    store,
    'p-carol',
    { personal_filters: { assigned_to_me: true } },
    issueAssignedEvent,
  );
  assert.equal(carolOldAssignee.matched, false, 'incremental issue.assigned must target assigned_user only');

  const issueEditedWithAssignees = {
    ...issueAssignedEvent,
    event_type: 'issue.edited',
    payload: { ...issueAssignedEvent.payload, event_type: 'issue.edited', assigned_user: undefined },
  };
  const carolAssigneeOnEdit = await evaluatePersonalEventMatch(
    store,
    'p-carol',
    { personal_filters: { assigned_to_me: true } },
    issueEditedWithAssignees,
  );
  assert.equal(carolAssigneeOnEdit.matched, true);
  assert.deepEqual(carolAssigneeOnEdit.match_reasons, ['assigned_to_me']);

  // 5. Unbound user fails closed on positive personal_filters, passes on generic-only filters.
  const unboundDenied = await evaluatePersonalEventMatch(
    store,
    'p-unbound',
    { personal_filters: { mentions_me: true } },
    inlineCommentEvent,
  );
  assert.equal(unboundDenied.matched, false);
  const unboundGeneric = await evaluatePersonalEventMatch(
    store,
    'p-unbound',
    { events: ['pull_request_review_comment.created'], filters: { labels_any: ['security'] } },
    inlineCommentEvent,
  );
  assert.equal(unboundGeneric.matched, true);
  assert.deepEqual(unboundGeneric.match_reasons, []);

  // 6. Combination (AND) with generic filters (including inline comment `path` -> `path_patterns`) AND QuickJS WASM filter_script.
  const genericPathMatch = await evaluatePersonalEventMatch(
    store,
    'p-alice',
    {
      events: ['pull_request_review_comment.created'],
      personal_filters: { mentions_me: true },
      filters: { labels_any: ['security'], path_patterns: ['src/auth/**'] },
      filter_script: `
        function filter(event) {
          if (event.data.line >= 10 && event.data.path.endsWith('.ts')) {
            return { decision: 'match', reason: 'auth ts inline comment' };
          }
          return { decision: 'ignore', reason: 'skip' };
        }
      `,
    },
    inlineCommentEvent,
  );
  assert.equal(genericPathMatch.matched, true);
  assert.deepEqual(genericPathMatch.match_reasons, ['mentions_me']);
  assert.equal(genericPathMatch.script_result?.decision, 'match');

  const scriptIgnored = await evaluatePersonalEventMatch(
    store,
    'p-alice',
    {
      events: ['pull_request_review_comment.created'],
      personal_filters: { mentions_me: true },
      filters: { path_patterns: ['src/auth/**'] },
      filter_script: `function filter() { return { decision: 'ignore', reason: 'filtered out' }; }`,
    },
    inlineCommentEvent,
  );
  assert.equal(scriptIgnored.matched, false);
  assert.equal(scriptIgnored.stage, 'script');
  assert.deepEqual(scriptIgnored.match_reasons, []);
});

test('codeowner_me lazily fetches PR files and trusted base CODEOWNERS at most once per event, with zero GitHub API calls when unused', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 8));
  t.after(() => store.close());

  const requests = [];
  const codeownersDoc = [
    '* @global-owner',
    '*.ts @bob',
    '/src/security/ @acme/sec-team',
    'docs/generated/',
  ].join('\n');

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://gh.local');
    requests.push({ method: req.method, path: url.pathname, query: url.search });
    if (url.pathname === '/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 9999, login: 'bot-reader' }));
      return;
    }
    if (url.pathname === '/repositories/501' || url.pathname === '/repos/acme/widget') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 501, full_name: 'acme/widget', default_branch: 'main', owner: { id: 5000 } }));
      return;
    }
    if (url.pathname === '/repos/acme/widget/pulls/77/files') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        { filename: 'src/security/token.ts' },
        { filename: 'docs/generated/spec.md' },
      ]));
      return;
    }
    if (url.pathname === '/repos/acme/widget/contents/.github/CODEOWNERS') {
      // Security assertion: must NEVER request CODEOWNERS from the untrusted PR head branch!
      assert.equal(url.searchParams.get('ref'), 'main', 'CODEOWNERS must be fetched strictly from trusted base branch');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        encoding: 'base64',
        content: Buffer.from(codeownersDoc, 'utf8').toString('base64'),
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const githubUrl = `http://127.0.0.1:${server.address().port}`;

  await seed(
    store,
    "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc-pat','PAT','bot_account',?,'2026-12-24T00:00:00Z')",
    store.secrets.seal({ token: 'ghp_test_token_1234567890' }, 'account:acc-pat'),
  );
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('501','acme/widget','5000','acc-pat')");

  await createUser(store.pg.sql, { id: 'p-alice', username: 'alice', passwordHash: '!x', role: 'project_admin' });
  await createUser(store.pg.sql, { id: 'p-bob', username: 'bob', passwordHash: '!x', role: 'project_admin' });
  await createUser(store.pg.sql, { id: 'p-carol', username: 'carol', passwordHash: '!x', role: 'project_admin' });
  await store.pg.sql`INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at,credentials) VALUES
    ('id-gh-alice','p-alice','github','github.com','','','10001','alice','active',now(),'sealed'),
    ('id-gh-bob','p-bob','github','github.com','','','10002','bob','active',now(),'sealed'),
    ('id-gh-carol','p-carol','github','github.com','','','10003','carol','active',now(),'sealed')`;
  await usersChanged(store);
  await store.changes.changed('external_identities');

  await upsertGitHubTeamMembers(store, 'github.com:1001:900', '5000', 'sec-team', [
    { github_user_id: '10001', github_login: 'alice' },
    { github_user_id: '10003', github_login: 'carol' },
  ]);

  const prSyncEvent = {
    project_id: '501',
    repository: 'acme/widget',
    event_type: 'pull_request.synchronize',
    dedup_key: 'pr:77:synchronize:deadbeef',
    created_at: Date.parse('2026-12-24T08:30:00Z'),
    payload: {
      repository: 'acme/widget',
      event_type: 'pull_request.synchronize',
      pr_number: 77,
      title: 'Rotate session key',
      draft: false,
      labels: ['security'],
      author: 'dave',
      author_user_id: '10004',
      pr_author: 'dave',
      pr_author_user_id: '10004',
      assignees: [],
      assignees_detail: [],
      requested_reviewers: [],
      requested_teams: [],
      mentions: [],
      team_mentions: [],
      base_branch: 'main',
      head_branch: 'untrusted-fork-branch',
      branch: 'untrusted-fork-branch',
      head_sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      actor: 'dave',
      actor_user_id: '10004',
    },
  };

  // 1. ZERO GitHub API calls when no rule enables `codeowner_me` (or when pre-filtered out by generic filters).
  const noCodeownerBatch = await matchPersonalEventRules(
    store,
    [
      { id: 'r-mentions', target: 'p-alice', rule: { personal_filters: { mentions_me: true } } },
      { id: 'r-wrong-label', target: 'p-alice', rule: { personal_filters: { codeowner_me: true }, filters: { labels_any: ['non-existent'] } } },
    ],
    prSyncEvent,
    { githubUrl },
  );
  assert.equal(noCodeownerBatch.context.codeownersResolutionCount, 0);
  assert.equal(requests.length, 0, `expected 0 GitHub API requests when codeowner_me is not triggered, got ${JSON.stringify(requests)}`);

  // 2. Across 4 active rules enabling `codeowner_me` for 3 different users, fetch PR files & CODEOWNERS ONCE!
  const batch = await matchPersonalEventRules(
    store,
    [
      {
        id: 'alice-co-with-path-and-script',
        target: 'p-alice',
        rule: {
          personal_filters: { codeowner_me: true },
          filters: { path_patterns: ['src/security/**'] },
          filter_script: `
            function filter(event, helpers) {
              return helpers.anyPathMatch(event.data.changed_files, ['src/security/**'])
                ? { decision: 'match', reason: 'security file changed' }
                : { decision: 'ignore', reason: 'other file' };
            }
          `,
        },
      },
      {
        id: 'alice-co-wrong-path',
        target: 'p-alice',
        rule: {
          personal_filters: { codeowner_me: true },
          filters: { path_patterns: ['docs/other/**'] },
        },
      },
      {
        id: 'bob-co-overridden',
        target: 'p-bob',
        rule: { personal_filters: { codeowner_me: true } },
      },
      {
        id: 'carol-co-team',
        target: 'p-carol',
        rule: { personal_filters: { codeowner_me: true } },
      },
    ],
    prSyncEvent,
    { githubUrl },
  );

  assert.equal(batch.context.codeownersResolutionCount, 1, 'shared context must resolve CODEOWNERS exactly once across all subscribers');
  assert.equal(requests.filter(r => r.path === '/repos/acme/widget/pulls/77/files').length, 1);
  assert.equal(requests.filter(r => r.path === '/repos/acme/widget/contents/.github/CODEOWNERS').length, 1);

  const byId = Object.fromEntries(batch.results.map(r => [r.id, r.result]));
  assert.equal(byId['alice-co-with-path-and-script'].matched, true);
  assert.deepEqual(byId['alice-co-with-path-and-script'].match_reasons, ['codeowner_me']);
  assert.equal(byId['alice-co-wrong-path'].matched, false);
  assert.equal(byId['alice-co-wrong-path'].stage, 'filters');
  // Last-match-wins: `/src/security/ @acme/sec-team` overrides `*.ts @bob`, and `docs/generated/` clears `* @global-owner`.
  assert.equal(byId['bob-co-overridden'].matched, false);
  assert.equal(byId['carol-co-team'].matched, true);
  assert.deepEqual(byId['carol-co-team'].match_reasons, ['codeowner_me']);
});

test('codeowner_me resolves non-default PR base branch (pull_requests[].base_ref and lazy GET /pulls/{n}) and fails closed when unavailable', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 11));
  t.after(() => store.close());

  const requests = [];
  const mainCodeowners = '* @bob\n';
  const releaseCodeowners = '/src/release/ @alice\n';

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://gh.local');
    requests.push({ path: url.pathname, ref: url.searchParams.get('ref') });
    if (url.pathname === '/repositories/502') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 502, full_name: 'acme/widget', default_branch: 'main', owner: { id: 5000 } }));
      return;
    }
    if (url.pathname === '/repos/acme/widget/pulls/78/files' || url.pathname === '/repos/acme/widget/pulls/79/files' || url.pathname === '/repos/acme/widget/pulls/80/files') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ filename: 'src/release/cut.ts' }]));
      return;
    }
    if (url.pathname === '/repos/acme/widget/pulls/79') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ number: 79, base: { ref: 'release/2.0' }, head: { ref: 'untrusted-pr-head' } }));
      return;
    }
    if (url.pathname === '/repos/acme/widget/pulls/80') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Not Found' }));
      return;
    }
    if (url.pathname === '/repos/acme/widget/contents/.github/CODEOWNERS') {
      const ref = url.searchParams.get('ref');
      const doc = ref === 'release/2.0' ? releaseCodeowners : mainCodeowners;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ encoding: 'base64', content: Buffer.from(doc, 'utf8').toString('base64') }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const githubUrl = `http://127.0.0.1:${server.address().port}`;

  await seed(
    store,
    "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc-pat','PAT','bot_account',?,'2026-12-24T00:00:00Z')",
    store.secrets.seal({ token: 'ghp_test_token_1234567890' }, 'account:acc-pat'),
  );
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('502','acme/widget','5000','acc-pat')");
  await createUser(store.pg.sql, { id: 'p-alice', username: 'alice', passwordHash: '!x', role: 'project_admin' });
  await createUser(store.pg.sql, { id: 'p-bob', username: 'bob', passwordHash: '!x', role: 'project_admin' });
  await store.pg.sql`INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at,credentials) VALUES
    ('id-gh-alice','p-alice','github','github.com','','','10001','alice','active',now(),'sealed'),
    ('id-gh-bob','p-bob','github','github.com','','','10002','bob','active',now(),'sealed')`;
  await usersChanged(store);
  await store.changes.changed('external_identities');

  // 1. check_run.completed omits top-level base_branch but carries pull_requests[0].base_ref='release/2.0':
  //    must read CODEOWNERS from 'release/2.0' without extra GET /pulls/78 and NEVER fall back to 'main'.
  const checkRunEvent = {
    project_id: '502',
    repository: 'acme/widget',
    event_type: 'check_run.completed',
    dedup_key: 'check_run:9901',
    created_at: Date.parse('2026-12-24T09:00:00Z'),
    payload: {
      repository: 'acme/widget',
      event_type: 'check_run.completed',
      check_run_id: 9901,
      pr_number: 78,
      pull_requests: [{ number: 78, base_ref: 'release/2.0', head_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }],
      conclusion: 'failure',
      actor: 'github-actions[bot]',
    },
  };
  const checkRes = await matchPersonalEventRules(
    store,
    [
      { id: 'alice', target: 'p-alice', rule: { personal_filters: { codeowner_me: true } } },
      { id: 'bob', target: 'p-bob', rule: { personal_filters: { codeowner_me: true } } },
    ],
    checkRunEvent,
    { githubUrl },
  );
  const checkById = Object.fromEntries(checkRes.results.map(r => [r.id, r.result]));
  assert.equal(checkById.alice.matched, true);
  assert.equal(checkById.bob.matched, false);
  assert.equal(requests.some(r => r.path === '/repos/acme/widget/pulls/78'), false);
  assert.deepEqual(
    requests.filter(r => r.path.endsWith('/CODEOWNERS')).map(r => r.ref),
    ['release/2.0'],
  );

  // 2. issue.commented on a PR carries neither base_branch nor pull_requests:
  //    must lazily call GET /pulls/79 to resolve base.ref='release/2.0', never reading 'main'.
  requests.length = 0;
  const prCommentEvent = {
    project_id: '502',
    repository: 'acme/widget',
    event_type: 'issue.commented',
    dedup_key: 'issue_comment:9902',
    created_at: Date.parse('2026-12-24T09:05:00Z'),
    payload: {
      repository: 'acme/widget',
      event_type: 'issue.commented',
      issue_number: 79,
      pr_number: 79,
      is_pull_request: true,
      comment_id: 9902,
      comment_body_excerpt: 'PTAL',
      labels: [],
      assignees: [],
      actor: 'carol',
      actor_user_id: '10003',
    },
  };
  const commentRes = await matchPersonalEventRules(
    store,
    [
      { id: 'alice', target: 'p-alice', rule: { personal_filters: { codeowner_me: true } } },
      { id: 'bob', target: 'p-bob', rule: { personal_filters: { codeowner_me: true } } },
    ],
    prCommentEvent,
    { githubUrl },
  );
  const commentById = Object.fromEntries(commentRes.results.map(r => [r.id, r.result]));
  assert.equal(commentById.alice.matched, true);
  assert.equal(commentById.bob.matched, false);
  assert.equal(requests.filter(r => r.path === '/repos/acme/widget/pulls/79').length, 1);
  assert.deepEqual(
    requests.filter(r => r.path.endsWith('/CODEOWNERS')).map(r => r.ref),
    ['release/2.0'],
  );

  // 3. When GET /pulls/80 fails and base branch is unknown, fail closed without reading default branch 'main'.
  requests.length = 0;
  const missingPrComment = {
    ...prCommentEvent,
    dedup_key: 'issue_comment:9903',
    payload: { ...prCommentEvent.payload, issue_number: 80, pr_number: 80, comment_id: 9903 },
  };
  const missingRes = await evaluatePersonalEventMatch(
    store,
    'p-bob',
    { personal_filters: { codeowner_me: true } },
    missingPrComment,
    { githubUrl },
  );
  assert.equal(missingRes.matched, false);
  assert.equal(requests.filter(r => r.path.endsWith('/CODEOWNERS')).length, 0, 'must fail closed instead of reading default branch CODEOWNERS');
});

test('team matching stays zero-API without codeowner_me, GitHubPermissions populates github_team_members in background, and codeowner_me lazily backfills uncached teams', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 12));
  t.after(() => store.close());

  let teamMembersList = [{ id: 10001, login: 'alice' }];
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://gh.local');
    requests.push(url.pathname);
    if (url.pathname === '/repositories/503') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 503, full_name: 'acme/widget', default_branch: 'main', owner: { id: 5000 } }));
      return;
    }
    if (url.pathname === '/app/installations/900') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 900,
        app_id: 2000,
        repository_selection: 'selected',
        permissions: { metadata: 'read', members: 'read' },
        account: { id: 5000, login: 'acme', type: 'Organization' },
      }));
      return;
    }
    if (url.pathname === '/app/installations/900/access_tokens') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'ghs_sync_token', expires_at: new Date(Date.now() + 3600_000).toISOString() }));
      return;
    }
    if (url.pathname === '/installation/token' && req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === '/installation/repositories') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        total_count: 1,
        repositories: [{ id: 503, full_name: 'acme/widget', private: false, owner: { id: 5000 } }],
      }));
      return;
    }
    if (url.pathname === '/orgs/acme/members') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 10001, login: 'alice' }]));
      return;
    }
    if (url.pathname === '/repos/acme/widget/collaborators') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 10001, login: 'alice', role_name: 'admin' }]));
      return;
    }
    if (url.pathname === '/orgs/acme/teams') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        { slug: 'oncall-team', name: 'Oncall Team' },
        { slug: 'flaky-team', name: 'Flaky Team' },
      ]));
      return;
    }
    if (url.pathname === '/orgs/acme/teams/oncall-team/members') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(teamMembersList));
      return;
    }
    if (url.pathname === '/orgs/acme/teams/flaky-team/members') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Transient outage' }));
      return;
    }
    if (url.pathname === '/orgs/acme/teams/sec-codeowners/members') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(teamMembersList));
      return;
    }
    if (url.pathname === '/repos/acme/widget/pulls/81/files') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ filename: 'src/ops/runbook.ts' }]));
      return;
    }
    if (url.pathname === '/repos/acme/widget/contents/.github/CODEOWNERS') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        encoding: 'base64',
        content: Buffer.from('/src/ops/ @acme/sec-codeowners\n', 'utf8').toString('base64'),
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const githubUrl = `http://127.0.0.1:${server.address().port}`;

  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  await seed(
    store,
    "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc-pat','PAT','bot_account',?,'2026-12-24T00:00:00Z')",
    store.secrets.seal({ token: 'ghp_test_token_1234567890' }, 'account:acc-pat'),
  );
  await seed(
    store,
    "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-app-mem','App With Members','github_app','2000',?,'2026-12-24T00:00:00Z')",
    store.secrets.seal({ private_key: privateKey }, 'account:acc-app-mem'),
  );
  await seed(
    store,
    "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc-app-nomem','App No Members','github_app','2001',?,'2026-12-24T00:00:00Z')",
    store.secrets.seal({ private_key: privateKey }, 'account:acc-app-nomem'),
  );
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('503','acme/widget','5000','acc-pat')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('504','no-mem-org/widget','6000','acc-app-nomem')");
  await seed(
    store,
    `INSERT INTO github_installations
      (ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,repository_selection,permissions,events,status,completeness,scope_pending,revision,updated_at)
     VALUES
      ('github.com:2000:900','github.com','2000','900','acc-app-mem','5000','Organization','acme','selected','{"metadata":"read","members":"read"}','[]','active','complete',0,1,'2026-12-24T00:00:00Z'),
      ('github.com:2001:901','github.com','2001','901','acc-app-nomem','6000','Organization','no-mem-org','selected','{"contents":"read","pull_requests":"read"}','[]','active','complete',0,1,'2026-12-24T00:00:00Z')`,
  );
  await seed(
    store,
    `INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present,last_success_at)
     VALUES
      ('github.com:2000:900','503','acme/widget','5000','acme',0,1,'2026-12-24T00:00:00Z'),
      ('github.com:2001:901','504','no-mem-org/widget','6000','no-mem-org',0,1,'2026-12-24T00:00:00Z')`,
  );

  await createUser(store.pg.sql, { id: 'p-alice', username: 'alice', passwordHash: '!x', role: 'project_admin' });
  await createUser(store.pg.sql, { id: 'p-bob', username: 'bob', passwordHash: '!x', role: 'project_admin' });
  await store.pg.sql`INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at,credentials) VALUES
    ('id-gh-alice','p-alice','github','github.com','','','10001','alice','active',now(),'sealed'),
    ('id-gh-bob','p-bob','github','github.com','','','10002','bob','active',now(),'sealed')`;
  await usersChanged(store);
  await store.changes.changed('external_identities');

  // Verify github_team_members starts completely empty!
  assert.equal((await readGitHubTeamMembers(store, '5000', ['oncall-team'])).size, 0);

  // 1. ZERO GitHub API calls when codeowner_me is NOT enabled, even when team_mentions or requested_teams reference uncached teams!
  const mentionEv = {
    project_id: '503',
    repository: 'acme/widget',
    event_type: 'issue.commented',
    dedup_key: 'issue_comment:1001',
    created_at: Date.parse('2026-12-24T09:10:00Z'),
    payload: {
      repository: 'acme/widget',
      event_type: 'issue.commented',
      issue_number: 1,
      is_pull_request: false,
      comment_id: 1001,
      labels: [],
      assignees: [],
      mentions: [],
      team_mentions: ['acme/oncall-team'],
      actor: 'dave',
      actor_user_id: '10004',
    },
  };
  const teamReqEv = {
    project_id: '503',
    repository: 'acme/widget',
    event_type: 'pull_request.review_requested',
    dedup_key: 'pr:81:review_requested:team:oncall-team:d1',
    created_at: Date.parse('2026-12-24T09:12:00Z'),
    payload: {
      repository: 'acme/widget',
      event_type: 'pull_request.review_requested',
      pr_number: 81,
      title: 'Update ops runbook',
      draft: false,
      labels: [],
      requested_reviewers: [],
      requested_teams: ['oncall-team'],
      requested_team: 'oncall-team',
      base_branch: 'main',
      actor: 'dave',
      actor_user_id: '10004',
    },
  };

  const coldMention = await evaluatePersonalEventMatch(
    store,
    'p-alice',
    { personal_filters: { mentions_me: true } },
    mentionEv,
    { githubUrl },
  );
  const coldTeamReq = await evaluatePersonalEventMatch(
    store,
    'p-alice',
    { personal_filters: { review_requested_for_me: true } },
    teamReqEv,
    { githubUrl },
  );
  assert.equal(coldMention.matched, false);
  assert.equal(coldTeamReq.matched, false);
  assert.equal(requests.length, 0, `expected ZERO GitHub API calls when codeowner_me is disabled, got ${JSON.stringify(requests)}`);

  // 2. Background GitHubPermissions installation sync populates github_team_members outside event matching!
  // Pre-seed a cached `flaky-team` (whose member fetch returns 503) and a removed `retired-team` (absent from /orgs/acme/teams):
  // sync must update `oncall-team`, preserve `flaky-team` despite the transient 503, and prune only confirmed-absent `retired-team`.
  await upsertGitHubTeamMembers(store, 'github.com:2000:900', '5000', 'flaky-team', [
    { github_user_id: '10002', github_login: 'bob' },
  ]);
  await upsertGitHubTeamMembers(store, 'github.com:2000:900', '5000', 'retired-team', [
    { github_user_id: '10002', github_login: 'bob' },
  ]);
  const [instRow] = await store.pg.sql`SELECT * FROM github_installations WHERE ref='github.com:2000:900'`;
  await new GitHubPermissions(store, githubUrl).syncInstallation(instRow, { checkAll: true, bypassBackoff: true });
  assert.equal(requests.filter(p => p === '/orgs/acme/teams').length, 1);
  assert.equal(requests.filter(p => p === '/orgs/acme/teams/oncall-team/members').length, 1);
  const syncedTeamMap = await readGitHubTeamMembers(store, '5000', ['oncall-team', 'flaky-team', 'retired-team']);
  assert.deepEqual(syncedTeamMap.get('oncall-team')?.map(m => m.github_user_id), ['10001']);
  assert.deepEqual(syncedTeamMap.get('flaky-team')?.map(m => m.github_user_id), ['10002'], 'partial 503 failure must preserve cached team memberships');
  assert.equal(syncedTeamMap.has('retired-team'), false, 'confirmed-absent team must be pruned on complete org team listing');

  // Now mentions_me and review_requested_for_me hit the populated local cache with ZERO additional GitHub API calls!
  const beforeLocalHits = requests.length;
  const warmMention = await evaluatePersonalEventMatch(
    store,
    'p-alice',
    { personal_filters: { mentions_me: true } },
    mentionEv,
    { githubUrl },
  );
  const warmTeamReq = await evaluatePersonalEventMatch(
    store,
    'p-alice',
    { personal_filters: { review_requested_for_me: true } },
    teamReqEv,
    { githubUrl },
  );
  assert.equal(warmMention.matched, true);
  assert.deepEqual(warmMention.match_reasons, ['mentions_me']);
  assert.equal(warmTeamReq.matched, true);
  assert.deepEqual(warmTeamReq.match_reasons, ['review_requested_for_me']);
  assert.equal(requests.length, beforeLocalHits, 'warm team matching must make zero GitHub API calls');

  // 3. codeowner_me lazily backfills an uncached CODEOWNERS team (`sec-codeowners`), persists it, and refreshes after invalidation.
  const coHit = await evaluatePersonalEventMatch(
    store,
    'p-alice',
    { personal_filters: { codeowner_me: true } },
    teamReqEv,
    { githubUrl },
  );
  assert.equal(coHit.matched, true);
  assert.deepEqual(coHit.match_reasons, ['codeowner_me']);
  assert.equal(requests.filter(p => p === '/orgs/acme/teams/sec-codeowners/members').length, 1);

  // Second evaluation hits persisted cache (no second /teams/sec-codeowners/members call).
  const coSecond = await evaluatePersonalEventMatch(
    store,
    'p-alice',
    { personal_filters: { codeowner_me: true } },
    teamReqEv,
    { githubUrl },
  );
  assert.equal(coSecond.matched, true);
  assert.equal(requests.filter(p => p === '/orgs/acme/teams/sec-codeowners/members').length, 1);

  // After invalidation + updated membership, codeowner_me lazily fetches updated team members.
  teamMembersList = [{ id: 10002, login: 'bob' }];
  await invalidateGitHubTeamMembers(store, '5000', 'sec-codeowners');
  const bobAfterInvalidation = await evaluatePersonalEventMatch(
    store,
    'p-bob',
    { personal_filters: { codeowner_me: true } },
    teamReqEv,
    { githubUrl },
  );
  assert.equal(bobAfterInvalidation.matched, true);
  assert.equal(requests.filter(p => p === '/orgs/acme/teams/sec-codeowners/members').length, 2);

  // 4. GitHub App without `members` permission makes zero team API calls on codeowner_me team sync and fails closed.
  const beforeNoMem = requests.length;
  const noMemEv = {
    project_id: '504',
    repository: 'no-mem-org/widget',
    event_type: 'pull_request.synchronize',
    dedup_key: 'pr:99:synchronize:abc',
    created_at: Date.parse('2026-12-24T09:20:00Z'),
    payload: {
      repository: 'no-mem-org/widget',
      event_type: 'pull_request.synchronize',
      pr_number: 99,
      base_branch: 'main',
      changed_files: ['src/ops/runbook.ts'],
      actor: 'dave',
      actor_user_id: '10004',
    },
  };
  const noMemRes = await evaluatePersonalEventMatch(
    store,
    'p-alice',
    { personal_filters: { codeowner_me: true } },
    noMemEv,
    {
      githubUrl,
      codeownersResolver: {
        fetchCodeownersText: async () => '/src/ops/ @no-mem-org/platform\n',
      },
    },
  );
  assert.equal(noMemRes.matched, false);
  assert.equal(requests.length, beforeNoMem, 'GitHub App without members permission must not make any team API call');
});
