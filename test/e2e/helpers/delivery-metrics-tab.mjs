import { expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

export async function checkDeliveryMetricsTab(page) {
  await page.locator('[data-workbench-view="delivery"]').click();
  await expect(page).toHaveURL(/#\/projects\/101\/overview\/delivery$/);
  await expect(page.locator('[data-workbench-view="delivery"]')).toHaveAttribute('aria-current', 'page');
  const dashboard = page.getByTestId('delivery-health-dashboard');
  await page.getByTestId('delivery-my-contributions-toggle').click();
  await expect(page.getByTestId('delivery-my-contributions')).toContainText('暂无可关联的协作记录');
  await page.getByTestId('delivery-my-contributions-toggle').click();
  await expect(page.getByTestId('delivery-my-contributions')).toHaveCount(0);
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
  await expect(page.getByTestId('delivery-goal-velocity')).toContainText('有效合入');
  await expect(page.getByTestId('delivery-goal-velocity')).toContainText('同批回滚');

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
}
