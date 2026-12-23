import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { oldSql } from '../../../../dist/db/old-sql.js';

const DAY = 86_400_000;

function assertNoExpectedKey(value, path = '$') {
  if (value === null || value === undefined || typeof value !== 'object') return;
  if (Array.isArray(value)) { value.forEach((item, index) => assertNoExpectedKey(item, `${path}[${index}]`)); return; }
  for (const key of Object.keys(value)) {
    assert.notEqual(key, 'expected', `private expected field leaked at ${path}.${key}`);
    assertNoExpectedKey(value[key], `${path}.${key}`);
  }
}

const risk = (overrides = {}) => ({
  id: 'routine',
  name: 'Routine change',
  description: 'Small low-risk change with tests.',
  required_approvals: 0,
  required_signals: ['ci_green'],
  auto_enqueue_when_green: true,
  ...overrides,
});

test('approval tightening S2: shadow inspection, promotion gate, override, alert event, escape queue/confirm, isolation and audits', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '201');
  await repository(admin, acc.id, '202');
  const db = oldSql(h.store.pg);

  const pAdminPassword = testPassword();
  assert.equal((await admin('/api/users', 'POST', {
    username: 'tight201admin', password: pAdminPassword, role: 'project_admin', repository_ids: ['201'],
  })).status, 201);
  const pAdmin = h.client();
  assert.equal((await pAdmin('/api/auth/login', 'POST', { username: 'tight201admin', password: pAdminPassword })).status, 200);
  const outsiderPassword = testPassword();
  assert.equal((await admin('/api/users', 'POST', {
    username: 'tight202admin', password: outsiderPassword, role: 'project_admin', repository_ids: ['202'],
  })).status, 201);
  const outsider = h.client();
  assert.equal((await outsider('/api/auth/login', 'POST', { username: 'tight202admin', password: outsiderPassword })).status, 200);

  // Anonymous and cross-project access are rejected.
  assert.equal((await h.client()('/api/repositories/201/approval-tightening')).status, 401);
  assert.equal((await outsider('/api/repositories/201/approval-tightening')).status, 403);
  assert.equal((await outsider('/api/repositories/201/approval-tightening/inspect', 'POST', {})).status, 403);

  // Save an enforced base policy; the tightening overlay must never rewrite its revisions.
  const put = await pAdmin('/api/repositories/201/approval-policy', 'PUT', {
    document: { mode: 'enforced', background: '', risk_types: [risk()], invariants: [], human_decision_triggers: [] },
    change_note: 'base policy',
  });
  assert.equal(put.status, 200);
  const baseRevision = put.value.active_revision;
  assert.equal(baseRevision, 1);

  const nowMs = Date.now();
  const daysAgo = (d) => new Date(nowMs - d * DAY).toISOString();
  const insertPr = async (prNumber, mergedDaysAgo, { requiredHumans = 0, humanApprovals = 0, riskTypes = ['routine'], tier = 'zero' } = {}) => {
    await db.run(
      `INSERT INTO pr_lifecycle_metrics(
         repository_id, pr_number, title, state, target_is_default_branch, is_draft, is_bot_pr, author_login,
         base_ref, head_ref, head_sha, merge_commit_sha, mergeable_state, created_at, merged_at, updated_at,
         human_approvals_count, policy_required_humans, policy_risk_types, approval_policy_mode, human_participants_tier,
         latest_ai_review_verdict)
       VALUES(?, ?, ?, 'merged', 1, 0, 0, 'author', 'main', ?, ?, ?, 'clean', ?, ?, ?, ?, ?, ?, 'enforced', ?, 'clean')`,
      '201', prNumber, `feat: pr ${prNumber}`, `feat/${prNumber}`, `sha${prNumber}`, `merge${prNumber}`,
      daysAgo(mergedDaysAgo + 1), daysAgo(mergedDaysAgo), daysAgo(mergedDaysAgo),
      humanApprovals, requiredHumans, JSON.stringify(riskTypes), tier,
    );
  };
  const addEscape = async (prNumber, daysAgoValue, kind = 'revert', confidence = 'manual_confirmed') => {
    await db.run(
      `INSERT INTO pr_outcome_attributions(id, repository_id, target_pr_number, outcome_kind, evidence_type, evidence_ref,
         confidence, reason, detected_at) VALUES(?, '201', ?, ?, 'manual', ?, ?, 'confirmed fault', ?)`,
      `attr-${prNumber}-${kind}-${confidence}`, prNumber, kind, `ev:${prNumber}:${kind}`, confidence, daysAgo(daysAgoValue),
    );
  };

  // Window (last 14d): 10 low-human routine PRs, 2 confirmed escapes.
  for (let i = 1; i <= 10; i++) await insertPr(100 + i, 2);
  await addEscape(101, 1, 'revert');
  await addEscape(102, 1, 'fix_forward');
  // Full-review escape PR (1 required human, 1 approval) must be excluded from the denominator and the escape queue.
  await insertPr(150, 2, { requiredHumans: 1, humanApprovals: 1, tier: 'one' });
  await addEscape(150, 1, 'revert');
  // Preceding 56d baseline: 20 low-human PRs, 0 escapes (baseline rate 0 -> threshold is the 5% floor).
  for (let i = 1; i <= 20; i++) await insertPr(200 + i, 20);
  // Inferred/dismissed attributions on window PRs are not confirmed escapes.
  await addEscape(109, 1, 'revert', 'inferred');

  const modelRequestsBefore = Number((await db.get('SELECT count(*) AS n FROM model_requests')).n);

  // First inspection: shadow only, tightens one ladder step, emits audit + schedule event, queues 2 escapes.
  const inspected = await admin('/api/repositories/201/approval-tightening/inspect', 'POST', {});
  assert.equal(inspected.status, 201);
  const routine = inspected.value.risk_types.find(item => item.risk_type_id === 'routine');
  assert.ok(routine, 'routine risk type inspected');
  assert.equal(routine.mode, 'shadow');
  assert.equal(routine.triggered, true);
  assert.deepEqual([...routine.trigger_reasons].sort(), ['escape_events_at_least_2', 'escape_rate_above_threshold']);
  assert.equal(routine.action, 'tightened');
  assert.equal(routine.overlay.min_required_approvals, 1);
  assert.ok(routine.overlay.required_signals.includes('ai_review_clean'));
  assert.ok(routine.overlay.required_signals.includes('security_clean'));
  assert.equal(routine.overlay.manual_merge, false);
  assert.equal(inspected.value.queued_escapes, 2);

  const observation = await db.get('SELECT * FROM approval_tightening_observations WHERE repository_id=? AND risk_type_id=?', '201', 'routine');
  assert.equal(Number(observation.window_merged), 10);
  assert.equal(Number(observation.window_escapes), 2);
  assert.equal(Number(observation.baseline_merged), 20);
  assert.equal(Number(observation.baseline_escapes), 0);
  assert.equal(Number(observation.triggered), 1);

  await h.store.auditWritten();
  const auditActions = (await h.store.pg.sql`SELECT action, resource_id FROM audit WHERE repository_id='201' ORDER BY action`).map(row => String(row.action));
  assert.ok(auditActions.includes('approval.tightening.tightened'));
  assert.equal(auditActions.filter(action => action === 'approval.escape_candidate.queued').length, 2);
  const events = await h.store.pg.sql`SELECT event_type AS type, project_id, incident, payload FROM channel_event_feed WHERE project_id='201' AND event_type='approval.tightened'`;
  assert.equal(events.length, 1);
  const payload = JSON.parse(String(events[0].payload));
  assert.equal(payload.risk_type_id, 'routine');
  assert.equal(payload.action, 'tightened');
  assert.equal(payload.mode, 'shadow');

  // Shadow overlay is not enforced yet: with only ci_green the base policy still auto-enqueues.
  const shadowEval = await pAdmin('/api/repositories/201/approval-policy/evaluate', 'POST', {
    matched_risk_type_ids: ['routine'], signals: ['ci_green'], approvals: [],
  });
  assert.equal(shadowEval.status, 201);
  assert.equal(shadowEval.value.required_approvals, 0);
  assert.equal(shadowEval.value.auto_enqueue_allowed, true);
  assert.deepEqual(shadowEval.value.enforced_risk_types, []);

  // Promotion too early is refused by the gate (shadow window + matched PRs).
  const early = await pAdmin('/api/repositories/201/approval-tightening/routine/promote', 'POST', {});
  assert.equal(early.status, 409);
  assert.equal(early.value.error, 'approval_tightening_promotion_gate');
  assert.ok(early.value.detail.reasons.includes('shadow_window_too_short'));
  assert.ok(early.value.detail.reasons.includes('matched_prs_too_few'));

  // Move the shadow start back 15 days so the gate sees 14 days and the 10 matched low-human PRs.
  await db.run('UPDATE approval_tightening_state SET shadow_since=? WHERE repository_id=? AND risk_type_id=?', daysAgo(15), '201', 'routine');
  const promoted = await pAdmin('/api/repositories/201/approval-tightening/routine/promote', 'POST', { reason: 'shadow evidence reviewed' });
  assert.equal(promoted.status, 201);
  assert.equal(promoted.value.state.mode, 'enforced');
  assert.equal(promoted.value.state.matched_prs, 10);
  assert.equal(promoted.value.state.overlay.min_required_approvals, 1);

  // Base policy revision untouched; enforcement comes from the separate overlay table.
  const activePolicy = await pAdmin('/api/repositories/201/approval-policy');
  assert.equal(activePolicy.value.active_revision, baseRevision);
  assert.equal(activePolicy.value.policy.risk_types[0].required_approvals, 0);

  // Enforced overlay applies to evaluation: needs 1 human approval + ai_review_clean + security_clean.
  const enforcedEval = await pAdmin('/api/repositories/201/approval-policy/evaluate', 'POST', {
    matched_risk_type_ids: ['routine'], signals: ['ci_green'], approvals: [],
  });
  assert.equal(enforcedEval.status, 201);
  assert.equal(enforcedEval.value.required_approvals, 1);
  assert.equal(enforcedEval.value.auto_enqueue_allowed, false);
  assert.deepEqual(enforcedEval.value.enforced_risk_types, ['routine']);
  assert.ok(enforcedEval.value.missing_signals.includes('ai_review_clean'));
  assert.ok(enforcedEval.value.missing_signals.includes('security_clean'));
  const satisfied = await pAdmin('/api/repositories/201/approval-policy/evaluate', 'POST', {
    matched_risk_type_ids: ['routine'],
    signals: ['ci_green', 'ai_review_clean', 'security_clean'],
    approvals: [{ login: 'maint', kind: 'human', is_maintainer: true, state: 'approved' }],
  });
  assert.equal(satisfied.value.approval_satisfied, true);
  assert.equal(satisfied.value.auto_enqueue_allowed, true);

  // Escape queue: list, confirm one (creates outcome_escape task, zero expected leakage), dismiss the other.
  const overview = await pAdmin('/api/repositories/201/approval-tightening');
  assert.equal(overview.status, 200);
  const pending = overview.value.escape_candidates.filter(c => c.status === 'pending');
  assert.equal(pending.length, 2);
  assert.deepEqual(pending.map(c => c.pr_number).sort(), [101, 102]);
  assert.equal(overview.value.risk_types.length, 1);
  assert.equal(overview.value.risk_types[0].mode, 'enforced');

  assert.equal((await outsider(`/api/repositories/201/approval-tightening/escapes/${pending[0].id}/confirm`, 'POST', {})).status, 403);
  const confirmed = await pAdmin(`/api/repositories/201/approval-tightening/escapes/${pending[0].id}/confirm`, 'POST', { reason: 'confirmed long-term regression' });
  assert.equal(confirmed.status, 201);
  assert.equal(confirmed.value.candidate.status, 'confirmed');
  assert.equal(confirmed.value.task.source, 'outcome_escape');
  assert.equal(confirmed.value.task.split, 'test');
  assertNoExpectedKey(confirmed.value);
  const taskRow = await db.get('SELECT source, split, expected, set_id FROM eval_tasks WHERE id=?', confirmed.value.task.id);
  assert.equal(taskRow.source, 'outcome_escape');
  assert.equal(taskRow.split, 'test');
  const expected = typeof taskRow.expected === 'string' ? JSON.parse(taskRow.expected) : taskRow.expected;
  assert.equal(expected.ground_truth, 'fault');
  assert.equal(expected.checks[0].value.equals, 'must_fix');
  assert.equal(confirmed.value.set_id, String(taskRow.set_id));
  assert.equal((await pAdmin(`/api/repositories/201/approval-tightening/escapes/${pending[0].id}/confirm`, 'POST', {})).status, 409);

  const dismissed = await pAdmin(`/api/repositories/201/approval-tightening/escapes/${pending[1].id}/dismiss`, 'POST', { reason: 'not a defect' });
  assert.equal(dismissed.status, 201);
  assert.equal(dismissed.value.candidate.status, 'dismissed');

  // Manual override requires a reason, resets the overlay, returns to shadow, audits, and blocks future promotion.
  assert.equal((await pAdmin('/api/repositories/201/approval-tightening/routine/override', 'POST', {})).status, 400);
  const overridden = await pAdmin('/api/repositories/201/approval-tightening/routine/override', 'POST', { reason: 'false tightening during release freeze' });
  assert.equal(overridden.status, 201);
  assert.equal(overridden.value.state.mode, 'shadow');
  assert.equal(overridden.value.state.overlay, null);
  assert.equal(overridden.value.state.false_tightening_events, 1);
  const resetEval = await pAdmin('/api/repositories/201/approval-policy/evaluate', 'POST', {
    matched_risk_type_ids: ['routine'], signals: ['ci_green'], approvals: [],
  });
  assert.equal(resetEval.value.auto_enqueue_allowed, true);
  assert.deepEqual(resetEval.value.enforced_risk_types, []);
  await h.store.auditWritten();
  const afterActions = (await h.store.pg.sql`SELECT action FROM audit WHERE repository_id='201'`).map(row => String(row.action));
  for (const action of ['approval.tightening.promoted', 'approval.tightening.overridden', 'approval.escape_candidate.confirmed', 'approval.escape_candidate.dismissed']) {
    assert.ok(afterActions.includes(action), `missing audit ${action}`);
  }
  const blockedAgain = await pAdmin('/api/repositories/201/approval-tightening/routine/promote', 'POST', {});
  assert.equal(blockedAgain.status, 409);
  assert.ok(blockedAgain.value.detail.reasons.includes('false_tightening_events_present'));

  // Optional tracked-repo comment target config (default off; invalid values rejected).
  assert.equal((await pAdmin('/api/repositories/201/approval-tightening/config/tracked-comment', 'PUT', { tracked_comment_issue: 0 })).status, 400);
  assert.equal((await pAdmin('/api/repositories/201/approval-tightening/config/tracked-comment', 'PUT', { tracked_comment_issue: 7 })).status, 200);
  const configured = await pAdmin('/api/repositories/201/approval-tightening');
  assert.equal(configured.value.alert_settings.tracked_comment_issue, 7);

  // Nightly regression red twice consecutively escalates the ladder across inspections to manual merge (repo 202).
  const put202 = await outsider('/api/repositories/202/approval-policy', 'PUT', {
    document: { mode: 'enforced', background: '', risk_types: [risk()], invariants: [], human_decision_triggers: [] },
    change_note: 'base policy 202',
  });
  assert.equal(put202.status, 200);
  await db.run(
    `INSERT INTO repository_nightly_health(repository_id, workflow_path, workflow_name, is_primary, enabled, consecutive_failures, updated_at)
     VALUES('202', '.github/workflows/nightly.yml', 'Nightly', 1, 1, 2, ?)`,
    new Date(nowMs).toISOString(),
  );
  const run202 = async () => {
    const res = await outsider('/api/repositories/202/approval-tightening/inspect', 'POST', {});
    assert.equal(res.status, 201);
    return res.value.risk_types.find(item => item.risk_type_id === 'routine');
  };
  const n1 = await run202();
  assert.deepEqual(n1.trigger_reasons, ['nightly_regression_red_2x']);
  assert.equal(n1.action, 'tightened');
  assert.equal(n1.overlay.min_required_approvals, 1);
  const n2 = await run202();
  assert.equal(n2.action, 'tightened');
  assert.equal(n2.overlay.min_required_approvals, 2);
  const n3 = await run202();
  assert.equal(n3.action, 'manual_merge');
  assert.equal(n3.overlay.manual_merge, true);
  const n4 = await run202();
  assert.equal(n4.action, 'none');

  // No model requests were written by inspection, promotion, override or escape confirmation.
  assert.equal(Number((await db.get('SELECT count(*) AS n FROM model_requests')).n), modelRequestsBefore);
});
