const storageKinds = [
  ['database', '管理数据库', '#3868be'],
  ['trajectories', '轨迹', '#008975'],
  ['knowledge', '知识库', '#d08524'],
  ['workspaces', '工作区', '#8857aa'],
  ['other', '其他文件', '#64748b'],
];
const storageHeapSpaceColors = ['#245de0', '#0f766e', '#6d28d9', '#d08524', '#0369a1', '#64748b'];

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
  const bar = storageSvg('svg', { viewBox: '0 0 1000 12', preserveAspectRatio: 'none', class: 'storage-bar', 'aria-hidden': true });
  let x = 0;
  const legend = element('ul', '', 'storage-legend');
  for (const part of parts) {
    if (sum && part.bytes > 0) {
      const width = part.bytes / sum * 1000;
      bar.append(storageSvg('rect', { x, y: 0, width, height: 12, fill: part.color }));
      x += width;
    }
    const item = element('li');
    item.append(storageDot(part.color), element('span', part.name), element('strong', part.partial && !part.bytes ? '尚未测得' :
      storageSize(part.bytes) + (part.partial ? '（部分）' : '')));
    legend.append(item);
  }
  section.append(bar, legend);
}

// Reusable crisp SVG donut ring chart with HTML centered metric readout and optional threshold marker / slice hover.
function storageDonut(parts, { centerValue = '', centerLabel = '', size = 128, thickness = 14, compact = false, thresholdRatio = null, onHover = null } = {}) {
  const wrap = element('div', '', compact ? 'storage-donut storage-donut-compact' : 'storage-donut');
  wrap.style.width = size + 'px';
  wrap.style.height = size + 'px';
  const vb = 120, cx = 60, cy = 60, strokeW = compact ? 15 : thickness, r = 50;
  const circ = 2 * Math.PI * r;
  const svg = storageSvg('svg', { viewBox: `0 0 ${vb} ${vb}`, class: 'storage-donut-svg', 'aria-hidden': true });
  svg.append(storageSvg('circle', { cx, cy, r, fill: 'none', stroke: '#dce3ec', 'stroke-width': strokeW }));

  const valid = parts.filter(p => Number.isFinite(p.value) && p.value > 0);
  const sum = valid.reduce((acc, p) => acc + p.value, 0);
  let offset = 0;
  const slices = [];
  if (sum > 0) {
    for (const [idx, part] of parts.entries()) {
      if (!Number.isFinite(part.value) || part.value <= 0) continue;
      const len = (part.value / sum) * circ;
      const arc = storageSvg('circle', {
        cx, cy, r, fill: 'none', stroke: part.color, 'stroke-width': strokeW,
        'stroke-dasharray': `${len.toFixed(2)} ${circ.toFixed(2)}`,
        'stroke-dashoffset': (-offset).toFixed(2),
        transform: `rotate(-90 ${cx} ${cy})`,
        class: onHover ? 'storage-donut-slice is-interactive' : 'storage-donut-slice',
      });
      if (onHover) {
        arc.addEventListener('pointerenter', () => onHover(idx));
        arc.addEventListener('pointerleave', () => onHover(null));
      }
      offset += len;
      slices.push([idx, arc]);
      svg.append(arc);
    }
  }
  if (Number.isFinite(thresholdRatio) && thresholdRatio > 0 && thresholdRatio < 1) {
    const angle = (-Math.PI / 2) + thresholdRatio * Math.PI * 2;
    const x1 = cx + (r - strokeW / 2 - 2) * Math.cos(angle);
    const y1 = cy + (r - strokeW / 2 - 2) * Math.sin(angle);
    const x2 = cx + (r + strokeW / 2 + 2) * Math.cos(angle);
    const y2 = cy + (r + strokeW / 2 + 2) * Math.sin(angle);
    svg.append(storageSvg('line', {
      x1: x1.toFixed(1), y1: y1.toFixed(1), x2: x2.toFixed(1), y2: y2.toFixed(1),
      stroke: '#ad3039', 'stroke-width': 2.5, 'stroke-linecap': 'round',
    }));
  }

  const center = element('div', '', 'storage-donut-center');
  const valNode = element('strong', centerValue);
  center.append(valNode);
  const labelNode = centerLabel ? element('span', centerLabel) : null;
  if (labelNode) center.append(labelNode);
  wrap.append(svg, center);
  wrap.setCenter = (val, sub) => {
    valNode.textContent = val;
    if (labelNode) labelNode.textContent = sub ?? '';
  };
  wrap.highlight = activeIdx => {
    for (const [idx, arc] of slices) {
      arc.setAttribute('stroke-width', String(activeIdx === idx ? strokeW + 3 : strokeW));
      arc.setAttribute('opacity', activeIdx === null || activeIdx === idx ? '1' : '0.45');
    }
  };
  return wrap;
}

// Crisp inline horizontal proportion bar used inside ranked tables (projects, diagnostics, SQL Top 10).
function storageInlineBar(ratio, color = '#245de0') {
  const pct = Math.max(0, Math.min(100, (Number.isFinite(ratio) ? ratio : 0) * 100));
  const track = element('div', '', 'ops-inline-bar');
  const fill = element('div', '', 'ops-inline-bar-fill');
  fill.style.width = (pct > 0 ? Math.max(2, pct) : 0).toFixed(1) + '%';
  fill.style.backgroundColor = color;
  track.append(fill);
  return track;
}

