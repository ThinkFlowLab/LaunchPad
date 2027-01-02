import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { seed } from '../../fixtures/store.mjs';
import { channelFixture, boundGroup, until } from '../../fixtures/channel-fixture.mjs';
import { channelGet } from '../../../dist/channels/repo.js';
import { oldSql } from '../../../dist/db/old-sql.js';

async function login(page, f, username = 'administrator', password = f.password) {
  await page.goto(f.h.admin + '/#/projects/101/schedules');
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByTestId('automation-tab-schedules')).toHaveAttribute('aria-current', 'page');
}

async function environment() {
  let now = Date.parse('2026-12-21T00:00:00.000Z'), worker;
  const f = await channelFixture(undefined, {
    deliveryWeeklyReport: { clock: () => now },
    onDeliveryWeeklyReport: w => { worker = w; },
  });
  f.service.started = false; // ticks are driven manually below so queued outboxes cannot race a background delivery
  f.weekly = worker;
  f.setNow = value => { now = value; };
  await seed(f.h.store, "UPDATE policies SET enabled=1 WHERE repository_id='101'");
  const group = await boundGroup(f, ['101'], 'oc_group');
  const binding = (await f.h.store.pg.sql`SELECT id FROM channel_service_bindings WHERE chat_id=${group.id}`)[0];
  f.chatId = String(group.id);
  f.bindingId = String(binding.id);
  return f;
}

async function close(f) {
  await f.close();
  rmSync(f.h.directory, { recursive: true, force: true });
}

async function seedPrivatePr(f) {
  const now = Date.parse('2026-12-21T00:00:00.000Z');
  const ago = hours => new Date(now - hours * 3_600_000).toISOString();
  await oldSql(f.h.store.pg).run(
    `INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, title, state, is_draft, is_bot_pr, author_login,
       base_ref, head_ref, mergeable_state, created_at, ready_for_review_at, first_effective_feedback_at,
       first_approved_at, merged_at, review_rounds, formal_non_author_approved, ever_conflicted, conflict_count,
       additions, deletions, updated_at)
     VALUES('101', 10, 'TOP-SECRET-PR-TITLE', 'merged', 0, 0, 'top-secret-author', 'main', 'feat/secret', 'clean',
       ?, ?, ?, ?, ?, 1, 1, 1, 1, 10, 5, ?)`,
    ago(72), ago(66), ago(60), ago(48), ago(36), ago(36),
  );
  await oldSql(f.h.store.pg).run(
    'INSERT INTO pr_lifecycle_files(repository_id, pr_number, path) VALUES(?, ?, ?)',
    '101', 10, 'SECRET-PATH/private.ts',
  );
}

test('admin enables project delivery weekly report, simulated Monday 09:00 queues one sanitized Feishu outbox, and UI shows sent', async ({ page }) => {
  test.setTimeout(90000);
  const f = await environment(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await login(page, f);
    await page.getByRole('button', { name:'飞书通知', exact:true }).click();
    const panel = page.getByTestId('delivery-weekly-report-panel');
    await panel.getByRole('button', { name:'周报设置与记录' }).click();
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('delivery-weekly-report-target-status')).toContainText('尚未选择');
    const groupSelect = panel.getByTestId('delivery-weekly-report-group');
    await expect(groupSelect.locator('option')).toHaveCount(2);
    await groupSelect.selectOption({ index: 1 });
    await panel.getByTestId('delivery-weekly-report-enabled').check();
    await panel.getByTestId('delivery-weekly-report-save').click();
    await expect.poll(async () => (await f.h.store.pg.sql`SELECT enabled FROM delivery_weekly_report_settings WHERE repository_id='101'`)[0]?.enabled).toBe(1);
    await expect(panel.getByTestId('delivery-weekly-report-target-status')).toContainText('已启用');

    await seedPrivatePr(f);
    f.setNow(Date.parse('2026-12-21T01:00:05.000Z'));
    await f.weekly.tick();
    await expect.poll(async () => (await f.h.store.pg.sql`SELECT count(*)::int n FROM channel_outbox WHERE idempotency_key='delivery-weekly:101:2026-12-21'`)[0].n).toBe(1);
    const outbox = (await f.h.store.pg.sql`SELECT * FROM channel_outbox WHERE idempotency_key='delivery-weekly:101:2026-12-21'`)[0];
    expect(outbox.state).toBe('queued');
    await f.service.tick();
    await until(async () => (await channelGet(f.h.store, 'SELECT state FROM channel_outbox WHERE id=?', outbox.id))?.state === 'sent');
    const cards = f.wire.sent.filter(item => /交付效能周报/.test(JSON.stringify(item.content)));
    expect(cards.length).toBe(1);
    const content = JSON.stringify(cards[0].content);
    const repoName = (await f.h.store.pg.sql`SELECT full_name FROM repositories WHERE id='101'`)[0].full_name;
    expect(content).toContain(repoName);
    for (const secret of ['TOP-SECRET-PR-TITLE', 'top-secret-author', 'SECRET-PATH', 'private.ts']) expect(content).not.toContain(secret);
    await f.weekly.tick();
    await page.getByTestId('delivery-weekly-report-refresh').click();
    await panel.getByRole('button', { name:'周报设置与记录' }).click();
    const run = panel.getByTestId('delivery-weekly-report-run').first();
    await expect(run).toHaveAttribute('data-state', 'sent');
    await expect(run).toContainText('已发送');
    await expect(panel.locator('[data-testid="delivery-weekly-report-target-status"]')).not.toContainText('尚未选择');
    expect(errors).toEqual([]);
  } finally { await close(f); }
});

