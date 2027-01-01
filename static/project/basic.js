// Shared role labels and editable definitions; roles.js renders the overview and role forms.
const modelSources = { role: '角色', project: '项目默认', local_config: '项目电脑内自行配置' };

/**
 * The roles the controller may delegate in one entry (src/roles/team.ts). Unified project requests offer every
 * enabled writer and observer role; QA is never delegated and accepts candidates nominated or submitted for delivery.
 */
const entryWorkers = (config, _entry) => config.roles.filter(role => role.enabled && ['writer', 'observer'].includes(role.kind));
const workerNames = roles => roles.map(role => roleLabel(role.role_id, role.name)).join('、') || '无';
const entryDevText = config => { const dev = entryDevBackend(config); return `只委派 ${dev.name}，使用这个入口的工具和工作区，后端 ${harnessName(dev.id)}${dev.kept ? '（旧 V2 配置沿用 Pi，该角色的后端选择改变后才换）' : ''}`; };
/**
 * The backend Dev uses when the controller delegates it in review or Actions analysis (src/roles/definition.ts): Dev's
 * own backend once its choice applies to these entries (entry_harness_source "role"); an older V2 configuration keeps
 * Pi there until Dev's backend selection changes.
 */
function entryDevBackend(config) {
  const dev = config.roles.find(role => role.role_id === 'dev');
  const own = dev?.entry_harness_source === 'role';
  return { name: dev?.name || 'dev', id: own ? dev.harness_ref.id : 'pi', kept: !own && !!dev && dev.harness_ref.id !== 'pi' };
}
function roleModelText(preview) {
  if (!preview) return '—';
  if (preview.error === 'subscription_mode_not_implemented') return '仅 Claude Code 与 Codex 支持项目电脑内自行配置';
  if (preview.error === 'subscription_account_required') return '尚未登录可用的 Antigravity CLI 订阅账号';
  if (preview.error === 'subscription_account_unavailable') return '绑定的 CLI 订阅账号已停用或不存在';
  if (preview.error) return `${preview.error}${preview.detail ? '：' + preview.detail : ''}`;
  if (preview.model.source === 'local_config') return '由项目电脑内的配置决定';
  if (preview.model.source === 'external_harness' && String(preview.model.id || '').startsWith('antigravity_cli:')) {
    const modelName = preview.model.name === 'antigravity_cli:default' ? 'CLI 默认模型' : preview.model.name;
    return `${modelName}（Antigravity CLI 订阅）`;
  }
  return preview.model.source === 'external_harness' ? '后端自带模型' : `${preview.model.name}（${own(modelSources, preview.model.source) || preview.model.source}）`;
}
// Only editable fields cross the API; saved versions are pinned again by the server.
const editableRole = r => ({
  role_id: r.role_id, enabled: r.enabled, name: r.name, responsibility: r.responsibility, persona_prompt: r.persona_prompt,
  model_profile_ref: r.model_profile_ref ? { model_id: r.model_profile_ref.model_id } : null,
  skill_refs: Array.isArray(r.skill_refs) ? r.skill_refs.map(ref => ({ skill_id: ref.skill_id, version: Number(ref.version) })) : [],
  harness_ref: (() => {
    const id = r.harness_ref.id;
    if (id === 'antigravity_cli') {
      return {
        id,
        ...(r.harness_ref.subscription_account_id ? { subscription_account_id: r.harness_ref.subscription_account_id } : {}),
        ...(r.harness_ref.model ? { model: r.harness_ref.model } : {}),
        ...(r.harness_ref.effort ? { effort: r.harness_ref.effort } : {}),
      };
    }
    return {
      id,
      ...(['claude_code', 'codex'].includes(id)
        ? { model_source: r.harness_ref.model_source === 'subscription' || r.harness_ref.model_source === 'local_config' ? 'local_config' : 'gateway' }
        : r.harness_ref.model_source && r.harness_ref.model_source !== 'gateway' ? { model_source: r.harness_ref.model_source } : {}),
    };
  })(),
  permissions: structuredClone(r.permissions),
  budget_policy_ref: Object.fromEntries(Object.entries(r.budget_policy_ref).filter(([key]) => key !== 'version')),
});

