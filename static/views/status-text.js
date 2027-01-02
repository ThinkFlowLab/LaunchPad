// Task process and project computer views. Loaded after app.js and reuses its helpers ($, api, element, state, states, timestamp).
const terminalStates = ['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded', 'failed'];
const kindLabels = { 'review.issue': '检视 Issue', 'review.pr': '检视 PR', 'development.issue': '开发 Issue', 'development.pr': '跟进 bot PR', 'release.observe': 'CI 观察', 'release.notes': '发行说明', 'actions.failures': 'Actions 失败分析',
  'workflow.issue': '通用回复 Issue', 'workflow.pr': '通用回复 PR', 'task.request': '普通任务', 'task.development': '开发任务' };
// HTML a GitHub body can hold. Other words in angle brackets, such as `Array<string>`, are text.
const cardTags = /<\/?(?:details|summary|br|hr|p|div|span|img|picture|source|video|a|b|i|em|strong|del|ins|sub|sup|kbd|code|pre|center|blockquote|h[1-6]|[uo]l|li|table|thead|tbody|t[rdh])(?:\s[^<>]*)?\/?>/gi;
/**
 * The text of a card, a row or a heading: one plain line. Questions, summaries and titles come from a model or from GitHub
 * with Markdown in them, often cut off in the middle of a mark, so the marks go and the words stay; a task nobody named is
 * stored as its work type, `development.issue #5`. The result is only ever set as text, never parsed as HTML; a whole
 * document is rendered by renderManagementMarkdown instead.
 */
