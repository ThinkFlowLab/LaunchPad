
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
