// Monitoring on the storage page: the hosts, the platform's containers, the queues, and what came in and was finished.
// GET /api/storage/metrics answers one point per five minutes (half an hour for seven days); null means nothing was sampled.
// Value, caption, width of one bar, how a bar is called, and the hours between two time labels.
const resourceRanges = [['6h', '近 6 小时', 30 * 60_000, '每半小时', 2], ['24h', '近 24 小时', 3_600_000, '每小时', 6], ['7d', '近 7 天', 6 * 3_600_000, '每 6 小时', 24]];
let resourceRange = '24h';
const resourceQueues = [['webhook_inbox', 'Webhook 收件', 'GitHub 事件已收下，等待处理'], ['dispatch_events', '事件分派', '处理后的事件，等待决定触发什么任务'],
  ['channel_inbox', '飞书消息', '群聊和私聊消息，等待助手开始回答'], ['tasks', '等待执行的任务', '等待空闲名额，或等待重试、配置、环境和 PR 更新']];
const resourceColors = { main: '#245de0', other: '#008975', stopped: '#d08524', failed: '#ad3039' };
const resourceFlows = [
  ['Webhook 入站', [['webhook_queued', '进入收件队列', 'main'], ['webhook_archived', '仅存档，不处理', 'other']]],
  ['Webhook 处理完成', [['webhook_completed', '完成', 'main'], ['webhook_failed', '失败', 'failed']]],
  ['飞书消息入站', [['channel_received', '消息', 'main']]],
  ['事件分派处理', [['dispatch_decided', '已分派', 'main'], ['dispatch_filtered', '已过滤', 'other']]],
  ['新建任务', [['tasks_created', '任务', 'main']]],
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
  return [...unit > 1 ? [1] : [], 2, 4, 6, 8, 10].map(step => step * unit).find(top => top >= value);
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
function resourceLine(values, top, className, width = 2) {
  const svg = storageSvg('svg', { viewBox: '0 0 1000 100', preserveAspectRatio: 'none', class: className, 'aria-hidden': true });
  svg.append(storageSvg('path', { d: resourcePath(values, top), fill: 'none', stroke: resourceColors.main, 'stroke-width': width, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'vector-effect': 'non-scaling-stroke' }));
  return svg;
}
// The small line of a table row has room for about 48 points, so neighbours are averaged.
function resourceSpark(values, top) {
  const size = Math.ceil(values.length / 48), merged = [];
  for (let from = 0; from < values.length; from += size) {
    const seen = values.slice(from, from + size).filter(value => value !== null);
    merged.push(seen.length ? seen.reduce((sum, value) => sum + value, 0) / seen.length : null);
  }
  return resourceLine(merged, top, 'resource-spark', 1.5);
}
// One chart: a title with the current reading, one axis, and a readout that follows the pointer or the arrow keys.
// `spans` are the time ranges of its positions, `marks` draws them and `read(index)` gives the rows of the readout.
function resourceChart({ title, value, hint, data, spans, top, format, marks, read, legend = [], line = null }) {
  const figure = element('figure', '', 'resource-chart'), caption = element('figcaption'), plot = element('div', '', 'resource-plot');
  caption.append(element('span', title, 'resource-title'), element('strong', value), element('small', hint, 'muted'));
  figure.append(caption);
  if (legend.length > 1) {
    const list = element('ul', '', 'storage-legend');
    for (const [name, color] of legend) { const item = element('li'); item.append(storageDot(color), element('span', name)); list.append(item); }
    figure.append(list);
  }
  const scale = element('div', '', 'resource-scale'), area = element('div', '', 'resource-area'), times = element('div', '', 'resource-times');
  for (const share of [1, .5, 0]) scale.append(element('span', format(top * share)));
  area.append(...marks);
  // The caption names the dashed line: a label inside the plot would cover the peaks beside it.
  if (line?.[1] && line[1] <= top) {
    const mark = element('div', '', 'resource-limit'); mark.style.bottom = line[1] / top * 100 + '%'; area.append(mark);
    caption.append(element('small', '虚线为' + line[0] + ' ' + format(line[1]), 'muted'));
  }
  const every = resourceRanges.find(([range]) => range === data.range)[4], from = spans[0].from, whole = spans.at(-1).to - from;
  const labels = data.at.filter(at => { const date = new Date(at); return !date.getMinutes() && date.getHours() % every === 0; });
  for (const at of labels.filter((_, index) => index % Math.ceil(labels.length / 4) === 0)) {
    const share = (at - from) / whole; if (share > .96) continue;
    const label = element('span', every === 24 ? timestamp(at).slice(5, 10) : resourceClock(at)); label.style.left = share * 100 + '%'; times.append(label);
  }
  const cursor = element('div', '', 'resource-cursor'), readout = element('div', '', 'resource-readout');
  cursor.hidden = readout.hidden = true; readout.setAttribute('aria-live', 'polite');
  let shown = null;
  const show = index => {
    if (index === shown) return;
    shown = index; cursor.hidden = readout.hidden = index === null; if (index === null) return;
    const span = spans[index], share = (index + .5) / spans.length, rows = read(index);
    cursor.style.left = share * 100 + '%';
    readout.style.left = share < .5 ? share * 100 + '%' : 'auto'; readout.style.right = share < .5 ? 'auto' : (1 - share) * 100 + '%';
    readout.replaceChildren(element('p', resourceClock(span.from, true) + ' 至 ' + resourceClock(span.to)));
    if (!rows.length) readout.append(element('p', '这段时间没有采样'));
    for (const [name, text, color] of rows) {
      const row = element('p', '', 'resource-reading'); if (color) row.append(storageDot(color));
      row.append(element('span', name), element('strong', text)); readout.append(row);
    }
  };
  const follow = event => { const box = area.getBoundingClientRect(); show(Math.max(0, Math.min(spans.length - 1, Math.floor((event.clientX - box.left) / box.width * spans.length)))); };
  area.addEventListener('pointermove', follow); area.addEventListener('pointerdown', follow); area.addEventListener('pointerleave', () => show(null));
  plot.tabIndex = 0; plot.setAttribute('role', 'group'); plot.setAttribute('aria-label', `${title}：${value}，${hint}。左右方向键查看各时段`);
  plot.addEventListener('focus', () => { if (plot.matches(':focus-visible')) show(spans.length - 1); }); plot.addEventListener('blur', () => show(null));
  plot.addEventListener('keydown', event => {
    const last = spans.length - 1, at = shown ?? last, next = { ArrowLeft: Math.max(0, at - 1), ArrowRight: Math.min(last, at + 1), Home: 0, End: last }[event.key];
    if (next !== undefined) { event.preventDefault(); show(next); } else if (event.key === 'Escape') show(null);
  });
  area.append(cursor, readout); plot.append(scale, area, times); figure.append(plot);
  return figure;
}
// A line over the sampled points. `drawn` is the average or the peak of each point; the readout names both.
function resourceTrend(data, key, { title, value, format, top = resourceTop, drawn = 'average', line = null }) {
  const series = data.series[key], values = series?.[drawn] ?? data.at.map(() => null), peak = resourceMax(series?.peak ?? []), limit = typeof top === 'number' ? top : top(peak);
  const spans = data.at.map(at => ({ from: at, to: at + data.step_ms }));
  return resourceChart({ title, value, hint: series ? '期间最高 ' + format(peak) : '没有采样', data, spans, top: limit, format, line, marks: [resourceLine(values, limit, 'resource-line')],
    read: index => values[index] === null ? [] : [['平均', format(series.average[index])], ['最高', format(series.peak[index])]] });
}
function resourceBars(data, buckets, counts, [title, parts]) {
  const rows = buckets.map(bucket => parts.map(([key]) => counts(key, bucket.points))), sums = rows.map(row => row.reduce((sum, value) => sum + (value ?? 0), 0));
  const top = resourceTop(Math.max(...sums)), bars = element('div', '', 'resource-bars'), total = sums.reduce((sum, value) => sum + value, 0);
  for (const row of rows) {
    const bar = element('div', '', 'resource-bar');
    for (const [index, value] of row.entries()) if (value) { const part = element('i'); part.style.height = value / top * 100 + '%'; part.style.backgroundColor = resourceColors[parts[index][2]]; bar.append(part); }
    bars.append(bar);
  }
  return resourceChart({ title, value: resourceCount(total), hint: resourceRanges.find(([range]) => range === data.range)[3] + '最多 ' + resourceCount(Math.max(...sums)), data, spans: buckets, top, format: resourceCount, marks: [bars],
    legend: parts.map(([, name, color]) => [name, resourceColors[color]]),
    read: index => rows[index].every(value => value === null) ? [] : parts.map(([, name, color], part) => [name, resourceCount(rows[index][part] ?? 0), parts.length > 1 ? resourceColors[color] : null]) });
}
/** The monitoring block of the storage page. It reads its own data, so the rest of the page never waits for it. */
function resourceMetricsPanel(request) {
  const panel = element('div', '', 'resource-monitor'), bar = element('div', '', 'resource-filter'), body = element('div', '', 'resource-body'), status = note('正在读取监控数据…');
  const ranges = element('div', '', 'resource-ranges'), opened = new Set();
  let data = null, chosen = null, latest = 0;
  ranges.setAttribute('role', 'group'); ranges.setAttribute('aria-label', '监控时间范围'); status.setAttribute('role', 'status');
  const buttons = resourceRanges.map(([value, caption]) => [value, button(caption, () => { resourceRange = value; mark(); void load(); })]);
  const mark = () => { for (const [value, node] of buttons) node.setAttribute('aria-pressed', String(value === resourceRange)); };
  ranges.append(...buttons.map(([, node]) => node)); bar.append(ranges, button('刷新监控', () => void load()), status); panel.append(bar, body); mark();
  // The charts stay as they are until the next answer is there, and after a failed read.
  const load = async () => {
    const turn = ++latest;
    try {
      const next = await api('/api/storage/metrics?range=' + resourceRange); if (turn !== latest || request !== renderVersion) return;
      data = next; draw();
    } catch (error) { if (turn === latest && request === renderVersion) status.textContent = '读取监控数据失败：' + readErrorText(error) + (data ? '。下面是上一次读到的数据。' : ''); }
  };
  // The same numbers as the charts, one row per bar.
  const table = (id, headers, buckets, cells) => {
    const details = element('details', '', 'storage-diagnostics'), rows = costTable(['时段', ...headers]);
    details.open = opened.has(id); details.addEventListener('toggle', () => { if (details.open) opened.add(id); else opened.delete(id); });
    for (const bucket of [...buckets].reverse()) { const row = element('tr'); row.append(...[resourceClock(bucket.start, true), ...cells(bucket.points)].map(text => element('td', text))); rows.body.append(row); }
    details.append(element('summary', '查看数据表'), rows.wrap); return details;
  };
  const draw = () => {
    const now = data.current, buckets = resourceBuckets(data), all = [...data.at.keys()], cards = [];
    const highest = (key, points, format) => { const values = points.map(index => data.series[key]?.peak[index] ?? null); return values.every(value => value === null) ? '—' : format(resourceMax(values)); };
    const counts = (key, points) => {
      if (key === 'webhook_archived') { const received = counts('webhook_received', points); return received === null ? null : Math.max(0, received - (counts('webhook_queued', points) ?? 0)); }
      const values = points.map(index => data.counts[key]?.[index] ?? null);
      // A kind that never occurred has no list of its own; where anything was counted it is zero, elsewhere unknown.
      return points.every(index => data.counts.webhook_received?.[index] == null) ? null : values.reduce((sum, value) => sum + (value ?? 0), 0);
    };
    status.textContent = !now ? '还没有采样。启动后每分钟采样一次；部署关闭运行时健康采样时，这里不会有数据。'
      : `采样于 ${timeText(now.sampled_at)}，每 ${Math.round(data.interval_ms / 60_000)} 分钟一次，保留 ${data.retention_days} 天。`
        + (data.first_sample_at && Date.parse(data.first_sample_at) > data.at[0] ? `监控从 ${timeText(data.first_sample_at)} 开始积累，此前没有数据。` : '');
    if (!now) { body.replaceChildren(); return; }

    const hosts = settingsCard('整机 CPU 与内存', 'h2');
    if (now.manager_error && !now.nodes.length) hosts.append(element('p', `读取 manager 失败（${now.manager_error}），还没有读到过整机和容器的数据。`, 'view-error'));
    const several = now.nodes.length > 1;
    for (const node of now.nodes) {
      const { host } = node, stats = element('div', '', 'storage-health-stats resource-stats'), charts = element('div', '', 'resource-charts'), key = 'host/' + node.node_id;
      if (several) hosts.append(element('h3', '节点 ' + node.name));
      // A node that cannot be read keeps its last values, so each one says from when they are.
      if (node.error) hosts.append(element('p', (several ? '本次读取这个节点失败' : '本次读取 manager 失败') + `（${node.error}），` + (node.read_at ? `整机和容器的当前值是 ${timeText(node.read_at)} 读到的，曲线在此之后断开。` : '还没有读到过它的整机和容器数据。'), 'view-error'));
      if (!host) continue;
      const share = host.memory_used_bytes / host.memory_total_bytes * 100;
      stats.append(storageStat('CPU 使用率', host.cpu_percent === null ? '—' : resourcePercent(host.cpu_percent), host.cpus ? `共 ${host.cpus} 核` : '核数未知'),
        storageStat('内存已用', resourcePercent(share), `${storageSize(host.memory_used_bytes)}，共 ${storageSize(host.memory_total_bytes)}`),
        storageStat('系统负载', host.load.map(value => value.toLocaleString('zh-CN')).join(' / '), '1、5、15 分钟平均'));
      charts.append(resourceTrend(data, key + '/cpu_percent', { title: 'CPU 使用率', value: host.cpu_percent === null ? '—' : resourcePercent(host.cpu_percent), format: resourcePercent, top: 100 }),
        resourceTrend(data, key + '/memory_bytes', { title: '内存已用', value: storageSize(host.memory_used_bytes), format: storageSize, top: host.memory_total_bytes }));
      hosts.append(stats, charts, table(key, ['CPU 最高', '内存最高', '1 分钟负载最高'], buckets, points => [highest(key + '/cpu_percent', points, resourcePercent),
        highest(key + '/memory_bytes', points, storageSize), highest(key + '/load', points, value => value.toLocaleString('zh-CN'))]));
    }
    hosts.append(note('整机数据包含宿主机上的全部进程。内存已用不含可以随时回收的缓存。'));
    cards.push(hosts);

    const rows = now.nodes.flatMap(node => node.containers).sort((a, b) => b.memory_bytes - a.memory_bytes), work = settingsCard('工作容器', 'h2');
    const nameOf = row => (row.kind === 'assistant' ? `助手电脑（${row.count} 台）` : row.name) + (several ? ' · ' + now.nodes.find(node => node.node_id === row.node_id).name : '');
    const detail = element('div', '', 'resource-charts'), picks = new Map();
    const pick = row => {
      chosen = row.key; for (const [key, node] of picks) node.setAttribute('aria-pressed', String(key === chosen));
      detail.replaceChildren(resourceTrend(data, row.key + '/cpu_cores', { title: nameOf(row) + ' 的 CPU', value: row.cpu_cores === null ? '—' : resourceCores(row.cpu_cores), format: resourceCores, top: resourceCoresTop, line: ['上限', row.cpu_limit] }),
        resourceTrend(data, row.key + '/memory_bytes', { title: nameOf(row) + ' 的内存', value: storageSize(row.memory_bytes), format: storageSize, top: resourceSizeTop, line: ['上限', row.memory_limit_bytes] }));
    };
    const list = (title, items) => {
      const grid = costTable([title, 'CPU 当前', 'CPU 最高', 'CPU 走势', '内存当前', '内存最高', '内存走势', '进程数']); grid.wrap.classList.add('resource-containers');
      for (const row of items) {
        const line = element('tr'), name = element('td'), node = button(nameOf(row), () => pick(row)); picks.set(row.key, node); name.append(node);
        const cell = (key, now, limit, format) => {
          const series = data.series[row.key + '/' + key], current = element('td', now === null ? '—' : format(now)), trend = element('td'), peak = resourceMax(series?.peak ?? []);
          if (limit) current.append(element('small', '上限 ' + format(limit), 'muted'));
          if (series) trend.append(resourceSpark(series.average, peak || 1));
          return [current, element('td', series ? format(peak) : '—'), trend];
        };
        line.append(name, ...cell('cpu_cores', row.cpu_cores, row.cpu_limit, resourceCores), ...cell('memory_bytes', row.memory_bytes, row.memory_limit_bytes, storageSize), element('td', row.pids === null ? '—' : resourceCount(row.pids)));
        grid.body.append(line);
      }
      return grid.wrap;
    };
    const projects = rows.filter(row => row.kind === 'project'), others = rows.filter(row => row.kind !== 'project');
    for (const node of now.nodes) if (node.containers_read_at !== now.sampled_at) work.append(element('p', `本次没有读到${several ? '节点 ' + node.name + ' 的' : ''}容器列表，`
      + (node.containers_read_at ? `下面是 ${timeText(node.containers_read_at)} 读到的。` : '稍后自动重试。'), 'view-error'));
    if (now.nodes.some(node => node.containers_read_at)) {
      work.append(detail);
      work.append(projects.length ? list('项目工作容器', projects) : note('现在没有运行中的项目工作容器。'));
      if (others.length) work.append(list('平台服务与助手电脑', others));
      // A project that moved to another node is still known, and stopped, on the one it left.
      const stopped = [...new Set(now.nodes.flatMap(node => node.stopped_projects))].filter(name => !projects.some(row => row.name === name));
      if (stopped.length) work.append(note(`另有 ${stopped.length} 个项目的工作容器没有运行：${stopped.join('、')}。`));
      const row = rows.find(item => item.key === chosen) ?? projects[0] ?? rows[0];
      if (row) { work.append(note('点击名称，在上面的图中查看该容器。表中走势按各自的最高值缩放，只用来比较变化。')); pick(row); }
    }
    cards.push(work);

    const queues = settingsCard('消息队列积压', 'h2');
    for (const [name, title, meaning] of resourceQueues) {
      const queue = now.queues[name], charts = element('div', '', 'resource-charts'), key = 'queue/' + name;
      const heading = element('h3', title); heading.append(element('small', meaning, 'muted'));
      charts.append(resourceTrend(data, key + '/length', { title: '积压长度', value: queue ? resourceCount(queue.length) + ' 条' : '—', format: resourceCount, drawn: 'peak', line: ['告警线', queue?.alert_length] }),
        resourceTrend(data, key + '/age_ms', { title: '最久等待', value: queue ? resourceWait(queue.oldest_age_ms) : '—', format: resourceWait, top: resourceWaitTop, drawn: 'peak', line: ['告警线', queue?.alert_age_ms] }));
      queues.append(heading, charts);
    }
    queues.append(note('曲线取每段时间内的最高值。最久等待是队列里最早一条到采样时已经等了多久，退避重试中的也计算在内。'),
      table('queues', resourceQueues.flatMap(([, title]) => [title + '积压', title + '最久等待']), buckets,
        points => resourceQueues.flatMap(([name]) => [highest(`queue/${name}/length`, points, resourceCount), highest(`queue/${name}/age_ms`, points, resourceWait)])));
    cards.push(queues);

    const flows = settingsCard('消息与任务处理量', 'h2'), totals = element('div', '', 'storage-health-stats resource-stats'), charts = element('div', '', 'resource-charts');
    const sum = key => counts(key, all) ?? 0, done = sum('tasks_succeeded'), ended = done + sum('tasks_failed');
    totals.append(storageStat('运行中的任务', now.running_tasks === null ? '—' : resourceCount(now.running_tasks), '期间最高 ' + highest('tasks/running', all, resourceCount)),
      storageStat('入站消息', resourceCount(sum('webhook_received') + sum('channel_received')), `Webhook ${resourceCount(sum('webhook_received'))}，飞书 ${resourceCount(sum('channel_received'))}`),
      storageStat('已处理的 Webhook', resourceCount(sum('webhook_completed') + sum('webhook_failed')), `其中失败 ${resourceCount(sum('webhook_failed'))}`),
      storageStat('成功的任务', resourceCount(done), ended ? `失败 ${resourceCount(sum('tasks_failed'))}，成功率 ${resourcePercent(done / ended * 100)}` : '没有结束的任务'),
      storageStat('成功任务平均运行时长', done ? resourceWait(sum('tasks_succeeded_runtime_ms') / done) : '—', '不含排队和等待'));
    charts.append(...resourceFlows.map(flow => resourceBars(data, buckets, counts, flow)));
    const columns = resourceFlows.flatMap(([title, parts]) => parts.map(([key, name]) => [key, parts.length > 1 ? title + '：' + name : title]));
    flows.append(totals, charts, note('数量每 5 分钟汇总一次，最近几分钟的稍后出现。任务失败后重试，再次结束时会再计一次。'),
      table('flows', columns.map(([, title]) => title), buckets, points => columns.map(([key]) => { const value = counts(key, points); return value === null ? '—' : resourceCount(value); })));
    cards.push(flows);
    // A redraw keeps the reader's place: the focused control and how far a wide table is scrolled.
    const controls = () => [...body.querySelectorAll('button, summary, .resource-plot')], tables = () => [...body.querySelectorAll('.cost-table-scroll')];
    const focused = controls().indexOf(document.activeElement), scrolled = tables().map(node => node.scrollLeft);
    body.replaceChildren(...cards);
    if (focused >= 0) controls()[focused]?.focus({ preventScroll: true });
    for (const [index, node] of tables().entries()) if (scrolled[index]) node.scrollLeft = scrolled[index];
  };
  const timer = setInterval(() => {
    if (request !== renderVersion || !panel.isConnected) { clearInterval(timer); return; }
    // Someone reading a value keeps the chart under the pointer; the next round brings the new data.
    if (!document.hidden && ![...panel.querySelectorAll('.resource-readout')].some(node => !node.hidden)) void load();
  }, 60_000);
  void load();
  return panel;
}
