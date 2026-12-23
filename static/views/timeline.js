const stepToolLabels = {
  read_file: '读取文件',
  read_version_file: '读取指定版本文件',
  write_file: '写入文件',
  compare_versions: '比较版本',
  run_command: '执行命令',
  finish_review: '提交检视结论',
  create_pull_request: '创建 PR',
  submit_role_result: '提交角色结论',
  submit_acceptance: '提交独立验收结论',
  acceptance: '提交独立验收结论',
  submit_report: '提交任务报告',
  submit_delivery: '提交交付结果',
  nominate_delivery: '提名候选进入 QA 验收',
  finish_coordination: '结束本轮主控编排',
  delegate_role: '委派角色执行',
  delegate_roles: '并行委派多角色检视',
  plan_task: '规划阶段策略',
  read_stage_schedule: '读取阶段进度',
  read_task_record: '读取任务记录',
  read_task_history: '读取历史证据',
  read_child_tasks: '读取子任务',
  wait_for_children: '等待子任务结果',
  set_task_priority: '调整任务优先级',
  relate_task: '关联相关任务',
  search_project_memory: '检索项目知识库',
  read_project_memory: '读取项目知识条目',
  download_artifact: '下载构建产物',
  subscribe_event: '注册事件订阅并让出并发名额',
  list_event_subscriptions: '查询事件订阅',
  cancel_event_subscription: '取消事件订阅',
  report_development_milestone: '汇报开发里程碑',
  push_bot_branch: '推送分支',
  post_review: '发表 GitHub 检视',
  github_write: '写入 GitHub',
  merge_pull_request: '合入 PR',
  rerun_failed_run: '重新运行失败的 CI',
  dispatch_workflow: '触发 GitHub Actions 工作流',
  read_evidence: '读取证据',
  read_related_artifact: '读取关联交付物',
  read_tool_result: '读取工具结果',
  submit_followup_plan: '提交后续跟进计划',
  submit_retry_decision: '提交重试决定',
  finish: '提交结果',
  finish_analysis: '提交分析结论',
  finish_observation: '提交观察结论',
  finish_release_notes: '提交发布说明',
  finish_caretaking_evaluation: '提交维护评估',
  manage_task: '管理任务',
  create_task: '创建任务',
  grant_writes: '调整任务写入权限',
  list_project_tasks: '列出项目任务',
  read_project_task: '读取项目任务',
  read: '读取文件',
  edit: '修改文件',
  write: '修改文件',
  bash: '运行命令',
  grep: '检索代码',
  find: '查找文件',
  ls: '查看目录',
};
const QA_DEFAULT_PASS_REASON = 'Lightweight gatekeeper QA passed.';
const PROTOCOL_TOOL_NAMES = new Set([
  'submit_acceptance', 'acceptance', 'submit_role_result', 'submit_delivery', 'nominate_delivery', 'finish_coordination',
  'delegate_role', 'delegate_roles', 'plan_task', 'submit_report', 'post_review', 'create_pull_request',
  'finish_review', 'push_bot_branch', 'merge_pull_request', 'submit_followup_plan', 'submit_retry_decision',
  'read_task_record', 'read_task_history', 'read_evidence', 'read_related_artifact', 'read_tool_result',
  'manage_task', 'create_task', 'grant_writes', 'subscribe_event', 'cancel_event_subscription',
]);

function setAllTaskFolds(expand) {
  const foldState = typeof ensureTaskFoldState === 'function' ? ensureTaskFoldState(openTaskId) : null;
  const roleList = $('role-runs-list');
  if (roleList && !roleList.hidden) {
    for (const outer of roleList.querySelectorAll('details.role-run-fold')) {
      outer.open = expand;
      if (foldState && outer.dataset.runId) foldState.outer.set(outer.dataset.runId, expand);
      for (const middle of outer.querySelectorAll('details.role-middle-fold')) {
        middle.open = expand;
        if (foldState && middle.dataset.foldKey) foldState.inner.set(middle.dataset.foldKey, expand);
        if (expand && typeof middle._activate === 'function') middle._activate();
      }
      for (const inner of outer.querySelectorAll('details.exec-result-fold')) {
        inner.open = expand;
      }
    }
  }
  const timeline = $('timeline');
  if (timeline && !timeline.hidden) {
    for (const d of timeline.querySelectorAll('details')) d.open = expand;
  }
}

function isDocumentScroller(node) {
  return typeof document !== 'undefined' && (node === document.scrollingElement || node === document.documentElement || node === document.body);
}

function renderTimeline(task, logs, roleRuns = []) {
  const roleList = $('role-runs-list');
  const list = $('timeline');
  const live = liveText(task);
  $('timeline-live').hidden = !live;
  $('timeline-live').textContent = live || '';

  if (Array.isArray(roleRuns) && roleRuns.length > 0 && roleList) {
    list.hidden = true;
    roleList.hidden = false;
    renderRoleRunTimeline(task, logs, roleRuns, roleList);
    return;
  }

  if (roleList) roleList.hidden = true;
  list.hidden = false;
  const cmdBox = $('timeline-command'), layout = $('task-layout');
  if (cmdBox && layout && cmdBox.parentElement !== layout) {
    if (typeof layout.insertBefore === 'function' && $('timeline-live')?.parentElement === layout) layout.insertBefore(cmdBox, $('timeline-live'));
    else layout.append(cmdBox);
  }

  let modelStep = 0;
  const box = scroller(list.parentElement), first = !list.childElementCount, atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  for (let log of logs) {
    let value; try { value = JSON.parse(log.content); } catch {}
    if (value?.type === 'model') {
      modelStep++;
      if (!Number.isSafeInteger(value.step) && !taskLogState?.page?.has_older) log = { ...log, content: JSON.stringify({ ...value, step: modelStep }) };
    }
    if (renderedLogs.has(log.id)) continue;
    renderedLogs.add(log.id);
    if (value?.type === 'phase' && value.phase === 'prepare' || ['snapshot_progress', 'snapshot_skipped', 'snapshot_git', 'snapshot'].includes(value?.type)) {
      appendSnapshotProgress(list, log, value); continue;
    }
    if (snapshotProgress) {
      if (value?.type === 'prepared' || value?.type === 'phase' && value.phase !== 'prepare') {
        snapshotProgress.prepared = true; setSnapshotStatus(snapshotProgress, 'succeeded');
      } else if (value?.type === 'fault' && !snapshotProgress.prepared) setSnapshotStatus(snapshotProgress, value.state);
    }
    list.append(step(log));
  }
  if (snapshotProgress) setSnapshotStatus(snapshotProgress, snapshotProgress.prepared ? 'succeeded' : task.status);
  if (isDocumentScroller(box) ? (!first && atBottom && box.scrollTop > 0) : (first ? !!live : atBottom)) box.scrollTop = box.scrollHeight;
}

function assignLogsToRuns(logs, roleRuns) {
  const byRun = new Map(roleRuns.map(r => [r.run_id, []]));
  const spans = roleRuns.map(r => ({
    id: r.run_id,
    role: r.role,
    start: Date.parse(r.started_at || '') || 0,
    end: r.ended_at ? (Date.parse(r.ended_at) || Infinity) : Infinity,
  }));
  for (const log of logs) {
    if (log.run_id && byRun.has(log.run_id)) {
      byRun.get(log.run_id).push(log);
      continue;
    }
    const at = Date.parse(log.created_at || '');
    let chosen = null;
    if (!Number.isNaN(at)) {
      const matching = spans.filter(s => at >= s.start - 500 && at <= s.end + 500);
      chosen = (matching.find(s => s.role !== 'manager') || matching.at(-1))?.id || null;
      if (!chosen) chosen = at < spans[0].start ? spans[0].id : spans.at(-1).id;
    } else {
      chosen = spans.at(-1)?.id || null;
    }
    if (chosen && byRun.has(chosen)) byRun.get(chosen).push(log);
  }
  return byRun;
}

function steeringSourceLabel(source) {
  if (!source) return '未知';
  if (source === 'console') return '控制台';
  if (source === 'executing_role_reply') return '执行角色回复';
  if (source === 'framework') return '系统';
  if (String(source).startsWith('role:')) return '角色 ' + String(source).slice(5);
  return String(source);
}

function steeringActorLabel(actor) {
  const raw = String(actor || '未知');
  if (raw.startsWith('user:')) return raw.slice(5);
  if (raw.startsWith('role:')) return '角色 ' + raw.slice(5);
  return raw;
}

function summarizeLogStep(log, index) {
  let value; try { value = JSON.parse(log.content); } catch { value = { type: 'raw' }; }
  const args = value.arguments || {}, result = value.result || {};
  const timeText = log.created_at ? timestamp(log.created_at).slice(11, 19) : '';
  let caption = '', badgeNode = null, bodyNodes = [], defaultOpen = false, io = null;

  if (value.type === 'tool' && value.name === 'run_command' || value.type === 'command') {
    const cmd = value.type === 'command' ? value : { command: args.command, ...result };
    caption = `执行命令 ${clipText(cmd.command || '', 72)}`;
    badgeNode = exitBadge(cmd);
    io = {
      input: { nodes: [element('pre', '$ ' + (cmd.command || ''), 'command')] },
      output: { nodes: cmd.output ? [element('pre', String(cmd.output), 'output')] : [] },
    };
  } else if (value.type === 'tool' && value.name === 'read_file') {
    const bytes = result.error || ((result.bytes ?? new TextEncoder().encode(result.content || '').length) + ' 字节');
    caption = `读取文件 ${args.path || ''}`;
    badgeNode = element('span', String(bytes), 'step-fold-stat');
    io = {
      input: { nodes: args.path ? [element('pre', args.path, 'command')] : [] },
      output: { nodes: result.content ? [element('pre', String(result.content), 'output')] : [] },
    };
  } else if (value.type === 'tool' && value.name === 'write_file') {
    const bytes = (args.bytes ?? new TextEncoder().encode(args.content || '').length) + ' 字节';
    caption = `写入文件 ${args.path || ''}`;
    badgeNode = element('span', bytes, 'step-fold-stat');
    io = {
      input: { nodes: [element('p', `写入路径：${args.path || '未知'}（${bytes}）`, 'muted')] },
      output: { nodes: [] },
    };
  } else if (value.type === 'tool_start') {
    const act = stepToolLabels[value.name] || value.name;
    caption = `${act} ${clipText(value.path || value.command || '', 64)}`.trim();
    io = {
      input: { nodes: [element('p', `开始调用工具 ${value.name}：${value.path || value.command || value.name}`, 'muted')] },
      output: { nodes: [] },
    };
  } else if (value.type === 'model') {
    const snippet = value.content ? clipText(String(value.content).replace(/\s+/g, ' ').trim(), 68) : '';
    const callCount = Array.isArray(value.tool_calls) ? value.tool_calls.length : 0;
    caption = snippet ? `模型输出：${snippet}` : `模型推理（发起 ${callCount} 项工具调用）`;
    if (callCount) badgeNode = element('span', `${callCount} 项调用`, 'step-fold-stat');
    io = { input: { nodes: [], missing: true }, output: { nodes: [] } };
    if (value.content) io.output.nodes.push(element('p', value.content, 'say'));
    if (callCount) {
      const calls = element('div', '', 'calls');
      for (const call of value.tool_calls) calls.append(element('span', toolCaption(call), 'call'));
      io.output.nodes.push(calls);
    }
  } else if (value.type === 'tool' && (args.command || args.path)) {
    // A tool line without a dedicated renderer still separates what was passed from what came back.
    caption = `${stepToolLabels[value.name] || ('工具 ' + value.name)}`;
    io = {
      input: { nodes: [element('pre', JSON.stringify(args, null, 2), 'output')] },
      output: { nodes: Object.keys(result).length ? [element('pre', JSON.stringify(result, null, 2), 'output')] : [] },
    };
  } else if (value.type === 'fault') {
    defaultOpen = true;
    const cause = log.cause;
    caption = cause ? `暂停或失败 · ${cause.label}` : `暂停或失败 · ${taskErrorText(value.code)}`;
    badgeNode = state(value.state);
    if (value.detail) bodyNodes.push(element('p', value.detail, 'say'));
    if (cause) bodyNodes.push(element('p', '处理：' + cause.action, 'fault-action'));
  } else if (value.type === 'phase') {
    const phaseLabel = { prepare: '准备工作区', model: '启动模型与角色执行', validate: '运行仓库测试', publish: '发布到 GitHub' }[value.phase] || '阶段切换';
    caption = `${phaseLabel}${value.detail ? ' · ' + clipText(value.detail, 56) : ''}`;
    if (value.detail) bodyNodes.push(element('p', value.detail, 'muted'));
  } else if (value.type === 'prepared') {
    caption = `工作区就绪 · 固定基线 ${String(value.sha || '').slice(0, 12)}`;
    for (const line of value.coverage || []) bodyNodes.push(element('p', line, 'muted'));
  } else if (value.type === 'publication_decision') {
    // #1100: why a review publishes now, and which updates its next round answers.
    caption = decisionCaption(value);
    badgeNode = badge('发布决定', 'info');
    if (value.detail) bodyNodes.push(element('p', value.detail, 'say'));
  } else if (value.type === 'steering') {
    const phaseLabel = { submitted: '已提交', delivered: '已投递', absorbed: '执行角色已吸收', unacknowledged: '未在安全回合内确认' }[value.phase] || '运行中指导';
    caption = `运行中指导 · ${phaseLabel}${value.role ? ' · ' + value.role : ''}`;
    badgeNode = badge(phaseLabel, value.phase === 'absorbed' ? 'success' : value.phase === 'unacknowledged' ? 'warning' : 'info');
    if (value.detail) bodyNodes.push(element('p', value.detail, 'muted'));
    if (value.actor || value.source) bodyNodes.push(element('p', `操作者：${steeringActorLabel(value.actor)} · 来源：${steeringSourceLabel(value.source)}`, 'muted'));
    if (value.instruction) bodyNodes.push(element('p', value.instruction, 'say'));
    if (value.summary) bodyNodes.push(element('p', '调整摘要：' + value.summary, 'say'));
    if (value.attempt) bodyNodes.push(element('p', `安全回合投递次数：${value.attempt}`, 'muted'));
  } else if (value.type === 'event_subscribed') {
    caption = `注册事件订阅 · ${(value.events || []).join(' / ')}`;
    badgeNode = badge('等待事件', 'info');
    if (value.detail) bodyNodes.push(element('p', value.detail, 'say'));
  } else if (value.type === 'event_wakeup') {
    const tone = value.wake_reason === 'timeout' ? 'warning' : 'success';
    const label = value.wake_reason === 'timeout' ? '超时唤醒' : value.wake_reason === 'webhook_script_matched' ? '脚本命中唤醒' : value.wake_reason === 'manager_assigned' ? 'Manager 唤醒' : '事件唤醒';
    caption = `${label}${value.event ? ' · ' + value.event : ''}`;
    badgeNode = badge(label, tone);
    if (value.detail) bodyNodes.push(element('p', value.detail, 'say'));
  } else if (value.type === 'published') {
    caption = '已发布结果至 GitHub';
    badgeNode = badge('已发布', 'success');
    bodyNodes.push(step(log));
  } else {
    caption = value.type === 'tool' ? `${stepToolLabels[value.name] || ('工具 ' + value.name)}` : `运行记录 (${value.type || 'log'})`;
    bodyNodes.push(element('pre', typeof log.content === 'string' ? log.content : JSON.stringify(log.content, null, 2), 'output'));
  }

  return { key: `log:${log.id}`, index, caption, timeText, badgeNode, bodyNodes, io, defaultOpen, sourceRef: null, bodyOmitted: false, at: log.created_at || null };
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      if (typeof part.content === 'string') return part.content;
      if (part.content !== undefined) return contentText(part.content);
      if (typeof part.output === 'string') return part.output;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
    if (content.content !== undefined) return contentText(content.content);
    return JSON.stringify(content, null, 2);
  }
  return '';
}

function parseToolArguments(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' ? parsed : value; } catch { return value; }
  }
  return value;
}

function toolArgsText(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try { return JSON.stringify(value); } catch { return String(value); }
}

function toolNameLabel(name) {
  const raw = String(name || '工具');
  const action = stepToolLabels[raw];
  return action && action !== raw ? `${raw}（${action}）` : raw;
}

function toolArgsHint(args) {
  if (!args || typeof args !== 'object') {
    const text = typeof args === 'string' ? args.replace(/\s+/g, ' ').trim() : '';
    return text ? clipText(text, 100) : '';
  }
  const keys = [
    ['command', '命令', 100], ['path', '路径', 100], ['file_path', '路径', 100], ['filePath', '路径', 100],
    ['result_ref', '结果记录', 100], ['ref', '记录', 100], ['source', '来源', 100], ['query', '查询', 100],
    ['pattern', '模式', 100], ['url', '地址', 100], ['branch', '分支', 100], ['role', '角色', 60],
    ['purpose', '目的', 80], ['goal', '目标', 80], ['summary', '摘要', 80], ['name', '名称', 80], ['id', '编号', 80],
  ];
  for (const [key, label, max] of keys) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      let value = clipText(args[key], max);
      if (key === 'role' && typeof args.purpose === 'string' && args.purpose.trim()) value += ' · ' + clipText(args.purpose, 80);
      return `${label}：${value}`;
    }
  }
  const parts = [];
  for (const [key, value] of Object.entries(args)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'string') parts.push(`${key}=${clipText(value, 60)}`);
    else if (typeof value === 'number' || typeof value === 'boolean') parts.push(`${key}=${value}`);
    else if (Array.isArray(value)) parts.push(`${key}=[${value.length} 项]`);
    else if (typeof value === 'object') parts.push(`${key}={…}`);
    if (parts.length >= 3) break;
  }
  return parts.join('，');
}

