import { oldSql } from '../../../../dist/db/old-sql.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { PrMetricsBackfillWorker, queueRepositoryBackfill } from '../../../../dist/pr-metrics/backfill.js';
import { getRepositoryDeliverySnapshot } from '../../../../dist/pr-metrics/snapshot.js';
import { TaskError } from '../../../../dist/agent/common.js';
import { servePublishedBoard } from '../../../../dist/public-board/serve.js';
import { configuredRedactor } from '../../../../dist/core/redaction.js';

test('PR metrics end-to-end: idempotent webhooks, REST RBAC, workbench/PR/caretaking fusion, ManagementService, and sanitized public board', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  await repository(admin, acc.id, '102');

  // Create a project_admin scoped ONLY to repo 101 (no access to 102)
  const pAdminPassword = testPassword();
  const pAdminRes = await admin('/api/users', 'POST', {
    username: 'repo101admin',
    password: pAdminPassword,
    repository_ids: ['101'],
  });
  assert.equal(pAdminRes.status, 201);
  const pAdmin = h.client();
  const loginRes = await pAdmin('/api/auth/login', 'POST', {
    username: 'repo101admin',
    password: pAdminPassword,
  });
  assert.equal(loginRes.status, 200);

  const nowMs = Date.now();
  const hoursAgo = (hrs) => new Date(nowMs - hrs * 3_600_000).toISOString();

  const sendHook = async (event, deliveryId, payload) => {
    const res = await h.hook(acc.path, acc.secret, deliveryId, payload, { 'X-GitHub-Event': event });
    assert.equal(res.status, 200);
    return res.value;
  };

  const repoMeta = { id: 101, full_name: 'fixture/project-101', default_branch: 'main', owner: { id: 10, login: 'fixture' } };

  // 1. Deliver realistic webhook sequence: PR #10 opened -> reviewed (COMMENTED + human APPROVED) -> merged
  await sendHook('pull_request', 'd-10-open', {
    action: 'opened',
    repository: repoMeta,
    pull_request: {
      number: 10, title: 'feat: payment checkout', state: 'open', draft: false,
      user: { id: 201, login: 'author-a', type: 'User' },
      base: { ref: 'main' }, head: { ref: 'feat/pay', sha: 'sha10' },
      created_at: hoursAgo(20), updated_at: hoursAgo(20), changed_files: 4, additions: 140, deletions: 15,
    },
  });
  await sendHook('pull_request_review', 'd-10-comment', {
    action: 'submitted',
    repository: repoMeta,
    pull_request: { number: 10, base: { ref: 'main' }, head: { ref: 'feat/pay', sha: 'sha10' }, user: { id: 201, login: 'author-a', type: 'User' } },
    review: { id: 7001, state: 'commented', submitted_at: hoursAgo(18), user: { id: 202, login: 'rev-b', type: 'User' }, body: 'nit' },
  });
  await sendHook('pull_request_review', 'd-10-appr', {
    action: 'submitted',
    repository: repoMeta,
    pull_request: { number: 10, base: { ref: 'main' }, head: { ref: 'feat/pay', sha: 'sha10' }, user: { id: 201, login: 'author-a', type: 'User' } },
    review: { id: 7002, state: 'approved', submitted_at: hoursAgo(15), user: { id: 202, login: 'rev-b', type: 'User' }, body: 'lgtm' },
  });
  await sendHook('pull_request', 'd-10-merge', {
    action: 'closed',
    repository: repoMeta,
    pull_request: {
      number: 10, title: 'feat: payment checkout', state: 'closed', merged: true, draft: false,
      user: { id: 201, login: 'author-a', type: 'User' },
      base: { ref: 'main' }, head: { ref: 'feat/pay', sha: 'sha10' }, merge_commit_sha: '1010101010101010',
      created_at: hoursAgo(20), updated_at: hoursAgo(10), merged_at: hoursAgo(10), closed_at: hoursAgo(10),
    },
  });
  // Revert PR #11 reverting #10
  await sendHook('pull_request', 'd-11-revert', {
    action: 'closed',
    repository: repoMeta,
    pull_request: {
      number: 11, title: 'Revert "feat: payment checkout (#10)"', body: 'This reverts commit 1010101010101010.',
      state: 'closed', merged: true, draft: false,
      user: { id: 202, login: 'rev-b', type: 'User' },
      base: { ref: 'main' }, head: { ref: 'revert-10', sha: 'sha11' }, merge_commit_sha: '1111111111111111',
      created_at: hoursAgo(6), updated_at: hoursAgo(5), merged_at: hoursAgo(5), closed_at: hoursAgo(5),
    },
  });
  // Idempotent duplicate replay of d-11-revert must be deduplicated cleanly
  await sendHook('pull_request', 'd-11-revert', {
    action: 'closed',
    repository: repoMeta,
    pull_request: {
      number: 11, title: 'Revert "feat: payment checkout (#10)"', body: 'This reverts commit 1010101010101010.',
      state: 'closed', merged: true, draft: false,
      user: { id: 202, login: 'rev-b', type: 'User' },
      base: { ref: 'main' }, head: { ref: 'revert-10', sha: 'sha11' }, merge_commit_sha: '1111111111111111',
      created_at: hoursAgo(6), updated_at: hoursAgo(5), merged_at: hoursAgo(5), closed_at: hoursAgo(5),
    },
  });
  // Open high-risk conflicted PR #12 stale for 30h
  await sendHook('pull_request', 'd-12-open', {
    action: 'opened',
    repository: repoMeta,
    pull_request: {
      number: 12, title: 'sec: rotate jwt key', state: 'open', draft: false,
      mergeable: false, mergeable_state: 'dirty',
      labels: [{ name: 'security' }],
      user: { id: 203, login: 'sec-dev', type: 'User' },
      base: { ref: 'main' }, head: { ref: 'sec/jwt', sha: 'sha12' },
      created_at: hoursAgo(30), updated_at: hoursAgo(2),
    },
  });
  // Main CI failure 3h ago (>2h breached) + Nightly failure
  await sendHook('workflow_run', 'd-ci-fail', {
    action: 'completed',
    repository: repoMeta,
    workflow_run: {
      id: 9001, name: 'Unit Checks', path: '.github/workflows/checks.yml',
      event: 'push', head_branch: 'main', head_sha: 'badmainsha', conclusion: 'failure',
      updated_at: hoursAgo(3),
    },
  });
  await sendHook('workflow_run', 'd-nightly-1', {
    action: 'completed',
    repository: repoMeta,
    workflow_run: {
      id: 9101, name: 'Nightly Suite', path: '.github/workflows/nightly.yml',
      event: 'schedule', head_branch: 'main', head_sha: 'nsha1', conclusion: 'failure',
      updated_at: hoursAgo(26),
    },
  });
  await sendHook('workflow_run', 'd-nightly-2', {
    action: 'completed',
    repository: repoMeta,
    workflow_run: {
      id: 9102, name: 'Nightly Suite', path: '.github/workflows/nightly.yml',
      event: 'schedule', head_branch: 'main', head_sha: 'nsha2', conclusion: 'failure',
      updated_at: hoursAgo(2),
    },
  });

  // 2. Verify single-repo overview API & RBAC
  const ovRes = await pAdmin('/api/repositories/101/pr-metrics/overview?window=7d&include_timeseries=1');
  assert.equal(ovRes.status, 200);
  assert.equal(ovRes.value.quality.reverts_7d_count, 1);
  assert.equal(ovRes.value.velocity.merged_7d_count, 2); // #10 and #11
  assert.equal(ovRes.value.guardrails.high_risk_stale.count, 1);
  assert.deepEqual(ovRes.value.guardrails.high_risk_stale.pr_numbers, [12]);
  assert.equal(ovRes.value.guardrails.open_conflicts.conflicted_count, 1);
  assert.equal(ovRes.value.guardrails.open_conflicts.breached, true);
  assert.equal(ovRes.value.guardrails.main_ci.status, 'broken');
  assert.equal(ovRes.value.guardrails.main_ci.breached, true);
  assert.equal(ovRes.value.nightly.workflows.length, 1);
  assert.equal(ovRes.value.nightly.workflows[0].consecutive_failures, 2);
  assert.equal(ovRes.value.nightly.workflows[0].consecutive_failures_breached, true);
  assert.ok(Array.isArray(ovRes.value.timeseries));
  assert.deepEqual(ovRes.value.permissions, { can_write_tasks: true, can_configure: true });

  // Project admin for 101 is forbidden from reading 102
  const forbRes = await pAdmin('/api/repositories/102/pr-metrics/overview');
  assert.equal(forbRes.status, 403);

  // Cross-repo snapshot scopes to authorized repos only (pAdmin sees only 101; super_admin sees 101 & 102)
  const crossPAdmin = await pAdmin('/api/pr-metrics/cross-repo-snapshot?window=7d');
  assert.equal(crossPAdmin.status, 200);
  assert.deepEqual(crossPAdmin.value.repositories.map(r => r.repository_id), ['101']);

  const crossAdmin = await admin('/api/pr-metrics/cross-repo-snapshot?window=7d');
  assert.equal(crossAdmin.status, 200);
  assert.equal(crossAdmin.value.repositories.length, 2);
  assert.equal(crossAdmin.value.repositories[0].repository_id, '101'); // breached repo sorted first
  for (const row of crossAdmin.value.repositories) {
    assert.equal(row.public_board_url, null);
    assert.ok(row.headline, `headline present for ${row.repository_id}`);
    assert.equal(row.headline.window.name, '7d');
    assert.equal(row.headline.metrics.length, 4);
    assert.equal(row.headline.sufficient, false);
    assert.ok(row.headline.metrics.every(metric => metric.status === 'gray'));
  }

  // 3. Settings PATCH + attribution manual create & confirm/dismiss
  const patchRes = await admin('/api/repositories/101/pr-metrics/settings', 'PATCH', {
    merge_p90_target_hours: 48,
    release_cadence_days: 14,
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.value.settings.merge_p90_target_hours, 48);
  assert.equal(patchRes.value.settings.release_cadence_days, 14);

  const addAttr = await admin('/api/repositories/101/pr-metrics/attributions', 'POST', {
    target_pr_number: 10,
    outcome_kind: 'fix_forward',
    evidence_type: 'manual',
    evidence_ref: 'manual:1',
    reason: 'hotfix confirmed',
  });
  assert.equal(addAttr.status, 201);
  const attrId = addAttr.value.attribution.id;
  const dismissAttr = await admin(`/api/repositories/101/pr-metrics/attributions/${attrId}`, 'PATCH', {
    confidence: 'manual_dismissed',
    reason: 'not a regression',
  });
  assert.equal(dismissAttr.status, 200);
  assert.equal(dismissAttr.value.attribution.confidence, 'manual_dismissed');

  // 4. Verify Workbench, PR Progress filters, and Caretaking overview fusion
  const wbRes = await admin('/api/repositories/101/workbench');
  assert.equal(wbRes.status, 200);
  assert.equal(wbRes.value.public_board_url, null);
  assert.equal(wbRes.value.delivery_guardrails.main_ci.breached, true);
  assert.equal(wbRes.value.delivery_guardrails.high_risk_stale.count, 1);

  const prsHighRisk = await admin('/api/board/prs?repository_id=101&high_risk_stale=1');
  assert.equal(prsHighRisk.status, 200);
  assert.equal(prsHighRisk.value.counts.high_risk_stale, 1);
  assert.equal(prsHighRisk.value.counts.conflicted, 1);
  assert.equal(prsHighRisk.value.prs.length, 1);
  assert.equal(prsHighRisk.value.prs[0].number, 12);
  assert.equal(prsHighRisk.value.prs[0].high_risk_stale, true);
  assert.equal(prsHighRisk.value.prs[0].has_conflict, true);

  const ctOverview = await admin('/api/repositories/101/overview');
  assert.equal(ctOverview.status, 200);
  assert.equal(ctOverview.value.public_board_url, null);
  assert.equal(ctOverview.value.delivery_health.repository_id, '101');
  assert.equal(ctOverview.value.delivery_health.guardrails.main_ci.breached, true);

  // 5. Verify ManagementService read queries & settings command via HTTP management API
  const qSingle = await admin('/api/management/query', 'POST', {
    operation: 'get_pr_metrics',
    target: { project_id: '101' },
    arguments: { window: '7d', include_timeseries: true },
  });
  assert.equal(qSingle.status, 201);
  assert.equal(qSingle.value.project_id, '101');
  assert.equal(qSingle.value.quality.reverts_7d_count, 1);
  assert.equal(qSingle.value.public_board_url, null);
  assert.equal(qSingle.value.console_path, '#/projects/101/integrations?tab=board');
  assert.ok(Array.isArray(qSingle.value.timeseries));

  const qCross = await admin('/api/management/query', 'POST', {
    operation: 'get_cross_repo_delivery_snapshot',
    target: {},
    arguments: { window: '7d', only_breached: true },
  });
  assert.equal(qCross.status, 201);
  assert.equal(qCross.value.repositories.length, 1);
  assert.equal(qCross.value.repositories[0].repository_id, '101');

  const cmd = await admin('/api/management/commands', 'POST', {
    operation: 'pr_metrics.settings.update',
    target: { project_id: '101' },
    arguments: { merge_p90_target_hours: 36 },
    expected_revision: qSingle.value.revision,
    idempotency_key: 'idem-pr-metrics-1',
    source_conversation: 'conv-1',
    source_message: 'msg-1',
  });
  assert.equal(cmd.status, 201);
  assert.equal(cmd.value.state, 'succeeded');
  assert.equal(cmd.value.result.settings.merge_p90_target_hours, 36);
  assert.equal(cmd.value.result.public_board_url, null);
  assert.equal(cmd.value.result.console_path, '#/projects/101/integrations?tab=board');

  // 6. Verify Public Board live serving injects sanitized deliveryHealth on both single-repo & /dashboard/data/index.json
  const snapDir = mkdtempSync(join(tmpdir(), 'pb-delivery-snap-'));
  t.after(() => rmSync(snapDir, { recursive: true, force: true }));
  mkdirSync(join(snapDir, 'board/data'), { recursive: true });
  writeFileSync(join(snapDir, 'summary.json'), JSON.stringify({
    owner: 'fixture', name: 'project-101', fullName: 'fixture/project-101',
    htmlUrl: 'https://github.com/fixture/project-101', description: null, defaultBranch: 'main',
  }));
  await h.store.settings.set('public_board.origin', { origin: 'https://boards.example.test', checked_at: new Date().toISOString() });
  await oldSql(h.store.pg).run(
    `INSERT INTO public_board_jobs(account_id,repository_id,generation,collected_generation,active_path,attempts,next_attempt,last_collected_at)
     VALUES(?,'101',1,1,?,0,0,?) ON CONFLICT(account_id,repository_id) DO UPDATE SET
       generation=1,collected_generation=1,active_path=excluded.active_path,attempts=0,next_attempt=0,last_collected_at=excluded.last_collected_at`,
    acc.id, snapDir, Date.now(),
  );

  // Serve directly via servePublishedBoard on a loopback HTTP server
  const boardSrv = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'https://boards.example.test');
      const handled = await servePublishedBoard(h.store, req, res, url, { independentHost: true }, {
        boardRedactorForRepo: (s) => configuredRedactor(s),
        regularFileExists: async () => false,
      });
      if (!handled && !res.writableEnded) { res.writeHead(404); res.end(); }
    } catch (err) {
      if (!res.writableEnded) { res.writeHead(err?.status || 500); res.end('error'); }
    }
  });
  await new Promise(resolve => boardSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => boardSrv.close(resolve)));
  const boardPort = boardSrv.address().port;

  const idxResp = await fetch(`http://127.0.0.1:${boardPort}/dashboard/data/index.json`);
  assert.equal(idxResp.status, 200);
  const idxJson = await idxResp.json();
  assert.equal(idxJson.repos.length, 1);
  assert.equal(idxJson.repos[0].deliveryHealth.guardrails.high_risk_stale.count, 1);
  assert.ok(!JSON.stringify(idxJson).includes('sec-dev'), 'public dashboard must not leak author login');

  const singleResp = await fetch(`http://127.0.0.1:${boardPort}/boards/fixture/project-101/data/delivery-health.json`);
  assert.equal(singleResp.status, 200);
  const singleJson = await singleResp.json();
  assert.equal(singleJson.quality.reverts_7d_count, 1);
  assert.equal(singleJson.guardrails.main_ci.breached, true);
  assert.ok(!JSON.stringify(singleJson).includes('sec-dev'), 'single-repo board must not leak author login');

  // Once published, cross-repo snapshot, workbench, overview and management paths expose the live public board URL.
  const expectedBoardUrl = 'https://boards.example.test/boards/fixture/project-101/';
  const crossPublished = await admin('/api/pr-metrics/cross-repo-snapshot?window=7d');
  assert.equal(crossPublished.status, 200);
  assert.equal(crossPublished.value.repositories.find(r => r.repository_id === '101')?.public_board_url, expectedBoardUrl);
  assert.equal(crossPublished.value.repositories.find(r => r.repository_id === '102')?.public_board_url, null);

  const wbPublished = await admin('/api/repositories/101/workbench');
  assert.equal(wbPublished.status, 200);
  assert.equal(wbPublished.value.public_board_url, expectedBoardUrl);

  const ovPublished = await admin('/api/repositories/101/overview');
  assert.equal(ovPublished.status, 200);
  assert.equal(ovPublished.value.public_board_url, expectedBoardUrl);

  const qSinglePublished = await admin('/api/management/query', 'POST', {
    operation: 'get_pr_metrics',
    target: { project_id: '101' },
    arguments: { window: '7d' },
  });
  assert.equal(qSinglePublished.status, 201);
  assert.equal(qSinglePublished.value.public_board_url, expectedBoardUrl);
  assert.equal(qSinglePublished.value.console_path, expectedBoardUrl);

  const cmdPublished = await admin('/api/management/commands', 'POST', {
    operation: 'pr_metrics.settings.update',
    target: { project_id: '101' },
    arguments: { merge_p90_target_hours: 40 },
    expected_revision: qSinglePublished.value.revision,
    idempotency_key: 'idem-pr-metrics-2',
    source_conversation: 'conv-1',
    source_message: 'msg-2',
  });
  assert.equal(cmdPublished.status, 201);
  assert.equal(cmdPublished.value.result.public_board_url, expectedBoardUrl);
  assert.equal(cmdPublished.value.result.console_path, expectedBoardUrl);
});

