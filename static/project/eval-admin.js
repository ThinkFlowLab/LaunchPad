// Experimental evaluation task-bank console (#83): a pure consumer of the existing super-admin-only
// /api/eval endpoints. Everything below sits behind one default-off platform flag (eval.task_bank_ui):
// with the flag off no card or tab here renders anywhere, so the console stays identical to its
// pre-flag layout, and the flag itself rides /api/auth/me (super-admin sessions only), so reading it
// costs no extra request. Lists never render the benchmark-private `expected` payload — the expected
// editor lives only in the task detail view, mirroring the API isolation contract (src/eval/storage.ts).

function evalBankUiEnabled() {
  return isSuperAdminUser() && me?.eval_task_bank_ui === true;
}

// Readable Chinese copy for the error codes the eval API actually answers with
// (src/eval/api.ts, src/eval/service.ts, src/eval/storage.ts). Unknown codes fall through to the
// shared technical text instead of being guessed.
const evalBankErrorMessages = {
  eval_invalid_split: '切分只能是 train、validation 或 test',
  eval_invalid_status: '状态只能是 active 或 retired',
  invalid_pagination: '分页参数不合法，请刷新页面后重试',
  eval_invalid_repository: '仓库 ID 不合法',
  repository_not_found: '仓库不存在或尚未接入',
  eval_invalid_name: '题集名称不能为空，且不超过 120 字符',
  eval_invalid_description: '题集描述过长或含有非法字符（上限 2000 字符）',
  eval_set_not_found: '题集不存在，可能已被删除',
  eval_invalid_title: '标题不能为空，且不超过 200 字符',
  eval_invalid_prompt: '题面不能为空，且不超过 60000 字符',
  eval_invalid_context: 'context 必须是一个 JSON 对象，且不超过 256KB',
  eval_invalid_expected: 'expected 必须是一个 JSON 对象，且不超过 256KB',
  eval_invalid_tags: '标签最多 20 个，每个不超过 40 字符',
  eval_invalid_check: '期望检查契约（checks）不合法，请核对其 id / kind / value 等字段',
  eval_task_exists: '同一题面在这个题集中已存在：题面按内容去重，且同一题面只占一个切分',
  eval_task_not_found: '题目不存在，可能已被删除',
  eval_task_retired: '题目已退役，不能再编辑',
  eval_invalid_set_id: '请先选择目标题集',
  eval_invalid_task_id: '请填写要导入的任务 ID',
  task_not_found: '任务历史中找不到这个任务 ID',
  eval_task_repository_mismatch: '该任务不属于本题集绑定的仓库，不能导入',
  method_not_allowed: '这个操作不被支持，请刷新页面后重试',
  forbidden: '需要超级管理员权限',
  response_not_json: '服务返回了无法识别的内容，请刷新页面后重试',
};
function evalBankErrorText(err) {
  const message = evalBankErrorMessages[err?.code];
  if (message) return err?.field ? `${message}（字段：${err.field}）` : message;
  return readErrorText(err);
}

const EVAL_BANK_SPLITS = ['train', 'validation', 'test'];
const EVAL_BANK_SPLIT_LABELS = { train: 'train（定位问题）', validation: 'validation（晋升判定）', test: 'test（最终复核）' };
const evalBankSplitChoices = EVAL_BANK_SPLITS.map(value => [value, EVAL_BANK_SPLIT_LABELS[value]]);
const EVAL_BANK_SOURCE_LABELS = { manual: '手工录入', task_history: '任务历史', failure: '失败记录', outcome: '历史故障挖掘', outcome_escape: '线上逃逸回流' };
const EVAL_BANK_STATUS_LABELS = { active: '活跃', retired: '已退役' };