function describeToolCall(name, rawArgs) {
  const base = toolNameLabel(name);
  const hint = toolArgsHint(parseToolArguments(rawArgs));
  return hint ? `${base} · ${hint}` : base;
}

function makeRequestEntry(kind, fields) {
  const entry = { kind, ...fields };
  entry.label = kind === 'system' ? '系统提示'
    : kind === 'user' ? '用户消息'
    : kind === 'assistant' ? '模型回复'
    : kind === 'tool_call' ? '工具调用'
    : kind === 'tool_result' ? '工具返回' : '消息';
  entry.key = JSON.stringify([kind, entry.label, entry.text ?? '', entry.tool ?? '', toolArgsText(entry.args ?? ''), entry.call_id ?? '', entry.is_error ? 1 : 0]);
  return entry;
}

function makeTextEntry(role, text) {
  const kind = role === 'assistant' ? 'assistant' : role === 'user' ? 'user' : 'system';
  return makeRequestEntry(kind, { role: role || 'user', text: String(text ?? '') });
}

function makeToolCallEntry(name, args, callId) {
  return makeRequestEntry('tool_call', { tool: String(name || 'tool'), args: toolArgsText(args ?? ''), call_id: callId ?? null });
}

function makeToolResultEntry(name, output, callId, isError) {
  const text = output === undefined || output === null ? '' : contentText(output);
  return makeRequestEntry('tool_result', { tool: name ? String(name) : null, text, call_id: callId ?? null, is_error: !!isError });
}

function normalizeResponsesRequest(data) {
  const entries = [];
  const callNames = new Map();
  if (typeof data.instructions === 'string' && data.instructions.trim()) entries.push(makeTextEntry('system', data.instructions));
  if (typeof data.input === 'string') {
    if (data.input.trim()) entries.push(makeTextEntry('user', data.input));
    return entries;
  }
  for (const item of data.input) {
    if (!item || typeof item !== 'object') continue;
    const type = String(item.type || '');
    if (type === 'reasoning' || type === 'item_reference') continue;
    if (type === 'function_call' || type === 'custom_tool_call') {
      const name = String(item.name || 'tool');
      const callId = item.call_id ?? item.id ?? null;
      if (callId !== null && callId !== undefined) callNames.set(String(callId), name);
      const args = type === 'custom_tool_call' ? { input: item.input ?? '' } : item.arguments;
      entries.push(makeToolCallEntry(name, args, callId));
      continue;
    }
    if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      const callId = item.call_id ?? null;
      const name = callId !== null && callId !== undefined ? callNames.get(String(callId)) || null : null;
      entries.push(makeToolResultEntry(name, item.output ?? item.input ?? item.result, callId, false));
      continue;
    }
    if (item.role) {
      const text = contentText(item.content ?? item.text);
      if (!text.trim()) continue;
      entries.push(makeTextEntry(item.role, text));
    }
  }
  return entries;
}

function normalizeChatRequest(messages) {
  const entries = [];
  const callNames = new Map();
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const role = String(message.role || '');
    if (role === 'tool') {
      const callId = message.tool_call_id ?? null;
      const name = message.name || (callId !== null && callId !== undefined ? callNames.get(String(callId)) : null);
      entries.push(makeToolResultEntry(name, message.content, callId, false));
      continue;
    }
    const text = contentText(message.content ?? message.text);
    if (text.trim()) entries.push(makeTextEntry(role, text));
    const calls = Array.isArray(message.tool_calls)
      ? message.tool_calls
      : message.function_call ? [{ id: message.tool_call_id ?? null, function: message.function_call }] : [];
    for (const call of calls) {
      if (!call || typeof call !== 'object') continue;
      const fn = call.function && typeof call.function === 'object' ? call.function : call;
      const name = String(fn.name || call.name || 'tool');
      const callId = call.id ?? fn.id ?? null;
      if (callId !== null && callId !== undefined) callNames.set(String(callId), name);
      entries.push(makeToolCallEntry(name, fn.arguments ?? call.arguments ?? '', callId));
    }
  }
  return entries;
}

function isAnthropicRequest(data) {
  if (!Array.isArray(data?.messages)) return false;
  if (data.system !== undefined || data.stop_sequences !== undefined || data.top_k !== undefined) return true;
  let textBlocksOnly = true;
  let hasAnthropicBlock = false;
  for (const message of data.messages) {
    if (!message || typeof message !== 'object') continue;
    if (Array.isArray(message.tool_calls) || message.tool_call_id !== undefined || message.function_call !== undefined) return false;
    if (!Array.isArray(message.content)) {
      if (message.content && typeof message.content === 'object') return false;
      continue;
    }
    for (const block of message.content) {
      if (!block || typeof block !== 'object') { textBlocksOnly = false; continue; }
      if (['image_url', 'input_text', 'input_image', 'input_audio', 'file'].includes(block.type)) return false;
      if (['tool_use', 'tool_result', 'thinking', 'redacted_thinking', 'image', 'document'].includes(block.type)) hasAnthropicBlock = true;
      if (block.type !== 'text') textBlocksOnly = false;
    }
  }
  if (hasAnthropicBlock) return true;
  // An Anthropic request may carry only {type:'text'} blocks and omit system; its message roles are user/assistant only.
  return textBlocksOnly && data.messages.some(message => Array.isArray(message?.content) && message.content.some(block => block?.type === 'text'))
    && data.messages.every(message => ['user', 'assistant'].includes(String(message?.role || '')));
}

function normalizeAnthropicRequest(data) {
  const entries = [];
  const callNames = new Map();
  if (data.system !== undefined) {
    const text = contentText(data.system);
    if (text.trim()) entries.push(makeTextEntry('system', text));
  }
  for (const message of data.messages) {
    if (!message || typeof message !== 'object') continue;
    const role = String(message.role || 'user');
    const content = message.content;
    if (typeof content === 'string') {
      if (content.trim()) entries.push(makeTextEntry(role, content));
      continue;
    }
    if (!Array.isArray(content)) {
      const text = contentText(content);
      if (text.trim()) entries.push(makeTextEntry(role, text));
      continue;
    }
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text') {
        const text = String(block.text ?? '');
        if (text.trim()) entries.push(makeTextEntry(role, text));
      } else if (block.type === 'tool_use') {
        const name = String(block.name || 'tool');
        const callId = block.id ?? null;
        if (callId !== null && callId !== undefined) callNames.set(String(callId), name);
        entries.push(makeToolCallEntry(name, block.input ?? {}, callId));
      } else if (block.type === 'tool_result') {
        const callId = block.tool_use_id ?? null;
        const name = callId !== null && callId !== undefined ? callNames.get(String(callId)) || null : null;
        entries.push(makeToolResultEntry(name, block.content, callId, !!block.is_error));
      }
    }
  }
  return entries;
}

function normalizeModelRequest(data) {
  if (!data || typeof data !== 'object') return { format: 'unknown', entries: [] };
  if (Array.isArray(data.input) || typeof data.input === 'string') return { format: 'responses', entries: normalizeResponsesRequest(data) };
  if (Array.isArray(data.messages)) {
    if (isAnthropicRequest(data)) return { format: 'anthropic', entries: normalizeAnthropicRequest(data) };
    return { format: 'chat_completions', entries: normalizeChatRequest(data.messages) };
  }
  return { format: 'unknown', entries: [] };
}

function requestFormatLabel(format) {
  return format === 'responses' ? 'OpenAI Responses'
    : format === 'chat_completions' ? 'Chat Completions'
    : format === 'anthropic' ? 'Anthropic Messages' : '未识别的记录格式';
}

function diffRequestEntries(previousEntries, currentEntries) {
  if (!Array.isArray(previousEntries) || !previousEntries.length) return { entries: currentEntries, inherited: false, changed: false };
  let prefix = 0;
  while (prefix < previousEntries.length && prefix < currentEntries.length && previousEntries[prefix].key === currentEntries[prefix].key) prefix++;
  if (prefix === previousEntries.length) return { entries: currentEntries.slice(prefix), inherited: prefix > 0, changed: false };
  if (prefix === currentEntries.length) return { entries: [], inherited: true, changed: true };
  const counts = new Map();
  for (const entry of previousEntries) counts.set(entry.key, (counts.get(entry.key) || 0) + 1);
  const additions = [];
  for (const entry of currentEntries) {
    const count = counts.get(entry.key) || 0;
    if (count > 0) counts.set(entry.key, count - 1);
    else additions.push(entry);
  }
  return { entries: additions, inherited: true, changed: true };
}

function summarizeModelRequest(data, previousData, options = {}) {
  const current = normalizeModelRequest(data);
  if (current.format === 'unknown') return { format: 'unknown', unknown: true, entries: [], inherited: false, changed: false, total: 0 };
  if (previousData === undefined || previousData === null) {
    // A previous request exists but its source could not be read: never claim this is the first request or hide additions.
    if (options.previousUnavailable) return { format: current.format, unknown: false, initial: false, previousUnavailable: true, entries: current.entries, inherited: false, changed: false, total: current.entries.length };
    // The first request of a run is already summarized as the role's input: keep its prompt out of the step body and
    // expose it once in 本棒输入, while the complete request stays available in its own fold.
    return { format: current.format, unknown: false, initial: true, entries: [], inherited: false, changed: false, total: current.entries.length };
  }
  const previous = normalizeModelRequest(previousData);
  if (previous.format === 'unknown' || previous.format !== current.format) {
    return { format: current.format, unknown: false, entries: current.entries, inherited: false, changed: true, total: current.entries.length };
  }
  const diff = diffRequestEntries(previous.entries, current.entries);
  return { format: current.format, unknown: false, entries: diff.entries, inherited: diff.inherited, changed: diff.changed, total: current.entries.length };
}

function requestPromptText(data) {
  const normalized = normalizeModelRequest(data);
  if (normalized.format === 'unknown') return JSON.stringify(data, null, 2);
  return normalized.entries.map(entry => {
    if (entry.kind === 'tool_call') return `工具调用\n${describeToolCall(entry.tool, entry.args)}`;
    if (entry.kind === 'tool_result') return `工具返回${entry.tool ? ' · ' + toolNameLabel(entry.tool) : ''}\n${entry.text}`;
    return `${entry.label}\n${entry.text}`;
  }).join('\n\n') || JSON.stringify(data, null, 2);
}

function normalizeResponseToolCalls(list) {
  if (!Array.isArray(list)) return [];
  const calls = [];
  for (const call of list) {
    if (!call || typeof call !== 'object') continue;
    const fn = call.function && typeof call.function === 'object' ? call.function : call;
    const name = typeof fn.name === 'string' && fn.name ? fn.name : typeof call.name === 'string' && call.name ? call.name : 'tool';
    const args = fn.arguments !== undefined ? fn.arguments : call.arguments !== undefined ? call.arguments : call.input !== undefined ? call.input : '';
    calls.push({ name, arguments: args });
  }
  return calls;
}

function isGatewayResponseSummary(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (Array.isArray(data.choices) || Array.isArray(data.output) || Array.isArray(data.content)) return false;
  if (Array.isArray(data.tool_calls)) return true;
  if (typeof data.content === 'string') {
    if (['id', 'model', 'thinking', 'tool_calls', 'stop_reason', 'usage'].some(key => key in data)) return true;
    const allowed = ['id', 'model', 'content', 'thinking', 'tool_calls', 'stop_reason', 'usage'];
    return Object.keys(data).every(key => allowed.includes(key));
  }
  return false;
}

function normalizeModelResponse(data) {
  if (!data || typeof data !== 'object') return { format: 'unknown', raw: data };
  if (isGatewayResponseSummary(data)) {
    return { format: 'gateway_summary', content: typeof data.content === 'string' ? data.content : '', tool_calls: normalizeResponseToolCalls(data.tool_calls) };
  }
  if (Array.isArray(data.choices) && data.choices.length) {
    const choice = data.choices[0] || {};
    const message = choice.message && typeof choice.message === 'object' ? choice.message : {};
    const content = contentText(message.content ?? choice.text ?? '');
    const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : message.function_call ? [{ function: message.function_call }] : [];
    return { format: 'chat_completions', content, tool_calls: normalizeResponseToolCalls(rawCalls) };
  }
  if (Array.isArray(data.content) || (data.type === 'message' && typeof data.content === 'string')) {
    let content = typeof data.content === 'string' ? data.content : '';
    const calls = [];
    for (const block of Array.isArray(data.content) ? data.content : []) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string') content += block.text;
      else if (block.type === 'tool_use') calls.push({ name: String(block.name || 'tool'), arguments: block.input ?? {} });
    }
    return { format: 'anthropic_messages', content, tool_calls: normalizeResponseToolCalls(calls) };
  }
  if (Array.isArray(data.output) || typeof data.output_text === 'string') {
    let content = '';
    const calls = [];
    if (Array.isArray(data.output)) {
      for (const item of data.output) {
        if (!item || typeof item !== 'object' || item.type === 'reasoning') continue;
        if (item.type === 'message') {
          if (typeof item.content === 'string') content += item.content;
          else if (Array.isArray(item.content)) for (const part of item.content) if (part && typeof part.text === 'string') content += part.text;
        } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
          const args = item.type === 'custom_tool_call' ? { input: item.input ?? '' } : item.arguments;
          calls.push({ name: String(item.name || 'tool'), arguments: args });
        } else if (item.type === 'output_text' && typeof item.text === 'string') content += item.text;
      }
    }
    if (!content && typeof data.output_text === 'string') content = data.output_text;
    return { format: 'openai_responses', content, tool_calls: normalizeResponseToolCalls(calls) };
  }
  return { format: 'unknown', raw: data };
}

function responseFormatLabel(format) {
  return format === 'gateway_summary' ? '模型网关归一化摘要'
    : format === 'chat_completions' ? 'Chat Completions'
    : format === 'anthropic_messages' ? 'Anthropic Messages'
    : format === 'openai_responses' ? 'OpenAI Responses' : '未识别的记录格式';
}

function modelResponseView(data) {
  const normalized = normalizeModelResponse(data);
  if (normalized.format === 'unknown') return { format: 'unknown', label: '未识别的记录格式', content: '', tool_calls: [] };
  return {
    format: normalized.format,
    label: responseFormatLabel(normalized.format),
    content: normalized.content || '',
    tool_calls: normalized.tool_calls.map(call => ({ name: call.name, arguments: toolArgsText(call.arguments) })),
  };
}

function responseText(data) {
  const normalized = normalizeModelResponse(data);
  if (normalized.format === 'unknown') return JSON.stringify(data, null, 2);
  const parts = [];
  if (normalized.content.trim()) parts.push(normalized.content);
  if (normalized.tool_calls.length) {
    const calls = normalized.tool_calls.map(call => describeToolCall(call.name, call.arguments)).join('、');
    parts.push((normalized.content.trim() ? '' : '未输出文字，') + '调用了 ' + calls);
  }
  return parts.join('\n') || '模型未输出文字或工具调用。';
}

function sanitizeRecordForDisplay(value) {
  if (typeof value === 'string') return value === QA_DEFAULT_PASS_REASON ? '（平台默认说明，未展示）' : value;
  if (Array.isArray(value)) return value.map(sanitizeRecordForDisplay);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === 'reason' && typeof item === 'string' && item.trim() === QA_DEFAULT_PASS_REASON) continue;
      out[key] = sanitizeRecordForDisplay(item);
    }
    return out;
  }
  return value;
}

function displayRoleSummary(value) {
  if (typeof value !== 'string') return value;
  return value.trim() === QA_DEFAULT_PASS_REASON ? 'QA 判定通过，未给出说明' : value;
}

function acceptanceVerdictOf(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.verdict && typeof data.verdict === 'object') return data.verdict;
  if (data.submission && typeof data.submission === 'object' && ('pass' in data.submission || 'issues' in data.submission || 'outcome' in data.submission)) return data.submission;
  if ('outcome' in data || 'pass' in data || 'issues' in data || 'gaps' in data) return data;
  return null;
}

