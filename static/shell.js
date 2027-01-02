// Shared navigation wraps the existing console; business pages keep their routes and renderers.
const consoleMedia = matchMedia('(max-width:767px)');
let consoleOwner = null, consoleRouteKey = null, accountMenuRoute = '';
let consoleInboxProjectFilter = '', consoleInboxRepos = [], consoleInboxCount = 0;
const consolePositions = new Map();
const CONSOLE_DISPATCH_BACKLOG_POLL_MS = 60_000;
let consoleDispatchBacklog = null, consoleDispatchBacklogOwner = null;
let consoleDispatchBacklogTimer = null, consoleDispatchBacklogDelay = CONSOLE_DISPATCH_BACKLOG_POLL_MS;
let consoleDispatchBacklogReading = false, consoleDispatchBacklogLastReadAt = 0;

function syncConsoleBacklogHeight() {
  const banner = $('dispatch-backlog-banner');
  const height = banner && !banner.hidden && typeof banner.getBoundingClientRect === 'function'
    ? Math.ceil(banner.getBoundingClientRect().height)
    : 0;
  document.documentElement.style?.setProperty?.('--console-backlog-height', height ? height + 'px' : '0px');
  if (typeof managementChat !== 'undefined' && managementChat?.updateViewport) managementChat.updateViewport();
}

function renderDispatchBacklogBanner() {
  const banner = $('dispatch-backlog-banner');
  if (!banner) return;
  const expired = typeof sessionExpired !== 'undefined' && sessionExpired;
  const signedIn = !!me && !$('workspace').hidden && me.role === 'super_admin' && !expired;
  const status = signedIn ? consoleDispatchBacklog : null;
  if (!status?.alerting) {
    banner.hidden = true;
    banner.replaceChildren();
    syncConsoleBacklogHeight();
    return;
  }
  const snap = status.snapshot || {};
  const pendingCount = Number.isFinite(Number(snap.pending_count))
    ? Number(snap.pending_count).toLocaleString('zh-CN')
    : '0';
  const ageMin = (Math.max(0, Number(snap.oldest_pending_age_ms) || 0) / 60_000)
    .toLocaleString('zh-CN', { maximumFractionDigits: 1 });
  const topRepo = Array.isArray(snap.top_repositories) && snap.top_repositories.length ? snap.top_repositories[0] : null;
  const topHint = topRepo
    ? `（主要仓库：${topRepo.repository_name || topRepo.repository_id} ${Number(topRepo.pending_count || 0).toLocaleString('zh-CN')} 条）`
    : '';
  const main = element('div', '', 'dispatch-backlog-banner-main');
  const icon = consoleIcon('alert');
  icon.classList.add('dispatch-backlog-banner-icon');
  const copy = element('span', '', 'dispatch-backlog-banner-copy');
  copy.append(
    element('strong', '分派队列积压告警'),
    element('span', `当前待处理 ${pendingCount} 条，最老滞留 ${ageMin} 分钟${topHint}。`),
  );
  main.append(icon, copy);
  const link = element('a', '查看监控与存储', 'button-link btn-secondary dispatch-backlog-banner-link');
  link.href = '#/settings/storage';
  link.dataset.testid = 'dispatch-backlog-storage-link';
  banner.replaceChildren(main, link);
  banner.hidden = false;
  syncConsoleBacklogHeight();
}

function updateConsoleDispatchBacklog(status, ownerId = me?.id ?? null) {
  const expired = typeof sessionExpired !== 'undefined' && sessionExpired;
  if (!me || me.role !== 'super_admin' || expired || (ownerId != null && ownerId !== me.id)) {
    consoleDispatchBacklog = null;
    renderDispatchBacklogBanner();
    return;
  }
  consoleDispatchBacklogOwner = me.id;
  consoleDispatchBacklog = status && typeof status === 'object' ? status : null;
  me.dispatch_backlog = consoleDispatchBacklog;
  consoleDispatchBacklogLastReadAt = Date.now();
  renderDispatchBacklogBanner();
}

function stopDispatchBacklogWatch() {
  if (consoleDispatchBacklogTimer) {
    clearTimeout(consoleDispatchBacklogTimer);
    consoleDispatchBacklogTimer = null;
  }
  consoleDispatchBacklog = null;
  consoleDispatchBacklogOwner = null;
  consoleDispatchBacklogDelay = CONSOLE_DISPATCH_BACKLOG_POLL_MS;
  consoleDispatchBacklogLastReadAt = 0;
  renderDispatchBacklogBanner();
}

function scheduleDispatchBacklogPoll(delay = CONSOLE_DISPATCH_BACKLOG_POLL_MS) {
  if (consoleDispatchBacklogTimer) {
    clearTimeout(consoleDispatchBacklogTimer);
    consoleDispatchBacklogTimer = null;
  }
  const expired = typeof sessionExpired !== 'undefined' && sessionExpired;
  if (!me || me.role !== 'super_admin' || expired || document.hidden) return;
  consoleDispatchBacklogTimer = setTimeout(() => {
    consoleDispatchBacklogTimer = null;
    void pollDispatchBacklog();
  }, delay);
}

async function pollDispatchBacklog() {
  const expired = typeof sessionExpired !== 'undefined' && sessionExpired;
  if (!me || me.role !== 'super_admin' || expired || document.hidden || consoleDispatchBacklogReading) return;
  const owner = me.id;
  consoleDispatchBacklogReading = true;
  try {
    const res = await api('/api/storage/dispatch-backlog');
    const stillExpired = typeof sessionExpired !== 'undefined' && sessionExpired;
    if (!me || me.id !== owner || me.role !== 'super_admin' || stillExpired) return;
    consoleDispatchBacklogDelay = CONSOLE_DISPATCH_BACKLOG_POLL_MS;
    updateConsoleDispatchBacklog(res?.dispatch_backlog ?? null, owner);
    scheduleDispatchBacklogPoll(CONSOLE_DISPATCH_BACKLOG_POLL_MS);
  } catch (err) {
    const stillExpired = typeof sessionExpired !== 'undefined' && sessionExpired;
    if (!me || me.id !== owner || me.role !== 'super_admin' || stillExpired) return;
    const next = typeof pollAfterError === 'function'
      ? pollAfterError(err, consoleDispatchBacklogDelay === CONSOLE_DISPATCH_BACKLOG_POLL_MS ? 0 : consoleDispatchBacklogDelay)
      : { terminal: [401, 403, 404].includes(err?.status), delay: CONSOLE_DISPATCH_BACKLOG_POLL_MS };
    if (next.terminal) {
      if (err?.status === 401 || err?.status === 403) stopDispatchBacklogWatch();
      return;
    }
    consoleDispatchBacklogDelay = Math.min(300_000, Math.max(CONSOLE_DISPATCH_BACKLOG_POLL_MS, next.delay * 2));
    scheduleDispatchBacklogPoll(consoleDispatchBacklogDelay);
  } finally {
    consoleDispatchBacklogReading = false;
  }
}

function syncDispatchBacklogWatch(signedIn) {
  const expired = typeof sessionExpired !== 'undefined' && sessionExpired;
  if (!signedIn || me.role !== 'super_admin' || expired) {
    stopDispatchBacklogWatch();
    return;
  }
  if (consoleDispatchBacklogOwner !== me.id) {
    if (consoleDispatchBacklogTimer) {
      clearTimeout(consoleDispatchBacklogTimer);
      consoleDispatchBacklogTimer = null;
    }
    consoleDispatchBacklogOwner = me.id;
    consoleDispatchBacklog = me.dispatch_backlog ?? null;
    consoleDispatchBacklogDelay = CONSOLE_DISPATCH_BACKLOG_POLL_MS;
    consoleDispatchBacklogLastReadAt = me.dispatch_backlog !== undefined ? Date.now() : 0;
    renderDispatchBacklogBanner();
    scheduleDispatchBacklogPoll(CONSOLE_DISPATCH_BACKLOG_POLL_MS);
    return;
  }
  if (me.dispatch_backlog !== undefined && consoleDispatchBacklog === null) {
    consoleDispatchBacklog = me.dispatch_backlog;
  }
  renderDispatchBacklogBanner();
  if (!consoleDispatchBacklogTimer && !consoleDispatchBacklogReading) {
    scheduleDispatchBacklogPoll(consoleDispatchBacklogDelay);
  }
}

