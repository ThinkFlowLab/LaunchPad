import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCanonicalEventEnvelope,
  buildEventEnvelopeSchema,
  createNormalizedWebhookContextFromPayload,
  describeEventSchemas,
  detectScriptDataDependencies,
  fromChannelEventItem,
  fromPersonalDelegateEvent,
  fromProjectTriggerFacts,
  GITHUB_FEED_EVENT_TYPES,
  PERSONAL_SUBSCRIPTION_EVENT_TYPES,
  PLATFORM_ALERT_EVENT_TYPES,
  PLATFORM_EVENT_SCHEMA_REGISTRY,
  PLATFORM_EVENT_TYPES,
  resolveCanonicalEventType,
  validateEventEnvelope,
} from '../../../../dist/events/index.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { CHANNEL_EVENT_TYPES } from '../../../../dist/channels/event-catalog.js';
import { EVENT_TRIGGER_TYPES } from '../../../../dist/triggers/types.js';
import { ALLOWED_TRIGGER_EVENTS } from '../../../../dist/personal-delegates/guardrails.js';
import { eventTypes as scheduleAlertEventTypes } from '../../../../dist/schedules/types.js';

test('single-source Event JSON Schema registry covers every channel, alert, trigger, board-extension, task-wait, and personal-delegate event', () => {
  for (const type of CHANNEL_EVENT_TYPES) {
    assert.ok(resolveCanonicalEventType(type), `channel event ${type} must exist in schema registry`);
  }
  for (const type of scheduleAlertEventTypes) {
    assert.ok(resolveCanonicalEventType(type), `alert event ${type} must exist in schema registry`);
  }
  assert.deepEqual([...scheduleAlertEventTypes], [...PLATFORM_ALERT_EVENT_TYPES], 'schedule alert types must share single source of truth with PLATFORM_ALERT_EVENT_TYPES');
  for (const type of EVENT_TRIGGER_TYPES) {
    assert.ok(resolveCanonicalEventType(type), `project trigger event ${type} must resolve in schema registry`);
  }
  for (const type of ALLOWED_TRIGGER_EVENTS) {
    assert.ok(resolveCanonicalEventType(type), `personal delegate event ${type} must exist in schema registry`);
  }
  for (const type of ['push', 'check_suite.completed', 'status', 'deployment_status']) {
    assert.ok(resolveCanonicalEventType(type), `GitHub task-wait/board event ${type} must exist in schema registry`);
  }

  for (const type of PLATFORM_EVENT_TYPES) {
    const entry = PLATFORM_EVENT_SCHEMA_REGISTRY[type];
    const schema = buildEventEnvelopeSchema(type);
    assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
    assert.equal(schema.additionalProperties, false);
    const check = validateEventEnvelope(entry.example);
    assert.equal(check.valid, true, `example for ${type} failed schema validation: ${check.errors.join('; ')}`);
  }

  const channelDesc = describeEventSchemas({ surface: 'channel_subscription' });
  assert.equal(channelDesc.events.length, CHANNEL_EVENT_TYPES.length);
  const personalDesc = describeEventSchemas({ surface: 'personal_subscription' });
  assert.equal(personalDesc.events.length, PERSONAL_SUBSCRIPTION_EVENT_TYPES.length);
  assert.equal(GITHUB_FEED_EVENT_TYPES.length, 23);
  for (const type of PERSONAL_SUBSCRIPTION_EVENT_TYPES) {
    assert.ok(personalDesc.events.some(e => e.event_type === type), `personal_subscription surface must include ${type}`);
  }
  const alertDesc = describeEventSchemas({ surface: 'notification_subscription' });
  assert.equal(alertDesc.events.length, PLATFORM_ALERT_EVENT_TYPES.length);
  const triggerDesc = describeEventSchemas({ surface: 'project_trigger' });
  assert.equal(triggerDesc.events.length, 5);
  assert.deepEqual(
    triggerDesc.events.map(e => e.event_type).sort(),
    ['board_data.uploaded', 'check_run.completed', 'status', 'workflow_job.completed', 'workflow_run.completed'],
  );
  const delegateDesc = describeEventSchemas({ surface: 'personal_delegate' });
  assert.equal(delegateDesc.events.length, ALLOWED_TRIGGER_EVENTS.length);
  const boardDesc = describeEventSchemas({ surface: 'public_board_extension' });
  assert.deepEqual(boardDesc.events.map(e => e.event_type).sort(), ['push', 'release.published', 'workflow_run.completed']);
  const waitDesc = describeEventSchemas({ surface: 'task_wait' });
  for (const requiredWaitType of ['push', 'check_suite.completed', 'check_run.completed', 'status', 'deployment_status', 'workflow_run.completed', 'workflow_job.completed']) {
    assert.ok(waitDesc.events.some(e => e.event_type === requiredWaitType), `task_wait surface must include ${requiredWaitType}`);
  }
});

