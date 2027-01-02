// 项目: one line per project with what decides where to go next. 等我处理 is the number of the sidebar and of 待处理
// (src/board/work-items.ts). What is normal is not marked. A gap of a GitHub App is said once above the list: one change
// there mends it for every repository. The list is drawn first; the numbers that take longer fill their columns later.
const PROJECT_PAGE = 50, PROJECT_POLL_MS = 5000, PROJECT_WAITING_MS = 30_000, PROJECT_HEALTH_MS = 300_000;
const PROJECT_CHOICES = { role: ['admin', 'member', 'reader'], health: ['breached', 'attention', 'healthy'], sort: ['waiting', 'health'] };
const PROJECT_COLUMNS = ['project', 'waiting', 'running', 'branch', 'ceiling', 'health'];
const PROJECT_HEALTH_RANK = { breached: 0, attention: 1, healthy: 2 };
function projectsQuery() {
  const params = projectQueryParams(), query = new URLSearchParams(), keep = (name, ok) => { const value = params.get(name); if (value && ok(value)) query.set(name, value); };
  keep('q', () => true);
  keep('owner', value => /^[\w-]{1,64}$/.test(value));
  if (me.role === 'super_admin') { keep('account', value => /^[\w-]{1,64}$/.test(value)); keep('hidden', value => value === '1'); }
  for (const [name, values] of Object.entries(PROJECT_CHOICES)) if (name !== 'role' || me.role !== 'super_admin') keep(name, value => values.includes(value));
  keep('offset', value => /^[1-9]\d{0,4}$/.test(value));
  // A hidden repository has no health.
  if (query.has('hidden')) query.delete('health');
  return query;
}

// Everything the page read and what the reader opened. It outlives the page, so coming back shows the list at once and
// then reads it again. It belongs to one account: an answer that arrives after another one signed in is dropped.
let projectList = null;
function projectListView() {
  const account = me ? `${me.id ?? me.username ?? ''}:${me.role}` : '';
  if (projectList?.account !== account) projectList = { account, rows: null, hidden: null, unread: null, syncs: [], pending: [], pendingError: null,
    waiting: null, waitingAt: 0, waitingReadAt: 0, waitingFailed: '', gates: new Map(),
    health: null, healthAt: 0, healthReadAt: 0, healthFailed: '', healthRead: null, healthAgain: false, months: new Map(),
    checks: { integrations: { running: false, failed: '' }, permissions: { running: false, failed: '' } },
    activity: { delay: 0, nextAt: 0, stopped: false, failed: '' }, open: new Set(), folded: new Set(), draw: () => {} };
  return projectList;
}
function forgetProjectList() { projectList = null; }

// Both checks ask GitHub again behind the list. A failure keeps the last reading and is said above the list with the time
// of that reading and a button that asks once more; nothing repeats by itself (#43, #869).
const PROJECT_CHECKS = {
  integrations: { path: '/api/integrations/check', answer: 'integrations', take: (view, rows) => { for (const row of rows) view.gates.set(String(row.repository_id), row); },
    readings: view => [...view.gates.values()].map(row => row.checked_at) },
  permissions: { path: '/api/installations/permissions/check', answer: 'repositories', take: (view, rows) => {
    const fresh = new Map(rows.map(row => [String(row.id), row]));
    for (const row of view.rows || []) Object.assign(row, fresh.get(String(row.id)));
    // The sidebar and the head of a project show gaps from the same rows.
    if (typeof updateConsoleGaps === 'function') updateConsoleGaps(rows);
  }, readings: view => (view.rows || []).map(row => row.permissions_checked_at) },
};
async function checkProjects(view, name) {
  const check = PROJECT_CHECKS[name], state = view.checks[name];
  if (state.running) return;
  state.running = true;
  try {
    const answer = await api(check.path, 'POST', {});
    if (projectList === view) { check.take(view, answer[check.answer] || []); state.failed = ''; }
  } catch (err) { state.failed = readErrorText(err); }
  state.running = false;
  if (projectList === view) view.draw();
}
/** How many things wait for a person in each project. `…At` is when it was asked for, `…ReadAt` when it last answered. */
async function readProjectWaiting(view) {
  view.waitingAt = Date.now();
  try {
    const data = await api('/api/board/attention');
    if (projectList !== view) return;
    view.waiting = new Map(data.repositories.map(row => [String(row.id), row.total])); view.waitingFailed = ''; view.waitingReadAt = Date.now();
    syncWorkCount('', data.total);
  } catch (err) { view.waitingFailed = readErrorText(err); }
  if (projectList === view) view.draw();
}
/** The figures of every running project. The server works them out project by project, so this is the slowest read and only
 *  one is under way. `healthAt` is 0 when what it will answer is outdated already: another one follows it then. */
function readProjectHealth(view) {
  if (view.healthRead) view.healthAgain ||= !view.healthAt;
  view.healthAt = Date.now();
  return view.healthRead ||= api('/api/pr-metrics/cross-repo-snapshot?window=7d').then(data => {
    view.health = { totals: data.totals, rows: new Map(data.repositories.map(row => [String(row.repository_id), row])) }; view.healthFailed = ''; view.healthReadAt = Date.now();
    for (const id of view.months.keys()) if (view.health.rows.has(id)) void readProjectMonth(view, id); else view.months.delete(id);
  }, err => { view.healthFailed = readErrorText(err); }).then(() => {
    const again = view.healthAgain; view.healthRead = null; view.healthAgain = false;
    if (projectList !== view) return;
    if (again) void readProjectHealth(view);
    view.draw();
  });
}
function retryProjectHealth(view) { view.healthFailed = ''; const asking = readProjectHealth(view); view.draw(); return asking; }
/** The figures of 30 days. Those of an earlier read stay until the new ones are there. */
async function readProjectMonth(view, id) {
  const state = view.months.get(id) || { data: null, failed: '' }; view.months.set(id, state); state.failed = '';
  try { state.data = await api(`/api/repositories/${id}/pr-metrics/overview?window=30d`); state.failed = ''; } catch (err) { state.data = null; state.failed = readErrorText(err); }
  if (projectList === view) view.draw();
}
// The counts of running tasks are asked for every five seconds. 401, 403 and 404 will answer the same way however often
// they are asked, so the poll stops and says so; anything else is asked again after a delay that doubles (#790).
async function readProjectActivity(view, force = false) {
  const state = view.activity;
  if (!force && (state.stopped || Date.now() < state.nextAt)) return;
  try {
    const counts = new Map((await api('/api/repositories')).repositories.map(row => [String(row.id), row]));
    for (const row of view.rows || []) { const count = counts.get(String(row.id)); if (count) Object.assign(row, { running_tasks: count.running_tasks, queued_tasks: count.queued_tasks }); }
    Object.assign(state, { delay: 0, nextAt: 0, stopped: false, failed: '' });
  } catch (err) {
    const { terminal, delay } = pollAfterError(err, state.delay);
    Object.assign(state, { delay, stopped: terminal, nextAt: terminal ? 0 : Date.now() + delay, failed: readErrorText(err) });
  }
  if (projectList === view) view.draw();
}

