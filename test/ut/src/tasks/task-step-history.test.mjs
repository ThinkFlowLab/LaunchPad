import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openStore, pgPlan, pgStatements, seed } from '../../../fixtures/store.mjs';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { traceEvent, traceSource } from '../../../../dist/tasks/trace.js';
import {
  loadRoundPushSession,
  recordBranchPushed,
  recordPrSettlementSkipped,
  recordPrWritten,
  selectMatchingWrittenPr,
  taskStepFacts,
} from '../../../../dist/tasks/step-history.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

const sha1 = '1'.repeat(40);
const sha2 = '2'.repeat(40);
const tree1 = 'a'.repeat(40);
const tree2 = 'b'.repeat(40);
const baseSha = '0'.repeat(40);

async function seedStore(t) {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/repo','10','a')");
  const now = new Date().toISOString();
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,phase,summary,input,created_at,updated_at) VALUES('t1','101','task.request','running','model','Fix #1543',?,?,?)",
    JSON.stringify({ generic: true, round: 1, target: { type: 'issue', number: 1827 } }),
    now,
    now,
  );
  return store;
}

test('branch_pushed omits pushed_files for #1403 size hygiene, preserves QA receipt across already_up_to_date, and rehydrates cleanly', async t => {
  const store = await seedStore(t);
  const verdict = {
    outcome: 'pass',
    reason: 'QA passed',
    gaps: [],
    residuals: [],
    core_complete: true,
    required_evidence_complete: true,
    acceptable_risk: true,
  };
  const hugeFiles = Array.from({ length: 500 }, (_, i) => ({
    path: `src/module-${i}/file.ts`,
    mode: '100644',
    sha: 'c'.repeat(40),
    size: 1024,
  }));

  const ref1 = await recordBranchPushed(
    store,
    't1',
    {
      branch: 'bot/issue-1827',
      head_sha: sha1,
      remote_sha: sha1,
      tree_sha: tree1,
      base_branch: 'main',
      base_sha: baseSha,
      commits_pushed: 2,
      forced: false,
      workflow_files: ['.github/workflows/ci.yml'],
      test_command: 'npm test',
      validation: { command: 'npm test', source: 'agent', skipped: true },
      existing_pr_number: null,
      existing_pr_url: null,
      commit_ancestry_verified: true,
      pushed_files: hugeFiles,
      qa_verdict: verdict,
      qa_candidate_id: 'cand-1',
      qa_policy_hash: 'hash-on',
      qa_contract_revision: 1,
    },
    { round: 1, actor: 'role:dev' },
  );

  // Stored row stays compact (< 2 KiB) because pushed_files is never persisted in task_history.
  const row1 = copyGet(store, 'SELECT data FROM task_history WHERE id=?', Number(ref1.split(':')[1]));
  assert.ok(Buffer.byteLength(row1.data) < 2048, `branch_pushed row should stay compact, got ${Buffer.byteLength(row1.data)} bytes`);
  assert.ok(!row1.data.includes('module-499'), 'pushed_files must not bloat task_history');

  // Subsequent already_up_to_date push on identical (head_sha, tree_sha) inherits QA receipt & metadata during rehydration.
  await recordBranchPushed(
    store,
    't1',
    {
      branch: 'bot/issue-1827',
      head_sha: sha1,
      remote_sha: sha1,
      tree_sha: tree1,
      base_branch: 'main',
      base_sha: baseSha,
      commits_pushed: 0,
      forced: false,
      already_up_to_date: true,
      workflow_files: [],
      test_command: null,
      validation: null,
      existing_pr_number: 1831,
      existing_pr_url: 'https://github.invalid/fixture/repo/pull/1831',
      commit_ancestry_verified: true,
      pushed_files: null,
      qa_verdict: null,
      qa_candidate_id: null,
      qa_policy_hash: null,
      qa_contract_revision: null,
    },
    { round: 1, actor: 'role:dev' },
  );

  const rehydrated = await loadRoundPushSession(store, 't1', 0);
  assert.ok(rehydrated.lastPush);
  assert.equal(rehydrated.lastPush.branch, 'bot/issue-1827');
  assert.equal(rehydrated.lastPush.head_sha, sha1);
  assert.equal(rehydrated.lastPush.existing_pr_number, 1831);
  assert.equal(rehydrated.lastPush.test_command, 'npm test');
  assert.deepEqual(rehydrated.lastPush.workflow_files, ['.github/workflows/ci.yml']);
  assert.equal(rehydrated.lastPush.qa_candidate_id, 'cand-1');
  assert.equal(rehydrated.lastPush.qa_policy_hash, 'hash-on');
  assert.equal(rehydrated.lastPush.qa_contract_revision, 1);
  assert.equal(rehydrated.lastPush.qa_verdict?.outcome, 'pass');

  // A new commit (sha2 / tree2) does NOT inherit the older commit's QA receipt.
  await recordBranchPushed(
    store,
    't1',
    {
      branch: 'bot/issue-1827',
      head_sha: sha2,
      remote_sha: sha2,
      tree_sha: tree2,
      base_branch: 'main',
      base_sha: baseSha,
      commits_pushed: 1,
      forced: false,
      workflow_files: [],
      test_command: null,
      validation: null,
      existing_pr_number: 1831,
      existing_pr_url: 'https://github.invalid/fixture/repo/pull/1831',
      commit_ancestry_verified: true,
      pushed_files: null,
      qa_verdict: null,
      qa_candidate_id: null,
      qa_policy_hash: null,
      qa_contract_revision: null,
    },
    { round: 1, actor: 'role:dev' },
  );
  const afterNewCommit = await loadRoundPushSession(store, 't1', 0);
  assert.equal(afterNewCommit.lastPush?.head_sha, sha2);
  assert.equal(afterNewCommit.lastPush?.qa_verdict, null);
  assert.equal(afterNewCommit.lastPush?.qa_candidate_id, null);
});

