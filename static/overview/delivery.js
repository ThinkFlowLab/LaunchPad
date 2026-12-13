/* Delivery Efficiency & Quality Health Dashboard rendered in #/projects/<id>/overview/delivery */

const DELIVERY_STATUS_META = {
  healthy: ['健康', 'success'],
  attention: ['关注', 'warning'],
  breached: ['越线', 'danger'],
};

const DELIVERY_BACKFILL_META = {
  completed: ['历史基线已就绪', 'success'],
  running: ['正在回填历史基线', 'info'],
  paused: ['历史基线分批回填中', 'info'],
  pending: ['待回填 6 个月历史基线', ''],
  failed: ['历史回填异常', 'danger'],
  not_started: ['等待自动回填', ''],
};

const DELIVERY_BACKFILL_PAUSE_META = {
  rate_limited: ['回填已暂停（等待配额恢复）', 'warning'],
  permission: ['回填受阻（缺少 GitHub 读取权限）', 'danger'],
  retry_wait: ['回填等待重试（临时接口异常）', 'warning'],
  yielding: ['历史基线分批回填中', 'info'],
};

function resolveDeliveryBackfillPauseReason(bf) {
  if (!bf || bf.status !== 'paused') return null;
  if (bf.pause_reason && DELIVERY_BACKFILL_PAUSE_META[bf.pause_reason]) return bf.pause_reason;
  const err = typeof bf.last_error === 'string' ? bf.last_error.trim() : '';
  if (!err) return 'yielding';
  if (/^github_rate_limited\b|rate[\s_-]*limit|流控|限流|额度已用完/i.test(err)) return 'rate_limited';
  if (/^github_permission|^github_installation_|^github_token_missing|^github_repository_scope_changed|permission|权限|FORBIDDEN|INSUFFICIENT_SCOPES/i.test(err)) {
    return 'permission';
  }
  return 'retry_wait';
}

function resolveDeliveryBackfillMeta(bf) {
  const status = bf?.status || 'not_started';
  if (status === 'paused') {
    const reason = resolveDeliveryBackfillPauseReason(bf);
    return DELIVERY_BACKFILL_PAUSE_META[reason] || DELIVERY_BACKFILL_META.paused;
  }
  return DELIVERY_BACKFILL_META[status] || ['等待回填', ''];
}

const DELIVERY_OUTCOME_LABELS = {
  revert: '回滚 (Revert)',
  fix_forward: '回归修复 (Fix-forward)',
  incident_issue: '线上事故',
  nightly_regression: '定时回归失守',
  release_block: '发版阻塞',
};

const DELIVERY_CONFIDENCE_META = {
  deterministic: ['确定性归因', 'info'],
  inferred: ['自动推断 · 待核对', 'warning'],
  manual_confirmed: ['人工已确认', 'danger'],
  manual_dismissed: ['已驳回', ''],
};

function fmtDeliveryHours(hours) {
  if (hours == null || !Number.isFinite(Number(hours))) return '—';
  const v = Number(hours);
  if (v < 1) return `${Math.round(v * 60)} 分钟`;
  if (v >= 48) return `${(v / 24).toFixed(1)} 天 (${v.toFixed(1)}h)`;
  return `${v.toFixed(1)}h`;
}

function fmtDeliveryPct(pct) {
  if (pct == null || !Number.isFinite(Number(pct))) return '—';
  return `${Number(pct).toFixed(1)}%`;
}

function fmtDeliveryPermille(val) {
  if (val == null || !Number.isFinite(Number(val))) return '—';
  return `${Number(val).toFixed(1)}‰`;
}

