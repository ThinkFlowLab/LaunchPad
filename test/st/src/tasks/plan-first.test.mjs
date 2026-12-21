// test-set: plan-first-st integration checks for plan-first risk, decisions and timeout
// ST for #49 S4: plan-first checkpoint across project mode, deterministic risk thresholds, confirm/adjust/cancel
// decisions before code, permissions/visibility and the 30-minute timeout parking as needs_decision.
import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import {
  PLAN_FIRST_CONFIRM_CODE, PLAN_FIRST_TIMEOUT_CODE, PLAN_FIRST_TIMEOUT_MS,
  assessPlanFirstPlan, planFirstGateRequired, planFirstModeFromPolicy, planFirstPrompt,
  readPlanFirstState, sweepPlanFirstTimeouts,
} from '../../../../dist/tasks/plan-first.js';
import { setDeliveryGates } from '../../../../dist/tasks/grants.js';
import { resumeCoordinatedTasks } from '../../../../dist/tasks/coordination.js';

const plan = (over = {}) => ({
  understanding: 'Implement the plan-first checkpoint.',
  files: ['src/tasks/plan-first.ts'],
  estimated_changed_lines: 80,
  verification: ['npm test -- test/ut/src/tasks/plan-first.test.mjs'],
  assumptions: [],
  uncertainties: [],
  risk_types: [],
  ...over,
});
const planRecord = (over = {}) => {
  const p = over.plan ?? plan();
  const now = new Date();
  return {
    plan: p,
    assessment: { high_risk: true, changed_files: p.files.length, estimated_changed_lines: p.estimated_changed_lines, reasons: ['changed_lines:80>=300'], files: p.files, risk_types: [] },
    mode: 'confirm', accepted: false, requires_confirmation: true,
    created_at: now.toISOString(), timeout_at: new Date(now.getTime() + PLAN_FIRST_TIMEOUT_MS).toISOString(),
    ...over,
  };
};

