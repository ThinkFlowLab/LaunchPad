import { test, expect } from '@playwright/test';
import { rmSync, mkdtempSync } from 'node:fs';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { assistantManager } from '../../fixtures/assistant-computer-fixture.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Projects } from '../../../manager/projects.mjs';
import { ManagerError } from '../../../manager/docker.mjs';
import { FakeDocker } from '../../fixtures/fake-docker.mjs';
import { managerDatabase } from '../../fixtures/manager-database.mjs';
import { fail } from '../../../dist/core/security.js';
import { RuleService } from '../../../dist/rules/service.js';
import { consoleSave } from '../helpers/console-save.mjs';

test('#1214 #1555 助手电脑继承全局默认资源与外网，仅单独维护临时目录软限额，窄屏无溢出', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const cleanups = [];
  const t = { after(fn) { cleanups.push(fn); } };
  const assistant = await assistantManager(t);
  const h = await harness(null, assistant.manager, store => ({
    engine: new TaskEngine(store, assistant.manager),
    assistantHomes: assistant.homes,
  }));
  try {
    const { password } = await setup(h);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(h.admin + '/#/settings/assistant-computers');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('body.console-ready')).toHaveCount(1);

    await page.goto(h.admin + '/#/settings/assistant-computers');
    const resources = page.locator('section.side-card').filter({ has: page.getByRole('heading', { name: '资源与临时目录', level: 2, exact: true }) });
    await expect(resources).toBeVisible();
    const inherited = resources.getByTestId('assistant-inherited-defaults');
    await expect(inherited).toBeVisible();
    await expect(inherited).toContainText('2 核 CPU · 16 GB 内存 · 1024 进程');
    await expect(inherited).toContainText('可访问外网（独立隔离网络）');
    // Duplicate CPU/memory/PIDs/egress controls are removed from assistant computers settings (#1555).
    await expect(resources.locator('select')).toHaveCount(2);
    await expect(resources.locator('input[name=egress]')).toHaveCount(0);

    // Save assistant-specific ephemeral /workspace soft limit.
    await resources.locator('select[name=workspace_mb]').selectOption('4096');
    await resources.getByRole('button', { name: '保存', exact: true }).click();
    await expect(resources.getByText('已保存：新建的电脑立即使用，已有的在下一个回合重建')).toBeVisible();
    await expect(resources.locator('select[name=workspace_mb]')).toHaveValue('4096');

    // Navigate via the link to unified global defaults (#/settings/computers), disable egress and raise CPUs to 4.
    await resources.getByTestId('assistant-global-defaults-link').click();
    await expect(page).toHaveURL(/#\/settings\/computers$/);
    const defaultsCard = page.locator('#settings-panel section').filter({ has: page.getByRole('heading', { name: '默认资源', exact: true }) });
    await defaultsCard.locator('select[name=cpus]').selectOption('4');
    const globalEgress = defaultsCard.getByRole('checkbox', { name: /默认允许访问外网/ });
    await expect(globalEgress).toBeChecked();
    await globalEgress.uncheck();
    await defaultsCard.getByRole('button', { name: '保存', exact: true }).click();
    await expect(defaultsCard).toContainText('已保存');

    // Return to assistant computers: inherited baseline reflects 4 CPUs and no egress immediately.
    await page.goto(h.admin + '/#/settings/assistant-computers');
    await expect(inherited).toContainText('4 核 CPU · 16 GB 内存 · 1024 进程');
    await expect(inherited).toContainText('无外网');

    // Re-enable global egress and verify 390px layout + short viewport save button visibility.
    await resources.getByTestId('assistant-global-defaults-link').click();
    await globalEgress.check();
    await defaultsCard.getByRole('button', { name: '保存', exact: true }).click();
    await expect(defaultsCard).toContainText('已保存');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(h.admin + '/#/settings/assistant-computers');
    await resources.scrollIntoViewIfNeeded();
    await expect(resources).toBeVisible();
    await expect(inherited).toContainText('可访问外网（独立隔离网络）');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // On a short mobile viewport, scrolling the save button into view keeps it clear of any fixed bottom bar.
    await page.setViewportSize({ width: 390, height: 640 });
    const saveButton = resources.getByRole('button', { name: '保存', exact: true });
    await saveButton.scrollIntoViewIfNeeded();
    const box = await saveButton.boundingBox();
    expect(box).not.toBeNull();
    const hitSave = await saveButton.evaluate((el, point) => {
      const top = document.elementFromPoint(point.x, point.y);
      return !!top && (top === el || el.contains(top));
    }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    expect(hitSave).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await h.stop();
    rmSync(h.directory, { recursive: true, force: true });
    for (const fn of cleanups.reverse()) await fn();
  }
});