// Frontend hints that mirror the server's own field validation (never the uniqueness check: a 409
// eval_task_exists conflict is surfaced as-is). Returns an error string, or '' when acceptable.
function evalBankRequiredText(value, max, label, limitHint) {
  const text = String(value ?? '');
  if (!text.trim()) return `${label}不能为空`;
  if (text.length > max) return `${label}过长：${limitHint || `不超过 ${max} 字符`}`;
  return '';
}
// JSON editor payloads must be plain objects, matching evalJsonObject() on the server.
function evalBankJsonObject(value, label) {
  const text = String(value ?? '').trim();
  if (!text) return { error: '', value: {} };
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { error: `${label}不是合法的 JSON`, value: null }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: `${label}必须是一个 JSON 对象（不能是数组或标量）`, value: null };
  return { error: '', value: parsed };
}
// Comma-separated tag input -> the string[] the API takes, with the same normalization the server does.
function evalBankTags(value) {
  const tags = [], seen = new Set();
  for (const raw of String(value ?? '').split(/[,，\n]/)) {
    const tag = raw.trim();
    if (!tag) continue;
    if (tag.length > 40) return { error: '单个标签不超过 40 字符', tags: null };
    if (!seen.has(tag)) { seen.add(tag); tags.push(tag); }
  }
  if (tags.length > 20) return { error: '标签最多 20 个', tags: null };
  return { error: '', tags };
}
// A one-line flash/status node shared by the cards below.
function evalBankFlash(text, tone = 'view-success flash') {
  const line = element('p', text, tone);
  line.setAttribute('role', 'status');
  return line;
}

// The controls-tab toggle card (red line: the enable action lives in the settings area, like the
// public-board visibility card). It renders for every super admin regardless of the flag value — it
// is the only way back into the feature once it is off — and reads state from `me` with no request.
function adminEvalBankFlagCard() {
  const target = current, id = String(target.id);
  const host = card('评测题库界面（实验性）');
  host.dataset.testid = 'admin-eval-bank-flag';
  const enabled = me?.eval_task_bank_ui === true;
  host.append(
    element('p', '实验性 · 未正式发布', 'muted'),
    facts([['当前状态', enabled ? '已开启' : '已关闭（默认关闭）']]),
    note('评测题库用于维护平台自评测的固定题目（题集、题目、期望答案与退役），仅超级管理员可用，且默认关闭。开启后在「角色与工作流」顶部出现「评测题库」页签；关闭时控制台保持与开启前完全一致。'),
  );
  const feedback = element('p', '', 'muted');
  feedback.setAttribute('role', 'status');
  const errLine = element('p', '', 'view-error');
  errLine.setAttribute('role', 'alert');
  const actions = element('div', '', 'actions');
  const toggleBtn = button(enabled ? '关闭评测题库界面' : '开启评测题库界面', async () => {
    toggleBtn.disabled = true;
    errLine.textContent = '';
    feedback.textContent = '正在保存开关状态…';
    try {
      const data = await api('/api/settings', 'PATCH', { eval_task_bank_ui: !enabled });
      if (me) me.eval_task_bank_ui = !!data?.settings?.eval_task_bank_ui;
      feedback.textContent = me?.eval_task_bank_ui ? '已开启，正在刷新页面…' : '已关闭，正在刷新页面…';
      await reloadProject();
    } catch (err) {
      if (current !== target) return;
      feedback.textContent = '';
      errLine.textContent = '开关保存失败：' + evalBankErrorText(err);
      toggleBtn.disabled = false;
    }
  }, enabled ? 'quiet destructive' : 'btn-primary');
  actions.append(toggleBtn);
  if (enabled) actions.append(consoleLink(`#/projects/${id}/roles?tab=eval`, '打开评测题库页签', '角色与工作流中的题库管理页签'));
  host.append(actions, feedback, errLine);
  return host;
}

