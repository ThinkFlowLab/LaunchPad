// Project work pages live in the scope navigation; settings share one secondary category list.
// Loaded after app.js and views.js and reuses their helpers.
const projectSections = [
  ['overview', '项目总览'],
  ['delivery', '交付主线'],
  ['management', '管理助手'],
  ['inbox', '待处理'],
  ['ai', 'AI 团队'],
  ['costs', '用量与成本'],
  ['new-task', '新建任务'],
  ['release', '发版本'],
  ['knowledge', '项目知识'],
  ['activity', '运行状态'],
  ['basic', '基本与自动化'],
  ['automation', '自动化规则'],
  ['roles', '角色与工作流'],
  ['model', '模型'],
  ['machine', '运行环境'],
  ['schedules', '定时与通知'],
  ['members', '成员与权限'],
  ['integrations', '接入与对外'],
  ['approval-policy', '审批策略'],
  ['board-editor', '公开看板'],
];
// Eight role-uniform project settings categories organized purely by business domain (role configuration is entered from AI 团队 → 角色池).
const projectSettingsSections = [
  ['basic', '基本与自动化', '项目概况、权限上限、自动合并、分支标签与危险操作'],
  ['automation', '自动化规则', '0 LLM 离线建议、统一确定性规则与脚本、事件来源、Actions 兜底与 AI 分派提示词'],
  ['model', '模型', '项目默认模型、项目专属模型、共享模型与 CLI 本地配置'],
  ['machine', '运行环境', '虚拟电脑、资源与节点、预编译构建、工具卷、环境密钥与 SSH 主机'],
  ['schedules', '定时与通知', '项目定时任务与飞书通知订阅'],
  ['members', '成员与权限', '项目成员授权来源与本地项目管理员分配'],
  ['integrations', '接入与对外', 'GitHub 处理账号与公开看板'],
  ['approval-policy', '审批策略', '审批策略变更提案、回放对比与确认应用'],
];
function isSuperAdminUser() { return typeof me !== 'undefined' && me?.role === 'super_admin'; }
function visibleProjectSettingsSections() {
  return [...projectSettingsSections];
}
function isProjectSettingsSection(section) {
  return projectSettingsSections.some(([key]) => key === section);
}
const projectAiViews = ['decisions', 'running', 'history', 'roles'];
function projectAiCaption(item) {
  return projectAiViews.includes(item) ? t('nav.ai_' + item) : null;
}
// The phone picker retains the existing work destinations. Desktop groups AI views in the sidebar.
function projectWorkSections() {
  return [['overview', t('nav.project_overview')], ['inbox', t('nav.inbox')], ['management', t('nav.management')],
    ['board-editor', t('nav.public_board')], ['release', t('nav.project_release')], ['knowledge', t('nav.project_knowledge')],
    ['activity', t('nav.project_activity')], ['costs', t('nav.costs')]];
}
function projectNavigationGroups() {
  const work = projectWorkSections();
  const inboxIndex = work.findIndex(([key]) => key === 'inbox');
  const mobileWork = inboxIndex >= 0
    ? [...work.slice(0, inboxIndex + 1), ['ai/roles', t('nav.ai_roles')], ...work.slice(inboxIndex + 1)]
    : [...work, ['ai/roles', t('nav.ai_roles')]];
  return [
    [t('nav.project_work'), mobileWork],
    [t('nav.project_settings_group'), projectSettingsSections],
  ];
}
function projectQueryParams(hash = location.hash) {
  const idx = String(hash || '').indexOf('?');
  return new URLSearchParams(idx >= 0 ? String(hash).slice(idx + 1) : '');
}
// Reusable accessible in-page tab strip for multi-tab project settings sections.
function projectSubTabs(ariaLabel, items, activeKey) {
  const nav = element('nav', '', 'project-subtabs');
  nav.setAttribute('aria-label', ariaLabel);
  for (const item of items) {
    const tabLink = element('a', item.label, 'project-subtab');
    tabLink.href = item.href;
    if (item.testId) tabLink.dataset.testid = item.testId;
    if (item.key === activeKey) tabLink.setAttribute('aria-current', 'page');
    nav.append(tabLink);
  }
  return nav;
}
// Backward-compatible redirects for retired / consolidated project section URLs (#1555).
let pendingProjectFocus = null;
function normalizeProjectHash(hash = location.hash) {
  const raw = String(hash || '');
  const qIdx = raw.indexOf('?');
  const path = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const query = qIdx >= 0 ? raw.slice(qIdx + 1) : '';
  const match = /^#\/projects\/([1-9]\d*)(?:\/([a-z-]+)(?:\/([\w.-]+))?)?$/.exec(path);
  if (!match) return null;
  const [, id, section, item] = match;
  if (!section) return null;
  const params = new URLSearchParams(query);
  if (section === 'delivery' && !item) {
    return { hash: `#/projects/${id}/overview/delivery-progress` };
  }
  if (section === 'overview' && (item === 'delivery' || item === 'ops')) {
    return { hash: `#/projects/${id}/overview` };
  }
  if (section === 'overview' && item) {
    if (item === 'objects' || item === 'issues' || item === 'prs') {
      const nextParams = new URLSearchParams();
      const f = params.get('filter') || '';
      if (f === 'high_risk_stale' || params.get('high_risk') === '1') nextParams.set('high_risk', '1');
      if (f === 'conflicted' || params.get('conflicted') === '1') nextParams.set('conflicted', '1');
      if (params.get('only_bot') === '1') nextParams.set('origin', 'bot');
      return { hash: `#/projects/${id}/overview/delivery-progress${nextParams.size ? '?' + nextParams : ''}` };
    }
    const issueLegacy = /^issues\.(all|pr_opened|developing|needs_human|needs_information|human_decision_required|blocked|skipped|pending)(?:\.(\d+))?$/.exec(item);
    if (issueLegacy) {
      const bucket = ['needs_human', 'needs_information', 'human_decision_required', 'blocked'].includes(issueLegacy[1]) ? 'needs_human'
        : issueLegacy[1] === 'developing' ? 'bot_working'
          : issueLegacy[1] === 'skipped' ? 'done' : 'all';
      return { hash: bucket === 'all' ? `#/projects/${id}/overview/delivery-progress` : `#/projects/${id}/overview/delivery-progress.${bucket}` };
    }
    const prLegacy = /^prs\.(all|ready_for_human_review|needs_attention|revising|reviewing|reviewed|draft|pending|merged|closed_unmerged)(?:\.(\d+))?$/.exec(item);
    if (prLegacy) {
      const bucket = ['ready_for_human_review', 'needs_attention', 'reviewed'].includes(prLegacy[1]) ? 'needs_human'
        : ['revising', 'reviewing'].includes(prLegacy[1]) ? 'bot_working'
          : ['draft', 'pending'].includes(prLegacy[1]) ? 'waiting_ci_or_queue'
            : ['merged', 'closed_unmerged'].includes(prLegacy[1]) ? 'done' : 'all';
      const nextParams = new URLSearchParams();
      const f = params.get('filter') || '';
      if (f === 'high_risk_stale' || params.get('high_risk') === '1') nextParams.set('high_risk', '1');
      if (f === 'conflicted' || params.get('conflicted') === '1') nextParams.set('conflicted', '1');
      const base = bucket === 'all' ? `#/projects/${id}/overview/delivery-progress` : `#/projects/${id}/overview/delivery-progress.${bucket}`;
      return { hash: `${base}${nextParams.size ? '?' + nextParams : ''}` };
    }
  }
  if (section === 'notes') return { hash: `#/projects/${id}/knowledge` + (query ? '?' + query : '') };
  if (section === 'triggers') return { hash: `#/projects/${id}/automation`, focus: 'automation-event-intake' };
  if (section === 'basic') {
    const tab = params.get('tab') || '';
    const focus = params.get('focus') || '';
    if (tab === 'events' || focus === 'project-events' || focus === 'events') {
      return { hash: `#/projects/${id}/automation`, focus: 'automation-event-intake' };
    }
    if (focus === 'required-checks') {
      return { hash: `#/projects/${id}/basic`, focus: 'required-checks' };
    }
  }
  if (section === 'schedules') {
    const tab = params.get('tab') || '';
    if (tab === 'events') return { hash: `#/projects/${id}/automation`, focus: 'automation-rules-table' };
    if (tab === 'guard') return { hash: `#/projects/${id}/automation`, focus: 'actions-schedule-guard' };
  }
  if (section === 'secrets') return { hash: `#/projects/${id}/machine?tab=secrets` };
  if (section === 'board') return { hash: `#/projects/${id}/integrations?tab=board` };
  if (section === 'admin') {
    const tab = params.get('tab') || '';
    if (tab === 'compute') return { hash: `#/projects/${id}/machine` };
    if (tab === 'ssh') return { hash: `#/projects/${id}/machine?tab=ssh` };
    if (tab === 'eval') return { hash: `#/projects/${id}/roles?tab=eval` };
    if (tab === 'skill-candidates') return { hash: `#/projects/${id}/roles?tab=skill-candidates` };
    return { hash: `#/projects/${id}/basic` };
  }
  if (section === 'members') {
    const tab = params.get('tab') || '';
    if (tab === 'account') return { hash: `#/projects/${id}/integrations` };
    if (tab === 'board') return { hash: `#/projects/${id}/integrations?tab=board` };
  }
  if (section === 'workflows') {
    if (item === 'rules.files') return { hash: `#/projects/${id}/roles?tab=library`, focus: 'rule-sources' };
    return { hash: `#/projects/${id}/automation`, focus: 'automation-dispatch-prompt' };
  }
  if (section === 'rules') return { hash: `#/projects/${id}/roles?tab=library`, focus: 'rule-sources' };
  if (['tasks', 'review', 'development'].includes(section)) return { hash: `#/projects/${id}/roles` };
  if (section === 'roles') {
    const hasDispatchQuery = ['dispatch', 'dispatch_state', 'dispatch_decision', 'dispatch_type', 'dispatch_from', 'dispatch_until'].some(k => params.has(k));
    if (hasDispatchQuery) return { hash: `#/projects/${id}/activity` + (query ? '?' + query : '') };
    const view = params.get('view');
    const tab = params.get('tab');
    if (!item && (view === 'skills' || view === 'library')) return { hash: `#/projects/${id}/roles?tab=library` };
    if (!item && (view === 'manager' || tab === 'manager')) return { hash: `#/projects/${id}/automation`, focus: 'automation-dispatch-prompt' };
  }
  return null;
}
// The only files the bot reads from a repository are its skills (#935): the rule texts are Manager prompt sections, the
// labels project settings and the computer the machine page. layerNames still names the sources of older records.
const layerNames = { builtin: '内置默认', console: '项目控制台', repository: '仓库文件' };
const ruleInfo = path => [path, 'skill ' + path.replace(/^\.agents\/skills\/|\/SKILL\.md$/g, ''), '全部任务', 'tasks'];
const specFields = ['cpus', 'memory_mb', 'pids', 'tmp_mb'];
const packagesText = list => (list || []).join(' '), envText = env => Object.entries(env || {}).map(([k, v]) => `${k}=${v}`).join('\n');
const bytes = value => value == null ? '—' : value >= 1073741824 ? (value / 1073741824).toFixed(2) + ' GB' : value >= 1048576 ? (value / 1048576).toFixed(1) + ' MB' : Math.round(value / 1024) + ' KB';
function parseEnv(text) {
  const env = {};
  text.split('\n').forEach((line, index) => {
    if (!line.trim() || line.trim().startsWith('#')) return; const at = line.indexOf('=');
    if (at < 1) throw new Error(`环境变量第 ${index + 1} 行需要写成 名称=值`); env[line.slice(0, at).trim()] = line.slice(at + 1);
  });
  return env;
}
// The project's capability ceiling (#850): the one setting of what the bot may write here, on the GitHub write ladder
// (#1540) that roles, Feishu groups and personal grants share. Each tier includes the one above it in this list.
const projectCeilingOptions = [
  ['read', '只读', '在飞书和控制台里回答、检视讨论；不在 GitHub 上写任何内容。'],
  ['comment', '可评论', '在 Issue 和 PR 上评论、发检视和行内评论。'],
  ['issue', '可提 Issue', '另外可以新建 Issue，改 Issue 和 PR 的标题、正文、开关状态，加删标签、指派负责人（assignees）、里程碑、请求检视人；Actions 失败可以重跑。不改代码。'],
  ['develop', '可开 PR', '另外可以改代码、交付 bot PR、更新 PR 分支，触发或取消 Actions 工作流（例如定时触发 Nightly）。飞书群和助手自己不开 PR，派出的任务可以。'],
  ['merge', '可合并', '另外可以按下方的自动合并策略合并 PR；打开「允许直接写分支」时，项目角色还可以直接写文件和分支。']];
const projectCeilingTitle = level => projectCeilingOptions.find(([value]) => value === level)?.[1] || level;
const projectCeilingCovers = (level, needed) => projectCeilingOptions.findIndex(([value]) => value === level) >= projectCeilingOptions.findIndex(([value]) => value === needed);
// The auto-merge policy (#1170): whether agents merge pull requests on their own. The API value is the first entry.
const projectAutoMergeOptions = [
  ['disallow', '不允许自动合并', 'Agent 不自行合并或送入合并队列，bot 自己的 PR 也一样；只有对仓库有写权限的维护者在 GitHub 评论、飞书或管理会话里明确要求合并某条 PR 时才合并。默认是这一档。'],
  ['non_bot_only', '不自动合并 bot 开发的 PR', 'bot 开发的 PR 仍要维护者明确要求才合并；其他 PR 满足仓库规则时，Agent 可以自动合并。'],
  ['allow_all', '允许所有自动合并', '包括 bot 自己的 PR，满足仓库规则时 Agent 都可以自动合并。']];
const projectCeilingOf = policy => policy.capability_ceiling || (policy.development_enabled ? 'merge' : policy.review_enabled ? 'issue' : 'read');
