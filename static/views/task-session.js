let openTaskId = null, taskTimer = null, taskRetryDelay = 0, renderedLogs = new Set(), liveCommand = null, snapshotProgress = null, taskLogState = null, taskReadVersion = 0, taskInboxOrigin = null, taskPollError = '';
let taskReturnOrigin = null, pendingTaskReturn = null, currentTaskRepoId = null, taskFoldState = null;

function hasPendingTaskReturn() {
  return Boolean(pendingTaskReturn && typeof me !== 'undefined' && pendingTaskReturn.actor === me && location.hash === pendingTaskReturn.address);
}

function tryRestoreTaskReturn({ settle = false } = {}) {
  if (!pendingTaskReturn) return false;
  if (typeof me === 'undefined' || pendingTaskReturn.actor !== me || location.hash !== pendingTaskReturn.address) {
    pendingTaskReturn = null;
    return false;
  }
  const ret = pendingTaskReturn;
  if (ret.deliveryRecordId) {
    pendingTaskReturn = null;
    if (typeof scrollTo === 'function') scrollTo(0, ret.y || 0);
    void openTaskDelivery(ret.deliveryRecordId).catch(error);
    return true;
  }
  let trigger = null;
  if (ret.taskId && typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(ret.taskId) : ret.taskId;
    for (const candidate of document.querySelectorAll(`[data-attention-task="${escaped}"], [data-task-id="${escaped}"] a, [data-task-id="${escaped}"] button`)) {
      if (!candidate.closest?.('[hidden]')) { trigger = candidate; break; }
    }
  }
  if (trigger) {
    pendingTaskReturn = null;
    if (typeof scrollTo === 'function') scrollTo(0, ret.y || 0);
    trigger.focus?.({ preventScroll: true });
    return true;
  }
  if (settle) {
    pendingTaskReturn = null;
    if (typeof scrollTo === 'function') scrollTo(0, ret.y || 0);
  }
  return false;
}

function navigateTaskAddress(hash) {
  if (location.hash !== hash) {
    if (typeof history !== 'undefined' && typeof history.pushState === 'function') history.pushState(null, '', hash);
    if (location.hash !== hash) location.hash = hash;
  }
  if (typeof route === 'function') return route();
  return Promise.resolve();
}

function ensureTaskFoldState(id) {
  if (!taskFoldState || taskFoldState.id !== id) {
    taskFoldState = { id, outer: new Map(), inner: new Map() };
  }
  return taskFoldState;
}

function resetTaskRendering() {
  renderedLogs = new Set(); liveCommand = null; snapshotProgress = null;
  const actions = $('task-actions');
  if (actions?.dataset) delete actions.dataset.signature;
  const fault = $('task-fault-box');
  if (fault?.dataset) delete fault.dataset.signature;
  if (typeof resetTaskPlanFirst === 'function') resetTaskPlanFirst();
}

function computeTaskReturnLabel() {
  const proj = typeof projectRoute === 'function' ? projectRoute() : null;
  if (proj) {
    const repo = (typeof repositories !== 'undefined' ? repositories : []).find(r => String(r.id) === String(proj.id));
    const name = repo?.full_name ? repo.full_name.split('/').pop() : `项目 ${proj.id}`;
    const item = proj.item || '';
    if (proj.section === 'ai') return `返回 ${name} ${projectAiCaption(item)}`;
    const isTaskList = proj.section === 'overview' && /^(tasks|active|queued|attention|all|completed)(?:[./]|$)/.test(item);
    const isIssues = proj.section === 'overview' && /^issues(?:[./]|$)/.test(item);
    const isPrs = proj.section === 'overview' && /^prs(?:[./]|$)/.test(item);
    const viewName = isTaskList ? '任务视图' : isIssues ? 'Issue 进展' : isPrs ? 'PR 进展' : proj.section === 'overview' ? '角色视图' : '项目页';
    return `返回 ${name} ${viewName}`;
  }
  if (typeof tab !== 'undefined') {
    if (tab === 'inbox') return '返回待处理列表';
    if (tab === 'conversations') return '返回飞书会话';
    if (tab === 'costs') return '返回用量与成本';
  }
  return '返回项目总览';
}

