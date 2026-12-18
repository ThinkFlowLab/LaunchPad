// Logged-in Visual Public Board Editor (#/projects/:id/board-editor).
// Split-screen workspace: live multi-resolution canvas (390/768/1024/1440px) + isolated sandbox preview +
// persistent side assistant with click-to-select block reference & preview-before-apply confirmation +
// built-in 15-component library + one-stop AI refresh step configuration + draft/publish/history.

const BOARD_EDITOR_ERROR_HINTS = {
  board_revision_conflict: '看板版本已发生变化，请刷新页面读取最新草稿后再保存或应用。',
  board_origin_required: '需先由超级管理员配置独立公开看板域名后才能发布到公开看板（仍可保存草稿与沙箱预览）。',
  board_not_enabled: '请先在「项目设置 → 接入与对外 → 公开看板」开启本项目公开看板后再发布。',
  managed_board_secret_blocked: '内容未通过安全扫描（检测到凭据、私钥或云预签名 URL），已拒绝保存或发布。',
  managed_ai_step_self_recursion: '数据上传触发目录不能与 AI 步骤写入目录重叠，防止自递归循环。',
  target_block_not_found: '目标区块已被删除，已清除旧引用，请重新选择区块。',
  patch_out_of_target_scope: '预览改动超出了所选区块范围，已被安全拦截。',
  capability_forbidden: '只有具备项目配置权限的人类管理员才能修改或发布公开看板。',
};

function boardEditorErrorText(err) {
  const code = err?.code || '';
  if (Object.hasOwn(BOARD_EDITOR_ERROR_HINTS, code)) return BOARD_EDITOR_ERROR_HINTS[code];
  return typeof readErrorText === 'function' ? readErrorText(err) : String(err?.message || err);
}

function boardEditorClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function mutateBlockTree(blocks, targetId, fn) {
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.id === targetId) return fn(blocks, i, b);
    if (Array.isArray(b.children)) {
      const hit = mutateBlockTree(b.children, targetId, fn);
      if (hit) return hit;
    } else if (b.type === 'tabs' && Array.isArray(b.tabs)) {
      for (const t of b.tabs) {
        const hit = mutateBlockTree(t.children || [], targetId, fn);
        if (hit) return hit;
      }
    }
  }
  return false;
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
    data: null, // API envelope
    draft: null, // Local editable copy of managed_board.draft
    dirty: false,
    viewport: 'auto', // 'auto' | '1440' | '1024' | '768' | '390'
    previewMode: 'canvas', // 'canvas' | 'sandbox'
    pickMode: false,
    selectedBlockId: null,
    activePreview: null, // ManagedBoardPatchPreview when assistant preview is overlaid
    assistantCollapsed: false,
    flash: null, // { text, tone }
    saving: false,
    publishing: false,
    activeTabs: new Map(),
    assistant: null,
  };

  const cleanupEsc = ev => {
    if (ev.key === 'Escape' && state.pickMode && live()) {
      state.pickMode = false;
      renderShell();
    }
  };
  window.addEventListener('keydown', cleanupEsc);

  const observer = typeof MutationObserver === 'function'
    ? new MutationObserver(() => {
        if (!host.isConnected) {
          window.removeEventListener('keydown', cleanupEsc);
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

  function getBlockMeta(id) {
    if (!id || !state.draft) return null;
    return buildBoardBlockMetaMap(state.draft).get(id) || null;
  }

  function setFlash(text, tone = 'info') {
    state.flash = text ? { text, tone } : null;
    renderNotice();
  }

  async function loadBoard(flashText = null, flashTone = 'success') {
    state.loading = true;
    state.loadError = null;
    try {
      const prevRev = state.data?.managed_board?.draft_revision;
      const envelope = await api(`/api/repositories/${encodeURIComponent(projectId)}/board/managed`);
      if (!live()) return;
      state.data = envelope;
      state.draft = boardEditorClone(envelope.managed_board.draft);
      state.dirty = false;
      state.loading = false;
      if (prevRev != null && envelope.managed_board.draft_revision !== prevRev && state.activePreview) {
        state.activePreview = null;
        state.assistant?.notifyInvalidation(`看板版本已更新（v${prevRev} → v${envelope.managed_board.draft_revision}），已清除旧预览。`);
      }
      if (state.selectedBlockId && !getBlockMeta(state.selectedBlockId)) {
        state.selectedBlockId = null;
        state.assistant?.notifyInvalidation('先前选中的区块已不存在，已清除旧引用，请重新选择区块。');
      }
      if (flashText) state.flash = { text: flashText, tone: flashTone };
      renderShell();
    } catch (err) {
      if (!live()) return;
      state.loading = false;
      state.loadError = err;
      renderShell();
    }
  }

  async function saveDraft(customFlash = '草稿已保存。') {
    if (!state.data?.can_configure || state.saving) return false;
    state.saving = true;
    setFlash('正在保存草稿并校验安全规则…', 'info');
    renderToolbar();
    try {
      const mb = state.data.managed_board;
      const envelope = await api(`/api/repositories/${encodeURIComponent(projectId)}/board/managed`, 'PUT', {
        expected_revision: mb.draft_revision,
        slug: mb.slug,
        title: state.draft.title.slice(0, 64),
        enabled: mb.enabled,
        draft: state.draft,
      });
      if (!live()) return false;
      state.data = envelope;
      state.draft = boardEditorClone(envelope.managed_board.draft);
      state.dirty = false;
      if (state.activePreview) {
        state.activePreview = null;
        state.assistant?.notifyInvalidation(`草稿已保存为 v${envelope.managed_board.draft_revision}，旧预览已清除。`);
      }
      setFlash(`${customFlash}（当前草稿 v${envelope.managed_board.draft_revision}）`, 'success');
      renderShell();
      return true;
    } catch (err) {
      if (!live()) return false;
      setFlash('保存草稿失败：' + boardEditorErrorText(err), 'error');
      return false;
    } finally {
      state.saving = false;
      if (live()) renderToolbar();
    }
  }

  async function publishBoard() {
    if (!state.data?.can_configure || state.publishing) return;
    if (state.dirty) {
      const saved = await saveDraft('已先保存最新草稿');
      if (!saved || !live()) return;
    }
    state.publishing = true;
    setFlash('正在渲染静态看板并执行安全扫描发布…', 'info');
    renderToolbar();
    try {
      const mb = state.data.managed_board;
      const envelope = await api(`/api/repositories/${encodeURIComponent(projectId)}/board/managed/publish`, 'POST', {
        expected_revision: mb.draft_revision,
      });
      if (!live()) return;
      state.data = envelope;
      state.draft = boardEditorClone(envelope.managed_board.draft);
      state.dirty = false;
      setFlash(`已成功发布版本 v${envelope.managed_board.published_revision} 到公开看板！`, 'success');
      renderShell();
    } catch (err) {
      if (!live()) return;
      setFlash('发布失败：' + boardEditorErrorText(err), 'error');
    } finally {
      state.publishing = false;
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

  function openComponentPalette(targetContainerBlock = null) {
    if (!state.data?.can_configure) return;
    const containerTitle = targetContainerBlock
      ? `插入到「${targetContainerBlock.title || BOARD_EDITOR_TYPE_LABELS[targetContainerBlock.type]}」内`
      : '添加到看板底部';
    openDialog(`添加组件 · ${containerTitle}`, (body, dlg) => {
      const insertBlock = type => {
        const created = createDefaultBoardBlock(type, repoFullName);
        if (targetContainerBlock) {
          if (targetContainerBlock.type === 'tabs') {
            const activeTabId = state.activeTabs.get(targetContainerBlock.id) || targetContainerBlock.tabs[0]?.id;
            const tab = (targetContainerBlock.tabs || []).find(t => t.id === activeTabId) || targetContainerBlock.tabs[0];
            if (tab) {
              tab.children = Array.isArray(tab.children) ? tab.children : [];
              tab.children.push(created);
            }
          } else {
            if (targetContainerBlock.type === 'split' && (targetContainerBlock.children || []).length >= 2) {
              setFlash('主次分栏（Split）最多支持 2 个直接子栏位；如需放多个组件请先放入 Stack 或 Section。', 'warn');
              dlg.close();
              return;
            }
            targetContainerBlock.children = Array.isArray(targetContainerBlock.children) ? targetContainerBlock.children : [];
            targetContainerBlock.children.push(created);
          }
        } else {
          state.draft.blocks.push(created);
        }
        state.dirty = true;
        state.selectedBlockId = created.id;
        dlg.close();
        setFlash(`已添加组件「${BOARD_EDITOR_TYPE_LABELS[type]}」，记得点击「保存草稿」。`, 'info');
        renderCanvasAndToolbar();
        state.assistant?.syncSelection();
      };

      const renderGroup = (heading, category) => {
        body.append(element('h4', heading));
        const grid = element('div', '', 'board-palette-grid');
        for (const item of BOARD_EDITOR_COMPONENT_CATALOG.filter(c => c.category === category)) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'board-palette-item quiet';
          btn.dataset.testid = `board-palette-add-${item.type}`;
          btn.append(element('strong', item.name), element('span', item.desc));
          btn.addEventListener('click', () => insertBlock(item.type));
          grid.append(btn);
        }
        body.append(grid);
      };

      renderGroup('基本排版组件（响应式布局原语）', 'layout');
      renderGroup('推荐业务与指标组件', 'widget');
    });
  }

  function openBlockInspector(block) {
    if (!state.data?.can_configure || !block) return;
    const draftCopy = boardEditorClone(block);
    const dataFiles = state.data?.managed_board?.available_data_files || [];
    const aiSteps = state.draft.ai_steps || [];

    openDialog(`编辑组件 · ${BOARD_EDITOR_TYPE_LABELS[block.type] || block.type}`, (body, dlg) => {
      const form = document.createElement('form');
      form.className = 'project-form';
      const grid = element('div', '', 'board-inspector-grid');

      const titleInp = input('title', draftCopy.title || '', { maxLength: 80 });
      const subtitleInp = input('subtitle', draftCopy.subtitle || draftCopy.description || '', { maxLength: 240 });
      grid.append(field('标题', titleInp), field(block.type === 'section' ? '说明' : '副标题（可选）', subtitleInp));
      form.append(grid);

      let extraSync = () => {};

      if (block.type === 'responsive_grid') {
        const colsSel = document.createElement('select');
        [1, 2, 3, 4].forEach(n => colsSel.add(new Option(`${n} 列`, String(n))));
        colsSel.value = String(draftCopy.columns || 3);
        const tabSel = document.createElement('select');
        [1, 2].forEach(n => tabSel.add(new Option(`平板 ${n} 列`, String(n))));
        tabSel.value = String(draftCopy.tablet_columns || 2);
        const row = element('div', '', 'board-inspector-grid');
        row.append(field('桌面列数', colsSel), field('平板列数（768px）', tabSel));
        form.append(row);
        extraSync = () => {
          draftCopy.columns = Number(colsSel.value);
          draftCopy.tablet_columns = Number(tabSel.value);
        };
      } else if (block.type === 'split') {
        const ratioSel = document.createElement('select');
        ['60-40', '65-35', '70-30', '50-50'].forEach(r => ratioSel.add(new Option(r, r)));
        ratioSel.value = draftCopy.ratio || '60-40';
        const stackSel = document.createElement('select');
        stackSel.add(new Option('平板及以下堆叠（≤820px）', 'md'));
        stackSel.add(new Option('笔记本及以下堆叠（≤1024px）', 'lg'));
        stackSel.value = draftCopy.stack_below || 'md';
        const row = element('div', '', 'board-inspector-grid');
        row.append(field('主次比例', ratioSel), field('窄屏堆叠断点', stackSel));
        form.append(row);
        extraSync = () => {
          draftCopy.ratio = ratioSel.value;
          draftCopy.stack_below = stackSel.value;
        };
      } else if (block.type === 'stack') {
        const dirSel = document.createElement('select');
        dirSel.add(new Option('纵向堆叠', 'vertical'));
        dirSel.add(new Option('横向排列（窄屏折行）', 'horizontal'));
        dirSel.value = draftCopy.direction || 'vertical';
        form.append(field('排列方向', dirSel));
        extraSync = () => { draftCopy.direction = dirSel.value; };
      } else if (block.type === 'callout') {
        const toneSel = document.createElement('select');
        [['info', '信息'], ['warning', '提示/预警'], ['success', '正常'], ['danger', '风险'], ['neutral', '中性']].forEach(([v, l]) => toneSel.add(new Option(l, v)));
        toneSel.value = draftCopy.tone || 'info';
        const bodyTa = textarea('body', draftCopy.body || '', { rows: 4 });
        form.append(field('样式语义', toneSel), field('正文内容', bodyTa));
        extraSync = () => {
          draftCopy.tone = toneSel.value;
          draftCopy.body = bodyTa.value.trim() || '说明内容';
        };
      } else if (block.type === 'hero_summary') {
        const statusSel = document.createElement('select');
        [['healthy', '健康'], ['warning', '关注'], ['critical', '异常'], ['neutral', '概览']].forEach(([v, l]) => statusSel.add(new Option(l, v)));
        statusSel.value = draftCopy.status || 'healthy';
        const conclusionTa = textarea('conclusion', draftCopy.conclusion || '', { rows: 3 });
        const audienceInp = input('audience', draftCopy.audience || '', { maxLength: 120 });
        const rangeInp = input('time_range', draftCopy.time_range || '', { maxLength: 80 });
        const row = element('div', '', 'board-inspector-grid');
        row.append(field('总体状态', statusSel), field('面向受众', audienceInp), field('时间范围', rangeInp));
        form.append(row, field('核心结论', conclusionTa));
        extraSync = () => {
          draftCopy.status = statusSel.value;
          draftCopy.conclusion = conclusionTa.value.trim() || '总体态势';
          draftCopy.audience = audienceInp.value.trim() || undefined;
          draftCopy.time_range = rangeInp.value.trim() || undefined;
        };
      } else if (block.type === 'kpi_card') {
        const valInp = input('value', String(draftCopy.value ?? ''), { maxLength: 64 });
        const unitInp = input('unit', draftCopy.unit || '', { maxLength: 24 });
        const deltaInp = input('delta', draftCopy.delta || '', { maxLength: 48 });
        const rangeInp = input('time_range', draftCopy.time_range || '', { maxLength: 80 });
        const toneSel = document.createElement('select');
        [['neutral', '中性'], ['good', '正向'], ['accent', '品牌强调'], ['warning', '关注'], ['danger', '告警']].forEach(([v, l]) => toneSel.add(new Option(l, v)));
        toneSel.value = draftCopy.tone || 'neutral';
        const emphSel = document.createElement('select');
        emphSel.add(new Option('常规展示', 'normal'));
        emphSel.add(new Option('重点强调', 'highlight'));
        emphSel.value = draftCopy.emphasis || 'normal';
        const defTa = textarea('definition', draftCopy.definition || '', { rows: 2 });
        const row = element('div', '', 'board-inspector-grid');
        row.append(field('指标值', valInp), field('单位', unitInp), field('变化对比', deltaInp), field('时间范围', rangeInp), field('语义色', toneSel), field('强调级别', emphSel));
        form.append(row, field('指标口径说明（必填）', defTa));
        extraSync = () => {
          draftCopy.value = valInp.value.trim() || '—';
          draftCopy.unit = unitInp.value.trim() || undefined;
          draftCopy.delta = deltaInp.value.trim() || undefined;
          draftCopy.time_range = rangeInp.value.trim() || undefined;
          draftCopy.tone = toneSel.value;
          draftCopy.emphasis = emphSel.value;
          draftCopy.definition = defTa.value.trim() || '指标统计口径说明';
        };
      } else if (block.type === 'trend_chart') {
        const ctSel = document.createElement('select');
        ctSel.add(new Option('折线图', 'line'));
        ctSel.add(new Option('柱状图', 'bar'));
        ctSel.value = draftCopy.chart_type || 'line';
        const granSel = document.createElement('select');
        [['daily', '按天'], ['weekly', '按周'], ['monthly', '按月'], ['run', '按次']].forEach(([v, l]) => granSel.add(new Option(l, v)));
        granSel.value = draftCopy.granularity || 'daily';
        const yUnitInp = input('y_unit', draftCopy.y_unit || '', { maxLength: 24 });
        const threshInp = input('threshold_value', draftCopy.threshold_value ?? '', { type: 'number', step: 'any' });
        const threshLblInp = input('threshold_label', draftCopy.threshold_label || '', { maxLength: 80 });
        const row = element('div', '', 'board-inspector-grid');
        row.append(field('图表类型', ctSel), field('统计粒度', granSel), field('纵轴单位', yUnitInp), field('阈值参考线', threshInp), field('阈值标签', threshLblInp));
        form.append(row);
        extraSync = () => {
          draftCopy.chart_type = ctSel.value;
          draftCopy.granularity = granSel.value;
          draftCopy.y_unit = yUnitInp.value.trim() || undefined;
          draftCopy.threshold_value = threshInp.value.trim() === '' ? null : Number(threshInp.value);
          draftCopy.threshold_label = threshLblInp.value.trim() || undefined;
        };
      } else if (block.type === 'ai_insight_card') {
        const stepSel = document.createElement('select');
        stepSel.add(new Option('不绑定步骤（静态/指定数据文件）', ''));
        for (const s of aiSteps) stepSel.add(new Option(`${s.name} (${s.output_path})`, s.id));
        stepSel.value = draftCopy.step_id || '';
        const pathInp = input('data_path', draftCopy.data_path || '', { placeholder: '例如：ai-board/ci-diagnosis.json' });
        const headlineInp = input('headline', draftCopy.headline || '', { maxLength: 200 });
        const fallbackTa = textarea('fallback_summary', draftCopy.fallback_summary || '', { rows: 2 });
        stepSel.addEventListener('change', () => {
          const matched = aiSteps.find(s => s.id === stepSel.value);
          if (matched) pathInp.value = matched.output_path;
        });
        const row = element('div', '', 'board-inspector-grid');
        row.append(field('关联 AI 刷新步骤', stepSel), field('$BOARD_DATA_DIR 数据路径', pathInp));
        form.append(row, field('默认核心判断（无数据文件时展示）', headlineInp), field('兜底提示文案', fallbackTa));
        extraSync = () => {
          draftCopy.step_id = stepSel.value || null;
          draftCopy.data_path = pathInp.value.trim() || null;
          draftCopy.headline = headlineInp.value.trim() || undefined;
          draftCopy.fallback_summary = fallbackTa.value.trim() || undefined;
        };
      } else if (block.type === 'comparison_table') {
        const modeSel = document.createElement('select');
        modeSel.add(new Option('手机端自动转卡片堆叠（推荐）', 'cards'));
        modeSel.add(new Option('手机端横向滚动表格', 'scroll'));
        modeSel.value = draftCopy.mobile_mode || 'cards';
        const defInp = input('definition', draftCopy.definition || '', { maxLength: 280 });
        form.append(field('390px 窄屏适配方式', modeSel), field('口径说明', defInp));
        extraSync = () => {
          draftCopy.mobile_mode = modeSel.value;
          draftCopy.definition = defInp.value.trim() || undefined;
        };
      }

      // Optional $BOARD_DATA_DIR binding for business widgets.
      let dataPathInp = null;
      let dataFieldInp = null;
      if (!BOARD_CONTAINER_TYPES.has(block.type) && block.type !== 'callout' && block.type !== 'ai_insight_card') {
        dataPathInp = input('data_source_path', draftCopy.data_source?.path || '', { placeholder: dataFiles[0] || '可选：例如 metrics/latest.json' });
        dataFieldInp = input('data_source_field', draftCopy.data_source?.field || '', { placeholder: '可选：JSON 字段路径，如 summary.pass_rate' });
        const row = element('div', '', 'board-inspector-grid');
        row.append(field('绑定 $BOARD_DATA_DIR 数据文件（可选）', dataPathInp), field('JSON 字段路径（可选）', dataFieldInp));
        form.append(row);
      }

      const saveBtn = button('确认更新区块', () => {
        if (titleInp.value.trim()) draftCopy.title = titleInp.value.trim();
        if (block.type === 'section') draftCopy.description = subtitleInp.value.trim() || undefined;
        else if (subtitleInp.value.trim()) draftCopy.subtitle = subtitleInp.value.trim();
        else delete draftCopy.subtitle;
        extraSync();
        if (dataPathInp) {
          const p = dataPathInp.value.trim();
          if (p) draftCopy.data_source = { path: p, ...(dataFieldInp.value.trim() ? { field: dataFieldInp.value.trim() } : {}) };
          else delete draftCopy.data_source;
        }
        mutateBlockTree(state.draft.blocks, block.id, (list, idx) => { list[idx] = draftCopy; return true; });
        state.dirty = true;
        dlg.close();
        setFlash(`已更新区块「${draftCopy.title || block.id}」，记得保存草稿。`, 'info');
        renderCanvasAndToolbar();
        state.assistant?.syncSelection();
      }, 'btn-primary');
      saveBtn.dataset.testid = 'board-inspector-save';

      body.append(form);
      dlg.addEventListener('keydown', ev => { if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') saveBtn.click(); });
      // Attach save button into footer after openDialog creates footer.
      queueMicrotask(() => {
        const foot = dlg.querySelector('.board-editor-dialog-foot');
        if (foot) foot.prepend(saveBtn);
      });
    });
  }

  function openAiStepsModal() {
    const canConfigure = Boolean(state.data?.can_configure);
    const metaMap = buildBoardBlockMetaMap(state.draft);
    const allBlocks = [...metaMap.values()];
    const statusById = new Map((state.data?.managed_board?.ai_step_statuses || []).map(s => [s.step_id, s]));

    openDialog('AI 刷新步骤（轻量编排与一站式触发）', (body, dlg) => {
      const renderList = () => {
        body.replaceChildren();
        body.append(note('每个 AI 刷新步骤只需明确三件事：① 要干什么（提示词）、② 改什么（关联看板区块）、③ 结果往哪里写（$BOARD_DATA_DIR 数据路径），再选择触发来源（定时 / GitHub Actions 运行结束 / 看板数据上传 / 手动）。控制面自动维护窄写权限（board_data）、fail-closed 脱敏扫描与故障隔离。'));

        const steps = state.draft.ai_steps || [];
        if (!steps.length) {
          body.append(element('div', '暂未配置 AI 刷新步骤。', 'mb-empty'));
        }
        for (const step of steps) {
          const st = statusById.get(step.id);
          const card = element('div', '', 'board-step-card');
          card.dataset.testid = `board-ai-step-${step.id}`;
          const head = element('div', '', 'board-step-head');
          const statusLabel = !st ? '尚未保存同步'
            : st.status === 'running' ? '分析中'
            : st.status === 'queued' ? '排队中'
            : st.status === 'succeeded' ? '已同步'
            : st.status === 'failed' ? `上次失败（${st.last_error || 'error'}）`
            : '空闲';
          const pillTone = st?.status === 'succeeded' ? 'is-good' : st?.status === 'failed' ? 'is-warn' : 'is-info';
          head.append(
            element('strong', `${step.name} ${step.enabled ? '' : '（已停用）'}`),
            element('span', statusLabel, `board-editor-pill ${pillTone}`),
          );
          const trigMap = {
            manual: '仅手动触发',
            schedule: `定时周期（${step.trigger?.cron || '未设 Cron'} · ${step.trigger?.timezone || 'Asia/Shanghai'}）`,
            workflow_run: `Actions 工作流结束后（${step.trigger?.workflow || '任意工作流'}）`,
            workflow_job: `Actions 作业结束后（${step.trigger?.job_name || step.trigger?.workflow || '任意作业'}）`,
            'board_data.uploaded': `看板数据上传后（目录 ${step.trigger?.source_path_prefix || '—'}）`,
          };
          card.append(
            head,
            element('p', `写入目标：${step.output_path} · 触发方式：${trigMap[step.trigger?.kind || 'manual'] || '手动'}`, 'muted'),
            element('p', `关联区块：${(step.target_block_ids || []).map(id => metaMap.get(id)?.title || id).join('、') || '全看板'}`, 'muted'),
            element('p', `提示词：${String(step.prompt || '').slice(0, 180)}`),
          );
          if (st?.last_success_at) {
            card.append(element('p', `上次有效更新：${formatBoardShortTime(st.last_success_at)}`, 'muted'));
          }
          if (canConfigure) {
            const acts = element('div', '', 'actions');
            const runBtn = button('立即运行', async () => {
              if (state.dirty) {
                const ok = await saveDraft('已先保存最新 AI 步骤配置');
                if (!ok) return;
              }
              runBtn.disabled = true;
              try {
                const res = await api(`/api/repositories/${encodeURIComponent(projectId)}/board/managed/ai-steps/${encodeURIComponent(step.id)}/run`, 'POST', {});
                if (!live()) return;
                state.data = {
                  ...state.data,
                  managed_board: res.managed_board,
                };
                setFlash(res.run?.already_running
                  ? `AI 步骤「${step.name}」已有任务在运行中（任务 ${res.run.task_id}）。`
                  : `已触发 AI 刷新步骤「${step.name}」（任务 ${res.run?.task_id}），完成后将自动写入并刷新公开看板。`, 'success');
                dlg.close();
                renderShell();
              } catch (err) {
                setFlash('触发 AI 步骤失败：' + boardEditorErrorText(err), 'error');
                runBtn.disabled = false;
              }
            }, 'btn-secondary');
            runBtn.dataset.testid = `board-ai-step-run-${step.id}`;
            acts.append(
              runBtn,
              button('编辑', () => renderStepForm(step), 'quiet'),
              button('删除', () => {
                state.draft.ai_steps = state.draft.ai_steps.filter(s => s.id !== step.id);
                state.dirty = true;
                renderList();
                renderToolbar();
              }, 'quiet'),
            );
            card.append(acts);
          }
          body.append(card);
        }

        if (canConfigure) {
          const addBtn = button('+ 新增 AI 刷新步骤', () => renderStepForm(null), 'btn-primary');
          addBtn.dataset.testid = 'board-ai-step-add';
          body.append(addBtn);
        }
      };

      const renderStepForm = existing => {
        body.replaceChildren();
        const isNew = !existing;
        const form = document.createElement('form');
        form.className = 'project-form';
        const nameInp = input('step_name', existing?.name || '', { placeholder: '例如：夜间回归失败 AI 归因', maxLength: 80, required: true });
        const enabledChk = document.createElement('input');
        enabledChk.type = 'checkbox';
        enabledChk.checked = existing ? existing.enabled !== false : true;
        const promptTa = textarea('step_prompt', existing?.prompt || '', {
          rows: 4,
          placeholder: '写清希望 AI 关注哪些重要指标、分析哪些失败/波动原因，并输出哪些结论与证据链接…',
        });
        const outputInp = input('output_path', existing?.output_path || 'ai-board/analysis.json', {
          placeholder: '例如：ai-board/nightly-diagnosis.json（必须含子目录，仅允许 .json/.md/.txt）',
          maxLength: 200,
        });

        // Target blocks selector ("改什么")
        const selectedTargets = new Set(existing?.target_block_ids || []);
        const targetsBox = element('div', '', 'board-step-targets');
        for (const bm of allBlocks) {
          if (BOARD_CONTAINER_TYPES.has(bm.type) && bm.type !== 'section') continue;
          const lbl = document.createElement('label');
          lbl.className = 'board-step-target-check';
          const chk = document.createElement('input');
          chk.type = 'checkbox';
          chk.checked = selectedTargets.has(bm.id);
          chk.addEventListener('change', () => {
            if (chk.checked) selectedTargets.add(bm.id);
            else selectedTargets.delete(bm.id);
          });
          lbl.append(chk, document.createTextNode(`${bm.title} (${bm.type})`));
          targetsBox.append(lbl);
        }

        // Trigger selector
        const trigSel = document.createElement('select');
        [
          ['manual', '仅手动运行'],
          ['schedule', '定时周期触发（Cron + 时区）'],
          ['workflow_run', 'GitHub Actions 工作流运行结束后'],
          ['workflow_job', 'GitHub Actions 单个作业结束后'],
          ['board_data.uploaded', '看板数据上传后（OIDC 数据目录）'],
        ].forEach(([v, l]) => trigSel.add(new Option(l, v)));
        trigSel.value = existing?.trigger?.kind || 'manual';
        trigSel.dataset.testid = 'board-ai-step-trigger-kind';

        const cronInp = input('cron', existing?.trigger?.cron || '0 9 * * *', { placeholder: '例如：0 9 * * *（每天 09:00）' });
        const tzInp = input('timezone', existing?.trigger?.timezone || 'Asia/Shanghai', { placeholder: 'Asia/Shanghai' });
        const wfInp = input('workflow', existing?.trigger?.workflow || '', { placeholder: '例如：.github/workflows/nightly.yml 或 Nightly' });
        const jobInp = input('job_name', existing?.trigger?.job_name || '', { placeholder: '可选：作业名匹配模式，如 e2e*' });
        const branchInp = input('branch', existing?.trigger?.branch || 'main', { placeholder: '例如：main' });
        const conclInp = input('conclusions', (existing?.trigger?.conclusions || []).join(','), { placeholder: '留空全部结论，或填 failure,timed_out' });
        const srcPrefixInp = input('source_path_prefix', existing?.trigger?.source_path_prefix || 'ci-metrics', { placeholder: '例如：ci-metrics（不能与输出目录重叠）' });
        const maxDayInp = input('max_runs_per_day', existing?.trigger?.max_runs_per_day ?? 20, { type: 'number', min: 1, max: 100 });

        const trigDetails = element('div', '', 'board-inspector-grid');
        const renderTrigFields = () => {
          trigDetails.replaceChildren();
          const k = trigSel.value;
          if (k === 'schedule') {
            trigDetails.append(field('Cron 表达式（五段）', cronInp), field('时区（IANA）', tzInp));
          } else if (k === 'workflow_run' || k === 'workflow_job') {
            trigDetails.append(field('工作流文件或名称', wfInp), field('分支（可选）', branchInp), field('仅指定结论触发（可选，逗号分隔）', conclInp));
            if (k === 'workflow_job') trigDetails.append(field('作业名称（可选）', jobInp));
          } else if (k === 'board_data.uploaded') {
            trigDetails.append(field('监听数据目录前缀（不含输出目录）', srcPrefixInp));
          }
          trigDetails.append(field('每日最多自动运行次数', maxDayInp));
        };
        trigSel.addEventListener('change', renderTrigFields);
        renderTrigFields();

        const formErr = element('p', '', 'view-error');
        const enableWrap = document.createElement('label');
        enableWrap.className = 'check';
        enableWrap.append(enabledChk, document.createTextNode('启用该 AI 刷新步骤'));

        const row1 = element('div', '', 'board-inspector-grid');
        row1.append(field('步骤名称', nameInp), field('③ 结果往哪里写（$BOARD_DATA_DIR 路径）', outputInp));
        form.append(
          row1,
          enableWrap,
          field('① 要干什么（自然语言提示词）', promptTa),
          field('② 改什么（关联刷新区块）', targetsBox),
          field('触发时机（一站式绑定）', trigSel),
          trigDetails,
          formErr,
        );

        const acts = element('div', '', 'actions');
        const saveStepBtn = button('保存此步骤到草稿', () => {
          formErr.textContent = '';
          const name = nameInp.value.trim();
          const prompt = promptTa.value.trim();
          const outputPath = outputInp.value.trim();
          if (!name || !prompt || !outputPath || !outputPath.includes('/')) {
            formErr.textContent = '请填写步骤名称、提示词以及含子目录的写入路径（例如 ai-board/diagnosis.json）。';
            return;
          }
          const kind = trigSel.value;
          const trigger = {
            kind,
            cooldown_ms: existing?.trigger?.cooldown_ms ?? 300000,
            max_runs_per_day: Math.max(1, Math.min(100, Number(maxDayInp.value) || 20)),
          };
          if (kind === 'schedule') {
            trigger.cron = cronInp.value.trim();
            trigger.timezone = tzInp.value.trim() || 'Asia/Shanghai';
          } else if (kind === 'workflow_run' || kind === 'workflow_job') {
            if (wfInp.value.trim()) trigger.workflow = wfInp.value.trim();
            if (kind === 'workflow_job' && jobInp.value.trim()) trigger.job_name = jobInp.value.trim();
            if (branchInp.value.trim()) trigger.branch = branchInp.value.trim();
            const concls = conclInp.value.split(/[,，\s]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
            if (concls.length) trigger.conclusions = concls;
          } else if (kind === 'board_data.uploaded') {
            trigger.source_path_prefix = srcPrefixInp.value.trim();
          }

          const stepObj = {
            id: existing?.id || generateBoardBlockId('step'),
            name,
            enabled: enabledChk.checked,
            prompt,
            target_block_ids: [...selectedTargets],
            output_path: outputPath,
            trigger,
          };
          state.draft.ai_steps = Array.isArray(state.draft.ai_steps) ? state.draft.ai_steps : [];
          if (isNew) state.draft.ai_steps.push(stepObj);
          else state.draft.ai_steps = state.draft.ai_steps.map(s => s.id === stepObj.id ? stepObj : s);
          state.dirty = true;
          renderList();
          renderToolbar();
        }, 'btn-primary');
        saveStepBtn.dataset.testid = 'board-ai-step-save-draft';
        acts.append(button('返回列表', renderList, 'quiet'), saveStepBtn);
        body.append(form, acts);
      };

      renderList();
    }, (foot, dlg) => {
      if (canConfigure) {
        const persistBtn = button('保存草稿并同步触发器', async () => {
          const ok = await saveDraft('AI 刷新步骤与触发器已同步');
          if (ok) dlg.close();
        }, 'btn-primary');
        persistBtn.dataset.testid = 'board-ai-steps-persist';
        foot.append(persistBtn);
      }
      foot.append(button('关闭', () => dlg.close(), 'quiet'));
    });
  }

  async function openHistoryModal() {
    openDialog('发布与修订历史', body => {
      body.append(element('p', '正在读取发布历史…', 'muted'));
      api(`/api/repositories/${encodeURIComponent(projectId)}/board/managed/revisions?limit=30`).then(res => {
        body.replaceChildren();
        const list = res?.revisions || [];
        if (!list.length) {
          body.append(element('div', '尚无发布记录。完成首次发布后，所有历史快照都会保留于此并支持恢复。', 'mb-empty'));
          return;
        }
        const canConfigure = Boolean(state.data?.can_configure);
        for (const rev of list) {
          const card = element('div', '', 'board-rev-card');
          const head = element('div', '', 'board-rev-head');
          head.append(
            element('strong', `版本 v${rev.revision} · ${rev.kind === 'restore' ? '恢复记录' : '发布记录'}`),
            element('span', formatBoardShortTime(rev.created_at_ms), 'muted'),
          );
          card.append(head, element('p', rev.summary || '—', 'muted'));
          if (canConfigure) {
            const restoreBtn = button('恢复为当前草稿', async () => {
              restoreBtn.disabled = true;
              try {
                const restored = await api(`/api/repositories/${encodeURIComponent(projectId)}/board/managed/revisions/${encodeURIComponent(rev.id)}/restore`, 'POST', {
                  expected_revision: state.data.managed_board.draft_revision,
                });
                if (!live()) return;
                state.data = restored;
                state.draft = boardEditorClone(restored.managed_board.draft);
                state.dirty = false;
                setFlash(`已从历史版本 v${rev.revision} 恢复草稿（新草稿 v${restored.managed_board.draft_revision}）。`, 'success');
                body.closest('dialog')?.close();
                renderShell();
              } catch (err) {
                setFlash('恢复失败：' + boardEditorErrorText(err), 'error');
                restoreBtn.disabled = false;
              }
            }, 'quiet');
            card.append(restoreBtn);
          }
          body.append(card);
        }
      }).catch(err => {
        body.replaceChildren(element('p', '读取历史失败：' + boardEditorErrorText(err), 'view-error'));
      });
    });
  }

  const toolbarSlot = element('div', '');
  const noticeSlot = element('div', '');
  const bodySlot = element('div', '');
  host.append(toolbarSlot, noticeSlot, bodySlot);

  function renderNotice() {
    noticeSlot.replaceChildren();
    if (state.data && !state.data.can_configure) {
      const ro = element('div', '当前账号为只读模式：可多分辨率预览看板并与右侧助手交流，不能保存草稿、应用改动或发布。', 'board-editor-notice-bar');
      ro.dataset.testid = 'board-editor-readonly-banner';
      noticeSlot.append(ro);
    }
    if (state.pickMode) {
      const pickBar = element('div', '', 'board-editor-notice-bar');
      pickBar.dataset.testid = 'board-editor-pick-banner';
      pickBar.append(
        element('span', '区域选择模式已开启：请点击左侧看板中的任意指标卡、图表、排版容器或 AI 洞察块（按 Esc 退出）。'),
        button('退出选择', () => { state.pickMode = false; renderShell(); }, 'quiet'),
      );
      noticeSlot.append(pickBar);
    }
    if (state.activePreview) {
      const prevBar = element('div', '', 'board-editor-notice-bar is-warn');
      prevBar.dataset.testid = 'board-editor-preview-banner';
      const acts = element('div', '', 'actions');
      acts.append(button('关闭画布预览', () => {
        state.activePreview = null;
        renderCanvasAndToolbar();
      }, 'quiet'));
      prevBar.append(
        element('span', `画布正在预览助手建议的增量改动：${state.activePreview.summary}（尚未写入配置，请在右侧确认或取消）。`),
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
    if (!state.data || !state.draft) {
      toolbarSlot.replaceChildren();
      return;
    }
    const mb = state.data.managed_board;
    const canConfigure = state.data.can_configure === true;
    const bar = element('div', '', 'board-editor-toolbar');
    bar.dataset.testid = 'board-editor-toolbar';

    // Left: back link + title + revision status pills
    const left = element('div', '', 'board-editor-toolbar-group');
    const back = element('a', '← 看板设置', 'button-link quiet');
    back.href = `#/projects/${encodeURIComponent(projectId)}/integrations?tab=board`;
    const meta = element('div', '', 'board-editor-title-meta');
    meta.append(
      element('strong', state.draft.title || '公开看板编辑器'),
      element('span', `草稿 v${mb.draft_revision}`, 'board-editor-pill is-info'),
      element('span', mb.published_revision ? `已发布 v${mb.published_revision}` : '尚未发布', `board-editor-pill ${mb.published_revision ? 'is-good' : 'is-warn'}`),
    );
    if (state.dirty) meta.append(element('span', '未保存改动', 'board-editor-pill is-warn'));
    left.append(back, meta);

    // Center: viewport switcher + canvas/sandbox mode + block picker
    const center = element('div', '', 'board-editor-toolbar-group');
    const vpSeg = element('div', '', 'board-editor-seg');
    vpSeg.setAttribute('role', 'group');
    vpSeg.setAttribute('aria-label', '多分辨率视口预览');
    vpSeg.dataset.testid = 'board-editor-viewport-switcher';
    for (const [key, label] of [['auto', '自适应'], ['1440', '1440px'], ['1024', '1024px'], ['768', '768px'], ['390', '390px']]) {
      const b = button(label, () => {
        state.viewport = key;
        renderCanvasAndToolbar();
      }, state.viewport === key ? 'quiet is-active' : 'quiet');
      b.setAttribute('aria-pressed', state.viewport === key ? 'true' : 'false');
      b.dataset.testid = `board-viewport-${key}`;
      vpSeg.append(b);
    }

    const modeSeg = element('div', '', 'board-editor-seg');
    modeSeg.setAttribute('role', 'group');
    modeSeg.setAttribute('aria-label', '预览模式');
    for (const [m, label] of [['canvas', '交互画布'], ['sandbox', '沙箱预览']]) {
      const b = button(label, () => {
        state.previewMode = m;
        if (m === 'sandbox') state.pickMode = false;
        renderCanvasAndToolbar();
      }, state.previewMode === m ? 'quiet is-active' : 'quiet');
      b.setAttribute('aria-pressed', state.previewMode === m ? 'true' : 'false');
      b.dataset.testid = `board-mode-${m}`;
      modeSeg.append(b);
    }

    const pickBtn = button(state.pickMode ? '退出选择区域' : '选择区域', () => {
      state.previewMode = 'canvas';
      state.pickMode = !state.pickMode;
      renderCanvasAndToolbar();
    }, 'quiet board-editor-pick-btn' + (state.pickMode ? ' is-active' : ''));
    pickBtn.setAttribute('aria-pressed', state.pickMode ? 'true' : 'false');
    pickBtn.dataset.testid = 'board-editor-pick-toggle';

    center.append(vpSeg, modeSeg, pickBtn);

    // Right: actions
    const right = element('div', '', 'board-editor-toolbar-group');
    const stepsCount = (state.draft.ai_steps || []).length;
    const stepsBtn = button(`AI 刷新步骤 (${stepsCount})`, openAiStepsModal, 'quiet');
    stepsBtn.dataset.testid = 'board-editor-ai-steps-btn';
    right.append(stepsBtn);

    if (canConfigure) {
      const addBtn = button('+ 添加组件', () => openComponentPalette(null), 'btn-secondary');
      addBtn.dataset.testid = 'board-editor-add-component';
      const saveBtn = button(state.saving ? '保存中…' : '保存草稿', () => { void saveDraft(); }, 'btn-secondary');
      saveBtn.disabled = state.saving;
      saveBtn.dataset.testid = 'board-editor-save-draft';
      const pubBtn = button(state.publishing ? '发布中…' : '发布到公开看板', () => { void publishBoard(); }, 'btn-primary');
      pubBtn.disabled = state.publishing || !state.data.board_origin?.origin || !state.data.board?.enabled;
      if (!state.data.board_origin?.origin) pubBtn.title = '需先由超级管理员配置独立公开看板域名';
      else if (!state.data.board?.enabled) pubBtn.title = '请先开启本项目公开看板';
      pubBtn.dataset.testid = 'board-editor-publish';
      right.append(addBtn, saveBtn, pubBtn);
    }
    const histBtn = button('历史', () => { void openHistoryModal(); }, 'quiet');
    histBtn.dataset.testid = 'board-editor-history-btn';
    right.append(histBtn);
    if (mb.public_url) {
      const openLive = link(mb.public_url, '查看公开页 ↗', 'button-link quiet');
      openLive.dataset.testid = 'board-editor-open-public';
      right.append(openLive);
    }

    bar.append(left, center, right);
    toolbarSlot.replaceChildren(bar);
  }

  let canvasPaneEl = null;

  function renderCanvasPane() {
    if (!canvasPaneEl || !state.data || !state.draft) return;
    canvasPaneEl.replaceChildren();
    const shell = element('div', '', 'board-editor-canvas-shell');
    const frame = element('div', '', 'board-editor-viewport-frame');
    frame.dataset.viewport = state.viewport;
    frame.dataset.testid = 'board-editor-viewport-frame';

    const vpLabel = element('div', '', 'board-editor-viewport-label');
    const vpNames = { auto: '自适应画布', '1440': '宽屏桌面 1440px', '1024': '常规笔记本 1024px', '768': '平板 768px', '390': '手机 390px' };
    vpLabel.append(
      element('span', `${vpNames[state.viewport] || state.viewport} · ${state.previewMode === 'sandbox' ? '隔离沙箱静态 HTML 预览（无脚本/无 Cookie）' : '受信任结构化交互画布'}`),
      element('span', state.selectedBlockId ? `已选中：${getBlockMeta(state.selectedBlockId)?.breadcrumb || state.selectedBlockId}` : '点击「选择区域」或组件「选中」定位修改目标'),
    );
    frame.append(vpLabel);

    if (state.previewMode === 'sandbox') {
      const iframe = document.createElement('iframe');
      iframe.className = 'board-editor-sandbox-frame';
      iframe.setAttribute('sandbox', '');
      iframe.title = `${repoFullName} 公开看板隔离沙箱预览`;
      iframe.dataset.testid = 'board-editor-sandbox-iframe';
      const rev = state.data.managed_board.draft_revision;
      iframe.src = `/api/repositories/${encodeURIComponent(projectId)}/board/managed/preview-frame?rev=${rev}&t=${Date.now()}`;
      frame.append(iframe);
    } else {
      const displayDoc = state.activePreview ? state.activePreview.candidate_document : state.draft;
      let diffMap = null;
      if (state.activePreview?.diff) {
        diffMap = new Map();
        for (const id of state.activePreview.diff.added_block_ids || []) diffMap.set(id, 'added');
        for (const id of state.activePreview.diff.changed_block_ids || []) diffMap.set(id, 'updated');
        for (const id of state.activePreview.diff.moved_block_ids || []) diffMap.set(id, 'moved');
        for (const id of state.activePreview.diff.removed_block_ids || []) diffMap.set(id, 'removed');
      }

      const canvasDom = renderManagedBoardCanvasDom(displayDoc, {
        resolvedData: state.data.managed_board.resolved_data,
        selectedBlockId: state.selectedBlockId,
        pickMode: state.pickMode,
        canConfigure: state.data.can_configure === true,
        diffMap,
        activeTabs: state.activeTabs,
        onSelectBlock: meta => {
          if (!meta) return;
          state.selectedBlockId = meta.id;
          state.pickMode = false;
          renderCanvasAndToolbar();
          state.assistant?.syncSelection();
        },
        onEditBlock: block => openBlockInspector(block),
        onAddChild: containerBlock => openComponentPalette(containerBlock),
        onMoveBlock: (blockId, delta) => {
          if (!state.data?.can_configure) return;
          mutateBlockTree(state.draft.blocks, blockId, (list, idx) => {
            const next = idx + delta;
            if (next < 0 || next >= list.length) return false;
            const [moved] = list.splice(idx, 1);
            list.splice(next, 0, moved);
            return true;
          });
          state.dirty = true;
          renderCanvasAndToolbar();
        },
        onDeleteBlock: block => {
          if (!state.data?.can_configure) return;
          const wasSelected = state.selectedBlockId === block.id;
          mutateBlockTree(state.draft.blocks, block.id, (list, idx) => {
            list.splice(idx, 1);
            return true;
          });
          state.dirty = true;
          if (wasSelected || (state.selectedBlockId && !getBlockMeta(state.selectedBlockId))) {
            state.selectedBlockId = null;
            state.assistant?.notifyInvalidation(`先前选中的区块「${block.title || block.id}」已被删除，已清除旧引用，请重新选择区块。`);
          }
          renderCanvasAndToolbar();
        },
      });
      frame.append(canvasDom);
    }

    shell.append(frame);
    canvasPaneEl.append(shell);
  }

  function renderCanvasAndToolbar() {
    renderToolbar();
    renderNotice();
    renderCanvasPane();
  }

  function renderShell() {
    if (state.loading) {
      toolbarSlot.replaceChildren();
      noticeSlot.replaceChildren();
      bodySlot.replaceChildren(consoleState('正在打开公开看板编辑器', '正在加载结构化看板草稿、数据源与 AI 刷新步骤状态。', { tone: 'loading' }));
      return;
    }
    if (state.loadError) {
      toolbarSlot.replaceChildren();
      noticeSlot.replaceChildren();
      bodySlot.replaceChildren(consoleState('无法打开公开看板编辑器', boardEditorErrorText(state.loadError), {
        tone: 'error',
        retry: () => { void loadBoard(); },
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
        getCurrentRevision: () => state.data?.managed_board?.draft_revision ?? 1,
        getSelectedBlock: () => getBlockMeta(state.selectedBlockId),
        onStartPick: () => {
          state.previewMode = 'canvas';
          state.pickMode = true;
          renderCanvasAndToolbar();
        },
        onClearSelection: () => {
          state.selectedBlockId = null;
          renderCanvasAndToolbar();
          state.assistant?.syncSelection();
        },
        onPreviewPatch: preview => {
          state.previewMode = 'canvas';
          state.activePreview = preview;
          renderCanvasAndToolbar();
        },
        onClearPreview: () => {
          state.activePreview = null;
          renderCanvasAndToolbar();
        },
        onApplyPreview: async preview => {
          const applied = await api(`/api/repositories/${encodeURIComponent(projectId)}/board/managed/apply-patch`, 'POST', {
            expected_revision: preview.base_revision,
            ...(preview.target_block_id ? { target_block_id: preview.target_block_id } : {}),
            operations: preview.operations,
            summary: preview.summary,
          });
          if (!live()) return;
          state.data = applied;
          state.draft = boardEditorClone(applied.managed_board.draft);
          state.dirty = false;
          state.activePreview = null;
          if (state.selectedBlockId && !getBlockMeta(state.selectedBlockId)) {
            state.selectedBlockId = null;
          }
          setFlash(`已确认应用助手改动（草稿 v${applied.managed_board.draft_revision}）：${applied.summary}`, 'success');
          renderCanvasAndToolbar();
          state.assistant?.syncSelection();
        },
      });
      split.append(canvasPaneEl, state.assistant.element);
      bodySlot.replaceChildren(split);
    }

    renderCanvasPane();
  }

  renderShell();
  void loadBoard();
  return [host];
}
