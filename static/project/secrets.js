// Project Environments & Secrets page (#/projects/:id/secrets, #1464).
// Manages per-project grouped variables with secret masking, pending placeholders awaiting human input,
// safe secret-to-plain transitions, optimistic locking, and usage guidance for project computers & management assistant.

const secretErrorHints = {
  project_secret_env_exists: '当前项目已存在同名环境（不区分大小写），请更换环境名称。',
  project_secret_env_not_found: '该环境不存在或已被删除，已建议刷新列表。',
  project_secret_env_limit: '当前项目的环境数量已达到上限（最多 50 个）。',
  project_secret_var_exists: '当前环境中已存在同名变量（不区分大小写），请更换变量名。',
  project_secret_var_not_found: '该变量不存在或已被删除。',
  project_secret_var_limit: '该环境的变量数量已达到上限（最多 100 个）。',
  duplicate_secret_variable: '提交的变量列表中存在重复的变量名（不区分大小写）。',
  invalid_secret_env_name: '环境名称格式不正确：仅允许字母、数字、点、下划线和连字符，须以字母或数字开头，最长 64 字符。',
  invalid_secret_var_name: '变量名格式不正确：仅允许字母、数字和下划线，须以字母或下划线开头，最长 128 字符。',
  invalid_secret_description: '说明不能超过 500 个字符，且不能包含空字符。',
  invalid_secret_value: '变量值无效：密文变量不能保存空字符串，且不能包含空字符。',
  plain_value_too_large: '普通变量值超过 16 KiB 大小上限。',
  secret_value_too_large: '密文变量值超过 64 KiB 大小上限。',
  secret_to_plain_requires_value: '由密钥转为普通变量时，必须输入新的明文值或勾选“清空为待填写”，不会回显旧密文。',
  project_secret_version_conflict: '该环境刚刚被其他人或助手更新（版本已变化），页面已刷新最新数据，请确认后重试。',
  expected_version_required: '缺少环境版本号，请刷新后重试。',
  capability_forbidden: '只有超级管理员或本项目管理员可以管理环境与密钥。',
  repository_forbidden: '无权访问该项目的环境与密钥。',
};

function secretErrorMessage(err) {
  const code = err?.code || '';
  if (Object.hasOwn(secretErrorHints, code)) return secretErrorHints[code];
  return readErrorText(err);
}

function secretLabeledButton(visibleLabel, srContext, onClick, className = 'quiet') {
  const btn = button('', onClick, className);
  btn.append(visibleLabel);
  if (srContext) {
    btn.append(element('span', `（${srContext}）`, 'sr-only'));
  }
  return btn;
}

function secretCheckbox(name, checked, caption) {
  const wrap = checkbox(name, checked, caption);
  const box = wrap.querySelector('input');
  return { wrap, input: box };
}

function secretValueInputGroup(options = {}) {
  const wrap = element('div', '', 'secret-value-input-group');
  const inp = input(options.name || 'secret_value', options.initialValue ?? '', {
    type: options.isSecret ? 'password' : 'text',
    autocomplete: 'new-password',
    spellcheck: false,
    ...(options.placeholder ? { placeholder: options.placeholder } : {}),
  });
  if (options.ariaLabel) inp.setAttribute('aria-label', options.ariaLabel);

  let revealed = false;
  const toggleBtn = button('显示', () => {
    revealed = !revealed;
    inp.type = revealed ? 'text' : 'password';
    toggleBtn.textContent = revealed ? '隐藏' : '显示';
    toggleBtn.setAttribute('aria-pressed', String(revealed));
  }, 'quiet secret-reveal-toggle');
  toggleBtn.setAttribute('aria-pressed', 'false');
  toggleBtn.hidden = !options.isSecret;

  const setSecretMode = isSecret => {
    if (!isSecret) {
      revealed = false;
      inp.type = 'text';
      toggleBtn.textContent = '显示';
      toggleBtn.setAttribute('aria-pressed', 'false');
      toggleBtn.hidden = true;
    } else {
      inp.type = revealed ? 'text' : 'password';
      toggleBtn.hidden = false;
    }
  };

  wrap.append(inp, toggleBtn);
  return { wrap, input: inp, toggleBtn, setSecretMode };
}

