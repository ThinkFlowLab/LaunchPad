// 运行记录: what the bot did and why it skipped something, which events were dispatched, and every single execution.
function activitySection() {
  const rsi = typeof rsiConsoleHistoryCard === 'function' ? [rsiConsoleHistoryCard(current.id, { hideWhenForbidden: true })] : [];
  return [recentActivityCard(), dispatchCard(), runsCard(), ...rsi];
}
const WORKBENCH_ACTIVITY_CATEGORIES = [
  ['all', '全部'],
  ['pr', '交付 PR'],
  ['review', '发表检视'],
  ['fix', '修复与跟进'],
  ['human', '请求人工'],
  ['skipped', '跳过与忽略'],
];

const WORKBENCH_ACTIVITY_META = {
  pr: ['交付 PR', 'success'],
  review: ['发表检视', 'info'],
  fix: ['修复与跟进', 'info'],
  human: ['请求人工', 'warning'],
  skipped: ['已跳过', ''],
  report: ['任务交付', ''],
};

const ACTIVITY_PAGE = 20;
function recentActivityCard() {
  const section = card('最近动态'), id = current.id, body = element('div', ''), filters = element('div', '', 'wb-activity-filters');
  section.id = 'project-recent-activity';
  section.append(body);
  filters.setAttribute('role', 'group'); filters.setAttribute('aria-label', '按类别筛选最近动态');
  let filter = 'all', offset = 0, request = 0;
  const chips = WORKBENCH_ACTIVITY_CATEGORIES.map(([key, caption]) => {
    const chip = button(caption, () => { if (filter === key) return; filter = key; offset = 0; void load(); }, 'quiet workbench-filter-pill');
    chip.dataset.activityFilter = key; return chip;
  });
  filters.append(...chips);
  const load = async () => {
    const token = ++request, live = () => token === request && current?.id === id && section.isConnected;
    for (const chip of chips) chip.setAttribute('aria-pressed', String(chip.dataset.activityFilter === filter));
    if (!body.childElementCount) body.append(filters, note('正在读取最近动态'));
    try {
      const params = new URLSearchParams({ work: 'activity', activity_filter: filter, activity_limit: String(ACTIVITY_PAGE), activity_offset: String(offset) });
      const activity = await api(`/api/repositories/${encodeURIComponent(id)}/workbench?${params}`);
      if (!live()) return;
      for (const [index, [key, caption]] of WORKBENCH_ACTIVITY_CATEGORIES.entries()) chips[index].textContent = `${caption} ${activity.counts?.[key] ?? 0}`;
      const list = element('div', '', 'wb-activity-list'), pager = element('div', '', 'actions');
      list.append(...activity.items.map(activityRow));
      if (offset) pager.append(button('上一页', () => { offset = Math.max(0, offset - ACTIVITY_PAGE); void load(); }, 'btn-secondary'));
      if (activity.has_more) pager.append(button('下一页', () => { offset += ACTIVITY_PAGE; void load(); }, 'btn-secondary'));
      body.replaceChildren(filters, activity.items.length ? list : note('近 7 天没有这类动态。'), ...(pager.childElementCount ? [pager] : []));
    } catch (err) {
      if (live()) body.replaceChildren(filters, consoleState('最近动态读取失败', readErrorText(err), { tone: 'error', retry: load }));
    }
  };
  void load();
  return section;
}
function activityRow(item) {
  const row = element('article', '', 'wb-activity-row'), body = element('div', '', 'wb-activity-body'), actions = element('div', '', 'wb-activity-actions');
  row.dataset.activityItem = item.id; row.dataset.activityCategory = item.category;
  const waited = waitedFor(item.occurred_at), time = element('span', waited ? `${waited}前` : timestamp(item.occurred_at) || '—', 'wb-activity-time');
  time.title = timestamp(item.occurred_at) || '';
  body.append(element('p', cardText(item.headline), 'wb-activity-headline'));
  const detail = [cardText(item.detail), item.duration_ms != null ? `耗时 ${formatDurationMs(item.duration_ms)}` : ''].filter(Boolean).join(' · ');
  if (detail) body.append(element('p', detail, 'wb-activity-detail'));
  // The number opens the thing in the console when it has a page there, otherwise on GitHub.
  const number = item.pr_number || item.object_number, name = `${item.pr_number || item.object_type === 'pr' ? 'PR' : 'Issue'} #${number}`, url = item.pr_url || item.object_url;
  if (number && item.detail_url) actions.append(Object.assign(element('a', name, 'issue-pr-link'), { href: item.detail_url }));
  else if (number && url) actions.append(link(url, name, 'issue-pr-link'));
  if (item.task_id) { const open = button('查看任务', () => openTask(item.task_id).catch(error), 'btn-text linkish'); open.dataset.attentionTask = item.task_id; actions.append(open); }
  row.append(time, badge(...(WORKBENCH_ACTIVITY_META[item.category] || ['动态', ''])), body, actions);
  return row;
}
// #357: the audit table is the platform's own record of who did what, when, to which object. It has no outcome column, so
// the card states that boundary once instead of implying a result, and a row links out only where the row itself proves the
// target: a management action's object is its receipt id, and two actions name a task as their object.
// The name map belongs to one signed-in account: the console clears `me` on sign-out without reloading the document, so a
// map kept across identities would show a project administrator names it is not allowed to read (and the reverse).
let auditNamesCache = null;
const auditTaskObjects = ['roles.apply', 'task.merge.authorized'];
// #698: a reader sees what was done in plain words (audit-names.js); the action code and ids stay one click away under 技术信息.
function auditTech(row) {
  const tech = element('details', '', 'audit-tech'), list = element('dl', '');
  // #698: every row has one of these; the accessible name says which row's it is, the visible text stays 技术信息.
  const summary = element('summary', '技术信息'); summary.setAttribute('aria-label', `技术信息：${auditActionName(row.action)}`);
  tech.append(summary);
  for (const [label, value] of [['动作标识', row.action], ['操作账号', row.user_id], ['对象', row.resource_id]]) {
    if (!value) continue;
    list.append(element('dt', label), element('dd', '')); list.lastChild.append(element('code', value));
  }
  tech.append(list); return tech;
}
function auditObject(row) {
  if (row.action.startsWith('management.')) { const link = element('a', '打开确认记录', 'linkish'); link.href = '#/management/commands/' + encodeURIComponent(row.resource_id); return link; }
  if (auditTaskObjects.includes(row.action)) return button('打开任务', () => openTask(row.resource_id), 'quiet linkish');
  return null;
}
async function auditNames() {
  if (!me) return new Map();
  if (auditNamesCache?.owner === me.id) return auditNamesCache.names;
  // Account names are a platform-level read, so a project administrator keeps the account id the audit recorded.
  if (me.role !== 'super_admin') return (auditNamesCache = { owner: me.id, names: new Map() }).names;
  try { const { users } = await api('/api/users'); return (auditNamesCache = { owner: me.id, names: new Map(users.map(user => [user.id, user.username])) }).names; }
  // A failed read is not remembered: the card's own retry has to be able to fill the names for this sign-in.
  catch { return new Map(); }
}
const AUDIT_PAGE = 20;
function auditSection() {
  const section = card('操作记录（审计）'), id = current.id, body = element('div', ''), controls = element('div', '', 'audit-filters'); section.id = 'project-audit';
  // The server leaves routine rows out before its limit of 100, so showing them takes a read of its own.
  let routine = false, request = 0;
  const showRoutine = button('显示例行后台动作', () => { routine = !routine; showRoutine.setAttribute('aria-pressed', String(routine)); void load(); });
  showRoutine.dataset.auditRoutine = ''; showRoutine.setAttribute('aria-pressed', 'false'); controls.append(showRoutine);
  section.append(note('这张表记录谁在什么时候、对哪个对象做了什么：账号、项目、动作、对象、时间；它不记录结果——成功与否要看对应的任务、配置差异或管理确认记录。最多显示最近 100 条。平台自动反复做的巡检、触发和数据更新默认不列出。'), controls, body);
  // #357 acceptance 5: one answer, two read-only controls. The filter chips and the "load more" step both work on the
  // rows this card already read — no cursor, no second request — so a long audit list stops being one undifferentiated
  // wall, and the count printed under the chips always describes exactly the rows on screen.
  const load = async () => {
    const token = ++request;
    body.replaceChildren(note('正在读取操作记录'));
    try {
      const [{ audit }, names] = await Promise.all([api(`/api/audit?repository_id=${encodeURIComponent(id)}${routine ? '&routine=1' : ''}`), auditNames()]);
      // A late answer must not repaint a project the reader already left, or the list asked for since.
      if (token !== request || !current || current.id !== id || !section.isConnected) return;
      if (!audit.length) { body.replaceChildren(note('这个项目还没有操作记录。')); return; }
      const rows = audit.map(row => {
        const item = element('li', '', 'audit-row'), head = element('div', '', 'audit-row-head'), meta = element('div', '', 'audit-row-meta muted');
        item.dataset.auditRow = row.action;
        head.append(element('strong', auditActionName(row.action), 'audit-action'), element('span', ' · ' + auditActorName(row, names), 'audit-actor'));
        meta.append(element('span', timestamp(row.created_at)));
        // A row links out only where it proves the target; otherwise it says nothing rather than 无法关联.
        const object = auditObject(row); if (object) meta.append(object);
        item.append(head, meta, auditTech(row));
        return item;
      });
      // #698: several action codes share one plain name (启用项目, 「GitHub · 其他操作」), so the chips group by that name:
      // one chip per name, its count is every row under it, and it filters on all of its codes.
      const groups = new Map();
      for (const row of audit) {
        const name = auditActionName(row.action), group = groups.get(name) || { actions: new Set(), count: 0 };
        group.actions.add(row.action); group.count += 1; groups.set(name, group);
      }
      const chipNames = [...groups.keys()].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
      let filter = '*', shown = AUDIT_PAGE;
      const filters = element('div', '', 'audit-filters');
      filters.setAttribute('role', 'group'); filters.setAttribute('aria-label', '按动作筛选操作记录');
      const count = element('p', '', 'muted'); count.setAttribute('aria-live', 'polite'); count.dataset.auditCount = '';
      const list = element('ul', '', 'history');
      const more = button('', () => { shown += AUDIT_PAGE; paint(); });
      const chips = [['*', `全部动作 ${audit.length}`]].concat(chipNames.map(name => [name, `${name} ${groups.get(name).count}`]));
      const chipEls = chips.map(([key, caption]) => {
        const chip = button(caption, () => { filter = key; shown = AUDIT_PAGE; paint(); });
        chip.dataset.auditFilter = key; return chip;
      });
      filters.append(...chipEls);
      const paint = () => {
        const matching = filter === '*' ? rows : rows.filter((_, index) => groups.get(filter).actions.has(audit[index].action));
        const visible = matching.slice(0, shown), rest = matching.length - visible.length;
        list.replaceChildren(...visible);
        for (const [index, chip] of chipEls.entries()) chip.setAttribute('aria-pressed', chips[index][0] === filter ? 'true' : 'false');
        if (rest > 0) { more.textContent = `加载更多（还有 ${rest} 条）`; if (!more.isConnected) body.append(more); }
        else more.remove();
        count.textContent = filter === '*' && !rest ? `已显示全部 ${audit.length} 条` : `已显示 ${visible.length} / ${audit.length} 条`;
      };
      body.replaceChildren(filters, count, list);
      paint();
    } catch (err) {
      if (token !== request) return;
      body.replaceChildren(consoleState('操作记录读取失败', err.status === 403 ? '需要本项目的配置权限才能读这张表。' : readErrorText(err), { tone: 'error', retry: load }));
    }
  };
  void load();
  return section;
}
// #75: the run records card. A run is one execution — one role on one harness for one attempt — and it ending says
// nothing about the task being done, so every row links to the task it belongs to and says what the run itself was.
// The card reads its own page (the status grid above refreshes on a timer; this card loads once per visit, like the
// audit table) and pages with the read model's `before` cursor, appending pages instead of re-reading the top.
const RUNS_PAGE = 20;
const runStateCaptions = { running: ['执行中', 'info'], succeeded: ['已结束', 'success'], stopped: ['已停止', ''], fault: ['中止', 'danger'], interrupted: ['中断', 'warning'] };
const runState = status => { const [caption, tone] = Object.hasOwn(runStateCaptions, status) ? runStateCaptions[status] : [status, '']; const badge = element('span', caption, 'status' + (tone ? ' status-' + tone : '')); badge.title = status; return badge; };
// 异常 groups the ways a run did not finish on its own; it is a reading aid, not a new status.
const RUN_FILTERS = [['all', '全部', ''], ['running', '运行中', 'running'], ['abnormal', '异常', 'fault,interrupted,stopped']];
function runsCard() {
  const section = card('执行记录'); section.id = 'project-runs';
  const id = current.id, body = element('div', '');
  section.append(note('每次执行一条：哪个角色在哪类后端上跑了多久、花了多少 token 和费用、为什么停。一条执行结束不代表任务完成，点任务可回看事件与结果。'), body);
  let filter = 'all', rows = [], nextBefore = null, request = 0;
  const read = async before => {
    const params = new URLSearchParams({ repository_id: id, limit: String(RUNS_PAGE) });
    const status = (RUN_FILTERS.find(([key]) => key === filter) || RUN_FILTERS[0])[2];
    if (status) params.set('status', status);
    if (before != null) params.set('before', String(before));
    return await api('/api/runs?' + params.toString());
  };
  const more = button('', async () => {
    more.disabled = true;
    const token = ++request;
    try {
      const page = await read(nextBefore);
      // A late page must not add rows to a card that changed its filter or lost its project in the meantime.
      if (token !== request || !current || current.id !== id || !section.isConnected) return;
      rows = rows.concat(page.runs || []); nextBefore = page.next_before ?? null; paint();
    } catch (err) {
      // A late failure belongs to the filter that started it; never paint it over the one now on screen.
      if (token === request && current && current.id === id && section.isConnected) body.append(element('p', readErrorText(err), 'view-error'));
    } finally { more.disabled = false; }
  });
  const load = async () => {
    const token = ++request;
    // The chips stay on screen while a read is in flight: switching again is safe (each read carries its own token, so
    // a late answer from the filter the reader already left is dropped in paint), and losing the controls on every
    // read would make the card flicker.
    body.replaceChildren(filters, note('正在读取执行记录'));
    try {
      const page = await read(null);
      if (token !== request || !current || current.id !== id || !section.isConnected) return;
      rows = page.runs || []; nextBefore = page.next_before ?? null; paint();
    } catch (err) {
      if (token === request) body.replaceChildren(filters, consoleState('执行记录读取失败', readErrorText(err), { tone: 'error', retry: load }));
    }
  };
  const chips = RUN_FILTERS.map(([key, caption, status]) => {
    const chip = button(caption, () => { if (filter === key) return; filter = key; void load(); });
    chip.dataset.runsFilter = key; return chip;
  });
  const filters = element('div', '', 'audit-filters');
  filters.setAttribute('role', 'group'); filters.setAttribute('aria-label', '按状态筛选执行记录');
  filters.append(...chips);
  const runRow = run => {
    const row = element('li', ''); row.dataset.runStatus = run.status;
    const task = run.task || {};
    row.append(button(task.kind ? projectTaskLabel(task) : (run.task_id || '任务'), () => openTask(task.id || run.task_id), 'quiet linkish'), runState(run.status));
    const who = `${run.role_name || run.role || '未指派角色'} · ${harnessName(run.harness)}`;
    const when = `${run.started_at ? timestamp(run.started_at) : '时间未知'}${run.duration_ms != null ? ` · 耗时 ${metricDuration(run.duration_ms)}` : ''}`;
    row.append(element('span', `${who} · ${when}`, 'muted wide-cell'));
    const usage = run.usage;
    const tokens = usage ? `输入 ${metricNumber(usage.input_tokens)} · 输出 ${metricNumber(usage.output_tokens)}` : '无用量记录';
    const costs = usage?.costs?.length ? usage.costs.map(cost => `${cost.currency} ${Number(cost.cost).toFixed(6)}`).join(' · ') : '';
    const unpriced = usage?.unpriced_requests ? ` · ${usage.unpriced_requests} 次未计价` : '';
    const stop = run.stop_reason ? ` · ${run.stop_reason}` : '';
    row.append(element('span', `${tokens}${costs ? ` · ${costs}` : ''}${unpriced}${stop}`, 'muted wide-cell'));
    if (task.summary) row.append(element('span', task.summary, 'muted wide-cell run-summary'));
    return row;
  };
  const list = element('ul', '', 'history');
  const count = element('p', '', 'muted'); count.setAttribute('aria-live', 'polite'); count.dataset.runsCount = '';
  const paint = () => {
    for (const chip of chips) chip.setAttribute('aria-pressed', chip.dataset.runsFilter === filter ? 'true' : 'false');
    list.replaceChildren(...rows.map(runRow));
    count.textContent = rows.length ? `已显示 ${rows.length} 条${nextBefore != null ? '，可能还有更多' : ''}` : (filter === 'all' ? '这个项目还没有执行记录。' : '这个筛选下没有执行记录。');
    body.replaceChildren(filters, count, list);
    if (nextBefore != null) { more.textContent = '加载更多'; body.append(more); }
  };
  void load();
  return section;
}

