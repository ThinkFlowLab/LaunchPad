import { oldSql } from '../../../dist/db/old-sql.js';
import { test, expect } from '@playwright/test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { PublicBoards } from '../../../dist/public-board/service.js';
import { upsertPrLifecycleMetric } from '../../../dist/pr-metrics/collector.js';
import { recordMainBranchCiResult, recordNightlyWorkflowRun, recordReleasePublished } from '../../../dist/pr-metrics/nightly-release.js';
import { updateDeliveryMetricsSettings } from '../../../dist/pr-metrics/storage.js';
import { getRepositoryDeliverySnapshot, getRepositoryDeliveryTimeseries, sanitizeDeliverySnapshotForPublicBoard } from '../../../dist/pr-metrics/snapshot.js';
import { openProjectMenu, projectRow } from '../helpers/project-list.mjs';

async function login(page, h, password, username = 'administrator', hash = '#/projects') {
  await page.goto(h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('#workspace')).toBeVisible();
}

test('PR delivery health metrics render across 项目, 任务 and 项目体检 of a project, and public boards', async ({ page }) => {
  const snapDir = mkdtempSync(join(tmpdir(), 'e2e-delivery-pb-'));
  let boards;
  const h = await harness(undefined, undefined, store => ({
    boards: boards = new PublicBoards(store, snapDir, 'http://127.0.0.1:1', async () => {}, { cooldownMs: 0 }),
  }));
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    const { admin, password } = await setup(h);
    const acc = await account(admin);
    await repository(admin, acc.id, '101');
    await repository(admin, acc.id, '102');

    // Bulk seed realistic delivery health state inside a single PostgreSQL transaction
    const nowMs = Date.now();
    const hoursAgo = (hrs) => new Date(nowMs - hrs * 3_600_000).toISOString();
    const daysAgo = (days) => new Date(nowMs - days * 86_400_000).toISOString();

    await h.store.pg.transaction(async () => {
      await updateDeliveryMetricsSettings(h.store, '101', {
        default_branch: 'main',
        release_cadence_days: 7,
        merge_p90_target_hours: 48,
        high_risk_sla_hours: 24,
        conflict_ratio_target_pct: 20,
        main_ci_red_sla_hours: 2,
      });
      await recordReleasePublished(h.store, '101', { tagName: 'v1.5.0', publishedAt: daysAgo(11) }, nowMs);
      await recordMainBranchCiResult(h.store, '101', {
        workflowKey: '.github/workflows/checks.yml',
        workflowName: 'Checks',
        event: 'push',
        headBranch: 'main',
        headSha: 'badsha101',
        conclusion: 'failure',
        concludedAt: hoursAgo(3.5),
        defaultBranch: 'main',
      }, nowMs);
      await recordNightlyWorkflowRun(h.store, '101', {
        workflowPath: '.github/workflows/nightly.yml',
        workflowName: 'Nightly Core',
        runId: 5001,
        event: 'schedule',
        headBranch: 'main',
        headSha: 'nsha1',
        conclusion: 'failure',
        occurredAt: hoursAgo(26),
      }, nowMs);
      await recordNightlyWorkflowRun(h.store, '101', {
        workflowPath: '.github/workflows/nightly.yml',
        workflowName: 'Nightly Core',
        runId: 5002,
        event: 'schedule',
        headBranch: 'main',
        headSha: 'nsha2',
        conclusion: 'failure',
        occurredAt: hoursAgo(2),
      }, nowMs);
      // Merged PR + Revert + Open high-risk conflicted PR stale 30h
      await upsertPrLifecycleMetric(h.store, {
        repositoryId: '101', prNumber: 10, title: 'feat: oauth login', state: 'merged', isDraft: false,
        baseRef: 'main', defaultBranch: 'main', headRef: 'feat/oauth', mergeCommitSha: 'aaaa1010bbbb',
        createdAt: hoursAgo(60), readyForReviewAt: hoursAgo(60), mergedAt: hoursAgo(40),
        changedFiles: 5, additions: 180, deletions: 30, files: ['src/app.ts'], source: 'webhook', updatedAt: hoursAgo(40),
      });
      await upsertPrLifecycleMetric(h.store, {
        repositoryId: '101', prNumber: 11, title: 'Revert "feat: oauth login (#10)"', body: 'This reverts commit aaaa1010bbbb',
        state: 'merged', isDraft: false, baseRef: 'main', defaultBranch: 'main', headRef: 'revert-10',
        createdAt: hoursAgo(32), readyForReviewAt: hoursAgo(32), mergedAt: hoursAgo(30),
        changedFiles: 5, additions: 30, deletions: 180, files: ['src/app.ts'], source: 'webhook', updatedAt: hoursAgo(30),
      });
      await upsertPrLifecycleMetric(h.store, {
        repositoryId: '101', prNumber: 42, title: 'ci: rotate release workflow', state: 'open', isDraft: false,
        authorLogin: 'dev-alice', baseRef: 'main', defaultBranch: 'main', headRef: 'ci/release',
        mergeableState: 'dirty', createdAt: hoursAgo(30), readyForReviewAt: hoursAgo(30),
        files: ['src/app.ts', '.github/workflows/release.yml'], source: 'webhook', updatedAt: hoursAgo(1),
      });
      await h.store.pg.sql`INSERT INTO pr_outcome_attributions
        (id, repository_id, target_pr_number, outcome_kind, evidence_type, evidence_ref, confidence, detected_at)
        VALUES ('repair-11','101',11,'fix_forward','pr','12','manual_confirmed',${hoursAgo(1)})`;
      // Seed an open issue with a first response for the #42 Issue lifecycle drill-down.
      await oldSql(h.store.pg).run(
        `INSERT INTO issue_lifecycle_metrics(repository_id,issue_number,title,state,is_bot_issue,created_at,first_effective_response_at,waiting_human_since,updated_at)
         VALUES('101',7,'Fix cold start','open',0,?,?,?,?) ON CONFLICT(repository_id,issue_number) DO UPDATE SET title=excluded.title,state=excluded.state`,
        hoursAgo(10), hoursAgo(8), hoursAgo(2), hoursAgo(1),
      );
      // Seed board_objects for PR #42 so 任务 lists it with its delivery badges
      await oldSql(h.store.pg).run(
        `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen)
         VALUES('101','pr',42,'ci: rotate release workflow','open',0,?) ON CONFLICT(repository_id,object_type,object_number) DO UPDATE SET title=excluded.title,github_state=excluded.github_state,draft=excluded.draft,last_seen=excluded.last_seen`,
        hoursAgo(1),
      );
      // Second repository with observability for the cross-repo comparison matrix.
      await updateDeliveryMetricsSettings(h.store, '102', { default_branch: 'main' });
      await upsertPrLifecycleMetric(h.store, {
        repositoryId: '102', prNumber: 1, title: 'feat: fast lane 102', state: 'merged', isDraft: false,
        baseRef: 'main', defaultBranch: 'main', headRef: 'feat/fast', mergeCommitSha: 'bbbb1020cccc',
        createdAt: hoursAgo(20), readyForReviewAt: hoursAgo(20), mergedAt: hoursAgo(8),
        changedFiles: 2, additions: 10, deletions: 2, files: ['src/fast.ts'], source: 'webhook', updatedAt: hoursAgo(8),
      });
      await upsertPrLifecycleMetric(h.store, {
        repositoryId: '102', prNumber: 2, title: 'feat: open 102', state: 'open', isDraft: false,
        authorLogin: 'dev-bob', baseRef: 'main', defaultBranch: 'main', headRef: 'feat/open',
        createdAt: hoursAgo(16), readyForReviewAt: hoursAgo(12),
        files: ['src/open.ts'], source: 'webhook', updatedAt: hoursAgo(2),
      });
    });

    // 1. 项目 says which project is over a limit, filters by it and shows its figures in place.
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, h, password, 'administrator', '#/projects');
    const listed = projectRow(page, '101'), healthLink = listed.locator('[data-column="health"] a');
    await expect(healthLink).toHaveText(/^越线 \d+ 项$/); await expect(healthLink).toHaveAttribute('href', '#/projects/101/health');
    await expect(listed.locator('[data-column="branch"] a')).toHaveText(/^失败 /); await expect(listed.locator('[data-column="branch"] a')).toHaveAttribute('href', 'https://github.com/fixture/project-101/actions');
    await page.locator('.project-summary').getByRole('button', { name: /^越线 \d+$/ }).click();
    await expect(page).toHaveURL(/#\/projects\?health=breached$/); await expect(projectRow(page, '102')).toHaveCount(0);
    await listed.getByRole('button', { name: '展开 fixture/project-101 的各项数字' }).click();
    const figure = name => listed.locator(`[data-figure="${name}"]`);
    await expect(figure('branch')).toHaveClass(/is-bad/); await expect(figure('conflicts')).toContainText('1 / 1');
    const month = page.waitForResponse(response => response.url().includes('/api/repositories/101/pr-metrics/overview?window=30d'));
    await listed.getByRole('button', { name: '近 30 天', exact: true }).click(); expect((await month).status()).toBe(200);
    await expect(listed.getByRole('button', { name: '近 30 天', exact: true })).toHaveAttribute('aria-pressed', 'true'); await expect(figure('merged')).not.toContainText('…');
    for (const [width, height] of [[1440, 900], [390, 844]]) { await page.setViewportSize({ width, height }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); }
    await page.setViewportSize({ width: 1440, height: 900 });

    // 2. 任务 says that the default branch is broken, and links to where the failure is.
    await page.goto(`${h.admin}/#/projects/101/overview`);
    await expect(page).toHaveURL(/#\/projects\/101\/tasks$/);
    const broken = page.locator('.work-notice', { hasText: '默认分支 main 的 CI 已失败' });
    await expect(broken.getByRole('link', { name: '查看 CI', exact: true })).toHaveAttribute('href', 'https://github.com/fixture/project-101/actions');

    // 3. A saved link to the high-risk PRs keeps its filter; a second one narrows the list further.
    await page.goto(`${h.admin}/#/projects/101/overview/delivery-progress?high_risk=1`);
    await expect(page).toHaveURL(/#\/projects\/101\/tasks\/all\?high_risk=1$/);
    await expect(page.locator('[data-work-chip="high_risk"]')).toBeVisible();
    const risky = page.locator('.work-row[data-object-type="pr"][data-object-number="42"]');
    await expect(page.locator('.work-row')).toHaveCount(1);
    await expect(risky).toContainText('高风险');
    await page.locator('.work-filter-menu > summary').click();
    await page.locator('[data-work-filter="conflicted"]').click();
    await expect(page.locator('[data-work-filter="conflicted"]')).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(risky).toBeVisible();

    // 4. Project Checkup crosslink points to board settings while unpublished; retired overview/delivery leads to 任务
    await page.goto(`${h.admin}/#/projects/101/overview/health`);
    await expect(page).toHaveURL(/#\/projects\/101\/health$/);
    await expect(page.getByTestId('project-caretaking-overview')).toBeVisible();
    await expect(page.getByTestId('overview-delivery-board-link')).toHaveAttribute('href', '#/projects/101/integrations?tab=board');
    await expect(page.getByTestId('overview-delivery-board-link')).toContainText('配置公开看板 →');

    await page.goto(`${h.admin}/#/projects/101/overview/delivery?window=30d&metric=ci_first_pass`);
    await expect(page).toHaveURL(/#\/projects\/101\/tasks$/);
    await expect(page.getByTestId('project-tasks')).toBeVisible();
    await expect(page.getByTestId('project-delivery-metrics')).toHaveCount(0);

    // 5. Verify Public Board single-repo & multi-repo /dashboard/ delivery health rendering
    mkdirSync(join(snapDir, 'board/data'), { recursive: true });
    mkdirSync(join(snapDir, 'public/data/fixture/project-101'), { recursive: true });
    const deliverySnap = await getRepositoryDeliverySnapshot(h.store, '101', { window: '7d' });
    const deliveryTrend = await getRepositoryDeliveryTimeseries(h.store, '101', { window: '180d' });
    const deliveryHealth = sanitizeDeliverySnapshotForPublicBoard(deliverySnap, deliveryTrend);
    writeFileSync(join(snapDir, 'summary.json'), JSON.stringify({
      owner: 'fixture', name: 'project-101', fullName: 'fixture/project-101',
      htmlUrl: 'https://github.com/fixture/project-101', description: 'Fixture repo', defaultBranch: 'main',
      deliveryHealth,
    }));
    await repository(admin, acc.id, '103');
    const snapDir102 = join(snapDir, 'board-102');
    const snapDir103 = join(snapDir, 'board-103');
    mkdirSync(snapDir102, { recursive: true });
    mkdirSync(snapDir103, { recursive: true });
    const health102 = sanitizeDeliverySnapshotForPublicBoard(
      await getRepositoryDeliverySnapshot(h.store, '102', { window: '7d' }),
      await getRepositoryDeliveryTimeseries(h.store, '102', { window: '180d' }),
    );
    writeFileSync(join(snapDir102, 'summary.json'), JSON.stringify({
      owner: 'fixture', name: 'project-102', fullName: 'fixture/project-102',
      htmlUrl: 'https://github.com/fixture/project-102', description: 'Second fixture repo', defaultBranch: 'main',
      deliveryHealth: health102,
    }));
    const legacyHealth = { ...deliveryHealth, observability: undefined, weekly_trend: undefined };
    writeFileSync(join(snapDir103, 'summary.json'), JSON.stringify({
      owner: 'fixture', name: 'project-103', fullName: 'fixture/project-103',
      htmlUrl: 'https://github.com/fixture/project-103', description: 'Legacy fixture repo', defaultBranch: 'main',
      deliveryHealth: legacyHealth,
    }));
    writeFileSync(join(snapDir, 'config.json'), JSON.stringify({ bots: [], longOpenIssueDays: 30, internalContributors: {} }));
    writeFileSync(join(snapDir, 'public/data/fixture/project-101/meta.json'), JSON.stringify({
      schemaVersion: 1,
      repo: { owner: 'fixture', name: 'project-101', fullName: 'fixture/project-101', htmlUrl: 'https://github.com/fixture/project-101', description: null, homepage: null, defaultBranch: 'main', createdAt: daysAgo(100), license: null, topics: [] },
      monitoringStart: daysAgo(30), lastSuccessAt: hoursAgo(1), lastAttemptAt: hoursAgo(1), status: 'ok', errors: [], tokenConfigured: true, historyComplete: true, notes: [],
    }));
    writeFileSync(join(snapDir, 'public/data/fixture/project-101/latest.json'), JSON.stringify({
      generatedAt: hoursAgo(1),
      repo: { stars: 10, forks: 2, watchers: 10, openIssuesAndPrs: 1 },
      contributors: { total: 3, activeLast30d: 2, newLast30d: 1, composition: { internal: 2, external: 1, unknown: 0 } },
      pulls: { total: 12, open: 1, merged: 11, closedUnmerged: 0, composition: { internal: 10, external: 2, unknown: 0 } },
      issues: { total: 5, open: 1, closed: 4, composition: { internal: 4, external: 1, unknown: 0 }, longOpen: { thresholdDays: 30, count: 0, items: [] } },
    }));
    writeFileSync(join(snapDir, 'public/data/fixture/project-101/history.json'), JSON.stringify([]));
    writeFileSync(join(snapDir, 'public/data/fixture/project-101/pulls.json'), JSON.stringify({ generatedAt: hoursAgo(1), items: [] }));
    writeFileSync(join(snapDir, 'public/data/fixture/project-101/issues.json'), JSON.stringify({ generatedAt: hoursAgo(1), items: [] }));
    writeFileSync(join(snapDir, 'public/data/fixture/project-101/contributors.json'), JSON.stringify({ generatedAt: hoursAgo(1), items: [] }));
    writeFileSync(join(snapDir, 'public/data/fixture/project-101/releases.json'), JSON.stringify({ generatedAt: hoursAgo(1), items: [] }));
    mkdirSync(join(snapDir, 'public/data/fixture/project-102'), { recursive: true });
    for (const file of ['meta', 'latest', 'history', 'pulls', 'issues', 'contributors', 'releases']) {
      const src = readFileSync(join(snapDir, `public/data/fixture/project-101/${file}.json`), 'utf8');
      writeFileSync(join(snapDir, `public/data/fixture/project-102/${file}.json`), src.replaceAll('project-101', 'project-102'));
    }
    writeFileSync(join(snapDir, 'board/data/snapshot.json'), JSON.stringify({
      schema_version: 6,
      generated_at: hoursAgo(0.1),
      repo: 'fixture/project-101',
      repo_url: 'https://github.com/fixture/project-101',
      repository: { name: 'fixture/project-101', default_branch: 'main' },
      board: { columns: [], fields: [], rules: [] },
      releases: [],
      quality: { runs: [] },
      notices: [],
      lines: [{ key: 'main', ref: 'main', default: true }],
      sections: {
        issues: { status: 'ok', data: { open_count: 0, stale_count: 0, unassigned_count: 0, unlabeled_count: 0, no_response_count: 0, stale_days_threshold: 30, counts: { closed_total: 0, opened_7d: 0, closed_7d: 0, opened_30d: 0, closed_30d: 0 }, labels: [], unused_labels: [], assignee_load: [], milestones: [], items: [] } },
        prs: { status: 'ok', data: { open_count: 1, draft_count: 0, waiting_review_count: 0, review_sla_days: 3, merged_30d: 2, closed_unmerged_30d: 0, ci_states: { success: 0, failure: 0, pending: 0 }, review_decisions: {}, reviewer_load: [], authors: [], items: [], recent_merged: [] } },
        ci: { status: 'ok', data: { runs_sampled: 2, workflows: [], latest_main: null, catalog: [], topology: { groups: [], edges: [] }, alerts: [], calendar_days: [], calendar_zone: 'Asia/Shanghai', workflow_shards: {} } },
        ops: { status: 'ok', data: {} },
      },
    }));
    writeFileSync(join(snapDir, 'board/data/manifest.json'), JSON.stringify({
      schema: 'launchpad.board-manifest/v1',
      repository: 'fixture/project-101',
      revision: 1,
      snapshot_etag: 'snap-v1',
      builtin_tabs: [
        { id: 'overview', enabled: true },
        { id: 'issues', enabled: true },
        { id: 'prs', enabled: true },
        { id: 'ci', enabled: true },
      ],
      extensions: [],
    }));

    const boardOrigin = h.admin.replace('127.0.0.1', 'localhost');
    await h.store.settings.set('onboarding.public', { origin: h.admin });
    await h.store.settings.set('public_board.origin', { origin: boardOrigin, checked_at: hoursAgo(0.1) });
    await oldSql(h.store.pg).run(
      `INSERT INTO public_board_jobs(account_id,repository_id,generation,collected_generation,active_path,attempts,next_attempt,last_collected_at)
       VALUES(?,'101',1,1,?,0,0,?) ON CONFLICT(account_id,repository_id) DO UPDATE SET
       generation=1,collected_generation=1,active_path=excluded.active_path,attempts=0,next_attempt=0,last_collected_at=excluded.last_collected_at`,
      acc.id, snapDir, Date.parse(hoursAgo(0.1)),
    );
    for (const [repoId, path] of [['102', snapDir102], ['103', snapDir103]]) {
      await oldSql(h.store.pg).run(
        `INSERT INTO public_board_jobs(account_id,repository_id,generation,collected_generation,active_path,attempts,next_attempt,last_collected_at)
         VALUES(?,?,1,1,?,0,0,?) ON CONFLICT(account_id,repository_id) DO UPDATE SET
         generation=1,collected_generation=1,active_path=excluded.active_path,attempts=0,next_attempt=0,last_collected_at=excluded.last_collected_at`,
        acc.id, repoId, path, Date.parse(hoursAgo(0.1)),
      );
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    // Once published, the CI notice, the project checkup crosslink and the list of projects point directly to the public board.
    const expectedBoardUrl = `${boardOrigin}/boards/fixture/project-101/`;
    await page.reload();
    await expect(broken.getByRole('link', { name: '查看 CI', exact: true })).toHaveAttribute('href', `${expectedBoardUrl}#ci`);
    await expect(broken.getByRole('link', { name: '查看 CI', exact: true })).toHaveAttribute('target', '_blank');
    await page.goto(`${h.admin}/#/projects/101/health`);
    await expect(page.getByTestId('overview-delivery-board-link')).toHaveAttribute('href', `${expectedBoardUrl}#overview`);
    await expect(page.getByTestId('overview-delivery-board-link')).toHaveAttribute('target', '_blank');
    await expect(page.getByTestId('overview-delivery-board-link')).toContainText('打开公开看板 →');
    await page.goto(`${h.admin}/#/projects`);
    await expect(listed.locator('[data-column="branch"] a')).toHaveAttribute('href', `${expectedBoardUrl}#ci`);
    await expect(listed.locator('[data-column="branch"] a')).toHaveAttribute('target', '_blank');
    await expect((await openProjectMenu(page, '101')).getByRole('link', { name: '打开公开看板' })).toHaveAttribute('href', expectedBoardUrl);

    await page.goto(`${boardOrigin}/boards/fixture/project-101/#overview`);
    await expect(page.locator('#tabs a')).toHaveText(['总览', '项目管理', 'Issue', 'PR', 'CI']);

    // #overview: efficiency headline + core health summary + 12-week speed/quality SVG chart + notes fold (no bulky full dump).
    const overviewDelivery = page.getByTestId('public-board-overview-delivery');
    await expect(overviewDelivery).toBeVisible();
    await expect(overviewDelivery).toHaveAttribute('data-window', '7d');
    await expect(page.getByTestId('public-board-delivery-headline')).toContainText('Ready → 合入耗时');
    await expect(page.getByTestId('public-board-delivery-headline')).toContainText('CI 首次通过率');
    await expect(page.getByTestId('public-board-delivery-overview')).toBeVisible();
    await expect(page.getByTestId('public-board-delivery-overview')).toContainText('回滚 1 次');
    await expect(page.getByTestId('public-board-overview-trend-svg')).toBeVisible();
    await expect(page.getByTestId('public-board-observability-notes')).toContainText('observability-v1');
    await expect(page.locator('#tab-overview [data-testid="public-board-observability-funnel"]')).toHaveCount(0);
    await expect(page.locator('#tab-overview [data-testid="public-board-observability-dwell"]')).toHaveCount(0);

    // Global window switcher works on #overview and persists across #issues / #prs / #ci.
    await page.locator('#tab-overview [data-testid="public-board-delivery-window-30d"]').click();
    await expect(overviewDelivery).toHaveAttribute('data-window', '30d');
    await page.locator('#tab-overview [data-testid="public-board-delivery-window-90d"]').click();
    await expect(overviewDelivery).toHaveAttribute('data-window', '90d');
    await page.locator('#tab-overview [data-testid="public-board-delivery-window-7d"]').click();
    await expect(overviewDelivery).toHaveAttribute('data-window', '7d');
    await expect(page.getByTestId('public-board-overview-quality')).toContainText('近 7 天合入后质量稳定');
    await page.locator('#tab-overview [data-testid="public-board-delivery-window-30d"]').click();
    await expect(overviewDelivery).toHaveAttribute('data-window', '30d');
    await expect(page.getByTestId('public-board-overview-quality')).toContainText('近 30 天合入后质量稳定');

    // Background poll recovers and clears stale delivery error banner without requiring manual retry.
    const pollPage = await page.context().newPage();
    const pollErrors = [];
    pollPage.on('pageerror', err => pollErrors.push(err.message));
    try {
      await pollPage.clock.install();
      let fail90Once = true;
      await pollPage.route('**/boards/fixture/project-101/data/delivery-health.json?window=90d', (route) => {
        if (fail90Once) {
          fail90Once = false;
          return route.fulfill({ status: 500, contentType: 'text/plain', body: 'transient error' });
        }
        return route.continue();
      });
      await pollPage.goto(`${boardOrigin}/boards/fixture/project-101/#overview`);
      await expect(pollPage.getByTestId('public-board-overview-delivery')).toBeVisible();
      await pollPage.locator('#tab-overview [data-testid="public-board-delivery-window-90d"]').click();
      await expect(pollPage.locator('#tab-overview [data-testid="public-board-delivery-error"]')).toBeVisible();
      await pollPage.clock.runFor(61_000);
      await expect(pollPage.locator('#tab-overview [data-testid="public-board-delivery-error"]')).toHaveCount(0);
      await expect(pollPage.getByTestId('public-board-overview-delivery')).toHaveAttribute('data-window', '90d');
      await expect(pollPage.getByTestId('public-board-overview-quality')).toContainText('近 90 天合入后质量稳定');
      expect(pollErrors).toEqual([]);
    } finally {
      await pollPage.close();
    }

    // Interactive legend toggle works on #overview 12-week SVG chart.
    const ovP90Toggle = page.locator('#tab-overview [data-dv-series-chart="overview-speed-quality"][data-dv-series-key="merge_p90_hours"]');
    await expect(ovP90Toggle).toHaveAttribute('aria-pressed', 'true');
    await ovP90Toggle.click();
    await expect(ovP90Toggle).toHaveAttribute('aria-pressed', 'false');
    await ovP90Toggle.click();
    await expect(ovP90Toggle).toHaveAttribute('aria-pressed', 'true');

    // #issues: Issue response/cycle efficiency + 12-week Issue trend SVG (synced on 30d).
    await page.locator('#tabs a[data-tab="issues"]').click();
    const deliveryIssues = page.getByTestId('public-board-delivery-issues');
    await expect(deliveryIssues).toBeVisible();
    await expect(deliveryIssues).toHaveAttribute('data-window', '30d');
    await expect(page.getByTestId('public-board-observability-issues')).toContainText('首次响应覆盖率');
    await expect(page.getByTestId('public-board-issues-trend-svg')).toBeVisible();

    // #prs: PR funnel + Human/Bot table + 4-stage proportional dwell bar + aging/conflicts + quality/AI + 6-dim PR trend SVG.
    await page.locator('#tabs a[data-tab="prs"]').click();
    const deliveryPrs = page.getByTestId('public-board-delivery-prs');
    await expect(deliveryPrs).toBeVisible();
    await expect(deliveryPrs).toHaveAttribute('data-window', '30d');
    await expect(page.getByTestId('public-board-observability-funnel')).toContainText('默认分支合入');
    await expect(page.getByTestId('public-board-observability-funnel')).toContainText('有效合入');
    await expect(page.getByTestId('public-board-observability-funnel')).toContainText('同批回滚');
    await expect(page.getByTestId('public-board-observability-funnel')).toContainText('人类');
    await expect(page.getByTestId('public-board-observability-funnel')).toContainText('Bot');
    await expect(page.getByTestId('public-board-observability-funnel-table')).toBeVisible();
    await expect(page.getByTestId('public-board-dwell-bar')).toBeVisible();
    await expect(page.getByTestId('public-board-dwell-stage-draft_to_ready')).toContainText('Draft → Ready');
    await expect(page.getByTestId('public-board-dwell-stage-approval_to_merge')).toContainText('获批 → 合入');
    await expect(page.getByTestId('public-board-observability-aging')).toContainText('1 ~ 3 天');
    await expect(page.getByTestId('public-board-observability-conflicts')).toContainText('开放 PR 冲突率');
    await expect(page.getByTestId('public-board-observability-conflicts')).toContainText('100.0%');
    await expect(page.getByTestId('public-board-observability-quality')).toContainText('非作者正式批准占比（只报数）');
    await expect(page.getByTestId('public-board-observability-quality')).toContainText('审阅覆盖率');
    await expect(page.getByTestId('public-board-observability-ai')).toContainText('AI 检视发现');
    await expect(page.getByTestId('public-board-prs-delivery-trend')).toHaveAttribute('data-metric', 'merge_time');
    await expect(page.getByTestId('public-board-prs-trend-svg')).toBeVisible();
    await page.getByTestId('public-board-pr-trend-metric-ttfr').click();
    await expect(page.getByTestId('public-board-prs-delivery-trend')).toHaveAttribute('data-metric', 'ttfr');
    await page.getByTestId('public-board-pr-trend-metric-revert').click();
    await expect(page.getByTestId('public-board-prs-delivery-trend')).toHaveAttribute('data-metric', 'revert');

    // #ci: legacy Nightly/Main CI card (when no schema-v6 catalog) + PR Gate efficiency & 12-week CI gate trend SVG.
    await page.locator('#tabs a[data-tab="ci"]').click();
    await expect(page.getByTestId('public-board-delivery-ci')).toBeVisible();
    await expect(page.getByTestId('public-board-delivery-ci')).toContainText('Nightly Core');
    await expect(page.getByTestId('public-board-delivery-ci')).toContainText('连红 2 次');
    const deliveryCiGate = page.getByTestId('public-board-delivery-ci-gate');
    await expect(deliveryCiGate).toBeVisible();
    await expect(deliveryCiGate).toHaveAttribute('data-window', '30d');
    await expect(page.getByTestId('public-board-observability-ci-gate')).toContainText('PR 门禁效率');
    await expect(page.getByTestId('public-board-ci-trend-svg')).toBeVisible();
    await page.getByTestId('public-board-ci-trend-metric-duration').click();
    await expect(page.getByTestId('public-board-ci-delivery-trend')).toHaveAttribute('data-metric', 'duration');

    // Strict redaction audit across all 4 integrated delivery sections.
    for (const [tab, testid] of [
      ['overview', 'public-board-overview-delivery'],
      ['issues', 'public-board-delivery-issues'],
      ['prs', 'public-board-delivery-prs'],
      ['ci', 'public-board-delivery-ci-gate'],
    ]) {
      await page.locator(`#tabs a[data-tab="${tab}"]`).click();
      const text = await page.getByTestId(testid).innerText();
      for (const secret of [
        'feat: oauth login', 'Revert "feat', 'dev-alice', 'dev-bob', 'Fix cold start',
        'src/app.ts', 'src/fast.ts', '.github/workflows/release.yml', 'ci: rotate release workflow',
      ]) {
        expect(text).not.toContain(secret);
      }
    }

    // 390px narrow mobile layout check across #overview and #prs: zero horizontal overflow and contained cards/tables.
    await page.setViewportSize({ width: 390, height: 844 });
    for (const tab of ['overview', 'issues', 'prs', 'ci']) {
      await page.locator(`#tabs a[data-tab="${tab}"]`).click();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.locator('#tabs a[data-tab="prs"]').click();
    await expect.poll(() => page.evaluate(() => {
      const wrap = document.querySelector('[data-testid="public-board-observability-funnel-table"]')?.closest('.table-wrap');
      if (!wrap) return false;
      const rect = wrap.getBoundingClientRect();
      return rect.width > 0 && rect.left >= -0.5 && rect.right <= innerWidth + 0.5;
    })).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto(`${boardOrigin}/dashboard/`);
    await expect(page.getByTestId('dashboard-delivery-health-snapshot')).toBeVisible();
    await expect(page.getByTestId('dashboard-delivery-health-snapshot')).toContainText('fixture/project-101');
    await expect(page.getByTestId('dashboard-delivery-health-snapshot')).toContainText('越线');

    // #42 B2b: cross-repo comparison matrix places eligible repositories side by side using the same sanitized fields.
    const comparison = page.getByTestId('dashboard-cross-repo-comparison');
    await expect(comparison).toBeVisible();
    await expect(comparison).toContainText('跨仓交付效能横评');
    const comparisonTable = page.getByTestId('cross-repo-delivery-comparison-table');
    await expect(comparisonTable).toContainText('fixture/project-101');
    await expect(comparisonTable).toContainText('fixture/project-102');
    await expect(comparisonTable).not.toContainText('fixture/project-103');
    await expect(comparisonTable.locator('tr[data-metric-id="ready_to_merge"]')).toContainText('Ready → 合入');
    await expect(comparisonTable.locator('tr[data-metric-id="weekly_merged"]')).toContainText('合入总数');
    await expect(page.getByTestId('cross-repo-comparison-missing')).toContainText('fixture/project-103');
    const comparisonText = await comparison.innerText();
    for (const secret of [
      'feat: oauth login', 'Revert "feat', 'dev-alice', 'dev-bob', 'feat: fast lane 102',
      'feat: open 102', 'Fix cold start', 'src/app.ts', 'src/fast.ts',
      '.github/workflows/release.yml', 'ci: rotate release workflow',
    ]) {
      expect(comparisonText).not.toContain(secret);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(comparison).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 900 });
    // Entry points interlock: comparison column deep-links into B2a for that repo, and B2a links back.
    await comparisonTable.locator('th[data-repo="fixture/project-102"] a').click();
    await expect(page).toHaveURL(/#\/delivery\?repo=/);
    await expect(page.getByTestId('public-delivery-efficiency')).toHaveAttribute('data-repo', 'fixture/project-102');
    await page.getByTestId('public-delivery-cross-repo-link').click();
    await expect(page.getByTestId('dashboard-cross-repo-comparison')).toBeVisible();

    // #42 B2a: public dashboard delivery-efficiency view consumes only sanitized observability + weekly trend.
    await page.getByTestId('dashboard-delivery-efficiency-link').click();
    await expect(page).toHaveURL(/#\/delivery$/);
    const efficiency = page.getByTestId('public-delivery-efficiency');
    await expect(efficiency).toBeVisible();
    await expect(efficiency).toContainText('fixture/project-101');
    await expect(page.getByTestId('public-delivery-window')).toContainText('observability-v1');
    await expect(page.getByTestId('public-delivery-funnel')).toContainText('默认分支合入');
    await expect(page.getByTestId('public-delivery-funnel')).toContainText('有效合入');
    await expect(page.getByTestId('public-delivery-funnel')).toContainText('同批回滚');
    await expect(page.getByTestId('public-delivery-dwell')).toContainText('Draft → Ready');
    await expect(page.getByTestId('public-delivery-dwell')).toContainText('获批 → 合入');
    await expect(page.getByTestId('public-delivery-aging')).toContainText('1 ~ 3 天');
    await expect(page.getByTestId('public-delivery-conflicts')).toContainText('开放 PR 冲突率');
    await expect(page.getByTestId('public-delivery-conflicts')).toContainText('100.0%');
    await expect(page.getByTestId('public-delivery-quality')).toContainText('审阅覆盖率');
    await expect(page.getByTestId('public-delivery-issues')).toContainText('Issue 生命周期');
    await expect(page.getByTestId('public-delivery-ci-gate')).toContainText('CI 门禁');
    await expect(page.getByTestId('public-delivery-trend')).toContainText('周度趋势');
    await expect(page.getByTestId('public-delivery-notes')).toContainText('口径说明');
    const publicDeliveryText = await efficiency.innerText();
    for (const secret of [
      'feat: oauth login', 'Revert "feat', 'dev-alice', 'Fix cold start',
      'src/app.ts', '.github/workflows/release.yml', 'ci: rotate release workflow',
    ]) {
      expect(publicDeliveryText).not.toContain(secret);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // Steady-state layout must really fit at 390px: both trend charts' legends stay visible, unclipped.
    await expect.poll(() => page.evaluate(() => {
      const root = document.querySelector('[data-testid="public-delivery-trend"]');
      if (!root) return false;
      return ['合入数', '合入 P50（小时）', '回退率（‰）', 'CI 首次通过率（%）'].every((text) => {
        const node = [...root.querySelectorAll('*')].find((el) => el.children.length === 0 && el.textContent?.trim() === text);
        if (!node) return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.left >= -0.5 && rect.right <= innerWidth + 0.5;
      });
    })).toBe(true);

    // Legacy single-repo payload without observability keeps an explicit unknown container on #overview.
    await page.route('**/boards/fixture/project-101/data/delivery-health.json', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(legacyHealth),
    }));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${boardOrigin}/boards/fixture/project-101/#overview`);
    await expect(page.getByTestId('public-board-delivery-overview')).toBeVisible();
    const obsMissing = page.locator('#tab-overview [data-testid="public-board-delivery-observability"]');
    await expect(obsMissing).toHaveAttribute('data-observability', 'missing');
    const obsEmpty = page.locator('#tab-overview [data-testid="public-board-observability-empty"]');
    await expect(obsEmpty).toContainText('observability');
    await expect(obsEmpty).toContainText('不做 0 值填充');
    await expect(page.getByTestId('public-board-observability-funnel')).toHaveCount(0);
    await expect(page.getByTestId('public-board-observability-dwell')).toHaveCount(0);
    await expect(page.getByTestId('public-board-delivery-headline')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect.poll(() => page.evaluate(() => {
      const el = document.querySelector('#tab-overview [data-testid="public-board-observability-empty"]');
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.left >= -0.5 && rect.right <= innerWidth + 0.5;
    })).toBe(true);
    await page.unroute('**/boards/fixture/project-101/data/delivery-health.json');

    expect(errors).toEqual([]);
  } finally {
    await boards?.close();
    rmSync(snapDir, { recursive: true, force: true });
    await h.stop();
  }
});

test('public dashboard shows explicit empty states when every published repository lacks observability', async ({ page }) => {
  const snapDir = mkdtempSync(join(tmpdir(), 'e2e-delivery-pb-empty-'));
  let boards;
  const h = await harness(undefined, undefined, store => ({
    boards: boards = new PublicBoards(store, snapDir, 'http://127.0.0.1:1', async () => {}, { cooldownMs: 0 }),
  }));
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    const { admin, password } = await setup(h);
    const acc = await account(admin);
    await repository(admin, acc.id, '101');

    const nowMs = Date.now();
    const hoursAgo = hrs => new Date(nowMs - hrs * 3_600_000).toISOString();
    const daysAgo = days => new Date(nowMs - days * 86_400_000).toISOString();
    await h.store.pg.transaction(async () => {
      await updateDeliveryMetricsSettings(h.store, '101', { default_branch: 'main' });
      await upsertPrLifecycleMetric(h.store, {
        repositoryId: '101', prNumber: 9, title: 'feat: legacy snapshot only', state: 'merged', isDraft: false,
        baseRef: 'main', defaultBranch: 'main', headRef: 'feat/legacy', mergeCommitSha: 'cccc1010dddd',
        createdAt: hoursAgo(30), readyForReviewAt: hoursAgo(30), mergedAt: hoursAgo(20),
        changedFiles: 1, additions: 5, deletions: 1, files: ['src/legacy.ts'], source: 'webhook', updatedAt: hoursAgo(20),
      });
    });

    const snap = await getRepositoryDeliverySnapshot(h.store, '101', { window: '7d' });
    const legacyHealth = sanitizeDeliverySnapshotForPublicBoard(snap);
    delete legacyHealth.observability;
    delete legacyHealth.weekly_trend;

    mkdirSync(join(snapDir, 'public/data/fixture/project-101'), { recursive: true });
    writeFileSync(join(snapDir, 'summary.json'), JSON.stringify({
      owner: 'fixture', name: 'project-101', fullName: 'fixture/project-101',
      htmlUrl: 'https://github.com/fixture/project-101', description: 'Legacy fixture repo', defaultBranch: 'main',
      deliveryHealth: legacyHealth,
    }));
    writeFileSync(join(snapDir, 'config.json'), JSON.stringify({ bots: [], longOpenIssueDays: 30, internalContributors: {} }));
    writeFileSync(join(snapDir, 'public/data/fixture/project-101/meta.json'), JSON.stringify({
      schemaVersion: 1,
      repo: { owner: 'fixture', name: 'project-101', fullName: 'fixture/project-101', htmlUrl: 'https://github.com/fixture/project-101', description: null, homepage: null, defaultBranch: 'main', createdAt: daysAgo(60), license: null, topics: [] },
      monitoringStart: daysAgo(30), lastSuccessAt: hoursAgo(1), lastAttemptAt: hoursAgo(1), status: 'ok', errors: [], tokenConfigured: true, historyComplete: true, notes: [],
    }));
    writeFileSync(join(snapDir, 'public/data/fixture/project-101/latest.json'), JSON.stringify({
      generatedAt: hoursAgo(1),
      repo: { stars: 1, forks: 0, watchers: 1, openIssuesAndPrs: 0 },
      contributors: { total: 1, activeLast30d: 1, newLast30d: 0, composition: { internal: 1, external: 0, unknown: 0 } },
      pulls: { total: 1, open: 0, merged: 1, closedUnmerged: 0, composition: { internal: 1, external: 0, unknown: 0 } },
      issues: { total: 0, open: 0, closed: 0, composition: { internal: 0, external: 0, unknown: 0 }, longOpen: { thresholdDays: 30, count: 0, items: [] } },
    }));
    for (const file of ['history', 'pulls', 'issues', 'contributors', 'releases']) {
      const payload = file === 'history' ? [] : { generatedAt: hoursAgo(1), items: [] };
      writeFileSync(join(snapDir, `public/data/fixture/project-101/${file}.json`), JSON.stringify(payload));
    }

    const boardOrigin = h.admin.replace('127.0.0.1', 'localhost');
    await h.store.settings.set('onboarding.public', { origin: h.admin });
    await h.store.settings.set('public_board.origin', { origin: boardOrigin, checked_at: hoursAgo(0.1) });
    await oldSql(h.store.pg).run(
      `INSERT INTO public_board_jobs(account_id,repository_id,generation,collected_generation,active_path,attempts,next_attempt,last_collected_at)
       VALUES(?,'101',1,1,?,0,0,?) ON CONFLICT(account_id,repository_id) DO UPDATE SET
       generation=1,collected_generation=1,active_path=excluded.active_path,attempts=0,next_attempt=0,last_collected_at=excluded.last_collected_at`,
      acc.id, snapDir, Date.parse(hoursAgo(0.1)),
    );

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${boardOrigin}/dashboard/`);
    await expect(page.getByTestId('dashboard-delivery-health-snapshot')).toBeVisible();
    await expect(page.getByTestId('dashboard-delivery-health-snapshot')).toContainText('fixture/project-101');
    const comparison = page.getByTestId('dashboard-cross-repo-comparison');
    await expect(comparison).toBeVisible();
    await expect(page.getByTestId('cross-repo-comparison-empty')).toContainText('尚无');
    await expect(page.getByTestId('cross-repo-comparison-empty')).toContainText('observability');
    await expect(page.getByTestId('cross-repo-delivery-comparison-table')).toHaveCount(0);
    await expect(page.getByTestId('dashboard-delivery-efficiency-link')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(comparison).toBeVisible();

    await page.goto(`${boardOrigin}/dashboard/#/delivery`);
    const emptyPage = page.getByTestId('public-delivery-efficiency-page');
    await expect(emptyPage).toBeVisible();
    await expect(emptyPage).toContainText('暂无交付效能观测数据');
    await expect(emptyPage).toContainText('公开仓库尚未生成观测快照');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    expect(errors).toEqual([]);
  } finally {
    await boards?.close();
    rmSync(snapDir, { recursive: true, force: true });
    await h.stop();
  }
});
