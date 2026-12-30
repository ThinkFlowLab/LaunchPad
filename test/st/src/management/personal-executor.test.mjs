import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { managementFixture, settled, query } from '../../../fixtures/management-fixture.mjs';
import { runTurn } from '../../../../companion/launchpad-personal-executor.mjs';

// The personal local harness (#56): a paired device runs the owner's local Codex / Claude Code CLI for web console
// turns. These tests speak the device protocol directly over HTTP — the companion process is its only other client —
// and hold the invariants the feature stands on: a turn routed to a device never runs on platform Pi (a device that
// cannot take it settles the message with an explicit code), device routes authenticate with the bearer token only (a
// browser session can never reach them), and the lease, epoch and event-sequence fences refuse a stale device.

// One device request: no cookie, no Origin, no CSRF — the companion process has none of them.
async function device(h, token, path, method = 'GET', body) {
  const response = await fetch(h.admin + path, {
    method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, value: await response.json().catch(() => null) };
}

// Pair a device the way the companion does: the console creates it, the device consumes the one-time code.
async function pairedDevice(admin, h, { harness = 'codex', label = '工作电脑' } = {}) {
  const created = await admin('/api/personal-assistant/devices', 'POST', { label, harness });
  assert.equal(created.status, 201);
  const pairing = await device(h, null, '/personal-executors/pair', 'POST', {
    pairing_token: created.value.pairing_token, harness, cli_version: 'codex-cli 0.0.0-test', protocol_version: 1,
  });
  assert.equal(pairing.status, 200);
  // The device states its own harness at pairing: the row keeps what the console guessed only until this moment.
  const row = (await h.store.pg.sql`SELECT harness FROM personal_executors WHERE id=${created.value.device.id}`)[0];
  assert.equal(row.harness, harness);
  return { deviceId: created.value.device.id, token: pairing.value.token };
}

const conversation = async (admin, scope = 'platform') =>
  (await admin('/api/management/conversations', 'POST', { scope })).value.conversation.id;

const send = (admin, id, source, content) =>
  admin('/api/management/conversations/' + id + '/messages', 'POST', { source_message: source, content });

const messageState = async (admin, conversationId, messageId) => {
  const events = await admin('/api/management/conversations/' + conversationId + '/events');
  return events.value.messages.find(m => m.id === messageId);
};

// A device session as the tests drive it: hello, then the numbered events of one turn.
async function deviceSession(h, token, { cliVersion = 'codex-cli 0.0.0-test' } = {}) {
  const hello = await device(h, token, '/personal-executors/hello', 'POST', { cli_version: cliVersion, protocol_version: 1 });
  assert.equal(hello.status, 200);
  return { epoch: hello.value.epoch };
}

const claimTurn = (h, token, epoch) => device(h, token, '/personal-executors/turns?epoch=' + epoch);

const turnEvent = (h, token, turn, seq, type, fields = {}) =>
  device(h, token, `/personal-executors/turns/${turn.id}/events`, 'POST', { epoch: turn.epoch, lease_token: turn.lease_token, seq, type, ...fields });

// Points the console routing at a device, reading the preference's current revision first: every save bumps it, so
// two saves in one test never collide on a stale counter.
const route = async (admin, deviceId) => {
  const overview = await admin('/api/personal-assistant');
  const saved = await admin('/api/personal-assistant/preference', 'PUT', { mode: 'personal_executor', executor_id: deviceId, revision: overview.value.preference.revision });
  assert.equal(saved.status, 200);
};

test('a turn without a routing preference runs on platform Pi; the preference is a console-scoped choice', async t => {
  const { admin, requests } = await managementFixture(t);
  const id = await conversation(admin, 'project:101');
  // Default: the platform assistant answers, exactly as before the feature existed.
  const sent = await send(admin, id, 'pi-control', '看看当前任务的进展');
  assert.equal(sent.value.state, 'pending');
  const done = await settled(admin, id, sent.value.id);
  assert.equal(done.messages.find(m => m.id === sent.value.id).state, 'completed');
  assert.ok(requests.some(body => JSON.stringify(body.messages).includes('看看当前任务的进展')));

  // The overview answers the default preference before any device exists, and a stale revision cannot overwrite it.
  const overview = await admin('/api/personal-assistant');
  assert.equal(overview.status, 200);
  assert.deepEqual(overview.value.preference, { mode: 'platform_pi', executor_id: null, revision: 1 });
  assert.deepEqual(overview.value.devices, []);
  const conflict = await admin('/api/personal-assistant/preference', 'PUT', { mode: 'platform_pi', executor_id: null, revision: 7 });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.value.error, 'personal_preference_conflict');
  // Personal mode requires an active device of one's own: none exists yet.
  const impossible = await admin('/api/personal-assistant/preference', 'PUT', { mode: 'personal_executor', executor_id: null, revision: 1 });
  assert.equal(impossible.status, 400);
});