test('drift-prevention: channel_event_feed items, project trigger facts, and personal delegate snapshots strictly conform to Event JSON Schema', () => {
  const now = Date.parse('2026-12-22T08:00:00Z');

  // 1. Project trigger facts (workflow_run, workflow_job, board_data.uploaded)
  const triggerCases = [
    fromProjectTriggerFacts({
      project_id: '101',
      repository: 'acme/app',
      event_type: 'workflow_run',
      dedup_key: 'workflow_run:55001:1',
      occurred_at_ms: now,
      bot_dispatched: false,
      facts: {
        event: 'workflow_run',
        action: 'completed',
        workflow: 'Nightly E2E',
        workflow_path: '.github/workflows/e2e.yml',
        workflow_id: 99,
        run_id: 55001,
        run_number: 12,
        run_attempt: 1,
        branch: 'main',
        head_sha: '0123456789abcdef0123456789abcdef01234567',
        pr_number: 42,
        pull_requests: [{ number: 42, head_sha: '0123456789abcdef0123456789abcdef01234567', base_ref: 'main' }],
        conclusion: 'failure',
        trigger_event: 'schedule',
        schedule_guard_fallback: true,
        schedule_guard_dispatch_id: 'd1',
        schedule_guard_cycle_key: 'c1',
        html_url: 'https://github.com/acme/app/actions/runs/55001',
        created_at: '2026-12-22T07:50:00Z',
        updated_at: '2026-12-22T08:00:00Z',
        actor: 'alice',
      },
    }),
    fromProjectTriggerFacts({
      project_id: '101',
      repository: 'acme/app',
      event_type: 'workflow_job',
      dedup_key: 'workflow_job:88001',
      occurred_at_ms: now,
      bot_dispatched: true,
      facts: {
        event: 'workflow_job',
        action: 'completed',
        workflow: 'CI',
        workflow_path: '.github/workflows/ci.yml',
        job_id: 88001,
        job_name: 'e2e',
        run_id: 55001,
        branch: 'main',
        head_sha: '0123456789abcdef0123456789abcdef01234567',
        pr_number: null,
        conclusion: 'failure',
        trigger_event: 'push',
        html_url: 'https://github.com/acme/app/actions/runs/55001/job/88001',
        started_at: '2026-12-22T07:55:00Z',
        completed_at: '2026-12-22T08:00:00Z',
        runner_name: 'arm64-1',
      },
    }),
    fromProjectTriggerFacts({
      project_id: '101',
      repository: 'acme/app',
      event_type: 'status',
      dedup_key: 'status:99001',
      occurred_at_ms: now,
      facts: {
        event: 'status',
        status_id: 99001,
        context: 'Gate / Merge',
        state: 'success',
        description: 'All gates passed',
        sha: '0123456789abcdef0123456789abcdef01234567',
        branch: 'main',
        branches: ['main', 'feat/demo'],
        target_url: 'https://ci.example/99001',
        actor: 'ci-bot',
        created_at: '2026-12-22T08:00:00Z',
        updated_at: '2026-12-22T08:00:00Z',
      },
    }),
    fromProjectTriggerFacts({
      project_id: '101',
      repository: 'acme/app',
      event_type: 'check_run',
      dedup_key: 'check_run:77001',
      occurred_at_ms: now,
      facts: {
        event: 'check_run',
        action: 'completed',
        check_run_id: 77001,
        check_name: 'unit',
        status: 'completed',
        conclusion: 'success',
        branch: 'feat/demo',
        head_sha: '0123456789abcdef0123456789abcdef01234567',
        pr_number: 42,
        pull_requests: [{ number: 42, head_sha: '0123456789abcdef0123456789abcdef01234567', base_ref: 'main' }],
        html_url: 'https://github.com/acme/app/runs/77001',
        started_at: '2026-12-22T07:55:00Z',
        completed_at: '2026-12-22T08:00:00Z',
        actor: 'github-actions[bot]',
      },
    }),
    fromProjectTriggerFacts({
      project_id: '101',
      repository: 'acme/app',
      event_type: 'board_data.uploaded',
      dedup_key: 'board_data:up_99',
      occurred_at_ms: now,
      facts: {
        event: 'board_data.uploaded',
        upload_id: 'up_99',
        source: 'oidc',
        rule_id: 'rule-1',
        rule_name: 'L3 Results',
        paths: ['l3/summary.json'],
        total_bytes: 1024,
        sha256: 'deadbeef',
        git_ref: 'refs/heads/main',
        head_sha: '0123456789abcdef0123456789abcdef01234567',
        trigger_event: 'schedule',
        run_id: 55001,
        actor: 'github-actions[bot]',
      },
    }),
  ];
  for (const env of triggerCases) {
    const check = validateEventEnvelope(env);
    assert.equal(check.valid, true, `trigger envelope ${env.event_type} failed: ${check.errors.join('; ')}`);
  }

  // 2. Personal delegate snapshots across all delegate trigger events
  const sampleSnapshot = {
    number: 108,
    title: 'fix(auth): validate state nonce',
    body: 'Adds regression test.',
    htmlUrl: 'https://github.com/acme/app/pull/108',
    state: 'open',
    draft: false,
    headSha: '0123456789abcdef0123456789abcdef01234567',
    baseRef: 'main',
    baseSha: 'fedcba9876543210fedcba9876543210fedcba98',
    authorUserId: '1001',
    authorLogin: 'bob',
    labels: ['security', 'ready'],
    requestedReviewerIds: ['2002'],
    requestedReviewerLogins: ['alice'],
    requestedTeamSlugs: ['core-reviewers'],
    changedFiles: ['src/auth/oauth.ts', 'test/auth.test.mjs'],
    changedLines: 42,
    checkConclusions: { unit: 'success', e2e: 'success' },
    latestReviewByUser: {
      '2002': { userId: '2002', login: 'alice', state: 'APPROVED', commitId: '0123456789abcdef0123456789abcdef01234567' },
    },
  };
  for (const eventType of ALLOWED_TRIGGER_EVENTS) {
    const env = fromPersonalDelegateEvent({
      project_id: '101',
      repository: 'acme/app',
      event_type: eventType,
      delivery_id: 'd-1',
      occurred_at_ms: now,
      actor: 'alice',
      snapshot: sampleSnapshot,
      extra: {
        added_label: eventType === 'pull_request.labeled' ? 'ready' : null,
        check_name: eventType === 'check_run.completed' ? 'unit' : null,
        check_conclusion: eventType === 'check_run.completed' ? 'success' : null,
        review_state: eventType === 'pull_request_review.submitted' ? 'APPROVED' : null,
        review_body_excerpt: eventType === 'pull_request_review.submitted' ? 'LGTM' : null,
        comment_id: eventType === 'issue_comment.created' ? 9501 : null,
        comment_author: eventType === 'issue_comment.created' ? 'bob' : null,
        comment_body_excerpt: eventType === 'issue_comment.created' ? '@alice Can we keep this fallback?' : null,
        comment_url: eventType === 'issue_comment.created' ? 'https://github.com/acme/app/pull/108#issuecomment-9501' : null,
      },
    });
    const check = validateEventEnvelope(env);
    assert.equal(check.valid, true, `personal delegate envelope ${eventType} failed: ${check.errors.join('; ')}`);
  }

  // 3. Channel feed item conversion
  const chanEnv = fromChannelEventItem({
    project_id: '101',
    repository: 'acme/app',
    event_type: 'issue.opened',
    dedup_key: 'issue:12:opened',
    created_at: now,
    payload: {
      repository: 'acme/app',
      event_type: 'issue.opened',
      issue_number: 12,
      title: 'Bug report',
      body_excerpt: 'details',
      state: 'open',
      labels: ['bug'],
      author: 'alice',
      assignees: [],
      actor: 'alice',
      html_url: 'https://github.com/acme/app/issues/12',
      created_at: '2026-12-22T08:00:00Z',
    },
  });
  assert.equal(validateEventEnvelope(chanEnv).valid, true);

  // Reject unexpected extra data fields (catches producer schema drift!)
  const drifted = {
    ...chanEnv,
    data: { ...chanEnv.data, undocumented_field: 123 },
  };
  const driftRes = validateEventEnvelope(drifted);
  assert.equal(driftRes.valid, false);
  assert.match(driftRes.errors[0], /undocumented_field/);
});

