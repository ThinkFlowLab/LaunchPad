// Unified Logged-in Visual Public Board Editor (#/projects/:id/board-editor?tab=<slug>).
// Operates directly on the project's existing `public_board_extensions` custom static-site tabs:
// - Live preview of real published static site or isolated dry_run artifacts (cross-origin on independent
//   board origin, or strict opaque-origin sandbox="allow-scripts" fallback when unconfigured)
// - Real-page click-to-select region picker bridged via postMessage (consoleOrigin + nonce verified)
// - Multi-resolution viewport switcher (auto / 1440 / 1024 / 768 / 390px) + Unified Diff view
// - Zero-fake-data empty state & responsive starter template creation ($BOARD_SCRIPTS_DIR + public_board_extensions)
// - Native AI Refresh Configuration modal reusing public_board_task_data_rules, project_event_triggers & schedules

const BOARD_EDITOR_ERROR_HINTS = {
  board_extension_not_found: '该自定义标签页不存在或已被删除，请刷新列表。',
  board_extension_exists: '当前项目已存在同名 Slug 的自定义标签页，请更换标识符。',
  board_extension_revision_conflict: '自定义标签页配置已被更新（版本冲突），请刷新后重试。',
  board_scripts_revision_conflict: '项目看板脚本目录已被更新（版本冲突），请刷新后重试。',
  board_origin_required: '需先由超级管理员在「系统设置 → 公网与外部接入」配置独立公开看板域名后才能发布到公开看板（仍可保存草稿与试跑预览）。',
  board_not_enabled: '请先在「项目设置 → 接入与对外 → 公开看板」开启本项目公开看板后再发布。',
  board_extension_disabled: '请先启用该自定义标签页后再发布到公开看板。',
  board_extension_not_published: '该自定义标签页尚未发布到公开看板，可先点击「试跑预览（Dry-run）」或「发布到公开看板」。',
  board_extension_preview_not_found: '尚无可用的试跑预览产物，请先点击「试跑预览（Dry-run）」构建一次。',
  board_script_secret_blocked: '脚本内容未通过安全扫描（检测到凭据、私钥或云预签名 URL），已拦截保存。',
  board_extension_secret_in_source: '构建命令未通过安全扫描（检测到凭据、私钥或云预签名 URL），已拦截保存。',
  board_preview_scope_mismatch: '预览归属与当前项目或标签页不匹配，已拒绝应用旧预览。',
  board_preview_expired: '该变更预览已过期，请让助手重新生成预览。',
  capability_forbidden: '只有具备项目配置权限的人类管理员才能修改或发布公开看板。',
  project_computer_unavailable: '项目电脑当前未就绪，请先启动项目电脑后再试跑或发布。',
};

function boardEditorErrorText(err) {
  const code = err?.code || '';
  if (Object.hasOwn(BOARD_EDITOR_ERROR_HINTS, code)) return BOARD_EDITOR_ERROR_HINTS[code];
  if (typeof boardExtensionErrorMessage === 'function') return boardExtensionErrorMessage(err);
  return typeof readErrorText === 'function' ? readErrorText(err) : String(err?.message || err);
}

function boardEditorQueryTab(hash = location.hash) {
  const qIdx = String(hash || '').indexOf('?');
  if (qIdx < 0) return null;
  const params = new URLSearchParams(String(hash).slice(qIdx + 1));
  const raw = params.get('tab');
  return raw ? raw.trim().toLowerCase() : null;
}

function boardEditorSyncUrlTab(projectId, slug) {
  if (typeof history === 'undefined' || !history.replaceState) return;
  const targetHash = slug
    ? `#/projects/${encodeURIComponent(projectId)}/board-editor?tab=${encodeURIComponent(slug)}`
    : `#/projects/${encodeURIComponent(projectId)}/board-editor`;
  if (location.hash !== targetHash) {
    history.replaceState(null, '', targetHash);
  }
}

function renderUnifiedDiffDom(preview) {
  const wrap = element('div', '', 'board-diff-view');
  wrap.dataset.testid = 'board-editor-diff-view';

  if (!preview) {
    wrap.append(consoleState(
      '暂无待确认的变更 Diff',
      '在右侧向看板编辑助手描述改动需求（可先点击「选择区域」定位页面区块），助手生成只读变更预览后将在此展示完整代码 Diff 与标签配置差异。',
      { tone: 'neutral' },
    ));
    return wrap;
  }

  const header = element('div', '', 'board-diff-summary');
  const titleEl = element('strong', '');
  titleEl.textContent = `待确认变更：${preview.summary || '自定义标签页修改'}`;
  const metaEl = element('span', '', 'board-editor-pill is-info');
  metaEl.textContent = `${preview.slug} · 标签 r${preview.expected_revision} / 脚本 r${preview.expected_scripts_revision}`;
  header.append(titleEl, metaEl);
  wrap.append(header);

  if (Array.isArray(preview.extension_diff) && preview.extension_diff.length) {
    const cfgCard = element('section', '', 'board-diff-file');
    const cfgHead = element('div', '', 'board-diff-file-head');
    cfgHead.append(element('strong', '标签配置变更（public_board_extensions）'));
    const tbl = document.createElement('table');
    tbl.className = 'board-diff-config-table';
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    ['配置项', '原值', '新值'].forEach(h => hr.append(element('th', h)));
    thead.append(hr);
    const tbody = document.createElement('tbody');
    for (const d of preview.extension_diff) {
      const tr = document.createElement('tr');
      const tdF = document.createElement('td'); tdF.textContent = String(d.field);
      const tdB = document.createElement('td'); tdB.textContent = JSON.stringify(d.before);
      const tdA = document.createElement('td'); tdA.textContent = JSON.stringify(d.after);
      tr.append(tdF, tdB, tdA);
      tbody.append(tr);
    }
    tbl.append(thead, tbody);
    cfgCard.append(cfgHead, tbl);
    wrap.append(cfgCard);
  }

  const opLabels = { create: '新建', update: '修改', delete: '删除' };
  for (const fd of preview.file_diffs || []) {
    const fileCard = element('section', '', 'board-diff-file');
    fileCard.dataset.diffPath = fd.path;
    const head = element('div', '', 'board-diff-file-head');
    const pathCode = document.createElement('code');
    pathCode.textContent = `$BOARD_SCRIPTS_DIR/${fd.path}`;
    const stats = element('span', '', 'board-diff-stats');
    stats.append(
      element('span', opLabels[fd.op] || fd.op, 'board-editor-pill'),
      element('span', `+${fd.added_lines || 0}`, 'board-diff-stat-add'),
      element('span', `-${fd.removed_lines || 0}`, 'board-diff-stat-del'),
    );
    head.append(pathCode, stats);

    const pre = element('div', '', 'board-diff-code');
    const lines = String(fd.unified_diff || '').split('\n');
    for (const line of lines) {
      const row = document.createElement('div');
      row.className = 'board-diff-line'
        + (line.startsWith('+++') || line.startsWith('---') ? ' is-meta'
          : line.startsWith('@@') ? ' is-hunk'
          : line.startsWith('+') ? ' is-add'
          : line.startsWith('-') ? ' is-del'
          : '');
      row.textContent = line;
      pre.append(row);
    }
    fileCard.append(head, pre);
    wrap.append(fileCard);
  }

  if (preview.dry_run?.log_excerpt) {
    const logDetails = document.createElement('details');
    logDetails.className = 'board-diff-log';
    logDetails.open = preview.dry_run.status !== 'succeeded';
    logDetails.append(element('summary', `隔离试跑日志（${preview.dry_run.status || 'unknown'}）`));
    const pre = document.createElement('pre');
    pre.textContent = preview.dry_run.log_excerpt;
    logDetails.append(pre);
    wrap.append(logDetails);
  }

  return wrap;
}

