titles.preferences = t('nav.preferences'); titles.conversations = t('nav.conversations');

// Whether the signed-in user may manage their organization's Feishu apps. It belongs to one user: a different sign-in
// starts from false, and every /api/channels/bindings read updates it, so the nav never depends on the page visited first.
let personalCanManageApps = false, personalCanManageGithubApps = false, personalAppsOwner = null;
function notePersonalApps(data) {
  const next = !!data?.can_manage_applications;
  personalAppsOwner = me?.id ?? null;
  if (next !== personalCanManageApps) { personalCanManageApps = next; if (typeof syncConsoleShell === 'function') syncConsoleShell(); }
}
function notePersonalGithubApps(data) {
  const next = !!data?.can_manage_org_github_apps;
  personalAppsOwner = me?.id ?? null;
  if (next !== personalCanManageGithubApps) { personalCanManageGithubApps = next; if (typeof syncConsoleShell === 'function') syncConsoleShell(); }
}
function resetPersonalApps() { personalCanManageApps = false; personalCanManageGithubApps = false; personalAppsOwner = null; }
function canManageOrgGithubApps() {
  return !!(me && (me.can_manage_org_github_apps === true || (personalAppsOwner === me.id && personalCanManageGithubApps)));
}
function canManageFeishuApps() {
  return !!(me && (me.role === 'super_admin' || me.can_manage_feishu_apps === true || (personalAppsOwner === me.id && personalCanManageApps)));
}
function ensurePersonalAppsCapability() {
  if (!me || me.role === 'super_admin') return;
  if (typeof me.can_manage_feishu_apps === 'boolean') return;
  if (personalAppsOwner === me.id) return;
  personalCanManageApps = false;
  personalCanManageGithubApps = !!me.can_manage_org_github_apps;
  personalAppsOwner = me.id;
  const owner = me;
  api('/api/channels/bindings').then(data => { if (me === owner) notePersonalApps(data); }).catch(() => {});
}
function personalSettingsNav() {
  titles.preferences = t('nav.preferences'); titles.conversations = t('nav.conversations');
  const nav = element('nav', '', 'project-nav'), hash = location.hash;
  nav.setAttribute('aria-label', t('nav.personal_categories'));
  // Pure personal settings categories, identical across every role. Organization/platform apps, storage, and external
  // executors live in System Settings (#/settings/*); Feishu conversations live in the workspace (#/conversations).
  const activeKey = /^#\/identity\/agent-tokens(?:$|\?|\/)/.test(hash) ? 'agent-tokens'
    : /^#\/(?:me|identity)\/skills(?:$|\?|\/)/.test(hash) ? 'skills'
    : /^#\/(?:me|identity)\/delegates(?:$|\?|\/)/.test(hash) ? 'delegates'
    : /^#\/identity\/profile(?:$|\?|\/)/.test(hash) ? 'profile'
    : /^#\/identity\/memory(?:$|\?|\/)/.test(hash) ? 'memory'
    : /^#\/identity\/feishu(?:$|\?|\/)/.test(hash) ? 'feishu' : 'identity';
  const items = [
    ['identity', '#/identity', t('nav.identity')],
    ['skills', '#/me/skills', t('nav.personal_skills')],
    ['delegates', '#/me/delegates', t('nav.personal_delegates')],
    ['profile', '#/identity/profile', t('nav.profile')],
    ['feishu', '#/identity/feishu', t('nav.feishu')],
    ['memory', '#/identity/memory', t('nav.personal_memory')],
    ['agent-tokens', '#/identity/agent-tokens', t('nav.agent_tokens_personal')],
  ];
  for (const [key, href, caption] of items) {
    const item = element('a', caption); item.href = href;
    item.dataset.testid = `personal-nav-${key}`;
    if (key === activeKey) item.setAttribute('aria-current', 'page');
    nav.append(item);
  }
  return nav;
}

async function channelBindingOverview(data) {
  const owner = me, overview = element('section', '', 'feishu-overview'); overview.setAttribute('aria-label', t('feishu.overview'));
  const active = data.bindings.filter(b => b.status === 'active' && (!b.expires_at || b.expires_at > Date.now()));
  const metrics = element('div', '', 'feishu-metrics');
  const metric = (name, value, hint) => { const box = element('div', '', 'feishu-metric'); box.append(element('span', name), element('strong', value), element('small', hint)); metrics.append(box); return box; };
  metric(t('feishu.bound_identities'), String(active.length), t('feishu.current_account', { name: userDisplayName(owner) }));
  const privateCount = metric(t('feishu.personal_chats'), '—', t('feishu.reading')), groupCount = metric(t('feishu.managed_groups'), '—', t('feishu.reading'));
  overview.append(metrics);
  const links = element('div', '', 'actions');
  links.append(channelLink('#/identity/feishu', t('feishu.manage'), 'button-link quiet'));
  // #555: keep the Feishu card on the identity first screen (#514), but fold leftover create/session links.
  const more = element('details', '', 'fold feishu-more-actions');
  more.setAttribute('data-testid', 'feishu-more-actions');
  more.append(
    element('summary', t('feishu.more_actions')),
    channelLink('#/identity/feishu?create=personal', t('feishu.create_personal'), 'button-link quiet'),
    channelLink('#/identity/feishu/groups/new', t('feishu.create_group'), 'button-link quiet'),
    channelLink('#/conversations', t('feishu.view_conversations'), 'button-link quiet')
  );
  links.append(more);
  overview.append(links);
  const summary = element('div', '', 'feishu-bound-summary'); overview.append(summary);
  const show = (node, value, hint) => { node.querySelector('strong').textContent = String(value); node.querySelector('small').textContent = hint; };
  void Promise.all([
    api('/api/channels/employees').then(result => {
      const belongs = (binding, chat) => binding.connector === chat.connector_id + ':' + chat.app_id && binding.external_actor === chat.actor_id && binding.external_tenant === chat.actor_tenant;
      const currentChats = result.personal_chats.filter(c => active.some(b => belongs(b, c)));
      show(privateCount, currentChats.length, t('feishu.personal_hint') + (result.personal_chats.length > currentChats.length ? t('feishu.personal_hint_extra', { count: result.personal_chats.length - currentChats.length }) : ''));
      for (const b of active) {
        const chats = result.personal_chats.filter(c => belongs(b, c));
        const row = element('div', '', 'feishu-summary-row');
        const name = element('strong', b.display_name && b.display_name !== b.external_actor ? b.display_name : t('feishu.identity_of', { name: userDisplayName(owner) }));
        const profile = { ...b, binding_id: b.id, can_refresh_name: !!b.can_read_name, display_name: b.display_name !== b.external_actor ? b.display_name : '' };
        row.append(name, channelProfileDetails(profile, () => { name.textContent = channelChatName(profile); }),
          note(chats.length ? t('feishu.chats_ready', { count: chats.length }) : t('feishu.chats_empty')));
        for (const chat of chats) row.append(channelLink('#/conversations/' + chat.id, t('feishu.open_chat'), 'button-link quiet'));
        summary.append(row);
      }
    }).catch(() => show(privateCount, t('feishu.unknown'), t('feishu.read_failed'))),
    api('/api/channels/service-bindings').then(result => {
      const groups = result.bindings.filter(b => b.can_manage), activeGroups = groups.filter(b => b.enabled);
      show(groupCount, activeGroups.length, t('feishu.groups_hint', { count: groups.length - activeGroups.length }));
      if (groups.length) {
        const list = element('details', '', 'fold'); list.append(element('summary', t('feishu.groups_summary')));
        for (const b of groups) {
          const row = element('div', '', 'feishu-summary-row'), name = element('strong', channelChatName(b.chat)), rowActions = element('div', '', 'actions');
          const isSuperAdmin = typeof isSuperAdminUser === 'function' ? isSuperAdminUser() : (typeof me === 'object' && me?.role === 'super_admin');
          const chatUrl = Object.hasOwn(b, 'conversation_url')
            ? b.conversation_url
            : (isSuperAdmin ? '#/settings/feishu/conversations/' + b.chat_id : (b.can_view !== false ? '#/conversations/' + b.chat_id : null));
          if (chatUrl) rowActions.append(channelLink(chatUrl, t('feishu.view_history'), 'button-link quiet'));
          rowActions.append(channelLink('#/identity/feishu/groups/' + b.chat_id, t('feishu.configure'), 'button-link quiet'));
          row.append(name,
            channelProfileDetails(b.chat, () => { name.textContent = channelChatName(b.chat); }),
            note(`${( { active: t('feishu.state.active'), paused: t('feishu.state.paused'), disabled: t('feishu.state.disabled') } )[b.state] || b.state} · ${b.model ? modelChoiceName(b.model) : t('feishu.model_unconfigured')} · ${b.scope.organization?.name || b.scope.repositories.map(r => r.full_name).join('、')}`),
            rowActions);
          list.append(row);
        }
        summary.append(list);
      }
    }).catch(() => show(groupCount, t('feishu.unknown'), t('feishu.read_failed')))
  ]);
  return overview;
}