const projectOwner = row => row.owner_login || /^([^/]+)\//.exec(row.full_name || '')?.[1] || t('projects.owner_fallback', { owner: row.owner_id });
/** The role filter of a reader who sees only some projects; the same three groups as on the server. */
function projectRoleGroup(row) {
  const info = effectiveRoleForRepo(row);
  return !info ? '' : info.canConfigure ? 'admin' : info.canWrite || info.role === 'delegated' ? 'member' : 'reader';
}

/** The gaps of each GitHub App, over all repositories it serves. A reading that is due for a new check is not used. */
function projectAppGaps(rows) {
  const apps = new Map();
  for (const row of rows) {
    const gaps = row.permissions_stale ? [] : (row.access_gaps || []).filter(gap => ['permission', 'event'].includes(gap.kind));
    if (!gaps.length) continue;
    if (!apps.has(row.account_id)) apps.set(row.account_id, { name: row.account_name || projectOwner(row), gaps: new Map(), rows: [], urgent: false });
    const app = apps.get(row.account_id); app.rows.push(row);
    for (const gap of gaps) { app.gaps.set(gap.kind + ':' + gap.name, gap); app.urgent ||= (gap.features || []).some(feature => featureState(row, feature) === 'on'); }
  }
  return [...apps.values()];
}
function projectAppGapText(app) {
  const gaps = [...app.gaps.values()], names = (kind, labels) => gaps.filter(gap => gap.kind === kind).map(gap => labels[gap.name] || gap.name).join(t('projects.list_separator'));
  const features = [...new Set(gaps.flatMap(gap => gap.features || []))].map(featureName).join(t('projects.list_separator')), permissions = names('permission', permissionNames), events = names('event', eventNames);
  return t('projects.app_gap', { app: app.name, count: app.rows.length, what: [permissions && t('projects.app_gap_permissions', { names: permissions }), events && t('projects.app_gap_events', { names: events })].filter(Boolean).join(t('projects.clause_separator')) })
    + (features ? t('projects.app_gap_features', { names: features }) : '');
}

/** What is not normal about a project, beside its name. */
function projectTags(row) {
  const tags = [], add = (key, tone = '') => tags.push(badge(t('projects.tag_' + key), tone));
  if (row.registered === false) add('unstarted', 'info'); else if (!row.enabled) add('disabled', 'warning');
  if (row.installed === false) add('removed', 'danger'); else if (row.installed === null) add('not_installed', 'warning');
  if (row.registered !== false && !row.model_id) add('no_model', 'warning');
  // What is missing for this repository alone: the role of a bot account, or an account that is not a GitHub App.
  const own = row.permissions_stale ? [] : (row.access_gaps || []).filter(gap => ['role', 'account'].includes(gap.kind));
  if (own.length) {
    const mark = button(t('projects.tag_' + own[0].kind), () => openAccessGaps(row), 'status status-warning status-alert');
    mark.title = own.map(gapSummary).join(t('projects.clause_separator')); mark.dataset.part = 'gap'; tags.push(mark);
  }
  return tags;
}

function projectColumn(name, ...nodes) {
  const cell = element('div', '', 'project-column is-' + name); cell.dataset.column = name;
  cell.append(element('span', t('projects.col_' + name), 'project-column-name'), ...nodes); return cell;
}
/** A column that is not known yet, or whose read failed. */
function projectUnknown(failed) {
  const mark = element('span', failed ? t('projects.read_failed') : '…', failed ? 'project-failed' : 'muted');
  if (failed) mark.title = failed; else mark.setAttribute('aria-label', t('projects.reading'));
  return mark;
}
function projectColumnLink(part, href, text, className = '') {
  const go = element('a', text, className); go.href = href; go.dataset.part = part;
  if (!href.startsWith('#')) { go.target = '_blank'; go.rel = 'noopener noreferrer'; }
  return go;
}
// Where the checks of the default branch can be read: the public board of the project, otherwise GitHub.
function projectBranchAddress(row, health) {
  const board = deliveryEntryTarget(row.id, health?.public_board_url, { tab: 'ci' });
  return board.external ? board.href : `https://github.com/${row.full_name}/actions`;
}
function projectBranchText(health, gate) {
  if (health.main_ci_status === 'broken') return t('projects.branch_failed', { time: workSpan(Math.round(health.main_ci_red_hours * 60)) });
  return t(health.main_ci_status === 'unknown' && gate?.gate_state === 'none' ? 'projects.branch_none' : 'projects.branch_' + health.main_ci_status);
}
/** The figures of a project. They cover running projects only, so what was read before one was stopped is not shown any more. */
const projectHealthOf = (view, row) => row.enabled ? view.health?.rows.get(String(row.id)) : undefined;
const projectHealthText = health => health.health_status === 'breached' ? t('projects.health_breached_count', { count: health.breach_count }) : t('projects.health_' + health.health_status);

function projectColumns(row, view) {
  const id = String(row.id), health = projectHealthOf(view, row), waiting = view.waiting?.get(id) || 0, off = () => element('span', '—', 'muted');
  const running = element('span', '', 'project-running');
  running.append(element('span', String(row.running_tasks || 0), row.running_tasks ? '' : 'muted'));
  if (row.queued_tasks) running.append(element('span', t('projects.queued', { count: row.queued_tasks }), 'muted'));
  const busy = row.running_tasks || row.queued_tasks, activity = busy ? projectColumnLink('running', `#/projects/${id}/tasks/running`, '') : running;
  if (busy) activity.append(running);
  // A project started a moment ago is not in the last answer; the read under way brings it.
  const figures = (name, draw) => projectColumn(name, health ? draw() : !row.enabled || view.health && !view.healthRead && !view.healthFailed ? off() : projectUnknown(view.healthFailed));
  return [
    projectColumn('waiting', !view.waiting ? projectUnknown(view.waitingFailed) : waiting ? projectColumnLink('waiting', `#/projects/${id}/tasks`, String(waiting), 'project-count') : element('span', '0', 'muted')),
    projectColumn('running', activity),
    figures('branch', () => projectColumnLink('branch', projectBranchAddress(row, health), projectBranchText(health, view.gates.get(id)),
      health.main_ci_status === 'broken' ? 'status status-danger status-link' : 'project-quiet')),
    projectColumn('ceiling', element('span', t('projects.ceiling_' + projectCeilingOf(row)))),
    figures('health', () => projectColumnLink('health', `#/projects/${id}/health`, projectHealthText(health),
      health.health_status === 'healthy' ? 'project-quiet' : `status status-${health.health_status === 'breached' ? 'danger' : 'warning'} status-link`)),
  ];
}

