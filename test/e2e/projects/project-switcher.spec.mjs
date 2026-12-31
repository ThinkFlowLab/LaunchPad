import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { switchConsoleProject } from '../helpers/console-scope-picker.mjs';
import { selectLocale } from '../helpers/console-navigation.mjs';
import { seed } from '../../fixtures/store.mjs';

const trigger = page => page.locator('.console-scope-trigger:visible');
const options = page => page.locator('#console-scope-projects [role=option]');
async function login(page, h, password, hash = '#/projects', username = 'administrator') {
  await page.goto(h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('#access')).toBeHidden();
  await expect(trigger(page)).toBeVisible();
}
async function fixture() {
  const h = await harness(), { admin, password } = await setup(h), a = await account(admin);
  for (const id of ['101', '202', '303']) await repository(admin, a.id, id);
  for (const [id, name] of [['101', 'alpha/a-repository-with-a-name-longer-than-forty-characters'], ['202', 'beta/bravo'], ['303', 'alpha/charlie']]) {
    await seed(h.store, 'UPDATE repositories SET full_name=? WHERE id=?', name, id);
    await seed(h.store, 'UPDATE installed_repositories SET full_name=?, owner_login=? WHERE repository_id=?', name, name.split('/')[0], id);
  }
  await admin('/api/repositories/202/policy', 'PATCH', { enabled: false });
  return { h, admin, password };
}
const noOverflow = async page => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

