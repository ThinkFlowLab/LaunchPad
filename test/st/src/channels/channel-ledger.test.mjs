import test from 'node:test';
import assert from 'node:assert/strict';
import { credentialExamples, maskedExamples } from '../../../fixtures/public-credentials.mjs';
import { openStore, seed, pgFault } from '../../../fixtures/store.mjs';
import { ChannelLedger } from '../../../../dist/channels/ledger.js';
import { ChannelHistorySync } from '../../../../dist/channels/history-sync.js';
import { ChannelHistoryError, ChannelRateLimitError } from '../../../../dist/channels/feishu.js';
import { channelFixture, envelope, post, finished, credentials, until } from '../../../fixtures/channel-fixture.mjs';
import { ChannelConnections } from '../../../../dist/channels/connections.js';
import { WSClient } from '@larksuiteoapi/node-sdk';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import { channelGet } from '../../../../dist/channels/repo.js';

const event = (overrides = {}) => ({ provider: 'feishu', connector_id: 'connector', connector_revision: 1, app_id: 'app', installation_tenant: 'tenant',
  actor_tenant: 'tenant', actor_id: 'alice', chat_id: 'group', chat_type: 'group', kind: 'message', event_id: 'event', message_id: 'm1',
  thread_id: '', content: 'first', created_at: Date.now(), ...overrides });
const message = (id, time = Date.now(), extras = {}) => ({ message_id: id, sender_id: 'alice', sender_tenant: 'tenant', sender_type: 'user', message_type: 'text',
  created_at: time, updated_at: time, content: id, raw_content: JSON.stringify({ text: id }), parent_id: '', root_id: '', thread_id: '', deleted: false, ...extras });
async function fixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 1)), ledger = new ChannelLedger(store);
  t.after(() => store.close());
  await seed(store, `INSERT INTO channel_connectors(id,provider,app_id,installation_tenant,bot_open_id,application_type,transport,credential_ref,enabled,revision,created_at)
    VALUES('connector','feishu','app','tenant','bot','enterprise','http','secret',1,1,0)`);
  const chat = await ledger.chat(event()); return { store, ledger, chat };
}

test('ledger has a stable installation/chat key across speakers, threads, projects, dates and connector revisions; chats and tenants stay isolated', async t => {
  const { store, ledger, chat } = await fixture(t);
  for (let i = 0; i < 140; i++) await ledger.accept(event({ message_id: 'message-' + i, actor_id: 'user-' + i % 3,
    connector_revision: i + 2, thread_id: 'thread-' + i % 2, created_at: 1000 + i * 86400000 }));
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_chats')).n, 1);
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_messages')).n, 140);
  assert.equal((await ledger.chat(event({ connector_id: 'rotated' }))).id, chat.id);
  assert.notEqual((await ledger.chat(event({ chat_id: 'dm', chat_type: 'p2p' }))).id, chat.id);
  assert.notEqual((await ledger.chat(event({ installation_tenant: 'other' }))).id, chat.id);
});

test('live edit and recall win over delayed history, recalls received before originals stay tombstoned and only affected topic shards are marked dirty', async t => {
  const { store, ledger, chat } = await fixture(t);
  await ledger.merge(chat, message('m', 10), 'history');
  await seed(store, 'INSERT INTO channel_chat_summaries VALUES(?,1,1,10,?, ?,?)', chat.id, 'm', '[]', 'sealed-placeholder');
  const seal = (id, title) => store.secrets.seal({ title, summary: title, key_points: [], decisions: [], open_questions: [], participants: [], message_ids: [] }, 'channel-topic-summary:' + chat.id + ':' + id);
  await seed(store, `INSERT INTO channel_topic_summaries(id,chat_id,window_id,authorization_fence,topic_date,start_time,end_time,first_message_id,last_message_id,window_start_time,window_end_time,window_first_message_id,window_last_message_id,message_count,needs_refresh,created_at,updated_at,payload)
    VALUES('s1',?,'w1','f1','2026-06-01',5,20,'m','m',5,20,'m','m',1,0,1,1,?),
          ('s2',?,'w2','f1','2026-06-01',100,200,'m2','m2',100,200,'m2','m2',1,0,1,1,?)`, chat.id, seal('s1', 'window 1'), chat.id, seal('s2', 'window 2'));
  await ledger.merge(chat, message('m', 10, { updated_at: 30, content: 'edited' }), 'live');
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_chat_summaries')).n, 0);
  assert.deepEqual({ ...(await channelGet(store, "SELECT needs_refresh,refresh_reason FROM channel_topic_summaries WHERE id='s1'")) }, { needs_refresh: 1, refresh_reason: 'edited' });
  assert.deepEqual({ ...(await channelGet(store, "SELECT needs_refresh,refresh_reason FROM channel_topic_summaries WHERE id='s2'")) }, { needs_refresh: 0, refresh_reason: null });
  await ledger.merge(chat, message('m', 10, { updated_at: 20, content: 'old' }), 'history');
  assert.equal((await ledger.query(chat.id)).messages[0].content, 'edited');
  await ledger.merge(chat, message('m', 10, { updated_at: 40, deleted: true }), 'live');
  assert.deepEqual({ ...(await channelGet(store, "SELECT needs_refresh,refresh_reason FROM channel_topic_summaries WHERE id='s1'")) }, { needs_refresh: 1, refresh_reason: 'recalled' });
  assert.deepEqual({ ...(await channelGet(store, "SELECT needs_refresh,refresh_reason FROM channel_topic_summaries WHERE id='s2'")) }, { needs_refresh: 0, refresh_reason: null });
  await ledger.merge(chat, message('m', 10, { updated_at: 90 }), 'history');
  await ledger.merge(chat, message('not-yet-seen', 50, { deleted: true, sender_id: '', sender_tenant: '' }), 'live');
  await ledger.merge(chat, message('not-yet-seen', 30, { sender_id: 'original-sender', thread_id: 'thread' }), 'history');
  const recalled = (await channelGet(store, "SELECT * FROM channel_messages WHERE message_id='not-yet-seen'"));
  assert.equal(recalled.sender_id, 'original-sender'); assert.equal(recalled.created_at, 30); assert.equal(recalled.thread_id, 'thread');
  const payload = store.secrets.open(recalled.payload, 'channel-message:' + chat.id + ':not-yet-seen');
  assert.equal(payload.content, ''); assert.equal(payload.raw_content, ''); assert.equal(payload.deleted, true);
  assert.ok((await ledger.query(chat.id)).messages.every(m => m.deleted && !m.resources));
  assert.equal((await ledger.query(chat.id)).messages[0].content, '[消息已撤回]');
});

