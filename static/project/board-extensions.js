// Project Board Scripts & Custom Static-Site Tabs manager (#/projects/:id/board).
// Manages the project-level independent board scripts directory ($BOARD_SCRIPTS_DIR)
// and custom static-site tabs hosted on the independent public-board origin.

const boardExtensionErrorHints = {
  // Independent board scripts directory errors
  board_script_not_found: '该看板脚本文件不存在或已被删除，请刷新列表。',
  board_script_limit_reached: '项目看板脚本数量已达上限（最多 200 个文件）。',
  board_script_file_too_large: '单个看板脚本文件超过 1 MiB 上限。',
  board_script_total_size_exceeded: '项目看板脚本总大小超过 16 MiB 上限。',
  board_script_path_conflict: '脚本路径与已有文件或目录冲突（含大小写不区分冲突）。',
  board_script_secret_blocked: '检测到脚本内容包含疑似密钥、私钥或云存储预签名 URL，已拦截保存；请改用项目密钥环境并通过 bot-secret 读取。',
  invalid_board_script_path: '脚本路径无效：须为相对 POSIX 路径，最长 240 字符，不能包含 .. 或控制字符。',
  invalid_board_script_content: '脚本内容无效。',
  invalid_board_script_encoding: '脚本编码仅支持 utf8 或 base64。',
  // Custom static-site tab errors
  board_extension_not_found: '该自定义静态标签不存在或已被删除，请刷新列表。',
  board_extension_exists: '当前项目已存在同名 Slug 的自定义静态标签，请更换标识符。',
  board_extension_limit_reached: '当前项目的自定义静态标签数量已达上限（最多 24 个）。',
  board_extension_revision_conflict: '该自定义静态标签已被其他人或管理助手更新（版本已变化），请刷新后重试。',
  board_extension_run_not_found: '指定的构建运行记录不存在。',
  board_extension_run_in_progress: '该静态标签当前已有正式发布任务正在执行，请稍后再试。',
  board_origin_required: '启用或发布自定义静态标签前，须先在「系统设置 → 公网与外部接入」配置并验证独立公开看板域名。',
  board_github_read_requires_github_app: '签发单仓只读 GitHub 令牌仅支持 GitHub App 接入的仓库。',
  board_extension_secret_in_source: '检测到构建命令包含疑似密钥、私钥或预签名 URL，已拦截保存；请改用项目密钥环境并通过 bot-secret 读取。',
  board_extension_output_limit_super_admin_only: '项目管理员的输出体积上限为 50 MiB；如需提高至 200 MiB 请联系超级管理员调整。',
  invalid_board_extension_slug: 'Slug 格式无效：仅允许小写字母、数字和连字符，须以字母或数字开头，最长 32 字符，且不能与内置页签（overview/issues/prs/ci）重名。',
  invalid_board_extension_title: '标签标题无效：须为 1–64 个字符，不能包含控制字符。',
  invalid_board_extension_command: '构建命令无效：须为 1–500 个字符，不能包含换行或控制字符。',
  invalid_board_extension_output_dir: '产物目录无效：须为默认分支仓库内的相对 POSIX 路径（如 dist），不能包含 .. 或以 / 开头。',
  invalid_board_extension_routing_mode: '路由模式无效：仅支持 static 或 spa。',
  invalid_board_extension_webhooks: 'Webhook 规则无效：单个静态标签最多配置 10 条规则。',
  invalid_board_extension_webhook_event: 'Webhook 事件仅支持 workflow_run、push 或 release。',
  invalid_board_extension_webhook_paths: 'Webhook 变更路径过滤无效：最多 20 条，每条最长 200 字符且不能包含控制字符。',
  invalid_board_extension_timeout: '超时时间需为 10–900 秒之间的整数。',
  invalid_board_extension_output_limit: '输出体积上限配置超出允许范围。',
  invalid_schedule_cron: 'Cron 表达式格式无效：请填写标准 5 段 Cron（如 0 2 * * *）。',
  invalid_schedule_timezone: '时区无效：请填写合法的 IANA 时区名称（如 Asia/Shanghai 或 UTC）。',
  forbidden_extension_path: '文件路径被安全策略拒绝：禁止包含 .env、*.pem、*.key、.git、.ssh 等敏感路径。',
  board_output_private_key_blocked: '构建产物命中私钥特征（PEM），已按 fail-closed 策略拒绝发布。',
  board_output_presigned_url_blocked: '构建产物包含云存储预签名 URL 参数，已按 fail-closed 策略拒绝发布。',
  board_output_secret_blocked: '构建产物命中已登记凭据或高置信度密钥格式，已按 fail-closed 策略拒绝发布。',
  board_output_unsupported_file_type: '构建产物包含不受支持的文件类型（禁止 .map、压缩包与未知二进制文件）。',
  board_output_index_missing: '静态站产物根目录缺少入口文件 index.html。',
  board_output_dir_invalid: '产物目录路径越界或指向非法符号链接，已拒绝收集。',
  board_output_dir_missing: '构建完成后未找到指定的产物目录，请检查构建命令或 output_dir 配置。',
  board_output_file_limit_exceeded: '构建产物文件总数超过 5,000 个上限。',
  board_output_size_limit_exceeded: '构建产物总大小超过当前配置的输出体积上限。',
  board_repo_checkout_failed: '检出仓库可信默认分支失败，请检查仓库访问权限与默认分支状态。',
  board_extension_timeout: '构建命令执行超时，已被强制终止。',
  board_service_unavailable: '公开看板构建服务当前不可用，请确认项目电脑管理器已就绪。',
};

function boardExtensionErrorMessage(err) {
  const code = err?.code || '';
  if (Object.hasOwn(boardExtensionErrorHints, code)) return boardExtensionErrorHints[code];
  return projectBoardErrorMessage(err);
}

function boardExtensionFormatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function boardExtensionFormatDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}

function boardExtensionStatusBadge(status) {
  const map = {
    succeeded: ['成功', 'status-success'],
    failed: ['失败', 'status-danger'],
    rejected: ['已拦截', 'status-warning'],
    running: ['运行中', 'status-info'],
    queued: ['排队中', 'status-info'],
  };
  const [label, cls] = map[status] || ['未构建', 'status-neutral'];
  return element('span', label, `status ${cls}`);
}

function boardExtensionTriggerSummary(triggers) {
  const parts = [];
  const webhooks = Array.isArray(triggers?.webhooks) ? triggers.webhooks : [];
  if (webhooks.length) {
    const labels = webhooks.map(w => {
      if (w.event === 'push' && Array.isArray(w.paths) && w.paths.length) {
        return `push(${w.paths.slice(0, 2).join(', ')}${w.paths.length > 2 ? '…' : ''})`;
      }
      return w.event;
    });
    parts.push(`Webhook ${webhooks.length} 条（${[...new Set(labels)].join(' / ')}）`);
  }
  if (triggers?.schedule?.cron) {
    parts.push(`定时 ${triggers.schedule.cron} (${triggers.schedule.timezone || 'UTC'})`);
  }
  return parts.length ? parts.join(' · ') : '仅手动 / 助手触发';
}

function boardExtensionUtf8Bytes(str) {
  const s = String(str || '');
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(s).length;
  return encodeURIComponent(s).replace(/%[A-F\d]{2}/gi, '_').length;
}

