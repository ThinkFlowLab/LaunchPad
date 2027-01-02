// The head of a task page, its one main action with the menu beside it, and the facts on the right.
function renderTaskHeader(task, detail = null) {
  const backLink = $('task-back-link');
  if (backLink && !taskReturnOrigin) {
    const project = task.full_name ? task.full_name.split('/').pop() : task.repository_id ? t('task.project', { id: task.repository_id }) : '';
    backLink.textContent = '← ' + (project ? t('task.return_project', { project, page: t('nav.project_tasks') }) : t('task.return_tasks'));
    backLink.href = task.repository_id ? `#/projects/${task.repository_id}/tasks` : '#/projects';
  }
  const ident = [element('code', '#' + shortId(task.id), 'task-id-chip')];
  if (task.repository_id) {
    const project = element('a', task.full_name || t('task.project', { id: task.repository_id }), 'task-repo-link');
    project.href = `#/projects/${task.repository_id}/tasks`; ident.push(project);
  }
  $('task-ident')?.replaceChildren(...ident);

  const number = taskObjectNumber(task), summary = task.summary && task.summary !== task.id ? cardText(task.summary) : '';
  const title = number == null ? humanTaskTitle(task)
    : !summary ? `${modeLabels[task.kind] || task.kind} · ${objectLabel(task)}` : summary.includes('#' + number) ? summary : `${objectLabel(task)} · ${summary}`;
  $('task-title').textContent = $('task-title').title = title;

  const line = [taskState(task)], role = task.status === 'running' ? detail?.role_flow?.active_role : null;
  // The kind of cause adds nothing to a state that already names the wait, nor to a stop the controller explains itself.
  const plain = ['succeeded', 'completed', 'pr_opened', 'running', 'waiting_event'].includes(task.status) || ['manager_needs_help', 'manager_deferred', 'task_children_pending'].includes(task.error_code) || taskStopText(task);
  const why = role ? sentence('task.line_role', { role: taskRoleName(role, detail.role_runs) }) : plain ? '' : taskCauseText(task.error_cause);
  if (why) line.push(element('span', why, 'task-line-why'));
  const elapsed = taskElapsedLabel(task);
  if (elapsed) { const chip = element('span', elapsed, 'muted task-elapsed-chip'); chip.title = t('task.elapsed_hint'); line.push(chip); }
  $('task-badges').replaceChildren(...line);
  renderTaskActions(task, detail);
}