test('device routes take the bearer only: a browser cookie never authenticates them, and pairing codes are one-time', async t => {
  const { h, admin, member } = await managementFixture(t);
  // A session cookie (with its CSRF token) is a browser's whole authority; the device routes sit before session
  // handling, so it authenticates nothing there.
  const cookie = admin.cookie();
  const csrf = admin.csrf();
  const withCookie = await fetch(h.admin + '/personal-executors/turns?epoch=1', { headers: { Cookie: cookie, 'X-CSRF-Token': csrf } });
  assert.equal(withCookie.status, 401);
  assert.equal((await withCookie.json()).error, 'executor_unauthorized');
  assert.equal((await device(h, null, '/personal-executors/hello', 'POST', {})).status, 401);
  assert.equal((await device(h, 'not-a-token', '/personal-executors/hello', 'POST', {})).status, 401);

  // The pairing protocol is fixed: a device that speaks another version is refused before it pairs.
  const created = await admin('/api/personal-assistant/devices', 'POST', { label: '工作电脑', harness: 'codex' });
  const badProtocol = await device(h, null, '/personal-executors/pair', 'POST', { pairing_token: created.value.pairing_token, protocol_version: 2 });
  assert.equal(badProtocol.status, 400);

  const pairing = await device(h, null, '/personal-executors/pair', 'POST', {
    pairing_token: created.value.pairing_token, harness: 'codex', cli_version: 'codex-cli 0.0.0-test', protocol_version: 1,
  });
  assert.equal(pairing.status, 200);
  assert.equal(pairing.value.token_type, 'Bearer');
  // A pairing that does not state its harness is incomplete: the row must not keep a guess.
  const noHarness = await device(h, null, '/personal-executors/pair', 'POST', { pairing_token: 'x', protocol_version: 1 });
  assert.equal(noHarness.status, 400);
  // The code is consumed: a replay of the same request issues no second token.
  const replay = await device(h, null, '/personal-executors/pair', 'POST', {
    pairing_token: created.value.pairing_token, harness: 'codex', cli_version: 'codex-cli 0.0.0-test', protocol_version: 1,
  });
  assert.ok([401, 409].includes(replay.status));
  assert.ok(replay.value.error === 'pairing_token_invalid' || replay.value.error === 'pairing_token_consumed');
  // A guess at the code verifies nothing (the harness is stated so validation passes and the guess is what fails).
  assert.equal((await device(h, null, '/personal-executors/pair', 'POST', { pairing_token: 'f'.repeat(32), harness: 'codex', protocol_version: 1 })).status, 401);

  // Devices and preferences are the owner's alone: another account sees none of them and can revoke none of them.
  const other = await member('device-reader', {});
  assert.deepEqual((await other.client('/api/personal-assistant')).value.devices, []);
  assert.equal((await other.client('/api/personal-assistant/devices/' + created.value.device.id, 'DELETE', { confirm: true })).status, 404);

  // Revocation ends the bearer at once; the next device request is refused before it can touch a turn.
  const revoked = await admin('/api/personal-assistant/devices/' + created.value.device.id, 'DELETE', { confirm: true });
  assert.equal(revoked.value.state, 'revoked');
  assert.equal((await device(h, pairing.value.token, '/personal-executors/hello', 'POST', { protocol_version: 1 })).status, 401);
});