function renderBoardRunResultPanel(run) {
  const panel = element('section', '', 'board-ext-run-panel');
  panel.setAttribute('data-testid', 'board-ext-run-result');
  const head = element('div', '', 'board-ext-run-head');
  const modeLabel = run.mode === 'dry_run' ? '试跑（Dry-run，未改动线上站点）' : '正式构建发布';
  head.append(
    boardExtensionStatusBadge(run.status),
    element('strong', modeLabel),
    element('span', `耗时 ${boardExtensionFormatDuration(run.duration_ms)}`, 'muted'),
    element('span', `产物 ${run.output_files ?? 0} 个文件（${boardExtensionFormatBytes(run.output_bytes ?? 0)}）`, 'muted'),
  );
  if (run.started_at) {
    head.append(element('span', timestamp(run.started_at), 'muted'));
  }
  panel.append(head);

  if (run.error_code || run.error_message) {
    const errBox = element('p', '', 'view-error');
    errBox.setAttribute('role', 'alert');
    const mapped = run.error_code && Object.hasOwn(boardExtensionErrorHints, run.error_code)
      ? boardExtensionErrorHints[run.error_code]
      : '';
    errBox.textContent = [mapped, run.error_code ? `[${run.error_code}]` : '', run.error_message || ''].filter(Boolean).join(' ');
    panel.append(errBox);
  }

  if (run.preview && typeof run.preview === 'object' && Array.isArray(run.preview.files)) {
    const files = run.preview.files;
    const totalFiles = Number.isFinite(run.preview.total_files) ? run.preview.total_files : files.length;
    const filesDetails = document.createElement('details');
    filesDetails.className = 'board-ext-preview-details';
    filesDetails.open = run.mode === 'dry_run' && run.status === 'succeeded' && files.length <= 20;
    const summaryText = run.preview.truncated
      ? `查看产物文件清单（显示前 ${files.length} / 共 ${totalFiles} 个文件）`
      : `查看产物文件清单（共 ${totalFiles} 个文件）`;
    const listText = files.length
      ? files.map(f => `${f.path} (${boardExtensionFormatBytes(f.bytes)})`).join('\n')
      : '无产物文件';
    filesDetails.append(
      element('summary', summaryText),
      element('pre', listText, 'board-ext-log'),
    );
    panel.append(filesDetails);
  }

  if (run.log_excerpt) {
    const logDetails = document.createElement('details');
    logDetails.className = 'board-ext-preview-details';
    logDetails.open = run.status !== 'succeeded';
    logDetails.append(
      element('summary', '查看执行日志（已脱敏）'),
      element('pre', run.log_excerpt, 'board-ext-log'),
    );
    panel.append(logDetails);
  }
  return panel;
}

