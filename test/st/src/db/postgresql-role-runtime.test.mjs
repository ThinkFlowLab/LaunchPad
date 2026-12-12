import test from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../../../../dist/db/database.js';
import { Store } from '../../../../dist/storage/database.js';
import { collectTaskRoleResult, reserveRoleSequence } from '../../../../dist/roles/repo/runtime.js';
import { claimConversationTurn, finishConversationTurn } from '../../../../dist/roles/repo/conversations.js';
import { startServiceHarnessTurn, withServiceHarnessTurn } from '../../../../dist/service-roles/repo.js';
import { traceEvent } from '../../../../dist/tasks/trace.js';
import { appendRunEvent } from '../../../../dist/roles/role-run.js';
import { openStore, seed } from '../../../fixtures/store.mjs';

async function fixture(t) {
  const key = Buffer.alloc(32, 41), store = await openStore(':memory:', key);
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('a','fixture','bot_account','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/runtime','10','a')");
  const url = new URL(process.env.BOT_TEST_DATABASE_URL);
  url.pathname = '/' + store.pg.pool.options.database;
  const database = new Database({ url: url.toString(), applicationName: 'bot-test-role-runtime-peer', max: 2 });
  const peer = await Store.open(':memory:', key, { database });
  t.after(async () => { await peer.closeAsync(); await database.close(); await store.closeAsync(); });
  return { store, peer };
}

test('two connections serialize role instance sequences and only the holder commits a result with its assignment', async t => {
  const { store, peer } = await fixture(t), task = { id: 'runtime-task' }, instance = 'instance', assignment = 'assignment';
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES('runtime-task','101','task.request','running','fixture')");
  await store.pg.sql`INSERT INTO role_instances(id,task_id,role,definition,harness,updated_at,snapshot_id)
    VALUES(${instance},${task.id},'dev','{}','pi',now(),'snapshot')`;
  await store.pg.sql`INSERT INTO role_assignments(id,task_id,instance_id,revision,status,input_ref)
    VALUES(${assignment},${task.id},${instance},1,'running','source')`;
  const [first, second] = await Promise.all([store, peer].map(connection => reserveRoleSequence(connection, task, instance, 'snapshot')));
  assert.deepEqual([first, second].sort(), [1, 2]);
  const results = await Promise.allSettled([[store,first],[peer,second]].map(([connection, sequence]) =>
    collectTaskRoleResult(connection, task, instance, sequence, assignment, async () => {
      const reference = await traceEvent(connection, task.id, 'role_result', { sequence });
      assert.equal((await (connection===store?peer:store).pg.sql`SELECT result_ref FROM role_assignments WHERE id=${assignment}`)[0].result_ref,null);
      return { reference };
    })));
  const winner = results.find(result => result.status === 'fulfilled');
  assert.ok(winner);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'lease_epoch_stale');
  const [saved] = await peer.pg.sql`SELECT status,result_ref FROM role_assignments WHERE id=${assignment}`;
  assert.equal(saved.status, 'completed');
  assert.equal(saved.result_ref, winner.value.reference);
  const traces = await peer.pg.sql`SELECT data FROM task_history WHERE task_id=${task.id} AND type='role_result'`;
  assert.deepEqual(traces.map(row => JSON.parse(row.data).sequence), [2]);
});

test('two connections cannot hold the same conversation; completion replays the original sealed reply', async t => {
  const { store, peer } = await fixture(t);
  const turn = (id, source) => ({ id, conversation_id: 'conversation', source_message: source, project_id: '101',
    role_id: 'dev', principal_id: null, fence: 'fixture', snapshot_id: 'snapshot', harness: 'pi' });
  const claim = (connection, id, source) => claimConversationTurn(connection, turn(id, source), 'lease-'+id, () => {}, async () => ({id}));
  const contenders = await Promise.allSettled([claim(store,'first','one'),claim(peer,'second','two')]);
  const winner = contenders.findIndex(result => result.status === 'fulfilled'), [id, source] = winner === 0 ? ['first','one'] : ['second','two'];
  assert.equal(contenders.find(result => result.status === 'rejected').reason.code, 'conversation_busy');
  const sealed = store.secrets.seal({ message:'finished' }, 'conversation-reply:'+id);
  await assert.rejects(finishConversationTurn(peer,id,'conversation','stale',{reply:sealed}),error=>error.code==='conversation_lease_lost');
  await finishConversationTurn(store,id,'conversation','lease-'+id,{reply:sealed});
  const replay = await claim(peer,'replayed',source);
  assert.equal(replay.prior.id,id);
  assert.equal(replay.prior.reply,sealed);
  assert.equal((await peer.pg.sql`SELECT count(*) AS n FROM role_conversation_turns`)[0].n,1);
});

test('a replaced service Harness turn cannot overwrite the new cursor', async t => {
  const { store, peer } = await fixture(t), binding = 'binding';
  await startServiceHarnessTurn(store,binding,'management-assistant','old');
  await startServiceHarnessTurn(peer,binding,'management-assistant','new');
  await assert.rejects(withServiceHarnessTurn(store,binding,'old',async () => {
    await store.pg.sql`UPDATE service_harness_sessions SET state='old' WHERE id=${binding}`;
  }),error=>error.code==='service_turn_inactive');
  await withServiceHarnessTurn(peer,binding,'new',async () => {
    await peer.pg.sql`UPDATE service_harness_sessions SET state='new' WHERE id=${binding}`;
  });
  assert.equal((await store.pg.sql`SELECT state FROM service_harness_sessions WHERE id=${binding}`)[0].state,'new');
});

// A collect or a stop decision holds the task row FOR UPDATE and then appends the run's own event. A run event therefore
// takes the task row before the run's event lock: one that took the event lock first would wait for the row while the
// holder waits for the event lock (40P01).
test('a run event waits for the task row before it takes the run event lock', async t => {
  const { store, peer } = await fixture(t);
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,claim_token) VALUES('event-task','101','task.request','running','fixture','claim')");
  await store.pg.sql`INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,status,context_snapshot,config_snapshot,harness,harness_version,lease_scope,lease_epoch)
    VALUES('event-run','event-task','execution',1,1,now(),'running','{}','{}','pi','1','event-scope',1)`;
  await store.pg.sql`INSERT INTO role_run_leases(scope,task_id,epoch,run_id,claim_token) VALUES('event-scope','event-task',1,'event-run','claim')`;
  const event = n => ({ run_id: 'event-run', lease_epoch: 1, type: 'message', category: 'progress', data: { n } });
  let theirs;
  const mine = store.pg.transaction(async sql => {
    await sql`SELECT 1 FROM tasks WHERE id='event-task' FOR UPDATE`;
    theirs = appendRunEvent(peer, event('peer'));
    let blocked = [];
    for (let i = 0; !blocked.length; i++) {
      assert.ok(i < 500, 'the peer never waited for the task row');
      await new Promise(resolve => setTimeout(resolve, 10));
      blocked = await sql`SELECT pid FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
    }
    assert.equal((await sql`SELECT objid FROM pg_locks WHERE locktype='advisory' AND granted AND pid=${blocked[0].pid}`).length, 0,
      'the waiting peer holds no run event lock');
    return appendRunEvent(store, event('holder'));
  });
  // theirs is only set once the transaction body runs, so it is awaited after mine.
  const results = [await mine, await theirs];
  assert.deepEqual(results.map(result => result.accepted), [true, true], JSON.stringify(results));
  assert.deepEqual((await store.pg.sql`SELECT seq FROM role_run_events WHERE run_id='event-run' ORDER BY seq`).map(row => Number(row.seq)), [1, 2]);
});
