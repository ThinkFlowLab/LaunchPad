// ST for #49 S1: GET /api/tasks/:id/progress derives read-only progress from existing events/milestones with
// project visibility scoping and a strict whitelist (no model reasoning, raw tool output or credentials).
import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { queries } from '../../../../dist/app/queries.js';

test('progress endpoint derives stages, files and verification from task events and enforces visibility', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  const secret = 'SECRET_ST_VALUE_12345';
  const sql = h.store.pg.sql;
  await sql`INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at)
    VALUES('t-49','101','development.issue','running','实现控制台只读过程进度','model','2026-12-18T08:00:00Z','2026-12-18T08:05:00Z')`;
  await sql`UPDATE tasks SET runtime_ms=12000, active_since=NULL, updated_at='2026-12-18T08:05:00Z' WHERE id='t-49'`;
  await sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,created_at,updated_at)
    VALUES('t-49','101',49,'zh',${JSON.stringify({
    plan: { at: '2026-12-18T08:01:00Z', conclusion: 'PRIVATE_PLAN_CONCLUSION', changes: ['src/a.ts', 'src/c.ts', 'and some prose'] },
    start: { goal: 'PRIVATE_START_PROSE' },
  })}::text,'2026-12-18T08:00:00Z','2026-12-18T08:05:00Z')`;
  await sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor)
    VALUES('t-49','tool_started',${JSON.stringify({ call_id: 'w1', name: 'write_file', arguments: { path: 'src/a.ts', content: 'PRIVATE_FILE_CONTENT' } })},'2026-12-18T08:02:00Z','run-dev','agent')`;
  await sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor)
    VALUES('t-49','tool_observation',${JSON.stringify({ call_id: 'w1', name: 'write_file', observation: { bytes: 42 } })},'2026-12-18T08:02:05Z','run-dev','tool')`;
  await sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor)
    VALUES('t-49','tool_started',${JSON.stringify({ call_id: 'r1', name: 'run_command', arguments: { command: `GH_TOKEN=${secret} npm test --token abc123456789` } })},'2026-12-18T08:03:00Z','run-dev','agent')`;
  await sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor)
    VALUES('t-49','tool_observation',${JSON.stringify({ call_id: 'r1', name: 'run_command', observation: { exit_code: 0, output: `PRIVATE_RAW_OUTPUT ${secret}` } })},'2026-12-18T08:03:20Z','run-dev','tool')`;
  await sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor)
    VALUES('t-49','tool_started',${JSON.stringify({ call_id: 'rd1', name: 'read_file', arguments: { path: 'src/b.ts' } })},'2026-12-18T08:04:00Z','run-dev','agent')`;
  await sql`INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,status,context_snapshot,config_snapshot,role,harness)
    VALUES('run-dev','t-49','execution',1,1,'2026-12-18T08:00:05Z','running','{}','{}','dev','pi')`;
  // Task logs: legacy command logs plus a model log the endpoint must not read or expose.
  await sql`INSERT INTO task_logs(id,task_id,repository_id,content,created_at)
    VALUES('log-model','t-49','101',${JSON.stringify({ type: 'model', content: 'PRIVATE_MODEL_THOUGHT', tool_calls: [] })},'2026-12-18T08:00:10Z')`;
  await sql`INSERT INTO task_logs(id,task_id,repository_id,content,created_at)
    VALUES('log-lint','t-49','101',${JSON.stringify({ type: 'command', command: 'npm run lint', exit_code: 1, output: 'PRIVATE_LINT_OUTPUT' })},'2026-12-18T08:04:10Z')`;

  const res = await admin('/api/tasks/t-49/progress');
  assert.equal(res.status, 200);
  const p = res.value;
  assert.equal(p.task_id, 't-49');
  assert.equal(p.running, true);
  assert.equal(p.elapsed_ms, 12000);
  assert.equal(p.stage.key, 'verify');
  assert.deepEqual(Object.fromEntries(p.stages.map(s => [s.key, s.state])), { understand: 'done', code: 'done', verify: 'active', qa: 'pending', publish: 'pending' });
  assert.deepEqual(p.files, { proposed: ['src/c.ts'], changed: ['src/a.ts'] });
  assert.equal(p.verification.total, 2);
  assert.equal(p.verification.passed, 1);
  assert.equal(p.verification.failed, 1);
  assert.equal(p.verification.running, 0);
  assert.deepEqual(p.verification.latest.map(item => item.state), ['failed', 'passed']);
  assert.equal(p.verification.latest[0].command, 'npm run lint');
  assert.match(p.verification.latest[1].command, /\[REDACTED\]/);
  assert.equal(p.verification.latest[1].exit_code, 0);
  assert.equal(p.current_action.kind, 'command');
  assert.match(p.current_action.text, /npm run lint/);
  assert.deepEqual(Object.keys(p).sort(), ['current_action', 'elapsed_ms', 'files', 'generated_at', 'running', 'stage', 'stages', 'task_id', 'verification']);
  assert.ok(p.stages.every(s => Object.keys(s).sort().join(',') === 'key,label,state'));
  const text = JSON.stringify(p);
  for (const leak of [secret, 'abc123456789', 'PRIVATE_PLAN_CONCLUSION', 'PRIVATE_START_PROSE', 'PRIVATE_FILE_CONTENT', 'PRIVATE_RAW_OUTPUT', 'PRIVATE_MODEL_THOUGHT', 'PRIVATE_LINT_OUTPUT']) {
    assert.ok(!text.includes(leak), `leaked ${leak}`);
  }

  // A project-scoped actor with the right repository sees the same progress.
  const visible = await queries(h.store, { id: 'viewer', role: 'project_admin', repositories: ['101'] }, new URL('http://local/api/tasks/t-49/progress'));
  assert.equal(visible.task_id, 't-49');
  // An actor outside the project gets 404 task_not_found, not a partial view; an unknown task is the same.
  await assert.rejects(() => queries(h.store, { id: 'other', role: 'project_admin', repositories: ['202'] }, new URL('http://local/api/tasks/t-49/progress')),
    error => error.status === 404 && error.code === 'task_not_found');
  await assert.rejects(() => queries(h.store, { id: 'viewer', role: 'project_admin', repositories: ['101'] }, new URL('http://local/api/tasks/missing/progress')),
    error => error.status === 404 && error.code === 'task_not_found');
});

test('#296: protocol tools such as submit_acceptance show a Chinese action in progress', async () => {
  const { deriveTaskProgress } = await import('../../../../dist/tasks/progress.js');
  const progress = deriveTaskProgress({
    task: { id: 't-label', status: 'running', phase: 'model' },
    logs: [],
    history: [{ at: '2026-11-24T08:00:00Z', type: 'tool_started', data: { name: 'submit_acceptance', call_id: 'call-1', arguments: { pass: true, issues: [] } } }],
    runs: [],
    now: Date.parse('2026-11-24T08:00:01Z'),
  });
  assert.equal(progress.current_action?.text, '正在提交独立验收结论');
  assert.ok(!progress.current_action?.text.includes('submit_acceptance'));
});
