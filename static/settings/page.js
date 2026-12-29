const settingsCards = {
  async organizations(request, id, subtab) {
    if (subtab === 'users') return settingsCards.users(request, id);
    const params = new URLSearchParams(location.hash.split('?')[1] || '');
    return organizationsSettingsPage(request, params.get('hidden') === '1');
  },
  async projects(request, id, subtab) {
    return settingsCards.organizations(request, id, subtab);
  },
  async github(request, id, subtab) {
    if (subtab === 'org-apps' || !isSuperAdminUser()) {
      const host = element('div', '', 'org-github-apps-page');
      if (typeof renderOrgGithubApps === 'function') await renderOrgGithubApps(host, request);
      else host.append(consoleState('组织 GitHub App 模块不可用', '当前环境未加载组织 GitHub App 管理组件。', { tone: 'error' }));
      return [host];
    }
    if (id && subtab === 'installations') return installationDetail(request, id);
    if (id && subtab === 'accounts') return accountDetail(request, id);
    return renderGithubConnectionsPage(request);
  },
  async assistant(request, _id, subtab) {
    if (subtab === 'computers') return settingsCards['assistant-computers'](request);
    if (subtab === 'memory') return settingsCards['memory-consolidation'](request);
    return settingsCards['management-assistant'](request);
  },
  async computers(request, _id, subtab) {
    if (subtab === 'tools') return settingsCards['agent-tools'](request);
    return settingsCards['work-computers'](request);
  },
  async nodes(request, _id, subtab) {
    if (subtab === 'ssh') return settingsCards['ssh-targets'](request);
    return settingsCards['compute-nodes'](request);
  },
  async operations(request, id, subtab) {
    if (subtab === 'feedback') return settingsCards.feedback(request, id);
    return settingsCards.storage(request, null, subtab);
  },
  async 'compute-nodes'(request) { return computeNodesSettingsPage(request); },
  async 'ssh-targets'(request) { return sshTargetsSettingsPage(request); },
  async 'memory-consolidation'(request) { return memoryConsolidationSettingsPage(request); },
  async feedback(request, id) { return feedbackSettingsPage(request, id); },
  // Group assistants' and the management assistant's computers (#457): their timers and limits, each computer's resources
  // (the counterpart of the work computers' default resources), and every HOME.
  async 'assistant-computers'(request) {
    const [{ settings }, overview] = await Promise.all([api('/api/settings'), api('/api/assistant-computers').catch(err => ({ error: readErrorText(err) }))]);
    const view = { settings: settings.assistant_computers, overview };
    if (!view.settings) return [consoleState('助手电脑不可用', '这个部署没有挂载助手 HOME 卷或连不上 manager，群聊助手和管理助手的电脑工具不会提供。', { tone: 'error' })];
    const homes = liveCard('HOME 占用', redraw => assistantHomesBody(view, redraw, request));
    return [liveCard('助手电脑设置', redraw => assistantSettingsBody(view, redraw)).section, liveCard('资源与临时目录', redraw => assistantResourcesBody(view, redraw)).section, homes.section];
  },
  async external(request, preloaded = null) {
    const { settings } = preloaded ?? await api('/api/external/settings'), section = settingsCard('外部执行兑换地址');
    const address = input('token_audience', settings.token_audience || '', { type: 'url' }), status = note(''); status.setAttribute('role', 'status');
    const form = element('form', '', 'project-form'), save = element('button', '保存兑换地址'), actions = element('div', '', 'actions form-actions'); save.type = 'submit'; actions.append(save);
    form.append(field('兑换地址', address), note('执行端访问的 HTTPS /external/token 地址，影响全部项目的签名 audience。'), status, actions);
    form.addEventListener('submit', async event => { event.preventDefault(); save.disabled = true;
      try { await api('/api/external/settings', 'PUT', { token_audience: address.value.trim() }); if (request === renderVersion) announceSave(status, '兑换地址已保存。', false); }
      catch (err) { if (request === renderVersion) announceSave(status, readErrorText(err), true); } finally { save.disabled = false; }
    }); section.append(form); return [section];
  },
  // Monitoring & storage (#436, #671, #518): organized into 4 focused tabs for super administrators
  // (resources / queues / health / storage) and a single scoped project-storage view for project administrators.
  async storage(request, _id, subtab = null, { personal = !isSuperAdminUser(), retained = null } = {}) {
    const raw = await api('/api/storage'), size = storageSize, count = value => Number.isFinite(value) ? value.toLocaleString('zh-CN') : '未知';
    const view = personal ? { refreshed_at: raw.refreshed_at ?? null, manager_read_at: raw.manager_read_at ?? null, manager_error: raw.manager_error ?? null, scan_schedule: raw.scan_schedule ?? null, projects: raw.projects ?? [] } : raw;
    if (!personal && typeof updateConsoleDispatchBacklog === 'function') {
      updateConsoleDispatchBacklog(view.runtime?.dispatch_backlog ?? null);
    }
    const expiry = state => !state ? '读不到' : `保留 ${state.window_days} 天；` + (state.last_pass ? `最近一次 ${timeText(state.last_pass.finished_at)} 删除 ${count(state.last_pass.files)} 个文件（${size(state.last_pass.bytes)}）` : '尚未运行')
      + (state.last_error ? `；最近一个错误：${state.last_error}` : '');
    const time = value => value ? timeText(value) : '—', row = (table, cells) => { const tr = document.createElement('tr'); for (const text of cells) tr.append(element('td', text)); table.body.append(tr); };
    const activeTab = personal ? 'storage' : (['resources', 'queues', 'health', 'storage'].includes(subtab) ? subtab : 'resources');

    const buildIntroText = schedule => {
      const s = schedule || { time: '04:00', timezone: 'Asia/Shanghai' };
      return `这里统计已采集的文件与项目工作卷。后台快照每 5 分钟更新一次，磁盘扫描（目录占用、项目工作卷与 Docker 用量）每 24 小时执行一次，每日 ${s.time}（${s.timezone}）触发。最近刷新 ${view.refreshed_at ? time(view.refreshed_at) : '尚未刷新'}。`
        // A failed manager read keeps the numbers it gave last (#793), so the page says which read they come from.
        + (view.manager_error ? view.manager_read_at
          ? `上次读取于 ${time(view.manager_read_at)}；本次 manager 读取失败（${view.manager_error}），manager 的数字保留上次结果，可能过期。`
          : `本次 manager 读取失败（${view.manager_error}），还没有读到过 manager 的数字。`
          : '');
    };

    const cards = [];
    // Active disk or runtime health alerts surface at the top of every super-admin tab so incidents are never hidden.
    // On live monitoring tabs (resources/queues), wrap them in a host so background refreshes stay synchronized.
    const alertHost = !personal && (activeTab === 'resources' || activeTab === 'queues')
      ? element('div', '', 'storage-live-alerts')
      : null;
    const renderAlerts = currentView => {
      const items = [];
      const diskAlert = storageDiskAlertsCard(currentView.alerts, size, activeTab);
      if (diskAlert) items.push(diskAlert);
      const runtimeAlert = currentView.runtime ? storageRuntimeAlertsCard(currentView.runtime, count, time, activeTab) : null;
      if (runtimeAlert) items.push(runtimeAlert);
      return items;
    };
    if (!personal) {
      const alertItems = renderAlerts(view);
      if (alertHost) {
        alertHost.replaceChildren(...alertItems);
        alertHost.hidden = alertItems.length === 0;
        cards.push(alertHost);
      } else {
        cards.push(...alertItems);
      }
    }
    const syncRefreshedAlerts = nextView => {
      if (!alertHost || request !== renderVersion) return;
      const items = renderAlerts(nextView);
      alertHost.replaceChildren(...items);
      alertHost.hidden = items.length === 0;
    };

    // Tab 1: Hosts & Work Containers (default for super_admin).
    if (!personal && activeTab === 'resources') {
      if (view.manager_error) {
        const staleBox = element('div', '', 'storage-updated');
        staleBox.append(note(buildIntroText(view.scan_schedule)));
        cards.push(staleBox);
      }
      cards.push(resourceMetricsPanel(request, {
        mode: 'resources',
        storageView: view,
        refreshStorage: () => api('/api/storage'),
        onStorageRefreshed: syncRefreshedAlerts,
      }));
      return cards;
    }

    // Tab 2: Queues & Throughput.
    if (!personal && activeTab === 'queues') {
      cards.push(resourceMetricsPanel(request, {
        mode: 'queues',
        storageView: view,
        refreshStorage: () => api('/api/storage'),
        onStorageRefreshed: syncRefreshedAlerts,
      }));
      return cards;
    }

    // Tab 3: Runtime Health, V8 Memory, Stalls/Slow SQL & Platform Alert Push.
    if (!personal && activeTab === 'health') {
      if (view.runtime && (view.runtime.memory || view.runtime.queues || view.runtime.gauges || view.runtime.alerts)) {
        cards.push(storageRuntimeHealthCard(view.runtime, count, time));
      }
      if (view.runtime) cards.push(storageRuntimeCard(view.runtime, count, time));
      if (view.runtime) cards.push(storageAlertPushCard(await api('/api/channels/platform-alerts').catch(() => null)));
      if (!view.runtime) cards.push(consoleState('暂无运行时健康数据', '当前部署未上报控制面运行时健康快照。'));
      return cards;
    }

    // Tab 4: Storage & Cleanup (and the sole view for non-super-admin roles).
    const intro = view.overview ? element('div', '', 'storage-updated') : settingsCard('存储', 'h2');
    const introNote = note(buildIntroText(view.scan_schedule));
    intro.append(introNote);
    if (personal && typeof storageProjectAdminSummary === 'function') {
      const bar = storageProjectAdminSummary(view.projects, size);
      if (bar) intro.append(bar);
    }
    cards.push(intro);
    if (view.overview) cards.push(...storageCapacity(view.overview, view.host, time), storageProjects(view.overview));
    if (view.totals) cards.push(retained ?? await retentionCard(size, count, time, async section => {
      const next = await settingsCards.storage(request, null, 'storage', { retained: section });
      if (section.isConnected && request === renderVersion) {
        const parent = section.parentElement;
        const tabs = parent?.querySelector(':scope > .project-subtabs') || null;
        parent.replaceChildren(...(tabs ? [tabs] : []), ...next);
      }
    }));
    if (view.totals) cards.push(storageScanScheduleCard(view.scan_schedule, time, next => {
      introNote.textContent = buildIntroText(next);
    }));
    if (view.totals) {
      const precompiled = await api('/api/storage/precompiled-images').catch(() => null);
      if (precompiled) {
        const cacheCard = settingsCard('预编译镜像缓存', 'h2');
        const cacheBody = element('div', '');
        const pruneStatus = note(''); pruneStatus.setAttribute('role', 'status');
        const renderCache = state => {
          const list = Array.isArray(state?.images) ? state.images : [];
          const totalBytes = list.reduce((sum, item) => sum + (Number(item.size_bytes) || 0), 0);
          const unreferenced = list.filter(item => !item.protected);
          const nodes = [facts([
            ['已缓存镜像', `${count(list.length)} 个（总计 ${size(totalBytes)}）`],
            ['当前构建队列', state?.active_build ? `构建中（${state.active_build.kind === 'global' ? '全局' : '项目'}），排队 ${count(state.queue_length)} 个` : `空闲（排队 ${count(state?.queue_length ?? 0)} 个）`],
            ['可清理的无引用镜像', `${count(unreferenced.length)} 个`],
          ])];
          if (list.length) {
            const tbl = costTable(['镜像标签', '层级', '状态', '大小', '保护状态', '最近使用']);
            for (const item of list) {
              row(tbl, [item.tag, item.kind === 'global' ? '全局基座' : '项目增量', item.state, item.size_bytes != null ? size(item.size_bytes) : '—',
                item.protected ? '使用中（受保护）' : '无引用', time(item.last_used_at)]);
            }
            nodes.push(tbl.wrap);
          } else {
            nodes.push(note('尚无预编译镜像缓存。配置全局或项目软件包/初始化脚本后会自动预编译并缓存在此。'));
          }
          const pruneBtn = button('清理无引用预编译镜像', async event => {
            const btn = event.currentTarget; btn.disabled = true;
            try {
              const res = await api('/api/storage/precompiled-images/prune', 'POST', {});
              const fresh = await api('/api/storage/precompiled-images').catch(() => null);
              if (fresh) renderCache(fresh);
              else btn.disabled = false;
              announceSave(pruneStatus, `已清理 ${count(res.removed?.length ?? 0)} 个无引用预编译镜像，保留 ${count(res.kept ?? 0)} 个受保护镜像。`, false);
            } catch (err) { btn.disabled = false; announceSave(pruneStatus, readErrorText(err), true); }
          });
          pruneBtn.disabled = unreferenced.length === 0;
          nodes.push(pruneBtn);
          cacheBody.replaceChildren(...nodes);
        };
        renderCache(precompiled);
        cacheCard.append(cacheBody, pruneStatus);
        cards.push(cacheCard);
      }
    }
    const detailStart = cards.length;
    if (view.host) {
      const host = settingsCard('采集明细', 'h2'), known = view.host.known ?? {};
      const hostEntries = [['control_database', '控制面数据库 bot（PostgreSQL）'], ['control_trajectories', '控制面轨迹文件与 blob'], ['git_cache', 'git 缓存 git-cache'], ['public_boards', '公开看板 public-boards'], ['browser_evidence', '浏览器截图证据 browser-evidence'], ['channel_resources', '飞书附件存储 channel-resources'], ['channel_cards', '飞书交互卡片 channel-cards'], ['feedback', '角色意见箱 feedback'], ['caretaking', '仓库概览与看护 caretaking'], ['sync_blobs', '文件同步对象缓存 sync-blobs'], ['webhook_bodies', 'Webhook 正文 webhook-bodies'],
        ...(Object.hasOwn(known, 'project_tools') ? [['project_tools', '项目工具卷 project-tools']] : []),
        ['manager_database', 'manager 数据库 bot_manager（PostgreSQL）'], ['manager_trajectories', 'manager 轨迹文件'], ['computers', '项目电脑工作卷'], ['docker_images', 'Docker 镜像'], ['docker_containers', 'Docker 容器可写层'], ['docker_build_cache', 'Docker 构建缓存'],
        ['docker_volumes', 'Docker 卷（未被计入的部分）'], ['assistant_homes', '助手电脑 HOME（assistant-homes 卷）']];
      const maxKnown = Math.max(1, ...hostEntries.map(([key]) => Number(known[key]) || 0));
      const table = costTable(['占用', '占比图示', '大小']);
      table.wrap.classList.add('storage-bar-table');
      for (const [key, label] of hostEntries) {
        const tr = document.createElement('tr');
        const barTd = element('td', '', 'storage-bar-cell');
        if (Number.isFinite(known[key]) && known[key] > 0) barTd.append(storageInlineBar(known[key] / maxKnown, '#245de0'));
        tr.append(
          element('td', label),
          barTd,
          element('td', known[key] === null || known[key] === undefined ? '尚未测量' : size(known[key]) + ((view.host.unmeasured ?? []).includes(key) ? '（部分电脑未扫完）' : '')),
        );
        table.body.append(tr);
      }
      host.append(table.wrap, note('各项取自控制面、manager、项目卷或 Docker，各自的采集范围和时间不同。Docker 数字覆盖整个引擎。'));
      cards.push(host);
      const reclaim = settingsCard('可回收与最近清理', 'h2'), list = costTable(['类别', '可回收', '怎么回收']);
      const how = {
        expiring_workspaces: ['待删除的任务工作区', '后台按任务工作区保留规则到期删除'], docker_build_cache: ['Docker 构建缓存（未使用）', '在主机上执行 docker builder prune'],
        docker_unused_images: ['没有容器使用的 Docker 镜像', '在主机上确认后执行 docker image prune'] };
      for (const item of view.reclaimable ?? []) row(list, [how[item.key]?.[0] ?? item.key, item.bytes === null ? '尚未测量' : size(item.bytes) + (Number.isFinite(item.count) ? `（${count(item.count)} 个）` : ''), how[item.key]?.[1] ?? '']);
      reclaim.append(list.wrap);
      const freed = { manager_expiry: ['最近一次 manager 重复正文清理', item => `${time(item.at)} 删除 ${count(item.count)} 个（${size(item.bytes)}）`],
        workspace_cleanup: ['任务工作区清理（各项目最近一次之和）', item => `删除 ${count(item.count)} 个（${size(item.bytes)}），最近一次在 ${time(item.at)}`] };
      reclaim.append(facts((view.freed ?? []).map(item => [freed[item.key]?.[0] ?? item.key, item.at ? (freed[item.key]?.[1] ?? (() => size(item.bytes)))(item) : '尚未运行'])));
      cards.push(reclaim);
    }
    if (view.totals) {
      const totals = settingsCard('数据库与磁盘', 'h2'), control = view.totals.control;
      const db = control?.database, connections = db?.connections;
      totals.append(facts([['控制面数据库 bot（PostgreSQL）', db ? size(db.bytes) : '读不到'],
        ['manager 数据库 bot_manager（PostgreSQL）', view.totals.manager?.database ? size(view.totals.manager.database.bytes) : '读不到'],
        ['控制面所在磁盘剩余', control?.disk ? `${size(control.disk.free_bytes)} / ${size(control.disk.total_bytes)}` : '读不到'],
        ['manager 所在磁盘剩余', view.totals.manager?.disk ? `${size(view.totals.manager.disk.free_bytes)} / ${size(view.totals.manager.disk.total_bytes)}` : '读不到'],
        ['PostgreSQL 版本', db?.server_version ?? '读不到'],
        ['连接数（控制面 / 整个实例 / 上限）', connections ? [connections.database, connections.server, connections.max].map(count).join(' / ') : '读不到'],
        ['控制面缓存命中率', Number.isFinite(db?.cache_hit_ratio) ? (db.cache_hit_ratio * 100).toFixed(1) + '%' : '读不到'],
        ['临时文件', db ? `${count(db.temp_files)} 个 · ${size(db.temp_bytes)}` : '读不到'],
        ['死锁', count(db?.deadlocks)],
        ['统计重置时间', time(db?.stats_reset)],
        ['manager 重复正文清理', expiry(view.totals.manager?.expiry)]]));
      if (control?.database_error) totals.append(note(`本次读取控制面数据库失败（${control.database_error}）。`));
      if (db?.tables?.length) {
        const maxTable = Math.max(1, ...db.tables.map(item => Number(item.total_bytes) || 0));
        const tables = costTable(['表', '总大小', '索引', 'TOAST', '待回收行数（估算）', '最近自动清理']);
        for (const item of db.tables) {
          const tr = document.createElement('tr');
          const totalTd = element('td', '', 'storage-sql-total-cell');
          totalTd.append(element('span', size(item.total_bytes)), storageInlineBar((Number(item.total_bytes) || 0) / maxTable, '#3868be'));
          tr.append(
            element('td', item.name), totalTd, element('td', size(item.index_bytes)),
            element('td', size(item.toast_bytes)), element('td', count(item.dead_rows)), element('td', time(item.last_autovacuum)),
          );
          tables.body.append(tr);
        }
        totals.append(tables.wrap, note('列出最大的表和待回收行最多的表。PostgreSQL 的 autovacuum 会回收行空间供数据库复用。'));
      }
      totals.append(note('manager 的轨迹文件只在同一操作重复调用时用来重放结果，控制面另存了同样的请求和结果。关闭超过保留天数、且其中没有仍在运行的调用的文件会在后台删除；之后重复这些调用会得到明确的「结果已过期」，不会重新执行或返回别的结果。'));
      cards.push(totals);
    }
    const projects = settingsCard('按项目', 'h2'), table = costTable(['项目', '轨迹文件', '模型请求/响应', '工具调用/结果', '日志', ['文件块', 'blob'], ['管理过程记录', 'manager 轨迹'], '写入中的文件']);
    table.wrap.classList.add('storage-projects');
    for (const project of view.projects) {
      const row = document.createElement('tr'), record = (...types) => { const value = types.reduce((sum, type) => ({ count: sum.count + (project.records[type]?.count ?? 0), bytes: sum.bytes + (project.records[type]?.bytes ?? 0) }), { count: 0, bytes: 0 }); return `${count(value.count)} 条 · ${size(value.bytes)}`; };
      for (const text of [project.name || project.repository_id, `${count(project.files.count)} 个 · ${size(project.files.bytes)}`, record('model_request', 'model_response'), record('tool_call', 'tool_result'), record('log', 'event'),
        `${count(project.blobs.count)} 个 · ${size(project.blobs.bytes)}`, project.manager ? `${count(project.manager.files.count + project.manager.open.count)} 个 · ${size(project.manager.files.bytes + project.manager.open.bytes)}`
          + (project.manager.expired?.count ? `（已删除 ${count(project.manager.expired.count)} 个 · ${size(project.manager.expired.bytes)}）` : '') : '—', project.open.count ? `${count(project.open.count)} 个 · ${size(project.open.bytes)}` : '—'])
        row.append(element('td', text));
      table.body.append(row);
    }
    projects.append(view.projects.length ? table.wrap : note('还没有项目的轨迹数据。'));
    cards.push(projects);
    // Each project computer's work volume, from its last background scan.
    const computers = settingsCard('项目电脑', 'h2'), volumes = costTable(['项目', '卷合计', '运行中的工作区', '为 PR 保留', '待删除', ['运行日志', 'runner journal'], ['Git 仓库缓存', 'git 存储'], ['工作目录缓存', 'HOME 缓存'], '其他', '扫描时间']);
    volumes.wrap.classList.add('storage-projects');
    const share = value => value ? `${count(value.count)} 个 · ${size(value.bytes)}` : '—', top = entries => (entries ?? []).slice(0, 3).map(entry => `${entry.name} ${size(entry.bytes)}`).join('、');
    const scanned = view.projects.filter(project => project.computer);
    for (const project of scanned) {
      const c = project.computer;
      if (c.error) { row(volumes, [project.name || project.repository_id, `扫描失败：${c.error}`, '', '', '', '', '', '', '', time(c.scanned_at)]); continue; }
      // A scan lists the 5000 largest task directories; the classes then cover only those.
      const classified = ['active', 'pull_request', 'expiring'].reduce((total, key) => total + (c.workspaces?.[key]?.count ?? 0), 0), capped = c.task_count > classified;
      row(volumes, [project.name || project.repository_id, size(c.total_bytes) + (c.complete === false ? '（未扫完）' : '') + (capped ? `（共 ${count(c.task_count)} 个工作区，${size(c.tasks_bytes)}；分类只含最大的 ${count(classified)} 个）` : ''),
        share(c.workspaces?.active), share(c.workspaces?.pull_request), share(c.workspaces?.expiring),
        size(c.journal_bytes), size(c.store_bytes), size(c.home_bytes) + (top(c.home_entries) ? `（${top(c.home_entries)}）` : ''),
        size((c.other_bytes ?? 0) + (c.tmp_bytes ?? 0)) + (top(c.other_entries) ? `（${top(c.other_entries)}）` : ''), time(c.scanned_at)]);
    }
    computers.append(scanned.length ? volumes.wrap : note('还没有项目电脑的扫描结果：电脑运行后会在后台扫描。'));
    const heldTasks = view.projects
      .flatMap(project => (Array.isArray(project.unfinished_workspaces) ? project.unfinished_workspaces : []).map(item => ({ project: project.name || project.repository_id, ...item })))
      .sort((a, b) => (b.directories ?? 0) - (a.directories ?? 0) || (b.bytes ?? 0) - (a.bytes ?? 0));
    if (heldTasks.length) {
      const heldTable = costTable(['项目', '未结束任务', '状态', '尝试次数', '持有目录', '已测大小']);
      heldTable.wrap.classList.add('storage-projects');
      for (const item of heldTasks) {
        const tr = document.createElement('tr');
        const taskCell = document.createElement('td');
        const link = element('a', (item.object_number != null ? `#${item.object_number} · ` : '') + String(item.task_id || '').slice(0, 10));
        const href = '#/tasks/' + encodeURIComponent(item.task_id);
        link.href = href;
        link.setAttribute('href', href);
        taskCell.append(link);
        const dirs = `${count(item.directories)} 个` + (item.releasable > 0 ? `（${count(item.active)} 个在用，${count(item.releasable)} 个待清理）` : '');
        tr.append(element('td', item.project), taskCell, element('td', item.status || '—'), element('td', count(item.attempt ?? 1)), element('td', dirs), element('td', item.bytes == null ? '—' : size(item.bytes)));
        heldTable.body.append(tr);
      }
      computers.append(element('h3', '未结束任务持有的工作区目录'), heldTable.wrap);
    }
    computers.append(note('任务工作区按保留规则分类：运行中（仅保留未结束任务当前仍在用的目录及 30 分钟内活跃目录，旧尝试与已发布旧轮次的目录归入待删除）、为 PR 保留（对应的 PR 仍打开）、待删除（已结束或已被新尝试/新轮次取代，到期后由后台清理删除）。「其他」含 /workspace/tmp 和卷根目录下的其他文件；项目笔记是单独的卷，不计入。'));
    cards.push(computers);
    const withProjectTools = view.projects.filter(project => project.project_tools);
    if (withProjectTools.length) {
      const ptCard = settingsCard('项目工具卷', 'h2');
      const ptTable = costTable(['项目', '当前生效版本', '保留版本数', '当前快照大小', '磁盘实际占用', '项目配额']);
      ptTable.wrap.classList.add('storage-projects');
      for (const project of withProjectTools) {
        const pt = project.project_tools;
        row(ptTable, [
          project.name || project.repository_id,
          pt.active_revision ? `rev-${pt.active_revision}` : '已清空',
          `${count(pt.revisions_count)} 个`,
          size(pt.logical_bytes),
          pt.disk_bytes === null || pt.disk_bytes === undefined ? '待目录采样' : size(pt.disk_bytes),
          size(pt.quota_bytes),
        ]);
      }
      ptCard.append(ptTable.wrap, note('项目工具卷按项目独立隔离存放在 project-tools 卷（默认单项目配额 20 GiB，保留当前版本及最近 3 个回滚旧版，硬链接共享的未改动文件在磁盘上只计一次）。'));
      cards.push(ptCard);
    }
    if (view.overview) {
      const details = element('details', '', 'storage-diagnostics');
      details.append(element('summary', '查看采集、回收与项目明细'), ...cards.splice(detailStart));
      cards.push(details);
    }
    return cards;
  },
  async feishu(request, id, subtab) {
    if (subtab === 'conversations') {
      const host = element('div', '', 'channel-admin-console-host');
      if (typeof renderChannelAdminConsole === 'function') await renderChannelAdminConsole(host, request, id);
      else host.append(consoleState('全局飞书会话调试不可用', '当前环境未加载飞书会话调试组件。', { tone: 'error' }));
      return [host];
    }
    const panel = element('div', '', 'feishu-setup'); await renderFeishuSetup(panel, request); return [panel];
  },
  async onboarding(request) {
    const strip = element('div', '', 'settings-action-strip');
    const back = element('a', '← 返回公网与外部接入', 'button-link quiet');
    back.href = '#/settings/access';
    back.dataset.testid = 'onboarding-back-access';
    strip.append(element('p', '完成初始化后，日常可在左侧各系统设置页维护单项配置。', 'muted'), back);
    const panel = element('div', ''); panel.id = 'onboarding-panel';
    try { await renderOnboarding(request, panel); }
    catch (err) { if (request === renderVersion) panel.replaceChildren(consoleState('接入状态读取失败', readErrorText(err), { tone: 'error', retry: () => render().catch(error) })); }
    return [strip, panel];
  },
  async installations(request, ref) {
    if (ref) return installationDetail(request, ref);
    return renderGithubConnectionsPage(request);
  },
  // The computers the projects' work roles (Manager, Dev, QA, ...) run their tasks on, one per repository; the running
  // version closes the page, since those computers are created from this version's image.
  async 'work-computers'(request) {
    const { settings, version } = await api('/api/settings');
    const about = settingsCard('当前运行版本');
    about.append(version.image_tag ? facts([['镜像标签', version.image_tag]]) : note('源码运行：没有设置镜像标签（BOT_IMAGE_TAG），版本以部署所用的源码提交为准。'));
    const [min, max] = settings.task_concurrency_bounds || [1, 32];
    const [pMin, pMax] = settings.platform_task_concurrency_bounds || [1, 256];
    let savedTask = settings.task_concurrency;
    let savedPlatform = settings.platform_task_concurrency ?? null;
    let currentSummary = settings.platform_capacity_summary || null;

    const concurrency = settingsCard('同时运行的任务');
    concurrency.dataset.testid = 'settings-concurrency-card';
    const form = document.createElement('form');
    form.className = 'project-form';
    form.noValidate = true;

    const value = input('task_concurrency', savedTask, { type: 'number', min, max, step: 1, required: true });
    const platformInput = input('platform_task_concurrency', savedPlatform ?? '', {
      type: 'number',
      min: pMin,
      max: pMax,
      step: 1,
      placeholder: '留空表示不限制',
    });
    const grid = element('div', '', 'field-grid concurrency-field-grid');
    const defaultBox = element('div', '', 'concurrency-field-group');
    defaultBox.append(
      field('单项目默认并发数', value),
      note(`取 ${min}–${max}。各项目未单独覆写时沿用此上限，同一项目内并发任务共享该电脑 CPU、内存与进程配额。`),
    );
    const platformBox = element('div', '', 'concurrency-field-group');
    platformBox.append(
      field('平台全局总并发上限（护栏）', platformInput),
      note(`取 ${pMin}–${pMax}，留空不限。控制跨全部已启用项目的总运行任务上限，多仓竞争剩余名额时按最少运行优先与轮询公平调度。`),
    );
    grid.append(defaultBox, platformBox);

    const summaryHost = element('div', '', 'concurrency-summary-host');
    summaryHost.dataset.testid = 'platform-capacity-summary';
    const advisoriesHost = element('div', '', 'concurrency-advisories');
    advisoriesHost.dataset.testid = 'platform-concurrency-advisories';
    advisoriesHost.setAttribute('role', 'status');

    const formatMemory = mb => (typeof mb === 'number' && Number.isFinite(mb) ? (mb >= 1024 ? `${Number((mb / 1024).toFixed(1))} GB` : `${mb} MB`) : '未知');
    const parseDraftPlatform = () => {
      const text = String(platformInput.value ?? '').trim();
      if (text === '') return { valid: true, value: null };
      if (!/^\d+$/.test(text)) return { valid: false, value: null };
      const num = Number(text);
      return { valid: Number.isSafeInteger(num) && num >= pMin && num <= pMax, value: num };
    };
    const renderCapacitySummary = () => {
      summaryHost.replaceChildren();
      advisoriesHost.replaceChildren();
      const summary = currentSummary;
      const draftPlatform = parseDraftPlatform();
      const activePlatformLimit = draftPlatform.valid ? draftPlatform.value : savedPlatform;
      if (summary && typeof summary === 'object') {
        const enabledProjects = Number(summary.enabled_projects ?? 0);
        const overridesCount = Number(summary.project_overrides_count ?? 0);
        const effSum = Number(summary.effective_concurrency_sum ?? 0);
        const reservedSum = Number(summary.review_reserved_slots_sum ?? 0);
        const runningTasks = Number(summary.running_tasks ?? 0);
        const nominalCpus = summary.nominal_cpus_sum;
        const nominalMem = summary.nominal_memory_mb_sum;
        const hostCpus = summary.host_cpus;
        const hostMem = summary.host_memory_mb;

        const gridBox = element('div', '', 'concurrency-summary-grid');
        const metricCard = (label, main, sub) => {
          const item = element('div', '', 'concurrency-summary-item');
          item.append(element('span', label, 'concurrency-summary-label'), element('strong', main, 'concurrency-summary-value'));
          if (sub) item.append(element('span', sub, 'concurrency-summary-sub'));
          return item;
        };
        gridBox.append(
          metricCard('已启用项目', `${enabledProjects} 个`, overridesCount > 0 ? `含 ${overridesCount} 个自定义并发` : '均跟随默认并发'),
          metricCard('有效并发之和', `${effSum} 槽`, reservedSum > 0 ? `含检视保底 ${reservedSum} 槽` : '未设检视保底'),
          metricCard('当前运行中任务', activePlatformLimit != null ? `${runningTasks} / ${activePlatformLimit}` : `${runningTasks} 个`, activePlatformLimit != null ? `全局护栏 ${activePlatformLimit} 槽` : '未设全局护栏'),
          metricCard(
            '电脑名义资源合计',
            nominalCpus != null && nominalMem != null ? `${nominalCpus} CPU · ${formatMemory(nominalMem)}` : '暂不可读',
            hostCpus != null && hostMem != null ? `宿主机 ${hostCpus} CPU · ${formatMemory(hostMem)}` : '未连接 manager',
          ),
        );
        summaryHost.append(element('h3', '全平台并发与电脑资源汇总', 'concurrency-summary-title'), gridBox);

        const notices = [];
        if (activePlatformLimit != null && effSum > activePlatformLimit) {
          notices.push(['info', `已启用项目有效并发之和（${effSum}）高于平台全局护栏（${activePlatformLimit}）；高峰期将由全局护栏按多仓公平调度自动限流。`]);
        }
        if (activePlatformLimit == null && enabledProjects > 1 && effSum > (hostCpus ? Math.max(8, Math.round(hostCpus * 2)) : 16)) {
          notices.push(['warning', `当前未设置平台全局总并发护栏，已启用项目有效并发之和为 ${effSum}；建议结合宿主机算力与外部配额设置全局护栏，避免多仓突发争抢。`]);
        }
        if (nominalMem != null && hostMem != null && nominalMem > hostMem) {
          notices.push(['info', `已启用项目名义内存上限合计（${formatMemory(nominalMem)}）高于宿主机内存（${formatMemory(hostMem)}）；空闲容器常驻内存较低，高并发满载时请配合全局护栏控制同时运行任务数。`]);
        }
        for (const [tone, text] of notices) {
          const box = element('p', text, `concurrency-advisory concurrency-advisory-${tone}`);
          advisoriesHost.append(box);
        }
      }
      summaryHost.hidden = !summaryHost.children.length;
      advisoriesHost.hidden = !advisoriesHost.children.length;
    };

    const message = element('p', '', 'view-error'), actions = element('div', '', 'actions form-actions'), submit = element('button', '保存');
    submit.type = 'submit'; message.setAttribute('role', 'status'); actions.append(submit);
    form.append(grid, summaryHost, advisoriesHost, message, actions);
    platformInput.addEventListener('input', renderCapacitySummary);
    renderCapacitySummary();

    form.addEventListener('submit', async event => {
      event.preventDefault(); message.className = 'view-error'; announceSave(message, '', false);
      if (!value.checkValidity()) { announceSave(message, `单项目默认并发数需要 ${min}–${max} 之间的整数`, true); value.focus(); return; }
      const parsedPlatform = parseDraftPlatform();
      if (!parsedPlatform.valid) { announceSave(message, `平台全局总并发上限需要 ${pMin}–${pMax} 之间的整数，或留空表示不限制`, true); platformInput.focus(); return; }
      const nextTask = Number(value.value);
      const nextPlatform = parsedPlatform.value;
      const payload = {};
      if (nextTask !== savedTask || nextPlatform === savedPlatform) payload.task_concurrency = nextTask;
      if (nextPlatform !== savedPlatform) payload.platform_task_concurrency = nextPlatform;
      submit.disabled = true;
      try {
        const saved = await api('/api/settings', 'PATCH', payload);
        savedTask = saved.settings.task_concurrency;
        savedPlatform = saved.settings.platform_task_concurrency ?? null;
        if (saved.settings.platform_capacity_summary) currentSummary = saved.settings.platform_capacity_summary;
        value.value = savedTask;
        platformInput.value = savedPlatform ?? '';
        renderCapacitySummary();
        message.className = 'view-success';
        announceSave(
          message,
          savedPlatform != null
            ? `已保存：单项目默认并发 ${savedTask}，平台全局总并发护栏 ${savedPlatform}`
            : `已保存：单项目默认并发 ${savedTask}（未设平台全局护栏）`,
          false,
        );
      } catch (err) { message.className = 'view-error'; announceSave(message, readErrorText(err), true); } finally { submit.disabled = false; }
    });
    concurrency.append(form);
    const toolsQuotaCards = [];
    if (Array.isArray(settings.project_tools_quota_bounds)) {
      const [qMin, qMax] = settings.project_tools_quota_bounds;
      const quotaCard = settingsCard('项目工具卷默认配额');
      const qForm = document.createElement('form'), qInput = input('project_tools_quota_gb', settings.project_tools_quota_gb ?? 20, { type: 'number', min: qMin, max: qMax, step: 1, required: true });
      const qMsg = element('p', '', 'view-error'), qActions = element('div', '', 'actions form-actions'), qSubmit = element('button', '保存配额');
      qForm.className = 'project-form'; qForm.noValidate = true; qSubmit.type = 'submit'; qMsg.setAttribute('role', 'status'); qActions.append(qSubmit);
      qForm.append(
        field('单项目工具卷容量上限（GiB）', qInput),
        note(`取 ${qMin}–${qMax} GiB，默认 20 GiB。限制每个项目在 /opt/project-tools 中的快照容量及单次流式上传上限；每个项目保留当前版本与最近 3 个回滚旧版。`),
        qMsg, qActions,
      );
      qForm.addEventListener('submit', async event => {
        event.preventDefault(); qMsg.className = 'view-error'; announceSave(qMsg, '', false);
        if (!qInput.checkValidity()) { announceSave(qMsg, `需要 ${qMin}–${qMax} 之间的整数`, true); qInput.focus(); return; }
        qSubmit.disabled = true;
        try {
          const saved = await api('/api/settings', 'PATCH', { project_tools_quota_gb: Number(qInput.value) });
          qInput.value = saved.settings.project_tools_quota_gb;
          qMsg.className = 'view-success';
          announceSave(qMsg, `已保存：单项目工具卷上限为 ${saved.settings.project_tools_quota_gb} GiB`, false);
        } catch (err) { qMsg.className = 'view-error'; announceSave(qMsg, readErrorText(err), true); } finally { qSubmit.disabled = false; }
      });
      quotaCard.append(qForm);
      toolsQuotaCards.push(quotaCard);
    }
    const resources = { computer: settings.computer_defaults };
    return [concurrency, ...toolsQuotaCards, liveCard('默认资源', redraw => resourceDefaultsBody(resources, redraw)).section, about];
  },
  // Public access (super_admin: public HTTPS, board origin, Tunnel, GitHub login, external exchange URL) and external executors (all roles).
  async access(request, _id, subtab) {
    if (subtab === 'external' || !isSuperAdminUser()) {
      const overviewHost = element('div', '', 'settings-external-overview');
      if (typeof renderExternalOverview === 'function') {
        await renderExternalOverview(overviewHost, '', request, { embedded: true });
      }
      return [overviewHost];
    }
    const [onboarding, externalRes] = await Promise.all([
      api('/api/onboarding'),
      api('/api/external/settings').catch(err => err?.status === 404 ? { settings: { token_audience: '' } } : Promise.reject(err)),
    ]);
    const view = settingsView = { request, onboarding, accounts: [], models: [] };
    view.address = liveCard('公网 HTTPS 地址', redraw => addressBody(view, redraw));
    view.boardOrigin = liveCard('公开看板独立域名', redraw => boardOriginBody(view, redraw));
    view.tunnel = liveCard('Cloudflare Tunnel', redraw => tunnelBody(view, redraw));
    const [externalCard] = await settingsCards.external(request, externalRes);
    const strip = element('div', '', 'settings-action-strip');
    strip.dataset.testid = 'settings-access-onboarding-strip';
    const rerun = element('a', '重新运行初始化向导', 'button-link quiet');
    rerun.href = '#/settings/onboarding';
    rerun.dataset.testid = 'settings-rerun-onboarding';
    strip.append(element('p', '需要重新走公网入口、GitHub App、GitHub 登录或首批仓库接入步骤时，可重新打开向导。', 'muted'), rerun);
    return [strip, view.address.section, view.boardOrigin.section, view.tunnel.section, loginAccessCard(view.onboarding.github_login), externalCard];
  },
  // Unified GitHub connections page; single-account detail keeps its own address (#/settings/accounts/:id).
  async accounts(request, id) {
    if (id) return accountDetail(request, id);
    return renderGithubConnectionsPage(request);
  },
  async models(request) {
    const [onboarding, { models }] = await Promise.all([api('/api/onboarding'), api('/api/models')]);
    const view = settingsView = { request, onboarding, accounts: [], models };
    view.defaultModel = liveCard('默认共享模型', redraw => defaultModelBody(view, redraw));
    view.sharedModels = liveCard('平台共享模型', () => sharedModelsBody(view));
    return [view.defaultModel.section, view.sharedModels.section];
  },
  // Platform singleton management assistant (#1249): group chat assistants are configured directly on each group binding.
  async 'management-assistant'(request) {
    const [{ service_roles: roles, permission_items: items, skills: serviceSkills = [] }, { models }] = await Promise.all([api('/api/service-roles'), api('/api/models')]);
    const view = { request, roles, items, serviceSkills, models: models.filter(model => model.repository_id === null) };
    const intro = settingsCard('管理助手设置');
    intro.append(note('平台级管理助手用于控制台对话与飞书私聊，使用平台共享模型并单独计费；飞书群聊助手在「个人设置 → 我的飞书」按群配置。'));
    return [intro, ...view.roles.map(role => serviceRoleCard(view, role, 'h2'))];
  },
  async users(request, id) {
    const [{ users }, assigned] = await Promise.all([api('/api/users'), api('/api/project-admin-assignments')]);
    grants = assigned;
    if (id) return [userDetail(id, users)];
    return [userTable(users, '项目权限由 GitHub 当前权限和平台内手动分配共同决定；下面显示当前可见项目及来源。超级管理员可管理全部项目和系统设置。')];
  },
};