async function seedTask(sql, id, over = {}) {
  await sql`INSERT INTO tasks(id,repository_id,kind,status,summary,phase,error_code,attempt,created_at,updated_at)
    VALUES(${id},'101','development.issue',${over.status ?? 'waiting_coordination'},'Plan-first checkpoint test','model',
      ${over.error_code ?? PLAN_FIRST_CONFIRM_CODE},0,'2026-12-18T08:00:00Z',${over.updated_at ?? new Date().toISOString()})`;
}
async function seedPlan(sql, id, record) {
  await sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor)
    VALUES(${id},'plan_first_plan',${JSON.stringify(record)},${new Date().toISOString()},'run-1','role:manager')`;
  await sql`UPDATE tasks SET status='waiting_coordination',error_code=${PLAN_FIRST_CONFIRM_CODE},claim_token=NULL,updated_at=${new Date().toISOString()} WHERE id=${id}`;
}

test('plan-first project mode defaults to transparent, persists confirm with audit, and deterministic thresholds fail closed', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  const sql = h.store.pg.sql;

  assert.equal(planFirstModeFromPolicy(undefined), 'transparent');
  await assert.rejects(() => setDeliveryGates(h.store, '101', { plan_first_mode: 'auto' }, 'operator'),
    error => error.status === 400 && error.code === 'invalid_delivery_gates');
  await setDeliveryGates(h.store, '101', { pull_request_qa: true, plan_first_mode: 'confirm' }, 'operator');
  let [row] = await sql`SELECT delivery_gates FROM policies WHERE repository_id='101'`;
  assert.deepEqual(JSON.parse(String(row.delivery_gates)), { pull_request_qa: true, plan_first_mode: 'confirm' });
  await setDeliveryGates(h.store, '101', { pull_request_qa: false }, 'operator');
  [row] = await sql`SELECT delivery_gates FROM policies WHERE repository_id='101'`;
  assert.deepEqual(JSON.parse(String(row.delivery_gates)), { pull_request_qa: false, plan_first_mode: 'confirm' }, 'unrelated gate updates preserve plan-first mode');
  await setDeliveryGates(h.store, '101', { plan_first_mode: 'transparent' }, 'operator');
  [row] = await sql`SELECT delivery_gates FROM policies WHERE repository_id='101'`;
  assert.deepEqual(JSON.parse(String(row.delivery_gates)), { pull_request_qa: false, plan_first_mode: 'transparent' });
  await h.store.auditWritten();
  const audits = await sql`SELECT resource_id FROM audit WHERE action='policy.delivery_gates' AND repository_id='101'`;
  assert.ok(audits.some(item => String(item.resource_id).includes('plan_first_mode: transparent -> confirm')));
  assert.ok(audits.some(item => String(item.resource_id).includes('plan_first_mode: confirm -> transparent')));
  // The console policy API accepts a delivery_gates patch with only plan_first_mode and echoes the saved value.
  const patchOnly = await admin('/api/repositories/101/policy', 'PATCH', { delivery_gates: { plan_first_mode: 'confirm' } });
  assert.equal(patchOnly.status, 200);
  const policyView = await admin('/api/repositories/101/policy');
  assert.deepEqual(policyView.value.policy.delivery_gates, {
    pull_request_qa: false,
    plan_first_mode: 'confirm',
    review_check_blocking_conclusion: 'failure',
    review_check_fail_closed: true,
    review_request_changes_on_veto: false,
  });

  const saved = await admin('/api/repositories/101/approval-policy', 'PUT', {
    document: {
      background: 'Test project', invariants: [], human_decision_triggers: [],
      risk_types: [
        { id: 'small', name: 'Small', description: 'Low risk change.', required_approvals: 1, required_signals: ['ci_green'], auto_enqueue_when_green: true, ai_approval_allowed: true },
        { id: 'schema', name: 'Schema', description: 'Schema migration.', required_approvals: 2, required_signals: ['ci_green'], auto_enqueue_when_green: false },
      ],
    },
    change_note: 'plan-first risk fixtures',
  });
  assert.equal(saved.status, 200);

  const low = await assessPlanFirstPlan(h.store, '101', plan({ files: Array.from({ length: 9 }, (_, i) => `src/mod-${i}.ts`), estimated_changed_lines: 299, risk_types: ['small'] }));
  assert.equal(low.high_risk, false, JSON.stringify(low.reasons));
  assert.deepEqual(low.reasons, []);
  assert.equal(low.changed_files, 9);

  const manyFiles = await assessPlanFirstPlan(h.store, '101', plan({ files: Array.from({ length: 10 }, (_, i) => `src/mod-${i}.ts`) }));
  assert.equal(manyFiles.high_risk, true);
  assert.ok(manyFiles.reasons.includes('changed_files:10>=10'));
  const manyLines = await assessPlanFirstPlan(h.store, '101', plan({ estimated_changed_lines: 300 }));
  assert.ok(manyLines.reasons.includes('changed_lines:300>=300'));
  const workflow = await assessPlanFirstPlan(h.store, '101', plan({ files: ['.github/workflows/ci.yml'] }));
  assert.ok(workflow.reasons.some(reason => reason.startsWith('protected_path:platform:workflow_change')));
  assert.ok(workflow.reasons.includes('sensitive_path:.github/workflows/ci.yml'));
  const approvalConfig = await assessPlanFirstPlan(h.store, '101', plan({ files: ['.launchpad/approval-policy.json'] }));
  assert.ok(approvalConfig.reasons.some(reason => reason.startsWith('protected_path:platform:policy_config')));
  const sensitive = await assessPlanFirstPlan(h.store, '101', plan({ files: ['src/approval/desk.ts', '.env'] }));
  assert.ok(sensitive.reasons.includes('sensitive_path:src/approval/desk.ts'));
  assert.ok(sensitive.reasons.includes('sensitive_path:.env'));
  const highType = await assessPlanFirstPlan(h.store, '101', plan({ risk_types: ['schema'] }));
  assert.equal(highType.high_risk, true);
  assert.ok(highType.reasons.includes('high_risk_approval_type:schema'));
  assert.deepEqual(highType.risk_types, ['schema']);
  const unknownType = await assessPlanFirstPlan(h.store, '101', plan({ risk_types: ['not-in-policy'] }));
  assert.equal(unknownType.high_risk, true);
  assert.ok(unknownType.reasons.includes('unknown_risk_type:not-in-policy'));
});

test('plan-first confirm/adjust/cancel stay behind the gate, are project-scoped, and timeout parks as needs_decision', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');
  const sql = h.store.pg.sql;
  await seedTask(sql, 't-49');
  await seedPlan(sql, 't-49', planRecord());

  const adminPassword = testPassword();
  assert.equal((await admin('/api/users', 'POST', { username: 'pf101admin', password: adminPassword, role: 'project_admin', repository_ids: ['101'] })).status, 201);
  const pAdmin = h.client();
  assert.equal((await pAdmin('/api/auth/login', 'POST', { username: 'pf101admin', password: adminPassword })).status, 200);
  const outsiderPassword = testPassword();
  assert.equal((await admin('/api/users', 'POST', { username: 'pf202admin', password: outsiderPassword, role: 'project_admin', repository_ids: ['202'] })).status, 201);
  const outsider = h.client();
  assert.equal((await outsider('/api/auth/login', 'POST', { username: 'pf202admin', password: outsiderPassword })).status, 200);
  await setDeliveryGates(h.store, '101', { pull_request_qa: true, plan_first_mode: 'confirm' }, 'operator');

  let state = await readPlanFirstState(h.store, 't-49');
  assert.equal(state.mode, 'confirm');
  assert.equal(state.needs_confirmation, true);
  assert.equal(state.accepted, false);
  assert.equal(planFirstGateRequired(true, state.mode, state), true, 'write gate stays closed before a decision');
  assert.match(planFirstPrompt(state.mode, state), /confirm\/adjust\/cancel/);

  const progress = await pAdmin('/api/tasks/t-49/progress');
  assert.equal(progress.status, 200);
  assert.equal(progress.value.plan_first.mode, 'confirm');
  assert.equal(progress.value.plan_first.status, 'awaiting_confirmation');
  assert.deepEqual(progress.value.plan_first.plan.files, ['src/tasks/plan-first.ts']);
  assert.equal(progress.value.plan_first.assessment.high_risk, true);
  assert.ok(progress.value.plan_first.timeout_at);

  // Visibility and input validation: anonymous and other projects cannot decide; bad payloads do not move the task.
  assert.equal((await h.client()('/api/tasks/t-49/plan-first', 'POST', { action: 'confirm' })).status, 401);
  const outsiderTask = await outsider('/api/tasks/t-49/plan-first', 'POST', { action: 'confirm' });
  assert.equal(outsiderTask.status, 403, 'a project admin outside the task project cannot decide');
  assert.equal((await pAdmin('/api/tasks/t-49/plan-first', 'POST', { action: 'adjust' })).status, 400);
  assert.equal((await pAdmin('/api/tasks/t-49/plan-first', 'POST', { action: 'approve' })).status, 400);
  assert.equal((await pAdmin('/api/tasks/t-49/plan-first', 'POST', { action: 'confirm', instruction: 'extra' })).value.error, 'plan_first_instruction_unexpected');
  assert.equal((await sql`SELECT status,error_code FROM tasks WHERE id='t-49'`)[0].status, 'waiting_coordination');

  // Adjust requeues for a revised plan but keeps the gate closed until the replacement plan is confirmed.
  const adjusted = await pAdmin('/api/tasks/t-49/plan-first', 'POST', { action: 'adjust', instruction: 'Keep the public API unchanged.' });
  assert.equal(adjusted.status, 201);
  assert.equal(adjusted.value.status, 'queued');
  let [task] = await sql`SELECT status,error_code,attempt FROM tasks WHERE id='t-49'`;
  assert.equal(task.status, 'queued');
  assert.equal(task.error_code, null);
  assert.ok(Number(task.attempt) >= 1, 'requeue advances attempt');
  state = await readPlanFirstState(h.store, 't-49');
  assert.equal(state.accepted, false);
  assert.equal(state.adjustment, 'Keep the public API unchanged.');
  assert.equal(planFirstGateRequired(true, state.mode, state), true);
  const adjustedProgress = await pAdmin('/api/tasks/t-49/progress');
  assert.equal(adjustedProgress.value.plan_first.status, 'adjustment_requested');
  assert.match(planFirstPrompt(state.mode, state), /Keep the public API unchanged\./);
  // A second decision against a task that is no longer parked is refused instead of bypassing the checkpoint.
  assert.equal((await pAdmin('/api/tasks/t-49/plan-first', 'POST', { action: 'confirm' })).status, 409);

  // Confirm accepts the revised high-risk plan and opens the write gate.
  await seedPlan(sql, 't-49', planRecord({ plan: plan({ understanding: 'Revised plan incorporating the adjustment.' }) }));
  const confirmed = await pAdmin('/api/tasks/t-49/plan-first', 'POST', { action: 'confirm' });
  assert.equal(confirmed.status, 201);
  assert.equal(confirmed.value.status, 'queued');
  state = await readPlanFirstState(h.store, 't-49');
  assert.equal(state.accepted, true);
  assert.equal(state.needs_confirmation, false);
  assert.equal(planFirstGateRequired(true, state.mode, state), false);
  assert.equal((await pAdmin('/api/tasks/t-49/progress')).value.plan_first.status, 'accepted');
  [task] = await sql`SELECT status FROM tasks WHERE id='t-49'`;
  assert.equal(task.status, 'queued');

  // Timeout: a parked plan older than 30 minutes becomes needs_decision, never auto-confirmed or auto-queued.
  await seedPlan(sql, 't-49', planRecord());
  await sql`UPDATE tasks SET updated_at=${new Date(Date.now() - PLAN_FIRST_TIMEOUT_MS - 60_000).toISOString()} WHERE id='t-49'`;
  await sweepPlanFirstTimeouts(h.store, () => false);
  [task] = await sql`SELECT status,error_code,next_run_at FROM tasks WHERE id='t-49'`;
  assert.equal(task.status, 'needs_help');
  assert.equal(task.error_code, PLAN_FIRST_TIMEOUT_CODE);
  assert.equal(Number(task.next_run_at), 0);
  state = await readPlanFirstState(h.store, 't-49');
  assert.equal(state.timed_out, true);
  assert.equal(state.accepted, false);
  assert.equal(state.needs_confirmation, false);
  assert.equal(planFirstGateRequired(true, state.mode, state), true);
  const timeoutHistory = await sql`SELECT data FROM task_history WHERE task_id='t-49' AND type='plan_first_timeout'`;
  assert.ok(timeoutHistory.length >= 1);
  for (const row of timeoutHistory) assert.equal(JSON.parse(String(row.data)).timeout_ms, PLAN_FIRST_TIMEOUT_MS);
  const timedOutProgress = await pAdmin('/api/tasks/t-49/progress');
  assert.equal(timedOutProgress.value.plan_first.status, 'needs_decision');
  // The coordination sweeper must not wake a needs_help task or bypass the human decision.
  await resumeCoordinatedTasks(h.store, () => false);
  [task] = await sql`SELECT status,error_code FROM tasks WHERE id='t-49'`;
  assert.equal(task.status, 'needs_help');
  assert.equal(task.error_code, PLAN_FIRST_TIMEOUT_CODE);
  // A human can still confirm after the timeout; only that explicit decision requeues the task.
  const afterTimeout = await pAdmin('/api/tasks/t-49/plan-first', 'POST', { action: 'confirm' });
  assert.equal(afterTimeout.status, 201);
  assert.equal(afterTimeout.value.status, 'queued');
  assert.equal((await readPlanFirstState(h.store, 't-49')).accepted, true);

  // Cancel stops the task and leaves the plan unaccepted.
  await seedPlan(sql, 't-49', planRecord());
  const cancelled = await pAdmin('/api/tasks/t-49/plan-first', 'POST', { action: 'cancel' });
  assert.equal(cancelled.status, 201);
  assert.equal(cancelled.value.status, 'cancelled');
  [task] = await sql`SELECT status,error_code FROM tasks WHERE id='t-49'`;
  assert.equal(task.status, 'cancelled');
  assert.equal(task.error_code, 'plan_first_cancelled');
  state = await readPlanFirstState(h.store, 't-49');
  assert.equal(state.accepted, false);
  assert.equal(planFirstGateRequired(true, state.mode, state), true);
  assert.equal((await pAdmin('/api/tasks/t-49/progress')).value.plan_first.status, 'cancelled');
  await sweepPlanFirstTimeouts(h.store, () => false);
  assert.equal((await sql`SELECT status FROM tasks WHERE id='t-49'`)[0].status, 'cancelled');
});
