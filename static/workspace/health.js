// 项目体检: the public board, the checkup with its findings and goals, and the Issue and PR trend.
function projectHealthSection() {
  const id = String(current.id), owner = me.id, routeKey = location.hash;
  const root = element('section', '', 'workspace-overview'), checkup = element('section', '', 'workbench-summary-section');
  checkup.dataset.testid = 'project-caretaking-overview';
  const alive = () => root.isConnected && me?.id === owner && current?.id === id && current.section === 'health' && location.hash === routeKey;
  const revoke = err => alive() && projectAccessLost(id, err);
  let flowReqSeq = 0, flowLoadedAt = null;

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

  const expired = (node, err, time) => {
    node.classList.add('view-error'); node.setAttribute('role', 'alert');
    node.textContent = `${readErrorText(err)}。${time ? '保留上次成功数据（' + timestamp(time) + '），可能已过期。' : '暂时无法判断，不显示为零或正常。'}`;
  };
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

  const board = createOverviewPublicBoard({ repositoryId: id, alive, onRevoke: revoke });
  const controller = createCaretakingOverviewController({ repositoryId: id, container: checkup, alive, onRevoke: revoke });
  root.append(board.section, checkup, objectsFlowFold);
  const poll = async () => {
    if (!alive()) return;
    // The poll itself reads only the light status endpoint; the controller reads the whole page when that changed.
    if (!document.hidden) await controller.pollStatus();
    if (alive()) setTimeout(poll, 5000);
  };
  queueMicrotask(async () => { await Promise.all([controller.loadFull(), board.load()]); setTimeout(poll, 5000); });
  return [root];
}