function storageCapacity(view, host, time) {
  const grid = element('div', '', 'storage-overview-grid');

  // 1. Host Disk Card (Donut Ring + Breakdown)
  const section = settingsCard('整机磁盘'), machine = view.machine, disk = host?.disk;
  if (machine) {
    const usedRatio = machine.total > 0 ? machine.used / machine.total : 0;
    const usedPct = (usedRatio * 100).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + '%';
    const parts = machine.launchpad === null
      ? [{ name: '已用（归属待核对）', bytes: machine.used, color: '#64748b' }]
      : [
        { name: 'Launchpad 已核实', bytes: machine.launchpad, color: '#245de0' },
        { name: '其他已用（含未归类）', bytes: machine.other, color: '#8998ac' },
      ];
    const allParts = [...parts, { name: '空闲', bytes: machine.free, color: '#dce3ec' }];
    const donut = storageDonut(
      allParts.map(p => ({ value: p.bytes, color: p.color })),
      { centerValue: usedPct, centerLabel: '已用', size: 124, thickness: 14 },
    );
    const body = element('div', '', 'storage-donut-layout');
    const copy = element('div', '', 'storage-donut-copy');
    const title = element('p', '', 'storage-number');
    title.append(element('strong', storageSize(machine.used)), element('span', '已用，共 ' + storageSize(machine.total)));
    copy.append(title);
    storageBar(copy, allParts);
    body.append(donut, copy);
    section.append(body, note('主机采样于 ' + time(machine.measured_at) + '，覆盖 ' + machine.filesystems + ' 个已挂载本地磁盘文件系统。'));
  } else {
    section.append(note('整机容量未知。尚无有效的宿主机采样。'));
    if (disk && Number.isFinite(disk.used_bytes) && disk.total_bytes > 0 && disk.used_bytes <= disk.total_bytes) {
      const usedRatio = disk.used_bytes / disk.total_bytes;
      const freeBytes = disk.total_bytes - disk.used_bytes;
      const donut = storageDonut(
        [{ value: disk.used_bytes, color: '#8998ac' }, { value: freeBytes, color: '#dce3ec' }],
        { centerValue: Math.round(usedRatio * 100) + '%', centerLabel: '数据盘', size: 112, thickness: 13 },
      );
      const body = element('div', '', 'storage-donut-layout');
      const copy = element('div', '', 'storage-donut-copy');
      const title = element('p', '', 'storage-number');
      title.append(element('strong', storageSize(disk.total_bytes)), element('span', '控制面所在文件系统'));
      copy.append(title);
      storageBar(copy, [
        { name: '数据盘已用', bytes: disk.used_bytes, color: '#8998ac' },
        { name: '数据盘空闲', bytes: freeBytes, color: '#dce3ec' },
      ]);
      body.append(donut, copy);
      section.append(body);
    }
  }

  // 2. Launchpad Usage Card (Donut Ring + Horizontal Category Bars)
  const app = settingsCard('Launchpad 用量');
  const appParts = storageKinds.map(([key, name, color]) => ({
    name, color, bytes: view.amounts[key], partial: view.missing.includes(key),
  }));
  const appBody = element('div', '', 'storage-donut-layout');
  const appDonut = storageDonut(
    appParts.map(p => ({ value: p.bytes || 0, color: p.color })),
    { centerValue: storageSize(view.total), centerLabel: '已测占用', size: 124, thickness: 14 },
  );
  const appCopy = element('div', '', 'storage-donut-copy');
  const subtotal = element('p', '', 'storage-number');
  subtotal.append(element('strong', storageSize(view.total)), element('span', '已测文件占用'));
  const catList = element('ul', '', 'storage-legend storage-category-bars');
  for (const part of appParts) {
    const ratio = view.total > 0 && part.bytes > 0 ? part.bytes / view.total : 0;
    const item = element('li', '', 'storage-category-row');
    const rowHead = element('div', '', 'storage-category-head');
    const labelWrap = element('span', '', 'storage-category-label');
    labelWrap.append(storageDot(part.color), element('span', part.name));
    const valText = part.partial && !part.bytes ? '尚未测得' : storageSize(part.bytes) + (part.partial ? '（部分）' : '');
    rowHead.append(labelWrap, element('strong', valText));
    item.append(rowHead, storageInlineBar(ratio, part.color));
    catList.append(item);
  }
  appCopy.append(subtotal, catList);
  appBody.append(appDonut, appCopy);
  app.append(
    appBody,
    note('管理数据库含 WAL 和库内知识记录。知识库统计独立知识文件，工作区统计项目工作卷。共享 blob 计入轨迹一次，Docker 镜像与构建缓存另见明细。'),
    note('目录采样 · 控制面 ' + (view.control_at ? time(view.control_at) : '未采集') + '，manager ' + (view.manager_at ? time(view.manager_at) : '未采集') + '。'),
  );

  grid.append(section, app);
  return [grid];
}

function storageProjects(view) {
  const section = settingsCard('项目空间占比'), body = element('div', '', 'storage-shares');
  // Both representations consume exactly these rows, including shared data and measured zeroes.
  const rows = [...view.rows, { id: null, name: '公共或未归属', bytes: view.shared }];
  const table = costTable(['项目', '占比图示', '已测容量', '占比']);
  table.wrap.classList.add('storage-share-table', 'storage-bar-table');

  const items = rows.map((row, i) => {
    const ratio = view.total > 0 ? row.bytes / view.total : null;
    const color = row.id === null ? '#8998ac' : storageKinds[i]?.[2] ?? 'hsl(' + Math.round(i * 137.508 % 360) + ',55%,46%)';
    const percent = ratio === null ? '—' : ratio > 0 && ratio < 0.001 ? '<0.1%' : (ratio * 100).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + '%';
    return { row, ratio, color, percent };
  });

  const trList = [];
  let donut = null;
  const setHover = activeIdx => {
    if (donut) {
      donut.highlight(activeIdx);
      if (activeIdx === null) {
        donut.setCenter(storageSize(view.total), '总已测');
      } else {
        const picked = items[activeIdx];
        donut.setCenter(picked.percent, picked.row.name);
      }
    }
    for (const [idx, tr] of trList.entries()) tr.classList.toggle('is-active', activeIdx === idx);
  };

  if (view.total) {
    donut = storageDonut(
      items.map(it => ({ value: it.row.bytes, color: it.color })),
      { centerValue: storageSize(view.total), centerLabel: '总已测', size: 156, thickness: 18, onHover: setHover },
    );
    donut.classList.add('storage-pie');
    body.append(donut);
  } else {
    section.append(note('暂无已测用量，占比待统计。'));
  }

  for (const [i, it] of items.entries()) {
    const tr = element('tr');
    tr.addEventListener('pointerenter', () => setHover(i));
    tr.addEventListener('pointerleave', () => setHover(null));
    const name = element('td'), key = element('span', '', 'storage-share-name');
    key.append(storageDot(it.color), element('span', it.row.name));
    name.append(key);
    const barTd = element('td', '', 'storage-bar-cell');
    barTd.append(storageInlineBar(it.ratio ?? 0, it.color));
    tr.append(name, barTd, element('td', storageSize(it.row.bytes)), element('td', it.percent));
    trList.push(tr);
    table.body.append(tr);
  }

  section.append(note('分母为 Launchpad 已测用量 ' + storageSize(view.total) + '。公共或未归属包含数据库、共享文件及无法归到现有项目的占用。'));
  if (view.missing.length) section.append(note('采集尚不完整，容量和占比仅覆盖已测部分。'));
  body.append(table.wrap);
  section.append(body);
  return section;
}

