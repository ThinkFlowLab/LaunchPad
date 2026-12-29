import { test, expect } from '@playwright/test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { account, harness, repository, setup } from '../../fixtures/helpers.mjs';
import { managerFixture } from '../../fixtures/project-manager-fixture.mjs';
import { storageScan } from '../../../runner/storage-scan.mjs';
import { browserEvidenceRoot } from '../../../dist/browser/evidence.js';
import { consoleNavigate } from '../helpers/console-navigation.mjs';
import { identityFixture } from '../../fixtures/identity-fixture.mjs';
import { nextFrames } from '../helpers/settle.mjs';
import { StorageReport } from '../../../dist/app/storage.js';
import { DispatchBacklogMonitor } from '../../../dist/dispatch/backlog.js';
import { RuntimeHealthMonitor } from '../../../dist/core/runtime-health.js';
import { resourceSamples } from '../../fixtures/resource-samples.mjs';

import { seed } from '../../fixtures/store.mjs';
test('the administrator can inspect shares and reclaim expired files from storage settings', async ({ page }) => {
  const teardown = [], hooks = { after: cb => teardown.unshift(cb) }, manager = await managerFixture(hooks);
  const service = { async call(method, path, input) {
    if (path === '/v1/storage') return manager.projects.storage();
    if (path === '/v1/storage/retention') return manager.projects.setRetention(input);
    if (path === '/v1/storage/reclaim') return manager.projects.expiry.pass();
    return manager.manager.call(method, path, input);
  } };
  const h = await harness(hooks, service), { admin, password } = await setup(h), a = await account(admin);
  for (const id of ['101', '201']) await repository(admin, a.id, id);
  const knowledge = join(manager.projects.notesRoot, '101'), work = join(manager.root, 'work');
  mkdirSync(knowledge, { recursive: true }); writeFileSync(join(knowledge, 'guide.md'), Buffer.alloc(1536 * 1024, 1));
  mkdirSync(work); writeFileSync(join(work, 'artifact'), Buffer.alloc(3 * 1024 ** 2, 1));
  await manager.projects.refreshFootprint();
  await manager.db.sql`INSERT INTO resources VALUES ('101', 1, 'fixture') ON CONFLICT DO NOTHING`;
  await manager.db.sql`INSERT INTO computer_storage VALUES ('101', 1, now(), ${JSON.stringify(await storageScan(work))}::text::jsonb)`;
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const root = browserEvidenceRoot(h.store), eligible = join(root, 'orphan-capture'), protectedDir = join(root, 'active-task');
  for (const dir of [eligible, protectedDir]) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'capture.png'), Buffer.alloc(16384, 1)); }
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number) VALUES('active-task','101','review.issue','running','Active work',1)");
  for (const [id, length] of [['101', 262144], ['201', 131072]]) {
    const directory = join(h.store.trajectories.root, id);
    mkdirSync(directory, { recursive: true }); writeFileSync(join(directory, 'run.jsonl'), Buffer.alloc(length, 1));
  }
  try {
    // The isolated harness has no physical host provider. Supply just the machine reading for the
    // happy path; application allocations, project shares, saved policies and the cleanup are real.
    await page.route(/\/api\/storage$/, async route => {
      const response = await route.fetch(), json = await response.json();
      const owned = json.overview.total, total = 2 ** Math.ceil(Math.log2(owned * 5)), used = Math.floor(total * .62);
      json.overview.machine = { total, used, free: total - used, launchpad: owned, other: used - owned,
        filesystems: 2, measured_at: json.refreshed_at };
      await route.fulfill({ response, json });
    });
    await page.goto(h.admin);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await consoleNavigate(page, '系统设置');
    await page.locator('.project-nav').getByRole('link', { name: '监控与存储', exact: true }).click();
    await page.getByTestId('settings-tab-storage-storage').click();
    await expect(page).toHaveURL(/#\/settings\/storage\?tab=storage$/);
    const shares = page.locator('section').filter({ has: page.getByRole('heading', { name: '项目空间占比' }) }).last();
    await expect(shares.getByRole('table')).toContainText('公共或未归属');
    await expect(page.locator('.storage-legend').last()).not.toContainText('尚未测得');
    const parent = page.locator('#settings-panel'), reclaim = parent.getByRole('button', { name: '立即回收' });
    await expect(parent.locator('.storage-donut')).toHaveCount(3);
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await parent.getByRole('heading', { name: '整机磁盘' }).evaluate(el => el.scrollIntoView({ block: 'start' }));
      await page.evaluate(() => scrollBy(0, -85));
      await shares.scrollIntoViewIfNeeded();
      expect(await shares.getByRole('table').evaluate(el => el.scrollWidth <= el.parentElement.clientWidth + 1)).toBe(true);
    }
    await parent.getByText('保留天数与项目设置', { exact: true }).click();
    const override = parent.getByRole('spinbutton', { name: 'fixture/project-101 轨迹正文保留天数' });
    await override.scrollIntoViewIfNeeded();
    expect(await override.evaluate(el => {
      const table = el.closest('.storage-overrides').getBoundingClientRect(), box = el.getBoundingClientRect();
      return box.left >= table.left && box.right <= table.right;
    })).toBe(true);
    const days = parent.getByLabel('manager 重复正文保留天数');
    await days.focus(); await days.press('ControlOrMeta+a'); await days.press('Backspace'); await days.pressSequentially('14');
    await parent.getByRole('button', { name: '保存清理设置' }).click();
    await expect(parent.getByText('已保存，下一次每日清理按新设置执行。')).toBeVisible();
    await parent.getByText('保留天数与项目设置', { exact: true }).click();
    await reclaim.focus(); await reclaim.press('Enter');
    await expect(reclaim).toBeDisabled(); await expect(reclaim).toBeEnabled();
    await expect(parent.getByText(/已清理 1 项/)).toBeVisible();
    await parent.getByText('保留天数与项目设置', { exact: true }).click();
    await expect(parent.locator('.storage-settings')).toContainText('浏览器证据 1 个目录');
    await parent.getByText('保留天数与项目设置', { exact: true }).click();
    expect(existsSync(eligible)).toBe(false); expect(existsSync(protectedDir)).toBe(true);
    await reclaim.click(); await expect(parent.getByText(/没有可回收内容/)).toBeVisible();
    // Let any storage refresh finish before removing the route and reloading.
    await page.unrouteAll({ behavior: 'wait' });
    await page.reload();
    await expect(parent.getByText(/整机容量未知/)).toBeVisible();
    expect(errors).toEqual([]);
  } finally { for (const finish of teardown) await finish(); }
});

