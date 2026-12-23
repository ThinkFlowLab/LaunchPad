import type { Json } from '../core/security.js';
import {
  EVENT_ENVELOPE_SCHEMA_VERSION,
  EVENT_FILTER_DECISIONS,
  EVENT_FILTER_LIMITS,
  PLATFORM_EVENT_TYPES,
  resolveCanonicalEventType,
  type CanonicalEventEnvelope,
  type EventDataDependency,
  type EventSurface,
  type PlatformEventType,
} from './types.js';

export const JSON_SCHEMA_DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema' as const;

export interface EventDataDependencySpec {
  key: EventDataDependency;
  fields: string[];
  note: string;
}

export interface PlatformEventSchemaEntry {
  event_type: PlatformEventType;
  aliases?: string[];
  category: 'github' | 'platform';
  surfaces: EventSurface[];
  label: string;
  description: string;
  optional_dependencies: EventDataDependencySpec[];
  data_schema: Json;
  example: CanonicalEventEnvelope;
}

const nullableString: Json = { type: ['string', 'null'] };
const nullableInt: Json = { type: ['integer', 'null'] };
const nullableNumber: Json = { type: ['number', 'null'] };
const stringArray: Json = { type: 'array', items: { type: 'string' } };
const intArray: Json = { type: 'array', items: { type: 'integer' } };
const tighteningMetricWindowSchema: Json = {
  type: 'object',
  properties: {
    merged: { type: 'integer', minimum: 0 },
    escapes: { type: 'integer', minimum: 0 },
    rate: nullableNumber,
  },
  required: ['merged', 'escapes', 'rate'],
  additionalProperties: false,
};
const tighteningOverlaySchema: Json = {
  type: 'object',
  properties: {
    min_required_approvals: { type: 'integer', minimum: 0 },
    required_signals: stringArray,
    manual_merge: { type: 'boolean' },
  },
  required: ['min_required_approvals', 'required_signals', 'manual_merge'],
  additionalProperties: false,
};

function ciAlertDataSchema(conclusions: readonly string[]): Json {
  return {
    type: 'object',
    properties: {
      repository: { type: 'string' },
      event_type: { type: 'string' },
      source_event: { type: 'string', enum: ['workflow_run', 'check_run', 'check_suite'] },
      run_id: { type: 'integer', minimum: 1 },
      conclusion: { type: 'string', enum: [...conclusions] },
      delivery_id: nullableString,
      incident: nullableString,
      workflow_name: nullableString,
      workflow_path: nullableString,
      check_name: nullableString,
      branch: nullableString,
      head_sha: nullableString,
      actor: nullableString,
      html_url: nullableString,
    },
    required: ['repository', 'event_type', 'run_id', 'conclusion'],
    additionalProperties: false,
  };
}
const linkItemSchema: Json = {
  type: 'object',
  properties: {
    number: nullableInt,
    url: { type: 'string' },
    title: nullableString,
    state: nullableString,
  },
  required: ['number', 'url'],
  additionalProperties: false,
};
const prRefItemSchema: Json = {
  type: 'object',
  properties: {
    number: { type: 'integer', minimum: 1 },
    head_sha: { type: 'string' },
    base_ref: { type: 'string' },
  },
  required: ['number'],
  additionalProperties: false,
};
const latestReviewItemSchema: Json = {
  type: 'object',
  properties: {
    user_id: { type: 'string' },
    login: { type: 'string' },
    state: { type: 'string' },
    commit_id: { type: 'string' },
  },
  required: ['user_id', 'login', 'state', 'commit_id'],
  additionalProperties: false,
};

const PR_CHANGED_FILES_DEP: EventDataDependencySpec = {
  key: 'pr.changed_files',
  fields: ['data.changed_files'],
  note: 'GitHub PR webhooks omit changed_files; LaunchPad fetches them on demand when filters.path_patterns is set or when filter_script references changed_files / declares // @requires pr.changed_files.',
};

const PR_DELEGATE_SNAPSHOT_DEPS: EventDataDependencySpec[] = [
  {
    key: 'pr.changed_files',
    fields: ['data.changed_files'],
    note: 'Populated from live PR snapshot (up to 300 files).',
  },
  {
    key: 'pr.changed_lines',
    fields: ['data.changed_lines'],
    note: 'Populated from live PR snapshot additions + deletions.',
  },
  {
    key: 'pr.checks',
    fields: ['data.check_conclusions'],
    note: 'Map of check run / commit status name to lowercase conclusion or pending state.',
  },
  {
    key: 'pr.reviews',
    fields: ['data.latest_reviews'],
    note: 'Latest decisive PR review per reviewer.',
  },
];

function issueDataSchema(extraProps: Json = {}): Json {
  return {
    type: 'object',
    properties: {
      repository: { type: 'string' },
      event_type: { type: 'string' },
      issue_number: { type: 'integer', minimum: 1 },
      title: nullableString,
      body_excerpt: nullableString,
      state: nullableString,
      labels: stringArray,
      author: nullableString,
      assignees: stringArray,
      actor: nullableString,
      html_url: nullableString,
      created_at: nullableString,
      ...extraProps,
    },
    required: ['repository', 'event_type', 'issue_number', 'labels', 'assignees'],
    additionalProperties: false,
  };
}

function pullRequestDataSchema(extraProps: Json = {}, requiredExtra: string[] = []): Json {
  return {
    type: 'object',
    properties: {
      repository: { type: 'string' },
      event_type: { type: 'string' },
      pr_number: { type: 'integer', minimum: 1 },
      title: nullableString,
      body_excerpt: nullableString,
      draft: { type: 'boolean' },
      state: nullableString,
      merged: { type: 'boolean' },
      merged_by: nullableString,
      merge_commit_sha: nullableString,
      labels: stringArray,
      author: nullableString,
      pr_author: nullableString,
      assignees: stringArray,
      base_branch: nullableString,
      head_branch: nullableString,
      branch: nullableString,
      head_sha: nullableString,
      changed_files: stringArray,
      changed_lines: { type: 'integer', minimum: 0 },
      requested_reviewers: stringArray,
      requested_teams: stringArray,
      check_conclusions: { type: 'object', additionalProperties: { type: 'string' } },
      latest_reviews: { type: 'array', items: latestReviewItemSchema },
      actor: nullableString,
      html_url: nullableString,
      created_at: nullableString,
      ...extraProps,
    },
    required: ['repository', 'event_type', 'pr_number', 'draft', 'labels', ...requiredExtra],
    additionalProperties: false,
  };
}

function reviewSubmittedDataSchema(): Json {
  return {
    type: 'object',
    properties: {
      repository: { type: 'string' },
      event_type: { type: 'string' },
      pr_number: { type: 'integer', minimum: 1 },
      title: nullableString,
      body_excerpt: nullableString,
      draft: { type: 'boolean' },
      state: nullableString,
      review_id: nullableInt,
      review_state: nullableString,
      review_conclusion: nullableString,
      review_body_excerpt: nullableString,
      labels: stringArray,
      author: nullableString,
      pr_author: nullableString,
      assignees: stringArray,
      base_branch: nullableString,
      head_branch: nullableString,
      branch: nullableString,
      head_sha: nullableString,
      changed_files: stringArray,
      changed_lines: { type: 'integer', minimum: 0 },
      requested_reviewers: stringArray,
      requested_teams: stringArray,
      check_conclusions: { type: 'object', additionalProperties: { type: 'string' } },
      latest_reviews: { type: 'array', items: latestReviewItemSchema },
      actor: nullableString,
      html_url: nullableString,
      pr_url: nullableString,
      submitted_at: nullableString,
    },
    required: ['repository', 'event_type', 'pr_number', 'labels'],
    additionalProperties: false,
  };
}

