// Conversation-scoped GitHub & platform event subscriptions (#159): Stage 1 deterministic filters + optional
// QuickJS WASM executable filter_script (four-state ignore/match/unknown/error) + strict read-only assistant callback.
const eventSubStates = { active: '生效中', paused: '已暂停', deleted: '已删除' };
const eventDeliveryStates = {
  filtered_script: ['脚本已忽略', ''],
  filtered_semantic: ['历史语义过滤', ''],
  pending: ['待触发', 'info'],
  batched: ['已合并触发', 'info'],
  running: ['助手处理中', 'info'],
  delivered: ['已发送消息', 'success'],
  silent: ['助手判定静默', ''],
  suppressed: ['已抑制', 'warning'],
  failed: ['处理失败', 'danger'],
  sending: ['发送中', 'info'],
  sent: ['已发送', 'success'],
  retry: ['待重试', 'warning'],
  unknown: ['结果未知（需核对）', 'warning'],
  dead: ['重试耗尽', 'danger'],
  blocked: ['已阻断', 'warning'],
};
const eventSubFallbackCatalog = [
  { type: 'issue.opened', category: 'github', label: 'Issue 新建' },
  { type: 'issue.labeled', category: 'github', label: 'Issue 打标签' },
  { type: 'issue.closed', category: 'github', label: 'Issue 关闭' },
  { type: 'issue.commented', category: 'github', label: 'Issue/PR 评论' },
  { type: 'issue.assigned', category: 'github', label: 'Issue 指派' },
  { type: 'issue.edited', category: 'github', label: 'Issue 编辑' },
  { type: 'issue.reopened', category: 'github', label: 'Issue 重新打开' },
  { type: 'pull_request.opened', category: 'github', label: 'PR 新建' },
  { type: 'pull_request.ready_for_review', category: 'github', label: 'PR 转为待检视' },
  { type: 'pull_request.merged', category: 'github', label: 'PR 已合入' },
  { type: 'pull_request.closed', category: 'github', label: 'PR 未合入关闭' },
  { type: 'pull_request.review_submitted', category: 'github', label: 'PR 检视提交' },
  { type: 'pull_request_review_comment.created', category: 'github', label: 'PR 行内评审评论' },
  { type: 'pull_request.synchronize', category: 'github', label: 'PR 推送新提交' },
  { type: 'pull_request.review_requested', category: 'github', label: 'PR 请求检视' },
  { type: 'pull_request.labeled', category: 'github', label: 'PR 打标签' },
  { type: 'pull_request.assigned', category: 'github', label: 'PR 指派' },
  { type: 'pull_request.edited', category: 'github', label: 'PR 编辑' },
  { type: 'pull_request.reopened', category: 'github', label: 'PR 重新打开' },
  { type: 'workflow_run.completed', category: 'github', label: 'Actions 工作流完成' },
  { type: 'workflow_job.completed', category: 'github', label: 'Actions 作业完成' },
  { type: 'check_run.completed', category: 'github', label: 'PR 检查完成' },
  { type: 'release.published', category: 'github', label: 'Release 发布' },
  { type: 'task.needs_human', category: 'platform', label: '平台任务需人工处理' },
  { type: 'task.completed', category: 'platform', label: '平台任务完成' },
  { type: 'review.published', category: 'platform', label: 'AI 检视已发布' },
  { type: 'board_data.uploaded', category: 'platform', label: '看板数据已上传' },
  { type: 'task.failed', category: 'platform', label: '任务失败', alert: true },
  { type: 'ci.failed', category: 'platform', label: 'CI 失败', alert: true },
  { type: 'ci.recovered', category: 'platform', label: 'CI 恢复', alert: true },
  { type: 'approval.tightened', category: 'platform', label: '审批门禁收紧', alert: true },
  { type: 'review.pruning.suggested', category: 'platform', label: '检视规则裁剪建议', alert: true },
  { type: 'review.hotspot.concurrency', category: 'platform', label: '热点目录并发预警', alert: true },
];
const eventSubPersonalReasonLabels = {
  mentions_me: '@你',
  review_requested_for_me: '请求你检视',
  assigned_to_me: '指派给你',
  codeowner_me: '命中 CODEOWNERS',
  authored_by_me: '你创建的 PR/Issue',
};
const eventSubPersonalFilterDefs = [
  ['mentions_me', '提及 @我（含所在团队 @org/team）'],
  ['review_requested_for_me', '请求我或所在团队检视 PR'],
  ['assigned_to_me', '指派给我（Issue / PR）'],
  ['codeowner_me', '命中我负责的 CODEOWNERS（基准分支按需解析）'],
  ['authored_by_me', '我创建的 Issue / PR 动态'],
];
const eventSubErrors = {
  channel_event_subscription_forbidden: '只有私聊的本人，或能管理该群聊助手的人可以管理这里的事件订阅。',
  channel_event_subscription_not_found: '找不到这条事件订阅，请刷新本页后重试。',
  channel_event_subscription_revision_conflict: '事件订阅已被其他操作修改，请刷新本页后重试。',
  channel_event_subscription_limit_exceeded: '当前会话的事件订阅数量已达上限（30 条），请先清理不再需要的订阅。',
  channel_event_delivery_mode_invalid: '投递模式仅支持直发通知（direct_template）或助手分析汇报（assistant_readonly）。',
  channel_event_project_scope_invalid: '项目范围仅支持指定项目（selected）或我有权限的全部项目（all_accessible）。',
  channel_event_project_scope_conflict: '选择「我有权限的全部项目」时无需勾选具体项目。',
  channel_event_personal_scope_p2p_only: '仅飞书私聊个人订阅支持「我有权限的全部项目」，群聊订阅必须显式指定本群绑定范围内的项目。',
  channel_event_personal_filters_p2p_only: '个人事件筛选条件（@我、请求检视、指派给我、CODEOWNERS 等）仅支持飞书私聊个人订阅。',
  personal_event_filter_invalid: '个人事件筛选条件格式无效，请检查后重试。',
  github_identity_required: '启用个人 GitHub 事件筛选前，请先在「账号与权限」（#/identity）完成 GitHub 身份绑定。',
  channel_event_projects_required: '请至少显式勾选一个可访问的项目（不支持通配符）。',
  channel_event_project_invalid: '所选项目格式无效，请重新勾选。',
  channel_event_project_wildcard_forbidden: '不支持通配符订阅，请显式选择具体项目。',
  channel_event_project_out_of_scope: '所选项目超出当前会话可访问的范围，请重新勾选。',
  channel_event_types_required: '请至少勾选一个要订阅的事件类型。',
  channel_event_type_invalid: '存在不支持的事件类型，请刷新页面后重新选择。',
  channel_event_filter_invalid: 'Stage 1 过滤条件格式或枚举值无效，请检查后重试。',
  channel_event_quiet_window_invalid: '静默时段需同时填写开始和结束时间（HH:MM），且二者不能相同。',
  channel_event_quiet_policy_invalid: '静默时段策略仅支持延后汇总或静默期丢弃。',
  channel_event_aggregate_invalid: '聚合窗口须在 0 到 3600 秒之间。',
  channel_event_cooldown_invalid: '冷却时间须在 0 到 86400 秒之间。',
  channel_event_quota_invalid: '每日触发上限须为 1–100，每日脚本错误升级上限须为 1–20。',
  channel_event_filter_script_invalid: '筛选脚本语法无效、未定义 function filter(event, helpers) 或超出 16 KiB 上限，请检查后重试。',
  channel_event_delivery_interrupted: '服务重启时中断',
  channel_event_delivery_inactive: '本次投递已结束或已取消',
  channel_event_delivery_failed: '助手处理事件失败',
  script_error_folded: '相同脚本错误指纹已折叠（未重复唤醒助手）',
  script_error_circuit_open: '已达当日脚本错误升级上限，已熔断停止自动唤醒',
  daily_quota_exceeded: '已达当日触发次数上限',
  cooldown_active: '冷却时间内已抑制',
  quiet_dropped: '静默时段内已按策略丢弃',
  subscription_inactive: '订阅已暂停',
  subscription_updated: '订阅条件已变更，旧待处理事件已失效',
  subscription_deleted: '订阅已删除',
  subscription_revoked_or_changed: '订阅已变更或停用，旧待发通知已阻断',
  notification_timeout: '发送超时，送达结果未知（已停止自动重发）',
  notification_result_unknown: '发送结果未知（已停止自动重发，请核对后在项目发送记录人工补发）',
  authority_revoked: '项目权限或会话授权已变化，订阅已自动暂停',
  connector_deleted: '飞书应用连接已删除',
  user_paused: '已手动暂停',
  channel_stopped: '服务正在停止，本次处理已中止',
  invalid_schedule_timezone: '时区无效，请使用 IANA 时区名，例如 Asia/Shanghai。',
  invalid_field: '请完整填写订阅名称、处理提示词、项目、事件类型与时区。',
};
function eventSubError(value) {
  const raw = String(value ?? '');
  if (!raw) return '';
  if (Object.hasOwn(eventSubErrors, raw)) return eventSubErrors[raw];
  const hit = Object.entries(eventSubErrors).find(([key]) => raw.includes(key));
  return hit ? hit[1] : employeeError(raw);
}
function eventSubReasonText(reason) {
  const raw = String(reason ?? '');
  if (!raw) return '';
  if (raw.startsWith('script_unknown:')) return '脚本未知交助手：' + raw.slice('script_unknown:'.length);
  if (raw.startsWith('script_error:')) return '脚本报错交助手：' + raw.slice('script_error:'.length);
  if (raw.startsWith('semantic:')) return '历史语义命中：' + raw.slice('semantic:'.length);
  return eventSubError(raw);
}
function eventSubCsv(raw) {
  return String(raw || '').split(/[\n,，]+/).map(item => item.trim()).filter(Boolean);
}
function eventSubDuration(ms) {
  const value = Math.max(0, Math.round(Number(ms || 0)));
  if (value === 0) return '即时（0 秒）';
  if (value % 60000 === 0) return `${value / 60000} 分钟`;
  return `${Math.round(value / 1000)} 秒`;
}
function eventSubPersonalFilterSummary(pf) {
  const f = pf && typeof pf === 'object' ? pf : {};
  const parts = [];
  if (f.mentions_me) parts.push('@我');
  if (f.review_requested_for_me) parts.push('请求我检视');
  if (f.assigned_to_me) parts.push('指派给我');
  if (f.codeowner_me) parts.push('命中 CODEOWNERS');
  if (f.authored_by_me) parts.push('我创建的 PR/Issue');
  if (parts.length) {
    parts.push(f.exclude_self === false ? '包含本人操作' : '排除本人操作');
  } else if (f.exclude_self === true) {
    parts.push('仅排除本人操作');
  }
  return parts.join(' · ');
}
function eventSubMatchReasonPills(reasons) {
  if (!Array.isArray(reasons) || !reasons.length) return null;
  const wrap = element('span', '', 'channel-event-tags');
  for (const r of reasons) {
    wrap.append(element('span', eventSubPersonalReasonLabels[r] || String(r), 'feishu-binding-badge feishu-binding-badge-info'));
  }
  return wrap;
}
function eventSubFilterSummary(filters) {
  const f = filters && typeof filters === 'object' ? filters : {};
  const parts = [];
  if (f.workflow) parts.push('Workflow: ' + f.workflow);
  if (f.workflow_run_name) parts.push('运行名: ' + f.workflow_run_name);
  if (f.job_name) parts.push('作业名: ' + f.job_name);
  if (f.branch) parts.push('分支: ' + f.branch);
  if (f.base_branch) parts.push('目标分支: ' + f.base_branch);
  if (Array.isArray(f.conclusions) && f.conclusions.length) parts.push('结论: ' + f.conclusions.join('/'));
  if (Array.isArray(f.trigger_events) && f.trigger_events.length) parts.push('触发事件: ' + f.trigger_events.join('/'));
  if (f.exclude_bot_dispatched) parts.push('排除 AI 自身派发');
  if (Array.isArray(f.task_sources) && f.task_sources.length) parts.push('任务来源: ' + f.task_sources.join('/'));
  if (Array.isArray(f.task_outcomes) && f.task_outcomes.length) parts.push('任务结果: ' + f.task_outcomes.join('/'));
  if (Array.isArray(f.labels_any) && f.labels_any.length) parts.push('含标签: ' + f.labels_any.join(', '));
  if (Array.isArray(f.labels_none) && f.labels_none.length) parts.push('排除标签: ' + f.labels_none.join(', '));
  if (Array.isArray(f.authors) && f.authors.length) parts.push('作者: ' + f.authors.join(', '));
  if (Array.isArray(f.assignees) && f.assignees.length) parts.push('指派人: ' + f.assignees.join(', '));
  if (Array.isArray(f.path_patterns) && f.path_patterns.length) parts.push('路径: ' + f.path_patterns.join(', '));
  if (Array.isArray(f.keywords_any) && f.keywords_any.length) parts.push('关键词: ' + f.keywords_any.join(', '));
  if (Array.isArray(f.exclude_actors) && f.exclude_actors.length) parts.push('排除触发者: ' + f.exclude_actors.join(', '));
  if (Array.isArray(f.review_conclusions) && f.review_conclusions.length) parts.push('检视结论: ' + f.review_conclusions.join('/'));
  if (Array.isArray(f.board_sources) && f.board_sources.length) parts.push('看板来源: ' + f.board_sources.join('/'));
  if (Array.isArray(f.rule_ids) && f.rule_ids.length) parts.push('规则 ID: ' + f.rule_ids.join(', '));
  return parts.join(' · ');
}
const EVENT_SUB_SCRIPT_MAX_BYTES = 16384;
const eventScriptDecisionMeta = {
  match: ['脚本命中', 'feishu-binding-badge-success'],
  ignore: ['脚本忽略', 'feishu-binding-badge-muted'],
  unknown: ['脚本未知（交助手）', 'feishu-binding-badge-warning'],
  error: ['脚本报错', 'feishu-binding-badge-danger'],
};
function eventSubUtf8Bytes(text) {
  const s = String(text || '');
  if (!s) return 0;
  if (typeof Blob === 'function') return new Blob([s]).size;
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}
function eventSubDecisionBadge(decision) {
  if (!decision) return null;
  const [label, tone] = eventScriptDecisionMeta[decision] || [String(decision), 'feishu-binding-badge-muted'];
  return element('span', label, 'feishu-binding-badge ' + tone);
}
function eventSubTagPills(tags) {
  if (!Array.isArray(tags) || !tags.length) return null;
  const wrap = element('span', '', 'channel-event-tags');
  for (const tag of tags) {
    wrap.append(element('span', '#' + String(tag), 'channel-event-code-chip'));
  }
  return wrap;
}
function eventSubSchemaFieldType(def) {
  if (!def || typeof def !== 'object') return 'any';
  if (Array.isArray(def.enum) && def.enum.length) return def.enum.map(v => JSON.stringify(v)).join(' | ');
  if (Array.isArray(def.type)) return def.type.join(' | ');
  if (def.type === 'array') {
    const itemType = def.items ? eventSubSchemaFieldType(def.items) : 'any';
    return itemType + '[]';
  }
  return String(def.type || 'any');
}
function eventSubScriptTemplateForEvents(events) {
  const list = Array.isArray(events) ? events : [];
  if (list.some(e => String(e).startsWith('pull_request.'))) {
    return [
      '// @requires pr.changed_files',
      'function filter(event, helpers) {',
      '  const files = helpers.arr(event.data.changed_files);',
      '  if (helpers.anyPathMatch(files, ["docs/**", "*.md"])) {',
      '    return { decision: "ignore", reason: "仅修改文档文件" };',
      '  }',
      '  if (helpers.anyPathMatch(files, ["src/**", "db/migrations/**"])) {',
      '    return { decision: "match", reason: "命中核心代码或迁移改动", tags: ["core"] };',
      '  }',
      '  return { decision: "unknown", reason: "非预期目录改动，交助手判断并完善脚本" };',
      '}',
    ].join('\n');
  }
  if (list.some(e => e === 'workflow_run.completed' || e === 'workflow_job.completed')) {
    return [
      'function filter(event, helpers) {',
      '  const title = helpers.str(event.data.display_title || event.data.workflow_name || event.data.job_name);',
      '  const conclusion = helpers.lower(event.data.conclusion);',
      '  if (conclusion === "success" || conclusion === "skipped") {',
      '    return { decision: "ignore", reason: "运行已成功或跳过" };',
      '  }',
      '  if (conclusion === "failure" && helpers.includesAny(title, ["e2e", "release", "nightly"])) {',
      '    return { decision: "match", reason: "核心巡检/E2E 失败", tags: ["ci-failure"] };',
      '  }',
      '  return { decision: "unknown", reason: "需要助手结合日志确认是否为偶发抖动" };',
      '}',
    ].join('\n');
  }
  return [
    'function filter(event, helpers) {',
    '  const title = helpers.str(event.data.title);',
    '  const labels = helpers.arr(event.data.labels);',
    '  if (helpers.hasAnyLabel(labels, ["wontfix", "duplicate"])) {',
    '    return { decision: "ignore", reason: "已标记忽略标签" };',
    '  }',
    '  if (helpers.hasAnyLabel(labels, ["P0", "bug"]) || helpers.includesAny(title, ["regression", "OOM"])) {',
    '    return { decision: "match", reason: "命中高优先级故障信号", tags: ["priority"] };',
    '  }',
    '  return { decision: "unknown", reason: "边界情况交助手判断" };',
    '}',
  ].join('\n');
}
function eventDeliveryBadge(stateKey) {
  const [caption, tone] = eventDeliveryStates[stateKey] || [String(stateKey || '未知'), ''];
  return element('span', caption, 'status' + (tone ? ' status-' + tone : ''));
}
function eventSubWarningList(warnings, testId) {
  const wrap = element('div', '', 'channel-event-warnings');
  if (testId) wrap.setAttribute('data-testid', testId);
  for (const w of warnings) {
    const prefix = w.repository ? `${w.repository}：` : '';
    const line = element('p', `提示：${prefix}${w.message || eventSubError(w.code)}`, 'feishu-binding-warning');
    line.setAttribute('role', 'status');
    if (w.code) line.dataset.warningCode = String(w.code);
    wrap.append(line);
  }
  return wrap;
}