function projectBoardScriptsSection(ctx) {
  const { repoId, live } = ctx;
  const root = element('div', '', 'board-ext-container');
  root.setAttribute('data-testid', 'board-scripts-card');

  let files = [];
  let totalBytes = 0;
  let limits = { max_files: 200, max_file_bytes: 1024 * 1024, max_total_bytes: 16 * 1024 * 1024, max_path_length: 240 };
  let editing = null; // null | { isNew, path, content, encoding, executable }
  let flashText = '';
  let loadError = '';
  let loadSeq = 0;

  const loadScripts = async (flash = '') => {
    const seq = ++loadSeq;
    flashText = flash;
    loadError = '';
    try {
      const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/scripts`);
      if (!live() || seq !== loadSeq) return;
      files = Array.isArray(res?.files) ? res.files : [];
      totalBytes = Number(res?.total_bytes) || 0;
      if (res?.limits) limits = res.limits;
      render();
    } catch (err) {
      if (!live() || seq !== loadSeq) return;
      loadError = boardExtensionErrorMessage(err);
      render();
    }
  };

  const openNewScript = () => {
    flashText = '';
    editing = { isNew: true, path: '', content: '', encoding: 'utf8', executable: false };
    render();
  };

  const openEditScript = async (scriptPath) => {
    const seq = ++loadSeq;
    flashText = '';
    loadError = '';
    try {
      const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/scripts?path=${encodeURIComponent(scriptPath)}`);
      if (!live() || seq !== loadSeq) return;
      const script = res?.script;
      if (!script) return;
      editing = {
        isNew: false,
        path: script.path,
        content: script.content || '',
        encoding: script.encoding || 'utf8',
        executable: Boolean(script.executable),
      };
      render();
    } catch (err) {
      if (!live() || seq !== loadSeq) return;
      loadError = boardExtensionErrorMessage(err);
      render();
    }
  };

  const render = () => {
    const box = card('项目看板脚本', 'h2');
    const headRow = element('div', '', 'board-ext-head-bar');
    headRow.append(
      note('项目级独立脚本目录，独立于代码仓与项目笔记（../notes/），仅在构建自定义静态标签时以只读目录 $BOARD_SCRIPTS_DIR 注入，不挂载到日常项目电脑。'),
    );
    const headActions = element('div', '', 'board-ext-actions');
    const createBtn = button('新建脚本', openNewScript, 'btn-secondary');
    createBtn.setAttribute('data-testid', 'board-script-create-btn');
    const refreshBtn = button('刷新', () => void loadScripts(), 'quiet');
    headActions.append(createBtn, refreshBtn);
    headRow.append(headActions);
    box.append(headRow);

    box.append(note(`配额使用：${files.length} / ${limits.max_files} 个文件 · ${boardExtensionFormatBytes(totalBytes)} / ${boardExtensionFormatBytes(limits.max_total_bytes)}（单文件上限 ${boardExtensionFormatBytes(limits.max_file_bytes)}）。`));

    if (flashText) {
      const p = element('p', flashText, 'view-success flash');
      p.setAttribute('role', 'status');
      box.append(p);
    }
    if (loadError) {
      box.append(consoleState('读取看板脚本失败', loadError, { tone: 'error', retry: () => void loadScripts(), retryLabel: '重试' }));
      root.replaceChildren(box);
      return;
    }

    const actionErr = element('p', '', 'view-error');
    actionErr.setAttribute('role', 'alert');
    box.append(actionErr);

    if (editing) {
      const editorPanel = element('section', '', 'board-script-editor');
      editorPanel.setAttribute('data-testid', 'board-script-editor');
      editorPanel.append(element('h3', editing.isNew ? '新建看板脚本' : `编辑脚本：${editing.path}`));

      const form = element('form', '', 'project-form');
      form.noValidate = true;

      const pathInp = input('board_script_path', editing.path, {
        maxLength: limits.max_path_length || 240,
        placeholder: '例如 build.sh、scripts/collect.py 或 templates/report.html',
        disabled: !editing.isNew,
        required: true,
      });
      pathInp.addEventListener('input', () => { editing.path = pathInp.value; });

      const execWrap = checkbox('board_script_exec', editing.executable, '设置可执行权限（+x，注入 $BOARD_SCRIPTS_DIR 时保留可执行位）');
      execWrap.querySelector('input').addEventListener('change', (ev) => { editing.executable = ev.target.checked; });

      const sizeMeta = element('p', '', 'muted board-ext-file-meta');
      const updateSizeMeta = () => {
        const bytes = editing.encoding === 'base64'
          ? Math.floor((String(editing.content || '').replace(/\s+/g, '').length * 3) / 4)
          : boardExtensionUtf8Bytes(editing.content);
        sizeMeta.textContent = `当前内容大小：${boardExtensionFormatBytes(bytes)} / ${boardExtensionFormatBytes(limits.max_file_bytes)}`;
      };
      updateSizeMeta();

      form.append(field('脚本相对路径', pathInp), execWrap, sizeMeta);

      if (editing.encoding === 'base64') {
        form.append(note('该脚本为二进制（base64）文件，不支持在浏览器文本区直接编辑；如需替换请通过管理助手或 API 保存。'));
      } else {
        const contentArea = textarea('board_script_content', editing.content, {
          rows: 14,
          spellcheck: false,
          'aria-label': '看板脚本内容',
          placeholder: '#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p "$BOARD_OUT_DIR"\n',
        });
        contentArea.className = 'board-ext-code-area';
        contentArea.addEventListener('input', () => {
          editing.content = contentArea.value;
          updateSizeMeta();
        });
        contentArea.addEventListener('keydown', (ev) => {
          if (ev.key === 'Tab') {
            ev.preventDefault();
            const start = contentArea.selectionStart;
            const end = contentArea.selectionEnd;
            contentArea.value = contentArea.value.slice(0, start) + '  ' + contentArea.value.slice(end);
            contentArea.selectionStart = contentArea.selectionEnd = start + 2;
            editing.content = contentArea.value;
            updateSizeMeta();
          }
        });
        form.append(field('脚本内容（保存前自动执行凭据防泄漏扫描）', contentArea));
      }

      const editErr = element('p', '', 'view-error');
      editErr.setAttribute('role', 'alert');
      const editStatus = element('p', '', 'muted');
      editStatus.setAttribute('role', 'status');

      const saveBtn = element('button', '保存脚本', 'btn-primary');
      saveBtn.type = 'submit';
      saveBtn.setAttribute('data-testid', 'board-script-save-btn');
      saveBtn.disabled = editing.encoding === 'base64';

      const cancelBtn = button('取消', () => {
        editing = null;
        render();
      }, 'quiet');

      const actionsRow = element('div', '', 'actions form-actions');
      actionsRow.append(saveBtn, cancelBtn);
      form.append(editStatus, editErr, actionsRow);

      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (saveBtn.disabled || !live()) return;
        editErr.textContent = '';
        editStatus.textContent = '';
        const targetPath = String(editing.path || '').trim();
        if (!targetPath || targetPath.startsWith('/') || targetPath.includes('..') || targetPath.includes('\\')) {
          editErr.textContent = boardExtensionErrorHints.invalid_board_script_path;
          pathInp.focus();
          return;
        }
        saveBtn.disabled = true;
        editStatus.textContent = '正在校验并保存脚本…';
        try {
          await api(`/api/repositories/${encodeURIComponent(repoId)}/board/scripts`, 'PUT', {
            path: targetPath,
            content: editing.content,
            encoding: editing.encoding,
            executable: Boolean(editing.executable),
          });
          if (!live()) return;
          editing = null;
          await loadScripts(`已保存看板脚本 ${targetPath}。`);
        } catch (err) {
          if (!live()) return;
          editStatus.textContent = '';
          editErr.textContent = boardExtensionErrorMessage(err);
          saveBtn.disabled = false;
        }
      });

      editorPanel.append(form);
      box.append(editorPanel);
    }

    if (!files.length) {
      box.append(consoleState(
        '尚未存放看板脚本',
        '可将不希望提交到代码仓的采集/聚合脚本（如 OBS 抓取、报表生成）保存在这里，供下方自定义静态标签通过 $BOARD_SCRIPTS_DIR 调用；也可让个人管理助手协助编写。',
        { tone: 'neutral' },
      ));
    } else {
      const list = element('div', '', 'board-script-list');
      for (const file of files) {
        const row = element('div', '', 'board-script-row');
        row.dataset.scriptPath = file.path;

        const info = element('div', '', 'board-script-info');
        const titleRow = element('div', '', 'board-ext-item-title');
        titleRow.append(element('code', file.path, 'board-script-path'));
        if (file.executable) titleRow.append(element('span', '可执行 (+x)', 'status status-info'));
        titleRow.append(
          element('span', boardExtensionFormatBytes(file.bytes), 'muted'),
          element('span', file.updated_at ? timestamp(file.updated_at) : '', 'muted'),
        );
        info.append(titleRow);

        const actions = element('div', '', 'board-ext-actions');
        actions.append(button('编辑', () => void openEditScript(file.path), 'quiet'));
        const delBtn = button('删除', async () => {
          if (!await askConfirm({
            title: `删除脚本 ${file.path}？`,
            body: ['将从项目独立看板脚本目录永久删除该文件。', '请确认没有自定义静态标签仍在调用它。'],
            action: '确认删除',
          })) return;
          delBtn.disabled = true;
          actionErr.textContent = '';
          try {
            await api(`/api/repositories/${encodeURIComponent(repoId)}/board/scripts`, 'DELETE', { path: file.path });
            if (!live()) return;
            if (editing && !editing.isNew && editing.path === file.path) editing = null;
            await loadScripts(`已删除脚本 ${file.path}。`);
          } catch (err) {
            if (!live()) return;
            actionErr.textContent = boardExtensionErrorMessage(err);
            delBtn.disabled = false;
          }
        }, 'quiet destructive');
        actions.append(delBtn);

        row.append(info, actions);
        list.append(row);
      }
      box.append(list);
    }

    root.replaceChildren(box);
  };

  const loadingCard = card('项目看板脚本', 'h2');
  loadingCard.append(consoleState('正在读取看板脚本', '正在加载项目独立看板脚本目录。', { tone: 'loading' }));
  root.append(loadingCard);
  void loadScripts();
  return root;
}

