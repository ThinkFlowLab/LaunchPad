// Generic multi-account CLI subscription pool management (#/settings/models?tab=subscriptions)
// and shared quota / reset-time presentation helpers reused by the project role editor.

const cliSubscriptionNameMap = {
  antigravity_cli: 'Antigravity CLI',
};

const cliSubscriptionAuthMethodLabels = {
  consumer: 'Google 订阅账号',
  unified: '统一订阅账号',
  enterprise: '企业订阅账号',
};

const cliSubscriptionStatusBadges = {
  active: ['可用', 'success'],
  expired: ['凭据待刷新', 'warning'],
  error: ['异常', 'danger'],
  disabled: ['已停用', 'neutral'],
};

const antigravityEffortLabels = {
  none: '关闭 (none)',
  low: '低 (low)',
  medium: '中 (medium)',
  high: '高 (high)',
  xhigh: '超高 (xhigh)',
  max: '最大 (max)',
};

function cliSubscriptionDisplayName(cli) {
  return cliSubscriptionNameMap[cli] || cli || 'CLI';
}

function cliBucketWindowLabel(bucket) {
  if (!bucket) return '额度';
  if (bucket.window === '5h') return '5 小时额度';
  if (bucket.window === 'weekly') return '每周额度';
  if (bucket.window === 'daily') return '每日额度';
  return bucket.label || '额度';
}

function cliQuotaTone(percent) {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return 'neutral';
  if (percent <= 15) return 'danger';
  if (percent <= 40) return 'warning';
  return 'success';
}