test('searchable scope list, long names, disabled state, keyboard and focus across desktop widths', async ({ page }) => {
  const { h, password } = await fixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, h, password, '#/projects/101/overview');
    for (const width of [1440, 1024, 768]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(trigger(page)).toHaveAttribute('title', 'alpha/a-repository-with-a-name-longer-than-forty-characters');
      const title = trigger(page).locator('strong'), organization = trigger(page).locator('small');
      await expect(organization).toHaveText('alpha');
      expect((await organization.boundingBox()).y).toBeGreaterThan((await title.boundingBox()).y);
      expect(await title.evaluate(node => getComputedStyle(node).whiteSpace)).toBe('nowrap');
      await noOverflow(page);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await trigger(page).click();
    const search = page.getByRole('combobox', { name: '搜索项目或组织' });
    await expect(search).toBeFocused();
    await expect(trigger(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByRole('listbox').getByRole('option').first()).toHaveText('全部项目');
    await expect(page.locator('#console-scope-org-0-label')).toHaveText('alpha · 2');
    await expect(page.locator('#console-scope-org-1-label')).toHaveText('beta · 1');
    await expect(options(page).locator('.console-scope-name')).toHaveText(['a-repository-with-a-name-longer-than-forty-characters', 'charlie', 'bravo']);
    await expect(options(page).filter({ hasText: 'bravo' })).toContainText('已停用');
    await expect(options(page).locator('[data-permission], .console-nav-badge')).toHaveCount(0);
    await expect(page.locator('#console-scope-footer a')).toHaveText(['管理所有项目 →']);
    await search.fill('ALPHA/CHAR');
    await expect(options(page)).toHaveText(['charlie']);
    await expect(page.locator('#console-scope-recent')).toHaveCount(0);
    await expect(page.getByRole('listbox').getByRole('option').first()).toHaveText('全部项目');
    await search.fill('no-such-project');
    await expect(page.getByRole('status').filter({ hasText: '没有匹配的项目' })).toBeVisible();
    await expect(page.locator('#console-scope-projects [role=group]')).toHaveCount(0);
    await search.fill('BRAVO');
    await page.keyboard.press('ArrowDown');
    const active = await search.getAttribute('aria-activedescendant');
    await expect(page.locator('#' + active)).toHaveAttribute('data-project-id', '202');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#\/projects\/202\/overview$/);
    await trigger(page).click(); await page.keyboard.press('Escape');
    await expect(trigger(page)).toBeFocused();
    await expect(trigger(page)).toHaveAttribute('aria-expanded', 'false');
    await trigger(page).click(); await expect(search).toBeFocused();
    await page.locator('#project-page .project-head h1').click(); await expect(page.locator('#console-scope-picker')).not.toBeVisible();
    // Choosing the current row only closes: no re-render, navigation or extra project read.
    let reads = 0; page.on('request', request => { if (new URL(request.url()).pathname === '/api/repositories/202') reads++; });
    await switchConsoleProject(page, '202'); expect(reads).toBe(0);
    await trigger(page).click(); await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#console-scope-picker')).not.toBeVisible();
    await expect(trigger(page)).toHaveAttribute('aria-expanded', 'false');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await selectLocale(page, 'English');
    // #1060: the name is now computed from the trigger's content (org then repository, as drawn), not from an aria-label.
    await expect(trigger(page)).toHaveAccessibleName('Switch project: bravo beta');
    await trigger(page).click();
    await expect(page.locator('#console-scope-projects').getByRole('option', { name: 'Project: beta/bravo · Disabled', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('switching scope preserves each page type and keeps global and personal settings reachable', async ({ page }) => {
  const { h, password } = await fixture();
  const accounts = Promise.withResolvers();
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.route('**/api/accounts', async route => { await accounts.promise; await route.continue(); }, { times: 1 });
    await login(page, h, password, '#/management');
    // The signed-in shell is interactive while the initial account read is still pending.
    // Hold a single press across the redraw that replaces the project count inside the button.
    await trigger(page).hover();
    await page.mouse.down();
    accounts.resolve();
    await expect(trigger(page)).toContainText('3 个项目');
    await page.mouse.up();
    await page.getByRole('option', { name: '项目：alpha/charlie', exact: true }).click();
    await expect(page).toHaveURL(h.admin + '/#/projects/303/management');
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase) VALUES('switch-task','101','review.issue','failed','scope task','model')");
    for (const [from, expected] of [
      ['#/projects/101/inbox', '#/projects/202/inbox'], ['#/projects/101/new-task', '#/projects/202/new-task'],
      ['#/projects/101/overview', '#/projects/202/overview'], ['#/projects/101/roles', '#/projects/202/roles'],
      ['#/projects/101/release', '#/projects/202/release'], ['#/projects/101/knowledge', '#/projects/202/knowledge'],
      ['#/projects/101/menu', '#/projects/202/overview'], ['#/tasks/switch-task', '#/projects/202/overview'],
      ['#/identity', '#/projects/202/overview'], ['#/settings/users', '#/projects/202/overview'],
      ['#/more', '#/projects/202/overview'], ['#/conversations', '#/projects/202/overview']
    ]) {
      // The unscoped destinations inherit 101, so choosing 202 really changes scope for every row in this table.
      await page.goto(h.admin + '/#/projects/101/overview');
      await expect(trigger(page)).toHaveAttribute('data-project-id', '101');
      await page.goto(h.admin + '/' + from);
      await expect(trigger(page)).toBeVisible();
      if (from.startsWith('#/tasks')) await expect(page.locator('#task-view')).toBeVisible();
      await switchConsoleProject(page, '202');
      await expect(page).toHaveURL(h.admin + '/' + expected);
      await expect(trigger(page)).toHaveAttribute('data-project-id', '202');
    }
    for (const [from, expected] of [['#/projects/202/inbox', '#/inbox'], ['#/projects/202/new-task', '#/new-task'], ['#/projects/202/roles', '#/projects']]) {
      await page.goto(h.admin + '/' + from); await switchConsoleProject(page, '');
      await expect(page).toHaveURL(h.admin + '/' + expected);
      await expect(trigger(page)).toHaveAttribute('data-project-id', '');
    }
  } finally { accounts.resolve(); await h.stop(); }
});

test('recent projects survive refresh, cap at five, filter revoked grants and isolate accounts', async ({ page }) => {
  const { h, admin, password } = await fixture();
  try {
    const a = (await admin('/api/accounts')).value.accounts[0];
    for (const id of ['404', '505', '606']) await repository(admin, a.id, id);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, h, password);
    for (const id of ['101', '202', '303', '404', '505', '606', '202']) {
      await page.goto(h.admin + `/#/projects/${id}/overview`);
      await expect(trigger(page)).toHaveAttribute('data-project-id', id);
    }
    await page.reload(); await trigger(page).click();
    const recent = page.locator('#console-scope-recent [role=option]');
    await expect(recent).toHaveCount(5);
    expect(await recent.evaluateAll(nodes => nodes.map(node => node.dataset.projectId))).toEqual(['202', '606', '505', '404', '303']);
    await page.keyboard.press('Escape');
    // A separate account has no recent projects until it visits one.
    const memberPassword = testPassword();
    const member = await admin('/api/users', 'POST', { username: 'scope-member', password: memberPassword, repository_ids: ['101', '202', '303'] });
    await page.locator('#logout').click();
    await login(page, h, memberPassword, '#/projects', 'scope-member'); await trigger(page).click();
    await expect(page.locator('#console-scope-recent')).toHaveCount(0);
    await expect(page.locator('#console-scope-footer a')).toHaveText(['管理所有项目 →']);
    await page.keyboard.press('Escape');
    for (const id of ['101', '202', '303']) {
      await page.goto(h.admin + `/#/projects/${id}/overview`);
      await expect(trigger(page)).toHaveAttribute('data-project-id', id);
    }
    await admin('/api/project-admin-assignments', 'PUT', { user_id: member.value.user.id, repository_ids: ['101', '303'] });
    await page.reload(); await trigger(page).click();
    expect(await recent.evaluateAll(nodes => nodes.map(node => node.dataset.projectId))).toEqual(['303', '101']);
    await expect(page.locator('#console-scope-projects [data-project-id="202"]')).toHaveCount(0);
  } finally { await h.stop(); }
});

test('mobile range bar stays visible on board, inbox and projects; drawer is searchable and touch sized', async ({ page }) => {
  const { h, password } = await fixture();
  try {
    await login(page, h, password);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      for (const hash of ['#/projects', '#/projects/101/inbox', '#/projects/101/overview']) {
        await page.goto(h.admin + '/' + hash);
        await expect(page.locator('#console-mobile-project')).toBeVisible();
        await expect(page.locator('#console-mobile-nav')).toBeVisible();
        await noOverflow(page);
      }
      await trigger(page).click();
      const search = page.getByRole('combobox', { name: '搜索项目或组织' });
      await expect(search).toBeFocused();
      const box = await page.locator('#console-scope-picker').boundingBox();
      expect(box.x).toBe(0); expect(box.y).toBe(0); expect(box.width).toBe(width); expect(box.height).toBe(844);
      expect(await search.evaluate(node => parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(16);
      expect(await page.getByRole('listbox').getByRole('option').evaluateAll(nodes => nodes.every(node => node.getBoundingClientRect().height >= 44))).toBe(true);
      await noOverflow(page);
      await search.fill('beta');
      await expect(options(page)).toHaveCount(1);
      await options(page).first().click();
      await expect(page).toHaveURL(/#\/projects\/202\/overview$/);
      await trigger(page).click(); await page.keyboard.press('Escape'); await expect(trigger(page)).toBeFocused();
    }
  } finally { await h.stop(); }
});

test('command palette owns Ctrl+K in text fields while modal dialogs keep their keys', async ({ page }) => {
  const { h, password } = await fixture();
  try {
    await login(page, h, password, '#/management');
    const palette = page.locator('#command-palette');
    const message = page.getByRole('textbox', { name: '管理消息', exact: true });
    await message.fill('keep typing'); await message.focus(); await page.keyboard.press('Control+k');
    await expect(palette).toBeVisible();
    await expect(page.locator('#command-palette-input')).toBeFocused();
    await expect(page.locator('#console-scope-picker')).not.toBeVisible();
    await page.keyboard.press('Escape');
    await expect(palette).toBeHidden();
    await expect(message).toBeFocused(); await expect(message).toHaveValue('keep typing');
    await page.evaluate(() => {
      const modal = document.createElement('dialog'); modal.id = 'shortcut-test-modal';
      modal.innerHTML = '<input aria-label="modal input">'; document.body.append(modal); modal.showModal();
      modal.querySelector('input').focus();
    });
    await page.keyboard.press('Control+k');
    await expect(palette).toBeHidden();
    await expect(page.locator('#console-scope-picker')).not.toBeVisible();
    await expect(page.locator('#shortcut-test-modal')).toBeVisible();
    await expect(page.locator('#shortcut-test-modal input')).toBeFocused();
  } finally { await h.stop(); }
});

test.describe('scope-picker-accessible-name', () => {
  // #1060: the console project switcher carried an `aria-label` ("切换项目：全部项目") while its visible text also holds
  // the mark (⊞ / A), the project or "3 个项目", and the arrow (⌄) — axe `label-content-name-mismatch` (serious,
  // WCAG 2.5.3) on `#console-project` (1440) and `#console-mobile-project` (390), one violation per page.
  //
  // This repository has no axe-core dependency (same constraint #883 worked under), so the regression encodes the rule
  // instead of adding one: with a non-empty `aria-label` the accessible name must contain the element's visible text.
  // The decorative spans keep `aria-hidden="true"` in the product, but axe counts their glyphs as visible text, so the
  // check keeps them too — that is exactly why the label has to go instead of growing longer.
  const nameMismatch = selector => page => page.evaluate((selector) => {
    const el = document.querySelector(selector);
    if (!el) return { selector, present: false };
    const normalize = value => (value || '').replace(/\s+/g, ' ').trim();
    const label = (el.getAttribute('aria-label') || '').trim();
    const visible = normalize(el.innerText);
    return {
      selector,
      present: true,
      label,
      visible,
      violations: label && !normalize(label).toLowerCase().includes(visible.toLowerCase()) ? 1 : 0,
    };
  }, selector);

  const triggers = { 390: '#console-mobile-project', 1440: '#console-project' };
  const routes = ['#/settings/storage', '#/projects'];

  test('#1060 项目切换器的可访问名包含可见文字：1440/390 的 storage 与 projects 上 label-content-name-mismatch 为 0', async ({ page }) => {
    test.setTimeout(90000);
    const h = await harness(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { admin, password } = await setup(h);
      const owner = await account(admin);
      for (const id of ['101', '202', '303']) await repository(admin, owner.id, id);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(h.admin + '/#/projects');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.locator('#access')).toBeHidden();

      // One reading per viewport and route: the failing lines name the aria-label axe compared the visible text against.
      const readings = [];
      for (const [width, selector] of Object.entries(triggers)) {
        for (const route of routes) {
          await page.setViewportSize({ width: Number(width), height: 900 });
          await page.goto(h.admin + '/' + route);
          await expect(page.locator(selector)).toBeVisible();
          const reading = await nameMismatch(selector)(page);
          readings.push({ width, route, present: reading.present, label: reading.label, visible: reading.visible, violations: reading.violations });
        }
      }
      expect(readings.map(({ width, route, present, label, violations }) => ({ width, route, present, label, violations }))).toEqual([
        { width: '390', route: '#/settings/storage', present: true, label: '', violations: 0 },
        { width: '390', route: '#/projects', present: true, label: '', violations: 0 },
        { width: '1440', route: '#/settings/storage', present: true, label: '', violations: 0 },
        { width: '1440', route: '#/projects', present: true, label: '', violations: 0 },
      ]);

      for (const [width, selector] of Object.entries(triggers)) {
        for (const route of routes) {
          await page.setViewportSize({ width: Number(width), height: 900 });
          await page.goto(h.admin + '/' + route);
          const trigger = page.locator(selector);
          await expect(trigger).toBeVisible();

          // Content naming starts with the visible label and still contains what the user reads.
          await expect(trigger).toHaveAccessibleName(/切换项目：/);
          await expect(trigger).toHaveAccessibleName(/全部项目/);
          await expect(trigger).toHaveAccessibleName(/3 个项目/);
          // The "切换项目：" word is for screen readers only; sighted users keep the same two-line trigger.
          const prefix = trigger.locator('.sr-only');
          await expect(prefix).toHaveCount(1);
          await expect(prefix).toHaveText('切换项目：');
          expect(await prefix.evaluate(node => [getComputedStyle(node).width, getComputedStyle(node).height, getComputedStyle(node).overflow])).toEqual(['1px', '1px', 'hidden']);
          // No layout movement: the page stays inside the viewport at both widths.
          expect([width, route, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)]).toEqual([width, route, true]);
        }
      }
      expect(errors).toEqual([]);
    } finally { await h.stop(); }
  });
});

test('非超管用户在项目切换器、全部项目列表、左下角浮层、只读公开看板页与移动端菜单看到准确的分项目角色与来源', async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin } = await setup(h);
    const a = await account(admin);
    for (const [id, name] of [['101', 'acme/admin-repo'], ['102', 'acme/member-repo'], ['103', 'acme/reader-repo']]) {
      await repository(admin, a.id, id);
      await seed(h.store, 'UPDATE repositories SET full_name=? WHERE id=?', name, id);
      await seed(h.store, 'UPDATE installed_repositories SET full_name=?, owner_login=? WHERE repository_id=?', name, 'acme', id);
    }
    const memberPassword = testPassword();
    const created = await admin('/api/users', 'POST', {
      username: 'mixed-user',
      password: memberPassword,
      role: 'project_admin',
      repository_ids: ['101'],
    });
    const userId = created.value.user.id;
    const now = Date.now();
    const instRef = 'github.com/1/1001';
    await seed(
      h.store,
      "INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at) VALUES('ext-mixed',?,'github','github.com','oauth','10','9001','mixed-user','active',?)",
      userId, now,
    );
    await seed(
      h.store,
      "INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,target_login,repository_selection,status,completeness,revision,scope_pending,updated_at) VALUES(?,'github.com','1','1001',?,'10','Organization','acme','all','active','complete',1,0,?)",
      instRef, a.id, now,
    );
    for (const [id, name] of [['101', 'acme/admin-repo'], ['102', 'acme/member-repo'], ['103', 'acme/reader-repo']]) {
      await seed(
        h.store,
        "INSERT INTO installation_repositories(installation_ref,repository_id,full_name,owner_id,owner_login,private,present) VALUES(?,?,?,'10','acme',0,1)",
        instRef, id, name,
      );
    }
    await seed(
      h.store,
      "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at,installation_ref,installation_revision) VALUES('g-mix-102',?,'github.com:10','102','project','project_member',?,'github_derived',NULL,'direct','repository_write',?,?,1)",
      userId, JSON.stringify(['tasks.read', 'tasks.write']), now, instRef,
    );
    await seed(
      h.store,
      "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at,installation_ref,installation_revision) VALUES('g-mix-103',?,'github.com:10','103','project','project_reader',?,'github_derived',NULL,'direct','repository_read',?,?,1)",
      userId, JSON.stringify(['tasks.read']), now, instRef,
    );
    await h.store.directory.refresh();

    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, h, memberPassword, '#/projects', 'mixed-user');

    // Bottom-left account chip displays honest cross-project summary instead of blanket 项目管理员.
    await expect(page.locator('#who .current-user-role')).toHaveText('管理 1 / 共 3 项');

    // Project list shows per-project role badges, accurate manual source, and filters by role server-side.
    await expect(page.locator('#rows .project-list-row')).toHaveCount(3);
    await expect(page.locator('#rows .role-pill[data-role="project_admin"]')).toHaveText('项目管理员');
    await expect(page.locator('#rows .project-list-row[data-repository-id="101"] .project-role-source')).toHaveText('管理员手动授权');
    await expect(page.locator('#rows .role-pill[data-role="project_member"]')).toHaveText('项目成员');
    await expect(page.locator('#rows .role-pill[data-role="project_reader"]')).toHaveText('项目读者');
    const filtersFold = page.getByTestId('project-filters-fold');
    await filtersFold.locator('summary').click();
    await page.locator('#role-filter').selectOption('member');
    await expect(page.locator('#rows .project-list-row')).toHaveCount(1);
    await expect(page.locator('#rows .project-list-row')).toContainText('acme/member-repo');
    await page.locator('#role-filter').selectOption('');
    await expect(page.locator('#rows .project-list-row')).toHaveCount(3);

    // Top-left scope picker dropdown shows per-project short role pills and accessible names.
    await trigger(page).click();
    const memberOption = page.locator('#console-scope-list [data-project-id="102"]').first();
    await expect(page.locator('#console-scope-list [data-project-id="101"] .console-scope-option-role')).toHaveText('管理员');
    await expect(page.locator('#console-scope-list [data-project-id="102"] .console-scope-option-role')).toHaveText('成员');
    await expect(page.locator('#console-scope-list [data-project-id="103"] .console-scope-option-role')).toHaveText('读者');
    await expect(memberOption).toHaveAttribute('aria-label', /项目成员/);
    await memberOption.click();

    // Navigating to project board settings as project_member displays role pill, single contextual read-only banner, and bottom-left role popover.
    await page.goto(h.admin + '/#/projects/102/integrations?tab=board');
    const triggerRolePill = page.locator('#console-project .console-scope-role');
    await expect(triggerRolePill).toHaveText('成员');
    const [triggerBox, pillBox] = await Promise.all([page.locator('#console-project').boundingBox(), triggerRolePill.boundingBox()]);
    expect(Boolean(triggerBox && pillBox && pillBox.width > 0 && pillBox.x >= triggerBox.x && (pillBox.x + pillBox.width) <= (triggerBox.x + triggerBox.width))).toBe(true);
    const roBanner = page.getByTestId('project-board-readonly');
    await expect(roBanner).toBeVisible();
    await expect(roBanner).toContainText('你在 acme/member-repo 的当前角色为「项目成员」（GitHub Write / Maintain 协作者）');
    await expect(roBanner).toContainText('公开看板配置与项目管理周报编辑为只读');
    await expect(roBanner.locator('a[href="#/identity"]')).toBeVisible();
    await expect(page.getByText('当前账号仅有只读权限，无法修改项目看板配置。')).toHaveCount(0);

    await page.locator('#who').click();
    const popover = page.getByTestId('console-role-popover');
    await expect(popover).toBeVisible();
    await expect(popover).toContainText('普通账号（按项目授权）');
    await expect(popover).toContainText('acme/member-repo');
    await expect(popover).toContainText('项目成员');
    await expect(popover).toContainText('管理员 1');
    await expect(popover).toContainText('成员 1');
    await expect(popover).toContainText('读者 1');
    await expect(popover.locator('a[href="#/identity"]')).toBeVisible();
    await noOverflow(page);
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();

    // Mobile 390px: scope trigger carries role pill and account menu shows account summary + current project role.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#console-mobile-project .console-scope-role')).toHaveText('成员');
    await page.locator('#console-account').click();
    await expect(page.locator('#console-account-role')).toHaveText('管理 1 / 共 3 项');
    await expect(page.locator('#console-account-project-role')).toBeVisible();
    await expect(page.locator('#console-account-project-role')).toContainText('member-repo');
    await expect(page.locator('#console-account-project-role')).toContainText('项目成员');
    await noOverflow(page);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});