test('selectMatchingWrittenPr isolates pushed branch from unrelated PR writes and respects closed PR state', async t => {
  const store = await seedStore(t);
  await recordBranchPushed(store, 't1', {
    branch: 'bot/issue-1827',
    head_sha: sha1,
    remote_sha: sha1,
    tree_sha: tree1,
    base_branch: 'main',
    base_sha: baseSha,
    commits_pushed: 1,
    forced: false,
    workflow_files: [],
    test_command: null,
    validation: null,
    existing_pr_number: null,
    existing_pr_url: null,
    commit_ancestry_verified: true,
    pushed_files: null,
    qa_verdict: null,
    qa_candidate_id: null,
    qa_policy_hash: null,
  });
  await recordPrWritten(store, 't1', {
    method: 'POST',
    path: '/pulls',
    number: 1831,
    html_url: 'https://github.invalid/fixture/repo/pull/1831',
    branch: 'bot/issue-1827',
    sha: sha1,
    title: 'fix: 1827',
    state: 'open',
  });
  // Later unrelated PATCH to PR #99 on a different branch must NOT shadow PR #1831 on bot/issue-1827.
  await recordPrWritten(store, 't1', {
    method: 'PATCH',
    path: '/pulls/99',
    number: 99,
    html_url: 'https://github.invalid/fixture/repo/pull/99',
    branch: 'feature/unrelated',
    sha: sha2,
    title: 'unrelated',
    state: 'open',
  });

  const session = await loadRoundPushSession(store, 't1', 0);
  assert.equal(session.writtenPr?.number, 1831);
  assert.equal(session.writtenPr?.branch, 'bot/issue-1827');

  // Closing PR #1831 on the same branch supersedes the earlier open entry.
  await recordPrWritten(store, 't1', {
    method: 'PATCH',
    path: '/pulls/1831',
    number: 1831,
    html_url: 'https://github.invalid/fixture/repo/pull/1831',
    branch: 'bot/issue-1827',
    sha: sha1,
    state: 'closed',
  });
  const afterClose = await loadRoundPushSession(store, 't1', 0);
  const picked = await selectMatchingWrittenPr(afterClose.writtenPrs, null, afterClose.lastPush, store, '101', 't1');
  assert.equal(picked?.number, 1831);
  assert.equal(picked?.state, 'closed');
});