function renderDeliveryTrendSvg(points) {
  const ns = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs = {}) => {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  };

  const list = Array.isArray(points) ? points.slice(-12) : [];
  const W = 560;
  const H = 176;
  const padL = 36;
  const padR = 36;
  const padT = 18;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const svg = svgEl('svg', {
    class: 'delivery-trend-svg',
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    'aria-label': '近周 PR 合入吞吐、P90 合入耗时与回滚趋势',
  });
  svg.dataset.testid = 'delivery-health-trend';

  if (!list.length || list.every(p => !p.merged_count)) {
    const txt = svgEl('text', { x: W / 2, y: H / 2, 'text-anchor': 'middle', class: 'delivery-trend-empty' });
    txt.textContent = '近 12 周尚无默认分支合入记录，待采集或回填完成后呈现趋势';
    svg.append(txt);
    return svg;
  }

  const maxMerged = Math.max(4, ...list.map(p => Number(p.merged_count || 0)));
  const maxHours = Math.max(24, ...list.map(p => Number(p.merge_p90_hours || p.merge_p50_hours || 0)));

  // Horizontal grid lines
  for (let i = 0; i <= 3; i++) {
    const y = padT + (plotH * i) / 3;
    svg.append(svgEl('line', { x1: padL, y1: y.toFixed(1), x2: W - padR, y2: y.toFixed(1), class: 'delivery-trend-grid' }));
    const hVal = Math.round(maxHours * (1 - i / 3));
    const lbl = svgEl('text', { x: W - padR + 4, y: (y + 3).toFixed(1), class: 'delivery-trend-axis' });
    lbl.textContent = `${hVal}h`;
    svg.append(lbl);
    const mVal = Math.round(maxMerged * (1 - i / 3));
    const mLbl = svgEl('text', { x: padL - 4, y: (y + 3).toFixed(1), 'text-anchor': 'end', class: 'delivery-trend-axis' });
    mLbl.textContent = String(mVal);
    svg.append(mLbl);
  }

  const step = list.length > 1 ? plotW / list.length : plotW;
  const barW = Math.max(8, Math.min(26, step * 0.45));
  const p50Pts = [];
  const p90Pts = [];

  list.forEach((pt, idx) => {
    const cx = padL + step * idx + step / 2;
    const merged = Number(pt.merged_count || 0);
    const barH = (merged / maxMerged) * plotH;
    if (barH > 0) {
      const rect = svgEl('rect', {
        x: (cx - barW / 2).toFixed(1),
        y: (padT + plotH - barH).toFixed(1),
        width: barW.toFixed(1),
        height: barH.toFixed(1),
        rx: 2,
        class: pt.reverts_count > 0 ? 'delivery-trend-bar is-revert' : 'delivery-trend-bar',
      });
      const title = svgEl('title');
      title.textContent = `${pt.week_start} 周：合入 ${merged} 个 PR，P50 ${fmtDeliveryHours(pt.merge_p50_hours)}，P90 ${fmtDeliveryHours(pt.merge_p90_hours)}，回滚 ${pt.reverts_count} 次`;
      rect.append(title);
      svg.append(rect);
    }

    if (pt.merge_p50_hours != null) {
      const y50 = padT + plotH - (Math.min(maxHours, Number(pt.merge_p50_hours)) / maxHours) * plotH;
      p50Pts.push([cx, y50, pt]);
    }
    if (pt.merge_p90_hours != null) {
      const y90 = padT + plotH - (Math.min(maxHours, Number(pt.merge_p90_hours)) / maxHours) * plotH;
      p90Pts.push([cx, y90, pt]);
    }

    if (idx === 0 || idx === list.length - 1 || idx % 2 === 0) {
      const xLbl = svgEl('text', { x: cx.toFixed(1), y: H - 8, 'text-anchor': 'middle', class: 'delivery-trend-axis' });
      xLbl.textContent = String(pt.week_start || '').slice(5);
      svg.append(xLbl);
    }
  });

  if (p90Pts.length >= 2) {
    svg.append(svgEl('polyline', {
      points: p90Pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' '),
      class: 'delivery-trend-line-p90',
    }));
  }
  if (p50Pts.length >= 2) {
    svg.append(svgEl('polyline', {
      points: p50Pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' '),
      class: 'delivery-trend-line-p50',
    }));
  }
  for (const [x, y, pt] of p90Pts) {
    const c = svgEl('circle', {
      cx: x.toFixed(1),
      cy: y.toFixed(1),
      r: pt.reverts_count > 0 ? 4 : 3,
      class: pt.reverts_count > 0 ? 'delivery-trend-dot is-revert' : 'delivery-trend-dot-p90',
    });
    const title = svgEl('title');
    title.textContent = `${pt.week_start} 周 P90：${fmtDeliveryHours(pt.merge_p90_hours)}`;
    c.append(title);
    svg.append(c);
  }
  return svg;
}