function qaVerdictNodes(verdict) {
  const pass = typeof verdict.pass === 'boolean' ? verdict.pass : ['pass', 'pass_with_issues'].includes(String(verdict.outcome));
  const issues = (Array.isArray(verdict.issues) ? verdict.issues : Array.isArray(verdict.gaps) ? verdict.gaps : []).filter(issue => issue !== undefined && issue !== null);
  const rawReason = typeof verdict.reason === 'string' ? verdict.reason.trim() : '';
  const reason = rawReason && rawReason !== QA_DEFAULT_PASS_REASON ? rawReason : '';
  const nodes = [];
  const outcomeLabel = verdict.outcome === 'pass_with_issues' ? '通过（有非阻塞问题）'
    : verdict.outcome === 'return' || verdict.outcome === 'fail' ? '退回修改'
    : verdict.outcome === 'insufficient_evidence' ? '证据不足'
    : verdict.outcome === 'needs_human' ? '需要人工决定'
    : verdict.outcome === 'blocked' ? '阻塞'
    : pass ? '通过' : '未通过';
  nodes.push(element('p', `QA 判定：${outcomeLabel}`, 'say role-run-verdict-line'));
  if (reason) nodes.push(element('p', `说明：${reason}`, 'say'));
  else if (pass) nodes.push(element('p', 'QA 判定通过，未给出说明。', 'say'));
  if (issues.length) {
    nodes.push(element('p', `问题（${issues.length} 项）：`, 'muted'));
    const list = element('ul', '', 'io-issues role-run-findings');
    for (const issue of issues) {
      if (typeof issue === 'string') list.append(element('li', issue));
      else if (issue && typeof issue === 'object') {
        const text = issue.description || issue.summary || issue.reason || issue.message || '未给出具体问题说明';
        const evidence = Array.isArray(issue.evidence) && issue.evidence.length ? '（依据：' + issue.evidence.slice(0, 3).join('、') + '）' : '';
        list.append(element('li', String(text) + evidence));
      } else list.append(element('li', String(issue)));
    }
    nodes.push(list);
  } else if (!pass) {
    nodes.push(element('p', '未给出具体问题。', 'muted'));
  }
  return nodes;
}

function rawRecordFold(data, foldKey = null) {
  const details = element('details', '', 'raw-record step-raw-record');
  if (foldKey) details.dataset.foldKey = foldKey;
  details.open = false;
  details.append(element('summary', '原始记录'));
  details.append(element('pre', jsonPreview(sanitizeRecordForDisplay(data)), 'output'));
  return details;
}

function protocolOutputNodes(item) {
  const data = item.output;
  const isAcceptance = item.tool === 'submit_acceptance' || item.kind === 'acceptance' || item.tool === 'acceptance';
  const nested = data && typeof data === 'object' && data.result && typeof data.result === 'object' ? data.result : null;
  const submission = data && typeof data === 'object' && data.submission && typeof data.submission === 'object' ? data.submission : null;
  const verdict = acceptanceVerdictOf(data) ?? (nested ? acceptanceVerdictOf(nested) : null) ?? (submission ? acceptanceVerdictOf(submission) : null);
  if (isAcceptance || (item.kind === 'role_result' && verdict && !Array.isArray(data?.findings))) {
    if (verdict) return qaVerdictNodes(verdict);
    if (data && typeof data === 'object' && data.submitted) return [element('p', '已提交验收结论。', 'say')];
  }
  const body = data && typeof data === 'object'
    ? (data.result && typeof data.result === 'object' ? data.result : submission ?? data)
    : data;
  const nodes = [];
  const addBodyNodes = value => {
    if (!value || typeof value !== 'object') return;
    const errorValue = value.error;
    const hasError = errorValue !== undefined && errorValue !== null && errorValue !== false && errorValue !== '';
    const errorObj = hasError && typeof errorValue === 'object' && !Array.isArray(errorValue) ? errorValue : null;
    const explicitCode = typeof value.code === 'string' && value.code.trim() ? value.code.trim() : null;
    const explicitMessage = typeof value.message === 'string' && value.message.trim() ? value.message.trim() : null;
    const errorCode = explicitCode || (errorObj && typeof errorObj.code === 'string' && errorObj.code.trim() ? errorObj.code.trim() : null);
    const errorMessage = explicitMessage || (errorObj && typeof errorObj.message === 'string' && errorObj.message.trim() ? errorObj.message.trim() : null);
    const instruction = typeof value.instruction === 'string' && value.instruction.trim() ? value.instruction.trim()
      : typeof value.hint === 'string' && value.hint.trim() ? value.hint.trim() : null;
    if (hasError || explicitCode || explicitMessage) {
      const errorText = hasError
        ? (typeof errorValue === 'string' ? errorValue : errorObj
          ? (typeof errorObj.message === 'string' && errorObj.message.trim() ? errorObj.message.trim()
            : typeof errorObj.code === 'string' && errorObj.code.trim() ? errorObj.code.trim()
            : typeof errorObj.error === 'string' && errorObj.error.trim() ? errorObj.error.trim()
            : jsonPreview(errorObj))
          : String(errorValue))
        : (errorMessage || errorCode);
      if (errorText) nodes.push(element('p', '失败：' + errorText, 'say exec-error-text'));
      if (errorCode && errorCode !== errorText) nodes.push(element('p', '错误码：' + errorCode, 'muted'));
      if (errorMessage && errorMessage !== errorText) nodes.push(element('p', '说明：' + errorMessage, 'say'));
      if (instruction) nodes.push(element('p', '处理建议：' + instruction, 'say'));
    }
    if (typeof value.summary === 'string' && value.summary.trim()) nodes.push(element('p', '摘要：' + displayRoleSummary(value.summary), 'say'));
    if (typeof value.overview === 'string' && value.overview.trim() && value.overview !== value.summary) nodes.push(element('p', '概述：' + displayRoleSummary(value.overview), 'say'));
    if (typeof value.reason === 'string' && value.reason.trim() && value.reason.trim() !== QA_DEFAULT_PASS_REASON && value.reason !== value.summary) nodes.push(element('p', '说明：' + value.reason, 'say'));
    if (typeof value.purpose === 'string' && value.purpose.trim()) nodes.push(element('p', '委派说明：' + value.purpose, 'say'));
    const findings = Array.isArray(value.findings) ? value.findings : Array.isArray(value.issues) ? value.issues : [];
    if (findings.length) {
      nodes.push(element('p', `发现（${findings.length} 项）：`, 'muted'));
      const list = element('ul', '', 'io-issues');
      for (const finding of findings) {
        if (typeof finding === 'string') list.append(element('li', finding));
        else if (finding && typeof finding === 'object') {
          const description = finding.description || finding.summary || finding.reason || finding.message || '未给出具体说明';
          const evidence = Array.isArray(finding.evidence) && finding.evidence.length ? '（依据：' + finding.evidence.slice(0, 3).join('、') + '）' : '';
          list.append(element('li', String(description) + evidence));
        } else list.append(element('li', String(finding)));
      }
      nodes.push(list);
    }
    if (Array.isArray(value.results)) {
      const list = element('ul', '', 'io-issues');
      for (const result of value.results) {
        if (result && typeof result === 'object') {
          let text;
          if (result.error !== undefined && result.error !== null && result.error !== false && result.error !== '') {
            const err = typeof result.error === 'string' ? result.error
              : typeof result.error.message === 'string' ? result.error.message
              : typeof result.error.code === 'string' ? result.error.code : jsonPreview(result.error);
            text = '失败：' + err;
            const code = typeof result.code === 'string' ? result.code : typeof result.error.code === 'string' ? result.error.code : null;
            const message = typeof result.message === 'string' ? result.message : typeof result.error.message === 'string' ? result.error.message : null;
            if (code && code !== err) text += ' · 错误码：' + code;
            if (message && message !== err) text += ' · ' + message;
            if (typeof result.instruction === 'string' && result.instruction.trim()) text += ' · 处理建议：' + result.instruction.trim();
          } else {
            text = [typeof result.summary === 'string' ? result.summary : null, typeof result.result_ref === 'string' ? '结果记录：' + result.result_ref : null].filter(Boolean).join(' · ') || '已完成';
          }
          list.append(element('li', text));
        } else list.append(element('li', String(result)));
      }
      nodes.push(list);
    }
    if (typeof value.result_ref === 'string') nodes.push(element('p', '结果记录：' + value.result_ref, 'muted'));
    if (typeof value.candidate_id === 'string') nodes.push(element('p', '候选：' + value.candidate_id, 'muted'));
    if (typeof value.assignment_id === 'string') nodes.push(element('p', '任务分派：' + value.assignment_id, 'muted'));
    if (typeof value.pushed_branch === 'string') nodes.push(element('p', '已推送分支：' + value.pushed_branch + (typeof value.pushed_sha === 'string' ? ' @ ' + value.pushed_sha.slice(0, 12) : ''), 'muted'));
    if (typeof value.written_pr_number === 'number') nodes.push(element('p', '已创建 PR：#' + value.written_pr_number + (typeof value.written_pr_url === 'string' ? ' · ' + value.written_pr_url : ''), 'muted'));
    if (value.reused === true) nodes.push(element('p', '复用了先前的执行结果。', 'muted'));
    if (Array.isArray(value.artifacts) && value.artifacts.length) nodes.push(element('p', `产物：${value.artifacts.length} 项`, 'muted'));
  };
  if (typeof body === 'string' && body.trim()) nodes.push(element('pre', body, 'output'));
  else addBodyNodes(body);
  if (!nodes.length) {
    if (data && typeof data === 'object' && data.submitted) nodes.push(element('p', '已提交。', 'say'));
    else if (data === null || data === undefined) nodes.push(element('p', '没有返回内容。', 'muted'));
    else nodes.push(element('p', '操作已完成，返回中没有可读摘要；完整返回见原始记录。', 'muted'));
  }
  return nodes;
}

function requestEntryNode(entry) {
  const box = element('div', '', `io-entry io-entry-${entry.kind}`);
  if (entry.kind === 'tool_call') {
    box.append(element('p', '工具调用', 'io-entry-title'));
    box.append(element('p', describeToolCall(entry.tool, entry.args), 'say'));
  } else if (entry.kind === 'tool_result') {
    const title = `工具返回${entry.tool ? ' · ' + toolNameLabel(entry.tool) : ''}${entry.is_error ? '（失败）' : ''}`;
    box.append(element('p', title, 'io-entry-title'));
    box.append(element('pre', entry.text || '（无返回内容）', 'output'));
  } else {
    box.append(element('p', entry.label, 'io-entry-title'));
    box.append(element('pre', entry.text, 'output'));
  }
  return box;
}

function renderFullRequestNodes(fullData) {
  const full = normalizeModelRequest(fullData);
  const nodes = [element('p', `记录格式：${requestFormatLabel(full.format)}`, 'muted')];
  if (full.format === 'unknown') {
    nodes.push(element('p', '未识别的记录格式', 'muted step-io-unknown'), element('pre', jsonPreview(fullData), 'output'));
    return nodes;
  }
  if (!full.entries.length) nodes.push(element('p', '请求中没有可读取的消息条目。', 'muted'));
  for (const entry of full.entries) nodes.push(requestEntryNode(entry));
  return nodes;
}

function fullRequestFoldNode(fullData) {
  const details = element('details', '', 'raw-request-fold');
  details.append(element('summary', '完整请求'));
  const inner = element('div', '', 'raw-request-body');
  inner.append(element('p', '展开后读取完整请求…', 'muted'));
  let loaded = false;
  const load = () => {
    if (loaded) return;
    loaded = true;
    inner.replaceChildren(...renderFullRequestNodes(fullData));
  };
  details.addEventListener('toggle', () => { if (details.open) load(); });
  details.append(inner);
  if (details.open) load();
  return details;
}

function renderRequestSummaryNodes(summary, fullData, options = {}) {
  if (summary.unknown) {
    return [
      element('p', '未识别的记录格式', 'muted step-io-unknown'),
      element('pre', jsonPreview(fullData), 'output'),
    ];
  }
  const nodes = [];
  if (summary.initial) {
    nodes.push(element('p', '首轮完整提示词见本棒输入；需要时可在下方展开完整请求。', 'muted step-io-note'));
  } else if (summary.previousUnavailable) {
    nodes.push(element('p', '上一条请求记录不可读，以下直接列出本次请求条目；需要时可在下方展开完整请求。', 'muted step-io-note'));
    for (const entry of summary.entries) nodes.push(requestEntryNode(entry));
  } else {
    if (summary.inherited) nodes.push(element('p', '沿用前文，完整上下文见本棒输入。', 'muted step-io-note'));
    if (!summary.entries.length) {
      nodes.push(element('p', summary.inherited ? '本步没有新增输入条目。' : '请求中没有可读取的消息条目。', 'muted'));
    }
    for (const entry of summary.entries) nodes.push(requestEntryNode(entry));
  }
  if (fullData !== undefined && options.includeFullRequest !== false) nodes.push(fullRequestFoldNode(fullData));
  return nodes;
}

function renderResponseNodes(data) {
  const normalized = normalizeModelResponse(data);
  if (normalized.format === 'unknown') {
    return [
      element('p', '未识别的记录格式', 'muted step-io-unknown'),
      element('pre', jsonPreview(normalized.raw), 'output'),
    ];
  }
  const nodes = [];
  const text = (normalized.content || '').trim();
  if (text) nodes.push(element('pre', normalized.content, 'output'));
  if (normalized.tool_calls.length) {
    if (!text) nodes.push(element('p', `未输出文字，调用了 ${normalized.tool_calls.map(call => call.name).join('、')}`, 'say'));
    const list = element('ul', '', 'step-io-calls');
    for (const call of normalized.tool_calls) list.append(element('li', describeToolCall(call.name, call.arguments), 'step-io-call'));
    nodes.push(list);
  }
  if (!nodes.length) nodes.push(element('p', '模型未输出文字或工具调用。', 'muted'));
  return nodes;
}

function modelRequestCaption(model, data, ordinal) {
  const base = `模型请求${Number.isSafeInteger(ordinal) ? ` #${ordinal}` : ''}${model ? ` · ${model}` : ''}`;
  if (!data) return base;
  const normalized = normalizeModelResponse(data);
  if (normalized.format === 'unknown') return `${base} · 未识别的记录格式`;
  const text = (normalized.content || '').replace(/\s+/g, ' ').trim();
  if (text) return `${base} · ${clipText(text, 48)}`;
  if (normalized.tool_calls.length) return `${base} · 调用 ${normalized.tool_calls.map(call => call.name).join('、')}`;
  return `${base} · 无输出`;
}

function unwrapSourcePayload(value) {
  if (value && typeof value === 'object' && value.schema_version === 1 && 'data' in value) return value.data;
  return value;
}

function sourcePreview(value) {
  if (value?.data && typeof value.data.content_preview === 'string') return value.data.content_preview;
  if (typeof value?.preview === 'string') return value.preview;
  return null;
}

function unreadableText(reason) {
  if (reason === 'not_captured_or_unavailable') return '这一步没有留下全文记录：原始请求或响应未被捕获。';
  if (reason === 'role_private') return '当前授权看不到这条原始记录。';
  if (reason === 'capture_limit_exceeded') return '原始记录超过捕获上限，只留下了预览，读不到全文。';
  if (reason === 'blob_unavailable') return '原始记录的文件已不可用，读不到全文。';
  if (reason === 'binary_utf8_conversion' || reason === 'sanitized_representation' || reason === 'blob_hash_mismatch') {
    return '原始记录无法按原样展示（' + reason + '）。';
  }
  return '原始记录不完整（' + (reason || '原因未知') + '），读不到全文。';
}

function unreadableBody(result, extra) {
  const nodes = [element('p', result.text, extra ? 'muted ' + extra : 'muted')];
  if (result.preview) nodes.push(element('p', '以下是留下的预览，完整原文已不可读。', 'muted'), element('pre', result.preview, 'output'));
  return nodes;
}

const timelineSourceCaches = new Map();
function createSourceReader(task) {
  const key = String(task?.id ?? '');
  let cache = timelineSourceCaches.get(key);
  if (!cache) {
    cache = new Map();
    timelineSourceCaches.set(key, cache);
    while (timelineSourceCaches.size > 25) {
      const oldest = timelineSourceCaches.keys().next().value;
      if (oldest === key) break;
      timelineSourceCaches.delete(oldest);
    }
  }
  return ref => {
    if (!cache.has(ref)) {
      const pending = api(`/api/tasks/${encodeURIComponent(task.id)}/source?ref=${encodeURIComponent(ref)}`)
        .then(res => {
          const value = res?.source ?? res;
          if (value && typeof value === 'object' && value.complete === false) {
            return { complete: false, text: unreadableText(String(value.missing_reason || '')), preview: sourcePreview(value), raw: value };
          }
          return { complete: true, text: stepSourceText(ref, value), raw: value, data: unwrapSourcePayload(value) };
        });
      cache.set(ref, pending);
      pending.catch(() => { if (cache.get(ref) === pending) cache.delete(ref); });
    }
    return cache.get(ref);
  };
}

function stepSourceText(ref, value) {
  // Task-history sources arrive as a snapshot envelope; model request bodies may arrive raw.
  let data = value;
  if (data && typeof data === 'object' && data.schema_version === 1 && 'data' in data) data = data.data;
  if (typeof ref === 'string' && ref.startsWith('model_requests:')) return ref.endsWith(':request') ? requestPromptText(data) : responseText(data);
  const payload = data && typeof data === 'object' && data.data && typeof data.data === 'object' ? data.data : data;
  if (payload && typeof payload.text === 'string' && payload.text) return payload.text;
  if (payload && typeof payload.content === 'string' && payload.content) return payload.content;
  if (payload && typeof payload.output === 'string' && payload.output) return payload.output;
  if (payload && payload.observation && payload.observation.data && typeof payload.observation.data.content === 'string') return payload.observation.data.content;
  if (payload && payload.result !== undefined && payload.result !== null) {
    const text = toolOutputText(payload.result);
    if (text) return text;
  }
  if (payload && payload.arguments !== undefined && payload.arguments !== null) {
    return typeof payload.arguments === 'string' ? payload.arguments : JSON.stringify(payload.arguments, null, 2);
  }
  return JSON.stringify(data, null, 2);
}

