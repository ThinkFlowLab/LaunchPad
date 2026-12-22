
function roleTaskRefLabel(entry) {
  const num = typeof taskObjectNumber === 'function' ? taskObjectNumber(entry) : entry.object_number;
  if (num != null) {
    const isPr = typeof isPrTask === 'function' ? isPrTask(entry) : String(entry.kind || '').endsWith('.pr');
    return `${isPr ? 'PR' : '#'}#${num}`.replace('##', '#');
  }
  return '#' + shortId(entry.task_id);
}

function formatElapsedText(iso) {
  if (!iso || typeof formatDurationMs !== 'function') return '';
  const durMs = Date.now() - Date.parse(iso);
  return Number.isFinite(durMs) && durMs >= 0 ? formatDurationMs(durMs) : '';
}

function refreshWorkbenchTimes(container) {
  if (!container?.querySelectorAll) return;
  for (const el of container.querySelectorAll('[data-started-at]')) {
    const text = formatElapsedText(el.dataset.startedAt);
    if (text) { el.textContent = text; el.hidden = false; }
  }
  if (typeof waitedFor === 'function') {
    for (const el of container.querySelectorAll('[data-queued-at]')) {
      const waited = waitedFor(el.dataset.queuedAt);
      if (waited) { el.textContent = waited; el.hidden = false; }
    }
    for (const el of container.querySelectorAll('[data-updated-at]')) {
      const rel = waitedFor(el.dataset.updatedAt);
      if (rel) el.textContent = `${rel}前`;
    }
  }
}

function roleBackendModelText(role) {
  const backendName = typeof harnessName === 'function' ? harnessName(role.harness) : (role.harness || '默认后端');
  return role.model ? `${backendName} · ${role.model}` : `${backendName}${['claude_code', 'codex'].includes(role.harness) ? '' : ' · 未配置模型'}`;
}

function roleCapacityMeta(role, projectConcurrency) {
  const activeRuns = (role.running || []).filter(r => !r.delegated_active);
  const delegatedRuns = (role.running || []).filter(r => r.delegated_active);
  const readyList = role.ready || [];
  const limit = role.limit;
  if (role.enabled === false) {
    return { text: '已停用', tone: '', activeRuns, delegatedRuns, readyList };
  }
  if (limit !== null && activeRuns.length >= limit) {
    return {
      text: `满载 ${activeRuns.length}/${limit}${readyList.length ? ` · 排队 ${readyList.length}` : ''}`,
      tone: 'warning',
      activeRuns,
      delegatedRuns,
      readyList,
    };
  }
  if (activeRuns.length > 0) {
    return {
      text: `执行中 ${limit !== null ? `${activeRuns.length}/${limit}` : activeRuns.length}${readyList.length ? ` · 排队 ${readyList.length}` : ''}`,
      tone: 'info',
      activeRuns,
      delegatedRuns,
      readyList,
    };
  }
  if (readyList.length > 0) {
    return { text: `待调度 · 排队 ${readyList.length}`, tone: 'warning', activeRuns, delegatedRuns, readyList };
  }
  return {
    text: limit !== null ? `空闲 0/${limit}` : Number.isFinite(projectConcurrency) ? `空闲 0/${projectConcurrency}` : '空闲',
    tone: '',
    activeRuns,
    delegatedRuns,
    readyList,
  };
}

function renderRoleRunningChip(run) {
  const chip = element('button', '', 'quiet role-task-chip role-task-running');
  chip.type = 'button';
  chip.dataset.taskId = run.task_id;
  chip.dataset.attentionTask = run.task_id;
  chip.addEventListener('click', () => openTask(run.task_id).catch(error));
  const pulse = element('span', '', 'flow-pulse-dot');
  pulse.setAttribute('aria-hidden', 'true');
  const ref = element('strong', roleTaskRefLabel(run), 'role-chip-ref');
  const sum = element('span', clipText(run.summary || (kindLabels[run.kind] || run.kind), 44), 'role-chip-summary');
  const dur = formatElapsedText(run.started_at);
  chip.append(pulse, ref, sum);
  if (run.started_at) {
    const timeSpan = element('span', dur, 'role-chip-time');
    timeSpan.dataset.startedAt = run.started_at;
    timeSpan.hidden = !dur;
    chip.append(timeSpan);
  }
  return chip;
}

