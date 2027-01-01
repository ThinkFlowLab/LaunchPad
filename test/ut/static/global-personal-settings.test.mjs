import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = [
  'static/app.js',
  'static/views.js',
  'static/costs.js',
  'static/project.js',
  'static/settings.js',
  'static/onboarding.js',
  'static/channel-console.js',
  'static/identity.js',
  'static/org-github-apps.js',
  'static/feishu-setup.js',
];

const textOf = node => [node.textContent, ...node.children.flatMap(textOf)].join(' ');
const clone = value => JSON.parse(JSON.stringify(value));

test('System Settings exposes 10 pages across 3 groups for super_admin and filters categories by capability for other roles', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  page.run("me = { id: 'u1', role: 'super_admin', csrf_token: 'csrf' };");
  assert.deepEqual(
    clone(page.run('visibleSettingsGroups()')),
    [
      ['连接与接入', [['access', '公网接入'], ['github', 'GitHub 接入'], ['feishu', '飞书接入']]],
      ['模型、助手与算力', [['models', '共享模型'], ['assistant', '平台助手与记忆'], ['computers', '工作电脑与工具'], ['nodes', '计算节点与 SSH']]],
      ['治理与运维', [['organizations', '组织与用户'], ['storage', '监控与存储'], ['feedback', '角色意见箱']]],
    ],
  );
  assert.equal(page.run('visibleSettingsSections().length'), 10);
  assert.equal(page.run('defaultSettingsAddress()'), '#/settings/access');
  assert.equal(page.run("visibleSettingsSections().some(([k]) => k === 'onboarding')"), false);

  // Regular project_admin without org app capabilities sees only 监控与存储 (1 group, 1 page); 公网接入 is super-admin-only.
  page.run("resetPersonalApps(); me = { id: 'u2', role: 'project_admin', csrf_token: 'csrf', can_manage_org_github_apps: false, can_manage_feishu_apps: false };");
  assert.deepEqual(
    clone(page.run('visibleSettingsGroups()')),
    [
      ['治理与运维', [['storage', '监控与存储']]],
    ],
  );
  assert.equal(page.run('hasAccessibleSystemSettings()'), true);
  assert.equal(page.run('defaultSettingsAddress()'), '#/settings/storage');

  // Project/org admin with org GitHub & Feishu capabilities sees GitHub 接入, 飞书接入 and 监控与存储 in System Settings nav.
  page.run("resetPersonalApps(); me = { id: 'u3', role: 'project_admin', csrf_token: 'csrf', can_manage_org_github_apps: true, can_manage_feishu_apps: true };");
  assert.deepEqual(
    clone(page.run('visibleSettingsGroups()')),
    [
      ['连接与接入', [['github', 'GitHub 接入'], ['feishu', '飞书接入']]],
      ['治理与运维', [['storage', '监控与存储']]],
    ],
  );
  assert.equal(page.run('defaultSettingsAddress()'), '#/settings/github');
});

test('a pending GitHub check adds the active settings category only after the current organization read grants access', async () => {
  for (const outcome of ['granted', 'denied', 'stale']) {
    const reply = Promise.withResolvers();
    const page = loadConsole(scripts, () => reply.promise);
    page.run(`me = { id: 'u2', role: 'project_admin', github_verification: { checked: 0, total: 1 },
      can_manage_org_github_apps: false, can_manage_feishu_apps: false };
      location.hash = '#/settings/github';`);
    const rendering = page.run('renderSettings(renderVersion)');
    const panel = page.$('settings-panel');
    const category = () => panel.querySelector('[data-testid=settings-nav-github]');
    assert.equal(category(), null);
    if (outcome === 'stale') page.run('renderVersion++');
    const allowed = outcome !== 'denied';
    reply.resolve([200, { can_manage: allowed, organizations: allowed
      ? [{ owner_id: '10', owner_login: 'fixture', app_count: 0, app_limit: 2 }] : [] }]);
    await rendering;
    assert.deepEqual(page.requests, ['GET /api/org-github-apps']);
    if (outcome === 'granted') {
      assert.ok(panel.querySelector('[data-testid=org-github-apps-console]'));
      assert.equal(category()?.getAttribute('aria-current'), 'page');
      assert.equal(category().href, '#/settings/github');
    } else {
      assert.equal(category(), null, outcome);
      assert.equal(page.run('canManageOrgGithubApps()'), false, outcome);
    }
  }
});

