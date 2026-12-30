import test from 'node:test';
import assert from 'node:assert/strict';
import { allowedReviewKeys, validateReviewDelivery } from '../../../../dist/review/post-review-input.js';
import { validateReview } from '../../../../dist/review/findings.js';
import { findingsSchema } from '../../../../dist/roles/catalog.js';
import { toReviewDeliveryPayload } from '../../../../dist/roles/team.js';

const pr = { kind: 'review.pr', object_number: 7 };
const files = [{
  filename: 'src/new.ts',
  previous_filename: 'src/old.ts',
  patch: '@@ -1,2 +1,2 @@\n context\n-old\n+new',
}];
const comment = { path: 'src/new.ts', line: 2, body: ' check this ' };

test('explicit review targets override the stored target, which takes precedence over the task object', () => {
  const task = { ...pr, input: JSON.stringify({ target: { type: 'issue', number: 8 } }) };
  const args = { summary: 'Review' };
  assert.deepEqual(validateReviewDelivery(task, args).value.target, { type: 'issue', number: 8 });
  assert.deepEqual(validateReviewDelivery(task, { ...args, pull_number: 9 }).value.target, { type: 'pr', number: 9 });
  assert.deepEqual(validateReviewDelivery({ ...pr, input: '{' }, args).value.target, { type: 'pr', number: 7 });
});

test('inline ranges default to the right side or inherit the specified side', () => {
  for (const side of [undefined, 'LEFT']) {
    const args = { summary: 'Review', comments: [{ ...comment, start_line: 1, side }] };
    const result = validateReviewDelivery(pr, args, files);
    assert.equal(result.ok, true);
    const [finding] = result.value.findings;
    assert.equal(finding.body, 'check this');
    assert.equal(finding.side, side ?? 'RIGHT');
    assert.equal(finding.start_side, finding.side);
    assert.equal(finding.start_line, 1);
  }
});

test('a PR can defer anchor checks until a diff is available, but an Issue cannot accept inline comments', () => {
  const args = { summary: 'Review', comments: [{ ...comment, line: 3 }] };
  assert.equal(validateReviewDelivery(pr, args).ok, true);
  const outside = validateReviewDelivery(pr, args, files);
  assert.equal(outside.error.error, 'inline_line_not_in_diff');
  assert.equal(outside.error.line, 3);
  const issue = validateReviewDelivery(pr, { summary: 'Review', issue_number: 8, comments: [comment] });
  assert.equal(issue.error.error, 'inline_line_not_in_diff');
});

test('a renamed file can be skipped by its previous name but inline comments need the current path', () => {
  const path = files[0].previous_filename;
  const args = { summary: 'Review', skipped_files: [{ path, reason: 'Generated' }] };
  assert.deepEqual(validateReviewDelivery(pr, args, files).value.skipped_files, args.skipped_files);
  const inline = validateReviewDelivery(pr, { summary: 'Review', comments: [{ ...comment, path }] }, files);
  assert.equal(inline.error.error, 'inline_line_not_in_diff');
  assert.equal(inline.error.path, path);
});

