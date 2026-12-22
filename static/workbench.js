// Human-AI Collaboration Workbench & reusable Action Center cards.
// Mounted as the default tab (`#/projects/:id/overview`) inside static/workspace.js and reused by global #/inbox.
// Strict CSP: zero inline styles/scripts; all tokens via static/shell.css + static/workbench.css.

const WORKBENCH_ACTIVITY_CATEGORIES = [
  ['all', '全部'],
  ['pr', '交付 PR'],
  ['review', '发表检视'],
  ['fix', '修复与跟进'],
  ['human', '请求人工'],
  ['skipped', '跳过与忽略'],
];

const WORKBENCH_ACTIVITY_META = {
  pr: ['交付 PR', 'success'],
  review: ['发表检视', 'info'],
  fix: ['修复与跟进', 'info'],
  human: ['请求人工', 'warning'],
  skipped: ['已跳过', ''],
  report: ['任务交付', ''],
};

function buildDecisionAssistantPrompt(item) {
  const repoLabel = item.full_name || `项目 ${item.repository_id}`;
  const refLabel = item.source_type === 'pr' && item.object_number
    ? `PR #${item.object_number}`
    : item.source_type === 'issue' && item.object_number
      ? `Issue #${item.object_number}`
      : (item.title || `任务 ${item.task_id || ''}`);
  const lines = [
    `请结合仓库 ${repoLabel} 的当前代码与背景，帮我分析并讨论以下待决策事项（先讨论与给建议，未经我确认不要直接发 GitHub 评论或修改代码）：`,
    `- 对象：${refLabel}${item.title ? ` — ${item.title}` : ''}`,
    `- 待决定问题：${item.decision?.question || item.title || '需要人工决策'}`,
  ];
  if (item.decision?.context) lines.push(`- 背景：${item.decision.context}`);
  if (Array.isArray(item.decision?.options) && item.decision.options.length) {
    lines.push('- 候选方案：');
    for (const opt of item.decision.options) {
      lines.push(`  - 方案 ${opt.id}：${opt.title}${opt.recommended ? '（AI 推荐）' : ''}${opt.summary ? ` — ${opt.summary}` : ''}`);
    }
  }
  if (Array.isArray(item.decision?.missing_items) && item.decision.missing_items.length) {
    lines.push(`- 缺失信息：${item.decision.missing_items.join('；')}`);
  }
  if (item.url) lines.push(`- GitHub 链接：${item.url}`);
  return lines.join('\n');
}

function formatWorkbenchWaited(iso) {
  if (!iso) return '';
  if (typeof waitedFor === 'function') {
    const w = waitedFor(iso);
    if (w) return `已等 ${w}`;
  }
  return typeof timestamp === 'function' ? (timestamp(iso) || '') : '';
}

// #55 (slice 2): what a durable decision item says about itself beyond the card its source shows. The server enumerates
// the reason and sends ids and display names; the wording is built here and never stored, so a locale or a rename never
// needs a migration. A workbench card has no `routing` and keeps the card it always was.
const WORKBENCH_ROUTING_REASONS = {
  explicit_assignee: '由人明确指派',
  component_se: '组件 SE',
  architect: '架构师',
  owner_fallback: '项目 Owner 兜底',
  unassigned: '暂未指派',
};

function workbenchDecisionRouting(item) {
  const routing = item.routing;
  if (!routing) return null;
  const rows = [
    ['指派原因', WORKBENCH_ROUTING_REASONS[routing.reason_code] || routing.reason_code || '暂未指派'],
    ['组件', (routing.components || []).map(component => component.name).join('、') || '未归属组件'],
    ['处理人', (routing.assignees || []).map(assignee => assignee.display_name).join('、') || '暂无'],
  ];
  if (routing.assigned_by_name) rows.push(['指派于', `${routing.assigned_by_name}${routing.assigned_at ? ' · ' + (timestamp(routing.assigned_at) || '') : ''}`]);
  const box = element('div', '', 'wb-card-routing');
  box.append(facts(rows));
  return box;
}

function formatWorkbenchDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (typeof formatDurationMs === 'function') return formatDurationMs(ms);
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem ? `${min}m ${rem}s` : `${min}m`;
}

// #50 S2: the four headline efficiency metrics and their health lamps. Values and threshold statuses come from
// `/api/pr-metrics/cross-repo-snapshot` (computed from the existing #42/#13 facts); the UI only formats them.
const EFFICIENCY_METRIC_META = {
  ready_to_merge: { label: 'Ready→合入耗时', short: 'Ready→合入', hint: 'PR 就绪到合入的中位耗时，越低越好' },
  review_round_trip: { label: '检视响应与往返', short: '检视往返', hint: '就绪到首次有效反馈的中位耗时，并列出反馈到批准的往返耗时，越低越好' },
  ai_review_dismissal: { label: 'AI 检视采纳/驳回', short: 'AI 检视', hint: 'AI 检视发现的驳回率，并列出采纳率，越低越好' },
  ci_first_pass: { label: 'CI 首次通过率', short: 'CI 首过率', hint: 'PR 门禁 CI 首次运行即全绿的比例，越高越好' },
};
function efficiencyLampStatusText(status) {
  return status === 'green' ? '绿灯' : status === 'yellow' ? '黄灯' : status === 'red' ? '红灯' : '数据不足';
}
function formatEfficiencyMetricNumber(key, value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  if (key === 'ready_to_merge' || key === 'review_round_trip') {
    return n >= 10 ? `${Math.round(n)}h` : `${Math.round(n * 10) / 10}h`;
  }
  return `${Math.round(n * 10) / 10}%`;
}
function efficiencyMetricSummary(metric) {
  if (!metric) return '—';
  const key = metric.key;
  const d = metric.details || {};
  if (key === 'ai_review_dismissal') {
    const adoption = d.adoption_rate_pct;
    return `采纳 ${formatEfficiencyMetricNumber('pct', adoption)} / 驳回 ${formatEfficiencyMetricNumber('pct', metric.value)}`;
  }
  if (key === 'review_round_trip') {
    const roundTrip = d.round_trip_hours;
    const suffix = roundTrip !== null && roundTrip !== undefined ? ` · 往返 ${formatEfficiencyMetricNumber(key, roundTrip)}` : '';
    return `${formatEfficiencyMetricNumber(key, metric.value)}${suffix}`;
  }
  return formatEfficiencyMetricNumber(key, metric.value);
}
function efficiencyMetricAria(metric) {
  const meta = EFFICIENCY_METRIC_META[metric.key] || { label: metric.key, hint: '' };
  const status = efficiencyLampStatusText(metric.status);
  const baseline = metric.baseline !== null && metric.baseline !== undefined
    ? `，基线 ${formatEfficiencyMetricNumber(metric.key, metric.baseline)}`
    : '';
  const value = metric.value !== null && metric.value !== undefined
    ? `，当前 ${formatEfficiencyMetricNumber(metric.key, metric.value)}`
    : '';
  return `${meta.label}：${status}${value}${baseline}`;
}
function efficiencyMetricHref(repositoryId, key, windowName = '30d') {
  return `#/projects/${encodeURIComponent(String(repositoryId))}/overview/delivery?window=${encodeURIComponent(windowName)}&metric=${encodeURIComponent(key)}`;
}
function renderEfficiencyHeadline(row, { compact = false } = {}) {
  const headline = row && row.headline;
  const metrics = Array.isArray(headline?.metrics) ? headline.metrics : [];
  const wrap = element('div', compact ? 'eff-headline eff-headline-compact' : 'eff-headline');
  wrap.dataset.testid = compact ? 'workbench-headline' : 'efficiency-headline';
  wrap.dataset.projectId = String(row?.repository_id || '');
  const windowName = headline?.window?.name || '30d';
  if (!metrics.length) {
    wrap.append(element('span', '效率健康灯暂无数据', 'eff-empty'));
    return wrap;
  }
  if (!headline.sufficient) {
    wrap.append(element('p', `数据不足：30 天已合 PR 需达到 10 个（当前 ${Number(headline.merged_current || 0)}，基线 ${Number(headline.merged_baseline || 0)}）`, 'eff-insufficient'));
  }
  if (headline.rollback_escape) {
    wrap.append(element('p', '检测到回滚或逃逸信号，健康灯按红灯处理。', 'eff-risk-note'));
  }
  for (const metric of metrics) {
    const meta = EFFICIENCY_METRIC_META[metric.key] || { label: metric.key, short: metric.key, hint: '' };
    const link = element('a', '', `eff-lamp is-${metric.status || 'gray'}`);
    link.href = efficiencyMetricHref(row.repository_id, metric.key, windowName);
    link.dataset.metricKey = metric.key;
    link.dataset.status = metric.status || 'gray';
    link.setAttribute('aria-label', efficiencyMetricAria(metric));
    link.title = `${meta.hint}${metric.baseline !== null && metric.baseline !== undefined ? `；30 天基线 ${formatEfficiencyMetricNumber(metric.key, metric.baseline)}` : ''}`;
    const dot = element('span', '', 'eff-dot'); dot.setAttribute('aria-hidden', 'true');
    link.append(
      dot,
      element('span', compact ? meta.short : meta.label, 'eff-label'),
      element('span', efficiencyMetricSummary(metric), 'eff-value'),
      element('span', efficiencyLampStatusText(metric.status), 'eff-status'),
    );
    wrap.append(link);
  }
  return wrap;
}