const channelStepLabels = { running: '开始执行', model_start: '请求模型', model_done: '模型已返回', model_request: '模型请求已记录', model_retry: '模型请求失败，等待后重试', tool_call: '调用工具', tool_result: '工具已返回', tool_error: '工具调用失败', done: '本轮完成', error: '本轮失败', stopped: '已停止' };
const channelToolLabels = { list_projects: '查看项目范围', list_project_tasks: '查询项目任务', read_project_task: '读取任务', create_project_task: '创建项目任务', manage_project_task: '管理项目任务',
  start_own_task: '开始独立任务', continue_own_task: '继续独立任务', list_own_tasks: '查看独立任务', management_query: '查询管理信息', management_command: '执行管理操作', github_read: '读取 GitHub', github_write: '写入 GitHub', send_message: '发布进展消息',
  conversation_schedules: '管理定时任务', conversation_subscriptions: '管理事件订阅', set_feishu_card: '发送飞书卡片', stay_silent: '保持静默',
  // Pi's own tools on the assistant's computer (#1296).
  bash: '在电脑上执行命令', manage_background: '管理后台命令', read: '读取电脑文件', write: '写入电脑文件', edit: '修改电脑文件', grep: '在电脑上搜索', find: '在电脑上查找文件', ls: '查看电脑目录' };
const channelTime = value => timestamp(typeof value === 'number' ? value : Date.parse(value));
// A tool call's own measured duration (#1313). A step without one — recorded before the timing columns existed — says so
// instead of reading as zero, and a sub-millisecond call never renders as "0 秒".
const stepDuration = event => {
  if (!Object.hasOwn(event, 'duration_ms')) return '';
  if (event.duration_ms === null || event.duration_ms === undefined) return ' · 耗时未记录';
  return event.duration_ms < 1 ? ' · 耗时不足 1 毫秒' : event.duration_ms < 1000 ? ` · 耗时 ${event.duration_ms} 毫秒` : ` · 耗时 ${(event.duration_ms / 1000).toFixed(1)} 秒`;
};
const normalizeChannelNotice = value => String(value || '').replace(/\s+/g, ' ').trim();
const channelStepSummary = event => {
  const parts = [channelTime(event.created_at), channelStepLabels[event.type] || event.type];
  if (event.name) parts.push(channelToolLabels[event.name] || event.name);
  if (event.type === 'model_retry' && Number.isSafeInteger(event.retry) && Number.isSafeInteger(event.retries)) {
    parts.push(`第 ${event.retry}/${event.retries} 次`);
  }
  const code = typeof event.error === 'string' ? event.error.trim() : '';
  const detail = normalizeChannelNotice(event.detail);
  if (code || detail) {
    const mapped = code ? normalizeChannelNotice(employeeError(code)) : '';
    const reason = detail || (mapped && mapped !== code ? mapped : '');
    if (reason && code) parts.push(`${reason}（${code}）`);
    else if (reason) parts.push(reason);
    else parts.push(code);
  }
  return parts.join(' · ') + stepDuration(event);
};
const channelChatStateLabel = state => ({ removed: '已移出', archived: '已归档', connector_deleted: '应用已删除' })[state] || '';

async function renderChannelConsole(request) {
  await renderChannelConversationWorkspace({ target: $('console-page'), request, admin: false });
}

async function renderChannelAdminConsole(host, request, selectedId = null) {
  await renderChannelConversationWorkspace({ target: host, request, admin: true, selectedId });
}

