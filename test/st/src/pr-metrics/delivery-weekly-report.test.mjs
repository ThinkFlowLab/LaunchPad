import test from 'node:test';
import assert from 'node:assert/strict';
import { seed } from '../../../fixtures/store.mjs';
import { channelFixture, boundGroup, privateChat, until } from '../../../fixtures/channel-fixture.mjs';
import { oldSql } from '../../../../dist/db/old-sql.js';
import { randomId } from '../../../../dist/core/security.js';
import { DeliveryWeeklyReportWorker } from '../../../../dist/pr-metrics/weekly-report-worker.js';
import { channelGet } from '../../../../dist/channels/repo.js';

const target = { project_id: '101' };
const query = (f, operation, args = {}, client = f.admin) =>
  client('/api/management/query', 'POST', { operation, target, arguments: args });
const command = async (f, operation, args, client = f.admin) => {
  const view = await query(f, 'get_delivery_weekly_report', {}, client);
  assert.equal(view.status, 201, JSON.stringify(view.value));
  return client('/api/management/commands', 'POST', {
    operation, target, arguments: args, expected_revision: view.value.revision,
    idempotency_key: randomId(), source_conversation: 'weekly-fixture', source_message: 'weekly-fixture',
  });
};
const ok = response => {
  assert.equal(response.status, 201, JSON.stringify(response.value));
  assert.equal(response.value.state, 'succeeded', JSON.stringify(response.value));
  return response.value.result;
};
const failed = (response, code) => {
  assert.equal(response.status, 201, JSON.stringify(response.value));
  assert.equal(response.value.state, 'failed', JSON.stringify(response.value));
  assert.equal(response.value.result.error, code, JSON.stringify(response.value));
  return response.value.result;
};
async function save(f, patch, client = f.admin) {
  const view = await query(f, 'get_delivery_weekly_report', {}, client);
  assert.equal(view.status, 201, JSON.stringify(view.value));
  return command(f, 'delivery_weekly_report.update', { revision: view.value.settings.revision, ...patch }, client);
}

async function environment(t, nowIso = '2026-12-21T01:00:05.000Z') {
  let now = Date.parse(nowIso), worker;
  const f = await channelFixture(t, {
    deliveryWeeklyReport: { clock: () => now },
    onDeliveryWeeklyReport: w => { worker = w; },
  });
  f.service.started = false; // ticks are driven manually below so queued outboxes cannot race a background delivery
  f.worker = worker; f.now = () => now; f.advance = ms => { now += ms; };
  await seed(f.h.store, "UPDATE policies SET enabled=1 WHERE repository_id='101'");
  await seed(f.h.store, "INSERT OR REPLACE INTO repositories(id,full_name,owner_id,account_id) VALUES('101','fixture/project-101','10',?)", f.a?.id ?? 'fixture-account');
  const group = await boundGroup(f, ['101'], 'oc_group');
  const binding = (await f.h.store.pg.sql`SELECT id, principal_id FROM channel_service_bindings WHERE chat_id=${group.id}`)[0];
  f.group = group; f.chatId = String(group.id); f.bindingId = String(binding.id);
  return f;
}

async function seedPrivatePr(f) {
  const now = f.now();
  const ago = hours => new Date(now - hours * 3_600_000).toISOString();
  await oldSql(f.h.store.pg).run(
    `INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, title, state, is_draft, is_bot_pr, author_login,
       base_ref, head_ref, mergeable_state, created_at, ready_for_review_at, first_effective_feedback_at,
       first_approved_at, merged_at, review_rounds, formal_non_author_approved, ever_conflicted, conflict_count,
       additions, deletions, updated_at)
     VALUES('101', 10, 'TOP-SECRET-PR-TITLE', 'merged', 0, 0, 'top-secret-author', 'main', 'feat/secret', 'clean',
       ?, ?, ?, ?, ?, 1, 1, 1, 1, 10, 5, ?)`,
    ago(72), ago(66), ago(60), ago(48), ago(36), ago(36),
  );
  await oldSql(f.h.store.pg).run(
    'INSERT INTO pr_lifecycle_files(repository_id, pr_number, path) VALUES(?, ?, ?)',
    '101', 10, 'SECRET-PATH/private.ts',
  );
}

