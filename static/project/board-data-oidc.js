// Project Board Data Storage ($BOARD_DATA_DIR) & GitHub Actions OIDC Upload Rules (#/projects/:id/members?tab=board).
// Allows human project administrators to configure zero-secret GitHub Actions OIDC upload rules,
// inspect/clean project board data files, and review recent OIDC ingest receipts.

const boardOidcEventLabels = {
  push: 'push',
  schedule: 'schedule',
  workflow_dispatch: 'workflow_dispatch',
  repository_dispatch: 'repository_dispatch',
  release: 'release',
  workflow_run: 'workflow_run',
  merge_group: 'merge_group',
};

const boardOidcErrorHints = {
  board_data_not_found: '该看板数据文件不存在或已被删除，请刷新列表。',
  board_data_limit_reached: '看板数据文件数已达上限（最多 2,000 个文件）。',
  board_data_file_too_large: '单个看板数据文件超过大小上限（默认 10 MiB）。',
  board_data_total_size_exceeded: '看板数据总大小超过 100 MiB 上限。',
  board_data_path_conflict: '数据路径与已有文件或目录冲突（含大小写不区分冲突）。',
  board_data_already_exists: '目标文件已存在且当前规则禁止覆写。',
  board_data_secret_blocked: '检测到数据文件包含疑似密钥、私钥或云存储预签名 URL，已拦截写入。',
  invalid_board_data_path: '数据路径无效：须为相对 POSIX 路径，不能包含隐藏目录、.. 或控制字符。',
  invalid_board_data_gzip: 'Gzip 数据文件损坏或解压体积超出安全扫描上限。',
  board_oidc_rule_not_found: '该 OIDC 上传规则不存在或已被删除，请刷新列表。',
  board_oidc_rule_limit_reached: '本项目的 OIDC 上传规则数量已达上限（最多 20 条）。',
  invalid_board_oidc_name: '规则名称无效：须为 1–80 个字符且不能包含控制字符。',
  invalid_board_oidc_workflow: 'Workflow 路径无效：请填写单个 .yml/.yaml 文件名或 .github/workflows/<name>.yml，不支持通配符。',
  invalid_board_oidc_refs: '允许的 Git Ref 无效：每行须以 refs/heads/ 或 refs/tags/ 开头（禁止 refs/pull/* 与全量通配符）。',
  invalid_board_oidc_events: '允许的事件无效：仅支持非 PR 事件（push/schedule/workflow_dispatch/repository_dispatch/release/workflow_run/merge_group）。',
  invalid_board_oidc_environment: 'GitHub Environment 名称无效：最长 120 字符且不能包含控制字符。',
  invalid_board_oidc_trigger_extensions: '触发的静态标签 Slug 无效。',
  invalid_board_oidc_max_file_bytes: '单文件大小上限须在 1 KiB 至 10 MiB 之间。',
  board_ingest_audience_not_configured: '尚未配置控制台公网地址，暂无法计算 OIDC Audience；请先由超级管理员配置公网地址。',
  board_task_data_rule_not_found: '该 AI 任务看板数据写入规则不存在或已被删除，请刷新列表。',
  board_task_data_rule_limit_reached: '本项目的 AI 任务看板数据写入规则数量已达上限（最多 20 条）。',
  invalid_board_task_data_name: '规则名称无效：须为 1–80 个字符且不能包含控制字符。',
  invalid_board_task_data_prefix: '目录前缀必填：须为非空相对 POSIX 目录前缀（例如 gaia-analysis），禁止写入根目录。',
  invalid_board_task_data_extensions: '允许的扩展名无效：仅支持安全纯数据扩展名（.json/.md/.txt/.csv/.tsv/.yaml/.yml/.jsonl/.ndjson）。',
  invalid_board_task_data_trigger_extensions: '触发的静态标签 Slug 无效。',
  invalid_board_task_data_max_file_bytes: '单文件大小上限须在 1 KiB 至 10 MiB 之间。',
};

function boardOidcErrorMessage(err) {
  const code = err?.code || '';
  if (Object.hasOwn(boardOidcErrorHints, code)) return boardOidcErrorHints[code];
  return boardExtensionErrorMessage(err);
}