test('TaskRecords.facts(), read_task_history, and traceSource expose all step types chronologically and isolate Round 2+ boundaries', async t => {
  const store = await seedStore(t);
  const records = new TaskRecords(store);

  const hPush = await recordBranchPushed(store, 't1', {
    branch: 'bot/issue-1827',
    head_sha: sha1,
    remote_sha: sha1,
    tree_sha: tree1,
    base_branch: 'main',
    base_sha: baseSha,
    commits_pushed: 1,
    forced: false,
    workflow_files: [],
    test_command: 'npm test',
    validation: { command: 'npm test', source: 'agent', skipped: true },
    existing_pr_number: null,
    existing_pr_url: null,
    commit_ancestry_verified: true,
    pushed_files: null,
    qa_verdict: { outcome: 'pass', reason: 'ok', gaps: [], residuals: [], core_complete: true, required_evidence_complete: true, acceptable_risk: true },
    qa_candidate_id: 'cand-1',
    qa_policy_hash: 'hash-on',
    qa_contract_revision: 1,
  }, { round: 1, actor: 'role:dev' });
  const hPr = await recordPrWritten(store, 't1', {
    method: 'POST',
    path: '/pulls',
    number: 1831,
    html_url: 'https://github.invalid/fixture/repo/pull/1831',
    branch: 'bot/issue-1827',
    sha: sha1,
    title: 'fix: 1827',
    state: 'open',
  }, { round: 1, actor: 'role:dev' });
  const hSub = await traceEvent(store, 't1', 'event_subscribed', {
    subscription_id: 'sub-1',
    events: ['workflow_run'],
    hints: { branch: 'bot/issue-1827' },
    note: 'Wait for CI on PR #1831',
    timeout_at: '2026-12-03T13:00:00.000Z',
    release_slot: true,
  }, null, 'role:dev');
  const hWake = await traceEvent(store, 't1', 'event_woken', {
    subscription_id: 'sub-1',
    wake_reason: 'webhook_matched',
    woken_at: '2026-12-03T12:45:00.000Z',
    event: 'workflow_run',
    action: 'completed',
    summary: 'workflow_run.completed CI (success)',
    payload_excerpt: { huge_detail_must_stay_out_of_facts: 'OVERSIZED_WEBHOOK_BODY_SENTINEL' },
  }, null, 'framework');
  const hSkip = await recordPrSettlementSkipped(store, 't1', {
    reason: 'workspace_head_mismatch',
    detail: 'Workspace HEAD drifted after push',
    branch: 'bot/issue-1827',
    pushed_head_sha: sha1,
    workspace_head_sha: sha2,
    pr_number: 1831,
  }, { round: 1, actor: 'framework' });
  await records.history('t1', 'delivery', { delivery: 'pull_request', pr_number: 1831, pr_url: 'https://github.invalid/fixture/repo/pull/1831', branch: 'bot/issue-1827', sha: sha1 });

  // 1. TaskRecords.facts() exposes last_push, written_pr, and chronological recent_steps without leaking large excerpts.
  const facts = await records.facts('t1');
  assert.equal(facts.last_push?.branch, 'bot/issue-1827');
  assert.equal(facts.last_push?.qa_passed, true);
  assert.equal(facts.written_pr?.number, 1831);
  assert.deepEqual(
    facts.recent_steps.map(s => s.type),
    ['branch_pushed', 'pr_written', 'event_subscribed', 'event_woken', 'pr_settlement_skipped', 'delivery'],
  );
  assert.ok(!JSON.stringify(facts).includes('OVERSIZED_WEBHOOK_BODY_SENTINEL'), 'facts() must stay bounded and exclude raw webhook excerpts');

  // 2. read_task_history includes all new step types + delivery.
  const page = await records.tool('t1', 'read_task_history', { offset: 0, limit: 20 });
  const types = page.observations.map(o => o.type);
  for (const expected of ['branch_pushed', 'pr_written', 'event_subscribed', 'event_woken', 'pr_settlement_skipped', 'delivery']) {
    assert.ok(types.includes(expected), `read_task_history must include ${expected}, got ${JSON.stringify(types)}`);
  }

  // 3. traceSource allows non-private read of every step reference.
  for (const ref of [hPush, hPr, hSub, hWake, hSkip]) {
    const src = await traceSource(store, 't1', ref, { role: 'reviewer' });
    assert.equal(src.complete, true, `traceSource(${ref}) should be readable`);
  }

  // 4. Multi-round Round 2 boundary: round_started_history_id hides Round 1 push/pr from Round 2 last_push/written_pr
  //    while keeping recent_steps transparently visible across rounds.
  const maxRound1Id = copyGet(store, "SELECT max(id) AS m FROM task_history WHERE task_id='t1'").m;
  await seed(store, "UPDATE tasks SET input=? WHERE id='t1'",
    JSON.stringify({ generic: true, round: 2, round_started_history_id: maxRound1Id, target: { type: 'issue', number: 1827 } }),
  );
  await traceEvent(store, 't1', 'task_continued', { round: 2, mode: 'development', pr_number: 1831, reasons: ['issue_comment'] }, null, 'framework');

  const round2Facts = await taskStepFacts(store, 't1');
  assert.equal(round2Facts.last_push, null, 'Round 1 branch_pushed must NOT bleed into Round 2 last_push');
  assert.equal(round2Facts.written_pr, null, 'Round 1 pr_written must NOT bleed into Round 2 written_pr');
  assert.equal(round2Facts.recent_steps.at(-1)?.type, 'task_continued');
  assert.equal(round2Facts.recent_steps.at(-1)?.round, 2);
  assert.ok(round2Facts.recent_steps.some(s => s.type === 'branch_pushed'), 'recent_steps still preserves cross-round transparency');

  // 5. Query plan verification: the push session reads the task's timeline through its index (no table scan, no new index).
  const { seen } = await pgStatements(store, () => loadRoundPushSession(store, 't1', 0));
  const [pushes] = seen.filter(sql => /FROM task_history/.test(sql) && /branch_pushed/.test(sql));
  const planPush = await pgPlan(store, pushes);
  assert.match(planPush, /Index Scan using task_history_task(?:_type)? on task_history/, planPush);
  assert.doesNotMatch(planPush, /Seq Scan/, planPush);
});