function renderWorkbenchStepBar(steps) {
  const list = element('ol', '', 'wb-stepper');
  list.setAttribute('aria-label', '任务执行步骤');
  const arr = Array.isArray(steps) ? steps : [];
  arr.forEach((step, idx) => {
    if (idx > 0) {
      const sep = element('li', '→', 'wb-step-sep');
      sep.setAttribute('aria-hidden', 'true');
      list.append(sep);
    }
    const prefix = step.state === 'done' ? '✓ ' : step.state === 'active' ? '● ' : '';
    const li = element('li', `${prefix}${step.label}`, `wb-step is-${step.state || 'pending'}`);
    li.dataset.stepKey = step.key;
    li.dataset.stepState = step.state || 'pending';
    list.append(li);
  });
  return list;
}

function renderWorkbenchDecisionCard(item, { showProject = false, canWriteTasks = true, onResponded = null, headingTag = 'h3', inlineReply = false } = {}) {
  const card = element('article', '', 'wb-item-card wb-decision-card');
  card.dataset.decisionId = item.id;
  if (item.task_id) card.dataset.taskId = item.task_id;
  const decision = item.decision || {};

  const meta = element('div', '', 'wb-card-meta');
  const badgeTone = decision.kind === 'missing_info' ? 'warning' : decision.kind === 'escalation' ? 'danger' : 'warning';
  meta.append(badge(item.badge_label || '待拍板', badgeTone));
  if (showProject && item.full_name) {
    meta.append(element('span', item.full_name, 'wb-card-repo'));
  }
  const refText = item.source_type === 'pr' && item.object_number
    ? `PR #${item.object_number}`
    : item.source_type === 'issue' && item.object_number
      ? `Issue #${item.object_number}`
      : (item.task_id ? `任务 #${shortId(item.task_id)}` : '待决策事项');
  meta.append(element('span', refText, 'wb-card-ref'));
  if (item.priority && item.priority !== 'P2') {
    meta.append(badge(item.priority, item.priority === 'P0' ? 'danger' : item.priority === 'P1' ? 'warning' : ''));
  }
  const waited = formatWorkbenchWaited(item.waiting_since || item.updated_at);
  if (waited) {
    const timeEl = element('span', waited, 'wb-card-time');
    timeEl.title = typeof timestamp === 'function' ? (timestamp(item.waiting_since || item.updated_at) || '') : '';
    meta.append(timeEl);
  }
  if (item.status === 'overdue') meta.append(badge('已逾期', 'danger'));
  if (item.due_at) {
    const dueEl = element('span', `截止 ${typeof timestamp === 'function' ? (timestamp(item.due_at) || item.due_at) : item.due_at}`, 'wb-card-time');
    dueEl.dataset.decisionDue = item.due_at;
    meta.append(dueEl);
  }
  card.append(meta);

  if (item.title && item.title !== decision.question) {
    card.append(element(headingTag, item.title, 'wb-card-title'));
    card.append(element('p', `需决定：${decision.question || '请确认处理方向'}`, 'wb-card-question'));
  } else {
    card.append(element(headingTag, decision.question || item.title || '需要人工决策', 'wb-card-title'));
  }

  if (decision.context) {
    card.append(element('p', decision.context, 'wb-card-context'));
  }
  if (item.origin && typeof taskOriginCaption === 'function') {
    card.append(element('p', taskOriginCaption(item.origin), 'muted wb-card-context'));
  }

  const options = Array.isArray(decision.options) ? decision.options : [];
  if (options.length) {
    const optList = element('div', '', 'wb-options-list');
    for (const opt of options) {
      const box = element('div', '', 'wb-option-box' + (opt.recommended ? ' is-recommended' : ''));
      box.dataset.optionId = opt.id;
      const head = element('div', '', 'wb-option-head');
      head.append(element('span', `方案 ${opt.id}`, 'wb-option-id'), element('span', opt.title, 'wb-option-title'));
      if (opt.recommended) head.append(badge('AI 推荐', 'info'));
      box.append(head);
      if (opt.summary) box.append(element('p', opt.summary, 'wb-option-detail'));
      const tradeOffs = [opt.pros ? `优点：${opt.pros}` : '', opt.cons ? `代价：${opt.cons}` : ''].filter(Boolean).join(' · ');
      if (tradeOffs) box.append(element('p', tradeOffs, 'wb-option-detail'));
      optList.append(box);
    }
    card.append(optList);
  }

  const missingItems = Array.isArray(decision.missing_items) ? decision.missing_items : [];
  if (missingItems.length) {
    const ul = element('ul', '', 'wb-missing-list');
    for (const m of missingItems) ul.append(element('li', m));
    card.append(ul);
  }

  if (decision.resume_hint) {
    card.append(element('p', `确认后：${decision.resume_hint}`, 'wb-card-context'));
  }

  const routing = workbenchDecisionRouting(item);
  if (routing) card.append(routing);

  const actions = element('div', '', 'wb-card-actions');
  // A durable item says whether this reader may answer it (`can_respond`); a workbench card still answers from what the
  // page was told about the reader's tasks.write.
  const directRespond = Boolean(item.can_respond_directly && item.task_id);
  const permitted = typeof item.can_respond === 'boolean' ? item.can_respond : (canWriteTasks && item.can_write_tasks !== false);
  const canRespond = directRespond && permitted;
  let replyForm = null;

  // #55 §3.3: a reader who may not answer is told that a permitted person must act, so a card without a reply control
  // never reads as a broken one. The card stays read-only: nothing here writes.
  if (directRespond && !permitted) {
    const note = element('p', '你没有回复这项决定的权限，需要有任务回复权限的人来处理。', 'wb-card-readonly');
    note.dataset.decisionReadonly = '1';
    card.append(note);
  }

  if (canRespond) {
    replyForm = element('form', '', 'wb-reply-form');
    replyForm.hidden = !inlineReply;
    replyForm.dataset.decisionReplyForm = item.task_id;
    let selectedOptId = (options.find(o => o.recommended) || options[0])?.id || '';
    const optionMap = new Map(options.map(o => [o.id, o.title]));

    if (options.length) {
      const optRow = element('div', '', 'wb-reply-options');
      const radioName = `wb-opt-${item.task_id}`;
      for (const opt of options) {
        const lbl = element('label', '', 'wb-reply-option-label');
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = radioName;
        radio.value = opt.id;
        radio.checked = opt.id === selectedOptId;
        radio.addEventListener('change', () => { if (radio.checked) selectedOptId = opt.id; });
        lbl.append(radio, document.createTextNode(`方案 ${opt.id}：${opt.title}`));
        optRow.append(lbl);
      }
      replyForm.append(optRow);
    }

    const inputEl = element('textarea', '', 'wb-reply-textarea');
    inputEl.placeholder = options.length
      ? '可选：补充说明你的决定或额外要求…'
      : '输入你的决定或补充信息，提交后任务将立即续跑…';
    inputEl.setAttribute('aria-label', '决策回复与补充说明');

    const fb = element('p', '', 'wb-reply-feedback');
    fb.hidden = true;

    const formActions = element('div', '', 'wb-card-actions');
    const submitBtn = document.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'btn-primary';
    submitBtn.textContent = '回复并继续执行';
    const cancelBtn = button('收起', () => { replyForm.hidden = true; }, 'quiet');
    formActions.append(submitBtn);
    if (!inlineReply) formActions.append(cancelBtn);
    replyForm.append(inputEl, fb, formActions);

    replyForm.addEventListener('submit', async ev => {
      ev.preventDefault();
      const textVal = inputEl.value.trim();
      if (!selectedOptId && !textVal) {
        fb.className = 'wb-reply-feedback view-error';
        fb.setAttribute('role', 'alert');
        fb.textContent = '请先选择一个方案或填写补充说明。';
        fb.hidden = false;
        return;
      }
      submitBtn.disabled = true;
      fb.className = 'wb-reply-feedback muted';
      fb.setAttribute('role', 'status');
      fb.textContent = '正在提交决定并重新入队…';
      fb.hidden = false;
      try {
        // A durable item names the generation the reader saw, so the server refuses an answer to a question that has
        // since changed (409) instead of answering the new one. A workbench card has no item and answers as before.
        const durable = typeof item.revision === 'string' && typeof item.source_fingerprint === 'string';
        await api(`/api/tasks/${encodeURIComponent(item.task_id)}/respond-decision`, 'POST', {
          ...(selectedOptId ? { option_id: selectedOptId, option_title: optionMap.get(selectedOptId) || undefined } : {}),
          ...(textVal ? { instruction: textVal } : {}),
          ...(durable ? { decision_item_id: item.id, decision_revision: item.revision, source_fingerprint: item.source_fingerprint } : {}),
        });
        fb.className = 'wb-reply-feedback view-success';
        fb.textContent = '已记录决定，任务已重新入队继续执行。';
        if (typeof onResponded === 'function') await onResponded(item);
      } catch (err) {
        submitBtn.disabled = false;
        fb.className = 'wb-reply-feedback view-error';
        fb.setAttribute('role', 'alert');
        fb.textContent = `提交失败：${typeof readErrorText === 'function' ? readErrorText(err) : String(err?.message || err)}`;
      }
    });

    const toggleReply = button('直接回复续跑', () => {
      replyForm.hidden = !replyForm.hidden;
      if (!replyForm.hidden) inputEl.focus();
    }, 'btn-primary');
    toggleReply.dataset.decisionRespondTrigger = item.task_id;
    if (!inlineReply) actions.append(toggleReply);
  }

  const ghUrl = decision.source_url || item.url;
  if (ghUrl) {
    // GitHub is the place to act only when this card cannot be answered here; a card that is answerable in the console
    // (by this reader or by a permitted one) keeps a neutral link instead of a primary call to action.
    const ghIsAction = !directRespond;
    const ghLink = link(ghUrl, ghIsAction ? '去 GitHub 确认' : '去 GitHub 查看', `button-link ${ghIsAction ? 'btn-primary' : 'btn-secondary'}`);
    actions.append(ghLink);
  }

  if (typeof openManagementRequest === 'function') {
    const chatBtn = button('与助手讨论', () => {
      void openManagementRequest(item.repository_id, buildDecisionAssistantPrompt(item), {
        newConversation: true,
        topicKey: `workbench-decision:${item.id}`,
        title: `讨论 ${refText}`,
      }).catch(error);
    }, 'btn-secondary');
    chatBtn.dataset.decisionDiscuss = item.id;
    actions.append(chatBtn);
  }

  if (item.task_id && typeof openTask === 'function') {
    const taskBtn = button('查看任务', () => openTask(item.task_id).catch(error), 'quiet');
    taskBtn.dataset.attentionTask = item.task_id;
    actions.append(taskBtn);
  }

  if (inlineReply && replyForm) {
    replyForm.querySelector('.wb-card-actions').append(...actions.children);
    card.append(replyForm);
  } else {
    card.append(actions);
    if (replyForm) card.append(replyForm);
  }
  return card;
}

