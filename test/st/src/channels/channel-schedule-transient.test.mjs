import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../../../../dist/core/security.js';
import { TaskError } from '../../../../dist/agent/common.js';
import { channelFixture, privateChat, boundGroup, repositoryAssistant, scriptedModel } from '../../../fixtures/channel-fixture.mjs';
import { channelAll, channelGet } from '../../../../dist/channels/repo.js';
import { auditAll } from '../../../fixtures/identity-copies.mjs';
import { seed } from '../../../fixtures/store.mjs';

// A scheduled timer must not become permanently paused because of one passing fault (#533 §5.3). The run fails, the timer
// stays active and retries with backoff; only a withdrawn authority or unusable configuration pauses it.

const timer = (client, chat, input = {}) => client('/api/channels/chats/' + chat.id + '/schedules', 'POST',
  { name: '每日汇总', prompt: '汇总失败的任务；没有异常就保持沉默。', timezone: 'Asia/Shanghai', interval_minutes: 5, ...input });
const runs = async (f, id) => (await channelAll(f.h.store, 'SELECT * FROM channel_schedule_runs WHERE schedule_id=? ORDER BY created_at,seq', id));
const row = async (f, id) => (await channelGet(f.h.store, 'SELECT * FROM channel_schedules WHERE id=?', id));
const failWith = (f, error) => { f.service.schedules.execute = async () => { throw error; }; };
const realExecute = f => { delete f.service.schedules.execute; };

/** A fixture whose timer clock the test controls, with one 5-minute interval timer created on it. */
async function clocked(t) {
  const f = await channelFixture(t), chat = await privateChat(f), now = { value: Date.now() };
  f.service.schedules.clock = () => now.value;
  const created = await timer(f.admin, chat);
  assert.equal(created.status, 201, JSON.stringify(created.value));
  return { f, chat, now, schedule: created.value.schedule };
}

async function fire(f, now, at) {
  now.value = at;
  await f.service.schedules.tick();
  await f.service.schedules.drain();
}

test('a passing 403 keeps the timer active, fails only that run and backs off 1 then 2 minutes; it recovers (#533)', async t => {
  const { f, now, schedule } = await clocked(t);
  failWith(f, new HttpError(403, 'conversation_role_authority_changed'));
  await fire(f, now, schedule.next_at);
  let current = (await row(f, schedule.id));
  assert.equal(current.state, 'active'); assert.equal(current.reason, null);
  assert.equal(current.next_at, now.value + 60000, 'the first retry comes one minute later, not at the next five-minute occurrence');
  const first = (await runs(f, schedule.id)).at(-1);
  assert.deepEqual({ state: first.state, error: first.error, trigger: first.trigger },
    { state: 'failed', error: 'conversation_role_authority_changed', trigger: 'timer' });
  // The retry actually fires: it fails again and the ladder doubles; the timer is still the same active row.
  const retryAt = current.next_at;
  await fire(f, now, retryAt);
  current = (await row(f, schedule.id));
  assert.equal(current.state, 'active');
  assert.equal(current.next_at, now.value + 120000);
  assert.equal((await runs(f, schedule.id)).filter(run => run.state === 'failed').length, 2);
  assert.equal((await runs(f, schedule.id)).at(-1).logical_key, 'timer:' + retryAt);
  // Once the passing fault is over the next attempt runs the real turn and finishes normally; the timer never paused.
  realExecute(f);
  scriptedModel(f, ['恢复后的汇报：一切正常。']);
  await fire(f, now, current.next_at);
  const recovered = (await runs(f, schedule.id)).at(-1);
  assert.equal(recovered.state, 'completed', recovered.error);
  current = (await row(f, schedule.id));
  assert.equal(current.state, 'active'); assert.equal(current.reason, null);
  assert.ok(current.next_at > now.value);
});

test('waiting_configuration is a passing fault too: the timer retries instead of pausing (#533)', async t => {
  const { f, now, schedule } = await clocked(t);
  failWith(f, new TaskError('model_configuration_changed', 'waiting_configuration', '模型配置正在更新'));
  await fire(f, now, schedule.next_at);
  const current = (await row(f, schedule.id));
  assert.equal(current.state, 'active'); assert.equal(current.reason, null);
  assert.equal(current.next_at, now.value + 60000);
  const failed = (await runs(f, schedule.id)).at(-1);
  assert.deepEqual([failed.state, failed.error], ['failed', 'model_configuration_changed']);
  // A manual run failing the same way fails only that run and does not move the timer's own plan.
  const planned = current.next_at;
  assert.equal((await f.admin('/api/channels/schedules/' + schedule.id + '/run', 'POST', {})).status, 201);
  await f.service.schedules.drain();
  assert.equal((await runs(f, schedule.id)).at(-1).trigger, 'manual');
  assert.equal((await runs(f, schedule.id)).at(-1).state, 'failed');
  assert.deepEqual([(await row(f, schedule.id)).state, (await row(f, schedule.id)).next_at], ['active', planned], 'a manual run never rewrites the schedule');
});

