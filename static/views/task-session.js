let openTaskId = null, taskTimer = null, taskRetryDelay = 0, renderedLogs = new Set(), liveCommand = null, snapshotProgress = null, taskLogState = null, taskReadVersion = 0, taskPollError = '';
let taskReturnOrigin = null, pendingTaskReturn = null, currentTaskRepoId = null, taskFoldState = null;
// The panes of the page, as `?tab=` names them: what happened (no name), what changed, the records.
const TASK_TABS = ['', 'changes', 'records'];
const taskTab = () => { const key = new URLSearchParams(location.hash.split('?')[1] || '').get('tab') || ''; return TASK_TABS.includes(key) ? key : ''; };
/**
 * Shows one pane. `pick`: the reader chose it, so the address says so too; it is replaced, not added, because the way
 * back from a task leads to the list. A pane without content falls back to the time line.
 */
function showTaskTab(key = taskTab(), pick = false) {
  const tabs = $('task-tabs'), empty = tab => tabs.querySelector(`[data-task-tab="${tab}"]`)?.hidden;
  if (pick) history.replaceState(history.state, '', location.hash.split('?')[0] + (key ? '?tab=' + key : ''));
  const shown = key && empty(key) ? '' : key;
  for (const tab of tabs.querySelectorAll('[data-task-tab]')) tab.setAttribute('aria-pressed', String(tab.dataset.taskTab === shown));
  $('task-layout').hidden = shown !== ''; $('task-changes').hidden = shown !== 'changes'; $('task-records').hidden = shown !== 'records';
}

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
    // The button that opens this task comes before any other link of its row, such as the one to a setting.
    const shown = selector => [...document.querySelectorAll(selector)].find(candidate => !candidate.closest?.('[hidden]'));
    trigger = shown(`[data-attention-task="${escaped}"]`) || shown(`[data-task-id="${escaped}"] a, [data-task-id="${escaped}"] button`) || null;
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
}

function computeTaskReturnLabel() {
  const proj = projectRoute();
  if (proj) {
    const repo = repositories.find(r => String(r.id) === String(proj.id));
    const project = repo?.full_name ? repo.full_name.split('/').pop() : t('task.project', { id: proj.id });
    return t('task.return_project', { project, page: proj.section === 'tasks' ? t('nav.project_tasks') : projectSectionCaption(proj.section) || t('task.project_page') });
  }
  return t({ inbox: 'task.return_inbox', conversations: 'task.return_conversations', costs: 'task.return_costs' }[tab] || 'task.return_tasks');
}

function bindTaskDetailControls(node) {
  const on = (id, type, listener) => node.querySelector('#' + id).addEventListener(type, listener);
  on('task-back-link', 'click', event => { event.preventDefault(); closeTaskDetail(); });
  on('task-expand-all', 'click', () => setAllTaskFolds(true));
  on('task-collapse-all', 'click', () => setAllTaskFolds(false));
  on('task-guidance-form', 'submit', event => { event.preventDefault(); return sendTaskGuidance(); });
  // Enter starts a new line; with Ctrl or Cmd it sends, as in the other boxes of the console.
  on('task-guidance-input', 'keydown', event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void sendTaskGuidance(); } });
}

let taskGuidanceState = null;
let taskGuidanceSending = false;

/** The box for more instructions is there while the task can still take them, and only for someone who may manage it. */
function renderTaskComposer(task, detail) {
  const enabled = detail?.can_manage !== false && !terminalStates.includes(task?.status);
  taskGuidanceState = { taskId: task?.id, enabled };
  $('task-guidance').hidden = !enabled;
  $('task-guidance-hint').textContent = t(['paused', 'queued', 'retry_wait'].includes(task?.status) || String(task?.status).startsWith('waiting_') || ['needs_help', 'needs_replan'].includes(task?.status) ? 'task.composer_hint_later' : 'task.composer_hint');
  $('task-guidance-submit').disabled = !enabled || taskGuidanceSending;
}
// The message goes to the role at its next safe point, and its entry in the time line says what became of it. A message
// that was not sent stays in the box.
async function sendTaskGuidance() {
  const id = openTaskId, input = $('task-guidance-input'), status = $('task-guidance-status'), submit = $('task-guidance-submit');
  if (!id || taskGuidanceState?.taskId !== id || !taskGuidanceState.enabled || taskGuidanceSending) return;
  const say = (tone, text) => { if (openTaskId === id) { status.className = 'task-guidance-status ' + tone; status.textContent = text; } };
  const instruction = input.value.trim();
  if (!instruction) { say('error', t('task.composer_empty')); input.focus(); return; }
  taskGuidanceSending = submit.disabled = true;
  say('progress', t('task.composer_sending'));
  try {
    await api('/api/tasks/' + encodeURIComponent(id) + '/steering', 'POST', { instruction });
    if (openTaskId !== id) return;
    input.value = ''; taskPollError = ''; notice('task-error');
    say('success', t('task.composer_sent'));
    await refreshTask();
  } catch (err) { say('error', readErrorText(err)); }
  finally {
    taskGuidanceSending = false;
    if (openTaskId === id) submit.disabled = !taskGuidanceState?.enabled;
  }
}