function bindTaskDetailControls(node) {
  const backLink = node.querySelector('#task-back-link') || $('task-back-link');
  if (backLink && !backLink.dataset.bound) {
    backLink.dataset.bound = '1';
    backLink.addEventListener('click', event => {
      event.preventDefault();
      closeTaskDetail();
    });
  }
  const expandAll = node.querySelector('#task-expand-all') || $('task-expand-all');
  if (expandAll && !expandAll.dataset.bound) {
    expandAll.dataset.bound = '1';
    expandAll.addEventListener('click', () => { if (typeof setAllTaskFolds === 'function') setAllTaskFolds(true); });
  }
  const collapseAll = node.querySelector('#task-collapse-all') || $('task-collapse-all');
  if (collapseAll && !collapseAll.dataset.bound) {
    collapseAll.dataset.bound = '1';
    collapseAll.addEventListener('click', () => { if (typeof setAllTaskFolds === 'function') setAllTaskFolds(false); });
  }
  const guidanceForm = node.querySelector('#task-guidance-form') || $('task-guidance-form');
  if (guidanceForm && !guidanceForm.dataset.bound) {
    guidanceForm.dataset.bound = '1';
    guidanceForm.addEventListener('submit', event => {
      event.preventDefault();
      return sendTaskGuidance();
    });
  }
}

let taskGuidanceState = null;
let taskGuidanceSending = false;

// #50 S3: the collaboration view keeps a guidance composer beside the timeline; sending posts to the existing
// live-steering endpoint and leaves the input in place on failure so the person can retry without retyping.
async function sendTaskGuidance() {
  const id = openTaskId;
  const input = $('task-guidance-input'), status = $('task-guidance-status'), submit = $('task-guidance-submit');
  if (!id || !taskGuidanceState || taskGuidanceState.taskId !== id || !taskGuidanceState.enabled || taskGuidanceSending) return;
  const instruction = String(input?.value || '').trim();
  if (!instruction) {
    if (status) { status.className = 'task-guidance-status error'; status.textContent = '请填写运行中指导内容'; input?.focus?.(); }
    return;
  }
  taskGuidanceSending = true;
  if (submit) submit.disabled = true;
  if (status) { status.className = 'task-guidance-status progress'; status.textContent = '正在发送指导…'; }
  try {
    await api('/api/tasks/' + encodeURIComponent(id) + '/steering', 'POST', { instruction });
    if (openTaskId === id) {
      if (input) input.value = '';
      if (status) { status.className = 'task-guidance-status success'; status.textContent = '指导已提交，将在下一个安全工具回合投递。'; }
      if (taskGuidanceState?.taskId === id) { taskPollError = ''; notice('task-error'); }
      await refreshTask();
    }
  } catch (err) {
    if (openTaskId === id && status) { status.className = 'task-guidance-status error'; status.textContent = readErrorText(err); }
  } finally {
    taskGuidanceSending = false;
    if (openTaskId === id && submit) submit.disabled = !(taskGuidanceState?.taskId === id && taskGuidanceState.enabled);
  }
}

function focusRoleRunBlock(runId) {
  if (!runId) return;
  const diagnostics = $('task-diagnostics');
  if (diagnostics) diagnostics.open = true;
  const state = ensureTaskFoldState(openTaskId);
  state.outer.set(runId, true);
  const list = $('role-runs-list');
  const target = list?.querySelectorAll ? [...list.querySelectorAll('details.role-run-fold')].find(el => el.dataset.runId === runId) : null;
  if (target) {
    target.open = true;
    target.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    target.querySelector('summary')?.focus?.({ preventScroll: true });
  }
}

function leaveTaskDetailPage() {
  clearTimeout(taskTimer);
  taskTimer = null;
  openTaskId = null;
  taskReadVersion++;
  taskLogState = null;
  taskPollError = '';
}

function closeTaskPicker() {
  if (typeof taskPickerDialog !== 'undefined' && taskPickerDialog?.open) taskPickerDialog.close();
}

