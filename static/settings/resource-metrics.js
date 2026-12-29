// Monitoring tabs of System Settings -> 监控与存储 (#/settings/storage):
// - resources: Hosts (CPU, memory, load) and Work Containers (ranking bars + interactive history + tables)
// - queues: Queue Backlog & Wait Time (4 interactive queue cards + focus charts) and Message & Task Throughput
// GET /api/storage/metrics answers one point per five minutes (half an hour for seven days); null means nothing was sampled.

// Value, caption, width of one bar, how a bar is called, and the hours between two time labels.
const resourceRanges = [
  ['6h', '近 6 小时', 30 * 60_000, '每半小时', 2],
  ['24h', '近 24 小时', 3_600_000, '每小时', 6],
  ['7d', '近 7 天', 6 * 3_600_000, '每 6 小时', 24],
];
let resourceRange = '24h';
let resourceChosenContainer = null;
let resourceChosenQueue = null;
let resourceShowAllQueues = false;
let resourceGradSeq = 0;

const resourceQueues = [
  ['webhook_inbox', 'Webhook 收件', 'GitHub 事件已收下，等待处理'],
  ['dispatch_events', '事件分派', '处理后的事件，等待决定触发什么任务'],
  ['channel_inbox', '飞书消息', '群聊和私聊消息，等待助手开始回答'],
  ['tasks', '等待执行的任务', '等待空闲名额，或等待重试、配置、环境和 PR 更新'],
];
const resourceColors = {
  main: '#245de0',
  memory: '#0f766e',
  load: '#6d28d9',
  other: '#64748b',
  teal: '#008975',
  stopped: '#d08524',
  failed: '#ad3039',
};
const resourceFlows = [
  ['Webhook 入站', [['webhook_queued', '进入收件队列', 'main'], ['webhook_archived', '仅存档，不处理', 'other']]],
  ['Webhook 处理完成', [['webhook_completed', '完成', 'main'], ['webhook_failed', '失败', 'failed']]],
  ['飞书消息入站', [['channel_received', '消息', 'teal']]],
  ['事件分派处理', [['dispatch_decided', '已分派', 'main'], ['dispatch_filtered', '已过滤', 'other']]],
  ['新建任务', [['tasks_created', '任务', 'load']]],
  ['任务结束', [['tasks_succeeded', '成功', 'main'], ['tasks_cancelled', '取消或被替代', 'stopped'], ['tasks_failed', '失败', 'failed']]],
];

const resourceCount = value => Math.round(value).toLocaleString('zh-CN');
const resourcePercent = value => value.toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + '%';
const resourceCores = value => value.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' 核';
function resourceWait(ms) {
  const [size, unit] = ms < 60_000 ? [1000, '秒'] : ms < 3_600_000 ? [60_000, '分钟'] : ms < 48 * 3_600_000 ? [3_600_000, '小时'] : [86_400_000, '天'];
  return (ms / size).toLocaleString('zh-CN', { maximumFractionDigits: ms < 60_000 ? 0 : 1 }) + ' ' + unit;
}
// The top of an axis: the next round value, always with a round half for the label in the middle.
function resourceTop(value) {
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(1, value))));
  return [...(unit > 1 ? [1] : []), 2, 4, 6, 8, 10].map(step => step * unit).find(top => top >= value);
}
function resourceWaitTop(ms) {
  const minute = 60_000, hour = 60 * minute, day = 24 * hour;
  return [minute, 2 * minute, 10 * minute, 20 * minute, hour, 2 * hour, 6 * hour, 12 * hour, day, 2 * day, 4 * day].find(top => top >= ms) ?? resourceTop(ms / day) * day;
}
const resourceCoresTop = value => resourceTop(value * 10) / 10;
function resourceSizeTop(bytes) {
  const unit = 1024 ** Math.max(0, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return resourceTop(bytes / unit) * unit;
}
const resourceMax = values => values.reduce((max, value) => value !== null && value > max ? value : max, 0);
const resourceClock = (ms, day) => timestamp(ms).slice(day ? 5 : 11, 16);

// The points of one bar or table row: whole half hours, hours or quarters of a day in the reader's own time zone.
function resourceBuckets(data) {
  const width = resourceRanges.find(([range]) => range === data.range)[2], buckets = [];
  for (const [index, at] of data.at.entries()) {
    const start = at - (at - new Date(at).getTimezoneOffset() * 60_000) % width;
    if (buckets.at(-1)?.start !== start) buckets.push({ start, from: at, points: [] });
    const bucket = buckets.at(-1); bucket.points.push(index); bucket.to = at + data.step_ms;
  }
  return buckets;
}

function resourcePath(values, top) {
  let path = '', drawing = false;
  for (const [index, value] of values.entries()) {
    if (value === null) { drawing = false; continue; }
    const point = ((index + .5) / values.length * 1000).toFixed(1) + ' ' + (100 - Math.min(1, value / top) * 100).toFixed(2);
    // A lone point between two gaps still shows: a line of no length gets round ends.
    path += drawing ? 'L' + point : 'M' + point + 'l0 0'; drawing = true;
  }
  return path;
}

function resourceAreaPath(values, top) {
  let path = '', segment = [];
  const flush = () => {
    if (segment.length >= 2) {
      const firstX = segment[0][0], lastX = segment.at(-1)[0];
      path += 'M' + firstX + ' 100';
      for (const [x, y] of segment) path += 'L' + x + ' ' + y;
      path += 'L' + lastX + ' 100Z';
    }
    segment = [];
  };
  for (const [index, value] of values.entries()) {
    if (value === null) { flush(); continue; }
    const x = ((index + .5) / values.length * 1000).toFixed(1);
    const y = (100 - Math.min(1, Math.max(0, value) / top) * 100).toFixed(2);
    segment.push([x, y]);
  }
  flush();
  return path;
}

function resourceAreaLine(values, top, { className = 'resource-line', width = 2, color = resourceColors.main, peakValues = null, fill = true } = {}) {
  const svg = storageSvg('svg', { viewBox: '0 0 1000 100', preserveAspectRatio: 'none', class: className, 'aria-hidden': true });
  const safeTop = top > 0 ? top : 1;
  if (fill) {
    const areaD = resourceAreaPath(values, safeTop);
    if (areaD) {
      const gradId = 'ops-area-' + (++resourceGradSeq);
      const defs = storageSvg('defs', {});
      const grad = storageSvg('linearGradient', { id: gradId, x1: 0, y1: 0, x2: 0, y2: 1 });
      grad.append(
        storageSvg('stop', { offset: '0%', 'stop-color': color, 'stop-opacity': '0.20' }),
        storageSvg('stop', { offset: '100%', 'stop-color': color, 'stop-opacity': '0.01' }),
      );
      defs.append(grad);
      svg.append(defs, storageSvg('path', { d: areaD, fill: `url(#${gradId})` }));
    }
  }
  if (Array.isArray(peakValues)) {
    const peakD = resourcePath(peakValues, safeTop);
    if (peakD) {
      svg.append(storageSvg('path', {
        d: peakD, fill: 'none', stroke: color, 'stroke-width': 1.25, 'stroke-dasharray': '4 3',
        opacity: 0.45, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'vector-effect': 'non-scaling-stroke',
      }));
    }
  }
  const lineD = resourcePath(values, safeTop);
  if (lineD) {
    svg.append(storageSvg('path', {
      d: lineD, fill: 'none', stroke: color, 'stroke-width': width,
      'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'vector-effect': 'non-scaling-stroke',
    }));
  }
  return svg;
}

// The small sparkline of a table row or queue overview card has room for ~48 points, so neighbours are averaged.
function resourceSpark(values, top, color = resourceColors.main, className = 'resource-spark') {
  const size = Math.max(1, Math.ceil(values.length / 48)), merged = [];
  for (let from = 0; from < values.length; from += size) {
    const seen = values.slice(from, from + size).filter(value => value !== null);
    merged.push(seen.length ? seen.reduce((sum, value) => sum + value, 0) / seen.length : null);
  }
  return resourceAreaLine(merged, top || 1, { className, width: 1.6, color, fill: true });
}

function resourceToneColor(ratio) {
  if (!Number.isFinite(ratio)) return resourceColors.main;
  if (ratio >= 0.85) return resourceColors.failed;
  if (ratio >= 0.7) return resourceColors.stopped;
  return resourceColors.main;
}

function resourceMeter(ratio, color = null) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const track = element('div', '', 'ops-meter-track');
  const fill = element('div', '', 'ops-meter-fill');
  fill.style.width = (clamped > 0 ? Math.max(2, clamped * 100) : 0).toFixed(1) + '%';
  fill.style.backgroundColor = color || resourceToneColor(clamped);
  track.append(fill);
  return track;
}

