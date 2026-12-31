// Unified System Settings (#/settings/*): one business-domain navigation skeleton shared across all roles.
// Categories are filtered by backend capability flags so users never see empty or forbidden sections, while
// eliminating dual-track duplicates between Personal Settings and Global Settings.
titles.settings = '系统设置';
titles.storage = '监控与存储';
// waiting_token with a saved token means this deployment has no tunnel status endpoint to read.
const tunnelStates = { waiting_token: '读不到状态', not_running: 'tunnel 服务未运行', connecting: '正在连接', connected: '已连接' };

const settingsGroups = [
  ['connectivity', '连接与接入', [
    ['access', '公网接入'],
    ['github', 'GitHub 接入'],
    ['feishu', '飞书接入'],
  ]],
  ['compute', '模型、助手与算力', [
    ['models', '共享模型'],
    ['assistant', '平台助手与记忆'],
    ['computers', '工作电脑与工具'],
    ['nodes', '计算节点与 SSH'],
  ]],
  ['governance', '治理与运维', [
    ['organizations', '组织与用户'],
    ['storage', '监控与存储'],
    ['feedback', '角色意见箱'],
  ]],
];
const settingsSections = settingsGroups.flatMap(([, , items]) => items);
const settingsGroupCaptions = {
  connectivity: 'settings.nav.group_connectivity',
  compute: 'settings.nav.group_compute',
  governance: 'settings.nav.group_governance',
};
const settingsSectionCaptions = {
  access: 'settings.nav.access',
  github: 'settings.nav.github',
  feishu: 'settings.nav.feishu',
  models: 'settings.nav.models',
  assistant: 'settings.nav.assistant',
  computers: 'settings.nav.computers',
  nodes: 'settings.nav.nodes',
  organizations: 'settings.nav.organizations',
  storage: 'settings.nav.storage',
  feedback: 'settings.nav.feedback',
};
const settingsCaption = (captions, key, caption) => (captions[key] ? t(captions[key]) : caption);
// #1039: a settings page carries its own h1 (系统设置), so cards under it are h2.
const settingsCard = (title, level = 'h2') => card(title, level);
function settingsPageTitle() { return t('nav.settings'); }
// Storage is now unified in System Settings (#/settings/storage) for every role.
function storageInPersonalSettings() { return false; }

function canAccessSettingsSection(key) {
  if (typeof me !== 'object' || !me) return false;
  if (me.role === 'super_admin') return key === 'onboarding' || settingsSections.some(([k]) => k === key);
  if (key === 'storage') return true;
  if (key === 'github') return typeof canManageOrgGithubApps === 'function' ? canManageOrgGithubApps() : !!me.can_manage_org_github_apps;
  if (key === 'feishu') return typeof canManageFeishuApps === 'function' ? canManageFeishuApps() : !!me.can_manage_feishu_apps;
  return false;
}

const visibleSettingsGroups = () => {
  if (typeof ensurePersonalAppsCapability === 'function') ensurePersonalAppsCapability();
  const out = [];
  for (const [group, title, items] of settingsGroups) {
    const allowed = items.filter(([key]) => canAccessSettingsSection(key));
    if (!allowed.length) continue;
    out.push([
      settingsCaption(settingsGroupCaptions, group, title),
      allowed.map(([key, caption]) => [key, settingsCaption(settingsSectionCaptions, key, caption)]),
    ]);
  }
  return out;
};
const visibleSettingsSections = () => visibleSettingsGroups().flatMap(([, items]) => items);
function hasAccessibleSystemSettings() { return visibleSettingsSections().length > 0; }
function defaultSettingsAddress() {
  const first = visibleSettingsSections()[0]?.[0];
  return '#/settings/' + (first || 'access');
}