test('edits, recalls, roster changes and backfill preserve the existing authorization revision and scope topic summary invalidation',async t=>{
  const {store,ledger,chat}=await fixture(t);
  // An upgraded deployment may already have any revision; resetting it would orphan fence-keyed private resources.
  await seed(store, 'UPDATE channel_chats SET context_revision=37 WHERE id=?',chat.id);
  const revision=async ()=>(await channelGet(store, 'SELECT context_revision FROM channel_chats WHERE id=?',chat.id)).context_revision;
  const seal=(id,title)=>store.secrets.seal({title,summary:title,key_points:[],decisions:[],open_questions:[],participants:[],message_ids:[]},'channel-topic-summary:'+chat.id+':'+id);
  await seed(store, `INSERT INTO channel_topic_summaries(id,chat_id,window_id,authorization_fence,topic_date,start_time,end_time,first_message_id,last_message_id,window_start_time,window_end_time,window_first_message_id,window_last_message_id,message_count,needs_refresh,created_at,updated_at,payload)
    VALUES('t1',?,'w1','f1','2026-06-01',10,100,'m1','m10',10,100,'m1','m10',2,0,1,1,?),
          ('t2',?,'w2','f1','2026-06-01',200,300,'m20','m30',200,300,'m20','m30',2,0,1,1,?)`,chat.id,seal('t1','early'),chat.id,seal('t2','later'));
  await ledger.merge(chat,message('original',10),'live');
  await ledger.merge(chat,message('original',10,{updated_at:30,content:'edited'}),'live');assert.equal((await revision()),37);
  await ledger.merge(chat,message('original',10,{updated_at:40,deleted:true}),'live');assert.equal((await revision()),37);
  // Roster changes must not rotate context_revision or clear/dirty topic summaries (#1508).
  await ledger.accept(event({kind:'audience_changed'}));assert.equal((await revision()),37);
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_topic_summaries WHERE chat_id=?',chat.id)).n,2);
  assert.equal((await channelGet(store, "SELECT needs_refresh FROM channel_topic_summaries WHERE id='t2'")).needs_refresh,0);
  // Reset t1 clean and check backfill dirties only t1, leaving t2 untouched.
  await seed(store, "UPDATE channel_topic_summaries SET needs_refresh=0,refresh_reason=NULL WHERE id='t1'");
  await ledger.merge(chat,message('backfill',20),'history');assert.equal((await revision()),37);
  assert.deepEqual({...(await channelGet(store, "SELECT needs_refresh,refresh_reason FROM channel_topic_summaries WHERE id='t1'"))},{needs_refresh:1,refresh_reason:'backfill'});
  assert.equal((await channelGet(store, "SELECT needs_refresh FROM channel_topic_summaries WHERE id='t2'")).needs_refresh,0);
  await ledger.merge(chat,message('early-recall',90,{deleted:true,sender_id:'',sender_tenant:''}),'live');
  await ledger.merge(chat,message('early-recall',50),'history');assert.equal((await revision()),37);
  // Hard boundary (bot_removed) rotates context_revision and purges all topic summaries.
  await ledger.accept(event({kind:'bot_removed'}));assert.equal((await revision()),38);
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_topic_summaries WHERE chat_id=?',chat.id)).n,0);
});

test('history catch-up update_time jitter on untouched text, image and post messages produces zero false-positive source updates (#1508)', async t => {
  const { store, ledger, chat } = await fixture(t);
  const seal = store.secrets.seal({ title: 'Active', summary: 'Active', key_points: [], decisions: [], open_questions: [], participants: [], message_ids: ['txt-1'] }, 'channel-topic-summary:' + chat.id + ':s1');
  await seed(store, `INSERT INTO channel_topic_summaries(id,chat_id,window_id,authorization_fence,topic_date,start_time,end_time,first_message_id,last_message_id,window_start_time,window_end_time,window_first_message_id,window_last_message_id,message_count,needs_refresh,created_at,updated_at,payload)
    VALUES('s1',?,'w1','f1','2026-06-01',1000,4000,'txt-1','post-1',1000,4000,'txt-1','post-1',3,0,1,1,?)`, chat.id, seal);
  await ledger.merge(chat, message('txt-1', 1000, { content: 'hello world', raw_content: JSON.stringify({ text: 'hello world', extra: 1 }) }), 'live');
  await ledger.merge(chat, message('img-1', 2000, { message_type: 'image', content: '[图片]', raw_content: JSON.stringify({ image_key: 'img_v3_123' }) }), 'live');
  await ledger.merge(chat, message('post-1', 3000, { message_type: 'post', content: 'Post Title\nPost Body', raw_content: JSON.stringify({ zh_cn: { title: 'Post Title', content: [[{ tag: 'text', text: 'Post Body' }]] } }) }), 'live');
  const revBefore = (await channelGet(store, 'SELECT revision FROM channel_chats WHERE id=?', chat.id)).revision;
  assert.equal((await ledger.sourceVersion(chat.id)), 0);

  // Feishu history catch-up returns later update_time (+180ms text, +2500ms image) and unwrapped single-locale post JSON.
  assert.equal(await ledger.merge(chat, message('txt-1', 1000, { updated_at: 1180, content: 'hello world', raw_content: JSON.stringify({ extra: 1, text: 'hello world' }) }), 'history'), false);
  assert.equal(await ledger.merge(chat, message('img-1', 2000, { updated_at: 4500, message_type: 'image', content: '[图片]', raw_content: JSON.stringify({ image_key: 'img_v3_123' }) }), 'history'), false);
  assert.equal(await ledger.merge(chat, message('post-1', 3000, { updated_at: 3220, message_type: 'post', content: 'Post Title\nPost Body', raw_content: JSON.stringify({ title: 'Post Title', content: [[{ tag: 'text', text: 'Post Body' }]] }) }), 'history'), false);

  assert.equal((await ledger.sourceVersion(chat.id)), 0);
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_source_updates WHERE chat_id=?', chat.id)).n, 0);
  assert.equal((await channelGet(store, 'SELECT revision FROM channel_chats WHERE id=?', chat.id)).revision, revBefore);
  assert.equal((await channelGet(store, "SELECT needs_refresh FROM channel_topic_summaries WHERE id='s1'")).needs_refresh, 0);
  // Metadata (updated_at) is still silently refreshed.
  assert.equal((await channelGet(store, "SELECT updated_at FROM channel_messages WHERE chat_id=? AND message_id='img-1'", chat.id)).updated_at, 4500);

  // Real visible content edit DOES record a source update and marks only the overlapping shard dirty.
  assert.equal(await ledger.merge(chat, message('txt-1', 1000, { updated_at: 5000, content: 'hello edited', raw_content: JSON.stringify({ text: 'hello edited' }) }), 'history'), true);
  assert.ok((await ledger.sourceVersion(chat.id)) > 0);
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_source_updates WHERE chat_id=?', chat.id)).n, 1);
  assert.deepEqual({ ...(await channelGet(store, "SELECT needs_refresh,refresh_reason FROM channel_topic_summaries WHERE id='s1'")) }, { needs_refresh: 1, refresh_reason: 'edited' });
});

test('history walks every chat and thread page without replaying instructions; cursor and fixed boundary survive a worker restart', async t => {
  const { store, ledger, chat } = await fixture(t), calls = [];
  const adapter = () => ({ history: async job => {
    calls.push({ ...job });
    if (job.container_type === 'thread') return { items: [message('thread-reply', 99, { thread_id: 'thread', parent_id: 'root' })], has_more: false, page_token: '' };
    const page = Number(job.page_token || 0), items = Array.from({ length: 50 }, (_, n) => message('m' + (page * 50 + n), page * 50 + n + 1,
      n === 0 && page === 0 ? { thread_id: 'thread', content: '/project 101 create task' } : {}));
    return { items, has_more: page < 2, page_token: String(page + 1) };
  } });
  await new ChannelHistorySync(store, ledger, adapter).tick();
  const checkpoint = (await channelGet(store, "SELECT * FROM channel_sync_jobs WHERE container_type='chat'"));
  assert.equal(checkpoint.page_token, '1'); assert.equal(checkpoint.pages, 1);
  const restarted = new ChannelHistorySync(store, ledger, adapter);
  await restarted.tick(); await restarted.tick();
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_messages')).n, 151);
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_inbox')).n, 0);
  assert.equal(copyGet(store, 'SELECT count(*) n FROM tasks').n, 0);
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_outbox')).n, 0);
  assert.ok(calls.filter(c => c.container_type === 'chat').every(c => c.end_time === checkpoint.end_time && c.start_time === 0));
  assert.equal((await ledger.diagnostics(chat.id)).sync_state, 'visible_range_complete');
  assert.ok((await ledger.diagnostics(chat.id)).gaps.some(g => g.reason === 'thread_time_boundary_unsupported'));
});