// One repository skill, read-only: the bot reads it from the default branch; it is changed in the repository.
function ruleCard(path) {
  const row = current.rules?.files.find(file => file.path === path), section = card(ruleInfo(path)[1]);
  section.classList.add('rule-card'); section.dataset.rulePath = path;
  if (!row) { section.append(note(current.rules ? '默认分支没有这个文件。' : '暂时读不到仓库 skill，稍后再试。')); return section; }
  const meta = element('div', '', 'rule-meta'); meta.append(element('code', path), element('span', '默认分支的仓库文件，在仓库里修改', 'muted'));
  section.append(meta, collapsible(`内容（${row.effective.split('\n').length} 行）`, row.effective));
  return section;
}
// The .bot/ files a repository still has (#935): imported once at the upgrade, never read since, safe to delete.
function retiredRulesNotice(rules = current.rules) {
  const box = element('div', '', 'retired-rules'); box.dataset.retiredRules = '';
  box.append(element('strong', '仓库里的 .bot/ 文件已迁入角色配置，可以删除'),
    note(`默认分支还有 ${rules.retired_files.join('、')}。bot 已不再读取 .bot/：规则在 Manager 提示词的章节里，检视和开发标签在「基本与自动化」里，运行环境、资源覆写与 SSH 主机统一在「运行环境」里。${rules.imported?.files?.length ? `升级时已导入 ${rules.imported.files.join('、')}。` : ''}从仓库删除这些文件不会改变 bot 的行为。`));
  return box;
}
function ruleSync() {
  const id = current.id, section = element('div', '', 'rule-sync'), source = note(''), message = element('p', '', 'view-error');
  message.setAttribute('role', 'status');
  const describe = () => { source.textContent = current.rules?.sha ? `默认分支提交 ${current.rules.sha.slice(0, 12)} · ${timestamp(current.rules.updated_at)}` : current.rules ? '尚未读取默认分支，任务开始时会读取。' : '暂时无法读取仓库 skill，点击刷新重试。'; };
  const refresh = button('刷新默认分支文件', async () => {
    refresh.disabled = true; refresh.textContent = '正在读取默认分支…'; message.className = 'view-error'; message.textContent = '';
    try {
      const { rules } = await api(`/api/repositories/${id}/rules/refresh`, 'POST', {});
      if (current?.id !== id) return;
      current.rules = rules; describe();
      const holder = section.closest('[data-overview-anchor="rule-sources"]');
      if (holder?.redraw) holder.redraw(`已读取默认分支提交 ${rules.sha.slice(0, 12)}`);
      else { message.className = 'view-success flash'; message.textContent = `已读取默认分支提交 ${rules.sha.slice(0, 12)}`; }
    } catch (err) { message.textContent = readErrorText(err); }
    finally { refresh.disabled = false; refresh.textContent = '刷新默认分支文件'; }
  });
  describe(); section.append(source, refresh, message); return section;
}
