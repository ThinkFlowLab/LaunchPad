// The next step is the first thing under the title, above the timeline and the side panel on every screen width.
function renderTaskNext(task, roles, purposes) {
  const text = taskNextStep(task, task.structured, roles, purposes), line = $('task-next-text');
  if (line.textContent !== text) line.textContent = text;
  $('task-next').hidden = false;
}
// Read-only process progress (#49 S1): stages, the latest readable action, the files the task proposes/changed and the
// latest local verification commands. The server sends only whitelisted, redacted fields; the panel never reads raw
// model output or secrets.
const progressStageStateLabels = { done: '已完成', active: '进行中', pending: '未开始', skipped: '已跳过' };
const progressVerifyLabels = { passed: ['通过', 'success'], failed: ['失败', 'danger'], running: ['运行中', 'info'] };
let currentTaskProgress = null;
function renderTaskProgress(progress) {
  const host = $('task-progress');
  if (!host) return;
  currentTaskProgress = progress || null;
  host.replaceChildren();
  if (!progress || !Array.isArray(progress.stages)) { host.hidden = true; return; }
  host.hidden = false;

  const head = element('div', '', 'task-progress-head');
  head.append(element('h3', '过程进度', 'task-progress-title'));
  const meta = element('div', '', 'task-progress-meta');
  if (progress.stage?.label) meta.append(badge('当前阶段：' + progress.stage.label, 'info'));
  if (typeof progress.elapsed_ms === 'number') meta.append(element('span', '已耗时 ' + formatDurationMs(progress.elapsed_ms), 'muted'));
  if (progress.running) meta.append(badge('运行中', 'info'));
  head.append(meta);

  const stages = element('ol', '', 'task-progress-stages');
  for (const stage of progress.stages) {
    const state = progressStageStateLabels[stage.state] ? stage.state : 'pending';
    const item = element('li', '', 'task-progress-stage task-progress-stage-' + state + (progress.stage?.key === stage.key ? ' task-progress-stage-current' : ''));
    item.dataset.stage = stage.key;
    item.dataset.state = state;
    const label = element('span', stage.label, 'task-progress-stage-label');
    const stateText = element('span', progressStageStateLabels[state], 'task-progress-stage-state');
    item.append(label, stateText);
    stages.append(item);
  }
  host.append(head, stages);

  if (progress.current_action) {
    const action = element('p', '', 'task-progress-action');
    action.dataset.testid = 'task-progress-action';
    action.append(element('strong', '当前动作：', 'task-progress-key'), element('span', progress.current_action.text || '—'));
    host.append(action);
  }

  const files = progress.files || { proposed: [], changed: [] };
  const fileBox = element('div', '', 'task-progress-files');
  fileBox.dataset.testid = 'task-progress-files';
  const fileList = (title, items, state) => {
    const row = element('div', '', 'task-progress-file-row');
    row.append(element('span', title, 'task-progress-key'));
    if (!items.length) { row.append(element('span', '尚无记录', 'muted')); return row; }
    const list = element('ul', '', 'task-progress-file-list');
    for (const path of items) {
      const item = element('li', '');
      item.dataset.fileState = state;
      item.append(element('code', path));
      list.append(item);
    }
    row.append(list);
    return row;
  };
  fileBox.append(fileList('拟改文件', files.proposed || [], 'proposed'), fileList('已改文件', files.changed || [], 'changed'));
  host.append(fileBox);

  const verification = progress.verification || { total: 0, passed: 0, failed: 0, running: 0, latest: [] };
  const verifyBox = element('div', '', 'task-progress-verification');
  verifyBox.dataset.testid = 'task-progress-verification';
  const verifyHead = element('div', '', 'task-progress-file-row');
  verifyHead.append(element('span', '最近验证', 'task-progress-key'), element('span', progressElapsedSummary(verification), 'muted'));
  verifyBox.append(verifyHead);
  if (verification.latest?.length) {
    const list = element('ul', '', 'task-progress-verify-list');
    for (const item of verification.latest) {
      const [label, tone] = progressVerifyLabels[item.state] || [item.state || '已执行', ''];
      const row = element('li', '');
      row.append(badge(label, tone), element('code', item.command || '—'));
      if (item.state !== 'running' && item.exit_code !== null && item.exit_code !== undefined) row.append(element('span', '退出码 ' + item.exit_code, 'muted'));
      list.append(row);
    }
    verifyBox.append(list);
  } else verifyBox.append(element('p', noVerificationText, 'muted'));
  host.append(verifyBox);
}
// Said the same way in the progress panel and the delivery summary: only these commands count as verification.
const noVerificationText = '没有测试、类型检查、lint 或构建命令的运行记录。';
function progressElapsedSummary(v) {
  const parts = [];
  if (v.passed) parts.push(`通过 ${v.passed}`);
  if (v.failed) parts.push(`失败 ${v.failed}`);
  if (v.running) parts.push(`运行中 ${v.running}`);
  return v.total ? `共 ${v.total} 条${parts.length ? ' · ' + parts.join(' · ') : ''}` : '暂无';
}
// Read-only trust-delivery summary (#49 S5): reuses the #44 walkthrough/compliance shapes and adds the task-only
// delivery_summary fields. The server sends whitelisted, redacted fields; the panel only renders them, it never
// replaces the PR description or the published summary comment.
let currentTaskDeliverySummary = null;
const deliveryMilestoneLabels = { start: '开始', plan: '方案', completed: '完成', stopped: '停止', steering: '人工指导' };
const deliveryVerifyLabels = { passed: ['通过', 'success'], failed: ['失败', 'danger'], running: ['运行中', 'info'] };
function deliverySummaryTime(at) { if (!at) return ''; const ms = Date.parse(at); return Number.isNaN(ms) ? '' : timestamp(at); }
function deliverySummarySections(summary) {
  const nodes = [];
  const data = summary?.delivery_summary;
  if (!data) return nodes;
  const section = (title, testid, content) => {
    const box = element('div', '', 'task-delivery-section');
    box.dataset.testid = testid;
    box.append(element('h4', title, 'task-delivery-section-title'), content);
    nodes.push(box);
  };
  const muted = text => element('p', text, 'muted');
  const list = (items, className) => {
    const ul = element('ul', '', className || 'task-delivery-list');
    for (const item of items) { const li = element('li', ''); if (item instanceof Node) li.append(item); else li.textContent = String(item); ul.append(li); }
    return ul;
  };
  const labeled = (title, ...values) => { const p = element('p', '', 'task-delivery-line'); p.append(element('strong', title + '：', 'task-delivery-key'), ...values); return p; };
  const intent = data.intent;
  if (intent && (intent.goal || intent.criteria?.length)) {
    const wrap = element('div');
    if (intent.goal) wrap.append(element('p', intent.goal, 'say'));
    if (intent.criteria?.length) wrap.append(element('p', '验收标准', 'muted'), list(intent.criteria));
    section('改动意图', 'delivery-summary-intent', wrap);
  } else section('改动意图', 'delivery-summary-intent', muted('暂无改动意图记录。'));

  if (summary.walkthrough?.layers?.length) {
    const wrap = element('div');
    const ol = element('ol', '', 'task-delivery-walkthrough');
    for (const layer of summary.walkthrough.layers) {
      const li = element('li', '');
      li.append(element('strong', layer.title || ''));
      if (layer.summary) li.append(element('p', layer.summary));
      if (layer.files?.length) {
        const files = element('ul', '', 'task-delivery-files');
        for (const file of layer.files) { const fi = element('li', ''); fi.append(element('code', file)); files.append(fi); }
        li.append(files);
      }
      ol.append(li);
    }
    wrap.append(ol);
    if (summary.walkthrough.impact) wrap.append(labeled('影响面', element('span', summary.walkthrough.impact)));
    section('分层改动导读', 'delivery-summary-walkthrough', wrap);
  } else section('分层改动导读', 'delivery-summary-walkthrough', muted('暂无分层改动导读记录。'));

  if (summary.compliance?.length) {
    const wrap = element('div', '', 'task-delivery-compliance');
    for (const entry of summary.compliance) {
      const box = element('div', '', 'task-delivery-compliance-issue');
      box.append(element('strong', 'Issue #' + entry.issue_number + ' 验收对照'));
      const ul = element('ul', '', 'task-delivery-list');
      for (const req of entry.requirements || []) {
        const li = element('li', '');
        const [label, tone] = req.status === 'missing' ? ['疑似遗漏', 'warning'] : ['已覆盖', 'success'];
        li.append(badge(label, tone), element('span', req.requirement || ''));
        if (req.evidence) li.append(element('span', '（' + req.evidence + '）', 'muted'));
        ul.append(li);
      }
      box.append(ul);
      wrap.append(box);
    }
    section('关联 Issue 验收对照', 'delivery-summary-compliance', wrap);
  } else section('关联 Issue 验收对照', 'delivery-summary-compliance', muted('暂无关联 Issue 验收对照记录。'));

  if (data.milestones?.length) {
    const ol = element('ol', '', 'task-delivery-milestones');
    for (const milestone of data.milestones) {
      const li = element('li', '');
      const head = element('div', '', 'task-delivery-milestone-head');
      head.append(badge(deliveryMilestoneLabels[milestone.key] || milestone.key, milestone.key === 'steering' ? 'info' : ''));
      const when = deliverySummaryTime(milestone.at);
      if (when) head.append(element('span', when, 'muted'));
      if (milestone.actor) head.append(element('span', '· ' + milestone.actor, 'muted'));
      li.append(head);
      if (milestone.summary) li.append(element('p', milestone.summary));
      if (milestone.items?.length) li.append(labeled('主要改动', element('span', milestone.items.join('；'))));
      if (milestone.acceptance?.length) li.append(labeled('验收', element('span', milestone.acceptance.join('；'))));
      if (milestone.tests?.length) li.append(labeled('测试', element('span', milestone.tests.join('；'))));
      if (milestone.human_action) li.append(labeled('需要人做的', element('span', milestone.human_action)));
      ol.append(li);
    }
    section('过程里程碑', 'delivery-summary-milestones', ol);
  } else section('过程里程碑', 'delivery-summary-milestones', muted('暂无过程里程碑记录。'));

  const verification = data.verification || {};
  const verifyWrap = element('div');
  if (verification.total || verification.commands?.length || verification.reported_tests?.length) {
    if (!verification.total) verifyWrap.append(muted(noVerificationText));
    else verifyWrap.append(element('p', `通过 ${verification.passed || 0} · 失败 ${verification.failed || 0} · 运行中 ${verification.running || 0}`, 'muted'));
    if (verification.commands?.length) {
      const ul = element('ul', '', 'task-delivery-verify-list');
      for (const item of verification.commands) {
        const [label, tone] = deliveryVerifyLabels[item.state] || [item.state || '已执行', ''];
        const li = element('li', '');
        li.append(badge(label, tone), element('code', item.command || '—'));
        if (item.state !== 'running' && item.exit_code !== null && item.exit_code !== undefined) li.append(element('span', '退出码 ' + item.exit_code, 'muted'));
        const when = deliverySummaryTime(item.at);
        if (when) li.append(element('span', when, 'muted'));
        ul.append(li);
      }
      verifyWrap.append(ul);
    }
    if (verification.reported_tests?.length) verifyWrap.append(labeled('已汇报测试', element('span', verification.reported_tests.join('；'))));
    section('验证证据', 'delivery-summary-verification', verifyWrap);
  } else section('验证证据', 'delivery-summary-verification', muted(noVerificationText));

  if (data.risks_and_assumptions?.length) section('已知风险与假设', 'delivery-summary-risks', list(data.risks_and_assumptions));
  else section('已知风险与假设', 'delivery-summary-risks', muted('暂无已知风险与假设记录。'));
  return nodes;
}
function renderTaskDeliverySummary(summary) {
  const host = $('task-delivery-summary');
  currentTaskDeliverySummary = summary && summary.delivery_summary ? summary : null;
  if (!host) return;
  host.replaceChildren();
  if (!currentTaskDeliverySummary) { host.hidden = true; return; }
  host.hidden = false;
  const head = element('div', '', 'task-delivery-head');
  head.append(element('h3', '交付信任摘要', 'task-delivery-title'));
  const meta = element('div', '', 'task-delivery-meta');
  if (currentTaskDeliverySummary.target?.type && currentTaskDeliverySummary.target.number) meta.append(badge((currentTaskDeliverySummary.target.type === 'pr' ? 'PR #' : 'Issue #') + currentTaskDeliverySummary.target.number, 'info'));
  meta.append(element('span', '只读汇总，来自任务记录、里程碑、验证命令与最新检视结果。', 'muted'));
  head.append(meta);
  host.append(head, ...deliverySummarySections(currentTaskDeliverySummary));
}
const evidenceSource = source => source === 'policy_validation' ? '历史策略校验' : /^task_history:\d+$/.test(source) ? '任务记录 #' + source.slice(13) : source;
// Goal, candidate, evidence, acceptance and publication, each read from the task's own record. A part that has not
// happened yet says what produces it, so the card never looks like a plan the page made up.
function taskFactsCard(task, record, publications) {
  const section = card('任务事实'); section.classList.add('task-facts');
  const part = (title, status, ...nodes) => {
    const box = element('section', '', 'task-fact'), head = element('div', '', 'task-fact-head'); box.dataset.fact = title;
    head.append(element('h4', title), ...(status ? [status] : [])); box.append(head, ...nodes); section.append(box);
  };
  const list = items => { const ul = element('ul', '', 'task-fact-list'); for (const item of items) ul.append(item instanceof Node ? item : element('li', item)); return ul; };
  const contract = record.contract, candidate = record.candidate;
  part('目标', badge('需求版本 ' + record.revision), element('p', goalText(contract.goal), 'say'),
    facts([['验收条件', contract.criteria?.length ? list(contract.criteria) : '没有写明，按目标判断'], ['约束', contract.constraints?.length ? list(contract.constraints) : null],
      ['交付终点', contract.endpoint || '尚未明确'], ['选用的指南', record.selections?.length ? list(record.selections.map(p => `${p.id} · ${shortId(p.version)} · ${p.purpose}`)) : null]]));
  if (!candidate) part('候选', badge('还没有'), mutedLine('执行方提交成果后，候选固定在这里，之后的验收只认这一版。'));
  else part('候选', candidate.revision === record.revision ? badge('当前', 'info') : badge('基于旧需求版本', 'warning'),
    facts([['编号', shortId(candidate.id)], ['需求版本', candidate.revision], ['成果', candidate.artifacts.map(a => `${a.kind === 'code' ? '代码' : a.kind === 'report' ? '报告' : a.kind} ${shortId(a.version)}`).join('、')], ['提交时间', timestamp(candidate.created_at)]]));
  const evidence = candidate?.evidence || [];
  if (!evidence.length) part('证据', badge(candidate ? '没有附带' : '还没有'), mutedLine(candidate ? '这个候选没有附带证据；独立 QA 会自己检查，证据不足时退回。' : '随候选一起提交，例如命令执行结果和任务记录。'));
  else part('证据', badge(`${evidence.filter(e => e.verified).length}/${evidence.length} 已核验`, evidence.every(e => e.verified) ? 'success' : 'warning'),
    list(evidence.map(e => { const li = element('li', ''); li.append(element('span', evidenceSource(e.source)), badge(e.verified ? '已核验' : '未核验', e.verified ? 'success' : 'warning'), element('code', shortId(e.version))); return li; })));
  const verdict = record.pending || record.acceptance;
  if (!verdict) part('验收', badge(candidate ? '等待验收' : '还没有'), mutedLine(candidate ? '独立 QA 会在新的上下文里验收这个候选，执行方和主控都不能代替它。' : '有候选后，由独立 QA 在新的上下文里验收。'));
  else {
    const outcome = own(acceptanceLabels, verdict.outcome) || verdict.outcome, passing = ['pass', 'pass_with_issues'].includes(verdict.outcome);
    part('验收', badge(record.pending ? outcome + '（待发布确认）' : outcome, passing ? 'success' : 'warning'),
      facts([['验收的候选', shortId(verdict.candidate_id) + (candidate && verdict.candidate_id !== candidate.id ? '（不是当前候选）' : '')], ['结论', verdict.reason],
        ['还缺', verdict.gaps?.length ? list(verdict.gaps) : null], ['遗留项', verdict.residuals?.length ? list(verdict.residuals.map(r => `${r.key} · ${r.description}`)) : null]]));
    for (const f of record.followups || []) section.lastElementChild.append(button('查看遗留任务 ' + f.issue_key, () => openTask(f.task_id)));
  }
  if (publications?.length) {
    const rows = element('ul', '', 'history');
    for (const p of publications) {
      const row = element('li', ''), [caption, tone] = publicationStates[p.state] || [p.state, ''], name = publicationLabels[p.kind] || p.kind;
      row.append(p.response?.html_url ? link(p.response.html_url, name) : element('span', p.kind === 'label' && Array.isArray(p.response) ? `${name} ${p.response.map(l => l.name).join('、')}` : name), badge(caption, tone));
      rows.append(row);
    }
    part('发布', null, rows);
  } else part('发布', badge(terminalStates.includes(task.status) ? '没有写到 GitHub' : '还没有'), mutedLine(terminalStates.includes(task.status) ? '这个任务没有写到 GitHub 的内容，结果只留在控制台。' : '验收通过后，由控制面按工作类型允许的写入发布到 GitHub。'));
  return section;
}
// How the task ran: under the project controller or on its work type's own executor, and the delegations actually recorded.
function taskExecutionCard(task, record, roles, purposes) {
  const section = card('谁在执行'), controller = controllerOf(roles), qaRuns = roles?.runs.filter(run => run.role === 'qa').length || 0;
  section.classList.add('task-execution');
  if (!roles) section.append(mutedLine('读不到这个任务的角色记录。'));
  else if (task.origin?.source_kind === 'role' && task.origin.executor_role) section.append(element('p', `任务执行角色：${task.origin.executor_role_name || task.origin.executor_role}。实际运行与独立 QA 记录将在下方显示。`));
  else if (controller) {
    const definition = roles.snapshot(controller.snapshot_id);
    section.append(element('p', `团队协作：主控 ${roleLabel(controller.role, definition?.name)}（${harnessName(controller.harness)}${definition?.legacy ? '，旧配置沿用' : ''}）按需委派工作（简单任务也可直接完成），交付统一经独立 QA 门禁。`));
  } else section.append(element('p', '没有读取到主控记录；实际 Agent 和模型以运行记录为准。'));
  if (roles) section.append(facts([['独立 QA', qaRuns ? `运行过 ${qaRuns} 次，每次都是新的上下文` : record?.candidate ? '等待验收' : '有候选后验收']]));
  // The delegations in the order they were recorded, each with the harness of every run that executed it. A stage
  // timeline, once the server keeps one per task, belongs in this list too; until then nothing here is inferred from the
  // Manager prompt or the role configuration.
  const work = (roles?.assignments || []).filter(a => !['manager', 'qa'].includes(a.role));
  if (roles && !roles.complete) section.append(element('p', `委派记录没有读完：服务端的分页游标没有前进，下面只列出已读到的 ${roles.assignments.length} 条，看不出现在是谁在处理。`, 'endpoint-warning'));
  if (work.length) {
    const list = element('ol', '', 'role-work');
    for (const a of work) {
      const item = element('li', ''), head = element('div', '', 'role-work-head'), [caption, tone] = own({ running: ['进行中', 'info'], completed: ['已交回', 'success'], failed: ['失败', 'danger'] }, a.status) || [a.status, ''];
      head.append(element('strong', roleLabel(a.role, a.name)), element('span', a.harnesses.map(harnessName).join(' → ') || '—', 'muted'), badge(caption, tone));
      item.append(head);
      // A project's own role says what it is for; the built-in roles are explained on the 角色 page. Historical names come from the run's snapshot.
      if (!builtinRoleIds.has(a.role) && a.definitionMissing) item.append(element('p', '历史定义不可用：这次运行没有留下可读的角色快照，名称和职责不按现在的定义补写。', 'muted role-work-duty'));
      else if (!builtinRoleIds.has(a.role) && a.responsibility) item.append(element('p', '职责：' + a.responsibility, 'muted role-work-duty'));
      if (purposes[a.id]) item.append(element('p', purposes[a.id]));
      if (a.candidate_version) item.append(element('p', '看的是候选版本 ' + shortId(a.candidate_version), 'muted'));
      // A delegation that ran more than once (recovery, a new revision) shows each run, oldest first.
      if (a.runs.length > 1) item.append(mutedLine(`执行了 ${a.runs.length} 次：` + a.runs.map((run, at) => `第 ${at + 1} 次 ${harnessName(run.harness)}`
        + (at && own(recoveryModes, run.recovery_mode) ? '，' + own(recoveryModes, run.recovery_mode) : '') + '，' + (own(runCaptions, run.status) || run.status)
        + (run.stop_reason ? `（${own(stopReasons, run.stop_reason) || run.stop_reason}）` : '')).join('；') + '。'));
      list.append(item);
    }
    section.append(element('h4', '委派记录'), list, mutedLine('按实际记录的先后列出。这不是预设流程，也不授予权限：委派谁由主控按任务决定，写入只来自工作类型配置。'));
  } else if (controller && roles.complete) section.append(mutedLine('主控还没有委派工作。'));
  return section;
}
// Which events the Manager created or continued this task for, and why. Its brief explains the work; it grants nothing.
function taskDispatchCard(entries) {
  const section = card('事件分派'), list = element('ul', '', 'history');
  for (const entry of entries) {
    const item = element('li', '');
    item.append(element('strong', entry.relation === 'created' ? '因事件新建' : '续接事件'), ' ', element('span', entry.summary), element('p', '理由：' + (entry.reason || '—'), 'muted'));
    if (entry.brief?.goal) item.append(element('p', '简要说明：' + entry.brief.goal + (entry.brief.criteria?.length ? '（' + entry.brief.criteria.join('；') + '）' : ''), 'muted'));
    item.append(element('span', timestamp(entry.decided_at || entry.created_at), 'muted')); list.append(item);
  }
  section.append(list); return section;
}
// Granted writes of a generic task (#814): what it may deliver now, how the grant changed, and each run's delivery tools.
const writeTitles = { pull_request: '开或更新 bot PR', review: '发布 PR 检视', github: '评论、标签和 Issue' };
const deliveryToolTitles = { submit_report: '交报告', push_bot_branch: '推分支开 PR', open_pull_request: '开 PR', post_review: '发检视', github_write: '直接写 GitHub' };
const writeList = writes => writes?.length ? writes.map(write => writeTitles[write] || write).join('、') : '无（只能交报告）';
// Who changed the grant: a role by name, a person by account id (the list wraps long ids, see .history.wrap).
const grantActor = actor => /^role:/.test(actor || '') ? '角色 ' + actor.slice(5) : /^user:/.test(actor || '') ? '人工 ' + actor.slice(5) : actor || '—';
function taskWritesCard(writes) {
  const section = card('授权写入与交付工具');
  const narrowed = writes.granted.filter(write => !writes.effective.includes(write));
  section.append(facts([['已授予', writeList(writes.granted)], ['现在生效', narrowed.length ? `${writeList(writes.effective)}（项目或来源上限收窄了：${writeList(narrowed)}）` : null],
    ['交付工具', writes.tools.map(tool => deliveryToolTitles[tool] || tool).join('、')],
    ['开 PR 前', writes.pull_request_qa ? '需要独立 QA 通过' : '项目已关闭独立 QA 门槛（仍执行安全与冲突预检）']]));
  if (writes.changes?.length) {
    const list = element('ul', '', 'history wrap');
    for (const change of writes.changes) {
      const what = change.initial ? '创建时授予 ' + writeList(change.writes)
        : [change.added?.length ? '授予 ' + writeList(change.added) : '', change.removed?.length ? '收回 ' + writeList(change.removed) : ''].filter(Boolean).join('，') || '未变化';
      list.append(element('li', `${timestamp(change.at)} · ${what} · ${grantActor(change.actor)}${change.reason ? '：' + change.reason : ''}`));
    }
    section.append(element('p', '授予记录', 'muted'), list);
  }
  if (writes.runs?.length) {
    const list = element('ul', '', 'history wrap');
    for (const run of writes.runs) list.append(element('li', `第 ${run.attempt} 次尝试${run.role ? ' · ' + run.role : ''} · ${run.tools.map(tool => deliveryToolTitles[tool] || tool).join('、')}`));
    section.append(element('p', '各次运行开始时的交付工具', 'muted'), list);
  }
  return section;
}
// Why a development was allowed to start (#815): the label, a maintainer's comment, a rule of the Manager prompt, a group's
// grant or the requester's own authority.
function taskBasisCard(basis) {
  const section = card('开发依据'), rows = {
    label: [['依据', '有人加了开发标签'], ['标签', basis.label], ['加标签的人', basis.labeled_by]],
    maintainer_request: [['依据', '维护者在评论里要求'], ['评论人', `${basis.author}（${basis.permission}）`], ['评论', basis.excerpt]],
    project_rule: [['依据', 'Manager 提示词里的规则'], ['原文', basis.passage], ['提示词版本', basis.prompt_revision]],
    group_grant: [['依据', '飞书群的授权档位'], ['档位', basis.level], ['授权人', basis.grantor]],
    requester: [['依据', '提出请求的人自己的权限'], ['请求人', basis.principal]],
    own_issue: [['依据', 'bot 自己开的 Issue'], ['说明', basis.reason]] }[basis.kind] || [['依据', basis.kind]];
  section.append(facts(rows));
  if (basis.kind === 'maintainer_request' && basis.url) { const line = element('p'), link = element('a', '打开这条评论'); link.href = basis.url; link.target = '_blank'; link.rel = 'noreferrer'; line.append(link); section.append(line); }
  return section;
}
function taskRunHistoryCard(roles) {
  const section = card('实际运行记录');
  section.append(mutedLine('每次重试和恢复保留独立运行；下方 Agent、模型和配置取自该次运行快照。'));
  if (!roles) { section.append(mutedLine('角色运行记录读取失败，实际执行配置未知。')); return section; }
  if (!roles.runs.length) { section.append(mutedLine('没有角色运行记录；历史任务不补造运行。')); return section; }
  const list = element('div', '', 'task-run-history');
  for (const run of roles.runs.slice().reverse()) {
    const snapshot = roles.snapshot(run.role_snapshot), row = element('details', '', 'fold');
    const summary = element('summary', `${roleLabel(run.role, snapshot?.name)} · ${own(runCaptions, run.status) || run.status} · ${shortId(run.id)}`);
    row.append(summary, facts([['运行 ID', run.id], ['委派 ID', run.assignment_id || '未关联委派'],
      ['Agent', run.harness ? `${harnessName(run.harness)}${run.harness_version ? ' · ' + run.harness_version : ''}` : '未记录'],
      ['模型', snapshot?.model?.name || '快照未提供'], ['模型来源', ({ role: '角色覆写', workflow: '工作类型', project: '项目默认', external_harness: '外部 Agent 自带' })[snapshot?.model?.source] || '未知'],
      ['配置版本', snapshot?.config_revision == null ? '未记录' : String(snapshot.config_revision)],
      ['开始', timestamp(run.started_at) || '未记录'], ['结束', timestamp(run.ended_at) || (run.status === 'running' ? '尚未结束' : '未记录')],
      ['续接来源', run.resume_from_run_id || null], ['停止原因', stopReasons[run.stop_reason] || run.stop_reason || null]]));
    list.append(row);
  }
  section.append(list); return section;
}
// Active and recent webhook event subscriptions registered by the task (#1168).
const subscriptionStates = {
  active: ['等待触发', 'info'],
  matched: ['已命中', 'success'],
  timed_out: ['超时唤醒', 'warning'],
  cancelled: ['已取消', ''],
};
const subscriptionWakeLabels = {
  webhook_matched: 'Webhook 直接命中',
  webhook_script_matched: '筛选脚本确定性命中',
  manager_assigned: 'Manager 历史关联',
  timeout: '到达超时时间自动唤醒',
  scheduled: '定时唤醒到点',
  task_resumed: '任务已提前恢复，定时取消',
  task_inactive: '任务已结束，订阅取消',
  operator_cancelled: '人工取消订阅',
  agent_cancelled: 'Agent 主动取消',
};
// A scheduled wakeup carries no event filter and marks itself in hints (#39).
function isWakeupSubscription(sub) {
  return (sub.events || []).length === 0 && sub.hints?.scheduled === true;
}
function formatSubscriptionHints(hints) {
  if (!hints || typeof hints !== 'object') return null;
  const parts = [];
  if (hints.run_id != null) parts.push('run_id=' + hints.run_id);
  if (hints.workflow) parts.push('workflow=' + hints.workflow);
  if (hints.head_sha) parts.push('head_sha=' + String(hints.head_sha).slice(0, 12));
  if (hints.branch) parts.push('branch=' + hints.branch);
  if (hints.object_number != null) parts.push('#' + hints.object_number);
  if (hints.action) parts.push('action=' + hints.action);
  if (hints.conclusion) parts.push('conclusion=' + hints.conclusion);
  for (const [key, val] of Object.entries(hints)) {
    if (['run_id', 'workflow', 'head_sha', 'branch', 'object_number', 'action', 'conclusion', 'scheduled', 'previous_status', 'previous_error_code'].includes(key) || val == null || val === '') continue;
    parts.push(`${key}=${String(val)}`);
  }
  return parts.length ? parts.join(' · ') : null;
}
function formatSubscriptionFilterError(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const diag = JSON.parse(raw);
    if (diag && typeof diag === 'object' && diag.decision) {
      const parts = [diag.decision === 'error' ? '脚本错误' : '返回 unknown', diag.error_code || null, diag.line ? `第 ${diag.line} 行` : null].filter(Boolean);
      const countText = diag.occurrences > 1 ? `（累计 ${diag.occurrences} 次）` : '';
      return `${parts.join(' · ')}：${diag.reason || ''}${countText}`;
    }
  } catch {}
  return raw.slice(0, 200);
}
function taskSubscriptionsCard(task, subscriptions, canManage) {
  const section = card('事件订阅');
  section.classList.add('task-subscriptions');
  section.dataset.testid = 'task-subscriptions-card';
  const activeCount = subscriptions.filter(s => s.state === 'active').length;
  section.append(
    mutedLine(
      activeCount
        ? `当前有 ${activeCount} 条待触发订阅；等待期间不占用项目电脑并发名额，事件命中或到达超时时间后自动唤醒。`
        : '所有已登记订阅均已结束，保留最近触发或超时记录供核对。',
    ),
  );
  const list = element('ul', '', 'history wrap');
  for (const sub of subscriptions) {
    const item = element('li', '', 'audit-row');
    item.dataset.subscriptionId = sub.id;
    item.dataset.subscriptionState = sub.state;
    const [caption, tone] = own(subscriptionStates, sub.state) || [sub.state, ''];
    const timer = isWakeupSubscription(sub);
    const head = element('div', '', 'actions');
    head.append(element('strong', timer ? '定时唤醒' : ((sub.events || []).join(' / ') || '仓库事件')), badge(caption, tone));
    item.append(head);
    const hintText = formatSubscriptionHints(sub.hints);
    const timeoutIso = Number.isFinite(sub.timeout_at) ? new Date(sub.timeout_at).toISOString() : null;
    const wakeText = sub.wake_reason
      ? (own(subscriptionWakeLabels, sub.wake_reason) || sub.wake_reason) + (sub.matched_event ? `（${sub.matched_event}）` : '')
      : null;
    const filterErrorText = formatSubscriptionFilterError(sub.last_filter_error);
    item.append(
      facts([
        ['匹配线索', timer ? '到点自动继续，不等待仓库事件' : (hintText || (sub.filter_script ? '通过 QuickJS 筛选脚本确定性匹配' : '按所选仓库事件匹配'))],
        ['筛选脚本', sub.filter_script ? `已配置（${sub.filter_script.length} 字符，QuickJS 沙箱）` : null],
        ['最近脚本诊断', filterErrorText],
        ['备注说明', sub.note || null],
        [timer ? '唤醒时间' : '超时唤醒', timeoutIso ? timestamp(timeoutIso) : null],
        ['处理结果', wakeText],
        ['命中摘要', sub.matched_summary || null],
      ]),
    );
    if (sub.state === 'active' && canManage && !terminalStates.includes(task.status)) {
      const cancelBtn = button(
        timer ? '取消定时唤醒' : '取消订阅',
        async () => {
          cancelBtn.disabled = true;
          try {
            const cancelPath = timer
              ? `/api/tasks/${encodeURIComponent(task.id)}/wakeup/cancel`
              : `/api/tasks/${encodeURIComponent(task.id)}/subscriptions/${encodeURIComponent(sub.id)}/cancel`;
            await api(cancelPath, 'POST', {});
            await refreshTask();
          } catch (err) {
            cancelBtn.disabled = false;
            taskPollError = '';
            notice('task-error', readErrorText(err));
          }
        },
        'quiet',
      );
      cancelBtn.dataset.testid = (timer ? 'cancel-wakeup-' : 'cancel-subscription-') + sub.id;
      const footer = element('div', '', 'actions');
      footer.append(cancelBtn);
      item.append(footer);
    }
    list.append(item);
  }
  section.append(list);
  return section;
}
function renderTaskSide(detail, environment, roles = null, purposes = {}) {
  const { task, publications } = detail, side = $('task-side'); side.replaceChildren();
  const record = task.structured;
  // The task keeps the webhook delivery that created it; name it here so the chain can be walked back (#238).
  const sourceDelivery = record?.contract?.source?.delivery_id;
  if (task.origin || sourceDelivery) {
    const origin = card('任务来源与执行者'), served = task.origin ? [['来源消息', task.origin.source_message], ['父任务', task.origin.source_task_id]] : [];
    origin.append(note(task.origin ? taskOriginCaption(task.origin) : '来源：Webhook 投递'), facts(served));
    if (sourceDelivery) { origin.dataset.sourceDelivery = sourceDelivery; origin.append(facts([['来源投递', button('查看投递', () => openTaskDelivery(sourceDelivery).catch(error), 'quiet linkish')]])); }
    side.append(origin);
  }
  if (detail.event_subscriptions?.length) side.append(taskSubscriptionsCard(task, detail.event_subscriptions, detail.can_manage !== false));
  if (record) side.append(taskFactsCard(task, record, publications), taskExecutionCard(task, record, roles, purposes));
  side.append(taskRunHistoryCard(roles));
  if (detail.dispatch?.length) side.append(taskDispatchCard(detail.dispatch));
  if (detail.writes) side.append(taskWritesCard(detail.writes));
  if (detail.basis) side.append(taskBasisCard(detail.basis));
  const info = card('任务');
  info.append(facts([['优先级', task.priority || 'P2'], ['入队序号', String(task.queue_seq ?? '—')], ['阶段', phaseLabels[task.phase] || task.phase], ['尝试', `第 ${task.attempt} 次`], ['提交', task.head_sha?.slice(0, 12)],
    ...(taskStopText(task)?[['状态说明', taskStopText(task)]]:[[task.error_code==='repository_has_no_commit'?'等待原因':'故障', task.error_detail||(task.error_code==='pr_head_pending'?'PR 尚未指向刚推送的提交':ownershipErrors[task.error_code]||taskErrorText(task.error_code))],
    ['原因', task.error_code&&task.error_code!=='repository_has_no_commit'&&task.error_cause?faultSummary(task.error_code,task.error_cause):null], ['处理', task.error_code!=='repository_has_no_commit'?task.error_cause?.action:null]]), ['已推送提交',task.pushed_sha], ['创建', timestamp(task.created_at)], ['更新', timestamp(task.updated_at)]]));
  if (task.source_task_id) info.append(button('查看来源检视', () => openTask(task.source_task_id)));
  if (detail.can_manage !== false && !terminalStates.includes(task.status)) {
    const priority=element('select'),reason=element('input','','priority-reason-input');priority.setAttribute('aria-label','任务优先级');reason.placeholder='影响证据与调整理由';reason.setAttribute('aria-label','优先级调整理由');
    for(const level of ['P0','P1','P2','P3']){const option=element('option',level);option.value=level;priority.append(option);}priority.value=task.priority||'P2';
    info.append(mutedLine('P0 紧急止损 · P1 核心阻塞 · P2 正常开发 · P3 非核心完善；改级排到新级队尾，严格更高优先级会抢占运行中的低优先级任务，被抢占任务保留原排队序号、不消耗重试。'),priority,reason,button('调整优先级',async()=>{try{await api('/api/tasks/'+task.id+'/priority','POST',{priority:priority.value,reason:reason.value});await refreshTask();}catch(e){taskPollError='';notice('task-error',readErrorText(e));}}));
  }
  if(record?.relations?.length){const relations=card('关联任务');for(const r of record.relations){const target=r.source_task_id===task.id?r.target_task_id:r.source_task_id;relations.append(button(shortId(target)+' · '+r.relationship,()=>openTask(target)),element('p',r.reason,'muted'));}side.append(relations);}
  const result = resultCard(task); if (result) side.append(result);
  side.append(info,taskMetricsCard(task), computerCard(task, environment));
  // A task without a structured record still lists what was written to GitHub.
  if (!record && publications?.length) {
    const section = card('GitHub 发布记录'), list = element('ul', '', 'history');
    for (const p of publications) {
      const row = element('li', ''), [caption, tone] = publicationStates[p.state] || [p.state, ''], name = publicationLabels[p.kind] || p.kind;
      row.append(p.response?.html_url ? link(p.response.html_url, name) : element('span', p.kind === 'label' && Array.isArray(p.response) ? `${name} ${p.response.map(l => l.name).join('、')}` : name), badge(caption, tone));
      list.append(row);
    }
    section.append(list); side.append(section);
  }
  if(detail.history_page){const section=card('结构化过程记录'),index=element('a','按需查看分页索引');index.href='/api/tasks/'+encodeURIComponent(task.id)+'/events?limit=50';index.target='_blank';index.rel='noopener noreferrer';section.append(index,element('p','详情只保留最近 50 条索引；记录正文通过索引中的 source 引用读取。','muted'));side.append(section);}
  const raw = element('details', '', 'fold raw'); raw.append(element('summary', '原始数据'), element('pre', JSON.stringify(detail, null, 2), 'output')); side.append(raw);
}
function computerCard(task, environment) {
  const section = card('虚拟电脑（项目环境）');
  if (!environment) { section.append(element('p', '无法读取环境状态。', 'muted')); return section; }
  const env = environment.environment, pc = env.computer || {}, running = environment.running_tasks || [];
  const others = running.filter(other => other.id !== task.id).length, mine = running.length > others;
  const usage = mine ? (others ? `本任务正在使用，另有 ${others} 个任务同时执行` : '本任务正在使用') : running.length ? `正在执行 ${running.length} 个任务` : '空闲';
  const head = element('div', '', 'actions'); head.append(state(env.state), element('span', usage, 'muted')); section.append(head);
  section.append(facts([['容器', pc.container], ['代次', task.generation && env.generation && task.generation !== env.generation ? `当前 g${env.generation}，本任务用 g${task.generation}` : env.generation ? 'g' + env.generation : '待创建'],
    ['资源', pc.cpus ? `${pc.cpus} CPU · ${pc.memory_mb} MB 内存 · ${pc.pids} 进程` : null], ['网络', networkText(pc)]]));
  const actions = element('div', '', 'actions');
  actions.append(button('打开项目机器配置', () => { leaveTaskDetailPage(); openProject(task.repository_id, 'machine'); }), ...environmentButtons(env, running.length > 0, refreshTask, err => notice('task-error',readErrorText(err))));
  section.append(actions); return section;
}
function resultCard(task) {
  const result = task.result; if (!result) return null;
  const review = task.kind.startsWith('review.'), section = card(review ? '检视结论' : task.kind === 'task.request' ? '任务结果' : '开发结果');
  if (result.summary) section.append(element('p', result.summary, 'say'));
  if (review && Array.isArray(result.findings)) {
    section.append(element('p', `${result.findings.length} 条发现`, 'muted'));
    const list = element('ol', '', 'findings');
    for (const finding of result.findings) {
      const item = element('li', '');
      item.append(element('span', finding.format === 'inline' && finding.path ? `行内 · ${finding.path}:${finding.line}` : '讨论评论', 'call'), element('p', clipText(finding.body, 500)));
      if (finding.selection_reason) item.append(element('p', '选择理由：' + finding.selection_reason, 'muted'));
      list.append(item);
    }
    section.append(list);
  } else if (!review) {
    section.append(facts([['分支', result.branch], ['PR', result.pr_url ? link(result.pr_url, 'PR #' + result.pr_number) : null],
      ['测试', result.validation?.command && result.validation?.exit_code !== undefined ? `${result.validation.command} · 退出码 ${result.validation.exit_code}` : (result.test_command || result.validation?.command || null)], ['提交', result.sha?.slice(0, 12)]]));
  }
  // Non-PR results show the same trust-delivery structure in the task result card (#49 S5) as well as the dedicated block.
  if (!review && !result.pr_url && currentTaskDeliverySummary?.delivery_summary) {
    const box = element('div', '', 'task-delivery-embedded');
    box.dataset.testid = 'task-result-delivery-summary';
    box.append(element('h4', '交付信任摘要', 'task-delivery-title'), ...deliverySummarySections(currentTaskDeliverySummary));
    section.append(box);
  }
  return section;
}

