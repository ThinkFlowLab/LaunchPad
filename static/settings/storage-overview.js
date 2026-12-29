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
function storagePercent(ratio) {
  if (!Number.isFinite(ratio)) return '—';
  return (ratio * 100).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + '%';
}
function storageStatusBadge(alerting, sampled = true) {
  if (!sampled) return element('span', '尚未采样', 'status');
  return element('span', alerting ? '告警中' : '正常', alerting ? 'status status-danger' : 'status status-success');
}
function storageRuntimeAlertsCard(runtime, count, time) {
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
    const ageMin = ((snap?.oldest_pending_age_ms ?? 0) / 60_000).toLocaleString('zh-CN', { maximumFractionDigits: 1 });
    const repos = Array.isArray(snap?.top_repositories) && snap.top_repositories.length
      ? `；积压最多的仓库：${snap.top_repositories.map(r => `${r.repository_name || r.repository_id}（${count(r.pending_count)} 条）`).join('、')}`
      : '';
    alert.append(element('p', `当前待处理分派事件 ${count(snap?.pending_count ?? 0)} 条（已到期 ${count(snap?.due_pending_count ?? 0)} 条），最老事件已滞留 ${ageMin} 分钟${repos}。`
      + (backlog.started_at ? `告警自 ${time(backlog.started_at)} 持续至今。` : ''), 'view-error'));
    return alert;
  }
  return null;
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
function storageMemoryTrendChart(hours, thresholdRatio) {
  const ordered = [...hours].sort((a, b) => String(a.hour).localeCompare(String(b.hour)));
  if (!ordered.length) return null;
  const width = 600, height = 76, padX = 8, padY = 8;
  const innerW = width - padX * 2, innerH = height - padY * 2;
  const svg = storageSvg('svg', {
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: 'none',
    class: 'storage-memory-trend-svg',
    role: 'img',
    'aria-label': `最近 ${ordered.length} 小时 V8 堆内存占比峰值趋势`,
  });
  const threshold = Number.isFinite(thresholdRatio) && thresholdRatio > 0 && thresholdRatio < 1 ? thresholdRatio : 0.75;
  const thresholdY = padY + innerH * (1 - threshold);
  svg.append(storageSvg('line', {
    x1: padX, y1: thresholdY.toFixed(1), x2: width - padX, y2: thresholdY.toFixed(1),
    stroke: '#ad3039', 'stroke-width': 1, 'stroke-dasharray': '4 3', opacity: 0.7,
  }));
  const slotW = innerW / Math.max(ordered.length, 1);
  const barW = Math.max(4, Math.min(20, slotW - 4));
  for (const [i, item] of ordered.entries()) {
    const ratio = Math.max(0, Math.min(1, Number(item.heap_used_ratio_peak) || 0));
    const barH = Math.max(2, ratio * innerH);
    const x = padX + i * slotW + (slotW - barW) / 2;
    const y = padY + innerH - barH;
    const fill = ratio >= threshold ? '#ad3039' : ratio >= 0.6 ? '#d08524' : '#245de0';
    svg.append(storageSvg('rect', { x: x.toFixed(1), y: y.toFixed(1), width: barW.toFixed(1), height: barH.toFixed(1), rx: 2, fill }));
  }
  return svg;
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

  // 1. Process & V8 memory snapshot + 24h hourly trend
  const cur = memory?.current ?? null;
  if (cur) {
    const memSection = element('div', '', 'storage-runtime-section');
    memSection.append(element('h3', '进程内存与 V8 堆水位'));
    const ratio = Number(cur.heap_used_ratio) || 0;
    const heapThreshold = Number(memory?.thresholds?.heap_ratio) || 0.75;
    const heapColor = ratio >= heapThreshold ? '#ad3039' : ratio >= 0.6 ? '#d08524' : '#245de0';
    const headline = element('p', '', 'storage-number');
    headline.append(
      element('strong', storagePercent(ratio)),
      element('span', `V8 堆 ${storageSize(cur.heap_used_bytes)} / ${storageSize(cur.heap_size_limit_bytes)} · 进程 RSS ${storageSize(cur.rss_bytes)}`),
    );
    memSection.append(headline);
    const remainingHeap = Math.max(0, (cur.heap_size_limit_bytes || 0) - (cur.heap_used_bytes || 0));
    storageBar(memSection, [
      { name: 'V8 堆已用', bytes: cur.heap_used_bytes, color: heapColor },
      { name: 'V8 堆剩余上限', bytes: remainingHeap, color: '#dce3ec' },
    ]);

    const statsGrid = element('div', '', 'storage-health-stats');
    const statBox = (label, value, sub) => {
      const box = element('div', '', 'storage-health-stat');
      box.append(element('span', label, 'muted'), element('strong', value), element('small', sub, 'muted'));
      return box;
    };
    const rssAnonLabel = cur.rss_anon_bytes != null
      ? `匿名 RSS ${storageSize(cur.rss_anon_bytes)}` + (cur.rss_anon_threshold_bytes ? `（阈值 ${storageSize(cur.rss_anon_threshold_bytes)}）` : '')
      : '尚无 /proc 采样（非 Linux 自动降级）';
    const linuxSub = cur.vm_hwm_bytes != null ? `历史峰值 VmHWM ${storageSize(cur.vm_hwm_bytes)}` : rssAnonLabel;
    const fdValue = cur.threads != null || cur.open_fds != null
      ? `${cur.threads != null ? count(cur.threads) : '—'} 线程 / ${cur.open_fds != null ? count(cur.open_fds) : '—'} FD`
      : '—';
    statsGrid.append(
      statBox('V8 堆已用 / 上限', `${storageSize(cur.heap_used_bytes)} / ${storageSize(cur.heap_size_limit_bytes)}`, `已分配堆 ${storageSize(cur.heap_total_bytes)}`),
      statBox('进程 RSS', storageSize(cur.rss_bytes), cur.rss_anon_bytes != null ? `${rssAnonLabel}；${linuxSub}` : linuxSub),
      statBox('线程 / 打开句柄', fdValue, cur.cgroup_memory_limit_bytes != null ? `容器内存上限 ${storageSize(cur.cgroup_memory_limit_bytes)}` : (cur.threads != null ? 'Linux /proc 实时采集' : '待首次采样 / 非 Linux 降级')),
      statBox('堆外 / 原生分配', storageSize(cur.external_bytes), `ArrayBuffers ${storageSize(cur.array_buffers_bytes)} · Malloced ${storageSize(cur.malloced_memory_bytes)}`),
    );
    memSection.append(statsGrid);

    if (Array.isArray(cur.heap_spaces) && cur.heap_spaces.length) {
      const topSpaces = cur.heap_spaces.slice(0, 4).map(s => `${s.name} ${storageSize(s.used_bytes)}`).join(' · ');
      memSection.append(note(`主要 V8 堆空间：${topSpaces}。采样时间 ${time(cur.sampled_at)}。`));
    }

    const memHours = Array.isArray(memory?.hours) ? memory.hours : [];
    if (memHours.length) {
      const trendTitle = element('h4', '24 小时内存峰值趋势', 'storage-health-sub');
      const chart = storageMemoryTrendChart(memHours, heapThreshold);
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
      memSection.append(memTable.wrap);
    }
    section.append(memSection);
  }

  // 2. Multi-queue health overview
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
      tr.append(
        nameTd,
        statusTd,
        element('td', countsText),
        element('td', lagText),
        element('td', detailText),
      );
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

  // 3. Internal queues & caches gauges
  const gaugeItems = Array.isArray(gauges?.items) ? gauges.items : [];
  if (gaugeItems.length) {
    const gaugeSection = element('div', '', 'storage-runtime-section');
    gaugeSection.append(element('h3', '进程内队列与缓存水位'));
    const gTable = costTable(['指标', '当前水位', '上限 / 占用', '说明']);
    gTable.wrap.classList.add('storage-gauge-table');
    for (const item of gaugeItems) {
      const tr = document.createElement('tr');
      const valText = item.unit === 'bytes' ? storageSize(item.value) : count(item.value);
      const capParts = [];
      if (item.bytes != null) capParts.push(storageSize(item.bytes));
      if (item.limit != null) capParts.push(`上限 ${item.bytes != null || item.unit === 'bytes' ? storageSize(item.limit) : count(item.limit)}`);
      tr.append(
        element('td', item.label || item.key),
        element('td', valText),
        element('td', capParts.join(' / ') || '—'),
        element('td', item.detail || '—'),
      );
      gTable.body.append(tr);
    }
    gaugeSection.append(gTable.wrap);
    section.append(gaugeSection);
  }

  section.append(note('上述进程内存、多队列健康与内部数据结构水位均由后台周期采样，读取本页不增加额外扫描或数据库负担。告警与恢复通知会推送给已绑定平台飞书私聊、并开启了「接收平台告警」的超级管理员。'));
  return section;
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
        ? `告警中：待处理 ${count(snap.pending_count)} 条（已到期 ${count(snap.due_pending_count ?? 0)} 条），最老滞留 ${ageMin} 分钟`
        : `正常：待处理 ${count(snap.pending_count)} 条，处理中 ${count(snap.dispatching_count)} 条` + (snap.pending_count > 0 ? `（最老滞留 ${ageMin} 分钟）` : '');
    backlogRows.push(['分派队列状态', backlogText]);
  }
  const stormAlerts = (runtime?.alerts?.active ?? []).filter(item => item.category === 'stall' || item.category === 'slow_sql');
  if (stormAlerts.length) {
    backlogRows.push(['风暴告警', stormAlerts.map(item => `${item.title}：${item.summary || '触发阈值'}`).join('；')]);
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
