// An event task has no Issue or PR: it names its summary instead (the release or the Actions run).
function isPrTask(task) {
  if (!task) return false;
  const kind = String(task.kind || '');
  if (kind.endsWith('.pr')) return true;
  if (kind.endsWith('.issue')) return false;
  const targetType = task.target?.type;
  if (targetType) return targetType === 'pr' || targetType === 'pull_request';
  if (task.object_number != null && task.external?.pull_request?.number === task.object_number && task.external?.issue?.number !== task.object_number) return true;
  return /^(?:PR|检视 PR|Review PR|Revise(?: bot)? PR|跟进(?: bot)? PR)\s*#\d+/i.test(String(task.summary || ''));
}
function taskObjectNumber(task) {
  if (task?.object_number != null) return task.object_number;
  if ((task?.target?.type === 'pr' || task?.target?.type === 'pull_request' || task?.target?.type === 'issue') && task.target.number != null) return task.target.number;
  return null;
}
function objectLabel(task) { const num = taskObjectNumber(task); return num == null ? String(task.summary || kindLabels[task.kind] || task.kind) : `${isPrTask(task) ? 'PR' : 'Issue'} #${num}`; }
function githubUrl(task) {
  const num = taskObjectNumber(task);
  if (!/^[\w.-]+\/[\w.-]+$/.test(task.full_name || '') || !num) return null;
  return `https://github.com/${task.full_name}/${isPrTask(task) ? 'pull' : 'issues'}/${num}`;
}
function link(url, text, className) {
  try {
    const parsed = new URL(url); if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error();
    const a = element('a', text, className); a.href = parsed.href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a;
  } catch { return element('span', text, className); }
}
function clipText(value, limit) { const text = String(value ?? ''); return text.length > limit ? text.slice(0, limit) + '…' : text; }
function badge(caption, tone) { return element('span', caption, 'status' + (tone ? ' status-' + tone : '')); }
function exitBadge(result) {
  if (!result) return badge('无结果');
  if (result.error) return badge(result.error, 'danger');
  if (result.timed_out) return badge('超时', 'warning');
  return badge(`退出码 ${result.exit_code}`, result.exit_code === 0 ? 'success' : 'danger');
}
function collapsible(title, text, open = false) {
  const details = element('details', '', 'fold'); details.open = open;
  details.append(element('summary', title), element('pre', text, 'output')); return details;
}
function output(text) { return collapsible(`输出（${String(text).split('\n').length} 行）`, text, text.length < 800); }
function button(caption, onClick, className = 'quiet') { const b = element('button', caption, className); b.type = 'button'; b.addEventListener('click', onClick); return b; }
// #1039: a card's title sits one level below the page h1. Pass the level where the page's own outline needs it; the
// default stays h3 so pages that already nest the card under another heading keep their level.
function card(title, level = 'h3') { const section = element('section', '', 'side-card'); section.append(element(level, title)); return section; }
function facts(rows) {
  const list = element('dl', '', 'facts');
  for (const [key, value] of rows) {
    if (value === undefined || value === null || value === '') continue;
    const dd = element('dd', ''); if (value instanceof Node) dd.append(value); else dd.textContent = String(value);
    list.append(element('dt', key), dd);
  }
  return list;
}
// Re-rendering every few seconds must not collapse sections the reader opened.
function keepOpen(container, render) {
  const open = new Set([...container.querySelectorAll('details[open] > summary')].map(s => s.textContent));
  render(); container.querySelectorAll('details > summary').forEach(s => { if (open.has(s.textContent)) s.parentElement.open = true; });
}
function networkText(pc) { return pc.network_policy === 'internet egress' ? '可访问外网（项目独立网络）' : pc.network_policy === 'internal, no egress' ? '项目内部网络，无外网' : pc.network_policy; }
function scroller(node) {
  for (let cur = node; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
    if (typeof getComputedStyle === 'function' && ['auto', 'scroll'].includes(getComputedStyle(cur).overflowY)) return cur;
  }
  return document.scrollingElement || document.documentElement || node;
}
function operationId() { return [...crypto.getRandomValues(new Uint8Array(24))].map(n => n.toString(16).padStart(2, '0')).join(''); }
// busy: tasks are running on the computer, so stopping it asks for confirmation first.
function environmentButtons(environment, busy, after, report) {
  return [['start', '启动'], ['stop', '停止'], ['reset', '重置']].map(([action, caption]) => {
    const b = button(caption, async () => {
      if (action === 'reset' && !await askConfirm({ title: `重置 ${environment.full_name} 的虚拟电脑？`, body: ['旧工作卷会保留，新环境从空工作卷开始。'], action: '重置', danger: true })) return;
      if (action === 'stop' && busy && !await askConfirm({ title: `停止 ${environment.full_name} 的虚拟电脑？`, body: ['仓库会被停用，正在执行的任务都会中止。'], action: '停止', danger: true })) return;
      b.disabled = true;
      try { await api(`/api/environments/${environment.repository_id}/${action}`, 'POST', { operation_id: operationId(), generation: environment.generation }); }
      catch (err) { report(err); }
      await after();
    });
    b.disabled = !!environment.operation_pending || !environment.generation || ['provisioning', 'recovering', 'resetting', 'busy'].includes(environment.state)
      || action === 'start' && ['ready', 'reset_failed'].includes(environment.state) || action === 'stop' && environment.state === 'stopped';
    return b;
  });
}