test('delivery weekly report config requires config.write, validates eligible group targets, tracks revision and audit', async t => {
  const f = await environment(t);
  const reader = await f.member('weekly-reader-' + randomId().slice(0, 6), { repository_ids: ['101'] });
  await seed(f.h.store, "UPDATE scoped_grants SET capabilities='[\"tasks.read\"]' WHERE principal_id=?", reader.id);
  const deniedQuery = await query(f, 'get_delivery_weekly_report', {}, reader.client);
  assert.equal(deniedQuery.status, 403);
  const deniedCommand = await reader.client('/api/management/commands', 'POST', {
    operation: 'delivery_weekly_report.update', target, arguments: { revision: 0, enabled: false },
    expected_revision: 'stale', idempotency_key: randomId(), source_conversation: 'fixture', source_message: 'fixture',
  });
  assert.equal(deniedCommand.status, 403);
  const outsider = await f.member('weekly-outsider-' + randomId().slice(0, 6), { repository_ids: ['102'] });
  assert.equal((await query(f, 'get_delivery_weekly_report', {}, outsider.client)).status, 403);

  const view = (await query(f, 'get_delivery_weekly_report')).value;
  assert.equal(view.settings.enabled, false);
  assert.equal(view.settings.weekday, 1);
  assert.equal(view.settings.send_time, '09:00');
  assert.equal(view.settings.timezone, 'Asia/Shanghai');
  assert.equal(view.settings.revision, 0);
  assert.equal(view.groups.length, 1);
  assert.equal(view.groups[0].chat_id, f.chatId);
  assert.equal(view.groups[0].binding_id, f.bindingId);
  assert.equal(view.worker_available, true);

  // Unbound chat, private chat, disabled binding and a group bound only to another project are all refused.
  failed(await save(f, { enabled: true, chat_id: 'oc_unbound', binding_id: '' }), 'delivery_weekly_report_binding_unavailable');
  const privateRow = await privateChat(f);
  failed(await save(f, { enabled: true, chat_id: privateRow.chat_id, binding_id: '' }), 'delivery_weekly_report_binding_unavailable');
  const otherGroup = await boundGroup(f, ['102'], 'oc_other_project');
  const otherBinding = (await f.h.store.pg.sql`SELECT id FROM channel_service_bindings WHERE chat_id=${otherGroup.id}`)[0];
  failed(await save(f, { enabled: true, chat_id: String(otherGroup.id), binding_id: String(otherBinding.id) }), 'delivery_weekly_report_scope_paused');
  await seed(f.h.store, 'UPDATE channel_service_bindings SET enabled=0 WHERE id=?', f.bindingId);
  failed(await save(f, { enabled: true, chat_id: f.chatId, binding_id: f.bindingId }), 'delivery_weekly_report_binding_unavailable');
  await seed(f.h.store, 'UPDATE channel_service_bindings SET enabled=1 WHERE id=?', f.bindingId);
  assert.equal((await query(f, 'get_delivery_weekly_report')).value.settings.enabled, false);

  const saved = ok(await save(f, {
    enabled: true, chat_id: f.chatId, binding_id: f.bindingId,
    weekday: 2, send_time: '10:30', timezone: 'UTC',
  }));
  assert.equal(saved.saved, true);
  assert.equal(saved.settings.enabled, true);
  assert.equal(saved.settings.binding_id, f.bindingId);
  assert.equal(saved.settings.weekday, 2);
  assert.equal(saved.settings.send_time, '10:30');
  assert.equal(saved.settings.timezone, 'UTC');
  assert.equal(saved.settings.revision, 1);
  assert.equal(saved.settings.updated_by, f.principal);
  failed(await command(f, 'delivery_weekly_report.update', { revision: 0, enabled: false }), 'delivery_weekly_report_revision_conflict');
  await f.h.store.auditWritten();
  const audits = await f.h.store.pg.sql`SELECT action FROM audit WHERE repository_id='101' AND action='delivery_weekly_report.settings_updated'`;
  assert.ok(audits.length >= 1);
  const after = (await query(f, 'get_delivery_weekly_report')).value;
  assert.equal(after.target.available, true);
  assert.equal(after.target.binding_id, f.bindingId);
  assert.equal(after.groups.some(g => g.chat_id === String(otherGroup.id)), false);
});

