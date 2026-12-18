import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  AiInsightCardBlock,
  CalloutBlock,
  CardBlock,
  CollapsibleBlock,
  ComparisonTableBlock,
  HealthMatrixBlock,
  HeroSummaryBlock,
  IncidentListBlock,
  KpiCardBlock,
  ManagedBoardBlock,
  ManagedBoardDataBinding,
  ManagedBoardDocument,
  ManagedBoardIncidentItem,
  ManagedBoardLink,
  ManagedBoardMatrixRow,
  ManagedBoardRootCause,
  ManagedBoardTrendSeries,
  ResponsiveGridBlock,
  SectionBlock,
  SplitBlock,
  StackBlock,
  TabsBlock,
  TrendChartBlock,
} from './managed-schema.js';
import { validateBoardDataPath } from './data.js';

export interface ManagedBoardAiStepRuntimeStatus {
  step_id: string;
  name: string;
  enabled: boolean;
  output_path: string;
  trigger_kind: string;
  status: 'idle' | 'queued' | 'running' | 'succeeded' | 'failed';
  last_task_id: string | null;
  last_triggered_at: number | null;
  last_completed_at: number | null;
  last_success_at: number | null;
  last_error: string | null;
  data_updated_at: string | null;
}

export interface ManagedBoardResolvedData {
  /** Loaded parsed JSON or UTF-8 string payloads keyed by normalized $BOARD_DATA_DIR relative path. */
  files: Record<string, { kind: 'json' | 'text'; value: unknown; mtimeIso: string }>;
  /** Live runtime status of each configured AI refresh step for fault-isolated rendering. */
  aiSteps: Record<string, ManagedBoardAiStepRuntimeStatus>;
  /** Timestamp of objective board render/refresh. */
  renderedAtIso: string;
}

function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]!));
}

function safeHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 2048 || /[\x00-\x1f\x7f\s]/.test(s)) return null;
  if (s.startsWith('https://') || s.startsWith('http://')) {
    try {
      const u = new URL(s);
      if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null;
      return s;
    } catch {
      return null;
    }
  }
  if (s.startsWith('#') || s.startsWith('./') || s.startsWith('/boards/')) {
    if (s.includes('\\') || s.includes('..')) return null;
    return s;
  }
  return null;
}

