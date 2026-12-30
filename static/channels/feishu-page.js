// Feishu bindings page (#/identity/feishu): two clean stacked cards (personal identity bindings & group chat assistants),
// plus a dedicated group binding configuration route (#/identity/feishu/groups/new and #/identity/feishu/groups/<chat-id>).
// Chat schedules and event subscriptions live inside Feishu Conversations (#/conversations/<chat-id>?section=schedules|subscriptions). Each group binding
// configures its own repository scope, permissions, model, prompt and harness directly (#1249).
function feishuAppOrganizations(app) {
  if (Array.isArray(app?.organizations) && app.organizations.length) return app.organizations;
  return app?.organization ? [app.organization] : [];
}
function feishuAppScopeBadge(app) {
  const orgs = feishuAppOrganizations(app);
  if (!orgs.length) return '全平台';
  return orgs.length === 1 ? `仅限组织 ${orgs[0]}` : `仅限指定组织（${orgs.join('、')}）`;
}
function feishuAppScopeMeta(app) {
  const orgs = feishuAppOrganizations(app);
  if (!orgs.length) return '全平台应用';
  return orgs.length === 1 ? `组织 ${orgs[0]} 的应用` : `指定组织（${orgs.join('、')}）的应用`;
}
function buildOrgBindingNotices(app, githubProofState) {
  const orgs = feishuAppOrganizations(app);
  if (!orgs.length) return [];
  const label = orgs.join('、');
  const multi = orgs.length > 1;
  const items = [
    note(multi
      ? `仅限指定组织（${label}）内权限（超级管理员经此机器人也会剥离平台权限，仅使用你在这些组织内的有效授权）。`
      : `仅限 ${label} 组织内权限（超级管理员经此机器人也会剥离平台权限，仅使用你在该组织内的有效授权）。`),
  ];
  if (githubProofState === 'reauthorize') {
    const warn = element('p', '你的 GitHub 授权已失效或需重新登录：请先在「身份与权限」使用 GitHub 重新登录，否则通过此组织机器人发消息时无法核验仓库权限。', 'feishu-binding-warning');
    warn.setAttribute('role', 'status');
    items.push(warn);
  } else if (app.has_org_projects === false) {
    const warn = element('p', multi
      ? `当前登录账户在指定组织（${label}）尚无可访问的项目：完成绑定后暂无法通过此机器人管理项目，需先获得这些组织的项目授权或改用其他机器人。`
      : `当前登录账户在组织 ${label} 尚无可访问的项目：完成绑定后暂无法通过此机器人管理项目，需先获得该组织的项目授权或改用其他机器人。`, 'feishu-binding-warning');
    warn.setAttribute('role', 'status');
    items.push(warn);
  }
  return items;
}

function startConsoleBindingFlow(app, slot, { isRebind = false, onCompleted = () => start() } = {}) {
  const connectorId = app.id || app.connector_id;
  const box = element('div', '', 'channel-binding-console');
  box.setAttribute('aria-label', '控制台发起的绑定');
  box.dataset.bindingWaiting = 'true';
  slot.replaceChildren(box);
  const alive = () => (typeof box.isConnected === 'boolean' ? box.isConnected : Boolean(box.parentElement));
  const status = element('p', '', 'muted');
  status.setAttribute('role', 'status');
  box.append(status);
  status.textContent = '正在向服务端申请一次性 8 位绑定码…';
  return (async () => {
    try {
      const issued = await api('/api/channels/bindings/issue', 'POST', { connector_id: connectorId });
      if (!alive()) return;
      const sendText = isRebind ? '重新绑定 ' + issued.code : issued.code;
      const heading = isRebind ? '当前已绑定，请在机器人私聊发送以下重新绑定指令' : '在机器人私聊直接发送以下 8 位绑定码';
      const waitingHint = isRebind
        ? '等待飞书中发送重新绑定指令…（已绑定账号需带「重新绑定」或「绑定」前缀，5 分钟内有效，仅可使用一次，请勿转发）'
        : '等待飞书中直接发送这 8 位绑定码…（无需前缀，不区分大小写，忽略空格与横杠；5 分钟内有效，仅可使用一次，请勿转发）';
      const codeEl = element('code', sendText, 'feishu-binding-code');
      const copy = button('复制绑定码', async () => {
        try {
          await navigator.clipboard.writeText(sendText);
          status.textContent = '已复制。复制只影响剪贴板，绑定仍以服务端确认为准。';
        } catch {
          status.textContent = '复制失败，请选中上面的文字手动复制。';
        }
      }, 'quiet');
      const codeRow = element('div', '', 'feishu-code-row');
      codeRow.append(codeEl, copy);
      const expiryLine = issued.expires_at ? element('p', `有效期至 ${timeText(issued.expires_at)}`, 'muted') : null;
      box.replaceChildren(element('strong', heading), codeRow, ...(expiryLine ? [expiryLine] : []), status);
      status.textContent = waitingHint;
      const deadline = issued.expires_at;
      const poll = async () => {
        if (!alive()) return;
        const stop = message => {
          delete box.dataset.bindingWaiting;
          box.replaceChildren(status);
          status.textContent = message;
        };
        try {
          const result = await api('/api/channels/bindings/requests/' + issued.request_id);
          if (!alive()) return;
          if (result.state === 'completed') {
            stop('服务端已确认绑定，正在读取身份。');
            await onCompleted(result);
            return;
          }
          const terminal = {
            expired: '绑定码已过期，请重新生成。',
            superseded: '这条绑定码已失效，请使用最新生成的绑定码。',
            invalidated: '登录会话或机器人配置已变化，请重新生成绑定码。',
            revoked: '这次绑定已经解除，请重新生成绑定码。',
          };
          if (terminal[result.state]) { stop(terminal[result.state]); return; }
          status.textContent = result.state === 'processing'
            ? '服务端正在核验这次绑定，尚未确认完成。'
            : waitingHint;
        } catch (err) {
          if (!alive()) return;
          if ([401, 403, 404].includes(err.status)) {
            stop('无法继续读取这次绑定，请刷新登录与机器人状态后重新生成。');
            return;
          }
          if (Date.now() > deadline) {
            stop('绑定码已过期，暂时无法确认结果，请刷新飞书绑定状态。');
            return;
          }
          status.textContent = '暂时无法读取服务端绑定状态，仍在等待确认。';
        }
        setTimeout(poll, 2000);
      };
      void poll();
    } catch (err) {
      delete box.dataset.bindingWaiting;
      status.textContent = readErrorText(err);
    }
  })();
}