function adminEvalBankTab(repositoryId) {
  const target = current, token = renderToken;
  const live = () => current === target && renderToken === token && current.section === 'roles';
  const host = element('div', '', 'project-admin-layout');
  host.dataset.testid = 'admin-eval-bank';
  host.append(
    element('p', '实验性 · 未正式发布', 'muted'),
    note('这里的题目是平台自评测（RSI）的固定题库。期望答案（expected）只保存在服务端：列表与汇总视图不显示它，编辑请进入题目详情。切分一旦选定不可更改；同一题面在一个题集中只能出现一次。'),
  );
  const state = { set: null, view: 'bank' };
  const nav = element('nav', '', 'project-subtabs');
  nav.dataset.testid = 'admin-eval-subtabs';
  nav.setAttribute('aria-label', '评测控制台子页签');
  const content = element('div', '', 'project-admin-layout');
  content.dataset.testid = 'admin-eval-bank-content';
  let work = null;
  const drawWork = () => {
    if (!work) return;
    if (!state.set) work.replaceChildren(note('先在上方选择一个题集，再管理它的题目。'));
    else work.replaceChildren(evalBankTasksCard(state.set), evalBankImportCard(repositoryId, state.set));
  };
  const draw = () => {
    const replayOn = isSuperAdminUser() && me?.eval_pr_replay === true;
    const views = [
      { key: 'bank', label: '题库', testId: 'admin-eval-subtab-bank' },
      ...(replayOn ? [{ key: 'replay', label: '回放运行', testId: 'admin-eval-subtab-replay' }] : []),
      { key: 'pairwise', label: '配对对比', testId: 'admin-eval-subtab-pairwise' },
      { key: 'gate', label: '晋升门禁', testId: 'admin-eval-subtab-gate' },
      { key: 'rollback', label: '回滚', testId: 'admin-eval-subtab-rollback' },
    ];
    if (!views.some(view => view.key === state.view)) state.view = 'bank';
    nav.replaceChildren(...views.map(view => {
      const tab = button(view.label, () => { state.view = view.key; draw(); }, 'project-subtab');
      tab.dataset.testid = view.testId;
      if (view.key === state.view) tab.setAttribute('aria-current', 'page');
      return tab;
    }));
    work = null;
    if (state.view === 'bank') {
      work = element('div', '', 'project-admin-layout');
      work.dataset.testid = 'admin-eval-bank-work';
      content.replaceChildren(evalBankSetsCard(repositoryId, {
        selectedId: () => state.set?.id || null,
        onSelected: set => { state.set = set; drawWork(); },
      }), work);
      drawWork();
    } else {
      content.replaceChildren(...evalRsiSubtab(state.view, repositoryId));
    }
  };
  host.append(nav, content);
  draw();
  return [host];
}

function evalBankSetsCard(repositoryId, hooks) {
  const target = current, token = renderToken;
  const live = () => current === target && renderToken === token && current.section === 'roles';
  const host = card('评测题集');
  host.dataset.testid = 'admin-eval-sets';
  const body = element('div', '');
  body.append(note('正在读取题集…'));
  host.append(body);
  let loaded = [], nextOffset = null, createForm = null;

  const renderBody = () => {
    const nodes = [];
    // Defensive whitelist: a list row is built from the fields below, so even a hypothetical API
    // regression that leaks `expected` into list payloads can never reach the DOM through here.
    for (const raw of loaded) {
      const row = { id: raw.id, name: raw.name, description: raw.description, counts: raw.task_counts, created_at: raw.created_at };
      const counts = row.counts || {};
      const actions = element('td', '', 'actions');
      if (hooks.selectedId() === row.id) actions.append(element('span', '当前题集', 'muted'));
      else actions.append(button('管理题目', () => hooks.onSelected({ id: row.id, name: row.name }), 'quiet'));
      const tr = element('tr', '');
      tr.dataset.evalSetId = row.id;
      if (hooks.selectedId() === row.id) tr.classList.add('current');
      const nameCell = element('td', '');
      nameCell.append(button(row.name, () => hooks.onSelected({ id: row.id, name: row.name }), 'btn-text'));
      tr.append(
        nameCell,
        element('td', row.description || ''),
        element('td', `train ${counts.train ?? 0} · validation ${counts.validation ?? 0} · test ${counts.test ?? 0}`),
        element('td', timeText(row.created_at)),
        actions,
      );
      nodes.push(tr);
    }
    const parts = [];
    if (!loaded.length) parts.push(note('这个项目还没有题集。先用「新建题集」创建一个。'));
    else {
      const table = element('table', '', 'rule-table'), head = element('tr', '');
      for (const text of ['名称', '描述', '活跃题目数', '创建时间', '']) head.append(element('th', text));
      table.append(head);
      for (const tr of nodes) table.append(tr);
      parts.push(table);
    }
    if (nextOffset != null) parts.push(button('加载更多题集', () => load(nextOffset), 'quiet'));
    if (body.dataset.flash) {
      parts.push(evalBankFlash(body.dataset.flash));
      body.dataset.flash = '';
    }
    body.replaceChildren(...parts);
    if (createForm) body.append(createForm);
  };

  const load = async (offset = 0) => {
    try {
      const data = await api('/api/eval/sets?' + new URLSearchParams({ repository_id: repositoryId, offset: String(offset), limit: '50' }));
      if (!live()) return;
      if (offset === 0) loaded = [];
      loaded.push(...(data.sets || []));
      nextOffset = data.next_offset;
      renderBody();
    } catch (err) {
      if (!live()) return;
      body.replaceChildren(consoleState('题集读取失败', evalBankErrorText(err), { tone: 'error', retry: () => load(offset), retryLabel: '重新读取' }));
      if (createForm) body.append(createForm);
    }
  };

  const buildCreateForm = () => {
    const nameError = element('p', '', 'view-error');
    nameError.setAttribute('role', 'alert');
    const descError = element('p', '', 'view-error');
    descError.setAttribute('role', 'alert');
    const feedback = element('p', '', 'muted');
    feedback.setAttribute('role', 'status');
    const nameInput = input('eval-set-name', '', { maxlength: 120, autocomplete: 'off' });
    const descInput = textarea('eval-set-description', '', { rows: 3, maxlength: 2000 });
    const save = button('保存题集', async () => {
      nameError.textContent = descError.textContent = '';
      const nameProblem = evalBankRequiredText(nameInput.value, 120, '题集名称');
      const descProblem = descInput.value.trim() ? evalBankRequiredText(descInput.value, 2000, '题集描述', '不超过 2000 字符') : '';
      if (nameProblem || descProblem) { nameError.textContent = nameProblem; descError.textContent = descProblem; return; }
      save.disabled = true;
      feedback.textContent = '正在创建题集…';
      try {
        await api('/api/eval/sets', 'POST', { repository_id: repositoryId, name: nameInput.value, description: descInput.value });
        if (!live()) return;
        nameInput.value = descInput.value = '';
        feedback.textContent = '';
        form.hidden = true;
        body.dataset.flash = '题集已创建。';
        await load();
      } catch (err) {
        if (!live()) return;
        feedback.textContent = '';
        nameError.textContent = descError.textContent = '';
        (err?.code === 'eval_invalid_description' ? descError : nameError).textContent = evalBankErrorText(err);
        save.disabled = false;
      }
    }, 'btn-primary');
    const form = element('div', '', 'machine-config-fields');
    form.dataset.testid = 'admin-eval-set-create';
    form.hidden = true;
    form.append(
      field('名称（必填，不超过 120 字符）', nameInput), nameError,
      field('描述（可选，不超过 2000 字符）', descInput), descError,
      element('div', '', 'actions'), feedback,
    );
    form.querySelector('.actions').append(save);
    return form;
  };

  host.append(button('新建题集', () => {
    if (!createForm) { createForm = buildCreateForm(); body.append(createForm); }
    createForm.hidden = !createForm.hidden;
    if (!createForm.hidden) createForm.querySelector('input')?.focus();
  }, 'btn-secondary'));
  void load();
  return host;
}