function rolesSection() { return rolesConsole(); }
function basicSection() {
  const target = current, { repository, policy, installed } = target;
  const id = target.id, save = values => api(`/api/repositories/${id}/policy`, 'PATCH', values);
  const editable = target.canConfigure !== false;
  const info = card('项目概况');
  info.classList.add('project-overview-strip');
  const statusBadge = badge(policy.enabled ? '已启用' : '已停用', policy.enabled ? 'info' : 'warning');
  info.append(facts([
    ['仓库', link(`https://github.com/${repository.full_name}`, repository.full_name)],
    ['可见性', installed ? installed.private ? '私有' : '公开' : null],
    ['项目状态', statusBadge],
  ]));
  if (typeof consoleMedia !== 'undefined' && consoleMedia?.matches === false) {
    info.append(consoleLink(`#/projects/${id}/activity`, '运行诊断', '查看项目环境、任务队列、分派和审计记录'));
  }
  if (target.rules?.retired_files?.length) info.append(retiredRulesNotice(target.rules));

  const permissionsForm = projectPermissionsPolicyForm(save, editable);
  const branchLabelsForm = projectBranchLabelsForm(save, editable);
  branchLabelsForm.classList.add('project-branch-labels-card');
  const techInfoFold = projectTechInfoFold();
  const dangerCard = projectDangerCard();

  const layout = element('div', '', 'project-settings-layout');
  const automationCallout = card('自动化规则、监听事件来源与 AI 分派');
  automationCallout.dataset.testid = 'basic-automation-rules-callout';
  const calloutBody = element('div', '', 'ar-basic-callout');
  const calloutCopy = element('div', '', 'ar-basic-callout-copy');
  calloutCopy.append(
    note('监听的事件来源开关、0 LLM 离线规则建议、确定性规则与脚本、Actions 兜底及兜底 AI 分派提示词已统一收拢到独立项目设置类别「自动化规则」。'),
  );
  const goAutomation = element('a', '前往自动化规则 →', 'button-link btn-secondary');
  goAutomation.href = `#/projects/${id}/automation`;
  goAutomation.dataset.testid = 'basic-automation-rules-link';
  calloutBody.append(calloutCopy, goAutomation);
  automationCallout.append(calloutBody);

  if (!editable) {
    layout.append(projectReadOnlyBanner('项目基本设置与自动化策略'));
  }
  // The steward usage of the whole project is for project administrators alone; nobody else asks for it.
  const stewardUsage = editable ? card('PR Steward 用量') : null;
  stewardUsage?.classList.add('project-steward-usage');
  if (stewardUsage) {
    stewardUsage.dataset.testid = 'project-steward-usage';
    stewardUsage.append(renderStewardProjectUsage(id));
  }
  layout.append(info, permissionsForm, branchLabelsForm, ...(stewardUsage ? [stewardUsage] : []), automationCallout, techInfoFold, dangerCard);
  if (editable) attachUnifiedSettingsBar(layout, [permissionsForm, branchLabelsForm]);
  return [layout];
}

function projectTechInfoFold() {
  const { repository, account, installed, environment } = current;
  const advanced = element('details', '', 'fold basic-advanced');
  advanced.dataset.testid = 'project-tech-info';
  advanced.append(element('summary', '技术信息与安装详情'));
  const tech = card('技术信息');
  tech.append(facts([
    ['仓库 ID', repository.id],
    ['所有者', installed?.owner_login ? `${installed.owner_login}（${repository.owner_id}）` : repository.owner_id],
    ['处理账号', account?.name || installed?.account_name || repository.account_id],
    ['安装状态', !installed ? null : installed.installed === null ? '不在安装列表' : `${installed.installation_id ? '安装 ' + installed.installation_id : '机器人账号可见'}${installed.installed === false ? '（已移出）' : ''}`],
    ['虚拟电脑', projectEnvironmentState()],
    ['机器规格', environment?.environment?.computer ? `${environment.environment.computer.cpus} CPU · ${environment.environment.computer.memory_mb} MB` : null],
  ]));
  advanced.append(tech);
  return advanced;
}

