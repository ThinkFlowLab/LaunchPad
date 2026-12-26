import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { runRole } from '../../../../dist/roles/run.js';
import { admitRun, allocateLease, appendRunEvent, buildRunContext, contractRevision, recordCheckpoint, sourceRef as runSourceRef, UnsupportedCapabilityError, updateRun } from '../../../../dist/roles/role-run.js';
import { registerRoleHarness, roleHarness } from '../../../../dist/roles/harness.js';
import { resolveRole } from '../../../../dist/roles/definition.js';
import { beginRun, endRun } from '../../../../dist/tasks/trace.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { isAttemptFailure } from '../../../../dist/agent/failures.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

// #283 (part of #228, slice 2/2): a per-role limit is an admission gate, not a display number. Every test here runs the
// real role-run path; the harness blocks inside the run so more than one run is genuinely running at once.

const tool = name => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: true } } });
const gates = [];
// Once a test has ended, its runs no longer block: a failed test must not leave runs waiting that nothing will release.
let released = false;
const blocked = () => released ? Promise.resolve() : new Promise(resolve => gates.push(resolve));
registerRoleHarness({ id: 'capacity-fixture', version: '1', session: 'task_records', events: 'run_events', kinds: ['writer', 'observer'],
  capabilities: { cancel: 'protocol_then_kill', version_binding: true, output_validation: true, raw_evidence: 'control_plane_tools', fresh_context: true } },
spec => async () => { await blocked(); return spec.finish.validate({ summary: 'ok' }); });

/** One project with `count` runnable tasks, a project model, and the default role configuration. */
async function fixture(t, { count = 3, project = 'r', name = 'fixture/project' } = {}) {
  const s = await openStore(':memory:', randomBytes(32));
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(s, 'INSERT INTO repositories VALUES(?,?,?,?)', project, name, 'o', 'a');
  const records = new TaskRecords(s), tasks = [];
  for (let i = 1; i <= count; i++) {
    const id = project + '-t' + i;
    await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation) VALUES(?,?,'task.request','running','implement fixture','{}',1,1)", id, project);
    await records.contract(id, { goal: 'implement fixture', scope: ['fixture'], criteria: ['Actual result'], endpoint: 'artifact' });
    tasks.push(copyGet(s, 'SELECT * FROM tasks WHERE id=?', id));
  }
  await seed(s, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', project, 'http://127.0.0.1:9/v1', 'fixture', s.secrets.seal({ value: 'fixture-model-key-283' }, 'model:m'), 'now');
  await seed(s, 'INSERT INTO policies(repository_id,model_id,enabled,development_enabled) VALUES(?,?,1,1)', project, 'm');
  released = false;
  t.after(() => { released = true; while (gates.length) gates.shift()(); s.close(); });
  const spec = task => ({ store: s, task, redactor: new Redactor(), guard: async () => {}, system: 'Task execution', prompt: '{}', tools: [tool('read_task_record'), tool('finish')], finish: { name: 'finish', validate: v => v }, maxTurns: 8 });
  const limit = (limits, id = project) => seed(s, 'UPDATE policies SET role_concurrency=? WHERE repository_id=?', JSON.stringify(limits), id);
  const running = (role, id = project) => Number(copyGet(s, "SELECT count(*) n FROM task_runs r JOIN tasks t ON t.id=r.task_id WHERE t.repository_id=? AND r.role=? AND r.status='running'", id, role).n);
  const settle = () => { while (gates.length) gates.shift()(); };
  // A run's row reads running a few awaits before the run reaches the harness; settle() only releases the runs that have,
  // so this waits until every running run holds its gate.
  const reached = () => gates.length >= Number(copyGet(s, "SELECT count(*) n FROM task_runs WHERE status='running'").n);
  const waitRunning = async (role, n) => {
    for (const until = Date.now() + 20_000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 5))) if (running(role) >= n && reached()) return;
    throw new Error(`no ${n} running ${role} runs`);
  };
  return { s, records, spec, tasks, limit, running, settle, waitRunning };
}

const outcome = run => run.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
/** The run's refusal, or a `timeout` marker when this build admitted it and it is still running. */
const refusal = async (run, ms = 10_000) => await Promise.race([outcome(run), new Promise(resolve => setTimeout(() => resolve({ timeout: true }), ms))]);

