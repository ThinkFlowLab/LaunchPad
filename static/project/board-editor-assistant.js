// Persistent side-by-side assistant for the logged-in Public Board Visual Editor (#121 + #120).
// Manages block-selection reference chips (decoupled from user input drafts), sends minimal visible
// `board_context`, streams real management conversations, and drives the preview-before-apply confirmation loop.

function createBoardEditorAssistant({
  projectId,
  repoFullName,
  canConfigure,
  getCurrentRevision,
  getSelectedBlock,
  onStartPick,
  onClearSelection,
  onPreviewPatch,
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
    element('p', '点选左侧区块再说「这里怎么改」，先预览对比、确认后再保存。', 'board-assistant-sub'),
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
  textareaEl.placeholder = '输入问题或修改指令，例如：「这里怎么改一下？」或「这里改成按周趋势，强调超过阈值项」…';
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

  function syncQuickPrompts() {
    const sel = getSelectedBlock();
    const suggestions = sel
      ? [
          { label: '这里怎么改一下？', text: '这里怎么改一下？' },
          { label: '优化重点强调与口径', text: '请帮我优化这里：突出最关键指标并补全清晰的口径说明，旁边的区块保持不变。' },
          { label: '检查窄屏适配', text: '检查这里在 390px 手机端和 768px 平板端会不会溢出或拥挤，并给出改动预览。' },
        ]
      : [
          { label: '按 5 原则体检看板', text: '请按好看板 5 条内容原则和多分辨率响应式规范体检当前看板，给出最关键的改进建议。' },
          { label: '设计 AI 归因刷新步骤', text: '帮我为异常分析区规划一个 AI 刷新步骤（明确要干什么、改哪块、写到哪里以及触发方式），先给我预览。' },
        ];
    promptBar.replaceChildren(...suggestions.map(item => {
      const b = button(item.label, () => {
        // Quick prompt fills draft without auto-sending.
        textareaEl.value = item.text;
        textareaEl.focus();
      }, 'quiet');
      return b;
    }));
  }

  function renderReferenceChip() {
    const sel = getSelectedBlock();
    refBar.replaceChildren();
    if (!sel) {
      const pickHintBtn = button('选择左侧区块作为引用', () => { onStartPick(); }, 'quiet');
      pickHintBtn.dataset.testid = 'board-assistant-pick-trigger';
      refBar.append(pickHintBtn);
      syncQuickPrompts();
      return;
    }
    const chip = element('div', '', 'board-assistant-ref-chip');
    chip.dataset.testid = 'board-assistant-ref-chip';
    chip.dataset.blockId = sel.id;
    const textSpan = element('span', sel.breadcrumb);
    textSpan.title = `${sel.breadcrumb} (${sel.id})`;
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

  function renderPreviewCard(container, preview) {
    const card = element('div', '', 'board-assistant-preview-card');
    card.dataset.testid = 'board-patch-preview-card';
    card.dataset.previewId = preview.preview_id;

    const headRow = element('div', '', 'board-step-head');
    headRow.append(
      element('strong', '改动预览（尚未保存）'),
      element('span', `基线版本 v${preview.base_revision}`, 'board-editor-pill is-info'),
    );
    const summaryP = element('p', preview.summary || '助手生成了增量修改预览，请核对左侧画布高亮变化。');
    const ul = element('ul', '', 'board-assistant-preview-list');
    const kindLabels = { added: '新增', updated: '修改', removed: '删除', moved: '移动' };
    for (const ch of preview.diff?.changes || []) {
      const fieldsText = ch.fields?.length ? `（改动项：${ch.fields.join('、')}）` : '';
      ul.append(element('li', `[${kindLabels[ch.kind] || ch.kind}] ${ch.breadcrumb || ch.block_title}${fieldsText}`));
    }
    for (const st of preview.diff?.ai_step_changes || []) {
      ul.append(element('li', `[AI 步骤·${kindLabels[st.kind] || st.kind}] ${st.name}`));
    }
    if (!ul.childElementCount) {
      ul.append(element('li', '更新看板基础信息或配置。'));
    }

    const feedback = element('p', '', 'board-assistant-status');
    feedback.setAttribute('role', 'status');

    const actions = element('div', '', 'actions');
    const state = { stale: false, applied: false, cancelled: false };

    const markStale = reason => {
      state.stale = true;
      card.classList.add('is-stale');
      feedback.textContent = reason;
      feedback.classList.add('view-error');
      if (applyBtn) applyBtn.disabled = true;
    };

    let applyBtn = null;
    if (canConfigure) {
      applyBtn = button('确认应用改动', async () => {
        if (state.stale || state.applied || state.cancelled) return;
        const liveRev = getCurrentRevision();
        if (liveRev !== preview.base_revision) {
          markStale(`看板版本已变更为 v${liveRev}（预览基线为 v${preview.base_revision}），已拒绝误套旧预览，请重新生成预览。`);
          onClearPreview();
          return;
        }
        applyBtn.disabled = true;
        cancelBtn.disabled = true;
        feedback.classList.remove('view-error');
        feedback.textContent = '正在校验版本并应用改动…';
        try {
          await onApplyPreview(preview);
          state.applied = true;
          card.classList.add('is-applied');
          headRow.firstChild.textContent = '改动已应用到草稿';
          feedback.textContent = '仅更新了目标改动范围，其他区块保持不变。';
          actions.replaceChildren();
        } catch (err) {
          const code = err?.code || '';
          if (code === 'board_revision_conflict' || code === 'target_block_not_found' || code === 'patch_out_of_target_scope') {
            markStale(code === 'target_block_not_found'
              ? '目标区块已被删除，已拒绝应用旧预览，请重新选择区块。'
              : code === 'board_revision_conflict'
                ? '看板已被其他人更新（版本冲突），已拒绝应用旧预览，请刷新后重新预览。'
                : '改动超出选中区块范围，已被安全拦截。');
            onClearPreview();
          } else {
            feedback.textContent = '应用失败：' + (typeof readErrorText === 'function' ? readErrorText(err) : String(err?.message || err));
            feedback.classList.add('view-error');
            applyBtn.disabled = false;
            cancelBtn.disabled = false;
          }
        }
      }, 'btn-primary');
      applyBtn.dataset.testid = 'board-patch-apply-btn';
      actions.append(applyBtn);
    } else {
      feedback.textContent = '当前账号无看板编辑权限，仅可预览改动效果，无法保存应用。';
    }

    const cancelBtn = button(canConfigure ? '取消预览' : '关闭预览', () => {
      state.cancelled = true;
      onClearPreview();
      if (activePreview?.preview_id === preview.preview_id) {
        activePreview = null;
        activePreviewCard = null;
      }
      headRow.firstChild.textContent = '已取消改动预览';
      feedback.textContent = '未修改任何看板配置。';
      actions.replaceChildren();
    }, 'quiet');
    cancelBtn.dataset.testid = 'board-patch-cancel-btn';
    actions.append(cancelBtn);

    card.append(headRow, summaryP, ul, feedback, actions);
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
      if (userInput.board_context?.selected_block?.breadcrumb) {
        u.append(element('span', `引用：${userInput.board_context.selected_block.breadcrumb}`, 'board-assistant-user-ref'));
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
      if (res && typeof res === 'object' && res.preview && res.preview.preview_id && String(res.preview.project_id) === String(projectId)) {
        const preview = res.preview;
        const rendered = renderPreviewCard(t.extras, preview);
        if (!historical) {
          if (preview.base_revision === getCurrentRevision()) {
            activePreview = preview;
            activePreviewCard = rendered;
            onPreviewPatch(preview);
          } else {
            rendered.markStale('该预览基于旧版本生成，当前看板已更新，请重新生成预览。');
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
          element('p', '你好！我已加载「好看板内容设计 + 多端响应式 HTML 布局」规范。'),
          element('p', '点击顶部「选择区域」或点选左侧任意组件，再告诉我「这里怎么改」，我会先在画布上生成增量预览供你确认。'),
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
    const sel = getSelectedBlock();
    const boardContext = {
      project_id: String(projectId),
      board_revision: getCurrentRevision(),
      selected_block: sel
        ? {
            id: sel.id,
            type: sel.type,
            title: sel.title,
            breadcrumb: sel.breadcrumb,
            summary: sel.summary || {},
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
      setStatus('助手正在分析并生成回复…');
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
