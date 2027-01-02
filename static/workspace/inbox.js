// 待处理: everything that waits for a person, in all projects. The list is on the left; the chosen thing, with its question
// and its buttons, on the right. A narrow window shows one of the two. Rows, numbers and the detail are those of 任务
// (tasks.js, src/board/work-items.ts), so a thing says the same and allows the same in both places.
const INBOX_TABS = [['', 'total', 'work.tab_all'], ['decide', 'decide', 'inbox.tab_decide'], ['review', 'review', 'inbox.tab_review'], ['stopped', 'stopped', 'inbox.tab_stopped']];
const INBOX_PAGE = 50;
const inboxPage = (hash = location.hash) => /^#\/inbox(?:\?|$)/.test(hash);
function inboxQuery() {
  const params = projectQueryParams(), query = new URLSearchParams(), keep = (name, ok) => { const value = params.get(name); if (value && ok(value)) query.set(name, value); };
  keep('kind', value => INBOX_TABS.some(([key]) => key === value));
  keep('project', value => /^[1-9]\d*$/.test(value));
  keep('q', () => true);
  keep('offset', value => /^[1-9]\d{0,4}$/.test(value));
  keep('item', () => true);
  return query;
}
/** Where a thing that is not in the list can be opened, from its key: `issue:101:18`, `pr:101:20`, `task:<id>`. */
function inboxItemAddress(key) {
  const [, type, project, number] = /^(issue|pr):([1-9]\d*):([1-9]\d*)$/.exec(key) || [];
  if (type) return `#/projects/${project}/delivery/${type}/${number}`;
  return key.startsWith('task:') ? '#/tasks/' + encodeURIComponent(key.slice(5)) : '';
}

function renderInboxRow(item, href) {
  const row = element('a', '', 'inbox-row'), copy = element('span', '', 'inbox-row-copy'), about = element('span', '', 'inbox-row-about');
  row.href = href; row.id = 'inbox-row:' + item.count_key; row.dataset.workKey = item.count_key; row.dataset.attention = item.attention;
  const ref = element('span', item.object_type === 'request' ? '' : workProjectRef(item), 'work-ref'); ref.title = item.full_name;
  about.append(ref, element('span', workText(item.headline.waiting_on.label), 'inbox-row-wait'), ...workTags(item));
  copy.append(element('strong', workTitle(item)), about);
  row.append(workIcon(item), copy, workTime(item));
  return row;
}

/** The name of the chosen thing and what the row cannot show in full: its repository, who has it and since when. */
function renderInboxHead(item) {
  const head = element('div', '', 'inbox-detail-head'), where = element('p', '', 'inbox-detail-where'), title = element('h2'), facts = element('p', '', 'inbox-detail-facts');
  if (item.object_type === 'request') where.append(workText(item.headline.now));
  else {
    where.append(Object.assign(element('a', item.full_name), { href: `#/projects/${item.repository_id}/tasks` }),
      ' ' + [item.object_type === 'task' ? workRef(item) : `${item.object_type === 'pr' ? 'PR' : 'Issue'} ${workRef(item)}`, ...item.shared_issues.map(issue => '#' + issue.number)].join(' '));
  }
  if (item.object_type === 'request') title.textContent = workTitle(item);
  else title.append(Object.assign(element('a', workTitle(item)), { href: item.detail_url }));
  title.tabIndex = -1;
  const since = workTime(item); since.classList.remove('work-time');
  for (const [name, value] of [[t('work.col_owner'), item.owner?.name], [t('work.col_waiting'), item.waiting_since && since]]) {
    if (value) { const fact = element('span'); fact.append(element('span', name, 'muted'), ' ', value); facts.append(fact); }
  }
  facts.append(...workTags(item));
  head.append(where, title, facts);
  return head;
}

