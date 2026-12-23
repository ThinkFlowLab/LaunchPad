import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WALKTHROUGH_FILE_THRESHOLD,
  WALKTHROUGH_LINE_THRESHOLD,
  linkedIssueNumbers,
  isLargePullRequest,
  walkthroughProblem,
  complianceProblem,
  reviewWalkthroughInstructions,
} from '../../../../dist/review/walkthrough.js';
import { validateReviewDelivery } from '../../../../dist/review/post-review-input.js';
import { summaryComment } from '../../../../dist/github/text.js';

const task = (input = {}) => ({ id: 't', kind: 'task.request', object_number: 7, input: JSON.stringify({ target: { type: 'pr', number: 7 }, ...input }) });
const largeFiles = Array.from({ length: WALKTHROUGH_FILE_THRESHOLD }, (_, index) => ({
  filename: `src/f${index}.js`,
  additions: 1,
  deletions: 0,
  patch: '@@ -0,0 +1 @@\n+x',
}));
const walkthrough = {
  layers: [
    { title: 'Domain logic', summary: 'Adds the pricing rule.', files: ['src/f0.js'] },
    { title: 'HTTP surface', summary: 'Exposes the new endpoint.', files: ['src/f1.js'] },
  ],
  impact: 'Changes checkout totals for existing projects.',
};
const compliance = [{
  issue_number: 5,
  requirements: [
    { requirement: 'Apply the new discount', status: 'covered', evidence: 'pricing rule at src/f0.js' },
    { requirement: 'Document the new option', status: 'missing' },
  ],
}];

test('linkedIssueNumbers parses closing keywords and ignores Refs and code examples', () => {
  const body = [
    'Fixes #12',
    'Closes: owner/repo#13',
    'Resolves https://github.com/owner/repo/issues/14',
    'Fixes #12',
    'Refs #15',
    '`Fixes #16`',
    '```\nFixes #17\n```',
  ].join('\n');
  assert.deepEqual(linkedIssueNumbers(body), [12, 13, 14]);
  assert.deepEqual(linkedIssueNumbers('Fixes ' + [1, 2, 3, 4, 5, 6].map(n => `#${n}`).join(' fixes ')), [1, 2, 3, 4, 5]);
  assert.deepEqual(linkedIssueNumbers('No links here'), []);
});

test('isLargePullRequest triggers at the documented file or changed-line threshold', () => {
  const nineFiles = Array.from({ length: WALKTHROUGH_FILE_THRESHOLD - 1 }, () => ({ additions: 10, deletions: 10 }));
  assert.equal(isLargePullRequest(nineFiles).required, false);
  assert.equal(isLargePullRequest([{ additions: WALKTHROUGH_LINE_THRESHOLD - 1, deletions: 0 }]).required, false);
  assert.equal(isLargePullRequest(largeFiles).required, true);
  const lines = [1, 1].map(() => ({ additions: WALKTHROUGH_LINE_THRESHOLD / 2, deletions: 0 }));
  assert.deepEqual([isLargePullRequest(lines).required, isLargePullRequest(lines).changedLines], [true, WALKTHROUGH_LINE_THRESHOLD]);
  assert.equal(isLargePullRequest([{ additions: 'bad', deletions: null }]).changedLines, 0);
});