function formatCliResetTime(iso) {
  if (!iso || typeof iso !== 'string') return '暂无重置时间';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '暂无重置时间';
  const diffMs = ts - Date.now();
  let localStr = '';
  try {
    localStr = new Intl.DateTimeFormat('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ts));
  } catch {
    localStr = iso.slice(0, 16).replace('T', ' ');
  }
  if (diffMs <= 0) return `即将重置（${localStr}）`;
  const totalMins = Math.max(1, Math.round(diffMs / 60_000));
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  const mins = totalMins % 60;
  const parts = [];
  if (days > 0) parts.push(`${days} 天`);
  if (hours > 0) parts.push(`${hours} 小时`);
  if (days === 0 && mins > 0) parts.push(`${mins} 分`);
  if (!parts.length) parts.push('不足 1 分钟');
  return `${parts.join(' ')}后重置（${localStr}）`;
}

function renderCliSubscriptionQuota(account, { compact = false } = {}) {
  const wrap = element('div', '', compact ? 'cli-sub-quota cli-sub-quota-compact' : 'cli-sub-quota');
  wrap.dataset.testid = compact ? 'role-sub-quota' : 'cli-sub-quota';
  const usage = account?.usage;
  if (!usage) {
    wrap.append(note(compact ? '尚未拉取额度快照，可在「系统设置 → 共享模型 → CLI 订阅账号」中刷新。' : '尚未拉取额度快照，点击「刷新额度」即可查看各模型分组的剩余额度与重置时间。'));
    return wrap;
  }

  const groups = Array.isArray(usage.groups) ? usage.groups : [];
  if (groups.length) {
    const grid = element('div', '', compact ? 'cli-sub-group-list-compact' : 'cli-sub-group-grid');
    for (const group of groups) {
      const cardEl = element('div', '', 'cli-sub-group-card');
      const head = element('div', '', 'cli-sub-group-head');
      head.append(element('strong', group.display_name || '模型分组', 'cli-sub-group-name'));
      if (!compact && group.description && group.description !== group.display_name) {
        head.append(element('span', group.description, 'muted cli-sub-group-desc'));
      }
      cardEl.append(head);

      const buckets = Array.isArray(group.buckets) ? group.buckets : [];
      if (!buckets.length) {
        cardEl.append(element('p', '暂无分组周期配额数据', 'muted cli-sub-bucket-empty'));
      } else {
        const list = element('div', '', 'cli-sub-bucket-list');
        for (const bucket of buckets) {
          const pct = typeof bucket.remaining_percent === 'number' && Number.isFinite(bucket.remaining_percent)
            ? Math.max(0, Math.min(100, Math.round(bucket.remaining_percent)))
            : null;
          const tone = bucket.disabled ? 'neutral' : cliQuotaTone(pct);
          const row = element('div', '', 'cli-sub-bucket-row');
          const top = element('div', '', 'cli-sub-bucket-top');
          top.append(
            element('span', cliBucketWindowLabel(bucket), 'cli-sub-bucket-label'),
            element('strong', bucket.disabled ? '未开放' : pct === null ? '—' : pct === 0 ? '0%（已耗尽）' : `${pct}%`, `cli-sub-bucket-pct cli-sub-tone-${tone}`),
          );
          const track = element('div', '', 'cli-sub-progress-track');
          track.setAttribute('role', 'progressbar');
          track.setAttribute('aria-label', `${group.display_name || '模型分组'} ${cliBucketWindowLabel(bucket)}`);
          track.setAttribute('aria-valuemin', '0');
          track.setAttribute('aria-valuemax', '100');
          if (pct !== null) track.setAttribute('aria-valuenow', String(pct));
          const fill = element('div', '', `cli-sub-progress-fill cli-sub-tone-${tone}`);
          fill.style.width = `${pct ?? 0}%`;
          track.append(fill);
          const resetLine = element('span', formatCliResetTime(bucket.reset_time), 'cli-sub-reset muted');
          row.append(top, track, resetLine);
          list.append(row);
        }
        cardEl.append(list);
      }
      grid.append(cardEl);
    }
    wrap.append(grid);
  } else if (usage.supported === false) {
    wrap.append(note(usage.note || '当前账号档位不按分组周期统计剩余额度。'));
  } else if (usage.note) {
    wrap.append(note(usage.note));
  } else {
    wrap.append(note('暂未返回模型分组剩余额度数据。'));
  }

  if (usage.credits && (usage.credits.summary || usage.credits.remaining !== null || usage.credits.balance !== null)) {
    const creditParts = [];
    if (usage.credits.remaining !== null && usage.credits.remaining !== undefined) {
      creditParts.push(`剩余 ${usage.credits.remaining}${usage.credits.unit ? ' ' + usage.credits.unit : ''}`);
    } else if (usage.credits.balance !== null && usage.credits.balance !== undefined) {
      creditParts.push(`余额 ${usage.credits.balance}${usage.credits.unit ? ' ' + usage.credits.unit : ''}`);
    }
    if (usage.credits.overage_enabled === true) creditParts.push('已开启超额扣费');
    if (usage.credits.overage_enabled === false) creditParts.push('未开启超额扣费');
    const summaryText = usage.credits.summary || creditParts.join(' · ');
    if (summaryText) {
      const creditsBar = element('p', `AI 积分额度：${summaryText}`, 'cli-sub-credits muted');
      wrap.append(creditsBar);
    }
  }

  if (usage.note && groups.length) {
    wrap.append(element('p', usage.note, 'muted cli-sub-usage-note'));
  }
  return wrap;
}

function cliSubscriptionErrorMessage(err) {
  const code = err?.code;
  const map = {
    cli_subscription_binary_missing: '工具卷尚未安装对应 CLI，请先前往「系统设置 → 工作电脑与工具 → Agent CLI 工具卷」安装后再登录。',
    subscription_account_required: '尚未登录可用的订阅账号。',
    subscription_account_unavailable: '目标订阅账号已停用或不存在。',
    subscription_account_not_found: '该订阅账号不存在或已被删除。',
    subscription_login_session_not_found: '登录会话不存在或已取消，请重新生成登录链接。',
    subscription_login_in_progress: '本次登录正在提交中，请勿重复点击。',
    subscription_login_expired: '本次登录会话已过期（超过 10 分钟），请重新生成登录链接。',
    subscription_login_sessions_full: '同时进行中的登录会话过多，请先取消未完成的登录会话。',
    subscription_login_start_failed: '启动无头 OAuth 登录进程失败，请确认 CLI 二进制可执行后重试。',
    subscription_login_failed: '完成 OAuth 登录失败，请确认粘贴的授权码未过期并重试。',
    subscription_credentials_expired: '订阅账号 OAuth 凭据已过期或失效，请点击「重新登录」。',
    subscription_usage_fetch_failed: '刷新订阅额度失败，请检查账号状态或网络连通性。',
    subscription_usage_parse_failed: '解析 CLI 返回的额度数据失败。',
    subscription_models_fetch_failed: '获取订阅模型列表失败。',
    invalid_authorization_code: '授权码或回调链接格式无效，请粘贴完整回调 URL 或授权码。',
    invalid_subscription_label: '账号别名不能为空且不超过 80 个字符。',
  };
  if (code && Object.hasOwn(map, code)) {
    return err.detail ? `${map[code]}（${err.detail}）` : map[code];
  }
  return readErrorText(err);
}

function openCliSubscriptionLoginDialog({ supportedClis, initialCli = 'antigravity_cli', reauthAccount = null, onCompleted }) {
  document.getElementById('cli-sub-login-dialog')?.remove();
  const dialog = document.createElement('dialog');
  dialog.id = 'cli-sub-login-dialog';
  dialog.className = 'cli-sub-dialog';
  dialog.setAttribute('aria-labelledby', 'cli-sub-login-title');

  const form = document.createElement('form');
  form.className = 'cli-sub-dialog-form';
  form.noValidate = true;

  const titleText = reauthAccount ? `重新登录：${reauthAccount.label}` : '登录新的 CLI 订阅账号';
  const heading = element('div', '', 'heading cli-sub-dialog-head');
  const titleEl = element('h2', titleText);
  titleEl.id = 'cli-sub-login-title';
  const closeX = button('关闭', () => void cancelAndClose(), 'quiet');
  closeX.type = 'button';
  heading.append(titleEl, closeX);

  const body = element('div', '', 'cli-sub-dialog-body');
  const errEl = element('p', '', 'view-error cli-sub-dialog-error');
  errEl.setAttribute('role', 'alert');
  const statusEl = element('p', '', 'muted cli-sub-dialog-status');
  statusEl.setAttribute('role', 'status');

  const installedClis = (supportedClis || []).filter(item => item.installed);
  const cliSelect = document.createElement('select');
  cliSelect.name = 'cli';
  for (const item of supportedClis || []) {
    const opt = new Option(`${item.name}${item.installed ? (item.selected_version ? `（${item.selected_version}）` : '') : '（未安装）'}`, item.cli);
    opt.disabled = !item.installed;
    cliSelect.add(opt);
  }
  cliSelect.value = reauthAccount?.cli || installedClis[0]?.cli || initialCli;
  if (reauthAccount) cliSelect.disabled = true;

  const labelInput = input('label', reauthAccount?.label || '', {
    maxLength: 80,
    placeholder: '例如：团队主力订阅、开发测试订阅',
  });

  let activeSession = null;
  let busy = false;

  const step1Intro = element('p', '登录过程在控制面无头执行：真实 OAuth 凭据经 AES-256-GCM 密封存入数据库，绝不进入项目电脑容器。', 'muted');
  const step1Box = element('div', '', 'cli-sub-step');
  step1Box.append(
    step1Intro,
    field('订阅 CLI 类型', cliSelect),
    field('账号别名（用于角色编辑器识别）', labelInput),
  );

  const step2Box = element('div', '', 'cli-sub-step cli-sub-step-two');
  step2Box.hidden = true;

  const authUrlInput = input('auth_url', '', { readOnly: true, 'aria-label': 'OAuth 授权链接' });
  authUrlInput.classList.add('cli-sub-url-input');
  const copyFeedback = element('span', '', 'muted cli-sub-copy-tip');
  const copyBtn = button('复制链接', async () => {
    try {
      await navigator.clipboard.writeText(authUrlInput.value);
      copyFeedback.textContent = '已复制到剪贴板';
    } catch {
      authUrlInput.select();
      copyFeedback.textContent = '已选中，请按 Ctrl/Cmd+C 复制';
    }
  }, 'quiet');
  copyBtn.type = 'button';
  const openLink = element('a', '新标签页打开授权 ↗', 'button-link quiet');
  openLink.target = '_blank';
  openLink.rel = 'noopener noreferrer';

  const urlRow = element('div', '', 'cli-sub-url-row');
  urlRow.append(authUrlInput, copyBtn, openLink);

  const codeArea = textarea('code', '', {
    rows: 3,
    placeholder: '粘贴浏览器跳转后的完整回调地址（http://localhost:...）或页面显示的授权码',
  });
  const expiryHint = element('p', '', 'muted cli-sub-expiry-hint');

  step2Box.append(
    element('h3', '第 1 步：在浏览器完成 Google OAuth 授权'),
    note('请打开下方链接并用需要接入的 Google 订阅账号完成授权。'),
    urlRow,
    copyFeedback,
    element('h3', '第 2 步：粘贴回调地址或授权码'),
    field('授权码 / 回调 URL', codeArea),
    expiryHint,
  );

  const footer = element('div', '', 'actions cli-sub-dialog-actions');
  const cancelBtn = button('取消', () => void cancelAndClose(), 'quiet');
  cancelBtn.type = 'button';
  const startBtn = button('生成登录链接', () => void startSession(), 'btn-primary');
  startBtn.type = 'button';
  startBtn.dataset.testid = 'cli-sub-start-login-btn';
  const completeBtn = button('完成登录', () => void completeSession(), 'btn-primary');
  completeBtn.type = 'submit';
  completeBtn.dataset.testid = 'cli-sub-complete-login-btn';
  completeBtn.hidden = true;
  footer.append(cancelBtn, startBtn, completeBtn);

  body.append(step1Box, step2Box);
  form.append(heading, body, errEl, statusEl, footer);
  dialog.append(form);
  document.body.append(dialog);

  const setBusy = (next, text = '') => {
    busy = next;
    startBtn.disabled = next;
    completeBtn.disabled = next;
    cancelBtn.disabled = next;
    closeX.disabled = next;
    statusEl.textContent = text;
  };

  async function cancelAndClose() {
    if (busy) return;
    if (activeSession?.session_id) {
      const sid = activeSession.session_id;
      activeSession = null;
      await api('/api/cli-subscriptions/login/cancel', 'POST', { session_id: sid }).catch(() => {});
    }
    dialog.close();
    dialog.remove();
  }

  async function startSession() {
    if (busy) return;
    errEl.textContent = '';
    setBusy(true, '正在启动无头 OAuth 会话并生成授权链接…');
    try {
      const payload = {
        cli: cliSelect.value || 'antigravity_cli',
        ...(labelInput.value.trim() ? { label: labelInput.value.trim() } : {}),
        ...(reauthAccount?.id ? { account_id: reauthAccount.id } : {}),
      };
      const started = await api('/api/cli-subscriptions/login/start', 'POST', payload);
      activeSession = started;
      authUrlInput.value = started.auth_url || '';
      openLink.href = started.auth_url || '#';
      expiryHint.textContent = started.expires_at ? `本次登录会话有效期至 ${timeText(started.expires_at)}。` : '';
      step1Intro.hidden = true;
      step2Box.hidden = false;
      startBtn.hidden = true;
      completeBtn.hidden = false;
      cliSelect.disabled = true;
      setBusy(false, '授权链接已生成，请在浏览器登录后粘贴回调地址或授权码。');
      codeArea.focus();
    } catch (err) {
      setBusy(false, '');
      errEl.textContent = cliSubscriptionErrorMessage(err);
    }
  }

  async function completeSession() {
    if (busy || !activeSession) return;
    errEl.textContent = '';
    const code = codeArea.value.trim();
    if (!code) {
      errEl.textContent = '请先粘贴浏览器回调地址或授权码。';
      codeArea.focus();
      return;
    }
    setBusy(true, '正在完成 OAuth 交换并拉取订阅额度与模型列表…');
    try {
      const res = await api('/api/cli-subscriptions/login/complete', 'POST', {
        session_id: activeSession.session_id,
        code,
        ...(labelInput.value.trim() ? { label: labelInput.value.trim() } : {}),
      });
      activeSession = null;
      dialog.close();
      dialog.remove();
      onCompleted?.(res.account);
    } catch (err) {
      setBusy(false, '');
      errEl.textContent = cliSubscriptionErrorMessage(err);
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (activeSession) void completeSession();
    else void startSession();
  });
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    void cancelAndClose();
  });
  dialog.showModal();
  if (!reauthAccount) labelInput.focus();
}