// Compact visual storage distribution for project administrators (scoped to their accessible projects).
function storageProjectAdminSummary(projects, size) {
  const measured = projects.map(project => {
    const traj = (project.files?.bytes ?? 0) + (project.blobs?.bytes ?? 0) + (project.open?.bytes ?? 0);
    const comp = project.computer && !project.computer.error ? (project.computer.total_bytes ?? 0) : 0;
    const tools = project.project_tools?.disk_bytes ?? project.project_tools?.logical_bytes ?? 0;
    return { name: project.name || project.repository_id || '未命名项目', traj, comp, tools, total: traj + comp + tools };
  }).filter(item => item.total > 0).sort((a, b) => b.total - a.total);
  if (!measured.length) return null;
  const maxTotal = Math.max(1, measured[0].total);
  const wrap = element('div', '', 'storage-project-bars');
  const legend = element('ul', '', 'storage-legend');
  for (const [label, color] of [['轨迹与文件块', '#008975'], ['项目电脑工作卷', '#8857aa'], ['项目工具卷', '#245de0']]) {
    const li = element('li');
    li.append(storageDot(color), element('span', label));
    legend.append(li);
  }
  wrap.append(legend);
  for (const item of measured.slice(0, 8)) {
    const row = element('div', '', 'storage-category-row');
    const head = element('div', '', 'storage-category-head');
    head.append(element('span', item.name), element('strong', size(item.total)));
    const bar = storageSvg('svg', { viewBox: '0 0 1000 10', preserveAspectRatio: 'none', class: 'resource-pipeline-bar', 'aria-hidden': true });
    let x = 0;
    for (const [bytes, color] of [[item.traj, '#008975'], [item.comp, '#8857aa'], [item.tools, '#245de0']]) {
      if (bytes <= 0) continue;
      const w = (bytes / maxTotal) * 1000;
      bar.append(storageSvg('rect', { x, y: 0, width: w, height: 10, fill: color }));
      x += w;
    }
    row.append(head, bar);
    wrap.append(row);
  }
  return wrap;
}

function storageDuration(ms) {
  if (!Number.isFinite(ms)) return '—';
  if (ms >= 1000) return (ms / 1000).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' 秒';
  return Math.round(ms).toLocaleString('zh-CN') + ' ms';
}
function storagePercent(ratio) {
  if (!Number.isFinite(ratio)) return '—';
  return (ratio * 100).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + '%';
}
function storageStatusBadge(alerting, sampled = true) {
  if (!sampled) return element('span', '尚未采样', 'status');
  return element('span', alerting ? '告警中' : '正常', alerting ? 'status status-danger' : 'status status-success');
}

function storageRuntimeAlertsCard(runtime, count, time, activeTab = 'health') {
  const active = Array.isArray(runtime?.alerts?.active) ? runtime.alerts.active : [];
  if (active.length) {
    const card = settingsCard(`运行时健康告警（${count(active.length)} 项活跃）`, 'h2');
    card.setAttribute('role', 'alert');
    card.dataset.testid = 'runtime-health-alerts';
    card.classList.add('storage-health-alerts-card');
    const list = element('ul', '', 'storage-health-alert-list');
    for (const item of active) {
      const li = element('li', '', 'storage-health-alert-item');
      const head = element('div', '', 'storage-health-alert-head');
      head.append(
        element('span', '告警中', 'status status-danger'),
        element('strong', item.title || item.alert_key || '运行时告警'),
      );
      if (item.alert_count > 1) head.append(element('span', `已记录 ${count(item.alert_count)} 次`, 'muted'));
      const targetTab = item.category === 'queue' ? 'queues' : 'health';
      if (activeTab !== targetTab) {
        const jump = element('a', targetTab === 'queues' ? '查看队列与吞吐 →' : '查看运行健康 →', 'ops-kpi-link');
        jump.href = '#/settings/storage?tab=' + targetTab;
        head.append(jump);
      }
      li.append(head);
      const detailParts = [];
      if (item.summary) detailParts.push(item.summary);
      if (item.started_at) detailParts.push(`告警自 ${time(item.started_at)} 持续至今`);
      if (detailParts.length) li.append(element('p', detailParts.join('。') + '。', 'view-error'));
      list.append(li);
    }
    card.append(list);
    return card;
  }
  // Backward-compatible fallback when a minimal payload provides only runtime.dispatch_backlog without runtime.alerts.
  if (runtime?.dispatch_backlog?.alerting) {
    const backlog = runtime.dispatch_backlog, snap = backlog.snapshot;
    const alert = settingsCard('分派队列积压告警', 'h2');
    alert.setAttribute('role', 'alert');
    alert.classList.add('storage-health-alerts-card');
    const ageMin = ((snap?.oldest_pending_age_ms ?? 0) / 60_000).toLocaleString('zh-CN', { maximumFractionDigits: 1 });
    const repos = Array.isArray(snap?.top_repositories) && snap.top_repositories.length
      ? `；积压最多的仓库：${snap.top_repositories.map(r => `${r.repository_name || r.repository_id}（${count(r.pending_count)} 条）`).join('、')}`
      : '';
    alert.append(element('p', `当前待处理分派事件 ${count(snap?.pending_count ?? 0)} 条（已到期 ${count(snap?.due_pending_count ?? 0)} 条），最老事件已滞留 ${ageMin} 分钟${repos}。`
      + (backlog.started_at ? `告警自 ${time(backlog.started_at)} 持续至今。` : ''), 'view-error'));
    if (activeTab !== 'queues') {
      const jump = element('a', '前往队列与吞吐排查 →', 'button-link quiet');
      jump.href = '#/settings/storage?tab=queues';
      alert.append(jump);
    }
    return alert;
  }
  return null;
}

function storageDiskAlertsCard(alerts, size, activeTab = 'storage') {
  if (!alerts?.length) return null;
  const alert = settingsCard('磁盘空间告警', 'h2');
  alert.setAttribute('role', 'alert');
  alert.classList.add('storage-health-alerts-card');
  for (const item of alerts) {
    alert.append(element('p', `${item.where === 'manager' ? 'manager' : '控制面'}所在磁盘只剩 ${size(item.free_bytes)}（共 ${size(item.total_bytes)}），低于保留空间 ${size(item.reserve_bytes)}：后台迁移已暂停；剩余空间再少时任务会停在「等待环境」（disk_full），有空间后自动继续。请清理磁盘。`
      + (item.stale ? '（上次已知状态，可能已过期：本次 manager 读取失败。）' : ''), 'view-error'));
  }
  if (activeTab !== 'storage') {
    const jump = element('a', '前往存储与清理 →', 'button-link quiet');
    jump.href = '#/settings/storage?tab=storage';
    alert.append(jump);
  }
  return alert;
}

// The signed-in super administrator's own switch for platform alert pushes (#506). It changes no alert shown on this page.
function storageAlertPushCard(settings) {
  const section = settingsCard('平台告警推送', 'h2');
  section.dataset.testid = 'platform-alert-push';
  if (!settings) {
    section.append(element('p', '读取本人的接收设置失败，请刷新页面重试。', 'view-error'));
    return section;
  }
  const hours = (settings.interval_ms / 3_600_000).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  const toggle = document.createElement('input'), label = element('label', '', 'check');
  toggle.type = 'checkbox'; toggle.checked = settings.receive;
  label.append(toggle, ' 接收平台告警');
  const reach = element('div'), status = note('');
  status.setAttribute('role', 'status');
  const renderReach = state => {
    if (state.reachable) { reach.replaceChildren(note(state.receive ? '推送会发到你与平台飞书应用的私聊。' : '你不会收到平台告警和恢复通知，已排队但未发出的也不会再发给你。')); return; }
    const link = element('a', '去绑定飞书', 'button-link quiet'), row = element('p'); link.href = '#/identity/feishu'; row.append(link);
    reach.replaceChildren(element('p', '你还没有可用的平台飞书私聊，现在收不到推送。请先绑定全平台共用的飞书应用，并给机器人发一条私聊消息。', 'view-error'), row);
  };
  renderReach(settings);
  toggle.addEventListener('change', async () => {
    const receive = toggle.checked;
    toggle.disabled = true; announceSave(status, '', false);
    try {
      const saved = await api('/api/channels/platform-alerts', 'PUT', { receive });
      toggle.checked = saved.receive; renderReach(saved);
      announceSave(status, saved.receive ? '已开启接收。' : '已关闭接收。', false);
    } catch (err) { toggle.checked = !receive; announceSave(status, readErrorText(err), true); }
    finally { toggle.disabled = false; }
  });
  section.append(note(`运行时健康告警和分派队列积压告警通过飞书私聊推送，同一类告警每 ${hours} 小时最多推送一次。这个开关只影响你自己，不影响本页显示的告警状态。`), label, reach, status);
  return section;
}

