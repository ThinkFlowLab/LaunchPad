// #133: the launchpad/code-review Check Run verdict is deterministic and reuses the pre-scan result.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCodeReviewAnnotations,
  codeReviewCheckOutput,
  CODE_REVIEW_CHECK_NAME,
  humanDismissOverrideCheckOutput,
  normalizeReviewCheckName,
  REVIEW_CHECK_NAME_PATTERN,
  resolveCheckRunTimestamp,
} from '../../../../dist/review/check-run.js';
import * as checkNames from '../../../../dist/review/check-names.js';
import { Redactor } from '../../../../dist/agent/common.js';

const scan = (status, findings = [], extra = {}) => ({
  version: 1, scanner: 'deterministic-pre-scan', status,
  base_sha: 'a'.repeat(40), head_sha: 'b'.repeat(40), comparison_base_sha: 'a'.repeat(40),
  changed_files: 2, scanned_files: 2, findings, truncated: false, skipped_files: [], ...extra,
});
const headSha = 'b'.repeat(40);

test('a review with no actionable findings and a passing scan is green', () => {
  const out = codeReviewCheckOutput({ headSha, source: 'review', totalFindings: 2, actionableFindings: 0, scan: scan('pass') });
  assert.equal(CODE_REVIEW_CHECK_NAME, 'launchpad/code-review');
  assert.equal(out.conclusion, 'success');
  assert.equal(out.title, '检视通过：未发现问题');
  assert.doesNotMatch(out.title, /阻塞/);
  assert.match(out.summary, /review_scan.*pass/);
  assert.match(out.summary, /语义检视：0 条待修复问题，共 2 条发现/);
  assert.doesNotMatch(out.summary, /阻塞/);
});

test('actionable review findings, pre-scan issues, or explicit veto default to action_required and allow failure opt-in', () => {
  const finding = { rule: 'credential_pattern', severity: 'high', path: 'src/config.ts', message: 'token' };
  const actionable = codeReviewCheckOutput({ headSha, source: 'review', totalFindings: 1, actionableFindings: 1, scan: scan('pass') });
  assert.equal(actionable.conclusion, 'action_required');
  assert.equal(actionable.title, '发现问题');
  assert.doesNotMatch(actionable.title, /阻塞/);
  assert.match(actionable.summary, /语义检视：1 条待修复问题，共 1 条发现/);
  assert.match(actionable.summary, /存在待修复问题：修复并重新检视后会自动更新本检查。/);
  assert.doesNotMatch(actionable.summary, /阻塞/);
  const red = codeReviewCheckOutput({ headSha, source: 'review', totalFindings: 1, actionableFindings: 1, scan: scan('pass'), blockingConclusion: 'failure' });
  assert.equal(red.conclusion, 'failure');
  assert.equal(red.title, '发现问题');
  assert.doesNotMatch(red.title, /阻塞/);
  const scanned = codeReviewCheckOutput({ headSha, source: 'review', totalFindings: 0, actionableFindings: 0, scan: scan('issues', [finding]) });
  assert.equal(scanned.conclusion, 'action_required');
  assert.equal(scanned.title, '发现问题');
  assert.doesNotMatch(scanned.title, /阻塞/);
  assert.match(scanned.summary, /credential_pattern src\/config\.ts/);
  const vetoed = codeReviewCheckOutput({ headSha, source: 'review', totalFindings: 0, actionableFindings: 0, scan: scan('pass'), verdict: 'veto' });
  assert.equal(vetoed.conclusion, 'action_required');
  assert.equal(vetoed.title, '检视未通过：已否决');
  assert.match(vetoed.summary, /已否决/);
  // verdict: 'pass' can never override actionable findings or deterministic pre-scan hits.
  assert.equal(codeReviewCheckOutput({ headSha, source: 'review', totalFindings: 1, actionableFindings: 1, scan: scan('pass'), verdict: 'pass' }).conclusion, 'action_required');
  assert.equal(codeReviewCheckOutput({ headSha, source: 'review', totalFindings: 0, actionableFindings: 0, scan: scan('issues', [finding]), verdict: 'pass' }).conclusion, 'action_required');
});