test.describe('computer-defaults', () => {
  const mib = 1024 * 1024;
  test('全局设置修改虚拟电脑默认资源，空闲电脑按新值重建；项目留空的资源跟随默认', async ({ page }) => {
    // The real manager project logic over a Docker stand-in with an 8-CPU, 32 GiB host.
    const directory = mkdtempSync(join(tmpdir(), 'computer-defaults-')), docker = new FakeDocker();
    docker.info = { NCPU: 8, MemTotal: 32768 * mib };
    const teardown = [], db = await managerDatabase({ after: step => teardown.push(step) });
    const projects = new Projects({ db, data: directory, docker, deployment: 'fixture', image: 'approved' });
    db.beforeClose(() => projects.trajectories.settle());
    const route = async (method, path, input) => {
      if (path === '/v1/defaults') return method === 'PUT' ? projects.setDefaults(input) : projects.defaultsView();
      const [, repo, action] = /^\/v1\/projects\/(\d+)(?:\/(\w+))?$/.exec(path);
      if (action === 'parallel') return projects.parallelism(repo, input.tasks);
      if (action === 'stats') return { running: false };
      if (method === 'GET' && !action) return projects.describe(repo);
      if (method === 'PUT') return projects.register(repo);
      return projects.operate(repo, action, input);
    };
    const manager = { call: (method, path, input) => route(method, path, input).catch(error => error instanceof ManagerError ? fail(error.status, error.message) : Promise.reject(error)) };
    const host = () => docker.containers.get(projects.names('101', 1).container)?.HostConfig;
    const h = await harness(undefined, manager), errors = []; page.on('pageerror', e => errors.push(e.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
      await new RuleService(h.store).cache('101', 'a'.repeat(40), {});
      for (let i = 0; i < 2; i++) await h.projects.reconcile();
      await page.goto(h.admin + '/#/settings/work-computers'); await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password); await page.getByRole('button', { name: '登录', exact: true }).click();
      const panel = page.locator('#settings-panel'), defaults = panel.locator('section').filter({ has: page.getByRole('heading', { name: '默认资源', exact: true }) });
      await expect(defaults).toContainText('8 CPU · 32 GB 内存'); await expect(defaults).toContainText('1 台，共分配 2 CPU · 16 GB 内存');
      // Common sizes inside the bounds, none above the host's 8 CPUs; the built-in value is marked.
      const cpu = defaults.locator('select[name=cpus]');
      await expect(cpu.locator('option')).toHaveText(['0.5 核', '1 核', '2 核（内置默认）', '4 核', '6 核', '8 核']);
      await expect(cpu).toHaveValue('2');
      await cpu.selectOption('4'); await defaults.locator('select[name=memory_mb]').selectOption('8192');
      await defaults.getByRole('button', { name: '保存', exact: true }).click();
      await expect(defaults).toContainText('已保存：新建的虚拟电脑立即使用，已有的在空闲时重建');
      expect(await projects.resourceDefaults()).toEqual({ cpus: 4, memory_mb: 8192, pids: 1024, tmp_mb: 4096 });
      // Docker exposes the replacement before the manager commits its applied resources.
      await expect.poll(async () => {
        const config = host();
        return [config?.NanoCpus, config?.Memory, (await projects.describe('101')).computer.resources_pending];
      }).toEqual([4e9, 8192 * mib, false]);

      // The manager can apply the defaults before the control plane finishes the refresh and accepts another operation.
      await expect.poll(async () => (await admin('/api/environments/101')).value.environment.operation_pending).toBe(false);

      // The project resource override form leaves resources that follow the default empty; a value of its own stays when the default changes.
      await page.goto(h.admin + '/#/projects/101/machine');
      const form = page.locator('.project-form').filter({ has: page.getByLabel('CPU（核）', { exact: true }) }), cores = form.getByLabel('CPU（核）', { exact: true });
      await expect(cores).toHaveValue(''); await expect(cores).toHaveAttribute('placeholder', '留空使用全局默认（4）');
      await cores.fill('3'); await consoleSave(page).click();
      await expect(page.locator('#project-page')).toContainText('已保存，虚拟电脑已按新配置重建');
      await expect.poll(async () => [(await projects.own('101')).cpus, host()?.NanoCpus]).toEqual([3, 3e9]);
      await expect(cores).toHaveValue('3');
      await cores.fill(''); await consoleSave(page).click();
      await expect(page.locator('#project-page')).toContainText('已保存，虚拟电脑已按新配置重建');
      await expect.poll(async () => [(await projects.own('101')).cpus, host()?.NanoCpus]).toEqual([undefined, 4e9]);

      await page.setViewportSize({ width: 390, height: 844 }); await page.goto(h.admin + '/#/settings/work-computers'); await expect(defaults).toContainText('8 CPU');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    } finally { await h.stop(); for (const step of teardown) await step(); rmSync(h.directory, { recursive: true, force: true }); rmSync(directory, { recursive: true, force: true }); }
  });
});