// The public board of a repository that was not started has no settings page yet: its switch is in the row's menu.
async function switchProjectBoard(row, view) {
  const enabled = !row.board_enabled;
  if (!await confirmBoardVisibility(row, enabled)) return;
  notice('message');
  try {
    const { board } = await api(`/api/installations/${row.id}/board`, 'PATCH', { enabled });
    Object.assign(row, { board_enabled: board.enabled, board_state: board.state, board_url: board.url });
    notice('message', t(board.enabled ? 'projects.board_opened' : 'projects.board_closed', { repo: row.full_name }), 'view-success');
    view.draw();
  } catch (err) { notice('message', t('projects.board_failed', { error: err?.code === 'board_origin_required' ? t('projects.board_origin_hint') : readErrorText(err) }), '', 'alert'); }
}
function projectBoardState(row) {
  return !row.board_enabled ? 'off' : row.board_state === 'origin_required' ? 'origin_required' : row.board_state === 'published' ? 'published' : 'collecting';
}
function projectMenu(row, view) {
  const id = String(row.id), started = row.registered !== false, menu = element('nav', '', 'console-menu'), name = t('projects.menu', { repo: row.full_name });
  const go = (href, text) => { const item = href.startsWith('#') ? Object.assign(element('a', text), { href }) : link(href, text); menu.append(item); return item; };
  menu.setAttribute('aria-label', name);
  if (started) go(`#/projects/${id}/basic`, t('nav.project_settings'));
  const published = normalizePublicBoardUrl(row.board_state === 'published' ? row.board_url : view.health?.rows.get(id)?.public_board_url);
  if (published) go(published, t('projects.board_open')).dataset.board = 'published';
  else if (started && 'board_state' in row) go(`#/projects/${id}/integrations?tab=board`, t('projects.board_' + projectBoardState(row))).dataset.board = projectBoardState(row);
  if (me.role === 'super_admin') {
    if (!started && row.installed) {
      const missing = !row.board_enabled && row.board_origin_configured === false, board = button(t(row.board_enabled ? 'projects.board_close' : 'projects.board_start'), () => switchProjectBoard(row, view), 'quiet');
      board.dataset.board = projectBoardState(row); board.disabled = missing; if (missing) board.title = t('projects.board_origin_hint');
      menu.append(board, button(t('projects.hide'), () => hideInstalled(row, () => start()).catch(error), 'quiet'));
    } else if (!started) menu.append(button(t('projects.remove'), () => deleteProject(row, () => start()).catch(error), 'quiet destructive'));
    const lifecycle = projectLifecycleControl(row, () => start(), { caption: t(row.enabled ? 'projects.disable' : 'projects.enable') });
    if (lifecycle) menu.append(lifecycle);
  }
  if (!menu.childElementCount) return null;
  const box = consolePopover({ icon: 'moreHorizontal', label: name, className: 'project-menu' }, menu);
  box.querySelector('summary').dataset.part = 'menu';
  // A change that arrived while the menu was open is drawn once it is closed.
  box.addEventListener('toggle', () => { if (!box.open) view.draw(); });
  return box;
}

