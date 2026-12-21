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

async function login(page, h, password, username = 'administrator', hash = '#/projects') {
  await page.goto(h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('#workspace')).toBeVisible();
}

test('PR delivery health metrics render across #/projects snapshot, single-project overview/prs/health, and public boards', async ({ page }) => {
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
      // Seed board_objects for PR #42 so overview/prs displays it alongside delivery badges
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

    // 1. #/projects cross-repo Delivery Health Snapshot switcher
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, h, password, 'administrator', '#/projects');
    await expect(page.getByTestId('projects-view-switch')).toBeVisible();
    await page.getByTestId('projects-view-switch').getByRole('button', { name: '交付健康快照' }).click();
    await expect(page.getByTestId('cross-repo-delivery-table')).toBeVisible();
    await expect(page.getByTestId('cross-repo-delivery-table')).toContainText('fixture/project-101');
    await expect(page.getByTestId('cross-repo-delivery-table')).toContainText('越线');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 2. Navigate into single-project Collaboration Workbench (#/projects/101/overview)
    await page.goto(`${h.admin}/#/projects/101/overview`);
    await expect(page.getByTestId('workbench-delivery-guardrails')).toBeVisible();
    await expect(page.getByTestId('wb-guard-main-ci')).toContainText('红灯');
    await expect(page.getByTestId('wb-guard-high-risk')).toContainText('1 个滞留告警');
    await expect(page.getByTestId('wb-guard-conflicts')).toContainText('100%');

    // 3. Click high-risk guardrail link -> jumps to PR Progress pre-filtered by high_risk_stale
    await page.getByTestId('wb-guard-high-risk').click();
    await expect(page.locator('[data-pr-filter="high_risk_stale"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.workbench-pr-row[data-pr-number="42"]')).toBeVisible();
    await expect(page.locator('.workbench-pr-row[data-pr-number="42"]')).toContainText('高风险滞留');
    await expect(page.locator('.workbench-pr-row[data-pr-number="42"]')).toContainText('有合并冲突');

    // Toggle conflicted filter as well
    await page.locator('[data-pr-filter="conflicted"]').click();
    await expect(page.locator('[data-pr-filter="conflicted"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.workbench-pr-row[data-pr-number="42"]')).toBeVisible();

    // 4. Switch to standalone Delivery Metrics tab (#/projects/101/overview/delivery)
    await page.locator('[data-workbench-view="delivery"]').click();
    await expect(page).toHaveURL(/#\/projects\/101\/overview\/delivery$/);
    await expect(page.locator('[data-workbench-view="delivery"]')).toHaveAttribute('aria-current', 'page');
    const dashboard = page.getByTestId('delivery-health-dashboard');
    await expect(dashboard).toBeVisible();
    await expect(page.getByTestId('delivery-breach-banner')).toBeVisible();
    await expect(page.getByTestId('delivery-goal-quality')).toContainText('回滚 1 次');
    await expect(page.getByTestId('delivery-goal-nightly-release')).toContainText('Nightly Core');
    await expect(page.getByTestId('delivery-goal-nightly-release')).toContainText('连红 2 次');
    await expect(page.getByTestId('delivery-formal-approval-observation')).toContainText('仅客观观测');
    await expect(page.getByTestId('delivery-health-trend')).toBeVisible();

    // Download the actual file after changing the window, not the CSV response envelope.
    await dashboard.locator('[data-delivery-window="30d"]').click();
    for (const format of ['json', 'csv']) {
      const file = page.waitForEvent('download');
      const response = page.waitForResponse(res => res.url().endsWith(`/101/pr-metrics/export?format=${format}&window=30d`));
      await dashboard.getByTestId(`delivery-export-${format}`).click();
      expect((await response).status()).toBe(200);
      const downloaded = await file;
      expect(downloaded.suggestedFilename()).toMatch(/^pr-metrics-101-/);
      const contents = readFileSync(await downloaded.path(), 'utf8');
      if (format === 'json') expect(JSON.parse(contents).window.name).toBe('30d');
      else {
        expect(contents).toMatch(/^metric_id,label,category,unit,value,samples,/);
        expect(contents).toMatch(/^fix_forward_count,[^,]+,quality,count,1,/m);
      }
    }

    // #42 phase B: single-repo delivery observability UI (trend switch, funnel, aging, hotspots, drill-down, compare)
    await expect(page.getByTestId('delivery-observability-panel')).toBeVisible();
    await expect(page.getByTestId('delivery-dwell-funnel')).toContainText('Draft → Ready');
    await expect(page.getByTestId('delivery-dwell-funnel')).toContainText('获批 → 合入');
    await expect(page.getByTestId('delivery-aging-buckets')).toContainText('1~3 天');
    const oldestRow = page.getByTestId('delivery-aging-oldest');
    await expect(oldestRow).toContainText('PR #42');
    await expect(oldestRow.getByRole('link', { name: 'PR #42' })).toHaveAttribute('href', 'https://github.com/fixture/project-101/pull/42');
    await expect(page.getByTestId('delivery-conflict-hotspots')).toContainText('src/app.ts');
    await expect(page.getByTestId('delivery-bot-human-comparison')).toContainText('Bot vs 人类产出对照');
    await expect(page.getByTestId('delivery-bot-human-comparison')).toContainText('人类');
    await expect(page.getByTestId('delivery-bot-human-comparison')).toContainText('Bot');
    await expect(page.getByTestId('delivery-bot-human-comparison')).not.toContainText('dev-alice');
    await expect(page.getByTestId('delivery-ai-review-observation')).toBeVisible();
    await expect(page.getByTestId('delivery-ci-gate-observation')).toBeVisible();
    await expect(page.getByTestId('delivery-reverts-observation')).toContainText('回退与回归修复');

    await expect(page.getByTestId('delivery-observability-trend')).toHaveAttribute('data-metric', 'throughput');
    await page.getByTestId('delivery-trend-metric-merge_time').click();
    await expect(page.getByTestId('delivery-observability-trend')).toHaveAttribute('data-metric', 'merge_time');
    await expect(page.getByTestId('delivery-observability-trend')).toHaveAttribute('aria-label', /合入耗时 P50\/P90/);

    await page.getByTestId('delivery-drill-aging').click();
    await expect(page.getByTestId('delivery-drill-panel')).toContainText('滞留 PR 明细下钻');
    await expect(page.getByTestId('delivery-drill-panel').getByRole('link', { name: 'PR #42' })).toHaveAttribute('href', 'https://github.com/fixture/project-101/pull/42');
    await page.getByTestId('delivery-drill-issues').click();
    await expect(page.getByTestId('delivery-drill-panel')).toContainText('Issue 生命周期下钻');
    await expect(page.getByTestId('delivery-drill-panel').getByRole('link', { name: 'Issue #7' })).toHaveAttribute('href', 'https://github.com/fixture/project-101/issues/7');
    await page.getByTestId('delivery-drill-hotspots').click();
    await expect(page.getByTestId('delivery-drill-panel')).toContainText('冲突热点文件下钻');
    await expect(page.getByTestId('delivery-drill-panel')).toContainText('src/app.ts');
    await page.getByTestId('delivery-drill-reverts').click();
    await expect(page.getByTestId('delivery-drill-panel')).toHaveAttribute('data-kind', 'reverts');
    await expect(page.getByTestId('delivery-drill-panel')).toContainText('回退与修复 PR 下钻');
    await expect(page.getByTestId('delivery-drill-panel')).not.toContainText('正在读取下钻明细…');
    await expect(page.getByTestId('delivery-drill-panel')).not.toContainText('dev-alice');
    await page.getByTestId('delivery-drill-ai-findings').click();
    await expect(page.getByTestId('delivery-drill-panel')).toHaveAttribute('data-kind', 'ai_findings');
    await expect(page.getByTestId('delivery-drill-panel')).toContainText('AI 检视发现下钻');
    await expect(page.getByTestId('delivery-drill-panel')).not.toContainText('正在读取下钻明细…');
    await page.getByTestId('delivery-drill-ci-runs').click();
    await expect(page.getByTestId('delivery-drill-panel')).toHaveAttribute('data-kind', 'ci_runs');
    await expect(page.getByTestId('delivery-drill-panel')).toContainText('CI 门禁运行下钻');
    await expect(page.getByTestId('delivery-drill-panel')).not.toContainText('正在读取下钻明细…');
    await page.getByTestId('delivery-drill-bot-vs-human').click();
    await expect(page.getByTestId('delivery-drill-panel')).toHaveAttribute('data-kind', 'bot_vs_human');
    await expect(page.getByTestId('delivery-drill-panel')).toContainText('Bot vs 人类产出对照下钻');
    await expect(page.getByTestId('delivery-drill-panel')).not.toContainText('正在读取下钻明细…');
    await expect(page.getByTestId('delivery-drill-panel')).toContainText('人类');

    const dayOffset = offset => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    await page.getByTestId('delivery-compare-base_from').fill(dayOffset(-3));
    await page.getByTestId('delivery-compare-base_to').fill(dayOffset(-1));
    await page.getByTestId('delivery-compare-compare_from').fill(dayOffset(0));
    await page.getByTestId('delivery-compare-compare_to').fill(dayOffset(0));
    const compareResp = page.waitForResponse(res => res.url().includes('/api/repositories/101/pr-metrics/compare?') && res.request().method() === 'GET');
    await page.getByTestId('delivery-compare-submit').click();
    expect((await compareResp).status()).toBe(200);
    await expect(page.getByTestId('delivery-compare-table')).toContainText('PR 合入数');
    await expect(page.locator('[data-testid="delivery-compare-table"] tr[data-metric-id="pr_merged"]')).toContainText('-2.0');
    await expect(page.getByTestId('delivery-compare-base_from')).toHaveValue(dayOffset(-3));
    await expect(page.getByTestId('delivery-compare-base_to')).toHaveValue(dayOffset(-1));
    await expect(page.getByTestId('delivery-compare-compare_from')).toHaveValue(dayOffset(0));
    await expect(page.getByTestId('delivery-compare-compare_to')).toHaveValue(dayOffset(0));
    await expect(page.locator('[data-testid="delivery-compare-table"] tr[data-metric-id="open_conflict_rate"]')).toContainText('当前快照不可比');

    // Save threshold settings through the inline settings form
    await page.getByTestId('delivery-settings-toggle').click();
    const settingsForm = page.getByTestId('delivery-settings-form');
    await expect(settingsForm).toBeVisible();
    await settingsForm.locator('input[name="merge_p90_target_hours"]').fill('36');
    const saveResp = page.waitForResponse(res => res.url().includes('/api/repositories/101/pr-metrics/settings') && res.request().method() === 'PATCH');
    await settingsForm.getByRole('button', { name: '保存指标配置' }).click();
    expect((await saveResp).status()).toBe(200);
    await expect(page.getByTestId('delivery-goal-velocity')).toContainText('36h');

    // Verify Project Checkup (formerly AI Evaluation & Roadmap, #/projects/101/overview/health) stays focused on AI Caretaking without mixing in delivery-health-dashboard
    await page.locator('[data-workbench-view="health"]').click();
    await expect(page).toHaveURL(/#\/projects\/101\/overview\/health$/);
    await expect(page.getByTestId('project-caretaking-overview')).toBeVisible();
    await expect(page.getByTestId('delivery-health-dashboard')).toHaveCount(0);
    await page.getByRole('link', { name: '查看实时交付指标 →' }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/overview\/delivery$/);
    await expect(dashboard).toBeVisible();

    // Verify mobile viewport (390x844) layout stays overflow-free, including the #42 observability UI.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('delivery-observability-panel')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByTestId('delivery-drill-aging').click();
    await expect(page.getByTestId('delivery-drill-panel')).toContainText('PR #42');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByTestId('delivery-drill-bot-vs-human').click();
    await expect(page.getByTestId('delivery-drill-panel')).toContainText('Bot vs 人类产出对照下钻');
    await expect(page.getByTestId('delivery-drill-panel')).not.toContainText('正在读取下钻明细…');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByTestId('delivery-drill-reverts').click();
    await expect(page.getByTestId('delivery-drill-panel')).toHaveAttribute('data-kind', 'reverts');
    await expect(page.getByTestId('delivery-drill-panel')).not.toContainText('正在读取下钻明细…');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByTestId('delivery-compare-base_from').fill(dayOffset(-3));
    await page.getByTestId('delivery-compare-base_to').fill(dayOffset(-1));
    await page.getByTestId('delivery-compare-compare_from').fill(dayOffset(0));
    await page.getByTestId('delivery-compare-compare_to').fill(dayOffset(0));
    const mobileCompareResp = page.waitForResponse(res => res.url().includes('/api/repositories/101/pr-metrics/compare?') && res.request().method() === 'GET');
    await page.getByTestId('delivery-compare-submit').click();
    expect((await mobileCompareResp).status()).toBe(200);
    await expect(page.getByTestId('delivery-compare-table')).toContainText('PR 合入数');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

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
      board: { columns: [] },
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
    await page.goto(`${boardOrigin}/boards/fixture/project-101/#overview`);
    await expect(page.getByTestId('public-board-delivery-overview')).toBeVisible();
    await expect(page.getByTestId('public-board-delivery-overview')).toContainText('回滚 1 次');

    // #42 C/4a: single-repo overview renders the same sanitized observability projection as the public Dashboard.
    const singleObs = page.getByTestId('public-board-delivery-observability');
    await expect(singleObs).toBeVisible();
    await expect(singleObs).toHaveAttribute('data-observability', 'present');
    await expect(page.getByTestId('public-board-observability-meta')).toContainText('observability-v1');
    await expect(page.getByTestId('public-board-observability-funnel')).toContainText('默认分支合入');
    await expect(page.getByTestId('public-board-observability-funnel')).toContainText('人类');
    await expect(page.getByTestId('public-board-observability-funnel')).toContainText('Bot');
    await expect(page.getByTestId('public-board-observability-funnel-table')).toBeVisible();
    await expect(page.getByTestId('public-board-observability-dwell')).toContainText('Draft → Ready');
    await expect(page.getByTestId('public-board-observability-dwell')).toContainText('获批 → 合入');
    await expect(page.getByTestId('public-board-observability-aging')).toContainText('1 ~ 3 天');
    await expect(page.getByTestId('public-board-observability-conflicts')).toContainText('开放 PR 冲突率');
    await expect(page.getByTestId('public-board-observability-quality')).toContainText('审阅覆盖率');
    await expect(page.getByTestId('public-board-observability-quality')).toContainText('AI 检视');
    await expect(page.getByTestId('public-board-observability-issues')).toContainText('Issue 生命周期');
    await expect(page.getByTestId('public-board-observability-ci-gate')).toContainText('CI 门禁');
    await expect(page.getByTestId('public-board-observability-trend')).toContainText('周度趋势');
    const singleObsText = await singleObs.innerText();
    for (const secret of [
      'feat: oauth login', 'Revert "feat', 'dev-alice', 'dev-bob', 'Fix cold start',
      'src/app.ts', 'src/fast.ts', '.github/workflows/release.yml', 'ci: rotate release workflow',
    ]) {
      expect(singleObsText).not.toContain(secret);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(singleObs).toBeVisible();
    await expect.poll(() => page.evaluate(() => {
      const root = document.querySelector('[data-testid="public-board-delivery-observability"]');
      if (!root) return false;
      const cards = [...root.querySelectorAll('.card')];
      if (cards.length < 6) return false;
      return cards.every((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.left >= -0.5 && rect.right <= innerWidth + 0.5;
      });
    })).toBe(true);
    await expect.poll(() => page.evaluate(() => {
      const wrap = document.querySelector('[data-testid="public-board-observability-funnel-table"]')?.closest('.table-wrap');
      if (!wrap) return false;
      const rect = wrap.getBoundingClientRect();
      return rect.width > 0 && rect.left >= -0.5 && rect.right <= innerWidth + 0.5;
    })).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto(`${boardOrigin}/boards/fixture/project-101/#prs`);
    await expect(page.getByTestId('public-board-delivery-prs')).toBeVisible();
    await expect(page.getByTestId('public-board-delivery-prs')).toContainText('非作者正式批准占比（只报数）');

    await page.goto(`${boardOrigin}/boards/fixture/project-101/#ci`);
    await expect(page.getByTestId('public-board-delivery-ci')).toBeVisible();
    await expect(page.getByTestId('public-board-delivery-ci')).toContainText('Nightly Core');
    await expect(page.getByTestId('public-board-delivery-ci')).toContainText('连红 2 次');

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

    // #42 C/4a fallback: legacy single-repo payload without observability keeps an explicit unknown container.
    await page.route('**/boards/fixture/project-101/data/delivery-health.json', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(legacyHealth),
    }));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${boardOrigin}/boards/fixture/project-101/#overview`);
    await expect(page.getByTestId('public-board-delivery-overview')).toBeVisible();
    const obsMissing = page.getByTestId('public-board-delivery-observability');
    await expect(obsMissing).toHaveAttribute('data-observability', 'missing');
    const obsEmpty = page.getByTestId('public-board-observability-empty');
    await expect(obsEmpty).toContainText('observability');
    await expect(obsEmpty).toContainText('不做 0 值填充');
    await expect(page.getByTestId('public-board-observability-funnel')).toHaveCount(0);
    await expect(page.getByTestId('public-board-observability-dwell')).toHaveCount(0);
    await expect(page.getByTestId('public-board-observability-trend')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect.poll(() => page.evaluate(() => {
      const el = document.querySelector('[data-testid="public-board-observability-empty"]');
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