// In-page subtabs for composite System Settings pages. Single-tab views omit the tab strip automatically.
const settingsSubTabDefs = {
  github: {
    ariaLabel: () => t('settings.subtabs.github_aria'),
    defaultTab: () => (isSuperAdminUser() ? 'connections' : 'org-apps'),
    items: () => isSuperAdminUser()
      ? [
        ['connections', t('settings.subtabs.github_connections'), '#/settings/github'],
        ['org-apps', t('settings.subtabs.github_org_apps'), '#/settings/github?tab=org-apps'],
      ]
      : [
        ['org-apps', t('settings.subtabs.github_org_apps'), '#/settings/github'],
      ],
  },
  feishu: {
    ariaLabel: () => t('settings.subtabs.feishu_aria'),
    defaultTab: () => 'apps',
    items: () => isSuperAdminUser()
      ? [
        ['apps', t('settings.subtabs.feishu_apps'), '#/settings/feishu'],
        ['conversations', t('settings.subtabs.feishu_conversations'), '#/settings/feishu/conversations'],
      ]
      : [
        ['apps', t('settings.subtabs.feishu_apps'), '#/settings/feishu'],
      ],
  },
  assistant: {
    ariaLabel: () => t('settings.subtabs.assistant_aria'),
    defaultTab: () => 'role',
    items: () => [
      ['role', t('settings.subtabs.assistant_role'), '#/settings/assistant'],
      ['computers', t('settings.subtabs.assistant_computers'), '#/settings/assistant?tab=computers'],
      ['memory', t('settings.subtabs.assistant_memory'), '#/settings/assistant?tab=memory'],
    ],
  },
  models: {
    ariaLabel: () => t('settings.subtabs.models_aria'),
    defaultTab: () => 'api',
    items: () => [
      ['api', t('settings.subtabs.models_api'), '#/settings/models'],
      ['subscriptions', t('settings.subtabs.models_subscriptions'), '#/settings/models?tab=subscriptions'],
    ],
  },
  computers: {
    ariaLabel: () => t('settings.subtabs.computers_aria'),
    defaultTab: () => 'work',
    items: () => [
      ['work', t('settings.subtabs.computers_work'), '#/settings/computers'],
      ['tools', t('settings.subtabs.computers_tools'), '#/settings/computers?tab=tools'],
    ],
  },
  nodes: {
    ariaLabel: () => t('settings.subtabs.nodes_aria'),
    defaultTab: () => 'compute',
    items: () => [
      ['compute', t('settings.subtabs.nodes_compute'), '#/settings/nodes'],
      ['ssh', t('settings.subtabs.nodes_ssh'), '#/settings/nodes?tab=ssh'],
    ],
  },
  organizations: {
    ariaLabel: () => t('settings.subtabs.organizations_aria'),
    defaultTab: () => 'trusted',
    items: () => [
      ['trusted', t('settings.subtabs.organizations_trusted'), '#/settings/organizations'],
      ['users', t('settings.subtabs.organizations_users'), '#/settings/organizations?tab=users'],
    ],
  },
  storage: {
    ariaLabel: () => t('settings.subtabs.storage_aria'),
    defaultTab: () => (isSuperAdminUser() ? 'resources' : 'storage'),
    items: () => isSuperAdminUser()
      ? [
        ['resources', t('settings.subtabs.storage_resources'), '#/settings/storage'],
        ['queues', t('settings.subtabs.storage_queues'), '#/settings/storage?tab=queues'],
        ['health', t('settings.subtabs.storage_health'), '#/settings/storage?tab=health'],
        ['storage', t('settings.subtabs.storage_storage'), '#/settings/storage?tab=storage'],
      ]
      : [
        ['storage', t('settings.subtabs.storage_storage'), '#/settings/storage'],
      ],
  },
};

function settingsDefaultSubTab(section) {
  const def = Object.hasOwn(settingsSubTabDefs, section) ? settingsSubTabDefs[section] : null;
  if (!def) return null;
  return typeof def.defaultTab === 'function' ? def.defaultTab() : def.defaultTab;
}

function settingsSubTabs(section, activeKey) {
  const def = Object.hasOwn(settingsSubTabDefs, section) ? settingsSubTabDefs[section] : null;
  if (!def) return null;
  const items = def.items();
  if (items.length <= 1) return null;
  const bar = element('nav', '', 'project-subtabs');
  bar.setAttribute('aria-label', def.ariaLabel());
  for (const [key, label, href] of items) {
    const link = element('a', label, 'project-subtab');
    link.href = href;
    link.dataset.testid = `settings-tab-${section}-${key}`;
    if (key === activeKey) link.setAttribute('aria-current', 'page');
    bar.append(link);
  }
  return bar;
}

