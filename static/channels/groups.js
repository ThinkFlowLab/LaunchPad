const participationOptions = [['mentions', '仅回应 @'], ['questions', '回应 @、提问或求助的文字'], ['all', '读取每条新文字后判断是否发言']];
const bindingStates = { active: '生效中', paused: '已暂停', disabled: '已停用' };
// Pi is the default backend (#1255): a new group starts on it, and only another backend is shown as a badge or opens the
// advanced settings.
// Group binding permissions are split into three orthogonal dimensions (#1206): GitHub, project tasks, and platform capabilities.
// GitHub writes are one tier of the ladder (#1540); what each tier means for a group, which never opens PRs or writes branches.
const githubWriteOptions = [
  ['read', '只读', '读取范围内仓库的 Issue、PR、代码、Actions 和检查状态；不写 GitHub。'],
  ['comment', '可评论', '可以在 Issue 和 PR 上评论、发检视（含批准和要求修改）和行内评论。新建群默认是这一档。'],
  ['issue', '可提 Issue', '另外可以新建 Issue，改 Issue 和 PR 的标题、正文和开关，加删标签、指派负责人（assignees）、请求检视人，并重跑 Actions。'],
  ['develop', '可开 PR', '另外可以触发和取消 Actions 工作流（例如「跑一下 Nightly」）；派出的任务可以改代码、开 PR（需要「只读 + 可新增」以上的项目任务权限）。群里自己不开 PR、不写分支。'],
  ['merge', '可合并', '另外可以在维护人明确要求时，按项目的自动合并策略合并 PR。群从不直接提交文件或推送分支。'],
];
const githubLevelName = level => githubWriteOptions.find(([id]) => id === level)?.[1] || level;
const groupTaskOptions = [
  ['none', '不可访问', '无法查看、创建或管理项目任务。'],
  ['read', '只读', '查看范围内任务的列表、进展与详情。'],
  ['create', '只读 + 可新增', '查看范围内任务，经 Manager 派活，只能给本群创建的任务补充说明或取消；派出的任务只能带本群 GitHub 写入档位（按各仓库的项目权限上限封顶）已经覆盖的写入，档位不够的写入在创建时就被拒绝（本群 GitHub 写入和项目权限上限都要到「可开 PR」或更高才能派改代码开 PR 的任务）。'],
  ['write', '完全可读写', '查看和创建任务，还可暂停、重试、取消、补充说明或修改范围内任何任务的约定。'],
];
const groupQuickPresets = [
  { name: '只读问答', github: 'read', task: 'none', platform: { project_memory: 'read', project_configuration: 'none', schedules: 'none' } },
  { name: '只读诊断 + 可派活', github: 'read', task: 'create', platform: { project_memory: 'read', project_configuration: 'none', schedules: 'none' } },
  { name: '可提 Issue', github: 'issue', task: 'none', platform: { project_memory: 'read', project_configuration: 'none', schedules: 'none' } },
  { name: '可开 PR + 可派活', github: 'develop', task: 'create', platform: { project_memory: 'read', project_configuration: 'none', schedules: 'none' } },
];
function groupTaskScope(binding) {
  const option = groupTaskOptions.find(([id]) => id === binding.task_mode);
  if (option) return option[1] + ' · ' + option[2];
  const p = binding.permissions, legacy = p.project_tasks === 'custom', tasks = legacy ? p.legacy_project_tasks : p.project_tasks;
  const controls = legacy && p.legacy_delegation_controls === 'allow';
  const rights = [p.delegation === 'allow' && '新建任务', (controls || ['read', 'write'].includes(tasks)) && '查看任务',
    (controls || tasks === 'write') && '追加说明和取消', (controls || tasks === 'write' && !legacy) && '修改约定', tasks === 'write' && '暂停和重试'];
  return '保留旧权限 · ' + (rights.filter(Boolean).join('、') || '无法访问任务');
}
function groupTaskShort(binding) {
  const option = groupTaskOptions.find(([id]) => id === binding.task_mode);
  return option ? option[1] : groupTaskScope(binding);
}
const groupPermissionModeLabels = { none: '无权限', read: '只读', write: '读写', deny: '不允许', allow: '允许', custom: '保留旧权限' };
// Per-item controls for one permission group (GitHub items when custom, or platform capabilities directly visible).
function bindingGroupItemsEditor(permissions, items, group) {
  const wrap = element('div', '', 'role-permissions');
  for (const item of items.filter(item => item.group === group && item.id !== 'project_tasks')) {
    const choices = item.modes.map(mode => [mode, groupPermissionModeLabels[mode] || mode]);
    if (permissions[item.id] === 'custom') choices.unshift(['custom', groupPermissionModeLabels.custom]);
    const control = segmentedField(item.name, choices, { name: 'binding_item_' + item.id, value: permissions[item.id] ?? item.modes[0],
      onChange: value => { permissions[item.id] = value; } });
    const row = element('div', '', 'role-permission-row');
    row.append(control, note(item.detail));
    wrap.append(row);
  }
  return wrap;
}
// A refused save in words, naming the projects that do not fit the chosen model (#849, #1249).
function bindingSaveError(err) {
  const projects = (err.detail?.projects || []).join('、');
  if (err.code === 'channel_service_model_unavailable') return `所选模型没有授权给 ${projects || '范围内的部分项目'}。群助手只能用对范围内每个项目都可用的模型：请换一个模型，或请超级管理员把共享模型授权给这些项目。`;
  if (err.code === 'shared_model_required') return '绑定整个组织时只能选择部署共享模型，不能选择单个项目的专属模型。';
  return employeeError(readErrorText(err));
}
// The group's own write tier, the projects whose ceiling lowers it, and the resources it does not read (#1540). A group saved
// before the ladder that only creates tasks writes nothing itself: its tier only caps the tasks it creates.
function bindingGithubSummary(b, items) {
  const tier = b.github_write || 'read';
  const capped = (b.reachable_projects || []).filter(p => p.github_write && p.github_write !== tier).map(p => `${p.full_name} 按上限「${githubLevelName(p.github_write)}」`);
  const unread = items.filter(item => item.group === 'github' && ['none', 'deny'].includes(b.permissions[item.id])).map(item => item.name);
  return (b.github_write_tasks_only ? `写入「只读」；派出的任务按「${githubLevelName(tier)}」封顶` : `写入「${githubLevelName(tier)}」`)
    + (capped.length ? `（${capped.join('；')}）` : '') + (unread.length ? '；不读 ' + unread.join('、') : '');
}
function bindingPlatformSummary(b, items) {
  const open = items.filter(item => item.group === 'platform' && item.id !== 'project_tasks' && !['none', 'deny'].includes(b.permissions[item.id]))
    .map(item => `${item.name} ${groupPermissionModeLabels[b.permissions[item.id]] || b.permissions[item.id]}`);
  return open.length ? open.join('；') : '未开放额外平台能力';
}
function bindingStateBadgeClass(state) {
  if (state === 'active') return 'feishu-binding-badge feishu-binding-badge-success';
  if (state === 'paused') return 'feishu-binding-badge feishu-binding-badge-warning';
  return 'feishu-binding-badge feishu-binding-badge-muted';
}

