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

// #42 phase B: single-repo delivery observability UI. Everything here reads the existing
// /api/repositories/:id/pr-metrics/* endpoints and shares their metric definitions.
const DELIVERY_OBS_TREND_METRICS = [
  { key: 'throughput', label: 'PR 吞吐', unit: 'count', series: [{ field: 'merged_count', label: '合入' }, { field: 'opened_count', label: '新建' }] },
  { key: 'merge_time', label: '合入耗时 P50/P90', unit: 'hours', series: [{ field: 'merge_p50_hours', label: 'P50' }, { field: 'merge_p90_hours', label: 'P90' }] },
  { key: 'ttfr', label: '首次反馈 TTFR P50/P90', unit: 'hours', series: [{ field: 'ttfr_p50_hours', label: 'P50' }, { field: 'ttfr_p90_hours', label: 'P90' }] },
  { key: 'conflict', label: '冲突率', unit: 'pct', series: [{ field: 'conflict_ratio_pct', label: '开放冲突率' }, { field: 'ever_conflicted_rate_pct', label: '曾经冲突率' }] },
  { key: 'revert', label: '回退率（全部 PR）', unit: 'per_1k', series: [{ field: 'revert_rate_per_1k', label: '回退率（全部合入 PR）' }] },
  { key: 'bare_merge', label: '零审阅裸合率', unit: 'pct', series: [{ field: 'bare_merge_rate_pct', label: '裸合率' }] },
  { key: 'ci_pass', label: 'CI 首次通过率', unit: 'pct', series: [{ field: 'ci_first_pass_rate_pct', label: '首次通过率' }] },
  { key: 'ci_duration', label: 'CI 耗时 P50', unit: 'hours', series: [{ field: 'ci_duration_p50_hours', label: 'P50' }] },
  { key: 'issue_close', label: 'Issue 关闭周期 P50', unit: 'hours', series: [{ field: 'issue_close_p50_hours', label: 'P50' }] },
];
// Compare rows whose source metric is computed from the current snapshot only (definitions.ts
// historical_backfillable=false): both time windows return the same current value, so deltas are
// not meaningful across periods.
const DELIVERY_COMPARE_SNAPSHOT_ONLY = new Set([
  'open_conflict_rate',
  'ever_conflicted_rate',
  'conflict_resolutions',
  'ai_finding_resolution_rate',
  'ai_finding_dismissed_rate',
  'ci_first_pass_rate',
  'ci_rerun_waste_rate',
  'ci_duration',
]);
const DELIVERY_COMPARE_LABEL_OVERRIDES = {
  // Backend compare maps revert_rate to funnel.human.revert_rate_per_1k, while the timeseries
  // revert_rate_per_1k counts all merged PRs; label the difference explicitly.
  revert_rate: '回退率（仅人类 PR）',
};
const DELIVERY_WAITING_LABELS = { conflict: '等待解冲', author: '等待作者', ci: '等待 CI', review: '等待审阅' };
const DELIVERY_AGING_BUCKET_META = [
  ['lt_24h', '<24 小时'],
  ['d1_3', '1~3 天'],
  ['d3_7', '3~7 天'],
  ['gt_7d', '>7 天'],
];
const DELIVERY_DRILL_TITLES = {
  aging: '滞留 PR 明细下钻',
  conflict_hotspots: '冲突热点文件下钻',
  issues: 'Issue 生命周期下钻',
  ai_findings: 'AI 检视发现下钻',
  ci_runs: 'CI 门禁运行下钻',
  reverts: '回退与修复 PR 下钻',
  bot_vs_human: 'Bot vs 人类产出对照下钻',
};

function fmtDeliveryTimestamp(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function deliverySvgEl(tag, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function deliveryGithubUrl(fullName, kind, number) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(fullName || ''))) return null;
  if (!/^\d+$/.test(String(number))) return null;
  const segment = kind === 'issue' ? 'issues' : 'pull';
  return `https://github.com/${fullName}/${segment}/${number}`;
}

function deliveryGithubLink(fullName, kind, number, caption) {
  const url = deliveryGithubUrl(fullName, kind, number);
  const label = caption || `${kind === 'issue' ? 'Issue' : 'PR'} #${number}`;
  if (url) return link(url, label, 'delivery-drill-link');
  return element('span', label, 'delivery-drill-link');
}

function fmtDeliveryObsValue(value, unit) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const v = Number(value);
  if (unit === 'hours') return fmtDeliveryHours(v);
  if (unit === 'pct') return fmtDeliveryPct(v);
  if (unit === 'per_1k') return fmtDeliveryPermille(v);
  if (unit === 'rounds') return `${v.toFixed(1)} 轮`;
  if (unit === 'currency') return v.toFixed(2);
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function fmtDeliveryObsAxis(value, unit) {
  const v = Number(value);
  if (unit === 'pct') return `${Math.round(v)}%`;
  if (unit === 'per_1k') return `${Math.round(v)}‰`;
  if (unit === 'hours') return v >= 24 ? `${(v / 24).toFixed(1)}d` : `${Math.round(v)}h`;
  return String(Math.round(v));
}

function fmtDeliverySigned(value, unit, suffix = '') {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const v = Number(value);
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  const abs = Math.abs(v);
  const formatted = unit === 'count' || unit === 'rounds' ? abs.toFixed(1) : fmtDeliveryObsValue(abs, unit);
  return `${sign}${formatted}${suffix}`;
}

function deliveryCompareRanges(snap) {
  const sampledMs = Date.parse(String(snap?.sampled_at || ''));
  const endMs = Number.isFinite(sampledMs) ? sampledMs : Date.now();
  const dayMs = 86_400_000;
  // Use two adjacent, equal-length 7-day inclusive ranges ending on the snapshot day:
  // base = [day-13, day-7], compare = [day-6, day].
  const endDayMs = Math.floor(endMs / dayMs) * dayMs;
  const day = ms => new Date(ms).toISOString().slice(0, 10);
  return {
    base_from: day(endDayMs - 13 * dayMs),
    base_to: day(endDayMs - 7 * dayMs),
    compare_from: day(endDayMs - 6 * dayMs),
    compare_to: day(endDayMs),
  };
}

