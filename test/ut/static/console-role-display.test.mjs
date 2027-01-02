import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';
import { readConsoleScriptSync } from '../../../dist/console/modules.js';

function textOf(node) {
  if (!node) return '';
  return [node.textContent || '', ...(node.children || []).map(textOf)].join(' ');
}

function makePage(handler = () => [200, {}]) {
  const page = loadConsole([
    'static/app.js',
    'static/views.js',
    'static/project.js',
    'static/scope-picker.js',
  ], handler);
  page.run(`
    class ResizeObserver { observe() {} disconnect() {} }
    this.ResizeObserver = ResizeObserver;
    var syncProjectAiCounts = () => {};
    const htmlRoot = $('tabs').parentElement;
    htmlRoot.append(document.body);
    const origGetById = document.getElementById.bind(document);
    document.getElementById = id => document.querySelector('#' + id) || origGetById(id);
    const header = document.createElement('header');
    const brand = element('div', 'launchpad', 'brand');
    brand.cloneNode = () => element('div', 'launchpad', 'brand');
    header.append(brand);
    const skip = element('a', 'skip', 'skip-link');
    document.body.append(header, skip);
  `);
  page.run(readConsoleScriptSync('static/shell.js'));
  page.run(`$('console-scope-search').value = '';`);
  return page;
}