// A timer a person set for the task (#39) is a subscription without events.
const taskTimers = detail => (Array.isArray(detail?.event_subscriptions) ? detail.event_subscriptions : []).filter(sub => sub.state === 'active' && isWakeupSubscription(sub));
/** One main action, what the state asks for first; everything else is in the menu beside it. */
function renderTaskActions(task, detail) {
  const actions = $('task-actions'), canManage = detail?.can_manage !== false, path = '/api/tasks/' + encodeURIComponent(task.id);
  const pausable = canManage && ['running', 'preparing', 'implementing', 'validating', 'publishing', 'queued', 'retry_wait'].includes(task.status);
  const retryable = canManage && taskRetryable(task), cancellable = canManage && !terminalStates.includes(task.status);
  const wakeable = canManage && ['paused', 'waiting_event'].includes(task.status) && !taskTimers(detail).length;
  const pr = terminalStates.includes(task.status) ? task.external?.pull_request?.url || task.result?.pr_url : null, resume = Boolean(taskStopText(task));
  const signature = JSON.stringify([currentLocale(), task.id, pausable, retryable, resume, cancellable, wakeable, pr]);
  if (actions.childElementCount && actions.dataset.signature === signature) return;
  actions.dataset.signature = signature;

  const fail = (err, words = readErrorText) => { if (openTaskId === task.id) { taskPollError = ''; notice('task-error', words(err)); } };
  const done = () => { if (openTaskId === task.id) { taskPollError = ''; notice('task-error'); } };
  const command = (caption, name, className, words) => button(caption, async event => {
    const pressed = event.currentTarget; pressed.disabled = true;
    try { await api(`${path}/${name}`, 'POST', {}); done(); if (name === 'retry') notice('message'); }
    catch (err) { fail(err, words); }
    finally { pressed.disabled = false; }
    await refreshTask();
  }, className);
  const retry = () => command(t(resume ? 'task.resume' : 'task.retry'), 'retry', '', retryErrorText), pause = () => command(t('task.pause'), 'pause', 'quiet');

  const menu = element('nav', '', 'console-menu'); menu.setAttribute('aria-label', t('task.more'));
  if (retryable && pausable) menu.append(pause());
  // One resume at a time. The task stays parked until then; taking the timer away puts it back as it was.
  if (wakeable) menu.append(button(t('task.timer'), () => void confirmDialog({
    title: t('task.timer_title'), body: [t('task.timer_body')], action: t('task.timer_action'), input: { label: t('task.timer_input'), type: 'datetime-local' }, progress: t('task.timer_progress'),
    run: async value => {
      const at = new Date(value);
      if (Number.isNaN(at.getTime())) throw new Error(t('task.timer_invalid'));
      if (at.getTime() < Date.now() + 60_000) throw new Error(t('task.timer_too_soon'));
      await api(path + '/wakeup', 'POST', { at: at.toISOString() }); done(); await refreshTask();
    },
  })));
  if (cancellable) menu.append(button(t('task.cancel'), async () => {
    if (!await askConfirm({ title: t('task.cancel_title'), body: [t('task.cancel_body')], action: t('task.cancel_action'), cancelLabel: t('task.cancel_keep'), danger: true })) return;
    try { await api(path + '/cancel', 'POST', {}); done(); await refreshTask(); } catch (err) { fail(err); }
  }, 'quiet task-cancel-btn'));
  menu.append(button(t('task.refresh'), () => refreshTask()));
  const main = retryable ? retry() : pausable ? pause() : pr ? link(pr, t('task.open_pr'), 'button-link quiet') : null;
  actions.replaceChildren(...(main ? [main] : []), consolePopover({ icon: 'moreHorizontal', label: t('task.more'), className: 'task-menu' }, menu));
}