function taskEventDataSchema(): Json {
  return {
    type: 'object',
    properties: {
      repository: { type: 'string' },
      event_type: { type: 'string' },
      task_id: { type: 'string' },
      task_kind: { type: 'string' },
      task_status: { type: 'string' },
      task_source: { type: 'string' },
      task_outcome: { type: 'string' },
      title: nullableString,
      root_cause_summary: nullableString,
      error_code: nullableString,
      human_decision: {
        anyOf: [
          { type: 'null' },
          {
            type: 'object',
            properties: {
              question: nullableString,
              recommendation: nullableString,
              options_count: { type: 'integer', minimum: 0 },
            },
            additionalProperties: false,
          },
        ],
      },
      review_conclusion: nullableString,
      workflow_name: nullableString,
      workflow_path: nullableString,
      workflow_run_name: nullableString,
      run_name: nullableString,
      display_title: nullableString,
      run_id: nullableInt,
      branch: nullableString,
      object_type: nullableString,
      object_number: nullableInt,
      issues: { type: 'array', items: linkItemSchema },
      pull_requests: { type: 'array', items: linkItemSchema },
      console_url: nullableString,
      html_url: nullableString,
    },
    required: ['repository', 'event_type', 'task_id', 'task_kind', 'task_status', 'task_source', 'task_outcome', 'issues', 'pull_requests'],
    additionalProperties: false,
  };
}

function exampleEnvelope(
  event_type: PlatformEventType,
  dedup_key: string,
  actor: string | null,
  data: Json,
): CanonicalEventEnvelope {
  return {
    schema_version: EVENT_ENVELOPE_SCHEMA_VERSION,
    event_type,
    occurred_at: '2026-12-22T08:00:00.000Z',
    project: { id: 'repo_demo_1', repository: 'acme/launchpad' },
    actor,
    dedup_key,
    data: { repository: 'acme/launchpad', event_type, ...data },
  };
}

