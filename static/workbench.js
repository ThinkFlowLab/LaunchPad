// The cards for what waits for a person (used by a project's 任务 page and the global #/inbox), and the 工作台 home.
// Strict CSP: zero inline styles/scripts; all tokens via static/shell.css + static/workbench.css.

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

// The one waiting time a card shows, with what it waits for.
function formatWorkbenchWaited(iso, waiting = '已等') {
  if (!iso) return '';
  if (typeof waitedFor === 'function') {
    const w = waitedFor(iso);
    if (w) return `${waiting} ${w}`;
  }
  return typeof timestamp === 'function' ? (timestamp(iso) || '') : '';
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
  const card = element('article', '', 'wb-item-card wb-decision-card' + (inlineReply ? ' is-inline' : ''));
  card.dataset.decisionId = item.id;
  if (item.task_id) card.dataset.taskId = item.task_id;
  const decision = item.decision || {}, question = cardText(decision.question), title = cardText(item.title);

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
  const waited = formatWorkbenchWaited(item.waiting_since || item.updated_at, '等待回复');
  if (waited) {
    const timeEl = element('span', waited, 'wb-card-time');
    timeEl.title = typeof timestamp === 'function' ? `从 ${timestamp(item.waiting_since || item.updated_at) || '未知时间'} 最近一次更新算起` : '';
    meta.append(timeEl);
  }
  // `inlineReply`: the card sits in the opened row of 任务, which already names the thing and shows how long it waits.
  if (!inlineReply) card.append(meta);

  if (!inlineReply && title && title !== question) {
    card.append(element(headingTag, title, 'wb-card-title'));
    card.append(element('p', `需决定：${question || '请确认处理方向'}`, 'wb-card-question'));
  } else {
    card.append(element(headingTag, question || '需要人工决策', 'wb-card-title'));
  }

  if (decision.context) {
    card.append(element('p', cardText(decision.context), 'wb-card-context'));
  }
  if (item.origin && typeof taskOriginCaption === 'function') {
    card.append(element('p', taskOriginCaption(item.origin), 'muted wb-card-context'));
  }

  if (item.mainline && typeof renderDeliveryMainlineStrip === 'function') {
    const strip = renderDeliveryMainlineStrip(item.mainline, { variant: 'card' });
    if (strip) card.append(strip);
  }

  const options = Array.isArray(decision.options) ? decision.options : [];
  const canRespond = Boolean(item.can_respond_directly && item.task_id && canWriteTasks && item.can_write_tasks !== false);
  let selectedOptId = (options.find(o => o.recommended) || options[0])?.id || '';
  const optionRadio = opt => {
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = `wb-opt-${item.task_id}`;
    radio.value = opt.id;
    radio.checked = opt.id === selectedOptId;
    radio.addEventListener('change', () => { if (radio.checked) selectedOptId = opt.id; });
    return radio;
  };
  if (options.length) {
    const optList = element('div', '', 'wb-options-list');
    for (const opt of options) {
      const choice = inlineReply && canRespond;
      const box = element(choice ? 'label' : 'div', '', 'wb-option-box' + (choice ? ' is-choice' : opt.recommended ? ' is-recommended' : ''));
      box.dataset.optionId = opt.id;
      const head = element('div', '', 'wb-option-head');
      if (choice) head.append(optionRadio(opt));
      head.append(element('span', `方案 ${opt.id}`, 'wb-option-id'), element('span', cardText(opt.title), 'wb-option-title'));
      if (opt.recommended) head.append(badge('AI 推荐', 'info'));
      box.append(head);
      if (opt.summary) box.append(element('p', cardText(opt.summary), 'wb-option-detail'));
      const tradeOffs = [opt.pros ? `优点：${cardText(opt.pros)}` : '', opt.cons ? `代价：${cardText(opt.cons)}` : ''].filter(Boolean).join(' · ');
      if (tradeOffs) box.append(element('p', tradeOffs, 'wb-option-detail'));
      optList.append(box);
    }
    card.append(optList);
  }

  const missingItems = Array.isArray(decision.missing_items) ? decision.missing_items : [];
  if (missingItems.length) {
    const ul = element('ul', '', 'wb-missing-list');
    for (const m of missingItems) ul.append(element('li', cardText(m)));
    card.append(ul);
  }

  if (decision.resume_hint) {
    card.append(element('p', `确认后：${cardText(decision.resume_hint)}`, 'wb-card-context'));
  }

  const actions = element('div', '', 'wb-card-actions');
  let replyForm = null;

  if (canRespond) {
    replyForm = element('form', '', 'wb-reply-form');
    replyForm.hidden = !inlineReply;
    replyForm.dataset.decisionReplyForm = item.task_id;
    const optionMap = new Map(options.map(o => [o.id, o.title]));

    if (options.length && !inlineReply) {
      const optRow = element('div', '', 'wb-reply-options');
      for (const opt of options) {
        const lbl = element('label', '', 'wb-reply-option-label');
        lbl.append(optionRadio(opt), document.createTextNode(`方案 ${opt.id}：${cardText(opt.title)}`));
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
        await api(`/api/tasks/${encodeURIComponent(item.task_id)}/respond-decision`, 'POST', {
          ...(selectedOptId ? { option_id: selectedOptId, option_title: optionMap.get(selectedOptId) || undefined } : {}),
          ...(textVal ? { instruction: textVal } : {}),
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
    const ghLink = link(ghUrl, canRespond ? '去 GitHub 查看' : '去 GitHub 确认', `button-link ${canRespond ? 'btn-secondary' : 'btn-primary'}`);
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

  const mainlineHref = item.detail_url || item.mainline?.detail_url || '';
  if (mainlineHref && !inlineReply) {
    const mlLink = element('a', '查看交付主线', 'button-link btn-secondary');
    mlLink.href = mainlineHref;
    mlLink.dataset.testid = 'wb-delivery-mainline-link';
    actions.append(mlLink);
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
    meta.append(highRiskStaleBadge(item));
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

  if (item.mainline && typeof deliveryMainlineGateBadge === 'function') {
    const gateBadgeInfo = deliveryMainlineGateBadge(item.mainline);
    if (gateBadgeInfo) {
      const gb = badge(gateBadgeInfo.label, gateBadgeInfo.tone);
      if (gateBadgeInfo.title) gb.title = gateBadgeInfo.title;
      meta.append(gb);
    }
    if (typeof deliveryMainlineQueueBadge === 'function') {
      const qBadgeInfo = deliveryMainlineQueueBadge(item.mainline);
      if (qBadgeInfo) {
        const qb = badge(qBadgeInfo.label, qBadgeInfo.tone);
        if (qBadgeInfo.title) qb.title = qBadgeInfo.title;
        meta.append(qb);
      }
    }
    const humanRev = item.mainline?.pull_requests?.[0]?.review?.human;
    if (humanRev?.approval_policy_mode === 'shadow' && humanRev.state !== 'done') {
      meta.append(badge('影子模式 · 仅供参考', ''));
    }
  } else if (item.checks && item.checks.total > 0) {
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

  const waited = formatWorkbenchWaited(item.waiting_since || item.delivered_at || item.reviewed_at, '等待检视');
  if (waited) {
    const timeEl = element('span', waited, 'wb-card-time');
    timeEl.title = typeof timestamp === 'function' ? `从 ${timestamp(item.waiting_since || item.delivered_at || item.reviewed_at) || '未知时间'} 最近一次交付或检视算起` : '';
    meta.append(timeEl);
  }
  card.append(meta);

  card.append(element(headingTag, `PR #${item.number} · ${cardText(item.title) || `Pull Request #${item.number}`}`, 'wb-card-title'));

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
        : cardText(item.summary || item.reason))
    : cardText(item.recommendation || item.reason);
  if (summaryText) {
    card.append(element('p', summaryText, 'wb-card-context'));
  }

  if (item.mainline && typeof renderDeliveryMainlineStrip === 'function') {
    const strip = renderDeliveryMainlineStrip(item.mainline, { variant: 'card' });
    if (strip) card.append(strip);
  }

  const actions = element('div', '', 'wb-card-actions');
  if (item.url) {
    actions.append(link(item.url, '去 GitHub 检视', 'button-link btn-primary'));
  }
  const prMainlineHref = item.detail_url || item.mainline?.detail_url || '';
  if (prMainlineHref) {
    const mlLink = element('a', '查看交付主线', 'button-link btn-secondary');
    mlLink.href = prMainlineHref;
    mlLink.dataset.testid = 'wb-delivery-mainline-link';
    actions.append(mlLink);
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
  const stopText = taskStopText(item), row = element('article', '', 'wb-blocker-row' + (stopText ? ' is-paused' : ''));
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
  const waited = formatWorkbenchWaited(item.waiting_since || item.updated_at, '已停');
  if (waited) meta.append(element('span', waited, 'wb-card-time'));
  copy.append(meta);

  copy.append(element(headingTag, humanTaskTitle(item), 'wb-card-title'));
  const causeText = stopText || [item.error_cause?.label, item.error_cause?.action].filter(Boolean).join('：');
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
        const title = task.summary ? humanTaskTitle(task) : refText;
        row.append(element('h3', title, 'wb-card-title'));
        const context = [];
        // A task nobody named is titled by its work already.
        if (typeof projectTaskLabel === 'function' && projectTaskLabel(task) !== title) context.push(projectTaskLabel(task));
        if (task.origin && typeof taskOriginCaption === 'function') context.push(taskOriginCaption(task.origin));
        if (context.length) row.append(element('p', context.join(' · '), 'wb-card-context'));
        const actions = element('div', '', 'wb-card-actions');
        if (task.repository_id && task.object_number != null) {
          const isPr = typeof isPrTask === 'function' ? isPrTask(task) : String(task.kind || '').endsWith('.pr');
          const mlLink = element('a', '查看交付主线', 'button-link btn-secondary');
          mlLink.href = `#/projects/${encodeURIComponent(String(task.repository_id))}/delivery/${isPr ? 'pr' : 'issue'}/${encodeURIComponent(String(task.object_number))}`;
          mlLink.dataset.testid = 'wb-delivery-mainline-link';
          actions.append(mlLink);
        }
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

  const summary = makeSection('项目健康速览', { linkHref: '#/projects', linkText: '查看全部项目 →', testid: 'workbench-home-projects' });
  const loadProjects = () => loadSection(summary.body, {
    url: '/api/pr-metrics/cross-repo-snapshot?window=7d',
    loadingTitle: '正在读取项目健康速览',
    loadingText: '读取跨项目 PR 交付与健康指标。',
    errorTitle: '项目健康速览未能读取',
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
        name.href = `#/projects/${encodeURIComponent(String(row.repository_id))}/tasks`;
        const [label, tone] = health[row.health_status] || [row.health_status || '未知', ''];
        cardHead.append(name, badge(label, tone));
        card.append(cardHead);
        const ci = row.main_ci_status === 'broken'
          ? `红灯 ${hoursText(row.main_ci_red_hours)}`
          : row.main_ci_status === 'healthy' ? '正常' : '暂无记录';
        card.append(element('p', `7 天合入 ${Number(row.merged_7d ?? 0)} · 回滚 ${Number(row.reverts_7d_count ?? 0)} · 高风险滞留 ${Number(row.high_risk_stale_count ?? 0)} · 冲突 ${Number(row.conflicted_count ?? 0)}/${Number(row.open_non_draft_count ?? 0)} · 主干 CI ${ci}`, 'wb-card-context'));
        const breaches = Array.isArray(row.breaches) ? row.breaches.filter(b => b && b.severity === 'breach') : [];
        const labels = breaches.map(b => b.label).filter(Boolean).slice(0, 2);
        if (labels.length) card.append(element('p', `当前告警：${labels.join('；')}`, 'wb-card-risk-note'));
        else if (Number(row.attention_count) > 0) card.append(element('p', `有 ${Number(row.attention_count)} 项指标需留意。`, 'wb-card-context'));
        const boardUrl = typeof publicBoardTabUrl === 'function' ? publicBoardTabUrl(row.public_board_url, 'overview') : null;
        if (boardUrl) {
          const links = element('div', '', 'wb-home-project-links');
          const boardLink = element('a', '公开看板 →', 'wb-section-link');
          boardLink.href = boardUrl;
          boardLink.target = '_blank';
          boardLink.rel = 'noopener';
          boardLink.dataset.testid = 'workbench-project-board-link';
          links.append(boardLink);
          card.append(links);
        }
        list.append(card);
      }
      body.append(list);
      if (rows.length > 6) body.append(element('p', `共 ${rows.length} 个项目，仅显示前 6 个；请到项目列表查看全部。`, 'muted'));
    },
  });

  page.replaceChildren(head, root);
  await Promise.all([loadAction(), loadRunning(), loadProjects()]);
}
