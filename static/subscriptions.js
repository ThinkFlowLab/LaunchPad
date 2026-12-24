// Subscription drafts share the schedule page's login/project lifetime and command receipt.
// Unified Phase 3 (#310): reads and writes the same `channel_event_subscriptions` source of truth as
// `#/conversations/:chatId?section=subscriptions`, projecting every subscription whose `projects` includes this project.
function renderSubscriptionEditor(host, { project, destinations, read, command, model, busy, invalidate, active, historyButton, refresh: reload }) {
  const root = element('section', '', 'subscription-editor-panel');
  root.setAttribute('aria-label', '事件订阅管理');
  host.append(root);
  const address = location.hash;
  const live = () => active() && root.isConnected && address === location.hash;

  const coreAlertLabels = {
    'task.failed': '任务失败',
    'ci.failed': 'CI 失败',
    'ci.recovered': 'CI 恢复',
  };
  const extraEventLabels = {
    'approval.tightened': '审批门禁收紧',
    'review.pruning.suggested': '检视规则裁剪建议',
    'review.hotspot.concurrency': '热点目录并发预警',
    'task.needs_human': '平台任务需人工处理',
    'task.completed': '平台任务完成',
    'review.published': 'AI 检视已发布',
    'board_data.uploaded': '看板数据已上传',
    'issue.opened': 'Issue 新建',
    'issue.labeled': 'Issue 打标签',
    'issue.closed': 'Issue 关闭',
    'issue.commented': 'Issue/PR 评论',
    'issue.assigned': 'Issue 指派',
    'issue.edited': 'Issue 编辑',
    'issue.reopened': 'Issue 重新打开',
    'pull_request.opened': 'PR 新建',
    'pull_request.ready_for_review': 'PR 转为待检视',
    'pull_request.merged': 'PR 已合入',
    'pull_request.closed': 'PR 未合入关闭',
    'pull_request.review_submitted': 'PR 检视提交',
    'pull_request_review_comment.created': 'PR 行内评审评论',
    'pull_request.synchronize': 'PR 推送新提交',
    'pull_request.review_requested': 'PR 请求检视',
    'pull_request.labeled': 'PR 打标签',
    'pull_request.assigned': 'PR 指派',
    'pull_request.edited': 'PR 编辑',
    'pull_request.reopened': 'PR 重新打开',
    'workflow_run.completed': 'Actions 工作流完成',
    'workflow_job.completed': 'Actions 作业完成',
    'check_run.completed': 'PR 检查完成',
    'release.published': 'Release 发布',
  };
  const personalFilterSummary = pf => {
    const f = pf && typeof pf === 'object' ? pf : {};
    const parts = [];
    if (f.mentions_me) parts.push('@我');
    if (f.review_requested_for_me) parts.push('请求我检视');
    if (f.assigned_to_me) parts.push('指派给我');
    if (f.codeowner_me) parts.push('命中 CODEOWNERS');
    if (f.authored_by_me) parts.push('我创建的 PR/Issue');
    if (parts.length && f.exclude_self === false) parts.push('含本人操作');
    return parts.join(' / ');
  };
  const labels = { ...coreAlertLabels, ...extraEventLabels };
  const modeLabel = mode => mode === 'assistant_readonly' ? '助手分析汇报' : '直发通知 · 0 AI 成本';
  const stateLabel = { active: '订阅已启用', paused: '已暂停', deleted: '已解除' };

  const table = scheduleList(['订阅名称', '通知事件', '接收方'], stateLabel, model);
  const controls = element('div', '', 'schedule-toolbar');
  const message = element('p', '', 'muted');
  const context = element('p', '', 'subscription-context');
  const comparison = element('section', '', 'subscription-comparison');
  message.setAttribute('role', 'status');
  comparison.setAttribute('role', 'alert');
  comparison.hidden = true;

  const editor = element('div', '', 'subscription-editor-content');
  const confirmation = element('p');
  confirmation.setAttribute('role', 'status');
  const surface = element('div', '', 'schedule-surface');
  surface.append(controls, confirmation, table.list, message);
  root.append(surface);
  editor.append(context, comparison);

  const show = scheduleDrawer(root, '新建订阅', editor, { close: () => { model.open = false; } });
  let rows = [], next = null, loading = false, ready = false, generation = 0, previewGeneration = 0;
  let projectName = '项目 ' + project, observedAt = null, selected = null;

  const form = document.createElement('form');
  form.className = 'subscription-form';
  form.setAttribute('aria-label', '事件订阅编辑');
  const fields = document.createElement('fieldset');
  fields.className = 'subscription-fields';
  form.append(fields);

  const name = document.createElement('input');
  name.required = true;
  name.setAttribute('aria-label', '订阅名称');

  const deliveryMode = document.createElement('select');
  deliveryMode.setAttribute('aria-label', '投递模式');
  deliveryMode.dataset.testid = 'subscription-delivery-mode';
  for (const [value, caption] of [
    ['direct_template', '直发通知 · 0 AI 成本（固定模板直发、支持免打扰与故障恢复串联）'],
    ['assistant_readonly', '助手分析汇报（强制只读唤醒会话助手分析整理或静默）'],
  ]) {
    const opt = element('option', caption);
    opt.value = value;
    deliveryMode.append(opt);
  }

  const prompt = document.createElement('textarea');
  prompt.rows = 3;
  prompt.maxLength = 8000;
  prompt.setAttribute('aria-label', '助手处理提示词');
  prompt.placeholder = '例如：汇总失败根因、关联 Issue/PR 链接；若无需人工介入请调用 stay_silent。';
  const promptField = field('助手处理提示词（只读唤醒）', prompt);

  const zone = document.createElement('input');
  zone.required = true;
  zone.setAttribute('aria-label', '订阅时区');

  const aggregate = document.createElement('input');
  aggregate.type = 'number';
  aggregate.min = '0';
  aggregate.max = '1440';
  aggregate.step = 'any';
  aggregate.setAttribute('aria-label', '聚合窗口分钟');

  const start = document.createElement('input');
  start.type = 'time';
  start.setAttribute('aria-label', '静默开始');

  const end = document.createElement('input');
  end.type = 'time';
  end.setAttribute('aria-label', '静默结束');

  const quietPolicy = document.createElement('select');
  quietPolicy.setAttribute('aria-label', '静默时段策略');
  for (const [value, caption] of [['defer', '延后到静默结束发送'], ['drop', '静默期内直接丢弃']]) {
    const opt = element('option', caption);
    opt.value = value;
    quietPolicy.append(opt);
  }

  const filterScript = document.createElement('textarea');
  filterScript.rows = 5;
  filterScript.className = 'subscription-script-input';
  filterScript.setAttribute('aria-label', '筛选脚本');
  filterScript.dataset.testid = 'subscription-filter-script';
  filterScript.setAttribute('spellcheck', 'false');
  filterScript.placeholder = '可选（QuickJS WASM 沙箱，0 LLM 成本）：function filter(event, helpers) { return { decision: "match", reason: "..." }; }';

  const enabled = document.createElement('input');
  enabled.type = 'checkbox';
  enabled.setAttribute('aria-label', '启用事件订阅');

  const destination = document.createElement('select');
  destination.required = true;
  destination.setAttribute('aria-label', '订阅目的地');

  const destinationLabel = (id, rowMeta) => {
    const d = destinations.destinations.find(item => item.id === id);
    if (d) return (d.type === 'group' ? '群聊 ' : '私聊 ') + (d.name || d.chat_id);
    if (rowMeta && (rowMeta.chat_name || rowMeta.feishu_chat_id || rowMeta.chat_id)) {
      return (rowMeta.chat_type === 'group' ? '群聊 ' : '私聊 ') + (rowMeta.chat_name || rowMeta.feishu_chat_id || rowMeta.chat_id);
    }
    return '目的地需重新核验 · ' + id;
  };
  const ensureDestination = (id, rowMeta) => {
    if (!id) return;
    if (![...destination.options].some(option => option.value === id)) {
      const option = element('option', destinationLabel(id, rowMeta));
      option.value = id;
      destination.append(option);
    }
  };
  destinations.destinations.forEach(d => ensureDestination(d.id));

  const eventFields = element('div', '', 'subscription-events');
  const checks = {};
  eventFields.setAttribute('role', 'group');
  eventFields.setAttribute('aria-label', '事件类型');
  for (const [key, label] of Object.entries(coreAlertLabels)) {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('aria-label', label);
    checks[key] = input;
    eventFields.append(field(label, input));
  }

  const moreEventsFold = element('details', '', 'fold subscription-more-events');
  moreEventsFold.dataset.testid = 'subscription-more-events';
  const moreEventsGrid = element('div', '', 'subscription-events');
  for (const [key, label] of Object.entries(extraEventLabels)) {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('aria-label', label);
    checks[key] = input;
    moreEventsGrid.append(field(`${label}（${key}）`, input));
  }
  moreEventsFold.append(element('summary', '更多事件类型（全量 33 种）'), moreEventsGrid);

  // #886: a bare `div` maps to generic, where an author name is prohibited; the name needs a role that accepts it.
  const preview = element('div', '', 'subscription-preview');
  preview.setAttribute('role', 'group');
  preview.setAttribute('aria-label', '事件订阅时间预览');
  const errorBox = element('p', '', 'view-error');
  errorBox.setAttribute('role', 'alert');

  const subAdvanced = element('details', '', 'fold subscription-advanced');
  subAdvanced.dataset.testid = 'subscription-advanced';
  subAdvanced.append(
    element('summary', '高级通知条件'),
    field('聚合窗口分钟', aggregate),
    field('订阅时区（IANA）', zone),
    field('静默开始', start),
    field('静默结束', end),
    field('静默时段策略', quietPolicy),
    field('筛选脚本（可选，QuickJS WASM）', filterScript),
  );

  fields.append(
    field('订阅名称', name),
    field('投递模式', deliveryMode),
    promptField,
    eventFields,
    moreEventsFold,
    field('订阅目的地', destination),
    consoleLink('#/identity', '管理会话绑定和范围'),
    subAdvanced,
    field('启用事件订阅', enabled),
    preview,
  );

  const syncModeFields = () => {
    const isAssistant = deliveryMode.value === 'assistant_readonly';
    promptField.hidden = !isAssistant;
    prompt.required = isAssistant;
    aggregate.max = isAssistant ? '60' : '1440';
  };

  const renderDryRunSummary = (dryRun, tz) => {
    const box = element('div', '', 'subscription-dry-run');
    box.dataset.testid = 'subscription-dry-run-result';
    const summaryParts = [
      `扫描近 ${dryRun.window_days || 7} 天事件 ${dryRun.scanned_events} 条`,
      `基础过滤命中 ${dryRun.stage1_matched} 条`,
    ];
    if (dryRun.script_counts) {
      const c = dryRun.script_counts;
      summaryParts.push(`脚本评估 ${dryRun.script_evaluated} 条（命中 ${c.match} / 忽略 ${c.ignore} / 未知 ${c.unknown} / 报错 ${c.error}）`);
    }
    if (dryRun.quiet_dropped) summaryParts.push(`静默丢弃 ${dryRun.quiet_dropped} 条`);
    summaryParts.push(`预计触发 ${dryRun.estimated_triggers} 次（0 LLM 成本）`);
    box.append(element('strong', '近 7 天历史试跑结果'), note(summaryParts.join(' · ')));
    const samples = Array.isArray(dryRun.sample_matches) ? dryRun.sample_matches : [];
    if (samples.length) {
      for (const item of samples.slice(0, 5)) {
        const decision = item.script_decision ? ` [${item.script_decision}]` : '';
        const reason = item.script_reason ? ` · ${item.script_reason}` : '';
        box.append(note(`${labels[item.event_type] || item.event_type}${decision} · ${item.title || item.dedup_key} · ${stamped(item.created_at, tz)}${reason}`));
      }
    } else {
      box.append(note('近 7 天记录中没有命中当前条件的事件。'));
    }
    return box;
  };

  const previewButton = button('预览事件订阅时间', async () => {
    if (!live() || !ready || loading) return;
    const spec = capture();
    const signature = JSON.stringify(spec);
    const request = ++previewGeneration;
    preview.textContent = '正在核验当前订阅草稿…';
    try {
      const result = await read('preview_subscription', { subscription: spec });
      if (!live() || request !== previewGeneration || signature !== JSON.stringify(capture())) return;
      const at = value => value == null ? '未安排发送' : stamped(value,result.timezone);
      preview.replaceChildren(
        note('假设此刻收到一条事件；这不是已经安排的触发或实际通知。'),
        facts([
          ['投递模式', modeLabel(result.subscription?.delivery_mode || spec.delivery_mode)],
          ['事件收到', at(result.event_received_at)],
          ['聚合结束', at(result.aggregation_ends_at)],
          ['最早发送', at(result.first_send_at)],
          ['接收方', destinationLabel(result.destination.id, selected)],
        ]),
      );
      errorBox.textContent = '';
    } catch (error) {
      if (!live() || request !== previewGeneration) return;
      if (!destinationError(error) && invalidate(error)) return;
      preview.textContent = '发送时间未知，请修正后重新预览。';
      errorBox.textContent = destinationError(error)
        ? '目的地或受众需要重新核验；草稿已保留。' + readErrorText(error)
        : readErrorText(error);
    }
  }, 'quiet');

  const dryRunButton = button('试跑近 7 天事件', async () => {
    if (!live() || !ready || loading) return;
    const spec = capture();
    if (!spec.events.length) { errorBox.textContent = '至少选择一种事件。'; return; }
    const signature = JSON.stringify(spec);
    const request = ++previewGeneration;
    preview.textContent = '正在试跑近 7 天历史事件（0 LLM 成本）…';
    try {
      const result = await read('preview_subscription', { subscription: spec, include_dry_run: true });
      if (!live() || request !== previewGeneration || signature !== JSON.stringify(capture())) return;
      const nodes = [];
      if (result.dry_run) nodes.push(renderDryRunSummary(result.dry_run, result.timezone));
      preview.replaceChildren(...nodes);
      errorBox.textContent = '';
    } catch (error) {
      if (!live() || request !== previewGeneration) return;
      if (!destinationError(error) && invalidate(error)) return;
      preview.textContent = '近 7 天试跑失败，请修正后重试。';
      errorBox.textContent = destinationError(error)
        ? '目的地或受众需要重新核验；草稿已保留。' + readErrorText(error)
        : readErrorText(error);
    }
  }, 'quiet');
  dryRunButton.dataset.testid = 'subscription-dry-run-btn';

  const save = element('button', '保存事件订阅');
  save.type = 'submit';
  save.dataset.subscriptionWrite = '1';
  const actions = element('div', '', 'schedule-footer');
  actions.append(previewButton, dryRunButton, save);
  form.append(errorBox, actions);

  const templatesWrap = element('div', '', 'subscription-templates');
  templatesWrap.dataset.testid = 'subscription-templates';
  const failureTemplate = button('使用失败时通知模板', applyFailureTemplate);
  const assistantTemplate = button('使用关键变更助手汇报模板', applyAssistantTemplate, 'quiet');
  templatesWrap.append(failureTemplate, assistantTemplate);
  editor.append(templatesWrap, form);

  const defaults = () => ({
    name: '项目事件',
    delivery_mode: 'direct_template',
    prompt: '',
    filter_script: null,
    destination_id: destinations.destinations[0]?.id || '',
    events: ['task.failed'],
    projects: [project],
    aggregate_ms: 300000,
    timezone: 'Asia/Shanghai',
    quiet_policy: 'defer',
    enabled: true,
  });

  const capture = () => {
    const mode = deliveryMode.value === 'assistant_readonly' ? 'assistant_readonly' : 'direct_template';
    const rawScript = String(filterScript.value || '').trim();
    const preserved = selected?.spec || {};
    const out = {
      name: name.value,
      delivery_mode: mode,
      destination_id: destination.value,
      events: Object.entries(checks).filter(([, node]) => node.checked).map(([key]) => key),
      projects: [project],
      aggregate_ms: Math.round(Number(aggregate.value) * 60000),
      timezone: zone.value,
      quiet_start: start.value || undefined,
      quiet_end: end.value || undefined,
      quiet_policy: quietPolicy.value || 'defer',
      enabled: enabled.checked,
    };
    if (mode === 'assistant_readonly' || String(prompt.value || '').trim()) {
      out.prompt = prompt.value;
    }
    if (rawScript) {
      out.filter_script = filterScript.value;
    } else if (selected?.spec?.filter_script) {
      out.filter_script = null;
    }
    if (preserved.filters && Object.keys(preserved.filters).length) out.filters = preserved.filters;
    if (preserved.personal_filters && Object.keys(preserved.personal_filters).length) {
      out.personal_filters = preserved.personal_filters;
    }
    if (preserved.cooldown_ms) out.cooldown_ms = preserved.cooldown_ms;
    if (preserved.max_triggers_per_day) out.max_triggers_per_day = preserved.max_triggers_per_day;
    if (preserved.max_script_error_escalations_per_day) {
      out.max_script_error_escalations_per_day = preserved.max_script_error_escalations_per_day;
    }
    return out;
  };

  const destinationError = error => error.code?.startsWith('channel_') || error.code?.startsWith('schedule_destination_');

  function fill() {
    const spec = model.fields || selected?.spec || defaults();
    ensureDestination(spec.destination_id, selected);
    name.value = spec.name || '';
    deliveryMode.value = spec.delivery_mode === 'assistant_readonly' ? 'assistant_readonly' : 'direct_template';
    prompt.value = spec.prompt || '';
    filterScript.value = spec.filter_script || '';
    zone.value = spec.timezone || 'Asia/Shanghai';
    aggregate.value = String((spec.aggregate_ms ?? 0) / 60000);
    start.value = spec.quiet_start || '';
    end.value = spec.quiet_end || '';
    quietPolicy.value = spec.quiet_policy === 'drop' ? 'drop' : 'defer';
    destination.value = spec.destination_id || '';
    enabled.checked = spec.enabled !== false;
    const evList = Array.isArray(spec.events) ? spec.events : [];
    for (const [key, node] of Object.entries(checks)) node.checked = evList.includes(key);
    if (evList.some(ev => Object.hasOwn(extraEventLabels, ev))) moreEventsFold.open = true;
    syncModeFields();
  }

  function applyFailureTemplate() {
    deliveryMode.value = 'direct_template';
    prompt.value = '';
    name.value = '失败时通知';
    for (const [key, node] of Object.entries(checks)) {
      node.checked = key === 'task.failed' || key === 'ci.failed';
    }
    if (destination.options.length && !destination.value) destination.selectedIndex = 0;
    enabled.checked = true;
    syncModeFields();
    changed();
    preview.textContent = '任务或 CI 失败时直发模板通知（0 AI 成本）。请核对接收方后保存。';
  }

  function applyAssistantTemplate() {
    deliveryMode.value = 'assistant_readonly';
    name.value = '关键变更助手汇报';
    prompt.value = '汇总工作流失败根因、关键 PR 合入或待人工处理任务的摘要与链接；若无异常或无需人工介入请调用 stay_silent。';
    const picked = new Set(['workflow_run.completed', 'pull_request.merged', 'task.needs_human']);
    for (const [key, node] of Object.entries(checks)) node.checked = picked.has(key);
    moreEventsFold.open = true;
    if (destination.options.length && !destination.value) destination.selectedIndex = 0;
    aggregate.value = '2';
    enabled.checked = true;
    syncModeFields();
    changed();
    preview.textContent = '命中事件后以严格只读模式唤醒会话助手分析整理并汇报。请核对接收方与提示词后保存。';
  }

  // Freeze both versions at the first edit; a read or time preview must not silently rebase this draft.
  function changed() {
    if (!live()) return;
    syncModeFields();
    if (!model.fields) {
      model.draftRevision = model.lastReadRevision;
      model.baseRevision = selected?.revision ?? null;
    }
    model.fields = capture();
    model.error = '';
    model.flash = '';
    errorBox.textContent = '';
    ++previewGeneration;
    preview.textContent = '草稿已修改，请重新预览发送时间。';
    if (model.conflict) drawComparison();
    update();
  }
  fields.addEventListener('input', changed);
  fields.addEventListener('change', changed);

  form.onsubmit = event => {
    event.preventDefault();
    if (!live() || !ready || loading || busy() || model.conflict || (selected && (!selected.editable || selected.multi_project || selected.project_scope === 'all_accessible'))) return;
    const spec = capture();
    if (!spec.events.length) { errorBox.textContent = '至少选择一种事件。'; return; }
    if (spec.delivery_mode === 'assistant_readonly' && !String(spec.prompt || '').trim()) {
      errorBox.textContent = '助手分析汇报模式需要填写助手处理提示词。';
      return;
    }
    if (!model.fields) {
      model.fields = spec;
      model.draftRevision = model.lastReadRevision;
      model.baseRevision = selected?.revision ?? null;
    }
    void command(
      model.selected ? 'subscription.update' : 'notification.register',
      model.selected ? { id: model.selected, revision: model.baseRevision, subscription: spec } : { subscription: spec },
      model.draftRevision,
    );
  };

  function openEditor() {
    model.open = true;
    templatesWrap.hidden = !!model.selected;
    show(!model.selected ? '新建订阅' : (selected?.editable && !selected?.multi_project && selected?.project_scope !== 'all_accessible') ? '编辑订阅' : '查看订阅');
  }

  async function select(row) {
    if (busy() || !live() || !ready) return;
    if (model.fields && row && model.selected === row.id) { openEditor(); return; }
    if (model.fields && !await askConfirm({
      title: '切换订阅并放弃未保存修改？',
      body: ['只清除当前订阅草稿，计划表单保留。'],
      action: '切换订阅',
    })) return;
    if (!live()) return;
    Object.assign(model, {
      selected: row?.id || '',
      fields: null,
      baseRevision: row?.revision ?? null,
      draftRevision: null,
      conflict: false,
      candidate: null,
      error: '',
      flash: '',
    });
    selected = row || null;
    ++previewGeneration;
    preview.replaceChildren();
    errorBox.textContent = '';
    drawComparison();
    fill();
    update();
    openEditor();
  }

  const fresh = button('新建订阅', () => select(null), 'btn-primary');
  const refresh = button('重新读取事件订阅', () => load(false));
  const more = button('加载更多订阅', () => load(true));
  const resume = button('继续编辑草稿', openEditor);
  controls.append(table.filter, resume, historyButton('发送记录', 'list_notification_deliveries'), fresh);
  const links = element('div', '', 'schedule-links');
  links.append(more, refresh, button('刷新定时与通知', reload));
  root.append(links);

  const rowActions = [];
  function drawList() {
    table.clear();
    rowActions.length = 0;
    for (const row of rows) {
      const buttons = element('div', '');
      const isAllAccessible = row.project_scope === 'all_accessible' || row.all_accessible === true;
      const canEditHere = row.editable && !row.multi_project && !isAllAccessible;
      const choose = button(canEditHere ? '编辑' : '查看', () => select(row));
      choose.setAttribute('aria-label', canEditHere ? '编辑订阅' : '查看订阅');
      choose.dataset.subscriptionSelect = '1';
      buttons.append(choose);

      if (row.conversation_url) {
        const convLink = consoleLink(row.conversation_url, '会话视图');
        convLink.className = 'button-link quiet';
        buttons.append(convLink);
      }

      if (row.editable) {
        const options = [];
        for (const [action, label] of [['pause', '暂停订阅'], ['resume', '恢复订阅'], ['delete', '解除订阅']]) {
          if (action === 'pause' && row.state !== 'active' || action === 'resume' && row.state !== 'paused') continue;
          const node = button(label, async () => {
            if (!live() || !ready || loading || busy()) return;
            if (action === 'delete' && !await askConfirm({
              title: '解除事件订阅？',
              body: [row.spec.name, '仍待发送的通知会停止；已送达记录保留。'],
              action: '解除订阅',
            })) return;
            if (!live() || !ready || loading || busy()) return;
            void command('subscription.' + action, { id: row.id, revision: row.revision }, model.lastReadRevision);
          }, action === 'delete' ? 'quiet destructive' : 'quiet');
          rowActions.push(node);
          options.push(node);
        }
        buttons.append(scheduleMore(row.spec.name, ...options));
      }

      const mode = row.delivery_mode || row.spec.delivery_mode || 'direct_template';
      const title = element('div', '', 'schedule-name');
      title.append(
        element('strong', row.spec.name),
        element('span', modeLabel(mode), 'status subscription-mode-badge ' + (mode === 'assistant_readonly' ? 'status-info' : 'status-success')),
      );
      if (row.has_filter_script || row.spec.filter_script) {
        title.append(element('span', '筛选脚本', 'status status-warning subscription-mode-badge'));
      }
      if (isAllAccessible) {
        title.append(element('span', '全部有权限项目', 'status status-info subscription-mode-badge'));
      } else if (row.multi_project) {
        title.append(note(`多项目（${row.project_ids.length} 个）`));
      }
      const pfText = personalFilterSummary(row.personal_filters || row.spec?.personal_filters);
      if (pfText) {
        title.append(note('个人筛选：' + pfText));
      }
      if (!row.editable) title.append(note('只读'));
      if (row.reason) title.append(note(row.reason));

      const evSummary = (row.spec.events || []).map(key => labels[key] || key).join('、');
      table.add(
        row.spec.name,
        row.state,
        [title, evSummary, destinationLabel(row.spec.destination_id, row)],
        buttons,
      );
    }
    table.update();
  }

  const describe = spec => [
    spec?.name || '未保存',
    modeLabel(spec?.delivery_mode || 'direct_template'),
    spec?.events?.map(key => labels[key] || key).join('、') || '未选择',
    spec ? spec.aggregate_ms / 60000 + ' 分钟' : '未保存',
    spec?.timezone || '未保存',
    spec?.quiet_start ? spec.quiet_start + '–' + spec.quiet_end : '未设置',
    spec ? destinationLabel(spec.destination_id, selected) : '未保存',
    spec?.enabled ? '启用' : '暂停',
  ];

  function drawComparison() {
    comparison.replaceChildren();
    comparison.hidden = !model.conflict;
    if (!model.conflict) return;
    comparison.append(element('h5', '订阅版本或项目配置已变化，草稿已保留'));
    const candidate = model.candidate;
    if (!candidate) {
      comparison.append(note('先重新读取当前订阅，再比较并明确采用当前版本。'), button('重新读取订阅并比较', () => load(false), 'quiet'));
      return;
    }
    const diffTable = element('table', '', 'subscription-diff');
    const head = element('tr');
    for (const col of ['字段', '当前保存', '你的草稿']) head.append(element('th', col));
    diffTable.append(head);
    const current = describe(candidate.record?.spec);
    const draft = describe(model.fields);
    ['名称', '投递模式', '事件', '聚合', '时区', '静默', '接收方', '启停'].forEach((label, index) => {
      const tr = element('tr');
      tr.append(element('th', label), element('td', current[index]), element('td', draft[index]));
      diffTable.append(tr);
    });
    comparison.append(diffTable);
    if (model.selected && !candidate.record) {
      comparison.append(note('当前订阅已无法读取，请保留草稿或明确切换到新建订阅。'));
      return;
    }
    comparison.append(button('比较后保留订阅草稿并采用当前版本', async () => {
      if (!await askConfirm({
        title: '使用当前订阅版本继续保存草稿？',
        body: ['保存将使用刚展示的版本和你的完整草稿，仍会重新校验当前权限和接收范围。'],
        action: '保留订阅草稿',
      })) return;
      if (!live()) return;
      if (model.candidate !== candidate) {
        errorBox.textContent = '当前版本再次变化，请重新比较。';
        return;
      }
      model.baseRevision = candidate.record?.revision ?? null;
      model.draftRevision = candidate.revision;
      model.conflict = false;
      model.candidate = null;
      model.error = '';
      drawComparison();
      update();
    }, 'quiet'));
  }

  function update() {
    if (!live()) return;
    const isAllAccessible = selected?.project_scope === 'all_accessible' || selected?.all_accessible === true;
    const readonly = !!model.selected && (!selected || !selected.editable || !!selected.multi_project || isAllAccessible);
    fields.disabled = !ready || busy() || readonly;
    save.disabled = !ready || loading || busy() || readonly || !!model.conflict;
    previewButton.disabled = !ready || loading || busy() || readonly;
    dryRunButton.disabled = !ready || loading || busy() || readonly;
    resume.hidden = !model.fields;
    resume.disabled = fresh.disabled = !ready || busy() || loading;
    failureTemplate.disabled = assistantTemplate.disabled = save.disabled;
    refresh.disabled = busy() || loading;
    more.disabled = !ready || busy() || loading;
    more.hidden = next == null;
    for (const node of rowActions) node.disabled = !ready || loading || busy() || !!model.conflict;
    const roleHint = readonly
      ? (selected?.state === 'deleted'
        ? '只读：订阅已解除'
        : isAllAccessible
          ? '只读：全部有权限项目订阅请在对应飞书会话视图中编辑'
          : selected?.multi_project
            ? '只读：多项目订阅请在对应飞书会话视图中编辑项目范围'
            : selected
              ? '只读：这条订阅由其他身份创建'
              : '只读：当前订阅记录不可用')
      : model.selected
        ? '编辑我的订阅'
        : '新建我的订阅';
    context.textContent = '项目范围：' + projectName + ' · ' + roleHint
      + (model.fields ? ' · 草稿未保存' : '')
      + ' · ' + (destination.selectedOptions[0]?.textContent || '尚未选择接收方');
    for (const node of root.querySelectorAll('[data-subscription-select]')) node.disabled = !ready || busy() || loading;
    confirmation.textContent = model.flash || '';
    if (model.error) errorBox.textContent = model.error;
    if (model.conflict && comparison.hidden) drawComparison();
  }

  async function load(append) {
    if (!live() || loading || busy()) return;
    const request = ++generation;
    loading = true;
    message.textContent = '正在读取事件订阅，状态待核验…';
    update();
    try {
      const value = await read('list_subscriptions', { limit: 20, offset: append ? next || 0 : 0 });
      if (!live() || request !== generation) return;
      let incoming = append ? [...rows, ...value.subscriptions] : value.subscriptions;
      // A selected record may sit beyond the first page after a local refresh. Read it within the same project scope.
      if (model.selected && !incoming.some(row => row.id === model.selected)) {
        const exact = await read('list_subscriptions', { id: model.selected, limit: 1 });
        if (!live() || request !== generation) return;
        incoming = [...incoming, ...exact.subscriptions];
      }
      rows = [...new Map(incoming.map(row => [row.id, row])).values()];
      next = value.next_offset;
      model.lastReadRevision=value.revision;
      observedAt = timestamp(new Date());
      selected = rows.find(row => row.id === model.selected) || null;
      ready = true;
      if (model.fields && (model.conflict || model.draftRevision !== value.revision || (model.selected && model.baseRevision !== selected?.revision))) {
        model.conflict = true;
        model.candidate = { revision: value.revision, record: selected };
      } else if (!model.fields) {
        model.baseRevision = selected?.revision ?? null;
        model.conflict = false;
        model.candidate = null;
      }
      message.textContent = rows.length
        ? '已读取 ' + rows.length + ' 条事件订阅（项目与飞书会话统一数据源） · ' + observedAt
        : '当前项目没有事件订阅；事件尚未到达也不会生成通知。';
      fill();
      drawList();
      drawComparison();
      update();
      if (model.open && !root.closest('[hidden]')) openEditor();
    } catch (error) {
      if (!live() || request !== generation || invalidate(error)) return;
      ready = false;
      message.textContent = '事件订阅读取失败，最新状态未知。' + (rows.length ? '保留上次读取的 ' + rows.length + ' 条（' + observedAt + '）。' : '') + readErrorText(error) + '。';
    } finally {
      if (live() && request === generation) {
        loading = false;
        update();
      }
    }
  }

  model.update = () => { if (!live()) return; update(); };
  fill();
  update();
  void load(false);
  void read('list_projects').then(value => {
    if (!live()) return;
    projectName = value.projects?.find(row => String(row.id) === project)?.full_name || projectName;
    update();
  }).catch(error => { if (live()) invalidate(error); });
}