test('page content and cursor commit atomically; a failed cursor write rolls back message and thread discovery', async t => {
  const { store, ledger, chat } = await fixture(t);
  const crash = await pgFault(store, 'reject_cursor', 'UPDATE OF page_token ON channel_sync_jobs', 'fixture crash', "NEW.page_token='next'");
  const sync = new ChannelHistorySync(store, ledger, () => ({ history: async () => ({ items: [message('page', 1, { thread_id: 'thread' })], has_more: true, page_token: 'next' }) }));
  await sync.tick();
  assert.equal((await ledger.query(chat.id)).messages.length, 0);
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_sync_jobs')).n, 1);
  assert.equal((await channelGet(store, 'SELECT page_token FROM channel_sync_jobs')).page_token, '');
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_sync_cursors')).n, 0);
  await crash(); await seed(store, 'UPDATE channel_sync_jobs SET next_attempt=0');
  await sync.tick();
  assert.equal((await ledger.query(chat.id)).messages.length, 1);
  assert.equal((await channelGet(store, "SELECT page_token FROM channel_sync_jobs WHERE container_type='chat'")).page_token, 'next');
});

test('expired leases recover after a crash; active leases cannot be stolen by another worker', async t => {
  const { store, ledger } = await fixture(t);
  let calls = 0;
  const sync = new ChannelHistorySync(store, ledger, () => ({ history: async () => { calls++; return { items: [], has_more: false, page_token: '' }; } }));
  await seed(store, "UPDATE channel_sync_jobs SET state='running',lease_token='crashed',lease_until=?", Date.now() + 60000);
  await sync.tick(); assert.equal(calls, 0);
  await seed(store, 'UPDATE channel_sync_jobs SET lease_until=0');
  await sync.tick(); assert.equal(calls, 1);
  assert.equal((await channelGet(store, 'SELECT state FROM channel_sync_jobs')).state, 'complete');
});

test('database reopen preserves the exact cursor, boundary, messages and expired lease instead of starting over', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'feishu-history-restart-')), path = join(directory, 'state.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = Buffer.alloc(32, 1);
  let store = await openStore(path, key), ledger = new ChannelLedger(store);
  await seed(store, `INSERT INTO channel_connectors(id,provider,app_id,installation_tenant,bot_open_id,application_type,transport,credential_ref,enabled,revision,created_at)
    VALUES('connector','feishu','app','tenant','bot','enterprise','http','secret',1,1,0)`);
  const chat = await ledger.chat(event());
  await new ChannelHistorySync(store, ledger, () => ({ history: async () => ({ items: [message('before-crash')], has_more: true, page_token: 'persisted' }) })).tick();
  const original = (await channelGet(store, 'SELECT * FROM channel_sync_jobs'));
  await seed(store, "UPDATE channel_sync_jobs SET state='running',lease_token='crash',lease_until=1"); store.close();
  store = await openStore(path, key); ledger = new ChannelLedger(store); t.after(() => store.close());
  await new ChannelHistorySync(store, ledger, () => ({ history: async job => {
    assert.equal(job.page_token, 'persisted'); assert.equal(job.end_time, original.end_time);
    return { items: [message('before-crash'), message('after-restart')], has_more: false, page_token: '' };
  } })).tick();
  assert.equal((await ledger.query(chat.id)).messages.length, 2);
  assert.equal((await channelGet(store, 'SELECT pages FROM channel_sync_jobs')).pages, 2);
});

test('429 honors Retry-After, transient failures retry, permanent visibility errors remain blocked without false coverage', async t => {
  const { store, ledger, chat } = await fixture(t);
  let failure = new ChannelRateLimitError(7000), calls = 0;
  const sync = new ChannelHistorySync(store, ledger, () => ({ history: async () => { calls++; if (failure) throw failure; return { items: [], has_more: false, page_token: '' }; } }));
  const now = Date.now(); await sync.tick();
  let job = (await channelGet(store, 'SELECT * FROM channel_sync_jobs'));
  assert.equal(job.state, 'retry'); assert.ok(job.next_attempt >= now + 7000); assert.equal(job.covered_until, 0);
  await sync.tick(); assert.equal(calls, 1);
  failure = new Error('network'); await seed(store, 'UPDATE channel_sync_jobs SET next_attempt=0'); await sync.tick();
  assert.equal((await channelGet(store, 'SELECT state FROM channel_sync_jobs')).state, 'retry');
  failure = new ChannelHistoryError('channel_thread_invisible', true); await seed(store, 'UPDATE channel_sync_jobs SET next_attempt=0'); await sync.tick();
  assert.equal((await ledger.diagnostics(chat.id)).sync_state, 'blocked');
  assert.equal((await ledger.diagnostics(chat.id)).coverage[0].to, 0);
  failure = null; await sync.tick(); assert.equal(calls, 3);
  await ledger.resync(chat.id); await sync.tick(); assert.equal(calls, 4);
});

test('an unparsable history item time blocks the sync job instead of retrying that page hourly', async t => {
  const { store, ledger, chat } = await fixture(t);
  let calls = 0;
  const sync = new ChannelHistorySync(store, ledger, () => ({ history: async () => {
    calls++;
    // The adapter turns a bad item time into this permanent error (#792 follow-up); a blocked job is not retried.
    throw new ChannelHistoryError('channel_history_invalid', true);
  } }));
  await sync.tick();
  const job = (await channelGet(store, 'SELECT * FROM channel_sync_jobs'));
  assert.equal(job.state, 'blocked');
  assert.equal(job.last_error, 'channel_history_invalid');
  assert.equal((await ledger.diagnostics(chat.id)).sync_state, 'blocked');
  await seed(store, 'UPDATE channel_sync_jobs SET next_attempt=0');
  await sync.tick();
  assert.equal(calls, 1, 'a blocked job is never retried');
});

test('repeated and cycling pagination tokens stop the job instead of looping or importing a suspect page', async t => {
  for (const sequence of [['x', 'x'], ['x', 'y', 'x'], ['']]) {
    const { store, ledger, chat } = await fixture(t); let n = 0;
    const sync = new ChannelHistorySync(store, ledger, () => ({ history: async () => ({ items: [message('m' + n)], has_more: true, page_token: sequence[n++] }) }));
    for (let i = 0; i < sequence.length + 1; i++) await sync.tick();
    assert.equal((await channelGet(store, 'SELECT last_error FROM channel_sync_jobs')).last_error, 'channel_history_cursor_stalled');
    assert.equal((await ledger.query(chat.id)).messages.length, sequence.length - 1);
    assert.equal(n, sequence.length);
  }
});

test('a removed bot or changed connector while HTTP is in flight cannot commit a page or advance coverage', async t => {
  const { store, ledger, chat } = await fixture(t);
  const sync = new ChannelHistorySync(store, ledger, () => ({ history: async () => {
    await ledger.accept(event({ kind: 'bot_removed' }));
    return { items: [message('late')], has_more: false, page_token: '' };
  } }));
  await sync.tick();
  assert.equal((await ledger.query(chat.id)).messages.length, 0);
  assert.equal((await channelGet(store, 'SELECT state FROM channel_sync_jobs')).state, 'paused');
  assert.equal((await ledger.diagnostics(chat.id)).sync_state, 'removed');
});