describe('console per-project role display (Option A)', () => {
  test('currentRoleText reports honest account-level summary instead of blanket 项目管理员', () => {
    const p = makePage();
    p.run(`
      me = { id: 'u1', role: 'project_admin', username: 'alice', csrf_token: 't' };
      repositories = [];
      scopePickerRepositoriesOwner = null;
    `);
    assert.equal(p.run('currentRoleText()'), '普通账号');

    p.run(`scopePickerRepositoriesOwner = 'u1';`);
    assert.equal(p.run('currentRoleText()'), '普通账号 · 暂无项目');

    p.run(`
      repositories = [
        { id: '1', full_name: 'org/repo-a', my_role: 'project_admin', my_role_sources: ['manual'], can_configure: true, can_write_tasks: true },
        { id: '2', full_name: 'org/repo-b', my_role: 'project_member', my_role_sources: ['github_derived'], can_configure: false, can_write_tasks: true },
        { id: '3', full_name: 'org/repo-c', my_role: 'project_reader', my_role_sources: ['github_derived'], can_configure: false, can_write_tasks: false },
      ];
    `);
    assert.equal(p.run('currentRoleText()'), '管理 1 / 共 3 项');

    p.run(`
      repositories = [
        { id: '2', full_name: 'org/repo-b', my_role: 'project_member', my_role_sources: ['github_derived'], can_configure: false, can_write_tasks: true },
      ];
    `);
    assert.equal(p.run('currentRoleText()'), '成员 · 1 个项目');

    p.run(`
      repositories = [
        { id: '3', full_name: 'org/repo-c', my_role: 'project_reader', my_role_sources: ['github_derived'], can_configure: false, can_write_tasks: false },
      ];
    `);
    assert.equal(p.run('currentRoleText()'), '只读 · 1 个项目');

    p.run(`me = { id: 'u0', role: 'super_admin', username: 'admin', csrf_token: 't' };`);
    assert.equal(p.run('currentRoleText()'), '管理员');
  });

  test('formatRoleSources distinguishes manual admin assignment and project-admin delegation in both locales', () => {
    const p = makePage();
    assert.equal(p.run(`formatRoleSources(['manual'], 'project_admin')`), '管理员手动授权');
    assert.equal(p.run(`formatRoleSources(['explicit_delegation'], 'delegated')`), '项目管理员委派授权');
    p.run(`setLocale('en');`);
    assert.equal(p.run(`formatRoleSources(['manual'], 'project_admin')`), 'Assigned manually by administrator');
    assert.equal(p.run(`formatRoleSources(['explicit_delegation'], 'delegated')`), 'Delegated by project administrator');
  });

  test('scope picker trigger and dropdown options display per-project effective role badges and accessible names', () => {
    const p = makePage();
    p.run(`
      me = { id: 'u1', role: 'project_admin', username: 'alice', csrf_token: 't' };
      scopePickerRepositoriesOwner = 'u1';
      repositories = [
        { id: '10', full_name: 'openJiuwen-ai/sciencediscovery', enabled: 1, my_role: 'project_member', my_role_sources: ['github_derived'], can_configure: false, can_write_tasks: true },
        { id: '11', full_name: 'openJiuwen-ai/bot-demo', enabled: 1, my_role: 'project_admin', my_role_sources: ['manual'], can_configure: true, can_write_tasks: true },
        { id: '12', full_name: 'openJiuwen-ai/docs-site', enabled: 1, my_role: 'project_reader', my_role_sources: ['github_derived'], can_configure: false, can_write_tasks: false },
      ];
      location.hash = '#/projects/10/integrations?tab=board';
      syncConsoleScope();
      syncScopePicker();
    `);
    const trigger = p.$('console-project');
    assert.match(textOf(trigger), /sciencediscovery/);
    assert.match(textOf(trigger), /openJiuwen-ai/);
    const triggerBadge = trigger.querySelector('.console-scope-role');
    assert.ok(triggerBadge, 'active project trigger renders role pill');
    assert.equal(triggerBadge.textContent, '成员');
    assert.equal(triggerBadge.dataset.role, 'project_member');

    const options = [...p.$('console-scope-list').querySelectorAll('[role=option]')];
    const byId = new Map(options.map(el => [el.dataset.projectId, el]));
    assert.equal(byId.get('10').querySelector('.console-scope-option-role')?.textContent, '成员');
    assert.equal(byId.get('11').querySelector('.console-scope-option-role')?.textContent, '管理员');
    assert.equal(byId.get('12').querySelector('.console-scope-option-role')?.textContent, '读者');
    assert.equal(byId.get('10').getAttribute('aria-label'), '项目：openJiuwen-ai/sciencediscovery · 项目成员');
    assert.equal(byId.get('11').getAttribute('aria-label'), '项目：openJiuwen-ai/bot-demo · 项目管理员');
    assert.equal(byId.get('12').getAttribute('aria-label'), '项目：openJiuwen-ai/docs-site · 项目读者');
  });

  test('bottom-left role popover updates aria-label on locale switch and projectReadOnlyBanner states real role and source', () => {
    const p = makePage();
    p.run(`
      me = { id: 'u1', role: 'project_admin', username: 'zhaozhaozz', github: { login: 'zhaozhaozz', avatar_url: '' }, csrf_token: 't' };
      scopePickerRepositoriesOwner = 'u1';
      repositories = [
        { id: '10', full_name: 'openJiuwen-ai/sciencediscovery', enabled: 1, my_role: 'project_member', my_role_sources: ['github_derived'], can_configure: false, can_write_tasks: true },
        { id: '11', full_name: 'openJiuwen-ai/bot-demo', enabled: 1, my_role: 'project_admin', my_role_sources: ['manual'], can_configure: true, can_write_tasks: true },
      ];
      current = { id: '10', repository: { id: '10', full_name: 'openJiuwen-ai/sciencediscovery' }, myRole: 'project_member', myRoleSources: ['github_derived'], canConfigure: false, canWriteTasks: true };
      location.hash = '#/projects/10/integrations?tab=board';
      syncConsoleScope();
      renderCurrentUser();
      setRolePopover(true);
    `);
    const popover = p.$('console-role-popover');
    assert.equal(popover.hidden, false);
    assert.equal(popover.getAttribute('aria-label'), '我的角色与权限');
    assert.equal(popover.getAttribute('data-i18n'), 'role.popover.title');
    assert.equal(popover.getAttribute('data-i18n-attr'), 'aria-label');
    const popoverText = textOf(popover);
    assert.match(popoverText, /@zhaozhaozz/);
    assert.match(popoverText, /普通账号（按项目授权）/);
    assert.match(popoverText, /openJiuwen-ai\/sciencediscovery/);
    assert.match(popoverText, /项目成员/);
    assert.match(popoverText, /GitHub Write \/ Maintain 协作者/);
    assert.match(popoverText, /管理员 1/);
    assert.match(popoverText, /成员 1/);

    p.run(`setLocale('en'); syncRolePopover();`);
    assert.equal(popover.getAttribute('aria-label'), 'My roles and access');

    p.run(`setLocale('zh-CN');`);
    const banner = p.run(`projectReadOnlyBanner('公开看板配置与项目管理周报编辑', { testId: 'project-board-readonly' })`);
    assert.equal(banner.dataset.testid, 'project-board-readonly');
    const bannerText = textOf(banner);
    assert.match(bannerText, /你在 openJiuwen-ai\/sciencediscovery 的当前角色为「项目成员」（GitHub Write \/ Maintain 协作者）/);
    assert.match(bannerText, /公开看板配置与项目管理周报编辑为只读/);
    assert.equal(banner.querySelector('a.settings-readonly-link')?.href, '#/identity');
  });
});