/** The figures behind 健康, in words. Red is what is over its limit. */
function projectFigures(row, view) {
  const id = String(row.id), health = projectHealthOf(view, row), nodes = [];
  if (!health) {
    if (view.healthFailed) nodes.push(consoleState(t('projects.health_failed'), view.healthFailed, { tone: 'error', retry: () => retryProjectHealth(view) }));
    return nodes.length ? nodes : [element('p', t(view.health && !view.healthRead ? 'projects.health_missing' : 'projects.reading'), 'muted')];
  }
  const month = view.months.get(id), data = month?.data, span = hours => hours == null ? '—' : workSpan(Math.round(hours * 60)), percent = value => value == null ? '—' : Math.round(value) + '%';
  const head = element('div', '', 'project-figures-head'), ranges = element('div', '', 'dm-segment-group');
  ranges.setAttribute('role', 'group'); ranges.setAttribute('aria-label', t('projects.range'));
  for (const [range, on] of [['7d', !month], ['30d', !!month]]) {
    const pick = button(t('projects.range_' + range), () => { if (on && !month?.failed) return; if (range === '7d') view.months.delete(id); else void readProjectMonth(view, id); view.draw(); }, 'quiet dm-segment-btn');
    pick.setAttribute('aria-pressed', String(on)); pick.dataset.part = 'range-' + range; ranges.append(pick);
  }
  head.append(ranges, Object.assign(element('a', t('projects.open_health')), { href: `#/projects/${id}/health` }));
  if (month?.failed) {
    const failed = element('p', t('projects.month_failed', { error: month.failed }), 'view-error'); failed.setAttribute('role', 'alert');
    const again = button(t('projects.health_retry'), () => { void readProjectMonth(view, id); view.draw(); }, 'btn-text'); again.dataset.part = 'month-retry'; failed.append(' ', again); nodes.push(failed);
  }
  // Only what follows the chosen range is read again; the other figures name their own span.
  const velocity = data ? { merged: data.velocity.merged_window_count, half: data.velocity.merge_time_window_p50_hours, most: data.velocity.merge_time_window_p90_hours }
    : { merged: health.merged_7d, half: health.merge_p50_hours, most: health.merge_p90_hours };
  const approval = data ? { all: data.formal_approval.formal_approved_window_rate_pct, human: data.formal_approval.human_approved_window_rate_pct, ai: data.formal_approval.ai_approved_window_rate_pct }
    : { all: health.formal_approved_rate_pct, human: health.human_approved_rate_pct, ai: health.ai_approved_rate_pct };
  const nightly = health.primary_nightly, gate = view.gates.get(id), list = element('dl', '', 'project-figures');
  // `bad`: what is over its limit, the value itself or, as 'note', the line below it.
  const add = (name, value, notes = [], bad = false) => {
    const box = element('div', '', 'project-figure' + (bad ? bad === 'note' ? ' is-bad-note' : ' is-bad' : '')); box.dataset.figure = name;
    box.append(element('dt', t('projects.figure_' + name)), element('dd', value), ...notes.filter(Boolean).map(text => element('dd', text))); list.append(box);
  };
  const loading = month && !data && !month.failed;
  add('merged', loading ? '…' : String(velocity.merged), [!loading && velocity.most != null && t('projects.figure_merge_time', { half: span(velocity.half), most: span(velocity.most) })], !data && health.merge_p90_breached && 'note');
  add('reverts', t('projects.figure_reverts_value', { week: health.reverts_7d_count, month: health.reverts_30d_count }),
    [t('projects.figure_revert_rate', { week: Math.round(health.reverts_7d_rate_per_1k * 10) / 10, month: Math.round(health.reverts_30d_rate_per_1k * 10) / 10 }), t('projects.figure_fixes', { count: health.fix_forward_30d_count })], health.revert_breached);
  add('risky', String(health.high_risk_stale_count), [], health.high_risk_stale_breached);
  add('conflicts', `${health.conflicted_count} / ${health.open_non_draft_count}`, [t('projects.figure_conflict_rate', { rate: percent(health.conflict_ratio_pct) })], health.conflict_breached);
  add('branch', projectBranchText(health, gate), [health.default_branch, gate && t('projects.gate_' + (gate.gate_state || 'unknown'))], health.main_ci_breached);
  if (gate?.gate_detail) list.lastElementChild.title = gate.gate_detail;
  add('nightly', !nightly ? t('projects.figure_nightly_none') : nightly.pass_rate_7d == null ? t('projects.figure_nightly_idle') : t('projects.figure_nightly_value', { passed: nightly.runs_7d_passed, total: nightly.runs_7d_total }),
    nightly ? [nightly.consecutive_failures ? t('projects.figure_nightly_failing', { count: nightly.consecutive_failures }) : '', t('projects.figure_nightly_days', { days: nightly.distinct_days_7d }),
      health.nightly_count > 1 ? t('projects.figure_nightly_more', { count: health.nightly_count }) : ''] : [], health.nightly_breached_count > 0);
  add('release', health.release_last_tag || t('projects.figure_release_none'), [health.release_overdue_days == null ? t('projects.figure_release_free')
    : health.release_overdue_days > 0 ? t('projects.figure_release_late', { days: Math.round(health.release_overdue_days) }) : t('projects.figure_release_on_time')], health.release_breached && 'note');
  add('approval', loading ? '…' : percent(approval.all), [!loading && t('projects.figure_approval_split', { human: percent(approval.human), ai: percent(approval.ai) })]);
  return [head, ...nodes, list];
}

/** `manyAccounts`: the list has projects of more than one GitHub App, so each says which one works for it. `grouped`: the
 *  row stands under the name of its organization. */
function renderProjectRow(row, view, { manyAccounts = false, grouped = false } = {}) {
  const id = String(row.id), started = row.registered !== false, open = view.open.has(id), unfolds = started && !!row.enabled;
  const line = element('article', '', 'project-list-row' + (open ? ' is-open' : '') + (started ? '' : ' is-unstarted')), main = element('div', '', 'project-line');
  line.dataset.repositoryId = id; line.setAttribute('role', 'listitem');

  const thing = element('div', '', 'project-thing'), head = element('div', '', 'project-name'), name = String(row.full_name || id).split('/').pop();
  const title = started ? projectColumnLink('name', `#/projects/${id}/tasks`, name, 'project-title') : element('span', name, 'project-title');
  title.title = row.full_name; if (started) title.setAttribute('aria-label', row.full_name);
  head.append(title, ...projectTags(row));
  const about = element('p', '', 'project-about'), facts = [...(grouped ? [] : [projectOwner(row)]), ...('private' in row ? [t(row.private ? 'projects.private' : 'projects.public')] : []), ...(manyAccounts && row.account_name ? [row.account_name] : [])];
  if (facts.length) about.append(element('span', facts.join(' · ')));
  const role = me.role === 'super_admin' ? null : effectiveRoleForRepo(row);
  if (role) { const source = formatRoleSources(role.sources, role.role); about.append(createProjectRoleBadge(role), ...(source ? [element('span', source)] : [])); }
  thing.append(head, about);

  const actions = element('div', '', 'project-actions');
  if (!started && row.installed) {
    const begin = button(t('projects.start'), () => openActivation(row, () => start()).catch(error), 'btn-secondary'), guide = onboardingEntry({ id: row.id, full_name: row.full_name, started: false });
    begin.dataset.part = 'start'; begin.setAttribute('aria-label', t('projects.start_aria', { repo: row.full_name })); guide.classList.replace('btn-primary', 'btn-secondary'); guide.dataset.part = 'onboard'; guide.title = t('projects.onboard_hint');
    actions.append(guide, begin);
  }
  const menu = projectMenu(row, view); if (menu) actions.append(menu);
  if (unfolds) {
    const flip = () => { if (open) view.open.delete(id); else view.open.add(id); view.draw(); }, toggle = button('', flip, 'quiet work-toggle');
    toggle.append(consoleIcon('chevronDown')); toggle.dataset.part = 'toggle'; toggle.setAttribute('aria-expanded', String(open)); toggle.setAttribute('aria-label', t(open ? 'projects.collapse' : 'projects.expand', { repo: row.full_name }));
    actions.append(toggle); main.classList.add('is-unfolding');
    // The whole line opens it; a link, a button or selected text keeps its own meaning.
    main.addEventListener('click', event => { if (!event.target.closest('a, button, details') && !String(getSelection())) flip(); });
  }
  main.append(thing, ...(started ? projectColumns(row, view) : []), actions);
  line.append(main);
  if (open && unfolds) { const body = element('div', '', 'project-detail'); body.append(...projectFigures(row, view)); line.append(body); }
  return line;
}
/** A repository somebody took off the list; it can only be put back. */
function renderHiddenProject(row) {
  const line = element('article', '', 'project-list-row is-hidden'), main = element('div', '', 'project-line'), thing = element('div', '', 'project-thing'), head = element('div', '', 'project-name'), actions = element('div', '', 'project-actions');
  line.dataset.repositoryId = String(row.id); line.setAttribute('role', 'listitem');
  const title = element('span', String(row.full_name).split('/').pop(), 'project-title'); title.title = row.full_name; head.append(title);
  if (row.installed === false) head.append(badge(t('projects.tag_removed'), 'danger'));
  thing.append(head, element('p', [projectOwner(row), t(row.private ? 'projects.private' : 'projects.public'), row.account_name].filter(Boolean).join(' · '), 'project-about'));
  const restore = button(t('projects.restore'), () => restoreInstalled(row, () => start()).catch(error), 'btn-secondary'); restore.dataset.part = 'restore'; restore.setAttribute('aria-label', t('projects.restore_aria', { repo: row.full_name }));
  actions.append(restore); main.append(thing, actions); line.append(main); return line;
}

