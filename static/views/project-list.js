// The actions, dialogs and GitHub gaps of a repository. The list itself is workspace/projects.js.
async function confirmBoardVisibility(repository, enabled) {
  const actor = me, address = location.hash;
  const confirmed = await askConfirm({ title: enabled ? '开启公开看板？' : '关闭公开看板？',
    body: [`项目：${repository.full_name}`,
      enabled ? '允许无需登录访问单仓看板及 Dashboard 汇总，包括私有仓显式公开的看板数据。' : '保存后停止对外提供本项目看板。',
      '公开内容由看板采集服务生成，不开放管理端任务日志、身份、提示词或成本。'],
    action: enabled ? '开启公开看板' : '关闭公开看板', danger: enabled });
  // A choice made on a previous page or by a previous signed-in account cannot authorize this write.
  return confirmed && me === actor && location.hash === address;
}
function syncSummary(syncs = []) {
  if (!syncs.length) return t('projects.list.sync_never');
  return syncs.map(s => s.error ? t('projects.list.sync_failed', { account: s.account_name, error: s.error })
    : t('projects.list.synced_at', { account: s.account_name, time: timestamp(s.synced_at).slice(11, 19) })).join(' · ');
}
function installedBadges(row) {
  const badges = [!row.registered ? badge(t('projects.list.state_unstarted'), 'info') : !row.enabled ? badge(t('projects.list.state_disabled'), 'warning') : badge(t('projects.list.state_enabled'), 'info')];
  if (row.registered) badges.push(badge(t(row.review_enabled ? 'projects.list.review_on' : 'projects.list.review_off'), row.review_enabled ? 'info' : ''));
  if (row.hidden) badges.push(badge(t('projects.list.hidden_badge'), 'info'));
  if (row.installed === false) badges.push(badge(t('projects.list.removed'), 'danger'));
  else if (row.installed === null) badges.push(badge(t('projects.list.not_installed')));
  badges.push(permissionBadge(row));
  return badges;
}
const gapLabels = { permission: 'projects.list.gap.kind.permission', role: 'projects.list.gap.kind.role', event: 'projects.list.gap.kind.event', account: 'projects.list.gap.kind.account' };
function gapWhat(gap) {
  if (gap.kind === 'permission') return t('projects.list.gap.permission', { permission: permissionNames[gap.name] || gap.name,
    required: accessNames[gap.required] || gap.required, current: gap.current ? accessNames[gap.current] || gap.current : t('projects.list.gap.no_access') });
  if (gap.kind === 'event') return t('projects.list.gap.event', { event: eventNames[gap.name] || gap.name });
  if (gap.kind === 'role') return t('projects.list.gap.role', { required: roleNames.write, current: roleNames[gap.current] || gap.current || t('projects.list.gap.role_none') });
  return t('projects.list.gap.account');
}
function gapHow(gap) {
  return t(gap.kind === 'role' ? 'github_gaps.role_how' : 'github_gaps.account_how');
}
function gapImpact(gap, row) {
  return githubGapImpact([gap], row);
}
function gapSummary(gap) {
  const names = gap.features.map(featureName).join(t('projects.list.gap.features'));
  return gapWhat(gap) + (names ? t('projects.list.gap.impact', { names, space: /^[A-Za-z]/.test(names) ? ' ' : '' }) : '');
}
// Use the full sync's installation snapshots: one installation can cover many repositories, including hidden ones.
function installationSyncNotice(result) {
  const failed = result.results.filter(row => row.error), installations = result.results.flatMap(row => row.installations || []);
  const gaps = installations.filter(row => row.gaps?.length).map(row => `${row.account || '安装'}（安装 ${row.id}）：${row.gaps.map(gapSummary).join('；')}`);
  // Bot accounts have no installation snapshot; their repositories carry the gaps.
  for (const row of result.repositories || []) if (!row.installation_id && row.access_gaps?.length) gaps.push(`${row.full_name}：${row.access_gaps.map(gapSummary).join('；')}`);
  const parts = [failed.length ? '部分账号同步失败：' + failed.map(row => (accounts.find(account => account.id === row.account_id)?.name || row.account_id) + '（' + row.error + '）').join('、') + '，因此还不能判断全部安装的权限和事件订阅是否正常。'
    : gaps.length ? '安装列表已同步，权限和事件订阅并非全部正常。' : `安装列表已同步，${installations.length} 个安装的权限和事件订阅都正常。`];
  if (gaps.length) parts.push(gaps.join('；') + '。处理方法见列表上方和仓库行上的提示。');
  const appMissing = result.results.some(row => row.app && (row.app.missing?.length || row.app.missing_events?.length || row.app.feature_gaps?.length)), appUnknown = result.results.some(row => row.app?.error);
  if (appMissing)
    parts.push('App 定义仍有缺口，请到「系统设置 → GitHub 接入」查看。');
  if (appUnknown) parts.push('App 定义暂时无法核对，请到「系统设置 → GitHub 接入」检查。');
  return { text: parts.join(''), tone: failed.length || gaps.length || appMissing || appUnknown ? '' : 'view-success' };
}
function warningIcon() {
  const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('class', 'status-icon');
  svg.innerHTML = '<path d="M8 1.4 15.3 14.2H.7z" fill="currentColor"/><path d="M8 5.7v4M8 11.8v.4" stroke="#fff" stroke-width="1.7" stroke-linecap="round"/>';
  return svg;
}
// One dialog lists every gap of a repository: what is missing, how to fix it, and which features it stops.
const accessView = document.createElement('dialog'); accessView.className = 'access-dialog'; accessView.setAttribute('aria-labelledby', 'access-gap-title');
document.body.append(accessView);
function openAccessGaps(row) {
  const title = element('h2', t('github_gaps.dialog_title', { repository: row.full_name })); title.id = 'access-gap-title';
  const appGaps = row.access_gaps.filter(gap => ['permission', 'event'].includes(gap.kind));
  const otherGaps = row.access_gaps.filter(gap => !['permission', 'event'].includes(gap.kind));
  const nodes = [title, element('p', t('github_gaps.dialog_intro'), 'muted')];
  const guidance = githubGapGuidance(appGaps, {
    row, appPermissionsUrl: row.app_permissions_url, ...installationTarget(row), recheck: 'sync',
  });
  if (guidance) nodes.push(guidance);
  if (otherGaps.length) {
    const list = element('ol', '', 'access-gaps');
    for (const gap of otherGaps) {
      const item = element('li', ''), facts = element('dl', '');
      for (const [key, text] of [['missing', gapWhat(gap)], ['how', gapHow(gap)], ['impact', gapImpact(gap, row)]])
        facts.append(element('dt', t('github_gaps.fact_' + key)), element('dd', text));
      item.append(facts); list.append(item);
    }
    nodes.push(list);
  }
  showAccessView(nodes);
}
function showAccessView(nodes) {
  const close = button(t('github_gaps.close'), () => accessView.close(), 'quiet'), actions = element('div', '', 'actions');
  actions.append(close); accessView.replaceChildren(...nodes, actions);
  accessView.showModal(); close.focus();
}
const installationTarget = row => ({ installationId: row.installation_id, targetType: row.installation_target_type, targetLogin: row.installation_target_login || row.owner_login, githubHost: row.github_host });
/** What one GitHub App lacks, for all repositories it works in (projectAppGaps() in workspace/projects.js). */
function openAppGaps(app) {
  const title = element('h2', t('github_gaps.dialog_title', { repository: app.name })); title.id = 'access-gap-title';
  const installations = [...new Map(app.rows.map(row => [row.installation_id, installationTarget(row)])).values()];
  const affected = element('details', '', 'access-gap-repositories'), names = element('ul');
  names.append(...app.rows.map(row => element('li', row.full_name))); affected.append(element('summary', t('projects.app_gap_repositories', { count: app.rows.length })), names);
  showAccessView([title, element('p', t('github_gaps.dialog_intro'), 'muted'),
    githubGapGuidance([...app.gaps.values()], { appPermissionsUrl: app.rows.find(row => row.app_permissions_url)?.app_permissions_url, installations, row: app.rows, recheck: 'sync' }), affected]);
}
// Every access gap of a repository the account still lists, against every feature whether or not it is on. Warning tone
// when a stopped feature is on; a gap only for unused features is informational. Always drawn (hidden when nothing is
// missing), so the places that show it keep one node.
function permissionBadge(row) {
  const gaps = row.access_gaps || [], labels = [...new Set(gaps.map(gap => t(gapLabels[gap.kind])))];
  if (!labels.length) { const chip = element('span', ''); chip.hidden = true; chip.dataset.permission = ''; return chip; }
  const urgent = gaps.some(gap => gap.features.some(feature => featureState(row, feature) === 'on'));
  const chip = button(labels.join(' · '), () => openAccessGaps(row), `status status-${urgent ? 'warning' : 'info'} status-alert`);
  chip.prepend(warningIcon()); chip.dataset.permission = '';
  chip.title = t('projects.list.gap.title', { summary: gaps.map(gapSummary).join(t('projects.list.gap.summary_separator')) });
  chip.setAttribute('aria-label', t('projects.list.gap.aria', { labels: labels.join(t('projects.list.gap.labels')), title: chip.title }));
  return chip;
}
function accountNotReadyReasonText(reason) {
  if (reason === 'github_credentials_missing') return '凭据未配置';
  if (reason === 'installation_not_ready') return '安装未就绪（暂停/卸载/待同步）';
  if (reason === 'repository_not_installed') return '未安装到此仓库';
  return '暂不可用';
}
function accountScopeText(account) {
  return account?.scope_owner_id ? `组织专属：${account.scope_owner_login || account.scope_owner_id}` : '平台共享';
}
function accountCandidateLabel(candidate) {
  const kind = candidate.account_type === 'github_app'
    ? `GitHub App${candidate.app_id ? ` · App ID ${candidate.app_id}` : ''}`
    : '用户 Token';
  const scope = accountScopeText(candidate);
  const suffix = candidate.ready ? '已就绪' : accountNotReadyReasonText(candidate.not_ready_reason);
  return `${candidate.account_name}（${scope}）· ${kind}（${suffix}）`;
}
function accountSwitchErrorMessage(err) {
  const code = err?.code || String(err?.message || '').replace(/^\d+\s*·\s*/, '');
  const map = {
    account_unchanged: '项目当前已使用该处理账号，无需重复切换。',
    same_target_account: '目标账号与来源账号相同，请选择另一个账号。',
    account_not_found: '目标账号不存在，请刷新页面后重试。',
    repository_not_found: '找不到该项目，请刷新页面后重试。',
    github_credentials_missing: '目标账号尚未配置有效凭据（私钥或 Token），请先补齐凭据。',
    target_account_not_installed: '目标账号尚未安装到该仓库，请先在 GitHub 安装并同步安装列表。',
    target_installation_not_ready: '目标账号在该仓库的安装未就绪（已暂停、卸载或范围尚未同步），请先核对安装状态。',
    project_has_running_tasks: '项目仍有运行中的任务，请等待任务结束或停止后再切换账号。',
    project_busy: '项目正在处理 Webhook 或公开看板采集，请稍后重试。',
    account_has_no_projects: '当前账号下没有可迁移的已登记项目。',
    repository_not_on_source_account: '部分所选项目已不在当前账号下，请刷新页面后重试。',
    invalid_repository_ids: '请至少选择一个需要迁移的项目。',
    account_scope_mismatch: '目标账号为其他组织专属账号，禁止跨组织绑定或切换。',
    organization_not_trusted: '该组织尚未加入「受信任的组织」，不支持自助创建或管理组织专属 GitHub App。',
    org_github_app_forbidden: '你没有该受信任组织的管理权限，无法操作此组织专属 GitHub App。',
    org_github_app_limit_reached: '该组织的专属 GitHub App 数量已达上限，请先迁移并删除旧 App。',
    app_owner_mismatch: '该 GitHub App 的归属组织与当前受信任组织不一致，已拒绝接入。',
    manifest_owner_mismatch: 'GitHub 回调返回的 App 归属组织与发起的受信任组织不一致，已拒绝创建。',
    org_scoped_app_not_allowed: '组织专属 GitHub App 不可设为全局初始化默认 App。',
    public_address_not_verified: '平台尚未验证公网 HTTPS 地址，请先由超级管理员完成配置。',
    github_app_check_failed: '向 GitHub 核验该 App 凭据失败，请确认 App ID 与 RSA 私钥正确且网络可达。',
    invalid_rsa_private_key: '这不是有效的 RSA 私钥（PEM）。',
    account_has_projects: '该账号下仍有已登记项目，请先将全部项目迁出清零后再删除。',
    account_used_for_github_login: '该 GitHub App 当前正用于控制台 GitHub 登录认证，请先到「系统设置 → GitHub 接入 → GitHub 登录」切换或停用登录后再删除。',
  };
  if (map[code]) return err?.detail ? `${map[code]}（${err.detail}）` : map[code];
  return readErrorText(err);
}
// Deletions answer with a stable code; the ones a person can act on get a sentence.
const removalErrors = {
  repository_still_accessible: '当前账号仍能访问这个仓库，权限也齐全，不能删除。',
  repository_permissions_insufficient: '当前账号仍能看到这个仓库，只是权限不足，不能删除。',
  github_credentials_missing: '账号没有保存凭据，无法向 GitHub 核对，记录保留，没有删除。',
  github_rate_limited: 'GitHub 限流，暂时无法核对，记录保留，没有删除。',
  sync_not_configured: '控制面没有配置 GitHub 访问，无法核对，记录保留。',
  tasks_still_stopping: '项目已停用，但正在执行的任务还没停下；稍后再删除。',
  manager_unavailable: '虚拟电脑管理服务不可用，容器和网络没能去掉；项目已停用，记录保留，稍后再删除。',
  repository_deleting: '这个项目正在删除。',
  last_super_admin: '不能删除最后一名活跃的管理员。',
  account_has_projects: '还有项目使用这个账号，请先在账号详情页批量迁移项目，或删除这些项目后再删账号。',
  account_used_for_github_login: '这个 GitHub App 正用于控制台 GitHub 登录认证，请先到「系统设置 → GitHub 接入 → GitHub 登录」切换或停用登录后再删账号。',
  project_account_pending: '项目的虚拟电脑还有未完成的操作，稍后再删除。',
};
function removalMessage(err) {
  const code = String(err.message).replace(/^\d+\s*·\s*/, '');
  return removalErrors[code] || (code.startsWith('github_') ? `无法向 GitHub 核对（${code}），记录保留，没有删除。` : readErrorText(err));
}
// The server asks GitHub again before deleting; the badges on the list are never enough. A refusal stays in the dialog.
async function deleteProject(row, after) {
  const check = '删除前会当场向 GitHub 核对：只有仓库已删除，或当前账号已完全不能访问它（已移出安装、安装被暂停、读取返回 404 或 403）时才会删除。仍能访问（包括权限不足），或 GitHub 暂时无法核对时，记录保留。';
  const body = row.registered === false ? [check, '这个仓库从未启动，只去掉安装列表里的这一行。以后安装同步如果又看到它，会像新仓库一样出现。']
    : [check, '删除后：', ['这个项目从项目列表消失', '正在执行的任务会停止', '虚拟电脑的容器和网络、项目长期笔记及其卷会删除', '工作卷按现有环境删除保留，重置留下的旧代次卷也保留',
      '项目的策略、成员分配、专属模型、任务记录、投递和看板数据一并删除，操作审计保留'], '以后安装同步如果又看到这个仓库，它会像新仓库一样出现。'];
  const deleted = await askConfirm({ title: `${row.registered === false ? '从项目列表删除' : '删除项目'} ${row.full_name}？`, body, action: '删除', danger: true,
    progress: `正在向 GitHub 核对 ${row.full_name}…`, run: () => api(`/api/installations/${row.id}/removal`, 'DELETE', { confirm: true }).catch(err => { throw new Error(removalMessage(err)); }) });
  if (deleted) await after();
  return deleted;
}
// Installed but never started: no project record to delete. Hiding only removes the list row, and sync keeps it hidden.
async function hideInstalled(row, after) {
  const hidden = await askConfirm({ title: `从列表隐藏 ${row.full_name}？`, action: '隐藏', danger: true,
    body: ['只从列表里隐藏这一行；不会卸载 App、不会删除 GitHub 仓库，下次同步也不会再出现（可用“恢复”找回）。'],
    run: () => api(`/api/installations/${row.id}`, 'DELETE', {}).catch(err => { throw new Error(removalMessage(err)); }) });
  if (hidden) await after();
  return hidden;
}
async function restoreInstalled(row, after) {
  try { await api(`/api/installations/${row.id}/restore`, 'POST', {}); notice('message'); } catch (err) { error(err); }
  await after();
}
// Issue #1: one super-administrator control stops or starts a project from every console entry that offers it. It keeps
// the danger area's confirmation wording, reports a failure with readErrorText, and refreshes only the page it was
// pressed on: an answer that arrives after the reader has moved on must not redraw another project or page.
function projectLifecycleControl(row, after, { caption = null, className = 'quiet', feedback = null } = {}) {
  if (me?.role !== 'super_admin' || row.registered === false) return null;
  const enabled = !!row.enabled, action = enabled ? '停用' : '启用';
  const control = button(caption || t(enabled ? 'projects.list.disable' : 'projects.list.enable'), async () => {
    // The session object is rebuilt by background refreshes, so the ownership guard compares the stable user id.
    const owner = me?.id, address = location.hash, left = () => me?.id !== owner || location.hash !== address;
    const confirmed = await askConfirm({ title: `${action} ${row.full_name}？`,
      body: enabled
        ? ['新 Issue／PR 不再处理；正在执行的任务会中止，虚拟电脑停止，已有数据保留。',
          '公开看板的可见性由「项目设置 → 接入与对外」独立控制。']
        : ['恢复按当前自动化与模型配置处理任务。',
          '公开看板的可见性由「项目设置 → 接入与对外」独立控制。'],
      action, danger: enabled });
    if (!confirmed || left()) return;
    control.disabled = true;
    if (feedback) { feedback.textContent = ''; feedback.classList.remove('view-error'); }
    // A shared-strip error from an earlier action is not this action's result. Clearing it before the write also keeps
    // error() from refusing to replace it, which is what used to swallow the new failure.
    else notice('message');
    let written = false;
    try {
      await api(`/api/installations/${row.id}/${enabled ? 'disable' : 'activate'}`, 'POST', {});
      written = true;
      if (!left()) await after();
    } catch (err) {
      if (left()) return;
      // A write that failed and a refresh that failed after a successful write read differently to the administrator.
      const text = written ? `项目已${action}，但页面刷新失败：${readErrorText(err)}` : `项目${action}失败：${readErrorText(err)}`;
      if (feedback) { feedback.classList.add('view-error'); feedback.textContent = text; }
      else if (written) notice('message', text, '', 'alert');
      else { notice('message'); error(err); }
    } finally { control.disabled = false; }
  }, className);
  control.dataset.projectLifecycle = enabled ? 'disable' : 'activate';
  return control;
}
const activationView = document.createElement('dialog'); activationView.id = 'activation-view'; activationView.setAttribute('aria-labelledby', 'activation-title');
activationView.innerHTML = `<form id="activation-form" method="dialog"><h2 id="activation-title"></h2>
<p class="muted">启动后为这个仓库创建虚拟电脑，并开始检视新打开的 Issue 和 PR。启动前收到的事件只存档，不会补跑。</p>
<label id="activation-account-field" hidden>处理账号（GitHub App / 机器人账号）<select name="account_id"></select></label>
<p class="muted" id="activation-account-detail" hidden></p>
<label>检视和开发使用的模型<select name="model_id"></select></label>
<div id="activation-ceiling-slot"></div>
<label class="check" id="activation-trust"><input type="checkbox" name="trust_organization"> </label>
<p id="activation-error" class="view-error" role="alert"></p>
<div class="actions"><button type="button" class="quiet" id="activation-cancel">取消</button><button type="submit">启动</button></div></form>`;
document.body.append(activationView);
let activationTarget = null;
async function openActivation(row, after) {
  activationTarget = { row, after }; const form = $('activation-form'), select = form.elements.model_id, submit = form.querySelector('[type=submit]');
  $('activation-title').textContent = '启动 ' + row.full_name; $('activation-error').textContent = ''; form.reset(); select.replaceChildren();
  const candidates = Array.isArray(row.available_accounts) ? row.available_accounts : [];
  const accountField = $('activation-account-field'), accountSelect = form.elements.account_id, accountDetail = $('activation-account-detail');
  accountSelect.replaceChildren();
  if (candidates.length > 1) {
    accountField.hidden = false; accountDetail.hidden = false;
    for (const candidate of candidates) {
      const opt = new Option(accountCandidateLabel(candidate), candidate.account_id);
      opt.disabled = !candidate.ready;
      accountSelect.add(opt);
    }
    const preferred = candidates.find(c => c.ready && c.account_id === row.account_id) || candidates.find(c => c.ready) || candidates[0];
    if (preferred) accountSelect.value = preferred.account_id;
    const anyReady = candidates.some(c => c.ready);
    accountDetail.textContent = anyReady
      ? '该仓库已被多个已安装账号覆盖，请选择启动后负责接管 Webhook、评论与写入的处理账号；启动后也可在「项目设置 → 接入与对外 → GitHub 处理账号」无损切换。'
      : '覆盖该仓库的多个账号当前均未就绪（缺少凭据或安装已暂停/待同步），请先在「系统设置 → GitHub 接入」修复账号后再启动。';
    submit.disabled = !anyReady;
  } else {
    accountField.hidden = true; accountDetail.hidden = true;
    submit.disabled = false;
  }
  const models = (await api('/api/models')).models.filter(m => m.repository_id === null || m.repository_id === row.id);
  for (const m of models) select.add(new Option(`${modelChoiceName(m)} · ${m.repository_id ? '本仓库专属' : '部署共享'}${m.key_configured ? '' : '（Key 已撤销）'}`, m.id));
  select.add(new Option('暂不选择（任务会等待模型配置）', ''));
  // #850: the project's capability ceiling is chosen here and changed later in「基本与自动化」; starting reviews by default.
  const ceilingSlot = $('activation-ceiling-slot');
  const ceilingLadder = automationLadder({
    name: 'capability_ceiling',
    legend: '权限上限：bot 在这个项目里最多能写到哪一步',
    options: githubWriteLadderItems(projectCeilingOptions),
    value: 'issue',
    compact: true,
  });
  const detailNode = ceilingLadder.querySelector('.automation-ladder-summary-text');
  if (detailNode) detailNode.id = 'activation-ceiling-detail';
  ceilingSlot.replaceChildren(ceilingLadder);
  // #848: the organization's first start can also trust it; this start's shared model and capability ceiling become its defaults.
  const owner = row.owner_login || String(row.full_name || '').split('/')[0], trust = $('activation-trust');
  trust.hidden = !!row.organization_trusted;
  trust.replaceChildren(trust.querySelector('input'), ` 信任 ${owner}：以后由它的仓库管理员自行启动仓库，默认使用这里选的共享模型和权限上限（可在「系统设置 → 组织与用户」修改或撤销）`);
  activationView.showModal();
}
$('activation-cancel').addEventListener('click', () => activationView.close());
$('activation-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget, submit = form.querySelector('[type=submit]'), target = activationTarget; if (!target) return;
  submit.disabled = true;
  try {
    const candidates = Array.isArray(target.row.available_accounts) ? target.row.available_accounts : [];
    const chosenAccountId = candidates.length > 1 ? form.elements.account_id.value : '';
    await api(`/api/installations/${target.row.id}/activate`, 'POST', {
      ...(chosenAccountId ? { account_id: chosenAccountId } : {}),
      model_id: form.elements.model_id.value || null,
      capability_ceiling: form.elements.capability_ceiling.value,
      ...(target.row.organization_trusted ? {} : { trust_organization: form.elements.trust_organization.checked }),
    });
    activationView.close(); await target.after();
  } catch (err) { $('activation-error').textContent = accountSwitchErrorMessage(err); } finally { submit.disabled = false; }
});