$('logout').addEventListener('click', () => { if (taskView.open) leaveTaskDetailPage(); closeTaskPicker(); });


function browserEvidenceCard(task, evidence) {
  const section = card('浏览器证据');
  const total = Number(evidence.total_steps || evidence.steps.length) || evidence.steps.length;
  const shots = evidence.steps.filter(step => step.screenshot);
  const listed = evidence.truncated ? `仅展示最近 ${evidence.steps.length} 步（共 ${total} 步）` : `共 ${total} 步`;
  section.append(element('p', shots.length ? `${listed}，其中 ${shots.length} 张截图可打开查看。` : `${listed}，没有可查看的截图。`, 'muted'));
  const list = element('ol', '', 'browser-evidence');
  evidence.steps.forEach((step, index) => {
    const item = element('li', '');
    item.append(element('span', `${step.action} · ${step.result}`, step.error ? 'call' : ''));
    if (step.title) item.append(element('p', step.title, 'muted'));
    if (step.screenshot?.url) {
      const link = document.createElement('a');
      link.href = step.screenshot.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = '打开截图';
      const img = document.createElement('img');
      img.alt = `${step.action} 第 ${step.n} 步截图`;
      img.loading = 'lazy';
      // Only the first two screenshots are fetched immediately so a long run does not download every PNG at once.
      if (index < 2) img.src = step.screenshot.url;
      else {
        img.dataset.src = step.screenshot.url;
        const watch = new IntersectionObserver(entries => {
          for (const entry of entries) if (entry.isIntersecting) {
            img.src = img.dataset.src;
            delete img.dataset.src;
            watch.disconnect();
          }
        }, { rootMargin: '200px' });
        watch.observe(img);
      }
      item.append(img, link);
    }
    list.append(item);
  });
  section.append(list);
  return section;
}