test('PrMetricsBackfillWorker supports checkpointed cursor pagination, rate-limit pause/backoff, and resumable completion', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');

  const nowMs = Date.parse('2026-12-12T12:00:00.000Z');
  const daysAgo = (d) => new Date(nowMs - d * 86_400_000).toISOString();

  let graphqlCalls = 0;
  let rateLimitInjected = false;
  const fetching = Promise.withResolvers();
  const release = Promise.withResolvers();

  const mockGithubFactory = () => ({
    defaultBranch: 'main',
    fullName: 'fixture/project-101',
    async connect() {},
    path(suffix = '') { return `/repos/fixture/project-101${suffix}`; },
    async revokeTokens() {},
    async graphql(_q, vars) {
      graphqlCalls++;
      if (graphqlCalls === 1) {
        fetching.resolve();
        await release.promise;
      }
      if (!vars.after) {
        return {
          repository: {
            defaultBranchRef: { name: 'main' },
            pullRequests: {
              pageInfo: { hasNextPage: true, endCursor: 'cursor-page-1' },
              nodes: [
                {
                  id: 'PR_201', number: 201, title: 'Revert "feat: old feature (#200)"', body: 'This reverts commit deadbeef1234.',
                  state: 'MERGED', isDraft: false, createdAt: daysAgo(5), updatedAt: daysAgo(4), mergedAt: daysAgo(4), closedAt: daysAgo(4),
                  baseRefName: 'main', headRefName: 'revert-200', headRefOid: 'h201', mergeCommit: { oid: 'm201' }, mergeable: 'UNKNOWN',
                  additions: 10, deletions: 40, changedFiles: 2,
                  author: { __typename: 'User', login: 'alice', databaseId: 10 },
                  labels: { nodes: [] }, files: { nodes: [{ path: 'src/a.ts' }] },
                  reviews: { nodes: [{ databaseId: 1, state: 'APPROVED', submittedAt: daysAgo(4), body: 'ok', author: { __typename: 'User', login: 'bob', databaseId: 11 } }] },
                  timelineItems: { nodes: [] },
                },
              ],
            },
          },
        };
      }
      if (vars.after === 'cursor-page-1' && !rateLimitInjected) {
        rateLimitInjected = true;
        throw new TaskError('github_rate_limited', 'retry_wait', 'GraphQL quota low', 60_000);
      }
      assert.equal(vars.after, 'cursor-page-1', 'worker must resume from exact saved cursor');
      return {
        repository: {
          defaultBranchRef: { name: 'main' },
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: 'PR_200', number: 200, title: 'feat: old feature', body: '',
                state: 'MERGED', isDraft: false, createdAt: daysAgo(10), updatedAt: daysAgo(8), mergedAt: daysAgo(8), closedAt: daysAgo(8),
                baseRefName: 'main', headRefName: 'feat/old', headRefOid: 'h200', mergeCommit: { oid: 'deadbeef12345678' }, mergeable: 'UNKNOWN',
                additions: 100, deletions: 20, changedFiles: 3,
                author: { __typename: 'User', login: 'alice', databaseId: 10 },
                labels: { nodes: [] }, files: { nodes: [{ path: 'src/a.ts' }] },
                reviews: { nodes: [{ databaseId: 2, state: 'COMMENTED', submittedAt: daysAgo(9), body: 'comment only', author: { __typename: 'User', login: 'bob', databaseId: 11 } }] },
                timelineItems: { nodes: [] },
              },
            ],
          },
        },
      };
    },
    async request(_method, path) {
      if (path.includes('/contents/.github/workflows?')) {
        return [{ type: 'file', path: '.github/workflows/nightly.yml' }];
      }
      if (path.includes('/contents/.github/workflows/nightly.yml')) {
        const yaml = 'name: Nightly\non:\n  schedule:\n    - cron: "0 16 * * *"\njobs:\n  e2e:\n    runs-on: ubuntu-latest\n';
        return { content: Buffer.from(yaml, 'utf8').toString('base64') };
      }
      if (path.includes('/actions/runs?event=schedule')) {
        return {
          workflow_runs: [
            { id: 8801, name: 'Nightly', path: '.github/workflows/nightly.yml', head_branch: 'main', head_sha: 'n1', conclusion: 'success', updated_at: daysAgo(2) },
            { id: 8803, name: 'Nightly', path: '.github/workflows/nightly.yml', head_branch: 'main', head_sha: 'n2', conclusion: 'cancelled', updated_at: daysAgo(0.2) },
          ],
        };
      }
      if (path.includes('/actions/runs?event=workflow_dispatch')) {
        return {
          workflow_runs: [
            { id: 8804, name: 'Nightly', path: '.github/workflows/nightly.yml', head_branch: 'main', head_sha: 'n2', conclusion: 'success', updated_at: daysAgo(0.5) },
            { id: 8805, name: 'Manual Deploy', path: '.github/workflows/deploy.yml', head_branch: 'main', head_sha: 'd1', conclusion: 'success', updated_at: daysAgo(0.4) },
          ],
        };
      }
      if (path.includes('/actions/runs?branch=main')) {
        return { workflow_runs: [{ id: 8802, name: 'CI', path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: 'c1', conclusion: 'success', updated_at: daysAgo(0.1) }] };
      }
      if (path.includes('/releases')) {
        return [{ tag_name: 'v2.0.0', published_at: daysAgo(3), draft: false, prerelease: false }];
      }
      return [];
    },
  });

  let clock = nowMs;
  await queueRepositoryBackfill(h.store, '101', { lookbackDays: 180, force: true, nowMs: clock });
  const worker = new PrMetricsBackfillWorker(h.store, {
    maxPagesPerTick: 4,
    now: () => clock,
    githubFactory: mockGithubFactory,
    log: () => {},
  });

  // Pass 1: page 1 succeeds & checkpoints cursor-page-1; page 2 hits rate limit -> job pauses cleanly with next_run_at!
  const first = worker.processJob('101');
  let paused;
  try {
    await Promise.race([fetching.promise, first.then(() => assert.fail('backfill ended before fetching'))]);
    // A simultaneous manual request must neither reset the cursor nor fetch a duplicate page.
    assert.equal((await queueRepositoryBackfill(h.store, '101', { force: true, nowMs: clock })).status, 'running');
    assert.equal(await worker.processJob('101'), null);
    assert.equal(graphqlCalls, 1);
  } finally {
    release.resolve();
    paused = await first;
  }
  assert.equal(paused.status, 'paused');
  assert.equal(paused.cursor, 'cursor-page-1');
  assert.equal(paused.scanned_prs, 1);
  assert.ok(paused.next_run_at > clock);

  // Advance clock past backoff & resume via tick()
  clock = paused.next_run_at + 1000;
  const ticked = await worker.tick();
  assert.equal(ticked, true);

  const done = await oldSql(h.store.pg).get('SELECT * FROM pr_metrics_backfill_jobs WHERE repository_id=?', '101');
  assert.equal(done.status, 'completed');
  assert.equal(done.scanned_prs, 2);
  // 3 PR pages/calls + 1 optional issues backfill call (the fixture returns no issues nodes)
  assert.equal(graphqlCalls, 4);

  // Verify backfilled Nightly discovery, release, main CI, and formal approval distinction (PR 201 approved vs PR 200 COMMENTED-only)
  const pr201 = await oldSql(h.store.pg).get('SELECT formal_non_author_approved, is_revert FROM pr_lifecycle_metrics WHERE repository_id=? AND pr_number=201', '101');
  const pr200 = await oldSql(h.store.pg).get('SELECT formal_non_author_approved FROM pr_lifecycle_metrics WHERE repository_id=? AND pr_number=200', '101');
  assert.equal(Number(pr201.formal_non_author_approved), 1);
  assert.equal(Number(pr201.is_revert), 1);
  assert.equal(Number(pr200.formal_non_author_approved), 0);

  const nightly = await oldSql(h.store.pg).get('SELECT workflow_name, runs_7d_passed, distinct_days_7d, last_run_id, last_run_conclusion FROM repository_nightly_health WHERE repository_id=? AND workflow_path=?', '101', '.github/workflows/nightly.yml');
  assert.equal(nightly.workflow_name, 'Nightly');
  assert.equal(Number(nightly.runs_7d_passed), 2);
  assert.equal(Number(nightly.distinct_days_7d), 2);
  assert.equal(Number(nightly.last_run_id), 8804);
  assert.equal(nightly.last_run_conclusion, 'success');
  // Unregistered workflow_dispatch workflows must NOT be auto-registered as Nightly
  const deployWf = await oldSql(h.store.pg).get('SELECT * FROM repository_nightly_health WHERE repository_id=? AND workflow_path=?', '101', '.github/workflows/deploy.yml');
  assert.equal(deployWf, undefined);
});

