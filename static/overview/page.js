// Repository Overview & Daily Caretaking console view (#1564).
// Mounted as the default tab (`#/projects/:id/overview`) inside static/workspace.js.
// Strict CSP: zero inline styles/scripts; all tokens via static/shell.css + static/overview.css.

const CARETAKING_SEVERITY_META = {
  high: ['高优先级', 'danger'],
  medium: ['中优先级', 'warning'],
  low: ['低优先级', ''],
};

const CARETAKING_HEALTH_META = {
  on_track: ['正常推进', 'success'],
  at_risk: ['存在风险', 'warning'],
  blocked: ['受阻', 'danger'],
  achieved: ['已达成', 'success'],
};

const CARETAKING_GOAL_STATUS_META = {
  active: ['进行中', 'info'],
  paused: ['已暂停', 'warning'],
  achieved: ['已达成', 'success'],
  archived: ['已归档', ''],
};

const CARETAKING_FINDING_STATE_META = {
  open: ['待处理', 'warning'],
  adopted: ['已采纳', 'info'],
  snoozed: ['已延后', ''],
  dismissed: ['已忽略', ''],
  resolved: ['已解决', 'success'],
};

const CARETAKING_LINK_SOURCE_LABELS = {
  manual: '手动钉住',
  agent_created: '助手创建',
  agent_detected: '自动发现',
};

function caretakingGithubObjectUrl(repoFullName, objectType, objectRef) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repoFullName || '')) return null;
  if (objectType === 'issue' && /^\d+$/.test(String(objectRef))) {
    return `https://github.com/${repoFullName}/issues/${objectRef}`;
  }
  if (objectType === 'pr' && /^\d+$/.test(String(objectRef))) {
    return `https://github.com/${repoFullName}/pull/${objectRef}`;
  }
  if (objectType === 'commit' && /^[a-f0-9]{7,40}$/i.test(String(objectRef))) {
    return `https://github.com/${repoFullName}/commit/${objectRef}`;
  }
  if (objectType === 'release' && objectRef) {
    return `https://github.com/${repoFullName}/releases/tag/${encodeURIComponent(String(objectRef))}`;
  }
  return null;
}

function formatLinkLabel(link) {
  const prefix = link.object_type === 'pr' ? 'PR #' : link.object_type === 'issue' ? 'Issue #' : `${link.object_type}: `;
  const stateMap = { open: '开放', merged: '已合入', closed: '已关闭' };
  const stateLabel = link.object_state ? ` · ${stateMap[link.object_state] || link.object_state}` : '';
  return `${prefix}${link.object_ref}${stateLabel}`;
}

