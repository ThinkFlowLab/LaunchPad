import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMergeQueueBranch,
  isPlatformMergeQueueBranch,
} from '../../../../dist/review/merge-queue.js';
import {
  buildTempQueueBranch,
  isTempQueueBranch,
  normalizeBaseBranch,
  normalizeRequiredCheckInput,
} from '../../../../dist/merge-queue/types.js';
import {
  classifyWorkflowLaunchpadQueueTrigger,
  evaluateRequiredChecks,
  isForkPullRequest,
  parseMergeQueueCommentCommand,
  workflowTriggersLaunchpadQueue,
} from '../../../../dist/merge-queue/validation.js';
import { approvalGateTriggersFromWebhook } from '../../../../dist/approval/gate/trigger.js';

test('parseMergeQueueBranch recognizes both gh-readonly-queue/ and launchpad-queue/ branches including slashed bases', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const temp = buildTempQueueBranch('main', 42, sha);
  assert.equal(temp, 'launchpad-queue/main/pr-42-0123456789ab');
  assert.equal(isTempQueueBranch(temp), true);
  assert.equal(isPlatformMergeQueueBranch(temp), true);
  assert.equal(isPlatformMergeQueueBranch('gh-readonly-queue/main/pr-42-0123456789ab'), false);

  assert.deepEqual(parseMergeQueueBranch(temp), {
    branch: 'launchpad-queue/main/pr-42-0123456789ab',
    baseRef: 'main',
    prNumber: 42,
    baseShaPrefix: '0123456789ab',
  });
  assert.deepEqual(parseMergeQueueBranch('launchpad-queue/release/v2/pr-109-ABCDEF1234'), {
    branch: 'launchpad-queue/release/v2/pr-109-ABCDEF1234',
    baseRef: 'release/v2',
    prNumber: 109,
    baseShaPrefix: 'abcdef1234',
  });
  assert.equal(parseMergeQueueBranch('launchpad-queue//pr-1-abcdef1'), null);
  assert.equal(parseMergeQueueBranch('launchpad-queue/main/pr-0-abcdef1'), null);
  assert.equal(parseMergeQueueBranch('launchpad-queue/main/pr-1-123456'), null);

  // Approval gate webhook trigger also recognizes launchpad-queue/ check_suite events automatically.
  const triggers = approvalGateTriggersFromWebhook('check_suite', {
    action: 'completed',
    check_suite: {
      head_branch: temp,
      head_sha: sha,
      status: 'completed',
      pull_requests: [],
    },
  });
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0]?.prNumber, 42);
  assert.equal(triggers[0]?.mergeGroup, true);
});

test('workflowTriggersLaunchpadQueue accurately parses workflow triggers and classifies unrestricted push workflows', () => {
  assert.equal(
    workflowTriggersLaunchpadQueue(`
name: CI
on:
  push:
    branches:
      - main
      - 'launchpad-queue/**'
jobs: {}
`, 'main'),
    true,
  );
  assert.equal(
    workflowTriggersLaunchpadQueue(`
name: Slashed Base CI
on:
  push:
    branches: ['launchpad-queue/**']
jobs: {}
`, 'release/2027'),
    true,
  );
  assert.equal(
    workflowTriggersLaunchpadQueue(`
name: Wildcard Push
on: [push, pull_request]
jobs: {}
`, 'main'),
    true,
  );
  assert.equal(
    classifyWorkflowLaunchpadQueueTrigger(`
name: Explicit Queue
on:
  push:
    branches:
      - main
      - 'launchpad-queue/**'
jobs: {}
`, 'main'),
    'explicit',
  );
  assert.equal(
    classifyWorkflowLaunchpadQueueTrigger(`
name: Unrestricted Deploy
on: push
jobs: {}
`, 'main'),
    'unrestricted',
  );
  assert.equal(
    classifyWorkflowLaunchpadQueueTrigger(`
name: Unrestricted Glob
on:
  push:
    branches: ['**']
jobs: {}
`, 'main'),
    'unrestricted',
  );
  assert.equal(
    classifyWorkflowLaunchpadQueueTrigger(`
name: Branches Ignore Without Queue
on:
  push:
    branches-ignore: ['docs/**']
jobs: {}
`, 'main'),
    'unrestricted',
  );
  assert.equal(
    classifyWorkflowLaunchpadQueueTrigger(`
name: Main Only
on:
  push:
    branches: [main]
jobs: {}
`, 'main'),
    'none',
  );
  assert.equal(
    workflowTriggersLaunchpadQueue(`
name: Only Main
on:
  push:
    branches: [main]
jobs: {}
`, 'main'),
    false,
  );
  assert.equal(
    workflowTriggersLaunchpadQueue(`
name: Ignored Queue
on:
  push:
    branches-ignore: ['launchpad-queue/**']
jobs: {}
`, 'main'),
    false,
  );
  assert.equal(
    workflowTriggersLaunchpadQueue(`
name: Tags Only
on:
  push:
    tags: ['v*']
jobs: {}
`, 'main'),
    false,
  );
});

