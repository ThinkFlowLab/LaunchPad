// 任务: a project's work, one row per thing, in five tabs by whose turn it is. A thing is an Issue with the PRs and tasks
// that belong to it, a PR without an Issue, or a task of its own. The server decides the tab and counts
// (src/board/work-items.ts); the sidebar number, the tab number and the rows all come from there.
// For all projects the page (`#/tasks`) has no tab for what waits for a person: 待处理 (inbox.js) is that list.
const WORK_TABS = [
  ['', 'needs_human', 'work.tab_mine'],
  ['running', 'bot_working', 'work.tab_running'],
  ['checks', 'waiting_ci_or_queue', 'work.tab_checks'],
  ['done', 'done', 'work.tab_done'],
  ['all', 'all', 'work.tab_all'],
];
const workRoute = item => WORK_TABS.find(([key]) => key === (item || '')) || null;
const WORK_PAGE = 20, WORK_POLL_MS = 5000, WORK_MAX_AGE_MS = 20_000;
// The list of all projects is a larger read, and with everything that is finished a much larger one, so it is repeated
// less often. An open row still follows its running task.
const WORK_ALL_MAX_AGE_MS = 30_000, WORK_HISTORY_MAX_AGE_MS = 120_000;
/** The address of a tab: a path below the project, a parameter for all projects, where the path names a task. */
function workAddress(id, key, query = new URLSearchParams()) {
  const params = new URLSearchParams(id || !key || key === 'running' ? [] : [['tab', key]]);
  for (const [name, value] of query) params.append(name, value);
  return (id ? `#/projects/${id}/tasks${key ? '/' + key : ''}` : '#/tasks') + (params.size ? '?' + params : '');
}

// The filters of the list, in the address. 全部 can also list every run of every task (`each=1`), with filters of its own.
const WORK_CHOICES = { type: ['issue', 'pr', 'task'], origin: ['bot', 'human', 'no_pr'], sort: ['updated', 'waiting', 'number'] };
const WORK_FLAGS = ['mine', 'gate_failed', 'conflicted', 'high_risk', 'in_queue'];
const WORK_RUN_GROUPS = ['all', 'active', 'queued', 'attention', 'completed', 'history'];
const WORK_RUN_STATUSES = ['succeeded', 'completed', 'pr_opened', 'failed', 'cancelled', 'superseded'];
function workQuery(params, tabKey) {
  const query = new URLSearchParams(), keep = (name, ok) => { const value = params.get(name); if (value && ok(value)) query.set(name, value); };
  keep('q', () => true);
  if (tabKey === 'all' && params.get('each') === '1') {
    query.set('each', '1');
    keep('group', value => value !== 'all' && WORK_RUN_GROUPS.includes(value));
    if (query.get('group') === 'history') {
      keep('role', value => /^[a-z][a-z0-9_-]{0,31}$/.test(value));
      keep('status', value => WORK_RUN_STATUSES.includes(value));
      keep('days', value => ['7', 'all'].includes(value));
    } else keep('trigger', value => value === 'scheduled');
  } else {
    for (const [name, values] of Object.entries(WORK_CHOICES)) keep(name, value => values.includes(value));
    for (const name of WORK_FLAGS) keep(name, value => value === '1');
  }
  keep('offset', value => /^[1-9]\d{0,4}$/.test(value));
  return query;
}

// What the server says a row waits for is Chinese; these are the fixed phrases in English.
const workWaitsEn = {
  等你决定: 'Your decision', 等你决定是否继续: 'Paused, continue?', 等你补充信息: 'Needs information', 等你启动开发: 'Ready to develop', 等你处理任务故障: 'Task stopped',
  等你处理合并队列卡点: 'Left the merge queue', 等你或作者解决冲突: 'Conflicts to resolve', 等你查看失败检查或修复: 'Checks failed', 等你修改并回应评审: 'Changes requested',
  等你检视并人工合入: 'Review and merge', 等你检视与批准: 'Your review', 等你合入: 'Ready to merge', 等你补充关单关键词: 'Add a closing keyword', 等你确认并关闭: 'Confirm and close', '等你确认并关闭 Issue': 'Confirm and close',
  等你确认后续处理: 'Decide what is next', 待继续后续阶段开发: 'Next stage to develop', 正在修改: 'Revising', 正在检视: 'Reviewing', 正在开发: 'Developing', 正在评估: 'Assessing',
  '等 CI 运行完成': 'Checks running', 等必需检查上报: 'Waiting for checks', '草稿中（等作者转正）': 'Draft', 等审批门禁评估: 'Approval check running', 等待触发检视: 'Waiting for review',
  等待启动开发: 'Waiting to start', 等待启动评估: 'Waiting to start', 已完成: 'Done', 已结束: 'Closed', 已归档: 'Archived', 已合入: 'Merged', 已关闭: 'Closed', 无需等待: 'Done',
  正在执行: 'Running', 排队中: 'Queued', 等待自动重试: 'Retrying soon', 等待其他任务: 'Waiting for another task', 等待事件: 'Waiting for an event', '等待 PR 更新': 'Waiting for the PR',
  已取消: 'Cancelled', 已被新任务取代: 'Replaced by a newer task', 等你同意启动: 'Your approval to start', 申请启动: 'Request to start',
  等待人工介入: 'Your decision', 需要人工重新规划: 'Needs a new plan', 任务已暂停: 'Paused', 任务执行失败: 'Task failed', 缺少项目配置: 'Project settings missing', 等待项目电脑就绪: 'Project computer not ready',
  等待权限确认: 'Permission needed', 等待发布确认: 'Ready to publish', 待人工批准: 'Your approval', 等待审批门禁评估: 'Approval check running',
  队列准备中: 'Preparing to merge', 队列验证中: 'Merge checks running', 合入执行中: 'Merging',
};
const workText = text => currentLocale() !== 'en' ? text
  : workWaitsEn[text] || text.replace(/^排队第 (\d+) 位$/, 'Queued, no. $1').replace(/^待人工批准（缺 (\d+) 人）$/, 'Approvals missing: $1');