// Self-start dialog for trusted organization repository admins: uses organization defaults (model & capability ceiling)
// and lets the administrator pick a covering GitHub App / account when multiple ready accounts cover the repository.
const selfStartView = document.createElement('dialog');
selfStartView.id = 'self-start-view';
selfStartView.setAttribute('aria-labelledby', 'self-start-title');
const selfStartForm = document.createElement('form');
selfStartForm.id = 'self-start-form';
selfStartForm.method = 'dialog';
const selfStartTitle = element('h2', '');
selfStartTitle.id = 'self-start-title';
const selfStartIntro = element('p', '该仓库所属组织已受信任，启动后将自动应用组织默认共享模型与权限上限；启动后可在项目「项目设置 → 接入与对外 → GitHub 处理账号」随时无损切换账号。', 'muted');
const selfStartSelect = document.createElement('select');
selfStartSelect.name = 'account_id';
selfStartSelect.dataset.testid = 'self-start-account-select';
const selfStartAccountField = element('label', '选择处理账号（平台共享 / 本组织专属）');
selfStartAccountField.id = 'self-start-account-field';
selfStartAccountField.hidden = true;
selfStartAccountField.append(selfStartSelect);
const selfStartDetail = element('p', '', 'muted');
selfStartDetail.id = 'self-start-account-detail';
const selfStartError = element('p', '', 'view-error');
selfStartError.id = 'self-start-error';
selfStartError.setAttribute('role', 'alert');
const selfStartCancel = element('button', '取消', 'quiet');
selfStartCancel.type = 'button';
selfStartCancel.id = 'self-start-cancel';
const selfStartSubmit = element('button', '确认启动', 'btn-primary');
selfStartSubmit.type = 'submit';
selfStartSubmit.dataset.testid = 'self-start-submit';
const selfStartActions = element('div', '', 'actions');
selfStartActions.append(selfStartCancel, selfStartSubmit);
selfStartForm.append(selfStartTitle, selfStartIntro, selfStartAccountField, selfStartDetail, selfStartError, selfStartActions);
selfStartView.append(selfStartForm);
if (document.body) document.body.append(selfStartView);
let selfStartTarget = null;
function openSelfStart(repo, after) {
  selfStartTarget = { repo, after };
  selfStartTitle.textContent = '自助启动 ' + repo.full_name;
  selfStartError.textContent = '';
  selfStartSelect.replaceChildren();
  const candidates = Array.isArray(repo.available_accounts) ? repo.available_accounts : [];
  if (candidates.length > 1) {
    selfStartAccountField.hidden = false;
    for (const candidate of candidates) {
      const opt = new Option(accountCandidateLabel(candidate), candidate.account_id);
      opt.disabled = !candidate.ready;
      selfStartSelect.add(opt);
    }
    const preferred = candidates.find(c => c.ready && c.scope_owner_id) || candidates.find(c => c.ready) || candidates[0];
    if (preferred) selfStartSelect.value = preferred.account_id;
    const anyReady = candidates.some(c => c.ready);
    selfStartDetail.textContent = anyReady
      ? '该仓库已被多个可用账号覆盖，请选择负责接管 Webhook、评论与写入的处理账号。'
      : '覆盖该仓库的账号当前均未就绪（缺少凭据或安装未就绪），请先检查组织 GitHub App 安装状态。';
    selfStartSubmit.disabled = !anyReady;
  } else if (candidates.length === 1) {
    selfStartAccountField.hidden = true;
    selfStartDetail.textContent = `处理账号：${accountCandidateLabel(candidates[0])}`;
    selfStartSubmit.disabled = !candidates[0].ready;
  } else {
    selfStartAccountField.hidden = true;
    selfStartDetail.textContent = '将自动使用当前已安装的可用处理账号。';
    selfStartSubmit.disabled = false;
  }
  selfStartView.showModal();
}
selfStartCancel.addEventListener('click', () => selfStartView.close());
selfStartForm.addEventListener('submit', async event => {
  event.preventDefault();
  const target = selfStartTarget;
  if (!target) return;
  selfStartSubmit.disabled = true;
  selfStartError.textContent = '';
  try {
    const candidates = Array.isArray(target.repo.available_accounts) ? target.repo.available_accounts : [];
    const chosenAccountId = candidates.length > 1 ? selfStartSelect.value : '';
    await api(`/api/installations/${target.repo.id}/activate`, 'POST', chosenAccountId ? { account_id: chosenAccountId } : {});
    selfStartView.close();
    await target.after();
  } catch (err) {
    selfStartError.textContent = accountSwitchErrorMessage(err);
  } finally {
    selfStartSubmit.disabled = false;
  }
});