test('delivery weekly report tick is idempotent, sends only whitelisted aggregates, rejects send_now after sent, and retries snapshot failures', async t => {
  const f = await environment(t);
  await seedPrivatePr(f);
  ok(await save(f, { enabled: true, chat_id: f.chatId, binding_id: f.bindingId }));
  // Two independent workers (a concurrent tick/restart) race for the same period.
  const second = new DeliveryWeeklyReportWorker(f.h.store, f.service, { clock: () => f.now() });
  await Promise.all([f.worker.tick(), second.tick()]);
  const runs = await f.h.store.pg.sql`SELECT * FROM delivery_weekly_report_runs WHERE repository_id='101'`;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].period_key, '2026-12-21');
  assert.equal(runs[0].state, 'queued');
  const outboxes = await f.h.store.pg.sql`SELECT * FROM channel_outbox WHERE idempotency_key='delivery-weekly:101:2026-12-21'`;
  assert.equal(outboxes.length, 1);
  assert.equal(outboxes[0].state, 'queued');
  // Repeated ticks do not create additional runs or outbox messages.
  await f.worker.tick(); await second.tick();
  assert.equal((await f.h.store.pg.sql`SELECT count(*)::int n FROM delivery_weekly_report_runs`)[0].n, 1);
  assert.equal((await f.h.store.pg.sql`SELECT count(*)::int n FROM channel_outbox`)[0].n, 1);

  await f.service.tick();
  await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_outbox WHERE id=?', outboxes[0].id))?.state === 'sent');
  await f.worker.tick();
  const sentRun = await getRun(f, '2026-12-21');
  assert.equal(sentRun.state, 'sent');
  const sentCards = f.wire.sent.filter(item => /交付效能周报/.test(JSON.stringify(item.content)));
  assert.equal(sentCards.length, 1);
  const cardText = JSON.stringify(sentCards[0].content);
  assert.ok(cardText.includes('fixture/project-101'), cardText.slice(0, 500));
  assert.ok(cardText.includes('2026-12-observability-v1'));
  for (const secret of ['TOP-SECRET-PR-TITLE', 'top-secret-author', 'SECRET-PATH', 'private.ts', 'notes']) {
    assert.ok(!cardText.includes(secret), `weekly report leaked forbidden text: ${secret}`);
  }
  // Outside a transaction, the run state commits before its background audit write.
  await f.h.store.auditWritten();
  const runAudits = await f.h.store.pg.sql`SELECT action FROM audit WHERE repository_id='101' AND action='delivery_weekly_report.run.sent'`;
  assert.ok(runAudits.length >= 1);
  failed(await command(f, 'delivery_weekly_report.send_now', {}), 'delivery_weekly_report_already_sent');

  // Snapshot failures retry with bounded exponential backoff for the next period, never creating an outbox.
  f.advance(Date.parse('2026-12-28T01:00:05Z') - f.now());
  let calls = 0;
  const flaky = new DeliveryWeeklyReportWorker(f.h.store, f.service, {
    clock: () => f.now(), maxAttempts: 3, retryBaseMs: 1000,
    loadHealth: async () => { calls++; throw new Error('snapshot_down'); },
  });
  await flaky.tick();
  let failedRun = await getRun(f, '2026-12-28');
  assert.equal(failedRun.state, 'failed');
  assert.equal(failedRun.error_code, 'delivery_weekly_report_snapshot_failed');
  assert.equal(failedRun.attempts, 1);
  await flaky.tick();
  assert.equal(calls, 1);
  f.advance(1000);
  await flaky.tick();
  failedRun = await getRun(f, '2026-12-28');
  assert.equal(failedRun.attempts, 2);
  f.advance(2000);
  await flaky.tick();
  failedRun = await getRun(f, '2026-12-28');
  assert.equal(failedRun.attempts, 3);
  assert.equal(failedRun.next_attempt_at, 0);
  f.advance(60_000);
  await flaky.tick();
  assert.equal(calls, 3);
  assert.equal((await f.h.store.pg.sql`SELECT count(*)::int n FROM delivery_weekly_report_runs WHERE period_key='2026-12-28'`)[0].n, 1);
  assert.equal((await f.h.store.pg.sql`SELECT count(*)::int n FROM channel_outbox`)[0].n, 1);
});