test('walkthrough and compliance validators reject malformed or unanchored entries', () => {
  const changed = new Set(largeFiles.map(file => file.filename));
  assert.equal(walkthroughProblem(walkthrough, changed), null);
  assert.match(walkthroughProblem({ ...walkthrough, impact: '' }), /impact/);
  assert.match(walkthroughProblem({ ...walkthrough, layers: [] }), /layers/);
  assert.match(walkthroughProblem({ ...walkthrough, layers: [{ title: 'A\nB', summary: 'S' }] }), /single-line/);
  assert.match(walkthroughProblem({ layers: [{ title: 'A', summary: 'S', files: ['nope.js'] }], impact: 'I' }, changed), /not a changed file/);
  assert.match(walkthroughProblem({ ...walkthrough, extra: true }), /may only include/);

  assert.equal(complianceProblem(compliance, [5]), null);
  assert.match(complianceProblem(compliance, [5, 6]), /must include linked Issue #6/);
  assert.match(complianceProblem([{ ...compliance[0], issue_number: 7 }], [5]), /not linked/);
  assert.match(complianceProblem([{ issue_number: 5, requirements: [{ requirement: 'X', status: 'partial' }] }], [5]), /covered or missing/);
  assert.match(complianceProblem([{ issue_number: 5, requirements: [] }], [5]), /requirements/);
  assert.match(complianceProblem([], [5]), /compliance/);
});

test('validateReviewDelivery requires walkthrough on medium/large PRs and normalizes it', () => {
  const missing = validateReviewDelivery(task(), { summary: 'Reviewed.' }, largeFiles);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.error, 'walkthrough_required');

  const small = validateReviewDelivery(task(), { summary: 'Reviewed.' }, largeFiles.slice(0, 2));
  assert.equal(small.ok, true);

  const accepted = validateReviewDelivery(task(), { summary: 'Reviewed.', walkthrough }, largeFiles);
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.value.walkthrough, walkthrough);

  const badPath = validateReviewDelivery(task(), { summary: 'Reviewed.', walkthrough: { ...walkthrough, layers: [{ title: 'A', summary: 'S', files: ['missing.js'] }] } }, largeFiles);
  assert.equal(badPath.ok, false);
  assert.match(badPath.error.detail, /not a changed file/);
});