test('a withdrawn authority still pauses the timer with its reason, including a revoked role grant (#533)', async t => {
  const { f, now, schedule } = await clocked(t);
  failWith(f, new HttpError(403, 'external_binding_required'));
  await fire(f, now, schedule.next_at);
  assert.deepEqual([(await row(f, schedule.id)).state, (await row(f, schedule.id)).reason, (await row(f, schedule.id)).next_at], ['paused', 'external_binding_required', null]);
  assert.equal((await runs(f, schedule.id)).at(-1).state, 'failed');
  // A TaskError carries waiting_configuration for a really revoked grant as well; a revocation code stays terminal.
  const resumed = await f.admin('/api/channels/schedules/' + schedule.id, 'PATCH', { expected_revision: (await row(f, schedule.id)).revision, enabled: true });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.value));
  failWith(f, new TaskError('role_authority_revoked', 'waiting_configuration', '角色分派权限已拒绝'));
  await fire(f, now, (await row(f, schedule.id)).next_at);
  assert.deepEqual([(await row(f, schedule.id)).state, (await row(f, schedule.id)).reason, (await row(f, schedule.id)).next_at], ['paused', 'role_authority_revoked', null]);
  // A business refusal is neither: it fails the one run and leaves the timer alone.
  const again = await f.admin('/api/channels/schedules/' + schedule.id, 'PATCH', { expected_revision: (await row(f, schedule.id)).revision, enabled: true });
  assert.equal(again.status, 200, JSON.stringify(again.value));
  failWith(f, new HttpError(409, 'channel_schedule_changed'));
  await fire(f, now, (await row(f, schedule.id)).next_at);
  assert.equal((await row(f, schedule.id)).state, 'active');
});

test('only withdrawal pauses and only passing faults retry, by code not by HTTP class (#533)', async () => {
  const { transient, withdrawn } = await import('../../../../dist/channels/schedules.js');
  const passing = [
    new HttpError(403, 'conversation_role_authority_changed'),
    new HttpError(403, 'task_result_authority_changed'),
    new HttpError(408, 'request_timeout'),
    new HttpError(429, 'github_rate_limited'),
    new HttpError(502, 'github_unavailable'),
    new TaskError('model_configuration_changed', 'waiting_configuration', '模型配置正在更新'),
    new TaskError('model_authentication_failed', 'waiting_configuration', '模型拒绝认证'),
    new TaskError('github_unavailable', 'retry_wait', 'GitHub 暂时不可用'),
  ];
  for (const error of passing) assert.deepEqual([transient(error), withdrawn(error)], [true, false], error.code);
  const withdrawnErrors = [
    new HttpError(403, 'external_binding_required'),
    new HttpError(403, 'principal_inactive'),
    new HttpError(403, 'channel_service_binding_disabled'),
    new HttpError(403, 'channel_schedule_forbidden'),
    new HttpError(403, 'capability_forbidden'),
    new TaskError('role_authority_revoked', 'waiting_configuration', '角色分派权限已拒绝'),
  ];
  for (const error of withdrawnErrors) assert.deepEqual([transient(error), withdrawn(error)], [false, true], error.code);
  for (const error of [new HttpError(409, 'channel_schedule_changed'), new HttpError(404, 'channel_schedule_not_found'), new Error('boom')])
    assert.deepEqual([transient(error), withdrawn(error)], [false, false], error.code ?? error.message);
});

test('a one-shot (run_at) timer retries transient faults with backoff and completes once it succeeds; edits mid-run are never clobbered', async t => {
  const f = await channelFixture(t), chat = await privateChat(f), now = { value: Date.UTC(2026, 11, 15, 6, 0, 0) };
  f.service.schedules.clock = () => now.value;
  const runAt = now.value + 5 * 60_000;
  const created = await timer(f.admin, chat, { interval_minutes: undefined, run_at: runAt });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const schedule = created.value.schedule;

  // 1st attempt fails with a transient fault -> stays active and schedules 1-minute retry.
  failWith(f, new HttpError(502, 'github_unavailable'));
  await fire(f, now, runAt);
  let current = await row(f, schedule.id);
  assert.equal(current.state, 'active');
  assert.equal(current.next_at, now.value + 60_000);

  // 2nd attempt fails with transient TaskError -> backs off to 2 minutes.
  failWith(f, new TaskError('model_configuration_changed', 'waiting_configuration', '模型配置更新中'));
  await fire(f, now, current.next_at);
  current = await row(f, schedule.id);
  assert.equal(current.state, 'active');
  assert.equal(current.next_at, now.value + 120_000);

  // 3rd attempt succeeds -> automatically transitions one-shot schedule to completed!
  realExecute(f);
  scriptedModel(f, ['重试后成功送达的一次性检查。']);
  await fire(f, now, current.next_at);
  current = await row(f, schedule.id);
  assert.equal(current.state, 'completed');
  assert.equal(current.reason, null);
  assert.equal(current.next_at, null);
  assert.equal((await runs(f, schedule.id)).at(-1).state, 'completed');

  // If a one-shot timer is edited while its run is in flight and that run throws a transient fault, retry() does not clobber the new plan.
  const nextRunAt = now.value + 60_000;
  const s2 = (await timer(f.admin, chat, { name: '并发编辑保护', interval_minutes: undefined, run_at: nextRunAt })).value.schedule;
  const editedTarget = now.value + 3600_000;
  f.service.schedules.execute = async () => {
    await f.admin('/api/channels/schedules/' + s2.id, 'PATCH', {
      expected_revision: s2.revision, name: '并发编辑保护', prompt: '改期后的提示词', timezone: 'Asia/Shanghai', run_at: editedTarget, enabled: true,
    });
    throw new HttpError(502, 'github_unavailable');
  };
  await fire(f, now, nextRunAt);
  const afterEdit = await row(f, s2.id);
  assert.equal(afterEdit.state, 'active');
  assert.equal(afterEdit.next_at, editedTarget, 'retry() must leave the edited revision untouched');
});

