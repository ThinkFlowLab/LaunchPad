// Project Settings → 职责与路由 (#/projects/:id/responsibilities).
// Components decide what an item belongs to; architects, component SEs and the Owner decide who a decision goes to.
// A responsibility routes and explains; it never grants a capability, so this page shows exactly what the API answers.
const responsibilityRoleText = { project_owner: '项目 Owner', architect: '架构师', component_se: '组件 SE' };
const responsibilityReasonText = {
  principal_not_found: '身份不存在',
  not_a_person: '不是自然人身份',
  account_inactive: '账号已停用',
  tasks_read_missing: '在本项目没有 tasks.read',
  release_manage_missing: '在本项目没有 release.manage',
};
const responsibilityLines = text => String(text || '').split('\n').map(line => line.trim()).filter(Boolean);
// What a holder's row says on a member: the role, the component it answers for, and whether it still routes.
function responsibilityLabel(data, row) {
  const role = row.role === 'component_se'
    ? `组件 SE：${(data.components || []).find(component => component.id === row.component_id)?.name || row.component_id}`
    : responsibilityRoleText[row.role] || row.role;
  return row.eligible ? role : `${role}（不可路由）`;
}

function responsibilitiesSection() {
  const target = current, id = String(target.id), address = location.hash;
  const wrap = element('div', '', 'responsibilities-layout');
  wrap.dataset.testid = 'project-responsibilities';
  const live = () => current === target && location.hash === address && wrap.isConnected;
  const status = element('p', '', 'view-success flash'); status.setAttribute('role', 'status');
  const failure = element('p', '', 'view-error'); failure.setAttribute('role', 'alert');
  const conflict = element('div', '', 'responsibility-conflict');
  const componentsCard = card('组件与匹配规则'), rolesCard = card('架构师与组件 SE'), ownerCard = card('项目 Owner');
  let readVersion = 0, data = null, componentsDraft = [], architectsDraft = new Set(), sesDraft = new Map(), ownerDraft = '';

  // The drafts are what the reader typed; only an explicit save or discard replaces them with what the server holds.
  const adopt = next => {
    data = next;
    componentsDraft = next.components.map(component => ({
      id: component.id, name: component.name, description: component.description,
      labels: component.github_labels.join('\n'), prefixes: component.path_prefixes.join('\n'),
    }));
    architectsDraft = new Set(next.responsibilities.filter(row => row.role === 'architect').map(row => row.principal_id));
    sesDraft = new Map(next.components.map(component => [component.id,
      new Set(next.responsibilities.filter(row => row.role === 'component_se' && row.component_id === component.id).map(row => row.principal_id))]));
    ownerDraft = next.owner?.principal_id || '';
  };
  // Who may be named here: everyone the server lists, plus a holder who is no longer routable (kept until removed).
  const candidates = held => {
    const people = new Map(data.members.map(member => [member.principal_id, member.display_name]));
    for (const row of held) if (!people.has(row.principal_id)) people.set(row.principal_id, row.display_name);
    return [...people].map(([principal_id, display_name]) => ({ principal_id, display_name, held: held.find(row => row.principal_id === principal_id) || null }))
      .sort((left, right) => left.display_name.localeCompare(right.display_name, 'zh-CN') || left.principal_id.localeCompare(right.principal_id));
  };
  // A reader without config.write sees the same people, the same choices and the same badges, but nothing to click:
  // the page is a view of what the server holds, so no checkbox changes a draft.
  const personBox = (person, checked, onChange, editable) => {
    const box = document.createElement('input'); box.type = 'checkbox'; box.checked = checked;
    if (editable) box.addEventListener('change', () => onChange(box.checked));
    else box.disabled = true;
    const label = element('label', '', 'check');
    label.append(box, ' ' + person.display_name);
    if (person.held && !person.held.eligible) {
      label.append(' ', badge('不可路由', 'warning'), ' ', element('span', responsibilityReasonText[person.held.ineligible_reason] || person.held.ineligible_reason || '', 'muted'));
    }
    return label;
  };

  const put = async (path, body) => {
    status.textContent = ''; failure.textContent = ''; conflict.replaceChildren();
    try {
      const next = await api(`/api/repositories/${id}/responsibilities/${path}`, 'PUT', { revision: data.revision, ...body });
      if (!live()) return;
      adopt(next); render(); status.textContent = '已保存。';
    } catch (err) {
      if (!live()) return;
      // A conflict keeps the draft: the reader decides whether to re-read the latest configuration and save over it.
      if (err.status === 409 && err.code === 'responsibility_revision_conflict') {
        conflict.replaceChildren(
          element('p', '这份配置已经被别人修改过，你读到的版本已过期。你的草稿仍然保留在这里。'),
          button('重新读取最新配置（保留草稿）', () => load({ keepDrafts: true }), 'btn-secondary'),
          button('放弃草稿并重新读取', () => load(), 'btn-text'),
        );
        return;
      }
      failure.textContent = err.code === 'responsibility_invalid'
        ? `配置不合法：${responsibilityReasonText[err.detail?.reason] || err.detail?.reason || '请检查填写内容'}${err.field ? `（${err.field}）` : ''}`
        : err.status === 403 ? '当前账号没有这项配置的权限。' : '保存失败：' + readErrorText(err);
    }
  };
  const saveComponents = () => put('components', { components: componentsDraft.map(draft => ({
    ...(draft.id ? { id: draft.id } : {}), name: draft.name, description: draft.description,
    github_labels: responsibilityLines(draft.labels), path_prefixes: responsibilityLines(draft.prefixes),
  })) });
  const saveRoles = () => put('roles', {
    architects: [...architectsDraft],
    component_ses: data.components.map(component => ({ component_id: component.id, principal_ids: [...(sesDraft.get(component.id) || [])] })),
  });
  const saveOwner = () => {
    if (!ownerDraft) { failure.textContent = '请先选择要指定的人。'; return; }
    return put('owner', { principal_id: ownerDraft });
  };

  function render() {
    const editable = !!data.can_configure, held = data.responsibilities;
    // Components: the whole active set, replaced on save.
    componentsCard.replaceChildren(element('h3', '组件与匹配规则'),
      note('组件决定一条待办属于哪里：带下列 GitHub 标签，或改动落在下列路径前缀之下（按路径段匹配，不支持通配符和正则）。保存时整份替换：这里没有列出的组件会被归档，它的组件 SE 一并结束，历史保留。'),
      note(`配置版本：${data.revision}`));
    if (!componentsDraft.length) componentsCard.append(consoleState('还没有组件', '添加组件后，才能为它指定 SE。'));
    componentsDraft.forEach((draft, index) => {
      const row = element('article', '', 'responsibility-component');
      row.dataset.testid = 'responsibility-component';
      if (!editable) {
        row.append(element('h4', draft.name), note(draft.description || '（无说明）'), facts([['GitHub 标签', draft.labels || '—'], ['路径前缀', draft.prefixes || '—']]));
      } else {
        const name = input('name', draft.name); name.setAttribute('aria-label', '组件名称'); name.addEventListener('input', () => { draft.name = name.value; });
        const description = input('description', draft.description); description.setAttribute('aria-label', '组件说明'); description.addEventListener('input', () => { draft.description = description.value; });
        const labels = textarea('github_labels', draft.labels); labels.rows = 3; labels.setAttribute('aria-label', 'GitHub 标签，每行一个'); labels.addEventListener('input', () => { draft.labels = labels.value; });
        const prefixes = textarea('path_prefixes', draft.prefixes); prefixes.rows = 3; prefixes.setAttribute('aria-label', '路径前缀，每行一个'); prefixes.addEventListener('input', () => { draft.prefixes = prefixes.value; });
        row.append(field('组件名称', name), field('说明', description), field('GitHub 标签（每行一个）', labels), field('路径前缀（每行一个）', prefixes),
          button(draft.id ? '移除（保存后归档）' : '移除', () => { componentsDraft.splice(index, 1); render(); }, 'btn-text destructive'));
      }
      componentsCard.append(row);
    });
    if (editable) {
      componentsCard.append(button('添加组件', () => { componentsDraft.push({ id: null, name: '', description: '', labels: '', prefixes: '' }); render(); }, 'btn-secondary'),
        button('保存组件', saveComponents, 'btn-primary'));
    } else componentsCard.append(note('需要本项目的配置权限才能修改。'));

    // Architects and component SEs: who a decision goes to, in the order the routing follows.
    rolesCard.replaceChildren(element('h3', '架构师与组件 SE'),
      note('一条待办先找显式负责人，再找它唯一所属组件的 SE，然后是架构师，最后是 Owner；同一层的人共同处理。已经失去路由条件的人保留记录但不再被路由，可以在这里移除。'));
    if (!candidates(held.filter(row => row.role === 'architect')).length) rolesCard.append(note('本项目还没有可以指定的人（需要在本项目有 tasks.read）。'));
    const architectGroup = element('div', '', 'responsibility-role-group');
    architectGroup.append(element('h4', '架构师'));
    for (const person of candidates(held.filter(row => row.role === 'architect'))) {
      architectGroup.append(personBox(person, architectsDraft.has(person.principal_id), checked => {
        if (checked) architectsDraft.add(person.principal_id); else architectsDraft.delete(person.principal_id);
      }, editable));
    }
    rolesCard.append(architectGroup);
    for (const component of data.components) {
      const group = element('div', '', 'responsibility-role-group'), chosen = sesDraft.get(component.id) || new Set();
      group.append(element('h4', `组件 SE：${component.name}`));
      const people = candidates(held.filter(row => row.role === 'component_se' && row.component_id === component.id));
      if (!people.length) group.append(note('没有可以指定的人。'));
      for (const person of people) {
        group.append(personBox(person, chosen.has(person.principal_id), checked => {
          const set = sesDraft.get(component.id) || new Set();
          if (checked) set.add(person.principal_id); else set.delete(person.principal_id);
          sesDraft.set(component.id, set);
        }, editable));
      }
      rolesCard.append(group);
    }
    if (editable) rolesCard.append(button('保存架构师与组件 SE', saveRoles, 'btn-primary'));
    else rolesCard.append(note('需要本项目的配置权限才能修改。'));

    // The Owner: the last fallback, appointed first by a platform administrator and then handed over.
    ownerCard.replaceChildren(element('h3', '项目 Owner'),
      note('Owner 是所有路由都落空时的兜底人，必须在本项目同时有 tasks.read 和 release.manage。首个 Owner 只能由平台管理员指定，之后由现任 Owner 或平台管理员移交；不能清空。'));
    if (data.owner) {
      ownerCard.append(facts([['现任 Owner', data.owner.display_name], ['状态', data.owner.eligible ? '可路由' : `不可路由：${responsibilityReasonText[data.owner.ineligible_reason] || data.owner.ineligible_reason || ''}`]]));
    } else ownerCard.append(note('尚未指定 Owner。'));
    if (data.can_assign_owner) {
      const select = document.createElement('select'); select.setAttribute('aria-label', '选择新的 Owner');
      select.add(new Option('选择新的 Owner', ''));
      for (const member of data.members) select.add(new Option(member.display_name, member.principal_id));
      select.value = ownerDraft;
      select.addEventListener('change', () => { ownerDraft = select.value; });
      ownerCard.append(field('指定或移交给', select), button(data.owner ? '移交 Owner' : '指定 Owner', saveOwner, 'btn-primary'));
    } else ownerCard.append(note('只有平台管理员或现任 Owner 可以指定或移交。'));
  }

  const load = async ({ keepDrafts = false } = {}) => {
    const request = ++readVersion, isCurrent = () => live() && request === readVersion;
    let next;
    try { next = await api(`/api/repositories/${id}/responsibilities`); }
    catch (err) {
      if (isCurrent()) wrap.replaceChildren(consoleState('职责配置读取失败', err.status === 403 ? '需要本项目的 tasks.read 才能查看职责配置。' : readErrorText(err), { tone: 'error', retry: () => load() }));
      return;
    }
    if (!isCurrent()) return;
    if (keepDrafts && data) data = next; else adopt(next);
    status.textContent = ''; failure.textContent = ''; conflict.replaceChildren();
    wrap.replaceChildren(status, failure, conflict, componentsCard, rolesCard, ownerCard);
    render();
  };

  wrap.append(consoleState('正在读取职责配置', '正在读取组件、架构师、组件 SE 和 Owner。', { tone: 'loading' }));
  void load();
  return [wrap];
}
