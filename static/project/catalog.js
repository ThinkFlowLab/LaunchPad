// A project's pages. The sidebar and the phone's page picker list the entries (projectWorkEntries); a page that is not an
// entry of its own belongs to one (projectEntryOf), which stays highlighted while the page is open.
// Loaded after app.js and views.js and reuses their helpers.
const projectSections = [
  ['tasks', 'nav.project_tasks'],
  ['health', 'nav.project_health'],
  ['delivery', 'nav.project_delivery'],
  ['ai', 'nav.ai'],
  ['roles', 'nav.ai'],
  ['automation', 'nav.automation'],
  ['schedules', 'nav.automation'],
  ['activity', 'nav.automation'],
  ['release', 'nav.project_release'],
  ['knowledge', 'nav.project_knowledge'],
  ['costs', 'nav.costs'],
  ['management', 'nav.assistant'],
  ['new-task', 'nav.new_task'],
  ['basic', '基本与自动化'],
  ['model', '模型'],
  ['machine', '运行环境'],
  ['members', '成员与权限'],
  ['integrations', '接入与对外'],
  ['approval-policy', '审批策略'],
  ['audit', 'nav.project_audit'],
  ['board-editor', 'nav.public_board'],
];
// Project settings by business domain. Roles are configured in AI 团队, rules and schedules in 自动化.
const projectSettingsSections = [
  ['basic', '基本与自动化'],
  ['model', '模型'],
  ['machine', '运行环境'],
  ['members', '成员与权限'],
  ['integrations', '接入与对外'],
  ['approval-policy', '审批策略'],
  ['audit', 'nav.project_audit'],
];
// The pages 自动化 is made of, as the tabs under its title.
const projectAutomationPages = [['automation', 'nav.automation_rules'], ['schedules', 'nav.automation_schedules'], ['activity', 'nav.automation_records']];
const projectCaption = caption => caption.startsWith('nav.') ? t(caption) : caption;
function isSuperAdminUser() { return typeof me !== 'undefined' && me?.role === 'super_admin'; }
function isProjectSettingsSection(section) {
  return projectSettingsSections.some(([key]) => key === section);
}
// The sidebar's project entries, in order; 项目设置 follows them.
function projectWorkEntries({ canRelease = false } = {}) {
  return [['tasks', t('nav.project_tasks')], ['ai/roles', t('nav.ai')], ['automation', t('nav.automation')],
    ...(canRelease ? [['release', t('nav.project_release')]] : []),
    ['knowledge', t('nav.project_knowledge')], ['board-editor', t('nav.public_board')], ['costs', t('nav.costs')]];
}
function projectEntryOf(section) {
  if (isProjectSettingsSection(section)) return 'basic';
  if (section === 'ai' || section === 'roles') return 'ai/roles';
  if (projectAutomationPages.some(([key]) => key === section)) return 'automation';
  return ['health', 'delivery', 'new-task'].includes(section) ? 'tasks' : section;
}
function projectQueryParams(hash = location.hash) {
  const idx = String(hash || '').indexOf('?');
  return new URLSearchParams(idx >= 0 ? String(hash).slice(idx + 1) : '');
}
// The in-page tab strip. An item with a `count` shows it after its name; null means it is not known yet.
function projectSubTabs(ariaLabel, items, activeKey) {
  const nav = element('nav', '', 'project-subtabs');
  nav.setAttribute('aria-label', ariaLabel);
  for (const item of items) {
    const tabLink = element('a', item.label, 'project-subtab');
    tabLink.href = item.href;
    if (item.testId) tabLink.dataset.testid = item.testId;
    if (item.key === activeKey) tabLink.setAttribute('aria-current', 'page');
    if (item.count !== undefined) { const count = element('strong', item.count === null ? '' : String(item.count), 'project-subtab-count'); count.dataset.tabCount = item.key; tabLink.append(count); }
    nav.append(tabLink);
  }
  return nav;
}
// Where the pages that 任务 replaced went: 项目总览 and its tabs, the project inbox, and three of the AI 团队 views.
// Saved links, GitHub comments and Feishu cards keep their filters. Returns the address below the project, or null.
function projectWorkRedirect(section, item, params) {
  const to = (path, next = {}) => {
    const query = new URLSearchParams(Object.entries(next).filter(([name, value]) => value && value !== '0' && (value !== 'all' || name === 'days')));
    return path + (query.size ? '?' + query : '');
  };
  const keep = (...names) => Object.fromEntries(names.map(name => [name, params.get(name)]));
  const runs = (group, offset) => to('tasks/all', { each: '1', group, offset, ...keep('q', 'trigger') });
  // The mainline tab of each old bucket, and the old filters that still exist under the same name.
  const tabs = { needs_human: 'tasks', bot_working: 'tasks/running', waiting_ci_or_queue: 'tasks/checks', done: 'tasks/done', all: 'tasks/all' };
  const list = (bucket, offset) => {
    const focus = params.get('filter') || '';
    return to(tabs[bucket], { ...keep('q', 'type', 'origin', 'sort', 'gate_failed', 'in_queue'), offset,
      ...(params.get('only_bot') === '1' ? { origin: 'bot' } : {}),
      high_risk: focus === 'high_risk_stale' ? '1' : params.get('high_risk'), conflicted: focus === 'conflicted' ? '1' : params.get('conflicted') });
  };
  if (section === 'inbox') return to('tasks', { offset: item });
  if (section === 'delivery' && !item) return list('all');
  if (section === 'ai') {
    if (item === 'decisions') return to('tasks', { mine: '1' });
    if (item === 'running') return to('tasks/running', keep('q'));
    if (item === 'history') return to('tasks/all', { each: '1', group: 'history', ...keep('role', 'status', 'q', 'offset'), days: params.get('days') });
    return item ? null : 'ai/roles';
  }
  if (section !== 'overview') return null;
  if (['health', 'summary'].includes(item)) return 'health';
  const [view, group = '', offset = ''] = item.split('.');
  // 全部任务表: overview/tasks.<group>.<offset>, and the older overview/<group>.<offset>.
  if (view === 'tasks') return runs(group, offset);
  if (['all', 'active', 'queued', 'attention', 'completed'].includes(view)) return runs(view, group);
  if (view === 'delivery-progress') return list(Object.hasOwn(tabs, group) ? group : 'all', offset);
  if (view === 'objects') return list('all');
  if (view === 'issues') return list({ needs_human: 'needs_human', needs_information: 'needs_human', human_decision_required: 'needs_human', blocked: 'needs_human', developing: 'bot_working', skipped: 'done' }[group] || 'all');
  if (view === 'prs') return list({ ready_for_human_review: 'needs_human', needs_attention: 'needs_human', reviewed: 'needs_human', revising: 'bot_working', reviewing: 'bot_working',
    draft: 'waiting_ci_or_queue', pending: 'waiting_ci_or_queue', merged: 'done', closed_unmerged: 'done' }[group] || 'all');
  return ['', 'workbench', 'delivery', 'ops'].includes(view) ? 'tasks' : null;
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
  const work = projectWorkRedirect(section, item || '', params);
  if (work) return { hash: `#/projects/${id}/${work}` };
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
  if (['review', 'development'].includes(section)) return { hash: `#/projects/${id}/roles` };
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