test('post_review validates optional PR verdict, review_event (never APPROVE), and launchpad/* check_name', () => {
  const valid = validateReviewDelivery(pr, {
    summary: 'Blocked by rubric',
    verdict: 'veto',
    review_event: 'REQUEST_CHANGES',
    check_name: ' launchpad/bot-review ',
  }, files);
  assert.equal(valid.ok, true);
  assert.equal(valid.value.verdict, 'veto');
  assert.equal(valid.value.review_event, 'REQUEST_CHANGES');
  assert.equal(valid.value.check_name, 'launchpad/bot-review');

  const badVerdict = validateReviewDelivery(pr, { summary: 'Review', verdict: 'maybe' });
  assert.equal(badVerdict.error.error, 'invalid_arguments');
  assert.match(badVerdict.error.detail, /verdict/);
  const badEvent = validateReviewDelivery(pr, { summary: 'Review', review_event: 'APPROVE' });
  assert.equal(badEvent.error.error, 'invalid_arguments');
  assert.match(badEvent.error.detail, /review_event/);
  const longest = 'launchpad/' + 'a'.repeat(64);
  assert.equal(validateReviewDelivery(pr, { summary: 'Review', check_name: longest }).value.check_name, longest);
  for (const check_name of ['other/check', null, '', '  ', longest + 'a']) {
    const badCheck = validateReviewDelivery(pr, { summary: 'Review', check_name });
    assert.equal(badCheck.error.error, 'invalid_arguments');
    assert.match(badCheck.error.detail, /check_name/);
  }

  // All three Check/PR review signals are rejected on Issue targets.
  assert.equal(validateReviewDelivery(pr, { summary: 'Review', issue_number: 8, verdict: 'veto' }).error.error, 'invalid_arguments');
  assert.equal(validateReviewDelivery(pr, { summary: 'Review', issue_number: 8, review_event: 'REQUEST_CHANGES' }).error.error, 'invalid_arguments');
  assert.equal(validateReviewDelivery(pr, { summary: 'Review', issue_number: 8, check_name: 'launchpad/code-review' }).error.error, 'invalid_arguments');
});