export const PLATFORM_EVENT_SCHEMA_REGISTRY: Readonly<Record<PlatformEventType, PlatformEventSchemaEntry>> = {
  'issue.opened': {
    event_type: 'issue.opened',
    category: 'github',
    surfaces: ['channel_subscription', 'task_wait'],
    label: 'Issue 新建',
    description: 'GitHub issue opened event.',
    optional_dependencies: [],
    data_schema: issueDataSchema(),
    example: exampleEnvelope('issue.opened', 'issue:42:opened', 'alice', {
      issue_number: 42,
      title: 'Login fails after OAuth redirect',
      body_excerpt: 'Steps to reproduce...',
      state: 'open',
      labels: ['bug', 'P1'],
      author: 'alice',
      assignees: ['bob'],
      actor: 'alice',
      html_url: 'https://github.com/acme/launchpad/issues/42',
      created_at: '2026-12-22T08:00:00Z',
    }),
  },
  'issue.labeled': {
    event_type: 'issue.labeled',
    category: 'github',
    surfaces: ['channel_subscription', 'task_wait'],
    label: 'Issue 打标签',
    description: 'GitHub issue labeled event (includes added_label).',
    optional_dependencies: [],
    data_schema: issueDataSchema({ added_label: nullableString }),
    example: exampleEnvelope('issue.labeled', 'issue:42:labeled:p0:d1', 'bob', {
      issue_number: 42,
      title: 'Login fails after OAuth redirect',
      body_excerpt: 'Steps to reproduce...',
      state: 'open',
      labels: ['bug', 'P0'],
      added_label: 'P0',
      author: 'alice',
      assignees: ['bob'],
      actor: 'bob',
      html_url: 'https://github.com/acme/launchpad/issues/42',
      created_at: '2026-12-22T08:00:00Z',
    }),
  },
  'issue.closed': {
    event_type: 'issue.closed',
    category: 'github',
    surfaces: ['channel_subscription', 'task_wait'],
    label: 'Issue 关闭',
    description: 'GitHub issue closed event (includes state_reason).',
    optional_dependencies: [],
    data_schema: issueDataSchema({ state_reason: nullableString }),
    example: exampleEnvelope('issue.closed', 'issue:42:closed:d2', 'bob', {
      issue_number: 42,
      title: 'Login fails after OAuth redirect',
      body_excerpt: 'Fixed in PR #45',
      state: 'closed',
      state_reason: 'completed',
      labels: ['bug'],
      author: 'alice',
      assignees: ['bob'],
      actor: 'bob',
      html_url: 'https://github.com/acme/launchpad/issues/42',
      created_at: '2026-12-22T08:00:00Z',
    }),
  },
  'issue.commented': {
    event_type: 'issue.commented',
    category: 'github',
    surfaces: ['channel_subscription', 'task_wait'],
    label: 'Issue/PR 评论',
    description: 'GitHub issue or PR comment created event.',
    optional_dependencies: [],
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        issue_number: { type: 'integer', minimum: 1 },
        is_pull_request: { type: 'boolean' },
        title: nullableString,
        comment_id: { type: 'integer', minimum: 1 },
        comment_body_excerpt: nullableString,
        labels: stringArray,
        author: nullableString,
        issue_author: nullableString,
        assignees: stringArray,
        actor: nullableString,
        html_url: nullableString,
        issue_url: nullableString,
        created_at: nullableString,
      },
      required: ['repository', 'event_type', 'issue_number', 'is_pull_request', 'comment_id', 'labels', 'assignees'],
      additionalProperties: false,
    },
    example: exampleEnvelope('issue.commented', 'issue_comment:9001', 'carol', {
      issue_number: 42,
      is_pull_request: false,
      title: 'Login fails after OAuth redirect',
      comment_id: 9001,
      comment_body_excerpt: 'Can reproduce on Safari 18.',
      labels: ['bug'],
      author: 'carol',
      issue_author: 'alice',
      assignees: ['bob'],
      actor: 'carol',
      html_url: 'https://github.com/acme/launchpad/issues/42#issuecomment-9001',
      issue_url: 'https://github.com/acme/launchpad/issues/42',
      created_at: '2026-12-22T08:00:00Z',
    }),
  },
  'pull_request.opened': {
    event_type: 'pull_request.opened',
    category: 'github',
    surfaces: ['channel_subscription', 'task_wait'],
    label: 'PR 新建',
    description: 'GitHub pull request opened event.',
    optional_dependencies: [PR_CHANGED_FILES_DEP],
    data_schema: pullRequestDataSchema(),
    example: exampleEnvelope('pull_request.opened', 'pr:108:opened', 'alice', {
      pr_number: 108,
      title: 'feat(auth): tighten OAuth state validation',
      body_excerpt: 'Adds stricter CSRF validation.',
      draft: false,
      state: 'open',
      merged: false,
      labels: ['security'],
      author: 'alice',
      assignees: [],
      base_branch: 'main',
      head_branch: 'feat/oauth-state',
      branch: 'feat/oauth-state',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      changed_files: ['src/auth/oauth.ts'],
      actor: 'alice',
      html_url: 'https://github.com/acme/launchpad/pull/108',
      created_at: '2026-12-22T08:00:00Z',
    }),
  },
  'pull_request.ready_for_review': {
    event_type: 'pull_request.ready_for_review',
    category: 'github',
    surfaces: ['channel_subscription', 'personal_delegate', 'task_wait'],
    label: 'PR 转为待检视',
    description: 'GitHub draft pull request marked ready for review.',
    optional_dependencies: [PR_CHANGED_FILES_DEP],
    data_schema: pullRequestDataSchema(),
    example: exampleEnvelope('pull_request.ready_for_review', 'pr:108:ready_for_review:01234567', 'alice', {
      pr_number: 108,
      title: 'feat(auth): tighten OAuth state validation',
      body_excerpt: 'Ready for review.',
      draft: false,
      state: 'open',
      merged: false,
      labels: ['security'],
      author: 'alice',
      assignees: [],
      base_branch: 'main',
      head_branch: 'feat/oauth-state',
      branch: 'feat/oauth-state',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      changed_files: ['src/auth/oauth.ts'],
      actor: 'alice',
      html_url: 'https://github.com/acme/launchpad/pull/108',
      created_at: '2026-12-22T08:00:00Z',
    }),
  },
  'pull_request.merged': {
    event_type: 'pull_request.merged',
    category: 'github',
    surfaces: ['channel_subscription', 'task_wait'],
    label: 'PR 已合入',
    description: 'GitHub pull request closed and merged.',
    optional_dependencies: [PR_CHANGED_FILES_DEP],
    data_schema: pullRequestDataSchema(),
    example: exampleEnvelope('pull_request.merged', 'pr:108:merged', 'bob', {
      pr_number: 108,
      title: 'feat(auth): tighten OAuth state validation',
      body_excerpt: 'Adds stricter CSRF validation.',
      draft: false,
      state: 'closed',
      merged: true,
      merged_by: 'bob',
      merge_commit_sha: 'fedcba9876543210fedcba9876543210fedcba98',
      labels: ['security'],
      author: 'alice',
      assignees: [],
      base_branch: 'main',
      head_branch: 'feat/oauth-state',
      branch: 'feat/oauth-state',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      changed_files: ['src/auth/oauth.ts'],
      actor: 'bob',
      html_url: 'https://github.com/acme/launchpad/pull/108',
      created_at: '2026-12-22T08:00:00Z',
    }),
  },
  'pull_request.closed': {
    event_type: 'pull_request.closed',
    category: 'github',
    surfaces: ['channel_subscription', 'task_wait'],
    label: 'PR 未合入关闭',
    description: 'GitHub pull request closed without merging.',
    optional_dependencies: [PR_CHANGED_FILES_DEP],
    data_schema: pullRequestDataSchema(),
    example: exampleEnvelope('pull_request.closed', 'pr:108:closed:d3', 'alice', {
      pr_number: 108,
      title: 'WIP: experiment',
      body_excerpt: null,
      draft: false,
      state: 'closed',
      merged: false,
      labels: [],
      author: 'alice',
      assignees: [],
      base_branch: 'main',
      head_branch: 'exp/test',
      branch: 'exp/test',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      actor: 'alice',
      html_url: 'https://github.com/acme/launchpad/pull/108',
      created_at: '2026-12-22T08:00:00Z',
    }),
  },
  'pull_request.review_submitted': {
    event_type: 'pull_request.review_submitted',
    category: 'github',
    surfaces: ['channel_subscription', 'task_wait'],
    label: 'PR 检视提交',
    description: 'GitHub pull request review submitted event.',
    optional_dependencies: [PR_CHANGED_FILES_DEP],
    data_schema: reviewSubmittedDataSchema(),
    example: exampleEnvelope('pull_request.review_submitted', 'pr_review:777', 'bob', {
      pr_number: 108,
      title: 'feat(auth): tighten OAuth state validation',
      review_id: 777,
      review_state: 'changes_requested',
      review_conclusion: 'changes_requested',
      review_body_excerpt: 'Please add a test for expired state.',
      labels: ['security'],
      author: 'bob',
      pr_author: 'alice',
      assignees: [],
      base_branch: 'main',
      head_branch: 'feat/oauth-state',
      branch: 'feat/oauth-state',
      actor: 'bob',
      html_url: 'https://github.com/acme/launchpad/pull/108#pullrequestreview-777',
      pr_url: 'https://github.com/acme/launchpad/pull/108',
      submitted_at: '2026-12-22T08:00:00Z',
    }),
  },
  'workflow_run.completed': {
    event_type: 'workflow_run.completed',
    aliases: ['workflow_run'],
    category: 'github',
    surfaces: ['channel_subscription', 'project_trigger', 'task_wait', 'public_board_extension'],
    label: 'Actions 工作流完成',
    description: 'GitHub Actions workflow_run completed event, enriched with schedule_guard_fallback and bot_dispatched.',
    optional_dependencies: [],
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        workflow: nullableString,
        workflow_id: nullableInt,
        workflow_name: nullableString,
        workflow_path: nullableString,
        run_name: nullableString,
        workflow_run_name: nullableString,
        display_title: nullableString,
        run_id: { type: 'integer', minimum: 1 },
        run_number: nullableInt,
        run_attempt: { type: 'integer', minimum: 1 },
        branch: nullableString,
        head_sha: nullableString,
        pr_number: nullableInt,
        pull_requests: { type: 'array', items: prRefItemSchema },
        conclusion: nullableString,
        trigger_event: nullableString,
        schedule_guard_fallback: { type: 'boolean' },
        schedule_guard_cycle_key: nullableString,
        schedule_guard_dispatch_id: nullableString,
        bot_dispatched: { type: 'boolean' },
        bot_dispatch_source: nullableString,
        bot_dispatch_task_id: nullableString,
        actor: nullableString,
        html_url: nullableString,
        created_at: nullableString,
        updated_at: nullableString,
      },
      required: ['repository', 'event_type', 'run_id', 'run_attempt', 'schedule_guard_fallback', 'bot_dispatched'],
      additionalProperties: false,
    },
    example: exampleEnvelope('workflow_run.completed', 'workflow_run:55001:1', 'github-actions[bot]', {
      workflow_name: 'Nightly E2E',
      workflow_path: '.github/workflows/e2e.yml',
      run_name: 'L3 UI E2E (main)',
      workflow_run_name: 'L3 UI E2E (main)',
      display_title: 'L3 UI E2E (main)',
      run_id: 55001,
      run_number: 120,
      run_attempt: 1,
      branch: 'main',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      conclusion: 'failure',
      trigger_event: 'schedule',
      schedule_guard_fallback: false,
      bot_dispatched: false,
      actor: 'github-actions[bot]',
      html_url: 'https://github.com/acme/launchpad/actions/runs/55001',
      created_at: '2026-12-22T07:50:00Z',
      updated_at: '2026-12-22T08:00:00Z',
    }),
  },
  'workflow_job.completed': {
    event_type: 'workflow_job.completed',
    aliases: ['workflow_job'],
    category: 'github',
    surfaces: ['channel_subscription', 'project_trigger', 'task_wait'],
    label: 'Actions 作业完成',
    description: 'GitHub Actions workflow_job completed event, enriched from local workflow_run_metadata without API calls.',
    optional_dependencies: [],
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        job_id: { type: 'integer', minimum: 1 },
        job_name: nullableString,
        run_id: nullableInt,
        workflow: nullableString,
        workflow_name: nullableString,
        workflow_path: nullableString,
        run_name: nullableString,
        workflow_run_name: nullableString,
        display_title: nullableString,
        branch: nullableString,
        head_sha: nullableString,
        pr_number: nullableInt,
        conclusion: nullableString,
        trigger_event: nullableString,
        schedule_guard_fallback: { type: 'boolean' },
        schedule_guard_cycle_key: nullableString,
        schedule_guard_dispatch_id: nullableString,
        bot_dispatched: { type: 'boolean' },
        bot_dispatch_source: nullableString,
        bot_dispatch_task_id: nullableString,
        runner_name: nullableString,
        actor: nullableString,
        html_url: nullableString,
        started_at: nullableString,
        completed_at: nullableString,
      },
      required: ['repository', 'event_type', 'job_id', 'schedule_guard_fallback', 'bot_dispatched'],
      additionalProperties: false,
    },
    example: exampleEnvelope('workflow_job.completed', 'workflow_job:88001', 'alice', {
      job_id: 88001,
      job_name: 'e2e-chrome',
      run_id: 55001,
      workflow_name: 'CI',
      workflow_path: '.github/workflows/ci.yml',
      run_name: 'CI #120',
      workflow_run_name: 'CI #120',
      display_title: 'CI #120',
      branch: 'main',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      conclusion: 'failure',
      trigger_event: 'push',
      schedule_guard_fallback: false,
      bot_dispatched: false,
      runner_name: 'arm64-runner-1',
      actor: 'alice',
      html_url: 'https://github.com/acme/launchpad/actions/runs/55001/job/88001',
      started_at: '2026-12-22T07:55:00Z',
      completed_at: '2026-12-22T08:00:00Z',
    }),
  },
  'release.published': {
    event_type: 'release.published',
    aliases: ['release'],
    category: 'github',
    surfaces: ['channel_subscription', 'task_wait', 'public_board_extension'],
    label: 'Release 发布',
    description: 'GitHub release published event.',
    optional_dependencies: [],
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        release_id: nullableInt,
        tag_name: nullableString,
        title: nullableString,
        body_excerpt: nullableString,
        prerelease: { type: 'boolean' },
        draft: { type: 'boolean' },
        target_commitish: nullableString,
        branch: nullableString,
        author: nullableString,
        actor: nullableString,
        html_url: nullableString,
        published_at: nullableString,
      },
      required: ['repository', 'event_type', 'prerelease', 'draft'],
      additionalProperties: false,
    },
    example: exampleEnvelope('release.published', 'release:3001', 'alice', {
      release_id: 3001,
      tag_name: 'v1.4.0',
      title: 'v1.4.0',
      body_excerpt: 'Release notes...',
      prerelease: false,
      draft: false,
      target_commitish: 'main',
      branch: 'main',
      author: 'alice',
      actor: 'alice',
      html_url: 'https://github.com/acme/launchpad/releases/tag/v1.4.0',
      published_at: '2026-12-22T08:00:00Z',
    }),
  },
  'task.needs_human': {
    event_type: 'task.needs_human',
    category: 'platform',
    surfaces: ['channel_subscription'],
    label: '平台任务需人工处理',
    description: 'LaunchPad task parked for human decision/intervention or failed investigation without a PR.',
    optional_dependencies: [],
    data_schema: taskEventDataSchema(),
    example: exampleEnvelope('task.needs_human', 'task:t_1:needs_human:needs_help:abc123', null, {
      task_id: 't_1',
      task_kind: 'task.request',
      task_status: 'needs_help',
      task_source: 'actions.run_failed',
      task_outcome: 'needs_human',
      title: 'Investigate nightly E2E failure',
      root_cause_summary: 'Flaky staging credential expired.',
      error_code: null,
      human_decision: null,
      workflow_name: 'Nightly E2E',
      workflow_path: '.github/workflows/e2e.yml',
      workflow_run_name: 'L3 UI E2E',
      run_name: 'L3 UI E2E',
      display_title: 'L3 UI E2E',
      run_id: 55001,
      branch: 'main',
      issues: [{ number: 99, url: 'https://github.com/acme/launchpad/issues/99', title: 'Staging secret expired', state: 'open' }],
      pull_requests: [],
      console_url: 'https://console.example/#/tasks/t_1',
      html_url: 'https://github.com/acme/launchpad/issues/99',
    }),
  },
  'task.completed': {
    event_type: 'task.completed',
    category: 'platform',
    surfaces: ['channel_subscription'],
    label: '平台任务完成',
    description: 'LaunchPad task reached a terminal status (completed, pr_opened, failed, cancelled).',
    optional_dependencies: [],
    data_schema: taskEventDataSchema(),
    example: exampleEnvelope('task.completed', 'task:t_2:completed:pr_opened:def456', null, {
      task_id: 't_2',
      task_kind: 'development.issue',
      task_status: 'pr_opened',
      task_source: 'issue_dev',
      task_outcome: 'pr_opened',
      title: 'Fix OAuth state validation',
      root_cause_summary: 'Opened PR #108 with regression tests.',
      error_code: null,
      human_decision: null,
      object_type: 'issue',
      object_number: 42,
      issues: [],
      pull_requests: [{ number: 108, url: 'https://github.com/acme/launchpad/pull/108', title: 'feat(auth): tighten OAuth', state: 'open' }],
      console_url: 'https://console.example/#/tasks/t_2',
      html_url: 'https://github.com/acme/launchpad/pull/108',
    }),
  },
  'review.published': {
    event_type: 'review.published',
    category: 'platform',
    surfaces: ['channel_subscription'],
    label: 'AI 检视已发布',
    description: 'LaunchPad AI review published to GitHub.',
    optional_dependencies: [],
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        task_id: { type: 'string' },
        target_type: { type: 'string', enum: ['pr', 'issue'] },
        target_number: { type: 'integer', minimum: 1 },
        pr_number: { type: 'integer', minimum: 1 },
        issue_number: { type: 'integer', minimum: 1 },
        title: nullableString,
        review_conclusion: nullableString,
        verdict: nullableString,
        findings_count: { type: 'integer', minimum: 0 },
        actionable_findings_count: { type: 'integer', minimum: 0 },
        requires_human_decision: { type: 'boolean' },
        summary_excerpt: nullableString,
        labels: stringArray,
        changed_files: stringArray,
        base_branch: nullableString,
        head_branch: nullableString,
        branch: nullableString,
        author: nullableString,
        html_url: nullableString,
      },
      required: ['repository', 'event_type', 'task_id', 'target_type', 'target_number', 'findings_count', 'actionable_findings_count', 'requires_human_decision', 'labels'],
      additionalProperties: false,
    },
    example: exampleEnvelope('review.published', 'review:t_3:pr:108:501', 'alice', {
      task_id: 't_3',
      target_type: 'pr',
      target_number: 108,
      pr_number: 108,
      title: 'feat(auth): tighten OAuth state validation',
      review_conclusion: 'must_fix',
      verdict: 'must_fix',
      findings_count: 2,
      actionable_findings_count: 1,
      requires_human_decision: false,
      summary_excerpt: 'Found 1 blocking security issue.',
      labels: ['security'],
      changed_files: ['src/auth/oauth.ts'],
      base_branch: 'main',
      head_branch: 'feat/oauth-state',
      branch: 'feat/oauth-state',
      author: 'alice',
      html_url: 'https://github.com/acme/launchpad/pull/108#issuecomment-501',
    }),
  },
  'board_data.uploaded': {
    event_type: 'board_data.uploaded',
    category: 'platform',
    surfaces: ['channel_subscription', 'project_trigger'],
    label: '看板数据已上传',
    description: 'Board data uploaded via GitHub Actions OIDC or authorized task write_board_data.',
    optional_dependencies: [],
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        upload_id: { type: 'string' },
        source: { type: 'string', enum: ['oidc', 'task'] },
        rule_id: { type: 'string' },
        rule_name: nullableString,
        paths: stringArray,
        total_bytes: { type: 'integer', minimum: 0 },
        sha256: { type: 'string' },
        source_task_id: nullableString,
        workflow_ref: nullableString,
        git_ref: nullableString,
        branch: nullableString,
        head_sha: nullableString,
        trigger_event: nullableString,
        run_id: { anyOf: [{ type: 'integer' }, { type: 'string' }, { type: 'null' }] },
        run_attempt: { anyOf: [{ type: 'integer' }, { type: 'string' }, { type: 'null' }] },
        actor: nullableString,
      },
      required: ['repository', 'event_type', 'upload_id', 'source', 'rule_id', 'paths', 'total_bytes', 'sha256'],
      additionalProperties: false,
    },
    example: exampleEnvelope('board_data.uploaded', 'board_data:up_1', 'github-actions[bot]', {
      upload_id: 'up_1',
      source: 'oidc',
      rule_id: 'rule_e2e',
      rule_name: 'E2E Results',
      paths: ['e2e/latest.json'],
      total_bytes: 2048,
      sha256: 'abc123',
      workflow_ref: 'acme/launchpad/.github/workflows/e2e.yml@refs/heads/main',
      branch: 'main',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      trigger_event: 'schedule',
      run_id: 55001,
      actor: 'github-actions[bot]',
    }),
  },
  // LaunchPad platform alert events (unified from schedule_events)
  'task.failed': {
    event_type: 'task.failed',
    category: 'platform',
    surfaces: ['channel_subscription', 'notification_subscription'],
    label: '任务失败',
    description: 'LaunchPad task transitioned to failed status (recorded atomically in the unified event feed).',
    optional_dependencies: [],
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        task_id: { type: 'string' },
        status: { type: 'string' },
        error: nullableString,
        error_code: nullableString,
        attempt: nullableInt,
      },
      required: ['repository', 'event_type', 'task_id', 'status'],
      additionalProperties: false,
    },
    example: exampleEnvelope('task.failed', 'task:t_fail_1:2', null, {
      task_id: 't_fail_1',
      status: 'failed',
      error: 'model_timeout',
      attempt: 2,
    }),
  },
  'ci.failed': {
    event_type: 'ci.failed',
    category: 'platform',
    surfaces: ['channel_subscription', 'notification_subscription'],
    label: 'CI 失败',
    description: 'GitHub workflow_run, check_run, or check_suite completed with failure, timed_out, or action_required.',
    optional_dependencies: [],
    data_schema: ciAlertDataSchema(['failure', 'timed_out', 'action_required']),
    example: exampleEnvelope('ci.failed', 'ci:del_ci_1', 'github-actions[bot]', {
      source_event: 'workflow_run',
      run_id: 55001,
      conclusion: 'failure',
      delivery_id: 'del_ci_1',
      incident: 'ci:workflow_run:55001',
      workflow_name: 'CI',
      workflow_path: '.github/workflows/ci.yml',
      branch: 'main',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      actor: 'github-actions[bot]',
      html_url: 'https://github.com/acme/launchpad/actions/runs/55001',
    }),
  },
  'ci.recovered': {
    event_type: 'ci.recovered',
    category: 'platform',
    surfaces: ['channel_subscription', 'notification_subscription'],
    label: 'CI 恢复',
    description: 'GitHub workflow_run, check_run, or check_suite succeeded after a previously recorded ci.failed incident.',
    optional_dependencies: [],
    data_schema: ciAlertDataSchema(['success']),
    example: exampleEnvelope('ci.recovered', 'ci:del_ci_2', 'github-actions[bot]', {
      source_event: 'workflow_run',
      run_id: 55001,
      conclusion: 'success',
      delivery_id: 'del_ci_2',
      incident: 'ci:workflow_run:55001',
      workflow_name: 'CI',
      workflow_path: '.github/workflows/ci.yml',
      branch: 'main',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      actor: 'github-actions[bot]',
      html_url: 'https://github.com/acme/launchpad/actions/runs/55001',
    }),
  },
  'approval.tightened': {
    event_type: 'approval.tightened',
    category: 'platform',
    surfaces: ['channel_subscription', 'notification_subscription'],
    label: '审批门禁收紧',
    description: 'Approval policy tightening triggered for a risk type after elevated escape rate or consecutive nightly regressions.',
    optional_dependencies: [],
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        repository_id: { type: 'string' },
        risk_type_id: { type: 'string' },
        mode: { type: 'string', enum: ['shadow', 'enforced'] },
        action: { type: 'string', enum: ['tightened', 'manual_merge'] },
        reasons: stringArray,
        window: tighteningMetricWindowSchema,
        baseline: tighteningMetricWindowSchema,
        threshold_rate: nullableNumber,
        nightly_consecutive_failures: { type: 'integer', minimum: 0 },
        overlay: tighteningOverlaySchema,
      },
      required: ['repository', 'event_type', 'repository_id', 'risk_type_id', 'mode', 'action', 'reasons', 'window', 'baseline', 'overlay'],
      additionalProperties: false,
    },
    example: exampleEnvelope('approval.tightened', 'approval:repo_demo_1:42', null, {
      repository_id: 'repo_demo_1',
      risk_type_id: 'routine',
      mode: 'shadow',
      action: 'tightened',
      reasons: ['escape_events_at_least_2', 'escape_rate_above_threshold'],
      window: { merged: 10, escapes: 2, rate: 0.2 },
      baseline: { merged: 20, escapes: 0, rate: 0 },
      threshold_rate: 0.05,
      nightly_consecutive_failures: 0,
      overlay: { min_required_approvals: 1, required_signals: ['ai_review_clean', 'security_clean'], manual_merge: false },
    }),
  },
  'review.pruning.suggested': {
    event_type: 'review.pruning.suggested',
    category: 'platform',
    surfaces: ['channel_subscription', 'notification_subscription'],
    label: '检视规则裁剪建议',
    description: 'Daily review quality inspection detected a zero-adoption or high-noise review rule.',
    optional_dependencies: [],
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        repository_id: { type: 'string' },
        rule_id: { type: 'string' },
        category: nullableString,
        suggestion: { type: 'string', enum: ['zero_adoption', 'high_noise'] },
        reasons: stringArray,
        exposures: { type: 'integer', minimum: 0 },
        adopted: { type: 'integer', minimum: 0 },
        dismissed: { type: 'integer', minimum: 0 },
        adoption_rate: nullableNumber,
        dismissal_rate: nullableNumber,
        window_days: { type: 'integer', minimum: 1 },
        min_exposures: { type: 'integer', minimum: 1 },
      },
      required: ['repository', 'event_type', 'repository_id', 'rule_id', 'suggestion', 'reasons', 'exposures', 'adopted', 'dismissed', 'window_days', 'min_exposures'],
      additionalProperties: false,
    },
    example: exampleEnvelope('review.pruning.suggested', 'review.pruning:repo_demo_1:review.logic:zero_adoption:2026-12-22', null, {
      repository_id: 'repo_demo_1',
      rule_id: 'review.logic',
      category: 'correctness',
      suggestion: 'zero_adoption',
      reasons: ['zero_adoption_over_90d'],
      exposures: 24,
      adopted: 0,
      dismissed: 15,
      adoption_rate: 0,
      dismissal_rate: 0.625,
      window_days: 90,
      min_exposures: 20,
    }),
  },
  'review.hotspot.concurrency': {
    event_type: 'review.hotspot.concurrency',
    category: 'platform',
    surfaces: ['channel_subscription', 'notification_subscription'],
    label: '热点目录并发预警',
    description: 'Daily review quality inspection detected high concurrent open PR contention in a hotspot directory.',
    optional_dependencies: [],
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        repository_id: { type: 'string' },
        directory: { type: 'string' },
        hits: { type: 'integer', minimum: 0 },
        concurrent_open_prs: { type: 'integer', minimum: 0 },
        threshold: { type: 'integer', minimum: 1 },
        open_pr_numbers: intArray,
        window_days: { type: 'integer', minimum: 1 },
      },
      required: ['repository', 'event_type', 'repository_id', 'directory', 'hits', 'concurrent_open_prs', 'threshold', 'open_pr_numbers', 'window_days'],
      additionalProperties: false,
    },
    example: exampleEnvelope('review.hotspot.concurrency', 'review.hotspot:repo_demo_1:src/events:2026-12-22', null, {
      repository_id: 'repo_demo_1',
      directory: 'src/events',
      hits: 4,
      concurrent_open_prs: 3,
      threshold: 3,
      open_pr_numbers: [101, 102, 105],
      window_days: 30,
    }),
  },
  // Personal delegate specific PR / check / review events (with live snapshot enrichment)
  'pull_request.review_requested': {
    event_type: 'pull_request.review_requested',
    category: 'github',
    surfaces: ['personal_delegate', 'task_wait'],
    label: 'PR 请求检视',
    description: 'Pull request review requested event enriched with live PR snapshot.',
    optional_dependencies: PR_DELEGATE_SNAPSHOT_DEPS,
    data_schema: pullRequestDataSchema(),
    example: exampleEnvelope('pull_request.review_requested', 'delegate:pull_request.review_requested:pr:108:01234567', 'alice', {
      pr_number: 108,
      title: 'chore(deps): bump patch version',
      body_excerpt: 'Automated dependency update.',
      draft: false,
      state: 'open',
      labels: ['dependencies'],
      author: 'dependabot[bot]',
      pr_author: 'dependabot[bot]',
      base_branch: 'main',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      changed_files: ['package.json', 'package-lock.json'],
      changed_lines: 18,
      requested_reviewers: ['alice'],
      requested_teams: [],
      check_conclusions: { unit: 'success', e2e: 'success' },
      latest_reviews: [],
      actor: 'alice',
      html_url: 'https://github.com/acme/launchpad/pull/108',
    }),
  },
  'pull_request.labeled': {
    event_type: 'pull_request.labeled',
    category: 'github',
    surfaces: ['personal_delegate', 'task_wait'],
    label: 'PR 打标签',
    description: 'Pull request labeled event enriched with live PR snapshot.',
    optional_dependencies: PR_DELEGATE_SNAPSHOT_DEPS,
    data_schema: pullRequestDataSchema({ added_label: nullableString }),
    example: exampleEnvelope('pull_request.labeled', 'delegate:pull_request.labeled:pr:108:01234567', 'alice', {
      pr_number: 108,
      title: 'docs: fix typo in README',
      body_excerpt: 'Fixes typo.',
      draft: false,
      state: 'open',
      labels: ['docs', 'auto-review'],
      added_label: 'auto-review',
      author: 'bob',
      pr_author: 'bob',
      base_branch: 'main',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      changed_files: ['README.md'],
      changed_lines: 4,
      requested_reviewers: [],
      requested_teams: [],
      check_conclusions: { lint: 'success' },
      latest_reviews: [],
      actor: 'alice',
      html_url: 'https://github.com/acme/launchpad/pull/108',
    }),
  },
  'pull_request.synchronize': {
    event_type: 'pull_request.synchronize',
    category: 'github',
    surfaces: ['personal_delegate', 'task_wait'],
    label: 'PR 推送新提交',
    description: 'Pull request head updated with new commits, enriched with live PR snapshot.',
    optional_dependencies: PR_DELEGATE_SNAPSHOT_DEPS,
    data_schema: pullRequestDataSchema(),
    example: exampleEnvelope('pull_request.synchronize', 'delegate:pull_request.synchronize:pr:108:11223344', 'bob', {
      pr_number: 108,
      title: 'fix: handle empty payload',
      body_excerpt: 'Updated tests.',
      draft: false,
      state: 'open',
      labels: ['bug'],
      author: 'bob',
      pr_author: 'bob',
      base_branch: 'main',
      head_sha: '11223344556677889900aabbccddeeff00112233',
      changed_files: ['src/events/envelope.ts'],
      changed_lines: 25,
      requested_reviewers: ['alice'],
      requested_teams: [],
      check_conclusions: { unit: 'success' },
      latest_reviews: [],
      actor: 'bob',
      html_url: 'https://github.com/acme/launchpad/pull/108',
    }),
  },
  'pull_request.reopened': {
    event_type: 'pull_request.reopened',
    category: 'github',
    surfaces: ['personal_delegate', 'task_wait'],
    label: 'PR 重新打开',
    description: 'Pull request reopened event enriched with live PR snapshot.',
    optional_dependencies: PR_DELEGATE_SNAPSHOT_DEPS,
    data_schema: pullRequestDataSchema(),
    example: exampleEnvelope('pull_request.reopened', 'delegate:pull_request.reopened:pr:108:01234567', 'bob', {
      pr_number: 108,
      title: 'fix: handle empty payload',
      body_excerpt: 'Reopening with fix.',
      draft: false,
      state: 'open',
      labels: [],
      author: 'bob',
      pr_author: 'bob',
      base_branch: 'main',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      changed_files: ['src/events/envelope.ts'],
      changed_lines: 12,
      requested_reviewers: [],
      requested_teams: [],
      check_conclusions: {},
      latest_reviews: [],
      actor: 'bob',
      html_url: 'https://github.com/acme/launchpad/pull/108',
    }),
  },
  'check_run.completed': {
    event_type: 'check_run.completed',
    aliases: ['check_run'],
    category: 'github',
    surfaces: ['personal_delegate', 'task_wait'],
    label: 'PR 检查完成',
    description: 'GitHub check_run completed event (enriched with live PR snapshot for personal delegates, or webhook check_run fields for task wait).',
    optional_dependencies: PR_DELEGATE_SNAPSHOT_DEPS,
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        check_run_id: nullableInt,
        run_id: nullableInt,
        check_name: nullableString,
        check_conclusion: nullableString,
        status: nullableString,
        conclusion: nullableString,
        pr_number: nullableInt,
        pull_requests: { type: 'array', items: prRefItemSchema },
        title: nullableString,
        body_excerpt: nullableString,
        draft: { type: 'boolean' },
        state: nullableString,
        merged: { type: 'boolean' },
        merged_by: nullableString,
        merge_commit_sha: nullableString,
        labels: stringArray,
        author: nullableString,
        pr_author: nullableString,
        assignees: stringArray,
        base_branch: nullableString,
        head_branch: nullableString,
        branch: nullableString,
        head_sha: nullableString,
        changed_files: stringArray,
        changed_lines: { type: 'integer', minimum: 0 },
        requested_reviewers: stringArray,
        requested_teams: stringArray,
        check_conclusions: { type: 'object', additionalProperties: { type: 'string' } },
        latest_reviews: { type: 'array', items: latestReviewItemSchema },
        actor: nullableString,
        html_url: nullableString,
        started_at: nullableString,
        completed_at: nullableString,
        created_at: nullableString,
      },
      required: ['repository', 'event_type'],
      additionalProperties: false,
    },
    example: exampleEnvelope('check_run.completed', 'delegate:check_run.completed:pr:108:01234567', 'github-actions[bot]', {
      pr_number: 108,
      title: 'fix: handle empty payload',
      body_excerpt: null,
      draft: false,
      state: 'open',
      labels: [],
      author: 'bob',
      pr_author: 'bob',
      base_branch: 'main',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      changed_files: ['src/events/envelope.ts'],
      changed_lines: 12,
      requested_reviewers: ['alice'],
      requested_teams: [],
      check_name: 'unit',
      check_conclusion: 'success',
      check_conclusions: { unit: 'success', e2e: 'success' },
      latest_reviews: [],
      actor: 'github-actions[bot]',
      html_url: 'https://github.com/acme/launchpad/pull/108',
    }),
  },
  'pull_request_review.submitted': {
    event_type: 'pull_request_review.submitted',
    category: 'github',
    surfaces: ['personal_delegate', 'task_wait'],
    label: 'PR 检视提交（个人委托）',
    description: 'GitHub pull_request_review submitted event for personal delegates, enriched with live PR snapshot.',
    optional_dependencies: PR_DELEGATE_SNAPSHOT_DEPS,
    data_schema: reviewSubmittedDataSchema(),
    example: exampleEnvelope('pull_request_review.submitted', 'delegate:pull_request_review.submitted:pr:108:01234567', 'carol', {
      pr_number: 108,
      title: 'fix: handle empty payload',
      body_excerpt: null,
      draft: false,
      state: 'open',
      review_state: 'approved',
      review_conclusion: 'approved',
      review_body_excerpt: 'LGTM',
      labels: [],
      author: 'bob',
      pr_author: 'bob',
      base_branch: 'main',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      changed_files: ['src/events/envelope.ts'],
      changed_lines: 12,
      requested_reviewers: [],
      requested_teams: [],
      check_conclusions: { unit: 'success' },
      latest_reviews: [{ user_id: '202', login: 'carol', state: 'approved', commit_id: '0123456789abcdef0123456789abcdef01234567' }],
      actor: 'carol',
      html_url: 'https://github.com/acme/launchpad/pull/108',
    }),
  },
  'issue_comment.created': {
    event_type: 'issue_comment.created',
    category: 'github',
    surfaces: ['personal_delegate', 'task_wait'],
    label: 'PR 评论复议（个人委托）',
    description: 'GitHub issue_comment created event on an open PR for personal delegate rebuttal, enriched with live PR snapshot and comment metadata.',
    optional_dependencies: PR_DELEGATE_SNAPSHOT_DEPS,
    data_schema: pullRequestDataSchema({
      comment_id: nullableInt,
      comment_author: nullableString,
      comment_body_excerpt: nullableString,
      comment_url: nullableString,
    }),
    example: exampleEnvelope('issue_comment.created', 'delegate:issue_comment.created:pr:108:comment:9501', 'bob', {
      pr_number: 108,
      title: 'fix: handle empty payload',
      body_excerpt: null,
      draft: false,
      state: 'open',
      labels: [],
      author: 'bob',
      pr_author: 'bob',
      base_branch: 'main',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      changed_files: ['src/events/envelope.ts'],
      changed_lines: 12,
      requested_reviewers: [],
      requested_teams: [],
      check_conclusions: { unit: 'success' },
      latest_reviews: [{ user_id: '202', login: 'alice', state: 'changes_requested', commit_id: '0123456789abcdef0123456789abcdef01234567' }],
      comment_id: 9501,
      comment_author: 'bob',
      comment_body_excerpt: '@alice This fallback is already guarded upstream; could we keep it as-is?',
      comment_url: 'https://github.com/acme/launchpad/pull/108#issuecomment-9501',
      actor: 'bob',
      html_url: 'https://github.com/acme/launchpad/pull/108',
    }),
  },
  // Task wait & public-board GitHub webhook events
  push: {
    event_type: 'push',
    category: 'github',
    surfaces: ['task_wait', 'public_board_extension'],
    label: '分支推送',
    description: 'GitHub push webhook event (branch update, changed files across commits, and head SHA).',
    optional_dependencies: [],
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        ref: nullableString,
        branch: nullableString,
        before: nullableString,
        after: nullableString,
        head_sha: nullableString,
        created: { type: 'boolean' },
        deleted: { type: 'boolean' },
        forced: { type: 'boolean' },
        commits_count: { type: 'integer', minimum: 0 },
        changed_files: stringArray,
        pusher: nullableString,
        actor: nullableString,
        compare_url: nullableString,
        html_url: nullableString,
      },
      required: ['repository', 'event_type', 'ref', 'deleted'],
      additionalProperties: false,
    },
    example: exampleEnvelope('push', 'push:main:0123456789ab', 'alice', {
      ref: 'refs/heads/main',
      branch: 'main',
      before: '1111111111111111111111111111111111111111',
      after: '0123456789abcdef0123456789abcdef01234567',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      created: false,
      deleted: false,
      forced: false,
      commits_count: 1,
      changed_files: ['src/events/schemas.ts'],
      pusher: 'alice',
      actor: 'alice',
      compare_url: 'https://github.com/acme/launchpad/compare/1111111...0123456',
      html_url: 'https://github.com/acme/launchpad/compare/1111111...0123456',
    }),
  },
  'check_suite.completed': {
    event_type: 'check_suite.completed',
    aliases: ['check_suite'],
    category: 'github',
    surfaces: ['task_wait'],
    label: '检查套件完成',
    description: 'GitHub check_suite completed webhook event.',
    optional_dependencies: [],
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        check_suite_id: { type: 'integer', minimum: 1 },
        run_id: nullableInt,
        status: nullableString,
        conclusion: nullableString,
        branch: nullableString,
        head_branch: nullableString,
        head_sha: nullableString,
        app_slug: nullableString,
        app_name: nullableString,
        pr_number: nullableInt,
        pull_requests: { type: 'array', items: prRefItemSchema },
        actor: nullableString,
        html_url: nullableString,
        created_at: nullableString,
        updated_at: nullableString,
      },
      required: ['repository', 'event_type', 'check_suite_id'],
      additionalProperties: false,
    },
    example: exampleEnvelope('check_suite.completed', 'check_suite:77001', 'github-actions[bot]', {
      check_suite_id: 77001,
      run_id: 77001,
      status: 'completed',
      conclusion: 'success',
      branch: 'main',
      head_branch: 'main',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      app_slug: 'github-actions',
      app_name: 'GitHub Actions',
      pr_number: 108,
      pull_requests: [{ number: 108, head_sha: '0123456789abcdef0123456789abcdef01234567', base_ref: 'main' }],
      actor: 'github-actions[bot]',
      html_url: 'https://github.com/acme/launchpad/commit/0123456789abcdef0123456789abcdef01234567',
      created_at: '2026-12-22T07:55:00Z',
      updated_at: '2026-12-22T08:00:00Z',
    }),
  },
  status: {
    event_type: 'status',
    category: 'github',
    surfaces: ['task_wait'],
    label: '提交状态更新',
    description: 'GitHub commit status webhook event.',
    optional_dependencies: [],
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        status_id: nullableInt,
        context: nullableString,
        state: { type: 'string', enum: ['pending', 'success', 'failure', 'error'] },
        conclusion: nullableString,
        description: nullableString,
        head_sha: nullableString,
        sha: nullableString,
        branch: nullableString,
        branches: stringArray,
        target_url: nullableString,
        html_url: nullableString,
        actor: nullableString,
        created_at: nullableString,
        updated_at: nullableString,
      },
      required: ['repository', 'event_type', 'state'],
      additionalProperties: false,
    },
    example: exampleEnvelope('status', 'status:99001', 'ci-bot', {
      status_id: 99001,
      context: 'ci/unit',
      state: 'success',
      conclusion: 'success',
      description: 'All tests passed',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      sha: '0123456789abcdef0123456789abcdef01234567',
      branch: 'main',
      branches: ['main'],
      target_url: 'https://ci.example/runs/99001',
      html_url: 'https://ci.example/runs/99001',
      actor: 'ci-bot',
      created_at: '2026-12-22T08:00:00Z',
      updated_at: '2026-12-22T08:00:00Z',
    }),
  },
  deployment_status: {
    event_type: 'deployment_status',
    category: 'github',
    surfaces: ['task_wait'],
    label: '部署状态更新',
    description: 'GitHub deployment_status webhook event.',
    optional_dependencies: [],
    data_schema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        event_type: { type: 'string' },
        deployment_id: nullableInt,
        deployment_status_id: nullableInt,
        environment: nullableString,
        state: { type: 'string', enum: ['error', 'failure', 'inactive', 'in_progress', 'queued', 'pending', 'success'] },
        conclusion: nullableString,
        description: nullableString,
        ref: nullableString,
        branch: nullableString,
        head_sha: nullableString,
        sha: nullableString,
        target_url: nullableString,
        environment_url: nullableString,
        html_url: nullableString,
        actor: nullableString,
        created_at: nullableString,
        updated_at: nullableString,
      },
      required: ['repository', 'event_type', 'state'],
      additionalProperties: false,
    },
    example: exampleEnvelope('deployment_status', 'deployment_status:66001', 'deploy-bot', {
      deployment_id: 66000,
      deployment_status_id: 66001,
      environment: 'staging',
      state: 'success',
      conclusion: 'success',
      description: 'Deployed staging release',
      ref: 'main',
      branch: 'main',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      sha: '0123456789abcdef0123456789abcdef01234567',
      target_url: 'https://deploy.example/66001',
      environment_url: 'https://staging.example',
      html_url: 'https://deploy.example/66001',
      actor: 'deploy-bot',
      created_at: '2026-12-22T08:00:00Z',
      updated_at: '2026-12-22T08:00:00Z',
    }),
  },
};