test('validateReviewDelivery requires compliance for loaded linked Issues', () => {
  const linkedTask = task({ linked_issues: [{ number: 5, title: 'Issue five' }] });
  const missing = validateReviewDelivery(linkedTask, { summary: 'Reviewed.' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.error, 'issue_compliance_required');

  const partial = validateReviewDelivery(linkedTask, { summary: 'Reviewed.', compliance: [{ issue_number: 5, requirements: [{ requirement: 'X', status: 'covered' }] }] });
  assert.equal(partial.ok, true);

  const wrongIssue = validateReviewDelivery(linkedTask, { summary: 'Reviewed.', compliance: [{ issue_number: 9, requirements: [{ requirement: 'X', status: 'covered' }] }] });
  assert.equal(wrongIssue.ok, false);
  assert.match(wrongIssue.error.detail, /not linked/);

  const issueTarget = validateReviewDelivery({ ...task(), kind: 'review.issue' }, { summary: 'Reviewed.', issue_number: 8, walkthrough });
  assert.equal(issueTarget.ok, false);
});

test('summaryComment puts overview first, collapses walkthrough and fully covered compliance, and expands compliance with missing items', () => {
  const reordered = {
    layers: [walkthrough.layers[1], walkthrough.layers[0]],
    impact: walkthrough.impact,
  };
  const allCoveredCompliance = [{
    issue_number: 6,
    requirements: [
      { requirement: 'Keep API shape', status: 'covered', evidence: 'src/f1.js' },
      { requirement: 'Update tests', status: 'covered', evidence: 'test/f1.test.mjs' },
    ],
  }];
  const body = summaryComment({
    language: 'zh', kind: 'pr', overview: '总体结论。', discussion: [], coverage: 'Coverage: 10 files', resolved: [], human: [],
    pending: [{ id: 'F1', title: '空指针异常', severity: 'high', actionable: true, status: 'new', url: 'https://github.invalid/pull/7#discussion_r1' }],
    walkthrough: reordered, compliance: [...compliance, ...allCoveredCompliance],
  });
  // First screen: overview -> pending -> expanded missing compliance -> collapsed walkthrough -> collapsed covered compliance.
  assert.ok(body.indexOf('总体结论。') < body.indexOf('待处理问题（1）'), body);
  assert.ok(body.indexOf('待处理问题（1）') < body.indexOf('Issue #5 需求对照（1 项疑似遗漏，1/2 已覆盖）'), body);
  assert.ok(body.indexOf('Issue #5 需求对照（1 项疑似遗漏，1/2 已覆盖）') < body.indexOf('改动导读（2 层）'), body);
  assert.ok(body.indexOf('改动导读（2 层）') < body.indexOf('Issue #6 需求对照（2/2 已覆盖）'), body);
  assert.match(body, /<details open>\n<summary><strong>Issue #5 需求对照（1 项疑似遗漏，1\/2 已覆盖）<\/strong><\/summary>/);
  assert.match(body, /<details>\n<summary><strong>改动导读（2 层）<\/strong><\/summary>/);
  assert.match(body, /<details>\n<summary><strong>Issue #6 需求对照（2\/2 已覆盖）<\/strong><\/summary>/);
  assert.ok(body.indexOf('疑似遗漏：Document the new option') < body.indexOf('已覆盖：Apply the new discount'), 'missing requirements surface first inside expanded compliance');
  assert.ok(body.indexOf('**HTTP surface**') < body.indexOf('**Domain logic**'));
  assert.match(body, /\*\*影响面\*\*：Changes checkout totals/);
  assert.match(body, /已覆盖：Apply the new discount（pricing rule at src\/f0\.js）/);
  assert.match(body, /疑似遗漏：Document the new option/);

  // Fully covered PR has no <details open> at all: overview sits directly on top with collapsed walkthrough & compliance.
  const cleanCovered = summaryComment({
    language: 'zh', kind: 'pr', overview: '未发现阻塞问题。', discussion: [], coverage: 'Coverage: 10 files', resolved: [], human: [],
    walkthrough: reordered, compliance: allCoveredCompliance,
  });
  assert.ok(!cleanCovered.includes('<details open>'), cleanCovered);
  assert.ok(cleanCovered.indexOf('未发现阻塞问题。') < cleanCovered.indexOf('<details>'), cleanCovered);
  assert.match(cleanCovered, /<details>\n<summary><strong>改动导读（2 层）<\/strong><\/summary>/);
  assert.match(cleanCovered, /<details>\n<summary><strong>Issue #6 需求对照（2\/2 已覆盖）<\/strong><\/summary>/);

  const en = summaryComment({
    language: 'en', kind: 'pr', overview: 'Overall.', discussion: [], coverage: 'Coverage: 10 files', resolved: [], human: [],
    walkthrough, compliance: [...compliance, ...allCoveredCompliance],
  });
  assert.ok(en.indexOf('Overall.') < en.indexOf('Issue #5 compliance (1 possibly missing, 1/2 covered)'), en);
  assert.ok(en.indexOf('Issue #5 compliance (1 possibly missing, 1/2 covered)') < en.indexOf('Walkthrough (2 layers)'), en);
  assert.ok(en.indexOf('Walkthrough (2 layers)') < en.indexOf('Issue #6 compliance (2/2 covered)'), en);
  assert.match(en, /<details open>\n<summary><strong>Issue #5 compliance \(1 possibly missing, 1\/2 covered\)<\/strong><\/summary>/);
  assert.match(en, /<details>\n<summary><strong>Walkthrough \(2 layers\)<\/strong><\/summary>/);
  assert.match(en, /<details>\n<summary><strong>Issue #6 compliance \(2\/2 covered\)<\/strong><\/summary>/);
  assert.match(en, /\*\*Impact\*\*: Changes checkout totals/);
  assert.match(en, /Covered: Apply the new discount \(pricing rule at src\/f0\.js\)/);
  assert.match(en, /Possibly missing: Document the new option/);
});

test('reviewWalkthroughInstructions only asks for enrichment when the PR qualifies', () => {
  assert.equal(reviewWalkthroughInstructions(largeFiles.slice(0, 2), []), '');
  const large = reviewWalkthroughInstructions(largeFiles, [{ number: 5 }]);
  assert.match(large, /post_review\.walkthrough is required/);
  assert.match(large, /linked_issues\.json/);
  assert.match(large, /post_review\.compliance is required/);
  const linkedOnly = reviewWalkthroughInstructions(largeFiles.slice(0, 2), [{ number: 5 }]);
  assert.doesNotMatch(linkedOnly, /walkthrough is required/);
  assert.match(linkedOnly, /compliance is required/);
});