async function renderFeishuBindingsPage(panel, current) {
  const request = renderVersion;
  const [hashPath, hashQuery = ''] = location.hash.split('?');
  const params = new URLSearchParams(hashQuery);
  const bindConnector = /^[a-f0-9]{48}$/.test(params.get('bind') || '') ? params.get('bind') : null;
  const queryCreate = params.get('create'), querySection = params.get('section');
  const queryGroup = /^[a-f0-9]{48}$/.test(params.get('group') || '') ? params.get('group') : null;
  const routeGroupNew = /^#\/identity\/feishu\/groups\/new$/.test(hashPath);
  const routeGroupMatch = /^#\/identity\/feishu\/groups\/([a-f0-9]{48})$/.exec(hashPath);
  const routeGroupChat = routeGroupMatch?.[1] || queryGroup || null;
  const isGroupEditorRoute = routeGroupNew || Boolean(routeGroupChat) || queryCreate === 'group';

  if (isGroupEditorRoute) {
    await renderFeishuGroupEditorView(panel, current, routeGroupChat);
    return;
  }

  panel.replaceChildren(consoleState('正在读取飞书绑定', '正在核对本人的飞书绑定与获准管理的群绑定。'));
  let data;
  try { data = await api('/api/channels/bindings'); }
  catch (err) {
    if (current()) panel.replaceChildren(consoleState('飞书绑定读取失败', readErrorText(err), { tone: 'error', retry: () => renderFeishuBindingsPage(panel, current) }));
    return;
  }
  if (!current()) return;
  if (typeof notePersonalApps === 'function') notePersonalApps(data);

  const activePersonal = data.bindings.filter(b => b.status === 'active' && (!b.expires_at || b.expires_at > Date.now()));
  const inactivePersonal = data.bindings.filter(b => !activePersonal.includes(b));

  // Compact top bar: brief orientation + global refresh and conversations entry.
  const topBar = element('div', '', 'feishu-top-bar');
  const topActions = element('div', '', 'actions');
  topActions.append(
    button('刷新飞书绑定状态', () => start().catch(error), 'quiet'),
    channelLink('#/conversations', '查看全部飞书会话', 'button-link quiet'),
  );
  topBar.append(note('管理本人的飞书身份绑定与飞书群聊助手；会话定时任务请进入对应飞书会话配置。'), topActions);

  // Card 1: Personal Identity Bindings (#feishu-identity)
  const personalSection = element('section', '', 'side-card'), nameLookups = [];
  personalSection.id = 'feishu-identity';
  const personalHead = element('div', '', 'feishu-section-head'), personalActions = element('div', '', 'actions');
  let openPersonalCreator = () => {};
  const createPersonalBtn = button('创建个人绑定', () => openPersonalCreator(), activePersonal.length ? 'quiet' : '');
  personalActions.append(createPersonalBtn);
  if (data.can_manage_applications) personalActions.append(channelLink('#/settings/feishu', '管理飞书应用接入', 'button-link quiet'));
  personalHead.append(element('h2', '飞书身份绑定'), personalActions);
  personalSection.append(personalHead,
    note('将本人的飞书账号关联到当前平台账户（本地账户和 GitHub 登录均可使用）。私聊使用管理助手并按当前账户实际获准的项目权限执行，绑定本身不会增加仓库权限。'));

  // Personal binding creator panel: auto-open when user has no active personal binding yet, requested ?create=personal,
  // or arrived via a robot card deep link (?bind=<connector_id>); otherwise collapsed so existing bindings lead.
  const personalCreator = element('div', '', 'feishu-creator-panel');
  personalCreator.id = 'feishu-personal-creator';
  personalCreator.hidden = activePersonal.length > 0 && !bindConnector && queryCreate !== 'personal';
  const creatorHead = element('div', '', 'feishu-creator-head');
  const closePersonalCreator = button('收起', () => { personalCreator.hidden = true; }, 'quiet');
  creatorHead.append(element('strong', '创建个人绑定'), closePersonalCreator);
  personalCreator.append(creatorHead);

  const activeForApp = a => data.bindings.some(b => b.status === 'active' && (!b.expires_at || b.expires_at > Date.now()) && b.connector === a.id + ':' + a.app_id);
  const lockedApp = bindConnector ? data.applications.find(a => a.id === bindConnector) : null;
  if (bindConnector && !lockedApp) {
    const missingBind = element('p', '无法自动锁定链接指定的飞书机器人：该应用可能已停用、不存在，或当前平台账户没有权限使用这个组织专属应用。', 'view-error');
    missingBind.setAttribute('role', 'alert');
    personalCreator.append(missingBind);
  }

  let firstIssueButton = null;
  const rows = new Map(), issueButtons = new Map();
  let autoBindAction = null;
  const steps = element('ol', '', 'feishu-binding-steps');
  for (const caption of [
    '选择下方机器人卡片并点击「生成绑定码」，获取一次性 8 位短码（例如 K7M9-P2XR）。',
    '打开对应机器人的飞书私聊，直接发送该 8 位绑定码即可完成绑定，本页会自动读取服务端确认结果。',
  ]) steps.append(element('li', caption));

  if (data.applications.length) {
    const flow = element('div', '', 'feishu-binding-layout'), main = element('div'), help = element('aside', '', 'feishu-binding-help');
    help.append(
      element('h3', '找不到机器人？'),
      note('请先登录飞书，再点击卡片中的「打开机器人私聊」。也可在飞书中搜索机器人名称；仍不可见时，请联系管理员检查应用发布和可用范围。'),
      note('8 位绑定码五分钟内有效，只能使用一次（重新生成会立即作废旧码）。仅发送到本人与所选机器人的私聊，请勿转发。复制或打开私聊不代表绑定成功。'),
    );
    main.append(note(t('feishu.bind_account_current', { name: userDisplayName(me) })), steps);
    flow.append(main, help);
    personalCreator.append(flow);

    const apps = element('div', '', 'feishu-app-cards');
    apps.setAttribute('aria-label', '可绑定的飞书应用');
    const orderedApps = lockedApp
      ? [lockedApp, ...data.applications.filter(a => a.id !== lockedApp.id)]
      : data.applications;
    const allBound = orderedApps.every(a => activeForApp(a));
    steps.hidden = allBound && !bindConnector;

    for (const a of orderedApps) {
      const bound = activeForApp(a);
      const isLocked = Boolean(lockedApp && lockedApp.id === a.id);
      const row = element('article', '', 'channel-binding feishu-app-card' + (isLocked ? ' feishu-app-card-locked' : ''));
      row.dataset.bindingConnector = a.id;

      const hasOrgs = feishuAppOrganizations(a).length > 0;
      const titleWrap = element('div', '', 'feishu-row-title');
      titleWrap.append(
        element('strong', a.app_name || '机器人名称暂未获取'),
        element('span', feishuAppScopeBadge(a),
          'feishu-binding-badge' + (hasOrgs ? ' feishu-binding-badge-info' : '')),
        element('span', bound ? '已绑定' : '未绑定',
          'feishu-binding-badge ' + (bound ? 'feishu-binding-badge-success' : 'feishu-binding-badge-muted')),
      );
      if (isLocked) titleWrap.append(element('span', '当前锁定', 'feishu-binding-badge feishu-binding-badge-info'));

      const meta = note(`${a.tenant_name || '企业名称暂未获取'} · ${feishuAppScopeMeta(a)}`);
      const slot = element('div', '', 'channel-binding-slot');
      slot.setAttribute('aria-live', 'polite');

      const triggerBind = () => {
        steps.hidden = false;
        void startConsoleBindingFlow(a, slot, {
          isRebind: bound,
          onCompleted: async () => {
            if (bindConnector) history.replaceState(null, '', '#/identity/feishu');
            await start();
          },
        });
      };
      const issueBtn = button(bound ? '重新绑定' : '生成绑定码', triggerBind, bound && !isLocked ? 'quiet' : '');
      const link = channelLink(a.chat_url, '打开机器人私聊', 'button-link quiet');
      link.target = '_blank'; link.rel = 'noopener noreferrer';
      const cardActions = element('div', '', 'actions feishu-app-card-actions');
      cardActions.append(issueBtn, link);

      if (!firstIssueButton) firstIssueButton = issueBtn;
      issueButtons.set(a.id, issueBtn);
      rows.set(a.id, row);
      if (isLocked) autoBindAction = triggerBind;

      row.append(titleWrap, meta, ...buildOrgBindingNotices(a, data.github_proof_state), cardActions, slot);
      apps.append(row);
    }
    main.append(apps);
  } else {
    personalCreator.append(note('暂无你可以使用的飞书应用。请联系管理员配置。'));
  }

  openPersonalCreator = (connectorId = null) => {
    personalCreator.hidden = false;
    const targetRow = connectorId ? rows.get(connectorId) : null;
    (targetRow || personalCreator).scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    ((connectorId && issueButtons.get(connectorId)) || firstIssueButton)?.focus({ preventScroll: true });
  };
  personalSection.append(personalCreator);

  const personalRowEntries = [];
  const buildPersonalRow = b => {
    const row = element('article', '', 'feishu-binding-row channel-binding'), active = b.status === 'active' && (!b.expires_at || b.expires_at > Date.now());
    const name = () => { const value = typeof b.display_name === 'string' ? b.display_name.trim() : ''; return value && value !== b.external_actor ? value : ''; };
    const stateLabel = active ? '已绑定' : b.status === 'revoked' ? '已解绑' : '需要重新认证';
    const mainRow = element('div', '', 'feishu-row-main'), info = element('div', '', 'feishu-row-info'), rowActions = element('div', '', 'actions feishu-row-actions');
    const titleWrap = element('div', '', 'feishu-row-title'), title = element('strong');
    const renderName = () => { title.textContent = name() || t('feishu.account_of', { name: userDisplayName(me) }); };
    renderName();
    const stateBadge = element('span', stateLabel, 'feishu-binding-badge ' + (active ? 'feishu-binding-badge-success' : 'feishu-binding-badge-muted'));
    titleWrap.append(title, stateBadge);
    if (b.connection_enabled === 0) titleWrap.append(element('span', '连接已停用', 'feishu-binding-badge feishu-binding-badge-warning'));
    else if (b.connection_enabled === null) titleWrap.append(element('span', '原连接不可用', 'feishu-binding-badge feishu-binding-badge-muted'));

    row.setAttribute('aria-label', '我的飞书账号');
    info.append(titleWrap, note(`${channelChatContext(b)} · ${t('feishu.linked_account', { name: userDisplayName(me) })}`));
    const chatHint = note(active ? '正在核对私聊会话记录…' : '需要恢复时，可在原飞书私聊发送「绑定」获取入口，或点击「重新绑定」生成 8 位绑定码。');
    info.append(chatHint);
    const nameStatus = note(name() ? '' : '飞书姓名暂不可读取，当前显示关联的平台账户。'); nameStatus.setAttribute('role', 'status');
    info.append(nameStatus);

    const chatActionSlot = element('span', '', 'feishu-inline-actions');
    rowActions.append(chatActionSlot);

    if (b.can_read_name) {
      const refreshName = async () => {
        if (refresh.disabled) return;
        refresh.disabled = true; nameStatus.textContent = '正在读取飞书姓名…';
        channelNameFailures.add(channelNameKey(b));
        try {
          const result = await channelNameRequest('/api/channels/bindings/' + encodeURIComponent(b.id) + '/name');
          channelNameFailures.delete(channelNameKey(b));
          if (request !== renderVersion) return;
          b.display_name = result.display_name; renderName(); nameStatus.textContent = '飞书姓名已更新。';
        } catch (err) {
          channelNameFailures.add(channelNameKey(b));
          if (request !== renderVersion) return;
          const changed = ['authorization_changed', 'external_binding_required', 'identity_not_found', 'channel_connector_inactive', 'channel_configuration_changed', 'login_required'].some(code => err.message.includes(code));
          nameStatus.textContent = changed ? '绑定或机器人连接状态已变化，请刷新飞书绑定状态。' : `${name() ? '暂时无法更新飞书姓名，保留上次读取的姓名。' : '飞书暂未提供姓名，当前显示关联的平台账户。'}${err.message.includes('channel_user_name_permission_required') ? channelNamePermissionHint : '请管理员检查完整应用权限、发布状态和通讯录可见范围后重试。'}`;
        } finally { refresh.disabled = false; }
      };
      const refresh = button('刷新飞书姓名', refreshName, 'quiet');
      rowActions.append(refresh);
      if (!name() && channelNameAutoRead(b)) nameLookups.push(refreshName);
    }

    const connectorId = typeof b.connector === 'string' ? b.connector.split(':')[0] : '';
    if (active) {
      rowActions.append(button('解除飞书绑定', async () => {
        const confirmed = await askConfirm({
          title: '解除飞书绑定',
          body: ['解除绑定后，这个飞书身份将与当前平台账号彻底断开关联，无法继续通过私聊管理项目，本私聊的定时任务也会暂停；后续可重新绑定到任意平台账号。'],
          action: '确认解除',
          danger: true,
          run: () => api('/api/identity/bindings/' + b.id, 'DELETE', {}),
        });
        if (confirmed) await start();
      }, 'quiet destructive'));
    } else if (data.applications.some(a => a.id === connectorId)) {
      rowActions.append(button('重新绑定', () => openPersonalCreator(connectorId), 'quiet'));
    }

    mainRow.append(info, rowActions);
    row.append(mainRow);

    let primaryChatId = null;
    makeFeishuRowClickable(row, () => primaryChatId ? '#/conversations/' + primaryChatId : '', () => {
      if (active) chatHint.textContent = '尚未建立私聊记录：请先在飞书中向该机器人发送一条普通消息，之后即可点击查看聊天记录。';
    });
    personalRowEntries.push({ binding: b, active, row, chatHint, chatActionSlot, setPrimaryChat: id => { primaryChatId = id; } });
    return row;
  };

  const personalList = element('div', '', 'feishu-binding-list');
  personalList.setAttribute('aria-label', '个人飞书绑定列表');
  if (!activePersonal.length) {
    personalList.append(element('p', inactivePersonal.length ? '当前没有生效中的个人飞书绑定，可在上方重新绑定。' : '尚未绑定飞书身份。可通过上方向导或点击「创建个人绑定」关联本人飞书账号。', 'muted'));
  }
  for (const b of activePersonal) personalList.append(buildPersonalRow(b));
  personalSection.append(personalList);

  if (inactivePersonal.length) {
    const historyFold = element('details', '', 'fold feishu-history-fold');
    historyFold.open = activePersonal.length === 0;
    historyFold.append(element('summary', `历史绑定记录（${inactivePersonal.length}）`));
    const historyList = element('div', '', 'feishu-binding-list');
    for (const b of inactivePersonal) historyList.append(buildPersonalRow(b));
    historyFold.append(historyList);
    personalSection.append(historyFold);
  }

  // Card 2: Group Chat Assistants (#feishu-group-bindings)
  const groupSection = element('section', '', 'side-card');
  groupSection.id = 'feishu-group-bindings';
  const groupHead = element('div', '', 'feishu-section-head'), groupHeadActions = element('div', '', 'actions');
  groupHeadActions.append(channelLink('#/identity/feishu/groups/new', '创建群绑定', 'button-link quiet'));
  groupHead.append(element('h2', '飞书群聊助手'), groupHeadActions);
  groupSection.append(groupHead,
    note('为机器人所在的群配置仓库范围、GitHub 权限、项目任务权限、平台能力、模型与提示词。群内所有成员按本群配置使用助手，点击条目可查看群聊天记录。'));
  const groupBody = element('div');
  groupBody.append(consoleState('正在读取群绑定', '个人飞书绑定已就绪，正在读取可查看或管理的群绑定。'));
  groupSection.append(groupBody);

  panel.replaceChildren(topBar, personalSection, groupSection);

  // Deep link (?bind=<connector_id>): auto-issue an 8-char code for the locked robot right after mounting.
  if (autoBindAction) autoBindAction();

  // Names are presentation metadata: fill missing names asynchronously without blocking rendering.
  void (async () => { for (const lookup of nameLookups) { if (request !== renderVersion) break; await lookup(); } })();

  // Pair personal bindings with private chats asynchronously so chat history & schedules links are one click away.
  void api('/api/channels/employees').then(result => {
    if (!current() || !personalSection.isConnected) return;
    const belongs = (binding, chat) => binding.connector === chat.connector_id + ':' + chat.app_id && binding.external_actor === chat.actor_id && binding.external_tenant === chat.actor_tenant;
    for (const entry of personalRowEntries) {
      const chats = result.personal_chats.filter(c => belongs(entry.binding, c));
      entry.chatActionSlot.replaceChildren();
      if (chats.length) {
        entry.setPrimaryChat(chats[0].id);
        entry.row.classList.add('feishu-binding-clickable');
        entry.chatHint.textContent = `${entry.active ? '私聊会话已建立' : '保留历史私聊记录'}（${chats.length} 个） · 点击此条进入会话记录`;
        chats.forEach((chat, index) => {
          entry.chatActionSlot.append(channelLink('#/conversations/' + chat.id, chats.length > 1 ? `查看聊天记录 ${index + 1}` : '查看聊天记录', 'button-link quiet'));
        });
        if (entry.active) {
          entry.chatActionSlot.append(
            channelLink(`#/conversations/${chats[0].id}?section=schedules`, '定时任务', 'button-link quiet'),
            channelLink(`#/conversations/${chats[0].id}?section=subscriptions`, '事件订阅', 'button-link quiet'),
          );
        }
      } else if (entry.active) {
        entry.chatHint.textContent = '身份已绑定，尚无私聊记录；请先在飞书给该机器人发送一条普通消息，之后即可查看聊天记录。';
      }
    }
  }).catch(() => {});

  // Load group bindings independently: a slow or failed group read never blocks personal binding actions.
  const loadGroups = async () => {
    groupBody.replaceChildren(consoleState('正在读取群绑定', '正在核对你有权查看或管理的飞书群绑定与仓库范围。'));
    try {
      const groupData = await api('/api/channels/service-bindings');
      if (!current() || !groupSection.isConnected) return;
      // Legacy #/identity/feishu/groups -> #/identity/feishu?section=groups opens creation directly when no groups exist yet.
      if (querySection === 'groups' && !groupData.bindings.length) {
        await renderFeishuGroupEditorView(panel, current, null, groupData);
        return;
      }
      groupBody.replaceChildren(buildGroupBindingsList(groupData));
      if (querySection === 'groups') groupSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      if (!current() || !groupSection.isConnected) return;
      groupBody.replaceChildren(consoleState('飞书群绑定读取失败', readErrorText(err), { tone: 'error', retry: () => { void loadGroups(); } }));
    }
  };
  void loadGroups();
}