/** Builds a full JSON Schema (Draft 2020-12) document for a canonical platform event envelope. */
export function buildEventEnvelopeSchema(eventType: string): Json {
  const canonical = resolveCanonicalEventType(eventType);
  if (!canonical) {
    throw new Error(`Unknown event type: ${eventType}`);
  }
  const entry = PLATFORM_EVENT_SCHEMA_REGISTRY[canonical];
  return {
    $schema: JSON_SCHEMA_DRAFT_2020_12,
    $id: `https://launchpad.local/schemas/events/${canonical}.v${EVENT_ENVELOPE_SCHEMA_VERSION}.json`,
    title: `${canonical} event envelope`,
    description: entry.description,
    type: 'object',
    properties: {
      schema_version: { const: EVENT_ENVELOPE_SCHEMA_VERSION },
      event_type: { const: canonical },
      occurred_at: { type: 'string' },
      project: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          repository: { type: 'string' },
        },
        required: ['id', 'repository'],
        additionalProperties: false,
      },
      actor: nullableString,
      dedup_key: { type: 'string' },
      data: entry.data_schema,
      raw: {
        type: 'object',
        description: 'Optional redacted core subset of the upstream webhook payload when available.',
      },
    },
    required: ['schema_version', 'event_type', 'occurred_at', 'project', 'actor', 'dedup_key', 'data'],
    additionalProperties: false,
  };
}

