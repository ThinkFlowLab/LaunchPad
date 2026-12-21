
function workspaceOverview() {
  const parsed = parseWorkbenchRoute(current.item);
  if (!parsed) return [pageNotFoundState(current.id)];

  const id = current.id, owner = me.id;
  let routeKey = location.hash, { offset } = parsed;
  const { view: viewMode, subview, group } = parsed;
  const isIssuesView = viewMode === 'objects' && subview === 'issues';
  const isPrsView = viewMode === 'objects' && subview === 'prs';
  const taskParams = new URLSearchParams(routeKey.split('?')[1]);
  const scheduledOnly = viewMode === 'tasks' && taskParams.get('trigger') === 'scheduled';
  let searchQuery = viewMode === 'tasks' ? (taskParams.get('q') ?? '').trim().slice(0, 200) : '';
  const size = 10;
  const issueSize = 20;
  const prSize = 20;
  const taskAddress = (key, next = 0, scheduled = scheduledOnly) => {
    const path = key === 'all' && !next ? 'tasks' : key + (next ? '.' + next : '');
    const params = new URLSearchParams();
    if (scheduled) params.set('trigger', 'scheduled');
    if (searchQuery) params.set('q', searchQuery);
    return `#/projects/${id}/overview/${path}${params.size ? '?' + params : ''}`;
  };
  const issueAddress = (key, next = 0) => key === 'all' && !next
    ? `#/projects/${id}/overview/issues`
    : `#/projects/${id}/overview/issues.${key}${next ? '.' + next : ''}`;
  const prAddress = (key, next = 0) => key === 'all' && !next
    ? `#/projects/${id}/overview/prs`
    : `#/projects/${id}/overview/prs.${key}${next ? '.' + next : ''}`;

  const root = element('section', '', 'workspace-overview');
  const alive = () => root.isConnected && me?.id === owner && current?.id === id && current.section === 'overview' && location.hash === routeKey;

  // Five primary tabs: 协作看板, 角色视图, Issue 与 PR, 交付指标, 项目体检.
  const topBar = element('div', '', 'workbench-top');
  const viewTabs = element('nav', '', 'workbench-tabs');
  viewTabs.setAttribute('aria-label', '项目工作台视图');
  viewTabs.dataset.projectId = id;

  const roleCountBadge = element('span', '', 'workbench-tab-count');
  roleCountBadge.hidden = true;
  const taskTotalBadge = element('span', '—', 'workbench-tab-count');
  const issueTotalBadge = element('span', '—', 'workbench-tab-count');
  const prTotalBadge = element('span', '—', 'workbench-tab-count');

  const workbenchTab = element('a', '', 'workbench-tab');
  workbenchTab.href = `#/projects/${id}/overview`;
  workbenchTab.dataset.workbenchView = 'workbench';
  const workbenchPendingBadge = element('span', '', 'workbench-tab-count');
  workbenchPendingBadge.hidden = true;
  workbenchTab.append(element('span', '协作看板'), workbenchPendingBadge);
  if (viewMode === 'workbench') workbenchTab.setAttribute('aria-current', 'page');

  const rolesTab = element('a', '', 'workbench-tab');
  rolesTab.href = `#/projects/${id}/overview/roles`;
  rolesTab.dataset.workbenchView = 'roles';
  rolesTab.append(element('span', '角色视图'), roleCountBadge);
  if (viewMode === 'roles') rolesTab.setAttribute('aria-current', 'page');

  const objectsTab = element('a', '', 'workbench-tab');
  objectsTab.href = `#/projects/${id}/overview/objects`;
  objectsTab.dataset.workbenchView = 'objects';
  objectsTab.append(element('span', 'Issue 与 PR'));
  if (viewMode === 'objects') objectsTab.setAttribute('aria-current', 'page');

  const deliveryTab = element('a', '', 'workbench-tab');
  deliveryTab.href = `#/projects/${id}/overview/delivery`;
  deliveryTab.dataset.workbenchView = 'delivery';
  const deliveryStatusBadge = element('span', '', 'workbench-tab-status');
  deliveryStatusBadge.hidden = true;
  deliveryTab.append(element('span', '交付指标'), deliveryStatusBadge);
  if (viewMode === 'delivery') deliveryTab.setAttribute('aria-current', 'page');

  const healthTab = element('a', '', 'workbench-tab');
  healthTab.href = `#/projects/${id}/overview/health`;
  healthTab.dataset.workbenchView = 'health';
  const summaryScoreBadge = element('span', '', 'workbench-tab-score');
  summaryScoreBadge.hidden = true;
  healthTab.append(element('span', '项目体检'), summaryScoreBadge);
  if (viewMode === 'health') healthTab.setAttribute('aria-current', 'page');

  viewTabs.append(workbenchTab, rolesTab, objectsTab, deliveryTab, healthTab);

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

  // Sub-toggle bar for "Issue 与 PR" tab (keeps overview/issues and overview/prs deep links first-class).
  const objectsSwitch = element('nav', '', 'wb-objects-switch');
  objectsSwitch.setAttribute('aria-label', 'Issue 与 PR 切换');
  objectsSwitch.hidden = viewMode !== 'objects';
  const subIssueLink = element('a', '', 'wb-objects-btn');
  subIssueLink.href = `#/projects/${id}/overview/issues`;
  subIssueLink.dataset.workbenchSubview = 'issues';
  subIssueLink.append(element('span', 'Issue 进展'), issueTotalBadge);
  if (isIssuesView) subIssueLink.setAttribute('aria-current', 'page');
  const subPrLink = element('a', '', 'wb-objects-btn');
  subPrLink.href = `#/projects/${id}/overview/prs`;
  subPrLink.dataset.workbenchSubview = 'prs';
  subPrLink.append(element('span', 'PR 进展'), prTotalBadge);
  if (isPrsView) subPrLink.setAttribute('aria-current', 'page');
  objectsSwitch.append(subIssueLink, subPrLink);

  // Internal Issue/PR daily flow (#54), shown above the detail lists in the Issue & PR tab.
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
  const flowStatus = note('正在读取 Issue 与 PR 统计…');
  flowStatus.classList.add('wb-objects-flow-status');
  flowStatus.setAttribute('role', 'status');
  const flowCards = element('div', '', 'wb-objects-flow-cards');
  const makeFlowGroup = (kind, title, specs) => {
    const group = element('div', '', 'wb-objects-flow-group');
    group.dataset.flowGroup = kind;
    group.append(element('h3', title, 'wb-objects-flow-group-title'));
    const stats = element('div', '', 'wb-objects-flow-stats');
    for (const [key, label] of specs) {
      const tile = element('div', '', 'wb-objects-flow-stat');
      tile.dataset.flowStatTile = `${kind}:${key}`;
      const value = element('strong', '—');
      value.dataset.flowStat = `${kind}:${key}`;
      tile.append(element('span', label), value);
      stats.append(tile);
    }
    group.append(stats);
    return group;
  };
  flowCards.append(
    makeFlowGroup('issues', 'Issue', [['opened', '新增'], ['closed', '关闭'], ['open', '存量']]),
    makeFlowGroup('prs', 'PR', [['opened', '新增'], ['merged', '合入'], ['closed_unmerged', '关闭未合入'], ['open', '存量']]),
  );
  const flowNote = element('p', '', 'wb-objects-flow-note');
  objectsFlow.append(flowHead, flowStatus, flowCards, flowNote);

  // Drill-down bar for full task list route (overview/tasks) with one-click return to 角色视图.
  const drillBar = element('div', '', 'wb-drill-bar');
  drillBar.hidden = viewMode !== 'tasks';
  const backToRoles = element('a', '← 返回角色视图', 'wb-drill-back');
  backToRoles.href = `#/projects/${id}/overview/roles`;
  const drillNav = element('nav', '', 'wb-objects-switch');
  drillNav.setAttribute('aria-label', '执行详情视图');
  const drillTasksLink = element('a', '', 'wb-objects-btn');
  drillTasksLink.href = `#/projects/${id}/overview/tasks`;
  drillTasksLink.dataset.workbenchView = 'tasks';
  drillTasksLink.append(element('span', '全部任务表'), taskTotalBadge);
  if (viewMode === 'tasks') drillTasksLink.setAttribute('aria-current', 'page');
  drillNav.append(drillTasksLink);
  drillBar.append(backToRoles, drillNav);

  if (viewMode === 'objects') root.append(objectsSwitch);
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

  // Delivery Metrics Section (overview/delivery: real-time objective PR metrics & guardrails)
  const deliverySection = element('section', '', 'workbench-delivery-section');
  deliverySection.dataset.testid = 'project-delivery-metrics';
  deliverySection.hidden = viewMode !== 'delivery';

  // Project Checkup (formerly AI Evaluation & Roadmap) Section (#1564, overview/health & legacy overview/summary)
  const summarySection = element('section', '', 'workbench-summary-section');
  summarySection.dataset.testid = 'project-caretaking-overview';
  summarySection.hidden = viewMode !== 'health';

  // Role View Section (primary tab: overview/roles)
  const roleSection = element('section', '', 'workbench-role-section');
  roleSection.hidden = viewMode !== 'roles';
  roleSection.append(element('h2', '角色并发视图', 'sr-only'));
  const roleHeaderBar = element('div', '', 'workbench-role-head');
  const roleStatus = note('正在读取角色队列与并发状态…');
  roleStatus.classList.add('workspace-role-status');
  roleStatus.setAttribute('role', 'status');
  const roleToTasksLink = element('a', '全部任务表 →', 'wb-section-link');
  roleToTasksLink.href = `#/projects/${id}/overview/tasks`;
  roleToTasksLink.dataset.workbenchView = 'tasks';
  roleHeaderBar.append(roleStatus, roleToTasksLink);
  const roleTable = element('div', '', 'role-board-table');
  roleTable.dataset.testid = 'project-role-board';
  const roleHead = element('div', '', 'role-board-head');
  roleHead.append(
    element('span', '角色与执行后端'),
    element('span', '状态 / 容量'),
    element('span', '正在执行'),
    element('span', '排队队列'),
  );
  const roleRows = element('div', '', 'role-board-rows');
  roleTable.append(roleHead, roleRows);
  roleSection.append(roleHeaderBar, roleTable);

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

  // Issue Auto-Development Progress Section (#1215)
  const issueSection = element('section', '', 'workbench-issue-section');
  issueSection.hidden = !isIssuesView;
  issueSection.append(element('h2', 'Issue 进展', 'sr-only'));
  const issuePills = element('nav', '', 'workspace-metrics workbench-filter-pills');
  issuePills.setAttribute('aria-label', 'Issue 自动开发状态范围');
  const issueCounts = new Map();
  const inNeedsHumanGroup = ['needs_human', 'needs_information', 'human_decision_required', 'blocked'].includes(group);
  for (const [key, caption] of workspaceIssueGroups) {
    const a = element('a', '', 'workbench-filter-pill');
    a.href = issueAddress(key, 0);
    a.dataset.issueGroup = key;
    if (isIssuesView && (key === group || (key === 'needs_human' && inNeedsHumanGroup))) a.setAttribute('aria-current', 'page');
    const count = element('strong', '—');
    a.append(element('span', caption), count);
    issueCounts.set(key, count);
    issuePills.append(a);
  }

  const issueSubPills = element('nav', '', 'workbench-issue-subpills');
  issueSubPills.setAttribute('aria-label', '不可开发原因细分');
  issueSubPills.hidden = !(isIssuesView && inNeedsHumanGroup);
  for (const [key, caption] of workspaceIssueSubGroups) {
    const a = element('a', '', 'workbench-filter-pill workbench-sub-pill');
    a.href = issueAddress(key, 0);
    a.dataset.issueGroup = key;
    if (isIssuesView && key === group) a.setAttribute('aria-current', 'page');
    const count = element('strong', '—');
    a.append(element('span', caption), count);
    issueCounts.set(key, count);
    issueSubPills.append(a);
  }

  let issueSearchQuery = '';
  let issueIncludeClosed = false;
  let issueSearchTimer = null;
  const issueSearchInput = element('input', '', 'workbench-task-search');
  issueSearchInput.type = 'search';
  issueSearchInput.placeholder = '搜索 Issue 编号或标题…';
  issueSearchInput.setAttribute('aria-label', '搜索 Issue');
  issueSearchInput.addEventListener('input', () => {
    clearTimeout(issueSearchTimer);
    issueSearchTimer = setTimeout(() => {
      issueSearchQuery = issueSearchInput.value.trim();
      issueSignature = '';
      void loadIssues();
    }, 180);
  });

  const closedLabel = element('label', '', 'workbench-issue-closed-check');
  const closedCheck = document.createElement('input');
  closedCheck.type = 'checkbox';
  closedCheck.checked = false;
  closedCheck.addEventListener('change', () => {
    issueIncludeClosed = closedCheck.checked;
    issueSignature = '';
    void loadIssues();
  });
  closedLabel.append(closedCheck, document.createTextNode('含已关闭'));

  const issueControls = element('div', '', 'workbench-issue-controls');
  issueControls.append(issueSearchInput, closedLabel);

  const issueToolbar = element('div', '', 'workbench-task-toolbar');
  issueToolbar.append(issuePills, issueControls);

  const issueStatus = note('正在读取 Issue 自动开发进展…');
  issueStatus.classList.add('workspace-issue-status');
  issueStatus.setAttribute('role', 'status');
  const issueHead = element('div', '', 'workbench-issue-head');
  issueHead.append(
    element('span', 'Issue'),
    element('span', '自动开发状态'),
    element('span', '结果与原因'),
    element('span', '最近活动 / 链路'),
  );
  const issueRows = element('div', '', 'workspace-issue-rows');
  const issuePaging = element('nav', '', 'console-inbox-paging');
  issuePaging.setAttribute('aria-label', 'Issue 进展分页');
  issueSection.append(issueToolbar, issueSubPills, issueStatus, issueHead, issueRows, issuePaging);

  // Pull Request Progress Section (#1222)
  const prSection = element('section', '', 'workbench-pr-section');
  prSection.hidden = !isPrsView;
  prSection.append(element('h2', 'PR 进展', 'sr-only'));
  const prPills = element('nav', '', 'workspace-metrics workbench-filter-pills');
  prPills.setAttribute('aria-label', 'PR 进展状态范围');
  const prCounts = new Map();
  for (const [key, caption] of workspacePrGroups) {
    const a = element('a', '', 'workbench-filter-pill');
    a.href = prAddress(key, 0);
    a.dataset.prGroup = key;
    if (isPrsView && key === group) a.setAttribute('aria-current', 'page');
    const count = element('strong', '—');
    a.append(element('span', caption), count);
    prCounts.set(key, count);
    prPills.append(a);
  }

  const initialPrFilter = (() => {
    const qIdx = String(location.hash || '').indexOf('?');
    if (qIdx < 0) return '';
    return new URLSearchParams(String(location.hash).slice(qIdx + 1)).get('filter') || '';
  })();
  let prSearchQuery = '';
  let prBotOnly = false;
  let prHighRiskStaleOnly = isPrsView && initialPrFilter === 'high_risk_stale';
  let prConflictedOnly = isPrsView && initialPrFilter === 'conflicted';
  let prIncludeClosed = false;
  let prSearchTimer = null;
  const prSearchInput = element('input', '', 'workbench-task-search');
  prSearchInput.type = 'search';
  prSearchInput.placeholder = '搜索 PR 编号或标题…';
  prSearchInput.setAttribute('aria-label', '搜索 PR');
  prSearchInput.addEventListener('input', () => {
    clearTimeout(prSearchTimer);
    prSearchTimer = setTimeout(() => {
      prSearchQuery = prSearchInput.value.trim();
      prSignature = '';
      void loadPrs();
    }, 180);
  });

  const prHighRiskCount = element('strong', '0');
  const prHighRiskBtn = button('', () => {
    prHighRiskStaleOnly = !prHighRiskStaleOnly;
    prHighRiskBtn.setAttribute('aria-pressed', String(prHighRiskStaleOnly));
    prSignature = '';
    void loadPrs();
  }, 'quiet workbench-filter-pill');
  prHighRiskBtn.dataset.prFilter = 'high_risk_stale';
  prHighRiskBtn.setAttribute('aria-pressed', String(prHighRiskStaleOnly));
  prHighRiskBtn.append(element('span', '高风险超 24h'), prHighRiskCount);

  const prConflictCount = element('strong', '0');
  const prConflictBtn = button('', () => {
    prConflictedOnly = !prConflictedOnly;
    prConflictBtn.setAttribute('aria-pressed', String(prConflictedOnly));
    prSignature = '';
    void loadPrs();
  }, 'quiet workbench-filter-pill');
  prConflictBtn.dataset.prFilter = 'conflicted';
  prConflictBtn.setAttribute('aria-pressed', String(prConflictedOnly));
  prConflictBtn.append(element('span', '有冲突'), prConflictCount);

  const prBotLabel = element('label', '', 'workbench-issue-closed-check');
  const prBotCheck = document.createElement('input');
  prBotCheck.type = 'checkbox';
  prBotCheck.checked = false;
  prBotCheck.addEventListener('change', () => {
    prBotOnly = prBotCheck.checked;
    prSignature = '';
    void loadPrs();
  });
  prBotLabel.append(prBotCheck, document.createTextNode('仅 Bot PR'));

  const prClosedLabel = element('label', '', 'workbench-issue-closed-check');
  const prClosedCheck = document.createElement('input');
  prClosedCheck.type = 'checkbox';
  prClosedCheck.checked = false;
  prClosedCheck.addEventListener('change', () => {
    prIncludeClosed = prClosedCheck.checked;
    prSignature = '';
    void loadPrs();
  });
  prClosedLabel.append(prClosedCheck, document.createTextNode('含已关闭'));

  const prControls = element('div', '', 'workbench-issue-controls');
  prControls.append(prSearchInput, prHighRiskBtn, prConflictBtn, prBotLabel, prClosedLabel);

  const prToolbar = element('div', '', 'workbench-task-toolbar');
  prToolbar.append(prPills, prControls);

  const prStatus = note('正在读取 PR 进展…');
  prStatus.classList.add('workspace-pr-status');
  prStatus.setAttribute('role', 'status');
  const prHead = element('div', '', 'workbench-issue-head');
  prHead.append(
    element('span', 'PR'),
    element('span', '当前状态'),
    element('span', '检视与检查情况'),
    element('span', '最近活动 / 链路'),
  );
  const prRows = element('div', '', 'workspace-issue-rows workspace-pr-rows');
  const prPaging = element('nav', '', 'console-inbox-paging');
  prPaging.setAttribute('aria-label', 'PR 进展分页');
  prSection.append(prToolbar, prStatus, prHead, prRows, prPaging);

  // Compact Workbench Footer (quick links + honest environment status)
  const footer = element('footer', '', 'workbench-footer');
  const healthStatus = note('正在读取环境记录…');
  healthStatus.className = 'muted workspace-health-status';
  healthStatus.setAttribute('role', 'status');
  const quickLinks = element('div', '', 'workbench-quick-links');
  const footerLinkSpec = [
    ['角色视图 →', `#/projects/${id}/overview/roles`],
    ['全部任务 →', `#/projects/${id}/overview/tasks`],
    ['交付指标 →', `#/projects/${id}/overview/delivery`],
    ['角色与并发配置 →', `#/projects/${id}/roles`],
    ['待处理中心 →', consolePageAddress('inbox', id)],
    ['项目电脑状态 →', `#/projects/${id}/machine`],
  ];
  for (const [label, href] of footerLinkSpec) {
    const a = element('a', label, 'workbench-quick-link');
    a.href = href;
    quickLinks.append(a);
  }
  footer.append(healthStatus, quickLinks);

  root.append(
    ...(viewMode === 'objects' ? [objectsFlow] : []),
    ...(viewMode === 'workbench' ? [workbenchSection] : []),
    ...(viewMode === 'delivery' ? [deliverySection] : []),
    ...(viewMode === 'health' ? [summarySection] : []),
    ...(viewMode === 'roles' ? [roleSection] : []),
    ...(viewMode === 'tasks' ? [taskSection] : []),
    ...(isIssuesView ? [issueSection] : []),
    ...(isPrsView ? [prSection] : []),
    footer,
  );

  let pending = false, lastRoles = null, lastTasks = null, lastIssues = null, lastPrs = null, lastHealth = null;
  let roleSignature = '', signature = '', issueSignature = '', prSignature = '', taskReqSeq = 0, issueReqSeq = 0, prReqSeq = 0;
  let latestIssuesList = [];
  let latestPrsList = [];
  let flowReqSeq = 0, flowLoadedAt = null;
  const expandedIssues = new Set();
  const issueDetails = new Map();
  const issueDetailLoading = new Set();
  const issueDetailErrors = new Map();
  const expandedPrs = new Set();
  const prDetails = new Map();
  const prDetailLoading = new Set();
  const prDetailErrors = new Map();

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
      lastRoles = new Date().toISOString();
      roleStatus.classList.remove('view-error');
      roleStatus.setAttribute('role', 'status');
      newTaskBtn.hidden = board.can_write_tasks === false;

      const visibleRoles = (board.roles || []).filter(r => r.enabled);
      roleCountBadge.textContent = String(visibleRoles.length);
      roleCountBadge.hidden = !visibleRoles.length;

      const activeRoleCount = visibleRoles.filter(r => (r.running || []).some(run => !run.delegated_active)).length;
      const queuedTaskCount = board.project?.queued_tasks ?? 0;
      const capacityWaitingCount = board.project?.capacity_waiting_tasks ?? 0;
      const unattributedQueued = board.project?.unattributed_queued ?? 0;
      const runningSlots = board.project?.running_tasks ?? 0;
      const projectConcurrency = board.project?.task_concurrency ?? null;
      const maxSlots = projectConcurrency ?? '—';
      statRunning.textContent = `正在执行：${activeRoleCount} 个角色`;
      statQueued.textContent = capacityWaitingCount > 0
        ? `排队中：${queuedTaskCount} 项（另 ${capacityWaitingCount} 项等并发名额）`
        : `排队中：${queuedTaskCount} 项`;
      statSlots.textContent = `项目并发名额：${runningSlots} / ${maxSlots}`;

      const unsupportedQueue = Array.isArray(board.unsupported) && board.unsupported.includes('role_queue');
      roleStatus.textContent = `共启用 ${visibleRoles.length} 个项目角色 · 角色并发限额${board.enforced ? '已启用' : '未单独限制（共享项目并发名额）'}${unattributedQueued > 0 ? ` · ${unattributedQueued} 项排队任务待调度确定角色` : ''} · 更新于 ${timestamp(lastRoles)}`;

      if (viewMode === 'roles') {
        const nextSig = JSON.stringify([visibleRoles, board.unsupported, projectConcurrency]);
        if (roleSignature !== nextSig || !roleRows.childElementCount) {
          roleSignature = nextSig;
          const focusedTask = roleRows.contains(document.activeElement) ? document.activeElement.dataset?.attentionTask : null;
          roleRows.replaceChildren(...visibleRoles.map(r => renderRoleBoardRow(r, unsupportedQueue, projectConcurrency)));
          if (focusedTask) roleRows.querySelector(`[data-attention-task="${CSS.escape(focusedTask)}"]`)?.focus({ preventScroll: true });
        } else {
          refreshWorkbenchTimes(roleRows);
        }
        if (typeof tryRestoreTaskReturn === 'function') tryRestoreTaskReturn({ settle: true });
      }
    } catch (err) {
      if (!alive() || revoke(err)) return;
      expired(roleStatus, err, lastRoles);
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

  function renderIssueListNodes() {
    const focusedToggle = issueRows.contains(document.activeElement) ? document.activeElement.dataset?.issueToggle : null;
    if (!latestIssuesList.length) {
      issueRows.replaceChildren(consoleState(
        offset ? '本页已没有 Issue' : (issueSearchQuery ? '没有匹配搜索条件的 Issue' : '当前筛选下没有 Issue'),
        offset ? 'Issue 状态可能已变化，可返回上一页。' : '这里只统计系统已接收事件或任务关联过的 Issue；没有条目不代表仓库没有开放 Issue。',
      ));
      return;
    }
    issueRows.replaceChildren(...latestIssuesList.map(item => renderWorkbenchIssueRow(item, {
      expanded: expandedIssues.has(item.number),
      detail: issueDetails.get(item.number) || null,
      loading: issueDetailLoading.has(item.number),
      err: issueDetailErrors.get(item.number) || null,
      onToggle: toggleIssueChain,
    })));
    if (focusedToggle) issueRows.querySelector(`[data-issue-toggle="${CSS.escape(focusedToggle)}"]`)?.focus({ preventScroll: true });
  }

  async function toggleIssueChain(issueNumber) {
    if (expandedIssues.has(issueNumber)) {
      expandedIssues.delete(issueNumber);
      renderIssueListNodes();
      return;
    }
    expandedIssues.add(issueNumber);
    issueDetailLoading.add(issueNumber);
    issueDetailErrors.delete(issueNumber);
    renderIssueListNodes();
    try {
      const detail = await api(`/api/board/issues/${encodeURIComponent(id)}/${issueNumber}`);
      if (!alive()) return;
      issueDetails.set(issueNumber, detail);
    } catch (err) {
      if (!alive() || revoke(err)) return;
      issueDetailErrors.set(issueNumber, err);
    } finally {
      issueDetailLoading.delete(issueNumber);
      if (alive() && isIssuesView) renderIssueListNodes();
    }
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

  async function loadIssues() {
    const req = ++issueReqSeq;
    if (isIssuesView) issueRows.setAttribute('aria-busy', 'true');
    try {
      const effectiveOffset = (issueSearchQuery || issueIncludeClosed) ? 0 : offset;
      const params = new URLSearchParams({
        repository_id: id,
        status: isIssuesView ? group : 'all',
        limit: isIssuesView ? String(issueSize) : '1',
        offset: isIssuesView ? String(effectiveOffset) : '0',
      });
      if (isIssuesView && issueIncludeClosed) params.set('include_closed', '1');
      if (isIssuesView && issueSearchQuery) params.set('q', issueSearchQuery);
      const data = await api('/api/board/issues?' + params);
      if (!alive() || req !== issueReqSeq) return;
      lastIssues = data.sampled_at;
      if (!issueSearchQuery && !issueIncludeClosed) issueTotalBadge.textContent = String(data.counts?.all ?? '—');
      for (const [key, count] of issueCounts) count.textContent = String(data.counts?.[key] ?? 0);
      if (!isIssuesView) return;

      issueStatus.classList.remove('view-error');
      issueStatus.setAttribute('role', 'status');
      const total = data.total ?? 0;
      const shown = data.issues?.length ? `显示 ${effectiveOffset + 1}–${effectiveOffset + data.issues.length} 项 · ` : '';
      issueStatus.textContent = `${total} 个 Issue · 已开 PR ${data.counts?.pr_opened ?? 0} · 需人工 ${data.counts?.needs_human ?? 0} · ${shown}更新于 ${timestamp(lastIssues)}`;

      const nextSig = JSON.stringify(data.issues || []);
      if (issueSignature !== nextSig || !issueRows.childElementCount) {
        issueSignature = nextSig;
        latestIssuesList = data.issues || [];
        renderIssueListNodes();
      } else {
        refreshWorkbenchTimes(issueRows);
      }

      const hasNext = Boolean(data.has_more), pageKey = `issues:${group}:${effectiveOffset}:${hasNext}`;
      if (issuePaging.dataset.pageKey !== pageKey) {
        issuePaging.dataset.pageKey = pageKey; issuePaging.replaceChildren();
        if (effectiveOffset) issuePaging.append(consoleLink(issueAddress(group, Math.max(0, effectiveOffset - issueSize)), '上一页'));
        if (hasNext && !issueSearchQuery && !issueIncludeClosed) issuePaging.append(consoleLink(issueAddress(group, effectiveOffset + issueSize), '下一页'));
      }
    } catch (err) {
      if (!alive() || req !== issueReqSeq || revoke(err)) return;
      expired(issueStatus, err, lastIssues);
    } finally { if (req === issueReqSeq) issueRows.removeAttribute('aria-busy'); }
  }

  function renderPrListNodes() {
    const focusedToggle = prRows.contains(document.activeElement) ? document.activeElement.dataset?.prToggle : null;
    if (!latestPrsList.length) {
      prRows.replaceChildren(consoleState(
        offset ? '本页已没有 PR' : ((prSearchQuery || prBotOnly || prHighRiskStaleOnly || prConflictedOnly) ? '没有匹配筛选条件的 PR' : '当前筛选下没有 PR'),
        offset ? 'PR 状态可能已变化，可返回上一页。' : '这里只统计系统已接收事件或任务关联过的 PR；没有条目不代表仓库没有开放 PR。',
      ));
      return;
    }
    prRows.replaceChildren(...latestPrsList.map(item => renderWorkbenchPrRow(item, {
      expanded: expandedPrs.has(item.number),
      detail: prDetails.get(item.number) || null,
      loading: prDetailLoading.has(item.number),
      err: prDetailErrors.get(item.number) || null,
      onToggle: togglePrChain,
    })));
    if (focusedToggle) prRows.querySelector(`[data-pr-toggle="${CSS.escape(focusedToggle)}"]`)?.focus({ preventScroll: true });
  }

  async function togglePrChain(prNumber) {
    if (expandedPrs.has(prNumber)) {
      expandedPrs.delete(prNumber);
      renderPrListNodes();
      return;
    }
    expandedPrs.add(prNumber);
    prDetailLoading.add(prNumber);
    prDetailErrors.delete(prNumber);
    renderPrListNodes();
    try {
      const detail = await api(`/api/board/prs/${encodeURIComponent(id)}/${prNumber}`);
      if (!alive()) return;
      prDetails.set(prNumber, detail);
    } catch (err) {
      if (!alive() || revoke(err)) return;
      prDetailErrors.set(prNumber, err);
    } finally {
      prDetailLoading.delete(prNumber);
      if (alive() && isPrsView) renderPrListNodes();
    }
  }

  async function loadPrs() {
    const req = ++prReqSeq;
    if (isPrsView) prRows.setAttribute('aria-busy', 'true');
    try {
      const effectiveOffset = (prSearchQuery || prBotOnly || prHighRiskStaleOnly || prConflictedOnly || prIncludeClosed) ? 0 : offset;
      const params = new URLSearchParams({
        repository_id: id,
        status: isPrsView ? group : 'all',
        limit: isPrsView ? String(prSize) : '1',
        offset: isPrsView ? String(effectiveOffset) : '0',
      });
      if (isPrsView && prBotOnly) params.set('bot_only', '1');
      if (isPrsView && prHighRiskStaleOnly) params.set('high_risk_stale', '1');
      if (isPrsView && prConflictedOnly) params.set('conflicted', '1');
      if (isPrsView && prIncludeClosed) params.set('include_closed', '1');
      if (isPrsView && prSearchQuery) params.set('q', prSearchQuery);
      const data = await api('/api/board/prs?' + params);
      if (!alive() || req !== prReqSeq) return;
      lastPrs = data.sampled_at;
      if (!prSearchQuery && !prBotOnly && !prHighRiskStaleOnly && !prConflictedOnly && !prIncludeClosed) prTotalBadge.textContent = String(data.counts?.all ?? '—');
      for (const [key, count] of prCounts) count.textContent = String(data.counts?.[key] ?? 0);
      prHighRiskCount.textContent = String(data.counts?.high_risk_stale ?? 0);
      prConflictCount.textContent = String(data.counts?.conflicted ?? 0);
      if (!isPrsView) return;

      prStatus.classList.remove('view-error');
      prStatus.setAttribute('role', 'status');
      const total = data.total ?? 0;
      const shown = data.prs?.length ? `显示 ${effectiveOffset + 1}–${effectiveOffset + data.prs.length} 项 · ` : '';
      prStatus.textContent = `${total} 个 PR · 高风险超 24h ${data.counts?.high_risk_stale ?? 0} · 有冲突 ${data.counts?.conflicted ?? 0} · Bot PR ${data.counts?.bot_pr ?? 0} · 待检视 ${data.counts?.ready_for_human_review ?? 0} · ${shown}更新于 ${timestamp(lastPrs)}`;

      const nextSig = JSON.stringify(data.prs || []);
      if (prSignature !== nextSig || !prRows.childElementCount) {
        prSignature = nextSig;
        latestPrsList = data.prs || [];
        renderPrListNodes();
      } else {
        refreshWorkbenchTimes(prRows);
      }

      const hasNext = Boolean(data.has_more), pageKey = `prs:${group}:${effectiveOffset}:${hasNext}`;
      if (prPaging.dataset.pageKey !== pageKey) {
        prPaging.dataset.pageKey = pageKey; prPaging.replaceChildren();
        if (effectiveOffset) prPaging.append(consoleLink(prAddress(group, Math.max(0, effectiveOffset - prSize)), '上一页'));
        if (hasNext && !prSearchQuery && !prBotOnly && !prHighRiskStaleOnly && !prConflictedOnly && !prIncludeClosed) prPaging.append(consoleLink(prAddress(group, effectiveOffset + prSize), '下一页'));
      }
    } catch (err) {
      if (!alive() || req !== prReqSeq || revoke(err)) return;
      expired(prStatus, err, lastPrs);
    } finally { if (req === prReqSeq) prRows.removeAttribute('aria-busy'); }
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

  const applyDeliveryBadge = status => {
    if (status === 'breached') {
      deliveryStatusBadge.textContent = '越线';
      deliveryStatusBadge.className = 'workbench-tab-status is-danger';
      deliveryStatusBadge.hidden = false;
    } else if (status === 'attention') {
      deliveryStatusBadge.textContent = '关注';
      deliveryStatusBadge.className = 'workbench-tab-status is-warning';
      deliveryStatusBadge.hidden = false;
    } else {
      deliveryStatusBadge.textContent = '';
      deliveryStatusBadge.className = 'workbench-tab-status';
      deliveryStatusBadge.hidden = true;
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
        onDeliveryBadge: applyDeliveryBadge,
        onCanWriteTasks: writable => { newTaskBtn.hidden = !writable; },
      })
    : null;

  const publicBoard = (viewMode === 'health' || viewMode === 'delivery')
    ? createOverviewPublicBoard({ repositoryId: id, alive, onRevoke: revoke })
    : null;
  if (publicBoard) {
    root.insertBefore(publicBoard.section, viewMode === 'delivery' ? deliverySection : summarySection);
  }

  const deliveryCtrl = viewMode === 'delivery' && typeof createDeliveryMetricsTabController === 'function'
    ? createDeliveryMetricsTabController({
        repositoryId: id,
        container: deliverySection,
        alive,
        onRevoke: revoke,
        onDeliveryBadge: applyDeliveryBadge,
      })
    : null;

  const summaryCtrl = viewMode === 'health' && typeof createCaretakingOverviewController === 'function'
    ? createCaretakingOverviewController({
        repositoryId: id,
        container: summarySection,
        alive,
        onRevoke: revoke,
        onLiveCapacity: applyLiveCapacity,
        onDeliveryBadge: applyDeliveryBadge,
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
      } else if (viewMode === 'delivery' && deliveryCtrl) {
        if (!initialLoaded || manual) {
          initialLoaded = true;
          await Promise.all([deliveryCtrl.loadFull(), publicBoard.load(), loadRoleBoard(), environment()]);
        } else {
          await loadRoleBoard();
        }
      } else if (viewMode === 'health' && summaryCtrl) {
        if (!initialLoaded || manual) {
          initialLoaded = true;
          await Promise.all([summaryCtrl.loadFull(), publicBoard.load(), loadRoleBoard(), environment()]);
        } else {
          // 5s background poll in health mode strictly hits ONLY GET /api/repositories/:id/overview/status (zero disk JSON IO).
          await summaryCtrl.pollStatus();
        }
      } else if (viewMode === 'objects') {
        initialLoaded = true;
        await Promise.all([loadIssues(), loadPrs(), loadFlow(), loadRoleBoard(), environment()]);
      } else if (viewMode === 'roles') {
        initialLoaded = true;
        await Promise.all([loadRoleBoard(), environment()]);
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