function jsonPreview(value) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function summarizeHistoryStep(item, index) {
  const modelRequest = item.kind === 'model' && !!item.input_source;
  const protocolTool = item.kind === 'tool' && !!item.tool && PROTOCOL_TOOL_NAMES.has(String(item.tool));
  const protocolResult = ['role_result', 'nomination', 'acceptance'].includes(item.kind);
  const label = modelRequest
    ? (item.model ? `模型请求 · ${item.model}` : '模型请求')
    : stepToolLabels[item.tool] || (item.kind === 'model' ? '模型消息' : item.tool || '执行步骤');
  const args = item.arguments && typeof item.arguments === 'object' ? item.arguments : null;
  let argHint = '';
  if (args) {
    if (typeof args.role === 'string') argHint = `${args.role}${args.purpose ? ' · ' + clipText(args.purpose, 48) : ''}`;
    else if (Array.isArray(args.assignments)) argHint = args.assignments.map(a => a?.role).filter(Boolean).join(' + ');
    else if (typeof args.path === 'string') argHint = args.path;
    else if (typeof args.command === 'string') argHint = clipText(args.command, 60);
    else if (typeof args.ref === 'string') argHint = args.ref;
    else if (typeof args.result_ref === 'string') argHint = args.result_ref;
  } else if (item.kind === 'model' && typeof item.output === 'string') {
    argHint = clipText(item.output.replace(/\s+/g, ' ').trim(), 60);
  }
  const caption = argHint ? `${label}：${argHint}` : label;
  const timeText = item.created_at ? timestamp(item.created_at).slice(11, 19) : '';
  const tone = item.status === 'error' ? 'danger' : item.status === 'returned' ? 'warning' : item.status === 'running' ? 'info' : item.status === 'unknown' ? '' : 'success';
  const statusText = item.status === 'error' ? '异常' : item.status === 'returned' ? '发现问题' : item.status === 'running' ? '执行中' : item.status === 'unknown' ? '状态未知' : '完成';
  const badgeNode = badge(statusText, tone);

  const bodyNodes = [];
  let io = null;
  let rawData;
  let roleResultKind = null;
  let outputSource = null;
  if (modelRequest) {
    // The request is read on demand: its input is compared with the previous request of the same run so only the
    // newly added entries are shown, while the complete request stays available in its own fold.
    outputSource = item.output_source || null;
    io = { input: { nodes: [] }, output: { nodes: [] } };
  } else if (item.kind === 'model' && !item.body_omitted) {
    io = {
      input: { nodes: [], missing: true },
      output: {
        nodes: typeof item.output === 'string' ? [element('pre', item.output, 'output')] : [],
        source: item.output_source || null,
        truncated: !!item.output_truncated,
      },
    };
  } else if (protocolTool && !(item.oversize || item.input_omitted || item.output_omitted) && !item.body_omitted) {
    const inputNodes = [];
    const argVerdict = (item.tool === 'submit_acceptance' || item.tool === 'acceptance') && args ? acceptanceVerdictOf(args) : null;
    if (argVerdict) inputNodes.push(...qaVerdictNodes(argVerdict));
    else if (args && Object.keys(args).length) inputNodes.push(element('pre', JSON.stringify(args, null, 2), 'output'));
    else inputNodes.push(element('p', '没有调用参数。', 'muted'));
    io = {
      input: { nodes: inputNodes, source: item.input_source || null },
      output: { nodes: protocolOutputNodes(item), source: item.output_source || null },
    };
    if (!['submit_acceptance', 'acceptance', 'submit_role_result'].includes(String(item.tool || '')) && (item.arguments !== undefined || item.output !== undefined)) {
      bodyNodes.push(rawRecordFold({ arguments: item.arguments ?? null, result: item.output ?? null }));
    }
  } else if (item.kind === 'tool' && (item.oversize || item.input_omitted || item.output_omitted)) {
    // #1207: a tool row whose own body was over the detail limit keeps a source for each side instead of a bare
    // 「没有记录」 or an empty call.
    const inlineOutput = item.output !== null && item.output !== undefined && !item.output_omitted;
    const inlineArgs = args && Object.keys(args).length;
    io = {
      input: {
        nodes: inlineArgs ? [element('pre', JSON.stringify(args, null, 2), 'output')] : [],
        source: item.input_source || null,
        omitted: !!item.input_source && !inlineArgs,
      },
      output: {
        nodes: inlineOutput ? [element('pre', jsonPreview(item.output), 'output')] : [],
        source: item.output_source || null,
        omitted: !!item.output_source && !inlineOutput,
      },
    };
  } else if (protocolResult) {
    io = { output: { nodes: protocolOutputNodes(item) } };
    rawData = item.output;
    roleResultKind = item.kind;
  } else if (item.kind === 'tool' && !item.body_omitted) {
    io = {
      input: args && Object.keys(args).length
        ? { nodes: [element('pre', JSON.stringify(args, null, 2), 'output')], source: item.input_source || null }
        : { nodes: [], missing: true },
      output: item.output !== null && item.output !== undefined
        ? { nodes: [element('pre', jsonPreview(item.output), 'output')], source: item.output_source || null, truncated: !!item.output_truncated }
        : { nodes: [], source: item.output_source || null },
    };
  } else {
    if (args && Object.keys(args).length) {
      bodyNodes.push(element('p', '调用参数', 'muted'), element('pre', JSON.stringify(args, null, 2), 'output'));
    }
    if (item.output !== null && item.output !== undefined) {
      bodyNodes.push(element('p', '返回结果', 'muted'), element('pre', jsonPreview(item.output), 'output'));
    }
  }
  return {
    key: item.id,
    index,
    caption,
    timeText,
    badgeNode,
    bodyNodes,
    io,
    defaultOpen: false,
    sourceRef: item.source_ref || null,
    at: item.created_at || null,
    bodyOmitted: !!item.body_omitted,
    modelRequest,
    modelName: item.model || null,
    inputSource: modelRequest ? item.input_source : null,
    outputSource: modelRequest ? outputSource : null,
    rawData,
    roleResultKind,
    protocolTool: item.tool || null,
    sourceStamp: JSON.stringify([item.kind, item.tool || null, item.status || null, item.arguments ?? null, item.output ?? null,
      item.output_truncated ? 1 : 0, item.input_omitted ? 1 : 0, item.output_omitted ? 1 : 0, item.body_omitted ? 1 : 0]),
  };
}

function createInnerStepFold(task, spec, foldState, sourceContext) {
  const details = element('details', '', 'step-fold step');
  details.dataset.stepKey = spec.key;
  const isOpen = foldState.inner.has(spec.key) ? foldState.inner.get(spec.key) : spec.defaultOpen;
  details.open = !!isOpen;
  const readSource = sourceContext?.readSource || createSourceReader(task);

  const summary = element('summary', '', 'step-fold-summary');
  const left = element('span', '', 'step-fold-title');
  left.append(element('span', `${spec.index}.`, 'step-fold-num'), element('span', spec.caption, 'step-fold-caption'));
  const right = element('span', '', 'step-fold-meta');
  if (spec.badgeNode) right.append(spec.badgeNode);
  if (spec.timeText) right.append(element('time', spec.timeText));
  summary.append(left, right);

  const body = element('div', '', 'step-fold-body');
  const lazy = [];
  if (spec.io) {
    const ioBox = element('div', '', 'step-io');
    for (const [title, section] of [['这一步的输入', spec.io.input], ['这一步的输出', spec.io.output]]) {
      if (!section) continue;
      const block = element('section', '', 'step-io-block');
      block.append(element('h4', title, 'step-io-title'));
      const slot = element('div', '', 'step-io-body');
      if (section.missing) slot.append(element('p', '这一步没有留下输入记录。', 'muted step-io-missing'));
      else if (section.nodes.length) slot.append(...section.nodes);
      if (typeof section.loader === 'function') {
        if (!slot.childElementCount) slot.append(element('p', '展开后读取本步记录…', 'muted step-io-note'));
        lazy.push({ section, slot });
      } else if (section.source && (section.omitted || section.truncated)) {
        slot.append(element('p', section.truncated ? '预览已截断，展开后读取留下的全文。' : '展开后按当前授权读取全文…', 'muted step-io-note'));
        lazy.push({ section, slot });
      } else if (!slot.childElementCount) {
        slot.append(element('p', '没有记录。', 'muted'));
      }
      block.append(slot);
      ioBox.append(block);
    }
    body.append(ioBox);
  }
  if (spec.bodyNodes.length) body.append(...spec.bodyNodes);
  if (!spec.io && !spec.bodyNodes.length) {
    if (spec.bodyOmitted && spec.sourceRef) body.append(element('p', '展开后按当前授权读取原始记录…', 'muted'));
    else body.append(element('p', '该步骤无额外正文输出。', 'muted'));
  }

  let loadedSource = false;
  const activate = () => {
    for (const { section, slot } of lazy) {
      if (section.loaded) continue;
      section.loaded = true;
      if (typeof section.loader === 'function') {
        Promise.resolve().then(() => section.loader(details)).then(nodes => {
          slot.replaceChildren(...(Array.isArray(nodes) ? nodes : [nodes]));
        }).catch(err => { slot.replaceChildren(element('p', '无法读取本步记录：' + readErrorText(err), 'muted')); });
        continue;
      }
      readSource(section.source)
        .then(result => {
          if (!result.complete) { slot.replaceChildren(...unreadableBody(result, 'step-io-missing')); return; }
          slot.replaceChildren(element('p', '以上是留下的全文。', 'muted step-io-note'), element('pre', result.text, 'output'));
        })
        .catch(err => { slot.replaceChildren(element('p', '无法读取全文：' + readErrorText(err), 'muted')); });
    }
    if (spec.bodyOmitted && spec.sourceRef && !spec.io && !loadedSource) {
      loadedSource = true;
      readSource(spec.sourceRef)
        .then(result => {
          body.replaceChildren(...(result.complete ? [element('pre', result.text, 'output')] : unreadableBody(result)));
        })
        .catch(err => { body.replaceChildren(element('p', '无法读取步骤原始正文：' + readErrorText(err), 'muted')); });
    }
  };
  details._activate = activate;
  details.addEventListener('toggle', () => {
    foldState.inner.set(spec.key, details.open);
    if (details.open) activate();
  });

  details.append(summary, body);
  if (details.open) activate();
  return details;
}

function roleVerdictTone(stateName) {
  if (stateName === 'running') return 'info';
  if (stateName === 'completed' || stateName === 'delegated') return 'success';
  if (stateName === 'returned' || stateName === 'paused') return 'warning';
  if (stateName === 'failed') return 'danger';
  return '';
}

function bindModelRequestLoaders(spec, readSource) {
  if (!spec.modelRequest) return;
  spec.io.input = {
    nodes: [],
    loader: async () => {
      const result = await readSource(spec.inputSource);
      if (!result.complete) return unreadableBody(result, 'step-io-missing');
      let previous = null;
      let previousUnavailable = false;
      if (spec.previousInputSource) {
        const prev = await readSource(spec.previousInputSource).catch(() => null);
        if (prev?.complete) previous = prev.data;
        else previousUnavailable = true;
      }
      return renderRequestSummaryNodes(summarizeModelRequest(result.data, previous, { previousUnavailable }), result.data);
    },
  };
  spec.io.output = {
    nodes: [],
    loader: async details => {
      if (!spec.outputSource) return [element('p', '这一步没有留下输出记录。', 'muted step-io-missing')];
      const result = await readSource(spec.outputSource);
      if (!result.complete) return unreadableBody(result, 'step-io-missing');
      const caption = modelRequestCaption(spec.modelName, result.data, spec.requestOrdinal);
      spec.caption = caption;
      spec.captionCache?.set(spec.key, caption);
      const captionNode = details.querySelector?.('.step-fold-caption');
      if (captionNode) captionNode.textContent = caption;
      return renderResponseNodes(result.data);
    },
  };
}

function buildRoleRunInputBox(task, block, stepSpecs, readSource, promptState = {}, promptSource = null) {
  const inputBox = element('section', '', 'role-run-io-block role-run-input');
  inputBox.append(element('h4', '本棒输入', 'role-run-io-title'));
  const input = block.run_input && typeof block.run_input === 'object' ? block.run_input : {};
  let inputFields = 0;
  const addInput = node => { inputBox.append(node); inputFields++; };
  const purpose = input.purpose || block.purpose || null;
  if (input.dispatched_by) addInput(element('p', '委派方：' + input.dispatched_by, 'muted role-run-source'));
  if (purpose) addInput(element('p', '委派说明：' + purpose, 'muted role-run-purpose'));
  const wakeReason = input.wake_reason || block.wake_reason || null;
  if (wakeReason) addInput(element('p', '唤醒原因：' + wakeReason, 'role-run-wake'));
  if (input.goal) addInput(element('p', '任务目标：' + input.goal, 'role-run-goal'));
  if (Array.isArray(input.criteria) && input.criteria.length) addInput(element('p', '验收标准：' + input.criteria.join('；'), 'muted'));
  if (Array.isArray(input.refs) && input.refs.length) addInput(element('p', '参考记录：' + input.refs.join('、'), 'muted'));
  if (input.candidate && input.candidate.id) {
    let text = '候选：' + input.candidate.id;
    if (input.candidate.revision !== null && input.candidate.revision !== undefined) text += ` · 修订 ${input.candidate.revision}`;
    const artifacts = Array.isArray(input.candidate.artifacts) ? input.candidate.artifacts : [];
    const kinds = [...new Set(artifacts.map(a => a?.kind).filter(Boolean))];
    if (kinds.length) text += ` · 产物：${kinds.join('、')}`;
    addInput(element('p', text, 'role-run-candidate'));
  }
  if (Array.isArray(input.checklist) && input.checklist.length) {
    addInput(element('p', '检查清单：', 'muted'));
    const list = element('ol', '', 'role-run-checklist');
    for (const item of input.checklist) list.append(element('li', String(item).replace(/^\s*\d+\.\s*/, '')));
    addInput(list);
  }
  const firstRequest = stepSpecs.find(spec => spec.modelRequest && spec.inputSource);
  const promptRef = promptSource || firstRequest?.inputSource || null;
  if (promptRef) {
    const fold = element('details', '', 'raw-record role-run-prompt-fold');
    fold.open = !!promptState.open;
    fold.append(element('summary', '完整提示词'));
    const slot = element('div', '', 'role-run-prompt-body');
    slot.append(element('p', '展开后读取完整提示词…', 'muted'));
    let loaded = false;
    const loadPrompt = () => {
      if (loaded) return;
      loaded = true;
      readSource(promptRef).then(result => {
        if (!result.complete) { slot.replaceChildren(...unreadableBody(result, 'step-io-missing')); return; }
        slot.replaceChildren(...renderFullRequestNodes(result.data));
      }).catch(err => { slot.replaceChildren(element('p', '无法读取完整提示词：' + readErrorText(err), 'muted')); });
    };
    fold.addEventListener('toggle', () => {
      promptState.open = fold.open;
      if (fold.open) loadPrompt();
    });
    fold.append(slot);
    if (fold.open) loadPrompt();
    addInput(fold);
  }
  if (!inputFields) addInput(element('p', '未记录本棒输入说明。', 'muted'));
  return inputBox;
}

function buildRoleRunOutputBox(block, stepSpecs) {
  const outputBox = element('section', '', 'role-run-io-block role-run-output');
  outputBox.append(element('h4', '本棒输出', 'role-run-io-title'));
  const output = block.run_output && typeof block.run_output === 'object' ? block.run_output : {};
  let outputFields = 0;
  const addOutput = node => { outputBox.append(node); outputFields++; };
  const verdict = output.verdict && typeof output.verdict === 'object' ? output.verdict : null;
  if (verdict) {
    for (const node of qaVerdictNodes(verdict)) addOutput(node);
  } else {
    const summary = displayRoleSummary(output.summary ?? block.summary);
    if (summary) {
      const line = element('p', '', 'role-run-verdict-line');
      line.append(element('strong', '本棒结论：'), element('span', summary));
      addOutput(line);
    }
    const findings = Array.isArray(output.findings) ? output.findings : (Array.isArray(block.findings) ? block.findings : []);
    if (findings.length) {
      addOutput(element('p', `发现（${findings.length} 项）：`, 'muted'));
      const list = element('ul', '', 'role-run-findings');
      for (const finding of findings) {
        const text = typeof finding === 'string' ? finding : (finding?.description || JSON.stringify(finding));
        list.append(element('li', text));
      }
      addOutput(list);
    }
  }
  if (output.candidate && output.candidate.id) {
    let text = '候选：' + output.candidate.id;
    if (output.candidate.revision !== null && output.candidate.revision !== undefined) text += ` · 修订 ${output.candidate.revision}`;
    addOutput(element('p', text, 'role-run-candidate'));
  }
  if (Array.isArray(output.handoffs) && output.handoffs.length) {
    addOutput(element('p', '已委派：', 'muted'));
    const list = element('ul', '', 'role-run-handoffs');
    for (const handoff of output.handoffs) list.append(element('li', `${handoff.role || '角色'}：${handoff.purpose || '未记录说明'}`));
    addOutput(list);
  }
  if (output.nominated) addOutput(element('p', '已提名候选进入 QA 验收。', 'muted'));
  const rawOutputs = stepSpecs.filter(spec => spec.roleResultKind && spec.rawData !== undefined && spec.rawData !== null);
  if (rawOutputs.length) addOutput(rawRecordFold(rawOutputs.at(-1).rawData));
  else if (block.raw_record !== undefined && block.raw_record !== null) addOutput(rawRecordFold(block.raw_record));
  if (!outputFields) addOutput(element('p', '未记录本棒输出。', 'muted'));
  return outputBox;
}

