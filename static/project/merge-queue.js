// Platform-managed serial merge queue configuration & live queue status panel (#609).
// Mounted inside project Basic & Automation settings without affecting the unified policy save bar.

const mqStateBadges = {
  queued: ['排队等待', 'neutral'],
  preparing: ['准备验证', 'info'],
  verifying: ['检查验证中', 'info'],
  merging: ['正在合入', 'info'],
  merged: ['已合入', 'success'],
  removed: ['已移出', 'danger'],
  cancelled: ['已取消', 'warning'],
  paused: ['已暂停', 'warning'],
};

const mqMethodLabels = {
  squash: '压缩合并（Squash）',
  merge: '合并提交（Merge commit）',
  rebase: '变基合并（Rebase）',
};

const mqModeLabels = {
  temp_branch: '临时分支组合验证',
  pr_checks_reverify: 'PR 门禁复验模式',
};

const mqSourceLabels = {
  github_write: 'Bot / 助手触发',
  console: '控制台任务合入',
  personal_delegate: '飞书 / 个人权限交互',
  approval_gate: '审批策略自动入队',
  api: '控制台手动入队',
};

function mqEntrySourceLabel(entry) {
  const ref = String(entry?.merge_request_ref || '');
  if (ref.startsWith('github_comment:')) return 'GitHub 评论入队';
  if (ref.startsWith('bot_repair_reenqueue:')) return 'Bot 修复重入队';
  return mqSourceLabels[entry?.enqueued_source] || entry?.enqueued_source || '';
}

function mqFormatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function mqErrorMessage(err) {
  const code = err?.code || '';
  const detail = typeof err?.detail === 'string' && err.detail.trim()
    ? err.detail.trim()
    : typeof err?.field === 'string' && err.field.trim()
      ? err.field.trim()
      : '';
  const map = {
    required_checks_empty: '开启平台合并队列前，请先在上方「必需检查（门禁配置）」卡片中至少选择 1 个必需检查（支持 Commit Status、Check Run 与 GitHub 同步检查）。',
    merge_method_not_allowed: detail || '当前 GitHub 仓库未允许所选的合入方式，请改选仓库允许的方式。',
    temp_branch_workflow_trigger_missing: detail || '未检测到监听 launchpad-queue/** 的 push 工作流，请先补充工作流触发或改用「PR 门禁复验模式」。',
    reverify_workflow_not_found: detail || '目标分支上找不到指定的复验工作流文件。',
    reverify_workflow_missing_dispatch: detail || '指定的复验工作流未配置 workflow_dispatch 触发器。',
    native_merge_queue_enabled: detail || '目标分支已启用 GitHub 原生合并队列，无需使用平台队列。',
    merge_queue_unknown: detail || '无法读取目标分支的 GitHub 合并队列状态，已按安全策略拒绝操作。',
    merge_queue_paused: detail || '当前分支的平台合并队列处于暂停状态，请先核查并恢复队列。',
    merge_queue_entry_merging: detail || '该 PR 正在执行合入，暂不可取消或移出队列。',
    merge_queue_entry_in_flight: detail || '进行中或已结束的条目不可调整排队顺序，仅支持调整等待中（queued）的 PR。',
    unverified_status_origin: detail || '复验后的 Commit Status 缺少可核验的主干提交或新派发的 Actions 运行链接（target_url），已按安全策略移出队列。',
    capability_ceiling_insufficient: detail || '当前项目权限上限低于「可合并」（或项目已停用），请先调高权限上限。',
    github_workflow_write_forbidden: detail || '修改 .github/workflows/ 的 PR 严禁进入自动合并队列，请由维护者在 GitHub 亲自合入。',
    fork_pr_maintainer_approval_required: detail || 'Fork PR 需要具备写权限的人类维护者对精确提交批准或显式入队。',
    pr_is_draft: '草稿 PR 不能进入合并队列，请先标记为 Ready for review。',
    pr_has_conflicts: '该 PR 存在合并冲突，请先解决冲突后再入队。',
    pr_not_open: '该 PR 当前不是开放状态，无法入队。',
    pull_request_not_found: '找不到该编号的 PR，请核对 PR 编号。',
  };
  if (map[code]) return map[code];
  return detail || readErrorText(err);
}