function focusRoleRunBlock(runId) {
  if (!runId) return;
  showTaskTab('', true);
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
  const retOrigin = taskReturnOrigin; taskReturnOrigin = null;
  leaveTaskDetailPage();

  if (typeof me !== 'undefined' && me && typeof route === 'function') {
    const fallbackHash = repoId ? `#/projects/${repoId}/tasks` : '#/projects';
    const destHash = retOrigin && retOrigin.actor === me && retOrigin.address && !taskRoute(retOrigin.address)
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

// The output of the running command sits in the run that started it. It goes back to its own place before the runs are
// cleared, or it would be lost with them.
function parkTaskCommand() { $('task-layout').insertBefore($('timeline-command'), $('task-guidance')); }
// What an earlier task, or one that cannot be read any more, left on the page.
function clearTaskParts() {
  parkTaskCommand();
  for (const id of ['task-ident', 'task-badges', 'task-actions', 'task-mainline-bar', 'task-log-controls', 'role-runs-list', 'timeline', 'task-result', 'task-progress', 'task-delivery-summary', 'task-browser-evidence', 'task-side', 'task-goal-box', 'task-external-bar', 'task-flow-bar']) {
    const part = $(id);
    if (!part) continue;
    part.replaceChildren(); delete part.dataset.signature; delete part._entries; delete part._arrange;
  }
  delete $('task-changes')._sign;
  $('task-columns').hidden = $('task-guidance').hidden = $('task-mainline-bar').hidden = $('task-fold-buttons').hidden = true;
}
async function startTaskDetailSession(id, routeRequest = null) {
  ensureTaskDetailView();
  taskReadVersion++;
  ensureTaskFoldState(id);
  taskLogState = { id, logs: [], page: null, error: '', olderPending: false, roleRuns: [] };
  openTaskId = id;
  resetTaskRendering();
  $('timeline-command').hidden = true;
  clearTimeout(taskTimer);
  taskRetryDelay = 0;
  closeTaskPicker();
  clearTaskParts();
  $('task-guidance-input').value = '';
  $('task-guidance-status').textContent = '';
  taskGuidanceState = null;
  taskGuidanceSending = false;
  showTaskTab();
  $('task-back-link').textContent = '← ' + (taskReturnOrigin?.label || t('task.return_tasks'));
  $('task-back-link').href = taskReturnOrigin?.address || (currentTaskRepoId ? `#/projects/${currentTaskRepoId}/tasks` : '#/projects');
  $('task-title').textContent = t('task.loading');
  taskPollError = '';
  notice('task-error');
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
  if (typeof me !== 'undefined' && me && !taskRoute(location.hash)) {
    const openDeliveryId = $('detail')?.open ? ($('detail').dataset?.recordId || null) : null;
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

    $('task-columns').hidden = false;
    renderTaskHeader(detail.task, detail);
    renderTaskAbout(detail.task, detail);
    renderTaskMainline(detail);
    renderTaskComposer(detail.task, detail);
    renderTaskChanges(detail, progress, deliverySummary);
    logState.entries = taskEntries(detail, { roles, purposes, progress, summary: deliverySummary });

    if (logResult.error && pollAfterError(logResult.error).terminal) throw logResult.error;
    if (logResult.error) logState.error = readErrorText(logResult.error);
    else { logState.error = ''; mergeTaskLogs(logState, logResult, !after); }
    renderTimeline(detail.task, logState.logs, logState.roleRuns, logState.entries);
    logState.task = detail.task;
    updateTaskLogControls(logState);
    await refreshLive(detail.task, current);
    if (!current()) return;
    if (typeof applyDocumentTitle === 'function') applyDocumentTitle(false, null);
    keepOpen($('task-side'), () => renderTaskSide(detail, environment, roles, purposes));
    showTaskTab();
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
      clearTaskParts();
      $('timeline-command').hidden = true;
      $('task-title').textContent = t('task.unavailable');
      $('task-actions').append(button(t('task.reload'), () => refreshTask(), 'quiet'));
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

// Shown only when there is something to load or to read again.
function updateTaskLogControls(cache) {
  if (taskLogState !== cache) return;
  if (!cache.controls) {
    const message = element('p', '', 'view-error'); message.setAttribute('role', 'alert');
    const older = button(t('task.logs_older'), () => loadOlderTaskLogs(cache)), newer = button(t('task.logs_newer'), () => refreshTask()), retry = button(t('task.logs_retry'), () => refreshTask());
    cache.controls = { older, newer, retry, message };
    $('task-log-controls').replaceChildren(older, newer, retry, message);
  }
  const { older, newer, retry, message } = cache.controls;
  older.hidden = !cache.page?.has_older; older.disabled = cache.olderPending;
  newer.hidden = !cache.page?.has_newer; retry.hidden = message.hidden = !cache.error;
  message.textContent = cache.error ? t('task.logs_failed', { error: cache.error }) : '';
  $('task-log-controls').hidden = older.hidden && newer.hidden && retry.hidden;
  $('task-fold-buttons').hidden = !cache.roleRuns?.length && !cache.logs.length;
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
      parkTaskCommand();
      $('timeline').replaceChildren();
      $('role-runs-list').replaceChildren();
      renderedLogs = new Set(); snapshotProgress = null;
      renderTimeline(cache.task, cache.logs, cache.roleRuns || [], cache.entries);
    });
    panel.scrollTop = top + panel.scrollHeight - height;
  } catch (err) { if (taskLogState === cache) cache.error = globalErrorText(err); }
  finally { cache.olderPending = false; if (taskLogState === cache) updateTaskLogControls(cache); }
}
