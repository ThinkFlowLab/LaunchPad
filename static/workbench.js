// What an opened thing shows in 任务 and 待处理: the question with its reply form, why a task stopped, and its running steps.
// The row or the heading above already names the thing and shows how long it waits.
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

function renderWorkbenchDecisionCard(item, { canWriteTasks = true, onResponded = null } = {}) {
  const card = element('article', '', 'wb-item-card wb-decision-card');
  card.dataset.decisionId = item.id;
  if (item.task_id) card.dataset.taskId = item.task_id;
  const decision = item.decision || {};
  const refText = item.source_type === 'pr' && item.object_number
    ? `PR #${item.object_number}`
    : item.source_type === 'issue' && item.object_number
      ? `Issue #${item.object_number}`
      : (item.task_id ? `任务 #${shortId(item.task_id)}` : '待决策事项');
  card.append(element('h3', cardText(decision.question) || '需要人工决策', 'wb-card-title'));

  if (decision.context) {
    card.append(element('p', cardText(decision.context), 'wb-card-context'));
  }
  if (item.origin && typeof taskOriginCaption === 'function') {
    card.append(element('p', taskOriginCaption(item.origin), 'muted wb-card-context'));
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
      const box = element(canRespond ? 'label' : 'div', '', 'wb-option-box' + (canRespond ? ' is-choice' : opt.recommended ? ' is-recommended' : ''));
      box.dataset.optionId = opt.id;
      const head = element('div', '', 'wb-option-head');
      if (canRespond) head.append(optionRadio(opt));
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
    replyForm.dataset.decisionReplyForm = item.task_id;
    const optionMap = new Map(options.map(o => [o.id, o.title]));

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
    formActions.append(submitBtn);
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

  if (item.task_id && typeof openTask === 'function') {
    const taskBtn = button('查看任务', () => openTask(item.task_id).catch(error), 'quiet');
    taskBtn.dataset.attentionTask = item.task_id;
    actions.append(taskBtn);
  }

  if (replyForm) {
    replyForm.querySelector('.wb-card-actions').append(...actions.children);
    card.append(replyForm);
  } else card.append(actions);
  return card;
}

/** Why a task stopped and where to fix it. `named`: its title and priority stand right above, so the card repeats neither. */
function renderWorkbenchBlockerRow(item, { named = false } = {}) {
  const stopText = taskStopText(item), row = element('article', '', 'wb-blocker-row' + (stopText ? ' is-paused' : ''));
  row.dataset.blockerTaskId = item.task_id;
  row.dataset.taskId = item.task_id;

  const copy = element('div', '', 'wb-blocker-copy');
  const meta = element('div', '', 'wb-card-meta');
  meta.append(state(item.status));
  if (item.priority && !named) {
    const level = typeof consolePriority !== 'undefined' && consolePriority[item.priority]
      ? `${item.priority} ${consolePriority[item.priority]}`
      : item.priority;
    meta.append(badge(level, item.priority === 'P0' ? 'danger' : item.priority === 'P1' ? 'warning' : ''));
  }
  const waited = formatWorkbenchWaited(item.waiting_since || item.updated_at, '已停');
  if (waited) meta.append(element('span', waited, 'wb-card-time'));
  copy.append(meta);

  if (!named) copy.append(element('h3', humanTaskTitle(item), 'wb-card-title'));
  const causeText = stopText || [item.error_cause?.label, item.error_cause?.action].filter(Boolean).join('：');
  if (causeText) copy.append(element('p', causeText, 'wb-card-context'));
  else if (item.error_code) copy.append(element('p', `原因代码：${item.error_code}`, 'wb-card-context'));
  if (item.origin && typeof taskOriginCaption === 'function') copy.append(element('p', taskOriginCaption(item.origin), 'muted wb-card-context'));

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