function renderBrowserEvidence(detail) {
  const host = $('task-browser-evidence');
  if (!host) return;
  host.replaceChildren();
  if (detail.browser_evidence?.steps?.length) host.append(browserEvidenceCard(detail.task, detail.browser_evidence));
}


// #50 S3: the readable process timeline on the collaboration page. It only consumes the whitelisted delivery
// milestones and progress summary already loaded by the task page, never raw logs or private reasoning.
const collabMilestoneLabels = { start: '开始', plan: '方案', completed: '完成', stopped: '停止', steering: '人工指导' };
function renderTaskCollabTimeline(logs = []) {
  const host = $('task-collab-timeline');
  if (!host) return;
  const milestones = currentTaskDeliverySummary?.delivery_summary?.milestones || [];
  const progress = currentTaskProgress;
  host.replaceChildren();
  const addEntry = (caption, tone, at, nodes) => {
    const li = element('li', '', 'task-collab-entry');
    const head = element('div', '', 'task-collab-entry-head');
    head.append(badge(caption, tone));
    const when = deliverySummaryTime(at);
    if (when) head.append(element('span', when, 'muted'));
    li.append(head);
    for (const node of nodes) if (node) li.append(node);
    host.append(li);
  };
  for (const milestone of milestones) {
    const nodes = [];
    if (milestone.summary) nodes.push(element('p', milestone.summary, 'task-collab-entry-summary'));
    if (milestone.items?.length) nodes.push(element('p', '主要改动：' + milestone.items.join('；'), 'task-collab-entry-detail'));
    if (milestone.acceptance?.length) nodes.push(element('p', '验收：' + milestone.acceptance.join('；'), 'task-collab-entry-detail'));
    if (milestone.tests?.length) nodes.push(element('p', '测试：' + milestone.tests.join('；'), 'task-collab-entry-detail'));
    if (milestone.human_action) nodes.push(element('p', '需要人做的：' + milestone.human_action, 'task-collab-entry-detail'));
    if (milestone.actor) nodes.push(element('span', '操作者：' + milestone.actor, 'muted'));
    const tone = milestone.key === 'steering' ? 'info' : milestone.key === 'stopped' ? 'warning' : milestone.key === 'completed' ? 'success' : '';
    addEntry(collabMilestoneLabels[milestone.key] || milestone.key, tone, milestone.at, nodes);
  }
  if (!milestones.length && progress) {
    if (progress.stage?.label) addEntry('当前阶段', 'info', null, [element('p', progress.stage.label, 'task-collab-entry-summary')]);
    if (progress.current_action?.text) addEntry('当前动作', 'info', progress.current_action.at, [element('p', progress.current_action.text, 'task-collab-entry-summary')]);
  }
  if (!host.children.length) host.append(element('li', '尚无过程里程碑记录；任务推进后会在这里汇总阶段与人工指导。', 'muted task-collab-timeline-empty'));
}