async function renderChannelConversationWorkspace({ target, request, admin = false, selectedId = null }) {
  const owner = me, address = location.hash;
  const root = element('div', '', 'channel-console' + (admin ? ' channel-console-admin' : ''));
  if (admin) root.dataset.testid = 'channel-admin-console';
  let everConnected = false;
  const alive = () => {
    if (root.isConnected) everConnected = true;
    return renderVersion === request && me === owner && location.hash === address && root.contains(thread) && (admin ? (!everConnected || root.isConnected) : root.isConnected);
  };
  const [hashPath, hashQuery = ''] = address.split('?');
  const selected = admin
    ? (selectedId || /^#\/settings\/feishu\/conversations\/([a-f0-9]{48})$/.exec(hashPath)?.[1] || null)
    : (/^#\/conversations\/([a-f0-9]{48})$/.exec(hashPath)?.[1] || null);
  const hashParams = new URLSearchParams(hashQuery);
  const connectorFilter = hashParams.get('connector') || '';
  const typeFilter = admin ? (hashParams.get('type') || '') : '';
  const requestedSection = hashParams.get('section') || '';
  const basePath = admin ? '#/settings/feishu/conversations' : '#/conversations';
  const buildHref = (id, { connector = connectorFilter, type = typeFilter } = {}) => {
    const query = new URLSearchParams();
    if (connector) query.set('connector', connector);
    if (admin && type) query.set('type', type);
    const qs = query.toString();
    return `${basePath}${id ? '/' + id : ''}${qs ? '?' + qs : ''}`;
  };
  const conversationHref = id => buildHref(id);
  const listEndpoint = admin ? '/api/channels/admin/conversations' : '/api/channels/conversations';
  const chatEndpoint = (id, suffix) => admin
    ? `/api/channels/admin/conversations/${id}/${suffix}`
    : `/api/channels/chats/${id}/${suffix}`;

  if (admin) {
    const banner = element('section', '', 'channel-admin-debug-banner');
    banner.dataset.testid = 'channel-admin-debug-banner';
    banner.setAttribute('aria-label', '平台全局调试视角');
    const bannerHead = element('div', '', 'channel-admin-debug-head');
    const bannerTitle = element('div', '', 'channel-admin-debug-title');
    const badge = element('span', '平台全局调试视角（仅超级管理员）', 'feishu-binding-badge feishu-binding-badge-warning');
    bannerTitle.append(element('h2', '全局飞书会话调试'), badge);
    const bannerActions = element('div', '', 'actions');
    bannerActions.append(
      channelLink('#/conversations', '前往我的日常飞书会话', 'button-link quiet'),
      channelLink('#/settings/feishu', '返回飞书应用连接', 'button-link quiet'),
    );
    bannerHead.append(bannerTitle, bannerActions);
    banner.append(
      bannerHead,
      note('此入口仅供超级管理员跨应用排查全平台所有私聊与群聊的消息记录、执行步骤、派生任务与留存策略，与日常「飞书会话」（#/conversations）彻底隔离；非本人私聊仅可只读诊断，不可代发。'),
    );
    root.append(banner);
  } else {
    const head = element('div', '', 'console-page-head'), headTop = element('div', '', 'feishu-section-head'), headActions = element('div', '', 'actions');
    headActions.append(
      channelLink('#/management', '返回管理助手', 'button-link quiet'),
      channelLink('#/identity/feishu', '返回飞书绑定', 'button-link quiet'),
    );
    headTop.append(element('h1', '飞书会话'), headActions);
    head.append(element('p', '消息与执行', 'eyebrow'), headTop, note('仅显示本人的飞书私聊，以及本人已绑定飞书账号所在的群聊；在群普通成员可只读查看消息与回合，管理操作仅限对应管理员。'));
    root.append(head);
  }

  const layout = element('div', '', 'channel-console-layout'), sidebar = element('aside', '', 'channel-chat-list'), thread = element('section', '', 'channel-thread'), related = element('aside', '', 'channel-related');
  sidebar.setAttribute('aria-label', admin ? '全平台飞书会话' : '可查看的飞书会话');
  thread.setAttribute('aria-label', '当前飞书会话');
  related.setAttribute('aria-label', '会话派生任务');
  layout.append(sidebar, thread, related); root.append(layout); target.replaceChildren(root);

  const failRead = (box, err, retry, heading = '会话读取失败') => {
    if (!alive()) return;
    if ([401, 403, 404].includes(err?.status)) {
      layout.replaceChildren(consoleState('会话访问已变化', '无法继续读取这些会话。请重新加载当前身份和授权。', { tone: 'error', retry: () => render().catch(error) }));
    } else box.replaceChildren(consoleState(heading, globalErrorText(err), { tone: 'error', retry }));
  };

  let allChats = [], listOffset = 0, pending = false, messageCursor = null, turnOffset = null, taskOffset = 0, sampledAt = null;
  let currentChatRevision = null, retentionSeeded = false, searchController = null, canManageConversation = false;
  const search = input('conversation_search', '', { type: 'search', placeholder: '搜索姓名、群名、企业或机器人' }); search.setAttribute('aria-label', '搜索飞书会话');
  const kind = document.createElement('select'); kind.setAttribute('aria-label', '会话类型');
  if (admin) kind.dataset.testid = 'admin-type-filter';
  for (const [value, label] of [['', '全部会话'], ['group', '群聊'], ['p2p', '私聊']]) kind.add(new Option(label, value));
  if (admin && ['group', 'p2p'].includes(typeFilter)) kind.value = typeFilter;

  let connectorSelect = null;
  if (admin) {
    connectorSelect = document.createElement('select');
    connectorSelect.setAttribute('aria-label', '按飞书应用筛选');
    connectorSelect.dataset.testid = 'admin-connector-filter';
    connectorSelect.add(new Option('全部飞书应用', ''));
    if (connectorFilter) connectorSelect.add(new Option('当前指定应用', connectorFilter));
    connectorSelect.value = connectorFilter;
    connectorSelect.addEventListener('change', () => {
      location.hash = buildHref(null, { connector: connectorSelect.value, type: kind.value });
    });
  }

  const filterBanner = element('div', '', 'channel-filter-banner'), filterLabel = element('span', ''), filterClear = channelLink(buildHref(selected, { connector: '' }), '显示全部会话', 'button-link quiet');
  filterBanner.append(filterLabel, filterClear);
  filterBanner.hidden = !connectorFilter;
  if (connectorFilter) filterLabel.textContent = '当前按飞书应用筛选';
  const listStatus = note('正在读取…'), chatList = element('div'), listMore = button('更多会话', () => readList(true), 'quiet'); listMore.hidden = true;
  const chooser = element('details', '', 'channel-chooser'); chooser.open = !selected || !(typeof consoleMedia !== 'undefined' && consoleMedia.matches);
  chooser.append(
    element('summary', '切换或搜索会话'),
    filterBanner,
    ...(connectorSelect ? [field('飞书应用', connectorSelect)] : []),
    field('搜索', search),
    field('类型', kind),
    listStatus,
    chatList,
    listMore,
  );
  sidebar.append(element(admin ? 'h3' : 'h2', admin ? '全平台会话' : '会话'), chooser);

  const drawList = () => {
    const keyword = search.value.trim().toLocaleLowerCase(); chatList.replaceChildren();
    const visibleChats = allChats.filter(c => (admin || !kind.value || c.type === kind.value) && `${c.display_name} ${c.app_name} ${c.tenant_name} ${c.organization_name} ${c.chat_id}`.toLocaleLowerCase().includes(keyword));
    for (const chat of visibleChats) {
      const row = element('article'), link = channelLink(conversationHref(chat.id), '', 'console-link'), name = element('strong'), context = element('small');
      const describe = () => { name.textContent = `${chat.type === 'p2p' ? '私聊' : '群聊'} · ${channelChatName(chat)}`; context.textContent = `${chat.tenant_name || '企业名称暂未获取'} · ${chat.app_name || '机器人名称暂未获取'}${chat.organization_name ? ' · 应用所属组织：' + chat.organization_name : ''}`; };
      describe(); link.append(name, context);
      link.classList.add('channel-chat-choice'); if (chat.id === selected) link.setAttribute('aria-current', 'page');
      const stateSuffix = channelChatStateLabel(chat.state);
      link.append(element('small', `${channelTime(chat.last_received_at)}${stateSuffix ? ' · ' + stateSuffix : ''}${!chat.connection_enabled ? ' · 连接已停用' : ''}`));
      const details = element('details'); details.append(element('summary', '会话信息'),
        channelProfileDetails(chat, () => { describe(); if (chat.id === selected) conversationTitle.textContent = channelChatName(chat); },
          admin ? { nameRefreshUrl: chatEndpoint(chat.id, 'name') } : {}));
      row.append(link, details); chatList.append(row);
    }
    if (!chatList.childElementCount) {
      chatList.append(note(admin
        ? (connectorFilter || typeFilter ? '当前筛选条件下暂无飞书会话。' : '全平台暂无飞书会话记录。')
        : (connectorFilter ? '该飞书应用暂无匹配的可见会话。' : '当前没有可查看的飞书会话。完成飞书私聊绑定后即可查看本人私聊及本人所在的群聊。')));
    }
  };
  search.addEventListener('input', drawList);
  kind.addEventListener('change', () => {
    if (admin) location.hash = buildHref(null, { connector: connectorSelect?.value || '', type: kind.value });
    else drawList();
  });

  async function readList(more = false) {
    listMore.disabled = true;
    try {
      const query = new URLSearchParams({ offset: String(more ? listOffset : 0) });
      if (connectorFilter) query.set('connector_id', connectorFilter);
      if (admin && typeFilter) query.set('type', typeFilter);
      const result = await api(`${listEndpoint}?${query}`); if (!alive()) return;
      allChats = more ? [...allChats, ...result.conversations] : result.conversations; listOffset = result.next_offset;
      if (connectorSelect && Array.isArray(result.connectors)) {
        const previous = connectorFilter;
        connectorSelect.replaceChildren(new Option('全部飞书应用', ''));
        for (const c of result.connectors) {
          const label = `${c.app_name || c.app_id || c.id}${c.tenant_name ? ' · ' + c.tenant_name : ''}${c.enabled ? '' : '（已停用）'}`;
          connectorSelect.add(new Option(label, c.id));
        }
        if (previous && !result.connectors.some(c => c.id === previous)) connectorSelect.add(new Option('已删除应用 · ' + previous.slice(0, 8), previous));
        connectorSelect.value = previous;
      }
      if (connectorFilter) {
        const label = result.connector?.app_name ? `${result.connector.app_name}${result.connector.tenant_name ? ' · ' + result.connector.tenant_name : ''}` : '指定飞书应用';
        filterLabel.textContent = '按应用筛选：' + label;
      }
      listStatus.textContent = `${admin ? '全平台' : '有权查看'} ${result.total} 个 · 群聊 ${result.counts.group} · 私聊 ${result.counts.private}`;
      listMore.hidden = listOffset === null; drawList();
    } catch (err) { failRead(chatList, err, () => readList(more)); } finally { listMore.disabled = false; }
  }

  if (!selected) {
    thread.append(consoleState(
      admin ? '选择任意会话进行全局调试' : '选择一个飞书会话',
      admin
        ? '左侧列出全平台所有飞书应用下的私聊与群聊（含已停用或已移出会话），点击任意会话可排查消息、回合步骤、派生任务并管理留存清理。'
        : (connectorFilter ? '左侧列出该飞书应用下你有权查看的群聊和私聊，点击任意会话可查看消息与执行记录。' : '左侧列出本人的私聊及本人已绑定飞书所在的群聊，也可从「个人设置 → 我的飞书」直接进入。'),
    ));
    related.append(consoleState('执行与任务', '选择会话后，可查看助手步骤、独立任务与交给项目团队的任务。'));
    await readList(); return;
  }

  const toolbar = element('div', '', 'channel-thread-head'), caption = element('div'), actions = element('div', '', 'actions'), status = note('正在读取会话…'); status.setAttribute('role', 'status');
  const titleRow = element('div', '', 'channel-thread-title-row');
  const conversationTitle = element(admin ? 'h3' : 'h2', '会话记录');
  const readonlyBadge = element('span', '只读查看', 'feishu-binding-badge feishu-binding-badge-muted');
  readonlyBadge.dataset.testid = 'channel-readonly-badge';
  readonlyBadge.hidden = true;
  titleRow.append(conversationTitle, readonlyBadge);
  const bindingMeta = note(''); bindingMeta.hidden = true;
  const readonlyHint = note('当前以群成员身份只读查看；停止回答、重新同步、刷新群名与配置修改仅限对应管理员。');
  readonlyHint.dataset.testid = 'channel-readonly-hint';
  readonlyHint.hidden = true;
  caption.append(titleRow, status, bindingMeta, readonlyHint);
  const contextActions = element('span', '', 'feishu-inline-actions');
  const auto = checkbox('conversation_auto_refresh', false, '自动刷新（5 秒）'), refresh = button('刷新会话', () => update());
  actions.append(contextActions, refresh, auto); toolbar.append(caption, actions);
  const history = element('div', '', 'channel-messages'); history.setAttribute('aria-label', '消息与执行时间线'); history.setAttribute('tabindex', '0');
  const older = element('div', '', 'actions channel-history-actions'), moreMessages = button('更早消息', () => update('messages'), 'quiet'), moreTurns = button('更早执行回合', () => update('turns'), 'quiet');
  moreMessages.hidden = moreTurns.hidden = true; older.append(moreMessages, moreTurns);

  const schedulesDetails = element('details', '', 'fold channel-schedules-details'), schedulesBody = element('div');
  schedulesDetails.hidden = true;
  schedulesDetails.append(element('summary', '定时任务'), schedulesBody);
  let schedulesOpenedFromQuery = false;
  const ensureSchedulesLoaded = async () => {
    if (schedulesDetails.dataset.loaded) return;
    schedulesDetails.dataset.loaded = '1';
    schedulesBody.replaceChildren(note('正在读取定时任务…'));
    const content = await channelSchedules(selected, admin ? { listUrl: chatEndpoint(selected, 'schedules') } : {});
    if (alive() && schedulesBody.isConnected) schedulesBody.replaceChildren(content);
  };
  schedulesDetails.addEventListener('toggle', () => {
    if (schedulesDetails.open) void ensureSchedulesLoaded().catch(error);
  });

  const subscriptionsDetails = element('details', '', 'fold channel-event-subscriptions-details'), subscriptionsBody = element('div');
  subscriptionsDetails.hidden = true;
  subscriptionsDetails.append(element('summary', '事件订阅'), subscriptionsBody);
  let subscriptionsOpenedFromQuery = false;
  const ensureSubscriptionsLoaded = async () => {
    if (subscriptionsDetails.dataset.loaded) return;
    subscriptionsDetails.dataset.loaded = '1';
    subscriptionsBody.replaceChildren(note('正在读取事件订阅…'));
    const content = await channelEventSubscriptions(selected, admin ? { listUrl: chatEndpoint(selected, 'event-subscriptions') } : {});
    if (alive() && subscriptionsBody.isConnected) subscriptionsBody.replaceChildren(content);
  };
  subscriptionsDetails.addEventListener('toggle', () => {
    if (subscriptionsDetails.open) void ensureSubscriptionsLoaded().catch(error);
  });

  const diagnostics = element('details', '', 'fold channel-sync-details'), diagnosticText = note('');
  const syncStatus = element('p', '', 'muted'); syncStatus.setAttribute('role', 'status');
  const syncActions = element('div', '', 'actions');
  const resyncBtn = button('显式重新同步可见历史', async () => {
    resyncBtn.disabled = true;
    try {
      const res = await api(chatEndpoint(selected, 'sync'), 'POST', { full: true });
      if (!alive()) return;
      syncStatus.textContent = `同步：${channelSyncText(res.sync_state)}。已提交可见历史重新同步请求。`;
      await update();
      if (searchController) await searchController.refresh();
    } catch (err) {
      if (alive()) syncStatus.textContent = employeeError(readErrorText(err));
    } finally {
      if (alive()) resyncBtn.disabled = false;
    }
  }, 'quiet');
  syncActions.append(resyncBtn); syncActions.hidden = true;
  diagnostics.append(element('summary', '同步与用量说明'), diagnosticText, syncActions, syncStatus);

  const localSearch = element('details', '', 'fold channel-local-search'), searchBody = element('div');
  localSearch.append(element('summary', '搜索本地消息记录'), searchBody);
  localSearch.addEventListener('toggle', () => {
    if (localSearch.open && !localSearch.dataset.loaded) {
      localSearch.dataset.loaded = '1';
      void channelEmployeeHistory({ chat_id: selected }, searchBody, alive, { messagesUrl: chatEndpoint(selected, 'messages') })
        .then(ctrl => { if (alive()) searchController = ctrl; }).catch(error);
    }
  });

  const retentionDetails = element('details', '', 'fold channel-retention-details');
  retentionDetails.hidden = true;
  const retentionStatus = element('p', '', 'muted'); retentionStatus.setAttribute('role', 'status');
  const retentionForm = element('form', '', 'project-form');
  const retentionDays = channelField(retentionForm, '保留天数（留空保留至显式清理）', 'days', '', 'number');
  retentionDays.min = '1'; retentionDays.max = '3650';
  const retentionBefore = channelField(retentionForm, '显式清理此时间之前的记录', 'before', '', 'datetime-local');
  const retentionActions = element('div', '', 'actions');
  const saveRetentionBtn = button('保存本地保留策略', async () => {
    if (currentChatRevision === null) return;
    saveRetentionBtn.disabled = true;
    try {
      const value = retentionDays.value.trim() ? Number(retentionDays.value.trim()) : null;
      const res = await api(chatEndpoint(selected, 'retention'), 'PUT', { days: value, expected_revision: currentChatRevision });
      if (!alive()) return;
      if (res.revision !== undefined) currentChatRevision = res.revision;
      retentionStatus.textContent = `保留策略：${res.retention.days === null ? '保留至管理员显式清理' : res.retention.days + ' 天'}。`;
      await update();
      if (searchController) await searchController.refresh();
    } catch (err) {
      if (alive()) retentionStatus.textContent = readErrorText(err);
    } finally {
      if (alive()) saveRetentionBtn.disabled = false;
    }
  }, 'quiet');
  const cleanRetentionBtn = button('清理指定时间之前的本地记录', async () => {
    if (currentChatRevision === null) return;
    if (!retentionBefore.value) { retentionStatus.textContent = '请先选择要清理的时间点。'; return; }
    const beforeMs = new Date(retentionBefore.value).getTime();
    if (!Number.isFinite(beforeMs)) { retentionStatus.textContent = '请选择有效的时间点。'; return; }
    let cleanResult = null;
    const confirmed = await askConfirm({
      title: '清理本地消息记录',
      body: ['清理会删除此时间之前的本地消息原文、附件文件及派生摘要，并保留覆盖边界。此操作不可撤销。'],
      action: '确认清理',
      danger: true,
      run: async () => {
        const res = await api(chatEndpoint(selected, 'retention'), 'DELETE', { before: beforeMs, expected_revision: currentChatRevision });
        cleanResult = res;
        if (res.revision !== undefined) currentChatRevision = res.revision;
      },
    });
    if (confirmed && alive()) {
      const days = cleanResult?.retention?.days;
      retentionStatus.textContent = `已清理 ${timestamp(beforeMs)} 之前的本地记录。保留策略：${days == null ? '保留至管理员显式清理' : days + ' 天'}。`;
      await update();
      if (searchController) await searchController.refresh();
    }
  }, 'quiet destructive');
  retentionActions.append(saveRetentionBtn, cleanRetentionBtn);
  retentionForm.addEventListener('submit', e => { e.preventDefault(); saveRetentionBtn.click(); });
  retentionForm.append(retentionActions);
  retentionDetails.append(
    element('summary', '本地保留与清理'),
    note('仅超级管理员可配置按会话保留天数或显式清理指定时间之前的本地记录；清理后原文与摘要不可恢复，覆盖边界保留。'),
    retentionStatus,
    retentionForm,
  );
  thread.append(toolbar, older, history, schedulesDetails, subscriptionsDetails, diagnostics, localSearch, retentionDetails, note('请在飞书中继续对话。生成内容与实际送达分别记录；展开记录时自动刷新暂停，手动刷新仍可使用。'));

  let messages = new Map(), turns = new Map(), tasks = new Map(), refreshTimer, conversationMode;
  const time = value => typeof value === 'number' ? value : Date.parse(value);
  function drawTimeline() {
    const nearBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 80, previous = history.scrollTop, height = history.scrollHeight;
    history.replaceChildren();
    const rows = [...[...messages.values()].map(value => ({ type: 'message', value })), ...[...turns.values()].map(value => ({ type: 'turn', value }))]
      .sort((a, b) => time(a.value.created_at) - time(b.value.created_at) || String(a.value.message_id || a.value.id).localeCompare(String(b.value.message_id || b.value.id)));
    for (const { type, value } of rows) {
      if (type === 'message') {
        const bot = value.sender_type === 'app' || value.sender_type === 'bot', row = element('article', '', 'channel-message' + (bot ? ' channel-message-bot' : ''));
        row.setAttribute('aria-label', bot ? '机器人消息' : '成员消息');
        const meta = element('div', '', 'channel-message-meta'); meta.append(element('strong', value.sender_name || (bot ? '机器人 · ' + (value.sender_id || '未知') : value.sender_id || '发送者未知')), element('time', channelTime(value.created_at)));
        const body = element('div', value.content || (value.resources?.length ? '附件消息（本页展示已同步的文字与附件名称）' : '本地未保存可展示的文字'), 'channel-message-body');
        row.append(meta, body);
        if (value.resources?.length) for (const resource of value.resources) row.append(note('附件：' + (resource.name || resource.file_name || resource.kind || '未命名附件')));
        if (value.parent_id || value.thread_id) row.append(element('small', '回复 / 话题：' + (value.parent_id || value.thread_id), 'muted'));
        history.append(row);
      } else {
        const row = element('article', '', 'channel-run'); row.setAttribute('aria-label', '助手执行回合');
        const title = element('div', '', 'heading'); const statusBadge = state(value.state); if (value.state_label) statusBadge.textContent = value.state_label;
        title.append(element('strong', value.role_id || '管理助手'), statusBadge, element('time', channelTime(value.created_at))); row.append(title);
        const details = element('details'), steps = element('div'); details.append(element('summary', '查看执行过程'), steps);
        details.addEventListener('toggle', () => { if (details.open && !details.dataset.loaded) { details.dataset.loaded = '1'; void readSteps(value.id, steps); } }); row.append(details);
        if (value.incoming_messages?.length) {
          const incoming = element('details'); incoming.setAttribute('aria-label', '回合并入的消息');
          incoming.append(element('summary', '并入的消息（' + value.incoming_messages.length + '）'));
          for (const message of value.incoming_messages) {
            const statusText = { pending: '尚未交给模型', injected: '已交给模型', answered: '本轮处理完成', released: '已交回待处理', changed: '原消息已变更' }[message.state] || message.state;
            const mention = conversationMode === 'service' ? message.is_direct_mention ? ' · @助手' : ' · 未 @助手' : '';
            const sender = message.sender_name ? `${message.sender_name}（${message.sender_id}）` : message.sender_id;
            incoming.append(element('p', `${sender} · ${message.message_id}${mention} · ${statusText}`, 'channel-step'));
          }
          row.append(incoming);
        }
        for (const message of value.messages || []) {
          const progress = element('section', '', 'channel-progress-message'); progress.setAttribute('aria-label', '助手进展消息');
          progress.append(element('strong', '进展消息 ' + message.sequence), element('p', message.text, 'channel-message-body'),
            note(message.delivery?.state === 'sent' ? '已发送至飞书' : message.delivery?.state === 'failed' ? '发送失败' : '尚未核验飞书送达结果'));
          row.append(progress);
        }
        if (value.can_stop) row.append(button('停止回答', () => stopTurn(value).catch(error), 'quiet'));
        if (value.reply) {
          if (conversationMode === 'management') row.append(element('p', value.reply, 'channel-message-body'));
          else { const answer = element('details'); answer.append(element('summary', '本轮生成的回答'), element('p', value.reply, 'channel-message-body')); row.append(answer); }
          row.append(note(value.delivery?.state === 'sent' ? '本轮回答已发送至飞书。' : value.delivery?.state === 'unknown' ? '飞书发送结果未知，请先核对。' : value.delivery?.state === 'failed' ? '发送失败；执行结果不代表已经送达。' : '已生成回答，尚未核验飞书送达结果。'));
        } else if (value.state === 'running') row.append(note('正在回答…'));
        else if (value.state === 'stopped') row.append(note('已在控制台停止，不再发送最终回答；已发出的进展消息保留。'));
        else if (value.silent) row.append(note('本轮保持安静，未发送回答' + (value.silent_reason ? '：' + value.silent_reason : '。')));
        else if (value.state === 'completed') row.append(note('本轮没有生成可展示的回答。'));
        if (stopReceipts.has(value.id)) row.append(stopReceiptPanel(value, stopReceipts.get(value.id)));
        if (value.error || value.error_detail) {
          const replyNorm = normalizeChannelNotice(value.reply);
          const code = typeof value.error === 'string' ? value.error.trim() : '';
          const detail = normalizeChannelNotice(value.error_detail);
          const mapped = code ? normalizeChannelNotice(employeeError(code)) : '';
          const hasMapped = Boolean(mapped && mapped !== code);
          const mappedRepeatsReply = Boolean(hasMapped && replyNorm && (replyNorm === mapped || replyNorm.includes(mapped) || mapped.includes(replyNorm)));
          const detailRepeatsReply = Boolean(detail && replyNorm && (replyNorm === detail || replyNorm.includes(detail)));
          if (code) {
            if (conversationMode === 'management' && (mappedRepeatsReply || detailRepeatsReply)) {
              row.append(note(`错误码：${code}`));
            } else if (hasMapped) {
              row.append(note(`${mapped}（错误码：${code}）`));
            } else if (conversationMode === 'management') {
              row.append(note(`错误码：${code}`));
            } else {
              row.append(note(code));
            }
          }
          if (detail && !detailRepeatsReply && (!hasMapped || detail !== mapped)) {
            row.append(note('原因：' + value.error_detail));
          }
        }
        history.append(row);
      }
    }
    if (!rows.length) history.append(consoleState('暂无本地会话记录', '尚未同步到消息或助手执行回合，可刷新查看。'));
    if (nearBottom) history.scrollTop = history.scrollHeight; else history.scrollTop = previous + Math.max(0, history.scrollHeight - height);
  }
  // The receipt of each turn stopped from this page (#56): the panel under the stopped turn reads it again on every render.
  const stopReceipts = new Map();
  async function stopTurn(turn) {
    if (!alive()) return;
    // The dialog discards what its action returns, so the receipt is kept here for the panel below the stopped turn.
    let receipt = null;
    const stopped = await askConfirm({ title: '停止这次回答？', body: ['不再发送本轮最终回答，已经发出的进展消息保留。'], action: '停止回答', danger: true,
      run: async () => { receipt = await api(chatEndpoint(selected, `service-turns/${turn.id}/stop`), 'POST', {}); } });
    if (!stopped || !alive()) return;
    if (receipt) stopReceipts.set(turn.id, receipt);
    await update();
  }
  /** Cancels the tasks the stopped turn dispatched, through the same endpoint the stop used (#56); the panel shows the new receipt. */
  async function cancelTurnTasks(turn) {
    if (!alive()) return;
    const receipt = await api(chatEndpoint(selected, `service-turns/${turn.id}/stop`), 'POST', { tasks: 'cancel' });
    if (!alive()) return;
    stopReceipts.set(turn.id, receipt);
    await update();
  }
  const stopOutcomeText = item => {
    if (item.outcome === 'kept') return '任务仍在进行；停止回答不会取消它们。';
    if (item.outcome === 'cancelled') return '已取消。';
    if (item.outcome === 'already_terminal') return '任务已结束，无需取消。';
    if (item.reason === 'command_incomplete') return '这条派发指令没有完成，请在「派生任务」核对。';
    if (item.reason === 'child_of_group_task') return '由本轮任务派生的子任务不在本群可直接取消的范围，请在任务页处理。';
    if (item.outcome === 'skipped') return `这一条没有在本群取消（原因：${item.reason || 'unknown'}），请在任务页核对。`;
    return `取消失败：${item.reason || 'unknown'}。可在任务页手动取消。`;
  };
  const stopTaskRow = (item, label) => {
    const row = element('article', '', 'channel-related-task');
    row.append(element('strong', item.summary || '（无标题任务）'), state(item.status || 'unknown'), note(label), note(stopOutcomeText(item)));
    if (item.task_id) row.append(button('查看任务过程', () => openTask(item.task_id).catch(error), 'quiet'));
    return row;
  };
  /** What the stop did to the project tasks this turn dispatched, as the console received it (#56). */
  function stopReceiptPanel(turn, receipt) {
    const panel = element('section', '', 'channel-stop-receipt');
    panel.setAttribute('aria-label', '本轮派出的项目任务');
    panel.append(element('strong', '本轮派出的项目任务'));
    const tasks = receipt?.tasks ?? {}, items = Array.isArray(tasks.items) ? tasks.items : [];
    if (!receipt?.stopped) panel.append(note(`这一轮没有停在可中止的状态（当前：${turn.state}），系统更新后可能继续。`));
    if (tasks.settled === false) panel.append(note('本轮可能还在收尾，任务列表可能不完整，请稍后刷新「派生任务」核对。'));
    if (!items.length) { panel.append(note('本轮没有派出项目任务。')); return panel; }
    for (const item of items) {
      panel.append(stopTaskRow(item, item.project || item.project_id));
      for (const child of Array.isArray(item.children) ? item.children : []) panel.append(stopTaskRow(child, `${item.project || item.project_id} · 派生`));
    }
    const kept = items.filter(item => item.outcome === 'kept').length;
    if (tasks.requested === 'keep' && kept) panel.append(button(`取消本轮派出的任务（${kept} 个）`, () => cancelTurnTasks(turn).catch(error)));
    return panel;
  }
  async function readSteps(turn, box, after = 0) {
    let phase = 'fetch';
    try {
      const result = await api(`${chatEndpoint(selected, `turns/${turn}`)}?after=${after}`); if (!alive() || !box.isConnected) return;
      phase = 'render';
      if (!after) box.replaceChildren();
      for (const event of Array.isArray(result.events) ? result.events : []) {
        if (!event || typeof event !== 'object') continue;
        box.append(element('p', channelStepSummary(event), 'channel-step'));
      }
      if (result.coverage === 'legacy_steps_unavailable') box.append(note('这轮执行发生在步骤记录启用前，没有可补写的执行步骤。'));
      if (result.has_more) { const next = button('更多执行步骤', async () => { next.remove(); await readSteps(turn, box, result.next_after); }, 'quiet'); box.append(next); }
    } catch (err) { failRead(box, err, () => readSteps(turn, box, after), phase === 'render' ? '执行步骤渲染失败' : '会话读取失败'); }
  }
  async function readTasks(more = false, onPhase = () => {}) {
    onPhase('fetch');
    const result = await api(`${chatEndpoint(selected, 'tasks')}?offset=${more ? taskOffset : 0}`); if (!alive()) return;
    onPhase('render');
    if (!more) tasks.clear(); for (const task of Array.isArray(result.tasks) ? result.tasks : []) tasks.set(task.id, task); taskOffset = result.next_offset;
    related.replaceChildren(element(admin ? 'h3' : 'h2', '派生任务'), note('项目任务交给项目团队处理；独立任务由本会话的助手处理。'));
    const projectTasks = element('section'); projectTasks.append(element(admin ? 'h4' : 'h3', '项目任务'));
    for (const task of tasks.values()) { const row = element('article', '', 'channel-related-task'); row.append(element('strong', task.summary), state(task.status), note(task.project_name), button('查看任务过程', () => openTask(task.id).catch(error), 'quiet')); projectTasks.append(row); }
    if (!tasks.size) projectTasks.append(note('当前授权和来源范围暂无项目任务。'));
    if (taskOffset !== null) projectTasks.append(button('更多项目任务', () => {
      let morePhase = 'fetch';
      void readTasks(true, next => { morePhase = next; }).catch(err => failRead(related, err, () => readTasks(true), morePhase === 'render' ? '任务列表渲染失败' : '会话读取失败'));
    }, 'quiet'));
    const own = element('section'); own.append(element(admin ? 'h4' : 'h3', '独立任务（最近 20 项）'));
    const ownTasks = Array.isArray(result.own_tasks) ? result.own_tasks : [];
    for (const task of ownTasks) { const row = element('article', '', 'channel-related-task'); row.append(element('strong', task.title), state(task.state));
      if (task.last_conclusion) { const detail = element('details'); detail.append(element('summary', '查看最近结论'), element('p', task.last_conclusion, 'channel-message-body')); row.append(detail); } own.append(row); }
    if (!ownTasks.length) own.append(note('当前会话暂无可见独立任务。'));
    const footerLink = admin
      ? consoleLink('#/settings/feishu', '飞书应用连接', '管理全平台与组织飞书应用接入、状态与权限')
      : consoleLink(conversationMode === 'service' && canManageConversation ? '#/identity/feishu/groups/' + selected : '#/identity/feishu', '飞书绑定', '管理个人绑定、群仓库范围、权限、模型与提示词');
    related.append(projectTasks, own, footerLink);
  }
  async function update(more) {
    if (pending || !alive()) return; pending = true; refresh.disabled = moreMessages.disabled = moreTurns.disabled = true; clearTimeout(refreshTimer);
    if (more) auto.querySelector('input').checked = false;
    let phase = 'fetch';
    try {
      const query = new URLSearchParams();
      if (more === 'messages' && messageCursor) query.set('cursor', messageCursor);
      if (more === 'turns' && turnOffset !== null) query.set('turn_offset', String(turnOffset));
      const result = await api(`${chatEndpoint(selected, 'timeline')}?${query}`); if (!alive()) return;
      phase = 'render';
      if (!more) { messages.clear(); turns.clear(); }
      if (more !== 'turns') { for (const message of Array.isArray(result.messages) ? result.messages : []) messages.set(message.message_id, message); messageCursor = result.next_cursor; }
      if (more !== 'messages') { for (const turn of Array.isArray(result.conversation?.turns) ? result.conversation.turns : []) turns.set(turn.id, turn); turnOffset = result.conversation?.next_offset ?? null; }
      const readAt = result.read_at;
      conversationMode = result.conversation?.mode; moreMessages.hidden = !messageCursor; moreTurns.hidden = turnOffset === null;
      canManageConversation = !!(result.chat.can_manage ?? result.conversation?.can_manage);
      conversationTitle.textContent = channelChatName(allChats.find(c => c.id === selected && c.display_name) || result.chat);
      const isReadonlyMember = !admin && result.chat.type === 'group'
        && !result.chat.can_manage && !result.chat.can_sync
        && !result.chat.can_manage_schedules && !result.chat.can_manage_subscriptions;
      readonlyBadge.hidden = !isReadonlyMember;
      readonlyHint.hidden = !isReadonlyMember;
      status.textContent = `${result.chat.type === 'p2p' ? '私聊' : '群聊'} · ${channelChatContext(result.chat)} · 读取于 ${channelTime(readAt)}`;
      contextActions.replaceChildren();
      if (result.conversation?.mode === 'service' && result.conversation.binding) {
        const b = result.conversation.binding;
        const scopeText = b.scope?.organization ? '整个组织 ' + b.scope.organization.name : (b.scope?.repositories || []).map(r => r.full_name).join('、');
        bindingMeta.textContent = `当前群绑定：模型 ${b.model ? modelChoiceName(b.model) : '未配置'} · 范围：${scopeText}`;
        bindingMeta.hidden = false;
        if (result.conversation.can_manage) contextActions.append(channelLink('#/identity/feishu/groups/' + selected, '配置群聊助手', 'button-link quiet'));
      } else {
        bindingMeta.hidden = true;
        if (result.conversation?.mode === 'management' && result.conversation.can_continue) {
          contextActions.append(channelLink('#/management', '打开管理助手与执行记录', 'button-link quiet'));
        }
      }
      const canViewSchedules = !!result.chat.can_view_schedules;
      schedulesDetails.hidden = !canViewSchedules;
      if (canViewSchedules && requestedSection === 'schedules' && !schedulesOpenedFromQuery) {
        schedulesOpenedFromQuery = true;
        schedulesDetails.open = true;
        void ensureSchedulesLoaded().catch(error);
        schedulesDetails.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      const canViewEventSubscriptions = !!result.chat.can_view_event_subscriptions;
      subscriptionsDetails.hidden = !canViewEventSubscriptions;
      if (canViewEventSubscriptions && requestedSection === 'subscriptions' && !subscriptionsOpenedFromQuery) {
        subscriptionsOpenedFromQuery = true;
        subscriptionsDetails.open = true;
        void ensureSubscriptionsLoaded().catch(error);
        subscriptionsDetails.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      diagnosticText.textContent = `本地同步：${channelSyncText(result.sync_state)}。缺口：${(Array.isArray(result.gaps) ? result.gaps : []).map(g => channelGapText(g.reason)).join('、') || '本次未报告'}。保留策略：${result.retention?.days === null || result.retention?.days === undefined ? '保留至管理员显式清理' : result.retention.days + ' 天'}。可见范围受飞书权限与保留策略约束。模型请求 ${result.conversation?.usage?.requests || 0} 次；未知费用不按零处理。`;
      syncActions.hidden = !result.chat.can_sync;
      currentChatRevision = result.chat.revision ?? currentChatRevision;
      retentionDetails.hidden = !result.chat.can_manage_retention;
      if (result.chat.can_manage_retention) {
        if (!retentionSeeded) {
          retentionSeeded = true;
          retentionDays.value = result.retention?.days == null ? '' : String(result.retention.days);
          retentionStatus.textContent = `保留策略：${result.retention?.days == null ? '保留至管理员显式清理' : result.retention.days + ' 天'}。`;
        }
      }
      drawTimeline();
      sampledAt = readAt;
      await readTasks(false, next => { phase = next; });
    } catch (err) {
      if (sampledAt && ![401, 403, 404].includes(err?.status) && alive()) {
        status.textContent = `${phase === 'render' ? '渲染失败' : '刷新失败'}：${globalErrorText(err)}。保留 ${channelTime(sampledAt)} 的旧记录，可能已过期。`;
      } else failRead(history, err, () => update(), phase === 'render' ? '会话渲染失败' : '会话读取失败');
    } finally {
      pending = false; refresh.disabled = moreMessages.disabled = moreTurns.disabled = false;
      scheduleRefresh();
    }
  }
  function scheduleRefresh() {
    if (alive() && auto.querySelector('input').checked) refreshTimer = setTimeout(() => {
      if (!alive()) return;
      if (document.hidden || pending || history.querySelector('details[open]')) scheduleRefresh(); else void update();
    }, 5000);
  }
  auto.querySelector('input').addEventListener('change', () => { clearTimeout(refreshTimer); if (auto.querySelector('input').checked) void update(); });
  await Promise.all([readList(), update()]);
}