function syncConsoleInboxBadge(total) {
  consoleInboxCount = Number.isFinite(Number(total)) && Number(total) > 0 ? Number(total) : 0;
  const sideLink = $('console-inbox-link');
  if (sideLink) {
    if (consoleInboxCount > 0) sideLink.dataset.inboxCount = consoleInboxCount > 99 ? '99+' : String(consoleInboxCount);
    else delete sideLink.dataset.inboxCount;
  }
  const mobileLink = $('console-mobile-nav')?.querySelector('a[data-page="workbench"]');
  if (mobileLink) {
    if (consoleInboxCount > 0) mobileLink.dataset.unread = '1';
    else delete mobileLink.dataset.unread;
  }
}
// What a project is currently short of, from the installation snapshot: one read per project and page session, because the
// navigation is redrawn on every route and must not turn a badge into a request per click.
const consoleGaps = new Map();
function loadConsoleGaps(id) {
  if (consoleGaps.has(id)) return;
  consoleGaps.set(id, null);
  api('/api/installations?repository_id=' + encodeURIComponent(id)).then(result => {
    consoleGaps.set(id, (result.repositories || []).find(row => String(row.id) === id) || null);
    if (consoleScope() === id) syncConsoleShell();
  }).catch(() => { /* a failed read keeps the row null, so the badge is drawn empty instead of showing the project left behind */ });
}
// A sync can close a gap, so the navigation must not answer from the snapshot it cached before the reader re-read it.
function forgetConsoleGaps() { consoleGaps.clear(); }
// A background snapshot read answers with the same rows this cache holds, so its result has to reach the bar as well.
function updateConsoleGaps(rows) {
  let changed = false, currentRow = null;
  const scope = consoleScope();
  for (const row of rows || []) if (row && row.id != null) {
    consoleGaps.set(String(row.id), row); changed = true;
    if (scope && String(row.id) === String(scope)) currentRow = row;
  }
  if (!changed) return;
  syncConsoleShell();
  // The project header draws its own read of the same snapshot; without this it keeps the previous answer while the bar
  // shows the new one, so one screen contradicts itself until the reader navigates away and back. It is handed the row
  // rather than reloaded, so a reader who is halfway through a form does not lose what was typed.
  if (currentRow && typeof applyInstalledRow === 'function') applyInstalledRow(currentRow);
}
const consoleAttention = {
  failed: ['执行失败', '查看失败证据后选择修复方式；不是所有失败都适合直接重试。'],
  paused: ['任务已暂停', '查看暂停原因，确认可以继续后再操作。'],
  waiting_configuration: ['配置待补', '补齐任务所需的模型、凭据或项目配置。'],
  waiting_environment: ['环境待恢复', '检查项目电脑和连接状态，保留现有任务与证据。'],
  waiting_permission: ['权限待处理', '核对当前授权，必要时联系项目或应用管理员。'],
  waiting_publication: ['发布待核实', '先核对远程写入结果，避免重复发布。'],
  needs_help: ['需要帮助', 'Manager 已明确请求外部帮助；查看所需操作与恢复条件。'],
  needs_replan: ['需要重新规划', '查看验收缺口和已有产物，再决定下一步。']
};
function consoleInboxRoute() {
  const project = projectRoute();
  if (project?.section === 'inbox') return [location.hash, project.id, project.item || '0'];
  return /^#\/inbox(?:\/(all|[1-9]\d*))?(?:\/(\d+))?$/.exec(location.hash);
}
// Return metadata stays in memory: no draft, credential or task detail is stored in a URL or browser storage.
let consoleInboxReturn = null;
function captureConsoleInbox(taskId) {
  return consoleInboxRoute() ? { address: location.hash, actor: me, taskId, y: scrollY } : null;
}
function rememberInboxReturn(origin, repositoryId) {
  consoleInboxReturn = origin && origin.actor === me ? { ...origin, repositoryId } : null;
}
function inboxReturnLink(repositoryId) {
  const origin = consoleInboxReturn;
  if (!origin || origin.actor !== me || String(origin.repositoryId) !== String(repositoryId)) return null;
  return consoleLink(origin.address, '返回待处理列表', '重新读取原来的项目范围和分页；配置保存不代表任务已恢复。');
}
async function refreshInboxAfterTask(origin) {
  const live = () => me === origin.actor && tab === 'inbox' && location.hash === origin.address && !taskView.open;
  if (!live()) return;
  const request = ++renderVersion;
  await renderConsoleInbox(request);
  if (!live() || request !== renderVersion) return;
  restoreInboxPosition(origin);
}
function restoreInboxPosition(origin) {
  const target = document.querySelector(`[data-attention-task="${CSS.escape(origin.taskId)}"]`) || $('console-page').querySelector('.console-inbox-filters button');
  scrollTo(0, origin.y); target?.focus({ preventScroll: true });
}
// Same wording as the task detail (static/views.js): the list must not invent a second name for a level.
const consolePriority = { P0: '紧急止损', P1: '核心阻塞', P2: '正常开发', P3: '非核心完善' };
// How long an item has waited, from the state change the list is already sorted by; coarse on purpose, because the
// exact second would imply a precision the record does not have.
function waitedFor(iso) {
  const started = Date.parse(iso); if (!Number.isFinite(started)) return null;
  const minutes = Math.max(0, Math.round((Date.now() - started) / 60000));
  if (minutes < 1) return '少于 1 分钟';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60), restMinutes = minutes % 60;
  if (hours < 24) return restMinutes ? `${hours} 小时 ${restMinutes} 分钟` : `${hours} 小时`;
  const days = Math.floor(hours / 24), restHours = hours % 24;
  return restHours ? `${days} 天 ${restHours} 小时` : `${days} 天`;
}
function consoleTaskRow(row, attention = false, { headingTag = 'h2' } = {}) {
  const item = element('article', '', 'console-attention-row'), text = element('div');
  const guidance = attention && consoleAttention[row.status], priority = row.priority || 'P2', stopText = taskStopText(row);
  const level = consolePriority[priority] ? `${priority} ${consolePriority[priority]}` : priority;
  // A waiting item says which level it is: P0 and P2 look alike otherwise, and the list is sorted by age, not urgency.
  text.append(element('p', `${row.full_name || row.repository_id} · ${guidance?.[0] || projectTaskLabel(row)}${guidance ? ' · ' + level : ''}`, 'eyebrow'), element(headingTag, row.summary || row.id));
  if (guidance) text.append(element('p', stopText || row.error_cause?.action || guidance[1]));
  if (row.origin) text.append(element('p', taskOriginCaption(row.origin), 'muted'));
  if (row.error_code && !stopText) text.append(element('p', row.error_code, 'muted'));
  const waited = guidance ? waitedFor(row.updated_at) : null;
  text.append(waited ? element('p', `已等待 ${waited}，最近状态变更于 ${timestamp(row.updated_at) || '未知时间'}`, 'muted')
    : element('p', `更新于 ${timestamp(row.updated_at) || '未知时间'}`, 'muted'));
  const open = button('查看任务', () => openTask(row.id).catch(error)); open.dataset.attentionTask = row.id;
  item.dataset.taskId = row.id; item.append(text, state(row.status), open); return item;
}
// #699: one plain sentence for where the work came from and who took it. The stored kinds (event / operator / role) and
// role ids are not words a reader knows; role names come from the task's project, and the conversation id
// is left out because the task page already links the conversation.
const taskOriginKinds = { event: 'GitHub 事件', operator: '有人手动创建', role: '角色委派' };
function taskOriginCaption(origin) {
  const source = origin.conversation_id ? '连续会话' : Object.hasOwn(taskOriginKinds, origin.source_kind) ? taskOriginKinds[origin.source_kind] : '其他来源';
  const from = origin.source_role_name || origin.source_role || '', to = origin.executor_role_name || origin.executor_role || '';
  const handoff = !to ? '由 Manager 团队处理' : from && origin.source_role === origin.executor_role ? `${to}自己执行` : `${from}交给${to}`;
  return '来源：' + source + ' · ' + handoff;
}
// Personal pages: pure personal settings categories consistent across every role (Identity, My Feishu, Memory, Agent API).
const personalTabs = ['identity', 'preferences'];
const personalPage = () => personalTabs.includes(tab);
// Real links expose their scope before activation. Reconcile in place so async page reads do not discard keyboard focus.
// High-frequency shortcut invariant: "Agent API & Skill" (#/identity/agent-tokens) must stay permanently pinned in the
// desktop sidebar footer (above Personal settings and System settings) across every scope (all-projects and
// single-project) and every signed-in role. Never hide or remove it when revising project navigation.
function syncConsoleNavigation(repo) {
  const project = projectRoute(), id = repo ? String(repo.id) : null;
  const entries = id ? projectWorkSections() : [['workbench', t('nav.workbench')], ['projects', t('nav.projects')], ['management', t('nav.assistant')]];
  const isAgentTokensPage = !project && tab === 'identity' && /^#\/identity\/agent-tokens(?:$|\?|\/)/.test(location.hash);
  const desktopProject = id && !consoleMedia.matches;
  const aiView = desktopProject && (
    project?.section === 'inbox' ? 'decisions'
      : project?.section === 'roles' ? 'roles'
      : project?.section === 'ai' ? project.item
      : null
  );
  const active = tab === 'task' ? null : aiView ? 'ai-' + aiView : project ? (isProjectSettingsSection(project.section) ? 'basic' : project.section) : isAgentTokensPage ? 'agent-tokens' : personalPage() ? 'preferences' : tab;
  const primary = document.querySelector('.console-primary-nav'), settings = document.querySelector('.console-settings-nav');
  const work = desktopProject ? entries
    .filter(([key]) => key !== 'activity' && (key !== 'release' || (current?.id === id && current.canRelease)))
    .map(entry => entry[0] === 'inbox' ? ['ai', t('nav.ai')] : entry) : entries;
  const rows = [...work.map(([key, caption]) => ({ key, caption, href: consolePageAddress(key, id) })),
    ...(id ? [{ key: 'basic', caption: t('nav.project_settings'), href: `#/projects/${id}/basic`, group: desktopProject ? null : t('nav.project_settings_group') }] : []),
    // #56: Feishu conversations are a page of their own for every signed-in user. The page has no project dimension, so
    // its address stays the platform one even while the rail shows a project's work sections.
    { key: 'conversations', caption: t('nav.conversations'), href: '#/conversations' }];
  const showSystemSettings = typeof hasAccessibleSystemSettings === 'function' ? hasAccessibleSystemSettings() : !!me;
  const settingsHref = typeof defaultSettingsAddress === 'function' ? defaultSettingsAddress() : '#/settings/access';
  // Agent API & Skill is permanently pinned above Personal settings and System settings in every scope (all-projects
  // and single-project) for every signed-in role; Personal settings sits directly above System settings as a first-class
  // entry rather than a button in the account card.
  const pinned = [
    { key: 'agent-tokens', caption: t('nav.agent_tokens'), href: '#/identity/agent-tokens' },
    { key: 'preferences', caption: t('nav.preferences'), href: '#/identity' },
    ...(showSystemSettings ? [{ key: 'settings', caption: t('nav.settings'), href: settingsHref }] : []),
  ];
  const reconcile = (container, items) => {
    const signature = JSON.stringify(items);
    if (container.dataset.entries !== signature) {
      const nodes = [];
      for (const item of items) {
        if (item.key === 'ai') {
          const sub = element('div', '', 'ai-sub');
          sub.id = 'project-ai-nav';
          const toggle = button(item.caption, () => {
            sub.hidden = !sub.hidden;
            toggle.setAttribute('aria-expanded', String(!sub.hidden));
          }, 'ai-toggle');
          const icon = consoleIcon('bot');
          icon.classList.add('console-nav-icon');
          toggle.prepend(icon);
          toggle.setAttribute('aria-expanded', 'true');
          toggle.setAttribute('aria-controls', sub.id);
          for (const view of projectAiViews) {
            const link = consoleLink('#/projects/' + id + '/ai/' + view, projectAiCaption(view));
            link.dataset.consoleNav = 'ai-' + view;
            sub.append(link);
          }
          nodes.push(toggle, sub);
          continue;
        }
        if (item.group) nodes.push(element('p', item.group, 'console-nav-label'));
        const a = consoleLink(item.href, item.caption); a.dataset.consoleNav = item.key;
        if (item.key === 'inbox') a.id = 'console-inbox-link';
        const icon = consoleIcon(item.key === 'settings' ? 'gear' : item.key === 'preferences' ? 'user' : consoleIconName(item.href)); icon.classList.add('console-nav-icon'); a.prepend(icon); nodes.push(a);
      }
      container.replaceChildren(...nodes); container.dataset.entries = signature;
    }
    for (const a of container.querySelectorAll('[data-console-nav]')) {
      if (a.dataset.consoleNav === active) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    }
  };
  reconcile(primary, rows); reconcile(settings, pinned); settings.hidden = !pinned.length;
  if (desktopProject && current?.id === id && current.repository && !current.unavailable) syncProjectAiCounts(id);
  syncConsoleInboxBadge(consoleInboxCount);
}
function syncConsoleHeaderHeight() {
  const header = document.querySelector('body > header');
  const visible = !!header && getComputedStyle(header).display !== 'none';
  const height = `${visible ? Math.ceil(header.getBoundingClientRect().height) : 0}px`;
  document.documentElement.style.setProperty('--console-header', height);
  document.body.style.setProperty('--console-header', height);
  if (typeof managementChat !== 'undefined' && managementChat?.updateViewport) managementChat.updateViewport();
}
function syncGlobalSettingsToolbar(platform) {
  const listPanel = document.querySelector('.card.list-panel');
  const toolbar = document.querySelector('.list-panel > .heading.toolbar');
  const platformHeader = $('console-platform-header');
  if (!toolbar || !platformHeader) return;
  const title = $('page-title'), count = $('count'), refresh = $('refresh');
  if (platform) {
    const group = platformHeader.querySelector('.title-group');
    if (title && title.parentElement !== group) group.append(title);
    if (count && count.parentElement !== group) group.append(count);
    if (refresh && refresh.parentElement !== platformHeader) platformHeader.append(refresh);
  } else {
    const titleGroup = toolbar.querySelector('.title-group'), actions = toolbar.querySelector('.actions');
    if (title && title.parentElement !== titleGroup) titleGroup.append(title);
    if (count && count.parentElement !== titleGroup) titleGroup.append(count);
    if (refresh && refresh.parentElement !== actions) actions.append(refresh);
  }
  platformHeader.hidden = !platform;
  toolbar.hidden = platform;
  listPanel?.classList.toggle('list-panel-frameless', platform);
  document.body.classList.toggle('console-platform-mode', platform);
}
function syncConsoleShell() {
  const signedIn = !!me && !$('workspace').hidden;
  const desktopShell = signedIn && !consoleMedia.matches;
  // #481: the account menu belongs to the page that opened it, and only lives below the phone breakpoint where
  // #console-account is visible. Close it on sign-out, route change, or widening past 767px — but do not slam it
  // shut when an async page load finishes and re-syncs the shell on the same route at the same mobile viewport.
  const accountMenu = $('console-account-menu');
  if (accountMenu && !accountMenu.hidden && (!signedIn || !consoleMedia.matches || accountMenuRoute !== (location.hash || '#/'))) {
    setAccountMenu(false);
  }
  const rolePopover = $('console-role-popover');
  if (rolePopover && !rolePopover.hidden && (!signedIn || consoleMedia.matches)) {
    setRolePopover(false);
  }
  document.body.classList.toggle('console-ready', signedIn);
  $('console-sidebar').hidden = !signedIn;
  $('console-mobile-nav').hidden = !signedIn;
  $('console-mobile-scope').hidden = !signedIn;
  // Move shared language icon button into the desktop sidebar brand header and account controls into the sidebar footer,
  // returning both to the compact header on phones or signed-out screens without recreating DOM nodes or dropping listeners.
  const localeTarget = desktopShell ? document.querySelector('#console-sidebar > .console-sidebar-brand') : $('header-tools');
  const identityTarget = desktopShell ? $('console-sidebar-meta') : $('header-tools');
  const localeSwitch = $('locale-switch'), identityBox = $('identity');
  if (localeSwitch && localeTarget && localeSwitch.parentElement !== localeTarget) {
    if (typeof setLocaleMenu === 'function') setLocaleMenu(false);
    if (localeTarget === $('header-tools') && identityBox && identityBox.parentElement === localeTarget) {
      localeTarget.insertBefore(localeSwitch, identityBox);
    } else {
      localeTarget.append(localeSwitch);
    }
  }
  if (identityBox && identityTarget && identityBox.parentElement !== identityTarget) {
    identityTarget.append(identityBox);
  }
  const permission = $('console-permission');
  const permissionTarget = desktopShell
    ? document.querySelector('#console-sidebar .console-project-picker')
    : $('console-mobile-scope');
  if (permission && permissionTarget && permission.parentElement !== permissionTarget) {
    permissionTarget.append(permission);
  }
  if (!signedIn || consoleOwner !== me.id) {
    if (typeof resetTaskCreation === 'function') resetTaskCreation();
    if (typeof resetKnowledgeFiles === 'function') resetKnowledgeFiles();
    if (typeof resetScheduleViews === 'function') resetScheduleViews();
    if (typeof resetPersonalApps === 'function') resetPersonalApps();
    consoleOwner = me?.id || null; consolePositions.clear(); consoleRouteKey = null;
    consoleInboxProjectFilter = ''; consoleInboxRepos = []; syncConsoleInboxBadge(0);
    stopDispatchBacklogWatch();
    syncConsoleScope();
    closeScopePicker(false);
    $('console-secondary-nav').replaceChildren(); $('console-page').replaceChildren();
    setAccountMenu(false);
    if (typeof setLocaleMenu === 'function') setLocaleMenu(false);
    // #481: the bar's assistant state belongs to one session. A different owner starts idle and read, so a turn left
    // running or a reply left unread by the previous user never survives the sign-out.
    updateConsoleAssistant();
  }
  if (!signedIn) {
    document.body.classList.remove('board-editor-mode');
    syncGlobalSettingsToolbar(false);
    $('console-section-region').hidden = true;
    permission?.replaceChildren();
    const pageScope = $('page-scope');
    if (pageScope) { pageScope.textContent = ''; pageScope.hidden = true; }
    syncScopePicker();
    syncDispatchBacklogWatch(false);
    syncConsoleHeaderHeight();
    return;
  }
  syncDispatchBacklogWatch(true);
  // The menu names the same person the sidebar shows beside the sign-out button.
  if (typeof renderCurrentUser === 'function') renderCurrentUser();
  $('console-account-login').textContent = userDisplayName(me);
  $('console-account-role').textContent = currentRoleText();
  // Mobile account menu shows Agent API, Personal Settings, and System Settings whenever the user has any accessible category.
  const accountSettings = $('console-account-settings');
  accountSettings.hidden = !(typeof hasAccessibleSystemSettings === 'function' ? hasAccessibleSystemSettings() : !!me);
  accountSettings.href = typeof defaultSettingsAddress === 'function' ? defaultSettingsAddress() : '#/settings/access';
  const project = projectRoute();
  syncConsoleScope();
  const consoleProject = consoleScope(), repo = repositories.find(r => String(r.id) === consoleProject);
  const mobileProjectRole = $('console-account-project-role');
  if (mobileProjectRole) {
    const activeRoleInfo = repo && typeof effectiveRoleForRepo === 'function' ? effectiveRoleForRepo(repo) : null;
    if (repo && activeRoleInfo && typeof createProjectRoleBadge === 'function') {
      mobileProjectRole.replaceChildren(
        element('span', `${t('role.popover.current_project')}：${scopeRepository(repo)}`, 'console-account-project-name'),
        createProjectRoleBadge(activeRoleInfo, { short: false }),
      );
      mobileProjectRole.hidden = false;
    } else {
      mobileProjectRole.replaceChildren();
      mobileProjectRole.hidden = true;
    }
  }
  syncRolePopover();
  syncConsoleNavigation(repo);
  if (typeof syncManagementScope === 'function') syncManagementScope();
  syncScopePicker();
  const personal = !project && personalPage(), platform = tab === 'settings' && !personal;
  const pageScope = $('page-scope');
  if (pageScope) {
    const showScope = !platform && !!project && !!repo && tab === 'costs';
    pageScope.textContent = showScope ? `${scopeOrganization(repo)} / ${scopeRepository(repo)}` : '';
    pageScope.hidden = !showScope;
  }
  syncGlobalSettingsToolbar(platform);
  // A project can be reachable while some of its features cannot run; the shared scope chrome has to say so.
  // Only the installation snapshot names the gaps, and only a super administrator may read it, so nothing is invented.
  // Until this project's own snapshot answers, never keep the badge of the project the reader just left.
  if (!repo || me.role !== 'super_admin' || !consoleGaps.has(String(repo.id))) permission.replaceChildren();
  else {
    const row = consoleGaps.get(String(repo.id));
    permission.replaceChildren(...(row?.access_gaps?.length ? [permissionBadge(row)] : []));
  }
  if (repo && me.role === 'super_admin' && !consoleGaps.has(String(repo.id))) setTimeout(() => loadConsoleGaps(String(repo.id)), 0);

  const scopeKey = project ? 'project:' + project.id : platform ? 'settings' : personal ? 'personal' : '';
  const secondary = project ? $('project-page').querySelector('.project-nav')
    : platform ? $('settings-panel').querySelector('.project-nav')
    : personal && typeof personalSettingsNav === 'function' ? personalSettingsNav() : null;
  if (secondary) {
    secondary.dataset.navScope = scopeKey;
    $('console-secondary-nav').replaceChildren(secondary);
  } else if (!scopeKey || project && !isProjectSettingsSection(project.section) || $('console-secondary-nav').firstElementChild?.dataset.navScope !== scopeKey) {
    $('console-secondary-nav').replaceChildren();
  }
  $('console-secondary-nav').hidden = !$('console-secondary-nav').childElementCount;
  const nav = $('console-secondary-nav').querySelector('nav'), sectionPicker = $('console-section');
  $('console-section-label').hidden = !nav;
  sectionPicker.replaceChildren();
  // Work navigation and settings categories share the sidebar's role-aware source.
  if (project && repo) {
    $('console-section-label').hidden = false;
    const here = project.section === 'ai' && project.item
      ? `#/projects/${project.id}/ai/${project.item}`
      : `#/projects/${project.id}/${project.section}`;
    const caption = project.section === 'ai'
      ? projectAiCaption(project.item)
      : projectSectionCaption(project.section);
    for (const [title, items] of projectNavigationGroups()) {
      const group = document.createElement('optgroup'); group.label = title;
      for (const [key, name] of items) {
        const href = `#/projects/${project.id}/${key}`; group.append(new Option(name, href, false, href === here));
      }
      sectionPicker.append(group);
    }
    if (![...sectionPicker.options].some(option => option.value === here)) {
      const missing = new Option(caption || '找不到页面', here, true, true); missing.disabled = true; sectionPicker.prepend(missing);
    }
  } else if (nav) {
    let group = null;
    for (const child of nav.children) {
      if (child.classList.contains('console-nav-label')) {
        group = document.createElement('optgroup'); group.label = child.textContent; sectionPicker.append(group); continue;
      }
      if (child.matches?.('a')) (group || sectionPicker).append(new Option(child.textContent, child.getAttribute('href'), false, child.getAttribute('aria-current') === 'page'));
    }
  }
  $('console-section-region').hidden = !sectionPicker.options.length;
  syncConsoleMobileCurrent();
  $('console-sidebar').classList.toggle('console-platform', platform);
  const isBoardEditor = Boolean(
    project?.section === 'board-editor'
    && !$('project-page').hidden
    && $('project-page').querySelector('.board-editor-page'),
  );
  document.body.classList.toggle('board-editor-mode', isBoardEditor);
  syncConsoleHeaderHeight();
}
// #481: 助手 is the assistant itself: while the chat is open the bar reports it as the current destination instead of
// naming a page underneath it. A page the bar does not carry (settings, a task) marks no destination (#1369).
const consoleMobilePages = ['workbench', 'projects', 'assistant'];
function syncConsoleMobileCurrent() {
  const chat = typeof managementChatState === 'function' ? managementChatState() : null;
  const chosen = chat?.open ? 'assistant' : tab === 'management' ? 'assistant' : tab === 'inbox' ? '' : consoleMobilePages.includes(tab) ? tab : '';
  for (const a of $('console-mobile-nav').querySelectorAll('a')) {
    if (a.dataset.page === 'assistant') a.href = '#/management';
    else if (consoleMobilePages.includes(a.dataset.page)) a.href = consolePageAddress(a.dataset.page);
    if (a.dataset.page === chosen) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
}
// The account menu is a small disclosure, not a dialog: Escape closes it and hands focus back to the control that opened
// it, and opening it moves focus inside so the keyboard reaches the entries without passing through the page behind.
function setAccountMenu(open) {
  const account = $('console-account'), menu = $('console-account-menu');
  if (!account || !menu) return;
  if (open && typeof setLocaleMenu === 'function') setLocaleMenu(false);
  if (open) setRolePopover(false);
  menu.hidden = !open; account.setAttribute('aria-expanded', open ? 'true' : 'false');
  accountMenuRoute = open ? (location.hash || '#/') : '';
  if (open) menu.querySelector('a, button')?.focus();
}
function syncRolePopover() {
  const popover = $('console-role-popover');
  if (!popover || !me) return;
  popover.setAttribute('aria-label', t('role.popover.title'));
  const expired = typeof sessionExpired !== 'undefined' && sessionExpired;
  if (expired) {
    setRolePopover(false);
    return;
  }
  const consoleProject = typeof consoleScope === 'function' ? consoleScope() : null;
  const repo = consoleProject ? repositories.find(r => String(r.id) === String(consoleProject)) : null;
  const activeRole = repo && typeof effectiveRoleForRepo === 'function'
    ? effectiveRoleForRepo(repo)
    : (current && String(current.id) === String(consoleProject) && current.myRole
      ? { role: current.myRole, sources: current.myRoleSources || [], canConfigure: current.canConfigure === true, canWrite: current.canWriteTasks === true }
      : null);
  const head = element('div', '', 'role-popover-head');
  const headCopy = element('div', '', 'role-popover-head-copy');
  headCopy.append(
    element('strong', userDisplayName(me), 'role-popover-user'),
    element('p', me.role === 'super_admin' ? t('role.account.super_desc') : t('role.account.standard_desc'), 'role-popover-platform muted'),
  );
  head.append(headCopy, element('span', t('role.popover.badge'), 'role-pill role-pill-neutral'));

  const nodes = [head];
  if (repo && activeRole) {
    const currentBox = element('div', '', 'role-popover-current');
    currentBox.dataset.testid = 'role-popover-current';
    const currentHead = element('div', '', 'role-popover-current-head');
    currentHead.append(
      element('span', `${t('role.popover.current_project')}：${repo.full_name}`, 'role-popover-project'),
      createProjectRoleBadge(activeRole, { short: false }),
    );
    const sourceText = formatRoleSources(activeRole.sources, activeRole.role);
    currentBox.append(currentHead);
    if (sourceText) currentBox.append(element('p', t('role.popover.source', { source: sourceText }), 'role-popover-source muted'));
    const cap = roleCapabilitySummary(activeRole);
    if (cap) currentBox.append(element('p', cap, 'role-popover-cap'));
    nodes.push(currentBox);
  }

  if (me.role === 'super_admin') {
    nodes.push(element('p', t('role.popover.super_note'), 'role-popover-note muted'));
  } else {
    const counts = summarizeAccountRoles(repositories);
    if (counts.total > 0) {
      const summary = element('div', '', 'role-popover-summary');
      summary.append(element('span', `${t('role.popover.all_projects')}：`, 'role-popover-summary-label muted'));
      if (counts.admin > 0) summary.append(element('span', t('role.popover.count_admin', { count: counts.admin }), 'role-pill role-pill-brand'));
      if (counts.member > 0) summary.append(element('span', t('role.popover.count_member', { count: counts.member }), 'role-pill role-pill-info'));
      if (counts.delegated > 0) summary.append(element('span', t('role.popover.count_delegated', { count: counts.delegated }), 'role-pill role-pill-teal'));
      if (counts.reader > 0) summary.append(element('span', t('role.popover.count_reader', { count: counts.reader }), 'role-pill role-pill-neutral'));
      nodes.push(summary);
    } else {
      nodes.push(element('p', t('role.popover.no_projects'), 'role-popover-note muted'));
    }
  }

  const foot = element('div', '', 'role-popover-foot');
  const detailLink = element('a', t('role.popover.identity_link'), 'role-popover-link');
  detailLink.href = '#/identity';
  detailLink.addEventListener('click', () => setRolePopover(false));
  foot.append(element('span', t('role.popover.sync_hint'), 'muted'), detailLink);
  nodes.push(foot);
  popover.replaceChildren(...nodes);
}
function setRolePopover(open) {
  const popover = $('console-role-popover'), who = $('who');
  if (!popover || !who) return;
  const expired = typeof sessionExpired !== 'undefined' && sessionExpired;
  if (open && (!me || expired || consoleMedia.matches)) return;
  if (open) {
    if (typeof setLocaleMenu === 'function') setLocaleMenu(false);
    setAccountMenu(false);
    syncRolePopover();
  }
  popover.hidden = !open;
  who.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) popover.querySelector('a, button')?.focus({ preventScroll: true });
}
// The mobile bar carries the live assistant state while another console page is open.
function updateConsoleAssistant() {
  const link = $('console-mobile-nav').querySelector('a[data-page="assistant"]'); if (!link) return;
  const chat = typeof managementChatState === 'function' ? managementChatState() : null;
  const running = !!chat?.active, unread = !running && !!chat?.unread;
  if (running) link.dataset.active = '1'; else delete link.dataset.active;
  if (unread) link.dataset.unread = '1'; else delete link.dataset.unread;
  link.setAttribute('aria-label', '助手' + (running ? ' · 正在处理' : unread ? ' · 未读' : ''));
  link.classList.toggle('console-nav-busy', running);
  syncConsoleMobileCurrent();
}
async function renderConsoleInbox(request) {
  const page = $('console-page'), match = consoleInboxRoute(), id = match?.[1] === 'all' ? '' : match?.[1] || '', offset = Number(match?.[2] || 0);
  const effectiveRepoId = id || consoleInboxProjectFilter || '';
  const scopedRepo = id ? repositories.find(r => String(r.id) === String(id)) : null;
  const head = element('div', '', 'console-page-head console-page-head-split'), title = element('div', '', 'console-page-head-copy');
  const eyebrow = element('p', '需要关注', 'eyebrow');
  if (scopedRepo) eyebrow.prepend(`${scopeOrganization(scopedRepo)} / ${scopeRepository(scopedRepo)} · `);
  else eyebrow.hidden = true;
  title.append(
    eyebrow,
    element('h1', '待处理'),
    element('p', '聚合需要你拍板决定、检视合入 PR 与处理的系统异常；自动排队和正常执行不计入。具体操作以当前权限和任务确认记录为准。', 'muted'),
  );
  const filters = element('div', '', 'console-inbox-filters');
  let projectSelect = null;
  const populateProjectSelect = list => {
    if (!projectSelect) return;
    const prev = consoleInboxProjectFilter || '';
    projectSelect.replaceChildren(new Option('全部项目', ''));
    const seen = new Set();
    for (const r of list || []) {
      const rid = String(r.id);
      if (seen.has(rid)) continue;
      seen.add(rid);
      const label = r.total != null ? `${r.full_name || rid} (${r.total})` : (r.full_name || rid);
      projectSelect.append(new Option(label, rid, false, rid === prev));
    }
    if (prev && !seen.has(prev)) {
      const fallback = repositories.find(r => String(r.id) === prev);
      projectSelect.append(new Option(fallback?.full_name || prev, prev, false, true));
    }
    projectSelect.value = prev;
    projectSelect.hidden = projectSelect.options.length <= 1;
  };
  if (!id) {
    projectSelect = document.createElement('select');
    projectSelect.className = 'wb-inbox-project-select';
    projectSelect.setAttribute('aria-label', '按项目筛选待处理');
    projectSelect.dataset.testid = 'inbox-project-filter';
    populateProjectSelect(consoleInboxRepos.length ? consoleInboxRepos : repositories);
    projectSelect.addEventListener('change', () => {
      consoleInboxProjectFilter = projectSelect.value;
      if (offset > 0) location.hash = '#/inbox';
      else void renderConsoleInbox(++renderVersion);
    });
    filters.append(projectSelect);
  }
  filters.append(button('刷新待处理', () => renderConsoleInbox(++renderVersion), 'btn-secondary'));
  head.append(title, filters); page.replaceChildren(head);
  // #934: start requests (#933) wait for a super administrator before any task exists, so they head the inbox.
  if (!effectiveRepoId && me.role === 'super_admin' && typeof renderStartRequests === 'function') {
    const requests = element('div', '', 'console-start-requests'); page.append(requests);
    void renderStartRequests(requests, () => request === renderVersion && tab === 'inbox' && requests.isConnected);
  }
  const body = element('div', '', 'console-inbox'); body.setAttribute('aria-busy', 'true');
  body.append(consoleState('正在读取待处理事项', '按当前授权范围读取待决策、待检视 PR 与异常任务。', { tone: 'loading' })); page.append(body);
  try {
    const params = new URLSearchParams({ limit: '50', offset: String(offset) });
    if (effectiveRepoId) params.set('repository_id', effectiveRepoId);
    const result = await api('/api/workbench?' + params);
    if (request !== renderVersion || tab !== 'inbox' || !body.isConnected) return;
    if (!id) {
      if (!effectiveRepoId && Array.isArray(result.repositories)) {
        consoleInboxRepos = result.repositories;
        populateProjectSelect(consoleInboxRepos);
        syncConsoleInboxBadge(result.counts?.total ?? 0);
      } else if (projectSelect && !consoleInboxRepos.length && Array.isArray(result.repositories)) {
        populateProjectSelect(result.repositories);
      }
    }
    const decisions = offset === 0 && Array.isArray(result.decisions) ? result.decisions : [];
    const humanReviews = offset === 0 && Array.isArray(result.human_reviews) ? result.human_reviews : [];
    const blockers = Array.isArray(result.blockers) ? result.blockers : [];
    body.replaceChildren();
    if (!decisions.length && !humanReviews.length && !blockers.length) {
      body.append(consoleState('当前范围没有待处理任务', '这表示未发现待拍板、待检视 PR 或等待/失败事项，不代表服务、CI 或其他任务已经全部成功。'));
      const next = element('div', '', 'console-inbox-next');
      next.append(
        consoleLink(effectiveRepoId ? `#/projects/${effectiveRepoId}/overview` : '#/projects', effectiveRepoId ? '查看项目总览' : '查看项目列表'),
        consoleLink(consolePageAddress('new-task', effectiveRepoId || null), '新建任务'),
      );
      body.append(next);
    } else {
      if (decisions.length && typeof renderWorkbenchDecisionCard === 'function') {
        const sec = element('section', '', 'wb-inbox-group');
        sec.dataset.testid = 'inbox-group-decisions';
        const gHead = element('div', '', 'wb-inbox-group-head');
        gHead.append(element('h2', '待我决定', 'wb-section-title'), element('span', String(decisions.length), 'wb-section-count is-warning'));
        const list = element('div', '', 'wb-card-list');
        for (const item of decisions) {
          list.append(renderWorkbenchDecisionCard(item, {
            showProject: !effectiveRepoId,
            canWriteTasks: item.can_write_tasks !== false,
            onResponded: () => renderConsoleInbox(++renderVersion),
            headingTag: 'h3',
          }));
        }
        sec.append(gHead, list);
        body.append(sec);
      }
      if (humanReviews.length && typeof renderWorkbenchReviewCard === 'function') {
        const sec = element('section', '', 'wb-inbox-group');
        sec.dataset.testid = 'inbox-group-reviews';
        const gHead = element('div', '', 'wb-inbox-group-head');
        gHead.append(element('h2', '待我检视 PR', 'wb-section-title'), element('span', String(humanReviews.length), 'wb-section-count is-info'));
        const list = element('div', '', 'wb-card-list');
        for (const pr of humanReviews) {
          list.append(renderWorkbenchReviewCard(pr, { showProject: !effectiveRepoId, headingTag: 'h3' }));
        }
        sec.append(gHead, list);
        body.append(sec);
      }
      if (blockers.length) {
        const sec = element('section', '', 'wb-inbox-group');
        sec.dataset.testid = 'inbox-group-blockers';
        const gHead = element('div', '', 'wb-inbox-group-head');
        gHead.append(element('h2', '系统与异常', 'wb-section-title'), element('span', String(result.blockers_total ?? blockers.length), 'wb-section-count is-danger'));
        sec.append(gHead, element('p', `本页 ${blockers.length} 项 · 按最近状态变更时间从早到晚排列`, 'muted'));
        for (const row of blockers) {
          sec.append(consoleTaskRow(row, true, { headingTag: 'h3' }));
        }
        body.append(sec);
      }
    }
    const paging = element('nav', '', 'console-inbox-paging'); paging.setAttribute('aria-label', '待处理分页');
    const href = next => id ? consolePageAddress('inbox', id) + '/' + next : '#/inbox/all/' + next;
    // The explicit "all" segment preserves an unscoped page when navigating pagination links.
    if (offset) paging.append(consoleLink(href(Math.max(0, offset - 50)), '上一页'));
    if (result.blockers_has_more) paging.append(consoleLink(href(offset + 50), '下一页'));
    body.append(paging);
  } catch (err) {
    if (request !== renderVersion || !body.isConnected) return;
    body.replaceChildren(consoleState('待处理事项未能读取', readErrorText(err) + '。尚不能判断是否有待处理任务。', { tone: 'error', retry: () => renderConsoleInbox(++renderVersion) }));
  } finally { body.removeAttribute('aria-busy'); }
}
async function renderConsolePage(request) {
  if (tab === 'not-found') renderNotFoundPage();
  else if (tab === 'task') await renderTaskRoute(request);
  else if (tab === 'new-task') await renderNewTask(request);
  else if (tab === 'conversations') await renderChannelConsole(request);
  else if (tab === 'workbench') await renderConsoleWorkbench(request);
  else {
    await renderConsoleInbox(request);
    const origin = consoleInboxReturn;
    if (request === renderVersion && tab === 'inbox' && origin?.actor === me && origin.address === location.hash) {
      consoleInboxReturn = null; restoreInboxPosition(origin);
    }
  }
}
// Keep only position/focus metadata in memory: never persist field values, passwords or credentials.
function rememberConsolePosition() {
  if (!me || !consoleRouteKey) return;
  consolePositions.set(consoleRouteKey, { y: scrollY, focus: document.activeElement?.id });
}
function restoreConsolePosition() {
  if (consoleRouteKey === location.hash) return;
  consoleRouteKey = location.hash;
  if (typeof hasPendingTaskReturn === 'function' && hasPendingTaskReturn()) return;
  const key = consoleRouteKey, saved = consolePositions.get(key);
  requestAnimationFrame(() => {
    if (location.hash !== key) return;
    if (typeof hasPendingTaskReturn === 'function' && hasPendingTaskReturn()) return;
    scrollTo(0, saved?.y || 0);
    if (saved?.focus) document.getElementById(saved.focus)?.focus({ preventScroll: true });
  });
}

