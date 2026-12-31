// Drawers stay under the project panel so switching projects or losing access removes them too.
function scheduleDrawer(host, title, content, { close, discard = false } = {}) {
  const dialog = element('dialog', '', 'schedule-drawer');
  const head = element('div', '', 'schedule-drawer-head');
  const caption = element('h2', title);
  const feedback = element('div', '', 'schedule-drawer-feedback');
  const body = element('div', '', 'schedule-drawer-body');
  let changed = false;
  async function dismiss() {
    if (discard && changed && !await askConfirm({
      title: '放弃未保存的修改？', body: ['关闭后将丢弃当前修改。'], action: '放弃修改',
    })) return;
    dialog.close();
  }
  const back = button('关闭', dismiss, 'quiet schedule-close');
  head.append(caption, back);
  body.append(content);
  dialog.append(head, feedback, body);
  host.append(dialog);
  dialog.addEventListener('input', () => { changed = true; });
  dialog.addEventListener('cancel', event => { event.preventDefault(); void dismiss(); });
  dialog.addEventListener('close', () => {
    if (dialog.isConnected && !dialog.open) close?.(changed);
    changed = false;
  });
  return (label = title) => {
    if (typeof label !== 'string') label = title;
    caption.textContent = label;
    dialog.setAttribute('aria-label', label);
    if (!dialog.open) dialog.showModal();
    body.scrollTop = 0;
  };
}

function scheduleFold(label, ...children) {
  const fold = element('details', '', 'schedule-fold');
  fold.append(element('summary', label), ...children);
  return fold;
}

function scheduleMore(name, ...actions) {
  const more = scheduleFold('更多', ...actions);
  more.className = 'schedule-more';
  more.firstElementChild.setAttribute('aria-label', name + '的更多操作');
  more.addEventListener('click', event => {
    if (event.target.closest('button')) more.open = false;
  });
  return more;
}

function scheduleList(titles, states, model = {}) {
  const list = element('div', '', 'schedule-list');
  const header = element('div', '', 'schedule-columns');
  const filter = element('select', '', 'schedule-filter');
  filter.setAttribute('aria-label', '按状态筛选');
  for (const [value, label] of Object.entries({ '': '全部状态', ...states })) {
    const option = element('option', label);
    option.value = value;
    filter.append(option);
  }
  for (const title of [...titles, '状态', '操作']) header.append(element('span', title));
  filter.value = model.filter || '';
  const empty = note('');
  const rows = [];
  function update() {
    let count = 0;
    for (const row of rows) {
      row.hidden = !!filter.value && row.dataset.state !== filter.value;
      if (!row.hidden) count++;
    }
    header.hidden = !rows.length;
    empty.hidden = !rows.length || count > 0;
    empty.textContent = '当前列表没有符合筛选条件的记录。';
  }
  filter.onchange = () => { model.filter = filter.value; update(); };
  function clear() {
    rows.length = 0;
    list.replaceChildren(header, empty);
    update();
  }
  function add(name, state, cells, actions, status) {
    const row = element('article', '', 'schedule-row');
    row.setAttribute('aria-label', name);
    row.dataset.state = state;
    cells.forEach((content, i) => {
      const cell = element('div', '', 'schedule-cell');
      if (i) cell.append(element('span', titles[i], 'schedule-caption'));
      cell.append(content);
      row.append(cell);
    });
    const marker = element('div', '', 'schedule-state');
    marker.append(status || element('span', states[state] || state, 'status' + (state === 'active' ? ' status-success' : '')));
    actions.className = 'schedule-actions';
    row.append(marker, actions);
    rows.push(row);
    list.append(row);
    return row;
  }
  clear();
  return { list, filter, clear, add, update };
}