function buildRoleRunIoNodes(task, block, stepSpecs, readSource, promptState = {}, promptSource = null, middleNode = null) {
  const wrapper = element('div', '', 'role-run-io');
  const inputBox = buildRoleRunInputBox(task, block, stepSpecs, readSource, promptState, promptSource || block.prompt_source || null);
  const outputBox = buildRoleRunOutputBox(block, stepSpecs);
  wrapper.append(inputBox, ...(middleNode ? [middleNode] : []), outputBox);
  wrapper._inputBox = inputBox;
  wrapper._outputBox = outputBox;
  return wrapper;
}

function buildRoleRunSummaryNode(block, modelMeta, totalSteps, durText) {
  const summary = element('summary', '', 'role-run-summary');
  const left = element('div', '', 'role-run-title-row');
  const nameNode = element('strong', `${block.index_label}. ${block.name}`, 'role-run-name');
  const badgeNode = badge(block.verdict_badge, roleVerdictTone(block.state));
  const briefNode = element('span', block.summary ? displayRoleSummary(block.summary) : '', 'role-run-brief');
  briefNode.hidden = !block.summary;
  left.append(nameNode, badgeNode, briefNode);
  const right = element('div', '', 'role-run-meta');
  const modelNode = element('span', modelMeta || '', 'role-run-model');
  modelNode.hidden = !modelMeta;
  const countNode = element('span', `${totalSteps} 步`, 'role-run-count');
  const durationNode = element('span', durText || '', 'role-run-duration');
  durationNode.hidden = !durText;
  right.append(modelNode, countNode, durationNode);
  summary.append(left, right);
  return { summary, nameNode, badgeNode, briefNode, modelNode, countNode, durationNode };
}

function updateRoleRunSummary(outer, block, modelMeta, totalSteps, durText) {
  let parts = outer._summaryParts;
  if (!parts) {
    parts = buildRoleRunSummaryNode(block, modelMeta, totalSteps, durText);
    const oldSummary = outer.querySelector?.('summary');
    if (oldSummary) oldSummary.replaceWith(parts.summary); else outer.replaceChildren(parts.summary, outer._body);
    outer._summaryParts = parts;
    return;
  }
  const nameText = `${block.index_label}. ${block.name}`;
  if (parts.nameNode.textContent !== nameText) parts.nameNode.textContent = nameText;
  if (parts.badgeNode.textContent !== block.verdict_badge) parts.badgeNode.textContent = block.verdict_badge;
  const tone = roleVerdictTone(block.state);
  const badgeClass = 'status' + (tone ? ' status-' + tone : '');
  if (parts.badgeNode.className !== badgeClass) parts.badgeNode.className = badgeClass;
  const brief = block.summary ? displayRoleSummary(block.summary) : '';
  if (parts.briefNode.textContent !== brief) parts.briefNode.textContent = brief;
  parts.briefNode.hidden = !brief;
  const model = modelMeta || '';
  if (parts.modelNode.textContent !== model) parts.modelNode.textContent = model;
  parts.modelNode.hidden = !model;
  const count = `${totalSteps} 步`;
  if (parts.countNode.textContent !== count) parts.countNode.textContent = count;
  const duration = durText || '';
  if (parts.durationNode.textContent !== duration) parts.durationNode.textContent = duration;
  parts.durationNode.hidden = !duration;
}

function insertBeforeNode(parent, node, anchor) {
  if (typeof parent.insertBefore === 'function') { parent.insertBefore(node, anchor || null); return; }
  // Fallback for the lightweight DOM stand-in used by static unit tests.
  if (node.parentElement) node.remove();
  if (anchor) {
    const index = parent.children.indexOf(anchor);
    parent.children.splice(index, 0, node);
    node.parentElement = parent;
  } else {
    parent.append(node);
  }
}

function syncChildrenInOrder(parent, desired) {
  for (const child of [...parent.children]) if (!desired.includes(child)) child.remove();
  for (let index = 0; index < desired.length; index++) {
    const node = desired[index];
    if (parent.children[index] === node) continue;
    if (node.parentElement && typeof parent.insertBefore !== 'function') node.remove();
    insertBeforeNode(parent, node, parent.children[index] || null);
  }
}

const runStepsCaches = new Map();
function runStepsCacheFor(task) {
  const key = String(task?.id ?? '');
  let cache = runStepsCaches.get(key);
  if (!cache) {
    cache = new Map();
    runStepsCaches.set(key, cache);
    while (runStepsCaches.size > 25) {
      const oldest = runStepsCaches.keys().next().value;
      if (oldest === key) break;
      runStepsCaches.delete(oldest);
    }
  }
  return cache;
}

function fetchRunSteps(task, runId, cache) {
  const existing = cache.get(runId);
  if (existing) return existing;
  const pending = api(`/api/tasks/${encodeURIComponent(task.id)}/runs/${encodeURIComponent(runId)}/steps`).then(value => {
    cache.set(runId, value || {});
    return value || {};
  });
  cache.set(runId, pending);
  pending.catch(() => { if (cache.get(runId) === pending) cache.delete(runId); });
  return pending;
}

const STEERING_PHASE_LABELS = {
  submitted: '已提交',
  delivered: '已投递',
  absorbed: '已吸收',
  unacknowledged: '未在安全回合内确认',
};

function steeringEntriesForRun(block, runLogs, backendSteering = []) {
  const map = new Map();
  const ensure = key => {
    let item = map.get(key);
    if (!item) {
      item = { key, guidance_id: null, instruction: '', actor: '', source: '', summary: '', phases: [], attempts: 0 };
      map.set(key, item);
    }
    return item;
  };
  const addPhase = (item, phase, extra = {}) => {
    if (!phase) return;
    const role = extra.role || null;
    const attempt = extra.attempt ?? null;
    if (item.phases.some(entry => entry.phase === phase && (entry.role || null) === role && (entry.attempt ?? null) === attempt)) return;
    item.phases.push({ phase, role, attempt, at: extra.at || null, summary: extra.summary || null });
  };
  for (const raw of Array.isArray(backendSteering) ? backendSteering : []) {
    if (!raw || typeof raw !== 'object') continue;
    const key = String(raw.guidance_id || (raw.instruction || '') + '|' + (raw.actor || ''));
    const item = ensure(key);
    item.guidance_id = raw.guidance_id || item.guidance_id;
    if (raw.instruction) item.instruction = String(raw.instruction);
    if (raw.actor) item.actor = String(raw.actor);
    if (raw.source) item.source = String(raw.source);
    if (raw.summary) item.summary = String(raw.summary);
    if (raw.attempt) item.attempts = Math.max(item.attempts, Number(raw.attempt) || 0);
    if (Array.isArray(raw.phases) && raw.phases.length) {
      for (const phase of raw.phases) addPhase(item, phase.phase, phase);
    } else if (raw.status) {
      addPhase(item, raw.status, { role: raw.role, attempt: raw.attempt, at: raw.at, summary: raw.summary });
    }
  }
  for (const log of runLogs) {
    let value; try { value = JSON.parse(log.content); } catch { continue; }
    if (value?.type !== 'steering') continue;
    const key = String(value.guidance_id || (value.instruction || '') + '|' + (value.actor || ''));
    const item = ensure(key);
    item.guidance_id = value.guidance_id || item.guidance_id;
    if (value.instruction) item.instruction = String(value.instruction);
    if (value.actor) item.actor = String(value.actor);
    if (value.source) item.source = String(value.source);
    if (value.summary) item.summary = String(value.summary);
    if (value.attempt) item.attempts = Math.max(item.attempts, Number(value.attempt) || 0);
    addPhase(item, value.phase || 'submitted', {
      role: value.role || null, attempt: value.attempt ?? null, at: log.created_at || null, summary: value.summary || null,
    });
  }
  const phaseRank = { submitted: 0, delivered: 1, absorbed: 2, unacknowledged: 3 };
  for (const item of map.values()) {
    item.phases.sort((a, b) => {
      const ta = Date.parse(a.at || ''), tb = Date.parse(b.at || '');
      if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return ta - tb;
      return (phaseRank[a.phase] ?? 9) - (phaseRank[b.phase] ?? 9);
    });
    const delivery = item.phases.find(phase => ['delivered', 'absorbed', 'unacknowledged'].includes(phase.phase));
    item.at = delivery?.at || item.phases[0]?.at || null;
  }
  return [...map.values()];
}

function steeringEntryNode(item) {
  const article = element('article', '', 'exec-entry exec-user exec-steering');
  const head = element('div', '', 'exec-entry-head');
  head.append(element('span', '用户消息 · 运行中指导', 'exec-entry-kind'));
  const labels = [...new Set(item.phases.map(phase => STEERING_PHASE_LABELS[phase.phase] || phase.phase).filter(Boolean))];
  if (labels.length) head.append(element('span', '状态：' + labels.join(' → '), 'exec-steering-status'));
  article.append(head);
  if (item.instruction) article.append(element('p', item.instruction, 'say exec-text'));
  if (item.actor || item.source) {
    article.append(element('p', `操作者：${steeringActorLabel(item.actor)} · 来源：${steeringSourceLabel(item.source)}`, 'muted'));
  }
  for (const phase of item.phases) {
    if (phase.phase === 'delivered') {
      const attempt = phase.attempt ? ` · 第 ${phase.attempt} 次投递` : '';
      article.append(element('p', `已投递${phase.role ? ' · ' + phase.role : ''}${attempt}`, 'muted exec-steering-phase'));
    } else if (phase.phase === 'absorbed') {
      article.append(element('p', `已吸收${phase.role ? ' · ' + phase.role : ''}`, 'muted exec-steering-phase'));
      if (phase.summary) article.append(element('p', '调整摘要：' + phase.summary, 'say'));
    } else if (phase.phase === 'unacknowledged') {
      article.append(element('p', `未在安全回合内确认${phase.attempts ? '（共 ' + phase.attempts + ' 次）' : ''}`, 'muted exec-steering-phase'));
    }
  }
  if (item.summary && !item.phases.some(phase => phase.summary === item.summary)) {
    article.append(element('p', '调整摘要：' + item.summary, 'say'));
  }
  return article;
}

function toolOutputText(output) {
  if (output === undefined || output === null) return '';
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    const text = output.map(part => typeof part === 'string' ? part
      : part && typeof part === 'object' ? (typeof part.text === 'string' ? part.text : typeof part.content === 'string' ? part.content : '') : '').filter(Boolean).join('\n');
    return text || jsonPreview(output);
  }
  if (typeof output === 'object') {
    if (typeof output.content === 'string') return output.content;
    if (Array.isArray(output.content)) {
      const text = toolOutputText(output.content);
      if (text && text !== jsonPreview(output.content)) return text;
    }
    if (typeof output.output === 'string') return output.output;
    if (typeof output.text === 'string') return output.text;
    if (typeof output.error === 'string') return output.error;
    if (output.error && typeof output.error === 'object') {
      const message = typeof output.error.message === 'string' ? output.error.message : typeof output.error.code === 'string' ? output.error.code : null;
      if (message) return message;
    }
    return jsonPreview(output);
  }
  return String(output);
}

function buildResultNodes({ text, status, source, readSource, omitted = false, truncated = false, bodyOmitted = false, foldKey = null }) {
  const value = typeof text === 'string' ? text : '';
  if (!value && source) {
    const details = element('details', '', 'exec-result-fold');
    if (foldKey) details.dataset.foldKey = foldKey + ':result';
    details.open = status === 'error';
    details.append(element('summary', status === 'error' ? '查看失败结果全文' : '查看结果全文'));
    const slot = element('div', '', 'exec-result-body');
    slot.append(element('p', '展开后读取完整结果…', 'muted'));
    let loaded = false;
    const load = () => {
      if (loaded) return;
      loaded = true;
      readSource(source).then(result => {
        if (!result.complete) { slot.replaceChildren(...unreadableBody(result, 'step-io-missing')); return; }
        slot.replaceChildren(element('pre', result.text, 'output'));
      }).catch(err => { slot.replaceChildren(element('p', '无法读取结果全文：' + readErrorText(err), 'muted')); });
    };
    details._activate = load;
    details.addEventListener('toggle', () => { if (details.open) load(); });
    details.append(slot);
    if (details.open) load();
    return [details];
  }
  if (!value && bodyOmitted) return [element('p', '当前授权看不到这条原始记录。', 'muted exec-permission')];
  if (!value && omitted) return [element('p', '结果正文未随步骤下发，且没有可读取的原文记录。', 'muted exec-empty-result')];
  if (!value) return [element('p', '没有返回内容。', 'muted exec-empty-result')];
  const long = value.length > 600 || value.split('\n').length > 8;
  if (long || truncated) {
    const details = element('details', '', 'exec-result-fold');
    if (foldKey) details.dataset.foldKey = foldKey + ':result';
    details.open = status === 'error';
    details.append(element('summary', `查看结果全文（${value.length} 字符）`));
    details.append(element('pre', value, 'output'));
    return [details];
  }
  return [element('pre', value, 'output exec-result')];
}

function buildModelEntryNode({ text, truncated, source, readSource, status, modelName, bodyOmitted = false, foldKey = null }) {
  const article = element('article', '', 'exec-entry exec-model' + (status === 'error' ? ' exec-error' : ''));
  const value = typeof text === 'string' ? text : '';
  if (bodyOmitted && !value.trim() && !source) {
    article.append(element('p', '当前授权看不到这条原始记录。', 'muted exec-permission'));
    return article;
  }
  if (!value.trim()) {
    const hint = status === 'error' ? '本回合模型调用失败，未输出可见文字。' : '本回合未输出可见文字。';
    article.classList.add('exec-model-empty');
    article.append(element('p', hint, 'muted exec-empty-text'));
    return article;
  }
  const head = element('div', '', 'exec-entry-head');
  head.append(element('span', '模型可见文字', 'exec-entry-kind'));
  if (modelName) head.append(element('span', modelName, 'exec-entry-meta'));
  if (status === 'error') head.append(badge('失败', 'danger'));
  article.append(head);
  article.append(element('div', value, 'say exec-text'));
  if (truncated) article.append(element('p', '预览已截断，可展开查看完整文字。', 'muted exec-note'));
  if (source) {
    const details = element('details', '', 'exec-full-fold');
    if (foldKey) details.dataset.foldKey = foldKey + ':full';
    details.open = false;
    details.append(element('summary', source.startsWith('model_requests:') ? '查看完整输出' : '查看完整文字'));
    const slot = element('div', '', 'exec-full-body');
    slot.append(element('p', '展开后读取全文…', 'muted'));
    let loaded = false;
    const load = () => {
      if (loaded) return;
      loaded = true;
      readSource(source).then(result => {
        if (!result.complete) { slot.replaceChildren(...unreadableBody(result, 'step-io-missing')); return; }
        slot.replaceChildren(...(source.startsWith('model_requests:') ? renderResponseNodes(result.data) : [element('pre', result.text, 'output')]));
      }).catch(err => { slot.replaceChildren(element('p', '无法读取完整文字：' + readErrorText(err), 'muted')); });
    };
    details._activate = load;
    details.addEventListener('toggle', () => { if (details.open) load(); });
    details.append(slot);
    if (details.open) load();
    article.append(details);
  }
  return article;
}

function buildToolEntryNode({ name, args, hint, resultText, status, source, readSource, resultNodes = null, omitted = false,
  bodyOmitted = false, argsSource = null, argsOmitted = false, argsPermissionDenied = false, foldKey = null, rawRecord = null }) {
  const article = element('article', '', 'exec-entry exec-tool' + (status === 'error' ? ' exec-error' : ''));
  const call = element('div', '', 'exec-tool-call');
  call.append(element('span', '工具调用', 'exec-entry-kind'));
  const action = name ? toolNameLabel(name) : '工具';
  call.append(element('span', action, 'exec-tool-name'));
  const argsValue = args === undefined || args === null ? null : parseToolArguments(args);
  const argText = hint !== undefined ? hint : (argsValue && typeof argsValue === 'object' && !Array.isArray(argsValue)
    ? toolArgsHint(argsValue) : (typeof argsValue === 'string' ? clipText(argsValue, 100) : ''));
  if (argText) call.append(element('span', argText, 'exec-tool-args'));
  else if (argsPermissionDenied) call.append(element('span', '调用参数：当前授权看不到这条原始记录。', 'muted exec-permission'));
  if (status === 'error') call.append(badge('失败', 'danger'));
  article.append(call);
  if (argsSource && argsOmitted && !argText && !argsPermissionDenied) {
    const details = element('details', '', 'exec-result-fold exec-args-fold');
    if (foldKey) details.dataset.foldKey = foldKey + ':args';
    details.open = false;
    details.append(element('summary', '查看完整调用参数'));
    const slot = element('div', '', 'exec-result-body');
    slot.append(element('p', '展开后读取完整参数…', 'muted'));
    let loaded = false;
    const load = () => {
      if (loaded) return;
      loaded = true;
      readSource(argsSource).then(result => {
        if (!result.complete) { slot.replaceChildren(...unreadableBody(result, 'step-io-missing')); return; }
        slot.replaceChildren(element('pre', result.text, 'output'));
      }).catch(err => { slot.replaceChildren(element('p', '无法读取完整参数：' + readErrorText(err), 'muted')); });
    };
    details._activate = load;
    details.addEventListener('toggle', () => { if (details.open) load(); });
    details.append(slot);
    if (details.open) load();
    article.append(details);
  }
  const resultBox = element('div', '', 'exec-tool-result');
  if (resultNodes && resultNodes.length) resultBox.append(...resultNodes);
  else resultBox.append(...buildResultNodes({ text: resultText, status, source, readSource, omitted, bodyOmitted, foldKey }));
  article.append(resultBox);
  if (rawRecord) article.append(rawRecord);
  return article;
}