function closeTaskDetail() {
  const closingTaskId = openTaskId;
  const repoId = currentTaskRepoId;
  const inboxOrigin = taskInboxOrigin; taskInboxOrigin = null;
  const retOrigin = taskReturnOrigin; taskReturnOrigin = null;
  leaveTaskDetailPage();

  if (typeof me !== 'undefined' && me && typeof route === 'function') {
    if (inboxOrigin && inboxOrigin.actor === me) {
      if (typeof rememberInboxReturn === 'function') rememberInboxReturn(inboxOrigin, inboxOrigin.repositoryId || repoId || '');
      if (typeof consoleInboxReturn !== 'undefined') consoleInboxReturn = inboxOrigin;
      if (location.hash === inboxOrigin.address) {
        if (typeof refreshInboxAfterTask === 'function') void refreshInboxAfterTask(inboxOrigin);
      } else {
        void navigateTaskAddress(inboxOrigin.address).catch(error);
      }
      return;
    }
    const fallbackHash = repoId ? `#/projects/${repoId}/overview` : '#/projects';
    const destHash = retOrigin && retOrigin.actor === me && retOrigin.address && !/^#\/tasks(?:\/|$)/.test(retOrigin.address)
      ? retOrigin.address
      : fallbackHash;
    pendingTaskReturn = retOrigin && retOrigin.actor === me ? {
      address: destHash,
      actor: me,
      taskId: closingTaskId,
      y: retOrigin.y || 0,
      deliveryRecordId: retOrigin.deliveryRecordId || null,
    } : null;
    void navigateTaskAddress(destHash).catch(error);
  }
}

async function startTaskDetailSession(id, routeRequest = null) {
  ensureTaskDetailView();
  taskReadVersion++;
  ensureTaskFoldState(id);
  taskLogState = { id, logs: [], page: null, error: '', olderPending: false, roleRuns: [] };
  $('task-log-controls').replaceChildren();
  openTaskId = id;
  resetTaskRendering();
  $('timeline-command').hidden = true;
  clearTimeout(taskTimer);
  taskRetryDelay = 0;
  closeTaskPicker();
  $('task-layout').hidden = false;
  $('task-archive-fold').hidden = false;
  $('task-archive-fold').open = false;
  $('task-next').hidden = true;
  $('task-next-text').textContent = '';
  $('task-fault-box').hidden = true;
  $('task-fault-box').replaceChildren();
  for (const part of ['timeline', 'role-runs-list', 'task-side', 'task-badges', 'task-actions', 'task-goal-box', 'task-plan-first', 'task-progress', 'task-delivery-summary', 'task-external-bar', 'task-flow-bar', 'task-browser-evidence', 'task-collab-timeline', 'task-guidance-list']) {
    $(part)?.replaceChildren();
  }
  if ($('task-plan-first')) $('task-plan-first').hidden = true;
  if ($('task-guidance-input')) $('task-guidance-input').value = '';
  if ($('task-guidance-status')) { $('task-guidance-status').className = 'task-guidance-status'; $('task-guidance-status').textContent = ''; }
  if ($('task-guidance-readonly')) $('task-guidance-readonly').hidden = true;
  if ($('task-diagnostics')) $('task-diagnostics').open = false;
  taskGuidanceState = null;
  taskGuidanceSending = false;
  $('role-runs-list').hidden = true;
  $('timeline').hidden = false;
  const backLink = $('task-back-link');
  if (backLink) {
    const label = taskReturnOrigin?.label || '返回项目总览';
    backLink.textContent = '← ' + label;
    backLink.href = taskReturnOrigin?.address || (currentTaskRepoId ? `#/projects/${currentTaskRepoId}/overview` : '#/projects');
  }
  $('task-title').textContent = '正在加载…';
  taskPollError = '';
  notice('task-error');
  $('timeline-live').hidden = true;
  $('task-plan-first').hidden = true;
  $('task-plan-first').replaceChildren();
  $('task-progress').hidden = true;
  $('task-delivery-summary').hidden = true;
  if (typeof scrollTo === 'function') scrollTo(0, 0);
  if (routeRequest !== null && typeof renderVersion !== 'undefined' && routeRequest !== renderVersion) return;
  await refreshTask();
}
async function renderTaskRoute(request) {
  const parsed = typeof taskRoute === 'function' ? taskRoute() : null;
  if (!parsed?.id) {
    if (typeof renderNotFoundPage === 'function') renderNotFoundPage();
    return;
  }
  await startTaskDetailSession(parsed.id, request);
}

