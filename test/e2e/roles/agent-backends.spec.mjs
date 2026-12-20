import { test as base, expect } from '@playwright/test';
import { useSetupSession } from '../helpers/setup-session.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { openRoleAdvanced, goRolePage } from '../helpers/open-role-advanced.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { workswarmLaunch, workswarmRelease } from '../../../runner/acp-products.mjs';
import { consoleSave, confirmDiscard } from '../helpers/console-save.mjs';
import { registerRoleHarness, harnesses } from '../../../dist/roles/harness.js';
import { seed, seedRoleHead } from '../../fixtures/store.mjs';

const test = base.extend({
  toolsDir: async ({}, use) => {
    const previous = process.env.BOT_AGENT_TOOLS_DIR;
    const dir = mkdtempSync(join(tmpdir(), 'e2e-agent-tools-'));
    process.env.BOT_AGENT_TOOLS_DIR = dir;
    try {
      await use(dir);
    } finally {
      if (previous === undefined) delete process.env.BOT_AGENT_TOOLS_DIR;
      else process.env.BOT_AGENT_TOOLS_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  },
});

test('角色按能力选择 Agent 后端，展示外部后端的就绪状态与模型来源', async ({ page, toolsDir }) => {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  mkdirSync(join(toolsDir, 'codex', '0.166.0', 'bin'), { recursive: true });
  writeFileSync(join(toolsDir, 'codex', '0.166.0', 'bin', 'codex'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(toolsDir, 'codex', '0.166.0', 'bin', 'codex'), 0o755);
  writeFileSync(join(toolsDir, 'codex', '0.166.0', 'manifest.json'), JSON.stringify({
    schema: 'bot.agent-tools/1',
    cli: 'codex',
    version: '0.166.0',
    arch,
    installed_at: '2026-11-15T00:00:00Z',
    container_executable: '/opt/agent-tools/codex/0.166.0/bin/codex',
    container_node_executable: null,
    node_version: null,
    artifacts: [{ role: 'static_binary', source_url: 'https://example.invalid/codex.tar.gz', sha256: 'a'.repeat(64), bytes: 32 }],
  }));
  const upstream = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if ((req.url || '').includes('/responses')) {
      res.end(JSON.stringify({ id: 'resp_1', object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'pong' }] }], usage: { input_tokens: 1, output_tokens: 1 } }));
      return;
    }
    if ((req.url || '').includes('/messages')) {
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
      return;
    }
    res.end(JSON.stringify({ id: 'cmpl-1', choices: [{ message: { role: 'assistant', content: 'pong' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');

  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }), maxBodyBytes: 1024 * 1024 })), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let readerContext;
  try {
    const { admin } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    const port = upstream.address().port;
    const model = await admin('/api/models', 'POST', { repository_id: '101', model_name: 'Fixture', api_url: `http://127.0.0.1:${port}/v1`, api_key: testPassword() });
    const responsesModel = await admin('/api/models', 'POST', { repository_id: '101', provider_name: 'Responses', model_name: 'Fixture-Responses', api_url: `http://127.0.0.1:${port}/v1/responses`, api_key: testPassword() });
    const anthropicModel = await admin('/api/models', 'POST', { repository_id: '101', provider_name: 'Anthropic', model_name: 'Fixture-Claude', api_url: `http://127.0.0.1:${port}/v1/messages`, api_key: testPassword() });
    await admin('/api/repositories/101/policy', 'PATCH', { model_id: model.value.model.id });
    await useSetupSession(page, admin);
    // Load the signed-out reader's login page alongside the admin console. Only sign in after the probe.
    readerContext = await page.context().browser().newContext({ viewport: { width: 1440, height: 1000 } });
    const readerPage = await readerContext.newPage();
    readerPage.on('pageerror', error => errors.push(error.message));
    await Promise.all([
      page.goto(h.admin + '/#/projects/101/roles'),
      readerPage.goto(h.admin + '/#/projects/101/roles/reviewer'),
    ]);
    await openRoleAdvanced(page);
    await expect(page.getByTestId('backend-availability-card')).toBeVisible();
    await expect(page.getByTestId('backend-availability-card')).toContainText('Claude Code');
    await expect(page.getByTestId('backend-availability-card')).toContainText('Codex');
    for (const role of ['manager', 'test', 'ux', 'qa']) {
      await goRolePage(page, { role });
      await checkBackendChoice(page, role);
    }
    await checkCurrentBackends({ page, readerPage, h, admin, responsesModel, anthropicModel });
    expect(errors).toEqual([]);
  } finally {
    await readerContext?.close();
    await h.stop();
    await new Promise(r => { upstream.close(r); upstream.closeAllConnections(); });
  }
});