test('PrMetricsBackfillWorker merges required + optional read permissions for GitHub App private repos and reports pause_reason + TaskError.detail accurately', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const acc = await account(admin, { type: 'github_app', app_id: '555', private_key: privateKey, token: undefined });
  await repository(admin, acc.id, '101');

  const installationToken = randomBytes(24).toString('hex');
  const mintedRequests = [];
  let denyGraphql = false;

  const ghServer = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = decodeURIComponent(url.pathname);
    res.setHeader('Content-Type', 'application/json');

    if (path.endsWith('/installation')) {
      res.end(JSON.stringify({
        id: 77,
        account: { id: 10, login: 'fixture' },
        permissions: {
          metadata: 'read',
          pull_requests: 'write',
          contents: 'write',
          issues: 'write',
          actions: 'write',
          checks: 'write',
        },
      }));
      return;
    }
    if (path.endsWith('/access_tokens')) {
      const body = JSON.parse(raw);
      mintedRequests.push(body);
      res.end(JSON.stringify({ token: installationToken, permissions: body.permissions, expires_at: new Date(Date.now() + 3_600_000).toISOString() }));
      return;
    }
    if (path === '/repositories/101') {
      res.end(JSON.stringify({ id: 101, full_name: 'fixture/project-101', owner: { id: 10 }, default_branch: 'main', private: true }));
      return;
    }
    if (path === '/graphql') {
      if (denyGraphql) {
        res.end(JSON.stringify({
          errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }],
        }));
        return;
      }
      res.end(JSON.stringify({
        data: {
          repository: {
            defaultBranchRef: { name: 'main' },
            pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      }));
      return;
    }
    if (path.includes('/contents/.github/workflows') || path.includes('/releases')) {
      res.end(JSON.stringify([]));
      return;
    }
    if (path.includes('/actions/runs')) {
      res.end(JSON.stringify({ workflow_runs: [] }));
      return;
    }
    if (req.method === 'DELETE' && path === '/installation/token') {
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  ghServer.listen(0, '127.0.0.1');
  await once(ghServer, 'listening');
  t.after(() => new Promise(resolve => ghServer.close(resolve)));

  const apiUrl = `http://127.0.0.1:${ghServer.address().port}`;
  const worker = new PrMetricsBackfillWorker(h.store, { apiUrl, log: () => {} });

  // 1. Normal GitHub App backfill must request BOTH required AND optional read permissions (needed for private repos!)
  await queueRepositoryBackfill(h.store, '101', { lookbackDays: 90, force: true });
  const okJob = await worker.processJob('101');
  assert.equal(okJob.status, 'completed');
  assert.equal(mintedRequests.length, 1);
  assert.deepEqual(mintedRequests[0].permissions, {
    metadata: 'read',
    pull_requests: 'read',
    contents: 'read',
    issues: 'read',
    actions: 'read',
    checks: 'read',
  });

  // 2. When GraphQL genuinely returns FORBIDDEN, last_error preserves TaskError.detail and snapshot reports pause_reason='permission'
  denyGraphql = true;
  await queueRepositoryBackfill(h.store, '101', { lookbackDays: 90, force: true });
  const permPaused = await worker.processJob('101');
  assert.equal(permPaused.status, 'paused');
  assert.match(permPaused.last_error, /^github_permission_graphql:/);
  assert.match(permPaused.last_error, /Resource not accessible by integration/);
  const snap = await getRepositoryDeliverySnapshot(h.store, '101');
  assert.equal(snap.backfill.status, 'paused');
  assert.equal(snap.backfill.pause_reason, 'permission');
  assert.match(snap.backfill.last_error, /Resource not accessible by integration/);
});
