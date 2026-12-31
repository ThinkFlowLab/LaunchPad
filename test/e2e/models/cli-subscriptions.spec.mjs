import { test, expect } from '@playwright/test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { useSetupSession } from '../helpers/setup-session.mjs';
import { consoleSave } from '../helpers/console-save.mjs';
import { goRolePage } from '../helpers/open-role-advanced.mjs';
import { CliSubscriptionService } from '../../../dist/subscriptions/service.js';
import { antigravityAccess } from '../../../dist/subscriptions/gateway.js';
import { TaskEngine } from '../../../dist/agent/engine.js';

/**
 * Fake `agy` binary emitting real Antigravity CLI 1.6.7 output formats:
 * - `usage --json`: `{ status: "SUCCESS", usage: { input_tokens: 0, ... }, command: { name: "usage", data: { groups: [...], credits: {...} } } }`
 * - `models`: `<id>\t<Display Name>`
 * - `acp`: JSON-RPC `initialize`, `session/new`, `session/set_config_option(model)` returning real `configOptions`
 */
function createE2eFakeAgy(dir) {
  const scriptPath = join(dir, 'fake-agy-e2e.mjs');
  const binPath = join(dir, 'agy');
  writeFileSync(scriptPath, `
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const home = process.env.HOME;
const tokenFile = join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');

if (args.includes('login')) {
  process.stdout.write('Open in browser: https://accounts.google.com/o/oauth2/v2/auth?client_id=e2e&state=abc\\n');
  const rl = createInterface({ input: process.stdin });
  rl.once('line', line => {
    rl.close();
    const code = line.trim();
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
    writeFileSync(tokenFile, JSON.stringify({
      token: {
        access_token: 'ya29.e2e-sealed-secret-access',
        token_type: 'Bearer',
        refresh_token: '1//e2e-sealed-secret-refresh',
        expiry: new Date(Date.now() + 3600_000).toISOString(),
      },
      auth_method: 'consumer',
      id_token_email: code.includes('second') ? 'backup@example.com' : 'primary@example.com',
      user_tier: 'Google AI Ultra',
    }, null, 2), { mode: 0o600 });
    chmodSync(tokenFile, 0o600);
    process.exit(0);
  });
} else if (args.includes('usage')) {
  const inTwoHours = new Date(Date.now() + 2 * 3600_000 + 15 * 60_000).toISOString();
  const inFiveDays = new Date(Date.now() + 5 * 24 * 3600_000).toISOString();
  process.stdout.write(JSON.stringify({
    status: 'SUCCESS',
    response: 'Quota summary',
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    command: {
      name: 'usage',
      data: {
        plan: 'Google AI Ultra',
        groups: [
          {
            name: 'Gemini 3.1 Pro',
            description: 'Pro reasoning models',
            buckets: [
              { id: 'g1-5h', name: '5 Hour Limit', window: '5h', remaining_fraction: 0.84, reset_time: inTwoHours },
              { id: 'g1-wk', name: 'Weekly Limit', window: 'weekly', remaining_fraction: 0.91, reset_time: inFiveDays },
            ],
          },
          {
            name: 'Claude / GPT',
            description: 'Third-party partner models',
            buckets: [
              { id: 'g2-5h', name: '5 Hour Limit', window: '5h', remaining_fraction: 0.35, reset_time: inTwoHours },
              { id: 'g2-wk', name: 'Weekly Limit', window: 'weekly', remaining_fraction: 0.72, reset_time: inFiveDays },
            ],
          },
          {
            name: 'Gemini 3 Flash',
            description: 'Fast models',
            buckets: [
              { id: 'g3-5h', name: '5 Hour Limit', window: '5h', remaining_fraction: 0.98, reset_time: inTwoHours },
              { id: 'g3-wk', name: 'Weekly Limit', window: 'weekly', remaining_fraction: 0.96, reset_time: inFiveDays },
            ],
          },
        ],
        credits: { balance: 2000, total_remaining: 1850, unit: 'credits', overage_enabled: false },
      },
    },
  }) + '\\n');
  process.exit(0);
} else if (args.includes('models')) {
  process.stdout.write([
    'gemini-3.1-pro\\tGemini 3.1 Pro',
    'gemini-3.1-pro-high\\tGemini 3.1 Pro (High)',
    'gemini-3-flash\\tGemini 3 Flash',
  ].join('\\n') + '\\n');
  process.exit(0);
} else if (args[0] === 'acp') {
  const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
  const modelOptions = [
    { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
    { value: 'gemini-3.1-pro-high', name: 'Gemini 3.1 Pro (High)' },
    { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
  ];
  const configForModel = modelId => {
    const opts = [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: modelId, options: modelOptions }];
    if (modelId === 'gemini-3.1-pro') {
      opts.push({
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra High' },
        ],
      });
    }
    return opts;
  };
  const rl = createInterface({ input: process.stdin });
  rl.on('line', line => {
    if (!line.trim()) return;
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') {
      send({ id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.6.7' }, agentCapabilities: { sessionCapabilities: { close: {} } } } });
    } else if (method === 'session/new') {
      send({ id, result: { sessionId: 'e2e-probe', configOptions: configForModel('gemini-3.1-pro') } });
    } else if (method === 'session/set_config_option' && params?.configId === 'model') {
      send({ id, result: { configOptions: configForModel(params.value) } });
    } else if (method === 'session/close') {
      send({ id, result: {} });
      process.exit(0);
    }
  });
}
`, { mode: 0o700 });
  writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

test('CLI 订阅账号池无头登录、额度与重置时间展示，以及角色编辑器绑定 Antigravity CLI 在三端视口正常渲染', async ({ page }) => {
  const workDir = mkdtempSync(join(tmpdir(), 'e2e-cli-sub-'));
  const toolsDir = join(workDir, 'tools');
  const agyBin = createE2eFakeAgy(workDir);
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  mkdirSync(join(toolsDir, 'antigravity_cli', '1.6.7', 'bin'), { recursive: true });
  writeFileSync(join(toolsDir, 'antigravity_cli', '1.6.7', 'bin', 'agy'), `#!/bin/sh\nexec "${agyBin}" "$@"\n`, { mode: 0o755 });
  chmodSync(join(toolsDir, 'antigravity_cli', '1.6.7', 'bin', 'agy'), 0o755);
  writeFileSync(join(toolsDir, 'antigravity_cli', '1.6.7', 'manifest.json'), JSON.stringify({
    schema: 'bot.agent-tools/1',
    cli: 'antigravity_cli',
    version: '1.6.7',
    arch,
    installed_at: '2026-12-31T00:00:00Z',
    container_executable: '/opt/agent-tools/antigravity_cli/1.6.7/bin/agy',
    container_node_executable: null,
    node_version: null,
    artifacts: [{ role: 'static_binary', source_url: 'https://example.invalid/agy.tar.gz', sha256: 'b'.repeat(64), bytes: 64 }],
  }));

  const prevToolsEnv = process.env.BOT_AGENT_TOOLS_DIR;
  process.env.BOT_AGENT_TOOLS_DIR = toolsDir;
  const h = await harness(undefined, undefined, store => ({
    engine: new TaskEngine(store, { call: async () => null }),
    cliSubscriptions: new CliSubscriptionService({
      store,
      toolsRoot: toolsDir,
      resolveBinary: cli => (cli === 'antigravity_cli' ? agyBin : null),
      onAccountDisabledOrDeleted: accountId => { void antigravityAccess.revokeAccount(accountId); },
    }),
  }));
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    const { admin } = await setup(h);
    const bot = await account(admin);
    await repository(admin, bot.id, '101');
    await useSetupSession(page, admin);

    // 1. Navigate to System Settings -> Shared Models -> CLI Subscriptions subtab
    await page.goto(h.admin + '/#/settings/models');
    await expect(page.getByTestId('settings-tab-models-api')).toHaveAttribute('aria-current', 'page');
    await page.getByTestId('settings-tab-models-subscriptions').click();
    await expect(page).toHaveURL(/#\/settings\/models\?tab=subscriptions$/);
    await expect(page.getByTestId('cli-subscriptions-page')).toBeVisible();
    await expect(page.getByTestId('cli-sub-empty')).toBeVisible();

    // 2. Complete headless OAuth login via dialog
    await page.getByTestId('cli-sub-add-btn').click();
    const dialog = page.locator('#cli-sub-login-dialog');
    await expect(dialog).toBeVisible();
    await dialog.locator('input[name="label"]').fill('团队主力订阅');
    await dialog.getByTestId('cli-sub-start-login-btn').click();
    await expect(dialog.locator('input[name="auth_url"]')).toHaveValue(/https:\/\/accounts\.google\.com\//);
    await dialog.locator('textarea[name="code"]').fill('http://localhost:8080/callback?code=primary-ok');
    await dialog.getByTestId('cli-sub-complete-login-btn').click();
    await expect(dialog).toHaveCount(0);

    // Verify account card, 5h & weekly quota bars, reset times, credits, and zero leaked secrets
    const card = page.getByTestId('cli-sub-card').first();
    await expect(card).toBeVisible();
    await expect(card).toContainText('团队主力订阅');
    await expect(card).toContainText('primary@example.com');
    await expect(card).toContainText('Google AI Ultra');
    await expect(card).toContainText('Gemini 3.1 Pro');
    await expect(card).toContainText('84%');
    await expect(card).toContainText('91%');
    await expect(card).toContainText('后重置');
    await expect(card).toContainText('1850');
    expect(await page.content()).not.toContain('ya29.e2e-sealed-secret-access');
    expect(await page.content()).not.toContain('1//e2e-sealed-secret-refresh');

    // Verify rename & responsive layout across desktop, laptop, and phone viewports
    await card.locator('button[data-action="rename"]').click();
    await card.locator('input[name="rename_label"]').fill('研发主力订阅');
    await card.locator('.cli-sub-rename-form button[type="submit"]').click();
    await expect(card).toContainText('研发主力订阅');

    for (const [width, height] of [[1920, 1080], [1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await expect(card).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }

    // 3. Switch to Role Editor, select Antigravity CLI, inspect compact quota & choose model/effort, save & reload
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(h.admin + '/#/projects/101/roles');
    await expect(page.getByTestId('backend-availability-card')).toContainText('Antigravity CLI');
    await expect(page.getByTestId('backend-availability-card')).toContainText('1 个可用 CLI 订阅账号');

    await goRolePage(page, { role: 'dev' });
    await page.getByRole('combobox', { name: 'dev Agent 后端', exact: true }).selectOption('antigravity_cli');
    await expect(page.getByTestId('backend-runtime-status')).toContainText('可用');
    await expect(page.getByTestId('role-antigravity-config')).toBeVisible();
    await expect(page.getByTestId('role-sub-quota-card')).toContainText('研发主力订阅');
    await expect(page.getByTestId('role-sub-quota-card')).toContainText('84%');

    const accountId = await page.getByTestId('role-sub-account-select').locator('option').nth(1).getAttribute('value');
    await page.getByTestId('role-sub-account-select').selectOption(accountId);

    // Selecting a model that does NOT expose `thought_level` in ACP disables the effort picker instead of offering 6 fake options.
    await page.getByTestId('role-sub-model-select').selectOption('gemini-3.1-pro-high');
    await expect(page.getByTestId('role-sub-effort-select')).toBeDisabled();
    expect(await page.getByTestId('role-sub-effort-select').locator('option').count()).toBe(1);

    // Selecting `gemini-3.1-pro` exposes ONLY the exact ACP-reported effort levels (`low`, `medium`, `high`, `xhigh`).
    await page.getByTestId('role-sub-model-select').selectOption('gemini-3.1-pro');
    await expect(page.getByTestId('role-sub-effort-select')).toBeEnabled();
    const effortValues = await page.getByTestId('role-sub-effort-select').locator('option').evaluateAll(opts => opts.map(o => o.value));
    expect(effortValues).toEqual(['', 'low', 'medium', 'high', 'xhigh']);
    await page.getByTestId('role-sub-effort-select').selectOption('xhigh');

    const [saveRes] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/repositories/101/roles') && r.request().method() === 'PUT'),
      consoleSave(page).click(),
    ]);
    expect(saveRes.status()).toBe(200);
    await expect(page.locator('#project-page .flash')).toContainText('角色配置已保存');

    // Reload and verify persisted selection + three-viewport fit
    await page.reload();
    await expect(page.getByRole('combobox', { name: 'dev Agent 后端', exact: true })).toHaveValue('antigravity_cli');
    await expect(page.getByTestId('role-sub-account-select')).toHaveValue(accountId);
    await expect(page.getByTestId('role-sub-model-select')).toHaveValue('gemini-3.1-pro');
    await expect(page.getByTestId('role-sub-effort-select')).toHaveValue('xhigh');

    for (const [width, height] of [[1920, 1080], [1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await expect(page.getByTestId('role-antigravity-config')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }

    // 4. Disable and delete account cleanly from Settings
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(h.admin + '/#/settings/models?tab=subscriptions');
    const card2 = page.getByTestId('cli-sub-card').first();
    await card2.locator('button[data-action="toggle"]').click();
    await page.locator('.confirm-dialog button[type="submit"]').click();
    await expect(card2).toContainText('已停用');
    await card2.locator('button[data-action="delete"]').click();
    await page.locator('.confirm-dialog button[type="submit"]').click();
    await expect(page.getByTestId('cli-sub-empty')).toBeVisible();

    expect(errors).toEqual([]);
  } finally {
    if (prevToolsEnv === undefined) delete process.env.BOT_AGENT_TOOLS_DIR;
    else process.env.BOT_AGENT_TOOLS_DIR = prevToolsEnv;
    await h.stop();
    rmSync(workDir, { recursive: true, force: true });
  }
});