test('renderSettings renders forbidden state with zero restricted API reads when project_admin opens super-admin section', async () => {
  const page = loadConsole(scripts, (method, path) => {
    throw new Error(`Unexpected restricted read: ${method} ${path}`);
  });
  page.run("me = { id: 'u2', role: 'project_admin', csrf_token: 'csrf', can_manage_org_github_apps: false, can_manage_feishu_apps: false }; location.hash = '#/settings/models';");
  await page.run('renderSettings(renderVersion)');
  assert.equal(page.requests.length, 0);
  assert.ok(page.$('settings-panel').querySelector('[data-testid=settings-forbidden]'));
  assert.match(textOf(page.$('settings-panel')), /无权访问此系统设置/);

  // #/settings/access is also super-admin-only once external executors are removed.
  page.run("location.hash = '#/settings/access';");
  await page.run('renderSettings(renderVersion)');
  assert.equal(page.requests.length, 0);
  assert.ok(page.$('settings-panel').querySelector('[data-testid=settings-forbidden]'));
});

test('normalizeSettingsHash and settingsRoute preserve full backward compatibility for every legacy settings address', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  page.run("me = { id: 'u1', role: 'super_admin', csrf_token: 'csrf' };");
  const expected = [
    ['#/settings', '#/settings/access', { section: 'access', subtab: null, id: null }],
    ['#/settings/access?tab=external', '#/settings/access', { section: 'access', subtab: null, id: null }],
    ['#/settings/general', '#/settings/access', { section: 'access', subtab: null, id: null }],
    ['#/settings/accounts', '#/settings/github', { section: 'github', subtab: 'connections', id: null }],
    ['#/settings/installations', '#/settings/github', { section: 'github', subtab: 'connections', id: null }],
    ['#/settings/management-assistant', '#/settings/assistant', { section: 'assistant', subtab: 'role', id: null }],
    ['#/settings/service-roles', '#/settings/assistant', { section: 'assistant', subtab: 'role', id: null }],
    ['#/settings/models?tab=assistant', '#/settings/assistant', { section: 'assistant', subtab: 'role', id: null }],
    ['#/settings/models?tab=memory', '#/settings/assistant?tab=memory', { section: 'assistant', subtab: 'memory', id: null }],
    ['#/settings/memory-consolidation', '#/settings/assistant?tab=memory', { section: 'assistant', subtab: 'memory', id: null }],
    ['#/settings/computers?tab=assistant', '#/settings/assistant?tab=computers', { section: 'assistant', subtab: 'computers', id: null }],
    ['#/settings/assistant-computers', '#/settings/assistant?tab=computers', { section: 'assistant', subtab: 'computers', id: null }],
    ['#/settings/work-computers', '#/settings/computers', { section: 'computers', subtab: 'work', id: null }],
    ['#/settings/agent-tools', '#/settings/computers?tab=tools', { section: 'computers', subtab: 'tools', id: null }],
    ['#/settings/compute-nodes', '#/settings/nodes', { section: 'nodes', subtab: 'compute', id: null }],
    ['#/settings/ssh-targets', '#/settings/nodes?tab=ssh', { section: 'nodes', subtab: 'ssh', id: null }],
    ['#/settings/projects', '#/settings/organizations', { section: 'organizations', subtab: 'trusted', id: null }],
    ['#/settings/projects?tab=users', '#/settings/organizations?tab=users', { section: 'organizations', subtab: 'users', id: null }],
    ['#/settings/users', '#/settings/organizations?tab=users', { section: 'organizations', subtab: 'users', id: null }],
    ['#/settings/operations', '#/settings/storage', { section: 'storage', subtab: 'resources', id: null }],
    ['#/settings/storage?tab=resources', '#/settings/storage', { section: 'storage', subtab: 'resources', id: null }],
    ['#/settings/operations?tab=feedback', '#/settings/feedback', { section: 'feedback', subtab: null, id: null }],
  ];
  for (const [legacy, canonical, resolved] of expected) {
    assert.equal(page.run(`normalizeSettingsHash(${JSON.stringify(legacy)})`), canonical, legacy);
    assert.deepEqual(clone(page.run(`settingsRoute(${JSON.stringify(legacy)})`)), resolved, legacy);
    assert.deepEqual(clone(page.run(`settingsRoute(${JSON.stringify(canonical)})`)), resolved, canonical);
  }
  for (const [tabbed, resolved] of [
    ['#/settings/storage?tab=queues', { section: 'storage', subtab: 'queues', id: null }],
    ['#/settings/storage?tab=health', { section: 'storage', subtab: 'health', id: null }],
    ['#/settings/storage?tab=storage', { section: 'storage', subtab: 'storage', id: null }],
  ]) {
    assert.equal(page.run(`normalizeSettingsHash(${JSON.stringify(tabbed)})`), null, tabbed);
    assert.deepEqual(clone(page.run(`settingsRoute(${JSON.stringify(tabbed)})`)), resolved, tabbed);
  }
  // Detail addresses and onboarding steps remain intact without losing their id or step.
  for (const [detail, resolved] of [
    ['#/settings/accounts/acc-1', { section: 'github', subtab: 'accounts', id: 'acc-1' }],
    ['#/settings/installations/github.com/123/77', { section: 'github', subtab: 'installations', id: 'github.com/123/77' }],
    ['#/settings/github/org-apps/org-app-1', { section: 'github', subtab: 'org-apps', id: 'org-app-1' }],
    ['#/settings/users/user-9', { section: 'organizations', subtab: 'users', id: 'user-9' }],
    ['#/settings/feedback/fb-7', { section: 'feedback', subtab: null, id: 'fb-7' }],
    ['#/settings/onboarding/2', { section: 'onboarding', subtab: null, id: null }],
  ]) {
    assert.equal(page.run(`normalizeSettingsHash(${JSON.stringify(detail)})`), null, detail);
    assert.deepEqual(clone(page.run(`settingsRoute(${JSON.stringify(detail)})`)), resolved, detail);
  }
  for (const bad of ['#/settings/__proto__', '#/settings/constructor', '#/settings/does-not-exist', '#/settings/external']) {
    assert.deepEqual(clone(page.run(`settingsRoute(${JSON.stringify(bad)})`)), { section: 'access', subtab: null, id: null }, bad);
  }
  // For project_admin, bare #/settings normalizes to their first accessible category rather than super-admin-only access.
  page.run("resetPersonalApps(); me = { id: 'u2', role: 'project_admin', csrf_token: 'csrf', can_manage_org_github_apps: false, can_manage_feishu_apps: false };");
  assert.equal(page.run("normalizeSettingsHash('#/settings')"), '#/settings/storage');
});

