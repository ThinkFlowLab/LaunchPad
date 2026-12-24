import { test, expect } from '@playwright/test';
import { identityFixture } from '../../fixtures/identity-fixture.mjs';
import { createSession } from '../../../dist/identity/users.js';
import { copyGet } from '../../fixtures/identity-copies.mjs';
import { choose, expectChosen, segments } from '../helpers/segments.mjs';

async function login(page, f, path, username = 'administrator', password = f.password) {
  await page.goto(f.h.admin + path);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}

test('project secrets page manages environments, pending values, secret rotation, safe transitions, and responsive layouts without leaking secrets', async ({ page, browser }) => {
  const f = await identityFixture();
  const errors = [];
  const apiBodies = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('response', async res => {
    if (res.url().includes('/api/repositories/101/secrets')) {
      try { apiBodies.push(await res.text()); } catch {}
    }
  });

  const secretInitial = 'e2e_secret_deploy_token_alpha_9911';
  const secretPendingFilled = 'e2e_secret_stripe_filled_beta_8822';
  const secretRotated = 'e2e_secret_deploy_rotated_gamma_7733';

  try {
    // 1. Navigate from real project settings route into 「运行环境 → 环境与密钥」 at 1440px, and verify legacy #/projects/101/secrets redirect.
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, f, '/#/projects/101/basic');
    await page.locator('#console-secondary-nav .project-nav').getByRole('link', { name: '运行环境', exact: true }).click();
    await page.getByTestId('machine-tab-secrets').click();
    await expect(page).toHaveURL(/#\/projects\/101\/machine\?tab=secrets$/);
    await expect(page.getByRole('heading', { name: '环境与密钥', level: 2, exact: true })).toBeVisible();
    // The legacy URL is normalized before the project reload finishes. The old panel can still show the same empty state.
    const previousPanel = await page.locator('.secrets-page').elementHandle();
    await page.goto(f.h.admin + '/#/projects/101/secrets');
    await expect(page).toHaveURL(/#\/projects\/101\/machine\?tab=secrets$/);
    await expect.poll(() => previousPanel.evaluate(panel => panel.isConnected)).toBe(false);
    await expect(page.getByText('尚未配置环境与密钥')).toBeVisible();

    // 2. Create environment `staging` with 3 variables: filled secret, name-only pending secret, and plain variable.
    await page.getByRole('button', { name: '新建环境', exact: true }).click();
    const createForm = page.locator('.secret-editor-card form');
    await createForm.locator('input[name="env_name"]').fill('staging');
    await createForm.locator('input[name="env_description"]').fill('预发环境凭据与地址');

    // Row 1: filled secret DEPLOY_TOKEN
    await createForm.locator('input[name="draft_name_0"]').fill('DEPLOY_TOKEN');
    await choose(createForm.locator('[data-ladder="draft_kind_0"]'), 'secret');
    await createForm.locator('input[name="draft_value_0"]').fill(secretInitial);
    await createForm.locator('input[name="draft_desc_0"]').fill('部署令牌');

    // Row 2: pending name-only secret STRIPE_SECRET_KEY (leave value empty!)
    await createForm.getByRole('button', { name: '添加变量行', exact: true }).click();
    await createForm.locator('input[name="draft_name_1"]').fill('STRIPE_SECRET_KEY');
    await choose(createForm.locator('[data-ladder="draft_kind_1"]'), 'secret');
    await createForm.locator('input[name="draft_desc_1"]').fill('请由运维补填');

    // Row 3: plain variable BASE_URL
    await createForm.getByRole('button', { name: '添加变量行', exact: true }).click();
    await createForm.locator('input[name="draft_name_2"]').fill('BASE_URL');
    await choose(createForm.locator('[data-ladder="draft_kind_2"]'), 'plain');
    await createForm.locator('input[name="draft_value_2"]').fill('https://staging.example.com');

    await createForm.getByRole('button', { name: '创建环境', exact: true }).click();
    await expect(page.locator('.secret-env-card')).toHaveCount(1);
    const envCard = page.locator('.secret-env-card[data-env-name="staging"]');
    await expect(envCard).toContainText('staging');
    await expect(envCard).toContainText('待填写 1 项');
    await expect(page.locator('.secret-pending-banner')).toContainText('1 个变量尚未填写值');
    await expect(envCard).toContainText('https://staging.example.com');
    await expect(envCard).toContainText('已加密保存');

    // Secret plaintext MUST NEVER appear in DOM or API response bodies!
    const domHtml1 = await page.content();
    expect(domHtml1).not.toContain(secretInitial);
    for (const body of apiBodies) expect(body).not.toContain(secretInitial);

    // 3. Fill in the pending secret variable STRIPE_SECRET_KEY.
    const pendingRow = envCard.locator('tr[data-var-name="STRIPE_SECRET_KEY"]');
    await pendingRow.getByRole('button', { name: /填写值/ }).click();
    const editForm = envCard.locator('.secret-inline-editor form');
    await editForm.locator('input[name="var_value"]').fill(secretPendingFilled);
    await editForm.getByRole('button', { name: '保存填写的值', exact: true }).click();
    await expect(page.locator('.secret-pending-banner')).toHaveCount(0);
    await expect(pendingRow).toContainText('已加密保存');
    expect(await page.content()).not.toContain(secretPendingFilled);

    // 4. Rotate existing secret DEPLOY_TOKEN and verify ciphertext changes in DB while never appearing in DOM/API.
    const sealedBefore = copyGet(f.h.store, "SELECT value_sealed FROM project_secret_variables WHERE repository_id='101' AND name='DEPLOY_TOKEN'").value_sealed;
    const deployRow = envCard.locator('tr[data-var-name="DEPLOY_TOKEN"]');
    await deployRow.getByRole('button', { name: /轮换密钥/ }).click();
    const rotateForm = envCard.locator('.secret-inline-editor form');
    await rotateForm.locator('input[name="var_value"]').fill(secretRotated);
    await rotateForm.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect(page.locator('.secrets-header-card .flash')).toContainText('已轮换密钥 DEPLOY_TOKEN');
    const sealedAfter = copyGet(f.h.store, "SELECT value_sealed FROM project_secret_variables WHERE repository_id='101' AND name='DEPLOY_TOKEN'").value_sealed;
    expect(sealedAfter).not.toBe(sealedBefore);
    expect(await page.content()).not.toContain(secretRotated);

    // 5. Secret -> plain transition blocks saving without a new value or clear_value (never leaks old secret).
    await deployRow.getByRole('button', { name: /编辑/ }).click();
    const transForm = envCard.locator('.secret-inline-editor form');
    await choose(segments(transForm, '类型'), 'plain');
    // The only caption belongs to the control: clicking it keeps the choice.
    await transForm.getByText('类型', { exact: true }).click(); await expectChosen(segments(transForm, '类型'), 'plain');
    await expect(transForm.locator('.secret-transition-notice')).toContainText('不会回显旧密文');
    await transForm.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect(transForm.getByRole('alert')).toContainText('不会回显旧密文');
    // Supply a new plain value and save cleanly.
    await transForm.locator('input[name="var_value"]').fill('plain_replacement_value');
    await transForm.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect(deployRow).toContainText('plain_replacement_value');

    // 6. Edit environment metadata (enable allow_untrusted_pr) & verify responsive layouts (320..1920, incl. 390px).
    await envCard.getByRole('button', { name: /编辑环境/ }).click();
    const envForm = envCard.locator('.secret-inline-editor form');
    await envForm.locator('input[name="edit_allow_untrusted_pr"]').check();
    await envForm.getByRole('button', { name: '保存环境设置', exact: true }).click();
    await expect(envCard).toContainText('允许不可信 PR');

    for (const width of [320, 390, 768, 1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 844 });
      await page.evaluate(() => scrollTo(0, 0));
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }

    // 7. Mobile 390px check: tap targets >= 44px and delete variable & environment via confirm dialog.
    await page.setViewportSize({ width: 390, height: 844 });
    const delVarBtn = envCard.locator('tr[data-var-name="BASE_URL"]').getByRole('button', { name: /删除/ });
    const box = await delVarBtn.boundingBox();
    expect(box.height).toBeGreaterThanOrEqual(44);
    await delVarBtn.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('BASE_URL');
    await dialog.getByRole('button', { name: '确认删除', exact: true }).click();
    await expect(envCard.locator('tr[data-var-name="BASE_URL"]')).toHaveCount(0);

    await envCard.getByRole('button', { name: /删除环境/ }).click();
    await expect(dialog).toContainText('staging');
    await dialog.getByRole('button', { name: '确认删除', exact: true }).click();
    await expect(page.locator('.secret-env-card')).toHaveCount(0);
    await expect(page.getByText('尚未配置环境与密钥')).toBeVisible();

    // 8. Verify no secret plaintext ever leaked into any recorded API response body.
    for (const body of apiBodies) {
      expect(body).not.toContain(secretInitial);
      expect(body).not.toContain(secretPendingFilled);
      expect(body).not.toContain(secretRotated);
    }

    // 9. Read-only GitHub member cannot view or manage project secrets (390px viewport).
    Object.assign(f.state, { id: 9012, login: 'ro-secrets-user', owner: false, permission: 'read' });
    const roContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const roPage = await roContext.newPage();
    try {
      const roLogin = await f.login();
      const roCred = await createSession(f.h.store, roLogin.result.principal_id, roLogin.result.identity_id);
      await roContext.addCookies([{ name: 'bot_session', value: roCred.token, url: f.h.admin }]);
      await roPage.goto(f.h.admin + '/#/projects/101/secrets');
      await expect(roPage.getByText('无权管理环境与密钥')).toBeVisible();
    } finally {
      await roContext.close();
    }

    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});
