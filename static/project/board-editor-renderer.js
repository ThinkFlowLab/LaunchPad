// Trusted DOM renderer and built-in component catalog for LaunchPad's logged-in Public Board Visual Editor.
// Renders all 8 layout primitives and 7 recommended business widgets strictly with safe DOM APIs (zero untrusted innerHTML/scripts).

const BOARD_EDITOR_COMPONENT_CATALOG = [
  // 8 Basic Layout & Responsive Primitives
  { type: 'section', category: 'layout', name: '页面分区容器（Section）', desc: '带标题、说明与分隔线的业务分区' },
  { type: 'responsive_grid', category: 'layout', name: '响应式多列网格（Grid）', desc: '1/2/3/4 列，在平板与手机端自动折行' },
  { type: 'split', category: 'layout', name: '主次分栏（Split）', desc: '宽屏左右分栏，窄屏自动上下堆叠' },
  { type: 'stack', category: 'layout', name: '堆叠容器（Stack）', desc: '纵向或横向弹性堆叠排布子区块' },
  { type: 'card', category: 'layout', name: '统一卡片容器（Card）', desc: '统一圆角、边框与内边距的内容容器' },
  { type: 'collapsible', category: 'layout', name: '折叠详情块（Collapsible）', desc: '默认收起次要说明与长明细，保持首屏精炼' },
  { type: 'tabs', category: 'layout', name: '分组页签（Tabs）', desc: '在同一区域按维度分组切换展示内容' },
  { type: 'callout', category: 'layout', name: '口径与提示块（Callout）', desc: '清晰交代统计口径、时间范围与风险提示' },
  // 7 Recommended Business & Metric Widgets
  { type: 'hero_summary', category: 'widget', name: '主题与总体结论头卡', desc: '展示看板主题、核心结论、健康状态与数据/AI 刷新时间' },
  { type: 'kpi_card', category: 'widget', name: '重点强调 KPI 指标卡', desc: '数值、同比变化、口径说明与阈值高亮' },
  { type: 'trend_chart', category: 'widget', name: '趋势图表（折线 / 柱状）', desc: '多端自适应 SVG 趋势图，支持基线阈值与异常点强调' },
  { type: 'health_matrix', category: 'widget', name: '状态健康矩阵', desc: '多分支/多测试套件状态一览，窄屏平滑横向滚动' },
  { type: 'incident_list', category: 'widget', name: '异常与失败明细列表', desc: '按严重程度列出问题并附 Issue / PR / Actions 证据链接' },
  { type: 'ai_insight_card', category: 'widget', name: 'AI 归因与洞察卡', desc: '展示 AI 刷新步骤写入的底层原因、建议动作与更新时间' },
  { type: 'comparison_table', category: 'widget', name: '结构化对比表', desc: '多维横向对比，窄屏支持卡片折行或横向滚动' },
];

const BOARD_EDITOR_TYPE_LABELS = Object.fromEntries(BOARD_EDITOR_COMPONENT_CATALOG.map(c => [c.type, c.name]));
const BOARD_CONTAINER_TYPES = new Set(['section', 'responsive_grid', 'split', 'stack', 'card', 'collapsible', 'tabs']);