test('a routed turn runs on the device, streams ordered events and never starts platform Pi', async t => {
  const { h, admin, requests } = await managementFixture(t);
  const before = (await h.store.pg.sql`SELECT count(*)::int AS n FROM model_requests`)[0].n;
  const paired = await pairedDevice(admin, h);
  await route(admin, paired.deviceId);
  assert.equal((await admin('/api/personal-assistant')).value.preference.mode, 'personal_executor');

  const session = await deviceSession(h, paired.token);
  const id = await conversation(admin, 'project:101');
  const sent = await send(admin, id, 'personal-hello', '用一句话说明项目当前的状态');
  // Routed, not started: the message is queued for the device and no model request exists — the no-fallback rule.
  assert.equal(sent.value.state, 'queued');
  await new Promise(r => setTimeout(r, 100));
  assert.equal((await h.store.pg.sql`SELECT count(*)::int AS n FROM model_requests`)[0].n, before);
  assert.equal(requests.length, 0);

  const poll = await claimTurn(h, paired.token, session.epoch);
  assert.equal(poll.status, 200);
  const turn = poll.value.turn;
  assert.equal(turn.input.content, '用一句话说明项目当前的状态');
  assert.equal(turn.harness, 'codex');
  assert.ok(turn.lease_token);
  // One device, one turn: while this one runs, the next poll answers empty instead of claiming another — and
  // still counts as liveness: an idle, connected device never crosses the offline threshold (F1).
  const seenBefore = (await h.store.pg.sql`SELECT last_seen_at FROM personal_executors WHERE id=${paired.deviceId}`)[0].last_seen_at;
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual((await claimTurn(h, paired.token, session.epoch)).value, { turns: [] });
  const seenAfter = (await h.store.pg.sql`SELECT last_seen_at FROM personal_executors WHERE id=${paired.deviceId}`)[0].last_seen_at;
  assert.ok(seenAfter > seenBefore, 'an idle poll refreshes last_seen_at');

  // Ordered events: started, streamed text, the answer. A replay of the last event is an idempotent ack; a jump is a
  // conflict that fences the device.
  assert.deepEqual((await turnEvent(h, paired.token, turn, 1, 'started')).value, { expected_seq: 2 });
  const text = { delta: '正在读取任务状态' };
  assert.deepEqual((await turnEvent(h, paired.token, turn, 2, 'text', text)).value, { expected_seq: 3 });
  assert.deepEqual((await turnEvent(h, paired.token, turn, 2, 'text', text)).value, { expected_seq: 3, acked: 2 });
  assert.equal((await turnEvent(h, paired.token, turn, 5, 'text', { delta: '跳号' })).status, 409);
  assert.equal((await turnEvent(h, paired.token, turn, 5, 'text', { delta: '跳号' })).value.error, 'executor_event_sequence_conflict');
  // The lease belongs to the session that claimed the turn.
  const stolen = await device(h, paired.token, `/personal-executors/turns/${turn.id}/events`, 'POST',
    { epoch: turn.epoch, lease_token: '0'.repeat(48), seq: 3, type: 'text', delta: 'x' });
  assert.equal(stolen.status, 409);
  assert.equal(stolen.value.error, 'executor_lease_lost');
  // A heartbeat keeps the lease alive for a CLI that thinks silently.
  assert.equal((await device(h, paired.token, '/personal-executors/heartbeat', 'POST', { epoch: turn.epoch, lease_token: turn.lease_token })).status, 200);
  // The sequence is taken atomically: two events with the same seq racing (a timeout retry overlapping the
  // original) produce exactly one write and one 409 — never two applied events (F7).
  const raced = await Promise.all([
    turnEvent(h, paired.token, turn, 3, 'text', { delta: '第一份' }),
    turnEvent(h, paired.token, turn, 3, 'text', { delta: '第二份' }),
  ]);
  assert.deepEqual(raced.map(r => r.status).sort(), [200, 409]);
  const streamed = (await h.store.pg.sql`SELECT count(*)::int n FROM management_events WHERE message_id=${sent.value.id} AND type='text' AND data::jsonb->>'delta' IN ('第一份','第二份')`)[0].n;
  assert.equal(streamed, 1);

  assert.deepEqual((await turnEvent(h, paired.token, turn, 4, 'completed', { text: '项目电脑尚未就绪，任务在等待环境。' })).value, { expected_seq: 5 });
  const done = await settled(admin, id, sent.value.id);
  assert.equal(done.messages.find(m => m.id === sent.value.id).state, 'completed');
  assert.ok(done.events.some(e => e.message_id === sent.value.id && e.type === 'text' && e.data.delta === '正在读取任务状态'));
  assert.ok(done.events.some(e => e.message_id === sent.value.id && e.type === 'reply' && e.data.text === '项目电脑尚未就绪，任务在等待环境。'));
  assert.ok(done.events.some(e => e.message_id === sent.value.id && e.type === 'running'));
  // The platform model was never asked: the whole turn produced no request and no ledger row.
  assert.equal((await h.store.pg.sql`SELECT count(*)::int AS n FROM model_requests`)[0].n, before);
  assert.equal(requests.length, 0);
  // The turn is spent: a device request addressing it again finds no live turn.
  assert.equal((await turnEvent(h, paired.token, turn, 4, 'text', { delta: '迟到的重放' })).status, 404);
});

