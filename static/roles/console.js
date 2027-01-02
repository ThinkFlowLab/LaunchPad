// The tabs of AI 团队. 角色池 (who is working on what) is its own page; the others are views of the role configuration.
function aiTeamTabs(id, active) {
  const evalBank = typeof evalBankUiEnabled === 'function' && evalBankUiEnabled(), skillCandidates = typeof skillCandidatesUiEnabled === 'function' && skillCandidatesUiEnabled();
  const tab = (key, label, path) => ({ key, label, href: `#/projects/${id}/${path}`, testId: 'roles-tab-' + key });
  return projectSubTabs(t('nav.ai'), [
    tab('pool', t('nav.ai_roles'), 'ai/roles'),
    tab('team', '角色配置', 'roles'),
    tab('library', '技能', 'roles?tab=library'),
    ...(skillCandidates ? [tab('skill-candidates', '技能候选（实验版）', 'roles?tab=skill-candidates')] : []),
    ...(evalBank ? [tab('eval', '评测题库（实验性）', 'roles?tab=eval')] : []),
  ], active);
}
function rolesConsole() {
  const target = current, id = target.id, token = renderToken, holder = element('div', '', 'roles-page'), message = element('p', '', 'view-error');
  message.setAttribute('role', 'alert');
  const live = () => current === target && renderToken === token && current.section === 'roles' && holder.isConnected !== false;
  let state, request = 0;
  const failed = err => {
    if (!live()) return;
    if ([401, 403].includes(err.status)) { target.rolesDraft = null; state = null; holder.replaceChildren(note('当前身份无权读取或修改角色配置，已清空本页草稿。'), message); }
    const description = readErrorText(err);
    message.textContent = `${description}${err.field ? '（配置项：' + err.field + '）' : ''}`;
  };
  const compare = async () => {
    if (!state || state.busy) return;
    const revision = ++request; state.busy = true; draw(); message.textContent = '';
    try {
      const latest = await api(`/api/repositories/${id}/roles`);
      if (!live() || revision !== request) return;
      state.comparison = { base: state.base, latest }; state.conflict = true; state.focusComparison = true;
    } catch (err) { failed(err); }
    finally { if (state) state.busy = false; if (state) state.redraw?.(); }
  };
  const draw = () => {
    if (!live() || !state) return;
    state.redraw = draw;
    let saveRoles = async () => {};
    holder.replaceChildren(); roleDraftStatus = null;
    const params = projectQueryParams();
    const requestedTab = params.get('tab') || params.get('view') || '';
    const evalBank = typeof evalBankUiEnabled === 'function' && evalBankUiEnabled();
    const skillCandidates = typeof skillCandidatesUiEnabled === 'function' && skillCandidatesUiEnabled();
    const activeTab = !current.item && (requestedTab === 'library' || requestedTab === 'skills')
      ? 'library'
      : !current.item && skillCandidates && requestedTab === 'skill-candidates'
        ? 'skill-candidates'
        : !current.item && evalBank && requestedTab === 'eval'
          ? 'eval'
          : 'team';
    const fields = element('fieldset', '', 'role-editor-fields'); fields.disabled = !!state.busy;
    const role = state.draft.roles.find(role => role.role_id === current.item);
    holder.append(aiTeamTabs(id, activeTab));

    if (activeTab === 'library') {
      fields.append(roleSkillLibraryWorkspace(state, draw, { live, failed, repositoryId: id }));
      if (typeof repositorySkillsCard === 'function') fields.append(repositorySkillsCard());
      if (isSuperAdminUser() && typeof adminSkillCandidatesFlagCard === 'function' && typeof adminEvalBankFlagCard === 'function') {
        const flagsFold = element('details', '', 'fold roles-experimental-flags');
        flagsFold.dataset.testid = 'roles-experimental-flags';
        flagsFold.append(
          element('summary', '高级 · 实验性功能（技能候选与评测题库）'),
          note('以下实验性界面开关默认关闭，仅超级管理员可见；开启后会在本页顶部出现对应子页签。'),
          adminSkillCandidatesFlagCard(),
          adminEvalBankFlagCard(),
        );
        fields.append(flagsFold);
      }
      queueMicrotask(() => {
        if (!live()) return;
        current.managerAnchor?.();
        current.managerAnchor = null;
      });
    } else if (activeTab === 'skill-candidates') {
      fields.append(...adminSkillCandidatesTab(id));
    } else if (activeTab === 'eval') {
      fields.append(...adminEvalBankTab(id));
    } else if (state.rolesError) {
      const detail = message.textContent || '请稍后重试读取角色配置。';
      fields.append(typeof consoleState === 'function'
        ? consoleState('角色配置读取失败，当前状态未知。保留的草稿尚未提交。', detail, { tone: 'error', retry: read, retryLabel: '重试读取角色配置' })
        : element('div', '', 'console-state console-state-error'));
      if (typeof consoleState !== 'function') fields.append(note('角色配置读取失败，当前状态未知。保留的草稿尚未提交。'), message, button('重试读取角色配置', read, 'btn-secondary'));
    } else {
      if (current.item) {
        const nav = element('nav', '', 'role-nav'); nav.setAttribute('aria-label', '角色列表');
        const back = element('a', '← 团队角色');
        back.href = `#/projects/${id}/roles`;
        back.dataset.testid = 'role-list-link';
        const here = element('a', role ? roleConfigName(role) : current.item);
        here.href = `#/projects/${id}/roles/${current.item}`;
        here.setAttribute('aria-current', 'page');
        nav.append(back, here);
        holder.append(nav);
      }
      if (current.item && !role) {
        fields.append(note('这个角色已不存在，请在团队角色列表中选择角色。'));
      } else if (role) {
        if (state.data.can_edit === false) {
          roleDraftStatus = note(roleVersionText(state));
          roleDraftStatus.dataset.roleVersion = '';
          fields.append(roleDraftStatus);
        }
        if (role.role_id === 'manager') {
          const callout = element('div', '', 'manager-tab-callout');
          callout.dataset.testid = 'manager-tab-callout';
          const copy = element('div', '', 'manager-tab-callout-copy');
          copy.append(
            element('strong', '事件分派与确定性规则已统一在「自动化规则」维护'),
            note('本页配置复杂多步骤任务内的团队编排角色（模型、后端、技能、权限、预算及「任务内编排提示词」；简单的检视/脚本兜底/单步归因任务会在引擎内扁平直跑目标角色）。收到 GitHub、CI 或看板事件后如何匹配确定性规则或兜底 AI 分派，请在「项目设置 → 自动化规则」维护。'),
          );
          const linkBtn = element('a', '前往自动化规则 →', 'button-link quiet');
          linkBtn.href = `#/projects/${id}/automation`;
          linkBtn.dataset.testid = 'manager-tab-shortcut';
          callout.append(copy, linkBtn);
          fields.append(callout);
        }
        fields.append(roleSettingsCard(role, state, draw, { live, failed }));
      } else {
        fields.append(...roleOverviewCards(state, draw));
      }
    }
    const comparison = state.comparison ? roleComparison(state, draw, () => { message.textContent = ''; }) : null;
    saveRoles = async () => {
      if (state.busy || state.conflict) return;
      state.busy = true; draw(); message.textContent = '';
      try {
        const draft = structuredClone(state.draft);
        await api(`/api/repositories/${id}/roles`, 'PUT', { ...draft, roles: draft.roles.map(({ kind, ...role }) => role), expected_revision: state.data.configuration.revision });
        // The result belongs to this project; navigating elsewhere must not clear that other project's draft.
        if (target.rolesDraft === state) target.rolesDraft = null;
        if (current === target && current.section === 'roles') await reloadWith(state.data.configured === false ? rolePageText('savedCustom') : '角色配置已保存，新任务使用新配置；收回权限会阻止后续调用');
      } catch (err) {
        if (live() && err.code === 'role_configuration_conflict') { state.conflict = true; message.textContent = '角色配置已被别人修改。当前草稿仍保留，请读取最新版本并比较。'; }
        else if (live() && err.code === 'skill_version_conflict') {
          const slug = err.detail?.slug ? `（Skill：${err.detail.slug}）` : '';
          message.textContent = `同一角色勾选了同名 Skill 的不同版本或来源${slug}，请只保留一个后再保存。`;
        }
        else failed(err);
      } finally { if (state) state.busy = false; if (state) state.redraw?.(); }
    };
    // Restoring the defaults replaces the project's own configuration with the "follow the defaults" revision (#1068).
    state.restoreDefaults = async () => {
      if (state.busy || state.conflict || state.data.configured === false) return;
      if (!await askConfirm({ title: rolePageText('restoreTitle'), body: [...rolePageText('restoreBody'), ...(state.dirty ? [rolePageText('restoreDraft')] : [])], action: rolePageText('restore') })) return;
      if (!live()) return;
      state.busy = true; draw(); message.textContent = '';
      try {
        await api(`/api/repositories/${id}/roles`, 'PUT', { expected_revision: state.data.configuration.revision, follow_default: true });
        if (target.rolesDraft === state) target.rolesDraft = null;
        if (current === target && current.section === 'roles') await reloadWith(rolePageText('restored'));
      } catch (err) {
        if (live() && err.code === 'role_configuration_conflict') { state.conflict = true; message.textContent = '角色配置已被别人修改。当前草稿仍保留，请读取最新版本并比较。'; }
        else failed(err);
      } finally { if (state) state.busy = false; if (state) state.redraw?.(); }
    };
    const compareButton = button('读取最新版本并比较', compare, 'quiet'); compareButton.disabled = !!state.busy;
    const discardRoles = async () => {
      if (state.busy) return;
      if (state.dirty && !await askConfirm({ title: '放弃未保存的更改？', body: ['将丢弃这次修改，并重新读取已保存的配置。'], action: '放弃更改' })) return;
      if (!live()) return; target.rolesDraft = null; await read();
    };
    const dirtyText = state.data.configured === false ? rolePageText('defaultDirty') : roleVersionText(state);
    const actions = consoleSaveBar({
      status: state.busy ? '正在读取或保存…' : state.dirty ? dirtyText : roleVersionText(state),
      dirty: !!state.dirty,
      busy: !!state.busy,
      conflict: !!state.conflict,
      saveLabel: '保存',
      onSave: () => saveRoles(),
      onDiscard: discardRoles,
      advanced: [compareButton],
      message,
    });
    actions.classList.add('role-save');
    state.saveBar = actions;
    if (activeTab === 'team' && role && state.data.can_edit !== false && !state.rolesError) {
      roleDraftStatus = actions.statusEl;
      actions.statusEl.dataset.roleVersion = '';
    }
    if (activeTab === 'team' && state.data.can_edit === false && !state.rolesError) {
      // A segmented control is disabled as a whole: that also takes away its hover, which single radios would keep.
      for (const control of fields.querySelectorAll('button, input:not(.automation-ladder-input), select, textarea, [data-ladder]')) control.disabled = true;
    } else if ((activeTab === 'team' && !state.rolesError) || state.dirty || state.conflict) holder.append(actions);

    if (activeTab === 'team' && comparison) holder.append(comparison);
    holder.append(fields);
    if (activeTab === 'team' && comparison && state.focusComparison) {
      state.focusComparison = false;
      comparison.style.scrollMarginTop = `${Math.ceil(actions.getBoundingClientRect().height) + 16}px`;
      comparison.scrollIntoView({ block: 'start' });
      const heading = comparison.querySelector('h3'); heading.tabIndex = -1; heading.focus({ preventScroll: true });
    }
  };
  const refreshSkillLibrary = async () => {
    try {
      const lib = await api(`/api/repositories/${id}/skills?limit=100`);
      if (!live() || !state) return null;
      state.skillLibrary = lib;
      state.skillLibraryError = '';
      return lib;
    } catch (err) {
      if (live() && state) state.skillLibraryError = readErrorText(err);
      return null;
    }
  };
  const read = async () => {
    const revision = ++request; holder.replaceChildren(note('正在读取角色配置…'), message); message.textContent = '';
    const [rolesResult, skillLibrary] = await Promise.all([
      api(`/api/repositories/${id}/roles`).then(data => ({ ok: true, data }), err => ({ ok: false, err })),
      api(`/api/repositories/${id}/skills?limit=100`).catch(() => null),
    ]);
    if (!live() || revision !== request) return;
    if (rolesResult.ok) {
      const { data } = rolesResult;
      state = target.rolesDraft;
      if (!state || !state.dirty || state.rolesError || !data.can_edit) {
        const base = editableRoleDraft(data);
        state = { data, base, dirty: false, draft: { ...editableRoleDraft(data), deleted_roles: [] }, skillLibrary };
        target.rolesDraft = state;
      } else if (skillLibrary) {
        state.skillLibrary = skillLibrary;
      }
      state.refreshSkillLibrary = refreshSkillLibrary;
      draw();
      return;
    }
    const { err } = rolesResult;
    failed(err);
    if ([401, 403].includes(err.status)) return;
    const requestedTab = projectQueryParams().get('tab') || projectQueryParams().get('view') || '';
    const nonTeamTab = !current.item && ['library', 'skills', 'skill-candidates', 'eval'].includes(requestedTab);
    if (err.status === 404 || nonTeamTab) {
      const fallbackData = { configured: false, can_edit: target.canConfigure !== false, configuration: { revision: 0, controller: { role: 'manager' }, roles: [] }, models: [] };
      state = { data: fallbackData, base: { roles: [] }, dirty: false, draft: { roles: [], deleted_roles: [] }, skillLibrary, rolesError: err, refreshSkillLibrary };
      draw();
      return;
    }
    const detail = message.textContent || '请稍后重试读取角色配置。';
    if (typeof consoleState === 'function') {
      holder.replaceChildren(consoleState('角色配置读取失败，当前状态未知。保留的草稿尚未提交。', detail, { tone: 'error', retry: read, retryLabel: '重试读取角色配置' }));
    } else {
      holder.replaceChildren(note('角色配置读取失败，当前状态未知。保留的草稿尚未提交。'), message, button('重试读取角色配置', read, 'btn-secondary'));
    }
  };
  holder.append(note('正在读取角色配置…')); void read();
  return [holder];
}