// A part of the right side: a title and what belongs to it. A part without anything to say is not made.
function taskAside(title, ...nodes) {
  const box = element('section', '', 'task-ext-item');
  box.append(element('h2', title, 'task-ext-label'), ...nodes.filter(Boolean));
  return box;
}
/** The task's own facts: its goal, what it belongs to, what it waits for, its priority and the roles that work on it. */
function renderTaskAbout(task, detail) {
  // Rebuilt only when something changed: a poll must not close what the reader opened or take the focus away.
  const draw = (id, key, make) => {
    const host = $(id), sign = JSON.stringify([currentLocale(), key]);
    if (!host || host.dataset.signature === sign) return;
    host.dataset.signature = sign; host.replaceChildren(...make().filter(Boolean)); host.hidden = !host.childElementCount;
  };
  const contract = task.structured?.contract, goal = goalText(contract?.goal || task.summary) || objectLabel(task), criteria = contract?.criteria || [];
  draw('task-goal-box', [goal, criteria], () => [taskAside(t('task.goal'), ...taskLongText(goal, 'task-goal-text')), criteria.length ? taskAside(t('task.criteria'), taskCriteria(criteria)) : null]);

  const external = task.external || {}, number = taskObjectNumber(task), subscriptions = (detail?.event_subscriptions || []).filter(sub => sub.state === 'active'), canManage = detail?.can_manage !== false && !terminalStates.includes(task.status);
  draw('task-external-bar', [external, subscriptions, canManage, task.priority, githubUrl(task), isPrTask(task), number], () => [
    taskIssueFact(task, external.issue, number), taskPrFact(task, external.pull_request, number), taskChecksFact(task, external.actions),
    ...subscriptions.map(sub => taskWaitFact(task, sub, canManage)), taskPriorityFact(task, canManage)]);

  const flow = detail?.role_flow;
  draw('task-flow-bar', flow, () => flow?.stages?.length ? [taskAside(t('task.team'), renderRoleFlowDiagram(flow, { compact: false, onSelectRun: focusRoleRunBlock }))] : []);
}
function taskCriteria(criteria) {
  const list = element('ul', '', 'task-criteria-list'), rest = criteria.slice(4);
  for (const item of criteria.slice(0, rest.length > 1 ? 4 : undefined)) list.append(element('li', item));
  if (rest.length < 2) return list;
  const box = element('div'), fold = element('details', '', 'fold'), more = element('ul', '', 'task-criteria-list');
  for (const item of rest) more.append(element('li', item));
  fold.append(element('summary', t('task.criteria_more', { count: rest.length })), more); box.append(list, fold);
  return box;
}
const taskFactLine = (url, text, ...marks) => { const line = element('p', '', 'task-ext-line'); line.append(url ? link(url, text, 'task-ext-link') : element('span', text, 'task-ext-value'), ...marks); return line; };
function taskIssueFact(task, issue, number) {
  if (!issue) return number != null && !isPrTask(task) ? taskAside('Issue', taskFactLine(githubUrl(task), '#' + number)) : null;
  const mark = issue.state ? badge(t(issue.state === 'closed' ? 'task.closed' : 'task.open'), issue.state === 'closed' ? '' : 'success') : null;
  return taskAside('Issue', taskFactLine(issue.url, `#${issue.number}${issue.title ? ' · ' + clipText(cardText(issue.title), 60) : ''}`, ...(mark ? [mark] : [])));
}
function taskPrFact(task, pr, number) {
  if (!pr) return number != null && isPrTask(task) ? taskAside('PR', taskFactLine(githubUrl(task), '#' + number)) : null;
  const [text, tone] = pr.state === 'merged' ? ['merged', 'success'] : pr.draft ? ['draft', 'warning'] : pr.state === 'closed' ? ['closed', ''] : ['open', 'info'];
  return taskAside('PR', taskFactLine(pr.url, '#' + pr.number, badge(t('task.' + text), tone)), pr.branch ? element('code', pr.branch, 'task-ext-branch') : null);
}
// The checks that failed or still run come first; the ones that passed are one line that opens.
function taskChecksFact(task, actions) {
  const checks = actions?.checks || [];
  if (!checks.length && !actions?.head_sha && !actions?.url) return null;
  const kind = check => check.status !== 'completed' ? 'running' : ['neutral', 'skipped'].includes(check.conclusion) ? 'skipped' : check.conclusion === 'success' ? 'pass' : 'fail';
  const pill = check => {
    const name = kind(check), text = `${check.name} ${{ running: t('task.check_running'), skipped: t('task.check_skipped'), pass: '✓', fail: '✕' }[name]}`, style = `task-check-pill check-pill-${name}`;
    return check.details_url ? link(check.details_url, text, style) : element('span', text, style);
  };
  const row = list => { const pills = element('div', '', 'task-check-pills'); pills.append(...list.map(pill)); return pills; };
  const open = checks.filter(check => ['fail', 'running'].includes(kind(check))), quiet = checks.filter(check => !open.includes(check)), nodes = [];
  if (!checks.length) nodes.push(element('p', t(actions.events_unsubscribed ? 'task.checks_unsubscribed' : 'task.checks_none'), 'muted'));
  if (open.length) nodes.push(row(open));
  if (quiet.length > 3) { const fold = element('details', '', 'fold'); fold.append(element('summary', t('task.checks_passed', { count: quiet.length })), row(quiet)); nodes.push(fold); }
  else if (quiet.length) nodes.push(row(quiet));
  const links = element('div', '', 'task-ext-links');
  if (actions.url) links.append(link(actions.url, t('task.checks_open'), 'task-ext-sublink'));
  if (actions.head_sha) links.append(button(t('task.checks_sync'), event => syncTaskChecks(task, event.currentTarget), 'btn-text task-ext-sublink'));
  return taskAside(t('task.checks'), ...nodes, links.childElementCount ? links : null);
}
async function syncTaskChecks(task, pressed) {
  const say = text => { if (openTaskId === task.id) { taskPollError = ''; notice('task-error', text); } };
  pressed.disabled = true;
  try {
    const result = await api('/api/tasks/' + encodeURIComponent(task.id) + '/checks?sync=1');
    if (openTaskId !== task.id) return;
    if (result?.synced === false && result.reason && !result.cached) { say(readErrorText(new Error(result.reason))); return; }
    await refreshTask();
    say(result?.partial && result.error ? readErrorText(new Error(result.error)) : undefined);
  } catch (err) { say(readErrorText(err)); }
  finally { pressed.disabled = false; }
}
// What the task waits for now. Waits that are over are in the time line and in the records.
function taskWaitFact(task, sub, canManage) {
  const timer = isWakeupSubscription(sub), until = Number.isFinite(sub.timeout_at) ? timestamp(sub.timeout_at) : '';
  const box = taskAside(t(timer ? 'task.timer_set' : 'task.waits_for'), element('p', timer ? t('task.timer_at', { time: until }) : taskWaitText(sub.events, sub.hints), 'task-ext-value'),
    sub.note ? element('p', clipText(sub.note, 160), 'muted') : null, !timer && until ? element('p', t('task.wait_until', { time: until }), 'muted') : null);
  box.classList.add('task-ext-subscriptions'); box.dataset.testid = 'task-subscriptions-bar';
  if (canManage) {
    const stop = button(t(timer ? 'task.timer_drop' : 'task.wait_drop'), async () => {
      stop.disabled = true;
      try { await api(`/api/tasks/${encodeURIComponent(task.id)}/${timer ? 'wakeup' : 'subscriptions/' + encodeURIComponent(sub.id)}/cancel`, 'POST', {}); await refreshTask(); }
      catch (err) { stop.disabled = false; taskPollError = ''; notice('task-error', readErrorText(err)); }
    }, 'btn-text task-ext-sublink');
    stop.dataset.testid = (timer ? 'bar-cancel-wakeup-' : 'bar-cancel-subscription-') + sub.id; box.append(stop);
  }
  return box;
}
function taskPriorityFact(task, canManage) {
  const level = task.priority || 'P2', line = element('p', '', 'task-ext-line');
  line.append(badge(level, level === 'P0' ? 'danger' : level === 'P1' ? 'warning' : ''), element('span', t('task.priority_' + level), 'muted'));
  if (canManage) line.append(button(t('task.priority_change'), () => {
    const label = element('label', t('task.priority')), choice = element('select');
    for (const key of ['P0', 'P1', 'P2', 'P3']) { const option = element('option', `${key} · ${t('task.priority_' + key)}`); option.value = key; choice.append(option); }
    choice.value = level; choice.name = 'priority'; label.append(choice);
    void confirmDialog({ title: t('task.priority_title'), body: [t('task.priority_body'), label], action: t('task.priority_save'), input: { label: t('task.priority_reason') }, progress: t('task.priority_progress'),
      run: async reason => { await api('/api/tasks/' + encodeURIComponent(task.id) + '/priority', 'POST', { priority: choice.value, reason }); await refreshTask(); } });
  }, 'btn-text task-ext-sublink'));
  return taskAside(t('task.priority'), line);
}

