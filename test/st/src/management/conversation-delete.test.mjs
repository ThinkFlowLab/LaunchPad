// Deleting a management conversation (#56): what it removes, what it keeps, who may ask, and what a turn that is
// running does when its conversation goes away.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { managementFixture, query, settled } from '../../../fixtures/management-fixture.mjs';
import { feedbackFilePath } from '../../../../dist/feedback/storage.js';
import { recoverConversationPurges } from '../../../../dist/management/purge.js';
import { updateModelRequest } from '../../../../dist/models/repo.js';

const count = async (store, sql, ...args) => Number((await store.pg.sql.unsafe(sql, args))[0].n);

/** A conversation with one answered turn, plus one row in every table a conversation's derived content lives in. */
async function conversationWithDerivedContent(f, scope = 'project:101', topic = null) {
  const { h, admin } = f, store = h.store;
  const body = { scope };
  if (topic) body.topic_key = topic;
  const conversation = (await admin('/api/management/conversations', 'POST', body)).value.conversation.id;
  const message = (await admin('/api/management/conversations/' + conversation + '/messages', 'POST', { source_message: 'fixture-delete', content: '任务为什么没继续' })).value.id;
  await settled(admin, conversation, message);
  const sql = store.pg.sql;
  await sql`INSERT INTO model_requests(id,request_id,model_id,model_name,requested_at,state,conversation_id,source_message,request_snapshot,response_snapshot,request_ref,response_ref)
    VALUES('request-1','req-1','model-1','fixture','2026-01-01T00:00:00Z','succeeded',${conversation},${message},'{"prompt":"secret"}','{"answer":"secret"}','ref://request','ref://response')`;
  await sql`INSERT INTO management_commands(id,principal_id,tenant_id,project_id,channel,operation,target,arguments,expected_revision,idempotency_key,parameter_hash,authorization_revision,execution_fence,source_conversation,source_message,state,created_at,updated_at)
    VALUES('command-1','p1','','101','web','manager.update','{"project_id":"101"}','{"prompt":"secret prompt"}','r1','key-1','hash-1',1,'fence-1',${conversation},${message},'succeeded',now(),now())`;
  await sql`INSERT INTO service_role_own_tasks(id,service_role_id,owner_kind,owner_id,principal_id,fence,title,state,history,created_at,updated_at)
    VALUES('own-1','management-assistant','management',${conversation},'p1','fence','整理进展','running','[]',1,1)`;
  await sql`INSERT INTO service_harness_sessions(id,service_role_id,turn_id,state,updated_at) VALUES('session-1','management-assistant',${message + ':digest'},'{}',1)`;
  await sql`INSERT INTO service_harness_events(session_id,type,payload,created_at) VALUES('session-1','tool_call','{"name":"management_query"}',1)`;
  await sql`INSERT INTO feedback_entries(id,category,title,source_kind,conversation_id,idempotency_scope,payload_relpath,payload_bytes,payload_sha256,created_at,updated_at)
    VALUES('feedback-1','tool','回答不准确','management_assistant',${conversation},'scope-1','feedback-1.json.gz',2,'sha',now(),now())`;
  const payload = feedbackFilePath(store, 'feedback-1');
  mkdirSync(dirname(payload), { recursive: true });
  writeFileSync(payload, '{}');
  await sql`INSERT INTO tool_result_files(file,owner,source,conversation_id,bytes,created_at,expires_at)
    VALUES('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','conversation-owner','tool:1',${conversation},2,now(),now()+interval '1 day')`;
  await sql`INSERT INTO channel_sessions(id,connector_id,installation_tenant,actor_tenant,actor_id,chat_id,thread_id,project_id,principal_id,conversation_id)
    VALUES('channel-session-1','connector-1','tenant','tenant','alice','dm','','','p1',${conversation})`;
  const reference = store.trajectories.append(store.trajectories.scopeOf({ id: 'turn', conversation_id: conversation }), 'log', 'record', {});
  await store.trajectories.indexed(reference);
  const trajectory = join(store.trajectories.root, String((await sql`SELECT path FROM trajectory_files WHERE conversation_id=${conversation}`)[0].path));
  return { conversation, message, payload, trajectory };
}