function renderRoleQueuedChip(item, idx) {
  const chip = element('button', '', 'quiet role-task-chip role-task-queued');
  chip.type = 'button';
  chip.dataset.taskId = item.task_id;
  chip.dataset.attentionTask = item.task_id;
  chip.addEventListener('click', () => openTask(item.task_id).catch(error));
  chip.append(
    element('span', `#${idx + 1}`, 'role-queue-pos'),
    element('strong', roleTaskRefLabel(item), 'role-chip-ref'),
    element('span', clipText(item.summary || (kindLabels[item.kind] || item.kind), 40), 'role-chip-summary'),
  );
  if (item.priority && item.priority !== 'P2') {
    chip.append(badge(item.priority, item.priority === 'P0' ? 'danger' : item.priority === 'P1' ? 'warning' : ''));
  }
  if (item.queue_reason === 'role_capacity') {
    chip.append(badge('等并发名额', 'warning'));
  } else if (item.queued_at) {
    const waited = typeof waitedFor === 'function' ? waitedFor(item.queued_at) : null;
    const waitSpan = element('span', waited || '', 'role-chip-time');
    waitSpan.dataset.queuedAt = item.queued_at;
    waitSpan.hidden = !waited;
    chip.append(waitSpan);
  }
  return chip;
}

function renderRoleBoardRow(role, unsupportedQueue, projectConcurrency, { onInspectRole = null } = {}) {
  const row = element('div', '', 'role-board-row');
  row.dataset.roleRow = role.role;

  // 1. Role identity + backend/model
  const idCell = element('div', '', 'role-cell role-cell-identity');
  const titleLine = element('div', '', 'role-title-line');
  const dot = element('span', '', `role-dot role-dot-${role.kind || 'worker'}`);
  dot.setAttribute('aria-hidden', 'true');
  const nameNode = element('strong', role.name || role.role, 'role-name-text');
  if (typeof onInspectRole === 'function') {
    const inspectBtn = button('', () => onInspectRole(role.role), 'btn-text role-name-btn');
    inspectBtn.dataset.roleInspect = role.role;
    inspectBtn.append(nameNode);
    titleLine.append(dot, inspectBtn);
  } else {
    titleLine.append(dot, nameNode);
  }
  if (roleDutyLabels[role.kind]) titleLine.append(element('span', roleDutyLabels[role.kind], 'role-duty-tag'));
  idCell.append(titleLine, element('p', roleBackendModelText(role), 'muted role-backend-line'));

  // 2. Capacity & status badge
  const cap = roleCapacityMeta(role, projectConcurrency);
  const { activeRuns, delegatedRuns, readyList } = cap;
  const capCell = element('div', '', 'role-cell role-cell-capacity');
  capCell.append(badge(cap.text, cap.tone));

  // 3. Running tasks
  const runCell = element('div', '', 'role-cell role-cell-running');
  runCell.append(element('span', '正在执行', 'role-mobile-label'));
  if (activeRuns.length > 0) {
    const list = element('div', '', 'role-chip-list');
    for (const run of activeRuns) list.append(renderRoleRunningChip(run));
    runCell.append(list);
  } else if (delegatedRuns.length > 0) {
    runCell.append(element('span', `已委派子角色推进中（${delegatedRuns.length} 项）`, 'muted role-idle-note'));
  } else {
    runCell.append(element('span', '当前空闲', 'muted role-idle-note'));
  }

  // 4. Queued tasks
  const queueCell = element('div', '', 'role-cell role-cell-queue');
  queueCell.append(element('span', '排队队列', 'role-mobile-label'));
  if (readyList.length > 0) {
    const list = element('div', '', 'role-chip-list');
    readyList.forEach((item, idx) => list.append(renderRoleQueuedChip(item, idx)));
    queueCell.append(list);
  } else if (unsupportedQueue) {
    queueCell.append(element('span', '多候选阶段策略，调度时确定归属', 'muted role-idle-note'));
  } else {
    queueCell.append(element('span', '无排队任务', 'muted role-idle-note'));
  }

  row.append(idCell, capCell, runCell, queueCell);
  return row;
}

