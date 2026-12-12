// Project Settings → 接入与对外 (#/projects/:id/integrations).
// Unifies GitHub processing account switching, public board visibility/configuration, and external executors.

function projectAccountCard() {
  const target = current, { repository, account, installed } = target, id = String(target.id);
  const host = card('GitHub 处理账号');
  host.dataset.testid = 'project-account-card';
  if (!isSuperAdminUser() && !target.canConfigure) {
    host.append(consoleState('需要项目配置权限', '仅本项目管理员或超级管理员可查看并切换处理账号。'));
    return host;
  }
  const candidates = Array.isArray(target.availableAccounts) && target.availableAccounts.length
    ? target.availableAccounts
    : (Array.isArray(installed?.available_accounts) ? installed.available_accounts : []);
  const currentCandidate = candidates.find(c => c.account_id === repository.account_id) || null;
  const currentName = account?.name || currentCandidate?.account_name || installed?.account_name || repository.account_id;
  const currentType = account?.type || currentCandidate?.account_type || '';
  const currentAppId = account?.app_id || currentCandidate?.app_id || null;
  const currentSlug = account?.app_slug || currentCandidate?.app_slug || null;
  const currentScopeOwnerId = account?.scope_owner_id ?? currentCandidate?.scope_owner_id ?? null;
  const currentScopeOwnerLogin = account?.scope_owner_login ?? currentCandidate?.scope_owner_login ?? null;
  const currentScopeText = currentScopeOwnerId ? `组织专属：${currentScopeOwnerLogin || currentScopeOwnerId}` : '平台共享';
  const currentLabel = currentType === 'github_app'
    ? `${currentName}（GitHub App${currentAppId ? ` · App ID ${currentAppId}` : ''} · ${currentScopeText}）`
    : currentType === 'bot_account'
      ? `${currentName}（用户 Token · ${currentScopeText}）`
      : currentName;
  const installSummary = (() => {
    if (installed?.installed === false) return '当前账号已移出安装，建议切换到其他已安装就绪的账号';
    if (currentCandidate && !currentCandidate.ready) return `未就绪（${typeof accountNotReadyReasonText === 'function' ? accountNotReadyReasonText(currentCandidate.not_ready_reason) : currentCandidate.not_ready_reason}）`;
    if (installed?.installation_id || currentCandidate?.installation_id) return `安装 ${installed?.installation_id || currentCandidate?.installation_id}（已就绪）`;
    if (installed?.installed === true || currentCandidate?.installed) return '已就绪';
    return '待同步安装范围';
  })();
  const mentionHint = currentSlug
    ? `@${currentSlug} / @${currentSlug}[bot]（同时保留 @bot）`
    : account?.actor_login
      ? `@${account.actor_login}（同时保留 @bot）`
      : '同步安装列表或首次识别身份后自动启用当前 App 名称（同时保留 @bot）';
  const orgAppsHref = isSuperAdminUser() ? '#/settings/github?tab=org-apps' : '#/settings/github';
  const canOpenGithubApps = isSuperAdminUser() || (typeof canManageOrgGithubApps === 'function' && canManageOrgGithubApps());

  host.append(
    facts([
      ['当前处理账号', currentLabel],
      ['账号归属', currentScopeText],
      ['安装状态', installSummary],
      ['自适应 @ 提及', mentionHint],
    ]),
    note('切换处理账号会无损保留全部历史任务、策略、角色、技能、密钥、项目笔记、公开看板与虚拟电脑，仅更新项目绑定的 GitHub 账号；仅允许切换到「平台共享」或「本组织专属」的已安装就绪账号，且运行中的任务须先结束或停止。'),
  );

  const others = candidates.filter(c => c.account_id !== repository.account_id);
  const readyOthers = others.filter(c => c.ready);
  const feedback = element('p', '', 'view-error');
  feedback.setAttribute('role', 'alert');

  if (!others.length) {
    const guide = element('div', '', 'account-switch-guide');
    guide.dataset.testid = 'project-account-switch-guide';
    guide.append(
      note('当前没有其他覆盖此仓库的已安装账号。若所属组织已受信任，可在「系统设置 → GitHub 接入」创建并安装本组织专属 GitHub App、同步安装列表后再来此无损切换。'),
    );
    if (canOpenGithubApps) {
      const linkWrap = element('div', '', 'actions');
      const goAccounts = element('a', '前往 GitHub 接入', 'button-link btn-secondary');
      goAccounts.href = orgAppsHref;
      linkWrap.append(goAccounts);
      guide.append(linkWrap);
    }
    host.append(guide);
    return host;
  }

  const controls = element('div', '', 'account-switch-controls');
  const select = document.createElement('select');
  select.name = 'target_account_id';
  select.setAttribute('aria-label', '目标处理账号');
  select.dataset.testid = 'project-account-switch-select';
  for (const candidate of others) {
    const label = typeof accountCandidateLabel === 'function'
      ? accountCandidateLabel(candidate)
      : `${candidate.account_name}${candidate.ready ? '（已就绪）' : '（未就绪）'}`;
    const opt = new Option(label, candidate.account_id);
    opt.disabled = !candidate.ready;
    select.add(opt);
  }
  const preferred = readyOthers[0] || others[0];
  if (preferred) select.value = preferred.account_id;

  const switchBtn = button('切换处理账号', async () => {
    const chosen = others.find(c => c.account_id === select.value);
    if (!chosen || !chosen.ready) return;
    feedback.textContent = '';
    const confirmed = await askConfirm({
      title: `将 ${repository.full_name} 切换到 ${chosen.account_name}？`,
      body: [
        `切换后由「${chosen.account_name}」接管该项目的 Webhook、评论、检视与开发写入。`,
        '全部历史任务、策略、角色、密钥、项目笔记、公开看板与虚拟电脑均无损保留；@ 提及触发名会立即自适应为新账号（同时保留 @bot）。',
        '跨 App 编辑历史评论遇 403 时将自动发布新评论并更新锚点；若有正在运行中的任务，服务端将拒绝本次切换。',
      ],
      action: '确认切换',
      run: async () => {
        try {
          await api(`/api/repositories/${encodeURIComponent(id)}/account`, 'PATCH', { account_id: chosen.account_id });
        } catch (err) {
          throw new Error(typeof accountSwitchErrorMessage === 'function' ? accountSwitchErrorMessage(err) : readErrorText(err));
        }
      },
    });
    if (!confirmed || current !== target) return;
    if (Array.isArray(repositories)) {
      const entry = repositories.find(r => String(r.id) === id);
      if (entry) entry.account_id = chosen.account_id;
    }
    if (typeof forgetConsoleGaps === 'function') forgetConsoleGaps();
    await reloadWith(`处理账号已切换为 ${chosen.account_name}。`);
  }, 'btn-primary');
  switchBtn.dataset.testid = 'project-account-switch-submit';
  switchBtn.disabled = !readyOthers.length;

  controls.append(field('切换到目标账号', select));
  const actions = element('div', '', 'actions');
  actions.append(switchBtn);
  if (!readyOthers.length) {
    if (canOpenGithubApps) {
      const goAccounts = element('a', '查看 GitHub 接入', 'button-link quiet');
      goAccounts.href = orgAppsHref;
      actions.append(goAccounts);
    }
    controls.append(note('覆盖此仓库的其他账号当前均未就绪（缺少凭据或安装已暂停/待同步），请先修复后再切换。'));
  }
  host.append(controls, actions, feedback);
  return host;
}

function integrationsSection() {
  const target = current, id = String(target.id);
  const rawTab = projectQueryParams().get('tab') || '';
  const activeTab = ['board', 'external'].includes(rawTab) ? rawTab : 'account';
  const tabs = projectSubTabs('接入与对外页签', [
    { key: 'account', label: 'GitHub 处理账号', href: `#/projects/${id}/integrations`, testId: 'integrations-tab-account' },
    { key: 'board', label: '公开看板', href: `#/projects/${id}/integrations?tab=board`, testId: 'integrations-tab-board' },
    { key: 'external', label: '外部执行端', href: `#/projects/${id}/integrations?tab=external`, testId: 'integrations-tab-external' },
  ], activeTab);
  if (activeTab === 'board') return [tabs, ...projectBoardSection({ showVisibilityToggle: true })];
  if (activeTab === 'external') return [tabs, ...externalSection()];
  return [tabs, projectAccountCard()];
}