test('local pagination searches decrypted safe text and metadata, hides sensitive payloads, preserves gaps and cleans derived state', async t => {
  const { store, ledger, chat } = await fixture(t);
  for (let i = 1; i <= 130; i++) await ledger.merge(chat, message('m' + String(i).padStart(3, '0'), i, { content: i % 2 ? 'old decision' : 'discussion', sender_id: i % 2 ? 'alice' : 'bob', parent_id: 'root' }), 'history');
  await ledger.merge(chat, message('secret', 131, { content: '确认绑定 fixture-confirmation', raw_content: JSON.stringify({ text: '确认绑定 fixture-confirmation' }) }), 'live');
  await ledger.merge(chat, message('key', 132, { content: 'password: fixture-password', raw_content: '{"password":"fixture-password"}' }), 'live');
  const first = (await ledger.query(chat.id, { limit: 50 })), second = (await ledger.query(chat.id, { limit: 50, cursor: first.next_cursor }));
  assert.equal(first.messages.length, 50); assert.equal(second.messages[0].message_id, 'm051');
  await assert.rejects(async () => ledger.query(chat.id, { keyword: 'decision', cursor: first.next_cursor }), /invalid_pagination/);
  assert.equal((await ledger.query(chat.id, { keyword: 'decision', from: 100, to: 130, sender_id: 'alice', reply_to: 'root' })).messages.length, 15);
  assert.equal((await ledger.query(chat.id, { message_id: 'secret' })).messages[0].sensitive, true);
  assert.doesNotMatch(JSON.stringify((await ledger.query(chat.id, { from: 131 }))), /fixture-confirmation/);
  assert.equal((await ledger.query(chat.id, { keyword: 'fixture-password' })).messages.length, 1);
  assert.ok((await ledger.query(chat.id)).gaps.length);
  const revision = (await channelGet(store, 'SELECT revision FROM channel_chats WHERE id=?', chat.id)).revision;
  await ledger.cleanup(chat.id, 100, revision);
  assert.equal((await ledger.query(chat.id)).messages[0].created_at, 100);
  const current = (await channelGet(store, 'SELECT * FROM channel_chats WHERE id=?', chat.id));
  assert.equal(await ledger.merge(current, message('m001', 1), 'history'), false);
  assert.ok((await ledger.query(chat.id)).gaps.some(g => g.reason === 'retention'));
});

test('history cleanup rejects invalid cutoffs and stale revisions without advancing retention or clearing chat data', async t => {
  const { store, ledger, chat } = await fixture(t);
  await ledger.merge(chat, message('old', 10), 'live');
  await seed(store, 'INSERT INTO channel_chat_summaries VALUES(?,1,1,10,?, ?,?)', chat.id, 'old', '[]', 'sealed-placeholder');
  const state = () => channelGet(store, 'SELECT revision,context_revision,retained_after FROM channel_chats WHERE id=?', chat.id);
  const original = await state();

  for (const before of [-1, 10.5, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(ledger.cleanup(chat.id, before, original.revision), { status: 400, code: 'channel_retention_invalid' });
  }
  await assert.rejects(ledger.cleanup(chat.id, 100, original.revision - 1), { status: 409, code: 'channel_revision_conflict' });

  assert.deepEqual(await state(), original);
  assert.deepEqual((await ledger.query(chat.id)).messages.map(row => row.message_id), ['old']);
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_chat_summaries WHERE chat_id=?', chat.id)).n, 1);
});

test('a failure inside cleanup rolls the rows back and keeps the selected conversations\' trajectory files on disk', async t => {
  const { store, ledger, chat } = await fixture(t);
  await ledger.merge(chat, message('old', 10), 'live');
  // A management conversation selected from the inbox, with a trajectory file of its own.
  await seed(store, `INSERT INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,conversation_id,created_at,context_revision)
    VALUES('inbox-1','connector','event-1','dedup-1',?,'completed','conversation-1',10,1)`,
    store.secrets.seal({ chat_id: 'group', installation_tenant: 'tenant', app_id: 'app', created_at: 10 }, 'channel-event:inbox-1'));
  const ref = store.trajectories.append(store.trajectories.scopeOf({ id: 'turn', conversation_id: 'conversation-1' }), 'log', 'record', {});
  await store.trajectories.indexed(ref);
  const file = join(store.trajectories.root, (await store.pg.sql`SELECT path FROM trajectory_files WHERE conversation_id='conversation-1'`)[0].path);
  assert.equal(existsSync(file), true);
  // An unreadable outbox payload fails the transaction after the conversation was selected.
  await seed(store, "INSERT INTO channel_outbox(id,connector_id,idempotency_key,payload,state,attempts,next_attempt,created_at) VALUES('outbox-1','connector','key-1','not-sealed','pending',0,0,10)");
  await assert.rejects(async () => ledger.cleanup(chat.id, 100, (await channelGet(store, 'SELECT revision FROM channel_chats WHERE id=?', chat.id)).revision), /invalid ciphertext/);
  assert.equal((await channelGet(store, "SELECT count(*) n FROM channel_messages WHERE chat_id=? AND created_at<100", chat.id)).n, 1, 'the message rows rolled back');
  assert.equal((await store.pg.sql`SELECT count(*)::int AS n FROM trajectory_files WHERE conversation_id='conversation-1'`)[0].n, 1, 'the trajectory row rolled back');
  assert.equal(existsSync(file), true, 'the trajectory file was never removed');
  assert.equal((await channelGet(store, 'SELECT retained_after FROM channel_chats WHERE id=?', chat.id)).retained_after, 0, 'the chat row rolled back');
});

test('explicit cleanup during an awaited history page fences that page and later full-resync pages', async t => {
  const { store, ledger, chat } = await fixture(t); let release, requested, calls = 0;
  await ledger.merge(chat, message('old', 10), 'live');
  const waiting = new Promise(r => { requested = r; });
  const response = new Promise(r => { release = r; });
  const sync = new ChannelHistorySync(store, ledger, () => ({ history: async () => {
    if (++calls === 1) { requested(); await response; }
    return { items: [message('old-' + calls, 20), message('retained-' + calls, 120)], has_more: calls === 1, page_token: calls === 1 ? 'second-page' : '' };
  } }));
  const work = sync.tick(); await waiting;
  await ledger.cleanup(chat.id, 100, (await channelGet(store, 'SELECT revision FROM channel_chats WHERE id=?', chat.id)).revision);
  release(); await work; await sync.tick();
  assert.equal(calls, 2); assert.equal((await channelGet(store, 'SELECT state FROM channel_sync_jobs')).state, 'complete');
  assert.deepEqual((await ledger.query(chat.id)).messages.map(m => m.message_id), ['retained-1', 'retained-2']);
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_messages WHERE created_at<100')).n, 0);
});

test('a resync while the first history page is awaited restarts the job for the request instead of committing that page', async t => {
  const { store, ledger, chat } = await fixture(t); let release, requested, calls = 0;
  const waiting = new Promise(r => { requested = r; }), response = new Promise(r => { release = r; });
  const sync = new ChannelHistorySync(store, ledger, () => ({ history: async () => {
    // The first page was asked for before the message existed; the sync requested afterwards must see it.
    if (++calls === 1) { requested(); await response; return { items: [], has_more: false, page_token: '' }; }
    return { items: [message('later', 50)], has_more: false, page_token: '' };
  } }));
  const work = sync.tick(); await waiting;
  await ledger.resync(chat.id, true);
  release(); await work;
  assert.deepEqual({ ...(await channelGet(store, 'SELECT state,pages,generation FROM channel_sync_jobs')) }, { state: 'pending', pages: 0, generation: 2 });
  await sync.tick();
  assert.equal(calls, 2); assert.equal((await channelGet(store, 'SELECT state FROM channel_sync_jobs')).state, 'complete');
  assert.deepEqual((await ledger.query(chat.id)).messages.map(m => m.message_id), ['later']);
  // A job past its first page keeps its cursor: a resync asked for meanwhile leaves it to finish.
  await seed(store, "UPDATE channel_sync_jobs SET state='pending',page_token='second-page'");
  await ledger.resync(chat.id, true);
  assert.equal((await channelGet(store, 'SELECT page_token FROM channel_sync_jobs')).page_token, 'second-page');
});

test('HTTP and SDK commit inbox, non-text/quiet/bot messages and sync discovery before ACK; a database error rolls everything back', async t => {
  const { h, id, service, wire } = await channelFixture(t);
  const attachment = envelope('', { message: { message_type: 'image', content: '{"image_key":"img_fixture"}', chat_type: 'group', chat_id: 'oc_media' } });
  const receipt = await post(h, id, attachment);
  assert.equal(receipt.status, 200); assert.equal(receipt.value.state, 'completed');
  const chat = (await channelGet(h.store, "SELECT id FROM channel_chats WHERE chat_id='oc_media'"));
  assert.equal((await channelGet(h.store, 'SELECT message_type FROM channel_messages WHERE chat_id=?', chat.id)).message_type, 'image');
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_sync_jobs WHERE chat_id=?', chat.id)).n, 1);
  assert.equal(wire.sent.length, 0);
  const diskFull = await pgFault(h.store, 'ledger_disk_full', 'INSERT ON channel_messages', 'fixture disk full');
  const before = (await channelGet(h.store, 'SELECT count(*) n FROM channel_inbox')).n;
  const failed = await post(h, id, envelope('not-committed'));
  assert.ok(failed.status >= 500); assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_inbox')).n, before);
  await seed(h.store, "UPDATE channel_connectors SET transport='websocket' WHERE id=?", id);
  let dispatcher;
  const sockets = new ChannelConnections(service, () => ({ start: async options => { dispatcher = options.eventDispatcher; }, close() {}, getConnectionStatus: () => ({ state: 'connected' }) }));
  t.after(() => sockets.close()); await sockets.reconcile();
  await assert.rejects(dispatcher.invoke(envelope('not-acked'), { needCheck: false }), /fixture disk full/);
  // Nothing of the event is committed; only its failure is recorded (#1399).
  assert.equal((await channelGet(h.store, "SELECT count(*) n FROM channel_inbox WHERE state<>'failed'")).n, before);
  assert.equal((await channelGet(h.store, "SELECT error FROM channel_inbox WHERE state='failed'")).error, 'channel_processing_failed');
  await diskFull();
  const accepted = await dispatcher.invoke(envelope('', { message: { message_type: 'file', content: '{"file_key":"file_fixture"}' } }), { needCheck: false });
  assert.equal(accepted.state, 'queued');
});

test('self mentions retain visible names and verified targets in text and rich posts without name-based addressing', async t => {
  const f = await channelFixture(t), adapter = f.service.adapter(f.service.connector(f.id));
  const mentions = [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'LaunchPad-Test' },
    { key: '@_user_10', id: { open_id: 'ou_peer' }, name: 'Alex' }];
  const event = content => envelope('', { message: { chat_id: 'oc_mentions', chat_type: 'group', content: JSON.stringify({ text: content }), mentions } });
  const only = adapter.normalize(event('@_user_1'));
  assert.equal(only.content, '@LaunchPad-Test'); assert.equal(only.command_text, ''); assert.equal(only.addressed, true);
  assert.deepEqual(only.mentions[0], { key: '@_user_1', actor_id: 'ou_bot', name: 'LaunchPad-Test', is_self: true });
  assert.equal(adapter.normalize(event('@_user_10 问 @_user_1')).content, '@Alex 问 @LaunchPad-Test');
  for (const suffix of ['please check', '123', '_please']) {
    assert.equal(adapter.normalize(event('@_user_1' + suffix)).content, '@LaunchPad-Test' + suffix);
    assert.equal(adapter.normalize(event('@_user_1' + suffix)).command_text, suffix);
  }
  const binding = adapter.normalize(event('@_user_1 /bind'));
  assert.equal(binding.content, '@LaunchPad-Test /bind'); assert.equal(binding.command_text.trim(), '/bind');
  const postMessage = event(''); postMessage.event.message.message_type = 'post';
  postMessage.event.message.content = JSON.stringify({ zh_cn: { content: [[{ tag: 'at', user_id: 'ou_bot' }, { tag: 'text', text: ' 请回复 ' }, { tag: 'at', user_id: '@_user_10' }]] } });
  assert.equal(adapter.normalize(postMessage).content, '@LaunchPad-Test 请回复 @Alex');
  for (const member of [[], [{ key: '@_user_1', id: { open_id: 'ou_peer' }, name: 'LaunchPad-Test' }]]) {
    const spoof = event('@LaunchPad-Test'); spoof.event.message.mentions = member;
    assert.equal(adapter.normalize(spoof).addressed, false, 'literal text or another account with the same name cannot address the bot');
  }
  mentions[0].name = '@_user_10';
  assert.equal(adapter.normalize(event('@_user_1')).content, '@@_user_10', 'replacement names are not expanded again');
  assert.equal(adapter.normalize(postMessage).content, '@@_user_10 请回复 @Alex');
});