test('detectScriptDataDependencies detects explicit @requires directives and code references while ignoring prose comments', () => {
  assert.deepEqual(
    detectScriptDataDependencies(`
      // @requires pr.changed_files, raw
      function filter(event) { return { decision: 'match', reason: 'ok' }; }
    `),
    ['pr.changed_files', 'raw'],
  );

  assert.deepEqual(
    detectScriptDataDependencies(`
      function filter(event, helpers) {
        if (helpers.anyPathMatch(event.data.changed_files, ['src/auth/**'])) {
          return { decision: 'match', reason: 'auth change' };
        }
        return { decision: 'ignore', reason: 'other' };
      }
    `),
    ['pr.changed_files'],
  );

  // Prose comment mentioning changed_files without @requires does NOT trigger unnecessary PR file fetches.
  assert.deepEqual(
    detectScriptDataDependencies(`
      // Note: we do not inspect changed_files here
      function filter(event) { return { decision: 'ignore', reason: 'skip' }; }
    `),
    [],
  );
});

test('buildCanonicalEventEnvelope redacts registered secrets and enforces the 128 KiB byte ceiling', () => {
  const redactor = new Redactor();
  redactor.add('ghp_super_secret_token_999999999999');

  const env = buildCanonicalEventEnvelope({
    event_type: 'issue.opened',
    occurred_at: Date.parse('2026-12-22T08:00:00Z'),
    project_id: '101',
    repository: 'acme/app',
    dedup_key: 'issue:99:opened',
    redactor,
    data: {
      repository: 'acme/app',
      event_type: 'issue.opened',
      issue_number: 99,
      title: 'Leaked ghp_super_secret_token_999999999999',
      body_excerpt: 'A'.repeat(200_000),
      labels: ['bug'],
      assignees: [],
    },
    raw: { huge: 'B'.repeat(200_000) },
  });

  const encoded = JSON.stringify(env);
  assert.ok(Buffer.byteLength(encoded, 'utf8') <= 128 * 1024, 'envelope must stay <= 128 KiB');
  assert.ok(!encoded.includes('ghp_super_secret_token_999999999999'), 'registered secret must be redacted');
  assert.equal(env.raw, undefined, 'oversized raw payload must be dropped before shrinking structured data');
});