// What the reader opened and typed in a list. It outlives the page, so 返回 from a task finds the same rows
// open and a reply that was not sent is still there. It belongs to one sign-in.
const workViews = new WeakMap();
function workView(id, tabKey) {
  let projects = workViews.get(me);
  if (!projects) workViews.set(me, projects = new Map());
  let view = projects.get(id); // '' for all projects, 'inbox' for 待处理
  if (!view) projects.set(id, view = { tab: '', rows: new Map(), cards: new Map(), reload: async () => {} });
  // Another tab starts with closed rows; replies that were not sent stay.
  if (view.tab !== tabKey) { view.tab = tabKey; view.rows.clear(); }
  return view;
}

/** The project cannot be read any more: say so, and drop what this page showed. */
function projectAccessLost(id, err) {
  if (![401, 403, 404].includes(err?.status)) return false;
  $('project-page').replaceChildren(consoleState('项目访问已变化', '无法继续读取这个项目，请重新加载当前授权。', { tone: 'error', retry: () => start().catch(error) }));
  current = { id, unavailable: err.status === 404 ? 'missing' : err.status === 401 ? 'login' : 'forbidden' };
  repositories = repositories.filter(repo => String(repo.id) !== String(id));
  syncConsoleShell();
  return true;
}

// Five segments for Issue, PR, checks, review and merge. A task of its own has no such stages: one segment with its state.
const workStageTones = { done: 'done', active: 'active', waiting: 'waiting', failed: 'failed', blocked: 'failed' };
// Red is for a task that failed; one that is paused or misses something has the colour of its state elsewhere.
const workStopTone = item => states[item.task?.status]?.[1] === 'danger' ? 'failed' : 'waiting';
function workTrack(item) {
  const own = { needs_human: workStopTone(item), done: 'done' }[item.bucket] || 'active';
  const stages = item.stages.length ? item.stages : [{ state: own }], track = element('span', '', 'work-track');
  for (const stage of stages) track.append(element('span', '', 'work-segment' + (workStageTones[stage.state] ? ' is-' + workStageTones[stage.state] : '')));
  const text = item.stages.map(stage => `${stage.title}：${stage.label}`).join('\n');
  track.title = text; track.setAttribute('role', 'img'); track.setAttribute('aria-label', text || workText(item.headline.waiting_on.label));
  return track;
}
const workRef = item => item.object_type === 'request' ? '' : item.object_type === 'task' ? shortId(item.task.id) : '#' + item.number;
// In a list of several projects the repository name stands before the number. A request is named after its repository already.
const workProjectRef = item => item.object_type === 'request' ? '' : `${item.full_name.split('/').pop()} ${workRef(item)}`;
// An object known only from its events has no title yet; then its number is its name.
const workTitle = item => item.object_type === 'request' ? item.full_name : cardText(item.title) || (item.object_type === 'task' ? item.task.id : `${item.object_type === 'pr' ? 'PR' : 'Issue'} #${item.number}`);
const workFinished = item => item.merged_at || item.closed_at || item.last_activity;
function workTime(item) {
  const done = item.bucket === 'done', since = done ? workFinished(item) : item.waiting_since, cell = element('time', '', 'work-time');
  if (!since) return cell;
  cell.dateTime = since; cell.title = timestamp(since) || ''; cell.dataset.workSince = since; if (done) cell.dataset.workDone = '1';
  refreshWorkTime(cell);
  return cell;
}
// One unit is enough in a list; the exact time is the cell's title.
const workSpan = minutes => minutes < 60 ? t('work.minutes', { count: minutes }) : minutes < 1440 ? t('work.hours', { count: Math.floor(minutes / 60) }) : t('work.days', { count: Math.floor(minutes / 1440) });
function refreshWorkTime(cell) {
  const minutes = Math.floor((Date.now() - Date.parse(cell.dataset.workSince)) / 60_000);
  const span = workSpan(minutes), text = minutes < 1 ? t('work.just_now') : cell.dataset.workDone ? t('work.ago', { time: span }) : span;
  if (cell.textContent !== text) cell.textContent = text;
}

function workIcon(item) {
  const stopped = item.object_type === 'task' && item.attention, own = { task: 'bot', request: 'home' }[item.object_type] || item.object_type;
  const icon = consoleIcon(stopped ? 'alert' : own);
  icon.classList.add('work-icon', 'is-' + (stopped ? workStopTone(item) : item.object_type));
  return icon;
}
/** The marks that make an unfinished row more urgent than its neighbours. */
function workTags(item) {
  if (item.bucket === 'done') return item.high_risk_stale ? [workRiskTag(item)] : [];
  return [...(item.task && ['P0', 'P1'].includes(item.task.priority) ? [badge(item.task.priority, item.task.priority === 'P0' ? 'danger' : 'warning')] : []),
    ...(item.workflows_touched ? [badge(t('work.tag_workflows'), 'danger')] : []), ...(item.high_risk_stale ? [workRiskTag(item)] : [])];
}
function workRiskTag(item) { const mark = highRiskStaleBadge(item); mark.textContent = t('work.tag_high_risk'); return mark; }

