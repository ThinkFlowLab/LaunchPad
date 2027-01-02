import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { replaceGitHubRequiredChecksSnapshot } from '../../../../dist/board/required-checks.js';
import { recordMergeQueueWebhook } from '../../../../dist/board/merge-queue-state.js';
import { readPrProgressCards, readProgressCardSection } from '../../../../dist/review/pr-progress-card.js';
import { evaluateRequiredChecks, listRequiredChecks, saveRequiredChecks } from '../../../../dist/merge-queue/index.js';

test('required-checks API supports RBAC, candidate discovery (status: first), manual save without clobbering GitHub snapshot, and audit logs', async () => {
  const h = await harness();
  try {
    const { admin } = await setup(h);
    const acc = await account(admin);
    await repository(admin, acc.id, '101');
    await repository(admin, acc.id, '202');

    // Create a read-only viewer (tasks.read only via grant) and a project_admin for repo 101
    const viewerPw = testPassword();
    const adminPw = testPassword();
    const viewerCreated = await admin('/api/users', 'POST', { username: 'viewer101', password: viewerPw, repository_ids: [] });
    assert.equal(viewerCreated.status, 201);
    const projEntry = h.store.directory.projects().find(p => p.id === '101');
    const grantRes = await admin('/api/identity/grants', 'POST', {
      principal_id: viewerCreated.value.user.id,
      tenant_id: projEntry?.tenant_id || 'github.com:10',
      project_id: '101',
      capabilities: ['tasks.read'],
    });
    assert.equal(grantRes.status, 201);
    await admin('/api/users', 'POST', { username: 'admin101', password: adminPw, repository_ids: ['101'] });

    const viewer = h.client();
    await viewer('/api/auth/login', 'POST', { username: 'viewer101', password: viewerPw });
    const projAdmin = h.client();
    await projAdmin('/api/auth/login', 'POST', { username: 'admin101', password: adminPw });

    // Seed DigitalMate-style commit_checks (mix of status:, check:, and workflow: — workflow: must be excluded from candidates)
    await seed(
      h.store,
      `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at) VALUES
        ('101','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','check:lint-py','lint-py','completed','success',NULL,'2026-12-10T10:00:00.000Z'),
        ('101','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','workflow:CI','CI','completed','success',NULL,'2026-12-10T10:02:00.000Z'),
        ('101','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','status:Gate / L1','Gate / L1','completed','success','https://ci.example/l1','2026-12-10T09:59:00.000Z'),
        ('101','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','status:Gate / Merge','Gate / Merge','completed','failure','https://ci.example/merge','2026-12-10T10:01:00.000Z')`,
    );

    // Initial GET: unconfigured, status: candidates sorted before check:, workflow: excluded
    const initRes = await projAdmin('/api/repositories/101/required-checks');
    assert.equal(initRes.status, 200);
    assert.equal(initRes.value.configured, false);
    assert.equal(initRes.value.source, 'unconfigured');
    assert.equal(initRes.value.can_configure, true);
    assert.equal(initRes.value.candidates.length, 3);
    assert.equal(initRes.value.candidates[0].kind, 'status');
    assert.equal(initRes.value.candidates[1].kind, 'status');
    assert.equal(initRes.value.candidates[2].kind, 'check');
    assert.ok(!initRes.value.candidates.some(c => c.check_key.startsWith('workflow:')), 'workflow: rows must not be offered as required check candidates');

    // Viewer can read (can_configure: false) but gets 403 on PUT & POST /sync; repo 202 is forbidden
    const viewerGet = await viewer('/api/repositories/101/required-checks');
    assert.equal(viewerGet.status, 200);
    assert.equal(viewerGet.value.can_configure, false);
    const viewerPut = await viewer('/api/repositories/101/required-checks', 'PUT', { checks: ['status:Gate / L1'] });
    assert.equal(viewerPut.status, 403);
    const foreignGet = await projAdmin('/api/repositories/202/required-checks');
    assert.equal(foreignGet.status, 403);

    // Invalid payloads and unsupported `workflow:` keys are rejected cleanly
    const badPut = await projAdmin('/api/repositories/101/required-checks', 'PUT', { checks: [''], extra: 1 });
    assert.equal(badPut.status, 400);
    const workflowPut = await projAdmin('/api/repositories/101/required-checks', 'PUT', { checks: ['workflow:CI'] });
    assert.equal(workflowPut.status, 400);
    assert.equal(workflowPut.value.error, 'invalid_required_check_key');

    // Seed a GitHub-synced snapshot row, then save manual checks -> GitHub row stays untouched!
    await replaceGitHubRequiredChecksSnapshot(h.store, '101', 'main', 'github_ruleset', ['unit']);
    const saved = await projAdmin('/api/repositories/101/required-checks', 'PUT', {
      base_branch: 'main',
      checks: [{ check_key: 'status:Gate / L1' }, { check_key: 'status:Gate / Merge' }],
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.value.configured, true);
    assert.equal(saved.value.items.length, 3);
    assert.ok(saved.value.items.some(i => i.source === 'github_ruleset' && i.check_key === 'unit'));
    assert.ok(saved.value.items.some(i => i.source === 'manual' && i.check_key === 'status:Gate / Merge'));

    // Audit recorded
    await h.store.auditWritten();
    const audits = await h.store.pg.sql`SELECT action, resource_id FROM audit WHERE repository_id='101' AND action='required_checks.updated'`;
    assert.equal(audits.length, 1);
    assert.equal(audits[0].resource_id, 'main:2');

    // Non-default branch `release/1.0` must NOT inherit `main`'s required checks
    const releaseGet = await projAdmin('/api/repositories/101/required-checks?branch=release/1.0');
    assert.equal(releaseGet.status, 200);
    assert.equal(releaseGet.value.base_branch, 'release/1.0');
    assert.equal(releaseGet.value.configured, false);
    assert.equal(releaseGet.value.source, 'unconfigured');

    // Re-syncing a key that already exists as `manual` must NOT convert it into a GitHub row that a later empty sync deletes!
    await replaceGitHubRequiredChecksSnapshot(h.store, '101', 'main', 'github_ruleset', ['status:Gate / L1', 'unit']);
    await replaceGitHubRequiredChecksSnapshot(h.store, '101', 'main', 'github_ruleset', []);
    const afterEmptySync = await projAdmin('/api/repositories/101/required-checks?branch=main');
    assert.ok(afterEmptySync.value.items.some(i => i.source === 'manual' && i.check_key === 'status:Gate / L1'), 'manual row must survive overlapping GitHub sync + subsequent removal');
    assert.ok(!afterEmptySync.value.items.some(i => i.check_key === 'unit'), 'pure GitHub snapshot row removed cleanly');
  } finally {
    await h.stop();
  }
});

test('POST /api/repositories/:id/required-checks/sync handles 403, missing protection object, ruleset-only (protected:true/enabled:false), non-admin visible protection contexts, enforcement_level:off, and unprotected branches', async t => {
  let protectionStatus = 403;
  let branchResponse = { name: 'main', protected: true };
  const ghServer = createServer((req, res) => {
    const url = req.url || '';
    res.setHeader('Content-Type', 'application/json');
    if (url === '/user') {
      res.statusCode = 200;
      res.end(JSON.stringify({ id: 999, login: 'fixture-bot' }));
      return;
    }
    if (url === '/repositories/101') {
      res.statusCode = 200;
      res.end(JSON.stringify({ id: 101, full_name: 'fixture/project-101', default_branch: 'main', owner: { id: 10, login: 'fixture' } }));
      return;
    }
    if (url.includes('/rules/branches/')) {
      res.statusCode = 200;
      res.end(JSON.stringify([]));
      return;
    }
    if (url.includes('/protection/required_status_checks')) {
      res.statusCode = protectionStatus;
      res.end(JSON.stringify({ message: protectionStatus === 403 ? 'Resource not accessible by integration' : 'Not Found' }));
      return;
    }
    if (url.endsWith('/branches/main')) {
      res.statusCode = 200;
      res.end(JSON.stringify(branchResponse));
      return;
    }
    res.statusCode = 200;
    res.end(JSON.stringify({}));
  });
  ghServer.listen(0, '127.0.0.1');
  await once(ghServer, 'listening');
  const ghUrl = `http://127.0.0.1:${ghServer.address().port}`;
  t.after(() => new Promise(r => ghServer.close(r)));

  const h = await harness(t, undefined, { githubUrl: ghUrl });
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  await replaceGitHubRequiredChecksSnapshot(h.store, '101', 'main', 'github_protection', ['Gate / Merge']);

  // 1. Classic protection returns 403 -> snapshot MUST be preserved and sync.synced === false!
  const deniedSync = await admin('/api/repositories/101/required-checks/sync', 'POST', { base_branch: 'main' });
  assert.equal(deniedSync.status, 201);
  assert.equal(deniedSync.value.sync.synced, false);
  assert.match(deniedSync.value.sync.message, /administration: read/);
  assert.equal(deniedSync.value.items.length, 1, 'existing GitHub snapshot must not be deleted on 403');
  assert.equal(deniedSync.value.items[0].check_key, 'Gate / Merge');

  // 2. Plain 404 + `/branches/main` has `protected: true` without `protection` object -> preserve snapshot, synced: false!
  protectionStatus = 404;
  branchResponse = { name: 'main', protected: true };
  const missingProtObjSync = await admin('/api/repositories/101/required-checks/sync', 'POST', { base_branch: 'main' });
  assert.equal(missingProtObjSync.status, 201);
  assert.equal(missingProtObjSync.value.sync.synced, false);
  assert.equal(missingProtObjSync.value.items.length, 1, 'existing snapshot preserved when protection object is missing');

  // 3. Non-admin token gets 404 on `/protection/required_status_checks`, but `/branches/main` exposes `protection.enabled: true` + contexts -> syncs!
  //    Also verify overlong (>160 chars) check names are skipped and reported in `sync.skipped_checks` & `sync.message` (#608 Step 3).
  const overlongCheck = 'ci/' + 'x'.repeat(170);
  branchResponse = {
    name: 'main',
    protected: true,
    protection: {
      enabled: true,
      required_status_checks: { enforcement_level: 'non_admins', contexts: ['unit', 'e2e', overlongCheck] },
    },
  };
  const nonAdminVisibleSync = await admin('/api/repositories/101/required-checks/sync', 'POST', { base_branch: 'main' });
  assert.equal(nonAdminVisibleSync.status, 201);
  assert.equal(nonAdminVisibleSync.value.sync.synced, true);
  assert.equal(nonAdminVisibleSync.value.sync.source, 'github_protection');
  assert.deepEqual(nonAdminVisibleSync.value.items.map(i => i.check_key).sort(), ['e2e', 'unit']);
  assert.deepEqual(nonAdminVisibleSync.value.sync.skipped_checks, [overlongCheck]);
  assert.match(nonAdminVisibleSync.value.sync.message, /已跳过 1 项/);

  // 4. Ruleset-only branch (`protected: true`, `protection.enabled: false`) with empty ruleset -> clears stale snapshot, synced: true!
  branchResponse = {
    name: 'main',
    protected: true,
    protection: { enabled: false, required_status_checks: { enforcement_level: 'off', contexts: [] } },
  };
  const rulesetOnlySync = await admin('/api/repositories/101/required-checks/sync', 'POST', { base_branch: 'main' });
  assert.equal(rulesetOnlySync.status, 201);
  assert.equal(rulesetOnlySync.value.sync.synced, true);
  assert.equal(rulesetOnlySync.value.items.length, 0, 'ruleset-only branch with enabled: false clears stale GitHub snapshot');

  // 5. Classic protection enabled with `enforcement_level: 'off'` -> treated as no required checks, clears stale snapshot!
  await replaceGitHubRequiredChecksSnapshot(h.store, '101', 'main', 'github_protection', ['stale-check']);
  branchResponse = {
    name: 'main',
    protected: true,
    protection: { enabled: true, required_status_checks: { enforcement_level: 'off', contexts: ['ignored'] } },
  };
  const enforcementOffSync = await admin('/api/repositories/101/required-checks/sync', 'POST', { base_branch: 'main' });
  assert.equal(enforcementOffSync.status, 201);
  assert.equal(enforcementOffSync.value.sync.synced, true);
  assert.equal(enforcementOffSync.value.items.length, 0);

  // 6. Cross-feature #608+#609 contract: sync unprefixed checks via POST /sync + save prefixed check via PUT,
  //    then evaluate with #609's evaluateRequiredChecks (passing check:build + failing unprefixed security -> failed!)
  //    and confirm saving merge-queue config without `required_checks` or updating manual checks never wipes synced rows.
  branchResponse = {
    name: 'main',
    protected: true,
    protection: {
      enabled: true,
      required_status_checks: { enforcement_level: 'non_admins', contexts: ['security', 'unit'] },
    },
  };
  const syncForQueue = await admin('/api/repositories/101/required-checks/sync', 'POST', { base_branch: 'main' });
  assert.equal(syncForQueue.status, 201);
  assert.equal(syncForQueue.value.sync.synced, true);

  const manualForQueue = await admin('/api/repositories/101/required-checks', 'PUT', {
    base_branch: 'main',
    checks: [{ check_key: 'check:build' }],
  });
  assert.equal(manualForQueue.status, 200);
  assert.deepEqual(
    manualForQueue.value.items.map(i => i.check_key).sort(),
    ['check:build', 'security', 'unit'],
  );

  const storedForQueue = await listRequiredChecks(h.store, '101', 'main');
  assert.equal(storedForQueue.length, 3);

  // Passing `check:build` + failing unprefixed `security` + passing `unit` MUST fail overall (never skip unprefixed keys)!
  const evalFail = evaluateRequiredChecks(
    storedForQueue,
    [
      { id: 1, name: 'build', status: 'completed', conclusion: 'success', completed_at: '2027-01-01T12:00:00Z' },
      { id: 2, name: 'unit', status: 'completed', conclusion: 'success', completed_at: '2027-01-01T12:00:00Z' },
      { id: 3, name: 'security', status: 'completed', conclusion: 'failure', completed_at: '2027-01-01T12:01:00Z' },
    ],
    [],
  );
  assert.equal(evalFail.overall, 'failed');
  assert.equal(evalFail.items.length, 3);
  assert.deepEqual(evalFail.failed.map(i => i.check_key), ['security']);

  // Once `security` passes (even via Commit Status!), all 3 pass.
  const evalPass = evaluateRequiredChecks(
    storedForQueue,
    [
      { id: 1, name: 'build', status: 'completed', conclusion: 'success', completed_at: '2027-01-01T12:00:00Z' },
      { id: 2, name: 'unit', status: 'completed', conclusion: 'success', completed_at: '2027-01-01T12:00:00Z' },
    ],
    [{ context: 'security', state: 'success', updated_at: '2027-01-01T12:02:00Z' }],
  );
  assert.equal(evalPass.overall, 'passed');
  assert.equal(evalPass.items.length, 3);

  // Saving unrelated queue settings (without `required_checks`) preserves all 3 rows, and saveRequiredChecks never wipes GitHub-synced rows.
  const mqCfgSave = await admin('/api/repositories/101/merge-queue/config', 'PUT', {
    base_branch: 'main',
    enabled: false,
    merge_method: 'squash',
    build_concurrency: 5,
    timeout_minutes: 45,
  });
  assert.equal(mqCfgSave.status, 200);
  assert.deepEqual(
    mqCfgSave.value.required_checks.map(i => i.check_key).sort(),
    ['check:build', 'security', 'unit'],
  );

  const afterManualReplace = await saveRequiredChecks(h.store, '101', 'main', [{ check_key: 'status:Gate / Merge' }], 'admin');
  assert.deepEqual(
    afterManualReplace.map(i => `${i.source}:${i.check_key}`).sort(),
    ['github_protection:security', 'github_protection:unit', 'manual:status:Gate / Merge'],
  );
});

test('delivery-progress API folds Issues with linked PRs, deduplicates shared-PR counts, paginates deterministically, reflects merge queue webhooks, and keeps /api/board/issues & /prs backward compatible', async () => {
  const h = await harness();
  try {
    const { admin } = await setup(h);
    const acc = await account(admin);
    await repository(admin, acc.id, '101');
    await repository(admin, acc.id, '202');

    // Configure DigitalMate-style required checks on repo 101
    await admin('/api/repositories/101/required-checks', 'PUT', {
      base_branch: 'main',
      checks: ['status:Gate / L1', 'status:Gate / Merge'],
    });

    const store = h.store;
    // Issue #9124 & #9125 BOTH closed by shared Bot PR #9200 (with Gate / L1 pass + Gate / Merge fail + 2 skipped checks)
    for (const [num, title] of [[9124, 'Shared feature part A'], [9125, 'Shared feature part B']]) {
      await seed(store,
        `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen)
         VALUES('101','issue',?,?,'open',0,'2026-12-10T08:00:00Z','2026-12-10T08:00:00Z','2026-12-10T08:00:00Z','2026-12-10T08:00:00Z')`,
        num, title,
      );
      await store.pg.sql`INSERT INTO pull_request_links(repository_id,issue_number,pr_number,title,state,first_seen_at,last_seen_at) VALUES('101',${num},9200,'feat: shared implementation for #9124 and #9125','open','2026-12-10T08:30:00Z','2026-12-10T08:30:00Z')`;
    }
    await seed(store,
      `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen)
       VALUES('101','pr',9200,'feat: shared implementation for #9124 and #9125','open',0,'2026-12-10T08:30:00Z','2026-12-10T08:30:00Z','2026-12-10T08:30:00Z','2026-12-10T09:00:00Z')`,
    );
    await seed(store,
      `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at)
       VALUES('t-dev-9124','101','development.issue','pr_opened','开发 Issue #9124',9124,'2026-12-10T08:10:00Z','2026-12-10T08:30:00Z')`,
    );
    await seed(store,
      `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
       VALUES('101',9200,'pr-9200','999','101','bot/issue-9124','1111111111111111111111111111111111111111','t-dev-9124',0)`,
    );
    await seed(store,
      `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at) VALUES
        ('101','1111111111111111111111111111111111111111','status:Gate / L1','Gate / L1','completed','success','https://ci.example/l1','2026-12-10T08:50:00Z'),
        ('101','1111111111111111111111111111111111111111','status:Gate / Merge','Gate / Merge','completed','failure','https://ci.example/merge','2026-12-10T08:55:00Z'),
        ('101','1111111111111111111111111111111111111111','check:docs-only','docs-only','completed','skipped',NULL,'2026-12-10T08:55:00Z')`,
    );

    // Issue #9130 with a newly opened bot PR #9205 that has NO board_objects row yet -> must still fold!
    await seed(store,
      `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen)
       VALUES('101','issue',9130,'Newly opened bot PR without board_objects row','open',0,'2026-12-10T09:10:00Z','2026-12-10T09:10:00Z','2026-12-10T09:10:00Z','2026-12-10T09:10:00Z')`,
    );
    await seed(store,
      `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at)
       VALUES('t-dev-9130','101','development.issue','pr_opened','开发 Issue #9130',9130,'2026-12-10T09:11:00Z','2026-12-10T09:15:00Z')`,
    );
    await seed(store,
      `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
       VALUES('101',9205,'pr-9205','999','101','bot/issue-9130','2222222222222222222222222222222222222222','t-dev-9130',0)`,
    );

    // Standalone human PR #9300 enqueued in GitHub native merge queue via webhook
    await seed(store,
      `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen)
       VALUES('101','pr',9300,'chore: enqueue into merge queue','open',0,'2026-12-10T09:20:00Z','2026-12-10T09:20:00Z','2026-12-10T09:20:00Z','2026-12-10T09:25:00Z')`,
    );
    await store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,head_sha,mergeable_state,formal_non_author_approved,human_approvals_count,created_at,updated_at)
      VALUES('101',9300,'chore: enqueue into merge queue','open',0,0,'alice','main','feat/mq','3333333333333333333333333333333333333333','clean',1,1,'2026-12-10T09:20:00Z','2026-12-10T09:25:00Z')`;
    await seed(store,
      `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,updated_at) VALUES
        ('101','3333333333333333333333333333333333333333','status:Gate / L1','Gate / L1','completed','success','2026-12-10T09:22:00Z'),
        ('101','3333333333333333333333333333333333333333','status:Gate / Merge','Gate / Merge','completed','success','2026-12-10T09:23:00Z')`,
    );
    await recordMergeQueueWebhook(store, '101', 'pull_request', {
      action: 'enqueued',
      pull_request: {
        number: 9300,
        base: { ref: 'main' },
        head: { sha: '3333333333333333333333333333333333333333' },
      },
    });

    // Closed Issue #9100 -> must show in counts.done even when include_done=0
    await seed(store,
      `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen)
       VALUES('101','issue',9100,'Historical closed issue','closed',0,'2026-12-09T08:00:00Z','2026-12-09T09:00:00Z','2026-12-09T08:00:00Z','2026-12-09T09:00:00Z')`,
    );

    // 1. Default list (active only): 3 rows (#9124 with #9125, #9130, PR #9300); PR #9200 & #9205 folded into Issues!
    const listRes = await admin('/api/board/delivery-progress?repository_id=101');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.value.required_checks_configured, true);
    assert.equal(listRes.value.total, 3);
    const keys = listRes.value.items.map(i => `${i.object_type}:${i.number}`);
    assert.ok(!keys.includes('pr:9200'), 'linked PR #9200 folded under owning Issues');
    assert.ok(!keys.includes('pr:9205'), 'linked bot PR #9205 folded under Issue #9130');
    assert.ok(keys.includes('issue:9124'));
    assert.ok(!keys.includes('issue:9125'), 'the second Issue of a shared PR is named on the first one\'s row');
    assert.ok(keys.includes('issue:9130'));
    assert.ok(keys.includes('pr:9300'));
    // Shared PR #9200 counts once for #9124 & #9125, and so does its row.
    assert.equal(listRes.value.counts.all, 3);
    assert.equal(listRes.value.counts.done, 1);

    const item9124 = listRes.value.items.find(i => i.object_type === 'issue' && i.number === 9124);
    assert.equal(item9124.bucket, 'needs_human');
    assert.equal(item9124.pull_requests.length, 1);
    assert.deepEqual(item9124.pull_requests[0].shared_with_issues, [9125]);
    assert.deepEqual(item9124.shared_issues.map(i => [i.number, i.title]), [[9125, 'Shared feature part B']]);
    assert.equal(item9124.pull_requests[0].gate.required.failed, 1);
    assert.equal(item9124.pull_requests[0].gate.other.skipped, 1);

    const item9130 = listRes.value.items.find(i => i.object_type === 'issue' && i.number === 9130);
    assert.equal(item9130.pull_requests.length, 1);
    assert.equal(item9130.pull_requests[0].number, 9205);

    const item9300 = listRes.value.items.find(i => i.object_type === 'pr' && i.number === 9300);
    assert.equal(item9300.bucket, 'waiting_ci_or_queue');
    assert.equal(item9300.pull_requests[0].merge_queue.state, 'queued');
    assert.equal(item9300.stages[4].state, 'waiting');

    // 2. Cross-object search: #9200 and #9125 both find the row that carries them
    const sharedSearch = await admin('/api/board/delivery-progress?repository_id=101&q=9125');
    assert.deepEqual(sharedSearch.value.items.map(i => i.number), [9124]);
    const searchRes = await admin('/api/board/delivery-progress?repository_id=101&q=%239200');
    assert.equal(searchRes.status, 200);
    assert.deepEqual(searchRes.value.items.map(i => i.number), [9124]);

    // 2b. Quick-filter query params: object_type, origin (bot/human/no_pr), gate_failed, in_queue, sort & validation
    const typeIssueRes = await admin('/api/board/delivery-progress?repository_id=101&object_type=issue');
    assert.equal(typeIssueRes.status, 200);
    assert.ok(typeIssueRes.value.items.every(i => i.object_type === 'issue'));
    assert.equal(typeIssueRes.value.counts.type_issue, 2);
    assert.equal(typeIssueRes.value.counts.type_pr, 1);

    const typePrRes = await admin('/api/board/delivery-progress?repository_id=101&object_type=pr');
    assert.equal(typePrRes.status, 200);
    assert.deepEqual(typePrRes.value.items.map(i => i.number), [9300]);
    assert.equal(typePrRes.value.items[0].pr_origin, 'human');

    const originHumanRes = await admin('/api/board/delivery-progress?repository_id=101&origin=human');
    assert.equal(originHumanRes.status, 200);
    assert.deepEqual(originHumanRes.value.items.map(i => i.number), [9300]);

    const originBotRes = await admin('/api/board/delivery-progress?repository_id=101&origin=bot');
    assert.equal(originBotRes.status, 200);
    assert.ok(originBotRes.value.items.length === 2 && originBotRes.value.items.every(i => i.is_bot_pr));

    const gateFailedRes = await admin('/api/board/delivery-progress?repository_id=101&gate_failed=1');
    assert.equal(gateFailedRes.status, 200);
    assert.deepEqual(gateFailedRes.value.items.map(i => i.number), [9124]);

    const inQueueRes = await admin('/api/board/delivery-progress?repository_id=101&in_queue=1');
    assert.equal(inQueueRes.status, 200);
    assert.deepEqual(inQueueRes.value.items.map(i => i.number), [9300]);

    const sortNumRes = await admin('/api/board/delivery-progress?repository_id=101&sort=number');
    assert.equal(sortNumRes.status, 200);
    assert.equal(sortNumRes.value.sort, 'number');
    assert.equal(sortNumRes.value.items[0].number, 9300);

    const badType = await admin('/api/board/delivery-progress?repository_id=101&object_type=bogus');
    assert.equal(badType.status, 400);
    assert.equal(badType.value.error, 'invalid_object_type');
    const badOrigin = await admin('/api/board/delivery-progress?repository_id=101&origin=alien');
    assert.equal(badOrigin.status, 400);
    assert.equal(badOrigin.value.error, 'invalid_origin');
    const badSort = await admin('/api/board/delivery-progress?repository_id=101&sort=random');
    assert.equal(badSort.status, 400);
    assert.equal(badSort.value.error, 'invalid_sort');

    // 2c. Third-party bot PR (`dependabot[bot]` in pr_lifecycle_metrics with is_bot_pr=1, not in bot_pull_requests):
    //     MUST NOT appear in `origin=human`, MUST appear in `origin=bot` with `is_external_bot: true` & `is_bot_pr: false`!
    await store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,head_sha,mergeable_state,created_at,updated_at)
      VALUES('101',9305,'chore(deps): bump lodash','open',0,1,'dependabot[bot]','main','dependabot/npm/lodash','dddddddddddddddddddddddddddddddddddddddd','clean','2026-12-10T09:05:00Z','2026-12-10T09:05:00Z')`;
    const humanAfterDep = await admin('/api/board/delivery-progress?repository_id=101&origin=human');
    assert.equal(humanAfterDep.status, 200);
    assert.ok(!humanAfterDep.value.items.some(i => i.number === 9305), 'dependabot[bot] PR must NEVER be returned by origin=human');
    const botAfterDep = await admin('/api/board/delivery-progress?repository_id=101&origin=bot');
    assert.equal(botAfterDep.status, 200);
    const depItem = botAfterDep.value.items.find(i => i.number === 9305);
    assert.ok(depItem, 'dependabot[bot] PR must be included under origin=bot');
    assert.equal(depItem.pr_origin, 'bot');
    assert.equal(depItem.is_bot_pr, false);
    assert.equal(depItem.is_external_bot, true);
    assert.equal(depItem.pull_requests[0].author_login, 'dependabot[bot]');
    await store.pg.sql`DELETE FROM pr_lifecycle_metrics WHERE repository_id='101' AND pr_number=9305`;

    // 3. Deterministic non-overlapping pagination across page 1 and page 2
    const p1 = await admin('/api/board/delivery-progress?repository_id=101&limit=2&offset=0');
    const p2 = await admin('/api/board/delivery-progress?repository_id=101&limit=2&offset=2');
    assert.equal(p1.value.items.length, 2);
    assert.equal(p1.value.has_more, true);
    assert.equal(p2.value.items.length, 1);
    assert.equal(p2.value.has_more, false);
    const combined = [...p1.value.items, ...p2.value.items].map(i => `${i.object_type}:${i.number}`);
    assert.equal(new Set(combined).size, 3, 'pages must never overlap or drop rows');

    // 4. Fixed detail endpoints (both issue and newly opened bot PR without board_objects)
    const detailIssue = await admin('/api/board/delivery-progress/101/issue/9124');
    assert.equal(detailIssue.status, 200);
    assert.equal(detailIssue.value.item.number, 9124);
    assert.equal(detailIssue.value.stage_history.length, 5);
    assert.equal(detailIssue.value.item.pull_requests[0].stages[0].state, 'done', 'linked PR card inside Issue detail must reflect its linked Issue(s), not 无关联 Issue');
    assert.match(detailIssue.value.item.pull_requests[0].stages[0].label, /关联/);
    const detailBotPr = await admin('/api/board/delivery-progress/101/pr/9205');
    assert.equal(detailBotPr.status, 200);
    assert.equal(detailBotPr.value.item.number, 9205);
    const detailMissing = await admin('/api/board/delivery-progress/101/issue/999999');
    assert.equal(detailMissing.status, 404);

    // 5. Real GitHub `merge_group` webhooks with `refs/heads/` prefix -> `verifying`, `invalidated` -> `queued`,
    //    late `destroyed` for old temp branch ignored, and `dequeued` updates state -> `needs_human`.
    await recordMergeQueueWebhook(store, '101', 'merge_group', {
      action: 'checks_requested',
      merge_group: {
        head_ref: 'refs/heads/gh-readonly-queue/main/pr-9300-1111111',
        base_ref: 'refs/heads/main',
      },
    });
    const verifying = await admin('/api/board/delivery-progress/101/pr/9300');
    assert.equal(verifying.value.item.pull_requests[0].merge_queue.state, 'verifying');
    assert.equal(verifying.value.item.pull_requests[0].merge_queue.base_branch, 'main');

    // `destroyed` with reason `invalidated` returns PR to `queued` (rebuilding group, NOT removed!)
    await recordMergeQueueWebhook(store, '101', 'merge_group', {
      action: 'destroyed',
      reason: 'invalidated',
      merge_group: {
        head_ref: 'refs/heads/gh-readonly-queue/main/pr-9300-1111111',
        base_ref: 'refs/heads/main',
      },
    });
    const invalidated = await admin('/api/board/delivery-progress/101/pr/9300');
    assert.equal(invalidated.value.item.pull_requests[0].merge_queue.state, 'queued');
    assert.equal(invalidated.value.item.bucket, 'waiting_ci_or_queue');

    // New merge_group starts verifying; a late `destroyed` for the old temp branch MUST be ignored!
    await recordMergeQueueWebhook(store, '101', 'merge_group', {
      action: 'checks_requested',
      merge_group: {
        head_ref: 'refs/heads/gh-readonly-queue/main/pr-9300-2222222',
        base_ref: 'refs/heads/main',
      },
    });
    await recordMergeQueueWebhook(store, '101', 'merge_group', {
      action: 'destroyed',
      reason: 'checks_failed',
      merge_group: {
        head_ref: 'refs/heads/gh-readonly-queue/main/pr-9300-1111111',
        base_ref: 'refs/heads/main',
      },
    });
    const stillVerifying = await admin('/api/board/delivery-progress/101/pr/9300');
    assert.equal(stillVerifying.value.item.pull_requests[0].merge_queue.state, 'verifying', 'late destroyed for old merge_group branch must not clobber newer verifying group');

    // Webhook dequeued updates PR #9300 merge_queue state -> needs_human
    await recordMergeQueueWebhook(store, '101', 'pull_request', {
      action: 'dequeued',
      reason: 'CHECKS_FAILED',
      pull_request: { number: 9300, base: { ref: 'main' }, head: { sha: '3333333333333333333333333333333333333333' } },
    });
    const afterDequeue = await admin('/api/board/delivery-progress/101/pr/9300');
    assert.equal(afterDequeue.value.item.bucket, 'needs_human');
    assert.equal(afterDequeue.value.item.pull_requests[0].merge_queue.state, 'removed');

    // 5b. Per-reviewer CHANGES_REQUESTED tracking: reviewer A requests changes, reviewer B approves -> STILL blocked!
    await store.pg.sql`INSERT INTO pr_lifecycle_events(id,repository_id,pr_number,event_type,actor_github_id,actor_is_bot,external_ref,meta,occurred_at) VALUES
      ('ev-cr-7001','101',9300,'human_changes_requested','1001',0,'review:7001',${JSON.stringify({ actor_login: 'alice-rev', review_id: 7001 })},'2026-12-10T09:26:00Z'),
      ('ev-ap-7002','101',9300,'human_approved','1002',0,'review:7002',${JSON.stringify({ actor_login: 'bob-rev', review_id: 7002 })},'2026-12-10T09:27:00Z'),
      ('ev-dis-7002','101',9300,'review_dismissed','1002',0,'review_dismissed:7002',${JSON.stringify({ actor_login: 'bob-rev', review_id: 7002 })},'2026-12-10T09:28:00Z')`;
    const stillChangesReq = await admin('/api/board/delivery-progress/101/pr/9300');
    assert.equal(stillChangesReq.value.item.pull_requests[0].review.human.changes_requested, true, 'approval/dismissal by reviewer B must not clear reviewer A changes_requested');
    assert.equal(stillChangesReq.value.item.pull_requests[0].review.human.state, 'blocked');

    // 6. Legacy /api/board/issues and /api/board/prs (both list AND detail) keep original status IDs & append consistent `mainline`
    const legacyIssues = await admin('/api/board/issues?repository_id=101');
    assert.equal(legacyIssues.status, 200);
    const legacy9124 = legacyIssues.value.issues.find(i => i.number === 9124);
    assert.ok(legacy9124.mainline, 'legacy /api/board/issues appends additive mainline');
    assert.equal(legacy9124.mainline.stages.length, 5);
    const legacyPrs = await admin('/api/board/prs?repository_id=101');
    assert.equal(legacyPrs.status, 200);
    const legacy9200 = legacyPrs.value.prs.find(p => p.number === 9200);
    assert.ok(legacy9200.mainline, 'legacy /api/board/prs appends additive mainline');
    assert.deepEqual(legacy9200.mainline.linked_issues.map(i => i.number).sort((a, b) => a - b), [9124, 9125], 'legacy /api/board/prs mainline includes linked issues');
    const legacyPrDetail = await admin('/api/board/prs/101/9200');
    assert.equal(legacyPrDetail.status, 200);
    assert.deepEqual(legacyPrDetail.value.pr.mainline.linked_issues.map(i => i.number).sort((a, b) => a - b), [9124, 9125]);

    // 7. Shared multi-Issue PR deduplication ALSO holds after the shared PR is merged & Issues close (`counts.done`)!
    await store.pg.sql`UPDATE board_objects SET github_state='closed' WHERE repository_id='101' AND object_type='issue' AND object_number IN (9124, 9125)`;
    await store.pg.sql`UPDATE board_objects SET github_state='closed' WHERE repository_id='101' AND object_type='pr' AND object_number=9200`;
    await store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,mergeable_state,created_at,merged_at,closed_at,updated_at)
      VALUES('101',9200,'feat: shared implementation for #9124 and #9125','merged',0,1,'bot','main','bot/issue-9124','clean','2026-12-10T08:30:00Z','2026-12-10T10:00:00Z','2026-12-10T10:00:00Z','2026-12-10T10:00:00Z')
      ON CONFLICT (repository_id, pr_number) DO UPDATE SET state='merged', merged_at='2026-12-10T10:00:00Z'`;
    const mergedSharedList = await admin('/api/board/delivery-progress?repository_id=101&bucket=done');
    assert.equal(mergedSharedList.status, 200);
    // Previously done=1 (#9100), now #9124 + #9125 share merged PR #9200 -> counted ONCE (+1 = 2, NOT 3)!
    assert.equal(mergedSharedList.value.counts.done, 2, 'merged shared multi-Issue PR must deduplicate counts.done');
  } finally {
    await h.stop();
  }
});

test('Step 3: cross-surface consistency across Delivery Progress, Workbench, Inbox, Task Detail, GitHub Progress Card & status revision invalidation', async () => {
  const h = await harness();
  try {
    const { admin } = await setup(h);
    const acc = await account(admin);
    await repository(admin, acc.id, '101');
    const store = h.store;
    const prSha = '9999999999999999999999999999999999999999';
    const humanPrSha = '8888888888888888888888888888888888888888';
    const multiPrOkSha = '7777777777777777777777777777777777777777';
    const multiPrFailSha = '6666666666666666666666666666666666666666';
    const kwPrSha = '5555555555555555555555555555555555555555';
    const partialMergedSha = '4444444444444444444444444444444444444444';

    // Configure manual required check status:Gate / Merge & shadow approval policy
    const putReq = await admin('/api/repositories/101/required-checks', 'PUT', {
      base_branch: 'main',
      checks: ['status:Gate / Merge'],
    });
    assert.equal(putReq.status, 200);
    await store.pg.sql`INSERT INTO approval_policy_revisions(repository_id, revision, document, change_note, actor_id, created_at)
      VALUES('101', 1, ${JSON.stringify({ mode: 'shadow', required_approvals: 2 })}::jsonb, 'shadow baseline', 'admin', '2026-12-10T08:00:00Z')`;
    await store.pg.sql`INSERT INTO approval_policy_heads(repository_id, active_revision, updated_at, updated_by)
      VALUES('101', 1, '2026-12-10T08:00:00Z', 'admin')`;

    // Seed Issue #9400 (needs_help WITHOUT error_code -> must NOT leak raw `needs_help` anywhere!) + Bot PR #9450
    // + Issue #9408 (complete delivery PR #9458 missing `Closes #9408` + human decision)
    // + Issue #9410 with TWO bot PRs (#9460 passing, #9461 failing) + PR review task on #9460
    // + Human PR #9451 reviewed + verifying in merge queue
    await seed(store,
      `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen) VALUES
        ('101','issue',9400,'Unify delivery mainline across all surfaces','open',0,'2026-12-10T08:00:00Z','2026-12-10T08:00:00Z','2026-12-10T08:00:00Z','2026-12-10T09:00:00Z'),
        ('101','pr',9450,'feat: unify mainline (#9400)','open',0,'2026-12-10T08:40:00Z','2026-12-10T08:40:00Z','2026-12-10T08:40:00Z','2026-12-10T09:05:00Z'),
        ('101','pr',9451,'fix: human pr ready for merge','open',0,'2026-12-08T08:00:00Z','2026-12-08T08:00:00Z','2026-12-08T08:00:00Z','2026-12-10T09:10:00Z'),
        ('101','issue',9408,'Complete delivery missing closing keyword','open',0,'2026-12-10T08:00:00Z','2026-12-10T08:00:00Z','2026-12-10T08:00:00Z','2026-12-10T09:08:00Z'),
        ('101','pr',9458,'feat: complete delivery without closes','open',0,'2026-12-10T08:50:00Z','2026-12-10T08:50:00Z','2026-12-10T08:50:00Z','2026-12-10T09:08:00Z'),
        ('101','issue',9410,'Multi-PR issue target resolution','open',0,'2026-12-10T08:00:00Z','2026-12-10T08:00:00Z','2026-12-10T08:00:00Z','2026-12-10T09:10:00Z'),
        ('101','pr',9460,'feat: part 1 passing PR','open',0,'2026-12-10T08:45:00Z','2026-12-10T08:45:00Z','2026-12-10T08:45:00Z','2026-12-10T09:09:00Z'),
        ('101','pr',9461,'feat: part 2 failing PR','open',0,'2026-12-10T08:55:00Z','2026-12-10T08:55:00Z','2026-12-10T08:55:00Z','2026-12-10T09:10:00Z'),
        ('101','issue',9412,'Partial PR merged with active continuation dev','open',0,'2026-12-10T08:00:00Z','2026-12-10T08:00:00Z','2026-12-10T08:00:00Z','2026-12-10T09:14:00Z'),
        ('101','pr',9462,'feat: stage 1 partial PR (merged)','closed',0,'2026-12-10T08:20:00Z','2026-12-10T09:00:00Z','2026-12-10T08:20:00Z','2026-12-10T09:00:00Z')`,
    );
    await seed(store,
      `INSERT INTO tasks(id,repository_id,kind,object_number,status,priority,summary,input,result,head_sha,created_at,updated_at) VALUES
        ('t-s3-9400','101','development.issue',9400,'needs_help','P1','Choose cache eviction policy','{}',?,'','2026-12-10T08:30:00Z','2026-12-10T09:06:00Z'),
        ('t-s3-rev-9451','101','review.pr',9451,'succeeded','P2','Review PR #9451','{}',?,?,'2026-12-10T09:00:00Z','2026-12-10T09:12:00Z'),
        ('t-s3-dev-9408','101','development.issue',9408,'pr_opened','P2','Deliver #9408','{}',?,'','2026-12-10T08:30:00Z','2026-12-10T09:07:00Z'),
        ('t-s3-rev-9408','101','review.issue',9408,'needs_help','P1','Confirm rollout plan for #9408','{}',?,'','2026-12-10T09:08:00Z','2026-12-10T09:09:00Z'),
        ('t-s3-dev-9410a','101','development.issue',9410,'pr_opened','P2','Deliver part 1','{}','{}','','2026-12-10T08:40:00Z','2026-12-10T08:45:00Z'),
        ('t-s3-dev-9410b','101','development.issue',9410,'pr_opened','P2','Deliver part 2','{}','{}','','2026-12-10T08:50:00Z','2026-12-10T08:55:00Z'),
        ('t-s3-rev-9460','101','task.request',9460,'running','P2','Review PR #9460',?,'{}',?,'2026-12-10T09:09:00Z','2026-12-10T09:10:00Z'),
        ('t-s3-rev-9410-iss','101','task.request',9410,'succeeded','P2','Triage Issue #9410',?,'{}','','2026-12-10T08:05:00Z','2026-12-10T08:06:00Z'),
        ('t-s3-rev-writes-only','101','task.request',9460,'running','P2','Generic review via writes grant only',?,'{}',?,'2026-12-10T09:08:00Z','2026-12-10T09:08:30Z'),
        ('t-s3-dev-9412-p1','101','development.issue',9412,'pr_opened','P2','Deliver stage 1 partial PR #9462','{}',?,'','2026-12-10T08:15:00Z','2026-12-10T08:25:00Z'),
        ('t-s3-dev-9412-cont','101','development.issue',9412,'running','P2','Continue stage 2 for #9412','{}','{}','','2026-12-10T09:05:00Z','2026-12-10T09:14:00Z')`,
      JSON.stringify({ human_action: 'Choose LRU or LFU eviction policy' }),
      JSON.stringify({ conclusion: 'approve', recommendation: 'Looks solid', findings: [] }),
      humanPrSha,
      JSON.stringify({ pr_number: 9458 }),
      JSON.stringify({ conclusion: 'human_decision_required', human_action: 'Confirm rollout plan' }),
      JSON.stringify({ target: { type: 'pr', number: 9460 }, contract: { endpoint: 'review' } }),
      multiPrOkSha,
      JSON.stringify({ target: { type: 'issue', number: 9410 }, contract: { endpoint: 'review' } }),
      JSON.stringify({ target: { type: 'pr', number: 9460 }, contract: { endpoint: 'report' } }),
      multiPrOkSha,
      JSON.stringify({ pr_number: 9462 }),
    );
    await store.pg.sql`INSERT INTO task_write_grants(task_id, writes, revision, updated_at)
      VALUES('t-s3-rev-writes-only', '["review"]'::jsonb, 1, '2026-12-10T09:08:00Z')`;
    await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,handoff_pr,closing_keyword_pr,closing_keyword_ok,closing_keyword_checked_at,created_at,updated_at) VALUES
      ('t-s3-9400','101',9400,'zh',${JSON.stringify({ plan: { conclusion: '实现统一交付主线', changes: ['src/board/workbench.ts'] }, completed: { delivery_status: 'partial', remaining_items: ['补齐收口测试'] } })},9450,9450,0,'2026-12-10T09:05:00Z','2026-12-10T08:30:00Z','2026-12-10T09:06:00Z'),
      ('t-s3-dev-9408','101',9408,'zh',${JSON.stringify({ completed: { changes: ['complete fix'], tests: ['npm test'], delivery_status: 'complete' } })},9458,9458,0,'2026-12-10T09:07:00Z','2026-12-10T08:30:00Z','2026-12-10T09:07:00Z'),
      ('t-s3-dev-9410a','101',9410,'en',${JSON.stringify({ completed: { changes: ['part 1'], tests: ['npm test'], delivery_status: 'partial', remaining_items: ['part 2'] } })},9460,NULL,0,NULL,'2026-12-10T08:40:00Z','2026-12-10T08:45:00Z'),
      ('t-s3-dev-9412-p1','101',9412,'zh',${JSON.stringify({ completed: { changes: ['stage 1'], tests: ['npm test'], delivery_status: 'partial', remaining_items: ['Finish stage 2'] } })},9462,NULL,0,NULL,'2026-12-10T08:15:00Z','2026-12-10T08:25:00Z')`;
    await seed(store,
      `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES
        ('101',9450,'pr-9450','999','101','bot/issue-9400',?,'t-s3-9400',1),
        ('101',9458,'pr-9458','999','101','bot/issue-9408',?,'t-s3-dev-9408',0),
        ('101',9460,'pr-9460','999','101','bot/issue-9410-a',?,'t-s3-dev-9410a',0),
        ('101',9461,'pr-9461','999','101','bot/issue-9410-b',?,'t-s3-dev-9410b',0),
        ('101',9462,'pr-9462','999','101','bot/issue-9412-p1',?,'t-s3-dev-9412-p1',0)`,
      prSha, kwPrSha, multiPrOkSha, multiPrFailSha, partialMergedSha,
    );
    await store.pg.sql`INSERT INTO pull_request_links(repository_id,issue_number,pr_number,title,state,first_seen_at,last_seen_at) VALUES
      ('101',9400,9450,'feat: unify mainline (#9400)','open','2026-12-10T08:40:00Z','2026-12-10T09:05:00Z'),
      ('101',9410,9460,'feat: part 1 passing PR','open','2026-12-10T08:45:00Z','2026-12-10T09:09:00Z'),
      ('101',9410,9461,'feat: part 2 failing PR','open','2026-12-10T08:55:00Z','2026-12-10T09:10:00Z'),
      ('101',9412,9462,'feat: stage 1 partial PR (merged)','merged','2026-12-10T08:20:00Z','2026-12-10T09:00:00Z')`;
    await store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,head_sha,mergeable_state,is_high_risk,high_risk_reasons,ready_for_review_at,created_at,merged_at,closed_at,updated_at) VALUES
      ('101',9450,'feat: unify mainline (#9400)','open',0,1,'bot','main','bot/issue-9400',${prSha},'clean',0,'[]','2026-12-10T08:40:00Z','2026-12-10T08:40:00Z',NULL,NULL,'2026-12-10T09:05:00Z'),
      ('101',9451,'fix: human pr ready for merge','open',0,0,'carol','main','carol/fix',${humanPrSha},'dirty',1,${JSON.stringify(['sensitive_path'])},'2026-12-08T08:00:00Z','2026-12-08T08:00:00Z',NULL,NULL,'2026-12-10T09:12:00Z'),
      ('101',9458,'feat: complete delivery without closes','open',0,1,'bot','main','bot/issue-9408',${kwPrSha},'clean',0,'[]','2026-12-10T08:50:00Z','2026-12-10T08:50:00Z',NULL,NULL,'2026-12-10T09:08:00Z'),
      ('101',9460,'feat: part 1 passing PR','open',0,1,'bot','main','bot/issue-9410-a',${multiPrOkSha},'clean',0,'[]','2026-12-10T08:45:00Z','2026-12-10T08:45:00Z',NULL,NULL,'2026-12-10T09:09:00Z'),
      ('101',9461,'feat: part 2 failing PR','open',0,1,'bot','main','bot/issue-9410-b',${multiPrFailSha},'clean',0,'[]','2026-12-10T08:55:00Z','2026-12-10T08:55:00Z',NULL,NULL,'2026-12-10T09:10:00Z'),
      ('101',9462,'feat: stage 1 partial PR (merged)','merged',0,1,'bot','main','bot/issue-9412-p1',${partialMergedSha},'clean',0,'[]','2026-12-10T08:20:00Z','2026-12-10T08:20:00Z','2026-12-10T09:00:00Z','2026-12-10T09:00:00Z','2026-12-10T09:00:00Z')`;
    await store.pg.sql`INSERT INTO approval_gate_evaluations(repository_id, head_sha, pr_number, policy_revision, policy_definitions_version, mode, trigger_source, outcome, conclusion, required_approvals, qualifying_approvals, missing_approvals, evaluated_at)
      VALUES('101', ${prSha}, 9450, 1, 'v1', 'shadow', 'pr_synchronize', 'pending', 'neutral', 2, 0, 2, '2026-12-10T09:05:30Z')`;
    await seed(store,
      `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at) VALUES
        ('101',?,'status:Gate / Merge','Gate / Merge','completed','failure','https://ci.example/gate-9450','2026-12-10T09:06:00Z'),
        ('101',?,'check:unit','unit','completed','skipped','https://ci.example/unit-9450','2026-12-10T09:06:00Z'),
        ('101',?,'check:lint','lint','completed','success','https://ci.example/lint-9450','2026-12-10T09:06:00Z'),
        ('101',?,'status:Gate / Merge','Gate / Merge','completed','success','https://ci.example/gate-9451','2026-12-10T09:11:00Z'),
        ('101',?,'check:optional','optional','completed','skipped','https://ci.example/opt-9451','2026-12-10T09:11:00Z'),
        ('101',?,'status:Gate / Merge','Gate / Merge','completed','success','https://ci.example/gate-9458','2026-12-10T09:08:00Z'),
        ('101',?,'status:Gate / Merge','Gate / Merge','completed','success','https://ci.example/gate-9460','2026-12-10T09:09:00Z'),
        ('101',?,'status:Gate / Merge','Gate / Merge','completed','failure','https://ci.example/gate-9461','2026-12-10T09:10:00Z')`,
      prSha, prSha, prSha, humanPrSha, humanPrSha, kwPrSha, multiPrOkSha, multiPrFailSha,
    );
    await store.pg.sql`INSERT INTO pr_merge_queue_states(repository_id,pr_number,source,base_branch,state,position,locked_head_sha,reason,updated_at) VALUES
      ('101',9450,'launchpad','main','queued',1,${prSha},NULL,'2026-12-10T09:06:30Z'),
      ('101',9451,'github_native','main','verifying',1,${humanPrSha},NULL,'2026-12-10T09:12:30Z')`;

    // Query ALL 5 surfaces (Delivery Progress, Fixed Detail, Workbench, Global Inbox, Task Detail + GitHub Progress Card)
    const [
      dpList, dpIssue9400, dpIssue9408, dpIssue9412, dpPr9450, dpPr9451, dpPr9458, dpPr9460,
      repoWb, allProjects,
      task9400, taskRev9460, taskRev9410Iss, taskRev9408, taskRevWritesOnly, taskCont9412,
      ghProgressCard9450, ghProgressCard9458, ghPrCards9460,
    ] = await Promise.all([
      admin('/api/board/delivery-progress?repository_id=101'),
      admin('/api/board/delivery-progress/101/issue/9400'),
      admin('/api/board/delivery-progress/101/issue/9408'),
      admin('/api/board/delivery-progress/101/issue/9412'),
      admin('/api/board/delivery-progress/101/pr/9450'),
      admin('/api/board/delivery-progress/101/pr/9451'),
      admin('/api/board/delivery-progress/101/pr/9458'),
      admin('/api/board/delivery-progress/101/pr/9460'),
      admin('/api/repositories/101/workbench'),
      admin('/api/board/delivery-progress?limit=100'),
      admin('/api/tasks/t-s3-9400'),
      admin('/api/tasks/t-s3-rev-9460'),
      admin('/api/tasks/t-s3-rev-9410-iss'),
      admin('/api/tasks/t-s3-rev-9408'),
      admin('/api/tasks/t-s3-rev-writes-only'),
      admin('/api/tasks/t-s3-dev-9412-cont'),
      readProgressCardSection(store, 't-s3-9400', { prNumber: 9450 }),
      readProgressCardSection(store, 't-s3-dev-9408', { prNumber: 9458 }),
      readPrProgressCards(store, '101', 9460),
    ]);

    for (const res of [dpList, dpIssue9400, dpIssue9408, dpIssue9412, dpPr9450, dpPr9451, dpPr9458, dpPr9460, repoWb, allProjects, task9400, taskRev9460, taskRev9410Iss, taskRev9408, taskRevWritesOnly, taskCont9412]) {
      assert.equal(res.status, 200);
    }

    // 1. Issue #9400: exact stages + FULL headline equality across all surfaces, AND zero raw `needs_help` leak!
    const fromList = dpList.value.items.find(i => i.object_type === 'issue' && i.number === 9400);
    const fromDetail = dpIssue9400.value.item;
    const fromWbDecision = repoWb.value.decisions.find(d => d.source_type === 'issue' && d.object_number === 9400);
    const fromAllProjects = allProjects.value.items.find(i => i.object_type === 'issue' && i.number === 9400);
    const fromTask = task9400.value.delivery_mainline;

    assert.ok(fromList && fromDetail && fromWbDecision?.mainline && fromAllProjects && fromTask && ghProgressCard9450);
    assert.equal(task9400.value.delivery_task_stage, 'pr');
    assert.doesNotMatch(JSON.stringify(fromList.headline), /needs_help/, 'user-facing headline must never leak raw needs_help');
    assert.doesNotMatch(JSON.stringify(fromList.stages), /needs_help/, 'user-facing stage labels/details must never leak raw needs_help');
    for (const [label, ml] of [
      ['fixed-detail', fromDetail],
      ['repo-workbench-decision', fromWbDecision.mainline],
      ['all-projects-list', fromAllProjects],
      ['task-detail', fromTask],
    ]) {
      assert.deepEqual(ml.stages, fromList.stages, `${label} stages must match Delivery Progress`);
      assert.deepEqual(ml.headline, fromList.headline, `${label} full headline (now/blocked_on/waiting_on) must match Delivery Progress`);
      assert.equal(ml.detail_url, '#/projects/101/delivery/issue/9400', `${label} detail_url must point to fixed mainline`);
      assert.equal(ml.pull_requests[0].gate.configured, true, `${label} gate.configured`);
      assert.equal(ml.pull_requests[0].gate.required.failed, 1, `${label} failing required check`);
      assert.equal(ml.pull_requests[0].gate.all_skipped, 1, `${label} skipped check separated from passed`);
      assert.equal(ml.pull_requests[0].merge_queue.state, 'queued', `${label} merge queue projection`);
      assert.equal(ml.pull_requests[0].review.human.approval_policy_mode, 'shadow', `${label} shadow approval mode`);
    }
    // PR progress card on PR #9450 renders PR #9450's OWN canonical 5-stage mainline + headline + zero raw needs_help
    const pr9450Mainline = dpPr9450.value.item;
    for (const st of pr9450Mainline.stages) {
      assert.ok(ghProgressCard9450.includes(st.label), `GitHub PR #9450 progress card must include canonical PR stage label "${st.label}"`);
    }
    assert.ok(ghProgressCard9450.includes(pr9450Mainline.headline.now), 'GitHub PR #9450 progress card must include canonical headline.now');
    assert.doesNotMatch(ghProgressCard9450, /needs_help/);

    // 2. Issue #9408: missing `Closes #9408` blocker MUST match identically on Delivery Progress, Fixed Detail, Workbench, Inbox, AND PR card delivery block!
    const kwList = dpList.value.items.find(i => i.object_type === 'issue' && i.number === 9408);
    const kwDetail = dpIssue9408.value.item;
    const kwWb = repoWb.value.decisions.find(d => d.source_type === 'issue' && d.object_number === 9408);
    const kwAll = allProjects.value.items.find(i => i.object_type === 'issue' && i.number === 9408);
    assert.ok(kwList && kwDetail && kwWb?.mainline && kwAll && ghProgressCard9458);
    assert.match(kwDetail.headline.blocked_on || '', /Closes #9408/);
    assert.deepEqual(kwList.headline, kwDetail.headline);
    assert.deepEqual(kwWb.mainline.headline, kwDetail.headline, 'Workbench decision card must preserve missing Closes #N blocker');
    assert.deepEqual(kwAll.headline, kwDetail.headline, 'The list of all projects must preserve missing Closes #N blocker');
    for (const st of dpPr9458.value.item.stages) {
      assert.ok(ghProgressCard9458.includes(st.label), `PR #9458 progress card must render PR #9458 stage "${st.label}"`);
    }
    assert.match(ghProgressCard9458, /Closes #9408/, 'PR #9458 progress card must keep missing Closes #9408 notice');

    // 3. Multi-PR Issue #9410 -> PR #9460 (passing) vs PR #9461 (failing):
    //    PR review task AND PR progress card on #9460 MUST resolve PR #9460's own mainline (NOT Issue #9410 / PR #9461)!
    assert.equal(taskRev9460.value.delivery_mainline.object_type, 'pr');
    assert.equal(taskRev9460.value.delivery_mainline.number, 9460);
    assert.deepEqual(taskRev9460.value.delivery_mainline.stages, dpPr9460.value.item.stages);
    assert.deepEqual(taskRev9460.value.delivery_mainline.headline, dpPr9460.value.item.headline);
    assert.equal(taskRev9460.value.delivery_task_stage, 'review');
    // Generic task.request with contract.endpoint='report' and ONLY `writes: ['review']` MUST classify as 'review' (F8)
    assert.equal(taskRevWritesOnly.value.delivery_task_stage, 'review', 'writes-only review grant task must classify as review stage');
    // PR #9460's English GitHub progress card must render PR #9460's own passing gate (never sibling PR #9461's failure) and ZERO CJK!
    assert.equal(ghPrCards9460.length, 1);
    assert.doesNotMatch(ghPrCards9460[0], /[\u4e00-\u9fff]/, 'English PR progress card must contain no CJK characters');
    assert.match(ghPrCards9460[0], /PR #9460 opened/);
    assert.match(ghPrCards9460[0], /1\/1 passed/);
    assert.doesNotMatch(ghPrCards9460[0], /9461|failed/i, 'PR #9460 card must never display sibling PR #9461 failure');
    // Issue review tasks (both task.request with contract.endpoint='review' AND legacy review.issue) resolve to stage 'issue'!
    assert.equal(taskRev9410Iss.value.delivery_mainline.object_type, 'issue');
    assert.equal(taskRev9410Iss.value.delivery_mainline.number, 9410);
    assert.equal(taskRev9410Iss.value.delivery_task_stage, 'issue');
    assert.equal(taskRev9408.value.delivery_task_stage, 'issue');

    // 4. Open Issue #9412 with already-merged partial PR #9462 + active continuation dev task (F7):
    //    MUST stay `bot_working` (NEVER `done`!) with partial delivery stages across Delivery Progress, Fixed Detail, and Task Detail!
    const partList = dpList.value.items.find(i => i.object_type === 'issue' && i.number === 9412);
    const partDetail = dpIssue9412.value.item;
    const partTaskMl = taskCont9412.value.delivery_mainline;
    assert.ok(partList && partDetail && partTaskMl);
    for (const [label, ml] of [
      ['list', partList],
      ['fixed-detail', partDetail],
      ['task-detail', partTaskMl],
    ]) {
      assert.equal(ml.bucket, 'bot_working', `${label}: merged partial PR + active continuation dev must NEVER be done`);
      assert.equal(ml.stages[0].label, '分步交付中', `${label}: Issue stage reflects partial delivery`);
      assert.equal(ml.stages[1].state, 'active', `${label}: PR stage reflects active continuation dev`);
      assert.equal(ml.stages[2].state, 'not_started', `${label}: Gate stage grays out while next PR is not opened yet`);
      assert.equal(ml.stages[3].state, 'not_started', `${label}: Review stage grays out while next PR is not opened yet`);
      assert.equal(ml.stages[4].state, 'waiting', `${label}: Merge stage must NOT claim done while continuation dev is active`);
      assert.match(ml.stages[4].label, /部分 PR 已合入/);
    }

    // 4. Verify human PR #9451 across Fixed Detail, Collaboration Workbench, and the list of all projects
    const prFromDetail = dpPr9451.value.item;
    const prFromWb = repoWb.value.human_reviews.human_prs.find(p => p.number === 9451);
    const prFromAll = allProjects.value.items.find(i => i.object_type === 'pr' && i.number === 9451);
    assert.ok(prFromDetail && prFromWb?.mainline && prFromAll);
    for (const [label, card, mainline, pr] of [['repo-workbench-review', prFromWb, prFromWb.mainline, prFromWb], ['all-projects-list', prFromAll, prFromAll, prFromAll.pull_requests[0]]]) {
      assert.deepEqual(mainline.stages, prFromDetail.stages, `${label} stages match fixed PR detail`);
      assert.deepEqual(mainline.headline, prFromDetail.headline, `${label} full headline match fixed PR detail`);
      assert.equal(card.detail_url, '#/projects/101/delivery/pr/9451', `${label} detail_url`);
      assert.equal(pr.gate.required.passed, 1, `${label} required check passed`);
      assert.equal(pr.gate.all_skipped, 1, `${label} skipped check never counted as passed`);
      assert.equal(pr.merge_queue.state, 'verifying', `${label} merge queue verifying`);
      assert.equal(card.has_conflict, true, `${label} conflict hydrated from canonical mainline`);
      assert.equal(card.is_high_risk, true, `${label} high-risk hydrated from canonical mainline`);
    }

    // 5. Workbench status revision invalidates on merge queue, required checks, AND approval updates
    const stBefore = await admin('/api/repositories/101/workbench/status');
    await store.pg.sql`UPDATE pr_merge_queue_states SET state='removed', reason='CHECKS_FAILED', updated_at='2026-12-10T09:15:00Z' WHERE repository_id='101' AND pr_number=9451`;
    const stAfterQueue = await admin('/api/repositories/101/workbench/status');
    assert.notEqual(stAfterQueue.value.revision, stBefore.value.revision, 'workbench status revision must change on merge queue update');
    await store.pg.sql`UPDATE repository_required_checks SET updated_at='2026-12-10T09:16:00Z' WHERE repository_id='101'`;
    const stAfterReq = await admin('/api/repositories/101/workbench/status');
    assert.notEqual(stAfterReq.value.revision, stAfterQueue.value.revision, 'workbench status revision must change on required check update');
    await store.pg.sql`UPDATE pr_lifecycle_metrics SET formal_non_author_approved=1, human_approvals_count=1, updated_at='2026-12-10T09:17:00Z' WHERE repository_id='101' AND pr_number=9451`;
    const stAfterApproval = await admin('/api/repositories/101/workbench/status');
    assert.notEqual(stAfterApproval.value.revision, stAfterReq.value.revision, 'workbench status revision must change on approval update');
  } finally {
    await h.stop();
  }
});
