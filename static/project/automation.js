// Unified Project Settings Category「自动化规则」(#/projects/:id/automation).
// Reuses existing /api/management queries & commands (list_rule_suggestions, rule_suggestion.adopt/dismiss,
// list_automation_rules, automation_rule.save/reorder, event_trigger.*, actions_schedule_guard.*),
// event intake switches (projectEventFiltersCard), and the sole fallback AI dispatch prompt (managerPromptCard).

const AUTOMATION_SUGGESTION_STATUS_LABELS = {
  pending: ['待采纳', 'info'],
  adopted: ['已采纳转正', 'success'],
  dismissed: ['已驳回（冷却中）', 'warning'],
  expired: ['已失效', ''],
};

function buildSuggestionDiscussionPrompt(suggestion, repoName) {
  const cand = suggestion.candidate_rule || {};
  const permSummary = suggestion.permission_display?.summary_zh
    || formatTriggerPermissionText(
      suggestion.suggested_permissions?.github_write_tier || 'none',
      suggestion.suggested_permissions?.capabilities || [],
      cand.action_mode || 'ignore',
    );
  const patternText = formatAutomationFilterSummary(suggestion.event_type, suggestion.pattern || cand.filters || {});
  const ratioPct = Number.isFinite(suggestion.consistency_ratio)
    ? `${(suggestion.consistency_ratio * 100).toFixed(1)}%`
    : '—';
  return [
    `请帮我讨论并优化仓库 ${repoName} 的一条 0 LLM 离线规则建议（suggestion_id: ${suggestion.id}）：`,
    `- 候选规则：${cand.name || suggestion.id}（事件 ${suggestion.event_type}，出口 ${cand.action_mode || 'ignore'}）`,
    `- 匹配模式：${patternText}`,
    `- 历史证据：近 ${suggestion.window_days} 天命中 ${suggestion.consistent_matches}/${suggestion.total_matches} 次（一致率 ${ratioPct}，预计省 AI ${suggestion.estimated_ai_calls_saved} 次）`,
    `- 建议权限清单：${permSummary}`,
    '',
    `请先调用 get_rule_suggestion(id="${suggestion.id}") 读取完整样本和当前双重封顶状态，再结合我的微调需求用 preview_event_trigger_script 做近 7 天只读干跑验证；确认转正时请务必通过 rule_suggestion.adopt(id="${suggestion.id}", overrides={...}) 提交，避免重复采纳。我想微调的方向是：`,
  ].join('\n');
}