function secretsSection() {
  const repoId = String(current.id);
  const canConfigure = me.role === 'super_admin' || current.canConfigure === true;
  const host = element('div', '', 'secrets-page');

  if (!canConfigure) {
    const denied = card('环境与密钥', 'h2');
    denied.append(consoleState('无权管理环境与密钥', '仅超级管理员和本项目管理员可查看或配置本项目的环境与密钥。', { tone: 'neutral' }));
    host.append(denied);
    return [host];
  }

  let environments = [];
  let limits = { max_environments: 50, max_variables_per_environment: 100, max_plain_bytes: 16384, max_secret_bytes: 65536 };
  let loadSeq = 0;
  let loadError = null;
  let loading = true;
  let statusMessage = '';
  let createOpen = false;
  // Active per-environment inline panel: { envId, mode: 'edit-env' | 'add-var' | 'edit-var', varId?, focusValue? }
  let activePanel = null;
  let attached = false;

  const isLive = () => String(current.id) === repoId && (!attached || host.isConnected !== false);

  const setStatus = text => {
    statusMessage = text || '';
  };

  const renderStatus = container => {
    if (!statusMessage) return;
    const p = element('p', statusMessage, 'view-success flash');
    p.setAttribute('role', 'status');
    p.setAttribute('aria-live', 'polite');
    container.append(p);
  };

  async function fetchSecrets({ silent = false } = {}) {
    const seq = ++loadSeq;
    if (!silent) {
      loading = true;
      loadError = null;
      render();
    }
    try {
      const data = await api(`/api/repositories/${repoId}/secrets`);
      if (!isLive() || seq !== loadSeq) return;
      environments = Array.isArray(data?.environments) ? data.environments : [];
      if (data?.limits) limits = data.limits;
      loadError = null;
    } catch (err) {
      if (!isLive() || seq !== loadSeq) return;
      loadError = secretErrorMessage(err);
    } finally {
      if (isLive() && seq === loadSeq) {
        loading = false;
        render();
      }
    }
  }

  function renderCreateEnvironmentPanel() {
    const box = element('section', '', 'side-card secret-editor-card');
    box.setAttribute('aria-label', '新建环境');
    box.append(element('h3', '新建环境'));
    const form = element('form', '', 'project-form');
    form.noValidate = true;

    const nameInput = input('env_name', '', { placeholder: '例如 staging、production', required: true });
    const descInput = input('env_description', '', { placeholder: '可选：说明该环境用途（如预发测试、发布凭据）' });
    const untrustedBox = secretCheckbox('allow_untrusted_pr', false, '允许不可信 PR（外部 PR 或未合入分支）读取此环境');
    const untrustedHint = note('默认关闭。仅当环境内变量对外部 PR 安全时才开启；无论是否开启，不可信 PR 均不能新增或修改变量。');

    const rowsState = [{ name: '', is_secret: true, value: '', description: '' }];
    const rowsWrap = element('div', '', 'secret-draft-rows');
    const varsHeading = element('h4', '初始变量（可选）');
    const varsHint = note('值留空将创建“待填写”占位项，便于稍后由管理员在控制台补填，无需在聊天或 Issue 中粘贴密钥。');

    const renderDraftRows = () => {
      rowsWrap.replaceChildren();
      rowsState.forEach((row, idx) => {
        const rowEl = element('div', '', 'secret-draft-row');

        const nameInp = input(`draft_name_${idx}`, row.name, { placeholder: '变量名，如 API_KEY' });
        nameInp.setAttribute('aria-label', `第 ${idx + 1} 行变量名`);
        nameInp.addEventListener('input', () => { row.name = nameInp.value; });

        const kindSelect = segmentedField('类型', [['secret', '密钥（加密）'], ['plain', '普通变量']],
          { name: `draft_kind_${idx}`, ariaLabel: `第 ${idx + 1} 行变量类型`, value: row.is_secret ? 'secret' : 'plain' });

        const valGroup = secretValueInputGroup({
          name: `draft_value_${idx}`,
          isSecret: row.is_secret,
          initialValue: row.value,
          placeholder: row.is_secret ? '留空为待填写（加密保存）' : '留空为待填写（明文保存）',
          ariaLabel: `第 ${idx + 1} 行变量值`,
        });
        valGroup.input.addEventListener('input', () => { row.value = valGroup.input.value; });

        kindSelect.addEventListener('change', () => {
          row.is_secret = kindSelect.value === 'secret';
          valGroup.setSecretMode(row.is_secret);
          valGroup.input.placeholder = row.is_secret ? '留空为待填写（加密保存）' : '留空为待填写（明文保存）';
        });

        const descInp = input(`draft_desc_${idx}`, row.description, { placeholder: '说明（可选）' });
        descInp.setAttribute('aria-label', `第 ${idx + 1} 行变量说明`);
        descInp.addEventListener('input', () => { row.description = descInp.value; });

        const removeBtn = secretLabeledButton('移除', `第 ${idx + 1} 行`, () => {
          rowsState.splice(idx, 1);
          renderDraftRows();
        }, 'quiet');

        rowEl.append(
          field('变量名', nameInp),
          kindSelect,
          field('值（可留空）', valGroup.wrap),
          field('说明', descInp),
          removeBtn,
        );
        rowsWrap.append(rowEl);
      });
    };
    renderDraftRows();

    const addRowBtn = button('添加变量行', () => {
      rowsState.push({ name: '', is_secret: true, value: '', description: '' });
      renderDraftRows();
    }, 'quiet');

    const errBox = element('p', '', 'view-error');
    errBox.setAttribute('role', 'alert');

    const submitBtn = element('button', '创建环境', 'btn-primary');
    submitBtn.type = 'submit';
    const cancelBtn = button('取消', () => {
      createOpen = false;
      render();
    }, 'quiet');

    const actions = element('div', '', 'actions secret-form-actions');
    actions.append(submitBtn, cancelBtn);

    form.append(
      field('环境名称', nameInput),
      field('环境说明（可选）', descInput),
      untrustedBox.wrap,
      untrustedHint,
      varsHeading,
      varsHint,
      rowsWrap,
      addRowBtn,
      errBox,
      actions,
    );

    form.addEventListener('submit', async e => {
      e.preventDefault();
      errBox.textContent = '';
      const envName = nameInput.value.trim();
      if (!envName) {
        errBox.textContent = '请填写环境名称。';
        nameInput.focus();
        return;
      }
      const variables = [];
      for (const row of rowsState) {
        const trimmedName = row.name.trim();
        const hasAnyInput = trimmedName || row.value !== '' || row.description.trim();
        if (!hasAnyInput) continue;
        if (!trimmedName) {
          errBox.textContent = '已填写值或说明的变量行必须填写变量名。';
          return;
        }
        const entry = {
          name: trimmedName,
          is_secret: Boolean(row.is_secret),
          ...(row.description.trim() ? { description: row.description.trim() } : {}),
        };
        if (row.value !== '') entry.value = row.value;
        variables.push(entry);
      }

      submitBtn.disabled = true;
      try {
        const created = await api(`/api/repositories/${repoId}/secrets`, 'POST', {
          name: envName,
          description: descInput.value.trim(),
          allow_untrusted_pr: Boolean(untrustedBox.input?.checked),
          variables,
        });
        if (!isLive()) return;
        createOpen = false;
        const createdEnv = created?.environment;
        setStatus(createdEnv?.pending_count
          ? `已创建环境 ${createdEnv.name}（含 ${createdEnv.pending_count} 项待填写变量）。`
          : `已创建环境 ${createdEnv?.name || envName}。`);
        await fetchSecrets({ silent: true });
      } catch (err) {
        if (!isLive()) return;
        errBox.textContent = secretErrorMessage(err);
      } finally {
        if (isLive()) submitBtn.disabled = false;
      }
    });

    box.append(form);
    queueMicrotask(() => { if (nameInput.isConnected !== false) nameInput.focus?.(); });
    return box;
  }

  function renderEditEnvironmentForm(env) {
    const box = element('div', '', 'secret-inline-editor');
    box.append(element('h4', `编辑环境「${env.name}」`));
    const form = element('form', '', 'project-form');
    form.noValidate = true;

    const nameInput = input('edit_env_name', env.name, { placeholder: '环境名称' });
    const descInput = input('edit_env_description', env.description || '', { placeholder: '环境说明（可选）' });
    const untrustedBox = secretCheckbox('edit_allow_untrusted_pr', env.allow_untrusted_pr === true, '允许不可信 PR（外部 PR 或未合入分支）读取此环境');
    const untrustedHint = note('开启后，运行在外部 PR 或未合入分支上的任务也可以读取此环境中的变量。');

    const errBox = element('p', '', 'view-error');
    errBox.setAttribute('role', 'alert');

    const saveBtn = element('button', '保存环境设置', 'btn-primary');
    saveBtn.type = 'submit';
    const cancelBtn = button('取消', () => {
      activePanel = null;
      render();
    }, 'quiet');

    const actions = element('div', '', 'actions secret-form-actions');
    actions.append(saveBtn, cancelBtn);
    form.append(field('环境名称', nameInput), field('环境说明（可选）', descInput), untrustedBox.wrap, untrustedHint, errBox, actions);

    form.addEventListener('submit', async e => {
      e.preventDefault();
      errBox.textContent = '';
      const nextName = nameInput.value.trim();
      if (!nextName) {
        errBox.textContent = '请填写环境名称。';
        nameInput.focus();
        return;
      }
      saveBtn.disabled = true;
      try {
        await api(`/api/repositories/${repoId}/secrets/${env.id}`, 'PUT', {
          expected_version: env.version,
          name: nextName,
          description: descInput.value.trim(),
          allow_untrusted_pr: Boolean(untrustedBox.input?.checked),
        });
        if (!isLive()) return;
        activePanel = null;
        setStatus(`已更新环境 ${nextName}。`);
        await fetchSecrets({ silent: true });
      } catch (err) {
        if (!isLive()) return;
        errBox.textContent = secretErrorMessage(err);
        if (err?.code === 'project_secret_version_conflict') await fetchSecrets({ silent: true });
      } finally {
        if (isLive()) saveBtn.disabled = false;
      }
    });

    box.append(form);
    queueMicrotask(() => { if (nameInput.isConnected !== false) nameInput.focus?.(); });
    return box;
  }

  function renderVariableForm(env, existingVar, { focusValue = false } = {}) {
    const isEdit = Boolean(existingVar);
    const box = element('div', '', 'secret-inline-editor');
    const title = !isEdit
      ? `向环境「${env.name}」添加变量`
      : !existingVar.has_value
        ? `填写待填变量「${existingVar.name}」`
        : existingVar.is_secret
          ? `编辑或轮换密钥「${existingVar.name}」`
          : `编辑变量「${existingVar.name}」`;
    box.append(element('h4', title));

    const form = element('form', '', 'project-form');
    form.noValidate = true;

    const nameInput = input('var_name', isEdit ? existingVar.name : '', { placeholder: '例如 API_KEY、DEPLOY_URL' });

    let currentIsSecret = isEdit ? existingVar.is_secret === true : true;
    const kindSelect = segmentedField('类型', [['secret', '密钥', '加密保存，永不回显。'], ['plain', '普通变量', '明文展示。']],
      { name: 'var_kind', value: currentIsSecret ? 'secret' : 'plain' });

    const wasFilledSecret = isEdit && existingVar.is_secret === true && existingVar.has_value === true;
    const valGroup = secretValueInputGroup({
      name: 'var_value',
      isSecret: currentIsSecret,
      initialValue: isEdit && !existingVar.is_secret && existingVar.has_value ? String(existingVar.value ?? '') : '',
      placeholder: wasFilledSecret
        ? '已加密保存：留空保持不变，输入新值即轮换'
        : currentIsSecret
          ? '输入密钥值（留空则保存为待填写）'
          : '输入变量值（留空则保存为待填写）',
    });

    const clearBox = secretCheckbox('clear_value', false, '清空当前值，改为“待填写”状态');
    if (!isEdit || !existingVar.has_value) clearBox.wrap.hidden = true;

    const transitionNotice = element('p', '', 'secret-transition-notice');
    transitionNotice.hidden = true;

    const syncTransitionUi = () => {
      const secretToPlain = wasFilledSecret && !currentIsSecret;
      valGroup.setSecretMode(currentIsSecret);
      valGroup.input.disabled = Boolean(clearBox.input?.checked);
      if (secretToPlain) {
        transitionNotice.textContent = '由密钥转为普通变量时，必须输入新的明文值或勾选“清空当前值，改为待填写”，系统不会回显旧密文。';
        transitionNotice.hidden = false;
        valGroup.input.placeholder = '请输入新的明文值（或勾选下方清空）';
      } else if (wasFilledSecret && currentIsSecret) {
        transitionNotice.textContent = '当前密文已加密保存且永不回显；留空将保持原密文不变，输入新值即可轮换密钥。';
        transitionNotice.hidden = false;
        valGroup.input.placeholder = '留空保持原密文，输入新值即轮换';
      } else {
        transitionNotice.textContent = '';
        transitionNotice.hidden = true;
        valGroup.input.placeholder = currentIsSecret ? '输入密钥值（留空则保存为待填写）' : '输入变量值（留空则保存为待填写）';
      }
    };
    kindSelect.addEventListener('change', () => {
      currentIsSecret = kindSelect.value === 'secret';
      syncTransitionUi();
    });
    clearBox.input?.addEventListener('change', syncTransitionUi);
    syncTransitionUi();

    const descInput = input('var_description', isEdit ? (existingVar.description || '') : '', { placeholder: '可选：说明用途或获取方式' });

    const errBox = element('p', '', 'view-error');
    errBox.setAttribute('role', 'alert');

    const saveBtn = element('button', !isEdit ? '添加变量' : !existingVar.has_value ? '保存填写的值' : '保存修改', 'btn-primary');
    saveBtn.type = 'submit';
    const cancelBtn = button('取消', () => {
      activePanel = null;
      render();
    }, 'quiet');

    const actions = element('div', '', 'actions secret-form-actions');
    actions.append(saveBtn, cancelBtn);

    form.append(
      field('变量名', nameInput),
      kindSelect,
      field('变量值', valGroup.wrap),
      transitionNotice,
      clearBox.wrap,
      field('说明（可选）', descInput),
      errBox,
      actions,
    );

    form.addEventListener('submit', async e => {
      e.preventDefault();
      errBox.textContent = '';
      const varName = nameInput.value.trim();
      if (!varName) {
        errBox.textContent = '请填写变量名。';
        nameInput.focus();
        return;
      }
      const nextIsSecret = kindSelect.value === 'secret';
      const clearing = !clearBox.wrap.hidden && Boolean(clearBox.input?.checked);
      const typedValue = valGroup.input.value;

      if (wasFilledSecret && !nextIsSecret && !clearing && typedValue === '') {
        errBox.textContent = secretErrorHints.secret_to_plain_requires_value;
        valGroup.input.focus();
        return;
      }

      saveBtn.disabled = true;
      try {
        if (!isEdit) {
          const payload = {
            expected_version: env.version,
            name: varName,
            description: descInput.value.trim(),
            is_secret: nextIsSecret,
            ...(typedValue !== '' ? { value: typedValue } : {}),
          };
          await api(`/api/repositories/${repoId}/secrets/${env.id}/variables`, 'POST', payload);
          if (!isLive()) return;
          activePanel = null;
          setStatus(typedValue === '' ? `已添加待填写变量 ${varName}。` : `已添加变量 ${varName}。`);
        } else {
          const payload = {
            expected_version: env.version,
            name: varName,
            description: descInput.value.trim(),
            is_secret: nextIsSecret,
          };
          if (clearing) {
            payload.clear_value = true;
          } else if (wasFilledSecret && nextIsSecret) {
            if (typedValue !== '') payload.value = typedValue;
          } else if (typedValue !== '') {
            payload.value = typedValue;
          } else if (!existingVar.has_value) {
            // Leave pending when unchanged.
          } else if (!existingVar.is_secret && !nextIsSecret) {
            payload.value = '';
          }
          await api(`/api/repositories/${repoId}/secrets/${env.id}/variables/${existingVar.id}`, 'PUT', payload);
          if (!isLive()) return;
          activePanel = null;
          setStatus(wasFilledSecret && nextIsSecret && typedValue !== ''
            ? `已轮换密钥 ${varName}。`
            : !existingVar.has_value && typedValue !== ''
              ? `已补填变量 ${varName} 的值。`
              : `已更新变量 ${varName}。`);
        }
        valGroup.input.value = '';
        await fetchSecrets({ silent: true });
      } catch (err) {
        if (!isLive()) return;
        errBox.textContent = secretErrorMessage(err);
        if (err?.code === 'project_secret_version_conflict') await fetchSecrets({ silent: true });
      } finally {
        if (isLive()) saveBtn.disabled = false;
      }
    });

    box.append(form);
    queueMicrotask(() => {
      const target = focusValue ? valGroup.input : nameInput;
      if (target.isConnected !== false) target.focus?.();
    });
    return box;
  }

  function renderEnvironmentCard(env) {
    const sec = element('section', '', 'side-card secret-env-card');
    sec.dataset.envId = env.id;
    sec.dataset.envName = env.name;

    const header = element('div', '', 'secret-env-head');
    const titleGroup = element('div', '', 'secret-env-title');
    titleGroup.append(element('h3', env.name));
    titleGroup.append(badge(`${env.variable_count} 个变量`, ''));
    if (env.secret_count > 0) titleGroup.append(badge(`${env.secret_count} 个密钥`, 'info'));
    if (env.pending_count > 0) titleGroup.append(badge(`待填写 ${env.pending_count} 项`, 'warning'));
    if (env.allow_untrusted_pr) titleGroup.append(badge('允许不可信 PR', 'warning'));

    const envActions = element('div', '', 'actions secret-env-actions');
    const addVarBtn = secretLabeledButton('添加变量', env.name, () => {
      createOpen = false;
      activePanel = activePanel?.envId === env.id && activePanel.mode === 'add-var'
        ? null
        : { envId: env.id, mode: 'add-var' };
      render();
    }, 'quiet');
    const editEnvBtn = secretLabeledButton('编辑环境', env.name, () => {
      createOpen = false;
      activePanel = activePanel?.envId === env.id && activePanel.mode === 'edit-env'
        ? null
        : { envId: env.id, mode: 'edit-env' };
      render();
    }, 'quiet');
    const deleteEnvBtn = secretLabeledButton('删除环境', env.name, () => {
      void askConfirm({
        title: `删除环境「${env.name}」`,
        body: [
          `确定删除环境「${env.name}」及其全部 ${env.variable_count} 个变量吗？`,
          '删除后，项目电脑和管理助手将立即失去该环境的访问权限，且无法恢复。',
        ],
        action: '确认删除',
        danger: true,
        run: async () => {
          await api(`/api/repositories/${repoId}/secrets/${env.id}`, 'DELETE', { expected_version: env.version });
          if (!isLive()) return;
          if (activePanel?.envId === env.id) activePanel = null;
          setStatus(`已删除环境 ${env.name}。`);
          await fetchSecrets({ silent: true });
        },
      });
    }, 'quiet destructive');

    envActions.append(addVarBtn, editEnvBtn, deleteEnvBtn);
    header.append(titleGroup, envActions);
    sec.append(header);

    if (env.description) {
      sec.append(element('p', env.description, 'muted secret-env-desc'));
    }

    if (activePanel?.envId === env.id && activePanel.mode === 'edit-env') {
      sec.append(renderEditEnvironmentForm(env));
    }
    if (activePanel?.envId === env.id && activePanel.mode === 'add-var') {
      sec.append(renderVariableForm(env, null));
    }

    if (!env.variables.length) {
      sec.append(element('p', '该环境尚未添加变量。可点击上方「添加变量」，或由项目电脑/管理助手通过 bot-secret add 创建待填写项。', 'muted'));
    } else {
      const tableWrap = element('div', '', 'secret-table-wrap');
      const { table, body: tbody } = projectTable(['变量名', '类型', '值 / 状态', '操作'], `环境 ${env.name} 的变量`);
      table.classList.add('secret-var-table');

      // Show pending variables first so humans immediately spot items awaiting fill-in.
      const sortedVars = [...env.variables].sort((a, b) => {
        if (a.has_value !== b.has_value) return a.has_value ? 1 : -1;
        return a.name.localeCompare(b.name);
      });

      for (const v of sortedVars) {
        const tr = document.createElement('tr');
        tr.dataset.varId = v.id;
        tr.dataset.varName = v.name;
        if (!v.has_value) tr.classList.add('secret-var-pending');

        const nameCell = element('div', '', 'secret-var-name-cell');
        nameCell.append(element('code', v.name, 'secret-var-code'));
        if (v.description) nameCell.append(element('p', v.description, 'muted secret-var-desc'));
        tableCell(tr, '变量名', nameCell);

        tableCell(tr, '类型', badge(v.is_secret ? '密钥' : '普通', v.is_secret ? 'info' : ''));

        const valCell = element('div', '', 'secret-var-value-cell');
        if (!v.has_value) {
          valCell.append(badge('待填写', 'warning'));
        } else if (v.is_secret) {
          valCell.append(element('span', '••••••••', 'secret-masked-dots'), badge('已加密保存', 'success'));
        } else {
          valCell.append(element('code', String(v.value ?? ''), 'secret-plain-value'));
        }
        tableCell(tr, '值 / 状态', valCell);

        const rowActions = element('div', '', 'actions secret-var-actions');
        if (!v.has_value) {
          rowActions.append(secretLabeledButton('填写值', v.name, () => {
            createOpen = false;
            activePanel = { envId: env.id, mode: 'edit-var', varId: v.id, focusValue: true };
            render();
          }, 'btn-secondary'));
        } else if (v.is_secret) {
          rowActions.append(secretLabeledButton('轮换密钥', v.name, () => {
            createOpen = false;
            activePanel = { envId: env.id, mode: 'edit-var', varId: v.id, focusValue: true };
            render();
          }, 'quiet'));
        }
        rowActions.append(secretLabeledButton('编辑', v.name, () => {
          createOpen = false;
          activePanel = { envId: env.id, mode: 'edit-var', varId: v.id, focusValue: false };
          render();
        }, 'quiet'));
        rowActions.append(secretLabeledButton('删除', v.name, () => {
          void askConfirm({
            title: `删除变量「${v.name}」`,
            body: [`确定从环境「${env.name}」中删除变量「${v.name}」吗？`],
            action: '确认删除',
            danger: true,
            run: async () => {
              await api(`/api/repositories/${repoId}/secrets/${env.id}/variables/${v.id}`, 'DELETE', { expected_version: env.version });
              if (!isLive()) return;
              if (activePanel?.envId === env.id && activePanel.varId === v.id) activePanel = null;
              setStatus(`已删除变量 ${v.name}。`);
              await fetchSecrets({ silent: true });
            },
          });
        }, 'quiet destructive'));
        tableCell(tr, '操作', rowActions);

        tbody.append(tr);
      }

      tableWrap.append(table);
      sec.append(tableWrap);

      if (activePanel?.envId === env.id && activePanel.mode === 'edit-var') {
        const targetVar = env.variables.find(v => v.id === activePanel.varId);
        if (targetVar) {
          sec.append(renderVariableForm(env, targetVar, { focusValue: activePanel.focusValue }));
        }
      }
    }

    return sec;
  }

  function render() {
    if (!isLive()) return;
    host.replaceChildren();

    const totalVars = environments.reduce((sum, env) => sum + (env.variable_count || 0), 0);
    const totalPending = environments.reduce((sum, env) => sum + (env.pending_count || 0), 0);
    const anyInlineFormOpen = createOpen || Boolean(activePanel);

    const intro = element('section', '', 'side-card secrets-header-card');
    const headRow = element('div', '', 'secrets-head-row');
    const headCopy = element('div', '', 'secrets-head-copy');
    headCopy.append(
      element('h2', '环境与密钥'),
      element('p', '按环境分组管理项目运行变量与加密密钥。密文值由控制面 AES-256-GCM 密封保存，永不回显到页面或接口，也不会落盘到容器，并自动纳入日志、轨迹与发布脱敏。', 'muted'),
    );

    const topActions = element('div', '', 'actions secrets-top-actions');
    const createBtn = button(createOpen ? '收起新建表单' : '新建环境', () => {
      activePanel = null;
      createOpen = !createOpen;
      render();
    }, anyInlineFormOpen ? 'btn-secondary' : 'btn-primary');
    const refreshBtn = button('刷新', () => { void fetchSecrets(); }, 'quiet');
    topActions.append(createBtn, refreshBtn);

    headRow.append(headCopy, topActions);
    intro.append(headRow);

    const summaryBar = element('div', '', 'secrets-summary-bar');
    summaryBar.append(
      badge(`共 ${environments.length} / ${limits.max_environments} 个环境`, ''),
      badge(`共 ${totalVars} 个变量`, ''),
    );
    if (totalPending > 0) {
      summaryBar.append(badge(`待填写 ${totalPending} 项`, 'warning'));
    }
    intro.append(summaryBar);

    if (totalPending > 0) {
      intro.append(element('p', `当前有 ${totalPending} 个变量尚未填写值，请点击下方对应条目的「填写值」直接补填。`, 'secret-pending-banner'));
    }

    const usageCode = element('pre', [
      '# 查看可用环境与变量元信息（不会输出密文值）',
      'bot-secret list',
      '',
      '# 推荐：将环境变量直接注入子进程内存执行命令',
      'bot-secret run <env> -- <command...>',
      'bot-secret run <env> --only API_KEY,BASE_URL -- ./deploy.sh',
      '',
      '# 内联读取单个变量值',
      'TOKEN="$(bot-secret get <env> API_KEY)" ./call-api.sh',
      '',
      '# 仅登记变量名（待填写），由管理员在控制台补填真实密钥',
      'bot-secret add <env> API_KEY --secret',
      '',
      '# 管理助手电脑跨多项目使用时可指定 --project <owner/repo>',
      'bot-secret list --project owner/repo',
    ].join('\n'), 'output secret-usage-code');
    intro.append(advancedHelp(
      '在项目电脑与管理助手中使用（bot-secret）',
      note('项目任务（可信检出）和本项目管理员的个人管理助手均可通过 bot-secret 在内存中读取或登记变量；飞书群聊助手不可访问。不可信 PR 默认拒绝读取（除非环境显式开启“允许不可信 PR”）且禁止新增。'),
      usageCode,
    ));

    renderStatus(intro);
    host.append(intro);

    if (createOpen) {
      host.append(renderCreateEnvironmentPanel());
    }

    if (loading) {
      host.append(consoleState('正在加载环境与密钥', '正在读取该项目的环境与变量列表。', { tone: 'loading' }));
      return;
    }

    if (loadError) {
      host.append(consoleState('读取环境与密钥失败', loadError, { tone: 'error', retry: () => { void fetchSecrets(); } }));
      return;
    }

    if (!environments.length) {
      if (!createOpen) {
        host.append(consoleState(
          '尚未配置环境与密钥',
          '点击上方「新建环境」创建分组变量（支持仅填名称留空待补填），或由项目电脑与管理助手登记待填变量。',
          { tone: 'empty' },
        ));
      }
      return;
    }

    const list = element('div', '', 'secret-env-list');
    for (const env of environments) {
      list.append(renderEnvironmentCard(env));
    }
    host.append(list);
  }

  render();
  Promise.resolve().then(() => {
    attached = true;
    if (isLive()) void fetchSecrets({ silent: true });
  });
  return [host];
}