function dialog(id, markup) {
  const view = document.createElement('dialog'); view.id = id; view.className = 'wide'; view.innerHTML = markup; document.body.append(view); return view;
}
// The console's own confirmation, in place of the browser's confirm() and prompt(). `body` items are paragraphs; an array
// item is a bulleted list, and a node is put in as it is. With `input` the dialog asks for one value and resolves to it. With `run` the dialog stays open
// while the action runs, shows `progress`, and shows the action's error in place so it can be tried again. Resolves the
// confirmed value (true without input) or null when cancelled, closed with Esc, or replaced by a newer request.
const confirmView = document.createElement('dialog'); confirmView.className = 'confirm-dialog'; confirmView.setAttribute('aria-labelledby', 'confirm-title');
document.body.append(confirmView);
let settleConfirm = null, confirmBusy = false;
function confirmDialog({ title, body = [], action = '确认', cancelLabel = '取消', danger = false, input = null, run = null, progress = '正在处理…' }) {
  settleConfirm?.(null);
  return new Promise(resolve => {
    const settle = value => { if (settleConfirm !== settle) return; settleConfirm = null; confirmBusy = false; if (confirmView.open) confirmView.close(); resolve(value); };
    settleConfirm = settle;
    const form = element('form', '', 'confirm-form'), head = element('div', '', 'confirm-head'), text = element('div', '', 'confirm-body');
    // #749: the body is what a screen reader was missing — including a list of what a delete stops or removes. The one
    // body container carries a fixed id, so the dialog can name it without collecting a second id on every open.
    text.id = 'confirm-description';
    const heading = element('h2', title); heading.id = 'confirm-title';
    head.append(element('span', danger ? '!' : '?', 'confirm-icon' + (danger ? ' danger' : '')), heading);
    for (const item of body) {
      if (item instanceof Node) { text.append(item); continue; }
      if (!Array.isArray(item)) { text.append(element('p', item)); continue; }
      const list = element('ul', ''); item.forEach(line => list.append(element('li', line))); text.append(list);
    }
    let field = null;
    if (input) {
      field = document.createElement('input'); Object.assign(field, { type: input.type || 'text', name: 'value', autocomplete: input.type === 'password' ? 'new-password' : 'off', spellcheck: false });
      const label = element('label', input.label); label.append(field); text.append(label);
    }
    const status = element('p', '', 'confirm-status'), actions = element('div', '', 'confirm-actions');
    status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    const cancel = button(cancelLabel, () => settle(null)), submit = element('button', action, danger ? 'danger' : ''); submit.type = 'submit';
    actions.append(cancel, submit); form.append(head, text, status, actions);
    form.addEventListener('submit', async event => {
      event.preventDefault(); if (confirmBusy) return;
      const value = field ? field.value.trim() : true;
      if (field && !value) { status.className = 'confirm-status error'; status.textContent = `请填写${input.label}`; field.focus(); return; }
      if (!run) { settle(value); return; }
      confirmBusy = true; cancel.disabled = submit.disabled = true; status.className = 'confirm-status progress'; status.textContent = progress;
      try { await run(value); settle(value); }
      catch (err) { if (settleConfirm !== settle) return; confirmBusy = false; cancel.disabled = submit.disabled = false; status.className = 'confirm-status error'; status.textContent = readErrorText(err); }
    });
    confirmView.replaceChildren(form);
    // A request without a body points at nothing: a dangling aria-describedby would be worse than none, and an input's
    // own <label> still names the field. The id stays on the container either way.
    if (body.length) confirmView.setAttribute('aria-describedby', 'confirm-description'); else confirmView.removeAttribute('aria-describedby');
    confirmView.showModal(); (field || cancel).focus();
  });
}
const askConfirm = options => confirmDialog(options).then(value => value === true);
// Esc closes the dialog as a cancel, except while its action is running.
confirmView.addEventListener('cancel', event => { if (confirmBusy) event.preventDefault(); });
confirmView.addEventListener('close', () => { if (!confirmView.open) settleConfirm?.(null); });
function slot(tag, id, className = '') {
  const existing = document.getElementById(id);
  if (existing) {
    if (className) existing.className = className;
    return existing;
  }
  const el = document.createElement(tag);
  el.id = id;
  if (className) el.className = className;
  return el;
}