test('disabled binding shows blocked reason on send_now, and a tasks.read user does not see the panel', async ({ page, browser }) => {
  test.setTimeout(90000);
  const f = await environment();
  try {
    const view = (await f.admin('/api/management/query', 'POST', { operation: 'get_delivery_weekly_report', target: { project_id: '101' }, arguments: {} })).value;
    const saved = await f.admin('/api/management/commands', 'POST', {
      operation: 'delivery_weekly_report.update', target: { project_id: '101' },
      arguments: { revision: view.settings.revision, enabled: true, chat_id: f.chatId, binding_id: f.bindingId, weekday: 1, send_time: '09:00', timezone: 'Asia/Shanghai' },
      expected_revision: view.revision, idempotency_key: crypto.randomUUID(), source_conversation: 'fixture', source_message: 'fixture',
    });
    expect(saved.value.state).toBe('succeeded');
    await seed(f.h.store, 'UPDATE channel_service_bindings SET enabled=0 WHERE id=?', f.bindingId);
    await login(page, f);
    await page.getByRole('button', { name:'飞书通知', exact:true }).click();
    const panel = page.getByTestId('delivery-weekly-report-panel');
    await panel.getByRole('button', { name:'周报设置与记录' }).click();
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('delivery-weekly-report-target-status')).toContainText('阻塞');
    await expect(panel.getByTestId('delivery-weekly-report-target-status')).toContainText('绑定已失效');
    await panel.getByTestId('delivery-weekly-report-send-now').click();
    await expect.poll(async () => (await f.h.store.pg.sql`SELECT state FROM delivery_weekly_report_runs WHERE repository_id='101' AND period_key='2026-12-21'`)[0]?.state).toBe('blocked');
    await panel.getByRole('button', { name:'周报设置与记录' }).click();
    const run = panel.getByTestId('delivery-weekly-report-run').first();
    await expect(run).toHaveAttribute('data-state', 'blocked');
    await expect(run).toContainText('已阻止');
    await expect(run).toContainText('目标飞书群绑定已失效');
    expect(f.wire.sent.filter(item => /交付效能周报/.test(JSON.stringify(item.content))).length).toBe(0);

    const reader = await f.member('weekly-reader-e2e', { repository_ids: ['101'] });
    await seed(f.h.store, "UPDATE scoped_grants SET capabilities='[\"tasks.read\"]' WHERE principal_id=?", reader.id);
    const context = await browser.newContext();
    const memberPage = await context.newPage();
    try {
      await login(memberPage, f, 'weekly-reader-e2e', reader.password);
      await expect(memberPage.getByText('当前账号没有计划管理权限')).toBeVisible();
      await expect(memberPage.getByTestId('delivery-weekly-report-panel')).toHaveCount(0);
    } finally { await context.close(); }
  } finally { await close(f); }
});