test('evaluateRequiredChecks handles both status: and check: keys, never passes missing checks, and reports failures', () => {
  const required = [
    { check_key: 'status:Gate / Merge', display_name: 'Gate / Merge' },
    { check_key: 'check:unit', display_name: 'unit' },
  ];

  // Missing required check stays pending (never passed).
  const missingEval = evaluateRequiredChecks(
    required,
    [{ id: 1, name: 'unit', status: 'completed', conclusion: 'success', completed_at: '2027-01-01T12:00:00Z' }],
    [],
  );
  assert.equal(missingEval.overall, 'pending');
  assert.equal(missingEval.missing.length, 1);
  assert.equal(missingEval.missing[0]?.check_key, 'status:Gate / Merge');

  // Both present and passing -> passed.
  const passedEval = evaluateRequiredChecks(
    required,
    [{ id: 1, name: 'unit', status: 'completed', conclusion: 'success', completed_at: '2027-01-01T12:05:00Z' }],
    [{ context: 'Gate / Merge', state: 'success', updated_at: '2027-01-01T12:05:00Z' }],
  );
  assert.equal(passedEval.overall, 'passed');

  // Pending check run keeps overall pending.
  const pendingEval = evaluateRequiredChecks(
    required,
    [{ id: 2, name: 'unit', status: 'in_progress', conclusion: null }],
    [{ context: 'Gate / Merge', state: 'success', updated_at: '2027-01-01T12:12:00Z' }],
  );
  assert.equal(pendingEval.overall, 'pending');
  assert.equal(pendingEval.pending.length, 1);
  assert.equal(pendingEval.pending[0]?.check_key, 'check:unit');

  // Failing commit status fails overall immediately.
  const failedEval = evaluateRequiredChecks(
    required,
    [{ id: 3, name: 'unit', status: 'completed', conclusion: 'success', completed_at: '2027-01-01T12:15:00Z' }],
    [{ context: 'Gate / Merge', state: 'failure', updated_at: '2027-01-01T12:15:00Z' }],
  );
  assert.equal(failedEval.overall, 'failed');
  assert.equal(failedEval.failed[0]?.check_key, 'status:Gate / Merge');
});