function storageHourBucketMs(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? Math.floor(ms / 3_600_000) * 3_600_000 : null;
}

// Expand sparse hourly records onto a continuous time axis (ending at the latest recorded hour, up to windowHours)
// so widely separated incidents render at their true chronological distance instead of adjacent bars.
function storageFillHourlySlots(items, windowHours = 24) {
  const ordered = [...items].sort((a, b) => String(a.hour).localeCompare(String(b.hour)));
  if (!ordered.length) return [];
  const parsed = ordered.map(item => [storageHourBucketMs(item.hour), item]);
  if (parsed.some(([ms]) => ms === null)) {
    return ordered.map(item => ({ hour: item.hour, item }));
  }
  const byMs = new Map();
  for (const [ms, item] of parsed) byMs.set(ms, item);
  const latestMs = parsed[parsed.length - 1][0];
  const count = Math.max(1, Math.min(24, Number(windowHours) || 24));
  const startMs = latestMs - (count - 1) * 3_600_000;
  const slots = [];
  for (let i = 0; i < count; i++) {
    const ms = startMs + i * 3_600_000;
    const item = byMs.get(ms) || null;
    slots.push({ hour: item ? item.hour : new Date(ms).toISOString(), item });
  }
  return slots;
}

// Interactive hourly SVG bar chart for 24h V8 heap ratio peaks (with continuous 24h axis, gaps for missing hours, threshold line and pointer/keyboard readout).
function storageMemoryTrendChart(hours, thresholdRatio, timeFn = v => String(v), countFn = v => String(v)) {
  const slots = storageFillHourlySlots(hours, 24);
  if (!slots.length) return null;
  const sampledCount = slots.filter(slot => slot.item).length;
  const threshold = Number.isFinite(thresholdRatio) && thresholdRatio > 0 && thresholdRatio < 1 ? thresholdRatio : 0.75;
  const figure = element('figure', '', 'resource-chart storage-hourly-chart');
  const caption = element('figcaption', '', 'resource-chart-head');
  const peakRatio = Math.max(0, ...slots.map(slot => Number(slot.item?.heap_used_ratio_peak) || 0));
  const headMain = element('div', '', 'resource-chart-title-row');
  headMain.append(element('span', '24 小时 V8 堆占比峰值趋势', 'resource-title'), element('strong', storagePercent(peakRatio), 'resource-value'));
  const headSub = element('div', '', 'resource-chart-meta-row');
  headSub.append(
    element('small', `最近 ${slots.length} 小时 · 有采样 ${sampledCount} 小时`, 'muted'),
    element('small', `虚线为告警阈值 ${storagePercent(threshold)}`, 'resource-limit-badge'),
  );
  caption.append(headMain, headSub);
  figure.append(caption);

  const plot = element('div', '', 'resource-plot');
  const scale = element('div', '', 'resource-scale');
  for (const label of ['100%', '50%', '0%']) scale.append(element('span', label));
  const area = element('div', '', 'resource-area');
  const svg = storageSvg('svg', {
    viewBox: '0 0 1000 100',
    preserveAspectRatio: 'none',
    class: 'storage-memory-trend-svg resource-bars-svg',
    role: 'img',
    'aria-label': `最近 ${slots.length} 小时 V8 堆内存占比峰值趋势（有采样 ${sampledCount} 小时）`,
  });

  const slotW = 1000 / Math.max(slots.length, 1);
  const barW = Math.max(6, Math.min(36, slotW * 0.68));
  const inset = (slotW - barW) / 2;
  for (const [i, slot] of slots.entries()) {
    if (!slot.item) continue;
    const ratio = Math.max(0, Math.min(1, Number(slot.item.heap_used_ratio_peak) || 0));
    const h = Math.max(2, ratio * 100);
    const x = i * slotW + inset;
    const fill = ratio >= threshold ? '#ad3039' : ratio >= 0.6 ? '#d08524' : '#245de0';
    svg.append(storageSvg('rect', { x: x.toFixed(1), y: (100 - h).toFixed(2), width: barW.toFixed(1), height: h.toFixed(2), rx: 2, fill }));
  }
  area.append(svg);

  const limitLine = element('div', '', 'resource-limit');
  limitLine.style.bottom = (threshold * 100).toFixed(1) + '%';
  area.append(limitLine);

  const times = element('div', '', 'resource-times');
  const labelSteps = slots.length <= 4 ? slots.map((_, idx) => idx) : [0, Math.floor((slots.length - 1) / 2), slots.length - 1];
  for (const idx of [...new Set(labelSteps)]) {
    const share = (idx + 0.5) / slots.length;
    const text = timeFn(slots[idx].hour);
    const shortLabel = text.length >= 16 ? text.slice(11, 16) : text;
    const tick = element('span', shortLabel);
    tick.style.left = Math.max(6, Math.min(94, share * 100)) + '%';
    times.append(tick);
  }

  const cursor = element('div', '', 'resource-cursor'), readout = element('div', '', 'resource-readout');
  cursor.hidden = readout.hidden = true;
  readout.setAttribute('aria-live', 'polite');
  let shown = null;
  const show = idx => {
    if (idx === shown) return;
    shown = idx;
    cursor.hidden = readout.hidden = idx === null;
    if (idx === null) return;
    const slot = slots[idx], item = slot.item, share = (idx + 0.5) / slots.length;
    cursor.style.left = share * 100 + '%';
    readout.style.left = share < 0.5 ? share * 100 + '%' : 'auto';
    readout.style.right = share < 0.5 ? 'auto' : (1 - share) * 100 + '%';
    readout.replaceChildren(element('p', timeFn(slot.hour), 'resource-readout-time'));
    if (!item) {
      readout.append(element('p', '该时段无采样', 'resource-reading muted'));
      return;
    }
    const rows = [
      ['V8 堆峰值', `${storageSize(item.heap_used_peak_bytes)} (${storagePercent(item.heap_used_ratio_peak)})`, '#245de0'],
      ['RSS 峰值', storageSize(item.rss_peak_bytes), '#0f766e'],
    ];
    if (item.rss_anon_peak_bytes != null) rows.push(['匿名 RSS 峰值', storageSize(item.rss_anon_peak_bytes), '#6d28d9']);
    rows.push(['采样次数', `${countFn(item.samples)} 次`, null]);
    for (const [name, val, color] of rows) {
      const p = element('p', '', 'resource-reading');
      if (color) p.append(storageDot(color));
      p.append(element('span', name), element('strong', val));
      readout.append(p);
    }
  };
  const follow = event => {
    const box = area.getBoundingClientRect();
    show(Math.max(0, Math.min(slots.length - 1, Math.floor((event.clientX - box.left) / box.width * slots.length))));
  };
  area.addEventListener('pointermove', follow);
  area.addEventListener('pointerdown', follow);
  area.addEventListener('pointerleave', () => show(null));
  plot.tabIndex = 0;
  plot.setAttribute('role', 'group');
  plot.setAttribute('aria-label', `24 小时 V8 堆占比峰值趋势，最高 ${storagePercent(peakRatio)}。左右方向键查看各小时`);
  plot.addEventListener('focus', () => { if (plot.matches(':focus-visible')) show(slots.length - 1); });
  plot.addEventListener('blur', () => show(null));
  plot.addEventListener('keydown', event => {
    const last = slots.length - 1, at = shown ?? last;
    const next = { ArrowLeft: Math.max(0, at - 1), ArrowRight: Math.min(last, at + 1), Home: 0, End: last }[event.key];
    if (next !== undefined) { event.preventDefault(); show(next); } else if (event.key === 'Escape') show(null);
  });
  area.append(cursor, readout);
  plot.append(scale, area, times);
  figure.append(plot);
  return figure;
}

