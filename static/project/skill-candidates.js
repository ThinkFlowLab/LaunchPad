// Experimental skill-candidate pipeline (RSI step 3): a super-admin console surface for proposals
// that add one new immutable version on top of an existing skill library entry. Everything here
// sits behind the default-off platform flag (eval.skill_candidates_ui): with the flag off no tab
// renders and every candidate endpoint fails closed (409 skill_candidates_disabled), so the
// console stays identical to its pre-flag layout. The toggle card in the controls tab is the only
// always-rendered piece — it is the way back into the feature once it is off. The flag itself
// rides /api/auth/me (super-admin sessions only), so reading it costs no extra request.

function skillCandidatesUiEnabled() {
  return isSuperAdminUser() && me?.eval_skill_candidates_ui === true;
}

// Readable Chinese copy for the error codes the candidate API actually answers with
// (src/roles/skill-candidates.ts). Unknown codes fall through to the shared technical text.
const skillCandidateErrorMessages = {
  skill_candidates_disabled: '技能候选功能当前处于关闭状态：请先在「角色与工作流 → 技能」底部「高级 · 实验性功能」中开启',
  skill_candidate_invalid_scope: '提案路径越界：文件必须全部落在该技能自己的 .agents/skills/<slug>/ 目录内（平台源码、其他技能、评测资产与 .github/ 一律拒绝）',
  invalid_skill_files: '提案文件不合法：至少需要一个文件',
  invalid_skill_file: '提案文件不合法：请核对路径与内容',
  duplicate_skill_file: '提案中存在重复路径的文件',
  too_many_skill_files: '提案文件数超过上限（256 个）',
  skill_file_too_large: '提案文件超过大小上限（单文件 512 KiB，总计 8 MiB）',
  invalid_skill_frontmatter: 'SKILL.md 必须以合法 YAML frontmatter 开头，并声明 name 与 description',
  invalid_skill_slug: '技能 slug 不合法',
  skill_not_found: '技能不存在，或对当前项目不可见',
  skill_candidate_not_found: '候选不存在，可能已被删除',
  skill_candidate_not_draft: '只有草稿状态的候选可以撤回',
  invalid_skill_candidate_reason: '请填写撤回原因（不超过 1000 字符）',
  invalid_skill_candidate_status: '状态过滤参数不合法',
  invalid_skill_candidate_id: '候选 ID 不合法',
  invalid_skill_id: '技能 ID 不合法',
  invalid_pagination: '分页参数不合法，请刷新页面后重试',
  unknown_field: '请求包含未知字段，请刷新页面后重试',
  invalid_settings: '开关值不合法',
  forbidden: '需要超级管理员权限',
  method_not_allowed: '这个操作不被支持，请刷新页面后重试',
  response_not_json: '服务返回了无法识别的内容，请刷新页面后重试',
};
function skillCandidateErrorText(err) {
  const message = skillCandidateErrorMessages[err?.code];
  if (message) return err?.field ? `${message}（字段：${err.field}）` : message;
  return readErrorText(err);
}

const SKILL_CANDIDATE_STATUS_LABELS = {
  draft: '草稿',
  evaluating: '评测中（预留）',
  promoted: '已晋升（预留）',
  rejected: '已拒绝',
};
const SKILL_CANDIDATE_STATUSES = Object.keys(SKILL_CANDIDATE_STATUS_LABELS);

// Client-side preflight mirroring the server's shape checks (never the scope boundary: a scope
// rejection is the server's own fail-closed verdict and is surfaced as-is). Returns an error
// string, or '' when the JSON parses into a plausible proposal file list.
function skillCandidateFilesJson(value) {
  const text = String(value ?? '').trim();
  if (!text) return '提案文件不能为空：请粘贴 JSON 数组（[{ "path": "...", "content": "..." }, ...]）';
  let parsed;
  try { parsed = JSON.parse(text); } catch { return '提案文件不是合法的 JSON'; }
  if (!Array.isArray(parsed) || !parsed.length) return '提案文件必须是至少一个元素组成的 JSON 数组';
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return '提案文件数组中出现了非对象元素';
    if (typeof item.path !== 'string' || !item.path) return '提案文件缺少 path 字符串';
    if (typeof item.content !== 'string') return `提案文件 ${item.path} 缺少 content 字符串`;
  }
  return '';
}

function skillCandidateFlash(text, tone = 'view-success flash') {
  const line = element('p', text, tone);
  line.setAttribute('role', 'status');
  return line;
}

