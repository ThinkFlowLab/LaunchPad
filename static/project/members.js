// Project Settings → 成员与权限 (#/projects/:id/members).
// Shows project member grants (GitHub-derived, org-inherited, delegated) and, for super admins,
// legacy local project_admin assignments on the same page.

function membersSection() {
  const target = current, id = String(target.id);
  const address = location.hash;
  const section = card('项目成员与授权来源');
  const wrap = element('div', '', isSuperAdminUser() ? 'members-layout' : 'members-layout members-layout-single');
  wrap.append(section);
  const live = () => current === target && location.hash === address && wrap.isConnected;
  let readVersion = 0;

  let legacyCard = null;
  if (isSuperAdminUser()) {
    legacyCard = card('本地项目管理员分配');
    legacyCard.dataset.testid = 'project-legacy-members';
    legacyCard.append(note('正在读取本地项目管理员分配…'));
    wrap.append(legacyCard);
  }

  const load = async () => {
    const request = ++readVersion, isCurrent = () => live() && request === readVersion;
    let data;
    try { data = await api(`/api/repositories/${id}/members`); }
    catch (err) {
      if (isCurrent()) section.replaceChildren(element('h3', '项目成员与授权来源'), consoleState('成员权限读取失败',
        err.status === 403 ? '需要本项目配置权限才能查看或授权项目成员。' : readErrorText(err),
        { tone: 'error', retry: load }));
      return;
    }
    if (!isCurrent()) return;
    // What each person is responsible for here (#55): routing and explanation only, never a capability.
    const responsibilities = await api(`/api/repositories/${id}/responsibilities`).catch(() => null);
    if (!isCurrent()) return;
    section.replaceChildren(element('h3', '项目成员与授权来源'), note(`本次读取：${timestamp(data.read_at)}。`));
    const list = element('div', '', 'project-member-list');
    for (const grant of data.grants) {
      const row = element('article', '', 'project-member'), inherited = grant.scope === 'tenant', github = grant.source === 'github_derived', delegated = grant.policy === 'project_delegation';
      const heading = element('h4', grant.principal_name);
      const held = (responsibilities?.responsibilities || []).filter(item => item.principal_id === grant.principal_id);
      const labels = element('div', '', 'project-member-responsibilities');
      for (const item of held) labels.append(badge(responsibilityLabel(responsibilities, item), item.eligible ? 'info' : 'warning'));
      row.append(heading, ...(held.length ? [labels] : []), badge(({ active: '有效', revoked: '已撤销', inactive: '账号已停用', pending_verification: '待验证', quarantined: '归属待处理', suspended: '授权人已失去该权限' })[grant.state] || grant.state, grant.state === 'active' ? 'success' : 'warning'),
        facts([['角色', ({ project_admin: '项目管理员', org_admin: '组织管理员', project_member: '项目成员', project_reader: '项目读者', delegated: '受委派成员', service: '项目服务身份' })[grant.role] || grant.role],
          ['生效范围', inherited ? '整个组织，包含本项目' : '仅本项目'],
          ['授权来源', github ? ({ project_member: '来自 GitHub：Write／Maintain 协作者', project_reader: '来自 GitHub：Triage／Read 协作者' })[grant.role] || '来自 GitHub（继承）'
            : inherited ? '来自组织授权（继承）' : delegated ? `项目管理员 ${grant.grantor_name || ''} 授予` : '本项目手动分配'],
          ['最近核验', grant.verified_at ? timestamp(grant.verified_at) : '未提供核验时间'], ['到期时间', grant.expires_at == null ? '未设置到期时间' : timestamp(grant.expires_at)]]));
      const capabilities = element('details', '', 'fold'); capabilities.append(element('summary', '查看授权能力'), note(grant.capabilities.join('、') || '当前无有效能力')); row.append(capabilities);
      row.append(note(github ? '由当前 GitHub 身份和安装范围核验；请在 GitHub 修改后重新验证。' : inherited ? '继承自组织授权，移除项目单独授权不会移除继承权限。' : grant.policy === 'legacy' ? '由单独的本地项目管理员分配维护。'
        : delegated ? '在授予人保持相应权限期间有效。' : '单独指定的项目授权独立保存。'));
      if (grant.can_revoke) row.append(button('撤销这条授权', async () => {
        if (!await askConfirm({ title: `撤销 ${grant.principal_name} 在本项目的这条授权？`, body: ['只撤销这一条；来自 GitHub 和其他来源的权限不受影响。'], action: '撤销', danger: true })) return;
        try { await api('/api/identity/grants/' + encodeURIComponent(grant.id), 'DELETE', {}); } catch (err) { if (live()) delegateMessage.textContent = '撤销失败：' + readErrorText(err); return; }
        if (live()) await load();
      }, 'btn-text destructive'));
      list.append(row);
    }
    if (!data.grants.length) list.append(consoleState('没有本项目授权记录', '需要其他成员访问时，可由本项目管理员在下方授权。'));
    section.append(button('刷新成员权限', load, 'btn-text'), list);
    if (data.can_delegate) section.append(delegateForm(data));
  };
  // #847: a project administrator grants and revokes, in this project only, what they hold here themselves.
  const delegateMessage = element('p', '', 'view-error'); delegateMessage.setAttribute('role', 'alert');
  const presets = [['只读：提问和查看任务', ['tasks.read']], ['成员：提问、创建任务、管理自己发起的任务', ['tasks.read', 'tasks.write', 'tasks.manage_own']]];
  const delegateForm = data => {
    const form = element('div', '', 'member-delegate-form'), row = element('div', '', 'member-delegate-row'), login = document.createElement('input');
    login.type = 'text'; login.placeholder = 'GitHub 用户名'; login.setAttribute('aria-label', '被授权人的 GitHub 用户名');
    const levels = [...presets, ['项目管理员：本项目的全部能力，也能再授权', data.delegable_capabilities]]
      .filter(([, capabilities]) => capabilities.length && capabilities.every(capability => data.delegable_capabilities.includes(capability)));
    const level = automationLadder({
      name: `member_grant_level_${String(id).replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      legend: '授权级别',
      ariaLabel: '授权级别',
      options: memberGrantLadderItems(levels),
      value: '0',
      scale: ['最小权限', '全面管理'],
      compact: true,
    });
    const submit = button('授权', async () => {
      const name = login.value.trim(); if (!name || !live()) return;
      submit.disabled = true; delegateMessage.textContent = '';
      try { await api('/api/identity/grants', 'POST', { github_login: name, tenant_id: data.tenant_id, project_id: id, capabilities: levels[Number(level.value)][1] }); login.value = ''; if (live()) await load(); }
      catch (err) { if (live()) delegateMessage.textContent = (err.status === 404 ? '没有找到用这个 GitHub 用户名登录过本平台的账号。' : '授权失败：') + (err.status === 404 ? '' : readErrorText(err)); }
      finally { submit.disabled = false; }
    });
    row.append(login, submit);
    form.append(level, row);
    const wrap = element('div', '', 'member-delegate');
    wrap.append(element('h4', '授权成员'), note('按 GitHub 用户名给本项目的成员授权（对方须先用 GitHub 登录过本平台）；仅可授出你在本项目拥有的权限。'), form, delegateMessage);
    return wrap;
  };
  section.append(consoleState('正在读取项目授权', '按本项目范围核对有效授权和历史来源。', { tone: 'loading' }));
  void load();
  if (legacyCard) {
    void renderLegacyProjectAdminAssignments(legacyCard, target, live, async () => {
      await Promise.all([load(), renderLegacyProjectAdminAssignments(legacyCard, target, live)]);
    });
  }
  return [wrap];
}

// Super-admin-only local project_admin assignment management, rendered in-place inside「成员与权限」.
async function renderLegacyProjectAdminAssignments(container, target, isCurrent, onChanged = null) {
  const id = String(target.id);
  try {
    const [{ users }, { assignments, organization_assignments: organizations, organizations: installed }] = await Promise.all([
      api('/api/users'),
      api('/api/project-admin-assignments'),
    ]);
    if (!isCurrent()) return;
    const list = element('ul', '', 'history'), add = element('div', '', 'actions member-add'), message = element('p', '', 'view-error');
    message.setAttribute('role', 'alert');
    const manageUsersLink = element('a', '前往「系统设置 → 组织与用户」管理本地账号 →', 'button-link quiet');
    manageUsersLink.href = '#/settings/organizations?tab=users';
    container.replaceChildren(
      element('h3', '本地项目管理员分配'),
      note('管理本地项目管理员账号对本项目的单独分配；来自 GitHub 和整个组织的授权保持各自来源。'),
      list,
      add,
      manageUsersLink,
      message,
    );
    const assigned = user => assignments.filter(a => a.user_id === user.id).map(a => a.repository_id);
    const wholeOrganization = user => organizations.some(o => o.user_id === user.id && o.owner_id === target.repository.owner_id);
    const grantable = new Set([...installed.flatMap(o => o.repositories.map(r => r.id)), ...repositories.map(r => r.id)]);
    let pending = false;
    const update = async (user, ids) => {
      if (pending || !isCurrent()) return;
      pending = true;
      container.querySelectorAll('button,select').forEach(control => control.disabled = true);
      message.textContent = '';
      try {
        await api('/api/project-admin-assignments', 'PUT', { user_id: user.id, repository_ids: ids.filter(rid => grantable.has(rid)) });
        if (!isCurrent()) return;
        if (onChanged) await onChanged();
        else await renderLegacyProjectAdminAssignments(container, target, isCurrent);
      } catch (err) {
        if (isCurrent()) message.textContent = '项目分配保存失败：' + readErrorText(err);
      } finally {
        pending = false;
        if (isCurrent()) container.querySelectorAll('button,select').forEach(control => control.disabled = false);
      }
    };
    for (const user of users.filter(u => u.role === 'project_admin' && (assigned(u).includes(id) || wholeOrganization(u)))) {
      const li = element('li', '');
      li.append(element('span', user.username + (user.active ? '' : '（已停用）')));
      if (wholeOrganization(user)) li.append(element('span', '整个组织授权，请在「系统设置 → 组织与用户」修改', 'muted'));
      if (assigned(user).includes(id)) {
        li.append(button('移除', async () => {
          if (await askConfirm({
            title: `移除 ${user.username} 的项目分配？`,
            body: ['只移除此项目的单独分配；来自组织和 GitHub 的权限，以及其他手动分配，仍按各自条件生效。'],
            action: '移除分配',
            danger: true,
          })) await update(user, assigned(user).filter(value => value !== id));
        }));
      }
      list.append(li);
    }
    if (!list.childElementCount) list.append(element('li', '还没有单独分配的本地项目管理员。', 'muted'));
    const candidates = users.filter(u => u.role === 'project_admin' && u.active && !assigned(u).includes(id) && !wholeOrganization(u));
    const select = document.createElement('select');
    select.setAttribute('aria-label', '添加项目管理员');
    select.add(new Option(candidates.length ? '选择本地项目管理员' : '没有可添加的本地项目管理员（在「系统设置 → 组织与用户」创建）', ''));
    candidates.forEach(u => select.add(new Option(u.username, u.id)));
    add.append(select, button('添加', () => { const user = candidates.find(u => u.id === select.value); if (user) return update(user, [...assigned(user), id]); }));
  } catch (err) {
    if (isCurrent()) {
      container.replaceChildren(
        element('h3', '本地项目管理员分配'),
        consoleState('项目分配读取失败', readErrorText(err), {
          tone: 'error',
          retry: () => renderLegacyProjectAdminAssignments(container, target, isCurrent, onChanged),
        }),
      );
    }
  }
}