export const FILTER_SCRIPT_CONTRACT_DOC: Json = {
  runtime: 'QuickJS WASM (ES2020+, pure synchronous JavaScript, zero filesystem/network/env/timer I/O)',
  signature: 'function filter(event, helpers) { return { decision, reason, tags? }; }',
  decisions: [...EVENT_FILTER_DECISIONS],
  decision_semantics: {
    ignore: 'Drop the event with zero LLM cost (recorded as filtered_script / skipped_script).',
    match: 'Pass the event through guardrails to trigger downstream handling.',
    unknown: 'Escalate the event with full payload, current script, reason, and event JSON Schema so the assistant handles the event and can propose a refined script.',
    error: 'Explicit error state (runtime exceptions, timeouts, OOM, syntax errors, and invalid return shapes are also normalized to error, folded by fingerprint and circuit-broken per day).',
  },
  return_schema: {
    type: 'object',
    properties: {
      decision: { type: 'string', enum: [...EVENT_FILTER_DECISIONS] },
      reason: { type: 'string', minLength: 1, maxLength: EVENT_FILTER_LIMITS.max_reason_chars },
      tags: { type: 'array', maxItems: EVENT_FILTER_LIMITS.max_tags, items: { type: 'string', maxLength: EVENT_FILTER_LIMITS.max_tag_chars } },
    },
    required: ['decision', 'reason'],
    additionalProperties: false,
  },
  limits: {
    max_script_bytes: EVENT_FILTER_LIMITS.max_script_bytes,
    max_event_bytes: EVENT_FILTER_LIMITS.max_event_bytes,
    memory_limit_bytes: EVENT_FILTER_LIMITS.memory_limit_bytes,
    max_stack_bytes: EVENT_FILTER_LIMITS.max_stack_bytes,
    timeout_ms: `${EVENT_FILTER_LIMITS.min_timeout_ms}-${EVENT_FILTER_LIMITS.max_timeout_ms}ms (default ${EVENT_FILTER_LIMITS.default_timeout_ms}ms)`,
  },
  helpers: {
    'helpers.glob(value, pattern, caseInsensitive?)': 'Linear-time glob matching with * and ? (ReDoS-safe).',
    'helpers.pathGlob(filePath, pattern)': 'Linear-time path glob matching (*, **, ?, dir/).',
    'helpers.anyPathMatch(paths, patterns)': 'Returns true if any path in paths matches any pattern in patterns.',
    'helpers.hasLabel(labels, name)': 'Case-insensitive check whether labels array contains name.',
    'helpers.hasAnyLabel(labels, names)': 'Case-insensitive check whether labels array intersects names.',
    'helpers.includesAny(text, keywords)': 'Case-insensitive substring check against one or more keywords.',
    'helpers.lower(value)': 'Safely coerces a value to trimmed lowercase string.',
    'helpers.str(value)': 'Safely coerces a value to trimmed string.',
    'helpers.arr(value)': 'Safely coerces a value to an array (empty array if not an array).',
  },
  dependency_declaration: 'Optional header comment `// @requires pr.changed_files` (or referencing `changed_files` directly) ensures PR changed files are fetched on demand.',
};