test('route() redirects legacy dual-track routes (#/storage, #/identity/github-apps, #/identity/feishu-apps) into unified System Settings and treats #/external as unknown', async () => {
  const page = loadConsole(scripts, (method, path) => {
    if (path === '/api/storage') return [200, { refreshed_at: '2026-12-04T00:00:00Z', alerts: [], projects: [] }];
    if (path === '/api/org-github-apps') return [200, { organizations: [], public_origin_configured: false }];
    if (path === '/api/channels/setup') return [200, { platform: false, organizations: [], connectors: [], scopes: [] }];
    if (path.startsWith('/api/repositories')) return [200, { repositories: [], syncs: [] }];
    if (path === '/api/identity') return [200, { actor: {}, scopes: [], tenants: [], identities: [], github_connection: null }];
    if (path === '/api/auth/github/status') return [200, { enabled: false }];
    return [200, {}];
  });
  page.run(`
    $('list-panel').className = 'list-panel';
    history.replaceState = (_s, _t, url) => { location.hash = String(url); };
    var syncConsoleShell = () => {};
    var restoreConsolePosition = () => {};
    var announcePage = () => {};
    var renderConsolePage = () => { if (tab === 'not-found') renderNotFoundPage(); };
  `);

  page.run("me = { id: 'u2', role: 'project_admin', username: 'member', csrf_token: 'csrf', can_manage_org_github_apps: true, can_manage_feishu_apps: true };");

  page.run("location.hash = '#/storage';");
  await page.run('route()');
  assert.equal(page.run('location.hash'), '#/settings/storage');
  assert.equal(page.run('tab'), 'settings');
  assert.equal(page.$('settings-panel').hidden, false);
  assert.match(textOf(page.$('settings-panel')), /这里统计/);

  page.run("location.hash = '#/external';");
  await page.run('route()');
  assert.equal(page.run('tab'), 'not-found');
  assert.ok(page.$('console-page').querySelector('[data-page-not-found=console]'));

  page.run("location.hash = '#/identity/github-apps';");
  await page.run('route()');
  assert.equal(page.run('location.hash'), '#/settings/github');
  assert.equal(page.run('tab'), 'settings');

  page.run("location.hash = '#/identity/feishu-apps';");
  await page.run('route()');
  assert.equal(page.run('location.hash'), '#/settings/feishu');
  assert.equal(page.run('tab'), 'settings');

  // Super admin visiting #/identity/github-apps lands on #/settings/github?tab=org-apps.
  page.run("me = { id: 'u1', role: 'super_admin', username: 'admin', csrf_token: 'csrf', can_manage_org_github_apps: true }; location.hash = '#/identity/github-apps';");
  await page.run('route()');
  assert.equal(page.run('location.hash'), '#/settings/github?tab=org-apps');

  // Legacy #/settings/computers/<id> still redirects to #/projects/<id>/machine, while malformed id stays unknown.
  assert.equal(page.run("unknownAddress('#/settings/computers/%E0%A4%A')"), true);
  assert.equal(page.run("unknownAddress('#/settings/computers')"), false);
  assert.equal(page.run("unknownAddress('#/storage')"), false);
  assert.equal(page.run("unknownAddress('#/identity/memory')"), false);
});