test('drift-prevention: NormalizedWebhookContext.toCanonicalEnvelope and all 6 alert event payloads conform strictly to Draft 2020-12 schemas', () => {
  const now = Date.parse('2026-12-23T08:00:00Z');
  const webhookCases = [
    {
      event: 'issues',
      payload: {
        action: 'opened',
        sender: { id: 1001, login: 'alice' },
        issue: {
          number: 12,
          title: 'Bug for @bob',
          body: 'Details cc @acme/core-team, not alice@example.com or `@charlie`',
          state: 'open',
          labels: [{ name: 'bug' }],
          user: { id: 1001, login: 'alice' },
          assignees: [{ id: 1002, login: 'bob' }],
          html_url: 'https://github.com/acme/app/issues/12',
          created_at: '2026-12-23T08:00:00Z',
        },
      },
      expectedType: 'issue.opened',
    },
    {
      event: 'issues',
      payload: {
        action: 'assigned',
        sender: { id: 1001, login: 'alice' },
        assignee: { id: 1002, login: 'bob' },
        issue: {
          number: 12,
          title: 'Bug',
          body: 'Details',
          state: 'open',
          labels: [{ name: 'bug' }],
          user: { id: 1001, login: 'alice' },
          assignees: [{ id: 1002, login: 'bob' }],
          html_url: 'https://github.com/acme/app/issues/12',
          created_at: '2026-12-23T08:00:00Z',
          updated_at: '2026-12-23T08:01:00Z',
        },
      },
      expectedType: 'issue.assigned',
    },
    {
      event: 'issues',
      payload: {
        action: 'edited',
        sender: { id: 1001, login: 'alice' },
        changes: { body: { from: 'old' } },
        issue: {
          number: 12,
          title: 'Bug',
          body: 'Updated body mentioning @carol',
          state: 'open',
          labels: [],
          user: { id: 1001, login: 'alice' },
          assignees: [],
          html_url: 'https://github.com/acme/app/issues/12',
          created_at: '2026-12-23T08:00:00Z',
          updated_at: '2026-12-23T08:02:00Z',
        },
      },
      expectedType: 'issue.edited',
    },
    {
      event: 'issues',
      payload: {
        action: 'reopened',
        sender: { id: 1003, login: 'carol' },
        issue: {
          number: 12,
          title: 'Bug',
          body: 'Still reproducible',
          state: 'open',
          labels: [],
          user: { id: 1001, login: 'alice' },
          assignees: [],
          html_url: 'https://github.com/acme/app/issues/12',
          created_at: '2026-12-23T08:00:00Z',
          updated_at: '2026-12-23T08:03:00Z',
        },
      },
      expectedType: 'issue.reopened',
    },
    {
      event: 'issue_comment',
      payload: {
        action: 'created',
        sender: { id: 1003, login: 'carol' },
        issue: { number: 12, title: 'Bug', labels: [], user: { id: 1001, login: 'alice' }, assignees: [], html_url: 'https://github.com/acme/app/issues/12' },
        comment: { id: 901, body: 'Confirmed @alice', user: { id: 1003, login: 'carol' }, html_url: 'https://github.com/acme/app/issues/12#issuecomment-901', created_at: '2026-12-23T08:00:00Z' },
      },
      expectedType: 'issue.commented',
    },
    {
      event: 'pull_request',
      payload: {
        action: 'review_requested',
        sender: { id: 1001, login: 'alice' },
        requested_reviewer: { id: 1002, login: 'bob' },
        pull_request: {
          number: 42, title: 'Merge fix', body: 'Fixes #12', draft: false, state: 'open',
          labels: [{ name: 'fix' }], user: { id: 1001, login: 'alice' }, assignees: [],
          requested_reviewers: [{ id: 1002, login: 'bob' }],
          requested_teams: [{ slug: 'core-reviewers' }],
          base: { ref: 'main' }, head: { ref: 'fix/12', sha: '0123456789abcdef0123456789abcdef01234567' },
          html_url: 'https://github.com/acme/app/pull/42', created_at: '2026-12-23T07:00:00Z',
        },
      },
      expectedType: 'pull_request.review_requested',
    },
    {
      event: 'pull_request',
      payload: {
        action: 'synchronize',
        sender: { id: 1001, login: 'alice' },
        pull_request: {
          number: 42, title: 'Merge fix', body: 'Fixes #12', draft: false, state: 'open',
          labels: [], user: { id: 1001, login: 'alice' }, assignees: [],
          requested_reviewers: [{ id: 1002, login: 'bob' }], requested_teams: [],
          base: { ref: 'main' }, head: { ref: 'fix/12', sha: '1111111111111111111111111111111111111111' },
          html_url: 'https://github.com/acme/app/pull/42', created_at: '2026-12-23T07:00:00Z',
        },
      },
      expectedType: 'pull_request.synchronize',
    },
    {
      event: 'pull_request',
      payload: {
        action: 'labeled',
        sender: { id: 1002, login: 'bob' },
        label: { name: 'urgent' },
        pull_request: {
          number: 42, title: 'Merge fix', body: 'Fixes #12', draft: false, state: 'open',
          labels: [{ name: 'urgent' }], user: { id: 1001, login: 'alice' }, assignees: [],
          base: { ref: 'main' }, head: { ref: 'fix/12', sha: '0123456789abcdef0123456789abcdef01234567' },
          html_url: 'https://github.com/acme/app/pull/42', created_at: '2026-12-23T07:00:00Z',
        },
      },
      expectedType: 'pull_request.labeled',
    },
    {
      event: 'pull_request',
      payload: {
        action: 'assigned',
        sender: { id: 1001, login: 'alice' },
        assignee: { id: 1002, login: 'bob' },
        pull_request: {
          number: 42, title: 'Merge fix', body: 'Fixes #12', draft: false, state: 'open',
          labels: [], user: { id: 1001, login: 'alice' }, assignees: [{ id: 1002, login: 'bob' }],
          base: { ref: 'main' }, head: { ref: 'fix/12', sha: '0123456789abcdef0123456789abcdef01234567' },
          html_url: 'https://github.com/acme/app/pull/42', created_at: '2026-12-23T07:00:00Z',
        },
      },
      expectedType: 'pull_request.assigned',
    },
    {
      event: 'pull_request',
      payload: {
        action: 'edited',
        sender: { id: 1001, login: 'alice' },
        changes: { title: { from: 'Old' }, body: { from: 'Old body' } },
        pull_request: {
          number: 42, title: 'Merge fix', body: 'Ping @carol', draft: false, state: 'open',
          labels: [], user: { id: 1001, login: 'alice' }, assignees: [],
          base: { ref: 'main' }, head: { ref: 'fix/12', sha: '0123456789abcdef0123456789abcdef01234567' },
          html_url: 'https://github.com/acme/app/pull/42', created_at: '2026-12-23T07:00:00Z',
        },
      },
      expectedType: 'pull_request.edited',
    },
    {
      event: 'pull_request',
      payload: {
        action: 'reopened',
        sender: { id: 1001, login: 'alice' },
        pull_request: {
          number: 42, title: 'Merge fix', body: 'Reopened', draft: false, state: 'open',
          labels: [], user: { id: 1001, login: 'alice' }, assignees: [],
          base: { ref: 'main' }, head: { ref: 'fix/12', sha: '0123456789abcdef0123456789abcdef01234567' },
          html_url: 'https://github.com/acme/app/pull/42', created_at: '2026-12-23T07:00:00Z',
        },
      },
      expectedType: 'pull_request.reopened',
    },
    {
      event: 'pull_request_review_comment',
      payload: {
        action: 'created',
        sender: { id: 1002, login: 'bob' },
        pull_request: {
          number: 42, title: 'Merge fix', draft: false, state: 'open',
          labels: [{ name: 'fix' }], user: { id: 1001, login: 'alice' }, assignees: [],
          requested_reviewers: [{ id: 1002, login: 'bob' }], requested_teams: [],
          base: { ref: 'main' }, head: { ref: 'fix/12', sha: '0123456789abcdef0123456789abcdef01234567' },
          html_url: 'https://github.com/acme/app/pull/42',
        },
        comment: {
          id: 9101,
          path: 'src/auth/oauth.ts',
          line: 42,
          original_line: 40,
          side: 'RIGHT',
          commit_id: '0123456789abcdef0123456789abcdef01234567',
          in_reply_to_id: null,
          body: '@alice Please handle empty nonce here.',
          user: { id: 1002, login: 'bob' },
          html_url: 'https://github.com/acme/app/pull/42#discussion_r9101',
          created_at: '2026-12-23T08:05:00Z',
        },
      },
      expectedType: 'pull_request_review_comment.created',
    },
    {
      event: 'pull_request',
      payload: {
        action: 'closed',
        sender: { login: 'bob' },
        pull_request: {
          number: 42, title: 'Merge fix', body: 'Fixes #12', draft: false, state: 'closed', merged: true,
          merged_by: { login: 'bob' }, merge_commit_sha: '1111111111111111111111111111111111111111',
          labels: [{ name: 'fix' }], user: { login: 'alice' }, assignees: [],
          base: { ref: 'main' }, head: { ref: 'fix/12', sha: '0123456789abcdef0123456789abcdef01234567' },
          html_url: 'https://github.com/acme/app/pull/42', created_at: '2026-12-23T07:00:00Z',
        },
      },
      expectedType: 'pull_request.merged',
    },
    {
      event: 'workflow_run',
      payload: {
        action: 'completed',
        sender: { login: 'github-actions[bot]' },
        workflow: { name: 'CI', path: '.github/workflows/ci.yml' },
        workflow_run: {
          id: 55001, name: 'CI', display_title: 'CI #12', run_number: 12, run_attempt: 1, status: 'completed',
          conclusion: 'failure', event: 'push', head_branch: 'main', head_sha: '0123456789abcdef0123456789abcdef01234567',
          html_url: 'https://github.com/acme/app/actions/runs/55001', created_at: '2026-12-23T07:50:00Z', updated_at: '2026-12-23T08:00:00Z',
        },
      },
      expectedType: 'workflow_run.completed',
    },
    {
      event: 'workflow_job',
      payload: {
        action: 'completed',
        sender: { login: 'github-actions[bot]' },
        workflow_job: {
          id: 88001, run_id: 55001, name: 'unit', workflow_name: 'CI', status: 'completed', conclusion: 'failure',
          head_branch: 'main', head_sha: '0123456789abcdef0123456789abcdef01234567', runner_name: 'arm64-1',
          html_url: 'https://github.com/acme/app/actions/runs/55001/job/88001', started_at: '2026-12-23T07:55:00Z', completed_at: '2026-12-23T08:00:00Z',
        },
      },
      expectedType: 'workflow_job.completed',
    },
    {
      event: 'release',
      payload: {
        action: 'published',
        sender: { login: 'alice' },
        release: { id: 301, tag_name: 'v1.0.0', name: 'v1.0.0', body: 'Notes', prerelease: false, draft: false, target_commitish: 'main', author: { login: 'alice' }, html_url: 'https://github.com/acme/app/releases/tag/v1.0.0', published_at: '2026-12-23T08:00:00Z' },
      },
      expectedType: 'release.published',
    },
    {
      event: 'push',
      payload: {
        ref: 'refs/heads/main',
        before: '1111111111111111111111111111111111111111',
        after: '0123456789abcdef0123456789abcdef01234567',
        created: false,
        deleted: false,
        forced: false,
        compare: 'https://github.com/acme/app/compare/1111111...0123456',
        pusher: { name: 'alice' },
        sender: { login: 'alice' },
        commits: [{ added: ['src/new.ts'], modified: ['README.md'], removed: [] }],
      },
      expectedType: 'push',
    },
    {
      event: 'check_run',
      payload: {
        action: 'completed',
        sender: { login: 'github-actions[bot]' },
        check_run: {
          id: 7701, name: 'unit', status: 'completed', conclusion: 'success',
          head_sha: '0123456789abcdef0123456789abcdef01234567',
          check_suite: { head_branch: 'main' },
          pull_requests: [{ number: 42, head: { sha: '0123456789abcdef0123456789abcdef01234567' }, base: { ref: 'main' } }],
          html_url: 'https://github.com/acme/app/runs/7701', started_at: '2026-12-23T07:55:00Z', completed_at: '2026-12-23T08:00:00Z',
        },
      },
      expectedType: 'check_run.completed',
    },
    {
      event: 'check_suite',
      payload: {
        action: 'completed',
        sender: { login: 'github-actions[bot]' },
        check_suite: {
          id: 7702, status: 'completed', conclusion: 'failure', head_branch: 'main',
          head_sha: '0123456789abcdef0123456789abcdef01234567', app: { slug: 'github-actions', name: 'GitHub Actions' },
          pull_requests: [{ number: 42 }], html_url: 'https://github.com/acme/app/commit/0123456',
          created_at: '2026-12-23T07:55:00Z', updated_at: '2026-12-23T08:00:00Z',
        },
      },
      expectedType: 'check_suite.completed',
    },
    {
      event: 'status',
      payload: {
        id: 8801, context: 'ci/unit', state: 'success', description: 'Passed',
        sha: '0123456789abcdef0123456789abcdef01234567', branches: [{ name: 'main' }],
        target_url: 'https://ci.example/8801', sender: { login: 'ci-bot' },
        created_at: '2026-12-23T08:00:00Z', updated_at: '2026-12-23T08:00:00Z',
      },
      expectedType: 'status',
    },
    {
      event: 'deployment_status',
      payload: {
        sender: { login: 'deploy-bot' },
        deployment: { id: 6600, environment: 'staging', ref: 'refs/heads/main', sha: '0123456789abcdef0123456789abcdef01234567' },
        deployment_status: { id: 6601, environment: 'staging', state: 'success', description: 'Deployed', target_url: 'https://deploy.example/6601', environment_url: 'https://staging.example', created_at: '2026-12-23T08:00:00Z', updated_at: '2026-12-23T08:00:00Z' },
      },
      expectedType: 'deployment_status',
    },
  ];

  for (const tc of webhookCases) {
    const ctx = createNormalizedWebhookContextFromPayload({
      repositoryId: '101',
      repositoryFullName: 'acme/app',
      event: tc.event,
      payload: tc.payload,
      deliveryId: 'd-1',
      deliveryRecordId: 'del-1',
      nowMs: now,
    });
    assert.equal(ctx.canonicalEventType, tc.expectedType, `canonicalEventType mismatch for ${tc.event}`);
    const env = ctx.toCanonicalEnvelope();
    assert.ok(env, `expected envelope for ${tc.event}`);
    const check = validateEventEnvelope(env);
    assert.equal(check.valid, true, `NormalizedWebhookContext envelope for ${tc.event} failed: ${check.errors.join('; ')}`);
  }

  const alertItems = [
    { event_type: 'task.failed', dedup_key: 'task:t1:1', payload: { task_id: 't1', status: 'failed', error: 'timeout', attempt: 1 } },
    { event_type: 'ci.failed', dedup_key: 'ci:d1', payload: { source_event: 'workflow_run', run_id: 55001, conclusion: 'failure', delivery_id: 'd1', incident: 'ci:workflow_run:55001', branch: 'main' } },
    { event_type: 'ci.recovered', dedup_key: 'ci:d2', payload: { source_event: 'workflow_run', run_id: 55001, conclusion: 'success', delivery_id: 'd2', incident: 'ci:workflow_run:55001', branch: 'main' } },
    {
      event_type: 'approval.tightened',
      dedup_key: 'approval:101:1',
      payload: {
        repository_id: '101', risk_type_id: 'routine', mode: 'shadow', action: 'tightened',
        reasons: ['escape_rate_above_threshold'],
        window: { merged: 10, escapes: 2, rate: 0.2 }, baseline: { merged: 20, escapes: 0, rate: 0 },
        threshold_rate: 0.05, nightly_consecutive_failures: 0,
        overlay: { min_required_approvals: 1, required_signals: ['ai_review_clean'], manual_merge: false },
      },
    },
    {
      event_type: 'review.pruning.suggested',
      dedup_key: 'review.pruning:101:r1:zero_adoption:2026-12-23',
      payload: {
        repository_id: '101', rule_id: 'r1', category: 'logic', suggestion: 'zero_adoption',
        reasons: ['zero_adoption'], exposures: 25, adopted: 0, dismissed: 12,
        adoption_rate: 0, dismissal_rate: 0.48, window_days: 90, min_exposures: 20,
      },
    },
    {
      event_type: 'review.hotspot.concurrency',
      dedup_key: 'review.hotspot:101:src/events:2026-12-23',
      payload: {
        repository_id: '101', directory: 'src/events', hits: 4, concurrent_open_prs: 3,
        threshold: 3, open_pr_numbers: [1, 2, 3], window_days: 30,
      },
    },
  ];
  for (const item of alertItems) {
    const env = fromChannelEventItem({
      project_id: '101',
      repository: 'acme/app',
      event_type: item.event_type,
      dedup_key: item.dedup_key,
      created_at: now,
      payload: item.payload,
    });
    const check = validateEventEnvelope(env);
    assert.equal(check.valid, true, `alert event ${item.event_type} failed schema validation: ${check.errors.join('; ')}`);
  }
});