function projectBoardStaticTabsSection(ctx) {
  const { repoId, board, boardOrigin, canConfigure, isSuperAdmin, live } = ctx;
  const root = element('div', '', 'board-ext-container');
  root.setAttribute('data-testid', 'board-extensions-card');

  let extensions = [];
  let secretEnvs = [];
  let sshTargets = [];
  let mode = 'list'; // 'list' | 'editor' | 'runs'
  let activeSlug = null;
  let activeDetail = null;
  let activeRuns = [];
  let lastRunResult = null;
  let flashText = '';
  let loadError = '';
  let loadSeq = 0;

  const hasIndependentOrigin = Boolean(boardOrigin?.origin);

  const loadList = async (flash = '') => {
    const seq = ++loadSeq;
    flashText = flash;
    loadError = '';
    try {
      const reqs = [api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions`)];
      if (canConfigure) {
        reqs.push(api(`/api/repositories/${encodeURIComponent(repoId)}/secrets`).catch(() => ({ environments: [] })));
        reqs.push(api(`/api/repositories/${encodeURIComponent(repoId)}/ssh-targets`).catch(() => ({ targets: [] })));
      }
      const [extRes, secRes, sshRes] = await Promise.all(reqs);
      if (!live() || seq !== loadSeq) return;
      extensions = Array.isArray(extRes?.extensions) ? extRes.extensions : [];
      if (secRes) secretEnvs = Array.isArray(secRes.environments) ? secRes.environments : [];
      if (sshRes) sshTargets = Array.isArray(sshRes.targets) ? sshRes.targets : [];
      mode = 'list';
      render();
    } catch (err) {
      if (!live() || seq !== loadSeq) return;
      loadError = boardExtensionErrorMessage(err);
      render();
    }
  };

  const openEditor = async (slug = null, flash = '') => {
    flashText = flash;
    lastRunResult = null;
    if (!slug) {
      activeSlug = null;
      activeDetail = null;
      mode = 'editor';
      render();
      return;
    }
    const seq = ++loadSeq;
    const loadingCard = card('自定义静态标签', 'h2');
    loadingCard.append(consoleState('正在读取静态标签详情', `正在加载自定义静态标签 ${slug} 的构建与触发配置。`, { tone: 'loading' }));
    root.replaceChildren(loadingCard);
    try {
      const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(slug)}`);
      if (!live() || seq !== loadSeq) return;
      activeSlug = slug;
      activeDetail = res.extension;
      mode = 'editor';
      render();
    } catch (err) {
      if (!live() || seq !== loadSeq) return;
      loadError = boardExtensionErrorMessage(err);
      mode = 'list';
      render();
    }
  };

  const openRuns = async (slug, runToHighlight = null) => {
    const seq = ++loadSeq;
    flashText = '';
    lastRunResult = runToHighlight;
    activeSlug = slug;
    const loadingCard = card('自定义静态标签', 'h2');
    loadingCard.append(consoleState('正在读取构建记录', `正在加载自定义静态标签 ${slug} 的近期构建与试跑记录。`, { tone: 'loading' }));
    root.replaceChildren(loadingCard);
    try {
      const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(slug)}/runs?limit=25`);
      if (!live() || seq !== loadSeq) return;
      activeRuns = Array.isArray(res?.runs) ? res.runs : [];
      mode = 'runs';
      render();
    } catch (err) {
      if (!live() || seq !== loadSeq) return;
      loadError = boardExtensionErrorMessage(err);
      mode = 'list';
      render();
    }
  };

  const renderListView = () => {
    const box = card('自定义静态标签', 'h2');
    const headRow = element('div', '', 'board-ext-head-bar');
    headRow.append(
      note('在项目电脑隔离工作区中自动检出可信默认分支（$BOARD_REPO_DIR）并只读注入上方项目看板脚本（$BOARD_SCRIPTS_DIR），按 Webhook、定时 Cron 或手动执行构建命令，产出静态站点并托管至独立公开看板域名。'),
    );
    if (canConfigure) {
      const createBtn = button('新建静态标签', () => void openEditor(null), 'btn-primary');
      createBtn.setAttribute('data-testid', 'board-ext-create-btn');
      headRow.append(createBtn);
    }
    box.append(headRow);

    if (!hasIndependentOrigin) {
      box.append(note('当前未配置独立公开看板域名：可先以「停用」状态创建并试跑（Dry-run）静态标签；启用与公开发布须先在「系统设置 → 公网与外部接入」配置并验证独立公开看板域名。'));
    }
    if (flashText) {
      const p = element('p', flashText, 'view-success flash');
      p.setAttribute('role', 'status');
      box.append(p);
    }
    if (loadError) {
      box.append(consoleState('读取自定义静态标签失败', loadError, { tone: 'error', retry: () => void loadList(), retryLabel: '重试' }));
      return box;
    }

    if (lastRunResult) {
      box.append(renderBoardRunResultPanel(lastRunResult));
    }

    if (!extensions.length) {
      box.append(consoleState(
        '尚未创建自定义静态标签',
        '可直接运行代码仓内的 Vite / Docs / 报告构建命令，或调用上方项目看板脚本生成静态页面（根目录需含 index.html），以同源自适应内嵌页签方式展示在公开看板中。',
        { tone: 'neutral' },
      ));
      return box;
    }

    const list = element('div', '', 'board-ext-list');
    const actionErr = element('p', '', 'view-error');
    actionErr.setAttribute('role', 'alert');

    for (const ext of extensions) {
      const item = element('article', '', 'board-ext-item');
      item.dataset.extSlug = ext.slug;

      const top = element('div', '', 'board-ext-item-head');
      const titleGroup = element('div', '', 'board-ext-item-title');
      titleGroup.append(
        element('h3', ext.title),
        element('code', ext.slug, 'project-board-tab-slug'),
        element('span', ext.routing_mode === 'spa' ? 'SPA 回退' : '静态多页', 'status status-info'),
        element('span', ext.enabled ? '已启用' : '已停用', `status ${ext.enabled ? 'status-success' : 'status-neutral'}`),
        element('span', `r${ext.revision}`, 'project-board-tab-slug'),
        boardExtensionStatusBadge(ext.last_status),
      );
      top.append(titleGroup);

      const metaPairs = [
        ['构建命令', element('code', ext.command)],
        ['产物目录', element('code', ext.output_dir ? `$BOARD_REPO_DIR/${ext.output_dir}` : '$BOARD_OUT_DIR')],
        ['触发方式', boardExtensionTriggerSummary(ext.triggers)],
        ['最近发布', ext.last_collected_at ? timestamp(new Date(ext.last_collected_at).toISOString()) : '尚未发布'],
      ];
      if (ext.next_scheduled_at) {
        metaPairs.push(['下次计划构建', timestamp(new Date(ext.next_scheduled_at).toISOString())]);
      }
      const grants = [];
      if (ext.runtime?.secret_environment) grants.push(`密钥环境 ${ext.runtime.secret_environment}`);
      if (ext.runtime?.ssh_target_aliases?.length) grants.push(`SSH ${ext.runtime.ssh_target_aliases.join(', ')}`);
      if (ext.runtime?.github_read) grants.push('GitHub 只读');
      if (ext.runtime?.max_output_bytes) grants.push(`产物上限 ${boardExtensionFormatBytes(ext.runtime.max_output_bytes)}`);
      metaPairs.push(['运行授权', grants.length ? grants.join(' · ') : '无额外凭据']);

      item.append(top, facts(metaPairs));
      if (ext.last_error) {
        item.append(note(`最近异常：${ext.last_error}`));
      }

      const actions = element('div', '', 'board-ext-actions');
      const visualEditLink = element('a', canConfigure ? '可视化编辑' : '可视化预览', 'button-link btn-secondary');
      visualEditLink.href = `#/projects/${encodeURIComponent(repoId)}/board-editor?tab=${encodeURIComponent(ext.slug)}`;
      visualEditLink.setAttribute('data-testid', `board-ext-visual-edit-${ext.slug}`);
      actions.append(visualEditLink);
      if (canConfigure) {
        const toggleBtn = button(ext.enabled ? '停用' : '启用', async () => {
          toggleBtn.disabled = true;
          actionErr.textContent = '';
          try {
            await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(ext.slug)}`, 'PUT', {
              expected_revision: ext.revision,
              enabled: !ext.enabled,
            });
            if (!live()) return;
            await loadList(ext.enabled ? `已停用静态标签「${ext.title}」。` : `已启用静态标签「${ext.title}」。`);
          } catch (err) {
            if (!live()) return;
            actionErr.textContent = boardExtensionErrorMessage(err);
            toggleBtn.disabled = false;
          }
        }, 'quiet');
        actions.append(toggleBtn);

        const pubBtn = button('立即发布', async () => {
          pubBtn.disabled = true;
          actionErr.textContent = '';
          try {
            const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(ext.slug)}/runs`, 'POST', { mode: 'publish' });
            if (!live()) return;
            lastRunResult = res.run || null;
            await loadList(res.run?.status === 'succeeded' ? `静态标签「${ext.title}」构建并发布成功。` : '');
          } catch (err) {
            if (!live()) return;
            actionErr.textContent = boardExtensionErrorMessage(err);
            pubBtn.disabled = false;
          }
        }, 'btn-secondary');
        pubBtn.disabled = !board.enabled || !ext.enabled || !hasIndependentOrigin;
        if (!hasIndependentOrigin) pubBtn.title = '请先配置并验证独立公开看板域名';
        else if (!board.enabled) pubBtn.title = '请先开启项目公开看板';
        else if (!ext.enabled) pubBtn.title = '请先启用该静态标签';
        actions.append(pubBtn);

        const dryBtn = button('试跑', async () => {
          dryBtn.disabled = true;
          actionErr.textContent = '';
          try {
            const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(ext.slug)}/runs`, 'POST', { mode: 'dry_run' });
            if (!live()) return;
            await openRuns(ext.slug, res.run || null);
          } catch (err) {
            if (!live()) return;
            actionErr.textContent = boardExtensionErrorMessage(err);
            dryBtn.disabled = false;
          }
        }, 'quiet');
        actions.append(dryBtn);

        actions.append(button('编辑', () => void openEditor(ext.slug), 'quiet'));
      }

      actions.append(button('运行记录', () => void openRuns(ext.slug), 'quiet'));

      if (canConfigure) {
        const delBtn = button('删除', async () => {
          if (!await askConfirm({
            title: `删除静态标签「${ext.title}」？`,
            body: [`将永久删除自定义静态标签 ${ext.slug} 的配置、运行记录、私有增量状态目录及线上静态站产物（不影响上方项目看板脚本目录）。`, '此操作不可撤销。'],
            action: '确认删除',
          })) return;
          delBtn.disabled = true;
          actionErr.textContent = '';
          try {
            await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(ext.slug)}`, 'DELETE', {});
            if (!live()) return;
            lastRunResult = null;
            await loadList(`已删除静态标签「${ext.title}」。`);
          } catch (err) {
            if (!live()) return;
            actionErr.textContent = boardExtensionErrorMessage(err);
            delBtn.disabled = false;
          }
        }, 'quiet destructive');
        actions.append(delBtn);
      }

      item.append(actions);
      list.append(item);
    }

    box.append(actionErr, list);
    return box;
  };

  const renderEditorView = () => {
    const isEdit = Boolean(activeDetail);
    const defaultMaxMiB = 50;
    const state = {
      slug: isEdit ? activeDetail.slug : '',
      title: isEdit ? activeDetail.title : '',
      sort_order: isEdit ? activeDetail.sort_order : 100,
      enabled: isEdit ? activeDetail.enabled : hasIndependentOrigin,
      routing_mode: isEdit ? (activeDetail.routing_mode || 'static') : 'static',
      command: isEdit ? (activeDetail.command || '') : 'bash "$BOARD_SCRIPTS_DIR/build.sh"',
      output_dir: isEdit ? (activeDetail.output_dir || '') : '',
      webhooks: (isEdit ? (activeDetail.triggers?.webhooks || []) : []).map(w => ({
        event: w.event || 'workflow_run',
        action: w.action || '',
        workflow: w.workflow || '',
        branch: w.branch || '',
        conclusions: Array.isArray(w.conclusions) ? w.conclusions.join(', ') : '',
        paths: Array.isArray(w.paths) ? w.paths.join(', ') : '',
      })),
      scheduleCron: isEdit ? (activeDetail.triggers?.schedule?.cron || '') : '',
      scheduleTz: isEdit ? (activeDetail.triggers?.schedule?.timezone || 'Asia/Shanghai') : 'Asia/Shanghai',
      cooldownSec: Math.round(((isEdit ? activeDetail.triggers?.cooldown_ms : 300000) ?? 300000) / 1000),
      timeoutSec: isEdit ? (activeDetail.runtime?.timeout_seconds ?? 180) : 180,
      maxOutputMiB: Math.max(1, Math.round(((isEdit ? activeDetail.runtime?.max_output_bytes : defaultMaxMiB * 1024 * 1024) ?? (defaultMaxMiB * 1024 * 1024)) / (1024 * 1024))),
      secretEnv: isEdit ? (activeDetail.runtime?.secret_environment || '') : '',
      sshAliases: new Set(isEdit ? (activeDetail.runtime?.ssh_target_aliases || []) : []),
      githubRead: isEdit ? Boolean(activeDetail.runtime?.github_read) : false,
    };

    const box = card(isEdit ? `编辑静态标签：${activeDetail.title}` : '新建自定义静态标签', 'h2');
    box.setAttribute('data-testid', 'board-extension-editor');

    const topBar = element('div', '', 'board-ext-editor-bar');
    topBar.append(button('← 返回静态标签列表', () => void loadList(), 'quiet'));
    if (isEdit) {
      topBar.append(element('span', `Slug: ${activeDetail.slug} · 修订号 r${activeDetail.revision}`, 'muted'));
    }
    box.append(topBar);

    if (flashText) {
      const p = element('p', flashText, 'view-success flash');
      p.setAttribute('role', 'status');
      box.append(p);
    }

    const form = element('form', '', 'project-form');
    form.noValidate = true;

    // 1. Basic metadata.
    const slugInput = input('ext_slug', state.slug, {
      maxLength: 32,
      placeholder: '例如 docs、e2e、coverage（小写字母/数字/连字符）',
      disabled: isEdit,
      required: true,
    });
    slugInput.addEventListener('input', () => { state.slug = slugInput.value; });

    const titleInput = input('ext_title', state.title, {
      maxLength: 64,
      placeholder: '例如 质量报告、项目文档',
      required: true,
    });
    titleInput.addEventListener('input', () => { state.title = titleInput.value; });

    const sortInput = input('ext_sort_order', state.sort_order, { type: 'number', min: 0, max: 10000, step: 1 });
    sortInput.addEventListener('input', () => { state.sort_order = Number(sortInput.value); });

    const routingSelect = document.createElement('select');
    routingSelect.name = 'ext_routing_mode';
    for (const [val, text] of [
      ['static', '静态多页（目录默认 index.html，缺失返回 404.html）'],
      ['spa', 'SPA 回退（无扩展名路径回退根 index.html）'],
    ]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = text;
      routingSelect.append(opt);
    }
    routingSelect.value = state.routing_mode;
    routingSelect.addEventListener('change', () => { state.routing_mode = routingSelect.value; });

    const enabledWrap = checkbox('ext_enabled', state.enabled, '启用该静态标签（允许触发发布并在公开看板顶部展示）');
    enabledWrap.querySelector('input').addEventListener('change', (ev) => { state.enabled = ev.target.checked; });

    const originHint = !hasIndependentOrigin
      ? note('提示：当前未配置独立公开看板域名，请先取消勾选「启用」以保存草稿并试跑；配置并验证独立看板域名后再启用发布。')
      : null;

    const commandInput = input('ext_command', state.command, {
      maxLength: 500,
      placeholder: '例如 bash "$BOARD_SCRIPTS_DIR/build.sh" 或 npm ci && npm run build',
      required: true,
    });
    commandInput.addEventListener('input', () => { state.command = commandInput.value; });

    const outputDirInput = input('ext_output_dir', state.output_dir, {
      maxLength: 240,
      placeholder: '可选：默认分支仓内相对目录（如 dist）；留空则收集 $BOARD_OUT_DIR',
    });
    outputDirInput.addEventListener('input', () => { state.output_dir = outputDirInput.value; });

    const metaGrid = element('div', '', 'board-ext-grid');
    metaGrid.append(
      field('Slug 标识符', slugInput),
      field('页签标题', titleInput),
      field('静态站路由模式', routingSelect),
      field('排序权重（越小越靠前）', sortInput),
    );

    const buildGrid = element('div', '', 'board-ext-grid');
    buildGrid.append(
      field('构建命令（cwd = $BOARD_REPO_DIR）', commandInput),
      field('产物目录（可选，留空收集 $BOARD_OUT_DIR）', outputDirInput),
    );

    const envHelp = advancedHelp(
      '查看构建环境变量契约（$BOARD_*）',
      '每次构建自动检出仓库可信默认分支到 $BOARD_REPO_DIR 并设为工作目录（cwd），同时只读注入上方项目看板脚本目录 $BOARD_SCRIPTS_DIR 与只读非可执行看板数据目录 $BOARD_DATA_DIR（GitHub Actions OIDC 或管理员上传的数据）。',
      '$BOARD_OUT_DIR：默认产物输出目录（当产物目录留空时收集此处，根目录须包含 index.html）。',
      '$BOARD_BASE_PATH：线上托管基础路径（/boards/<owner>/<repo>/apps/<slug>/），适用于 Vite/Docs 的 base 配置。',
      '$BOARD_CACHE_DIR：项目级持久化构建缓存目录（/workspace/.board-build-cache/<repo_id>），跨构建复用。',
      '$BOARD_STATE_DIR（私有持久化状态，不公开）、$BOARD_PREV_DIR（上次线上产物只读快照）、$BOARD_TRIGGER_JSON / $BOARD_TRIGGER_FILE（本次触发上下文，含 webhook / schedule / oidc_ingest 元数据）。',
    );

    // 2. Triggers subsection.
    const triggerSec = element('div', '', 'project-board-subsection');
    triggerSec.append(element('h3', '主动触发配置（Webhook 与定时 Cron）'));
    const cronInput = input('ext_cron', state.scheduleCron, { placeholder: '留空不定时；例如 0 2 * * *' });
    cronInput.addEventListener('input', () => { state.scheduleCron = cronInput.value; });
    const tzInput = input('ext_timezone', state.scheduleTz, { placeholder: '例如 Asia/Shanghai 或 UTC' });
    tzInput.addEventListener('input', () => { state.scheduleTz = tzInput.value; });
    const cooldownInput = input('ext_cooldown_sec', state.cooldownSec, { type: 'number', min: 0, max: 86400, step: 1 });
    cooldownInput.addEventListener('input', () => { state.cooldownSec = Number(cooldownInput.value); });

    const schedGrid = element('div', '', 'project-board-thresholds');
    schedGrid.append(
      field('Cron 表达式（5 段）', cronInput),
      field('时区（IANA）', tzInput),
      field('最小触发间隔（秒）', cooldownInput),
    );
    triggerSec.append(schedGrid);
    if (isEdit && activeDetail.next_scheduled_at) {
      triggerSec.append(note(`当前已生效的下次计划构建时间：${timestamp(new Date(activeDetail.next_scheduled_at).toISOString())}`));
    }

    const webhookList = element('div', '', 'board-ext-webhook-list');
    const renderWebhooks = () => {
      webhookList.replaceChildren();
      if (!state.webhooks.length) {
        webhookList.append(note('尚未配置 Webhook 事件规则；可添加 workflow_run / push（支持变更路径过滤）/ release 规则实现事件触发自动构建。'));
      } else {
        state.webhooks.forEach((rule, idx) => {
          const row = element('div', '', 'board-ext-webhook-row');
          const evSel = document.createElement('select');
          for (const evName of ['workflow_run', 'push', 'release']) {
            const opt = document.createElement('option');
            opt.value = evName;
            opt.textContent = evName;
            evSel.append(opt);
          }
          evSel.value = rule.event;
          evSel.addEventListener('change', () => {
            rule.event = evSel.value;
            renderWebhooks();
          });

          const brInp = input(`wh_br_${idx}`, rule.branch, { placeholder: '分支过滤（可选，如 main）' });
          brInp.addEventListener('input', () => { rule.branch = brInp.value; });

          const rmBtn = button('删除', () => {
            state.webhooks.splice(idx, 1);
            renderWebhooks();
          }, 'quiet destructive');

          if (rule.event === 'push') {
            const pathsInp = input(`wh_paths_${idx}`, rule.paths, { placeholder: '变更路径 glob（逗号分隔，如 docs/**, web/**）' });
            pathsInp.addEventListener('input', () => { rule.paths = pathsInp.value; });
            row.append(
              field('事件', evSel),
              field('分支', brInp),
              field('变更路径过滤（可选）', pathsInp),
              element('div', '', 'board-ext-webhook-spacer'),
              rmBtn,
            );
          } else if (rule.event === 'release') {
            const actInp = input(`wh_act_${idx}`, rule.action, { placeholder: '动作（默认 published）' });
            actInp.addEventListener('input', () => { rule.action = actInp.value; });
            row.append(
              field('事件', evSel),
              field('动作', actInp),
              field('分支', brInp),
              element('div', '', 'board-ext-webhook-spacer'),
              rmBtn,
            );
          } else {
            const wfInp = input(`wh_wf_${idx}`, rule.workflow, { placeholder: 'workflow 路径/名称（可选）' });
            wfInp.addEventListener('input', () => { rule.workflow = wfInp.value; });
            const concInp = input(`wh_conc_${idx}`, rule.conclusions, { placeholder: '结论（可选，如 success,failure）' });
            concInp.addEventListener('input', () => { rule.conclusions = concInp.value; });
            row.append(
              field('事件', evSel),
              field('Workflow', wfInp),
              field('分支', brInp),
              field('结论过滤', concInp),
              rmBtn,
            );
          }
          webhookList.append(row);
        });
      }
    };
    renderWebhooks();
    const addWhBtn = button('添加 Webhook 规则', () => {
      if (state.webhooks.length >= 10) return;
      state.webhooks.push({ event: 'push', action: '', workflow: '', branch: 'main', conclusions: '', paths: '' });
      renderWebhooks();
    }, 'quiet');
    const whActions = element('div', '', 'actions');
    whActions.append(addWhBtn);
    triggerSec.append(webhookList, whActions);

    // 3. Runtime & narrow grant bindings.
    const runtimeSec = element('div', '', 'project-board-subsection');
    runtimeSec.append(
      element('h3', '运行授权与产物配额'),
      note('构建命令在项目电脑隔离工作区确定性执行，不消耗 LLM Token。默认自动检出可信默认分支并只读注入项目看板脚本；单次产物最多 5,000 个文件。'),
    );

    const secretSelect = document.createElement('select');
    secretSelect.name = 'ext_secret_environment';
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = '不绑定密钥环境';
    secretSelect.append(noneOpt);
    const knownEnvNames = new Set();
    for (const env of secretEnvs) {
      const name = String(env.name || '');
      if (!name || knownEnvNames.has(name)) continue;
      knownEnvNames.add(name);
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = env.description ? `${name} — ${env.description}` : name;
      secretSelect.append(opt);
    }
    if (state.secretEnv && !knownEnvNames.has(state.secretEnv)) {
      const opt = document.createElement('option');
      opt.value = state.secretEnv;
      opt.textContent = `${state.secretEnv}（当前已绑定）`;
      secretSelect.append(opt);
    }
    secretSelect.value = state.secretEnv;
    secretSelect.addEventListener('change', () => { state.secretEnv = secretSelect.value; });

    const timeoutInput = input('ext_timeout_seconds', state.timeoutSec, { type: 'number', min: 10, max: 900, step: 1 });
    timeoutInput.addEventListener('input', () => { state.timeoutSec = Number(timeoutInput.value); });

    const maxOutLimit = isSuperAdmin ? 200 : 50;
    const maxOutInput = input('ext_max_output_mib', state.maxOutputMiB, { type: 'number', min: 1, max: maxOutLimit, step: 1 });
    maxOutInput.addEventListener('input', () => { state.maxOutputMiB = Number(maxOutInput.value); });

    const runtimeGrid = element('div', '', 'project-board-thresholds');
    runtimeGrid.append(
      field('绑定密钥环境（单选只读）', secretSelect),
      field('构建超时（秒，10–900）', timeoutInput),
      field(`产物总大小上限（MiB，≤${maxOutLimit}）`, maxOutInput),
    );

    const githubReadWrap = checkbox('ext_github_read', state.githubRead, '签发单仓只读 GitHub 令牌（仅 GitHub App 仓库，自动注入 GITHUB_TOKEN）');
    githubReadWrap.querySelector('input').addEventListener('change', (ev) => { state.githubRead = ev.target.checked; });

    const sshGroup = element('div', '', 'board-ext-ssh-group');
    sshGroup.append(element('strong', '绑定已验证 SSH 主机（多选，可选）'));
    if (!sshTargets.length && !state.sshAliases.size) {
      sshGroup.append(note('当前项目无已绑定的 SSH 远程主机。'));
    } else {
      const sshList = element('div', '', 'board-ext-ssh-list');
      const seenAliases = new Set();
      for (const t of sshTargets) {
        const alias = String(t.alias || '');
        if (!alias) continue;
        seenAliases.add(alias);
        const verified = t.verified === true;
        const caption = verified
          ? `${alias}${t.destination ? ` (${t.destination})` : ''}`
          : `${alias}（尚未验证，不可选用）`;
        const wrap = checkbox(`ext_ssh_${alias}`, state.sshAliases.has(alias), caption);
        const boxInput = wrap.querySelector('input');
        boxInput.disabled = !verified && !state.sshAliases.has(alias);
        boxInput.addEventListener('change', () => {
          if (boxInput.checked) state.sshAliases.add(alias);
          else state.sshAliases.delete(alias);
        });
        sshList.append(wrap);
      }
      for (const alias of state.sshAliases) {
        if (seenAliases.has(alias)) continue;
        const wrap = checkbox(`ext_ssh_${alias}`, true, `${alias}（已绑定）`);
        wrap.querySelector('input').addEventListener('change', (ev) => {
          if (ev.target.checked) state.sshAliases.add(alias);
          else state.sshAliases.delete(alias);
        });
        sshList.append(wrap);
      }
      sshGroup.append(sshList);
    }

    runtimeSec.append(runtimeGrid, githubReadWrap, sshGroup);

    // 4. Submit, Dry-run, and Publish actions.
    const formError = element('p', '', 'view-error');
    formError.setAttribute('role', 'alert');
    const formStatus = element('p', '', 'muted');
    formStatus.setAttribute('role', 'status');
    const dryRunHost = element('div', '', 'board-ext-dryrun-host');
    if (lastRunResult) dryRunHost.append(renderBoardRunResultPanel(lastRunResult));

    const buildPayload = () => {
      const slug = state.slug.trim().toLowerCase();
      if (!isEdit && (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(slug) || ['overview', 'issues', 'prs', 'ci'].includes(slug))) {
        return { ok: false, error: boardExtensionErrorHints.invalid_board_extension_slug };
      }
      const title = state.title.trim();
      if (!title || title.length > 64) return { ok: false, error: boardExtensionErrorHints.invalid_board_extension_title };
      const command = state.command.trim();
      if (!command || command.length > 500 || /[\r\n]/.test(command)) {
        return { ok: false, error: boardExtensionErrorHints.invalid_board_extension_command };
      }
      const outputDirRaw = state.output_dir.trim();
      if (outputDirRaw && (outputDirRaw.startsWith('/') || outputDirRaw.includes('..') || outputDirRaw.includes('\\'))) {
        return { ok: false, error: boardExtensionErrorHints.invalid_board_extension_output_dir };
      }
      if (!Number.isSafeInteger(state.timeoutSec) || state.timeoutSec < 10 || state.timeoutSec > 900) {
        return { ok: false, error: boardExtensionErrorHints.invalid_board_extension_timeout };
      }
      if (!Number.isSafeInteger(state.maxOutputMiB) || state.maxOutputMiB < 1 || state.maxOutputMiB > maxOutLimit) {
        return { ok: false, error: `产物总大小上限需为 1–${maxOutLimit} MiB 之间的整数。` };
      }
      const cronTrim = state.scheduleCron.trim();
      const tzTrim = state.scheduleTz.trim() || 'UTC';
      const webhooks = state.webhooks.map(w => {
        const item = { event: w.event };
        if (w.action?.trim()) item.action = w.action.trim();
        if (w.event === 'workflow_run' && w.workflow?.trim()) item.workflow = w.workflow.trim();
        if (w.branch?.trim()) item.branch = w.branch.trim();
        if (w.event === 'workflow_run') {
          const concs = String(w.conclusions || '').split(/[,，\s]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
          if (concs.length) item.conclusions = concs;
        }
        if (w.event === 'push') {
          const paths = String(w.paths || '').split(/[,，\n]+/).map(s => s.trim()).filter(Boolean);
          if (paths.length) item.paths = paths;
        }
        return item;
      });
      const runtime = {
        timeout_seconds: state.timeoutSec,
        secret_environment: state.secretEnv || null,
        ssh_target_aliases: [...state.sshAliases],
        github_read: Boolean(state.githubRead),
        max_output_bytes: state.maxOutputMiB * 1024 * 1024,
      };
      const triggers = {
        webhooks,
        schedule: cronTrim ? { cron: cronTrim, timezone: tzTrim } : null,
        cooldown_ms: Math.max(0, Math.min(86400, Number(state.cooldownSec) || 0)) * 1000,
      };
      const base = {
        title,
        sort_order: Number.isSafeInteger(state.sort_order) ? state.sort_order : 100,
        enabled: Boolean(state.enabled),
        command,
        output_dir: outputDirRaw || null,
        routing_mode: state.routing_mode,
        triggers,
        runtime,
      };
      return { ok: true, payload: isEdit ? { ...base, expected_revision: activeDetail.revision } : { ...base, slug } };
    };

    const saveBtn = element('button', isEdit ? '保存静态标签' : '创建静态标签', 'btn-primary');
    saveBtn.type = 'submit';
    saveBtn.setAttribute('data-testid', 'board-ext-save-btn');

    const actionsRow = element('div', '', 'actions form-actions');
    actionsRow.append(saveBtn);

    if (isEdit) {
      const dryRunBtn = button('试跑当前草稿 (Dry-run)', async () => {
        formError.textContent = '';
        formStatus.textContent = '';
        const built = buildPayload();
        if (!built.ok) { formError.textContent = built.error; return; }
        const payload = built.payload;
        dryRunBtn.disabled = true;
        saveBtn.disabled = true;
        formStatus.textContent = '正在项目电脑隔离工作区试跑当前草稿（不改动线上站点与私有状态）…';
        try {
          const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(activeDetail.slug)}/runs`, 'POST', {
            mode: 'dry_run',
            draft: {
              command: payload.command,
              output_dir: payload.output_dir,
              routing_mode: payload.routing_mode,
              runtime: payload.runtime,
            },
          });
          if (!live()) return;
          formStatus.textContent = res.run?.status === 'succeeded'
            ? '草稿试跑通过！可点击「保存静态标签」或「立即发布」。'
            : '草稿试跑结束，请查看下方诊断结果。';
          lastRunResult = res.run || null;
          if (lastRunResult) dryRunHost.replaceChildren(renderBoardRunResultPanel(lastRunResult));
          else dryRunHost.replaceChildren();
        } catch (err) {
          if (!live()) return;
          formStatus.textContent = '';
          formError.textContent = boardExtensionErrorMessage(err);
        } finally {
          if (live()) {
            dryRunBtn.disabled = false;
            saveBtn.disabled = false;
          }
        }
      }, 'btn-secondary');
      dryRunBtn.setAttribute('data-testid', 'board-ext-dryrun-btn');
      actionsRow.append(dryRunBtn);

      const pubNowBtn = button('立即发布', async () => {
        formError.textContent = '';
        formStatus.textContent = '正在执行正式构建并发布线上静态站…';
        pubNowBtn.disabled = true;
        dryRunBtn.disabled = true;
        saveBtn.disabled = true;
        try {
          const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(activeDetail.slug)}/runs`, 'POST', {
            mode: 'publish',
          });
          if (!live()) return;
          formStatus.textContent = res.run?.status === 'succeeded' ? '正式构建并发布成功！' : '正式构建未通过，请查看下方诊断结果。';
          lastRunResult = res.run || null;
          if (res.extension) activeDetail = res.extension;
          if (lastRunResult) dryRunHost.replaceChildren(renderBoardRunResultPanel(lastRunResult));
          else dryRunHost.replaceChildren();
        } catch (err) {
          if (!live()) return;
          formStatus.textContent = '';
          formError.textContent = boardExtensionErrorMessage(err);
        } finally {
          if (live()) {
            pubNowBtn.disabled = !board.enabled || !activeDetail.enabled || !hasIndependentOrigin;
            dryRunBtn.disabled = false;
            saveBtn.disabled = false;
          }
        }
      }, 'quiet');
      pubNowBtn.setAttribute('data-testid', 'board-ext-publish-btn');
      pubNowBtn.disabled = !board.enabled || !activeDetail.enabled || !hasIndependentOrigin;
      if (!hasIndependentOrigin) pubNowBtn.title = '请先配置并验证独立公开看板域名';
      else if (!board.enabled) pubNowBtn.title = '请先开启项目公开看板';
      else if (!activeDetail.enabled) pubNowBtn.title = '请先保存并启用该静态标签';
      actionsRow.append(pubNowBtn);
    }

    form.append(
      metaGrid,
      ...(originHint ? [originHint] : []),
      enabledWrap,
      buildGrid,
      envHelp,
      triggerSec,
      runtimeSec,
      formStatus,
      formError,
      actionsRow,
    );

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (saveBtn.disabled || !live()) return;
      formError.textContent = '';
      formStatus.textContent = '';
      const built = buildPayload();
      if (!built.ok) { formError.textContent = built.error; return; }
      const payload = built.payload;
      saveBtn.disabled = true;
      formStatus.textContent = isEdit ? '正在保存静态标签配置…' : '正在创建自定义静态标签…';
      try {
        if (isEdit) {
          await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(activeDetail.slug)}`, 'PUT', payload);
          if (!live()) return;
          await openEditor(activeDetail.slug, '静态标签配置已保存。');
        } else {
          const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions`, 'POST', payload);
          if (!live()) return;
          await openEditor(res.extension.slug, `静态标签「${res.extension.title}」已创建，现在可点击「试跑当前草稿」验证产物。`);
        }
      } catch (err) {
        if (!live()) return;
        formStatus.textContent = '';
        formError.textContent = boardExtensionErrorMessage(err);
        if (err?.code === 'board_extension_revision_conflict' && isEdit) {
          formError.append(' ', button('重新读取最新配置', () => void openEditor(activeDetail.slug), 'quiet'));
        }
        saveBtn.disabled = false;
      }
    });

    box.append(form, dryRunHost);
    return box;
  };

  const renderRunsView = () => {
    const ext = extensions.find(e => e.slug === activeSlug);
    const box = card(`构建运行记录：${ext ? ext.title : activeSlug}`, 'h2');
    box.setAttribute('data-testid', 'board-extension-runs');

    const topBar = element('div', '', 'board-ext-editor-bar');
    topBar.append(
      button('← 返回静态标签列表', () => void loadList(), 'quiet'),
      button('刷新记录', () => void openRuns(activeSlug, lastRunResult), 'quiet'),
    );
    box.append(topBar);

    if (lastRunResult) {
      box.append(renderBoardRunResultPanel(lastRunResult));
    }

    if (!activeRuns.length) {
      box.append(consoleState('暂无构建记录', '该自定义静态标签尚未执行过构建或试跑。', { tone: 'neutral' }));
      return box;
    }

    const list = element('div', '', 'board-ext-run-list');
    for (const run of activeRuns) {
      if (lastRunResult && run.id === lastRunResult.id) continue;
      list.append(renderBoardRunResultPanel(run));
    }
    if (list.childElementCount) box.append(list);
    return box;
  };

  const render = () => {
    if (mode === 'editor') root.replaceChildren(renderEditorView());
    else if (mode === 'runs') root.replaceChildren(renderRunsView());
    else root.replaceChildren(renderListView());
  };

  const loadingCard = card('自定义静态标签', 'h2');
  loadingCard.append(consoleState('正在读取自定义静态标签', '正在加载本项目的自定义静态站标签配置。', { tone: 'loading' }));
  root.append(loadingCard);
  void loadList();
  return root;
}

function projectBoardExtensionsSection(ctx) {
  const stack = element('div', '', 'board-ext-stack');
  if (ctx.canConfigure) {
    stack.append(projectBoardScriptsSection(ctx));
    if (typeof projectBoardDataOidcSection === 'function') {
      stack.append(projectBoardDataOidcSection(ctx));
    }
  }
  stack.append(projectBoardStaticTabsSection(ctx));
  return stack;
}