function cardText(value) {
  const kept = [], keep = text => `\uE000${kept.push(text) - 1}\uE001`;
  return String(value ?? '').replace(/[\uE000\uE001]/g, '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    // Code is kept as it was written, stars and brackets too; so is an escaped mark. A back quote left over is half of a pair.
    .replace(/```[\w-]*\n([\s\S]*?)```|(`+)([^`]+)\2|\\([*_`~#[\]])/g, (_, block, mark, code, escaped) => keep((block ?? code ?? escaped).trim()))
    .replace(/`+/g, '')
    .replace(cardTags, ' ').replace(/<(https?:[^\s<>]+)>/g, '$1')
    .replace(/!?\[([^\][]*)\]\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"]*")?(?:\)|$)/g, '$1')
    .replace(/(^|\n)[ \t]*(?:>[ \t]?)+/g, '$1')
    .replace(/(^|\n)[ \t]*[-*+][ \t]+(?:\[[ xX]\][ \t]+)?/g, '$1· ')
    .replace(/(^|\n)[ \t]*#{1,6}[ \t]+/g, '$1').replace(/(\s)#{2,6}[ \t]+/g, '$1')
    .replace(/(^|\s)(?:-{3,}|\*{3,}|_{3,})(?=\s|$)/g, '$1').replace(/\|(?:\s*:?-{2,}:?\s*\|)+/g, '')
    // `src/**/a.ts`, `2 * 3`, `snake_case` and `__init__.py` are not emphasis.
    .replace(/~~/g, '').replace(/(^|[^/])\*\*(?!\/)/g, '$1')
    .replace(/(^|[^\w/*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?![\w/*])/g, '$1$2')
    .replace(/(^|[^\w/])(__?)([^\s_](?:[^_\n]*[^\s_])?)\2(?![\w/(]|\.\w)/g, '$1$3')
    .replace(/\b(review|development|workflow)\.(issue|pr)(?=\s+#\d)/g, kind => kindLabels[kind])
    .replace(/\uE000(\d+)\uE001/g, (_, index) => kept[index]).replace(/\s+/g, ' ').trim().replace(/^· /, '');
}
// How long, in the words of `waitedFor`, for a length the server gives in hours such as 1369.4.
function hoursText(hours) {
  const minutes = Math.round(Number(hours) * 60);
  if (!Number.isFinite(minutes) || minutes < 1) return '少于 1 分钟';
  const days = Math.floor(minutes / 1440), rest = Math.floor(minutes % 1440 / 60), left = minutes % 60;
  return [days && `${days} 天`, rest && `${rest} 小时`, !days && left && `${left} 分钟`].filter(Boolean).join(' ');
}
/** A pull request past its high-risk limit. How old it is stands in the hint: the card's own waiting time counts from the last activity. */
function highRiskStaleBadge(pr) {
  const mark = badge('高风险滞留', 'danger'), age = Number(pr.age_hours);
  const since = pr.age_hours != null && Number.isFinite(age) ? `PR 已开放 ${hoursText(age)}，超过高风险 PR 的 ${pr.high_risk_sla_hours || 24} 小时处理期限` : `超过高风险 PR 的 ${pr.high_risk_sla_hours || 24} 小时处理期限`;
  mark.title = [since, ...(Array.isArray(pr.high_risk_reasons) ? pr.high_risk_reasons : [])].join('；');
  return mark;
}
function humanTaskTitle(item) {
  const raw = cardText(item?.summary);
  const kind = String(item?.kind || '').trim();
  const bareKind = /^(review\.(?:pr|issue)|development\.(?:pr|issue)|workflow\.(?:pr|issue)|task\.(?:request|development))(?:\s+#(\d+))?$/.exec(raw);
  if (bareKind) {
    const label = own(kindLabels, bareKind[1]) || bareKind[1];
    return bareKind[2] ? `${label} #${bareKind[2]}` : label;
  }
  if (raw) return raw;
  const fallbackLabel = own(kindLabels, kind);
  return fallbackLabel ? `${fallbackLabel}${item?.object_number ? ' #' + item.object_number : ''}` : `任务 ${shortId(item?.id ?? item?.task_id)}`;
}
const modeLabels = { 'review.issue': '检视', 'review.pr': '检视', 'development.issue': '开发', 'development.pr': '跟进' };
const phaseLabels = { prepare: '准备工作区', model: '模型执行', validate: '测试验证', acceptance: '独立验收', publish: '发布', done: '完成' };
const own = (map, key) => Object.hasOwn(map, key) ? map[key] : undefined;
const harnessNames = { pi: 'Pi', native: 'Native', process: 'Process', acp: 'ACP', claude_code: 'Claude Code', codex: 'Codex', antigravity_cli: 'Antigravity CLI', icode: 'iCode', workswarm: 'WorkSwarm' };
const harnessName = id => own(harnessNames, id) || id || '—';
const builtinRoleIds = new Set(['manager', 'dev', 'test', 'reviewer', 'ux', 'qa']);
const roleLabel = (id, name) => name || id;
const acceptanceLabels = { pass: '通过', pass_with_issues: '带问题通过', return: '退回修改', insufficient_evidence: '证据不足', needs_human: '需要人决定' };
const shortId = value => value ? String(value).slice(0, 12) : '—';
const mutedLine = text => element('p', text, 'muted');
// A task goal can quote a GitHub body (a review's goal holds the PR description): its line breaks stay, and HTML comments
// such as the bot's hidden markers, which GitHub never shows, are left out. A comment the stored goal cut off ends the text.
const goalText = text => String(text ?? '').replace(/<!--[\s\S]*?(?:-->|$)/g, '').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
const publicationLabels = { comment: '总结评论', review: '行内检视（COMMENT）', label: '标签', branch: 'bot 分支', pull_request: 'PR' };
const publicationStates = { sent: ['已发布', 'success'], pending: ['待发布', 'info'], inflight: ['发布中', 'info'], unknown: ['结果待确认', 'warning'], recheck: ['重试前再查一次', 'info'] };
const emptyRepositoryMessage = '仓库还没有提交；默认分支出现提交后会自动继续。';
const preemptedMessage = '被更高优先级任务抢占，保留原排队序号、不消耗重试';
function taskErrorText(code) { return code === 'repository_has_no_commit' ? emptyRepositoryMessage : code === 'preempted_by_priority' ? preemptedMessage : code; }
// The cause says whose move it is (a passing outage, a GitHub setting, the bot itself); the code stays for searching logs.
function faultSummary(code, cause) { return code === 'repository_has_no_commit' || !cause ? taskErrorText(code) : `${cause.label}（${code}）`; }
// What a project computer's fault code means.
const environmentErrors = {
  manager_unavailable: '连不上虚拟电脑管理服务（manager）', recovery_failed: '容器停止后没能恢复', provision_failed: '创建虚拟电脑失败',
  operation_failed: '操作中途失败，电脑已停止', reset_interrupted: '重置被 manager 重启打断，需要再次重置', runner_not_ready: '容器启动后 runner 没有就绪',
  approved_image_missing: '找不到批准的项目镜像', image_build_failed: '软件包镜像构建失败', docker_operation_failed: 'Docker 拒绝了操作',
  docker_protocol_failed: 'Docker 返回了无法识别的内容', container_not_stopped: '容器没能停止', container_missing: '容器不存在',
  resource_ownership_mismatch: '同名容器、卷或网络不属于这个部署', recovery_required: '容器在命令执行中重启', runner_failed: 'runner 执行请求失败',
  runner_protocol_failed: 'runner 返回了无法识别的内容', environment_not_ready: '电脑还没有就绪', unauthorized: 'manager 拒绝了控制面的内部令牌' };
// Where each code's cause is written down: the control plane logs a manager it cannot reach; a refused internal token is
// logged by neither side; everything else comes from the manager.
const environmentFaultCause = {
  manager_unavailable: '原因见控制面日志：docker compose -p bot logs bot',
  unauthorized: 'bot 和 manager 读到的内部令牌不一致（两边日志都不记录这种拒绝）：检查共用的 internal-keys 卷里的 manager.token，然后重启 bot 和 manager' };
function environmentFault(code) { return code ? `${environmentErrors[code] || '未归类的故障'}（${code}）。${environmentFaultCause[code] || '原因见日志：docker compose -p bot logs manager bot'}` : null; }
function taskState(task) { return task.status === 'waiting_configuration' && task.error_code === 'repository_has_no_commit' ? badge('仓库还没有提交', 'warning') : state(task.status); }