test('deleting a conversation removes everything derived from it and keeps only billing facts and command audit', async t => {
  const f = await managementFixture(t), { h, admin } = f, store = h.store, sql = store.pg.sql;
  const { conversation, message, payload, trajectory } = await conversationWithDerivedContent(f);
  const other = (await admin('/api/management/conversations', 'POST', { scope: 'project:102' })).value.conversation.id;
  const otherMessage = (await admin('/api/management/conversations/' + other + '/messages', 'POST', { source_message: 'fixture-kept', content: '任务为什么没继续' })).value.id;
  await settled(admin, other, otherMessage);
  assert.equal(existsSync(payload), true);
  assert.equal(existsSync(trajectory), true);

  const deleted = await admin('/api/management/conversations/' + conversation, 'DELETE');
  assert.equal(deleted.status, 204);
  assert.equal(deleted.value, null);

  // Nothing reads it any more, and nothing writes to it.
  assert.equal((await admin('/api/management/conversations/' + conversation)).status, 404);
  assert.equal((await admin('/api/management/conversations/' + conversation + '/events')).status, 404);
  assert.equal((await admin('/api/management/conversations/' + conversation + '/messages?limit=5')).status, 404);
  assert.equal((await admin('/api/management/conversations/' + conversation + '/messages', 'POST', { source_message: 'after-delete', content: '在吗' })).status, 404);
  assert.equal((await admin('/api/management/conversations')).value.conversations.some(c => c.id === conversation), false);
  // The row stays as a tombstone that holds no title and no topic.
  const [tombstone] = await sql`SELECT deleted_at,title,topic_key,lifecycle_revision FROM management_conversations WHERE id=${conversation}`;
  assert.ok(tombstone.deleted_at);
  assert.equal(tombstone.title, null);
  assert.equal(tombstone.topic_key, null);
  assert.equal(Number(tombstone.lifecycle_revision), 1);

  // Every row of its derived content is gone.
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM management_messages WHERE conversation_id=$1', conversation), 0);
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM management_events WHERE message_id=$1', message), 0);
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM service_role_own_tasks WHERE owner_kind=$1 AND owner_id=$2', 'management', conversation), 0);
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM service_harness_sessions WHERE split_part(turn_id,$1,$2)=$3', ':', 1, message), 0);
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM service_harness_events WHERE session_id=$1', 'session-1'), 0);
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM feedback_entries WHERE conversation_id=$1', conversation), 0);
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM channel_sessions WHERE conversation_id=$1', conversation), 0);
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM tool_result_files WHERE conversation_id=$1', conversation), 0);
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM trajectory_files WHERE conversation_id=$1', conversation), 0);
  // And so are the files those rows pointed at.
  assert.equal(existsSync(payload), false);
  assert.equal(existsSync(trajectory), false);
  const [job] = await sql`SELECT state FROM management_conversation_purges WHERE conversation_id=${conversation}`;
  assert.equal(job.state, 'completed');

  // The billing facts of its model requests stay; their bodies do not.
  const [request] = await sql`SELECT id,state,model_name,request_snapshot,response_snapshot,request_ref,response_ref FROM model_requests WHERE id='request-1'`;
  assert.equal(request.state, 'succeeded');
  assert.equal(request.model_name, 'fixture');
  assert.deepEqual([request.request_snapshot, request.response_snapshot, request.request_ref, request.response_ref], [null, null, null, null]);
  // What a command did stays; what the person asked for does not.
  const [command] = await sql`SELECT operation,target,state,arguments FROM management_commands WHERE id='command-1'`;
  assert.equal(command.operation, 'manager.update');
  assert.equal(command.state, 'succeeded');
  assert.equal(command.arguments, '{}');

  // Another conversation of the same person is untouched.
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM management_messages WHERE conversation_id=$1', other), 1);
  assert.equal((await admin('/api/management/conversations/' + other)).status, 200);

  // Deleting it again answers the same way and changes nothing.
  const again = await admin('/api/management/conversations/' + conversation, 'DELETE');
  assert.equal(again.status, 204);
  assert.equal((await admin('/api/management/conversations/' + conversation)).status, 404);
});