const fixedPi = page => page.getByTestId('role-form').getByText('Agent 后端：Pi（这个角色固定使用 Pi，不能切换）', { exact: true });

async function checkBackendChoice(page, role) {
  const picker = page.getByTestId('role-form').getByRole('combobox', { name: `${role} Agent 后端`, exact: true });
  if (['manager', 'qa'].includes(role)) {
    await expect(fixedPi(page)).toBeVisible();
    await expect(picker).toHaveCount(0);
    return;
  }
  await expect(fixedPi(page)).toHaveCount(0);
  await expect(picker).toHaveValue('pi');
  const options = await picker.locator('option').evaluateAll(items => items.map(o => ({ value: o.value, disabled: o.disabled })));
  expect(options.map(o => o.value)).toEqual(['pi', 'claude_code', 'codex', 'icode', 'workswarm']);
  for (const backend of ['pi', 'claude_code', 'codex']) expect(options.find(o => o.value === backend).disabled).toBe(false);
}

// Discard the WorkSwarm selection to read an imported V2 head in the existing developer form.
// The model probe and its two sessions use a separate store, so this cannot overwrite their data.
async function checkLegacyMigration(page, h, admin) {
  // Start from a persisted V2 definition without the attribution marker.
  const path = '/api/repositories/101/roles';
  expect((await admin(path, 'PUT', { expected_revision: 0, enabled: true, roles: [] })).status).toBe(200);
  const [head] = await h.store.pg.sql`SELECT config FROM role_config_heads WHERE repository_id='101'`;
  const old = JSON.parse(head.config);
  const dev = old.roles.find(r => r.role_id === 'dev');
  delete dev.entry_harness_source; dev.harness_ref = { id: 'codex', version: '1' };
  await seedRoleHead(h.store, '101', old);
  await confirmDiscard(page);
  const warning = page.getByText('检视与 Actions 的开发执行器仍为 Pi，直到该角色的后端选择发生变更', { exact: true });
  await expect(warning).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'dev Agent 后端', exact: true })).toHaveValue('codex');
  // No-op save is not offered: the bar only shows「保存」when the draft differs from the server (#567).
  await expect(consoleSave(page)).toBeHidden();
  await expect(warning).toBeVisible();
  expect((await admin(path)).value.configuration.roles.find(r => r.role_id === 'dev').entry_harness_source).toBeUndefined();
  await page.getByRole('combobox', { name: 'dev Agent 后端', exact: true }).selectOption('claude_code');
  const [save] = await Promise.all([
    page.waitForResponse(r => r.url() === h.admin + path && r.request().method() === 'PUT'),
    consoleSave(page).click(),
  ]);
  expect(save.status()).toBe(200);
  await expect(page.locator('#project-page .flash')).toContainText('角色配置已保存');
  await expect(warning).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('combobox', { name: 'dev Agent 后端', exact: true })).toHaveValue('claude_code');
  await expect(warning).toHaveCount(0);
  expect((await admin(path)).value.configuration.roles.find(r => r.role_id === 'dev').entry_harness_source).toBe('role');
}