/** Which of the five steps of its issue or pull request this task works on. */
function renderTaskMainline(detail) {
  const bar = $('task-mainline-bar'), mainline = detail?.delivery_mainline;
  if (!bar) return;
  const stage = ['issue', 'pr', 'gate', 'review', 'merge'].includes(detail?.delivery_task_stage) ? detail.delivery_task_stage : 'pr';
  const sign = JSON.stringify([currentLocale(), mainline && [mainline.object_type, mainline.number, mainline.bucket, mainline.stages, mainline.headline, mainline.detail_url], stage]);
  if (bar.dataset.signature === sign) return;
  bar.dataset.signature = sign;
  const strip = mainline ? renderDeliveryMainlineStrip(mainline, { variant: 'task-header', scopeNote: t('task.stage_note', { stage: t('task.stage_' + stage) }) }) : null;
  bar.replaceChildren(...(strip ? [strip] : [])); bar.hidden = !strip;
}

function taskConfigurationDestination(task) {
  if (!task.repository_id) return null;
  const blocked = task.status === 'waiting_coordination' ? task.structured?.children?.blocked : null;
  // The aggregate comes from the children's own failure causes; mixed or unknown causes have no settings page.
  if (blocked) return blocked.destination ? { ...blocked.destination, caption: ['roles', 'machine', 'model'].includes(blocked.destination.section) ? t('task.fix_' + blocked.destination.section) : blocked.destination.caption } : null;
  if (!['failed', 'waiting_configuration', 'waiting_environment', 'waiting_permission', 'paused'].includes(task.status)) return null;
  if (task.error_cause?.cause === 'role_configuration') return { section: 'roles', caption: t('task.fix_roles') };
  if (task.error_cause?.cause === 'environment') return { section: 'machine', caption: t('task.fix_machine') };
  if (['model_not_configured', 'task_models_invalid', 'model_not_available', 'model_configuration_changed', 'model_key_missing', 'model_authentication_failed'].includes(task.error_code))
    return { section: 'model', caption: t('task.fix_model') };
  return null;
}