// One interactive chart: title + current reading, Y-axis scale, area/line/bar marks, crosshair cursor, point dot, and keyboard/pointer readout.
function resourceChart({ title, value, hint, data, spans, top, format, marks, read, legend = [], line = null, activeY = null, dotColor = resourceColors.main, compact = false }) {
  const figure = element('figure', '', compact ? 'resource-chart resource-chart-compact' : 'resource-chart');
  const caption = element('figcaption', '', 'resource-chart-head');
  const headMain = element('div', '', 'resource-chart-title-row');
  headMain.append(element('span', title, 'resource-title'), element('strong', value, 'resource-value'));
  const headSub = element('div', '', 'resource-chart-meta-row');
  headSub.append(element('small', hint, 'muted'));
  caption.append(headMain, headSub);
  figure.append(caption);

  if (legend.length > 1) {
    const list = element('ul', '', 'storage-legend resource-legend');
    for (const [name, color, totalText, styleKind] of legend) {
      const item = element('li');
      const mark = styleKind === 'dashed'
        ? element('span', '', 'resource-legend-dash')
        : storageDot(color);
      if (styleKind === 'dashed') mark.style.borderTopColor = color;
      item.append(mark, element('span', name));
      if (totalText !== undefined && totalText !== null) item.append(element('strong', totalText));
      list.append(item);
    }
    figure.append(list);
  }

  const plot = element('div', '', 'resource-plot');
  const scale = element('div', '', 'resource-scale');
  const area = element('div', '', compact ? 'resource-area resource-area-compact' : 'resource-area');
  const times = element('div', '', 'resource-times');
  for (const share of [1, .5, 0]) scale.append(element('span', format(top * share)));
  area.append(...marks);

  // The caption names the dashed reference line so peaks beside it are never covered.
  if (line?.[1] && line[1] <= top) {
    const mark = element('div', '', 'resource-limit');
    mark.style.bottom = line[1] / top * 100 + '%';
    area.append(mark);
    headSub.append(element('small', '虚线为' + line[0] + ' ' + format(line[1]), 'resource-limit-badge'));
  }

  const every = resourceRanges.find(([range]) => range === data.range)[4];
  const from = spans[0].from, whole = spans.at(-1).to - from;
  const labels = data.at.filter(at => { const date = new Date(at); return !date.getMinutes() && date.getHours() % every === 0; });
  for (const at of labels.filter((_, index) => index % Math.ceil(Math.max(1, labels.length) / 4) === 0)) {
    const share = (at - from) / whole;
    if (share < 0.02 || share > 0.96) continue;
    const label = element('span', every === 24 ? timestamp(at).slice(5, 10) : resourceClock(at));
    label.style.left = share * 100 + '%';
    times.append(label);
  }

  const cursor = element('div', '', 'resource-cursor');
  const dot = element('div', '', 'resource-point-dot');
  const readout = element('div', '', 'resource-readout');
  cursor.hidden = dot.hidden = readout.hidden = true;
  readout.setAttribute('aria-live', 'polite');
  dot.style.backgroundColor = dotColor;

  let shown = null;
  const show = index => {
    if (index === shown) return;
    shown = index;
    cursor.hidden = readout.hidden = index === null;
    if (index === null) { dot.hidden = true; return; }
    const span = spans[index], share = (index + .5) / spans.length, rows = read(index);
    cursor.style.left = share * 100 + '%';
    const yShare = typeof activeY === 'function' ? activeY(index) : null;
    if (yShare !== null && yShare !== undefined && Number.isFinite(yShare)) {
      dot.hidden = false;
      dot.style.left = share * 100 + '%';
      dot.style.bottom = Math.max(0, Math.min(1, yShare)) * 100 + '%';
    } else {
      dot.hidden = true;
    }
    readout.style.left = share < .5 ? share * 100 + '%' : 'auto';
    readout.style.right = share < .5 ? 'auto' : (1 - share) * 100 + '%';
    readout.replaceChildren(element('p', resourceClock(span.from, true) + ' 至 ' + resourceClock(span.to), 'resource-readout-time'));
    if (!rows.length) readout.append(element('p', '这段时间没有采样'));
    for (const [name, text, color] of rows) {
      const row = element('p', '', 'resource-reading');
      if (color) row.append(storageDot(color));
      row.append(element('span', name), element('strong', text));
      readout.append(row);
    }
  };

  const follow = event => {
    const box = area.getBoundingClientRect();
    show(Math.max(0, Math.min(spans.length - 1, Math.floor((event.clientX - box.left) / box.width * spans.length))));
  };
  area.addEventListener('pointermove', follow);
  area.addEventListener('pointerdown', follow);
  area.addEventListener('pointerleave', () => show(null));
  plot.tabIndex = 0;
  plot.setAttribute('role', 'group');
  plot.setAttribute('aria-label', `${title}：${value}，${hint}。左右方向键查看各时段`);
  plot.addEventListener('focus', () => { if (plot.matches(':focus-visible')) show(spans.length - 1); });
  plot.addEventListener('blur', () => show(null));
  plot.addEventListener('keydown', event => {
    const last = spans.length - 1, at = shown ?? last;
    const next = { ArrowLeft: Math.max(0, at - 1), ArrowRight: Math.min(last, at + 1), Home: 0, End: last }[event.key];
    if (next !== undefined) { event.preventDefault(); show(next); } else if (event.key === 'Escape') show(null);
  });
  area.append(cursor, dot, readout);
  plot.append(scale, area, times);
  figure.append(plot);
  return figure;
}