/** Returns unified Event JSON Schemas and script contract metadata for consoles, APIs, and agent tools. */
export function describeEventSchemas(options: {
  event_types?: readonly string[];
  surface?: EventSurface;
  include_examples?: boolean;
} = {}): Json {
  let selected: PlatformEventType[];
  if (options.event_types?.length) {
    const out: PlatformEventType[] = [];
    const seen = new Set<string>();
    for (const raw of options.event_types) {
      const canonical = resolveCanonicalEventType(raw);
      if (canonical && !seen.has(canonical)) {
        seen.add(canonical);
        out.push(canonical);
      }
    }
    selected = out;
  } else if (options.surface) {
    selected = PLATFORM_EVENT_TYPES.filter(type => PLATFORM_EVENT_SCHEMA_REGISTRY[type].surfaces.includes(options.surface!));
  } else {
    selected = [...PLATFORM_EVENT_TYPES];
  }

  return {
    schema_version: EVENT_ENVELOPE_SCHEMA_VERSION,
    json_schema_draft: JSON_SCHEMA_DRAFT_2020_12,
    contract: FILTER_SCRIPT_CONTRACT_DOC,
    events: selected.map(type => {
      const entry = PLATFORM_EVENT_SCHEMA_REGISTRY[type];
      return {
        event_type: entry.event_type,
        ...(entry.aliases?.length ? { aliases: entry.aliases } : {}),
        category: entry.category,
        surfaces: entry.surfaces,
        label: entry.label,
        description: entry.description,
        optional_dependencies: entry.optional_dependencies,
        schema: buildEventEnvelopeSchema(type),
        ...(options.include_examples !== false ? { example: entry.example } : {}),
      };
    }),
  };
}