test('a device turn asks the platform to run its tools; the receipts land in the conversation once', async t => {
  const { h, admin } = await managementFixture(t);
  const paired = await pairedDevice(admin, h, { harness: 'claude_code' });
  await route(admin, paired.deviceId);
  const session = await deviceSession(h, paired.token);
  const id = await conversation(admin, 'project:101');
  const sent = await send(admin, id, 'personal-tools', '暂停那个阻塞的任务');
  const turn = (await claimTurn(h, paired.token, session.epoch)).value.turn;
  await turnEvent(h, paired.token, turn, 1, 'started');

  // A query the device asked for: the platform executes it with the turn's authorization and returns the receipt.
  const queryArgs = { operation: 'get_task', target: { project_id: '101', task_id: 'blocked' }, arguments: {} };
  const asked = await device(h, paired.token, `/personal-executors/turns/${turn.id}/tools`, 'POST',
    { epoch: turn.epoch, lease_token: turn.lease_token, call_id: 'call-1', name: 'management_query', arguments: queryArgs });
  assert.equal(asked.status, 200);
  assert.equal(asked.value.receipt.task.error_code, 'environment_not_ready');
  // Idempotent by call id: the same call replays its receipt and writes no second event pair.
  const replay = await device(h, paired.token, `/personal-executors/turns/${turn.id}/tools`, 'POST',
    { epoch: turn.epoch, lease_token: turn.lease_token, call_id: 'call-1', name: 'management_query', arguments: queryArgs });
  assert.deepEqual(replay.value, asked.value);
  assert.equal((await h.store.pg.sql`SELECT count(*)::int AS n FROM personal_executor_tool_calls WHERE turn_id=${turn.id}`)[0].n, 1);

  // A command: the platform runs it with an idempotency key bound to the turn and the call.
  const revision = asked.value.receipt.revision;
  const commandArgs = { operation: 'task.pause', target: { project_id: '101', task_id: 'blocked' }, arguments: {}, expected_revision: revision };
  const commanded = await device(h, paired.token, `/personal-executors/turns/${turn.id}/tools`, 'POST',
    { epoch: turn.epoch, lease_token: turn.lease_token, call_id: 'call-2', name: 'management_command', arguments: commandArgs });
  assert.equal(commanded.status, 200);
  assert.equal(commanded.value.receipt.state, 'succeeded');
  assert.equal((await h.store.pg.sql`SELECT count(*)::int AS n FROM management_commands WHERE idempotency_key=${commanded.value.receipt.idempotency_key}`)[0].n, 1);

  // The receipts are part of the conversation: one query pair, one command pair, nothing native.
  const events = await admin('/api/management/conversations/' + id + '/events');
  const steps = events.value.events.filter(e => e.message_id === sent.value.id && ['tool_call', 'tool_result'].includes(e.type));
  assert.deepEqual(steps.map(e => [e.type, e.data.name, e.data.call_id]), [
    ['tool_call', 'management_query', 'call-1'], ['tool_result', 'management_query', 'call-1'],
    ['tool_call', 'management_command', 'call-2'], ['tool_result', 'management_command', 'call-2'],
  ]);

  // An authorization that changed since the send refuses further tools: the device cannot keep an old grant alive.
  await h.store.pg.sql`UPDATE personal_executor_turns SET authorization_revision=authorization_revision+1 WHERE id=${turn.id}`;
  const fenced = await device(h, paired.token, `/personal-executors/turns/${turn.id}/tools`, 'POST',
    { epoch: turn.epoch, lease_token: turn.lease_token, call_id: 'call-3', name: 'management_query', arguments: queryArgs });
  assert.equal(fenced.status, 409);
  assert.equal(fenced.value.error, 'personal_authorization_changed');

  await turnEvent(h, paired.token, turn, 2, 'completed', { text: '已暂停。' });
  await settled(admin, id, sent.value.id);
});

