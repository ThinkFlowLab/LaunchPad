// Model text is untrusted. Parse Markdown, then allow only document markup before attaching it to the live page.
// ```mermaid blocks become flow diagrams (diagrams.js); `class` survives only as that block's language marker.
function renderManagementMarkdown(node, text) {
  const fragment = DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'del', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'input'],
    ALLOWED_ATTR: ['href', 'title', 'start', 'align', 'type', 'checked', 'disabled', 'class'],
    ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false
  });
  for (const el of fragment.querySelectorAll('[class]')) {
    if (!(el.localName === 'code' && el.className === 'language-mermaid' && el.parentElement?.localName === 'pre')) el.removeAttribute('class');
  }
  mountDiagrams(fragment);
  for (const input of fragment.querySelectorAll('input')) {
    if (input.type !== 'checkbox') input.remove(); else input.disabled = true;
  }
  for (const anchor of fragment.querySelectorAll('a')) {
    const href = anchor.getAttribute('href');
    try {
      const url = new URL(href, location.href);
      if (!href || !['https:', 'http:', 'mailto:'].includes(url.protocol)) anchor.removeAttribute('href');
      else if (url.origin !== location.origin) { anchor.target = '_blank'; anchor.rel = 'noopener noreferrer'; }
    } catch { anchor.removeAttribute('href'); }
  }
  for (const table of fragment.querySelectorAll('table')) {
    const wrap = element('div', '', 'management-table'); table.replaceWith(wrap); wrap.append(table);
    wrap.tabIndex = 0; wrap.setAttribute('role', 'region'); wrap.setAttribute('aria-label', '回答中的表格');
  }
  retireDiagrams(node); node.replaceChildren(fragment);
}
const managementOperationLabels = {
  list_projects: '查询项目', list_tasks: '查询任务', get_task: '读取任务状态', get_effective_config: '读取项目配置',
  get_actions_schedule_guard: '查询定时工作流兜底', list_actions_schedule_guard_dispatches: '查询定时兜底记录',
  list_automation_rules: '查询统一自动化规则', list_automation_runs: '查询自动化执行台账',
  list_rule_suggestions: '查询离线规则建议', get_rule_suggestion: '查看离线规则建议详情',
  list_event_triggers: '查询事件触发器', list_event_trigger_runs: '查询事件触发记录',
  list_event_trigger_script_revisions: '查询脚本版本历史', preview_event_trigger_script: '试跑确定性脚本（近 7 天）',
  describe_event_schemas: '读取事件 JSON Schema', describe_automation_script_sdk: '读取确定性脚本 SDK 契约',
  get_usage: '查询成本与预算', list_audit: '查询操作记录', 'task.create': '创建任务', 'task.pause': '暂停任务',
  'task.cancel': '取消任务', 'task.retry': '重试任务', 'task.instructions': '追加任务指令', 'task.steering': '运行中指导', 'task.contract': '修订任务目标',
  'task.adopt-config': '采用新执行配置', 'workflow.update': '更新工作配置', 'manager.update': '更新 AI 分派配置',
  'project.update': '更新项目配置', 'roles.update': '更新角色', 'rules.update': '更新规则', 'configuration.pr': '创建配置 PR',
  'automation_rule.save': '保存自动化规则', 'automation_rule.reorder': '调整自动化规则优先级',
  'rule_suggestion.adopt': '采纳离线规则建议', 'rule_suggestion.dismiss': '驳回离线规则建议',
  'event_trigger.save': '保存事件触发规则', 'event_trigger.pause': '暂停事件触发规则',
  'event_trigger.resume': '恢复事件触发规则', 'event_trigger.delete': '删除事件触发规则',
  'event_trigger.rollback_script': '一键回滚确定性脚本', 'event_trigger.apply_script_proposal': '审批应用候选脚本修订',
  'actions_schedule_guard.update': '更新定时工作流兜底配置', 'actions_schedule_guard.scan': '扫描定时工作流'
};
const managementScheduleGuardReadinessLabels = {
  ready: '托管中',
  excluded: '已排除',
  github_disabled: 'GitHub 上已停用',
  missing_workflow_dispatch: '缺少 workflow_dispatch',
  required_inputs_missing_default: '必填 inputs 缺默认值',
  event_branch_mismatch: '事件分支不一致（已跳过）',
  invalid_cron: 'Cron 无效',
  invalid_yaml: 'YAML 异常',
  blocked_by_project_preflight: '项目前置未就绪'
};
// A console write is shown before it is sent (#355): the preview is drawn only from the command this page builds — the
// operation label above, its target, its arguments and the expected revision — so it never claims an effect the server
// does not have. Nothing reaches POST /api/management/commands until 确认执行; the receipt afterwards is still the
// execution result, because there is no approval step (#312).
function managementPreview(command, context = {}) {
  const box = element('section', '', 'management-command-preview');
  box.dataset.commandPreview = ''; box.dataset.operation = command.operation;
  box.setAttribute('role', 'region'); box.setAttribute('aria-label', '执行前确认');
  const place = [context.project && '项目 ' + context.project, context.task && '任务 ' + context.task, context.workflow && '工作类型 ' + context.workflow].filter(Boolean).join(' · ');
  const rows = [['操作', managementOperationLabels[command.operation] ?? command.operation], ['目标', place || command.target.project_id],
    ['预计版本', String(command.expected_revision)]];
  for (const [key, value] of Object.entries(command.arguments ?? {})) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    rows.push(['参数 ' + key, text.length > 120 ? text.slice(0, 120) + '…' : text]);
  }
  const actions = element('div', '', 'actions'), confirm = button('确认执行', () => {}, ''), cancel = button('取消', () => {});
  actions.append(confirm, cancel);
  box.append(element('h3', '执行前确认'), facts(rows),
    note('确认后立即提交并执行：控制台没有审批步骤，执行结果写在确认记录里。版本不一致或权限已变更时，服务端会拒绝这次操作。'), actions);
  return { box, confirm, cancel };
}
// Commands execute directly (#312): a receipt is the execution result, never a pending decision. "rejected" only appears on
// receipts recorded before the approval flow was retired.
const managementCommandStates = {
  pending: ['等待执行', '已提交，等待执行。结果出来后会更新这条确认记录。'],
  executing: ['执行中', '执行中，结果出来后会更新这条确认记录。'],
  succeeded: ['已执行', '已执行。下方是这次操作的执行确认记录。'],
  rejected: ['已拒绝', '这条命令在审批流程取消前被拒绝，没有执行。'],
  failed: ['执行失败', '执行失败，命令未完成。原因见下方确认记录。'],
  unknown: ['结果待确认', '结果待确认。对账回读之前不会再次执行。'],
  not_operator: ['未执行：只有发起人可以执行', '只有这条命令的发起人可以执行它；命令保持原状态，没有执行。']
};
const managementCommandState = state => managementCommandStates[state] ?? [state, '当前状态：' + state];
// A Pi turn's own tools on the assistant's computer (#1296): what the step does while it runs, and once it has ended.
const managementNativeSteps = {
  bash: ['正在电脑上执行', '在电脑上执行'], manage_background: ['正在管理后台命令', '管理后台命令'], read: ['正在读取电脑文件', '读取电脑文件'], write: ['正在写入电脑文件', '写入电脑文件'],
  edit: ['正在修改电脑文件', '修改电脑文件'], grep: ['正在电脑上搜索', '在电脑上搜索'], find: ['正在电脑上查找文件', '在电脑上查找文件'],
  ls: ['正在查看电脑目录', '查看电脑目录']
};
const managementNativeCaption = (name, running) => managementNativeSteps[name]?.[running ? 0 : 1] ?? (running ? '正在电脑上操作' : '电脑上的操作');
function managementDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return '不到 1 秒';
  if (ms < 60000) return (Math.round(ms / 100) / 10) + ' 秒';
  const seconds = Math.floor(ms / 1000);
  return Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
}
// The status of a native step: running for how long, or how it ended (its exit code when the command failed) and its duration.
function managementNativeStatus(result, runningMs) {
  if (!result) return ['执行中', managementDuration(runningMs)].filter(Boolean).join(' · ');
  const failed = result.state === 'failed';
  const outcome = failed ? (Number.isInteger(result.exit_code) ? '退出码 ' + result.exit_code : '失败') : '已完成';
  return [outcome, managementDuration(result.duration_ms)].filter(Boolean).join(' · ');
}
const managementProgressNotices = {
  compacting: '会话内容较长，正在压缩上下文', compacted: '上下文已压缩，继续处理', compaction_failed: '上下文压缩没有完成',
  image_recovery: '模型拒绝了图片，已去掉图片后继续', restarted: '请求已修改，按修改后的请求重新开始'
};
const managementProgressNotice = data => data.notice === 'skipped' ? `另有 ${data.count} 个电脑步骤未逐条显示（步骤较密时会合并）`
  : managementProgressNotices[data.notice] ?? null;