function renderWorkbenchReviewCard(item, { showProject = false, headingTag = 'h3' } = {}) {
  const isCiFailed = item.review_tier === 'ci_failed';
  const card = element(
    'article',
    '',
    `wb-item-card wb-review-card${isCiFailed ? ' is-ci-failed' : ''}${!item.is_bot_pr ? ' is-human-pr' : ''}${item.high_risk_stale ? ' is-high-risk-stale' : ''}${item.has_conflict ? ' is-conflicted' : ''}`,
  );
  card.dataset.reviewPr = `${item.repository_id}:${item.number}`;
  card.dataset.reviewKind = item.is_bot_pr ? 'bot' : 'human';

  const meta = element('div', '', 'wb-card-meta');
  if (item.high_risk_stale) {
    const hrBadge = badge(`高风险滞留 >${item.high_risk_sla_hours || 24}h (${item.age_hours ?? ''}h)`, 'danger');
    if (Array.isArray(item.high_risk_reasons) && item.high_risk_reasons.length) hrBadge.title = item.high_risk_reasons.join('；');
    meta.append(hrBadge);
  } else if (item.is_high_risk) {
    const hrBadge = badge('高风险敏感', 'warning');
    if (Array.isArray(item.high_risk_reasons) && item.high_risk_reasons.length) hrBadge.title = item.high_risk_reasons.join('；');
    meta.append(hrBadge);
  }
  if (item.has_conflict) {
    meta.append(badge('有合并冲突', 'danger'));
  }
  if (item.is_bot_pr) meta.append(badge('Bot PR', 'info'));
  else meta.append(badge('人类 PR · AI 已检视', 'success'));

  if (showProject && item.full_name) {
    meta.append(element('span', item.full_name, 'wb-card-repo'));
  }

  if (item.workflows_touched) {
    meta.append(badge('含 CI 改动 · 须人工合入', 'warning'));
  }

  if (item.checks && item.checks.total > 0) {
    const c = item.checks;
    const ciLabel = c.failed > 0
      ? `CI ${c.failed} 项失败`
      : c.running > 0
        ? 'CI 运行中'
        : `CI ${c.passed}/${c.total} 通过`;
    const ciTone = c.failed > 0 ? 'danger' : c.running > 0 ? 'info' : 'success';
    const ciBadge = badge(ciLabel, ciTone);
    if (c.failed > 0 && Array.isArray(c.failed_names) && c.failed_names.length) {
      ciBadge.title = `失败检查：${c.failed_names.join('、')}`;
    }
    meta.append(ciBadge);
  }

  const waited = formatWorkbenchWaited(item.waiting_since || item.delivered_at || item.reviewed_at);
  if (waited) {
    const timeEl = element('span', waited, 'wb-card-time');
    timeEl.title = typeof timestamp === 'function' ? (timestamp(item.waiting_since || item.delivered_at || item.reviewed_at) || '') : '';
    meta.append(timeEl);
  }
  card.append(meta);

  card.append(element(headingTag, `PR #${item.number} · ${item.title || `Pull Request #${item.number}`}`, 'wb-card-title'));

  const subParts = [];
  if (item.source_issue_number) subParts.push(`来源 Issue #${item.source_issue_number}`);
  if (Number.isSafeInteger(item.diff_files_count)) subParts.push(`改 ${item.diff_files_count} 个文件`);
  if (item.is_bot_pr && item.revisions > 0) subParts.push(`第 ${item.revisions + 1} 轮交付`);
  if (!item.is_bot_pr) {
    if (item.actionable_findings_count > 0) {
      subParts.push(`AI 发现 ${item.actionable_findings_count} 项待处理意见（共 ${item.findings_count} 条）`);
    } else if (item.findings_count > 0) {
      subParts.push(`AI 无阻塞意见（${item.findings_count} 条建议）`);
    } else {
      subParts.push('AI 检视通过，无阻塞意见');
    }
  }
  if (subParts.length) {
    card.append(element('p', subParts.join(' · '), 'wb-card-context'));
  }
  if (Array.isArray(item.high_risk_reasons) && item.high_risk_reasons.length) {
    card.append(element('p', `高风险范围：${item.high_risk_reasons.slice(0, 2).join('；')}`, 'wb-card-risk-note'));
  }

  const summaryText = item.is_bot_pr
    ? (isCiFailed && item.checks?.failed_names?.length
        ? `失败检查：${item.checks.failed_names.slice(0, 4).join('、')}${item.checks.failed_names.length > 4 ? ' 等' : ''}`
        : (item.summary || item.reason || ''))
    : (item.recommendation || item.reason || '');
  if (summaryText) {
    card.append(element('p', summaryText, 'wb-card-context'));
  }

  const actions = element('div', '', 'wb-card-actions');
  if (item.url) {
    actions.append(link(item.url, '去 GitHub 检视', 'button-link btn-primary'));
  }
  if (item.source_issue_url && item.source_issue_number) {
    actions.append(link(item.source_issue_url, `查看 Issue #${item.source_issue_number}`, 'button-link btn-secondary'));
  }
  if (item.task_id && typeof openTask === 'function') {
    const btn = button(item.is_bot_pr ? '查看交付详情' : '查看检视任务', () => openTask(item.task_id).catch(error), 'quiet');
    btn.dataset.attentionTask = item.task_id;
    actions.append(btn);
  }
  card.append(actions);
  return card;
}

function renderWorkbenchBlockerRow(item, { showProject = false, headingTag = 'h3' } = {}) {
  const row = element('article', '', 'wb-blocker-row');
  row.dataset.blockerTaskId = item.task_id;
  row.dataset.taskId = item.task_id;

  const copy = element('div', '', 'wb-blocker-copy');
  const meta = element('div', '', 'wb-card-meta');
  meta.append(state(item.status));
  if (showProject && item.full_name) meta.append(element('span', item.full_name, 'wb-card-repo'));
  if (item.priority) {
    const level = typeof consolePriority !== 'undefined' && consolePriority[item.priority]
      ? `${item.priority} ${consolePriority[item.priority]}`
      : item.priority;
    meta.append(badge(level, item.priority === 'P0' ? 'danger' : item.priority === 'P1' ? 'warning' : ''));
  }
  const waited = formatWorkbenchWaited(item.waiting_since || item.updated_at);
  if (waited) meta.append(element('span', waited, 'wb-card-time'));
  copy.append(meta);

  copy.append(element(headingTag, item.summary || item.task_id, 'wb-card-title'));
  const causeText = [item.error_cause?.label, item.error_cause?.action].filter(Boolean).join('：');
  if (causeText) copy.append(element('p', causeText, 'wb-card-context'));
  else if (item.error_code) copy.append(element('p', `原因代码：${item.error_code}`, 'wb-card-context'));

  const actions = element('div', '', 'wb-blocker-actions');
  if (item.fix_route && item.fix_label) {
    const fixLink = element('a', item.fix_label, 'button-link btn-secondary');
    fixLink.href = item.fix_route;
    actions.append(fixLink);
  }
  if (typeof openTask === 'function') {
    const openBtn = button('查看任务', () => openTask(item.task_id).catch(error), 'quiet');
    openBtn.dataset.attentionTask = item.task_id;
    actions.append(openBtn);
  }

  row.append(copy, actions);
  return row;
}

function createCollaborationWorkbenchController({
  repositoryId,
  container,
  alive,
  onRevoke,
  onLiveCapacity,
  onPendingBadge,
  onDeliveryBadge,
  onCanWriteTasks,
}) {
  const wbState = {
    data: null,
    loading: false,
    error: null,
    activityFilter: 'all',
    activityOffset: 0,
    activityLimit: 20,
    blockersExpanded: null, // null = auto
    lastRevision: null,
    reqSeq: 0,
  };

  async function loadFull({ resetOffset = false } = {}) {
    if (resetOffset) wbState.activityOffset = 0;
    const seq = ++wbState.reqSeq;
    wbState.loading = !wbState.data;
    wbState.error = null;
    if (wbState.loading) render();
    try {
      const params = new URLSearchParams({
        activity_filter: wbState.activityFilter,
        activity_limit: String(wbState.activityLimit),
        activity_offset: String(wbState.activityOffset),
      });
      const data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/workbench?${params}`);
      if (!alive() || seq !== wbState.reqSeq) return;
      wbState.data = data;
      wbState.lastRevision = data.revision || null;
      wbState.loading = false;
      wbState.error = null;
      if (typeof onLiveCapacity === 'function') {
        onLiveCapacity({
          running: data.counts?.running ?? 0,
          queued: data.counts?.queued ?? 0,
          slots: data.counts?.slots ?? '—',
        });
      }
      if (typeof onPendingBadge === 'function') {
        const pendingHuman = Number(data.counts?.decisions ?? 0) + Number(data.counts?.human_reviews ?? 0);
        onPendingBadge(pendingHuman);
      }
      if (typeof onDeliveryBadge === 'function' && data.delivery_guardrails) {
        const dg = data.delivery_guardrails;
        const breached = Boolean(dg.main_ci?.breached || dg.high_risk_stale?.breached || dg.open_conflicts?.breached);
        const attention = !breached && dg.main_ci?.status === 'broken';
        onDeliveryBadge(breached ? 'breached' : attention ? 'attention' : 'healthy');
      }
      if (typeof onCanWriteTasks === 'function') {
        onCanWriteTasks(data.can_write_tasks !== false);
      }
      render();
      if (typeof tryRestoreTaskReturn === 'function') tryRestoreTaskReturn({ settle: true });
    } catch (err) {
      if (!alive() || seq !== wbState.reqSeq) return;
      if (typeof onRevoke === 'function' && onRevoke(err)) return;
      wbState.loading = false;
      wbState.error = err;
      render();
    }
  }

  async function pollStatus() {
    if (!alive()) return;
    try {
      const st = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/workbench/status`);
      if (!alive()) return;
      if (typeof onLiveCapacity === 'function') {
        onLiveCapacity({ running: st.running ?? 0, queued: st.queued ?? 0, slots: st.slots ?? '—' });
      }
      // Do not clobber an open inline decision reply composer while the user is typing.
      const hasActiveReplyInput = Boolean(container.querySelector('.wb-reply-form:not([hidden])'));
      if (st.revision && st.revision !== wbState.lastRevision && !hasActiveReplyInput) {
        await loadFull();
      } else if (typeof refreshWorkbenchTimes === 'function') {
        refreshWorkbenchTimes(container);
      }
    } catch (err) {
      if (!alive()) return;
      if (typeof onRevoke === 'function') onRevoke(err);
    }
  }

  function scrollToSection(testId, expandBlockers = false) {
    if (expandBlockers) {
      wbState.blockersExpanded = true;
      const details = container.querySelector('[data-testid="workbench-section-blockers"]');
      if (details) details.open = true;
    }
    container.querySelector(`[data-testid="${testId}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function render() {
    if (!container.isConnected) return;
    if (wbState.loading && !wbState.data) {
      container.replaceChildren(consoleState('正在载入人机协作看板', '正在读取待决定事项、待检视 PR 与 AI 实时工作状态。', { tone: 'loading' }));
      return;
    }
    if (wbState.error && !wbState.data) {
      container.replaceChildren(consoleState('协作看板未能读取', `${readErrorText(wbState.error)}。可用下方按钮重试。`, {
        tone: 'error',
        retry: () => void loadFull(),
      }));
      return;
    }
    const data = wbState.data;
    if (!data) return;

    const root = element('div', '', 'wb-root');
    const counts = data.counts || {};
    const decisions = Array.isArray(data.decisions) ? data.decisions : [];
    const botPrs = Array.isArray(data.human_reviews?.bot_prs) ? data.human_reviews.bot_prs : [];
    const humanPrs = Array.isArray(data.human_reviews?.human_prs) ? data.human_reviews.human_prs : [];
    const running = Array.isArray(data.running) ? data.running : [];
    const queued = Array.isArray(data.queued) ? data.queued : [];
    const blockers = Array.isArray(data.blockers) ? data.blockers : [];
    const activity = data.recent_activity || { items: [], counts: {}, total: 0, has_more: false };

    if (wbState.error) {
      const stale = element('p', `${readErrorText(wbState.error)}。当前保留上次成功数据，可能已过期。`, 'view-error');
      stale.setAttribute('role', 'alert');
      root.append(stale);
    }

    // Top Status Strip (4 clickable action counters)
    const strip = element('div', '', 'wb-status-strip');
    strip.dataset.testid = 'workbench-status-strip';
    const makeStripPill = (label, valueText, toneClass, targetTestId, expandBlockers = false) => {
      const btn = button('', () => scrollToSection(targetTestId, expandBlockers), `quiet wb-strip-pill${toneClass ? ' ' + toneClass : ''}`);
      btn.append(element('span', label, 'wb-strip-label'), element('strong', valueText, 'wb-strip-value'));
      return btn;
    };
    // #55 (slice 2): the pill is the reader's own queue, counted by the server on the items routed to this person. The
    // section below it lists every decision source of the project, so its count is the server's count of exactly that
    // list; the durable count (`counts.all_decisions`) can be one projection tick behind the cards it heads.
    const myDecisions = Number(counts.my_decisions ?? counts.decisions ?? 0);
    const listedDecisions = Number(counts.decisions ?? decisions.length);
    strip.append(
      makeStripPill('待我决定', String(myDecisions), myDecisions > 0 ? 'is-warning' : '', 'workbench-section-decisions'),
      makeStripPill('待我检视 PR', String(counts.human_reviews ?? 0), (counts.human_reviews ?? 0) > 0 ? 'is-info' : '', 'workbench-section-reviews'),
      makeStripPill('AI 运行中', `${counts.running ?? 0}/${counts.slots ?? '—'} 并发名额${(counts.queued ?? 0) > 0 ? ` · 排队 ${counts.queued}` : ''}`, (counts.running ?? 0) > 0 ? 'is-info' : '', 'workbench-section-running'),
      makeStripPill('系统异常', String(counts.blockers ?? 0), (counts.blockers ?? 0) > 0 ? 'is-danger' : '', 'workbench-section-blockers', true),
    );
    root.append(strip);

    // Real-time Delivery Guardrails Strip (Main CI Red Duration + High-Risk PR Stale >24h + Open Conflict Ratio)
    if (data.delivery_guardrails) {
      const dg = data.delivery_guardrails;
      const mc = dg.main_ci || {};
      const hr = dg.high_risk_stale || {};
      const cf = dg.open_conflicts || {};
      const guardBar = element('div', '', 'wb-guardrail-strip');
      guardBar.dataset.testid = 'workbench-delivery-guardrails';

      const makeGuardLink = (href, label, value, toneClass, testId) => {
        const a = element('a', '', `wb-guard-pill${toneClass ? ' ' + toneClass : ''}`);
        a.href = href;
        a.dataset.testid = testId;
        a.append(element('span', label, 'wb-guard-label'), element('strong', value, 'wb-guard-value'));
        return a;
      };

      const ciTone = mc.breached ? 'is-danger' : mc.status === 'broken' ? 'is-warning' : mc.status === 'healthy' ? 'is-success' : '';
      const ciVal = mc.status === 'broken'
        ? `红灯 ${mc.red_duration_hours}h${mc.breached ? ` (>${mc.sla_hours}h)` : ''}`
        : mc.status === 'healthy' ? '绿灯正常' : '暂无记录';
      const hrTone = hr.breached ? 'is-danger' : '';
      const hrVal = hr.breached ? `${hr.count} 个滞留告警` : '0 个';
      const cfTone = cf.breached ? 'is-danger' : (cf.conflicted_count > 0 ? 'is-warning' : '');
      const cfVal = `${cf.conflict_ratio_pct ?? 0}% (${cf.conflicted_count ?? 0}/${cf.open_non_draft_count ?? 0})`;

      guardBar.append(
        makeGuardLink(`#/projects/${repositoryId}/overview/delivery`, `默认分支 ${dg.default_branch || 'main'} CI`, ciVal, ciTone, 'wb-guard-main-ci'),
        makeGuardLink(`#/projects/${repositoryId}/overview/prs?filter=high_risk_stale`, `高风险 PR 滞留 >${hr.sla_hours || 24}h`, hrVal, hrTone, 'wb-guard-high-risk'),
        makeGuardLink(`#/projects/${repositoryId}/overview/prs?filter=conflicted`, '开放 PR 冲突占比', cfVal, cfTone, 'wb-guard-conflicts'),
      );
      root.append(guardBar);
    }

    // Top 2-column Action Grid: ① Decision Needed + ② Human Review PRs
    const actionGrid = element('div', '', 'wb-action-grid');

    // ① Decision Needed
    const decSec = element('section', '', 'wb-section');
    decSec.dataset.testid = 'workbench-section-decisions';
    const decHead = element('div', '', 'wb-section-head');
    const decTitleGroup = element('div', '', 'wb-section-title-group');
    decTitleGroup.append(
      element('h2', '需要人决定', 'wb-section-title'),
      element('span', String(listedDecisions), `wb-section-count${listedDecisions ? ' is-warning' : ''}`),
    );
    decHead.append(decTitleGroup);
    decSec.append(decHead);
    if (!decisions.length) {
      decSec.append(element('p', '目前没有需要你拍板、确认或补充信息的事项。', 'wb-empty-note'));
    } else {
      const list = element('div', '', 'wb-card-list');
      for (const item of decisions) {
        list.append(renderWorkbenchDecisionCard(item, {
          showProject: false,
          canWriteTasks: data.can_write_tasks !== false,
          onResponded: () => loadFull(),
          headingTag: 'h3',
        }));
      }
      decSec.append(list);
    }

    // ② Human Review & Merge PRs
    const revSec = element('section', '', 'wb-section');
    revSec.dataset.testid = 'workbench-section-reviews';
    const revHead = element('div', '', 'wb-section-head');
    const revTitleGroup = element('div', '', 'wb-section-title-group');
    const revTotal = botPrs.length + humanPrs.length;
    revTitleGroup.append(
      element('h2', '需要人检视与合入', 'wb-section-title'),
      element('span', String(revTotal), `wb-section-count${revTotal ? ' is-info' : ''}`),
    );
    const allPrLink = element('a', '全部 PR →', 'wb-section-link');
    allPrLink.href = `#/projects/${repositoryId}/overview/prs`;
    revHead.append(revTitleGroup, allPrLink);
    revSec.append(revHead);

    if (!revTotal) {
      revSec.append(element('p', '当前没有等待人工检视或合入的 PR。', 'wb-empty-note'));
    } else {
      if (botPrs.length) {
        const subA = element('div', '', 'wb-subgroup');
        subA.append(element('p', `Bot 已交付 PR（${botPrs.length}）`, 'wb-subgroup-title'));
        const list = element('div', '', 'wb-card-list');
        for (const pr of botPrs) list.append(renderWorkbenchReviewCard(pr, { showProject: false, headingTag: 'h3' }));
        subA.append(list);
        revSec.append(subA);
      }
      if (humanPrs.length) {
        const subB = element('div', '', 'wb-subgroup');
        subB.append(element('p', `人类 PR · AI 已检视（${humanPrs.length}）`, 'wb-subgroup-title'));
        const list = element('div', '', 'wb-card-list');
        for (const pr of humanPrs) list.append(renderWorkbenchReviewCard(pr, { showProject: false, headingTag: 'h3' }));
        subB.append(list);
        revSec.append(subB);
      }
    }

    actionGrid.append(decSec, revSec);
    root.append(actionGrid);

    // ③ AI Now Running + Queued
    const runSec = element('section', '', 'wb-section');
    runSec.dataset.testid = 'workbench-section-running';
    const runHead = element('div', '', 'wb-section-head');
    const runTitleGroup = element('div', '', 'wb-section-title-group');
    runTitleGroup.append(
      element('h2', 'AI 正在干什么', 'wb-section-title'),
      element('span', `${counts.running ?? 0}/${counts.slots ?? '—'} 并发名额`, `wb-section-count${running.length ? ' is-info' : ''}`),
    );
    if ((counts.queued ?? 0) > 0) {
      runTitleGroup.append(badge(`排队 ${counts.queued} 项`, 'warning'));
    }
    const rolesDrillLink = element('a', '角色并发详情 →', 'wb-section-link');
    rolesDrillLink.href = `#/projects/${repositoryId}/ai/roles?view=board`;
    runHead.append(runTitleGroup, rolesDrillLink);
    runSec.append(runHead);

    if (!running.length) {
      runSec.append(element('p', 'AI 当前空闲，等待新的 GitHub 事件、定时任务或手动指令。', 'wb-empty-note'));
    } else {
      const list = element('div', '', 'wb-card-list');
      for (const item of running) {
        const row = element('article', '', 'wb-running-row');
        row.dataset.runningTask = item.task_id;
        row.dataset.taskId = item.task_id;

        const headLine = element('div', '', 'wb-running-head');
        const pulse = element('span', '', 'flow-pulse-dot');
        pulse.setAttribute('aria-hidden', 'true');
        const refText = item.object_number
          ? `${item.object_type === 'pr' ? 'PR' : 'Issue'} #${item.object_number}`
          : `任务 #${shortId(item.task_id)}`;
        const roleLabel = item.active_harness_label
          ? `${item.active_role_name} (${item.active_harness_label})`
          : item.active_role_name;
        const elapsed = typeof formatElapsedText === 'function' ? formatElapsedText(item.started_at) : '';
        const elapsedEl = element('span', elapsed ? `已跑 ${elapsed}` : '', 'wb-card-time');
        if (item.started_at) elapsedEl.dataset.startedAt = item.started_at;

        headLine.append(
          pulse,
          element('span', refText, 'wb-card-ref'),
          badge(roleLabel, 'info'),
          element('span', item.summary, 'wb-running-summary'),
          elapsedEl,
        );
        if (typeof openTask === 'function') {
          const openBtn = button('查看实时过程', () => openTask(item.task_id).catch(error), 'quiet');
          openBtn.dataset.attentionTask = item.task_id;
          headLine.append(openBtn);
        }
        row.append(headLine);
        if (item.live_operation) {
          row.append(element('p', item.live_operation, 'wb-live-op'));
        }
        if (Array.isArray(item.steps) && item.steps.length) {
          row.append(renderWorkbenchStepBar(item.steps));
        }
        list.append(row);
      }
      runSec.append(list);
    }

    if (queued.length) {
      const qBlock = element('div', '', 'wb-queued-block');
      qBlock.append(element('p', `排队与等待中（${data.queued_total ?? queued.length}）`, 'wb-subgroup-title'));
      for (const q of queued) {
        const qRow = element('div', '', 'wb-queued-row');
        qRow.dataset.queuedTask = q.task_id;
        const qRef = q.object_number
          ? `${q.object_type === 'pr' ? 'PR' : 'Issue'} #${q.object_number}`
          : `#${shortId(q.task_id)}`;
        qRow.append(
          element('span', `#${q.position}`, 'wb-queued-pos'),
          badge(q.priority || 'P2', q.priority === 'P0' ? 'danger' : q.priority === 'P1' ? 'warning' : ''),
          element('span', qRef, 'wb-card-ref'),
          element('span', q.summary, 'wb-queued-title'),
          badge(q.wait_reason || '排队中', q.wait_reason_code === 'role_capacity' || q.wait_reason_code === 'rate_limit' ? 'warning' : ''),
        );
        if (typeof openTask === 'function') {
          const btn = button('查看', () => openTask(q.task_id).catch(error), 'btn-text linkish');
          btn.dataset.attentionTask = q.task_id;
          qRow.append(btn);
        }
        qBlock.append(qRow);
      }
      runSec.append(qBlock);
    }
    root.append(runSec);

    // ④ Recent Activity (human-readable outcome feed + dispatch skip reasons)
    const actSec = element('section', '', 'wb-section');
    actSec.dataset.testid = 'workbench-section-activity';
    const actHead = element('div', '', 'wb-section-head');
    const actTitleGroup = element('div', '', 'wb-section-title-group');
    actTitleGroup.append(
      element('h2', 'AI 最近干了什么', 'wb-section-title'),
      element('span', String(activity.counts?.all ?? activity.total ?? 0), 'wb-section-count'),
    );
    const tasksDrillLink = element('a', '全部任务表 →', 'wb-section-link');
    tasksDrillLink.href = `#/projects/${repositoryId}/overview/tasks`;
    actHead.append(actTitleGroup, tasksDrillLink);
    actSec.append(actHead);

    const filterRow = element('div', '', 'wb-activity-filters');
    filterRow.setAttribute('role', 'group');
    filterRow.setAttribute('aria-label', '最近动态分类筛选');
    for (const [catKey, catLabel] of WORKBENCH_ACTIVITY_CATEGORIES) {
      const catCount = activity.counts?.[catKey] ?? 0;
      const btn = button('', () => {
        if (wbState.activityFilter === catKey) return;
        wbState.activityFilter = catKey;
        void loadFull({ resetOffset: true });
      }, 'quiet wb-activity-pill');
      btn.dataset.activityFilter = catKey;
      btn.setAttribute('aria-pressed', String(wbState.activityFilter === catKey));
      btn.append(element('span', catLabel), element('strong', String(catCount)));
      filterRow.append(btn);
    }
    actSec.append(filterRow);

    const actItems = Array.isArray(activity.items) ? activity.items : [];
    if (!actItems.length) {
      actSec.append(element('p', '近 7 天在当前分类下没有已完成的成果或跳过记录。', 'wb-empty-note'));
    } else {
      const actList = element('div', '', 'wb-activity-list');
      for (const item of actItems) {
        const row = element('article', '', 'wb-activity-row');
        row.dataset.activityItem = item.id;
        row.dataset.activityCategory = item.category;

        const relTime = typeof waitedFor === 'function' && item.occurred_at ? `${waitedFor(item.occurred_at)}前` : (timestamp(item.occurred_at) || '—');
        const timeEl = element('span', relTime, 'wb-activity-time');
        timeEl.title = typeof timestamp === 'function' ? (timestamp(item.occurred_at) || '') : '';
        if (item.occurred_at) timeEl.dataset.updatedAt = item.occurred_at;

        const [catLabel, catTone] = WORKBENCH_ACTIVITY_META[item.category] || ['动态', ''];
        const catBadge = badge(catLabel, catTone);

        const body = element('div', '', 'wb-activity-body');
        body.append(element('p', item.headline, 'wb-activity-headline'));
        const detailParts = [];
        if (item.detail) detailParts.push(item.detail);
        if (item.duration_ms != null) {
          const dur = formatWorkbenchDuration(item.duration_ms);
          if (dur) detailParts.push(`耗时 ${dur}`);
        }
        if (detailParts.length) body.append(element('p', detailParts.join(' · '), 'wb-activity-detail'));

        const actActions = element('div', '', 'wb-activity-actions');
        if (item.pr_url && item.pr_number) {
          actActions.append(link(item.pr_url, `PR #${item.pr_number}`, 'issue-pr-link'));
        } else if (item.object_url && item.object_number) {
          actActions.append(link(item.object_url, `${item.object_type === 'pr' ? 'PR' : 'Issue'} #${item.object_number}`, 'issue-pr-link'));
        }
        if (item.task_id && typeof openTask === 'function') {
          const btn = button('详情', () => openTask(item.task_id).catch(error), 'btn-text linkish');
          btn.dataset.attentionTask = item.task_id;
          actActions.append(btn);
        }

        row.append(timeEl, catBadge, body, actActions);
        actList.append(row);
      }
      actSec.append(actList);

      if (wbState.activityOffset > 0 || activity.has_more) {
        const pager = element('div', '', 'wb-card-actions');
        if (wbState.activityOffset > 0) {
          pager.append(button('上一页', () => {
            wbState.activityOffset = Math.max(0, wbState.activityOffset - wbState.activityLimit);
            void loadFull();
          }, 'quiet'));
        }
        if (activity.has_more) {
          pager.append(button('下一页', () => {
            wbState.activityOffset += wbState.activityLimit;
            void loadFull();
          }, 'quiet'));
        }
        actSec.append(pager);
      }
    }
    root.append(actSec);

    // ⑤ Collapsible System & Ops Blockers section (kept strictly separate from business decisions)
    const blockersFold = element('details', '', `wb-blockers-fold${blockers.length ? ' has-blockers' : ''}`);
    blockersFold.dataset.testid = 'workbench-section-blockers';
    const defaultOpen = blockers.length > 0 && decisions.length === 0 && revTotal === 0;
    blockersFold.open = wbState.blockersExpanded !== null ? wbState.blockersExpanded : defaultOpen;
    blockersFold.addEventListener('toggle', () => { wbState.blockersExpanded = blockersFold.open; });

    const sum = element('summary', '', 'wb-blockers-summary');
    const sumLeft = element('span', '', 'wb-blockers-summary-left');
    sumLeft.append(
      element('span', '系统与运维异常'),
      element('span', String(data.blockers_total ?? blockers.length), `wb-section-count${blockers.length ? ' is-danger' : ''}`),
    );
    sum.append(sumLeft, element('span', blockers.length ? '点击展开/收起配置、权限与运行异常' : '当前无系统故障', 'muted'));
    blockersFold.append(sum);

    const bBody = element('div', '', 'wb-blockers-body');
    bBody.append(element('h2', '系统与运维异常明细', 'sr-only'));
    if (!blockers.length) {
      bBody.append(element('p', '当前没有待修复的模型配置、GitHub 权限、项目电脑异常或失败任务。', 'wb-empty-note'));
    } else {
      for (const b of blockers) {
        bBody.append(renderWorkbenchBlockerRow(b, { showProject: false, headingTag: 'h3' }));
      }
    }
    blockersFold.append(bBody);
    root.append(blockersFold);

    container.replaceChildren(root);
  }

  return { loadFull, pollStatus, render };
}