test('binding commands adjacent to self mentions stay sensitive in live and historical text and rich posts', async t => {
  const f = await channelFixture(t), adapter = f.service.adapter(f.service.connector(f.id));
  for (const type of ['text', 'post']) for (const text of [
    '/bind K7M9-P2XR', '/reauth K7M9P2XR', '绑定 K7M9-P2XR', '重新绑定 K7M9-P2XR',
    '/confirm FSB-ABCDEFGH12', '确认绑定 FSB-ABCDEFGH12', '重新认证 FSB-ABCDEFGH12',
  ]) {
    const raw = JSON.stringify(type === 'text' ? { text: '@_user_1' + text }
      : { zh_cn: { content: [[{ tag: 'at', user_id: '@_user_1' }, { tag: 'text', text }]] } });
    const mentions = [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'LaunchPad-Test' }];
    const live = adapter.normalize(envelope('', { message: { chat_id: 'oc_binding_mentions', message_type: type, content: raw, mentions } }));
    assert.equal(live.command_text, text);
    const chat = await f.service.ledger.accept(live);
    f.wire.state.history = () => Response.json({ code: 0, data: { items: [{ message_id: 'history-' + live.message_id, msg_type: type,
      body: { content: raw }, mentions: [{ key: '@_user_1', id: 'ou_bot', id_type: 'open_id', name: 'LaunchPad-Test' }],
      sender: { id: live.actor_id, sender_type: 'user', tenant_key: live.actor_tenant }, create_time: String(live.created_at) }], has_more: false } });
    const history = await adapter.history({ container_type: 'chat', container_id: chat.chat_id, start_time: 0, end_time: Date.now() });
    assert.equal(history.items[0].command_text, text);
    await f.service.ledger.merge(chat, history.items[0], 'history');
    for (const id of [live.message_id, history.items[0].message_id]) {
      const stored = (await channelGet(f.h.store, 'SELECT sensitive FROM channel_messages WHERE chat_id=? AND message_id=?', chat.id, id));
      assert.equal(stored.sensitive, 1, type + ' ' + text + ' ' + id);
      const view = (await f.service.ledger.query(chat.id, { message_id: id })).messages[0];
      assert.equal(view.content, '[敏感消息已隐藏]');
      assert.equal(view.mentions, undefined); assert.equal(view.command_text, undefined);
    }
    await f.service.ledger.merge(chat, { ...history.items[0], deleted: true }, 'live');
    const id = history.items[0].message_id;
    const sealed = (await channelGet(f.h.store, 'SELECT payload FROM channel_messages WHERE chat_id=? AND message_id=?', chat.id, id)).payload;
    const recalled = f.h.store.secrets.open(sealed, 'channel-message:' + chat.id + ':' + id);
    assert.equal(recalled.command_text, ''); assert.equal(recalled.raw_content, ''); assert.deepEqual(recalled.mentions, []);
  }
});

