// Unified Project Automation Rules table, deterministic script studio, SDK contract viewer,
// 7-day dry-run preview, inline revision Diff & rollback, and unified run ledger.
// Rendered inside #/projects/:id/automation (reusing /api/management queries & commands).

const AUTOMATION_WEBHOOK_EVENT_SET = new Set([
  'workflow_run',
  'workflow_job',
  'status',
  'check_run',
  'board_data.uploaded',
]);

const AUTOMATION_EVENT_GROUPS = [
  ['CI 与外部事件（Webhook / 看板数据）', [
    ['workflow_run', 'GitHub Actions Workflow 完成（workflow_run）'],
    ['workflow_job', 'GitHub Actions Job 完成（workflow_job）'],
    ['status', 'Commit Status 提交状态更新（status）'],
    ['check_run', 'Check Run 检查完成（check_run）'],
    ['board_data.uploaded', '公开看板数据写入（board_data.uploaded）'],
  ]],
  ['Issue 事件', [
    ['issue.opened', 'Issue 打开（issue.opened）'],
    ['issue.updated', 'Issue 更新或评论（issue.updated）'],
    ['issue.mention', 'Issue 提及 bot（issue.mention）'],
    ['issue.labeled', 'Issue 加标签（issue.labeled）'],
    ['issue.linked_pull_request', 'Issue 关联 PR 打开（issue.linked_pull_request）'],
  ]],
  ['PR 事件', [
    ['pull_request.opened', 'PR 打开或 Ready（pull_request.opened）'],
    ['pull_request.synchronize', 'PR 推送新提交（pull_request.synchronize）'],
    ['pull_request.updated', 'PR 讨论或检视更新（pull_request.updated）'],
    ['pull_request.mention', 'PR 提及 bot（pull_request.mention）'],
    ['pull_request.labeled', 'PR 加标签（pull_request.labeled）'],
    ['pull_request.checks_failed', 'PR 检查失败（pull_request.checks_failed）'],
    ['pull_request.conflicted', 'bot PR 合并冲突（pull_request.conflicted）'],
    ['pull_request.patrol', 'bot PR 内部巡检（pull_request.patrol）'],
  ]],
  ['检视、Actions 与定时事件', [
    ['review.published', '检视发布（review.published）'],
    ['development.stopped', '开发停下（development.stopped）'],
    ['development.continuation', '开发续接（development.continuation）'],
    ['actions.run_failed', '默认分支/标签 Actions 失败（actions.run_failed）'],
    ['release.manual', '手动发版本（release.manual）'],
    ['schedule.due', '定时任务到期（schedule.due）'],
  ]],
];

const eventTriggerTypeLabels = Object.fromEntries(
  AUTOMATION_EVENT_GROUPS.flatMap(([, items]) => items),
);

const AUTOMATION_EVENT_SHORT_LABELS = {
  workflow_run: '工作流完成',
  workflow_job: '作业完成',
  status: '提交状态更新',
  check_run: '检查运行完成',
  'board_data.uploaded': '看板数据写入',
  'issue.opened': 'Issue 打开',
  'issue.updated': 'Issue 更新',
  'issue.mention': 'Issue 提及',
  'issue.labeled': 'Issue 加标签',
  'issue.linked_pull_request': '关联 PR 打开',
  'pull_request.opened': 'PR 打开',
  'pull_request.synchronize': 'PR 推送',
  'pull_request.updated': 'PR 讨论',
  'pull_request.mention': 'PR 提及',
  'pull_request.labeled': 'PR 加标签',
  'pull_request.checks_failed': 'PR 检查失败',
  'pull_request.conflicted': 'bot PR 冲突',
  'pull_request.patrol': 'bot PR 巡检',
  'review.published': '检视发布',
  'development.stopped': '开发停下',
  'development.continuation': '开发续接',
  'actions.run_failed': 'Actions 失败',
  'release.manual': '手动发版本',
  'schedule.due': '定时检查',
};

const eventTriggerActionModeLabels = {
  task: '确定性 AI 任务（task）',
  script: '确定性脚本（script · 0 LLM）',
  dispatch_ai: 'AI 事件分派（dispatch_ai）',
  ignore: '静默忽略（ignore）',
};

const AUTOMATION_ACTION_MODE_SHORT = {
  task: 'AI 任务',
  script: '确定性脚本',
  dispatch_ai: 'AI 分派',
  ignore: '静默忽略',
};

const AUTOMATION_RULE_ORIGIN_LABELS = {
  builtin: '内置预置',
  migrated_standing: '常设迁移',
  suggested: '离线建议',
  custom: '自定义',
};

const AUTOMATION_DISPATCH_ACTION_LABELS = {
  create: '新建任务（create）',
  continue: '续接任务（continue）',
  continue_active: '仅续接进行中任务（continue_active）',
  continue_or_create: '有则续接否则新建（continue_or_create）',
  ignore: '静默忽略（ignore）',
};

const eventTriggerWriteTierLabels = {
  none: '只读（无 GitHub 写入）',
  read: '只读（无 GitHub 写入）',
  comment: '可评论',
  issue: '可提 Issue',
  develop: '可开 PR',
  merge: '可合并',
};

const AUTOMATION_WRITE_TIER_RANK = {
  none: 0,
  read: 0,
  comment: 1,
  issue: 2,
  develop: 3,
  merge: 4,
};

const eventTriggerCapabilityLabels = {
  review: '发布正式检视（review）',
  pull_request: '改代码并开 bot PR（pull_request）',
  actions_rerun: '重跑失败 Actions（actions_rerun）',
  workflow_dispatch: '受控触发指定 Workflow（workflow_dispatch）',
  board_data: '受窄写入公开看板数据（board_data）',
};

const eventTriggerSelfHealLabels = {
  auto_apply: '自动自愈生效（支持一键回滚）',
  propose_only: '仅留存候选修订（人工审批）',
  disabled: '禁止自愈改写',
};

const eventTriggerRunStatusLabels = {
  created: '已创建任务',
  continued: '已续接任务',
  script_done: '脚本已完成',
  script_skipped: '脚本已跳过',
  script_escalated: '脚本升级任务',
  script_failed_fallback: '脚本失败兜底任务',
  dispatched_ai: '已转 AI 事件分派',
  ignored: '已静默忽略',
  skipped_script: '脚本已忽略',
  skipped_script_error_folded: '脚本同错已折叠跳过',
  skipped_script_error_circuit_open: '脚本报错超限已熔断跳过',
  skipped_bot_dispatched: '已防递归跳过（AI 自身触发）',
  skipped_cooldown: '冷却期跳过',
  skipped_budget: '每日预算耗尽跳过',
  skipped_overlap: '并发重叠跳过',
  skipped_dev_active: '已有进行中开发跳过',
  skipped_disabled: '项目已停用跳过',
  skipped_auth: '服务身份授权异常跳过',
  skipped_no_pr: '未关联 PR 跳过',
  decided: 'AI 分派已决策',
  filtered: '事件已过滤',
  failed: '执行失败',
};

const EVENT_TRIGGER_SCRIPT_MAX_BYTES = 16384;
const EVENT_TRIGGER_ACTION_SCRIPT_MAX_BYTES = 32768;

const eventTriggerScriptDecisionLabels = {
  match: ['脚本命中', 'et-decision-match'],
  ignore: ['脚本忽略', 'et-decision-ignore'],
  unknown: ['脚本未知（交 AI 诊断）', 'et-decision-unknown'],
  error: ['脚本报错', 'et-decision-error'],
  done: ['脚本完成', 'et-decision-match'],
  skip: ['脚本跳过', 'et-decision-ignore'],
  escalate: ['脚本升级 dev', 'et-decision-unknown'],
};

function isAutomationWebhookEvent(ev) {
  return AUTOMATION_WEBHOOK_EVENT_SET.has(String(ev || ''));
}

