// Unified Logged-in Visual Public Board Editor (#/projects/:id/board-editor?tab=<slug|builtin>).
// Operates directly on the project's existing `public_board_extensions` custom static-site tabs
// alongside WYSIWYG live-board chrome listing both built-in tabs (overview/issues/prs/ci) and custom tabs:
// - Live-board-style horizontal tab bar with built-in tab preview, custom tab switching, inline rename, & "+ 新建标签"
// - Live preview of real built-in public board, published custom static site, or isolated dry_run artifacts
// - Real-page click-to-select region picker bridged via postMessage (consoleOrigin + nonce verified)
// - Multi-resolution viewport switcher (auto / 1440 / 1024 / 768 / 390px) + Unified Diff view
// - Zero-fake-data empty state & live-style starter template creation ($BOARD_SCRIPTS_DIR + public_board_extensions)
// - Native AI Refresh Configuration modal reusing public_board_task_data_rules, project_event_triggers & schedules

const BOARD_BUILTIN_TABS = [
  { id: 'overview', label: '总览' },
  { id: 'management', label: '项目管理' },
  { id: 'issues', label: 'Issue' },
  { id: 'prs', label: 'PR' },
  { id: 'ci', label: 'CI' },
];
const BOARD_BUILTIN_TAB_MAP = Object.fromEntries(BOARD_BUILTIN_TABS.map(t => [t.id, t]));

function boardEditorVisibleBuiltinTabs(config) {
  const configured = config?.builtin_tabs;
  const builtins = [];
  if (Array.isArray(configured) && configured.length) {
    const seen = new Set();
    for (const entry of configured) {
      if (!entry || typeof entry !== 'object') continue;
      const meta = BOARD_BUILTIN_TAB_MAP[entry.id];
      if (!meta || seen.has(meta.id)) continue;
      seen.add(meta.id);
      if (entry.enabled !== false) builtins.push(meta);
    }
    for (const meta of BOARD_BUILTIN_TABS) {
      if (seen.has(meta.id)) continue;
      if (meta.id === 'management') {
        const ovIdx = builtins.findIndex(t => t.id === 'overview');
        if (ovIdx >= 0) {
          builtins.splice(ovIdx + 1, 0, meta);
          continue;
        }
      }
      builtins.push(meta);
    }
  }
  return builtins.length ? builtins : BOARD_BUILTIN_TABS.slice();
}

