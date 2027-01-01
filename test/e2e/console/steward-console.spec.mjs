import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { seed } from '../../fixtures/store.mjs';
import { usersChanged } from '../../../dist/identity/users.js';
import { login } from '../helpers/channel-console-login.mjs';
import { consoleSave, consoleSaveStatus } from '../helpers/console-save.mjs';

// #47: the steward console as the people concerned use it. An author says what the steward may do with their own pull
// requests and resumes a pull request the steward paused for failing three times in a row, starting from the address the
// pause comment links to; a project administrator turns the steward on for the project and reads its usage.

const DIRECT = '#/projects/301/overview/steward.7';
const BREAKER = 'steward:failure_breaker';

async function fixture() {
  const manager = { call: async (_method, path) => ({ repository_id: path.split('/')[3], generation: 1, state: 'ready', desired: 'ready', revision: 1, computer: {} }) };
  const h = await harness(undefined, manager), { admin, password } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '301');
  const store = h.store, authorPassword = testPassword();
  await admin('/api/users', 'POST', { username: 'pr-author', password: authorPassword, role: 'project_admin', repository_ids: [] });
  const principal = (await admin('/api/users')).value.users.find(user => user.username === 'pr-author');
  // The author can read the project, and their account carries the GitHub identity the ledger names as the author.
  await admin('/api/identity/grants', 'POST', { principal_id: principal.id, tenant_id: 'github.com:10', project_id: '301', capabilities: ['tasks.read'] });
  await seed(store, `INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
    VALUES (?, ?, 'github', 'github.com', '', '', '60601', 'pr-author', 'active', ?)`, 'gh-pr-author', principal.id, new Date().toISOString());
  await usersChanged(store);
  await store.directory.changed(['users', 'principals', 'external_identities']);
  await seed(store, `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen)
    VALUES('301','pr',7,'Fix flaky retry test','open',0,'2026-12-01T08:00:00.000Z','2026-12-01T08:00:00.000Z','2026-12-01T08:00:00.000Z','2026-12-01T08:00:00.000Z')`);
  // Three actions failed in a row and the steward paused the pull request; the ledger keeps the run.
  // The steward tables are read by the control plane from PostgreSQL directly, so they are written there.
  const sql = store.pg.sql;
  for (const minutes of [30, 20, 10]) {
    await sql`INSERT INTO steward_actions (repository_id, pr_number, kind, github_user_id, result, reason, write_kind, created_at)
      VALUES ('301', 7, 'ci_failure_watch', '60601', 'failed', NULL, NULL, ${new Date(Date.now() - minutes * 60_000).toISOString()}::timestamptz)`;
  }
  await sql`INSERT INTO steward_pr_pauses (repository_id, pr_number, paused_by, paused_at) VALUES ('301', 7, ${BREAKER}, ${new Date().toISOString()}::timestamptz)`;
  return { h, admin, password, authorPassword };
}

const panel = page => page.locator('.steward-panel').first();

test('an author sets their consent and resumes a paused pull request from its direct address (#47)', async ({ page }) => {
  test.setTimeout(120000);
  const { h, authorPassword } = await fixture();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    // 1. 「我的授权」: the author lets the steward watch CI failures on their pull requests of the project.
    await login(page, { h, password: authorPassword }, '#/projects', 'pr-author', authorPassword);
    await expect(page.locator('#workspace')).toBeVisible();
    await page.goto(h.admin + '/#/me/steward-authorizations');
    await expect(page.getByTestId('steward-authorizations-page')).toBeVisible();
    await expect(page.locator('.sa-item')).toHaveCount(0);
    await page.getByLabel('看 CI 失败', { exact: true }).check();
    await page.getByRole('button', { name: '保存授权', exact: true }).click();
    await expect(page.locator('.sa-status')).toContainText('已保存');
    await expect(page.locator('.sa-item')).toHaveCount(1);
    await expect(page.locator('.sa-item')).toContainText('看 CI 失败');
    // Withdrawing it again is the same page.
    await page.getByRole('button', { name: '撤销全部授权', exact: true }).click();
    await expect(page.locator('.sa-status')).toContainText('已撤销');
    await expect(page.locator('.sa-item')).toHaveCount(0);

    // 2. The address the pause comment links to opens the panel of that pull request, which is paused by the breaker.
    await page.goto(h.admin + '/' + DIRECT);
    await expect(panel(page)).toContainText('连续失败自动暂停');
    await expect(panel(page)).toContainText(`暂停标记：${BREAKER}`);
    await expect(panel(page)).not.toContainText('/ 3');
    await expect(panel(page)).toContainText('最近的 steward 动作');

    // 3. Resuming is the author's own act; the panel reads the pull request again and shows it is no longer paused.
    await page.getByRole('button', { name: '恢复 steward', exact: true }).click();
    await expect(panel(page)).toContainText('已恢复：steward 可以继续处理这个 PR，连续失败数从 0 重新计数。');
    await expect(panel(page).getByText('未暂停', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '恢复 steward', exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await h.stop();
  }
});

test('a project administrator turns the steward on and reads the usage of the project (#47)', async ({ page }) => {
  test.setTimeout(120000);
  const { h, password } = await fixture();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, { h, password }, '#/projects/301/basic');
    const usage = page.getByTestId('project-steward-usage');
    await expect(usage).toContainText('本小时推送');
    await expect(usage.locator('.steward-project-pause')).toHaveCount(1);
    const switchBox = page.getByLabel('开启 PR Steward', { exact: true });
    await expect(switchBox).not.toBeChecked();
    await switchBox.check();
    await consoleSave(page).click();
    await expect(consoleSaveStatus(page)).toContainText('已保存');
    await expect(switchBox).toBeChecked();
    // The paused pull request leads to its own panel, where an administrator resumes it as well.
    await usage.getByRole('link', { name: '#7', exact: true }).first().click();
    await expect(panel(page)).toContainText('连续失败自动暂停');
    await expect(panel(page)).toContainText('本小时推送');
    await page.getByRole('button', { name: '恢复 steward', exact: true }).click();
    await expect(panel(page)).toContainText('已恢复');
    expect(errors).toEqual([]);
  } finally {
    await h.stop();
  }
});
