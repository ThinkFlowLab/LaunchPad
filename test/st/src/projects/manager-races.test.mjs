import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { managerFixture } from '../../../fixtures/project-manager-fixture.mjs';
import { Projects } from '../../../../manager/projects.mjs';
import { Trajectories, TrajectoryExpiry } from '../../../../manager/trajectories.mjs';
import { Database } from '../../../../dist/db/database.js';

// Races the manager's PostgreSQL state settles in the statements themselves (design/postgresql W10): each side has its
// own connection pool, as two processes would, so only the database orders them.
const id = () => randomBytes(24).toString('hex'), workspace = 'a'.repeat(48);
const call = (generation, request, operation = id()) => ({ operation_id: operation, generation, request: { workspace_id: workspace, ...request } });
const usageOf = async db => Object.fromEntries((await db.sql`SELECT kind, count, bytes FROM trajectory_usage WHERE repository_id = '101'`).map(row => [row.kind, { count: row.count, bytes: row.bytes }]));
/** A second pool on the test's database; `trajectories` (that side's files) close before it does. */
function secondConnection(f, trajectories) {
  const db = new Database({ url: f.db.url, applicationName: 'manager-second' });
  f.db.beforeClose(async () => { const side = trajectories(); side.closeAll(); await side.settle(); await db.close(); });
  return db;
}

test('one operation sent twice at once over two connections runs once, and both answer from its row afterwards', async t => {
  const f = await managerFixture(t), { generation } = await f.projects.register('101');
  let other;
  const db = secondConnection(f, () => other.trajectories);
  other = new Projects({ db, data: f.root, docker: f.docker, deployment: 'fixture', image: 'approved' });
  let ran = 0; const release = Promise.withResolvers();
  // Counts the command; the reap after it answers at once.
  f.docker.runner = async (_container, request) => {
    if (request.type !== 'workspace_command') return { ok: true, result: {} };
    ran++; await release.promise; return { ok: true, result: { exit_code: 0, output: 'once' } };
  };
  // Both sides have looked the id up and found nothing before either records it: the insert decides.
  const looked = [], both_looked = Promise.withResolvers();
  for (const trajectories of [f.projects.trajectories, other.trajectories]) {
    const indexed = trajectories.indexed.bind(trajectories);
    t.mock.method(trajectories, 'indexed', async ref => { looked.push(ref); if (looked.length === 2) both_looked.resolve(); await both_looked.promise; return indexed(ref); });
  }
  const input = call(generation, { type: 'workspace_command', command: 'npm test' });
  const calls = [f.projects.operate('101', 'execute', input), other.operate('101', 'execute', input)];
  const both = Promise.allSettled(calls);
  // Starting the runner does not mean the other connection has read the row yet. Hold the winner until
  // the losing call answers, or it could legitimately replay the completed result instead.
  let timer, outcomes;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('the duplicate call did not settle while the winner was held')), 2000);
    });
    await assert.rejects(Promise.race([...calls, deadline]), { message: 'operation_interrupted' });
  } finally {
    clearTimeout(timer);
    release.resolve();
    outcomes = await both;
  }
  assert.equal(ran, 1, 'the runner ran the call once');
  assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled' && outcome.value.result.output === 'once').length, 1);
  assert.equal(outcomes.filter(outcome => outcome.status === 'rejected' && outcome.reason.message === 'operation_interrupted').length, 1);
  const rows = await f.db.sql`SELECT state, result_ref FROM operations WHERE id = ${input.operation_id}`;
  assert.equal(rows.length, 1); assert.equal(rows[0].state, 'completed');
  // A repetition on either side replays the recorded result, read through the row's ref.
  for (const projects of [f.projects, other]) assert.equal((await projects.operate('101', 'execute', input)).result.output, 'once');
  assert.equal(ran, 1);
});

test('a file closed by its writer while another connection seals it, then expired by two passes at once, counts once', async t => {
  const f = await managerFixture(t), { generation } = await f.projects.register('101');
  let sealer;
  const db = secondConnection(f, () => sealer);
  f.docker.runner = async () => ({ ok: true, result: { exit_code: 0, output: 'x'.repeat(1000) } });
  await f.projects.operate('101', 'execute', call(generation, { type: 'workspace_command', command: 'a' }));
  await f.projects.trajectories.settle();
  const writer = f.projects.trajectories, handle = [...writer.open.values()].find(open => open.scope.workspace_id === workspace);
  sealer = new Trajectories(db, join(f.root, 'trajectories'));
  // The sealer finds the entry open and not its own: as a restarted process would, it closes it from the bytes on disk.
  await Promise.all([writer.finish(handle), sealer.seal()]);
  await writer.settle();
  const size = statSync(join(writer.root, handle.path)).size;
  let usage = await usageOf(f.db);
  assert.deepEqual(usage.files, { count: 1, bytes: size }, 'the closed file is counted once');
  assert.deepEqual(usage['records:tool_call'], { count: 1, bytes: usage['records:tool_call'].bytes });
  const [entry] = await f.db.sql`SELECT closed_at, bytes, records FROM trajectory_files WHERE id = ${handle.id}`;
  assert.ok(entry.closed_at); assert.equal(entry.bytes, size); assert.equal(entry.records, 2);
  // Two expiry passes over two connections mark the file at the same time: its bytes move to 'expired' once.
  await f.db.sql`UPDATE trajectory_files SET closed_at = now() - interval '5 days' WHERE id = ${handle.id}`;
  const passes = await Promise.all([new TrajectoryExpiry(f.db, writer, { pauseMs: 0 }).pass(), new TrajectoryExpiry(db, sealer, { pauseMs: 0 }).pass()]);
  assert.equal(passes[0].files + passes[1].files, 1, 'one pass marked the file');
  usage = await usageOf(f.db);
  assert.deepEqual(usage.files, { count: 0, bytes: 0 }); assert.deepEqual(usage.expired, { count: 1, bytes: size });
  assert.deepEqual(usage['records:tool_call'], { count: 0, bytes: 0 }); assert.deepEqual(usage['records:tool_result'], { count: 0, bytes: 0 });
});

test('runner calls leaving and arriving at once never leave a busy computer marked ready', async t => {
  const f = await managerFixture(t), { generation } = await f.projects.register('101');
  await f.projects.parallelism('101', 2);
  const gates = [];
  f.docker.runner = async (_container, request) => {
    if (request.type !== 'workspace_command') return { ok: true, result: {} };
    const gate = Promise.withResolvers(); gates.push(gate); await gate.promise; return { ok: true, result: { exit_code: 0, output: '' } };
  };
  const state = async () => (await f.db.sql`SELECT state FROM projects WHERE repository_id = '101'`)[0].state;
  const first = f.projects.operate('101', 'execute', call(generation, { type: 'workspace_command', command: 'first' }));
  for (let i = 0; i < 400 && gates.length < 1; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(await state(), 'busy');
  // The first call ends while the second one starts: the last state written follows the calls running when it lands.
  gates[0].resolve();
  const second = f.projects.operate('101', 'execute', call(generation, { type: 'workspace_command', command: 'second' }));
  await first;
  for (let i = 0; i < 400 && gates.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  await f.projects.written('state:101');
  assert.equal(await state(), 'busy', 'a call still runs');
  gates[1].resolve(); await second;
  await f.projects.written('state:101');
  assert.equal(await state(), 'ready');
});