function historyStepEntry(item, index, readSource) {
  const at = item.created_at || null;
  const status = item.status || 'ok';
  const foldKey = item.id ? String(item.id) : 'hist:' + index;
  if (item.kind === 'model') {
    const hasPreview = item.output_preview !== undefined && item.output_preview !== null;
    const text = hasPreview ? String(item.output_preview) : (typeof item.output === 'string' ? item.output : '');
    const truncated = !!(item.output_preview_truncated ?? item.output_truncated);
    const source = item.output_source || null;
    const node = buildModelEntryNode({
      text, truncated, source, readSource, status, modelName: item.model || null,
      bodyOmitted: !!item.body_omitted, foldKey,
    });
    return { node, at, order: index, kind: 'model', status, countable: true };
  }
  if (['role_result', 'nomination', 'acceptance'].includes(item.kind)) {
    let resultNodes = [];
    try { resultNodes = summarizeHistoryStep(item, index).io?.output?.nodes || []; } catch { resultNodes = []; }
    if (!resultNodes.length) resultNodes = protocolOutputNodes(item);
    const node = buildToolEntryNode({ name: item.tool, args: item.arguments, resultNodes, status, readSource });
    return { node, at, order: index, kind: 'protocol', toolName: item.tool, status, countable: true };
  }
  if (item.kind === 'tool') {
    const name = item.tool || 'tool';
    const isProtocolTool = PROTOCOL_TOOL_NAMES.has(String(name));
    if (isProtocolTool && !item.oversize && !item.input_omitted && !item.output_omitted && !item.body_omitted) {
      const resultNodes = protocolOutputNodes(item);
      const raw = rawRecordFold({ arguments: item.arguments ?? null, result: item.output ?? null }, foldKey + ':raw');
      const node = buildToolEntryNode({ name, args: item.arguments, status, readSource, resultNodes, foldKey, rawRecord: raw });
      return { node, at, order: index, kind: 'protocol', toolName: name, status, countable: true };
    }
    const resultText = item.output !== undefined && item.output !== null ? toolOutputText(item.output) : '';
    const inputSource = item.input_source || null;
    const argsPermissionDenied = !!(item.body_omitted && item.arguments == null && !inputSource);
    const argsOmitted = !!(item.input_omitted || (item.arguments == null && inputSource));
    const resultPermissionDenied = !!(item.body_omitted && !resultText && !item.output_source);
    const omitted = !!(item.output_omitted || (item.output === null && item.output_source));
    const node = buildToolEntryNode({
      name, args: item.arguments, hint: undefined, resultText, status,
      source: item.output_source || null, readSource, omitted, bodyOmitted: resultPermissionDenied,
      argsSource: argsPermissionDenied ? null : inputSource, argsOmitted, argsPermissionDenied, foldKey,
    });
    return { node, at, order: index, kind: 'tool', toolName: name, status, countable: true };
  }
  let spec;
  try { spec = summarizeHistoryStep(item, index); } catch { spec = { caption: item.kind || '步骤', bodyNodes: [], badgeNode: null }; }
  const node = element('article', '', 'exec-entry exec-log');
  const head = element('div', '', 'exec-entry-head');
  head.append(element('span', '执行记录', 'exec-entry-kind'), element('span', spec.caption || item.kind || '步骤', 'exec-log-caption'));
  if (spec.badgeNode) head.append(spec.badgeNode);
  node.append(head);
  for (const child of spec.bodyNodes || []) node.append(child);
  if (item.body_omitted && item.source_ref) {
    const details = element('details', '', 'exec-result-fold exec-source-fold');
    details.dataset.foldKey = foldKey + ':source';
    details.open = false;
    details.append(element('summary', '查看原始记录'));
    const slot = element('div', '', 'exec-result-body');
    slot.append(element('p', '展开后读取原始记录…', 'muted'));
    let loaded = false;
    const load = () => {
      if (loaded) return;
      loaded = true;
      readSource(item.source_ref).then(result => {
        if (!result.complete) { slot.replaceChildren(...unreadableBody(result, 'step-io-missing')); return; }
        slot.replaceChildren(element('pre', result.text, 'output'));
      }).catch(err => { slot.replaceChildren(element('p', '无法读取原始记录：' + readErrorText(err), 'muted')); });
    };
    details._activate = load;
    details.addEventListener('toggle', () => { if (details.open) load(); });
    details.append(slot);
    if (details.open) load();
    node.append(details);
  } else if (item.body_omitted) {
    node.append(element('p', '当前授权看不到这条原始记录。', 'muted exec-permission'));
  }
  return { node, at, order: index, kind: 'event', status, countable: true };
}

function logStepEntry(log, index, readSource) {
  let value; try { value = JSON.parse(log.content); } catch { value = null; }
  if (value?.type === 'steering') return null;
  const at = log.created_at || null;
  const foldKey = log.id ? 'log:' + String(log.id) : 'logidx:' + index;
  if (value?.type === 'model') {
    const text = typeof value.content === 'string' ? value.content : '';
    const node = buildModelEntryNode({ text, truncated: false, source: null, readSource, status: 'ok', modelName: null, foldKey });
    const calls = Array.isArray(value.tool_calls) ? value.tool_calls : [];
    if (calls.length) {
      const list = element('div', '', 'calls');
      for (const call of calls) list.append(element('span', toolCaption(call), 'call'));
      node.append(list);
    }
    return { node, at, order: index, kind: 'model', status: 'ok', countable: true };
  }
  if (value?.type === 'command' || value?.type === 'tool' || value?.type === 'tool_start') {
    const isCommand = value.type === 'command';
    const isTool = value.type === 'tool';
    const name = isCommand ? 'run_command' : (value.name || 'tool');
    const args = isTool ? (value.arguments || {}) : isCommand ? { command: value.command || '' } : { path: value.path || value.command || '' };
    const protocolTool = !isCommand && PROTOCOL_TOOL_NAMES.has(String(name));
    let resultText = '';
    let resultNodes = null;
    let rawRecord = null;
    let status = 'ok';
    if (isCommand) {
      resultText = value.output ?? '';
      const failed = value.isError === true || value.is_error === true || value.failed === true
        || value.status === 'failed' || value.status === 'error';
      status = failed || (value.exit_code !== undefined && value.exit_code !== null && Number(value.exit_code) !== 0) ? 'error' : 'ok';
    } else {
      const result = value.result;
      const resultObject = result && typeof result === 'object' ? result : null;
      const failed = value.isError === true || value.is_error === true || value.failed === true
        || value.status === 'failed' || value.status === 'error'
        || !!(resultObject && ((resultObject.error !== undefined && resultObject.error !== null && resultObject.error !== false)
          || resultObject.isError === true || resultObject.failed === true || resultObject.is_error === true));
      if (isTool) {
        status = failed ? 'error' : (value.phase === 'started' && !('result' in value) && result === undefined ? 'running' : 'ok');
      } else {
        status = failed ? 'error' : 'running';
      }
      if (isTool && protocolTool && result !== undefined && result !== null) {
        resultNodes = protocolOutputNodes({ tool: name, output: result });
        rawRecord = rawRecordFold({ arguments: args, result }, foldKey + ':raw');
      } else if (isTool) {
        resultText = toolOutputText(result ?? '');
        if (!resultText && result && typeof result === 'object') resultText = jsonPreview(result);
      }
    }
    const node = buildToolEntryNode({ name, args, resultText, resultNodes, rawRecord, status, source: null, readSource, foldKey });
    return { node, at, order: index, kind: protocolTool ? 'protocol' : 'tool', toolName: name, status, countable: true };
  }
  const spec = summarizeLogStep(log, index);
  const isFault = value?.type === 'fault';
  const node = element('article', '', 'exec-entry exec-log' + (isFault ? ' exec-error' : ''));
  const head = element('div', '', 'exec-entry-head');
  head.append(element('span', '运行记录', 'exec-entry-kind'), element('span', spec.caption || '运行记录', 'exec-log-caption'));
  if (spec.badgeNode) head.append(spec.badgeNode);
  node.append(head);
  for (const child of spec.bodyNodes || []) node.append(child);
  if (!spec.bodyNodes?.length && spec.io?.output?.nodes?.length) {
    for (const child of spec.io.output.nodes) node.append(child);
  }
  return { node, at, order: index, kind: 'log', status: isFault ? 'error' : 'ok', countable: false };
}

function summarizeExecutionEntries(entries) {
  const summary = { steps: 0, tools: 0, commands: 0, has_error: false };
  for (const entry of entries) {
    if (entry.kind === 'steering' || entry.countable === false) continue;
    summary.steps++;
    if (entry.kind === 'tool') {
      const name = String(entry.toolName || '');
      if (COMMAND_LOG_TOOLS.has(name)) summary.commands++;
      else if (name) summary.tools++;
    }
    if (entry.status === 'error') summary.has_error = true;
  }
  return summary;
}

function mergeStepSummaries(a, b) {
  if (!a) return b;
  if (!b) return a;
  const parts = summary => {
    const steps = Math.max(0, Number(summary.steps) || 0);
    const tools = Math.max(0, Number(summary.tools) || 0);
    const commands = Math.max(0, Number(summary.commands) || 0);
    return { steps, tools, commands, other: Math.max(0, steps - tools - commands) };
  };
  const left = parts(a), right = parts(b);
  const tools = Math.max(left.tools, right.tools);
  const commands = Math.max(left.commands, right.commands);
  const other = Math.max(left.other, right.other);
  return {
    steps: tools + commands + other,
    tools,
    commands,
    has_error: Boolean(a.has_error || b.has_error),
  };
}

const COMMAND_LOG_TOOLS = new Set(['run_command', 'bash', 'command', 'execute_command']);
const CONTROL_PLANE_TOOL_NAMES = new Set([
  'submit_acceptance', 'acceptance', 'submit_role_result', 'submit_delivery', 'nominate_delivery', 'finish_coordination',
  'delegate_role', 'delegate_roles', 'plan_task', 'submit_report', 'post_review', 'create_pull_request', 'finish_review',
  'push_bot_branch', 'merge_pull_request', 'submit_followup_plan', 'submit_retry_decision', 'read_task_record',
  'read_task_history', 'read_evidence', 'read_related_artifact', 'read_tool_result', 'manage_task', 'create_task',
  'grant_writes', 'subscribe_event', 'cancel_event_subscription', 'github_read', 'github_search', 'read_job_log',
  'download_artifact', 'fetch_github_media', 'record_progress', 'search_project_memory', 'read_project_memory',
  'remember_project_memory', 'submit_feedback', 'acceptance_review',
]);

function middleSummaryText(summary, durText) {
  const parts = [`${Number(summary?.steps) || 0} 步`, `工具 ${Number(summary?.tools) || 0}`, `命令 ${Number(summary?.commands) || 0}`];
  if (durText) parts.push(durText);
  parts.push(summary?.has_error ? '出现过错误' : '未出现错误');
  return parts.join(' · ');
}

function captureMiddleViewState(middle) {
  const body = middle._body;
  const open = new Map();
  for (const details of body.querySelectorAll?.('details') || []) {
    const key = details.dataset?.foldKey;
    if (key) open.set(key, !!details.open);
  }
  const scrolls = [];
  const seen = new Set();
  const remember = node => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    const top = Number(node.scrollTop) || 0;
    const left = Number(node.scrollLeft) || 0;
    if (top || left) scrolls.push({ node, top, left });
  };
  for (let current = body; current; current = current.parentElement) remember(current);
  if (typeof document !== 'undefined') {
    remember(document.scrollingElement);
    remember(document.documentElement);
    remember(document.body);
  }
  const win = typeof window !== 'undefined' ? window : null;
  return {
    open,
    scrolls,
    windowX: win && Number.isFinite(win.scrollX) ? win.scrollX : win && Number.isFinite(win.pageXOffset) ? win.pageXOffset : null,
    windowY: win && Number.isFinite(win.scrollY) ? win.scrollY : win && Number.isFinite(win.pageYOffset) ? win.pageYOffset : null,
  };
}

function restoreMiddleViewState(middle, state) {
  if (!state) return;
  const body = middle._body;
  for (const details of body.querySelectorAll?.('details') || []) {
    const key = details.dataset?.foldKey;
    if (!key || !state.open.has(key)) continue;
    const shouldOpen = !!state.open.get(key);
    if (!!details.open !== shouldOpen) {
      details.open = shouldOpen;
      if (shouldOpen && typeof details._activate === 'function') details._activate();
    }
  }
  for (const { node, top, left } of state.scrolls || []) {
    try {
      node.scrollTop = top;
      node.scrollLeft = left;
    } catch { /* non-scrollable stand-in */ }
  }
  if (state.windowX !== null || state.windowY !== null) {
    const win = typeof window !== 'undefined' ? window : null;
    if (!win) return;
    const x = state.windowX ?? (Number(win.scrollX ?? win.pageXOffset) || 0);
    const y = state.windowY ?? (Number(win.scrollY ?? win.pageYOffset) || 0);
    if (typeof win.scrollTo === 'function') {
      try { win.scrollTo(x, y); } catch { /* stand-in window */ }
    } else {
      try {
        if (state.windowX !== null) win.scrollX = state.windowX;
        if (state.windowY !== null) win.scrollY = state.windowY;
      } catch { /* read-only stand-in */ }
    }
  }
}

function replaceMiddleBody(middle, nodes) {
  const state = captureMiddleViewState(middle);
  if (nodes.length) middle._body.replaceChildren(...nodes);
  else middle._body.replaceChildren(element('p', '该角色本棒没有中间步骤记录。', 'muted role-middle-placeholder'));
  restoreMiddleViewState(middle, state);
}

