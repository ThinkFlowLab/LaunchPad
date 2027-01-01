import test from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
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
  // Pre-migration projections for ordinary merged PRs and Issue close reasons backfill the new observation tables.
  await sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,
      mergeable_state,created_at,updated_at,merged_at) VALUES('101',1767,'Old PR','merged',0,0,'alice','main','feature','clean',now(),now(),now())`;
  await sql`INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,state_at,last_seen)
    VALUES
      ('101','issue',5,'Issue 5','closed',0,'2026-12-31T00:00:00Z','2026-12-31T00:00:00Z'),
      ('101','issue',6,'Issue 6','closed',0,'2026-12-31T00:00:00Z','2026-12-31T00:00:00Z'),
      ('101','issue',7,'Issue 7','closed',0,'2026-12-31T00:00:00Z','2026-12-31T00:00:00Z'),
      ('101','issue',8,'Issue 8','closed',0,'2027-01-02T00:00:00Z','2027-01-02T00:00:00Z'),
      ('101','pr',1768,'Merged PR closed board','closed',0,'2026-12-31T00:00:00Z','2026-12-31T00:00:00Z'),
      ('101','pr',1769,'Merged PR board','merged',0,'2026-12-31T00:00:00Z','2026-12-31T00:00:00Z')`;
  const issuePayload = (number, reason, state = 'closed') => Buffer.from(JSON.stringify({
    action: state === 'closed' ? 'closed' : 'reopened',
    issue: { number, state, ...(state === 'closed' ? { state_reason: reason } : {}) },
  }));
  const insDelivery = (id, payload, receivedAt) => sql`INSERT INTO deliveries(id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,body_complete,response)
    VALUES(${id},'101',${id},'issues','github','accepted',0,${receivedAt},200,'{}',${payload},1,'{}')`;
  for (const [id, number, reason] of [['del-5', 5, 'completed'], ['del-6', 6, 'not_planned']]) {
    await insDelivery(id, issuePayload(number, reason), '2027-01-01T00:00:00Z');
  }
  // An older inline open payload must not overwrite the newer closed board projection (#8), while malformed/empty/
  // invalid UTF-8 payloads are skipped without aborting the migration.
  await insDelivery('del-8-old-open', issuePayload(8, null, 'open'), '2027-01-01T00:00:00Z');
  await insDelivery('del-bad-utf8', Buffer.from([0xff, 0xfe, 0x00, 0x7b]), '2027-01-01T00:00:00Z');
  await insDelivery('del-malformed', Buffer.from('{"issue":{"number":20,"state":"closed"'), '2027-01-01T00:00:00Z');
  await insDelivery('del-empty', Buffer.alloc(0), '2027-01-01T00:00:00Z');

  const upTo128 = all.filter(m => m.version <= 128);
  const result = await migrate(sql, upTo128, () => {});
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
  // Dependency observation projections exist and are backfilled from pre-migration projections/payloads.
  assert.deepEqual(
    (await sql`SELECT number,state FROM pull_request_observations WHERE repository_id='101' ORDER BY number`).map(r => [Number(r.number), r.state]),
    [[1767, 'merged'], [1769, 'merged']],
    'closed board PR 1768 is not backfilled as closed_unmerged; merged board row 1769 is backfilled',
  );
  assert.deepEqual(
    (await sql`SELECT number,state,state_reason FROM issue_observations WHERE repository_id='101' ORDER BY number`)
      .map(r => [Number(r.number), r.state, r.state_reason]),
    [[5, 'closed', 'completed'], [6, 'closed', 'not_planned'], [7, 'closed', null], [8, 'closed', null]],
  );
  const issue8 = (await sql`SELECT state,state_reason,to_char(observed_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS observed_day
    FROM issue_observations WHERE repository_id='101' AND number=8`)[0];
  assert.deepEqual([issue8.state, issue8.state_reason, issue8.observed_day], ['closed', null, '2027-01-02'],
    'older open payload must not overwrite the newer closed board projection');
  // Re-running the migration SQL is safe/idempotent and keeps temporal decisions.
  await sql.unsafe(readFileSync(new URL('../../../../db/migrations/control/0128_delivery_dependency_observations.sql', import.meta.url), 'utf8'));
  assert.deepEqual(
    (await sql`SELECT number,state,state_reason FROM issue_observations WHERE repository_id='101' ORDER BY number`)
      .map(r => [Number(r.number), r.state, r.state_reason]),
    [[5, 'closed', 'completed'], [6, 'closed', 'not_planned'], [7, 'closed', null], [8, 'closed', null]],
  );
  assert.deepEqual(
    (await sql`SELECT number,state FROM pull_request_observations WHERE repository_id='101' ORDER BY number`).map(r => [Number(r.number), r.state]),
    [[1767, 'merged'], [1769, 'merged']],
  );
  // Budget check constraint refuses out-of-range values.
  await assert.rejects(sql`UPDATE policies SET max_partial_prs=0 WHERE repository_id='101'`);
  await assert.rejects(sql`UPDATE policies SET max_partial_prs=11 WHERE repository_id='101'`);
});