// #50 S3: guidance history and composer state for the collaboration panel, built from the existing live-steering
// task logs. The composer stays mounted across the 2 s poll so typing is never reset.
const guidancePhaseLabels = { submitted: '已提交', delivered: '已投递', absorbed: '已吸收', unacknowledged: '未确认' };
function taskGuidanceEntries(logs = []) {
  const entries = [];
  for (const log of logs || []) {
    let value; try { value = JSON.parse(log.content); } catch { continue; }
    if (value?.type !== 'steering') continue;
    entries.push({
      phase: value.phase || 'submitted',
      instruction: value.instruction || '',
      summary: value.summary || '',
      actor: value.actor || '',
      source: value.source || '',
      at: log.created_at || null,
    });
  }
  return entries;
}
function renderTaskGuidance(task, detail, progress, logs = []) {
  const id = task?.id;
  const previous = taskGuidanceState && taskGuidanceState.taskId === id ? taskGuidanceState : null;
  const canManage = detail ? detail.can_manage !== false : previous?.canManage === true;
  const enabled = canManage && !terminalStates.includes(task?.status);
  taskGuidanceState = { taskId: id, enabled, canManage };
  const form = $('task-guidance-form'), input = $('task-guidance-input'), submit = $('task-guidance-submit'), readonly = $('task-guidance-readonly');
  if (form) form.hidden = !enabled;
  if (input) input.disabled = !enabled;
  if (submit) submit.disabled = !enabled || taskGuidanceSending;
  if (readonly) {
    readonly.hidden = enabled;
    readonly.textContent = enabled ? '' : canManage === false ? '当前账号仅可查看，不能发送运行中指导。' : '任务已结束，不能再发送运行中指导。';
  }
  const host = $('task-guidance-list');
  if (!host) return;
  host.replaceChildren();
  host.append(element('h3', '指导记录', 'task-guidance-list-title'));
  const entries = taskGuidanceEntries(logs).slice(-8).reverse();
  if (!entries.length) { host.append(element('p', '还没有运行中指导记录。', 'muted')); return; }
  const list = element('ol', '', 'task-guidance-entries');
  for (const entry of entries) {
    const li = element('li', '', 'task-guidance-entry');
    const head = element('div', '', 'task-guidance-entry-head');
    const tone = entry.phase === 'absorbed' ? 'success' : entry.phase === 'unacknowledged' ? 'warning' : 'info';
    head.append(badge(guidancePhaseLabels[entry.phase] || entry.phase, tone));
    const when = deliverySummaryTime(entry.at);
    if (when) head.append(element('span', when, 'muted'));
    li.append(head);
    const text = entry.phase === 'absorbed' && entry.summary ? entry.summary : entry.instruction || entry.summary;
    if (text) li.append(element('p', clipText(text, 500), 'task-guidance-entry-text'));
    if (entry.actor || entry.source) {
      const actor = String(entry.actor).startsWith('user:') ? String(entry.actor).slice(5) : entry.actor;
      const source = entry.source === 'console' ? '控制台' : entry.source === 'executing_role_reply' ? '执行角色回复' : entry.source || '';
      li.append(element('p', [actor ? '操作者：' + actor : '', source ? '来源：' + source : ''].filter(Boolean).join(' · '), 'muted'));
    }
    list.append(li);
  }
  host.append(list);
}
