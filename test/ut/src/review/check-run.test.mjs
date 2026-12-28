import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCodeReviewAnnotations,
  codeReviewCheckOutput,
  CODE_REVIEW_CHECK_NAME,
  concludeCodeReviewCheckRun,
  humanDismissOverrideCheckOutput,
  normalizeReviewCheckName,
  REVIEW_CHECK_NAME_PATTERN,
  resolveCheckRunTimestamp,
  startCodeReviewCheckRun,
} from '../../../../dist/review/check-run.js';
import * as checkNames from '../../../../dist/review/check-names.js';
import * as checkOutput from '../../../../dist/review/check-output.js';

test('check-run exposes the same output builders as check-output', () => {
  assert.equal(buildCodeReviewAnnotations, checkOutput.buildCodeReviewAnnotations);
  assert.equal(codeReviewCheckOutput, checkOutput.codeReviewCheckOutput);
  assert.equal(humanDismissOverrideCheckOutput, checkOutput.humanDismissOverrideCheckOutput);
});

test('in-progress and final checks respect the title and summary limits even without write permission', async () => {
  const github = { installationPermissions: { checks: 'read' } };
  const headSha = 'b'.repeat(40);
  const title = 't'.repeat(160);
  const summary = 's'.repeat(4000);
  const started = await startCodeReviewCheckRun(github, { headSha, detail: summary });
  assert.equal(started.summary.length, 4000);
  assert.ok(started.summary.endsWith('…'));
  const input = { headSha, conclusion: 'neutral', title, summary };
  const exact = await concludeCodeReviewCheckRun(github, input);
  assert.equal(exact.title, title);
  assert.equal(exact.summary, summary);
  const over = await concludeCodeReviewCheckRun(github, { ...input, title: title + 'x', summary: summary + 'x' });
  assert.equal(over.title, title.slice(0, -1) + '…');
  assert.equal(over.summary, summary.slice(0, -1) + '…');
});

test('check-run exposes the same naming rules as check-names', () => {
  assert.equal(CODE_REVIEW_CHECK_NAME, 'launchpad/code-review');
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
