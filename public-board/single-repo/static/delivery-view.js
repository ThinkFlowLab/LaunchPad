/* GitHub 状态看板 — 按标签融合的交付效率与质量可视化模块（零外部依赖、纯原生 JS + SVG）。
 * 严格消费服务端经 sanitizeDeliverySnapshotForPublicBoard 投影后的脱敏聚合 JSON（./data/delivery-health.json?window=...），
 * 仅展示聚合计数、比率、分位数与周度趋势；绝不渲染 PR/Issue 标题、编号列表、作者登录名、正文、
 * 冲突/返工文件路径、任务 ID、模型成本、个人贡献排行或导出入口。 */
(() => {
  'use strict';

  const WINDOWS = [
    { key: '7d', label: '近 7 天', days: 7 },
    { key: '30d', label: '近 30 天', days: 30 },
    { key: '90d', label: '近 90 天', days: 90 },
    { key: '180d', label: '近 180 天', days: 180 },
  ];
  const WINDOW_KEYS = new Set(WINDOWS.map((w) => w.key));

  const PR_TREND_METRICS = [
    {
      key: 'merge_time',
      label: '合入耗时 P50/P90',
      kind: 'line',
      unit: 'hours',
      series: [
        { key: 'merge_p50_hours', label: 'P50 耗时', color: 's1', area: true },
        { key: 'merge_p90_hours', label: 'P90 耗时', color: 's2', dashed: true },
      ],
    },
    {
      key: 'ttfr',
      label: '首次反馈 TTFR',
      kind: 'line',
      unit: 'hours',
      series: [
        { key: 'ttfr_p50_hours', label: 'TTFR P50', color: 's1', area: true },
        { key: 'ttfr_p90_hours', label: 'TTFR P90', color: 's4', dashed: true },
      ],
    },
    {
      key: 'conflict',
      label: '冲突率',
      kind: 'line',
      unit: 'pct',
      series: [
        { key: 'conflict_ratio_pct', label: '开放冲突率', color: 's2', area: true },
        { key: 'ever_conflicted_rate_pct', label: '合入前曾冲突率', color: 's4', dashed: true },
      ],
    },
    {
      key: 'revert',
      label: '回退率与修复',
      kind: 'combo',
      barUnit: 'count',
      lineUnit: 'per_1k',
      bars: [{ key: 'fix_forward_count', label: '回归修复数', color: 'seq-3' }],
      lines: [{ key: 'revert_rate_per_1k', label: '回退率（‰）', color: 's8' }],
    },
    {
      key: 'review',
      label: '审阅与裸合率',
      kind: 'line',
      unit: 'pct',
      series: [
        { key: 'review_coverage_rate_pct', label: '审阅覆盖率', color: 's3', area: true },
        { key: 'formal_approved_rate_pct', label: '非作者正式批准率', color: 's1' },
        { key: 'bare_merge_rate_pct', label: '零审阅裸合率', color: 's8', dashed: true },
      ],
    },
    {
      key: 'ai_review',
      label: 'AI 检视采纳/驳回',
      kind: 'line',
      unit: 'pct',
      series: [
        { key: 'ai_resolution_rate_pct', label: 'AI 检视采纳率', color: 's3', area: true },
        { key: 'ai_dismissed_rate_pct', label: 'AI 检视驳回率', color: 's2', dashed: true },
      ],
    },
  ];

  const CI_TREND_METRICS = [
    {
      key: 'pass_rate',
      label: '通过率与重跑率',
      kind: 'line',
      unit: 'pct',
      series: [
        { key: 'ci_first_pass_rate_pct', label: '首次通过率', color: 's3', area: true },
        { key: 'ci_rerun_rate_pct', label: '重跑浪费率', color: 's2', dashed: true },
      ],
    },
    {
      key: 'duration',
      label: '门禁耗时 P50',
      kind: 'line',
      unit: 'hours',
      series: [
        { key: 'ci_duration_p50_hours', label: '门禁耗时 P50', color: 's1', area: true },
      ],
    },
  ];

  // ---------------------------------------------------------------- formatters
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const finite = (v) => v != null && v !== '' && Number.isFinite(Number(v));
  const n = (v) => (finite(v) ? Number(v).toLocaleString('zh-CN') : '—');
  const signed = (v) => (!finite(v) ? '—' : Number(v) > 0 ? `+${n(v)}` : n(v));
  const pct = (v) => (finite(v) ? `${Number(v).toFixed(1)}%` : '—');
  const perK = (v) => (finite(v) ? `${Number(v).toFixed(1)}‰` : '—');
  const hours = (h) => {
    if (!finite(h)) return '—';
    const v = Number(h);
    if (v * 60 < 1) return '<1 分钟';
    if (v < 1) return `${Math.round(v * 60)} 分钟`;
    if (v < 48) return `${v.toFixed(1)} 小时`;
    return `${(v / 24).toFixed(1)} 天`;
  };
  const rounds = (v) => (finite(v) ? `${Number(v).toFixed(Number.isInteger(Number(v)) ? 0 : 1)} 轮` : '—');
  const tip = (text) => ` data-tip="${esc(text)}"`;
  const badge = (text, tone = '') => `<span class="badge ${tone}">${esc(text)}</span>`;
  const shortDay = (iso) => (typeof iso === 'string' && iso.length >= 10 ? iso.slice(0, 10) : '—');
  const weekTickLabel = (iso) => {
    const s = shortDay(iso);
    if (s === '—') return '—';
    const [, mm, dd] = s.split('-');
    return mm && dd ? `${Number(mm)}/${Number(dd)}` : s.slice(5);
  };
  const agoStr = (iso) => {
    if (!iso) return '';
    const diff = (Date.now() - new Date(iso).getTime()) / 1000;
    if (!Number.isFinite(diff)) return '';
    if (diff < 60) return '刚刚';
    if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
    return `${Math.floor(diff / 86400)} 天前`;
  };
  const fmtValue = (val, unit) => {
    if (!finite(val)) return '—';
    if (unit === 'hours') return hours(val);
    if (unit === 'pct') return pct(val);
    if (unit === 'per_1k') return perK(val);
    return n(val);
  };
  const fmtAxisTick = (val, unit) => {
    const v = Number(val);
    if (unit === 'pct') return `${Math.round(v)}%`;
    if (unit === 'per_1k') return `${Number.isInteger(v) ? v : v.toFixed(1)}‰`;
    if (unit === 'hours') {
      if (v === 0) return '0h';
      if (v < 1) return `${Math.round(v * 60)}m`;
      if (v >= 48 && v % 24 === 0) return `${v / 24}d`;
      return `${Number.isInteger(v) ? v : v.toFixed(1)}h`;
    }
    return String(Math.round(v));
  };

  /** Nice rounded scale with fixed grid interval count (`intervals`, default 4) so dual axes align on every horizontal grid line. */
  function niceScale(rawMax, unit, intervals = 4) {
    const cleanMax = finite(rawMax) && Number(rawMax) > 0 ? Number(rawMax) : 0;
    if (unit === 'pct') {
      if (cleanMax <= 0) return { max: 100, step: 25 };
      const candidates = [2, 5, 10, 15, 20, 25];
      for (const step of candidates) {
        if (step * intervals >= cleanMax) return { max: Math.min(100, step * intervals), step };
      }
      return { max: 100, step: 25 };
    }
    if (unit === 'hours') {
      const steps = [0.25, 0.5, 1, 2, 3, 4, 6, 8, 12, 18, 24, 36, 48, 72, 96, 120, 168, 240, 360];
      const needed = cleanMax / intervals;
      const step = steps.find((s) => s >= needed) || Math.ceil(needed / 24) * 24;
      return { max: Math.max(step * intervals, 1), step };
    }
    if (cleanMax <= intervals) return { max: intervals, step: 1 };
    const needed = cleanMax / intervals;
    const power = 10 ** Math.floor(Math.log10(needed));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= needed) || (10 * power);
    return { max: step * intervals, step };
  }

  // ---------------------------------------------------------------- shared chrome
  function windowLabelOf(key) {
    return (WINDOWS.find((w) => w.key === key) || WINDOWS[0]).label;
  }

  function renderWindowBar(dh, opts = {}) {
    const winKey = WINDOW_KEYS.has(opts.window) ? opts.window : '7d';
    const winMeta = WINDOWS.find((w) => w.key === winKey) || WINDOWS[0];
    const buttons = WINDOWS.map((w) => {
      const on = w.key === winKey;
      return `<button type="button" class="${on ? 'on' : ''}" data-delivery-window="${w.key}" data-testid="public-board-delivery-window-${w.key}" aria-pressed="${on}"${opts.loading ? ' disabled' : ''}>${esc(w.label)}</button>`;
    }).join('');
    const loading = opts.loading
      ? `<span class="dv-loading-pill" data-testid="public-board-delivery-loading"><span class="spinner"></span>切换 ${esc(winMeta.label)}…</span>`
      : '';
    return `<div class="dv-win-controls">
      ${loading}
      <div class="seg dv-window-switch" role="group" aria-label="统计时间窗" data-testid="public-board-delivery-window-switch">
        <span class="seg-label">时间窗</span>${buttons}
      </div>
    </div>`;
  }

  function renderInlineError(opts = {}) {
    if (!opts.error) return '';
    const winMeta = WINDOWS.find((w) => w.key === opts.window) || WINDOWS[0];
    return `<div class="banner error dv-inline-banner" data-testid="public-board-delivery-error">
      <span class="icon">⛔</span>
      <div><div class="title">加载 ${esc(winMeta.label)} 交付指标失败</div><div>${esc(opts.error)}</div></div>
      <div class="banner-actions"><button type="button" class="btn small" data-delivery-retry="1">重试</button></div>
    </div>`;
  }

  function renderSectionHead(title, subHtml, rightHtml = '') {
    return `<div class="section-head dv-sec-head">
      <div class="dv-sec-left"><h2>${esc(title)}</h2>${subHtml ? `<span class="sub">${subHtml}</span>` : ''}</div>
      ${rightHtml ? `<div class="dv-sec-right">${rightHtml}</div>` : ''}
    </div>`;
  }

  function tileGrid(items, extraClass = '') {
    return `<div class="tiles${extraClass ? ` ${extraClass}` : ''}">${items.map((t) => {
      const inner = `<div class="label"><span>${esc(t.label)}</span>${t.tag ? `<span>${t.tag}</span>` : ''}</div>
        <div class="value num">${t.value}${t.unit ? `<small>${esc(t.unit)}</small>` : ''}</div>
        ${t.sub ? `<div class="foot">${t.sub}</div>` : ''}`;
      return `<div class="tile ${t.tone || ''}"${t.testid ? ` data-testid="${esc(t.testid)}"` : ''}>${t.href ? `<a href="${esc(t.href)}">${inner}</a>` : inner}</div>`;
    }).join('')}</div>`;
  }

  function renderNotesFold(obs) {
    const notes = Array.isArray(obs?.notes) ? obs.notes.filter((x) => typeof x === 'string' && x.trim()) : [];
    if (!notes.length) return '';
    const win = obs.window || {};
    const range = win.from && win.to ? `${shortDay(win.from)} ~ ${shortDay(win.to)}（${n(win.days)} 天）` : '';
    return `<details class="dv-notes-fold" data-testid="public-board-observability-notes">
      <summary>口径说明${obs.definitions_version ? `（${esc(obs.definitions_version)}${range ? ` · ${esc(range)}` : ''}）` : ''}</summary>
      <ul class="dv-notes-list">${notes.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>
      <p class="dv-notes-foot">所有指标均来自服务端脱敏聚合接口，仅含计数、比率与分位数，不包含 PR/Issue 标题、作者登录名、正文、文件路径、任务 ID 或模型成本。</p>
    </details>`;
  }

  function renderMissingObservabilityCard(scopeText) {
    return `<div class="card dv-empty-card" data-testid="public-board-delivery-observability" data-observability="missing">
      <div data-testid="public-board-observability-empty">
        <h3>${esc(scopeText)}<span class="sub">旧快照兼容 · 缺失不补 0</span></h3>
        <div class="empty">当前已发布快照未包含观测数据（observability），本区块保持未知、不做 0 值填充；待看板重新采集后展示。</div>
      </div>
    </div>`;
  }

  // ---------------------------------------------------------------- SVG chart engine
  let chartGradSeq = 0;

  function renderLegendPills(chartId, items, hiddenSet) {
    return `<div class="trend-legend dv-legend-row" role="group" aria-label="图例开关">${items.map((item) => {
      const hidden = hiddenSet.has(item.key);
      const swatch = item.shape === 'bar'
        ? `<span class="dv-key-bar" style="--c: var(--${item.color})"></span>`
        : `<span class="trend-key${item.dashed ? ' is-dashed' : ''}" style="--c: var(--${item.color})"></span>`;
      return `<button type="button" class="trend-toggle" data-dv-series-chart="${esc(chartId)}" data-dv-series-key="${esc(item.key)}" aria-pressed="${!hidden}">${swatch}${esc(item.label)}</button>`;
    }).join('')}</div>`;
  }

  /**
   * High-craft native SVG chart renderer matching public-board `trendSvg` aesthetics:
   * - Nice rounded Y-axis ticks (aligned across dual axes)
   * - Subtle dashed horizontal grid + solid baseline
   * - Soft gradient area fill on primary series, rounded translucent bars on combo charts
   * - Null-safe line breaks (never zero-filled)
   * - Interactive vertical hover crosshair + focus rings + `#tooltip` multi-line breakdown + keyboard focus
   */
  function renderWeeklySvg(config) {
    const {
      chartId,
      testid,
      ariaLabel,
      emptyText,
      points,
      bars = [],
      lines = [],
      barUnit = 'count',
      lineUnit = 'hours',
      hiddenSet = new Set(),
      tooltipBuilder,
      highlightBarFn,
      height = 208,
    } = config;

    const list = Array.isArray(points) ? points.filter((p) => p && typeof p === 'object').slice(-12) : [];
    const visBars = bars.filter((b) => !hiddenSet.has(b.key));
    const visLines = lines.filter((l) => !hiddenSet.has(l.key));
    const W = 1040;
    const H = height;
    const hasBars = visBars.length > 0;
    const hasLines = visLines.length > 0;
    const dualAxis = hasBars && hasLines;
    const padL = 48;
    const padR = dualAxis ? 52 : 20;
    const padT = 16;
    const padB = 30;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const intervals = 4;

    const hasAnyValue = list.length > 0 && (
      visBars.some((b) => list.some((pt) => finite(pt[b.key]) && Number(pt[b.key]) > 0))
      || visLines.some((l) => list.some((pt) => finite(pt[l.key])))
    );

    if (!list.length || (!hasBars && !hasLines) || !hasAnyValue) {
      return `<div class="dv-chart-scroll"><svg class="trend-svg dv-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(ariaLabel)}"${testid ? ` data-testid="${esc(testid)}"` : ''} data-dv-chart="${esc(chartId)}">
        <line class="dv-grid-base" x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}"></line>
        <text x="${W / 2}" y="${padT + plotH / 2 + 4}" text-anchor="middle" class="dv-svg-empty">${esc(emptyText || '近 12 周尚无可用采样数据，待采集完成后呈现趋势')}</text>
      </svg></div>`;
    }

    const barVals = visBars.flatMap((b) => list.map((pt) => pt[b.key]).filter(finite).map(Number));
    const lineVals = visLines.flatMap((l) => list.map((pt) => pt[l.key]).filter(finite).map(Number));
    const leftUnit = hasBars ? barUnit : lineUnit;
    const leftScale = niceScale(hasBars ? Math.max(0, ...barVals) : Math.max(0, ...lineVals), leftUnit, intervals);
    const rightScale = dualAxis ? niceScale(Math.max(0, ...lineVals), lineUnit, intervals) : leftScale;

    const yBar = (v) => padT + (1 - Math.max(0, Math.min(leftScale.max, Number(v))) / leftScale.max) * plotH;
    const yLine = (v) => {
      const sc = dualAxis ? rightScale : leftScale;
      return padT + (1 - Math.max(0, Math.min(sc.max, Number(v))) / sc.max) * plotH;
    };

    const gridParts = [];
    for (let i = 0; i <= intervals; i++) {
      const y = padT + (plotH * i) / intervals;
      const isBase = i === intervals;
      const lVal = leftScale.max * (1 - i / intervals);
      gridParts.push(
        `<line class="${isBase ? 'dv-grid-base' : 'dv-grid-dash'}" x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"></line>`,
        `<text class="trend-tick" x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${esc(fmtAxisTick(lVal, leftUnit))}</text>`,
      );
      if (dualAxis) {
        const rVal = rightScale.max * (1 - i / intervals);
        gridParts.push(`<text class="trend-tick" x="${W - padR + 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="start">${esc(fmtAxisTick(rVal, lineUnit))}</text>`);
      }
    }

    const count = list.length;
    const step = plotW / count;
    const xAt = (idx) => padL + step * idx + step / 2;

    // Gradient defs for area fills
    const defs = [];
    const areaPaths = [];
    const linePaths = [];
    const staticDots = [];
    const focusMarks = [];

    // Bars (grouped cleanly when >1 bar series, e.g. Issue created vs closed)
    const barParts = [];
    if (hasBars) {
      const groupW = Math.min(36, step * 0.44);
      const gap = visBars.length > 1 ? 4 : 0;
      const singleW = Math.max(8, (groupW - gap * (visBars.length - 1)) / visBars.length);
      list.forEach((pt, idx) => {
        const cx = xAt(idx);
        const startX = cx - groupW / 2;
        visBars.forEach((b, bIdx) => {
          if (!finite(pt[b.key])) return;
          const val = Number(pt[b.key]);
          if (val <= 0) return;
          const yTop = yBar(val);
          const barH = Math.max(2, padT + plotH - yTop);
          const x = startX + bIdx * (singleW + gap);
          const highlighted = typeof highlightBarFn === 'function' && highlightBarFn(pt, b);
          barParts.push(`<rect class="dv-bar${highlighted ? ' is-alert' : ''}" x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${singleW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3.5" style="--c: var(--${highlighted ? 'critical' : b.color})"></rect>`);
        });
      });
    }

    // Lines + subtle area gradient on primary line
    visLines.forEach((l) => {
      const segments = [];
      let current = [];
      list.forEach((pt, idx) => {
        if (finite(pt[l.key])) {
          current.push({ idx, x: xAt(idx), y: yLine(pt[l.key]), val: Number(pt[l.key]), pt });
        } else if (current.length) {
          segments.push(current);
          current = [];
        }
      });
      if (current.length) segments.push(current);

      if (l.area && segments.length) {
        const gradId = `dv-grad-${++chartGradSeq}`;
        defs.push(`<linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="var(--${l.color})" stop-opacity="0.16"></stop><stop offset="100%" stop-color="var(--${l.color})" stop-opacity="0"></stop></linearGradient>`);
        const baseY = (padT + plotH).toFixed(1);
        segments.forEach((seg) => {
          if (seg.length < 2) return;
          const top = seg.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
          const d = `${top} L${seg[seg.length - 1].x.toFixed(1)} ${baseY} L${seg[0].x.toFixed(1)} ${baseY} Z`;
          areaPaths.push(`<path class="dv-area" d="${d}" fill="url(#${gradId})"></path>`);
        });
      }

      const dParts = segments.map((seg) => seg.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' '));
      if (dParts.length) {
        linePaths.push(`<path class="trend-line${l.dashed ? ' is-dashed' : ''}" d="${dParts.join(' ')}" style="--c: var(--${l.color})"></path>`);
      }
      segments.forEach((seg) => {
        seg.forEach((p) => {
          const alertDot = typeof highlightBarFn === 'function' && highlightBarFn(p.pt, l);
          staticDots.push(`<circle class="trend-dot${alertDot ? ' is-alert' : ''}" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${alertDot ? 3.8 : 3}" style="--c: var(--${alertDot ? 'critical' : l.color})"></circle>`);
        });
      });
      focusMarks.push(`<circle class="trend-focus" r="5" style="--c: var(--${l.color})" data-dv-mark="${esc(l.key)}"></circle>`);
    });

    // X-axis week ticks (about 6 labels max, always showing first & last)
    const xTicks = [];
    const labelStride = count > 8 ? 2 : 1;
    list.forEach((pt, idx) => {
      if (idx === 0 || idx === count - 1 || idx % labelStride === 0) {
        xTicks.push(`<text class="trend-tick" x="${xAt(idx).toFixed(1)}" y="${H - 7}" text-anchor="middle">${esc(weekTickLabel(pt.week_start))}</text>`);
      }
    });

    // Full-column hover hit zones with encoded marker positions for crisp crosshair tracking
    const hits = list.map((pt, idx) => {
      const cx = xAt(idx);
      const rx = Math.max(padL, cx - step / 2);
      const rw = Math.min(W - padR - rx, step);
      const ys = visLines.map((l) => `${l.key}:${finite(pt[l.key]) ? yLine(pt[l.key]).toFixed(1) : ''}`).join(',');
      const tipText = typeof tooltipBuilder === 'function'
        ? tooltipBuilder(pt, visBars, visLines)
        : defaultWeekTip(pt, visBars, visLines, barUnit, lineUnit);
      return `<rect class="trend-hit" x="${rx.toFixed(1)}" y="${padT}" width="${Math.max(8, rw).toFixed(1)}" height="${plotH}" tabindex="0" data-dv-hit-x="${cx.toFixed(1)}" data-dv-hit-ys="${esc(ys)}"${tip(tipText)}></rect>`;
    }).join('');

    return `<div class="dv-chart-scroll"><svg class="trend-svg dv-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(ariaLabel)}"${testid ? ` data-testid="${esc(testid)}"` : ''} data-dv-chart="${esc(chartId)}">
      ${defs.length ? `<defs>${defs.join('')}</defs>` : ''}
      ${gridParts.join('')}
      ${xTicks.join('')}
      ${barParts.join('')}
      ${areaPaths.join('')}
      ${linePaths.join('')}
      ${staticDots.join('')}
      <line class="trend-cross" y1="${padT}" y2="${padT + plotH}"></line>
      ${focusMarks.join('')}
      ${hits}
    </svg></div>`;
  }

  function defaultWeekTip(pt, visBars, visLines, barUnit, lineUnit) {
    const rows = [`${shortDay(pt.week_start)} 周`];
    visBars.forEach((b) => rows.push(`${b.label}：${fmtValue(pt[b.key], barUnit)}`));
    visLines.forEach((l) => rows.push(`${l.label}：${fmtValue(pt[l.key], lineUnit)}`));
    return rows.join('\n');
  }

  function renderWeeklyDataTable(points) {
    const list = Array.isArray(points) ? points.filter((p) => p && typeof p === 'object').slice(-12) : [];
    if (!list.length) return '';
    const rows = list.slice().reverse().map((p) => `<tr>
      <td class="mono">${esc(shortDay(p.week_start))}</td>
      <td class="num">${n(p.merged_count)}</td>
      <td class="num">${hours(p.merge_p50_hours)}</td>
      <td class="num">${hours(p.merge_p90_hours)}</td>
      <td class="num">${hours(p.ttfr_p50_hours)}</td>
      <td class="num">${pct(p.conflict_ratio_pct)}</td>
      <td class="num">${n(p.reverts_count)} / ${perK(p.revert_rate_per_1k)}</td>
      <td class="num">${pct(p.bare_merge_rate_pct)}</td>
      <td class="num">${pct(p.ci_first_pass_rate_pct)}</td>
    </tr>`).join('');
    return `<details class="trend-table" data-testid="public-board-delivery-trend-table">
      <summary>展开近 12 周明细数据（UTC 周起点）</summary>
      <div class="table-wrap"><table style="min-width:680px">
        <thead><tr><th>周起始</th><th class="num">合入</th><th class="num">P50</th><th class="num">P90</th><th class="num">TTFR P50</th><th class="num">冲突率</th><th class="num">回滚 / 率</th><th class="num">裸合率</th><th class="num">CI 首过率</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
    </details>`;
  }

  // ---------------------------------------------------------------- A. Overview (#overview)
  function renderOverview(dh, opts = {}) {
    if (!dh || typeof dh !== 'object') return '';
    const winKey = WINDOW_KEYS.has(opts.window) ? opts.window : '7d';
    const loadedKey = WINDOW_KEYS.has(opts.loadedWindow) ? opts.loadedWindow : winKey;
    const winLabel = windowLabelOf(loadedKey);
    const enabledTabs = opts.enabledTabs instanceof Set ? opts.enabledTabs : new Set(['overview', 'issues', 'prs', 'ci']);
    const hiddenMap = opts.hiddenSeries || {};
    const obs = dh.observability || null;
    const vel = dh.velocity || {};
    const qual = dh.quality || {};
    const gr = dh.guardrails || {};
    const rel = dh.release || {};
    const nt = dh.nightly || { workflows: [], breached: false, breached_count: 0 };
    const cohort = obs?.funnel?.throughput_30d || null;

    const stTone = dh.health_status === 'breached' ? 'bad' : dh.health_status === 'attention' ? 'warn' : 'good';
    const stLabel = dh.health_status === 'breached' ? '越线' : dh.health_status === 'attention' ? '关注' : '健康';
    const sampledAgo = agoStr(dh.sampled_at);
    const subParts = [
      `默认分支 <code>${esc(dh.default_branch || opts.defaultBranch || 'main')}</code>`,
      badge(stLabel, stTone),
      obs?.window?.from && obs?.window?.to ? `${esc(shortDay(obs.window.from))} ~ ${esc(shortDay(obs.window.to))}` : esc(winLabel),
      sampledAgo ? `采样于 ${esc(sampledAgo)}` : null,
    ].filter(Boolean);

    const prsHref = enabledTabs.has('prs') ? '#prs' : '';
    const issuesHref = enabledTabs.has('issues') ? '#issues' : '';
    const ciHref = enabledTabs.has('ci') ? '#ci' : '';

    // 1. Efficiency Headline (4 native tiles, clicking jumps straight to domain tab)
    let headlineHtml = '';
    if (obs) {
      const dwell = obs.dwell || {};
      const ttfr = dwell.ttfr || {};
      const ai = obs.ai_review || {};
      const ciGate = obs.ci_gate || {};
      headlineHtml = `<div class="dv-block" data-testid="public-board-delivery-headline">
        ${tileGrid([
          {
            label: 'Ready → 合入耗时',
            value: hours(dwell.ready_to_merge?.p50_hours),
            href: prsHref,
            testid: 'public-board-headline-ready_to_merge',
            sub: `P90 ${hours(dwell.ready_to_merge?.p90_hours)} · 样本 ${n(dwell.ready_to_merge?.samples)}`,
          },
          {
            label: '检视响应与往返',
            value: hours(ttfr.p50_hours),
            href: prsHref,
            testid: 'public-board-headline-review_round_trip',
            sub: `检视→批准 P50 ${hours(dwell.review_to_approval?.p50_hours)} · 轮次 P95 ${rounds(dwell.review_rounds?.p95)}`,
          },
          {
            label: 'AI 检视采纳 / 驳回',
            value: ai.available ? `${pct(ai.resolution_rate_pct)} / ${pct(ai.dismissed_rate_pct)}` : '暂无记录',
            href: prsHref,
            testid: 'public-board-headline-ai_review_dismissal',
            sub: ai.available
              ? `发现 ${n(ai.findings_total)} 条 · must-fix 修复率 ${pct(ai.must_fix_resolution_rate_pct)}`
              : '当前窗口未采集 AI 检视发现',
          },
          {
            label: 'CI 首次通过率',
            value: ciGate.available ? pct(ciGate.first_pass_rate_pct) : '暂无记录',
            href: ciHref,
            tone: ciGate.available ? (ciGate.first_pass_rate_pct >= 80 ? 'good' : ciGate.first_pass_rate_pct >= 60 ? 'warn' : 'bad') : '',
            testid: 'public-board-headline-ci_first_pass',
            sub: ciGate.available
              ? `重跑浪费率 ${pct(ciGate.rerun_waste_rate_pct)} · 门禁运行 ${n(ciGate.runs)} 次`
              : '当前窗口未采集 PR 门禁 CI 数据',
          },
        ], 'dv-tiles-4')}
      </div>`;
    } else {
      headlineHtml = renderMissingObservabilityCard('交付效率全链路观测');
    }

    // 2. Core Delivery Health & Guardrails (4 compact tiles, deduplicated with headline)
    const mergedCount = vel.merged_window_count ?? vel.merged_7d_count ?? 0;
    const cohortText = cohort && cohort.samples
      ? `满 30 天有效 ${n(cohort.effective)}/${n(cohort.samples)}（同批回滚 ${perK(cohort.revert_rate_per_1k)}）`
      : `近 7d ${n(vel.merged_7d_count ?? 0)} · 近 30d ${n(vel.merged_30d_count ?? 0)}`;
    const nightlySummary = (nt.workflows || []).length
      ? (nt.breached ? `Nightly ${n(nt.breached_count)}/${n(nt.workflows.length)} 越线` : `Nightly ${n(nt.workflows.length)} 条健康`)
      : '未配置 Nightly';
    const releaseSummary = rel.cadence_days
      ? `发版周期 ${n(rel.cadence_days)} 天${rel.overdue_days > 0 ? `·延期 ${n(rel.overdue_days)} 天` : '·按期'}`
      : (rel.last_release_tag ? `最近 ${esc(rel.last_release_tag)}` : '未设发版周期');

    const baselineRevert = qual.baseline_revert_rate_per_1k ?? 0;
    let qualityTile;
    if (loadedKey === '30d') {
      const rate30 = qual.reverts_30d_rate_per_1k ?? 0;
      const rev30 = qual.reverts_30d_count ?? 0;
      const breached30 = Boolean(qual.breached || (rev30 > 0 && baselineRevert > 0 && rate30 > baselineRevert * 2));
      const warn30 = Boolean(rev30 > 0 || qual.attention);
      qualityTile = {
        label: '近 30 天合入后质量稳定',
        value: perK(rate30),
        href: prsHref,
        tone: breached30 ? 'bad' : warn30 ? 'warn' : 'good',
        testid: 'public-board-overview-quality',
        sub: `30d 回滚 ${n(rev30)} 次 · 7d ${perK(qual.reverts_7d_rate_per_1k ?? 0)}（${n(qual.reverts_7d_count ?? 0)} 次）· 30d 修复 ${n(qual.fix_forward_30d_count ?? 0)} 次`,
      };
    } else if ((loadedKey === '90d' || loadedKey === '180d') && obs?.funnel?.human && obs?.funnel?.bot) {
      const winMerged = (obs.funnel.human.merged ?? 0) + (obs.funnel.bot.merged ?? 0);
      const winReverts = (obs.funnel.human.reverts ?? 0) + (obs.funnel.bot.reverts ?? 0);
      const winRate = winMerged > 0 ? Math.round((winReverts / winMerged) * 100000) / 100 : null;
      const breachedWin = Boolean(qual.breached || (winReverts > 0 && winRate != null && baselineRevert > 0 && winRate > baselineRevert * 2));
      const warnWin = Boolean(winReverts > 0 || qual.attention);
      qualityTile = {
        label: `${winLabel}合入后质量稳定`,
        value: winRate != null ? perK(winRate) : '—',
        href: prsHref,
        tone: winRate != null ? (breachedWin ? 'bad' : warnWin ? 'warn' : 'good') : (qual.breached ? 'bad' : qual.attention ? 'warn' : ''),
        testid: 'public-board-overview-quality',
        sub: `${winLabel}回滚 ${n(winReverts)}/${n(winMerged)} · 7d ${perK(qual.reverts_7d_rate_per_1k ?? 0)} · 30d ${perK(qual.reverts_30d_rate_per_1k ?? 0)} · 30d 修复 ${n(qual.fix_forward_30d_count ?? 0)} 次`,
      };
    } else {
      qualityTile = {
        label: '近 7 天合入后质量稳定',
        value: perK(qual.reverts_7d_rate_per_1k ?? 0),
        href: prsHref,
        tone: qual.breached ? 'bad' : qual.attention ? 'warn' : 'good',
        testid: 'public-board-overview-quality',
        sub: `7d 回滚 ${n(qual.reverts_7d_count ?? 0)} 次 · 30d ${perK(qual.reverts_30d_rate_per_1k ?? 0)}（${n(qual.reverts_30d_count ?? 0)} 次）· 30d 修复 ${n(qual.fix_forward_30d_count ?? 0)} 次`,
      };
    }

    const healthHtml = `<div class="dv-block" data-testid="public-board-delivery-overview">
      ${tileGrid([
        {
          label: `${winLabel}默认分支合入与有效吞吐`,
          value: n(mergedCount),
          unit: 'PR',
          href: prsHref,
          tone: vel.breached ? 'bad' : '',
          sub: `${cohortText} · 目标 P90 ≤ ${n(vel.merge_p90_target_hours ?? 72)}h`,
        },
        qualityTile,
        {
          label: '开放 PR 冲突 / 高风险滞留',
          value: pct(gr.open_conflicts?.conflict_ratio_pct ?? 0),
          href: prsHref,
          tone: gr.open_conflicts?.breached || gr.high_risk_stale?.breached ? 'bad' : 'good',
          sub: `冲突 ${n(gr.open_conflicts?.conflicted_count ?? 0)}/${n(gr.open_conflicts?.open_non_draft_count ?? 0)} · 高风险 >${n(gr.high_risk_stale?.sla_hours ?? 24)}h 滞留 ${n(gr.high_risk_stale?.count ?? 0)} 个`,
        },
        {
          label: '主干 CI 红灯 / 发版与 Nightly',
          value: gr.main_ci?.status === 'broken' ? hours(gr.main_ci.red_duration_hours) : gr.main_ci?.status === 'healthy' ? '绿灯' : '—',
          href: ciHref,
          tone: gr.main_ci?.breached || rel.breached || nt.breached ? 'bad' : gr.main_ci?.status === 'broken' ? 'warn' : 'good',
          sub: `${releaseSummary} · ${nightlySummary}`,
        },
      ], 'dv-tiles-4')}
    </div>`;

    // 3. Single High-Craft 12-week Speed & Quality Interactive SVG Chart
    const trend = Array.isArray(dh.weekly_trend) ? dh.weekly_trend : [];
    const ovChartId = 'overview-speed-quality';
    const ovHidden = hiddenMap[ovChartId] instanceof Set ? hiddenMap[ovChartId] : new Set();
    const ovBars = [{ key: 'merged_count', label: '周合入数', color: 'seq-3', shape: 'bar' }];
    const ovLines = [
      { key: 'merge_p90_hours', label: 'P90 耗时', color: 's1' },
      { key: 'merge_p50_hours', label: 'P50 耗时', color: 's3', dashed: true },
    ];
    const quickLinks = [
      prsHref ? `<a href="${prsHref}">PR 效率明细 →</a>` : '',
      issuesHref ? `<a href="${issuesHref}">Issue 效率 →</a>` : '',
      ciHref ? `<a href="${ciHref}">CI 门禁 →</a>` : '',
    ].filter(Boolean).join('<span class="dv-sep">·</span>');

    const chartHtml = `<div class="card dv-chart-card" data-testid="public-board-overview-delivery-trend">
      <div class="dv-card-head">
        <div>
          <h3>近 12 周交付速度与质量趋势<span class="sub">默认分支周合入吞吐与 P50/P90 耗时（出现回滚的周标红）</span></h3>
        </div>
        ${quickLinks ? `<nav class="dv-quick-links" aria-label="细分效率入口">${quickLinks}</nav>` : ''}
      </div>
      <div class="dv-legend-bar">
        ${renderLegendPills(ovChartId, [...ovBars, ...ovLines], ovHidden)}
        <span class="dv-revert-hint"><i class="dv-key-bar" style="--c: var(--critical)"></i>该周存在回滚</span>
      </div>
      ${renderWeeklySvg({
        chartId: ovChartId,
        testid: 'public-board-overview-trend-svg',
        ariaLabel: '近 12 周默认分支 PR 合入吞吐、P50/P90 耗时与回滚趋势',
        points: trend,
        bars: ovBars,
        lines: ovLines,
        barUnit: 'count',
        lineUnit: 'hours',
        hiddenSet: ovHidden,
        height: 224,
        highlightBarFn: (pt, series) => Number(pt.reverts_count || 0) > 0 && (series.shape === 'bar' || series.key === 'merge_p90_hours'),
        tooltipBuilder: (pt) => [
          `${shortDay(pt.week_start)} 周`,
          `合入 PR：${n(pt.merged_count)} 个`,
          `合入耗时：P50 ${hours(pt.merge_p50_hours)} · P90 ${hours(pt.merge_p90_hours)}`,
          `合入回滚：${n(pt.reverts_count)} 次（${perK(pt.revert_rate_per_1k)}）${pt.fix_forward_count ? ` · 回归修复 ${n(pt.fix_forward_count)} 次` : ''}`,
        ].join('\n'),
      })}
      ${renderNotesFold(obs)}
    </div>`;

    return `<section class="dv-section" data-testid="public-board-overview-delivery" data-window="${esc(loadedKey)}">
      ${renderSectionHead('交付效能与质量健康', subParts.join(' · '), renderWindowBar(dh, opts))}
      ${renderInlineError(opts)}
      ${headlineHtml}
      ${healthHtml}
      ${chartHtml}
    </section>`;
  }

  // ---------------------------------------------------------------- B. Issue (#issues)
  function renderIssues(dh, opts = {}) {
    if (!dh || typeof dh !== 'object') return '';
    const winKey = WINDOW_KEYS.has(opts.window) ? opts.window : '7d';
    const loadedKey = WINDOW_KEYS.has(opts.loadedWindow) ? opts.loadedWindow : winKey;
    const winLabel = windowLabelOf(loadedKey);
    const hiddenMap = opts.hiddenSeries || {};
    const obs = dh.observability || null;
    const iss = obs?.issues || null;
    const win = obs?.window || null;
    const subText = win?.from && win?.to
      ? `${esc(winLabel)}（${esc(shortDay(win.from))} ~ ${esc(shortDay(win.to))}）· 响应速度、关闭周期与积压变化`
      : `${esc(winLabel)} · 响应速度、关闭周期与积压变化`;

    if (!obs) {
      return `<section class="dv-section" data-testid="public-board-delivery-issues" data-window="${esc(loadedKey)}">
        ${renderSectionHead('Issue 响应与周期效率', subText, renderWindowBar(dh, opts))}
        ${renderInlineError(opts)}
        ${renderMissingObservabilityCard('Issue 响应与周期效率')}
      </section>`;
    }

    const fmtDwellPair = (d) => (finite(d?.p50_hours)
      ? `${hours(d.p50_hours)} / ${hours(d.p90_hours)}`
      : '—');
    const byType = iss?.available && iss?.by_type && typeof iss.by_type === 'object' ? iss.by_type : null;
    const byTypeCollected = Boolean(byType && byType.available !== false);
    const byTypeUncollected = byType && finite(byType.uncollected_count) ? Number(byType.uncollected_count) : 0;
    const byTypeRows = byType
      ? [
          ['总计', iss, true],
          ['Feature', byTypeCollected ? (byType.feature || {}) : {}, byTypeCollected],
          ['Bug', byTypeCollected ? (byType.bug || {}) : {}, byTypeCollected],
        ].map(([label, group, known]) => `<tr>
          <td>${esc(label)}</td>
          <td class="num">${known ? n(group.opened) : '—'}</td>
          <td class="num">${known ? n(group.closed) : '—'}</td>
          <td class="num">${known ? n(group.open_backlog) : '—'}</td>
          <td class="num">${known ? pct(group.response_coverage_pct) : '—'}</td>
          <td class="num">${known ? fmtDwellPair(group.ttfr) : '—'}</td>
          <td class="num">${known ? fmtDwellPair(group.close_cycle) : '—'}</td>
          <td class="num">${known ? fmtDwellPair(group.lead_time) : '—'}</td>
          <td class="num">${known ? hours(group.waiting_human_avg_hours) : '—'}</td>
        </tr>`).join('')
      : '';
    let byTypeNote = '';
    if (byType && !byTypeCollected) {
      byTypeNote = `<p class="dv-card-note" data-testid="public-board-observability-issues-by-type-note">类型标签尚未完成回填采集${byTypeUncollected > 0 ? `（待回填 ${n(byTypeUncollected)} 项）` : ''}，Feature / Bug 暂以 — 表示未知而不按 0 统计。</p>`;
    } else if (byType && byTypeUncollected > 0) {
      byTypeNote = `<p class="dv-card-note" data-testid="public-board-observability-issues-by-type-note">类型标签已覆盖 ${pct(byType.label_coverage_pct)}（另有 ${n(byTypeUncollected)} 项历史 Issue 标签待回填，未计入 Feature / Bug 分项）。</p>`;
    }
    const byTypeTable = byTypeRows
      ? `<div class="table-wrap" style="margin-top:10px">
        <table data-testid="public-board-observability-issues-by-type" style="min-width:660px">
          <thead><tr><th>类型</th><th class="num">窗口新建</th><th class="num">窗口关闭</th><th class="num">开放积压</th><th class="num">首响覆盖</th><th class="num">首次响应 P50 / P90</th><th class="num">关闭周期 P50 / P90</th><th class="num">Lead Time P50 / P90</th><th class="num">等待人工均值</th></tr></thead>
          <tbody>${byTypeRows}</tbody>
        </table>
      </div>${byTypeNote}`
      : '';

    const metricsCard = `<div class="card" data-testid="public-board-observability-issues">
      <div class="dv-card-head">
        <h3>响应与关闭周期<span class="sub">仅含脱敏汇总计数与分位数</span></h3>
        ${iss?.available ? `<span class="dv-meta-chip num">窗口新建 ${n(iss.opened)} · 关闭 ${n(iss.closed)} · 开放积压 ${n(iss.open_backlog)}（净变化 ${signed(iss.net_change)}）</span>` : ''}
      </div>
      ${iss?.available
        ? `${tileGrid([
            {
              label: '首次响应覆盖率',
              value: pct(iss.response_coverage_pct),
              tone: finite(iss.response_coverage_pct) ? (iss.response_coverage_pct >= 80 ? 'good' : iss.response_coverage_pct >= 50 ? 'warn' : 'bad') : '',
              sub: `窗口新建 ${n(iss.opened)} · 关闭 ${n(iss.closed)}`,
            },
            {
              label: 'Issue 首次响应（TTFR）',
              value: `P50 ${hours(iss.ttfr?.p50_hours)}`,
              sub: `P90 ${hours(iss.ttfr?.p90_hours)} · ≤30m ${pct(iss.ttfr?.within_30m_pct)} · ≤1h ${pct(iss.ttfr?.within_1h_pct)}`,
            },
            {
              label: '工作 / 非工作时段 TTFR',
              value: `${hours(iss.ttfr?.working_hours?.p50_hours)} / ${hours(iss.ttfr?.non_working_hours?.p50_hours)}`,
              sub: `工作 P90 ${hours(iss.ttfr?.working_hours?.p90_hours)}（${n(iss.ttfr?.working_hours?.samples)}）· 非工作 P90 ${hours(iss.ttfr?.non_working_hours?.p90_hours)}（${n(iss.ttfr?.non_working_hours?.samples)}）`,
            },
            {
              label: 'Issue 关闭周期',
              value: `P50 ${hours(iss.close_cycle?.p50_hours)}`,
              sub: `P90 ${hours(iss.close_cycle?.p90_hours)} · 样本 ${n(iss.close_cycle?.samples)}`,
            },
            {
              label: 'Issue Lead Time',
              value: `P50 ${hours(iss.lead_time?.p50_hours)}`,
              sub: `P90 ${hours(iss.lead_time?.p90_hours)} · 样本 ${n(iss.lead_time?.samples)}`,
            },
            {
              label: '等待人工决策',
              value: hours(iss.waiting_human_avg_hours),
              sub: `均值 · P90 ${hours(iss.waiting_human_p90_hours)}`,
            },
          ], 'dv-tiles-3')}${byTypeTable}`
        : '<div class="empty">当前窗口暂未采集到 Issue 生命周期观测数据。</div>'}
    </div>`;

    const trend = Array.isArray(dh.weekly_trend) ? dh.weekly_trend : [];
    const chartId = 'issues-weekly';
    const hidden = hiddenMap[chartId] instanceof Set ? hiddenMap[chartId] : new Set();
    const bars = [
      { key: 'issue_created_count', label: '周新建', color: 'seq-3', shape: 'bar' },
      { key: 'issue_closed_count', label: '周关闭', color: 's3', shape: 'bar' },
    ];
    const lines = [{ key: 'issue_close_p50_hours', label: '关闭周期 P50', color: 's2' }];

    const trendCard = `<div class="card dv-chart-card" data-testid="public-board-issues-delivery-trend">
      <div class="dv-card-head">
        <h3>Issue 周度效率趋势（近 12 周）<span class="sub">周新建 / 周关闭吞吐与关闭周期 P50，空缺表示该周无样本</span></h3>
      </div>
      ${renderLegendPills(chartId, [...bars, ...lines], hidden)}
      ${renderWeeklySvg({
        chartId,
        testid: 'public-board-issues-trend-svg',
        ariaLabel: '近 12 周 Issue 新建、关闭吞吐与关闭周期 P50 趋势',
        emptyText: '近 12 周尚无 Issue 周期采样记录，待采集完成后呈现趋势',
        points: trend,
        bars,
        lines,
        barUnit: 'count',
        lineUnit: 'hours',
        hiddenSet: hidden,
        height: 196,
        tooltipBuilder: (pt) => [
          `${shortDay(pt.week_start)} 周`,
          `新建 Issue：${n(pt.issue_created_count)} · 关闭 Issue：${n(pt.issue_closed_count)}`,
          `关闭周期 P50：${hours(pt.issue_close_p50_hours)}`,
        ].join('\n'),
      })}
    </div>`;

    return `<section class="dv-section" data-testid="public-board-delivery-issues" data-window="${esc(loadedKey)}">
      ${renderSectionHead('Issue 响应与周期效率', subText, renderWindowBar(dh, opts))}
      ${renderInlineError(opts)}
      ${metricsCard}
      ${trendCard}
    </section>`;
  }

  // ---------------------------------------------------------------- C. PR (#prs)
  function renderDwellFunnel(obs) {
    const dwell = obs.dwell || {};
    const ttfr = dwell.ttfr || {};
    const stages = [
      {
        key: 'draft_to_ready',
        step: '①',
        label: 'Draft → Ready',
        color: 's7',
        summary: dwell.draft_to_ready || {},
        note: '草稿打磨停留',
      },
      {
        key: 'ttfr',
        step: '②',
        label: '首次有效反馈 (TTFR)',
        color: 's1',
        summary: ttfr,
        note: `≤30m ${pct(ttfr.within_30m_pct)} · ≤1h ${pct(ttfr.within_1h_pct)}`,
      },
      {
        key: 'review_to_approval',
        step: '③',
        label: '检视 → 正式批准',
        color: 's4',
        summary: dwell.review_to_approval || {},
        note: `往返 P50 ${rounds(dwell.review_rounds?.p50)} / P95 ${rounds(dwell.review_rounds?.p95)} · 退回 ${pct(dwell.changes_requested_rate_pct)}`,
      },
      {
        key: 'approval_to_merge',
        step: '④',
        label: '获批 → 合入',
        color: 's3',
        summary: dwell.approval_to_merge || {},
        note: '等待 CI、队列与解冲',
      },
    ];

    const p50Vals = stages.map((s) => (finite(s.summary?.p50_hours) ? Math.max(0, Number(s.summary.p50_hours)) : 0));
    const totalP50 = p50Vals.reduce((acc, v) => acc + v, 0);

    const flowBar = totalP50 > 0
      ? `<div class="dv-flow-bar" role="img" aria-label="PR 四段生命周期 P50 耗时比例分布" data-testid="public-board-dwell-bar">${stages.map((s, idx) => {
          const val = p50Vals[idx];
          if (val <= 0) return '';
          const share = (val / totalP50) * 100;
          const labelTip = `${s.step} ${s.label}\nP50：${hours(s.summary?.p50_hours)}（占四段和 ${share.toFixed(1)}%）\nP90：${hours(s.summary?.p90_hours)} · 样本 ${n(s.summary?.samples)}`;
          return `<span class="dv-flow-seg" style="flex-grow:${Math.max(val, totalP50 * 0.03).toFixed(3)};--c: var(--${s.color})"${tip(labelTip)}><span class="dv-flow-seg-lbl">${share >= 14 ? `${esc(s.step)} ${share.toFixed(0)}%` : ''}</span></span>`;
        }).join('')}</div>`
      : '<div class="dv-flow-bar is-empty" data-testid="public-board-dwell-bar" data-empty="true"><span>暂无四段停留 P50 样本</span></div>';

    const cards = stages.map((s, idx) => {
      const sum = s.summary || {};
      const share = totalP50 > 0 && finite(sum.p50_hours) ? `${((Math.max(0, Number(sum.p50_hours)) / totalP50) * 100).toFixed(0)}%` : null;
      return `<article class="dv-stage-card" data-stage="${s.key}" data-testid="public-board-dwell-stage-${s.key}">
        <div class="dv-stage-top">
          <span class="dv-stage-name"><i class="dv-stage-dot" style="--c: var(--${s.color})"></i>${esc(s.step)} ${esc(s.label)}</span>
          ${share ? `<span class="dv-stage-share num">${share}</span>` : ''}
        </div>
        <div class="dv-stage-val num">${hours(sum.p50_hours)}</div>
        <div class="dv-stage-sub num">P90 ${hours(sum.p90_hours)} · 样本 ${n(sum.samples)}</div>
        <div class="dv-stage-note">${esc(s.note)}</div>
      </article>`;
    }).join('');

    const footerMeta = [
      `<span><b>Ready → 合入总耗时</b> P50 ${esc(hours(dwell.ready_to_merge?.p50_hours))} / P90 ${esc(hours(dwell.ready_to_merge?.p90_hours))}（样本 ${n(dwell.ready_to_merge?.samples)}）</span>`,
      `<span><b>工作时段 TTFR</b> P50 ${esc(hours(ttfr.working_hours?.p50_hours))} / P90 ${esc(hours(ttfr.working_hours?.p90_hours))}（${n(ttfr.working_hours?.samples)}）</span>`,
      `<span><b>非工作时段 TTFR</b> P50 ${esc(hours(ttfr.non_working_hours?.p50_hours))} / P90 ${esc(hours(ttfr.non_working_hours?.p90_hours))}（${n(ttfr.non_working_hours?.samples)}）</span>`,
    ].join('');

    return `<div class="card" data-testid="public-board-observability-dwell">
      <div class="dv-card-head">
        <h3>PR 生命周期四段停留漏斗<span class="sub">按各阶段 P50 中位耗时呈现比例，悬停查看精确分位</span></h3>
      </div>
      ${flowBar}
      <div class="dv-stage-grid" data-testid="public-board-dwell-funnel">${cards}</div>
      <div class="dv-dwell-foot num">${footerMeta}</div>
    </div>`;
  }

  function renderPrs(dh, opts = {}) {
    if (!dh || typeof dh !== 'object') return '';
    const winKey = WINDOW_KEYS.has(opts.window) ? opts.window : '7d';
    const loadedKey = WINDOW_KEYS.has(opts.loadedWindow) ? opts.loadedWindow : winKey;
    const winLabel = windowLabelOf(loadedKey);
    const activeMetricKey = opts.prTrendMetric || 'merge_time';
    const activeMetric = PR_TREND_METRICS.find((m) => m.key === activeMetricKey) || PR_TREND_METRICS[0];
    const hiddenMap = opts.hiddenSeries || {};
    const obs = dh.observability || null;
    const gr = dh.guardrails || {};
    const vel = dh.velocity || {};
    const fa = dh.formal_approval || {};
    const cs = dh.change_size_reference || {};
    const win = obs?.window || null;

    const subText = [
      `默认分支 <code>${esc(dh.default_branch || opts.defaultBranch || 'main')}</code>`,
      win?.from && win?.to ? `${esc(winLabel)}（${esc(shortDay(win.from))} ~ ${esc(shortDay(win.to))}）` : esc(winLabel),
      '仅含脱敏汇总计数与比率',
    ].join(' · ');

    if (!obs) {
      const hr = gr.high_risk_stale || {};
      const cf = gr.open_conflicts || {};
      return `<section class="dv-section" data-testid="public-board-delivery-prs" data-window="${esc(loadedKey)}">
        ${renderSectionHead('PR 交付效率与质量观测', subText, renderWindowBar(dh, opts))}
        ${renderInlineError(opts)}
        <div class="card">
          <h3>默认分支 PR 运行护栏与批准参考</h3>
          ${tileGrid([
            { label: '7d 合入耗时 P50 / P90', value: hours(vel.merge_time_p50_hours), tone: vel.breached ? 'bad' : 'good', sub: `P90 ${hours(vel.merge_time_p90_hours)}（目标 ≤ ${n(vel.merge_p90_target_hours ?? 72)}h）· 轮次 P95 ${rounds(vel.review_rounds_p95)}` },
            { label: '开放 PR 合并冲突占比', value: pct(cf.conflict_ratio_pct ?? 0), tone: cf.breached ? 'bad' : 'good', sub: `冲突 ${n(cf.conflicted_count ?? 0)} / ${n(cf.open_non_draft_count ?? 0)} 开放非草稿（阈值 > ${n(cf.target_pct ?? 20)}%）` },
            { label: `高风险敏感 PR 滞留 >${n(hr.sla_hours ?? 24)}h`, value: n(hr.count ?? 0), tone: hr.breached ? 'bad' : 'good', sub: '仅统计计数，不含 PR 标题与作者' },
            { label: '非作者正式批准占比（只报数）', value: pct(fa.formal_approved_7d_rate_pct), sub: `人类 ${pct(fa.human_approved_7d_rate_pct)} · AI ${pct(fa.ai_approved_7d_rate_pct)}` },
          ], 'dv-tiles-4')}
        </div>
        ${renderMissingObservabilityCard('PR 交付漏斗与全链路观测')}
      </section>`;
    }

    const f = obs.funnel || {};
    const wip = obs.wip || {};
    const buckets = wip.aging_buckets || {};
    const conf = obs.conflicts || {};
    const qr = obs.quality_review || {};
    const ai = obs.ai_review || {};
    const roi = obs.ai_roi || {};
    const hr = gr.high_risk_stale || {};
    const cf = gr.open_conflicts || {};

    // 1. Delivery Funnel & Human vs Bot
    const authorRows = [['人类', f.human || {}], ['Bot', f.bot || {}]].map(([label, kind]) => `<tr>
      <td>${esc(label)}</td>
      <td class="num">${n(kind.prs)}</td>
      <td class="num">${pct(kind.share_pct)}</td>
      <td class="num">${n(kind.merged)}</td>
      <td class="num">${n(kind.closed_unmerged)}</td>
      <td class="num">${pct(kind.adoption_rate_pct)}</td>
      <td class="num">${pct(kind.multi_round_adoption_rate_pct)}</td>
      <td class="num">${perK(kind.revert_rate_per_1k)}</td>
      <td class="num">${finite(kind.median_changed_lines) ? `${n(Math.round(Number(kind.median_changed_lines)))} 行` : '—'}</td>
    </tr>`).join('');

    const funnelCard = `<div class="card" data-testid="public-board-observability-funnel">
      <div class="dv-card-head">
        <h3>交付漏斗与人类 vs Bot 作者对比<span class="sub">仅按作者类型汇总，不含作者登录名</span></h3>
      </div>
      ${tileGrid([
        { label: '新建 PR', value: n(f.opened), sub: `默认分支新建 ${n(f.opened_default)}` },
        { label: '默认分支合入', value: n(f.merged_default), sub: `其他分支合入 ${n(f.merged_other)}` },
        ...(f.throughput_30d ? [{
          label: '满 30 天有效合入',
          value: f.throughput_30d.samples ? `${n(f.throughput_30d.effective)} / ${n(f.throughput_30d.samples)}` : '暂无样本',
          sub: `同批回滚 ${n(f.throughput_30d.reverted)} 个（${perK(f.throughput_30d.revert_rate_per_1k)}）`,
        }] : []),
        { label: '关闭未合入（弃单）', value: n(f.closed_unmerged), sub: `未合入关闭率 ${pct(f.closed_unmerged_rate_pct)}` },
        { label: '净积压变化', value: signed(f.net_backlog_change), sub: `开放 ${n(wip.open_total)}（草稿 ${n(wip.draft)} · 非草稿 ${n(wip.non_draft)}）` },
      ], 'dv-tiles-5')}
      <div class="table-wrap" style="margin-top:10px">
        <table data-testid="public-board-observability-funnel-table" style="min-width:620px">
          <thead><tr><th>作者类型</th><th class="num">PR 数</th><th class="num">占比</th><th class="num">合入</th><th class="num">关闭未合入</th><th class="num">采纳率</th><th class="num">多轮采纳率</th><th class="num">回退率</th><th class="num">中位改动行数</th></tr></thead>
          <tbody>${authorRows}</tbody>
        </table>
      </div>
    </div>`;

    // 2. 4-stage Dwell Funnel
    const dwellCard = renderDwellFunnel(obs);

    // 3. Two-col: Aging & Waiting + Conflicts & Guardrails
    const agingItems = [
      { label: '< 24 小时', value: buckets.lt_24h, color: 'var(--s3)' },
      { label: '1 ~ 3 天', value: buckets.d1_3, color: 'var(--s1)' },
      { label: '3 ~ 7 天', value: buckets.d3_7, color: 'var(--s4)' },
      { label: '> 7 天', value: buckets.gt_7d, color: 'var(--s2)' },
    ];
    const agingMax = Math.max(1, ...agingItems.map((i) => Number(i.value || 0)));
    const agingBars = `<div class="bars">${agingItems.map((i) => {
      const val = Number(i.value || 0);
      const wPct = val > 0 ? Math.max(2, (val / agingMax) * 100) : 0;
      return `<span class="lbl">${esc(i.label)}</span><span class="track">${wPct > 0 ? `<span class="fill" style="width:${wPct.toFixed(1)}%;background:${i.color}"></span>` : ''}</span><span class="val">${n(i.value)}</span>`;
    }).join('')}</div>`;

    const agingCard = `<div class="card" data-testid="public-board-observability-aging">
      <div class="dv-card-head">
        <h3>开放 PR 老化分桶与等待对象<span class="sub">实时分布与高风险滞留护栏</span></h3>
        ${hr.breached ? badge(`高风险滞留 ${n(hr.count)} 个`, 'bad') : badge('无高风险滞留', 'good')}
      </div>
      ${agingBars}
      <div class="dv-mini-strip" style="margin-top:10px">
        ${tileGrid([
          { label: '等待检视', value: n(wip.waiting_review) },
          { label: '等待作者', value: n(wip.waiting_author) },
          { label: '等待 CI', value: n(wip.waiting_ci) },
          { label: '存在冲突', value: n(wip.conflicted), tone: Number(wip.conflicted) > 0 ? 'warn' : '' },
          { label: `高风险 >${n(hr.sla_hours ?? 24)}h`, value: n(hr.count ?? 0), tone: hr.breached ? 'bad' : 'good' },
        ], 'dv-tiles-compact')}
      </div>
    </div>`;

    const conflictsCard = `<div class="card" data-testid="public-board-observability-conflicts">
      <div class="dv-card-head">
        <h3>冲突与解冲<span class="sub">热点文件仅展示数量，不含文件路径</span></h3>
        ${cf.breached ? badge(`冲突率越线 >${n(cf.target_pct ?? 20)}%`, 'bad') : badge(`阈值 ≤${n(cf.target_pct ?? 20)}%`, 'good')}
      </div>
      ${tileGrid([
        { label: '开放 PR 冲突率', value: pct(conf.open_conflict_ratio_pct), tone: cf.breached ? 'bad' : 'good', sub: `${n(conf.conflicted)}/${n(conf.open_non_draft)} 开放非草稿` },
        { label: '合入前曾冲突率', value: pct(conf.ever_conflicted_rate_pct), sub: `样本 ${n(conf.ever_conflicted_merged_samples)} 个合入 PR` },
        { label: '单 PR 解冲次数', value: `P50 ${n(conf.resolution_count?.p50)}`, sub: `P90 ${n(conf.resolution_count?.p90)} · 样本 ${n(conf.resolution_count?.samples)}` },
        { label: '冲突热点文件', value: conf.hotspots_available ? `${n(conf.hotspots_count)} 个` : '暂不可用', sub: '仅展示数量，不含路径' },
      ], 'dv-tiles-2')}
    </div>`;

    // 4. Two-col: Review Quality & Change Size + AI Review & Non-Working ROI
    const sizeNote = cs.sample_count
      ? `改动规模参考（样本 ${n(cs.sample_count)}）：中位 ${n(cs.median_changed_lines)} 行 · 超过 200 行占比 ${pct(cs.over_200_lines_pct)} · 中位 ${n(cs.median_changed_files)} 个文件`
      : '改动规模参考：暂无默认分支合入样本';

    const qualityCard = `<div class="card" data-testid="public-board-observability-quality">
      <div class="dv-card-head">
        <h3>审阅质量与改动规模<span class="sub">默认分支合入 PR 客观观测</span></h3>
      </div>
      ${tileGrid([
        { label: '审阅覆盖率', value: pct(qr.review_coverage_rate_pct), sub: `默认分支合入样本 ${n(qr.merged_default_samples)}` },
        { label: '零审阅裸合率', value: pct(qr.bare_merge_rate_pct), tone: Number(qr.bare_merge_rate_pct) > 0 ? 'warn' : 'good', sub: `裸合 ${n(qr.bare_merge_count)} 个` },
        { label: '非作者正式批准占比（只报数）', value: pct(qr.formal_approved_rate_pct), sub: `人类 ${pct(qr.human_approved_rate_pct)} · AI ${pct(qr.ai_approved_rate_pct)}` },
        { label: '短期返工文件', value: `${n(qr.short_term_rework_files_count)} 个`, sub: '仅展示数量，不含路径' },
      ], 'dv-tiles-2')}
      <p class="dv-card-note">${esc(sizeNote)}</p>
    </div>`;

    const aiCard = `<div class="card" data-testid="public-board-observability-ai">
      <div class="dv-card-head">
        <h3>AI 检视与非工作时段投入<span class="sub">采纳解决率、驳回率与离线产出</span></h3>
      </div>
      ${tileGrid([
        { label: 'AI 检视发现', value: ai.available ? `${n(ai.findings_total)} 条` : '暂不可用', sub: ai.available ? `已解决 ${n(ai.resolved_total)} · 驳回 ${n(ai.dismissed_total)}` : '暂未采集 AI 检视发现' },
        { label: '必须修复（must-fix）', value: ai.available ? pct(ai.must_fix_resolution_rate_pct) : '—', sub: ai.available ? `已解决 ${n(ai.must_fix_resolved_total)} / ${n(ai.must_fix_total)}` : '暂无记录' },
        { label: '总采纳 / 驳回率', value: ai.available ? `${pct(ai.resolution_rate_pct)} / ${pct(ai.dismissed_rate_pct)}` : '—', sub: ai.available ? `平均每 PR 阻断项 ${finite(ai.avg_blocking_per_pr) ? Number(ai.avg_blocking_per_pr).toFixed(1) : '—'}` : '暂无记录' },
        { label: 'AI 非工作时段占比', value: pct(roi.non_working_share_pct), sub: `样本 ${n(roi.non_working_samples)}` },
      ], 'dv-tiles-2')}
      <p class="dv-card-note">仅按聚合计数统计，不包含具体评论正文、任务 ID 或模型成本。</p>
    </div>`;

    // 5. Multi-dimension PR Weekly Efficiency Trend (12 weeks)
    const trend = Array.isArray(dh.weekly_trend) ? dh.weekly_trend : [];
    const chartId = `prs-weekly-${activeMetric.key}`;
    const hidden = hiddenMap[chartId] instanceof Set ? hiddenMap[chartId] : new Set();
    const pills = PR_TREND_METRICS.map((m) => {
      const on = m.key === activeMetric.key;
      return `<button type="button" class="dv-metric-pill${on ? ' on' : ''}" data-delivery-pr-metric="${m.key}" data-testid="public-board-pr-trend-metric-${m.key}" aria-pressed="${on}">${esc(m.label)}</button>`;
    }).join('');

    let chartBody = '';
    if (activeMetric.kind === 'combo') {
      const bars = activeMetric.bars.map((b) => ({ ...b, shape: 'bar' }));
      const lines = activeMetric.lines;
      chartBody = `${renderLegendPills(chartId, [...bars, ...lines], hidden)}
        ${renderWeeklySvg({
          chartId,
          testid: 'public-board-prs-trend-svg',
          ariaLabel: `PR 近 12 周${activeMetric.label}趋势`,
          points: trend,
          bars,
          lines,
          barUnit: activeMetric.barUnit,
          lineUnit: activeMetric.lineUnit,
          hiddenSet: hidden,
          height: 204,
          tooltipBuilder: (pt) => [
            `${shortDay(pt.week_start)} 周`,
            `合入回滚：${n(pt.reverts_count)} 次（${perK(pt.revert_rate_per_1k)}）`,
            `回归修复归因：${n(pt.fix_forward_count)} 次`,
          ].join('\n'),
        })}`;
    } else {
      const lines = activeMetric.series;
      chartBody = `${renderLegendPills(chartId, lines, hidden)}
        ${renderWeeklySvg({
          chartId,
          testid: 'public-board-prs-trend-svg',
          ariaLabel: `PR 近 12 周${activeMetric.label}趋势`,
          points: trend,
          bars: [],
          lines,
          lineUnit: activeMetric.unit,
          hiddenSet: hidden,
          height: 204,
        })}`;
    }

    const trendCard = `<div class="card dv-chart-card" data-testid="public-board-prs-delivery-trend" data-metric="${esc(activeMetric.key)}">
      <div class="dv-card-head">
        <h3>PR 交付效率周度趋势（近 12 周）<span class="sub">按维度切换观测，空缺表示该周无可用样本</span></h3>
      </div>
      <div class="dv-metric-switch" role="group" aria-label="PR 趋势维度">${pills}</div>
      ${chartBody}
      ${renderWeeklyDataTable(trend)}
    </div>`;

    return `<section class="dv-section" data-testid="public-board-delivery-prs" data-window="${esc(loadedKey)}">
      ${renderSectionHead('PR 交付效率与质量观测', subText, renderWindowBar(dh, opts))}
      ${renderInlineError(opts)}
      ${funnelCard}
      ${dwellCard}
      <div class="grid wide">
        ${agingCard}
        ${conflictsCard}
      </div>
      <div class="grid wide">
        ${qualityCard}
        ${aiCard}
      </div>
      ${trendCard}
    </section>`;
  }

  // ---------------------------------------------------------------- D. CI (#ci)
  function renderCi(dh, opts = {}) {
    if (!dh || typeof dh !== 'object') return '';
    const winKey = WINDOW_KEYS.has(opts.window) ? opts.window : '7d';
    const loadedKey = WINDOW_KEYS.has(opts.loadedWindow) ? opts.loadedWindow : winKey;
    const winLabel = windowLabelOf(loadedKey);
    const activeMetricKey = opts.ciTrendMetric || 'pass_rate';
    const activeMetric = CI_TREND_METRICS.find((m) => m.key === activeMetricKey) || CI_TREND_METRICS[0];
    const hiddenMap = opts.hiddenSeries || {};
    const obs = dh.observability || null;
    const ciGate = obs?.ci_gate || null;
    const win = obs?.window || null;
    const subText = win?.from && win?.to
      ? `${esc(winLabel)}（${esc(shortDay(win.from))} ~ ${esc(shortDay(win.to))}）· PR 门禁首次通过率、重跑浪费率与耗时`
      : `${esc(winLabel)} · PR 门禁首次通过率、重跑浪费率与耗时`;

    if (!obs) {
      return `<section class="dv-section" data-testid="public-board-delivery-ci-gate" data-window="${esc(loadedKey)}">
        ${renderSectionHead('PR 门禁效率观测', subText, renderWindowBar(dh, opts))}
        ${renderInlineError(opts)}
        ${renderMissingObservabilityCard('PR 门禁效率观测')}
      </section>`;
    }

    const gateCard = `<div class="card" data-testid="public-board-observability-ci-gate">
      <div class="dv-card-head">
        <h3>PR 门禁效率<span class="sub">统计 PR 门禁 workflow_run 首次结果与重跑开销</span></h3>
      </div>
      ${ciGate?.available
        ? tileGrid([
            {
              label: '首次通过率',
              value: pct(ciGate.first_pass_rate_pct),
              tone: finite(ciGate.first_pass_rate_pct) ? (ciGate.first_pass_rate_pct >= 80 ? 'good' : ciGate.first_pass_rate_pct >= 60 ? 'warn' : 'bad') : '',
              sub: `采集运行 ${n(ciGate.runs)} 次`,
            },
            {
              label: '重跑浪费率',
              value: pct(ciGate.rerun_waste_rate_pct),
              tone: finite(ciGate.rerun_waste_rate_pct) && ciGate.rerun_waste_rate_pct > 20 ? 'warn' : '',
              sub: '因失败或抖动触发重跑的占比',
            },
            {
              label: '门禁耗时',
              value: `P50 ${hours(ciGate.duration?.p50_hours)}`,
              sub: `P90 ${hours(ciGate.duration?.p90_hours)} · 样本 ${n(ciGate.duration?.samples)}`,
            },
            {
              label: '合并队列出队率',
              value: ciGate.queue_exit_available ? pct(ciGate.queue_exit_rate_pct) : '暂不可用',
              sub: ciGate.queue_exit_available ? 'Merge Queue 出队事件统计' : '需 Merge Queue 事件采集',
            },
          ], 'dv-tiles-4')
        : '<div class="empty">当前窗口暂未采集到 PR 门禁 CI 运行数据。</div>'}
    </div>`;

    const trend = Array.isArray(dh.weekly_trend) ? dh.weekly_trend : [];
    const chartId = `ci-weekly-${activeMetric.key}`;
    const hidden = hiddenMap[chartId] instanceof Set ? hiddenMap[chartId] : new Set();
    const pills = CI_TREND_METRICS.map((m) => {
      const on = m.key === activeMetric.key;
      return `<button type="button" class="dv-metric-pill${on ? ' on' : ''}" data-delivery-ci-metric="${m.key}" data-testid="public-board-ci-trend-metric-${m.key}" aria-pressed="${on}">${esc(m.label)}</button>`;
    }).join('');

    const trendCard = `<div class="card dv-chart-card" data-testid="public-board-ci-delivery-trend" data-metric="${esc(activeMetric.key)}">
      <div class="dv-card-head">
        <h3>CI 门禁周度趋势（近 12 周）<span class="sub">切换查看首次通过率 / 重跑浪费率或门禁耗时 P50</span></h3>
      </div>
      <div class="dv-metric-switch" role="group" aria-label="CI 门禁趋势维度">${pills}</div>
      ${renderLegendPills(chartId, activeMetric.series, hidden)}
      ${renderWeeklySvg({
        chartId,
        testid: 'public-board-ci-trend-svg',
        ariaLabel: `CI 门禁近 12 周${activeMetric.label}趋势`,
        emptyText: '近 12 周尚无 PR 门禁 CI 运行采样，待采集完成后呈现趋势',
        points: trend,
        bars: [],
        lines: activeMetric.series,
        lineUnit: activeMetric.unit,
        hiddenSet: hidden,
        height: 196,
      })}
    </div>`;

    return `<section class="dv-section" data-testid="public-board-delivery-ci-gate" data-window="${esc(loadedKey)}">
      ${renderSectionHead('PR 门禁效率观测', subText, renderWindowBar(dh, opts))}
      ${renderInlineError(opts)}
      ${gateCard}
      ${trendCard}
    </section>`;
  }

  // ---------------------------------------------------------------- Interactive crosshair binding
  function bindCharts(root) {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    scope.querySelectorAll('svg[data-dv-chart]').forEach((svg) => {
      if (svg.dataset.dvBound === '1') return;
      svg.dataset.dvBound = '1';
      const cross = svg.querySelector('.trend-cross');
      const marks = Object.fromEntries(
        Array.from(svg.querySelectorAll('[data-dv-mark]')).map((el) => [el.dataset.dvMark, el]),
      );
      const show = (hit) => {
        const cx = hit.dataset.dvHitX;
        if (cross && cx) {
          cross.setAttribute('x1', cx);
          cross.setAttribute('x2', cx);
          cross.classList.add('on');
        }
        const pairs = String(hit.dataset.dvHitYs || '').split(',').filter(Boolean);
        Object.values(marks).forEach((m) => m.classList.remove('on'));
        pairs.forEach((entry) => {
          const idx = entry.indexOf(':');
          if (idx < 0) return;
          const k = entry.slice(0, idx);
          const y = entry.slice(idx + 1);
          const m = marks[k];
          if (m && y && cx) {
            m.setAttribute('cx', cx);
            m.setAttribute('cy', y);
            m.classList.add('on');
          }
        });
      };
      const clear = () => {
        if (cross) cross.classList.remove('on');
        Object.values(marks).forEach((m) => m.classList.remove('on'));
      };
      svg.addEventListener('pointerleave', clear);
      svg.querySelectorAll('.trend-hit[data-dv-hit-x]').forEach((hit) => {
        hit.addEventListener('pointerenter', () => show(hit));
        hit.addEventListener('focus', () => show(hit));
        hit.addEventListener('blur', clear);
      });
    });
  }

  window.GSBDeliveryView = {
    WINDOWS,
    PR_TREND_METRICS,
    CI_TREND_METRICS,
    niceScale,
    renderOverview,
    renderIssues,
    renderPrs,
    renderCi,
    renderWeeklySvg,
    bindCharts,
  };
})();