// #50 S1: the daily workbench home (`#/workbench`). Three read-only sections backed by existing APIs; each section
// loads, fails and retries on its own, so one slow or broken source never hides the other two.
async function renderConsoleWorkbench(request) {
  const page = $('console-page');
  if (!page) return;
  const head = element('div', '', 'console-page-head console-page-head-split');
  const title = element('div', '', 'console-page-head-copy');
  title.append(
    element('p', '日常工作台', 'eyebrow'),
    element('h1', '工作台'),
    element('p', '集中查看待你决定或检视的事项、正在进行的 Bot 任务与项目交付速览；三个区块独立读取，互不影响。', 'muted'),
  );
  const refresh = button('刷新工作台', () => { void renderConsoleWorkbench(++renderVersion); }, 'btn-secondary');
  refresh.dataset.testid = 'workbench-refresh';
  head.append(title, refresh);

  const root = element('div', '', 'wb-root wb-home');
  root.dataset.testid = 'workbench-home';
  const alive = () => request === renderVersion && tab === 'workbench' && root.isConnected;
  const makeSection = (heading, { linkHref = '', linkText = '', testid }) => {
    const section = element('section', '', 'wb-section wb-home-section');
    section.dataset.testid = testid;
    const sectionHead = element('div', '', 'wb-section-head');
    const titleGroup = element('div', '', 'wb-section-title-group');
    const count = element('span', '—', 'wb-section-count');
    titleGroup.append(element('h2', heading, 'wb-section-title'), count);
    sectionHead.append(titleGroup);
    if (linkHref) {
      const link = element('a', linkText, 'wb-section-link');
      link.href = linkHref;
      sectionHead.append(link);
    }
    const body = element('div', '', 'wb-home-body');
    section.append(sectionHead, body);
    root.append(section);
    return { body, count };
  };
  const setCount = (section, text, tone = '') => {
    section.count.textContent = text;
    section.count.className = 'wb-section-count' + (tone ? ' is-' + tone : '');
  };
  const loadSection = async (body, opts) => {
    body.replaceChildren(consoleState(opts.loadingTitle, opts.loadingText, { tone: 'loading' }));
    try {
      const data = await api(opts.url);
      if (!alive()) return;
      opts.render(data);
    } catch (err) {
      if (!alive()) return;
      body.replaceChildren(consoleState(opts.errorTitle, `${readErrorText(err)}。${opts.errorNote || ''}`, {
        tone: 'error',
        retry: () => void loadSection(body, opts),
      }));
    }
  };

  const action = makeSection('待我处理', { linkHref: '#/inbox', linkText: '查看全部待处理 →', testid: 'workbench-home-action' });
  const loadAction = () => loadSection(action.body, {
    url: '/api/workbench?section=all&limit=50&offset=0',
    loadingTitle: '正在读取待处理事项',
    loadingText: '按当前授权范围汇总待决定与待检视 PR。',
    errorTitle: '待处理事项未能读取',
    errorNote: '尚不能判断是否有待处理事项。',
    render(data) {
      const decisions = Array.isArray(data.decisions) ? data.decisions : [];
      const reviews = Array.isArray(data.human_reviews) ? data.human_reviews : [];
      const total = (Number(data.counts?.decisions) || decisions.length) + (Number(data.counts?.human_reviews) || reviews.length);
      setCount(action, String(total), total ? 'warning' : '');
      const body = action.body;
      body.replaceChildren();
      if (!decisions.length && !reviews.length) {
        body.append(consoleState('当前没有待我处理的事项', '未发现待拍板决定或待检视 PR；这不代表所有任务都已成功。'));
        return;
      }
      const max = 3;
      if (decisions.length) {
        const group = element('div', '', 'wb-inbox-group');
        group.dataset.testid = 'workbench-home-decisions';
        group.append(element('p', `待我决定 · ${decisions.length} 项`, 'wb-subgroup-title'));
        const list = element('div', '', 'wb-card-list');
        for (const item of decisions.slice(0, max)) {
          list.append(renderWorkbenchDecisionCard(item, { showProject: true, canWriteTasks: false, headingTag: 'h3' }));
        }
        group.append(list);
        if (decisions.length > max) group.append(element('p', `还有 ${decisions.length - max} 项待决定，请到待处理查看全部。`, 'muted'));
        body.append(group);
      }
      if (reviews.length) {
        const group = element('div', '', 'wb-inbox-group');
        group.dataset.testid = 'workbench-home-reviews';
        group.append(element('p', `待我检视 PR · ${reviews.length} 项`, 'wb-subgroup-title'));
        const list = element('div', '', 'wb-card-list');
        for (const pr of reviews.slice(0, max)) {
          list.append(renderWorkbenchReviewCard(pr, { showProject: true, headingTag: 'h3' }));
        }
        group.append(list);
        if (reviews.length > max) group.append(element('p', `还有 ${reviews.length - max} 项待检视 PR，请到待处理查看全部。`, 'muted'));
        body.append(group);
      }
    },
  });

  const running = makeSection('进行中 Bot', { testid: 'workbench-home-running' });
  const loadRunning = () => loadSection(running.body, {
    url: '/api/tasks?group=active&limit=6&summary=1',
    loadingTitle: '正在读取进行中的 Bot 任务',
    loadingText: '按当前授权范围汇总正在执行的任务。',
    errorTitle: '进行中任务未能读取',
    errorNote: '尚不能判断 Bot 当前是否在运行。',
    render(data) {
      const tasks = Array.isArray(data.tasks) ? data.tasks : [];
      const summary = data.summary || {};
      const active = Number(summary.active ?? tasks.length) || 0;
      const queued = Number(summary.queued ?? 0) || 0;
      setCount(running, `${active} 运行中${queued ? ` · ${queued} 排队` : ''}`, active ? 'info' : '');
      const body = running.body;
      body.replaceChildren();
      if (!tasks.length) {
        body.append(consoleState('当前没有进行中的 Bot 任务', queued ? `有 ${queued} 项任务在排队等待。` : 'Bot 当前空闲，等待新的 GitHub 事件、定时任务或手动指令。'));
        return;
      }
      const list = element('div', '', 'wb-card-list');
      for (const task of tasks) {
        const row = element('article', '', 'wb-running-row wb-home-task');
        row.dataset.taskId = String(task.id);
        const meta = element('div', '', 'wb-card-meta');
        const pulse = element('span', '', 'flow-pulse-dot');
        pulse.setAttribute('aria-hidden', 'true');
        meta.append(pulse, state(task.status));
        if (task.full_name) meta.append(element('span', task.full_name, 'wb-card-repo'));
        const refText = task.object_number != null
          ? `${String(task.kind || '').endsWith('.pr') ? 'PR' : 'Issue'} #${task.object_number}`
          : `任务 #${typeof shortId === 'function' ? shortId(task.id) : String(task.id).slice(0, 12)}`;
        meta.append(element('span', refText, 'wb-card-ref'));
        if (task.priority && task.priority !== 'P2') {
          meta.append(badge(task.priority, task.priority === 'P0' ? 'danger' : 'warning'));
        }
        const updated = typeof timestamp === 'function' ? timestamp(task.updated_at) : '';
        if (updated) meta.append(element('span', `更新于 ${updated}`, 'wb-card-time'));
        row.append(meta);
        row.append(element('h3', task.summary || refText, 'wb-card-title'));
        const context = [];
        if (typeof projectTaskLabel === 'function') context.push(projectTaskLabel(task));
        if (task.origin && typeof taskOriginCaption === 'function') context.push(taskOriginCaption(task.origin));
        if (context.length) row.append(element('p', context.join(' · '), 'wb-card-context'));
        const actions = element('div', '', 'wb-card-actions');
        const view = element('a', '查看任务', 'button-link btn-secondary');
        view.href = '#/tasks/' + encodeURIComponent(String(task.id));
        view.dataset.taskLink = String(task.id);
        actions.append(view);
        row.append(actions);
        list.append(row);
      }
      body.append(list);
    },
  });

  const summary = makeSection('项目与效率速览', { linkHref: '#/projects', linkText: '查看全部项目 →', testid: 'workbench-home-projects' });
  const loadProjects = () => loadSection(summary.body, {
    url: '/api/pr-metrics/cross-repo-snapshot?window=30d',
    loadingTitle: '正在读取项目与效率速览',
    loadingText: '读取跨项目 PR 交付与健康指标。',
    errorTitle: '项目与效率速览未能读取',
    errorNote: '尚不能判断项目交付健康状态。',
    render(data) {
      const totals = data.totals || {};
      const rows = Array.isArray(data.repositories) ? data.repositories : [];
      const repoCount = Number(totals.repositories ?? rows.length) || 0;
      const breached = Number(totals.breached ?? 0) || 0;
      const attention = Number(totals.attention ?? 0) || 0;
      const needsAttention = breached + attention;
      setCount(summary, `${repoCount} 个项目`, '');
      const body = summary.body;
      body.replaceChildren();
      if (!rows.length) {
        body.append(consoleState('还没有可查看的项目', '当前账号下没有可读取的项目交付数据。'));
        return;
      }
      const pills = element('div', '', 'wb-status-strip wb-home-pills');
      const pill = (label, value, tone) => {
        const box = element('div', '', `wb-strip-pill${tone ? ' ' + tone : ''}`);
        box.append(element('span', label, 'wb-strip-label'), element('strong', value, 'wb-strip-value'));
        return box;
      };
      const stale = Number(totals.high_risk_stale_total ?? 0) || 0;
      pills.append(
        pill('项目', String(repoCount), ''),
        pill('需关注', String(needsAttention), breached ? 'is-danger' : attention ? 'is-warning' : ''),
        pill('7 天合入', String(Number(totals.merged_7d ?? 0) || 0), ''),
        pill('高风险滞留', String(stale), stale ? 'is-warning' : ''),
      );
      body.append(pills);
      const list = element('div', '', 'wb-home-projects');
      const health = { breached: ['红线', 'danger'], attention: ['需关注', 'warning'], healthy: ['健康', 'success'] };
      for (const row of rows.slice(0, 6)) {
        const card = element('article', '', 'wb-home-project');
        card.dataset.projectId = String(row.repository_id);
        const cardHead = element('div', '', 'wb-home-project-head');
        const name = element('a', row.full_name || `项目 ${row.repository_id}`, 'wb-home-project-link');
        name.href = `#/projects/${encodeURIComponent(String(row.repository_id))}/overview`;
        const [label, tone] = health[row.health_status] || [row.health_status || '未知', ''];
        cardHead.append(name, badge(label, tone));
        card.append(cardHead);
        const ci = row.main_ci_status === 'broken'
          ? `红灯 ${Number(row.main_ci_red_hours || 0)}h`
          : row.main_ci_status === 'healthy' ? '正常' : '暂无记录';
        card.append(element('p', `7 天合入 ${Number(row.merged_7d ?? 0)} · 回滚 ${Number(row.reverts_7d_count ?? 0)} · 高风险滞留 ${Number(row.high_risk_stale_count ?? 0)} · 冲突 ${Number(row.conflicted_count ?? 0)}/${Number(row.open_non_draft_count ?? 0)} · 主干 CI ${ci}`, 'wb-card-context'));
        const breaches = Array.isArray(row.breaches) ? row.breaches.filter(b => b && b.severity === 'breach') : [];
        const labels = breaches.map(b => b.label).filter(Boolean).slice(0, 2);
        if (labels.length) card.append(element('p', `当前告警：${labels.join('；')}`, 'wb-card-risk-note'));
        else if (Number(row.attention_count) > 0) card.append(element('p', `有 ${Number(row.attention_count)} 项指标需留意。`, 'wb-card-context'));
        card.append(renderEfficiencyHeadline(row, { compact: true }));
        list.append(card);
      }
      body.append(list);
      if (rows.length > 6) body.append(element('p', `共 ${rows.length} 个项目，仅显示前 6 个；请到项目列表查看全部。`, 'muted'));
    },
  });

  page.replaceChildren(head, root);
  await Promise.all([loadAction(), loadRunning(), loadProjects()]);
}
