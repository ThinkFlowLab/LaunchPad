// RSI console loop (#48 S4): the four approved sub-tabs inside the existing evaluation console
// (回放运行 / 配对对比 / 晋升门禁 / 回滚), the per-project pilot opt-in card and the read-only
// history card shared with the project activity page. Everything is built with DOM nodes and
// textContent only — no raw HTML injection and no inline event attributes — and calls only the
// existing super-admin eval / replay / skill-candidate APIs plus the project rsi-console pair.
// Replay runs exist only while `eval.pr_replay` is on (checked both here and server-side).

const RSI_REPLAY_TARGETS = [
  ['ai_review', 'AI 检视', 'ai_review'],
  ['security_scan_deterministic', '确定性安全扫描', 'security_scan_deterministic，不需要模型。'],
  ['security_scan_ai', 'AI 安全扫描', 'security_scan_ai'],
  ['risk_classifier', '风险分类器', 'risk_classifier'],
];
const RSI_PAIR_STATUS_LABELS = { pending: '等待中', running: '运行中', completed: '已完成', cancelled: '已取消', failed: '失败' };
const RSI_CANDIDATE_STATUS = { draft: '草稿', evaluating: '评测中', promoted: '已晋升', rejected: '已拒绝' };
const RSI_AUDIT_NAMES = {
  'rsi_console.opt_in': '开启 RSI 控制台试点',
  'rsi_console.opt_out': '关闭 RSI 控制台试点',
  'skill_candidate.promoted': '晋升技能候选',
  'skill_candidate.rolled_back': '回滚已晋升技能',
  'skill_candidate.rejected': '拒绝技能候选',
  'skill_candidate.withdrawn': '撤回技能候选',
};
const rsiErrorMessages = {
  invalid_skill_rollback_reason: '回滚理由必填，且不超过 200 字符',
  invalid_skill_candidate_reason: '请填写原因（不超过 1000 字符）',
  invalid_skill_candidate_eval_id: '请选择合法的配对评测 ID',
  invalid_skill_id: '技能 ID 不合法',
  unknown_field: '请求包含未知字段，请刷新页面后重试',
  super_admin_required: '需要超级管理员权限',
  eval_pr_replay_disabled: '回放运行功能已关闭：请超级管理员在平台设置中开启 eval.pr_replay',
  skill_candidate_pairing_disabled: '配对对比功能已关闭：请超级管理员开启 eval.skill_variants_pairing',
  skill_candidates_disabled: '技能候选功能已关闭：请超级管理员开启 eval.skill_candidates_ui',
  skill_promotion_disabled: '晋升门禁功能已关闭：请超级管理员开启 eval.skill_promotion',
  skill_promotion_gate_failed: '晋升门禁未通过：当前证据不满足硬编码门禁规则',
  skill_rollback_conflict: '当前技能版本已变化，或这次晋升不是最后一步，无法回滚',
  skill_candidate_not_evaluating: '只有评测中的候选可以晋升或拒绝',
  skill_candidate_not_promoted: '只有已晋升的候选可以回滚',
  eval_pairing_not_found: '找不到这个配对评测',
  forbidden: '当前身份无权执行这个操作',
  method_not_allowed: '这个操作不被支持，请刷新页面后重试',
};

function rsiErrorText(err) {
  const message = rsiErrorMessages[err?.code];
  if (message) return err?.field ? `${message}（字段：${err.field}）` : message;
  return typeof evalBankErrorText === 'function' ? evalBankErrorText(err) : readErrorText(err);
}

function rsiStatus(text, tone = '') {
  return element('p', text, tone);
}

function rsiCandidateStatusLabel(status) {
  return RSI_CANDIDATE_STATUS[status] || status || '未知';
}

function rsiOption(value, label) {
  const option = element('option', label);
  option.value = value;
  return option;
}

function rsiNumber(value, fallback = '—') {
  return value === null || value === undefined || Number.isNaN(Number(value)) ? fallback : String(value);
}

function rsiDecisionLabel(decision) {
  if (!decision || typeof decision !== 'object') return '—';
  if (decision.verdict === 'promote') return '通过（promote）';
  return decision.reason ? `拒绝（${decision.reason}）` : `拒绝（${decision.verdict || '未知'}）`;
}

// Loads the project's visible skills into a select and calls onChange with the chosen skill row.
function rsiSkillSelect(repositoryId, name, testid, onChange) {
  const select = element('select', '');
  select.name = name;
  select.dataset.testid = testid;
  select.append(rsiOption('', '正在读取技能…'));
  select.addEventListener('change', () => onChange(select.value, null));
  void api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills?limit=100&origin=console`).then(data => {
    const skills = (data?.skills || []).map(skill => ({
      id: String(skill.id), slug: String(skill.slug ?? ''), name: String(skill.name ?? skill.slug ?? skill.id),
      origin: String(skill.origin ?? ''), latest_version: Number(skill.latest_version ?? 0),
    }));
    select.replaceChildren();
    if (!skills.length) {
      select.append(rsiOption('', '这个项目还没有可见技能'));
      select.disabled = true;
      onChange('', null);
      return;
    }
    for (const skill of skills) select.append(rsiOption(skill.id, `${skill.name}（${skill.slug || skill.id} · v${skill.latest_version}）`));
    select.value = skills[0].id;
    onChange(skills[0].id, skills[0]);
  }).catch(err => {
    select.replaceChildren();
    select.append(rsiOption('', '技能读取失败：' + rsiErrorText(err)));
    select.disabled = true;
    onChange('', null);
  });
  return select;
}

// Loads candidates of one skill into a select, optionally filtered by status, and calls onChange.
function rsiCandidateSelect(repositoryId, select, skillId, { status = '', onChange }) {
  select.replaceChildren();
  select.append(rsiOption('', '正在读取候选…'));
  select.disabled = true;
  if (!skillId) {
    select.replaceChildren();
    select.append(rsiOption('', '请先选择技能'));
    onChange('', null);
    return;
  }
  const params = new URLSearchParams({ limit: '100' });
  if (status) params.set('status', status);
  void api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates?${params}`).then(data => {
    const rows = (data?.candidates || []).map(row => ({
      id: String(row.id), name: String(row.name ?? row.id), status: String(row.status ?? ''),
      base_version: Number(row.base_version ?? 0),
    }));
    select.replaceChildren();
    select.disabled = false;
    if (!rows.length) {
      select.append(rsiOption('', status ? `没有${rsiCandidateStatusLabel(status)}状态的候选` : '这个技能还没有候选'));
      onChange('', null);
      return;
    }
    for (const row of rows) select.append(rsiOption(row.id, `${row.name}（${row.id} · ${rsiCandidateStatusLabel(row.status)}）`));
    select.value = rows[0].id;
    onChange(rows[0].id, rows[0]);
  }).catch(err => {
    select.replaceChildren();
    select.append(rsiOption('', '候选读取失败：' + rsiErrorText(err)));
    select.disabled = true;
    onChange('', null);
  });
}