test('a device that cannot take the turn settles it with an explicit code — never a silent Pi fallback', async t => {
  const { h, admin, requests } = await managementFixture(t);
  const id = await conversation(admin, 'project:101');

  // Offline: the device was paired and chosen but has not been seen for longer than the offline threshold.
  const offlineDevice = await pairedDevice(admin, h);
  await route(admin, offlineDevice.deviceId);
  await h.store.pg.sql`UPDATE personal_executors SET last_seen_at=now()-interval '90 seconds' WHERE id=${offlineDevice.deviceId}`;
  const offline = await send(admin, id, 'personal-offline', '检查一下状态');
  assert.equal(offline.value.state, 'failed');
  const offlineEvents = await admin('/api/management/conversations/' + id + '/events');
  assert.ok(offlineEvents.value.events.some(e => e.message_id === offline.value.id && e.type === 'error' && e.data.error === 'personal_executor_offline'));
  assert.equal(requests.length, 0);

  // Busy: one device runs one turn; a second message while that turn runs fails with executor_busy.
  const busyDevice = await pairedDevice(admin, h);
  await route(admin, busyDevice.deviceId);
  const session = await deviceSession(h, busyDevice.token);
  const first = await send(admin, id, 'personal-busy-1', '第一条');
  const running = (await claimTurn(h, busyDevice.token, session.epoch)).value.turn;
  await turnEvent(h, busyDevice.token, running, 1, 'started');
  const second = await send(admin, id, 'personal-busy-2', '第二条');
  assert.equal(second.value.state, 'failed');
  const busyEvents = await admin('/api/management/conversations/' + id + '/events');
  assert.ok(busyEvents.value.events.some(e => e.message_id === second.value.id && e.type === 'error' && e.data.error === 'executor_busy'));
  await turnEvent(h, busyDevice.token, running, 2, 'completed', { text: '第一条完成。' });
  await settled(admin, id, first.value.id);

  // Lease lost: the session went silent past its lease; the sweeper fences the turn and the message says so.
  const silentDevice = await pairedDevice(admin, h);
  await route(admin, silentDevice.deviceId);
  const silentSession = await deviceSession(h, silentDevice.token);
  const silent = await send(admin, id, 'personal-lease', '第三条');
  const held = (await claimTurn(h, silentDevice.token, silentSession.epoch)).value.turn;
  await turnEvent(h, silentDevice.token, held, 1, 'started');
  await h.store.pg.sql`UPDATE personal_executor_turns SET lease_until=now()-interval '60 seconds' WHERE id=${held.id}`;
  // A device write after the lease expired is refused at the door.
  const late = await turnEvent(h, silentDevice.token, held, 2, 'text', { delta: '迟到' });
  assert.equal(late.status, 409);
  assert.equal(late.value.error, 'executor_lease_lost');
  for (let i = 0; i < 200; i++) {
    const state = await messageState(admin, id, silent.value.id);
    if (state?.state === 'failed') break;
    await new Promise(r => setTimeout(r, 50));
  }
  const leaseEvents = await admin('/api/management/conversations/' + id + '/events');
  assert.ok(leaseEvents.value.events.some(e => e.message_id === silent.value.id && e.type === 'error' && e.data.error === 'personal_executor_lease_lost'));
  assert.equal(requests.length, 0);
});