function evalBankTasksCard(set) {
  const target = current, token = renderToken;
  const live = () => current === target && renderToken === token && current.section === 'roles';
  const host = card(`评测题目 — ${set.name}`);
  host.dataset.testid = 'admin-eval-tasks';
  const body = element('div', '');
  body.append(note('正在读取题目…'));
  host.append(body);
  const filters = { split: '', status: '' };
  let loaded = [], nextOffset = null, detailTaskId = null, createForm = null;

  const filterBar = () => {
    const bar = element('div', '', 'actions');
    bar.dataset.testid = 'admin-eval-task-filters';
    const splitSelect = element('select', '');
    splitSelect.name = 'eval-task-split';
    for (const value of ['', ...EVAL_BANK_SPLITS]) {
      const option = element('option', value ? (EVAL_BANK_SPLIT_LABELS[value] || value) : '全部切分');
      option.value = value;
      splitSelect.append(option);
    }
    splitSelect.value = filters.split;
    splitSelect.addEventListener('change', () => { filters.split = splitSelect.value; detailTaskId = null; load(); });
    const statusSelect = element('select', '');
    statusSelect.name = 'eval-task-status';
    for (const value of ['', 'active', 'retired']) {
      const option = element('option', value ? (EVAL_BANK_STATUS_LABELS[value] || value) : '全部状态');
      option.value = value;
      statusSelect.append(option);
    }
    statusSelect.value = filters.status;
    statusSelect.addEventListener('change', () => { filters.status = statusSelect.value; detailTaskId = null; load(); });
    bar.append(element('span', '切分', 'muted'), splitSelect, element('span', '状态', 'muted'), statusSelect);
    return bar;
  };

  const renderBody = () => {
    const parts = [filterBar()];
    if (!loaded.length) parts.push(note('这个题集还没有题目。可以「新建题目」或「从任务历史导入」。'));
    else {
      const table = element('table', '', 'rule-table'), head = element('tr', '');
      for (const text of ['标题', '切分', '状态', '来源', '标签', '创建时间', '']) head.append(element('th', text));
      table.append(head);
      // Defensive whitelist: list rows are built from these fields only, so the benchmark-private
      // `expected` payload can never reach the DOM through a list render, even if a future API bug
      // leaked it into list responses.
      for (const raw of loaded) {
        const task = { id: raw.id, split: raw.split, title: raw.title, status: raw.status, source: raw.source, tags: raw.tags, created_at: raw.created_at };
        const actions = element('td', '', 'actions');
        actions.append(button('详情', () => { detailTaskId = task.id; draw(); }, 'quiet'));
        if (task.status === 'active') actions.append(button('退役', () => retire(task), 'quiet destructive'));
        const tr = element('tr', '');
        tr.dataset.evalTaskId = task.id;
        tr.append(
          element('td', task.title),
          element('td', task.split),
          element('td', EVAL_BANK_STATUS_LABELS[task.status] || task.status),
          element('td', EVAL_BANK_SOURCE_LABELS[task.source] || task.source),
          element('td', (task.tags || []).join('，')),
          element('td', timeText(task.created_at)),
          actions,
        );
        table.append(tr);
      }
      parts.push(table);
    }
    if (nextOffset != null) parts.push(button('加载更多题目', () => load(nextOffset), 'quiet'));
    if (body.dataset.flash) {
      parts.push(evalBankFlash(body.dataset.flash));
      body.dataset.flash = '';
    }
    body.replaceChildren(...parts);
    if (createForm) body.append(createForm);
  };

  const listParams = offset => {
    const params = new URLSearchParams({ offset: String(offset), limit: '50' });
    if (filters.split) params.set('split', filters.split);
    if (filters.status) params.set('status', filters.status);
    return params;
  };

  const load = async (offset = 0) => {
    try {
      const data = await api(`/api/eval/sets/${encodeURIComponent(set.id)}/tasks?` + listParams(offset));
      if (!live()) return;
      if (offset === 0) loaded = [];
      loaded.push(...(data.tasks || []));
      nextOffset = data.next_offset;
      renderBody();
    } catch (err) {
      if (!live()) return;
      body.replaceChildren(consoleState('题目读取失败', evalBankErrorText(err), { tone: 'error', retry: () => load(offset), retryLabel: '重新读取' }));
    }
  };

  const retire = async task => {
    if (!await askConfirm({
      title: '退役这道题目？',
      body: [`「${task.title}」退役后不再计入活跃题数；历史保留，不能恢复为活跃，也不能再编辑。`],
      action: '退役', danger: true,
    })) return;
    try {
      await api(`/api/eval/tasks/${encodeURIComponent(task.id)}/retire`, 'POST', {});
      if (!live()) return;
      detailTaskId = null;
      body.dataset.flash = '题目已退役。';
      await load();
    } catch (err) {
      if (!live()) return;
      body.replaceChildren(evalBankFlash('退役失败：' + evalBankErrorText(err), 'view-error'), note('重新读取后重试，或直接刷新页面。'));
    }
  };

  const drawDetail = async () => {
    body.replaceChildren(note('正在读取题目详情…'));
    let task;
    try {
      task = await api(`/api/eval/tasks/${encodeURIComponent(detailTaskId)}`);
      if (!live()) return;
    } catch (err) {
      if (!live()) return;
      body.replaceChildren(consoleState('题目详情读取失败', evalBankErrorText(err), { tone: 'error', retry: () => drawDetail(), retryLabel: '重新读取' }));
      return;
    }
    const retired = task.status !== 'active';
    const problems = element('p', '', 'view-error');
    problems.setAttribute('role', 'alert');
    const feedback = element('p', '', 'muted');
    feedback.setAttribute('role', 'status');
    const titleInput = input('eval-task-detail-title', task.title, { maxlength: 200, autocomplete: 'off' });
    const promptInput = textarea('eval-task-detail-prompt', task.prompt, { rows: 6 });
    const contextInput = textarea('eval-task-detail-context', JSON.stringify(task.context ?? {}, null, 2), { rows: 6 });
    // The benchmark-private answer: the detail view is the ONLY surface that ever shows or edits it.
    const expectedInput = textarea('eval-task-detail-expected', JSON.stringify(task.expected ?? {}, null, 2), { rows: 6 });
    expectedInput.dataset.testid = 'admin-eval-task-expected';
    const tagsInput = input('eval-task-detail-tags', (task.tags || []).join('，'), { autocomplete: 'off' });
    const save = button('保存修改', async () => {
      problems.textContent = '';
      const titleProblem = evalBankRequiredText(titleInput.value, 200, '标题');
      const promptProblem = evalBankRequiredText(promptInput.value, 60000, '题面', '不超过 60000 字符');
      const context = evalBankJsonObject(contextInput.value, 'context');
      const expected = evalBankJsonObject(expectedInput.value, 'expected');
      const tags = evalBankTags(tagsInput.value);
      const firstProblem = titleProblem || promptProblem || context.error || expected.error || tags.error;
      if (firstProblem) { problems.textContent = firstProblem; return; }
      save.disabled = true;
      feedback.textContent = '正在保存题目…';
      try {
        await api(`/api/eval/tasks/${encodeURIComponent(task.id)}`, 'PATCH', {
          title: titleInput.value, prompt: promptInput.value, context: context.value, expected: expected.value, tags: tags.tags,
        });
        if (!live()) return;
        detailTaskId = null;
        body.dataset.flash = '题目已保存。';
        await load();
      } catch (err) {
        if (!live()) return;
        feedback.textContent = '';
        problems.textContent = evalBankErrorText(err);
        save.disabled = false;
      }
    }, 'btn-primary');
    const detail = element('div', '', 'machine-config-fields');
    detail.dataset.testid = 'admin-eval-task-detail';
    const headActions = element('div', '', 'actions');
    headActions.append(button('返回列表', () => { detailTaskId = null; draw(); }, 'quiet'));
    if (!retired) headActions.append(save, button('退役', () => retire(task), 'quiet destructive'));
    detail.append(
      headActions,
      facts([['切分', task.split + '（创建后不可改）'], ['来源', EVAL_BANK_SOURCE_LABELS[task.source] || task.source], ['状态', EVAL_BANK_STATUS_LABELS[task.status] || task.status]]),
      field('标题', titleInput),
      field('题面', promptInput),
      field('context', contextInput),
      field('expected（期望答案，仅此处可见与编辑）', expectedInput),
      field('标签（逗号分隔）', tagsInput),
      retired ? note('已退役的题目不能编辑。') : problems,
      retired ? element('span', '') : feedback,
    );
    body.replaceChildren(detail);
    if (!retired) feedback.textContent = '';
  };

  const draw = () => {
    if (detailTaskId) { void drawDetail(); return; }
    void load();
  };

  createForm = (() => {
    const problems = element('p', '', 'view-error');
    problems.setAttribute('role', 'alert');
    const feedback = element('p', '', 'muted');
    feedback.setAttribute('role', 'status');
    const splitSelect = segmentedField('切分（创建后不可改）', evalBankSplitChoices, { name: 'eval-task-new-split' });
    const titleInput = input('eval-task-new-title', '', { maxlength: 200, autocomplete: 'off' });
    const promptInput = textarea('eval-task-new-prompt', '', { rows: 6 });
    const contextInput = textarea('eval-task-new-context', '{}', { rows: 4 });
    const tagsInput = input('eval-task-new-tags', '', { autocomplete: 'off' });
    const save = button('保存题目', async () => {
      problems.textContent = '';
      const titleProblem = evalBankRequiredText(titleInput.value, 200, '标题');
      const promptProblem = evalBankRequiredText(promptInput.value, 60000, '题面', '不超过 60000 字符');
      const context = evalBankJsonObject(contextInput.value, 'context');
      const tags = evalBankTags(tagsInput.value);
      const firstProblem = titleProblem || promptProblem || context.error || tags.error;
      if (firstProblem) { problems.textContent = firstProblem; return; }
      save.disabled = true;
      feedback.textContent = '正在创建题目…';
      try {
        await api(`/api/eval/sets/${encodeURIComponent(set.id)}/tasks`, 'POST', {
          split: splitSelect.value, title: titleInput.value, prompt: promptInput.value, context: context.value, tags: tags.tags,
        });
        if (!live()) return;
        titleInput.value = '';
        promptInput.value = '';
        contextInput.value = '{}';
        tagsInput.value = '';
        feedback.textContent = '';
        form.hidden = true;
        body.dataset.flash = '题目已创建。期望答案请在题目详情中补充。';
        await load();
      } catch (err) {
        if (!live()) return;
        feedback.textContent = '';
        problems.textContent = evalBankErrorText(err);
        save.disabled = false;
      }
    }, 'btn-primary');
    const form = element('div', '', 'machine-config-fields');
    form.dataset.testid = 'admin-eval-task-create';
    form.hidden = true;
    form.append(
      splitSelect,
      field('标题（必填，不超过 200 字符）', titleInput),
      field('题面（必填，不超过 60000 字符）', promptInput),
      field('context（可选 JSON 对象）', contextInput),
      field('标签（可选，逗号分隔，最多 20 个）', tagsInput),
      note('这里不填写期望答案：创建后进入题目详情补充 expected，答案不会出现在列表流程里。'),
      problems, element('div', '', 'actions'), feedback,
    );
    form.querySelector('.actions').append(save);
    return form;
  })();

  host.append(button('新建题目', () => {
    if (detailTaskId !== null) { detailTaskId = null; draw(); return; }
    createForm.hidden = !createForm.hidden;
    if (!createForm.hidden) createForm.querySelector('input')?.focus();
  }, 'btn-secondary'));
  draw();
  return host;
}