function rsiOptInCard(repositoryId, { onChange } = {}) {
  const target = current, token = renderToken;
  const live = () => current === target && renderToken === token;
  const host = card('RSI 控制台试点（项目级）');
  host.dataset.testid = 'rsi-console-optin';
  const status = element('p', '', 'muted');
  status.dataset.testid = 'rsi-console-optin-status';
  status.textContent = '正在读取试点状态…';
  const feedback = element('p', '', 'muted');
  feedback.setAttribute('role', 'status');
  const errLine = element('p', '', 'view-error');
  errLine.setAttribute('role', 'alert');
  const toggleBtn = button('开启本项目试点', () => void toggle(), 'btn-primary');
  toggleBtn.dataset.testid = 'rsi-console-optin-toggle';
  toggleBtn.disabled = true;
  host.append(
    note('RSI 控制台按项目显式开启试点，默认关闭。开关只对超级管理员开放并写入审计；回放运行与配对逐题结果只对超级管理员可见，项目管理员仅能看到非敏感的晋升/回滚摘要与审计记录。'),
    status, element('div', '', 'actions'), feedback, errLine,
  );
  host.querySelector('.actions').append(toggleBtn);
  let optIn = null, busy = false;
  const paint = () => {
    if (!optIn) return;
    status.textContent = `当前状态：${optIn.enabled ? '已开启' : '已关闭（默认关闭）'}`
      + (optIn.updated_at ? ` · 最近修改 ${timeText(optIn.updated_at)}${optIn.updated_by ? ' · ' + optIn.updated_by : ''}` : '');
    toggleBtn.textContent = optIn.enabled ? '关闭本项目试点' : '开启本项目试点';
    toggleBtn.className = optIn.enabled ? 'quiet destructive' : 'btn-primary';
    toggleBtn.disabled = busy;
  };
  const load = async () => {
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/rsi-console`);
      if (!live()) return;
      optIn = data?.opt_in || { enabled: false, updated_by: null, updated_at: null };
      paint();
    } catch (err) {
      if (!live()) return;
      status.textContent = '试点状态读取失败：' + rsiErrorText(err);
    }
  };
  const toggle = async () => {
    if (!optIn || busy) return;
    busy = true; errLine.textContent = ''; feedback.textContent = '正在保存试点状态…'; paint();
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/rsi-console/opt-in`, 'POST', { enabled: !optIn.enabled });
      if (!live()) return;
      optIn = data?.opt_in || optIn;
      feedback.textContent = optIn.enabled ? '已开启本项目试点。' : '已关闭本项目试点。';
      onChange?.();
    } catch (err) {
      if (!live()) return;
      feedback.textContent = '';
      errLine.textContent = '试点状态保存失败：' + rsiErrorText(err);
    } finally {
      busy = false;
      paint();
    }
  };
  void load();
  return host;
}