function renderWorkRow(item, { open, detail, onToggle, project = false }) {
  // A request to start a repository is decided in 待处理 and has no delivery to unfold: its row leads there.
  const leads = item.object_type === 'request';
  const row = element('article', '', 'work-row' + (open ? ' is-open' : '')), main = element('div', '', 'work-row-main');
  row.dataset.workKey = item.count_key; row.dataset.workBucket = item.bucket; row.dataset.objectType = item.object_type;
  if (item.number != null) row.dataset.objectNumber = String(item.number);
  if (item.task) row.dataset.taskId = item.task.id;

  const thing = element('div', '', 'work-thing');
  const title = element('a', workTitle(item), 'work-title');
  title.href = item.detail_url; title.title = workTitle(item);
  // The title of a request already is the name of its repository.
  const ref = element('span', [...(leads ? [] : project ? [workProjectRef(item)] : item.title ? [workRef(item)] : []), ...item.shared_issues.map(issue => '#' + issue.number)].join(' '), 'work-ref');
  if (project) ref.title = item.full_name;
  thing.append(workIcon(item), title, ref, ...workTags(item));

  const progress = element('div', '', 'work-progress'), label = item.merged && item.bucket === 'done' ? '已合入' : item.headline.waiting_on.label;
  const status = element('span', workText(label), 'work-status'); status.title = cardText(item.headline.now);
  progress.append(workTrack(item), status);

  const toggle = leads ? element('span', '', 'work-toggle is-link') : button('', () => onToggle(item), 'quiet work-toggle');
  toggle.append(consoleIcon('chevronDown'));
  if (leads) toggle.setAttribute('aria-hidden', 'true');
  else {
    toggle.dataset.workToggle = item.count_key;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', t(open ? 'work.collapse' : 'work.expand', { ref: workRef(item), title: cardText(item.title) }).trim());
  }
  main.append(thing, progress, element('span', item.owner?.name || '—', 'work-owner'), workTime(item), toggle);
  // The whole row opens it; a link, a button or selected text keeps its own meaning.
  main.addEventListener('click', event => {
    if (event.target.closest('a, button') || String(getSelection())) return;
    if (leads) location.hash = item.detail_url; else onToggle(item);
  });
  row.append(main);
  if (open) { const body = element('div', '', 'work-detail'); body.append(...detail); row.append(body); }
  return row;
}

const workRowState = (view, key) => { let state = view.rows.get(key); if (!state) view.rows.set(key, state = { open: false, folds: new Map(), detail: null, live: null, error: null }); return state; };
/** What an open row needs beyond the list: its question or stop reason with the delivery, and what the bot does now. Returns the error, if any. */
async function readWorkDetail(item, state, alive) {
  const id = item.repository_id, path = item.object_type === 'task' ? 'task/' + encodeURIComponent(item.task.id) : `${item.object_type}/${item.number}`;
  const [detail, live] = await Promise.allSettled([api(`/api/board/delivery-progress/${id}/${path}`),
    item.working_task_id ? api(`/api/repositories/${id}/workbench?work=all&q=${encodeURIComponent(item.working_task_id)}`) : null]);
  if (!alive()) return null;
  if (detail.status === 'fulfilled') { state.detail = detail.value; state.error = null; } else state.error = detail.reason;
  state.live = live.status === 'fulfilled' ? live.value : null;
  return state.error;
}

/** What the open row shows: the question or the reason it stopped, what the bot is doing now, then the whole delivery. */
function renderWorkDetail(item, state, view, { mainAction = false } = {}) {
  const nodes = [], { detail, live } = state;
  if (state.error) { const line = element('p', t('work.detail_failed', { error: readErrorText(state.error) }), 'view-error'); line.setAttribute('role', 'alert'); nodes.push(line); }
  if (!detail) { if (!state.error) nodes.push(element('p', t('work.detail_loading'), 'muted')); return nodes; }
  const { decisions, blockers, can_write_tasks: writable } = detail.attention;
  for (const decision of decisions) nodes.push(workDecisionCard(decision, writable, view));
  for (const blocker of blockers) nodes.push(renderWorkbenchBlockerRow(blocker, { named: humanTaskTitle(blocker) === workTitle(item) }));

  const running = live?.running?.[0], queued = live?.queued?.[0];
  if (running) {
    const box = element('div', '', 'work-live'), head = element('div', '', 'work-live-head');
    const elapsed = element('span', formatElapsedText(running.started_at), 'muted'); elapsed.dataset.startedAt = running.started_at;
    head.append(element('strong', running.active_role_name), elapsed);
    box.append(head);
    if (running.live_operation) box.append(element('p', cardText(running.live_operation), 'wb-live-op'));
    if (running.steps?.length) box.append(renderWorkbenchStepBar(running.steps));
    nodes.push(box);
  } else if (queued) nodes.push(element('p', t('work.queued_at', { position: queued.position, reason: queued.wait_reason || '' }), 'work-live'));

  if (!decisions.length) {
    const bar = element('div', '', 'work-next'), copy = element('div', '', 'work-next-copy'), actions = element('div', '', 'actions');
    if (!blockers.length && !running) copy.append(element('p', cardText(item.headline.now)));
    if (!blockers.length && item.headline.blocked_on) copy.append(element('p', cardText(item.headline.blocked_on), 'work-blocked'));
    const primary = item.headline.primary_action, toTask = primary?.kind === 'task';
    if (primary && !toTask && primary.href !== item.detail_url) actions.append(renderDeliveryActionLink(primary, 'button-link btn-secondary'));
    if (item.url && primary?.href !== item.url) actions.append(link(item.url, t('work.open_github'), 'button-link btn-secondary'));
    if (item.task && !blockers.some(blocker => blocker.task_id === item.task.id)) actions.append(workTaskButton(item.task.id));
    // Where the thing stands alone, its first step is the button to see first.
    if (mainAction && !blockers.length) actions.querySelector('.btn-secondary')?.classList.replace('btn-secondary', 'btn-primary');
    if (copy.childElementCount || actions.childElementCount) { bar.append(copy, actions); nodes.push(bar); }
  }
  if (detail.item) nodes.push(renderDeliveryChainPanel(detail, item.repository_id, { foldState: state.folds }));
  return nodes;
}
function workTaskButton(taskId) {
  const open = button(t('work.open_task'), () => openTask(taskId).catch(error), 'btn-secondary');
  open.dataset.attentionTask = taskId;
  return open;
}
// One card per question, kept while the list refreshes: a half-written reply must survive the next poll. When the
// question itself changed, the new card takes over what was typed.
function workDecisionCard(decision, writable, view) {
  const signature = JSON.stringify([decision.decision, decision.title, decision.can_respond_directly, writable, currentLocale()]), kept = view.cards.get(decision.id);
  if (kept?.signature === signature) return kept.card;
  const card = renderWorkbenchDecisionCard(decision, { canWriteTasks: writable, onResponded: async () => {
    view.cards.delete(decision.id);
    await view.reload();
  } });
  const typed = kept?.card.querySelector('textarea')?.value, input = card.querySelector('textarea');
  if (typed && input) input.value = typed;
  view.cards.set(decision.id, { signature, card });
  return card;
}