test('a reconnect fences the previous session: old epochs are refused and their turns settle', async t => {
  const { h, admin, requests } = await managementFixture(t);
  const paired = await pairedDevice(admin, h);
  await route(admin, paired.deviceId);
  const first = await deviceSession(h, paired.token);
  const id = await conversation(admin, 'platform');
  const sent = await send(admin, id, 'personal-epoch', '重启前的最后一条');
  assert.equal(sent.value.state, 'queued');

  // The companion restarts: a new hello takes a new epoch, and the queued turn of the old session is fenced.
  const second = await deviceSession(h, paired.token, { cliVersion: 'codex-cli 0.0.0-restarted' });
  assert.ok(second.epoch > first.epoch);
  const fencedEvents = await admin('/api/management/conversations/' + id + '/events');
  assert.ok(fencedEvents.value.events.some(e => e.message_id === sent.value.id && e.type === 'error' && e.data.error === 'personal_executor_reconnected'));

  // The old session is refused with 409 before it can touch anything.
  const stale = await claimTurn(h, paired.token, first.epoch);
  assert.equal(stale.status, 409);
  assert.equal(stale.value.error, 'executor_epoch_stale');
  assert.equal(requests.length, 0);

  // The new session takes the next message as usual.
  const next = await send(admin, id, 'personal-epoch-2', '重启后的第一条');
  const turn = (await claimTurn(h, paired.token, second.epoch)).value.turn;
  assert.equal(turn.id !== undefined, true);
  await turnEvent(h, paired.token, turn, 1, 'started');
  await turnEvent(h, paired.token, turn, 2, 'completed', { text: '重启后正常。' });
  await settled(admin, id, next.value.id);
});

test('a stopped message takes its device turn with it: the device learns from the 409 and the turn settles', async t => {
  const { h, admin } = await managementFixture(t);
  const paired = await pairedDevice(admin, h);
  await route(admin, paired.deviceId);
  const session = await deviceSession(h, paired.token);
  const id = await conversation(admin, 'platform');
  const sent = await send(admin, id, 'personal-stop', '这条会被停止');
  const turn = (await claimTurn(h, paired.token, session.epoch)).value.turn;
  await turnEvent(h, paired.token, turn, 1, 'started');

  const stopped = await admin('/api/management/conversations/' + id + '/messages/' + sent.value.id + '/stop', 'POST', {});
  assert.equal(stopped.value.state, 'stopped');
  // The message ended; the heartbeat — the companion's cancellation path — answers the 409 and settles the turn, so
  // the device kills its CLI within one heartbeat instead of holding it to the timeout (F5).
  const beat = await device(h, paired.token, '/personal-executors/heartbeat', 'POST', { epoch: session.epoch, lease_token: turn.lease_token });
  assert.equal(beat.status, 409);
  assert.equal(beat.value.error, 'executor_turn_not_active');
  const rows = await h.store.pg.sql`SELECT state FROM personal_executor_turns WHERE id=${turn.id}`;
  assert.equal(rows[0].state, 'interrupted');
  // The turn is spent: the device's next event finds no live turn to write.
  const refused = await turnEvent(h, paired.token, turn, 2, 'text', { delta: '还在写' });
  assert.equal(refused.status, 404);
});