test('delivery weekly report outbox protection blocks disabled binding and changed config, and manual retry after fixing succeeds', async t => {
  const f = await environment(t);
  ok(await save(f, { enabled: true, chat_id: f.chatId, binding_id: f.bindingId }));
  await f.worker.tick();
  const firstOutbox = (await f.h.store.pg.sql`SELECT * FROM channel_outbox WHERE idempotency_key='delivery-weekly:101:2026-12-21'`)[0];
  // Binding disabled after queueing: the outbox recheck drops it and records the run as blocked.
  await seed(f.h.store, 'UPDATE channel_service_bindings SET enabled=0 WHERE id=?', f.bindingId);
  await f.service.tick();
  const blockedOutbox = await until(async () => {
    const rows = await f.h.store.pg.sql`SELECT state,last_error FROM channel_outbox WHERE id=${firstOutbox.id}`;
    return rows[0]?.state === 'failed' ? rows : false;
  });
  assert.equal(blockedOutbox[0].state, 'failed');
  assert.equal(blockedOutbox[0].last_error, 'delivery_weekly_report_binding_unavailable');
  await f.worker.tick();
  let run = await getRun(f, '2026-12-21');
  assert.equal(run.state, 'blocked');
  assert.equal(run.error_code, 'delivery_weekly_report_binding_unavailable');
  assert.equal(f.wire.sent.filter(item => /交付效能周报/.test(JSON.stringify(item.content))).length, 0);
  await f.h.store.auditWritten();
  assert.ok((await f.h.store.pg.sql`SELECT count(*)::int n FROM audit WHERE repository_id='101' AND action='delivery_weekly_report.run.blocked'`)[0].n >= 1);

  // Manual trigger while still disabled records the blocked result without throwing away the run.
  const blockedSend = ok(await command(f, 'delivery_weekly_report.send_now', {}));
  assert.equal(blockedSend.queued, false);
  assert.equal(blockedSend.run.state, 'blocked');
  assert.equal(blockedSend.error_code, 'delivery_weekly_report_binding_unavailable');

  // Administrator re-enables the binding and retries the same period: same idempotency key, failed outbox replaced.
  await seed(f.h.store, 'UPDATE channel_service_bindings SET enabled=1 WHERE id=?', f.bindingId);
  const retried = ok(await command(f, 'delivery_weekly_report.send_now', {}));
  assert.equal(retried.queued, true);
  assert.notEqual(retried.outbox_id, firstOutbox.id);
  assert.equal((await f.h.store.pg.sql`SELECT count(*)::int n FROM channel_outbox WHERE idempotency_key='delivery-weekly:101:2026-12-21'`)[0].n, 1);
  await f.service.tick();
  await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_outbox WHERE id=?', retried.outbox_id))?.state === 'sent');
  await f.worker.tick();
  run = await getRun(f, '2026-12-21');
  assert.equal(run.state, 'sent');

  // Next period: config changed after queueing invalidates the old outbox (never sent to the old target).
  f.advance(Date.parse('2026-12-28T01:00:05Z') - f.now());
  await f.worker.tick();
  const queuedOutbox = (await f.h.store.pg.sql`SELECT * FROM channel_outbox WHERE idempotency_key='delivery-weekly:101:2026-12-28'`)[0];
  ok(await save(f, { weekday: 1, send_time: '09:30', timezone: 'Asia/Shanghai' }));
  await f.service.tick();
  const changedOutbox = await until(async () => {
    const rows = await f.h.store.pg.sql`SELECT state,last_error FROM channel_outbox WHERE id=${queuedOutbox.id}`;
    return rows[0]?.state === 'failed' ? rows : false;
  });
  assert.equal(changedOutbox[0].state, 'failed');
  assert.equal(changedOutbox[0].last_error, 'delivery_weekly_report_config_changed');
  await f.worker.tick();
  const changedRun = await getRun(f, '2026-12-28');
  assert.equal(changedRun.state, 'blocked');
  assert.equal(changedRun.error_code, 'delivery_weekly_report_config_changed');
  assert.equal(f.wire.sent.filter(item => /交付效能周报/.test(JSON.stringify(item.content))).length, 1);
});

