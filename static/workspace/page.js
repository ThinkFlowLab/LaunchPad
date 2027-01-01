
function workspaceOverview() {
  const parsed = parseWorkbenchRoute(current.item);
  if (!parsed) return [pageNotFoundState(current.id)];

  const id = current.id, owner = me.id;
  let routeKey = location.hash, { offset } = parsed;
  const { view: viewMode, group } = parsed;
  const isDeliveryView = viewMode === 'delivery';
  const queryParams = new URLSearchParams(routeKey.split('?')[1] || '');
  const scheduledOnly = viewMode === 'tasks' && queryParams.get('trigger') === 'scheduled';
  let searchQuery = viewMode === 'tasks' ? (queryParams.get('q') ?? '').trim().slice(0, 200) : '';
  const size = 10;
  const deliverySize = 20;

  let deliverySearchQuery = isDeliveryView ? (queryParams.get('q') ?? '').trim().slice(0, 200) : '';
  let deliveryHighRisk = isDeliveryView && (queryParams.get('high_risk') === '1' || queryParams.get('filter') === 'high_risk_stale');
  let deliveryConflicted = isDeliveryView && (queryParams.get('conflicted') === '1' || queryParams.get('filter') === 'conflicted');
  let deliveryBotOnly = isDeliveryView && queryParams.get('only_bot') === '1';
  let deliveryIncludeDone = isDeliveryView && (group === 'done' || queryParams.get('include_done') === '1');

  const taskAddress = (key, next = 0, scheduled = scheduledOnly) => {
    const path = key === 'all' && !next ? 'tasks' : key + (next ? '.' + next : '');
    const params = new URLSearchParams();
    if (scheduled) params.set('trigger', 'scheduled');
    if (searchQuery) params.set('q', searchQuery);
    return `#/projects/${id}/overview/${path}${params.size ? '?' + params : ''}`;
  };
  const deliveryAddress = (key, next = 0) => {
    const base = key === 'all' && !next
      ? `#/projects/${id}/overview/delivery-progress`
      : `#/projects/${id}/overview/delivery-progress.${key}${next ? '.' + next : ''}`;
    const params = new URLSearchParams();
    if (deliveryHighRisk) params.set('high_risk', '1');
    if (deliveryConflicted) params.set('conflicted', '1');
    if (deliveryBotOnly) params.set('only_bot', '1');
    if (deliveryIncludeDone && key !== 'done') params.set('include_done', '1');
    if (deliverySearchQuery) params.set('q', deliverySearchQuery);
    return `${base}${params.size ? '?' + params : ''}`;
  };

  const root = element('section', '', 'workspace-overview');
  const alive = () => root.isConnected && me?.id === owner && current?.id === id && current.section === 'overview' && location.hash === routeKey;

  // Three primary tabs: 协作看板, 交付进展, 项目体检 (角色并发视图已合并至 AI 团队 → 角色池；交付指标已收口至公开看板).
  const topBar = element('div', '', 'workbench-top');
  const viewTabs = element('nav', '', 'workbench-tabs');
  viewTabs.setAttribute('aria-label', '项目工作台视图');
  viewTabs.dataset.projectId = id;

  const taskTotalBadge = element('span', '—', 'workbench-tab-count');
  const deliveryTotalBadge = element('span', '', 'workbench-tab-count');
  deliveryTotalBadge.hidden = true;

  const workbenchTab = element('a', '', 'workbench-tab');
  workbenchTab.href = `#/projects/${id}/overview`;
  workbenchTab.dataset.workbenchView = 'workbench';
  const workbenchPendingBadge = element('span', '', 'workbench-tab-count');
  workbenchPendingBadge.hidden = true;
  workbenchTab.append(element('span', '协作看板'), workbenchPendingBadge);
  if (viewMode === 'workbench') workbenchTab.setAttribute('aria-current', 'page');

  const deliveryTab = element('a', '', 'workbench-tab');
  deliveryTab.href = `#/projects/${id}/overview/delivery-progress`;
  deliveryTab.dataset.workbenchView = 'delivery';
  deliveryTab.append(element('span', '交付进展'), deliveryTotalBadge);
  if (isDeliveryView) deliveryTab.setAttribute('aria-current', 'page');

  const healthTab = element('a', '', 'workbench-tab');
  healthTab.href = `#/projects/${id}/overview/health`;
  healthTab.dataset.workbenchView = 'health';
  const summaryScoreBadge = element('span', '', 'workbench-tab-score');
  summaryScoreBadge.hidden = true;
  healthTab.append(element('span', '项目体检'), summaryScoreBadge);
  if (viewMode === 'health') healthTab.setAttribute('aria-current', 'page');

  viewTabs.append(workbenchTab, deliveryTab, healthTab);

  const rightBar = element('div', '', 'workbench-right-bar');
  const liveSummary = element('div', '', 'workbench-live-stats');
  const statRunning = element('span', '正在执行：—', 'workbench-stat');
  const statQueued = element('span', '排队中：—', 'workbench-stat');
  const statSlots = element('span', '项目并发名额：—', 'workbench-stat');
  liveSummary.append(statRunning, statQueued, statSlots);

  const refresh = button('刷新总览', () => void update({ manual: true }), 'quiet');
  const newTaskBtn = element('a', '+ 新建任务', 'button-link btn-primary workbench-new-task');
  newTaskBtn.href = consolePageAddress('new-task', id);
  rightBar.append(liveSummary, refresh, newTaskBtn);
  topBar.append(viewTabs, rightBar);
  root.append(topBar);

  // Internal Issue/PR daily flow (#54), default-collapsed under 交付进展 so the mainline list stays above the fold (#608).
  const objectsFlowFold = element('details', '', 'wb-objects-flow-fold');
  objectsFlowFold.dataset.testid = 'objects-flow-fold';
  const objectsFlowSummary = element('summary', '', 'wb-objects-flow-summary');
  objectsFlowSummary.append(
    element('span', 'Issue 与 PR 趋势统计', 'wb-objects-flow-summary-title'),
    element('span', '默认收起 · 展开查看近 7/30/90 天新增、合入与存量趋势', 'muted wb-objects-flow-summary-hint'),
  );

  const objectsFlow = element('section', '', 'wb-objects-flow');
  objectsFlow.dataset.testid = 'objects-flow-stats';
  objectsFlow.setAttribute('aria-label', 'Issue 与 PR 统计');
  const flowHead = element('div', '', 'wb-objects-flow-head');
  flowHead.append(element('h2', 'Issue 与 PR 统计', 'wb-objects-flow-title'));
  const flowRanges = element('div', '', 'wb-objects-flow-ranges');
  flowRanges.setAttribute('role', 'group');
  flowRanges.setAttribute('aria-label', '统计时间范围');
  let flowWindow = '30d';
  const flowRangeButtons = new Map();
  for (const [key, label] of [['7d', '近 7 天'], ['30d', '近 30 天'], ['90d', '近 90 天'], ['all', '全部']]) {
    const btn = button(label, () => {
      if (flowWindow === key) return;
      flowWindow = key;
      for (const [k, node] of flowRangeButtons) node.setAttribute('aria-pressed', String(k === flowWindow));
      void loadFlow();
    }, 'quiet wb-objects-flow-range');
    btn.dataset.flowWindow = key;
    btn.setAttribute('aria-pressed', String(key === flowWindow));
    flowRangeButtons.set(key, btn);
    flowRanges.append(btn);
  }
  flowHead.append(flowRanges);
  const flowStatus = note('展开后加载 Issue 与 PR 趋势统计…');
  flowStatus.classList.add('wb-objects-flow-status');
  flowStatus.setAttribute('role', 'status');
  const flowCards = element('div', '', 'wb-objects-flow-cards');
  const makeFlowGroup = (kind, title, specs) => {
    const grp = element('div', '', 'wb-objects-flow-group');
    grp.dataset.flowGroup = kind;
    grp.append(element('h3', title, 'wb-objects-flow-group-title'));
    const stats = element('div', '', 'wb-objects-flow-stats');
    for (const [key, label] of specs) {
      const tile = element('div', '', 'wb-objects-flow-stat');
      tile.dataset.flowStatTile = `${kind}:${key}`;
      const value = element('strong', '—');
      value.dataset.flowStat = `${kind}:${key}`;
      tile.append(element('span', label), value);
      stats.append(tile);
    }
    grp.append(stats);
    return grp;
  };
  flowCards.append(
    makeFlowGroup('issues', 'Issue', [['opened', '新增'], ['closed', '关闭'], ['open', '存量']]),
    makeFlowGroup('prs', 'PR', [['opened', '新增'], ['merged', '合入'], ['closed_unmerged', '关闭未合入'], ['open', '存量']]),
  );
  const flowNote = element('p', '', 'wb-objects-flow-note');
  objectsFlow.append(flowHead, flowStatus, flowCards, flowNote);
  objectsFlowFold.append(objectsFlowSummary, objectsFlow);
  objectsFlowFold.addEventListener('toggle', () => {
    if (objectsFlowFold.open && !flowLoadedAt) void loadFlow();
  });

  // Drill-down bar for full task list route (overview/tasks) with direct return to 协作看板 and AI 团队 → 角色池.
  const drillBar = element('div', '', 'wb-drill-bar');
  drillBar.hidden = viewMode !== 'tasks';
  const backToOverview = element('a', '← 返回协作看板', 'wb-drill-back');
  backToOverview.href = `#/projects/${id}/overview`;
  const drillNav = element('nav', '', 'wb-objects-switch');
  drillNav.setAttribute('aria-label', '执行详情视图');
  const drillTasksLink = element('a', '', 'wb-objects-btn');
  drillTasksLink.href = `#/projects/${id}/overview/tasks`;
  drillTasksLink.dataset.workbenchView = 'tasks';
  drillTasksLink.append(element('span', '全部任务表'), taskTotalBadge);
  if (viewMode === 'tasks') drillTasksLink.setAttribute('aria-current', 'page');
  const drillPoolLink = element('a', '角色池 →', 'wb-objects-btn');
  drillPoolLink.href = `#/projects/${id}/ai/roles`;
  drillNav.append(drillTasksLink, drillPoolLink);
  drillBar.append(backToOverview, drillNav);

  if (viewMode === 'tasks') root.append(drillBar);

  // Filter pills (rendered in Task View, and kept in DOM with counts updated so deep links & tests work seamlessly)
  const metrics = element('nav', '', 'workspace-metrics workbench-filter-pills');
  metrics.setAttribute('aria-label', '项目任务范围');
  const numbers = new Map();
  for (const [key, caption] of workspaceTaskGroups) {
    const a = element('a', '', 'workbench-filter-pill');
    a.href = taskAddress(key, 0);
    a.dataset.taskGroup = key;
    if (viewMode === 'tasks' && key === group) a.setAttribute('aria-current', 'page');
    const count = element('strong', '—');
    a.append(element('span', caption), count);
    numbers.set(key, count);
    metrics.append(a);
  }
  const scheduledFilter = button('', () => {
    location.hash = taskAddress(group, 0, !scheduledOnly);
  }, 'quiet workbench-filter-pill');
  const scheduledCount = element('strong', '—');
  scheduledFilter.append(element('span', '定时触发'), scheduledCount);
  scheduledFilter.setAttribute('aria-pressed', String(scheduledOnly));
  metrics.append(scheduledFilter);

  let searchTimer = null;
  const searchInput = element('input', '', 'workbench-task-search');
  searchInput.type = 'search';
  searchInput.value = searchQuery;
  searchInput.placeholder = '搜索任务简介、Issue 或 PR 编号…';
  searchInput.setAttribute('aria-label', '搜索任务');
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      const query = searchInput.value.trim().slice(0, 200);
      if (!alive() || query === searchQuery) return;
      searchQuery = query;
      offset = 0;
      // Keep links and task-detail returns on the same query without remounting the search input.
      routeKey = taskAddress(group);
      history.replaceState(history.state, '', routeKey);
      for (const link of metrics.querySelectorAll('[data-task-group]')) link.href = taskAddress(link.dataset.taskGroup);
      paging.replaceChildren();
      delete paging.dataset.pageKey;
      signature = '';
      void tasks();
    }, 180);
  });

  const taskToolbar = element('div', '', 'workbench-task-toolbar');
  taskToolbar.append(metrics, searchInput);

  // Collaboration Workbench Section (default view: overview)
  const workbenchSection = element('section', '', 'workbench-collab-section');
  workbenchSection.dataset.testid = 'project-collaboration-workbench';
  workbenchSection.hidden = viewMode !== 'workbench';

  // Project Checkup (formerly AI Evaluation & Roadmap) Section (#1564, overview/health & legacy overview/summary)
  const summarySection = element('section', '', 'workbench-summary-section');
  summarySection.dataset.testid = 'project-caretaking-overview';
  summarySection.hidden = viewMode !== 'health';

  // Task View Section
  const taskSection = element('section', '', 'workbench-task-section');
  taskSection.hidden = viewMode !== 'tasks';
  taskSection.append(element('h2', '全部任务列表', 'sr-only'));
  const taskStatus = note('正在读取完整任务范围…');
  taskStatus.classList.add('workspace-task-status');
  taskStatus.setAttribute('role', 'status');
  const taskHead = element('div', '', 'workbench-task-head');
  taskHead.append(
    element('span', '任务简介与关联对象'),
    element('span', '当前状态'),
    element('span', '角色流转情况（框图）'),
    element('span', '更新'),
  );
  const rows = element('div', '', 'workspace-task-rows');
  const paging = element('nav', '', 'console-inbox-paging');
  paging.setAttribute('aria-label', '总览任务分页');
  taskSection.append(taskToolbar, taskStatus, taskHead, rows, paging);

  // Unified Delivery Progress Section (#608 Step 2): one thing per row (Issue -> PR -> Gate -> Review -> Merge)
  const deliverySection = element('section', '', 'workbench-delivery-section');
  deliverySection.dataset.testid = 'project-delivery-progress';
  deliverySection.hidden = !isDeliveryView;
  deliverySection.append(element('h2', '交付进展', 'sr-only'));

  const deliveryPills = element('nav', '', 'workspace-metrics workbench-filter-pills');
  deliveryPills.setAttribute('aria-label', '交付主线分组筛选');
  const deliveryCounts = new Map();
  for (const [key, caption] of DELIVERY_BUCKET_GROUPS) {
    const a = element('a', '', 'workbench-filter-pill');
    a.href = deliveryAddress(key, 0);
    a.dataset.deliveryBucket = key;
    if (isDeliveryView && key === group) a.setAttribute('aria-current', 'page');
    const count = element('strong', '—');
    a.append(element('span', caption), count);
    deliveryCounts.set(key, count);
    deliveryPills.append(a);
  }

  const syncDeliveryUrl = () => {
    const nextUrl = deliveryAddress(group, offset);
    if (typeof history !== 'undefined' && typeof history.replaceState === 'function') {
      try { history.replaceState(history.state, '', nextUrl); } catch {}
    }
    if (location.hash === nextUrl) routeKey = nextUrl;
    for (const a of deliveryPills.querySelectorAll('[data-delivery-bucket]')) {
      a.href = deliveryAddress(a.dataset.deliveryBucket, 0);
    }
  };

  let deliverySearchTimer = null;
  const deliverySearchInput = element('input', '', 'workbench-task-search');
  deliverySearchInput.type = 'search';
  deliverySearchInput.value = deliverySearchQuery;
  deliverySearchInput.placeholder = '搜索 Issue / PR 编号或标题…';
  deliverySearchInput.setAttribute('aria-label', '搜索交付事项');
  deliverySearchInput.addEventListener('input', () => {
    clearTimeout(deliverySearchTimer);
    deliverySearchTimer = setTimeout(() => {
      const nextQ = deliverySearchInput.value.trim().slice(0, 200);
      if (!alive() || nextQ === deliverySearchQuery) return;
      deliverySearchQuery = nextQ;
      offset = 0;
      syncDeliveryUrl();
      delete deliveryPaging.dataset.pageKey;
      deliverySignature = '';
      void loadDelivery();
    }, 180);
  });

  const deliveryHighRiskCount = element('strong', '0');
  const deliveryHighRiskBtn = button('', () => {
    deliveryHighRisk = !deliveryHighRisk;
    deliveryHighRiskBtn.setAttribute('aria-pressed', String(deliveryHighRisk));
    offset = 0;
    syncDeliveryUrl();
    delete deliveryPaging.dataset.pageKey;
    deliverySignature = '';
    void loadDelivery();
  }, 'quiet workbench-filter-pill');
  deliveryHighRiskBtn.dataset.deliveryFilter = 'high_risk';
  deliveryHighRiskBtn.dataset.prFilter = 'high_risk_stale';
  deliveryHighRiskBtn.setAttribute('aria-pressed', String(deliveryHighRisk));
  deliveryHighRiskBtn.append(element('span', '高风险超 24h'), deliveryHighRiskCount);

  const deliveryConflictCount = element('strong', '0');
  const deliveryConflictBtn = button('', () => {
    deliveryConflicted = !deliveryConflicted;
    deliveryConflictBtn.setAttribute('aria-pressed', String(deliveryConflicted));
    offset = 0;
    syncDeliveryUrl();
    delete deliveryPaging.dataset.pageKey;
    deliverySignature = '';
    void loadDelivery();
  }, 'quiet workbench-filter-pill');
  deliveryConflictBtn.dataset.deliveryFilter = 'conflicted';
  deliveryConflictBtn.dataset.prFilter = 'conflicted';
  deliveryConflictBtn.setAttribute('aria-pressed', String(deliveryConflicted));
  deliveryConflictBtn.append(element('span', '有冲突'), deliveryConflictCount);

  const deliveryBotLabel = element('label', '', 'workbench-issue-closed-check');
  const deliveryBotCheck = document.createElement('input');
  deliveryBotCheck.type = 'checkbox';
  deliveryBotCheck.checked = deliveryBotOnly;
  deliveryBotCheck.addEventListener('change', () => {
    deliveryBotOnly = deliveryBotCheck.checked;
    offset = 0;
    syncDeliveryUrl();
    delete deliveryPaging.dataset.pageKey;
    deliverySignature = '';
    void loadDelivery();
  });
  deliveryBotLabel.append(deliveryBotCheck, document.createTextNode('仅 Bot PR'));

  const deliveryDoneLabel = element('label', '', 'workbench-issue-closed-check');
  const deliveryDoneCheck = document.createElement('input');
  deliveryDoneCheck.type = 'checkbox';
  deliveryDoneCheck.checked = deliveryIncludeDone;
  deliveryDoneCheck.disabled = group === 'done';
  deliveryDoneCheck.addEventListener('change', () => {
    deliveryIncludeDone = deliveryDoneCheck.checked;
    offset = 0;
    syncDeliveryUrl();
    delete deliveryPaging.dataset.pageKey;
    deliverySignature = '';
    void loadDelivery();
  });
  deliveryDoneLabel.append(deliveryDoneCheck, document.createTextNode('含已完成'));

  const deliveryControls = element('div', '', 'workbench-issue-controls dm-controls');
  deliveryControls.append(deliverySearchInput, deliveryHighRiskBtn, deliveryConflictBtn, deliveryBotLabel, deliveryDoneLabel);

  const deliveryToolbar = element('div', '', 'workbench-task-toolbar dm-toolbar');
  deliveryToolbar.append(deliveryPills, deliveryControls);

  const deliveryStatus = note('正在读取交付进展…');
  deliveryStatus.classList.add('workspace-issue-status');
  deliveryStatus.setAttribute('role', 'status');

  const requiredChecksHint = element('div', '', 'dm-required-hint');
  requiredChecksHint.dataset.testid = 'delivery-required-checks-hint';
  requiredChecksHint.hidden = true;
  const hintCopy = element('span', '当前项目尚未配置必需检查，门禁阶段无法自动确认是否满足仓库合入条件。');
  const hintLink = element('a', '配置必需检查 →', 'dm-inline-detail-link');
  hintLink.href = `#/projects/${id}/basic?focus=required-checks`;
  requiredChecksHint.append(hintCopy, hintLink);

  const deliveryHead = element('div', '', 'dm-list-head');
  deliveryHead.append(
    element('span', '交付事项（Issue / PR）'),
    element('span', '五阶段交付主线'),
    element('span', '当前状态 · 卡点 · 轮到谁'),
    element('span', '操作'),
  );
  const deliveryRows = element('div', '', 'dm-list-rows');
  const deliveryPaging = element('nav', '', 'console-inbox-paging');
  deliveryPaging.setAttribute('aria-label', '交付进展分页');
  deliverySection.append(deliveryToolbar, deliveryStatus, requiredChecksHint, deliveryHead, deliveryRows, deliveryPaging, objectsFlowFold);

  // Compact Workbench Footer (quick links + honest environment status)
  const footer = element('footer', '', 'workbench-footer');
  const healthStatus = note('正在读取环境记录…');
  healthStatus.className = 'muted workspace-health-status';
  healthStatus.setAttribute('role', 'status');
  const quickLinks = element('div', '', 'workbench-quick-links');
  const footerLinkSpec = [
    ['角色池 →', `#/projects/${id}/ai/roles`],
    ['全部任务 →', `#/projects/${id}/overview/tasks`],
    ['必需检查配置 →', `#/projects/${id}/basic?focus=required-checks`],
    ['公开看板设置 →', `#/projects/${id}/integrations?tab=board`],
    ['角色与并发配置 →', `#/projects/${id}/roles`],
    ['待处理中心 →', consolePageAddress('inbox', id)],
    ['项目电脑状态 →', `#/projects/${id}/machine`],
  ];
  let boardQuickLink = null;
  for (const [label, href] of footerLinkSpec) {
    const a = element('a', label, 'workbench-quick-link');
    a.href = href;
    if (href === `#/projects/${id}/integrations?tab=board`) boardQuickLink = a;
    quickLinks.append(a);
  }
  footer.append(healthStatus, quickLinks);

  root.append(
    ...(viewMode === 'workbench' ? [workbenchSection] : []),
    ...(isDeliveryView ? [deliverySection] : []),
    ...(viewMode === 'health' ? [summarySection] : []),
    ...(viewMode === 'tasks' ? [taskSection] : []),
    footer,
  );

  let pending = false, lastTasks = null, lastDelivery = null, lastHealth = null;
  let signature = '', deliverySignature = '', taskReqSeq = 0, deliveryReqSeq = 0;
  let latestDeliveryList = [];
  let flowReqSeq = 0, flowLoadedAt = null;
  const expandedDelivery = new Set();
  const deliveryDetails = new Map();
  const deliveryDetailLoading = new Set();
  const deliveryDetailErrors = new Map();

  const rowKey = row => JSON.stringify([row.id, row.repository_id, row.kind, row.object_number, row.target, row.status, row.priority, row.summary, row.error_code, row.updated_at, row.external, row.role_flow]);

  const expired = (node, err, time) => {
    node.classList.add('view-error'); node.setAttribute('role', 'alert');
    node.textContent = `${readErrorText(err)}。${time ? '保留上次成功数据（' + timestamp(time) + '），可能已过期。' : '暂时无法判断，不显示为零或正常。'}可用“刷新总览”重试。`;
  };
  const revoke = err => {
    if (![401, 403, 404].includes(err?.status) || !alive()) return false;
    $('project-page').replaceChildren(consoleState('项目访问已变化', '无法继续读取这个项目，请重新加载当前授权。', { tone: 'error', retry: () => start().catch(error) }));
    current = { id, unavailable: err.status === 404 ? 'missing' : err.status === 401 ? 'login' : 'forbidden' };
    repositories = repositories.filter(repo => String(repo.id) !== String(id));
    syncConsoleShell(); return true;
  };

  async function loadRoleBoard() {
    try {
      const board = await api(`/api/repositories/${id}/role-board`);
      if (!alive()) return;
      newTaskBtn.hidden = board.can_write_tasks === false;

      const visibleRoles = (board.roles || []).filter(r => r.enabled);
      const activeRoleCount = visibleRoles.filter(r => (r.running || []).some(run => !run.delegated_active)).length;
      const queuedTaskCount = board.project?.queued_tasks ?? 0;
      const capacityWaitingCount = board.project?.capacity_waiting_tasks ?? 0;
      const runningSlots = board.project?.running_tasks ?? 0;
      const projectConcurrency = board.project?.task_concurrency ?? null;
      const maxSlots = projectConcurrency ?? '—';
      statRunning.textContent = `正在执行：${activeRoleCount} 个角色`;
      statQueued.textContent = capacityWaitingCount > 0
        ? `排队中：${queuedTaskCount} 项（另 ${capacityWaitingCount} 项等并发名额）`
        : `排队中：${queuedTaskCount} 项`;
      statSlots.textContent = `项目并发名额：${runningSlots} / ${maxSlots}`;
    } catch (err) {
      if (!alive() || revoke(err)) return;
    }
  }

  async function tasks() {
    const req = ++taskReqSeq;
    if (viewMode === 'tasks') rows.setAttribute('aria-busy', 'true');
    try {
      const params = new URLSearchParams({
        repository_id: id,
        summary: '1',
        group,
        limit: viewMode === 'tasks' ? String(size) : '1',
        offset: viewMode === 'tasks' ? String(offset) : '0',
      });
      if (viewMode === 'tasks') {
        params.set('flow', '1');
        if (scheduledOnly) params.set('trigger', 'scheduled');
        else params.set('scheduled_count', '1');
        if (searchQuery) params.set('q', searchQuery);
      }
      const data = await api('/api/tasks?' + params);
      if (!alive() || req !== taskReqSeq) return;
      lastTasks = data.summary.sampled_at;
      taskTotalBadge.textContent = String(data.project_total ?? data.summary.all ?? '—');
      for (const [key, count] of numbers) {
        const val = key === 'completed' ? (data.completed_count ?? 0) : data.summary[key];
        count.textContent = String(val ?? 0);
      }
      if (viewMode !== 'tasks') return;

      taskStatus.classList.remove('view-error');
      taskStatus.setAttribute('role', 'status');
      const total = group === 'completed' ? (data.completed_count ?? 0) : data.summary[group];
      scheduledCount.textContent = String((scheduledOnly ? total : data.scheduled_count) ?? '—');
      taskStatus.textContent = `${total} 项任务记录 · ${data.tasks.length ? `显示 ${offset + 1}–${offset + data.tasks.length} 项 · ` : ''}更新于 ${timestamp(lastTasks)}`;

      const nextSignature = JSON.stringify(data.tasks.map(rowKey));
      if (signature !== nextSignature || !rows.childElementCount) {
        signature = nextSignature;
        const focusedTask = rows.contains(document.activeElement) ? document.activeElement.dataset.attentionTask : null;
        const old = new Map([...rows.children].filter(node => node.dataset.taskId).map(node => [node.dataset.taskId, node]));
        if (!data.tasks.length) {
          rows.replaceChildren(consoleState(
            offset ? '本页已没有任务' : (searchQuery ? '没有匹配搜索条件的任务' : '当前范围没有任务'),
            offset ? '任务状态可能已变化，可返回上一页。' : '这里没有匹配的任务记录，不代表环境、CI 或其他范围全部正常。',
          ));
        } else {
          const wanted = data.tasks.map(row => {
            const key = rowKey(row), existing = old.get(row.id);
            if (existing?.taskSignature === key) return existing;
            const node = renderWorkbenchTaskRow(row);
            node.taskSignature = key;
            return node;
          });
          wanted.forEach((node, index) => { if (rows.children[index] !== node) rows.insertBefore(node, rows.children[index] || null); });
          [...rows.children].filter(node => !wanted.includes(node)).forEach(node => node.remove());
        }
        if (focusedTask) rows.querySelector(`[data-attention-task="${CSS.escape(focusedTask)}"]`)?.focus({ preventScroll: true });
      } else {
        refreshWorkbenchTimes(rows);
      }
      if (typeof tryRestoreTaskReturn === 'function') tryRestoreTaskReturn({ settle: true });

      const hasNext = offset + data.tasks.length < total, pageKey = `${group}:${offset}:${hasNext}`;
      if (paging.dataset.pageKey !== pageKey) {
        paging.dataset.pageKey = pageKey; paging.replaceChildren();
        if (offset) paging.append(consoleLink(taskAddress(group, Math.max(0, offset - size)), '上一页'));
        if (hasNext) paging.append(consoleLink(taskAddress(group, offset + size), '下一页'));
      }
    } catch (err) {
      if (!alive() || req !== taskReqSeq || revoke(err)) return;
      expired(taskStatus, err, lastTasks);
    } finally { if (req === taskReqSeq) rows.removeAttribute('aria-busy'); }
  }

  async function loadFlow() {
    const req = ++flowReqSeq;
    objectsFlow.setAttribute('aria-busy', 'true');
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(id)}/pr-metrics/issue-pr-flow?window=${encodeURIComponent(flowWindow)}`);
      if (!alive() || req !== flowReqSeq) return;
      flowLoadedAt = data.generated_at || null;
      const setBlock = (kind, block, keys) => {
        for (const key of keys) {
          const node = objectsFlow.querySelector(`[data-flow-stat="${kind}:${key}"]`);
          if (node) node.textContent = block?.available ? String(block[key] ?? 0) : '—';
        }
      };
      setBlock('issues', data.issues, ['opened', 'closed', 'open']);
      setBlock('prs', data.prs, ['opened', 'merged', 'closed_unmerged', 'open']);
      const rangeLabel = { '7d': '近 7 天', '30d': '近 30 天', '90d': '近 90 天', all: '全部' }[data.window] || data.window;
      const availability = !data.issues?.available && !data.prs?.available
        ? '暂无 Issue/PR 统计数据（等待 webhook 或历史回填）'
        : (data.complete ? '历史数据已回填' : '历史回填中，较早日期数量可能偏少');
      flowStatus.classList.remove('view-error');
      flowStatus.setAttribute('role', 'status');
      flowStatus.textContent = `${rangeLabel} · 按 UTC 日期统计 · ${availability} · 更新于 ${timestamp(flowLoadedAt)}`;
      flowNote.textContent = '存量按每个 Issue/PR 当前的创建和关闭时间回推；关闭后重开的从创建起算开放；合入的 PR 不计入「关闭未合入」。';
    } catch (err) {
      if (!alive() || req !== flowReqSeq || revoke(err)) return;
      expired(flowStatus, err, flowLoadedAt);
    } finally { if (req === flowReqSeq) objectsFlow.removeAttribute('aria-busy'); }
  }

  function renderDeliveryListNodes() {
    const focusedToggle = deliveryRows.contains(document.activeElement) ? document.activeElement.dataset?.deliveryToggle : null;
    if (!latestDeliveryList.length) {
      const hasFilter = Boolean(deliverySearchQuery || deliveryHighRisk || deliveryConflicted || deliveryBotOnly || group !== 'all');
      deliveryRows.replaceChildren(consoleState(
        offset ? '本页已没有交付事项' : (hasFilter ? '没有匹配筛选条件的交付事项' : '当前没有进行中的交付事项'),
        offset ? '交付状态可能已变化，可返回上一页。' : '这里只统计系统已接收事件或任务关联过的 Issue 与 PR；没有条目不代表仓库没有开放对象。',
      ));
      return;
    }
    deliveryRows.replaceChildren(...latestDeliveryList.map(item => {
      const key = `${item.object_type}:${item.number}`;
      return renderDeliveryProgressRow(item, {
        expanded: expandedDelivery.has(key),
        detail: deliveryDetails.get(key) || null,
        loading: deliveryDetailLoading.has(key),
        err: deliveryDetailErrors.get(key) || null,
        onToggle: toggleDeliveryChain,
      });
    }));
    if (focusedToggle) deliveryRows.querySelector(`[data-delivery-toggle="${CSS.escape(focusedToggle)}"]`)?.focus({ preventScroll: true });
  }

  async function toggleDeliveryChain(key, item) {
    if (expandedDelivery.has(key)) {
      expandedDelivery.delete(key);
      renderDeliveryListNodes();
      return;
    }
    expandedDelivery.add(key);
    deliveryDetailLoading.add(key);
    deliveryDetailErrors.delete(key);
    renderDeliveryListNodes();
    try {
      const detail = await api(`/api/board/delivery-progress/${encodeURIComponent(id)}/${item.object_type}/${item.number}`);
      if (!alive()) return;
      deliveryDetails.set(key, detail);
    } catch (err) {
      if (!alive() || revoke(err)) return;
      deliveryDetailErrors.set(key, err);
    } finally {
      deliveryDetailLoading.delete(key);
      if (alive() && isDeliveryView) renderDeliveryListNodes();
    }
  }

  async function loadDelivery({ refreshExpanded = false } = {}) {
    const req = ++deliveryReqSeq;
    if (isDeliveryView) deliveryRows.setAttribute('aria-busy', 'true');
    try {
      const params = new URLSearchParams({
        repository_id: id,
        bucket: isDeliveryView ? group : 'all',
        limit: isDeliveryView ? String(deliverySize) : '1',
        offset: isDeliveryView ? String(offset) : '0',
      });
      if (isDeliveryView && deliveryIncludeDone) params.set('include_done', '1');
      if (isDeliveryView && deliveryBotOnly) params.set('only_bot', '1');
      if (isDeliveryView && deliveryHighRisk) params.set('high_risk', '1');
      if (isDeliveryView && deliveryConflicted) params.set('conflicted', '1');
      if (isDeliveryView && deliverySearchQuery) params.set('q', deliverySearchQuery);

      const data = await api('/api/board/delivery-progress?' + params);
      if (!alive() || req !== deliveryReqSeq) return;
      lastDelivery = data.sampled_at;
      const allCount = data.counts?.all;
      if (Number.isSafeInteger(allCount)) {
        deliveryTotalBadge.textContent = String(allCount);
        deliveryTotalBadge.hidden = false;
      }
      for (const [key, count] of deliveryCounts) count.textContent = String(data.counts?.[key] ?? 0);
      deliveryHighRiskCount.textContent = String(data.counts?.high_risk_stale ?? 0);
      deliveryConflictCount.textContent = String(data.counts?.conflicted ?? 0);
      if (!isDeliveryView) return;

      requiredChecksHint.hidden = data.required_checks_configured !== false;
      deliveryStatus.classList.remove('view-error');
      deliveryStatus.setAttribute('role', 'status');
      const total = data.total ?? 0;
      const shown = data.items?.length ? `显示 ${offset + 1}–${offset + data.items.length} 项 · ` : '';
      deliveryStatus.textContent = `${total} 项交付主线 · 需人工 ${data.counts?.needs_human ?? 0} · bot 处理中 ${data.counts?.bot_working ?? 0} · 等 CI/队列 ${data.counts?.waiting_ci_or_queue ?? 0} · 已完成 ${data.counts?.done ?? 0} · ${shown}更新于 ${timestamp(lastDelivery)}`;

      const nextSig = JSON.stringify(data.items || []);
      if (deliverySignature !== nextSig || !deliveryRows.childElementCount) {
        deliverySignature = nextSig;
        latestDeliveryList = data.items || [];
        renderDeliveryListNodes();
      } else {
        refreshWorkbenchTimes(deliveryRows);
      }

      if (refreshExpanded && expandedDelivery.size) {
        for (const item of latestDeliveryList) {
          const key = `${item.object_type}:${item.number}`;
          if (!expandedDelivery.has(key)) continue;
          api(`/api/board/delivery-progress/${encodeURIComponent(id)}/${item.object_type}/${item.number}`)
            .then(detail => {
              if (!alive() || !expandedDelivery.has(key)) return;
              deliveryDetails.set(key, detail);
              renderDeliveryListNodes();
            })
            .catch(() => {});
        }
      }

      const hasNext = Boolean(data.has_more);
      const pageKey = `delivery:${group}:${offset}:${hasNext}:${deliveryHighRisk}:${deliveryConflicted}:${deliveryBotOnly}:${deliveryIncludeDone}:${deliverySearchQuery}`;
      if (deliveryPaging.dataset.pageKey !== pageKey) {
        deliveryPaging.dataset.pageKey = pageKey;
        deliveryPaging.replaceChildren();
        if (offset) deliveryPaging.append(consoleLink(deliveryAddress(group, Math.max(0, offset - deliverySize)), '上一页'));
        if (hasNext) deliveryPaging.append(consoleLink(deliveryAddress(group, offset + deliverySize), '下一页'));
      }
    } catch (err) {
      if (!alive() || req !== deliveryReqSeq || revoke(err)) return;
      expired(deliveryStatus, err, lastDelivery);
    } finally { if (req === deliveryReqSeq) deliveryRows.removeAttribute('aria-busy'); }
  }

  async function environment() {
    try {
      const [data, repo] = await Promise.all([api(`/api/environments/${id}`), api(`/api/repositories/${id}`)]);
      if (!alive()) return;
      lastHealth = new Date().toISOString();
      healthStatus.classList.remove('view-error');
      healthStatus.setAttribute('role', 'status');
      const env = data.environment;
      const envStateLabel = states[env.state]?.[0] || env.state || '未知';
      healthStatus.textContent = `项目配置：${repo.policy.enabled ? '已启用' : '已停用'} · 项目电脑：${envStateLabel} · 记录读取于 ${timestamp(lastHealth)}（环境就绪不代表任务或 CI 成功）。`;
    } catch (err) {
      if (!alive() || revoke(err)) return;
      expired(healthStatus, err, lastHealth);
    }
  }

  const applyLiveCapacity = live => {
    if (!live) return;
    const running = Number(live.running ?? 0);
    const queued = Number(live.queued ?? 0);
    const slots = live.slots ?? '—';
    statRunning.textContent = `正在执行：${running} 项任务`;
    statQueued.textContent = `排队中：${queued} 项`;
    statSlots.textContent = `项目并发名额：${running} / ${slots}`;
  };

  const applyPublicBoardLink = url => {
    if (!boardQuickLink) return;
    const target = typeof deliveryEntryTarget === 'function'
      ? deliveryEntryTarget(id, url, { tab: 'overview', fallback: 'board_settings' })
      : { href: `#/projects/${id}/integrations?tab=board`, external: false };
    boardQuickLink.href = target.href;
    boardQuickLink.textContent = target.external ? '公开看板 →' : '公开看板设置 →';
    if (target.external) {
      boardQuickLink.target = '_blank';
      boardQuickLink.rel = 'noopener';
    } else {
      boardQuickLink.removeAttribute('target');
      boardQuickLink.removeAttribute('rel');
    }
  };

  const workbenchCtrl = viewMode === 'workbench' && typeof createCollaborationWorkbenchController === 'function'
    ? createCollaborationWorkbenchController({
        repositoryId: id,
        container: workbenchSection,
        alive,
        onRevoke: revoke,
        onLiveCapacity: applyLiveCapacity,
        onPendingBadge: n => {
          if (n > 0) {
            workbenchPendingBadge.textContent = String(n);
            workbenchPendingBadge.hidden = false;
          } else {
            workbenchPendingBadge.textContent = '';
            workbenchPendingBadge.hidden = true;
          }
        },
        onPublicBoardUrl: applyPublicBoardLink,
        onCanWriteTasks: writable => { newTaskBtn.hidden = !writable; },
      })
    : null;

  const publicBoard = viewMode === 'health'
    ? createOverviewPublicBoard({ repositoryId: id, alive, onRevoke: revoke })
    : null;
  if (publicBoard) {
    root.insertBefore(publicBoard.section, summarySection);
  }

  const summaryCtrl = viewMode === 'health' && typeof createCaretakingOverviewController === 'function'
    ? createCaretakingOverviewController({
        repositoryId: id,
        container: summarySection,
        alive,
        onRevoke: revoke,
        onLiveCapacity: applyLiveCapacity,
        onPublicBoardUrl: applyPublicBoardLink,
        onSummaryBadge: text => {
          if (text && text !== '—') {
            summaryScoreBadge.textContent = text;
            summaryScoreBadge.hidden = false;
          } else {
            summaryScoreBadge.textContent = '';
            summaryScoreBadge.hidden = true;
          }
        },
      })
    : null;

  let initialLoaded = false;

  async function update({ manual = false } = {}) {
    if (!alive() || pending) return;
    pending = true; refresh.disabled = true;
    try {
      if (viewMode === 'workbench' && workbenchCtrl) {
        if (!initialLoaded || manual) {
          initialLoaded = true;
          await Promise.all([workbenchCtrl.loadFull(), environment()]);
        } else {
          // 5s background poll in workbench mode strictly hits ONLY GET /api/repositories/:id/workbench/status.
          await workbenchCtrl.pollStatus();
        }
      } else if (viewMode === 'health' && summaryCtrl) {
        if (!initialLoaded || manual) {
          initialLoaded = true;
          await Promise.all([summaryCtrl.loadFull(), publicBoard.load(), loadRoleBoard(), environment()]);
        } else {
          // 5s background poll in health mode strictly hits ONLY GET /api/repositories/:id/overview/status (zero disk JSON IO).
          await summaryCtrl.pollStatus();
        }
      } else if (isDeliveryView) {
        initialLoaded = true;
        const jobs = [loadDelivery({ refreshExpanded: manual }), loadRoleBoard(), environment()];
        if (objectsFlowFold.open) jobs.push(loadFlow());
        await Promise.all(jobs);
      } else {
        initialLoaded = true;
        await Promise.all([tasks(), loadRoleBoard(), environment()]);
      }
    } finally { pending = false; refresh.disabled = false; }
  }

  const poll = async () => { if (!alive()) return; if (!document.hidden) await update(); if (alive()) setTimeout(poll, 5000); };
  queueMicrotask(() => void poll());
  return [root];
}