// Legacy settings routes mapped cleanly to canonical System Settings addresses without 404 regressions.
const legacySettingsListRoutes = {
  general: '#/settings/access',
  accounts: '#/settings/github',
  installations: '#/settings/github',
  'management-assistant': '#/settings/assistant',
  'service-roles': '#/settings/assistant',
  'assistant-computers': '#/settings/assistant?tab=computers',
  'memory-consolidation': '#/settings/assistant?tab=memory',
  'work-computers': '#/settings/computers',
  'agent-tools': '#/settings/computers?tab=tools',
  'compute-nodes': '#/settings/nodes',
  'ssh-targets': '#/settings/nodes?tab=ssh',
  users: '#/settings/organizations?tab=users',
};

function normalizeSettingsHash(hash = location.hash) {
  const raw = String(hash || '');
  if (raw === '#/settings' || raw === '#/settings/') return defaultSettingsAddress();
  if (!raw.startsWith('#/settings/')) return null;
  const [path, query = ''] = raw.split('?');
  const params = new URLSearchParams(query);
  const match = /^#\/settings\/([a-z-]+)(?:\/(.+))?$/.exec(path);
  if (!match) return null;
  const [, key, rest] = match;
  // Preserve detail addresses (#/settings/accounts/:id, #/settings/installations/:ref, #/settings/github/org-apps/:id,
  // #/settings/users/:id, #/settings/feedback/:id), onboarding steps (#/settings/onboarding[/0..6]), and feishu subpaths.
  if (rest) return null;
  if (key === 'operations') {
    return params.get('tab') === 'feedback' ? '#/settings/feedback' : '#/settings/storage';
  }
  if (key === 'projects') {
    return params.get('tab') === 'users' ? '#/settings/organizations?tab=users' : '#/settings/organizations';
  }
  if (key === 'models') {
    const tab = params.get('tab');
    if (tab === 'assistant') return '#/settings/assistant';
    if (tab === 'memory') return '#/settings/assistant?tab=memory';
    if (tab === 'subscriptions') return null;
    if (tab) {
      params.delete('tab');
      const remaining = params.toString();
      return `#/settings/models${remaining ? '?' + remaining : ''}`;
    }
    return null;
  }
  if (key === 'computers' && params.get('tab') === 'assistant') {
    return '#/settings/assistant?tab=computers';
  }
  if (key === 'feishu' && params.get('tab') === 'conversations') {
    params.delete('tab');
    const remaining = params.toString();
    return `#/settings/feishu/conversations${remaining ? '?' + remaining : ''}`;
  }
  if (key === 'access' && params.has('tab')) {
    params.delete('tab');
    const remaining = params.toString();
    return `#/settings/access${remaining ? '?' + remaining : ''}`;
  }
  if (Object.hasOwn(legacySettingsListRoutes, key)) return legacySettingsListRoutes[key];
  if (Object.hasOwn(settingsSubTabDefs, key) && query) {
    const defaultTab = settingsDefaultSubTab(key);
    if (params.get('tab') === defaultTab) {
      params.delete('tab');
      const remaining = params.toString();
      return `#/settings/${key}${remaining ? '?' + remaining : ''}`;
    }
  }
  return null;
}