function automationSection() {
  const target = current;
  const project = String(target.id);
  const repoFullName = target.repository?.full_name || `项目 #${project}`;
  const token = renderToken;

  const page = element('div', '', 'automation-page schedule-panel');
  page.setAttribute('data-testid', 'automation-rules-page');
  page.dataset.projectId = project;

  const live = () => current === target && renderToken === token && current.section === 'automation';

  // Shared management command / query runner (reusing /api/management directly, zero parallel APIs).
  const state = {
    sending: false,
    envelope: null,
    receipt: null,
    uncertain: false,
    canWriteConfig: target.canConfigure !== false,
    canManageSchedules: target.canManageSchedules !== false,
    actorWriteTier: target.actorWriteTier || 'read',
    projectCeiling: typeof projectCeilingOf === 'function' ? projectCeilingOf(target.policy || {}) : 'read',
    suggestionStatus: 'pending',
    suggestionsData: null,
    suggestionsLoading: true,
    suggestionsErr: '',
    suggestionsSeq: 0,
    managerData: null,
    managerErr: '',
  };

  let rulesController = null;
  let guardReloadPending = false;

  const feedback = element('div', '', 'schedule-feedback');
  const statusEl = element('p', '', 'muted');
  statusEl.setAttribute('role', 'status');
  const receiptBox = element('section', '', 'schedule-receipt');
  receiptBox.setAttribute('aria-label', '自动化规则操作确认记录');
  receiptBox.setAttribute('aria-live', 'polite');
  feedback.append(statusEl, receiptBox);

  // Keep command feedback reachable inside open modal drawers.
  page.addEventListener('beforetoggle', event => {
    if (!event.target.matches('dialog.schedule-drawer')) return;
    if (event.newState === 'open') event.target.querySelector('.schedule-drawer-feedback')?.append(feedback);
    else page.prepend(feedback);
  }, true);

  const apiTarget = { project_id: project };
  const endpoint = '/api/management';
  const read = (operation, args = {}) => api(endpoint + '/query', 'POST', { operation, target: apiTarget, arguments: args });
  const busy = () => state.sending || !!state.envelope;

  const revoked = err => {
    if (![401, 403].includes(err?.status) || !live()) return false;
    if (err.code === 'capability_forbidden') {
      statusEl.textContent = '当前操作被权限边界拒绝：' + readErrorText(err);
      return false;
    }
    page.replaceChildren(note('访问权限已失效，请按当前授权重新进入项目设置。'));
    return true;
  };

  const permBannerSlot = element('div', '');
  const renderPermissionBanner = () => {
    permBannerSlot.replaceChildren();
    if (!state.canWriteConfig && !state.canManageSchedules) {
      const b = consoleReadOnlyBanner(
        '当前账号仅有本项目查看权限（缺少 config.write 与 schedules.manage），本页离线规则建议、统一规则、事件来源、Actions 兜底与 AI 分派提示词均为只读。',
        { testId: 'automation-permission-banner' },
      );
      permBannerSlot.append(b);
    } else if (state.canWriteConfig && !state.canManageSchedules) {
      const p = element(
        'p',
        '当前账号拥有项目配置权限（config.write），但缺少计划管理权限（schedules.manage）：可维护分派/预置规则、采纳或驳回离线建议、事件来源与底部 AI 分派提示词；CI/Webhook/看板触发器编辑、脚本回滚与 Actions 兜底为只读。',
        'automation-permission-banner',
      );
      p.setAttribute('data-testid', 'automation-permission-banner');
      p.setAttribute('role', 'status');
      permBannerSlot.append(p);
    } else if (!state.canWriteConfig && state.canManageSchedules) {
      const p = element(
        'p',
        '当前账号拥有计划管理权限（schedules.manage），但缺少项目配置权限（config.write）：可管理 Actions 兜底与启停 Webhook 触发器；离线建议、分派规则编辑、事件来源与底部 AI 分派提示词为只读。',
        'automation-permission-banner',
      );
      p.setAttribute('data-testid', 'automation-permission-banner');
      p.setAttribute('role', 'status');
      permBannerSlot.append(p);
    }
  };

  // Slots for the 5 sections
  const suggestionsSlot = element('section', '', 'card');
  suggestionsSlot.setAttribute('data-testid', 'automation-suggestions-section');
  suggestionsSlot.dataset.overviewAnchor = 'automation-suggestions';

  const rulesSectionCard = element('section', '', 'card');
  rulesSectionCard.dataset.overviewAnchor = 'automation-rules-table';
  const rulesHead = element('div', '', 'automation-section-head');
  const rulesTitle = element('div', '', 'automation-section-title');
  rulesTitle.append(element('h2', '统一确定性规则与脚本'), badge('全部 24 类事件 · 单次匹配去重', 'info'));
  rulesHead.append(rulesTitle);
  const rulesMount = element('div', '');
  rulesSectionCard.append(rulesHead, rulesMount);

  const eventIntakeHost = element('div', '', 'project-events-host');
  eventIntakeHost.dataset.overviewAnchor = 'automation-event-intake';

  const guardSectionCard = element('section', '', 'card');
  guardSectionCard.dataset.overviewAnchor = 'actions-schedule-guard';
  const guardHead = element('div', '', 'automation-section-head');
  const guardTitle = element('div', '', 'automation-section-title');
  guardTitle.append(element('h2', '内置确定性配置 · 定时 Actions 延迟兜底'), badge('0 LLM 内置托管', 'success'));
  guardHead.append(guardTitle, note('自动监控默认分支 on.schedule 工作流延迟并安全补触发，迟到重复运行按防双杀模式自动取消。'));
  const guardMount = element('div', '');
  guardSectionCard.append(guardHead, guardMount);

  const dispatchPromptHost = element('div', '');
  dispatchPromptHost.dataset.overviewAnchor = 'automation-dispatch-prompt';

  // Top intro & jump navigation
  const introCard = card('自动化规则与 AI 分派');
  const introRow = element('div', '', 'automation-page-intro');
  introRow.append(
    note('统一管理 0 LLM 离线规则建议、确定性规则与 QuickJS 脚本、监听事件来源、Actions 兜底与底部兜底 AI 分派提示词。规则按显式优先级单次匹配，未命中事件才进入底部 AI 分派；定时任务与飞书通知请在「定时与通知」维护。'),
  );
  const jumpNav = element('nav', '', 'automation-jump-nav');
  jumpNav.setAttribute('aria-label', '自动化规则快速定位');
  for (const [anchor, label] of [
    ['automation-suggestions', '离线建议'],
    ['automation-rules-table', '确定性规则与脚本'],
    ['automation-event-intake', '事件来源开关'],
    ['actions-schedule-guard', 'Actions 兜底'],
    ['automation-dispatch-prompt', 'AI 分派提示词'],
  ]) {
    const btn = button(label, () => {
      page.querySelector(`[data-overview-anchor="${anchor}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 'quiet automation-jump-chip');
    btn.type = 'button';
    jumpNav.append(btn);
  }
  const linksRow = element('div', '', 'actions');
  linksRow.append(
    consoleLink(`#/projects/${project}/schedules`, '前往定时与通知', '管理项目定时任务与飞书通知订阅'),
    consoleLink(`#/projects/${project}/activity`, '查看运行状态与最近分派', '按事件筛选分派记录或重试失败分派'),
    consoleLink(`#/projects/${project}/roles/manager`, '任务编排角色（Manager）', '配置复杂多步骤任务的团队编排角色'),
  );
  introCard.append(introRow, jumpNav, linksRow);

  function showReceipt() {
    if (!live()) return;
    receiptBox.replaceChildren();
    if (!state.envelope) return;
    const receipt = state.receipt;
    receiptBox.append(
      element('h4', receipt ? '操作确认记录：' + receipt.state : '正在执行管理命令…'),
      note('操作绑定项目 ' + project + ' · ' + state.envelope.operation),
    );
    if (receipt) receiptBox.append(note('确认记录编号：' + receipt.id));
    if (receipt && ['failed', 'rejected'].includes(receipt.state)) {
      const errCode = receipt.result?.error || receipt.state;
      const errDetail = receipt.result?.detail?.message || receipt.result?.detail?.reason || '';
      receiptBox.append(
        note(errDetail ? `${errDetail}（${errCode}）` : readErrorText({ code: errCode, message: errCode })),
        button('关闭提示', () => {
          state.envelope = null;
          state.receipt = null;
          showReceipt();
          if (errCode === 'rule_suggestion_already_adopted' || errCode === 'rule_suggestion_expired') {
            void loadSuggestions({ refresh: false });
            rulesController?.reload?.();
          }
        }, 'quiet'),
      );
    } else if (receipt) {
      const checkBtn = button('刷新操作确认记录', async () => {
        if (state.sending) return;
        state.sending = true;
        showReceipt();
        try {
          state.receipt = await api(endpoint + '/commands/' + receipt.id);
          await finishCommand();
        } catch (err) {
          if (live() && !revoked(err)) statusEl.textContent = readErrorText(err);
        } finally {
          state.sending = false;
          showReceipt();
        }
      }, 'quiet');
      checkBtn.disabled = state.sending;
      receiptBox.append(checkBtn);
    }
  }

  async function finishCommand() {
    if (!live()) return;
    if (state.receipt?.state === 'succeeded') {
      const op = state.envelope?.operation || '';
      const permNotice = state.receipt.result?.permission_display?.summary_zh;
      const healNotice = state.receipt.result?.self_heal_notification?.summary_zh;
      state.envelope = null;
      state.receipt = null;
      state.sending = false;
      showReceipt();

      if (op.startsWith('rule_suggestion.')) {
        statusEl.textContent = op === 'rule_suggestion.adopt'
          ? `已采纳离线规则建议并转正为自动化规则。${permNotice ? '权限清单：' + permNotice : ''}`
          : '已驳回该离线规则建议（7 天冷却期内不再重复推荐）。';
        await Promise.all([loadSuggestions({ refresh: false }), rulesController?.reload?.()]);
      } else if (op.startsWith('actions_schedule_guard.')) {
        statusEl.textContent = op === 'actions_schedule_guard.scan' ? '已完成默认分支定时工作流扫描。' : '已保存 Actions 兜底配置。';
        mountGuard();
      } else {
        statusEl.textContent = healNotice
          ? healNotice
          : (permNotice ? `已保存规则。权限清单：${permNotice}` : '自动化规则操作已完成。');
        await Promise.all([
          rulesController?.reload?.(),
          loadSuggestions({ refresh: false }),
        ]);
      }
      if (guardReloadPending) {
        guardReloadPending = false;
        mountGuard();
      }
    }
  }

  async function sendCommand() {
    if (!live() || state.sending || !state.envelope) return;
    const replay = !!state.uncertain;
    state.sending = true;
    showReceipt();
    try {
      state.receipt = await api(endpoint + '/commands', 'POST', state.envelope);
      state.uncertain = false;
      await finishCommand();
    } catch (err) {
      if (!live()) return;
      if (revoked(err)) return;
      if (!replay && err.status >= 400 && err.status < 500 && !String(err.message || '').includes('idempotency_conflict')) {
        state.envelope = null;
        state.receipt = null;
        const detailMsg = err?.detail?.message || err?.detail?.reason;
        statusEl.textContent = detailMsg ? `${detailMsg}（${err.code || err.status}）` : readErrorText(err);
        if (err.code === 'rule_suggestion_already_adopted' || err.code === 'rule_suggestion_expired') {
          void loadSuggestions({ refresh: false });
          rulesController?.reload?.();
        }
      } else {
        state.uncertain = true;
        statusEl.textContent = readErrorText(err) + '。请核对操作确认记录。';
      }
    } finally {
      state.sending = false;
      if (live()) showReceipt();
    }
  }

  const command = async (operation, args, expectedRevision) => {
    if (!live() || state.envelope || state.sending) return;
    statusEl.textContent = '';
    const key = 'console-automation:' + crypto.randomUUID();
    state.envelope = {
      operation,
      target: apiTarget,
      arguments: args,
      expected_revision: expectedRevision,
      idempotency_key: key,
      source_conversation: 'console:automation',
      source_message: key,
    };
    state.receipt = null;
    state.uncertain = false;
    await sendCommand();
  };

  // --- Section 1: 0 LLM Offline Rule Suggestions ---
  const renderSuggestions = () => {
    if (!live()) return;
    suggestionsSlot.replaceChildren();

    const head = element('div', '', 'automation-section-head');
    const titleWrap = element('div', '', 'automation-section-title');
    titleWrap.append(element('h2', '0 LLM 离线规则建议'), badge('纯统计发现 · 0 模型调用', 'info'));

    const controls = element('div', '', 'actions');
    const statusSel = document.createElement('select');
    statusSel.setAttribute('aria-label', '按建议状态筛选');
    statusSel.setAttribute('data-testid', 'suggestions-status-filter');
    for (const [val, label] of [
      ['pending', '待采纳'],
      ['adopted', '已采纳'],
      ['dismissed', '已驳回（冷却）'],
      ['expired', '已失效'],
      ['all', '全部状态'],
    ]) {
      statusSel.add(new Option(label, val));
    }
    statusSel.value = state.suggestionStatus;
    statusSel.onchange = () => {
      state.suggestionStatus = statusSel.value;
      void loadSuggestions({ refresh: false });
    };

    const scanBtn = button('扫描最新建议', () => void loadSuggestions({ refresh: true }), 'quiet');
    scanBtn.type = 'button';
    scanBtn.setAttribute('data-testid', 'suggestions-refresh-btn');
    scanBtn.disabled = state.suggestionsLoading || busy();
    controls.append(statusSel, scanBtn);
    head.append(titleWrap, controls);
    suggestionsSlot.append(head);

    const projLabel = eventTriggerWriteTierLabels[state.projectCeiling] || state.projectCeiling;
    const actorLabel = eventTriggerWriteTierLabels[state.actorWriteTier] || state.actorWriteTier;
    suggestionsSlot.append(
      note(`离线统计最近 14 天高频高一致（≥ 10 次且 ≥ 98% 一致）的历史 AI 分派记录，零 LLM 成本生成候选确定性规则。当前双重封顶基准：项目上限「${projLabel} (${state.projectCeiling})」· 当前操作人写档位「${actorLabel} (${state.actorWriteTier})」。`),
    );

    if (state.suggestionsLoading && !state.suggestionsData) {
      suggestionsSlot.append(note('正在读取 0 LLM 离线规则建议…'));
      return;
    }
    if (state.suggestionsErr) {
      suggestionsSlot.append(
        element('p', '加载离线规则建议失败：' + state.suggestionsErr, 'view-error'),
        button('重试读取建议', () => void loadSuggestions({ refresh: false }), 'quiet'),
      );
      return;
    }

    const list = Array.isArray(state.suggestionsData?.suggestions) ? state.suggestionsData.suggestions : [];
    if (!list.length) {
      suggestionsSlot.append(note(
        state.suggestionStatus === 'pending'
          ? '当前暂无待采纳的离线规则建议。积累足够高频高一致的 AI 分派记录后，系统会自动生成候选规则（也可随时点击「扫描最新建议」刷新）。'
          : '该状态下暂无离线规则建议记录。',
      ));
      return;
    }

    const grid = element('div', '', 'ar-suggestions-grid');
    for (const s of list) {
      const cardEl = element('article', '', 'ar-suggestion-card');
      cardEl.setAttribute('data-testid', 'rule-suggestion-card');
      cardEl.dataset.suggestionId = s.id;
      cardEl.dataset.suggestionStatus = s.status;

      const cand = s.candidate_rule || {};
      const actionMode = cand.action_mode || 'ignore';
      const [stLabel, stTone] = AUTOMATION_SUGGESTION_STATUS_LABELS[s.status] || [s.status, ''];

      const sHead = element('div', '', 'ar-suggestion-head');
      const nameWrap = element('div', '');
      nameWrap.append(
        element('strong', cand.name || `${AUTOMATION_EVENT_SHORT_LABELS[s.event_type] || s.event_type} 规则建议`),
        element('div', `${AUTOMATION_EVENT_SHORT_LABELS[s.event_type] || s.event_type}（${s.event_type}） · 窗口近 ${s.window_days} 天`, 'muted'),
      );
      const badgeWrap = element('div', '', 'ar-suggestion-badges');
      badgeWrap.append(
        badge(stLabel, stTone),
        element('span', AUTOMATION_ACTION_MODE_SHORT[actionMode] || actionMode, `ar-mode-badge ar-mode-${actionMode}`),
      );
      sHead.append(nameWrap, badgeWrap);
      cardEl.append(sHead);

      // Quantitative metrics
      const ratioPct = Number.isFinite(s.consistency_ratio) ? `${(s.consistency_ratio * 100).toFixed(1)}%` : '—';
      const metrics = element('div', '', 'ar-suggestion-metrics');
      for (const [val, cap] of [
        [`${s.consistent_matches ?? 0} / ${s.total_matches ?? 0}`, `近 ${s.window_days} 天命中`],
        [ratioPct, '一致率'],
        [`${s.estimated_ai_calls_saved ?? 0} 次（约 ${s.estimated_monthly_ai_calls_saved ?? 0}/月）`, '预计节省 AI 调用'],
      ]) {
        const box = element('div', '', 'ar-metric-box');
        box.append(element('strong', val), element('span', cap));
        metrics.append(box);
      }
      cardEl.append(metrics);

      // Pattern & candidate rule details
      const patternDesc = formatAutomationFilterSummary(s.event_type, s.pattern || cand.filters || {});
      const detailLines = [
        `匹配条件：${patternDesc}`,
        `建议动作：${AUTOMATION_DISPATCH_ACTION_LABELS[s.decision_kind] || s.decision_kind}${s.suggested_role ? ` · 角色 ${s.suggested_role}` : ''}`,
      ];
      if (cand.reason) detailLines.push(`规则说明：${cand.reason}`);
      cardEl.append(note(detailLines.join('；')));

      // Explicit suggested GithubPermissionGrant badges
      const perms = s.suggested_permissions || cand.permissions || { github_write_tier: 'none', capabilities: [] };
      const permBlock = element('div', '');
      permBlock.append(
        element('div', '建议权限清单（GithubPermissionGrant）：', 'muted'),
        renderPermissionGrantBadges(perms, s.permission_display, actionMode),
      );
      cardEl.append(permBlock);

      // Double-cap evaluation (authoritative from server, with local fallback)
      const doubleCap = s.double_cap || evaluateAutomationDoubleCap(state.projectCeiling, state.actorWriteTier, perms);
      if (!doubleCap.allowed) {
        const capWarn = element('p', doubleCap.reason_zh || '建议权限超过项目上限或操作人当前 GitHub 写档位，禁止采纳。', 'ar-double-cap-blocked');
        capWarn.setAttribute('data-testid', 'suggestion-cap-reason');
        cardEl.append(capWarn);
      } else {
        cardEl.append(element(
          'p',
          `双重封顶校验通过：建议写档位「${eventTriggerWriteTierLabels[doubleCap.required_tier] || doubleCap.required_tier}」≤ 项目上限「${eventTriggerWriteTierLabels[doubleCap.project_ceiling] || doubleCap.project_ceiling}」且 ≤ 操作人写档位「${eventTriggerWriteTierLabels[doubleCap.actor_tier] || doubleCap.actor_tier}」。`,
          'ar-double-cap-note',
        ));
      }

      // Sample events with links / IDs
      const samples = Array.isArray(s.sample_events) ? s.sample_events : [];
      if (samples.length) {
        const sampleWrap = element('div', '');
        sampleWrap.append(element('div', `样本事件（展示 ${Math.min(samples.length, 5)} / ${samples.length} 条）：`, 'muted'));
        const ul = element('ul', '', 'ar-suggestion-samples');
        for (const ev of samples.slice(0, 5)) {
          const li = document.createElement('li');
          const refLabel = ev.object_number ? `${ev.object_type === 'pr' ? 'PR' : 'Issue'} #${ev.object_number}` : `事件 ${String(ev.event_id || '').slice(0, 10)}`;
          if (ev.url) {
            li.append(link(ev.url, refLabel));
          } else {
            li.append(element('code', ev.event_id || refLabel, 'et-code-chip'));
          }
          li.append(` · ${ev.summary || ev.decision || ''}`);
          if (ev.event_id) li.append(' ', element('code', ev.event_id, 'et-code-chip'));
          ul.append(li);
        }
        sampleWrap.append(ul);
        cardEl.append(sampleWrap);
      }

      // Actions
      const actRow = element('div', '', 'ar-suggestion-actions');
      if (s.status === 'pending') {
        const adoptBlockedByCap = !doubleCap.allowed;
        const adoptBtn = button('一键采纳', async () => {
          if (!state.canWriteConfig || adoptBlockedByCap || busy()) return;
          const permSummary = s.permission_display?.summary_zh
            || formatTriggerPermissionText(perms.github_write_tier, perms.capabilities, actionMode);
          if (!await askConfirm({
            title: `采纳离线规则建议「${cand.name || s.id}」？`,
            body: [
              `将按以下显式权限转正为项目自动化规则，并先执行近 7 天只读干跑校验：${permSummary}`,
              '转正后该建议会标记为已采纳，防止重复采纳。',
            ],
            action: '确认采纳并转正',
          })) return;
          await command('rule_suggestion.adopt', { id: s.id }, state.suggestionsData?.revision);
        }, 'btn-primary');
        adoptBtn.type = 'button';
        adoptBtn.setAttribute('data-testid', 'suggestion-adopt-btn');
        adoptBtn.disabled = !state.canWriteConfig || adoptBlockedByCap || busy();
        if (!state.canWriteConfig) adoptBtn.title = '需要项目配置权限（config.write）才能采纳规则建议';
        else if (adoptBlockedByCap) adoptBtn.title = doubleCap.reason_zh || '权限超过双重封顶限制';

        const discussBtn = button('与管理助手讨论优化', async () => {
          if (typeof openManagementRequest !== 'function') return;
          const prompt = buildSuggestionDiscussionPrompt(s, repoFullName);
          await openManagementRequest(project, prompt, {
            suggestionId: s.id,
            topicKey: `rule-suggestion:${s.id}`,
            title: `优化规则建议：${cand.name || s.id}`,
          });
        }, 'quiet');
        discussBtn.type = 'button';
        discussBtn.setAttribute('data-testid', 'suggestion-discuss-btn');

        const dismissBtn = button('驳回（7 天冷却）', async () => {
          if (!state.canWriteConfig || busy()) return;
          if (!await askConfirm({
            title: `驳回规则建议「${cand.name || s.id}」？`,
            body: ['驳回后同类模式将进入 7 天冷却期，短期内不再重复推送。'],
            action: '确认驳回',
          })) return;
          await command('rule_suggestion.dismiss', { id: s.id, reason: '控制台人工驳回' }, state.suggestionsData?.revision);
        }, 'quiet');
        dismissBtn.type = 'button';
        dismissBtn.setAttribute('data-testid', 'suggestion-dismiss-btn');
        dismissBtn.disabled = !state.canWriteConfig || busy();
        if (!state.canWriteConfig) dismissBtn.title = '需要项目配置权限（config.write）才能驳回规则建议';

        actRow.append(adoptBtn, discussBtn, dismissBtn);
      } else if (s.status === 'adopted') {
        const adoptedBtn = button('已采纳转正（不可重复采纳）', () => {}, 'quiet');
        adoptedBtn.type = 'button';
        adoptedBtn.disabled = true;
        adoptedBtn.setAttribute('data-testid', 'suggestion-already-adopted-btn');
        actRow.append(
          adoptedBtn,
          note(`关联规则 ID：${s.adopted_rule_id || '已转正'}${s.adopted_at ? ` · 采纳于 ${timestamp(s.adopted_at)}` : ''}`),
        );
      } else if (s.status === 'dismissed') {
        actRow.append(note(
          `已于 ${s.dismissed_at ? timestamp(s.dismissed_at) : '此前'} 驳回${s.cooldown_until_ms ? `，冷却至 ${timestamp(new Date(s.cooldown_until_ms).toISOString())}` : ''}。`,
        ));
      } else {
        actRow.append(note(`该建议已失效（${s.expired_reason || '配置变更'}），可点击「扫描最新建议」重新发现。`));
      }
      cardEl.append(actRow);
      grid.append(cardEl);
    }
    suggestionsSlot.append(grid);
  };

  const loadSuggestions = async ({ refresh = false } = {}) => {
    const seq = ++state.suggestionsSeq;
    state.suggestionsLoading = true;
    state.suggestionsErr = '';
    renderSuggestions();
    try {
      const res = await read('list_rule_suggestions', {
        status: state.suggestionStatus,
        refresh,
        limit: 30,
      });
      if (!live() || seq !== state.suggestionsSeq) return;
      state.suggestionsData = res;
      if (typeof res?.can_write_config === 'boolean') state.canWriteConfig = res.can_write_config;
      if (typeof res?.can_manage_schedules === 'boolean') state.canManageSchedules = res.can_manage_schedules;
      if (res?.actor_write_tier) state.actorWriteTier = res.actor_write_tier;
      if (res?.project_capability_ceiling) state.projectCeiling = res.project_capability_ceiling;
      state.suggestionsLoading = false;
      renderPermissionBanner();
      renderSuggestions();
    } catch (err) {
      if (!live() || seq !== state.suggestionsSeq) return;
      if (revoked(err)) return;
      state.suggestionsLoading = false;
      state.suggestionsErr = readErrorText(err);
      renderSuggestions();
    }
  };

  // --- Section 4: Actions Schedule Guard ---
  const mountGuard = () => {
    if (!live()) return;
    guardMount.replaceChildren();
    renderActionsScheduleGuard(guardMount, {
      project,
      read,
      command,
      busy,
      invalidate: revoked,
      active: live,
      editable: state.canManageSchedules,
    });
  };

  // --- Section 3 & 5: Event Intake + Fallback AI Dispatch Prompt ---
  const loadManagerSections = async (notice = '') => {
    try {
      const { manager } = await api(`/api/repositories/${encodeURIComponent(project)}/manager`);
      if (!live()) return;
      state.managerData = manager;
      state.managerErr = '';
      current.manager = manager;

      // Event Intake switches (standalone form with its own Save button; settingsForm reloads project on save)
      const intakeCard = projectEventFiltersCard(manager, target, {
        standalone: true,
      });
      eventIntakeHost.replaceChildren(intakeCard);

      // Sole Fallback AI Dispatch Strategy Prompt at the bottom
      const promptNodes = [];
      if (notice) {
        const flashEl = element('p', notice, 'view-success flash');
        flashEl.setAttribute('role', 'status');
        promptNodes.push(flashEl);
      }
      promptNodes.push(managerPromptCard(manager, loadManagerSections, { editable: state.canWriteConfig }));
      if (manager.migration) promptNodes.push(migrationCard(manager.migration));
      if (current.rules?.imported?.imported_at) promptNodes.push(ruleImportCard(current.rules.imported));
      dispatchPromptHost.replaceChildren(...promptNodes);

      // Trigger deferred anchor scroll if redirected from an old route
      target.automationAnchor?.();
      target.automationAnchor = null;
    } catch (err) {
      if (!live()) return;
      state.managerErr = readErrorText(err);
      eventIntakeHost.replaceChildren(
        consoleState('事件来源配置读取失败', state.managerErr, { retry: () => void loadManagerSections(), retryLabel: '重新读取' }),
      );
      dispatchPromptHost.replaceChildren(
        consoleState('兜底 AI 分派策略提示词读取失败', state.managerErr, { retry: () => void loadManagerSections(), retryLabel: '重新读取' }),
      );
    }
  };

  // Assemble the page in strict M3 order:
  // Top: intro + permission banner + 0 LLM offline suggestions
  // Body: unified deterministic rules & script studio + event intake switches + built-in Actions guard
  // Bottom: sole fallback AI dispatch policy prompt
  renderPermissionBanner();
  page.append(
    feedback,
    introCard,
    permBannerSlot,
    suggestionsSlot,
    rulesSectionCard,
    eventIntakeHost,
    guardSectionCard,
    dispatchPromptHost,
  );

  // Mount unified rules table & script studio
  rulesController = renderUnifiedAutomationRules(rulesMount, {
    project,
    read,
    command,
    busy,
    invalidate: revoked,
    active: live,
    canWriteConfig: state.canWriteConfig,
    canManageSchedules: state.canManageSchedules,
    actorWriteTier: state.actorWriteTier,
    projectCeiling: state.projectCeiling,
    onCapabilities: caps => {
      const prevGuardEditable = state.canManageSchedules;
      state.canWriteConfig = caps.canWriteConfig;
      state.canManageSchedules = caps.canManageSchedules;
      state.actorWriteTier = caps.actorWriteTier;
      state.projectCeiling = caps.projectCeiling;
      renderPermissionBanner();
      if (prevGuardEditable !== state.canManageSchedules) mountGuard();
    },
  });

  // Mount Actions Guard & load Suggestions + Event Intake / Fallback Prompt in parallel
  mountGuard();
  void loadSuggestions({ refresh: false });
  void loadManagerSections();

  return [page];
}
