const accessOriginErrorHints = {
  board_origin_must_differ_from_console: '公开看板独立域名必须与控制台公网地址使用不同的主机名，才能实现浏览器跨 Origin 隔离。',
  public_https_origin_required: '请填写完整的公网 HTTPS 域名（如 https://boards.example.com），不能包含路径、查询参数或凭据。',
  public_address_required: '目标域名解析到私网或回环地址，已拒绝探测。',
  webhook_probe_failed: '探针校验未通过：请确认该域名已正确转发到当前 launchpad 实例的 8791 端口且不发生重定向。',
  public_webhook_unreachable: '无法连接到目标域名，请检查 DNS、TLS 证书与反向代理 / Tunnel 路由配置。',
};
function accessOriginError(err) {
  const code = err?.code || '';
  if (Object.hasOwn(accessOriginErrorHints, code)) return accessOriginErrorHints[code];
  return readErrorText(err);
}
function addressBody(view, redraw) {
  const saved = view.onboarding.public_address, origin = input('origin', saved?.origin || '', { type: 'url', placeholder: 'https://你的域名，不带路径' });
  return [saved ? facts([['已验证地址', saved.origin], ['检查时间', timestamp(saved.checked_at)]]) : note('还没有验证过的公网地址。'),
    note('Bot 唯一公网入口（业务端口 8791），用于 GitHub Webhook 与控制台登录。改地址后需在「GitHub 接入」重新检查 App webhook，并在 GitHub App 同步更新回调地址。'),
    actionForm([field('公网 HTTPS 地址', origin)], '检查并保存', async () => {
      if (!origin.value.trim()) throw new Error('先填写公网 HTTPS 地址');
      try {
        view.onboarding.public_address = (await api('/api/onboarding/address', 'POST', { origin: origin.value.trim() })).public_address;
      } catch (err) {
        throw new Error(accessOriginError(err));
      }
      redraw('已检查并保存 ' + view.onboarding.public_address.origin); view.boardOrigin?.redraw(); view.app?.redraw();
    })];
}
const boardOriginSources = { console: '控制台已验证地址', deployment: '部署环境变量（BOT_PUBLIC_BOARD_ORIGIN）', none: '未配置' };
function boardOriginBody(view, redraw) {
  const state = view.onboarding.public_board_origin || { origin: null, source: 'none', saved_origin: null, checked_at: null, deployment_origin: null };
  const origin = input('board_origin', state.saved_origin || state.origin || '', { type: 'url', placeholder: 'https://boards.你的域名，不带路径' });
  const clearBtn = button('清除独立域名', async () => {
    if (!await askConfirm({
      title: '清除公开看板独立域名？',
      body: [
        state.deployment_origin
          ? `清除控制台保存的独立域名后，将回退使用部署环境变量 BOT_PUBLIC_BOARD_ORIGIN（${state.deployment_origin}）。`
          : '清除后公开看板将停止对外提供服务与采集（不再支持复用控制台域名），需重新配置独立域名后才能使用。',
      ],
      action: '清除',
      danger: true,
    })) return;
    clearBtn.disabled = true;
    try {
      view.onboarding.public_board_origin = (await api('/api/onboarding/board-origin', 'DELETE', {})).public_board_origin;
      redraw('已清除控制台保存的公开看板独立域名');
    } catch (err) {
      clearBtn.disabled = false;
      error(err);
    }
  }, 'quiet destructive');
  const rows = [
    ['生效独立域名', state.origin || '未配置（公开看板未启用）'],
    ['配置来源', boardOriginSources[state.source] || state.source],
    ['检查时间', state.checked_at ? timestamp(state.checked_at) : null],
    ['环境变量默认值', state.source === 'console' && state.deployment_origin ? state.deployment_origin : null],
  ];
  return [
    facts(rows),
    note('必须配置独立的 HTTPS 看板域名才能使用公开看板（/dashboard/*、/boards/*）；主机名须与控制台域名不同并保留原始 Host 头转发至 8791，未配置时不提供公开看板服务。'),
    actionForm([field('公开看板独立 HTTPS 域名', origin)], '检查并保存', async () => {
      if (!origin.value.trim()) throw new Error('先填写公开看板独立 HTTPS 域名');
      try {
        view.onboarding.public_board_origin = (await api('/api/onboarding/board-origin', 'POST', { origin: origin.value.trim() })).public_board_origin;
      } catch (err) {
        throw new Error(accessOriginError(err));
      }
      redraw('已检查并保存公开看板独立域名 ' + view.onboarding.public_board_origin.origin);
    }, state.saved_origin ? [clearBtn] : []),
  ];
}
// The token is write-only: the page shows whether one is saved, never the token or the pasted command.
function tunnelBody(view, redraw) {
  const tunnel = view.onboarding.tunnel, configured = tunnel.token_configured;
  const credential = tunnelCredential(configured ? '已保存；粘贴新的 token 或命令来替换' : '粘贴 tunnel token 或 Cloudflare 完整命令');
  const revoke = button('撤销 token', async () => {
    if (!await askConfirm({ title: '撤销 Cloudflare Tunnel token？', body: ['删除保存的 token，tunnel 服务随之断开；经 tunnel 转发的 webhook 不再到达，直到重新保存 token。', '已验证的公网地址和 GitHub App 的 webhook 地址都不变。'], action: '撤销', danger: true })) return;
    revoke.disabled = true;
    try { view.onboarding.tunnel = (await api('/api/onboarding/tunnel', 'POST', { revoke: true })).tunnel; redraw('已撤销 tunnel token'); }
    catch (err) { revoke.disabled = false; error(err); }
  }, 'quiet destructive');
  const nodes = [facts([['Token', configured ? '已保存' : '未配置'], ['连接状态', configured ? tunnelStates[tunnel.state] || tunnel.state : null], ['Service URL', tunnel.origin]]),
    note('自建 HTTPS 反代时无需配置。可粘贴原始 token 或完整 cloudflared 命令（仅保存 token，不回显）；Service URL 须为 http://webhook:8791。')];
  if (!tunnel.available) nodes.push(note('这台部署没有配置 tunnel 服务，保存和撤销都会失败。'));
  nodes.push(actionForm([field('Tunnel token 或完整命令', credential)], '保存 token', async () => {
    if (!credential.value.trim()) throw new Error('先粘贴 tunnel token 或完整命令');
    view.onboarding.tunnel = (await api('/api/onboarding/tunnel', 'POST', { token: credential.value })).tunnel; redraw('已保存 tunnel token');
  }, configured ? [revoke] : []));
  return nodes;
}
// The GitHub login configuration as it is in force: the authentication mode (working GitHub App or independent OAuth App),
// where GitHub returns the user, and what a change does. It is read-only here, beside the public address its callback
// follows; System Settings → GitHub 接入 and the wizard's third step edit it with one shared form.
const loginOriginSources = { public_address: '已验证的公网地址', deployment: '部署配置的入口（BOT_PUBLIC_ORIGIN）', local: '本机地址（只在本地测试时可用）' };
const loginConfigSources = { wizard: '控制台保存', deployment: '部署环境变量', empty: '未配置' };
function loginAccessCard(login) {
  const section = settingsCard('GitHub 登录（只读）');
  if (!login) { section.append(note('这个部署没有登录配置接口，读不到 GitHub 登录设置。')); return section; }
  const isGithubApp = login.application_type === 'github_app';
  const configured = login.source !== 'empty';
  const linked = isGithubApp && login.account ? login.account : null;
  const legacyUnlinked = Boolean(login.legacy_unlinked || (isGithubApp && !linked && login.migration_required));
  const modeLabel = !configured
    ? '未配置'
    : !isGithubApp
      ? '独立 OAuth App（仅用于登录）'
      : linked
        ? '现有工作 GitHub App'
        : login.source === 'deployment'
          ? '工作 GitHub App（部署环境变量）'
          : '历史 GitHub App（未关联已登记账号）';
  const linkedLabel = linked
    ? `${linked.name}${linked.app_slug ? `（${linked.app_slug}）` : ''} · App ID ${linked.app_id}${linked.credentials_configured === false ? '（凭据已撤销）' : ''}`
    : null;
  const oauthApp = !isGithubApp && login.oauth_app_id ? (login.oauth_apps || []).find(item => item.id === login.oauth_app_id) : null;
  section.append(facts([
    ['登录状态', login.enabled ? '已启用：用户可以用 GitHub 账号登录' : '未启用：只能用本地账号登录'],
    ['认证方式', modeLabel],
    ...(linkedLabel ? [['关联 GitHub App', linkedLabel]] : []),
    ...(oauthApp ? [['使用的 OAuth App', oauthApp.name]] : []),
    ['Client ID', login.client_id || '未填写'],
    ['Client secret', login.secret_configured ? '已保存（接口不回读）' : '未保存'],
    ['登录 Callback URL', login.callback_url || '还没有可用的公网地址'],
    ['回调地址来源', loginOriginSources[login.origin_source] || login.origin_source],
    ['配置来源', loginConfigSources[login.source] || login.source],
  ]));
  // A configuration saved under another address still has that callback registered at GitHub.
  if (login.previous_callback_url) {
    section.append(note(isGithubApp
      ? `这个配置是在旧地址保存的：GitHub 目前仍把用户送回 ${login.previous_callback_url}。请在该 GitHub App 设置的 Callback URL 中补充或更新为上面的登录 Callback URL。`
      : `这个配置是在旧地址保存的：GitHub 目前仍把用户送回 ${login.previous_callback_url}。请在该 OAuth App 里把 Authorization callback URL 改成上面的登录 Callback URL。`));
  }
  if (legacyUnlinked) {
    section.append(note('当前登录仍使用历史遗留的 GitHub App 凭据（未关联到控制台已登记的工作 GitHub App 账号）；请到「GitHub 接入 → GitHub 登录」重新关联现有工作 GitHub App，或切换为独立 OAuth App。'));
  }
  section.append(note('切换认证方式、更换 GitHub App 或改用另一个 OAuth App 后，现有 GitHub 会话将失效，需重新登录；不影响「GitHub 接入」中的仓库 App 与安装。'));
  // Read-only on purpose: this page states what is in force and what changing it means; the editor is one click away.
  const onlyRead = element('p', '这里只显示当前生效的登录配置。切换认证方式、选择或登记 OAuth App 请到 ', 'muted');
  onlyRead.append(settingsLink('#/settings/github', 'GitHub 接入 → GitHub 登录'), '。');
  section.append(onlyRead);
  return section;
}