const ROLE_STEP_LOG_TYPES = new Set(['tool', 'command', 'model', 'tool_start']);
function parseRoleLogContent(log) {
  try { return JSON.parse(log.content); } catch { return null; }
}
function isRoleStepLogValue(value) {
  return !!value && ROLE_STEP_LOG_TYPES.has(value.type);
}
function prepareRoleViewLogs(filteredLogs) {
  const out = [];
  const byCall = new Map();
  for (const log of filteredLogs) {
    const value = parseRoleLogContent(log);
    const callId = value && typeof value === 'object' ? (value.call_id ?? value.callId ?? value.toolCallId ?? null) : null;
    if (value && (value.type === 'tool' || value.type === 'tool_start') && callId !== null && callId !== undefined && String(callId)) {
      const key = String(callId);
      const existing = byCall.get(key);
      if (existing) {
        const prev = existing.value;
        const completed = value.phase === 'completed' || value.result !== undefined || value.error !== undefined || value.isError === true || value.is_error === true || value.failed === true;
        const pick = completed ? value : prev;
        const args = prev.arguments !== undefined ? prev.arguments : value.arguments !== undefined ? value.arguments : (prev.input !== undefined ? prev.input : value.input);
        const merged = {
          type: 'tool',
          name: prev.name || value.name || 'tool',
          call_id: key,
          ...(args !== undefined ? { arguments: args } : {}),
          ...(pick.phase ? { phase: pick.phase } : {}),
          ...(completed ? { phase: 'completed' } : {}),
          ...(value.result !== undefined ? { result: value.result } : prev.result !== undefined ? { result: prev.result } : {}),
          ...((prev.isError === true || value.isError === true) ? { isError: true } : {}),
          ...((prev.is_error === true || value.is_error === true) ? { is_error: true } : {}),
          ...((prev.failed === true || value.failed === true) ? { failed: true } : {}),
          ...(Number.isFinite(value.duration_ms ?? prev.duration_ms) ? { duration_ms: value.duration_ms ?? prev.duration_ms } : {}),
        };
        existing.value = merged;
        existing.log = { ...existing.log, content: JSON.stringify(merged), created_at: value.created_at || existing.log.created_at };
        continue;
      }
      const item = { log: { ...log }, value };
      byCall.set(key, item);
      out.push(item);
      continue;
    }
    out.push({ log, value });
  }
  return out;
}
function roleLogToolInfo(value) {
  const isCommand = value?.type === 'command';
  const name = isCommand ? 'run_command' : String(value?.name || (value?.type === 'tool_start' ? 'tool' : 'tool'));
  const args = isCommand ? { command: value.command || '' }
    : value?.arguments && typeof value.arguments === 'object' ? value.arguments
    : value?.input && typeof value.input === 'object' ? value.input
    : { path: value?.path || '', ...(value?.command ? { command: value.command } : {}) };
  const callId = value?.call_id ?? value?.callId ?? value?.toolCallId ?? null;
  return { isCommand, name, args, callId: callId !== null && callId !== undefined && String(callId) ? String(callId) : null };
}
function isHistoryModelRequestStep(step) {
  if (step?.kind !== 'model') return false;
  if (step.model_request === true) return true;
  if (step.input_missing === true) return false;
  return !!(String(step.input_source ?? '').startsWith('model_requests:')
    || String(step.output_source ?? '').startsWith('model_requests:')
    || step.input_omitted === true || step.output_omitted === true
    || step.body_omitted === true || !!step.model);
}
function roleLogMatchesHistoryToolStep(value, log, step) {
  const tool = String(step?.tool || '');
  if (!tool) return false;
  const { isCommand, name, args, callId } = roleLogToolInfo(value);
  const rawStepCallId = step.call_id ?? step.callId ?? null;
  const stepCallId = rawStepCallId !== null && rawStepCallId !== undefined && String(rawStepCallId) ? String(rawStepCallId) : null;
  // Equal call ids are always the same call. Unequal ids normally mean different calls, except for control-plane
  // tools whose mailbox request id (history) and harness tool-call id (task_logs) came from older separate transports;
  // those fall through to the one-to-one tool/arguments/time match below.
  if (callId && stepCallId) {
    if (callId === stepCallId) return true;
    if (!(step.transport === 'mailbox' || CONTROL_PLANE_TOOL_NAMES.has(tool))) return false;
  }
  const sameName = tool === name
    || (COMMAND_LOG_TOOLS.has(tool) && (COMMAND_LOG_TOOLS.has(name) || isCommand));
  if (!sameName) return false;
  const hArgs = step.arguments && typeof step.arguments === 'object' ? step.arguments : {};
  const logCommand = typeof args.command === 'string' && args.command ? args.command.trim() : null;
  const logPath = typeof args.path === 'string' && args.path ? args.path.trim() : null;
  const hCommand = typeof hArgs.command === 'string' && hArgs.command ? hArgs.command.trim() : null;
  if (logCommand && hCommand) return logCommand === hCommand;
  const hPath = typeof hArgs.path === 'string' && hArgs.path ? hArgs.path.trim() : null;
  if (logPath && hPath) return logPath === hPath;
  const lt = Date.parse(log.created_at || ''), ht = Date.parse(step.created_at || '');
  if (!Number.isNaN(lt) && !Number.isNaN(ht)) return Math.abs(lt - ht) <= (callId ? 15000 : 5000);
  return !logCommand && !logPath && !hCommand && !hPath;
}
function modelTextIdentity(text) {
  // Must stay identical to modelTextIdentity() in src/storage/history-bodies.ts.
  const value = String(text ?? '').replace(/\s+/g, '');
  let fnv = 0x811c9dc5, djb = 5381;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    fnv ^= code;
    fnv = Math.imul(fnv, 0x01000193) >>> 0;
    djb = (Math.imul(djb, 33) + code) >>> 0;
  }
  return `${fnv.toString(16).padStart(8, '0')}${djb.toString(16).padStart(8, '0')}:${value.length}`;
}
function roleLogMatchesHistoryModelStep(value, log, step) {
  const lt = Date.parse(log.created_at || ''), ht = Date.parse(step?.created_at || '');
  const timeDelta = Number.isNaN(lt) || Number.isNaN(ht) ? null : Math.abs(lt - ht);
  // A model_request step is matched one-to-one by request time, the same rule the backend summary uses without
  // reading response snapshots. Multiple text blocks may be joined differently in task_logs (no separator) and the
  // history preview (newline), so comparing text here would keep a duplicate model entry. Hidden/omitted previews use
  // the same time rule for read-only viewers.
  if (isHistoryModelRequestStep(step)) return timeDelta === null || timeDelta <= 60000;
  const hasContent = typeof value?.content === 'string';
  const rawContent = hasContent ? value.content : '';
  const logHash = hasContent && rawContent ? modelTextIdentity(rawContent) : null;
  const stepHash = typeof step?.output_text_hash === 'string' && step.output_text_hash ? step.output_text_hash : null;
  const text = rawContent.replace(/\s+/g, ' ').trim();
  const hRaw = String(step?.output_preview ?? (typeof step?.output === 'string' ? step.output : ''));
  const hText = hRaw.replace(/\s+/g, ' ').trim();
  const previewMissing = !hText && (step?.body_omitted === true || step?.input_missing === true
    || (step?.output_preview == null && step?.output == null));
  if (stepHash && logHash) return stepHash === logHash && (timeDelta === null || timeDelta <= 60000);
  if (stepHash && !logHash) {
    if (!hasContent) return timeDelta === null || timeDelta <= 60000;
    return false;
  }
  if (!hasContent) return timeDelta === null || timeDelta <= 60000;
  if (text && hText) {
    // Never merge based on a truncated prefix without a shared full-text identity.
    const allowSubstring = text.length < 1000 && hText.length < 1000
      && step?.output_truncated !== true && step?.output_preview_truncated !== true;
    let match = text === hText || (allowSubstring && (text.includes(hText) || hText.includes(text)));
    if (!match) {
      const compactText = text.replace(/\s+/g, ''), compactHistory = hText.replace(/\s+/g, '');
      match = !!compactText && !!compactHistory
        && (compactText === compactHistory
          || (allowSubstring && (compactText.includes(compactHistory) || compactHistory.includes(compactText))));
    }
    if (!match) return false;
    return timeDelta === null || timeDelta <= 60000;
  }
  if (!text && hText) return false;
  if (text && !hText) return previewMissing && (timeDelta === null || timeDelta <= 60000);
  return timeDelta === null || timeDelta <= 60000;
}

function renderRoleRunTimeline(task, logs, roleRuns, container) {
  const cmdBox = $('timeline-command');
  const foldState = ensureTaskFoldState(task.id);
  const logsByRun = assignLogsToRuns(logs, roleRuns);
  const readSource = createSourceReader(task);
  const cache = runStepsCacheFor(task);
  const originTaskId = String(task?.id ?? '');
  const renderStillCurrent = () => {
    if (typeof openTaskId !== 'undefined' && openTaskId !== null && String(openTaskId) !== originTaskId) return false;
    const currentList = typeof $ === 'function' ? $('role-runs-list') : null;
    if (currentList && currentList !== container) return false;
    return true;
  };
  const existingNodes = new Map([...container.children].filter(el => el.dataset?.runId).map(el => [el.dataset.runId, el]));
  const nextChildren = [];
  let activeBody = null;

  for (const block of roleRuns) {
    const runId = block.run_id;
    const runLogs = logsByRun.get(runId) || [];

    // Filter out raw snapshot flood lines into a single concise snapshot summary item.
    const filteredLogs = [];
    let lastSnap = null;
    for (const l of runLogs) {
      let v; try { v = JSON.parse(l.content); } catch {}
      if (['snapshot_progress', 'snapshot_skipped', 'snapshot_git', 'snapshot'].includes(v?.type)) lastSnap = l;
      else {
        if (lastSnap) { filteredLogs.push(lastSnap); lastSnap = null; }
        filteredLogs.push(l);
      }
    }
    if (lastSnap) filteredLogs.push(lastSnap);

    const cached = cache.get(runId);
    const cachedData = cached && typeof cached.then !== 'function' ? cached : null;
    const inlineSteps = Array.isArray(block.history_steps) ? block.history_steps : [];
    const stepsLoaded = !!cachedData || block.steps_loaded !== false || inlineSteps.length > 0;
    const historySteps = cachedData ? (Array.isArray(cachedData.history_steps) ? cachedData.history_steps : []) : inlineSteps;
    const steeringSource = cachedData ? (Array.isArray(cachedData.steering) ? cachedData.steering : []) : (Array.isArray(block.steering) ? block.steering : []);
    const backendSummary = cachedData?.steps_summary || block.steps_summary || null;
    const matchedSource = cachedData && Array.isArray(cachedData.matched_log_ids)
      ? cachedData.matched_log_ids
      : (Array.isArray(block.matched_log_ids) ? block.matched_log_ids : null);
    const backendMatchedLogIds = matchedSource ? new Set(matchedSource.map(String)) : null;
    const useBackendMatches = stepsLoaded && backendMatchedLogIds !== null;

    const requestSteps = historySteps.filter(isHistoryModelRequestStep);
    const historyToolCandidates = historySteps.filter(step => step.kind === 'tool').map(step => ({ step, matched: false }));
    const historyModelCandidates = historySteps.filter(step => step.kind === 'model')
      .map(step => ({ step, matched: false, request: isHistoryModelRequestStep(step) }));
    const matchHistoryToolLog = (value, log) => {
      for (const candidate of historyToolCandidates) {
        if (candidate.matched) continue;
        if (roleLogMatchesHistoryToolStep(value, log, candidate.step)) { candidate.matched = true; return true; }
      }
      return false;
    };
    const matchHistoryModelLog = (value, log) => {
      for (const candidate of historyModelCandidates) {
        if (candidate.matched || !candidate.request) continue;
        if (roleLogMatchesHistoryModelStep(value, log, candidate.step)) { candidate.matched = true; return true; }
      }
      for (const candidate of historyModelCandidates) {
        if (candidate.matched || candidate.request) continue;
        if (roleLogMatchesHistoryModelStep(value, log, candidate.step)) { candidate.matched = true; return true; }
      }
      return false;
    };
    const entries = [];
    let order = 0;
    let addedLogStep = false;
    const addHistory = step => {
      const entry = historyStepEntry(step, order++, readSource);
      if (entry) entries.push(entry);
    };
    const addLog = log => {
      const entry = logStepEntry(log, order++, readSource);
      if (entry) entries.push(entry);
    };
    const logItems = prepareRoleViewLogs(filteredLogs);
    if (historySteps.length > 0 || useBackendMatches) {
      // Prefer the backend's matched_log_ids (computed by the same merge used for steps_summary) when complete history
      // steps are present; old responses without the field keep the legacy one-to-one matching fallback below.
      for (const step of historySteps) addHistory(step);
      for (const item of logItems) {
        const value = item.value;
        if (isRoleStepLogValue(value)) {
          if (useBackendMatches) {
            const logId = item.log?.id;
            if (logId !== undefined && logId !== null && backendMatchedLogIds.has(String(logId))) continue;
            addLog(item.log);
            addedLogStep = true;
          } else if (value.type === 'model') {
            if (!matchHistoryModelLog(value, item.log)) { addLog(item.log); addedLogStep = true; }
          } else {
            if (!matchHistoryToolLog(value, item.log)) { addLog(item.log); addedLogStep = true; }
          }
        } else {
          addLog(item.log);
        }
      }
    } else {
      for (const item of logItems) addLog(item.log);
    }
    const steering = steeringEntriesForRun(block, runLogs, steeringSource);
    for (const item of steering) {
      entries.push({ node: steeringEntryNode(item), at: item.at, order: order++, kind: 'steering', status: 'ok' });
    }
    entries.sort((a, b) => {
      const ta = Date.parse(a.at || ''), tb = Date.parse(b.at || '');
      if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return ta - tb;
      if (!Number.isNaN(ta) && Number.isNaN(tb)) return -1;
      if (Number.isNaN(ta) && !Number.isNaN(tb)) return 1;
      return a.order - b.order;
    });
    const computedSummary = summarizeExecutionEntries(entries);
    const summary = useBackendMatches && backendSummary
      ? backendSummary
      : (stepsLoaded && historySteps.length > 0 && backendSummary && !addedLogStep
        ? backendSummary
        : (stepsLoaded ? computedSummary : mergeStepSummaries(backendSummary, computedSummary)));
    const totalSteps = Number(summary?.steps) || 0;
    const modelMeta = [block.harness ? harnessName(block.harness) : null, block.model || null].filter(Boolean).join(' · ');
    const durText = typeof formatDurationMs === 'function' && block.duration_ms != null ? formatDurationMs(block.duration_ms) : '';

    const ioSpecs = historySteps
      .filter(step => ['role_result', 'nomination', 'acceptance'].includes(step.kind))
      .map((step, index) => summarizeHistoryStep(step, index + 1));
    const firstModelInputSource = requestSteps[0]?.input_source || block.prompt_source || null;
    const inputSig = JSON.stringify([block.purpose || null, block.run_input || null, block.prompt_source || null, firstModelInputSource]);
    const outputSig = JSON.stringify([block.run_output || null, block.summary || null,
      Array.isArray(block.run_output?.findings) ? null : block.findings || null, block.raw_record ?? null,
      ioSpecs.map(spec => [spec.key, spec.rawData])]);

    let outer = existingNodes.get(runId);
    if (!outer) {
      outer = element('details', '', `role-run-fold role-run-${block.state}`);
      outer.dataset.runId = runId;
      outer.id = 'role-run-' + runId;
      outer._ioState = {};
      outer._body = element('div', '', 'role-run-body');
      outer.append(element('summary'), outer._body);
      outer.addEventListener('toggle', () => { foldState.outer.set(runId, outer.open); });
    } else {
      outer.className = `role-run-fold role-run-${block.state}`;
      outer._ioState ||= {};
      if (!outer._body) outer._body = outer.querySelector?.('.role-run-body') || outer.children[1];
    }
    outer.open = foldState.outer.has(runId) ? foldState.outer.get(runId) : true;
    updateRoleRunSummary(outer, block, modelMeta, totalSteps, durText);

    if (!outer._middle) {
      const middle = element('details', '', 'role-middle-fold');
      middle.dataset.foldKey = 'middle:' + runId;
      middle.open = foldState.inner.has('middle:' + runId)
        ? !!foldState.inner.get('middle:' + runId)
        : false;
      const mSummary = element('summary', '', 'role-middle-summary');
      const mTitle = element('span', '', 'role-middle-title');
      mTitle.append(element('strong', '中间过程'));
      const mText = element('span', '', 'role-middle-summary-text');
      const mBadgeSlot = element('span', '', 'role-middle-badge');
      mSummary.append(mTitle, mText, mBadgeSlot);
      const mBody = element('div', '', 'role-middle-body');
      middle.append(mSummary, mBody);
      middle._summaryText = mText;
      middle._body = mBody;
      middle._lastSig = null;
      middle.addEventListener('toggle', () => {
        foldState.inner.set('middle:' + runId, middle.open);
        if (middle.open && typeof middle._activate === 'function') middle._activate();
      });
      outer._middle = middle;
    }
    const middle = outer._middle;
    middle._summaryText.textContent = middleSummaryText(summary, durText);
    const errorBadge = summary?.has_error ? badge('有错误', 'danger') : badge('无错误', 'success');
    if (middle._summaryBadgeText !== (summary?.has_error ? 'error' : 'ok')) {
      middle._summaryBadgeText = summary?.has_error ? 'error' : 'ok';
      middle._summaryBadgeParent = middle._summaryBadgeParent || middle.querySelector?.('.role-middle-badge');
      if (middle._summaryBadgeParent) middle._summaryBadgeParent.replaceChildren(errorBadge);
    }

    if (!stepsLoaded) {
      middle._activate = () => {
        if (middle._loading) return;
        middle._loading = true;
        middle._body.replaceChildren(element('p', '正在读取本棒中间过程…', 'muted role-middle-placeholder'));
        Promise.resolve(fetchRunSteps(task, runId, cache)).then(data => {
          middle._loading = false;
          if (!renderStillCurrent()) return;
          const liveState = typeof taskLogState !== 'undefined' && taskLogState && String(taskLogState.id ?? taskLogState.task?.id ?? '') === originTaskId ? taskLogState : null;
          const latestTask = liveState?.task || task;
          const latestLogs = Array.isArray(liveState?.logs) ? liveState.logs : logs;
          const latestRuns = Array.isArray(liveState?.roleRuns) && liveState.roleRuns.length ? liveState.roleRuns : roleRuns;
          const targetBlock = latestRuns.find(item => item.run_id === runId) || block;
          targetBlock.history_steps = Array.isArray(data.history_steps) ? data.history_steps : [];
          targetBlock.steering = Array.isArray(data.steering) ? data.steering : [];
          targetBlock.steps_loaded = true;
          if (data.steps_summary) targetBlock.steps_summary = data.steps_summary;
          if (Array.isArray(data.matched_log_ids)) targetBlock.matched_log_ids = data.matched_log_ids;
          else delete targetBlock.matched_log_ids;
          renderRoleRunTimeline(latestTask, latestLogs, latestRuns, container);
        }).catch(err => {
          middle._loading = false;
          if (!renderStillCurrent()) return;
          middle._body.replaceChildren(element('p', '无法读取本棒中间过程：' + readErrorText(err), 'muted role-middle-error'));
          const retry = button('重试读取', () => {
            middle._body.replaceChildren(element('p', '展开后读取本棒中间过程…', 'muted role-middle-placeholder'));
            middle._activate?.();
          }, 'quiet btn-xs');
          middle._body.append(retry);
        });
      };
      const partialSig = 'partial:' + JSON.stringify(entries.map(entry => [entry.kind, entry.at, entry.status, entry.node?.textContent]));
      if (middle._bodySig !== partialSig) {
        if (entries.length) replaceMiddleBody(middle, entries.map(entry => entry.node));
        else {
          middle._body.replaceChildren(element('p', '展开后读取本棒中间过程…', 'muted role-middle-placeholder'));
        }
        middle._bodySig = partialSig;
      }
    } else {
      middle._activate = null;
      const bodySig = JSON.stringify([
        entries.map(entry => [entry.kind, entry.at, entry.status, entry.node?.textContent, entry.node?.children?.length || 0]),
      ]);
      if (middle._bodySig !== bodySig) {
        replaceMiddleBody(middle, entries.map(entry => entry.node));
        middle._bodySig = bodySig;
      }
    }

    if (!outer._io) {
      outer._io = buildRoleRunIoNodes(task, block, ioSpecs, readSource, outer._ioState, firstModelInputSource, middle);
      outer._ioInputSig = inputSig;
      outer._ioOutputSig = outputSig;
      outer._body.replaceChildren(outer._io);
    } else {
      if (outer._ioInputSig !== inputSig) {
        const nextInput = buildRoleRunInputBox(task, block, ioSpecs, readSource, outer._ioState, firstModelInputSource);
        const currentInput = outer._io._inputBox;
        if (currentInput && currentInput.parentElement === outer._io) currentInput.replaceWith(nextInput);
        else outer._io.append(nextInput);
        outer._io._inputBox = nextInput;
        outer._ioInputSig = inputSig;
      }
      if (outer._ioOutputSig !== outputSig) {
        const nextOutput = buildRoleRunOutputBox(block, ioSpecs);
        const currentOutput = outer._io._outputBox;
        if (currentOutput && currentOutput.parentElement === outer._io) currentOutput.replaceWith(nextOutput);
        else outer._io.append(nextOutput);
        outer._io._outputBox = nextOutput;
        outer._ioOutputSig = outputSig;
      }
    }
    if (middle.open && typeof middle._activate === 'function') {
      Promise.resolve().then(() => middle._activate?.());
    }

    if (block.state === 'running') activeBody = outer._body;
    nextChildren.push(outer);
  }

  syncChildrenInOrder(container, nextChildren);

  if (cmdBox) {
    const targetParent = activeBody || $('task-layout');
    if (targetParent && cmdBox.parentElement !== targetParent) {
      if (targetParent === $('task-layout') && typeof targetParent.insertBefore === 'function' && $('timeline-live')?.parentElement === targetParent) {
        targetParent.insertBefore(cmdBox, $('timeline-live'));
      } else {
        targetParent.append(cmdBox);
      }
    }
  }
}

