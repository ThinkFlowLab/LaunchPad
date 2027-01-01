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
  const requiredChecksListeners = new Set();
  const requiredChecksBridge = {
    onUpdated(fn) {
      requiredChecksListeners.add(fn);
      return () => requiredChecksListeners.delete(fn);
    },
    notifyUpdated(detail) {
      for (const fn of [...requiredChecksListeners]) fn(detail);
    },
    focusBranch: null,
  };
  const requiredChecksCard = projectRequiredChecksCard(editable, requiredChecksBridge);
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
  const mergeQueueCard = typeof projectMergeQueueCard === 'function' ? projectMergeQueueCard(requiredChecksBridge) : null;
  layout.append(info, permissionsForm, branchLabelsForm, requiredChecksCard, ...(mergeQueueCard ? [mergeQueueCard] : []), automationCallout, techInfoFold, dangerCard);
  if (editable) attachUnifiedSettingsBar(layout, [permissionsForm, branchLabelsForm]);
  return [layout];
}

function projectRequiredChecksCard(editable, bridge) {
  const target = current, id = String(target.id);
  const box = card('必需检查（门禁配置）');
  box.classList.add('project-required-checks-card');
  box.dataset.overviewAnchor = 'required-checks';
  box.dataset.testid = 'project-required-checks-card';
  box.append(note('与下方「平台合并队列」共用同一份必需检查配置，同时用于「交付进展」门禁判定与平台合并队列合入卡点。优先读取 GitHub 分支规则集 / 分支保护；若私有免费仓无法自动读取，可在此勾选近期上报的检查（支持 Status 与 Check Run）或手动添加。'));

  const statusLine = element('div', '正在读取必需检查配置…', 'muted required-checks-status');
  statusLine.dataset.testid = 'required-checks-status';
  statusLine.setAttribute('role', 'status');
  const bodyHost = element('div', '', 'required-checks-body');
  const feedback = element('p', '', 'required-checks-feedback');
  feedback.setAttribute('role', 'status');
  box.append(statusLine, bodyHost, feedback);

  const sourceLabels = {
    github_ruleset: ['GitHub 分支规则集', 'info'],
    github_protection: ['GitHub 分支保护', 'info'],
    manual: ['项目手动配置', 'info'],
    unconfigured: ['未配置必需检查', 'warning'],
  };
  const kindLabels = { status: 'Status', check: 'Check', other: '通用' };

  let state = null;
  let manualSelected = new Set();
  let candidateFilter = '';
  let busy = false;
  let loadSeq = 0;

  const setFeedback = (text, tone = '') => {
    feedback.textContent = text || '';
    feedback.className = `required-checks-feedback${tone === 'error' ? ' view-error' : tone === 'success' ? ' is-success' : ' muted'}`;
    feedback.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  };

  const manualChipParts = key => {
    if (key.startsWith('status:')) return { kind: 'Status', name: key.slice('status:'.length) };
    if (key.startsWith('check:')) return { kind: 'Check', name: key.slice('check:'.length) };
    return { kind: '通用', name: key };
  };

  const loadBranch = async (branch = '') => {
    const seq = ++loadSeq;
    const qs = branch ? `?branch=${encodeURIComponent(branch)}` : '';
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(id)}/required-checks${qs}`);
      if (seq !== loadSeq || current !== target) return;
      applyPayload(data);
    } catch (err) {
      if (seq !== loadSeq || current !== target) return;
      statusLine.classList.add('view-error');
      statusLine.setAttribute('role', 'alert');
      statusLine.textContent = `无法读取必需检查配置：${readErrorText(err)}`;
    }
  };

  const renderState = () => {
    if (!state) return;
    const [srcLabel, srcTone] = sourceLabels[state.source] || [state.source, ''];
    const syncedItems = (state.items || []).filter(i => i.source !== 'manual');
    const canEdit = editable && state.can_configure !== false;
    const branchInput = document.createElement('input');
    branchInput.type = 'text';
    branchInput.value = state.base_branch || 'main';
    branchInput.maxLength = 200;
    branchInput.className = 'required-checks-branch-input';
    branchInput.setAttribute('aria-label', '必需检查目标分支');
    branchInput.dataset.testid = 'required-checks-branch-input';
    branchInput.disabled = busy;
    branchInput.addEventListener('change', () => {
      const nextBranch = branchInput.value.trim();
      if (nextBranch && nextBranch !== state.base_branch) {
        setFeedback('');
        void loadBranch(nextBranch);
      }
    });
    const branchWrap = element('label', '', 'required-checks-branch-field');
    branchWrap.append(element('span', '目标分支'), branchInput);
    statusLine.classList.remove('view-error');
    statusLine.setAttribute('role', 'status');
    statusLine.replaceChildren(
      branchWrap,
      badge(srcLabel, srcTone),
      element('span', ` · 当前共 ${(state.items || []).length} 项必需检查${syncedItems.length ? `（GitHub 同步 ${syncedItems.length} 项）` : ''}`),
    );

    const wrap = element('div', '', 'required-checks-editor');

    if (syncedItems.length) {
      const syncedBox = element('div', '', 'required-checks-synced');
      syncedBox.append(element('strong', 'GitHub 已同步的必需检查（只读，点「从 GitHub 同步」刷新）：', 'required-checks-subhead'));
      const chips = element('div', '', 'required-checks-chips');
      for (const item of syncedItems) {
        chips.append(badge(item.display_name || item.check_key, 'info'));
      }
      syncedBox.append(chips);
      wrap.append(syncedBox);
    }

    const manualBox = element('div', '', 'required-checks-manual');
    manualBox.append(element('strong', `手动配置的必需检查（已选 ${manualSelected.size} 项）：`, 'required-checks-subhead'));

    const selectedChips = element('div', '', 'required-checks-chips');
    selectedChips.dataset.testid = 'required-checks-selected';
    if (!manualSelected.size) {
      selectedChips.append(element('span', '尚未手动添加必需检查。', 'muted'));
    } else {
      for (const key of manualSelected) {
        const parts = manualChipParts(key);
        const chip = element('span', '', 'required-check-chip');
        chip.dataset.checkKey = key;
        chip.append(element('span', parts.kind, 'dm-check-kind'), element('span', parts.name));
        if (canEdit) {
          const rm = button('×', () => {
            manualSelected.delete(key);
            renderState();
          }, 'quiet required-check-remove');
          rm.setAttribute('aria-label', `移除必需检查 ${key}`);
          chip.append(rm);
        }
        selectedChips.append(chip);
      }
    }
    manualBox.append(selectedChips);

    if (canEdit) {
      const addRow = element('div', '', 'required-checks-add-row');
      const kindSelect = document.createElement('select');
      kindSelect.className = 'required-checks-add-kind';
      kindSelect.setAttribute('aria-label', '必需检查类型');
      kindSelect.dataset.testid = 'required-checks-add-kind';
      for (const [val, label] of [['auto', '自动识别'], ['status', 'Commit Status'], ['check', 'Check Run']]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        kindSelect.append(opt);
      }
      const customInput = document.createElement('input');
      customInput.type = 'text';
      customInput.placeholder = '输入检查名（如 status:Gate / L1、check:unit 或 unit）';
      customInput.setAttribute('aria-label', '手动添加必需检查');
      customInput.dataset.testid = 'required-checks-custom-input';
      const addCustom = () => {
        const raw = customInput.value.trim();
        if (!raw) return;
        if (/^workflow:/i.test(raw)) {
          setFeedback('不支持 workflow: 前缀；请选择 Commit Status（status:）、Check Run（check:）或输入检查名。', 'error');
          return;
        }
        const chosenKind = kindSelect.value;
        let finalKey = raw;
        if (chosenKind === 'status' && !raw.startsWith('status:') && !raw.startsWith('check:')) {
          finalKey = `status:${raw}`;
        } else if (chosenKind === 'check' && !raw.startsWith('status:') && !raw.startsWith('check:')) {
          finalKey = `check:${raw}`;
        }
        const suffix = finalKey.replace(/^(?:status|check):/, '').trim();
        if (!suffix) {
          setFeedback('请在前缀后填写具体的检查名称。', 'error');
          return;
        }
        if (finalKey.startsWith('status:')) finalKey = `status:${suffix}`;
        else if (finalKey.startsWith('check:')) finalKey = `check:${suffix}`;
        manualSelected.add(finalKey);
        customInput.value = '';
        setFeedback('');
        renderState();
      };
      customInput.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); addCustom(); } });
      const addBtn = button('添加检查', addCustom, 'quiet');
      addBtn.dataset.testid = 'required-checks-add-btn';
      addRow.append(kindSelect, customInput, addBtn);
      manualBox.append(addRow);
    }

    const candidates = Array.isArray(state.candidates) ? state.candidates : [];
    if (candidates.length) {
      const candBox = element('div', '', 'required-checks-candidates');
      const candHead = element('div', '', 'required-checks-cand-head');
      candHead.append(element('strong', `仓库近期见过的检查（${candidates.length} 项，Status 优先）：`, 'required-checks-subhead'));
      if (candidates.length > 8) {
        const filterInput = document.createElement('input');
        filterInput.type = 'search';
        filterInput.value = candidateFilter;
        filterInput.placeholder = '筛选检查名称…';
        filterInput.setAttribute('aria-label', '筛选近期检查');
        filterInput.className = 'required-checks-cand-filter';
        filterInput.addEventListener('input', () => {
          candidateFilter = filterInput.value.trim().toLowerCase();
          renderCandidateGrid();
        });
        candHead.append(filterInput);
      }
      candBox.append(candHead);
      const grid = element('div', '', 'required-checks-cand-grid');
      const renderCandidateGrid = () => {
        const filtered = candidateFilter
          ? candidates.filter(c => c.name.toLowerCase().includes(candidateFilter) || c.check_key.toLowerCase().includes(candidateFilter))
          : candidates;
        if (!filtered.length) {
          grid.replaceChildren(element('p', '没有匹配的近期检查。', 'muted'));
          return;
        }
        grid.replaceChildren(...filtered.map(cand => {
          const lbl = element('label', '', 'required-check-option');
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = manualSelected.has(cand.check_key) || manualSelected.has(cand.name);
          cb.disabled = !canEdit;
          cb.dataset.checkKey = cand.check_key;
          cb.addEventListener('change', () => {
            if (cb.checked) {
              manualSelected.add(cand.check_key);
            } else {
              manualSelected.delete(cand.check_key);
              manualSelected.delete(cand.name);
            }
            setFeedback('');
            renderState();
          });
          const meta = element('span', '', 'required-check-option-meta');
          meta.append(
            element('span', kindLabels[cand.kind] || 'Check', 'dm-check-kind'),
            element('span', cand.name, 'required-check-option-name'),
            element('span', `${cand.seen_count} 次`, 'muted required-check-option-count'),
          );
          lbl.append(cb, meta);
          return lbl;
        }));
      };
      renderCandidateGrid();
      candBox.append(grid);
      manualBox.append(candBox);
    } else {
      manualBox.append(element('p', '该仓库暂无近期检查上报记录；当 PR 产生 Commit Status 或 Check Run 后，这里会自动列出供勾选。', 'muted'));
    }

    wrap.append(manualBox);

    if (canEdit) {
      const actions = element('div', '', 'actions required-checks-actions');
      const saveBtn = button('保存手动配置', async () => {
        if (busy) return;
        busy = true;
        saveBtn.disabled = true;
        syncBtn.disabled = true;
        setFeedback('正在保存必需检查配置…');
        try {
          const saved = await api(`/api/repositories/${encodeURIComponent(id)}/required-checks`, 'PUT', {
            base_branch: state.base_branch,
            checks: [...manualSelected].map(check_key => ({ check_key })),
          });
          if (current !== target) return;
          applyPayload(saved);
          bridge?.notifyUpdated({ repositoryId: id, baseBranch: saved.base_branch, items: saved.items || [] });
          setFeedback(`已保存 ${manualSelected.size} 项手动必需检查。`, 'success');
        } catch (err) {
          if (current !== target) return;
          setFeedback(`保存失败：${readErrorText(err)}`, 'error');
        } finally {
          busy = false;
          if (current === target) renderState();
        }
      }, 'btn-primary');
      saveBtn.dataset.testid = 'required-checks-save-btn';

      const syncBtn = button('从 GitHub 同步', async () => {
        if (busy) return;
        busy = true;
        saveBtn.disabled = true;
        syncBtn.disabled = true;
        setFeedback('正在从 GitHub 分支规则集 / 分支保护同步…');
        try {
          const res = await api(`/api/repositories/${encodeURIComponent(id)}/required-checks/sync`, 'POST', {
            base_branch: state.base_branch,
          });
          if (current !== target) return;
          applyPayload(res);
          bridge?.notifyUpdated({ repositoryId: id, baseBranch: res.base_branch, items: res.items || [] });
          setFeedback(res.sync?.message || '已完成 GitHub 同步。', res.sync?.synced ? 'success' : '');
        } catch (err) {
          if (current !== target) return;
          setFeedback(`同步失败：${readErrorText(err)}`, 'error');
        } finally {
          busy = false;
          if (current === target) renderState();
        }
      }, 'quiet');
      syncBtn.dataset.testid = 'required-checks-sync-btn';

      actions.append(saveBtn, syncBtn);
      wrap.append(actions);
    }

    bodyHost.replaceChildren(wrap);
  };

  const applyPayload = data => {
    state = data;
    manualSelected = new Set((data.items || []).filter(i => i.source === 'manual').map(i => i.check_key));
    renderState();
  };

  if (bridge) {
    bridge.focusBranch = branch => {
      if (current !== target) return;
      if (branch && state?.base_branch !== branch) {
        setFeedback('');
        void loadBranch(branch);
      }
      box.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      box.querySelector('[data-testid="required-checks-custom-input"]')?.focus?.();
    };
  }

  void loadBranch();

  return box;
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