test('post_review accepts and normalizes assignees and remove_labels on Issues while rejecting non-empty values on PRs', () => {
  const issueTask = { kind: 'task.request', object_number: 12, input: JSON.stringify({ target: { type: 'issue', number: 12 } }) };
  const ok = validateReviewDelivery(issueTask, {
    summary: 'Issue review and triage',
    labels: [' priority:P1 ', 'type/bug', 'PRIORITY:P1'],
    remove_labels: [' priority:P2 ', 'priority:p2', 'priority:p1', 'old-label'],
    assignees: [' Alice-1 ', 'alice-1', 'bob'],
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.labels, ['priority:P1', 'type/bug']);
  // Overlap with labels ("priority:p1") is coordinated out; duplicates are removed case-insensitively.
  assert.deepEqual(ok.value.remove_labels, ['priority:P2', 'old-label']);
  assert.deepEqual(ok.value.assignees, ['Alice-1', 'bob']);

  // Empty arrays on PR targets are accepted without emitting Issue-only mutations.
  const prEmpty = validateReviewDelivery(pr, { summary: 'PR review', assignees: [], remove_labels: [] }, files);
  assert.equal(prEmpty.ok, true);
  assert.equal(prEmpty.value.assignees, undefined);
  assert.equal(prEmpty.value.remove_labels, undefined);

  // Non-empty assignees or remove_labels on PR targets are strictly rejected (even if overlapping with labels).
  const prAssign = validateReviewDelivery(pr, { summary: 'PR review', assignees: ['alice'] }, files);
  assert.equal(prAssign.ok, false);
  assert.equal(prAssign.error.error, 'invalid_arguments');
  assert.match(prAssign.error.detail, /assignees applies only to Issue reviews/);

  const prRemove = validateReviewDelivery(pr, { summary: 'PR review', labels: ['bug'], remove_labels: ['bug'] }, files);
  assert.equal(prRemove.ok, false);
  assert.equal(prRemove.error.error, 'invalid_arguments');
  assert.match(prRemove.error.detail, /remove_labels applies only to Issue reviews/);

  // Invalid assignees: malformed GitHub logins, leading @, spaces, double hyphens, >39 chars, >10 items, non-array.
  for (const bad of [
    'alice',
    [''],
    ['   '],
    ['@alice'],
    ['-alice'],
    ['alice-'],
    ['alice--bob'],
    ['alice/bob'],
    ['a'.repeat(40)],
    [123],
    Array.from({ length: 11 }, (_, i) => `user${i}`),
  ]) {
    const res = validateReviewDelivery(issueTask, { summary: 'Review', assignees: bad });
    assert.equal(res.ok, false, `expected assignees=${JSON.stringify(bad)} to fail`);
    assert.equal(res.error.error, 'invalid_arguments');
  }

  // Invalid remove_labels: non-array, empty, control char, >100 chars, >20 items.
  for (const bad of [
    'priority:P2',
    [''],
    ['  '],
    ['bad\nlabel'],
    ['x'.repeat(101)],
    [42],
    Array.from({ length: 21 }, (_, i) => `label-${i}`),
  ]) {
    const res = validateReviewDelivery(issueTask, { summary: 'Review', remove_labels: bad });
    assert.equal(res.ok, false, `expected remove_labels=${JSON.stringify(bad)} to fail`);
    assert.equal(res.error.error, 'invalid_arguments');
  }
});
test('inline findings may carry a suggested replacement anchored on the right side only', () => {
  const finding = (extra) => ({ body: 'Fix', format: 'inline', selection_reason: 'line', path: 'src/new.ts', line: 2, ...extra });
  const ok = validateReviewDelivery(pr, { summary: 'Review', findings: [finding({ suggested_replacement: 'new line\n' })] }, files);
  assert.equal(ok.ok, true);
  assert.equal(ok.value.findings[0].suggested_replacement, 'new line\n');
  // A suggestion that defaults its side to RIGHT is fine; every other shape is rejected before anything is sent.
  const defaulted = validateReviewDelivery(pr, { summary: 'Review', findings: [finding({ suggested_replacement: 'new' })] }, files);
  assert.equal(defaulted.ok, true);
  assert.equal(defaulted.value.findings[0].suggested_replacement, 'new');
  for (const extra of [
    { format: 'discussion', suggested_replacement: 'x' },
    { comment_id: 12, suggested_replacement: 'x' },
    { side: 'LEFT', suggested_replacement: 'x' },
    { start_line: 1, start_side: 'LEFT', suggested_replacement: 'x' },
    { suggested_replacement: '  \n ' },
    { suggested_replacement: 'x'.repeat(4001) },
    { suggested_replacement: 42 },
  ]) {
    const bad = validateReviewDelivery(pr, { summary: 'Review', findings: [finding(extra)] }, files);
    assert.equal(bad.ok, false, JSON.stringify(extra));
    assert.equal(bad.error.error, 'invalid_arguments');
    assert.match(bad.error.detail, /suggested_replacement/);
  }
});

test('an unanchorable inline finding with a suggested replacement degrades instead of rejecting the delivery', () => {
  // Line 3 sits outside the diff hunk, but the suggestion rides on: the publisher degrades it into the summary
  // comment's fenced block instead of the whole delivery failing (#133).
  const degraded = validateReviewDelivery(pr, {
    summary: 'Review',
    findings: [{ body: 'Fix', format: 'inline', selection_reason: 'line', path: 'src/new.ts', line: 3, suggested_replacement: 'new line' }],
  }, files);
  assert.equal(degraded.ok, true);
  assert.equal(degraded.value.findings[0].suggested_replacement, 'new line');
  // The same unanchorable inline comment without a suggestion is still a hard reject: nothing was sent.
  const plain = validateReviewDelivery(pr, {
    summary: 'Review',
    findings: [{ body: 'Fix', format: 'inline', selection_reason: 'line', path: 'src/new.ts', line: 3 }],
  }, files);
  assert.equal(plain.error.error, 'inline_line_not_in_diff');
});

test('validateReview enforces the same suggestion shape on finish_review results', () => {
  const base = {
    summary: 'Summary',
    findings: [{
      body: 'Fix', format: 'inline', selection_reason: 'line', actionable: true, within_goal: true, requires_human_decision: false,
      path: 'src/new.ts', line: 2, side: 'RIGHT', suggested_replacement: 'new',
    }],
  };
  assert.equal(validateReview(structuredClone(base)).findings[0].suggested_replacement, 'new');
  for (const mutate of [
    f => ({ ...f, format: 'discussion' }),
    f => ({ ...f, side: 'LEFT' }),
    f => ({ ...f, start_line: 1, start_side: 'LEFT' }),
    f => ({ ...f, comment_id: 5 }),
    f => ({ ...f, suggested_replacement: ' '.repeat(4001) }),
  ]) {
    const bad = structuredClone(base);
    bad.findings[0] = mutate(bad.findings[0]);
    assert.throws(() => validateReview(bad), /model_finding_invalid/);
  }
});

test('post_review accepts verdict veto with empty findings or one consolidated discussion finding, and team nomination preserves all allowedReviewKeys (#546)', () => {
  const vetoEmpty = validateReviewDelivery(pr, {
    summary: 'No independent defects found by LaunchPad; holding merge gate for verified high-severity auth bypass raised by @peer in https://github.invalid/pull/7#pullrequestreview-11.',
    findings: [],
    verdict: 'veto',
  }, files);
  assert.equal(vetoEmpty.ok, true);
  assert.equal(vetoEmpty.value.verdict, 'veto');
  assert.deepEqual(vetoEmpty.value.findings, []);

  const consolidatedDiscussion = validateReviewDelivery(pr, {
    summary: 'Holding merge gate for verified high-severity defect raised by @peer.',
    findings: [{
      id: 'F1',
      title: 'Auth bypass reported by @peer remains unfixed',
      severity: 'high',
      rule_id: 'review.security',
      format: 'discussion',
      actionable: true,
      body: 'Verified against src/new.ts that missing permission check lets unauthenticated callers mutate state (originally raised by @peer).',
    }],
    verdict: 'veto',
  }, files);
  assert.equal(consolidatedDiscussion.ok, true);
  assert.equal(consolidatedDiscussion.value.findings.length, 1);
  assert.equal(consolidatedDiscussion.value.findings[0].format, 'discussion');
  assert.equal(consolidatedDiscussion.value.findings[0].actionable, true);
  assert.equal(consolidatedDiscussion.value.verdict, 'veto');

  // Team review nomination reuses allowedReviewKeys and never strips verdict, review_event, check_name, walkthrough, or compliance.
  const nominated = toReviewDeliveryPayload({
    summary: 'Nominated veto review.',
    findings: [],
    verdict: 'veto',
    review_event: 'REQUEST_CHANGES',
    check_name: 'launchpad/code-review',
    walkthrough: { layers: [{ title: 'Core', summary: 'Updates handler', files: ['src/new.ts'] }], impact: 'Low' },
    compliance: [{ issue_number: 546, requirements: [{ requirement: 'Avoid duplicate inline comments', status: 'covered', evidence: 'verified' }] }],
    unrelated_internal_field: 'dropped',
  });
  for (const key of ['verdict', 'review_event', 'check_name', 'walkthrough', 'compliance']) {
    assert.ok(allowedReviewKeys.has(key), `allowedReviewKeys must contain ${key}`);
    assert.ok(nominated[key] !== undefined, `toReviewDeliveryPayload must preserve ${key}`);
  }
  assert.equal(nominated.unrelated_internal_field, undefined);

  // Observer submit_role_result schema exposes optional verdict ("pass" | "veto") while staying strict.
  assert.equal(findingsSchema.additionalProperties, false);
  assert.deepEqual(findingsSchema.properties.verdict?.enum, ['pass', 'veto']);
  assert.equal(findingsSchema.required.includes('verdict'), false);

  // Delegated observer findings converted via toReviewDeliveryPayload preserve severity and stay discussion/actionable.
  const mappedObserver = toReviewDeliveryPayload({
    summary: 'Consolidated peer high-severity defect.',
    findings: [{ description: 'Missing auth check', evidence: ['src/new.ts:2'], severity: 'high' }],
    verdict: 'veto',
  });
  assert.equal(mappedObserver.verdict, 'veto');
  assert.equal(mappedObserver.findings[0].format, 'discussion');
  assert.equal(mappedObserver.findings[0].actionable, true);
  assert.equal(mappedObserver.findings[0].severity, 'high');
});