function generateBoardBlockId(prefix = 'blk') {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${rand}`.toLowerCase();
}

function createDefaultBoardBlock(type, repoFullName = 'owner/repo') {
  const id = generateBoardBlockId(type.split('_')[0]);
  switch (type) {
    case 'section':
      return { id, type, title: '新建分区', description: '说明本分区关注的核心问题与时间范围。', divider: true, children: [] };
    case 'responsive_grid':
      return { id, type, columns: 3, tablet_columns: 2, mobile_columns: 1, gap: 'md', children: [] };
    case 'split':
      return { id, type, ratio: '60-40', stack_below: 'md', children: [] };
    case 'stack':
      return { id, type, direction: 'vertical', gap: 'md', wrap: true, children: [] };
    case 'card':
      return { id, type, title: '信息卡片', subtitle: '', tone: 'default', children: [] };
    case 'collapsible':
      return { id, type, title: '展开查看详情与口径', summary: '补充说明', default_open: false, children: [] };
    case 'tabs':
      return {
        id,
        type,
        title: '分组视图',
        tabs: [
          { id: 'tab_a', label: '分组 A', children: [] },
          { id: 'tab_b', label: '分组 B', children: [] },
        ],
      };
    case 'callout':
      return { id, type, title: '统计口径说明', tone: 'info', body: '说明指标的数据来源、排除条件与刷新频率。', definition_note: '' };
    case 'hero_summary':
      return {
        id,
        type,
        title: `${repoFullName} 总体结论`,
        conclusion: '用一句话给出当前最值得关注的总体判断。',
        status: 'healthy',
        status_label: '整体健康',
        audience: '团队与协作者',
        time_range: '最近 7 天',
        highlights: ['重点变化或风险项 1'],
      };
    case 'kpi_card':
      return {
        id,
        type,
        title: '关键指标',
        value: '98.2',
        unit: '%',
        delta: '+0.8% 较上周',
        delta_direction: 'up',
        tone: 'good',
        emphasis: 'normal',
        definition: '说明该指标的精确计算口径与统计范围。',
        time_range: '最近 7 天',
        threshold: { warn: 95, critical: 90, direction: 'below', label: '低于 95% 关注' },
      };
    case 'trend_chart':
      return {
        id,
        type,
        title: '关键指标趋势',
        subtitle: '近 7 期变化趋势',
        chart_type: 'line',
        granularity: 'daily',
        y_unit: '%',
        threshold_value: 95,
        threshold_label: '目标基线 95%',
        definition: '按自然日统计主干运行趋势。',
        series: [
          {
            name: '主干指标',
            tone: 'brand',
            points: [
              { label: 'D-4', value: 96.2 },
              { label: 'D-3', value: 94.1, highlight: true },
              { label: 'D-2', value: 97.0 },
              { label: 'D-1', value: 97.8 },
              { label: '今日', value: 98.2 },
            ],
          },
        ],
      };
    case 'health_matrix':
      return {
        id,
        type,
        title: '多分支健康矩阵',
        subtitle: '核心套件最新状态',
        columns: ['单元测试', '集成测试', 'E2E'],
        rows: [
          {
            label: 'main',
            meta: '默认分支',
            cells: [
              { status: 'pass', label: '通过' },
              { status: 'pass', label: '通过' },
              { status: 'warn', label: '重试通过' },
            ],
          },
        ],
      };
    case 'incident_list':
      return {
        id,
        type,
        title: '近期异常明细',
        subtitle: '附带可追溯证据链接',
        empty_text: '暂无异常项。',
        items: [
          {
            title: '示例失败项',
            severity: 'medium',
            status: '排查中',
            scope: 'main / ci',
            occurred_at: '最近 24h',
            summary: '简述问题现象与影响范围。',
            links: [{ label: '查看 Actions', href: `https://github.com/${repoFullName}/actions`, kind: 'actions' }],
          },
        ],
      };
    case 'ai_insight_card':
      return {
        id,
        type,
        title: 'AI 归因与洞察',
        subtitle: '由 AI 刷新步骤定期分析并回写',
        step_id: null,
        data_path: 'ai-board/insight.json',
        fallback_summary: '尚未触发 AI 刷新步骤，完成后此处将展示底层原因分析与改进建议。',
        headline: 'AI 分析结论摘要',
        root_causes: [
          {
            title: '主要原因',
            detail: '结合日志与指标解释为什么发生波动。',
            impact: '受影响的分支或用户范围',
            action: '建议的下一步处理动作',
          },
        ],
        recommendations: ['优先处理高频失败项'],
        show_refresh_meta: true,
      };
    case 'comparison_table':
      return {
        id,
        type,
        title: '结构化对比表',
        subtitle: '支持多维对比与窄屏自适应',
        mobile_mode: 'cards',
        columns: [
          { key: 'name', label: '维度', align: 'left' },
          { key: 'current', label: '本期', align: 'right' },
          { key: 'prev', label: '上期', align: 'right' },
          { key: 'note', label: '说明', align: 'left' },
        ],
        rows: [
          { name: '单元测试', current: '99.1%', prev: '98.5%', note: '稳定提升' },
          { name: '集成测试', current: '95.4%', prev: '96.0%', note: '需关注偶发超时' },
        ],
        definition: '最近 7 天与前一周期对比。',
      };
    default:
      return { id, type: 'callout', title: '提示', tone: 'info', body: '说明内容' };
  }
}

function summarizeBoardBlockVisible(block) {
  const base = {
    id: block.id,
    type: block.type,
    type_label: BOARD_EDITOR_TYPE_LABELS[block.type] || block.type,
    ...(block.title ? { title: block.title } : {}),
    ...(block.subtitle ? { subtitle: block.subtitle } : {}),
  };
  if (block.type === 'kpi_card') {
    return { ...base, value: block.value, unit: block.unit || null, delta: block.delta || null, tone: block.tone, emphasis: block.emphasis || 'normal', definition: block.definition || '', time_range: block.time_range || null, threshold: block.threshold || null };
  }
  if (block.type === 'trend_chart') {
    return { ...base, chart_type: block.chart_type, granularity: block.granularity || 'daily', y_unit: block.y_unit || null, threshold_value: block.threshold_value ?? null, threshold_label: block.threshold_label || null, series_names: (block.series || []).map(s => s.name) };
  }
  if (block.type === 'ai_insight_card') {
    return { ...base, step_id: block.step_id || null, data_path: block.data_path || null, headline: block.headline || null };
  }
  if (block.type === 'comparison_table') {
    return { ...base, mobile_mode: block.mobile_mode || 'scroll', columns: (block.columns || []).map(c => c.label), row_count: (block.rows || []).length };
  }
  if (block.type === 'responsive_grid') {
    return { ...base, columns: block.columns, tablet_columns: block.tablet_columns || 2, child_count: (block.children || []).length };
  }
  if (block.type === 'split') {
    return { ...base, ratio: block.ratio || '60-40', stack_below: block.stack_below || 'md', child_count: (block.children || []).length };
  }
  if (block.type === 'health_matrix') {
    return { ...base, columns: block.columns || [], row_count: (block.rows || []).length };
  }
  if (block.type === 'incident_list') {
    return { ...base, item_count: (block.items || []).length };
  }
  if (block.type === 'hero_summary') {
    return { ...base, status: block.status, conclusion: String(block.conclusion || '').slice(0, 200), ai_step_id: block.ai_step_id || null };
  }
  return base;
}

function buildBoardBlockMetaMap(doc) {
  const map = new Map();
  const walk = (blocks, parentId, tabId, trail, depth) => {
    (blocks || []).forEach((block, index) => {
      if (!block || !block.id) return;
      const label = (block.title && String(block.title).trim()) || BOARD_EDITOR_TYPE_LABELS[block.type] || block.type;
      const nextTrail = [...trail, label];
      map.set(block.id, {
        id: block.id,
        type: block.type,
        title: label,
        breadcrumb: nextTrail.join(' › '),
        parentId,
        tabId,
        index,
        siblingCount: blocks.length,
        depth,
        block,
        summary: summarizeBoardBlockVisible(block),
      });
      if (Array.isArray(block.children)) {
        walk(block.children, block.id, null, nextTrail, depth + 1);
      } else if (block.type === 'tabs' && Array.isArray(block.tabs)) {
        for (const tab of block.tabs) {
          walk(tab.children || [], block.id, tab.id, [...nextTrail, tab.label || tab.id], depth + 1);
        }
      }
    });
  };
  walk(doc?.blocks || [], null, null, [], 0);
  return map;
}