test('history mentions use the same names as live ingress and disappear from recalled or sensitive local views', async t => {
  const f = await channelFixture(t), adapter = f.service.adapter(f.service.connector(f.id));
  const raw = JSON.stringify({ text: '@_user_1' });
  f.wire.state.history = () => Response.json({ code: 0, data: { items: [{ message_id: 'history-mention', msg_type: 'text',
    body: { content: raw }, mentions: [{ key: '@_user_1', id: 'ou_bot', id_type: 'open_id', name: 'LaunchPad-Test' }],
    sender: { id: 'ou_alice', sender_type: 'user', tenant_key: 'actor-tenant' }, create_time: String(Date.now()) }], has_more: false } });
  const history = await adapter.history({ container_type: 'chat', container_id: 'oc_mentions', start_time: 0, end_time: Date.now() });
  assert.equal(history.items[0].content, '@LaunchPad-Test'); assert.equal(history.items[0].mentions[0].is_self, true);
  const chat = await f.service.ledger.chat(adapter.normalize(envelope('seed', { message: { chat_id: 'oc_mentions', chat_type: 'group' } })));
  await f.service.ledger.merge(chat, history.items[0], 'history');
  assert.equal((await f.service.ledger.query(chat.id, { message_id: 'history-mention' })).messages[0].mentions[0].name, 'LaunchPad-Test');
  await f.service.ledger.merge(chat, { ...history.items[0], message_id: 'sensitive-mention', content: '/confirm fixture-confirmation', raw_content: JSON.stringify({ text: '/confirm fixture-confirmation' }) }, 'history');
  assert.equal((await f.service.ledger.query(chat.id, { message_id: 'sensitive-mention' })).messages[0].mentions, undefined);
  await f.service.ledger.merge(chat, { ...history.items[0], deleted: true }, 'live');
  const recalled = (await f.service.ledger.query(chat.id, { message_id: 'history-mention' })).messages[0];
  assert.equal(recalled.content, '[消息已撤回]'); assert.equal(recalled.mentions, undefined);
  const payload = (await channelGet(f.h.store, 'SELECT payload FROM channel_messages WHERE chat_id=? AND message_id=?', chat.id, 'history-mention')).payload;
  assert.deepEqual(f.h.store.secrets.open(payload, 'channel-message:' + chat.id + ':history-mention').mentions, []);
});

test('official history protocol uses max pages and thread containers; queries make zero provider requests including on misses', async t => {
  const { h, id, service, wire, admin } = await channelFixture(t);
  service.close();
  const e = envelope('local only', { message: { chat_type: 'group', chat_id: 'oc_history', thread_id: 'omt_thread' } });
  await post(h, id, e);
  const chat = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_history'"));
  const job = (await channelGet(h.store, "SELECT * FROM channel_sync_jobs WHERE chat_id=? AND container_type='chat'", chat.id));
  const plainReply = service.adapter(service.connector(id)).normalize(envelope('ordinary reply', { message: { root_id: 'om_root', parent_id: 'om_parent' } }));
  assert.equal(plainReply.root_id, 'om_root'); assert.equal(plainReply.thread_id, '');
  const rich = service.adapter(service.connector(id)).normalize(envelope('', { message: { message_type: 'post', content: '{"zh_cn":{"title":"Decision","content":[[{"tag":"text","text":"Use the approved plan"}]]}}' } }));
  assert.equal(rich.content, 'Decision\nUse the approved plan');
  const long = 'complete text '.repeat(2000);
  assert.equal(service.adapter(service.connector(id)).normalize(envelope(long)).content, long);
  await service.adapter(service.connector(id)).history(job);
  const request = new URL(wire.state.historyRequests[0]);
  assert.equal(request.searchParams.get('page_size'), '50'); assert.equal(request.searchParams.get('sort_type'), 'ByCreateTimeAsc');
  assert.equal(Number(request.searchParams.get('end_time')), job.end_time);
  const thread = (await channelGet(h.store, "SELECT * FROM channel_sync_jobs WHERE chat_id=? AND container_type='thread'", chat.id));
  await service.adapter(service.connector(id)).history(thread);
  const threadRequest = new URL(wire.state.historyRequests[1]);
  assert.equal(threadRequest.searchParams.get('container_id_type'), 'thread'); assert.equal(threadRequest.searchParams.has('end_time'), false);
  const count = wire.state.authStarted;
  assert.equal((await admin(`/api/channels/admin/conversations/${chat.id}/messages?keyword=local`)).value.messages.length, 1);
  assert.equal((await admin(`/api/channels/admin/conversations/${chat.id}/messages?message_id=missing`)).value.messages.length, 0);
  assert.equal(wire.state.authStarted, count);
  assert.equal(wire.state.historyRequests.length, 2);
  assert.equal((await admin('/api/channels/chats?connector_id=' + id)).value.chats.length, 1);
});

test('official SDK frame ACK is 500 on transaction failure and 200 only after ledger and inbox are committed', async t => {
  const { h, id, service } = await channelFixture(t); service.close();
  await seed(h.store, "UPDATE channel_connectors SET transport='websocket' WHERE id=?", id);
  let sdk; const replies = [];
  const sockets = new ChannelConnections(service, options => {
    sdk = new WSClient(options);
    sdk.start = async args => { sdk.eventDispatcher = args.eventDispatcher; };
    sdk.sendMessage = data => replies.push(JSON.parse(new TextDecoder().decode(data.payload)));
    return sdk;
  }); t.after(() => sockets.close()); await sockets.reconcile();
  const e = envelope('persist-before-ack', { message: { chat_type: 'group' } });
  const frame = { headers: Object.entries({ message_id: 'frame-1', sum: '1', seq: '0', type: 'event', trace_id: 'trace-fixture' }).map(([key, value]) => ({ key, value })),
    payload: new TextEncoder().encode(JSON.stringify(e)) };
  const diskFull = await pgFault(h.store, 'frame_disk_full', 'INSERT ON channel_messages', 'fixture disk full');
  await sdk.handleEventData(frame);
  // Only the failure is recorded (#1399), under its own key: the redelivered frame below is still accepted.
  assert.equal(replies[0].code, 500); assert.equal((await channelGet(h.store, "SELECT count(*) n FROM channel_inbox WHERE state<>'failed'")).n, 0);
  assert.equal((await channelGet(h.store, "SELECT count(*) n FROM channel_inbox WHERE state='failed'")).n, 1);
  await diskFull();
  await sdk.handleEventData(frame);
  assert.equal(replies[1].code, 200); assert.equal((await channelGet(h.store, "SELECT count(*) n FROM channel_inbox WHERE state<>'failed'")).n, 1);
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_messages')).n, 1);
});

test('bot join starts only local recording and visible-history work; project access alone cannot read a chat', async t => {
  const { h, id, service, wire, admin, member, requests } = await channelFixture(t);
  service.historySync.close();
  const before = copyGet(h.store, 'SELECT count(*) n FROM scoped_grants').n;
  const joined = envelope(); joined.header.event_type = 'im.chat.member.bot.added_v1'; joined.event = { chat_id: 'oc_joined' };
  const receipt = await post(h, id, joined);
  assert.equal(receipt.status, 200);
  const chat = (await channelGet(h.store, "SELECT * FROM channel_chats WHERE chat_id='oc_joined'"));
  assert.equal((await channelGet(h.store, 'SELECT state FROM channel_sync_jobs WHERE chat_id=?', chat.id)).state, 'pending');
  await finished(h, receipt.value.operation_id);
  await until(() => wire.sent.length > 0);
  assert.equal(requests.length, 0);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM scoped_grants').n, before);
  assert.equal((await channelGet(h.store, 'SELECT count(*) n FROM channel_service_bindings')).n, 0);
  assert.ok(JSON.stringify(wire.sent[0].content).includes('另行启用'));
  // #21: the join card carries a deep link to this group's binding page, not just a hint to find the page.
  const sentText = JSON.stringify(wire.sent[0].content);
  assert.ok(sentText.includes(`[为这个群创建绑定](https://console.example.test/#/identity/feishu/groups/${chat.id})`), sentText);
  const user = await member('history-project-reader', { repository_ids: ['101'] });
  assert.equal((await user.client('/api/channels/chats')).status, 403);
  assert.equal((await user.client(`/api/channels/chats/${chat.id}/messages`)).status, 403);
  assert.equal((await user.client(`/api/channels/chats/${chat.id}/sync`, 'POST', {})).status, 403);
  assert.equal((await admin(`/api/channels/chats/${chat.id}/messages`)).status, 200);
});