test('角色上限是准入闸门：第 3 个并发运行排队重试，运行行与尝试次数都不增加', async t => {
  const f = await fixture(t, { count: 3 });
  await f.limit({ dev: 2 });
  const first = runRole(f.spec(f.tasks[0]), 'dev', 'assign-a', 'capacity-fixture');
  const second = runRole(f.spec(f.tasks[1]), 'dev', 'assign-b', 'capacity-fixture');
  await f.waitRunning('dev', 2);
  // Nothing starts the third run: the refusal comes from admission, before any task_runs row or model request.
  const third = runRole(f.spec(f.tasks[2]), 'dev', 'assign-c', 'capacity-fixture');
  const refused = await refusal(third);
  assert.equal(refused.timeout, undefined, 'a third run was admitted instead of waiting for a free slot');
  assert.equal(refused.error.code, 'role_capacity');
  assert.equal(refused.error.state, 'retry_wait');
  assert.equal(f.running('dev'), 2);
  assert.equal(Number(copyGet(f.s, 'SELECT count(*) n FROM task_runs WHERE task_id=?', f.tasks[2].id).n), 0);
  assert.equal(copyGet(f.s, 'SELECT attempt FROM tasks WHERE id=?', f.tasks[2].id).attempt, 1);
  // A capacity wait is not an attempt failure: it must not consume the retry burst either.
  assert.equal(isAttemptFailure('role_capacity', 'retry_wait'), false);
  const admission = JSON.parse(copyGet(f.s, "SELECT data FROM task_history WHERE type='role_run_admission' ORDER BY id DESC LIMIT 1").data);
  assert.deepEqual(admission.capacity, { limit: 2, running: 2 });
  // Releasing a slot admits the queued task; the runs that did start still collect their own results.
  f.settle();
  await Promise.all([first, second]);
  assert.equal(f.running('dev'), 0);
  const again = runRole(f.spec(f.tasks[2]), 'dev', 'assign-c', 'capacity-fixture');
  await f.waitRunning('dev', 1);
  f.settle();
  assert.equal((await again).result.summary, 'ok');
});

test('并发提交同一角色不会超过上限（事务内重计数）', async t => {
  const f = await fixture(t, { count: 5 });
  await f.limit({ dev: 2 });
  // Every submission is recorded as it settles; the admitted runs stay blocked, so nothing awaits them here.
  const results = [];
  const runs = f.tasks.map((task, index) => runRole(f.spec(task), 'dev', 'assign-' + index, 'capacity-fixture')
    .then(value => { results.push({ ok: true }); return value; }, error => { results.push({ ok: false, code: error.code }); return null; }));
  await f.waitRunning('dev', 2);
  for (const until = Date.now() + 20_000; Date.now() < until && results.filter(result => !result.ok).length < 3;) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.running('dev'), 2, 'never more running runs than the limit');
  const refused = results.filter(result => !result.ok);
  assert.equal(refused.length, 3, JSON.stringify(results));
  for (const result of refused) assert.equal(result.code, 'role_capacity');
  f.settle();
  await Promise.all(runs);
  assert.equal(results.filter(result => result.ok).length, 2);
});

test('只读 observer 不占角色容量，超额也不拒绝', async t => {
  const f = await fixture(t, { count: 2 });
  await f.limit({ reviewer: 1 });
  const first = runRole(f.spec(f.tasks[0]), 'reviewer', 'assign-a', 'capacity-fixture');
  const second = runRole(f.spec(f.tasks[1]), 'reviewer', 'assign-b', 'capacity-fixture');
  await f.waitRunning('reviewer', 2);
  assert.equal(f.running('reviewer'), 2);
  const admission = JSON.parse(copyGet(f.s, "SELECT data FROM task_history WHERE type='role_run_admission' ORDER BY id DESC LIMIT 1").data);
  assert.equal(admission.capacity, undefined);
  f.settle();
  await Promise.all([first, second]);
});