async function checkWorkSwarm(page, toolsDir, admin) {
  // Configure the relay only after checking the product declaration without a model.
  // Both WorkSwarm and the Claude Code selection saved during migration accept Messages.
  const model = await admin('/api/models', 'POST', {
    repository_id: '101', model_name: 'Fixture-Claude', api_url: 'http://127.0.0.1:9/v1/messages', api_key: testPassword(),
  });
  expect(model.status).toBe(201);
  expect((await admin('/api/repositories/101/policy', 'PATCH', { model_id: model.value.model.id })).status).toBe(200);
  await confirmDiscard(page);
  const acpPicker = page.getByLabel('dev Agent 后端', { exact: true });
  await expect(acpPicker).toHaveValue('pi');
  await acpPicker.selectOption('workswarm');
  const swarmStatus = page.getByTestId('backend-runtime-status');
  await expect(swarmStatus).toContainText('WorkSwarm');
  await expect(swarmStatus).toContainText('0.2.9');
  await expect(swarmStatus).toContainText('未就绪');
  await expect(swarmStatus.getByRole('link', { name: '打开工具卷设置' })).toHaveCount(1);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(swarmStatus).toBeVisible();
  }
  const swarmRoot = join(toolsDir, 'acp', 'workswarm');
  const swarmVersion = join(swarmRoot, workswarmRelease.version);
  mkdirSync(join(swarmVersion, 'venv', 'bin'), { recursive: true });
  writeFileSync(join(swarmVersion, 'venv', 'bin', 'python'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(swarmVersion, 'manifest.json'), JSON.stringify({
    schema: 'bot.acp-product/1', id: 'workswarm', version: workswarmRelease.version,
    python: workswarmRelease.python, source: 'fixture', sourceSha256: workswarmRelease.sourceSha256,
    lockSha256: workswarmRelease.lockSha256, launch: workswarmLaunch,
  }));
  writeFileSync(join(swarmRoot, 'selected'), workswarmRelease.version + '\n');
  // Discarding the unsaved choice fetches the current tool status and resets the developer form.
  await confirmDiscard(page);
  await expect(acpPicker).toHaveValue('pi');
  await acpPicker.selectOption('workswarm');
  await expect(swarmStatus).toContainText('WorkSwarm 容器运行配置已就绪');
  await expect(swarmStatus).toContainText('0.2.9');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(swarmStatus).toBeVisible();
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
}

