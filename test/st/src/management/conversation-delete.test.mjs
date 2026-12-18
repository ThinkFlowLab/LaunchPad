// Deleting a management conversation (#56): what it removes, what it keeps, who may ask, and what a turn that is
// running does when its conversation goes away.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { managementFixture, settled } from '../../../fixtures/management-fixture.mjs';
import { feedbackFilePath } from '../../../../dist/feedback/storage.js';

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
  let release;
  modelState.gate = new Promise(resolve => { release = resolve; });
  const conversation = (await admin('/api/management/conversations', 'POST', { scope: 'project:101' })).value.conversation.id;
  const message = (await admin('/api/management/conversations/' + conversation + '/messages', 'POST', { source_message: 'fixture-fenced', content: '任务为什么没继续' })).value.id;
  // The model has the turn; the conversation goes away underneath it.
  while (!(await sql`SELECT 1 FROM management_messages WHERE id=${message} AND state='running'`).length) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await admin('/api/management/conversations/' + conversation, 'DELETE')).status, 204);
  release();
  for (let i = 0; i < 200 && (await sql`SELECT 1 FROM management_messages WHERE id=${message}`).length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  // What the turn wrote later found no message and no conversation: nothing came back.
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM management_messages WHERE conversation_id=$1', conversation), 0);
  assert.equal(await count(store, 'SELECT count(*)::int AS n FROM management_events WHERE message_id=$1', message), 0);
  const [row] = await sql`SELECT deleted_at FROM management_conversations WHERE id=${conversation}`;
  assert.ok(row.deleted_at);
  assert.equal((await admin('/api/management/conversations/' + conversation + '/messages', 'POST', { source_message: 'after-fence', content: '在吗' })).status, 404);
  // The control plane still answers.
  assert.equal((await admin('/api/management/conversations')).status, 200);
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