test('Personal Settings keeps only pure personal items for every role and moves org apps / storage / external / conversations out', async () => {
  const page = loadConsole(scripts, (method, path) => {
    if (path === '/api/identity') return [200, { actor: { authorization_revision: 1 }, scopes: [], tenants: [], identities: [], github_connection: null, can_manage_org_github_apps: true }];
    if (path === '/api/channels/bindings') return [200, { bindings: [], can_manage_applications: true }];
    if (path === '/api/auth/github/status') return [200, { enabled: false }];
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  page.run(`
    renderAssistantMemoryBrowser = opts => { const d = element('section', opts.title, 'mc-browser'); return d; };
    renderConsolidationSection = opts => { const d = element('section', opts.title, 'mc-consolidation'); return d; };
    tab = 'identity';
    location.hash = '#/identity';
  `);

  for (const role of ['project_admin', 'super_admin']) {
    page.run(`resetPersonalApps(); me = { id: 'u-${role}', role: '${role}', username: '${role}', csrf_token: 'csrf', can_manage_org_github_apps: true, can_manage_feishu_apps: true }; location.hash = '#/identity';`);
    const nav = page.run('personalSettingsNav()');
    assert.deepEqual(
      nav.querySelectorAll('a').map(a => [a.textContent, a.href]),
      [
        ['身份与权限', '#/identity'],
        ['我的 Skill', '#/me/skills'],
        ['个人代理与授权', '#/me/delegates'],
        ['我的授权', '#/me/steward-authorizations'],
        ['个人画像', '#/identity/profile'],
        ['我的飞书', '#/identity/feishu'],
        ['个人助手记忆', '#/identity/memory'],
        ['Agent API 与令牌', '#/identity/agent-tokens'],
      ],
      role,
    );

    // Identity overview CTA points to unified System Settings -> GitHub 接入.
    await page.run('renderIdentity()');
    const cta = page.$('identity-panel').querySelector('[data-testid=identity-org-github-apps-link]');
    assert.ok(cta, `${role} sees org github apps link on identity page`);
    assert.equal(cta.href, role === 'super_admin' ? '#/settings/github?tab=org-apps' : '#/settings/github', role);
  }

  // #/identity/memory mounts personal memory cards directly without re-fetching /api/identity.
  const countBefore = page.requests.length;
  page.run("location.hash = '#/identity/memory';");
  await page.run('renderIdentity()');
  assert.equal(page.requests.length, countBefore, 'personal memory page does not fetch /api/identity');
  assert.ok(page.$('identity-panel').querySelector('.identity-personal-memory'));
  assert.match(textOf(page.$('identity-panel')), /个人管理助手夜间记忆整理/);
  assert.equal(page.run('personalSettingsNav()').querySelector('a[aria-current=page]').textContent, '个人助手记忆');
  assert.equal(page.run('pageTitleFor(false, null)'), '个人助手记忆');

  // Project account card links to unified System Settings -> GitHub 接入 for users who can manage org apps or super_admin.
  for (const role of ['project_admin', 'super_admin']) {
    page.run(`
      me = { id: 'u-proj-${role}', role: '${role}', username: '${role}', csrf_token: 'csrf', can_manage_org_github_apps: true };
      current = {
        id: '101',
        canConfigure: true,
        repository: { id: '101', full_name: 'acme/alpha', account_id: 'acc-1' },
        account: { id: 'acc-1', name: 'Platform App', type: 'github_app', app_id: '100', app_slug: 'platform-bot' },
        installed: { installed: true, installation_id: '77' },
        availableAccounts: [{ account_id: 'acc-1', account_name: 'Platform App', account_type: 'github_app', ready: true }],
      };
    `);
    const cardNode = page.run('projectAccountCard()');
    const guideLink = cardNode.querySelector('[data-testid=project-account-switch-guide] a');
    assert.ok(guideLink, `${role} sees unified guide link`);
    assert.equal(guideLink.textContent, '前往 GitHub 接入', role);
    assert.equal(guideLink.href, role === 'super_admin' ? '#/settings/github?tab=org-apps' : '#/settings/github', role);
  }
});

test('Feishu global conversation debug subtab and routes are strictly super_admin only and isolated from regular conversations', async () => {
  const chatId = 'c'.repeat(48);
  const connectorId = 'd'.repeat(48);
  const page = loadConsole([...scripts, 'static/channels.js'], (_method, path) => {
    if (path.startsWith('/api/feedback')) {
      return [200, { items: [], total: 0, pending_count: 0 }];
    }
    if (path.startsWith('/api/channels/admin/conversations?')) {
      return [200, { admin_view: true, conversations: [], total: 0, counts: { group: 0, private: 0 }, next_offset: null, connectors: [] }];
    }
    if (path.startsWith(`/api/channels/admin/conversations/${chatId}/timeline`)) {
      return [200, {
        admin_view: true,
        messages: [],
        conversation: { mode: 'service', turns: [], next_offset: null, usage: { requests: 0 }, can_manage: true },
        chat: { id: chatId, chat_id: 'oc_admin', connector_id: connectorId, type: 'group', state: 'active', revision: 1, display_name: '运维排查群', app_name: '平台机器人', tenant_name: '示例企业', can_manage: true, can_stop: true, can_sync: true, can_refresh_name: true, can_manage_schedules: true, can_manage_subscriptions: true, can_manage_retention: true, can_view_schedules: true, can_view_event_subscriptions: true },
        gaps: [], sync_state: 'idle', retention: { days: null }, read_at: Date.now(),
      }];
    }
    if (path.startsWith(`/api/channels/admin/conversations/${chatId}/tasks`)) {
      return [200, { tasks: [], own_tasks: [], next_offset: null }];
    }
    if (path.startsWith('/api/channels/conversations?')) {
      return [200, { conversations: [], total: 0, counts: { group: 0, private: 0 }, next_offset: null }];
    }
    if (path.startsWith(`/api/channels/chats/${chatId}/timeline`)) {
      return [200, {
        messages: [],
        conversation: { mode: 'service', turns: [], next_offset: null, usage: { requests: 0 }, can_manage: false, binding: { model: null, scope: { repositories: [{ full_name: 'acme/alpha' }] } } },
        chat: { id: chatId, chat_id: 'oc_member', connector_id: connectorId, type: 'group', state: 'active', revision: 1, display_name: '普通成员群', app_name: '平台机器人', tenant_name: '示例企业', can_manage: false, can_stop: false, can_sync: false, can_refresh_name: false, can_manage_schedules: false, can_manage_subscriptions: false, can_manage_retention: false, can_view_schedules: false, can_view_event_subscriptions: false },
        gaps: [], sync_state: 'idle', retention: { days: null }, read_at: Date.now(),
      }];
    }
    if (path.startsWith(`/api/channels/chats/${chatId}/tasks`)) {
      return [200, { tasks: [], own_tasks: [], next_offset: null }];
    }
    throw new Error(`Unexpected request: ${_method} ${path}`);
  });
  page.run(`
    try { Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { return true; } }); } catch {}
    var consoleMedia = { matches: false };
    var syncConsoleShell = () => {};
  `);

  // Route parsing & normalization for #/settings/feishu/conversations*.
  page.run("me = { id: 'u1', role: 'super_admin', csrf_token: 'csrf' };");
  assert.equal(page.run("normalizeSettingsHash('#/settings/feishu?tab=conversations')"), '#/settings/feishu/conversations');
  assert.equal(page.run(`normalizeSettingsHash('#/settings/feishu?tab=conversations&connector=${connectorId}')`), `#/settings/feishu/conversations?connector=${connectorId}`);
  assert.equal(page.run("normalizeSettingsHash('#/settings/feishu?tab=apps')"), '#/settings/feishu');
  assert.deepEqual(clone(page.run("settingsRoute('#/settings/feishu')")), { section: 'feishu', subtab: 'apps', id: null });
  assert.deepEqual(clone(page.run("settingsRoute('#/settings/feishu/conversations')")), { section: 'feishu', subtab: 'conversations', id: null });
  assert.deepEqual(clone(page.run(`settingsRoute('#/settings/feishu/conversations/${chatId}')`)), { section: 'feishu', subtab: 'conversations', id: chatId });
  assert.deepEqual(clone(page.run(`settingsRoute('#/settings/feishu/${connectorId}')`)), { section: 'feishu', subtab: 'apps', id: connectorId });

  // Super admin renders subtabs and hits only /api/channels/admin/conversations* endpoints.
  page.run(`renderVersion = 1; location.hash = '#/settings/feishu/conversations/${chatId}';`);
  await page.run('renderSettings(1)');
  assert.ok(page.$('settings-panel').querySelector('[data-testid=settings-tab-feishu-apps]'));
  assert.equal(page.$('settings-panel').querySelector('[data-testid=settings-tab-feishu-conversations]')?.getAttribute('aria-current'), 'page');
  assert.ok(page.$('settings-panel').querySelector('[data-testid=channel-admin-debug-banner]'));
  assert.match(textOf(page.$('settings-panel')), /平台全局调试视角（仅超级管理员）/);
  const adminChannelRequests = page.requests.filter(req => req.includes('/api/channels/'));
  assert.ok(adminChannelRequests.length >= 3, JSON.stringify(adminChannelRequests));
  assert.ok(adminChannelRequests.every(req => req.startsWith('GET /api/channels/admin/conversations')), JSON.stringify(adminChannelRequests));

  // Non-super-admin (even with can_manage_feishu_apps) sees no subtabs and gets settings-forbidden with ZERO API requests.
  page.requests.length = 0;
  page.run(`resetPersonalApps(); me = { id: 'u2', role: 'project_admin', csrf_token: 'csrf', can_manage_feishu_apps: true }; renderVersion = 2; location.hash = '#/settings/feishu/conversations';`);
  assert.equal(page.run("settingsSubTabs('feishu', 'apps')"), null);
  await page.run('renderSettings(2)');
  assert.equal(page.requests.length, 0);
  assert.ok(page.$('settings-panel').querySelector('[data-testid=settings-forbidden]'));

  // Regular #/conversations for an ordinary in-group member renders read-only badge and hides management controls.
  page.requests.length = 0;
  page.run(`renderVersion = 3; location.hash = '#/conversations/${chatId}';`);
  await page.run('renderChannelConsole(3)');
  const consoleRoot = page.$('console-page');
  assert.equal(consoleRoot.querySelector('[data-testid=channel-readonly-badge]')?.hidden, false);
  assert.equal(consoleRoot.querySelector('[data-testid=channel-readonly-hint]')?.hidden, false);
  assert.equal(consoleRoot.querySelector('.channel-schedules-details')?.hidden, true);
  assert.equal(consoleRoot.querySelector('.channel-event-subscriptions-details')?.hidden, true);
  assert.equal(consoleRoot.querySelector('.channel-retention-details')?.hidden, true);
  assert.doesNotMatch(textOf(consoleRoot), /配置群聊助手/);
  assert.ok(page.requests.every(req => !req.includes('/api/channels/admin/')), JSON.stringify(page.requests));
});