function createOverviewPublicBoard({ repositoryId, alive, onRevoke }) {
  const section = element('section', '', 'overview-public-board');
  section.setAttribute('aria-labelledby', 'overview-public-board-title');
  const heading = element('h2', '公开看板');
  heading.id = 'overview-public-board-title';
  const status = element('span', '');
  status.setAttribute('role', 'status');
  status.append(badge('正在读取状态', 'info'));
  const header = element('div', '', 'overview-public-board-heading');
  header.append(heading, status);
  const address = element('div', '', 'overview-public-board-address');
  const content = element('div', '', 'overview-public-board-content');
  content.append(header, address);
  const actionWrap = element('div', '', 'actions');
  const editorLink = element('a', '', 'button-link btn-secondary');
  editorLink.href = `#/projects/${encodeURIComponent(repositoryId)}/board-editor`;
  editorLink.dataset.testid = 'overview-board-open-editor';
  const settings = element('a', '', 'button-link btn-secondary');
  settings.href = `#/projects/${encodeURIComponent(repositoryId)}/integrations?tab=board`;
  actionWrap.append(editorLink, settings);
  section.append(content);

  async function load() {
    try {
      const { board, can_configure } = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/board`);
      if (!alive()) return;

      editorLink.textContent = can_configure ? '可视化编辑公开看板' : '预览公开看板';
      settings.textContent = can_configure ? '看板设置' : '查看看板设置';
      if (!actionWrap.isConnected) section.append(actionWrap);
      address.replaceChildren();
      if (!board.enabled) {
        status.replaceChildren(badge('已关闭', 'info'));
      } else if (board.state === 'published' && board.url) {
        status.replaceChildren(badge('已启用', 'success'));
        address.append(link(board.url, board.url));
      } else {
        status.replaceChildren(badge('已启用 · 暂不可用', 'warning'));
        address.append(element('span', board.state === 'origin_required'
          ? '待配置独立看板域名'
          : board.state === 'collecting' ? '等待首次采集' : '访问地址暂不可用', 'muted'));
      }
    } catch (err) {
      if (!alive() || onRevoke(err)) return;
      status.replaceChildren(badge('状态读取失败', 'warning'));
      address.replaceChildren(element('span', '可用「刷新总览」重试', 'muted'));
    }
  }

  return { section, load };
}

function createCaretakingOverviewController({
  repositoryId,
  container,
  alive,
  onRevoke,
  onLiveCapacity,
  onSummaryBadge,
  onPublicBoardUrl,
}) {
  const state = {
    data: null,
    statusSnapshot: null,
    loading: false,
    error: null,
    feedback: null, // { tone: 'info' | 'warning' | 'error', text: string }
    selectedDimension: null,
    findingFilter: 'open', // 'open' | 'adopted' | 'suppressed' | 'all'
    goalStatusFilter: 'active', // 'active' | 'paused' | 'achieved' | 'archived' | 'all'
    expandedGoalId: null,
    goalDetails: new Map(), // goalId -> detail payload
    goalDetailLoading: new Set(),
    showSettings: false,
    showNewGoal: false,
    editingGoalId: null,
    dismissingFingerprint: null,
    submitting: false,
    lastKey: null,
    reqSeq: 0,
  };

  function statusKeyOf(overviewOrStatus) {
    if (!overviewOrStatus) return null;
    const latestId = overviewOrStatus.latest_run_id !== undefined
      ? overviewOrStatus.latest_run_id
      : (overviewOrStatus.latest_run?.id ?? null);
    const goalsRev = overviewOrStatus.goals_revision !== undefined
      ? overviewOrStatus.goals_revision
      : (overviewOrStatus.settings?.goals_revision ?? null);
    const settingsRev = overviewOrStatus.settings_revision !== undefined
      ? overviewOrStatus.settings_revision
      : (overviewOrStatus.settings?.revision ?? null);
    return `${latestId || ''}:${goalsRev || ''}:${settingsRev || ''}`;
  }

  function setFeedback(tone, text) {
    state.feedback = text ? { tone, text } : null;
    render();
  }

  async function loadFull({ preserveFeedback = false } = {}) {
    const seq = ++state.reqSeq;
    state.loading = !state.data;
    if (!preserveFeedback) state.error = null;
    if (!state.data) render();
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/overview`);
      if (!alive() || seq !== state.reqSeq) return;
      state.data = data;
      state.loading = false;
      state.error = null;
      state.lastKey = statusKeyOf(data);
      if (data.live && typeof onLiveCapacity === 'function') onLiveCapacity(data.live);
      if (typeof onSummaryBadge === 'function') {
        const score = data.latest_run?.overall_score;
        onSummaryBadge(typeof score === 'number' ? String(score) : '—');
      }
      if (typeof onPublicBoardUrl === 'function') {
        onPublicBoardUrl(data.public_board_url || null);
      }
      // Refresh expanded goal detail if open and goal still exists
      if (state.expandedGoalId && (data.goals || []).some(g => g.id === state.expandedGoalId)) {
        void loadGoalDetail(state.expandedGoalId, { silent: true });
      }
      render();
    } catch (err) {
      if (!alive() || seq !== state.reqSeq) return;
      if (typeof onRevoke === 'function' && onRevoke(err)) return;
      state.loading = false;
      state.error = err;
      render();
    }
  }

  /**
   * Lightweight 5-second background poll: strictly hits ONLY GET /api/repositories/:id/overview/status
   * (zero disk JSON reads). Triggers loadFull() only when latest_run_id / goals_revision / settings_revision changed.
   */
  async function pollStatus() {
    if (!alive()) return;
    if (!state.data) {
      await loadFull();
      return;
    }
    try {
      const st = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/overview/status`);
      if (!alive()) return;
      state.statusSnapshot = st;
      if (st.live && typeof onLiveCapacity === 'function') onLiveCapacity(st.live);
      const nextKey = statusKeyOf(st);
      const prevActiveId = state.data.active_run?.id ?? null;
      const nextActiveId = st.active_run?.id ?? null;
      const prevActiveStatus = state.data.active_run?.status ?? null;
      const nextActiveStatus = st.active_run?.status ?? null;
      if (nextKey !== state.lastKey) {
        await loadFull({ preserveFeedback: true });
        return;
      }
      if (prevActiveId !== nextActiveId || prevActiveStatus !== nextActiveStatus) {
        state.data = { ...state.data, active_run: st.active_run };
        render();
      }
    } catch (err) {
      if (!alive()) return;
      if (typeof onRevoke === 'function' && onRevoke(err)) return;
      // Non-fatal poll error: keep last rendered view intact without clearing user forms.
    }
  }

  async function loadGoalDetail(goalId, { silent = false } = {}) {
    if (!silent) {
      state.goalDetailLoading.add(goalId);
      render();
    }
    try {
      const detail = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/overview/goals/${encodeURIComponent(goalId)}`);
      if (!alive()) return;
      state.goalDetails.set(goalId, detail);
    } catch (err) {
      if (!alive()) return;
      if (typeof onRevoke === 'function' && onRevoke(err)) return;
      if (!silent) setFeedback('error', `读取目标详情失败：${readErrorText(err)}`);
    } finally {
      state.goalDetailLoading.delete(goalId);
      if (alive()) render();
    }
  }

  async function handleEvaluateNow() {
    if (state.submitting) return;
    state.submitting = true;
    render();
    try {
      const res = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/overview/evaluate`, 'POST', {
        reason: '控制台手动发起仓库概览评估',
      });
      if (!alive()) return;
      if (res.already_running) {
        setFeedback('info', '已有正在排队或执行中的仓库概览评估，无需重复发起。');
      } else {
        setFeedback('info', '已提交仓库概览评估任务，完成后页面将自动更新。');
      }
      await loadFull({ preserveFeedback: true });
    } catch (err) {
      if (!alive()) return;
      if (typeof onRevoke === 'function' && onRevoke(err)) return;
      setFeedback('error', `发起评估失败：${readErrorText(err)}`);
    } finally {
      state.submitting = false;
      if (alive()) render();
    }
  }

  async function handleAdoptFinding(finding) {
    if (state.submitting) return;
    state.submitting = true;
    render();
    try {
      const res = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/overview/goals`, 'POST', {
        kind: 'improvement',
        dimension_key: finding.dimension || null,
        title: finding.title,
        description: [finding.detail, finding.suggestion ? `建议：${finding.suggestion}` : ''].filter(Boolean).join('\n\n'),
        criteria: finding.suggestion ? [finding.suggestion] : [],
        finding_fingerprint: finding.fingerprint,
        source_run_id: state.data?.latest_run?.id ?? null,
        source_evidence: Array.isArray(finding.evidence) ? finding.evidence : [],
      });
      if (!alive()) return;
      setFeedback('info', res.created ? `已采纳为内部改进目标「${res.goal.title}」。` : `该发现已关联到目标「${res.goal.title}」。`);
      await loadFull({ preserveFeedback: true });
    } catch (err) {
      if (!alive()) return;
      if (typeof onRevoke === 'function' && onRevoke(err)) return;
      setFeedback('error', `采纳为目标失败：${readErrorText(err)}`);
    } finally {
      state.submitting = false;
      if (alive()) render();
    }
  }

  async function handleDiscussFinding(finding, dimNameMap) {
    if (state.submitting || typeof openManagementRequest !== 'function') return;
    const repoName = state.data?.repository_full_name || '';
    const goal = finding.goal_id
      ? (state.data?.goals || []).find(g => g.id === finding.goal_id) || { id: finding.goal_id }
      : null;
    const prompt = buildCaretakingFindingDiscussionPrompt(finding, repoName, {
      dimensionLabel: dimNameMap?.[finding.dimension] || finding.dimension || '',
      runId: state.data?.latest_run?.id ?? null,
      goal,
    });
    const topicKey = typeof buildCaretakingFindingTopicKey === 'function'
      ? buildCaretakingFindingTopicKey(finding)
      : null;
    const conversationTitle = typeof buildCaretakingFindingConversationTitle === 'function'
      ? buildCaretakingFindingConversationTitle(finding)
      : null;
    try {
      // #1123: prefill composer only; never auto-adopt as a goal or auto-send without human confirmation.
      // Default to a dedicated new conversation per finding; resume it if already discussed before.
      await openManagementRequest(repositoryId, prompt, {
        newConversation: true,
        topicKey,
        title: conversationTitle,
      });
    } catch (err) {
      if (!alive()) return;
      if (typeof onRevoke === 'function' && onRevoke(err)) return;
      setFeedback('error', `打开管理助手失败：${readErrorText(err)}`);
    }
  }

  async function handleFindingState(finding, payload, successText) {
    if (state.submitting) return;
    state.submitting = true;
    render();
    try {
      await api(
        `/api/repositories/${encodeURIComponent(repositoryId)}/overview/findings/${encodeURIComponent(finding.fingerprint)}`,
        'PATCH',
        {
          ...payload,
          primary_ref: finding.primary_ref,
          dimension_key: finding.dimension,
        },
      );
      if (!alive()) return;
      state.dismissingFingerprint = null;
      setFeedback('info', successText);
      await loadFull({ preserveFeedback: true });
    } catch (err) {
      if (!alive()) return;
      if (typeof onRevoke === 'function' && onRevoke(err)) return;
      setFeedback('error', `更新发现状态失败：${readErrorText(err)}`);
    } finally {
      state.submitting = false;
      if (alive()) render();
    }
  }

  async function handleGoalStatus(goal, nextStatus) {
    if (state.submitting) return;
    state.submitting = true;
    render();
    try {
      await api(`/api/repositories/${encodeURIComponent(repositoryId)}/overview/goals/${encodeURIComponent(goal.id)}`, 'PATCH', {
        status: nextStatus,
        expected_revision: goal.revision,
      });
      if (!alive()) return;
      const label = CARETAKING_GOAL_STATUS_META[nextStatus]?.[0] || nextStatus;
      setFeedback('info', `已将目标「${goal.title}」状态更新为${label}。`);
      await loadFull({ preserveFeedback: true });
    } catch (err) {
      if (!alive()) return;
      if (typeof onRevoke === 'function' && onRevoke(err)) return;
      setFeedback('error', `更新目标状态失败：${readErrorText(err)}`);
    } finally {
      state.submitting = false;
      if (alive()) render();
    }
  }

  async function handleDeleteGoal(goal) {
    const ok = await askConfirm({
      title: `删除目标「${goal.title}」？`,
      body: ['删除后将移除该目标的定义与关联记录；若该目标由某条发现采纳而来，对应发现将重新回到待处理状态。'],
      action: '删除目标',
      danger: true,
    });
    if (!ok || !alive()) return;
    state.submitting = true;
    render();
    try {
      await api(`/api/repositories/${encodeURIComponent(repositoryId)}/overview/goals/${encodeURIComponent(goal.id)}`, 'DELETE', {});
      if (!alive()) return;
      if (state.expandedGoalId === goal.id) state.expandedGoalId = null;
      if (state.editingGoalId === goal.id) state.editingGoalId = null;
      state.goalDetails.delete(goal.id);
      setFeedback('info', `已删除目标「${goal.title}」。`);
      await loadFull({ preserveFeedback: true });
    } catch (err) {
      if (!alive()) return;
      if (typeof onRevoke === 'function' && onRevoke(err)) return;
      setFeedback('error', `删除目标失败：${readErrorText(err)}`);
    } finally {
      state.submitting = false;
      if (alive()) render();
    }
  }

  function renderHeaderCard(data) {
    const cardEl = element('section', '', 'overview-header-card');
    const latestRun = data.latest_run;
    const snap = latestRun?.snapshot || null;
    const activeRun = data.active_run;
    const perms = data.permissions || {};
    const settings = data.settings || { enabled: true, target_scores: {}, revision: 1 };
    const boundSchedule = data.bound_schedule || null;

    const topRow = element('div', '', 'overview-header-top');

    // Score & meta
    const scoreWrap = element('div', '', 'overview-score-wrap');
    scoreWrap.append(element('p', '项目体检 · 六维工程成熟度与路线图', 'overview-eyebrow'));
    const scoreBlock = element('div', '', 'overview-score-block');
    const scoreText = typeof latestRun?.overall_score === 'number' ? `${latestRun.overall_score} 分` : '暂无评分';
    const scoreVal = element('strong', scoreText, 'overview-score-value');
    scoreVal.dataset.testid = 'caretaking-overall-score';
    scoreBlock.append(scoreVal);

    if (typeof latestRun?.overall_score === 'number') {
      const lvl = latestRun.overall_score >= 85 ? 5 : latestRun.overall_score >= 70 ? 4 : latestRun.overall_score >= 55 ? 3 : latestRun.overall_score >= 40 ? 2 : 1;
      scoreBlock.append(badge(CARETAKING_LEVEL_LABELS[lvl], lvl >= 4 ? 'success' : lvl === 3 ? 'info' : 'warning'));
    }

    const meta = element('div', '', 'overview-score-meta');
    if (latestRun?.finished_at || latestRun?.created_at) {
      meta.append(element('span', `最近评估：${timestamp(latestRun.finished_at || latestRun.created_at)}`));
    } else {
      meta.append(element('span', '尚未完成首次仓库健康度评估'));
    }
    if (latestRun?.base_branch) {
      const shaPart = latestRun.head_sha ? ` (${String(latestRun.head_sha).slice(0, 7)})` : '';
      meta.append(element('span', `基准分支：${latestRun.base_branch}${shaPart}`));
    }
    if (boundSchedule) {
      const schedText = boundSchedule.state === 'active'
        ? `定时看护：${boundSchedule.name || '已配置'}${boundSchedule.cron ? ` (${boundSchedule.cron})` : ''}`
        : `定时看护：${boundSchedule.state}`;
      meta.append(element('span', schedText));
    } else {
      meta.append(element('span', '未绑定定时看护计划'));
    }
    scoreBlock.append(meta);
    scoreWrap.append(scoreBlock);

    // Header actions
    const actions = element('div', '', 'overview-header-actions');
    if (perms.can_write_tasks) {
      const evalBtn = button(
        activeRun ? (activeRun.status === 'running' ? '评估进行中…' : '评估排队中…') : '立即评估',
        () => void handleEvaluateNow(),
        'btn-primary',
      );
      evalBtn.dataset.testid = 'caretaking-evaluate-now';
      evalBtn.disabled = Boolean(activeRun) || state.submitting || settings.enabled === false;
      actions.append(evalBtn);
    }
    if (perms.can_configure) {
      const settingsBtn = button(
        state.showSettings ? '收起目标分与设置' : '目标分与看护设置',
        () => {
          state.showSettings = !state.showSettings;
          render();
        },
        'quiet',
      );
      settingsBtn.dataset.testid = 'caretaking-settings-toggle';
      actions.append(settingsBtn);
    }
    const schedLink = consoleLink(`#/projects/${encodeURIComponent(repositoryId)}/schedules`, '定时任务与通知 →');
    schedLink.classList.add('workbench-quick-link');
    actions.append(schedLink);

    topRow.append(scoreWrap, actions);
    cardEl.append(topRow);

    if (snap?.overall_summary) {
      cardEl.append(element('p', snap.overall_summary, 'overview-summary-text'));
    } else if (!latestRun) {
      cardEl.append(element('p', '点击「立即评估」或在「定时任务与通知」套用仓库概览看护模板后，系统将基于可信基准分支只读分析文档、开发体验、架构、测试、CI 与安全 6 个维度，并自动追踪路线图目标进展。', 'muted'));
    }

    // Active run / disabled / corrupt / feedback banners
    if (settings.enabled === false) {
      const disabledBanner = element('div', '', 'overview-status-banner is-warning');
      disabledBanner.append(element('span', '本项目日常看护评估已关闭，手动与定时评估均不会入队。可在「目标分与看护设置」重新开启。'));
      cardEl.append(disabledBanner);
    }
    if (activeRun) {
      const activeBanner = element('div', '', 'overview-status-banner');
      activeBanner.dataset.testid = 'caretaking-active-run-banner';
      const label = activeRun.status === 'running' ? '正在执行仓库概览评估' : '仓库概览评估已入队等待执行';
      activeBanner.append(element('span', `${label}（创建于 ${timestamp(activeRun.created_at)}）`));
      if (activeRun.task_id) {
        activeBanner.append(button('查看评估任务', () => openTask(activeRun.task_id).catch(error), 'quiet'));
      }
      cardEl.append(activeBanner);
    }
    if (latestRun?.payload_corrupt) {
      const corruptBanner = element('div', '', 'overview-status-banner is-error');
      corruptBanner.setAttribute('role', 'alert');
      corruptBanner.append(element('span', '最新一次评估快照文件缺失或校验不通过，请重新发起一次评估以生成完整详情。'));
      cardEl.append(corruptBanner);
    }
    if (state.feedback) {
      const fb = element('div', '', `overview-status-banner${state.feedback.tone === 'error' ? ' is-error' : state.feedback.tone === 'warning' ? ' is-warning' : ''}`);
      fb.setAttribute('role', state.feedback.tone === 'error' ? 'alert' : 'status');
      fb.append(element('span', state.feedback.text));
      fb.append(button('关闭提示', () => { state.feedback = null; render(); }, 'btn-text'));
      cardEl.append(fb);
    }

    // Cross-reference strip pointing to the project's published public board (or board settings if unpublished)
    const crossStrip = element('div', '', 'overview-crosslink-strip');
    const dh = data.delivery_health;
    const dhNote = dh?.health_status === 'breached'
      ? `实时交付指标当前存在 ${Array.isArray(dh.breaches) ? dh.breaches.filter(b => b.severity === 'breach').length : 1} 项越线告警，并已同步作为 AI 评估客观输入。`
      : dh?.health_status === 'attention'
        ? '实时交付指标当前存在质量关注提醒，并已同步作为 AI 评估客观输入。'
        : 'PR 交付速度、回滚率、定时回归与主干 CI 等实时客观指标已融合至项目公开看板，并同步作为 AI 评估输入。';
    const boardTarget = typeof deliveryEntryTarget === 'function'
      ? deliveryEntryTarget(repositoryId, data.public_board_url, { tab: 'overview', fallback: 'board_settings' })
      : { href: `#/projects/${encodeURIComponent(repositoryId)}/integrations?tab=board`, external: false };
    const boardAction = consoleLink(
      boardTarget.href,
      boardTarget.external ? '打开公开看板 →' : (perms.can_configure ? '配置公开看板 →' : '查看公开看板设置 →'),
    );
    if (boardTarget.external) {
      boardAction.target = '_blank';
      boardAction.rel = 'noopener';
    }
    boardAction.dataset.testid = 'overview-delivery-board-link';
    crossStrip.append(
      element('span', dhNote, 'overview-crosslink-text'),
      boardAction,
    );
    cardEl.append(crossStrip);

    // Collapsible settings editor (only for config.write)
    if (state.showSettings && perms.can_configure) {
      cardEl.append(renderSettingsForm(data));
    }

    return cardEl;
  }

  function renderSettingsForm(data) {
    const settings = data.settings || { enabled: true, target_scores: {}, revision: 1 };
    const form = element('form', '', 'overview-inline-form');
    form.dataset.testid = 'caretaking-settings-form';

    const enableWrap = element('label', '', 'check');
    const enableCheck = document.createElement('input');
    enableCheck.type = 'checkbox';
    enableCheck.checked = settings.enabled !== false;
    enableWrap.append(enableCheck, element('span', '启用本项目日常看护评估'));
    form.append(enableWrap);

    const grid = element('div', '', 'overview-settings-grid');
    const targetInputs = new Map();
    for (const meta of CARETAKING_RADAR_DIMENSIONS) {
      const lbl = element('label', `${meta.name} 目标分（0–100）`);
      const inp = document.createElement('input');
      inp.type = 'number';
      inp.min = '0';
      inp.max = '100';
      inp.step = '1';
      inp.value = String(settings.target_scores?.[meta.key] ?? meta.defaultTarget);
      inp.setAttribute('aria-label', `${meta.name} 目标分`);
      lbl.append(inp);
      targetInputs.set(meta.key, inp);
      grid.append(lbl);
    }
    form.append(grid);

    const actionRow = element('div', '', 'overview-item-actions');
    const saveBtn = element('button', '保存设置', 'btn-primary');
    saveBtn.type = 'submit';
    saveBtn.disabled = state.submitting;
    const cancelBtn = button('取消', () => { state.showSettings = false; render(); }, 'quiet');
    actionRow.append(saveBtn, cancelBtn);
    form.append(actionRow);

    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (state.submitting) return;
      const targetScores = {};
      for (const [key, inp] of targetInputs) {
        const v = Number(inp.value);
        if (!Number.isFinite(v) || v < 0 || v > 100) {
          setFeedback('error', '各维度目标分必须为 0 到 100 之间的整数。');
          return;
        }
        targetScores[key] = Math.round(v);
      }
      state.submitting = true;
      render();
      try {
        await api(`/api/repositories/${encodeURIComponent(repositoryId)}/overview/settings`, 'PUT', {
          enabled: enableCheck.checked,
          target_scores: targetScores,
          expected_revision: settings.revision,
        });
        if (!alive()) return;
        state.showSettings = false;
        setFeedback('info', '已保存仓库概览目标分与看护设置。');
        await loadFull({ preserveFeedback: true });
      } catch (err) {
        if (!alive()) return;
        if (typeof onRevoke === 'function' && onRevoke(err)) return;
        setFeedback('error', `保存设置失败：${readErrorText(err)}`);
      } finally {
        state.submitting = false;
        if (alive()) render();
      }
    });

    return form;
  }

  function renderRadarCard(data) {
    const cardEl = element('section', '', 'overview-card');
    const head = element('div', '', 'overview-card-head');
    head.append(element('h2', '六维工程健康度'));
    if (state.selectedDimension) {
      const clearBtn = button('清除维度筛选', () => {
        state.selectedDimension = null;
        render();
      }, 'quiet');
      clearBtn.dataset.testid = 'caretaking-clear-dim-filter';
      head.append(clearBtn);
    }
    cardEl.append(head);

    const settings = data.settings || { target_scores: {} };
    const snapDims = data.latest_run?.snapshot?.dimensions || [];
    const byKey = new Map(snapDims.map(d => [d.key, d]));
    const radarDims = CARETAKING_RADAR_DIMENSIONS.map(meta => {
      const existing = byKey.get(meta.key);
      return existing
        ? existing
        : {
            key: meta.key,
            name: meta.name,
            score: null,
            level: null,
            target_score: settings.target_scores?.[meta.key] ?? meta.defaultTarget,
            delta: null,
            summary: '尚未评估',
            evidence: [],
          };
    });

    const toggleDim = key => {
      state.selectedDimension = state.selectedDimension === key ? null : key;
      render();
    };

    const radarWrap = element('div', '', 'overview-radar-wrap');
    radarWrap.append(renderHealthRadarSvg(radarDims, {
      selectedDimension: state.selectedDimension,
      onSelectDimension: toggleDim,
    }));
    const legend = element('div', '', 'overview-radar-legend');
    const mkLegend = (cls, text) => {
      const item = element('span', '', 'overview-legend-item');
      item.append(element('span', '', `overview-legend-swatch ${cls}`), element('span', text));
      return item;
    };
    legend.append(
      mkLegend('is-score', '当前评分'),
      mkLegend('is-target', '目标基线'),
      mkLegend('is-unknown', '未知（缺少信号）'),
    );
    radarWrap.append(legend);
    cardEl.append(radarWrap);

    // 6 dimension cards (click to filter findings)
    const dimGrid = element('div', '', 'overview-dim-grid');
    for (const dim of radarDims) {
      const btn = element('button', '', 'quiet overview-dim-btn');
      btn.type = 'button';
      btn.dataset.dimensionCard = dim.key;
      btn.setAttribute('aria-pressed', String(state.selectedDimension === dim.key));
      btn.addEventListener('click', () => toggleDim(dim.key));

      const topLine = element('div', '', 'overview-dim-row');
      topLine.append(element('span', dim.name, 'overview-dim-name'));
      const isUnknown = dim.score === null || dim.score === undefined;
      const scoreEl = element('span', isUnknown ? '未知' : `${dim.score} 分`, isUnknown ? 'overview-dim-score is-unknown' : 'overview-dim-score');
      topLine.append(scoreEl);

      const deltaStr = typeof dim.delta === 'number' && dim.delta !== 0
        ? ` · ${dim.delta > 0 ? '+' : ''}${dim.delta}`
        : '';
      const lvlStr = dim.level ? `L${dim.level}` : '未定级';
      const subText = `${lvlStr} · 目标 ${dim.target_score} 分${deltaStr}`;
      btn.append(topLine, element('span', subText, 'overview-dim-sub'));
      if (dim.summary) btn.append(element('span', clipText(dim.summary, 64), 'overview-dim-sub'));
      dimGrid.append(btn);
    }
    cardEl.append(dimGrid);

    return cardEl;
  }

  function renderDimensionDetailCard(data) {
    const cardEl = element('section', '', 'overview-card overview-dim-detail-card');
    const settings = data.settings || { target_scores: {} };
    const snapDims = data.latest_run?.snapshot?.dimensions || [];
    const byKey = new Map(snapDims.map(d => [d.key, d]));
    const selectedMeta = state.selectedDimension
      ? CARETAKING_RADAR_DIMENSIONS.find(m => m.key === state.selectedDimension)
      : null;

    if (!selectedMeta) {
      const head = element('div', '', 'overview-card-head');
      head.append(element('h2', '维度评估依据'));
      cardEl.append(head, element('p', '点击左侧任意健康维度，可在此查看该维度的评分说明、变化原因与代码证据，并联动筛选下方改进发现。', 'muted'));
      return cardEl;
    }

    const selected = byKey.get(selectedMeta.key) || {
      key: selectedMeta.key,
      name: selectedMeta.name,
      score: null,
      level: null,
      target_score: settings.target_scores?.[selectedMeta.key] ?? selectedMeta.defaultTarget,
      delta: null,
      summary: '尚未评估',
      evidence: [],
    };

    cardEl.dataset.testid = 'caretaking-selected-dimension-detail';
    const head = element('div', '', 'overview-card-head');
    head.append(
      element('h2', `${selected.name} · 评估依据`),
      badge(selected.score == null ? '未知' : `${selected.score} 分 · 目标 ${selected.target_score}`, selected.score == null ? '' : selected.score >= selected.target_score ? 'success' : 'warning'),
    );
    cardEl.append(head);
    if (selected.summary) cardEl.append(element('p', selected.summary, 'overview-item-detail'));
    if (selected.delta_reason) cardEl.append(element('p', `变化原因：${selected.delta_reason}`, 'overview-item-suggestion'));
    if (Array.isArray(selected.evidence) && selected.evidence.length) {
      const ul = element('ul', '', 'overview-evidence-list');
      for (const ev of selected.evidence.slice(0, 6)) {
        const li = element('li', '');
        li.append(element('code', `${ev.kind}: ${ev.ref}`), document.createTextNode(` — ${ev.note}`));
        ul.append(li);
      }
      cardEl.append(ul);
    }
    return cardEl;
  }

  function renderTrendCard(data) {
    const cardEl = element('section', '', 'overview-card');
    const head = element('div', '', 'overview-card-head');
    const trend = Array.isArray(data.trend) ? data.trend : [];
    head.append(element('h2', '历史健康趋势'), element('span', `最近 ${trend.length} 次评估`, 'muted'));
    cardEl.append(head);

    if (!trend.length) {
      cardEl.append(element('p', '完成评估后将在此展示最近 12 次综合健康度变化趋势。', 'muted'));
      return cardEl;
    }
    cardEl.append(renderHealthTrendSvg(trend));
    return cardEl;
  }

  function renderFindingsCard(data) {
    const cardEl = element('section', '', 'overview-card');
    cardEl.dataset.testid = 'caretaking-findings-card';
    const perms = data.permissions || {};
    const allFindings = data.latest_run?.snapshot?.findings || [];
    const dimNameMap = Object.fromEntries(CARETAKING_RADAR_DIMENSIONS.map(d => [d.key, d.name]));

    const head = element('div', '', 'overview-card-head');
    const titleSuffix = state.selectedDimension ? ` · 仅看「${dimNameMap[state.selectedDimension] || state.selectedDimension}」` : '';
    head.append(element('h2', `发现与改进建议${titleSuffix}`));
    cardEl.append(head);

    // State filter bar
    const filterBar = element('div', '', 'overview-filter-bar');
    const dimScoped = state.selectedDimension
      ? allFindings.filter(f => f.dimension === state.selectedDimension)
      : allFindings;
    const countOpen = dimScoped.filter(f => f.state === 'open' || (f.state === 'snoozed' && !f.snooze_active)).length;
    const countAdopted = dimScoped.filter(f => f.state === 'adopted').length;
    const countSuppressed = dimScoped.filter(f => f.state === 'dismissed' || (f.state === 'snoozed' && f.snooze_active)).length;
    const filters = [
      ['open', `待处理 (${countOpen})`],
      ['adopted', `已采纳 (${countAdopted})`],
      ['suppressed', `已延后/忽略 (${countSuppressed})`],
      ['all', `全部 (${dimScoped.length})`],
    ];
    for (const [key, label] of filters) {
      const btn = button(label, () => { state.findingFilter = key; render(); }, 'quiet workbench-filter-pill');
      btn.setAttribute('aria-pressed', String(state.findingFilter === key));
      btn.dataset.findingFilter = key;
      filterBar.append(btn);
    }
    cardEl.append(filterBar);

    const visible = dimScoped.filter(f => {
      if (state.findingFilter === 'open') return f.state === 'open' || (f.state === 'snoozed' && !f.snooze_active);
      if (state.findingFilter === 'adopted') return f.state === 'adopted';
      if (state.findingFilter === 'suppressed') return f.state === 'dismissed' || (f.state === 'snoozed' && f.snooze_active);
      return true;
    });

    if (!visible.length) {
      cardEl.append(consoleState(
        dimScoped.length ? '当前筛选下没有发现项' : '暂无可展示的改进发现',
        dimScoped.length ? '可切换状态筛选或清除维度筛选查看其余条目。' : '最近一次评估未产生该维度的未解决发现，或尚未执行首次评估。',
      ));
      return cardEl;
    }

    const list = element('div', '', 'overview-finding-list');
    for (const finding of visible) {
      const isSuppressed = finding.state === 'dismissed' || (finding.state === 'snoozed' && finding.snooze_active);
      const item = element('article', '', `overview-finding-card${isSuppressed ? ' is-suppressed' : ''}`);
      item.dataset.findingFingerprint = finding.fingerprint;

      const itemHead = element('div', '', 'overview-item-head');
      itemHead.append(element('h3', finding.title, 'overview-item-title'));
      const badges = element('div', '', 'overview-badges');
      const [sevLabel, sevTone] = CARETAKING_SEVERITY_META[finding.severity] || [finding.severity, ''];
      badges.append(badge(sevLabel, sevTone));
      badges.append(badge(dimNameMap[finding.dimension] || finding.dimension, ''));
      const [stLabel, stTone] = CARETAKING_FINDING_STATE_META[finding.state] || [finding.state, ''];
      const stText = finding.state === 'snoozed' && finding.snoozed_until
        ? `已延后至 ${finding.snoozed_until.slice(0, 10)}`
        : stLabel;
      badges.append(badge(stText, stTone));
      itemHead.append(badges);
      item.append(itemHead);

      item.append(element('p', finding.detail, 'overview-item-detail'));
      if (finding.suggestion) item.append(element('p', `建议：${finding.suggestion}`, 'overview-item-suggestion'));
      if (finding.dismiss_reason) item.append(element('p', `忽略原因：${finding.dismiss_reason}`, 'overview-item-suggestion'));

      if (Array.isArray(finding.evidence) && finding.evidence.length) {
        const ul = element('ul', '', 'overview-evidence-list');
        for (const ev of finding.evidence.slice(0, 4)) {
          const li = element('li', '');
          li.append(element('code', `${ev.kind}: ${ev.ref}`), document.createTextNode(` — ${ev.note}`));
          ul.append(li);
        }
        item.append(ul);
      }

      const actions = element('div', '', 'overview-item-actions');
      if (typeof openManagementRequest === 'function') {
        const chatBtn = button('与助手聊一聊', () => void handleDiscussFinding(finding, dimNameMap), 'quiet');
        chatBtn.disabled = state.submitting;
        chatBtn.dataset.action = 'finding-chat-assistant';
        actions.append(chatBtn);
      }

      if (perms.can_write_tasks) {
        if (finding.state !== 'adopted') {
          const adoptBtn = button('采纳为内部目标', () => void handleAdoptFinding(finding), 'quiet');
          adoptBtn.disabled = state.submitting;
          adoptBtn.dataset.action = 'adopt-finding';
          actions.append(adoptBtn);
        }

        if (isSuppressed) {
          const reopenBtn = button('重新打开', () => void handleFindingState(finding, { state: 'open' }, '已将该发现重新标记为待处理。'), 'quiet');
          reopenBtn.disabled = state.submitting;
          reopenBtn.dataset.action = 'reopen-finding';
          actions.append(reopenBtn);
        } else {
          const snoozeBtn = button('延后 14 天', () => {
            const until = new Date(Date.now() + 14 * 24 * 3600_000).toISOString();
            void handleFindingState(finding, { state: 'snoozed', snoozed_until: until }, '已延后该发现 14 天，到期前不再计入待处理告警。');
          }, 'quiet');
          snoozeBtn.disabled = state.submitting;
          snoozeBtn.dataset.action = 'snooze-finding';
          actions.append(snoozeBtn);

          const dismissBtn = button('忽略', () => {
            state.dismissingFingerprint = state.dismissingFingerprint === finding.fingerprint ? null : finding.fingerprint;
            render();
          }, 'quiet');
          dismissBtn.disabled = state.submitting;
          dismissBtn.dataset.action = 'dismiss-finding';
          actions.append(dismissBtn);
        }
      }
      if (actions.childElementCount) item.append(actions);

      if (perms.can_write_tasks && state.dismissingFingerprint === finding.fingerprint) {
        const dForm = element('form', '', 'overview-inline-form');
        const reasonLbl = element('label', '忽略原因（可选）');
        const reasonInp = document.createElement('input');
        reasonInp.type = 'text';
        reasonInp.maxLength = 500;
        reasonInp.placeholder = '例如：本季度暂不拆分该模块';
        reasonLbl.append(reasonInp);
        const dActions = element('div', '', 'overview-item-actions');
        const confirmBtn = element('button', '确认忽略', 'btn-primary');
        confirmBtn.type = 'submit';
        const cancelBtn = button('取消', () => { state.dismissingFingerprint = null; render(); }, 'quiet');
        dActions.append(confirmBtn, cancelBtn);
        dForm.append(reasonLbl, dActions);
        dForm.addEventListener('submit', e => {
          e.preventDefault();
          void handleFindingState(
            finding,
            { state: 'dismissed', dismiss_reason: reasonInp.value.trim() || null },
            '已忽略该发现；后续评估将保持静默（若问题显著恶化将自动升级重提）。',
          );
        });
        item.append(dForm);
      }

      list.append(item);
    }
    cardEl.append(list);
    return cardEl;
  }

  function renderNewGoalForm() {
    const form = element('form', '', 'overview-inline-form');
    form.dataset.testid = 'caretaking-new-goal-form';

    const row1 = element('div', '', 'overview-form-row');
    const kindLbl = element('label', '目标类型');
    const kindSel = document.createElement('select');
    kindSel.setAttribute('aria-label', '目标类型');
    for (const [val, txt] of [['milestone', '路线图里程碑'], ['improvement', '内部改进目标']]) {
      const opt = element('option', txt); opt.value = val; kindSel.append(opt);
    }
    kindLbl.append(kindSel);

    const dateLbl = element('label', '目标日期（可选，YYYY-MM-DD）');
    const dateInp = document.createElement('input');
    dateInp.type = 'date';
    dateInp.setAttribute('aria-label', '目标日期');
    dateLbl.append(dateInp);
    row1.append(kindLbl, dateLbl);
    form.append(row1);

    const titleLbl = element('label', '目标标题');
    const titleInp = document.createElement('input');
    titleInp.type = 'text';
    titleInp.required = true;
    titleInp.maxLength = 200;
    titleInp.placeholder = '例如：完成仓库概览与日常看护一期落地';
    titleInp.setAttribute('aria-label', '目标标题');
    titleLbl.append(titleInp);
    form.append(titleLbl);

    const descLbl = element('label', '背景与范围说明（可选）');
    const descInp = document.createElement('textarea');
    descInp.rows = 2;
    descInp.maxLength = 4000;
    descInp.placeholder = '简述目标预期交付内容与范围';
    descInp.setAttribute('aria-label', '背景与范围说明');
    descLbl.append(descInp);
    form.append(descLbl);

    const critLbl = element('label', '验收标准（每行一条，可选）');
    const critInp = document.createElement('textarea');
    critInp.rows = 3;
    critInp.placeholder = '支持六维健康雷达与未知维度展示\n通过浏览器 E2E 与对比度校验';
    critInp.setAttribute('aria-label', '验收标准');
    critLbl.append(critInp);
    form.append(critLbl);

    const pinRow = element('div', '', 'overview-link-add-row');
    const pinType = document.createElement('select');
    pinType.setAttribute('aria-label', '初始关联类型');
    for (const [val, txt] of [['issue', '关联 Issue'], ['pr', '关联 PR']]) {
      const opt = element('option', txt); opt.value = val; pinType.append(opt);
    }
    const pinRef = document.createElement('input');
    pinRef.type = 'text';
    pinRef.placeholder = '可选：编号或链接，如 #1564';
    pinRef.setAttribute('aria-label', '初始关联编号或链接');
    pinRow.append(pinType, pinRef);
    form.append(pinRow);

    const actionRow = element('div', '', 'overview-item-actions');
    const submitBtn = element('button', '创建目标', 'btn-primary');
    submitBtn.type = 'submit';
    submitBtn.disabled = state.submitting;
    const cancelBtn = button('取消', () => { state.showNewGoal = false; render(); }, 'quiet');
    actionRow.append(submitBtn, cancelBtn);
    form.append(actionRow);

    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (state.submitting) return;
      const title = titleInp.value.trim();
      if (!title) return;
      const criteria = critInp.value.split('\n').map(s => s.trim()).filter(Boolean);
      const pinnedRaw = pinRef.value.trim();
      const payload = {
        kind: kindSel.value,
        title,
        description: descInp.value.trim(),
        criteria,
        target_date: dateInp.value || null,
        ...(pinnedRaw ? { pinned_links: [{ object_type: pinType.value, object_ref: pinnedRaw }] } : {}),
      };
      state.submitting = true;
      render();
      try {
        await api(`/api/repositories/${encodeURIComponent(repositoryId)}/overview/goals`, 'POST', payload);
        if (!alive()) return;
        state.showNewGoal = false;
        setFeedback('info', `已创建目标「${title}」。`);
        await loadFull({ preserveFeedback: true });
      } catch (err) {
        if (!alive()) return;
        if (typeof onRevoke === 'function' && onRevoke(err)) return;
        setFeedback('error', `创建目标失败：${readErrorText(err)}`);
      } finally {
        state.submitting = false;
        if (alive()) render();
      }
    });

    return form;
  }

  function renderGoalDetailDrawer(goal, detail, canWrite, repoFullName) {
    const box = element('div', '', 'overview-goal-detail');
    box.dataset.goalDetail = goal.id;
    if (state.goalDetailLoading.has(goal.id) && !detail) {
      box.append(element('p', '正在读取目标定义与历史进展…', 'muted'));
      return box;
    }
    if (!detail) {
      box.append(element('p', '未能读取目标详情。', 'muted'));
      return box;
    }

    const def = detail.definition;
    if (def?.description) box.append(element('p', def.description, 'overview-item-detail'));

    if (Array.isArray(def?.criteria) && def.criteria.length) {
      box.append(element('strong', '验收标准'));
      const ul = element('ul', '', 'overview-evidence-list');
      for (const c of def.criteria) ul.append(element('li', c));
      box.append(ul);
    }

    const assess = detail.latest_assessment;
    if (assess?.completed_items?.length) {
      box.append(element('strong', '最近评估已完成项'));
      const ul = element('ul', '', 'overview-evidence-list');
      for (const c of assess.completed_items) ul.append(element('li', c));
      box.append(ul);
    }
    if (assess?.remaining_gaps?.length) {
      box.append(element('strong', '剩余缺口'));
      const ul = element('ul', '', 'overview-evidence-list');
      for (const c of assess.remaining_gaps) ul.append(element('li', c));
      box.append(ul);
    }

    if (Array.isArray(detail.snapshots) && detail.snapshots.length) {
      const histText = detail.snapshots.slice(0, 6).reverse()
        .map(s => `${String(s.evaluated_at).slice(5, 10)} ${s.progress_pct}%`)
        .join(' → ');
      box.append(element('p', `历史进度走势：${histText}`, 'overview-item-suggestion'));
    }

    // Inline Edit Definition Form
    if (canWrite && state.editingGoalId === goal.id) {
      const eForm = element('form', '', 'overview-inline-form');
      const tLbl = element('label', '目标标题');
      const tInp = document.createElement('input');
      tInp.type = 'text'; tInp.required = true; tInp.maxLength = 200; tInp.value = def?.title || goal.title;
      tLbl.append(tInp);
      const dLbl = element('label', '说明');
      const dInp = document.createElement('textarea');
      dInp.rows = 2; dInp.value = def?.description || '';
      dLbl.append(dInp);
      const cLbl = element('label', '验收标准（每行一条）');
      const cInp = document.createElement('textarea');
      cInp.rows = 3; cInp.value = (def?.criteria || []).join('\n');
      cLbl.append(cInp);
      const dateLbl = element('label', '目标日期');
      const dateInp = document.createElement('input');
      dateInp.type = 'date'; dateInp.value = def?.target_date || '';
      dateLbl.append(dateInp);

      const eActions = element('div', '', 'overview-item-actions');
      const saveBtn = element('button', '保存修改', 'btn-primary'); saveBtn.type = 'submit'; saveBtn.disabled = state.submitting;
      const cancelBtn = button('取消', () => { state.editingGoalId = null; render(); }, 'quiet');
      eActions.append(saveBtn, cancelBtn);
      eForm.append(tLbl, dLbl, cLbl, dateLbl, eActions);

      eForm.addEventListener('submit', async e => {
        e.preventDefault();
        if (state.submitting) return;
        state.submitting = true;
        render();
        try {
          await api(`/api/repositories/${encodeURIComponent(repositoryId)}/overview/goals/${encodeURIComponent(goal.id)}`, 'PATCH', {
            title: tInp.value.trim(),
            description: dInp.value.trim(),
            criteria: cInp.value.split('\n').map(s => s.trim()).filter(Boolean),
            target_date: dateInp.value || null,
            expected_revision: goal.revision,
          });
          if (!alive()) return;
          state.editingGoalId = null;
          setFeedback('info', '目标定义已更新。');
          await loadFull({ preserveFeedback: true });
        } catch (err) {
          if (!alive()) return;
          if (typeof onRevoke === 'function' && onRevoke(err)) return;
          setFeedback('error', `更新目标失败：${readErrorText(err)}`);
        } finally {
          state.submitting = false;
          if (alive()) render();
        }
      });
      box.append(eForm);
    }

    // Link management (pin / exclude / remove)
    if (canWrite) {
      const linkActions = element('div', '', 'overview-item-actions');
      const editBtn = button(state.editingGoalId === goal.id ? '收起编辑' : '编辑目标定义', () => {
        state.editingGoalId = state.editingGoalId === goal.id ? null : goal.id;
        render();
      }, 'quiet');
      linkActions.append(editBtn);
      box.append(linkActions);

      const linkForm = element('form', '', 'overview-link-add-row');
      const actionSel = document.createElement('select');
      actionSel.setAttribute('aria-label', '关联操作');
      for (const [val, txt] of [['pin', '手动钉住'], ['exclude', '永久排除（不再自动挂载）']]) {
        const opt = element('option', txt); opt.value = val; actionSel.append(opt);
      }
      const typeSel = document.createElement('select');
      typeSel.setAttribute('aria-label', '对象类型');
      for (const [val, txt] of [['issue', 'Issue'], ['pr', 'PR']]) {
        const opt = element('option', txt); opt.value = val; typeSel.append(opt);
      }
      const refInp = document.createElement('input');
      refInp.type = 'text';
      refInp.required = true;
      refInp.placeholder = '编号或链接（如 #1562）';
      refInp.setAttribute('aria-label', '对象编号或链接');
      const addBtn = element('button', '提交关联', 'quiet');
      addBtn.type = 'submit';
      addBtn.disabled = state.submitting;
      linkForm.append(actionSel, typeSel, refInp, addBtn);
      linkForm.addEventListener('submit', async e => {
        e.preventDefault();
        const rawRef = refInp.value.trim();
        if (!rawRef || state.submitting) return;
        state.submitting = true;
        render();
        try {
          await api(`/api/repositories/${encodeURIComponent(repositoryId)}/overview/goals/${encodeURIComponent(goal.id)}/links`, 'POST', {
            action: actionSel.value,
            object_type: typeSel.value,
            object_ref: rawRef,
            expected_revision: goal.revision,
          });
          if (!alive()) return;
          setFeedback('info', actionSel.value === 'exclude' ? `已将 ${typeSel.value.toUpperCase()} ${rawRef} 记入排除列表，后续评估不再自动挂载。` : `已钉住关联 ${typeSel.value.toUpperCase()} ${rawRef}。`);
          await loadFull({ preserveFeedback: true });
        } catch (err) {
          if (!alive()) return;
          if (typeof onRevoke === 'function' && onRevoke(err)) return;
          setFeedback('error', `更新关联失败：${readErrorText(err)}`);
        } finally {
          state.submitting = false;
          if (alive()) render();
        }
      });
      box.append(linkForm);

      if (Array.isArray(def?.excluded_links) && def.excluded_links.length) {
        const exText = def.excluded_links.map(l => `${l.object_type === 'pr' ? 'PR' : 'Issue'} #${l.object_ref || l.object_number}`).join('、');
        box.append(element('p', `已排除关联：${exText}`, 'overview-item-suggestion'));
      }
    }

    void repoFullName;
    return box;
  }

  function renderGoalsCard(data) {
    const cardEl = element('section', '', 'overview-card');
    cardEl.dataset.testid = 'caretaking-goals-card';
    const perms = data.permissions || {};
    const goals = data.goals || [];
    const counts = data.goal_counts || { active: 0, paused: 0, achieved: 0, archived: 0 };
    const repoName = data.repository_full_name || '';

    const head = element('div', '', 'overview-card-head');
    head.append(element('h2', '目标与路线图'));
    if (perms.can_write_tasks) {
      const newBtn = button(state.showNewGoal ? '收起表单' : '+ 新建目标', () => {
        state.showNewGoal = !state.showNewGoal;
        render();
      }, 'quiet');
      newBtn.dataset.testid = 'caretaking-new-goal-btn';
      head.append(newBtn);
    }
    cardEl.append(head);

    if (state.showNewGoal && perms.can_write_tasks) {
      cardEl.append(renderNewGoalForm());
    }

    // Status filter pills
    const filterBar = element('div', '', 'overview-filter-bar');
    const tabs = [
      ['active', `进行中 (${counts.active ?? 0})`],
      ['paused', `已暂停 (${counts.paused ?? 0})`],
      ['achieved', `已达成 (${counts.achieved ?? 0})`],
      ['archived', `已归档 (${counts.archived ?? 0})`],
      ['all', `全部 (${goals.length})`],
    ];
    for (const [key, label] of tabs) {
      const btn = button(label, () => { state.goalStatusFilter = key; render(); }, 'quiet workbench-filter-pill');
      btn.setAttribute('aria-pressed', String(state.goalStatusFilter === key));
      btn.dataset.goalFilter = key;
      filterBar.append(btn);
    }
    cardEl.append(filterBar);

    const visibleGoals = state.goalStatusFilter === 'all'
      ? goals
      : goals.filter(g => g.status === state.goalStatusFilter);

    if (!visibleGoals.length) {
      cardEl.append(consoleState(
        goals.length ? '当前状态下没有目标' : '尚未设置仓库目标或路线图',
        goals.length ? '可切换状态筛选查看其他目标。' : '可新建路线图里程碑，或从左侧改进发现中采纳内部目标，评估任务将自动追踪进度与关联 Issue/PR。',
      ));
      return cardEl;
    }

    const list = element('div', '', 'overview-goal-list');
    for (const goal of visibleGoals) {
      const item = element('article', '', 'overview-goal-card');
      item.dataset.goalId = goal.id;

      const itemHead = element('div', '', 'overview-item-head');
      itemHead.append(element('h3', goal.title, 'overview-item-title'));
      const badges = element('div', '', 'overview-badges');
      badges.append(badge(goal.kind === 'improvement' ? '内部改进' : '里程碑', goal.kind === 'improvement' ? 'info' : ''));
      if (goal.health_state && CARETAKING_HEALTH_META[goal.health_state]) {
        const [hl, ht] = CARETAKING_HEALTH_META[goal.health_state];
        badges.append(badge(hl, ht));
      }
      if (goal.status !== 'active') {
        const [sl, st] = CARETAKING_GOAL_STATUS_META[goal.status] || [goal.status, ''];
        badges.append(badge(sl, st));
      }
      if (goal.target_date) badges.append(element('span', `目标日 ${goal.target_date}`, 'muted'));
      itemHead.append(badges);
      item.append(itemHead);

      // Progress bar (native <progress> — zero inline styles)
      const pct = typeof goal.progress_pct === 'number' ? Math.max(0, Math.min(100, goal.progress_pct)) : null;
      const progressRow = element('div', '', 'overview-progress-row');
      const bar = document.createElement('progress');
      bar.max = 100;
      bar.value = pct ?? 0;
      bar.className = 'overview-progress'
        + (goal.health_state === 'at_risk' ? ' is-at-risk' : goal.health_state === 'blocked' ? ' is-blocked' : goal.health_state === 'achieved' ? ' is-achieved' : '');
      bar.setAttribute('aria-label', `${goal.title} 进度`);
      progressRow.append(bar, element('strong', pct !== null ? `${pct}%` : '待评估'));
      item.append(progressRow);

      if (goal.latest_summary) {
        item.append(element('p', goal.latest_summary, 'overview-item-detail'));
      }
      if (Array.isArray(goal.remaining_gaps) && goal.remaining_gaps.length) {
        item.append(element('p', `剩余缺口：${goal.remaining_gaps.slice(0, 2).join('；')}`, 'overview-item-suggestion'));
      }

      // Linked Issues / PRs
      if (Array.isArray(goal.links) && goal.links.length) {
        const linksWrap = element('div', '', 'overview-goal-links');
        for (const l of goal.links) {
          const href = caretakingGithubObjectUrl(repoName, l.object_type, l.object_ref);
          const labelText = `${formatLinkLabel(l)}（${CARETAKING_LINK_SOURCE_LABELS[l.source] || l.source}）`;
          const pill = href ? link(href, labelText, 'overview-link-pill') : element('span', labelText, 'overview-link-pill');
          if (l.object_title) pill.title = l.object_title;
          linksWrap.append(pill);
        }
        item.append(linksWrap);
      }

      // Goal actions & #1123 Management Assistant Issue CTA
      const actions = element('div', '', 'overview-item-actions');
      const openIssue = goal.open_issue_link;
      if (openIssue) {
        const issueHref = caretakingGithubObjectUrl(repoName, 'issue', openIssue.object_ref);
        const viewIssueEl = issueHref
          ? link(issueHref, `查看已关联 Issue #${openIssue.object_ref}`, 'button-link quiet')
          : element('span', `已关联 Issue #${openIssue.object_ref}`, 'overview-link-pill');
        viewIssueEl.dataset.testid = `goal-linked-issue-${goal.id}`;
        actions.append(viewIssueEl);
        if (perms.can_write_tasks && typeof openManagementRequest === 'function') {
          const anotherBtn = button('让管理助手另建 Issue', () => {
            void openManagementRequest(repositoryId, buildCaretakingIssuePrompt(goal, repoName));
          }, 'quiet');
          anotherBtn.dataset.action = 'goal-create-issue';
          actions.append(anotherBtn);
        }
      } else if (perms.can_write_tasks && typeof openManagementRequest === 'function') {
        const createIssueBtn = button('让管理助手创建 Issue', () => {
          void openManagementRequest(repositoryId, buildCaretakingIssuePrompt(goal, repoName));
        }, 'quiet');
        createIssueBtn.dataset.action = 'goal-create-issue';
        actions.append(createIssueBtn);
      }

      const isExpanded = state.expandedGoalId === goal.id;
      const detailBtn = button(isExpanded ? '收起详情' : '详情与关联', () => {
        if (state.expandedGoalId === goal.id) {
          state.expandedGoalId = null;
          state.editingGoalId = null;
          render();
        } else {
          state.expandedGoalId = goal.id;
          state.editingGoalId = null;
          void loadGoalDetail(goal.id);
        }
      }, 'quiet');
      detailBtn.dataset.action = 'goal-detail';
      actions.append(detailBtn);

      if (perms.can_write_tasks) {
        if (goal.status === 'active') {
          actions.append(button('暂停', () => void handleGoalStatus(goal, 'paused'), 'quiet'));
          actions.append(button('标记达成', () => void handleGoalStatus(goal, 'achieved'), 'quiet'));
        } else if (goal.status === 'paused') {
          actions.append(button('恢复进行', () => void handleGoalStatus(goal, 'active'), 'quiet'));
        } else if (goal.status === 'achieved') {
          actions.append(button('归档', () => void handleGoalStatus(goal, 'archived'), 'quiet'));
        }
        actions.append(button('删除', () => void handleDeleteGoal(goal), 'btn-text'));
      }
      item.append(actions);

      if (isExpanded) {
        item.append(renderGoalDetailDrawer(goal, state.goalDetails.get(goal.id) || null, Boolean(perms.can_write_tasks), repoName));
      }

      list.append(item);
    }
    cardEl.append(list);
    return cardEl;
  }

  function render() {
    if (!alive()) return;
    if (state.loading && !state.data) {
      container.replaceChildren(consoleState('正在读取仓库概览与健康评估…', '正在加载最近一次评估快照、目标进展与看护设置。'));
      return;
    }
    if (state.error && !state.data) {
      const box = element('div', '', 'overview-card');
      const errP = element('p', `仓库概览暂时无法读取：${readErrorText(state.error)}`, 'view-error');
      errP.setAttribute('role', 'alert');
      box.append(errP, button('重新加载仓库概览', () => void loadFull(), 'quiet'));
      container.replaceChildren(box);
      return;
    }
    if (!state.data) return;

    const frag = document.createDocumentFragment();
    frag.append(renderHeaderCard(state.data));

    // Band 2: Diagnostic overview (6-dim radar on left, trend + selected dimension evidence on right)
    const diagGrid = element('div', '', 'overview-diagnostic-grid');
    const diagLeft = element('div', '', 'overview-col');
    diagLeft.append(renderRadarCard(state.data));
    const diagRight = element('div', '', 'overview-col');
    diagRight.append(renderTrendCard(state.data), renderDimensionDetailCard(state.data));
    diagGrid.append(diagLeft, diagRight);
    frag.append(diagGrid);

    // Band 3: Action & planning loop (Findings on left, Roadmap Goals side-by-side on right)
    const actionGrid = element('div', '', 'overview-action-grid');
    const actionLeft = element('div', '', 'overview-col');
    actionLeft.append(renderFindingsCard(state.data));
    const actionRight = element('div', '', 'overview-col');
    actionRight.append(renderGoalsCard(state.data));
    actionGrid.append(actionLeft, actionRight);
    frag.append(actionGrid);

    container.replaceChildren(frag);
  }

  return {
    loadFull,
    pollStatus,
    destroy() {
      state.reqSeq++;
    },
  };
}