const managementTurnErrorHints = {
  assistant_computer_disk_full: '宿主机数据盘剩余空间低于安全预留，已拒绝创建或写入助手电脑；请管理员在控制台「系统设置 → 存储与清理」查看占用并清理磁盘后重试。',
  disk_full: '宿主机或工作卷数据盘剩余空间低于安全预留，本次执行已停止以保护持久化数据；请管理员在控制台「系统设置 → 存储与清理」查看占用并清理磁盘后重试。',
  assistant_computer_unavailable: '助手电脑暂不可用（服务异常、容器创建失败或暂无可用计算节点），请管理员在控制台「系统设置 → 平台助手与记忆 → 助手电脑」或「系统设置 → 存储与清理」检查状态后重试。',
  computer_not_configured: '当前部署尚未配置助手电脑，请联系超级管理员检查 manager 与助手电脑配置。',
  conversation_workspace_unavailable: '助手电脑会话工作区初始化失败，请管理员检查助手电脑与容器服务状态后重试。',
};
function managementTurnErrorNotice(data) {
  const code = typeof data?.error === 'string' ? data.error.trim() : '';
  if (data?.notice) return '这次处理未完成：' + data.notice;
  if (data?.detail) return '这次处理未完成：' + data.detail + (code ? '（' + code + '）' : '');
  if (code && Object.hasOwn(managementTurnErrorHints, code)) return '这次处理未完成：' + managementTurnErrorHints[code] + '（' + code + '）';
  return '这次处理未完成：' + code + '。可以检查管理助手的模型与权限配置后继续。';
}
// How long ago a running turn last did something, so a long command is visibly alive.
function managementActivity(lastAt, now) {
  if (!Number.isFinite(lastAt)) return '';
  const seconds = Math.max(0, Math.floor((now - lastAt) / 1000));
  if (seconds < 3) return '刚刚有活动';
  return '最近活动 ' + (seconds < 60 ? seconds + ' 秒前' : Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒前');
}