// Standalone group binding configuration view (#/identity/feishu/groups/new or #/identity/feishu/groups/<chat-id>).
function buildGroupBindingEditor(data, { targetChatId = null, onClose = () => { location.hash = '#/identity/feishu'; } } = {}) {
  const section = element('section', '', 'side-card feishu-group-editor-card');
  section.id = 'feishu-group-editor';
  const form = element('form', '', 'project-form');

  const head = element('div', '', 'feishu-detail-head');
  const titleWrap = element('div', '', 'feishu-detail-title');
  const editorTitle = element('h2', '创建群绑定');
  titleWrap.append(editorTitle);
  head.append(titleWrap, channelLink('#/identity/feishu', '← 返回飞书绑定', 'button-link quiet'));
  section.append(head,
    note('第一个配置的维护人成为该群助手负责人（需已绑定个人飞书、在该群中，并对所选仓库或组织有配置权限）；之后负责人、所属组织管理员和超级管理员均可在此修改仓库范围、权限、模型与提示词。'));

  const available = targetChatId
    ? (() => {
      const bound = data.bindings.filter(b => b.chat_id === targetChatId).map(b => b.chat);
      return bound.length ? bound : data.chats.filter(c => c.id === targetChatId);
    })()
    : data.chats;
  const profiles = new Map(available.map(c => [c.id, c]));
  // Native select menus can be wider than the field. Keep group names readable on narrow screens.
  const shorten = (value, limit) => {
    const characters = [...value];
    return characters.length > limit ? characters.slice(0, limit - 1).join('') + '…' : value;
  };
  const shortName = c => shorten(c.display_name || c.chat_id || channelChatName(c), 16);
  const chatLabel = c => available.some(other => other.id !== c.id && shortName(other) === shortName(c))
    ? `${shorten(shortName(c), 10)} · ${(c.chat_id || c.id).slice(-8)}` : shortName(c);
  const chats = new Map([...profiles].map(([id, c]) => [id, chatLabel(c)]));
  const chat = channelSelect(form, '助手所在群', 'binding_chat', [...chats]);
  // A join-card link may arrive before history sync has a name for the group; the id still identifies it.
  const targetProfile = targetChatId ? profiles.get(targetChatId) : null;
  if (targetProfile && !targetProfile.display_name) form.append(note('这个群的名称还没有同步，不影响继续配置。'));
  const fullName = note(''); form.append(fullName);
  const showFullName = c => {
    fullName.textContent = c?.display_name || '';
    fullName.hidden = !c?.display_name || shortName(c) === c.display_name;
  };
  const updateOption = selected => {
    const option = [...chat.options].find(o => o.value === selected.id);
    if (option) option.textContent = chatLabel(selected);
    if (selected.id === chat.value) showFullName(selected);
  };
  const request = renderVersion;
  for (const selected of profiles.values()) if (!selected.display_name && selected.can_refresh_name && channelNameAutoRead(selected)) {
    void channelNameRequest('/api/channels/chats/' + encodeURIComponent(selected.id) + '/name').then(result => {
      channelNameFailures.delete(channelNameKey(selected));
      if (request === renderVersion) { Object.assign(selected, result); updateOption(selected); }
    }).catch(() => { channelNameFailures.add(channelNameKey(selected)); });
  }
  const profile = element('div'); form.append(profile);
  const showProfile = () => {
    const selected = profiles.get(chat.value); profile.replaceChildren();
    showFullName(selected);
    if (selected) profile.append(channelProfileDetails(selected, () => updateOption(selected)));
  };
  chat.addEventListener('change', showProfile);

  // Repository / Organization scope controls
  const outsideAppWarning = element('p', '', 'endpoint-warning');
  outsideAppWarning.dataset.testid = 'group-scope-outside-app-warning';
  outsideAppWarning.hidden = true;
  form.append(outsideAppWarning);
  const scope = element('fieldset', '', 'role-choices'); scope.append(element('legend', '仓库与组织权限范围'));
  const kind = name => { const control = document.createElement('input'); control.type = 'radio'; control.name = 'binding_scope'; control.value = name; return control; };
  const repositoriesKind = kind('repositories'), organizationKind = kind('organization');
  const repositoriesLabel = element('label', '', 'check'), organizationLabel = element('label', '', 'check');
  repositoriesLabel.append(repositoriesKind, ' 选择仓库（按仓库精细授权）');
  organizationLabel.append(organizationKind, ' 整个组织（覆盖该组织全部可配置仓库）');

  const repositoriesWrap = element('div', '', 'feishu-repo-picker');
  const repoFilter = data.projects.length > 5 ? input('binding_repo_filter', '', { type: 'search', placeholder: '输入仓库名称筛选…' }) : null;
  if (repoFilter) repoFilter.setAttribute('aria-label', '筛选可选择的仓库');
  const repoCounter = note('');
  const repositories = element('div', '', 'role-choices feishu-repo-grid'); repositories.setAttribute('aria-label', '可选择的仓库');
  const projectById = new Map(data.projects.map(p => [p.id, p]));
  const boxes = new Map(data.projects.map(p => {
    const wrap = checkbox('binding_repository:' + p.id, false, p.full_name);
    repositories.append(wrap); return [p.id, wrap.querySelector('input')];
  }));
  const projectOrganization = new Map(data.projects.map(p => [p.id, p.organization]));

  let updateModelOptions = () => {};
  let updateSshTargets = () => {};
  const updateRepoCounter = () => {
    const allowed = [...boxes.values()].filter(control => control.closest('label').dataset.orgHidden !== '1');
    const checked = allowed.filter(control => control.checked);
    repoCounter.textContent = allowed.length ? `已勾选 ${checked.length} / ${allowed.length} 个你有配置权限的仓库` : '当前群所属应用允许的组织下暂无可配置仓库';
    updateModelOptions();
    updateSshTargets();
  };
  const applyRepoVisibility = () => {
    const keyword = repoFilter ? repoFilter.value.trim().toLocaleLowerCase() : '';
    for (const [, control] of boxes) {
      const labelNode = control.closest('label');
      const orgHidden = labelNode.dataset.orgHidden === '1';
      const filterHidden = !!keyword && !labelNode.textContent.toLocaleLowerCase().includes(keyword);
      labelNode.hidden = orgHidden || filterHidden;
    }
    updateRepoCounter();
  };
  if (repoFilter) repoFilter.addEventListener('input', applyRepoVisibility);
  for (const [, control] of boxes) control.addEventListener('change', updateRepoCounter);

  const repoToolbar = element('div', '', 'actions');
  if (data.projects.length > 2) {
    repoToolbar.append(
      button('全选可见仓库', () => { for (const [, c] of boxes) if (!c.closest('label').hidden) c.checked = true; updateRepoCounter(); }, 'quiet'),
      button('清空勾选', () => { for (const [, c] of boxes) c.checked = false; updateRepoCounter(); }, 'quiet'),
    );
  }
  if (repoFilter) repositoriesWrap.append(repoFilter);
  if (repoToolbar.childElementCount) repositoriesWrap.append(repoToolbar);
  repositoriesWrap.append(repoCounter, repositories);

  const organization = document.createElement('select'); organization.setAttribute('aria-label', '组织');
  for (const o of data.organizations) organization.add(new Option(o.name, o.id));
  organizationKind.disabled = !data.organizations.length;
  const organizationField = field('组织', organization), orgScopeNote = note('');
  const updateOrgNote = () => {
    const orgId = organization.value, count = data.projects.filter(p => p.organization === orgId).length;
    orgScopeNote.textContent = orgId ? `当前按整个组织授权（覆盖你在该组织下可配置的 ${count} 个仓库）。如需仅开放部分仓库，请切换上方「选择仓库」逐个勾选。` : '';
    updateModelOptions();
    updateSshTargets();
  };
  organization.addEventListener('change', updateOrgNote);
  scope.append(repositoriesLabel, repositoriesWrap, organizationLabel, organizationField, orgScopeNote,
    ...(data.organizations.length ? [] : [note('你没有组织级配置权限，只能按单个仓库勾选。')]));
  form.append(scope);

  // Decoupled group permissions (#1206): quick presets fill the three orthogonal dimensions below without locking them together.
  const githubItems = data.permission_items.filter(item => item.group === 'github');
  const platformItems = data.permission_items.filter(item => item.group === 'platform' && item.id !== 'project_tasks');
  const defaultPermissions = () => ({ ...(data.default_permissions || {
    ...Object.fromEntries(githubItems.map(item => [item.id, 'read'])), github_write: 'comment', project_tasks: 'none', project_memory: 'read', project_configuration: 'none', schedules: 'none',
  }) });

  // GitHub (#1540): one write tier, and what the group reads per resource (all of them unless narrowed below).
  const githubFieldset = automationLadder({
    name: 'binding_github_write',
    legend: 'GitHub 权限',
    options: githubWriteLadderItems(githubWriteOptions),
    value: 'comment',
    className: 'feishu-level-choices',
    disabledTipText: '当前档位超出所选仓库权限上限，或「可开 PR」需要先开启「只读 + 可新增」以上项目任务权限。',
  });
  const githubControls = githubFieldset.controls, githubReadsFold = element('details', '', 'fold feishu-level-items'), githubEffective = note('');
  const githubReadsSummary = element('summary', '逐项设置 GitHub 读取'); githubReadsFold.append(githubReadsSummary);
  let githubReads = {}, platformEdited = {};
  const chosenGithubWrite = () => githubFieldset.value || 'comment';
  const renderGithubReads = source => {
    // A write saved before the ladder reads too; the editor shows and saves it as a read.
    githubReads = Object.fromEntries(githubItems.map(item => [item.id, ['none', 'deny'].includes(source?.[item.id]) ? 'none' : 'read']));
    githubReadsFold.replaceChildren(githubReadsSummary, bindingGroupItemsEditor(githubReads, data.permission_items, 'github'));
  };
  githubFieldset.append(githubEffective, githubReadsFold);

  const taskModes = automationLadder({
    name: 'binding_task_mode',
    legend: '项目任务权限',
    options: groupTaskLadderItems(groupTaskOptions),
    value: 'none',
    className: 'feishu-level-choices',
  });
  const selectedTaskMode = () => taskModes.value || 'none';
  const fillTaskMode = mode => {
    const options = [...groupTaskOptions];
    if (mode === 'custom') options.push(['custom', '保留旧权限', groupTaskScope(data.bindings.find(b => b.chat_id === chat.value))]);
    taskModes.setOptions(groupTaskLadderItems(options), mode);
  };
  // What the chosen tier means in the chosen repositories (#1540): each takes it only up to its own capability ceiling, so a
  // tier above every chosen ceiling cannot be chosen; develop means tasks that open PRs, so it needs a task mode that creates
  // tasks. A saved tier stays checked when it is disabled, and the note says why it does not take effect.
  const tierRank = id => githubWriteOptions.findIndex(([tier]) => tier === id);
  const presetButtons = [];
  const showGithubEffective = () => {
    const tier = chosenGithubWrite(), chosen = organizationKind.checked ? data.projects.filter(p => p.organization === organization.value)
      : data.projects.filter(p => boxes.get(p.id)?.checked);
    const highest = chosen.length ? chosen.reduce((top, p) => tierRank(p.capability_ceiling || 'merge') > tierRank(top) ? p.capability_ceiling || 'merge' : top, 'read') : 'merge';
    const creates = ['create', 'write'].includes(selectedTaskMode());
    const unavailable = id => tierRank(id) > tierRank(highest) || id === 'develop' && !creates;
    for (const [id, control] of githubControls) control.disabled = unavailable(id);
    githubFieldset.sync();
    for (const [preset, control] of presetButtons) control.disabled = tierRank(preset.github) > tierRank(highest);
    const capped = chosen.filter(p => p.capability_ceiling && tierRank(p.capability_ceiling) < tierRank(tier))
      .map(p => `${p.full_name} 按「${githubLevelName(p.capability_ceiling)}」`);
    const lines = [highest !== 'merge' ? `所选仓库的权限上限最高是「${githubLevelName(highest)}」，更高的档位不能选。` : '',
      capped.length ? `项目权限上限更低的仓库按上限生效：${capped.join('；')}。` : ''];
    const current = data.bindings.find(b => b.chat_id === chat.value);
    if (current?.github_write_tasks_only && tier !== 'read')
      lines.push(`这个群是升级前保存的「GitHub 只读、能派任务」：「${githubLevelName(current.github_write)}」是按它派出的任务推算的，群自己现在不写 GitHub。保存后群自己也会按所选档位写 GitHub；只想派任务就改选「只读」，但那样派出的任务不能开 PR。`);
    if (tier === 'develop' && !creates)
      lines.push('派出改代码、开 PR 的任务还需要项目任务权限「只读 + 可新增」以上；当前只放开了群里自己的写入。');
    if (creates && tier === 'read')
      lines.push('本群只读：派出的任务只能交报告或做诊断，不能带任何 GitHub 写入（要评论、提 Issue 或开 PR，请提高本群的 GitHub 写入档位）。');
    githubEffective.textContent = lines.filter(Boolean).join(' ');
    githubEffective.hidden = !githubEffective.textContent;
  };
  for (const [, control] of githubControls) control.addEventListener('change', showGithubEffective);
  taskModes.addEventListener('change', showGithubEffective);
  for (const control of [...boxes.values(), repositoriesKind, organizationKind, organization]) control.addEventListener('change', showGithubEffective);

  const platformFieldset = element('fieldset', '', 'role-permission-group');
  platformFieldset.append(element('legend', '平台能力'));
  const platformItemsWrap = element('div');
  const renderPlatformItems = source => {
    platformEdited = Object.fromEntries(platformItems.map(item => [item.id, source?.[item.id] ?? (item.id === 'project_memory' ? 'read' : 'none')]));
    platformItemsWrap.replaceChildren(bindingGroupItemsEditor(platformEdited, data.permission_items, 'platform'));
  };
  platformFieldset.append(platformItemsWrap,
    note('基础能力默认全部允许：使用虚拟电脑、使用任务浏览器（用于派发任务）以及在群里直接设置本群定时任务（例如每天早 8 点统计昨天的 PR 和 Issue）无需单独开关；「项目定时与通知」仅控制仓库的项目级定时任务和事件订阅，不影响本群定时任务。'));

  const presetBar = element('div', '', 'feishu-preset-bar');
  presetBar.append(element('span', '快捷填充：'));
  for (const preset of groupQuickPresets) {
    const presetButton = button(preset.name, () => {
      githubFieldset.value = preset.github;
      renderGithubReads(null);
      fillTaskMode(preset.task); showGithubEffective();
      renderPlatformItems(preset.platform);
    }, 'quiet');
    presetButtons.push([preset, presetButton]); presetBar.append(presetButton);
  }

  // Web search (#1533) and web page reading share one switch: on by default, a group can turn it off; each tool also needs
  // its service in this deployment.
  const webSearchFieldset = element('fieldset', '', 'role-choices');
  webSearchFieldset.dataset.testid = 'group-web-search-section';
  webSearchFieldset.append(element('legend', '联网搜索与网页读取'));
  const webSearchWrap = checkbox('binding_web_search', true, '允许本群聊助手联网搜索和读取网页');
  const webSearchToggle = webSearchWrap.querySelector('input');
  webSearchToggle.dataset.testid = 'group-web-search-toggle';
  webSearchFieldset.append(webSearchWrap,
    note('默认开启。助手通过平台自带的搜索服务查公开网页（得到标题、链接和摘要），通过平台自带的网页读取服务打开公开网页读正文，并在回答里注明来源。搜索词和网址会发到外部；助手不把群消息、私有仓库内容或内部名称写进去。内网和本机地址一律不读。关闭后本群助手不再提供这两个工具；助手电脑里的浏览器不受这个开关影响。'));
  const missingServices = [
    data.web_search_available === false ? '搜索服务（BOT_SEARXNG_URL）' : '',
    data.web_read_available === false ? '网页读取服务（BOT_CRAWL4AI_URL）' : '',
  ].filter(Boolean);
  if (missingServices.length) {
    const unavailableWarn = element('p', missingServices.length === 2
      ? '当前部署没有配置搜索服务和网页读取服务（BOT_SEARXNG_URL、BOT_CRAWL4AI_URL 为空），这个开关暂时不生效。'
      : `当前部署没有配置${missingServices[0]}，开启后只提供${data.web_search_available === false ? '网页读取' : '联网搜索'}。`, 'endpoint-warning');
    unavailableWarn.dataset.testid = 'group-web-search-unavailable';
    webSearchFieldset.append(unavailableWarn);
  }

  // Controlled SSH access (#1436): explicit opt-in switch (default off) + per-host allowlist filtered to the selected scope.
  const sshCatalog = Array.isArray(data.ssh_targets) ? data.ssh_targets : [];
  const selectedSshIds = new Set();
  let sshLocked = false;
  const sshFieldset = element('fieldset', '', 'role-choices feishu-ssh-fieldset');
  sshFieldset.dataset.testid = 'group-ssh-section';
  sshFieldset.append(element('legend', 'SSH 远程主机'));
  const sshToggleWrap = checkbox('binding_ssh_enabled', false, '允许本群聊助手在助手电脑中使用受控 SSH');
  const sshToggle = sshToggleWrap.querySelector('input');
  sshToggle.dataset.testid = 'group-ssh-toggle';
  const sshUnavailableWarn = element('p', '', 'endpoint-warning feishu-ssh-warning');
  sshUnavailableWarn.dataset.testid = 'group-ssh-unavailable-warning';
  sshUnavailableWarn.hidden = true;
  const sshPicker = element('div', '', 'feishu-ssh-picker');
  sshPicker.dataset.testid = 'group-ssh-picker';
  sshPicker.hidden = true;
  const sshCounter = note('');
  const sshToolbar = element('div', '', 'actions');
  const sshList = element('div', '', 'feishu-ssh-list');
  sshList.dataset.testid = 'group-ssh-targets';
  sshList.setAttribute('aria-label', '可勾选的 SSH 远程主机');
  const sshEmptyHint = note('');
  sshEmptyHint.hidden = true;
  sshPicker.append(sshCounter, sshToolbar, sshList, sshEmptyHint);
  sshFieldset.append(
    sshToggleWrap,
    note('默认关闭。开启后，仅允许助手按别名连接下方勾选的已验证密钥主机；私钥、真实地址、端口和跳板拓扑始终留在控制面。项目专属主机在助手电脑内自动添加「<owner>__<repo>--<别名>」前缀，全局主机保留原别名。'),
    sshUnavailableWarn,
    sshPicker,
  );

  form.append(presetBar, githubFieldset, taskModes, platformFieldset, webSearchFieldset, sshFieldset,
    element('p', '保存后，群内所有成员（包括没有平台账号的人和其他企业的外部成员）都按以上权限与 SSH 主机配置使用助手，不核对发言人。实际能做的还不超过你本人在这些仓库的当前权限、各项目的权限上限和 GitHub App 的安装权限。', 'endpoint-warning'));

  // Inline group assistant configuration (#1249): model (filtered to the selected scope) and prompt/responsibility. The
  // assistant runs only on Pi (#1337), so there is no backend to choose.
  const assistantFieldset = element('fieldset', '', 'feishu-assistant-fieldset');
  assistantFieldset.append(element('legend', '助手模型与提示词'));
  const modelList = Array.isArray(data.models) ? data.models : [];
  const modelById = new Map(modelList.map(m => [m.id, m]));
  for (const b of data.bindings || []) {
    if (b.model && !modelById.has(b.model.id)) {
      modelById.set(b.model.id, { ...b.model, all_projects: false, authorized_projects: [] });
    }
  }
  const modelSelect = document.createElement('select'); modelSelect.name = 'binding_model'; modelSelect.setAttribute('aria-label', '助手模型');
  const modelWarning = element('p', '', 'endpoint-warning feishu-model-warning'); modelWarning.hidden = true;
  const modelHint = note('');
  const modelCaption = m => `${modelChoiceName(m)}${m.project_id ? '（项目专属）' : '（共享）'}${m.key_configured ? '' : '（Key 已撤销）'}`;
  const selectedScopeProjects = () => {
    if (organizationKind.checked) return data.projects.filter(p => p.organization === organization.value);
    return [...boxes].filter(([, control]) => control.checked && control.closest('label').dataset.orgHidden !== '1')
      .map(([id]) => projectById.get(id)).filter(Boolean);
  };
  const inScopeSshTargets = () => {
    const scopeIds = new Set(selectedScopeProjects().map(p => p.id));
    if (!scopeIds.size) return [];
    return sshCatalog.filter(t => Array.isArray(t.project_ids) && t.project_ids.some(pid => scopeIds.has(pid)));
  };
  const updateSshSummary = visible => {
    const checkedVisible = visible.filter(t => selectedSshIds.has(t.id));
    sshCounter.textContent = `已勾选 ${checkedVisible.length} / ${visible.length} 台当前范围内的已验证 SSH 主机`;
    if (!checkedVisible.length) {
      sshEmptyHint.textContent = '已开启 SSH 总开关但尚未勾选主机；请至少勾选一台，否则群聊助手不会获得 SSH 连接权限。';
      sshEmptyHint.hidden = false;
    } else {
      sshEmptyHint.hidden = true;
    }
  };
  updateSshTargets = () => {
    const scopeProjects = selectedScopeProjects();
    const scopeIdSet = new Set(scopeProjects.map(p => p.id));
    const scopeNameById = new Map(scopeProjects.map(p => [p.id, p.full_name]));
    const visible = inScopeSshTargets();
    sshToggle.disabled = unavailable || sshLocked;
    sshPicker.hidden = !sshToggle.checked;
    sshToolbar.replaceChildren();
    sshList.replaceChildren();
    if (!sshToggle.checked) return;
    if (!visible.length) {
      sshCounter.textContent = scopeProjects.length
        ? '当前所选仓库范围内暂无已验证的 SSH 主机（请先在「系统设置 → 计算节点与 SSH」或对应项目的「运行环境 → SSH 主机」页签完成验证并绑定）。'
        : '请先在上方选择至少一个仓库或组织，再勾选该范围内可用的 SSH 主机。';
      sshEmptyHint.hidden = true;
      return;
    }
    const targetChecks = new Map();
    if (visible.length > 1) {
      const selectAllBtn = button('全选可用主机', () => {
        for (const t of visible) {
          selectedSshIds.add(t.id);
          const ctrl = targetChecks.get(t.id);
          if (ctrl) ctrl.checked = true;
        }
        updateSshSummary(visible);
      }, 'quiet');
      const clearAllBtn = button('清空勾选', () => {
        for (const t of visible) {
          selectedSshIds.delete(t.id);
          const ctrl = targetChecks.get(t.id);
          if (ctrl) ctrl.checked = false;
        }
        updateSshSummary(visible);
      }, 'quiet');
      selectAllBtn.disabled = unavailable || sshLocked;
      clearAllBtn.disabled = unavailable || sshLocked;
      sshToolbar.append(selectAllBtn, clearAllBtn);
    }
    for (const target of visible) {
      const row = element('label', '', 'check feishu-ssh-item');
      const ctrl = document.createElement('input');
      ctrl.type = 'checkbox';
      ctrl.name = 'binding_ssh_target:' + target.id;
      ctrl.value = target.id;
      ctrl.checked = selectedSshIds.has(target.id);
      ctrl.disabled = unavailable || sshLocked;
      ctrl.dataset.sshTargetId = target.id;
      ctrl.dataset.sshAlias = target.effective_alias;
      ctrl.addEventListener('change', () => {
        if (ctrl.checked) selectedSshIds.add(target.id);
        else selectedSshIds.delete(target.id);
        updateSshSummary(visible);
      });
      targetChecks.set(target.id, ctrl);
      const body = element('span', '', 'feishu-ssh-item-body');
      const head = element('span', '', 'feishu-ssh-item-head');
      head.append(
        element('code', target.effective_alias, 'feishu-ssh-alias'),
        element('span', target.scope === 'global' ? '全局主机' : '项目专属', 'feishu-binding-badge ' + (target.scope === 'global' ? 'feishu-binding-badge-info' : 'feishu-binding-badge-muted')),
      );
      if (target.has_jump) head.append(element('span', '经跳板机', 'feishu-binding-badge feishu-binding-badge-warning'));
      const coveringNames = (target.project_ids || []).filter(pid => scopeIdSet.has(pid)).map(pid => scopeNameById.get(pid) || pid);
      const metaText = target.scope === 'project'
        ? `所属项目：${target.owner_project_name || coveringNames[0] || ''}（原别名 ${target.alias}）`
        : `范围内已绑定项目：${coveringNames.join('、')}`;
      body.append(head, element('span', metaText, 'feishu-ssh-item-meta'));
      row.append(ctrl, body);
      sshList.append(row);
    }
    updateSshSummary(visible);
  };
  sshToggle.addEventListener('change', updateSshTargets);
  const modelServesProject = (m, projectId) => m.project_id !== null
    ? m.project_id === projectId
    : m.all_projects || (Array.isArray(m.authorized_projects) && m.authorized_projects.includes(projectId));
  const modelGapsForScope = m => {
    if (organizationKind.checked && m.project_id !== null) return ['整个组织只能使用部署共享模型'];
    const scopeProjects = selectedScopeProjects();
    if (organizationKind.checked && !m.all_projects && !scopeProjects.length) return ['当前组织尚未启用项目，仅开放对全部项目可用的共享模型'];
    return scopeProjects.filter(p => !modelServesProject(m, p.id)).map(p => p.full_name);
  };
  let preferredModelId = '';
  const updateModelFeedback = () => {
    const selected = modelById.get(modelSelect.value);
    if (!selected) {
      modelWarning.textContent = ''; modelWarning.hidden = true;
      modelHint.textContent = modelList.length
        ? '未选择模型时，群内消息会提示先为本群选择模型，不会改用其他模型。'
        : '当前范围还没有可用模型，请先在项目「模型」页或全局「模型」页配置。';
      return;
    }
    const gaps = modelGapsForScope(selected);
    if (gaps.length) {
      modelWarning.textContent = organizationKind.checked && selected.project_id !== null
        ? '所选模型是单个项目的专属模型，绑定整个组织时只能选择部署共享模型。请更换模型或改按单个仓库勾选。'
        : organizationKind.checked && !selected.all_projects && !selectedScopeProjects().length
          ? '所选共享模型仅授权了部分项目，当前组织尚未启用项目，不能绑定。请改选对全部项目可用的共享模型。'
          : `所选模型尚未覆盖当前范围内的：${gaps.join('、')}。请更换对全部范围都可用的模型，或调整所选仓库。`;
      modelWarning.hidden = false;
    } else if (!selected.key_configured) {
      modelWarning.textContent = '所选模型的 API Key 已撤销，保存后本群无法回答，请更换模型或先补回 Key。';
      modelWarning.hidden = false;
    } else {
      modelWarning.textContent = ''; modelWarning.hidden = true;
    }
    modelHint.textContent = selected.project_id
      ? '项目专属模型仅可用于范围只包含该项目的群，用量同时计入该项目成本。'
      : '部署共享模型可用于所有已获授权的仓库；单仓库群同时计入该项目成本。';
  };
  updateModelOptions = ({ autoSelectDefault = false } = {}) => {
    const previous = preferredModelId || modelSelect.value;
    const eligible = modelList.filter(m => modelGapsForScope(m).length === 0);
    modelSelect.replaceChildren();
    const noneOption = element('option', '暂不选择模型'); noneOption.value = ''; modelSelect.append(noneOption);
    for (const m of eligible) {
      const opt = element('option', modelCaption(m)); opt.value = m.id; modelSelect.append(opt);
    }
    if (previous && !eligible.some(m => m.id === previous)) {
      const stale = modelById.get(previous);
      if (stale) {
        const opt = element('option', modelCaption(stale) + '（未覆盖当前全部范围）'); opt.value = stale.id; modelSelect.append(opt);
      }
    }
    if (previous && [...modelSelect.options].some(o => o.value === previous)) {
      modelSelect.value = previous;
    } else if (autoSelectDefault && data.default_model_id && eligible.some(m => m.id === data.default_model_id)) {
      modelSelect.value = data.default_model_id;
    } else {
      modelSelect.value = '';
    }
    preferredModelId = modelSelect.value;
    updateModelFeedback();
  };
  modelSelect.addEventListener('change', () => { preferredModelId = modelSelect.value; updateModelFeedback(); });

  const promptInput = textarea('binding_prompt', '', {
    maxLength: 35000,
    rows: 4,
    placeholder: '选填：补充本群助手的职责、回答风格或协作要求（附加在内置安全提示之后，不能扩大工具或权限）',
  });
  promptInput.setAttribute('aria-label', '提示词与职责说明');
  const computerWarning = harnessComputerWarning();

  const assistantPresetBar = element('div', '', 'feishu-preset-bar');
  const copySourceSelect = document.createElement('select'); copySourceSelect.setAttribute('aria-label', '选择要复制配置的已有群');
  const copyBtn = button('复制模型与提示词', () => {
    const source = data.bindings.find(b => b.chat_id === copySourceSelect.value);
    if (!source) return;
    promptInput.value = source.prompt || '';
    preferredModelId = source.model_id || '';
    updateModelOptions();
  }, 'quiet');
  const copyRow = element('div', '', 'feishu-copy-row');
  copyRow.append(copySourceSelect, copyBtn);
  const refreshCopySources = () => {
    const others = data.bindings.filter(b => b.chat_id !== chat.value && (b.model_id || b.prompt));
    copySourceSelect.replaceChildren();
    for (const b of others) copySourceSelect.add(new Option(`${channelChatName(b.chat)}${b.model ? ' · ' + modelChoiceName(b.model) : ''}`, b.chat_id));
    copyRow.hidden = !others.length;
  };
  assistantPresetBar.append(
    element('span', '快捷填充：'),
    button('填入默认问答提示', () => { promptInput.value = data.default_prompt || ''; }, 'quiet'),
    copyRow,
  );
  const skillCatalog = Array.isArray(data.skills) ? data.skills : [];
  const defaultGroupSkills = Array.isArray(data.default_skill_ids) ? data.default_skill_ids : [];
  let skillsFollowDefault = true;
  const skillChecks = new Map();
  const skillsFieldset = element('fieldset', '', 'role-choices group-skills');
  skillsFieldset.dataset.testid = 'group-skills';
  skillsFieldset.append(element('legend', '群聊助手技能'));
  const skillsNote = note('');
  for (const skill of skillCatalog) {
    const labelText = `${skill.name}（${skill.id}）`;
    const wrap = checkbox('binding_skill:' + skill.id, false, labelText);
    const ctrl = wrap.querySelector('input');
    ctrl.dataset.skillId = skill.id;
    ctrl.addEventListener('change', () => {
      skillsFollowDefault = false;
      skillsNote.textContent = '已自定义本群技能，保存后生效。';
    });
    skillChecks.set(skill.id, ctrl);
    skillsFieldset.append(wrap);
    if (skill.description) skillsFieldset.append(note(skill.description));
  }
  if (skillCatalog.length) {
    const resetGroupSkills = button('恢复默认技能', () => {
      skillsFollowDefault = true;
      for (const [sid, ctrl] of skillChecks) ctrl.checked = defaultGroupSkills.includes(sid);
      skillsNote.textContent = '已恢复默认群聊技能，保存后跟随内置默认。';
    }, 'quiet');
    resetGroupSkills.dataset.testid = 'reset-group-skills';
    skillsFieldset.append(skillsNote, resetGroupSkills);
  }

  assistantFieldset.append(field('助手模型', modelSelect), modelWarning, modelHint, assistantPresetBar, field('提示词与职责说明', promptInput),
    ...(skillCatalog.length ? [skillsFieldset] : []),
    // Every turn needs an assistant computer, so a group set up with the defaults still learns that its turns would fail.
    computerWarning);
  form.append(assistantFieldset);

  const participation = automationLadder({
    name: 'binding_participation',
    legend: '助手发言范围',
    options: participationLadderItems(),
    value: 'mentions',
    className: 'feishu-level-choices',
  });
  form.append(participation);
  form.append(note('注意：群内所有成员都能看到助手读取的所选仓库内容（包括私有仓库），由配置人负责控制范围。所有获准消息都会存入本地；扩大发言范围会增加模型用量（单仓库群同时计入该项目成本）。'));
  const status = element('p', '', 'view-error'); status.setAttribute('role', 'alert');
  const ownership = note(''); ownership.setAttribute('role', 'status');
  const save = element('button', '保存群聊助手'); save.type = 'submit';
  const submitActions = element('div', '', 'actions');
  submitActions.append(save, button('取消', onClose, 'quiet'));
  form.append(ownership, status, submitActions);

  const memoryWrap = element('div', '', 'mc-group-extra');
  const renderGroupMemoryExtras = current => {
    memoryWrap.replaceChildren();
    if (!current || typeof renderConsolidationSection !== 'function' || typeof renderAssistantMemoryBrowser !== 'function') return;
    const browser = renderAssistantMemoryBrowser({
      apiBase: '/api/channels/chats/' + current.chat_id + '/memory-files',
      title: '群聊助手私有记忆（~/memory/）',
      headingLevel: 'h3',
      description: '浏览、编辑或删除该群聊助手的长期私有记忆文件；写入内容会自动脱敏已知密钥与凭据。',
    });
    const consolidation = renderConsolidationSection({
      apiBase: '/api/channels/chats/' + current.chat_id + '/memory-consolidation',
      title: '本群夜间自动记忆整理',
      headingLevel: 'h3',
      description: '夜间窗口内使用 Pi 后端整理本群本地消息账本、摘要、成员缓存、自管任务与授权项目上下文，并沉淀到本群 ~/memory/。',
      onRunCompleted: () => browser._reloadMemoryBrowser?.(),
    });
    memoryWrap.append(consolidation, browser);
  };
  let expected = 0;
  const unavailable = !chats.size || !data.projects.length && !data.organizations.length;
  const showScope = () => {
    repositoriesWrap.hidden = !repositoriesKind.checked;
    organizationField.hidden = !organizationKind.checked;
    orgScopeNote.hidden = !organizationKind.checked;
    updateOrgNote();
    updateModelOptions();
    updateSshTargets();
  };
  const fill = () => {
    // A browser's select starts on its first option; the fallback keeps the same view when a test DOM has no value.
    const selectedId = chat.value || chats.keys().next().value;
    const current = data.bindings.find(b => b.chat_id === selectedId), selected = profiles.get(selectedId);
    const allowedOrgs = Array.isArray(selected?.organizations) && selected.organizations.length
      ? selected.organizations
      : (selected?.organization ? [selected.organization] : []);
    const isOrgRestricted = allowedOrgs.length > 0;
    expected = current?.revision || 0;
    editorTitle.textContent = current ? `配置群聊助手 · ${channelChatName(current.chat)}`
      : selected?.display_name ? `创建群绑定 · ${selected.display_name}` : '创建群绑定';
    if (current?.outside_application?.length) {
      outsideAppWarning.textContent = `注意：本群原绑定的 ${current.outside_application.join('、')} 已超出当前飞书应用允许的组织范围${selected?.organization_name ? `（${selected.organization_name}）` : ''}，已实时阻断/暂停。请在下方调整仓库或组织范围后重新保存。`;
      outsideAppWarning.hidden = false;
    } else {
      outsideAppWarning.textContent = '';
      outsideAppWarning.hidden = true;
    }
    for (const [id, control] of boxes) {
      const hidden = isOrgRestricted && !allowedOrgs.includes(projectOrganization.get(id));
      control.closest('label').dataset.orgHidden = hidden ? '1' : '0';
      if (hidden) control.checked = false;
    }
    for (const option of organization.options) option.disabled = isOrgRestricted && !allowedOrgs.includes(option.value);
    const firstAllowedOrg = [...organization.options].find(o => !o.disabled);
    if (isOrgRestricted && firstAllowedOrg && !allowedOrgs.includes(organization.value)) organization.value = firstAllowedOrg.value;
    organizationKind.disabled = !data.organizations.some(o => !isOrgRestricted || allowedOrgs.includes(o.id));
    const locked = !!current && !current.can_manage;
    sshLocked = locked;
    ownership.textContent = locked ? `这个群的助手由 ${current.owner || '原负责人'} 负责；只有负责人、所属组织的管理员和超级管理员可以修改。` : current?.owner ? '负责人：' + current.owner : '';
    save.disabled = unavailable || locked;
    const initial = current?.permissions ? { ...current.permissions } : defaultPermissions();
    const ghWrite = current?.github_write || initial.github_write || 'comment';
    githubFieldset.value = ghWrite;
    renderGithubReads(initial);
    fillTaskMode(current?.task_mode || 'none'); showGithubEffective();
    renderPlatformItems(initial);
    webSearchToggle.checked = current?.web_search !== false;
    sshToggle.checked = Boolean(current?.ssh_enabled);
    selectedSshIds.clear();
    for (const targetId of current?.ssh_target_ids || []) selectedSshIds.add(targetId);
    if (current?.ssh_unavailable_count > 0) {
      sshUnavailableWarn.textContent = `此群原本勾选的 ${current.ssh_unavailable_count} 台 SSH 主机已不可用（可能已删除、取消验证、解绑或项目已暂停），本次保存将自动移除这些失效勾选。`;
      sshUnavailableWarn.hidden = false;
    } else {
      sshUnavailableWarn.textContent = '';
      sshUnavailableWarn.hidden = true;
    }
    participation.value = current?.participation || 'mentions';
    promptInput.value = current ? (current.prompt || '') : '';
    preferredModelId = current ? (current.model_id || '') : '';
    skillsFollowDefault = !current || current.skill_ids === null || current.skill_ids === undefined;
    const activeGroupSkills = current?.effective_skill_ids ?? defaultGroupSkills;
    for (const [sid, ctrl] of skillChecks) ctrl.checked = activeGroupSkills.includes(sid);
    skillsNote.textContent = skillsFollowDefault
      ? '当前跟随默认群聊技能；调整勾选后保存为本群自定义。'
      : '当前使用本群自定义技能配置。';
    const org = current?.enabled && current.scope.organization;
    const orgStillAllowed = !!org && (!isOrgRestricted || allowedOrgs.includes(org.id));
    organizationKind.checked = orgStillAllowed && !organizationKind.disabled; repositoriesKind.checked = !organizationKind.checked;
    if (orgStillAllowed) organization.value = org.id;
    for (const [id, control] of boxes) {
      const hidden = control.closest('label').dataset.orgHidden === '1';
      control.checked = !hidden && !!current?.enabled && current.scope.repositories.some(r => r.id === id);
    }
    refreshCopySources();
    showProfile(); applyRepoVisibility(); showScope();
    updateModelOptions({ autoSelectDefault: !current });
    renderGroupMemoryExtras(current);
  };
  for (const control of [repositoriesKind, organizationKind]) control.addEventListener('change', showScope);
  chat.addEventListener('change', fill);
  save.disabled = unavailable;
  form.addEventListener('submit', async event => {
    event.preventDefault(); save.disabled = true; status.textContent = '正在核验你的飞书绑定、群成员身份和所选范围的配置权限…';
    const selected = organizationKind.checked ? { kind: 'organization', organization: organization.value } : { kind: 'repositories', repositories: [...boxes].filter(([, control]) => control.checked).map(([id]) => id) };
    try {
      const taskMode = selectedTaskMode();
      const permissions = { ...githubReads, github_write: chosenGithubWrite(), ...platformEdited };
      if (taskMode !== 'custom') permissions.project_tasks = taskMode;
      const selectedSkills = skillsFollowDefault
        ? null
        : [...skillChecks].filter(([, ctrl]) => ctrl.checked).map(([sid]) => sid);
      const visibleSshIds = new Set(inScopeSshTargets().map(t => t.id));
      const sshTargetIds = [...selectedSshIds].filter(id => visibleSshIds.has(id));
      await api('/api/channels/chats/' + chat.value + '/service-binding', 'PUT', {
        scope: selected,
        participation: participation.value,
        permissions,
        model_id: modelSelect.value || null,
        prompt: promptInput.value,
        ...(skillCatalog.length ? { skill_ids: selectedSkills } : {}),
        ssh_enabled: sshToggle.checked,
        ssh_target_ids: sshTargetIds,
        web_search: webSearchToggle.checked,
        enabled: true,
        expected_revision: expected,
      });
      history.replaceState(null, '', '#/identity/feishu');
      await start();
    } catch (err) { status.textContent = bindingSaveError(err); save.disabled = false; }
  });

  if (!data.projects.length && !data.organizations.length) section.append(note('当前没有可配置的仓库。个人绑定不会增加项目权限。'));
  section.append(form, memoryWrap);

  if (chats.size) fill();
  else { updateModelOptions({ autoSelectDefault: true }); updateSshTargets(); }

  return section;
}