function cliSubscriptionAccountCard(account, state, redraw) {
  const cardEl = element('article', '', 'card cli-sub-card');
  cardEl.dataset.testid = 'cli-sub-card';
  cardEl.dataset.accountId = account.id;
  if (!account.enabled) cardEl.classList.add('cli-sub-card-disabled');

  const head = element('div', '', 'cli-sub-card-head');
  const titleWrap = element('div', '', 'cli-sub-card-title');
  const nameRow = element('div', '', 'cli-sub-name-row');

  const statusKey = !account.enabled ? 'disabled' : (account.status || 'active');
  const [statusLabel, statusTone] = cliSubscriptionStatusBadges[statusKey] || [statusKey, 'neutral'];

  if (state.renamingId === account.id) {
    const renameForm = document.createElement('form');
    renameForm.className = 'cli-sub-rename-form';
    const renameInput = input('rename_label', account.label || '', { maxLength: 80, required: true, 'aria-label': '账号别名' });
    const saveBtn = button('保存', null, 'btn-primary');
    saveBtn.type = 'submit';
    const cancelBtn = button('取消', () => { state.renamingId = null; redraw(); }, 'quiet');
    cancelBtn.type = 'button';
    renameForm.addEventListener('submit', async event => {
      event.preventDefault();
      const nextLabel = renameInput.value.trim();
      if (!nextLabel) return;
      saveBtn.disabled = true;
      try {
        const res = await api(`/api/cli-subscriptions/${account.id}`, 'PATCH', { label: nextLabel });
        state.replaceAccount(res.account);
        state.renamingId = null;
        state.setFeedback(`已重命名为「${res.account.label}」。`, false);
        redraw();
      } catch (err) {
        saveBtn.disabled = false;
        state.setFeedback(cliSubscriptionErrorMessage(err), true);
      }
    });
    renameForm.append(renameInput, saveBtn, cancelBtn);
    nameRow.append(renameForm);
  } else {
    nameRow.append(
      element('h3', account.label || account.email || account.id.slice(0, 12), 'cli-sub-label'),
      badge(cliSubscriptionDisplayName(account.cli), 'neutral'),
      badge(statusLabel, statusTone),
      ...(account.user_tier ? [badge(account.user_tier, 'info')] : []),
    );
  }

  const metaParts = [];
  if (account.email) metaParts.push(account.email);
  if (account.auth_method) metaParts.push(cliSubscriptionAuthMethodLabels[account.auth_method] || account.auth_method);
  if (account.usage_checked_at) metaParts.push(`额度更新于 ${timeText(account.usage_checked_at)}`);
  else if (account.updated_at) metaParts.push(`更新于 ${timeText(account.updated_at)}`);

  titleWrap.append(nameRow, element('p', metaParts.join(' · ') || '已保存 OAuth 凭据', 'muted cli-sub-meta'));

  const actions = element('div', '', 'actions cli-sub-card-actions');
  const busy = state.busyIds.has(account.id);

  const refreshBtn = button(busy ? '刷新中…' : '刷新额度', async () => {
    state.busyIds.add(account.id);
    redraw();
    try {
      const res = await api(`/api/cli-subscriptions/${account.id}/refresh`, 'POST', { force: true, include_models: true });
      state.replaceAccount(res.account);
      state.setFeedback(`已刷新「${res.account.label}」的剩余额度与可用模型。`, false);
    } catch (err) {
      state.setFeedback(`刷新「${account.label}」失败：${cliSubscriptionErrorMessage(err)}`, true);
    } finally {
      state.busyIds.delete(account.id);
      redraw();
    }
  }, 'quiet');
  refreshBtn.disabled = busy || !account.enabled;
  refreshBtn.dataset.action = 'refresh';

  const renameBtn = button('重命名', () => {
    state.renamingId = account.id;
    redraw();
  }, 'quiet');
  renameBtn.disabled = busy;
  renameBtn.dataset.action = 'rename';

  const toggleBtn = button(account.enabled ? '停用' : '启用', async () => {
    if (account.enabled) {
      const ok = await askConfirm({
        title: `停用订阅账号「${account.label}」？`,
        body: ['停用后将立即中断该账号的活跃中转会话，绑定此账号的新任务将拒绝启动，直到重新启用或切换其他账号。'],
        action: '确认停用',
      });
      if (!ok) return;
    }
    state.busyIds.add(account.id);
    redraw();
    try {
      const res = await api(`/api/cli-subscriptions/${account.id}`, 'PATCH', { enabled: !account.enabled });
      state.replaceAccount(res.account);
      state.setFeedback(res.account.enabled ? `已启用「${res.account.label}」。` : `已停用「${res.account.label}」。`, false);
    } catch (err) {
      state.setFeedback(cliSubscriptionErrorMessage(err), true);
    } finally {
      state.busyIds.delete(account.id);
      redraw();
    }
  }, 'quiet');
  toggleBtn.disabled = busy;
  toggleBtn.dataset.action = 'toggle';

  const reauthBtn = button('重新登录', () => {
    openCliSubscriptionLoginDialog({
      supportedClis: state.supportedClis,
      initialCli: account.cli,
      reauthAccount: account,
      onCompleted: updated => {
        state.replaceAccount(updated);
        state.setFeedback(`已重新授权订阅账号「${updated.label}」。`, false);
        redraw();
      },
    });
  }, 'quiet');
  reauthBtn.disabled = busy || !state.supportedClis.some(c => c.cli === account.cli && c.installed);
  reauthBtn.dataset.action = 'relogin';

  const deleteBtn = button('删除', async () => {
    const ok = await askConfirm({
      title: `删除订阅账号「${account.label}」？`,
      body: ['将彻底清除控制面数据库中密封保存的 OAuth 凭据，并立即中断正在使用该账号的中转连接。'],
      action: '确认删除',
    });
    if (!ok) return;
    state.busyIds.add(account.id);
    redraw();
    try {
      await api(`/api/cli-subscriptions/${account.id}`, 'DELETE', {});
      state.accounts = state.accounts.filter(item => item.id !== account.id);
      state.setFeedback(`已删除订阅账号「${account.label}」。`, false);
    } catch (err) {
      state.setFeedback(cliSubscriptionErrorMessage(err), true);
    } finally {
      state.busyIds.delete(account.id);
      redraw();
    }
  }, 'quiet destructive');
  deleteBtn.disabled = busy;
  deleteBtn.dataset.action = 'delete';

  actions.append(refreshBtn, renameBtn, toggleBtn, reauthBtn, deleteBtn);
  head.append(titleWrap, actions);
  cardEl.append(head);

  if (account.status_detail && account.status !== 'active') {
    const alertLine = element('p', account.status_detail, 'view-error cli-sub-status-detail');
    cardEl.append(alertLine);
  }

  cardEl.append(renderCliSubscriptionQuota(account, { compact: false }));

  const models = Array.isArray(account.models) ? account.models : [];
  if (models.length) {
    const fold = element('details', '', 'cli-sub-models-fold');
    const previewNames = models.slice(0, 3).map(m => m.display_name || m.id).join('、');
    fold.append(element('summary', `可用模型（${models.length} 个）：${previewNames}${models.length > 3 ? '…' : ''}`));
    const chips = element('div', '', 'cli-sub-model-chips');
    for (const m of models) {
      const chip = element('span', '', 'cli-sub-model-chip');
      const effortText = Array.isArray(m.efforts) && m.efforts.length ? ` · 档位 ${m.efforts.join('/')}` : '';
      chip.append(element('strong', m.display_name || m.id), element('span', effortText, 'muted'));
      chips.append(chip);
    }
    fold.append(chips);
    cardEl.append(fold);
  }

  return cardEl;
}