test('evaluateRequiredChecks evaluates unprefixed GitHub contexts (Commit Status or Check Run) and fails closed on unsupported keys', () => {
  // Mixed prefixed + unprefixed: passing `check:build` next to failing unprefixed `security` MUST fail overall!
  const mixedFailed = evaluateRequiredChecks(
    [
      { check_key: 'check:build', display_name: 'build' },
      { check_key: 'security', display_name: 'security' },
    ],
    [
      { id: 1, name: 'build', status: 'completed', conclusion: 'success', completed_at: '2027-01-01T12:00:00Z' },
      { id: 2, name: 'security', status: 'completed', conclusion: 'failure', completed_at: '2027-01-01T12:01:00Z' },
    ],
    [],
  );
  assert.equal(mixedFailed.overall, 'failed');
  assert.equal(mixedFailed.items.length, 2);
  assert.equal(mixedFailed.failed.length, 1);
  assert.equal(mixedFailed.failed[0]?.check_key, 'security');

  // Unprefixed-only checks: failing `unit` + missing `e2e` -> failed (both evaluated, never 0 of 2!).
  const unprefixedFailAndMissing = evaluateRequiredChecks(
    [
      { check_key: 'unit', display_name: 'unit' },
      { check_key: 'e2e', display_name: 'e2e' },
    ],
    [{ id: 1, name: 'unit', status: 'completed', conclusion: 'failure', completed_at: '2027-01-01T12:00:00Z' }],
    [],
  );
  assert.equal(unprefixedFailAndMissing.overall, 'failed');
  assert.equal(unprefixedFailAndMissing.items.length, 2);
  assert.equal(unprefixedFailAndMissing.failed[0]?.check_key, 'unit');
  assert.equal(unprefixedFailAndMissing.missing[0]?.check_key, 'e2e');

  // Unprefixed context matching BOTH a Commit Status and a Check Run uses worst-state-wins (never masks failure).
  const bothPresent = evaluateRequiredChecks(
    [{ check_key: 'Gate / Merge', display_name: 'Gate / Merge' }],
    [{ id: 5, name: 'Gate / Merge', status: 'completed', conclusion: 'success', completed_at: '2027-01-01T12:05:00Z' }],
    [{ context: 'Gate / Merge', state: 'failure', updated_at: '2027-01-01T12:05:00Z' }],
  );
  assert.equal(bothPresent.overall, 'failed');

  // Unprefixed Commit Status passing alone passes cleanly.
  const unprefixedPassed = evaluateRequiredChecks(
    [{ check_key: 'Gate / Merge', display_name: 'Gate / Merge' }],
    [],
    [{ context: 'Gate / Merge', state: 'success', updated_at: '2027-01-01T12:14:00Z' }],
  );
  assert.equal(unprefixedPassed.overall, 'passed');

  // Legacy/unsupported `workflow:` key next to passing `check:build` MUST fail closed (`missing`), NEVER skipped as passed!
  const unsupportedKey = evaluateRequiredChecks(
    [
      { check_key: 'check:build', display_name: 'build' },
      { check_key: 'workflow:CI', display_name: 'CI' },
    ],
    [{ id: 1, name: 'build', status: 'completed', conclusion: 'success', completed_at: '2027-01-01T12:00:00Z' }],
    [],
  );
  assert.equal(unsupportedKey.overall, 'pending');
  assert.equal(unsupportedKey.items.length, 2);
  assert.equal(unsupportedKey.missing.length, 1);
  assert.equal(unsupportedKey.missing[0]?.check_key, 'workflow:CI');
  assert.equal(unsupportedKey.missing[0]?.raw_status, 'unsupported_key');
});

test('isForkPullRequest, normalizeBaseBranch, and normalizeRequiredCheckInput enforce unified key boundaries', () => {
  assert.equal(isForkPullRequest({ head: { repo: { id: 100 } }, base: { repo: { id: 100 } } }), false);
  assert.equal(isForkPullRequest({ head: { repo: { id: 200 } }, base: { repo: { id: 100 } } }), true);
  assert.equal(isForkPullRequest({ head: { repo: null }, base: { repo: { id: 100 } } }), true);
  assert.equal(isForkPullRequest({ head: { label: 'ext:fix' }, base: { label: 'org:main' } }), true);
  assert.equal(isForkPullRequest({ head: { sha: 'a'.repeat(40) }, base: { ref: 'main' } }), false);

  assert.equal(normalizeBaseBranch('refs/heads/release/v1'), 'release/v1');
  assert.equal(normalizeBaseBranch('main..bad'), null);
  assert.equal(normalizeBaseBranch(''), null);

  assert.deepEqual(normalizeRequiredCheckInput({ check_key: 'status:Gate / Merge' }), {
    check_key: 'status:Gate / Merge',
    display_name: 'Gate / Merge',
    source: 'manual',
  });
  assert.deepEqual(normalizeRequiredCheckInput({ check_key: 'check:unit' }), {
    check_key: 'check:unit',
    display_name: 'unit',
    source: 'manual',
  });
  assert.deepEqual(normalizeRequiredCheckInput({ check_key: 'Gate / Merge' }), {
    check_key: 'Gate / Merge',
    display_name: 'Gate / Merge',
    source: 'manual',
  });
  assert.equal(normalizeRequiredCheckInput({ check_key: 'workflow:CI' }), null);
  assert.equal(normalizeRequiredCheckInput({ check_key: 'WORKFLOW:ci' }), null);
  assert.equal(normalizeRequiredCheckInput({ check_key: 'status:' }), null);
  assert.equal(normalizeRequiredCheckInput({ check_key: 'check:   ' }), null);
  assert.equal(normalizeRequiredCheckInput({ check_key: 'bad\u0007key' }), null);
});