test('a device CLI failure reports its own code; a revoked device settles its queued turn as unavailable', async t => {
  const { h, admin } = await managementFixture(t);
  const paired = await pairedDevice(admin, h);
  await route(admin, paired.deviceId);
  const session = await deviceSession(h, paired.token);
  const id = await conversation(admin, 'platform');

  const sent = await send(admin, id, 'personal-cli-login', '这条会遇到未登录的 CLI');
  const turn = (await claimTurn(h, paired.token, session.epoch)).value.turn;
  await turnEvent(h, paired.token, turn, 1, 'started');
  await turnEvent(h, paired.token, turn, 2, 'failed', { code: 'cli_login_required', reason: 'run codex login' });
  const events = await settled(admin, id, sent.value.id);
  assert.equal(events.messages.find(m => m.id === sent.value.id).state, 'failed');
  assert.ok(events.events.some(e => e.message_id === sent.value.id && e.type === 'error' && e.data.error === 'cli_login_required'));

  // Revocation with a turn still queued: the message fails with the explicit code, not a silent engine switch.
  const queued = await send(admin, id, 'personal-revoked', '这条在排队时设备被撤销');
  const revoked = await admin('/api/personal-assistant/devices/' + paired.deviceId, 'DELETE', { confirm: true });
  assert.equal(revoked.value.state, 'revoked');
  // The preference that pointed at the revoked device is reset server-side (F9): the next message routes to the
  // platform assistant instead of failing against a device that no longer exists.
  assert.equal(revoked.value.preference.mode, 'platform_pi');
  assert.equal(revoked.value.preference.executor_id, null);
  assert.equal((await admin('/api/personal-assistant')).value.preference.mode, 'platform_pi');
  const after = await admin('/api/management/conversations/' + id + '/events');
  assert.ok(after.value.events.some(e => e.message_id === queued.value.id && e.type === 'error' && e.data.error === 'personal_executor_unavailable'));
  // The device's own requests are refused after revocation.
  assert.equal((await device(h, paired.token, '/personal-executors/heartbeat', 'POST', { epoch: session.epoch, lease_token: 'x' })).status, 401);
});

// A PNG whose header announces 1 × 1 and whose chunks are whole; nothing decodes its pixels.
const png = () => {
  const chunk = (type, data) => { const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length, 0); out.write(type, 4, 'latin1'); data.copy(out, 8); return out; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', Buffer.alloc(0)),
    Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130])]);
};

