import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { changedModelRequests } from '../../../../dist/models/repo.js';
import { appendHistory } from '../../../../dist/tasks/repo/history.js';
import { instanceUsage } from '../../../../dist/roles/role-run.js';
import { holdInstanceUsage } from '../../../../dist/roles/usage-counter.js';

// A cumulative budget's usage counted in memory (src/roles/usage-counter.ts) must equal what `instanceUsage` reads: the
// counter reads what was written before it started and adds the rows written since, whatever writes them.

const fields = ['model_requests', 'input_tokens', 'output_tokens', 'total_tokens', 'tool_calls', 'wall_ms'];
const pick = usage => Object.fromEntries(fields.map(key => [key, usage[key]]));

test('a role instance\'s usage counted in memory equals the usage read from its rows', async t => {
  const s = await openStore(':memory:', randomBytes(32));
  t.after(() => s.closeAsync());
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,?,'now')", s.secrets.seal({ token: 'fixture' }, 'account:a'));
  await seed(s, "INSERT INTO repositories VALUES('101','fixture/usage','10','a')");
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt) VALUES('t','101','task.request','running','Usage','{}',1)");
  await seed(s, "INSERT INTO role_instances(id,task_id,role,definition,harness,updated_at) VALUES('i','t','dev','{}','scripted','now')");
  const run = (id, started, ended) => s.pg.sql`INSERT INTO task_runs (id, task_id, kind, attempt, revision, started_at, ended_at, status, context_snapshot, config_snapshot, role_instance_id, role)
    VALUES (${id}, 't', 'role', 1, 0, ${new Date(started)}, ${ended ? new Date(ended) : null}, ${ended ? 'succeeded' : 'running'}, '{}', '{}', 'i', 'dev')`;
  const base = Date.parse('2026-12-01T00:00:00Z');
  await run('r0', base, base + 60_000); await run('r1', base + 120_000, base + 180_000); await run('r2', base + 240_000, null);
  const history = (runId, type, data) => appendHistory(s, 't', type, JSON.stringify(data), { runId, repositoryId: '101' });
  const event = (runId, data) => history(runId, 'harness_event', data);
  let request = 0;
  // Ledger rows are written as the accounting writers write them: in PostgreSQL, then the copy follows the rows named.
  const sql = s.pg.sql;
  const ledger = async (runId, source, input, output) => {
    const id = 'req-' + ++request;
    await sql`INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,run_id,accounting_source,input_tokens,output_tokens)
      VALUES(${id},'t','101',${id},'m','fixture','2026-12-01T00:00:00Z',${runId},${source},${input},${output})`;
    await changedModelRequests(s, [id]);
    return id;
  };
  const change = async (id, values) => { await sql`UPDATE model_requests SET ${sql(values)} WHERE id=${id}`; await changedModelRequests(s, [id]); };
  // Before the counter: an ended run reported by a harness (turns, usage, an unconfirmed start), external snapshots, and
  // an ended run with ledger rows (one without tokens, one receipt the ledger leaves out) and tool observations.
  await event('r0', { type: 'turn', phase: 'started', turnId: 'a' });
  await event('r0', { type: 'turn', phase: 'answered', turnId: 'b' });
  await event('r0', { type: 'usage', turnId: 'b', delta: { input_tokens: 30, output_tokens: 7 } });
  await event('r0', { type: 'turn', phase: 'started', turnId: 'c' });
  await event('r0', { type: 'turn', phase: 'start_unconfirmed' });
  await event('r0', { type: 'usage', delta: { input_tokens: 'many', output_tokens: 2 } });
  await history('r0', 'external_model_usage', { model_requests: 2, input_tokens: 10, output_tokens: 4, unknown_requests: 0 });
  await history('r0', 'external_model_usage', { model_requests: 3, input_tokens: 15, output_tokens: 6, unknown_requests: 1 });
  await ledger('r1', 'native', 100, 20); await ledger('r1', 'native', null, null); await ledger('r1', 'provider_requests', 999, 999);
  await history('r1', 'tool_observation', { tool: 'read_file' }); await history('r1', 'tool_observation', { tool: 'run_command' });

  // A failed attempt releases its counter while the initial run query is still pending.
  const abandoned = holdInstanceUsage(s, 'i', 'r2');
  abandoned.release();
  const counted = holdInstanceUsage(s, 'i', 'r2');
  t.after(() => counted.release());
  const at = base + 600_000;
  const same = async label => assert.deepEqual(pick(await counted.usage(at)), pick(await instanceUsage(s, 'i', at)), label);
  await same('the rows written before the counter');

  // The running run reports usage itself: a usage report of turn c (started in r0) reports that turn too.
  await history('r2', 'tool_observation', { tool: 'read_file' });
  await event('r2', { type: 'usage', turnId: 'c', delta: { input_tokens: 5, output_tokens: 1 } });
  await event('r2', { type: 'turn', phase: 'started', turnId: 'd' });
  await same('a started turn of a running run is not counted yet');
  await event('r2', { type: 'turn', phase: 'ended', turnId: 'd' });
  await history('r2', 'external_model_usage', { model_requests: 1, input_tokens: 2, output_tokens: 3 });
  await same('an ended turn and an external snapshot');

  // Then its requests go through the gateway: the run's ledger rows count and its harness reports no longer do.
  const pending = await ledger('r2', 'native', null, null);
  await same('a request without tokens yet');
  await change(pending, { input_tokens: 40, output_tokens: 9 });
  const unbound = await ledger(null, 'native', 8, 8);
  await change(unbound, { run_id: 'r2' });
  const receipt = await ledger('r2', 'codex_events', 50, 50);
  await change(receipt, { accounting_source: 'native' });
  const gone = await ledger('r2', 'native', 1, 1);
  await sql`DELETE FROM model_requests WHERE id=${gone}`; await changedModelRequests(s, [gone]);
  await same('ledger rows written, completed, moved to the run, reclassified and deleted');
  await history('r2', 'tool_observation', { tool: 'write_file' });
  await same('a later tool observation');
});