// A redrawn part is a new node: put the focus back on the same control, in the same row.
function captureProjectFocus(root) {
  const focused = document.activeElement;
  return root?.contains(focused) && focused.dataset.part ? { node: focused, row: focused.closest('.project-list-row')?.dataset.repositoryId, part: focused.dataset.part } : null;
}
function restoreProjectFocus(root, held) {
  if (!held || held.node.isConnected && root.contains(held.node)) return;
  const row = held.row ? root.querySelector(`.project-list-row[data-repository-id="${held.row}"]`) : root;
  (row?.querySelector(`[data-part="${held.part}"]`) || row?.querySelector('[data-part="menu"]'))?.focus({ preventScroll: true });
}

async function renderProjects() {
  const owner = me.id, everyone = me.role === 'super_admin', view = projectListView(), query = projectsQuery(), asked = new Set();
  let address = location.hash, reads = 0, pending = false, failed = '', readAt = 0;
  const root = element('section', '', 'projects-page'); root.dataset.testid = 'projects';
  const alive = () => root.isConnected && me?.id === owner && tab === 'projects' && location.hash === address;
  // An address of this page. Every change but a page turn starts again from the first page.
  const href = (changes = {}) => {
    const next = new URLSearchParams(query); next.delete('offset');
    for (const [name, value] of Object.entries(changes)) if (value && value !== 'all') next.set(name, value); else next.delete(name);
    return '#/projects' + (next.size ? '?' + next : '');
  };
  const hidden = () => query.has('hidden'), rows = () => hidden() ? view.hidden : view.rows, filtered = () => ['q', 'owner', 'account', 'role', 'health'].some(name => query.has(name));

  const head = pageHead(t('nav.projects')), tools = element('div', '', 'work-tools');
  const search = element('label', '', 'work-search'), searchInput = element('input', '');
  searchInput.type = 'search'; searchInput.maxLength = 200; searchInput.value = query.get('q') || ''; searchInput.placeholder = t('projects.search'); searchInput.setAttribute('aria-label', t('projects.search')); searchInput.dataset.part = 'search';
  search.append(consoleIcon('search'), searchInput);
  const filter = element('div', '', 'work-filter'), refresh = button(t('action.refresh'), () => { view.healthAt = 0; asked.clear(); return start().catch(error); }, 'btn-secondary');
  refresh.dataset.part = 'refresh'; tools.append(search, consolePopover({ text: t('work.filter'), className: 'work-filter-menu' }, filter));
  if (everyone) {
    const sync = button(t('projects.sync'), () => syncProjectInstallations(sync), 'btn-secondary'); sync.dataset.part = 'sync'; tools.append(sync);
  }
  tools.append(refresh); head.append(tools);

  const summary = element('div', '', 'work-info project-summary'), active = element('div', '', 'work-active'), notices = element('div', '', 'work-notices'), table = element('div', '', 'work-table project-table'), columns = element('div', '', 'project-line project-heads');
  const list = element('div', '', 'project-rows'), paging = element('nav', '', 'work-paging'), synced = element('p', '', 'project-synced'), after = element('div', '', 'project-after'), nodes = new Map(), groups = new Map();
  columns.setAttribute('aria-hidden', 'true'); columns.append(...PROJECT_COLUMNS.map(name => element('span', t('projects.col_' + name))), element('span'));
  list.setAttribute('role', 'list'); list.setAttribute('aria-label', t('nav.projects')); paging.setAttribute('aria-label', t('projects.paging')); summary.setAttribute('role', 'status');
  table.append(columns, list); root.append(head, notices, summary, active, table, paging, synced, after);

  function apply(changes) {
    const next = href(changes), before = hidden();
    query.delete('offset');
    for (const [name, value] of Object.entries(changes)) if (value && value !== 'all') query.set(name, value); else query.delete(name);
    replaceConsoleAddress(next); address = location.hash; draw();
    if (hidden() !== before) void load();
  }
  const clear = () => { searchInput.value = ''; apply({ q: '', owner: '', account: '', role: '', health: '', hidden: '' }); };
  let searchTimer = null;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { const q = searchInput.value.trim(); if (alive() && q !== (query.get('q') || '')) apply({ q }); }, 200);
  });

  // Filters: chosen in the panel, and what is chosen stays visible above the list, where one click takes it off again.
  const choices = { role: () => [['all', t('role.filter.all')], ...PROJECT_CHOICES.role.map(key => [key, t('role.filter.' + key)])],
    health: () => [['all', t('projects.health_all')], ...PROJECT_CHOICES.health.map(key => [key, t('projects.health_' + key)])],
    sort: () => [['all', t('projects.sort_name')], ...PROJECT_CHOICES.sort.map(key => [key, t('projects.sort_' + key)])] };
  const ownerChoices = () => [...new Map((rows() || []).map(row => [String(row.owner_id), projectOwner(row)]))].sort((a, b) => a[1].localeCompare(b[1]));
  const accountChoices = () => accounts.map(row => [String(row.id), row.name]);
  function drawFilters() {
    const owners = ownerChoices(), accountList = everyone ? accountChoices() : [], key = JSON.stringify([owners, accountList, hidden()]);
    if (filter.dataset.key !== key) {
      filter.dataset.key = key;
      const select = (name, caption, all, options) => {
        const field = element('label', '', 'work-filter-field'), box = document.createElement('select'); box.dataset.projectFilter = name; box.setAttribute('aria-label', caption);
        for (const [value, text] of [['', all], ...options]) box.add(new Option(text, value));
        box.addEventListener('change', () => apply({ [name]: box.value })); field.append(element('span', caption, 'work-filter-label'), box); return field;
      };
      const segments = hidden() ? [] : everyone ? ['health', 'sort'] : ['role', 'health', 'sort'];
      filter.replaceChildren(...(owners.length > 1 || query.has('owner') ? [select('owner', t('projects.owner'), t('projects.owner_all'), owners)] : []),
        ...(accountList.length > 1 || query.has('account') ? [select('account', t('projects.account'), t('projects.account_all'), accountList)] : []),
        ...segments.map(name => workSegment(name === 'role' ? t('role.filter.label') : t('projects.' + (name === 'sort' ? 'sort' : 'col_health')), name, choices[name](), value => apply({ [name]: value }))));
      if (everyone) {
        const only = element('div', '', 'work-filter-field'), flags = element('div', '', 'work-filter-flags'), flag = button(t('projects.hidden'), () => apply({ hidden: hidden() ? '' : '1', health: '' }), 'quiet workbench-filter-pill');
        flag.dataset.projectFilter = 'hidden'; flags.append(flag); only.append(element('span', t('work.filter_only'), 'work-filter-label'), flags); filter.append(only);
      }
    }
    for (const box of filter.querySelectorAll('select')) box.value = query.get(box.dataset.projectFilter) || '';
    for (const pick of filter.querySelectorAll('[data-work-filter]')) pick.setAttribute('aria-pressed', String((query.get(pick.dataset.workFilter) || 'all') === pick.dataset.workValue));
    filter.querySelector('[data-project-filter="hidden"]')?.setAttribute('aria-pressed', String(hidden()));
    const named = (name, options) => options.find(([value]) => value === query.get(name))?.[1] || query.get(name);
    const texts = { owner: () => named('owner', owners), account: () => named('account', accountList), role: () => named('role', choices.role()), health: () => named('health', choices.health()), hidden: () => t('projects.hidden'), sort: () => named('sort', choices.sort()) };
    drawWorkChips(active, Object.keys(texts).filter(name => query.has(name)).map(name => [name, texts[name](), () => apply({ [name]: '' })]), () => { clear(); apply({ sort: '' }); });
  }

  // An empty list says "0 projects" only when its last read came back, and not while the permission check still runs.
  const unknown = () => !rows() || !rows().length && !!(failed || !everyone && (view.unread != null || me.github_verification));
  /** Which projects a filter by health leaves is not known before the health was read. */
  const unsorted = () => query.has('health') && !view.health;
  /** One line of numbers over all projects. What is zero is not written, and the two kinds of trouble filter the list. */
  function drawSummary() {
    synced.textContent = everyone && !hidden() && rows() ? projectSyncText(view.syncs) : ''; synced.title = syncSummary(view.syncs);
    if (unknown()) { summary.replaceChildren(); delete summary.dataset.key; return; }
    const own = focusedPart(summary), nodes = [], say = text => nodes.push(element('span', text)), started = rows().filter(row => row.registered !== false).length, waiting = everyone ? rows().length - started : hidden() ? 0 : unstarted().length;
    if (hidden()) say(t('projects.total_hidden', { count: rows().length }));
    else {
      say(t('projects.total', { count: started })); if (waiting) say(t('projects.total_unstarted', { count: waiting }));
      const totals = view.health?.totals;
      if (totals) {
        for (const key of ['breached', 'attention']) if (totals[key] || query.get('health') === key) {
          const pick = button(t('projects.total_' + key, { count: totals[key] }), () => apply({ health: query.get('health') === key ? '' : key }), 'quiet workbench-filter-pill is-' + key);
          pick.dataset.part = pick.dataset.projectHealth = key; pick.setAttribute('aria-pressed', String(query.get('health') === key)); nodes.push(pick);
        }
        say(t('projects.total_merged', { count: totals.merged_7d }));
        if (totals.reverts_7d || totals.reverts_30d) say(t('projects.total_reverts', { week: totals.reverts_7d, month: totals.reverts_30d }));
        for (const [key, count] of [['risky', totals.high_risk_stale_total], ['branch', totals.main_ci_red_repos], ['nightly', totals.nightly_breached_repos]]) if (count) say(t('projects.total_' + key, { count }));
      } else if (unsorted()) { /* The list says it. */
      } else if (view.healthFailed) {
        const again = button(t('projects.health_retry'), () => retryProjectHealth(view), 'btn-text'); again.dataset.part = 'health-retry';
        nodes.push(element('span', t('projects.health_failed_line', { error: view.healthFailed }), 'project-failed'), again);
      } else if (started) say(t('projects.health_reading'));
    }
    const key = nodes.map(node => [node.textContent, node.getAttribute('aria-pressed')].join()).join('|');
    if (summary.dataset.key === key) return;
    summary.dataset.key = key; summary.replaceChildren(...nodes);
    if (own) summary.querySelector(`[data-part="${own}"]`)?.focus({ preventScroll: true });
  }
  const focusedPart = box => box.contains(document.activeElement) ? document.activeElement.dataset.part : null;

  /** What keeps several projects from working, or what this page could not read. */
  function drawNotices() {
    const own = focusedPart(notices), lines = [], keys = [];
    const add = (name, text, tone, action, run) => {
      const line = element('div', '', 'work-notice is-' + tone), go = action && button(action, run, 'btn-text'); line.dataset.notice = name; line.setAttribute('role', 'status');
      line.append(consoleIcon('alert'), element('span', text)); if (go) { go.dataset.part = 'notice-' + name; line.append(go); }
      lines.push(line); keys.push(name, tone, text, String(view.checks[name]?.running)); return go;
    };
    if (failed && rows()?.length) add('list', t('work.stale', { error: failed, time: timestamp(new Date(readAt).toISOString()) }), 'danger', t('action.reload'), () => load());
    if (!hidden() && view.rows) {
      const { failed: stopped, stopped: final, delay } = view.activity;
      if (stopped) add('activity', final ? t('projects.activity_stopped', { error: stopped }) : t('projects.activity_retry', { error: stopped, seconds: Math.ceil(delay / 1000) }), 'warning', final && t('projects.activity_reread'), () => readProjectActivity(view, true));
      // Numbers of an earlier read stay in their columns; what was never read says so there.
      for (const [name, read] of [['waiting', () => readProjectWaiting(view)], ['health', () => retryProjectHealth(view)]])
        if (view[name] && view[name + 'Failed']) add(name, t('projects.stale_' + name, { error: view[name + 'Failed'], time: timestamp(new Date(view[name + 'ReadAt']).toISOString()) }), 'warning', t('projects.health_retry'), read);
      if (everyone) {
        for (const sync of view.syncs.filter(row => row.error)) add('sync-' + sync.account_name, t('projects.sync_failed', { account: sync.account_name, error: sync.error }), 'warning');
        for (const app of projectAppGaps(view.rows)) add('app-' + app.rows[0].account_id, projectAppGapText(app), app.urgent ? 'warning' : 'info', t('projects.app_gap_fix'), () => openAppGaps(projectAppGaps(view.rows).find(one => one.rows[0].account_id === app.rows[0].account_id) || app));
        for (const [name, check] of Object.entries(PROJECT_CHECKS)) {
          const { failed: error, running } = view.checks[name], newest = check.readings(view).filter(Boolean).sort().at(-1);
          if (error) { const go = add(name, t('projects.check_' + name, { error }) + (newest ? t('projects.check_last', { time: timestamp(newest) }) : t('projects.check_never')), 'warning', t('projects.check_again'), () => { const asking = checkProjects(view, name); view.draw(); return asking; }); go.disabled = running; }
        }
        const { running, failed: error } = view.checks.permissions, unread = view.rows.filter(row => row.installed && (row.access_gaps == null || row.permissions_stale)).length;
        if (unread && !running && !error && asked.has('permissions')) add('unread', t('projects.permissions_unread', { count: unread }), 'info', t('projects.check_again'), () => checkProjects(view, 'permissions'));
      }
    }
    const key = keys.join('\n');
    if (notices.dataset.key !== key) { notices.dataset.key = key; notices.replaceChildren(...lines); if (own) notices.querySelector(`[data-part="${own}"]`)?.focus({ preventScroll: true }); }
    notices.hidden = !lines.length;
  }

  function chosen() {
    const q = (query.get('q') || '').toLowerCase(), health = row => projectHealthOf(view, row);
    const list = rows().filter(row => (!q || `${row.full_name} ${row.owner_login || ''}`.toLowerCase().includes(q)) && (!query.has('owner') || String(row.owner_id) === query.get('owner'))
      && (!query.has('account') || String(row.account_id) === query.get('account')) && (!query.has('role') || projectRoleGroup(row) === query.get('role')) && (!query.has('health') || health(row)?.health_status === query.get('health')));
    const waiting = row => view.waiting?.get(String(row.id)) || 0, trouble = row => { const own = health(row); return own ? PROJECT_HEALTH_RANK[own.health_status] * 1000 - own.breach_count : 9000; };
    if (query.get('sort') === 'waiting') list.sort((a, b) => waiting(b) - waiting(a)); else if (query.get('sort') === 'health') list.sort((a, b) => trouble(a) - trouble(b));
    return list;
  }
  function rowNode(row, options) {
    const id = String(row.id), old = nodes.get(id), open = view.open.has(id);
    const signature = JSON.stringify([row, options, hidden(), open, view.waiting ? view.waiting.get(id) || 0 : view.waitingFailed, view.health ? view.health.rows.get(id) || 0 : view.healthFailed, view.gates.get(id), open && view.months.get(id), !view.health?.rows.has(id) && !!view.healthRead, currentLocale()]);
    // A row whose menu is open waits with its update until the menu is closed, and every row waits for an open dialog:
    // it gives the focus back to the button of the row it was opened from.
    if (old && (old.signature === signature || old.querySelector('.project-menu')?.open || document.querySelector('dialog[open]'))) return old;
    const next = hidden() ? renderHiddenProject(row) : renderProjectRow(row, view, options); next.signature = signature; nodes.set(id, next); return next;
  }
  /** The projects of one organization under its name; only when the page lists more than one. */
  function groupNode(id, name, total, lines) {
    let group = groups.get(id);
    if (!group) {
      const box = element('section', '', 'project-group'), heading = element('h2', '', 'project-group-title'), body = element('div', '', 'project-rows');
      const toggle = button('', () => { if (view.folded.has(id)) view.folded.delete(id); else view.folded.add(id); draw(); }, 'quiet'); toggle.dataset.part = 'group-' + id;
      box.dataset.ownerId = id; box.setAttribute('role', 'listitem'); body.setAttribute('role', 'list'); heading.append(toggle); box.append(heading, body); groups.set(id, group = { box, toggle, body });
    }
    const folded = view.folded.has(id);
    group.toggle.replaceChildren(consoleIcon('chevronDown'), element('span', name), element('span', String(total), 'muted'));
    group.toggle.setAttribute('aria-expanded', String(!folded)); group.body.setAttribute('aria-label', name); group.body.hidden = folded; group.box.classList.toggle('is-folded', folded);
    placeWorkRows(group.body, lines); return group.box;
  }
  function drawRows() {
    const held = captureProjectFocus(list);
    if (!rows() || failed && !rows().length) { list.replaceChildren(failed ? consoleState(t('projects.failed'), t('projects.failed_text', { error: failed }), { tone: 'error', retry: () => load() }) : consoleState(t('projects.loading'), '', { tone: 'loading' })); columns.hidden = true; paging.hidden = true; return; }
    if (unsorted() && rows().length) {
      // Drawn once for each state: a new node would be read out again at every poll.
      if (list.firstElementChild?.dataset.health !== view.healthFailed) {
        const box = view.healthFailed ? consoleState(t('projects.health_failed'), view.healthFailed, { tone: 'error', retry: () => retryProjectHealth(view) }) : consoleState(t('projects.health_reading'), '', { tone: 'loading' });
        box.dataset.health = view.healthFailed; list.replaceChildren(box);
      }
      columns.hidden = paging.hidden = true; table.hidden = false; return;
    }
    const all = chosen(), from = Number(query.get('offset') || 0), shown = all.slice(from, from + PROJECT_PAGE), owners = new Map();
    for (const row of all) owners.set(String(row.owner_id), (owners.get(String(row.owner_id)) || 0) + 1);
    const grouped = owners.size > 1 && !query.has('sort'), options = { manyAccounts: new Set(rows().map(row => row.account_id)).size > 1, grouped }, lines = shown.map(row => rowNode(row, options));
    columns.hidden = hidden() || !lines.length;
    if (!lines.length) list.replaceChildren(...emptyState(all.length));
    else if (!grouped) placeWorkRows(list, lines);
    else {
      const parts = new Map(); shown.forEach((row, index) => { const id = String(row.owner_id); if (!parts.has(id)) parts.set(id, { name: projectOwner(row), lines: [] }); parts.get(id).lines.push(lines[index]); });
      placeWorkRows(list, [...parts].map(([id, part]) => groupNode(id, part.name, owners.get(id), part.lines)));
    }
    table.hidden = !list.childElementCount;
    restoreProjectFocus(list, held);
    drawWorkPaging(paging, { from, count: lines.length, total: all.length, size: PROJECT_PAGE, href: offset => href({ offset }) });
  }
  function emptyState(total) {
    if (total) { const box = consoleState(t('projects.empty_page'), ''); box.append(Object.assign(element('a', t('work.first_page'), 'button-link btn-secondary'), { href: href() })); return [box]; }
    if (filtered() && !unknown()) { const box = consoleState(t('projects.empty_filtered'), ''); box.append(button(t('work.clear_filters'), clear, 'btn-secondary')); return [box]; }
    if (hidden()) return [consoleState(t('projects.empty_hidden'), t('projects.empty_hidden_text'))];
    if (everyone) return [consoleState(t('projects.empty_installed'), t('projects.empty_installed_text'))];
    if (view.unread != null) return [consoleState(t('projects.failed'), t('projects.unread_text', { error: view.unread, retry: t('verification.repositories_retry') }), { tone: 'error' })];
    // While the GitHub permission check that follows signing in runs, an empty list means "not known yet", not "none" (#708).
    if (me.github_verification) return [consoleState(t('verification.title'), t('verification.projects'), { tone: 'loading' })];
    if (view.pending.length || view.pendingError) return [];
    const box = consoleState(t('projects.empty'), t('projects.empty_text'), { retry: () => start().catch(error) }); box.append(consoleLink('#/identity', t('projects.identity_link'))); return [box];
  }
  // Repositories with the App that nobody started yet. A reader who is no super administrator sees them below the list.
  const unstarted = () => { const started = new Set(view.rows.map(row => String(row.id))); return view.pending.filter(repo => repo?.full_name && !started.has(String(repo.id))); };
  function drawPending() {
    const shown = !everyone && view.rows && !filtered(), rest = shown ? unstarted() : [];
    const key = JSON.stringify([rest, shown && !!view.pendingError, currentLocale()]);
    if (after.dataset.key === key) return;
    after.dataset.key = key;
    after.replaceChildren(...(rest.length ? [pendingActivationGroup(rest)] : []), ...(shown && view.pendingError ? [consoleState(t('projects.pending_unreadable'), readErrorText(view.pendingError), { tone: 'error', retry: () => start().catch(error) })] : []));
  }
  function draw() { if (alive()) { drawFilters(); drawNotices(); drawSummary(); drawRows(); drawPending(); } }
  view.draw = draw;

  async function load() {
    const read = ++reads, which = hidden();
    try {
      const [answer, identity] = await Promise.all([api(everyone ? which ? '/api/installations/hidden' : '/api/installations' : '/api/repositories'),
        everyone ? null : api('/api/identity').catch(err => ({ failed: err }))]);
      if (!alive() || read !== reads) return;
      failed = ''; readAt = Date.now();
      const running = list => (list || []).filter(row => row.enabled).map(row => String(row.id)).join();
      // The figures cover the running projects, so they are read again when one was started or stopped.
      if (!which && view.rows && running(view.rows) !== running(answer.repositories)) view.healthAt = 0;
      if (which) view.hidden = answer.repositories; else { view.rows = answer.repositories; view.unread = null; if (!everyone) recoverGithubRepositories(answer.repositories); }
      if (answer.syncs) view.syncs = answer.syncs;
      if (identity) { view.pendingError = identity.failed || null; view.pending = identity.github_connection?.pending_repositories || []; }
      // A list that reads again lifts a stop or a delay of the counts.
      if (!which) {
        Object.assign(view.activity, { delay: 0, nextAt: 0, stopped: false, failed: '' });
        if (everyone) void followUp();
        if (!view.waiting || Date.now() - view.waitingAt > PROJECT_POLL_MS) void readProjectWaiting(view);
        if (!view.health || Date.now() - view.healthAt > PROJECT_HEALTH_MS) void readProjectHealth(view);
      }
      draw();
    } catch (err) { if (alive() && read === reads) { failed = readErrorText(err); draw(); } }
  }
  // Readings of the permissions and of the check configuration are kept for a while. What is too old is asked for once per
  // visit; a reading that shows everything fresh also proves that an earlier failure is over.
  async function followUp() {
    const ask = name => { if (!asked.has(name)) { asked.add(name); void checkProjects(view, name); } };
    if (view.rows.some(row => row.permissions_stale)) ask('permissions');
    else if (view.rows.length && view.rows.every(row => row.permissions_checked_at)) view.checks.permissions.failed = '';
    try {
      const { integrations = [] } = await api('/api/integrations');
      if (projectList !== view) return;
      PROJECT_CHECKS.integrations.take(view, integrations);
      if (integrations.length && integrations.every(row => row.stale === false)) view.checks.integrations.failed = '';
      else if (view.rows.length) ask('integrations');
    } catch { /* The column then says what it knows from the health figures. */ }
    draw();
  }
  async function poll() {
    if (!alive()) return;
    if (!document.hidden && !hidden() && view.rows && !pending && !document.querySelector('dialog[open]')) {
      pending = true;
      await Promise.all([readProjectActivity(view), Date.now() - view.waitingAt > PROJECT_WAITING_MS ? readProjectWaiting(view) : null, Date.now() - view.healthAt > PROJECT_HEALTH_MS ? readProjectHealth(view) : null]);
      pending = false;
    }
    if (alive()) setTimeout(poll, PROJECT_POLL_MS);
  }

  const page = $('console-page'), held = captureProjectFocus(page);
  page.replaceChildren(root); draw(); restoreProjectFocus(root, held);
  setTimeout(poll, PROJECT_POLL_MS);
  await load();
}
/** The list both this page and the project picker need could not be read after the permission check. An empty list then
 *  means nothing, and the notice at the top of the page owns the retry (#945). */
function showProjectsUnread(err) {
  const view = projectListView(); view.unread = err?.message || ''; view.draw();
}

const projectSyncText = (syncs = []) => {
  const times = syncs.filter(row => !row.error && row.synced_at).map(row => row.synced_at).sort();
  return times.length ? t('projects.synced', { time: timestamp(times[0]).slice(5, 16) }) : t('projects.synced_never');
};
async function syncProjectInstallations(control) {
  control.disabled = true; notice('message', t('projects.syncing'));
  try {
    const result = await api('/api/installations/sync', 'POST', {});
    if (typeof forgetConsoleGaps === 'function') forgetConsoleGaps();
    await start();
    const conclusion = installationSyncNotice(result); notice('message', conclusion.text, conclusion.tone);
  } catch (err) { notice('message', t('projects.sync_error', { error: readErrorText(err) }), '', 'alert'); } finally { control.disabled = false; }
}