async function openTask(id) {
  if (typeof confirmKnowledgeLeave === 'function' && !await confirmKnowledgeLeave()) return;
  closeTaskPicker();
  if (typeof me !== 'undefined' && me && !/^#\/tasks(?:\/|$)/.test(location.hash || '')) {
    const openDeliveryId = $('detail')?.open ? ($('detail').dataset?.recordId || null) : null;
    taskInboxOrigin = typeof captureConsoleInbox === 'function' ? captureConsoleInbox(id) : null;
    taskReturnOrigin = {
      address: location.hash || '#/projects',
      label: computeTaskReturnLabel(),
      taskId: id,
      y: typeof scrollY === 'number' ? scrollY : 0,
      deliveryRecordId: openDeliveryId,
      actor: me,
    };
  }
  if (typeof me !== 'undefined' && me && typeof renderConsolePage === 'function' && typeof route === 'function') {
    const targetHash = '#/tasks/' + encodeURIComponent(id);
    if (typeof consolePositions !== 'undefined') consolePositions.delete(targetHash);
    if (location.hash !== targetHash) {
      if (typeof rememberConsolePosition === 'function') rememberConsolePosition();
      await navigateTaskAddress(targetHash);
      return;
    }
  }
  await startTaskDetailSession(id);
}

// A task's source delivery opens the archived delivery in this dialog. There is no delivery-list page.
async function openTaskDelivery(deliveryId) {
  const event = await api('/api/events/' + encodeURIComponent(deliveryId));
  $('detail-title').textContent = '投递详情';
  $('detail-body').replaceChildren(...deliveryDetail(event));
  $('detail').showModal();
}

function openTaskChoices(label, tasks, hasMore = false, onMore = null) {
  taskReadVersion++;
  taskLogState = null;
  resetTaskRendering();
  taskRetryDelay = 0;
  openTaskId = null;
  clearTimeout(taskTimer);
  taskPollError = '';
  notice('task-picker-error');
  $('task-picker-title').textContent = `${label} · 选择任务`;
  $('task-picker-actions').replaceChildren(button('关闭', () => closeTaskPicker()));
  const picker = $('task-picker'), list = element('div', '', 'task-choice-list');
  picker.hidden = false;
  picker.replaceChildren();
  picker.append(element('p', tasks.length ? `当前筛选下有 ${tasks.length}${hasMore ? '+' : ''} 个关联任务，选择一个查看完整过程。` : '当前筛选下没有关联任务。', 'muted'));
  if (tasks.length) picker.append(list);
  for (const task of tasks) {
    const row = element('div', '', 'task-choice-row');
    const choose = button(`${kindLabels[task.kind] || task.kind} · ${timestamp(task.updated_at || task.created_at)}`, () => {
      closeTaskPicker();
      openTask(task.id).catch(error);
    }, 'task-choice-open');
    row.append(choose, taskState(task));
    const metrics = typeof taskMetricsLine === 'function' ? taskMetricsLine(task) : null;
    if (metrics) row.append(metrics);
    list.append(row);
  }
  if (hasMore && onMore) {
    const more = button('更多关联任务', async () => {
      more.disabled = true;
      try { const result = await onMore(); openTaskChoices(label, result.tasks, result.hasMore, onMore); }
      catch (err) { notice('task-picker-error', readErrorText(err)); more.disabled = false; }
    }, 'quiet');
    picker.append(more);
  }
  if (!taskPickerDialog.open) taskPickerDialog.showModal();
}

