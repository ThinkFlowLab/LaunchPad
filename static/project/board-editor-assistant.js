// Persistent side-by-side assistant for the unified Public Board Visual Editor (#233 + #120).
// Operates directly on existing `public_board_extensions` custom static-site tabs:
// - Displays XSS-safe (textContent-only) selected-region chips from the real preview iframe picker
// - Sends minimal visible `board_context` (project_id, extension_slug, extension_title, extension_revision,
//   scripts_revision, preview_source, selected_region)
// - Renders read-only `preview_board_extension_change` confirmation cards with Save / Save & Publish / Cancel
//   and automatic stale-version / tab-switch invalidation.

function createBoardEditorAssistant({
  projectId,
  repoFullName,
  canConfigure,
  getBoardState,
  getSelectedRegion,
  onStartPick,
  onClearSelection,
  onPreviewChange,
  onFocusPreviewView,
  onClearPreview,
  onApplyPreview,
}) {
  const endpoint = '/api/management';
  const pane = element('aside', '', 'board-editor-assistant-pane');
  pane.setAttribute('aria-label', '公开看板编辑助手');
  pane.dataset.testid = 'board-editor-assistant';

  const head = element('div', '', 'board-assistant-head');
  const headLeft = element('div', '');
  headLeft.append(
    element('h2', '看板编辑助手'),
    element('p', '点选真实页面区块后直接提需求，先看 Diff 与试跑画面，确认后再保存发布。', 'board-assistant-sub'),
  );
  const newChatBtn = button('新会话', () => { void openConversation(true); }, 'quiet');
  newChatBtn.dataset.testid = 'board-assistant-new-chat';
  head.append(headLeft, newChatBtn);

  const feed = element('div', '', 'board-assistant-feed');
  feed.setAttribute('role', 'log');
  feed.setAttribute('aria-live', 'polite');
  feed.dataset.testid = 'board-assistant-feed';

  const composer = document.createElement('form');
  composer.className = 'board-assistant-composer';
  composer.dataset.testid = 'board-assistant-composer';

  const refBar = element('div', '', 'board-assistant-ref-bar');
  refBar.dataset.testid = 'board-assistant-ref-bar';

  const noticeEl = element('p', '', 'board-assistant-status');
  noticeEl.setAttribute('role', 'status');
  noticeEl.dataset.testid = 'board-assistant-notice';

  const promptBar = element('div', '', 'board-assistant-prompts');
  promptBar.dataset.testid = 'board-assistant-quick-prompts';

  const textareaEl = document.createElement('textarea');
  textareaEl.name = 'board-assistant-input';
  textareaEl.rows = 3;
  textareaEl.maxLength = 16000;
  textareaEl.placeholder = '输入问题或修改指令，例如：「这里怎么改一下？」或「把这里改成 390px 手机端卡片布局并试跑预览」…';
  textareaEl.setAttribute('aria-label', '看板助手输入框');
  textareaEl.dataset.testid = 'board-assistant-input';

  const foot = element('div', '', 'board-assistant-composer-foot');
  const statusEl = element('p', '正在连接看板助手…', 'board-assistant-status');
  statusEl.dataset.testid = 'board-assistant-status';
  const actionsWrap = element('div', '', 'actions');
  const stopBtn = button('停止', () => { void stopTurn(); }, 'quiet');
  stopBtn.hidden = true;
  const sendBtn = element('button', '发送', 'btn-primary');
  sendBtn.type = 'submit';
  sendBtn.disabled = true;
  sendBtn.dataset.testid = 'board-assistant-send';
  actionsWrap.append(stopBtn, sendBtn);
  foot.append(statusEl, actionsWrap);

  composer.append(refBar, noticeEl, promptBar, textareaEl, foot);
  pane.append(head, feed, composer);

  let disposed = false;
  let conversationId = null;
  let cursor = 0;
  let activeMessageId = null;
  let streamController = null;
  let sending = false;
  let activePreview = null;
  let activePreviewCard = null;
  const turns = new Map();

  const renderMarkdownSafe = (node, text) => {
    if (typeof renderManagementMarkdown === 'function') {
      renderManagementMarkdown(node, text);
      return;
    }
    node.replaceChildren(element('p', String(text || '')));
  };

  const setStatus = (text, isError = false) => {
    if (disposed) return;
    statusEl.textContent = text;
    statusEl.classList.toggle('view-error', isError);
  };

  const setNotice = (text, isError = false) => {
    if (disposed) return;
    noticeEl.textContent = text || '';
    noticeEl.classList.toggle('view-error', Boolean(text && isError));
    noticeEl.hidden = !text;
  };
  setNotice('');

  const syncButtons = () => {
    const busy = sending || Boolean(activeMessageId);
    sendBtn.disabled = !conversationId || busy;
    stopBtn.hidden = !activeMessageId;
  };

  function regionDisplayLabel(region) {
    if (!region) return '';
    const primary = region.heading || region.block_id || region.breadcrumb || region.selector || region.tag;
    const secondary = region.block_id && region.block_id !== primary ? ` [${region.block_id}]` : '';
    return `${primary}${secondary}`;
  }

  function syncQuickPrompts() {
    const sel = getSelectedRegion();
    const st = getBoardState();
    const suggestions = sel && st?.builtinTab
      ? [
          { label: '仿照该内置区块做自定义页', text: `请参考我在内置「${st.builtinTabLabel || st.builtinTab}」页签中选中的这个区块风格与指标结构，帮我规划一个新的自定义静态标签页（基于真实数据，零假数据）。` },
          { label: '解读当前区块指标口径', text: `请帮我解读内置「${st.builtinTabLabel || st.builtinTab}」页签中该区块的指标口径，并说明如何用自定义标签页扩展补充维度。` },
        ]
      : sel
        ? [
            { label: '这里怎么改一下？', text: '这里怎么改一下？请基于当前区块的真实代码给出建议，改动前先生成预览。' },
            { label: '优化重点与口径', text: '请帮我优化这个区域：突出最关键指标、补全清晰口径说明，只改动相关区块并先试跑预览。' },
            { label: '优化 390px 窄屏排版', text: '检查这个区块在 390px 和 768px 视口下会不会溢出或拥挤，先生成代码 Diff 与试跑预览。' },
          ]
        : st?.builtinTab
          ? [
              { label: '仿照内置页规划自定义页', text: `我当前在查看内置「${st.builtinTabLabel || st.builtinTab}」页签，请帮我设计一个与线上看板风格一致的自定义静态标签页（带历史趋势图与交互表格，基于真实数据）。` },
              { label: '如何新增 AI 洞察页签？', text: '请说明如何新增一个自定义静态标签页并绑定 $BOARD_DATA_DIR 与 AI 自动刷新规则。' },
            ]
          : st?.extension
            ? [
                { label: '按 5 原则体检当前页', text: `请按好看板 5 条内容原则与多端响应式规范体检自定义标签页「${st.extension.title}」（${st.extension.slug}），不要编造假数据。` },
                { label: '接入 $BOARD_DATA_DIR 报告', text: `请帮我为「${st.extension.title}」（${st.extension.slug}）接入 $BOARD_DATA_DIR 中的最新数据文件，先生成变更预览。` },
              ]
            : [
                { label: '规划首个自定义标签页', text: '当前项目还没有自定义公开看板标签页，请按好看板 5 条原则帮我规划一个基于真实数据的自定义静态标签页。' },
              ];
    promptBar.replaceChildren(...suggestions.map(item => button(item.label, () => {
      // Quick prompt fills textarea without auto-sending.
      textareaEl.value = item.text;
      textareaEl.focus();
    }, 'quiet')));
  }

  function renderReferenceChip() {
    const sel = getSelectedRegion();
    refBar.replaceChildren();
    if (!sel) {
      syncQuickPrompts();
      return;
    }
    const chip = element('div', '', 'board-assistant-ref-chip');
    chip.dataset.testid = 'board-assistant-ref-chip';
    if (sel.block_id) chip.dataset.blockId = sel.block_id;
    const textSpan = document.createElement('span');
    // Strictly textContent to prevent XSS from untrusted static-site DOM strings.
    textSpan.textContent = regionDisplayLabel(sel);
    textSpan.title = `${sel.breadcrumb || sel.selector} (${sel.selector})`;
    const repickBtn = button('重选', () => { onStartPick(); }, 'quiet');
    repickBtn.dataset.testid = 'board-assistant-ref-repick';
    const removeBtn = button('×', () => {
      onClearSelection();
      setNotice('已移除选区引用（输入框内容已保留）。');
    }, 'quiet');
    removeBtn.setAttribute('aria-label', '移除选区引用');
    removeBtn.dataset.testid = 'board-assistant-ref-remove';
    chip.append(textSpan, repickBtn, removeBtn);
    refBar.append(chip);
    syncQuickPrompts();
  }

  function isPreviewStillFresh(preview) {
    const st = getBoardState();
    if (!st?.extension) return { ok: false, reason: '目标自定义标签页已不存在，已拒绝应用旧预览。' };
    if (st.extension.slug !== preview.slug) {
      return { ok: false, reason: `当前已切换到标签页「${st.extension.slug}」（预览属于「${preview.slug}」），已拒绝误套旧预览。` };
    }
    if (st.extension.revision !== preview.expected_revision) {
      return { ok: false, reason: `标签页版本已变更为 r${st.extension.revision}（预览基线为 r${preview.expected_revision}），已拒绝误套旧预览，请重新生成预览。` };
    }
    if (st.scriptsRevision !== preview.expected_scripts_revision) {
      return { ok: false, reason: `看板脚本版本已变更为 r${st.scriptsRevision}（预览基线为 r${preview.expected_scripts_revision}），已拒绝误套旧预览，请重新生成预览。` };
    }
    return { ok: true };
  }

  function renderPreviewCard(container, preview) {
    const card = element('div', '', 'board-assistant-preview-card');
    card.dataset.testid = 'board-patch-preview-card';
    card.dataset.previewId = preview.preview_id;

    const headRow = element('div', '', 'board-step-head');
    headRow.append(
      element('strong', '变更预览（尚未保存）'),
      element('span', `${preview.slug} · 标签 r${preview.expected_revision} / 脚本 r${preview.expected_scripts_revision}`, 'board-editor-pill is-info'),
    );

    const summaryP = document.createElement('p');
    summaryP.textContent = preview.summary || '助手已生成自定义标签页变更预览，请核对 Diff 与试跑画面。';

    const ul = element('ul', '', 'board-assistant-preview-list');
    const opLabels = { create: '新建脚本', update: '修改脚本', delete: '删除脚本' };
    for (const fd of preview.file_diffs || []) {
      const li = document.createElement('li');
      li.textContent = `[${opLabels[fd.op] || fd.op}] ${fd.path} (+${fd.added_lines || 0} / -${fd.removed_lines || 0})`;
      ul.append(li);
    }
    for (const ed of preview.extension_diff || []) {
      const li = document.createElement('li');
      li.textContent = `[标签配置] ${ed.field}: ${JSON.stringify(ed.before)} → ${JSON.stringify(ed.after)}`;
      ul.append(li);
    }

    const dryInfo = element('p', '', 'board-assistant-status');
    const dr = preview.dry_run;
    if (dr?.executed && dr.status === 'succeeded' && dr.preview_run_id) {
      dryInfo.textContent = `隔离试跑通过：${dr.output_files} 个产物文件（未触碰线上站点）。`;
    } else if (dr?.executed && dr.status && dr.status !== 'succeeded') {
      dryInfo.textContent = `隔离试跑未通过（${dr.error_code || dr.status}）：${dr.error_message || '请查看变更 Diff 与日志。'}`;
      dryInfo.classList.add('view-error');
    } else if (dr?.skipped_reason === 'config_write_required') {
      dryInfo.textContent = '只读成员模式：已生成代码 Diff 预览（未在项目电脑执行试跑）。';
    } else if (dr?.skipped_reason === 'project_computer_unavailable') {
      dryInfo.textContent = '项目电脑暂未就绪：已生成代码 Diff 预览，可先核对代码。';
    } else {
      dryInfo.textContent = '已生成只读变更 Diff 预览（零写盘、零写库）。';
    }

    const viewSwitchRow = element('div', '', 'actions');
    const diffBtn = button('查看变更 Diff', () => { onFocusPreviewView('diff', preview); }, 'quiet');
    diffBtn.dataset.testid = 'board-patch-view-diff-btn';
    viewSwitchRow.append(diffBtn);
    if (dr?.preview_run_id) {
      const frameBtn = button('查看试跑画面', () => { onFocusPreviewView('dry_run', preview); }, 'quiet');
      frameBtn.dataset.testid = 'board-patch-view-dryrun-btn';
      viewSwitchRow.append(frameBtn);
    }

    const feedback = element('p', '', 'board-assistant-status');
    feedback.setAttribute('role', 'status');

    const actions = element('div', '', 'actions');
    const cardState = { stale: false, applied: false, cancelled: false };

    let saveBtn = null;
    let savePublishBtn = null;

    const markStale = reason => {
      cardState.stale = true;
      card.classList.add('is-stale');
      feedback.textContent = reason;
      feedback.classList.add('view-error');
      if (saveBtn) saveBtn.disabled = true;
      if (savePublishBtn) savePublishBtn.disabled = true;
    };

    const runApply = async (publish) => {
      if (cardState.stale || cardState.applied || cardState.cancelled) return;
      const fresh = isPreviewStillFresh(preview);
      if (!fresh.ok) {
        markStale(fresh.reason);
        onClearPreview();
        return;
      }
      if (saveBtn) saveBtn.disabled = true;
      if (savePublishBtn) savePublishBtn.disabled = true;
      cancelBtn.disabled = true;
      feedback.classList.remove('view-error');
      feedback.textContent = publish ? '正在校验乐观锁、保存并发布到公开看板…' : '正在校验乐观锁并保存变更…';
      try {
        await onApplyPreview(preview, { publish });
        cardState.applied = true;
        card.classList.add('is-applied');
        headRow.firstChild.textContent = publish ? '已保存并发布到公开看板' : '变更已保存到脚本与标签配置';
        feedback.textContent = publish
          ? '已原子更新 $BOARD_SCRIPTS_DIR 与标签配置，并触发正式发布。'
          : '已原子更新 $BOARD_SCRIPTS_DIR 与标签配置；可随时点击顶部「发布到公开看板」上线。';
        actions.replaceChildren();
      } catch (err) {
        const code = err?.code || '';
        if (
          code === 'board_extension_revision_conflict'
          || code === 'board_scripts_revision_conflict'
          || code === 'board_extension_not_found'
          || code === 'board_preview_scope_mismatch'
          || code === 'board_preview_expired'
        ) {
          markStale(
            code === 'board_extension_not_found'
              ? '目标自定义标签页已被删除，已拒绝应用旧预览。'
              : code === 'board_scripts_revision_conflict'
                ? '看板脚本已被其他人更新（版本冲突），已拒绝应用旧预览，请刷新后重新预览。'
                : code === 'board_preview_expired'
                  ? '该预览已过期，请让助手重新生成预览。'
                  : '标签页或版本已变化（版本冲突），已拒绝应用旧预览，请刷新后重新预览。',
          );
          onClearPreview();
        } else {
          feedback.textContent = '应用失败：' + (typeof boardEditorErrorText === 'function' ? boardEditorErrorText(err) : String(err?.message || err));
          feedback.classList.add('view-error');
          if (saveBtn) saveBtn.disabled = false;
          if (savePublishBtn) savePublishBtn.disabled = false;
          cancelBtn.disabled = false;
        }
      }
    };

    const st = getBoardState();
    const canPublishNow = Boolean(
      canConfigure
      && st?.hasIndependentOrigin
      && st?.boardEnabled
      && (preview.extension_patch?.enabled !== undefined ? preview.extension_patch.enabled : st?.extension?.enabled),
    );

    if (canConfigure) {
      saveBtn = button('确认保存', () => { void runApply(false); }, 'btn-secondary');
      saveBtn.dataset.testid = 'board-patch-apply-btn';
      savePublishBtn = button('确认保存并发布', () => { void runApply(true); }, 'btn-primary');
      savePublishBtn.dataset.testid = 'board-patch-apply-publish-btn';
      if (!canPublishNow) {
        savePublishBtn.disabled = true;
        savePublishBtn.title = !st?.hasIndependentOrigin
          ? '需先配置独立公开看板域名才能发布'
          : !st?.boardEnabled
            ? '需先开启项目公开看板才能发布'
            : '请先启用该自定义标签页后再发布';
      }
      actions.append(saveBtn, savePublishBtn);
    } else {
      feedback.textContent = '当前账号无看板编辑权限，仅可查看变更预览，无法保存或发布。';
    }

    const cancelBtn = button(canConfigure ? '取消预览' : '关闭预览', () => {
      cardState.cancelled = true;
      onClearPreview();
      if (activePreview?.preview_id === preview.preview_id) {
        activePreview = null;
        activePreviewCard = null;
      }
      headRow.firstChild.textContent = '已取消变更预览';
      feedback.textContent = '未写入任何脚本或标签配置。';
      actions.replaceChildren();
    }, 'quiet');
    cancelBtn.dataset.testid = 'board-patch-cancel-btn';
    actions.append(cancelBtn);

    card.append(headRow, summaryP, ul, dryInfo, viewSwitchRow, feedback, actions);
    container.append(card);
    return { card, markStale };
  }

  function ensureTurn(messageId, userInput) {
    let t = turns.get(messageId);
    if (t) return t;
    const box = element('div', '', 'board-assistant-turn');
    box.dataset.messageId = messageId;
    if (userInput?.content) {
      const u = element('div', '', 'board-assistant-user-msg');
      const sel = userInput.board_context?.selected_region;
      if (sel) {
        const refTag = element('span', '', 'board-assistant-user-ref');
        refTag.textContent = `引用：${regionDisplayLabel(sel)}`;
        u.append(refTag);
      }
      u.append(document.createTextNode(String(userInput.content)));
      box.append(u);
    }
    const replyBox = element('div', '', 'board-assistant-reply');
    replyBox.hidden = true;
    const extras = element('div', '');
    box.append(replyBox, extras);
    feed.append(box);
    t = { id: messageId, box, replyBox, extras, text: '', finished: false };
    turns.set(messageId, t);
    return t;
  }

  function handleStreamEvent(ev, historical = false) {
    const t = ensureTurn(ev.message_id, null);
    const data = ev.data || {};
    if (ev.type === 'text') {
      t.text += String(data.delta || '');
      t.replyBox.hidden = false;
      renderMarkdownSafe(t.replyBox, t.text);
    } else if (ev.type === 'reply') {
      t.text = String(data.text || '');
      t.replyBox.hidden = !t.text;
      if (t.text) renderMarkdownSafe(t.replyBox, t.text);
    } else if (ev.type === 'tool_result') {
      const res = data.result;
      if (
        res
        && typeof res === 'object'
        && res.preview
        && res.preview.kind === 'board_extension_change'
        && res.preview.preview_id
        && String(res.preview.project_id) === String(projectId)
      ) {
        const preview = res.preview;
        const rendered = renderPreviewCard(t.extras, preview);
        if (!historical) {
          const fresh = isPreviewStillFresh(preview);
          if (fresh.ok) {
            activePreview = preview;
            activePreviewCard = rendered;
            onPreviewChange(preview);
          } else {
            rendered.markStale(fresh.reason);
          }
        } else {
          rendered.markStale('历史预览记录（如需应用请基于当前版本重新生成）。');
        }
      }
    } else if (ev.type === 'done' || ev.type === 'error' || ev.type === 'stopped') {
      t.finished = true;
      if (ev.type === 'error') {
        t.replyBox.hidden = false;
        t.replyBox.append(element('p', `处理未完成：${data.notice || data.detail || data.error || '未知错误'}`, 'view-error'));
      }
      if (activeMessageId === ev.message_id) {
        activeMessageId = null;
        setStatus('已就绪');
        syncButtons();
      }
    }
    feed.scrollTop = feed.scrollHeight;
  }

  async function streamLoop() {
    if (!conversationId || disposed) return;
    streamController?.abort();
    const ctrl = new AbortController();
    streamController = ctrl;
    try {
      while (!disposed && !ctrl.signal.aborted && activeMessageId) {
        const res = await fetch(`${endpoint}/conversations/${encodeURIComponent(conversationId)}/events?stream=1&after=${cursor}`, {
          credentials: 'same-origin',
          signal: ctrl.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const reader = res.body?.getReader();
        if (!reader) break;
        const decoder = new TextDecoder();
        let buf = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() || '';
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const row = JSON.parse(line);
              if (Number(row.sequence) > cursor) {
                cursor = Number(row.sequence);
                handleStreamEvent(row, false);
              }
            } catch { /* ignore malformed line */ }
          }
        }
      }
    } catch (err) {
      if (!disposed && err?.name !== 'AbortError') {
        setStatus('助手连接中断，请重试。', true);
        activeMessageId = null;
        syncButtons();
      }
    }
  }

  async function openConversation(forceNew = false) {
    if (disposed) return;
    streamController?.abort();
    activeMessageId = null;
    turns.clear();
    feed.replaceChildren();
    setStatus('正在连接看板助手…');
    syncButtons();
    try {
      const payload = {
        scope: `project:${projectId}`,
        title: `${repoFullName} 公开看板编辑助手`,
        ...(!forceNew ? { topic_key: `board-editor:${projectId}` } : {}),
      };
      const created = await api(`${endpoint}/conversations`, 'POST', payload);
      if (disposed) return;
      conversationId = created?.conversation?.id || null;
      if (!conversationId) throw new Error('conversation_unavailable');
      const hist = await api(`${endpoint}/conversations/${encodeURIComponent(conversationId)}?limit=20`);
      if (disposed) return;
      cursor = Number(hist?.latest_sequence || 0);
      for (const msg of hist?.messages || []) {
        ensureTurn(msg.id, msg.input);
        if (['pending', 'running', 'queued', 'paused'].includes(msg.state)) activeMessageId = msg.id;
      }
      for (const ev of hist?.events || []) handleStreamEvent(ev, true);
      if (!turns.size) {
        const welcome = element('div', '', 'board-assistant-reply');
        welcome.append(
          element('p', '你好！我会直接围绕当前项目的自定义静态站标签页（$BOARD_SCRIPTS_DIR 与 public_board_extensions）协助你优化内容与排版。'),
          element('p', '默认处于「选择模式」，直接在左侧真实页面上点选任意区块后告诉我「这里怎么改」，我会先生成代码 Diff 与隔离试跑画面供你确认；如需操作页面内控件，可在顶栏切换为「交互模式」。'),
        );
        feed.append(welcome);
      }
      setStatus(activeMessageId ? '助手正在处理中…' : '已就绪');
      syncButtons();
      if (activeMessageId) void streamLoop();
    } catch (err) {
      if (disposed) return;
      setStatus('无法连接看板助手：' + (typeof readErrorText === 'function' ? readErrorText(err) : String(err?.message || err)), true);
      syncButtons();
    }
  }

  async function stopTurn() {
    if (!conversationId || !activeMessageId) return;
    try {
      await api(`${endpoint}/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(activeMessageId)}/stop`, 'POST', {});
    } catch { /* ignore */ }
  }

  composer.addEventListener('submit', async ev => {
    ev.preventDefault();
    const content = textareaEl.value.trim();
    if (!content || !conversationId || sending || activeMessageId) return;
    sending = true;
    setNotice('');
    setStatus('正在发送…');
    syncButtons();
    const st = getBoardState();
    const sel = getSelectedRegion();
    const boardContext = {
      project_id: String(projectId),
      extension_slug: st?.extension?.slug ?? null,
      extension_title: st?.extension?.title ?? null,
      extension_revision: st?.extension?.revision ?? null,
      builtin_tab: st?.builtinTab ?? null,
      scripts_revision: Number(st?.scriptsRevision ?? 0),
      preview_source: st?.previewSource || 'none',
      selected_region: sel
        ? {
            block_id: sel.block_id ?? null,
            selector: String(sel.selector || sel.tag || 'section').slice(0, 240),
            tag: String(sel.tag || 'div').slice(0, 32),
            heading: sel.heading ?? null,
            breadcrumb: sel.breadcrumb ?? null,
            text_excerpt: sel.text_excerpt ?? null,
            html_snippet: sel.html_snippet ?? null,
          }
        : null,
    };
    const sourceMessage = `board-editor:${Date.now()}:${Math.random().toString(16).slice(2, 10)}`;
    try {
      const sent = await api(`${endpoint}/conversations/${encodeURIComponent(conversationId)}/messages`, 'POST', {
        source_message: sourceMessage,
        content,
        board_context: boardContext,
      });
      if (disposed) return;
      textareaEl.value = '';
      ensureTurn(sent.id, { content, board_context: boardContext });
      activeMessageId = sent.id;
      setStatus('助手正在分析并生成变更预览…');
      syncButtons();
      void streamLoop();
    } catch (err) {
      if (disposed) return;
      setStatus('发送失败：' + (typeof readErrorText === 'function' ? readErrorText(err) : String(err?.message || err)), true);
    } finally {
      sending = false;
      syncButtons();
    }
  });

  textareaEl.addEventListener('keydown', ev => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
      ev.preventDefault();
      composer.requestSubmit();
    }
  });

  renderReferenceChip();
  void openConversation(false);

  return {
    element: pane,
    syncSelection() {
      renderReferenceChip();
    },
    notifyInvalidation(reason, { clearPreview = true } = {}) {
      setNotice(reason, true);
      if (clearPreview && activePreviewCard) {
        activePreviewCard.markStale(reason);
        activePreview = null;
        activePreviewCard = null;
        onClearPreview();
      }
      renderReferenceChip();
    },
    dispose() {
      disposed = true;
      streamController?.abort();
    },
  };
}