function boardEditorSection() {
  const target = current;
  const projectId = String(target.id);
  const repoFullName = target.repository?.full_name || `项目 #${projectId}`;
  const token = renderToken;
  const host = element('div', '', 'board-editor-page');
  host.dataset.testid = 'board-editor-page';
  host.dataset.projectId = projectId;

  const live = () => current === target && renderToken === token && current.section === 'board-editor' && host.isConnected !== false;

  const state = {
    loading: true,
    loadError: null,
    data: null, // GET /api/repositories/:id/board/editor
    selectedSlug: boardEditorQueryTab(location.hash),
    viewMode: 'published', // 'published' | 'dry_run' | 'diff'
    viewport: 'auto', // 'auto' | '1440' | '1024' | '768' | '390'
    pickMode: false,
    selectedRegion: null,
    activePreview: null, // BoardExtensionChangePreview from assistant
    previewSession: null, // IssuedEditorPreviewSessionView
    previewSessionKey: '', // `${slug}:${source}:${runId}:${nonceCounter}`
    previewLoading: false,
    previewError: null,
    previewErrorCode: null,
    previewNonceCounter: 0,
    frameHeight: 680,
    runningDryRun: false,
    runningPublish: false,
    flash: null,
    assistant: null,
  };

  let previewIframeEl = null;
  let sessionSeq = 0;

  function currentExtension() {
    if (!state.data?.extensions?.length || !state.selectedSlug) return null;
    return state.data.extensions.find(e => e.slug === state.selectedSlug) || null;
  }

  function postToPreviewFrame(payload) {
    if (!previewIframeEl || !previewIframeEl.contentWindow || !state.previewSession) return;
    const targetOrigin = state.previewSession.mode === 'independent_origin'
      ? state.previewSession.frame_origin
      : '*';
    try {
      previewIframeEl.contentWindow.postMessage({ ...payload, nonce: state.previewSession.nonce }, targetOrigin);
    } catch { /* ignore detached iframe */ }
  }

  const onWindowMessage = ev => {
    if (!live() || !previewIframeEl || !state.previewSession) return;
    if (ev.source !== previewIframeEl.contentWindow) return;
    const expectedOrigin = state.previewSession.mode === 'independent_origin'
      ? state.previewSession.frame_origin
      : 'null';
    if (ev.origin !== expectedOrigin) return;
    const msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.nonce !== state.previewSession.nonce) return;

    if (msg.type === 'launchpad:board-picker:ready') {
      postToPreviewFrame({ type: 'launchpad:board-picker:set-mode', active: state.pickMode });
      if (state.selectedRegion?.selector) {
        postToPreviewFrame({ type: 'launchpad:board-picker:highlight', selector: state.selectedRegion.selector });
      }
    } else if (msg.type === 'launchpad:board-picker:height') {
      const h = Number(msg.height);
      if (Number.isFinite(h) && h > 0) {
        const clamped = Math.max(520, Math.min(4000, Math.round(h + 24)));
        if (Math.abs(clamped - state.frameHeight) > 8) {
          state.frameHeight = clamped;
          if (previewIframeEl) previewIframeEl.style.height = `${clamped}px`;
        }
      }
    } else if (msg.type === 'launchpad:board-picker:selected' && msg.region && typeof msg.region === 'object') {
      state.selectedRegion = {
        block_id: typeof msg.region.block_id === 'string' && msg.region.block_id ? msg.region.block_id.slice(0, 80) : null,
        selector: String(msg.region.selector || msg.region.tag || 'section').slice(0, 240),
        tag: String(msg.region.tag || 'div').slice(0, 32),
        heading: typeof msg.region.heading === 'string' && msg.region.heading ? msg.region.heading.slice(0, 120) : null,
        breadcrumb: typeof msg.region.breadcrumb === 'string' && msg.region.breadcrumb ? msg.region.breadcrumb.slice(0, 240) : null,
        text_excerpt: typeof msg.region.text_excerpt === 'string' && msg.region.text_excerpt ? msg.region.text_excerpt.slice(0, 400) : null,
        html_snippet: typeof msg.region.html_snippet === 'string' && msg.region.html_snippet ? msg.region.html_snippet.slice(0, 600) : null,
      };
      state.pickMode = false;
      renderToolbar();
      renderNotice();
      renderViewportHeader();
      state.assistant?.syncSelection();
    } else if (msg.type === 'launchpad:board-picker:cancelled') {
      state.pickMode = false;
      renderToolbar();
      renderNotice();
    }
  };

  const onWindowKeyDown = ev => {
    if (ev.key === 'Escape' && state.pickMode && live()) {
      state.pickMode = false;
      postToPreviewFrame({ type: 'launchpad:board-picker:set-mode', active: false });
      renderToolbar();
      renderNotice();
    }
  };

  window.addEventListener('message', onWindowMessage);
  window.addEventListener('keydown', onWindowKeyDown);

  const observer = typeof MutationObserver === 'function'
    ? new MutationObserver(() => {
        if (!host.isConnected) {
          window.removeEventListener('message', onWindowMessage);
          window.removeEventListener('keydown', onWindowKeyDown);
          state.assistant?.dispose();
          observer.disconnect();
        }
      })
    : null;
  if (observer && typeof queueMicrotask === 'function') {
    queueMicrotask(() => {
      if (host.isConnected && $('project-page')) {
        observer.observe($('project-page'), { childList: true });
      }
    });
  }

  function setFlash(text, tone = 'info') {
    state.flash = text ? { text, tone } : null;
    renderNotice();
  }

  function pickDefaultViewForExt(ext) {
    if (!ext) return 'published';
    if (ext.has_published_artifact) return 'published';
    if (ext.latest_preview_run_id) return 'dry_run';
    return 'published';
  }

  async function ensurePreviewSession(forceReload = false) {
    const ext = currentExtension();
    if (!ext || state.viewMode === 'diff') {
      state.previewLoading = false;
      state.previewError = null;
      state.previewErrorCode = null;
      return;
    }
    const source = state.viewMode === 'dry_run' ? 'dry_run' : 'published';
    const runId = source === 'dry_run'
      ? (state.activePreview?.slug === ext.slug && state.activePreview?.dry_run?.preview_run_id
        ? state.activePreview.dry_run.preview_run_id
        : (ext.latest_preview_run_id || null))
      : null;

    const desiredKey = `${ext.slug}:${source}:${runId || ''}:${forceReload ? ++state.previewNonceCounter : state.previewNonceCounter}`;
    if (!forceReload && state.previewSession && state.previewSessionKey === desiredKey) {
      return;
    }

    const mySeq = ++sessionSeq;
    state.previewLoading = true;
    state.previewError = null;
    state.previewErrorCode = null;
    state.previewSession = null;
    renderCanvasPane();

    try {
      const payload = { source, ...(runId ? { run_id: runId } : {}) };
      const session = await api(
        `/api/repositories/${encodeURIComponent(projectId)}/board/extensions/${encodeURIComponent(ext.slug)}/editor-preview-session`,
        'POST',
        payload,
      );
      if (!live() || mySeq !== sessionSeq) return;
      state.previewSession = session;
      state.previewSessionKey = desiredKey;
      state.previewLoading = false;
      state.previewError = null;
      state.previewErrorCode = null;
      renderCanvasPane();
      renderToolbar();
      renderNotice();
      state.assistant?.syncSelection();
    } catch (err) {
      if (!live() || mySeq !== sessionSeq) return;
      state.previewSession = null;
      state.previewLoading = false;
      state.previewError = err;
      state.previewErrorCode = err?.code || null;
      renderCanvasPane();
      renderToolbar();
      state.assistant?.syncSelection();
    }
  }

  async function loadEditorState({ flashText = null, flashTone = 'success', preferredSlug = null, preferredView = null, forceReloadFrame = false } = {}) {
    state.loading = !state.data;
    state.loadError = null;
    try {
      const prevExt = currentExtension();
      const prevScriptsRev = state.data?.scripts_revision;
      const data = await api(`/api/repositories/${encodeURIComponent(projectId)}/board/editor`);
      if (!live()) return;
      state.data = data;
      state.loading = false;

      const list = Array.isArray(data.extensions) ? data.extensions : [];
      const wanted = preferredSlug || state.selectedSlug || boardEditorQueryTab(location.hash);
      const matched = wanted ? list.find(e => e.slug === wanted) : null;
      const nextSlug = matched ? matched.slug : (list[0]?.slug || null);
      const slugChanged = nextSlug !== state.selectedSlug;
      state.selectedSlug = nextSlug;
      boardEditorSyncUrlTab(projectId, nextSlug);

      const nextExt = currentExtension();
      if (state.activePreview) {
        const previewInvalid = !nextExt
          || nextExt.slug !== state.activePreview.slug
          || nextExt.revision !== state.activePreview.expected_revision
          || data.scripts_revision !== state.activePreview.expected_scripts_revision;
        if (previewInvalid) {
          state.activePreview = null;
          state.assistant?.notifyInvalidation(
            !nextExt
              ? '目标自定义标签页已不存在，已清除旧预览。'
              : slugChanged
                ? `已切换到标签页「${nextExt.title}」，旧标签页的变更预览已失效。`
                : '标签页或脚本版本已发生变化，旧变更预览已清除。',
          );
        }
      }
      if (prevExt && (!nextExt || prevExt.slug !== nextExt.slug)) {
        state.selectedRegion = null;
        state.pickMode = false;
      } else if (prevScriptsRev !== undefined && prevScriptsRev !== data.scripts_revision && !state.activePreview) {
        // Keep selection cleared if underlying scripts changed drastically on reload.
      }

      if (preferredView) {
        state.viewMode = preferredView;
      } else if (slugChanged || !state.previewSession) {
        state.viewMode = pickDefaultViewForExt(nextExt);
      }

      if (flashText) state.flash = { text: flashText, tone: flashTone };
      renderShell();
      if (nextExt && state.viewMode !== 'diff') {
        await ensurePreviewSession(forceReloadFrame || slugChanged);
      }
    } catch (err) {
      if (!live()) return;
      state.loading = false;
      state.loadError = err;
      renderShell();
    }
  }

  async function selectTab(slug) {
    if (!slug || slug === state.selectedSlug) return;
    state.selectedSlug = slug;
    state.selectedRegion = null;
    state.pickMode = false;
    if (state.activePreview && state.activePreview.slug !== slug) {
      state.activePreview = null;
      state.assistant?.notifyInvalidation(`已切换到标签页「${slug}」，原标签页的变更预览已失效。`);
    }
    boardEditorSyncUrlTab(projectId, slug);
    const ext = currentExtension();
    state.viewMode = pickDefaultViewForExt(ext);
    renderToolbar();
    renderNotice();
    state.assistant?.syncSelection();
    await ensurePreviewSession(true);
  }

  async function runDryRun() {
    const ext = currentExtension();
    if (!ext || !state.data?.can_configure || state.runningDryRun) return;
    state.runningDryRun = true;
    setFlash(`正在为「${ext.title}」执行隔离试跑（Dry-run，不触碰线上站点）…`, 'info');
    renderToolbar();
    try {
      const res = await api(
        `/api/repositories/${encodeURIComponent(projectId)}/board/extensions/${encodeURIComponent(ext.slug)}/runs`,
        'POST',
        { mode: 'dry_run' },
      );
      if (!live()) return;
      const run = res?.run;
      if (run?.status === 'succeeded') {
        await loadEditorState({
          flashText: `试跑预览构建成功（${run.output_files} 个文件），已加载最新试跑画面（尚未发布到线上）。`,
          flashTone: 'success',
          preferredSlug: ext.slug,
          preferredView: 'dry_run',
          forceReloadFrame: true,
        });
      } else {
        setFlash(`试跑未通过（${run?.error_code || run?.status || 'failed'}）：${run?.error_message || '请查看脚本与日志。'}`, 'error');
      }
    } catch (err) {
      if (!live()) return;
      setFlash('试跑失败：' + boardEditorErrorText(err), 'error');
    } finally {
      state.runningDryRun = false;
      if (live()) renderToolbar();
    }
  }

  async function runPublish() {
    const ext = currentExtension();
    if (!ext || !state.data?.can_configure || state.runningPublish) return;
    state.runningPublish = true;
    setFlash(`正在构建并发布「${ext.title}」到独立公开看板域名…`, 'info');
    renderToolbar();
    try {
      const res = await api(
        `/api/repositories/${encodeURIComponent(projectId)}/board/extensions/${encodeURIComponent(ext.slug)}/runs`,
        'POST',
        { mode: 'publish' },
      );
      if (!live()) return;
      const run = res?.run;
      if (run?.status === 'succeeded') {
        await loadEditorState({
          flashText: `「${ext.title}」已成功发布到公开看板（${run.output_files} 个文件）！`,
          flashTone: 'success',
          preferredSlug: ext.slug,
          preferredView: 'published',
          forceReloadFrame: true,
        });
      } else {
        setFlash(`发布未通过（${run?.error_code || run?.status || 'failed'}）：${run?.error_message || '系统已保留上次健康版本。'}`, 'error');
      }
    } catch (err) {
      if (!live()) return;
      setFlash('发布失败：' + boardEditorErrorText(err), 'error');
    } finally {
      state.runningPublish = false;
      if (live()) renderToolbar();
    }
  }

  function openDialog(title, buildBody, buildFooter) {
    const dlg = document.createElement('dialog');
    dlg.className = 'board-editor-dialog';
    const head = element('div', '', 'board-editor-dialog-head');
    head.append(element('h3', title), button('关闭', () => dlg.close(), 'quiet'));
    const body = element('div', '', 'board-editor-dialog-body');
    const foot = element('div', '', 'board-editor-dialog-foot');
    buildBody(body, dlg);
    if (buildFooter) buildFooter(foot, dlg);
    else foot.append(button('关闭', () => dlg.close(), 'quiet'));
    dlg.append(head, body, foot);
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
    return dlg;
  }

  function buildTemplateCreatorForm(onCreated) {
    const templates = state.data?.templates || [];
    const hasOrigin = Boolean(state.data?.board_origin?.origin);
    let selectedTpl = templates[0] || null;

    const box = element('div', '', 'board-template-creator');
    const cardsGrid = element('div', '', 'board-palette-grid');

    const slugInp = input('template_slug', selectedTpl?.default_slug || 'custom-overview', {
      maxLength: 32,
      placeholder: '小写字母/数字/连字符，如 quality-report',
      required: true,
    });
    const titleInp = input('template_title', selectedTpl?.default_title || '交付总览', {
      maxLength: 64,
      placeholder: '页签显示标题，如 质量报告',
      required: true,
    });
    const enabledChk = document.createElement('input');
    enabledChk.type = 'checkbox';
    enabledChk.checked = hasOrigin;
    enabledChk.disabled = !hasOrigin;
    const enabledWrap = document.createElement('label');
    enabledWrap.className = 'check';
    enabledWrap.append(
      enabledChk,
      document.createTextNode(hasOrigin
        ? '创建后启用该自定义标签页'
        : '未配置独立公开看板域名，先以停用草稿创建（可立即试跑预览）'),
    );

    const errEl = element('p', '', 'view-error');
    errEl.setAttribute('role', 'alert');

    const renderTemplateCards = () => {
      cardsGrid.replaceChildren();
      for (const tpl of templates) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'board-palette-item quiet' + (selectedTpl?.id === tpl.id ? ' is-selected' : '');
        btn.dataset.testid = `board-template-card-${tpl.id}`;
        btn.append(element('strong', tpl.name), element('span', tpl.description));
        btn.addEventListener('click', () => {
          selectedTpl = tpl;
          slugInp.value = tpl.default_slug;
          titleInp.value = tpl.default_title;
          renderTemplateCards();
        });
        cardsGrid.append(btn);
      }
    };
    renderTemplateCards();

    const row = element('div', '', 'board-inspector-grid');
    row.append(field('标签 Slug（URL 标识符）', slugInp), field('标签显示标题', titleInp));

    const createBtn = button('从模板创建自定义标签页', async () => {
      if (!selectedTpl) return;
      errEl.textContent = '';
      const slug = slugInp.value.trim().toLowerCase();
      const title = titleInp.value.trim();
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(slug) || ['overview', 'issues', 'prs', 'ci'].includes(slug)) {
        errEl.textContent = 'Slug 格式无效：仅允许小写字母、数字和连字符，且不能与内置页签重名。';
        slugInp.focus();
        return;
      }
      if (!title || title.length > 64) {
        errEl.textContent = '请填写 1–64 字符的标签显示标题。';
        titleInp.focus();
        return;
      }
      createBtn.disabled = true;
      try {
        const created = await api(`/api/repositories/${encodeURIComponent(projectId)}/board/editor/from-template`, 'POST', {
          template_id: selectedTpl.id,
          slug,
          title,
          enabled: enabledChk.checked,
        });
        if (!live()) return;
        // Automatically run an initial dry-run so the user immediately sees the real rendered page when computer is ready.
        let dryRunMsg = '';
        let initialView = 'published';
        try {
          const runRes = await api(
            `/api/repositories/${encodeURIComponent(projectId)}/board/extensions/${encodeURIComponent(slug)}/runs`,
            'POST',
            { mode: 'dry_run' },
          );
          if (runRes?.run?.status === 'succeeded') {
            dryRunMsg = '并已完成首次试跑预览（尚未发布到线上）';
            initialView = 'dry_run';
          }
        } catch { /* project computer may not be running yet; still open the newly created tab */ }
        await onCreated(created, dryRunMsg, initialView);
      } catch (err) {
        if (!live()) return;
        errEl.textContent = boardEditorErrorText(err);
        createBtn.disabled = false;
      }
    }, 'btn-primary');
    createBtn.dataset.testid = 'board-template-create-btn';

    box.append(cardsGrid, row, enabledWrap, errEl, element('div', '', 'actions'));
    box.lastChild.append(createBtn);
    return box;
  }

  function openNewTabModal() {
    if (!state.data?.can_configure) return;
    openDialog('新建自定义静态标签页（内置响应式起手模板）', (body, dlg) => {
      body.append(
        note('将在 $BOARD_SCRIPTS_DIR/<slug>/build.mjs 写入零依赖响应式构建脚本（遵循 LaunchPad 令牌、含 data-board-block 语义标记、读取真实看板快照与 $BOARD_DATA_DIR，绝不填假数据），并创建标准 public_board_extensions 记录。'),
        buildTemplateCreatorForm(async (created, dryRunMsg, initialView) => {
          dlg.close();
          await loadEditorState({
            flashText: `已创建自定义标签页「${created.extension.title}」（脚本 ${created.script.path}）${dryRunMsg}。`,
            flashTone: 'success',
            preferredSlug: created.extension.slug,
            preferredView: initialView,
            forceReloadFrame: true,
          });
        }),
      );
    });
  }

  function openScriptsAndConfigModal() {
    const ext = currentExtension();
    if (!ext) return;
    const canConfigure = state.data?.can_configure === true;
    openDialog(`脚本与配置 · ${ext.title} (${ext.slug})`, body => {
      body.append(facts([
        ['标签标识符（Slug）', element('code', ext.slug)],
        ['状态', ext.enabled ? '已启用' : '已停用'],
        ['版本 / 脚本版本', `标签 r${ext.revision} · 脚本目录 r${state.data.scripts_revision}`],
        ['构建命令', element('code', ext.command)],
        ['产物目录', element('code', ext.output_dir ? `$BOARD_REPO_DIR/${ext.output_dir}` : '$BOARD_OUT_DIR')],
        ['路由模式', ext.routing_mode === 'spa' ? 'SPA 回退' : '静态多页'],
        ['构建触发', typeof boardExtensionTriggerSummary === 'function' ? boardExtensionTriggerSummary(ext.triggers) : '—'],
      ]));

      const settingsLink = element('a', '在「看板设置」中编辑高级触发器与窄授权 →', 'button-link quiet');
      settingsLink.href = `#/projects/${encodeURIComponent(projectId)}/integrations?tab=board`;
      body.append(settingsLink);

      if (!canConfigure) {
        body.append(note('当前账号无项目配置权限，无法查看或编辑 $BOARD_SCRIPTS_DIR 源码脚本。'));
        return;
      }

      const scriptsSlot = element('div', '', 'board-scripts-modal-slot');
      scriptsSlot.append(element('p', '正在读取 $BOARD_SCRIPTS_DIR 脚本列表…', 'muted'));
      body.append(element('h4', '项目看板脚本（$BOARD_SCRIPTS_DIR）'), scriptsSlot);

      const loadScriptsList = async () => {
        try {
          const res = await api(`/api/repositories/${encodeURIComponent(projectId)}/board/scripts`);
          const files = res?.files || [];
          scriptsSlot.replaceChildren();
          if (!files.length) {
            scriptsSlot.append(element('p', '当前项目脚本目录为空。', 'muted'));
            return;
          }
          for (const f of files) {
            const card = element('div', '', 'board-step-card');
            const head = element('div', '', 'board-step-head');
            head.append(element('code', f.path), element('span', `${f.bytes} B${f.executable ? ' · +x' : ''}`, 'muted'));
            const editBtn = button('查看 / 编辑', async () => {
              editBtn.disabled = true;
              try {
                const detail = await api(`/api/repositories/${encodeURIComponent(projectId)}/board/scripts?path=${encodeURIComponent(f.path)}`);
                const script = detail?.script;
                if (!script) return;
                scriptsSlot.replaceChildren();
                const ta = textarea('script_edit_content', script.content || '', { rows: 14, spellcheck: false });
                ta.className = 'board-ext-code-area';
                const errP = element('p', '', 'view-error');
                const saveScriptBtn = button('保存脚本', async () => {
                  saveScriptBtn.disabled = true;
                  errP.textContent = '';
                  try {
                    await api(`/api/repositories/${encodeURIComponent(projectId)}/board/scripts`, 'PUT', {
                      path: script.path,
                      content: ta.value,
                      encoding: script.encoding || 'utf8',
                      executable: Boolean(script.executable),
                    });
                    await loadEditorState({
                      flashText: `已保存脚本 ${script.path}，可点击「试跑预览（Dry-run）」查看效果。`,
                      flashTone: 'success',
                      preferredSlug: ext.slug,
                    });
                    await loadScriptsList();
                  } catch (err) {
                    errP.textContent = boardEditorErrorText(err);
                    saveScriptBtn.disabled = false;
                  }
                }, 'btn-primary');
                const acts = element('div', '', 'actions');
                acts.append(button('返回文件列表', () => { void loadScriptsList(); }, 'quiet'), saveScriptBtn);
                scriptsSlot.append(element('p', `正在编辑：$BOARD_SCRIPTS_DIR/${script.path}`, 'muted'), ta, errP, acts);
              } catch (err) {
                editBtn.disabled = false;
                scriptsSlot.prepend(element('p', boardEditorErrorText(err), 'view-error'));
              }
            }, 'quiet');
            card.append(head, editBtn);
            scriptsSlot.append(card);
          }
        } catch (err) {
          scriptsSlot.replaceChildren(element('p', '读取脚本失败：' + boardEditorErrorText(err), 'view-error'));
        }
      };
      void loadScriptsList();
    });
  }

  function openAiRefreshModal() {
    const ext = currentExtension();
    if (!ext) return;
    const canConfigure = state.data?.can_configure === true;
    const mgmtRead = (operation, args = {}) => api('/api/management/query', 'POST', {
      operation,
      target: { project_id: projectId },
      arguments: args,
    });

    openDialog(`AI 刷新配置 · ${ext.title} (${ext.slug})`, body => {
      body.append(element('p', '正在读取该标签页关联的原生 AI 数据回写规则、事件触发器与定时任务…', 'muted'));

      const renderModal = async (flashMsg = '') => {
        try {
          const [rulesRes, triggersRes, schedulesRes] = await Promise.all([
            canConfigure
              ? api(`/api/repositories/${encodeURIComponent(projectId)}/board/task-data-rules`).catch(() => ({ rules: [] }))
              : Promise.resolve({ rules: [] }),
            mgmtRead('list_event_triggers', { limit: 50 }).catch(() => ({ triggers: [], revision: null })),
            mgmtRead('list_schedules', {}).catch(() => ({ schedules: [], revision: null })),
          ]);
          const rules = Array.isArray(rulesRes?.rules) ? rulesRes.rules : [];
          const boundRules = rules.filter(r => Array.isArray(r.trigger_extensions) && r.trigger_extensions.includes(ext.slug));
          const boundRuleIds = new Set(boundRules.map(r => r.id));
          const triggers = Array.isArray(triggersRes?.triggers) ? triggersRes.triggers : [];
          const relatedTriggers = triggers.filter(tr => {
            const writes = tr.spec?.task?.writes || [];
            const rids = tr.spec?.task?.board_data_rule_ids || [];
            return writes.includes('board_data') || rids.some(id => boundRuleIds.has(id));
          });
          const schedules = (Array.isArray(schedulesRes?.schedules) ? schedulesRes.schedules : []).filter(s => s.state !== 'deleted');
          const projectRevision = triggersRes?.revision || schedulesRes?.revision || null;

          body.replaceChildren();
          body.append(note(`本弹窗直接管理 LaunchPad 既有原生能力，不引入任何独立步骤表：① AI 任务受控写入规则（public_board_task_data_rules，写入 $BOARD_DATA_DIR 后经 write_board_data 自动触发标签「${ext.slug}」重建）；② 事件触发器（workflow_run / workflow_job / board_data.uploaded）；③ 项目定时任务（schedules）。`));
          if (flashMsg) {
            const fp = element('p', flashMsg, 'view-success flash');
            fp.setAttribute('role', 'status');
            body.append(fp);
          }

          // Section 1: public_board_task_data_rules
          const sec1 = element('section', '', 'board-ai-refresh-section');
          sec1.dataset.testid = 'board-ai-refresh-rules';
          sec1.append(element('h4', `1. AI 数据回写规则（绑定 ${ext.slug}：${boundRules.length} 条 / 项目共 ${rules.length} 条）`));
          if (!canConfigure) {
            sec1.append(note('当前为只读模式，仅具备项目配置权限的管理员可查看和配置 AI 数据写入规则。'));
          } else {
            if (!boundRules.length) {
              sec1.append(element('p', `尚无规则在 trigger_extensions 中绑定「${ext.slug}」。新建规则后，持有 board_data 窄写权限的 AI 任务写入 $BOARD_DATA_DIR 将自动触发本标签重建。`, 'muted'));
            }
            for (const rule of rules) {
              const isBound = boundRuleIds.has(rule.id);
              const rc = element('div', '', 'board-step-card');
              const rh = element('div', '', 'board-step-head');
              rh.append(
                element('strong', `${rule.name} (${rule.path_prefix}/)`),
                element('span', isBound ? `已绑定 ${ext.slug}` : '未绑定当前标签', `board-editor-pill ${isBound ? 'is-good' : ''}`),
              );
              rc.append(
                rh,
                element('p', `扩展名：${(rule.allowed_extensions || []).join(', ')} · 自动重建标签：${(rule.trigger_extensions || []).join(', ') || '无'}`, 'muted'),
              );
              const rActs = element('div', '', 'actions');
              rActs.append(button(isBound ? `解除绑定 ${ext.slug}` : `绑定到 ${ext.slug}`, async () => {
                const nextSlugs = isBound
                  ? (rule.trigger_extensions || []).filter(s => s !== ext.slug)
                  : [...new Set([...(rule.trigger_extensions || []), ext.slug])];
                await api(`/api/repositories/${encodeURIComponent(projectId)}/board/task-data-rules/${encodeURIComponent(rule.id)}`, 'PUT', {
                  trigger_extensions: nextSlugs,
                });
                await renderModal(isBound ? `已将规则「${rule.name}」与 ${ext.slug} 解绑。` : `已将规则「${rule.name}」绑定到 ${ext.slug}。`);
              }, 'quiet'));
              rc.append(rActs);
              sec1.append(rc);
            }

            // Inline create rule form bound to current slug
            const ruleForm = document.createElement('form');
            ruleForm.className = 'board-step-card';
            ruleForm.append(element('strong', `+ 新建绑定「${ext.slug}」的 AI 写入规则`));
            const rName = input('rule_name', `${ext.title} AI 数据写入`, { maxLength: 80, required: true });
            const rPrefix = input('rule_prefix', `ai-board/${ext.slug}`, { maxLength: 180, required: true, placeholder: `例如 ai-board/${ext.slug}` });
            const rGrid = element('div', '', 'board-inspector-grid');
            rGrid.append(field('规则名称', rName), field('允许写入目录前缀（$BOARD_DATA_DIR 下）', rPrefix));
            const rErr = element('p', '', 'view-error');
            const rSubmit = element('button', '创建写入规则', 'btn-secondary');
            rSubmit.type = 'submit';
            rSubmit.dataset.testid = 'board-ai-refresh-create-rule';
            ruleForm.append(rGrid, rErr, rSubmit);
            ruleForm.addEventListener('submit', async ev => {
              ev.preventDefault();
              rErr.textContent = '';
              rSubmit.disabled = true;
              try {
                await api(`/api/repositories/${encodeURIComponent(projectId)}/board/task-data-rules`, 'POST', {
                  name: rName.value.trim(),
                  enabled: true,
                  path_prefix: rPrefix.value.trim(),
                  allow_overwrite: true,
                  allowed_extensions: ['.json', '.md', '.txt'],
                  trigger_extensions: [ext.slug],
                });
                await renderModal(`已创建 AI 数据写入规则并绑定自动重建标签「${ext.slug}」。`);
              } catch (err) {
                rErr.textContent = boardEditorErrorText(err);
                rSubmit.disabled = false;
              }
            });
            sec1.append(ruleForm);
          }
          body.append(sec1);

          // Section 2: project_event_triggers (workflow_run / workflow_job / board_data.uploaded)
          const sec2 = element('section', '', 'board-ai-refresh-section');
          sec2.dataset.testid = 'board-ai-refresh-triggers';
          sec2.append(element('h4', `2. 事件触发 AI 刷新任务（workflow_run / workflow_job / board_data.uploaded · 相关 ${relatedTriggers.length} 条）`));
          if (!relatedTriggers.length) {
            sec2.append(element('p', '暂无绑定 board_data 写入的事件触发器。', 'muted'));
          } else {
            for (const tr of relatedTriggers) {
              const tc = element('div', '', 'board-step-card');
              const th = element('div', '', 'board-step-head');
              th.append(
                element('strong', tr.spec?.name || tr.id),
                element('span', `${tr.spec?.event || 'event'} · ${tr.state}`, `board-editor-pill ${tr.state === 'active' ? 'is-good' : ''}`),
              );
              tc.append(th, element('p', `指令：${String(tr.spec?.task?.instruction || '').slice(0, 180)}`, 'muted'));
              sec2.append(tc);
            }
          }
          if (canConfigure && boundRules.length && projectRevision) {
            const trForm = document.createElement('form');
            trForm.className = 'board-step-card';
            trForm.append(element('strong', '+ 新建事件触发 AI 刷新任务（writes: ["board_data"]）'));
            const tName = input('trig_name', `${ext.title} 事件刷新`, { maxLength: 100, required: true });
            const tEv = document.createElement('select');
            [['workflow_run', 'workflow_run（Actions 工作流完成后）'], ['workflow_job', 'workflow_job（Actions 作业完成后）'], ['board_data.uploaded', 'board_data.uploaded（OIDC 数据上传后）']].forEach(([v, l]) => tEv.add(new Option(l, v)));
            const tFilter = input('trig_filter', '', { placeholder: '工作流路径（如 .github/workflows/ci.yml）或数据前缀（如 ci-metrics）' });
            const tRuleSel = document.createElement('select');
            boundRules.forEach(r => tRuleSel.add(new Option(`${r.name} (${r.path_prefix}/)`, r.id)));
            const tInstr = textarea('trig_instr', `读取最新运行或数据事实，输出结构化诊断结果并通过 write_board_data 写入 ${boundRules[0].path_prefix}/latest.json。`, { rows: 3 });
            const tErr = element('p', '', 'view-error');
            const tBtn = element('button', '创建事件触发器', 'btn-secondary');
            tBtn.type = 'submit';
            tBtn.dataset.testid = 'board-ai-refresh-create-trigger';
            const tg = element('div', '', 'board-inspector-grid');
            tg.append(field('触发器名称', tName), field('事件来源', tEv), field('过滤条件（工作流或目录前缀）', tFilter), field('绑定写入规则', tRuleSel));
            trForm.append(tg, field('AI 分析指令', tInstr), tErr, tBtn);
            trForm.addEventListener('submit', async ev => {
              ev.preventDefault();
              tErr.textContent = '';
              tBtn.disabled = true;
              try {
                const eventKind = tEv.value;
                const filterVal = tFilter.value.trim();
                const filters = eventKind === 'board_data.uploaded'
                  ? { ...(filterVal ? { path_prefix: filterVal } : {}), sources: ['oidc'] }
                  : { action: 'completed', ...(filterVal ? { workflow: filterVal } : {}) };
                const key = `board-editor-trig:${Date.now()}:${Math.random().toString(16).slice(2, 8)}`;
                const receipt = await api('/api/management/commands', 'POST', {
                  operation: 'event_trigger.save',
                  target: { project_id: projectId },
                  expected_revision: projectRevision,
                  idempotency_key: key,
                  source_conversation: 'console:board-editor',
                  source_message: key,
                  arguments: {
                    name: tName.value.trim(),
                    enabled: true,
                    event: eventKind,
                    actor_id: 'auto',
                    owner_id: 'self',
                    maintainer_id: 'self',
                    filters,
                    guardrails: { exclude_bot_dispatched: true, cooldown_ms: 300000, max_runs_per_day: 20, concurrency: 1, overlap_policy: 'skip' },
                    task: {
                      instruction: tInstr.value.trim(),
                      writes: ['board_data'],
                      board_data_rule_ids: [tRuleSel.value],
                    },
                  },
                });
                if (receipt?.state !== 'succeeded') {
                  throw Object.assign(new Error(receipt?.result?.error || '创建失败'), { code: receipt?.result?.error });
                }
                await renderModal(`已创建 ${eventKind} 事件触发器并绑定写入规则。`);
              } catch (err) {
                tErr.textContent = boardEditorErrorText(err);
                tBtn.disabled = false;
              }
            });
            sec2.append(trForm);
          }
          body.append(sec2);

          // Section 3: schedules
          const sec3 = element('section', '', 'board-ai-refresh-section');
          sec3.dataset.testid = 'board-ai-refresh-schedules';
          sec3.append(element('h4', `3. 关联项目定时任务（schedules · 共 ${schedules.length} 条）`));
          if (!schedules.length) {
            sec3.append(element('p', '当前项目暂无启用的定时任务，可在「项目设置 → 定时与通知」创建按 Cron 定期刷新数据的计划。', 'muted'));
          } else {
            for (const sc of schedules.slice(0, 8)) {
              const scCard = element('div', '', 'board-step-card');
              const scHead = element('div', '', 'board-step-head');
              scHead.append(
                element('strong', sc.spec?.name || sc.id),
                element('span', `${sc.spec?.cron || 'interval'} (${sc.spec?.timezone || 'UTC'}) · ${sc.state}`, `board-editor-pill ${sc.state === 'active' ? 'is-good' : ''}`),
              );
              scCard.append(scHead);
              sec3.append(scCard);
            }
          }
          const schedLink = element('a', '前往「项目设置 → 定时与通知」管理全部定时任务与事件触发器 →', 'button-link quiet');
          schedLink.href = `#/projects/${encodeURIComponent(projectId)}/schedules`;
          sec3.append(schedLink);
          body.append(sec3);
        } catch (err) {
          body.replaceChildren(element('p', '读取 AI 刷新配置失败：' + boardEditorErrorText(err), 'view-error'));
        }
      };

      void renderModal();
    });
  }

  const toolbarSlot = element('div', '');
  const noticeSlot = element('div', '');
  const bodySlot = element('div', '');
  host.append(toolbarSlot, noticeSlot, bodySlot);

  let canvasPaneEl = null;
  let viewportLabelEl = null;

  function renderNotice() {
    noticeSlot.replaceChildren();
    if (state.data && !state.data.can_configure) {
      const ro = element('div', '当前账号为只读模式：可切换真实自定义标签页与多分辨率视口、点选区块并与右侧助手沟通，不能保存脚本、应用变更或发布。', 'board-editor-notice-bar');
      ro.dataset.testid = 'board-editor-readonly-banner';
      noticeSlot.append(ro);
    }
    if (state.pickMode) {
      const pickBar = element('div', '', 'board-editor-notice-bar');
      pickBar.dataset.testid = 'board-editor-pick-banner';
      pickBar.append(
        element('span', '区域选择模式已开启：请在左侧真实看板页面中悬停并点击目标区块（按 Esc 或再次点击退出选择，退出后立即恢复页面原生交互）。'),
        button('退出选择', () => {
          state.pickMode = false;
          postToPreviewFrame({ type: 'launchpad:board-picker:set-mode', active: false });
          renderToolbar();
          renderNotice();
        }, 'quiet'),
      );
      noticeSlot.append(pickBar);
    }
    const ext = currentExtension();
    if (ext && state.viewMode === 'dry_run' && state.previewSession) {
      const isAssistantDryRun = Boolean(
        state.activePreview
        && state.activePreview.slug === ext.slug
        && state.activePreview.dry_run?.preview_run_id === state.previewSession.run_id,
      );
      const dryBar = element('div', '', 'board-editor-notice-bar is-warn');
      dryBar.dataset.testid = 'board-editor-dryrun-banner';
      dryBar.append(element('span', isAssistantDryRun
        ? `当前展示为助手建议改动「${state.activePreview.summary}」的隔离试跑画面（尚未保存或发布），请在右侧确认保存或发布。`
        : '当前展示为试跑预览产物（Dry-run，尚未发布到线上公开看板）。'));
      if (!isAssistantDryRun && state.data?.can_configure) {
        const pubBtn = button(state.runningPublish ? '发布中…' : '发布到公开看板', () => { void runPublish(); }, 'btn-primary');
        pubBtn.disabled = state.runningPublish || !state.data.board_origin?.origin || !state.data.board?.enabled || !ext.enabled;
        dryBar.append(pubBtn);
      }
      noticeSlot.append(dryBar);
    }
    if (state.activePreview && state.viewMode !== 'dry_run') {
      const prevBar = element('div', '', 'board-editor-notice-bar is-warn');
      prevBar.dataset.testid = 'board-editor-preview-banner';
      const acts = element('div', '', 'actions');
      if (state.viewMode !== 'diff') {
        acts.append(button('查看变更 Diff', () => { state.viewMode = 'diff'; renderCanvasPane(); renderToolbar(); renderNotice(); }, 'quiet'));
      }
      if (state.activePreview.dry_run?.preview_run_id) {
        acts.append(button('查看试跑画面', () => {
          state.viewMode = 'dry_run';
          void ensurePreviewSession(true);
        }, 'quiet'));
      }
      prevBar.append(
        element('span', `有待确认的助手变更预览：「${state.activePreview.summary}」（尚未写入 $BOARD_SCRIPTS_DIR 或标签配置）。`),
        acts,
      );
      noticeSlot.append(prevBar);
    }
    if (state.flash) {
      const cls = state.flash.tone === 'error' ? 'is-error' : state.flash.tone === 'success' ? 'is-success' : state.flash.tone === 'warn' ? 'is-warn' : '';
      const bar = element('div', state.flash.text, `board-editor-notice-bar ${cls}`);
      bar.setAttribute('role', state.flash.tone === 'error' ? 'alert' : 'status');
      bar.dataset.testid = 'board-editor-flash';
      noticeSlot.append(bar);
    }
  }

  function renderToolbar() {
    if (!state.data) {
      toolbarSlot.replaceChildren();
      return;
    }
    const extensions = state.data.extensions || [];
    const ext = currentExtension();
    const canConfigure = state.data.can_configure === true;
    const hasOrigin = Boolean(state.data.board_origin?.origin);
    const boardEnabled = Boolean(state.data.board?.enabled);

    const bar = element('div', '', 'board-editor-toolbar');
    bar.dataset.testid = 'board-editor-toolbar';

    // Left: back link + tab selector + status pills + new tab button
    const left = element('div', '', 'board-editor-toolbar-group');
    const back = element('a', '← 看板设置', 'button-link quiet');
    back.href = `#/projects/${encodeURIComponent(projectId)}/integrations?tab=board`;
    left.append(back);

    if (extensions.length) {
      const sel = document.createElement('select');
      sel.className = 'board-editor-tab-select';
      sel.setAttribute('aria-label', '选择自定义标签页');
      sel.dataset.testid = 'board-editor-tab-select';
      for (const item of extensions) {
        const statusSuffix = !item.enabled ? '（已停用）' : item.has_published_artifact ? '（已发布）' : '（未发布）';
        sel.add(new Option(`${item.title} (${item.slug}) ${statusSuffix}`, item.slug));
      }
      sel.value = ext?.slug || extensions[0].slug;
      sel.addEventListener('change', () => { void selectTab(sel.value); });
      left.append(sel);
    }

    if (ext) {
      const pubPill = element(
        'span',
        !ext.enabled ? '已停用' : ext.has_published_artifact ? '线上已发布' : '尚未发布',
        `board-editor-pill ${!ext.enabled ? '' : ext.has_published_artifact ? 'is-good' : 'is-warn'}`,
      );
      const revPill = element('span', `标签 r${ext.revision} · 脚本 r${state.data.scripts_revision}`, 'board-editor-pill is-info');
      left.append(pubPill, revPill);
    }

    if (canConfigure) {
      const newBtn = button('+ 新建标签页', openNewTabModal, 'quiet');
      newBtn.dataset.testid = 'board-editor-new-tab-btn';
      left.append(newBtn);
    }

    // Center: view switcher (Published / Dry-run / Diff) + viewport switcher + Picker toggle
    const center = element('div', '', 'board-editor-toolbar-group');
    if (ext) {
      const viewSeg = element('div', '', 'board-editor-seg');
      viewSeg.setAttribute('role', 'group');
      viewSeg.setAttribute('aria-label', '预览视图切换');
      for (const [m, label, tid] of [
        ['published', '线上版本', 'board-view-published'],
        ['dry_run', '试跑预览', 'board-view-dry-run'],
        ['diff', '变更 Diff', 'board-view-diff'],
      ]) {
        const b = button(label, () => {
          state.viewMode = m;
          if (m === 'diff') {
            state.pickMode = false;
            renderToolbar();
            renderNotice();
            renderCanvasPane();
          } else {
            renderToolbar();
            renderNotice();
            void ensurePreviewSession(false);
          }
        }, state.viewMode === m ? 'quiet is-active' : 'quiet');
        b.setAttribute('aria-pressed', state.viewMode === m ? 'true' : 'false');
        b.dataset.testid = tid;
        viewSeg.append(b);
      }

      const vpSeg = element('div', '', 'board-editor-seg');
      vpSeg.setAttribute('role', 'group');
      vpSeg.setAttribute('aria-label', '多分辨率视口预览');
      vpSeg.dataset.testid = 'board-editor-viewport-switcher';
      for (const [key, label] of [['auto', '自适应'], ['1440', '1440px'], ['1024', '1024px'], ['768', '768px'], ['390', '390px']]) {
        const b = button(label, () => {
          state.viewport = key;
          const frame = canvasPaneEl?.querySelector('.board-editor-viewport-frame');
          if (frame) frame.dataset.viewport = key;
          renderViewportHeader();
          renderToolbar();
        }, state.viewport === key ? 'quiet is-active' : 'quiet');
        b.setAttribute('aria-pressed', state.viewport === key ? 'true' : 'false');
        b.dataset.testid = `board-viewport-${key}`;
        vpSeg.append(b);
      }

      const canPick = state.viewMode !== 'diff' && Boolean(state.previewSession);
      const pickBtn = button(state.pickMode ? '退出选择区域' : '选择区域', () => {
        if (!canPick) return;
        state.pickMode = !state.pickMode;
        postToPreviewFrame({ type: 'launchpad:board-picker:set-mode', active: state.pickMode });
        renderToolbar();
        renderNotice();
      }, 'quiet board-editor-pick-btn' + (state.pickMode ? ' is-active' : ''));
      pickBtn.disabled = !canPick;
      pickBtn.setAttribute('aria-pressed', state.pickMode ? 'true' : 'false');
      pickBtn.dataset.testid = 'board-editor-pick-toggle';

      center.append(viewSeg, vpSeg, pickBtn);
    }

    // Right: Dry-run / Publish / Scripts / AI Refresh / Live Public Link
    const right = element('div', '', 'board-editor-toolbar-group');
    if (ext) {
      if (canConfigure) {
        const dryBtn = button(state.runningDryRun ? '试跑中…' : '试跑预览', () => { void runDryRun(); }, 'btn-secondary');
        dryBtn.disabled = state.runningDryRun || state.runningPublish;
        dryBtn.dataset.testid = 'board-editor-dry-run';

        const pubBtn = button(state.runningPublish ? '发布中…' : '发布到公开看板', () => { void runPublish(); }, 'btn-primary');
        pubBtn.disabled = state.runningPublish || state.runningDryRun || !hasOrigin || !boardEnabled || !ext.enabled;
        if (!hasOrigin) pubBtn.title = '需先由超级管理员配置独立公开看板域名';
        else if (!boardEnabled) pubBtn.title = '请先在公开看板设置中开启本项目公开看板';
        else if (!ext.enabled) pubBtn.title = '请先启用该自定义标签页';
        pubBtn.dataset.testid = 'board-editor-publish';

        right.append(dryBtn, pubBtn);
      }

      const scriptsBtn = button('脚本与配置', openScriptsAndConfigModal, 'quiet');
      scriptsBtn.dataset.testid = 'board-editor-scripts-btn';
      const aiBtn = button('AI 刷新配置', openAiRefreshModal, 'quiet');
      aiBtn.dataset.testid = 'board-editor-ai-refresh-btn';
      right.append(scriptsBtn, aiBtn);

      if (ext.public_tab_url && ext.enabled && ext.has_published_artifact) {
        const openLive = link(ext.public_tab_url, '查看托管公开页 ↗', 'button-link quiet');
        openLive.dataset.testid = 'board-editor-open-public';
        right.append(openLive);
      }
    }

    bar.append(left, center, right);
    toolbarSlot.replaceChildren(bar);
  }

  function renderViewportHeader() {
    if (!viewportLabelEl) return;
    const vpNames = { auto: '自适应视口', '1440': '宽屏桌面 1440px', '1024': '常规笔记本 1024px', '768': '平板 768px', '390': '手机 390px' };
    const modeDesc = state.viewMode === 'diff'
      ? '变更 Diff 对比视图'
      : state.previewSession?.mode === 'independent_origin'
        ? '独立公开看板域名跨源隔离预览（零控制台 Cookie）'
        : state.previewSession?.mode === 'sandbox_degraded'
          ? '不透明源沙箱降级预览（sandbox="allow-scripts"，零 Cookie / API 权限）'
          : '真实静态站预览画布';
    const selText = state.selectedRegion
      ? `已选区域：${state.selectedRegion.heading || state.selectedRegion.block_id || state.selectedRegion.selector}`
      : '点击「选择区域」可在页面上点选任意区块交给右侧助手';
    const leftSpan = document.createElement('span');
    leftSpan.textContent = `${vpNames[state.viewport] || state.viewport} · ${modeDesc}`;
    const rightSpan = document.createElement('span');
    rightSpan.textContent = selText;
    viewportLabelEl.replaceChildren(leftSpan, rightSpan);
  }

  function renderCanvasPane() {
    if (!canvasPaneEl || !state.data) return;
    canvasPaneEl.replaceChildren();
    previewIframeEl = null;
    viewportLabelEl = null;

    const ext = currentExtension();
    const canConfigure = state.data.can_configure === true;

    // Empty state: project has NO custom static-site tabs yet (NO fake data!).
    if (!ext) {
      const emptyCard = element('section', '', 'card board-editor-empty');
      emptyCard.dataset.testid = 'board-editor-empty-state';
      emptyCard.append(
        element('h2', '当前项目尚未创建自定义静态标签页'),
        note('托管公开看板目前仅展示内置 4 页签（总览 / Issue / PR / CI）。可视化看板编辑器直接编辑托管站上的真实自定义静态站标签页（public_board_extensions），不展示虚假示例数据。'),
      );
      if (state.data.board?.enabled && state.data.board?.url) {
        const liveWrap = element('div', '', 'actions');
        const liveLink = link(state.data.board.url, '打开托管公开看板（内置 4 页签）↗', 'button-link btn-secondary');
        liveLink.dataset.testid = 'board-editor-empty-open-builtin';
        liveWrap.append(liveLink);
        emptyCard.append(liveWrap);
      }
      if (canConfigure) {
        emptyCard.append(
          element('h3', '从内置响应式起手模板一键创建（零假数据）'),
          note('模板会向 $BOARD_SCRIPTS_DIR/<slug>/build.mjs 写入零依赖响应式构建脚本（遵循 LaunchPad 令牌、带 data-board-block 语义标记、读取真实快照与 $BOARD_DATA_DIR）并注册标准自定义标签页。'),
          buildTemplateCreatorForm(async (created, dryRunMsg, initialView) => {
            await loadEditorState({
              flashText: `已创建自定义标签页「${created.extension.title}」（脚本 ${created.script.path}）${dryRunMsg}。`,
              flashTone: 'success',
              preferredSlug: created.extension.slug,
              preferredView: initialView,
              forceReloadFrame: true,
            });
          }),
        );
      } else {
        emptyCard.append(note('请联系项目管理员创建自定义静态标签页，或前往「看板设置」查看当前内置页签配置。'));
      }
      canvasPaneEl.append(emptyCard);
      return;
    }

    const shell = element('div', '', 'board-editor-canvas-shell');
    const frame = element('div', '', 'board-editor-viewport-frame');
    frame.dataset.viewport = state.viewport;
    frame.dataset.testid = 'board-editor-viewport-frame';

    viewportLabelEl = element('div', '', 'board-editor-viewport-label');
    renderViewportHeader();
    frame.append(viewportLabelEl);

    if (state.viewMode === 'diff') {
      frame.append(renderUnifiedDiffDom(state.activePreview));
    } else if (state.previewLoading) {
      const box = element('div', '', 'board-editor-frame-placeholder');
      box.append(consoleState('正在签发隔离预览会话', `正在加载「${ext.title}」的真实静态站页面…`, { tone: 'loading' }));
      frame.append(box);
    } else if (state.previewError || !state.previewSession) {
      const box = element('div', '', 'board-editor-frame-placeholder');
      const code = state.previewErrorCode;
      const isMissingPublished = code === 'board_extension_not_published';
      const isMissingDryRun = code === 'board_extension_preview_not_found';
      const title = isMissingPublished
        ? `「${ext.title}」尚未发布到公开看板`
        : isMissingDryRun
          ? `「${ext.title}」尚无试跑预览产物`
          : '无法加载预览页面';
      const desc = isMissingPublished
        ? '该自定义标签页还没有线上已发布静态产物。你可以先执行一次「试跑预览（Dry-run）」查看真实渲染效果，确认无误后再发布上线。'
        : isMissingDryRun
          ? '点击「试跑预览（Dry-run）」在项目电脑隔离工作区运行构建脚本并生成预览画面（不会改动线上站点）。'
          : boardEditorErrorText(state.previewError);
      const stateEl = consoleState(title, desc, { tone: isMissingPublished || isMissingDryRun ? 'neutral' : 'error' });
      const actRow = element('div', '', 'actions');
      if (canConfigure) {
        const dryAction = button('立即试跑预览（Dry-run）', () => { void runDryRun(); }, 'btn-primary');
        dryAction.dataset.testid = 'board-editor-placeholder-dryrun';
        actRow.append(dryAction);
        if (isMissingPublished && ext.latest_preview_run_id) {
          actRow.append(button('查看最近一次试跑预览', () => {
            state.viewMode = 'dry_run';
            void ensurePreviewSession(true);
          }, 'btn-secondary'));
        }
      } else if (isMissingPublished && ext.latest_preview_run_id) {
        actRow.append(button('查看最近一次试跑预览', () => {
          state.viewMode = 'dry_run';
          void ensurePreviewSession(true);
        }, 'btn-secondary'));
      }
      box.append(stateEl, actRow);
      frame.append(box);
    } else {
      const iframe = document.createElement('iframe');
      iframe.className = 'board-editor-preview-frame';
      iframe.dataset.testid = 'board-editor-preview-iframe';
      iframe.dataset.previewMode = state.previewSession.mode;
      iframe.dataset.previewSource = state.previewSession.source;
      iframe.title = `${repoFullName} · ${ext.title} 公开看板预览`;
      iframe.referrerPolicy = 'no-referrer';
      iframe.style.height = `${state.frameHeight}px`;
      // Strict isolation:
      // - independent_origin: hosted on separate board domain (no console cookies / no console API access).
      // - sandbox_degraded: hosted on /board-preview/<token>/ with opaque origin sandbox="allow-scripts" (NEVER allow-same-origin).
      if (state.previewSession.mode === 'sandbox_degraded') {
        iframe.setAttribute('sandbox', 'allow-scripts');
      }
      iframe.src = state.previewSession.preview_url;
      previewIframeEl = iframe;
      frame.append(iframe);
    }

    shell.append(frame);
    canvasPaneEl.append(shell);
  }

  function renderShell() {
    if (state.loading) {
      toolbarSlot.replaceChildren();
      noticeSlot.replaceChildren();
      bodySlot.replaceChildren(consoleState('正在打开公开看板编辑器', '正在加载项目自定义静态标签页列表与预览状态。', { tone: 'loading' }));
      return;
    }
    if (state.loadError) {
      toolbarSlot.replaceChildren();
      noticeSlot.replaceChildren();
      bodySlot.replaceChildren(consoleState('无法打开公开看板编辑器', boardEditorErrorText(state.loadError), {
        tone: 'error',
        retry: () => { void loadEditorState(); },
        retryLabel: '重试',
      }));
      return;
    }

    renderToolbar();
    renderNotice();

    if (!canvasPaneEl) {
      const split = element('div', '', 'board-editor-split');
      split.dataset.testid = 'board-editor-split';
      canvasPaneEl = element('div', '', 'board-editor-canvas-pane');
      state.assistant = createBoardEditorAssistant({
        projectId,
        repoFullName,
        canConfigure: state.data.can_configure === true,
        getBoardState: () => ({
          extension: currentExtension(),
          scriptsRevision: state.data?.scripts_revision ?? 0,
          previewSource: state.previewSession?.source || 'none',
          hasPreviewFrame: Boolean(state.previewSession),
          hasIndependentOrigin: Boolean(state.data?.board_origin?.origin),
          boardEnabled: Boolean(state.data?.board?.enabled),
        }),
        getSelectedRegion: () => state.selectedRegion,
        onStartPick: () => {
          if (!state.previewSession) return;
          if (state.viewMode === 'diff') {
            state.viewMode = state.previewSession.source === 'dry_run' ? 'dry_run' : 'published';
            renderCanvasPane();
          }
          state.pickMode = true;
          postToPreviewFrame({ type: 'launchpad:board-picker:set-mode', active: true });
          renderToolbar();
          renderNotice();
        },
        onClearSelection: () => {
          state.selectedRegion = null;
          postToPreviewFrame({ type: 'launchpad:board-picker:clear-highlight' });
          renderViewportHeader();
          state.assistant?.syncSelection();
        },
        onPreviewChange: preview => {
          state.activePreview = preview;
          if (preview.dry_run?.preview_run_id) {
            state.viewMode = 'dry_run';
            renderToolbar();
            renderNotice();
            void ensurePreviewSession(true);
          } else {
            state.viewMode = 'diff';
            renderToolbar();
            renderNotice();
            renderCanvasPane();
          }
        },
        onFocusPreviewView: (mode, preview) => {
          state.activePreview = preview;
          state.viewMode = mode;
          renderToolbar();
          renderNotice();
          if (mode === 'diff') {
            renderCanvasPane();
          } else {
            void ensurePreviewSession(true);
          }
        },
        onClearPreview: () => {
          state.activePreview = null;
          const ext = currentExtension();
          state.viewMode = pickDefaultViewForExt(ext);
          renderToolbar();
          renderNotice();
          void ensurePreviewSession(true);
        },
        onApplyPreview: async (preview, { publish }) => {
          const applied = await api(
            `/api/repositories/${encodeURIComponent(projectId)}/board/extensions/${encodeURIComponent(preview.slug)}/apply-preview`,
            'POST',
            {
              preview_id: preview.preview_id,
              expected_revision: preview.expected_revision,
              expected_scripts_revision: preview.expected_scripts_revision,
              summary: preview.summary,
              ...(preview.script_changes ? { script_changes: preview.script_changes } : {}),
              ...(preview.extension_patch ? { extension_patch: preview.extension_patch } : {}),
              publish: Boolean(publish),
            },
          );
          if (!live()) return;
          state.activePreview = null;
          state.selectedRegion = null;
          const publishedOk = Boolean(publish && applied?.run?.status === 'succeeded');
          const msg = publish
            ? (publishedOk
              ? `已保存变更并成功发布「${applied.extension.title}」到公开看板（脚本 r${applied.scripts_revision}）！`
              : `已保存变更（脚本 r${applied.scripts_revision}），但发布未通过（${applied?.run?.error_code || 'failed'}）。`)
            : `已确认保存变更（脚本 r${applied.scripts_revision}）：${applied.summary}`;
          await loadEditorState({
            flashText: msg,
            flashTone: publish && !publishedOk ? 'warn' : 'success',
            preferredSlug: applied.extension.slug,
            preferredView: publishedOk ? 'published' : 'dry_run',
            forceReloadFrame: true,
          });
        },
      });
      split.append(canvasPaneEl, state.assistant.element);
      bodySlot.replaceChildren(split);
    }

    renderCanvasPane();
  }

  renderShell();
  void loadEditorState();
  return [host];
}