// Resolve a settings address to { section, subtab, id }. Works for canonical and legacy hashes (including unit tests
// calling renderSettings() directly without route()). Unknown names fall back to the first accessible section.
function settingsRoute(rawHash = location.hash) {
  const raw = String(rawHash || '');
  const [path, query = ''] = raw.split('?');
  const params = new URLSearchParams(query);
  const requestedTab = params.get('tab') || '';
  const resolveTab = (section, fallback) => {
    const def = settingsSubTabDefs[section];
    if (!def) return null;
    const valid = def.items().map(([k]) => k);
    if (requestedTab && valid.includes(requestedTab)) return requestedTab;
    if (fallback && valid.includes(fallback)) return fallback;
    return settingsDefaultSubTab(section);
  };
  if (/^#\/settings\/onboarding(?:\/|$)/.test(path)) return { section: 'onboarding', subtab: null, id: null };
  const feishuAdminConv = /^#\/settings\/feishu\/conversations(?:\/([a-f0-9]{48}))?$/.exec(path);
  if (feishuAdminConv) return { section: 'feishu', subtab: 'conversations', id: feishuAdminConv[1] || null };
  const feishuRest = /^#\/settings\/feishu(?:\/(.+))?$/.exec(path);
  if (feishuRest) {
    if (!feishuRest[1] && requestedTab === 'conversations') return { section: 'feishu', subtab: 'conversations', id: null };
    return { section: 'feishu', subtab: 'apps', id: feishuRest[1] ? safeDecode(feishuRest[1]) : null };
  }
  const orgAppMatch = /^#\/settings\/github\/org-apps\/([^/]+)$/.exec(path);
  if (orgAppMatch) return { section: 'github', subtab: 'org-apps', id: safeDecode(orgAppMatch[1]) };
  const match = /^#\/settings\/([a-z-]+)(?:\/(.+))?$/.exec(path);
  const key = match?.[1] || '';
  const id = match?.[2] ? safeDecode(match[2]) : null;
  if (key === 'general' || key === 'access') return { section: 'access', subtab: null, id: null };
  if (key === 'accounts') return { section: 'github', subtab: id ? 'accounts' : resolveTab('github', 'connections'), id };
  if (key === 'installations') return { section: 'github', subtab: id ? 'installations' : resolveTab('github', 'connections'), id };
  if (key === 'github') return { section: 'github', subtab: resolveTab('github'), id: null };
  if (key === 'management-assistant' || key === 'service-roles') return { section: 'assistant', subtab: 'role', id: null };
  if (key === 'assistant-computers') return { section: 'assistant', subtab: 'computers', id: null };
  if (key === 'memory-consolidation') return { section: 'assistant', subtab: 'memory', id: null };
  if (key === 'assistant') return { section: 'assistant', subtab: resolveTab('assistant'), id: null };
  if (key === 'models') {
    if (requestedTab === 'assistant') return { section: 'assistant', subtab: 'role', id: null };
    if (requestedTab === 'memory') return { section: 'assistant', subtab: 'memory', id: null };
    return { section: 'models', subtab: resolveTab('models'), id: null };
  }
  if (key === 'work-computers') return { section: 'computers', subtab: 'work', id: null };
  if (key === 'agent-tools') return { section: 'computers', subtab: 'tools', id: null };
  if (key === 'computers') {
    if (requestedTab === 'assistant') return { section: 'assistant', subtab: 'computers', id: null };
    return { section: 'computers', subtab: resolveTab('computers'), id: null };
  }
  if (key === 'compute-nodes') return { section: 'nodes', subtab: 'compute', id: null };
  if (key === 'ssh-targets') return { section: 'nodes', subtab: 'ssh', id: null };
  if (key === 'nodes') return { section: 'nodes', subtab: resolveTab('nodes'), id: null };
  if (key === 'users') return { section: 'organizations', subtab: 'users', id };
  if (key === 'projects') return { section: 'organizations', subtab: resolveTab('organizations', requestedTab === 'users' ? 'users' : 'trusted'), id: null };
  if (key === 'organizations') return { section: 'organizations', subtab: resolveTab('organizations'), id: null };
  if (key === 'storage') return { section: 'storage', subtab: resolveTab('storage'), id: null };
  if (key === 'feedback') return { section: 'feedback', subtab: null, id };
  if (key === 'operations') {
    return requestedTab === 'feedback'
      ? { section: 'feedback', subtab: null, id: null }
      : { section: 'storage', subtab: resolveTab('storage'), id: null };
  }
  const first = visibleSettingsSections()[0]?.[0] || settingsSections[0][0];
  return { section: first, subtab: resolveTab(first), id: null };
}

function settingsErrorCaption(address) {
  if (address.section === 'organizations' && address.subtab === 'users') return '用户与授权';
  if (address.section === 'organizations') return '受信任的组织';
  if (address.section === 'storage') return '监控与存储';
  if (address.section === 'feedback') return '角色意见箱';
  if (address.section === 'models' && address.subtab === 'subscriptions') return 'CLI 订阅账号';
  if (address.section === 'models') return '共享模型';
  if (address.section === 'onboarding') return '系统初始化';
  if (address.section === 'feishu' && address.subtab === 'conversations') return '全局飞书会话调试';
  const def = Object.hasOwn(settingsSubTabDefs, address.section) ? settingsSubTabDefs[address.section] : null;
  if (def && address.subtab) {
    const match = def.items().find(([k]) => k === address.subtab);
    if (match) return match[1];
  }
  return visibleSettingsSections().find(([key]) => key === address.section)?.[1] ?? '系统设置';
}

// What the cards draw from; the model cards are redrawn together because deleting the default model clears it.
let settingsView = null;