// Generic interactive hourly bar chart for 24h stalls and slow SQL distributions on a continuous 24h axis.
function storageHourlyMetricChart({ title, headline, hint, items, valueOf, format, color, readRows, timeFn }) {
  const slots = storageFillHourlySlots(items, 24);
  const maxVal = Math.max(0, ...slots.map(slot => (slot.item ? valueOf(slot.item) : 0)));
  const top = maxVal > 0 ? (typeof resourceTop === 'function' ? resourceTop(maxVal) : maxVal) : 1;

  const figure = element('figure', '', 'resource-chart resource-chart-compact');
  const caption = element('figcaption', '', 'resource-chart-head');
  const headMain = element('div', '', 'resource-chart-title-row');
  headMain.append(element('span', title, 'resource-title'), element('strong', headline, 'resource-value'));
  const headSub = element('div', '', 'resource-chart-meta-row');
  headSub.append(element('small', hint, 'muted'));
  caption.append(headMain, headSub);
  figure.append(caption);

  const plot = element('div', '', 'resource-plot');
  const scale = element('div', '', 'resource-scale');
  for (const share of [1, 0.5, 0]) scale.append(element('span', format(top * share)));
  const area = element('div', '', 'resource-area resource-area-compact');
  const svg = storageSvg('svg', { viewBox: '0 0 1000 100', preserveAspectRatio: 'none', class: 'resource-bars-svg', 'aria-hidden': true });
  const slotW = 1000 / Math.max(slots.length, 1);
  const barW = Math.max(6, Math.min(34, slotW * 0.68));
  const inset = (slotW - barW) / 2;
  for (const [i, slot] of slots.entries()) {
    const val = slot.item ? valueOf(slot.item) : 0;
    if (val <= 0) continue;
    const h = Math.max(3, Math.min(100, (val / top) * 100));
    svg.append(storageSvg('rect', { x: (i * slotW + inset).toFixed(1), y: (100 - h).toFixed(2), width: barW.toFixed(1), height: h.toFixed(2), rx: 2, fill: color }));
  }
  area.append(svg);

  const times = element('div', '', 'resource-times');
  const labelSteps = slots.length <= 4 ? slots.map((_, idx) => idx) : [0, Math.floor((slots.length - 1) / 2), slots.length - 1];
  for (const idx of [...new Set(labelSteps)]) {
    const share = (idx + 0.5) / slots.length;
    const t = timeFn(slots[idx].hour);
    const tick = element('span', t.length >= 16 ? t.slice(11, 16) : t);
    tick.style.left = Math.max(6, Math.min(94, share * 100)) + '%';
    times.append(tick);
  }

  const cursor = element('div', '', 'resource-cursor'), readout = element('div', '', 'resource-readout');
  cursor.hidden = readout.hidden = true;
  readout.setAttribute('aria-live', 'polite');
  let shown = null;
  const show = idx => {
    if (idx === shown) return;
    shown = idx;
    cursor.hidden = readout.hidden = idx === null;
    if (idx === null) return;
    const slot = slots[idx], share = (idx + 0.5) / slots.length;
    cursor.style.left = share * 100 + '%';
    readout.style.left = share < 0.5 ? share * 100 + '%' : 'auto';
    readout.style.right = share < 0.5 ? 'auto' : (1 - share) * 100 + '%';
    readout.replaceChildren(element('p', timeFn(slot.hour), 'resource-readout-time'));
    for (const [name, val, dotCol] of readRows(slot.item)) {
      const p = element('p', '', 'resource-reading');
      if (dotCol) p.append(storageDot(dotCol));
      p.append(element('span', name), element('strong', val));
      readout.append(p);
    }
  };
  const follow = event => {
    const box = area.getBoundingClientRect();
    show(Math.max(0, Math.min(slots.length - 1, Math.floor((event.clientX - box.left) / box.width * slots.length))));
  };
  area.addEventListener('pointermove', follow);
  area.addEventListener('pointerdown', follow);
  area.addEventListener('pointerleave', () => show(null));
  plot.tabIndex = 0;
  plot.setAttribute('role', 'group');
  plot.setAttribute('aria-label', `${title}：${headline}。左右方向键查看各小时`);
  plot.addEventListener('focus', () => { if (plot.matches(':focus-visible')) show(slots.length - 1); });
  plot.addEventListener('blur', () => show(null));
  plot.addEventListener('keydown', event => {
    const last = slots.length - 1, at = shown ?? last;
    const next = { ArrowLeft: Math.max(0, at - 1), ArrowRight: Math.min(last, at + 1), Home: 0, End: last }[event.key];
    if (next !== undefined) { event.preventDefault(); show(next); } else if (event.key === 'Escape') show(null);
  });
  area.append(cursor, readout);
  plot.append(scale, area, times);
  figure.append(plot);
  return figure;
}

function storageStat(label, value, sub) {
  const box = element('div', '', 'storage-health-stat');
  box.append(element('span', label, 'muted'), element('strong', value), element('small', sub, 'muted'));
  return box;
}