function deliveryIsoStart(dateValue) {
  const ms = Date.parse(`${dateValue}T00:00:00.000Z`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function deliveryIsoEnd(dateValue) {
  const ms = Date.parse(`${dateValue}T23:59:59.999Z`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function renderDeliveryObsTrendSvg(points, metricKey) {
  const meta = DELIVERY_OBS_TREND_METRICS.find(m => m.key === metricKey) || DELIVERY_OBS_TREND_METRICS[0];
  const list = Array.isArray(points) ? points.slice(-12) : [];
  const W = 560;
  const H = 176;
  const padL = 46;
  const padR = 16;
  const padT = 18;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const svg = deliverySvgEl('svg', {
    class: 'delivery-trend-svg delivery-obs-trend-svg',
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    'aria-label': `多指标趋势：${meta.label}`,
  });
  svg.dataset.testid = 'delivery-observability-trend';
  svg.dataset.metric = meta.key;

  const values = [];
  for (const pt of list) {
    for (const series of meta.series) {
      const raw = pt?.[series.field];
      if (raw != null && Number.isFinite(Number(raw))) values.push(Number(raw));
    }
  }
  if (!list.length || !values.length) {
    const empty = deliverySvgEl('text', { x: W / 2, y: H / 2, 'text-anchor': 'middle', class: 'delivery-trend-empty' });
    empty.textContent = `${meta.label}：已采集周内暂无数据`;
    svg.append(empty);
    return svg;
  }

  const minVal = Math.min(0, ...values);
  const maxVal = Math.max(...values, minVal + 1);
  const xOf = idx => (list.length > 1 ? padL + (plotW * idx) / (list.length - 1) : padL + plotW / 2);
  const yOf = val => padT + plotH - ((val - minVal) / (maxVal - minVal)) * plotH;

  for (let i = 0; i <= 3; i++) {
    const y = padT + (plotH * i) / 3;
    svg.append(deliverySvgEl('line', { x1: padL, y1: y.toFixed(1), x2: W - padR, y2: y.toFixed(1), class: 'delivery-trend-grid' }));
    const tick = deliverySvgEl('text', { x: padL - 6, y: (y + 3).toFixed(1), 'text-anchor': 'end', class: 'delivery-trend-axis' });
    tick.textContent = fmtDeliveryObsAxis(maxVal - ((maxVal - minVal) * i) / 3, meta.unit);
    svg.append(tick);
  }

  meta.series.forEach((series, seriesIdx) => {
    let d = '';
    let drawing = false;
    list.forEach((pt, idx) => {
      const raw = pt?.[series.field];
      if (raw == null || !Number.isFinite(Number(raw))) {
        drawing = false;
        return;
      }
      const x = xOf(idx).toFixed(1);
      const y = yOf(Number(raw)).toFixed(1);
      d += `${drawing ? ' L' : ' M'}${x} ${y}`;
      drawing = true;
      svg.append(deliverySvgEl('circle', { cx: x, cy: y, r: 3, class: `delivery-obs-dot delivery-obs-series-${seriesIdx}` }));
    });
    if (d) svg.append(deliverySvgEl('path', { d: d.trim(), class: `delivery-obs-line delivery-obs-series-${seriesIdx}${seriesIdx ? ' is-dashed' : ''}` }));
  });

  const labelIdx = list.length > 1 ? [0, Math.floor((list.length - 1) / 2), list.length - 1] : [0];
  for (const idx of new Set(labelIdx)) {
    const text = deliverySvgEl('text', { x: xOf(idx).toFixed(1), y: H - 8, 'text-anchor': 'middle', class: 'delivery-trend-axis' });
    text.textContent = String(list[idx]?.week_start || '').slice(5);
    svg.append(text);
  }
  return svg;
}

function renderDeliveryDwellFunnel(obs) {
  const dwell = obs.dwell || {};
  const ttfr = dwell.ttfr || {};
  const reviewRounds = dwell.review_rounds || {};
  const stages = [
    {
      key: 'draft_to_ready',
      label: '① Draft → Ready',
      summary: dwell.draft_to_ready || {},
      detail: '草稿阶段停留时长',
    },
    {
      key: 'ttfr',
      label: '② Ready → 首次有效反馈（TTFR）',
      summary: ttfr,
      detail: `30 分钟内 ${fmtDeliveryPct(ttfr.within_30m_pct)} · 1 小时内 ${fmtDeliveryPct(ttfr.within_1h_pct)} · 工作时段 P50 ${fmtDeliveryHours(ttfr.working_hours?.p50_hours)} · 非工作时段 P50 ${fmtDeliveryHours(ttfr.non_working_hours?.p50_hours)}`,
    },
    {
      key: 'review_to_approval',
      label: '③ 首次反馈 → 正式批准',
      summary: dwell.review_to_approval || {},
      detail: `检视往返轮次 P50 ${reviewRounds.p50 ?? '—'} / P95 ${reviewRounds.p95 ?? '—'} · 变更请求比例 ${fmtDeliveryPct(dwell.changes_requested_rate_pct)}`,
    },
    {
      key: 'approval_to_merge',
      label: '④ 获批 → 合入',
      summary: dwell.approval_to_merge || {},
      detail: '获批后等待 CI、合并队列与解冲',
    },
  ];
  const maxP50 = Math.max(1, ...stages.map(stage => Number(stage.summary.p50_hours || 0)));
  const wrap = element('div', '', 'delivery-dwell-funnel');
  wrap.dataset.testid = 'delivery-dwell-funnel';
  for (const stage of stages) {
    const card = element('article', '', 'delivery-dwell-stage');
    card.dataset.stage = stage.key;
    card.dataset.testid = `delivery-dwell-stage-${stage.key}`;
    const samples = Number(stage.summary.samples || 0);
    const barWidth = stage.summary.p50_hours != null ? Math.max(2, Math.min(160, (Number(stage.summary.p50_hours) / maxP50) * 160)) : 0;
    const bar = deliverySvgEl('svg', { viewBox: '0 0 160 10', class: 'delivery-funnel-svg', role: 'img', 'aria-label': `${stage.label} P50 相对耗时` });
    bar.append(
      deliverySvgEl('rect', { x: 0, y: 1, width: 160, height: 8, rx: 4, class: 'delivery-funnel-track' }),
      ...(barWidth > 0 ? [deliverySvgEl('rect', { x: 0, y: 1, width: barWidth.toFixed(1), height: 8, rx: 4, class: 'delivery-funnel-bar' })] : []),
    );
    card.append(
      element('strong', stage.label, 'delivery-dwell-label'),
      element('p', `P50 ${fmtDeliveryHours(stage.summary.p50_hours)} · P90 ${fmtDeliveryHours(stage.summary.p90_hours)} · 样本 ${samples}`, 'delivery-obs-main'),
      bar,
      element('p', stage.detail, 'delivery-kv-sub'),
    );
    wrap.append(card);
  }
  wrap.append(element(
    'p',
    `Ready → 合入总耗时 P50 ${fmtDeliveryHours(dwell.ready_to_merge?.p50_hours)} / P90 ${fmtDeliveryHours(dwell.ready_to_merge?.p90_hours)} · 样本 ${dwell.ready_to_merge?.samples ?? 0}；四段耗时仅作过程观测，不改变健康阈值。`,
    'delivery-kv-sub',
  ));
  return wrap;
}

function deliveryAgingPanel(obs, snap, state, onDrill) {
  const wip = obs.wip || {};
  const panel = element('article', '', 'delivery-obs-panel');
  panel.dataset.testid = 'delivery-aging-buckets';
  panel.append(element('h4', '开放 PR 老化分桶', 'delivery-metric-title'));
  panel.append(element(
    'p',
    `当前开放 ${wip.open_total ?? 0}（草稿 ${wip.draft ?? 0} / 非草稿 ${wip.non_draft ?? 0}）· 等审阅 ${wip.waiting_review ?? 0} · 等作者 ${wip.waiting_author ?? 0} · 等 CI ${wip.waiting_ci ?? 0} · 有冲突 ${wip.conflicted ?? 0}`,
    'delivery-kv-sub',
  ));
  const buckets = wip.aging_buckets || {};
  const maxBucket = Math.max(1, ...DELIVERY_AGING_BUCKET_META.map(([key]) => Number(buckets[key] || 0)));
  const bucketWrap = element('div', '', 'delivery-aging-rows');
  for (const [key, label] of DELIVERY_AGING_BUCKET_META) {
    const count = Number(buckets[key] || 0);
    const row = element('div', '', 'delivery-aging-row');
    row.dataset.bucket = key;
    const bar = deliverySvgEl('svg', { viewBox: '0 0 140 10', class: 'delivery-aging-svg', role: 'img', 'aria-label': `${label} ${count} 个 PR` });
    bar.append(
      deliverySvgEl('rect', { x: 0, y: 1, width: 140, height: 8, rx: 4, class: 'delivery-aging-track' }),
      deliverySvgEl('rect', { x: 0, y: 1, width: Math.max(count ? 2 : 0, (count / maxBucket) * 140).toFixed(1), height: 8, rx: 4, class: 'delivery-aging-bar' }),
    );
    row.append(element('span', label, 'delivery-aging-label'), element('strong', String(count), 'delivery-aging-count'), bar);
    bucketWrap.append(row);
  }
  panel.append(bucketWrap);

  const oldest = Array.isArray(wip.oldest) ? wip.oldest.slice(0, 5) : [];
  if (oldest.length) {
    const list = element('ul', '', 'delivery-drill-list delivery-aging-oldest');
    list.dataset.testid = 'delivery-aging-oldest';
    for (const item of oldest) {
      const row = element('li', '', 'delivery-drill-row');
      row.dataset.prNumber = String(item.pr_number);
      const waiting = DELIVERY_WAITING_LABELS[item.waiting_on] || item.waiting_on || '等待处理';
      row.append(
        deliveryGithubLink(snap?.full_name, 'pr', item.pr_number, `PR #${item.pr_number}`),
        element('span', ` ${item.title || ''}`, 'delivery-drill-title'),
        badge(Number(item.mergeable_state === 'dirty') ? '有合并冲突 · 等待解冲' : waiting, item.mergeable_state === 'dirty' ? 'danger' : 'warning'),
        element('span', ` 滞留 ${fmtDeliveryHours(item.age_hours)} · 轮次 ${item.review_rounds ?? 0}${item.is_draft ? ' · 草稿' : ''}${item.is_bot_pr ? ' · Bot PR' : ''}`, 'delivery-kv-sub'),
      );
      list.append(row);
    }
    panel.append(list);
  } else {
    panel.append(element('p', '当前没有开放 PR 滞留记录。', 'delivery-kv-sub'));
  }

  const actions = element('div', '', 'overview-item-actions');
  const agingBtn = button(state.drill?.kind === 'aging' && state.drill?.loading ? '正在下钻…' : '下钻滞留 PR 明细', () => onDrill('aging'), 'quiet');
  agingBtn.dataset.testid = 'delivery-drill-aging';
  agingBtn.disabled = Boolean(state.drill?.loading);
  const issueBtn = button(state.drill?.kind === 'issues' && state.drill?.loading ? '正在下钻…' : '下钻 Issue 生命周期', () => onDrill('issues'), 'quiet');
  issueBtn.dataset.testid = 'delivery-drill-issues';
  issueBtn.disabled = Boolean(state.drill?.loading);
  const prLink = consoleLink(`#/projects/${encodeURIComponent(String(snap?.repository_id || ''))}/overview/prs`, '在 Issue 与 PR 中查看 →');
  actions.append(agingBtn, issueBtn, prLink);
  panel.append(actions);
  return panel;
}

function deliveryHotspotPanel(obs, state, onDrill) {
  const conflicts = obs.conflicts || {};
  const panel = element('article', '', 'delivery-obs-panel');
  panel.dataset.testid = 'delivery-conflict-hotspots';
  panel.append(element('h4', '冲突热点文件 Top N', 'delivery-metric-title'));
  panel.append(element(
    'p',
    `开放冲突率 ${fmtDeliveryPct(conflicts.open_conflict_ratio_pct)}（${conflicts.conflicted ?? 0}/${conflicts.open_non_draft ?? 0}）· 合入前曾经冲突率 ${fmtDeliveryPct(conflicts.ever_conflicted_rate_pct)}（样本 ${conflicts.ever_conflicted_merged_samples ?? 0}）· 单 PR 解冲次数 P50 ${conflicts.resolution_count?.p50 ?? '—'} / P90 ${conflicts.resolution_count?.p90 ?? '—'}`,
    'delivery-kv-sub',
  ));
  const hotspots = Array.isArray(conflicts.hotspots) ? conflicts.hotspots : [];
  if (!conflicts.hotspots_available) {
    panel.append(element('p', '尚未采集到 PR 文件路径明细，热点文件排行待采集后展示。', 'delivery-kv-sub'));
  } else if (!hotspots.length) {
    panel.append(element('p', '当前窗口内暂无冲突热点文件记录。', 'delivery-kv-sub'));
  } else {
    const table = element('table', '', 'delivery-hotspot-table');
    table.dataset.testid = 'delivery-hotspot-table';
    const head = element('thead', '');
    const headRow = element('tr', '');
    for (const caption of ['文件路径', '涉及 PR', '并发 PR', '曾冲突 PR']) headRow.append(element('th', caption));
    head.append(headRow);
    const body = element('tbody', '');
    for (const item of hotspots) {
      const row = element('tr', '');
      row.dataset.path = String(item.path || '');
      row.append(
        element('td', String(item.path || ''), 'delivery-hotspot-path'),
        element('td', String(item.pr_count ?? 0)),
        element('td', String(item.concurrent_pr_count ?? 0)),
        element('td', String(item.conflicted_pr_count ?? 0)),
      );
      body.append(row);
    }
    table.append(head, body);
    const wrap = element('div', '', 'delivery-table-wrap');
    wrap.append(table);
    panel.append(wrap);
  }
  const actions = element('div', '', 'overview-item-actions');
  const hotspotBtn = button(state.drill?.kind === 'conflict_hotspots' && state.drill?.loading ? '正在下钻…' : '下钻热点文件明细', () => onDrill('conflict_hotspots'), 'quiet');
  hotspotBtn.dataset.testid = 'delivery-drill-hotspots';
  hotspotBtn.disabled = Boolean(state.drill?.loading);
  actions.append(hotspotBtn);
  panel.append(actions);
  return panel;
}

function deliveryComparePanel(state, onCompare) {
  const panel = element('div', '', 'delivery-obs-panel delivery-compare-panel');
  panel.dataset.testid = 'delivery-compare-panel';
  panel.append(element('h4', 'Before / After 时段对比', 'delivery-metric-title'));
  panel.append(element('p', '选择基准时段与对比时段，输出同一口径下关键指标的绝对值与变化幅度（默认对比近 7 天与之前 7 天）。', 'delivery-kv-sub'));
  const ranges = state.compareRanges || {};
  const form = element('form', '', 'delivery-compare-form');
  form.dataset.testid = 'delivery-compare-form';
  const makeDate = (labelText, name, value) => {
    const label = element('label', labelText);
    const input = document.createElement('input');
    input.type = 'date';
    input.name = name;
    input.dataset.testid = `delivery-compare-${name}`;
    if (value) input.value = value;
    label.append(input);
    return label;
  };
  form.append(
    makeDate('基准开始', 'base_from', ranges.base_from),
    makeDate('基准结束', 'base_to', ranges.base_to),
    makeDate('对比开始', 'compare_from', ranges.compare_from),
    makeDate('对比结束', 'compare_to', ranges.compare_to),
  );
  const actions = element('div', '', 'overview-item-actions');
  const submit = element('button', state.compareLoading ? '正在对比…' : '生成时段对比', 'btn-secondary');
  submit.type = 'submit';
  submit.disabled = Boolean(state.compareLoading);
  submit.dataset.testid = 'delivery-compare-submit';
  actions.append(submit);
  form.append(actions);
  form.addEventListener('submit', event => {
    event.preventDefault();
    onCompare({
      base_from: form.querySelector('[data-testid=delivery-compare-base_from]').value,
      base_to: form.querySelector('[data-testid=delivery-compare-base_to]').value,
      compare_from: form.querySelector('[data-testid=delivery-compare-compare_from]').value,
      compare_to: form.querySelector('[data-testid=delivery-compare-compare_to]').value,
    });
  });
  panel.append(form);

  if (state.compareLoading) {
    panel.append(element('p', '正在计算前后时段对比…', 'muted'));
  } else if (state.compareError) {
    const err = element('p', state.compareError, 'view-error');
    err.setAttribute('role', 'alert');
    panel.append(err);
  } else if (state.compareResult) {
    const result = state.compareResult;
    const rows = Array.isArray(result.rows) ? result.rows : [];
    panel.append(element(
      'p',
      `基准 ${String(result.base?.from || '').slice(0, 10)} ~ ${String(result.base?.to || '').slice(0, 10)} · 对比 ${String(result.compare?.from || '').slice(0, 10)} ~ ${String(result.compare?.to || '').slice(0, 10)} · 定义版本 ${result.definitions_version || '—'}`,
      'delivery-kv-sub',
    ));
    if (!rows.length) {
      panel.append(element('p', '所选时段内暂无可对比指标。', 'delivery-kv-sub'));
    } else {
      const table = element('table', '', 'delivery-compare-table');
      table.dataset.testid = 'delivery-compare-table';
      const head = element('thead', '');
      const headRow = element('tr', '');
      for (const label of ['指标', '基准', '对比', '变化', '变化幅度']) headRow.append(element('th', label));
      head.append(headRow);
      const body = element('tbody', '');
      let hasSnapshotOnly = false;
      let hasRevertRow = false;
      for (const row of rows) {
        const snapshotOnly = DELIVERY_COMPARE_SNAPSHOT_ONLY.has(row.id);
        if (snapshotOnly) hasSnapshotOnly = true;
        if (row.id === 'revert_rate') hasRevertRow = true;
        const label = DELIVERY_COMPARE_LABEL_OVERRIDES[row.id] || row.label || row.id;
        const tr = element('tr', '');
        tr.dataset.metricId = row.id;
        if (snapshotOnly) tr.dataset.snapshotOnly = 'true';
        const relative = row.relative_delta_pct == null
          ? '—'
          : `${Number(row.relative_delta_pct) > 0 ? '+' : ''}${Number(row.relative_delta_pct).toFixed(1)}%`;
        tr.append(
          element('td', snapshotOnly ? `${label}（当前快照）` : label),
          element('td', fmtDeliveryObsValue(row.base, row.unit)),
          element('td', fmtDeliveryObsValue(row.compare, row.unit)),
          element('td', snapshotOnly ? '—' : fmtDeliverySigned(row.absolute_delta, row.unit)),
          element('td', snapshotOnly ? '当前快照不可比' : relative),
        );
        body.append(tr);
      }
      table.append(head, body);
      const wrap = element('div', '', 'delivery-table-wrap');
      wrap.append(table);
      panel.append(wrap);
      if (hasSnapshotOnly) {
        panel.append(element('p', '标注「当前快照」的指标由当前数据计算，不随所选历史时段变化，不展示时段变化值。', 'delivery-kv-sub'));
      }
      if (hasRevertRow) {
        panel.append(element('p', '趋势图中的「回退率（全部 PR）」统计全部合入 PR；对比表中的「回退率（仅人类 PR）」仅统计人类 PR，二者口径不同，不可直接比较。', 'delivery-kv-sub'));
      }
    }
  } else {
    panel.append(element('p', '尚未生成对比，选择日期后点击「生成时段对比」。', 'delivery-kv-sub'));
  }
  return panel;
}

function deliveryDrillLinkCell(fullName, kind, number, caption) {
  const td = element('td', '');
  td.append(deliveryGithubLink(fullName, kind, number, caption));
  return td;
}

function deliveryDrillTable(testid, captions, rows) {
  const table = element('table', '', 'delivery-drill-table');
  if (testid) table.dataset.testid = testid;
  const head = element('thead', '');
  const headRow = element('tr', '');
  for (const caption of captions) headRow.append(element('th', caption));
  head.append(headRow);
  const body = element('tbody', '');
  for (const row of rows) body.append(row);
  table.append(head, body);
  const wrap = element('div', '', 'delivery-table-wrap');
  wrap.append(table);
  return wrap;
}

function deliveryStateLabel(state) {
  return state === 'merged' ? '已合入' : state === 'open' ? '开放' : state === 'closed' ? '已关闭' : String(state || '—');
}

function deliveryBotVsHumanTable(funnel) {
  const human = funnel && funnel.human;
  const bot = funnel && funnel.bot;
  if (!human && !bot) return null;
  const rows = [];
  for (const [kind, label, item] of [['human', '人类', human], ['bot', 'Bot', bot]]) {
    if (!item) continue;
    const row = element('tr', '');
    row.dataset.authorKind = kind;
    row.append(
      element('td', label, 'delivery-drill-title'),
      element('td', String(item.prs ?? 0)),
      element('td', fmtDeliveryPct(item.share_pct)),
      element('td', String(item.merged ?? 0)),
      element('td', String(item.closed_unmerged ?? 0)),
      element('td', fmtDeliveryPct(item.adoption_rate_pct)),
      element('td', fmtDeliveryPct(item.multi_round_adoption_rate_pct)),
      element('td', fmtDeliveryPermille(item.revert_rate_per_1k)),
      element('td', item.median_changed_lines == null ? '—' : `${Math.round(Number(item.median_changed_lines))} 行`),
    );
    rows.push(row);
  }
  return deliveryDrillTable(
    'delivery-bot-human-table',
    ['作者类型', 'PR 数', '占比', '合入', '关闭未合入', '采纳率', '多轮采纳率', '回退率', '中位改动行数'],
    rows,
  );
}

function deliveryBotVsHumanPanel(obs, state, onDrill) {
  const panel = element('article', '', 'delivery-obs-panel');
  panel.dataset.testid = 'delivery-bot-human-comparison';
  panel.append(
    element('h4', 'Bot vs 人类产出对照', 'delivery-metric-title'),
    element('p', '按作者类型拆分窗口内 PR 产出、采纳、回退与改动规模；仅含分组计数与比率，不含作者登录名。', 'delivery-kv-sub'),
  );
  const table = deliveryBotVsHumanTable(obs.funnel || {});
  if (table) panel.append(table);
  else panel.append(element('p', '当前窗口暂无 Bot 与人类产出对照数据。', 'delivery-kv-sub'));
  const actions = element('div', '', 'overview-item-actions');
  const drillBtn = button(state.drill?.kind === 'bot_vs_human' && state.drill?.loading ? '正在下钻…' : '下钻 Bot vs 人类明细', () => onDrill('bot_vs_human'), 'quiet');
  drillBtn.dataset.testid = 'delivery-drill-bot-vs-human';
  drillBtn.disabled = Boolean(state.drill?.loading);
  actions.append(drillBtn);
  panel.append(actions);
  return panel;
}

function deliveryAiReviewPanel(obs, state, onDrill) {
  const ai = obs.ai_review || {};
  const panel = element('article', '', 'delivery-obs-panel');
  panel.dataset.testid = 'delivery-ai-review-observation';
  panel.append(element('h4', 'AI 检视与采纳观测', 'delivery-metric-title'));
  if (ai.available === false) {
    panel.append(element('p', '尚未采集到 AI 检视发现明细，待采集或历史回填完成后展示。', 'delivery-kv-sub'));
  } else {
    panel.append(element(
      'p',
      `发现 ${ai.findings_total ?? 0} 条（必须修复 ${ai.must_fix_total ?? 0}） · 已解决 ${ai.resolved_total ?? 0}（必须修复已解决 ${ai.must_fix_resolved_total ?? 0}） · 已驳回 ${ai.dismissed_total ?? 0} · 平均每 PR 阻断 ${ai.avg_blocking_per_pr ?? '—'} 条 · 覆盖合入 PR ${ai.merged_context_prs ?? 0}`,
      'delivery-obs-main',
    ));
    panel.append(element(
      'p',
      `解决率 ${fmtDeliveryPct(ai.resolution_rate_pct)} · 必须修复解决率 ${fmtDeliveryPct(ai.must_fix_resolution_rate_pct)} · 驳回率 ${fmtDeliveryPct(ai.dismissed_rate_pct)}`,
      'delivery-kv-sub',
    ));
  }
  const actions = element('div', '', 'overview-item-actions');
  const drillBtn = button(state.drill?.kind === 'ai_findings' && state.drill?.loading ? '正在下钻…' : '下钻 AI 检视发现', () => onDrill('ai_findings'), 'quiet');
  drillBtn.dataset.testid = 'delivery-drill-ai-findings';
  drillBtn.disabled = Boolean(state.drill?.loading);
  actions.append(drillBtn);
  panel.append(actions);
  return panel;
}

function deliveryCiGatePanel(obs, state, onDrill) {
  const ci = obs.ci_gate || {};
  const panel = element('article', '', 'delivery-obs-panel');
  panel.dataset.testid = 'delivery-ci-gate-observation';
  panel.append(element('h4', 'PR 门禁 CI 观测', 'delivery-metric-title'));
  if (ci.available === false) {
    panel.append(element('p', '尚未采集到 PR 门禁 CI 运行明细，待采集或历史回填完成后展示。', 'delivery-kv-sub'));
  } else {
    const duration = ci.duration || {};
    panel.append(element(
      'p',
      `首次通过率 ${fmtDeliveryPct(ci.first_pass_rate_pct)} · 重跑浪费率 ${fmtDeliveryPct(ci.rerun_waste_rate_pct)} · 运行 ${ci.runs ?? 0} 次 · 耗时 P50 ${fmtDeliveryHours(duration.p50_hours)} / P90 ${fmtDeliveryHours(duration.p90_hours)}`,
      'delivery-obs-main',
    ));
    panel.append(element(
      'p',
      `排队退出率 ${ci.queue_exit_available === false ? '暂不可用' : fmtDeliveryPct(ci.queue_exit_rate_pct)}`,
      'delivery-kv-sub',
    ));
  }
  const actions = element('div', '', 'overview-item-actions');
  const drillBtn = button(state.drill?.kind === 'ci_runs' && state.drill?.loading ? '正在下钻…' : '下钻 CI 门禁运行', () => onDrill('ci_runs'), 'quiet');
  drillBtn.dataset.testid = 'delivery-drill-ci-runs';
  drillBtn.disabled = Boolean(state.drill?.loading);
  actions.append(drillBtn);
  panel.append(actions);
  return panel;
}

function deliveryRevertsPanel(snap, state, onDrill) {
  const q = snap?.quality || {};
  const panel = element('article', '', 'delivery-obs-panel');
  panel.dataset.testid = 'delivery-reverts-observation';
  panel.append(
    element('h4', '回退与回归修复', 'delivery-metric-title'),
    element(
      'p',
      `近 7d 回退 ${q.reverts_7d_count ?? 0} 次（${fmtDeliveryPermille(q.reverts_7d_rate_per_1k)}） · 近 30d 回退 ${q.reverts_30d_count ?? 0} 次（${fmtDeliveryPermille(q.reverts_30d_rate_per_1k)}） · 近 30d 修复 ${q.fix_forward_30d_count ?? 0} 次`,
      'delivery-obs-main',
    ),
    element('p', '与回退归因同源；下钻仅展示 PR 编号、状态与归因元数据，不展示作者登录名或正文。', 'delivery-kv-sub'),
  );
  const actions = element('div', '', 'overview-item-actions');
  const drillBtn = button(state.drill?.kind === 'reverts' && state.drill?.loading ? '正在下钻…' : '下钻回退与修复 PR', () => onDrill('reverts'), 'quiet');
  drillBtn.dataset.testid = 'delivery-drill-reverts';
  drillBtn.disabled = Boolean(state.drill?.loading);
  actions.append(drillBtn);
  panel.append(actions);
  return panel;
}

function deliveryDrillPanel(drill, snap) {
  if (!drill?.kind) return null;
  const panel = element('div', '', 'delivery-obs-panel delivery-drill-panel');
  panel.dataset.testid = 'delivery-drill-panel';
  panel.dataset.kind = drill.kind;
  panel.append(element('h4', DELIVERY_DRILL_TITLES[drill.kind] || '下钻明细', 'delivery-metric-title'));
  if (drill.loading) {
    panel.append(element('p', '正在读取下钻明细…', 'muted'));
    return panel;
  }
  if (drill.error) {
    const err = element('p', `读取下钻明细失败：${readErrorText(drill.error)}`, 'view-error');
    err.setAttribute('role', 'alert');
    panel.append(err);
    return panel;
  }
  if (drill.kind === 'bot_vs_human') {
    const table = deliveryBotVsHumanTable(drill.funnel);
    if (!table) {
      panel.append(element('p', '当前窗口暂无 Bot 与人类产出对照数据。', 'delivery-kv-sub'));
      return panel;
    }
    panel.append(
      element('p', '来自既有 observability 漏斗投影；仅含分组计数与比率，不含作者登录名。', 'delivery-kv-sub'),
      table,
    );
    return panel;
  }
  if (drill.available === false) {
    const message = drill.kind === 'ai_findings'
      ? '尚未采集到 AI 检视发现明细，待采集或历史回填完成后展示。'
      : drill.kind === 'ci_runs'
        ? '尚未采集到 PR 门禁 CI 运行明细，待采集或历史回填完成后展示。'
        : '该维度尚未采集到明细数据，待采集或历史回填完成后展示。';
    panel.append(element('p', message, 'delivery-kv-sub'));
    return panel;
  }
  const items = Array.isArray(drill.items) ? drill.items : [];
  const fixForward = Array.isArray(drill.fix_forward) ? drill.fix_forward : [];
  if (drill.kind === 'aging' || drill.kind === 'issues' || drill.kind === 'conflict_hotspots') {
    if (!items.length) {
      panel.append(element('p', '当前窗口内暂无下钻明细。', 'delivery-kv-sub'));
      return panel;
    }
    const list = element('ul', '', 'delivery-drill-list');
    for (const item of items) {
      const row = element('li', '', 'delivery-drill-row');
      if (drill.kind === 'aging') {
        row.dataset.prNumber = String(item.pr_number);
        const waiting = DELIVERY_WAITING_LABELS[item.waiting_on] || item.waiting_on || '等待处理';
        row.append(
          deliveryGithubLink(snap?.full_name, 'pr', item.pr_number, `PR #${item.pr_number}`),
          element('span', ` ${item.title || ''}`, 'delivery-drill-title'),
          badge(Number(item.mergeable_state === 'dirty') ? '有合并冲突 · 等待解冲' : waiting, item.mergeable_state === 'dirty' ? 'danger' : 'warning'),
          element('span', ` 滞留 ${fmtDeliveryHours(item.age_hours)} · 审阅轮次 ${item.review_rounds ?? 0}${item.is_draft ? ' · 草稿' : ''}${item.is_bot_pr ? ' · Bot PR' : ''}`, 'delivery-kv-sub'),
        );
      } else if (drill.kind === 'issues') {
        row.dataset.issueNumber = String(item.issue_number);
        row.append(
          deliveryGithubLink(snap?.full_name, 'issue', item.issue_number, `Issue #${item.issue_number}`),
          element('span', ` ${item.title || ''}`, 'delivery-drill-title'),
          badge(String(item.state) === 'closed' ? '已关闭' : '开放', String(item.state) === 'closed' ? 'success' : 'info'),
          element('span', ` 首次响应 ${fmtDeliveryHours(item.ttfr_hours)} · 关闭周期 ${fmtDeliveryHours(item.close_cycle_hours)}${item.waiting_human ? ' · 等待人工决策' : ''}`, 'delivery-kv-sub'),
        );
      } else {
        row.dataset.path = String(item.path || '');
        row.append(
          element('strong', String(item.path || ''), 'delivery-hotspot-path'),
          element('span', ` 涉及 PR ${item.pr_count ?? 0} · 并发 PR ${item.concurrent_pr_count ?? 0} · 曾冲突 PR ${item.conflicted_pr_count ?? 0}`, 'delivery-kv-sub'),
        );
      }
      list.append(row);
    }
    panel.append(list);
    return panel;
  }
  if (drill.kind === 'ai_findings') {
    if (!items.length) {
      panel.append(element('p', '当前窗口内暂无 AI 检视发现明细。', 'delivery-kv-sub'));
      return panel;
    }
    const rows = items.map(item => {
      const row = element('tr', '');
      if (item.pr_number != null) row.dataset.prNumber = String(item.pr_number);
      row.append(
        deliveryDrillLinkCell(snap?.full_name, 'pr', item.pr_number, `PR #${item.pr_number}`),
        element('td', String(item.severity || '—')),
        element('td', String(item.format || '—')),
        element('td', item.actionable ? '需修复' : '建议'),
        element('td', item.dismissed ? '已驳回' : item.resolved ? '已解决' : '待处理'),
        element('td', fmtDeliveryTimestamp(item.created_at)),
      );
      return row;
    });
    panel.append(
      element('p', '仅展示 PR 编号、级别、格式、处理状态与时间；不渲染检视正文、PR 标题或作者登录名。', 'delivery-kv-sub'),
      deliveryDrillTable('delivery-ai-findings-table', ['PR', '级别', '格式', '类型', '状态', '发现时间'], rows),
    );
    return panel;
  }
  if (drill.kind === 'ci_runs') {
    if (!items.length) {
      panel.append(element('p', '当前窗口内暂无 PR 门禁 CI 运行明细。', 'delivery-kv-sub'));
      return panel;
    }
    const conclusionTone = conclusion => conclusion === 'success' ? 'success' : conclusion === 'failure' ? 'danger' : 'warning';
    const conclusionLabel = conclusion => {
      if (conclusion === 'success') return '成功';
      if (conclusion === 'failure') return '失败';
      if (conclusion === 'timed_out') return '超时';
      if (conclusion === 'cancelled') return '取消';
      return conclusion || '—';
    };
    const rows = items.map(item => {
      const row = element('tr', '');
      if (item.pr_number != null) row.dataset.prNumber = String(item.pr_number);
      const verdict = element('td', '');
      verdict.append(badge(conclusionLabel(item.conclusion), conclusionTone(item.conclusion)));
      row.append(
        item.pr_number != null
          ? deliveryDrillLinkCell(snap?.full_name, 'pr', item.pr_number, `PR #${item.pr_number}`)
          : element('td', '—'),
        element('td', String(item.workflow_name || '—'), 'delivery-drill-title'),
        element('td', `#${item.run_attempt ?? 1}`),
        verdict,
        element('td', fmtDeliveryHours(item.duration_hours)),
        element('td', fmtDeliveryTimestamp(item.concluded_at)),
      );
      return row;
    });
    panel.append(
      element('p', '仅展示工作流名称与运行元数据；不渲染运行日志、PR 标题或作者登录名。', 'delivery-kv-sub'),
      deliveryDrillTable('delivery-ci-runs-table', ['PR', 'Workflow', '尝试', '结论', '耗时', '完成时间'], rows),
    );
    return panel;
  }
  if (drill.kind === 'reverts') {
    if (!items.length && !fixForward.length) {
      panel.append(element('p', '当前窗口内暂无回退或 Forward 修复 PR 明细。', 'delivery-kv-sub'));
      return panel;
    }
    panel.append(element('p', '仅展示 PR 编号、状态与归因计数；不渲染 PR 标题、作者登录名或正文。', 'delivery-kv-sub'));
    if (items.length) {
      panel.append(element('p', '回退 PR', 'delivery-kv-sub'));
      const rows = items.map(item => {
        const row = element('tr', '');
        row.dataset.prNumber = String(item.pr_number ?? '');
        const stateCell = element('td', '');
        stateCell.append(badge(deliveryStateLabel(item.state), item.state === 'merged' ? 'success' : item.state === 'open' ? 'info' : ''));
        row.append(
          deliveryDrillLinkCell(snap?.full_name, 'pr', item.pr_number, `PR #${item.pr_number}`),
          stateCell,
          element('td', fmtDeliveryTimestamp(item.merged_at)),
          item.reverted_by_pr_number != null
            ? deliveryDrillLinkCell(snap?.full_name, 'pr', item.reverted_by_pr_number, `PR #${item.reverted_by_pr_number}`)
            : element('td', '—'),
          element('td', String(item.fixed_forward_by_count ?? 0)),
        );
        return row;
      });
      panel.append(deliveryDrillTable('delivery-reverts-table', ['PR', '状态', '合入时间', '被回退 PR', '修复次数'], rows));
    } else {
      panel.append(element('p', '当前窗口内暂无回退 PR 明细。', 'delivery-kv-sub'));
    }
    if (fixForward.length) {
      panel.append(element('p', 'Forward 修复 PR', 'delivery-kv-sub'));
      const rows = fixForward.map(item => {
        const row = element('tr', '');
        row.dataset.prNumber = String(item.pr_number ?? '');
        const stateCell = element('td', '');
        stateCell.append(badge(deliveryStateLabel(item.state), item.state === 'merged' ? 'success' : item.state === 'open' ? 'info' : ''));
        row.append(
          deliveryDrillLinkCell(snap?.full_name, 'pr', item.pr_number, `PR #${item.pr_number}`),
          stateCell,
          element('td', String(item.fixed_forward_by_count ?? 0)),
          element('td', String(item.linked_incident_count ?? 0)),
        );
        return row;
      });
      panel.append(deliveryDrillTable('delivery-fix-forward-table', ['PR', '状态', '修复次数', '关联事故'], rows));
    } else {
      panel.append(element('p', '当前窗口内暂无 Forward 修复 PR 明细。', 'delivery-kv-sub'));
    }
    return panel;
  }
  if (!items.length) {
    panel.append(element('p', '当前窗口内暂无下钻明细。', 'delivery-kv-sub'));
    return panel;
  }
  const list = element('ul', '', 'delivery-drill-list');
  for (const item of items) {
    const row = element('li', '', 'delivery-drill-row');
    row.append(element('span', String(item.title || item.path || item.id || ''), 'delivery-drill-title'));
    list.append(row);
  }
  panel.append(list);
  return panel;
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

// #50 S2: the four Owner-approved headline efficiency metrics. The same metric keys are used by the Workbench/Efficiency
// health lamps in deep links (`?window=30d&metric=<key>`); an unknown key falls back to the normal project efficiency page.
const DELIVERY_HEADLINE_META = {
  ready_to_merge: { label: 'Ready→合入耗时', hint: 'PR 就绪到合入的中位耗时' },
  review_round_trip: { label: '检视响应与往返', hint: '首次有效反馈等待中位数，以及反馈到批准的往返耗时' },
  ai_review_dismissal: { label: 'AI 检视采纳/驳回', hint: 'AI 检视发现的采纳率与驳回率' },
  ci_first_pass: { label: 'CI 首次通过率', hint: 'PR 门禁 CI 首次运行即全绿的比例' },
};
const DELIVERY_WINDOW_KEYS = ['7d', '30d', '90d'];
function deliveryHashQuery() {
  const raw = String(location.hash || ''), idx = raw.indexOf('?');
  return new URLSearchParams(idx >= 0 ? raw.slice(idx + 1) : '');
}
function deliveryInitialWindow() {
  const win = deliveryHashQuery().get('window');
  return DELIVERY_WINDOW_KEYS.includes(win) ? win : '7d';
}
function deliveryFocusMetric() {
  const metric = deliveryHashQuery().get('metric');
  return metric && Object.hasOwn(DELIVERY_HEADLINE_META, metric) ? metric : null;
}
function deliveryHeadlineSection(snap, focusMetric) {
  const obs = snap?.observability;
  if (!obs) return null;
  const wrap = element('section', '', 'delivery-headline-metrics');
  wrap.dataset.testid = 'delivery-headline-metrics';
  const head = element('div', '', 'delivery-section-head');
  head.append(element('h3', '效率头条', 'delivery-section-title'), element('span', '按当前窗口统计；仅作观测参考，不替代上方质量与交付目标', 'delivery-kv-sub'));
  wrap.append(head);
  const grid = element('div', '', 'delivery-headline-grid');
  const cards = [
    {
      key: 'ready_to_merge',
      value: fmtDeliveryHours(obs.dwell?.ready_to_merge?.p50_hours),
      detail: `P90 ${fmtDeliveryHours(obs.dwell?.ready_to_merge?.p90_hours)} · 样本 ${obs.dwell?.ready_to_merge?.samples ?? 0}`,
    },
    {
      key: 'review_round_trip',
      value: fmtDeliveryHours(obs.dwell?.ttfr?.p50_hours),
      detail: `往返 ${fmtDeliveryHours(obs.dwell?.review_to_approval?.p50_hours)} · 评论轮次 P95 ${obs.dwell?.review_rounds?.p95 ?? '—'} · 样本 ${obs.dwell?.ttfr?.samples ?? 0}`,
    },
    {
      key: 'ai_review_dismissal',
      value: obs.ai_review?.available
        ? `采纳 ${fmtDeliveryPct(obs.ai_review.resolution_rate_pct)} / 驳回 ${fmtDeliveryPct(obs.ai_review.dismissed_rate_pct)}`
        : '暂无记录',
      detail: `发现 ${obs.ai_review?.findings_total ?? 0} 条 · must-fix 修复率 ${fmtDeliveryPct(obs.ai_review?.must_fix_resolution_rate_pct)}`,
    },
    {
      key: 'ci_first_pass',
      value: obs.ci_gate?.available ? fmtDeliveryPct(obs.ci_gate.first_pass_rate_pct) : '暂无记录',
      detail: `重跑浪费率 ${fmtDeliveryPct(obs.ci_gate?.rerun_waste_rate_pct)} · 采集 ${obs.ci_gate?.runs ?? 0} 次`,
    },
  ];
  for (const card of cards) {
    const meta = DELIVERY_HEADLINE_META[card.key];
    const item = element('article', '', `delivery-metric-card delivery-headline-card${focusMetric === card.key ? ' is-focused' : ''}`);
    item.dataset.metricKey = card.key;
    item.dataset.testid = `delivery-metric-${card.key}`;
    const itemHead = element('div', '', 'delivery-metric-head');
    itemHead.append(element('h4', meta.label, 'delivery-metric-title'), ...(focusMetric === card.key ? [badge('已定位', 'info')] : []));
    item.append(itemHead, element('p', card.value, 'delivery-obs-main'), element('p', `${card.detail} · ${meta.hint}`, 'delivery-kv-sub'));
    grid.append(item);
  }
  wrap.append(grid);
  return wrap;
}

function createDeliveryHealthDashboard({ repositoryId, initialData, initialWindow, focusMetric, canConfigure, onRefreshed }) {
  const section = element('section', '', 'overview-card delivery-health-card');
  section.dataset.testid = 'delivery-health-dashboard';

  const dState = {
    window: initialWindow || initialData?.window || '7d',
    focusMetric: focusMetric || null,
    focusScrolled: false,
    snapshot: initialData || null,
    timeseries: Array.isArray(initialData?.weekly_trend)
      ? initialData.weekly_trend
      : Array.isArray(initialData?.timeseries)
        ? initialData.timeseries
        : [],
    trendMetric: 'throughput',
    compareRanges: deliveryCompareRanges(initialData || null),
    compareLoading: false,
    compareError: null,
    compareResult: null,
    compareRequestSeq: 0,
    drill: { kind: null, loading: false, error: null, items: [], available: true, funnel: null, fix_forward: [] },
    drillRequestSeq: 0,
    loading: false,
    error: null,
    feedback: null,
    showSettings: false,
    showAttributions: false,
    contributions: null,
    attributions: [],
    attributionsLoading: false,
    attributionsError: null,
    submitting: false,
  };

  async function toggleContributions() {
    if (dState.contributions) {
      dState.contributions = null;
      render();
      return;
    }
    const request = { loading: true };
    dState.contributions = request;
    render();
    try {
      const result = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/pr-metrics/my-contributions`);
      request.items = result.items;
    } catch (error) {
      request.error = readErrorText(error);
    } finally {
      request.loading = false;
      if (dState.contributions === request) render();
    }
  }

  function contributionPanel(snap, result) {
    const panel = element('article', '', 'delivery-obs-panel');
    panel.dataset.testid = 'delivery-my-contributions';
    panel.append(element('h4', '我的协作记录', 'delivery-metric-title'),
      element('p', '仅本人可见 · 按编号展示最近 50 个参与的 Bot PR，独立于上方统计窗口。审校表示参与过评审，回滚以已采集的默认分支归因为准。', 'delivery-kv-sub'));
    if (result.loading || result.error || !result.items?.length) {
      panel.append(element('p', result.loading ? '正在读取…' : result.error || '暂无可关联的协作记录', result.error ? 'view-error' : 'muted'));
      return panel;
    }
    const outcomes = { observing: '观察中', reverted: '30 天内回滚', no_revert: '满 30 天无回滚记录', unavailable: '暂无默认分支合入记录' };
    const rows = result.items.map(item => {
      const row = element('tr', '');
      const roles = [item.initiated && '发起需求', item.steered && '提交纠偏', item.reviewed && '参与审校', item.learned && '沉淀检视规则'];
      row.append(deliveryDrillLinkCell(snap.full_name, 'pr', item.pr_number, `PR #${item.pr_number}`),
        element('td', roles.filter(Boolean).join(' · ')), element('td', outcomes[item.outcome] || '—'));
      return row;
    });
    panel.append(deliveryDrillTable('delivery-contributions-table', ['PR', '我的参与', '合入后结果'], rows));
    return panel;
  }

  async function loadWindow(win) {
    dState.window = win;
    dState.loading = true;
    dState.error = null;
    // Invalidate any in-flight compare/drill responses from the previous window.
    dState.compareRequestSeq += 1;
    dState.drillRequestSeq += 1;
    dState.compareLoading = false;
    dState.drill = { kind: null, loading: false, error: null, items: [], available: true, funnel: null, fix_forward: [] };
    render();
    try {
      const res = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/pr-metrics/overview?window=${encodeURIComponent(win)}&include_timeseries=1`);
      dState.snapshot = res;
      if (Array.isArray(res.timeseries)) dState.timeseries = res.timeseries;
      dState.compareRanges = deliveryCompareRanges(res);
      dState.compareResult = null;
      dState.compareError = null;
      dState.loading = false;
      render();
    } catch (err) {
      dState.loading = false;
      dState.error = err;
      render();
    }
  }

  async function loadCompare(values) {
    if (dState.compareLoading) return;
    const nextRanges = {
      base_from: String(values.base_from || ''),
      base_to: String(values.base_to || ''),
      compare_from: String(values.compare_from || ''),
      compare_to: String(values.compare_to || ''),
    };
    // Echo the submitted dates back into the form, including after invalid input or reload.
    dState.compareRanges = nextRanges;
    const baseFrom = deliveryIsoStart(nextRanges.base_from);
    const baseTo = deliveryIsoEnd(nextRanges.base_to);
    const compareFrom = deliveryIsoStart(nextRanges.compare_from);
    const compareTo = deliveryIsoEnd(nextRanges.compare_to);
    let message = null;
    if (!baseFrom || !baseTo || !compareFrom || !compareTo) message = '请填写完整的基准与对比时段日期。';
    else if (baseFrom > baseTo) message = '基准开始日期不能晚于基准结束日期。';
    else if (compareFrom > compareTo) message = '对比开始日期不能晚于对比结束日期。';
    if (message) {
      dState.compareError = message;
      dState.compareResult = null;
      render();
      return;
    }
    const seq = ++dState.compareRequestSeq;
    dState.compareLoading = true;
    dState.compareError = null;
    render();
    try {
      const params = new URLSearchParams({ base_from: baseFrom, base_to: baseTo, compare_from: compareFrom, compare_to: compareTo });
      const res = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/pr-metrics/compare?${params.toString()}`);
      if (seq !== dState.compareRequestSeq) return;
      dState.compareResult = res;
      dState.compareLoading = false;
      render();
    } catch (err) {
      if (seq !== dState.compareRequestSeq) return;
      dState.compareLoading = false;
      dState.compareError = `生成时段对比失败：${readErrorText(err)}`;
      render();
    }
  }

  async function loadDrill(kind) {
    const seq = ++dState.drillRequestSeq;
    const window = dState.window;
    dState.drill = { kind, loading: true, error: null, items: [], available: true, funnel: null, fix_forward: [] };
    render();
    try {
      const params = new URLSearchParams({ kind, window, limit: '20' });
      const res = await api(`/api/repositories/${encodeURIComponent(repositoryId)}/pr-metrics/drilldown?${params.toString()}`);
      if (seq !== dState.drillRequestSeq) return;
      dState.drill = {
        kind,
        loading: false,
        error: null,
        items: Array.isArray(res?.items) ? res.items : [],
        available: res?.available !== false,
        funnel: res?.funnel && typeof res.funnel === 'object' ? res.funnel : null,
        fix_forward: Array.isArray(res?.fix_forward) ? res.fix_forward : [],
      };
    } catch (err) {
      if (seq !== dState.drillRequestSeq) return;
      dState.drill = { kind, loading: false, error: err, items: [], available: true, funnel: null, fix_forward: [] };
    }
    render();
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
    const mine = button(dState.contributions ? '收起协作记录' : '我的协作记录', () => void toggleContributions(), 'quiet');
    mine.dataset.testid = 'delivery-my-contributions-toggle';
    mine.setAttribute('aria-expanded', String(Boolean(dState.contributions)));
    ctrlWrap.append(mine);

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

    if (dState.contributions) nodes.push(contributionPanel(snap, dState.contributions));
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
    const headlineSection = deliveryHeadlineSection(snap, dState.focusMetric);
    if (headlineSection) nodes.push(headlineSection);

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

    // #42 phase B: single-repo delivery observability UI on the existing aggregated snapshot.
    const obs = snap.observability;
    if (obs) {
      const obsHead = element('div', '', 'delivery-section-head');
      obsHead.append(
        element('h3', '交付效率全链路观测与下钻', 'delivery-section-title'),
        element('span', '多指标趋势切换、四段停留漏斗、开放 PR 老化分桶、冲突热点文件 Top N 与 Before/After 时段对比；数据来自同一聚合口径', 'delivery-kv-sub'),
      );
      nodes.push(obsHead);

      const trendPanel = element('div', '', 'delivery-obs-panel');
      trendPanel.dataset.testid = 'delivery-observability-panel';
      const trendPanelHead = element('div', '', 'delivery-metric-head');
      const activeTrend = DELIVERY_OBS_TREND_METRICS.find(m => m.key === dState.trendMetric) || DELIVERY_OBS_TREND_METRICS[0];
      trendPanelHead.append(
        element('h4', '多指标趋势（近 12 周）', 'delivery-metric-title'),
        element('span', '切换指标查看周级趋势；复用 overview 已返回的 180 天 timeseries，不新增聚合请求', 'delivery-kv-sub'),
      );
      const switchBar = element('div', '', 'overview-filter-bar delivery-trend-switch');
      for (const metric of DELIVERY_OBS_TREND_METRICS) {
        const btn = button(metric.label, () => { dState.trendMetric = metric.key; render(); }, 'quiet workbench-filter-pill');
        btn.setAttribute('aria-pressed', String(dState.trendMetric === metric.key));
        btn.dataset.trendMetric = metric.key;
        btn.dataset.testid = `delivery-trend-metric-${metric.key}`;
        switchBar.append(btn);
      }
      const legend = element('div', '', 'delivery-trend-legend');
      activeTrend.series.forEach((series, idx) => {
        const legendItem = element('span', '', 'delivery-trend-legend-item');
        legendItem.append(element('span', '', `delivery-obs-legend-dot delivery-obs-series-${idx}`), element('span', series.label));
        legend.append(legendItem);
      });
      trendPanel.append(trendPanelHead, switchBar, legend, renderDeliveryObsTrendSvg(dState.timeseries, dState.trendMetric));
      if (activeTrend.key === 'revert') {
        trendPanel.append(element('p', '此趋势的回退率统计全部合入 PR；下方时段对比表中的「回退率（仅人类 PR）」仅统计人类 PR，二者口径不同。', 'delivery-kv-sub'));
      }
      nodes.push(trendPanel);

      const funnelHead = element('div', '', 'delivery-section-head');
      funnelHead.append(
        element('h3', '四段停留时间漏斗', 'delivery-section-title'),
        element('span', 'Draft → Ready → 首次有效反馈（TTFR）→ 正式批准 → 合入', 'delivery-kv-sub'),
      );
      nodes.push(funnelHead, renderDeliveryDwellFunnel(obs));

      const obsGrid = element('div', '', 'delivery-obs-grid');
      obsGrid.append(
        deliveryAgingPanel(obs, snap, dState, kind => void loadDrill(kind)),
        deliveryHotspotPanel(obs, dState, kind => void loadDrill(kind)),
        deliveryBotVsHumanPanel(obs, dState, kind => void loadDrill(kind)),
        deliveryAiReviewPanel(obs, dState, kind => void loadDrill(kind)),
        deliveryCiGatePanel(obs, dState, kind => void loadDrill(kind)),
        deliveryRevertsPanel(snap, dState, kind => void loadDrill(kind)),
      );
      nodes.push(obsGrid);

      const drillPanel = deliveryDrillPanel(dState.drill, snap);
      if (drillPanel) nodes.push(drillPanel);

      nodes.push(deliveryComparePanel(dState, values => void loadCompare(values)));
    }

    section.replaceChildren(...nodes);
    if (dState.focusMetric && !dState.focusScrolled) {
      dState.focusScrolled = true;
      const target = section.querySelector(`[data-metric-key="${dState.focusMetric}"]`);
      target?.scrollIntoView({ block: 'center' });
    }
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
    window: deliveryInitialWindow(),
    focusMetric: deliveryFocusMetric(),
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
        initialWindow: tState.window,
        focusMetric: tState.focusMetric,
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
      const win = tState.dashboard?.getWindow?.() || tState.window || '7d';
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