function safeBoardEditorHref(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 2048 || /[\x00-\x1f\x7f\s]/.test(s)) return null;
  if (s.startsWith('https://') || s.startsWith('http://')) {
    try {
      const u = new URL(s);
      if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null;
      return s;
    } catch { return null; }
  }
  if (s.startsWith('#') || s.startsWith('./') || s.startsWith('/boards/')) {
    if (s.includes('\\') || s.includes('..')) return null;
    return s;
  }
  return null;
}

function formatBoardShortTime(isoOrMs) {
  if (!isoOrMs) return '—';
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return String(isoOrMs);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function resolveCanvasBinding(binding, resolvedData) {
  if (!binding?.path || !resolvedData?.files) return null;
  const entry = resolvedData.files[binding.path];
  if (!entry) return null;
  let val = entry.value;
  if (entry.kind === 'json' && binding.field) {
    for (const part of String(binding.field).split('.')) {
      if (val == null || typeof val !== 'object') return null;
      val = val[part];
    }
  }
  return val === undefined ? null : { value: val, mtimeIso: entry.mtimeIso };
}

function renderBoardLinksDom(links) {
  if (!Array.isArray(links) || !links.length) return null;
  const wrap = element('div', '', 'mb-links');
  for (const item of links) {
    const href = safeBoardEditorHref(item?.href);
    if (!href) continue;
    const a = document.createElement('a');
    a.className = 'mb-evidence-link';
    a.href = href;
    a.textContent = item.label || href;
    if (href.startsWith('http')) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
    wrap.append(a);
  }
  return wrap.childElementCount ? wrap : null;
}

function renderTrendChartSvgDom(block, series) {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs = {}) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  };
  const colors = {
    brand: 'var(--color-brand)',
    good: 'var(--color-success)',
    warning: 'var(--color-warning)',
    danger: 'var(--color-danger)',
    neutral: 'var(--color-status-neutral)',
  };
  const allPoints = series.flatMap(s => s.points || []);
  const labels = (series[0]?.points || []).map(p => p.label);
  if (!allPoints.length || !labels.length) return element('div', '暂无趋势数据', 'mb-empty');

  const W = 560, H = 210, padL = 44, padR = 18, padT = 18, padB = 34;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const vals = allPoints.map(p => Number(p.value) || 0);
  if (block.threshold_value != null) vals.push(Number(block.threshold_value));
  let minV = Math.min(...vals), maxV = Math.max(...vals);
  if (block.chart_type === 'bar' && minV > 0) minV = 0;
  if (maxV === minV) { maxV += 1; minV = Math.max(0, minV - 1); }
  const range = maxV - minV || 1;
  const yOf = v => padT + plotH - ((v - minV) / range) * plotH;
  const xOf = (idx, count) => count <= 1 ? padL + plotW / 2 : padL + (idx / (count - 1)) * plotW;

  const svg = svgEl('svg', { class: 'mb-chart-svg', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': block.title || '趋势图' });
  for (let i = 0; i <= 3; i++) {
    const val = minV + (range * i) / 3;
    const y = yOf(val).toFixed(1);
    svg.append(svgEl('line', { x1: padL, y1: y, x2: W - padR, y2: y, stroke: 'var(--color-border-subtle)', 'stroke-width': 1 }));
    const txt = svgEl('text', { x: padL - 6, y: (Number(y) + 4).toFixed(1), 'text-anchor': 'end', 'font-size': 11, fill: 'var(--color-text-muted)' });
    txt.textContent = `${Number(val.toFixed(1))}${block.y_unit || ''}`;
    svg.append(txt);
  }
  if (block.threshold_value != null) {
    const ty = yOf(Number(block.threshold_value)).toFixed(1);
    svg.append(svgEl('line', { x1: padL, y1: ty, x2: W - padR, y2: ty, stroke: 'var(--color-danger)', 'stroke-dasharray': '4 3', 'stroke-width': 1.5 }));
    if (block.threshold_label) {
      const lbl = svgEl('text', { x: W - padR, y: (Number(ty) - 4).toFixed(1), 'text-anchor': 'end', 'font-size': 11, fill: 'var(--color-danger)' });
      lbl.textContent = block.threshold_label;
      svg.append(lbl);
    }
  }

  if (block.chart_type === 'bar') {
    const groupW = plotW / Math.max(labels.length, 1);
    const barW = Math.max(6, Math.min(28, (groupW * 0.72) / Math.max(series.length, 1)));
    series.forEach((s, sIdx) => {
      const color = colors[s.tone || 'brand'] || colors.brand;
      (s.points || []).forEach((p, pIdx) => {
        const cx = padL + groupW * pIdx + groupW / 2;
        const offset = (sIdx - (series.length - 1) / 2) * (barW + 2);
        const x = (cx + offset - barW / 2).toFixed(1);
        const y = yOf(Number(p.value) || 0);
        const h = Math.max(2, padT + plotH - y);
        const rect = svgEl('rect', { x, y: y.toFixed(1), width: barW.toFixed(1), height: h.toFixed(1), rx: 3, fill: p.highlight ? 'var(--color-danger)' : color });
        const title = svgEl('title');
        title.textContent = `${s.name} · ${p.label}: ${p.value}${block.y_unit || ''}`;
        rect.append(title);
        svg.append(rect);
      });
    });
  } else {
    series.forEach(s => {
      const color = colors[s.tone || 'brand'] || colors.brand;
      const pts = s.points || [];
      const coords = pts.map((p, idx) => `${xOf(idx, pts.length).toFixed(1)},${yOf(Number(p.value) || 0).toFixed(1)}`);
      if (coords.length > 1) {
        svg.append(svgEl('polyline', { fill: 'none', stroke: color, 'stroke-width': 2.2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', points: coords.join(' ') }));
      }
      pts.forEach((p, idx) => {
        const circle = svgEl('circle', {
          cx: xOf(idx, pts.length).toFixed(1),
          cy: yOf(Number(p.value) || 0).toFixed(1),
          r: p.highlight ? 5 : 3.5,
          fill: p.highlight ? 'var(--color-danger)' : color,
          stroke: 'var(--color-surface)',
          'stroke-width': 1.5,
        });
        const title = svgEl('title');
        title.textContent = `${s.name} · ${p.label}: ${p.value}${block.y_unit || ''}`;
        circle.append(title);
        svg.append(circle);
      });
    });
  }

  const step = labels.length > 8 ? Math.ceil(labels.length / 7) : 1;
  labels.forEach((lbl, idx) => {
    if (idx !== 0 && idx !== labels.length - 1 && idx % step !== 0) return;
    const x = block.chart_type === 'bar'
      ? (padL + (plotW / labels.length) * idx + (plotW / labels.length) / 2).toFixed(1)
      : xOf(idx, labels.length).toFixed(1);
    const t = svgEl('text', { x, y: H - 10, 'text-anchor': 'middle', 'font-size': 11, fill: 'var(--color-text-muted)' });
    t.textContent = lbl;
    svg.append(t);
  });

  const wrap = element('div', '', 'mb-chart-wrap');
  wrap.append(svg);
  const legend = element('div', '', 'mb-chart-legend');
  for (const s of series) {
    const item = element('span', '', 'mb-legend-item');
    item.append(element('i', '', `mb-legend-dot tone-${s.tone || 'brand'}`), s.name);
    legend.append(item);
  }
  const container = element('div', '');
  container.append(wrap, legend);
  return container;
}

/**
 * Renders the full interactive managed board canvas as trusted DOM nodes.
 * Supports pick mode (click-to-select), diff highlights (added/updated/removed/moved),
 * and inline edit/reorder/delete controls when `canConfigure` is true.
 */
function renderManagedBoardCanvasDom(doc, opts = {}) {
  const {
    resolvedData = null,
    selectedBlockId = null,
    pickMode = false,
    canConfigure = false,
    diffMap = null,
    activeTabs = new Map(),
    onSelectBlock = () => {},
    onEditBlock = () => {},
    onMoveBlock = () => {},
    onDeleteBlock = () => {},
    onAddChild = () => {},
  } = opts;

  const metaMap = buildBoardBlockMetaMap(doc);
  const root = element('div', '', 'mb-canvas-root' + (pickMode ? ' is-pick-mode' : ''));
  root.dataset.testid = 'board-editor-canvas-root';

  const header = element('div', '', 'mb-board-header');
  header.append(element('h2', doc?.title || '项目公开看板'));
  if (doc?.subtitle) header.append(element('p', doc.subtitle));
  root.append(header);

  const renderInner = block => {
    switch (block.type) {
      case 'section': {
        const sec = element('section', '', 'mb-section' + (block.divider ? ' mb-section-divider' : ''));
        const head = element('div', '', 'mb-section-head');
        head.append(element('h3', block.title || '分区'));
        if (block.description) head.append(element('p', block.description, 'mb-section-desc'));
        const body = element('div', '', 'mb-section-body');
        for (const child of block.children || []) body.append(renderWrapped(child));
        if (!(block.children || []).length) body.append(element('div', '空分区：可点击上方「+ 子组件」添加内容。', 'mb-empty'));
        sec.append(head, body);
        return sec;
      }
      case 'responsive_grid': {
        const grid = element('div', '', `mb-grid mb-grid-cols-${block.columns || 3} mb-grid-tablet-${block.tablet_columns || 2} mb-gap-${block.gap || 'md'}`);
        for (const child of block.children || []) grid.append(renderWrapped(child));
        if (!(block.children || []).length) grid.append(element('div', '空响应式网格', 'mb-empty'));
        return grid;
      }
      case 'split': {
        const split = element('div', '', `mb-split mb-split-${block.ratio || '60-40'} mb-split-stack-${block.stack_below || 'md'}`);
        for (const child of block.children || []) {
          const pane = element('div', '', 'mb-split-pane');
          pane.append(renderWrapped(child));
          split.append(pane);
        }
        if (!(block.children || []).length) split.append(element('div', '空主次分栏（最多 2 栏）', 'mb-empty'));
        return split;
      }
      case 'stack': {
        const st = element('div', '', `mb-stack mb-stack-${block.direction || 'vertical'} mb-gap-${block.gap || 'md'}${block.wrap !== false ? ' mb-stack-wrap' : ''}`);
        for (const child of block.children || []) st.append(renderWrapped(child));
        if (!(block.children || []).length) st.append(element('div', '空堆叠容器', 'mb-empty'));
        return st;
      }
      case 'card': {
        const c = element('div', '', `mb-card mb-card-${block.tone || 'default'}`);
        if (block.title || block.subtitle) {
          const h = element('div', '', 'mb-widget-head');
          const t = element('div', '');
          if (block.title) t.append(element('h4', block.title));
          if (block.subtitle) t.append(element('p', block.subtitle, 'mb-widget-sub'));
          h.append(t);
          c.append(h);
        }
        const body = element('div', '', 'mb-card-body');
        for (const child of block.children || []) body.append(renderWrapped(child));
        if (!(block.children || []).length) body.append(element('div', '空卡片容器', 'mb-empty'));
        c.append(body);
        return c;
      }
      case 'collapsible': {
        const det = document.createElement('details');
        det.className = 'mb-collapsible';
        if (block.default_open) det.open = true;
        const sum = document.createElement('summary');
        sum.append(element('span', block.title || '折叠详情', 'mb-collapsible-title'));
        if (block.summary) sum.append(element('span', block.summary, 'mb-collapsible-sub'));
        if (pickMode) {
          sum.addEventListener('click', ev => { ev.preventDefault(); });
        }
        const body = element('div', '', 'mb-collapsible-body');
        for (const child of block.children || []) body.append(renderWrapped(child));
        det.append(sum, body);
        return det;
      }
      case 'tabs': {
        const wrap = element('div', '', 'mb-tabs');
        if (block.title) wrap.append(element('h4', block.title, 'mb-tabs-title'));
        const tabs = Array.isArray(block.tabs) ? block.tabs : [];
        const currentTabId = activeTabs.get(block.id) && tabs.some(t => t.id === activeTabs.get(block.id))
          ? activeTabs.get(block.id)
          : tabs[0]?.id;
        const bar = element('div', '', 'mb-tab-bar');
        bar.setAttribute('role', 'tablist');
        const panelsWrap = element('div', '', 'mb-tab-panels');
        for (const t of tabs) {
          const on = t.id === currentTabId;
          const btn = element('button', t.label || t.id, 'mb-tab-btn quiet' + (on ? ' is-active' : ''));
          btn.type = 'button';
          btn.setAttribute('role', 'tab');
          btn.setAttribute('aria-selected', on ? 'true' : 'false');
          btn.dataset.mbTabBtn = `${block.id}:${t.id}`;
          btn.addEventListener('click', ev => {
            if (pickMode) return;
            ev.stopPropagation();
            activeTabs.set(block.id, t.id);
            for (const b of bar.querySelectorAll('.mb-tab-btn')) {
              const match = b.dataset.mbTabBtn === `${block.id}:${t.id}`;
              b.classList.toggle('is-active', match);
              b.setAttribute('aria-selected', match ? 'true' : 'false');
            }
            for (const p of panelsWrap.children) {
              const match = p.dataset.mbTabPanel === `${block.id}:${t.id}`;
              p.classList.toggle('is-active', match);
              p.hidden = !match;
            }
          });
          bar.append(btn);
          const panel = element('div', '', 'mb-tab-panel' + (on ? ' is-active' : ''));
          panel.setAttribute('role', 'tabpanel');
          panel.dataset.mbTabPanel = `${block.id}:${t.id}`;
          panel.hidden = !on;
          for (const child of t.children || []) panel.append(renderWrapped(child));
          if (!(t.children || []).length) panel.append(element('div', `页签「${t.label || t.id}」暂无组件`, 'mb-empty'));
          panelsWrap.append(panel);
        }
        wrap.append(bar, panelsWrap);
        return wrap;
      }
      case 'callout': {
        const box = element('aside', '', `mb-callout mb-tone-${block.tone || 'info'}`);
        if (block.title) box.append(element('div', block.title, 'mb-callout-title'));
        box.append(element('p', block.body || '', 'mb-callout-body'));
        if (block.definition_note) box.append(element('p', block.definition_note, 'mb-callout-note'));
        return box;
      }
      case 'hero_summary': {
        const bound = resolveCanvasBinding(block.data_source, resolvedData);
        const boundObj = bound && bound.value && typeof bound.value === 'object' && !Array.isArray(bound.value) ? bound.value : null;
        const status = boundObj?.status || block.status || 'neutral';
        const statusNames = { healthy: '健康', warning: '关注', critical: '异常', neutral: '概览' };
        const box = element('div', '', `mb-hero mb-tone-${status}`);
        const top = element('div', '', 'mb-hero-top');
        top.append(element('h3', block.title || '总体态势'), element('span', boundObj?.status_label || block.status_label || statusNames[status] || status, `mb-badge mb-badge-${status}`));
        box.append(top, element('p', boundObj?.conclusion || block.conclusion || '', 'mb-hero-conclusion'));
        const highlights = Array.isArray(boundObj?.highlights) ? boundObj.highlights : (block.highlights || []);
        if (highlights.length) {
          const ul = element('ul', '', 'mb-hero-highlights');
          for (const h of highlights) ul.append(element('li', h));
          box.append(ul);
        }
        const meta = element('div', '', 'mb-hero-meta');
        if (block.audience) meta.append(element('span', `面向：${block.audience}`, 'mb-meta-pill'));
        if (block.time_range) meta.append(element('span', `周期：${block.time_range}`, 'mb-meta-pill'));
        meta.append(element('span', `客观数据：${formatBoardShortTime(bound?.mtimeIso || resolvedData?.renderedAtIso)}`, 'mb-meta-pill'));
        const aiStep = block.ai_step_id && resolvedData?.aiSteps ? resolvedData.aiSteps[block.ai_step_id] : null;
        if (aiStep) {
          const aiTxt = aiStep.status === 'running' ? 'AI 分析中' : aiStep.status === 'queued' ? 'AI 排队中' : aiStep.status === 'failed' ? 'AI 上次失败（保留原结论）' : `AI 更新：${formatBoardShortTime(aiStep.last_success_at || aiStep.data_updated_at)}`;
          meta.append(element('span', aiTxt, `mb-meta-pill mb-meta-ai mb-ai-state-${aiStep.status}`));
        }
        box.append(meta);
        return box;
      }
      case 'kpi_card': {
        const bound = resolveCanvasBinding(block.data_source, resolvedData);
        let value = block.value;
        let delta = block.delta || '';
        let tone = block.tone || 'neutral';
        if (bound) {
          if (typeof bound.value === 'number' || typeof bound.value === 'string') value = bound.value;
          else if (bound.value && typeof bound.value === 'object') {
            if (bound.value.value != null) value = bound.value.value;
            if (bound.value.delta != null) delta = String(bound.value.delta);
            if (bound.value.tone) tone = bound.value.tone;
          }
        }
        const num = Number(value);
        let breached = false;
        if (block.threshold && Number.isFinite(num)) {
          const dir = block.threshold.direction || 'above';
          if (block.threshold.critical != null && (dir === 'above' ? num >= block.threshold.critical : num <= block.threshold.critical)) { tone = 'danger'; breached = true; }
          else if (block.threshold.warn != null && (dir === 'above' ? num >= block.threshold.warn : num <= block.threshold.warn)) { if (tone === 'neutral' || tone === 'good') tone = 'warning'; breached = true; }
        }
        const card = element('article', '', `mb-kpi mb-tone-${tone}${block.emphasis === 'highlight' || breached ? ' mb-kpi-highlight' : ''}`);
        const head = element('div', '', 'mb-kpi-head');
        head.append(element('span', block.title || '指标', 'mb-kpi-title'));
        if (block.time_range) head.append(element('span', block.time_range, 'mb-kpi-range'));
        const valRow = element('div', '', 'mb-kpi-value-row');
        valRow.append(element('strong', String(value ?? '—'), 'mb-kpi-value'));
        if (block.unit) valRow.append(element('span', block.unit, 'mb-kpi-unit'));
        card.append(head, valRow);
        if (delta) {
          const arrow = block.delta_direction === 'up' ? '↑ ' : block.delta_direction === 'down' ? '↓ ' : '';
          card.append(element('div', arrow + delta, 'mb-kpi-delta'));
        }
        if (block.threshold?.label) card.append(element('div', block.threshold.label, 'mb-kpi-threshold' + (breached ? ' is-breached' : '')));
        if (block.definition) card.append(element('p', block.definition, 'mb-kpi-def'));
        return card;
      }
      case 'trend_chart': {
        const bound = resolveCanvasBinding(block.data_source, resolvedData);
        const series = bound && Array.isArray(bound.value) && bound.value.length ? bound.value : (block.series || []);
        const granMap = { daily: '按天', weekly: '按周', monthly: '按月', run: '按次' };
        const card = element('article', '', 'mb-widget mb-trend-chart');
        const head = element('div', '', 'mb-widget-head');
        const left = element('div', '');
        left.append(element('h4', block.title || '趋势图'));
        if (block.subtitle) left.append(element('p', block.subtitle, 'mb-widget-sub'));
        head.append(left, element('span', `${block.chart_type === 'bar' ? '柱状图' : '折线图'} · ${granMap[block.granularity || 'daily'] || '按天'}`, 'mb-chip'));
        card.append(head, renderTrendChartSvgDom(block, series));
        if (block.definition) card.append(element('p', block.definition, 'mb-widget-def'));
        return card;
      }
      case 'health_matrix': {
        const bound = resolveCanvasBinding(block.data_source, resolvedData);
        const rows = bound && Array.isArray(bound.value) && bound.value.length ? bound.value : (block.rows || []);
        const cols = Array.isArray(block.columns) ? block.columns : [];
        const card = element('article', '', 'mb-widget mb-health-matrix');
        const head = element('div', '', 'mb-widget-head');
        const left = element('div', '');
        left.append(element('h4', block.title || '状态健康矩阵'));
        if (block.subtitle) left.append(element('p', block.subtitle, 'mb-widget-sub'));
        head.append(left);
        const scroll = element('div', '', 'mb-scroll-wrap');
        const table = document.createElement('table');
        table.className = 'mb-table mb-matrix-table';
        const thead = document.createElement('thead');
        const hr = document.createElement('tr');
        hr.append(element('th', '对象 / 分支'));
        for (const c of cols) hr.append(element('th', c));
        thead.append(hr);
        const tbody = document.createElement('tbody');
        if (!rows.length) {
          const tr = document.createElement('tr');
          const td = element('td', '暂无状态矩阵数据', 'mb-empty');
          td.colSpan = cols.length + 1;
          tr.append(td);
          tbody.append(tr);
        } else {
          for (const r of rows) {
            const tr = document.createElement('tr');
            const th = document.createElement('th');
            th.append(element('span', r.label || '', 'mb-matrix-row-label'));
            if (r.meta) th.append(element('span', r.meta, 'mb-matrix-row-meta'));
            tr.append(th);
            cols.forEach((_, idx) => {
              const cell = (r.cells || [])[idx] || { status: 'unknown', label: '—' };
              const td = document.createElement('td');
              const pill = element('span', cell.label || '—', `mb-matrix-cell mb-status-${cell.status || 'unknown'}`);
              if (cell.detail) pill.title = cell.detail;
              const href = safeBoardEditorHref(cell.href);
              if (href) {
                const a = document.createElement('a');
                a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
                a.append(pill); td.append(a);
              } else td.append(pill);
              tr.append(td);
            });
            tbody.append(tr);
          }
        }
        table.append(thead, tbody);
        scroll.append(table);
        card.append(head, scroll);
        return card;
      }
      case 'incident_list': {
        const bound = resolveCanvasBinding(block.data_source, resolvedData);
        const items = bound && Array.isArray(bound.value) ? bound.value : (block.items || []);
        const sevNames = { critical: '严重', high: '高', medium: '中', low: '低' };
        const card = element('article', '', 'mb-widget mb-incidents');
        const head = element('div', '', 'mb-widget-head');
        const left = element('div', '');
        left.append(element('h4', block.title || '异常与失败明细'));
        if (block.subtitle) left.append(element('p', block.subtitle, 'mb-widget-sub'));
        head.append(left, element('span', `${items.length} 项`, 'mb-chip'));
        card.append(head);
        if (!items.length) {
          card.append(element('div', block.empty_text || '当前无异常项。', 'mb-empty'));
        } else {
          const ul = element('ul', '', 'mb-incident-list');
          for (const it of items) {
            const sev = sevNames[it.severity] ? it.severity : 'low';
            const li = element('li', '', `mb-incident-item mb-sev-${sev}`);
            const top = element('div', '', 'mb-incident-top');
            top.append(element('span', sevNames[sev], `mb-badge mb-badge-${sev}`), element('strong', it.title || '', 'mb-incident-title'));
            if (it.status) top.append(element('span', it.status, 'mb-chip'));
            li.append(top);
            if (it.scope || it.occurred_at) {
              const meta = element('div', '', 'mb-incident-meta');
              if (it.scope) meta.append(element('span', `范围：${it.scope}`));
              if (it.occurred_at) meta.append(element('span', `时间：${it.occurred_at}`));
              li.append(meta);
            }
            if (it.summary) li.append(element('p', it.summary, 'mb-incident-summary'));
            const linksDom = renderBoardLinksDom(it.links);
            if (linksDom) li.append(linksDom);
            ul.append(li);
          }
          card.append(ul);
        }
        return card;
      }
      case 'ai_insight_card': {
        const stepSt = block.step_id && resolvedData?.aiSteps ? resolvedData.aiSteps[block.step_id] : null;
        const dataPath = block.data_path || stepSt?.output_path || null;
        const fileEntry = dataPath && resolvedData?.files ? resolvedData.files[dataPath] : null;
        let headline = block.headline || '';
        let summaryText = '';
        let causes = block.root_causes || [];
        let recs = block.recommendations || [];
        let aiUpdated = stepSt?.last_success_at ? formatBoardShortTime(stepSt.last_success_at) : (fileEntry?.mtimeIso ? formatBoardShortTime(fileEntry.mtimeIso) : null);

        if (fileEntry) {
          if (fileEntry.kind === 'json' && fileEntry.value && typeof fileEntry.value === 'object' && !Array.isArray(fileEntry.value)) {
            if (fileEntry.value.headline) headline = String(fileEntry.value.headline);
            if (fileEntry.value.summary) summaryText = String(fileEntry.value.summary);
            if (fileEntry.value.updated_at) aiUpdated = formatBoardShortTime(fileEntry.value.updated_at);
            if (Array.isArray(fileEntry.value.root_causes) && fileEntry.value.root_causes.length) causes = fileEntry.value.root_causes;
            if (Array.isArray(fileEntry.value.recommendations) && fileEntry.value.recommendations.length) recs = fileEntry.value.recommendations;
          } else if (fileEntry.kind === 'text' && fileEntry.value) {
            summaryText = String(fileEntry.value);
          }
        }

        const card = element('article', '', 'mb-widget mb-ai-card');
        const head = element('div', '', 'mb-widget-head');
        const left = element('div', '');
        left.append(element('h4', block.title || 'AI 归因与洞察'));
        if (block.subtitle) left.append(element('p', block.subtitle, 'mb-widget-sub'));
        const badgeText = !stepSt ? 'AI 洞察'
          : stepSt.status === 'running' ? 'AI 分析中（保留上次有效结果）'
          : stepSt.status === 'queued' ? 'AI 排队中（保留上次有效结果）'
          : stepSt.status === 'failed' ? '上次 AI 刷新失败（已保留有效结果）'
          : stepSt.status === 'succeeded' ? 'AI 已同步' : '待运行';
        const badgeCls = !stepSt ? 'mb-chip'
          : stepSt.status === 'running' ? 'mb-badge mb-badge-warning'
          : stepSt.status === 'queued' ? 'mb-badge mb-badge-info'
          : stepSt.status === 'failed' ? 'mb-badge mb-badge-danger'
          : stepSt.status === 'succeeded' ? 'mb-badge mb-badge-healthy' : 'mb-chip';
        head.append(left, element('span', badgeText, badgeCls));
        card.append(head);

        if (headline || summaryText || causes.length || recs.length) {
          if (headline) card.append(element('p', headline, 'mb-ai-headline'));
          if (summaryText) card.append(element('p', summaryText, 'mb-ai-summary'));
          if (causes.length) {
            const cWrap = element('div', '', 'mb-ai-causes');
            for (const rc of causes) {
              const item = element('div', '', 'mb-ai-cause');
              item.append(element('h5', rc.title || '原因分析'), element('p', rc.detail || ''));
              if (rc.impact) item.append(element('p', `影响范围：${rc.impact}`));
              if (rc.action) item.append(element('p', `建议动作：${rc.action}`));
              const linksDom = renderBoardLinksDom(rc.evidence_links);
              if (linksDom) item.append(linksDom);
              cWrap.append(item);
            }
            card.append(cWrap);
          }
          if (recs.length) {
            const rWrap = element('div', '', 'mb-ai-recs');
            rWrap.append(element('h5', '重点建议'));
            const ul = document.createElement('ul');
            for (const r of recs) ul.append(element('li', String(r)));
            rWrap.append(ul);
            card.append(rWrap);
          }
        } else {
          card.append(element('div', block.fallback_summary || '暂无 AI 归因内容。', 'mb-empty'));
        }
        if (block.show_refresh_meta !== false) {
          const foot = element('div', '', 'mb-ai-foot');
          foot.append(element('span', `AI 更新：${aiUpdated || '尚未写入'}`));
          if (dataPath) foot.append(element('span', `数据位：${dataPath}`));
          card.append(foot);
        }
        return card;
      }
      case 'comparison_table': {
        const bound = resolveCanvasBinding(block.data_source, resolvedData);
        const rows = bound && Array.isArray(bound.value) ? bound.value : (block.rows || []);
        const cols = Array.isArray(block.columns) ? block.columns : [];
        const card = element('article', '', 'mb-widget mb-comparison-table');
        const head = element('div', '', 'mb-widget-head');
        const left = element('div', '');
        left.append(element('h4', block.title || '结构化对比表'));
        if (block.subtitle) left.append(element('p', block.subtitle, 'mb-widget-sub'));
        head.append(left);
        const scroll = element('div', '', 'mb-scroll-wrap');
        const table = document.createElement('table');
        table.className = 'mb-table' + (block.mobile_mode === 'cards' ? ' mb-table-cards-mobile' : '');
        const thead = document.createElement('thead');
        const hr = document.createElement('tr');
        for (const c of cols) hr.append(element('th', c.label || c.key, `mb-align-${c.align || 'left'}`));
        thead.append(hr);
        const tbody = document.createElement('tbody');
        if (!rows.length) {
          const tr = document.createElement('tr');
          const td = element('td', '暂无对比数据', 'mb-empty');
          td.colSpan = Math.max(1, cols.length);
          tr.append(td);
          tbody.append(tr);
        } else {
          for (const r of rows) {
            const tr = document.createElement('tr');
            if (r._highlight) tr.className = 'mb-row-highlight';
            for (const c of cols) {
              const raw = r[c.key];
              const txt = raw == null ? '—' : typeof raw === 'boolean' ? (raw ? '是' : '否') : String(raw);
              const td = element('td', txt, `mb-align-${c.align || 'left'}`);
              td.dataset.colLabel = c.label || c.key;
              tr.append(td);
            }
            tbody.append(tr);
          }
        }
        table.append(thead, tbody);
        scroll.append(table);
        card.append(head, scroll);
        if (block.definition) card.append(element('p', block.definition, 'mb-widget-def'));
        return card;
      }
      default:
        return element('div', `未知组件：${block.type}`, 'mb-empty');
    }
  };

  const renderWrapped = block => {
    const meta = metaMap.get(block.id);
    const diffKind = diffMap ? diffMap.get(block.id) : null;
    const wrap = element('div', '', 'mb-block-wrap' + (selectedBlockId === block.id ? ' is-selected' : ''));
    wrap.dataset.blockId = block.id;
    wrap.dataset.blockType = block.type;
    wrap.dataset.testid = `board-block-${block.id}`;
    if (diffKind) wrap.dataset.diffKind = diffKind;

    const chrome = element('div', '', 'mb-block-chrome');
    const lbl = element('span', meta ? `${meta.title} · ${BOARD_EDITOR_TYPE_LABELS[block.type] || block.type}` : block.id, 'mb-block-chrome-label');
    const leftGroup = element('div', '', 'mb-block-chrome-actions');
    leftGroup.append(lbl);
    if (diffKind) {
      const diffLabels = { added: '新增', updated: '已修改', removed: '将删除', moved: '位置调整' };
      leftGroup.append(element('span', diffLabels[diffKind] || diffKind, `mb-diff-tag is-${diffKind}`));
    }
    const actions = element('div', '', 'mb-block-chrome-actions');
    const selBtn = button(selectedBlockId === block.id ? '已选中' : '选中', ev => {
      ev.stopPropagation();
      onSelectBlock(meta);
    }, selectedBlockId === block.id ? 'btn-primary' : 'quiet');
    selBtn.dataset.testid = `board-select-${block.id}`;
    actions.append(selBtn);

    if (canConfigure && !diffMap) {
      if (BOARD_CONTAINER_TYPES.has(block.type)) {
        const addBtn = button('+ 子组件', ev => { ev.stopPropagation(); onAddChild(block); }, 'quiet');
        actions.append(addBtn);
      }
      const editBtn = button('编辑', ev => { ev.stopPropagation(); onEditBlock(block); }, 'quiet');
      editBtn.dataset.testid = `board-edit-${block.id}`;
      actions.append(editBtn);
      if (meta && meta.index > 0) {
        actions.append(button('↑', ev => { ev.stopPropagation(); onMoveBlock(block.id, -1); }, 'quiet'));
      }
      if (meta && meta.index < meta.siblingCount - 1) {
        actions.append(button('↓', ev => { ev.stopPropagation(); onMoveBlock(block.id, 1); }, 'quiet'));
      }
      const delBtn = button('删除', ev => { ev.stopPropagation(); onDeleteBlock(block); }, 'quiet');
      delBtn.dataset.testid = `board-delete-${block.id}`;
      actions.append(delBtn);
    }

    chrome.append(leftGroup, actions);
    wrap.append(chrome, renderInner(block));

    // In pick mode, clicking anywhere on a block selects the innermost clicked block without triggering links/tabs.
    wrap.addEventListener('click', ev => {
      if (!pickMode) return;
      if (ev.target.closest('.mb-block-chrome-actions button')) return;
      ev.preventDefault();
      ev.stopPropagation();
      onSelectBlock(meta);
    });

    return wrap;
  };

  for (const b of doc?.blocks || []) root.append(renderWrapped(b));
  if (!(doc?.blocks || []).length) {
    root.append(element('div', '当前看板尚无组件，请点击顶部「添加组件」或向右侧助手描述想要展示的主题。', 'mb-empty'));
  }

  return root;
}