// Puts the rows in order without ever moving the one that has the focus: moving it would drop the focus and, in the
// middle of typing Chinese, the word being composed. A row that left the list stays while a reply is being typed in it.
function placeWorkRows(container, wanted) {
  const held = [...container.children].find(node => node.contains(document.activeElement));
  if (held && !wanted.includes(held)) {
    if (document.activeElement.matches('textarea')) wanted.splice([...container.children].indexOf(held), 0, held);
  }
  for (const node of [...container.children]) if (!wanted.includes(node)) node.remove();
  if (wanted.every((node, index) => container.children[index] === node)) return;
  const at = held ? wanted.indexOf(held) : -1;
  if (at >= 0) for (const node of wanted.slice(0, at)) container.insertBefore(node, held);
  container.append(...wanted.slice(at + 1));
}

/** Which rows of how many are shown, with links to the pages before and after. */
function drawWorkPaging(paging, { from, count, total, size, href }) {
  const nodes = [], turn = (name, offset) => { const go = element('a', t('work.' + name), 'button-link btn-secondary'); go.href = href(offset); go.dataset.workPage = name; return go; };
  if (total > count || from) {
    nodes.push(element('span', t('work.range', { from: count ? from + 1 : 0, to: from + count, total }), 'muted'));
    if (from) nodes.push(turn('previous', from > size ? String(from - size) : ''));
    if (from + count < total) nodes.push(turn('next', String(from + size)));
  }
  const key = nodes.map(node => node.href || node.textContent).join(' ');
  if (paging.dataset.key !== key) {
    const held = paging.contains(document.activeElement) ? document.activeElement.dataset.workPage : null;
    paging.dataset.key = key; paging.replaceChildren(...nodes);
    if (held) nodes.find(node => node.dataset.workPage === held)?.focus({ preventScroll: true });
  }
  paging.hidden = !nodes.length;
}

/** A row of choices with the number of rows each would leave. */
function workSegment(label, name, choices, onPick) {
  const group = element('div', '', 'dm-segment-group'), field = element('div', '', 'work-filter-field');
  group.setAttribute('role', 'group'); group.setAttribute('aria-label', label);
  for (const [value, text, count] of choices) {
    const pick = button('', () => onPick(value), 'quiet dm-segment-btn');
    pick.dataset.workFilter = name; pick.dataset.workValue = value;
    pick.append(element('span', text));
    if (count) { const number = element('strong', ''); number.dataset.workCount = count; pick.append(number); }
    group.append(pick);
  }
  field.append(element('span', label, 'work-filter-label'), group);
  return field;
}

/** What is filtered, above the list: one click takes a filter off again. Each entry is its name, its text and what to do. */
function drawWorkChips(box, filters, clear) {
  const chips = filters.map(([name, text, remove]) => {
    const chip = button(text, remove, 'quiet work-chip');
    chip.dataset.workChip = name; chip.setAttribute('aria-label', t('work.remove_filter', { name: text })); chip.append(element('span', '×'));
    return chip;
  });
  if (chips.length > 1) chips.push(button(t('work.clear_filters'), clear, 'btn-text'));
  box.replaceChildren(...chips); box.hidden = !chips.length;
}