function eventTriggerUtf8Bytes(text) {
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

function eventTriggerCanonicalEventType(ev) {
  if (ev === 'workflow_run') return 'workflow_run.completed';
  if (ev === 'workflow_job') return 'workflow_job.completed';
  if (ev === 'check_run') return 'check_run.completed';
  return String(ev || 'workflow_run.completed');
}

function eventTriggerSchemaFieldType(def) {
  if (!def || typeof def !== 'object') return 'any';
  if (Array.isArray(def.enum) && def.enum.length) return def.enum.map(v => JSON.stringify(v)).join(' | ');
  if (Array.isArray(def.type)) return def.type.join(' | ');
  if (def.type === 'array') return (def.items ? eventTriggerSchemaFieldType(def.items) : 'any') + '[]';
  return String(def.type || 'any');
}

function automationTierRank(tier) {
  return AUTOMATION_WRITE_TIER_RANK[String(tier || 'none')] ?? 0;
}

function automationRequiredTierForGrant(grant) {
  let rank = automationTierRank(grant?.github_write_tier || 'none');
  const caps = Array.isArray(grant?.capabilities) ? grant.capabilities : [];
  if (caps.includes('review')) rank = Math.max(rank, AUTOMATION_WRITE_TIER_RANK.comment);
  if (caps.includes('actions_rerun')) rank = Math.max(rank, AUTOMATION_WRITE_TIER_RANK.issue);
  if (caps.includes('pull_request') || caps.includes('workflow_dispatch')) rank = Math.max(rank, AUTOMATION_WRITE_TIER_RANK.develop);
  const reverse = ['none', 'comment', 'issue', 'develop', 'merge'];
  return reverse[rank] || 'none';
}

function evaluateAutomationDoubleCap(projectCeiling, actorTier, grant) {
  const effectiveProject = projectCeiling || 'read';
  const effectiveActor = actorTier || 'read';
  const requested = grant?.github_write_tier || 'none';
  const required = automationRequiredTierForGrant(grant);
  const reqRank = automationTierRank(required);
  const projectRank = automationTierRank(effectiveProject);
  const actorRank = automationTierRank(effectiveActor);
  const exceedsProject = reqRank > projectRank;
  const exceedsActor = reqRank > actorRank;
  const allowed = !exceedsProject && !exceedsActor;
  const reqLabel = eventTriggerWriteTierLabels[required] || required;
  const projLabel = eventTriggerWriteTierLabels[effectiveProject] || effectiveProject;
  const actorLabel = eventTriggerWriteTierLabels[effectiveActor] || effectiveActor;
  let reason = null;
  if (exceedsProject && exceedsActor) {
    reason = `建议/声明写权限「${reqLabel} (${required})」同时超过项目上限「${projLabel} (${effectiveProject})」和当前操作人写档位「${actorLabel} (${effectiveActor})」，禁止保存或采纳。`;
  } else if (exceedsProject) {
    reason = `建议/声明写权限「${reqLabel} (${required})」超过项目上限「${projLabel} (${effectiveProject})」，请先调低权限或由管理员提升项目上限。`;
  } else if (exceedsActor) {
    reason = `建议/声明写权限「${reqLabel} (${required})」超过当前操作人自身 GitHub 写档位「${actorLabel} (${effectiveActor})」，请降低权限或由更高档位维护者操作。`;
  }
  return {
    allowed,
    requested_tier: requested,
    required_tier: required,
    project_ceiling: effectiveProject,
    actor_tier: effectiveActor,
    exceeds_project_ceiling: exceedsProject,
    exceeds_actor_tier: exceedsActor,
    reason_zh: reason,
  };
}

function formatTriggerPermissionText(tier, capabilities, actionMode) {
  if (actionMode === 'ignore') return '静默忽略（无写入权限）';
  if (actionMode === 'dispatch_ai') return '进入 AI 事件分派（由 task_type 最小权限模板与项目上限双重控制）';
  const t = eventTriggerWriteTierLabels[tier] || eventTriggerWriteTierLabels.none;
  const caps = (capabilities || []).map(c => eventTriggerCapabilityLabels[c] || c);
  return `GitHub 写档位：${t} (${tier || 'none'})；专项能力：${caps.length ? caps.join('、') : '无'}`;
}

function renderPermissionGrantBadges(permissions, permissionDisplay, actionMode) {
  const wrap = element('div', '', 'ar-perm-badges');
  if (actionMode === 'ignore') {
    wrap.append(element('span', '静默忽略 · 只读 (none)', 'ar-perm-chip ar-perm-tier-none'));
    return wrap;
  }
  if (actionMode === 'dispatch_ai') {
    wrap.append(element('span', 'AI 分派 · 按任务模板最小权限', 'ar-perm-chip ar-perm-tier-comment'));
    return wrap;
  }
  const tier = permissionDisplay?.github_write_tier || permissions?.github_write_tier || 'none';
  const eff = permissionDisplay?.effective_github_write_tier || tier;
  const caps = Array.isArray(permissionDisplay?.capabilities)
    ? permissionDisplay.capabilities
    : (Array.isArray(permissions?.capabilities) ? permissions.capabilities : []);
  const tierLabel = eventTriggerWriteTierLabels[tier] || tier;
  const chipText = eff !== tier
    ? `写档位：${tierLabel}（运行封顶：${eventTriggerWriteTierLabels[eff] || eff}）`
    : `写档位：${tierLabel} (${tier})`;
  wrap.append(element('span', chipText, `ar-perm-chip ar-perm-tier-${tier}`));
  if (caps.length) {
    for (const cap of caps) {
      wrap.append(element('span', eventTriggerCapabilityLabels[cap] || cap, 'ar-perm-chip ar-perm-cap'));
    }
  } else {
    wrap.append(element('span', '无专项能力', 'ar-perm-chip ar-perm-cap'));
  }
  return wrap;
}

function formatAutomationFilterSummary(ev, f = {}) {
  if (ev === 'board_data.uploaded') {
    return [f.path_prefix ? `目录前缀 ${f.path_prefix}/` : '全部路径', `来源 ${(f.sources || ['oidc']).join('/')}`].join(' · ');
  }
  if (ev === 'status') {
    return [
      f.context ? `Context: ${f.context}` : '全部 Context',
      f.state ? `状态: ${f.state}` : (f.states?.length ? `状态: ${f.states.join('/')}` : ''),
      f.branch ? `分支: ${f.branch}` : '',
    ].filter(Boolean).join(' · ') || '匹配全部 Commit Status';
  }
  if (ev === 'check_run') {
    return [
      f.check_name ? `Check: ${f.check_name}` : '全部 Check',
      f.branch ? `分支: ${f.branch}` : '',
      f.conclusions?.length ? `结论: ${f.conclusions.join('/')}` : '',
    ].filter(Boolean).join(' · ') || '匹配全部 Check Run';
  }
  if (ev === 'workflow_run' || ev === 'workflow_job') {
    return [
      f.workflow ? `Workflow: ${f.workflow}` : '全部 Workflow',
      f.job_name ? `Job: ${f.job_name}` : '',
      f.branch ? `分支: ${f.branch}` : '',
      f.conclusions?.length ? `结论: ${f.conclusions.join('/')}` : '',
      f.trigger_events?.length ? `来源事件: ${f.trigger_events.join('/')}` : '',
    ].filter(Boolean).join(' · ') || '匹配全部 Workflow';
  }
  const parts = [];
  if (Array.isArray(f.labels_any) && f.labels_any.length) parts.push(`含任一标签: ${f.labels_any.join(', ')}`);
  if (Array.isArray(f.labels_none) && f.labels_none.length) parts.push(`排除标签: ${f.labels_none.join(', ')}`);
  if (f.workflow) parts.push(`Workflow: ${f.workflow}`);
  if (f.branch) parts.push(`分支: ${f.branch}`);
  if (f.actor) parts.push(`触发人: ${f.actor}`);
  return parts.join(' · ') || '匹配该事件全部记录';
}

function eventTriggerScriptTemplate(ev) {
  if (ev === 'board_data.uploaded') {
    return [
      'function filter(event, helpers) {',
      '  const paths = helpers.arr(event.data.paths);',
      '  if (helpers.anyPathMatch(paths, ["**/heartbeat.json", "**/tmp/**"])) {',
      '    return { decision: "ignore", reason: "心跳或临时文件跳过" };',
      '  }',
      '  if (helpers.anyPathMatch(paths, ["**/summary.json", "**/results/**"])) {',
      '    return { decision: "match", reason: "命中核心评测数据上传", tags: ["board-data"] };',
      '  }',
      '  return { decision: "unknown", reason: "未覆盖目录结构，交 AI 任务分析并完善脚本" };',
      '}',
    ].join('\n');
  }
  if (ev === 'status') {
    return [
      'function filter(event, helpers) {',
      '  const ctx = helpers.str(event.data.context);',
      '  const state = helpers.lower(event.data.state);',
      '  if (state !== "success") {',
      '    return { decision: "ignore", reason: "Commit Status 非绿灯跳过" };',
      '  }',
      '  if (ctx === "Gate / Merge") {',
      '    return { decision: "match", reason: "命中门禁绿灯", tags: ["gate"] };',
      '  }',
      '  return { decision: "ignore", reason: "非目标 status context" };',
      '}',
    ].join('\n');
  }
  if (ev === 'check_run') {
    return [
      'function filter(event, helpers) {',
      '  const name = helpers.str(event.data.check_name);',
      '  const conclusion = helpers.lower(event.data.conclusion);',
      '  if (conclusion === "success" || conclusion === "skipped") {',
      '    return { decision: "ignore", reason: "检查通过或跳过" };',
      '  }',
      '  return { decision: "match", reason: "检查失败：" + name, tags: ["check-run"] };',
      '}',
    ].join('\n');
  }
  if (ev === 'workflow_job') {
    return [
      'function filter(event, helpers) {',
      '  const job = helpers.str(event.data.job_name);',
      '  const conclusion = helpers.lower(event.data.conclusion);',
      '  if (conclusion === "success" || conclusion === "skipped") {',
      '    return { decision: "ignore", reason: "作业已成功或跳过" };',
      '  }',
      '  if (conclusion === "failure" && helpers.includesAny(job, ["e2e", "bench", "release"])) {',
      '    return { decision: "match", reason: "关键作业失败需 AI 诊断", tags: ["job-failure"] };',
      '  }',
      '  return { decision: "unknown", reason: "非常规作业失败，交 AI 分析" };',
      '}',
    ].join('\n');
  }
  if (!isAutomationWebhookEvent(ev)) {
    return [
      'function filter(event, helpers) {',
      '  const labels = helpers.arr(event.data && event.data.labels);',
      '  if (labels.some(l => helpers.lower(l) === "wontfix")) {',
      '    return { decision: "ignore", reason: "带 wontfix 标签直接忽略" };',
      '  }',
      '  return { decision: "match", reason: "满足规则条件" };',
      '}',
    ].join('\n');
  }
  return [
    'function filter(event, helpers) {',
    '  const title = helpers.str(event.data.display_title || event.data.workflow_name);',
    '  const conclusion = helpers.lower(event.data.conclusion);',
    '  if (conclusion === "cancelled" || conclusion === "skipped") {',
    '    return { decision: "ignore", reason: "工作流已取消或跳过" };',
    '  }',
    '  if (conclusion === "failure" || helpers.includesAny(title, ["nightly", "bench"])) {',
    '    return { decision: "match", reason: "命中需要自动分析的工作流完成事件", tags: ["ci"] };',
    '  }',
    '  return { decision: "unknown", reason: "边界情况交 AI 任务诊断并建议完善脚本" };',
    '}',
  ].join('\n');
}

function eventTriggerActionScriptTemplate(ev) {
  if (ev === 'status') {
    return [
      'async function run(event, ctx) {',
      '  const d = event.data || {};',
      '  if (d.state !== "success") {',
      '    return { outcome: "skip", reason: "Commit status state is " + String(d.state || "unknown") + ", not success." };',
      '  }',
      '  const sha = ctx.helpers.str(d.head_sha || d.sha);',
      '  if (!sha) return { outcome: "skip", reason: "Missing commit SHA on status event." };',
      '  const repoFull = ctx.helpers.str(ctx.rule && ctx.rule.repository);',
      '  const slashIdx = repoFull.indexOf("/");',
      '  if (slashIdx <= 0 || slashIdx === repoFull.length - 1) {',
      '    return { outcome: "escalate", reason: "Invalid rule repository name: " + repoFull };',
      '  }',
      '  const owner = repoFull.slice(0, slashIdx);',
      '  const name = repoFull.slice(slashIdx + 1);',
      '  let openPrs = [];',
      '  let needSearchFallback = false;',
      '  const gqlQuery = [',
      '    "query($owner: String!, $name: String!) {",',
      '    "  repository(owner: $owner, name: $name) {",',
      '    "    pullRequests(states: [OPEN], first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {",',
      '    "      pageInfo { hasNextPage }",',
      '    "      nodes { number state isDraft headRefOid }",',
      '    "    }",',
      '    "  }",',
      '    "}",',
      '  ].join("\\n");',
      '  const gqlRes = await ctx.github.graphql(gqlQuery, { owner, name });',
      '  if (gqlRes.ok) {',
      '    const prConn = gqlRes.data && gqlRes.data.repository && gqlRes.data.repository.pullRequests;',
      '    const nodes = ctx.helpers.arr(prConn && prConn.nodes);',
      '    openPrs = nodes',
      '      .filter(pr => pr && pr.state === "OPEN" && !pr.isDraft && ctx.helpers.lower(pr.headRefOid) === ctx.helpers.lower(sha))',
      '      .map(pr => ({ number: pr.number, headSha: pr.headRefOid }));',
      '    if (openPrs.length === 0 && prConn && prConn.pageInfo && prConn.pageInfo.hasNextPage) {',
      '      needSearchFallback = true;',
      '    }',
      '  } else if (gqlRes.error === "github_proxy_graphql_forbidden") {',
      '    needSearchFallback = true;',
      '  } else {',
      '    return { outcome: "escalate", reason: "Failed to query open PRs for commit " + sha.slice(0, 8) + ": " + String(gqlRes.detail || gqlRes.error), hints: { sha, status: gqlRes.status, error: gqlRes.error } };',
      '  }',
      '  if (needSearchFallback) {',
      '    const searchQuery = "repo:" + repoFull + " is:pr is:open " + sha;',
      '    const searchRes = await ctx.github.read("GET", "/search/issues?q=" + encodeURIComponent(searchQuery) + "&per_page=10");',
      '    if (!searchRes.ok) {',
      '      return { outcome: "escalate", reason: "Failed to search open PRs for commit " + sha.slice(0, 8) + ": " + String(searchRes.detail || searchRes.error), hints: { sha, status: searchRes.status, error: searchRes.error } };',
      '    }',
      '    const items = ctx.helpers.arr(searchRes.data && searchRes.data.items);',
      '    const seen = {};',
      '    for (let i = 0; i < items.length; i++) {',
      '      const num = items[i] && Number(items[i].number);',
      '      if (!num || seen[num]) continue;',
      '      seen[num] = true;',
      '      const detailRes = await ctx.github.read("GET", "/pulls/" + num);',
      '      if (!detailRes.ok) return { outcome: "escalate", reason: "Failed to read PR #" + num + ": " + String(detailRes.detail || detailRes.error) };',
      '      const detail = detailRes.data || {};',
      '      const headSha = ctx.helpers.str(detail.head && detail.head.sha);',
      '      if (detail.state === "open" && !detail.draft && ctx.helpers.lower(headSha) === ctx.helpers.lower(sha)) {',
      '        openPrs.push({ number: num, headSha });',
      '      }',
      '    }',
      '    if (openPrs.length === 0 && items.length === 0) {',
      '      const prsRes = await ctx.github.read("GET", "/commits/" + sha + "/pulls?per_page=10");',
      '      if (!prsRes.ok) return { outcome: "escalate", reason: "Failed to list PRs for commit " + sha.slice(0, 8) + ": " + String(prsRes.detail || prsRes.error), hints: { sha, status: prsRes.status } };',
      '      openPrs = ctx.helpers.arr(prsRes.data)',
      '        .filter(pr => pr && pr.state === "open" && !pr.draft && ctx.helpers.lower(pr.head && pr.head.sha) === ctx.helpers.lower(sha))',
      '        .map(pr => ({ number: pr.number, headSha: pr.head && pr.head.sha }));',
      '    }',
      '  }',
      '  if (openPrs.length === 0) return { outcome: "skip", reason: "No open non-draft PR found for commit " + sha.slice(0, 8) + "." };',
      '  if (openPrs.length > 1) return { outcome: "escalate", reason: "Multiple open PRs share commit " + sha.slice(0, 8) + "; needs human or dev inspection.", hints: { pr_numbers: openPrs.map(p => p.number) } };',
      '  const pr = openPrs[0];',
      '  const mergeRes = await ctx.github.write({',
      '    method: "PUT",',
      '    path: "/pulls/" + pr.number + "/merge",',
      '    key: "gate-merge-pr-" + pr.number + "-" + sha,',
      '    body: { sha, merge_method: "squash" },',
      '  });',
      '  if (!mergeRes.ok) return { outcome: "escalate", reason: "Merge failed for PR #" + pr.number + ": " + String(mergeRes.detail || mergeRes.error), hints: { pr_number: pr.number, sha, error: mergeRes.error } };',
      '  return { outcome: "done", summary: (mergeRes.dry_run ? "[dry-run] Would merge PR #" : "Merged/enqueued PR #") + pr.number + " at " + sha.slice(0, 8), data: { pr_number: pr.number, sha, via: mergeRes.data && mergeRes.data.via ? mergeRes.data.via : "merge", dry_run: !!mergeRes.dry_run } };',
      '}',
    ].join('\n');
  }
  if (!isAutomationWebhookEvent(ev)) {
    return [
      'async function run(event, ctx) {',
      '  const d = event.data || {};',
      '  const num = Number(d.object_number || d.number || 0);',
      '  if (!num) return { outcome: "skip", reason: "未找到关联 Issue/PR 编号" };',
      '  const labels = ctx.helpers.arr(d.labels).map(l => ctx.helpers.lower(l));',
      '  if (labels.includes("wontfix") || labels.includes("duplicate")) {',
      '    return { outcome: "skip", reason: "已标记终态标签，无需自动处理" };',
      '  }',
      '  const res = await ctx.github.write({',
      '    method: "POST",',
      '    path: "/issues/" + num + "/labels",',
      '    key: "triage-label-" + num + "-" + event.dedup_key,',
      '    body: { labels: ["needs-triage"] },',
      '  });',
      '  if (!res.ok) return { outcome: "escalate", reason: "打标签失败：" + String(res.detail || res.error) };',
      '  return { outcome: "done", summary: "已为 #" + num + " 自动添加 needs-triage 标签" };',
      '}',
    ].join('\n');
  }
  return [
    'async function run(event, ctx) {',
    '  const d = event.data || {};',
    '  ctx.log("info", "Received event " + event.event_type, { dedup_key: event.dedup_key });',
    '  const conclusion = ctx.helpers.lower(d.conclusion || d.state);',
    '  if (conclusion === "success" || conclusion === "skipped") {',
    '    return { outcome: "skip", reason: "事件结论为 " + conclusion + "，跳过处理" };',
    '  }',
    '  return { outcome: "escalate", reason: "需要 dev 排查：" + String(d.check_name || d.workflow_name || event.event_type) };',
    '}',
  ].join('\n');
}

function renderSdkContractView(doc) {
  const wrap = element('div', '', 'ar-sdk-grid');
  if (!doc || typeof doc !== 'object') {
    wrap.append(note('暂无 SDK 契约内容。'));
    return wrap;
  }
  const entrySig = doc.runtime?.entry_signature || doc.entry_signature || doc.signature || doc.entry?.signature;
  if (entrySig) {
    const sig = element('div', '', 'ar-sdk-item');
    sig.append(element('strong', '脚本入口签名'), element('code', String(entrySig), 'et-code-chip'));
    if (doc.runtime?.engine) sig.append(element('span', String(doc.runtime.engine), 'muted'));
    wrap.append(sig);
  }
  if (doc.limits && typeof doc.limits === 'object') {
    const lim = element('div', '', 'ar-sdk-item');
    lim.append(
      element('strong', '沙箱硬限额（QuickJS WASM）'),
      element('span', Object.entries(doc.limits).map(([k, v]) => `${k}: ${v}`).join(' · '), 'muted'),
    );
    wrap.append(lim);
  }
  if (Array.isArray(doc.methods) && doc.methods.length) {
    const mBox = element('div', '', 'ar-sdk-item');
    mBox.append(element('strong', '受控宿主方法'));
    for (const m of doc.methods) {
      mBox.append(element('div', `${m.signature || m.name || ''} — ${m.description || ''}`, 'muted'));
    }
    wrap.append(mBox);
  }
  const hostApis = doc.ctx_sdk || doc.host_api || doc.ctx || doc.api || null;
  if (hostApis && typeof hostApis === 'object') {
    const apiBox = element('div', '', 'ar-sdk-item');
    apiBox.append(element('strong', '受控宿主能力（ctx）'));
    const appendApi = (prefix, obj) => {
      for (const [k, v] of Object.entries(obj)) {
        const keyName = prefix ? `${prefix}.${k}` : `ctx.${k}`;
        if (!v || typeof v !== 'object') {
          apiBox.append(element('div', `${keyName} — ${String(v ?? '')}`, 'muted'));
          continue;
        }
        if (Array.isArray(v.methods) && v.methods.length) {
          const desc = v.description ? `：${v.description}` : '';
          apiBox.append(element('div', `${keyName}${desc}`, 'muted'));
          const chipRow = element('div', '', 'et-chip-row');
          for (const hm of v.methods) {
            const label = hm.returns ? `${hm.name} -> ${hm.returns}` : String(hm.name || hm.signature || '');
            chipRow.append(element('code', label, 'et-code-chip'));
          }
          apiBox.append(chipRow);
          continue;
        }
        if (v.signature || v.description || v.security_enforcement || v.returns) {
          const sigText = v.signature ? String(v.signature) : keyName;
          const desc = v.security_enforcement || v.description || v.dry_run_behavior || v.returns || '';
          const row = element('div', '', 'ar-sdk-method');
          row.append(element('code', sigText, 'et-code-chip'));
          if (desc) row.append(element('span', String(desc), 'muted'));
          apiBox.append(row);
        } else if (!Array.isArray(v)) {
          appendApi(keyName, v);
        }
      }
    };
    appendApi('', hostApis);
    wrap.append(apiBox);
  }
  const outcomes = Array.isArray(doc.return_contract?.outcomes)
    ? doc.return_contract.outcomes
    : (Array.isArray(doc.outcomes) ? doc.outcomes : []);
  const semantics = doc.return_contract?.semantics && typeof doc.return_contract.semantics === 'object'
    ? doc.return_contract.semantics
    : null;
  if (outcomes.length) {
    const outBox = element('div', '', 'ar-sdk-item');
    outBox.append(element('strong', '返回值三态（outcome）'));
    for (const o of outcomes) {
      if (typeof o === 'string') {
        const desc = semantics?.[o] ? `${o} — ${semantics[o]}` : o;
        outBox.append(element('div', desc, 'muted'));
      } else {
        outBox.append(element('div', `${o.outcome || o.name}: ${o.description || ''}`, 'muted'));
      }
    }
    wrap.append(outBox);
  }
  const forbidden = doc.forbidden_apis || doc.forbidden;
  if (Array.isArray(forbidden) && forbidden.length) {
    const forb = element('div', '', 'ar-sdk-item');
    forb.append(element('strong', '禁用 API（编译/运行期拦截）'), element('code', forbidden.join(', '), 'et-code-chip'));
    wrap.append(forb);
  }
  const rawFold = document.createElement('details');
  rawFold.append(element('summary', '展开完整 SDK 契约 JSON'), element('pre', JSON.stringify(doc, null, 2), 'asg-snippet'));
  wrap.append(rawFold);
  return wrap;
}

function renderUnifiedAutomationRules(panel, ctx) {
  const { project, read, command, busy, invalidate, active } = ctx;
  const host = element('section', '', 'event-trigger-panel');
  host.setAttribute('data-testid', 'event-triggers-section');
  panel.append(host);

  let rulesData = null;
  let runsData = null;
  let boardRules = [];
  let canWriteConfig = ctx.canWriteConfig !== false;
  let canManageSchedules = ctx.canManageSchedules !== false;
  let actorWriteTier = ctx.actorWriteTier || 'read';
  let projectCeiling = ctx.projectCeiling || 'read';
  const filters = { origin: '', mode: '', state: '' };
  let editing = null;
  let flash = '';
  let loadErr = '';
  let seq = 0;
  let sdkDocCache = null;
  let sdkDocInflight = null;

  const loadAutomationScriptSdk = async () => {
    if (sdkDocCache) return sdkDocCache;
    if (!sdkDocInflight) {
      sdkDocInflight = api('/api/events/automation-script-sdk')
        .then(doc => {
          sdkDocCache = doc;
          return doc;
        })
        .finally(() => {
          sdkDocInflight = null;
        });
    }
    return sdkDocInflight;
  };

  const parseCsv = raw => String(raw || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean);

  const canEditRule = item => {
    const isWh = isAutomationWebhookEvent(item?.spec?.event || item?.event_type);
    return isWh ? (canWriteConfig && canManageSchedules) : canWriteConfig;
  };

  const canToggleRule = item => {
    const isWh = isAutomationWebhookEvent(item?.spec?.event || item?.event_type);
    return isWh ? canManageSchedules : canWriteConfig;
  };

  const canDeleteRule = item => {
    if (!item || item.rule_origin === 'builtin') return false;
    const isWh = isAutomationWebhookEvent(item?.spec?.event || item?.event_type);
    return isWh ? canManageSchedules : (canWriteConfig && canManageSchedules);
  };

  const canManageScriptRevisions = () => canWriteConfig && canManageSchedules;

  const load = async (msg = '') => {
    const id = ++seq;
    flash = msg;
    loadErr = '';
    try {
      const [tr, rn, br] = await Promise.all([
        read('list_automation_rules', { limit: 100 }),
        read('list_automation_runs', { limit: 30 }),
        api(`/api/repositories/${encodeURIComponent(project)}/board/task-data-rules`).catch(() => ({ rules: [] })),
      ]);
      if (!active() || id !== seq) return;
      rulesData = tr || { rules: [] };
      runsData = rn || { runs: [] };
      boardRules = Array.isArray(br?.rules) ? br.rules : [];
      if (typeof tr?.can_write_config === 'boolean') canWriteConfig = tr.can_write_config;
      if (typeof tr?.can_manage_schedules === 'boolean') canManageSchedules = tr.can_manage_schedules;
      if (tr?.actor_write_tier) actorWriteTier = tr.actor_write_tier;
      if (tr?.project_capability_ceiling) projectCeiling = tr.project_capability_ceiling;
      ctx.onCapabilities?.({ canWriteConfig, canManageSchedules, actorWriteTier, projectCeiling });
      draw();
    } catch (err) {
      if (!active() || id !== seq) return;
      if (invalidate(err)) return;
      loadErr = readErrorText(err);
      draw();
    }
  };

  const populateScriptRevisionsInto = (box, item, { onApplied = null } = {}) => {
    box.replaceChildren(element('p', '正在加载脚本版本历史与变更 Diff…', 'muted'));
    void read('list_event_trigger_script_revisions', { trigger_id: item.id, limit: 30 }).then(data => {
      if (!active() || box.isConnected === false) return;
      box.replaceChildren();
      const revs = Array.isArray(data?.revisions) ? data.revisions : [];
      if (!revs.length) {
        box.append(note('暂无脚本修订历史。保存或自愈脚本后，将自动记录每次源码 Diff 并支持一键回滚。'));
        return;
      }
      if (!canManageScriptRevisions()) {
        box.append(note('当前账号缺少脚本版本回滚/审批权限（需同时具备 config.write 与 schedules.manage），版本历史与 Diff 仅供查看。'));
      }
      for (const rev of revs) {
        const cardEl = element('div', '', 'et-dryrun-sample');
        cardEl.dataset.revisionId = rev.id;
        if (rev.script_revision != null) cardEl.dataset.scriptRevision = String(rev.script_revision);
        const badgeLabel = { manual: '手动保存', auto_heal: '自动自愈', proposal: '候选修订', rollback: '一键回滚' }[rev.source_kind] || rev.source_kind;
        const head = element('div', '', 'et-chip-row');
        head.append(
          element('strong', rev.script_revision != null ? `v${rev.script_revision}` : '候选'),
          element('span', badgeLabel, 'badge'),
          ...(rev.script_revision === item.script_revision ? [element('span', '当前生效', 'et-decision-badge et-decision-match')] : []),
          element('span', rev.created_at ? timestamp(rev.created_at) : '', 'muted'),
        );
        if (rev.source_task_id) {
          head.append(consoleLink(`#/tasks/${encodeURIComponent(rev.source_task_id)}`, `来源任务 ${rev.source_task_id.slice(0, 8)}`));
        }
        const actionsRow = element('div', '', 'actions');
        if (rev.script_revision != null && rev.script_revision !== item.script_revision) {
          const rbBtn = button(`一键回滚到 v${rev.script_revision}`, async () => {
            if (!canManageScriptRevisions() || busy()) return;
            if (!await askConfirm({
              title: `回滚「${item.name}」的确定性脚本到 v${rev.script_revision}？`,
              body: ['回滚仅替换脚本源码并生成新版本记录，不会改动规则的权限、事件过滤或运行护栏。'],
              action: '确认回滚',
            })) return;
            await command('event_trigger.rollback_script', {
              id: item.id,
              target_script_revision: rev.script_revision,
            }, rulesData?.revision);
            onApplied?.();
            void load(`已回滚脚本到 v${rev.script_revision}`);
          }, 'quiet');
          rbBtn.type = 'button';
          rbBtn.setAttribute('data-testid', `rollback-script-v${rev.script_revision}`);
          rbBtn.disabled = busy() || !canManageScriptRevisions();
          if (!canManageScriptRevisions()) rbBtn.title = '需要项目配置权限（config.write）与计划管理权限（schedules.manage）';
          actionsRow.append(rbBtn);
        }
        if (rev.source_kind === 'proposal' && rev.status === 'proposed') {
          const applyBtn = button('审批应用此修订', async () => {
            if (!canManageScriptRevisions() || busy()) return;
            await command('event_trigger.apply_script_proposal', {
              id: item.id,
              revision_id: rev.id,
            }, rulesData?.revision);
            onApplied?.();
            void load('已应用候选脚本修订');
          }, 'btn-primary');
          applyBtn.type = 'button';
          applyBtn.setAttribute('data-testid', `apply-script-proposal-${rev.id}`);
          applyBtn.disabled = busy() || !canManageScriptRevisions();
          if (!canManageScriptRevisions()) applyBtn.title = '需要项目配置权限（config.write）与计划管理权限（schedules.manage）';
          actionsRow.append(applyBtn);
        }
        cardEl.append(head, element('p', rev.summary || '', 'muted'));
        if (rev.diff_text) {
          const fold = document.createElement('details');
          const sum = document.createElement('summary');
          sum.textContent = '查看变更 Diff 与源码';
          fold.append(sum, element('pre', rev.diff_text, 'asg-snippet'));
          cardEl.append(fold);
        }
        if (actionsRow.children.length) cardEl.append(actionsRow);
        box.append(cardEl);
      }
    }).catch(err => {
      if (!active() || box.isConnected === false) return;
      box.replaceChildren(element('p', '加载脚本版本历史失败：' + readErrorText(err), 'error'));
    });
  };

  const openScriptRevisionsDrawer = item => {
    const box = element('div', '', 'schedule-records');
    box.setAttribute('data-testid', 'event-trigger-script-revisions');
    const open = scheduleDrawer(host, `脚本版本历史 · ${item.name}（当前 v${item.script_revision || 1}）`, box);
    open();
    populateScriptRevisionsInto(box, item);
  };

  const makeDraft = existing => {
    if (!existing) {
      const defaultEvent = canManageSchedules ? 'workflow_run' : 'issue.opened';
      return {
        id: null,
        revision: null,
        rule_origin: 'custom',
        builtin_key: null,
        script_revision: 0,
        name: '',
        enabled: true,
        priority: 100,
        stop_on_match: true,
        event: defaultEvent,
        action_mode: canManageSchedules ? 'script' : 'ignore',
        dispatch_action: 'create',
        role: '',
        reason: '',
        github_write_tier: 'none',
        capabilities: [],
        workflow: '',
        job_name: '',
        context: '',
        state: 'success',
        check_name: '',
        branch: '',
        conclusions: 'success, failure',
        trigger_events: '',
        path_prefix: '',
        sources: ['oidc'],
        labels_any: '',
        labels_none: '',
        actor: '',
        filter_script: '',
        max_script_error_escalations_per_day: 5,
        exclude_bot_dispatched: true,
        cooldown_ms: 60000,
        max_runs_per_day: 20,
        concurrency: 1,
        overlap_policy: 'skip',
        instruction: '',
        target_mode: 'branch',
        target_branch: 'trigger',
        writes: [],
        allowed_workflows: '',
        allowed_refs: '',
        max_dispatches: 3,
        board_data_rule_ids: [],
        script_code: canManageSchedules ? eventTriggerActionScriptTemplate(defaultEvent) : '',
        fallback_role: 'dev',
        self_heal_mode: 'auto_apply',
        max_auto_heals_per_day: 3,
        dispatch_instruction: '',
        readonly: !canWriteConfig,
      };
    }
    const spec = existing.spec || {};
    const f = spec.filters || {};
    const g = spec.guardrails || {};
    const t = spec.task || {};
    const sc = spec.script || {};
    const actionMode = existing.action_mode || spec.action_mode || 'task';
    const wd = (actionMode === 'script' ? sc.workflow_dispatch_policy : t.workflow_dispatch_policy) || {};
    const bdIds = actionMode === 'script' ? sc.board_data_rule_ids : t.board_data_rule_ids;
    const legacyWrites = Array.isArray(t.writes) ? [...t.writes] : (Array.isArray(spec.writes) ? [...spec.writes] : []);
    const perms = existing.permissions || spec.permissions || {
      github_write_tier: existing.github_write_tier || (legacyWrites.includes('github') ? 'issue' : 'none'),
      capabilities: legacyWrites.filter(w => w !== 'github'),
    };
    return {
      id: existing.id,
      revision: existing.revision,
      rule_origin: existing.rule_origin || 'custom',
      builtin_key: existing.builtin_key || null,
      script_revision: existing.script_revision || 1,
      name: spec.name || existing.name || '',
      enabled: existing.state === 'active',
      priority: existing.priority ?? spec.priority ?? 100,
      stop_on_match: existing.stop_on_match !== false && spec.stop_on_match !== false,
      event: spec.event || existing.event_type || 'workflow_run',
      action_mode: actionMode,
      dispatch_action: existing.dispatch_action || spec.dispatch_action || (actionMode === 'ignore' ? 'ignore' : 'create'),
      role: spec.role || '',
      reason: spec.reason || existing.name || '',
      github_write_tier: perms.github_write_tier || 'none',
      capabilities: Array.isArray(perms.capabilities) ? [...perms.capabilities] : legacyWrites.filter(w => w !== 'github'),
      workflow: f.workflow || '',
      job_name: f.job_name || '',
      context: f.context || '',
      state: f.state || (Array.isArray(f.states) && f.states[0]) || '',
      check_name: f.check_name || '',
      branch: f.branch || '',
      conclusions: Array.isArray(f.conclusions) ? f.conclusions.join(', ') : '',
      trigger_events: Array.isArray(f.trigger_events) ? f.trigger_events.join(', ') : '',
      path_prefix: f.path_prefix || '',
      sources: Array.isArray(f.sources) && f.sources.length ? [...f.sources] : ['oidc'],
      labels_any: Array.isArray(f.labels_any) ? f.labels_any.join(', ') : '',
      labels_none: Array.isArray(f.labels_none) ? f.labels_none.join(', ') : '',
      actor: f.actor || '',
      filter_script: spec.filter_script || '',
      max_script_error_escalations_per_day: spec.max_script_error_escalations_per_day ?? 5,
      exclude_bot_dispatched: g.exclude_bot_dispatched !== false,
      cooldown_ms: g.cooldown_ms ?? 60000,
      max_runs_per_day: g.max_runs_per_day ?? 20,
      concurrency: g.concurrency ?? 1,
      overlap_policy: g.overlap_policy || 'skip',
      instruction: t.instruction || '',
      target_mode: t.target_mode === 'pull_request' ? 'pull_request' : 'branch',
      target_branch: t.target_branch || '',
      writes: legacyWrites,
      allowed_workflows: Array.isArray(wd.allowed_workflows) ? wd.allowed_workflows.join(', ') : '',
      allowed_refs: Array.isArray(wd.allowed_refs) ? wd.allowed_refs.join(', ') : '',
      max_dispatches: wd.max_dispatches ?? 3,
      board_data_rule_ids: Array.isArray(bdIds) ? [...bdIds] : [],
      script_code: sc.code || '',
      fallback_role: sc.fallback_role || 'dev',
      self_heal_mode: existing.script_self_heal_mode || sc.self_heal_mode || 'auto_apply',
      max_auto_heals_per_day: sc.max_auto_heals_per_day ?? 3,
      dispatch_instruction: spec.dispatch_ai?.instruction || '',
      readonly: !canEditRule(existing),
    };
  };

  const reorderRule = async (allRules, idx, delta) => {
    if (!canWriteConfig || busy()) return;
    const targetIdx = idx + delta;
    if (targetIdx < 0 || targetIdx >= allRules.length) return;
    const a = allRules[idx];
    const b = allRules[targetIdx];
    const pA = Number(a.priority ?? 100);
    const pB = Number(b.priority ?? 100);
    const nextA = pA === pB ? Math.max(1, pA + delta) : pB;
    const nextB = pA === pB ? pA : pA;
    await command('automation_rule.reorder', {
      priorities: [
        { id: a.id, priority: Math.max(1, Math.min(10000, nextA)) },
        { id: b.id, priority: Math.max(1, Math.min(10000, nextB)) },
      ],
    }, rulesData?.revision);
    void load('已调整规则匹配优先级');
  };

  const draw = () => {
    if (!active()) return;
    host.replaceChildren();
    host.className = 'event-trigger-panel schedule-surface';
    if (flash) host.append(note(flash));
    if (loadErr) {
      host.append(note('加载自动化规则失败：' + loadErr), button('重试加载', () => void load(), 'quiet'));
      return;
    }

    const rules = Array.isArray(rulesData?.rules)
      ? rulesData.rules
      : (Array.isArray(rulesData?.triggers) ? rulesData.triggers : []);
    const runs = Array.isArray(runsData?.runs) ? runsData.runs : [];
    const preflight = rulesData?.preflight || null;
    const preflightWarnings = Array.isArray(preflight?.warnings) ? preflight.warnings : [];

    // Filter controls
    const originSel = document.createElement('select');
    originSel.setAttribute('aria-label', '按规则来源筛选');
    for (const [v, l] of [['', '全部来源'], ['custom', '自定义'], ['suggested', '离线建议'], ['migrated_standing', '常设迁移'], ['builtin', '内置预置']]) {
      originSel.add(new Option(l, v));
    }
    originSel.value = filters.origin;

    const modeSel = document.createElement('select');
    modeSel.setAttribute('aria-label', '按执行出口筛选');
    for (const [v, l] of [['', '全部出口'], ['script', '确定性脚本 (0 LLM)'], ['task', 'AI 任务'], ['dispatch_ai', 'AI 分派'], ['ignore', '静默忽略']]) {
      modeSel.add(new Option(l, v));
    }
    modeSel.value = filters.mode;

    const stateSel = document.createElement('select');
    stateSel.setAttribute('aria-label', '按启停状态筛选');
    for (const [v, l] of [['', '全部状态'], ['active', '启用中'], ['paused', '已暂停']]) {
      stateSel.add(new Option(l, v));
    }
    stateSel.value = filters.state;

    const applyFilters = () => {
      filters.origin = originSel.value;
      filters.mode = modeSel.value;
      filters.state = stateSel.value;
      draw();
    };
    originSel.onchange = applyFilters;
    modeSel.onchange = applyFilters;
    stateSel.onchange = applyFilters;

    const bar = element('div', '', 'ar-rules-toolbar');
    const filterGroup = element('div', '', 'ar-rules-filters');
    filterGroup.append(originSel, modeSel, stateSel);

    const recBox = element('div', '', 'schedule-records');
    recBox.setAttribute('data-testid', 'automation-runs-ledger');
    const showRuns = scheduleDrawer(host, '统一自动化执行台账', recBox);
    const runsBtn = button('执行台账', showRuns, 'quiet');
    runsBtn.setAttribute('data-testid', 'automation-runs-btn');

    const newBtn = button('新建自动化规则', () => {
      editing = makeDraft(null);
      draw();
    }, 'btn-primary');
    newBtn.setAttribute('data-testid', 'automation-new-rule-btn');
    newBtn.disabled = busy() || !canWriteConfig;
    if (!canWriteConfig) newBtn.title = '需要项目配置权限（config.write）才能新建自动化规则';

    bar.append(filterGroup, runsBtn, newBtn);
    host.append(bar);

    if (preflightWarnings.length) {
      const warnBox = element('div', '', 'event-trigger-alerts');
      warnBox.setAttribute('data-testid', 'event-trigger-preflight-warnings');
      for (const w of preflightWarnings) {
        const alert = element('p', 'Webhook 订阅提示：' + w.message, 'asg-alert asg-alert-warn');
        alert.setAttribute('data-testid', 'event-trigger-preflight-warning');
        if (w.code) alert.dataset.warningCode = w.code;
        warnBox.append(alert);
      }
      host.append(warnBox);
    }

    const filtered = rules.filter(item => {
      if (filters.origin && (item.rule_origin || 'custom') !== filters.origin) return false;
      if (filters.mode && (item.action_mode || item.spec?.action_mode || 'task') !== filters.mode) return false;
      if (filters.state && item.state !== filters.state) return false;
      return true;
    });

    const table = scheduleList(['规则与优先级', '触发事件与条件', '执行出口与显式权限'], { active: '启用中', paused: '已暂停' }, {});
    table.list.setAttribute('data-testid', 'automation-rules-table');

    if (!rules.length && !editing) {
      host.append(note('暂无自动化规则。新建规则后，可覆盖 CI 完成、Commit Status / Check Run、看板数据写入及 Issue/PR 全部 24 类事件。'));
    } else if (!filtered.length) {
      host.append(note('当前筛选条件下没有匹配的自动化规则。'));
    } else {
      filtered.forEach(item => {
        const allIdx = rules.indexOf(item);
        const spec = item.spec || {};
        const ev = spec.event || item.event_type || '';
        const actionMode = item.action_mode || spec.action_mode || 'task';
        const origin = item.rule_origin || 'custom';

        const title = element('div', '', 'schedule-name');
        const prioRow = element('div', '', 'ar-priority-cell');
        prioRow.append(element('span', `P${item.priority ?? 100}`, 'et-code-chip'));
        if (canWriteConfig && rules.length > 1) {
          const upBtn = button('↑', () => void reorderRule(rules, allIdx, -1), 'quiet ar-priority-btn');
          upBtn.setAttribute('aria-label', `提升「${item.name}」优先级`);
          upBtn.disabled = busy() || allIdx <= 0;
          const downBtn = button('↓', () => void reorderRule(rules, allIdx, 1), 'quiet ar-priority-btn');
          downBtn.setAttribute('aria-label', `降低「${item.name}」优先级`);
          downBtn.disabled = busy() || allIdx >= rules.length - 1;
          prioRow.append(upBtn, downBtn);
        }
        prioRow.append(element('strong', item.name));
        title.append(prioRow);

        const metaRow = element('div', '', 'ar-rule-meta');
        metaRow.append(
          element('span', AUTOMATION_RULE_ORIGIN_LABELS[origin] || origin, 'badge'),
          element('span', AUTOMATION_ACTION_MODE_SHORT[actionMode] || actionMode, `ar-mode-badge ar-mode-${actionMode}`),
        );
        if (actionMode === 'script') metaRow.append(element('span', `v${item.script_revision || 1}`, 'et-code-chip'));
        if (spec.filter_script) metaRow.append(element('span', '筛选脚本', 'badge'));
        title.append(metaRow);

        const evLabel = AUTOMATION_EVENT_SHORT_LABELS[ev] || ev;
        const triggerCol = element('div', '');
        triggerCol.append(
          element('div', `${evLabel}（${ev}）`),
          note(formatAutomationFilterSummary(ev, spec.filters || {})),
        );

        const perms = item.permissions || spec.permissions || {
          github_write_tier: item.github_write_tier || 'none',
          capabilities: [],
        };
        const permSummaryText = item.permission_display?.summary_zh
          || formatTriggerPermissionText(perms.github_write_tier, perms.capabilities, actionMode);
        const permCol = element('div', '');
        permCol.append(renderPermissionGrantBadges(perms, item.permission_display, actionMode));
        const permText = element('p', permSummaryText, 'muted');
        permText.setAttribute('data-testid', 'event-trigger-permission-summary');
        permCol.append(permText);
        if (actionMode === 'task' && !isAutomationWebhookEvent(ev) && (item.dispatch_action || spec.dispatch_action)) {
          const da = item.dispatch_action || spec.dispatch_action;
          const roleNote = spec.role ? ` · 目标角色 ${spec.role}` : '';
          permCol.append(note(`分派动作：${AUTOMATION_DISPATCH_ACTION_LABELS[da] || da}${roleNote}`));
        } else if (actionMode === 'task' && spec.task?.target_mode === 'pull_request') {
          permCol.append(note('目标：关联 PR'));
        }
        if (actionMode === 'script') {
          const shLabel = eventTriggerSelfHealLabels[item.script_self_heal_mode || spec.script?.self_heal_mode || 'auto_apply'] || '自动自愈';
          permCol.append(note(`自愈策略：${shLabel} · 兜底角色：${spec.script?.fallback_role || 'dev'}`));
        }

        const acts = element('div', '', 'actions');
        const editableThis = canEditRule(item);
        const editBtn = button(editableThis ? '编辑' : '查看', () => {
          editing = makeDraft(item);
          draw();
        }, 'quiet');
        editBtn.setAttribute('data-testid', `edit-rule-${item.id}`);
        editBtn.disabled = busy();

        const extraBtns = [];
        if (actionMode === 'script') {
          const revBtn = button('脚本版本', () => openScriptRevisionsDrawer(item), 'quiet');
          revBtn.setAttribute('data-testid', 'event-trigger-revisions-btn');
          revBtn.disabled = busy();
          extraBtns.push(revBtn);
        }

        const moreItems = [];
        const toggleAllowed = canToggleRule(item);
        const toggleBtn = button(item.state === 'active' ? '暂停' : '恢复', () => {
          if (!toggleAllowed || busy()) return;
          if (isAutomationWebhookEvent(ev)) {
            const toggleAction = item.state === 'active' ? 'pause' : 'resume';
            void command(`event_trigger.${toggleAction}`, { id: item.id, revision: item.revision }, rulesData?.revision);
          } else {
            void command('automation_rule.save', {
              id: item.id,
              revision: item.revision,
              enabled: item.state !== 'active',
            }, rulesData?.revision);
          }
        }, 'quiet');
        toggleBtn.disabled = busy() || !toggleAllowed;
        if (!toggleAllowed) toggleBtn.title = isAutomationWebhookEvent(ev) ? '需要计划管理权限（schedules.manage）' : '需要项目配置权限（config.write）';
        moreItems.push(toggleBtn);

        if (origin !== 'builtin') {
          const deleteAllowed = canDeleteRule(item);
          const delBtn = button('删除', async () => {
            if (!deleteAllowed || busy()) return;
            if (!await askConfirm({
              title: `删除自动化规则「${item.name}」？`,
              body: ['删除后将不再匹配对应事件，历史任务与执行记录保留。'],
              action: '确认删除',
            })) return;
            void command('event_trigger.delete', { id: item.id, revision: item.revision }, rulesData?.revision);
          }, 'quiet destructive');
          delBtn.disabled = busy() || !deleteAllowed;
          if (!deleteAllowed) delBtn.title = '需要计划管理权限（schedules.manage）';
          moreItems.push(delBtn);
        }

        acts.append(editBtn, ...extraBtns, scheduleMore(item.name, ...moreItems));
        const row = table.add(item.name, item.state, [title, triggerCol, permCol], acts);
        row.dataset.triggerId = item.id;
        row.dataset.ruleOrigin = origin;
        row.dataset.actionMode = actionMode;

        if (item.latest_run) {
          const lr = item.latest_run;
          const label = eventTriggerRunStatusLabels[lr.status] || lr.status;
          const linePart = lr.script_error_line != null ? ` · 第 ${lr.script_error_line} 行` : '';
          const scriptPart = lr.script_outcome
            ? ` · 脚本:${lr.script_outcome}`
            : lr.script_decision
              ? ` · 脚本:${lr.script_decision}`
              : '';
          title.append(element('p', `最近记录：${label}${scriptPart}${linePart}${lr.reason ? `（${lr.reason}）` : ''} · ${lr.created_at ? timestamp(lr.created_at) : ''}`, 'muted'));
        }
      });
      table.update();
      host.append(table.list);
    }

    const foot = element('div', '', 'schedule-links');
    foot.append(
      note(`共 ${rules.length} 条统一规则 · 按显式优先级（P 数字越小越优先）单次匹配去重；未命中事件进入底部兜底 AI 分派。`),
      button('刷新规则列表', () => void load(), 'quiet'),
    );
    host.append(foot);

    if (editing) {
      const form = element('form', '', 'schedule-form');
      form.setAttribute('data-testid', 'event-trigger-form');
      const isReadOnly = !!editing.readonly;
      const caption = editing.id
        ? `${isReadOnly ? '查看' : '编辑'}自动化规则（${editing.name}）`
        : '新建自动化规则';
      const errNote = element('p', '', 'error');

      if (isReadOnly) {
        form.append(element('p', '当前账号缺少修改此规则所需的权限，以下内容为只读预览（可查看源码、SDK 契约、干跑与版本 Diff）。', 'automation-permission-banner'));
      }

      const nameIn = document.createElement('input');
      nameIn.value = editing.name;
      nameIn.placeholder = '例如：门禁绿灯锁 SHA 自动合入 PR / 自动忽略 wontfix Issue';
      nameIn.required = true;
      nameIn.disabled = isReadOnly;

      // Keep eventSel as the FIRST <select> in <form> for UI stability.
      const eventSel = document.createElement('select');
      for (const [groupLabel, items] of AUTOMATION_EVENT_GROUPS) {
        const og = document.createElement('optgroup');
        og.label = groupLabel;
        for (const [val, text] of items) {
          const opt = document.createElement('option');
          opt.value = val;
          const blockedWebhook = isAutomationWebhookEvent(val) && !canManageSchedules && !editing.id;
          opt.textContent = blockedWebhook ? `${text}（需 schedules.manage）` : text;
          opt.disabled = blockedWebhook;
          og.append(opt);
        }
        eventSel.append(og);
      }
      eventSel.value = editing.event;
      eventSel.disabled = isReadOnly || !!editing.builtin_key;

      const priorityIn = document.createElement('input');
      priorityIn.type = 'number';
      priorityIn.min = '1';
      priorityIn.max = '10000';
      priorityIn.value = String(editing.priority ?? 100);
      priorityIn.setAttribute('data-testid', 'automation-rule-priority-input');
      priorityIn.disabled = isReadOnly;

      const actionModeSel = segmentedField('执行出口（action_mode）', [
        ['script', '确定性脚本', 'QuickJS 沙箱 0 LLM 执行，失败直转 dev 兜底'],
        ['task', 'AI 任务', '匹配后创建/续接确定性任务'],
        ['dispatch_ai', 'AI 分派', '转入底部 AI 分派策略提示词按最小权限决策'],
        ['ignore', '静默忽略', '命中即静默跳过（0 LLM）'],
      ], { name: 'trigger_action_mode', value: editing.action_mode });
      if (isReadOnly) actionModeSel.disabled = true;

      const enabledCb = document.createElement('input');
      enabledCb.type = 'checkbox';
      enabledCb.checked = editing.enabled;
      enabledCb.disabled = isReadOnly;

      const stopOnMatchCb = document.createElement('input');
      stopOnMatchCb.type = 'checkbox';
      stopOnMatchCb.checked = editing.stop_on_match !== false;
      stopOnMatchCb.disabled = isReadOnly;

      // Webhook filter inputs
      const wfIn = document.createElement('input');
      wfIn.value = editing.workflow;
      wfIn.placeholder = '例如：bench.yml、.github/workflows/bench.yml 或工作流名称';
      wfIn.disabled = isReadOnly;

      const jobIn = document.createElement('input');
      jobIn.value = editing.job_name;
      jobIn.placeholder = '例如：bench-gaia-release（支持 * 通配符）';
      jobIn.disabled = isReadOnly;

      const ctxIn = document.createElement('input');
      ctxIn.value = editing.context;
      ctxIn.placeholder = '例如：Gate / Merge（支持 * 通配符，留空匹配全部 context）';
      ctxIn.setAttribute('data-testid', 'event-trigger-status-context');
      ctxIn.disabled = isReadOnly;

      const stateFilterSel = segmentedField('Commit Status 状态', [
        ['', '任意'],
        ['success', 'success'],
        ['failure', 'failure'],
        ['error', 'error'],
        ['pending', 'pending'],
      ], { name: 'trigger_status_state', value: editing.state || '' });
      if (isReadOnly) stateFilterSel.disabled = true;

      const checkNameIn = document.createElement('input');
      checkNameIn.value = editing.check_name;
      checkNameIn.placeholder = '例如：unit 或 build-*（支持 * 通配符）';
      checkNameIn.setAttribute('data-testid', 'event-trigger-check-name');
      checkNameIn.disabled = isReadOnly;

      const branchIn = document.createElement('input');
      branchIn.value = editing.branch;
      branchIn.placeholder = '例如：main 或 feat/*（留空匹配全部分支）';
      branchIn.disabled = isReadOnly;

      const conclIn = document.createElement('input');
      conclIn.value = editing.conclusions;
      conclIn.placeholder = '例如：success, failure（留空匹配任意结论）';
      conclIn.disabled = isReadOnly;

      const trigEvIn = document.createElement('input');
      trigEvIn.value = editing.trigger_events;
      trigEvIn.placeholder = '例如：schedule, workflow_dispatch, push（留空不限）';
      trigEvIn.disabled = isReadOnly;

      const prefixIn = document.createElement('input');
      prefixIn.value = editing.path_prefix;
      prefixIn.placeholder = '例如：gaia-results/full（留空匹配任意路径）';
      prefixIn.disabled = isReadOnly;

      // Dispatch filter inputs
      const labelsAnyIn = document.createElement('input');
      labelsAnyIn.value = editing.labels_any;
      labelsAnyIn.placeholder = '逗号分隔，含任一标签匹配（如 bug, triage）';
      labelsAnyIn.disabled = isReadOnly;

      const labelsNoneIn = document.createElement('input');
      labelsNoneIn.value = editing.labels_none;
      labelsNoneIn.placeholder = '逗号分隔，含任一标签跳过（如 wontfix）';
      labelsNoneIn.disabled = isReadOnly;

      const actorIn = document.createElement('input');
      actorIn.value = editing.actor;
      actorIn.placeholder = '可选：限定 GitHub 触发人用户名';
      actorIn.disabled = isReadOnly;

      const dispatchActionSel = segmentedField('分派动作（Issue/PR/Actions 规则 task 出口）', [
        ['create', '新建任务'],
        ['continue', '续接任务'],
        ['continue_active', '仅续接进行中'],
        ['continue_or_create', '续接或新建'],
      ], { name: 'trigger_dispatch_action', value: editing.dispatch_action && editing.dispatch_action !== 'ignore' ? editing.dispatch_action : 'create' });
      if (isReadOnly) dispatchActionSel.disabled = true;

      const roleIn = document.createElement('input');
      roleIn.value = editing.role;
      roleIn.placeholder = '可选：提示执行角色，如 reviewer / dev / test（留空自动）';
      roleIn.disabled = isReadOnly;

      const reasonIn = document.createElement('input');
      reasonIn.value = editing.reason;
      reasonIn.placeholder = '记录匹配此规则时的分派理由';
      reasonIn.disabled = isReadOnly;

      // Unified GithubPermissionGrant controls + live double-cap validation banner
      const writeTierSel = segmentedField('GitHub 写档位（github_write_tier · 双重封顶校验）', [
        ['none', '只读 (none)'],
        ['comment', '可评论 (comment)'],
        ['issue', '可提 Issue (issue)'],
        ['develop', '可开 PR (develop)'],
        ['merge', '可合并 (merge)'],
      ], { name: 'trigger_github_write_tier', value: editing.github_write_tier || 'none' });
      if (isReadOnly) writeTierSel.disabled = true;

      const writeChecks = new Map();
      const writeLabels = new Map();
      const writesBox = element('div', '', 'ar-capability-checks');
      for (const [id, label] of [
        ['review', '发布正式检视（review）'],
        ['pull_request', '改代码并开 bot PR（pull_request · 仅 Webhook task 模式）'],
        ['workflow_dispatch', '受控触发 Workflow（workflow_dispatch）'],
        ['board_data', '受窄写入看板数据（board_data）'],
        ['actions_rerun', '重跑失败 Actions（actions_rerun）'],
      ]) {
        const lbl = document.createElement('label');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = editing.capabilities.includes(id) || editing.writes.includes(id);
        cb.disabled = isReadOnly;
        writeChecks.set(id, cb);
        writeLabels.set(id, lbl);
        lbl.append(cb, ' ' + label);
        writesBox.append(lbl);
      }

      const permPreview = element('p', '', 'muted');
      permPreview.setAttribute('data-testid', 'event-trigger-permission-preview');
      const doubleCapWarn = element('p', '', 'ar-double-cap-blocked');
      doubleCapWarn.setAttribute('data-testid', 'editor-double-cap-warning');
      doubleCapWarn.hidden = true;

      const currentSelectedCapabilities = () => {
        const mode = actionModeSel.value;
        const isWh = isAutomationWebhookEvent(eventSel.value);
        const allowed = mode === 'script'
          ? ['workflow_dispatch', 'board_data']
          : mode === 'task'
            ? (isWh
                ? ['review', 'pull_request', 'actions_rerun', 'workflow_dispatch', 'board_data']
                : ['review', 'actions_rerun'])
            : [];
        return allowed.filter(id => writeChecks.get(id)?.checked);
      };

      let saveBtn = null;
      const refreshPermissionPreview = () => {
        const mode = actionModeSel.value;
        const tier = (mode === 'task' || mode === 'script') ? writeTierSel.value : 'none';
        const caps = currentSelectedCapabilities();
        permPreview.textContent = '完整权限清单：' + formatTriggerPermissionText(tier, caps, mode);
        if (mode === 'task' || mode === 'script') {
          const capCheck = evaluateAutomationDoubleCap(projectCeiling, actorWriteTier, {
            github_write_tier: tier,
            capabilities: caps,
          });
          if (!capCheck.allowed) {
            doubleCapWarn.textContent = capCheck.reason_zh;
            doubleCapWarn.hidden = false;
            if (saveBtn) saveBtn.disabled = true;
          } else {
            doubleCapWarn.textContent = '';
            doubleCapWarn.hidden = true;
            if (saveBtn) saveBtn.disabled = isReadOnly || busy();
          }
        } else {
          doubleCapWarn.textContent = '';
          doubleCapWarn.hidden = true;
          if (saveBtn) saveBtn.disabled = isReadOnly || busy();
        }
      };

      // Optional filter_script section
      const scriptSection = element('div', '', 'et-script-section');
      scriptSection.setAttribute('data-testid', 'event-trigger-filter-script-section');
      const scriptTop = element('div', '', 'et-script-header');
      scriptTop.append(element('strong', '可选：可执行筛选脚本（QuickJS WASM 沙箱）'));
      const scriptCounter = element('span', '', 'et-script-counter muted');
      scriptCounter.setAttribute('data-testid', 'event-trigger-script-bytes');
      scriptTop.append(scriptCounter);

      const scriptIn = document.createElement('textarea');
      scriptIn.rows = 8;
      scriptIn.className = 'et-script-textarea';
      scriptIn.setAttribute('data-testid', 'event-trigger-filter-script-input');
      scriptIn.spellcheck = false;
      scriptIn.value = editing.filter_script || '';
      scriptIn.placeholder = '留空表示仅使用上方基础粗筛；填写 function filter(event, helpers) { return { decision: "match" | "ignore" | "unknown", reason: "..." }; }';
      scriptIn.disabled = isReadOnly;

      const updateScriptCounter = () => {
        const bytes = eventTriggerUtf8Bytes(scriptIn.value);
        scriptCounter.textContent = `${bytes} / ${EVENT_TRIGGER_SCRIPT_MAX_BYTES} B`;
        scriptCounter.classList.toggle('et-script-counter-over', bytes > EVENT_TRIGGER_SCRIPT_MAX_BYTES);
      };
      scriptIn.addEventListener('input', updateScriptCounter);
      updateScriptCounter();

      const scriptErrCapIn = document.createElement('input');
      scriptErrCapIn.type = 'number';
      scriptErrCapIn.min = '1';
      scriptErrCapIn.max = '20';
      scriptErrCapIn.value = String(editing.max_script_error_escalations_per_day ?? 5);
      scriptErrCapIn.setAttribute('data-testid', 'event-trigger-script-error-cap');
      scriptErrCapIn.disabled = isReadOnly;

      const scriptToolBar = element('div', '', 'actions');
      const insertTplBtn = button('插入四态模板', () => {
        scriptIn.value = eventTriggerScriptTemplate(eventSel.value);
        updateScriptCounter();
      }, 'quiet');
      insertTplBtn.type = 'button';
      insertTplBtn.disabled = isReadOnly;
      insertTplBtn.setAttribute('data-testid', 'event-trigger-insert-template-btn');

      const clearScriptBtn = button('清空脚本', () => {
        scriptIn.value = '';
        updateScriptCounter();
      }, 'quiet');
      clearScriptBtn.type = 'button';
      clearScriptBtn.disabled = isReadOnly;

      const dryRunBtn = button('试跑近 7 天事件', null, 'quiet');
      dryRunBtn.type = 'button';
      dryRunBtn.setAttribute('data-testid', 'event-trigger-dry-run-btn');
      scriptToolBar.append(insertTplBtn, clearScriptBtn, dryRunBtn);

      const dryRunOut = element('div', '', 'et-dryrun-box');
      dryRunOut.setAttribute('data-testid', 'event-trigger-dry-run-result');

      const schemaFold = document.createElement('details');
      schemaFold.className = 'et-schema-box';
      schemaFold.setAttribute('data-testid', 'event-trigger-schema-viewer');
      const schemaSummary = document.createElement('summary');
      schemaSummary.textContent = '查看当前事件 JSON Schema 与 helpers 参考（Draft 2020-12）';
      const schemaBody = element('div', '', 'et-schema-body');
      schemaFold.append(schemaSummary, schemaBody);
      let schemaSeq = 0;

      const loadTriggerSchema = async () => {
        const mySeq = ++schemaSeq;
        const canonicalEv = eventTriggerCanonicalEventType(eventSel.value);
        schemaBody.replaceChildren(element('p', '正在加载事件 JSON Schema…', 'muted'));
        try {
          const doc = await api('/api/events/schemas?surface=project_trigger&events=' + encodeURIComponent(canonicalEv));
          if (!active() || mySeq !== schemaSeq) return;
          schemaBody.replaceChildren();
          const helperEntries = doc?.contract?.helpers && typeof doc.contract.helpers === 'object'
            ? Object.entries(doc.contract.helpers)
            : [];
          if (helperEntries.length) {
            const hWrap = element('div', '', 'et-schema-helpers');
            hWrap.append(element('strong', '内置纯计算 helpers：'));
            const chipRow = element('div', '', 'et-chip-row');
            for (const [sig, desc] of helperEntries) {
              const chip = element('code', sig, 'et-code-chip');
              if (desc) chip.title = String(desc);
              chipRow.append(chip);
            }
            hWrap.append(chipRow);
            schemaBody.append(hWrap);
          }
          const evList = Array.isArray(doc?.events) ? doc.events : [];
          for (const evDoc of evList) {
            const cardEl = element('div', '', 'et-schema-event');
            cardEl.append(
              element('strong', `${evDoc.label || evDoc.event_type}（${evDoc.event_type}）`),
              element('p', evDoc.description || '', 'muted'),
            );
            const fullSchema = evDoc.schema || evDoc.envelope_schema || null;
            const props = fullSchema?.properties?.data?.properties || evDoc.data_schema?.properties || {};
            const grid = element('div', '', 'et-schema-fields');
            for (const [fname, fdef] of Object.entries(props)) {
              const cell = element('div', '', 'et-schema-field');
              cell.append(
                element('code', `event.data.${fname}`, 'et-code-chip'),
                element('span', eventTriggerSchemaFieldType(fdef), 'muted'),
                ...(fdef?.description ? [element('span', String(fdef.description), 'muted')] : []),
              );
              grid.append(cell);
            }
            cardEl.append(grid);
            if (fullSchema) {
              const rawFold = document.createElement('details');
              const rawSum = document.createElement('summary');
              rawSum.textContent = '展开完整 Draft 2020-12 JSON Schema 与示例';
              const copyBtn = button('复制 Schema', () => {
                const txt = JSON.stringify(fullSchema, null, 2);
                if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(txt);
              }, 'quiet');
              copyBtn.type = 'button';
              const pre = element('pre', JSON.stringify({ example: evDoc.example ?? null, schema: fullSchema }, null, 2), 'asg-snippet');
              rawFold.append(rawSum, copyBtn, pre);
              cardEl.append(rawFold);
            }
            schemaBody.append(cardEl);
          }
        } catch (err) {
          if (!active() || mySeq !== schemaSeq) return;
          schemaBody.replaceChildren(element('p', '加载事件 Schema 失败：' + readErrorText(err), 'error'));
        }
      };
      schemaFold.addEventListener('toggle', () => {
        if (schemaFold.open) void loadTriggerSchema();
      });

      const buildCurrentFilters = ev => {
        if (ev === 'board_data.uploaded') {
          return {
            ...(prefixIn.value.trim() ? { path_prefix: prefixIn.value.trim() } : {}),
            sources: ['oidc'],
          };
        }
        if (ev === 'status') {
          return {
            ...(ctxIn.value.trim() ? { context: ctxIn.value.trim() } : {}),
            ...(stateFilterSel.value ? { state: stateFilterSel.value } : {}),
            ...(branchIn.value.trim() ? { branch: branchIn.value.trim() } : {}),
          };
        }
        if (ev === 'check_run') {
          return {
            action: 'completed',
            ...(checkNameIn.value.trim() ? { check_name: checkNameIn.value.trim() } : {}),
            ...(branchIn.value.trim() ? { branch: branchIn.value.trim() } : {}),
            ...(parseCsv(conclIn.value).length ? { conclusions: parseCsv(conclIn.value) } : {}),
          };
        }
        if (ev === 'workflow_run' || ev === 'workflow_job') {
          return {
            action: 'completed',
            ...(wfIn.value.trim() ? { workflow: wfIn.value.trim() } : {}),
            ...(ev === 'workflow_job' && jobIn.value.trim() ? { job_name: jobIn.value.trim() } : {}),
            ...(branchIn.value.trim() ? { branch: branchIn.value.trim() } : {}),
            ...(parseCsv(conclIn.value).length ? { conclusions: parseCsv(conclIn.value) } : {}),
            ...(ev === 'workflow_run' && parseCsv(trigEvIn.value).length ? { trigger_events: parseCsv(trigEvIn.value) } : {}),
          };
        }
        return {
          ...(parseCsv(labelsAnyIn.value).length ? { labels_any: parseCsv(labelsAnyIn.value) } : {}),
          ...(parseCsv(labelsNoneIn.value).length ? { labels_none: parseCsv(labelsNoneIn.value) } : {}),
          ...(wfIn.value.trim() ? { workflow: wfIn.value.trim() } : {}),
          ...(branchIn.value.trim() ? { branch: branchIn.value.trim() } : {}),
          ...(actorIn.value.trim() ? { actor: actorIn.value.trim() } : {}),
        };
      };

      dryRunBtn.onclick = async () => {
        dryRunBtn.disabled = true;
        dryRunOut.replaceChildren(element('p', '正在沙箱试跑近 7 天事件（0 LLM 成本）…', 'muted'));
        try {
          const ev = eventSel.value;
          const res = await read('preview_event_trigger_script', {
            event: ev,
            filters: buildCurrentFilters(ev),
            ...(scriptIn.value.trim() ? { filter_script: scriptIn.value } : {}),
            window_days: 7,
          });
          if (!active()) return;
          dryRunOut.replaceChildren();
          const counts = res?.script_counts || { match: 0, ignore: 0, unknown: 0, error: 0 };
          const stats = element('div', '', 'et-dryrun-stats');
          for (const [k, label] of [['match', '命中放行'], ['ignore', '脚本忽略'], ['unknown', '未知交 AI'], ['error', '脚本报错']]) {
            const box = element('div', '', `et-stat-card et-stat-${k}`);
            box.append(element('strong', String(counts[k] ?? 0)), element('span', label, 'muted'));
            stats.append(box);
          }
          dryRunOut.append(
            element('p', `近 ${res?.window_days ?? 7} 天扫描 ${res?.scanned_events ?? 0} 条事件，通过基础粗筛 ${res?.structured_matched ?? res?.stage1_matched ?? 0} 条，预计触发任务 ${res?.estimated_triggers ?? 0} 次。`, 'muted'),
            stats,
          );
          if (Array.isArray(res?.script_dependencies) && res.script_dependencies.length) {
            dryRunOut.append(element('p', '检测到按需数据依赖：' + res.script_dependencies.join(', '), 'muted'));
          }
          const samples = Array.isArray(res?.samples) ? res.samples : [];
          if (samples.length) {
            const listEl = element('div', '', 'et-dryrun-samples');
            for (const s of samples.slice(0, 8)) {
              const dec = s.script_decision ?? s.decision ?? 'match';
              const errLine = s.script_error_line ?? s.line ?? null;
              const tags = Array.isArray(s.script_tags) ? s.script_tags : (Array.isArray(s.tags) ? s.tags : []);
              const reason = s.script_reason ?? s.reason ?? '';
              const [dLabel, dCls] = eventTriggerScriptDecisionLabels[dec] || [String(dec), ''];
              const itemEl = element('div', '', 'et-dryrun-sample');
              const top = element('div', '', 'et-chip-row');
              top.append(element('span', dLabel, 'et-decision-badge ' + dCls), element('span', s.title ? `${s.event_type} · ${s.title}` : s.event_type, 'muted'));
              if (errLine != null) top.append(element('span', `第 ${errLine} 行`, 'et-decision-badge et-decision-error'));
              for (const tg of tags) top.append(element('code', '#' + tg, 'et-code-chip'));
              itemEl.append(top, element('p', reason, 'muted'));
              listEl.append(itemEl);
            }
            dryRunOut.append(listEl);
          }
        } catch (err) {
          if (!active()) return;
          dryRunOut.replaceChildren(element('p', '试跑失败：' + readErrorText(err), 'error'));
        } finally {
          dryRunBtn.disabled = false;
        }
      };

      scriptSection.append(
        scriptTop,
        note('在基础粗筛命中后运行纯 JS 筛选脚本（严禁 I/O，超时 50–100 ms 硬中断）。返回 ignore 直接跳过不创建任务；unknown 或 error 会附完整事件 JSON Schema 与行号交给 AI 任务诊断，并受同错折叠与每日上限熔断保护。'),
        scriptToolBar,
        scriptIn,
        (() => { const l = document.createElement('label'); l.append(element('span', '每日脚本错误升级上限（1–20，超限自动熔断跳过）'), scriptErrCapIn); return l; })(),
        schemaFold,
        dryRunOut,
      );

      // Deterministic Action Script Studio (action_mode === 'script')
      const actionScriptSection = element('div', '', 'et-script-section');
      actionScriptSection.setAttribute('data-testid', 'event-trigger-action-script-section');
      const actionScriptTop = element('div', '', 'et-script-header');
      actionScriptTop.append(element('strong', '确定性脚本编辑器（QuickJS WASM · async function run(event, ctx)）'));
      const actionScriptCounter = element('span', '', 'et-script-counter muted');
      actionScriptCounter.setAttribute('data-testid', 'event-trigger-action-script-bytes');
      actionScriptTop.append(actionScriptCounter);

      const actionScriptIn = document.createElement('textarea');
      actionScriptIn.rows = 12;
      actionScriptIn.className = 'et-script-textarea';
      actionScriptIn.setAttribute('data-testid', 'event-trigger-action-script-input');
      actionScriptIn.spellcheck = false;
      actionScriptIn.value = editing.script_code || '';
      actionScriptIn.placeholder = 'async function run(event, ctx) { ... return { outcome: "done", summary: "..." }; }';
      actionScriptIn.disabled = isReadOnly;

      const updateActionScriptCounter = () => {
        const bytes = eventTriggerUtf8Bytes(actionScriptIn.value);
        actionScriptCounter.textContent = `${bytes} / ${EVENT_TRIGGER_ACTION_SCRIPT_MAX_BYTES} B`;
        actionScriptCounter.classList.toggle('et-script-counter-over', bytes > EVENT_TRIGGER_ACTION_SCRIPT_MAX_BYTES);
      };
      actionScriptIn.addEventListener('input', updateActionScriptCounter);
      updateActionScriptCounter();

      const selfHealSel = segmentedField('脚本失败自愈策略', [
        ['auto_apply', '自动生效（默认）', '通过重放与 7 天对比门禁后自动写入新版本，支持一键回滚'],
        ['propose_only', '仅留存候选', '生成候选修订等待管理员审批应用'],
        ['disabled', '禁止改写', '仅直转 dev 处理当次事件，不改写脚本'],
      ], { name: 'trigger_script_self_heal', value: editing.self_heal_mode || 'auto_apply' });
      if (isReadOnly) selfHealSel.disabled = true;

      const fallbackRoleIn = document.createElement('input');
      fallbackRoleIn.value = editing.fallback_role || 'dev';
      fallbackRoleIn.placeholder = '默认 dev';
      fallbackRoleIn.disabled = isReadOnly;

      const maxAutoHealsIn = document.createElement('input');
      maxAutoHealsIn.type = 'number';
      maxAutoHealsIn.min = '1';
      maxAutoHealsIn.max = '10';
      maxAutoHealsIn.value = String(editing.max_auto_heals_per_day ?? 3);
      maxAutoHealsIn.disabled = isReadOnly;

      const actionScriptBar = element('div', '', 'actions');
      let templateInsertSeq = 0;
      const insertActionTplBtn = button('插入脚本模板', async () => {
        const reqSeq = ++templateInsertSeq;
        const ev = eventSel.value;
        const beforeVal = actionScriptIn.value;
        let code = eventTriggerActionScriptTemplate(ev);
        try {
          const doc = await loadAutomationScriptSdk();
          if (!active() || reqSeq !== templateInsertSeq || eventSel.value !== ev || actionScriptIn.value !== beforeVal) return;
          const serverTpl = Array.isArray(doc?.templates)
            ? doc.templates.find(t => t && t.recommended_event === ev && typeof t.code === 'string' && t.code.trim())
            : null;
          if (serverTpl) code = serverTpl.code;
        } catch {
          if (!active() || reqSeq !== templateInsertSeq || eventSel.value !== ev || actionScriptIn.value !== beforeVal) return;
          // Keep synchronous fallback template when SDK fetch is unavailable.
        }
        actionScriptIn.value = code;
        updateActionScriptCounter();
      }, 'quiet');
      insertActionTplBtn.type = 'button';
      insertActionTplBtn.disabled = isReadOnly;
      insertActionTplBtn.setAttribute('data-testid', 'event-trigger-insert-action-template-btn');

      const actionDryRunBtn = button('试跑确定性脚本（近 7 天只读干跑）', null, 'quiet');
      actionDryRunBtn.type = 'button';
      actionDryRunBtn.setAttribute('data-testid', 'event-trigger-action-dry-run-btn');
      actionScriptBar.append(insertActionTplBtn, actionDryRunBtn);

      const actionDryRunOut = element('div', '', 'et-dryrun-box');
      actionDryRunOut.setAttribute('data-testid', 'event-trigger-action-dry-run-result');

      actionDryRunBtn.onclick = async () => {
        actionDryRunBtn.disabled = true;
        actionDryRunOut.replaceChildren(element('p', '正在沙箱 dry-run 近 7 天历史事件（不执行真实写入）…', 'muted'));
        try {
          const ev = eventSel.value;
          const res = await read('preview_event_trigger_script', {
            event: ev,
            action_mode: 'script',
            filters: buildCurrentFilters(ev),
            permissions: {
              github_write_tier: writeTierSel.value,
              capabilities: currentSelectedCapabilities(),
            },
            script: { code: actionScriptIn.value },
            window_days: 7,
          });
          if (!active()) return;
          actionDryRunOut.replaceChildren();
          const counts = res?.action_script_counts || { done: 0, skip: 0, escalate: 0, error: 0 };
          const stats = element('div', '', 'et-dryrun-stats');
          for (const [k, label] of [['done', '脚本完成 (done)'], ['skip', '脚本跳过 (skip)'], ['escalate', '升级 dev (escalate)'], ['error', '脚本报错 (error)']]) {
            const box = element('div', '', `et-stat-card et-stat-${k === 'done' ? 'match' : k === 'skip' ? 'ignore' : k === 'escalate' ? 'unknown' : 'error'}`);
            box.append(element('strong', String(counts[k] ?? 0)), element('span', label, 'muted'));
            stats.append(box);
          }
          actionDryRunOut.append(
            element('p', `近 ${res?.window_days ?? 7} 天扫描 ${res?.scanned_events ?? 0} 条，粗筛命中 ${res?.structured_matched ?? 0} 条，试跑 ${res?.script_evaluated ?? 0} 条。`, 'muted'),
            stats,
          );
          const samples = Array.isArray(res?.samples) ? res.samples : [];
          if (!samples.length) {
            actionDryRunOut.append(note('近 7 天暂无命中当前过滤条件的样本事件。'));
          }
          for (const s of samples.slice(0, 8)) {
            const out = s.script_outcome || 'skip';
            const [dLabel, dCls] = eventTriggerScriptDecisionLabels[out] || [out, ''];
            const itemEl = element('div', '', 'et-dryrun-sample');
            itemEl.dataset.dryrunOutcome = out;
            const top = element('div', '', 'et-chip-row');
            top.append(
              element('span', `${dLabel} (${out})`, 'et-decision-badge ' + dCls),
              element('span', s.title || s.dedup_key || s.event_type, 'muted'),
            );
            if (s.script_error_line != null) top.append(element('span', `第 ${s.script_error_line} 行`, 'et-decision-badge et-decision-error'));
            const detail = s.script_summary || s.script_reason || '';
            itemEl.append(top, element('p', detail, 'muted'));
            const planned = Array.isArray(s.planned_writes) ? s.planned_writes : [];
            if (planned.length) {
              const pwBox = element('div', '', 'ar-planned-writes');
              pwBox.setAttribute('data-testid', 'dryrun-planned-writes');
              pwBox.append(element('strong', `计划写入（planned_writes · ${planned.length} 项，干跑未实际执行）：`));
              for (const w of planned) {
                const statusTxt = w.allowed ? '允许' : `拒绝（${w.error || 'forbidden'}）`;
                pwBox.append(element('div', `${w.kind} ${w.method || ''} ${w.path || w.workflow || w.rule_id || ''} · ${statusTxt}`));
              }
              itemEl.append(pwBox);
            } else {
              itemEl.append(element('p', '计划写入（planned_writes）：无写入操作', 'muted'));
            }
            actionDryRunOut.append(itemEl);
          }
        } catch (err) {
          if (!active()) return;
          actionDryRunOut.replaceChildren(element('p', '试跑失败：' + readErrorText(err), 'error'));
        } finally {
          actionDryRunBtn.disabled = false;
        }
      };

      const sdkFold = document.createElement('details');
      sdkFold.className = 'et-schema-box';
      sdkFold.setAttribute('data-testid', 'event-trigger-sdk-viewer');
      const sdkSummary = document.createElement('summary');
      sdkSummary.textContent = '查阅确定性脚本 SDK 契约文档（describe_automation_script_sdk）';
      const sdkBody = element('div', '', 'et-schema-body');
      sdkFold.append(sdkSummary, sdkBody);
      sdkFold.addEventListener('toggle', async () => {
        if (!sdkFold.open || sdkBody.dataset.loaded === '1') return;
        sdkBody.replaceChildren(element('p', '正在加载 SDK 契约文档…', 'muted'));
        try {
          const doc = await loadAutomationScriptSdk();
          if (!active()) return;
          sdkBody.dataset.loaded = '1';
          sdkBody.replaceChildren(renderSdkContractView(doc));
        } catch (err) {
          if (!active()) return;
          sdkBody.replaceChildren(element('p', '加载 SDK 契约失败：' + readErrorText(err), 'error'));
        }
      });

      // Inline Version History Diff & One-click Rollback inside the script editor when editing an existing script rule
      const inlineRevFold = document.createElement('details');
      inlineRevFold.className = 'et-schema-box';
      inlineRevFold.setAttribute('data-testid', 'editor-script-revisions');
      const inlineRevSum = document.createElement('summary');
      inlineRevSum.textContent = `脚本版本历史 Diff 与一键回滚（当前 v${editing.script_revision || 1}）`;
      const inlineRevBody = element('div', '', 'ar-revisions-inline');
      inlineRevFold.append(inlineRevSum, inlineRevBody);
      inlineRevFold.hidden = !editing.id;
      if (editing.id) {
        const editingItemRef = { id: editing.id, name: editing.name, script_revision: editing.script_revision || 1 };
        inlineRevFold.addEventListener('toggle', () => {
          if (inlineRevFold.open && inlineRevBody.dataset.loaded !== '1') {
            inlineRevBody.dataset.loaded = '1';
            populateScriptRevisionsInto(inlineRevBody, editingItemRef, {
              onApplied: () => {
                editing = null;
                form.closest('dialog')?.close();
              },
            });
          }
        });
      }

      actionScriptSection.append(
        actionScriptTop,
        note('资源硬限额：源码 ≤ 32 KiB、内存 ≤ 16 MiB、纯 JS CPU ≤ 500 ms、墙上时间 ≤ 30 s、读 ≤ 20 次、写 ≤ 5 次；禁用 fetch/fs/process/setTimeout。失败或主动 escalate 时扁平直转 dev 角色任务兜底并附已写回执防重。'),
        actionScriptBar,
        actionScriptIn,
        selfHealSel,
        (() => { const l = document.createElement('label'); l.append(element('span', '失败兜底角色（默认 dev）'), fallbackRoleIn); return l; })(),
        (() => { const l = document.createElement('label'); l.append(element('span', '单规则每日自动自愈上限（1–10，默认 3）'), maxAutoHealsIn); return l; })(),
        sdkFold,
        inlineRevFold,
        actionDryRunOut,
      );

      const dispatchInstIn = document.createElement('textarea');
      dispatchInstIn.rows = 4;
      dispatchInstIn.value = editing.dispatch_instruction || '';
      dispatchInstIn.placeholder = '可选：传递给 AI 事件分派的补充说明。';
      dispatchInstIn.disabled = isReadOnly;

      const excludeBotCb = document.createElement('input');
      excludeBotCb.type = 'checkbox';
      excludeBotCb.checked = editing.exclude_bot_dispatched;
      excludeBotCb.disabled = isReadOnly;

      const cooldownIn = document.createElement('input');
      cooldownIn.type = 'number';
      cooldownIn.min = '0';
      cooldownIn.value = String(editing.cooldown_ms);
      cooldownIn.disabled = isReadOnly;

      const budgetIn = document.createElement('input');
      budgetIn.type = 'number';
      budgetIn.min = '1';
      budgetIn.max = '500';
      budgetIn.value = String(editing.max_runs_per_day);
      budgetIn.disabled = isReadOnly;

      const concIn = document.createElement('input');
      concIn.type = 'number';
      concIn.min = '1';
      concIn.max = '10';
      concIn.value = String(editing.concurrency);
      concIn.disabled = isReadOnly;

      const overlapSel = segmentedField('并发重叠策略', [['skip', '跳过重叠事件（skip）'], ['queue', '继续入队排队（queue）']],
        { name: 'trigger_overlap_policy', value: editing.overlap_policy });
      if (isReadOnly) overlapSel.disabled = true;

      const targetModeSel = segmentedField('任务目标模式', [
        ['branch', '按分支检出', '默认。检出触发分支或下方填写的分支。'],
        ['pull_request', '透传关联 PR', '用于 CI 完成后触发 PR 检视或 bot PR 修复。'],
      ], { name: 'trigger_target_mode', value: editing.target_mode });
      if (isReadOnly) targetModeSel.disabled = true;

      const targetBranchIn = document.createElement('input');
      targetBranchIn.value = editing.target_branch;
      targetBranchIn.placeholder = '填 trigger 自动检出触发分支，或填固定分支名，留空用默认分支';
      targetBranchIn.disabled = isReadOnly;

      const instIn = document.createElement('textarea');
      instIn.rows = 5;
      instIn.value = editing.instruction;
      instIn.placeholder = '写明 AI 分析或开发步骤。';
      instIn.disabled = isReadOnly;

      const wdWfIn = document.createElement('input');
      wdWfIn.value = editing.allowed_workflows;
      wdWfIn.placeholder = '例如：bench.yml（逗号分隔，必填，不允许通配符）';
      wdWfIn.disabled = isReadOnly;

      const wdRefIn = document.createElement('input');
      wdRefIn.value = editing.allowed_refs;
      wdRefIn.placeholder = '例如：bench-nullius, bench-*（可选）';
      wdRefIn.disabled = isReadOnly;

      const wdMaxIn = document.createElement('input');
      wdMaxIn.type = 'number';
      wdMaxIn.min = '1';
      wdMaxIn.max = '20';
      wdMaxIn.value = String(editing.max_dispatches);
      wdMaxIn.disabled = isReadOnly;

      const bdRulesIn = document.createElement('input');
      bdRulesIn.value = editing.board_data_rule_ids.join(', ');
      bdRulesIn.placeholder = boardRules.length
        ? `可选规则 ID：${boardRules.map(r => `${r.id} (${r.name})`).join(', ')}`
        : '请先在「接入与对外 → 公开看板」创建 AI 任务看板数据写入规则';
      bdRulesIn.disabled = isReadOnly;

      const wrap = (labelText, control) => {
        const l = document.createElement('label');
        l.append(element('span', labelText), control);
        return l;
      };

      const wfRow = wrap('Workflow 文件/名称', wfIn);
      const jobRow = wrap('Job 名称（workflow_job 专用）', jobIn);
      const trigEvRow = wrap('原始触发事件（workflow_run 专用）', trigEvIn);
      const statusGroup = element('div', '');
      statusGroup.append(wrap('Commit Status Context（支持 * 通配符）', ctxIn), stateFilterSel);
      const checkRunRow = wrap('Check Run 名称（支持 * 通配符）', checkNameIn);
      const branchRow = wrap('分支（支持 * 通配符）', branchIn);
      const conclRow = wrap('允许的结论（逗号分隔）', conclIn);
      const boardEvGroup = element('div', '');
      boardEvGroup.append(wrap('看板数据目录前缀（board_data.uploaded 专用）', prefixIn));

      const dispatchFilterGroup = element('div', '');
      dispatchFilterGroup.append(
        wrap('包含任一标签（labels_any，可选）', labelsAnyIn),
        wrap('排除以下标签（labels_none，可选）', labelsNoneIn),
        wrap('限定触发人（actor，可选）', actorIn),
      );

      const dispatchTaskGroup = element('div', '');
      dispatchTaskGroup.append(
        dispatchActionSel,
        wrap('执行角色提示（可选，如 reviewer / dev）', roleIn),
        wrap('分派理由（reason）', reasonIn),
      );

      const wdGroup = element('div', '');
      wdGroup.append(wrap('允许 dispatch 的 Workflow 白名单', wdWfIn), wrap('允许 dispatch 的分支白名单（可选）', wdRefIn), wrap('单任务最大 dispatch 次数', wdMaxIn));
      const bdGroup = element('div', '');
      bdGroup.append(wrap('绑定的看板数据写入规则 ID（逗号分隔）', bdRulesIn));
      if (boardRules.length) {
        bdGroup.append(note('本项目已有看板数据写入规则：' + boardRules.map(r => `${r.id}（${r.name} · ${r.path_prefix}/）`).join('；')));
      }

      const eventPreflightWarn = element('p', '', 'asg-alert asg-alert-warn event-trigger-form-warn');
      eventPreflightWarn.setAttribute('data-testid', 'event-trigger-form-webhook-warning');
      eventPreflightWarn.hidden = true;

      const webhookTaskGroup = element('div', '');
      const targetModeRow = targetModeSel;
      const targetBranchRow = wrap('任务检出分支', targetBranchIn);
      webhookTaskGroup.append(targetModeRow, targetBranchRow, wrap('AI 任务指令', instIn));

      const dispatchGroup = element('div', '');
      dispatchGroup.append(wrap('AI 事件分派补充说明（可选）', dispatchInstIn));

      const permFold = scheduleFold('统一权限声明（GithubPermissionGrant）与双重封顶', permPreview, doubleCapWarn, writeTierSel, writesBox, wdGroup, bdGroup);
      permFold.open = true;

      saveBtn = button(editing.id ? '保存修改' : '创建规则', null, 'btn-primary');
      saveBtn.type = 'submit';
      saveBtn.setAttribute('data-testid', 'automation-rule-save-btn');
      saveBtn.disabled = isReadOnly || busy();
      const cancelBtn = button(isReadOnly ? '关闭' : '取消', () => form.closest('dialog').querySelector('.schedule-close').click(), 'quiet');
      cancelBtn.type = 'button';

      const syncVisibility = () => {
        const ev = eventSel.value;
        const mode = actionModeSel.value;
        const isWh = isAutomationWebhookEvent(ev);
        const isWf = ev === 'workflow_run' || ev === 'workflow_job';
        const isBoard = ev === 'board_data.uploaded';
        const prTarget = !isBoard && targetModeSel.value === 'pull_request';

        wfRow.hidden = !(isWf || ev === 'actions.run_failed');
        jobRow.hidden = ev !== 'workflow_job';
        trigEvRow.hidden = ev !== 'workflow_run';
        statusGroup.hidden = ev !== 'status';
        checkRunRow.hidden = ev !== 'check_run';
        branchRow.hidden = isBoard;
        conclRow.hidden = !(isWf || ev === 'check_run');
        boardEvGroup.hidden = !isBoard;
        dispatchFilterGroup.hidden = isWh;

        webhookTaskGroup.hidden = !(mode === 'task' && isWh);
        dispatchTaskGroup.hidden = !(mode === 'task' && !isWh);
        instIn.required = mode === 'task' && isWh;
        actionScriptSection.hidden = mode !== 'script';
        dispatchGroup.hidden = mode !== 'dispatch_ai';
        permFold.hidden = mode === 'ignore' || mode === 'dispatch_ai';

        targetModeRow.hidden = isBoard;
        targetBranchRow.hidden = prTarget;

        // Capability checkboxes allowed by mode & event category
        for (const cap of ['review', 'pull_request', 'actions_rerun', 'workflow_dispatch', 'board_data']) {
          const lbl = writeLabels.get(cap);
          if (!lbl) continue;
          if (mode === 'script') {
            lbl.hidden = !['workflow_dispatch', 'board_data'].includes(cap);
          } else if (mode === 'task') {
            lbl.hidden = isWh
              ? false
              : !['review', 'actions_rerun'].includes(cap);
          } else {
            lbl.hidden = true;
          }
        }
        wdGroup.hidden = !writeChecks.get('workflow_dispatch').checked || writeLabels.get('workflow_dispatch').hidden;
        bdGroup.hidden = !writeChecks.get('board_data').checked || writeLabels.get('board_data').hidden;
        refreshPermissionPreview();

        if (ev === 'workflow_job' && preflight?.workflow_job_webhook_ok === false) {
          eventPreflightWarn.textContent = 'Webhook 订阅提示：当前 GitHub App 未订阅 workflow_job（Workflow job）事件，保存后将无法收到 GitHub 回调；请先在 GitHub App 设置中勾选「Workflow job」并同步项目接入，或改选 workflow_run。';
          eventPreflightWarn.hidden = false;
        } else if (ev === 'workflow_run' && preflight?.workflow_run_webhook_ok === false) {
          eventPreflightWarn.textContent = 'Webhook 订阅提示：当前 GitHub App 未订阅 workflow_run（Workflow run）事件，保存后将无法收到 GitHub 回调；请先在 GitHub App 设置中勾选「Workflow run」并同步项目接入。';
          eventPreflightWarn.hidden = false;
        } else if (ev === 'status' && preflight?.status_webhook_ok === false) {
          eventPreflightWarn.textContent = 'Webhook 订阅提示：当前 GitHub App 未订阅 status（Status）事件，保存后将无法收到 Commit Status 回调；请先在 GitHub App 设置中勾选「Status」并同步项目接入。';
          eventPreflightWarn.hidden = false;
        } else if (ev === 'check_run' && preflight?.check_run_webhook_ok === false) {
          eventPreflightWarn.textContent = 'Webhook 订阅提示：当前 GitHub App 未订阅 check_run（Check run）事件，保存后将无法收到 Check Run 回调；请先在 GitHub App 设置中勾选「Check run」并同步项目接入。';
          eventPreflightWarn.hidden = false;
        } else {
          eventPreflightWarn.textContent = '';
          eventPreflightWarn.hidden = true;
        }
      };
      eventSel.onchange = () => {
        syncVisibility();
        if (schemaFold.open) void loadTriggerSchema();
      };
      actionModeSel.onchange = syncVisibility;
      writeTierSel.onchange = refreshPermissionPreview;
      targetModeSel.onchange = syncVisibility;
      for (const cb of writeChecks.values()) cb.onchange = syncVisibility;
      syncVisibility();

      form.onsubmit = e => {
        e.preventDefault();
        if (isReadOnly) return;
        errNote.textContent = '';
        const ev = eventSel.value;
        const isWh = isAutomationWebhookEvent(ev);
        const mode = actionModeSel.value;
        const selectedCaps = currentSelectedCapabilities();
        const tier = (mode === 'task' || mode === 'script') ? writeTierSel.value : 'none';
        const permissions = { github_write_tier: tier, capabilities: selectedCaps };
        const builtFilters = buildCurrentFilters(ev);
        const trimmedFilterScript = scriptIn.value.trim();

        const wdPolicy = selectedCaps.includes('workflow_dispatch')
          ? {
              allowed_workflows: parseCsv(wdWfIn.value),
              ...(parseCsv(wdRefIn.value).length ? { allowed_refs: parseCsv(wdRefIn.value) } : {}),
              max_dispatches: Math.max(1, Number(wdMaxIn.value) || 3),
            }
          : undefined;
        const bdRuleIds = selectedCaps.includes('board_data') ? parseCsv(bdRulesIn.value) : undefined;

        const baseArgs = {
          ...(editing.id ? { id: editing.id, revision: editing.revision } : {}),
          name: nameIn.value.trim(),
          enabled: enabledCb.checked,
          priority: Math.max(1, Math.min(10000, Number(priorityIn.value) || 100)),
          stop_on_match: stopOnMatchCb.checked,
          event: ev,
          action_mode: mode,
          permissions,
          filters: builtFilters,
          filter_script: trimmedFilterScript ? scriptIn.value : null,
          max_script_error_escalations_per_day: Math.max(1, Math.min(20, Number(scriptErrCapIn.value) || 5)),
          guardrails: {
            exclude_bot_dispatched: excludeBotCb.checked,
            cooldown_ms: Math.max(0, Number(cooldownIn.value) || 0),
            max_runs_per_day: Math.max(1, Number(budgetIn.value) || 20),
            concurrency: Math.max(1, Number(concIn.value) || 1),
            overlap_policy: overlapSel.value,
          },
        };

        if (isWh) {
          const syncedWrites = [
            ...(selectedCaps.includes('pull_request') ? ['pull_request'] : []),
            ...(selectedCaps.includes('review') ? ['review'] : []),
            ...(tier !== 'none' ? ['github'] : []),
            ...(selectedCaps.includes('actions_rerun') ? ['actions_rerun'] : []),
            ...(selectedCaps.includes('workflow_dispatch') ? ['workflow_dispatch'] : []),
            ...(selectedCaps.includes('board_data') ? ['board_data'] : []),
          ];
          const args = {
            ...baseArgs,
            ...(editing.id ? {} : { actor_id: 'auto', owner_id: 'self', maintainer_id: 'self' }),
          };
          if (mode === 'task') {
            const prTargetMode = ev !== 'board_data.uploaded' && targetModeSel.value === 'pull_request';
            args.task = {
              instruction: instIn.value.trim(),
              ...(prTargetMode
                ? { target_mode: 'pull_request' }
                : (targetBranchIn.value.trim() ? { target_branch: targetBranchIn.value.trim() } : {})),
              writes: syncedWrites,
              ...(wdPolicy ? { workflow_dispatch_policy: wdPolicy } : {}),
              ...(bdRuleIds ? { board_data_rule_ids: bdRuleIds } : {}),
            };
          } else if (mode === 'script') {
            args.script = {
              code: actionScriptIn.value,
              fallback_role: fallbackRoleIn.value.trim() || 'dev',
              self_heal_mode: selfHealSel.value,
              max_auto_heals_per_day: Math.max(1, Math.min(10, Number(maxAutoHealsIn.value) || 3)),
              ...(wdPolicy ? { workflow_dispatch_policy: wdPolicy } : {}),
              ...(bdRuleIds ? { board_data_rule_ids: bdRuleIds } : {}),
            };
          } else if (mode === 'dispatch_ai') {
            args.dispatch_ai = dispatchInstIn.value.trim() ? { instruction: dispatchInstIn.value.trim() } : {};
          }
          void command('event_trigger.save', args, rulesData?.revision);
        } else {
          const args = { ...baseArgs };
          if (mode === 'task') {
            args.dispatch_action = dispatchActionSel.value || 'create';
            if (roleIn.value.trim()) args.role = roleIn.value.trim();
            args.reason = reasonIn.value.trim() || nameIn.value.trim();
          } else if (mode === 'script') {
            args.script = {
              code: actionScriptIn.value,
              fallback_role: fallbackRoleIn.value.trim() || 'dev',
              self_heal_mode: selfHealSel.value,
              max_auto_heals_per_day: Math.max(1, Math.min(10, Number(maxAutoHealsIn.value) || 3)),
              ...(wdPolicy ? { workflow_dispatch_policy: wdPolicy } : {}),
              ...(bdRuleIds ? { board_data_rule_ids: bdRuleIds } : {}),
            };
            args.reason = reasonIn.value.trim() || nameIn.value.trim();
          } else if (mode === 'dispatch_ai') {
            args.dispatch_ai = dispatchInstIn.value.trim() ? { instruction: dispatchInstIn.value.trim() } : {};
          } else {
            args.dispatch_action = 'ignore';
            args.reason = reasonIn.value.trim() || nameIn.value.trim();
          }
          void command('automation_rule.save', args, rulesData?.revision);
        }
      };

      const footerActions = element('div', '', 'schedule-footer');
      footerActions.append(cancelBtn);
      if (!isReadOnly) footerActions.append(saveBtn);

      form.append(
        wrap('规则名称', nameIn),
        wrap('触发事件类型（全部 24 类事件）', eventSel),
        eventPreflightWarn,
        wrap('匹配优先级（1–10000，数字越小越优先）', priorityIn),
        actionModeSel,
        wrap('启用该规则', enabledCb),
        wrap('命中后停止继续匹配低优先级规则（stop_on_match）', stopOnMatchCb),
        wfRow,
        jobRow,
        trigEvRow,
        statusGroup,
        checkRunRow,
        branchRow,
        conclRow,
        boardEvGroup,
        dispatchFilterGroup,
        scheduleFold('筛选脚本与试跑', scriptSection),
        scheduleFold('防重复与运行限制',
          wrap('排除本平台任务发起的 workflow_dispatch（防自递归，不拦截定时兜底补触发）', excludeBotCb),
          wrap('冷却时间（毫秒）', cooldownIn),
          wrap('每日最多触发次数', budgetIn),
          wrap('单规则最大并发任务数', concIn),
          overlapSel),
        webhookTaskGroup,
        dispatchTaskGroup,
        actionScriptSection,
        dispatchGroup,
        permFold,
        errNote,
        footerActions,
      );
      scheduleDrawer(host, caption, form, { discard: !isReadOnly, close: () => { editing = null; draw(); } })();
    }

    if (runs.length) {
      recBox.append(element('h4', `最近自动化执行台账（近 ${runs.length} 条）`));
      for (const run of runs.slice(0, 20)) {
        const line = element('p', '', 'muted');
        const label = eventTriggerRunStatusLabels[run.status] || run.status;
        const linePart = run.script_error_line != null ? ` · 第 ${run.script_error_line} 行` : '';
        const scriptPart = run.script_outcome
          ? ` · 脚本:${run.script_outcome}`
          : run.script_decision
            ? ` · 脚本:${run.script_decision}`
            : '';
        const rulePart = run.rule_name ? ` · 规则「${run.rule_name}」` : '';
        line.append(
          `${run.created_at ? timestamp(run.created_at) : ''} · ${AUTOMATION_EVENT_SHORT_LABELS[run.event_type] || run.event_type}${rulePart} · ${label}${scriptPart}${linePart}`,
          run.reason ? `（${run.reason}）` : '',
        );
        if (run.task_id) {
          line.append(' · ', consoleLink(`#/tasks/${encodeURIComponent(run.task_id)}`, `查看任务 ${run.task_id.slice(0, 8)}`));
        }
        recBox.append(line);
      }
    } else {
      recBox.append(note('暂无自动化执行记录。'));
    }
  };

  void load();
  return { reload: load };
}

// Backwards-compatible alias for any caller referencing the previous name.
function renderEventTriggerEditor(panel, ctx) {
  return renderUnifiedAutomationRules(panel, ctx);
}