function projectMergeQueueCard(requiredChecksBridge) {
  const target = current, id = target.id, token = renderToken;
  const editable = target.canConfigure !== false;
  const host = element('section', '', 'card mq-card');
  host.dataset.testid = 'project-merge-queue-card';
  const live = () => current === target && renderToken === token && host.isConnected;

  let selectedBranch = (target.policy?.base_branch || '').trim() || 'main';
  let state = null;
  let draft = null;
  let flashMsg = '';
  let errorMsg = '';
  let busy = false;

  const syncDraftFromState = data => {
    const cfg = data?.config || {};
    const prInputKey = Object.keys(cfg.reverify_workflow_inputs || {})[0] || '';
    draft = {
      enabled: Boolean(cfg.enabled),
      validation_mode: cfg.validation_mode === 'pr_checks_reverify' ? 'pr_checks_reverify' : 'temp_branch',
      merge_method: cfg.merge_method || 'squash',
      timeout_minutes: String(cfg.timeout_minutes || 60),
      reverify_workflow: cfg.reverify_workflow || '',
      reverify_pr_input_key: prInputKey,
    };
  };

  let unsubscribeRequiredChecks = null;
  if (requiredChecksBridge?.onUpdated) {
    unsubscribeRequiredChecks = requiredChecksBridge.onUpdated(detail => {
      if (!live()) {
        unsubscribeRequiredChecks?.();
        unsubscribeRequiredChecks = null;
        return;
      }
      if (String(detail?.repositoryId || '') !== String(id)) return;
      if (String(detail?.baseBranch || '') !== selectedBranch) return;
      state = {
        ...(state || { base_branch: selectedBranch }),
        required_checks: Array.isArray(detail.items) ? detail.items : [],
      };
      draw();
    });
  }

  const load = async (branch = selectedBranch, probe = false) => {
    busy = true;
    errorMsg = '';
    try {
      const qs = new URLSearchParams();
      if (branch) qs.set('base_branch', branch);
      if (probe) qs.set('probe', '1');
      const data = await api(`/api/repositories/${id}/merge-queue?${qs.toString()}`);
      if (!live()) return;
      state = data;
      selectedBranch = data.base_branch || branch || 'main';
      syncDraftFromState(data);
    } catch (err) {
      if (!live()) return;
      errorMsg = mqErrorMessage(err);
    } finally {
      busy = false;
      if (live()) draw();
    }
  };

  const draw = () => {
    host.replaceChildren();
    const cfg = state?.config || {
      base_branch: selectedBranch,
      enabled: false,
      validation_mode: 'temp_branch',
      merge_method: 'squash',
      timeout_minutes: 60,
      reverify_workflow: '',
      reverify_workflow_inputs: {},
      paused: false,
      paused_reason: null,
    };

    // Header
    const header = element('div', '', 'mq-header');
    const titleGroup = element('div', '', 'mq-header-title');
    titleGroup.append(element('h2', '平台合并队列（私有仓）'));
    if (cfg.paused) {
      titleGroup.append(badge('已暂停', 'warning'));
    } else if (cfg.enabled) {
      titleGroup.append(badge('已启用 · 串行', 'info'));
    } else {
      titleGroup.append(badge('未启用', 'neutral'));
    }
    const headerActions = element('div', '', 'mq-header-actions');
    const probeBtn = button('检测仓库兼容', () => { flashMsg = ''; void load(selectedBranch, true); }, 'btn-secondary');
    probeBtn.dataset.testid = 'mq-probe-btn';
    probeBtn.disabled = busy;
    const refreshBtn = button('刷新状态', () => { flashMsg = ''; void load(selectedBranch, false); }, 'btn-text');
    refreshBtn.dataset.testid = 'mq-refresh-btn';
    refreshBtn.disabled = busy;
    headerActions.append(probeBtn, refreshBtn);
    header.append(titleGroup, headerActions);
    host.append(header);

    // Explanatory notice covering Free private repo boundary + security invariants + entry points
    const notice = element('div', '', 'mq-notice');
    notice.dataset.testid = 'mq-boundary-notice';
    const p1 = element('p', '');
    p1.append(
      element('strong', '适用场景与入队方式：'),
      '当私有仓没有 GitHub 原生 Merge Queue 时，默认由维护者控制是否入队（支持 PR 评论 /enqueue 与 /dequeue、飞书确认卡、或本页手动加入），入队后平台按序自动跑门禁并在通过后自动合入；若目标分支已启用 GitHub 原生队列则自动优先走原生队列。',
    );
    const p2 = element('p', '');
    p2.append(
      element('strong', '边界提醒：'),
      'GitHub Free 私有仓无法阻止有权限者在 GitHub 上直接合入或推送，但平台队列会在合入前检测主干变化并自动重验；修改 .github/workflows/ 的 PR 永不入队；Fork PR 必须先由人类维护者对当前精确提交批准或显式入队。',
    );
    notice.append(p1, p2);
    host.append(notice);

    if (!state && busy) {
      host.append(note('正在读取平台合并队列配置与状态…'));
      return;
    }

    // Probe summary if fetched
    if (state?.probe) {
      const strip = element('div', '', 'mq-probe-strip');
      strip.dataset.testid = 'mq-probe-result';
      if (state.probe.ok) {
        const nativeText = state.probe.native_queue_state === 'enabled'
          ? 'GitHub 原生队列已启用（本分支将自动优先走原生队列）'
          : state.probe.native_queue_state === 'disabled'
            ? '未启用 GitHub 原生队列（可启用平台队列）'
            : '原生队列状态不可读（合入将按安全策略拒绝）';
        const allowedText = (state.probe.allowed_methods || []).map(m => mqMethodLabels[m] || m).join('、') || '无';
        strip.append(
          badge(state.probe.native_queue_state === 'disabled' ? '适用平台队列' : '仓库探测结果', state.probe.native_queue_state === 'unknown' ? 'warning' : 'info'),
          element('span', `${nativeText} · 仓库允许合入方式：${allowedText}`),
        );
      } else {
        strip.append(badge('探测失败', 'warning'), element('span', state.probe.error || '无法读取 GitHub 仓库信息'));
      }
      host.append(strip);
    }

    // Warn administrators when `.github/workflows/` contains unrestricted `on: push` workflows (e.g. deploy workflows)
    // that will automatically fire whenever `temp_branch` mode pushes `launchpad-queue/**` branches.
    const unrestrictedPushWorkflows = Array.isArray(state?.validation?.unrestricted_push_workflows)
      ? state.validation.unrestricted_push_workflows
      : Array.isArray(state?.probe?.unrestricted_push_workflows)
        ? state.probe.unrestricted_push_workflows
        : [];
    if (unrestrictedPushWorkflows.length) {
      const warnBar = element('div', '', 'mq-paused-alert');
      warnBar.dataset.testid = 'mq-unrestricted-push-warning';
      const copy = element('div', '', 'mq-paused-copy');
      copy.append(
        element('strong', '注意：检测到不限分支的 push 工作流（临时分支验证时会一并触发）'),
        element(
          'span',
          `以下工作流未限定 push 分支过滤：${unrestrictedPushWorkflows.join('、')}。若包含自动部署或发布步骤，建议在工作流中限定 branches 或添加 branches-ignore: ['launchpad-queue/**']，或改用「PR 门禁复验模式」。`,
        ),
      );
      warnBar.append(copy);
      host.append(warnBar);
    }

    // Paused banner (e.g. triggered automatically by post-merge tree hash mismatch)
    if (cfg.paused) {
      const pausedBar = element('div', '', 'mq-paused-alert');
      pausedBar.dataset.testid = 'mq-paused-banner';
      const copy = element('div', '', 'mq-paused-copy');
      copy.append(
        element('strong', `分支 ${selectedBranch} 的合并队列已暂停`),
        element('span', cfg.paused_reason || '队列已暂停，请维护者核查主干状态后再恢复。'),
      );
      pausedBar.append(copy);
      if (editable) {
        const resumeBtn = button('恢复队列', async () => {
          busy = true; errorMsg = ''; flashMsg = ''; draw();
          try {
            const res = await api(`/api/repositories/${id}/merge-queue/resume`, 'POST', { base_branch: selectedBranch });
            if (!live()) return;
            state = res;
            syncDraftFromState(res);
            flashMsg = `已恢复 ${selectedBranch} 合并队列，正在推进排队中的 PR。`;
          } catch (err) {
            errorMsg = mqErrorMessage(err);
          } finally {
            busy = false;
            if (live()) draw();
          }
        }, 'btn-primary');
        resumeBtn.dataset.testid = 'mq-resume-btn';
        resumeBtn.disabled = busy;
        pausedBar.append(resumeBtn);
      }
      host.append(pausedBar);
    }

    // Configuration form
    const form = element('form', '', 'mq-form');
    form.dataset.testid = 'mq-config-form';
    const d = draft || {
      enabled: Boolean(cfg.enabled),
      validation_mode: cfg.validation_mode === 'pr_checks_reverify' ? 'pr_checks_reverify' : 'temp_branch',
      merge_method: cfg.merge_method || 'squash',
      timeout_minutes: String(cfg.timeout_minutes || 60),
      reverify_workflow: cfg.reverify_workflow || '',
      reverify_pr_input_key: Object.keys(cfg.reverify_workflow_inputs || {})[0] || '',
    };

    const topRow = element('div', '', 'mq-grid-2');
    const branchInput = input('base_branch', selectedBranch, { maxLength: 200, placeholder: 'main' });
    branchInput.dataset.testid = 'mq-base-branch-input';
    branchInput.disabled = !editable || busy;
    branchInput.addEventListener('change', () => {
      const nextBranch = branchInput.value.trim();
      if (nextBranch && nextBranch !== selectedBranch) {
        flashMsg = '';
        void load(nextBranch, false);
      }
    });
    const enabledToggle = checkbox('mq_enabled', Boolean(d.enabled), '为该目标分支启用 LaunchPad 平台合并队列');
    const enabledInput = enabledToggle.querySelector('input');
    enabledInput.dataset.testid = 'mq-enabled-checkbox';
    if (!editable || busy) enabledInput.disabled = true;
    enabledInput.addEventListener('change', () => { d.enabled = enabledInput.checked; });
    const toggleWrap = element('div', '', 'mq-toggle-row');
    toggleWrap.append(enabledToggle);
    topRow.append(field('目标分支', branchInput), toggleWrap);
    form.append(topRow);

    // Validation mode radio cards
    const modeFieldset = element('fieldset', '', 'mq-mode-fieldset');
    modeFieldset.append(element('legend', '验证模式'));
    const modeGrid = element('div', '', 'mq-mode-grid');
    const currentMode = d.validation_mode === 'pr_checks_reverify' ? 'pr_checks_reverify' : 'temp_branch';
    const modeOptions = [
      [
        'temp_branch',
        '临时分支组合验证（通用私有仓）',
        '将最新主干与 PR 合成提交推送到 launchpad-queue/<分支>/pr-<编号>-<提交> 触发 push 检查，不改动 PR 原分支；合入或移出后自动清理临时分支。',
      ],
      [
        'pr_checks_reverify',
        'PR 门禁复验模式（适配重 PR 上下文仓）',
        '不改 PR 分支，直接校验原 PR head_sha 上的必需检查（支持 Commit Status 如 Gate / Merge 与 Check Run）；主干前进后自动触发复验工作流待通过再合入。',
      ],
    ];
    for (const [val, title, desc] of modeOptions) {
      const label = element('label', '', 'mq-mode-option');
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'validation_mode';
      radio.value = val;
      radio.checked = currentMode === val;
      radio.disabled = !editable || busy;
      radio.dataset.testid = `mq-mode-${val}`;
      const copy = element('div', '', 'mq-mode-copy');
      copy.append(element('span', title, 'mq-mode-title'), element('span', desc, 'mq-mode-desc'));
      label.append(radio, copy);
      modeGrid.append(label);
    }
    modeFieldset.append(modeGrid);
    form.append(modeFieldset);

    // Merge method + timeout
    const secondRow = element('div', '', 'mq-grid-2');
    const methodSelect = document.createElement('select');
    methodSelect.name = 'merge_method';
    methodSelect.dataset.testid = 'mq-merge-method';
    methodSelect.disabled = !editable || busy;
    for (const [val, label] of Object.entries(mqMethodLabels)) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      if (val === (d.merge_method || 'squash')) opt.selected = true;
      methodSelect.append(opt);
    }
    methodSelect.addEventListener('change', () => { d.merge_method = methodSelect.value; });
    const timeoutInput = document.createElement('input');
    timeoutInput.type = 'number';
    timeoutInput.name = 'timeout_minutes';
    timeoutInput.min = '1';
    timeoutInput.max = '480';
    timeoutInput.value = String(d.timeout_minutes || 60);
    timeoutInput.dataset.testid = 'mq-timeout-minutes';
    timeoutInput.disabled = !editable || busy;
    timeoutInput.addEventListener('input', () => { d.timeout_minutes = timeoutInput.value; });
    secondRow.append(
      field('合入方式（核验仓库允许项）', methodSelect),
      field('单条验证超时（分钟，1–480）', timeoutInput),
    );
    form.append(secondRow);

    // Mode-specific helper panel
    const reverifyPanel = element('div', '', 'mq-reverify-panel');
    reverifyPanel.dataset.testid = 'mq-reverify-panel';
    const reverifyWfInput = input('reverify_workflow', d.reverify_workflow || '', {
      maxLength: 200,
      placeholder: '例如 pr-operations.yml（需含 workflow_dispatch）',
    });
    reverifyWfInput.dataset.testid = 'mq-reverify-workflow';
    reverifyWfInput.disabled = !editable || busy;
    reverifyWfInput.addEventListener('input', () => { d.reverify_workflow = reverifyWfInput.value; });
    const reverifyInputName = input('reverify_pr_input_key', d.reverify_pr_input_key || '', {
      maxLength: 80,
      placeholder: '如 pr_number（自动填入 {{pr_number}}）',
    });
    reverifyInputName.dataset.testid = 'mq-reverify-input-key';
    reverifyInputName.disabled = !editable || busy;
    reverifyInputName.addEventListener('input', () => { d.reverify_pr_input_key = reverifyInputName.value; });
    const reverifyGrid = element('div', '', 'mq-grid-2');
    reverifyGrid.append(
      field('主干前进后的复验工作流（可选）', reverifyWfInput),
      field('复验工作流 PR 参数名（可选）', reverifyInputName),
    );
    reverifyPanel.append(
      reverifyGrid,
      note('主干未前进且原 PR 必需检查已绿灯时可直接按设定方式合入；主干前进后将自动派发上述工作流并等待新基线下的必需检查刷新通过（复验工作流须将结果回写到原 PR 的 head_sha，且 Commit Status 须经 target_url 关联新 Actions 运行或在 description/target_url 包含新主干 SHA）。'),
    );
    reverifyPanel.hidden = currentMode !== 'pr_checks_reverify';

    const tempBranchHint = note('临时分支模式开启前会自动检查目标分支 .github/workflows/ 是否存在监听 launchpad-queue/** 的 push 工作流，确保组合提交会被 CI 验证。');
    tempBranchHint.hidden = currentMode !== 'temp_branch';

    form.append(reverifyPanel, tempBranchHint);
    modeGrid.addEventListener('change', () => {
      const val = form.elements.validation_mode.value;
      d.validation_mode = val;
      reverifyPanel.hidden = val !== 'pr_checks_reverify';
      tempBranchHint.hidden = val !== 'temp_branch';
    });

    // Required checks box (read-only mirror of the unified Required Checks card above; never sent on queue config saves)
    const activeChecks = Array.isArray(state?.required_checks) ? state.required_checks : [];
    const checksBox = element('div', '', 'mq-checks-box');
    checksBox.dataset.testid = 'mq-required-checks-box';
    const checksHead = element('div', '', 'mq-checks-head');
    const checksHeadCopy = element('div', '', 'mq-checks-head-copy');
    checksHeadCopy.append(
      element('h3', `必需检查清单（已生效 ${activeChecks.length} 项）`),
      element('span', '与上方「必需检查（门禁配置）」共用同一份配置（仅此处只读引用，保存队列参数不会覆盖必需检查）', 'muted'),
    );
    const editChecksBtn = button(
      editable ? '前往上方配置必需检查 ↑' : '查看上方必需检查 ↑',
      () => {
        if (requiredChecksBridge?.focusBranch) {
          requiredChecksBridge.focusBranch(selectedBranch);
        } else {
          document.querySelector('[data-testid="project-required-checks-card"]')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        }
      },
      'btn-secondary',
    );
    editChecksBtn.dataset.testid = 'mq-edit-required-checks-btn';
    checksHead.append(checksHeadCopy, editChecksBtn);
    checksBox.append(checksHead);

    const renderSelectedChips = () => {
      const list = element('ul', '', 'mq-chip-list');
      list.dataset.testid = 'mq-selected-checks';
      if (!activeChecks.length) {
        const empty = element('li', `分支 ${selectedBranch} 尚未配置必需检查（开启队列前请先在上方「必需检查（门禁配置）」卡片中同步或勾选至少 1 项）。`, 'muted');
        list.append(empty);
        return list;
      }
      for (const item of activeChecks) {
        const key = String(item.check_key || '');
        const isStatus = key.startsWith('status:');
        const isCheck = key.startsWith('check:');
        const isGitHubSynced = item.source === 'github_ruleset' || item.source === 'github_protection';
        const kindLabel = isStatus
          ? 'Commit Status'
          : isCheck
            ? 'Check Run'
            : isGitHubSynced
              ? 'GitHub 同步'
              : '通用检查';
        const kindClass = isStatus || isGitHubSynced ? 'mq-chip-kind-status' : 'mq-chip-kind-check';
        const li = element('li', '', 'mq-chip');
        li.dataset.checkKey = key;
        li.append(
          element('span', kindLabel, 'mq-chip-kind ' + kindClass),
          element('span', item.display_name || key, 'mq-chip-name'),
        );
        list.append(li);
      }
      return list;
    };
    checksBox.append(renderSelectedChips());
    form.append(checksBox);

    // Save / pause actions
    if (editable) {
      const actionsRow = element('div', '', 'mq-actions-row');
      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'btn-primary';
      saveBtn.textContent = '保存队列配置';
      saveBtn.dataset.testid = 'mq-save-btn';
      saveBtn.disabled = busy;
      actionsRow.append(saveBtn);
      if (cfg.enabled && !cfg.paused) {
        const pauseBtn = button('暂停队列', async () => {
          busy = true; errorMsg = ''; flashMsg = ''; draw();
          try {
            const res = await api(`/api/repositories/${id}/merge-queue/pause`, 'POST', {
              base_branch: selectedBranch,
              reason: '已由项目管理员手动暂停。',
            });
            if (!live()) return;
            state = res;
            syncDraftFromState(res);
            flashMsg = `已暂停 ${selectedBranch} 合并队列（已进入合入中的 PR 会安全收尾，其余等待恢复）。`;
          } catch (err) {
            errorMsg = mqErrorMessage(err);
          } finally {
            busy = false;
            if (live()) draw();
          }
        }, 'btn-secondary');
        pauseBtn.dataset.testid = 'mq-pause-btn';
        pauseBtn.disabled = busy;
        actionsRow.append(pauseBtn);
      }
      form.append(actionsRow);
    }

    form.addEventListener('submit', async ev => {
      ev.preventDefault();
      if (!editable || busy) return;
      const nextBranch = form.elements.base_branch.value.trim() || selectedBranch;
      const nextEnabled = form.elements.mq_enabled.checked;
      const nextMode = form.elements.validation_mode.value === 'pr_checks_reverify' ? 'pr_checks_reverify' : 'temp_branch';
      const nextMethod = form.elements.merge_method.value || 'squash';
      const nextTimeout = Number(form.elements.timeout_minutes.value || 60);
      const nextReverifyWf = form.elements.reverify_workflow.value.trim() || null;
      const nextInputKey = form.elements.reverify_pr_input_key.value.trim();
      const nextInputs = nextInputKey ? { [nextInputKey]: '{{pr_number}}' } : {};

      busy = true; errorMsg = ''; flashMsg = ''; draw();
      try {
        const res = await api(`/api/repositories/${id}/merge-queue/config`, 'PUT', {
          base_branch: nextBranch,
          enabled: nextEnabled,
          validation_mode: nextMode,
          merge_method: nextMethod,
          timeout_minutes: nextTimeout,
          reverify_workflow: nextReverifyWf,
          reverify_workflow_inputs: nextInputs,
        });
        if (!live()) return;
        state = res;
        selectedBranch = res.base_branch || nextBranch;
        syncDraftFromState(res);
        flashMsg = nextEnabled
          ? `已保存并启用 ${selectedBranch} 平台合并队列（${mqModeLabels[nextMode]}）。`
          : `已保存 ${selectedBranch} 平台合并队列配置（当前未启用）。`;
      } catch (err) {
        errorMsg = mqErrorMessage(err);
      } finally {
        busy = false;
        if (live()) draw();
      }
    });

    host.append(form);

    if (flashMsg) {
      const ok = element('p', flashMsg, 'view-success');
      ok.setAttribute('role', 'status');
      ok.dataset.testid = 'mq-flash';
      host.append(ok);
    }
    if (errorMsg) {
      const errNode = element('p', errorMsg, 'view-error');
      errNode.setAttribute('role', 'alert');
      errNode.dataset.testid = 'mq-error';
      host.append(errNode);
    }

    // Live active queue + recent history section
    const queueSection = element('div', '', 'mq-queue-section');
    const activeEntries = Array.isArray(state?.active_entries) ? state.active_entries : [];
    const recentEntries = Array.isArray(state?.recent_entries) ? state.recent_entries : [];

    const qHead = element('div', '', 'mq-queue-head');
    qHead.append(element('h3', `当前队列状态（${activeEntries.length} 条进行中）`));
    if (editable && cfg.enabled && !cfg.paused) {
      const manualForm = element('form', '', 'mq-manual-enqueue');
      manualForm.dataset.testid = 'mq-manual-enqueue-form';
      const prInput = document.createElement('input');
      prInput.type = 'number';
      prInput.min = '1';
      prInput.placeholder = '输入 PR 编号';
      prInput.setAttribute('aria-label', '手动入队 PR 编号');
      prInput.dataset.testid = 'mq-enqueue-pr-input';
      prInput.disabled = busy;
      const enqBtn = document.createElement('button');
      enqBtn.type = 'submit';
      enqBtn.className = 'btn-secondary';
      enqBtn.textContent = '加入队列';
      enqBtn.dataset.testid = 'mq-enqueue-btn';
      enqBtn.disabled = busy;
      manualForm.append(prInput, enqBtn);
      manualForm.addEventListener('submit', async ev => {
        ev.preventDefault();
        const prNum = Number(prInput.value);
        if (!Number.isSafeInteger(prNum) || prNum < 1) return;
        busy = true; errorMsg = ''; flashMsg = ''; draw();
        try {
          const res = await api(`/api/repositories/${id}/merge-queue/entries`, 'POST', { pr_number: prNum });
          if (!live()) return;
          flashMsg = res.already_queued
            ? `PR #${prNum} 已在队列第 ${res.position} 位。`
            : `已将 PR #${prNum} 加入队列（第 ${res.position} 位）。`;
          await load(selectedBranch, false);
        } catch (err) {
          errorMsg = mqErrorMessage(err);
          busy = false;
          if (live()) draw();
        }
      });
      qHead.append(manualForm);
    }
    queueSection.append(qHead);

    if (!activeEntries.length) {
      queueSection.append(element('p', `目标分支 ${selectedBranch} 当前没有排队中的 PR。`, 'mq-empty'));
    } else {
      const queuedEntries = activeEntries.filter(e => e.state === 'queued');
      const list = element('ul', '', 'mq-entry-list');
      list.dataset.testid = 'mq-active-list';
      activeEntries.forEach((entry, idx) => {
        const li = element('li', '', 'mq-entry-item');
        li.dataset.testid = `mq-entry-${entry.pr_number}`;
        const main = element('div', '', 'mq-entry-main');
        const titleRow = element('div', '', 'mq-entry-title-row');
        titleRow.append(element('span', `#${idx + 1}`, 'mq-entry-rank'));
        const prLabel = `PR #${entry.pr_number}${entry.pr_title ? ' · ' + entry.pr_title : ''}`;
        if (entry.pr_url && /^https:\/\//.test(entry.pr_url)) {
          titleRow.append(link(entry.pr_url, prLabel, 'mq-entry-link'));
        } else {
          titleRow.append(element('span', prLabel, 'mq-entry-link'));
        }
        if (entry.is_fork) {
          titleRow.append(badge('Fork · 维护者已放行', 'info'));
        }
        main.append(titleRow);

        const meta = element('div', '', 'mq-entry-meta');
        meta.append(
          element('span', '锁定提交 '),
          element('code', String(entry.locked_head_sha || '').slice(0, 12)),
          element('span', `· ${mqModeLabels[entry.validation_mode] || entry.validation_mode}`),
          element('span', `· ${mqMethodLabels[entry.merge_method] || entry.merge_method}`),
          element('span', `· ${mqEntrySourceLabel(entry)}`),
        );
        if (entry.temp_branch) {
          meta.append(element('span', '· 临时分支 '), element('code', entry.temp_branch));
        }
        main.append(meta);

        const side = element('div', '', 'mq-entry-side');
        const [stLabel, stTone] = mqStateBadges[cfg.paused && entry.state !== 'merging' ? 'paused' : entry.state] || [entry.state, 'neutral'];
        side.append(badge(stLabel, stTone));
        if (editable) {
          if (entry.state === 'queued' && queuedEntries.length >= 2) {
            const qIdx = queuedEntries.findIndex(q => q.id === entry.id);
            const reorderGroup = element('div', '', 'mq-reorder-group');
            const makeReorderBtn = (label, dir, disabled) => {
              const btn = button(label, async () => {
                busy = true; errorMsg = ''; flashMsg = ''; draw();
                try {
                  const res = await api(`/api/repositories/${id}/merge-queue/entries/${encodeURIComponent(entry.id)}/reorder`, 'POST', { direction: dir });
                  if (!live()) return;
                  state = res;
                  syncDraftFromState(res);
                  flashMsg = `已调整 PR #${entry.pr_number} 排队顺序（当前第 ${res.new_rank || idx + 1} 位）。`;
                } catch (err) {
                  errorMsg = mqErrorMessage(err);
                } finally {
                  busy = false;
                  if (live()) draw();
                }
              }, 'quiet mq-reorder-btn');
              btn.dataset.testid = `mq-reorder-${dir}-${entry.pr_number}`;
              btn.disabled = busy || disabled;
              return btn;
            };
            reorderGroup.append(
              makeReorderBtn('置顶', 'top', qIdx <= 0),
              makeReorderBtn('上移', 'up', qIdx <= 0),
              makeReorderBtn('下移', 'down', qIdx < 0 || qIdx >= queuedEntries.length - 1),
            );
            side.append(reorderGroup);
          }
          const removeBtn = button('移出队列', async () => {
            busy = true; errorMsg = ''; flashMsg = ''; draw();
            try {
              await api(`/api/repositories/${id}/merge-queue/entries/${encodeURIComponent(entry.id)}`, 'DELETE');
              if (!live()) return;
              flashMsg = `已将 PR #${entry.pr_number} 移出合并队列。`;
              await load(selectedBranch, false);
            } catch (err) {
              errorMsg = mqErrorMessage(err);
              busy = false;
              if (live()) draw();
            }
          }, 'btn-text');
          removeBtn.dataset.testid = `mq-remove-${entry.pr_number}`;
          removeBtn.disabled = busy || entry.state === 'merging';
          if (entry.state === 'merging') {
            removeBtn.title = '正在执行合入，暂不可移出队列';
          }
          side.append(removeBtn);
        }
        li.append(main, side);
        list.append(li);
      });
      queueSection.append(list);
    }

    // Recent finished entries
    if (recentEntries.length) {
      const fold = element('details', '', 'mq-recent-fold');
      fold.dataset.testid = 'mq-recent-fold';
      fold.append(element('summary', `近期合入与移出记录（最近 ${recentEntries.length} 条）`));
      const recentList = element('ul', '', 'mq-entry-list');
      for (const entry of recentEntries.slice(0, 12)) {
        const li = element('li', '', 'mq-entry-item');
        const main = element('div', '', 'mq-entry-main');
        const titleRow = element('div', '', 'mq-entry-title-row');
        const prLabel = `PR #${entry.pr_number}${entry.pr_title ? ' · ' + entry.pr_title : ''}`;
        if (entry.pr_url && /^https:\/\//.test(entry.pr_url)) {
          titleRow.append(link(entry.pr_url, prLabel, 'mq-entry-link'));
        } else {
          titleRow.append(element('span', prLabel, 'mq-entry-link'));
        }
        main.append(titleRow);
        const meta = element('div', '', 'mq-entry-meta');
        meta.append(
          element('span', '提交 '),
          element('code', String(entry.locked_head_sha || '').slice(0, 12)),
        );
        if (entry.merge_commit_sha) {
          meta.append(element('span', '· 合入提交 '), element('code', String(entry.merge_commit_sha).slice(0, 12)));
        }
        if (entry.finished_at) {
          meta.append(element('span', `· ${mqFormatTime(entry.finished_at)}`));
        }
        main.append(meta);
        if (entry.failure_reason) {
          main.append(element('p', entry.failure_reason, 'mq-entry-reason'));
        }
        const side = element('div', '', 'mq-entry-side');
        const [stLabel, stTone] = mqStateBadges[entry.state] || [entry.state, 'neutral'];
        side.append(badge(stLabel, stTone));
        li.append(main, side);
        recentList.append(li);
      }
      fold.append(recentList);
      queueSection.append(fold);
    }

    host.append(queueSection);
  };

  draw();
  void load(selectedBranch, false);
  return host;
}