const boardReportWeekdayLabels = {
  1: '周一',
  2: '周二（推荐 · 周一例会后兜底）',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
  7: '周日',
};
const boardReportWeekdayShort = { 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六', 7: '周日' };
const boardReportScheduleErrorHints = {
  invalid_board_report_schedule_timezone: '时区无效，请输入有效的 IANA 时区名称（例如 Asia/Shanghai 或 UTC）。',
  invalid_board_report_schedule_weekday: '封存星期无效，请选择周一至周日。',
  invalid_board_report_schedule_time: '封存时间格式无效，请使用 24 小时制 HH:MM（例如 00:00）。',
  invalid_board_report_schedule: '周报封存计划参数无效，请检查后重试。',
};
function boardReportScheduleError(err) {
  const code = err?.code || '';
  if (Object.hasOwn(boardReportScheduleErrorHints, code)) return boardReportScheduleErrorHints[code];
  return readErrorText(err);
}
function formatBoardScheduleClock(iso, tz) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz || 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  } catch {
    return timestamp(iso);
  }
}
function boardReportScheduleBody(view, redraw) {
  const s = view.reportScheduleState || {
    timezone: 'Asia/Shanghai',
    weekday: 2,
    time: '00:00',
    auto_rollover: true,
    current_period_key: null,
    current_period_label: '',
    current_period_locks_at: null,
  };
  const tzLabel = s.timezone === 'Asia/Shanghai' ? '北京时间 (Asia/Shanghai)' : s.timezone;
  const weekdaySelect = document.createElement('select');
  weekdaySelect.name = 'weekday';
  weekdaySelect.dataset.testid = 'board-report-schedule-weekday';
  for (let d = 1; d <= 7; d++) {
    weekdaySelect.add(new Option(boardReportWeekdayLabels[d], String(d), d === s.weekday, d === s.weekday));
  }
  weekdaySelect.value = String(s.weekday || 2);
  const timeInput = input('time', s.time || '00:00', { type: 'time', required: true });
  timeInput.value = s.time || '00:00';
  timeInput.dataset.testid = 'board-report-schedule-time';

  const tzInput = input('timezone', s.timezone || 'Asia/Shanghai', { placeholder: 'Asia/Shanghai', maxLength: 100, required: true });
  tzInput.dataset.testid = 'board-report-schedule-timezone';
  const tzListId = 'board-report-schedule-tz-list';
  tzInput.setAttribute('list', tzListId);
  const tzList = document.createElement('datalist');
  tzList.id = tzListId;
  for (const tz of ['Asia/Shanghai', 'UTC', 'Asia/Tokyo', 'Asia/Singapore', 'Europe/London', 'America/New_York', 'America/Los_Angeles']) {
    const opt = document.createElement('option');
    opt.value = tz;
    tzList.append(opt);
  }

  const autoRollInput = document.createElement('input');
  autoRollInput.type = 'checkbox';
  autoRollInput.name = 'auto_rollover';
  autoRollInput.checked = s.auto_rollover !== false;
  autoRollInput.dataset.testid = 'board-report-schedule-auto-rollover';
  const autoRollWrap = element('label', '', 'check');
  autoRollWrap.append(autoRollInput, ' 到点若管理员未手动启动，自动封存上周并启动新周（优先同步并锁定已筹备草稿，否则自动沿用未完结事项生成本周）');

  const grid = element('div', '', 'storage-windows');
  const g1 = element('div');
  g1.append(field('次周兜底封存日', weekdaySelect), note('若周一例会后未手动点「封存上周并启动本周」，上周将在次周这一天自动兜底封存，默认次周周二。'));
  const g2 = element('div');
  g2.append(field('封存时间（HH:MM）', timeInput), note('24 小时制本地时间，默认 00:00 准点兜底切换。'));
  const g3 = element('div');
  g3.append(field('时区（IANA 时区）', tzInput), note('默认 Asia/Shanghai（北京时间，UTC+8）。'));
  grid.append(g1, g2, g3);

  const curPeriodText = s.current_period_key
    ? `${s.current_period_key}${s.current_period_label ? `（${s.current_period_label}）` : ''}`
    : '—';
  const locksText = s.current_period_locks_at
    ? `${formatBoardScheduleClock(s.current_period_locks_at, s.timezone)}（${tzLabel}）`
    : '—';

  const summary = facts([
    ['当前生效规则', `每期于次周${boardReportWeekdayShort[s.weekday] || '周二'} ${s.time || '00:00'}（${tzLabel}）兜底封存${s.auto_rollover !== false ? '并自动启动新周' : '（仅封存，不自动启动新周）'}`],
    ['当前活跃周期', curPeriodText],
    ['本期兜底封存时刻', locksText],
  ]);

  const form = actionForm([grid, tzList, autoRollWrap], '保存封存时间', async () => {
    const payload = {
      timezone: tzInput.value.trim(),
      weekday: Number(weekdaySelect.value),
      time: timeInput.value.trim(),
      auto_rollover: autoRollInput.checked,
    };
    try {
      const saved = await api('/api/public-board/report-schedule', 'PUT', payload);
      view.reportScheduleState = saved.schedule;
    } catch (err) {
      throw new Error(boardReportScheduleError(err));
    }
    const next = view.reportScheduleState;
    redraw(`已保存：每期于次周${boardReportWeekdayShort[next.weekday] || '周二'} ${next.time}（${next.timezone}）兜底封存上周`);
  });
  form.dataset.testid = 'board-report-schedule-form';

  return [
    summary,
    note('全局作用于所有项目的公开看板「项目管理」页签。到达封存时刻后，上一周期将自动固化当周 Roadmap、PR/Issue/CI/测试统计与专项测试摘要快照，整期进入永久只读归档且不可删除。'),
    form,
  ];
}