async function renderFeishuGroupEditorView(panel, current, targetChatId, preloaded = null) {
  const back = channelLink('#/identity/feishu', '← 返回飞书绑定', 'button-link quiet');
  const retry = () => renderFeishuGroupEditorView(panel, current, targetChatId);
  const renderInlineGroupBinding = bindingApp => {
    const box = element('section', '', 'side-card feishu-inline-group-bind');
    box.id = 'feishu-group-inline-bind';
    const appLabel = bindingApp.app_name || '当前飞书机器人';
    const enterprise = bindingApp.tenant_name || '企业名称暂未获取';
    const titleWrap = element('div', '', 'feishu-row-title');
    const hasOrgs = feishuAppOrganizations(bindingApp).length > 0;
    titleWrap.append(
      element('h2', '先完成个人飞书绑定，再继续配置此群'),
      element('span', feishuAppScopeBadge(bindingApp),
        'feishu-binding-badge' + (hasOrgs ? ' feishu-binding-badge-info' : '')),
    );
    const actions = element('div', '', 'actions');
    const chatLink = channelLink(bindingApp.chat_url, '打开机器人私聊', 'button-link');
    chatLink.target = '_blank'; chatLink.rel = 'noopener noreferrer';
    const slot = element('div', '', 'channel-binding-slot');
    slot.setAttribute('aria-live', 'polite');
    const issueFlow = () => startConsoleBindingFlow(
      { ...bindingApp, id: bindingApp.connector_id },
      slot,
      {
        isRebind: false,
        onCompleted: async () => {
          if (!current()) return;
          await renderFeishuGroupEditorView(panel, current, targetChatId);
        },
      },
    );
    const regenBtn = button('重新生成绑定码', () => { void issueFlow(); }, 'quiet');
    const recheckBtn = button('重新核验群成员', () => { void retry(); }, 'quiet');
    actions.append(chatLink, regenBtn, recheckBtn);
    box.append(
      titleWrap,
      note(`检测到你尚未完成该群对应机器人（${appLabel} · ${enterprise}）的个人飞书绑定。发送下方 8 位绑定码完成绑定后，本页会自动重新核验群成员并继续配置。`),
      ...buildOrgBindingNotices(bindingApp, bindingApp.github_proof_state),
      actions,
      slot,
    );
    panel.replaceChildren(back, box);
    void issueFlow();
  };
  panel.replaceChildren(back, consoleState('正在读取群绑定配置', '正在读取仓库范围与可用模型。', { tone: 'loading' }));
  let groupData, chats = [], warnings = [];
  try {
    groupData = preloaded ?? await api('/api/channels/service-bindings');
    if (!current()) return;
    if (targetChatId) {
      if (!groupData.bindings.some(b => b.chat_id === targetChatId)) {
        // A join-card link points at one group that has no binding yet (#21). Resolve exactly that group: the answer is
        // either this group or a reason, never a list of other groups the reader may configure.
        panel.replaceChildren(back, consoleState('正在核验飞书群成员', '正在从飞书核对你和机器人是否都在这个群。', { tone: 'loading' }));
        try {
          const single = await api('/api/channels/service-bindings/candidates?chat=' + encodeURIComponent(targetChatId));
          if (!current()) return;
          chats = single.chats;
          if (!chats.length) {
            if (single.status === 'binding_required' && single.binding_application) {
              renderInlineGroupBinding(single.binding_application);
              return;
            }
            // A concurrent membership change can still leave an error here; name it instead of the generic fallback.
            const code = single.errors?.[0];
            const hint = code ? groupLinkErrorText({ code })
              : single.status === 'binding_required' ? '请先在「飞书身份绑定」完成这个机器人的个人飞书绑定，再回到本页继续。'
              : single.status === 'scope_required' ? '请联系管理员，为你开通这个群所属组织或目标仓库的配置权限。'
              : '你和机器人都需要在这个群里，才能创建群绑定。确认后刷新本页重试。';
            panel.replaceChildren(back, consoleState('无法为此群创建绑定', hint,
              { tone: code ? 'error' : '', retry, retryLabel: '重新核验群成员' }));
            return;
          }
        } catch (err) {
          if (!current()) return;
          if (err.code === 'external_binding_required' && err.detail?.binding_application) {
            renderInlineGroupBinding(err.detail.binding_application);
            return;
          }
          if (err.code === 'channel_service_binding_exists') {
            // Someone saved the binding between the list read and this link: open the saved configuration instead.
            const fresh = await api('/api/channels/service-bindings').catch(() => null);
            if (!current()) return;
            if (fresh?.bindings.some(b => b.chat_id === targetChatId)) groupData = fresh;
            else { panel.replaceChildren(back, consoleState('无法打开群绑定', '这个群已经有群绑定，但你没有查看权限。', { tone: 'error' })); return; }
          } else {
            panel.replaceChildren(back, consoleState('无法为此群创建绑定', groupLinkErrorText(err), { tone: 'error', retry, retryLabel: '重新核验群成员' }));
            return;
          }
        }
      }
    } else {
      panel.replaceChildren(back, consoleState('正在核验飞书群成员', '正在从飞书查找你可以绑定的群。', { tone: 'loading' }));
      const errors = new Set();
      let page, cursor = '';
      do {
        page = await api('/api/channels/service-bindings/candidates' + (cursor ? '?after=' + encodeURIComponent(cursor) : ''));
        if (!current()) return;
        chats.push(...page.chats);
        for (const code of page.errors) errors.add(code);
        cursor = page.next_after;
      } while (cursor);
      if (!chats.length) {
        const hint = page.status === 'binding_required' ? '请先完成对应机器人的个人飞书绑定，再返回此页查找群。'
          : page.status === 'scope_required' ? '请联系管理员，为你开通目标仓库或应用所属组织的配置权限。'
          : '请确认你和机器人都已加入目标群。若刚加入，请稍后重新核验。';
        panel.replaceChildren(back, consoleState(errors.size ? '暂时无法核验飞书群' : '尚无可绑定的群',
          errors.size ? groupCandidateHints(errors).join(' ') : hint,
          { tone: errors.size ? 'error' : '', retry, retryLabel: '重新核验群成员' }));
        return;
      }
      warnings = groupCandidateHints(errors);
    }
  } catch (err) {
    if (current()) panel.replaceChildren(back, consoleState('飞书群绑定读取失败',
      err.code === 'channel_candidate_check_busy' ? '正在核验其他请求，请稍后重试。' : readErrorText(err),
      { tone: 'error', retry }));
    return;
  }
  const editorCard = buildGroupBindingEditor({ ...groupData, chats }, {
    targetChatId,
    onClose: () => { location.hash = '#/identity/feishu'; },
  });
  panel.replaceChildren(...(warnings.length ? [consoleState('部分飞书群暂时无法核验', warnings.join(' '),
    { tone: 'error', retry, retryLabel: '重新核验群成员' })] : []), editorCard);
}