// The controls-tab toggle card: renders for every super admin regardless of the flag value — it is
// the only way back into the feature once it is off — and reads state from `me` with no request.
function adminSkillCandidatesFlagCard() {
  const target = current, id = String(target.id);
  const host = card('技能候选（实验版 · 研发中）');
  host.dataset.testid = 'admin-skill-candidates-flag';
  const enabled = me?.eval_skill_candidates_ui === true;
  host.append(
    element('p', '实验版 · 研发中', 'muted'),
    facts([['当前状态', enabled ? '已开启' : '已关闭（默认关闭）']]),
    note('技能候选用于提交「在既有技能上叠一个新版本」的提案（实验版，研发中）：提案文件只允许落在该技能自己的 .agents/skills/<slug>/ 目录内，越界一律拒绝并审计。风险提示：启用后，后续版本将引入可改变技能库 latest_version 的晋升与回滚操作——建议先在测试仓库演练，再考虑在生产开启。开关关闭时不渲染任何候选视图，且全部候选接口按 409 关闭。'),
  );
  const feedback = element('p', '', 'muted');
  feedback.setAttribute('role', 'status');
  const errLine = element('p', '', 'view-error');
  errLine.setAttribute('role', 'alert');
  const actions = element('div', '', 'actions');
  const toggleBtn = button(enabled ? '关闭技能候选' : '开启技能候选', async () => {
    toggleBtn.disabled = true;
    errLine.textContent = '';
    feedback.textContent = '正在保存开关状态…';
    try {
      // The switch state rides the super-admin identity payload (/api/auth/me), not /api/settings:
      // after the audited PATCH succeeds, flip the local identity in place and reload.
      await api('/api/settings', 'PATCH', { eval_skill_candidates_ui: !enabled });
      if (me) me.eval_skill_candidates_ui = !enabled;
      feedback.textContent = me?.eval_skill_candidates_ui ? '已开启，正在刷新页面…' : '已关闭，正在刷新页面…';
      await reloadProject();
    } catch (err) {
      if (current !== target) return;
      feedback.textContent = '';
      errLine.textContent = '开关保存失败：' + skillCandidateErrorText(err);
      toggleBtn.disabled = false;
    }
  }, enabled ? 'quiet destructive' : 'btn-primary');
  actions.append(toggleBtn);
  if (enabled) actions.append(consoleLink(`#/projects/${id}/roles?tab=skill-candidates`, '打开技能候选页签', '角色与工作流中的技能候选页签'));
  host.append(actions, feedback, errLine);
  return host;
}

function adminSkillCandidatesTab(repositoryId) {
  const host = element('div', '', 'project-admin-layout');
  host.dataset.testid = 'admin-skill-candidates';
  host.append(
    element('p', '实验版 · 研发中', 'muted'),
    note('技能候选是「给一个既有技能叠一个新版本」的提案：候选只针对一个技能，全部文件必须落在该技能自己的 .agents/skills/<slug>/ 目录内，并沿用技能库的文件类型与大小上限。本阶段只支持创建草稿与撤回；评测与晋升尚未接入。'),
  );
  const state = { skillId: '' };
  const work = element('div', '', 'project-admin-layout');
  work.dataset.testid = 'admin-skill-candidates-work';
  const drawWork = () => {
    work.replaceChildren(...(state.skillId
      ? [skillCandidatesCard(repositoryId, state.skillId)]
      : [note('先在上方选择一个技能，再管理它的候选。')]));
  };
  host.append(skillCandidatePickerCard(repositoryId, {
    selectedId: () => state.skillId,
    onSelected: id => { state.skillId = id; drawWork(); },
  }), work);
  drawWork();
  return [host];
}