test('parseMergeQueueCommentCommand parses deterministic slash commands while ignoring quotes, code fences, comments, and conflicts', () => {
  assert.deepEqual(parseMergeQueueCommentCommand('/enqueue'), { action: 'enqueue', raw: '/enqueue', expectedSha: null });
  assert.deepEqual(parseMergeQueueCommentCommand('  /ENQUEUE  1A2B3C4D5E6F  '), {
    action: 'enqueue',
    raw: '/ENQUEUE  1A2B3C4D5E6F',
    expectedSha: '1a2b3c4d5e6f',
  });
  assert.deepEqual(parseMergeQueueCommentCommand('Looks great!\n/merge-queue add abcdef1'), {
    action: 'enqueue',
    raw: '/merge-queue add abcdef1',
    expectedSha: 'abcdef1',
  });
  assert.deepEqual(parseMergeQueueCommentCommand('/mq'), { action: 'enqueue', raw: '/mq', expectedSha: null });
  assert.deepEqual(parseMergeQueueCommentCommand('/dequeue'), { action: 'dequeue', raw: '/dequeue', expectedSha: null });
  assert.deepEqual(parseMergeQueueCommentCommand('/merge-queue cancel'), { action: 'dequeue', raw: '/merge-queue cancel', expectedSha: null });
  assert.deepEqual(parseMergeQueueCommentCommand('/merge-queue remove'), { action: 'dequeue', raw: '/merge-queue remove', expectedSha: null });
  assert.deepEqual(parseMergeQueueCommentCommand('/unqueue'), { action: 'dequeue', raw: '/unqueue', expectedSha: null });

  // Quoted, fenced, HTML-commented, or prose lines must NOT trigger queue mutations.
  assert.equal(parseMergeQueueCommentCommand('> /enqueue'), null);
  assert.equal(parseMergeQueueCommentCommand('```\n/enqueue\n```'), null);
  assert.equal(parseMergeQueueCommentCommand('~~~\n/dequeue\n~~~'), null);
  assert.equal(parseMergeQueueCommentCommand('<!-- /enqueue -->\nThanks!'), null);
  assert.equal(parseMergeQueueCommentCommand('<!--\n/enqueue\n'), null, 'unterminated HTML comment hides remainder to EOF');
  assert.equal(parseMergeQueueCommentCommand('<!<!-- hidden -->/enqueue'), null, 'adjacent malformed comment tokens cannot smuggle command');
  assert.deepEqual(parseMergeQueueCommentCommand('<!-- header -->\n/enqueue\n<!-- footer -->'), {
    action: 'enqueue',
    raw: '/enqueue',
    expectedSha: null,
  });
  assert.equal(parseMergeQueueCommentCommand('Please run /enqueue after CI passes'), null);
  assert.equal(parseMergeQueueCommentCommand('/enqueue 12345'), null, 'SHA shorter than 7 hex chars is ignored');
  assert.equal(parseMergeQueueCommentCommand('/enqueue not-a-sha'), null);

  // Conflicting commands in the same comment fail closed.
  assert.equal(parseMergeQueueCommentCommand('/enqueue\n/dequeue'), null);
});