function formatTimeShort(isoOrMs: string | number | null | undefined): string {
  if (!isoOrMs) return '—';
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return String(isoOrMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

function lookupField(value: unknown, fieldPath?: string): unknown {
  if (!fieldPath) return value;
  let cur: any = value;
  for (const part of fieldPath.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function resolveBinding(binding: ManagedBoardDataBinding | null | undefined, resolved: ManagedBoardResolvedData): { value: unknown; mtimeIso: string } | null {
  if (!binding?.path) return null;
  const entry = resolved.files[binding.path];
  if (!entry) return null;
  const val = entry.kind === 'json' ? lookupField(entry.value, binding.field) : entry.value;
  if (val === undefined) return null;
  return { value: val, mtimeIso: entry.mtimeIso };
}

/** Collects all `$BOARD_DATA_DIR` relative paths referenced by blocks and AI steps in a document. */
export function collectReferencedDataPaths(doc: ManagedBoardDocument): string[] {
  const paths = new Set<string>();
  const walk = (blocks: readonly ManagedBoardBlock[]) => {
    for (const b of blocks) {
      if (b.data_source?.path) paths.add(b.data_source.path);
      if (b.type === 'ai_insight_card' && b.data_path) paths.add(b.data_path);
      if ('children' in b && Array.isArray(b.children)) walk(b.children);
      else if (b.type === 'tabs') {
        for (const tab of b.tabs) walk(tab.children);
      }
    }
  };
  walk(doc.blocks);
  for (const step of doc.ai_steps) {
    if (step.output_path) paths.add(step.output_path);
  }
  return [...paths];
}

/** Safely loads referenced `$BOARD_DATA_DIR` files for rendering (missing/corrupt files degrade gracefully). */
export async function loadManagedBoardResolvedData(
  boardDirectory: string | null | undefined,
  repositoryId: string,
  doc: ManagedBoardDocument,
  stepStatuses: readonly ManagedBoardAiStepRuntimeStatus[],
  nowMs = Date.now(),
): Promise<ManagedBoardResolvedData> {
  const files: ManagedBoardResolvedData['files'] = {};
  const dataRoot = boardDirectory ? join(boardDirectory, 'data', repositoryId) : null;
  if (dataRoot) {
    for (const rawPath of collectReferencedDataPaths(doc)) {
      let cleanPath: string;
      try {
        cleanPath = validateBoardDataPath(rawPath);
      } catch {
        continue;
      }
      const fullPath = join(dataRoot, ...cleanPath.split('/'));
      try {
        const info = await stat(fullPath);
        if (!info.isFile() || info.size > 2 * 1024 * 1024) continue;
        const text = await readFile(fullPath, 'utf8');
        const mtimeIso = new Date(info.mtimeMs).toISOString();
        if (cleanPath.toLowerCase().endsWith('.json')) {
          try {
            files[cleanPath] = { kind: 'json', value: JSON.parse(text), mtimeIso };
          } catch {
            files[cleanPath] = { kind: 'text', value: text, mtimeIso };
          }
        } else {
          files[cleanPath] = { kind: 'text', value: text, mtimeIso };
        }
      } catch {
        // Missing or unreadable data file must never break board rendering.
      }
    }
  }
  const aiSteps: Record<string, ManagedBoardAiStepRuntimeStatus> = {};
  for (const st of stepStatuses) {
    const fileEntry = files[st.output_path];
    aiSteps[st.step_id] = {
      ...st,
      data_updated_at: st.data_updated_at ?? fileEntry?.mtimeIso ?? null,
    };
  }
  return {
    files,
    aiSteps,
    renderedAtIso: new Date(nowMs).toISOString(),
  };
}

function renderLinks(links: readonly ManagedBoardLink[] | undefined): string {
  if (!links?.length) return '';
  const items = links
    .map(l => {
      const href = safeHref(l.href);
      if (!href) return '';
      const kindCls = l.kind ? ` mb-link-${esc(l.kind)}` : '';
      const target = href.startsWith('http') ? ' target="_blank" rel="noopener noreferrer"' : '';
      return `<a class="mb-evidence-link${kindCls}" href="${esc(href)}"${target}>${esc(l.label)}</a>`;
    })
    .filter(Boolean);
  return items.length ? `<div class="mb-links">${items.join('')}</div>` : '';
}

function renderHeroSummary(block: HeroSummaryBlock, resolved: ManagedBoardResolvedData): string {
  const bound = resolveBinding(block.data_source, resolved);
  const boundObj = bound && bound.value && typeof bound.value === 'object' && !Array.isArray(bound.value)
    ? (bound.value as Record<string, unknown>)
    : null;
  const conclusion = typeof boundObj?.conclusion === 'string' && boundObj.conclusion.trim()
    ? boundObj.conclusion.trim()
    : block.conclusion;
  const status = boundObj?.status === 'healthy' || boundObj?.status === 'warning' || boundObj?.status === 'critical' || boundObj?.status === 'neutral'
    ? boundObj.status
    : block.status;
  const statusMap = { healthy: '健康', warning: '关注', critical: '异常', neutral: '概览' } as const;
  const statusLabel = typeof boundObj?.status_label === 'string' && boundObj.status_label.trim()
    ? boundObj.status_label.trim()
    : (block.status_label || statusMap[status]);
  const aiStep = block.ai_step_id ? resolved.aiSteps[block.ai_step_id] : null;
  const highlights = Array.isArray(boundObj?.highlights)
    ? boundObj.highlights.filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, 6)
    : (block.highlights ?? []);

  const metaParts: string[] = [];
  if (block.audience) metaParts.push(`<span class="mb-meta-pill">面向：${esc(block.audience)}</span>`);
  if (block.time_range) metaParts.push(`<span class="mb-meta-pill">周期：${esc(block.time_range)}</span>`);
  metaParts.push(`<span class="mb-meta-pill">客观数据刷新：${esc(formatTimeShort(bound?.mtimeIso ?? resolved.renderedAtIso))}</span>`);
  if (aiStep) {
    const aiTime = aiStep.last_success_at ? formatTimeShort(aiStep.last_success_at) : (aiStep.data_updated_at ? formatTimeShort(aiStep.data_updated_at) : '待首次刷新');
    const aiStateText = aiStep.status === 'running' ? 'AI 分析中' : aiStep.status === 'queued' ? 'AI 排队中' : aiStep.status === 'failed' ? 'AI 上次失败（保留原结论）' : `AI 更新：${aiTime}`;
    metaParts.push(`<span class="mb-meta-pill mb-meta-ai mb-ai-state-${esc(aiStep.status)}">${esc(aiStateText)}</span>`);
  }

  return `<header class="mb-hero mb-tone-${esc(status)}" data-block-id="${esc(block.id)}" data-block-type="hero_summary">`
    + `<div class="mb-hero-top"><h2>${esc(block.title)}</h2><span class="mb-badge mb-badge-${esc(status)}">${esc(statusLabel)}</span></div>`
    + `<p class="mb-hero-conclusion">${esc(conclusion)}</p>`
    + (highlights.length ? `<ul class="mb-hero-highlights">${highlights.map(h => `<li>${esc(h)}</li>`).join('')}</ul>` : '')
    + `<div class="mb-hero-meta">${metaParts.join('')}</div>`
    + `</header>`;
}

function renderKpiCard(block: KpiCardBlock, resolved: ManagedBoardResolvedData): string {
  const bound = resolveBinding(block.data_source, resolved);
  let value: string | number = block.value;
  let delta = block.delta ?? '';
  let tone = block.tone;
  if (bound) {
    if (typeof bound.value === 'number' || typeof bound.value === 'string') {
      value = bound.value;
    } else if (bound.value && typeof bound.value === 'object' && !Array.isArray(bound.value)) {
      const obj = bound.value as Record<string, unknown>;
      if (typeof obj.value === 'number' || typeof obj.value === 'string') value = obj.value;
      if (typeof obj.delta === 'string') delta = obj.delta;
      if (obj.tone === 'good' || obj.tone === 'warning' || obj.tone === 'danger' || obj.tone === 'accent' || obj.tone === 'neutral') {
        tone = obj.tone;
      }
    }
  }
  const numValue = typeof value === 'number' ? value : Number(value);
  let thresholdBreached = false;
  if (block.threshold && Number.isFinite(numValue)) {
    const dir = block.threshold.direction ?? 'above';
    if (block.threshold.critical !== undefined && (dir === 'above' ? numValue >= block.threshold.critical : numValue <= block.threshold.critical)) {
      tone = 'danger';
      thresholdBreached = true;
    } else if (block.threshold.warn !== undefined && (dir === 'above' ? numValue >= block.threshold.warn : numValue <= block.threshold.warn)) {
      if (tone === 'neutral' || tone === 'good') tone = 'warning';
      thresholdBreached = true;
    }
  }
  const emphCls = block.emphasis === 'highlight' || thresholdBreached ? ' mb-kpi-highlight' : '';
  const dirIcon = block.delta_direction === 'up' ? '↑ ' : block.delta_direction === 'down' ? '↓ ' : '';
  return `<article class="mb-kpi mb-tone-${esc(tone)}${emphCls}" data-block-id="${esc(block.id)}" data-block-type="kpi_card">`
    + `<div class="mb-kpi-head"><span class="mb-kpi-title">${esc(block.title)}</span>${block.time_range ? `<span class="mb-kpi-range">${esc(block.time_range)}</span>` : ''}</div>`
    + `<div class="mb-kpi-value-row"><strong class="mb-kpi-value">${esc(value)}</strong>${block.unit ? `<span class="mb-kpi-unit">${esc(block.unit)}</span>` : ''}</div>`
    + (delta ? `<div class="mb-kpi-delta">${esc(dirIcon + delta)}</div>` : '')
    + (block.threshold?.label ? `<div class="mb-kpi-threshold${thresholdBreached ? ' is-breached' : ''}">${esc(block.threshold.label)}</div>` : '')
    + `<p class="mb-kpi-def">${esc(block.definition)}</p>`
    + `</article>`;
}

const CHART_SERIES_COLORS: Record<string, string> = {
  brand: 'var(--color-brand, #245de0)',
  good: 'var(--color-success, #24603d)',
  warning: 'var(--color-warning, #875a0a)',
  danger: 'var(--color-danger, #ad3039)',
  neutral: 'var(--color-status-neutral, #4b6172)',
};

function renderTrendChart(block: TrendChartBlock, resolved: ManagedBoardResolvedData): string {
  const bound = resolveBinding(block.data_source, resolved);
  let series: ManagedBoardTrendSeries[] = block.series;
  if (bound && Array.isArray(bound.value)) {
    const valid = bound.value.filter((s): s is ManagedBoardTrendSeries =>
      Boolean(s && typeof s === 'object' && typeof (s as any).name === 'string' && Array.isArray((s as any).points)),
    );
    if (valid.length) series = valid.slice(0, 6);
  }

  const allPoints = series.flatMap(s => s.points);
  const labels = series[0]?.points.map(p => p.label) ?? [];
  const granularityLabel = { daily: '按天', weekly: '按周', monthly: '按月', run: '按次' }[block.granularity ?? 'daily'] ?? '按天';

  let chartBody = '<div class="mb-empty">暂无趋势数据</div>';
  if (allPoints.length > 0 && labels.length > 0) {
    const W = 560;
    const H = 210;
    const padL = 44;
    const padR = 18;
    const padT = 18;
    const padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const vals = allPoints.map(p => p.value);
    if (block.threshold_value != null) vals.push(block.threshold_value);
    let minV = Math.min(...vals);
    let maxV = Math.max(...vals);
    if (block.chart_type === 'bar' && minV > 0) minV = 0;
    if (maxV === minV) { maxV += 1; minV = Math.max(0, minV - 1); }
    const range = maxV - minV || 1;
    const yOf = (v: number) => padT + plotH - ((v - minV) / range) * plotH;
    const xOf = (idx: number, count: number) => count <= 1 ? padL + plotW / 2 : padL + (idx / (count - 1)) * plotW;

    const gridLines: string[] = [];
    for (let i = 0; i <= 3; i++) {
      const val = minV + (range * i) / 3;
      const y = yOf(val).toFixed(1);
      gridLines.push(`<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--color-border-subtle, #e9eef5)" stroke-width="1"/>`);
      gridLines.push(`<text x="${padL - 6}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="var(--color-text-muted, #56657c)">${esc(Number(val.toFixed(1)))}${esc(block.y_unit ?? '')}</text>`);
    }

    let thresholdSvg = '';
    if (block.threshold_value != null) {
      const ty = yOf(block.threshold_value).toFixed(1);
      thresholdSvg = `<line x1="${padL}" y1="${ty}" x2="${W - padR}" y2="${ty}" stroke="var(--color-danger, #ad3039)" stroke-dasharray="4 3" stroke-width="1.5"/>`
        + (block.threshold_label ? `<text x="${W - padR}" y="${(Number(ty) - 4).toFixed(1)}" text-anchor="end" font-size="11" fill="var(--color-danger, #ad3039)">${esc(block.threshold_label)}</text>` : '');
    }

    const shapes: string[] = [];
    if (block.chart_type === 'bar') {
      const groupW = plotW / Math.max(labels.length, 1);
      const barW = Math.max(6, Math.min(28, (groupW * 0.72) / Math.max(series.length, 1)));
      series.forEach((s, sIdx) => {
        const color = CHART_SERIES_COLORS[s.tone ?? 'brand'] ?? CHART_SERIES_COLORS.brand;
        s.points.forEach((p, pIdx) => {
          const cx = padL + groupW * pIdx + groupW / 2;
          const offset = (sIdx - (series.length - 1) / 2) * (barW + 2);
          const x = (cx + offset - barW / 2).toFixed(1);
          const y = yOf(p.value);
          const h = Math.max(2, padT + plotH - y);
          const breach = p.highlight || (block.threshold_value != null && p.value > block.threshold_value && block.y_unit !== '%');
          const fill = breach ? 'var(--color-danger, #ad3039)' : color;
          shapes.push(`<rect x="${x}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="${fill}"><title>${esc(s.name)} · ${esc(p.label)}: ${esc(p.value)}${esc(block.y_unit ?? '')}</title></rect>`);
        });
      });
    } else {
      series.forEach(s => {
        const color = CHART_SERIES_COLORS[s.tone ?? 'brand'] ?? CHART_SERIES_COLORS.brand;
        const coords = s.points.map((p, idx) => `${xOf(idx, s.points.length).toFixed(1)},${yOf(p.value).toFixed(1)}`);
        if (coords.length > 1) {
          shapes.push(`<polyline fill="none" stroke="${color}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" points="${coords.join(' ')}"/>`);
        }
        s.points.forEach((p, idx) => {
          const cx = xOf(idx, s.points.length).toFixed(1);
          const cy = yOf(p.value).toFixed(1);
          const isHl = p.highlight === true;
          shapes.push(`<circle cx="${cx}" cy="${cy}" r="${isHl ? 5 : 3.5}" fill="${isHl ? 'var(--color-danger, #ad3039)' : color}" stroke="var(--color-surface, #ffffff)" stroke-width="1.5"><title>${esc(s.name)} · ${esc(p.label)}: ${esc(p.value)}${esc(block.y_unit ?? '')}</title></circle>`);
        });
      });
    }

    const step = labels.length > 8 ? Math.ceil(labels.length / 7) : 1;
    const xTicks = labels.map((lbl, idx) => {
      if (idx !== 0 && idx !== labels.length - 1 && idx % step !== 0) return '';
      const x = block.chart_type === 'bar'
        ? (padL + (plotW / labels.length) * idx + (plotW / labels.length) / 2).toFixed(1)
        : xOf(idx, labels.length).toFixed(1);
      return `<text x="${x}" y="${H - 10}" text-anchor="middle" font-size="11" fill="var(--color-text-muted, #56657c)">${esc(lbl)}</text>`;
    }).join('');

    const legend = `<div class="mb-chart-legend">${series.map(s => `<span class="mb-legend-item"><i style="background:${CHART_SERIES_COLORS[s.tone ?? 'brand'] ?? CHART_SERIES_COLORS.brand}"></i>${esc(s.name)}</span>`).join('')}</div>`;
    chartBody = `<div class="mb-chart-wrap"><svg class="mb-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(block.title)}">${gridLines.join('')}${thresholdSvg}${shapes.join('')}${xTicks}</svg></div>${legend}`;
  }

  return `<article class="mb-widget mb-trend-chart" data-block-id="${esc(block.id)}" data-block-type="trend_chart">`
    + `<div class="mb-widget-head"><div><h3>${esc(block.title)}</h3>${block.subtitle ? `<p class="mb-widget-sub">${esc(block.subtitle)}</p>` : ''}</div><span class="mb-chip">${esc(block.chart_type === 'bar' ? '柱状图' : '折线图')} · ${esc(granularityLabel)}</span></div>`
    + chartBody
    + (block.definition ? `<p class="mb-widget-def">${esc(block.definition)}</p>` : '')
    + `</article>`;
}

function renderHealthMatrix(block: HealthMatrixBlock, resolved: ManagedBoardResolvedData): string {
  const bound = resolveBinding(block.data_source, resolved);
  let rows: ManagedBoardMatrixRow[] = block.rows;
  if (bound && Array.isArray(bound.value)) {
    const valid = bound.value.filter((r): r is ManagedBoardMatrixRow =>
      Boolean(r && typeof r === 'object' && typeof (r as any).label === 'string' && Array.isArray((r as any).cells)),
    );
    if (valid.length) rows = valid.slice(0, 40);
  }
  const headCols = block.columns.map(c => `<th scope="col">${esc(c)}</th>`).join('');
  const bodyRows = rows.length
    ? rows.map(r => {
      const cells = block.columns.map((_, idx) => {
        const cell = r.cells[idx] ?? { status: 'unknown' as const, label: '—' };
        const href = safeHref(cell.href);
        const content = `<span class="mb-matrix-cell mb-status-${esc(cell.status)}"${cell.detail ? ` title="${esc(cell.detail)}"` : ''}>${esc(cell.label)}</span>`;
        return `<td>${href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${content}</a>` : content}</td>`;
      }).join('');
      return `<tr><th scope="row"><span class="mb-matrix-row-label">${esc(r.label)}</span>${r.meta ? `<span class="mb-matrix-row-meta">${esc(r.meta)}</span>` : ''}</th>${cells}</tr>`;
    }).join('')
    : `<tr><td colspan="${block.columns.length + 1}" class="mb-empty">暂无状态矩阵数据</td></tr>`;

  return `<article class="mb-widget mb-health-matrix" data-block-id="${esc(block.id)}" data-block-type="health_matrix">`
    + `<div class="mb-widget-head"><div><h3>${esc(block.title)}</h3>${block.subtitle ? `<p class="mb-widget-sub">${esc(block.subtitle)}</p>` : ''}</div></div>`
    + `<div class="mb-scroll-wrap"><table class="mb-table mb-matrix-table"><thead><tr><th scope="col">对象 / 分支</th>${headCols}</tr></thead><tbody>${bodyRows}</tbody></table></div>`
    + `</article>`;
}

function renderIncidentList(block: IncidentListBlock, resolved: ManagedBoardResolvedData): string {
  const bound = resolveBinding(block.data_source, resolved);
  let items: ManagedBoardIncidentItem[] = block.items;
  if (bound && Array.isArray(bound.value)) {
    const valid = bound.value.filter((it): it is ManagedBoardIncidentItem =>
      Boolean(it && typeof it === 'object' && typeof (it as any).title === 'string'),
    );
    items = valid.slice(0, 40);
  }
  const sevLabels = { critical: '严重', high: '高', medium: '中', low: '低' } as const;
  const listHtml = items.length
    ? `<ul class="mb-incident-list">${items.map(it => {
      const sev = it.severity === 'critical' || it.severity === 'high' || it.severity === 'medium' ? it.severity : 'low';
      return `<li class="mb-incident-item mb-sev-${esc(sev)}">`
        + `<div class="mb-incident-top"><span class="mb-badge mb-badge-${esc(sev)}">${esc(sevLabels[sev])}</span><strong class="mb-incident-title">${esc(it.title)}</strong>${it.status ? `<span class="mb-chip">${esc(it.status)}</span>` : ''}</div>`
        + (it.scope || it.occurred_at ? `<div class="mb-incident-meta">${it.scope ? `<span>范围：${esc(it.scope)}</span>` : ''}${it.occurred_at ? `<span>时间：${esc(it.occurred_at)}</span>` : ''}</div>` : '')
        + (it.summary ? `<p class="mb-incident-summary">${esc(it.summary)}</p>` : '')
        + renderLinks(it.links)
        + `</li>`;
    }).join('')}</ul>`
    : `<div class="mb-empty">${esc(block.empty_text || '当前无异常项。')}</div>`;

  return `<article class="mb-widget mb-incidents" data-block-id="${esc(block.id)}" data-block-type="incident_list">`
    + `<div class="mb-widget-head"><div><h3>${esc(block.title)}</h3>${block.subtitle ? `<p class="mb-widget-sub">${esc(block.subtitle)}</p>` : ''}</div><span class="mb-chip">${items.length} 项</span></div>`
    + listHtml
    + `</article>`;
}

function renderAiInsightCard(block: AiInsightCardBlock, resolved: ManagedBoardResolvedData): string {
  const stepStatus = block.step_id ? resolved.aiSteps[block.step_id] : null;
  const dataPath = block.data_path || stepStatus?.output_path || null;
  const fileEntry = dataPath ? resolved.files[dataPath] : null;

  let headline = block.headline || '';
  let summaryText = '';
  let rootCauses: ManagedBoardRootCause[] = block.root_causes ?? [];
  let recommendations: string[] = block.recommendations ?? [];
  let aiUpdatedAt = stepStatus?.last_success_at ? formatTimeShort(stepStatus.last_success_at) : (fileEntry?.mtimeIso ? formatTimeShort(fileEntry.mtimeIso) : null);

  // Fault isolation: if live $BOARD_DATA_DIR contains last-good AI analysis, prefer it even when the latest step run is queued or failed!
  if (fileEntry) {
    if (fileEntry.kind === 'json' && fileEntry.value && typeof fileEntry.value === 'object' && !Array.isArray(fileEntry.value)) {
      const obj = fileEntry.value as Record<string, unknown>;
      if (typeof obj.headline === 'string' && obj.headline.trim()) headline = obj.headline.trim();
      if (typeof obj.summary === 'string' && obj.summary.trim()) summaryText = obj.summary.trim();
      if (typeof obj.updated_at === 'string' && obj.updated_at.trim()) aiUpdatedAt = formatTimeShort(obj.updated_at);
      if (Array.isArray(obj.root_causes)) {
        const parsed = obj.root_causes.filter((rc): rc is ManagedBoardRootCause =>
          Boolean(rc && typeof rc === 'object' && typeof (rc as any).title === 'string' && typeof (rc as any).detail === 'string'),
        );
        if (parsed.length) rootCauses = parsed.slice(0, 12);
      }
      if (Array.isArray(obj.recommendations)) {
        const recs = obj.recommendations.filter((r): r is string => typeof r === 'string' && !!r.trim());
        if (recs.length) recommendations = recs.slice(0, 12);
      }
    } else if (fileEntry.kind === 'text' && typeof fileEntry.value === 'string' && fileEntry.value.trim()) {
      summaryText = fileEntry.value.trim().slice(0, 2000);
    }
  }

  const statusBadge = (() => {
    if (!stepStatus) return '<span class="mb-chip mb-ai-chip">AI 洞察</span>';
    if (stepStatus.status === 'running') return '<span class="mb-badge mb-badge-warning">AI 分析中（展示上次有效结果）</span>';
    if (stepStatus.status === 'queued') return '<span class="mb-badge mb-badge-info">AI 排队中（展示上次有效结果）</span>';
    if (stepStatus.status === 'failed') return '<span class="mb-badge mb-badge-danger">上次 AI 刷新失败（已保留上次有效结果）</span>';
    if (stepStatus.status === 'succeeded') return '<span class="mb-badge mb-badge-healthy">AI 已同步</span>';
    return '<span class="mb-chip mb-ai-chip">待运行</span>';
  })();

  const hasContent = Boolean(headline || summaryText || rootCauses.length || recommendations.length);
  const bodyHtml = hasContent
    ? (headline ? `<p class="mb-ai-headline">${esc(headline)}</p>` : '')
      + (summaryText ? `<p class="mb-ai-summary">${esc(summaryText)}</p>` : '')
      + (rootCauses.length
        ? `<div class="mb-ai-causes">${rootCauses.map(rc => `<div class="mb-ai-cause">`
          + `<h4>${esc(rc.title)}</h4>`
          + `<p>${esc(rc.detail)}</p>`
          + (rc.impact ? `<p class="mb-ai-kv"><strong>影响范围：</strong>${esc(rc.impact)}</p>` : '')
          + (rc.action ? `<p class="mb-ai-kv"><strong>建议动作：</strong>${esc(rc.action)}</p>` : '')
          + renderLinks(rc.evidence_links)
          + `</div>`).join('')}</div>`
        : '')
      + (recommendations.length
        ? `<div class="mb-ai-recs"><h4>重点建议</h4><ul>${recommendations.map(r => `<li>${esc(r)}</li>`).join('')}</ul></div>`
        : '')
    : `<div class="mb-empty">${esc(block.fallback_summary || '暂无 AI 归因内容。')}</div>`;

  const metaHtml = block.show_refresh_meta !== false
    ? `<div class="mb-ai-foot"><span>AI 分析更新：${esc(aiUpdatedAt ?? '尚未写入')}</span>${dataPath ? `<span>数据位：<code>${esc(dataPath)}</code></span>` : ''}</div>`
    : '';

  return `<article class="mb-widget mb-ai-card" data-block-id="${esc(block.id)}" data-block-type="ai_insight_card">`
    + `<div class="mb-widget-head"><div><h3>${esc(block.title)}</h3>${block.subtitle ? `<p class="mb-widget-sub">${esc(block.subtitle)}</p>` : ''}</div>${statusBadge}</div>`
    + bodyHtml
    + metaHtml
    + `</article>`;
}

function renderComparisonTable(block: ComparisonTableBlock, resolved: ManagedBoardResolvedData): string {
  const bound = resolveBinding(block.data_source, resolved);
  let rows = block.rows;
  if (bound && Array.isArray(bound.value)) {
    const valid = bound.value.filter((r): r is Record<string, string | number | boolean | null> =>
      Boolean(r && typeof r === 'object' && !Array.isArray(r)),
    );
    if (valid.length) rows = valid.slice(0, 60);
  }
  const head = block.columns.map(c => `<th scope="col" class="mb-align-${esc(c.align ?? 'left')}">${esc(c.label)}</th>`).join('');
  const body = rows.length
    ? rows.map(r => {
      const hl = r._highlight === true ? ' class="mb-row-highlight"' : '';
      const cells = block.columns.map(c => {
        const raw = r[c.key];
        const text = raw === null || raw === undefined ? '—' : typeof raw === 'boolean' ? (raw ? '是' : '否') : String(raw);
        return `<td class="mb-align-${esc(c.align ?? 'left')}" data-col-label="${esc(c.label)}">${esc(text)}</td>`;
      }).join('');
      return `<tr${hl}>${cells}</tr>`;
    }).join('')
    : `<tr><td colspan="${block.columns.length}" class="mb-empty">暂无对比数据</td></tr>`;

  const modeCls = block.mobile_mode === 'cards' ? ' mb-table-cards-mobile' : '';
  return `<article class="mb-widget mb-comparison-table" data-block-id="${esc(block.id)}" data-block-type="comparison_table">`
    + `<div class="mb-widget-head"><div><h3>${esc(block.title)}</h3>${block.subtitle ? `<p class="mb-widget-sub">${esc(block.subtitle)}</p>` : ''}</div></div>`
    + `<div class="mb-scroll-wrap"><table class="mb-table${modeCls}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`
    + (block.definition ? `<p class="mb-widget-def">${esc(block.definition)}</p>` : '')
    + `</article>`;
}

function renderBlock(block: ManagedBoardBlock, resolved: ManagedBoardResolvedData): string {
  switch (block.type) {
    case 'section': {
      const b = block as SectionBlock;
      return `<section class="mb-section${b.divider ? ' mb-section-divider' : ''}" data-block-id="${esc(b.id)}" data-block-type="section">`
        + `<div class="mb-section-head"><h2>${esc(b.title)}</h2>${b.description ? `<p class="mb-section-desc">${esc(b.description)}</p>` : ''}</div>`
        + `<div class="mb-section-body">${b.children.map(c => renderBlock(c, resolved)).join('')}</div>`
        + `</section>`;
    }
    case 'responsive_grid': {
      const b = block as ResponsiveGridBlock;
      return `<div class="mb-grid mb-grid-cols-${b.columns} mb-grid-tablet-${b.tablet_columns ?? 2} mb-gap-${esc(b.gap ?? 'md')}" data-block-id="${esc(b.id)}" data-block-type="responsive_grid">`
        + b.children.map(c => renderBlock(c, resolved)).join('')
        + `</div>`;
    }
    case 'split': {
      const b = block as SplitBlock;
      return `<div class="mb-split mb-split-${esc(b.ratio ?? '60-40')} mb-split-stack-${esc(b.stack_below ?? 'md')}" data-block-id="${esc(b.id)}" data-block-type="split">`
        + b.children.map(c => `<div class="mb-split-pane">${renderBlock(c, resolved)}</div>`).join('')
        + `</div>`;
    }
    case 'stack': {
      const b = block as StackBlock;
      return `<div class="mb-stack mb-stack-${esc(b.direction)} mb-gap-${esc(b.gap ?? 'md')}${b.wrap ? ' mb-stack-wrap' : ''}" data-block-id="${esc(b.id)}" data-block-type="stack">`
        + b.children.map(c => renderBlock(c, resolved)).join('')
        + `</div>`;
    }
    case 'card': {
      const b = block as CardBlock;
      return `<div class="mb-card mb-card-${esc(b.tone ?? 'default')}" data-block-id="${esc(b.id)}" data-block-type="card">`
        + (b.title || b.subtitle ? `<div class="mb-widget-head"><div>${b.title ? `<h3>${esc(b.title)}</h3>` : ''}${b.subtitle ? `<p class="mb-widget-sub">${esc(b.subtitle)}</p>` : ''}</div></div>` : '')
        + `<div class="mb-card-body">${b.children.map(c => renderBlock(c, resolved)).join('')}</div>`
        + `</div>`;
    }
    case 'collapsible': {
      const b = block as CollapsibleBlock;
      return `<details class="mb-collapsible" data-block-id="${esc(b.id)}" data-block-type="collapsible"${b.default_open ? ' open' : ''}>`
        + `<summary><span class="mb-collapsible-title">${esc(b.title)}</span>${b.summary ? `<span class="mb-collapsible-sub">${esc(b.summary)}</span>` : ''}</summary>`
        + `<div class="mb-collapsible-body">${b.children.map(c => renderBlock(c, resolved)).join('')}</div>`
        + `</details>`;
    }
    case 'tabs': {
      const b = block as TabsBlock;
      const tabButtons = b.tabs.map((t, idx) =>
        `<button type="button" class="mb-tab-btn${idx === 0 ? ' is-active' : ''}" role="tab" aria-selected="${idx === 0 ? 'true' : 'false'}" data-mb-tab-group="${esc(b.id)}" data-mb-tab-id="${esc(t.id)}">${esc(t.label)}</button>`,
      ).join('');
      const tabPanels = b.tabs.map((t, idx) =>
        `<div class="mb-tab-panel${idx === 0 ? ' is-active' : ''}" role="tabpanel" data-mb-tab-panel="${esc(b.id)}:${esc(t.id)}"${idx === 0 ? '' : ' hidden'}>${t.children.map(c => renderBlock(c, resolved)).join('')}</div>`,
      ).join('');
      return `<div class="mb-tabs" data-block-id="${esc(b.id)}" data-block-type="tabs">`
        + (b.title ? `<h3 class="mb-tabs-title">${esc(b.title)}</h3>` : '')
        + `<div class="mb-tab-bar" role="tablist">${tabButtons}</div>`
        + `<div class="mb-tab-panels">${tabPanels}</div>`
        + `</div>`;
    }
    case 'callout': {
      const b = block as CalloutBlock;
      return `<aside class="mb-callout mb-tone-${esc(b.tone)}" data-block-id="${esc(b.id)}" data-block-type="callout">`
        + (b.title ? `<div class="mb-callout-title">${esc(b.title)}</div>` : '')
        + `<p class="mb-callout-body">${esc(b.body)}</p>`
        + (b.definition_note ? `<p class="mb-callout-note">${esc(b.definition_note)}</p>` : '')
        + `</aside>`;
    }
    case 'hero_summary':
      return renderHeroSummary(block, resolved);
    case 'kpi_card':
      return renderKpiCard(block, resolved);
    case 'trend_chart':
      return renderTrendChart(block, resolved);
    case 'health_matrix':
      return renderHealthMatrix(block, resolved);
    case 'incident_list':
      return renderIncidentList(block, resolved);
    case 'ai_insight_card':
      return renderAiInsightCard(block, resolved);
    case 'comparison_table':
      return renderComparisonTable(block, resolved);
  }
}

/** Shared standalone responsive CSS aligned strictly with LaunchPad's `static/shell.css` design tokens. */
export const MANAGED_BOARD_STANDALONE_CSS = `
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;background:#f1f5f9;color:#17243b;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased}
.mb-root{container-type:inline-size;width:100%;max-width:1360px;margin:0 auto;padding:20px;display:flex;flex-direction:column;gap:20px;overflow-x:clip}
.mb-board-header{display:flex;flex-direction:column;gap:6px;padding-bottom:12px;border-bottom:1px solid #dce3ed}
.mb-board-header h1{margin:0;font-size:24px;line-height:1.3;font-weight:700;letter-spacing:-.02em;overflow-wrap:anywhere}
.mb-board-header p{margin:0;color:#56657c;font-size:14px;line-height:1.6}
.mb-board-meta{display:flex;flex-wrap:wrap;gap:8px;margin-top:4px;font-size:12px;color:#56657c}
.mb-section{display:flex;flex-direction:column;gap:12px;min-width:0}
.mb-section-divider{padding-top:16px;border-top:1px solid #dce3ed}
.mb-section-head h2{margin:0;font-size:18px;font-weight:650;line-height:1.35;color:#17243b}
.mb-section-desc{margin:4px 0 0;color:#56657c;font-size:13px}
.mb-section-body{display:flex;flex-direction:column;gap:14px;min-width:0}
.mb-grid{display:grid;min-width:0;align-items:stretch}
.mb-grid-cols-1{grid-template-columns:minmax(0,1fr)}
.mb-grid-cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}
.mb-grid-cols-3{grid-template-columns:repeat(3,minmax(0,1fr))}
.mb-grid-cols-4{grid-template-columns:repeat(4,minmax(0,1fr))}
.mb-gap-sm{gap:8px}.mb-gap-md{gap:14px}.mb-gap-lg{gap:20px}
.mb-split{display:grid;gap:16px;min-width:0;align-items:start}
.mb-split-50-50{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
.mb-split-60-40{grid-template-columns:minmax(0,1.5fr) minmax(0,1fr)}
.mb-split-65-35{grid-template-columns:minmax(0,1.85fr) minmax(0,1fr)}
.mb-split-70-30{grid-template-columns:minmax(0,2.33fr) minmax(0,1fr)}
.mb-split-pane{min-width:0;display:flex;flex-direction:column;gap:14px}
.mb-stack{display:flex;min-width:0}.mb-stack-vertical{flex-direction:column}.mb-stack-horizontal{flex-direction:row;align-items:stretch}.mb-stack-wrap{flex-wrap:wrap}
.mb-stack-horizontal>*{flex:1 1 220px;min-width:0}
.mb-card,.mb-widget,.mb-hero,.mb-kpi,.mb-collapsible,.mb-tabs{background:#ffffff;border:1px solid #dce3ed;border-radius:12px;padding:16px;box-shadow:0 1px 2px rgba(23,36,59,.05);min-width:0}
.mb-card-subtle{background:#f8fafc}.mb-card-accent{border-color:#9db8f8;background:#f6f9ff}
.mb-card-body{display:flex;flex-direction:column;gap:12px;min-width:0}
.mb-hero{display:flex;flex-direction:column;gap:10px;border-left:4px solid #245de0}
.mb-hero.mb-tone-healthy{border-left-color:#24603d}.mb-hero.mb-tone-warning{border-left-color:#875a0a}.mb-hero.mb-tone-critical{border-left-color:#ad3039}
.mb-hero-top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.mb-hero-top h2{margin:0;font-size:20px;line-height:1.3;font-weight:700}
.mb-hero-conclusion{margin:0;font-size:15px;line-height:1.65;color:#17243b}
.mb-hero-highlights{margin:0;padding-left:18px;color:#465770;display:flex;flex-direction:column;gap:4px;font-size:13px}
.mb-hero-meta{display:flex;flex-wrap:wrap;gap:8px;padding-top:6px;border-top:1px solid #e9eef5}
.mb-meta-pill{display:inline-flex;align-items:center;padding:3px 9px;border-radius:999px;background:#f8fafc;border:1px solid #dce3ed;color:#465770;font-size:12px}
.mb-meta-ai.mb-ai-state-failed{background:#fbeaea;border-color:#edc5c8;color:#ad3039}
.mb-meta-ai.mb-ai-state-running,.mb-meta-ai.mb-ai-state-queued{background:#fff2d9;border-color:#e9c27a;color:#875a0a}
.mb-badge{display:inline-flex;align-items:center;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap}
.mb-badge-healthy,.mb-badge-good{background:#e5f2e9;color:#24603d}
.mb-badge-warning,.mb-badge-medium{background:#fff2d9;color:#875a0a}
.mb-badge-critical,.mb-badge-danger,.mb-badge-high{background:#fbeaea;color:#ad3039}
.mb-badge-info,.mb-badge-neutral,.mb-badge-low{background:#e8f0fb;color:#2c5791}
.mb-chip{display:inline-flex;align-items:center;padding:2px 8px;border-radius:6px;background:#edf1f4;color:#4b6172;font-size:12px;font-weight:500;white-space:nowrap}
.mb-kpi{display:flex;flex-direction:column;gap:6px;position:relative}
.mb-kpi-highlight{border-color:#245de0;box-shadow:0 2px 8px rgba(36,93,224,.10)}
.mb-kpi.mb-tone-warning.mb-kpi-highlight{border-color:#e9c27a;background:#fffdf7}
.mb-kpi.mb-tone-danger.mb-kpi-highlight{border-color:#edc5c8;background:#fffafa}
.mb-kpi.mb-tone-good.mb-kpi-highlight{border-color:#93cfa7;background:#f7fcf9}
.mb-kpi-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}
.mb-kpi-title{font-size:13px;font-weight:600;color:#465770}
.mb-kpi-range{font-size:11px;color:#56657c}
.mb-kpi-value-row{display:flex;align-items:baseline;gap:4px;flex-wrap:wrap}
.mb-kpi-value{font-size:28px;line-height:1.15;font-weight:700;letter-spacing:-.02em;color:#17243b}
.mb-kpi-unit{font-size:14px;color:#56657c;font-weight:500}
.mb-kpi-delta{font-size:12px;font-weight:600;color:#245de0}
.mb-kpi.mb-tone-good .mb-kpi-delta{color:#24603d}.mb-kpi.mb-tone-warning .mb-kpi-delta{color:#875a0a}.mb-kpi.mb-tone-danger .mb-kpi-delta{color:#ad3039}
.mb-kpi-threshold{font-size:11px;color:#56657c}
.mb-kpi-threshold.is-breached{color:#ad3039;font-weight:600}
.mb-kpi-def,.mb-widget-def{margin:4px 0 0;font-size:12px;line-height:1.55;color:#56657c}
.mb-widget-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:12px;flex-wrap:wrap}
.mb-widget-head h3{margin:0;font-size:16px;font-weight:650;line-height:1.35}
.mb-widget-sub{margin:3px 0 0;font-size:12px;color:#56657c}
.mb-chart-wrap{width:100%;overflow-x:auto}
.mb-chart-svg{display:block;width:100%;height:auto;max-height:240px}
.mb-chart-legend{display:flex;flex-wrap:wrap;gap:12px;margin-top:8px;font-size:12px;color:#465770}
.mb-legend-item{display:inline-flex;align-items:center;gap:6px}
.mb-legend-item i{display:inline-block;width:10px;height:10px;border-radius:3px}
.mb-scroll-wrap{width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch}
.mb-table{width:100%;border-collapse:collapse;font-size:13px}
.mb-table th,.mb-table td{padding:9px 10px;border-bottom:1px solid #e9eef5;text-align:left;vertical-align:middle}
.mb-table thead th{background:#f8fafc;color:#465770;font-weight:600;white-space:nowrap}
.mb-align-right{text-align:right!important}.mb-align-center{text-align:center!important}
.mb-row-highlight td{background:#edf2ff;font-weight:600}
.mb-matrix-row-label{display:block;font-weight:600;color:#17243b}
.mb-matrix-row-meta{display:block;font-size:11px;color:#56657c;font-weight:400}
.mb-matrix-cell{display:inline-flex;align-items:center;padding:3px 9px;border-radius:6px;font-size:12px;font-weight:600;white-space:nowrap}
.mb-status-pass{background:#e5f2e9;color:#24603d}
.mb-status-warn{background:#fff2d9;color:#875a0a}
.mb-status-fail{background:#fbeaea;color:#ad3039}
.mb-status-running{background:#e8f0fb;color:#2c5791}
.mb-status-unknown{background:#edf1f4;color:#4b6172}
.mb-incident-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}
.mb-incident-item{padding:12px;border:1px solid #e9eef5;border-radius:8px;background:#f8fafc;display:flex;flex-direction:column;gap:6px}
.mb-incident-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.mb-incident-title{font-size:14px;color:#17243b;overflow-wrap:anywhere}
.mb-incident-meta{display:flex;flex-wrap:wrap;gap:12px;font-size:12px;color:#56657c}
.mb-incident-summary{margin:0;font-size:13px;color:#465770;line-height:1.55}
.mb-links{display:flex;flex-wrap:wrap;gap:8px;margin-top:4px}
.mb-evidence-link{display:inline-flex;align-items:center;padding:3px 9px;border-radius:6px;background:#edf2ff;color:#245de0;text-decoration:none;font-size:12px;font-weight:500}
.mb-evidence-link:hover{text-decoration:underline}
.mb-ai-card{border-color:#b9cdec;background:linear-gradient(180deg,#f8fbff 0%,#ffffff 100%)}
.mb-ai-headline{margin:0 0 10px;font-size:15px;font-weight:650;color:#17243b;line-height:1.5}
.mb-ai-summary{margin:0 0 10px;font-size:13px;color:#465770;white-space:pre-wrap;line-height:1.6}
.mb-ai-causes{display:flex;flex-direction:column;gap:10px;margin-bottom:10px}
.mb-ai-cause{padding:10px 12px;background:#ffffff;border:1px solid #dce3ed;border-radius:8px}
.mb-ai-cause h4{margin:0 0 4px;font-size:14px;color:#17243b}
.mb-ai-cause p{margin:0 0 4px;font-size:13px;color:#465770;line-height:1.55}
.mb-ai-kv{font-size:12px!important}
.mb-ai-recs h4{margin:0 0 6px;font-size:13px;color:#17243b}
.mb-ai-recs ul{margin:0;padding-left:18px;font-size:13px;color:#465770;display:flex;flex-direction:column;gap:4px}
.mb-ai-foot{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;margin-top:12px;padding-top:8px;border-top:1px solid #e9eef5;font-size:12px;color:#56657c}
.mb-ai-foot code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;background:#edf1f4;padding:1px 5px;border-radius:4px}
.mb-callout{padding:12px 14px;border-radius:10px;border:1px solid #b9cdec;background:#e8f0fb;color:#17243b}
.mb-callout.mb-tone-warning{border-color:#e9c27a;background:#fff2d9}
.mb-callout.mb-tone-success{border-color:#93cfa7;background:#e5f2e9}
.mb-callout.mb-tone-danger{border-color:#edc5c8;background:#fbeaea}
.mb-callout.mb-tone-neutral{border-color:#dce3ed;background:#f8fafc}
.mb-callout-title{font-weight:650;margin-bottom:4px;font-size:14px}
.mb-callout-body{margin:0;font-size:13px;line-height:1.6}
.mb-callout-note{margin:6px 0 0;font-size:12px;color:#465770}
.mb-collapsible summary{cursor:pointer;display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:8px;font-weight:650;list-style:none}
.mb-collapsible summary::-webkit-details-marker{display:none}
.mb-collapsible-sub{font-size:12px;font-weight:400;color:#56657c}
.mb-collapsible-body{margin-top:12px;display:flex;flex-direction:column;gap:12px}
.mb-tabs-title{margin:0 0 10px;font-size:16px}
.mb-tab-bar{display:flex;flex-wrap:wrap;gap:6px;border-bottom:1px solid #dce3ed;padding-bottom:8px;margin-bottom:12px}
.mb-tab-btn{appearance:none;border:1px solid #dce3ed;background:#f8fafc;color:#465770;border-radius:7px;padding:6px 12px;font-size:13px;font-weight:500;cursor:pointer;min-height:34px}
.mb-tab-btn.is-active{background:#edf2ff;border-color:#245de0;color:#245de0;font-weight:650}
.mb-tab-panel{display:flex;flex-direction:column;gap:12px}
.mb-tab-panel[hidden]{display:none}
.mb-empty{padding:14px;text-align:center;color:#56657c;background:#f8fafc;border-radius:8px;font-size:13px}
@media (max-width:1024px){
  .mb-grid-cols-4{grid-template-columns:repeat(2,minmax(0,1fr))}
  .mb-split-stack-lg{grid-template-columns:minmax(0,1fr)}
}
@media (max-width:820px){
  .mb-grid-cols-3,.mb-grid-cols-4{grid-template-columns:repeat(2,minmax(0,1fr))}
  .mb-grid-tablet-1{grid-template-columns:minmax(0,1fr)}
  .mb-split{grid-template-columns:minmax(0,1fr)}
}
@media (max-width:520px){
  .mb-root{padding:12px;gap:14px}
  .mb-grid-cols-2,.mb-grid-cols-3,.mb-grid-cols-4{grid-template-columns:minmax(0,1fr)}
  .mb-card,.mb-widget,.mb-hero,.mb-kpi,.mb-collapsible,.mb-tabs{padding:12px}
  .mb-kpi-value{font-size:24px}
  .mb-table-cards-mobile thead{display:none}
  .mb-table-cards-mobile tbody tr{display:flex;flex-direction:column;gap:4px;padding:10px;border:1px solid #dce3ed;border-radius:8px;margin-bottom:8px;background:#ffffff}
  .mb-table-cards-mobile tbody td{display:flex;justify-content:space-between;gap:10px;padding:4px 0;border:0;text-align:right!important}
  .mb-table-cards-mobile tbody td::before{content:attr(data-col-label);color:#56657c;font-weight:600;text-align:left}
}
@container (max-width:1024px){
  .mb-grid-cols-4{grid-template-columns:repeat(2,minmax(0,1fr))}
  .mb-split-stack-lg{grid-template-columns:minmax(0,1fr)}
}
@container (max-width:820px){
  .mb-grid-cols-3,.mb-grid-cols-4{grid-template-columns:repeat(2,minmax(0,1fr))}
  .mb-grid-tablet-1{grid-template-columns:minmax(0,1fr)}
  .mb-split{grid-template-columns:minmax(0,1fr)}
}
@container (max-width:520px){
  .mb-root{padding:12px;gap:14px}
  .mb-grid-cols-2,.mb-grid-cols-3,.mb-grid-cols-4{grid-template-columns:minmax(0,1fr)}
  .mb-card,.mb-widget,.mb-hero,.mb-kpi,.mb-collapsible,.mb-tabs{padding:12px}
  .mb-kpi-value{font-size:24px}
  .mb-table-cards-mobile thead{display:none}
  .mb-table-cards-mobile tbody tr{display:flex;flex-direction:column;gap:4px;padding:10px;border:1px solid #dce3ed;border-radius:8px;margin-bottom:8px;background:#ffffff}
  .mb-table-cards-mobile tbody td{display:flex;justify-content:space-between;gap:10px;padding:4px 0;border:0;text-align:right!important}
  .mb-table-cards-mobile tbody td::before{content:attr(data-col-label);color:#56657c;font-weight:600;text-align:left}
}
`;

// Minimal deterministic tab-switcher & iframe height reporter used ONLY on published pages under the independent board origin.
const PUBLISHED_INTERACTIVE_SCRIPT = `<script>(function(){function report(){try{if(window.parent&&window.parent!==window){var h=Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0);if(h>0)window.parent.postMessage({type:'board:resize',height:h},window.location.origin);}}catch(e){}}document.addEventListener('click',function(e){var btn=e.target&&e.target.closest&&e.target.closest('.mb-tab-btn');if(!btn)return;var g=btn.getAttribute('data-mb-tab-group'),id=btn.getAttribute('data-mb-tab-id');if(!g||!id)return;var root=btn.closest('.mb-tabs');if(!root)return;root.querySelectorAll('.mb-tab-btn[data-mb-tab-group="'+g+'"]').forEach(function(b){var on=b.getAttribute('data-mb-tab-id')===id;b.classList.toggle('is-active',on);b.setAttribute('aria-selected',on?'true':'false');});root.querySelectorAll('.mb-tab-panel').forEach(function(p){var on=p.getAttribute('data-mb-tab-panel')===g+':'+id;p.classList.toggle('is-active',on);p.hidden=!on;});report();});window.addEventListener('load',report);window.addEventListener('resize',report);if(typeof ResizeObserver==='function'){try{new ResizeObserver(report).observe(document.documentElement);}catch(e){}}report();})();</script>`;

export function renderManagedBoardHtml(
  doc: ManagedBoardDocument,
  resolved: ManagedBoardResolvedData,
  options: { repoFullName: string; mode: 'published' | 'sandbox'; revision?: number },
): string {
  const blocksHtml = doc.blocks.map(b => renderBlock(b, resolved)).join('');
  const metaItems = [
    `<span>项目：${esc(options.repoFullName)}</span>`,
    ...(options.revision ? [`<span>版本：v${options.revision}</span>`] : []),
    `<span>渲染时间：${esc(formatTimeShort(resolved.renderedAtIso))}</span>`,
  ];
  const script = options.mode === 'published' ? PUBLISHED_INTERACTIVE_SCRIPT : '';
  return `<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${esc(doc.title)}</title>\n<style>${MANAGED_BOARD_STANDALONE_CSS}</style>\n</head>\n<body>\n<main class="mb-root">\n<div class="mb-board-header"><h1>${esc(doc.title)}</h1>${doc.subtitle ? `<p>${esc(doc.subtitle)}</p>` : ''}<div class="mb-board-meta">${metaItems.join('')}</div></div>\n${blocksHtml}\n</main>\n${script}\n</body>\n</html>\n`;
}
