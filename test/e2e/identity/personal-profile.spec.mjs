import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { account, harness, repository, setup } from '../../fixtures/helpers.mjs';
import { choose, expectChosen, segments } from '../helpers/segments.mjs';
import { consoleDiscard, consoleSave, consoleSaveStatus } from '../helpers/console-save.mjs';

test('个人画像：填写并保存、别处改过后继续保存或放弃、清除，手机宽度不横向滚动', async ({ page }) => {
  const h = await harness(), { admin, password } = await setup(h), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const stored = async () => (await admin('/api/me/profile')).value;
  const elsewhere = async patch => expect((await admin('/api/me/profile', 'PUT', { revision: (await stored()).revision, patch })).status).toBe(200);
  try {
    const owner = await account(admin);
    await repository(admin, owner.id, '101'); await repository(admin, owner.id, '102');
    await page.goto(h.admin + '/#/identity/profile');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();

    // Nothing stored yet: defaults are in effect, and there is nothing to save or clear.
    await expect(consoleSaveStatus(page)).toHaveText('还没有填写，正在使用默认设置');
    await expect(page.locator('.profile-page h2')).toHaveText(['助手怎么回答你', '你关注什么', '通知免打扰']);
    await expect(consoleSave(page)).toBeHidden();
    await expect(page.getByRole('button', { name: '清除个人画像', exact: true })).toHaveCount(0);

    await page.getByLabel('称呼', { exact: true }).fill('小林');
    await choose(segments(page, '回答详略'), 'concise');
    await page.getByLabel('主题', { exact: true }).fill('发布流程\n接口稳定性');
    await page.getByLabel('fixture/project-102', { exact: true }).check();
    await expect(page.getByText('仓库（已选 1 / 10）', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '添加时段', exact: true }).click();
    const quiet = page.getByRole('group', { name: '时段 1', exact: true });
    await quiet.getByLabel('开始时间', { exact: true }).fill('21:00');
    await quiet.getByLabel('周日', { exact: true }).uncheck();
    await expect(quiet).toContainText('次日');
    await page.getByLabel('时区', { exact: true }).fill('Mars/Base');
    await expect(page.getByTestId('profile-quiet-hours').getByRole('alert')).toContainText('不认识这个时区');
    await page.getByLabel('时区', { exact: true }).fill('');
    await consoleSave(page).click();
    await expect(consoleSaveStatus(page)).toHaveText('已保存');
    expect((await stored()).profile).toEqual({ address: '小林', reporting: { detail: 'concise' }, focus: { topics: ['发布流程', '接口稳定性'], repository_ids: ['102'] },
      quiet_hours: [{ start: '21:00', end: '08:00', days: [1, 2, 3, 4, 5, 6] }] });
    await page.reload();
    await expect(page.getByLabel('称呼', { exact: true })).toHaveValue('小林');
    await expectChosen(segments(page, '回答详略'), 'concise');

    // Another session saves in between: saving again keeps both edits, discarding shows what the other session stored.
    await elsewhere({ background: '在别处写的' });
    await page.getByLabel('称呼', { exact: true }).fill('');
    await consoleSave(page).click();
    await expect(page.getByTestId('profile-save-bar').getByRole('alert')).toContainText('个人画像刚在别处改过');
    await consoleSave(page).click();
    await expect(consoleSaveStatus(page)).toHaveText('已保存');
    await expect(page.getByLabel('背景说明', { exact: true })).toHaveValue('在别处写的');
    expect((await stored()).profile).not.toHaveProperty('address');
    await elsewhere({ background: '又改了' });
    await page.getByLabel('称呼', { exact: true }).fill('不要这个');
    await consoleSave(page).click();
    await expect(page.getByTestId('profile-save-bar').getByRole('alert')).toContainText('个人画像刚在别处改过');
    await consoleDiscard(page).click();
    await expect(page.getByLabel('背景说明', { exact: true })).toHaveValue('又改了');
    await expect(page.getByLabel('称呼', { exact: true })).toHaveValue('');

    // Administrators open the list of users themselves.
    await expect(page.getByTestId('profile-admin-row')).toHaveCount(0);
    await page.getByText('所有用户的画像状态（管理员）', { exact: true }).click();
    await expect(page.getByTestId('profile-admin-row')).toContainText('已设置');
    for (const width of [1440, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px`).toBe(true);
    }

    await page.getByRole('button', { name: '清除个人画像', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '清除', exact: true }).click();
    await expect(consoleSaveStatus(page)).toHaveText('还没有填写，正在使用默认设置');
    await expect(page.getByLabel('背景说明', { exact: true })).toHaveValue('');
    expect((await stored()).has_profile).toBe(false);
    expect(errors).toEqual([]);
  } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); }
});