// A join-card link resolves one group (#21): every refusal names what is missing for that group, and never other groups.
function groupLinkErrorText(err) {
  switch (err.code) {
    case 'channel_chat_not_found': case 'channel_service_binding_forbidden':
      return '这个群不存在，或你没有查看权限。请回到目标群，打开机器人的进群卡片重新进入；这个链接只定位那一个群，不会列出其他群。';
    case 'channel_employee_member_required':
      return '你当前不在这个群中。请让群管理员把你加入群后刷新本页，或由群内已绑定的维护人完成绑定。';
    case 'channel_bot_not_in_chat':
      return '机器人当前不在这个群中。请重新把机器人拉入群，再打开进群卡片。';
    case 'channel_employee_source_inactive':
      return '飞书应用已停用、机器人已移出或群已归档，暂时无法配置。';
    case 'external_binding_required':
      return '请先在「飞书身份绑定」完成这个机器人的个人飞书绑定，再回到本页继续为这个群配置。';
    case 'capability_forbidden':
      return '你在该群所属组织没有配置权限（config.write）。请让对该组织有配置权限的维护人来完成绑定。';
    case 'channel_service_binding_group_required':
      return '这个会话不是群聊，不能创建群绑定。';
    case 'channel_configuration_changed':
      return '群或飞书应用刚刚发生变化，请刷新本页重试。';
    case 'channel_candidate_check_busy':
      return '正在核验其他群的成员，请稍后重试。';
    case 'channel_audience_permission_required':
      return '飞书应用还没有读取群成员的权限，无法核验你是否在群中。请超级管理员在「系统设置 → 飞书接入」开通 im:chat.members:read 并发布新版本后重试。';
    case 'channel_audience_unverified':
      return '飞书未返回完整群成员列表。请联系群管理员检查成员可见范围后重试。';
    default:
      return readErrorText(err);
  }
}
function groupCandidateHints(errors) {
  const hints = [];
  if (errors.has('channel_audience_permission_required'))
    hints.push('请联系飞书应用管理员开通群成员读取权限并发布新版本，再重新核验。');
  if (errors.has('channel_audience_unverified'))
    hints.push('飞书未返回完整群成员列表。请联系群管理员检查成员可见范围。');
  if (errors.has('channel_bot_not_in_chat'))
    hints.push('请确认机器人仍在目标群。');
  if ([...errors].some(code => !['channel_audience_permission_required', 'channel_audience_unverified', 'channel_bot_not_in_chat'].includes(code)))
    hints.push('群成员信息暂时无法读取，请稍后重试；持续出现时请联系应用管理员。');
  return hints;
}