test('未配置上限的项目走原路径：不计数运行行、不写容量字段、不产生新停止原因', async t => {
  const f = await fixture(t, { count: 1, project: 'other', name: 'fixture/other' });
  const run = runRole(f.spec(f.tasks[0]), 'dev', 'assign-a', 'capacity-fixture');
  await f.waitRunning('dev', 1);
  f.settle();
  assert.equal((await run).result.summary, 'ok');
  const admission = JSON.parse(copyGet(f.s, "SELECT data FROM task_history WHERE type='role_run_admission' ORDER BY id DESC LIMIT 1").data);
  // The admission record is byte-for-byte the pre-admission shape: no capacity key, no limit, no invented default.
  assert.deepEqual(Object.keys(admission).sort(), ['admitted', 'environment', 'harness', 'kind', 'missing', 'protocol', 'provided', 'required', 'role']);
  assert.deepEqual(copyGet(f.s, 'SELECT role_concurrency FROM policies WHERE repository_id=?', 'other').role_concurrency, '{}');
});

test('上限只在已配置的角色上生效，未配置的角色与删除后的陈旧键都不拦', async t => {
  const f = await fixture(t, { count: 2 });
  await f.limit({ dev: 1, ghost: 1 });
  const first = runRole(f.spec(f.tasks[0]), 'dev', 'assign-a', 'capacity-fixture');
  await f.waitRunning('dev', 1);
  // `ghost` is not a role of this project, so its stored number cannot block the reviewer role.
  const observer = runRole(f.spec(f.tasks[1]), 'reviewer', 'assign-b', 'capacity-fixture');
  await f.waitRunning('reviewer', 1);
  f.settle();
  await Promise.all([first, observer]);
});