// #877: the bar is written by the poll's own catch, so a refresh that succeeds has to take it back — the task is readable
// again and a bar still saying otherwise makes the screen reader repeat an outage that ended. The same box carries the
// retry path's conflict text (#745), which is meant to outlive refreshes, so only the exact text this poll wrote is
// withdrawn; anything else stays until its own writer clears it.
function withdrawTaskError() {
  if (!taskPollError) return;
  const shown = $('task-error').firstElementChild?.textContent || '';
  if (shown === taskPollError || !shown) notice('task-error');
  taskPollError = '';
}

async function refreshTask() {
  clearTimeout(taskTimer); taskTimer = null;
  const id = openTaskId;
  if (!id || !taskView.open) return;
  if (!taskLogState || taskLogState.id !== id) taskLogState = { id, logs: [], page: null, error: '', olderPending: false, roleRuns: [] };
  const request = ++taskReadVersion, logState = taskLogState;
  const current = () => openTaskId === id && taskView.open && request === taskReadVersion;
  try {
    const after = logState?.page && logState.logs.at(-1)?.sequence;
    const [detail, logResult, roleView, progress, deliverySummary] = await Promise.all([
      api('/api/tasks/' + encodeURIComponent(id)),
      api('/api/tasks/' + encodeURIComponent(id) + '/logs' + (after ? '?after=' + after : '')).catch(error => ({ error })),
      taskRoleView(id),
      api('/api/tasks/' + encodeURIComponent(id) + '/progress').catch(() => null),
      api('/api/tasks/' + encodeURIComponent(id) + '/delivery-summary').catch(() => null),
    ]);
    const environment = detail?.task?.repository_id ? await api('/api/environments/' + detail.task.repository_id).catch(() => null) : null;
    const roles = roleRecords(roleView), purposes = await rolePurposes(id, roles);
    if (!current()) return;
    withdrawTaskError();
    taskRetryDelay = 0;
    currentTaskRepoId = detail.task.repository_id || null;
    if (taskRoute()?.id === id) {
      consoleTaskScope = { owner: me.id, task: id, project: currentTaskRepoId ? String(currentTaskRepoId) : null };
      syncConsoleShell();
    }
    logState.roleRuns = Array.isArray(detail.role_runs) ? detail.role_runs : Array.isArray(roleView?.role_runs) ? roleView.role_runs : [];

    renderTaskHeader(detail.task, detail);
    renderTaskNext(detail.task, roles, purposes);
    renderTaskSummaryBody(detail.task, detail);
    if (typeof renderTaskPlanFirst === 'function') renderTaskPlanFirst(progress, detail.task, { canManage: detail.can_manage !== false });
    if (typeof renderTaskProgress === 'function') renderTaskProgress(progress);
    if (typeof renderTaskDeliverySummary === 'function') renderTaskDeliverySummary(deliverySummary);

    if (logResult.error && pollAfterError(logResult.error).terminal) throw logResult.error;
    if (logResult.error) logState.error = readErrorText(logResult.error);
    else {
      logState.error = '';
      mergeTaskLogs(logState, logResult, !after);
      renderTimeline(detail.task, logState.logs, logState.roleRuns);
    }
    if (typeof renderTaskCollabTimeline === 'function') renderTaskCollabTimeline(logState.logs);
    if (typeof renderTaskGuidance === 'function') renderTaskGuidance(detail.task, detail, progress, logState.logs);
    logState.task = detail.task;
    updateTaskLogControls(logState);
    await refreshLive(detail.task, current);
    if (!current()) return;
    if (typeof applyDocumentTitle === 'function') applyDocumentTitle(false, null);
    keepOpen($('task-side'), () => renderTaskSide(detail, environment, roles, purposes));
    renderBrowserEvidence(detail);
    if (!terminalStates.includes(detail.task.status)) {
      taskTimer = setTimeout(refreshTask, detail.task.status.startsWith('waiting_') ? 5000 : 2000);
    }
  } catch (err) {
    if (!current()) return;
    taskPollError = globalErrorText(err);
    const poll = pollAfterError(err, taskRetryDelay);
    if (poll.terminal) {
      resetTaskRendering();
      taskLogState = { id, logs: [], page: null, error: '', olderPending: false, roleRuns: [] };
      for (const part of ['timeline', 'role-runs-list', 'task-side', 'task-badges', 'task-actions', 'task-log-controls', 'task-goal-box', 'task-plan-first', 'task-progress', 'task-delivery-summary', 'task-external-bar', 'task-flow-bar', 'task-fault-box', 'task-browser-evidence']) {
        $(part)?.replaceChildren();
      }
      $('task-next').hidden = $('timeline-command').hidden = $('timeline-live').hidden = $('task-fault-box').hidden = true;
      $('role-runs-list').hidden = true;
      $('task-archive-fold').hidden = true;
      $('task-title').textContent = '任务暂不可访问';
      $('task-actions').append(button('关闭', () => taskView.close()), button('重新读取', () => refreshTask()));
      notice('task-error', taskPollError);
      taskRetryDelay = 0;
      return;
    }
    notice('task-error', taskPollError);
    taskTimer = setTimeout(refreshTask, taskRetryDelay = poll.delay);
  }
}