test('a one-shot timer pauses cleanly on non-transient fatal failure or crash recovery instead of staying active with null next_at', async t => {
  const f = await channelFixture(t), chat = await privateChat(f), now = { value: Date.UTC(2026, 11, 15, 6, 0, 0) };
  f.service.schedules.clock = () => now.value;

  // Non-transient unexpected error -> schedule moves to paused with reason instead of zombie active + null next_at.
  const at1 = now.value + 60_000;
  const s1 = (await timer(f.admin, chat, { name: '致命失败一次性', interval_minutes: undefined, run_at: at1 })).value.schedule;
  failWith(f, new Error('boom'));
  await fire(f, now, at1);
  assert.deepEqual({ ...(await channelGet(f.h.store, 'SELECT state,reason,next_at FROM channel_schedules WHERE id=?', s1.id)) },
    { state: 'paused', reason: 'channel_schedule_failed', next_at: null });

  // Crash recovery (recover()) interrupts orphaned running one-shot run and pauses its schedule cleanly.
  const at2 = now.value + 120_000;
  const s2 = (await timer(f.admin, chat, { name: '重启中断一次性', interval_minutes: undefined, run_at: at2 })).value.schedule;
  await seed(f.h.store, 'UPDATE channel_schedules SET next_at=NULL WHERE id=?', s2.id);
  await seed(f.h.store, `INSERT INTO channel_schedule_runs(id,schedule_id,logical_key,trigger,scheduled_at,state,error,schedule_revision,started_by,created_at,updated_at,engine_owner)
    VALUES(?,?,?,?,?,'running',NULL,?,NULL,?,?,NULL)`, 'orphan-run-1', s2.id, 'timer:' + at2, 'timer', at2, s2.revision, at2, at2);
  await f.service.schedules.recover();
  assert.deepEqual({ ...(await channelGet(f.h.store, 'SELECT state,error FROM channel_schedule_runs WHERE id=?', 'orphan-run-1')) },
    { state: 'failed', error: 'channel_schedule_interrupted' });
  assert.deepEqual({ ...(await channelGet(f.h.store, 'SELECT state,reason,next_at FROM channel_schedules WHERE id=?', s2.id)) },
    { state: 'paused', reason: 'channel_schedule_interrupted', next_at: null });
});

test('group schedule background failure suppresses alerts for control-state faults and still alerts on real system/model faults', async t => {
  const f = await channelFixture(t); await repositoryAssistant(f);
  await privateChat(f);
  const group = await boundGroup(f, ['101']);
  const now = { value: Date.UTC(2026, 11, 15, 6, 0, 0) };
  f.service.schedules.clock = () => now.value;
  const s = (await timer(f.admin, group, { name: '群告警分类测试' })).value.schedule;

  // Control-state faults must NOT trigger maintainer alerts.
  for (const err of [
    new HttpError(409, 'channel_schedule_changed'),
    new HttpError(409, 'channel_schedule_run_inactive'),
    new HttpError(409, 'channel_stopped'),
  ]) {
    failWith(f, err);
    await fire(f, now, (await row(f, s.id)).next_at);
  }
  assert.equal((await auditAll(f.h.store, "SELECT action FROM audit WHERE action='channel.group_failure_alert.queued'")).length, 0);

  // A genuine model/system fault DOES trigger a maintainer alert.
  failWith(f, new HttpError(502, 'model_http_502'));
  await fire(f, now, (await row(f, s.id)).next_at);
  assert.equal((await auditAll(f.h.store, "SELECT action FROM audit WHERE action='channel.group_failure_alert.queued'")).length, 1);
});