test.describe('storage layout, Docker breakdown, facts grid and role naming', () => {
  let shared;
  test.beforeAll(async () => { shared = await identityFixture(); });
  test.afterAll(async () => { await shared?.close(); });

  const loginStorage = async (page, f, username = 'administrator', password = f.password, hash = '#/settings/storage') => {
    await page.goto(f.h.admin + '/' + hash);
    await page.getByLabel('用户名', { exact: true }).fill(username);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  };

  // #671/#680/#968: the super-administrator disk table lists Docker's image layers, container writable layers and build
  // cache beside everything else that is already known. The volumes /system/df lists are mostly the project computers, the
  // manager's data and the control plane's data directories, which the table already counts, so the volume row carries only
  // the remainder; the assistant HOME gets a row of its own instead of hiding in "other". The control-plane harness has no
  // manager, so the read is injected.
  test('the data disk lists Docker containers, the volumes outside the deployment and the assistant HOME at 1440, 768 and 390', async ({ page }) => {
    const docker = { images: 644_245_094, containers: 73_400_320, build_cache: 231_928_258, volumes: 12_582_912, assistant_homes: 8_388_608 };
    const withDocker = async route => {
      const response = await route.fetch(), json = await response.json();
      if (json.host) {
        json.host.known = { ...json.host.known, docker_images: docker.images, docker_containers: docker.containers,
          docker_build_cache: docker.build_cache, docker_volumes: docker.volumes, assistant_homes: docker.assistant_homes };
        json.host.unmeasured = (json.host.unmeasured ?? []).filter(key => !String(key).startsWith('docker_') && key !== 'assistant_homes');
      }
      if (json.totals?.manager) json.totals.manager.docker = { images: { count: 12, bytes: docker.images },
        containers: { count: 3, bytes: docker.containers }, build_cache: { count: 9, bytes: docker.build_cache },
        volumes: { count: 2, bytes: docker.volumes }, assistant_homes: { bytes: docker.assistant_homes } };
      await route.fulfill({ response, json });
    };
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route(/\/api\/storage(\?|$)/, withDocker);
    await loginStorage(page, shared, 'administrator', shared.password, '#/settings/storage?tab=storage');
    await page.getByText('查看采集、回收与项目明细', { exact: true }).click();
    const table = page.locator('.cost-table-scroll', { hasText: 'Docker 容器可写层' }).first();
    await expect(table).toContainText('飞书附件存储 channel-resources');
    await expect(table).toContainText('飞书交互卡片 channel-cards');
    await expect(table).toContainText('Docker 容器可写层');
    await expect(table).toContainText('Docker 构建缓存');
    // Only the volume bytes no other row counts, and the assistant HOME named on its own (#968).
    await expect(table).toContainText('Docker 卷（未被计入的部分）');
    await expect(table).toContainText('助手电脑 HOME（assistant-homes 卷）');
    for (const [width, height] of [[1440, 900], [768, 1024], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await nextFrames(page, 2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `docker rows ${width}px`).toBe(true);
    }
    expect(errors).toEqual([]);
  });

  // Regression guard for the storage page's label/value lists (`.facts`, `static/views.css`).
  test('390 下存储页的 facts 值列不被长标签挤掉', async ({ page }) => {
    const viewports = [[390, 844], [768, 1024], [1440, 900]];
    const valueColumnFloor = 140;
    const longestLabel = '最近一次 manager 重复正文清理';
    const panel = view => view.locator('#settings-panel');
    const factColumns = view => view.evaluate(() => [...document.querySelectorAll('#settings-panel .facts')].flatMap(facts => {
      const labels = [...facts.querySelectorAll('dt')], values = [...facts.querySelectorAll('dd')], gaps = getComputedStyle(facts).columnGap;
      return labels.map((label, index) => ({
        label: (label.textContent || '').trim(),
        value: (values[index]?.textContent || '').trim().slice(0, 40),
        labelWidth: Math.round(label.getBoundingClientRect().width),
        valueWidth: Math.round(values[index]?.getBoundingClientRect().width ?? 0),
        gap: Math.round(parseFloat(gaps) || 0)
      }));
    }));
    const overflowingCards = view => view.evaluate(() => [...document.querySelectorAll('#settings-panel .side-card')]
      .filter(card => card.scrollWidth > card.clientWidth + 1)
      .map(card => ({ title: (card.querySelector('h2, h3')?.textContent || '').trim(), client: card.clientWidth, scroll: card.scrollWidth })));
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await loginStorage(page, shared, 'administrator', shared.password, '#/settings/storage?tab=storage');
    await page.getByText('查看采集、回收与项目明细', { exact: true }).click();
    await expect(panel(page)).toContainText(longestLabel);
    await expect(panel(page).getByText('正在加载…')).toHaveCount(0);
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height });
      await expect(panel(page).getByText('正在加载…')).toHaveCount(0);
      await expect(panel(page)).toContainText(longestLabel);
      const columns = await factColumns(page);
      expect(columns.length, `存储页在 ${width}px 下没有画出任何 facts 列表`).toBeGreaterThan(0);
      for (const column of columns) {
        expect(column.valueWidth, `「${column.label}」在 ${width}px 下只剩 ${column.valueWidth}px 的值列（标签 ${column.labelWidth}px、间距 ${column.gap}px；值：${column.value}）`)
          .toBeGreaterThanOrEqual(valueColumnFloor);
      }
      expect(await overflowingCards(page), `存储页的卡片在 ${width}px 下横向溢出`).toEqual([]);
    }
    await page.getByTestId('settings-tab-storage-health').click();
    await expect(panel(page)).toContainText('运行阻塞与慢查询');
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height });
      const columns = await factColumns(page);
      expect(columns.length, `运行健康页在 ${width}px 下没有画出任何 facts 列表`).toBeGreaterThan(0);
      for (const column of columns) {
        expect(column.valueWidth, `「${column.label}」在 ${width}px 下只剩 ${column.valueWidth}px 的值列`).toBeGreaterThanOrEqual(valueColumnFloor);
      }
      expect(await overflowingCards(page), `运行健康页的卡片在 ${width}px 下横向溢出`).toEqual([]);
    }
    expect(errors).toEqual([]);
  });

  // #799: a project administrator opens #/settings/storage too, but the shell used to call it 平台管理 / 全局设置.
  test('the storage page names itself for both roles and drops the jargon from its headers', async ({ page, browser }) => {
    const withComputer = async route => {
      const response = await route.fetch(), json = await response.json();
      for (const project of json.projects ?? []) project.computer ??= { total_bytes: 1024, complete: true, scanned_at: '2026-11-15T08:00:00.000Z' };
      await route.fulfill({ response, json });
    };
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const password = 'member-password'; await shared.admin('/api/users', 'POST', { username: 'member', password, role: 'project_admin', repository_ids: ['101'] });
    await page.route(/\/api\/storage(\?|$)/, withComputer);
    await loginStorage(page, shared, 'administrator', shared.password, '#/settings/storage?tab=storage');
    const panel = page.locator('#settings-panel');
    await expect(page).toHaveURL(/#\/settings\/storage\?tab=storage$/);
    await expect(panel).toContainText('这里统计');
    // Both roles share unified System Settings -> 监控与存储 (#/settings/storage).
    await expect(page.locator('#page-title')).toHaveText('系统设置');
    await expect(page.locator('#console-sidebar').getByRole('link', { name: '系统设置', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page).toHaveTitle(/^系统设置 · /);
    await page.getByText('查看采集、回收与项目明细', { exact: true }).click();
    const headers = panel.locator('.storage-projects thead');
    await expect(headers).toHaveCount(2);
    for (const term of ['blob', 'manager 轨迹', 'runner journal', 'git 存储', 'HOME 缓存'])
      for (const row of await headers.all()) await expect(row, `no ${term} header`).not.toContainText(term);
    await expect(panel.locator('th', { hasText: '文件块' })).toHaveAttribute('title', 'blob');
    await expect(panel.locator('th', { hasText: '管理过程记录' })).toHaveAttribute('title', 'manager 轨迹');
    await expect(panel.locator('th', { hasText: '运行日志' })).toHaveAttribute('title', 'runner journal');
    await expect(panel.locator('th', { hasText: 'Git 仓库缓存' })).toHaveAttribute('title', 'git 存储');
    await expect(panel.locator('th', { hasText: '工作目录缓存' })).toHaveAttribute('title', 'HOME 缓存');
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await nextFrames(page, 2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `admin storage ${width}px`).toBe(true);
    }

    // The project administrator reaches the exact same unified System Settings -> 监控与存储 address (#/settings/storage), scoped to their projects.
    const context = await browser.newContext(), member = await context.newPage();
    member.on('pageerror', error => errors.push(error.message));
    try {
      await member.route(/\/api\/storage(\?|$)/, withComputer);
      await loginStorage(member, shared, 'member', password);
      await expect(member).toHaveURL(/#\/settings\/storage$/);
      const memberPanel = member.locator('#settings-panel');
      await expect(memberPanel).toContainText('这里统计');
      await expect(member.locator('#page-title')).toHaveText('系统设置');
      await expect(member.locator('#console-sidebar').getByRole('link', { name: '系统设置', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(member).toHaveTitle(/^系统设置 · /);
      await expect(member.getByRole('navigation', { name: '系统设置类别' }).getByRole('link', { name: '监控与存储', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(memberPanel.locator('.project-subtabs')).toHaveCount(0);
      for (const row of await memberPanel.locator('.storage-projects thead').all()) await expect(row).not.toContainText('runner journal');
      await expect(memberPanel.locator('th', { hasText: '工作目录缓存' })).toHaveAttribute('title', 'HOME 缓存');
      // The phone control mirrors the same categories with 监控与存储 chosen, and the address does not overflow.
      await member.setViewportSize({ width: 390, height: 844 });
      await expect(member.locator('#console-section')).toHaveAccessibleName('当前页面');
      await expect(member.locator('#console-section')).toHaveValue('#/settings/storage');
      expect(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      for (const width of [1440, 390]) {
        await member.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await nextFrames(member, 2);
        expect(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `member storage ${width}px`).toBe(true);
      }
    } finally { await context.close(); }
    expect(errors).toEqual([]);
  });

  test('storage page renders runtime health overview in normal and alerting states across desktop and mobile viewports', async ({ page }) => {
    const mib = 1024 * 1024;
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    // 1. Normal state directly from real control-plane /api/storage (live V8 memory, multi-queue status, O(1) internal gauges).
    await loginStorage(page, shared, 'administrator', shared.password, '#/settings/storage?tab=health');
    const panel = page.locator('#settings-panel');
    const healthCard = panel.getByTestId('runtime-health-card');
    await expect(healthCard).toBeVisible();
    await expect(healthCard).toContainText('运行时健康与内存水位');
    await expect(healthCard).toContainText('正常（无活跃告警）');
    await expect(healthCard).toContainText('进程内存与 V8 堆水位');
    await expect(healthCard.locator('.storage-donut')).toBeVisible();
    await expect(healthCard).toContainText('多队列健康状态');
    await expect(healthCard).toContainText('Webhook 收件');
    await expect(healthCard).toContainText('webhook_inbox');
    await expect(healthCard).toContainText('Issue 进度结算');
    await expect(healthCard).toContainText('issue_development_progress');
    await expect(healthCard).toContainText('进程内队列与缓存水位');
    await expect(healthCard.locator('.ops-gauge-item').first()).toBeVisible();
    await expect(healthCard).toContainText('待刷新检查套件');
    await expect(healthCard).toContainText('公开看板内存缓存');
    await expect(panel.getByTestId('runtime-health-alerts')).toHaveCount(0);

    // The administrator's own switch for alert pushes (#506) is saved at once and still off after a reload. This account
    // has no private chat with a platform application, so the card says so and leads to the binding page.
    const pushCard = panel.getByTestId('platform-alert-push'), pushSwitch = pushCard.getByRole('checkbox', { name: '接收平台告警' });
    await expect(pushSwitch).toBeChecked();
    await expect(pushCard.getByRole('link', { name: '去绑定飞书' })).toHaveAttribute('href', '#/identity/feishu');
    await pushSwitch.click();
    await expect(pushCard.getByRole('status')).toContainText('已关闭接收');
    await page.reload();
    await expect(pushSwitch).not.toBeChecked();

    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await nextFrames(page, 2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `normal health ${width}px`).toBe(true);
    }

    // 2. Alerting state: active memory + webhook_inbox alerts, 24h peak trend chart/table, and queue diagnostics.
    await page.route(/\/api\/storage(\?|$)/, async route => {
      const response = await route.fetch();
      const json = await response.json();
      if (json.runtime) {
        json.runtime.memory = {
          ...json.runtime.memory,
          current: {
            ...json.runtime.memory.current,
            rss_bytes: 980 * mib,
            heap_used_bytes: 820 * mib,
            heap_total_bytes: 900 * mib,
            heap_size_limit_bytes: 1024 * mib,
            heap_used_ratio: 0.8008,
            rss_anon_bytes: 850 * mib,
            rss_anon_threshold_bytes: 1280 * mib,
            vm_hwm_bytes: 1050 * mib,
            threads: 14,
            open_fds: 64,
          },
          hours: [
            { hour: '2026-12-28T08:00:00.000Z', samples: 60, rss_peak_bytes: 620 * mib, rss_avg_bytes: 580 * mib, rss_latest_bytes: 600 * mib, heap_used_peak_bytes: 480 * mib, heap_used_avg_bytes: 450 * mib, heap_used_latest_bytes: 460 * mib, heap_used_ratio_peak: 0.4688, rss_anon_peak_bytes: 510 * mib, open_fds_peak: 52 },
            { hour: '2026-12-28T09:00:00.000Z', samples: 60, rss_peak_bytes: 790 * mib, rss_avg_bytes: 720 * mib, rss_latest_bytes: 770 * mib, heap_used_peak_bytes: 680 * mib, heap_used_avg_bytes: 630 * mib, heap_used_latest_bytes: 670 * mib, heap_used_ratio_peak: 0.6641, rss_anon_peak_bytes: 700 * mib, open_fds_peak: 58 },
            { hour: '2026-12-28T10:00:00.000Z', samples: 12, rss_peak_bytes: 980 * mib, rss_avg_bytes: 910 * mib, rss_latest_bytes: 980 * mib, heap_used_peak_bytes: 820 * mib, heap_used_avg_bytes: 790 * mib, heap_used_latest_bytes: 820 * mib, heap_used_ratio_peak: 0.8008, rss_anon_peak_bytes: 850 * mib, open_fds_peak: 64 },
          ],
          alerts: { high_water: { alerting: true, reasons: ['heap_ratio'] }, leak_trend: { alerting: false, reasons: [] } },
        };
        json.runtime.queues.webhook_inbox = {
          ...json.runtime.queues.webhook_inbox,
          alerting: true,
          reasons: ['pending_count'],
          snapshot: {
            checked_at: '2026-12-28T10:05:00.000Z',
            pending_count: 620,
            due_pending_count: 610,
            backoff_pending_count: 10,
            processing_count: 4,
            expired_lease_count: 0,
            ready_head_count: 3,
            backoff_head_count: 1,
            oldest_ready_head_age_ms: 6.5 * 60_000,
            top_repositories: [{ repository_id: '101', repository_name: 'fixture/project-101', pending_count: 580 }],
            top_events: [{ event: 'workflow_run', action: 'completed', pending_count: 540 }],
          },
        };
        json.runtime.alerts = {
          active_count: 2,
          recent_recovered_at: '2026-12-28T07:30:00.000Z',
          active: [
            { alert_key: 'runtime_memory_high_water', category: 'memory', title: '进程内存高水位告警', alerting: true, started_at: '2026-12-28T10:02:00.000Z', alert_count: 2, summary: 'V8 堆 820.0 MiB / 1024.0 MiB（80.1%）' },
            { alert_key: 'webhook_inbox_backlog', category: 'queue', title: 'Webhook 收件队列积压告警', alerting: true, started_at: '2026-12-28T10:03:00.000Z', alert_count: 1, summary: '待处理 620 条（就绪队头最老滞留 6.5 分钟）' },
          ],
          items: [],
        };
      }
      await route.fulfill({ response, json });
    });

    await page.reload();
    const alertBanner = panel.getByTestId('runtime-health-alerts');
    await expect(alertBanner).toBeVisible();
    await expect(alertBanner).toContainText('运行时健康告警（2 项活跃）');
    await expect(alertBanner).toContainText('进程内存高水位告警');
    await expect(alertBanner).toContainText('Webhook 收件队列积压告警');
    await expect(healthCard).toContainText('80.1%');
    await expect(healthCard).toContainText('24 小时内存峰值趋势');
    await expect(healthCard.locator('.storage-memory-trend-svg')).toBeVisible();
    await expect(healthCard).toContainText('workflow_run.completed（540）');

    for (const [width, height] of [[1440, 900], [768, 1024], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await nextFrames(page, 2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `alerting health ${width}px`).toBe(true);
      const overflowing = await page.evaluate(() => [...document.querySelectorAll('#settings-panel .side-card')]
        .filter(card => card.scrollWidth > card.clientWidth + 1)
        .map(card => card.querySelector('h2, h3')?.textContent?.trim()));
      expect(overflowing, `no card overflow at ${width}px`).toEqual([]);
    }
    expect(errors).toEqual([]);
  });
});

test('the administrator follows the host, a work container, the queues and the message counts over time', async ({ page }) => {
  const teardown = [], hooks = { after: cb => teardown.unshift(cb) }, errors = [];
  let metrics, monitors;
  const h = await harness(hooks, null, store => {
    monitors = { dispatchBacklog: new DispatchBacklogMonitor(store), runtimeHealth: new RuntimeHealthMonitor({ store, log: () => {} }) };
    return { storage: new StorageReport(store, undefined, {}, undefined, undefined, undefined, monitors.dispatchBacklog, monitors.runtimeHealth, { view: range => metrics.view(range) }) };
  });
  const { admin, password } = await setup(h), a = await account(admin), repositories = ['101', '201'];
  for (const id of repositories) await repository(admin, a.id, id);
  await Promise.all([monitors.dispatchBacklog.check(), monitors.runtimeHealth.check()]);
  metrics = await resourceSamples(h.store, repositories, monitors);
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.goto(h.admin + '/#/settings/storage');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const monitor = page.locator('.resource-monitor'), chart = title => monitor.locator('.resource-chart').filter({ hasText: title }).first();
    const card = title => monitor.locator('.side-card').filter({ has: page.getByRole('heading', { name: title }) });
    // Tab 1 (主机与容器): host KPIs, CPU/memory/load trends, container ranking bars & selected container charts.
    await expect(page.getByTestId('settings-tab-storage-resources')).toHaveAttribute('aria-current', 'page');
    await expect(card('整机 CPU 与内存')).toContainText('共 32 核');
    await expect(chart('系统负载（1 分钟）')).toBeVisible();
    await expect(card('工作容器').locator('.resource-rank-item').first()).toBeVisible();
    // Clicking a container in the table or ranking bars puts it into the detail charts.
    await card('工作容器').locator('.resource-containers').getByRole('button', { name: 'fixture/project-101' }).click();
    await expect(chart('fixture/project-101 的 CPU')).toBeVisible(); await expect(chart('fixture/project-201 的 CPU')).toHaveCount(0);
    // Range selection persists across monitoring tabs.
    const range = monitor.getByRole('group', { name: '监控时间范围' });
    await range.getByRole('button', { name: '近 7 天' }).click();
    await expect(range.getByRole('button', { name: '近 7 天' })).toHaveAttribute('aria-pressed', 'true');
    for (const [width, height] of [[1440, 900], [768, 1024], [390, 844]]) {
      await page.setViewportSize({ width, height }); await nextFrames(page, 2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `resources ${width}px`).toBe(true);
      expect(await monitor.locator('.side-card').evaluateAll(cards => cards.filter(card => card.scrollWidth > card.clientWidth + 1).length), `resources overflow ${width}px`).toBe(0);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    // Tab 2 (队列与吞吐): interactive 4-queue cards, focused queue charts, pipeline proportions & throughput bars.
    await page.getByTestId('settings-tab-storage-queues').click();
    await expect(page).toHaveURL(/#\/settings\/storage\?tab=queues$/);
    await expect(monitor.getByRole('group', { name: '监控时间范围' }).getByRole('button', { name: '近 7 天' })).toHaveAttribute('aria-pressed', 'true');
    await expect(card('消息队列积压').locator('.resource-queue-card')).toHaveCount(4);
    await expect(card('消息队列积压').locator('.resource-queue-detail .resource-chart').first()).toContainText('积压长度0 条');
    await card('消息队列积压').locator('.resource-queue-card', { hasText: '事件分派' }).click();
    await expect(card('消息队列积压').locator('.resource-queue-detail')).toContainText('事件分派');
    // Pointer and keyboard read the same values on the throughput bar chart.
    const inbound = chart('Webhook 入站'), area = inbound.locator('.resource-area'), readout = inbound.locator('.resource-readout');
    await expect(inbound).toContainText('每 6 小时最多');
    await area.scrollIntoViewIfNeeded(); await area.hover(); await expect(readout).toContainText('进入收件队列');
    await page.mouse.move(0, 0); await expect(readout).toBeHidden();
    await inbound.locator('.resource-plot').focus(); await page.keyboard.press('ArrowLeft'); await expect(readout).toContainText('仅存档，不处理');
    await inbound.locator('.resource-plot').blur();
    const table = card('消息队列积压').locator('details'); await table.getByText('查看全部队列数据表', { exact: true }).click();
    for (const [width, height] of [[1440, 900], [768, 1024], [390, 844]]) {
      await page.setViewportSize({ width, height }); await nextFrames(page, 2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `queues ${width}px`).toBe(true);
      // The period of a row stays on one line however many columns the table has.
      expect(await table.locator('tbody tr').first().evaluate(row => row.clientHeight), `table row ${width}px`).toBeLessThan(60);
      expect(await monitor.locator('.side-card').evaluateAll(cards => cards.filter(card => card.scrollWidth > card.clientWidth + 1).length), `queues overflow ${width}px`).toBe(0);
    }
    // Switching to Storage & Cleanup to save retention settings, then returning to Resources preserves range & chosen container.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId('settings-tab-storage-storage').click();
    await page.getByText('保留天数与项目设置', { exact: true }).click();
    await page.getByRole('button', { name: '保存清理设置' }).click();
    await expect(page.getByText('已保存，下一次每日清理按新设置执行。')).toBeVisible();
    await page.getByTestId('settings-tab-storage-resources').click();
    await expect(monitor.getByRole('group', { name: '监控时间范围' }).getByRole('button', { name: '近 7 天' })).toHaveAttribute('aria-pressed', 'true');
    await expect(chart('fixture/project-101 的 CPU')).toBeVisible();
    expect(errors).toEqual([]);
  } finally { for (const finish of teardown) await finish(); }
});
