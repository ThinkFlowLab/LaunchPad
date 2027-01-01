// My steward authorizations (#/me/steward-authorizations, #47): what a person lets the steward do with their own pull
// requests, project by project. The page only shows and changes `/api/me/steward-authorizations`. An authorization lets
// the steward help with the person's own pull requests, and only in a project that switched the steward on; it never lets
// it approve or merge. A withdrawal takes effect before the steward's next write.

const STEWARD_AUTHORIZATION_CAPABILITIES = [
  ['ci_failure_watch', '看 CI 失败'],
  ['conflict_sync', '同步冲突'],
  ['simple_review_fix', '落实简单的检视意见'],
];

const STEWARD_AUTHORIZATION_PATH = '/api/me/steward-authorizations';

function saButton(caption, onClick, className = 'quiet') {
  const control = element('button', caption, className);
  control.type = 'button';
  control.addEventListener('click', onClick);
  return control;
}

function stewardAuthorizationLabels(authorization) {
  return STEWARD_AUTHORIZATION_CAPABILITIES.filter(([key]) => authorization[key]).map(([, label]) => label);
}

async function renderStewardAuthorizationsPage(panel, current) {
  panel.replaceChildren(consoleState('正在载入我的授权…', '', { tone: 'loading' }));
  let authorizations, repositories;
  try {
    [authorizations, repositories] = await Promise.all([
      api(STEWARD_AUTHORIZATION_PATH), api('/api/repositories').catch(() => ({ repositories: [] })),
    ]);
  } catch (error) {
    if (!current()) return;
    panel.replaceChildren(consoleState('无法载入我的授权', readErrorText(error), { tone: 'error', retry: () => renderStewardAuthorizationsPage(panel, current) }));
    return;
  }
  if (!current()) return;

  const stack = element('div', '', 'sa-stack');
  stack.dataset.testid = 'steward-authorizations-page';
  stack.append(element('p', '授权按「GitHub 用户 × 项目 × 能力」记录，只对你自己的 PR 生效，并且只在项目开启 steward 时才起作用。撤销在下一次写入之前生效。', 'muted sa-note'));

  const byRepository = new Map((authorizations.authorizations || []).map(row => [row.repository_id, row]));
  const names = new Map((repositories.repositories || []).map(repo => [String(repo.id), repo.full_name || repo.name || repo.id]));
  const nameOf = id => names.get(id) || `项目 ${id}`;
  // The projects the person can choose: those they see, and any they already authorized.
  const options = [...new Set([...names.keys(), ...byRepository.keys()])].sort((a, b) => nameOf(a).localeCompare(nameOf(b)));

  const status = element('p', '', 'sa-status');
  status.setAttribute('role', 'status');

  // The list of what is authorized now, with a way to withdraw it all on one project.
  const list = element('section', '', 'sa-list');
  const drawList = rows => {
    list.replaceChildren(element('h2', '已有授权'));
    if (!rows.length) { list.append(element('p', '还没有任何授权。steward 不会改动你的任何 PR。', 'muted')); return; }
    for (const row of rows) {
      const item = element('div', '', 'sa-item');
      item.dataset.repositoryId = String(row.repository_id);
      item.append(element('span', nameOf(String(row.repository_id)), 'sa-item-name'));
      const labels = element('span', stewardAuthorizationLabels(row).join('、') || '没有能力', 'sa-item-capabilities');
      labels.append(element('span', `${stewardAuthorizationLabels(row).length} / ${STEWARD_AUTHORIZATION_CAPABILITIES.length} 项能力`, 'status'));
      item.append(labels, saButton('撤销全部授权', () => withdraw(String(row.repository_id)), 'quiet sa-withdraw'));
      list.append(item);
    }
  };
  const withdraw = async repositoryId => {
    status.className = 'sa-status';
    status.textContent = '正在撤销…';
    try {
      await api(`${STEWARD_AUTHORIZATION_PATH}/${encodeURIComponent(repositoryId)}`, 'DELETE', {});
      byRepository.delete(repositoryId);
      drawList([...byRepository.values()]);
      status.textContent = `已撤销在「${nameOf(repositoryId)}」的全部授权。`;
    } catch (error) { status.className = 'sa-status view-error'; status.textContent = `没有撤销：${readErrorText(error)}`; }
  };

  // The editor: a project and its capabilities. Saving sets exactly the capabilities that are checked; withdrawing them
  // all on a project that had some is the same as the button above.
  const editor = element('section', '', 'sa-editor');
  editor.append(element('h2', '新增或修改授权'));
  const select = element('select', '', 'sa-project');
  select.setAttribute('aria-label', '项目');
  for (const id of options) { const option = new Option(nameOf(id), id); select.append(option); }
  const checks = STEWARD_AUTHORIZATION_CAPABILITIES.map(([key, label]) => {
    const wrapper = element('label', '', 'sa-check');
    const input = element('input'); input.type = 'checkbox'; input.value = key; input.dataset.capability = key;
    wrapper.append(input, element('span', label));
    return [key, input, wrapper];
  });
  const fill = () => {
    const row = byRepository.get(select.value);
    for (const [key, input] of checks) input.checked = Boolean(row?.[key]);
  };
  select.addEventListener('change', fill);
  if (options.length) select.value = options[0];
  fill();
  editor.append(select, ...checks.map(([, , wrapper]) => wrapper));
  const save = saButton('保存授权', async () => {
    const repositoryId = select.value;
    if (!repositoryId) { status.className = 'sa-status view-error'; status.textContent = '没有可选的项目。'; return; }
    const capabilities = checks.filter(([, input]) => input.checked).map(([key]) => key);
    status.className = 'sa-status';
    status.textContent = '正在保存…';
    try {
      const body = { repository_id: repositoryId, capabilities };
      // The service takes a consent with at least one capability; withdrawing them all is the other request.
      const saved = capabilities.length
        ? (await api(STEWARD_AUTHORIZATION_PATH, 'POST', body)).authorization
        : byRepository.has(repositoryId) ? ((await api(`${STEWARD_AUTHORIZATION_PATH}/${encodeURIComponent(repositoryId)}`, 'DELETE', {})), null) : null;
      if (saved) byRepository.set(repositoryId, saved); else byRepository.delete(repositoryId);
      drawList([...byRepository.values()]);
      status.textContent = capabilities.length
        ? `已保存：steward 可以在「${nameOf(repositoryId)}」处理你的 PR（${STEWARD_AUTHORIZATION_CAPABILITIES.filter(([key]) => capabilities.includes(key)).map(([, label]) => label).join('、')}）。`
        : `已撤销在「${nameOf(repositoryId)}」的全部授权。`;
    } catch (error) {
      status.className = 'sa-status view-error';
      status.textContent = error.code === 'github_identity_required'
        ? '没有保存：设定授权需要已验证的 GitHub 身份，请先在「身份与权限」里绑定 GitHub。'
        : `没有保存：${readErrorText(error)}`;
    }
  }, 'sa-save');
  editor.append(save);
  editor.append(status);

  drawList([...byRepository.values()]);
  stack.append(editor, list);
  panel.replaceChildren(stack);
}