function setSnapshotStatus(progress, status) {
  const waiting = status?.startsWith('waiting_') || status === 'retry_wait' || ['needs_replan', 'needs_help'].includes(status) || status === 'paused';
  progress.status.replaceChildren(waiting ? badge('已暂停', 'warning') : state(status));
}

function snapshotMessage(value) {
  if (value.type !== 'snapshot') return value.detail || ({ snapshot_progress: `已写入 ${value.files} 个文件，${value.bytes} 字节；刚写完 ${value.path}`,
    snapshot_skipped: `已跳过路径 ${value.path}：${value.reason}`, snapshot_git: `正在构建本地 Git 树：${value.tree_sha}` }[value.type] || '正在准备仓库快照…');
  const lines = [`提交 ${value.sha} · 已接收 ${value.files} 个文件，${value.bytes} 字节 · 跳过 ${value.skipped} 项`];
  if (value.source) lines.push(value.source === 'git_cache' ? (value.cache === 'hit' ? '文件来自仓库 Git 缓存，这个提交已缓存，没有访问 GitHub。' : '文件来自仓库 Git 缓存，本次从 GitHub 拉取了这个提交。')
    : value.cache === 'unavailable' ? 'Git 缓存不可用，文件经 GitHub API 逐个读取。' : '文件经 GitHub API 逐个读取。');
  if (value.directory_fallback) lines.push('递归树被截断，已改为逐目录列举。');
  if (value.detail) lines.push(value.detail);
  return lines.join('\n');
}

function appendSnapshotProgress(list, log, value) {
  if (!snapshotProgress || value.type === 'phase' || value.sha && snapshotProgress.sha && value.sha !== snapshotProgress.sha) {
    const item = element('li', '', 'step step-snapshot'), details = element('details', '', 'snapshot-progress'), summary = element('summary', '');
    const head = element('span', '', 'snapshot-heading'), status = element('span', '', 'step-meta'), time = element('time', ''), latest = element('span', '', 'snapshot-latest');
    const output = element('pre', '', 'output snapshot-output'); output.tabIndex = 0; output.setAttribute('aria-label', '仓库快照实时日志');
    details.open = false; head.append(element('strong', '仓库快照进度'), status, time); summary.append(head, latest); details.append(summary, output); item.append(details); list.append(item);
    details.addEventListener('toggle', () => { if (details.open) output.scrollTop = output.scrollHeight; });
    snapshotProgress = { details, status, time, latest, output, prepared: false }; setSnapshotStatus(snapshotProgress, 'running');
  }
  if (value.sha) snapshotProgress.sha = value.sha;
  const { output, latest, time } = snapshotProgress, follow = output.scrollHeight - output.scrollTop - output.clientHeight < 60, message = snapshotMessage(value);
  if (log.created_at) { time.textContent = timestamp(log.created_at).slice(11, 19); time.dateTime = log.created_at; time.title = timestamp(log.created_at); }
  latest.textContent = value.type === 'snapshot' ? `已接收 ${value.files} 个文件 · ${value.bytes} 字节 · 跳过 ${value.skipped} 项`
    : value.type === 'snapshot_progress' && value.files !== undefined ? `已写入 ${value.files} 个文件 · ${value.bytes} 字节`
    : value.type === 'snapshot_git' ? '正在构建本地 Git 树…' : message.split('\n')[0];
  output.append((log.created_at ? '[' + time.textContent + '] ' : '') + message + '\n');
  if (follow) output.scrollTop = output.scrollHeight;
}

function toolCaption(call) {
  const parsed = parseToolArguments(call.arguments);
  const args = parsed && typeof parsed === 'object' ? parsed : {};
  const known = { run_command: '执行命令：' + clipText(args.command, 80), read_file: '读取 ' + (args.path || '文件'), write_file: '写入 ' + (args.path || '文件'),
    finish_review: '提交检视结论', create_pull_request: '创建 PR', submit_acceptance: '提交独立验收结论', submit_role_result: '提交角色结论' };
  return known[call.name] || describeToolCall(call.name, call.arguments);
}

const shortSha = sha => String(sha || '').slice(0, 7);
function decisionCaption(value) {
  const carried = Array.isArray(value.carried) ? value.carried.length : 0;
  return carried ? `发布检视 · ${carried} 条更新留给下一轮` : '发布检视 · 结果已覆盖收到的更新';
}

function updateCaption(value) {
  if (value.reason === 'pull_request_head_changed') return `新提交：工作区从 ${shortSha(value.previous_head)} 移到 ${shortSha(value.current_head)}`;
  return ({ comment: '的评论', mention: '提到 bot 的评论', issue_edited: '修改了 Issue', pull_request_edited: '修改了 PR', review_submitted: '的检视',
    review_comment: '的行内评论', review_reply: '回复了行内评论', labeled: '加了标签', pushed: `推送了新提交 ${shortSha(value.after)}` })[value.reason] || '的更新';
}

function step(log) {
  let value; try { value = JSON.parse(log.content); } catch { value = { type: 'raw' }; }
  const item = element('li', '', 'step step-' + value.type), head = element('div', '', 'step-head'), title = element('strong', ''), meta = element('span', '', 'step-meta');
  head.append(title, meta); item.append(head);
  if (log.created_at) { const time = element('time', timestamp(log.created_at).slice(11, 19)); time.dateTime = log.created_at; time.title = timestamp(log.created_at); meta.append(time); }
  const add = (...nodes) => item.append(...nodes), args = value.arguments || {}, result = value.result || {};
  if (value.type === 'queued') {
    title.textContent = '任务排队日志'; add(element('p', value.detail));
  } else if (value.type === 'phase') {
    title.textContent = { prepare: '工作区准备日志', model: 'Agent 执行日志', validate: '仓库测试日志', publish: 'GitHub 发布日志' }[value.phase] || '运行阶段日志';
    add(element('p', value.detail));
  } else if (value.type === 'tool_start') {
    title.textContent = '工具开始日志';
    const action = stepToolLabels[value.name] || { github_read_token: '申请 GitHub 只读令牌' }[value.name] || value.name;
    add(element('p', `正在${action}：${value.path || value.command || value.name}`));
  } else if (value.type === 'prepared') {
    title.textContent = '准备项目工作区'; add(element('p', `固定提交 ${String(value.sha || '').slice(0, 12)}`));
    for (const line of value.coverage || []) add(element('p', line, 'muted'));
  } else if (value.type === 'model') {
    title.textContent = Number.isSafeInteger(value.step) ? `第 ${value.step} 步 · 模型公开输出` : '模型公开输出';
    if (value.content) add(element('p', value.content, 'say'));
    const calls = element('div', '', 'calls'); for (const call of value.tool_calls || []) calls.append(element('span', toolCaption(call), 'call'));
    if (calls.childElementCount) add(calls);
  } else if (value.type === 'tool' && value.name === 'run_command' || value.type === 'command') {
    const command = value.type === 'command' ? value : { command: args.command, ...result };
    title.textContent = '执行命令'; meta.prepend(exitBadge(command)); add(element('pre', '$ ' + command.command, 'command'));
    if (command.output) add(output(command.output));
  } else if (value.type === 'tool' && value.name === 'read_file') {
    title.textContent = '读取文件'; add(element('p', `${args.path} · ${result.error || (result.bytes ?? new TextEncoder().encode(result.content || '').length) + ' 字节'}`));
    if (result.content) add(collapsible('文件内容', result.content));
  } else if (value.type === 'tool' && value.name === 'write_file') {
    title.textContent = '写入文件'; add(element('p', `${args.path} · ${args.bytes ?? new TextEncoder().encode(args.content || '').length} 字节`));
  } else if (value.type === 'tool' && ['finish_review', 'create_pull_request'].includes(value.name)) {
    title.textContent = value.name === 'finish_review' ? '提交检视结论' : '创建 PR';
    if (args.summary) add(element('p', clipText(args.summary, 240)));
    if (args.test_command) add(element('p', '测试：' + args.test_command, 'muted'));
    add(collapsible('原始 JSON', JSON.stringify({ arguments: args, result }, null, 2)));
  } else if (value.type === 'steering') {
    const phaseLabel = { submitted: '已提交', delivered: '已投递', absorbed: '执行角色已吸收', unacknowledged: '未在安全回合内确认' }[value.phase] || '运行中指导';
    title.textContent = `运行中指导 · ${phaseLabel}`;
    meta.prepend(badge(phaseLabel, value.phase === 'absorbed' ? 'success' : value.phase === 'unacknowledged' ? 'warning' : 'info'));
    if (value.role) add(element('p', '执行角色：' + value.role, 'muted'));
    if (value.actor || value.source) add(element('p', `操作者：${steeringActorLabel(value.actor)} · 来源：${steeringSourceLabel(value.source)}`, 'muted'));
    if (value.instruction) add(element('p', value.instruction, 'say'));
    if (value.summary) add(element('p', '调整摘要：' + value.summary, 'say'));
    if (value.detail) add(element('p', value.detail, 'muted'));
    if (value.attempt) add(element('p', `安全回合投递次数：${value.attempt}`, 'muted'));
  } else if (value.type === 'event_subscribed') {
    title.textContent = `注册事件订阅 · ${(value.events || []).join(' / ')}`;
    meta.prepend(badge('等待事件', 'info'));
    if (value.detail) add(element('p', value.detail, 'say'));
  } else if (value.type === 'event_wakeup') {
    const tone = value.wake_reason === 'timeout' ? 'warning' : 'success';
    const label = value.wake_reason === 'timeout' ? '超时唤醒' : value.wake_reason === 'webhook_script_matched' ? '脚本命中唤醒' : value.wake_reason === 'manager_assigned' ? 'Manager 唤醒' : '事件唤醒';
    title.textContent = `${label}${value.event ? ' · ' + value.event : ''}`;
    meta.prepend(badge(label, tone));
    if (value.detail) add(element('p', value.detail, 'say'));
  } else if (value.type === 'published') {
    title.textContent = '发布到 GitHub'; const links = element('div', '', 'calls');
    for (const out of value.outputs || []) {
      if (out.labels) out.labels.forEach(name => links.append(element('span', '标签 ' + name, 'call')));
      else if (out.html_url) links.append(link(out.html_url, out.branch ? 'PR · ' + out.branch : out.inline_comments ? `行内检视 · ${out.inline_comments} 条` : /pull\/\d+$/.test(out.html_url) ? 'PR' : '总结评论', 'call call-link'));
    }
    add(links);
  } else if (value.type === 'pr_head_wait') {
    title.textContent = '等待 GitHub 更新 PR head'; add(element('p', '已推送 ' + value.expected_sha), element('p', '当前 PR ' + value.observed_sha + '；自动重读，确认后继续。', 'muted'));
  } else if (value.type === 'completed') { title.textContent = '任务结束'; meta.prepend(state(value.status)); }
  else if (value.type === 'obsolete') { title.textContent = '自动移出待处理'; meta.prepend(state(value.status)); add(element('p', value.detail || '', 'say'), element('p', '原因码 ' + value.code, 'muted')); }
  else if (value.type === 'fault') {
    const empty = value.code === 'repository_has_no_commit' && value.state === 'waiting_configuration';
    if (empty) item.classList.replace('step-fault', 'step-waiting');
    const cause = empty ? null : log.cause;
    title.textContent = empty ? '仓库还没有提交' : cause ? '暂停或失败 · ' + cause.label : '任务暂停或失败'; meta.prepend(empty ? badge('等待首次提交', 'warning') : state(value.state));
    if (!cause) add(element('p', taskErrorText(value.code), 'muted'));
    if (value.detail) add(element('p', value.detail, 'say'));
    if (cause) add(element('p', '处理：' + cause.action, 'fault-action'), element('p', '错误码 ' + value.code, 'muted'));
  } else if (value.type === 'development_waiting') {
    title.textContent = '开发等待';
    add(element('p', value.reason === 'assigned' ? `Issue 已指派给 ${(value.assignees || []).join('、')}，bot 不接手；取消指派后重新加开发标签才会开发。`
      : value.reason === 'app' ? '开发标签是 App 加的，要由人加上才会开发。' : '等有人加上开发标签。', 'muted'));
  // revision_requests and revision_deferred are no longer written (#1104); tasks recorded before that still show them.
  } else if (value.type === 'revision_requests') {
    title.textContent = '修订请求';
    const list = element('ul');
    for (const r of value.requests || []) { const li = element('li'); li.append(`${r.author_type === 'Bot' ? '其他机器人' : '成员'} ${r.author} 的`, link(r.url || '', r.type === 'review' ? '检视' : r.type === 'review_comment' ? '行内评论' : '评论')); list.append(li); }
    add(element('p', '检视采纳了这些修改请求，核对作者后据此修订 PR。', 'muted'), list);
  } else if (value.type === 'revision_deferred') { title.textContent = '修订顺延'; add(element('p', value.detail || '', 'muted')); }
  else if (value.type === 'restart_attempt') { title.textContent = '重新开始一次尝试'; add(element('p', '中断的工作目录保留，新的尝试使用新目录。', 'muted')); }
  else if (value.type === 'dispatch') { title.textContent = value.relation === 'continued' ? 'Manager 续接更新' : 'Manager 新建任务'; add(element('p', value.reason || value.detail || '', 'say')); }
  else if (value.type === 'review_update') {
    title.textContent = '接收更新';
    const what = updateCaption(value), line = element('p', '', 'say');
    line.append(value.actor ? `@${value.actor} ` : '', value.url ? link(value.url, what) : what);
    add(line);
  } else if (value.type === 'workspace_chosen') { title.textContent = '工作区'; meta.prepend(badge(value.decided_by === 'system' ? '系统选择' : '自选', 'info')); add(element('p', value.detail || '', 'say')); }
  else if (value.type === 'head_moved') { title.textContent = 'PR 有新提交'; add(element('p', value.detail || `${shortSha(value.previous_head)} → ${shortSha(value.current_head)}`, 'say')); }
  else if (value.type === 'publication_decision') { title.textContent = decisionCaption(value); meta.prepend(badge('发布决定', 'info')); add(element('p', value.detail || '', 'say')); }
  else if (value.type === 'continued') { title.textContent = `第 ${value.round} 轮`; meta.prepend(badge('续接', 'info')); add(element('p', value.detail || '', 'say')); }
  else if (value.type === 'runtime_fault') { title.textContent = '运行故障'; add(element('p', value.message || '', 'muted')); if (value.where) add(collapsible('出错位置', value.where)); }
  else if (value.type === 'agent_failure') { title.textContent = '执行进程失败'; add(element('p', value.detail || '执行进程没有给出原因。', 'say')); if (value.error) add(element('p', '错误码 ' + value.error, 'muted')); }
  else { title.textContent = value.type === 'tool' ? (stepToolLabels[value.name] || ('工具 ' + value.name)) : '记录'; add(element('pre', log.content, 'output')); }
  return item;
}