// A smooth area+line trend over the sampled points; optional dashed peak trace makes spikes visible at a glance.
function resourceTrend(data, key, { title, value, format, top = resourceTop, drawn = 'average', line = null, color = resourceColors.main, showPeak = false, compact = false }) {
  const series = data.series[key];
  const values = series?.[drawn] ?? data.at.map(() => null);
  const peak = resourceMax(series?.peak ?? []);
  const limit = typeof top === 'number' ? top : top(peak);
  const spans = data.at.map(at => ({ from: at, to: at + data.step_ms }));
  const hasDistinctPeak = showPeak && drawn === 'average' && series?.peak && series.peak.some((v, i) => v !== null && values[i] !== null && v > values[i]);
  return resourceChart({
    title, value, hint: series ? '期间最高 ' + format(peak) : '没有采样', data, spans, top: limit, format, line,
    dotColor: color, compact,
    legend: hasDistinctPeak ? [['平均', color], ['峰值', color, null, 'dashed']] : [],
    marks: [resourceAreaLine(values, limit, { className: 'resource-line', width: 2, color, peakValues: hasDistinctPeak ? series.peak : null, fill: true })],
    activeY: index => values[index] === null ? null : Math.min(1, Math.max(0, values[index]) / (limit || 1)),
    read: index => values[index] === null ? [] : [['平均', format(series.average[index]), color], ['最高', format(series.peak[index])]],
  });
}

// Crisp SVG stacked bar chart for period arrival/completion counts, with totals shown inline in the legend.
function resourceBars(data, buckets, counts, [title, parts]) {
  const rows = buckets.map(bucket => parts.map(([key]) => counts(key, bucket.points)));
  const sums = rows.map(row => row.reduce((sum, value) => sum + (value ?? 0), 0));
  const partTotals = parts.map((_, partIdx) => rows.reduce((sum, row) => sum + (row[partIdx] ?? 0), 0));
  const top = resourceTop(Math.max(0, ...sums));
  const total = sums.reduce((sum, value) => sum + value, 0);
  const svg = storageSvg('svg', { viewBox: '0 0 1000 100', preserveAspectRatio: 'none', class: 'resource-bars-svg', 'aria-hidden': true });
  const slotW = 1000 / Math.max(1, rows.length);
  const barW = Math.max(3, Math.min(slotW * 0.72, 34));
  const inset = (slotW - barW) / 2;

  for (const [bIdx, row] of rows.entries()) {
    let cursorY = 100;
    const x = bIdx * slotW + inset;
    for (const [pIdx, value] of row.entries()) {
      if (!value || value <= 0) continue;
      const h = Math.max(2, Math.min(cursorY, (value / top) * 100));
      cursorY -= h;
      svg.append(storageSvg('rect', {
        x: x.toFixed(1),
        y: cursorY.toFixed(2),
        width: barW.toFixed(1),
        height: h.toFixed(2),
        rx: 1.5,
        fill: resourceColors[parts[pIdx][2]],
      }));
    }
  }

  return resourceChart({
    title,
    value: resourceCount(total),
    hint: resourceRanges.find(([range]) => range === data.range)[3] + '最多 ' + resourceCount(Math.max(0, ...sums)),
    data,
    spans: buckets,
    top,
    format: resourceCount,
    compact: true,
    marks: [svg],
    legend: parts.map(([, name, color], idx) => [name, resourceColors[color], resourceCount(partTotals[idx])]),
    read: index => {
      if (rows[index].every(value => value === null)) return [];
      const list = parts.map(([, name, color], part) => [name, resourceCount(rows[index][part] ?? 0), parts.length > 1 ? resourceColors[color] : null]);
      if (parts.length > 1) list.push(['合计', resourceCount(sums[index]), null]);
      return list;
    },
  });
}

// Visual top-container horizontal bar comparison (memory & CPU) so heavy workloads pop immediately.
function resourceContainerComparison(rows, nameOf, chosenKey, onPick) {
  const wrap = element('div', '', 'resource-rank-grid');
  const buildColumn = (heading, items, metricFn, limitFn, formatFn, color, emptyText) => {
    const box = element('div', '', 'resource-rank-box');
    box.append(element('h3', heading, 'resource-rank-title'));
    const sorted = [...items].filter(r => metricFn(r) !== null && Number.isFinite(metricFn(r)))
      .sort((a, b) => metricFn(b) - metricFn(a))
      .slice(0, 8);
    if (!sorted.length) {
      box.append(note(emptyText));
      return box;
    }
    const maxVal = Math.max(0.0001, ...sorted.map(metricFn));
    const list = element('div', '', 'resource-rank-list');
    for (const row of sorted) {
      const val = metricFn(row), limit = limitFn(row);
      const ratio = limit && limit > 0 ? Math.min(1, val / limit) : Math.min(1, val / maxVal);
      const toneColor = limit && limit > 0
        ? (val / limit >= 0.85 ? resourceColors.failed : val / limit >= 0.7 ? resourceColors.stopped : color)
        : color;
      const itemBtn = element('button', '', 'quiet resource-rank-item');
      itemBtn.type = 'button';
      itemBtn.dataset.containerKey = row.key;
      itemBtn.setAttribute('aria-pressed', String(row.key === chosenKey));
      itemBtn.addEventListener('click', () => onPick(row));
      const head = element('div', '', 'resource-rank-item-head');
      head.append(
        element('span', nameOf(row), 'resource-rank-name'),
        element('strong', formatFn(val) + (limit ? ` / ${formatFn(limit)}` : ''), 'resource-rank-val'),
      );
      itemBtn.append(head, resourceMeter(ratio, toneColor));
      list.append(itemBtn);
    }
    box.append(list);
    return box;
  };
  wrap.append(
    buildColumn('内存占用排行', rows, r => r.memory_bytes, r => r.memory_limit_bytes, storageSize, resourceColors.memory, '暂无容器内存读数。'),
    buildColumn('CPU 占用排行', rows, r => r.cpu_cores, r => r.cpu_limit, resourceCores, resourceColors.main, '等待第二次采样以计算 CPU 核数。'),
  );
  return wrap;
}

// End-to-end visual throughput proportions (webhook intake, dispatch decisions, task outcomes).
function resourcePipelineStrip(counts, all) {
  const sum = key => counts(key, all) ?? 0;
  const groups = [
    {
      title: 'Webhook 入站分流',
      parts: [
        { name: '进入收件队列', value: sum('webhook_queued'), color: resourceColors.main },
        { name: '仅存档', value: sum('webhook_archived'), color: resourceColors.other },
      ],
    },
    {
      title: '事件分派处理',
      parts: [
        { name: '已分派', value: sum('dispatch_decided'), color: resourceColors.main },
        { name: '已过滤', value: sum('dispatch_filtered'), color: resourceColors.other },
      ],
    },
    {
      title: '任务结束构成',
      parts: [
        { name: '成功', value: sum('tasks_succeeded'), color: resourceColors.main },
        { name: '取消或被替代', value: sum('tasks_cancelled'), color: resourceColors.stopped },
        { name: '失败', value: sum('tasks_failed'), color: resourceColors.failed },
      ],
    },
  ];
  const grid = element('div', '', 'resource-pipeline-grid');
  for (const group of groups) {
    const total = group.parts.reduce((acc, p) => acc + p.value, 0);
    const box = element('div', '', 'resource-pipeline-item');
    const head = element('div', '', 'resource-pipeline-head');
    head.append(element('span', group.title, 'muted'), element('strong', resourceCount(total)));
    const bar = storageSvg('svg', { viewBox: '0 0 1000 10', preserveAspectRatio: 'none', class: 'resource-pipeline-bar', 'aria-hidden': true });
    if (total > 0) {
      let x = 0;
      for (const part of group.parts) {
        if (part.value <= 0) continue;
        const w = part.value / total * 1000;
        bar.append(storageSvg('rect', { x, y: 0, width: w, height: 10, fill: part.color }));
        x += w;
      }
    } else {
      bar.append(storageSvg('rect', { x: 0, y: 0, width: 1000, height: 10, fill: '#dce3ec' }));
    }
    const legend = element('div', '', 'resource-pipeline-legend');
    for (const part of group.parts) {
      const pct = total > 0 ? Math.round(part.value / total * 100) + '%' : '0%';
      const tag = element('span', '', 'resource-pipeline-tag');
      tag.append(storageDot(part.color), element('span', `${part.name} ${resourceCount(part.value)} (${pct})`));
      legend.append(tag);
    }
    box.append(head, bar, legend);
    grid.append(box);
  }
  return grid;
}