function projectDangerCard() {
  const target = current, { repository, policy } = target, id = String(target.id);
  const superAdmin = isSuperAdminUser();
  const danger = card('危险操作：停用或删除项目');
  danger.classList.add('project-danger');
  danger.dataset.testid = 'project-danger-card';
  danger.append(note('停用会停止接收新任务、中止正在执行的任务并停止虚拟电脑，保留已有记录；删除会彻底清除本系统中的项目数据与配置，且不会删除 GitHub 仓库本身。'));
  const impact = element('p', '', 'muted');
  impact.dataset.projectDangerTasks = '';
  impact.setAttribute('role', 'status');
  impact.textContent = '正在读取推进中的任务…';
  danger.append(impact, consoleLink(`#/projects/${id}/overview/active`, '查看推进中的任务', '打开总览里同一范围的任务记录'));
  api(`/api/tasks?${new URLSearchParams({ repository_id: id, summary: '1', group: 'active', limit: '1' })}`).then(data => {
    if (current !== target) return;
    const active = data.summary?.active;
    if (!Number.isSafeInteger(active)) throw new Error('任务计数格式无法识别');
    impact.textContent = active
      ? `当前 ${active} 项任务在推进中；停用会中止其中正在执行的任务，已有数据保留。`
      : '当前没有推进中的任务；停用后不再处理新的 Issue 或 PR。';
  }).catch(() => {
    if (current !== target) return;
    impact.classList.add('view-error');
    impact.textContent = '暂时无法读取推进中的任务数；停用会中止正在执行的任务，此处不按零处理。可用页面右上角「刷新项目设置」重试。';
  });
  if (!superAdmin) {
    danger.append(consoleReadOnlyBanner('停用、启用与删除项目仅由超级管理员执行；如需操作请联系超级管理员。', { testId: 'project-danger-readonly' }));
    return danger;
  }
  const feedback = element('p', '', 'view-error');
  feedback.setAttribute('role', 'alert');
  const actions = element('div', '', 'actions');
  const change = typeof projectLifecycleControl === 'function'
    ? projectLifecycleControl({ id, full_name: repository.full_name, registered: true, enabled: !!policy.enabled }, () => reloadProject(),
      { caption: policy.enabled ? '停用项目' : '启用项目', className: policy.enabled ? 'btn-danger' : 'btn-primary', feedback })
    : null;
  if (change) actions.append(change);
  const remove = button('删除项目', () => deleteProject({ id, full_name: repository.full_name, registered: true }, async () => {
    if (current === target) { current = null; location.hash = '#/projects'; }
  }), 'btn-danger');
  actions.append(remove);
  danger.append(actions, feedback);
  return danger;
}

function projectBranchLabelsForm(save, editable) {
  const policy = current.policy;
  const initial = {
    base_branch: policy.base_branch || '',
    review_label: policy.review_label ?? '',
    development_label: policy.development_label ?? '',
    developing_label: policy.developing_label ?? '',
    needs_human_label: policy.needs_human_label ?? '',
  };
  const labelGrid = element('div', '', 'field-grid');
  labelGrid.append(
    field('检视标签', input('review_label', initial.review_label, { maxLength: 50, placeholder: '留空不加标签' })),
    field('开发标签', input('development_label', initial.development_label, { maxLength: 50, required: true })),
    field('开发中标签', input('developing_label', initial.developing_label, { maxLength: 50, placeholder: '留空不加标签' })),
    field('需人工标签', input('needs_human_label', initial.needs_human_label, { maxLength: 50, placeholder: '留空不加标签' })),
  );
  return settingsForm('分支与标签', [
    field('基准分支', input('base_branch', initial.base_branch, { maxLength: 256, placeholder: '留空使用仓库默认分支' })),
    note('开发任务基于此分支拉取并提 PR，检视 Issue 时也读取该分支代码。'),
    labelGrid,
    note('检视发布后加检视标签；人工加开发标签触发开发；开发中与需人工标签由 bot 自动维护，不存在时自动创建（最长 50 字符，首尾不含空格）。'),
  ], form => save(changed({
    base_branch: form.elements.base_branch.value.trim(),
    review_label: form.elements.review_label.value,
    development_label: form.elements.development_label.value,
    developing_label: form.elements.developing_label.value,
    needs_human_label: form.elements.needs_human_label.value,
  }, initial)), { editable, draftKey: 'branch-labels', hideActions: true });
}