const taskPickerDialog = (() => {
  const view = document.createElement('dialog');
  view.id = 'task-picker-dialog';
  view.className = 'wide task-picker-modal';
  view.setAttribute('aria-labelledby', 'task-picker-title');
  const head = element('div', '', 'view-head'), tg = element('div', '', 'title-group');
  const title = slot('h2', 'task-picker-title');
  tg.append(title);
  head.append(tg, slot('div', 'task-picker-actions', 'actions'));
  const err = slot('p', 'task-picker-error', 'view-error');
  err.setAttribute('role', 'alert');
  view.append(head, err, slot('div', 'task-picker', 'task-picker'));
  document.body.append(view);
  return view;
})();

/**
 * The page of one task. On the left are three panes, one shown at a time: what happened (the time line with a box for
 * more instructions), what changed, and the records. On the right, and below on a phone, are the task's own facts.
 * The parts stay mounted while the task is polled; each is filled by the function named like it in task-detail.js,
 * task-timeline.js and task-cards.js.
 */
function ensureTaskDetailView() {
  const host = document.getElementById('console-page');
  let node = document.getElementById('task-view');
  if (!node || !node.classList?.contains('task-detail-page') || node.dataset.locale !== currentLocale()) {
    node = slot('article', 'task-view', 'task-detail-page');
    node.replaceChildren(); node.dataset.locale = currentLocale();
    node.setAttribute('aria-labelledby', 'task-title');
    const part = (tag, id, className = id, ...children) => { const made = slot(tag, id, className); made.append(...children); return made; };
    const say = (made, text, role) => { made.textContent = text; if (role) made.setAttribute('role', role); return made; };

    const back = slot('a', 'task-back-link', 'task-back-link');
    back.href = '#/projects'; back.textContent = '← ' + t('task.return_tasks');
    const head = element('div', '', 'task-head'), titles = element('div', '', 'task-head-main');
    titles.append(part('div', 'task-ident'), slot('h1', 'task-title', 'task-detail-title'), part('div', 'task-badges'));
    head.append(titles, part('div', 'task-actions', 'task-head-actions'));

    const heading = say(slot('h2', 'timeline-heading', 'sr-only'), t('task.tab_process'));
    const mainline = part('section', 'task-mainline-bar'); mainline.hidden = true; mainline.dataset.testid = 'task-delivery-mainline'; mainline.setAttribute('aria-label', t('task.mainline'));
    const folds = part('div', 'task-fold-buttons');
    for (const [id, text] of [['task-expand-all', t('task.expand_all')], ['task-collapse-all', t('task.collapse_all')]]) { const fold = say(slot('button', id, 'btn-text'), text); fold.type = 'button'; folds.append(fold); }
    const tools = element('div', '', 'task-line-tools'); tools.append(part('div', 'task-log-controls'), folds);
    const command = part('div', 'timeline-command', 'step step-running'); command.setAttribute('aria-live', 'off'); command.hidden = true;
    const logs = part('ol', 'timeline'); logs.hidden = true;
    const process = part('section', 'task-layout', 'task-pane', heading, mainline, tools, part('div', 'role-runs-list'), logs, command, taskComposer(part, say));
    process.setAttribute('aria-labelledby', 'timeline-heading');

    const changes = part('section', 'task-changes', 'task-pane task-changes', part('div', 'task-result'), part('div', 'task-progress'), part('div', 'task-delivery-summary'), part('div', 'task-browser-evidence'));
    changes.setAttribute('aria-label', t('task.tab_changes')); changes.hidden = true;
    const records = part('section', 'task-records', 'task-pane task-records', say(slot('h2', 'task-records-heading', 'sr-only'), t('task.tab_records')), part('div', 'task-side'));
    records.setAttribute('aria-labelledby', 'task-records-heading'); records.hidden = true;

    const tabs = part('div', 'task-tabs', 'dm-segment-group task-tabs'); tabs.setAttribute('role', 'group'); tabs.setAttribute('aria-label', t('task.tabs'));
    for (const key of TASK_TABS) {
      const tab = button(t('task.tab_' + (key || 'process')), () => showTaskTab(key, true), 'quiet dm-segment-btn');
      tab.dataset.taskTab = key; tabs.append(tab);
    }
    const main = element('div', '', 'task-main'), columns = part('div', 'task-columns');
    main.append(tabs, process, changes, records);
    const aside = part('aside', 'task-aside', 'task-aside', part('div', 'task-goal-box'), part('div', 'task-external-bar'), part('div', 'task-flow-bar'));
    aside.setAttribute('aria-label', t('task.about'));
    columns.append(main, aside);
    node.append(back, head, say(slot('p', 'task-error', 'view-error'), '', 'alert'), columns);
    bindTaskDetailControls(node);
  }
  if (host && node.parentElement !== host) {
    host.replaceChildren(node);
    host.hidden = false;
  }
  return node;
}
// The only place to tell a running task something. It stays in reach at the foot of the time line.
function taskComposer(part, say) {
  const box = part('section', 'task-guidance'), card = element('div', '', 'task-guidance-card'), form = slot('form', 'task-guidance-form', 'task-guidance-form'), input = slot('textarea', 'task-guidance-input', 'task-guidance-input'), send = say(slot('button', 'task-guidance-submit', ''), t('task.composer_send'));
  box.hidden = true; box.setAttribute('aria-label', t('task.composer'));
  Object.assign(input, { name: 'instruction', rows: 1, placeholder: t('task.composer_placeholder') });
  input.setAttribute('maxlength', '16000'); input.setAttribute('aria-label', t('task.composer')); input.setAttribute('aria-describedby', 'task-guidance-hint');
  send.type = 'submit';
  const status = say(slot('p', 'task-guidance-status', 'task-guidance-status'), '', 'status'); status.setAttribute('aria-live', 'polite');
  form.append(input, send);
  card.append(form, say(slot('p', 'task-guidance-hint', 'task-guidance-hint muted'), t('task.composer_hint')), status);
  box.append(card);
  return box;
}

const taskView = {
  get open() { return Boolean(typeof openTaskId !== 'undefined' && openTaskId); },
  showModal() { ensureTaskDetailView(); },
  close() { if (typeof closeTaskDetail === 'function') closeTaskDetail(); }
};

