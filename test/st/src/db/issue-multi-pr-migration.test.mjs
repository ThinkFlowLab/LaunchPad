import test from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { loadMigrations, migrate, migrationsDir } from '../../../../dist/db/migrate.js';
import { testDatabase } from '../../../fixtures/postgres.mjs';

test('0127 resets legacy non-complete handed-off progress rows and adds policy/event/continuation schema without looping', async t => {
  const { url, drop } = await testDatabase(null, { empty: true });
  const sql = postgres(url, { max: 2, onnotice: () => {} });
  t.after(async () => { await sql.end({ timeout: 1 }).catch(() => {}); await drop(); });
  const all = loadMigrations(migrationsDir('control'));
  const upTo126 = all.filter(m => m.version <= 126);
  await migrate(sql, upTo126, () => {});
  assert.ok(!upTo126.some(m => m.version === 127));

  await sql`INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')`;
  await sql`INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','fixture/repo','10','a')`;
  await sql`INSERT INTO policies(repository_id,model_id,enabled,development_enabled,capability_ceiling) VALUES('101',NULL,1,1,'develop')`;
  for (const [taskId, status] of [['t-partial','pr_opened'], ['t-undeclared','pr_opened'], ['t-complete','pr_opened']]) {
    await sql`INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at)
      VALUES(${taskId},'101','task.request',${status},${taskId},5,'now','now')`;
  }
  const insertRow = (taskId, milestones, developedOn) => sql`INSERT INTO issue_development_progress
    (task_id,repository_id,number,language,milestones,handoff_pr,settled_status,pending,final,developed_on,created_at,updated_at)
    VALUES(${taskId},'101',5,'en',${JSON.stringify(milestones)},12,'pr_opened',0,1,${developedOn},'now','now')`;
  await insertRow('t-partial', { completed: { changes: ['Stage 1'], tests: ['test'], delivery_status: 'partial', remaining_items: ['Stage 2'] } }, 1);
  await insertRow('t-undeclared', { completed: { changes: ['Legacy'], tests: ['test'] } }, 1);
  await insertRow('t-complete', { completed: { changes: ['Done'], tests: ['test'], delivery_status: 'complete' } }, 1);
  // A completed row without a misapplied legacy label must also stay final.
  await sql`UPDATE issue_development_progress SET developed_on=0 WHERE task_id='t-complete' AND false`;

  const result = await migrate(sql, all, () => {});
  assert.deepEqual(result.applied, ['0127_issue_multi_pr_continuation.sql', '0128_delivery_dependency_observations.sql']);
  const rows = Object.fromEntries((await sql`SELECT task_id,pending,final,settled_status FROM issue_development_progress ORDER BY task_id`)
    .map(row => [row.task_id, [Number(row.pending), Number(row.final), row.settled_status]]));
  assert.deepEqual(rows['t-partial'], [1, 0, null], 'legacy partial row must reopen for label cleanup');
  assert.deepEqual(rows['t-undeclared'], [1, 0, null], 'legacy undeclared row must reopen for label cleanup');
  assert.deepEqual(rows['t-complete'], [0, 1, 'pr_opened'], 'complete delivery row stays settled');
  assert.equal(Number((await sql`SELECT max_partial_prs FROM policies WHERE repository_id='101'`)[0].max_partial_prs), 3);
  assert.equal(Number((await sql`SELECT budget_escalated FROM issue_development_progress WHERE task_id='t-partial'`)[0].budget_escalated), 0);
  // The migrated constraint accepts development.continuation.
  const eventTypeCheck = (await sql`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname='project_event_triggers_event_type_check'`)[0].def;
  assert.match(String(eventTypeCheck), /development\.continuation/);
  // Dependency observation projections exist for ordinary same-repo PRs and Issue close reasons.
  assert.ok((await sql`SELECT 1 FROM pull_request_observations LIMIT 1`) !== undefined);
  assert.ok((await sql`SELECT 1 FROM issue_observations LIMIT 1`) !== undefined);
  // Budget check constraint refuses out-of-range values.
  await assert.rejects(sql`UPDATE policies SET max_partial_prs=0 WHERE repository_id='101'`);
  await assert.rejects(sql`UPDATE policies SET max_partial_prs=11 WHERE repository_id='101'`);
});