function mergeTaskLogs(cache, result, initial = false) {
  const rows = new Map(cache.logs.map(log => [log.id, log]));
  for (const log of result.logs || []) rows.set(log.id, log);
  cache.logs = [...rows.values()];
  if (result.log_page) {
    cache.logs.sort((a, b) => a.sequence - b.sequence);
    cache.page = { ...result.log_page, has_older: initial ? result.log_page.has_older : cache.page?.has_older || false };
  }
}

function updateTaskLogControls(cache) {
  if (taskLogState !== cache) return;
  if (!cache.controls) {
    const status = element('p', '', 'muted'), message = element('p', '', 'view-error');
    status.setAttribute('role', 'status'); message.setAttribute('role', 'alert');
    const older = button('加载更早日志', () => loadOlderTaskLogs(cache));
    const retry = button('重新读取日志', () => refreshTask());
    const newer = button('加载后续日志', () => refreshTask());
    $('task-log-controls').replaceChildren(status, older, newer, retry, message);
    cache.controls = { status, older, newer, retry, message };
  }
  const { status, older, newer, retry, message } = cache.controls;
  status.textContent = `已读取 ${cache.logs.length} 条日志` + (cache.page?.has_older ? ' · 还有更早记录' : '') + (cache.page?.has_newer ? ' · 后续记录待载入' : '');
  older.hidden = !cache.page?.has_older; older.disabled = cache.olderPending;
  newer.hidden = !cache.page?.has_newer; retry.hidden = !cache.error;
  message.textContent = cache.error ? '日志读取失败：' + cache.error + '。已读取内容保留，可重试。' : '';
}

async function loadOlderTaskLogs(cache) {
  if (taskLogState !== cache || cache.olderPending || !cache.logs.length) return;
  cache.olderPending = true; updateTaskLogControls(cache);
  try {
    const result = await api(`/api/tasks/${encodeURIComponent(cache.id)}/logs?before=${cache.logs[0].sequence}`);
    if (taskLogState !== cache || !taskView.open) return;
    mergeTaskLogs(cache, result); cache.page.has_older = result.log_page.has_older; cache.error = '';
    const container = cache.roleRuns?.length ? $('role-runs-list') : $('timeline');
    const panel = scroller(container.parentElement), top = panel.scrollTop, height = panel.scrollHeight;
    keepOpen(container, () => {
      $('timeline').replaceChildren();
      $('role-runs-list').replaceChildren();
      renderedLogs = new Set(); snapshotProgress = null;
      renderTimeline(cache.task, cache.logs, cache.roleRuns || []);
    });
    if (typeof renderTaskCollabTimeline === 'function') renderTaskCollabTimeline(cache.logs);
    if (typeof renderTaskGuidance === 'function') renderTaskGuidance(cache.task, null, null, cache.logs);
    panel.scrollTop = top + panel.scrollHeight - height;
  } catch (err) { if (taskLogState === cache) cache.error = globalErrorText(err); }
  finally { cache.olderPending = false; if (taskLogState === cache) updateTaskLogControls(cache); }
}