function createDeliveryHealthDashboard({ repositoryId, initialData, canConfigure, onRefreshed }) {
  const section = element('section', '', 'overview-card delivery-health-card');
  section.dataset.testid = 'delivery-health-dashboard';

  const dState = {
    window: initialData?.window || '7d',
    snapshot: initialData || null,
    timeseries: Array.isArray(initialData?.weekly_trend)
      ? initialData.weekly_trend
      : Array.isArray(initialData?.timeseries)
        ? initialData.timeseries
        : [],
    loading: false,
    error: null,
    feedback: null,
    showSettings: false,
    showAttributions: false,
    attributions: [],
    attributionsLoading: false,
    attributionsError: null,
    submitting: false,
  };

  async function loadWindow(win) {
    dState.window = win;
    dState.loading = true;
    dState.error = null;
    render();
    try {
      const res = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/pr-metrics/overview?window=${encodeURIComponent(win)}&include_timeseries=1`);
      dState.snapshot = res;
      if (Array.isArray(res.timeseries)) dState.timeseries = res.timeseries;
      dState.loading = false;
      render();
    } catch (err) {
      dState.loading = false;
      dState.error = err;
      render();
    }
  }

  async function loadAttributions() {
    dState.attributionsLoading = true;
    dState.attributionsError = null;
    render();
    try {
      const res = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/pr-metrics/attributions?limit=30`);
      dState.attributions = Array.isArray(res.attributions) ? res.attributions : [];
      dState.attributionsLoading = false;
      render();
    } catch (err) {
      dState.attributionsLoading = false;
      dState.attributionsError = err;
      render();
    }
  }

  async function reviewAttr(attrId, confidence) {
    if (dState.submitting) return;
    dState.submitting = true;
    dState.feedback = null;
    render();
    try {
      await api(`/api/repositories/${encodeURIComponent(repositoryId)}/pr-metrics/attributions/${encodeURIComponent(attrId)}`, 'PATCH', { confidence });
      dState.feedback = { tone: 'info', text: confidence === 'manual_confirmed' ? '已确认该归因并同步更新质量指标。' : '已驳回该归因并同步剔除统计。' };
      await Promise.all([loadWindow(dState.window), loadAttributions()]);
      if (typeof onRefreshed === 'function') onRefreshed();
    } catch (err) {
      dState.feedback = { tone: 'error', text: `更新归因失败：${readErrorText(err)}` };
    } finally {
      dState.submitting = false;
      render();
    }
  }

  async function saveSettings(patch) {
    if (dState.submitting) return;
    dState.submitting = true;
    dState.feedback = null;
    render();
    try {
      const res = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/pr-metrics/settings`, 'PATCH', patch);
      if (res.snapshot) dState.snapshot = res.snapshot;
      dState.showSettings = false;
      dState.feedback = { tone: 'info', text: '已保存交付健康指标阈值与定时回归配置。' };
      if (typeof onRefreshed === 'function') onRefreshed();
    } catch (err) {
      dState.feedback = { tone: 'error', text: `保存配置失败：${readErrorText(err)}` };
    } finally {
      dState.submitting = false;
      render();
    }
  }

  async function retryBackfill() {
    if (dState.submitting) return;
    dState.submitting = true;
    dState.feedback = null;
    render();
    try {
      await api(`/api/repositories/${encodeURIComponent(repositoryId)}/pr-metrics/backfill`, 'POST', { force: true });
      dState.feedback = { tone: 'info', text: '已触发历史基线重新回填，后台将以低配额方式自动执行。' };
      await loadWindow(dState.window);
      if (typeof onRefreshed === 'function') onRefreshed();
    } catch (err) {
      dState.feedback = { tone: 'error', text: `触发历史回填失败：${readErrorText(err)}` };
    } finally {
      dState.submitting = false;
      render();
    }
  }

  function renderSettingsForm(snap) {
    const s = snap.settings || {};
    const form = element('form', '', 'overview-inline-form delivery-settings-form');
    form.dataset.testid = 'delivery-settings-form';

    const grid = element('div', '', 'overview-settings-grid');
    const makeNum = (labelText, name, value, min, max, step = '1', placeholder = '') => {
      const lbl = element('label', labelText);
      const inp = document.createElement('input');
      inp.type = 'number';
      inp.name = name;
      inp.min = String(min);
      inp.max = String(max);
      inp.step = step;
      if (value != null && value !== '') inp.value = String(value);
      if (placeholder) inp.placeholder = placeholder;
      lbl.append(inp);
      return { lbl, inp };
    };

    const p90 = makeNum('合入 P90 目标（小时）', 'merge_p90_target_hours', s.merge_p90_target_hours ?? 72, 1, 720);
    const conflict = makeNum('开放冲突占比告警（%）', 'conflict_ratio_target_pct', s.conflict_ratio_target_pct ?? 20, 1, 100);
    const hrSla = makeNum('高风险滞留 SLA（小时）', 'high_risk_sla_hours', s.high_risk_sla_hours ?? 24, 1, 720);
    const ciRed = makeNum('主干红灯告警（小时）', 'main_ci_red_sla_hours', s.main_ci_red_sla_hours ?? 2, 0.25, 168, '0.25');
    const cadence = makeNum('发版周期（天，留空不设）', 'release_cadence_days', s.release_cadence_days ?? '', 1, 365, '1', '例如 14');

    const plannedLbl = element('label', '下个计划发版日（可选 YYYY-MM-DD）');
    const plannedInp = document.createElement('input');
    plannedInp.type = 'date';
    plannedInp.name = 'next_planned_release_at';
    if (s.next_planned_release_at) plannedInp.value = String(s.next_planned_release_at).slice(0, 10);
    plannedLbl.append(plannedInp);

    grid.append(p90.lbl, conflict.lbl, hrSla.lbl, ciRed.lbl, cadence.lbl, plannedLbl);

    const wfLbl = element('label', '关注的定时回归（Nightly）工作流路径（每行一条，首条为主回归，可选）');
    const wfTa = document.createElement('textarea');
    wfTa.rows = 3;
    wfTa.placeholder = '.github/workflows/nightly.yml';
    wfTa.value = (snap.nightly?.workflows || []).map(w => w.workflow_path).join('\n');
    wfLbl.append(wfTa);

    const patLbl = element('label', '自定义高风险路径正则（每行一条，可选）');
    const patTa = document.createElement('textarea');
    patTa.rows = 2;
    patTa.placeholder = '^src/billing/';
    patTa.value = (s.high_risk_patterns || []).join('\n');
    patLbl.append(patTa);

    const actions = element('div', '', 'overview-item-actions');
    const saveBtn = element('button', dState.submitting ? '保存中…' : '保存指标配置', 'btn-primary');
    saveBtn.type = 'submit';
    saveBtn.disabled = dState.submitting;
    const cancelBtn = button('取消', () => { dState.showSettings = false; render(); }, 'quiet');
    actions.append(saveBtn, cancelBtn);

    form.append(grid, wfLbl, patLbl, actions);
    form.addEventListener('submit', e => {
      e.preventDefault();
      const patch = {
        merge_p90_target_hours: Number(p90.inp.value || 72),
        conflict_ratio_target_pct: Number(conflict.inp.value || 20),
        high_risk_sla_hours: Number(hrSla.inp.value || 24),
        main_ci_red_sla_hours: Number(ciRed.inp.value || 2),
        release_cadence_days: cadence.inp.value.trim() ? Number(cadence.inp.value) : null,
        next_planned_release_at: plannedInp.value.trim() ? `${plannedInp.value.trim()}T00:00:00.000Z` : null,
        high_risk_patterns: patTa.value.split(/\r?\n/).map(v => v.trim()).filter(Boolean),
      };
      const wfLines = wfTa.value.split(/\r?\n/).map(v => v.trim()).filter(Boolean);
      if (wfLines.length) {
        patch.nightly_workflows = wfLines.map((workflow_path, idx) => ({
          workflow_path,
          is_primary: idx === 0,
          enabled: true,
        }));
      }
      void saveSettings(patch);
    });
    return form;
  }

  function renderAttributionsPanel() {
    const panel = element('div', '', 'delivery-attr-panel');
    panel.dataset.testid = 'delivery-attributions-panel';
    panel.append(element('h3', '合入后质量归因核对（回滚 / 回归修复 / 事故）', 'overview-card-title'));
    if (dState.attributionsLoading) {
      panel.append(element('p', '正在读取归因记录…', 'muted'));
      return panel;
    }
    if (dState.attributionsError) {
      const errP = element('p', `读取归因失败：${readErrorText(dState.attributionsError)}`, 'view-error');
      errP.setAttribute('role', 'alert');
      panel.append(errP);
      return panel;
    }
    if (!dState.attributions.length) {
      panel.append(element('p', '当前仓库暂无已记录的回滚或回归修复归因条目。', 'muted'));
      return panel;
    }
    const list = element('div', '', 'delivery-attr-list');
    for (const a of dState.attributions) {
      const row = element('div', '', 'delivery-attr-row');
      row.dataset.attributionId = a.id;
      const head = element('div', '', 'delivery-attr-head');
      head.append(
        element('strong', `PR #${a.target_pr_number}`),
        badge(DELIVERY_OUTCOME_LABELS[a.outcome_kind] || a.outcome_kind, a.outcome_kind === 'revert' ? 'danger' : 'warning'),
      );
      const [cLabel, cTone] = DELIVERY_CONFIDENCE_META[a.confidence] || [a.confidence, ''];
      head.append(badge(cLabel, cTone));
      if (a.evidence_ref) head.append(element('span', a.evidence_ref, 'muted'));
      row.append(head);
      if (a.reason) row.append(element('p', a.reason, 'delivery-attr-reason'));
      if (canConfigure && a.confidence !== 'deterministic') {
        const btns = element('div', '', 'overview-item-actions');
        if (a.confidence !== 'manual_confirmed') {
          const okBtn = button('确认归因', () => void reviewAttr(a.id, 'manual_confirmed'), 'quiet');
          okBtn.disabled = dState.submitting;
          okBtn.dataset.action = 'confirm-attribution';
          btns.append(okBtn);
        }
        if (a.confidence !== 'manual_dismissed') {
          const rejBtn = button('驳回', () => void reviewAttr(a.id, 'manual_dismissed'), 'quiet');
          rejBtn.disabled = dState.submitting;
          rejBtn.dataset.action = 'dismiss-attribution';
          btns.append(rejBtn);
        }
        if (btns.childElementCount) row.append(btns);
      }
      list.append(row);
    }
    panel.append(list);
    return panel;
  }

  function render() {
    const snap = dState.snapshot;
    if (!snap) {
      section.replaceChildren(consoleState('暂无交付健康数据', '等待 Webhook 实时采集或后台低配额回填完成。'));
      return;
    }

    const nodes = [];

    // Header row
    const head = element('div', '', 'overview-card-head delivery-head');
    const titleBox = element('div', '', 'delivery-title-box');
    titleBox.append(element('p', '实时客观指标 · Webhook 与历史回填自动计算', 'overview-eyebrow'));
    const titleWrap = element('div', '', 'delivery-title-wrap');
    titleWrap.append(element('h2', 'PR 交付效能与质量健康', 'overview-card-title'));
    const [stLabel, stTone] = DELIVERY_STATUS_META[snap.health_status] || ['健康', 'success'];
    const stBadge = badge(stLabel, stTone);
    stBadge.dataset.testid = 'delivery-health-status-badge';
    titleWrap.append(stBadge);
    titleWrap.append(element('span', `默认分支：${snap.default_branch}`, 'muted'));
    const bf = snap.backfill || null;
    const bfPauseReason = resolveDeliveryBackfillPauseReason(bf);
    const [bfLabel, bfTone] = resolveDeliveryBackfillMeta(bf);
    const bfBadge = badge(bfLabel + (bf?.scanned_prs ? ` (${bf.scanned_prs} PR)` : ''), bfTone);
    bfBadge.dataset.testid = 'delivery-backfill-badge';
    if (bf?.last_error) bfBadge.title = bf.last_error;
    titleWrap.append(bfBadge);
    titleBox.append(titleWrap);

    const ctrlWrap = element('div', '', 'delivery-controls');
    const winBar = element('div', '', 'overview-filter-bar');
    for (const [winKey, winLabel] of [['7d', '近 7 天'], ['30d', '近 30 天'], ['90d', '近 90 天']]) {
      const btn = button(winLabel, () => void loadWindow(winKey), 'quiet workbench-filter-pill');
      btn.setAttribute('aria-pressed', String(dState.window === winKey));
      btn.dataset.deliveryWindow = winKey;
      btn.disabled = dState.loading;
      winBar.append(btn);
    }
    ctrlWrap.append(winBar);

    const attrBtn = button(dState.showAttributions ? '收起归因核对' : '归因核对', () => {
      dState.showAttributions = !dState.showAttributions;
      if (dState.showAttributions) void loadAttributions();
      else render();
    }, 'quiet');
    attrBtn.dataset.testid = 'delivery-attributions-toggle';
    ctrlWrap.append(attrBtn);

    if (canConfigure) {
      const cfgBtn = button(dState.showSettings ? '收起配置' : '指标阈值与定时回归配置', () => {
        dState.showSettings = !dState.showSettings;
        render();
      }, 'quiet');
      cfgBtn.dataset.testid = 'delivery-settings-toggle';
      ctrlWrap.append(cfgBtn);
    }

    head.append(titleBox, ctrlWrap);
    nodes.push(head);

    if (dState.error) {
      const errP = element('p', `刷新交付健康指标失败：${readErrorText(dState.error)}`, 'view-error');
      errP.setAttribute('role', 'alert');
      nodes.push(errP);
    }
    if (dState.feedback) {
      const fb = element('p', dState.feedback.text, dState.feedback.tone === 'error' ? 'view-error' : 'overview-banner is-info');
      fb.setAttribute('role', dState.feedback.tone === 'error' ? 'alert' : 'status');
      nodes.push(fb);
    }

    if (dState.showSettings && canConfigure) nodes.push(renderSettingsForm(snap));
    if (dState.showAttributions) nodes.push(renderAttributionsPanel());

    if (bf && (bf.status === 'failed' || (bf.status === 'paused' && bfPauseReason !== 'yielding'))) {
      const isCritical = bf.status === 'failed' || bfPauseReason === 'permission';
      const notice = element('div', '', `delivery-breach-banner delivery-backfill-notice ${isCritical ? 'is-breached' : 'is-attention'}`);
      notice.dataset.testid = 'delivery-backfill-notice';
      const noticeHead = element('div', '', 'delivery-backfill-notice-head');
      noticeHead.append(element('strong', bfLabel));
      if (canConfigure) {
        const retryBtn = button('立即重试回填', () => void retryBackfill(), 'quiet');
        retryBtn.disabled = dState.submitting;
        retryBtn.dataset.testid = 'delivery-backfill-retry';
        noticeHead.append(retryBtn);
      }
      notice.append(noticeHead);
      if (bf.last_error) {
        notice.append(element('p', `原因：${bf.last_error}`, 'delivery-backfill-notice-detail'));
      }
      nodes.push(notice);
    }

    // Active Breaches & Attentions Banner
    if (Array.isArray(snap.breaches) && snap.breaches.length) {
      const banner = element('div', '', `delivery-breach-banner ${snap.health_status === 'breached' ? 'is-breached' : 'is-attention'}`);
      banner.dataset.testid = 'delivery-breach-banner';
      banner.append(element('strong', snap.health_status === 'breached' ? `当前存在 ${snap.breaches.filter(b => b.severity === 'breach').length} 项越线告警` : '质量关注提醒'));
      const ul = element('ul', '', 'delivery-breach-list');
      for (const b of snap.breaches) {
        const li = element('li', '');
        li.append(badge(b.label, b.severity === 'breach' ? 'danger' : 'warning'), ` ${b.detail}`);
        ul.append(li);
      }
      banner.append(ul);
      nodes.push(banner);
    }

    // Section 1: 3 Core Goals
    const goalsHead = element('div', '', 'delivery-section-head');
    goalsHead.append(element('h3', '核心交付目标（默认分支）', 'delivery-section-title'), element('span', '质量稳定、交付速度与定时回归/发版三类联合目标', 'delivery-kv-sub'));
    nodes.push(goalsHead);
    const goalsGrid = element('div', '', 'delivery-goals-grid');

    // Goal 1: Post-merge quality stability
    const q = snap.quality || {};
    const g1 = element('article', '', `delivery-metric-card${q.breached ? ' is-breached' : q.attention ? ' is-attention' : ''}`);
    g1.dataset.testid = 'delivery-goal-quality';
    const g1Head = element('div', '', 'delivery-metric-head');
    g1Head.append(
      element('h4', '1. 合入后质量稳定（默认分支）', 'delivery-metric-title'),
      badge(q.breached ? '越线' : q.attention ? '关注' : '稳定', q.breached ? 'danger' : q.attention ? 'warning' : 'success'),
    );
    const g1Grid = element('dl', '', 'delivery-kv-grid');
    const addKv = (dl, k, v, sub = '') => {
      const box = element('div', '', 'delivery-kv');
      box.append(element('dt', k), element('dd', v));
      if (sub) box.append(element('span', sub, 'delivery-kv-sub'));
      dl.append(box);
    };
    addKv(g1Grid, '近 7d 回滚率', fmtDeliveryPermille(q.reverts_7d_rate_per_1k), `回滚 ${q.reverts_7d_count ?? 0} 次 / ${q.merged_7d_default ?? 0} 合入`);
    addKv(g1Grid, '近 30d 回滚率', fmtDeliveryPermille(q.reverts_30d_rate_per_1k), `回滚 ${q.reverts_30d_count ?? 0} 次 / ${q.merged_30d_default ?? 0} 合入`);
    addKv(g1Grid, '近 30d 回归修复', `${q.fix_forward_30d_count ?? 0} 次`, `历史基线 ${fmtDeliveryPermille(q.baseline_revert_rate_per_1k)}`);
    g1.append(g1Head, g1Grid);

    // Goal 2: PR delivery speed & throughput
    const vel = snap.velocity || {};
    const g2 = element('article', '', `delivery-metric-card${vel.breached ? ' is-breached' : ''}`);
    g2.dataset.testid = 'delivery-goal-velocity';
    const g2Head = element('div', '', 'delivery-metric-head');
    g2Head.append(
      element('h4', '2. PR 交付速度与吞吐（默认分支）', 'delivery-metric-title'),
      badge(vel.breached ? `P90 超 ${vel.merge_p90_target_hours}h` : `目标 P90 ≤ ${vel.merge_p90_target_hours}h`, vel.breached ? 'danger' : 'success'),
    );
    const g2Grid = element('dl', '', 'delivery-kv-grid');
    addKv(g2Grid, '近 7d 合入总数', `${vel.merged_7d_count ?? 0} 个`, `窗口内 ${vel.merged_window_count ?? 0} 个`);
    addKv(g2Grid, '合入耗时 P50 / P90', `${fmtDeliveryHours(vel.merge_time_p50_hours)} / ${fmtDeliveryHours(vel.merge_time_p90_hours)}`, '7 天默认分支');
    addKv(g2Grid, '检视轮次 P95 / 等审批 P50', `${vel.review_rounds_p95 != null ? `${vel.review_rounds_p95} 轮` : '—'} / ${fmtDeliveryHours(vel.wait_for_approval_p50_hours)}`, '辅助过程观测');
    g2.append(g2Head, g2Grid);

    // Goal 3: Nightly regressions & release cadence
    const nt = snap.nightly || { workflows: [], breached: false, breached_count: 0 };
    const rel = snap.release || {};
    const g3Breached = Boolean(nt.breached || rel.breached);
    const g3 = element('article', '', `delivery-metric-card${g3Breached ? ' is-breached' : ''}`);
    g3.dataset.testid = 'delivery-goal-nightly-release';
    const g3Head = element('div', '', 'delivery-metric-head');
    g3Head.append(
      element('h4', '3. 定时回归（Nightly）与发版健康', 'delivery-metric-title'),
      badge(g3Breached ? '存在异常' : '正常', g3Breached ? 'danger' : 'success'),
    );
    const g3Body = element('div', '', 'delivery-nightly-body');
    if (Array.isArray(nt.workflows) && nt.workflows.length) {
      for (const wf of nt.workflows) {
        const wfRow = element('div', '', `delivery-nightly-row${wf.breached ? ' is-breached' : ''}`);
        const wfTop = element('div', '', 'delivery-nightly-top');
        wfTop.append(element('strong', wf.workflow_name));
        if (wf.is_primary) wfTop.append(badge('主回归', 'info'));
        if (wf.consecutive_failures_breached) wfTop.append(badge(`连红 ${wf.consecutive_failures} 次`, 'danger'));
        if (wf.stale_gap_breached) wfTop.append(badge('断跑 >36h', 'danger'));
        if (wf.under_run_7d_breached) wfTop.append(badge(`漏跑 ${wf.distinct_days_7d}/7 天`, 'danger'));
        if (!wf.breached) wfTop.append(badge('健康', 'success'));
        const wfSub = element(
          'p',
          `7d 通过率 ${fmtDeliveryPct(wf.pass_rate_7d)}（${wf.runs_7d_passed}/${wf.runs_7d_total}）· 7d 运行 ${wf.distinct_days_7d} 天 · 距上次 ${wf.hours_since_last_run != null ? fmtDeliveryHours(wf.hours_since_last_run) : '无记录'}`,
          'delivery-kv-sub',
        );
        wfRow.append(wfTop, wfSub);
        g3Body.append(wfRow);
      }
    } else {
      g3Body.append(element('p', '尚未发现或配置定时回归工作流（可在右上角配置或等待自动发现）。', 'delivery-kv-sub'));
    }
    const relLine = element('div', '', `delivery-release-row${rel.breached ? ' is-breached' : ''}`);
    const relText = rel.last_release_tag
      ? `最近发版 ${rel.last_release_tag}${rel.last_release_at ? `（${String(rel.last_release_at).slice(0, 10)}）` : ''}`
      : '暂无正式发版记录';
    const relCadence = rel.cadence_days
      ? ` · 计划周期 ${rel.cadence_days} 天${rel.overdue_days != null ? (rel.overdue_days > 0 ? ` · 延期 ${rel.overdue_days} 天` : ' · 按期') : ''}`
      : rel.next_planned_release_at
        ? ` · 计划发版日 ${String(rel.next_planned_release_at).slice(0, 10)}${rel.overdue_days > 0 ? ` · 延期 ${rel.overdue_days} 天` : ''}`
        : ' · 未配置发版周期';
    relLine.append(element('span', `${relText}${relCadence}`));
    if (rel.breached) relLine.append(badge(`延期超 ${rel.overdue_threshold_days} 天`, 'danger'));
    g3Body.append(relLine);
    g3.append(g3Head, g3Body);

    goalsGrid.append(g1, g2, g3);
    nodes.push(goalsGrid);

    // Section 2: 3 Real-Time Guardrails Strip
    const guardHead = element('div', '', 'delivery-section-head');
    guardHead.append(element('h3', '实时护栏（即时告警）', 'delivery-section-title'), element('span', '高风险 PR 滞留、开放合并冲突与默认分支 CI 红灯时长', 'delivery-kv-sub'));
    nodes.push(guardHead);
    const gr = snap.guardrails || {};
    const hr = gr.high_risk_stale || { count: 0, sla_hours: 24, breached: false, items: [] };
    const cf = gr.open_conflicts || { open_non_draft_count: 0, conflicted_count: 0, conflict_ratio_pct: 0, target_pct: 20, breached: false };
    const mc = gr.main_ci || { status: 'unknown', red_duration_hours: 0, sla_hours: 2, breached: false, failing_workflows: [] };

    const guardGrid = element('div', '', 'delivery-guardrails-grid');

    const gr1 = element('article', '', `delivery-guard-card${hr.breached ? ' is-breached' : ''}`);
    gr1.dataset.testid = 'delivery-guardrail-high-risk';
    gr1.append(
      element('div', '', 'delivery-metric-head'),
    );
    gr1.firstChild.append(
      element('h4', `护栏 1：高风险敏感 PR 滞留 >${hr.sla_hours}h`, 'delivery-metric-title'),
      badge(hr.breached ? `${hr.count} 个越线` : '0 个', hr.breached ? 'danger' : 'success'),
    );
    if (Array.isArray(hr.items) && hr.items.length) {
      const ul = element('ul', '', 'delivery-stale-list');
      for (const item of hr.items.slice(0, 4)) {
        const li = element('li', '');
        li.append(
          element('strong', `#${item.pr_number}`),
          ` ${item.title || ''}（已滞留 ${item.age_hours}h${item.high_risk_reasons?.length ? ` · ${item.high_risk_reasons[0]}` : ''}）`,
        );
        ul.append(li);
      }
      gr1.append(ul);
    } else {
      gr1.append(element('p', '当前无滞留超过阈值的高风险开放非草稿 PR。', 'delivery-kv-sub'));
    }
    gr1.append(consoleLink(`#/projects/${repositoryId}/overview/prs?filter=high_risk_stale`, '在 PR 进展中筛选查看 →'));

    const gr2 = element('article', '', `delivery-guard-card${cf.breached ? ' is-breached' : ''}`);
    gr2.dataset.testid = 'delivery-guardrail-conflicts';
    const gr2Head = element('div', '', 'delivery-metric-head');
    gr2Head.append(
      element('h4', '护栏 2：开放 PR 合并冲突占比', 'delivery-metric-title'),
      badge(`${cf.conflict_ratio_pct ?? 0}%`, cf.breached ? 'danger' : 'success'),
    );
    gr2.append(
      gr2Head,
      element('p', `冲突 ${cf.conflicted_count ?? 0} / 开放非草稿 ${cf.open_non_draft_count ?? 0}（越线阈值 > ${cf.target_pct ?? 20}%）`, 'delivery-kv-sub'),
      consoleLink(`#/projects/${repositoryId}/overview/prs?filter=conflicted`, '查看冲突 PR 清单 →'),
    );

    const gr3 = element('article', '', `delivery-guard-card${mc.breached ? ' is-breached' : mc.status === 'broken' ? ' is-attention' : ''}`);
    gr3.dataset.testid = 'delivery-guardrail-main-ci';
    const gr3Head = element('div', '', 'delivery-metric-head');
    const mcTone = mc.breached ? 'danger' : mc.status === 'broken' ? 'warning' : mc.status === 'healthy' ? 'success' : '';
    const mcText = mc.status === 'broken'
      ? `持续红灯 ${fmtDeliveryHours(mc.red_duration_hours)}`
      : mc.status === 'healthy' ? '绿灯正常' : '尚无记录';
    gr3Head.append(
      element('h4', `护栏 3：默认分支 CI 红灯时长`, 'delivery-metric-title'),
      badge(mcText, mcTone),
    );
    const mcDetail = mc.status === 'broken'
      ? `失败工作流：${(mc.failing_workflows || []).join('、') || '未知'}（告警阈值 > ${mc.sla_hours}h）`
      : mc.last_green_at
        ? `最近绿灯：${timestamp(mc.last_green_at) || mc.last_green_at}（告警阈值 > ${mc.sla_hours}h）`
        : `等待默认分支 ${snap.default_branch} CI 完成事件（告警阈值 > ${mc.sla_hours}h）`;
    gr3.append(gr3Head, element('p', mcDetail, 'delivery-kv-sub'));

    guardGrid.append(gr1, gr2, gr3);
    nodes.push(guardGrid);

    // Section 3: Objective Observation & Weekly Trend
    const obsSectionHead = element('div', '', 'delivery-section-head');
    obsSectionHead.append(element('h3', '客观观测与趋势', 'delivery-section-title'), element('span', '以下指标仅作客观观测参考，不设全平台硬门槛', 'delivery-kv-sub'));
    nodes.push(obsSectionHead);
    const fa = snap.formal_approval || {};
    const sz = snap.change_size_reference || {};
    const obsRow = element('div', '', 'delivery-observation-row');
    obsRow.dataset.testid = 'delivery-formal-approval-observation';
    const obsLeft = element('div', '', 'delivery-obs-box');
    const obsHead = element('div', '', 'delivery-metric-head');
    obsHead.append(
      element('h4', '默认分支非作者正式批准占比', 'delivery-metric-title'),
      badge('仅客观观测 · 不设硬指标', ''),
    );
    obsLeft.append(
      obsHead,
      element(
        'p',
        `近 7d 正式批准：${fmtDeliveryPct(fa.formal_approved_7d_rate_pct)}（${fa.formal_approved_7d_count ?? 0}/${fa.merged_7d_count ?? 0}） · 人类正式批准 ${fmtDeliveryPct(fa.human_approved_7d_rate_pct)}（${fa.human_approved_7d_count ?? 0}） · AI 正式批准 ${fmtDeliveryPct(fa.ai_approved_7d_rate_pct)}（${fa.ai_approved_7d_count ?? 0}）`,
        'delivery-obs-main',
      ),
      element('p', '口径：仅统计合入默认分支的 PR；仅计非作者提交的正式 APPROVED，严格排除 COMMENTED 与 DISMISSED。', 'delivery-kv-sub'),
    );

    const obsRight = element('div', '', 'delivery-obs-box');
    const szHead = element('div', '', 'delivery-metric-head');
    szHead.append(
      element('h4', 'PR 改动规模参考', 'delivery-metric-title'),
      badge('仅供分析 · 不设全平台硬门槛', ''),
    );
    obsRight.append(
      szHead,
      element(
        'p',
        `中位改动行数：${sz.median_changed_lines != null ? `${Math.round(sz.median_changed_lines)} 行` : '—'} · 超过 200 行占比：${fmtDeliveryPct(sz.over_200_lines_pct)} · 中位改动文件：${sz.median_changed_files != null ? `${sz.median_changed_files} 个` : '—'}`,
        'delivery-obs-main',
      ),
      element('p', '不同仓库大 PR 分布差异显著，不强制统一行数门禁。', 'delivery-kv-sub'),
    );
    obsRow.append(obsLeft, obsRight);
    nodes.push(obsRow);

    // Weekly Trend Chart
    const trendWrap = element('div', '', 'delivery-trend-wrap');
    const trendHead = element('div', '', 'delivery-metric-head');
    trendHead.append(
      element('h4', '近 12 周交付速度与质量趋势（默认分支）', 'delivery-metric-title'),
      element('span', '柱形：周合入数（红色表示该周出现回滚） · 实线：P90 耗时 · 虚线：P50 耗时', 'delivery-kv-sub'),
    );
    trendWrap.append(trendHead, renderDeliveryTrendSvg(dState.timeseries));
    nodes.push(trendWrap);

    section.replaceChildren(...nodes);
  }

  render();
  return {
    section,
    getWindow() {
      return dState.window;
    },
    update(nextData) {
      if (!nextData) return;
      dState.snapshot = nextData;
      if (nextData.window) dState.window = nextData.window;
      if (Array.isArray(nextData.weekly_trend)) dState.timeseries = nextData.weekly_trend;
      else if (Array.isArray(nextData.timeseries)) dState.timeseries = nextData.timeseries;
      render();
    },
  };
}