// Read-only, non-sensitive promotion/rollback summary + audit rows. Shared by the 回滚 sub-tab and
// the project activity page; super admin and project administrators may read it, members get 403
// (the activity page hides the card for them).
function rsiConsoleHistoryCard(repositoryId, options = {}) {
  const target = current, token = renderToken;
  const live = () => current === target && renderToken === token;
  const host = card('RSI 晋升与回滚历史');
  host.dataset.testid = 'rsi-console-history';
  const body = element('div', '');
  const refreshBtn = button('刷新历史', () => void load(), 'quiet');
  refreshBtn.dataset.testid = 'rsi-console-history-refresh';
  host.append(note('只展示非敏感的晋升/回滚摘要与审计记录：不包含回放报告、配对逐题结果、提案文件内容、expected/observed 或模型输出。'), body, element('div', '', 'actions'));
  host.querySelector('.actions').append(refreshBtn);

  const render = data => {
    const parts = [];
    if (!data?.opt_in?.enabled) {
      parts.push(note('本项目尚未开启 RSI 控制台试点。超级管理员可在「角色与工作流 → 评测题库 → 回滚」中开启。'));
      body.replaceChildren(...parts);
      return;
    }
    parts.push(facts([
      ['试点状态', '已开启'],
      ['最近修改', data.opt_in.updated_at ? `${timeText(data.opt_in.updated_at)}${data.opt_in.updated_by ? ' · ' + data.opt_in.updated_by : ''}` : '—'],
    ]));
    const history = Array.isArray(data.history) ? data.history : [];
    if (!history.length) parts.push(note('还没有晋升或回滚记录。'));
    else {
      const table = element('table', '', 'rule-table');
      const head = element('tr', '');
      for (const text of ['动作', '技能 / 候选', '版本指针', '理由', '关联评测 / 决策', '操作者', '时间']) head.append(element('th', text));
      table.append(head);
      for (const entry of history) {
        const tr = element('tr', '');
        tr.dataset.rsiHistoryEvent = String(entry.event || '');
        const action = entry.event === 'promoted' ? '晋升' : entry.event === 'rolled_back' ? '回滚' : String(entry.event || '');
        const pointer = entry.event === 'rolled_back'
          ? `v${rsiNumber(entry.from_version)} → v${rsiNumber(entry.to_version)}`
          : `v${rsiNumber(entry.previous_version)} → v${rsiNumber(entry.version)}`;
        const decision = rsiDecisionLabel(entry.decision);
        tr.append(
          element('td', action),
          element('td', `${entry.skill_id || '—'} / ${entry.candidate_id || '—'}`),
          element('td', pointer),
          element('td', entry.reason || '—'),
          element('td', `${entry.eval_id || '—'} / ${decision}`),
          element('td', entry.actor || '—'),
          element('td', timeText(entry.created_at)),
        );
        table.append(tr);
      }
      parts.push(table);
    }
    const audit = Array.isArray(data.audit) ? data.audit : [];
    if (!audit.length) parts.push(note('暂无相关审计记录。'));
    else {
      const list = element('ul', '', 'history');
      list.dataset.testid = 'rsi-console-audit';
      for (const row of audit) {
        const item = element('li', '');
        const label = RSI_AUDIT_NAMES[row.action] || row.action;
        item.append(
          element('strong', label),
          element('span', ` · ${row.user_id === me?.id ? '你' : (row.user_id || '未知操作者')} · 对象 ${row.resource_id || '—'} · ${timeText(row.created_at)}`, 'muted'),
        );
        list.append(item);
      }
      parts.push(element('h4', '相关审计记录'), list);
    }
    body.replaceChildren(...parts);
  };

  const load = async () => {
    body.replaceChildren(note('正在读取 RSI 历史…'));
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/rsi-console`);
      if (!live()) return;
      host.hidden = false;
      render(data);
    } catch (err) {
      if (!live()) return;
      if (err?.status === 403 && options.hideWhenForbidden) { host.hidden = true; return; }
      body.replaceChildren(note('RSI 历史读取失败：' + rsiErrorText(err)));
    }
  };
  host.refreshHistory = () => { void load(); };
  void load();
  return host;
}

function rsiReplayView(repositoryId) {
  const target = current, token = renderToken;
  const live = () => current === target && renderToken === token;
  const host = element('div', '', 'project-admin-layout');
  host.dataset.testid = 'rsi-replay';
  if (!(isSuperAdminUser() && me?.eval_pr_replay === true)) {
    host.append(note('回放运行只对超级管理员开放，且需要平台开启 eval.pr_replay 开关。'));
    return host;
  }
  const listCard = card('回放运行');
  listCard.dataset.testid = 'rsi-replay-runs';
  const form = element('div', '', 'rsi-replay-form');
  const setSelect = element('select', ''); setSelect.name = 'rsi-replay-set'; setSelect.dataset.testid = 'rsi-replay-set';
  setSelect.append(rsiOption('', '正在读取题集…'));
  const targetSelect = segmentedField('回放目标', RSI_REPLAY_TARGETS, { name: 'rsi-replay-target', testId: 'rsi-replay-target', className: 'segmented-wide' });
  const splitSelect = segmentedField('切分', [['', '不限制'], ['train', 'train'], ['validation', 'validation'], ['test', 'test']], { name: 'rsi-replay-split', testId: 'rsi-replay-split' });
  const modelInput = input('rsi-replay-model', '');
  modelInput.placeholder = '可选：模型 ID（确定性目标不需要）'; modelInput.dataset.testid = 'rsi-replay-model';
  const createBtn = button('创建回放运行', () => void createRun(), 'btn-primary');
  createBtn.dataset.testid = 'rsi-replay-create';
  const feedback = rsiStatus('', 'muted'); feedback.hidden = true;
  const errLine = rsiStatus('', 'view-error'); errLine.setAttribute('role', 'alert'); errLine.hidden = true;
  const reportBox = element('div', ''); reportBox.dataset.testid = 'rsi-replay-report';
  const runsBox = element('div', ''); runsBox.dataset.testid = 'rsi-replay-list';
  form.append(
    field('题集', setSelect), targetSelect, splitSelect, field('模型', modelInput),
  );
  const actions = element('div', '', 'actions'); actions.append(createBtn);
  listCard.append(note('回放运行使用既有的历史 PR 差异重放评测；运行、结果与报告只对超级管理员可见。'), form, actions, feedback, errLine, runsBox, reportBox);
  host.append(listCard);

  void api(`/api/eval/sets?repository_id=${encodeURIComponent(repositoryId)}&limit=100`).then(data => {
    if (!live()) return;
    const sets = data?.sets || [];
    setSelect.replaceChildren();
    if (!sets.length) { setSelect.append(rsiOption('', '这个项目还没有评测题集')); return; }
    for (const set of sets) setSelect.append(rsiOption(String(set.id), `${set.name}（${set.id}）`));
    setSelect.value = String(sets[0].id);
  }).catch(err => {
    if (!live()) return;
    setSelect.replaceChildren(rsiOption('', '题集读取失败：' + rsiErrorText(err)));
  });

  let runs = [];
  const showFeedback = (text, error = false) => {
    feedback.hidden = error; errLine.hidden = !error;
    (error ? errLine : feedback).textContent = text;
  };
  const renderReport = report => {
    const parts = [element('h4', `报告：${report.run?.id || ''}`)];
    const run = report.run || {};
    parts.push(facts([
      ['状态', RSI_PAIR_STATUS_LABELS[run.status] || run.status || '—'],
      ['目标 / 版本', `${run.target || '—'} / ${run.target_version || '—'}`],
      ['任务', `成功 ${run.tasks_succeeded ?? 0} · 失败 ${run.tasks_failed ?? 0} · 跳过 ${run.tasks_skipped ?? 0} · 总数 ${run.tasks_total ?? 0}`],
      ['说明', run.error || '—'],
    ]));
    const results = report.results || [];
    if (!results.length) parts.push(note('还没有结果行。'));
    else {
      const table = element('table', '', 'rule-table');
      const head = element('tr', '');
      for (const text of ['任务', '切分', '类型', '状态', '判定', '得分', '错误']) head.append(element('th', text));
      table.append(head);
      for (const row of results) {
        const tr = element('tr', '');
        tr.append(
          element('td', row.task_id || '—'), element('td', row.split || '—'), element('td', row.kind || '—'),
          element('td', row.status || '—'), element('td', row.verdict || '—'), element('td', rsiNumber(row.score)),
          element('td', row.error || row.skip_reason || '—'),
        );
        table.append(tr);
      }
      parts.push(table);
    }
    reportBox.replaceChildren(...parts);
  };
  const loadReport = async runId => {
    try {
      const report = await api(`/api/eval/replay-runs/${encodeURIComponent(runId)}/report`);
      if (!live()) return;
      renderReport(report);
    } catch (err) {
      if (!live()) return;
      reportBox.replaceChildren(note('报告读取失败：' + rsiErrorText(err)));
    }
  };
  const act = async (runId, action) => {
    showFeedback('正在执行…');
    try {
      await api(`/api/eval/replay-runs/${encodeURIComponent(runId)}/${action}`, 'POST', {});
      if (!live()) return;
      showFeedback(action === 'start' ? '回放运行已启动。' : '回放运行已请求取消。');
      await loadRuns();
    } catch (err) {
      if (!live()) return;
      showFeedback('操作失败：' + rsiErrorText(err), true);
    }
  };
  const drawRuns = () => {
    runsBox.replaceChildren();
    if (!runs.length) { runsBox.append(note('这个项目还没有回放运行。')); return; }
    const table = element('table', '', 'rule-table');
    const head = element('tr', '');
    for (const text of ['运行 ID', '目标', '模型', '状态', '进度', '创建时间', '']) head.append(element('th', text));
    table.append(head);
    for (const run of runs) {
      const actionsCell = element('td', '', 'actions');
      if (run.status === 'pending') actionsCell.append(button('启动', () => void act(run.id, 'start'), 'quiet'));
      if (run.status === 'pending' || run.status === 'running') actionsCell.append(button('取消', () => void act(run.id, 'cancel'), 'quiet'));
      actionsCell.append(button('查看报告', () => void loadReport(run.id), 'quiet'));
      const tr = element('tr', '');
      tr.dataset.rsiReplayRun = String(run.id);
      tr.append(
        element('td', run.id), element('td', run.target || '—'), element('td', run.model_name || run.model_id || '—'),
        element('td', RSI_PAIR_STATUS_LABELS[run.status] || run.status || '—'),
        element('td', `${run.tasks_succeeded ?? 0} / ${run.tasks_total ?? 0}`),
        element('td', timeText(run.created_at)), actionsCell,
      );
      table.append(tr);
    }
    runsBox.append(table);
  };
  const loadRuns = async () => {
    try {
      const data = await api(`/api/eval/replay-runs?repository_id=${encodeURIComponent(repositoryId)}&limit=50`);
      if (!live()) return;
      runs = data?.runs || [];
      drawRuns();
    } catch (err) {
      if (!live()) return;
      runsBox.replaceChildren(note('回放运行读取失败：' + rsiErrorText(err)));
    }
  };
  const createRun = async () => {
    const setId = setSelect.value;
    if (!setId) { showFeedback('请先选择题集。', true); return; }
    const target = targetSelect.value;
    const body = { set_id: setId, target };
    if (splitSelect.value) body.split = splitSelect.value;
    if (modelInput.value.trim()) body.model_id = modelInput.value.trim();
    createBtn.disabled = true; showFeedback('正在创建回放运行…');
    try {
      const run = await api('/api/eval/replay-runs', 'POST', body);
      if (!live()) return;
      showFeedback(`已创建回放运行 ${run?.id || ''}。`);
      await loadRuns();
    } catch (err) {
      if (!live()) return;
      showFeedback('创建失败：' + rsiErrorText(err), true);
    } finally {
      createBtn.disabled = false;
    }
  };
  void loadRuns();
  return host;
}

function rsiPairwiseView(repositoryId) {
  const target = current, token = renderToken;
  const live = () => current === target && renderToken === token;
  const host = element('div', '', 'project-admin-layout');
  host.dataset.testid = 'rsi-pairwise';
  let skillId = '', candidateId = '', evals = [];
  const skillSelect = element('select', ''); skillSelect.name = 'rsi-pairwise-skill'; skillSelect.dataset.testid = 'rsi-pairwise-skill';
  const candidateSelect = element('select', ''); candidateSelect.name = 'rsi-pairwise-candidate'; candidateSelect.dataset.testid = 'rsi-pairwise-candidate';
  const setSelect = element('select', ''); setSelect.name = 'rsi-pairwise-set'; setSelect.dataset.testid = 'rsi-pairwise-set';
  setSelect.append(rsiOption('', '正在读取题集…'));
  const modelInput = input('rsi-pairwise-model', '');
  modelInput.placeholder = '可选：模型 ID（留空用项目默认模型）'; modelInput.dataset.testid = 'rsi-pairwise-model';
  const splitSelect = segmentedField('切分', [['', '默认（按题集）'], ['train', 'train'], ['validation', 'validation'], ['test', 'test']], { name: 'rsi-pairwise-split', testId: 'rsi-pairwise-split' });
  const evaluateBtn = button('发起配对评估', () => void startEval(), 'btn-primary');
  evaluateBtn.dataset.testid = 'rsi-pairwise-evaluate';
  const feedback = rsiStatus('', 'muted'); feedback.hidden = true;
  const errLine = rsiStatus('', 'view-error'); errLine.setAttribute('role', 'alert'); errLine.hidden = true;
  const evalsBox = element('div', ''); evalsBox.dataset.testid = 'rsi-pairwise-evals';
  const reportBox = element('div', ''); reportBox.dataset.testid = 'rsi-pairwise-report';
  const cardHost = card('配对对比');
  cardHost.dataset.testid = 'rsi-pairwise-card';
  const controls = element('div', '');
  controls.append(field('目标技能', skillSelect), field('候选', candidateSelect), field('评测题集', setSelect), splitSelect, field('模型', modelInput));
  const actions = element('div', '', 'actions'); actions.append(evaluateBtn);
  cardHost.append(note('配对评估在同一题集上分别运行基线技能与候选技能，按任务成对记录但不合并；这里只显示非敏感汇总与逐题状态，不渲染模型原始输出。'), controls, actions, feedback, errLine, evalsBox, reportBox);
  host.append(cardHost);

  const showFeedback = (text, error = false) => {
    feedback.hidden = error; errLine.hidden = !error;
    (error ? errLine : feedback).textContent = text;
  };
  const drawEvals = () => {
    evalsBox.replaceChildren();
    if (!skillId || !candidateId) { evalsBox.append(note('先选择技能与候选。')); return; }
    if (!evals.length) { evalsBox.append(note('这个候选还没有配对评估。')); return; }
    const table = element('table', '', 'rule-table');
    const head = element('tr', '');
    for (const text of ['评测 ID', '状态', '模型', '切分', '基线 valid', '候选 valid', '任务', '创建时间', '']) head.append(element('th', text));
    table.append(head);
    for (const row of evals) {
      const actionsCell = element('td', '', 'actions');
      actionsCell.append(button('查看报告', () => void loadReport(row.id), 'quiet'));
      if (row.status === 'pending' || row.status === 'running') actionsCell.append(button('取消', () => void cancelEval(row.id), 'quiet'));
      const tr = element('tr', '');
      tr.dataset.rsiPairingEval = String(row.id);
      tr.append(
        element('td', row.id), element('td', RSI_PAIR_STATUS_LABELS[row.status] || row.status || '—'),
        element('td', row.model_name || row.model_id || '—'), element('td', row.split || '全部'),
        element('td', rsiNumber(row.baseline_valid)), element('td', rsiNumber(row.candidate_valid)),
        element('td', `${row.tasks_total ?? 0}`), element('td', timeText(row.created_at)), actionsCell,
      );
      table.append(tr);
    }
    evalsBox.append(table);
  };
  const loadEvaluations = async () => {
    reportBox.replaceChildren();
    if (!skillId || !candidateId) { evals = []; drawEvals(); return; }
    showFeedback('正在读取配对评测…');
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates/${encodeURIComponent(candidateId)}/evaluations?limit=50`);
      if (!live()) return;
      evals = data?.evals || [];
      drawEvals();
      feedback.hidden = true;
    } catch (err) {
      if (!live()) return;
      evals = [];
      showFeedback('配对评测读取失败：' + rsiErrorText(err), true);
      drawEvals();
    }
  };
  const renderReport = report => {
    const ev = report.eval || {};
    const parts = [element('h4', `配对报告：${ev.id || ''}`)];
    parts.push(facts([
      ['状态', RSI_PAIR_STATUS_LABELS[ev.status] || ev.status || '—'],
      ['基线 / 候选 valid', `${rsiNumber(ev.baseline_valid)} / ${rsiNumber(ev.candidate_valid)}`],
      ['模型', ev.model_name || ev.model_id || '—'],
      ['切分', ev.split || '全部'],
    ]));
    const results = report.results || [];
    if (!results.length) parts.push(note('还没有逐题结果。'));
    else {
      const table = element('table', '', 'rule-table');
      const head = element('tr', '');
      for (const text of ['任务', '切分', '基线状态 / 得分', '候选状态 / 得分']) head.append(element('th', text));
      table.append(head);
      for (const pair of results) {
        const arm = summary => summary ? `${summary.status}${summary.score === null || summary.score === undefined ? '' : ' · ' + summary.score}` : '—';
        const tr = element('tr', '');
        tr.append(element('td', pair.task_id || '—'), element('td', pair.split || '—'), element('td', arm(pair.baseline)), element('td', arm(pair.candidate)));
        table.append(tr);
      }
      parts.push(table);
    }
    reportBox.replaceChildren(...parts);
  };
  const loadReport = async evalId => {
    try {
      const report = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates/${encodeURIComponent(candidateId)}/evaluations/${encodeURIComponent(evalId)}/report`);
      if (!live()) return;
      renderReport(report);
    } catch (err) {
      if (!live()) return;
      reportBox.replaceChildren(note('配对报告读取失败：' + rsiErrorText(err)));
    }
  };
  const cancelEval = async evalId => {
    showFeedback('正在请求取消…');
    try {
      await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates/${encodeURIComponent(candidateId)}/evaluations/${encodeURIComponent(evalId)}/cancel`, 'POST', {});
      if (!live()) return;
      showFeedback('已请求取消配对评测。');
      await loadEvaluations();
    } catch (err) {
      if (!live()) return;
      showFeedback('取消失败：' + rsiErrorText(err), true);
    }
  };
  const startEval = async () => {
    if (!skillId || !candidateId) { showFeedback('先选择技能与候选。', true); return; }
    if (!setSelect.value) { showFeedback('请选择评测题集。', true); return; }
    const body = { set_id: setSelect.value };
    if (splitSelect.value) body.split = splitSelect.value;
    if (modelInput.value.trim()) body.model_id = modelInput.value.trim();
    evaluateBtn.disabled = true; showFeedback('正在发起配对评估…');
    try {
      const created = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates/${encodeURIComponent(candidateId)}/evaluate`, 'POST', body);
      if (!live()) return;
      showFeedback(`已创建配对评估 ${created?.id || ''}。`);
      await loadEvaluations();
    } catch (err) {
      if (!live()) return;
      showFeedback('发起失败：' + rsiErrorText(err), true);
    } finally {
      evaluateBtn.disabled = false;
    }
  };

  skillSelect.addEventListener('change', () => { skillId = skillSelect.value; candidateId = ''; rsiCandidateSelect(repositoryId, candidateSelect, skillId, { onChange: (id) => { candidateId = id; void loadEvaluations(); } }); });
  candidateSelect.addEventListener('change', () => { candidateId = candidateSelect.value; void loadEvaluations(); });
  rsiCandidateSelect(repositoryId, candidateSelect, '', { onChange: (id) => { candidateId = id; } });
  void api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills?limit=100&origin=console`).then(data => {
    if (!live()) return;
    const skills = (data?.skills || []).map(s => ({ id: String(s.id), slug: String(s.slug ?? ''), name: String(s.name ?? s.slug ?? s.id), latest_version: Number(s.latest_version ?? 0) }));
    skillSelect.replaceChildren();
    if (!skills.length) { skillSelect.append(rsiOption('', '这个项目还没有可见技能')); skillSelect.disabled = true; return; }
    for (const s of skills) skillSelect.append(rsiOption(s.id, `${s.name}（${s.slug || s.id} · v${s.latest_version}）`));
    skillSelect.value = skills[0].id; skillId = skills[0].id;
    rsiCandidateSelect(repositoryId, candidateSelect, skillId, { onChange: (id) => { candidateId = id; void loadEvaluations(); } });
  }).catch(err => {
    if (!live()) return;
    skillSelect.replaceChildren(rsiOption('', '技能读取失败：' + rsiErrorText(err)));
    skillSelect.disabled = true;
  });
  void api(`/api/eval/sets?repository_id=${encodeURIComponent(repositoryId)}&limit=100`).then(data => {
    if (!live()) return;
    const sets = data?.sets || [];
    setSelect.replaceChildren();
    if (!sets.length) { setSelect.append(rsiOption('', '这个项目还没有评测题集')); return; }
    for (const set of sets) setSelect.append(rsiOption(String(set.id), `${set.name}（${set.id}）`));
    setSelect.value = String(sets[0].id);
  }).catch(err => {
    if (!live()) return;
    setSelect.replaceChildren(rsiOption('', '题集读取失败：' + rsiErrorText(err)));
  });
  return host;
}