test('an unavailable pre-scan is reported but does not block the check by itself', () => {
  const out = codeReviewCheckOutput({ headSha, source: 'review', totalFindings: 0, actionableFindings: 0, scan: scan('unavailable', [], { reason: 'missing_base_sha' }) });
  assert.equal(out.conclusion, 'success');
  assert.match(out.summary, /unavailable/);
  assert.match(out.summary, /missing_base_sha/);
});

test('reviewSummary excerpt and inline blocking annotations are redacted and capped at 50', () => {
  const redactor = new Redactor();
  redactor.add('ghp_secret_value_999999');
  const out = codeReviewCheckOutput({
    headSha,
    source: 'review',
    totalFindings: 1,
    actionableFindings: 1,
    scan: scan('pass'),
    reviewSummary: '总分 62/100，泄露 ghp_secret_value_999999 请修复。',
    redactor,
  });
  assert.match(out.summary, /总分 62\/100/);
  assert.doesNotMatch(out.summary, /ghp_secret_value_999999/);

  const findings = [
    { id: 'F1', format: 'inline', actionable: true, path: 'src/a.ts', start_line: 3, line: 5, title: '空指针', body: 'leak ghp_secret_value_999999' },
    { id: 'F2', format: 'inline', actionable: false, path: 'src/a.ts', line: 8, body: 'nit' },
    { id: 'F3', format: 'summary', actionable: true, path: 'src/b.ts', line: 1, body: 'summary only' },
    { format: 'inline', actionable: true, path: 'src/noid.ts', line: 2, body: 'missing guard' },
    ...Array.from({ length: 60 }, (_, i) => ({ id: `X${i}`, format: 'inline', actionable: true, path: `src/f${i}.ts`, line: i + 1, body: `err ${i}` })),
  ];
  const annotations = buildCodeReviewAnnotations(findings, redactor);
  assert.equal(annotations.length, 50);
  assert.deepEqual(annotations[0], {
    path: 'src/a.ts',
    start_line: 3,
    end_line: 5,
    annotation_level: 'failure',
    title: '空指针',
    message: annotations[0].message,
  });
  assert.equal(annotations[1].title, '待修复问题');
  assert.equal(annotations[2].title, 'X0 待修复问题');
  assert.ok(annotations.every(item => !/阻塞/.test(String(item.title ?? ''))));
  assert.doesNotMatch(annotations[0].message, /ghp_secret_value_999999/);
});

test('check-run exposes the same naming rules as check-names', () => {
  assert.equal(CODE_REVIEW_CHECK_NAME, checkNames.CODE_REVIEW_CHECK_NAME);
  assert.equal(REVIEW_CHECK_NAME_PATTERN, checkNames.REVIEW_CHECK_NAME_PATTERN);
  assert.equal(normalizeReviewCheckName, checkNames.normalizeReviewCheckName);
});

test('normalizeReviewCheckName defaults empty names and enforces the launchpad/* namespace', () => {
  for (const raw of [undefined, null, '']) assert.equal(normalizeReviewCheckName(raw), 'launchpad/code-review');
  assert.throws(() => normalizeReviewCheckName('  '), /invalid_check_run_name/);
  assert.equal(normalizeReviewCheckName('launchpad/security-gate.v1'), 'launchpad/security-gate.v1');
  assert.throws(() => normalizeReviewCheckName('custom/code-review'), /invalid_check_run_name/);
  assert.throws(() => normalizeReviewCheckName('launchpad/Bad Name'), /invalid_check_run_name/);
});