// Loads the project's visible skills (builtin + repository + console) and lets the super admin pick
// the skill a candidate targets: one candidate always targets exactly one skill.
function skillCandidatePickerCard(repositoryId, hooks) {
  const target = current, token = renderToken;
  const live = () => current === target && renderToken === token && current.section === 'roles';
  const host = card('选择目标技能');
  host.dataset.testid = 'admin-skill-candidate-picker';
  const body = element('div', '');
  body.append(note('正在读取技能…'));
  host.append(body);
  const load = async () => {
    let data;
    try {
      data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills?limit=100`);
      if (!live()) return;
    } catch (err) {
      if (!live()) return;
      body.replaceChildren(consoleState('技能读取失败', skillCandidateErrorText(err), { tone: 'error', retry: () => load(), retryLabel: '重新读取' }));
      return;
    }
    const skills = (data.skills || []).map(row => ({ id: row.id, slug: row.slug, name: row.name, origin: row.origin, latest_version: row.latest_version }));
    if (!skills.length) { body.replaceChildren(note('这个项目还没有可见技能。')); return; }
    const select = element('select', '');
    select.name = 'skill-candidate-target';
    select.dataset.testid = 'admin-skill-candidate-skill';
    for (const skill of skills) {
      const option = element('option', `${skill.name}（${skill.slug} · v${skill.latest_version}）`);
      option.value = skill.id;
      select.append(option);
    }
    select.value = hooks.selectedId() || skills[0].id;
    if (!hooks.selectedId()) hooks.onSelected(select.value);
    select.addEventListener('change', () => hooks.onSelected(select.value));
    body.replaceChildren(field('目标技能（一个候选只针对一个技能）', select));
  };
  void load();
  return host;
}

function skillCandidatesCard(repositoryId, skillId) {
  const target = current, token = renderToken;
  const live = () => current === target && renderToken === token && current.section === 'roles';
  const host = card('技能候选');
  host.dataset.testid = 'admin-skill-candidates-list';
  const body = element('div', '');
  body.append(note('正在读取候选…'));
  host.append(body);
  const filters = { status: '' };
  let loaded = [], nextOffset = null, detailCandidateId = null, createForm = null;

  const renderBody = () => {
    const parts = [];
    const bar = element('div', '', 'actions');
    bar.dataset.testid = 'admin-skill-candidate-filters';
    const statusSelect = element('select', '');
    statusSelect.name = 'skill-candidate-status';
    for (const value of ['', ...SKILL_CANDIDATE_STATUSES]) {
      const option = element('option', value ? SKILL_CANDIDATE_STATUS_LABELS[value] : '全部状态');
      option.value = value;
      statusSelect.append(option);
    }
    statusSelect.value = filters.status;
    statusSelect.addEventListener('change', () => { filters.status = statusSelect.value; detailCandidateId = null; load(); });
    bar.append(element('span', '状态', 'muted'), statusSelect);
    parts.push(bar);
    if (!loaded.length) parts.push(note('这个技能还没有候选。用「新建技能候选」提交一个提案。'));
    else {
      const table = element('table', '', 'rule-table'), head = element('tr', '');
      for (const text of ['名称', '状态', '基线版本', '文件数', '大小', '创建时间', '']) head.append(element('th', text));
      table.append(head);
      for (const raw of loaded) {
        const row = { id: raw.id, name: raw.name, status: raw.status, base_version: raw.base_version, file_count: raw.file_count, total_bytes: raw.total_bytes, created_at: raw.created_at };
        const actions = element('td', '', 'actions');
        actions.append(button('详情', () => { detailCandidateId = row.id; draw(); }, 'quiet'));
        const tr = element('tr', '');
        tr.dataset.skillCandidateId = row.id;
        tr.append(
          element('td', row.name),
          element('td', SKILL_CANDIDATE_STATUS_LABELS[row.status] || row.status),
          element('td', `v${row.base_version}`),
          element('td', String(row.file_count)),
          element('td', `${(row.total_bytes / 1024).toFixed(1)} KiB`),
          element('td', timeText(row.created_at)),
          actions,
        );
        table.append(tr);
      }
      parts.push(table);
    }
    if (nextOffset != null) parts.push(button('加载更多候选', () => load(nextOffset), 'quiet'));
    if (body.dataset.flash) {
      parts.push(skillCandidateFlash(body.dataset.flash));
      body.dataset.flash = '';
    }
    body.replaceChildren(...parts);
    if (createForm) body.append(createForm);
  };

  const listParams = offset => {
    const params = new URLSearchParams({ offset: String(offset), limit: '50' });
    if (filters.status) params.set('status', filters.status);
    return params;
  };

  const load = async (offset = 0) => {
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates?` + listParams(offset));
      if (!live()) return;
      if (offset === 0) loaded = [];
      loaded.push(...(data.candidates || []));
      nextOffset = data.next_offset;
      renderBody();
    } catch (err) {
      if (!live()) return;
      body.replaceChildren(consoleState('候选读取失败', skillCandidateErrorText(err), { tone: 'error', retry: () => load(offset), retryLabel: '重新读取' }));
      if (createForm) body.append(createForm);
    }
  };

  const drawDetail = async () => {
    body.replaceChildren(note('正在读取候选详情…'));
    let candidate;
    try {
      candidate = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates/${encodeURIComponent(detailCandidateId)}`);
      if (!live()) return;
    } catch (err) {
      if (!live()) return;
      body.replaceChildren(consoleState('候选详情读取失败', skillCandidateErrorText(err), { tone: 'error', retry: () => drawDetail(), retryLabel: '重新读取' }));
      return;
    }
    const draft = candidate.status === 'draft';
    const problems = element('p', '', 'view-error');
    problems.setAttribute('role', 'alert');
    const feedback = element('p', '', 'muted');
    feedback.setAttribute('role', 'status');
    const reasonInput = textarea('skill-candidate-withdraw-reason', '', { rows: 2, maxlength: 1000 });
    const withdraw = button('撤回候选', async () => {
      problems.textContent = '';
      const reason = String(reasonInput.value ?? '').trim();
      if (!reason) { problems.textContent = '请填写撤回原因（不超过 1000 字符）'; return; }
      withdraw.disabled = true;
      feedback.textContent = '正在撤回…';
      try {
        await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates/${encodeURIComponent(candidate.id)}/withdraw`, 'POST', { reason });
        if (!live()) return;
        detailCandidateId = null;
        body.dataset.flash = '候选已撤回（状态：已拒绝）。';
        await load();
      } catch (err) {
        if (!live()) return;
        feedback.textContent = '';
        problems.textContent = skillCandidateErrorText(err);
        withdraw.disabled = false;
      }
    }, 'quiet destructive');
    const detail = element('div', '', 'machine-config-fields');
    detail.dataset.testid = 'admin-skill-candidate-detail';
    const headActions = element('div', '', 'actions');
    headActions.append(button('返回列表', () => { detailCandidateId = null; draw(); }, 'quiet'));
    const fileTable = element('table', '', 'rule-table'), fileHead = element('tr', '');
    for (const text of ['路径', '大小', 'SHA-256']) fileHead.append(element('th', text));
    fileTable.append(fileHead);
    for (const file of candidate.files || []) {
      const hashCell = element('td', '');
      hashCell.append(element('code', String(file.sha256).slice(0, 16) + '…'));
      const tr = element('tr', '');
      tr.append(element('td', file.path), element('td', `${(Number(file.bytes) / 1024).toFixed(1)} KiB`), hashCell);
    }
    if (draft) headActions.append(withdraw);
    detail.append(
      headActions,
      facts([
        ['技能', `${candidate.slug}（${candidate.skill_id}）`],
        ['基线版本', `v${candidate.base_version}`],
        ['状态', SKILL_CANDIDATE_STATUS_LABELS[candidate.status] || candidate.status],
        ['提案文件', `${candidate.file_count} 个 · ${(candidate.total_bytes / 1024).toFixed(1)} KiB`],
      ]),
      fileTable,
      candidate.description ? element('p', candidate.description, 'muted') : element('span', ''),
      candidate.rejection_reason ? element('p', `拒绝原因：${candidate.rejection_reason}`, 'muted') : element('span', ''),
      draft ? field('撤回原因（必填，不超过 1000 字符）', reasonInput) : element('span', ''),
      problems, element('div', '', 'actions'), feedback,
    );
    body.replaceChildren(detail);
  };

  const draw = () => {
    if (detailCandidateId) { void drawDetail(); return; }
    void load();
  };

  createForm = (() => {
    const problems = element('p', '', 'view-error');
    problems.setAttribute('role', 'alert');
    const feedback = element('p', '', 'muted');
    feedback.setAttribute('role', 'status');
    const filesInput = textarea('skill-candidate-new-files', '', { rows: 8 });
    filesInput.placeholder = '[{ "path": ".agents/skills/<slug>/SKILL.md", "content": "---\\nname: ...\\ndescription: ...\\n---\\n..." }]';
    const save = button('提交候选', async () => {
      problems.textContent = '';
      const filesProblem = skillCandidateFilesJson(filesInput.value);
      if (filesProblem) { problems.textContent = filesProblem; return; }
      save.disabled = true;
      feedback.textContent = '正在提交候选…';
      try {
        await api(`/api/repositories/${encodeURIComponent(repositoryId)}/skills/${encodeURIComponent(skillId)}/candidates`, 'POST', { files: JSON.parse(String(filesInput.value)) });
        if (!live()) return;
        filesInput.value = '';
        feedback.textContent = '';
        createForm.hidden = true;
        body.dataset.flash = '候选已创建（状态：草稿）。评测与晋升将在后续版本接入。';
        await load();
      } catch (err) {
        if (!live()) return;
        feedback.textContent = '';
        problems.textContent = skillCandidateErrorText(err);
        save.disabled = false;
      }
    }, 'btn-primary');
    const form = element('div', '', 'machine-config-fields');
    form.dataset.testid = 'admin-skill-candidate-create';
    form.hidden = true;
    form.append(
      field('提案文件（JSON 数组，路径必须全部落在该技能自己的 .agents/skills/<slug>/ 目录内）', filesInput),
      note('路径以仓库为基准（例如 .agents/skills/<slug>/SKILL.md）；文件沿用技能库的资产类型与大小上限，SKILL.md 必须声明 name 与 description。'),
      problems, element('div', '', 'actions'), feedback,
    );
    form.querySelector('.actions').append(save);
    return form;
  })();

  host.append(button('新建技能候选', () => {
    if (detailCandidateId !== null) { detailCandidateId = null; draw(); return; }
    createForm.hidden = !createForm.hidden;
    if (!createForm.hidden) createForm.querySelector('textarea')?.focus();
  }, 'btn-secondary'));
  draw();
  return host;
}