async function checkCurrentBackends({ page, readerPage, h, admin, responsesModel, anthropicModel }) {
  await goRolePage(page, { role: 'dev' });
  await checkBackendChoice(page, 'dev');
  await page.setViewportSize({ width: 1440, height: 900 });
  // Save both edits from the reviewer page so the refreshed form shows the model source.
  await page.getByRole('combobox', { name: 'dev Agent 后端', exact: true }).selectOption('claude_code');
  await page.getByRole('combobox', { name: 'dev 模型', exact: true }).selectOption(anthropicModel.value.model.id);
  await expect(page.getByTestId('backend-runtime-status')).toBeVisible();
  // #740 / #1260: a role page whose tool is unavailable is where a super administrator gets the way into the tool volume.
  await expect(page.getByTestId('backend-runtime-status')).toContainText('未就绪');
  const roleToolsLink = page.getByTestId('backend-runtime-status').getByRole('link', { name: '打开工具卷设置' });
  await expect(roleToolsLink).toBeVisible();
  await expect(roleToolsLink).toHaveAttribute('href', '#/settings/computers?tab=tools');
  await expect(page.getByTestId('backend-runtime-status')).toContainText('安装、升级或删除第三方 Agent 工具');
  await goRolePage(page, { role: 'reviewer' });
  await checkBackendChoice(page, 'reviewer');
  await page.getByRole('combobox', { name: 'reviewer Agent 后端', exact: true }).selectOption('codex');
  await expect(page.getByTestId('backend-runtime-status')).toBeVisible();
  const reviewerModelSource = page.getByRole('combobox', { name: 'reviewer 模型来源', exact: true });
  await expect(reviewerModelSource).toHaveValue('gateway');
  await reviewerModelSource.selectOption('local_config');
  await expect(page.getByTestId('local-config-notice')).toBeVisible();
  await expect(page.getByTestId('local-config-notice')).toContainText('模型由项目电脑内的配置决定');
  await expect(page.getByRole('combobox', { name: 'reviewer 模型', exact: true })).toBeDisabled();
  for (const [w, hgt] of [[1440, 1000], [390, 844]]) {
    await page.setViewportSize({ width: w, height: hgt });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(page.getByTestId('local-config-notice')).toBeVisible();
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  // Saving already reloads the project. Verify the fresh roles response against a separate
  // server read and wait for a clean form, so the unsaved selection cannot satisfy the checks.
  const saveReviewer = async () => {
    const path = '/api/repositories/101/roles';
    const [refresh] = await Promise.all([
      page.waitForResponse(r => r.url() === h.admin + path && r.request().method() === 'GET'),
      consoleSave(page).click(),
    ]);
    expect(refresh.status()).toBe(200);
    await expect(page.locator('#project-page .flash')).toContainText('角色配置已保存');
    const saved = (await admin(path)).value;
    expect((await refresh.json()).configuration).toEqual(saved.configuration);
    await expect(reviewerModelSource).toBeVisible();
    await expect(consoleSave(page)).toBeHidden();
    return saved;
  };
  const savedSub = await saveReviewer();
  expect(savedSub.configuration.roles.find(r => r.role_id === 'reviewer').harness_ref).toMatchObject({ id: 'codex', model_source: 'local_config' });
  await expect(reviewerModelSource).toHaveValue('local_config');
  await expect(page.getByTestId('local-config-notice')).toBeVisible();
  // Switch model_source from local_config back to gateway and verify explicit persistence (#705 M6 / #1260).
  await page.getByRole('combobox', { name: 'reviewer 模型来源', exact: true }).selectOption('gateway');
  await expect(page.getByTestId('local-config-notice')).toHaveCount(0);
  await page.getByRole('combobox', { name: 'reviewer 模型', exact: true }).selectOption(responsesModel.value.model.id);
  const saved = await saveReviewer();
  expect(saved.configuration.roles.find(r => r.role_id === 'manager').harness_ref.id).toBe('pi');
  expect(saved.configuration.roles.find(r => r.role_id === 'reviewer').harness_ref.id).toBe('codex');
  expect(saved.configuration.roles.find(r => r.role_id === 'reviewer').harness_ref.model_source).toBeUndefined();
  expect(saved.configuration.roles.find(r => r.role_id === 'dev').harness_ref.id).toBe('claude_code');
  expect(saved.configuration.roles.find(r => r.role_id === 'qa').harness_ref.id).toBe('pi');
  await expect(page.getByRole('combobox', { name: 'reviewer Agent 后端', exact: true })).toHaveValue('codex');
  await expect(reviewerModelSource).toHaveValue('gateway');
  await expect(page.getByTestId('local-config-notice')).toHaveCount(0);
  await expect(page.getByTestId('backend-runtime-status')).toContainText('连通性未探测');
  await expect(page.getByTestId('probe-role-model')).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByTestId('probe-role-model').evaluate(el => el.scrollIntoView({ block: 'center' }));

  const probeResp = page.waitForResponse(r => r.url().endsWith('/api/repositories/101/roles/probe-model') && r.request().method() === 'POST');
  await page.getByTestId('probe-role-model').click();
  expect((await probeResp).status()).toBe(201);
  await expect(page.getByTestId('backend-runtime-status')).toContainText('连通正常（HTTP 200）');

  // Both sessions read the same completed probe.
  const checkAdmin = async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('backend-runtime-status')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await page.setViewportSize({ width: 1440, height: 1000 });
    await goRolePage(page, { role: 'manager' });
    await expect(fixedPi(page)).toBeVisible();
    await goRolePage(page, { role: 'dev' });
    await expect(page.getByRole('combobox', { name: 'dev Agent 后端', exact: true })).toHaveValue('claude_code');
    await expect(page.getByTestId('backend-runtime-status')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('backend-runtime-status')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // #740 review: that entry actually opens the tool volume category, and coming back lands on the same role page.
    await page.getByTestId('backend-runtime-status').getByRole('link', { name: '打开工具卷设置' }).click();
    await expect(page).toHaveURL(/#\/settings\/computers\?tab=tools$/);
    await expect(page.getByRole('heading', { name: '工具卷', exact: true })).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId('backend-runtime-status')).toBeVisible();
    await goRolePage(page, { role: 'qa' });
    await expect(fixedPi(page)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await goRolePage(page);
    await expect(page.getByTestId('backend-availability-card')).toBeVisible();
    await expect(page.getByTestId('backend-availability-card')).toContainText('连通正常（HTTP 200）');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await expect(page.getByTestId('backend-availability-card')).toBeVisible();
  };
  const checkReader = async () => {
    // Read-only viewer (tasks.read without roles.edit) sees connectivity status without the probe mutation button.
    const readerPassword = testPassword();
    const createdReader = await admin('/api/users', 'POST', { username: 'role-reader', password: readerPassword, role: 'project_admin', repository_ids: ['101'] });
    expect(createdReader.status).toBe(201);
    await seed(h.store, "UPDATE scoped_grants SET capabilities='[\"tasks.read\"]' WHERE principal_id=(SELECT id FROM principals WHERE user_id=?)", createdReader.value.user.id);
    await readerPage.getByLabel('用户名', { exact: true }).fill('role-reader');
    await readerPage.getByLabel('密码', { exact: true }).fill(readerPassword);
    await readerPage.getByRole('button', { name: '登录', exact: true }).click();
    await expect(readerPage.getByTestId('backend-runtime-status')).toContainText('连通正常（HTTP 200）');
    await expect(readerPage.getByTestId('probe-role-model')).toHaveCount(0);
    await readerPage.setViewportSize({ width: 390, height: 844 });
    await expect(readerPage.getByTestId('backend-runtime-status')).toBeVisible();
    expect(await readerPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // #740: a project administrator cannot open the tool volume category, so the same role page names who can install.
    await readerPage.goto(h.admin + '/#/projects/101/roles/dev');
    await expect(readerPage.getByTestId('backend-runtime-status')).toContainText('请平台管理员在「系统设置 → 工作电脑与工具」中安装兼容版本。');
    await expect(readerPage.getByTestId('backend-runtime-status').getByRole('link', { name: '打开工具卷设置' })).toHaveCount(0);
  };
  await checkTogether(checkAdmin(), checkReader());
}

// A failed check must not tear down the server while a sibling is still using it.
async function checkTogether(...checks) {
  for (const result of await Promise.allSettled(checks)) {
    if (result.status === 'rejected') throw result.reason;
  }
}

test.describe('agent-backends-declared', () => {
  // #1192 review F1/F4: a driver registered by the product that ships it (environment `workspace` with task tools) must
  // read as a product-managed backend on a real page, at phone and desktop widths, and its role box must not offer the
  // tool-volume path — that volume installs Claude Code and Codex, not an ACP product.
  test('a product-declared backend reads as product-managed at 390 and 1440', async ({ page, toolsDir }) => {
    registerRoleHarness({
      id: 'declared_page_fixture', version: '1', session: 'external_session', events: 'acp_session_events',
      kinds: ['writer', 'observer', 'evaluator'], model_api: ['openai-chat-completions'], environment: 'workspace',
      runtime: { package: 'fixture-product', version: '1' },
      capabilities: { raw_evidence: 'task_tools', cancel: 'protocol_then_kill', isolation: 'none', version_binding: true,
        output_validation: true, fresh_context: true, recovery: ['rebuilt_from_task_records'] },
    }, () => async () => ({ summary: 'declared fixture, not a real driver' }));
    const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }), maxBodyBytes: 1024 * 1024 }));
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      await page.goto(h.admin + '/#/projects/101/roles');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await openRoleAdvanced(page);
      const card = page.getByTestId('backend-availability-card');
      await expect(card).toBeVisible();
      const row = card.locator('tr[data-backend=declared_page_fixture]');
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: 1000 });
        await expect(row).toContainText('由产品声明管理');
        await expect(row).toContainText('控制台尚未检查');
        await expect(row.locator('.status')).toHaveText('由产品管理');
        await expect(row).not.toContainText('未就绪');
        await expect(row).not.toContainText('请平台管理员');
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      }
      // Contrast the tool-managed ACP runtime with the product-managed driver on the same form.
      await goRolePage(page, { role: 'dev' });
      await page.getByTestId('role-form').getByRole('combobox', { name: 'dev Agent 后端', exact: true }).selectOption('declared_page_fixture');
      const box = page.getByTestId('backend-runtime-status');
      await expect(box).toBeVisible();
      await expect(box).toContainText('由产品管理');
      await expect(box).toContainText('由产品自身管理');
      await expect(box).toContainText('控制台尚未检查');
      // #1192 review F6: this fixture has no `externalModel`, so it resolves the project's model through the relay.
      await expect(box).toContainText('平台网关（按角色配置解析）');
      await expect(box).not.toContainText('工具卷');
      await expect(box.getByRole('link', { name: '打开工具卷设置' })).toHaveCount(0);
      await checkWorkSwarm(page, toolsDir, admin);
      await checkLegacyMigration(page, h, admin);
      expect(errors).toEqual([]);
    } finally {
      // The registry is process-wide: drop the fixture so a following spec file in the same worker still sees exactly the
      // built-in backends. The adapter entry is unused once the metadata is gone and no role selects this id.
      const registered = harnesses.findIndex(entry => entry.id === 'declared_page_fixture');
      if (registered >= 0) harnesses.splice(registered, 1);
      await h.stop();
    }
  });
});