test('a Bot PR check run is green only after internal QA passes', () => {
  assert.equal(codeReviewCheckOutput({ headSha, source: 'bot', qaOutcome: 'pass' }).conclusion, 'success');
  assert.equal(codeReviewCheckOutput({ headSha, source: 'bot', qaOutcome: 'pass_with_issues' }).conclusion, 'success');
  assert.equal(codeReviewCheckOutput({ headSha, source: 'bot', qaOutcome: 'fail' }).conclusion, 'action_required');
  assert.equal(codeReviewCheckOutput({ headSha, source: 'bot', qaOutcome: null }).conclusion, 'action_required');
  assert.equal(codeReviewCheckOutput({ headSha, source: 'bot', qaOutcome: 'fail', blockingConclusion: 'failure' }).conclusion, 'failure');
});

test('humanDismissOverrideCheckOutput transparently distinguishes PR-author self-dismissal vs reviewer dismissal and redacts secrets', () => {
  const redactor = new Redactor();
  redactor.add('ghp_override_secret_123456');

  const byReviewer = humanDismissOverrideCheckOutput({
    headSha,
    reviewId: 777,
    actorLogin: 'alice',
    dismissedByAuthor: false,
    reason: 'Accepted trade-off for release; ignore ghp_override_secret_123456',
    waivedFindings: [
      { severity: 'high', title: 'Race on cache write', path: 'src/cache.ts' },
      { severity: 'medium', body_excerpt: 'Fallback error message leaks ghp_override_secret_123456', path: 'src/err.ts' },
    ],
    redactor,
  });
  assert.equal(byReviewer.conclusion, 'success');
  assert.equal(byReviewer.title, '由 @alice 撤销阻断并放行');
  assert.match(byReviewer.summary, /审阅人撤销/);
  assert.match(byReviewer.summary, /Review #777/);
  assert.match(byReviewer.summary, /Accepted trade-off for release/);
  assert.match(byReviewer.summary, /原阻塞项摘要（2 项）/);
  assert.match(byReviewer.summary, /\[high\] Race on cache write（`src\/cache\.ts`）/);
  assert.match(byReviewer.summary, /仅覆盖当前提交|放行当前提交/);
  assert.doesNotMatch(byReviewer.summary, /ghp_override_secret_123456/);

  const byAuthor = humanDismissOverrideCheckOutput({
    headSha,
    reviewId: 778,
    actorLogin: 'bob',
    dismissedByAuthor: true,
    reason: '',
    waivedFindings: [],
  });
  assert.equal(byAuthor.conclusion, 'success');
  assert.equal(byAuthor.title, '由 PR 作者 @bob 自行撤销阻断并放行');
  assert.match(byAuthor.summary, /PR 作者自行撤销/);
  assert.match(byAuthor.summary, /撤销理由：未填写/);
  assert.doesNotMatch(byAuthor.summary, /原阻塞项摘要/);
});

test('resolveCheckRunTimestamp clamps slight host clock skew behind PR created_at without allowing far-future timestamps', () => {
  const now = Date.parse('2026-12-26T07:00:00.000Z');
  assert.equal(resolveCheckRunTimestamp(null, now).iso, '2026-12-26T07:00:00.000Z');
  assert.equal(resolveCheckRunTimestamp('invalid', now).iso, '2026-12-26T07:00:00.000Z');
  // Earlier PR creation leaves current time intact
  assert.equal(resolveCheckRunTimestamp('2026-12-26T06:59:50.000Z', now).iso, '2026-12-26T07:00:00.000Z');
  // GitHub PR created_at 3s ahead of local host clock -> clamps up so completed_at >= pr.created_at
  assert.equal(resolveCheckRunTimestamp('2026-12-26T07:00:03.000Z', now).iso, '2026-12-26T07:00:03.000Z');
  // Far-future bogus timestamp is bounded at +5 minutes
  assert.equal(resolveCheckRunTimestamp('2026-12-26T08:00:00.000Z', now).iso, '2026-12-26T07:05:00.000Z');
});
