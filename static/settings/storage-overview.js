const storageKinds = [
  ['database', '管理数据库', '#3868be'], ['trajectories', '轨迹', '#008975'], ['knowledge', '知识库', '#d08524'],
  ['workspaces', '工作区', '#8857aa'], ['other', '其他文件', '#698092'],
];
function storageSize(value) {
  if (!Number.isFinite(value)) return '未知';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let n = value, i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return n.toLocaleString('zh-CN', { maximumFractionDigits: i ? 2 : 0 }) + ' ' + units[i];
}
function storageSvg(tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}
function storageDot(color) {
  const mark = storageSvg('svg', { width: 12, height: 12, 'aria-hidden': true });
  mark.append(storageSvg('circle', { cx: 6, cy: 6, r: 5, fill: color }));
  return mark;
}
function storageBar(section, parts) {
  const sum = parts.reduce((n, p) => n + (p.bytes ?? 0), 0);
  const bar = storageSvg('svg', { viewBox: '0 0 1000 16', preserveAspectRatio: 'none', class: 'storage-bar', 'aria-hidden': true });
  let x = 0;
  const legend = element('ul', '', 'storage-legend');
  for (const part of parts) {
    if (sum && part.bytes > 0) {
      const width = part.bytes / sum * 1000;
      bar.append(storageSvg('rect', { x, y: 0, width, height: 16, fill: part.color })); x += width;
    }
    const item = element('li');
    item.append(storageDot(part.color), element('span', part.name), element('strong', part.partial && !part.bytes ? '尚未测得' :
      storageSize(part.bytes) + (part.partial ? '（部分）' : '')));
    legend.append(item);
  }
  section.append(bar, legend);
}
function storageCapacity(view, host, time) {
  const section = settingsCard('整机磁盘'), machine = view.machine, disk = host?.disk;
  const title = element('p', '', 'storage-number');
  if (machine) {
    title.append(element('strong', storageSize(machine.used)), element('span', '已用，共 ' + storageSize(machine.total)));
    section.append(title);
    const parts = machine.launchpad === null ? [{ name: '已用（归属待核对）', bytes: machine.used, color: '#738398' }] : [
      { name: 'Launchpad 已核实', bytes: machine.launchpad, color: '#3868be' },
      { name: '其他已用（含未归类）', bytes: machine.other, color: '#8998ac' }];
    storageBar(section, [...parts, { name: '空闲', bytes: machine.free, color: '#dce3ec' }]);
    section.append(note('主机采样于 ' + time(machine.measured_at) + '，覆盖 ' + machine.filesystems + ' 个已挂载本地磁盘文件系统。'));
  } else {
    section.append(note('整机容量未知。尚无有效的宿主机采样。'));
    if (disk && Number.isFinite(disk.used_bytes) && disk.total_bytes > 0 && disk.used_bytes <= disk.total_bytes) {
      title.append(element('strong', storageSize(disk.total_bytes)), element('span', '控制面所在文件系统'));
      section.append(title);
      storageBar(section, [{ name: '数据盘已用', bytes: disk.used_bytes, color: '#8998ac' },
        { name: '数据盘空闲', bytes: disk.total_bytes - disk.used_bytes, color: '#dce3ec' }]);
    }
  }
  const app = settingsCard('Launchpad 用量'), subtotal = element('p', '', 'storage-number');
  subtotal.append(element('strong', storageSize(view.total)), element('span', '已测文件占用'));
  app.append(subtotal);
  storageBar(app, storageKinds.map(([key, name, color]) => ({ name, color, bytes: view.amounts[key], partial: view.missing.includes(key) })));
  app.append(note('管理数据库含 WAL 和库内知识记录。知识库统计独立知识文件，工作区统计项目工作卷。共享 blob 计入轨迹一次，Docker 镜像与构建缓存另见明细。'));
  app.append(note('目录采样 · 控制面 ' + (view.control_at ? time(view.control_at) : '未采集') + '，manager ' + (view.manager_at ? time(view.manager_at) : '未采集') + '。'));
  return [section, app];
}
function storageProjects(view) {
  const section = settingsCard('项目空间占比'), body = element('div', '', 'storage-shares');
  // Both representations consume exactly these rows, including shared data and measured zeroes.
  const rows = [...view.rows, { id: null, name: '公共或未归属', bytes: view.shared }];
  const table = costTable(['项目', '已测容量', '占比']);
  table.wrap.classList.add('storage-share-table');
  const pie = storageSvg('svg', { viewBox: '0 0 100 100', class: 'storage-pie', 'aria-hidden': true });
  let start = -Math.PI / 2;
  for (const [i, row] of rows.entries()) {
    const ratio = view.total > 0 ? row.bytes / view.total : null;
    const color = row.id === null ? '#8998ac' : storageKinds[i]?.[2] ?? 'hsl(' + Math.round(i * 137.508 % 360) + ',55%,46%)';
    const tr = element('tr'), name = element('td'), key = element('span', '', 'storage-share-name');
    key.append(storageDot(color), element('span', row.name)); name.append(key);
    const percent = ratio === null ? '—' : ratio > 0 && ratio < 0.001 ? '<0.1%' : (ratio * 100).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + '%';
    tr.append(name, element('td', storageSize(row.bytes)), element('td', percent)); table.body.append(tr);
    if (ratio === 1) pie.append(storageSvg('circle', { cx: 50, cy: 50, r: 48, fill: color }));
    else if (ratio > 0) {
      const point = angle => (50 + 48 * Math.cos(angle)) + ' ' + (50 + 48 * Math.sin(angle));
      const end = start + ratio * Math.PI * 2;
      pie.append(storageSvg('path', { d: 'M50 50 L' + point(start) + ' A48 48 0 ' + (ratio > .5 ? 1 : 0) + ' 1 ' + point(end) + ' Z', fill: color }));
      start = end;
    }
  }
  section.append(note('分母为 Launchpad 已测用量 ' + storageSize(view.total) + '。公共或未归属包含数据库、共享文件及无法归到现有项目的占用。'));
  if (view.missing.length) section.append(note('采集尚不完整，容量和占比仅覆盖已测部分。'));
  if (view.total) body.append(pie); else section.append(note('暂无已测用量，占比待统计。'));
  body.append(table.wrap); section.append(body);
  return section;
}
function storageDuration(ms) {
  if (!Number.isFinite(ms)) return '—';
  if (ms >= 1000) return (ms / 1000).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' 秒';
  return Math.round(ms).toLocaleString('zh-CN') + ' ms';
}
function storageRuntimeCard(runtime, count, time) {
  const section = settingsCard('运行阻塞与慢查询', 'h2');
  section.classList.add('storage-runtime-card');
  const stalls = runtime?.stalls ?? null;
  const slowSql = runtime?.slow_sql ?? null;
  const stallText = !stalls
    ? '未接入监控'
    : stalls.totals.stall_count > 0
      ? `${count(stalls.totals.stall_count)} 次，累计 ${stalls.totals.blocked_seconds.toLocaleString('zh-CN', { maximumFractionDigits: 1 })} 秒（最大 ${storageDuration(stalls.totals.max_ms)}，P95 ${storageDuration(stalls.totals.p95_ms)}；慢请求 ${count(stalls.totals.slow_request_count)} 次）`
      : `0 次（累计 0 秒；慢请求 ${count(stalls.totals.slow_request_count)} 次）`;
  const laneText = lane => !lane
    ? '未知'
    : lane.count > 0
      ? `${count(lane.count)} 次，累计 ${storageDuration(lane.total_ms)}（最大 ${storageDuration(lane.max_ms)}，P95 ${storageDuration(lane.p95_ms)}）`
      : '0 次';
  const backlog = runtime?.dispatch_backlog ?? null;
  const backlogRows = [];
  if (backlog) {
    const snap = backlog.snapshot;
    const ageMin = snap ? (snap.oldest_pending_age_ms / 60_000).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) : null;
    const backlogText = !snap
      ? '尚未采样'
      : backlog.alerting
        ? `告警中：待处理 ${count(snap.pending_count)} 条（常规 ${count(snap.pending_core)}，subscription.check ${count(snap.pending_subscription_check)}），最老滞留 ${ageMin} 分钟`
        : `正常：待处理 ${count(snap.pending_count)} 条，处理中 ${count(snap.dispatching_count)} 条` + (snap.pending_count > 0 ? `（最老滞留 ${ageMin} 分钟）` : '');
    backlogRows.push(['分派队列状态', backlogText]);
  }
  section.append(facts([
    ['24h 事件循环阻塞', stallText],
    ['24h PostgreSQL 慢查询', laneText(slowSql?.totals)],
    ...backlogRows,
  ]));

  const stallHours = new Map((stalls?.hours ?? []).map(item => [item.hour, item]));
  const sqlHours = new Map((slowSql?.hours ?? []).map(item => [item.hour, item]));
  const mergedHours = [...new Set([...stallHours.keys(), ...sqlHours.keys()])].sort((a, b) => b.localeCompare(a)).slice(0, 24);
  if (mergedHours.length) {
    const hourlySection = element('div', '', 'storage-runtime-section');
    hourlySection.append(element('h3', '按小时汇总（最近 24 小时）'));
    const hourlyTable = costTable(['时段', '阻塞次数', '累计阻塞', '最大 / P95', '慢请求', 'PostgreSQL 慢查询']);
    hourlyTable.wrap.classList.add('storage-runtime-table');
    for (const hour of mergedHours) {
      const s = stallHours.get(hour);
      const q = sqlHours.get(hour);
      const tr = document.createElement('tr');
      for (const cell of [
        time(hour),
        s ? `${count(s.stall_count)} 次` : (stalls ? '0 次' : '—'),
        s ? `${s.blocked_seconds.toLocaleString('zh-CN', { maximumFractionDigits: 1 })} 秒` : (stalls ? '0 秒' : '—'),
        s && s.stall_count > 0 ? `${storageDuration(s.max_ms)} / ${storageDuration(s.p95_ms)}` : '—',
        s ? `${count(s.slow_request_count)} 次` : (stalls ? '0 次' : '—'),
        q?.count > 0 ? `${count(q.count)} 次 · ${storageDuration(q.total_ms)}` : '0 次',
      ]) tr.append(element('td', cell));
      hourlyTable.body.append(tr);
    }
    hourlySection.append(hourlyTable.wrap);
    section.append(hourlySection);
  } else {
    section.append(note('最近 24 小时内未记录事件循环阻塞或慢 SQL。'));
  }

  const topStatements = Array.isArray(slowSql?.top_statements) ? slowSql.top_statements : [];
  if (topStatements.length) {
    const sqlSection = element('div', '', 'storage-runtime-section');
    sqlSection.append(element('h3', '慢 SQL 语句 Top 10（按累计耗时）'));
    const sqlTable = costTable(['操作', '次数', '累计耗时', '最大 / P95', 'SQL 指纹']);
    sqlTable.wrap.classList.add('storage-sql-table');
    for (const item of topStatements) {
      const tr = document.createElement('tr');
      const fpTd = document.createElement('td');
      fpTd.append(element('code', item.fingerprint || '(unknown)', 'storage-sql-fingerprint'));
      tr.append(
        element('td', item.command || '—'),
        element('td', `${count(item.count)} 次`),
        element('td', storageDuration(item.total_ms)),
        element('td', `${storageDuration(item.max_ms)} / ${storageDuration(item.p95_ms)}`),
        fpTd,
      );
      sqlTable.body.append(tr);
    }
    sqlSection.append(sqlTable.wrap);
    section.append(sqlSection);
  }

  const windowHours = slowSql?.window_hours ?? stalls?.window_hours ?? 24;
  const stallThreshold = stalls?.stall_threshold_ms ?? 2000;
  const sqlThreshold = slowSql?.threshold_ms ?? 100;
  section.append(note(`按整点滚动保留最近 ${count(windowHours)} 小时（阻塞阈值 ≥ ${storageDuration(stallThreshold)}，慢 SQL 阈值 ≥ ${storageDuration(sqlThreshold)}）。慢查询只记录耗时与脱敏后的 SQL 指纹。`));
  return section;
}