test('only the owner may delete a conversation, and a deleted topic opens a new conversation', async t => {
  const f = await managementFixture(t), { admin, member } = f;
  const owner = await member('owner', { repository_ids: ['101'] }), other = await member('other', { repository_ids: ['101'] });
  const first = (await owner.client('/api/management/conversations', 'POST', { scope: 'project:101', topic_key: 'overview:1' })).value.conversation.id;
  assert.equal((await owner.client('/api/management/conversations', 'POST', { scope: 'project:101', topic_key: 'overview:1' })).value.conversation.id, first);
  // Somebody else's conversation is not found, for the other member and for an administrator alike.
  assert.equal((await other.client('/api/management/conversations/' + first, 'DELETE')).status, 404);
  assert.equal((await admin('/api/management/conversations/' + first, 'DELETE')).status, 404);
  assert.equal((await owner.client('/api/management/conversations/' + first, 'DELETE')).status, 204);
  // The topic no longer resolves to the tombstone: the next open creates a new conversation.
  const second = (await owner.client('/api/management/conversations', 'POST', { scope: 'project:101', topic_key: 'overview:1' })).value.conversation.id;
  assert.notEqual(second, first);
  assert.equal((await owner.client('/api/management/conversations/' + first)).status, 404);
  assert.deepEqual((await owner.client('/api/management/conversations')).value.conversations.map(c => c.id), [second]);
});

