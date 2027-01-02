import { test, expect } from '@playwright/test';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { harness, setup, account } from '../../fixtures/helpers.mjs';
import { identityFixture } from '../../fixtures/identity-fixture.mjs';
import { commitInstallationProjection } from '../../../dist/installations/projection.js';
import { InstallationSync } from '../../../dist/app/installations.js';
import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';

const pem = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });

async function seedAppInstall(store, acc, installationId, repos) {
  const now = new Date().toISOString();
  for (const repo of repos) {
    await seed(store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at,permissions,events,permissions_at)
       VALUES(?,?,?,?,?,?,0,1,?,?,?,?)
       ON CONFLICT(account_id,repository_id) DO UPDATE SET installation_id=excluded.installation_id,installed=1,synced_at=excluded.synced_at`,
      acc.id,
      String(repo.id),
      String(installationId),
      repo.full_name,
      String(repo.owner_id),
      repo.owner_login,
      now,
      JSON.stringify({ contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' }),
      JSON.stringify(['issues', 'pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment']),
      now,
    );
  }
  const accountRow = copyGet(store, 'SELECT * FROM accounts WHERE id=?', acc.id);
  await commitInstallationProjection(
    store,
    accountRow,
    [{
      id: Number(installationId),
      app_id: Number(acc.app_id),
      account: { id: Number(repos[0].owner_id), login: repos[0].owner_login, type: 'Organization' },
      repository_selection: 'selected',
      permissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' },
      events: ['issues', 'pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment'],
    }],
    repos.map(r => ({
      repository_id: String(r.id),
      installation_id: String(installationId),
      full_name: r.full_name,
      owner_id: String(r.owner_id),
      owner_login: r.owner_login,
      private: false,
    })),
    now,
  );
}

async function login(page, url, password) {
  await page.goto(url);
  await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}

test('multi-GitHub-App start picker, project members account hot switch, scope badges, account batch migration, adaptive mentions, and responsive layout', async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    const { admin, password } = await setup(h);
    const appA = await account(admin, { name: 'Legacy Org App', type: 'github_app', app_id: '401', private_key: pem(), token: undefined });
    const appB = await account(admin, { name: 'Backup Org App', type: 'github_app', app_id: '402', private_key: pem(), token: undefined });
    await seed(h.store, "UPDATE accounts SET scope_owner_id='10' WHERE id=?", appB.id);
    await seed(h.store, "INSERT INTO github_actors VALUES(?,'7101','legacy-org-bot[bot]',?)", appA.id, new Date().toISOString());
    await seed(h.store, "INSERT INTO github_actors VALUES(?,'7102','backup-org-bot[bot]',?)", appB.id, new Date().toISOString());

    const repo101 = { id: '101', full_name: 'acme/alpha', owner_id: '10', owner_login: 'acme' };
    const repo202 = { id: '202', full_name: 'acme/beta', owner_id: '10', owner_login: 'acme' };
    const repo303 = { id: '303', full_name: 'acme/gamma', owner_id: '10', owner_login: 'acme' };
    await seedAppInstall(h.store, appA, '901', [repo101, repo202, repo303]);
    await seedAppInstall(h.store, appB, '902', [repo101, repo202]); // repo303 not installed on appB yet.

    // Register 202 and 303 on App A; leave 101 unstarted to test multi-App start selection.
    expect((await admin('/api/installations/202/activate', 'POST', { account_id: appA.id })).status).toBe(201);
    expect((await admin('/api/installations/303/activate', 'POST', { account_id: appA.id })).status).toBe(201);

    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, h.admin + '/#/projects', password);

    // 1) Multi-App start modal lets super_admin pick Backup Org App explicitly for acme/alpha on #/projects.
    const alphaRow = page.locator('.project-list-row[data-repository-id="101"]');
    await expect(alphaRow).toBeVisible();
    await alphaRow.getByRole('button', { name: '启动 acme/alpha', exact: true }).click();
    const activationDialog = page.locator('#activation-form');
    const accountPicker = activationDialog.locator('select[name="account_id"]');
    await expect(accountPicker).toBeVisible();
    await accountPicker.selectOption(appB.id);
    await activationDialog.getByRole('button', { name: '启动', exact: true }).click();
    await expect(page.locator('#activation-view')).toBeHidden();
    expect(copyGet(h.store, "SELECT account_id FROM repositories WHERE id='101'").account_id).toBe(appB.id);

    // 2) Global Settings -> GitHub 连接 renders unified Bot -> Org -> Repo tree table with accurate counts and expandable details.
    await page.goto(h.admin + '/#/settings/github');
    const connectionsCard = page.getByTestId('github-connections-card');
    await expect(connectionsCard).toBeVisible();
    await expect(connectionsCard).toContainText('平台共享');
    await expect(connectionsCard).toContainText('组织专属：acme');
    // Legacy Org App covers 1 org (acme) and 3 repos; Backup Org App covers 1 org (acme) and 2 repos.
    const appARow = connectionsCard.locator('tr.gh-account-row', { hasText: 'Legacy Org App' });
    const appBRow = connectionsCard.locator('tr.gh-account-row', { hasText: 'Backup Org App' });
    await expect(appARow).toContainText('1 个组织');
    await expect(appARow).toContainText('3 个仓库');
    await expect(appBRow).toContainText('1 个组织');
    await expect(appBRow).toContainText('2 个仓库');
    // Expand Legacy Org App -> expand acme -> verify repos & cross-account handling badge on acme/alpha (currently handled by Backup Org App).
    await appARow.locator('.gh-tree-toggle').click();
    const orgRow = connectionsCard.locator('tr.gh-org-row', { hasText: 'acme' }).first();
    await expect(orgRow).toBeVisible();
    await expect(orgRow).toContainText('3 个仓库');
    await orgRow.locator('.gh-tree-toggle').click();
    await expect(connectionsCard.locator('.gh-repo-row', { hasText: 'acme/alpha' })).toContainText('当前由 Backup Org App 处理');
    await expect(connectionsCard.locator('.gh-repo-row', { hasText: 'acme/gamma' })).toContainText('已启用');
    // Search filters and auto-expands matching branches; clearing restores full list.
    const searchInput = connectionsCard.locator('input.gh-search');
    await searchInput.fill('acme/gamma');
    await expect(connectionsCard.locator('tr.gh-account-row')).toHaveCount(1);
    await expect(connectionsCard).toContainText('acme/gamma');
    await searchInput.fill('');
    await expect(connectionsCard.locator('tr.gh-account-row')).toHaveCount(2);

    // 3) Project settings -> 接入与对外 -> GitHub 处理账号 (#/projects/101/integrations, legacy members?tab=account redirects):
    await page.goto(h.admin + '/#/projects/101/members?tab=account');
    await expect(page).toHaveURL(/#\/projects\/101\/integrations$/);
    const accountCard = page.getByTestId('project-account-card');
    await expect(accountCard).toBeVisible();
    await expect(accountCard).toContainText('Backup Org App');
    await expect(accountCard).toContainText('@backup-org-bot');
    await expect(accountCard).toContainText('组织专属：acme');
    await page.getByTestId('project-account-switch-select').selectOption(appA.id);
    await page.getByTestId('project-account-switch-submit').click();
    const confirmModal = page.locator('dialog.confirm-dialog');
    await expect(confirmModal).toContainText('Legacy Org App');
    await confirmModal.getByRole('button', { name: '确认切换', exact: true }).click();
    await expect(page.locator('.view-success.flash')).toContainText('处理账号已切换为 Legacy Org App');
    await expect(accountCard).toContainText('Legacy Org App');
    await expect(accountCard).toContainText('@legacy-org-bot');
    expect(copyGet(h.store, "SELECT account_id FROM repositories WHERE id='101'").account_id).toBe(appA.id);

    // Legacy #/projects/101/admin redirects cleanly to #/projects/101/basic (no separate admin page).
    await page.goto(h.admin + '/#/projects/101/admin');
    await expect(page).toHaveURL(/#\/projects\/101\/basic$/);
    await expect(page.getByTestId('admin-project-account')).toHaveCount(0);
    // Adaptive mention list is displayed in the unified 自动化规则 event intake card.
    await page.goto(h.admin + '/#/projects/101/automation');
    await expect(page.locator('#project-page')).toContainText('@legacy-org-bot');
    await expect(page.locator('#project-page')).toContainText('@bot');

    // Verify unified guidance copy & link on repo 303 (only covered by Legacy Org App).
    await page.goto(h.admin + '/#/projects/303/integrations');
    const guide = page.getByTestId('project-account-switch-guide');
    await expect(guide).toContainText('当前没有其他覆盖此仓库的已安装账号');
    const guideLink = guide.getByRole('link', { name: '前往 GitHub 接入', exact: true });
    await expect(guideLink).toHaveAttribute('href', '#/settings/github?tab=org-apps');

    // Super-admin sees the Identity CTA pointing to System Settings -> GitHub 接入 (组织专属 App) once an org is trusted.
    const sharedModel = (await admin('/api/models', 'POST', { model_name: 'Trusted Org Model', api_url: 'http://127.0.0.1:9/v1', api_key: 'k' })).value.model;
    expect((await admin('/api/trusted-organizations/10', 'PUT', { model_id: sharedModel.id, capability_ceiling: 'develop' })).status).toBe(200);
    await page.goto(h.admin + '/#/identity');
    const superIdentityOrgLink = page.getByTestId('identity-org-github-apps-link');
    await expect(superIdentityOrgLink).toBeVisible();
    await expect(superIdentityOrgLink).toHaveAttribute('href', '#/settings/github?tab=org-apps');
    await superIdentityOrgLink.click();
    await expect(page).toHaveURL(/#\/settings\/github\?tab=org-apps$/);
    await expect(page.getByTestId('org-github-apps-console')).toBeVisible();
    await expect(page.getByTestId('org-github-apps-console')).toContainText('acme');
    await expect(page.getByTestId('org-github-apps-console')).toContainText('Backup Org App');

    // 4) Account detail batch migration (#/settings/accounts/:appA): shows ready (101, 202) vs not installed (303).
    await page.goto(h.admin + '/#/settings/accounts/' + encodeURIComponent(appA.id));
    const migrateSection = page.getByTestId('account-batch-migrate');
    await expect(migrateSection).toBeVisible();
    await expect(migrateSection).toContainText('已安装就绪');
    await expect(migrateSection).toContainText('未在目标账号安装');
    await expect(page.getByTestId('account-migrate-submit')).toContainText('迁移所选项目（2）');

    await page.getByTestId('account-migrate-submit').click();
    const migrateConfirm = page.locator('dialog.confirm-dialog');
    await expect(migrateConfirm).toContainText('acme/alpha');
    await expect(migrateConfirm).toContainText('acme/beta');
    await migrateConfirm.getByRole('button', { name: '确认迁移', exact: true }).click();
    await expect(page.locator('#settings-panel')).toContainText('已迁移 2 个项目到 Backup Org App');
    expect(copyGet(h.store, "SELECT account_id FROM repositories WHERE id='101'").account_id).toBe(appB.id);
    expect(copyGet(h.store, "SELECT account_id FROM repositories WHERE id='202'").account_id).toBe(appB.id);
    expect(copyGet(h.store, "SELECT account_id FROM repositories WHERE id='303'").account_id).toBe(appA.id);

    // 5) Responsive check at 390x844 on both account detail and project members account tab (no horizontal overflow).
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(h.admin + '/#/settings/accounts/' + encodeURIComponent(appA.id));
    await expect(page.getByTestId('account-batch-migrate')).toBeVisible();
    const mobileCheckboxBox = await page.getByTestId('account-batch-migrate').locator('.account-migrate-table input[type="checkbox"]').first().boundingBox();
    expect(mobileCheckboxBox).not.toBeNull();
    expect(mobileCheckboxBox.width).toBeGreaterThanOrEqual(12);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await page.goto(h.admin + '/#/projects/101/members?tab=account');
    await expect(page.getByTestId('project-account-card')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    expect(errors).toEqual([]);
  } finally {
    await h.stop();
  }
});

test('trusted organization admin self-service GitHub App creation, self-start account choice, single switch, org batch migration, delete, and strict super-admin isolation', async ({ page }) => {
  test.setTimeout(90000);
  const f = await identityFixture(undefined, { github: true });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  let cp2Server = null;
  let store2 = null;
  try {
    const { h, state, base, admin } = f;
    // Create shared model & trust fixture (10) via API before restarting server with InstallationSync bound to mock GitHub.
    const model = (await admin('/api/models', 'POST', { model_name: 'Shared Org Model', api_url: 'http://127.0.0.1:9/v1', api_key: 'k' })).value.model;
    expect((await admin('/api/trusted-organizations/10', 'PUT', { model_id: model.id, capability_ceiling: 'develop' })).status).toBe(200);

    // Spin up server with InstallationSync bound to identityFixture's mock GitHub server so sync works inside browser.
    await h.stop();
    const { createControlPlane } = await import('../../../dist/server.js');
    const { GitHubIdentity } = await import('../../../dist/identity/github.js');
    const { fixtureStore } = await import('../../fixtures/database-fixture.mjs');
    store2 = await fixtureStore(h.database, h.key);
    const ghIdentity2 = new GitHubIdentity(store2, {
      clientId: 'fixture-client',
      clientSecret: 'fixture-secret',
      redirectUri: 'http://127.0.0.1/auth/github/callback',
      apiUrl: base,
      webUrl: base,
    });
    const sync2 = new InstallationSync(store2, base);
    const cp2 = createControlPlane({
      store: store2,
      staticDirectory: 'static',
      githubIdentity: ghIdentity2,
      githubUrl: base,
      installations: sync2,
    }, {});
    cp2Server = cp2.server;
    cp2Server.listen(0, '127.0.0.1');
    await once(cp2Server, 'listening');
    const appBase = `http://127.0.0.1:${cp2Server.address().port}`;
    ghIdentity2.config.redirectUri = appBase + '/auth/github/callback';

    const keyOrg = pem();
    const now = new Date().toISOString();
    await store2.settings.set('onboarding.public', { origin: 'https://bot.example.test', verified_at: now });
    // Give platform App a known slug and pending repo 103 in trusted org fixture (10).
    await seed(store2, "INSERT OR REPLACE INTO github_actors VALUES(?,'7001','platform-shared-bot[bot]',?)", f.a.id, now);
    await seed(store2, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at,permissions,events,permissions_at)
       VALUES(?, '103', '77', 'fixture/project-103', '10', 'fixture', 0, 1, ?, ?, ?, ?)`,
      f.a.id, now,
      JSON.stringify({ contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' }),
      JSON.stringify(['issues', 'pull_request']), now,
    );
    await seed(store2, "INSERT OR REPLACE INTO installation_repositories VALUES('github.com/123/77','103','fixture/project-103','10','fixture',0,1,?)", now);

    // Configure mock GitHub server for our new Org Exclusive App (app_id 9400).
    let orgAppPermissions = { contents: 'write', issues: 'write', pull_requests: 'write', statuses: 'write', actions: 'write', checks: 'write', metadata: 'read' };
    let orgAppEvents = ['issues', 'pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment'];
    state.accessible = ['101', '103'];
    Object.assign(state, { id: 42, login: 'org-admin', owner: true, owners: [{ id: 42, login: 'org-admin' }], permission: 'admin' });
    state.route = async (path, method, _body, send) => {
      if (method === 'GET' && path === '/app') {
        send({
          id: 9400,
          slug: 'fixture-own-bot',
          name: 'Fixture Own Bot',
          html_url: 'https://github.com/apps/fixture-own-bot',
          owner: { id: 10, login: 'fixture', type: 'Organization' },
          permissions: orgAppPermissions,
          events: orgAppEvents,
        });
        return true;
      }
      if (method === 'GET' && path === '/app/installations') {
        send([
          { id: 940, app_id: 9400, account: { id: 10, login: 'fixture', type: 'Organization' }, repository_selection: 'selected', permissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' }, events: ['issues', 'pull_request'] },
        ]);
        return true;
      }
      if (method === 'POST' && path === '/app/installations/940/access_tokens') { send({ token: 'tok-940' }); return true; }
      if (method === 'GET' && path === '/installation/repositories' && state.requests.at(-1)?.authorization === 'Bearer tok-940') {
        send({
          total_count: 2,
          repositories: [
            { id: 101, full_name: 'fixture/project-101', private: false, owner: { id: 10, login: 'fixture' } },
            { id: 103, full_name: 'fixture/project-103', private: false, owner: { id: 10, login: 'fixture' } },
          ],
        });
        return true;
      }
      if (method === 'GET' && path === '/rate_limit') {
        send({ resources: { core: { limit: 5000, remaining: 4999, reset: Math.floor(Date.now() / 1000) + 3600 } } });
        return true;
      }
      return false;
    };

    // 1) Sign in as trusted-org GitHub admin at 1440x900.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(appBase);
    await page.getByRole('link', { name: '使用 GitHub 登录' }).click();
    await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();

    // 2) Navigate to System Settings -> GitHub 接入 (legacy #/identity/github-apps redirects cleanly).
    await page.goto(appBase + '/#/identity/github-apps');
    await expect(page).toHaveURL(/#\/settings\/github$/);
    await expect(page.getByTestId('org-github-apps-console')).toBeVisible();
    await expect(page.getByTestId('org-github-apps-console')).toContainText('fixture');
    await expect(page.locator('.project-nav a[href="#/settings/github"]')).toBeVisible();

    // Verify Manifest one-click prepare flow produces organization-targeted GitHub App creation form with full permissions & events.
    await page.getByTestId('org-manifest-prepare').click();
    await expect(page.getByTestId('org-manifest-submit-github')).toBeVisible();
    const confirmForm = page.locator('.org-app-confirm-form');
    await expect(confirmForm).toContainText('https://github.com/organizations/fixture/settings/apps/new?state=');
    await expect(confirmForm).toContainText('固定权限：Contents／Issues／Pull requests／Commit statuses／Actions／Checks／Workflows 写，Metadata 读（默认不申请组织级权限）');
    const orgManifest = JSON.parse(await confirmForm.locator('textarea[name="manifest"]').inputValue());
    expect(orgManifest.default_permissions).toEqual({
      contents: 'write',
      issues: 'write',
      pull_requests: 'write',
      statuses: 'write',
      actions: 'write',
      checks: 'write',
      metadata: 'read',
      workflows: 'write',
    });
    expect(orgManifest.default_permissions.members).toBeUndefined();
    expect(orgManifest.default_events).toEqual([
      'issues', 'pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment',
      'check_run', 'check_suite', 'status', 'workflow_run', 'push', 'release',
    ]);

    // Register org-exclusive GitHub App via collapsible manual form (live GET /app owner verification).
    await page.locator('[data-testid="org-manual-register-fold"] > summary').click();
    const manualForm = page.getByTestId('org-manual-register-form');
    await manualForm.locator('input[name="name"]').fill('Fixture 专属 App');
    await manualForm.locator('input[name="app_id"]').fill('9400');
    await manualForm.locator('textarea[name="private_key"]').fill(keyOrg);
    await manualForm.locator('input[name="webhook_secret"]').fill('whsec_e2e_org');
    await page.getByTestId('org-manual-register-submit').click();
    await expect(page.getByTestId('org-github-app-detail')).toBeVisible();
    await expect(page.getByTestId('org-github-app-detail')).toContainText('Fixture 专属 App');
    await expect(page.getByTestId('org-github-app-detail')).toContainText('@fixture-own-bot');

    // Verify org App permission check surfaces feature_gaps (workflows, push, release, etc.) even when baseline passes, then clears when complete.
    await page.getByTestId('org-app-check-perm-btn').click();
    const orgPermResult = page.getByTestId('org-app-perm-result');
    await expect(orgPermResult).toContainText('检视和开发所需的 App 权限和事件订阅齐全。');
    await expect(orgPermResult).toContainText('Workflows：设为可读写（Read and write）；当前没有这项权限（No access）');
    await expect(orgPermResult).toContainText('推不了改动 .github/workflows 的 bot 分支，这类 PR 开不出来');
    await expect(orgPermResult).toContainText('Subscribe to events：勾选 Push');
    await expect(orgPermResult).toContainText('Subscribe to events：勾选 Release');
    await expect(orgPermResult).toContainText('绑定 push 的看板扩展不会在分支推送时自动触发');
    await expect(orgPermResult).toContainText('Accept new permissions');
    await expect(orgPermResult.getByRole('link', { name: '打开 App 的 Permissions & events' })).toHaveAttribute(
      'href',
      'https://github.com/organizations/fixture/settings/apps/fixture-own-bot/permissions',
    );
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    orgAppPermissions = { ...orgAppPermissions, workflows: 'write' };
    orgAppEvents = [...orgAppEvents, 'check_run', 'check_suite', 'status', 'workflow_run', 'push', 'release'];
    await page.getByTestId('org-app-check-perm-btn').click();
    await expect(orgPermResult).toContainText('App 权限和事件订阅齐全，覆盖全部功能。');

    // Sync single org App so repos 101 & 103 become covered by the new org App!
    await page.getByTestId('org-app-sync-btn').click();
    await expect(page.locator('#settings-panel')).toContainText('安装列表已同步：当前在本组织覆盖 2 个仓库');
    const orgAppRow = copyGet(store2, "SELECT id FROM accounts WHERE scope_owner_id='10'");
    expect(orgAppRow).toBeTruthy();

    // 3) Self-start pending repo fixture/project-103 from #/projects choosing the new org-exclusive App!
    await page.goto(appBase + '/#/projects');
    const pending103 = page.locator('[data-key="pending:103"]');
    await expect(pending103).toBeVisible();
    await pending103.getByTestId('self-start-btn').click();
    const selfStartDialog = page.locator('#self-start-view');
    await expect(selfStartDialog).toBeVisible();
    await page.getByTestId('self-start-account-select').selectOption(orgAppRow.id);
    await page.getByTestId('self-start-submit').click();
    await expect(selfStartDialog).toBeHidden();
    expect(copyGet(store2, "SELECT account_id FROM repositories WHERE id='103'").account_id).toBe(orgAppRow.id);

    // 4) Switch project 103 in #/projects/103/members?tab=account back to Platform Shared App, and confirm #/projects/103/admin stays inaccessible!
    await page.goto(appBase + '/#/projects/103/members?tab=account');
    const projectAccountCard = page.getByTestId('project-account-card');
    await expect(projectAccountCard).toBeVisible();
    await expect(projectAccountCard).toContainText('Fixture 专属 App');
    await page.getByTestId('project-account-switch-select').selectOption(f.a.id);
    await page.getByTestId('project-account-switch-submit').click();
    await page.locator('dialog.confirm-dialog').getByRole('button', { name: '确认切换', exact: true }).click();
    await expect(page.locator('#project-page .view-success.flash')).toContainText('处理账号已切换');
    expect(copyGet(store2, "SELECT account_id FROM repositories WHERE id='103'").account_id).toBe(f.a.id);

    // Legacy #/projects/103/admin redirects cleanly to #/projects/103/basic (danger actions read-only),
    // and super-admin-only #/settings/users shows settings-forbidden without restricted API calls.
    await page.goto(appBase + '/#/projects/103/admin');
    await expect(page).toHaveURL(/#\/projects\/103\/basic$/);
    await expect(page.getByTestId('project-danger-readonly')).toBeVisible();
    await page.goto(appBase + '/#/settings/users');
    await expect(page.getByTestId('settings-forbidden')).toBeVisible();

    // 5) Org-wide batch migration on #/settings/github (legacy #/identity/github-apps redirects): move 101 & 103 to Fixture 专属 App, then offboard & delete it!
    await page.goto(appBase + '/#/identity/github-apps');
    await expect(page).toHaveURL(/#\/settings\/github$/);
    const orgBatch = page.getByTestId('org-batch-migrate');
    await expect(orgBatch).toBeVisible();
    await page.getByTestId('org-batch-migrate-target').selectOption(orgAppRow.id);
    await page.getByTestId('org-batch-migrate-submit').click();
    await page.locator('dialog.confirm-dialog').getByRole('button', { name: '确认迁移', exact: true }).click();
    await expect(page.locator('#settings-panel')).toContainText('已原子迁移 2 个项目');
    expect(copyGet(store2, "SELECT account_id FROM repositories WHERE id='101'").account_id).toBe(orgAppRow.id);
    expect(copyGet(store2, "SELECT account_id FROM repositories WHERE id='103'").account_id).toBe(orgAppRow.id);

    // Responsive 390x844 layout check on #/settings/github/org-apps/:id & #/projects/103/integrations (zero horizontal overflow).
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(appBase + '/#/identity/github-apps/' + encodeURIComponent(orgAppRow.id));
    await expect(page).toHaveURL(new RegExp('#/settings/github/org-apps/' + encodeURIComponent(orgAppRow.id) + '$'));
    await expect(page.getByTestId('org-github-app-detail')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // Offboard all projects from org App detail -> Platform Shared App, then delete org App!
    await page.getByTestId('org-app-batch-migrate-target').selectOption(f.a.id);
    await page.getByTestId('org-app-batch-migrate-submit').click();
    await page.locator('dialog.confirm-dialog').getByRole('button', { name: '确认迁移', exact: true }).click();
    await expect(page.locator('#settings-panel')).toContainText('已原子迁移 2 个项目');
    await page.getByTestId('org-app-delete-btn').click();
    await page.locator('dialog.confirm-dialog').getByRole('button', { name: '确认删除', exact: true }).click();
    await expect(page.getByTestId('org-github-apps-console')).toBeVisible();
    expect(copyGet(store2, 'SELECT 1 FROM accounts WHERE id=?', orgAppRow.id)).toBeUndefined();

    await page.goto(appBase + '/#/projects/103/members?tab=account');
    await expect(page.getByTestId('project-account-card')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    expect(errors).toEqual([]);
  } finally {
    if (cp2Server) await new Promise(r => { cp2Server.close(r); cp2Server.closeAllConnections(); });
    if (store2) await store2.closeAsync();
    await f.close().catch(() => {});
  }
});