function evalBankImportCard(repositoryId, set) {
  const target = current, token = renderToken;
  const live = () => current === target && renderToken === token && current.section === 'roles';
  const host = card('从任务历史导入');
  host.dataset.testid = 'admin-eval-import';
  host.append(note('把一个已完成任务的任务 ID 复制成一道题目（来源记为任务历史）。平台只记录「发生了什么」，期望答案仍需人工在题目详情中补充；同一题面在本题集已存在时，服务端会按去重规则拒绝（409）。'));
  const problems = element('p', '', 'view-error');
  problems.setAttribute('role', 'alert');
  const feedback = element('p', '', 'muted');
  feedback.setAttribute('role', 'status');
  const taskIdInput = input('eval-import-task-id', '', { autocomplete: 'off' });
  const splitSelect = segmentedField('切分（创建后不可改）', evalBankSplitChoices, { name: 'eval-import-split' });
  const titleInput = input('eval-import-title', '', { maxlength: 200, autocomplete: 'off' });
  const promptInput = textarea('eval-import-prompt', '', { rows: 3 });
  const tagsInput = input('eval-import-tags', '', { autocomplete: 'off' });
  const importBtn = button('导入这道任务', async () => {
    problems.textContent = '';
    const taskIdProblem = evalBankRequiredText(taskIdInput.value, 120, '任务 ID');
    const promptProblem = promptInput.value.trim() ? evalBankRequiredText(promptInput.value, 60000, '题面', '不超过 60000 字符') : '';
    const tags = evalBankTags(tagsInput.value);
    const firstProblem = taskIdProblem || promptProblem || tags.error;
    if (firstProblem) { problems.textContent = firstProblem; return; }
    importBtn.disabled = true;
    feedback.textContent = '正在导入…';
    try {
      const payload = { set_id: set.id, split: splitSelect.value, task_id: taskIdInput.value.trim(), tags: tags.tags };
      if (titleInput.value.trim()) payload.title = titleInput.value;
      if (promptInput.value.trim()) payload.prompt = promptInput.value;
      await api('/api/eval/tasks/import', 'POST', payload);
      if (!live()) return;
      taskIdInput.value = '';
      titleInput.value = '';
      promptInput.value = '';
      tagsInput.value = '';
      feedback.textContent = '';
      host.querySelectorAll('.view-success').forEach(node => node.remove());
      host.append(evalBankFlash('已导入。期望答案请在题目详情中补充。'));
    } catch (err) {
      if (!live()) return;
      feedback.textContent = '';
      problems.textContent = evalBankErrorText(err);
      importBtn.disabled = false;
    }
  }, 'btn-primary');
  const form = element('div', '', 'machine-config-fields');
  form.append(
    facts([['目标题集', set.name]]),
    field('任务 ID（必填）', taskIdInput),
    splitSelect,
    field('标题（可选，默认用任务摘要）', titleInput),
    field('题面覆盖（可选，默认用任务目标或摘要）', promptInput),
    field('标签（可选，逗号分隔）', tagsInput),
    problems, element('div', '', 'actions'), feedback,
  );
  form.querySelector('.actions').append(importBtn);
  host.append(form);
  return host;
}