async function channelEventSubscriptions(chatId, options = {}) {
  const box = element('div', '', 'channel-event-subscriptions');
  box.setAttribute('aria-label', '事件订阅');
  box.setAttribute('data-testid', 'channel-event-subscriptions');
  let savedWarnings = [];

  const load = async () => {
    box.replaceChildren(
      note('统一飞书事件订阅（支持 33 种 GitHub 与平台事件，与项目「飞书通知」共用单一数据源）：可选择「直发通知 · 0 AI 成本」（固定中文模板、支持免打扰双时钟、同故障聚合与恢复关联及未知态人工补发）或「助手分析汇报」（严格只读模式唤醒本会话助手整理汇报或静默）；私聊个人订阅还支持「我有权限的全部项目」与 GitHub 个人关联筛选（@我、请求检视、指派、CODEOWNERS 等），两种模式均支持 Stage 1 过滤、QuickJS WASM 筛选脚本与近 7 天零 LLM 成本试跑。'),
    );
    let data;
    try {
      data = await api(options.listUrl || ('/api/channels/chats/' + chatId + '/event-subscriptions'));
    } catch (err) {
      box.append(note(eventSubError(readErrorText(err))));
      return;
    }

    const catalog = Array.isArray(data.event_catalog) && data.event_catalog.length ? data.event_catalog : eventSubFallbackCatalog;
    const eventLabelMap = new Map(catalog.map(item => [item.type, item.label || item.type]));
    const availableProjects = Array.isArray(data.available_projects) ? data.available_projects : [];
    const subscriptions = Array.isArray(data.subscriptions) ? data.subscriptions : [];
    const isPersonalChat = data.chat_type === 'p2p' || subscriptions.some(s => s.kind === 'personal');
    const githubIdentity = data.github_identity && typeof data.github_identity === 'object' ? data.github_identity : null;

    if (savedWarnings.length) {
      box.append(eventSubWarningList(savedWarnings, 'event-subscription-save-warnings'));
    }

    const list = element('div', '', 'channel-event-sub-list');
    list.setAttribute('data-testid', 'event-subscription-list');
    let fill = () => {};

    for (const s of subscriptions) {
      const row = element('article', '', 'channel-binding channel-event-sub-card');
      row.setAttribute('aria-label', '事件订阅 ' + s.name);
      row.dataset.subscriptionId = s.id;

      const isDirect = s.delivery_mode === 'direct_template';
      const titleRow = element('div', '', 'feishu-row-title');
      titleRow.append(
        element('strong', `${eventSubStates[s.state] || s.state} · ${s.name}`),
        element('span', eventSubStates[s.state] || s.state, 'feishu-binding-badge ' + (s.state === 'active' ? 'feishu-binding-badge-success' : 'feishu-binding-badge-muted')),
        ...(isDirect
          ? [element('span', '直发通知 · 0 AI 成本', 'feishu-binding-badge feishu-binding-badge-success')]
          : [
              element('span', '助手分析汇报', 'feishu-binding-badge feishu-binding-badge-info'),
              element('span', '只读唤醒', 'feishu-binding-badge feishu-binding-badge-info'),
            ]),
      );
      if (s.project_scope === 'all_accessible') {
        titleRow.append(element('span', '全部有权限项目', 'feishu-binding-badge feishu-binding-badge-info'));
      }
      if (s.has_filter_script || s.filter_script) {
        titleRow.append(element('span', '筛选脚本', 'feishu-binding-badge feishu-binding-badge-warning'));
      }
      if (Array.isArray(s.script_dependencies) && s.script_dependencies.length) {
        titleRow.append(element('span', '按需依赖: ' + s.script_dependencies.join(', '), 'feishu-binding-badge feishu-binding-badge-muted'));
      }
      row.append(titleRow);

      const projectsText = s.project_scope === 'all_accessible'
        ? '我有权限的全部项目（按实时权限与当前飞书应用租户范围自动收敛）'
        : Array.isArray(s.project_names) && s.project_names.length
          ? s.project_names.join('、')
          : Array.isArray(s.project_ids) ? s.project_ids.join('、') : '未指定';
      const eventsText = (Array.isArray(s.events) ? s.events : []).map(ev => eventLabelMap.get(ev) || ev).join('、');
      row.append(note('项目：' + projectsText), note('事件：' + eventsText));

      const personalText = eventSubPersonalFilterSummary(s.personal_filters);
      if (personalText) row.append(note('个人匹配：' + personalText));

      const filterText = eventSubFilterSummary(s.filters);
      if (filterText) row.append(note('Stage 1 过滤：' + filterText));

      const guardrailParts = [
        '聚合 ' + eventSubDuration(s.aggregate_ms),
        '冷却 ' + eventSubDuration(s.cooldown_ms),
        `每日触发上限 ${s.max_triggers_per_day} 次`,
      ];
      if (s.has_filter_script || s.filter_script) {
        guardrailParts.push(`脚本错误每日升级上限 ${s.max_script_error_escalations_per_day ?? 5} 次`);
      }
      if (s.quiet_start && s.quiet_end) {
        guardrailParts.push(`静默 ${s.quiet_start}–${s.quiet_end}（${s.quiet_policy === 'drop' ? '丢弃' : '延后'}，${s.timezone}）`);
      } else {
        guardrailParts.push('时区 ' + (s.timezone || 'Asia/Shanghai'));
      }
      if (s.reason) guardrailParts.push('原因：' + eventSubError(s.reason));
      row.append(note(guardrailParts.join(' · ')));

      if (!isDirect && s.prompt) {
        row.append(element('p', '处理提示词：' + s.prompt));
      }
      if (s.filter_script) {
        row.append(note(`筛选脚本：已配置（${eventSubUtf8Bytes(s.filter_script)} B / ${EVENT_SUB_SCRIPT_MAX_BYTES} B）`));
      }

      const latest = Array.isArray(s.deliveries) ? s.deliveries[0] : null;
      if (latest) {
        const [latestLabel] = eventDeliveryStates[latest.state] || [latest.state];
        const latestDetail = latest.error
          ? '，错误：' + eventSubError(latest.error)
          : latest.reason ? '，说明：' + eventSubReasonText(latest.reason) : '';
        row.append(note(`最近事件（${scheduleTime(latest.created_at, s.timezone)} · ${eventLabelMap.get(latest.event_type) || latest.event_type}）：${latestLabel}${latestDetail}`));
      }

      const status = element('p', '', 'view-error');
      status.setAttribute('role', 'alert');
      const historyDrawer = element('div', '', 'feishu-row-drawer channel-event-sub-history');
      historyDrawer.setAttribute('data-testid', 'event-subscription-history');
      historyDrawer.hidden = true;

      const loadHistory = async () => {
        historyDrawer.replaceChildren(note('正在读取投递记录…'));
        try {
          const hist = await api(`/api/channels/event-subscriptions/${s.id}/history?limit=30`);
          const items = Array.isArray(hist.deliveries) ? hist.deliveries : [];
          if (!items.length) {
            historyDrawer.replaceChildren(note('暂无事件投递记录。'));
            return;
          }
          const wrap = element('div', '', 'channel-event-history-list');
          for (const item of items) {
            const entry = element('div', '', 'channel-event-history-item');
            const head = element('div', '', 'channel-event-history-head');
            head.append(
              eventDeliveryBadge(item.state),
              element('strong', eventLabelMap.get(item.event_type) || item.event_type),
              element('span', `${item.repository || item.project_id} · ${scheduleTime(item.created_at, s.timezone)}`, 'muted'),
            );
            const reasonPills = eventSubMatchReasonPills(item.match_reasons);
            if (reasonPills) head.append(reasonPills);
            const decisionBadge = eventSubDecisionBadge(item.script_decision);
            if (decisionBadge) head.append(decisionBadge);
            const tagPills = eventSubTagPills(item.script_tags);
            if (tagPills) head.append(tagPills);
            entry.append(head);
            const titleText = item.title || item.dedup_key;
            if (titleText) {
              const titleLine = element('div', '', 'channel-event-history-title');
              titleLine.append(item.html_url ? channelLink(item.html_url, String(titleText)) : element('span', String(titleText)));
              entry.append(titleLine);
            }
            if (item.incident) {
              const incParts = [`关联：${item.incident}`];
              if (item.parent_id) incParts.push(`恢复关联原通知 ${item.parent_id}`);
              if (item.profile_deferred_until > 0) incParts.push(`个人免打扰顺延至 ${scheduleTime(item.profile_deferred_until, s.timezone)}`);
              if (item.policy_deferred_until > 0) incParts.push(`订阅静默顺延至 ${scheduleTime(item.policy_deferred_until, s.timezone)}`);
              entry.append(note(incParts.join(' · ')));
            }
            if (item.script_reason) {
              const lineHint = item.script_error_line != null ? `（第 ${item.script_error_line} 行）` : '';
              const codeHint = item.script_error_code ? ` [${item.script_error_code}]` : '';
              entry.append(note(`脚本判定${lineHint}${codeHint}：${item.script_reason}`));
            }
            if (item.error) entry.append(note('错误：' + eventSubError(item.error)));
            else if (item.reason) entry.append(note('说明：' + eventSubReasonText(item.reason)));
            wrap.append(entry);
          }
          historyDrawer.replaceChildren(wrap);
        } catch (err) {
          historyDrawer.replaceChildren(note(eventSubError(readErrorText(err))));
        }
      };

      const act = (caption, work) => button(caption, async () => {
        status.textContent = '';
        try {
          const outcome = await work();
          if (outcome !== false) {
            savedWarnings = Array.isArray(outcome?.warnings) ? outcome.warnings : [];
            await load();
          }
        } catch (err) {
          status.textContent = eventSubError(readErrorText(err));
        }
      }, 'quiet');

      const actions = element('div', '', 'actions');
      const historyBtn = button('投递记录', async () => {
        if (!historyDrawer.hidden) {
          historyDrawer.hidden = true;
          historyBtn.textContent = '投递记录';
          return;
        }
        historyDrawer.hidden = false;
        historyBtn.textContent = '收起记录';
        await loadHistory();
      }, 'quiet');
      actions.append(historyBtn);
      if (Array.isArray(s.project_ids) && s.project_ids.length === 1) {
        actions.append(channelLink(`#/projects/${s.project_ids[0]}/schedules`, '项目视图', 'button-link quiet'));
      }

      if (s.can_manage) {
        actions.append(
          act(s.state === 'active' ? '暂停' : '恢复', () => api('/api/channels/event-subscriptions/' + s.id, 'PATCH', {
            expected_revision: s.revision,
            enabled: s.state !== 'active',
          })),
          button('编辑', () => fill(s), 'quiet'),
          act('删除', async () => {
            const confirmed = await askConfirm({
              title: `删除事件订阅「${s.name}」？`,
              body: ['删除后将停止监听并取消尚未触发的待处理事件，已记录的历史投递保留。'],
              action: '确认删除',
              danger: true,
            });
            if (!confirmed) return false;
            await api('/api/channels/event-subscriptions/' + s.id, 'DELETE', { expected_revision: s.revision });
            return {};
          }),
        );
      } else if (s.state === 'active') {
        actions.append(act('停用（管理员）', () => api('/api/channels/event-subscriptions/' + s.id, 'PATCH', {
          expected_revision: s.revision,
          enabled: false,
        })));
      }

      row.append(actions, status, historyDrawer);
      list.append(row);
    }

    if (!subscriptions.length) {
      list.append(note('还没有事件订阅。也可直接在飞书会话中用自然语言让助手帮你创建、试跑或调整事件订阅。'));
    }
    box.append(list);

    if (!data.can_manage) return;

    const form = element('form', '', 'project-form channel-event-sub-form');
    form.setAttribute('data-testid', 'channel-event-subscription-form');
    const title = element('strong', '新建事件订阅');
    title.setAttribute('data-testid', 'event-subscription-form-title');

    const quickTemplates = element('div', '', 'channel-event-templates');
    quickTemplates.setAttribute('data-testid', 'event-sub-templates');
    form.append(quickTemplates);

    const deliveryMode = channelSelect(form, '投递模式', 'event_sub_delivery_mode_' + chatId, [
      ['assistant_readonly', '助手分析汇报（强制只读唤醒）'],
      ['direct_template', '直发通知 · 0 AI 成本（固定模板直发、支持免打扰双时钟与恢复串联）'],
    ], 'assistant_readonly');
    deliveryMode.setAttribute('data-testid', 'event-sub-delivery-mode');

    const name = channelField(form, '订阅名称', 'event_sub_name_' + chatId);
    name.maxLength = 100;
    name.placeholder = '例如：L3 UI E2E 失败告警';

    let projectScopeSelect = null;
    if (isPersonalChat) {
      projectScopeSelect = channelSelect(form, '项目范围（仅私聊个人订阅支持全仓模式）', 'event_sub_project_scope_' + chatId, [
        ['selected', '指定项目（显式勾选）'],
        ['all_accessible', '我有权限的全部项目（受当前飞书应用租户范围限制，实时随权限生效）'],
      ], 'selected');
      projectScopeSelect.setAttribute('data-testid', 'event-sub-project-scope');
    }

    // Explicit project picker (never wildcard).
    const projectBox = element('fieldset', '', 'channel-event-picker');
    projectBox.setAttribute('data-testid', 'event-sub-projects');
    projectBox.append(element('legend', '订阅项目（必须显式勾选，不支持通配符）'));
    const projectGrid = element('div', '', 'channel-event-check-grid');
    const projectChecks = [];
    for (const p of availableProjects) {
      const wrap = checkbox(`event_sub_project_${chatId}_${p.id}`, availableProjects.length === 1, p.full_name);
      const boxInput = wrap.querySelector('input');
      boxInput.value = p.id;
      projectChecks.push({ id: p.id, full_name: p.full_name, input: boxInput });
      projectGrid.append(wrap);
    }
    if (!availableProjects.length) {
      projectBox.append(note('当前会话暂无可订阅的项目范围，请先确认项目授权或群绑定范围。'));
    } else {
      projectBox.append(projectGrid);
    }
    form.append(projectBox);

    // Personal semantic filters (p2p private chats ONLY).
    const personalChecks = {};
    let personalExcludeSelfInput = null;
    if (isPersonalChat) {
      const personalBox = element('fieldset', '', 'channel-event-picker');
      personalBox.setAttribute('data-testid', 'event-sub-personal-filters');
      personalBox.append(element('legend', '个人 GitHub 关联筛选（可选，仅私聊；多项为“或”关系）'));
      if (githubIdentity && !githubIdentity.bound) {
        const hint = element('p', '尚未绑定 GitHub 身份：启用下方个人匹配条件前，请先前往 ', 'feishu-binding-warning');
        hint.append(channelLink('#/identity', '账号与权限（#/identity）'), ' 完成绑定。');
        personalBox.append(hint);
      } else if (githubIdentity?.login) {
        personalBox.append(note(`当前绑定 GitHub 账号：@${githubIdentity.login}`));
      }
      const pGrid = element('div', '', 'channel-event-check-grid');
      for (const [key, label] of eventSubPersonalFilterDefs) {
        const wrap = checkbox(`event_sub_personal_${key}_${chatId}`, false, label);
        const inp = wrap.querySelector('input');
        inp.value = key;
        personalChecks[key] = inp;
        pGrid.append(wrap);
      }
      const exSelfWrap = checkbox(`event_sub_personal_exclude_self_${chatId}`, true, '排除本人自己触发的操作（默认开启）');
      personalExcludeSelfInput = exSelfWrap.querySelector('input');
      personalBox.append(pGrid, exSelfWrap);
      form.append(personalBox);
    }

    // Event type picker split into GitHub & LaunchPad Platform categories.
    const eventBox = element('fieldset', '', 'channel-event-picker');
    eventBox.setAttribute('data-testid', 'event-sub-events');
    eventBox.append(element('legend', '订阅事件类型'));
    const eventChecks = [];
    for (const [category, heading] of [['github', 'GitHub 事件'], ['platform', 'LaunchPad 平台事件']]) {
      const entries = catalog.filter(item => item.category === category);
      if (!entries.length) continue;
      eventBox.append(element('p', heading, 'channel-event-group-title'));
      const grid = element('div', '', 'channel-event-check-grid');
      for (const item of entries) {
        const wrap = checkbox(`event_sub_type_${chatId}_${item.type}`, false, `${item.label}（${item.type}）`);
        const boxInput = wrap.querySelector('input');
        boxInput.value = item.type;
        eventChecks.push({ type: item.type, input: boxInput });
        grid.append(wrap);
      }
      eventBox.append(grid);
    }
    form.append(eventBox);

    const prompt = document.createElement('textarea');
    prompt.name = 'event_sub_prompt_' + chatId;
    prompt.value = '';
    prompt.rows = 4;
    prompt.maxLength = 8000;
    prompt.placeholder = '例如：汇总失败根因、关联 Issue/PR 链接；若仅为已知临时抖动且无需人工介入，请调用 stay_silent。';
    const promptWrap = field('助手处理提示词（强制只读唤醒）', prompt);
    form.append(promptWrap);

    const scriptSection = element('div', '', 'channel-event-script-box');
    scriptSection.setAttribute('data-testid', 'event-sub-script-section');

    const scriptId = 'event_sub_filter_script_' + chatId;
    const scriptHead = element('div', '', 'channel-event-script-head');
    const scriptLabel = document.createElement('label');
    scriptLabel.setAttribute('for', scriptId);
    scriptLabel.textContent = '筛选脚本（可选，QuickJS WASM 沙箱）';
    const scriptTools = element('div', '', 'channel-event-script-tools');
    const byteCounter = element('span', `0 / ${EVENT_SUB_SCRIPT_MAX_BYTES} B`, 'channel-event-script-counter');
    byteCounter.setAttribute('data-testid', 'event-sub-script-bytes');

    const filterScript = document.createElement('textarea');
    filterScript.id = scriptId;
    filterScript.name = scriptId;
    filterScript.className = 'channel-event-script-textarea';
    filterScript.setAttribute('data-testid', 'event-sub-filter-script');
    filterScript.setAttribute('spellcheck', 'false');
    filterScript.setAttribute('autocomplete', 'off');
    filterScript.setAttribute('autocapitalize', 'off');
    filterScript.value = '';
    filterScript.rows = 8;
    filterScript.placeholder = '可选：纯 JavaScript（ES2020+，QuickJS WASM 沙箱），定义 function filter(event, helpers) 返回 { decision: "ignore"|"match"|"unknown"|"error", reason: "..." }。留空则仅按基础过滤条件触发。';

    const updateScriptByteCounter = () => {
      const bytes = eventSubUtf8Bytes(filterScript.value);
      const over = bytes > EVENT_SUB_SCRIPT_MAX_BYTES;
      byteCounter.textContent = `${bytes} / ${EVENT_SUB_SCRIPT_MAX_BYTES} B${over ? '（超出上限）' : ''}`;
      byteCounter.className = 'channel-event-script-counter' + (over ? ' channel-event-script-counter-over' : '');
    };
    filterScript.addEventListener('input', updateScriptByteCounter);

    const insertTemplateBtn = button('插入四态模板', async () => {
      if (String(filterScript.value || '').trim()) {
        const ok = await askConfirm({
          title: '用四态筛选脚本模板替换当前内容？',
          body: ['当前筛选脚本输入框已有内容，确认后将按已勾选的事件类型插入四态示例模板。'],
          action: '替换脚本',
        });
        if (!ok) return;
      }
      filterScript.value = eventSubScriptTemplateForEvents(selectedEvents());
      updateScriptByteCounter();
      filterScript.focus();
    }, 'quiet');
    insertTemplateBtn.setAttribute('data-testid', 'event-sub-insert-template-btn');

    const clearScriptBtn = button('清空脚本', () => {
      filterScript.value = '';
      updateScriptByteCounter();
    }, 'quiet');
    clearScriptBtn.setAttribute('data-testid', 'event-sub-clear-script-btn');

    scriptTools.append(byteCounter, insertTemplateBtn, clearScriptBtn);
    scriptHead.append(scriptLabel, scriptTools);
    scriptSection.append(
      scriptHead,
      filterScript,
      note('纯 JavaScript（ES2020+），同步返回 { decision: "ignore"|"match"|"unknown"|"error", reason, tags? }；50–100 ms / 16 MiB 隔离执行、零 I/O。未知（unknown）与报错（error）会携事件全文与 Schema 交助手处理，绝不静默丢弃事件。'),
    );

    const scriptMetaRow = element('div', '', 'channel-event-script-meta');
    const maxScriptErrors = channelField(scriptMetaRow, '每日脚本错误升级上限（1–20）', 'event_sub_max_script_errors_' + chatId, '5', 'number');
    maxScriptErrors.min = '1';
    maxScriptErrors.max = '20';
    scriptMetaRow.append(note('同错指纹自动折叠（0 LLM 成本），达当日上限后熔断并私聊提醒维护人。'));
    scriptSection.append(scriptMetaRow);

    // Interactive Event JSON Schema Viewer (single source of truth from GET /api/channels/event-schemas).
    const schemaDetails = element('details', '', 'feishu-guide-details channel-event-schema-details');
    schemaDetails.setAttribute('data-testid', 'event-sub-schema-viewer');
    schemaDetails.append(element('summary', '所选事件 JSON Schema 与 helpers 参考（Draft 2020-12）'));
    const schemaBody = element('div', '', 'feishu-guide-body channel-event-schema-body');
    schemaBody.setAttribute('data-testid', 'event-sub-schema-body');
    schemaBody.append(note('展开后将按上方勾选的事件类型加载统一 Event JSON Schema 与字段说明。'));
    schemaDetails.append(schemaBody);
    scriptSection.append(schemaDetails);

    form.append(scriptSection);

    let schemaSeq = 0;
    const renderEventSchemas = async () => {
      const evs = selectedEvents();
      const seq = ++schemaSeq;
      if (!evs.length) {
        schemaBody.replaceChildren(note('请先在上方勾选至少一个订阅事件类型，即可查看对应的统一 Event JSON Schema、按需数据依赖与示例事件。'));
        return;
      }
      schemaBody.replaceChildren(note('正在加载所选事件 JSON Schema…'));
      try {
        const resp = await api('/api/channels/event-schemas?events=' + encodeURIComponent(evs.join(',')));
        if (seq !== schemaSeq) return;
        const contract = resp && typeof resp.contract === 'object' ? resp.contract : null;
        const items = Array.isArray(resp?.events) ? resp.events : [];
        const nodes = [];

        nodes.push(note(`协议版本：${resp.schema_version || '1.0'} · ${resp.json_schema_draft || 'Draft 2020-12'} · 通用信封：event.{schema_version, event_type, occurred_at, project.{id,repository}, actor, dedup_key, data, raw?}`));

        if (contract && contract.helpers && typeof contract.helpers === 'object') {
          const helpersWrap = element('div', '', 'channel-event-schema-helpers');
          helpersWrap.append(element('strong', '内置纯计算 helpers（只读冻结）'));
          const chipList = element('div', '', 'channel-event-helper-list');
          for (const [sig, desc] of Object.entries(contract.helpers)) {
            const chip = element('span', sig, 'channel-event-code-chip');
            chip.setAttribute('title', String(desc || ''));
            chipList.append(chip);
          }
          helpersWrap.append(chipList);
          nodes.push(helpersWrap);
        }

        const cardsWrap = element('div', '', 'channel-event-schema-cards');
        for (const item of items) {
          const cardEl = element('div', '', 'channel-event-schema-card');
          cardEl.dataset.eventSchemaType = item.event_type;
          const head = element('div', '', 'channel-event-history-head');
          head.append(
            element('strong', item.label || eventLabelMap.get(item.event_type) || item.event_type),
            element('span', item.event_type, 'channel-event-code-chip'),
          );
          cardEl.append(head);
          if (item.description) cardEl.append(note(item.description));

          const deps = Array.isArray(item.optional_dependencies) ? item.optional_dependencies : [];
          if (deps.length) {
            const depText = deps.map(d => `${d.key}${d.note ? `（${d.note}）` : ''}`).join('；');
            cardEl.append(note('按需数据依赖：' + depText));
          }

          const dataProps = item.schema?.properties?.data?.properties;
          const reqSet = new Set(Array.isArray(item.schema?.properties?.data?.required) ? item.schema.properties.data.required : []);
          if (dataProps && typeof dataProps === 'object') {
            const fieldsWrap = element('div', '', 'channel-event-schema-fields');
            for (const [key, def] of Object.entries(dataProps)) {
              const fRow = element('div', '', 'channel-event-schema-field');
              fRow.append(
                element('code', `data.${key}${reqSet.has(key) ? '*' : ''}`),
                element('span', eventSubSchemaFieldType(def), 'muted'),
              );
              fieldsWrap.append(fRow);
            }
            cardEl.append(fieldsWrap);
          }

          if (item.example) {
            const exFold = element('details', '', 'feishu-guide-details');
            exFold.append(element('summary', '示例事件 JSON'));
            exFold.append(element('pre', JSON.stringify(item.example, null, 2), 'channel-event-schema-pre'));
            cardEl.append(exFold);
          }

          if (item.schema) {
            const rawFold = element('details', '', 'feishu-guide-details');
            rawFold.append(element('summary', '完整 JSON Schema（Draft 2020-12）'));
            const copyStatus = element('span', '', 'muted');
            const copyBtn = button('复制 JSON Schema', async () => {
              const jsonText = JSON.stringify(item.schema, null, 2);
              try {
                if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                  await navigator.clipboard.writeText(jsonText);
                  copyStatus.textContent = '已复制';
                } else {
                  copyStatus.textContent = '当前环境不支持剪贴板，请手动选中下方 Schema 复制';
                }
              } catch {
                copyStatus.textContent = '复制失败，请手动选中复制';
              }
            }, 'quiet');
            const actionsRow = element('div', '', 'actions');
            actionsRow.append(copyBtn, copyStatus);
            rawFold.append(actionsRow, element('pre', JSON.stringify(item.schema, null, 2), 'channel-event-schema-pre'));
            cardEl.append(rawFold);
          }

          cardsWrap.append(cardEl);
        }
        if (!items.length) {
          nodes.push(note('未找到所选事件的 Schema 定义。'));
        } else {
          nodes.push(cardsWrap);
        }
        schemaBody.replaceChildren(...nodes);
      } catch (err) {
        if (seq !== schemaSeq) return;
        schemaBody.replaceChildren(note('加载事件 Schema 失败：' + eventSubError(readErrorText(err))));
      }
    };

    schemaDetails.addEventListener('toggle', () => {
      if (schemaDetails.open) void renderEventSchemas();
    });
    for (const evCheck of eventChecks) {
      evCheck.input.addEventListener('change', () => {
        if (schemaDetails.open) void renderEventSchemas();
      });
    }

    // Stage 1 deterministic filters (collapsible so basic subscriptions stay compact).
    const stage1Details = element('details', '', 'feishu-guide-details');
    stage1Details.setAttribute('data-testid', 'event-sub-stage1-filters');
    stage1Details.append(element('summary', 'Stage 1 结构化过滤条件（可选）'));
    const stage1Body = element('div', '', 'feishu-guide-body');
    const stage1Grid = element('div', '', 'channel-event-filter-grid');
    const addFilterField = (caption, key, placeholder) => {
      const ctrl = channelField(stage1Grid, caption, `event_sub_filter_${key}_${chatId}`);
      ctrl.placeholder = placeholder;
      return ctrl;
    };
    const fWorkflow = addFilterField('Workflow 名称/路径通配符', 'workflow', '例如 .github/workflows/ci.yml');
    const fRunName = addFilterField('运行名称通配符（workflow_run_name）', 'workflow_run_name', '例如 L3 UI E2E*');
    const fJobName = addFilterField('作业名称通配符（job_name）', 'job_name', '例如 e2e*');
    const fBranch = addFilterField('分支通配符', 'branch', '例如 main');
    const fBaseBranch = addFilterField('目标分支通配符（PR）', 'base_branch', '例如 main');
    const fConclusions = addFilterField('工作流/作业结论（逗号分隔）', 'conclusions', 'failure, timed_out, cancelled');
    const fTriggerEvents = addFilterField('工作流触发事件（逗号分隔）', 'trigger_events', 'schedule, push, workflow_dispatch');
    const fTaskSources = addFilterField('任务来源（逗号分隔）', 'task_sources', 'actions.run_failed, event_trigger');
    const fTaskOutcomes = addFilterField('任务结果（逗号分隔）', 'task_outcomes', 'needs_human, failed, pr_opened');
    const fLabelsAny = addFilterField('包含任一标签（逗号分隔）', 'labels_any', 'bug, P0');
    const fLabelsNone = addFilterField('排除标签（逗号分隔）', 'labels_none', 'wontfix, duplicate');
    const fAuthors = addFilterField('作者用户名（逗号分隔）', 'authors', 'alice, bob');
    const fAssignees = addFilterField('指派人用户名（逗号分隔）', 'assignees', 'alice');
    const fPaths = addFilterField('变更路径通配符（逗号分隔）', 'path_patterns', 'src/auth/**, db/migrations/**');
    const fKeywords = addFilterField('标题/摘要关键词（逗号分隔）', 'keywords_any', 'OOM, regression');
    const fExcludeActors = addFilterField('排除触发者（逗号分隔）', 'exclude_actors', 'dependabot[bot]');
    const fReviewConclusions = addFilterField('检视结论（逗号分隔）', 'review_conclusions', 'must_fix, changes_requested');
    const fBoardSources = addFilterField('看板数据来源（逗号分隔）', 'board_sources', 'oidc, task');
    const fRuleIds = addFilterField('看板规则 ID（逗号分隔）', 'rule_ids', 'rule-1');
    const fExcludeBotWrap = checkbox('event_sub_exclude_bot_' + chatId, false, '排除 AI 任务自动派发的工作流运行（保留人工与定时巡检补跑）');
    stage1Body.append(stage1Grid, fExcludeBotWrap);
    stage1Details.append(stage1Body);
    form.append(stage1Details);

    // Guardrails: aggregation, cooldown, quiet window, daily trigger cap.
    const guardrailDetails = element('details', '', 'feishu-guide-details');
    guardrailDetails.setAttribute('data-testid', 'event-sub-guardrails');
    guardrailDetails.append(element('summary', '聚合、静默时段与配额护栏'));
    const guardrailBody = element('div', '', 'feishu-guide-body');
    const guardrailGrid = element('div', '', 'channel-event-filter-grid');
    const zone = channelField(guardrailGrid, '时区', 'event_sub_zone_' + chatId, 'Asia/Shanghai');
    const aggregateSec = channelField(guardrailGrid, '聚合窗口（秒，0 表示立即触发）', 'event_sub_aggregate_' + chatId, '0', 'number');
    aggregateSec.min = '0';
    aggregateSec.max = '3600';
    const cooldownSec = channelField(guardrailGrid, '冷却时间（秒）', 'event_sub_cooldown_' + chatId, '0', 'number');
    cooldownSec.min = '0';
    cooldownSec.max = '86400';
    const maxTriggers = channelField(guardrailGrid, '每日触发上限（1–100）', 'event_sub_max_triggers_' + chatId, '20', 'number');
    maxTriggers.min = '1';
    maxTriggers.max = '100';
    const quietStart = channelField(guardrailGrid, '静默开始（HH:MM，可选）', 'event_sub_quiet_start_' + chatId, '');
    quietStart.placeholder = '23:00';
    const quietEnd = channelField(guardrailGrid, '静默结束（HH:MM，可选）', 'event_sub_quiet_end_' + chatId, '');
    quietEnd.placeholder = '08:00';
    const quietPolicy = channelSelect(guardrailGrid, '静默时段策略', 'event_sub_quiet_policy_' + chatId, [
      ['defer', '延后到静默结束汇总'],
      ['drop', '静默期内直接丢弃'],
    ], 'defer');
    guardrailBody.append(guardrailGrid);
    guardrailDetails.append(guardrailBody);
    form.append(guardrailDetails);

    const enabledWrap = checkbox('event_sub_enabled_' + chatId, true, '保存后立即生效');
    form.append(enabledWrap);

    const previewBox = element('div', '', 'channel-event-preview');
    previewBox.setAttribute('data-testid', 'event-subscription-preview');
    previewBox.setAttribute('role', 'status');
    previewBox.hidden = true;

    const status = element('p', '', 'view-error');
    status.setAttribute('role', 'alert');

    let editing = null;

    const selectedProjectScope = () => (projectScopeSelect && projectScopeSelect.value === 'all_accessible' ? 'all_accessible' : 'selected');
    const selectedProjects = () => (selectedProjectScope() === 'all_accessible' ? [] : projectChecks.filter(p => p.input.checked).map(p => p.id));
    const selectedEvents = () => eventChecks.filter(e => e.input.checked).map(e => e.type);

    const buildPersonalFilters = () => {
      if (!isPersonalChat) return undefined;
      const pf = {};
      let hasPositive = false;
      for (const [key] of eventSubPersonalFilterDefs) {
        if (personalChecks[key]?.checked) {
          pf[key] = true;
          hasPositive = true;
        }
      }
      if (hasPositive && personalExcludeSelfInput) {
        pf.exclude_self = !!personalExcludeSelfInput.checked;
      }
      return pf;
    };

    const syncProjectScopeUi = () => {
      if (!projectScopeSelect) return;
      const allAcc = projectScopeSelect.value === 'all_accessible';
      projectBox.hidden = allAcc;
      projectBox.disabled = allAcc;
    };
    if (projectScopeSelect) {
      projectScopeSelect.addEventListener('change', syncProjectScopeUi);
      syncProjectScopeUi();
    }

    const buildFilters = () => {
      const filters = {};
      const setStr = (key, inputEl) => { const v = inputEl.value.trim(); if (v) filters[key] = v; };
      const setList = (key, inputEl) => { const listVal = eventSubCsv(inputEl.value); if (listVal.length) filters[key] = listVal; };
      setStr('workflow', fWorkflow);
      setStr('workflow_run_name', fRunName);
      setStr('job_name', fJobName);
      setStr('branch', fBranch);
      setStr('base_branch', fBaseBranch);
      setList('conclusions', fConclusions);
      setList('trigger_events', fTriggerEvents);
      setList('task_sources', fTaskSources);
      setList('task_outcomes', fTaskOutcomes);
      setList('labels_any', fLabelsAny);
      setList('labels_none', fLabelsNone);
      setList('authors', fAuthors);
      setList('assignees', fAssignees);
      setList('path_patterns', fPaths);
      setList('keywords_any', fKeywords);
      setList('exclude_actors', fExcludeActors);
      setList('review_conclusions', fReviewConclusions);
      setList('board_sources', fBoardSources);
      setList('rule_ids', fRuleIds);
      if (fExcludeBotWrap.querySelector('input').checked) filters.exclude_bot_dispatched = true;
      return filters;
    };

    const syncDeliveryModeUi = (resetDefaults = false) => {
      const isDirect = deliveryMode.value === 'direct_template';
      promptWrap.hidden = isDirect;
      aggregateSec.max = isDirect ? '86400' : '3600';
      maxTriggers.max = isDirect ? '500' : '100';
      if (resetDefaults) {
        if (isDirect && maxTriggers.value === '20') maxTriggers.value = '100';
        if (!isDirect && maxTriggers.value === '100') maxTriggers.value = '20';
      }
    };
    deliveryMode.addEventListener('change', () => syncDeliveryModeUi(true));
    syncDeliveryModeUi(false);

    if (isPersonalChat) {
      quickTemplates.append(
        button('套用：全仓 GitHub @我与待检视直发提醒', () => {
          deliveryMode.value = 'direct_template';
          if (projectScopeSelect) projectScopeSelect.value = 'all_accessible';
          name.value = '全仓 GitHub @我与待检视提醒';
          prompt.value = '';
          const wanted = new Set([
            'issue.opened',
            'issue.edited',
            'issue.commented',
            'pull_request.opened',
            'pull_request.edited',
            'pull_request.review_requested',
            'pull_request.review_submitted',
            'pull_request_review_comment.created',
          ]);
          for (const e of eventChecks) e.input.checked = wanted.has(e.type);
          for (const [key] of eventSubPersonalFilterDefs) {
            if (personalChecks[key]) personalChecks[key].checked = key === 'mentions_me' || key === 'review_requested_for_me';
          }
          if (personalExcludeSelfInput) personalExcludeSelfInput.checked = true;
          aggregateSec.value = '0';
          maxTriggers.value = '100';
          syncProjectScopeUi();
          syncDeliveryModeUi(false);
          if (schemaDetails.open) void renderEventSchemas();
        }, 'quiet'),
      );
    }
    quickTemplates.append(
      button('套用：CI/任务失败直发告警', () => {
        deliveryMode.value = 'direct_template';
        if (projectScopeSelect) projectScopeSelect.value = 'selected';
        name.value = 'CI/任务失败直发告警';
        prompt.value = '';
        const wanted = new Set(['task.failed', 'ci.failed', 'ci.recovered']);
        for (const e of eventChecks) e.input.checked = wanted.has(e.type);
        if (projectChecks.length && !selectedProjects().length) projectChecks[0].input.checked = true;
        for (const [key] of eventSubPersonalFilterDefs) {
          if (personalChecks[key]) personalChecks[key].checked = false;
        }
        aggregateSec.value = '60';
        maxTriggers.value = '100';
        syncProjectScopeUi();
        syncDeliveryModeUi(false);
        if (schemaDetails.open) void renderEventSchemas();
      }, 'quiet'),
      button('套用：关键 PR/CI 助手汇报', () => {
        deliveryMode.value = 'assistant_readonly';
        if (projectScopeSelect) projectScopeSelect.value = 'selected';
        name.value = '关键 PR/CI 助手汇报';
        prompt.value = '汇总关键工作流失败根因、重要 PR 合入或待人工处理任务链接；无须介入时调用 stay_silent。';
        const wanted = new Set(['workflow_run.completed', 'pull_request.merged', 'task.needs_human']);
        for (const e of eventChecks) e.input.checked = wanted.has(e.type);
        if (projectChecks.length && !selectedProjects().length) projectChecks[0].input.checked = true;
        for (const [key] of eventSubPersonalFilterDefs) {
          if (personalChecks[key]) personalChecks[key].checked = false;
        }
        aggregateSec.value = '120';
        maxTriggers.value = '20';
        syncProjectScopeUi();
        syncDeliveryModeUi(false);
        if (schemaDetails.open) void renderEventSchemas();
      }, 'quiet'),
    );

    const buildTimingAndBudgets = () => {
      const isDirect = deliveryMode.value === 'direct_template';
      const aggRaw = aggregateSec.value.trim();
      const coolRaw = cooldownSec.value.trim();
      const qs = quietStart.value.trim();
      const qe = quietEnd.value.trim();
      return {
        timezone: zone.value.trim() || 'Asia/Shanghai',
        aggregate_ms: aggRaw === '' ? 0 : Math.round(Number(aggRaw) * 1000),
        cooldown_ms: coolRaw === '' ? 0 : Math.round(Number(coolRaw) * 1000),
        quiet_start: qs || null,
        quiet_end: qe || null,
        quiet_policy: quietPolicy.value || 'defer',
        max_triggers_per_day: Number(maxTriggers.value || (isDirect ? 100 : 20)),
        max_script_error_escalations_per_day: Number(maxScriptErrors.value || 5),
      };
    };

    const buildSpec = () => {
      const mode = deliveryMode.value === 'direct_template' ? 'direct_template' : 'assistant_readonly';
      const scope = selectedProjectScope();
      const fs = String(filterScript.value || '').trim();
      const pf = buildPersonalFilters();
      return {
        name: String(name.value || '').trim(),
        delivery_mode: mode,
        ...(mode === 'assistant_readonly' ? { prompt: String(prompt.value || '').trim() } : { prompt: '' }),
        filter_script: fs ? String(filterScript.value) : null,
        ...(isPersonalChat ? { project_scope: scope } : {}),
        projects: selectedProjects(),
        events: selectedEvents(),
        filters: buildFilters(),
        ...(isPersonalChat ? { personal_filters: pf || {} } : {}),
        ...buildTimingAndBudgets(),
        enabled: enabledWrap.querySelector('input').checked,
      };
    };

    const resetForm = () => {
      editing = null;
      title.textContent = '新建事件订阅';
      cancelBtn.hidden = true;
      deliveryMode.value = 'assistant_readonly';
      if (projectScopeSelect) projectScopeSelect.value = 'selected';
      name.value = '';
      prompt.value = '';
      filterScript.value = '';
      updateScriptByteCounter();
      maxScriptErrors.value = '5';
      for (const p of projectChecks) p.input.checked = availableProjects.length === 1;
      for (const e of eventChecks) e.input.checked = false;
      for (const [key] of eventSubPersonalFilterDefs) {
        if (personalChecks[key]) personalChecks[key].checked = false;
      }
      if (personalExcludeSelfInput) personalExcludeSelfInput.checked = true;
      for (const ctrl of [fWorkflow, fRunName, fJobName, fBranch, fBaseBranch, fConclusions, fTriggerEvents, fTaskSources,
        fTaskOutcomes, fLabelsAny, fLabelsNone, fAuthors, fAssignees, fPaths, fKeywords, fExcludeActors, fReviewConclusions,
        fBoardSources, fRuleIds]) ctrl.value = '';
      fExcludeBotWrap.querySelector('input').checked = false;
      zone.value = 'Asia/Shanghai';
      aggregateSec.value = '0';
      cooldownSec.value = '0';
      maxTriggers.value = '20';
      quietStart.value = '';
      quietEnd.value = '';
      quietPolicy.value = 'defer';
      enabledWrap.querySelector('input').checked = true;
      syncProjectScopeUi();
      syncDeliveryModeUi(false);
      status.textContent = '';
      previewBox.hidden = true;
      previewBox.replaceChildren();
    };

    fill = s => {
      editing = s;
      title.textContent = '编辑事件订阅「' + s.name + '」';
      cancelBtn.hidden = false;
      deliveryMode.value = s.delivery_mode === 'direct_template' ? 'direct_template' : 'assistant_readonly';
      if (projectScopeSelect) {
        projectScopeSelect.value = s.project_scope === 'all_accessible' ? 'all_accessible' : 'selected';
      }
      name.value = s.name || '';
      prompt.value = s.prompt || '';
      filterScript.value = s.filter_script || '';
      updateScriptByteCounter();
      maxScriptErrors.value = String(s.max_script_error_escalations_per_day ?? 5);
      const selectedSet = new Set(Array.isArray(s.project_ids) ? s.project_ids : []);
      for (const p of projectChecks) p.input.checked = selectedSet.has(p.id);
      const eventSet = new Set(Array.isArray(s.events) ? s.events : []);
      for (const e of eventChecks) e.input.checked = eventSet.has(e.type);
      const pf = s.personal_filters && typeof s.personal_filters === 'object' ? s.personal_filters : {};
      for (const [key] of eventSubPersonalFilterDefs) {
        if (personalChecks[key]) personalChecks[key].checked = !!pf[key];
      }
      if (personalExcludeSelfInput) personalExcludeSelfInput.checked = pf.exclude_self !== false;
      const f = s.filters || {};
      const join = arr => Array.isArray(arr) ? arr.join(', ') : '';
      fWorkflow.value = f.workflow || '';
      fRunName.value = f.workflow_run_name || '';
      fJobName.value = f.job_name || '';
      fBranch.value = f.branch || '';
      fBaseBranch.value = f.base_branch || '';
      fConclusions.value = join(f.conclusions);
      fTriggerEvents.value = join(f.trigger_events);
      fTaskSources.value = join(f.task_sources);
      fTaskOutcomes.value = join(f.task_outcomes);
      fLabelsAny.value = join(f.labels_any);
      fLabelsNone.value = join(f.labels_none);
      fAuthors.value = join(f.authors);
      fAssignees.value = join(f.assignees);
      fPaths.value = join(f.path_patterns);
      fKeywords.value = join(f.keywords_any);
      fExcludeActors.value = join(f.exclude_actors);
      fReviewConclusions.value = join(f.review_conclusions);
      fBoardSources.value = join(f.board_sources);
      fRuleIds.value = join(f.rule_ids);
      fExcludeBotWrap.querySelector('input').checked = !!f.exclude_bot_dispatched;
      if (eventSubFilterSummary(f)) stage1Details.open = true;

      zone.value = s.timezone || 'Asia/Shanghai';
      aggregateSec.value = String(Math.round(Number(s.aggregate_ms || 0) / 1000));
      cooldownSec.value = String(Math.round(Number(s.cooldown_ms || 0) / 1000));
      maxTriggers.value = String(s.max_triggers_per_day ?? (s.delivery_mode === 'direct_template' ? 100 : 20));
      quietStart.value = s.quiet_start || '';
      quietEnd.value = s.quiet_end || '';
      quietPolicy.value = s.quiet_policy === 'drop' ? 'drop' : 'defer';
      if (s.aggregate_ms || s.cooldown_ms || s.quiet_start || (s.delivery_mode !== 'direct_template' && s.max_triggers_per_day !== 20) || (s.timezone && s.timezone !== 'Asia/Shanghai')) {
        guardrailDetails.open = true;
      }
      enabledWrap.querySelector('input').checked = s.state !== 'paused';
      syncProjectScopeUi();
      syncDeliveryModeUi(false);
      if (schemaDetails.open) void renderEventSchemas();
      status.textContent = '';
      previewBox.hidden = true;
      previewBox.replaceChildren();
      name.focus();
    };

    const previewBtn = button('试跑近 7 天事件', async () => {
      status.textContent = '';
      const scope = selectedProjectScope();
      const projects = selectedProjects();
      const events = selectedEvents();
      if (scope === 'selected' && !projects.length) { status.textContent = eventSubErrors.channel_event_projects_required; return; }
      if (!events.length) { status.textContent = eventSubErrors.channel_event_types_required; return; }
      previewBtn.disabled = true;
      previewBox.hidden = false;
      previewBox.replaceChildren(note('正在试跑近 7 天历史事件…'));
      try {
        const fs = String(filterScript.value || '').trim();
        const pf = buildPersonalFilters();
        const result = await api('/api/channels/chats/' + chatId + '/event-subscriptions/preview', 'POST', {
          delivery_mode: deliveryMode.value === 'direct_template' ? 'direct_template' : 'assistant_readonly',
          ...(isPersonalChat ? { project_scope: scope } : {}),
          projects,
          events,
          filters: buildFilters(),
          ...(isPersonalChat ? { personal_filters: pf || {} } : {}),
          filter_script: fs ? String(filterScript.value) : null,
          ...buildTimingAndBudgets(),
        });
        previewBox.replaceChildren();
        const summaryParts = [
          `扫描近 ${result.window_days || 7} 天事件 ${result.scanned_events} 条${result.truncated ? '（已达 500 条扫描上限）' : ''}`,
          `基础过滤命中 ${result.stage1_matched} 条`,
        ];
        if (result.script_counts) {
          const c = result.script_counts;
          summaryParts.push(
            `筛选脚本评估 ${result.script_evaluated} 条（命中 ${c.match} / 忽略 ${c.ignore} / 未知 ${c.unknown} / 报错 ${c.error}）`,
          );
        }
        if (result.quiet_dropped) summaryParts.push(`静默丢弃 ${result.quiet_dropped} 条`);
        summaryParts.push(`预计触发 ${result.estimated_triggers} 次`);
        previewBox.append(element('strong', '近 7 天试跑结果'), note(summaryParts.join(' · ')));

        if (result.script_counts) {
          const c = result.script_counts;
          const statsGrid = element('div', '', 'channel-event-dryrun-grid');
          statsGrid.setAttribute('data-testid', 'event-sub-preview-counts');
          for (const [key, label, count] of [
            ['match', '命中 (match)', c.match ?? 0],
            ['ignore', '忽略 (ignore)', c.ignore ?? 0],
            ['unknown', '未知交助手 (unknown)', c.unknown ?? 0],
            ['error', '报错 (error)', c.error ?? 0],
          ]) {
            const tile = element('div', '', `channel-event-dryrun-stat channel-event-dryrun-stat-${key}`);
            tile.append(element('strong', String(count)), element('small', label));
            statsGrid.append(tile);
          }
          previewBox.append(statsGrid);
        }

        if (Array.isArray(result.script_dependencies) && result.script_dependencies.length) {
          previewBox.append(note('检测到脚本按需数据依赖：' + result.script_dependencies.join('、')));
        }

        if (Array.isArray(result.warnings) && result.warnings.length) {
          previewBox.append(eventSubWarningList(result.warnings, 'event-subscription-preview-warnings'));
        }

        const samples = Array.isArray(result.sample_matches) ? result.sample_matches : [];
        if (samples.length) {
          const sampleList = element('div', '', 'channel-event-sample-list');
          const tz = zone.value.trim() || 'Asia/Shanghai';
          for (const item of samples) {
            const entry = element('div', '', 'channel-event-sample-item');
            const head = element('div', '', 'channel-event-history-head');
            head.append(
              element('strong', eventLabelMap.get(item.event_type) || item.event_type),
              element('span', `${item.repository || item.project_id} · ${scheduleTime(item.created_at, tz)}`, 'muted'),
            );
            const reasonPills = eventSubMatchReasonPills(item.match_reasons);
            if (reasonPills) head.append(reasonPills);
            const decisionBadge = eventSubDecisionBadge(item.script_decision);
            if (decisionBadge) head.append(decisionBadge);
            const tagPills = eventSubTagPills(item.script_tags);
            if (tagPills) head.append(tagPills);
            entry.append(head);
            const titleText = item.title || item.dedup_key;
            if (titleText) {
              const titleLine = element('div', '', 'channel-event-history-title');
              titleLine.append(item.html_url ? channelLink(item.html_url, String(titleText)) : element('span', String(titleText)));
              entry.append(titleLine);
            }
            if (item.incident) {
              const incParts = [`关联：${item.incident}`];
              if (item.parent_id) incParts.push(`恢复关联原通知 ${item.parent_id}`);
              if (item.profile_deferred_until > 0) incParts.push(`个人免打扰顺延至 ${scheduleTime(item.profile_deferred_until, tz)}`);
              if (item.policy_deferred_until > 0) incParts.push(`订阅静默顺延至 ${scheduleTime(item.policy_deferred_until, tz)}`);
              entry.append(note(incParts.join(' · ')));
            }
            if (item.script_reason) {
              const lineHint = item.script_error_line != null ? `（第 ${item.script_error_line} 行）` : '';
              const codeHint = item.script_error_code ? ` [${item.script_error_code}]` : '';
              entry.append(note(`脚本说明${lineHint}${codeHint}：${item.script_reason}`));
            }
            sampleList.append(entry);
          }
          previewBox.append(sampleList);
        } else {
          previewBox.append(note('近 7 天记录中没有命中当前条件的事件。'));
        }
      } catch (err) {
        previewBox.hidden = true;
        previewBox.replaceChildren();
        status.textContent = eventSubError(readErrorText(err));
      } finally {
        previewBtn.disabled = false;
      }
    }, 'quiet');
    previewBtn.setAttribute('data-testid', 'event-sub-preview-btn');

    const saveBtn = element('button', '保存事件订阅');
    saveBtn.type = 'submit';
    saveBtn.setAttribute('data-testid', 'event-sub-submit-btn');

    const cancelBtn = button('取消编辑', () => resetForm(), 'quiet');
    cancelBtn.hidden = true;

    const formActions = element('div', '', 'actions');
    formActions.append(previewBtn, saveBtn, cancelBtn);
    form.append(previewBox, status, formActions);

    form.addEventListener('submit', async event => {
      event.preventDefault();
      status.textContent = '';
      const body = buildSpec();
      if ((body.project_scope || 'selected') === 'selected' && !body.projects.length) {
        status.textContent = eventSubErrors.channel_event_projects_required;
        return;
      }
      if (!body.events.length) { status.textContent = eventSubErrors.channel_event_types_required; return; }
      saveBtn.disabled = true;
      try {
        const res = editing
          ? await api('/api/channels/event-subscriptions/' + editing.id, 'PATCH', { ...body, expected_revision: editing.revision })
          : await api('/api/channels/chats/' + chatId + '/event-subscriptions', 'POST', body);
        savedWarnings = Array.isArray(res?.warnings) ? res.warnings : [];
        await load();
      } catch (err) {
        status.textContent = eventSubError(readErrorText(err));
        saveBtn.disabled = false;
      }
    });

    box.append(title, form);
  };

  await load();
  return box;
}