function renderWorkbenchTaskRow(row) {
  const item = element('article', '', 'workbench-task-row');
  item.dataset.taskId = row.id;

  // Col 1: Summary & associated objects
  const infoCol = element('div', '', 'task-col task-col-info');
  const openBtn = button(row.summary || objectLabel(row) || row.id, () => openTask(row.id).catch(error), 'btn-text linkish task-row-open');
  openBtn.dataset.attentionTask = row.id;
  infoCol.append(openBtn);

  const metaLine = element('div', '', 'task-row-sub');
  const prio = row.priority || 'P2';
  metaLine.append(badge(prio, prio === 'P0' ? 'danger' : prio === 'P1' ? 'warning' : ''));

  const ext = row.external || {};
  const isPr = typeof isPrTask === 'function' ? isPrTask(row) : String(row.kind || '').endsWith('.pr');
  const fallbackNum = typeof taskObjectNumber === 'function' ? taskObjectNumber(row) : row.object_number;
  if (ext.issue) {
    metaLine.append(element('span', `Issue #${ext.issue.number}`, 'task-assoc-tag'));
  } else if (fallbackNum != null && !isPr) {
    metaLine.append(element('span', `Issue #${fallbackNum}`, 'task-assoc-tag'));
  }
  if (ext.pull_request) {
    const pr = ext.pull_request;
    metaLine.append(element('span', `PR #${pr.number}${pr.state === 'merged' ? ' (已合入)' : pr.draft ? ' (Draft)' : ''}`, 'task-assoc-tag task-assoc-pr'));
  } else if (fallbackNum != null && isPr) {
    metaLine.append(element('span', `PR #${fallbackNum}`, 'task-assoc-tag task-assoc-pr'));
  }
  if (ext.actions && ext.actions.total > 0) {
    const act = ext.actions;
    const actText = act.failed > 0 ? `Actions ${act.failed} 失败 ✕` : act.running > 0 ? `Actions ${act.running} 运行中` : `Actions ${act.passed}/${act.total} ✓`;
    const actCls = act.failed > 0 ? 'check-pill-fail' : act.running > 0 ? 'check-pill-running' : 'check-pill-pass';
    metaLine.append(element('span', actText, `task-check-pill ${actCls}`));
  }
  infoCol.append(metaLine);

  const guidance = typeof consoleAttention !== 'undefined' && consoleAttention[row.status];
  if (guidance) {
    infoCol.append(element('p', row.error_cause?.action || guidance[1], 'muted task-row-guidance'));
  }

  // Col 2: Current status
  const stateCol = element('div', '', 'task-col task-col-state');
  stateCol.append(taskState(row));

  // Col 3: Inline Role Flow Diagram
  const flowCol = element('div', '', 'task-col task-col-flow');
  const flowWrap = element('div', '', 'flow-scroll-wrap');
  if (typeof renderRoleFlowDiagram === 'function') {
    flowWrap.append(renderRoleFlowDiagram(row.role_flow, { compact: true }));
  }
  flowCol.append(flowWrap);

  // Col 4: Updated timestamp
  const timeCol = element('div', '', 'task-col task-col-updated');
  const updatedIso = row.updated_at || row.created_at || '';
  const rel = typeof waitedFor === 'function' ? waitedFor(updatedIso) : null;
  const fullTime = timestamp(updatedIso) || '—';
  const timeSpan = element('span', rel ? `${rel}前` : fullTime, 'muted task-updated-text');
  if (updatedIso) timeSpan.dataset.updatedAt = updatedIso;
  timeSpan.title = fullTime;
  timeCol.append(timeSpan);

  item.append(infoCol, stateCol, flowCol, timeCol);
  return item;
}
