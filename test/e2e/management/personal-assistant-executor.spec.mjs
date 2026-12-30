import { test, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { managementFixture } from '../../fixtures/management-fixture.mjs';

// The personal local harness (#56) as its user sees it: the console pairs a device and routes web assistant turns to
// it; the conversation shows the device's streamed answer, and when the device is gone the failure says what to
// start — with the settings page one link away. The device side of the protocol is driven from the test itself (the
// companion process is its only other client); what these tests hold is the browser story around it.

async function pairedDevice(f) {
  const created = await f.admin('/api/personal-assistant/devices', 'POST', { label: '工作电脑', harness: 'codex' });
  const response = await fetch(f.h.admin + '/personal-executors/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairing_token: created.value.pairing_token, harness: 'codex', cli_version: 'codex-cli 0.0.0-test', protocol_version: 1 }),
  });
  const value = await response.json();
  const hello = await fetch(f.h.admin + '/personal-executors/hello', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${value.token}` },
    body: JSON.stringify({ cli_version: 'codex-cli 0.0.0-test', protocol_version: 1 }),
  });
  return { id: created.value.device.id, token: value.token, epoch: (await hello.json()).epoch };
}

// The device side, in pieces the test can observe between: claim, then each numbered event.
async function claimTurn(f, device) {
  const poll = await (await fetch(f.h.admin + '/personal-executors/turns?epoch=' + device.epoch, { headers: { Authorization: `Bearer ${device.token}` } })).json();
  return poll.turn;
}
async function deviceEvent(f, device, turn, seq, type, fields = {}) {
  const response = await fetch(f.h.admin + `/personal-executors/turns/${turn.id}/events`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${device.token}` },
    body: JSON.stringify({ epoch: device.epoch, lease_token: turn.lease_token, seq, type, ...fields }),
  });
  assert(response.ok);
}

test('pairing, routing and answers in the console: the device runs the turn, the page shows whose engine it is', async ({ page }) => {
  test.setTimeout(120_000);
  const f = await managementFixture();
  try {
    const device = await pairedDevice(f);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.h.admin + '/#/identity/assistant');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();

    // The settings page: mode choice, the device with its state, and the pairing command shown exactly once.
    const panel = page.locator('#identity-panel');
    await expect(panel.getByRole('heading', { name: '个人本机执行器' })).toBeVisible({ timeout: 10_000 });
    // The console header carries the page's own title from the identity title map (F10), not the generic 身份与权限.
    await expect(page.locator('#page-title')).toHaveText('个人本机执行器');
    await expect(panel.getByText('执行方式')).toBeVisible();
    await expect(panel.getByText('工作电脑 · Codex CLI', { exact: true })).toBeVisible();
    await expect(panel.getByText('在线', { exact: true })).toBeVisible();
    await expect(panel.getByRole('button', { name: '新增设备' })).toBeVisible();
    // The harness is chosen, not guessed: a Claude Code user picks it here and the pairing command carries it (F4).
    await expect(panel.getByLabel('新增设备的本机 CLI')).toHaveValue('codex');
    await expect(panel.getByLabel('新增设备的本机 CLI')).toContainText('Claude Code CLI');

    // A phone keeps the whole description: it states that an offline executor fails instead of quietly falling back,
    // and the phone layout clamps identity notes to four lines unless the page opts out.
    await page.setViewportSize({ width: 390, height: 844 });
    const intro = panel.locator('.personal-executor-intro');
    await expect(intro).toContainText('不会悄悄回退到平台模型');
    await expect(intro).toBeInViewport();
    expect(await intro.evaluate(node => node.scrollHeight <= node.clientHeight + 1)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });

    // The preference is saved from the page: the radio pair and the device select drive one PUT.
    await panel.getByLabel('个人本机执行器').check();
    await panel.getByRole('button', { name: '保存偏好' }).click();
    await expect(panel.getByText('偏好已保存，Web 控制台的新消息将按此路由。')).toBeVisible({ timeout: 10_000 });
    const saved = await f.admin('/api/personal-assistant');
    expect(saved.value.preference).toMatchObject({ mode: 'personal_executor', executor_id: device.id });

    // The conversation header says whose engine answers, and links to the page that changes it.
    await page.goto(f.h.admin + '/#/management');
    const note = page.locator('.management-executor-note');
    await expect(note).toContainText('执行方式：个人本机执行器', { timeout: 10_000 });
    await expect(note).toContainText('在线');
    await expect(note.getByRole('link', { name: '设置' })).toHaveAttribute('href', '#/identity/assistant');

    // The turn: the device streams and answers; the page shows the stream and the answer from the device's own CLI.
    const message = page.getByLabel('管理消息', { exact: true });
    await expect(message).toBeVisible({ timeout: 10_000 });
    await message.fill('任务现在什么状态？');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const turn = await claimTurn(f, device);
    await deviceEvent(f, device, turn, 1, 'started');
    await deviceEvent(f, device, turn, 2, 'text', { delta: '正在读取任务状态' });
    const feed = page.getByRole('log', { name: '管理会话记录' });
    // The stream shows live, then the answer replaces it as the turn completes.
    await expect(feed).toContainText('正在读取任务状态', { timeout: 10_000 });
    await deviceEvent(f, device, turn, 3, 'completed', { text: '任务在等待项目电脑就绪。' });
    await expect(feed).toContainText('任务在等待项目电脑就绪。');
    // Durable: a reload renders the same answer from the stored events.
    await page.reload();
    await expect(feed).toContainText('任务在等待项目电脑就绪。', { timeout: 10_000 });
    expect(f.requests.length).toBe(0);
  } finally { await f.close(); }
});

test('an offline device fails the turn with words that name the fix and the settings page', async ({ page }) => {
  test.setTimeout(120_000);
  const f = await managementFixture();
  try {
    const device = await pairedDevice(f);
    await f.admin('/api/personal-assistant/preference', 'PUT', { mode: 'personal_executor', executor_id: device.id, revision: 1 });
    // The companion stopped: the device has not been seen for longer than the offline threshold.
    await f.h.store.pg.sql`UPDATE personal_executors SET last_seen_at=now()-interval '90 seconds' WHERE id=${device.id}`;

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.h.admin + '/#/management');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const message = page.getByLabel('管理消息', { exact: true });
    await expect(message).toBeVisible({ timeout: 10_000 });
    const note = page.locator('.management-executor-note');
    await expect(note).toContainText('离线', { timeout: 10_000 });

    await message.fill('再检查一次');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    // The failure is stated in the conversation, names the fix, and links to the page that changes the routing.
    const feed = page.getByRole('log', { name: '管理会话记录' });
    await expect(feed).toContainText('个人本机执行器不在线', { timeout: 10_000 });
    const fix = feed.getByRole('link', { name: '设置' });
    await expect(fix).toHaveAttribute('href', '#/identity/assistant');
    // A phone reads the same two facts without opening the session drawer: the executor is offline, and why the
    // message failed.
    await page.setViewportSize({ width: 390, height: 844 });
    const inlineNote = page.locator('.management-executor-inline');
    await expect(inlineNote).toContainText('离线');
    await expect(inlineNote).toBeInViewport();
    await expect(feed.locator('.management-run-notice', { hasText: '个人本机执行器不在线' })).toBeInViewport();
    await page.setViewportSize({ width: 1440, height: 900 });
    await fix.click();
    await expect(page.locator('#identity-panel').getByRole('heading', { name: '个人本机执行器' })).toBeVisible({ timeout: 10_000 });
    // The platform model was never asked: no fallback happened anywhere the user could not see.
    expect(f.requests.length).toBe(0);
  } finally { await f.close(); }
});