async function cliSubscriptionsSettingsPage(request) {
  const data = await api('/api/cli-subscriptions');
  const host = element('div', '', 'cli-sub-page');
  host.dataset.testid = 'cli-subscriptions-page';

  const state = {
    supportedClis: Array.isArray(data.supported_clis) ? data.supported_clis : [],
    accounts: Array.isArray(data.accounts) ? data.accounts : [],
    busyIds: new Set(),
    refreshingAll: false,
    renamingId: null,
    feedback: { text: '', error: false },
    replaceAccount(updated) {
      if (!updated?.id) return;
      const idx = state.accounts.findIndex(item => item.id === updated.id);
      if (idx >= 0) state.accounts[idx] = updated;
      else state.accounts.push(updated);
    },
    setFeedback(text, isError = false) {
      state.feedback = { text, error: isError };
      renderFeedback();
    },
  };

  const feedbackEl = element('p', '', 'cli-sub-feedback');
  feedbackEl.setAttribute('role', 'status');
  function renderFeedback() {
    if (!state.feedback.text) {
      feedbackEl.textContent = '';
      feedbackEl.hidden = true;
      return;
    }
    feedbackEl.hidden = false;
    feedbackEl.className = (state.feedback.error ? 'view-error' : 'view-success') + ' cli-sub-feedback';
    announceSave(feedbackEl, state.feedback.text, state.feedback.error);
  }

  function redraw() {
    if (request !== renderVersion) return;
    host.replaceChildren();

    const headerCard = settingsCard('CLI 订阅账号池', 'h2');
    headerCard.classList.add('cli-sub-header-card');
    headerCard.append(note('统一管理通过官方 CLI 无头登录接入的订阅账号。真实 OAuth 凭据仅经 AES-256-GCM 密封存放在控制面数据库，容器内只注入短时占位令牌并由控制面 UDS 中转转发，跨项目电脑与分布式计算节点安全复用。'));

    const cliStrip = element('div', '', 'cli-sub-cli-strip');
    for (const cliInfo of state.supportedClis) {
      const item = element('div', '', 'cli-sub-cli-item');
      item.append(
        element('strong', cliInfo.name || cliSubscriptionDisplayName(cliInfo.cli)),
        badge(cliInfo.installed ? `已安装${cliInfo.selected_version && cliInfo.selected_version !== 'custom' ? ' ' + cliInfo.selected_version : ''}` : '工具卷未安装', cliInfo.installed ? 'success' : 'warning'),
      );
      if (!cliInfo.installed) {
        const goTools = element('a', '前往工具卷安装 →', 'button-link quiet');
        goTools.href = '#/settings/computers?tab=tools';
        item.append(goTools);
      }
      cliStrip.append(item);
    }
    headerCard.append(cliStrip);

    const anyInstalled = state.supportedClis.some(item => item.installed);
    const enabledAccounts = state.accounts.filter(item => item.enabled);

    const toolbar = element('div', '', 'actions cli-sub-toolbar');
    const addBtn = button('+ 登录新订阅账号', () => {
      openCliSubscriptionLoginDialog({
        supportedClis: state.supportedClis,
        onCompleted: created => {
          state.replaceAccount(created);
          state.setFeedback(`已添加订阅账号「${created.label}」。`, false);
          redraw();
        },
      });
    }, 'btn-primary');
    addBtn.dataset.testid = 'cli-sub-add-btn';
    addBtn.disabled = !anyInstalled;

    const refreshAllBtn = button(state.refreshingAll ? '正在刷新全部额度…' : '刷新全部额度', async () => {
      if (state.refreshingAll || !enabledAccounts.length) return;
      state.refreshingAll = true;
      redraw();
      let okCount = 0;
      let failCount = 0;
      await Promise.allSettled(enabledAccounts.map(async acct => {
        state.busyIds.add(acct.id);
        try {
          const res = await api(`/api/cli-subscriptions/${acct.id}/refresh`, 'POST', { force: true, include_models: true });
          state.replaceAccount(res.account);
          okCount++;
        } catch {
          failCount++;
        } finally {
          state.busyIds.delete(acct.id);
        }
      }));
      state.refreshingAll = false;
      state.setFeedback(
        failCount === 0
          ? `已刷新全部 ${okCount} 个启用账号的剩余额度与模型清单。`
          : `刷新完成：成功 ${okCount} 个，失败 ${failCount} 个（可逐张卡片查看详情或重试）。`,
        failCount > 0,
      );
      redraw();
    }, 'quiet');
    refreshAllBtn.dataset.testid = 'cli-sub-refresh-all-btn';
    refreshAllBtn.disabled = state.refreshingAll || !enabledAccounts.length;

    toolbar.append(addBtn, refreshAllBtn);
    headerCard.append(toolbar);
    if (!anyInstalled) {
      headerCard.append(note('请先在「系统设置 → 工作电脑与工具 → Agent CLI 工具卷」安装 Antigravity CLI 后，再登录订阅账号。'));
    }
    renderFeedback();
    headerCard.append(feedbackEl);
    host.append(headerCard);

    if (!state.accounts.length) {
      const empty = consoleState(
        '尚未登录任何 CLI 订阅账号',
        '登录 Antigravity CLI 订阅账号后，即可查看各模型分组的 5 小时 / 每周剩余额度与重置时间，并在项目角色编辑器中绑定使用。',
      );
      empty.dataset.testid = 'cli-sub-empty';
      host.append(empty);
      return;
    }

    const list = element('div', '', 'cli-sub-list');
    list.dataset.testid = 'cli-sub-list';
    for (const account of state.accounts) {
      list.append(cliSubscriptionAccountCard(account, state, redraw));
    }
    host.append(list);
  }

  redraw();
  return [host];
}