function storageRuntimeHealthCard(runtime, count, time) {
  const section = settingsCard('运行时健康与内存水位', 'h2');
  section.classList.add('storage-health-card');
  section.dataset.testid = 'runtime-health-card';

  const alerts = runtime?.alerts ?? null;
  const memory = runtime?.memory ?? null;
  const queues = runtime?.queues ?? null;
  const gauges = runtime?.gauges ?? null;

  const activeCount = Number(alerts?.active_count ?? (Array.isArray(alerts?.active) ? alerts.active.length : 0));
  const healthSummary = activeCount > 0
    ? `告警中（${count(activeCount)} 项活跃：${(alerts?.active ?? []).map(a => a.title || a.alert_key).join('、')}）`
    : '正常（无活跃告警）';
  const sampleCadence = memory
    ? (memory.enabled === false ? '已关闭后台采样' : `每 ${Math.round((memory.interval_ms || 60_000) / 1000)} 秒（保留 ${count(memory.window_hours || 24)} 小时）`)
    : '未接入';
  section.append(facts([
    ['当前健康态', healthSummary],
    ['最近恢复', alerts?.recent_recovered_at ? time(alerts.recent_recovered_at) : '—'],
    ['采样周期', sampleCadence],
  ]));

  // 1. Process & V8 memory snapshot + visual donut gauge + heap space bar + 24h interactive trend
  const cur = memory?.current ?? null;
  if (cur) {
    const memSection = element('div', '', 'storage-runtime-section');
    memSection.append(element('h3', '进程内存与 V8 堆水位'));
    const ratio = Number(cur.heap_used_ratio) || 0;
    const heapThreshold = Number(memory?.thresholds?.heap_ratio) || 0.75;
    const heapColor = ratio >= heapThreshold ? '#ad3039' : ratio >= 0.6 ? '#d08524' : '#245de0';
    const remainingHeap = Math.max(0, (cur.heap_size_limit_bytes || 0) - (cur.heap_used_bytes || 0));

    const memHero = element('div', '', 'storage-mem-hero');
    const gauge = storageDonut(
      [{ value: cur.heap_used_bytes, color: heapColor }, { value: remainingHeap, color: '#dce3ec' }],
      { centerValue: storagePercent(ratio), centerLabel: 'V8 堆', size: 124, thickness: 14, thresholdRatio: heapThreshold },
    );

    const statsGrid = element('div', '', 'storage-health-stats storage-mem-stats');
    const rssAnonLabel = cur.rss_anon_bytes != null
      ? `匿名 RSS ${storageSize(cur.rss_anon_bytes)}` + (cur.rss_anon_threshold_bytes ? `（阈值 ${storageSize(cur.rss_anon_threshold_bytes)}）` : '')
      : '尚无 /proc 采样（非 Linux 自动降级）';
    const linuxSub = cur.vm_hwm_bytes != null ? `历史峰值 VmHWM ${storageSize(cur.vm_hwm_bytes)}` : rssAnonLabel;
    const fdValue = cur.threads != null || cur.open_fds != null
      ? `${cur.threads != null ? count(cur.threads) : '—'} 线程 / ${cur.open_fds != null ? count(cur.open_fds) : '—'} FD`
      : '—';
    statsGrid.append(
      storageStat('V8 堆已用 / 上限', `${storageSize(cur.heap_used_bytes)} / ${storageSize(cur.heap_size_limit_bytes)}`, `已分配堆 ${storageSize(cur.heap_total_bytes)}`),
      storageStat('进程 RSS', storageSize(cur.rss_bytes), cur.rss_anon_bytes != null ? `${rssAnonLabel}；${linuxSub}` : linuxSub),
      storageStat('线程 / 打开句柄', fdValue, cur.cgroup_memory_limit_bytes != null ? `容器内存上限 ${storageSize(cur.cgroup_memory_limit_bytes)}` : (cur.threads != null ? 'Linux /proc 实时采集' : '待首次采样 / 非 Linux 降级')),
      storageStat('堆外 / 原生分配', storageSize(cur.external_bytes), `ArrayBuffers ${storageSize(cur.array_buffers_bytes)} · Malloced ${storageSize(cur.malloced_memory_bytes)}`),
    );
    memHero.append(gauge, statsGrid);
    memSection.append(memHero);

    if (Array.isArray(cur.heap_spaces) && cur.heap_spaces.length) {
      const topSpaces = cur.heap_spaces.filter(s => s.used_bytes > 0).slice(0, 5);
      if (topSpaces.length) {
        const spaceBox = element('div', '', 'storage-heap-spaces');
        spaceBox.append(element('p', `V8 堆空间构成（采样时间 ${time(cur.sampled_at)}）`, 'muted'));
        storageBar(spaceBox, topSpaces.map((s, idx) => ({
          name: s.name, bytes: s.used_bytes, color: storageHeapSpaceColors[idx % storageHeapSpaceColors.length],
        })));
        memSection.append(spaceBox);
      }
    }

    const memHours = Array.isArray(memory?.hours) ? memory.hours : [];
    if (memHours.length) {
      const trendTitle = element('h4', '24 小时内存峰值趋势', 'storage-health-sub');
      const chart = storageMemoryTrendChart(memHours, heapThreshold, time, count);
      memSection.append(trendTitle);
      if (chart) memSection.append(chart);
      const memTable = costTable(['时段', 'V8 堆峰值', '堆占比峰值', 'RSS 峰值', '匿名 RSS 峰值', '采样数']);
      memTable.wrap.classList.add('storage-runtime-table');
      for (const h of memHours.slice(0, 24)) {
        const tr = document.createElement('tr');
        for (const cell of [
          time(h.hour),
          storageSize(h.heap_used_peak_bytes),
          storagePercent(h.heap_used_ratio_peak),
          storageSize(h.rss_peak_bytes),
          h.rss_anon_peak_bytes != null ? storageSize(h.rss_anon_peak_bytes) : '—',
          `${count(h.samples)} 次`,
        ]) tr.append(element('td', cell));
        memTable.body.append(tr);
      }
      const details = element('details', '', 'storage-diagnostics');
      details.append(element('summary', '查看 24 小时内存数据表'), memTable.wrap);
      memSection.append(details);
    }
    section.append(memSection);
  }

  // 2. Internal queues & caches visual utilization meters
  const gaugeItems = Array.isArray(gauges?.items) ? gauges.items : [];
  if (gaugeItems.length) {
    const gaugeSection = element('div', '', 'storage-runtime-section');
    gaugeSection.append(element('h3', '进程内队列与缓存水位'));
    const grid = element('div', '', 'ops-gauge-grid');
    for (const item of gaugeItems) {
      const card = element('div', '', 'ops-gauge-item');
      const valText = item.unit === 'bytes' ? storageSize(item.value) : count(item.value);
      const numerator = item.bytes != null ? item.bytes : item.value;
      const limit = Number.isFinite(item.limit) && item.limit > 0 ? item.limit : null;
      const ratio = limit ? Math.min(1, Math.max(0, numerator / limit)) : null;
      const capParts = [];
      if (item.bytes != null) capParts.push(storageSize(item.bytes));
      if (limit != null) capParts.push(`上限 ${item.bytes != null || item.unit === 'bytes' ? storageSize(limit) : count(limit)}`);
      const head = element('div', '', 'ops-gauge-head');
      head.append(element('span', item.label || item.key, 'ops-gauge-label'), element('strong', valText, 'ops-gauge-val'));
      card.append(head);
      if (ratio !== null) {
        const toneColor = ratio >= 0.85 ? '#ad3039' : ratio >= 0.7 ? '#d08524' : '#245de0';
        card.append(storageInlineBar(ratio, toneColor));
      }
      const sub = element('div', '', 'ops-gauge-meta');
      if (capParts.length) sub.append(element('small', capParts.join(' / '), 'muted'));
      if (ratio !== null) sub.append(element('small', `${Math.round(ratio * 100)}%`, 'muted'));
      if (sub.childElementCount) card.append(sub);
      if (item.detail) card.append(element('p', item.detail, 'ops-gauge-detail muted'));
      grid.append(card);
    }
    gaugeSection.append(grid);
    section.append(gaugeSection);
  }

  // 3. Multi-queue health overview
  if (queues) {
    const queueSection = element('div', '', 'storage-runtime-section');
    queueSection.append(element('h3', '多队列健康状态'));
    const qTable = costTable(['队列', '状态', '待处理 / 到期', '滞留 / 活跃', '诊断摘要']);
    qTable.wrap.classList.add('storage-queue-table');

    const appendQueueRow = (title, tableName, alerting, sampled, countsText, lagText, detailText) => {
      const tr = document.createElement('tr');
      const nameTd = document.createElement('td');
      const nameBox = element('div', '', 'storage-queue-name');
      nameBox.append(element('strong', title), element('small', `(${tableName})`, 'muted'));
      nameTd.append(nameBox);
      const statusTd = document.createElement('td');
      statusTd.append(storageStatusBadge(alerting, sampled));
      tr.append(nameTd, statusTd, element('td', countsText), element('td', lagText), element('td', detailText));
      qTable.body.append(tr);
    };

    const wh = queues.webhook_inbox;
    if (wh) {
      const s = wh.snapshot;
      if (!s) {
        appendQueueRow('Webhook 收件', 'webhook_inbox', wh.alerting, false, '—', '—', '尚未完成首次巡检');
      } else {
        const readyMin = (Math.max(0, s.oldest_ready_head_age_ms || 0) / 60_000).toLocaleString('zh-CN', { maximumFractionDigits: 1 });
        const countsText = `待处理 ${count(s.pending_count)}（就绪 ${count(s.due_pending_count)} / 退避 ${count(s.backoff_pending_count)}）· 处理中 ${count(s.processing_count)}`
          + (s.expired_lease_count > 0 ? ` · 租约过期 ${count(s.expired_lease_count)}` : '');
        const lagText = s.ready_head_count > 0 ? `就绪队头 ${readyMin} 分钟` : (s.backoff_head_count > 0 ? `${count(s.backoff_head_count)} 车道退避中` : '空闲');
        const details = [];
        if (Array.isArray(s.top_repositories) && s.top_repositories.length) {
          details.push('仓库：' + s.top_repositories.map(r => `${r.repository_name}（${count(r.pending_count)}）`).join('、'));
        }
        if (Array.isArray(s.top_events) && s.top_events.length) {
          details.push('事件：' + s.top_events.slice(0, 3).map(e => `${e.event}${e.action ? '.' + e.action : ''}（${count(e.pending_count)}）`).join('、'));
        }
        appendQueueRow('Webhook 收件', 'webhook_inbox', wh.alerting, true, countsText, lagText, details.join('；') || '无积压');
      }
    }

    const db = queues.dispatch_events ?? runtime?.dispatch_backlog;
    if (db) {
      const s = db.snapshot;
      if (!s) {
        appendQueueRow('事件分派', 'dispatch_events', db.alerting, false, '—', '—', '尚未完成首次巡检');
      } else {
        const ageMin = (Math.max(0, s.oldest_pending_age_ms || 0) / 60_000).toLocaleString('zh-CN', { maximumFractionDigits: 1 });
        const countsText = `待处理 ${count(s.pending_count)}（已到期 ${count(s.due_pending_count ?? 0)}）· 处理中 ${count(s.dispatching_count)}`;
        const lagText = s.pending_count > 0 ? `最老 ${ageMin} 分钟` : '空闲';
        const detail = Array.isArray(s.top_repositories) && s.top_repositories.length
          ? '仓库：' + s.top_repositories.map(r => `${r.repository_name || r.repository_id}（${count(r.pending_count)}）`).join('、')
          : '无积压';
        appendQueueRow('事件分派', 'dispatch_events', db.alerting, true, countsText, lagText, detail);
      }
    }

    const prog = queues.issue_development_progress;
    if (prog) {
      const s = prog.snapshot;
      if (!s) {
        appendQueueRow('Issue 进度结算', 'issue_development_progress', prog.alerting, false, '—', '—', '尚未完成首次巡检');
      } else {
        const staleMin = (Math.max(0, s.stale_duration_ms || 0) / 60_000).toLocaleString('zh-CN', { maximumFractionDigits: 1 });
        const countsText = `到期未结算 ${count(s.due_count)}（pending ${count(s.pending_due_count)} / 滞后 ${count(s.unsettled_due_count)} / 多轮 ${count(s.multi_round_due_count)}）`;
        const lagText = s.stale_duration_ms > 0
          ? `超阈持续 ${staleMin} 分钟`
          : `近 1 分尝试 ${count(s.attempts_last_minute)}（空转 ${count(s.no_progress_attempts_last_minute)}）`;
        const detail = Array.isArray(s.top_repositories) && s.top_repositories.length
          ? '仓库：' + s.top_repositories.map(r => `${r.repository_name}（${count(r.due_count)}）`).join('、')
          : '无异常滞留';
        appendQueueRow('Issue 进度结算', 'issue_development_progress', prog.alerting, true, countsText, lagText, detail);
      }
    }

    queueSection.append(qTable.wrap);
    section.append(queueSection);
  }

  section.append(note('上述进程内存、多队列健康与内部数据结构水位均由后台周期采样，读取本页不增加额外扫描或数据库负担。告警与恢复通知会推送给已绑定平台飞书私聊、并开启了「接收平台告警」的超级管理员。'));
  return section;
}

