import { test, expect } from '@playwright/test';
import { generateKeyPairSync } from 'node:crypto';
import { rmSync } from 'node:fs';
import { account, repository } from '../../fixtures/helpers.mjs';
import { identityFixture, mockGitHubAvatar } from '../../fixtures/identity-fixture.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';
import { seed } from '../../fixtures/store.mjs';

test.beforeEach(({ page }) => mockGitHubAvatar(page));

test('个人代理支持可执行筛选脚本、Event JSON Schema 查看与 7 天四态试跑，桌面与移动端无横向溢出', async ({ page }) => {
  const f = await identityFixture(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.goto(f.h.admin);
    await page.getByRole('link', { name: '使用 GitHub 登录' }).click();
    await expect(page.getByRole('heading', { name: '我的 GitHub 连接' })).toBeVisible();

    const ghId = copyGet(f.h.store, "SELECT external_actor FROM external_identities WHERE provider='github' LIMIT 1").external_actor;
    const inst = copyGet(f.h.store, 'SELECT ref FROM github_installations LIMIT 1');
    if (inst?.ref) {
      await f.h.store.pg.sql`
        INSERT INTO github_repository_collaborators (installation_ref, repository_id, github_user_id, login, role)
        VALUES (${inst.ref}, '101', ${String(ghId)}, 'administrator', 'maintain')
        ON CONFLICT DO NOTHING
      `;
    }
    await f.h.store.pg.sql`
      INSERT INTO channel_event_feed (event_key, project_id, event_type, dedup_key, payload, created_at)
      VALUES
        ('ev-e2e-pd-1', '101', 'pull_request.ready_for_review', 'e2e-pd-1', ${JSON.stringify({
          repository: 'fixture/project-101',
          event_type: 'pull_request.ready_for_review',
          pr_number: 11,
          title: 'Core refactor',
          labels: ['backend'],
          changed_files: ['src/core.ts'],
        })}, ${Date.now() - 60_000}),
        ('ev-e2e-pd-2', '101', 'pull_request.review_submitted', 'e2e-pd-2', ${JSON.stringify({
          repository: 'fixture/project-101',
          event_type: 'pull_request.review_submitted',
          pr_number: 12,
          title: 'WIP draft',
          labels: ['wip'],
          changed_files: ['docs/guide.md'],
          review_state: 'commented',
        })}, ${Date.now() - 30_000})
    `;

    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(f.h.admin + '/#/me/delegates');
    await expect(page.getByTestId('personal-delegates-page')).toBeVisible();

    await page.getByTestId('personal-delegate-create-btn').click();
    const form = page.getByTestId('personal-delegate-form');
    await expect(form).toBeVisible();
    await form.locator('input[type="text"]').first().fill('Core Scripted Reviewer');
    // Select repo 101 and ensure pull_request.ready_for_review + pull_request_review.submitted + issue_comment.created are checked.
    const repoCheckbox = form.locator('input[type="checkbox"][value="101"]');
    await repoCheckbox.check();
    await form.locator('input[type="checkbox"][value="pull_request.ready_for_review"]').check();
    await form.locator('input[type="checkbox"][value="pull_request_review.submitted"]').check();
    await form.locator('input[type="checkbox"][value="issue_comment.created"]').check();
    await expect(form.getByTestId('personal-delegate-rebuttal-section')).toBeVisible();
    await expect(form.getByTestId('pd-rebuttal-allow-override')).not.toBeChecked();

    // Open Draft 2020-12 Event JSON Schema viewer.
    const schemaViewer = form.getByTestId('personal-delegate-schema-viewer');
    await schemaViewer.locator('summary').first().click();
    await expect(schemaViewer).toContainText('event.data.changed_files');
    await expect(schemaViewer).toContainText('event.data.comment_body_excerpt');
    await expect(schemaViewer).toContainText('helpers.anyPathMatch');

    // Insert template and run 7-day four-state dry-run (0 LLM cost).
    await form.getByTestId('personal-delegate-insert-template-btn').click();
    await expect(form.getByTestId('personal-delegate-script-bytes')).not.toContainText('0 / 16384 B');
    await form.getByTestId('personal-delegate-dry-run-btn').click();
    const dryRes = form.getByTestId('personal-delegate-dry-run-result');
    await expect(dryRes).toContainText('扫描 2 条 PR 事件');
    await expect(dryRes).toContainText('命中放行');
    await expect(dryRes).toContainText('脚本忽略');

    // Responsive check with form + rebuttal controls + Schema + dry-run expanded at 1440px and 390px.
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });

    // Submit and verify persisted delegate displays both filter script and comment rebuttal badges.
    await form.getByRole('button', { name: '创建个人代理', exact: true }).click();
    await expect(page.getByTestId('personal-delegates-list-card')).toContainText('Core Scripted Reviewer');
    await expect(page.getByTestId('personal-delegates-list-card')).toContainText('筛选脚本');
    await expect(page.getByTestId('personal-delegates-list-card')).toContainText('评论复议（仅评论/转人工）');
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('个人源头权限表：仅展示已授权可用 App 且按 App 默认折叠，展开配置通用策略、单仓覆盖、保存与恢复继承', async ({ page }) => {
  const f = await identityFixture(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.goto(f.h.admin);
    await page.getByRole('link', { name: '使用 GitHub 登录' }).click();
    await expect(page.getByRole('heading', { name: '我的 GitHub 连接' })).toBeVisible();
    const ghId = copyGet(f.h.store, "SELECT external_actor FROM external_identities WHERE provider='github' LIMIT 1").external_actor;
    const inst = copyGet(f.h.store, 'SELECT ref FROM github_installations LIMIT 1');
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });

    // Configure f.a as the active console login GitHub App so the user can authorize it in-place.
    await f.h.store.settings.set('identity.github_login', f.h.store.secrets.seal({
      enabled: true,
      client_id: 'Iv1.login',
      client_secret: 'sec_login',
      admin_origin: f.h.admin,
      account_id: f.a.id,
      application_type: 'github_app',
    }, 'identity.github_login'));

    // Second working App (enabled repo, unauthorized) and third working App (disabled repo -> filtered out entirely).
    const unauthApp = await account(f.admin, { name: 'Unauth Org App', type: 'github_app', app_id: '234', token: undefined, private_key: pem });
    const disabledApp = await account(f.admin, { name: 'Disabled Repo App', type: 'github_app', app_id: '345', token: undefined, private_key: pem });
    await repository(f.admin, unauthApp.id, '102', 'fixture/project-102');
    await repository(f.admin, disabledApp.id, '103', 'fixture/project-103');
    await seed(f.h.store, "UPDATE policies SET enabled = 0 WHERE repository_id = '103'");

    await f.h.store.pg.sql`
      INSERT INTO github_installations
        (ref, github_host, app_id, installation_id, account_id, target_id, target_type, target_login, repository_selection, permissions, events, status, completeness, scope_pending, updated_at)
      VALUES
        ('github.com/234/78', 'github.com', '234', '78', ${unauthApp.id}, '10', 'Organization', 'fixture', 'selected', '{}', '[]', 'active', 'complete', false, now()),
        ('github.com/345/79', 'github.com', '345', '79', ${disabledApp.id}, '10', 'Organization', 'fixture', 'selected', '{}', '[]', 'active', 'complete', false, now())
    `;
    await f.h.store.pg.sql`
      INSERT INTO installation_repositories (installation_ref, repository_id, full_name, owner_id, owner_login, private, present, last_success_at)
      VALUES
        ('github.com/234/78', '102', 'fixture/project-102', '10', 'fixture', true, true, now()),
        ('github.com/345/79', '103', 'fixture/project-103', '10', 'fixture', true, true, now())
    `;
    await f.h.store.pg.sql`
      INSERT INTO github_repository_collaborators (installation_ref, repository_id, github_user_id, login, role)
      VALUES
        (${inst.ref}, '101', ${String(ghId)}, 'administrator', 'maintain'),
        ('github.com/234/78', '102', ${String(ghId)}, 'administrator', 'maintain'),
        ('github.com/345/79', '103', ${String(ghId)}, 'administrator', 'admin')
      ON CONFLICT DO NOTHING
    `;

    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(f.h.admin + '/#/me/delegates');

    // 0. Disabled repo's App never appears anywhere; unauthorized Apps do NOT appear in the source permission table.
    const delegCard = page.getByTestId('personal-delegations-card');
    const permCard = page.getByTestId('personal-permissions-card');
    await expect(delegCard.getByTestId(`working-app-group-${f.a.id}`)).toBeVisible();
    await expect(delegCard.getByTestId(`working-app-group-${unauthApp.id}`)).toBeVisible();
    await expect(delegCard.getByTestId(`working-app-group-${disabledApp.id}`)).toHaveCount(0);
    await expect(permCard.getByTestId(`perm-app-${f.a.id}`)).toHaveCount(0);
    await expect(permCard.getByTestId(`perm-app-${unauthApp.id}`)).toHaveCount(0);
    await expect(permCard.getByTestId('perm-save-bar')).toHaveCount(0);
    await expect(permCard).toContainText('当前还没有已完成个人授权的可用工作 App');

    // Enable login-App delegation reuse -> f.a becomes ready and appears collapsed by default in the permission table.
    await delegCard.getByTestId(`working-app-group-${f.a.id}`).getByTestId('working-app-enable-login').click();
    const app = permCard.getByTestId(`perm-app-${f.a.id}`);
    const summary = permCard.getByTestId(`perm-app-summary-${f.a.id}`);
    const digest = permCard.getByTestId(`perm-app-digest-${f.a.id}`);
    await expect(app).toBeVisible();
    await expect(app).toHaveJSProperty('open', false);
    await expect(digest).toHaveText('全部默认关闭');
    await expect(permCard.getByTestId(`perm-app-${unauthApp.id}`)).toHaveCount(0);

    // Zero horizontal overflow in collapsed state (1440px & 390px).
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });

    // Click <summary> to expand this App's permission configuration.
    await summary.click();
    await expect(app).toHaveJSProperty('open', true);

    const saveBar = page.getByTestId('perm-save-bar');
    const save = async () => {
      await saveBar.getByRole('button', { name: '保存权限设置' }).click();
      await expect(saveBar.getByTestId('console-save-status')).toHaveText('已保存');
    };
    const cell = cap => page.getByTestId(`perm-effective-${f.a.id}`).locator(`tr[data-repository="101"] td[data-capability="${cap}"]`);

    // 1. App policy: personal delegates may comment on their own.
    await app.getByTestId(`perm-general-${f.a.id}`).getByTestId('perm-mode-pr-review-comment').getByRole('radio', { name: '自动代理' }).check();
    await expect(digest).toHaveText('通用已开 1 项');
    await expect(cell('pr-review-comment')).toContainText('自动代理');
    await expect(cell('pr-review-comment')).toContainText('App 通用策略');
    await save();
    await expect(app).toHaveJSProperty('open', true);

    // 2. Add an override for the repository: open state stays preserved; everything starts as "inherit".
    await app.getByTestId('perm-override-add').click();
    await expect(app).toHaveJSProperty('open', true);
    const override = app.getByTestId('perm-override-101');
    await expect(override).toBeVisible();
    const commentRow = override.locator('.pd-perm-row[data-capability="pr-review-comment"]');
    await expect(commentRow.getByRole('radio', { name: '继承' })).toBeChecked();
    await expect(commentRow.getByTestId('perm-effective')).toContainText('自动代理');
    await expect(commentRow.getByTestId('perm-effective')).toContainText('来自App 通用策略');

    // 3. Turn that capability off for this repository only: an explicit "关闭" overrides the policy and is saved.
    await commentRow.getByRole('radio', { name: '关闭' }).check();
    await expect(digest).toHaveText('通用已开 1 项 · 1 个单仓覆盖');
    await expect(commentRow.getByTestId('perm-effective')).toContainText('来自单仓覆盖');
    await expect(cell('pr-review-comment')).toContainText('关闭');
    await expect(cell('pr-review-comment')).toContainText('单仓覆盖');
    await expect(cell('pr-review-approve')).toContainText('默认关闭');
    await save();
    await expect(app).toHaveJSProperty('open', true);

    // Zero horizontal overflow in expanded state (1440px & 390px).
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });

    // Reload: starts collapsed with the persisted summary visible on <summary>, then expands to show saved rows.
    await page.reload();
    await expect(app).toHaveJSProperty('open', false);
    await expect(digest).toHaveText('通用已开 1 项 · 1 个单仓覆盖');
    await summary.click();
    await expect(app).toHaveJSProperty('open', true);
    await expect(page.getByTestId('perm-override-101').locator('.pd-perm-row[data-capability="pr-review-comment"]').getByRole('radio', { name: '关闭' })).toBeChecked();
    await expect(cell('pr-review-comment')).toContainText('单仓覆盖');
    await expect(page.getByTestId('perm-override-101').locator('.pd-perm-row[data-capability="pr-review-approve"]').getByRole('radio', { name: '继承' })).toBeChecked();

    // 4. Removing the override sends the repository back to the App policy and keeps the App expanded.
    await page.getByTestId('perm-override-101').getByTestId('perm-override-remove').click();
    await expect(app).toHaveJSProperty('open', true);
    await expect(digest).toHaveText('通用已开 1 项');
    await expect(cell('pr-review-comment')).toContainText('App 通用策略');
    await save();
    await page.reload();
    await expect(app).toHaveJSProperty('open', false);
    await expect(digest).toHaveText('通用已开 1 项');
    await summary.click();
    await expect(page.getByTestId('perm-override-101')).toHaveCount(0);
    await expect(cell('pr-review-comment')).toContainText('自动代理');
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});