function rsiGateView(repositoryId) {
  const target = current, token = renderToken;
  const live = () => current === target && renderToken === token;
  const host = element('div', '', 'project-admin-layout');
  host.dataset.testid = 'rsi-gate';
  let skillId = '', candidateId = '';
  const skillSelect = element('select', ''); skillSelect.name = 'rsi-gate-skill'; skillSelect.dataset.testid = 'rsi-gate-skill';
  const candidateSelect = element('select', ''); candidateSelect.name = 'rsi-gate-candidate'; candidateSelect.dataset.testid = 'rsi-gate-candidate';
  const evalSelect = element('select', ''); evalSelect.name = 'rsi-gate-eval'; evalSelect.dataset.testid = 'rsi-gate-eval';
  evalSelect.append(rsiOption('', '先选择候选'));
  const rejectReason = input('rsi-gate-reject-reason', '');
  rejectReason.placeholder = '拒绝原因（拒绝时必填）'; rejectReason.dataset.testid = 'rsi-gate-reject-reason';
  const previewBtn = button('检查晋升门禁', () => void previewGate(), 'quiet');
  previewBtn.dataset.testid = 'rsi-gate-preview';
  const promoteBtn = button('晋升候选', () => void promote(), 'btn-primary');
  promoteBtn.dataset.testid = 'rsi-gate-promote';
  const rejectBtn = button('拒绝候选', () => void reject(), 'quiet destructive');
  rejectBtn.dataset.testid = 'rsi-gate-reject';
  const feedback = rsiStatus('', 'muted'); feedback.hidden = true;
  const errLine = rsiStatus('', 'view-error'); errLine.setAttribute('role', 'alert'); errLine.hidden = true;
  const previewBox = element('div', ''); previewBox.dataset.testid = 'rsi-gate-preview-box';
  const cardHost = card('晋升门禁');
  cardHost.dataset.testid = 'rsi-gate-card';
  cardHost.append(
    note('晋升门禁规则硬编码且不可放宽：配对必须已完成、validation 切分两侧都完整评分、候选 valid 严格高于基线，且候选成本不超过基线的 2 倍。「检查晋升门禁」是只读预览，不写库。'),
    element('div', ''),
    field('目标技能', skillSelect), field('候选', candidateSelect), field('配对评测', evalSelect), field('拒绝原因', rejectReason),
    element('div', '', 'actions'), feedback, errLine, previewBox,
  );
  cardHost.querySelector('.actions').append(previewBtn, promoteBtn, rejectBtn);
  host.append(cardHost);

  const showFeedback = (text, error = false) => {
    feedback.hidden = error; errLine.hidden = !error;
    (error ? errLine : feedback).textContent = text;
  };
  const loadEvals = async () => {
    evalSelect.replaceChildren(rsiOption('', '正在读取配对评测…'));
    previewBox.replaceChildren();
    if (!skillId || !candidateId) { evalSelect.replaceChildren(rsiOption('', '先选择候选')); return; }
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates/${encodeURIComponent(candidateId)}/evaluations?limit=50`);
      if (!live()) return;
      const evals = data?.evals || [];
      evalSelect.replaceChildren();
      if (!evals.length) { evalSelect.append(rsiOption('', '这个候选还没有配对评测')); return; }
      for (const ev of evals) evalSelect.append(rsiOption(String(ev.id), `${ev.id} · ${RSI_PAIR_STATUS_LABELS[ev.status] || ev.status} · ${ev.model_name || ev.model_id || '—'}`));
      evalSelect.value = evals[0].id;
    } catch (err) {
      if (!live()) return;
      evalSelect.replaceChildren(rsiOption('', '配对评测读取失败：' + rsiErrorText(err)));
    }
  };
  const previewGate = async () => {
    const evalId = evalSelect.value;
    if (!skillId || !candidateId || !evalId) { showFeedback('先选择技能、候选和配对评测。', true); return; }
    previewBtn.disabled = true; showFeedback('正在重算门禁证据（只读）…');
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates/${encodeURIComponent(candidateId)}/promotion-gate?eval_id=${encodeURIComponent(evalId)}`);
      if (!live()) return;
      const gate = data?.gate || {};
      const evidence = data?.evidence || {};
      const baseline = evidence.baseline || {}, candidate = evidence.candidate || {};
      const parts = [
        element('h4', '门禁预览（只读）'),
        facts([
          ['结论', rsiDecisionLabel(gate)],
          ['候选状态', rsiCandidateStatusLabel(data?.candidate_status)],
          ['配对状态', evidence.pairing_status || '—'],
          ['基线证据', `scored ${baseline.scored ?? 0} · failed ${baseline.failed ?? 0} · skipped ${baseline.skipped ?? 0} · valid ${rsiNumber(baseline.valid)} · cost ${rsiNumber(baseline.cost)}`],
          ['候选证据', `scored ${candidate.scored ?? 0} · failed ${candidate.failed ?? 0} · skipped ${candidate.skipped ?? 0} · valid ${rsiNumber(candidate.valid)} · cost ${rsiNumber(candidate.cost)}`],
          ['有效差值', rsiNumber(gate.valid_delta)],
          ['成本倍率', rsiNumber(gate.cost_ratio)],
        ]),
      ];
      previewBox.replaceChildren(...parts);
      feedback.hidden = true;
    } catch (err) {
      if (!live()) return;
      previewBox.replaceChildren(note('门禁预览失败：' + rsiErrorText(err)));
      feedback.hidden = true;
    } finally {
      previewBtn.disabled = false;
    }
  };
  const promote = async () => {
    const evalId = evalSelect.value;
    if (!skillId || !candidateId || !evalId) { showFeedback('先选择技能、候选和配对评测。', true); return; }
    promoteBtn.disabled = true; showFeedback('正在晋升候选…');
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates/${encodeURIComponent(candidateId)}/promote`, 'POST', { eval_id: evalId });
      if (!live()) return;
      showFeedback(`已晋升为 v${data?.promotion?.version ?? '?'}（上次 v${data?.promotion?.previous_version ?? '?'}）。`);
      await loadEvals();
    } catch (err) {
      if (!live()) return;
      showFeedback('晋升失败：' + rsiErrorText(err), true);
    } finally {
      promoteBtn.disabled = false;
    }
  };
  const reject = async () => {
    if (!skillId || !candidateId) { showFeedback('先选择技能与候选。', true); return; }
    const reason = rejectReason.value.trim();
    if (!reason) { showFeedback('请填写拒绝原因。', true); return; }
    if (reason.length > 1000) { showFeedback('拒绝原因不能超过 1000 字符。', true); return; }
    rejectBtn.disabled = true; showFeedback('正在拒绝候选…');
    try {
      await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates/${encodeURIComponent(candidateId)}/reject`, 'POST', { reason });
      if (!live()) return;
      showFeedback('候选已拒绝。');
      await loadEvals();
    } catch (err) {
      if (!live()) return;
      showFeedback('拒绝失败：' + rsiErrorText(err), true);
    } finally {
      rejectBtn.disabled = false;
    }
  };

  skillSelect.addEventListener('change', () => {
    skillId = skillSelect.value; candidateId = '';
    rsiCandidateSelect(repositoryId, candidateSelect, skillId, { onChange: (id) => { candidateId = id; void loadEvals(); } });
  });
  candidateSelect.addEventListener('change', () => { candidateId = candidateSelect.value; void loadEvals(); });
  rsiCandidateSelect(repositoryId, candidateSelect, '', { onChange: (id) => { candidateId = id; } });
  void api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills?limit=100&origin=console`).then(data => {
    if (!live()) return;
    const skills = (data?.skills || []).map(s => ({ id: String(s.id), slug: String(s.slug ?? ''), name: String(s.name ?? s.slug ?? s.id), latest_version: Number(s.latest_version ?? 0) }));
    skillSelect.replaceChildren();
    if (!skills.length) { skillSelect.append(rsiOption('', '这个项目还没有可见技能')); skillSelect.disabled = true; return; }
    for (const s of skills) skillSelect.append(rsiOption(s.id, `${s.name}（${s.slug || s.id} · v${s.latest_version}）`));
    skillSelect.value = skills[0].id; skillId = skills[0].id;
    rsiCandidateSelect(repositoryId, candidateSelect, skillId, { onChange: (id) => { candidateId = id; void loadEvals(); } });
  }).catch(err => {
    if (!live()) return;
    skillSelect.replaceChildren(rsiOption('', '技能读取失败：' + rsiErrorText(err)));
    skillSelect.disabled = true;
  });
  return host;
}

function rsiRollbackView(repositoryId) {
  const target = current, token = renderToken;
  const live = () => current === target && renderToken === token;
  const host = element('div', '', 'project-admin-layout');
  host.dataset.testid = 'rsi-rollback';
  const historyCard = rsiConsoleHistoryCard(repositoryId);
  const optInCard = rsiOptInCard(repositoryId, { onChange: () => historyCard.refreshHistory?.() });
  host.append(optInCard);
  let skillId = '', skillLabel = '', candidateId = '', promotion = null;
  const skillSelect = element('select', ''); skillSelect.name = 'rsi-rollback-skill'; skillSelect.dataset.testid = 'rsi-rollback-skill';
  const candidateSelect = element('select', ''); candidateSelect.name = 'rsi-rollback-candidate'; candidateSelect.dataset.testid = 'rsi-rollback-candidate';
  const reasonInput = input('rsi-rollback-reason', '');
  reasonInput.maxLength = 200;
  reasonInput.placeholder = '必填：回滚理由（不超过 200 字符）'; reasonInput.dataset.testid = 'rsi-rollback-reason';
  const openBtn = button('回滚…', () => void openConfirm(), 'quiet destructive');
  openBtn.dataset.testid = 'rsi-rollback-open';
  const targetBox = element('div', ''); targetBox.dataset.testid = 'rsi-rollback-target';
  const feedback = rsiStatus('', 'muted'); feedback.hidden = true;
  const errLine = rsiStatus('', 'view-error'); errLine.setAttribute('role', 'alert'); errLine.hidden = true;
  const cardHost = card('回滚已晋升技能');
  cardHost.dataset.testid = 'rsi-rollback-card';
  cardHost.append(
    note('回滚只撤销最后一步晋升：技能版本永久保留，候选保持「已晋升」并追加一条 rolled_back 事件。确认框会显示目标技能与 from→to 版本指针；理由必填（不超过 200 字符），操作写入审计记录。'),
    field('目标技能', skillSelect), field('已晋升候选', candidateSelect), targetBox, field('回滚理由', reasonInput),
    element('div', '', 'actions'), feedback, errLine,
  );
  cardHost.querySelector('.actions').append(openBtn);
  host.append(cardHost, historyCard);

  const showFeedback = (text, error = false) => {
    feedback.hidden = error; errLine.hidden = !error;
    (error ? errLine : feedback).textContent = text;
  };
  const renderTarget = () => {
    if (!promotion) { targetBox.replaceChildren(note('先选择一个已晋升候选；最近一次晋升记录会在这里显示目标与版本指针。')); return; }
    targetBox.replaceChildren(facts([
      ['目标技能', skillLabel || skillId],
      ['候选', candidateId],
      ['版本指针', `v${rsiNumber(promotion.from_version)} → v${rsiNumber(promotion.to_version)}`],
      ['关联评测 / 决策', `${promotion.eval_id || '—'} / ${rsiDecisionLabel(promotion.decision)}`],
    ]));
  };
  const latestPromotion = events => {
    const promoted = (Array.isArray(events) ? events : []).filter(event => event.event === 'promoted');
    const last = promoted[promoted.length - 1];
    if (!last?.detail) return null;
    return {
      from_version: last.detail.version,
      to_version: last.detail.previous_version,
      eval_id: last.detail.eval_id || null,
      decision: last.detail.gate || null,
    };
  };
  const loadCandidate = async () => {
    promotion = null;
    renderTarget();
    if (!skillId || !candidateId) return;
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates/${encodeURIComponent(candidateId)}/events`);
      if (!live()) return;
      promotion = latestPromotion(data?.events);
      renderTarget();
    } catch (err) {
      if (!live()) return;
      targetBox.replaceChildren(note('晋升记录读取失败：' + rsiErrorText(err)));
    }
  };
  const closeDialogs = () => { host.querySelectorAll('dialog.rsi-rollback-dialog').forEach(dialog => dialog.remove()); };
  const openConfirm = () => {
    if (!skillId || !candidateId || !promotion) { showFeedback('请选择已晋升候选并等待晋升记录加载。', true); return; }
    const reason = reasonInput.value.trim();
    if (!reason) { showFeedback('请填写回滚理由（不超过 200 字符）。', true); return; }
    if (reason.length > 200) { showFeedback('回滚理由不能超过 200 字符。', true); return; }
    closeDialogs();
    errLine.hidden = true; feedback.hidden = true;
    const dialog = document.createElement('dialog');
    dialog.className = 'rsi-rollback-dialog';
    dialog.dataset.testid = 'rsi-rollback-dialog';
    const dialogErr = rsiStatus('', 'view-error'); dialogErr.setAttribute('role', 'alert'); dialogErr.hidden = true;
    const confirmBtn = button('确认回滚', () => void submit(reason, dialog, confirmBtn, dialogErr), 'quiet destructive');
    confirmBtn.dataset.testid = 'rsi-rollback-confirm';
    const cancelBtn = button('取消', () => dialog.close(), 'quiet');
    const actions = element('div', '', 'actions'); actions.append(cancelBtn, confirmBtn);
    dialog.append(
      element('h2', '确认回滚已晋升技能'),
      facts([
        ['目标技能', skillLabel || skillId],
        ['候选', candidateId],
        ['from→to 指针', `v${rsiNumber(promotion.from_version)} → v${rsiNumber(promotion.to_version)}`],
        ['关联评测 / 决策', `${promotion.eval_id || '—'} / ${rsiDecisionLabel(promotion.decision)}`],
        ['回滚理由', reason],
      ]),
      note('回滚后技能 latest_version 会回到基线版本；历史版本与晋升记录不会被删除。'),
      dialogErr, actions,
    );
    host.append(dialog);
    dialog.showModal?.();
  };
  const submit = async (reason, dialog, confirmBtn, dialogErr) => {
    confirmBtn.disabled = true; dialogErr.hidden = true; dialogErr.textContent = '';
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates/${encodeURIComponent(candidateId)}/rollback`, 'POST', { reason });
      if (!live()) return;
      dialog.close();
      closeDialogs();
      reasonInput.value = '';
      showFeedback(`已回滚：v${data?.rollback?.from_version ?? '?'} → v${data?.rollback?.to_version ?? '?'}。`);
      historyCard.refreshHistory?.();
      await loadCandidate();
    } catch (err) {
      if (!live()) return;
      dialogErr.textContent = '回滚失败：' + rsiErrorText(err);
      dialogErr.hidden = false;
      confirmBtn.disabled = false;
    }
  };

  skillSelect.addEventListener('change', () => {
    skillId = skillSelect.value;
    skillLabel = skillSelect.options?.[skillSelect.selectedIndex]?.textContent || skillId;
    candidateId = '';
    promotion = null; renderTarget();
    rsiCandidateSelect(repositoryId, candidateSelect, skillId, { status: 'promoted', onChange: (id) => { candidateId = id; void loadCandidate(); } });
  });
  candidateSelect.addEventListener('change', () => { candidateId = candidateSelect.value; void loadCandidate(); });
  rsiCandidateSelect(repositoryId, candidateSelect, '', { status: 'promoted', onChange: () => {} });
  renderTarget();
  void api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills?limit=100&origin=console`).then(data => {
    if (!live()) return;
    const skills = (data?.skills || []).map(s => ({ id: String(s.id), slug: String(s.slug ?? ''), name: String(s.name ?? s.slug ?? s.id), latest_version: Number(s.latest_version ?? 0) }));
    skillSelect.replaceChildren();
    if (!skills.length) { skillSelect.append(rsiOption('', '这个项目还没有可见技能')); skillSelect.disabled = true; return; }
    for (const s of skills) skillSelect.append(rsiOption(s.id, `${s.name}（${s.slug || s.id} · v${s.latest_version}）`));
    skillSelect.value = skills[0].id; skillId = skills[0].id;
    skillLabel = `${skills[0].name}（${skills[0].slug || skills[0].id} · v${skills[0].latest_version}）`;
    rsiCandidateSelect(repositoryId, candidateSelect, skillId, { status: 'promoted', onChange: (id) => { candidateId = id; void loadCandidate(); } });
  }).catch(err => {
    if (!live()) return;
    skillSelect.replaceChildren(rsiOption('', '技能读取失败：' + rsiErrorText(err)));
    skillSelect.disabled = true;
  });
  return host;
}

/** Renders one RSI sub-tab's body inside the existing eval admin console. */
function evalRsiSubtab(view, repositoryId) {
  if (view === 'replay') return [rsiReplayView(repositoryId)];
  if (view === 'pairwise') return [rsiOptInCard(repositoryId), rsiPairwiseView(repositoryId)];
  if (view === 'gate') return [rsiOptInCard(repositoryId), rsiGateView(repositoryId)];
  if (view === 'rollback') return [rsiRollbackView(repositoryId)];
  return [];
}
