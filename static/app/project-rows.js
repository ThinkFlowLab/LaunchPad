// #934, #1133: an installed repository nobody has started is onboarded in the management assistant (#/management): clicking
// 开始接入 opens the assistant and prefills a repository-specific onboarding prompt.
function onboardingEntry(repo, caption = t('projects.list.onboard')) {
  const entry = element('a', caption, 'button-link btn-primary');
  entry.href = repo.started ? `#/projects/${encodeURIComponent(repo.id)}/management` : '#/management';
  entry.setAttribute('aria-label', t('projects.list.onboard_aria', { caption, repo: repo.full_name }));
  entry.addEventListener('click', event => {
    if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || typeof openRepositoryOnboarding !== 'function') return;
    event.preventDefault();
    Promise.resolve(openRepositoryOnboarding(repo)).catch(error);
  });
  return entry;
}
// #979: dozens of installed-but-not-started repositories used to spread over the whole page and bury the projects and
// actions around them. Beyond a handful they fold behind one summary line, and a long list gains a name filter. The fold
// and the typed name survive a redraw of the same page (a list refresh re-creates the group).
const pendingFoldThreshold = 5, pendingSearchThreshold = 10, pendingFoldState = new Map();
let pendingFoldAccount = null;
// Bind the fold and filter to the signed-in account, the same way ownerFoldState() does, so a later
// login in this tab does not keep the previous reader's typed repository name or open state (#980 review B2).
function pendingListState(scope) {
  const account = me ? String(me.id ?? me.username ?? '') : '';
  if (account !== pendingFoldAccount) { pendingFoldState.clear(); pendingFoldAccount = account; }
  const state = pendingFoldState.get(scope) || { open: false, query: '' };
  pendingFoldState.set(scope, state);
  return state;
}
function foldPendingList(list, count, scope) {
  if (count <= pendingFoldThreshold) return list;
  const state = pendingListState(scope);
  const fold = element('details', '', 'pending-repo-fold'); fold.dataset.testid = 'pending-repo-fold'; fold.open = state.open;
  fold.addEventListener('toggle', () => { state.open = fold.open; });
  fold.append(element('summary', t('projects.list.pending_fold', { count })));
  if (count > pendingSearchThreshold) {
    const label = element('label', t('projects.list.pending_search'), 'pending-repo-search'), input = document.createElement('input');
    input.type = 'search'; input.placeholder = t('projects.list.pending_search_placeholder'); input.setAttribute('autocomplete', 'off'); input.dataset.testid = 'pending-repo-search';
    const empty = element('p', '', 'muted pending-repo-empty'); empty.setAttribute('role', 'status'); empty.hidden = true;
    const apply = () => {
      const typed = input.value.trim(), query = typed.toLowerCase(); let shown = 0; state.query = input.value;
      for (const item of list.children) { const match = !query || String(item.dataset.name || '').toLowerCase().includes(query); item.hidden = !match; if (match) shown++; }
      empty.hidden = shown > 0; empty.textContent = shown ? '' : t('projects.list.pending_search_empty', { name: typed });
    };
    input.addEventListener('input', apply); input.value = state.query; if (state.query) apply();
    label.append(input); fold.append(label, empty);
  }
  fold.append(list);
  return fold;
}
function pendingActivationGroup(pending) {
  const section = element('div', '', 'project-owner-group project-pending-group');
  const title = t('projects.list.pending_title');
  section.setAttribute('role', 'listitem'); section.dataset.key = 'pending-activation';
  const list = element('div', '', 'project-owner-rows'); list.setAttribute('role', 'list'); list.setAttribute('aria-label', title);
  for (const repo of pending) {
    const line = element('div', '', 'row project-pending-row has-actions'), content = element('div', '', 'row-content'), status = element('div', '', 'row-state'), actions = element('div', '', 'actions');
    line.setAttribute('role', 'listitem'); line.dataset.key = 'pending:' + repo.id;
    line.dataset.name = repo.full_name; content.append(element('strong', repo.full_name));
    // #979: the group intro already says a super administrator starts these; only a row that differs carries its own note.
    if (repo.self_start) { const note = element('p', t('projects.list.pending_trusted')); note.title = note.textContent; content.append(note); }
    status.append(repo.self_start ? element('span', t('projects.list.pending_self_start'), 'status status-info') : element('span', t('projects.list.pending_approval'), 'status status-warning'));
    if (repo.self_start && typeof openSelfStart === 'function') {
      const startBtn = button('直接启动', () => openSelfStart(repo, () => start()), 'quiet');
      startBtn.dataset.testid = 'self-start-btn';
      actions.append(startBtn);
    }
    actions.append(onboardingEntry(repo));
    line.append(content, status, actions); list.append(line);
  }
  section.append(element('h2', title, 'project-owner-title'),
    element('p', t('projects.list.pending_intro') + (pending.every(repo => repo.self_start) ? '' : t('projects.list.pending_intro_review')) + t('projects.list.pending_intro_tail'), 'project-pending-intro muted'),
    foldPendingList(list, pending.length, 'projects'), consoleLink('#/identity', t('projects.list.identity_link')));
  return section;
}