// Scannable group bindings list for #/identity/feishu (active/paused first, disabled folded).
function buildGroupBindingsList(data) {
  const root = element('div');
  const activeOrPaused = data.bindings.filter(b => b.state !== 'disabled');
  const disabledBindings = data.bindings.filter(b => b.state === 'disabled');

  const buildRow = b => {
    const row = element('article', '', 'feishu-binding-row channel-binding');
    const scopeText = b.scope.organization ? '整个组织 ' + b.scope.organization.name : b.scope.repositories.map(r => r.full_name).join('、');
    const isSuperAdmin = typeof isSuperAdminUser === 'function' ? isSuperAdminUser() : (typeof me === 'object' && me?.role === 'super_admin');
    const conversationBase = Object.hasOwn(b, 'conversation_url')
      ? b.conversation_url
      : (isSuperAdmin ? '#/settings/feishu/conversations/' + b.chat_id : (b.can_view !== false ? '#/conversations/' + b.chat_id : null));
    const canViewChat = Boolean(conversationBase);
    row.setAttribute('aria-label', '群聊助手绑定');
    if (canViewChat) {
      row.classList.add('feishu-binding-clickable');
      makeFeishuRowClickable(row, () => conversationBase);
    }

    const mainRow = element('div', '', 'feishu-row-main'), info = element('div', '', 'feishu-row-info'), actions = element('div', '', 'actions feishu-row-actions');
    const titleWrap = element('div', '', 'feishu-row-title'), groupName = element('strong', channelChatName(b.chat));
    const stateBadge = element('span', bindingStates[b.state] || b.state, bindingStateBadgeClass(b.state));
    const modelLabel = b.model ? `${modelChoiceName(b.model)}${b.model.key_configured ? '' : '（Key 已撤销）'}` : '未配置模型';
    const modelBadge = element('span', modelLabel, b.model?.key_configured ? 'feishu-binding-badge' : 'feishu-binding-badge feishu-binding-badge-warning');
    titleWrap.append(groupName, stateBadge, modelBadge);
    if (b.ssh_enabled) {
      const sshCount = Array.isArray(b.ssh_targets) ? b.ssh_targets.length : 0;
      titleWrap.append(element('span', `SSH ${sshCount} 台`, sshCount ? 'feishu-binding-badge feishu-binding-badge-info' : 'feishu-binding-badge feishu-binding-badge-warning'));
    }

    const participationLabel = participationOptions.find(([id]) => id === b.participation)?.[1] || b.participation;
    const webSearchText = data.web_search_available === false && data.web_read_available === false ? '未部署' : b.web_search === false ? '关闭' : '开启';
    const permSummary = `GitHub ${bindingGithubSummary(b, data.permission_items)} · 项目任务 ${groupTaskShort(b)} · 平台 ${bindingPlatformSummary(b, data.permission_items)} · 联网搜索与网页读取 ${webSearchText}`;
    const sshSummary = b.ssh_enabled
      ? (b.ssh_targets?.length
        ? `已开启（${b.ssh_targets.slice(0, 4).map(t => t.effective_alias).join('、')}${b.ssh_targets.length > 4 ? ` 等 ${b.ssh_targets.length} 台` : ''}）${b.ssh_unavailable_count ? ` · ${b.ssh_unavailable_count} 台已失效` : ''}`
        : `已开启（当前无可用主机${b.ssh_unavailable_count ? `，${b.ssh_unavailable_count} 台已失效` : ''}）`)
      : '';
    const ownerLine = `发言范围：${participationLabel} · 负责人：${b.owner || '账户已删除'}${b.configured_by && b.configured_by !== b.owner ? '（最近修改：' + b.configured_by + '）' : ''}`;
    const promptPreview = b.prompt ? (b.prompt.length > 80 ? b.prompt.slice(0, 80) + '…' : b.prompt) : '';
    const profileDetails = element('details', '', 'feishu-chat-profile-fold');
    profileDetails.append(element('summary', '群与应用信息'), channelProfileDetails(b.chat, () => { groupName.textContent = channelChatName(b.chat); }));

    const outsideApp = Array.isArray(b.outside_application) ? b.outside_application : [];
    const grantorPaused = (b.paused || []).filter(name => !outsideApp.includes(name));
    info.append(
      titleWrap,
      note('项目范围：' + scopeText + (b.scope.organization && b.enabled ? `（可达 ${b.reachable.length} 个仓库）` : '')),
      note('权限：' + permSummary),
      ...(sshSummary ? [note('SSH 远程主机：' + sshSummary)] : []),
      ...(promptPreview ? [note('提示词：' + promptPreview)] : []),
      ...(b.usage?.requests && typeof serviceUsageText === 'function' ? [note('累计用量：' + serviceUsageText(b.usage))] : []),
      note(ownerLine),
      profileDetails,
      ...(outsideApp.length ? [element('p', '超出飞书应用允许组织范围（已阻断/暂停，请点击「配置群聊助手」调整范围）：' + outsideApp.join('、'), 'feishu-binding-warning')] : []),
      ...(grantorPaused.length ? [note('暂停的仓库（配置人权限已变化）：' + grantorPaused.join('、'))] : []),
      ...(b.model_gaps?.length ? [note('所选模型没有授权给：' + b.model_gaps.join('、') + '。本群暂停回答，请点击「配置群聊助手」换一个对范围内每个项目都可用的模型或调整范围。')] : []),
      ...(b.migrated ? [note('由旧群员工自动迁移。')] : []),
      ...(b.error ? [note(employeeError(b.error))] : []),
      ...(!canViewChat ? [note(b.can_view === false ? '需要该群负责人或拥有全部绑定范围的配置权限才能查看聊天记录。' : '当前账号未绑定该群所属应用的飞书身份或不在群内，暂无法在日常入口打开会话记录（仍可在此管理群配置）。')] : []),
    );

    const transferDrawer = element('div', '', 'feishu-row-drawer'); transferDrawer.hidden = true;

    if (canViewChat) actions.append(channelLink(conversationBase, '查看聊天记录', 'button-link quiet'));
    if (b.can_manage) actions.append(channelLink('#/identity/feishu/groups/' + b.chat_id, b.enabled ? '配置群聊助手' : '重新启用并配置', 'button-link quiet'));
    if (b.enabled && b.can_manage && conversationBase) {
      actions.append(
        channelLink(`${conversationBase}?section=schedules`, '定时任务', 'button-link quiet'),
        channelLink(`${conversationBase}?section=subscriptions`, '事件订阅', 'button-link quiet'),
      );
    }
    if (b.can_transfer) {
      transferDrawer.append(channelOwnerTransfer(b));
      actions.append(button('转交负责人', () => { transferDrawer.hidden = !transferDrawer.hidden; }, 'quiet'));
    }
    if (b.enabled && b.can_manage) {
      actions.append(button('停用群聊助手', async () => {
        const confirmed = await askConfirm({
          title: '停用群聊助手',
          body: [`停用「${channelChatName(b.chat)}」的群聊助手后，本群将不再响应机器人消息，本群定时任务与事件订阅也会暂停；已保存的历史记录保留，随时可重新启用。`],
          action: '确认停用',
          danger: true,
          run: () => api('/api/channels/chats/' + b.chat_id + '/service-binding', 'PUT', { enabled: false, expected_revision: b.revision }),
        });
        if (confirmed) await start();
      }, 'quiet destructive'));
    }

    mainRow.append(info, actions);
    row.append(mainRow, transferDrawer);
    return row;
  };

  const list = element('div', '', 'feishu-binding-list');
  list.setAttribute('aria-label', '飞书群绑定列表');
  if (!activeOrPaused.length) {
    list.append(element('p', disabledBindings.length
      ? '当前没有生效中的飞书群绑定，可在下方展开已停用记录重新启用，或点击「创建群绑定」。'
      : '当前尚无已绑定的飞书群。点击「创建群绑定」可为机器人所在群配置仓库范围、权限、模型与提示词。', 'muted'));
  }
  for (const b of activeOrPaused) list.append(buildRow(b));
  root.append(list);

  if (disabledBindings.length) {
    const disabledFold = element('details', '', 'fold feishu-history-fold');
    disabledFold.open = activeOrPaused.length === 0;
    disabledFold.append(element('summary', `已停用的群绑定（${disabledBindings.length}）`));
    const disabledList = element('div', '', 'feishu-binding-list');
    for (const b of disabledBindings) disabledList.append(buildRow(b));
    disabledFold.append(disabledList);
    root.append(disabledFold);
  }

  const legacy = data.legacy_employees.filter(g => g.enabled);
  if (legacy.length) {
    const old = element('div', '', 'feishu-binding-list'); old.append(element('h3', '旧群员工'), note('旧群员工已不再接收群消息，只用于继续核验升级前已创建的任务。确认这些任务不再需要后可以停用。'));
    for (const g of legacy) {
      const row = element('article', '', 'feishu-binding-row channel-binding');
      row.append(element('strong', `仍有效 · ${g.full_name} · ${g.role_id}`), note(`未结束的任务：${g.open_tasks} 个`), button('停用旧群员工授权', async () => {
        try { await api('/api/channels/chats/' + g.chat_id + '/employee', 'PUT', { project_id: g.project_id, enabled: false, expected_revision: g.revision }); await start(); }
        catch (err) { error(err); }
      }, 'quiet'));
      old.append(row);
    }
    root.append(old);
  }

  return root;
}