/**
 * Statically detects on-demand data dependencies declared (`// @requires ...` / `filter.requires = [...]`)
 * or referenced directly in a filter script so event producers can fetch PR files or enrichments on demand.
 */
export function detectScriptDataDependencies(script: string | null | undefined): EventDataDependency[] {
  if (!script || typeof script !== 'string') return [];
  const deps = new Set<EventDataDependency>();

  // Explicit directive comments: `// @requires pr.changed_files, raw`
  const directiveRe = /@requires\s+([a-zA-Z0-9_.,\s-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = directiveRe.exec(script)) !== null) {
    for (const token of m[1]!.split(/[,\s]+/)) {
      const clean = token.trim().toLowerCase();
      if (clean === 'pr.changed_files' || clean === 'changed_files') deps.add('pr.changed_files');
      else if (clean === 'pr.changed_lines' || clean === 'changed_lines') deps.add('pr.changed_lines');
      else if (clean === 'pr.checks' || clean === 'check_conclusions') deps.add('pr.checks');
      else if (clean === 'pr.reviews' || clean === 'latest_reviews') deps.add('pr.reviews');
      else if (clean === 'raw') deps.add('raw');
    }
  }

  // Strip comments before identifier inspection so prose comments do not force unnecessary API calls.
  const withoutComments = script
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');

  if (/\bchanged_files\b/.test(withoutComments)) deps.add('pr.changed_files');
  if (/\bchanged_lines\b/.test(withoutComments)) deps.add('pr.changed_lines');
  if (/\bcheck_conclusions\b/.test(withoutComments)) deps.add('pr.checks');
  if (/\blatest_reviews\b/.test(withoutComments)) deps.add('pr.reviews');
  if (/\bevent\s*\.\s*raw\b|\[\s*['"]raw['"]\s*\]/.test(withoutComments)) deps.add('raw');

  return [...deps];
}

// --- Zero-dependency Draft 2020-12 JSON Schema Validator (for drift-prevention tests & strict checks) ----------------

function matchesType(value: unknown, expected: string): boolean {
  if (expected === 'null') return value === null;
  if (expected === 'boolean') return typeof value === 'boolean';
  if (expected === 'string') return typeof value === 'string';
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (expected === 'integer') return typeof value === 'number' && Number.isSafeInteger(value);
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  return false;
}

function validateNode(schema: Json, value: unknown, path: string, errors: string[]): void {
  if (Object.hasOwn(schema, 'const')) {
    if (value !== schema.const) {
      errors.push(`${path}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
    }
    return;
  }

  if (Array.isArray(schema.anyOf)) {
    const anyMatch = schema.anyOf.some(branch => {
      const branchErrors: string[] = [];
      validateNode(branch as Json, value, path, branchErrors);
      return branchErrors.length === 0;
    });
    if (!anyMatch) {
      errors.push(`${path}: value did not match anyOf branches`);
    }
    return;
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type.map(String) : [String(schema.type)];
    if (!allowed.some(t => matchesType(value, t))) {
      errors.push(`${path}: expected type ${allowed.join('|')}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);
      return;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
  }

  if (typeof value === 'number' && typeof schema.minimum === 'number' && value < schema.minimum) {
    errors.push(`${path}: value ${value} < minimum ${schema.minimum}`);
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: string length ${value.length} > maxLength ${schema.maxLength}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path}: array length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        validateNode(schema.items as Json, value[i], `${path}[${i}]`, errors);
      }
    }
    return;
  }

  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties && typeof schema.properties === 'object' ? schema.properties : {}) as Record<string, Json>;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.hasOwn(obj, String(req)) || obj[String(req)] === undefined) {
          errors.push(`${path}.${String(req)}: required property missing`);
        }
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      if (Object.hasOwn(props, k)) {
        validateNode(props[k]!, v, `${path}.${k}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${k}: unexpected additional property`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateNode(schema.additionalProperties as Json, v, `${path}.${k}`, errors);
      }
    }
  }
}

/** Validates a canonical event envelope strictly against the single-source-of-truth JSON Schema registry. */
export function validateEventEnvelope(envelope: unknown): { valid: boolean; errors: string[] } {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { valid: false, errors: ['$: envelope must be an object'] };
  }
  const eventType = (envelope as Record<string, unknown>).event_type;
  if (typeof eventType !== 'string' || !resolveCanonicalEventType(eventType)) {
    return { valid: false, errors: [`$.event_type: unsupported event_type ${JSON.stringify(eventType)}`] };
  }
  const schema = buildEventEnvelopeSchema(eventType);
  const errors: string[] = [];
  validateNode(schema, envelope, '$', errors);
  return { valid: errors.length === 0, errors };
}