test('delivery weekly report stays out of Feishu group bindings at both fences, while a person keeps it', async t => {
  const f = await environment(t);
  const table = f.service.serviceBindings;
  const binding = await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', f.group.id);

  // The channel fence refuses both commands and the read, whatever the binding's own level grants.
  for (const [operation, write] of [
    ['delivery_weekly_report.send_now', true],
    ['delivery_weekly_report.update', true],
    ['get_delivery_weekly_report', false],
  ]) {
    await assert.rejects(
      () => table.checkOperation(binding, operation, write),
      error => error.status === 403 && error.code === 'operation_not_allowed',
      `checkOperation must refuse ${operation}`,
    );
  }
  // The read actor a group's management_query tool gets (tasks.read only) cannot read the report either.
  const groupReader = await table.actor(binding, '101', ['tasks.read']);
  await assert.rejects(
    () => f.service.management.service.query(groupReader, { operation: 'get_delivery_weekly_report', target, arguments: {} }),
    error => error.status === 403 && error.code === 'capability_forbidden',
  );

  // The management fence: the same request from a principal a chat is bound to. It holds config.write, so only the
  // binding can be what refuses it.
  const bound = await f.member('weekly-bound-' + randomId().slice(0, 6), { repository_ids: ['101'] });
  const submit = async (operation, args) => bound.client('/api/management/commands', 'POST', {
    operation, target, arguments: args, expected_revision: (await query(f, 'get_delivery_weekly_report')).value.revision,
    idempotency_key: randomId(), source_conversation: 'weekly-fixture', source_message: 'weekly-fixture',
  });
  const allowed = await submit('delivery_weekly_report.update', { revision: 0, enabled: false });
  assert.equal(allowed.status, 201, JSON.stringify(allowed.value));
  assert.equal(allowed.value.state, 'succeeded', JSON.stringify(allowed.value));
  await seed(f.h.store, 'UPDATE channel_service_bindings SET principal_id=? WHERE id=?', bound.id, f.bindingId);
  for (const [operation, args] of [['delivery_weekly_report.send_now', {}], ['delivery_weekly_report.update', { revision: 1, enabled: false }]]) {
    const refused = await submit(operation, args);
    assert.equal(refused.status, 403, JSON.stringify(refused.value));
    assert.equal(refused.value.error, 'capability_forbidden');
  }

  // A binding principal that holds what a group tool's read actor holds (tasks.read) cannot read it over HTTP either.
  const boundReader = await f.member('weekly-bound-reader-' + randomId().slice(0, 6), { repository_ids: ['101'] });
  await seed(f.h.store, "UPDATE scoped_grants SET capabilities='[\"tasks.read\"]' WHERE principal_id=?", boundReader.id);
  await seed(f.h.store, 'UPDATE channel_service_bindings SET principal_id=? WHERE id=?', boundReader.id, f.bindingId);
  assert.equal((await query(f, 'get_delivery_weekly_report', {}, boundReader.client)).status, 403);

  // A person's own session is untouched, and none of the refusals configured, queued or sent a report.
  const view = (await query(f, 'get_delivery_weekly_report')).value;
  assert.equal(view.settings.enabled, false);
  assert.equal(view.recent_runs.length, 0);
  assert.equal((await f.h.store.pg.sql`SELECT count(*)::int n FROM channel_outbox`)[0].n, 0);
});

async function getRun(f, periodKey) {
  const rows = await f.h.store.pg.sql`SELECT * FROM delivery_weekly_report_runs WHERE repository_id='101' AND period_key=${periodKey}`;
  assert.equal(rows.length, 1);
  return rows[0];
}