// #554: one linear SVG set for workspace navigation. Icons are decorative
// (aria-hidden); the visible caption remains the accessible name.
function consoleIcon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'console-icon console-icon-' + name);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const shapes = (consoleIcon.shapes[name] || consoleIcon.shapes.link);
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(ns, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    svg.append(node);
  }
  return svg;
}
consoleIcon.shapes = {
  home: [['path', { d: 'M4 11.5 12 4l8 7.5' }], ['path', { d: 'M6 10.8V20a1 1 0 0 0 1 1h3.5v-6h3v6H17a1 1 0 0 0 1-1v-9.2' }]],
  board: [['rect', { x: '3.5', y: '4', width: '5', height: '16', rx: '1' }], ['rect', { x: '9.5', y: '4', width: '5', height: '10', rx: '1' }], ['rect', { x: '15.5', y: '4', width: '5', height: '13', rx: '1' }]],
  inbox: [['path', { d: 'M4 13h4l1.2 2.4a1 1 0 0 0 .9.6h3.8a1 1 0 0 0 .9-.6L16 13h4' }], ['path', { d: 'M5.5 13 7 20h10l1.5-7' }], ['path', { d: 'M12 4v8' }], ['path', { d: 'M8.5 8.5 12 12l3.5-3.5' }]],
  chat: [['path', { d: 'M5 6h14a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2H9l-4.5 3.2V8a2 2 0 0 1 2-2z' }]],
  messages: [['path', { d: 'M7 15.5H5.5A1.5 1.5 0 0 1 4 14V6.5A1.5 1.5 0 0 1 5.5 5h11A1.5 1.5 0 0 1 18 6.5V8' }], ['path', { d: 'M8 10h11.5A1.5 1.5 0 0 1 21 11.5V18a1.5 1.5 0 0 1-1.5 1.5H14l-3.5 2.4V19.5H9.5A1.5 1.5 0 0 1 8 18z' }]],
  chart: [['path', { d: 'M4 19V5' }], ['path', { d: 'M4 19h16' }], ['path', { d: 'M8 19v-6' }], ['path', { d: 'M12 19V8' }], ['path', { d: 'M16 19v-9' }]],
  webhook: [['circle', { cx: '6.5', cy: '12', r: '2.4' }], ['circle', { cx: '17.5', cy: '6.5', r: '2.4' }], ['circle', { cx: '17.5', cy: '17.5', r: '2.4' }], ['path', { d: 'M8.7 11.1 15.3 7.5' }], ['path', { d: 'M8.7 12.9 15.3 16.5' }]],
  user: [['circle', { cx: '12', cy: '8', r: '3.2' }], ['path', { d: 'M5 19.5c0-3.3 3.1-5.7 7-5.7s7 2.4 7 5.7' }]],
  users: [['circle', { cx: '9', cy: '8', r: '2.8' }], ['path', { d: 'M3.5 19c0-2.9 2.5-5 5.5-5s5.5 2.1 5.5 5' }], ['circle', { cx: '16.5', cy: '8.5', r: '2.3' }], ['path', { d: 'M15 14.2c2.4.4 4.5 2.1 4.5 4.8' }]],
  gear: [['circle', { cx: '12', cy: '12', r: '3' }], ['path', { d: 'M12 3.5v2.2M12 18.3v2.2M4.9 6.5l1.6 1.6M17.5 15.9l1.6 1.6M3.5 12h2.2M18.3 12h2.2M4.9 17.5l1.6-1.6M17.5 8.1l1.6-1.6' }]],
  plus: [['rect', { x: '4', y: '4', width: '16', height: '16', rx: '2' }], ['path', { d: 'M12 8v8M8 12h8' }]],
  badge: [['path', { d: 'M7 4.5h10a1.5 1.5 0 0 1 1.5 1.5v10.2l-6.5 4-6.5-4V6A1.5 1.5 0 0 1 7 4.5z' }], ['circle', { cx: '12', cy: '10', r: '2.1' }], ['path', { d: 'M8.8 16c.7-1.3 1.9-2 3.2-2s2.5.7 3.2 2' }]],
  plug: [['path', { d: 'M9 7V3M15 7V3' }], ['path', { d: 'M8 7h8v5.5a4 4 0 0 1-3 3.87V21h-2v-4.63A4 4 0 0 1 8 12.5z' }]],
  drive: [['rect', { x: '3.5', y: '6', width: '17', height: '12', rx: '2' }], ['path', { d: 'M3.5 13h17' }], ['circle', { cx: '16.5', cy: '16', r: '1' }]],
  package: [['path', { d: 'M4.5 8.5 12 4.5l7.5 4V16.5L12 20.5 4.5 16.5z' }], ['path', { d: 'M12 20.5v-8' }], ['path', { d: 'M4.5 8.5 12 12.5l7.5-4' }]],
  book: [['path', { d: 'M5 5.5A2.5 2.5 0 0 1 7.5 3H19v16.5H7.5A2.5 2.5 0 0 0 5 21z' }], ['path', { d: 'M5 5.5v15.5' }], ['path', { d: 'M8.5 7.5h7' }]],
  pulse: [['path', { d: 'M3 12h4l2-6 4 12 2-6h6' }]],
  sliders: [['path', { d: 'M5 8h14M5 16h14' }], ['circle', { cx: '9', cy: '8', r: '2' }], ['circle', { cx: '15', cy: '16', r: '2' }]],
  calendar: [['rect', { x: '4', y: '5', width: '16', height: '15', rx: '2' }], ['path', { d: 'M8 3v4M16 3v4M4 10h16' }]],
  monitor: [['rect', { x: '3.5', y: '4', width: '17', height: '12', rx: '1.5' }], ['path', { d: 'M8 20h8M12 16v4' }]],
  cpu: [['rect', { x: '7', y: '7', width: '10', height: '10', rx: '1.5' }], ['path', { d: 'M12 3.5v3.5M12 17v3.5M3.5 12H7M17 12h3.5M6.2 6.2l2 2M15.8 15.8l2 2M17.8 6.2l-2 2M8.2 15.8l-2 2' }]],
  map: [['path', { d: 'M9 4.5 3.5 7v13L9 17.5 15 20.5 20.5 18V5L15 7.5z' }], ['path', { d: 'M9 4.5v13M15 7.5v13' }]],
  bot: [['rect', { x: '5', y: '8', width: '14', height: '11', rx: '2.5' }], ['path', { d: 'M12 8V4.5M9.5 4.5h5' }], ['circle', { cx: '9.2', cy: '13', r: '1' }], ['circle', { cx: '14.8', cy: '13', r: '1' }]],
  issue: [['circle', { cx: '12', cy: '12', r: '8.5' }], ['circle', { cx: '12', cy: '12', r: '2', fill: 'currentColor', stroke: 'none' }]],
  pr: [['circle', { cx: '6.5', cy: '6.5', r: '2.3' }], ['circle', { cx: '6.5', cy: '17.5', r: '2.3' }], ['circle', { cx: '17.5', cy: '17.5', r: '2.3' }], ['path', { d: 'M6.5 8.8v6.4' }], ['path', { d: 'M13 6.5h2.5a2 2 0 0 1 2 2v6.7' }], ['path', { d: 'M15 4.5 13 6.5l2 2' }]],
  download: [['path', { d: 'M12 4v11' }], ['path', { d: 'M8 11.5 12 15.5 16 11.5' }], ['path', { d: 'M5 19h14' }]],
  folder: [['path', { d: 'M3.5 7.5A1.5 1.5 0 0 1 5 6h5l2 2.5h7A1.5 1.5 0 0 1 20.5 10v7.5a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 18z' }]],
  file: [['path', { d: 'M6 4h8l4 4v12H6zM14 4v4h4M9 12h6M9 16h6' }]],
  message: [['path', { d: 'M5 5.5h14A1.5 1.5 0 0 1 20.5 7v8A1.5 1.5 0 0 1 19 16.5H9L5 20v-3.5H5A1.5 1.5 0 0 1 3.5 15V7A1.5 1.5 0 0 1 5 5.5z' }]],
  link: [['circle', { cx: '12', cy: '12', r: '8.5' }], ['path', { d: 'M12 8v8M8 12h8' }]],
  // consoleState() marks: an empty tray, and an alert for a failed read.
  tray: [['path', { d: 'M4 13h4l1.2 2.4a1 1 0 0 0 .9.6h3.8a1 1 0 0 0 .9-.6L16 13h4' }], ['path', { d: 'M5.5 13 7 20h10l1.5-7' }], ['path', { d: 'M12 4v8' }], ['path', { d: 'M8.5 8.5 12 12l3.5-3.5' }]],
  alert: [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M12 8v5M12 16.5h.01' }]],
  logout: [['path', { d: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4' }], ['path', { d: 'M16 17l5-5-5-5' }], ['path', { d: 'M21 12H9' }]],
  globe: [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M3.6 9h16.8M3.6 15h16.8' }], ['path', { d: 'M12 3a13.5 13.5 0 0 0 0 18' }], ['path', { d: 'M12 3a13.5 13.5 0 0 1 0 18' }]],
  grid: [['rect', { x: '4', y: '4', width: '6.5', height: '6.5', rx: '1.2' }], ['rect', { x: '13.5', y: '4', width: '6.5', height: '6.5', rx: '1.2' }], ['rect', { x: '4', y: '13.5', width: '6.5', height: '6.5', rx: '1.2' }], ['rect', { x: '13.5', y: '13.5', width: '6.5', height: '6.5', rx: '1.2' }]],
  chevronDown: [['path', { d: 'M6 9l6 6 6-6' }]],
  moreHorizontal: [['circle', { cx: '6', cy: '12', r: '1.3' }], ['circle', { cx: '12', cy: '12', r: '1.3' }], ['circle', { cx: '18', cy: '12', r: '1.3' }]]
};
function consoleIconName(href) {
  const path = String(href || '').replace(/^#/, '');
  if (/^\/projects\/[^/]+\/overview/.test(path) || path === '/projects') return 'home';
  if (/\/board(?:-editor)?(?:\/|\?|$)/.test(path)) return 'board';
  if (/\/new-task(?:\/|$)/.test(path)) return 'plus';
  if (/\/inbox(?:\/|$)/.test(path)) return 'inbox';
  if (/\/management(\/|$)/.test(path) || path === '/management') return 'chat';
  if (/^\/conversations/.test(path)) return 'messages';
  if (/\/costs(?:\/|$)/.test(path)) return 'chart';
  if (/feishu/.test(path)) return 'message';
  if (/github-apps/.test(path)) return 'bot';
  if (/\/agent-tokens(?:\/|$)/.test(path)) return 'bot';
  if (/^\/identity/.test(path)) return 'badge';
  if (/storage/.test(path)) return 'drive';
  if (/^\/preferences/.test(path)) return 'user';
  if (/\/release(\/|$)/.test(path)) return 'package';
  if (/\/knowledge(\/|$)/.test(path)) return 'book';
  if (/\/activity(\/|$)/.test(path)) return 'pulse';
  if (/\/roles(\/|$)/.test(path)) return 'users';
  if (/\/model(\/|$)/.test(path) || /\/models(\/|$)/.test(path) || /\/nodes(\/|$)/.test(path)) return 'cpu';
  if (/machine|computers/.test(path)) return 'monitor';
  if (/schedules/.test(path)) return 'calendar';
  if (/\/members(\/|$)/.test(path) || /\/users(\/|$)/.test(path) || /\/organizations(\/|$)/.test(path)) return 'users';
  if (/\/integrations(\/|$)/.test(path)) return 'plug';
  if (/\/automation(\/|$)/.test(path)) return 'sliders';
  if (/\/assistant(\/|$)/.test(path) || /\/basic(\/|$)/.test(path) || /management-assistant|service-roles/.test(path)) return 'sliders';
  if (/\/feedback(\/|$)/.test(path)) return 'messages';
  if (/onboarding/.test(path)) return 'map';
  if (/\/accounts(\/|$)/.test(path) || /\/github(\/|$)/.test(path)) return 'bot';
  if (/installations/.test(path)) return 'download';
  if (/\/operations(\/|$)/.test(path)) return 'drive';
  if (/\/access(\/|$)/.test(path)) return 'plug';
  if (/^\/settings\/projects/.test(path)) return 'folder';
  if (/^\/settings/.test(path)) return 'gear';
  if (/^\/projects\//.test(path)) return 'folder';
  return 'link';
}

function initConsoleShell() {
  const sidebar = $('console-sidebar'), header = document.querySelector('body > header');
  new ResizeObserver(() => syncConsoleHeaderHeight()).observe(header);
  initScopePicker();
  const sidebarBrand = element('div', '', 'console-sidebar-brand');
  const sidebarBrandCopy = header.querySelector('.brand').cloneNode(true);
  sidebarBrandCopy.classList.add('console-sidebar-brand-copy');
  sidebarBrand.append(sidebarBrandCopy);
  const scopeCaption = element('span', t('nav.switch_project')); scopeCaption.setAttribute('data-i18n', 'nav.switch_project');
  const scopeKbd = element('kbd', /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent) ? '⌘K' : 'Ctrl K', 'console-scope-kbd');
  scopeKbd.setAttribute('aria-hidden', 'true');
  const scope = element('div', '', 'console-project-picker');
  const permission = element('div', '', 'console-permission'); permission.id = 'console-permission';
  scope.append(scopeCaption, scopeKbd, scopePickerButton('console-project'), permission);
  const tabs = $('tabs'), primary = element('div', '', 'console-primary-nav'), settings = element('div', '', 'console-settings-nav');
  settings.setAttribute('role', 'group'); settings.setAttribute('aria-label', t('nav.settings_group'));
  settings.setAttribute('data-i18n', 'nav.settings_group'); settings.setAttribute('data-i18n-attr', 'aria-label');
  const sidebarMeta = element('div', '', 'console-sidebar-meta'); sidebarMeta.id = 'console-sidebar-meta';
  tabs.replaceChildren(primary, settings); sidebar.append(sidebarBrand, scope, tabs, sidebarMeta);
  const platformHeader = element('div', '', 'console-platform-header'); platformHeader.id = 'console-platform-header'; platformHeader.hidden = true;
  platformHeader.append(element('div', '', 'title-group'));
  const secondary = element('div', '', 'console-secondary-nav'); secondary.id = 'console-secondary-nav'; secondary.hidden = true;
  const sectionRegion = element('div', '', 'console-section-region'); sectionRegion.id = 'console-section-region'; sectionRegion.hidden = true;
  const mobileScope = element('div', '', 'console-mobile-scope'); mobileScope.id = 'console-mobile-scope'; mobileScope.hidden = true;
  mobileScope.append(scopePickerButton('console-mobile-project'));
  const backlogBanner = element('div', '', 'dispatch-backlog-banner');
  backlogBanner.id = 'dispatch-backlog-banner';
  backlogBanner.dataset.testid = 'dispatch-backlog-banner';
  backlogBanner.setAttribute('role', 'alert');
  backlogBanner.hidden = true;
  $('main-content').prepend(mobileScope, backlogBanner, platformHeader, sectionRegion, secondary);
  new ResizeObserver(() => syncConsoleBacklogHeight()).observe(backlogBanner);
  document.addEventListener('visibilitychange', () => {
    const expired = typeof sessionExpired !== 'undefined' && sessionExpired;
    if (document.hidden || !me || me.role !== 'super_admin' || expired) return;
    if (Date.now() - consoleDispatchBacklogLastReadAt >= CONSOLE_DISPATCH_BACKLOG_POLL_MS) {
      void pollDispatchBacklog();
    } else if (!consoleDispatchBacklogTimer && !consoleDispatchBacklogReading) {
      scheduleDispatchBacklogPoll(Math.max(1000, CONSOLE_DISPATCH_BACKLOG_POLL_MS - (Date.now() - consoleDispatchBacklogLastReadAt)));
    }
  });
  // The fixed assistant page and the board's filter scroller share the space the mobile range bar consumes.
  new ResizeObserver(() => {
    const height = mobileScope.getBoundingClientRect().height;
    document.documentElement.style.setProperty('--console-scope-height', height ? Math.ceil(height + 12) + 'px' : '0px');
  }).observe(mobileScope);
  const sectionCaption = element('span', t('nav.current_page')); sectionCaption.setAttribute('data-i18n', 'nav.current_page');
  const section = element('label', '', 'console-section-picker'); section.append(sectionCaption);
  const sectionPicker = document.createElement('select'); section.id = 'console-section-label'; sectionPicker.id = 'console-section'; sectionPicker.setAttribute('aria-label', t('nav.current_page')); sectionPicker.setAttribute('data-i18n', 'nav.current_page'); sectionPicker.setAttribute('data-i18n-attr', 'aria-label'); section.hidden = true;
  sectionPicker.addEventListener('change', () => { location.hash = sectionPicker.value; }); section.append(sectionPicker); sectionRegion.append(section);
  // #481, #1369: the phone bar carries the same all-projects pages as the sidebar, scoped like it. Linear SVG icons (#554)
  // are decorative; the link's text — and its accessible name — is exactly its destination, and the badge stays decorative.
  // Settings live in the account menu below, and a project's other pages in the page picker.
  const mobile = element('nav', '', 'console-mobile-nav'); mobile.id = 'console-mobile-nav'; mobile.hidden = true; mobile.setAttribute('aria-label', t('nav.mobile')); mobile.setAttribute('data-i18n', 'nav.mobile'); mobile.setAttribute('data-i18n-attr', 'aria-label');
  for (const [key, href, captionKey, iconName] of [
    ['workbench', '#/workbench', 'nav.workbench', 'home'], ['projects', '#/projects', 'nav.projects', 'folder'],
    ['assistant', '#/management', 'nav.assistant', 'chat']]) {
    const caption = t(captionKey);
    const a = consoleLink(href, caption);
    a.dataset.page = key; a.setAttribute('aria-label', caption);
    const icon = consoleIcon(iconName); icon.classList.add('console-nav-icon'); a.prepend(icon);
    const mobileLabel = [...a.querySelectorAll('span')].find(s => !s.classList.contains('console-nav-badge'));
    if (mobileLabel) mobileLabel.setAttribute('data-i18n', captionKey);
    const badge = element('span', '', 'console-nav-badge'); badge.setAttribute('aria-hidden', 'true'); a.append(badge);
    if (key === 'assistant') a.addEventListener('click', event => {
      event.preventDefault();
      if (typeof openManagementPage === 'function') Promise.resolve(openManagementPage()).catch(error);
    });
    mobile.append(a);
  }
  document.body.append(mobile);
  // #481: the phone header cannot carry a login, a role and a separate sign-out button. They move into one account menu
  // that opens from a single control; the working sign-out handler stays the one the header always had.
  // Personal settings is a pinned rail entry (syncConsoleNavigation); the desktop account card keeps only sign-out.
  const identity = $('identity');
  const logoutBtn = $('logout');
  if (logoutBtn) {
    logoutBtn.removeAttribute('data-i18n');
    const logoutIcon = consoleIcon('logout');
    logoutIcon.classList.add('console-nav-icon');
    const logoutLabel = element('span', t('chrome.logout'));
    logoutLabel.setAttribute('data-i18n', 'chrome.logout');
    logoutBtn.replaceChildren(logoutIcon, logoutLabel);
  }
  const account = button('', () => setAccountMenu($('console-account-menu').hidden), 'quiet console-account');
  account.id = 'console-account'; account.setAttribute('aria-expanded', 'false');
  account.setAttribute('aria-controls', 'console-account-menu'); account.setAttribute('aria-label', t('chrome.account_menu')); account.setAttribute('data-i18n', 'chrome.account_menu'); account.setAttribute('data-i18n-attr', 'aria-label');
  const mark = element('span', '', 'console-account-mark'); mark.setAttribute('aria-hidden', 'true'); mark.append(consoleIcon('moreHorizontal')); account.append(mark);
  const accountMenu = element('div', '', 'console-account-menu'); accountMenu.id = 'console-account-menu'; accountMenu.hidden = true;
  const accountLogin = element('p', '', 'console-account-login'), accountRole = element('p', '', 'console-account-role');
  accountLogin.id = 'console-account-login'; accountRole.id = 'console-account-role';
  const accountProjectRole = element('div', '', 'console-account-project-role');
  accountProjectRole.id = 'console-account-project-role'; accountProjectRole.hidden = true;
  // Mobile account menu carries Agent API, Personal Settings, System Settings (shown whenever accessible) and the Feishu
  // conversations page, which the phone bar does not carry.
  const accountLink = (href, key) => {
    const link = consoleLink(href, t(key)), label = link.querySelector('span'); if (label) label.setAttribute('data-i18n', key);
    return link;
  };
  const accountProfile = accountLink('#/identity/profile', 'nav.profile');
  const accountAgent = accountLink('#/identity/agent-tokens', 'nav.agent_tokens');
  const accountPrefs = accountLink('#/identity', 'nav.preferences'), accountSettings = accountLink('#/settings/access', 'nav.settings');
  const accountConversations = accountLink('#/conversations', 'nav.conversations');
  accountSettings.id = 'console-account-settings'; accountSettings.hidden = true;
  accountMenu.append(accountLogin, accountRole, accountProjectRole, accountProfile, accountAgent, accountPrefs, accountSettings, accountConversations, button(t('chrome.logout'), () => $('logout').click(), 'quiet console-account-signout'));
  const rolePopover = element('div', '', 'console-role-popover');
  rolePopover.id = 'console-role-popover';
  rolePopover.dataset.testid = 'console-role-popover';
  rolePopover.setAttribute('role', 'dialog');
  rolePopover.setAttribute('aria-label', t('role.popover.title'));
  rolePopover.setAttribute('data-i18n', 'role.popover.title');
  rolePopover.setAttribute('data-i18n-attr', 'aria-label');
  rolePopover.hidden = true;
  identity.append(account, accountMenu, rolePopover);
  const whoEl = $('who');
  if (whoEl) {
    const togglePopover = event => {
      if (consoleMedia.matches || !me) return;
      event.preventDefault();
      setRolePopover(rolePopover.hidden);
    };
    whoEl.addEventListener('click', togglePopover);
    whoEl.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') togglePopover(event);
    });
  }
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (!$('console-account-menu').hidden) {
      event.preventDefault(); setAccountMenu(false); $('console-account').focus();
    } else if (!$('console-role-popover').hidden) {
      event.preventDefault(); setRolePopover(false); $('who')?.focus();
    }
  });
  document.addEventListener('click', event => {
    const menu = $('console-account-menu');
    if (!menu.hidden && !event.target.closest('#identity')) setAccountMenu(false);
    const popover = $('console-role-popover');
    if (!popover.hidden && !event.target.closest('#identity')) setRolePopover(false);
  });
  addEventListener('hashchange', () => setRolePopover(false));
  // Defer focus transfer until click so restored mobile navigation cannot steal pointer-up.
  // Commit the editor's change before the button handler captures a command or submitted draft.
  let pressedAction = null;
  document.addEventListener('pointerdown', event => {
    pressedAction = null;
    const control = event.target.closest('button'), focused = document.activeElement;
    if (consoleMedia.matches && document.body.classList.contains('console-ready') && event.button === 0
      && control && focused.matches('input,textarea')) {
      event.preventDefault(); pressedAction = control;
    }
  });
  document.addEventListener('pointercancel', () => { pressedAction = null; });
  document.addEventListener('click', event => {
    const control = event.target.closest('button');
    if (control && control === pressedAction) control.focus({ preventScroll: true });
    pressedAction = null;
  }, true);
  document.addEventListener('click', event => { if (event.target.closest('a[href^="#/"], [data-tab]')) rememberConsolePosition(); }, true);
  addEventListener('scroll', rememberConsolePosition, { passive: true });
  // The browser's native modal focus restoration is retained; Escape keeps each existing dialog's semantics.
  document.querySelector('.skip-link').addEventListener('click', event => { event.preventDefault(); $('main-content').focus(); });
  consoleMedia.addEventListener('change', () => syncConsoleShell());
}
initConsoleShell();
