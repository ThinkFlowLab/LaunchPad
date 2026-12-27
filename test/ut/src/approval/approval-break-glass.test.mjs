import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseApprovalPolicy } from '../../../../dist/approval/index.js';
import { evaluateApproval } from '../../../../dist/approval/engine.js';
import {
  BREAK_GLASS_LIMITS,
  BREAK_GLASS_RELAXES_PLATFORM_FALLBACK,
  breakGlassRelaxedPolicy,
  breakGlassRelaxationApplied,
  breakGlassWindowStatus,
} from '../../../../dist/approval/gate/break-glass.js';
import { BREAK_GLASS_ENDED_LABEL, STICKY_REASON_LABEL, buildGateCheckView } from '../../../../dist/approval/gate/render.js';
import { STICKY_COMMENT_MARKER, buildInvalidationComment } from '../../../../dist/approval/gate/invalidation-comment.js';

/**
 * The rules of break-glass windows that need no storage (#46): the relaxed policy and what still stands under it, when
 * an evaluation rests on a window, when a window is open, and what the check and the comment show.
 */

const HEAD = 'a'.repeat(40);

const POLICY = parseApprovalPolicy({
  definitions_version: '2026-12-approval-policy-v1',
  mode: 'enforced',
  background: 'A billing service.',
  risk_types: [
    { id: 'routine', name: 'Routine change', description: 'Small change with tests.', required_approvals: 1, required_signals: [], auto_enqueue_when_green: true },
    { id: 'sensitive', name: 'Sensitive change', description: 'Touches money.', required_approvals: 2, required_signals: [], auto_enqueue_when_green: false },
  ],
  invariants: [],
  human_decision_triggers: [],
});

const judged = { approvals: [], author: 'author', files: ['src/report.ts'], matched_risk_type_ids: ['routine'] };

test("break-glass: the relaxed policy asks for no approval of the project's own risk types and never auto-enqueues", () => {
  const relaxed = breakGlassRelaxedPolicy(POLICY);
  assert.deepEqual(
    relaxed.risk_types.map(type => [type.id, type.required_approvals, type.auto_enqueue_when_green]),
    [['routine', 0, false], ['sensitive', 0, false]],
  );
  // Everything else of a risk type stays as the project wrote it.
  for (const [index, type] of relaxed.risk_types.entries()) {
    const { required_approvals, auto_enqueue_when_green, ...rest } = type;
    const { required_approvals: was, auto_enqueue_when_green: allowed, ...original } = POLICY.risk_types[index];
    assert.deepEqual(rest, original);
  }
  assert.equal(relaxed.mode, 'enforced');
  assert.equal(relaxed.background, POLICY.background);
  // The saved policy is not touched.
  assert.deepEqual(POLICY.risk_types.map(type => type.required_approvals), [1, 2]);
  assert.equal(POLICY.risk_types[0].auto_enqueue_when_green, true);
});

test('break-glass: under the relaxed policy the platform floor, the fallback and a failed classifier still ask for a maintainer', () => {
  const relaxed = breakGlassRelaxedPolicy(POLICY);
  const workflow = evaluateApproval(relaxed, { ...judged, files: ['.github/workflows/ci.yml'] });
  assert.equal(workflow.required_approvals, 1);
  assert.equal(workflow.missing_approvals, 1);
  assert.equal(workflow.block_merge, true);
  assert.equal(workflow.would_auto_enqueue, false);
  assert.ok(workflow.floor_hits.some(hit => hit.risk_type_id === 'platform:workflow_change'));

  // A pull request that matched none of the project's risk types keeps the platform's fallback (Product, #46).
  assert.equal(BREAK_GLASS_RELAXES_PLATFORM_FALLBACK, false);
  const fallback = evaluateApproval(relaxed, { ...judged, matched_risk_type_ids: [] });
  assert.deepEqual(fallback.matched_risk_types.map(type => type.id), ['platform:unclassified']);
  assert.equal(fallback.required_approvals, 1);
  assert.equal(fallback.missing_approvals, 1);
  assert.equal(fallback.block_merge, true);

  const classifier = evaluateApproval(relaxed, { ...judged, classifier_error: true });
  assert.equal(classifier.required_approvals, 1);
  assert.equal(classifier.block_merge, true);
  assert.ok(classifier.floor_hits.some(hit => hit.risk_type_id === 'platform:classifier_error'));
});