/** The page for one project, or with `null` for every visible one. */
function workSection(target = current) {
  const id = target ? String(target.id) : '', owner = me.id, pages = id ? WORK_TABS : WORK_TABS.slice(1);
  const [tabKey, bucket] = id ? workRoute(target.item) : pages.find(([key]) => key === projectQueryParams().get('tab')) || pages[0], view = workView(id, tabKey);
  const query = workQuery(projectQueryParams(), tabKey), perRun = query.get('each') === '1', maxAge = id ? WORK_MAX_AGE_MS : ['done', 'all'].includes(bucket) && !perRun ? WORK_HISTORY_MAX_AGE_MS : WORK_ALL_MAX_AGE_MS;
  // Every run since the start is one project's record; the server has no such list for all of them.
  if (!id && query.get('group') === 'history') query.delete('group');
  let address = location.hash, list = null, listAt = 0, askedAt = 0, listRead = 0, shown = '', revision = null, status = null, pending = false;
  const root = element('section', '', 'work-page');
  root.dataset.testid = 'project-tasks';
  const alive = () => root.isConnected && me?.id === owner && (id ? current === target && target.section === 'tasks' : tab === 'tasks') && location.hash === address;
  const lost = err => !!id && alive() && projectAccessLost(id, err);
  // An address of this page. Every change but a page turn starts again from the first page.
  const href = (changes = {}, key = tabKey) => {
    const next = new URLSearchParams(key === tabKey ? query : [...query].filter(([name]) => !['each', 'group', 'role', 'status', 'days', 'trigger'].includes(name)));
    next.delete('offset');
    for (const [name, value] of Object.entries(changes)) if (value && value !== 'all' || value === 'all' && name === 'days') next.set(name, value); else next.delete(name);
    return workAddress(id, key, next);
  };

  const head = id ? projectHeader('tasks') : pageHead(t('nav.project_tasks')), tools = element('div', '', 'work-tools');
  const search = element('label', '', 'work-search'), searchInput = element('input', '');
  searchInput.type = 'search'; searchInput.maxLength = 200; searchInput.value = query.get('q') || ''; searchInput.placeholder = t('work.search'); searchInput.setAttribute('aria-label', t('work.search'));
  search.append(consoleIcon('search'), searchInput);
  const create = element('a', t('work.new_task'), 'button-link btn-primary'); create.href = consolePageAddress('new-task', id || null); create.dataset.testid = 'work-new-task';
  // In the list of all projects it is there when at least one of them lets the reader create tasks.
  create.hidden = id ? target.canWriteTasks === false : repositories.length > 0 && repositories.every(row => row.can_write_tasks === false);
  const filter = element('div', '', 'work-filter'), filterMenu = consolePopover({ text: t('work.filter'), className: 'work-filter-menu' }, filter);
  tools.append(search, ...(perRun ? [] : [filterMenu]), create);
  if (id) {
    const more = element('nav', '', 'console-menu'); more.setAttribute('aria-label', t('work.more'));
    more.append(Object.assign(element('a', t('nav.project_health')), { href: `#/projects/${id}/health` }), link(`https://github.com/${target.repository.full_name}`, t('work.github')));
    tools.append(consolePopover({ icon: 'moreHorizontal', label: t('work.more'), className: 'work-more' }, more));
  }
  head.append(tools);

  const notices = element('div', '', 'work-notices'); notices.hidden = true;
  const tabs = projectSubTabs(t('nav.project_tasks'), pages.map(([key, name, caption]) => ({ key, label: t(caption), href: href({}, key), testId: 'work-tab-' + (key || 'mine'), count: key === 'all' ? undefined : null })), tabKey);
  const active = element('div', '', 'work-active'), info = element('div', '', 'work-info'), failure = element('p', '', 'view-error'), rows = element('div', '', 'work-rows'), paging = element('nav', '', 'work-paging');
  failure.hidden = true; failure.setAttribute('role', 'alert'); paging.setAttribute('aria-label', t('work.paging'));
  const table = element('div', '', 'work-table' + (perRun ? ' is-runs' : '')), columns = element('div', '', 'work-columns');
  columns.setAttribute('aria-hidden', 'true');
  columns.append(...(perRun ? ['work.run', 'work.run_status', 'work.run_flow', 'work.run_updated'] : ['work.col_task', 'work.col_progress', 'work.col_owner', bucket === 'done' ? 'work.col_finished' : bucket === 'all' || bucket === 'bot_working' ? 'work.col_time' : 'work.col_waiting']).map(key => element('span', t(key))));
  rows.append(consoleState(t('work.loading'), '', { tone: 'loading' }));
  table.append(columns, rows);
  root.append(head, notices, tabs, active, info, failure, table, paging);

  function apply(changes) {
    const next = href(changes);
    query.delete('offset');
    for (const [name, value] of Object.entries(changes)) if (value && value !== 'all' || value === 'all' && name === 'days') query.set(name, value); else query.delete(name);
    replaceConsoleAddress(next); address = location.hash;
    for (const [key] of pages) tabs.querySelector(`[data-testid="work-tab-${key || 'mine'}"]`).href = href({}, key);
    runs?.address(); shown = ''; drawFilters(); void loadList();
  }
  let searchTimer = null;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { const q = searchInput.value.trim(); if (alive() && q !== (query.get('q') || '')) apply({ q }); }, 200);
  });

  // Filters: chosen in the panel, and what is chosen stays visible above the list, where one click takes it off again.
  const names = {
    type: { all: t('work.type_all'), issue: 'Issue', pr: 'PR', task: t('work.type_task') },
    origin: { all: t('work.origin_all'), bot: t('work.origin_bot'), human: t('work.origin_human'), no_pr: t('work.origin_none') },
    sort: { all: t('work.sort_priority'), waiting: t('work.sort_waiting'), updated: t('work.sort_updated'), number: t('work.sort_number') },
  };
  const counts = { type: { all: 'type_all', issue: 'type_issue', pr: 'type_pr', task: 'type_task' }, origin: { all: 'origin_all', bot: 'origin_bot', human: 'origin_human', no_pr: 'origin_no_pr' }, gate_failed: 'gate_failed', conflicted: 'conflicted', high_risk: 'high_risk_stale', in_queue: 'in_queue' };
  if (!perRun) {
    for (const name of ['type', 'origin']) filter.append(workSegment(t('work.filter_' + name), name, Object.entries(names[name]).map(([value, text]) => [value, text, counts[name][value]]), value => apply({ [name]: value })));
    const only = element('div', '', 'work-filter-field'), flags = element('div', '', 'work-filter-flags');
    for (const name of WORK_FLAGS) {
      const flag = button('', () => apply({ [name]: query.has(name) ? '' : '1' }), 'quiet workbench-filter-pill');
      flag.dataset.workFilter = name; flag.append(element('span', t('work.flag_' + name)));
      if (counts[name]) { const number = element('strong', ''); number.dataset.workCount = counts[name]; flag.append(number); }
      flags.append(flag);
    }
    only.append(element('span', t('work.filter_only'), 'work-filter-label'), flags);
    filter.append(only, workSegment(t('work.filter_sort'), 'sort', Object.entries(names.sort), value => apply({ sort: value })));
  }
  function drawFilters() {
    for (const pick of filter.querySelectorAll('[data-work-filter]')) {
      const { workFilter: name, workValue: value } = pick.dataset;
      pick.setAttribute('aria-pressed', String(value === undefined ? query.has(name) : (query.get(name) || 'all') === value));
    }
    drawWorkChips(active, perRun ? [] : [...Object.keys(names), ...WORK_FLAGS].filter(name => query.has(name))
      .map(name => [name, names[name] ? names[name][query.get(name)] : t('work.flag_' + name), () => apply({ [name]: '' })]), clearFilters);
  }
  function clearFilters() {
    searchInput.value = '';
    apply(Object.fromEntries([...query.keys()].filter(name => name !== 'each').map(name => [name, ''])));
  }

  function drawNotices() {
    if (!id) return;
    const lines = [], drawn = [], add = (text, href, action, tone = 'warning') => {
      const line = element('div', '', 'work-notice is-' + tone); line.append(consoleIcon('alert'), element('span', text));
      if (href) { const go = !href.startsWith('#') ? link(href, action) : Object.assign(element('a', action), { href }); line.append(go); }
      lines.push(line); drawn.push(text, href);
    };
    if (target.policy?.enabled === false) add(t('work.notice_disabled'), target.canConfigure ? `#/projects/${id}/basic` : '', t('nav.project_settings'));
    if (target.installed?.installed === false) add(t('work.notice_removed'), '', '', 'danger');
    const ci = status?.delivery_guardrails?.main_ci;
    if (ci?.status === 'broken') {
      const board = deliveryEntryTarget(id, status.public_board_url, { tab: 'ci' });
      add(t('work.notice_branch', { branch: status.delivery_guardrails.default_branch || 'main', time: workSpan(Math.round(ci.red_duration_hours * 60)) }),
        board.external ? board.href : `https://github.com/${target.repository.full_name}/actions`, t('work.notice_branch_action'), 'danger');
    }
    if (bucket === 'waiting_ci_or_queue' && list?.required_checks_configured === false) add(t('work.notice_checks'), `#/projects/${id}/basic?focus=required-checks`, t('work.notice_checks_action'));
    const key = drawn.join('\n');
    if (notices.dataset.key !== key) { notices.dataset.key = key; notices.replaceChildren(...lines); }
    notices.hidden = !lines.length;
  }
  if (id) target.drawWorkNotices = () => { if (alive()) drawNotices(); };

  function drawStatus() {
    create.hidden = status.can_write_tasks === false;
    if (bucket === 'bot_working') info.textContent = t('work.capacity', { running: status.running, queued: status.queued, slots: status.slots });
    drawNotices();
  }

  const rowState = key => workRowState(view, key);
  function drawRows() {
    const old = new Map([...rows.children].map(node => [node.dataset.workKey, node])), typing = document.activeElement?.matches?.('textarea') ? document.activeElement.closest('.work-row') : null;
    const wanted = list.items.map(item => {
      const state = rowState(item.count_key), node = old.get(item.count_key);
      const signature = JSON.stringify([item, state.open, state.open && [state.detail, state.live, state.error && readErrorText(state.error)], currentLocale()]);
      // A row somebody is typing in waits with its update until the focus leaves it.
      if (node && (node.signature === signature || node === typing)) return node;
      if (node && state.open) snapshotDeliveryFoldState(node, state.folds);
      const next = renderWorkRow(item, { open: state.open, detail: state.open ? renderWorkDetail(item, state, view) : [], onToggle: toggle, project: !id });
      next.signature = signature;
      return next;
    });
    if (wanted.length) {
      const focus = captureWorkFocus(rows);
      placeWorkRows(rows, wanted);
      restoreWorkFocus(rows, focus);
      refreshWorkbenchTimes(rows); rows.querySelectorAll('[data-work-since]').forEach(refreshWorkTime);
    } else if (!typing) rows.replaceChildren(emptyState());
  }
  function emptyState() {
    if (query.has('offset')) { const box = consoleState(t('work.empty_page'), ''); box.append(Object.assign(element('a', t('work.first_page'), 'button-link btn-secondary'), { href: href() })); return box; }
    const filtered = [...query.keys()].some(name => name !== 'each');
    if (!filtered) return consoleState(t(perRun ? 'work.empty_all' : 'work.empty_' + bucket), '');
    const box = consoleState(t('work.empty_filtered'), ''); box.append(button(t('work.clear_filters'), clearFilters, 'btn-secondary'));
    return box;
  }
  const drawPaging = (from, count, total) => drawWorkPaging(paging, { from, count, total, size: WORK_PAGE, href: offset => href({ offset }) });

  async function loadDetail(item) {
    const state = rowState(item.count_key), failed = await readWorkDetail(item, state, alive);
    if (alive() && !(failed && lost(failed)) && state.open) drawRows();
  }
  function toggle(item) {
    const state = rowState(item.count_key);
    state.open = !state.open;
    if (!state.open) { state.folds.clear(); state.detail = null; state.live = null; }
    drawRows();
    rows.querySelector(`[data-work-toggle="${CSS.escape(item.count_key)}"]`)?.focus({ preventScroll: true });
    if (state.open) void loadDetail(item);
  }

  async function loadList() {
    const read = ++listRead, offset = Number(query.get('offset') || 0); askedAt = Date.now();
    try {
      const params = new URLSearchParams({ bucket, limit: String(WORK_PAGE), offset: String(offset) }), one = id ? { repository_id: id } : {};
      if (id) params.set('repository_id', id);
      if (bucket === 'all') params.set('include_done', '1');
      for (const [name, value] of query) if (name !== 'offset' && name !== 'each') params.set(name === 'type' ? 'object_type' : name, value);
      // The list of runs pages by itself; the tab numbers still come from the one list of work.
      const [work, runs] = perRun
        ? await Promise.all([api('/api/board/delivery-progress?' + new URLSearchParams({ ...one, limit: '1' })), readWorkRuns(id, query, offset)])
        : [await api('/api/board/delivery-progress?' + params), null];
      if (!alive() || read !== listRead) return;
      list = work; listAt = Date.now(); failure.hidden = true;
      for (const [key, name] of pages) { const count = tabs.querySelector(`[data-tab-count="${key}"]`); if (count) count.textContent = String(work.totals[name] ?? ''); }
      syncWorkCount(id, work.totals.needs_human);
      if (runs) drawRuns(runs, offset);
      else {
        for (const number of filter.querySelectorAll('[data-work-count]')) number.textContent = String(work.counts[number.dataset.workCount] ?? 0);
        const signature = JSON.stringify(work.items), same = shown === signature;
        shown = signature; drawRows(); drawPaging(offset, work.items.length, work.total);
        for (const item of work.items) { const state = rowState(item.count_key); if (state.open && (!same || !state.detail || item.working_task_id)) void loadDetail(item); }
      }
      drawNotices();
      tryRestoreTaskReturn({ settle: true });
    } catch (err) {
      if (!alive() || read !== listRead || lost(err)) return;
      if (!list) rows.replaceChildren(consoleState(t('work.load_failed'), readErrorText(err), { tone: 'error', retry: () => void loadList() }));
      else { failure.textContent = t('work.stale', { error: readErrorText(err), time: timestamp(new Date(listAt).toISOString()) }); failure.hidden = false; }
    }
  }
  view.reload = () => loadList();

  const runs = perRun ? workRunFilters(id, query, href, apply) : null;
  if (runs) info.append(runs.node);
  if (tabKey === 'all') {
    const mode = element('div', '', 'dm-segment-group work-mode'); mode.setAttribute('role', 'group'); mode.setAttribute('aria-label', t('work.mode'));
    for (const [each, text] of [['', t('work.mode_things')], ['1', t('work.mode_runs')]]) {
      const pick = element('a', text, 'dm-segment-btn'); pick.href = workAddress(id, 'all', new URLSearchParams(each ? { each } : {})); pick.dataset.workMode = each ? 'runs' : 'things';
      if (!!each === perRun) pick.setAttribute('aria-current', 'true');
      mode.append(pick);
    }
    info.prepend(mode);
  }
  function drawRuns(data, offset) {
    const total = runs.draw(data), signature = JSON.stringify(data.tasks);
    if (shown !== signature || !data.tasks.length) { shown = signature; const focus = captureWorkFocus(rows); rows.replaceChildren(...(data.tasks.length ? data.tasks.map(task => renderWorkbenchTaskRow(task, { project: !id })) : [emptyState()])); restoreWorkFocus(rows, focus); }
    else refreshWorkbenchTimes(rows);
    drawPaging(offset, data.tasks.length, total);
  }

  async function refresh() {
    if (pending || !alive()) return;
    pending = true;
    const follow = () => list?.items.filter(item => item.working_task_id && rowState(item.count_key).open) || [];
    try {
      if (!id) {
        if (Date.now() - askedAt > maxAge) await loadList();
        else { await Promise.all(perRun ? [] : follow().map(loadDetail)); refreshWorkbenchTimes(rows); rows.querySelectorAll('[data-work-since]').forEach(refreshWorkTime); }
        return;
      }
      const next = await api(`/api/repositories/${id}/workbench/status`);
      if (!alive()) return;
      const changed = revision !== null && next.revision !== revision;
      revision = next.revision; status = next; drawStatus();
      if (changed || follow().length || Date.now() - listAt > maxAge) await loadList();
      else { refreshWorkbenchTimes(rows); rows.querySelectorAll('[data-work-since]').forEach(refreshWorkTime); }
    } catch (err) { if (!lost(err) && alive() && list) { failure.textContent = t('work.stale', { error: readErrorText(err), time: timestamp(new Date(listAt).toISOString()) }); failure.hidden = false; } }
    finally { pending = false; }
  }
  const poll = async () => { if (!alive()) return; if (!document.hidden) await refresh(); if (alive()) setTimeout(poll, WORK_POLL_MS); };
  drawFilters(); drawNotices();
  queueMicrotask(() => { void loadList(); if (id) void poll(); else setTimeout(poll, WORK_POLL_MS); });
  return [root];
}