async function refreshLive(task, current = () => openTaskId === task.id && taskView.open) {
  const box = $('timeline-command');
  if (task.status !== 'running') { box.hidden = true; liveCommand = null; return; }
  let live = await api(`/api/tasks/${task.id}/live?offset=${liveCommand?.offset || 0}`).catch(() => null);
  if (!current()) return;
  if (live?.running && liveCommand && live.operation_id !== liveCommand.operation_id) { liveCommand = null; live = await api(`/api/tasks/${task.id}/live?offset=0`).catch(() => null); }
  if (!current()) return;
  if (!live?.running) { box.hidden = true; liveCommand = null; return; }
  if (!liveCommand) liveCommand = { operation_id: live.operation_id, offset: 0, text: '', seen: Date.now() };
  liveCommand.text = (liveCommand.text + live.output).slice(-65536); liveCommand.offset = live.offset;
  const panel = scroller(box.parentElement), atBottom = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 60;
  const head = element('div', '', 'step-head'), meta = element('span', '', 'step-meta');
  const notes = [live.timeout_ms ? `超时 ${Math.max(1, Math.round(live.timeout_ms / 60000))} 分钟` : '', live.keep_background ? '保留后台进程' : ''].filter(Boolean);
  meta.append(badge('运行中', 'info'), element('span', notes.join(' · ')));
  head.append(element('strong', '正在执行实时命令'), meta);
  box.replaceChildren(head, element('pre', '$ ' + live.command, 'command'), element('pre', liveCommand.text || '（还没有输出）', 'output live-output'));
  const docPanel = typeof document !== 'undefined' && (panel === document.scrollingElement || panel === document.documentElement || panel === document.body);
  box.hidden = false; if (atBottom && (!docPanel || panel.scrollTop > 0)) panel.scrollTop = panel.scrollHeight;
}

const ownershipErrors = { bot_pr_identity_changed: 'PR 身份改变，需要核对原 PR', bot_pr_author_changed: 'PR 作者改变，需要管理员确认', bot_pr_head_repository_changed: 'PR 的 head 仓库改变，需要管理员确认', bot_pr_branch_changed: 'PR 的 head 分支改变，需要管理员确认' };

document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !openTaskId) return;
  if (typeof tab !== 'undefined' && tab !== 'task') return;
  if (confirmView?.open || $('detail')?.open || $('editor')?.open || taskPickerDialog?.open) return;
  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;
  event.preventDefault();
  closeTaskDetail();
});