// Unsaved forms and uncertain command keys belong to this login and project only.
let scheduleOwner = null;
const scheduleViews = new Map();
function resetScheduleViews() { scheduleOwner = null; scheduleViews.clear(); }
async function renderSchedules(panel, project) {
  const owner = JSON.stringify([me?.id, me?.actor?.tenant_id, me?.actor?.principal_id]);
  if (scheduleOwner !== owner) { resetScheduleViews(); scheduleOwner = owner; }
  const state = scheduleViews.get(project) || { selected: '', fields: null, envelope: null, receipt: null, sending: false };
  scheduleViews.set(project, state);
  state.subscription ||= { selected: '', fields: null };
  state.subscription.update = null;
  const isSubscription = operation => operation === 'notification.register' || operation?.startsWith('subscription.');
  const markConflict = (operation, message) => { if (!isSubscription(operation) && operation !== 'schedule.update' && operation !== 'schedule.register') return; const target = isSubscription(operation) ? state.subscription : state; target.conflict = /revision.*conflict|revision_changed/.test(message || ''); if(isSubscription(operation)){target.error=message;target.candidate=null;} };
  const container = panel; panel = element('section', '', 'schedule-panel'); container.replaceChildren(panel);
  let accessLost = false;
  const live = () => !accessLost && panel.isConnected && scheduleOwner === owner && owner === JSON.stringify([me?.id, me?.actor?.tenant_id, me?.actor?.principal_id]);
  const feedback = element('div', '', 'schedule-feedback');
  const status = element('p', '', 'muted'); status.setAttribute('role', 'status');
  feedback.append(status);
  panel.append(feedback);
  // Keep command errors and reconciliation reachable inside the active modal.
  panel.addEventListener('beforetoggle', event => {
    if (!event.target.matches('dialog.schedule-drawer')) return;
    if (event.newState === 'open') event.target.querySelector('.schedule-drawer-feedback').append(feedback);
    else panel.prepend(feedback);
  }, true);
  function revoked(error) {
    // Channel audience failures invalidate the destination, while project read authority may still be valid.
    if (error.code?.startsWith('channel_') || error.code?.startsWith('schedule_destination_') || ![401,403].includes(error.status) || !live()) return false;
    accessLost = true; scheduleViews.delete(project);
    panel.replaceChildren(note(error.code === 'capability_forbidden' ? '当前账号没有计划管理权限，请联系项目管理员核对授权。' : '计划访问权限已失效，请按当前授权重新进入。')); return true;
  }
  const target = { project_id: project }, endpoint = '/api/management';
  const read = (operation, args = {}) => api(endpoint + '/query', 'POST', { operation, target, arguments: args });
  let plans, destinations, migrations;
  try { [plans, destinations, migrations] = await Promise.all([read('list_schedules'), read('list_schedule_destinations'), read('list_schedule_migrations', { limit: 100 })]); }
  catch (error) {
    if (!live()) return;
    if (revoked(error)) return;
    status.textContent = '计划上下文未能读取，数量及状态未知：' + readErrorText(error);
    panel.append(button('重新读取计划上下文', () => renderSchedules(container, project), 'quiet')); return;
  }
  if (!live()) return;
  let revision = plans.revision, activePreview = 0;
  const receiptBox = element('section', '', 'schedule-receipt'); receiptBox.setAttribute('aria-label', '计划操作确认记录'); receiptBox.setAttribute('aria-live', 'polite');
  feedback.append(receiptBox);
  const busy = () => state.sending || !!state.envelope;
  const lock = () => {
    // Restore only controls locked by this command. Other sections own their disabled states.
    for (const control of panel.querySelectorAll('input,textarea,select,button')) {
      if (feedback.contains(control) || control.closest('.schedule-records,.schedule-close')) continue;
      if (busy() && !control.disabled) {
        control.dataset.commandLock = '1';
        control.disabled = true;
      } else if (!busy() && control.dataset.commandLock) {
        delete control.dataset.commandLock;
        control.disabled = false;
      }
    }
    reload.hidden = !state.conflict;
    save.disabled = busy() || !!state.conflict;
    kind.disabled = actor.disabled = busy() || !!original;
    state.subscription.update?.();
  };
  function showReceipt() {
    if (!live()) return; receiptBox.replaceChildren(); lock();

    if (!state.envelope) return;
    const operation = state.envelope.operation;
    const subject = isSubscription(operation) ? '订阅' : operation.startsWith('schedule.') ? '计划' : '';
    receiptBox.setAttribute('aria-label', subject + '操作确认记录');
    const receipt = state.receipt;
    receiptBox.append(element('h4', receipt ? '管理确认记录：' + receipt.state : '操作结果待核对'), note('操作绑定项目 ' + project + (state.envelope.arguments.id ? '、对象 ' + state.envelope.arguments.id : '') + '，核对仍使用同一次操作的幂等键。'));
    if (receipt) receiptBox.append(note('确认记录编号：' + receipt.id));
    if (receipt && ['failed','rejected'].includes(receipt.state)) {
      receiptBox.append(note(receipt.result?.error || receipt.state), button(subject ? '返回' + subject + '草稿' : '返回设置', async () => {
        markConflict(operation, receipt.result?.error || '');
        state.envelope = null;
        state.receipt = null;
        if (subject) await renderSchedules(container, project);
        else showReceipt();
      }, 'quiet'));
    } else {
      receiptBox.append(note('尚未确认操作完成，先核对确认记录。'));
      const check = button(receipt ? '刷新' + subject + '操作确认记录' : '核对同一次' + subject + '操作', async () => {
        if (state.sending) return;
        if (!receipt) { await send(); return; }
        state.sending = true; showReceipt();
        try { state.receipt = await api(endpoint + '/commands/' + receipt.id); await finish(); }
        catch (error) { if (live() && !revoked(error)) status.textContent = readErrorText(error); }
        finally { state.sending = false; state.update?.(); }
      }, 'quiet'); check.disabled = state.sending; receiptBox.append(check);
    }
  }
  async function finish() {
    if (!live()) return;
    if (state.receipt?.state === 'succeeded') {
      // Running, pausing or changing a subscription does not save the plan form. Keep unrelated/newer edits.
      const operation = state.envelope.operation;
      if (['schedule.register','schedule.update'].includes(operation) || (operation === 'schedule.delete' && state.selected === state.envelope.arguments.id)) {
        if (state.fields === state.submittedFields) { state.fields = null; state.selected = ''; state.conflict = false; }
      }
      state.editor = '';
      state.subscription.open = false;
      if (['notification.register','subscription.update'].includes(state.envelope?.operation) && state.subscription.fields === state.submittedSubscriptionFields) { state.subscription.fields=null; state.subscription.selected=state.receipt.result?.subscription?.id || state.subscription.selected; state.subscription.conflict=false; state.subscription.error=''; }
      if (state.envelope?.operation==='subscription.delete' && state.subscription.selected===state.envelope.arguments.id && state.subscription.fields===state.submittedSubscriptionFields) { state.subscription.selected='';state.subscription.fields=null;state.subscription.conflict=false; }
      if(isSubscription(state.envelope?.operation))state.subscription.flash=({'notification.register':'事件订阅已保存','subscription.update':'事件订阅已保存','subscription.pause':'事件订阅已暂停','subscription.resume':'事件订阅已恢复','subscription.delete':'事件订阅已解除'})[state.envelope.operation]||'订阅操作已完成';
      state.envelope = null; state.receipt = null; state.sending = false; state.submittedFields = null; state.submittedSubscriptionFields=null;
      await renderSchedules(container, project);
    }
  }
  async function send() {
    if (!live() || state.sending || !state.envelope) return;
    const replay = !!state.uncertain; state.sending = true; showReceipt();
    // What the command answered, for the caller that submitted it: a panel renders its own receipt from it, while
    // finish() may already have re-rendered this view and emptied state.receipt.
    let outcome;
    try { state.receipt = await api(endpoint + '/commands', 'POST', state.envelope); state.uncertain = false; outcome = { receipt: state.receipt }; await finish(); }
    catch (error) {
      if (!live()) return;
      if (revoked(error)) return;
      if (!replay && error.status >= 400 && error.status < 500 && !error.message.includes('idempotency_conflict')) { markConflict(state.envelope.operation,error.message); state.envelope = null; state.receipt = null; }
      else state.uncertain = true;
      status.textContent = (error.code === 'schedule_occurrence_in_progress' ? '上次检查还在进行，完成后才能再运行' : readErrorText(error)) + '。草稿已保留；先核对当前版本或原确认记录。';
      outcome = { error };
    } finally { state.sending = false; state.update?.(); }
    return outcome;
  }
  state.update = () => { if (!live()) return; if (state.receipt?.state === 'succeeded') void finish(); else showReceipt(); };
  const command = async (operation, args, expectedRevision = revision) => {
    if (!live() || state.envelope || state.sending) return;
    if ((isSubscription(operation) && state.subscription.conflict) || (['schedule.register','schedule.update'].includes(operation) && state.conflict)) { status.textContent='请先重新读取并比较当前版本，再明确保留草稿。'; return; }
    status.textContent = '';
    const key = 'console-schedule:' + crypto.randomUUID();
    state.envelope = { operation, target, arguments: args, expected_revision: expectedRevision,
      idempotency_key: key, source_conversation: 'console:schedules', source_message: key };
    state.receipt = null; state.uncertain = false; state.submittedFields = state.fields; state.submittedSubscriptionFields=state.subscription.fields; return await send();
  };
  const select = (label, options) => {
    const input = document.createElement('select'); input.setAttribute('aria-label', label); input.dataset.scheduleField = label;
    for (const [value, caption] of options) { const o = element('option', caption); o.value = value; input.append(o); }
    return input;
  };
  // The same for a few fixed choices, with its own caption.
  const segments = (label, name, choices) => { const node = segmentedField(label, choices, { name }); node.dataset.scheduleField = label; return node; };
  const input = (label, value, type = 'text') => { const node = document.createElement('input'); node.type = type; node.value = value; node.setAttribute('aria-label', label); node.dataset.scheduleField = label; return node; };
  // #1027: the one kind of project plan is the project scheduled task (manager.check). Its results stay in the project; a
  // scheduled summary in Feishu is a timer on that chat, run by the chat's own assistant.
  const editable = item => item.state !== 'deleted' && item.spec.workflow === 'manager.check';
  const nav = element('nav', '', 'project-subtabs schedule-tabs');
  nav.setAttribute('aria-label', '定时与通知分类');
  const slots = new Map();
  const ctx = { project, read, command, busy, invalidate: revoked, active: live };
  const refresh = () => renderSchedules(container, project);
  const recordsHost = element('div', '', 'schedule-history');
  const showRecords = scheduleDrawer(panel, '运行与通知记录', recordsHost);
  const records = renderScheduleRecords(recordsHost, { project, read, invalidate: revoked });
  function historyButton(label, operation) {
    return button(label, () => { showRecords(); records.select(operation); });
  }
  const plansPane = element('div', '', 'schedule-pane');
  const toolbar = element('div', '', 'schedule-toolbar');
  const summary = element('section', '', 'schedule-surface');
  summary.setAttribute('aria-label', '项目定时任务列表');
  plansPane.append(summary);
  const form = document.createElement('form');
  const name = input('计划名称', '项目定时任务'), kind = segments('执行身份类型', 'schedule_kind', [['personal', '个人计划'], ['project', '项目服务计划']]);
  const actor = select('项目服务身份', (destinations.services ?? []).map(s => [s.id, s.maintenance + ' · ' + s.id.slice(0, 8)]));
  const maintainer = select('项目维护人', (destinations.maintainers ?? [{ id: me.id, name: userDisplayName(me) }]).map(s => [s.id, s.name]));
  const zone = input('计划时区', 'Asia/Shanghai'), recurrence = segments('重复方式', 'schedule_recurrence', [['cron', 'Cron（本地时间）'], ['interval', '固定周期']]);
  const cron = input('Cron 表达式', '0 9 * * *'), interval = input('固定周期分钟', '1440', 'number');
  const presets=[['0 2 * * *','每天 02:00'],['0 9 * * *','每天 09:00'],['0 18 * * *','每天 18:00'],['0 9 * * 1','每周一 09:00'],['custom','自定义','在下方填写 Cron 或固定周期。']];
  const preset=segments('常用触发时间','schedule_preset',presets),timeRules=element('details','','fold schedule-time-rules');
  timeRules.dataset.testid='schedule-time-rules';
  timeRules.append(element('summary','高级时间规则（Cron / 固定周期）'),recurrence,field('Cron（分 时 日 月 周）',cron),field('固定周期分钟',interval));
  // #744: the summary and the advanced fold follow every edit of the time fields, not only the load,
  // the first screen and the template. A hand-typed Cron that matches a preset shows that preset; one
  // that does not shows 自定义 and keeps the advanced rules open. `collapsePreset` is only passed by
  // the internal syncs, so typing never shuts a fold the operator opened themselves.
  preset.value = '0 9 * * *';
  const syncPreset = (collapsePreset = false) => {
    const matched = recurrence.value === 'cron' && presets.some(([value]) => value === cron.value);
    preset.value = matched ? cron.value : 'custom';
    if (!matched) timeRules.open = true; else if (collapsePreset) timeRules.open = false;
  };

  const start = input('有效期开始', new Date().toISOString(), 'text'), end = input('有效期结束（可留空）', '', 'text');
  const checkMode = segments('执行模式', 'schedule_mode', [['default', '常规项目定时任务'], ['overview_caretaking', '仓库概览与日常看护评估']]);
  const checkModeField = checkMode;
  const caretakingHint = note('只读评估仓库健康度和目标进展，可在项目总览查看快照。不会改代码或自动发 Issue。');
  checkModeField.append(caretakingHint);
  const instruction=document.createElement('textarea');instruction.rows=3;instruction.setAttribute('aria-label','要做什么');instruction.dataset.scheduleField='要做什么';
  instruction.placeholder='例如：检查 Nightly 的结果，指标变差就分析原因并提 Issue。';
  const instructionField=field('要做什么',instruction);
  const fileIssues=segments('创建 Issue 的权限','schedule_file_issues',[['inherit','跟随角色（未设置）'],['allow','允许创建或回复'],['deny','拒绝创建或回复']]);
  const fileIssuesField=fileIssues;
  fileIssuesField.append(note('允许或拒绝会覆盖角色设置，仍受项目权限上限约束。'));
  const misfire = segments('遗漏策略', 'schedule_misfire', [['skip', '跳过遗漏'], ['once', '宽限期内只补一次']]), grace = input('宽限期分钟', '1', 'number');
  timeRules.append(field('计划时区（IANA）',zone),field('有效期开始（ISO 时间）',start),field('有效期结束（可留空）',end),misfire,field('宽限期分钟',grace));
  const limits = {};
  const budgetBox = element('details', ''); budgetBox.append(element('summary', '运行限制'));
  for (const [key, label, value] of [['concurrency', '计划并发', 1], ['runtime_ms', '最长运行毫秒', 60000], ['runs', '每天运行次数', 100], ['model_calls', '每天模型调用次数', 0], ['cost_micros', '每天费用上限（微单位）', 0], ['retries', '最大自动重试', 3], ['manual_retries', '人工补发次数上限', 1], ['notifications_per_minute', '每分钟通知数', 10]]) {
    limits[key] = input(label, String(value), 'number'); budgetBox.append(field(label, limits[key]));
  }
  const states = { active:'启用中',paused:'已暂停',deleted:'已删除',unsupported:'处理器未支持' };
  const reasons = { migrated_to_chat_schedule:'已迁移到飞书会话的定时任务', daily_report_retired:'项目日报已停用', schedule_workflow_unsupported:'执行内容已不支持' };
  const time = (value,zone) => value == null ? '无记录' : stamped(value,zone);
  const table = scheduleList(['计划名称','触发时间','下次触发'], states, state);
  const resumeDraft = button('继续编辑草稿', () => openPlan(state.selected));
  resumeDraft.hidden = !state.fields;
  toolbar.append(table.filter, resumeDraft, historyButton('运行记录', 'list_occurrences'),
    button('新建计划', () => openPlan('', true), 'btn-primary'));
  summary.append(toolbar, table.list);
  for (const item of plans.schedules) {
    const p = item.spec;
    const legacy = p.workflow !== 'manager.check';
    const caretaking = p.parameters?.mode === 'overview_caretaking';
    const title = element('div', '', 'schedule-name');
    title.append(element('strong', p.name));
    if (legacy) title.append(note(p.workflow === 'report.daily' ? '项目日报（已停用）' : p.workflow + '（不支持）'));
    if (item.reason) title.append(note(reasons[item.reason] || item.reason));
    const when = p.cron ? presets.find(([value]) => value === p.cron)?.[1] || p.cron : '每 ' + p.interval_ms / 60000 + ' 分钟';
    const actions = element('div', '');
    const info = facts([['执行内容', legacy ? p.workflow : caretaking ? '仓库概览与日常看护评估' : '项目定时任务'],
      ['身份',p.kind === 'personal' ? '个人计划' : '项目服务计划'],['时区',p.timezone],
      ['最近成功',item.last_success == null ? '尚无成功记录' : time(item.last_success,p.timezone)],
      ['维护人',(destinations.maintainers || []).find(person=>person.id===p.maintainer_id)?.name || p.maintainer_id],
      ...(legacy || caretaking ? [] : [['创建 Issue',p.parameters?.file_issues===true?'允许（覆盖角色）':p.parameters?.file_issues===false?'拒绝（覆盖角色）':'跟随角色']]),
      ...(item.migration ? [['迁移', item.migration.outcome==='migrated'?'已迁成会话定时任务':'未迁移']] : [])]);
    const details = button('计划详情', scheduleDrawer(plansPane, p.name, info));
    if (editable(item)) {
      const edit = button('编辑', () => openPlan(item.id));
      edit.setAttribute('aria-label', '编辑计划：' + p.name);
      const items = [details];
      for (const [action, label] of [['pause','暂停计划'],['resume','恢复计划'],['run-now','立即运行一次'],['delete','删除计划']]) {
        if (action === 'pause' && item.state !== 'active' || action === 'resume' && item.state !== 'paused' ||
            action === 'run-now' && (item.state !== 'active' || !item.supported)) continue;
        items.push(button(label, async () => {
          if (action === 'delete' && !await askConfirm({title: '删除计划「' + p.name + '」？', body: ['删除后不再触发，历史记录保留。'], action: '确认删除'})) return;
          await command('schedule.' + action, { id:item.id, revision:item.revision });
        }, action === 'delete' ? 'quiet destructive' : 'quiet'));
      }
      actions.append(edit, scheduleMore(p.name, ...items));
    } else actions.append(details);
    const row = table.add(p.name, item.state, [title, when, item.next_at == null ? '无下次触发' : time(item.next_at,p.timezone)], actions);
    row.dataset.scheduleId = item.id;
  }
  table.update();
  if (!plans.schedules.length) summary.append(note('暂无计划。新建计划后，可在这里查看下次触发时间。'));
  const intro = element('div', '', 'schedule-links');
  intro.append(note('运行结果留在项目任务和 GitHub。'), consoleLink('#/projects/' + project + '/automation', '自动化规则与 Actions 兜底'), consoleLink('#/identity/feishu','管理飞书会话的定时任务'),
    historyButton('触发审计', 'list_schedule_audit'), button('刷新定时与通知', refresh));
  plansPane.append(intro);
  // #1027: the report of the daily report plans moved to chat timers at the upgrade, one entry per plan.
  if (migrations.migrations.length) {
    const outcomes = { migrated:'已迁移', failed:'未迁移', skipped:'已跳过' };
    const why = { schedule_destination_unavailable:'原来的通知目的地已不存在', channel_chat_not_found:'找不到原来的飞书会话', channel_schedule_owner_unavailable:'私聊的主人已不在这个会话', channel_service_binding_missing:'这个群没有群聊助手绑定', plan_deleted:'原计划已删除', plan_expired:'原计划已过期' };
    const notes = { interval_rounded:'固定周期取整为至少 5 分钟，从迁移时开始计算', end_at_not_carried:'会话定时任务没有结束时间，需要时请手动暂停或删除' };
    const record = element('section', '', 'schedule-migrations'); record.setAttribute('aria-label', '项目日报迁移记录');
    record.append(element('h4', '项目日报迁移记录'), note('升级时，原来定时发到飞书的项目日报已迁成同一会话上的会话定时任务，由该会话的助手执行；原计划已停用并保留在上方列表。'));
    for (const m of migrations.migrations) {
      const entry = element('article', '', 'migration-row');
      entry.append(element('strong', m.plan_name), note(outcomes[m.outcome] || m.outcome), facts([
        ['会话', m.chat_type ? (m.chat_type === 'group' ? '群聊' : '私聊') : '无'],
        ['会话定时任务', m.channel_schedule_id ? (m.detail?.timer?.name || m.channel_schedule_id) + (m.detail?.timer?.enabled === false ? '（已暂停，与原计划一致）' : '') : '未创建'],
        ['原因', m.reason ? (why[m.reason] || m.reason) : '无'],
        ...(m.detail?.notes?.length ? [['说明', m.detail.notes.map(n => notes[n] || n).join('；')]] : []),
        ['迁移时间', timestamp(m.created_at)]]));
      record.append(entry);
    }
    intro.append(button('项目日报迁移记录', scheduleDrawer(plansPane, '项目日报迁移记录', record)));
  }
  let original = null, dirty = false, serviceMissing = null;

  const syncFields = () => {
    if (actor.parentElement) actor.parentElement.hidden = kind.value === 'personal';
    if (serviceMissing) serviceMissing.hidden = kind.value === 'personal';
    if (maintainer.parentElement) maintainer.parentElement.hidden = kind.value === 'personal';
    if (cron.parentElement) cron.parentElement.hidden = recurrence.value !== 'cron';
    if (interval.parentElement) interval.parentElement.hidden = recurrence.value !== 'interval';
    fileIssuesField.hidden = checkMode.value === 'overview_caretaking';
    caretakingHint.hidden = !fileIssuesField.hidden;
  };
  kind.onchange = syncFields; checkMode.onchange = syncFields; recurrence.onchange = () => { syncFields(); syncPreset(); };
  for (const node of [cron, interval]) { node.addEventListener('input', () => syncPreset()); node.addEventListener('change', () => syncPreset()); }
  preset.onchange=()=>{if(preset.value!=='custom'){recurrence.value='cron';cron.value=preset.value;}timeRules.open=preset.value==='custom';syncFields();};
  const spec = () => ({ ...(original?.spec ?? {}), destination_id: undefined, name: name.value, kind: kind.value, actor_id: kind.value === 'personal' ? me.id : actor.value,
    owner_id: original?.spec.owner_id ?? me.id, maintainer_id: kind.value === 'personal' ? me.id : maintainer.value,
    workflow: 'manager.check', parameters: (()=>{const parameters={...(original?.spec.parameters ?? {})};parameters.instruction=instruction.value;if(checkMode.value==='overview_caretaking'){parameters.mode='overview_caretaking';delete parameters.file_issues;}else{delete parameters.mode;if(fileIssues.value==='allow')parameters.file_issues=true;else if(fileIssues.value==='deny')parameters.file_issues=false;else delete parameters.file_issues;}return parameters;})(), timezone: zone.value,
    cron: recurrence.value === 'cron' ? cron.value : undefined, interval_ms: recurrence.value === 'interval' ? Number(interval.value) * 60000 : undefined,
    start_at: Date.parse(start.value), end_at: end.value ? Date.parse(end.value) : undefined, enabled: original ? original.state === 'active' : true,
    misfire: misfire.value, grace_ms: Number(grace.value) * 60000,
    limits: Object.fromEntries(Object.entries(limits).map(([key, value]) => [key, Number(value.value)])) });
  // #886: a `pre` maps to generic, where an author name is prohibited; the name needs a role that accepts it.
  const parsed = element('pre', ''); parsed.setAttribute('role', 'group'); parsed.setAttribute('aria-label', '计划预览');
  const contextMeta=element('p','','schedule-context');
  const updateMeta=()=>{contextMeta.textContent='执行时区 · '+zone.value;};
  const fill = () => {
    original = plans.schedules.find(s => s.id === state.selected && editable(s)) ?? null; if (!original) return;
    const p = original.spec; name.value = p.name; kind.value = p.kind; actor.value = p.actor_id; maintainer.value = p.maintainer_id;
    zone.value = p.timezone; recurrence.value = p.cron ? 'cron' : 'interval'; cron.value = p.cron ?? ''; interval.value = String((p.interval_ms ?? 86400000) / 60000);
    start.value = new Date(p.start_at).toISOString(); end.value = p.end_at ? new Date(p.end_at).toISOString() : '';
    misfire.value = p.misfire; grace.value = String(p.grace_ms / 60000); for (const [k, v] of Object.entries(p.limits)) limits[k].value = String(v);
    parsed.textContent = '下次触发：' + (original.next_at ? time(original.next_at,p.timezone) : '无') +
      '\n最近成功：' + (original.last_success ? time(original.last_success,p.timezone) : '尚无');
    checkMode.value=p.parameters?.mode==='overview_caretaking'?'overview_caretaking':'default'; instruction.value=p.parameters?.instruction || ''; fileIssues.value=p.parameters?.file_issues===true?'allow':p.parameters?.file_issues===false?'deny':'inherit'; syncPreset(true); syncFields(); updateMeta();
  };
  async function openPlan(id, fresh = false) {
    if (busy()) return;
    const switching = fresh || state.selected !== id;
    if (switching && dirty && !await askConfirm({title:'切换计划并丢弃未保存修改？',body:['当前计划的未保存修改将被清除。'],action:'切换计划'})) return;
    if (!live()) return;
    if (switching) {
      state.selected = id;
      state.fields = null;
      state.conflict = false;
      dirty = false;
      original = null;
      editor.querySelector('.schedule-conflict')?.remove();
      restore(defaults);
      parsed.textContent = '';
      fill();
      syncPreset(true);
      syncFields();
      updateMeta();
      ++activePreview;
    }
    templates.hidden = !!id;
    state.editor = 'plan';
    resumeDraft.hidden = !dirty;
    showPlan(id ? '编辑计划' : '新建计划');
    showReceipt();
  }
  const identityFold = element('details','','fold schedule-identity-fold');
  identityFold.dataset.testid='schedule-identity-fold';
  identityFold.append(element('summary','高级身份选项'),kind,field('项目服务身份',actor));
  // #851: the project's administrators create its service identity here; project plans (Manager checks) run as it.
  if (destinations.can_manage_project && !(destinations.services ?? []).length) {
    const create = button('创建项目服务身份', async () => {
      create.disabled = true;
      try { await api('/api/identity/service-principals', 'POST', { project_id: project, maintenance: '项目定时检查' }); if (live()) await refresh(); }
      catch (err) { create.disabled = false; if (live()) status.textContent = readErrorText(err); }
    }, 'quiet');
    serviceMissing = element('div', '', 'schedule-service-missing');
    serviceMissing.append(note('本项目还没有服务身份。项目服务计划以它的身份运行，它只拿到你本人在本项目拥有的权限，你失去这些权限时计划随之暂停。'), create);
    identityFold.append(serviceMissing);
  }
  identityFold.append(field('项目维护人',maintainer));
  form.append(field('计划名称',name),checkModeField,instructionField,fileIssuesField,
    preset,timeRules,identityFold,budgetBox);
  const previewAction = button('预览触发时间', async () => {
      const plan=spec(), signature=JSON.stringify(plan), index=++activePreview, id=original?.id;
      parsed.textContent='正在按服务端算法读取未来触发时间…';
      try {
        const p = await read('preview_schedule',{plan,...(id ? {schedule_id:id} : {})});
        if (!live() || index!==activePreview || signature!==JSON.stringify(spec()) || id!==original?.id) return;
        revision=p.revision; parsed.textContent='时区：'+p.timezone+'\n未来触发：\n'+(p.future.length ? p.future.map(t=>time(t,p.timezone)).join('\n') : '无下一次触发');
      } catch(error) { if (live() && index===activePreview && !revoked(error)) { parsed.textContent=error.code === 'schedule_has_no_future_occurrence' ? '无下一次触发：按当前时间规则与有效期，服务端找不到未来触发。' : '未来触发状态未知；请重新预览。'; status.textContent = readErrorText(error); } }
    },'quiet');
  const save = element('button', '保存计划'); save.type = 'submit'; save.dataset.scheduleWrite='1'; form.append(save);
  form.onsubmit = e => { e.preventDefault(); if (save.disabled) return; void command(original ? 'schedule.update' : 'schedule.register', original ? { id: original.id, revision: original.revision, plan: spec() } : { plan: spec() }); };
  const controls = () => [...form.querySelectorAll('[data-schedule-field]')];
  const capture = () => Object.fromEntries(controls().map(node=>[node.dataset.scheduleField,{value:node.value,checked:node.checked}]));
  function restore(values) {
    for (const node of controls()) {
      const value=values[node.dataset.scheduleField];
      if (value) { node.value=value.value; if(node.type==='checkbox')node.checked=value.checked; }
    }
  }
  const defaults = capture();
  if (state.selected) fill();
  if (state.selected && !original) {
    if (state.fields) status.textContent = '原计划已不可编辑。请先核对保留的草稿。';
    state.editor = '';
    state.conflict = !!state.fields;
  }
  if (state.fields) {
    // A refresh or a command in another tab must not silently rebase an edit onto a newer plan.
    if (original && state.baseRevision !== original.revision) state.conflict = true;
    restore(state.fields);
  }
  dirty=!!state.fields;
  function changed() {
    if (!dirty) state.baseRevision = original?.revision;
    dirty=true;
    resumeDraft.hidden=false;
    state.fields=capture();
    updateMeta();
    ++activePreview;
    parsed.textContent='表单已修改，请重新预览当前时间和计划。';
  }
  form.addEventListener('input',changed);
  form.addEventListener('change',changed);
  const previewBox=element('aside','','schedule-time-preview');previewBox.setAttribute('aria-label','触发时间预览');
  previewBox.append(contextMeta,parsed);
  const footer = element('div', '', 'schedule-footer');
  footer.append(previewAction, save);
  form.append(previewBox, footer);
  const editor=element('div','','schedule-editor-layout');
  editor.append(form);
  const showPlan = scheduleDrawer(plansPane, '新建计划', editor, { close: () => { state.editor = ''; } });
  const reload=button('刷新定时与通知',refresh);
  editor.prepend(reload);
  reload.hidden = !state.conflict;
  if (state.conflict && (original || !state.selected)) {
    const comparison=element('section','','schedule-conflict');comparison.setAttribute('role','alert');
    comparison.append(element('h4','计划版本已变化，草稿已保留'),note('请核对重新读取的计划，再决定是否采用当前版本。'),element('pre',JSON.stringify(original?.spec ?? plans.schedules.map(s => s.spec.name),null,2)),button('比较后保留草稿并采用当前版本',async()=>{
      if(!await askConfirm({title:'使用当前版本保存草稿？',body:['当前服务端计划已展示在比较区；后续保存将使用重新读取的版本和你的草稿。'],action:'保留草稿'}))return;
      if (!live()) return;
      state.baseRevision = original?.revision;
      state.conflict=false;comparison.remove();showReceipt();
    },'quiet'));editor.prepend(comparison);
  }
  syncPreset(true); syncFields(); updateMeta();
  const templates = element('div', '', 'schedule-templates');
  templates.dataset.testid = 'schedule-templates';
  function applyTemplate(caretaking) {
    name.value = caretaking ? '每日仓库概览看护' : '项目定时任务';
    kind.value = caretaking && destinations.services?.length ? 'project' : 'personal';
    checkMode.value = caretaking ? 'overview_caretaking' : 'default';
    recurrence.value='cron';
    cron.value=caretaking ? '0 2 * * *' : '0 9 * * *';
    fileIssues.value='inherit';
    syncPreset(true);
    syncFields();
    changed();
  }
  templates.append(button('使用项目定时任务模板', () => applyTemplate(false)),
    button('使用仓库概览看护模板', () => applyTemplate(true)),
    note('定时 Actions 延迟兜底触发已内置在「项目设置 → 自动化规则」，无需新建项目定时任务。'));
  form.prepend(templates);

  function activate(key) {
    state.tab = key;
    for (const [id, slot] of slots) {
      slot.pane.hidden = id !== key;
      slot.control.setAttribute('aria-pressed', String(id === key));
      if (id === key && slot.mount) {
        slot.mount(slot.pane);
        slot.mount = null;
      }
    }
  }
  panel.append(nav);
  for (const [key, label, mount] of [
    ['plans', '定时任务', null],
    ['notifications', '飞书通知', host => {
      renderSubscriptionEditor(host, { ...ctx, destinations, model:state.subscription, historyButton, refresh });
      renderDeliveryWeeklyReport(host, ctx);
    }],
  ]) {
    const control = button(label, () => activate(key), 'quiet project-subtab');
    const pane = key === 'plans' ? plansPane : element('div', '', 'schedule-pane');
    nav.append(control);
    panel.append(pane);
    slots.set(key, { control, pane, mount });
  }
  activate(slots.has(state.tab) ? state.tab : 'plans');
  if (state.editor === 'plan' && state.tab === 'plans' && !records.pending) void openPlan(state.selected);
  if (records.pending) { showRecords(); records.select('list_notification_deliveries'); }
  showReceipt();
}