function storageRuntimeCard(runtime, count, time) {
  const section = settingsCard('运行阻塞与慢查询', 'h2');
  section.classList.add('storage-runtime-card');
  const stalls = runtime?.stalls ?? null;
  const slowSql = runtime?.slow_sql ?? null;
  const backlog = runtime?.dispatch_backlog ?? null;
  const backlogRows = [];
  if (backlog) {
    const snap = backlog.snapshot;
    const ageMin = snap ? (snap.oldest_pending_age_ms / 60_000).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) : null;
    const backlogText = !snap
      ? '尚未采样'
      : backlog.alerting
        ? `告警中：待处理 ${count(snap.pending_count)} 条（已到期 ${count(snap.due_pending_count ?? 0)} 条），最老滞留 ${ageMin} 分钟`
        : `正常：待处理 ${count(snap.pending_count)} 条，处理中 ${count(snap.dispatching_count)} 条` + (snap.pending_count > 0 ? `（最老滞留 ${ageMin} 分钟）` : '');
    backlogRows.push(['分派队列状态', backlogText]);
  }
  const stormAlerts = (runtime?.alerts?.active ?? []).filter(item => item.category === 'stall' || item.category === 'slow_sql');
  if (stormAlerts.length) {
    backlogRows.push(['风暴告警', stormAlerts.map(item => `${item.title}：${item.summary || '触发阈值'}`).join('；')]);
  }

  // Visual KPI summary cards (no duplicate facts table underneath; storm alerts show prominently when firing).
  const kpi = element('div', '', 'storage-health-stats');
  kpi.append(
    storageStat(
      '24h 事件循环阻塞',
      !stalls ? '未接入监控' : `${count(stalls.totals.stall_count)} 次，累计 ${stalls.totals.blocked_seconds.toLocaleString('zh-CN', { maximumFractionDigits: 1 })} 秒`,
      !stalls ? '未开启阻塞采样' : `慢请求 ${count(stalls.totals.slow_request_count)} 次 · 阈值 ≥ ${storageDuration(stalls.stall_threshold_ms ?? 2000)}`,
    ),
    storageStat(
      '阻塞最大 / P95',
      stalls && stalls.totals.stall_count > 0 ? `${storageDuration(stalls.totals.max_ms)} / ${storageDuration(stalls.totals.p95_ms)}` : '—',
      `滚动窗口 ${count(stalls?.window_hours ?? 24)} 小时`,
    ),
    storageStat(
      '24h PostgreSQL 慢查询',
      slowSql?.totals ? `${count(slowSql.totals.count)} 次` : '未知',
      slowSql?.totals?.count > 0 ? `累计 ${storageDuration(slowSql.totals.total_ms)} · 最大 ${storageDuration(slowSql.totals.max_ms)} · P95 ${storageDuration(slowSql.totals.p95_ms)}` : `阈值 ≥ ${storageDuration(slowSql?.threshold_ms ?? 100)}`,
    ),
    storageStat(
      '分派队列状态',
      !backlog ? '—' : !backlog.snapshot ? '尚未采样' : backlog.alerting ? `告警中：待处理 ${count(backlog.snapshot.pending_count)} 条` : `正常（待处理 ${count(backlog.snapshot.pending_count)} 条）`,
      backlogRows[0]?.[1] || '无积压',
    ),
  );
  section.append(kpi);
  if (stormAlerts.length) {
    section.append(element('p', `风暴告警：${stormAlerts.map(item => `${item.title}：${item.summary || '触发阈值'}`).join('；')}`, 'view-error'));
  }

  const stallHours = new Map((stalls?.hours ?? []).map(item => [item.hour, item]));
  const sqlHours = new Map((slowSql?.hours ?? []).map(item => [item.hour, item]));
  const mergedHours = [...new Set([...stallHours.keys(), ...sqlHours.keys()])].sort((a, b) => b.localeCompare(a)).slice(0, 24);
  if (mergedHours.length) {
    const hourlySection = element('div', '', 'storage-runtime-section');
    hourlySection.append(element('h3', '按小时汇总（最近 24 小时）'));
    const hourlyItems = mergedHours.map(hour => ({ hour, s: stallHours.get(hour) || null, q: sqlHours.get(hour) || null }));
    const chartPair = element('div', '', 'resource-charts');
    chartPair.append(
      storageHourlyMetricChart({
        title: '事件循环累计阻塞时长',
        headline: stalls ? `${stalls.totals.blocked_seconds.toLocaleString('zh-CN', { maximumFractionDigits: 1 })} 秒` : '未接入',
        hint: `24 小时轴 · ${mergedHours.length} 个活跃小时`,
        items: hourlyItems,
        valueOf: it => Number(it?.s?.blocked_seconds) || 0,
        format: v => v.toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + ' 秒',
        color: '#d08524',
        timeFn: time,
        readRows: it => [
          ['阻塞次数', it?.s ? `${count(it.s.stall_count)} 次` : '0 次', '#d08524'],
          ['累计阻塞', it?.s ? `${it.s.blocked_seconds.toLocaleString('zh-CN', { maximumFractionDigits: 1 })} 秒` : '0 秒', null],
          ['慢请求', it?.s ? `${count(it.s.slow_request_count)} 次` : '0 次', null],
        ],
      }),
      storageHourlyMetricChart({
        title: 'PostgreSQL 慢查询累计耗时',
        headline: slowSql?.totals ? storageDuration(slowSql.totals.total_ms) : '0 ms',
        hint: `24 小时轴 · 共 ${count(slowSql?.totals?.count ?? 0)} 条慢查询`,
        items: hourlyItems,
        valueOf: it => Number(it?.q?.total_ms) || 0,
        format: storageDuration,
        color: '#245de0',
        timeFn: time,
        readRows: it => [
          ['慢查询次数', it?.q ? `${count(it.q.count)} 次` : '0 次', '#245de0'],
          ['累计耗时', it?.q ? storageDuration(it.q.total_ms) : '0 ms', null],
        ],
      }),
    );
    hourlySection.append(chartPair);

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
    const hourlyDetails = element('details', '', 'storage-diagnostics');
    hourlyDetails.append(element('summary', '查看按小时阻塞与慢查询明细'), hourlyTable.wrap);
    hourlySection.append(hourlyDetails);
    section.append(hourlySection);
  } else {
    section.append(note('最近 24 小时内未记录事件循环阻塞或慢 SQL。'));
  }

  const topStatements = Array.isArray(slowSql?.top_statements) ? slowSql.top_statements : [];
  if (topStatements.length) {
    const maxTotalMs = Math.max(1, ...topStatements.map(item => Number(item.total_ms) || 0));
    const sqlSection = element('div', '', 'storage-runtime-section');
    sqlSection.append(element('h3', '慢 SQL 语句 Top 10（按累计耗时）'));
    const sqlTable = costTable(['操作', '次数', '累计耗时', '最大 / P95', 'SQL 指纹']);
    sqlTable.wrap.classList.add('storage-sql-table');
    for (const item of topStatements) {
      const tr = document.createElement('tr');
      const totalTd = element('td', '', 'storage-sql-total-cell');
      totalTd.append(element('span', storageDuration(item.total_ms)), storageInlineBar((Number(item.total_ms) || 0) / maxTotalMs, '#ad3039'));
      const fpTd = document.createElement('td');
      fpTd.append(element('code', item.fingerprint || '(unknown)', 'storage-sql-fingerprint'));
      tr.append(
        element('td', item.command || '—'),
        element('td', `${count(item.count)} 次`),
        totalTd,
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