/**
 * Monitoring panel used in `#/settings/storage` (`mode: 'resources' | 'queues' | 'all'`).
 * Reads its own `/api/storage/metrics` data independently so the rest of the page never waits on time-series queries.
 */
function resourceMetricsPanel(request, options = {}) {
  const mode = options.mode || 'all';
  let liveStorage = options.storageView || null;
  let liveStorageFresh = Boolean(liveStorage);
  const refreshStorage = typeof options.refreshStorage === 'function' ? options.refreshStorage : null;
  const onStorageRefreshed = typeof options.onStorageRefreshed === 'function' ? options.onStorageRefreshed : null;
  const panel = element('div', '', 'resource-monitor');
  panel.dataset.mode = mode;

  const bar = element('div', '', 'resource-filter');
  const body = element('div', '', 'resource-body');
  const status = note('正在读取监控数据…');
  const ranges = element('div', '', 'resource-ranges');
  const opened = new Set();
  let data = null, latest = 0;

  ranges.setAttribute('role', 'group');
  ranges.setAttribute('aria-label', '监控时间范围');
  status.setAttribute('role', 'status');

  const buttons = resourceRanges.map(([value, caption]) => [value, button(caption, () => {
    resourceRange = value;
    mark();
    void load(true);
  })]);
  const mark = () => { for (const [value, node] of buttons) node.setAttribute('aria-pressed', String(value === resourceRange)); };
  ranges.append(...buttons.map(([, node]) => node));
  const refreshBtn = button('刷新监控', () => void load(true), 'quiet');
  bar.append(ranges, refreshBtn, status);
  panel.append(bar, body);
  mark();

  const emptyTitle = mode === 'resources'
    ? '整机与容器监控'
    : mode === 'queues'
      ? '消息队列与任务吞吐'
      : '主机与队列监控';
  const emptyCard = (message, tone = 'muted') => {
    const card = settingsCard(emptyTitle, 'h2');
    card.append(element('p', message, tone));
    if (mode === 'resources' || mode === 'queues') {
      const links = element('div', '', 'resource-section-actions');
      const healthLink = element('a', '查看运行健康 →', 'ops-kpi-link');
      healthLink.href = '#/settings/storage?tab=health';
      const storageLink = element('a', '查看存储与清理 →', 'ops-kpi-link');
      storageLink.href = '#/settings/storage?tab=storage';
      links.append(healthLink, storageLink);
      card.append(links);
    }
    return card;
  };

  const load = async (isRefresh = false) => {
    const turn = ++latest;
    try {
      const storagePromise = isRefresh && refreshStorage
        ? refreshStorage().then(value => ({ ok: true, value }), () => ({ ok: false, value: null }))
        : null;
      const next = await api('/api/storage/metrics?range=' + resourceRange);
      const refreshed = storagePromise ? await storagePromise : null;
      if (turn !== latest || request !== renderVersion) return;
      data = next;
      if (isRefresh) {
        if (refreshed?.ok && refreshed.value) {
          liveStorage = refreshed.value;
          liveStorageFresh = true;
          if (typeof updateConsoleDispatchBacklog === 'function') {
            updateConsoleDispatchBacklog(liveStorage.runtime?.dispatch_backlog ?? null);
          }
          onStorageRefreshed?.(liveStorage);
        } else {
          liveStorageFresh = false;
        }
      }
      draw();
    } catch (error) {
      if (turn === latest && request === renderVersion) {
        const msg = '读取监控数据失败：' + readErrorText(error) + (data ? '。下面是上一次读到的数据。' : '');
        status.textContent = data ? msg : '读取监控数据失败';
        if (!data) body.replaceChildren(emptyCard(msg, 'view-error'));
      }
    }
  };

  // Collapsible data table matching the chart buckets (newest first).
  const table = (id, label, headers, buckets, cells) => {
    const details = element('details', '', 'storage-diagnostics');
    const rows = costTable(['时段', ...headers]);
    details.open = opened.has(id);
    details.addEventListener('toggle', () => { if (details.open) opened.add(id); else opened.delete(id); });
    for (const bucket of [...buckets].reverse()) {
      const row = element('tr');
      row.append(...[resourceClock(bucket.start, true), ...cells(bucket.points)].map(text => element('td', text)));
      rows.body.append(row);
    }
    details.append(element('summary', label), rows.wrap);
    return details;
  };

  const draw = () => {
    const now = data.current, buckets = resourceBuckets(data), all = [...data.at.keys()], cards = [];
    const highest = (key, points, format) => {
      const values = points.map(index => data.series[key]?.peak[index] ?? null);
      return values.every(value => value === null) ? '—' : format(resourceMax(values));
    };
    const counts = (key, points) => {
      if (key === 'webhook_archived') {
        const received = counts('webhook_received', points);
        return received === null ? null : Math.max(0, received - (counts('webhook_queued', points) ?? 0));
      }
      const values = points.map(index => data.counts[key]?.[index] ?? null);
      return points.every(index => data.counts.webhook_received?.[index] == null)
        ? null
        : values.reduce((sum, value) => sum + (value ?? 0), 0);
    };

    status.textContent = !now
      ? '等待首次采样'
      : `采样于 ${timeText(now.sampled_at)}，每 ${Math.round(data.interval_ms / 60_000)} 分钟一次，保留 ${data.retention_days} 天。`
        + (data.first_sample_at && Date.parse(data.first_sample_at) > data.at[0] ? `监控从 ${timeText(data.first_sample_at)} 开始积累，此前没有数据。` : '');
    if (!now) {
      body.replaceChildren(emptyCard('还没有采样。启动后每分钟采样一次；部署关闭运行时健康采样时，这里不会有数据。'));
      return;
    }

    const several = now.nodes.length > 1;
    const allContainers = now.nodes.flatMap(node => node.containers).sort((a, b) => b.memory_bytes - a.memory_bytes);

    if (mode === 'resources' || mode === 'all') {
      // Executive top KPI summary strip for hosts & containers.
      const kpiStrip = element('div', '', 'ops-kpi-strip');
      const liveNodes = now.nodes.filter(n => n.host);
      const totalCpus = liveNodes.reduce((s, n) => s + (n.host.cpus || 0), 0);
      const avgCpu = liveNodes.length && liveNodes.some(n => n.host.cpu_percent !== null)
        ? liveNodes.filter(n => n.host.cpu_percent !== null).reduce((s, n) => s + n.host.cpu_percent, 0) / liveNodes.filter(n => n.host.cpu_percent !== null).length
        : null;
      const memUsed = liveNodes.reduce((s, n) => s + (n.host.memory_used_bytes || 0), 0);
      const memTotal = liveNodes.reduce((s, n) => s + (n.host.memory_total_bytes || 0), 0);
      const memShare = memTotal > 0 ? memUsed / memTotal : null;

      const kpiCard = (label, mainVal, sub, meterRatio = null, meterColor = null, link = null) => {
        const box = element('div', '', 'ops-kpi-card');
        const head = element('div', '', 'ops-kpi-head');
        head.append(element('span', label, 'muted'));
        if (link) {
          const anchor = element('a', link[0], 'ops-kpi-link');
          anchor.href = link[1];
          head.append(anchor);
        }
        box.append(head, element('strong', mainVal, 'ops-kpi-value'));
        if (meterRatio !== null) box.append(resourceMeter(meterRatio, meterColor));
        box.append(element('small', sub, 'muted'));
        return box;
      };

      const projectContainers = allContainers.filter(r => r.kind === 'project');
      const stoppedAll = [...new Set(now.nodes.flatMap(n => n.stopped_projects))].filter(name => !projectContainers.some(r => r.name === name));
      kpiStrip.append(
        kpiCard(
          several ? `宿主机 CPU（${liveNodes.length}/${now.nodes.length} 节点）` : '宿主机 CPU',
          avgCpu === null ? '—' : resourcePercent(avgCpu),
          (totalCpus ? `共 ${totalCpus} 核` : '核数未知') + (liveNodes[0]?.host?.load?.length ? ` · 负载 ${liveNodes[0].host.load.map(v => v.toLocaleString('zh-CN')).join(' / ')}` : ''),
          avgCpu === null ? null : avgCpu / 100,
          avgCpu !== null && avgCpu >= 85 ? resourceColors.failed : avgCpu !== null && avgCpu >= 70 ? resourceColors.stopped : resourceColors.main,
        ),
        kpiCard(
          '宿主机内存',
          memShare === null ? '—' : resourcePercent(memShare * 100),
          memTotal > 0 ? `${storageSize(memUsed)}，共 ${storageSize(memTotal)}` : '暂无内存读数',
          memShare,
          memShare !== null && memShare >= 0.85 ? resourceColors.failed : memShare !== null && memShare >= 0.7 ? resourceColors.stopped : resourceColors.memory,
        ),
        kpiCard(
          '容器与运行任务',
          `${resourceCount(allContainers.length)} 组容器`,
          `运行中任务 ${now.running_tasks === null ? '—' : resourceCount(now.running_tasks)}` + (stoppedAll.length ? ` · 未运行项目 ${stoppedAll.length}` : ''),
          null, null,
          mode === 'resources' ? ['队列 →', '#/settings/storage?tab=queues'] : null,
        ),
      );
      if (liveStorage) {
        const machine = liveStorage.overview?.machine;
        const diskRatio = machine && machine.total > 0 ? machine.used / machine.total : null;
        const runtimeAlerts = Number(liveStorage.runtime?.alerts?.active_count ?? (liveStorage.runtime?.alerts?.active?.length || 0));
        const diskAlerts = liveStorage.alerts?.length || 0;
        const activeAlerts = runtimeAlerts + diskAlerts;
        const kpiSub = activeAlerts > 0
          ? `${activeAlerts} 项活跃告警` + (machine ? ` · 剩余 ${storageSize(machine.free)}` : '')
          : (machine ? `剩余 ${storageSize(machine.free)} · 无活跃告警` : '无活跃告警');
        kpiStrip.append(kpiCard(
          '磁盘与健康态',
          diskRatio !== null ? `磁盘 ${resourcePercent(diskRatio * 100)}` : (activeAlerts > 0 ? `${activeAlerts} 项告警` : '运行正常'),
          liveStorageFresh ? kpiSub : kpiSub + (liveStorage.refreshed_at ? `（快照 ${timeText(liveStorage.refreshed_at)}）` : '（上次快照）'),
          diskRatio,
          activeAlerts > 0 ? resourceColors.failed : (diskRatio !== null && diskRatio >= 0.85 ? resourceColors.failed : diskRatio !== null && diskRatio >= 0.75 ? resourceColors.stopped : resourceColors.memory),
          runtimeAlerts > 0 ? ['健康 →', '#/settings/storage?tab=health'] : ['存储 →', '#/settings/storage?tab=storage'],
        ));
      }
      cards.push(kpiStrip);

      // Card 1: Host CPU, Memory & System Load.
      const hosts = settingsCard('整机 CPU 与内存', 'h2');
      if (now.manager_error && !now.nodes.length) {
        hosts.append(element('p', `读取 manager 失败（${now.manager_error}），还没有读到过整机和容器的数据。`, 'view-error'));
      }
      for (const node of now.nodes) {
        const { host } = node, key = 'host/' + node.node_id;
        const nodeBlock = element('div', '', several ? 'resource-node-block' : 'resource-node-single');
        if (several) {
          const nodeHead = element('div', '', 'resource-node-head');
          nodeHead.append(
            element('h3', '节点 ' + node.name),
            element('span', node.error ? '读取失败' : '在线', node.error ? 'status status-danger' : 'status status-success'),
          );
          nodeBlock.append(nodeHead);
        }
        if (node.error) {
          nodeBlock.append(element('p', (several ? '本次读取这个节点失败' : '本次读取 manager 失败') + `（${node.error}），`
            + (node.read_at ? `整机和容器的当前值是 ${timeText(node.read_at)} 读到的，曲线在此之后断开。` : '还没有读到过它的整机和容器数据。'), 'view-error'));
        }
        if (!host) { hosts.append(nodeBlock); continue; }
        if (several) {
          const share = host.memory_used_bytes / host.memory_total_bytes * 100;
          const stats = element('div', '', 'storage-health-stats resource-stats');
          stats.append(
            storageStat('CPU 使用率', host.cpu_percent === null ? '—' : resourcePercent(host.cpu_percent), host.cpus ? `共 ${host.cpus} 核` : '核数未知'),
            storageStat('内存已用', resourcePercent(share), `${storageSize(host.memory_used_bytes)}，共 ${storageSize(host.memory_total_bytes)}`),
            storageStat('系统负载', host.load.map(value => value.toLocaleString('zh-CN')).join(' / '), '1、5、15 分钟平均'),
          );
          nodeBlock.append(stats);
        } else {
          const spec = element('p', `${host.cpus ? `共 ${host.cpus} 核` : '核数未知'} · 总内存 ${storageSize(host.memory_total_bytes)} · 1/5/15 分钟负载 ${host.load.map(value => value.toLocaleString('zh-CN')).join(' / ')}`, 'resource-node-spec muted');
          nodeBlock.append(spec);
        }
        const charts = element('div', '', 'resource-charts resource-charts-triple');
        charts.append(
          resourceTrend(data, key + '/cpu_percent', {
            title: 'CPU 使用率', value: host.cpu_percent === null ? '—' : resourcePercent(host.cpu_percent),
            format: resourcePercent, top: 100, color: resourceColors.main, showPeak: true,
          }),
          resourceTrend(data, key + '/memory_bytes', {
            title: '内存已用', value: storageSize(host.memory_used_bytes),
            format: storageSize, top: host.memory_total_bytes, color: resourceColors.memory, showPeak: true,
          }),
          resourceTrend(data, key + '/load', {
            title: '系统负载（1 分钟）', value: Number.isFinite(host.load[0]) ? host.load[0].toLocaleString('zh-CN') : '—',
            format: v => v.toLocaleString('zh-CN', { maximumFractionDigits: 1 }),
            top: peak => resourceTop(Math.max(1, peak)),
            color: resourceColors.load, showPeak: true,
            line: host.cpus ? ['核数参考', host.cpus] : null,
          }),
        );
        nodeBlock.append(charts, table(key, '查看时段数据表', ['CPU 最高', '内存最高', '1 分钟负载最高'], buckets, points => [
          highest(key + '/cpu_percent', points, resourcePercent),
          highest(key + '/memory_bytes', points, storageSize),
          highest(key + '/load', points, value => value.toLocaleString('zh-CN')),
        ]));
        hosts.append(nodeBlock);
      }
      hosts.append(note('整机数据包含宿主机上的全部进程。内存已用不含可以随时回收的缓存。'));
      cards.push(hosts);

      // Card 2: Work Containers (ranking bars + selected container trend charts + tables).
      const work = settingsCard('工作容器', 'h2');
      const nameOf = row => (row.kind === 'assistant' ? `助手电脑（${row.count} 台）` : row.name)
        + (several ? ' · ' + now.nodes.find(node => node.node_id === row.node_id).name : '');
      const detail = element('div', '', 'resource-container-detail');
      const picks = new Map();

      const syncSelection = key => {
        for (const [itemKey, node] of picks) node.setAttribute('aria-pressed', String(itemKey === key));
        for (const btn of work.querySelectorAll('.resource-rank-item')) {
          btn.setAttribute('aria-pressed', String(btn.dataset.containerKey === key));
        }
      };

      const pick = row => {
        resourceChosenContainer = row.key;
        syncSelection(row.key);
        const detailHead = element('div', '', 'resource-detail-head');
        detailHead.append(
          element('strong', nameOf(row)),
          element('span', row.kind === 'project' ? '项目工作容器' : row.kind === 'assistant' ? '助手电脑汇总' : '平台服务', 'status'),
          element('span', `CPU ${row.cpu_cores === null ? '—' : resourceCores(row.cpu_cores)}` + (row.cpu_limit ? ` / 上限 ${resourceCores(row.cpu_limit)}` : ''), 'muted'),
          element('span', `内存 ${storageSize(row.memory_bytes)}` + (row.memory_limit_bytes ? ` / 上限 ${storageSize(row.memory_limit_bytes)}` : ''), 'muted'),
          element('span', `进程 ${row.pids === null ? '—' : resourceCount(row.pids)}`, 'muted'),
        );
        const detailCharts = element('div', '', 'resource-charts');
        detailCharts.append(
          resourceTrend(data, row.key + '/cpu_cores', {
            title: nameOf(row) + ' 的 CPU', value: row.cpu_cores === null ? '—' : resourceCores(row.cpu_cores),
            format: resourceCores, top: resourceCoresTop, line: ['上限', row.cpu_limit], color: resourceColors.main, showPeak: true,
          }),
          resourceTrend(data, row.key + '/memory_bytes', {
            title: nameOf(row) + ' 的内存', value: storageSize(row.memory_bytes),
            format: storageSize, top: resourceSizeTop, line: ['上限', row.memory_limit_bytes], color: resourceColors.memory, showPeak: true,
          }),
        );
        detail.replaceChildren(detailHead, detailCharts);
      };

      const list = (title, items) => {
        const grid = costTable([title, 'CPU 当前', 'CPU 最高', 'CPU 走势', '内存当前', '内存最高', '内存走势', '进程数']);
        grid.wrap.classList.add('resource-containers');
        for (const row of items) {
          const line = element('tr'), name = element('td'), node = button(nameOf(row), () => pick(row));
          picks.set(row.key, node);
          name.append(node);
          const cell = (metricKey, currentVal, limit, format, color) => {
            const series = data.series[row.key + '/' + metricKey];
            const current = element('td', currentVal === null ? '—' : format(currentVal));
            const trend = element('td');
            const peak = resourceMax(series?.peak ?? []);
            if (limit) current.append(element('small', '上限 ' + format(limit), 'muted'));
            if (series) trend.append(resourceSpark(series.average, peak || 1, color));
            return [current, element('td', series ? format(peak) : '—'), trend];
          };
          line.append(
            name,
            ...cell('cpu_cores', row.cpu_cores, row.cpu_limit, resourceCores, resourceColors.main),
            ...cell('memory_bytes', row.memory_bytes, row.memory_limit_bytes, storageSize, resourceColors.memory),
            element('td', row.pids === null ? '—' : resourceCount(row.pids)),
          );
          grid.body.append(line);
        }
        return grid.wrap;
      };

      const projects = allContainers.filter(row => row.kind === 'project');
      const others = allContainers.filter(row => row.kind !== 'project');
      for (const node of now.nodes) {
        if (node.containers_read_at !== now.sampled_at) {
          work.append(element('p', `本次没有读到${several ? '节点 ' + node.name + ' 的' : ''}容器列表，`
            + (node.containers_read_at ? `下面是 ${timeText(node.containers_read_at)} 读到的。` : '稍后自动重试。'), 'view-error'));
        }
      }
      if (now.nodes.some(node => node.containers_read_at)) {
        const selected = allContainers.find(item => item.key === resourceChosenContainer) ?? projects[0] ?? allContainers[0];
        if (allContainers.length) {
          work.append(resourceContainerComparison(allContainers, nameOf, selected?.key ?? null, pick));
        }
        work.append(detail);
        work.append(projects.length ? list('项目工作容器', projects) : note('现在没有运行中的项目工作容器。'));
        if (others.length) work.append(list('平台服务与助手电脑', others));
        const stopped = [...new Set(now.nodes.flatMap(node => node.stopped_projects))].filter(name => !projects.some(row => row.name === name));
        if (stopped.length) work.append(note(`另有 ${stopped.length} 个项目的工作容器没有运行：${stopped.join('、')}。`));
        if (selected) {
          work.append(note('点击排行条或表格中的容器名称，可切换上方 CPU 与内存走势图。表中走势按各自最高值缩放，用于观察变化趋势。'));
          pick(selected);
        }
      }
      cards.push(work);
    }

    if (mode === 'queues' || mode === 'all') {
      const sum = key => counts(key, all) ?? 0;
      const done = sum('tasks_succeeded'), failedTasks = sum('tasks_failed'), cancelledTasks = sum('tasks_cancelled');
      const ended = done + failedTasks;
      const successRate = ended ? done / ended : null;

      // Top KPI summary for queues & throughput.
      const kpiStrip = element('div', '', 'ops-kpi-strip ops-kpi-strip-five');
      const statTile = (label, main, sub, ring = null) => {
        const box = element('div', '', 'ops-kpi-card');
        if (ring) {
          const split = element('div', '', 'ops-kpi-with-ring');
          const copy = element('div', '', 'ops-kpi-copy');
          copy.append(element('span', label, 'muted'), element('strong', main, 'ops-kpi-value'), element('small', sub, 'muted'));
          split.append(copy, ring);
          box.append(split);
        } else {
          box.append(element('span', label, 'muted'), element('strong', main, 'ops-kpi-value'), element('small', sub, 'muted'));
        }
        return box;
      };
      const rateRing = successRate !== null && typeof storageDonut === 'function'
        ? storageDonut(
          [{ value: done, color: resourceColors.main }, { value: failedTasks, color: resourceColors.failed }],
          { centerValue: Math.round(successRate * 100) + '%', size: 54, thickness: 7, compact: true },
        )
        : null;

      kpiStrip.append(
        statTile('运行中的任务', now.running_tasks === null ? '—' : resourceCount(now.running_tasks), '期间最高 ' + highest('tasks/running', all, resourceCount)),
        statTile('入站消息', resourceCount(sum('webhook_received') + sum('channel_received')), `Webhook ${resourceCount(sum('webhook_received'))}，飞书 ${resourceCount(sum('channel_received'))}`),
        statTile('已处理的 Webhook', resourceCount(sum('webhook_completed') + sum('webhook_failed')), `其中失败 ${resourceCount(sum('webhook_failed'))}`),
        statTile('成功的任务', resourceCount(done), ended ? `失败 ${resourceCount(failedTasks)}，成功率 ${resourcePercent(successRate * 100)}` + (cancelledTasks ? `，取消 ${resourceCount(cancelledTasks)}` : '') : '没有结束的任务', rateRing),
        statTile('成功任务平均运行时长', done ? resourceWait(sum('tasks_succeeded_runtime_ms') / done) : '—', '不含排队和等待'),
      );
      cards.push(kpiStrip);

      // Card 1: Queue Backlog & Wait Time (4 interactive sparkline overview cards + focused detail charts + optional expand-all).
      const queues = settingsCard('消息队列积压', 'h2');
      const liveQueues = liveStorage?.runtime?.queues ?? null;
      const queueState = name => {
        const q = now.queues[name];
        if (!q) return { kind: 'unsampled', cardLabel: '未采样', detailLabel: '尚未采样', badgeClass: 'status', alerting: false };
        const live = liveStorageFresh ? (liveQueues?.[name] ?? null) : null;
        const hasThreshold = (q.alert_length != null && q.alert_length > 0) || (q.alert_age_ms != null && q.alert_age_ms > 0);
        const hasMonitor = live != null && typeof live.alerting === 'boolean';
        if (!hasThreshold && !hasMonitor) {
          return { kind: 'unmonitored', cardLabel: '未设告警线', detailLabel: '未设告警线', badgeClass: 'status', alerting: false };
        }
        const isAlerting = (live?.alerting === true)
          || (q.alert_length != null && q.length >= q.alert_length)
          || (q.alert_age_ms != null && q.oldest_age_ms >= q.alert_age_ms);
        return isAlerting
          ? { kind: 'alert', cardLabel: '告警', detailLabel: '告警中', badgeClass: 'status status-danger', alerting: true }
          : { kind: 'normal', cardLabel: '正常', detailLabel: '正常', badgeClass: 'status status-success', alerting: false };
      };
      const defaultQueue = resourceQueues.find(([name]) => name === resourceChosenQueue)?.[0]
        ?? resourceQueues.find(([name]) => queueState(name).alerting)?.[0]
        ?? resourceQueues.reduce((best, [name]) => (now.queues[name]?.length ?? -1) > (now.queues[best]?.length ?? -1) ? name : best, resourceQueues[0][0]);
      resourceChosenQueue = defaultQueue;

      const queueGrid = element('div', '', 'resource-queue-grid');
      const queueDetail = element('div', '', 'resource-queue-detail');
      const allCompareWrap = element('div', '', 'resource-queue-compare');
      const queueButtons = new Map();

      const buildQueuePair = (name, title, meaning) => {
        const queue = now.queues[name], key = 'queue/' + name;
        const alertNow = queueState(name).alerting;
        const charts = element('div', '', 'resource-charts');
        charts.append(
          resourceTrend(data, key + '/length', {
            title: '积压长度', value: queue ? resourceCount(queue.length) + ' 条' : '—',
            format: resourceCount, drawn: 'peak', line: ['告警线', queue?.alert_length],
            color: alertNow ? resourceColors.failed : resourceColors.main,
          }),
          resourceTrend(data, key + '/age_ms', {
            title: '最久等待', value: queue ? resourceWait(queue.oldest_age_ms) : '—',
            format: resourceWait, top: resourceWaitTop, drawn: 'peak', line: ['告警线', queue?.alert_age_ms],
            color: alertNow ? resourceColors.failed : resourceColors.stopped,
          }),
        );
        return charts;
      };

      const renderLiveDiag = name => {
        const live = liveQueues?.[name]?.snapshot;
        if (!live) return null;
        const parts = [];
        if (name === 'webhook_inbox') {
          parts.push(`就绪 ${resourceCount(live.due_pending_count || 0)} · 退避 ${resourceCount(live.backoff_pending_count || 0)} · 处理中 ${resourceCount(live.processing_count || 0)}`);
          if (live.expired_lease_count > 0) parts.push(`租约过期 ${resourceCount(live.expired_lease_count)}`);
          if (Array.isArray(live.top_repositories) && live.top_repositories.length) {
            parts.push('主要仓库：' + live.top_repositories.slice(0, 3).map(r => `${r.repository_name}（${resourceCount(r.pending_count)}）`).join('、'));
          }
          if (Array.isArray(live.top_events) && live.top_events.length) {
            parts.push('主要事件：' + live.top_events.slice(0, 3).map(e => `${e.event}${e.action ? '.' + e.action : ''}（${resourceCount(e.pending_count)}）`).join('、'));
          }
        } else if (name === 'dispatch_events') {
          parts.push(`已到期 ${resourceCount(live.due_pending_count || 0)} · 处理中 ${resourceCount(live.dispatching_count || 0)}`);
          if (Array.isArray(live.top_repositories) && live.top_repositories.length) {
            parts.push('主要仓库：' + live.top_repositories.slice(0, 3).map(r => `${r.repository_name || r.repository_id}（${resourceCount(r.pending_count)}）`).join('、'));
          }
        }
        if (!parts.length) return null;
        const prefix = liveStorageFresh
          ? '实时诊断：'
          : (liveStorage?.refreshed_at ? `上次快照诊断（${timeText(liveStorage.refreshed_at)}）：` : '上次快照诊断：');
        return element('p', prefix + parts.join('；'), 'resource-queue-diag muted');
      };

      const selectQueue = targetName => {
        resourceChosenQueue = targetName;
        for (const [qName, btn] of queueButtons) btn.setAttribute('aria-pressed', String(qName === targetName));
        const [, title, meaning] = resourceQueues.find(([n]) => n === targetName) || resourceQueues[0];
        const head = element('div', '', 'resource-detail-head');
        const state = queueState(targetName);
        head.append(
          element('h3', title),
          element('span', state.detailLabel, state.badgeClass),
          element('small', meaning, 'muted'),
        );
        const diag = renderLiveDiag(targetName);
        queueDetail.replaceChildren(head, ...(diag ? [diag] : []), buildQueuePair(targetName, title, meaning));
      };

      for (const [name, title, meaning] of resourceQueues) {
        const queue = now.queues[name], key = 'queue/' + name;
        const series = data.series[key + '/length'];
        const peakLen = resourceMax(series?.peak ?? []);
        const state = queueState(name);
        const cardBtn = element('button', '', 'quiet resource-queue-card');
        cardBtn.type = 'button';
        cardBtn.dataset.queueName = name;
        cardBtn.setAttribute('aria-pressed', String(name === resourceChosenQueue));
        cardBtn.addEventListener('click', () => selectQueue(name));

        const topRow = element('div', '', 'resource-queue-card-head');
        topRow.append(
          element('span', title, 'resource-queue-card-title'),
          element('span', state.cardLabel, state.badgeClass),
        );
        const valRow = element('div', '', 'resource-queue-card-vals');
        valRow.append(
          element('strong', queue ? resourceCount(queue.length) + ' 条' : '—'),
          element('small', queue ? '最久 ' + resourceWait(queue.oldest_age_ms) : '无读数', 'muted'),
        );
        const metaRow = element('div', '', 'resource-queue-card-meta');
        metaRow.append(element('small', series ? '期间最高 ' + resourceCount(peakLen) : '没有采样', 'muted'));
        if (queue?.alert_length) metaRow.append(element('small', '阈值 ' + resourceCount(queue.alert_length), 'muted'));
        const sparkWrap = element('div', '', 'resource-queue-spark-wrap');
        if (series) {
          const sparkColor = state.alerting ? resourceColors.failed : (peakLen > 0 ? resourceColors.main : resourceColors.other);
          sparkWrap.append(resourceSpark(series.peak, Math.max(peakLen, queue?.alert_length || 1), sparkColor, 'resource-queue-spark'));
        }
        cardBtn.append(topRow, valRow, sparkWrap, metaRow);
        queueButtons.set(name, cardBtn);
        queueGrid.append(cardBtn);
      }

      const compareToggle = button(resourceShowAllQueues ? '收起全部队列对比' : '展开全部 4 条队列走势', () => {
        resourceShowAllQueues = !resourceShowAllQueues;
        renderCompare();
      }, 'quiet resource-compare-toggle');

      const renderCompare = () => {
        compareToggle.textContent = resourceShowAllQueues ? '收起全部队列对比' : '展开全部 4 条队列走势';
        compareToggle.setAttribute('aria-expanded', String(resourceShowAllQueues));
        allCompareWrap.hidden = !resourceShowAllQueues;
        queueDetail.hidden = resourceShowAllQueues;
        if (resourceShowAllQueues && !allCompareWrap.childElementCount) {
          for (const [name, title, meaning] of resourceQueues) {
            const sub = element('div', '', 'resource-queue-compare-item');
            const heading = element('h3', title);
            heading.append(element('small', meaning, 'muted'));
            sub.append(heading, buildQueuePair(name, title, meaning));
            allCompareWrap.append(sub);
          }
        }
      };

      selectQueue(resourceChosenQueue);
      renderCompare();

      const queueActions = element('div', '', 'resource-section-actions');
      queueActions.append(compareToggle);
      const progressQueue = liveQueues?.issue_development_progress;
      if (progressQueue) {
        const ps = progressQueue.snapshot;
        const chip = element('div', '', 'resource-inline-status');
        const chipBadge = !ps ? '未采样' : !liveStorageFresh ? '上次快照' : progressQueue.alerting ? '告警中' : '正常';
        const chipClass = !ps || !liveStorageFresh ? 'status' : progressQueue.alerting ? 'status status-danger' : 'status status-success';
        const snapSuffix = !liveStorageFresh && liveStorage?.refreshed_at ? `（快照 ${timeText(liveStorage.refreshed_at)}）` : '';
        chip.append(
          element('span', chipBadge, chipClass),
          element('span', 'Issue 进度结算：' + (ps ? `到期未结算 ${resourceCount(ps.due_count || 0)} · 近 1 分尝试 ${resourceCount(ps.attempts_last_minute || 0)}${snapSuffix}` : '尚未首次巡检'), 'muted'),
        );
        const healthJump = element('a', '运行健康详情 →', 'ops-kpi-link');
        healthJump.href = '#/settings/storage?tab=health';
        chip.append(healthJump);
        queueActions.append(chip);
      }

      queues.append(
        queueGrid,
        queueDetail,
        allCompareWrap,
        queueActions,
        note('曲线取每段时间内的最高值。最久等待是队列里最早一条到采样时已经等了多久，退避重试中的也计算在内。'),
        table('queues', '查看全部队列数据表', resourceQueues.flatMap(([, title]) => [title + '积压', title + '最久等待']), buckets,
          points => resourceQueues.flatMap(([name]) => [highest(`queue/${name}/length`, points, resourceCount), highest(`queue/${name}/age_ms`, points, resourceWait)])),
      );
      cards.push(queues);

      // Card 2: Message & Task Throughput (pipeline proportions + compact 3-column stacked SVG bar grid).
      const flows = settingsCard('消息与任务处理量', 'h2');
      const flowCharts = element('div', '', 'resource-charts resource-charts-triple');
      flowCharts.append(...resourceFlows.map(flow => resourceBars(data, buckets, counts, flow)));
      const columns = resourceFlows.flatMap(([title, parts]) => parts.map(([key, name]) => [key, parts.length > 1 ? title + '：' + name : title]));
      flows.append(
        resourcePipelineStrip(counts, all),
        flowCharts,
        note('数量每 5 分钟汇总一次，最近几分钟的稍后出现。任务失败后重试，再次结束时会再计一次。'),
        table('flows', '查看时段数据表', columns.map(([, title]) => title), buckets,
          points => columns.map(([key]) => { const value = counts(key, points); return value === null ? '—' : resourceCount(value); })),
      );
      cards.push(flows);
    }

    // Preserve reader focus and horizontal table scroll across background refreshes.
    const controls = () => [...body.querySelectorAll('button, summary, .resource-plot')];
    const tables = () => [...body.querySelectorAll('.cost-table-scroll')];
    const focused = controls().indexOf(document.activeElement);
    const scrolled = tables().map(node => node.scrollLeft);
    body.replaceChildren(...cards);
    if (focused >= 0) controls()[focused]?.focus({ preventScroll: true });
    for (const [index, node] of tables().entries()) if (scrolled[index]) node.scrollLeft = scrolled[index];
  };

  const timer = setInterval(() => {
    if (request !== renderVersion || !panel.isConnected) { clearInterval(timer); return; }
    // Keep the chart still while a reader inspects a readout; the next tick refreshes.
    if (!document.hidden && ![...panel.querySelectorAll('.resource-readout')].some(node => !node.hidden)) void load(true);
  }, 60_000);
  void load(false);
  return panel;
}
