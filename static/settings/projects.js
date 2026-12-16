// System Settings -> 组织与用户 -> 受信任的组织 (#/settings/organizations).
// The duplicate global project table has been retired in favor of the top-level Projects workspace (#/projects);
// this page focuses on trusted-organization self-start defaults plus a compact fold to restore hidden repositories.

async function organizationsSettingsPage(request, autoOpenHidden = false) {
  const strip = element('div', '', 'settings-action-strip');
  strip.dataset.testid = 'settings-organizations-projects-strip';
  const openProjects = element('a', '前往项目列表 →', 'button-link quiet');
  openProjects.href = '#/projects';
  strip.append(
    element('p', '所有仓库的启动、停用、公开看板开关与进入项目设置均已在顶层「项目」列表统一维护。', 'muted'),
    openProjects,
  );
  const trusted = await trustedOrganizations(request);
  const hidden = hiddenRepositoriesFold(request, autoOpenHidden);
  return [strip, trusted, hidden];
}

function hiddenRepositoriesFold(request, autoOpen = false) {
  const details = element('details', '', 'fold settings-hidden-repos');
  details.dataset.testid = 'settings-hidden-repos';
  details.append(element('summary', '已隐藏的未启动仓库（恢复到项目列表）'));
  const body = element('div', '', 'settings-hidden-repos-body');
  details.append(body);
  let loaded = false;
  const loadHidden = async (offset = 0) => {
    loaded = true;
    body.replaceChildren(note('正在读取已隐藏仓库…'));
    try {
      const pageSize = 50;
      const { repositories: rows = [] } = await api(`/api/installations/hidden?offset=${offset}&limit=${pageSize + 1}`);
      if (request !== renderVersion || !details.isConnected) return;
      const pageRows = rows.slice(0, pageSize);
      if (!pageRows.length) {
        body.replaceChildren(note('当前没有已隐藏的未启动仓库。'));
        return;
      }
      const list = element('div', '', 'rows');
      list.setAttribute('role', 'list');
      list.setAttribute('aria-label', '已隐藏仓库');
      for (const row of pageRows) {
        const item = element('div', '', 'row has-actions');
        item.setAttribute('role', 'listitem');
        const content = element('div', '', 'row-content');
        content.append(element('strong', row.full_name), element('p', `仓库 ID ${row.id}`, 'muted'));
        const actions = element('div', '', 'actions');
        actions.append(button('恢复到项目列表', () => restoreInstalled(row, () => loadHidden(offset)).catch(error), 'quiet'));
        item.append(content, actions);
        list.append(item);
      }
      const paging = element('nav', '', 'actions');
      if (offset > 0) paging.append(button('上一页', () => loadHidden(Math.max(0, offset - pageSize)), 'quiet'));
      if (rows.length > pageSize) paging.append(button('下一页', () => loadHidden(offset + pageSize), 'quiet'));
      body.replaceChildren(
        note(`共显示第 ${offset / pageSize + 1} 页（本页 ${pageRows.length} 个已隐藏仓库）。`),
        list,
        ...(paging.childElementCount ? [paging] : []),
      );
    } catch (err) {
      if (request !== renderVersion || !details.isConnected) return;
      body.replaceChildren(consoleState('已隐藏仓库读取失败', readErrorText(err), { tone: 'error', retry: () => loadHidden(offset) }));
    }
  };
  details.addEventListener('toggle', () => {
    if (details.open && !loaded) void loadHidden(0);
  });
  if (autoOpen) {
    details.open = true;
    void loadHidden(0);
  }
  return details;
}

// #848: GitHub owners (organizations or personal accounts) whose repository administrators start their own repositories.
async function trustedOrganizations(request) {
  const box = settingsCard('受信任的组织');
  box.append(note('受信任组织的仓库管理员可以在项目列表里自助启动仓库，并可创建本组织专属 GitHub App：模型和能力上限使用下方默认值，容器资源与节点覆写仍由超级管理员在「项目设置 → 运行环境」维护。撤销信任只影响后续启动，已启动的项目照常运行。'));
  let organizations, candidates, models;
  try { [{ organizations, candidates }, { models }] = await Promise.all([api('/api/trusted-organizations'), api('/api/models')]); }
  catch (err) { box.append(consoleState('受信任的组织读取失败', readErrorText(err), { tone: 'error', retry: () => route() })); return box; }
  if (request !== renderVersion) return box;
  const message = element('p', '', 'view-error'); message.setAttribute('role', 'alert');
  const shared = models.filter(model => model.repository_id === null);
  const defaults = (owner, value) => {
    const model = document.createElement('select'); model.setAttribute('aria-label', `${owner} 的默认模型`);
    model.add(new Option('不设默认模型（项目会等待模型配置）', '')); shared.forEach(m => model.add(new Option(modelChoiceName(m), m.id))); model.value = value?.model?.id || '';
    const ceiling = automationLadder({
      name: `trusted_ceiling_${String(value?.owner_id || owner).replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      legend: '默认能力上限',
      ariaLabel: `${owner} 的默认能力上限`,
      options: githubWriteLadderItems(projectCeilingOptions),
      value: value?.capability_ceiling || 'issue',
      scale: ['保守只读', '高度自动'],
      compact: true,
    });
    return { model, ceiling, controls: [field('默认模型', model), ceiling] };
  };
  const save = async (owner, form) => {
    message.textContent = '';
    try { await api('/api/trusted-organizations/' + owner, 'PUT', { model_id: form.model.value || null, capability_ceiling: form.ceiling.value }); await route(); }
    catch (err) { if (request === renderVersion) message.textContent = readErrorText(err); }
  };
  for (const organization of organizations) {
    const item = element('article', '', 'channel-binding trusted-organization'), form = defaults(organization.owner_login, organization);
    item.dataset.key = organization.owner_id;
    const actions = element('div', '', 'actions');
    actions.append(button('保存默认值', () => save(organization.owner_id, form)),
      button('撤销信任', async () => {
        if (!await askConfirm({ title: `撤销对 ${organization.owner_login} 的信任？`, body: ['之后它的仓库管理员不能再自己启动仓库；已启动的项目照常运行。'], action: '撤销信任', danger: true })) return;
        try { await api('/api/trusted-organizations/' + organization.owner_id, 'DELETE', {}); await route(); }
        catch (err) { if (request === renderVersion) message.textContent = readErrorText(err); }
      }, 'quiet destructive'));
    item.append(element('strong', organization.owner_login), note(`由 ${organization.trusted_by || '超级管理员'} 于 ${timestamp(Date.parse(organization.trusted_at))} 信任`), ...form.controls, actions);
    box.append(item);
  }
  if (!organizations.length) box.append(note('还没有受信任的组织；启动某个组织的第一个仓库时也可以勾选信任它。'));
  if (candidates.length) {
    const owner = document.createElement('select'); owner.setAttribute('aria-label', '要信任的组织');
    candidates.forEach(candidate => owner.add(new Option(`${candidate.owner_login}（${candidate.repositories} 个已安装仓库）`, candidate.owner_id)));
    const form = defaults('新组织'), add = element('div', '', 'trusted-organization-add');
    const actions = element('div', '', 'actions'); actions.append(button('信任', () => save(owner.value, form)));
    add.append(element('h3', '信任一个组织', 'card-sub'), field('组织', owner), ...form.controls, actions);
    box.append(add);
  }
  box.append(message);
  return box;
}
