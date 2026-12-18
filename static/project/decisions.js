// Project backlog of decisions (#/projects/:id/decisions), #55 slice 2.
// Everything this project still waits for a person to decide, with who each item is routed to and why. The page reads:
// it never assigns and never overrides a component (those writes are the decision APIs), and a card keeps a reply
// control only when the server says this reader may answer. Filters are read state, and every answer is discarded once
// a newer read has started (a filter change, another project, another user, a lost grant), so a late response can
// never paint a list that is no longer the one asked for. Nothing here is counted from a page: the summary is the
// server's total and counts.
function decisionsSection() {
  const target = current, id = String(target.id), address = location.hash;
  const wrap = element('div', '', 'decisions-layout');
  wrap.dataset.testid = 'project-decisions';
  const live = () => current === target && location.hash === address && wrap.isConnected;
  const state = { componentId: '', principalId: '', unassigned: false };
  const filters = element('div', '', 'decisions-filters');
  const body = element('div', '', 'decisions-body');
  let readVersion = 0;

  const queryOf = before => {
    const params = new URLSearchParams();
    if (state.componentId) params.set('component_id', state.componentId);
    if (state.principalId) params.set('principal_id', state.principalId);
    if (state.unassigned) params.set('unassigned', '1');
    if (before) params.set('before', before);
    return params.toString();
  };
  const pathOf = before => `/api/repositories/${encodeURIComponent(id)}/decisions?` + queryOf(before);

  const cardOf = item => {
    if (typeof renderWorkbenchDecisionCard === 'function') {
      return renderWorkbenchDecisionCard(item, {
        showProject: false,
        canWriteTasks: true, // a durable item says itself whether this reader may answer
        onResponded: () => void load(),
        headingTag: 'h3',
      });
    }
    // A bare page that does not load the workbench cards still names what waits.
    const card = element('article', '', 'wb-item-card wb-decision-card');
    card.dataset.decisionId = item.id;
    card.append(element('h3', item.title || item.decision?.question || '待决定事项', 'wb-card-title'));
    if (item.decision?.question && item.decision.question !== item.title) card.append(element('p', `需决定：${item.decision.question}`, 'wb-card-question'));
    return card;
  };

  function render(page) {
    const items = Array.isArray(page?.items) ? page.items : [];
    const counts = page?.counts || {};
    const total = Number(page?.total);
    const summary = element('p', Number.isFinite(total)
      ? `共 ${total} 项 · 未逾期 ${Number(counts.active ?? 0)} 项 · 已逾期 ${Number(counts.overdue ?? 0)} 项`
      : '已读取这个项目的待决定事项。', 'muted decisions-summary');
    summary.dataset.testid = 'decisions-summary';
    body.replaceChildren(summary);
    if (!items.length) {
      const filtered = state.componentId || state.principalId || state.unassigned;
      body.append(consoleState('没有待决定的事项', filtered ? '当前筛选下没有待决定的事项；放宽筛选后再看。' : '这个项目现在没有等待人决定的事项。'));
      return;
    }
    const list = element('div', '', 'wb-card-list');
    for (const item of items) list.append(cardOf(item));
    body.append(list);
    // The backlog is paged by the cursor the read model hands back; the next page is appended to this same list.
    const moreError = element('p', '', 'view-error'); moreError.hidden = true; moreError.setAttribute('role', 'alert');
    let nextBefore = typeof page?.next_before === 'string' ? page.next_before : null;
    if (nextBefore) {
      const more = button('加载更多', async () => {
        more.disabled = true; moreError.hidden = true;
        const request = readVersion;
        try {
          const next = await api(pathOf(nextBefore));
          if (!live() || request !== readVersion) return;
          for (const item of Array.isArray(next?.items) ? next.items : []) list.append(cardOf(item));
          nextBefore = typeof next?.next_before === 'string' ? next.next_before : null;
        } catch (err) {
          if (!live() || request !== readVersion) return;
          moreError.textContent = '更多待决定的事项未能读取：' + readErrorText(err); moreError.hidden = false;
        }
        more.disabled = false; more.hidden = !nextBefore;
      }, 'btn-secondary');
      more.dataset.testid = 'decisions-more';
      body.append(more);
    }
    body.append(moreError);
  }

  async function load() {
    const request = ++readVersion, isCurrent = () => live() && request === readVersion;
    body.replaceChildren(consoleState('正在读取待决定事项', '按当前筛选读取这个项目全量待决定事项。', { tone: 'loading' }));
    let page;
    try { page = await api(pathOf(null)); }
    catch (err) {
      if (!isCurrent()) return;
      body.replaceChildren(consoleState('待决定事项未能读取', err.status === 403 ? '需要本项目的读取权限才能查看待决定事项。' : readErrorText(err),
        { tone: 'error', retry: () => void load() }));
      return;
    }
    if (!isCurrent()) return;
    render(page);
  }

  // The filter choices are the project's components and the people who may be named there. A reader who cannot read
  // them still gets the backlog, so a failed read of the choices only leaves the filters out.
  function buildFilters(data) {
    const components = Array.isArray(data?.components) ? data.components : [];
    const members = Array.isArray(data?.members) ? data.members : [];
    if (!components.length && !members.length) return;
    const componentSelect = document.createElement('select');
    componentSelect.setAttribute('aria-label', '按组件筛选待决定');
    componentSelect.dataset.testid = 'decisions-filter-component';
    componentSelect.append(new Option('全部组件', ''));
    for (const component of components) componentSelect.append(new Option(component.name, component.id));
    const personSelect = document.createElement('select');
    personSelect.setAttribute('aria-label', '按处理人筛选待决定');
    personSelect.dataset.testid = 'decisions-filter-principal';
    personSelect.append(new Option('全部处理人', ''));
    for (const member of members) personSelect.append(new Option(member.display_name, member.principal_id));
    const onlyUnassigned = document.createElement('input');
    onlyUnassigned.type = 'checkbox';
    const unassignedLabel = element('label', '', 'check');
    unassignedLabel.append(onlyUnassigned, ' 只看未指派');
    const changed = () => {
      // Nobody and a named person cannot both hold an item, so the person filter is retired while the box is ticked.
      state.unassigned = onlyUnassigned.checked;
      personSelect.disabled = state.unassigned;
      if (state.unassigned) personSelect.value = '';
      state.componentId = componentSelect.value;
      state.principalId = personSelect.value;
      void load();
    };
    componentSelect.addEventListener('change', changed);
    personSelect.addEventListener('change', changed);
    onlyUnassigned.addEventListener('change', changed);
    filters.append(componentSelect, personSelect, unassignedLabel);
    filters.hidden = false;
  }

  wrap.append(
    element('p', '这个项目所有还在等待人决定的事项，含指派原因、所属组件、处理人和截止时间。本页只读：不改派、不改组件归属；卡片上的回复入口按当前权限显示。', 'muted decisions-note'),
    filters,
    // The page head is the h1; the cards below are h3, so the list keeps its own h2 between them.
    element('h2', '待决定事项', 'wb-section-title'),
    body,
  );
  body.append(consoleState('正在读取待决定事项', '按当前筛选读取这个项目全量待决定事项。', { tone: 'loading' }));
  const start = async () => {
    const read = load();
    const choices = await api(`/api/repositories/${encodeURIComponent(id)}/responsibilities`).then(data => ({ data, error: null }), error => ({ data: null, error }));
    if (live() && !choices.error) buildFilters(choices.data);
    await read;
  };
  void start().catch(error);
  return [wrap];
}