function buildGithubActionsOidcSnippet(audience, singleEndpoint, rule) {
  const aud = audience || 'https://<your-launchpad-host>/api/board-ingest/v1';
  const base = singleEndpoint
    ? singleEndpoint.replace(/\/<path>$/, '')
    : 'https://<your-launchpad-host>/api/board-ingest/v1/files';
  const prefix = rule && rule.path_prefix ? `${rule.path_prefix}/` : 'metrics/';
  return [
    'permissions:',
    '  contents: read',
    '  id-token: write',
    '',
    'steps:',
    '  - name: Upload data to Launchpad Board Storage (OIDC)',
    '    run: |',
    `      OIDC_TOKEN=$(curl -fsSL \\`,
    `        -H "Authorization: bearer \${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \\`,
    `        "\${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${aud}" \\`,
    `        | jq -r '.value')`,
    '',
    '      curl -fsSL -X PUT \\',
    '        -H "Authorization: Bearer ${OIDC_TOKEN}" \\',
    '        -H "Content-Type: application/json" \\',
    '        --data-binary @report.json \\',
    `        "${base}/${prefix}run-\${GITHUB_RUN_ID}.json"`,
  ].join('\n');
}

function projectBoardDataOidcSection(ctx) {
  const { repoId, live } = ctx;
  const root = element('div', '', 'board-ext-container');
  root.setAttribute('data-testid', 'board-data-oidc-card');

  let oidcView = null;
  let taskDataView = null;
  let taskDataWrites = [];
  let dataView = null;
  let uploads = [];
  let editingRule = null; // null | draft object
  let editingTaskRule = null; // null | draft object
  let viewingFile = null; // null | { path, content, encoding, bytes }
  let flashText = '';
  let loadError = '';
  let loadSeq = 0;

  const loadAll = async (flash = '') => {
    const seq = ++loadSeq;
    flashText = flash;
    loadError = '';
    try {
      const [rulesRes, dataRes, uploadsRes, taskRulesRes, taskWritesRes] = await Promise.all([
        api(`/api/repositories/${encodeURIComponent(repoId)}/board/oidc-rules`),
        api(`/api/repositories/${encodeURIComponent(repoId)}/board/data?limit=100`),
        api(`/api/repositories/${encodeURIComponent(repoId)}/board/oidc-uploads?limit=20`),
        api(`/api/repositories/${encodeURIComponent(repoId)}/board/task-data-rules`).catch(() => ({ rules: [] })),
        api(`/api/repositories/${encodeURIComponent(repoId)}/board/task-data-writes?limit=20`).catch(() => ({ writes: [] })),
      ]);
      if (!live() || seq !== loadSeq) return;
      oidcView = rulesRes || {};
      taskDataView = taskRulesRes || { rules: [] };
      taskDataWrites = Array.isArray(taskWritesRes?.writes) ? taskWritesRes.writes : [];
      dataView = dataRes || { files: [], total_files: 0, total_bytes: 0 };
      uploads = Array.isArray(uploadsRes?.uploads) ? uploadsRes.uploads : [];
      render();
    } catch (err) {
      if (!live() || seq !== loadSeq) return;
      loadError = boardOidcErrorMessage(err);
      render();
    }
  };

  const openRuleEditor = (existing = null) => {
    flashText = '';
    const defaultEvents = Array.isArray(oidcView?.default_events)
      ? oidcView.default_events
      : ['push', 'schedule', 'workflow_dispatch', 'release'];
    editingRule = existing
      ? {
          id: existing.id,
          name: existing.name || '',
          enabled: existing.enabled !== false,
          workflow: existing.workflow || '',
          refsText: (existing.refs || ['refs/heads/main']).join('\n'),
          events: new Set(existing.events || defaultEvents),
          environment: existing.environment || '',
          path_prefix: existing.path_prefix || '',
          allow_overwrite: existing.allow_overwrite !== false,
          triggerExtensionsText: (existing.trigger_extensions || []).join(', '),
        }
      : {
          id: null,
          name: '',
          enabled: true,
          workflow: '.github/workflows/',
          refsText: 'refs/heads/main',
          events: new Set(defaultEvents),
          environment: '',
          path_prefix: '',
          allow_overwrite: true,
          triggerExtensionsText: '',
        };
    render();
  };

  const inspectDataFile = async (filePath) => {
    const seq = ++loadSeq;
    try {
      const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/data?path=${encodeURIComponent(filePath)}`);
      if (!live() || seq !== loadSeq) return;
      viewingFile = res?.file || null;
      render();
    } catch (err) {
      if (!live() || seq !== loadSeq) return;
      loadError = boardOidcErrorMessage(err);
      render();
    }
  };

  const render = () => {
    const box = card('看板数据存储与 GitHub Actions OIDC 上传', 'h2');
    const headRow = element('div', '', 'board-ext-head-bar');
    headRow.append(
      note('独立的项目看板数据目录（$BOARD_DATA_DIR，在构建自定义静态标签时以只读非可执行方式注入）。配置 OIDC 规则后，GitHub Actions 无需长期密钥即可直接向此目录写入测试/基准数据，并可选自动触发静态标签重建。'),
    );
    const headActions = element('div', '', 'board-ext-actions');
    const addRuleBtn = button('新建 OIDC 规则', () => openRuleEditor(null), 'btn-secondary');
    addRuleBtn.setAttribute('data-testid', 'board-oidc-rule-create-btn');
    const refreshBtn = button('刷新', () => void loadAll(), 'quiet');
    headActions.append(addRuleBtn, refreshBtn);
    headRow.append(headActions);
    box.append(headRow);

    if (flashText) {
      const p = element('p', flashText, 'view-success flash');
      p.setAttribute('role', 'status');
      box.append(p);
    }
    if (loadError) {
      box.append(consoleState('读取看板数据与 OIDC 配置失败', loadError, { tone: 'error', retry: () => void loadAll(), retryLabel: '重试' }));
      root.replaceChildren(box);
      return;
    }

    const actionErr = element('p', '', 'view-error');
    actionErr.setAttribute('role', 'alert');
    box.append(actionErr);

    const rules = Array.isArray(oidcView?.rules) ? oidcView.rules : [];
    const audience = oidcView?.audience || null;
    const singleEndpoint = oidcView?.single_file_endpoint || null;
    const batchEndpoint = oidcView?.batch_upload_endpoint || null;
    const allowedEvents = Array.isArray(oidcView?.allowed_events)
      ? oidcView.allowed_events
      : Object.keys(boardOidcEventLabels);

    // 1. Endpoint & GitHub Actions snippet overview
    const infoList = element('div', '', 'project-board-subsection');
    if (audience) {
      infoList.append(
        note(`OIDC Audience：${audience}`),
        note(`单文件上传：PUT ${singleEndpoint || '/api/board-ingest/v1/files/<path>'} · 批量上传：POST ${batchEndpoint || '/api/board-ingest/v1/uploads'}`),
      );
      const snippetDetails = document.createElement('details');
      snippetDetails.className = 'board-ext-preview-details';
      snippetDetails.append(
        element('summary', '查看 GitHub Actions OIDC 上传示例（YAML）'),
        element('pre', buildGithubActionsOidcSnippet(audience, singleEndpoint, rules[0] || null), 'board-ext-log'),
      );
      infoList.append(snippetDetails);
    } else {
      infoList.append(note('当前尚未配置控制台公网地址，请先由超级管理员配置公网地址后再使用 GitHub Actions OIDC 上传接口。'));
    }
    box.append(infoList);

    // 2. OIDC Rule editor (when active)
    if (editingRule) {
      const editorPanel = element('section', '', 'board-script-editor');
      editorPanel.setAttribute('data-testid', 'board-oidc-rule-editor');
      editorPanel.append(element('h3', editingRule.id ? `编辑 OIDC 上传规则：${editingRule.name}` : '新建 GitHub Actions OIDC 上传规则'));

      const form = element('form', '', 'project-form');
      form.noValidate = true;

      const nameInp = input('oidc_rule_name', editingRule.name, { maxLength: 80, placeholder: '例如 Nightly E2E / Bench 数据上传', required: true });
      nameInp.addEventListener('input', () => { editingRule.name = nameInp.value; });

      const wfInp = input('oidc_rule_workflow', editingRule.workflow, { maxLength: 180, placeholder: '.github/workflows/bench.yml', required: true });
      wfInp.addEventListener('input', () => { editingRule.workflow = wfInp.value; });

      const refsArea = textarea('oidc_rule_refs', editingRule.refsText, {
        rows: 3,
        spellcheck: false,
        placeholder: '每行一个 Git Ref，例如：\nrefs/heads/main\nrefs/heads/release/*',
      });
      refsArea.addEventListener('input', () => { editingRule.refsText = refsArea.value; });

      const envInp = input('oidc_rule_env', editingRule.environment, { maxLength: 120, placeholder: '留空不限制；例如 board-publish' });
      envInp.addEventListener('input', () => { editingRule.environment = envInp.value; });

      const prefixInp = input('oidc_rule_prefix', editingRule.path_prefix, { maxLength: 240, placeholder: '例如 bench 或 e2e（留空允许写入整个 $BOARD_DATA_DIR）' });
      prefixInp.addEventListener('input', () => { editingRule.path_prefix = prefixInp.value; });

      const triggerInp = input('oidc_rule_triggers', editingRule.triggerExtensionsText, {
        maxLength: 400,
        placeholder: '上传后自动触发重建的静态标签 Slug，逗号分隔，例如 bench, e2e',
      });
      triggerInp.addEventListener('input', () => { editingRule.triggerExtensionsText = triggerInp.value; });

      const eventsBox = element('div', '', 'board-ext-actions');
      for (const evName of allowedEvents) {
        const wrap = checkbox(`oidc_ev_${evName}`, editingRule.events.has(evName), boardOidcEventLabels[evName] || evName);
        wrap.querySelector('input').addEventListener('change', (ev) => {
          if (ev.target.checked) editingRule.events.add(evName);
          else editingRule.events.delete(evName);
        });
        eventsBox.append(wrap);
      }

      const enabledWrap = checkbox('oidc_rule_enabled', editingRule.enabled, '启用该 OIDC 上传规则');
      enabledWrap.querySelector('input').addEventListener('change', (ev) => { editingRule.enabled = ev.target.checked; });

      const overwriteWrap = checkbox('oidc_rule_overwrite', editingRule.allow_overwrite, '允许覆盖已有同名数据文件（关闭则为仅追加归档模式）');
      overwriteWrap.querySelector('input').addEventListener('change', (ev) => { editingRule.allow_overwrite = ev.target.checked; });

      const editErr = element('p', '', 'view-error');
      editErr.setAttribute('role', 'alert');
      const editStatus = element('p', '', 'muted');
      editStatus.setAttribute('role', 'status');

      const saveBtn = element('button', '保存规则', 'btn-primary');
      saveBtn.type = 'submit';
      saveBtn.setAttribute('data-testid', 'board-oidc-rule-save-btn');
      const cancelBtn = button('取消', () => {
        editingRule = null;
        render();
      }, 'quiet');
      const actionsRow = element('div', '', 'actions form-actions');
      actionsRow.append(saveBtn, cancelBtn);

      form.append(
        field('规则名称', nameInp),
        field('允许的 Workflow 文件（仅精确匹配）', wfInp),
        field('允许的分支 / 标签 Ref（每行一条，须为 refs/heads/* 或 refs/tags/*）', refsArea),
        field('允许的触发事件（禁止 PR 事件）', eventsBox),
        field('限定 GitHub Environment（可选）', envInp),
        field('允许写入的目录前缀（$BOARD_DATA_DIR/<prefix>/）', prefixInp),
        field('上传后自动触发重建的自定义静态标签（可选）', triggerInp),
        enabledWrap,
        overwriteWrap,
        editStatus,
        editErr,
        actionsRow,
      );

      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (saveBtn.disabled || !live()) return;
        editErr.textContent = '';
        editStatus.textContent = '';
        const refs = String(editingRule.refsText || '')
          .split(/[\n,]+/)
          .map(s => s.trim())
          .filter(Boolean);
        const events = [...editingRule.events];
        const triggerExtensions = String(editingRule.triggerExtensionsText || '')
          .split(/[\n,，\s]+/)
          .map(s => s.trim().toLowerCase())
          .filter(Boolean);
        if (!String(editingRule.name || '').trim()) {
          editErr.textContent = boardOidcErrorHints.invalid_board_oidc_name;
          nameInp.focus();
          return;
        }
        if (!refs.length) {
          editErr.textContent = boardOidcErrorHints.invalid_board_oidc_refs;
          refsArea.focus();
          return;
        }
        if (!events.length) {
          editErr.textContent = boardOidcErrorHints.invalid_board_oidc_events;
          return;
        }
        const payload = {
          name: editingRule.name.trim(),
          enabled: Boolean(editingRule.enabled),
          workflow: editingRule.workflow.trim(),
          refs,
          events,
          environment: editingRule.environment.trim() || null,
          path_prefix: editingRule.path_prefix.trim(),
          allow_overwrite: Boolean(editingRule.allow_overwrite),
          trigger_extensions: triggerExtensions,
        };
        saveBtn.disabled = true;
        editStatus.textContent = '正在保存 OIDC 上传规则…';
        try {
          if (editingRule.id) {
            await api(`/api/repositories/${encodeURIComponent(repoId)}/board/oidc-rules/${encodeURIComponent(editingRule.id)}`, 'PUT', payload);
          } else {
            await api(`/api/repositories/${encodeURIComponent(repoId)}/board/oidc-rules`, 'POST', payload);
          }
          if (!live()) return;
          const savedName = payload.name;
          editingRule = null;
          await loadAll(`已保存 OIDC 上传规则「${savedName}」。`);
        } catch (err) {
          if (!live()) return;
          editStatus.textContent = '';
          editErr.textContent = boardOidcErrorMessage(err);
          saveBtn.disabled = false;
        }
      });

      editorPanel.append(form);
      box.append(editorPanel);
    }

    // 3. OIDC Rules list
    const rulesSec = element('div', '', 'project-board-subsection');
    rulesSec.append(element('h3', `OIDC 上传规则（${rules.length} / ${oidcView?.limits?.max_rules_per_repo || 20}）`));
    if (!rules.length) {
      rulesSec.append(consoleState(
        '尚未配置 OIDC 上传规则',
        '默认拒绝所有 GitHub Actions OIDC 写入请求。点击右上角「新建 OIDC 规则」后，指定的工作流即可免密上传数据到 $BOARD_DATA_DIR。',
        { tone: 'neutral' },
      ));
    } else {
      const list = element('div', '', 'board-script-list');
      for (const rule of rules) {
        const row = element('div', '', 'board-script-row');
        row.dataset.oidcRuleId = rule.id;

        const info = element('div', '', 'board-script-info');
        const titleRow = element('div', '', 'board-ext-item-title');
        titleRow.append(
          element('strong', rule.name),
          element('span', rule.enabled ? '已启用' : '已停用', `status ${rule.enabled ? 'status-success' : 'status-neutral'}`),
          element('code', rule.workflow, 'board-script-path'),
        );
        const metaParts = [
          `Ref: ${(rule.refs || []).join(', ')}`,
          `事件: ${(rule.events || []).join(', ')}`,
          `目录: ${rule.path_prefix ? `${rule.path_prefix}/` : '根目录'}`,
          rule.allow_overwrite ? '允许覆写' : '仅追加',
        ];
        if (rule.environment) metaParts.push(`环境: ${rule.environment}`);
        if (rule.trigger_extensions?.length) metaParts.push(`自动重建: ${rule.trigger_extensions.join(', ')}`);
        if (rule.last_used_at) metaParts.push(`最近上传: ${timestamp(new Date(rule.last_used_at).toISOString())}`);
        info.append(titleRow, element('p', metaParts.join(' · '), 'muted'));

        const actions = element('div', '', 'board-ext-actions');
        actions.append(button('编辑', () => openRuleEditor(rule), 'quiet'));
        const delBtn = button('删除', async () => {
          if (!await askConfirm({
            title: `删除 OIDC 规则「${rule.name}」？`,
            body: ['删除后对应的 GitHub Actions 工作流将立即失去上传权限（已上传的历史数据文件会保留）。'],
            action: '确认删除',
          })) return;
          delBtn.disabled = true;
          actionErr.textContent = '';
          try {
            await api(`/api/repositories/${encodeURIComponent(repoId)}/board/oidc-rules/${encodeURIComponent(rule.id)}`, 'DELETE', {});
            if (!live()) return;
            if (editingRule && editingRule.id === rule.id) editingRule = null;
            await loadAll(`已删除 OIDC 上传规则「${rule.name}」。`);
          } catch (err) {
            if (!live()) return;
            actionErr.textContent = boardOidcErrorMessage(err);
            delBtn.disabled = false;
          }
        }, 'quiet destructive');
        actions.append(delBtn);

        row.append(info, actions);
        list.append(row);
      }
      rulesSec.append(list);
    }
    box.append(rulesSec);

    // 4. Board Data files list ($BOARD_DATA_DIR)
    const dataFiles = Array.isArray(dataView?.files) ? dataView.files : [];
    const dataLimits = dataView?.limits || { max_files: 2000, max_file_bytes: 10 * 1024 * 1024, max_total_bytes: 100 * 1024 * 1024 };
    const dataSec = element('div', '', 'project-board-subsection');
    dataSec.append(
      element('h3', '看板数据文件（$BOARD_DATA_DIR）'),
      note(`配额使用：${dataView?.total_files ?? dataFiles.length} / ${dataLimits.max_files} 个文件 · ${boardExtensionFormatBytes(dataView?.total_bytes ?? 0)} / ${boardExtensionFormatBytes(dataLimits.max_total_bytes)}（单文件上限 ${boardExtensionFormatBytes(dataLimits.max_file_bytes)}）。`),
    );

    if (viewingFile) {
      const preview = element('section', '', 'board-script-editor');
      const bar = element('div', '', 'board-ext-head-bar');
      bar.append(
        element('strong', `文件预览：${viewingFile.path}（${boardExtensionFormatBytes(viewingFile.bytes)}）`),
        button('关闭预览', () => { viewingFile = null; render(); }, 'quiet'),
      );
      preview.append(bar);
      if (viewingFile.encoding === 'base64') {
        preview.append(note('该文件为二进制内容（base64），请通过 API 或自定义构建脚本读取。'));
      } else {
        const textBody = String(viewingFile.content || '');
        const clipped = textBody.length > 16000 ? `${textBody.slice(0, 16000)}\n...（预览已截断，完整内容请通过 API 读取）` : textBody;
        preview.append(element('pre', clipped, 'board-ext-log'));
      }
      dataSec.append(preview);
    }

    if (!dataFiles.length) {
      dataSec.append(note('当前尚无上传的看板数据文件。'));
    } else {
      const list = element('div', '', 'board-script-list');
      for (const file of dataFiles) {
        const row = element('div', '', 'board-script-row');
        row.dataset.dataPath = file.path;

        const info = element('div', '', 'board-script-info');
        const titleRow = element('div', '', 'board-ext-item-title');
        titleRow.append(
          element('code', file.path, 'board-script-path'),
          element('span', boardExtensionFormatBytes(file.bytes), 'muted'),
          element('span', file.updated_at ? timestamp(file.updated_at) : '', 'muted'),
        );
        info.append(titleRow);

        const actions = element('div', '', 'board-ext-actions');
        actions.append(button('查看', () => void inspectDataFile(file.path), 'quiet'));
        const delBtn = button('删除', async () => {
          if (!await askConfirm({
            title: `删除数据文件 ${file.path}？`,
            body: ['将从项目看板数据目录（$BOARD_DATA_DIR）永久删除该文件。'],
            action: '确认删除',
          })) return;
          delBtn.disabled = true;
          actionErr.textContent = '';
          try {
            await api(`/api/repositories/${encodeURIComponent(repoId)}/board/data`, 'DELETE', { path: file.path });
            if (!live()) return;
            if (viewingFile && viewingFile.path === file.path) viewingFile = null;
            await loadAll(`已删除数据文件 ${file.path}。`);
          } catch (err) {
            if (!live()) return;
            actionErr.textContent = boardOidcErrorMessage(err);
            delBtn.disabled = false;
          }
        }, 'quiet destructive');
        actions.append(delBtn);

        row.append(info, actions);
        list.append(row);
      }
      dataSec.append(list);
    }
    box.append(dataSec);

    // 5. Recent OIDC uploads log
    if (uploads.length) {
      const logSec = element('div', '', 'project-board-subsection');
      logSec.append(element('h3', `最近 OIDC 上传记录（近 ${uploads.length} 条）`));
      const list = element('div', '', 'board-script-list');
      for (const rec of uploads) {
        const row = element('div', '', 'board-script-row');
        const info = element('div', '', 'board-script-info');
        const titleRow = element('div', '', 'board-ext-item-title');
        titleRow.append(
          element('strong', rec.rule_name || rec.rule_id),
          element('span', `${rec.file_count} 文件 · ${boardExtensionFormatBytes(rec.total_bytes)}`, 'muted'),
          element('span', rec.created_at ? timestamp(rec.created_at) : '', 'muted'),
        );
        const pathSummary = (rec.paths || []).slice(0, 3).join(', ') + ((rec.paths || []).length > 3 ? ` 等 ${rec.paths.length} 个` : '');
        const detailParts = [
          `路径: ${pathSummary}`,
          `Ref: ${rec.git_ref}`,
          `事件: ${rec.event_name}`,
          rec.run_id ? `Run #${rec.run_id}` : '',
          rec.triggered_extensions?.length ? `已触发重建: ${rec.triggered_extensions.join(', ')}` : '',
        ].filter(Boolean);
        info.append(titleRow, element('p', detailParts.join(' · '), 'muted'));
        row.append(info);
        list.append(row);
      }
      logSec.append(list);
      box.append(logSec);
    }

    // 6. AI Task Board Data Write Rules (write_board_data)
    const taskRules = Array.isArray(taskDataView?.rules) ? taskDataView.rules : [];
    const taskRuleSec = element('div', '', 'project-board-subsection');
    taskRuleSec.setAttribute('data-testid', 'board-task-data-rules-section');
    const trHead = element('div', '', 'board-ext-header');
    trHead.append(
      element('h3', `AI 任务看板数据写入规则（${taskRules.length} 条）`),
      button('新建 AI 写入规则', () => {
        editingTaskRule = {
          id: null,
          name: '',
          enabled: true,
          path_prefix: 'analysis',
          allow_overwrite: true,
          allowed_extensions: '.json, .md',
          max_file_bytes: 2 * 1024 * 1024,
          trigger_extensions: '',
        };
        render();
      }, 'quiet'),
    );
    taskRuleSec.append(
      trHead,
      note('授权带 board_data 权限的项目 AI 任务经 write_board_data 写入指定非空目录前缀下的纯数据文件（强制执行 fail-closed 凭据/私钥/预签名 URL 扫描），写入后自动触发关联自定义页签重建；严禁触碰看板脚本或前端代码。'),
    );

    if (editingTaskRule) {
      const trForm = element('form', '', 'board-ext-form');
      const trErr = element('p', '', 'error');
      const trName = document.createElement('input');
      trName.value = editingTaskRule.name;
      trName.placeholder = '例如：GAIA 每日诊断摘要';
      trName.required = true;
      const trPrefix = document.createElement('input');
      trPrefix.value = editingTaskRule.path_prefix;
      trPrefix.placeholder = '例如：gaia-analysis（必填非空目录前缀）';
      trPrefix.required = true;
      const trExts = document.createElement('input');
      trExts.value = editingTaskRule.allowed_extensions;
      trExts.placeholder = '.json, .md（仅允许纯数据扩展名）';
      const trTrig = document.createElement('input');
      trTrig.value = editingTaskRule.trigger_extensions;
      trTrig.placeholder = '例如：bench（逗号分隔，写入后自动重建）';
      const trMaxBytes = document.createElement('input');
      trMaxBytes.type = 'number';
      trMaxBytes.min = '1024';
      trMaxBytes.value = String(editingTaskRule.max_file_bytes);
      const trOverwrite = document.createElement('input');
      trOverwrite.type = 'checkbox';
      trOverwrite.checked = editingTaskRule.allow_overwrite;
      const trEnabled = document.createElement('input');
      trEnabled.type = 'checkbox';
      trEnabled.checked = editingTaskRule.enabled;

      const wrapTr = (lbl, ctrl) => { const l = document.createElement('label'); l.append(element('span', lbl), ctrl); return l; };
      const saveTrBtn = button(editingTaskRule.id ? '保存规则' : '创建规则', null);
      saveTrBtn.type = 'submit';
      const cancelTrBtn = button('取消', () => { editingTaskRule = null; render(); }, 'quiet');
      cancelTrBtn.type = 'button';

      trForm.onsubmit = async e => {
        e.preventDefault();
        trErr.textContent = '';
        saveTrBtn.disabled = true;
        try {
          const payload = {
            name: trName.value.trim(),
            enabled: trEnabled.checked,
            path_prefix: trPrefix.value.trim(),
            allow_overwrite: trOverwrite.checked,
            allowed_extensions: trExts.value.split(/[\n,]+/).map(s => s.trim()).filter(Boolean),
            max_file_bytes: Number(trMaxBytes.value) || 2 * 1024 * 1024,
            trigger_extensions: trTrig.value.split(/[\n,]+/).map(s => s.trim()).filter(Boolean),
          };
          if (editingTaskRule.id) {
            await api(`/api/repositories/${encodeURIComponent(repoId)}/board/task-data-rules/${encodeURIComponent(editingTaskRule.id)}`, 'PUT', payload);
          } else {
            await api(`/api/repositories/${encodeURIComponent(repoId)}/board/task-data-rules`, 'POST', payload);
          }
          if (!live()) return;
          editingTaskRule = null;
          await loadAll('已保存 AI 任务看板数据写入规则。');
        } catch (err) {
          if (!live()) return;
          trErr.textContent = boardOidcErrorMessage(err);
          saveTrBtn.disabled = false;
        }
      };

      trForm.append(
        wrapTr('规则名称', trName),
        wrapTr('允许写入目录前缀（必填）', trPrefix),
        wrapTr('允许的数据扩展名（逗号分隔）', trExts),
        wrapTr('自动触发重建的页签 Slug（可选）', trTrig),
        wrapTr('单文件大小上限（字节）', trMaxBytes),
        wrapTr('允许覆盖已有文件', trOverwrite),
        wrapTr('启用规则', trEnabled),
        trErr,
        (() => { const a = element('div', '', 'actions'); a.append(saveTrBtn, cancelTrBtn); return a; })(),
      );
      taskRuleSec.append(trForm);
    }

    if (!taskRules.length && !editingTaskRule) {
      taskRuleSec.append(note('尚未配置 AI 任务看板数据写入规则。创建后可在「项目设置 → 自动化规则」中按规则 ID 绑定。'));
    } else if (taskRules.length) {
      const list = element('div', '', 'board-script-list');
      for (const rule of taskRules) {
        const row = element('div', '', 'board-script-row');
        row.dataset.taskDataRuleId = rule.id;
        const info = element('div', '', 'board-script-info');
        const titleRow = element('div', '', 'board-ext-item-title');
        titleRow.append(
          element('strong', rule.name),
          element('code', rule.id, 'board-script-path'),
          element('span', rule.enabled ? '已启用' : '已停用', 'badge'),
        );
        const metaParts = [
          `前缀: ${rule.path_prefix}/`,
          `扩展名: ${(rule.allowed_extensions || []).join(', ')}`,
          `覆写: ${rule.allow_overwrite ? '允许' : '禁止'}`,
          `上限: ${boardExtensionFormatBytes(rule.max_file_bytes)}`,
          rule.trigger_extensions?.length ? `联动页签: ${rule.trigger_extensions.join(', ')}` : '',
        ].filter(Boolean);
        info.append(titleRow, element('p', metaParts.join(' · '), 'muted'));
        const actions = element('div', '', 'board-ext-actions');
        actions.append(
          button('编辑', () => {
            editingTaskRule = {
              id: rule.id,
              name: rule.name,
              enabled: rule.enabled,
              path_prefix: rule.path_prefix,
              allow_overwrite: rule.allow_overwrite,
              allowed_extensions: (rule.allowed_extensions || []).join(', '),
              max_file_bytes: rule.max_file_bytes,
              trigger_extensions: (rule.trigger_extensions || []).join(', '),
            };
            render();
          }, 'quiet'),
          button('删除', async () => {
            if (!await askConfirm({
              title: `删除 AI 写入规则「${rule.name}」？`,
              body: ['删除后绑定该规则的任务将立即失去对应目录写入权限，已有数据文件保留。'],
              action: '确认删除',
            })) return;
            try {
              await api(`/api/repositories/${encodeURIComponent(repoId)}/board/task-data-rules/${encodeURIComponent(rule.id)}`, 'DELETE', {});
              if (!live()) return;
              await loadAll(`已删除规则「${rule.name}」。`);
            } catch (err) {
              if (!live()) return;
              actionErr.textContent = boardOidcErrorMessage(err);
            }
          }, 'quiet destructive'),
        );
        row.append(info, actions);
        list.append(row);
      }
      taskRuleSec.append(list);
    }

    if (taskDataWrites.length) {
      const wList = element('div', '', 'board-script-list');
      taskRuleSec.append(element('h4', `最近 AI 任务写入审计（近 ${taskDataWrites.length} 条）`));
      for (const rec of taskDataWrites) {
        const row = element('div', '', 'board-script-row');
        const info = element('div', '', 'board-script-info');
        const titleRow = element('div', '', 'board-ext-item-title');
        titleRow.append(
          element('strong', rec.rule_name || rec.rule_id),
          element('code', rec.path, 'board-script-path'),
          element('span', rec.status === 'written' ? '已写入' : `已拦截 (${rec.error_code || 'rejected'})`, 'badge'),
          element('span', rec.created_at ? timestamp(rec.created_at) : '', 'muted'),
        );
        const parts = [
          `任务: ${rec.task_id.slice(0, 8)}`,
          `大小: ${boardExtensionFormatBytes(rec.bytes)}`,
          rec.triggered_extensions?.length ? `已触发重建: ${rec.triggered_extensions.join(', ')}` : '',
        ].filter(Boolean);
        info.append(titleRow, element('p', parts.join(' · '), 'muted'));
        row.append(info);
        wList.append(row);
      }
      taskRuleSec.append(wList);
    }
    box.append(taskRuleSec);

    root.replaceChildren(box);
  };

  const loadingCard = card('看板数据存储与 GitHub Actions OIDC 上传', 'h2');
  loadingCard.append(consoleState('正在读取看板数据与 OIDC 配置', '正在加载项目看板数据存储与 OIDC 上传规则。', { tone: 'loading' }));
  root.append(loadingCard);
  void loadAll();
  return root;
}