const employeeErrors = { channel_employee_revalidation_required: '群成员正在重新核验，受保护动作暂时暂停。', channel_employee_member_required: '你或来源成员当前不在这个群中。',
  external_binding_required: '需要先完成本人的飞书身份绑定。', capability_forbidden: '你在所选仓库或组织没有配置权限（config.write）。', channel_employee_source_inactive: '应用已停用、机器人已移出或群已归档。',
  channel_employee_project_inactive: '项目已停用。', channel_employee_disabled: '旧群员工授权已停用。',
  channel_employee_sync_paused: '群授权或受众待核验，历史同步已暂停。', channel_bot_not_in_chat: '机器人当前不在这个群中。',
  channel_audience_unverified: '平台未提供完整成员范围，暂时无法核验。', channel_history_forbidden: '仅本人私聊或已绑定飞书且当前在该群内的成员可查看此会话；管理操作需对应群管理权限。',
  channel_audience_permission_required: '飞书应用还没有读取群成员的权限，无法核验你是否在群中。请超级管理员在「系统设置 → 飞书接入」查看缺少的权限，为应用开通 im:chat.members:read 并发布新版本后再保存。',
  channel_revision_conflict: '这个群的配置已被其他人修改，请刷新本页后重新保存。', service_role_unavailable: '本群的历史配置已失效，请重新保存群配置。', service_role_not_bindable: '管理助手不能绑定到群聊。',
  channel_service_scope_paused: '配置人在全部所选仓库的权限都已变化，助手暂停。', channel_service_binding_disabled: '群聊助手已停用。',
  schedule_destination_binding_required: '这个群没有启用的群聊助手绑定。',
  channel_service_binding_forbidden: '只有这个群聊助手的负责人、其项目范围所属组织的管理员或超级管理员可以修改、停用、转交它或停止它的回答。', channel_service_scope_invalid: '请至少选择一个仓库，或选择一个组织。',
  channel_service_scope_outside_organization: '这个群使用的飞书应用仅限指定组织范围，所选仓库或组织超出了该应用允许的组织白名单，请调整群范围或联系超级管理员调整应用范围。',
  channel_service_owner_ineligible: '新负责人需要对当前全部项目范围有配置权限，且账户处于启用状态。',
  channel_service_level_invalid: '请选择一个权限档位。', channel_service_level_conflict: '权限档位和逐项设置只能二选一，请刷新本页后重新保存。',
  channel_service_permission_invalid: '逐项设置里有无效的选项，请刷新本页后重新选择。',
  channel_service_github_write_required: 'GitHub 写入按档位选择，不再逐项开写：请在「GitHub 权限」里选一个写入档位后重新保存。',
  channel_service_task_write_tier_insufficient: '本群在该仓库的 GitHub 写入档位不足以派出这项写入的任务：请提高本群档位或项目能力上限。',
  channel_service_model_unavailable: '所选模型没有授权给本群范围内的全部项目，本群暂停回答。',
  channel_service_model_not_configured: '本群尚未配置模型，请维护人在本群配置中选择可用模型。',
  channel_service_ssh_target_invalid: '所选 SSH 远程主机参数格式无效，请刷新页面后重新选择。',
  channel_service_ssh_target_forbidden: '部分所选 SSH 远程主机不在当前群的仓库范围内，或你缺少对应项目的配置权限，请刷新页面后重新选择。',
  channel_service_ssh_target_unverified: '仅支持勾选已通过连接验证的密钥认证 SSH 主机，请先在 SSH 远程主机页完成验证。',
  shared_model_required: '绑定整个组织时只能选择部署共享模型。',
  model_not_found: '所选模型已不存在，请刷新本页重新选择。',
  service_role_model_not_configured: '管理助手尚未配置模型，请超级管理员在「系统设置 → 平台助手与记忆」中选择。',
  assistant_computer_disk_full: '宿主机数据盘剩余空间低于安全预留，已拒绝创建或写入助手电脑；请管理员在控制台「系统设置 → 监控与存储」查看占用并清理磁盘后重试。',
  disk_full: '宿主机或工作卷数据盘剩余空间低于安全预留，本次执行已停止以保护持久化数据；请管理员在控制台「系统设置 → 监控与存储」查看占用并清理磁盘后重试。',
  assistant_computer_unavailable: '助手电脑暂不可用（服务异常、容器创建失败或暂无可用计算节点），请管理员在控制台「系统设置 → 平台助手与记忆 → 助手电脑」或「系统设置 → 监控与存储」检查状态后重试。',
  computer_not_configured: '当前部署尚未配置助手电脑，请联系超级管理员检查 manager 与助手电脑配置。',
  conversation_workspace_unavailable: '助手电脑会话工作区初始化失败，请管理员检查助手电脑与容器服务状态后重试。',
  management_agent_failed: '管理助手执行发生未预期异常，请管理员查看服务端日志与执行步骤。',
  conversation_failed: '群聊助手执行发生异常，请查看执行步骤或服务端日志。' };
const employeeError = value => {
  const text = String(value);
  if (Object.hasOwn(employeeErrors, text)) return employeeErrors[text];
  return Object.entries(employeeErrors).find(([key]) => text.includes(key))?.[1] || text;
};
