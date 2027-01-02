function aiTaskButton(id, label = '查看详情') {
  const open = button(label, () => openTask(id).catch(error));
  open.dataset.attentionTask = id;
  return open;
}

function aiStatus(label, tone = '') {
  return element('span', label, 'ai-status' + (tone ? ' is-' + tone : ''));
}

function aiResult(status) {
  const [label, tone] = states[status] || [status, ''];
  const tag = aiStatus(label, tone);
  tag.title = status;
  return tag;
}

function aiAvatar(key, name) {
  const icon = element('span', Array.from(name || key)[0]?.toUpperCase() || '', 'ai-avatar');
  icon.dataset.bot = key || '';
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

function aiCaption(main, sub) {
  const box = element('span', '', 'ai-caption');
  box.append(element('strong', main));
  if (sub) box.append(element('small', sub));
  return box;
}

function aiFilters(label, options, current, params) {
  const nav = element('nav', '', 'ai-tabs');
  nav.setAttribute('aria-label', label);
  const base = new URLSearchParams(params);
  base.delete('offset');
  for (const [key, name, count] of options) {
    const query = new URLSearchParams(base);
    if (key === 'all') query.delete('group'); else query.set('group', key);
    const link = element('a', name + ' ');
    link.href = location.hash.split('?')[0] + (query.size ? '?' + query : '');
    link.append(element('span', String(count)));
    if (key === current) link.setAttribute('aria-current', 'page');
    nav.append(link);
  }
  return nav;
}

// The selection belongs to the current view. Mount only one detail pane at a time.
function aiSplit(label, items, selected, renderRow, renderDetail, onSelect, { onBeforeSelect = null } = {}) {
  const split = element('div', '', 'ai-split');
  const list = element('div', '', 'ai-choices');
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', label);
  const pane = element('div', '', 'ai-pane');
  const select = (index, clicked) => {
    const item = items[index];
    for (const row of list.children) row.setAttribute('aria-pressed', String(row === list.children[index]));
    pane.replaceChildren(renderDetail(item));
    if (clicked) onSelect(item);
  };
  items.forEach((item, index) => {
    const row = button('', async () => {
      if (onBeforeSelect && !(await onBeforeSelect(item))) return;
      select(index, true);
    }, 'quiet ai-choice');
    renderRow(row, item);
    list.append(row);
  });
  split.append(list, pane);
  select(Math.max(0, items.indexOf(selected)), false);
  return split;
}

const roleDutyLabels = {
  controller: '主控编排',
  writer: '代码与修改',
  observer: '只读检视',
  evaluator: '独立验收',
};

function aiRoleSkillHasSlugConflict(draftRole, skillLibrary) {
  const byId = new Map((skillLibrary?.skills || []).map(skill => [skill.id, skill]));
  const seen = new Map();
  for (const ref of roleSkillRefs(draftRole)) {
    const slug = skillIdToSlug(ref.skill_id, byId);
    const prior = seen.get(slug);
    if (prior && (prior.skill_id !== ref.skill_id || Number(prior.version) !== Number(ref.version))) return slug;
    if (!prior) seen.set(slug, ref);
  }
  return null;
}

function aiRoleSkillsSection(id, role, board, skillEditor) {
  const sec = element('section', '', 'ai-role-skills');
  sec.dataset.testid = 'ai-role-skills-section';
  const editingThis = skillEditor?.roleId === role.role;
  const line = element('div', '', 'ai-bar ai-section-title');
  const actions = element('div', '', 'ai-section-links');
  if (board.can_edit && skillEditor) {
    const editBtn = button(editingThis ? '收起编辑' : '编辑技能', () => {
      if (editingThis) void skillEditor.cancel();
      else void skillEditor.open(role);
    }, 'quiet');
    editBtn.dataset.testid = 'ai-role-edit-skills';
    actions.append(editBtn);
  }
  actions.append(consoleLink(`#/projects/${id}/roles?tab=library`, '技能库'));
  line.append(element('h3', '绑定技能'), actions);
  sec.append(line);

  if (skillEditor?.notice && skillEditor.notice.roleId === role.role) {
    const flash = element('p', skillEditor.notice.text, 'view-success ai-role-skills-notice');
    flash.setAttribute('role', 'status');
    flash.dataset.testid = 'ai-role-skills-notice';
    sec.append(flash);
  }

  if (editingThis) {
    const editorBox = element('div', '', 'ai-role-skill-editor');
    editorBox.dataset.testid = 'ai-role-skill-editor';
    if (skillEditor.loading) {
      const loading = note('正在读取项目技能库与角色配置…');
      loading.setAttribute('role', 'status');
      editorBox.append(loading);
    } else if (skillEditor.loadError) {
      const err = element('p', skillEditor.loadError, 'view-error');
      err.setAttribute('role', 'alert');
      const retryRow = element('div', '', 'actions ai-role-skill-editor-actions');
      retryRow.append(
        button('重试读取', () => void skillEditor.open(role, { forceReload: true })),
        button('取消', () => void skillEditor.cancel({ skipConfirm: true }), 'quiet'),
      );
      editorBox.append(err, retryRow);
    } else if (skillEditor.draftRole && skillEditor.pickerState) {
      const pickerWrap = roleSkillPicker(skillEditor.draftRole, skillEditor.pickerState, () => skillEditor.redraw());
      // Remove duplicate library link inside inline picker since section header already links to 技能库.
      const extraActions = pickerWrap.querySelector(':scope > .actions');
      if (extraActions) extraActions.remove();
      editorBox.append(pickerWrap);

      if (skillEditor.saveError) {
        const err = element('p', skillEditor.saveError, 'view-error');
        err.setAttribute('role', 'alert');
        editorBox.append(err);
      }

      const conflictSlug = aiRoleSkillHasSlugConflict(skillEditor.draftRole, skillEditor.pickerState.skillLibrary);
      const saveRow = element('div', '', 'actions ai-role-skill-editor-actions');
      const saveBtn = button(skillEditor.saving ? '正在保存…' : '保存技能', () => void skillEditor.save(), 'btn-primary');
      saveBtn.dataset.testid = 'ai-role-save-skills';
      saveBtn.disabled = !!skillEditor.saving || !skillEditor.pickerState.dirty || Boolean(conflictSlug);
      const cancelBtn = button('取消', () => void skillEditor.cancel(), 'quiet');
      cancelBtn.dataset.testid = 'ai-role-cancel-skills';
      cancelBtn.disabled = !!skillEditor.saving;
      saveRow.append(saveBtn, cancelBtn);
      if (skillEditor.conflict) {
        const reloadBtn = button('重新读取最新配置', () => void skillEditor.open(role, { forceReload: true }), 'quiet');
        reloadBtn.dataset.testid = 'ai-role-reload-skills';
        saveRow.append(reloadBtn);
      }
      editorBox.append(saveRow);
    }
    sec.append(editorBox);
    return sec;
  }

  const bound = Array.isArray(role.skills) ? role.skills : [];
  if (bound.length) {
    const chips = element('ul', '', 'ai-role-skill-chips');
    chips.dataset.testid = 'ai-role-skill-chips';
    for (const skill of bound) {
      const li = element('li', '', 'ai-role-skill-chip');
      li.dataset.skillId = skill.skill_id;
      li.dataset.skillSlug = skill.slug;
      const originLabel = (typeof skillOriginLabels === 'object' && skillOriginLabels[skill.origin]) || skill.origin;
      const originTone = (typeof skillOriginTones === 'object' && skillOriginTones[skill.origin]) || '';
      li.append(element('strong', skill.name || skill.slug));
      if (skill.name && skill.name !== skill.slug) li.append(element('span', skill.slug, 'muted ai-role-skill-slug'));
      li.append(badge(originLabel, originTone), element('span', `v${skill.version}`, 'muted ai-role-skill-ver'));
      if (skill.has_upgrade) li.append(badge(`可升级 v${skill.latest_version}`, 'warning'));
      chips.append(li);
    }
    sec.append(chips);
  } else {
    sec.append(element('p', role.role === 'qa'
      ? '当前未绑定 Skill（独立 QA 默认保持轻量闸门，不自动叠加仓库 .agents/skills/）。'
      : '当前未显式勾选 Skill。', 'muted ai-role-skills-empty'));
  }

  if (role.role !== 'qa' && Array.isArray(board.repository_skills) && board.repository_skills.length) {
    const repoList = board.repository_skills.map(slug => `.agents/skills/${slug}`).join('、');
    sec.append(element('p', `运行时自动叠加可信基准分支仓库 Skill：${repoList}（同名以显式勾选优先）。`, 'muted ai-role-repo-skills-note'));
  }
  return sec;
}

function aiRoleDetail(id, role, board, skillEditor = null) {
  const base = '#/projects/' + id;
  const projectConcurrency = board.project?.task_concurrency ?? null;
  const unsupportedQueue = Array.isArray(board.unsupported) && board.unsupported.includes('role_queue');
  const cap = roleCapacityMeta(role, projectConcurrency);
  const { activeRuns, delegatedRuns, readyList } = cap;

  const box = element('div', '', 'ai-profile');
  const head = element('div', '', 'ai-profile-head');
  const headMeta = element('div', '', 'ai-profile-head-actions');
  headMeta.append(badge(cap.text, cap.tone));
  if (board.can_edit) {
    const edit = element('a', '配置角色', 'button-link btn-secondary');
    edit.href = base + '/roles/' + encodeURIComponent(role.role);
    headMeta.append(edit);
  }
  head.append(
    aiAvatar(role.role, role.name),
    aiCaption(role.name || role.role, (roleDutyLabels[role.kind] || role.role) + ' · ' + (role.enabled ? '已启用' : '已停用')),
    headMeta,
  );

  const capacityText = !role.enabled
    ? '已停用'
    : role.limit !== null
      ? `${activeRuns.length} / ${role.limit}（角色限额）`
      : Number.isFinite(projectConcurrency)
        ? `${activeRuns.length} / ${projectConcurrency}（共享项目并发）`
        : `${activeRuns.length}（未单独限制）`;

  const config = element('dl', '', 'ai-properties');
  for (const [key, value] of [
    ['执行后端', harnessName(role.harness)],
    ['模型', role.model || (['codex', 'claude_code'].includes(role.harness) ? '由后端管理' : '未配置')],
    ['并发容量', capacityText],
    ['绑定技能', role.skill_count + ' 项'],
  ]) {
    const pair = element('div');
    pair.append(element('dt', key), element('dd', value));
    config.append(pair);
  }
  box.append(
    head,
    element('p', roleConfigDuty(role.role, role.responsibility) || '尚未填写职责'),
    config,
    aiRoleSkillsSection(id, role, board, skillEditor),
  );

  const heading = (caption, links) => {
    const line = element('div', '', 'ai-bar ai-section-title');
    const linkGroup = element('div', '', 'ai-section-links');
    for (const [href, label] of links) linkGroup.append(consoleLink(href, label));
    line.append(element('h3', caption), linkGroup);
    box.append(line);
  };
  const task = (entry, status) => {
    const line = element('div', '', 'ai-profile-task');
    const taskId = entry.task_id || entry.id;
    line.append(aiTaskButton(taskId, humanTaskTitle({ ...entry, task_id: taskId })), status);
    box.append(line);
  };

  heading('当前任务', [
    [base + '/tasks/running', t('work.tab_running')],
  ]);
  if (activeRuns.length > 0 || readyList.length > 0) {
    const chipList = element('div', '', 'role-chip-list ai-profile-chips');
    for (const run of activeRuns) chipList.append(renderRoleRunningChip(run));
    readyList.forEach((item, idx) => chipList.append(renderRoleQueuedChip(item, idx)));
    box.append(chipList);
  }
  if (delegatedRuns.length > 0) {
    box.append(element('p', `已委派子角色推进中（${delegatedRuns.length} 项）`, 'muted ai-delegated-note'));
    for (const row of delegatedRuns) task(row, aiStatus('已转交', 'info'));
  }
  if (!activeRuns.length && !delegatedRuns.length && !readyList.length) {
    box.append(element('p', unsupportedQueue ? '暂无当前任务 · 多候选阶段策略，调度时确定归属' : '暂无当前任务', 'muted'));
  } else if (!readyList.length && unsupportedQueue) {
    box.append(element('p', '多候选阶段策略，调度时确定归属。', 'muted'));
  }
  if (board.ready_more) box.append(element('p', '队列较长，仅展示部分排队任务。', 'muted'));

  heading('最近执行', [[base + '/tasks/all?each=1&group=history&days=all&role=' + encodeURIComponent(role.role), '全部记录']]);
  for (const row of role.recent || []) task(row, aiResult(row.status));
  if (!(role.recent || []).length) box.append(element('p', '暂无历史任务', 'muted'));
  return box;
}

function aiRolePool(id, data, params, remember, { updatedAt = null, onRefresh = null, skillEditor = null } = {}) {
  const active = role => (role.running || []).some(run => !run.delegated_active);
  const queued = role => (role.ready || []).length > 0;
  const allRoles = data.roles || [];
  const enabledRoles = allRoles.filter(r => r.enabled);
  const projectConcurrency = data.project?.task_concurrency ?? null;
  const activeRoleCount = enabledRoles.filter(active).length;
  const queuedTaskCount = data.project?.queued_tasks ?? 0;
  const capacityWaitingCount = data.project?.capacity_waiting_tasks ?? 0;
  const unattributedQueued = data.project?.unattributed_queued ?? 0;
  const runningSlots = data.project?.running_tasks ?? 0;
  const maxSlots = projectConcurrency ?? '—';

  // Live project concurrency & queue status summary.
  const summaryStrip = element('div', '', 'ai-pool-summary');
  const summaryMain = element('div', '', 'ai-pool-summary-main');
  const liveStats = element('div', '', 'workbench-live-stats');
  liveStats.append(
    element('span', `正在执行：${activeRoleCount} 个角色`, 'workbench-stat'),
    element('span', capacityWaitingCount > 0
      ? `排队中：${queuedTaskCount} 项（另 ${capacityWaitingCount} 项等并发名额）`
      : `排队中：${queuedTaskCount} 项`, 'workbench-stat'),
    element('span', `项目并发名额：${runningSlots} / ${maxSlots}`, 'workbench-stat'),
  );
  const roleStatus = element('p',
    `共启用 ${enabledRoles.length} 个项目角色 · 角色并发限额${data.enforced ? '已启用' : '未单独限制（共享项目并发名额）'}${unattributedQueued > 0 ? ` · ${unattributedQueued} 项排队任务待调度确定角色` : ''}${updatedAt ? ` · 更新于 ${timestamp(updatedAt)}` : ''}`,
    'muted workspace-role-status');
  roleStatus.setAttribute('role', 'status');
  summaryMain.append(liveStats, roleStatus);

  const summaryActions = element('div', '', 'ai-pool-summary-actions');
  if (typeof onRefresh === 'function') {
    const refreshBtn = button('刷新', onRefresh, 'quiet');
    refreshBtn.dataset.poolRefresh = '';
    summaryActions.append(refreshBtn);
  }
  summaryStrip.append(summaryMain, summaryActions);

  const groups = [
    ['all', '全部', allRoles],
    ['running', '执行中', allRoles.filter(active)],
    ['queued', '有排队', allRoles.filter(queued)],
    ['idle', '空闲', allRoles.filter(role => role.enabled && !active(role) && !queued(role))],
  ];
  const [group, , roles] = groups.find(([key]) => key === params.get('group')) || groups[0];

  const bar = element('div', '', 'ai-bar');
  const groupParams = new URLSearchParams(params);
  groupParams.delete('role');
  bar.append(aiFilters('角色负载', groups.map(([key, name, rows]) => [key, name, rows.length]), group, groupParams));

  const actions = element('div', '', 'ai-pool-actions');
  if (data.can_edit) {
    const add = element('a', '新增角色', 'button-link btn-primary');
    add.href = '#/projects/' + id + '/roles?new=1';
    add.dataset.testid = 'ai-pool-add-bot';
    actions.append(add);
  }
  bar.append(actions);

  if (!roles.length) return [summaryStrip, bar, consoleState('没有符合条件的角色', '可以切换其他负载状态查看。')];
  const selected = roles.find(r => r.role === params.get('role')) || roles.find(active) || roles[0];
  const split = aiSplit('项目角色', roles, selected, (row, role) => {
    const cap = roleCapacityMeta(role, projectConcurrency);
    const status = element('span', '', 'ai-load');
    status.append(aiStatus(cap.text, cap.tone));
    const skillSummary = Number.isFinite(role.skill_count) ? ` · ${role.skill_count} 项技能` : '';
    const caption = aiCaption(role.name || role.role, (roleDutyLabels[role.kind] || role.role) + ' · ' + roleBackendModelText(role) + skillSummary);
    const livePreview = cap.activeRuns.length > 0
      ? `${roleTaskRefLabel(cap.activeRuns[0])} ${clipText(humanTaskTitle(cap.activeRuns[0]), 26)}`
      : cap.delegatedRuns.length > 0
        ? `已委派子角色推进中（${cap.delegatedRuns.length} 项）`
        : cap.readyList.length > 0
          ? `排队 ${roleTaskRefLabel(cap.readyList[0])}${cap.readyList[0].queue_reason === 'role_capacity' ? ' · 等并发名额' : ''}`
          : '';
    if (livePreview) caption.append(element('small', livePreview, 'ai-choice-live'));
    row.dataset.role = role.role;
    row.append(aiAvatar(role.role, role.name), caption, status);
  }, role => aiRoleDetail(id, role, data, skillEditor), role => remember('role', role.role), {
    onBeforeSelect: skillEditor ? nextRole => skillEditor.beforeRoleSwitch(nextRole) : null,
  });
  split.classList.add('ai-pool');
  return [summaryStrip, bar, split];
}

function projectAiPage() {
  const { id } = current, owner = me.id, token = renderToken;
  let hash = location.hash, pending = false;
  let lastBoard = null, lastBoardAt = null, lastBoardSig = '';
  const params = projectQueryParams();
  const base = '/api/repositories/' + id;
  const section = element('section', '', 'ai-page');
  const live = () => token === renderToken && me?.id === owner && hash === location.hash && section.isConnected;
  let skillLoadSeq = 0;
  const skillEditor = {
    roleId: null,
    loading: false,
    saving: false,
    conflict: false,
    loadError: '',
    saveError: '',
    rolesData: null,
    skillLibrary: null,
    draftRole: null,
    pickerState: null,
    notice: null,
    redraw() {
      if (!live() || !lastBoard) return;
      renderPool(lastBoard, { force: true });
    },
    async open(role, { forceReload = false } = {}) {
      if (!live()) return;
      if (this.roleId && this.roleId !== role.role && this.pickerState?.dirty && !forceReload) {
        const ok = await askConfirm({ title: '放弃未保存的技能修改？', body: ['切换编辑角色将放弃当前未保存的技能更改。'], action: '放弃并切换' });
        if (!ok || !live()) return;
      }
      const seq = ++skillLoadSeq;
      remember('role', role.role);
      this.roleId = role.role;
      this.loading = true;
      this.saving = false;
      this.conflict = false;
      this.loadError = '';
      this.saveError = '';
      this.notice = null;
      this.draftRole = null;
      this.pickerState = null;
      this.redraw();
      try {
        const [rolesData, skillLibrary] = await Promise.all([
          api(`/api/repositories/${id}/roles`),
          api(`/api/repositories/${id}/skills?limit=100`),
        ]);
        if (!live() || seq !== skillLoadSeq || this.roleId !== role.role) return;
        const found = (rolesData?.configuration?.roles || []).find(entry => entry.role_id === role.role);
        if (!found) {
          this.loading = false;
          this.loadError = '未找到该角色配置，请刷新后重试。';
          this.redraw();
          return;
        }
        const draftRole = structuredClone(found);
        this.rolesData = rolesData;
        this.skillLibrary = skillLibrary;
        this.draftRole = draftRole;
        this.pickerState = {
          data: rolesData,
          skillLibrary,
          dirty: false,
        };
        this.loading = false;
        this.redraw();
      } catch (err) {
        if (!live() || seq !== skillLoadSeq || this.roleId !== role.role) return;
        this.loading = false;
        this.loadError = readErrorText(err);
        this.redraw();
      }
    },
    async cancel({ skipConfirm = false } = {}) {
      if (!live()) return true;
      if (!skipConfirm && this.pickerState?.dirty) {
        const ok = await askConfirm({ title: '放弃未保存的技能修改？', body: ['关闭编辑器将丢弃本次未保存的技能勾选。'], action: '放弃更改' });
        if (!ok || !live()) return false;
      }
      skillLoadSeq++;
      this.roleId = null;
      this.loading = false;
      this.saving = false;
      this.conflict = false;
      this.loadError = '';
      this.saveError = '';
      this.draftRole = null;
      this.pickerState = null;
      if (lastBoard) renderPool(lastBoard, { force: true });
      return true;
    },
    async beforeRoleSwitch(nextRole) {
      if (!this.roleId || this.roleId === nextRole.role) return true;
      return this.cancel();
    },
    async save() {
      if (!live() || !this.draftRole || !this.rolesData || this.saving) return;
      const roleId = this.roleId;
      const roleName = this.draftRole.name || roleId;
      this.saving = true;
      this.saveError = '';
      this.conflict = false;
      this.redraw();
      try {
        const nextRole = {
          ...editableRole(this.draftRole),
          skill_refs: roleSkillRefs(this.draftRole),
          ...(this.draftRole.environment_profile_ref?.id ? { environment_profile_ref: { id: this.draftRole.environment_profile_ref.id } } : {}),
          ...(this.draftRole.output_schema_ref?.id ? { output_schema_ref: { id: this.draftRole.output_schema_ref.id } } : {}),
          ...(Array.isArray(this.draftRole.skill_bundle_refs) && this.draftRole.skill_bundle_refs.length
            ? { skill_bundle_refs: this.draftRole.skill_bundle_refs.map(ref => ({ id: ref.id })) }
            : {}),
        };
        await api(`/api/repositories/${id}/roles`, 'PUT', {
          expected_revision: this.rolesData.configuration.revision,
          controller: { role: this.rolesData.configuration.controller?.role || 'manager' },
          roles: [nextRole],
        });
        if (!live()) return;
        if (current?.id === id && current.rolesDraft && !current.rolesDraft.dirty) current.rolesDraft = null;
        this.roleId = null;
        this.loading = false;
        this.saving = false;
        this.draftRole = null;
        this.pickerState = null;
        this.notice = { roleId, text: `已保存「${roleName}」的技能绑定，新任务将使用最新配置。` };
        await load({ manual: true });
      } catch (err) {
        if (!live()) return;
        this.saving = false;
        if (err.code === 'role_configuration_conflict') {
          this.conflict = true;
          this.saveError = '角色配置已被别人修改，请重新读取最新配置后再保存。';
        } else if (err.code === 'skill_version_conflict') {
          const slug = err.detail?.slug ? `（Skill：${err.detail.slug}）` : '';
          this.saveError = `同一角色勾选了同名 Skill 的不同版本或来源${slug}，请只保留一个后再保存。`;
        } else {
          this.saveError = readErrorText(err);
        }
        this.redraw();
      }
    },
  };
  const remember = (key, value) => {
    if (!live()) return;
    if (value) params.set(key, value); else params.delete(key);
    hash = hash.split('?')[0] + (params.size ? '?' + params : '');
    history.replaceState(history.state, '', hash);
    hash = location.hash;
  };
  const restoreFocus = focus => {
    if (!focus || focus.isConnected) return;
    const task = focus.dataset.attentionTask;
    const roleKey = focus.dataset.role;
    const skillCheck = focus.dataset.skillId ? `[data-skill-id="${CSS.escape(focus.dataset.skillId)}"]` : '';
    const testId = focus.dataset.testid;
    const target = task ? section.querySelector('[data-attention-task="' + CSS.escape(task) + '"]')
      : roleKey ? section.querySelector('[data-role="' + CSS.escape(roleKey) + '"]')
      : skillCheck ? section.querySelector('.ai-role-skill-editor input' + skillCheck)
      : testId ? section.querySelector('[data-testid="' + CSS.escape(testId) + '"]')
      : focus.dataset.poolRefresh !== undefined ? section.querySelector('[data-pool-refresh]')
      : Array.from(section.querySelectorAll('a')).find(a => a.href === focus.href);
    target?.focus({ preventScroll: true });
  };
  const renderPool = (data, { force = false } = {}) => {
    // Pause background DOM replacement while inline skill editor is open so unsaved selections are never lost.
    if (!force && skillEditor.roleId) {
      refreshWorkbenchTimes(section);
      return;
    }
    const nextSig = JSON.stringify([data, params.get('group') || 'all', skillEditor.roleId, skillEditor.notice?.text || '']);
    if (!force && lastBoardSig === nextSig && section.querySelector('.ai-pool-summary') && !section.querySelector('.workspace-role-status.view-error')) {
      refreshWorkbenchTimes(section);
      return;
    }
    lastBoardSig = nextSig;
    const focus = section.contains(document.activeElement) ? document.activeElement : null;
    const nodes = aiRolePool(id, data, params, remember, {
      updatedAt: lastBoardAt,
      onRefresh: () => void load({ manual: true }),
      skillEditor,
    });
    section.replaceChildren(...nodes);
    restoreFocus(focus);
  };
  const schedulePoll = delay => {
    clearTimeout(projectTimer);
    projectTimer = setTimeout(() => {
      if (!live()) return;
      if (document.hidden) schedulePoll(delay);
      else void load();
    }, delay);
  };
  section.append(consoleState('正在加载', t('nav.ai_roles'), { tone: 'loading' }));
  const load = async ({ manual = false } = {}) => {
    if (pending || token !== renderToken || me?.id !== owner || hash !== location.hash) return;
    pending = true;
    clearTimeout(projectTimer);
    try {
      const data = await api(base + '/role-board?recent=1');
      if (!live()) return;
      lastBoard = data;
      lastBoardAt = new Date().toISOString();
      renderPool(data, { force: manual });
      tryRestoreTaskReturn({ settle: true });
      schedulePoll(5000);
    } catch (err) {
      if (!live()) return;
      if (lastBoard && section.querySelector('.workspace-role-status')) {
        const status = section.querySelector('.workspace-role-status');
        status.classList.add('view-error');
        status.setAttribute('role', 'alert');
        status.textContent = `${readErrorText(err)}。保留上次成功数据（${timestamp(lastBoardAt)}），可能已过期。可用“刷新”重试。`;
        schedulePoll(5000);
      } else {
        section.replaceChildren(consoleState('读取失败', readErrorText(err), { tone: 'error', retry: () => void load({ manual: true }) }));
      }
    } finally { pending = false; }
  };
  void load();
  return section;
}