function createDeliveryMetricsTabController({
  repositoryId,
  container,
  alive,
  onRevoke,
  onDeliveryBadge,
}) {
  const tState = {
    data: null,
    loading: false,
    error: null,
    reqSeq: 0,
    dashboard: null,
  };

  function render() {
    if (!alive()) return;
    if (tState.loading && !tState.data) {
      container.replaceChildren(consoleState('正在读取交付效能与质量健康指标…', '正在加载默认分支合入速度、回滚率、定时回归、实时护栏与近 12 周趋势。', { tone: 'loading' }));
      return;
    }
    if (tState.error && !tState.data) {
      const box = element('div', '', 'overview-card');
      const errP = element('p', `交付指标暂时无法读取：${readErrorText(tState.error)}`, 'view-error');
      errP.setAttribute('role', 'alert');
      box.append(errP, button('重新加载交付指标', () => void loadFull(), 'quiet'));
      container.replaceChildren(box);
      return;
    }
    if (!tState.data) return;

    if (!tState.dashboard) {
      tState.dashboard = createDeliveryHealthDashboard({
        repositoryId,
        initialData: tState.data,
        canConfigure: Boolean(tState.data.permissions?.can_configure),
        onRefreshed: () => void loadFull(),
      });
    } else {
      tState.dashboard.update(tState.data);
    }
    if (container.firstChild !== tState.dashboard.section || container.childElementCount !== 1) {
      container.replaceChildren(tState.dashboard.section);
    }
  }

  async function loadFull() {
    const seq = ++tState.reqSeq;
    tState.loading = !tState.data;
    tState.error = null;
    if (!tState.data) render();
    try {
      const win = tState.dashboard?.getWindow?.() || '7d';
      const data = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/pr-metrics/overview?window=${encodeURIComponent(win)}&include_timeseries=1`);
      if (!alive() || seq !== tState.reqSeq) return;
      tState.data = data;
      tState.loading = false;
      tState.error = null;
      if (typeof onDeliveryBadge === 'function') onDeliveryBadge(data.health_status || 'healthy');
      render();
    } catch (err) {
      if (!alive() || seq !== tState.reqSeq) return;
      if (typeof onRevoke === 'function' && onRevoke(err)) return;
      tState.loading = false;
      tState.error = err;
      render();
    }
  }

  return {
    loadFull,
    destroy() {
      tState.reqSeq++;
    },
  };
}