// A redrawn row is a new node: put the focus back on the same control of the same row.
function captureWorkFocus(rows) {
  const focused = document.activeElement;
  if (!rows.contains(focused) || focused.matches('textarea')) return null;
  const row = focused.closest('.work-row');
  return { node: focused, key: row?.dataset.workKey, toggle: 'workToggle' in focused.dataset, task: focused.dataset.attentionTask, delivery: captureDeliveryFocus(rows) };
}
function restoreWorkFocus(rows, focus) {
  if (!focus || focus.node.isConnected) return;
  const row = focus.key ? rows.querySelector(`[data-work-key="${CSS.escape(focus.key)}"]`) : rows;
  const again = focus.toggle ? row?.querySelector('.work-toggle') : focus.task ? row?.querySelector(`[data-attention-task="${CSS.escape(focus.task)}"]`) : null;
  if (again) again.focus({ preventScroll: true });
  else if (focus.delivery && row) restoreDeliveryFocus(row, focus.delivery);
}

// 「每次执行一行」: every task as it ran, with the roles it went through. It counts runs of work, not things, so its
// numbers are its own and appear nowhere else.
async function readWorkRuns(id, query, offset) {
  const group = query.get('group') || 'all', params = new URLSearchParams({ ...(id ? { repository_id: id } : {}), summary: '1', flow: '1', group, limit: String(WORK_PAGE), offset: String(offset) });
  for (const name of ['q', 'role', 'status', 'trigger']) if (query.has(name)) params.set(name, query.get(name));
  if (group === 'history' && query.get('days') !== 'all') params.set('from', new Date(Date.now() - (query.get('days') === '7' ? 7 : 30) * 86_400_000).toISOString());
  if (group !== 'history' && !query.has('trigger')) params.set('scheduled_count', '1');
  return api('/api/tasks?' + params);
}
function workRunFilters(id, query, href, apply) {
  const node = element('div', '', 'work-run-filters'), group = query.get('group') || 'all', groups = element('nav', '', 'work-run-groups'), numbers = new Map();
  groups.setAttribute('aria-label', t('work.run_groups'));
  for (const key of WORK_RUN_GROUPS.filter(key => id || key !== 'history')) {
    const pick = element('a', '', 'workbench-filter-pill'), number = element('strong', '');
    pick.dataset.taskGroup = key;
    if (key === group) pick.setAttribute('aria-current', 'page');
    pick.append(element('span', t('work.run_' + key)), number); numbers.set(key, number); groups.append(pick);
  }
  node.append(groups);
  // A search changes the address without a new page: the links follow it.
  const address = () => { for (const pick of groups.querySelectorAll('a')) { const key = pick.dataset.taskGroup; pick.href = href({ group: key, role: '', status: '', days: '', ...(key === 'history' ? { trigger: '' } : {}) }); } };
  address();
  let scheduled = null;
  if (group !== 'history') {
    const flag = button('', () => { location.hash = href({ trigger: query.has('trigger') ? '' : 'scheduled' }); }, 'quiet workbench-filter-pill');
    scheduled = element('strong', ''); flag.append(element('span', t('work.run_scheduled')), scheduled);
    flag.dataset.workFilter = 'trigger'; flag.setAttribute('aria-pressed', String(query.has('trigger')));
    groups.append(flag);
  } else {
    const select = (name, label, options, value) => {
      const box = document.createElement('select'); box.name = name; box.setAttribute('aria-label', label);
      for (const [key, text] of options) box.add(new Option(text, key, false, key === value));
      box.addEventListener('change', () => apply({ [name]: box.value })); node.append(box); return box;
    };
    select('days', t('work.run_days'), [['', t('work.run_days_30')], ['7', t('work.run_days_7')], ['all', t('work.run_days_all')]], query.get('days') || '');
    const role = select('role', t('work.run_role'), [['', t('work.run_role_all')], ...(query.has('role') ? [[query.get('role'), query.get('role')]] : [])], query.get('role') || '');
    select('status', t('work.run_state'), [['', t('work.run_state_all')], ...WORK_RUN_STATUSES.map(key => [key, stateText(key)])], query.get('status') || '');
    api(`/api/repositories/${id}/role-board`).then(board => {
      const value = role.value; role.replaceChildren(new Option(t('work.run_role_all'), ''), ...board.roles.map(row => new Option(row.name || row.role, row.role)));
      if (value && ![...role.options].some(option => option.value === value)) role.add(new Option(value, value));
      role.value = value;
    }).catch(() => {});
  }
  return { node, address, draw(data) {
    // The list's own total is under `all` for the history, whose other numbers this answer does not have.
    const total = group === 'completed' ? data.completed_count ?? 0 : group === 'history' ? data.summary.all : data.summary[group];
    for (const [key, number] of numbers) number.textContent = key === group ? String(total ?? 0) : group === 'history' || key === 'history' ? '' : String((key === 'completed' ? data.completed_count : data.summary[key]) ?? 0);
    if (scheduled) scheduled.textContent = String((query.has('trigger') ? total : data.scheduled_count) ?? '');
    return total ?? 0;
  } };
}