test('admitRun 校验 evaluator 的 fresh_context：合法 maintenance_paused 续跑放行，跨角色/变更候选/伪造会话一律拒绝', async t => {
  const f = await fixture(t, { count: 1 });
  const s = f.s, task = f.tasks[0];
  const candidate = await f.records.submit(task.id, [{ kind: 'report', reference: 'r.md', version: 'v1', content: { summary: 'c1' } }], [], { summary: 'c1' });
  const pi = roleHarness('pi');
  const resolvedQa = await resolveRole(s, 'r', 'qa', 'task.request');
  const resolvedDev = await resolveRole(s, 'r', 'dev', 'task.request');
  await seed(s, "INSERT INTO role_instances(id,task_id,role,definition,harness,updated_at,snapshot_id,config_revision,role_revision,harness_state) VALUES('qa-inst',?,'qa','{}','pi','now',?,0,1,'{}')", task.id, resolvedQa.id);
  await seed(s, "INSERT INTO role_instances(id,task_id,role,definition,harness,updated_at,snapshot_id,config_revision,role_revision,harness_state) VALUES('dev-inst',?,'dev','{}','pi','now',?,0,1,'{}')", task.id, resolvedDev.id);
  const qaInstance = copyGet(s, "SELECT * FROM role_instances WHERE id='qa-inst'");
  const devInstance = copyGet(s, "SELECT * FROM role_instances WHERE id='dev-inst'");
  const scope = `entry:${qaInstance.id}:1:${candidate.id.slice(0, 16)}`;
  const initialRevision = await contractRevision(s, task.id);
  const sourceRef = await runSourceRef(s, task);
  const candidateRef = { kind: 'artifact', ref: 'candidate:' + candidate.id, revision: 'revision:' + initialRevision, content_hash: 'a'.repeat(64) };
  const baseAdmissionInput = {
    task,
    role: 'qa',
    kind: 'evaluator',
    harness: { id: pi.id, version: pi.version, capabilities: pi.capabilities },
    environment: { id: 'evaluation-checkout' },
    candidate: { ref: candidateRef, evidence: null },
    source_ref: sourceRef,
    validated: true,
    snapshot_id: resolvedQa.id,
  };

  // 1. Non-fresh evaluator without paused_resume is always refused.
  await assert.rejects(
    admitRun(s, { ...baseAdmissionInput, fresh: false }),
    error => error instanceof UnsupportedCapabilityError && error.observation.missing.includes('fresh_context') && error.observation.provided.fresh_context.basis === 'session_present',
  );

  // Create a genuine maintenance_paused QA run with bound session_bound event.
  const qaRun = await beginRun(s, task, 'acceptance', { role: 'qa' });
  await updateRun(s, qaRun.id, { role_instance_id: qaInstance.id, role: 'qa', harness: 'pi', harness_version: pi.version, role_snapshot: resolvedQa.id });
  const lease = await allocateLease(s, task.id, scope, qaRun.id);
  const qaCtx = await buildRunContext(s, { task, scope, run_id: qaRun.id, lease_epoch: lease.epoch, instance: qaInstance, role: 'qa', snapshot: resolvedQa.snapshot, snapshot_id: resolvedQa.id, candidate: candidateRef });
  await updateRun(s, qaRun.id, { run_context: JSON.stringify(qaCtx), admission: JSON.stringify({ admitted: true }) });
  const boundEvent = await appendRunEvent(s, { run_id: qaRun.id, lease_epoch: lease.epoch, type: 'session_bound', category: 'progress', data: { harness_event: 'session_bound', session_id: 'qa-sess-1', recoveryMode: 'fresh_evaluation' } });
  await seed(s, "UPDATE role_instances SET harness_state=? WHERE id='qa-inst'", JSON.stringify({ harness: 'pi', sessionId: 'qa-sess-1', run_id: qaRun.id }));
  await recordCheckpoint(s, { run_id: qaRun.id, lease_epoch: lease.epoch, instance_id: qaInstance.id, reason: 'ended:maintenance_paused' });
  await endRun(s, qaRun, 'stopped', 'maintenance_paused');

  const validResume = { run_id: qaRun.id, instance_id: qaInstance.id, scope, session_id: 'qa-sess-1', harness_run_id: qaRun.id };

  // 2. Genuine maintenance_paused QA resume is admitted with durable session_bound evidence.
  const admitted = await admitRun(s, { ...baseAdmissionInput, fresh: false, paused_resume: validResume });
  assert.equal(admitted.admitted, true);
  assert.deepEqual(admitted.provided.fresh_context, { ok: true, basis: 'maintenance_paused_resume:' + qaRun.id, evidence: boundEvent.ref });

  // 3. Legacy paused QA run without run_id in harness_state is still admitted via session_bound event proof.
  const legacyAdmitted = await admitRun(s, { ...baseAdmissionInput, fresh: false, paused_resume: { ...validResume, harness_run_id: null } });
  assert.equal(legacyAdmitted.admitted, true);
  assert.equal(legacyAdmitted.provided.fresh_context.evidence, boundEvent.ref);

  // 4. Forged session_id, wrong harness_run_id, changed candidate, changed scope, changed contract revision, or missing harness capability are all refused.
  const expectRefused = async (overrides, label) => {
    await assert.rejects(
      admitRun(s, { ...baseAdmissionInput, fresh: false, paused_resume: validResume, ...overrides }),
      error => error instanceof UnsupportedCapabilityError && error.observation.missing.includes('fresh_context'),
      label,
    );
  };
  await expectRefused({ paused_resume: { ...validResume, session_id: 'forged-sess' } }, 'forged session_id');
  await expectRefused({ paused_resume: { ...validResume, harness_run_id: 'older-qa-run' } }, 'stale harness_run_id');
  await expectRefused({ candidate: { ref: { ...candidateRef, content_hash: 'b'.repeat(64) }, evidence: null } }, 'candidate content_hash changed');
  await expectRefused({ paused_resume: { ...validResume, scope: `entry:${qaInstance.id}:2:${candidate.id.slice(0, 16)}` } }, 'attempt/scope changed');
  await expectRefused({ source_ref: 'contract:revision:' + (initialRevision + 1) }, 'source_ref changed');
  await expectRefused({ harness: { id: pi.id, version: pi.version, capabilities: { ...pi.capabilities, fresh_context: false } } }, 'harness fresh_context=false');
  await expectRefused({ harness: { id: pi.id, version: pi.version, capabilities: { ...pi.capabilities, recovery: ['rebuilt_from_task_records'] } } }, 'harness lacks native_resume');

  // 5. Cross-role: a maintenance_paused dev run can NEVER authorize QA fresh_context.
  const devRun = await beginRun(s, task, 'execution', { role: 'dev' });
  await updateRun(s, devRun.id, { role_instance_id: devInstance.id, role: 'dev', harness: 'pi', harness_version: pi.version, role_snapshot: resolvedDev.id });
  const devLease = await allocateLease(s, task.id, 'assign-dev', devRun.id);
  const devCtx = await buildRunContext(s, { task, scope: 'assign-dev', run_id: devRun.id, lease_epoch: devLease.epoch, instance: devInstance, role: 'dev', snapshot: resolvedDev.snapshot, snapshot_id: resolvedDev.id, candidate: candidateRef });
  await updateRun(s, devRun.id, { run_context: JSON.stringify(devCtx), admission: JSON.stringify({ admitted: true }) });
  await appendRunEvent(s, { run_id: devRun.id, lease_epoch: devLease.epoch, type: 'session_bound', category: 'progress', data: { harness_event: 'session_bound', session_id: 'dev-sess-1', recoveryMode: 'new_session' } });
  await endRun(s, devRun, 'stopped', 'maintenance_paused');
  await expectRefused({ paused_resume: { run_id: devRun.id, instance_id: devInstance.id, scope: 'assign-dev', session_id: 'dev-sess-1', harness_run_id: devRun.id } }, 'cross-role dev run');

  // 6. Contract revision bumped after pause refuses resume.
  await f.records.contract(task.id, { goal: 'revised goal', scope: ['fixture'], criteria: ['Updated'], endpoint: 'artifact' });
  await expectRefused({}, 'contract revision changed');
  await seed(s, "UPDATE task_records SET revision=? WHERE task_id=?", initialRevision, task.id);

  // 7. Non-maintenance_paused stop reason refuses resume.
  await updateRun(s, qaRun.id, { status: 'interrupted', stop_reason: 'engine_restart' });
  await expectRefused({}, 'engine_restart is not maintenance_paused');
  await updateRun(s, qaRun.id, { status: 'stopped', stop_reason: 'maintenance_paused' });

  // 8. A newer QA run superseding the paused run refuses resuming the older paused run.
  const newerQaRun = await beginRun(s, task, 'acceptance', { role: 'qa' });
  await updateRun(s, newerQaRun.id, { role_instance_id: qaInstance.id, role: 'qa', harness: 'pi', harness_version: pi.version });
  await endRun(s, newerQaRun, 'succeeded', 'completed');
  await expectRefused({}, 'paused run superseded by newer QA run');

  // 9. Checkpoint fallback works when harness_run_id matches prior_run_id, but refuses legacy unverified state with no session_bound.
  const qaRun2 = await beginRun(s, task, 'acceptance', { role: 'qa' });
  await updateRun(s, qaRun2.id, { role_instance_id: qaInstance.id, role: 'qa', harness: 'pi', harness_version: pi.version, role_snapshot: resolvedQa.id });
  const lease2 = await allocateLease(s, task.id, scope, qaRun2.id);
  const qaCtx2 = await buildRunContext(s, { task, scope, run_id: qaRun2.id, lease_epoch: lease2.epoch, instance: qaInstance, role: 'qa', snapshot: resolvedQa.snapshot, snapshot_id: resolvedQa.id, candidate: candidateRef });
  await updateRun(s, qaRun2.id, { run_context: JSON.stringify(qaCtx2), admission: JSON.stringify({ admitted: true }) });
  await seed(s, "UPDATE role_instances SET harness_state=? WHERE id='qa-inst'", JSON.stringify({ harness: 'pi', sessionId: 'qa-sess-2', run_id: qaRun2.id }));
  const checkpoint = await recordCheckpoint(s, { run_id: qaRun2.id, lease_epoch: lease2.epoch, instance_id: qaInstance.id, reason: 'ended:maintenance_paused' });
  await endRun(s, qaRun2, 'stopped', 'maintenance_paused');
  const viaCheckpoint = await admitRun(s, { ...baseAdmissionInput, fresh: false, paused_resume: { run_id: qaRun2.id, instance_id: qaInstance.id, scope, session_id: 'qa-sess-2', harness_run_id: qaRun2.id } });
  assert.equal(viaCheckpoint.admitted, true);
  assert.equal(viaCheckpoint.provided.fresh_context.evidence, checkpoint.checkpoint_ref);
  await expectRefused({ paused_resume: { run_id: qaRun2.id, instance_id: qaInstance.id, scope, session_id: 'qa-sess-2', harness_run_id: null } }, 'legacy state without session_bound');
});
