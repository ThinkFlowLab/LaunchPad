import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCanonicalEventEnvelope,
  buildEventEnvelopeSchema,
  describeEventSchemas,
  detectScriptDataDependencies,
  fromChannelEventItem,
  fromPersonalDelegateEvent,
  fromProjectTriggerFacts,
  PLATFORM_EVENT_SCHEMA_REGISTRY,
  PLATFORM_EVENT_TYPES,
  resolveCanonicalEventType,
  validateEventEnvelope,
} from '../../../../dist/events/index.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { CHANNEL_EVENT_TYPES } from '../../../../dist/channels/event-catalog.js';
import { EVENT_TRIGGER_TYPES } from '../../../../dist/triggers/types.js';
import { ALLOWED_TRIGGER_EVENTS } from '../../../../dist/personal-delegates/guardrails.js';

test('single-source Event JSON Schema registry covers every channel, trigger, and personal-delegate event', () => {
  for (const type of CHANNEL_EVENT_TYPES) {
    assert.ok(resolveCanonicalEventType(type), `channel event ${type} must exist in schema registry`);
  }
  for (const type of EVENT_TRIGGER_TYPES) {
    assert.ok(resolveCanonicalEventType(type), `project trigger event ${type} must resolve in schema registry`);
  }
  for (const type of ALLOWED_TRIGGER_EVENTS) {
    assert.ok(resolveCanonicalEventType(type), `personal delegate event ${type} must exist in schema registry`);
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
  const triggerDesc = describeEventSchemas({ surface: 'project_trigger' });
  assert.equal(triggerDesc.events.length, 3);
  const delegateDesc = describeEventSchemas({ surface: 'personal_delegate' });
  assert.equal(delegateDesc.events.length, ALLOWED_TRIGGER_EVENTS.length);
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