test('break-glass: an evaluation rests on a window only when the window is what lets the head through', () => {
  const relaxed = breakGlassRelaxedPolicy(POLICY);
  const strict = evaluateApproval(POLICY, judged);
  const under = evaluateApproval(relaxed, judged);
  assert.equal(strict.block_merge, true);
  assert.equal(under.required_approvals, 0);
  assert.equal(under.block_merge, false);
  assert.equal(under.would_auto_enqueue, false);
  assert.equal(breakGlassRelaxationApplied(strict, under), true);

  // A head that needs a maintainer for a workflow file is held back with and without the window.
  const floor = { ...judged, files: ['.github/workflows/ci.yml'] };
  assert.equal(breakGlassRelaxationApplied(evaluateApproval(POLICY, floor), evaluateApproval(relaxed, floor)), false);

  // One that already has its approvals did not need the window.
  const approved = { ...judged, approvals: [{ login: 'maint', kind: 'human', is_maintainer: true, state: 'approved' }] };
  const satisfied = evaluateApproval(POLICY, approved);
  assert.equal(satisfied.block_merge, false);
  assert.equal(breakGlassRelaxationApplied(satisfied, evaluateApproval(relaxed, approved)), false);
});

test('break-glass: a window is open until it runs out of time or a person ends it', () => {
  const base = { ended_at: null, end_reason: null, expires_at: '2026-12-27T07:00:00.000Z' };
  assert.equal(breakGlassWindowStatus(base, '2026-12-27T06:59:59.999Z'), 'open');
  assert.equal(breakGlassWindowStatus(base, '2026-12-27T07:00:00.000Z'), 'expired');
  assert.equal(breakGlassWindowStatus({ ...base, ended_at: '2026-12-27T06:30:00.000Z', end_reason: 'ended_early' }, '2026-12-27T06:00:00.000Z'), 'ended_early');
  assert.equal(breakGlassWindowStatus({ ...base, ended_at: '2026-12-27T07:00:00.000Z', end_reason: 'expired' }, '2026-12-27T08:00:00.000Z'), 'expired');
});

test('break-glass: the check names the window and when it ends, and nothing else about it', () => {
  const evaluation = evaluateApproval(breakGlassRelaxedPolicy(POLICY), judged);
  const input = { trigger: 'review_changed', policy_revision: 3, evaluation, signals: [], classifier_error_category: null, classifier_not_configured: false };
  const view = buildGateCheckView({ ...input, break_glass: { window_number: 7, expires_at: '2026-12-27T07:30:00.000Z' } });
  assert.equal(view.conclusion, 'success');
  assert.ok(view.summary.includes('- 紧急通道：第 7 号，结束于 2026-12-27 07:30 UTC；'));
  // The view takes the window's number and end time and no other fact of the window, so no text a person wrote can reach it.
  assert.equal(view.summary.includes('opener-wrote-this'), false);
  const without = buildGateCheckView({ ...input, break_glass: null });
  assert.equal(without.summary.includes('紧急通道'), false);
});

test('break-glass: the comment of an ended window is the fixed template with its label alone', () => {
  const template = dropped => [
    STICKY_COMMENT_MARKER,
    '**审批检查**：下面的批准不再计入当前提交的审批要求。',
    '',
    `- 当前提交：\`${HEAD.slice(0, 12)}\``,
    `- 不再计入的批准：${dropped}`,
    '- 下一步：请在当前提交上重新批准；新的批准会随下一次 PR 事件重新评估。',
  ].join('\n');
  assert.equal(buildInvalidationComment({ headSha: HEAD, decisions: [], reasons: [BREAK_GLASS_ENDED_LABEL] }), template(BREAK_GLASS_ENDED_LABEL));
  // Without a label and without an invalidated approval there is no comment.
  assert.equal(buildInvalidationComment({ headSha: HEAD, decisions: [] }), null);
  assert.equal(buildInvalidationComment({ headSha: HEAD, decisions: [], reasons: ['  '] }), null);
  // A label joins the invalidated approvals of the head in the one comment.
  const decision = {
    reviewer: 'id:111', login: 'maint', bound_sha: 'b'.repeat(40), outcome: 'invalidated', reason: 'net_diff_changed',
    ignored_reason: 'invalidated_by_push', submitted_at: null, expires_at: null, increment_files: [], increment_lines: 0,
  };
  const both = buildInvalidationComment({ headSha: HEAD, decisions: [decision], reasons: [BREAK_GLASS_ENDED_LABEL] });
  assert.equal(both, template(`maint（${STICKY_REASON_LABEL.net_diff_changed}）、${BREAK_GLASS_ENDED_LABEL}`));
});

test('break-glass: the limits of a window are the proposed defaults', () => {
  assert.deepEqual({ ...BREAK_GLASS_LIMITS }, { defaultMinutes: 60, minMinutes: 10, maxMinutes: 240, maxReasonChars: 500 });
});