test('Feishu sends, replies and edits mask registered and self-identifying values inside message content', async t => {
  const { wire, service, id } = await channelFixture(t), adapter = service.adapter(service.connector(id));
  const sample = '密码: test_value\\n-----BEGIN CERTIFICATE-----';
  const content = { text: [sample, credentials.app_secret, Buffer.from('fixture-provider-key').toString('base64'),
    'fixture-only-access-token', 'sk-'+'X'.repeat(20), credentialExamples, 'tail'].join(' | ') };
  const delivery = {receive_id:'oc_fixture',receive_id_type:'chat_id',content};
  await adapter.send(delivery,'send');
  await adapter.send({...delivery,reply_to:'om_source'},'reply');
  await adapter.update({...delivery,message_id:'om_edit'});
  assert.deepEqual(wire.sent.map(item => item.content.text),Array(3).fill(sample+' | [REDACTED] | [REDACTED] | [REDACTED] | [REDACTED] | '+maskedExamples+' | tail'));
});

test('ordinary binding questions and JSON remain visible while actual binding commands stay private',async t=>{
  const f=await channelFixture(t),adapter=f.service.adapter(f.service.connector(f.id));
  for(const [index,text] of ['@bot 绑定','绑定 是什么意思','重新认证 失败了怎么办','How do I pass a bearer token to the API?','This adds basic validation','const token = readToken();','max_tokens: 8192','{\n  "analysis": "ordinary",\n  "token": "word"\n}'].entries()) {
    const incoming=adapter.normalize(envelope('',{message:{message_id:'ordinary-'+index,content:JSON.stringify({text})}}));
    const chat=await f.service.ledger.accept(incoming),view=(await f.service.ledger.query(chat.id,{message_id:incoming.message_id})).messages[0];
    assert.equal(view.sensitive,false,text);assert.equal(view.content,text);
  }
});

test('a history clean removes what a conversation deletion removes and leaves a tombstone the chat no longer uses', async t => {
  const { store, ledger, chat } = await fixture(t), sql = store.pg.sql;
  await ledger.merge(chat, message('old', 10), 'live');
  await sql`INSERT INTO management_conversations(id,principal_id,tenant_id,scope,created_at,title) VALUES('conversation-1','p1','','platform',now(),'旧会话')`;
  // Every message of it is older than the cutoff, so the clean deletes the conversation as a deletion does.
  await sql`INSERT INTO management_messages(id,conversation_id,source_message,input,state,authorization_revision,created_at,updated_at)
    VALUES('message-1','conversation-1','feishu:inbox-1','{"content":"secret"}','completed',1,${new Date(50)},${new Date(50)})`;
  await sql`INSERT INTO management_events(message_id,type,data,created_at) VALUES('message-1','reply','{"text":"secret"}',now())`;
  await sql`INSERT INTO service_role_own_tasks(id,service_role_id,owner_kind,owner_id,principal_id,fence,title,state,history,created_at,updated_at)
    VALUES('own-1','management-assistant','management','conversation-1','p1','fence','整理进展','running','[]',1,1)`;
  await sql`INSERT INTO channel_sessions(id,connector_id,installation_tenant,actor_tenant,actor_id,chat_id,thread_id,project_id,principal_id,conversation_id)
    VALUES('session-1','connector','tenant','tenant','alice','dm','','','p1','conversation-1')`;
  await sql`INSERT INTO channel_schedules(id,chat_id,kind,owner_id,created_by,name,prompt,timezone,start_at,state,revision,conversation_id,created_at,updated_at)
    VALUES('schedule-1',${chat.id},'personal','p1','p1','日报','汇总进展','Asia/Shanghai',1,'active',1,'conversation-1',1,1)`;
  await seed(store, `INSERT INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,conversation_id,created_at,context_revision)
    VALUES('inbox-1','connector','event-1','dedup-1',?,'completed','conversation-1',10,1)`,
    store.secrets.seal({ chat_id: 'group', installation_tenant: 'tenant', app_id: 'app', created_at: 10 }, 'channel-event:inbox-1'));
  await ledger.cleanup(chat.id, 100, (await channelGet(store, 'SELECT revision FROM channel_chats WHERE id=?', chat.id)).revision);
  // The same derived content a deletion removes is gone, and the conversation is a tombstone.
  assert.equal((await sql`SELECT count(*)::int AS n FROM management_messages WHERE conversation_id='conversation-1'`)[0].n, 0);
  assert.equal((await sql`SELECT count(*)::int AS n FROM management_events WHERE message_id='message-1'`)[0].n, 0);
  assert.equal((await sql`SELECT count(*)::int AS n FROM service_role_own_tasks WHERE owner_id='conversation-1'`)[0].n, 0);
  const [tombstone] = await sql`SELECT deleted_at,title FROM management_conversations WHERE id='conversation-1'`;
  assert.ok(tombstone.deleted_at); assert.equal(tombstone.title, null);
  // The chat and its timer no longer point at it: the next message or run starts a new conversation.
  assert.equal((await channelGet(store, 'SELECT count(*) n FROM channel_sessions WHERE conversation_id=?', 'conversation-1')).n, 0);
  assert.equal((await channelGet(store, 'SELECT conversation_id FROM channel_schedules WHERE id=?', 'schedule-1')).conversation_id, null);
  assert.equal((await channelGet(store, 'SELECT conversation_id FROM channel_inbox WHERE id=?', 'inbox-1')).conversation_id, null);
  assert.equal((await sql`SELECT state FROM management_conversation_purges WHERE conversation_id='conversation-1'`)[0].state, 'completed');
});