test('the companion process itself drives a real turn: long answers arrive in parts, empty ones fail, attachments never queue', async t => {
  const { h, admin, requests } = await managementFixture(t);
  const paired = await pairedDevice(admin, h);
  await route(admin, paired.deviceId);
  const session = await deviceSession(h, paired.token);
  const id = await conversation(admin, 'platform');
  const directory = mkdtempSync(join(tmpdir(), 'personal-executor-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // A fake CLI that prints prepared JSONL lines the way `codex exec --json` does; the companion runs it as the device.
  const fakeCli = (name, lines) => {
    const path = join(directory, name), payload = join(directory, name + '.jsonl');
    writeFileSync(payload, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
    writeFileSync(path, `#!/bin/sh\ncat ${payload}\n`, { mode: 0o755 });
    chmodSync(path, 0o755);
    return path;
  };
  const run = async (source, content, cliPath) => {
    const sent = await send(admin, id, source, content);
    assert.equal(sent.value.state, 'queued');
    const turn = (await claimTurn(h, paired.token, session.epoch)).value.turn;
    await runTurn(h.admin, paired.token, 'codex', cliPath, turn, session.epoch);
    const events = await settled(admin, id, sent.value.id);
    return { message: events.messages.find(m => m.id === sent.value.id), events: events.events.filter(e => e.message_id === sent.value.id) };
  };

  // An answer far longer than one event: the companion streams it in bounded deltas, sends the rest as `answer` parts
  // and a `completed` without text, and the platform assembles them into the one reply the console shows.
  // Both texts carry an emoji in every repeat: an emoji is one code point and two UTF-16 units, and the server measures
  // `value.length`, so a piece counted in code points would be over the limit and the whole answer would be refused.
  const streamed = '流式片段。🙂'.repeat(4_000);   // 24,000 code points, 28,000 units: more than one 8,000-unit delta
  const answer = '长答案片段。🙂'.repeat(10_000);   // 60,000 code points, 70,000 units: more than one 32,000-unit event,
                                                  // and far more bytes than one pipe chunk, so a character straddles a boundary
  const long = await run('personal-long', '写一份很长的说明', fakeCli('long', [
    { type: 'item.started', item: { type: 'agent_message', text: streamed } },
    { type: 'item.completed', item: { type: 'agent_message', text: answer } },
  ]));
  assert.equal(long.message.state, 'completed');
  const replies = long.events.filter(e => e.type === 'reply');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].data.text, answer);
  assert.ok(long.events.filter(e => e.type === 'text').length > 1, 'streamed text travels as bounded deltas');
  assert.ok(long.events.filter(e => e.type === 'personal_answer').length > 1, 'a long answer travels as more than one part');
  // Every piece is within what the server accepts, measured the way it measures: UTF-16 code units, so an emoji counts twice.
  for (const delta of long.events.filter(e => e.type === 'text')) assert.ok(delta.data.delta.length <= 8_000, 'a delta stays within the server limit');
  for (const part of long.events.filter(e => e.type === 'personal_answer')) assert.ok(part.data.text.length <= 32_000, 'an answer part stays within the server limit');
  assert.equal(long.events.filter(e => e.type === 'error').length, 0);

  // A CLI that finishes without saying anything is a failed turn with its own code, never an empty reply.
  const empty = await run('personal-empty', '这条没有回答', fakeCli('empty', []));
  assert.equal(empty.message.state, 'failed');
  assert.ok(empty.events.some(e => e.type === 'error' && e.data.error === 'cli_empty_answer'));
  assert.equal(empty.events.filter(e => e.type === 'reply').length, 0);

  // A message that binds attachments is refused before it is queued: a device never receives a turn whose words it
  // would answer as if it had seen the picture.
  const uploaded = await fetch(`${h.admin}/api/management/conversations/${id}/resources?filename=shot.png`, {
    method: 'POST', headers: { 'Content-Type': 'image/png', Cookie: admin.cookie(), 'X-CSRF-Token': admin.csrf() }, body: png(),
  });
  assert.equal(uploaded.status, 201);
  const refused = await admin('/api/management/conversations/' + id + '/messages', 'POST',
    { source_message: 'personal-attachment', content: '看这张图', attachments: [(await uploaded.json()).resource_id] });
  assert.equal(refused.value.state, 'failed');
  const refusedEvents = (await admin('/api/management/conversations/' + id + '/events')).value.events.filter(e => e.message_id === refused.value.id);
  assert.ok(refusedEvents.some(e => e.type === 'error' && e.data.error === 'personal_executor_attachments_unsupported'));
  const turns = await h.store.pg.sql`SELECT count(*)::int AS n FROM personal_executor_turns WHERE management_message_id=${refused.value.id}`;
  assert.equal(turns[0].n, 0);
  // No turn of this test ever reached platform Pi.
  assert.equal(requests.length, 0);
});