async function renderInbox() {
  const owner = me, view = workView('inbox', ''), query = inboxQuery(), narrow = matchMedia('(max-width:1099px)'), lists = view.lists ||= new Map();
  // `chosen` stays while the list refreshes: what somebody reads never changes by itself. `place` is where it was, and
  // the next thing to show once it is dealt with.
  let address = location.hash, reads = 0, askedAt = 0, readAt = 0, chosen = query.get('item') || '', place = 0;
  const root = element('section', '', 'inbox-page'); root.dataset.testid = 'inbox';
  const alive = () => root.isConnected && me === owner && tab === 'inbox' && location.hash === address;
  // An address of this page. A filter starts again from the first page with nothing chosen.
  const href = (changes = {}) => {
    const next = new URLSearchParams(query); next.delete('item'); if (!('item' in changes)) next.delete('offset');
    for (const [name, value] of Object.entries(changes)) if (value) next.set(name, value); else next.delete(name);
    return '#/inbox' + (next.size ? '?' + next : '');
  };
  const listKey = () => JSON.stringify(['kind', 'project', 'q', 'offset'].map(name => query.get(name)));
  const list = () => lists.get(listKey()), items = () => list()?.items || [], shownItem = () => items().find(item => item.count_key === chosen);

  const head = pageHead(t('nav.inbox')), tools = element('div', '', 'work-tools');
  const project = document.createElement('select'); project.className = 'inbox-project'; project.dataset.testid = 'inbox-project-filter'; project.setAttribute('aria-label', t('inbox.project')); project.hidden = true;
  const search = element('label', '', 'work-search'), searchInput = element('input', '');
  searchInput.type = 'search'; searchInput.maxLength = 200; searchInput.value = query.get('q') || ''; searchInput.placeholder = t('work.search'); searchInput.setAttribute('aria-label', t('work.search'));
  search.append(consoleIcon('search'), searchInput); tools.append(project, search); head.append(tools);
  const tabs = projectSubTabs(t('nav.inbox'), INBOX_TABS.map(([key, , caption]) => ({ key, label: t(caption), href: href({ kind: key }), testId: 'inbox-tab-' + (key || 'all'), count: null })), query.get('kind') || '');
  const failure = element('p', '', 'view-error'); failure.hidden = true; failure.setAttribute('role', 'alert');
  const panes = element('div', '', 'inbox-panes'), side = element('div', '', 'inbox-side'), rows = element('div', '', 'inbox-rows'), paging = element('nav', '', 'work-paging'), detail = element('section', '', 'inbox-detail');
  rows.setAttribute('role', 'navigation'); rows.setAttribute('aria-label', t('nav.inbox')); paging.setAttribute('aria-label', t('work.paging')); paging.hidden = true;
  detail.setAttribute('aria-label', t('inbox.detail')); detail.hidden = true; detail.dataset.testid = 'inbox-detail';
  side.append(rows, paging); panes.append(side, detail); root.append(head, tabs, failure, panes);

  /** Changes the address without a new page. */
  function move(changes) {
    replaceConsoleAddress(href(changes)); address = location.hash;
    for (const name of [...query.keys()]) query.delete(name);
    for (const [name, value] of inboxQuery()) query.set(name, value);
    for (const [key] of INBOX_TABS) tabs.querySelector(`[data-testid="inbox-tab-${key || 'all'}"]`).href = href({ kind: key });
  }
  function filter(changes) { move(changes); chosen = ''; place = 0; draw(); void load(); }
  let searchTimer = null;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { const q = searchInput.value.trim(); if (alive() && q !== (query.get('q') || '')) filter({ q }); }, 200);
  });
  project.addEventListener('change', () => filter({ project: project.value }));

  // The tab numbers are those of the chosen project, or of all of them, whatever is searched for.
  function drawNumbers() {
    const all = list()?.attention || view.attention; if (!all) return;
    const picked = query.get('project') || '', own = picked ? all.repositories.find(row => row.id === picked) || {} : all;
    for (const [key, name] of INBOX_TABS) tabs.querySelector(`[data-tab-count="${key}"]`).textContent = String(own[name] ?? 0);
    const options = [['', t('inbox.project_all')], ...all.repositories.map(row => [row.id, `${row.full_name} (${row.total})`])];
    if (picked && !all.repositories.some(row => row.id === picked)) options.push([picked, repositories.find(row => String(row.id) === picked)?.full_name || picked]);
    const signature = JSON.stringify(options);
    if (project.dataset.signature !== signature) { project.dataset.signature = signature; project.replaceChildren(...options.map(([value, text]) => new Option(text, value))); }
    project.value = picked; project.hidden = options.length < 3 && !picked;
  }
  function drawRows() {
    const old = new Map([...rows.children].map(node => [node.dataset.workKey, node])), held = rows.contains(document.activeElement) ? document.activeElement.dataset.workKey : null;
    const wanted = items().map(item => {
      const to = href({ item: item.count_key }), signature = JSON.stringify([item, to, currentLocale()]), node = old.get(item.count_key)?.signature === signature ? old.get(item.count_key) : Object.assign(renderInboxRow(item, to), { signature });
      if (item.count_key === chosen) node.setAttribute('aria-current', 'true'); else node.removeAttribute('aria-current');
      return node;
    });
    if (wanted.length) placeWorkRows(rows, wanted); else rows.replaceChildren(emptyState());
    if (held && !rows.contains(document.activeElement)) rows.querySelector(`[data-work-key="${CSS.escape(held)}"]`)?.focus({ preventScroll: true });
    rows.querySelectorAll('[data-work-since]').forEach(refreshWorkTime);
    drawWorkPaging(paging, { from: Number(query.get('offset') || 0), count: wanted.length, total: list()?.total || 0, size: INBOX_PAGE, href: offset => href({ offset }) });
  }
  function emptyState() {
    if (!list()) return consoleState(t('inbox.loading'), '', { tone: 'loading' });
    if (query.has('offset')) { const box = consoleState(t('work.empty_page'), ''); box.append(Object.assign(element('a', t('work.first_page'), 'button-link btn-secondary'), { href: href() })); return box; }
    const filtered = ['kind', 'project', 'q'].some(name => query.has(name)), box = consoleState(t(filtered ? 'inbox.empty_filtered' : 'inbox.empty'), '');
    if (filtered) box.append(button(t('work.clear_filters'), () => { searchInput.value = ''; location.hash = '#/inbox'; }, 'btn-secondary'));
    else box.append(Object.assign(element('a', t('inbox.empty_next'), 'button-link btn-secondary'), { href: '#/tasks' }));
    return box;
  }
  function drawDetail() {
    const item = shownItem(), same = detail.dataset.key === chosen;
    detail.hidden = !chosen || !list();
    root.classList.toggle('is-detail', narrow.matches && !detail.hidden); panes.classList.toggle('is-alone', detail.hidden);
    if (detail.hidden) { delete detail.dataset.key; detail.signature = ''; detail.replaceChildren(); return; }
    if (item) place = items().indexOf(item);
    const state = item && workRowState(view, chosen), failed = state?.error && readErrorText(state.error);
    const about = JSON.stringify([item || null, narrow.matches, currentLocale()]), signature = JSON.stringify([chosen, about, state && [state.detail, state.live, failed, !!state.card]]);
    // Somebody is typing here: the update waits until the focus leaves the field.
    if (same && (detail.signature === signature || detail.contains(document.activeElement) && document.activeElement.matches('textarea, select'))) { refreshWorkbenchTimes(detail); detail.querySelectorAll('[data-work-since]').forEach(refreshWorkTime); return; }
    const focus = same ? captureWorkFocus(detail) : null, nodes = [];
    if (same && state) snapshotDeliveryFoldState(detail, state.folds);
    if (narrow.matches) nodes.push(Object.assign(element('a', t('inbox.back'), 'inbox-back'), { href: href({ item: '' }) }));
    if (!item) {
      const box = consoleState(t('inbox.gone'), t('inbox.gone_text')), to = inboxItemAddress(chosen);
      if (to) box.append(Object.assign(element('a', t('inbox.gone_open'), 'button-link btn-secondary'), { href: to }));
      nodes.push(box);
    } else {
      const body = element('div', '', 'work-detail');
      if (item.object_type !== 'request') body.append(...renderWorkDetail(item, state, view, { mainAction: true }));
      else body.append(state.card || (failed ? consoleState(t('work.load_failed'), failed, { tone: 'error', retry: () => void loadDetail() }) : element('p', t('work.detail_loading'), 'muted')));
      nodes.push(renderInboxHead(item), body);
    }
    // What is said about the thing stays in place while its question or its progress is read, and so does the focus on it.
    if (same && item && detail.about === about) detail.lastElementChild.replaceWith(nodes.at(-1)); else detail.replaceChildren(...nodes);
    detail.signature = signature; detail.about = about; detail.dataset.key = chosen;
    refreshWorkbenchTimes(detail);
    if (!same) detail.scrollTop = 0;
    restoreWorkFocus(detail, focus);
    // On a narrow window the row that was pressed is gone with the list.
    if (narrow.matches && !same && (!document.activeElement || document.activeElement === document.body)) detail.querySelector('h2')?.focus({ preventScroll: true });
  }
  function draw() {
    const rest = items();
    if (narrow.matches) chosen = query.get('item') || '';
    else if (!chosen) chosen = (rest.find(item => item.count_key === view.last) || rest[Math.min(place, rest.length - 1)])?.count_key || '';
    if (chosen) view.last = chosen;
    drawNumbers(); drawRows(); drawDetail();
  }

  async function loadDetail() {
    const item = shownItem(); if (!item) return;
    const state = workRowState(view, item.count_key);
    if (item.object_type !== 'request') await readWorkDetail(item, state, alive);
    // A half-filled decision form stays as it is while the list refreshes.
    else if (!state.card) {
      try {
        const { request, models } = await readStartRequest(item.count_key.slice('request:'.length));
        state.error = null; if (request) state.card = startRequestCard(request, models, view.reload); else void load();
      } catch (err) { state.error = err; }
    }
    if (alive()) drawDetail();
  }
  function pick(key, { focus = false } = {}) {
    chosen = key; move({ item: key }); draw(); void loadDetail();
    if (focus) rows.querySelector(`[data-work-key="${CSS.escape(key)}"]`)?.focus();
  }
  rows.addEventListener('click', event => {
    const row = event.target.closest('.inbox-row');
    // On a narrow window the row is a link to a page of its own, so Back returns to the list.
    if (!row || narrow.matches || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault(); pick(row.dataset.workKey);
  });
  rows.addEventListener('keydown', event => {
    const row = event.target.closest('.inbox-row'), next = { ArrowDown: row?.nextElementSibling, ArrowUp: row?.previousElementSibling }[event.key];
    if (!next) return;
    event.preventDefault();
    if (narrow.matches) next.focus(); else pick(next.dataset.workKey, { focus: true });
  });

  /** `handled`: the reader just dealt with the chosen thing, so when it left the list the next one takes its place. */
  async function load({ handled = false } = {}) {
    const read = ++reads, key = listKey(), before = JSON.stringify(shownItem() || null); askedAt = Date.now();
    try {
      const params = new URLSearchParams({ bucket: 'needs_human', limit: String(INBOX_PAGE), offset: query.get('offset') || '0' });
      for (const [name, param] of [['kind', 'attention'], ['project', 'repository_id'], ['q', 'q']]) if (query.has(name)) params.set(param, query.get(name));
      // The list of all projects brings the numbers of every project with it; the list of one does not.
      const [work, all] = await Promise.all([api('/api/board/delivery-progress?' + params), query.has('project') ? api('/api/board/attention') : null]);
      if (!alive() || read !== reads) return;
      readAt = Date.now(); failure.hidden = true;
      // Every search leaves a list behind; the latest few are enough to come back to.
      lists.delete(key); lists.set(key, work); if (lists.size > 8) lists.delete(lists.keys().next().value);
      view.attention = work.attention || all; syncWorkCount('', view.attention.total);
      for (const old of view.rows.keys()) if (old !== chosen && !work.items.some(item => item.count_key === old)) view.rows.delete(old);
      if (handled && chosen && !shownItem()) { chosen = ''; if (query.has('item')) move({ item: '' }); }
      draw();
      const item = shownItem(), state = item && workRowState(view, chosen);
      if (item && (before !== JSON.stringify(item) || !state.detail || item.working_task_id)) await loadDetail();
    } catch (err) {
      if (!alive() || read !== reads) return;
      if (!list()) { detail.hidden = true; panes.classList.add('is-alone'); rows.replaceChildren(consoleState(t('inbox.load_failed'), readErrorText(err), { tone: 'error', retry: () => void load() })); }
      else { failure.textContent = t('work.stale', { error: readErrorText(err), time: timestamp(new Date(readAt || Date.now()).toISOString()) }); failure.hidden = false; }
    }
  }
  view.reload = () => load({ handled: true });
  const poll = async () => {
    if (!alive()) return;
    if (!document.hidden) {
      if (Date.now() - askedAt > WORK_ALL_MAX_AGE_MS) await load();
      else if (shownItem()?.working_task_id) await loadDetail();
      else if (list()) { drawRows(); drawDetail(); }
    }
    if (alive()) setTimeout(poll, WORK_POLL_MS);
  };
  const resize = () => { if (alive()) { draw(); void loadDetail(); } else narrow.removeEventListener('change', resize); };
  narrow.addEventListener('change', resize);

  $('console-page').replaceChildren(root);
  const known = !!list();
  draw(); setTimeout(poll, WORK_POLL_MS);
  // Coming back shows what was there at once, so the position and the focus find their place; then it is read again. What
  // was dealt with in the meantime, on its task page for example, makes room for the next thing.
  if (known) { void loadDetail(); void load({ handled: !!shownItem() }); } else await load();
}