test('a turn that is running is fenced by the deletion of its conversation', async t => {
  const f = await managementFixture(t), { h, admin, modelState } = f, store = h.store, sql = store.pg.sql;
  // The turn's third model request is held: the one it sends after it submitted a command.
  let release, seen = 0;
  const held = new Promise(resolve => { release = resolve; });
  modelState.gate = { then: resolve => { if (++seen >= 3) held.then(resolve); else resolve(); } };
  const conversation = (await admin('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  const message = (await admin('/api/management/conversations/' + conversation + '/messages', 'POST', { source_message: 'fixture-fenced', content: '提示词' })).value.id;
  // The model has the turn's third request and its command is submitted; the conversation goes away underneath it.
  for (let i = 0; i < 600 && seen < 3; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(seen, 3, 'the turn submitted its command and asked the model again');
  assert.equal(await count(store, "SELECT count(*)::int AS n FROM management_commands WHERE source_conversation=$1 AND arguments<>'{}'", conversation), 1);
  assert.equal((await admin('/api/management/conversations/' + conversation, 'DELETE')).status, 204);
  // The deletion waited for the turn: what the turn wrote when its request was stopped went with the job's second pass.
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM model_requests WHERE conversation_id=$1 AND num_nonnulls(request_snapshot,response_snapshot,request_ref,response_ref)>0', conversation), 0);
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM trajectory_files WHERE conversation_id=$1', conversation), 0);
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM tool_result_files WHERE conversation_id=$1', conversation), 0);
  assert.equal(existsSync(join(store.trajectories.root, 'conversations', conversation)), false);
  const [command] = await sql`SELECT arguments FROM management_commands WHERE source_conversation=${conversation}`;
  assert.equal(command.arguments, '{}');
  const [job] = await sql`SELECT state FROM management_conversation_purges WHERE conversation_id=${conversation}`;
  assert.equal(job.state, 'completed');
  // A writer of another process that still holds the request cannot put its body back; the other columns still go.
  const [request] = await sql`SELECT id FROM model_requests WHERE conversation_id=${conversation} ORDER BY requested_at DESC LIMIT 1`;
  await updateModelRequest(store, request.id, { run_id: 'late-run', response_snapshot: '{"answer":"late"}' });
  const [late] = await sql`SELECT run_id,request_snapshot,response_snapshot,request_ref,response_ref FROM model_requests WHERE id=${request.id}`;
  assert.equal(late.run_id, 'late-run');
  assert.deepEqual([late.request_snapshot, late.response_snapshot, late.request_ref, late.response_ref], [null, null, null, null]);
  // Nor is a command of the deleted conversation inserted, under either form of its source.
  const revision = (await query(admin, 'get_effective_config', { project_id: '101' })).value.revision;
  for (const source of [conversation, 'console:conversation:' + conversation]) {
    const refused = await admin('/api/management/commands', 'POST', { operation: 'manager.update', target: { project_id: '101' }, arguments: { prompt: 'late' },
      expected_revision: revision, idempotency_key: 'late-' + source, source_conversation: source, source_message: 'late' });
    assert.equal(refused.status, 409);
    assert.equal(refused.value.error, 'conversation_deleted');
  }
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM management_commands WHERE source_conversation=$1', conversation), 1);
  release();
  for (let i = 0; i < 200 && (await sql`SELECT 1 FROM management_messages WHERE id=${message}`).length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  // What the turn wrote later found no message and no conversation: nothing came back.
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM management_messages WHERE conversation_id=$1', conversation), 0);
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM management_events WHERE message_id=$1', message), 0);
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM trajectory_files WHERE conversation_id=$1', conversation), 0);
  const [row] = await sql`SELECT deleted_at FROM management_conversations WHERE id=${conversation}`;
  assert.ok(row.deleted_at);
  assert.equal((await admin('/api/management/conversations/' + conversation + '/messages', 'POST', { source_message: 'after-fence', content: '在吗' })).status, 404);
  // The control plane still answers.
  assert.equal((await admin('/api/management/conversations')).status, 200);
});

test('a purge that finds rows a late writer put back purges them again and completes only when nothing is left', async t => {
  const f = await managementFixture(t), { h, admin } = f, store = h.store, sql = store.pg.sql;
  const { conversation, message } = await conversationWithDerivedContent(f);
  assert.equal((await admin('/api/management/conversations/' + conversation, 'DELETE')).status, 204);
  // A writer that was not fenced writes after the purge: rows keyed by a message that is gone, by one that is new, by the
  // conversation, and files.
  await sql`INSERT INTO service_harness_sessions(id,service_role_id,turn_id,state,updated_at) VALUES('late-session','management-assistant',${message + ':digest'},'{}',1)`;
  await sql`INSERT INTO service_harness_events(session_id,type,payload,created_at) VALUES('late-session','tool_call','{"name":"management_query"}',1)`;
  await sql`INSERT INTO management_messages(id,conversation_id,source_message,input,state,authorization_revision,created_at,updated_at)
    VALUES('late-message',${conversation},'late','{"content":"late"}','completed',1,now(),now())`;
  await sql`INSERT INTO management_events(message_id,type,data,created_at) VALUES('late-message','reply','{"text":"late"}',now())`;
  await sql`UPDATE model_requests SET response_snapshot='{"answer":"late"}' WHERE id='request-1'`;
  await sql`UPDATE management_commands SET arguments='{"prompt":"late"}' WHERE id='command-1'`;
  await sql`INSERT INTO channel_sessions(id,connector_id,installation_tenant,actor_tenant,actor_id,chat_id,thread_id,project_id,principal_id,conversation_id)
    VALUES('late-channel-session','connector-1','tenant','tenant','alice','dm','','','p1',${conversation})`;
  await sql`INSERT INTO feedback_entries(id,category,title,source_kind,conversation_id,idempotency_scope,payload_relpath,payload_bytes,payload_sha256,created_at,updated_at)
    VALUES('feedback-late','tool','回答不准确','management_assistant',${conversation},'scope-late','feedback-late.json.gz',2,'sha',now(),now())`;
  await sql`INSERT INTO tool_result_files(file,owner,source,conversation_id,bytes,created_at,expires_at)
    VALUES('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','conversation-owner','tool:late',${conversation},2,now(),now()+interval '1 day')`;
  const reference = store.trajectories.append(store.trajectories.scopeOf({ id: 'late-turn', conversation_id: conversation }), 'log', 'record', {});
  await store.trajectories.indexed(reference);
  await sql`UPDATE management_conversation_purges SET state='retry',next_attempt_at=now() WHERE conversation_id=${conversation}`;
  assert.equal(await recoverConversationPurges(store), 1);
  const [job] = await sql`SELECT state,last_error FROM management_conversation_purges WHERE conversation_id=${conversation}`;
  assert.equal(job.state, 'completed');
  assert.equal(job.last_error, null);
  for (const [table, column, value] of [['management_messages', 'conversation_id', conversation], ['management_events', 'message_id', message], ['management_events', 'message_id', 'late-message'],
    ['service_harness_sessions', 'turn_id', message + ':digest'], ['service_harness_events', 'session_id', 'late-session'], ['feedback_entries', 'conversation_id', conversation],
    ['channel_sessions', 'conversation_id', conversation], ['tool_result_files', 'conversation_id', conversation], ['trajectory_files', 'conversation_id', conversation]]) {
    assert.equal(await count(store, 'SELECT count(*)::int AS n FROM ' + table + ' WHERE ' + column + '=$1', value), 0, table + '.' + column);
  }
  const [request] = await sql`SELECT request_snapshot,response_snapshot,request_ref,response_ref FROM model_requests WHERE id='request-1'`;
  assert.deepEqual([request.request_snapshot, request.response_snapshot, request.request_ref, request.response_ref], [null, null, null, null]);
  const [command] = await sql`SELECT arguments FROM management_commands WHERE id='command-1'`;
  assert.equal(command.arguments, '{}');
});

test('a purge whose files cannot be removed is retried, not completed', async t => {
  const f = await managementFixture(t), { h, admin } = f, store = h.store, sql = store.pg.sql;
  const { conversation, trajectory } = await conversationWithDerivedContent(f);
  const remove = store.trajectories.remove;
  store.trajectories.remove = async () => ['conversation: EACCES: permission denied'];
  try { assert.equal((await admin('/api/management/conversations/' + conversation, 'DELETE')).status, 204); }
  finally { store.trajectories.remove = remove; }
  const [job] = await sql`SELECT state,attempts,last_error FROM management_conversation_purges WHERE conversation_id=${conversation}`;
  assert.equal(job.state, 'retry');
  assert.equal(job.attempts, 1);
  assert.match(job.last_error, /^conversation_files_not_removed/);
  assert.equal(existsSync(trajectory), true, 'the file the first attempt could not remove is still there');
  // The next recovery run removes it and completes the job.
  await sql`UPDATE management_conversation_purges SET next_attempt_at=now() WHERE conversation_id=${conversation}`;
  assert.equal(await recoverConversationPurges(store), 1);
  const [done] = await sql`SELECT state,last_error FROM management_conversation_purges WHERE conversation_id=${conversation}`;
  assert.equal(done.state, 'completed');
  assert.equal(done.last_error, null);
  assert.equal(existsSync(trajectory), false);
});

test('an onboarding session of the retired flow does not stand in the way, and keeps its reference', async t => {
  const f = await managementFixture(t), { h, admin } = f, sql = h.store.pg.sql;
  const conversation = (await admin('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  const ts = new Date().toISOString();
  await sql`INSERT INTO onboarding_sessions(id,repository_id,conversation_id,state,created_by,created_at,updated_at)
    VALUES('session-open','101',${conversation},'open','p1',${ts},${ts})`;
  // The flow is retired: nothing runs in such a conversation (its scope answers 410 and it is never listed), so the
  // deletion goes through and the session row is left as it is, pointing at the tombstone.
  assert.equal((await admin('/api/management/conversations/' + conversation, 'DELETE')).status, 204);
  assert.equal((await admin('/api/management/conversations/' + conversation)).status, 404);
  const [row] = await sql`SELECT deleted_at FROM management_conversations WHERE id=${conversation}`;
  assert.ok(row.deleted_at);
  const [session] = await sql`SELECT conversation_id,state FROM onboarding_sessions WHERE id='session-open'`;
  assert.equal(session.conversation_id, conversation);
  assert.equal(session.state, 'open');
});