const BOARD_EDITOR_ERROR_HINTS = {
  board_extension_not_found: '该自定义标签页不存在或已被删除，请刷新列表。',
  board_extension_exists: '当前项目已存在同名 Slug 的自定义标签页，请更换标识符。',
  board_extension_revision_conflict: '自定义标签页配置已被更新（版本冲突），请刷新后重试。',
  board_scripts_revision_conflict: '项目看板脚本目录已被更新（版本冲突），请刷新后重试。',
  board_origin_required: '需先由超级管理员在「系统设置 → 公网接入」配置独立公开看板域名后才能发布到公开看板（仍可保存草稿与试跑预览）。',
  board_not_enabled: '请先在「项目设置 → 接入与对外 → 公开看板」开启本项目公开看板后再发布。',
  board_builtin_not_collected: '内置公开看板尚无已采集的静态快照，请先开启公开看板并执行一次采集后再预览内置页签。',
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

function boardEditorRolloverTrimNotice(trimmedFields, { detailed = false } = {}) {
  if (!Array.isArray(trimmedFields) || !trimmedFields.length) return '';
  if (trimmedFields.includes('carried_tasks')) {
    return '（因载荷接近 256 KiB 上限，已自动精简部分携带正文并省略延续的遗留/质量任务，完整内容保留在来源归档中）';
  }
  return detailed
    ? '（因载荷接近 256 KiB 上限，已自动精简部分携带正文以保留完整承诺，原文保留在来源归档中）'
    : '（因载荷接近 256 KiB 上限，已自动精简部分携带正文，原文保留在来源归档中）';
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
      '在右侧向看板编辑助手描述改动需求（在「选择模式」下可直接点选左侧页面区块），助手生成只读变更预览后将在此展示完整代码 Diff 与标签配置差异。',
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

  const initialTabParam = boardEditorQueryTab(location.hash);
  const state = {
    loading: true,
    loadError: null,
    data: null, // GET /api/repositories/:id/board/editor
    selectedTabKind: initialTabParam && BOARD_BUILTIN_TAB_MAP[initialTabParam] ? 'builtin' : (initialTabParam ? 'extension' : 'empty'), // 'extension' | 'builtin' | 'empty'
    selectedSlug: initialTabParam && !BOARD_BUILTIN_TAB_MAP[initialTabParam] ? initialTabParam : null,
    selectedBuiltinTab: initialTabParam && BOARD_BUILTIN_TAB_MAP[initialTabParam] ? initialTabParam : 'overview',
    renamingSlug: null,
    renamingBusy: false,
    viewMode: 'published', // 'published' | 'dry_run' | 'diff'
    viewport: 'auto', // 'auto' | '1440' | '1024' | '768' | '390'
    pickMode: true, // Default: Selection mode (选择模式); toggleable to Interactive mode (交互模式)
    selectedRegion: null,
    activePreview: null, // BoardExtensionChangePreview from assistant
    previewSession: null, // IssuedEditorPreviewSessionView
    previewSessionKey: '', // `${kind}:${id}:${source}:${runId}:${nonceCounter}`
    previewLoading: false,
    previewError: null,
    previewErrorCode: null,
    previewNonceCounter: 0,
    runningDryRun: false,
    runningPublish: false,
    runningCollect: false,
    flash: null,
    assistant: null,
    mgmt: {
      loading: false,
      loadError: null,
      bundle: null,
      selectedPeriodKey: '',
      isDraftNewPeriod: false,
      draftPeriodKey: '',
      draftPeriodLabel: '',
      editable: true,
      aiDrawerOpen: false,
      iframeReady: false,
      dirty: false,
      roadmapDirty: false,
      periodDirty: false,
      roadmapPayload: null,
      periodPayload: null,
      periodKey: '',
      validationError: null,
      saving: false,
      rollingOver: false,
      startingCycle: false,
      syncingInherited: false,
      deleting: false,
    },
  };

  let previewIframeEl = null;
  let viewportFrameEl = null;
  let liveChromeSlotEl = null;
  let viewportContentSlotEl = null;
  let splitEl = null;
  let sidePaneEl = null;
  let drawerHeadSlotEl = null;
  let drawerBackdropEl = null;
  let sessionSeq = 0;
  let mgmtLoadSeq = 0;
  let flashTimer = null;

  function isMgmtCanvasActive() {
    return state.selectedTabKind === 'builtin' && state.selectedBuiltinTab === 'management';
  }

  function currentExtension() {
    if (state.selectedTabKind !== 'extension') return null;
    if (!state.data?.extensions?.length || !state.selectedSlug) return null;
    return state.data.extensions.find(e => e.slug === state.selectedSlug) || null;
  }

  function currentBuiltinMeta() {
    if (state.selectedTabKind !== 'builtin') return null;
    return BOARD_BUILTIN_TAB_MAP[state.selectedBuiltinTab] || BOARD_BUILTIN_TABS[0];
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

  function syncPreviewPickerState() {
    const pickerActive = isMgmtCanvasActive() ? false : state.pickMode;
    postToPreviewFrame({ type: 'launchpad:board-picker:set-mode', active: pickerActive });
    if (pickerActive && state.selectedRegion?.selector) {
      postToPreviewFrame({ type: 'launchpad:board-picker:highlight', selector: state.selectedRegion.selector });
    } else if (!pickerActive) {
      postToPreviewFrame({ type: 'launchpad:board-picker:clear-highlight' });
    }
  }

  function syncMgmtToFrame(type = 'launchpad:mgmt-editor:init') {
    if (!state.mgmt.iframeReady || !state.mgmt.bundle || !state.previewSession || state.previewSession.source !== 'builtin') return;
    const canConfigure = state.data?.can_configure === true;
    postToPreviewFrame({
      type,
      canConfigure,
      editable: canConfigure && state.mgmt.editable,
      bundle: state.mgmt.bundle,
      isDraftNewPeriod: state.mgmt.isDraftNewPeriod,
      draftPeriodKey: state.mgmt.draftPeriodKey,
      draftPeriodLabel: state.mgmt.draftPeriodLabel,
    });
  }

  async function loadMgmtBundle(requestedPeriod = '', { silent = false } = {}) {
    const seq = ++mgmtLoadSeq;
    state.mgmt.loading = true;
    state.mgmt.loadError = null;
    if (!silent) renderToolbar();
    try {
      const qs = requestedPeriod ? `?period=${encodeURIComponent(requestedPeriod)}` : '';
      const data = await api(`/api/repositories/${encodeURIComponent(projectId)}/board/reports${qs}`);
      if (!live() || seq !== mgmtLoadSeq) return;
      state.mgmt.loading = false;
      state.mgmt.bundle = data;
      state.mgmt.dirty = false;
      state.mgmt.roadmapDirty = false;
      state.mgmt.periodDirty = false;
      state.mgmt.validationError = null;
      if (data.report) {
        state.mgmt.selectedPeriodKey = data.report.period_key;
        state.mgmt.isDraftNewPeriod = false;
        state.mgmt.draftPeriodKey = data.report.period_key;
        state.mgmt.draftPeriodLabel = data.report.period_label || '';
      } else {
        const sched = data.schedule;
        const tz = sched?.timezone || 'Asia/Shanghai';
        const def = sched?.current_period_key
          ? { periodKey: sched.current_period_key, periodLabel: sched.current_period_label || '' }
          : (typeof defaultIsoWeekPeriod === 'function' ? defaultIsoWeekPeriod(new Date(), tz) : { periodKey: '2026-W53', periodLabel: '' });
        state.mgmt.selectedPeriodKey = '';
        state.mgmt.isDraftNewPeriod = true;
        state.mgmt.draftPeriodKey = def.periodKey;
        state.mgmt.draftPeriodLabel = def.periodLabel;
      }
      renderToolbar();
      syncMgmtToFrame('launchpad:mgmt-editor:load-bundle');
    } catch (err) {
      if (!live() || seq !== mgmtLoadSeq) return;
      state.mgmt.loading = false;
      state.mgmt.loadError = err;
      renderToolbar();
      const msg = typeof projectBoardReportErrorMessage === 'function'
        ? projectBoardReportErrorMessage(err)
        : boardEditorErrorText(err);
      setFlash('读取项目管理汇报失败：' + msg, 'error');
    }
  }

  async function confirmDiscardMgmtDirty(actionLabel = '继续操作') {
    if (!state.mgmt.dirty) return true;
    return await askConfirm({
      title: `放弃未保存的改动并${actionLabel}？`,
      body: ['当前在「项目管理」画布上有未保存的修改。如果不先保存，这些改动将会丢失。'],
      action: `放弃并${actionLabel}`,
    });
  }

  async function switchMgmtPeriod(periodKey) {
    if (!periodKey || periodKey === '__new__') return;
    if (!state.mgmt.isDraftNewPeriod && periodKey === state.mgmt.selectedPeriodKey) return;
    if (!(await confirmDiscardMgmtDirty(`切换到 ${periodKey}`))) {
      renderToolbar();
      return;
    }
    await loadMgmtBundle(periodKey);
  }

  async function saveMgmtAll({ silentFlash = false, reloadAfter = true } = {}) {
    if (!state.data?.can_configure || state.mgmt.saving) return false;
    if (!state.mgmt.isDraftNewPeriod && state.mgmt.bundle?.report?.period_locked) {
      setFlash('该历史周期已封存只读，不可再修改或保存。', 'error');
      return false;
    }
    if (state.mgmt.validationError) {
      setFlash(state.mgmt.validationError, 'error');
      return false;
    }
    if (!state.mgmt.roadmapDirty && !state.mgmt.periodDirty) {
      if (!silentFlash) setFlash('当前没有需要保存的改动。', 'info');
      return true;
    }
    const targetPeriodKey = String(state.mgmt.periodKey || state.mgmt.draftPeriodKey || state.mgmt.selectedPeriodKey || '').trim();
    if (state.mgmt.periodDirty && !targetPeriodKey) {
      setFlash('请填写汇报周期标识（例如 2026-W53）。', 'error');
      return false;
    }
    const savedPeriod = Boolean(state.mgmt.periodDirty && state.mgmt.periodPayload);
    const savedRoadmap = Boolean(state.mgmt.roadmapDirty && state.mgmt.roadmapPayload);
    const isDraftSave = state.mgmt.periodPayload?.cycle_state === 'draft'
      || (!state.mgmt.isDraftNewPeriod && state.mgmt.bundle?.report?.cycle_state === 'draft');
    state.mgmt.saving = true;
    renderToolbar();
    try {
      if (savedRoadmap) {
        await api(`/api/repositories/${encodeURIComponent(projectId)}/board/reports/roadmap`, 'PUT', state.mgmt.roadmapPayload);
        if (!live()) return false;
      }
      if (savedPeriod) {
        await api(
          `/api/repositories/${encodeURIComponent(projectId)}/board/reports/${encodeURIComponent(targetPeriodKey)}`,
          'PUT',
          state.mgmt.periodPayload,
        );
        if (!live()) return false;
      }
      state.mgmt.saving = false;
      if (reloadAfter) {
        await loadMgmtBundle(savedPeriod ? targetPeriodKey : state.mgmt.selectedPeriodKey, { silent: true });
        if (!live()) return false;
        renderToolbar();
      }
      if (!silentFlash) {
        setFlash(
          savedPeriod
            ? (isDraftSave
                ? `已保存 ${targetPeriodKey} 筹备草稿（尚未对公开看板生效，点击「封存上周并启动本周」后正式发布）。`
                : `已保存并发布 ${targetPeriodKey} 项目管理汇报，公开看板已即时生效！`)
            : '已保存并发布项目管理配置（Roadmap / 标签筛选分组），公开看板已即时生效！',
          'success',
        );
      }
      return true;
    } catch (err) {
      if (!live()) return false;
      state.mgmt.saving = false;
      renderToolbar();
      const msg = typeof projectBoardReportErrorMessage === 'function'
        ? projectBoardReportErrorMessage(err)
        : boardEditorErrorText(err);
      setFlash('保存失败：' + msg, 'error');
      return false;
    }
  }

  async function startMgmtCycle() {
    if (!state.data?.can_configure || state.mgmt.startingCycle || state.mgmt.saving) return;
    const currentRep = !state.mgmt.isDraftNewPeriod ? state.mgmt.bundle?.report : null;
    const targetKey = String(state.mgmt.periodKey || currentRep?.period_key || state.mgmt.draftPeriodKey || '').trim();
    if (!targetKey) {
      setFlash('请先填写周期标识后再启动本周周期。', 'error');
      return;
    }
    if (state.mgmt.validationError) {
      setFlash(state.mgmt.validationError, 'error');
      return;
    }
    const prevKey = state.mgmt.bundle?.previous_cycle?.period_key
      || (Array.isArray(state.mgmt.bundle?.periods)
        ? state.mgmt.bundle.periods.find(p => p.cycle_state === 'active' && p.period_key < targetKey)?.period_key
        : null);
    const bodyLines = [
      prevKey
        ? `1. 将上一周期 ${prevKey} 立即封存为永久只读归档（同步冻结 Roadmap、研发/测试态势与嵌入组件快照）。`
        : '1. 若存在前序进行中周期，将自动封存为永久只读归档。',
      `2. 将 ${targetKey} 正式公开为「进行中」周期，当前所有「本周计划」将定稿锁定为原定承诺（周中仅可追加进展或留痕调整/关闭）。`,
      '3. 自动按沿用规则预建下周筹备草稿（未公开）。',
    ];
    if (!await askConfirm({
      title: `封存上周并启动 ${targetKey} 周期？`,
      body: bodyLines,
      action: '封存上周并启动本周',
    })) return;

    if (state.mgmt.dirty) {
      const ok = await saveMgmtAll({ silentFlash: true, reloadAfter: false });
      if (!ok || !live()) return;
    }
    state.mgmt.startingCycle = true;
    renderToolbar();
    try {
      const res = await api(
        `/api/repositories/${encodeURIComponent(projectId)}/board/reports/${encodeURIComponent(targetKey)}/start`,
        'POST',
        { provision_next_draft: true },
      );
      if (!live()) return;
      state.mgmt.startingCycle = false;
      await loadMgmtBundle(res.report?.period_key || targetKey);
      if (!live()) return;
      const parts = [`已正式启动 ${targetKey} 周期（${res.locked_items ?? 0} 项计划已定稿锁定）`];
      if (res.sealed_period_key) parts.push(`已封存 ${res.sealed_period_key}`);
      if (res.next_draft_period_key) parts.push(`已预建下周筹备 ${res.next_draft_period_key}`);
      const trimNotice = boardEditorRolloverTrimNotice(res.trimmed_fields);
      setFlash(`${parts.join('，')}${trimNotice}！`, trimNotice ? 'warn' : 'success');
    } catch (err) {
      if (!live()) return;
      state.mgmt.startingCycle = false;
      renderToolbar();
      const msg = typeof projectBoardReportErrorMessage === 'function'
        ? projectBoardReportErrorMessage(err)
        : boardEditorErrorText(err);
      setFlash('启动本周周期失败：' + msg, 'error');
    }
  }

  async function syncMgmtInherited({ targetKey = '', includeDeferWeeklyIds = [] } = {}) {
    if (!state.data?.can_configure || state.mgmt.syncingInherited || state.mgmt.saving) return;
    const key = String(targetKey || state.mgmt.selectedPeriodKey || state.mgmt.periodKey || '').trim();
    if (!key) return;
    if (state.mgmt.dirty && !targetKey) {
      if (state.mgmt.validationError) {
        setFlash(state.mgmt.validationError, 'error');
        return;
      }
      const ok = await saveMgmtAll({ silentFlash: true, reloadAfter: false });
      if (!ok || !live()) return;
    }
    state.mgmt.syncingInherited = true;
    renderToolbar();
    try {
      const payload = includeDeferWeeklyIds.length
        ? { include_defer_weekly_ids: includeDeferWeeklyIds }
        : {};
      const res = await api(
        `/api/repositories/${encodeURIComponent(projectId)}/board/reports/${encodeURIComponent(key)}/sync-inherited`,
        'POST',
        payload,
      );
      if (!live()) return;
      state.mgmt.syncingInherited = false;
      await loadMgmtBundle(res.report?.period_key || key);
      if (!live()) return;
      const trimmed = Array.isArray(res.trimmed_fields) && res.trimmed_fields.length > 0;
      const trimHint = trimmed
        ? '（部分上周新增内容因接近 256 KiB 上限已跳过，草稿原有手改内容完整保留）'
        : '';
      if (res.created) {
        setFlash(
          `已创建下周筹备草稿 ${key}（未公开，已自动沿用 ${res.added_count ?? 0} 项未完结事项）${trimHint}。`,
          trimmed ? 'warn' : 'success',
        );
      } else {
        const changes = [];
        if (res.added_count) changes.push(`新增 ${res.added_count} 项`);
        if (res.updated_count) changes.push(`更新 ${res.updated_count} 项`);
        if (res.graduated_count) changes.push(`移除已完结 ${res.graduated_count} 项`);
        if (res.deferred_count) changes.push(`顺延计划 ${res.deferred_count} 项`);
        setFlash(
          trimmed
            ? `已同步 ${res.source_period_key || '上周'} 变动${changes.length ? `（${changes.join(' · ')}）` : ''}${trimHint}。`
            : (changes.length
                ? `已从 ${res.source_period_key || '上周'} 同步最新变动（${changes.join(' · ')}），手改内容已完整保留。`
                : `已核对 ${res.source_period_key || '上周'} 变动，当前筹备草稿已是最新状态。`),
          trimmed ? 'warn' : 'success',
        );
      }
    } catch (err) {
      if (!live()) return;
      state.mgmt.syncingInherited = false;
      renderToolbar();
      const msg = typeof projectBoardReportErrorMessage === 'function'
        ? projectBoardReportErrorMessage(err)
        : boardEditorErrorText(err);
      setFlash('同步上周变动失败：' + msg, 'error');
    }
  }

  async function prepareNextDraftCycle() {
    if (!state.data?.can_configure || state.mgmt.syncingInherited || state.mgmt.saving) return;
    const existingDraft = state.mgmt.bundle?.draft_period_key;
    if (existingDraft) {
      await switchMgmtPeriod(existingDraft);
      return;
    }
    if (!(await confirmDiscardMgmtDirty('筹备下周计划'))) return;
    const suggested = suggestNextUnusedPeriod();
    await syncMgmtInherited({ targetKey: suggested.periodKey });
  }

  function suggestNextUnusedPeriod() {
    const periods = Array.isArray(state.mgmt.bundle?.periods) ? state.mgmt.bundle.periods : [];
    const existing = new Set(periods.map(p => p.period_key));
    const latestNonDraft = periods.find(p => p.cycle_state !== 'draft') || periods[0] || null;
    const sched = state.mgmt.bundle?.schedule;
    const tz = sched?.timezone || 'Asia/Shanghai';
    const cur = sched?.current_period_key
      ? { periodKey: sched.current_period_key, periodLabel: sched.current_period_label || '' }
      : (typeof defaultIsoWeekPeriod === 'function' ? defaultIsoWeekPeriod(new Date(), tz) : { periodKey: '2026-W53', periodLabel: '' });
    if (!existing.has(cur.periodKey) && (!latestNonDraft || cur.periodKey > latestNonDraft.period_key)) {
      return cur;
    }
    let candidate = (latestNonDraft && latestNonDraft.period_key >= cur.periodKey)
      ? latestNonDraft.period_key
      : (periods[0]?.period_key || cur.periodKey);
    for (let i = 0; i < 6; i++) {
      const next = typeof nextIsoWeekFromKey === 'function' ? nextIsoWeekFromKey(candidate, tz) : cur;
      if (!existing.has(next.periodKey)) return next;
      candidate = next.periodKey;
    }
    return cur;
  }

  async function openMgmtRolloverModal() {
    if (!state.data?.can_configure || state.mgmt.rollingOver) return;
    const periods = Array.isArray(state.mgmt.bundle?.periods) ? state.mgmt.bundle.periods : [];
    const sourcePeriods = periods.filter(p => p.cycle_state !== 'draft');
    if (!sourcePeriods.length) {
      setFlash('尚未找到可用于结转的已公开周期，请先启动或保存至少一期非草稿周报。', 'warn');
      return;
    }
    if (!(await confirmDiscardMgmtDirty('从上周结转'))) return;

    const suggested = suggestNextUnusedPeriod();
    openDialog('从上周结转本周计划', (body, dlg) => {
      dlg.dataset.testid = 'board-mgmt-rollover-dialog';
      body.append(note('将来源周期的「下周计划」结转为新周期的「本周计划」（自动锁定为原定承诺，后续仅可增加进展或留痕调整/关闭），同时延续未完成的「遗留问题」「质量加固任务」与附加模块结构。'));
      const srcSel = document.createElement('select');
      srcSel.dataset.testid = 'board-mgmt-rollover-source';
      for (const p of sourcePeriods) {
        const opt = document.createElement('option');
        opt.value = p.period_key;
        opt.textContent = p.period_label ? `${p.period_key}（${p.period_label}）` : p.period_key;
        srcSel.append(opt);
      }
      const keyInp = input('rollover_target_key', suggested.periodKey, { maxLength: 24, placeholder: '例如 2026-W53' });
      keyInp.dataset.testid = 'board-mgmt-rollover-target';
      const lblInp = input('rollover_target_label', suggested.periodLabel, { maxLength: 64, placeholder: '例如 12/28 – 1/3' });
      lblInp.dataset.testid = 'board-mgmt-rollover-label';
      const errP = element('p', '', 'view-error');
      errP.hidden = true;
      body.append(field('结转来源周期', srcSel), field('目标周期标识', keyInp), field('目标日期范围标签', lblInp), errP);

      const submit = async () => {
        const targetKey = keyInp.value.trim();
        const sourceKey = srcSel.value;
        if (!targetKey) {
          errP.textContent = '请填写目标周期标识。';
          errP.hidden = false;
          return;
        }
        const existsTarget = periods.some(p => p.period_key === targetKey);
        state.mgmt.rollingOver = true;
        errP.hidden = true;
        try {
          const res = await api(
            `/api/repositories/${encodeURIComponent(projectId)}/board/reports/${encodeURIComponent(targetKey)}/rollover`,
            'POST',
            {
              source_period_key: sourceKey,
              period_label: lblInp.value.trim(),
              overwrite: existsTarget,
            },
          );
          if (!live()) return;
          state.mgmt.rollingOver = false;
          dlg.close();
          await loadMgmtBundle(targetKey);
          const trimNotice = boardEditorRolloverTrimNotice(res.trimmed_fields, { detailed: true });
          setFlash(
            `已从 ${res.source_period_key || sourceKey} 结转至 ${targetKey}（承接 ${res.carried_items ?? 0} 项本周计划与 ${res.carried_sections ?? 0} 个模块）${trimNotice}。`,
            trimNotice ? 'warn' : 'success',
          );
        } catch (err) {
          if (!live()) return;
          state.mgmt.rollingOver = false;
          errP.textContent = typeof projectBoardReportErrorMessage === 'function'
            ? projectBoardReportErrorMessage(err)
            : boardEditorErrorText(err);
          errP.hidden = false;
        }
      };
      dlg._submitRollover = submit;
    }, (foot, dlg) => {
      const cancelBtn = button('取消', () => dlg.close(), 'quiet');
      const okBtn = button('确认结转并进入编辑', () => { void dlg._submitRollover?.(); }, 'btn-primary');
      okBtn.dataset.testid = 'board-mgmt-rollover-confirm';
      foot.append(cancelBtn, okBtn);
    });
  }

  async function openMgmtNewPeriodModal() {
    if (!state.data?.can_configure) return;
    if (!(await confirmDiscardMgmtDirty('新建周期'))) return;
    const periods = Array.isArray(state.mgmt.bundle?.periods) ? state.mgmt.bundle.periods : [];
    const suggested = suggestNextUnusedPeriod();
    const latestNonDraft = periods.find(p => p.cycle_state !== 'draft') || null;

    openDialog('新建汇报周期', (body, dlg) => {
      dlg.dataset.testid = 'board-mgmt-new-period-dialog';
      const keyInp = input('new_period_key', suggested.periodKey, { maxLength: 24, placeholder: '例如 2027-W01' });
      keyInp.dataset.testid = 'board-mgmt-new-key';
      const lblInp = input('new_period_label', suggested.periodLabel, { maxLength: 64, placeholder: '例如 1/4 – 1/10' });
      lblInp.dataset.testid = 'board-mgmt-new-label';
      const draftWrap = checkbox(
        'new_period_as_draft',
        true,
        latestNonDraft
          ? `作为「筹备中（未公开）」草稿创建，并从 ${latestNonDraft.period_key} 自动沿用未完结遗留/质量/生态/跨周板块`
          : '作为「筹备中（未公开）」草稿创建（例会确认后再点「封存上周并启动本周」公开）',
      );
      const draftChk = draftWrap.querySelector('input');
      draftChk.dataset.testid = 'board-mgmt-new-draft-checkbox';
      body.append(field('周期标识', keyInp), field('日期范围标签', lblInp), draftWrap);
      const errP = element('p', '', 'view-error');
      errP.hidden = true;
      body.append(errP);

      dlg._submitNewPeriod = async () => {
        const nextKey = keyInp.value.trim();
        const nextLabel = lblInp.value.trim();
        if (!nextKey) {
          errP.textContent = '请填写周期标识（如 2027-W01）。';
          errP.hidden = false;
          return;
        }
        if (periods.some(p => p.period_key === nextKey)) {
          errP.textContent = `周期 ${nextKey} 已存在，请直接从顶栏切换或换一个新标识。`;
          errP.hidden = false;
          return;
        }
        if (draftChk?.checked) {
          try {
            const res = await api(
              `/api/repositories/${encodeURIComponent(projectId)}/board/reports/${encodeURIComponent(nextKey)}/sync-inherited`,
              'POST',
              {
                ...(latestNonDraft ? { source_period_key: latestNonDraft.period_key } : {}),
                ...(nextLabel ? { period_label: nextLabel } : {}),
              },
            );
            if (!live()) return;
            dlg.close();
            await loadMgmtBundle(nextKey);
            setFlash(
              latestNonDraft
                ? `已创建筹备草稿 ${nextKey}（未公开），自动沿用 ${res.added_count ?? 0} 项未完结事项；确认排期后点右上角「封存上周并启动本周」。`
                : `已创建筹备草稿 ${nextKey}（未公开）；编辑完成后可保存草稿或点击「封存上周并启动本周」。`,
              'success',
            );
          } catch (err) {
            if (!live()) return;
            errP.textContent = typeof projectBoardReportErrorMessage === 'function'
              ? projectBoardReportErrorMessage(err)
              : boardEditorErrorText(err);
            errP.hidden = false;
          }
          return;
        }
        dlg.close();
        state.mgmt.isDraftNewPeriod = true;
        state.mgmt.selectedPeriodKey = '';
        state.mgmt.draftPeriodKey = nextKey;
        state.mgmt.draftPeriodLabel = nextLabel;
        state.mgmt.editable = true;
        renderToolbar();
        syncMgmtToFrame('launchpad:mgmt-editor:load-bundle');
        setFlash(`已在画布创建空白周期 ${nextKey}，编辑完成后点击右上角「保存并发布」。`, 'info');
      };
    }, (foot, dlg) => {
      const cancelBtn = button('取消', () => dlg.close(), 'quiet');
      const okBtn = button('创建周期', () => { void dlg._submitNewPeriod?.(); }, 'btn-primary');
      okBtn.dataset.testid = 'board-mgmt-new-confirm';
      foot.append(cancelBtn, okBtn);
    });
  }

  async function deleteMgmtCurrentPeriod() {
    if (!state.data?.can_configure || state.mgmt.deleting || state.mgmt.isDraftNewPeriod || !state.mgmt.selectedPeriodKey) return;
    const key = state.mgmt.selectedPeriodKey;
    const isDraft = state.mgmt.bundle?.report?.cycle_state === 'draft';
    if (!await askConfirm({
      title: isDraft ? `删除筹备草稿 ${key}？` : `删除 ${key} 周期汇报？`,
      body: isDraft
        ? ['该周期处于筹备中（尚未公开），删除草稿不会影响线上已公开的周期记录。']
        : ['删除后将立即从公开看板「项目管理」页签移除该期归档，且无法恢复。'],
      action: isDraft ? '删除筹备草稿' : '删除该期汇报',
      destructive: true,
    })) return;
    state.mgmt.deleting = true;
    renderToolbar();
    try {
      await api(`/api/repositories/${encodeURIComponent(projectId)}/board/reports/${encodeURIComponent(key)}`, 'DELETE', {});
      if (!live()) return;
      state.mgmt.deleting = false;
      await loadMgmtBundle('');
      setFlash(isDraft ? `已删除筹备草稿 ${key}。` : `已删除周期 ${key} 的汇报归档。`, 'success');
    } catch (err) {
      if (!live()) return;
      state.mgmt.deleting = false;
      renderToolbar();
      const msg = typeof projectBoardReportErrorMessage === 'function'
        ? projectBoardReportErrorMessage(err)
        : boardEditorErrorText(err);
      setFlash('删除失败：' + msg, 'error');
    }
  }

  function setPickMode(nextActive) {
    const next = Boolean(nextActive);
    if (state.pickMode === next) return;
    state.pickMode = next;
    postToPreviewFrame({ type: 'launchpad:board-picker:set-mode', active: state.pickMode });
    renderToolbar();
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
      syncPreviewPickerState();
    } else if (msg.type === 'launchpad:mgmt-editor:ready') {
      const wasReady = state.mgmt.iframeReady;
      state.mgmt.iframeReady = true;
      if (wasReady && state.mgmt.dirty) return;
      if (state.mgmt.bundle) {
        syncMgmtToFrame('launchpad:mgmt-editor:init');
      } else if (isMgmtCanvasActive() && !state.mgmt.loading) {
        void loadMgmtBundle();
      }
    } else if (msg.type === 'launchpad:mgmt-editor:draft') {
      state.mgmt.dirty = Boolean(msg.dirty);
      state.mgmt.roadmapDirty = Boolean(msg.roadmapDirty);
      state.mgmt.periodDirty = Boolean(msg.periodDirty);
      state.mgmt.roadmapPayload = msg.roadmapPayload || null;
      state.mgmt.periodPayload = msg.periodPayload || null;
      state.mgmt.periodKey = typeof msg.periodKey === 'string' ? msg.periodKey : '';
      state.mgmt.validationError = typeof msg.validationError === 'string' && msg.validationError ? msg.validationError : null;
      if (typeof msg.isDraftNewPeriod === 'boolean') state.mgmt.isDraftNewPeriod = msg.isDraftNewPeriod;
      if (isMgmtCanvasActive()) renderToolbar();
    } else if (msg.type === 'launchpad:mgmt-editor:request-save') {
      void saveMgmtAll();
    } else if (msg.type === 'launchpad:mgmt-editor:start-cycle') {
      void startMgmtCycle();
    } else if (msg.type === 'launchpad:mgmt-editor:sync-inherited') {
      void syncMgmtInherited({
        includeDeferWeeklyIds: Array.isArray(msg.includeDeferWeeklyIds) ? msg.includeDeferWeeklyIds : [],
      });
    } else if (msg.type === 'launchpad:mgmt-editor:request-period' && typeof msg.periodKey === 'string') {
      void switchMgmtPeriod(msg.periodKey);
    } else if (msg.type === 'launchpad:mgmt-editor:upload-asset' && typeof msg.reqId === 'string' && typeof msg.contentBase64 === 'string') {
      const reqId = msg.reqId;
      if (!state.data?.can_configure) {
        postToPreviewFrame({ type: 'launchpad:mgmt-editor:upload-asset-result', reqId, ok: false, error: '当前账号仅有只读权限，无法上传周报图片。' });
        return;
      }
      void (async () => {
        try {
          const uploaded = await api(`/api/repositories/${encodeURIComponent(projectId)}/board/report-assets`, 'POST', {
            content_base64: msg.contentBase64,
            ...(typeof msg.filename === 'string' && msg.filename.trim() ? { filename: msg.filename.trim().slice(0, 120) } : {}),
          });
          if (!live()) return;
          postToPreviewFrame({ type: 'launchpad:mgmt-editor:upload-asset-result', reqId, ok: true, asset: uploaded });
        } catch (err) {
          if (!live()) return;
          const errMsg = typeof projectBoardReportErrorMessage === 'function'
            ? projectBoardReportErrorMessage(err)
            : boardEditorErrorText(err);
          postToPreviewFrame({ type: 'launchpad:mgmt-editor:upload-asset-result', reqId, ok: false, error: errMsg });
        }
      })();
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
      state.assistant?.syncSelection();
    } else if (msg.type === 'launchpad:board-picker:cancelled') {
      state.pickMode = false;
      renderToolbar();
    } else if (
      msg.type === 'launchpad:board-picker:tab-changed'
      && typeof msg.tab === 'string'
      && BOARD_BUILTIN_TAB_MAP[msg.tab]
      && state.selectedTabKind === 'builtin'
      && state.selectedBuiltinTab !== msg.tab
    ) {
      state.selectedBuiltinTab = msg.tab;
      state.selectedRegion = null;
      boardEditorSyncUrlTab(projectId, msg.tab);
      renderLiveTabBar();
      renderToolbar();
      renderSidePane();
      syncPreviewPickerState();
      if (isMgmtCanvasActive() && !state.mgmt.bundle && !state.mgmt.loading) {
        void loadMgmtBundle();
      }
      state.assistant?.syncSelection();
    }
  };

  const onWindowKeyDown = ev => {
    const lockedPeriod = Boolean(!state.mgmt.isDraftNewPeriod && state.mgmt.bundle?.report?.period_locked);
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's' && live() && isMgmtCanvasActive() && state.data?.can_configure && state.mgmt.editable && !lockedPeriod) {
      ev.preventDefault();
      void saveMgmtAll();
      return;
    }
    if (ev.key === 'Escape' && live() && !document.querySelector('dialog[open]')) {
      if (state.mgmt.aiDrawerOpen) {
        state.mgmt.aiDrawerOpen = false;
        renderSidePane();
        renderToolbar();
        return;
      }
      if (state.renamingSlug) {
        state.renamingSlug = null;
        renderLiveTabBar();
        return;
      }
      if (state.pickMode) {
        setPickMode(false);
      }
    }
  };

  window.addEventListener('message', onWindowMessage);
  window.addEventListener('keydown', onWindowKeyDown);

  const observer = typeof MutationObserver === 'function'
    ? new MutationObserver(() => {
        if (!host.isConnected) {
          clearTimeout(flashTimer);
          window.removeEventListener('message', onWindowMessage);
          window.removeEventListener('keydown', onWindowKeyDown);
          document.body.classList.remove('board-editor-mode');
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
    clearTimeout(flashTimer);
    flashTimer = null;
    state.flash = text ? { text, tone } : null;
    renderToast();
    if (text && (tone === 'success' || tone === 'info')) {
      flashTimer = setTimeout(() => {
        if (!live()) return;
        state.flash = null;
        renderToast();
      }, 6500);
    }
  }

  function pickDefaultViewForExt(ext) {
    if (!ext) return 'published';
    if (ext.has_published_artifact) return 'published';
    if (ext.latest_preview_run_id) return 'dry_run';
    return 'published';
  }

  async function ensurePreviewSession(forceReload = false) {
    if (state.selectedTabKind === 'builtin') {
      const tabId = state.selectedBuiltinTab || 'overview';
      // Reuse existing mounted builtin preview session when switching between built-in tabs!
      if (
        !forceReload
        && state.previewSession?.source === 'builtin'
        && previewIframeEl
        && previewIframeEl.isConnected
      ) {
        postToPreviewFrame({ type: 'launchpad:board-picker:set-tab', tab: tabId });
        postToPreviewFrame({ type: 'launchpad:board-picker:clear-highlight' });
        return;
      }

      const desiredKey = `builtin:${forceReload ? ++state.previewNonceCounter : state.previewNonceCounter}`;
      if (!forceReload && state.previewSession?.source === 'builtin' && state.previewSessionKey === desiredKey) {
        return;
      }

      const mySeq = ++sessionSeq;
      state.previewLoading = true;
      state.previewError = null;
      state.previewErrorCode = null;
      state.previewSession = null;
      renderViewportContent();

      try {
        const session = await api(
          `/api/repositories/${encodeURIComponent(projectId)}/board/editor/builtin-preview-session`,
          'POST',
          { tab: tabId },
        );
        if (!live() || mySeq !== sessionSeq) return;
        state.previewSession = session;
        state.previewSessionKey = desiredKey;
        state.previewLoading = false;
        state.previewError = null;
        state.previewErrorCode = null;
        renderViewportContent();
        renderToolbar();
        state.assistant?.syncSelection();
      } catch (err) {
        if (!live() || mySeq !== sessionSeq) return;
        state.previewSession = null;
        state.previewLoading = false;
        state.previewError = err;
        state.previewErrorCode = err?.code || null;
        renderViewportContent();
        renderToolbar();
        state.assistant?.syncSelection();
      }
      return;
    }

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

    const desiredKey = `ext:${ext.slug}:${source}:${runId || ''}:${forceReload ? ++state.previewNonceCounter : state.previewNonceCounter}`;
    if (!forceReload && state.previewSession && state.previewSessionKey === desiredKey) {
      return;
    }

    const mySeq = ++sessionSeq;
    state.previewLoading = true;
    state.previewError = null;
    state.previewErrorCode = null;
    state.previewSession = null;
    renderViewportContent();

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
      renderViewportContent();
      renderToolbar();
      state.assistant?.syncSelection();
    } catch (err) {
      if (!live() || mySeq !== sessionSeq) return;
      state.previewSession = null;
      state.previewLoading = false;
      state.previewError = err;
      state.previewErrorCode = err?.code || null;
      renderViewportContent();
      renderToolbar();
      state.assistant?.syncSelection();
    }
  }

  async function loadEditorState({
    flashText = null,
    flashTone = 'success',
    preferredSlug = null,
    preferredBuiltinTab = null,
    preferredView = null,
    forceReloadFrame = false,
  } = {}) {
    state.loading = !state.data;
    state.loadError = null;
    try {
      const prevKind = state.selectedTabKind;
      const prevExt = currentExtension();
      const prevBuiltin = state.selectedBuiltinTab;
      const data = await api(`/api/repositories/${encodeURIComponent(projectId)}/board/editor`);
      if (!live()) return;
      state.data = data;
      state.loading = false;

      const list = Array.isArray(data.extensions) ? data.extensions : [];
      const visibleBuiltins = boardEditorVisibleBuiltinTabs(data.board?.config);
      const currentTarget = state.selectedTabKind === 'extension'
        ? state.selectedSlug
        : state.selectedTabKind === 'builtin'
          ? state.selectedBuiltinTab
          : null;
      const wanted = preferredSlug || preferredBuiltinTab || currentTarget || boardEditorQueryTab(location.hash);

      let nextKind = 'empty';
      let nextSlug = null;
      let nextBuiltin = visibleBuiltins[0]?.id || 'overview';

      if (preferredBuiltinTab && BOARD_BUILTIN_TAB_MAP[preferredBuiltinTab]) {
        nextKind = 'builtin';
        nextBuiltin = preferredBuiltinTab;
      } else if (preferredSlug && list.some(e => e.slug === preferredSlug)) {
        nextKind = 'extension';
        nextSlug = preferredSlug;
      } else if (wanted && list.some(e => e.slug === wanted)) {
        nextKind = 'extension';
        nextSlug = wanted;
      } else if (wanted && BOARD_BUILTIN_TAB_MAP[wanted]) {
        nextKind = 'builtin';
        nextBuiltin = wanted;
      } else if (list.length > 0) {
        nextKind = 'extension';
        nextSlug = list[0].slug;
      } else {
        nextKind = 'empty';
      }

      const targetChanged = nextKind !== prevKind
        || (nextKind === 'extension' && nextSlug !== prevExt?.slug)
        || (nextKind === 'builtin' && nextBuiltin !== prevBuiltin);

      state.selectedTabKind = nextKind;
      state.selectedSlug = nextSlug;
      if (nextKind === 'builtin') state.selectedBuiltinTab = nextBuiltin;
      if (state.renamingSlug && !list.some(e => e.slug === state.renamingSlug)) {
        state.renamingSlug = null;
      }

      boardEditorSyncUrlTab(projectId, nextKind === 'extension' ? nextSlug : nextKind === 'builtin' ? nextBuiltin : null);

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
              ? (nextKind === 'builtin' ? '已切换到内置页签，原自定义标签页的变更预览已失效。' : '目标自定义标签页已不存在，已清除旧预览。')
              : targetChanged
                ? `已切换到标签页「${nextExt.title}」，旧标签页的变更预览已失效。`
                : '标签页或脚本版本已发生变化，旧变更预览已清除。',
          );
        }
      }
      if (targetChanged) {
        state.selectedRegion = null;
      }

      if (nextKind === 'extension') {
        if (preferredView) {
          state.viewMode = preferredView;
        } else if (targetChanged || !state.previewSession || state.previewSession.source === 'builtin') {
          state.viewMode = pickDefaultViewForExt(nextExt);
        }
      }

      renderShell();
      if (flashText) setFlash(flashText, flashTone);
      if (nextKind === 'builtin') {
        if (nextBuiltin === 'management' && !state.mgmt.bundle) {
          void loadMgmtBundle('', { silent: true });
        }
        await ensurePreviewSession(forceReloadFrame || prevKind !== 'builtin');
      } else if (nextKind === 'extension' && nextExt && state.viewMode !== 'diff') {
        await ensurePreviewSession(forceReloadFrame || targetChanged);
      }
    } catch (err) {
      if (!live()) return;
      state.loading = false;
      state.loadError = err;
      renderShell();
    }
  }

  async function selectBuiltinTab(tabId) {
    if (!BOARD_BUILTIN_TAB_MAP[tabId]) return;
    if (state.selectedTabKind === 'builtin' && state.selectedBuiltinTab === tabId && state.previewSession?.source === 'builtin') {
      return;
    }
    if (isMgmtCanvasActive() && tabId !== 'management') {
      if (!(await confirmDiscardMgmtDirty(`切换到「${BOARD_BUILTIN_TAB_MAP[tabId].label}」`))) return;
      state.mgmt.dirty = false;
      state.mgmt.roadmapDirty = false;
      state.mgmt.periodDirty = false;
      postToPreviewFrame({ type: 'launchpad:mgmt-editor:discard' });
    }
    const wasBuiltin = state.selectedTabKind === 'builtin' && state.previewSession?.source === 'builtin' && previewIframeEl?.isConnected;
    state.renamingSlug = null;
    if (tabId !== 'management') state.mgmt.aiDrawerOpen = false;
    state.selectedTabKind = 'builtin';
    state.selectedSlug = null;
    state.selectedBuiltinTab = tabId;
    state.selectedRegion = null;
    if (state.activePreview) {
      state.activePreview = null;
      state.assistant?.notifyInvalidation(`已切换到内置页签「${BOARD_BUILTIN_TAB_MAP[tabId].label}」，原自定义标签页的变更预览已失效。`);
    }
    boardEditorSyncUrlTab(projectId, tabId);
    renderLiveTabBar();
    renderToolbar();
    renderSidePane();
    syncPreviewPickerState();
    state.assistant?.syncSelection();
    if (wasBuiltin) {
      postToPreviewFrame({ type: 'launchpad:board-picker:set-tab', tab: tabId });
      postToPreviewFrame({ type: 'launchpad:board-picker:clear-highlight' });
      if (tabId === 'management') {
        if (!state.mgmt.bundle && !state.mgmt.loading) {
          void loadMgmtBundle();
        } else if (!state.mgmt.dirty) {
          syncMgmtToFrame('launchpad:mgmt-editor:init');
        }
      }
      return;
    }
    if (tabId === 'management' && !state.mgmt.bundle && !state.mgmt.loading) {
      void loadMgmtBundle();
    }
    await ensurePreviewSession(true);
  }

  async function selectCustomTab(slug) {
    if (!slug) return;
    if (state.selectedTabKind === 'extension' && state.selectedSlug === slug) return;
    if (isMgmtCanvasActive() && !(await confirmDiscardMgmtDirty(`切换到「${slug}」`))) return;
    state.renamingSlug = null;
    state.mgmt.aiDrawerOpen = false;
    state.selectedTabKind = 'extension';
    state.selectedSlug = slug;
    state.selectedRegion = null;
    if (state.activePreview && state.activePreview.slug !== slug) {
      state.activePreview = null;
      state.assistant?.notifyInvalidation(`已切换到标签页「${slug}」，原标签页的变更预览已失效。`);
    }
    boardEditorSyncUrlTab(projectId, slug);
    const ext = currentExtension();
    state.viewMode = pickDefaultViewForExt(ext);
    renderLiveTabBar();
    renderToolbar();
    renderSidePane();
    state.assistant?.syncSelection();
    await ensurePreviewSession(true);
  }

  async function submitInlineRename(ext, rawTitle) {
    if (!ext || !state.data?.can_configure || state.renamingBusy) return;
    const nextTitle = String(rawTitle || '').trim();
    if (!nextTitle || nextTitle.length > 64) {
      setFlash('标签页显示名称需为 1–64 个字符。', 'error');
      const inp = liveChromeSlotEl?.querySelector('[data-testid="board-tab-rename-input"]');
      if (inp) inp.focus();
      return;
    }
    if (nextTitle === ext.title) {
      state.renamingSlug = null;
      renderLiveTabBar();
      return;
    }
    state.renamingBusy = true;
    renderLiveTabBar();
    try {
      const updated = await api(
        `/api/repositories/${encodeURIComponent(projectId)}/board/extensions/${encodeURIComponent(ext.slug)}`,
        'PUT',
        { expected_revision: ext.revision, title: nextTitle },
      );
      if (!live()) return;
      const savedExt = updated?.extension;
      if (savedExt && Array.isArray(state.data?.extensions)) {
        state.data.extensions = state.data.extensions.map(item => (
          item.slug === ext.slug
            ? {
                ...item,
                ...savedExt,
                has_published_artifact: item.has_published_artifact,
                latest_preview_run_id: item.latest_preview_run_id,
                public_tab_url: item.public_tab_url,
              }
            : item
        ));
      }
      state.renamingSlug = null;
      if (state.activePreview?.slug === ext.slug) {
        state.activePreview = null;
        state.assistant?.notifyInvalidation(`已将标签页重命名为「${nextTitle}」（版本更新），旧变更预览已清除。`);
      }
      renderLiveTabBar();
      renderToolbar();
      state.assistant?.syncSelection();
      setFlash(`已将标签页重命名为「${nextTitle}」并同步至公开看板导航。`, 'success');
    } catch (err) {
      if (!live()) return;
      setFlash('重命名失败：' + boardEditorErrorText(err), 'error');
      if (err?.code === 'board_extension_revision_conflict' || err?.code === 'board_extension_not_found') {
        state.renamingSlug = null;
        await loadEditorState();
      }
    } finally {
      state.renamingBusy = false;
      if (live()) renderLiveTabBar();
    }
  }

  async function runBuiltinCollect() {
    if (!state.data?.can_configure || state.runningCollect) return;
    state.runningCollect = true;
    setFlash('已触发内置公开看板重新采集，请稍候…', 'info');
    renderToolbar();
    try {
      await api(`/api/repositories/${encodeURIComponent(projectId)}/board/collect`, 'POST', {});
      if (!live()) return;
      await loadEditorState({
        flashText: '已提交内置公开看板重新采集任务；采集完成后点击任意内置页签即可看到最新快照。',
        flashTone: 'success',
        preferredBuiltinTab: state.selectedTabKind === 'builtin' ? state.selectedBuiltinTab : 'overview',
        forceReloadFrame: true,
      });
    } catch (err) {
      if (!live()) return;
      setFlash('触发采集失败：' + boardEditorErrorText(err), 'error');
    } finally {
      state.runningCollect = false;
      if (live()) renderToolbar();
    }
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
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(slug) || ['overview', 'management', 'issues', 'prs', 'ci'].includes(slug)) {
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
    openDialog('新建自定义静态标签页（与线上同风格响应式模板）', (body, dlg) => {
      body.append(
        note('将在 $BOARD_SCRIPTS_DIR/<slug>/build.mjs 写入零依赖响应式构建脚本（完全对齐线上公开看板暖白视觉与深色模式，内置 KPI 卡片、交互式历史趋势 SVG 图表、分布条形图、AI 洞察与可搜索可排序表格，读取真实快照与 $BOARD_DATA_DIR，绝不填假数据），并注册标准 public_board_extensions 标签页。'),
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
            const tEv = segmentedField('事件来源', [
              ['workflow_run', '工作流完成', 'workflow_run：Actions 工作流完成后触发。'],
              ['workflow_job', '作业完成', 'workflow_job：Actions 作业完成后触发。'],
              ['board_data.uploaded', '数据上传', 'board_data.uploaded：OIDC 数据上传后触发。'],
            ], { name: 'trig_event' });
            const tFilter = input('trig_filter', '', { placeholder: '工作流路径（如 .github/workflows/ci.yml）或数据前缀（如 ci-metrics）' });
            const tRuleSel = document.createElement('select');
            boundRules.forEach(r => tRuleSel.add(new Option(`${r.name} (${r.path_prefix}/)`, r.id)));
            const tInstr = textarea('trig_instr', `读取最新运行或数据事实，输出结构化诊断结果并通过 write_board_data 写入 ${boundRules[0].path_prefix}/latest.json。`, { rows: 3 });
            const tErr = element('p', '', 'view-error');
            const tBtn = element('button', '创建事件触发器', 'btn-secondary');
            tBtn.type = 'submit';
            tBtn.dataset.testid = 'board-ai-refresh-create-trigger';
            const tg = element('div', '', 'board-inspector-grid');
            tg.append(field('触发器名称', tName), tEv, field('过滤条件（工作流或目录前缀）', tFilter), field('绑定写入规则', tRuleSel));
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
          const autoLink = element('a', '前往「项目设置 → 自动化规则」管理事件触发器与脚本 →', 'button-link quiet');
          autoLink.href = `#/projects/${encodeURIComponent(projectId)}/automation`;
          const schedLink = element('a', '前往「项目设置 → 定时与通知」管理定时任务 →', 'button-link quiet');
          schedLink.href = `#/projects/${encodeURIComponent(projectId)}/schedules`;
          sec3.append(autoLink, schedLink);
          body.append(sec3);
        } catch (err) {
          body.replaceChildren(element('p', '读取 AI 刷新配置失败：' + boardEditorErrorText(err), 'view-error'));
        }
      };

      void renderModal();
    });
  }

  const toolbarSlot = element('div', '', 'board-editor-toolbar-slot');
  const bodySlot = element('div', '', 'board-editor-body-slot');
  const toastSlot = element('div', '', 'board-editor-toast-slot');
  host.append(toolbarSlot, bodySlot, toastSlot);

  let canvasPaneEl = null;

  function renderToast() {
    toastSlot.replaceChildren();
    if (!state.flash) return;
    const cls = state.flash.tone === 'error' ? 'is-error' : state.flash.tone === 'success' ? 'is-success' : state.flash.tone === 'warn' ? 'is-warn' : '';
    const toast = element('div', '', `board-editor-toast ${cls}`);
    toast.setAttribute('role', state.flash.tone === 'error' ? 'alert' : 'status');
    toast.dataset.testid = 'board-editor-flash';
    const textSpan = element('span', state.flash.text);
    const closeBtn = button('×', () => setFlash(null), 'quiet board-editor-toast-close');
    closeBtn.setAttribute('aria-label', '关闭提示');
    toast.append(textSpan, closeBtn);
    toastSlot.append(toast);
  }

  function renderToolbar() {
    if (!state.data) {
      toolbarSlot.replaceChildren();
      return;
    }
    const ext = currentExtension();
    const builtinMeta = currentBuiltinMeta();
    const isCustom = Boolean(ext);
    const isBuiltin = Boolean(builtinMeta);
    const isMgmt = isMgmtCanvasActive();
    const canConfigure = state.data.can_configure === true;
    const hasOrigin = Boolean(state.data.board_origin?.origin);
    const boardEnabled = Boolean(state.data.board?.enabled);

    const bar = element('div', '', 'board-editor-toolbar' + (isMgmt ? ' is-mgmt-toolbar' : ''));
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', isMgmt ? '项目管理直接编辑工具栏' : '公开看板编辑器工具栏');
    bar.dataset.testid = 'board-editor-toolbar';

    const srHeading = element('h1', '公开看板', 'board-editor-sr-only');
    bar.append(srHeading);

    // Dedicated slim single toolbar when editing `#management` directly on full-width canvas
    if (isMgmt) {
      const left = element('div', '', 'board-editor-toolbar-group');
      const back = element('a', '看板设置', 'button-link quiet');
      back.href = `#/projects/${encodeURIComponent(projectId)}/integrations?tab=board`;
      back.title = `${repoFullName} · 打开公开看板设置（公开开关、阈值、OIDC 与脚本管理）`;
      back.setAttribute('aria-label', '看板设置');
      back.dataset.testid = 'board-editor-settings-link';
      left.append(back);

      const periods = Array.isArray(state.mgmt.bundle?.periods) ? state.mgmt.bundle.periods : [];
      const currentRep = !state.mgmt.isDraftNewPeriod ? state.mgmt.bundle?.report : null;
      const isDraftCycle = Boolean(currentRep?.cycle_state === 'draft');
      const isPeriodLocked = Boolean(currentRep?.period_locked);
      const hasProtectedTrail = Boolean(
        !isDraftCycle && Array.isArray(currentRep?.weekly_plan) && currentRep.weekly_plan.some(
          it => it && (it.locked_plan || (it.progress_updates?.length ?? 0) > 0 || (it.change_log?.length ?? 0) > 0),
        ),
      );
      const latestActivePeriod = periods.find(p => p.cycle_state === 'active') || periods.find(p => !p.period_locked) || null;
      const draftPeriodKey = state.mgmt.bundle?.draft_period_key || periods.find(p => p.cycle_state === 'draft')?.period_key || null;
      const periodSel = document.createElement('select');
      periodSel.className = 'board-mgmt-period-select';
      periodSel.setAttribute('aria-label', '切换汇报周期');
      periodSel.dataset.testid = 'board-mgmt-period-select';
      if (state.mgmt.isDraftNewPeriod) {
        const draftOpt = document.createElement('option');
        draftOpt.value = '__new__';
        draftOpt.textContent = `新建：${state.mgmt.periodKey || state.mgmt.draftPeriodKey || '未保存'}`;
        draftOpt.selected = true;
        periodSel.append(draftOpt);
      }
      periods.forEach((p) => {
        const opt = document.createElement('option');
        opt.value = p.period_key;
        const statusTag = p.cycle_state === 'draft'
          ? '筹备中 · 未公开'
          : (p.period_locked || p.cycle_state === 'archived' ? '已封存' : '进行中');
        const parts = [p.period_label, statusTag].filter(Boolean);
        const suffix = parts.length ? `（${parts.join(' · ')}）` : '';
        opt.textContent = `${p.period_key}${suffix}`;
        if (!state.mgmt.isDraftNewPeriod && p.period_key === state.mgmt.selectedPeriodKey) opt.selected = true;
        periodSel.append(opt);
      });
      if (!periods.length && !state.mgmt.isDraftNewPeriod) {
        const opt = document.createElement('option');
        opt.value = '__new__';
        opt.textContent = state.mgmt.loading ? '读取周期中…' : '暂无周期';
        periodSel.append(opt);
      }
      periodSel.disabled = state.mgmt.loading || state.mgmt.saving || state.mgmt.startingCycle;
      periodSel.addEventListener('change', () => {
        if (periodSel.value && periodSel.value !== '__new__') {
          void switchMgmtPeriod(periodSel.value);
        }
      });
      left.append(periodSel);

      if (canConfigure) {
        const busy = state.mgmt.saving || state.mgmt.rollingOver || state.mgmt.startingCycle || state.mgmt.syncingInherited;
        if (isDraftCycle) {
          const syncBtn = button(state.mgmt.syncingInherited ? '同步中…' : '↻ 同步上周变动', () => { void syncMgmtInherited(); }, 'quiet');
          syncBtn.disabled = busy;
          syncBtn.title = '从上一周期增量同步新增或已完结的遗留/质量/生态/沿用板块条目（不覆盖草稿中已手改内容）';
          syncBtn.dataset.testid = 'board-mgmt-sync-inherited-btn';
          left.append(syncBtn);
        } else if (periods.length > 0 && !state.mgmt.isDraftNewPeriod) {
          const nextLabelKey = draftPeriodKey || suggestNextUnusedPeriod().periodKey;
          const prepBtn = button(
            state.mgmt.syncingInherited ? '准备中…' : `筹备下周 ${nextLabelKey} ▸`,
            () => { void prepareNextDraftCycle(); },
            'quiet',
          );
          prepBtn.disabled = busy;
          prepBtn.title = draftPeriodKey
            ? `切换到筹备草稿 ${draftPeriodKey}（未公开）编排下周计划`
            : `预建下周筹备草稿 ${nextLabelKey}（未公开）并自动沿用未完结事项`;
          prepBtn.dataset.testid = 'board-mgmt-prepare-next-btn';
          left.append(prepBtn);
        }

        const moreDetails = document.createElement('details');
        moreDetails.className = 'board-mgmt-more';
        const moreSum = element('summary', '···', 'board-mgmt-more-trigger');
        moreSum.setAttribute('aria-label', '更多操作');
        moreSum.dataset.testid = 'board-mgmt-more-btn';
        const moreMenu = element('div', '', 'board-mgmt-more-menu');

        const newBtn = button('+ 新建周期', () => {
          moreDetails.open = false;
          void openMgmtNewPeriodModal();
        }, 'quiet');
        newBtn.disabled = busy;
        newBtn.dataset.testid = 'board-mgmt-new-period-btn';
        moreMenu.append(newBtn);

        if (periods.length) {
          const rollBtn = button(state.mgmt.rollingOver ? '结转中…' : '↻ 传统结转（旧下周计划）', () => {
            moreDetails.open = false;
            void openMgmtRolloverModal();
          }, 'quiet');
          rollBtn.disabled = busy;
          rollBtn.title = '兼容传统模式：从历史周期的「下周计划」结转至新周期';
          rollBtn.dataset.testid = 'board-mgmt-rollover-btn';
          moreMenu.append(rollBtn);
        }

        if (!state.mgmt.isDraftNewPeriod && state.mgmt.selectedPeriodKey && (isDraftCycle || (!isPeriodLocked && !hasProtectedTrail))) {
          const delBtn = button(
            state.mgmt.deleting ? '删除中…' : (isDraftCycle ? `删除草稿 ${state.mgmt.selectedPeriodKey}` : `删除 ${state.mgmt.selectedPeriodKey}`),
            () => {
              moreDetails.open = false;
              void deleteMgmtCurrentPeriod();
            },
            'quiet destructive',
          );
          delBtn.disabled = state.mgmt.deleting || busy;
          delBtn.dataset.testid = 'board-mgmt-delete-period-btn';
          moreMenu.append(delBtn);
        }
        if (typeof isSuperAdminUser === 'function' && isSuperAdminUser()) {
          const schedLink = element('a', '全局兜底封存时间 ↗', 'button-link quiet');
          schedLink.href = '#/settings/access';
          schedLink.dataset.testid = 'board-mgmt-schedule-settings-link';
          moreMenu.append(schedLink);
        }
        if (boardEnabled && hasOrigin) {
          const collectBtn = button(state.runningCollect ? '采集中…' : '刷新看板快照', () => {
            moreDetails.open = false;
            void runBuiltinCollect();
          }, 'quiet');
          collectBtn.disabled = state.runningCollect;
          collectBtn.dataset.testid = 'board-editor-collect-builtin';
          moreMenu.append(collectBtn);
        }
        if (boardEnabled && state.data.board?.url) {
          const openLive = link(`${state.data.board.url}#management`, '打开公开页 ↗', 'button-link quiet');
          openLive.dataset.testid = 'board-editor-open-public';
          moreMenu.append(openLive);
        }
        moreDetails.append(moreSum, moreMenu);
        if (moreMenu.childElementCount > 0) left.append(moreDetails);
      } else {
        const roPill = element('span', '只读模式', 'board-editor-pill is-info');
        roPill.dataset.testid = 'board-editor-readonly-banner';
        left.append(roPill);
      }

      const center = element('div', '', 'board-editor-toolbar-group');
      if (canConfigure && !isPeriodLocked) {
        const editSeg = element('div', '', 'board-editor-seg');
        editSeg.setAttribute('role', 'group');
        editSeg.setAttribute('aria-label', '画布编辑与预览切换');
        for (const [isEdit, label, tid] of [
          [true, '✎ 直接编辑', 'board-mgmt-mode-edit'],
          [false, '预览只读', 'board-mgmt-mode-preview'],
        ]) {
          const active = state.mgmt.editable === isEdit;
          const b = button(label, () => {
            if (state.mgmt.editable === isEdit) return;
            state.mgmt.editable = isEdit;
            postToPreviewFrame({ type: 'launchpad:mgmt-editor:set-editable', editable: isEdit });
            renderToolbar();
          }, active ? 'quiet is-active' : 'quiet');
          b.setAttribute('aria-pressed', active ? 'true' : 'false');
          b.dataset.testid = tid;
          editSeg.append(b);
        }
        center.append(editSeg);
      } else if (isPeriodLocked) {
        const lockedPill = element('span', '', 'board-editor-pill is-warn');
        const svgNs = 'http://www.w3.org/2000/svg';
        const lockSvg = document.createElementNS(svgNs, 'svg');
        lockSvg.setAttribute('width', '12');
        lockSvg.setAttribute('height', '12');
        lockSvg.setAttribute('viewBox', '0 0 16 16');
        lockSvg.setAttribute('fill', 'none');
        lockSvg.setAttribute('stroke', 'currentColor');
        lockSvg.setAttribute('stroke-width', '1.7');
        lockSvg.setAttribute('stroke-linecap', 'round');
        lockSvg.setAttribute('stroke-linejoin', 'round');
        lockSvg.setAttribute('aria-hidden', 'true');
        const lockBody = document.createElementNS(svgNs, 'rect');
        lockBody.setAttribute('x', '3.2'); lockBody.setAttribute('y', '7'); lockBody.setAttribute('width', '9.6'); lockBody.setAttribute('height', '6.8'); lockBody.setAttribute('rx', '1.6');
        const lockArc = document.createElementNS(svgNs, 'path');
        lockArc.setAttribute('d', 'M5.2 7V5a2.8 2.8 0 0 1 5.6 0v2');
        lockSvg.append(lockBody, lockArc);
        lockedPill.append(lockSvg, document.createTextNode('已封存只读'));
        lockedPill.dataset.testid = 'board-mgmt-period-locked-pill';
        lockedPill.title = '该历史周期已过封存时间或已结转至新周期，整期只读不可修改或删除。';
        center.append(lockedPill);
      }

      const vpSeg = element('div', '', 'board-editor-seg');
      vpSeg.setAttribute('role', 'group');
      vpSeg.setAttribute('aria-label', '多分辨率视口预览');
      vpSeg.dataset.testid = 'board-editor-viewport-switcher';
      for (const [key, label, title] of [
        ['auto', '自适应', '自适应视口'],
        ['1440', '1440', '宽屏桌面 1440px'],
        ['390', '390', '手机 390px'],
      ]) {
        const b = button(label, () => {
          state.viewport = key;
          if (viewportFrameEl) viewportFrameEl.dataset.viewport = key;
          renderToolbar();
        }, state.viewport === key ? 'quiet is-active' : 'quiet');
        b.title = title;
        b.setAttribute('aria-pressed', state.viewport === key ? 'true' : 'false');
        b.dataset.testid = `board-viewport-${key}`;
        vpSeg.append(b);
      }
      center.append(vpSeg);

      const right = element('div', '', 'board-editor-toolbar-group');
      const aiBtn = button(state.mgmt.aiDrawerOpen ? '✦ 收起助手' : '✦ AI 助手', () => {
        state.mgmt.aiDrawerOpen = !state.mgmt.aiDrawerOpen;
        renderSidePane();
        renderToolbar();
      }, state.mgmt.aiDrawerOpen ? 'btn-secondary' : 'quiet');
      aiBtn.dataset.testid = 'board-mgmt-ai-toggle';
      aiBtn.setAttribute('aria-expanded', state.mgmt.aiDrawerOpen ? 'true' : 'false');
      right.append(aiBtn);

      if (canConfigure && !isPeriodLocked) {
        if (state.mgmt.dirty) {
          const dirtyPill = element('span', '● 未保存', 'board-editor-pill is-warn');
          dirtyPill.dataset.testid = 'board-mgmt-dirty-pill';
          const discardBtn = button('放弃', () => {
            postToPreviewFrame({ type: 'launchpad:mgmt-editor:discard' });
          }, 'quiet');
          discardBtn.disabled = state.mgmt.saving || state.mgmt.startingCycle;
          discardBtn.dataset.testid = 'board-mgmt-discard-btn';
          right.append(dirtyPill, discardBtn);
        }
        const saveBtn = button(
          state.mgmt.saving ? '保存中…' : (isDraftCycle ? '保存草稿' : '保存并发布'),
          () => { void saveMgmtAll(); },
          isDraftCycle ? 'btn-secondary' : 'btn-primary',
        );
        saveBtn.disabled = state.mgmt.saving || state.mgmt.startingCycle || (!state.mgmt.dirty && !state.mgmt.isDraftNewPeriod);
        saveBtn.title = isDraftCycle
          ? '保存当前筹备草稿（未公开，Ctrl/Cmd+S）'
          : '保存 Roadmap 与本期汇报并即时发布到公开看板（Ctrl/Cmd+S）';
        saveBtn.dataset.testid = 'board-mgmt-save-btn';
        right.append(saveBtn);

        if (isDraftCycle) {
          const startBtn = button(
            state.mgmt.startingCycle ? '启动中…' : '封存上周并启动本周',
            () => { void startMgmtCycle(); },
            'btn-primary',
          );
          startBtn.disabled = state.mgmt.saving || state.mgmt.startingCycle || Boolean(state.mgmt.validationError);
          startBtn.title = '封存上一周期为只读归档，公开并锁定本周计划基线，同时预建下周筹备草稿';
          startBtn.dataset.testid = 'board-mgmt-start-cycle-btn';
          right.append(startBtn);
        }
      } else if (isPeriodLocked && latestActivePeriod) {
        const backCurBtn = button(`回到当前 ${latestActivePeriod.period_key}`, () => {
          void switchMgmtPeriod(latestActivePeriod.period_key);
        }, 'btn-primary');
        backCurBtn.dataset.testid = 'board-mgmt-back-current-btn';
        right.append(backCurBtn);
      } else if (boardEnabled && state.data.board?.url) {
        const openLive = link(`${state.data.board.url}#management`, '公开页 ↗', 'button-link quiet');
        openLive.dataset.testid = 'board-editor-open-public';
        right.append(openLive);
      }

      bar.append(left, center, right);
      toolbarSlot.replaceChildren(bar);
      return;
    }

    // Left: board settings shortcut + active tab/board status badge + read-only indicator
    const left = element('div', '', 'board-editor-toolbar-group');
    const back = element('a', '看板设置', 'button-link quiet');
    back.href = `#/projects/${encodeURIComponent(projectId)}/integrations?tab=board`;
    back.title = `${repoFullName} · 打开公开看板设置（公开开关、阈值、OIDC 与脚本管理）`;
    back.setAttribute('aria-label', '看板设置');
    back.dataset.testid = 'board-editor-settings-link';
    left.append(back);

    if (ext) {
      const statusText = !ext.enabled ? '已停用' : ext.has_published_artifact ? '已发布' : '未发布';
      const statusCls = !ext.enabled ? '' : ext.has_published_artifact ? 'is-good' : 'is-warn';
      const statusPill = element('span', statusText, `board-editor-pill ${statusCls}`);
      statusPill.dataset.testid = 'board-editor-status-pill';
      statusPill.title = `${ext.title} (${ext.slug}) · 标签 r${ext.revision} · 脚本 r${state.data.scripts_revision}`;
      left.append(statusPill);
    } else if (builtinMeta) {
      const statusPill = element('span', `内置 · ${builtinMeta.label}`, 'board-editor-pill is-info');
      statusPill.dataset.testid = 'board-editor-status-pill';
      statusPill.title = '托管公开看板原生内置页签（与线上完全一致，只读预览；自定义标签页可在下方标签栏新增与编辑）';
      left.append(statusPill);
    } else {
      const boardStatusText = !hasOrigin
        ? '待配看板域名'
        : !boardEnabled
          ? '公开看板未开启'
          : state.data.board?.has_builtin_snapshot
            ? '内置看板已就绪'
            : '等待首次采集';
      const boardStatusCls = !hasOrigin || !boardEnabled
        ? 'is-warn'
        : state.data.board?.has_builtin_snapshot
          ? 'is-good'
          : 'is-info';
      const statusPill = element('span', boardStatusText, `board-editor-pill ${boardStatusCls}`);
      statusPill.dataset.testid = 'board-editor-status-pill';
      left.append(statusPill);
    }

    if (!canConfigure) {
      const roPill = element('span', '只读模式', 'board-editor-pill is-info');
      roPill.dataset.testid = 'board-editor-readonly-banner';
      roPill.title = '当前账号为只读模式：可切换内置与自定义标签页、多分辨率视口与点选区块，不能新建、重命名、保存脚本或发布。';
      left.append(roPill);
    }

    // Center: view switcher (custom tabs) + viewport switcher + mode switcher (Interact / Select)
    const center = element('div', '', 'board-editor-toolbar-group');
    if (isCustom || isBuiltin) {
      if (isCustom) {
        const viewSeg = element('div', '', 'board-editor-seg');
        viewSeg.setAttribute('role', 'group');
        viewSeg.setAttribute('aria-label', '预览视图切换');
        for (const [m, label, title, tid] of [
          ['published', '线上', '线上已发布版本', 'board-view-published'],
          ['dry_run', '试跑', '试跑预览（Dry-run）', 'board-view-dry-run'],
          ['diff', 'Diff', '待确认代码与配置变更 Diff', 'board-view-diff'],
        ]) {
          const isActive = state.viewMode === m;
          const hasPending = m === 'diff' && Boolean(state.activePreview);
          const b = button(label, () => {
            state.viewMode = m;
            if (m === 'diff') {
              renderToolbar();
              renderViewportContent();
            } else {
              renderToolbar();
              void ensurePreviewSession(false);
            }
          }, 'quiet' + (isActive ? ' is-active' : '') + (hasPending ? ' has-pending' : ''));
          b.title = title;
          b.setAttribute('aria-pressed', isActive ? 'true' : 'false');
          b.dataset.testid = tid;
          viewSeg.append(b);
        }
        center.append(viewSeg);
      }

      const vpSeg = element('div', '', 'board-editor-seg');
      vpSeg.setAttribute('role', 'group');
      vpSeg.setAttribute('aria-label', '多分辨率视口预览');
      vpSeg.dataset.testid = 'board-editor-viewport-switcher';
      for (const [key, label, title] of [
        ['auto', '自适应', '自适应视口'],
        ['1440', '1440', '宽屏桌面 1440px'],
        ['1024', '1024', '常规笔记本 1024px'],
        ['768', '768', '平板 768px'],
        ['390', '390', '手机 390px'],
      ]) {
        const b = button(label, () => {
          state.viewport = key;
          if (viewportFrameEl) viewportFrameEl.dataset.viewport = key;
          renderToolbar();
        }, state.viewport === key ? 'quiet is-active' : 'quiet');
        b.title = title;
        b.setAttribute('aria-pressed', state.viewport === key ? 'true' : 'false');
        b.dataset.testid = `board-viewport-${key}`;
        vpSeg.append(b);
      }

      const canSwitchMode = (isBuiltin || state.viewMode !== 'diff') && Boolean(state.previewSession);
      const modeSeg = element('div', '', 'board-editor-seg board-editor-mode-seg');
      modeSeg.setAttribute('role', 'group');
      modeSeg.setAttribute('aria-label', '预览模式切换');
      modeSeg.dataset.testid = 'board-editor-mode-switcher';
      for (const [isPick, label, title, tid] of [
        [false, '交互模式', '交互模式：直接点击并操作预览页面内图表、筛选器与控件', 'board-mode-interact'],
        [true, '选择模式', '选择模式（默认）：在左侧真实页面点选区块交给右侧助手', 'board-mode-select'],
      ]) {
        const active = state.pickMode === isPick;
        const b = button(label, () => {
          if (!canSwitchMode) return;
          setPickMode(isPick);
        }, active ? 'quiet is-active' : 'quiet');
        b.disabled = !canSwitchMode;
        b.title = title;
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
        b.dataset.testid = tid;
        modeSeg.append(b);
      }

      center.append(vpSeg, modeSeg);
    }

    // Right: Custom-tab actions OR built-in tab collect/open actions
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

      const scriptsBtn = button('脚本配置', openScriptsAndConfigModal, 'quiet');
      scriptsBtn.title = '查看与编辑脚本与配置';
      scriptsBtn.dataset.testid = 'board-editor-scripts-btn';
      const aiBtn = button('AI 刷新', openAiRefreshModal, 'quiet');
      aiBtn.title = 'AI 刷新配置';
      aiBtn.dataset.testid = 'board-editor-ai-refresh-btn';
      right.append(scriptsBtn, aiBtn);

      if (ext.public_tab_url && ext.enabled && ext.has_published_artifact) {
        const openLive = link(ext.public_tab_url, '公开页 ↗', 'button-link quiet');
        openLive.title = '在新标签页打开托管公开看板页';
        openLive.dataset.testid = 'board-editor-open-public';
        right.append(openLive);
      }
    } else if (builtinMeta) {
      if (canConfigure && boardEnabled && hasOrigin) {
        const collectBtn = button(state.runningCollect ? '采集中…' : '刷新快照', () => { void runBuiltinCollect(); }, 'quiet');
        collectBtn.disabled = state.runningCollect;
        collectBtn.title = '立即触发一次内置公开看板数据采集';
        collectBtn.dataset.testid = 'board-editor-collect-builtin';
        right.append(collectBtn);
      }
      if (boardEnabled && state.data.board?.url) {
        const openLive = link(`${state.data.board.url}#${encodeURIComponent(builtinMeta.id)}`, '公开页 ↗', 'button-link quiet');
        openLive.title = '在新标签页打开托管公开看板对应内置页签';
        openLive.dataset.testid = 'board-editor-open-public';
        right.append(openLive);
      }
    } else if (boardEnabled && state.data.board?.url) {
      const openLive = link(state.data.board.url, '公开页 ↗', 'button-link quiet');
      openLive.title = '在新标签页打开托管公开看板';
      openLive.dataset.testid = 'board-editor-open-public';
      right.append(openLive);
    }

    bar.append(left, center, right);
    toolbarSlot.replaceChildren(bar);
  }

  function renderLiveTabBar() {
    if (!liveChromeSlotEl || !state.data) return;
    const canConfigure = state.data.can_configure === true;
    const builtinTabs = boardEditorVisibleBuiltinTabs(state.data.board?.config);
    const extensions = Array.isArray(state.data.extensions) ? state.data.extensions : [];
    const titleLabel = state.data.board?.config?.title_label;
    const brandText = titleLabel ? `${titleLabel} · GitHub 状态看板` : 'GitHub 状态看板';

    const chrome = element('div', '', 'board-live-chrome');
    chrome.dataset.testid = 'board-live-chrome';

    const brand = element('div', '', 'board-live-brand');
    const brandTitle = element('span', brandText, 'board-live-brand-title');
    brandTitle.title = brandText;
    const repoBadge = element('span', repoFullName, 'board-live-repo');
    repoBadge.title = repoFullName;
    brand.append(brandTitle, repoBadge);

    const tabsNav = element('div', '', 'board-live-tabs');
    tabsNav.setAttribute('role', 'tablist');
    tabsNav.setAttribute('aria-label', '公开看板标签栏');
    tabsNav.dataset.testid = 'board-editor-tab-bar';

    // 1. Built-in tabs (identical order & labels to live hosted public board)
    for (const bt of builtinTabs) {
      const isActive = state.selectedTabKind === 'builtin' && state.selectedBuiltinTab === bt.id;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'tab';
      btn.className = 'quiet board-live-tab is-builtin' + (isActive ? ' is-active' : '');
      btn.textContent = bt.label;
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
      btn.title = `内置页签「${bt.label}」· 点击预览真实线上看板`;
      btn.dataset.testid = `board-tab-builtin-${bt.id}`;
      btn.dataset.tabId = bt.id;
      btn.addEventListener('click', () => { void selectBuiltinTab(bt.id); });
      tabsNav.append(btn);
    }

    // Subtle visual divider between built-in tabs and custom static-site tabs when any exist
    if (extensions.length || canConfigure) {
      const sep = element('span', '', 'board-live-tabs-sep');
      sep.setAttribute('aria-hidden', 'true');
      tabsNav.append(sep);
    }

    // 2. Custom static-site tabs (public_board_extensions) with inline rename
    for (const item of extensions) {
      const isActive = state.selectedTabKind === 'extension' && state.selectedSlug === item.slug;
      const isEditing = canConfigure && state.renamingSlug === item.slug;

      const wrap = element('div', '', 'board-live-tab-item' + (isActive ? ' is-active' : '') + (isEditing ? ' is-editing' : ''));
      wrap.dataset.extSlug = item.slug;

      if (isEditing) {
        const form = document.createElement('form');
        form.className = 'board-live-rename-form';
        form.dataset.testid = 'board-tab-rename-form';

        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'board-live-rename-input';
        inp.value = item.title;
        inp.maxLength = 64;
        inp.required = true;
        inp.disabled = state.renamingBusy;
        inp.setAttribute('aria-label', `重命名标签页 ${item.slug}`);
        inp.dataset.testid = 'board-tab-rename-input';

        const saveBtn = document.createElement('button');
        saveBtn.type = 'submit';
        saveBtn.className = 'quiet board-live-rename-btn is-save';
        saveBtn.textContent = '✓';
        saveBtn.disabled = state.renamingBusy;
        saveBtn.title = '保存标签名称';
        saveBtn.setAttribute('aria-label', '保存标签名称');
        saveBtn.dataset.testid = 'board-tab-rename-save';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'quiet board-live-rename-btn is-cancel';
        cancelBtn.textContent = '×';
        cancelBtn.disabled = state.renamingBusy;
        cancelBtn.title = '取消重命名';
        cancelBtn.setAttribute('aria-label', '取消重命名');
        cancelBtn.dataset.testid = 'board-tab-rename-cancel';
        cancelBtn.addEventListener('click', () => {
          state.renamingSlug = null;
          renderLiveTabBar();
        });

        inp.addEventListener('keydown', ev => {
          if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            state.renamingSlug = null;
            renderLiveTabBar();
          }
        });
        form.addEventListener('submit', ev => {
          ev.preventDefault();
          void submitInlineRename(item, inp.value);
        });

        form.append(inp, saveBtn, cancelBtn);
        wrap.append(form);
        queueMicrotask(() => {
          if (inp.isConnected) {
            inp.focus();
            inp.select();
          }
        });
      } else {
        const tabBtn = document.createElement('button');
        tabBtn.type = 'button';
        tabBtn.role = 'tab';
        tabBtn.className = 'quiet board-live-tab is-custom' + (isActive ? ' is-active' : '');
        tabBtn.setAttribute('aria-selected', isActive ? 'true' : 'false');
        tabBtn.dataset.testid = `board-tab-${item.slug}`;
        tabBtn.dataset.tabSlug = item.slug;

        const statusLabel = !item.enabled ? '已停用' : item.has_published_artifact ? '已发布' : '未发布';
        tabBtn.title = `${item.title} (${item.slug}) · ${statusLabel}${canConfigure ? ' · 双击或点右侧铅笔图标重命名' : ''}`;

        const dotCls = !item.enabled ? 'is-disabled' : item.has_published_artifact ? 'is-published' : 'is-draft';
        const dot = element('span', '', `board-live-tab-dot ${dotCls}`);
        dot.setAttribute('aria-hidden', 'true');
        const labelSpan = element('span', '', 'board-live-tab-label');
        labelSpan.textContent = item.title;
        tabBtn.append(dot, labelSpan);

        tabBtn.addEventListener('click', () => { void selectCustomTab(item.slug); });
        if (canConfigure) {
          tabBtn.addEventListener('dblclick', ev => {
            ev.preventDefault();
            state.renamingSlug = item.slug;
            renderLiveTabBar();
          });
        }
        wrap.append(tabBtn);

        if (canConfigure) {
          const renameBtn = document.createElement('button');
          renameBtn.type = 'button';
          renameBtn.className = 'quiet board-live-tab-rename';
          renameBtn.textContent = '✎';
          renameBtn.title = `重命名「${item.title}」`;
          renameBtn.setAttribute('aria-label', `重命名标签页 ${item.title}`);
          renameBtn.dataset.testid = `board-tab-rename-${item.slug}`;
          renameBtn.addEventListener('click', ev => {
            ev.stopPropagation();
            state.renamingSlug = item.slug;
            renderLiveTabBar();
          });
          wrap.append(renameBtn);
        }
      }

      tabsNav.append(wrap);
    }

    // 3. Direct "+ 新建标签" button right on the tab bar
    if (canConfigure) {
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'quiet board-live-tab-add';
      addBtn.textContent = '+ 新建标签';
      addBtn.title = '从与线上同风格的内置响应式模板新建自定义静态标签页';
      addBtn.setAttribute('aria-label', '新建自定义标签页');
      addBtn.dataset.testid = 'board-editor-new-tab-btn';
      addBtn.addEventListener('click', openNewTabModal);
      tabsNav.append(addBtn);
    }

    chrome.append(brand, tabsNav);
    liveChromeSlotEl.replaceChildren(chrome);
  }

  function renderViewportContent() {
    if (!viewportContentSlotEl || !viewportFrameEl || !state.data) return;
    viewportContentSlotEl.replaceChildren();
    previewIframeEl = null;
    state.mgmt.iframeReady = false;

    const ext = currentExtension();
    const builtinMeta = currentBuiltinMeta();
    const canConfigure = state.data.can_configure === true;
    const hasOrigin = Boolean(state.data.board_origin?.origin);
    const boardEnabled = Boolean(state.data.board?.enabled);

    viewportFrameEl.classList.remove('is-diff', 'is-placeholder');
    viewportContentSlotEl.classList.remove('is-scrollable');

    // Empty state: project has NO custom static-site tabs yet & user hasn't picked a built-in tab yet.
    if (state.selectedTabKind === 'empty' || (!ext && !builtinMeta)) {
      viewportFrameEl.classList.add('is-placeholder');
      viewportContentSlotEl.classList.add('is-scrollable');
      const emptyWrap = element('div', '', 'board-editor-empty-wrap');
      const emptyCard = element('section', '', 'card board-editor-empty');
      emptyCard.dataset.testid = 'board-editor-empty-state';
      const hasBuiltinSnapshot = Boolean(state.data.board?.has_builtin_snapshot);
      const settingsHref = `#/projects/${encodeURIComponent(projectId)}/integrations?tab=board`;

      if (!hasOrigin || !boardEnabled || !hasBuiltinSnapshot) {
        const banner = element('div', '', `board-editor-status-banner ${!hasOrigin || !boardEnabled ? 'is-warn' : 'is-info'}`);
        banner.dataset.testid = 'board-editor-board-status';
        const copy = element('div', '', 'board-editor-status-banner-copy');
        const bannerActs = element('div', '', 'actions');
        if (!hasOrigin) {
          copy.append(
            element('strong', '尚未配置公开看板独立域名'),
            element('p', typeof isSuperAdminUser === 'function' && isSuperAdminUser()
              ? '需先在「系统设置 → 公网接入」配置独立公开看板域名，再于「看板设置」开启本项目公开看板。当前仍可在下方创建并试跑自定义静态标签页草稿。'
              : '需先由超级管理员配置独立公开看板域名后才能开启公开看板与对外发布。当前仍可在下方创建并试跑自定义静态标签页草稿。'),
          );
          if (typeof isSuperAdminUser === 'function' && isSuperAdminUser()) {
            const originLink = element('a', '配置看板域名 →', 'button-link btn-primary');
            originLink.href = '#/settings/access';
            originLink.dataset.testid = 'board-editor-empty-origin-link';
            bannerActs.append(originLink);
          }
          const cfgLink = element('a', '前往看板设置', 'button-link btn-secondary');
          cfgLink.href = settingsHref;
          cfgLink.dataset.testid = 'board-editor-empty-settings-link';
          bannerActs.append(cfgLink);
        } else if (!boardEnabled) {
          copy.append(
            element('strong', '本项目公开看板尚未开启'),
            element('p', canConfigure
              ? '开启后将自动采集内置 5 页签（总览 / 项目管理 / Issue / PR / CI）并支持在此预览与直接编辑项目管理汇报；开启前仍可在下方创建并试跑自定义静态标签页草稿。'
              : '请联系项目管理员在「看板设置」开启本项目公开看板；开启后即可在此预览线上看板与项目管理汇报。'),
          );
          const cfgLink = element('a', canConfigure ? '前往看板设置开启 →' : '查看看板设置 →', 'button-link btn-primary');
          cfgLink.href = settingsHref;
          cfgLink.dataset.testid = 'board-editor-empty-settings-link';
          bannerActs.append(cfgLink);
        } else {
          copy.append(
            element('strong', '公开看板已开启，正在等待首次快照采集'),
            element('p', '采集完成后即可点击上方「总览 / 项目管理 / Issue / PR / CI」直接预览真实线上看板或原位编辑项目管理汇报。'),
          );
          if (canConfigure) {
            const collectBtn = button(state.runningCollect ? '采集中…' : '立即触发快照采集', () => { void runBuiltinCollect(); }, 'btn-primary');
            collectBtn.disabled = state.runningCollect;
            collectBtn.dataset.testid = 'board-editor-empty-collect';
            bannerActs.append(collectBtn);
          }
          const cfgLink = element('a', '看板设置', 'button-link btn-secondary');
          cfgLink.href = settingsHref;
          cfgLink.dataset.testid = 'board-editor-empty-settings-link';
          bannerActs.append(cfgLink);
        }
        banner.append(copy, bannerActs);
        emptyCard.append(banner);
      }

      emptyCard.append(
        element('h2', '当前项目尚未创建自定义静态标签页'),
        note(hasBuiltinSnapshot
          ? '上方标签栏已列出本项目线上的原生内置页签（总览 / 项目管理 / Issue / PR / CI）：可直接点击任意内置页签实时预览线上真实看板，或点「+ 新建标签」/ 下方模板一键创建新的自定义静态标签页（零假数据）。'
          : '开启公开看板并完成首次采集后，可直接在上方标签栏预览内置 5 页签并原位编辑「项目管理」汇报；现在也可以点「+ 新建标签」或从下方模板创建并试跑自定义静态标签页草稿（零假数据）。'),
      );
      const quickActs = element('div', '', 'actions');
      if (hasBuiltinSnapshot) {
        const previewBuiltinBtn = button('预览内置「总览」页', () => { void selectBuiltinTab('overview'); }, 'btn-secondary');
        previewBuiltinBtn.dataset.testid = 'board-editor-empty-preview-builtin';
        const mgmtBtn = button(canConfigure ? '编辑「项目管理」汇报' : '预览「项目管理」汇报', () => { void selectBuiltinTab('management'); }, 'btn-secondary');
        mgmtBtn.dataset.testid = 'board-editor-empty-open-management';
        quickActs.append(previewBuiltinBtn, mgmtBtn);
      }
      if (boardEnabled && state.data.board?.url) {
        const liveLink = link(state.data.board.url, '打开托管公开看板（内置 5 页签）↗', 'button-link quiet');
        liveLink.dataset.testid = 'board-editor-empty-open-builtin';
        quickActs.append(liveLink);
      }
      if (quickActs.childElementCount) emptyCard.append(quickActs);

      if (canConfigure) {
        emptyCard.append(
          element('h3', '从内置响应式起手模板一键创建（与线上同风格 · 零假数据）'),
          note('模板会向 $BOARD_SCRIPTS_DIR/<slug>/build.mjs 写入零依赖构建脚本（与线上看板一致的暖白视觉与深色模式，内置 KPI 卡片、交互式历史趋势图表、分布条形图与可搜索排序表格）并注册标准自定义标签页。'),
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
        emptyCard.append(note('请联系项目管理员创建自定义静态标签页，或直接点击上方「总览 / 项目管理 / Issue / PR / CI」预览内置页签。'));
      }
      emptyWrap.append(emptyCard);
      viewportContentSlotEl.append(emptyWrap);
      return;
    }

    if (ext && state.viewMode === 'diff') {
      viewportFrameEl.classList.add('is-diff');
      viewportContentSlotEl.classList.add('is-scrollable');
      viewportContentSlotEl.append(renderUnifiedDiffDom(state.activePreview));
      return;
    }

    if (state.previewLoading) {
      viewportFrameEl.classList.add('is-placeholder');
      viewportContentSlotEl.classList.add('is-scrollable');
      const box = element('div', '', 'board-editor-frame-placeholder');
      const loadingLabel = builtinMeta ? `内置「${builtinMeta.label}」页签` : `「${ext.title}」`;
      box.append(consoleState('正在签发隔离预览会话', `正在加载${loadingLabel}的真实公开看板页面…`, { tone: 'loading' }));
      viewportContentSlotEl.append(box);
      return;
    }

    if (state.previewError || !state.previewSession) {
      viewportFrameEl.classList.add('is-placeholder');
      viewportContentSlotEl.classList.add('is-scrollable');
      const box = element('div', '', 'board-editor-frame-placeholder');
      const code = state.previewErrorCode;

      if (builtinMeta) {
        const isNotCollected = code === 'board_builtin_not_collected';
        const title = isNotCollected
          ? (!hasOrigin
            ? '尚未配置公开看板独立域名'
            : !boardEnabled
              ? '本项目公开看板尚未开启'
              : `内置「${builtinMeta.label}」页签尚无已采集快照`)
          : '无法加载内置页签预览';
        const desc = isNotCollected
          ? (!hasOrigin
            ? '需先由超级管理员在「系统设置 → 公网接入」配置公开看板独立域名，并在「看板设置」开启本项目公开看板后，才可采集并预览内置页签。'
            : !boardEnabled
              ? '请先在「看板设置」开启本项目公开看板；开启并完成采集后即可在此预览「总览 / 项目管理 / Issue / PR / CI」真实页面与直接编辑项目管理汇报。'
              : '公开看板已开启，但尚未完成快照采集；可立即触发一次快照采集，完成后即可预览内置页签。')
          : boardEditorErrorText(state.previewError);
        box.append(consoleState(title, desc, { tone: isNotCollected ? 'neutral' : 'error' }));
        const actRow = element('div', '', 'actions');
        if (canConfigure && boardEnabled && hasOrigin) {
          actRow.append(button(state.runningCollect ? '采集中…' : '立即触发快照采集', () => { void runBuiltinCollect(); }, 'btn-primary'));
        }
        if (!hasOrigin && typeof isSuperAdminUser === 'function' && isSuperAdminUser()) {
          const originLink = element('a', '配置看板域名 →', 'button-link btn-primary');
          originLink.href = '#/settings/access';
          actRow.append(originLink);
        }
        const cfgLink = element('a', canConfigure && !boardEnabled && hasOrigin ? '前往看板设置开启 →' : '前往公开看板设置 →', `button-link ${canConfigure && !boardEnabled && hasOrigin ? 'btn-primary' : 'btn-secondary'}`);
        cfgLink.href = `#/projects/${encodeURIComponent(projectId)}/integrations?tab=board`;
        cfgLink.dataset.testid = 'board-editor-placeholder-settings';
        actRow.append(cfgLink);
        box.append(actRow);
        viewportContentSlotEl.append(box);
        return;
      }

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
      viewportContentSlotEl.append(box);
      return;
    }

    const iframe = document.createElement('iframe');
    iframe.className = 'board-editor-preview-frame';
    iframe.dataset.testid = 'board-editor-preview-iframe';
    iframe.dataset.previewMode = state.previewSession.mode;
    iframe.dataset.previewSource = state.previewSession.source;
    iframe.title = builtinMeta
      ? `${repoFullName} · 内置「${builtinMeta.label}」公开看板预览`
      : `${repoFullName} · ${ext.title} 公开看板预览`;
    iframe.referrerPolicy = 'no-referrer';
    // Strict isolation:
    // - independent_origin: hosted on separate board domain (no console cookies / no console API access).
    // - sandbox_degraded: hosted on /board-preview/<token>/ with opaque origin sandbox="allow-scripts" (NEVER allow-same-origin).
    if (state.previewSession.mode === 'sandbox_degraded') {
      iframe.setAttribute('sandbox', 'allow-scripts');
    }
    iframe.addEventListener('load', () => {
      if (live() && previewIframeEl === iframe) {
        syncPreviewPickerState();
        if (state.selectedTabKind === 'builtin' && state.selectedBuiltinTab) {
          postToPreviewFrame({ type: 'launchpad:board-picker:set-tab', tab: state.selectedBuiltinTab });
        }
      }
    });
    iframe.src = state.previewSession.preview_url;
    previewIframeEl = iframe;
    viewportContentSlotEl.append(iframe);
  }

  function renderCanvasPane() {
    if (!canvasPaneEl || !state.data) return;
    if (!viewportFrameEl || !liveChromeSlotEl || !viewportContentSlotEl || !viewportFrameEl.isConnected) {
      canvasPaneEl.replaceChildren();
      const shell = element('div', '', 'board-editor-canvas-shell');
      viewportFrameEl = element('div', '', 'board-editor-viewport-frame');
      viewportFrameEl.dataset.testid = 'board-editor-viewport-frame';
      liveChromeSlotEl = element('div', '', 'board-live-chrome-slot');
      viewportContentSlotEl = element('div', '', 'board-editor-viewport-content');
      viewportFrameEl.append(liveChromeSlotEl, viewportContentSlotEl);
      shell.append(viewportFrameEl);
      canvasPaneEl.append(shell);
    }
    viewportFrameEl.dataset.viewport = state.selectedTabKind === 'empty' ? 'auto' : state.viewport;
    renderLiveTabBar();
    renderViewportContent();
  }

  function renderSidePane() {
    if (!sidePaneEl || !state.assistant || !state.data) return;
    const isMgmt = isMgmtCanvasActive();
    const drawerOpen = isMgmt && state.mgmt.aiDrawerOpen;

    if (splitEl) {
      splitEl.classList.toggle('is-mgmt-canvas', isMgmt);
      splitEl.classList.toggle('is-mgmt-drawer-open', drawerOpen);
    }
    if (drawerBackdropEl) {
      drawerBackdropEl.hidden = !drawerOpen;
    }
    if (drawerHeadSlotEl) {
      if (drawerOpen) {
        const bar = element('div', '', 'board-mgmt-drawer-bar');
        bar.append(element('strong', 'AI 看板汇报助手'));
        const acts = element('div', '', 'board-editor-toolbar-group');
        const syncBtn = button('↻ 同步最新汇报', () => { void loadMgmtBundle(state.mgmt.selectedPeriodKey); }, 'quiet');
        syncBtn.title = '如果助手刚修改了汇报数据，点此刷新画布';
        syncBtn.dataset.testid = 'board-mgmt-drawer-sync';
        const closeBtn = button('收起 ×', () => {
          state.mgmt.aiDrawerOpen = false;
          renderSidePane();
          renderToolbar();
        }, 'quiet');
        closeBtn.dataset.testid = 'board-mgmt-drawer-close';
        acts.append(syncBtn, closeBtn);
        bar.append(acts);
        drawerHeadSlotEl.replaceChildren(bar);
        drawerHeadSlotEl.hidden = false;
      } else {
        drawerHeadSlotEl.replaceChildren();
        drawerHeadSlotEl.hidden = true;
      }
    }
    sidePaneEl.classList.toggle('is-drawer-open', drawerOpen);
    state.assistant.element.hidden = isMgmt && !drawerOpen;
  }

  function renderShell() {
    if (state.loading) {
      toolbarSlot.replaceChildren();
      toastSlot.replaceChildren();
      bodySlot.replaceChildren(consoleState('正在打开公开看板编辑器', '正在加载项目公开看板标签页与预览状态。', { tone: 'loading' }));
      return;
    }
    if (state.loadError) {
      toolbarSlot.replaceChildren();
      toastSlot.replaceChildren();
      bodySlot.replaceChildren(consoleState('无法打开公开看板编辑器', boardEditorErrorText(state.loadError), {
        tone: 'error',
        retry: () => { void loadEditorState(); },
        retryLabel: '重试',
      }));
      return;
    }

    renderToolbar();
    renderToast();

    if (!canvasPaneEl) {
      const split = element('div', '', 'board-editor-split');
      split.dataset.testid = 'board-editor-split';
      canvasPaneEl = element('div', '', 'board-editor-canvas-pane');
      state.assistant = createBoardEditorAssistant({
        projectId,
        repoFullName,
        canConfigure: state.data.can_configure === true,
        getBoardState: () => {
          const builtinMeta = currentBuiltinMeta();
          return {
            extension: currentExtension(),
            builtinTab: builtinMeta?.id ?? null,
            builtinTabLabel: builtinMeta?.label ?? null,
            scriptsRevision: state.data?.scripts_revision ?? 0,
            previewSource: state.previewSession?.source || 'none',
            hasPreviewFrame: Boolean(state.previewSession),
            hasIndependentOrigin: Boolean(state.data?.board_origin?.origin),
            boardEnabled: Boolean(state.data?.board?.enabled),
          };
        },
        getSelectedRegion: () => state.selectedRegion,
        onStartPick: () => {
          if (!state.previewSession) return;
          if (state.selectedTabKind === 'extension' && state.viewMode === 'diff') {
            state.viewMode = state.previewSession.source === 'dry_run' ? 'dry_run' : 'published';
            renderViewportContent();
          }
          state.pickMode = true;
          postToPreviewFrame({ type: 'launchpad:board-picker:set-mode', active: true });
          renderToolbar();
        },
        onClearSelection: () => {
          state.selectedRegion = null;
          postToPreviewFrame({ type: 'launchpad:board-picker:clear-highlight' });
          state.assistant?.syncSelection();
        },
        onPreviewChange: preview => {
          state.activePreview = preview;
          if (preview.dry_run?.preview_run_id) {
            state.viewMode = 'dry_run';
            renderToolbar();
            void ensurePreviewSession(true);
          } else {
            state.viewMode = 'diff';
            renderToolbar();
            renderViewportContent();
          }
        },
        onFocusPreviewView: (mode, preview) => {
          state.activePreview = preview;
          state.viewMode = mode;
          renderToolbar();
          if (mode === 'diff') {
            renderViewportContent();
          } else {
            void ensurePreviewSession(true);
          }
        },
        onClearPreview: () => {
          state.activePreview = null;
          const ext = currentExtension();
          state.viewMode = pickDefaultViewForExt(ext);
          renderToolbar();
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
      splitEl = split;
      drawerBackdropEl = element('div', '', 'board-mgmt-drawer-backdrop');
      drawerBackdropEl.hidden = true;
      drawerBackdropEl.addEventListener('click', () => {
        state.mgmt.aiDrawerOpen = false;
        renderSidePane();
        renderToolbar();
      });
      sidePaneEl = element('div', '', 'board-editor-side-pane');
      drawerHeadSlotEl = element('div', '', 'board-mgmt-drawer-head');
      drawerHeadSlotEl.hidden = true;
      sidePaneEl.append(drawerHeadSlotEl, state.assistant.element);
      split.append(canvasPaneEl, drawerBackdropEl, sidePaneEl);
      bodySlot.replaceChildren(split);
    }

    renderCanvasPane();
    renderSidePane();
  }

  renderShell();
  void loadEditorState();
  return [host];
}