test('a history clean keeps a management conversation that is still in use and strips only what it holds from before the cutoff', async t => {
  const { store, ledger, chat } = await fixture(t), sql = store.pg.sql, old = new Date(50), recent = new Date();
  await ledger.merge(chat, message('old', 10), 'live');
  const conversation = (id, title) => sql`INSERT INTO management_conversations(id,principal_id,tenant_id,scope,created_at,title) VALUES(${id},'p1','','platform',now(),${title})`;
  const turn = (id, owner, source, at, state = 'completed') => sql`INSERT INTO management_messages(id,conversation_id,source_message,input,state,authorization_revision,created_at,updated_at)
    VALUES(${id},${owner},${source},${JSON.stringify({ source_message: source, content: 'secret ' + id })},${state},1,${at},${at})`;
  const event = (message, type) => sql`INSERT INTO management_events(message_id,type,data,created_at) VALUES(${message},${type},${JSON.stringify({ text: 'secret ' + message })},now())`;
  // A management turn's ledger row carries its message's source_message, not its id.
  const request = (id, owner, source) => sql`INSERT INTO model_requests(id,request_id,model_id,model_name,requested_at,state,conversation_id,source_message,request_snapshot,response_snapshot,request_ref,response_ref)
    VALUES(${id},${id},'model-1','fixture',now(),'succeeded',${owner},${source},'{"prompt":"secret"}','{"answer":"secret"}','ref://request','ref://response')`;
  const receipt = (id, owner, createdAt) => sql`INSERT INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,conversation_id,created_at,context_revision)
    VALUES(${id},'connector',${'event-' + id},${'dedup-' + id},${store.secrets.seal({ chat_id: 'group', installation_tenant: 'tenant', app_id: 'app', created_at: createdAt }, 'channel-event:' + id)},'completed',${owner},${createdAt},1)`;
  await conversation('conversation-used', '仍在用的会话');
  await turn('used-old', 'conversation-used', 'feishu:used-old', old, 'running'); await event('used-old', 'reply');
  await turn('used-new', 'conversation-used', 'feishu:used-new', recent); await event('used-new', 'reply');
  await request('request-used-old', 'conversation-used', 'feishu:used-old'); await request('request-used-new', 'conversation-used', 'feishu:used-new');
  await receipt('inbox-used', 'conversation-used', 10);
  await sql`INSERT INTO channel_sessions(id,connector_id,installation_tenant,actor_tenant,actor_id,chat_id,thread_id,project_id,principal_id,conversation_id)
    VALUES('session-used','connector','tenant','tenant','alice','dm','','','p1','conversation-used')`;
  await sql`INSERT INTO channel_schedules(id,chat_id,kind,owner_id,created_by,name,prompt,timezone,start_at,state,revision,conversation_id,created_at,updated_at)
    VALUES('schedule-used',${chat.id},'personal','p1','p1','日报','汇总进展','Asia/Shanghai',1,'active',1,'conversation-used',1,1)`;
  // What the conversation keeps on disk: the trajectory files of both turns and a tool result on either side of the cutoff.
  const turnFile = async (id, owner) => {
    const scope = store.trajectories.scopeOf({ id, conversation_id: owner }), ref = store.trajectories.append(scope, 'log', 'record', { text: 'secret ' + id });
    store.trajectories.close(scope.key); await store.trajectories.settle();
    return { ref, path: join(store.trajectories.root, String((await sql`SELECT path FROM trajectory_files WHERE id=${ref.split(':')[0]}`)[0].path)) };
  };
  const results = store.trajectories.results;
  const oldFile = await turnFile('used-old', 'conversation-used'), newFile = await turnFile('used-new', 'conversation-used');
  const oldResult = await results.saveText('role-a', store.trajectories.scopeOf({ id: 'used-old', conversation_id: 'conversation-used' }), 'old', 'secret result');
  const newResult = await results.saveText('role-a', store.trajectories.scopeOf({ id: 'used-new', conversation_id: 'conversation-used' }), 'new', 'kept result');
  await sql`UPDATE tool_result_files SET created_at=${old} WHERE file=${oldResult.file.slice(7)}`;
  // A title request of the older turn, made after the cutoff: its body is derived from the older message.
  await sql`INSERT INTO model_requests(id,request_id,model_id,model_name,requested_at,state,conversation_id,request_ref)
    VALUES('request-used-title','title','model-1','fixture',now(),'succeeded','conversation-used',${oldFile.ref})`;
  // Only a receipt of this chat that is not older than the cutoff keeps a conversation whose messages are all older.
  await conversation('conversation-receipt', '有新回执的会话');
  await turn('receipt-old', 'conversation-receipt', 'feishu:receipt-old', old); await event('receipt-old', 'reply');
  await request('request-receipt-old', 'conversation-receipt', 'feishu:receipt-old');
  const receiptFile = await turnFile('receipt-old', 'conversation-receipt');
  await receipt('inbox-receipt', 'conversation-receipt', Date.now());
  // Nothing of this one is newer than the cutoff: it is deleted as a deletion deletes it.
  await conversation('conversation-old', '旧会话');
  await turn('old-1', 'conversation-old', 'feishu:old-1', old); await event('old-1', 'reply');
  await request('request-old-1', 'conversation-old', 'feishu:old-1');
  await receipt('inbox-old', 'conversation-old', 10);

  await ledger.cleanup(chat.id, 1000, (await channelGet(store, 'SELECT revision FROM channel_chats WHERE id=?', chat.id)).revision);

  // The conversation that is still in use is no tombstone: it keeps its title, its bindings and its files.
  const [used] = await sql`SELECT deleted_at,title FROM management_conversations WHERE id='conversation-used'`;
  assert.equal(used.deleted_at, null); assert.equal(used.title, '仍在用的会话');
  assert.equal((await channelGet(store, 'SELECT conversation_id FROM channel_sessions WHERE id=?', 'session-used')).conversation_id, 'conversation-used');
  assert.equal((await channelGet(store, 'SELECT conversation_id FROM channel_schedules WHERE id=?', 'schedule-used')).conversation_id, 'conversation-used');
  assert.equal((await sql`SELECT count(*)::int AS n FROM management_conversation_purges WHERE conversation_id='conversation-used'`)[0].n, 0);
  // What the older turn left on disk goes, the newer turn's files stay.
  assert.equal(existsSync(oldFile.path), false, 'the older turn\'s trajectory file is gone');
  assert.equal(existsSync(newFile.path), true, 'the newer turn\'s trajectory file stays');
  assert.equal((await sql`SELECT count(*)::int AS n FROM trajectory_files WHERE conversation_id='conversation-used'`)[0].n, 1);
  assert.equal(existsSync(results.path(oldResult.file.slice(7), 'role-a')), false);
  assert.equal((await results.read('role-a', oldResult.file)).error, 'tool_result_not_found');
  assert.equal((await results.read('role-a', newResult.file)).content, 'kept result');
  // Its older message keeps only its source, and the turn that was running is interrupted; the newer one is untouched.
  const [older] = await sql`SELECT input,state FROM management_messages WHERE id='used-old'`;
  assert.deepEqual(JSON.parse(older.input), { source_message: 'feishu:used-old', content: '本地保留范围已清理。' });
  assert.equal(older.state, 'interrupted');
  assert.equal((await sql`SELECT count(*)::int AS n FROM management_events WHERE message_id='used-old'`)[0].n, 0);
  const [newer] = await sql`SELECT input,state FROM management_messages WHERE id='used-new'`;
  assert.deepEqual(JSON.parse(newer.input), { source_message: 'feishu:used-new', content: 'secret used-new' });
  assert.equal(newer.state, 'completed');
  assert.equal((await sql`SELECT count(*)::int AS n FROM management_events WHERE message_id='used-new'`)[0].n, 1);
  // The bodies of the requests the older message made go; the newer message's stay.
  const bodies = await sql`SELECT id,request_snapshot,response_snapshot,request_ref,response_ref FROM model_requests WHERE conversation_id='conversation-used' ORDER BY id`;
  assert.deepEqual(bodies.map(row => [row.id, row.request_snapshot, row.response_snapshot, row.request_ref, row.response_ref]),
    [['request-used-new', '{"prompt":"secret"}', '{"answer":"secret"}', 'ref://request', 'ref://response'], ['request-used-old', null, null, null, null],
      ['request-used-title', null, null, null, null]]);
  // The conversation a receipt of this chat still names is kept the same way.
  const [kept] = await sql`SELECT deleted_at FROM management_conversations WHERE id='conversation-receipt'`;
  assert.equal(kept.deleted_at, null);
  assert.equal((await sql`SELECT input FROM management_messages WHERE id='receipt-old'`)[0].input, '{"source_message":"feishu:receipt-old","content":"本地保留范围已清理。"}');
  assert.equal((await sql`SELECT count(*)::int AS n FROM management_events WHERE message_id='receipt-old'`)[0].n, 0);
  assert.equal((await sql`SELECT count(*)::int AS n FROM model_requests WHERE conversation_id='conversation-receipt' AND num_nonnulls(request_snapshot,response_snapshot,request_ref,response_ref)>0`)[0].n, 0);
  assert.equal(existsSync(receiptFile.path), false, 'nothing of its only turn is left on disk');
  // The one that holds nothing newer is a tombstone without messages.
  const [gone] = await sql`SELECT deleted_at FROM management_conversations WHERE id='conversation-old'`;
  assert.ok(gone.deleted_at);
  assert.equal((await sql`SELECT count(*)::int AS n FROM management_messages WHERE conversation_id='conversation-old'`)[0].n, 0);
  assert.equal((await sql`SELECT count(*)::int AS n FROM management_events WHERE message_id='old-1'`)[0].n, 0);
  assert.equal((await sql`SELECT state FROM management_conversation_purges WHERE conversation_id='conversation-old'`)[0].state, 'completed');
});
