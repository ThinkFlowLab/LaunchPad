/* GitHub 状态看板 — CI 健康概览、问题清单、按场景分组的 CI 清单与单 Workflow 详情页（无构建、无依赖）。
 * 消费 Schema v6 snapshot.json 的 sections.ci.data.{overview,problems,catalog,topology,alerts,workflow_shards}
 * 与按需加载的 ./data/ci/wf-<key>.json 分片；没有 overview 的旧快照回退到告警条 + 全景日历，
 * Schema <= 5 快照由 app.js 自动回退旧视图。 */
(() => {
  'use strict';

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const n = (v) => (v == null ? '—' : Number(v).toLocaleString('zh-CN'));
  const pct = (v) => (v == null ? '—' : `${Number(v).toFixed(1)}%`);
  const clip = (s, max) => {
    const str = String(s ?? '');
    return str.length > max ? `${str.slice(0, Math.max(1, max - 1))}…` : str;
  };
  const clipWidth = (s, maxUnits) => {
    const str = String(s ?? '');
    let units = 0;
    let out = '';
    for (const ch of str) {
      const w = ch.charCodeAt(0) > 0xff ? 1.7 : 1;
      if (units + w > maxUnits) {
        return out.length ? `${out.slice(0, Math.max(1, out.length - 1))}…` : '…';
      }
      units += w;
      out += ch;
    }
    return str;
  };
  const dur = (s) => {
    if (s == null) return '—';
    s = Math.round(s);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  };
  const compactDur = (seconds) => {
    if (seconds == null) return '—';
    const s = Math.round(seconds);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m`;
    return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
  };
  const ago = (iso) => {
    if (!iso) return '—';
    const diff = (Date.now() - new Date(iso).getTime()) / 1000;
    if (!Number.isFinite(diff)) return '—';
    if (diff < 60) return '刚刚';
    if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
    if (diff < 86400 * 60) return `${Math.floor(diff / 86400)} 天前`;
    return `${Math.floor(diff / 86400 / 30)} 个月前`;
  };
  const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '—');
  const shortDate = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : `${d.getMonth() + 1}/${d.getDate()}`;
  };
  const dayLabel = (day) => {
    const parts = String(day || '').split('-');
    return parts.length === 3 ? `${parts[1]}/${parts[2]}` : String(day || '');
  };
  const safeHttps = (href) => (/^https:\/\//.test(href || '') ? href : null);
  const extLink = (href, text, extra = '') => {
    const safe = safeHttps(href);
    return safe ? `<a href="${esc(safe)}" target="_blank" rel="noopener"${extra}>${text}</a>` : `<span${extra}>${text}</span>`;
  };
  const tip = (text) => ` data-tip="${esc(text)}"`;

  const FAILURE_SET = new Set(['failure', 'timed_out', 'startup_failure']);
  const CANCEL_SET = new Set(['cancelled', 'skipped']);
  const DISABLED_SET = new Set(['disabled_inactivity', 'disabled_manually', 'disabled_fork', 'removed', 'deleted']);
  const REMOVED_SET = new Set(['removed', 'deleted']);
  const AGGREGATED_PR_EVENTS = new Set([
    'pull_request',
    'pull_request_target',
    'pull_request_review',
    'pull_request_review_comment',
    'merge_group',
  ]);
  const MAINTENANCE_RE = /(?:(?:^|[\s\-_/.(])(?:cleanup|clean[\s\-_]?up|maintenance|housekeeping|prune|purge|stale|sweeper|janitor)(?:$|[\s\-_/.):]))|清理|维护/i;
  const LARGE_REPO_EXPAND_THRESHOLD = 10;
  const LARGE_REPO_TOPO_THRESHOLD = 12;
  const ALERT_TIER_ORDER = { gate: 0, scheduled: 1, other: 2 };
  const ALERT_TIER_META = {
    gate: { label: '主干门禁', tone: 'bad' },
    scheduled: { label: '核心定时回归', tone: 'warn' },
    other: { label: '其他任务', tone: 'slate' },
  };

  const CONCLUSION_NAME = {
    success: '成功', failure: '失败', timed_out: '超时', cancelled: '取消',
    skipped: '跳过', in_progress: '运行中', queued: '排队', pending: '等待',
    neutral: '中性', action_required: '需处理', startup_failure: '启动失败', error: '错误',
  };
  const STATE_LABEL = {
    active: 'Active',
    disabled_inactivity: '60天自动停用',
    disabled_manually: '手动禁用',
    disabled_fork: 'Fork 停用',
    removed: '已移除',
    deleted: '已移除',
  };
  const EVENT_SHORT = {
    pull_request: 'PR',
    pull_request_target: 'PR Target',
    pull_request_review: 'PR Review',
    pull_request_review_comment: 'PR Review',
    merge_group: 'MQ',
    push: 'Push',
    schedule: 'Cron',
    workflow_dispatch: '手动',
    workflow_call: 'workflow_call',
    workflow_run: 'workflow_run',
    release: 'Release',
    create: 'Tag/Branch',
    issues: 'Issues',
    issue_comment: 'Comment',
  };
  const EVENT_DESC = {
    schedule: '定时调度',
    workflow_dispatch: '手动触发',
    pull_request: 'PR 检查',
    pull_request_target: '外部 PR 触发',
    pull_request_review: 'PR 评审',
    pull_request_review_comment: 'PR 评审评论',
    merge_group: '合并队列',
    push: '推送触发',
    release: '版本发布',
    workflow_run: '下游联动',
    workflow_call: '复用调用',
  };
  const SOURCE_LABEL = {
    check_run: '检查输出表格',
    artifact: 'JUnit / JSON 产物',
    jobs: '运行与 Job 耗时',
  };
  const GROUP_META = {
    pr_mq: { label: 'Pull Request & Merge Queue', tone: 'blue' },
    push_release: { label: 'Push & Release（主干交付与发版）', tone: 'green' },
    schedule_chain: { label: 'Schedule 定时调度 & 下游链（Asia/Shanghai）', tone: 'amber' },
    downstream: { label: '下游联动（workflow_run）', tone: 'teal' },
    manual_other: { label: '手动与其他触发', tone: 'slate' },
  };

  function runOutcome(run) {
    const state = run?.conclusion || run?.status;
    if (run?.status && run.status !== 'completed') return 'running';
    if (state === 'success') return 'success';
    // Skipped runs are told apart from cancelled ones (#237): skipping is usually by design.
    if (state === 'skipped') return 'skipped';
    if (CANCEL_SET.has(state)) return 'cancelled';
    if (FAILURE_SET.has(state)) return 'failure';
    return 'other';
  }

  function healthTone(health) {
    if (health === 'good') return 'good';
    if (health === 'bad') return 'bad';
    if (health === 'warn') return 'warn';
    if (health === 'reusable') return 'info';
    return 'muted';
  }

  function rateTone(rate) {
    if (rate == null) return 'muted';
    if (rate >= 80) return 'good';
    if (rate >= 50) return 'warn';
    return 'bad';
  }

  function safeShardUrl(raw) {
    if (typeof raw !== 'string') return null;
    const clean = raw.trim();
    if (!/^\.\/data\/ci\/(?:[a-z0-9-]+\/)?wf-[a-z0-9-]+\.json$/i.test(clean)) return null;
    return clean;
  }

  function isMaintenanceWorkflow(wf) {
    if (!wf) return false;
    const hay = `${wf.name || ''} ${wf.filename || ''}`.trim();
    return Boolean(hay && MAINTENANCE_RE.test(hay));
  }

  function hasDeclaredSchedule(wf) {
    if (!wf) return false;
    const triggers = Array.isArray(wf.triggers) ? wf.triggers : [];
    const hasYaml = triggers.length > 0 && !wf.parse_error;
    if (hasYaml) return triggers.some((t) => t?.event === 'schedule');
    return Boolean(wf.schedule_status?.is_scheduled);
  }

  function hasEffectiveAlert(wf) {
    if (!wf || wf.state !== 'active') return false;
    if ((wf.default_branch_streak?.failure_streak || 0) >= 1) return true;
    if (wf.schedule_status?.overdue && hasDeclaredSchedule(wf)) return true;
    return false;
  }

  function classifyAlertTier(alert, wf) {
    if (alert?.tier && Object.prototype.hasOwnProperty.call(ALERT_TIER_ORDER, alert.tier)) {
      // Defensive: for older snapshots before maintenance demotion, ensure cleanup workflows stay in 'other'.
      if (alert.tier === 'scheduled' && wf && isMaintenanceWorkflow(wf)) return 'other';
      return alert.tier;
    }
    if (wf?.alert_tier && Object.prototype.hasOwnProperty.call(ALERT_TIER_ORDER, wf.alert_tier)) {
      return wf.alert_tier;
    }
    if (wf?.state === 'active' && wf.required_gate) return 'gate';
    if (wf?.state === 'active' && hasDeclaredSchedule(wf) && !isMaintenanceWorkflow(wf)) return 'scheduled';
    return 'other';
  }

  function dedupeWorkflowCalls(calls) {
    const byTarget = new Map();
    for (const c of calls || []) {
      if (!c) continue;
      const targetKey = c.target_key || null;
      const targetName = c.target_name || c.path || '';
      const key = targetKey ? `k:${targetKey}` : `p:${c.path || targetName}`;
      let entry = byTarget.get(key);
      if (!entry) {
        entry = {
          target_key: targetKey,
          target_name: targetName,
          path: c.path || '',
          job_ids: [],
          count: 0,
        };
        byTarget.set(key, entry);
      }
      entry.count += 1;
      if (c.job_id && !entry.job_ids.includes(c.job_id)) {
        entry.job_ids.push(c.job_id);
      }
    }
    return [...byTarget.values()];
  }

  // ------------------------------------------------------------------ state
  const CI_STATE = {
    lineKey: null,
    selected: null,
    sidebarQuery: '',
    sidebarFilter: 'all',
    sidebarRemovedOpen: false,
    mobileDrawerOpen: false,
    alertOtherExpanded: false,
    topoFilter: 'all',
    groupMode: 'trigger',
    dayWindow: 12,
    expandMode: 'alerts',
    expandedKeys: new Set(),
    expandedInitializedLine: null,
    detailBranch: '',
    detailEvent: '',
    detailDays: 30,
    detailMetrics: {},
    expandedRuns: {},
    overviewWindow: '30d',
    capacityPool: 'all',
    capacityQueuedOpen: false,
    capacityTopSort: 'queue',
    listQuery: '',
    listProblemsOnly: false,
    listView: 'list',
    listFoldedOpen: false,
    shards: new Map(),
    fetchToken: 0,
    context: null,
  };

  function resetDetailFilters() {
    CI_STATE.detailBranch = '';
    CI_STATE.detailEvent = '';
    CI_STATE.detailDays = 30;
  }

  function ensureExpandedInitialized(ciData, lineKey) {
    const catalog = ciData.catalog || [];
    const sig = `${lineKey}:${catalog.map((w) => w.key).join(',')}`;
    if (CI_STATE.expandedInitializedLine === sig) return;
    const prevLine = CI_STATE.expandedInitializedLine?.split(':')[0];
    const activeCount = catalog.filter((w) => w.state === 'active' && !w.reusable_only).length;
    if (prevLine !== lineKey) {
      CI_STATE.expandedKeys = new Set();
      CI_STATE.expandMode = activeCount > LARGE_REPO_EXPAND_THRESHOLD ? 'collapsed' : 'alerts';
      // The topology is never folded and starts with every node shown; the filters only narrow it on request.
      CI_STATE.topoFilter = 'all';
      CI_STATE.sidebarRemovedOpen = false;
      CI_STATE.alertOtherExpanded = false;
      CI_STATE.capacityPool = 'all';
      CI_STATE.capacityQueuedOpen = false;
    }
    if (CI_STATE.expandMode === 'alerts') {
      CI_STATE.expandedKeys = new Set(catalog.filter(hasEffectiveAlert).map((w) => w.key));
    } else if (CI_STATE.expandMode === 'all') {
      CI_STATE.expandedKeys = new Set(catalog.filter((w) => w.state === 'active' && !w.reusable_only).map((w) => w.key));
    } else if (CI_STATE.expandMode === 'collapsed') {
      CI_STATE.expandedKeys = new Set();
    }
    CI_STATE.expandedInitializedLine = sig;
  }

  function resolveSelected(ciData, hashSection) {
    const catalog = ciData?.catalog || [];
    if (hashSection) {
      let decoded = hashSection;
      try { decoded = decodeURIComponent(hashSection); } catch { /* keep raw */ }
      if (catalog.some((w) => w.key === decoded)) {
        if (CI_STATE.selected !== decoded) {
          CI_STATE.selected = decoded;
          resetDetailFilters();
        }
        return decoded;
      }
    }
    CI_STATE.selected = null;
    return null;
  }

  // -------------------------------------------------------- trigger micro-tags
  function triggerPillsForCatalog(wf, { compact = false } = {}) {
    const pills = [];
    const seen = new Set();
    const push = (label, tone = 'neutral') => {
      const k = `${label}:${tone}`;
      if (seen.has(k)) return;
      seen.add(k);
      pills.push({ label, tone });
    };
    const triggers = wf.triggers || [];
    for (const t of triggers) {
      const ev = t.event;
      if (ev === 'pull_request' || ev === 'pull_request_target') {
        const suffix = compact && t.paths?.length ? ` (${t.paths[0]})` : '';
        push(`PR${suffix}`, 'blue');
      } else if (ev === 'merge_group') {
        push('MQ', 'purple');
      } else if (ev === 'push') {
        if (t.tags?.length && !t.branches?.length) {
          push(`Tag ${t.tags[0]}`, 'pink');
        } else {
          push('Push', 'green');
          if (t.tags?.length) push(`Tag ${t.tags[0]}`, 'pink');
        }
      } else if (ev === 'schedule') {
        const cst = wf.schedule_status?.cst_summary;
        const lbl = cst ? (compact ? `Cron ${cst.replace(/^每日\s*/, '').split(' / ')[0]}` : cst.split(' · ')[0]) : 'Cron';
        push(lbl, 'amber');
      } else if (ev === 'workflow_dispatch') {
        push(compact ? 'Manual' : '手动', 'slate');
      } else if (ev === 'workflow_run') {
        push('workflow_run', 'teal');
      } else if (ev === 'workflow_call') {
        push('workflow_call', 'blue');
      } else if (ev === 'release') {
        push('Release', 'pink');
      } else if (ev) {
        push(EVENT_SHORT[ev] || ev, 'slate');
      }
    }
    // Fallback to observed run events when YAML is absent.
    if (!pills.length) {
      for (const ev of Object.keys(wf.stats_30d?.by_event || {})) {
        if (ev === 'pull_request' || ev === 'pull_request_target') push('PR', 'blue');
        else if (ev === 'merge_group') push('MQ', 'purple');
        else if (ev === 'push') push('Push', 'green');
        else if (ev === 'schedule') push('Cron', 'amber');
        else if (ev === 'workflow_dispatch') push(compact ? 'Manual' : '手动', 'slate');
        else if (ev === 'workflow_run') push('workflow_run', 'teal');
        else if (ev === 'release') push('Release', 'pink');
        else push(EVENT_SHORT[ev] || ev, 'slate');
      }
    }
    return pills;
  }

  function triggerSummaryText(wf) {
    const parts = [];
    for (const p of triggerPillsForCatalog(wf, { compact: true }).slice(0, 3)) {
      parts.push(p.label);
    }
    return parts.join(' · ') || (wf.path ? wf.filename : '—');
  }

  // ----------------------------------------------------------------- sidebar
  function renderSidebar(ciData, selectedKey) {
    const catalog = ciData.catalog || [];
    const q = CI_STATE.sidebarQuery.trim().toLowerCase();
    const filter = CI_STATE.sidebarFilter;

    const liveCatalog = catalog.filter((w) => !REMOVED_SET.has(w.state));
    const removedCatalog = catalog.filter((w) => REMOVED_SET.has(w.state));
    const activeTotal = liveCatalog.filter((w) => w.state === 'active' && !w.reusable_only).length;
    const liveCount = liveCatalog.length;
    const alertCount = liveCatalog.filter(hasEffectiveAlert).length;
    const schedCount = liveCatalog.filter((w) => w.state === 'active' && hasDeclaredSchedule(w)).length;
    const gateCount = liveCatalog.filter((w) => w.state === 'active' && w.required_gate).length;

    const matches = (w) => {
      if (filter === 'alert' && !hasEffectiveAlert(w)) return false;
      if (filter === 'scheduled' && !(w.state === 'active' && hasDeclaredSchedule(w))) return false;
      if (filter === 'gate' && !(w.state === 'active' && w.required_gate)) return false;
      if (q) {
        const hay = `${w.name || ''} ${w.path || ''} ${w.filename || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    };

    const filteredLive = liveCatalog.filter(matches);
    const activeItems = filteredLive.filter((w) => w.state === 'active' && !w.reusable_only);
    const otherItems = filteredLive.filter((w) => w.state !== 'active' || w.reusable_only);
    const filteredRemoved = filter === 'all' ? removedCatalog.filter(matches) : [];
    const removedOpen = CI_STATE.sidebarRemovedOpen || Boolean(q) || filteredRemoved.some((w) => w.key === selectedKey);

    const chips = [
      ['all', `全部 ${liveCount}`],
      ['alert', `异常 ${alertCount}`, alertCount > 0 ? 'bad' : ''],
      ['scheduled', `定时 ${schedCount}`],
      ['gate', `门禁 ${gateCount}`],
    ].map(([id, label, tone]) =>
      `<button type="button" class="ci-chip${filter === id ? ' on' : ''}${tone ? ` tone-${tone}` : ''}" data-ci-sfilter="${id}" aria-pressed="${filter === id}">${esc(label)}</button>`
    ).join('');

    const renderItem = (w) => {
      const isSelected = selectedKey === w.key;
      const tone = healthTone(w.health);
      const streak = w.default_branch_streak?.failure_streak || 0;
      const badges = [];
      if (w.required_gate) badges.push('<span class="ci-mini-tag purple">门禁</span>');
      if (w.state === 'active' && streak >= 2) badges.push(`<span class="ci-mini-tag bad">连败×${streak}</span>`);
      else if (w.state === 'active' && streak === 1) badges.push('<span class="ci-mini-tag bad">失败</span>');
      else if (w.state === 'active' && w.schedule_status?.overdue && hasDeclaredSchedule(w)) badges.push('<span class="ci-mini-tag warn">逾期</span>');
      const rateHtml = w.reusable_only
        ? ''
        : DISABLED_SET.has(w.state)
          ? ''
          : `<span class="ci-side-rate num ${rateTone(w.stats_30d?.success_rate)}">${w.stats_30d?.total ? pct(w.stats_30d.success_rate) : '—'}</span>`;

      const trgText = triggerSummaryText(w);
      let subline = '';
      if (w.reusable_only) {
        const callers = w.called_by?.length || 0;
        subline = `<span class="ci-mini-tag blue">workflow_call</span>${callers ? `<span class="muted">被 ${callers} 处调用</span>` : ''}`;
      } else if (DISABLED_SET.has(w.state)) {
        const stTone = w.state === 'disabled_inactivity' ? 'warn' : 'slate';
        subline = `<span class="ci-mini-tag ${stTone}">${esc(STATE_LABEL[w.state] || w.state)}</span>`;
      } else if (w.parse_error) {
        subline = `<span class="ci-mini-tag warn">YAML 解析异常</span>${badges.join('')}`;
      } else {
        subline = `<span class="ci-side-meta">${esc(trgText)}</span>${badges.join('')}`;
      }

      const tipLines = [w.name];
      if (w.path) tipLines.push(w.path);
      if (w.reusable_only) {
        tipLines.push(`可复用 workflow_call${w.called_by?.length ? ` · 被 ${w.called_by.length} 处调用` : ''}`);
      } else if (DISABLED_SET.has(w.state)) {
        tipLines.push(`状态：${STATE_LABEL[w.state] || w.state}${w.stats_30d?.total ? ` · 近 30 天 ${n(w.stats_30d.total)} 次历史运行` : ''}`);
      } else {
        if (trgText && trgText !== '—') tipLines.push(`触发：${trgText}`);
        tipLines.push(w.stats_30d?.total ? `近 30 天：${pct(w.stats_30d.success_rate)}（${n(w.stats_30d.total)} 次）` : '近 30 天未触发');
        if (streak > 0) tipLines.push(`默认分支当前连败 ${streak} 次`);
      }

      return `<button type="button" class="ci-side-item${isSelected ? ' active' : ''}" data-ci-select="${esc(w.key)}"${isSelected ? ' aria-current="page"' : ''}${tip(tipLines.join('\n'))}>
        <span class="ci-dot ${tone}" aria-hidden="true"></span>
        <span class="ci-side-text">
          <span class="ci-side-top"><span class="ci-side-name">${esc(w.name)}</span>${rateHtml}</span>
          <span class="ci-side-sub">${subline}</span>
        </span>
      </button>`;
    };

    const currentLabel = selectedKey
      ? (catalog.find((w) => w.key === selectedKey)?.name || selectedKey)
      : 'CI 全景图（All）';

    const headCountLabel = removedCatalog.length
      ? `活跃 ${n(activeTotal)} / 共 ${n(liveCount)}`
      : `共 ${n(liveCount)} 个`;
    const headCountTip = removedCatalog.length
      ? `活跃 ${activeTotal} 个 · 复用/停用 ${liveCount - activeTotal} 个 · 另有 ${removedCatalog.length} 个已删除历史收纳在底部`
      : `活跃 ${activeTotal} 个 · 共 ${liveCount} 个 Workflow`;

    const removedSection = filteredRemoved.length
      ? `<div class="ci-side-removed-wrap">
          <button type="button" class="ci-side-removed-toggle" data-ci-removed-toggle aria-expanded="${removedOpen}">
            <span>${removedOpen ? '▾' : '▸'} 已删除历史 (${filteredRemoved.length})</span>
            <span class="muted small">${removedOpen ? '收起' : '展开'}</span>
          </button>
          ${removedOpen ? `<div class="ci-side-list ci-side-removed-list">${filteredRemoved.map(renderItem).join('')}</div>` : ''}
        </div>`
      : '';

    const inner = `
      <div class="ci-side-head">
        <span class="ci-side-title">Workflows</span>
        <span class="muted small"${tip(headCountTip)}>${headCountLabel}</span>
      </div>
      <div class="ci-side-search">
        <input type="search" data-ci-search placeholder="搜索名称或 .yml 文件名…" value="${esc(CI_STATE.sidebarQuery)}" aria-label="搜索 Workflow">
      </div>
      <div class="ci-side-chips" role="group" aria-label="Workflow 状态筛选">${chips}</div>
      <button type="button" class="ci-side-all${!selectedKey ? ' active' : ''}" data-ci-select=""${!selectedKey ? ' aria-current="page"' : ''}>
        <span class="ci-all-icon" aria-hidden="true">✦</span>
        <span class="ci-side-text">
          <span class="ci-side-name">CI 全景图（All）</span>
          <span class="ci-side-meta">全景运行日历 + 触发依赖拓扑</span>
        </span>
      </button>
      ${activeItems.length ? `<div class="ci-side-group-label"><span>活跃 Workflows</span><span>${activeItems.length}</span></div><div class="ci-side-list">${activeItems.map(renderItem).join('')}</div>` : ''}
      ${otherItems.length ? `<div class="ci-side-group-label"><span>可复用 / 已停用</span><span>${otherItems.length}</span></div><div class="ci-side-list">${otherItems.map(renderItem).join('')}</div>` : ''}
      ${removedSection}
      ${!activeItems.length && !otherItems.length && !filteredRemoved.length ? '<div class="empty small">没有匹配的 Workflow</div>' : ''}
    `;

    return `
      <div class="ci-mobile-bar">
        <button type="button" class="ci-mobile-toggle" data-ci-mobile-drawer aria-expanded="${CI_STATE.mobileDrawerOpen}" aria-controls="ci-sidebar-panel">
          <span class="ci-mobile-current"><span class="muted small">当前视图</span><strong>${esc(currentLabel)}</strong></span>
          <span class="ci-mobile-caret">Workflows (${liveCount}) ${CI_STATE.mobileDrawerOpen ? '▲' : '▾'}</span>
        </button>
      </div>
      <aside id="ci-sidebar-panel" class="ci-sidebar${CI_STATE.mobileDrawerOpen ? ' open' : ''}" aria-label="Workflow 导航">
        ${inner}
      </aside>
    `;
  }

  // --------------------------------------------------------------- alert strip
  function renderAlertStrip(ciData) {
    const catalog = ciData.catalog || [];
    const byKey = new Map(catalog.map((w) => [w.key, w]));
    const sum = ciData.summary || {};

    const activeWfs = catalog.filter((w) => w.state === 'active' && !w.reusable_only);
    const gateWfs = activeWfs.filter((w) => w.required_gate);
    const gateBad = gateWfs.filter((w) => (w.default_branch_streak?.failure_streak || 0) > 0 || (w.schedule_status?.overdue && hasDeclaredSchedule(w)));
    const coreSchedWfs = activeWfs.filter((w) => !w.required_gate && hasDeclaredSchedule(w) && !isMaintenanceWorkflow(w));
    const coreSchedBad = coreSchedWfs.filter((w) => (w.default_branch_streak?.failure_streak || 0) > 0 || (w.schedule_status?.overdue && hasDeclaredSchedule(w)));

    // Keep only valid active-workflow alerts (exclude all non-active states including disabled_inactivity and phantom schedule_overdue).
    const alerts = (ciData.alerts || [])
      .filter((a) => {
        if (a.type === 'disabled_inactivity') return false;
        const wf = byKey.get(a.workflow_key);
        if (wf && wf.state !== 'active') return false;
        if (a.type === 'schedule_overdue' && wf && !hasDeclaredSchedule(wf)) return false;
        return true;
      })
      .map((a) => ({ ...a, _tier: classifyAlertTier(a, byKey.get(a.workflow_key)) }))
      .sort((a, b) => (
        (ALERT_TIER_ORDER[a._tier] ?? 9) - (ALERT_TIER_ORDER[b._tier] ?? 9)
        || (a.severity === 'critical' ? 0 : 1) - (b.severity === 'critical' ? 0 : 1)
        || (b.streak || 0) - (a.streak || 0)
        || String(a.workflow_name || '').localeCompare(String(b.workflow_name || ''))
      ));

    const byTier = { gate: [], scheduled: [], other: [] };
    for (const a of alerts) {
      (byTier[a._tier] || byTier.other).push(a);
    }

    const healthPills = [];
    healthPills.push(`<span class="ci-health-pill neutral">活跃 ${n(activeWfs.length)}</span>`);
    if (gateWfs.length > 0) {
      healthPills.push(gateBad.length
        ? `<span class="ci-health-pill ${gateBad.some((w) => (w.default_branch_streak?.failure_streak || 0) > 0) ? 'bad' : 'warn'}">主干门禁 ${gateBad.length}/${gateWfs.length} 异常</span>`
        : `<span class="ci-health-pill good">主干门禁 ${gateWfs.length}/${gateWfs.length} 正常</span>`);
    } else {
      healthPills.push(`<span class="ci-health-pill muted"${tip('未读取到分支保护或 GitHub Rulesets 的必过检查配置')}>门禁未识别</span>`);
    }
    if (coreSchedWfs.length > 0) {
      healthPills.push(coreSchedBad.length
        ? `<span class="ci-health-pill ${coreSchedBad.some((w) => (w.default_branch_streak?.failure_streak || 0) > 0) ? 'bad' : 'warn'}">核心定时 ${coreSchedBad.length}/${coreSchedWfs.length} 异常</span>`
        : `<span class="ci-health-pill good">核心定时 ${coreSchedWfs.length}/${coreSchedWfs.length} 正常</span>`);
    }

    const metaRight = `<span class="ci-alert-meta">${sum.yaml_count ? `${n(sum.yaml_count)} 个 YAML 定义 · ` : ''}近 30 天 ${n(sum.runs_30d || 0)} 次运行${sum.yaml_parse_errors ? ` · <span class="ci-mini-tag warn"${tip((sum.yaml_error_files || []).map((f) => `${f.path}: ${f.error}`).join('\n'))}>${sum.yaml_parse_errors} 个 YAML 解析异常</span>` : ''}</span>`;

    if (!alerts.length) {
      return `<div class="ci-alert-strip ok" role="region" aria-label="CI 状态摘要">
        <div class="ci-alert-head">
          <div class="ci-alert-left">
            <span class="ci-dot good" aria-hidden="true"></span>
            <strong>全部 ${n(activeWfs.length || sum.active_workflows || 0)} 个活跃 Workflow 状态正常</strong>
            <div class="ci-health-pills">${healthPills.join('')}</div>
          </div>
          ${metaRight}
        </div>
      </div>`;
    }

    const renderAlertBtn = (a) => {
      if (a.type === 'branch_streak') {
        const jobsText = a.failing_jobs?.length ? ` · ${esc(a.failing_jobs.slice(0, 2).join('、'))}` : '';
        return `<button type="button" class="ci-alert-item" data-ci-select="${esc(a.workflow_key)}">
          <span class="ci-mini-tag bad">主干连败</span>
          <strong>${esc(a.workflow_name)}</strong>
          <span class="muted">(${esc(a.branch)}) ${a.streak >= 2 ? `连败 ${a.streak} 次` : '最近失败'}${jobsText}</span>
        </button>`;
      }
      if (a.type === 'disabled_inactivity') {
        return `<button type="button" class="ci-alert-item" data-ci-select="${esc(a.workflow_key)}">
          <span class="ci-mini-tag warn">自动停用</span>
          <strong>${esc(a.workflow_name)}</strong>
          <span class="muted">(${esc(a.reason || '60 天无触发暂停')})</span>
        </button>`;
      }
      return `<button type="button" class="ci-alert-item" data-ci-select="${esc(a.workflow_key)}">
        <span class="ci-mini-tag warn">定时逾期</span>
        <strong>${esc(a.workflow_name)}</strong>
        <span class="muted">(${a.hours_since_last_run != null ? `已 ${Math.round(a.hours_since_last_run)}h 未运行` : '尚未触发'})</span>
      </button>`;
    };

    const tierRows = ['gate', 'scheduled', 'other']
      .filter((t) => byTier[t].length > 0)
      .map((t) => {
        const list = byTier[t];
        const meta = ALERT_TIER_META[t];
        const limit = t === 'other' && !CI_STATE.alertOtherExpanded ? 4 : 12;
        const shown = list.slice(0, limit);
        const hiddenCount = list.length - shown.length;
        const moreBtn = t === 'other' && list.length > 4
          ? `<button type="button" class="ci-alert-more-btn" data-ci-alert-other-toggle aria-expanded="${CI_STATE.alertOtherExpanded}">${CI_STATE.alertOtherExpanded ? '收起' : `展开其余 ${hiddenCount} 项`}</button>`
          : (hiddenCount > 0 ? `<span class="muted small">另有 ${hiddenCount} 项</span>` : '');
        return `<div class="ci-alert-tier tier-${t}" data-alert-tier="${t}">
          <span class="ci-alert-tier-label tone-${meta.tone}">${esc(meta.label)} (${list.length})</span>
          <div class="ci-alert-list">${shown.map(renderAlertBtn).join('')}${moreBtn}</div>
        </div>`;
      })
      .join('');

    const hasSevereTier = byTier.gate.length > 0 || byTier.scheduled.length > 0;
    return `<div class="ci-alert-strip has-alerts${hasSevereTier ? '' : ' tone-warn-only'}" role="region" aria-label="CI 异常聚焦">
      <div class="ci-alert-head">
        <div class="ci-alert-left">
          <span class="ci-dot ${hasSevereTier ? 'bad' : 'warn'}" aria-hidden="true"></span>
          <span class="ci-alert-title">CI 异常 (${alerts.length})</span>
          <div class="ci-health-pills">${healthPills.join('')}</div>
        </div>
        ${metaRight}
      </div>
      <div class="ci-alert-tiers">${tierRows}</div>
    </div>`;
  }

  // ------------------------------------------------ health overview & CI list
  // Snapshots from collectors with the fixed health rules (#238) carry `overview`, `problems` and per-CI
  // `daily_30d` / `scenario` / `trigger_text`; older snapshots keep the alert strip and calendar.
  const SCENARIO_META = {
    pr_all: { label: '提 PR 时每次都跑', tone: 'blue' },
    pr_path: { label: '提 PR 时改到相关路径才跑', tone: 'blue' },
    pr_event: { label: 'PR 评审 / 标签事件', tone: 'purple' },
    downstream: { label: '上游 CI 完成后连锁运行', tone: 'teal' },
    push: { label: '推送 / 合入后', tone: 'green' },
    schedule: { label: '定时运行（含被定时流程派发的）', tone: 'amber' },
    manual: { label: '手动 / 被其他流程调用', tone: 'slate' },
    other: { label: '其他事件', tone: 'slate' },
    branch_only: { label: '只在分支上出现过（默认分支没有 YAML）', tone: 'slate' },
    dynamic: { label: 'GitHub 托管的动态流程', tone: 'slate' },
    idle: { label: '近 30 天没运行过', tone: 'slate' },
    disabled: { label: '已停用', tone: 'slate' },
    removed: { label: '已删除', tone: 'slate' },
    reusable: { label: '仅供调用的可复用流程', tone: 'slate' },
  };
  const MAIN_SCENARIOS = ['pr_all', 'pr_path', 'pr_event', 'downstream', 'push', 'schedule', 'manual', 'other'];
  const FOLDED_SCENARIOS = ['branch_only', 'dynamic', 'idle', 'disabled', 'removed', 'reusable'];
  const PROBLEM_TYPE_LABEL = {
    stuck: '卡住', failure_streak: '连续失败', schedule_missed: '定时没跑', queue_degraded: '排队恶化', low_success: '成功率低', slow: '变慢',
  };
  const SEVERITY_META = {
    critical: { label: '严重', tone: 'bad' },
    warn: { label: '关注', tone: 'warn' },
    info: { label: '提醒', tone: 'slate' },
  };
  const TIER_LABEL = { gate: '主干门禁', scheduled: '核心定时回归', capacity: '容量排队', other: '其他 CI', maintenance: '维护任务' };
  const LIST_DAYS = 14;
  const SH_OFFSET_MS = 8 * 3600_000;
  const SH_WD_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const HM_ROW_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

  function poolTone(poolKey) {
    const lower = String(poolKey || '').toLowerCase();
    if (!lower || lower === 'unknown' || lower === '__other__') return 'neutral';
    if (/(?:gpu|cuda|npu|tpu|rocm)/.test(lower)) return 'purple';
    if (lower.includes('self-hosted')) return 'blue';
    return 'neutral';
  }

  function renderPoolPill(poolKey, label) {
    const text = label || (poolKey === '__other__' ? '其他标签池' : poolKey === 'unknown' ? '未标注' : poolKey || '未标注');
    return `<span class="ci-pool-pill tone-${poolTone(poolKey)}">${esc(text)}</span>`;
  }

  function fmtHours(hours) {
    if (hours == null || !Number.isFinite(Number(hours))) return '—';
    const v = Number(hours);
    return `${v.toFixed(1)} h`;
  }

  function fmtQueueDur(seconds) {
    if (seconds == null || !Number.isFinite(Number(seconds))) return '—';
    const s = Math.max(0, Math.round(Number(seconds)));
    if (s < 60) return `${s}s`;
    if (s < 3600) {
      const m = Math.floor(s / 60);
      const rem = s % 60;
      return rem > 0 ? `${m}m ${String(rem).padStart(2, '0')}s` : `${m}m`;
    }
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return m > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${h}h`;
  }

  function shParts(ms) {
    const d = new Date(ms + SH_OFFSET_MS);
    return {
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      wd: SH_WD_LABELS[d.getUTCDay()],
      mmdd: `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`,
      hhmm: `${String(d.getUTCHours()).padStart(2, '0')}:00`,
    };
  }

  function heatmapLevel(cell) {
    if (!cell) return 0;
    const p90 = cell[0];
    const maxQ = cell[1] || 0;
    if ((p90 != null && p90 >= 300) || maxQ >= 8) return 4;
    if ((p90 != null && p90 >= 120) || maxQ >= 4) return 3;
    if ((p90 != null && p90 >= 30) || maxQ >= 2) return 2;
    if ((p90 != null && p90 > 0) || maxQ >= 1 || (cell[3] || 0) > 0) return 1;
    return 0;
  }

  function hasHealthModel(ciData) {
    return Boolean(ciData?.overview && Array.isArray(ciData.problems));
  }

  // Signed change against the previous period; `lowerIsBetter` flips the tone.
  function deltaHtml(cur, prev, { unit = '', lowerIsBetter = false, digits = 0, complete = true, ratio = false, neutral = false } = {}) {
    if (cur == null || prev == null || !complete) return '';
    const diff = ratio ? (prev ? ((cur - prev) / prev) * 100 : null) : cur - prev;
    if (diff == null || !Number.isFinite(diff)) return '';
    const shown = Math.abs(diff) < 10 ** -digits / 2 ? 0 : diff;
    if (!shown) return '<span class="ci-delta flat">与上期持平</span>';
    const better = lowerIsBetter ? shown < 0 : shown > 0;
    const text = `${shown > 0 ? '+' : '−'}${Math.abs(shown).toFixed(digits)}${ratio ? '%' : unit}`;
    return `<span class="ci-delta ${neutral ? 'flat' : better ? 'good' : 'bad'}">${shown > 0 ? '↑' : '↓'} ${text}</span>`;
  }

  function renderHealthOverview(ciData) {
    const ov = ciData.overview;
    const winKey = CI_STATE.overviewWindow === '7d' ? '7d' : '30d';
    const win = ov.windows?.[winKey] || {};
    const cur = win.current || {};
    const prev = win.previous || {};
    const days = win.days || (winKey === '7d' ? 7 : 30);
    const prevOk = Boolean(prev.complete);
    const counts = ov.problems || {};
    const winBtns = [['7d', '近 7 天'], ['30d', '近 30 天']].map(([id, label]) =>
      `<button type="button" class="${winKey === id ? 'on' : ''}" data-ci-owin="${id}" aria-pressed="${winKey === id}">${label}</button>`).join('');
    const noResult = cur.total ? Math.round(((cur.cancelled || 0) + (cur.skipped || 0)) * 1000 / cur.total) / 10 : null;
    const prevNoResult = prev.total ? Math.round(((prev.cancelled || 0) + (prev.skipped || 0)) * 1000 / prev.total) / 10 : null;
    const urgent = (counts.critical || 0) + (counts.warn || 0);
    const queueDegradedCount = (ciData.problems || []).filter((p) => p.type === 'queue_degraded').length;
    const queueProbSuffix = queueDegradedCount ? `（含 ${n(queueDegradedCount)} 项排队恶化）` : '';
    const tiles = [
      {
        label: '运行次数', value: n(cur.total), tone: '',
        foot: `日均 ${n(cur.total ? Math.round(cur.total / days) : 0)} · ${n(cur.workflows_ran || 0)} 个 CI 跑过`,
        delta: deltaHtml(cur.total, prev.total, { complete: prevOk, ratio: true, neutral: true }),
      },
      {
        label: '成功率', value: pct(cur.success_rate), tone: rateTone(cur.success_rate),
        foot: `失败 ${n(cur.failure || 0)} 次 · 不含取消/跳过`,
        delta: deltaHtml(cur.success_rate, prev.success_rate, { unit: ' 点', digits: 1, complete: prevOk }),
      },
      {
        label: '取消 / 跳过', value: noResult == null ? '—' : `${noResult}%`, tone: '',
        foot: `取消 ${n(cur.cancelled || 0)} · 跳过 ${n(cur.skipped || 0)}`,
        delta: deltaHtml(noResult, prevNoResult, { unit: ' 点', digits: 1, complete: prevOk, lowerIsBetter: true }),
      },
      {
        label: '单次耗时 P50 / P90', value: `${compactDur(cur.median_duration_s)} <small>/ ${compactDur(cur.p90_duration_s)}</small>`, tone: '',
        foot: '成功运行，从开始到结束',
        delta: deltaHtml(cur.median_duration_s, prev.median_duration_s, { complete: prevOk, ratio: true, lowerIsBetter: true }),
      },
      {
        label: 'PR 等 CI 时长 P50 / P90', value: cur.pr_wait_samples ? `${compactDur(cur.pr_wait_p50_s)} <small>/ ${compactDur(cur.pr_wait_p90_s)}</small>` : '—', tone: '',
        foot: cur.pr_wait_samples ? `${n(cur.pr_wait_samples)} 个 PR 提交，首个运行创建到最后一个结束` : '窗口内没有已跑完的 PR 提交',
        delta: deltaHtml(cur.pr_wait_p50_s, prev.pr_wait_p50_s, { complete: prevOk && cur.pr_wait_samples && prev.pr_wait_samples, ratio: true, lowerIsBetter: true }),
      },
      {
        label: '需要处理的问题', value: n(urgent), tone: counts.critical ? 'bad' : urgent ? 'warn' : 'good',
        footHtml: `${esc(`严重 ${n(counts.critical || 0)} · 关注 ${n(counts.warn || 0)}`)}${queueProbSuffix ? `<span class="nowrap">${esc(queueProbSuffix)}</span>` : ''}${counts.info ? esc(` · 维护提醒 ${n(counts.info)}`) : ''}`,
        delta: '',
      },
    ];
    const tileHtml = tiles.map((t) => `<div class="tile ${t.tone}"><div class="label">${esc(t.label)}</div><div class="value num">${t.value}${t.delta}</div><div class="foot">${t.footHtml ?? esc(t.foot)}</div></div>`).join('');
    const prevNote = prevOk ? `变化与前 ${days} 天比较` : `前 ${days} 天的记录不完整，不显示变化`;
    // YAML files that fail to parse belong to no CI row, so they are named here.
    const sum = ciData.summary || {};
    const badFiles = (sum.yaml_error_files || []).map((f) => f.path).filter(Boolean);
    const yamlNote = sum.yaml_parse_errors
      ? `<p class="ci-health-note"><span class="ci-mini-tag warn"${tip((sum.yaml_error_files || []).map((f) => `${f.path}: ${f.error}`).join('\n'))}>${n(sum.yaml_parse_errors)} 个 YAML 解析异常</span> ${esc(badFiles.slice(0, 3).join('、'))}${badFiles.length > 3 ? ` 等 ${n(badFiles.length)} 个` : ''}</p>`
      : '';
    return `<section class="card ci-health-card" aria-label="CI 健康概览" data-testid="ci-health-overview">
      <div class="ci-card-head">
        <div class="ci-card-title-wrap">
          <h3>CI 健康概览</h3>
          <span class="sub">${esc(prevNote)} · 数据按全部运行统计</span>
        </div>
        <div class="seg small-seg" role="group" aria-label="统计窗口">${winBtns}</div>
      </div>
      <p class="ci-health-summary ${counts.critical ? 'bad' : urgent ? 'warn' : 'good'}">${esc(win.summary_text || '')}</p>
      <div class="tiles ci-health-tiles">${tileHtml}</div>${yamlNote}
    </section>`;
  }

  function renderProblemList(ciData) {
    const problems = ciData.problems || [];
    if (!problems.length) {
      return `<section class="card ci-problem-card" aria-label="需要关注" data-testid="ci-problem-list">
        <div class="ci-card-head"><div class="ci-card-title-wrap"><h3>需要关注</h3></div></div>
        <div class="ci-problem-empty"><span class="ci-dot good" aria-hidden="true"></span>没有卡住、连续失败、定时没跑、排队恶化、成功率低或变慢的 CI。</div>
      </section>`;
    }
    const rows = problems.map((p) => {
      const sev = SEVERITY_META[p.severity] || SEVERITY_META.warn;
      const isPoolProblem = p.type === 'queue_degraded' && !p.workflow_key && p.runner_pool;
      const titleHtml = isPoolProblem
        ? `<span class="ci-problem-pool-head"><strong>Runner 池</strong>${renderPoolPill(p.runner_pool, p.runner_pool_label || p.runner_pool)}</span>`
        : `<button type="button" class="ci-inline-link" data-ci-select="${esc(p.workflow_key)}">${esc(p.workflow_name)}</button>${p.context ? `<span class="muted">${esc(p.context)}</span>` : ''}`;
      let actionHtml = '';
      if (p.runner_pool && p.type === 'queue_degraded') {
        actionHtml = `<button type="button" class="ci-problem-link ci-locate-btn" data-ci-locate-pool="${esc(p.runner_pool)}">定位资源池 ↓</button>`;
      } else if (safeHttps(p.url)) {
        actionHtml = extLink(p.url, '最近运行 ↗', ' class="ci-problem-link"');
      } else if (p.workflow_key) {
        actionHtml = `<button type="button" class="ci-problem-link ci-locate-btn" data-ci-select="${esc(p.workflow_key)}">查看详情 →</button>`;
      }
      return `<li class="ci-problem sev-${esc(p.severity)}" data-problem-type="${esc(p.type)}">
        <span class="ci-mini-tag ${sev.tone}">${esc(sev.label)}</span>
        <span class="ci-problem-type">${esc(PROBLEM_TYPE_LABEL[p.type] || p.type)}</span>
        <span class="ci-problem-main">
          <span class="ci-problem-title">${titleHtml}<span class="ci-problem-tier">${esc(TIER_LABEL[p.tier] || '')}</span></span>
          <span class="ci-problem-text">${esc(p.text)}</span>
        </span>
        ${actionHtml}
      </li>`;
    }).join('');
    return `<section class="card ci-problem-card" aria-label="需要关注" data-testid="ci-problem-list">
      <div class="ci-card-head">
        <div class="ci-card-title-wrap"><h3>需要关注（${problems.length}）</h3><span class="sub">按主干门禁、核心定时回归、容量排队与其他任务排序；每条写出依据</span></div>
      </div>
      <ul class="ci-problem-list">${rows}</ul>
    </section>`;
  }

  // -------------------------------------- concurrency & queue monitoring (#ci)
  function renderCapacityTimelineSvg(winDoc, view, poolLabel) {
    const timeline = Array.isArray(view?.timeline) ? view.timeline : [];
    const axisStartMs = Date.parse(winDoc?.axis_start || '');
    const stepS = Number(winDoc?.step_s) || 3600;
    const stepMs = stepS * 1000;
    if (!timeline.length || !Number.isFinite(axisStartMs)) {
      return '<div class="empty small">当前窗口内没有扫描线采样点</div>';
    }

    const W = 680, H = 224, left = 36, right = 14, top = 16, bottom = 28;
    const plotW = W - left - right;
    const plotH = H - top - bottom;
    const count = timeline.length;

    let maxVal = 0;
    let peakIdx = -1;
    let peakScore = -1;
    for (let i = 0; i < count; i += 1) {
      const [c = 0, q = 0] = timeline[i] || [];
      if (c > maxVal) maxVal = c;
      if (q > maxVal) maxVal = q;
      const score = c * 1000 + q;
      if ((c > 0 || q > 0) && score > peakScore) {
        peakScore = score;
        peakIdx = i;
      }
    }

    if (maxVal === 0) {
      return '<div class="empty small">所选时间窗与资源池内暂无并发运行或排队记录</div>';
    }

    const rawStep = maxVal / 3;
    const pow10 = 10 ** Math.floor(Math.log10(Math.max(1, rawStep)));
    const yStep = [1, 2, 5, 10].map((m) => m * pow10).find((v) => v >= rawStep) || Math.ceil(rawStep);
    const yMax = Math.max(yStep * 3, Math.ceil(maxVal / yStep) * yStep);
    const yAt = (v) => top + (1 - v / yMax) * plotH;
    const colW = plotW / count;
    const cx = (i) => (count > 1 ? left + (i + 0.5) * colW : left + plotW / 2);
    const barW = Math.max(2, Math.min(8, colW * 0.62));

    // Horizontal gridlines & Y ticks
    const gridLines = [];
    for (let v = 0; v <= yMax; v += yStep) {
      const y = yAt(v).toFixed(1);
      gridLines.push(
        `<line class="${v === 0 ? 'ci-cap-axis-base' : 'ci-cap-axis-grid'}" x1="${left}" x2="${W - right}" y1="${y}" y2="${y}"></line>`
        + `<text class="trend-tick" x="${left - 6}" y="${(yAt(v) + 3.5).toFixed(1)}" text-anchor="end">${esc(n(v))}</text>`
      );
    }

    // X-axis ticks aligned to Asia/Shanghai days
    const xTicks = [];
    const seenDays = new Map();
    const lastDayStr = shParts(axisStartMs + (count - 1) * stepMs).mmdd;
    for (let i = 0; i < count; i += 1) {
      const info = shParts(axisStartMs + i * stepMs);
      if (!seenDays.has(info.mmdd)) seenDays.set(info.mmdd, { first: i, last: i, info });
      else seenDays.get(info.mmdd).last = i;
    }
    const dayEntries = [...seenDays.values()];
    const dayEvery = Math.max(1, Math.ceil(dayEntries.length / 7));
    let shownTickPos = 0;
    dayEntries.forEach((entry, idx) => {
      if (idx % dayEvery !== 0 && idx !== dayEntries.length - 1) return;
      const midIdx = (entry.first + entry.last) / 2;
      const tx = left + (midIdx + 0.5) * colW;
      const label = winDoc.days <= 7
        ? `${entry.info.mmdd} ${entry.info.mmdd === lastDayStr ? '今天' : entry.info.wd}`
        : entry.info.mmdd;
      const isLast = idx === dayEntries.length - 1;
      const altCls = !isLast && shownTickPos % 2 === 1 ? ' ci-cap-xtick-alt' : '';
      shownTickPos += 1;
      xTicks.push(`<text class="trend-tick${altCls}" x="${tx.toFixed(1)}" y="${H - 6}" text-anchor="middle">${esc(label)}</text>`);
    });

    // Concurrency area + polyline & Queue bars
    const linePts = timeline.map((pt, i) => `${cx(i).toFixed(1)},${yAt(pt?.[0] || 0).toFixed(1)}`);
    const baseY = yAt(0).toFixed(1);
    const areaPts = `${cx(0).toFixed(1)},${baseY} ${linePts.join(' ')} ${cx(count - 1).toFixed(1)},${baseY}`;
    const areaSvg = count > 1
      ? `<polygon class="ci-cap-area" points="${areaPts}"></polygon><polyline class="ci-cap-line" points="${linePts.join(' ')}"></polyline>`
      : `<circle class="ci-cap-peak-dot" cx="${cx(0).toFixed(1)}" cy="${yAt(timeline[0]?.[0] || 0).toFixed(1)}" r="4"></circle>`;

    const bars = [];
    const hits = [];
    for (let i = 0; i < count; i += 1) {
      const [c = 0, q = 0, p90 = null] = timeline[i] || [];
      if (q > 0) {
        const y = yAt(q);
        const h = Math.max(2, yAt(0) - y);
        bars.push(`<rect class="ci-cap-qbar" x="${(cx(i) - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5"></rect>`);
      }
      const startInfo = shParts(axisStartMs + i * stepMs);
      const endInfo = shParts(axisStartMs + (i + 1) * stepMs);
      const span = `${startInfo.mmdd} ${startInfo.wd} ${startInfo.hhmm}–${endInfo.hhmm}（Asia/Shanghai）`;
      const tipText = [
        span,
        `并发运行峰值：${n(c)} Job`,
        `排队积压峰值：${n(q)} Job`,
        p90 != null ? `该时段排队 P90：${fmtQueueDur(p90)}` : '该时段无排队样本',
      ].join('\n');
      hits.push(`<rect class="sched-hit" x="${(left + i * colW).toFixed(1)}" y="${top}" width="${Math.max(2, colW).toFixed(1)}" height="${plotH}"${tip(tipText)}></rect>`);
    }

    // Peak callout badge positioned safely inside the SVG bounds
    let peakSvg = '';
    if (peakIdx >= 0) {
      const [pc = 0, pq = 0, pp90 = null] = timeline[peakIdx] || [];
      const px = cx(peakIdx);
      const py = yAt(Math.max(pc, pq));
      const pInfo = shParts(axisStartMs + peakIdx * stepMs);
      const callW = 204, callH = 42;
      let bx = px > left + plotW * 0.52 ? px - callW - 10 : px + 10;
      bx = Math.max(left + 4, Math.min(W - right - callW - 2, bx));
      let by = Math.max(top + 2, Math.min(top + plotH - callH - 6, py - 16));
      const line2 = `并发 ${n(pc)} · 排队 ${n(pq)}${pp90 != null ? ` · P90 ${fmtQueueDur(pp90)}` : ''}`;
      peakSvg = `<circle class="ci-cap-peak-dot" cx="${px.toFixed(1)}" cy="${yAt(pc).toFixed(1)}" r="3.8"></circle>
        <g class="ci-cap-callout" pointer-events="none">
          <rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${callW}" height="${callH}" rx="6"></rect>
          <text class="ci-cap-callout-t1" x="${(bx + 9).toFixed(1)}" y="${(by + 16).toFixed(1)}">${esc(`${pInfo.mmdd} ${pInfo.hhmm} 高峰`)}</text>
          <text class="ci-cap-callout-t2" x="${(bx + 9).toFixed(1)}" y="${(by + 33).toFixed(1)}">${esc(line2)}</text>
        </g>`;
    }

    const peakSummaryText = peakIdx >= 0
      ? `，最高并发 ${n(timeline[peakIdx]?.[0] || 0)}、同时排队 ${n(timeline[peakIdx]?.[1] || 0)}`
      : '';
    return `<svg class="trend-svg ci-cap-svg" viewBox="0 0 ${W} ${H}" role="img" tabindex="0" aria-label="${esc(`${poolLabel} 并发峰值与排队积压趋势${peakSummaryText}`)}">
      ${gridLines.join('')}
      ${areaSvg}
      <g class="ci-cap-qbars">${bars.join('')}</g>
      ${peakSvg}
      ${xTicks.join('')}
      <g class="ci-cap-hits">${hits.join('')}</g>
    </svg>`;
  }

  function renderCapacityHeatmap(view) {
    const hm = Array.isArray(view?.heatmap) ? view.heatmap : [];
    const rowsHtml = HM_ROW_LABELS.map((wdLabel, wd) => {
      const row = Array.isArray(hm[wd]) ? hm[wd] : [];
      const cells = Array.from({ length: 24 }, (_, hr) => {
        const cell = row[hr] || null;
        const lvl = heatmapLevel(cell);
        const hStart = String(hr).padStart(2, '0');
        const hEnd = String((hr + 1) % 24).padStart(2, '0');
        const tipLines = [`${wdLabel} ${hStart}:00–${hEnd}:00（Asia/Shanghai）`];
        if (cell) {
          tipLines.push(`排队 P90：${cell[0] != null ? dur(cell[0]) : '—'}`);
          tipLines.push(`最高同时排队：${n(cell[1] || 0)} · 并发峰值：${n(cell[2] || 0)}`);
          tipLines.push(`排队样本：${n(cell[3] || 0)} 个 Job`);
        } else {
          tipLines.push('该时段暂无运行/排队记录');
        }
        return `<span class="ci-hm-cell hm-${lvl}"${tip(tipLines.join('\n'))}></span>`;
      }).join('');
      return `<div class="ci-hm-row"><span class="ci-hm-wd">${wdLabel}</span><div class="ci-hm-cells">${cells}</div></div>`;
    }).join('');

    const hourTicks = [0, 3, 6, 9, 12, 15, 18, 21, 23].map((h) => {
      if (h === 0) return '<span class="ci-hm-tick is-start">0</span>';
      if (h === 23) return '<span class="ci-hm-tick is-end">23</span>';
      return `<span class="ci-hm-tick" style="grid-column:${h + 1}">${h}</span>`;
    }).join('');

    const hmLabel = `24 小时排队拥堵分布热力图，高发时段：${view?.peak_summary || '暂未发现明显集中拥堵时段'}`;
    return `<div class="ci-hm-wrap">
      <div class="ci-hm-matrix" role="img" tabindex="0" aria-label="${esc(hmLabel)}">${rowsHtml}</div>
      <div class="ci-hm-axis"><span class="ci-hm-wd"></span><div class="ci-hm-ticks">${hourTicks}</div></div>
      <div class="ci-hm-foot">
        <span class="ci-hm-peak-summary">高发时段：<strong>${esc(view?.peak_summary || '暂未发现明显集中拥堵时段')}</strong></span>
        <span class="ci-hm-legend">无 <i class="ci-hm-sw hm-0"></i><i class="ci-hm-sw hm-1"></i><i class="ci-hm-sw hm-2"></i><i class="ci-hm-sw hm-3"></i><i class="ci-hm-sw hm-4"></i> &gt;5m</span>
      </div>
    </div>`;
  }

  function renderCapacityMonitor(ciData) {
    const cap = ciData?.capacity;
    if (!cap || typeof cap !== 'object' || !cap.windows) return '';

    const winKey = CI_STATE.overviewWindow === '7d' ? '7d' : '30d';
    const winDoc = cap.windows[winKey] || cap.windows['30d'] || cap.windows['7d'];
    if (!winDoc || !winDoc.all) return '';
    const days = winDoc.days || (winKey === '7d' ? 7 : 30);
    const backfilling = winKey === '7d' ? (cap.backfilling_runs_7d || 0) : (cap.backfilling_runs_30d || 0);

    // Graceful degradation when historical runs predate DETAILS_VERSION = 6 and no job timestamps are backfilled yet.
    if (!cap.has_job_timestamps && backfilling > 0 && !(cap.queued_now_total > 0)) {
      return `<section class="card ci-cap-card" id="ci-capacity-monitor" aria-label="并发与排队监控" data-testid="ci-capacity-monitor">
        <div class="ci-card-head">
          <div class="ci-card-title-wrap">
            <h3>并发与排队监控</h3>
            <span class="sub">基于 Job 精确时间戳扫描线还原 · 仅按 Runner 标签池聚合</span>
          </div>
        </div>
        <div class="ci-cap-backfill" data-testid="ci-capacity-backfilling">
          <span class="ci-dot warn" aria-hidden="true"></span>
          <div>
            <strong>历史 Job 排队时间戳与 Runner 标签正在平滑增量回填中</strong>
            <div class="muted small">近 ${days} 天尚有 ${n(backfilling)} 次历史运行待回填（每轮采集按配额自动补齐）；回填完成后将自动展示并发峰值曲线、7×24 拥堵热力图与 Runner 标签池拆解。</div>
          </div>
        </div>
      </section>`;
    }

    const pools = Array.isArray(cap.pools) ? cap.pools : [];
    let selectedPool = CI_STATE.capacityPool || 'all';
    if (selectedPool !== 'all' && !winDoc.by_pool?.[selectedPool]) {
      selectedPool = 'all';
      CI_STATE.capacityPool = 'all';
    }
    const view = selectedPool === 'all' ? winDoc.all : (winDoc.by_pool?.[selectedPool] || winDoc.all);
    const summary = view.summary || {};
    const prevOk = Boolean(winDoc.prev_complete);
    const activePoolMeta = selectedPool === 'all' ? null : pools.find((p) => p.key === selectedPool);
    const activePoolLabel = activePoolMeta?.label || (selectedPool === 'all' ? '全部资源池' : selectedPool);

    // Runner pool segmented filter
    const poolButtons = [
      `<button type="button" class="${selectedPool === 'all' ? 'on' : ''}" data-ci-cap-pool="all" aria-pressed="${selectedPool === 'all'}">全部资源池${pools.length ? ` (${pools.length})` : ''}</button>`,
      ...pools.map((p) => `<button type="button" class="${selectedPool === p.key ? 'on' : ''}" data-ci-cap-pool="${esc(p.key)}" aria-pressed="${selectedPool === p.key}">${esc(p.label)}</button>`),
    ].join('');

    // 5 KPI tiles
    const p90Delta = deltaHtml(summary.queue_p90_s, summary.prev_queue_p90_s, {
      complete: prevOk && (summary.queue_samples || 0) > 0 && (summary.prev_queue_samples || 0) > 0,
      ratio: true,
      lowerIsBetter: true,
    });
    const longQDelta = deltaHtml(summary.long_queue_pct, summary.prev_long_queue_pct, {
      unit: ' 点',
      digits: 1,
      complete: prevOk && (summary.queue_samples || 0) > 0 && (summary.prev_queue_samples || 0) > 0,
      lowerIsBetter: true,
    });
    const longQTone = summary.long_queue_pct == null ? '' : summary.long_queue_pct >= 25 ? 'bad' : summary.long_queue_pct >= 12 ? 'warn' : '';
    const snapAgo = cap.generated_at ? ago(cap.generated_at) : '最近快照';
    const curWaitFoot = (summary.current_queued || 0) > 0 && summary.current_max_wait_s != null
      ? `截至 ${snapAgo} · 最长已排 ${fmtQueueDur(summary.current_max_wait_s)}`
      : `截至 ${snapAgo} · 当前无排队`;
    const logicalParts = [
      `concurrency 抢占取消 ${n(summary.concurrency_cancelled || 0)}`,
      `审批等待 ${n(summary.approval_waiting || 0)}`,
    ];
    if (summary.concurrency_pending) logicalParts.push(`并发组排队 ${n(summary.concurrency_pending)}`);

    const kpiTilesHtml = `<div class="tiles ci-cap-tiles">
      <div class="tile${(summary.current_queued || 0) > 0 ? ' ci-cap-tile-queued' : ''}">
        <div class="label"><span>当前快照负载</span>${(summary.current_queued || 0) > 0 ? '<span class="ci-mini-tag warn">有排队</span>' : ''}</div>
        <div class="value num">${n(summary.current_running || 0)}<small class="ci-cap-unit">运行</small><span class="ci-cap-dot-sep">·</span><span class="${(summary.current_queued || 0) > 0 ? 'ci-cap-q-num' : ''}">${n(summary.current_queued || 0)}</span><small class="ci-cap-unit">排队</small></div>
        <div class="foot">${esc(curWaitFoot)}</div>
      </div>
      <div class="tile">
        <div class="label"><span>Job 排队 P50 / P90</span></div>
        <div class="value num">${summary.queue_p50_s != null ? `${esc(fmtQueueDur(summary.queue_p50_s))} <small>/ ${esc(fmtQueueDur(summary.queue_p90_s))}</small>` : '—'}${p90Delta}</div>
        <div class="foot">从 Job 入队到 Runner 接单（不含跳过）</div>
      </div>
      <div class="tile ${longQTone}">
        <div class="label"><span>长排队占比（&gt; 2m）</span></div>
        <div class="value num">${pct(summary.long_queue_pct)}${longQDelta}</div>
        <div class="foot">${n(summary.long_queue_count || 0)} 个 Job 等待超过 2 分钟</div>
      </div>
      <div class="tile">
        <div class="label"><span>Job 并发峰值</span></div>
        <div class="value num">${n(summary.peak_concurrency || 0)} <small>P95 ${n(summary.p95_concurrency || 0)}</small></div>
        <div class="foot">最高同时排队积压 ${n(summary.peak_queued || 0)} 个 Job</div>
      </div>
      <div class="tile">
        <div class="label"><span>并发组等待 / 取消</span></div>
        <div class="value num">${n(summary.logical_wait_total || 0)} <small>次</small></div>
        <div class="foot">${esc(logicalParts.join(' · '))}</div>
      </div>
    </div>`;

    // Queued-now strip
    const allQueuedNow = Array.isArray(cap.queued_now) ? cap.queued_now : [];
    const visibleQueued = selectedPool === 'all'
      ? allQueuedNow
      : allQueuedNow.filter((item) => item.pool === selectedPool);
    const queuedTotal = selectedPool === 'all' ? (cap.queued_now_total || visibleQueued.length) : (summary.current_queued || visibleQueued.length);
    let queuedStripHtml = '';
    if (visibleQueued.length > 0) {
      const previewItems = visibleQueued.slice(0, 3).map((item) => {
        const nameText = `${item.workflow_name} / ${item.job_name}`;
        const linkInner = `${renderPoolPill(item.pool, item.pool_label)} <span class="ci-qnow-name">${esc(nameText)}</span> <strong class="ci-qnow-wait num">${esc(fmtQueueDur(item.wait_s))}</strong>`;
        return `<span class="ci-qnow-chip">${extLink(item.url, linkInner, ' class="ci-qnow-link"')}</span>`;
      }).join('');
      const canExpand = visibleQueued.length > 3;
      const expanded = Boolean(CI_STATE.capacityQueuedOpen && canExpand);
      const toggleBtn = canExpand
        ? `<button type="button" class="ci-qnow-toggle" data-ci-cap-queued-toggle aria-expanded="${expanded}">${expanded ? '收起 ▴' : `展开全部 ${n(queuedTotal)} 项 ▾`}</button>`
        : '';
      const detailTable = expanded
        ? `<div class="table-wrap ci-qnow-detail-wrap"><table class="ci-qnow-table"><thead><tr><th>Workflow / Job</th><th>Runner 标签池</th><th class="num">已排队时长</th><th>入队时间</th></tr></thead><tbody>${visibleQueued.map((item) => `<tr>
            <td class="ci-m-head"><button type="button" class="ci-inline-link" data-ci-select="${esc(item.workflow_key)}">${esc(item.workflow_name)}</button> <span class="muted">·</span> ${extLink(item.url, esc(item.job_name))}</td>
            <td data-label="Runner 池">${renderPoolPill(item.pool, item.pool_label)}</td>
            <td class="num nowrap" data-label="已排队时长"><strong class="ci-qnow-wait">${esc(fmtQueueDur(item.wait_s))}</strong></td>
            <td class="nowrap muted" data-label="入队时间"${tip(fmtDate(item.created_at))}>${ago(item.created_at)}</td>
          </tr>`).join('')}</tbody></table>${queuedTotal > visibleQueued.length ? `<div class="muted small ci-qnow-cap-note">当前仅展示等待最久的前 ${n(visibleQueued.length)} / ${n(queuedTotal)} 项</div>` : ''}</div>`
        : '';
      queuedStripHtml = `<div class="ci-cap-queued-strip" data-testid="ci-capacity-queued-now">
        <div class="ci-qnow-bar">
          <span class="ci-qnow-label">当前排队中（${n(queuedTotal)} 个 Job）：</span>
          <div class="ci-qnow-list">${previewItems}</div>
          ${toggleBtn}
        </div>
        ${detailTable}
      </div>`;
    }

    // Middle two-column charts
    const stepLabel = winDoc.step_s === 3600 ? '按小时扫描线' : `按 ${Math.round((winDoc.step_s || 21600) / 3600)} 小时扫描线`;
    const filterPill = selectedPool !== 'all'
      ? ` ${renderPoolPill(selectedPool, activePoolLabel)} <button type="button" class="ci-cap-clear-pool" data-ci-cap-pool="all">恢复全部</button>`
      : '';
    const chartsHtml = `<div class="ci-cap-charts">
      <div class="ci-cap-subcard">
        <div class="ci-cap-subhead">
          <div class="ci-cap-subtitle-wrap">
            <h4>并发峰值与排队积压趋势（${esc(stepLabel)}）${filterPill}</h4>
            <span class="sub">同一时间轴共享纵轴（Job 个数）：蓝线为同时运行峰值，橙柱为同时排队峰值</span>
          </div>
          <div class="ci-cap-legend">
            <span><i class="ci-cap-lg-line"></i>并发运行峰值</span>
            <span><i class="ci-cap-lg-bar"></i>排队积压峰值</span>
          </div>
        </div>
        <div class="ci-cap-chart-scroll">${renderCapacityTimelineSvg(winDoc, view, activePoolLabel)}</div>
      </div>
      <div class="ci-cap-subcard">
        <div class="ci-cap-subhead">
          <div class="ci-cap-subtitle-wrap">
            <h4>24 小时排队拥堵分布（${esc(cap.zone || 'Asia/Shanghai')}）</h4>
            <span class="sub">按「星期 × 小时」着色，快速定位 Cron 撞车与 PR 高峰</span>
          </div>
        </div>
        ${renderCapacityHeatmap(view)}
      </div>
    </div>`;

    // Bottom left: Runner pool breakdown table
    const poolRows = Array.isArray(winDoc.pool_rows) ? winDoc.pool_rows : [];
    const poolTableBody = poolRows.length
      ? poolRows.map((r) => {
          const isSel = selectedPool === r.pool;
          const loadTone = r.current_queued > 0 ? (r.current_queued >= 3 || (r.queue_p90_s || 0) >= 300 ? 'bad' : 'warn') : r.current_running > 0 ? 'good' : 'neutral';
          const p90Cls = (r.queue_p90_s || 0) >= 300 ? 'bad-text' : (r.queue_p90_s || 0) >= 120 ? 'ci-warn-ink-text' : '';
          const longCls = (r.long_queue_pct || 0) >= 30 ? 'bad-text' : (r.long_queue_pct || 0) >= 15 ? 'ci-warn-ink-text' : '';
          return `<tr class="ci-cap-pool-row${isSel ? ' is-selected' : ''}" data-ci-cap-pool-row="${esc(r.pool)}" role="button" tabindex="0" aria-pressed="${isSel}">
            <td class="ci-m-head">${renderPoolPill(r.pool, r.label)}</td>
            <td class="nowrap" data-label="当前负载"><span class="ci-load-pill tone-${loadTone}">${n(r.current_running || 0)} 跑 / ${n(r.current_queued || 0)} 排</span></td>
            <td class="num" data-label="并发峰值"><strong>${n(r.peak_concurrency || 0)}</strong></td>
            <td class="num nowrap" data-label="排队 P50 / P90">${r.queue_p50_s != null ? `${esc(fmtQueueDur(r.queue_p50_s))} / <strong class="${p90Cls}">${esc(fmtQueueDur(r.queue_p90_s))}</strong>` : '<span class="muted">—</span>'}</td>
            <td class="num nowrap" data-label="&gt;2m 占比"><span class="${longCls}">${pct(r.long_queue_pct)}</span></td>
            <td class="num nowrap" data-label="总机时">${esc(fmtHours(r.runner_hours))}</td>
          </tr>`;
        }).join('')
      : '<tr><td colspan="6" class="empty small">暂无 Runner 标签池样本</td></tr>';

    // Bottom right: Top Workflow/Job leaderboard
    const topSort = CI_STATE.capacityTopSort === 'hours' ? 'hours' : 'queue';
    const topItems = topSort === 'hours'
      ? (Array.isArray(winDoc.top_by_hours) ? winDoc.top_by_hours : [])
      : (Array.isArray(winDoc.top_by_queue) ? winDoc.top_by_queue : []);
    const maxTopMetric = Math.max(
      1,
      ...topItems.map((item) => (topSort === 'hours' ? (item.runner_hours || 0) : (item.queue_p90_s || 0))),
    );
    const topRowsHtml = topItems.length
      ? topItems.map((item) => {
          const val = topSort === 'hours' ? (item.runner_hours || 0) : (item.queue_p90_s || 0);
          const ratioPct = Math.max(4, Math.min(100, Math.round((val / maxTopMetric) * 100)));
          const barTone = topSort === 'hours'
            ? 'blue'
            : (item.queue_p90_s || 0) >= 300 ? 'bad' : (item.queue_p90_s || 0) >= 120 ? 'warn' : 'good';
          const barEl = `<span class="ci-top-bar"><i class="tone-${barTone}" style="width:${ratioPct}%"></i></span>`;
          const queueCell = topSort === 'queue'
            ? `<span class="ci-top-metric">${barEl}<strong>${esc(fmtQueueDur(item.queue_p90_s))}</strong></span>`
            : `<span>${esc(fmtQueueDur(item.queue_p90_s))}</span>`;
          const hoursCell = topSort === 'hours'
            ? `<span class="ci-top-metric">${barEl}<strong>${esc(fmtHours(item.runner_hours))}</strong></span>`
            : `<span>${esc(fmtHours(item.runner_hours))}</span>`;
          return `<tr class="ci-cap-top-row">
            <td class="ci-m-head"><button type="button" class="ci-top-wf-btn" data-ci-select="${esc(item.workflow_key)}"><strong>${esc(item.workflow_name)}</strong> <span class="muted">·</span> <span class="ci-top-job">${esc(item.job_name)}</span></button></td>
            <td data-label="Runner 池">${renderPoolPill(item.pool, item.pool_label)}</td>
            <td class="num nowrap" data-label="排队 P90">${queueCell}</td>
            <td class="num nowrap" data-label="总机时">${hoursCell}</td>
          </tr>`;
        }).join('')
      : '<tr><td colspan="4" class="empty small">暂无可排序的 Job 样本</td></tr>';

    const topSortBtns = [['queue', '按排队 P90'], ['hours', '按总机时']].map(([id, label]) =>
      `<button type="button" class="${topSort === id ? 'on' : ''}" data-ci-cap-top-sort="${id}" aria-pressed="${topSort === id}">${label}</button>`
    ).join('');

    const tablesHtml = `<div class="ci-cap-tables">
      <div class="ci-cap-subcard">
        <div class="ci-cap-subhead">
          <div class="ci-cap-subtitle-wrap">
            <h4>按 Runner 标签池拆解</h4>
            <span class="sub">点击任意池子可联动过滤上方曲线与热力图</span>
          </div>
        </div>
        <div class="table-wrap">
          <table class="ci-cap-table ci-cap-pools-table" data-testid="ci-capacity-pools-table">
            <thead><tr>
              <th>Runner 标签池</th>
              <th>当前负载</th>
              <th class="num">并发峰值</th>
              <th class="num">排队 P50 / P90</th>
              <th class="num">&gt;2m 占比</th>
              <th class="num">总机时</th>
            </tr></thead>
            <tbody>${poolTableBody}</tbody>
          </table>
        </div>
      </div>
      <div class="ci-cap-subcard">
        <div class="ci-cap-subhead">
          <div class="ci-cap-subtitle-wrap">
            <h4>排队与机时消耗 Top 榜</h4>
            <span class="sub">点击直达单 Workflow 详情</span>
          </div>
          <div class="seg small-seg" role="group" aria-label="Top 榜排序">${topSortBtns}</div>
        </div>
        <div class="table-wrap">
          <table class="ci-cap-table ci-cap-top-table" data-testid="ci-capacity-top-table">
            <thead><tr>
              <th>Workflow / Job</th>
              <th>Runner 池</th>
              <th class="num">排队 P90</th>
              <th class="num">总机时</th>
            </tr></thead>
            <tbody>${topRowsHtml}</tbody>
          </table>
        </div>
      </div>
    </div>`;

    const backfillNote = backfilling > 0 ? `，另有 ${n(backfilling)} 次历史运行回填中` : '';
    const partialBackfillBanner = backfilling > 0
      ? `<div class="ci-cap-backfill is-partial" data-testid="ci-capacity-backfilling-partial">
          <span class="ci-dot warn" aria-hidden="true"></span>
          <span>近 ${days} 天尚有 <strong>${n(backfilling)}</strong> 次历史运行正在按配额平滑回填 Job 时间戳与 Runner 标签，当前下方指标为已回填样本的阶段性统计。</span>
        </div>`
      : '';
    return `<section class="card ci-cap-card" id="ci-capacity-monitor" aria-label="并发与排队监控" data-testid="ci-capacity-monitor">
      <div class="ci-card-head">
        <div class="ci-card-title-wrap">
          <h3>并发与排队监控</h3>
          <span class="sub">基于 Job 精确时间戳扫描线还原（近 ${days} 天 · 覆盖 ${n(summary.jobs_total || 0)} 个 Job${backfillNote}）· 仅按 Runner 标签池聚合</span>
        </div>
        ${pools.length ? `<div class="seg small-seg ci-cap-pool-seg" role="group" aria-label="按 Runner 标签池筛选">${poolButtons}</div>` : ''}
      </div>
      ${partialBackfillBanner}
      ${kpiTilesHtml}
      ${queuedStripHtml}
      ${chartsHtml}
      ${tablesHtml}
    </section>`;
  }

  // One cell per day, coloured by the day's failure share among runs with a result.
  function dayCellClass(day) {
    if (!day || !day.total) return 'none';
    const decided = (day.success || 0) + (day.failure || 0);
    if (!decided) return (day.waiting || 0) && !(day.cancelled || day.skipped) ? 'waiting' : 'noresult';
    const share = (day.failure || 0) / decided;
    if (share >= 0.5) return 'f4';
    if (share >= 0.2) return 'f3';
    if (share >= 0.05) return 'f2';
    return 'f1';
  }

  function renderDailyStrip(wf, calendarDays) {
    const daily = Array.isArray(wf.daily_30d) ? wf.daily_30d : [];
    const start = Math.max(0, calendarDays.length - LIST_DAYS);
    const cells = calendarDays.slice(start).map((d, i) => {
      if (!d.collected) return `<span class="ci-day uncollected"${tip(`${dayLabel(d.date)} 未采集`)}></span>`;
      const day = daily[start + i] || { total: 0 };
      const cls = dayCellClass(day);
      const lines = [`${dayLabel(d.date)} · ${day.total ? `${n(day.total)} 次` : '当天没跑'}`];
      if (day.total) {
        lines.push(`成功 ${n(day.success || 0)} · 失败 ${n(day.failure || 0)}`);
        if (day.cancelled || day.skipped) lines.push(`取消 ${n(day.cancelled || 0)} · 跳过 ${n(day.skipped || 0)}`);
        if (day.waiting) lines.push(`排队/运行中 ${n(day.waiting)}`);
        if (day.p50_s != null) lines.push(`成功耗时 P50 ${dur(day.p50_s)}`);
      }
      return `<span class="ci-day ${cls}"${tip(lines.join('\n'))} aria-label="${esc(lines.join('，'))}"></span>`;
    }).join('');
    return `<div class="ci-day-strip" style="--ci-list-days:${Math.min(LIST_DAYS, calendarDays.length)}">${cells}</div>`;
  }

  function listRowHtml(wf, problemTypes) {
    const s = wf.stats_30d || {};
    const trg = wf.trigger_text || { main: [], extra: [] };
    const decided = (s.success || 0) + (s.failure || 0);
    const noResultPct = s.total ? Math.round(((s.cancelled || 0) + (s.skipped || 0)) * 100 / s.total) : 0;
    const types = problemTypes.get(wf.key) || [];
    const last = wf.last_run;
    const lastState = last ? (last.status !== 'completed' ? last.status : last.conclusion) : null;
    const lastTone = last ? runOutcome(last) : 'none';
    const badges = [
      wf.required_gate ? '<span class="ci-mini-tag purple">门禁</span>' : '',
      ...types.map((t) => `<span class="ci-mini-tag ${t === 'slow' || t === 'schedule_missed' || t === 'low_success' ? 'warn' : 'bad'}">${esc(PROBLEM_TYPE_LABEL[t] || t)}</span>`),
      wf.parse_error ? '<span class="ci-mini-tag warn">YAML 解析异常</span>' : '',
    ].join('');
    const mainTrg = trg.main.length ? trg.main.map(esc).join('；') : '<span class="muted">—</span>';
    const extraTrg = trg.extra.map((x) => `<span class="ci-trg-extra">${esc(x)}</span>`).join('');
    const slow = types.includes('slow');
    return `<tr class="ci-list-row${types.length ? ' has-problem' : ''}" data-wf-key="${esc(wf.key)}">
      <th scope="row" class="ci-list-name">
        <div class="ci-list-title"><button type="button" class="ci-wf-name-btn" data-ci-select="${esc(wf.key)}">${esc(wf.name)}</button>${badges}</div>
        ${wf.job_summary ? `<div class="ci-list-jobs"${tip(wf.job_summary)}>${esc(wf.job_summary)}</div>` : ''}
      </th>
      <td class="ci-list-trigger" data-label="触发"><div class="ci-trg-main">${mainTrg}</div>${extraTrg ? `<div class="ci-trg-extras">${extraTrg}</div>` : ''}</td>
      <td class="ci-list-days" data-label="近 ${LIST_DAYS} 天">${renderDailyStrip(wf, CI_STATE.context?.ciData?.calendar_days || [])}</td>
      <td class="num" data-label="30 天运行">${n(s.total || 0)}</td>
      <td class="num" data-label="成功率"><span class="${rateTone(s.success_rate)}-text">${pct(s.success_rate)}</span><div class="sub">${n(decided)} 次有结论${noResultPct > 30 ? ` · 取消/跳过 ${noResultPct}%` : ''}</div></td>
      <td class="num nowrap" data-label="P50 / P90">${compactDur(s.median_duration_s)} / ${compactDur(s.p90_duration_s)}${slow ? `<span class="ci-slow-arrow"${tip('近 7 天 P50 比前 7 天明显变慢')}>↑</span>` : ''}</td>
      <td class="nowrap" data-label="最近一次">${last ? `${extLink(last.url, esc(CONCLUSION_NAME[lastState] || lastState || '—'), ` class="ci-last ${lastTone}"`)}<div class="sub"${tip(fmtDate(last.created_at))}>${ago(last.created_at)}</div>` : '<span class="muted">—</span>'}</td>
    </tr>`;
  }

  function renderCiList(ciData) {
    const catalog = ciData.catalog || [];
    const q = CI_STATE.listQuery.trim().toLowerCase();
    const problemTypes = new Map();
    for (const p of ciData.problems || []) {
      if (!problemTypes.has(p.workflow_key)) problemTypes.set(p.workflow_key, []);
      if (!problemTypes.get(p.workflow_key).includes(p.type)) problemTypes.get(p.workflow_key).push(p.type);
    }
    const matches = (w) => {
      if (CI_STATE.listProblemsOnly && !problemTypes.has(w.key)) return false;
      if (q && !`${w.name || ''} ${w.filename || ''} ${w.path || ''}`.toLowerCase().includes(q)) return false;
      return true;
    };
    const byScenario = new Map();
    for (const w of catalog) {
      const sc = SCENARIO_META[w.scenario] ? w.scenario : 'other';
      if (!byScenario.has(sc)) byScenario.set(sc, []);
      byScenario.get(sc).push(w);
    }
    const sortRows = (rows) => rows.slice().sort((a, b) => (
      (problemTypes.has(b.key) ? 1 : 0) - (problemTypes.has(a.key) ? 1 : 0)
      || Number(Boolean(b.required_gate)) - Number(Boolean(a.required_gate))
      || (b.stats_30d?.total || 0) - (a.stats_30d?.total || 0)
      || String(a.name).localeCompare(String(b.name))
    ));
    const colCount = 7;
    const groupHtml = (sc, rows, { folded = false } = {}) => {
      const shown = sortRows(rows.filter(matches));
      if (!shown.length) return '';
      const meta = SCENARIO_META[sc];
      const bad = rows.filter((w) => problemTypes.has(w.key)).length;
      const status = folded ? '' : bad ? `<span class="bad-text">${bad} 个有问题</span>` : '<span class="good-text">全部正常</span>';
      return `<tr class="ci-group-row tone-${meta.tone}" data-scenario="${esc(sc)}">
        <th colspan="${colCount}" scope="colgroup"><div class="ci-group-head"><span class="ci-group-bar"></span><strong>${esc(meta.label)}</strong><span class="muted">${shown.length} 个</span>${status}</div></th>
      </tr>${shown.map((w) => listRowHtml(w, problemTypes)).join('')}`;
    };
    const mainBody = MAIN_SCENARIOS.map((sc) => groupHtml(sc, byScenario.get(sc) || [])).join('');
    const foldedCount = FOLDED_SCENARIOS.reduce((sum, sc) => sum + (byScenario.get(sc) || []).filter(matches).length, 0);
    const foldedOpen = CI_STATE.listFoldedOpen || Boolean(q);
    const foldedBody = foldedOpen ? FOLDED_SCENARIOS.map((sc) => groupHtml(sc, byScenario.get(sc) || [], { folded: true })).join('') : '';
    const foldedToggle = foldedCount
      ? `<tr class="ci-folded-row"><td colspan="${colCount}"><button type="button" class="btn small" data-ci-folded-toggle aria-expanded="${foldedOpen}">${foldedOpen ? '收起' : '展开'}分支临时、动态、30 天未运行、已停用、已删除和仅供调用的 CI（${foldedCount}）</button></td></tr>`
      : '';
    const empty = !mainBody && !foldedCount
      ? `<tr><td colspan="${colCount}" class="empty">${catalog.length ? '没有匹配的 CI' : '当前仓库尚未采集到任何 GitHub Actions Workflow 或运行记录。'}</td></tr>`
      : '';
    const days = ciData.calendar_days || [];
    const listDays = days.slice(Math.max(0, days.length - LIST_DAYS));
    const dayRange = listDays.length ? `${dayLabel(listDays[0].date)}–${dayLabel(listDays[listDays.length - 1].date)}` : '';
    return `<section class="card ci-list-card" aria-label="CI 清单" data-testid="ci-list">
      <div class="ci-card-head">
        <div class="ci-card-title-wrap"><h3>CI 清单</h3><span class="sub">按触发场景分组 · 点名称看单个 CI 详情</span></div>
        ${renderListTools(true)}
      </div>
      <div class="ci-list-scroll">
        <table class="ci-list-table">
          <thead><tr>
            <th scope="col">CI · 做什么</th>
            <th scope="col">触发条件</th>
            <th scope="col">近 ${LIST_DAYS} 天每日结果<div class="sub">${esc(dayRange)}</div></th>
            <th scope="col" class="num">运行次数<div class="sub">30 天</div></th>
            <th scope="col" class="num">成功率</th>
            <th scope="col" class="num">耗时 P50 / P90</th>
            <th scope="col">最近一次</th>
          </tr></thead>
          <tbody>${mainBody}${foldedToggle}${foldedBody}${empty}</tbody>
        </table>
      </div>
      <div class="ci-cal-foot">
        <div class="ci-legend">
          <span><i class="ci-day f1"></i>失败 &lt;5%</span>
          <span><i class="ci-day f2"></i>5–20%</span>
          <span><i class="ci-day f3"></i>20–50%</span>
          <span><i class="ci-day f4"></i>≥50%</span>
          <span><i class="ci-day noresult"></i>只有取消/跳过</span>
          <span><i class="ci-day waiting"></i>一直排队/等待</span>
          <span><i class="ci-day none"></i>当天没跑</span>
        </div>
        <span class="muted small">失败率 = 失败 ÷（成功 + 失败）</span>
      </div>
    </section>`;
  }

  // Search, problems-only and the calendar switch, shared by the list and calendar views.
  function renderListTools(withSearch) {
    return `<div class="ci-list-tools">
      ${withSearch ? `<input type="search" data-ci-list-search placeholder="搜索名称或 .yml 文件名…" value="${esc(CI_STATE.listQuery)}" aria-label="搜索 CI">
      <label class="ci-check"><input type="checkbox" data-ci-problems-only${CI_STATE.listProblemsOnly ? ' checked' : ''}> 只看有问题</label>` : ''}
      <button type="button" class="btn small" data-ci-list-view="${CI_STATE.listView === 'calendar' ? 'list' : 'calendar'}" aria-pressed="${CI_STATE.listView === 'calendar'}">${CI_STATE.listView === 'calendar' ? '返回 CI 清单' : '日历视图'}</button>
    </div>`;
  }

  // ------------------------------------------------------------- SVG topology
  function renderTopologyCard(ciData) {
    const topo = ciData.topology || {};
    const filter = CI_STATE.topoFilter;
    const allWfNodes = topo.workflow_nodes || [];
    const activeCount = (ciData.catalog || []).filter((w) => w.state === 'active' && !w.reusable_only).length;
    const catalogByKey = new Map((ciData.catalog || []).map((w) => [w.key, w]));
    const isTopoNodeScheduled = (w) => {
      const cat = catalogByKey.get(w.key);
      return cat ? hasDeclaredSchedule(cat) : Boolean(w.is_scheduled);
    };
    const focusCount = allWfNodes.filter((w) => w.required_gate || isTopoNodeScheduled(w) || w.failure_streak > 0).length;

    const filterDefs = [
      ['all', '全部'],
      ...(activeCount > LARGE_REPO_TOPO_THRESHOLD || focusCount > 0 ? [['focus', '门禁与定时']] : []),
      ['gate_main', '门禁与主干'],
      ['scheduled', '定时任务'],
    ];
    const filterBtns = filterDefs.map(([id, label]) =>
      `<button type="button" class="${filter === id ? 'on' : ''}" data-ci-topo-filter="${id}" aria-pressed="${filter === id}">${label}</button>`
    ).join('');

    const listTarget = hasHealthModel(ciData) && CI_STATE.listView !== 'calendar' ? '清单' : '日历';
    // Always rendered in full: the card has no fold, only the filter buttons.
    return `<section class="card ci-topo-card" aria-label="触发与依赖全景图">
      <div class="ci-card-head">
        <div class="ci-card-title-wrap">
          <h3>触发与依赖全景图</h3>
          <span class="sub">展示「触发方式 → CI → 复用/下游」关系，与上方${listTarget === '清单' ? '清单' : '运行日历'}双向联动高亮</span>
        </div>
        <div class="ci-card-actions">
          <div class="seg small-seg" role="group" aria-label="拓扑筛选">${filterBtns}</div>
        </div>
      </div>
      <div class="ci-topo-scroll">${renderTopologySvg(topo, filter, catalogByKey, listTarget)}</div>
    </section>`;
  }

  function renderTopologySvg(topo, filter, catalogByKey = new Map(), listTarget = '日历') {
    const allWfNodes = topo.workflow_nodes || [];
    const allTriggerGroups = topo.trigger_groups || [];
    const allReusable = topo.reusable_nodes || [];
    const allDownstream = topo.downstream_nodes || [];
    const disabledSummary = topo.disabled_summary || [];
    const allEdges = topo.edges || [];

    const nodeIsScheduled = (w) => {
      const cat = catalogByKey.get(w.key);
      return cat ? hasDeclaredSchedule(cat) : Boolean(w.is_scheduled);
    };
    let wfNodes = allWfNodes;
    if (filter === 'focus') {
      wfNodes = allWfNodes.filter((w) => w.required_gate || nodeIsScheduled(w) || w.failure_streak > 0);
    } else if (filter === 'gate_main') {
      wfNodes = allWfNodes.filter((w) => w.required_gate || w.failure_streak > 0 || w.primary_group === 'pr_mq' || w.primary_group === 'push_release');
    } else if (filter === 'scheduled') {
      wfNodes = allWfNodes.filter(nodeIsScheduled);
    }

    const wfIds = new Set(wfNodes.map((w) => w.id));
    const triggerGroups = allTriggerGroups.filter((g) => g.workflow_keys.some((k) => wfIds.has(`wf:${k}`)));
    const trgIds = new Set(triggerGroups.map((g) => g.id));

    const connectedCol3 = new Set(
      allEdges.filter((e) => (e.kind === 'workflow_call' || e.kind === 'workflow_run') && wfIds.has(e.from)).map((e) => e.to)
    );
    const reusableNodes = filter === 'all' ? allReusable : allReusable.filter((r) => connectedCol3.has(r.id));
    const downstreamNodes = filter === 'all' ? allDownstream : allDownstream.filter((d) => connectedCol3.has(d.id));
    const showDisabled = filter === 'all' && disabledSummary.length > 0;
    const hasCol3 = reusableNodes.length > 0 || downstreamNodes.length > 0 || showDisabled;

    if (!wfNodes.length && !reusableNodes.length && !downstreamNodes.length && !showDisabled) {
      return '<div class="empty">当前筛选条件下没有可展示的 Workflow 拓扑节点</div>';
    }

    const W = 1120;
    const col1X = 12, col1W = hasCol3 ? 214 : 264;
    const col2X = hasCol3 ? 308 : 360, col2W = hasCol3 ? 484 : 748;
    const col3X = 876, col3W = 232;
    const startY = 36;

    const wfH = wfNodes.length > 16 ? 34 : wfNodes.length > 10 ? 40 : 46;
    const wfGap = wfNodes.length > 16 ? 5 : wfNodes.length > 10 ? 7 : 10;
    const pos = new Map();

    wfNodes.forEach((w, idx) => {
      const y = startY + idx * (wfH + wfGap);
      pos.set(w.id, { x: col2X, y, w: col2W, h: wfH, cy: y + wfH / 2, node: w });
    });
    const col2Bottom = wfNodes.length ? startY + wfNodes.length * (wfH + wfGap) - wfGap : startY + 56;

    // Position Column 1 trigger groups centered relative to their target workflows without overlapping.
    const trgH = 54, trgGap = 12;
    let cursor1 = startY;
    triggerGroups.forEach((g) => {
      const targets = g.workflow_keys.map((k) => pos.get(`wf:${k}`)).filter(Boolean);
      const idealCenter = targets.length
        ? targets.reduce((sum, t) => sum + t.cy, 0) / targets.length
        : cursor1 + trgH / 2;
      const y = Math.max(cursor1, Math.round(idealCenter - trgH / 2));
      pos.set(g.id, { x: col1X, y, w: col1W, h: trgH, cy: y + trgH / 2, node: g });
      cursor1 = y + trgH + trgGap;
    });
    const col1Bottom = triggerGroups.length ? cursor1 - trgGap : startY;

    // Position Column 3 nodes (reusable -> downstream -> disabled summary).
    let cursor3 = startY;
    reusableNodes.forEach((r) => {
      const h = 64;
      pos.set(r.id, { x: col3X, y: cursor3, w: col3W, h, cy: cursor3 + h / 2, node: r });
      cursor3 += h + 10;
    });
    downstreamNodes.forEach((d) => {
      const h = 70;
      pos.set(d.id, { x: col3X, y: cursor3, w: col3W, h, cy: cursor3 + h / 2, node: d });
      cursor3 += h + 10;
    });
    let disabledBox = null;
    if (showDisabled) {
      const h = 42;
      const y = Math.max(cursor3, col2Bottom - h);
      disabledBox = { x: col3X, y, w: col3W, h };
      cursor3 = y + h + 10;
    }
    const col3Bottom = hasCol3 ? Math.max(startY, cursor3 - 10) : startY;
    const H = Math.max(col1Bottom, col2Bottom, col3Bottom, 130) + 16;

    // Build visible edges.
    const edges = allEdges.filter((e) => {
      if (e.kind === 'trigger') return trgIds.has(e.from) && wfIds.has(e.to);
      return pos.has(e.from) && pos.has(e.to);
    });

    const edgeColor = (tone) => ({
      pr: '#2a78d6',
      push: '#1baf7a',
      schedule: '#d97706',
      other: '#64748b',
      call: '#2a78d6',
      run: '#0f766e',
    }[tone] || '#64748b');

    const edgePaths = [];
    const labelSpecs = [];
    const placedLabelYs = new Map(); // group by x-bucket to prevent label collision

    const pickLabelY = (bucket, desiredY) => {
      const used = placedLabelYs.get(bucket) || [];
      let y = desiredY;
      for (let tries = 0; tries < 8; tries += 1) {
        if (!used.some((u) => Math.abs(u - y) < 20)) break;
        y += tries % 2 === 0 ? 18 : -18;
      }
      y = Math.max(startY + 8, Math.min(H - 14, y));
      used.push(y);
      placedLabelYs.set(bucket, used);
      return y;
    };

    // Deduplicate trigger edge labels per trigger group so lines stay ultra clean.
    const triggerLabelEmitted = new Set();
    const callLabelEmitted = new Set();

    for (const e of edges) {
      const src = pos.get(e.from), dst = pos.get(e.to);
      if (!src || !dst) continue;
      const x1 = src.x + src.w;
      const y1 = src.cy;
      const x2 = dst.x;
      const y2 = dst.cy;
      const mx = Math.round((x1 + x2) / 2);
      const dPath = `M${x1},${y1.toFixed(1)} C${mx},${y1.toFixed(1)} ${mx},${y2.toFixed(1)} ${x2},${y2.toFixed(1)}`;
      const isFailEdge = dst.node?.failure_streak > 0 && e.kind === 'trigger';
      const stroke = isFailEdge ? '#d03b3b' : edgeColor(e.tone);
      const dash = e.kind === 'workflow_call' ? ' stroke-dasharray="5 3"' : '';
      const marker = e.kind === 'workflow_call' ? 'url(#topo-arrow-call)' : isFailEdge ? 'url(#topo-arrow-bad)' : 'url(#topo-arrow)';
      edgePaths.push(`<path class="topo-edge" data-from="${esc(e.from)}" data-to="${esc(e.to)}" d="${dPath}" stroke="${stroke}"${dash} marker-end="${marker}"></path>`);

      if (e.kind === 'trigger' && e.label && !triggerLabelEmitted.has(e.from)) {
        triggerLabelEmitted.add(e.from);
        const ly = pickLabelY('gap1', (y1 + y2) / 2);
        labelSpecs.push({ x: mx, y: ly, text: clip(e.label, 16), tone: isFailEdge ? 'bad' : e.tone, from: e.from, to: e.to });
      } else if ((e.kind === 'workflow_call' || e.kind === 'workflow_run') && !callLabelEmitted.has(e.kind)) {
        callLabelEmitted.add(e.kind);
        const ly = pickLabelY('gap2', (y1 + y2) / 2);
        labelSpecs.push({ x: mx, y: ly, text: e.kind, tone: e.tone, from: e.from, to: e.to });
      }
    }

    const colHeaders = `
      <text class="topo-col-title" x="${col1X}" y="20">① 触发事件与分支声明</text>
      <text class="topo-col-title" x="${col2X}" y="20">② 仓库 Workflows（悬停或点击 → 日历同步定位展开）</text>
      ${hasCol3 ? `<text class="topo-col-title" x="${col3X}" y="20">③ 复用 / 下游联动</text>` : ''}
    `;

    const nodeEls = [];

    // Column 1: trigger groups
    for (const g of triggerGroups) {
      const b = pos.get(g.id);
      const accent = edgeColor(g.tone);
      const trgTip = `${g.label}\n${g.sub}\n点击定位关联 Workflow`;
      nodeEls.push(`<g class="topo-node topo-trigger" data-topo-node="${esc(g.id)}" data-trigger-keys="${esc(g.workflow_keys.join(','))}" role="button" tabindex="0" aria-label="${esc(`${g.label}：${g.sub}`)}"${tip(trgTip)}>
        <title>${esc(trgTip)}</title>
        <rect class="topo-box" x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="8"></rect>
        <rect x="${b.x}" y="${b.y}" width="4" height="${b.h}" rx="2" fill="${accent}"></rect>
        <text class="topo-title" x="${b.x + 13}" y="${b.y + 22}">${esc(clipWidth(g.label, hasCol3 ? 22 : 28))}</text>
        <text class="topo-sub" x="${b.x + 13}" y="${b.y + 40}">${esc(clipWidth(g.sub, hasCol3 ? 28 : 36))}</text>
      </g>`);
    }

    // Column 2: workflows
    for (const w of wfNodes) {
      const b = pos.get(w.id);
      const isExpanded = CI_STATE.expandedKeys.has(w.key);
      const hClass = `health-${healthTone(w.health)}`;
      const rightText = w.runs_30d > 0
        ? `${pct(w.success_rate)}${w.median_duration_s != null ? ` · ${compactDur(w.median_duration_s)}` : ''}`
        : '近 30 天未触发';
      const rightTone = w.runs_30d > 0 ? (w.failure_streak > 0 ? 'bad' : rateTone(w.success_rate)) : 'muted';
      const metaTags = [];
      if (w.required_gate) metaTags.push('门禁');
      if (w.failure_streak >= 2) metaTags.push(`连败×${w.failure_streak}`);
      else if (w.failure_streak === 1) metaTags.push('失败');
      const catEntry = catalogByKey.get(w.key);
      if (catEntry?.parse_error) metaTags.push('YAML 异常');
      if (isExpanded) metaTags.push('▼ 已展开');
      else if (w.subtitle) metaTags.push(w.subtitle);
      const midText = clipWidth(metaTags.join(' · '), hasCol3 ? 40 : 66);
      const nameUnits = hasCol3 ? 38 : 66;
      const wfTip = [
        w.name,
        catEntry?.path || null,
        `${rightText}${w.required_gate ? ' · 必过门禁' : ''}${w.failure_streak > 0 ? ` · 主干连败 ×${w.failure_streak}` : ''}`,
        w.subtitle || null,
        '点击定位上方日历并展开明细',
      ].filter(Boolean).join('\n');

      nodeEls.push(`<g class="topo-node topo-wf ${hClass}" data-topo-node="${esc(w.id)}" data-wf-key="${esc(w.key)}" role="button" tabindex="0" aria-label="${esc(`${w.name}，${rightText}，点击定位上方${listTarget}`)}"${tip(wfTip)}>
        <title>${esc(wfTip)}</title>
        <rect class="topo-box" x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="8"></rect>
        <circle class="topo-dot ${healthTone(w.health)}" cx="${b.x + 15}" cy="${b.cy}" r="4.5"></circle>
        <text class="topo-title" x="${b.x + 26}" y="${b.cy + (b.h >= 44 ? -3 : 4)}">${esc(clipWidth(w.name, nameUnits))}</text>
        ${b.h >= 44 && midText ? `<text class="topo-sub" x="${b.x + 26}" y="${b.cy + 14}">${esc(midText)}</text>` : ''}
        <text class="topo-metric tone-${rightTone}" x="${b.x + b.w - 12}" y="${b.cy + 4}" text-anchor="end">${esc(rightText)}</text>
      </g>`);
    }

    // Column 3: reusable workflows
    for (const r of reusableNodes) {
      const b = pos.get(r.id);
      const callerNames = (r.callers || []).map((c) => c.name);
      const callerText = callerNames.length
        ? `被 ${callerNames.slice(0, 2).join('、')}${callerNames.length > 2 ? ` 等 ${callerNames.length} 处` : ''} 复用`
        : '可复用子流';
      const rTip = `${r.name}${r.path ? `\n${r.path}` : ''}\nworkflow_call · ${callerNames.length ? `调用方：${callerNames.join('、')}` : '可复用子流'}\n点击查看详情`;
      nodeEls.push(`<g class="topo-node topo-reusable" data-topo-node="${esc(r.id)}" data-wf-key="${esc(r.key)}" data-ci-select="${esc(r.key)}" role="button" tabindex="0" aria-label="${esc(`${r.name}，workflow_call，${callerText}`)}"${tip(rTip)}>
        <title>${esc(rTip)}</title>
        <rect class="topo-box dashed" x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="8"></rect>
        <text class="topo-title" x="${b.x + 12}" y="${b.y + 21}">${esc(clipWidth(r.name, 26))}</text>
        <text class="topo-sub" x="${b.x + 12}" y="${b.y + 39}">${esc(clipWidth(`workflow_call · ${callerText}`, 31))}</text>
        <text class="topo-sub muted" x="${b.x + 12}" y="${b.y + 54}">子流程变更会影响上游</text>
      </g>`);
    }

    // Column 3: downstream workflow_run
    for (const d of downstreamNodes) {
      const b = pos.get(d.id);
      const upNames = (d.upstreams || []).map((u) => u.name);
      const upText = upNames.length ? `← ${upNames.slice(0, 2).join(' / ')}` : 'workflow_run';
      const rateStr = d.runs_30d ? `${pct(d.success_rate)} · 同日上下对齐` : '近 30 天未触发';
      const dTip = `${d.name}${d.path ? `\n${d.path}` : ''}\n上游触发：${upNames.join('、') || 'workflow_run'}\n${rateStr}`;
      nodeEls.push(`<g class="topo-node topo-downstream health-${healthTone(d.health)}" data-topo-node="${esc(d.id)}" data-wf-key="${esc(d.key)}" data-ci-select="${esc(d.key)}" role="button" tabindex="0" aria-label="${esc(`${d.name}，下游 workflow_run`)}"${tip(dTip)}>
        <title>${esc(dTip)}</title>
        <rect class="topo-box" x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="8"></rect>
        <circle class="topo-dot ${healthTone(d.health)}" cx="${b.x + 14}" cy="${b.y + 20}" r="4"></circle>
        <text class="topo-title" x="${b.x + 24}" y="${b.y + 24}">${esc(clipWidth(d.name, 24))}</text>
        <text class="topo-sub" x="${b.x + 12}" y="${b.y + 42}">${esc(clipWidth(upText, 31))}</text>
        <text class="topo-sub" x="${b.x + 12}" y="${b.y + 58}">${esc(clipWidth(rateStr, 31))}</text>
      </g>`);
    }

    // Column 3: disabled summary pill
    if (disabledBox) {
      const liveDisabled = disabledSummary.filter((d) => !REMOVED_SET.has(d.state));
      const shownList = liveDisabled.length ? liveDisabled : disabledSummary;
      const labelText = shownList.slice(0, 2).map((d) => `${d.name}(${d.state === 'disabled_inactivity' ? '自动' : REMOVED_SET.has(d.state) ? '移除' : '手动'})`).join(' · ')
        + (shownList.length > 2 ? ` 等 ${shownList.length} 个` : '');
      const disTip = `已停用 / 移除 Workflow（${disabledSummary.length} 个）：\n${disabledSummary.slice(0, 10).map((d) => `${d.name} (${STATE_LABEL[d.state] || d.state})`).join('\n')}${disabledSummary.length > 10 ? `\n… 另有 ${disabledSummary.length - 10} 个` : ''}`;
      nodeEls.push(`<g class="topo-node topo-disabled" data-ci-sfilter="all" role="button" tabindex="0" aria-label="${esc(`停用 Workflow：${labelText}`)}"${tip(disTip)}>
        <title>${esc(disTip)}</title>
        <rect class="topo-box warn-box" x="${disabledBox.x}" y="${disabledBox.y}" width="${disabledBox.w}" height="${disabledBox.h}" rx="8"></rect>
        <text class="topo-sub warn-ink" x="${disabledBox.x + 10}" y="${disabledBox.y + 25}">⚠ 停用：${esc(clipWidth(labelText, 28))}</text>
      </g>`);
    }

    // Top layer: crisp non-overlapping edge label pills.
    const labelEls = labelSpecs.map((lb) => {
      const tw = Math.min(112, Math.max(46, lb.text.length * 6.5 + 14));
      return `<g class="topo-label" data-from="${esc(lb.from)}" data-to="${esc(lb.to)}">
        <rect class="topo-label-bg tone-${esc(lb.tone)}" x="${(lb.x - tw / 2).toFixed(1)}" y="${(lb.y - 10).toFixed(1)}" width="${tw.toFixed(1)}" height="19" rx="9"></rect>
        <text class="topo-label-text" x="${lb.x.toFixed(1)}" y="${(lb.y + 3).toFixed(1)}" text-anchor="middle">${esc(lb.text)}</text>
      </g>`;
    });

    return `<svg class="ci-topo-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="CI 触发与依赖全景拓扑图">
      <defs>
        <marker id="topo-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" fill="#64748b"></path></marker>
        <marker id="topo-arrow-call" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" fill="#2a78d6"></path></marker>
        <marker id="topo-arrow-bad" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" fill="#d03b3b"></path></marker>
      </defs>
      ${colHeaders}
      <g class="topo-edges">${edgePaths.join('')}</g>
      <g class="topo-nodes">${nodeEls.join('')}</g>
      <g class="topo-edge-labels">${labelEls.join('')}</g>
    </svg>`;
  }

  // ------------------------------------------------------- panorama calendar
  // `dayStats` is the collector's exact count for the day (#237); the pills are only a sample of its runs.
  function renderDayCell(runs, day, zone, wfName, extraCount = 0, expandKey = null, dayStats = null) {
    if (!day.collected) {
      return `<td class="uncollected" aria-label="未采集"${tip(`${day.date} 未采集`)}></td>`;
    }
    if (!runs.length) return '<td></td>';

    const maxVisible = 2;
    const shown = runs.slice(0, maxVisible);
    const hidden = runs.slice(maxVisible);
    const moreCount = hidden.length + (extraCount || 0);

    const pills = shown.map((r) => {
      const outcome = runOutcome(r);
      const state = r.conclusion || r.status;
      const labelText = outcome === 'cancelled'
        ? '取消'
        : outcome === 'skipped'
          ? '跳过'
          : outcome === 'running'
          ? '运行中'
          : compactDur(r.duration_s);
      const failLine = r.failed_jobs?.length ? `\n失败 Job：${r.failed_jobs.join('、')}` : '';
      const detail = [
        `${wfName} · ${r.event || '未知事件'}`,
        `${CONCLUSION_NAME[state] || state || '未知'} · 耗时 ${dur(r.duration_s)} · 第 ${r.attempt || 1} 次尝试`,
        `分支 ${r.branch || '—'} · ${r.sha || '—'}`,
        `${day.date} ${r.time || ''}（${zone}）${failLine}`,
      ].join('\n');
      return extLink(r.url, esc(labelText), ` class="ci-pill ${outcome}" aria-label="${esc(detail)}"${tip(detail)}`);
    }).join('');

    const totals = dayStats?.total
      ? `当天共 ${n(dayStats.total)} 次：${[['success', '成功'], ['failure', '失败'], ['cancelled', '取消'], ['skipped', '跳过'], ['waiting', '未结束']]
        .filter(([k]) => dayStats[k]).map(([k, label]) => `${label} ${n(dayStats[k])}`).join(' · ')}\n`
      : '';
    const moreHtml = moreCount > 0
      ? `<span class="ci-pill-more" ${expandKey ? `data-ci-expand="${esc(expandKey)}"` : ''}${tip(`${totals}当天另有 ${moreCount} 次运行：\n${hidden.slice(0, 6).map((r) => `${r.time || ''} · ${CONCLUSION_NAME[r.conclusion || r.status] || r.conclusion || '未知'} · ${dur(r.duration_s)} (${r.branch || '—'})`).join('\n')}`)}>+${moreCount}</span>`
      : '';

    return `<td><div class="ci-cell-stack">${pills}${moreHtml}</div></td>`;
  }

  function renderPanoramaCalendar(ciData, line) {
    const catalog = ciData.catalog || [];
    const byKey = new Map(catalog.map((w) => [w.key, w]));
    const allDays = ciData.calendar_days || [];
    const zone = ciData.calendar_zone || 'Asia/Shanghai';
    const win = CI_STATE.dayWindow === 30 ? 30 : 12;
    const startIdx = Math.max(0, allDays.length - win);
    const days = allDays.slice(startIdx);
    const groupMode = CI_STATE.groupMode;

    const activeCatalog = catalog.filter((w) => w.state === 'active' && !w.reusable_only);
    const colCount = 1 + days.length;

    const groupSwitch = [
      ['trigger', '按触发方式分组'],
      ['branch', '按分支分组'],
      ['flat', '平铺全部 CI'],
    ].map(([id, label]) => `<button type="button" class="${groupMode === id ? 'on' : ''}" data-ci-group="${id}" aria-pressed="${groupMode === id}">${label}</button>`).join('');

    const winSwitch = [
      [12, '近 12 天'],
      [30, '近 30 天'],
    ].map(([val, label]) => `<button type="button" class="${win === val ? 'on' : ''}" data-ci-win="${val}" aria-pressed="${win === val}">${label}</button>`).join('');

    const alertWorkflowCount = activeCatalog.filter(hasEffectiveAlert).length;
    const expandBtnLabel = CI_STATE.expandMode === 'alerts'
      ? '仅展开异常 ✓'
      : CI_STATE.expandMode === 'all'
        ? '全部已展开'
        : CI_STATE.expandMode === 'custom'
          ? `已展开 ${CI_STATE.expandedKeys.size} 项`
          : alertWorkflowCount > 0
            ? `全部折叠（${alertWorkflowCount} 异常可展开）`
            : '全部折叠';

    const axisHeaders = days.map((d) => `<th scope="col" class="ci-day-th"><time datetime="${esc(d.date)}">${dayLabel(d.date)}</time></th>`).join('');
    const defRef = line?.ref || ciData.default_branch || 'main';

    const buildVisibleSubRows = (wf, calSlice, filterBranch) => {
      const rawSubs = wf.event_branch_summary || [];
      const normalized = [];
      if (!filterBranch) {
        const aggByEvent = new Map();
        for (const s of rawSubs) {
          if (s.aggregated || AGGREGATED_PR_EVENTS.has(s.event)) {
            let bucket = aggByEvent.get(s.event);
            if (!bucket) {
              bucket = {
                event: s.event,
                branch: s.aggregated ? s.branch : `→ ${defRef}`,
                aggregated: true,
                target_branch: s.target_branch || defRef,
                branch_count: s.aggregated ? (s.branch_count || 0) : 0,
                total: 0,
                failure_streak: 0,
                failing_jobs: [],
                recent_fail_dates: [],
              };
              aggByEvent.set(s.event, bucket);
              normalized.push(bucket);
            }
            bucket.total += s.total || 0;
            if (!s.aggregated) bucket.branch_count += 1;
            else if (s.branch_count) bucket.branch_count = Math.max(bucket.branch_count, s.branch_count);
            if ((s.failure_streak || 0) > bucket.failure_streak) {
              bucket.failure_streak = s.failure_streak;
              bucket.failing_jobs = s.failing_jobs || [];
              bucket.recent_fail_dates = s.recent_fail_dates || [];
            }
          } else {
            normalized.push(s);
          }
        }
      } else {
        const seenEv = new Set();
        for (const s of rawSubs) {
          if (!s.aggregated && s.branch === filterBranch) {
            seenEv.add(s.event);
            normalized.push(s);
          } else if (s.aggregated && !seenEv.has(s.event)) {
            seenEv.add(s.event);
            normalized.push({
              ...s,
              branch: filterBranch,
              aggregated: true,
              branch_scoped: true,
              branch_count: 1,
              failure_streak: 0,
              failing_jobs: [],
              recent_fail_dates: [],
            });
          }
        }
      }

      const visible = [];
      for (const sub of normalized) {
        const dayRunsList = days.map((_, i) => (calSlice[i] || []).filter((r) => {
          if ((r.event || 'unknown') !== sub.event) return false;
          if (sub.aggregated) {
            return !filterBranch || (r.branch || '(未知分支)') === filterBranch;
          }
          return (r.branch || '(未知分支)') === sub.branch;
        }));
        const windowTotal = dayRunsList.reduce((sum, list) => sum + list.length, 0);
        if (windowTotal === 0) continue;
        visible.push({ sub, dayRunsList, windowTotal });
      }
      return visible;
    };

    const renderWorkflowRows = (wf, { filterBranch = null, allowExpand = true } = {}) => {
      const isExpanded = allowExpand && CI_STATE.expandedKeys.has(wf.key);
      const streak = wf.default_branch_streak?.failure_streak || 0;
      const pills = triggerPillsForCatalog(wf, { compact: false }).slice(0, 4);
      const pillsHtml = pills.map((p) => `<span class="ci-mini-tag ${p.tone}">${esc(p.label)}</span>`).join('');
      const scopeParts = [];
      if (wf.declared_branches?.length) scopeParts.push(wf.declared_branches.slice(0, 2).join(', '));
      if (wf.declared_paths?.length) scopeParts.push(`paths: ${wf.declared_paths[0]}`);
      if (!scopeParts.length && wf.declared_tags?.length) scopeParts.push(`仅标签 ${wf.declared_tags[0]}`);
      const relParts = [];
      const uniqueCalls = dedupeWorkflowCalls(wf.calls);
      if (uniqueCalls.length) {
        const shownCalls = uniqueCalls.slice(0, 3).map((c) => {
          const countBadge = c.count > 1 ? ` ×${c.count}` : '';
          const callTip = [
            `复用 ${c.target_name}${c.path ? ` (${c.path})` : ''}`,
            c.job_ids.length ? `调用 Job (${c.count})：${c.job_ids.join('、')}` : null,
          ].filter(Boolean).join('\n');
          return c.target_key
            ? `<button type="button" class="ci-inline-link" data-ci-select="${esc(c.target_key)}"${tip(callTip)}>↳ 复用 ${esc(c.target_name)}${countBadge}</button>`
            : `<span class="muted"${tip(callTip)}>↳ 复用 ${esc(c.target_name)}${countBadge}</span>`;
        });
        if (uniqueCalls.length > 3) {
          const restTip = uniqueCalls.slice(3).map((c) => `${c.target_name}${c.count > 1 ? ` ×${c.count}` : ''}`).join('\n');
          shownCalls.push(`<span class="muted"${tip(`另有复用：\n${restTip}`)}>+${uniqueCalls.length - 3}</span>`);
        }
        relParts.push(shownCalls.join(' '));
      }
      if (wf.triggers_downstream?.length) {
        relParts.push(wf.triggers_downstream.slice(0, 2).map((d) =>
          `<button type="button" class="ci-inline-link teal" data-ci-select="${esc(d.key)}">→ 触发 ${esc(d.name)}</button>`
        ).join(' '));
      }

      const rateRight = wf.stats_30d?.total
        ? `<span class="ci-wf-stat num ${rateTone(wf.stats_30d.success_rate)}">${pct(wf.stats_30d.success_rate)}${wf.stats_30d.median_duration_s != null ? ` · ${compactDur(wf.stats_30d.median_duration_s)}` : ''}</span>`
        : '<span class="ci-wf-stat muted">近 30 天未触发</span>';

      const calSlice = (wf.calendar_30d || []).slice(startIdx);
      const overflowMap = wf.calendar_overflow || {};
      const dayCells = days.map((d, i) => {
        const rawRuns = calSlice[i] || [];
        const dayRuns = filterBranch ? rawRuns.filter((r) => (r.branch || '(未知分支)') === filterBranch) : rawRuns;
        const extra = filterBranch ? 0 : (overflowMap[String(startIdx + i)] || 0);
        const dayStats = filterBranch ? null : (wf.daily_30d || [])[startIdx + i];
        return renderDayCell(dayRuns, d, zone, wf.name, extra, allowExpand && !isExpanded ? wf.key : null, dayStats);
      }).join('');

      const visibleSubs = allowExpand ? buildVisibleSubRows(wf, calSlice, filterBranch) : [];
      const hasDownstream = !filterBranch && (wf.triggers_downstream?.length || 0) > 0;
      const canExpand = allowExpand && (visibleSubs.length > 0 || hasDownstream);
      const caretBtn = canExpand
        ? `<button type="button" class="ci-expand-btn" data-ci-expand="${esc(wf.key)}" aria-expanded="${isExpanded}" aria-label="${esc(`${isExpanded ? '折叠' : '展开'} ${wf.name} 事件与分支明细`)}">${isExpanded ? '▾' : '▸'}</button>`
        : '<span class="ci-expand-spacer" aria-hidden="true"></span>';

      const isAlertRow = hasEffectiveAlert(wf);
      let html = `<tr class="ci-cal-row${isAlertRow ? ' is-alert' : ''}${isExpanded ? ' is-expanded' : ''}" data-wf-key="${esc(wf.key)}">
        <th scope="row" class="ci-wf-cell">
          <div class="ci-wf-line1">
            ${caretBtn}
            <span class="ci-dot ${healthTone(wf.health)}" aria-hidden="true"></span>
            <button type="button" class="ci-wf-name-btn" data-ci-select="${esc(wf.key)}">${esc(wf.name)}</button>
            ${wf.required_gate ? '<span class="ci-mini-tag purple">门禁</span>' : ''}
            ${streak >= 2 ? `<span class="ci-mini-tag bad">连败 ×${streak}</span>` : streak === 1 ? '<span class="ci-mini-tag bad">失败</span>' : ''}
            ${DISABLED_SET.has(wf.state) ? `<span class="ci-mini-tag warn">${esc(STATE_LABEL[wf.state] || wf.state)}</span>` : ''}
            ${wf.parse_error ? '<span class="ci-mini-tag warn">YAML 解析异常</span>' : ''}
            ${wf.reusable_only ? '<span class="ci-mini-tag blue">workflow_call</span>' : ''}
            <span class="grow"></span>
            ${rateRight}
          </div>
          <div class="ci-wf-line2">
            ${pillsHtml}
            ${scopeParts.length ? `<span class="ci-wf-scope">${esc(scopeParts.join(' · '))}</span>` : ''}
            ${relParts.join(' ')}
          </div>
        </th>
        ${dayCells}
      </tr>`;

      if (isExpanded && canExpand) {
        for (const { sub, dayRunsList, windowTotal } of visibleSubs) {
          const evLabel = EVENT_DESC[sub.event] || sub.event;
          const isDefBranch = (!sub.aggregated || sub.branch_scoped) && sub.branch === defRef;
          const failDesc = !sub.aggregated && sub.failure_streak > 0 && sub.failing_jobs?.length
            ? ` (${sub.recent_fail_dates?.join('、') || ''} 失败：${sub.failing_jobs.join('、')})`
            : '';
          const aggDesc = sub.aggregated && !sub.branch_scoped && !filterBranch
            ? `${sub.branch_count > 1 ? ` · 聚合 ${n(sub.branch_count)} 个分支` : ''} · 近 ${win} 天 ${n(windowTotal)} 次`
            : `${isDefBranch ? ' · 默认分支' : ''} · 近 ${win} 天 ${n(windowTotal)} 次`;
          const subNote = `${evLabel}${aggDesc}${failDesc}`;
          const subCells = days.map((d, i) =>
            renderDayCell(dayRunsList[i], d, zone, `${wf.name} (${sub.event} · ${sub.branch})`)
          ).join('');
          const evTone = sub.event === 'schedule' ? 'amber'
            : (sub.event === 'pull_request' || sub.event === 'pull_request_target' || sub.event === 'pull_request_review') ? 'blue'
              : sub.event === 'merge_group' ? 'purple'
                : 'slate';
          html += `<tr class="ci-sub-row" data-parent-wf="${esc(wf.key)}">
            <th scope="row" class="ci-sub-cell">
              <div class="ci-sub-line1">
                <span class="ci-mini-tag ${evTone}">${esc(sub.event)}</span>
                <code class="ci-sub-branch">${esc(sub.branch)}</code>
                ${!sub.aggregated && sub.failure_streak >= 2 ? `<span class="ci-mini-tag bad">连败 ×${sub.failure_streak}</span>` : !sub.aggregated && sub.failure_streak === 1 ? '<span class="ci-mini-tag bad">失败</span>' : ''}
              </div>
              <div class="ci-sub-line2">${esc(subNote)}</div>
            </th>
            ${subCells}
          </tr>`;
        }

        // Inline aligned downstream workflow_run sub-rows right under expanded upstream.
        if (!filterBranch) {
          for (const ds of wf.triggers_downstream || []) {
            const dsWf = byKey.get(ds.key);
            if (!dsWf) continue;
            const dsSlice = (dsWf.calendar_30d || []).slice(startIdx);
            const dsCells = days.map((d, i) => renderDayCell(dsSlice[i] || [], d, zone, `${dsWf.name} (下游 workflow_run)`)).join('');
            html += `<tr class="ci-sub-row ci-sub-downstream" data-parent-wf="${esc(wf.key)}">
              <th scope="row" class="ci-sub-cell">
                <div class="ci-sub-line1">
                  <span class="ci-mini-tag teal">下游 workflow_run</span>
                  <button type="button" class="ci-wf-name-btn small" data-ci-select="${esc(dsWf.key)}">${esc(dsWf.name)}</button>
                  <span class="num small ${rateTone(dsWf.stats_30d?.success_rate)}">${dsWf.stats_30d?.total ? pct(dsWf.stats_30d.success_rate) : '—'}</span>
                </div>
                <div class="ci-sub-line2">上游完成后自动触发 · 同日上下对齐便于排查断链</div>
              </th>
              ${dsCells}
            </tr>`;
          }
        }
      }

      return html;
    };

    let tbodyHtml = '';
    if (!catalog.length) {
      tbodyHtml = `<tr><td colspan="${colCount}" class="empty">当前仓库尚未采集到任何 GitHub Actions Workflow 或运行记录。</td></tr>`;
    } else if (groupMode === 'trigger') {
      const order = ['pr_mq', 'push_release', 'schedule_chain', 'downstream', 'manual_other'];
      for (const grpKey of order) {
        const items = activeCatalog.filter((w) => w.primary_group === grpKey);
        if (!items.length) continue;
        const meta = GROUP_META[grpKey];
        const branches = [...new Set(items.flatMap((w) => w.declared_branches || []))].slice(0, 3);
        const branchHint = branches.length ? `声明分支：${branches.join(', ')} · ` : '';
        const alertInGroup = items.find((w) => hasEffectiveAlert(w) && CI_STATE.expandedKeys.has(w.key));
        const rightHint = alertInGroup
          ? `<span class="bad-text">异常项 ${esc(alertInGroup.name)} 已自动展开明细</span>`
          : grpKey === 'pr_mq'
            ? '<span class="muted">点击 ▸ 展开单 CI 的「事件 × 分支」子行，点击名称进单 CI 详情</span>'
            : '';
        tbodyHtml += `<tr class="ci-group-row tone-${meta.tone}">
          <th colspan="${colCount}" scope="colgroup">
            <div class="ci-group-head">
              <span class="ci-group-bar"></span>
              <strong>${esc(meta.label)}</strong>
              <span class="muted">${esc(branchHint)}${items.length} 个 CI</span>
              <span class="grow"></span>
              ${rightHint}
            </div>
          </th>
        </tr>`;
        tbodyHtml += items.map((w) => renderWorkflowRows(w)).join('');
      }
      if (!tbodyHtml) {
        tbodyHtml = catalog.map((w) => renderWorkflowRows(w)).join('');
      }
    } else if (groupMode === 'branch') {
      const branchMap = new Map();
      const idleList = [];
      for (const w of activeCatalog) {
        if (!w.active_branches?.length) {
          idleList.push(w);
          continue;
        }
        for (const b of w.active_branches) {
          if (!branchMap.has(b.branch)) branchMap.set(b.branch, []);
          branchMap.get(b.branch).push({ wf: w, b });
        }
      }
      const defRef = line?.ref || ciData.default_branch;
      const sortedBranches = [...branchMap.entries()].sort((a, b) => {
        if (a[0] === defRef) return -1;
        if (b[0] === defRef) return 1;
        const sumA = a[1].reduce((s, x) => s + x.b.total, 0);
        const sumB = b[1].reduce((s, x) => s + x.b.total, 0);
        return sumB - sumA || a[0].localeCompare(b[0]);
      });
      for (const [brName, entries] of sortedBranches) {
        const totalRuns = entries.reduce((s, x) => s + x.b.total, 0);
        tbodyHtml += `<tr class="ci-group-row tone-${brName === defRef ? 'blue' : 'green'}">
          <th colspan="${colCount}" scope="colgroup">
            <div class="ci-group-head">
              <span class="ci-group-bar"></span>
              <strong><code>${esc(brName)}</code>${brName === defRef ? '（默认分支）' : ''}</strong>
              <span class="muted">${entries.length} 个 CI · 近 30 天 ${n(totalRuns)} 次运行</span>
            </div>
          </th>
        </tr>`;
        tbodyHtml += entries.map(({ wf }) => renderWorkflowRows(wf, { filterBranch: brName })).join('');
      }
      if (idleList.length) {
        tbodyHtml += `<tr class="ci-group-row tone-slate">
          <th colspan="${colCount}" scope="colgroup">
            <div class="ci-group-head"><span class="ci-group-bar"></span><strong>近 30 天未触发</strong><span class="muted">${idleList.length} 个 CI</span></div>
          </th>
        </tr>`;
        tbodyHtml += idleList.map((w) => renderWorkflowRows(w, { allowExpand: false })).join('');
      }
    } else {
      tbodyHtml = catalog.map((w) => renderWorkflowRows(w)).join('');
    }

    const subtitle = groupMode === 'trigger'
      ? '按触发分组 · 原地展开分支与事件明细'
      : groupMode === 'branch'
        ? '按实际运行分支分组 · 同日对齐各 CI 健康'
        : '平铺全部 Workflow（含可复用与已停用）';

    return `<section class="card ci-cal-card" aria-label="全景运行日历">
      <div class="ci-card-head">
        <div class="ci-card-title-wrap">
          <h3>全景运行日历（${esc(subtitle)}）</h3>
          <span class="sub">左侧看触发/分支/复用关系，右侧对齐 ${esc(zone)} 时间轴看真实红绿运行</span>
        </div>
      </div>
      <div class="ci-cal-toolbar">
        <div class="seg small-seg" role="group" aria-label="日历分组方式">${groupSwitch}</div>
        <div class="seg small-seg" role="group" aria-label="日历时间范围">${winSwitch}</div>
        <button type="button" class="btn small ci-expand-mode-btn" data-ci-expand-cycle title="切换：仅展开异常 / 全部展开 / 全部折叠">${esc(expandBtnLabel)}${alertWorkflowCount === 0 && CI_STATE.expandMode === 'alerts' ? '（0）' : ''}</button>
      </div>
      <div class="ci-panorama-scroll">
        <table class="ci-panorama-table" style="--ci-days:${days.length}" aria-label="全景运行日历">
          <thead>
            <tr>
              <th scope="col" class="ci-wf-col-th">Workflow · 触发规则 · 声明分支 &amp; 复用关系</th>
              ${axisHeaders}
            </tr>
          </thead>
          <tbody>${tbodyHtml}</tbody>
        </table>
      </div>
      <div class="ci-cal-foot">
        <div class="ci-legend">
          <span><i class="ci-pill-sw success"></i>成功</span>
          <span><i class="ci-pill-sw failure"></i>失败 / 超时</span>
          <span><i class="ci-pill-sw cancelled"></i>取消 / 跳过</span>
          <span><i class="ci-pill-sw running"></i>运行中</span>
          ${days.some((d) => !d.collected) ? '<span><i class="ci-pill-sw uncollected"></i>未采集</span>' : ''}
          <span class="muted">+N 当天更多运行（悬停或展开查看）</span>
        </div>
        <span class="muted small">点击行内任意 Workflow 名称 → 进入该 CI 专属 Job 健康与指标趋势页</span>
      </div>
    </section>`;
  }

  // --------------------------------------------------- single workflow detail
  // Full counts for the detail KPIs from the collector's per-day statistics (#238). The shard keeps only the newest
  // runs, so counting them undercounts busy CIs; durations exist for the 7- and 30-day windows only.
  function fullWindowStats(shard, dayWin) {
    const daily = shard?.daily_30d;
    const s30 = shard?.stats_30d;
    if (!Array.isArray(daily) || !daily.length || !s30) return null;
    const slice = daily.slice(Math.max(0, daily.length - dayWin));
    const sum = (k) => slice.reduce((acc, d) => acc + (d[k] || 0), 0);
    const ok = sum('success');
    const fail = sum('failure');
    const durs = dayWin >= 30 ? s30 : dayWin === 7 ? shard.stats_7d : null;
    return {
      total: sum('total'), ok, fail, cancelled: sum('cancelled'), skipped: sum('skipped'),
      success_rate: ok + fail ? Math.round((ok * 1000) / (ok + fail)) / 10 : null,
      durations: durs ? { median: durs.median_duration_s ?? null, p90: durs.p90_duration_s ?? null, max: dayWin >= 30 ? s30.max_duration_s ?? null : null } : null,
      failures_7d: s30.failures_7d || 0,
      last_failure_at: s30.last_failure_at || null,
      by_event: dayWin >= 30 ? s30.by_event || {} : null,
      streak: shard.default_branch_streak?.failure_streak,
    };
  }

  function computeFilteredWorkflowView(shard, catalogItem) {
    const wf = shard?.workflow || catalogItem;
    const allDays = shard?.calendar_days || CI_STATE.context?.ciData?.calendar_days || [];
    const zone = shard?.calendar_zone || CI_STATE.context?.ciData?.calendar_zone || 'Asia/Shanghai';
    const dayWin = CI_STATE.detailDays === 7 ? 7 : CI_STATE.detailDays === 14 ? 14 : 30;
    const days = allDays.slice(Math.max(0, allDays.length - dayWin));
    const daySet = new Set(days.map((d) => d.date));
    const cutoffDate = days[0]?.date || '';

    const allRuns = shard?.runs || [];
    const branchFilter = CI_STATE.detailBranch;
    const eventFilter = CI_STATE.detailEvent;

    const filteredRuns = allRuns.filter((r) => {
      if (branchFilter && (r.branch || '(未知分支)') !== branchFilter) return false;
      if (eventFilter && (r.event || 'unknown') !== eventFilter) return false;
      if (cutoffDate && r.date_local && r.date_local < cutoffDate) return false;
      return true;
    });

    // Recompute stats on filtered runs.
    const decided = filteredRuns.filter((r) => r.conclusion === 'success' || FAILURE_SET.has(r.conclusion));
    const ok = decided.filter((r) => r.conclusion === 'success').length;
    const fail = decided.length - ok;
    const cancelled = filteredRuns.filter((r) => r.conclusion === 'cancelled').length;
    const skipped = filteredRuns.filter((r) => r.conclusion === 'skipped').length;
    const okDurs = filteredRuns.filter((r) => r.conclusion === 'success' && r.duration_s > 0).map((r) => r.duration_s);
    const decDurs = decided.filter((r) => r.duration_s > 0).map((r) => r.duration_s);
    const durs = (okDurs.length ? okDurs : decDurs).slice().sort((a, b) => a - b);
    const medianDur = durs.length ? durs[Math.floor((durs.length - 1) / 2)] : null;
    const p90Dur = durs.length ? durs[Math.min(durs.length - 1, Math.floor(durs.length * 0.9))] : null;
    const maxDur = durs.length ? durs[durs.length - 1] : null;
    const weekAgoMs = Date.now() - 7 * 86400_000;
    const failRuns7d = filteredRuns.filter((r) => FAILURE_SET.has(r.conclusion) && r.created_at && Date.parse(r.created_at) >= weekAgoMs);
    const lastFailure = filteredRuns.find((r) => FAILURE_SET.has(r.conclusion));

    const byEvent = {};
    for (const r of filteredRuns) {
      const ev = r.event || 'unknown';
      byEvent[ev] = (byEvent[ev] || 0) + 1;
    }

    // Consecutive failure streak on selected branch (or default branch excluding PR events).
    const targetBranch = branchFilter || shard?.default_branch || CI_STATE.context?.line?.ref || '';
    const streakPool = allRuns.filter((r) => {
      if (targetBranch && r.branch !== targetBranch) return false;
      if (!eventFilter && !branchFilter && (r.event === 'pull_request' || r.event === 'pull_request_target')) return false;
      if (eventFilter && r.event !== eventFilter) return false;
      return true;
    });
    let streak = 0;
    for (const r of streakPool) {
      if (r.status !== 'completed') continue;
      if (FAILURE_SET.has(r.conclusion)) streak += 1;
      else break;
    }

    // Dynamic event x branch calendar rows.
    const rowMap = new Map();
    for (const r of filteredRuns) {
      if (!r.date_local || !daySet.has(r.date_local)) continue;
      const ev = r.event || 'unknown';
      const br = r.branch || '(未知分支)';
      const rk = `${ev}\0${br}`;
      if (!rowMap.has(rk)) {
        rowMap.set(rk, { event: ev, branch: br, byDay: new Map(), total: 0 });
      }
      const entry = rowMap.get(rk);
      entry.total += 1;
      if (!entry.byDay.has(r.date_local)) entry.byDay.set(r.date_local, []);
      entry.byDay.get(r.date_local).push(r);
    }
    for (const row of rowMap.values()) {
      for (const list of row.byDay.values()) {
        list.sort((a, b) => (a.created_at || '').localeCompare(b.created_at || '') || a.id - b.id);
      }
    }
    const calRows = [...rowMap.values()].sort((a, b) => (a.branch !== targetBranch) - (b.branch !== targetBranch) || b.total - a.total || a.event.localeCompare(b.event));

    // Exclusive Job Health recomputed for filtered runs.
    const jobMap = new Map();
    for (const r of filteredRuns) {
      if (r.status !== 'completed') continue;
      for (const j of r.jobs || []) {
        if (!j.name) continue;
        if (!jobMap.has(j.name)) {
          jobMap.set(j.name, { name: j.name, runs: 0, success: 0, failure: 0, cancelled: 0, durations: [], failedSteps: new Map() });
        }
        const slot = jobMap.get(j.name);
        slot.runs += 1;
        if (j.conclusion === 'success') slot.success += 1;
        else if (FAILURE_SET.has(j.conclusion)) slot.failure += 1;
        else if (CANCEL_SET.has(j.conclusion)) slot.cancelled += 1;
        if (j.duration_s > 0) slot.durations.push(j.duration_s);
        for (const st of j.failed_steps || []) {
          slot.failedSteps.set(st, (slot.failedSteps.get(st) || 0) + 1);
        }
      }
    }
    const jobHealth = [...jobMap.values()].map((slot) => {
      const dec = slot.success + slot.failure;
      const sd = slot.durations.slice().sort((a, b) => a - b);
      const steps = [...slot.failedSteps.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([step, count]) => ({ step, count }));
      return {
        name: slot.name,
        runs: slot.runs,
        success: slot.success,
        failure: slot.failure,
        success_rate: dec ? Math.round((slot.success * 1000) / dec) / 10 : null,
        median_duration_s: sd.length ? sd[Math.floor((sd.length - 1) / 2)] : null,
        top_failed_steps: steps,
      };
    }).sort((a, b) => (a.success_rate ?? 101) - (b.success_rate ?? 101) || a.name.localeCompare(b.name));

    // Metric options (extracted metrics first, then run duration, then job durations).
    const metricUnits = new Map();
    for (const m of shard?.metrics || []) metricUnits.set(m.name, m.unit || '');
    for (const r of filteredRuns) {
      for (const name of Object.keys(r.results?.metrics || {})) {
        if (!metricUnits.has(name)) metricUnits.set(name, '');
      }
    }
    const metricOptions = [
      ...[...metricUnits.entries()].map(([name, unit]) => ({
        key: `m:${name}`, label: name, unit, isExtracted: true,
        value: (run) => run.results?.metrics?.[name],
      })),
      { key: 'duration', label: '运行耗时', unit: 's', isExtracted: false, value: (run) => run.duration_s },
      ...jobHealth.slice(0, 12).map((j) => ({
        key: `job:${j.name}`, label: `${j.name} 耗时`, unit: 's', isExtracted: false,
        value: (run) => run.jobs?.find((x) => x.name === j.name)?.duration_s,
      })),
    ];

    const sampled = {
      total: filteredRuns.length,
      ok, fail, cancelled, skipped,
      success_rate: decided.length ? Math.round((ok * 1000) / decided.length) / 10 : null,
      median_duration_s: medianDur,
      p90_duration_s: p90Dur,
      max_duration_s: maxDur,
      failures_7d: failRuns7d.length,
      last_failure_at: lastFailure?.created_at || null,
      by_event: byEvent,
    };
    // A branch or event filter can only be answered from the sampled runs.
    const full = !branchFilter && !eventFilter ? fullWindowStats(shard, dayWin) : null;
    const stats = full ? {
      ...sampled,
      total: full.total, ok: full.ok, fail: full.fail, cancelled: full.cancelled, skipped: full.skipped,
      success_rate: full.success_rate,
      ...(full.durations ? { median_duration_s: full.durations.median, p90_duration_s: full.durations.p90, max_duration_s: full.durations.max ?? maxDur } : {}),
      failures_7d: full.failures_7d, last_failure_at: full.last_failure_at,
      by_event: full.by_event,
    } : sampled;

    return {
      wf, days, zone, dayWin, targetBranch,
      stats,
      countsSampled: !full,
      durationsSampled: !full?.durations,
      sampleSize: allRuns.length,
      streak: full && full.streak != null ? full.streak : streak,
      calRows,
      jobHealth,
      metricOptions,
      filteredRuns,
    };
  }

  function formatMetricValue(value, unit) {
    if (value == null) return '—';
    if (unit === 's') return dur(value);
    if (unit === '%') return `${n(value)}%`;
    return `${n(value)}${unit && unit !== 'count' ? ` ${unit}` : ''}`;
  }

  function renderSingleWorkflow(ciData, line, catalogItem) {
    const key = catalogItem.key;
    const cacheKey = `${line?.key || 'default'}:${key}`;
    const entry = CI_STATE.shards.get(cacheKey);
    const shard = entry?.data || null;
    const isLoading = !shard && (!entry || entry.status === 'loading');
    const loadError = !shard && entry?.status === 'error' ? entry.error : null;

    const wf = shard?.workflow || catalogItem;
    const streakCount = catalogItem.default_branch_streak?.failure_streak || 0;
    const stateTone = wf.state === 'active' ? 'good' : wf.state === 'disabled_inactivity' ? 'warn' : 'slate';

    // Trigger definition badges for header.
    const triggerTags = (wf.triggers || []).map((t) => {
      if (t.event === 'schedule' && t.schedules?.length) {
        return `<span class="ci-def-pill amber">schedule · ${esc(t.schedules.map((s) => s.cst_label).join(' / '))} (Asia/Shanghai)</span>`;
      }
      const extra = [];
      if (t.branches?.length) extra.push(t.branches.join(', '));
      if (t.tags?.length) extra.push(`tags: ${t.tags.join(', ')}`);
      if (t.paths?.length) extra.push(`paths: ${t.paths.slice(0, 2).join(', ')}`);
      if (t.workflows?.length) extra.push(t.workflows.join(', '));
      const tone = t.event === 'pull_request' || t.event === 'pull_request_target' ? 'blue'
        : t.event === 'push' ? 'green'
        : t.event === 'workflow_run' ? 'teal'
        : t.event === 'workflow_call' ? 'blue'
        : 'slate';
      return `<span class="ci-def-pill ${tone}">${esc(t.event)}${extra.length ? ` · ${esc(extra.join(' · '))}` : ''}</span>`;
    }).join('') || '<span class="muted small">无 YAML 触发定义（仅历史运行记录）</span>';

    const uniqueHeaderCalls = dedupeWorkflowCalls(wf.calls);
    const callsHtml = uniqueHeaderCalls.length
      ? `<span class="ci-def-group"><span class="muted small">调用复用：</span>${uniqueHeaderCalls.map((c) => {
          const countBadge = c.count > 1 ? ` ×${c.count}` : '';
          const callTip = [
            `复用 ${c.target_name}${c.path ? ` (${c.path})` : ''}`,
            c.job_ids.length ? `调用 Job (${c.count})：${c.job_ids.join('、')}` : null,
          ].filter(Boolean).join('\n');
          return c.target_key
            ? `<button type="button" class="ci-def-pill blue clickable" data-ci-select="${esc(c.target_key)}"${tip(callTip)}>uses: ${esc(c.target_name)}${countBadge}</button>`
            : `<span class="ci-def-pill blue"${tip(callTip)}>uses: ${esc(c.target_name)}${countBadge}</span>`;
        }).join('')}</span>`
      : '';
    const calledByHtml = wf.called_by?.length
      ? `<span class="ci-def-group"><span class="muted small">被以下 CI 复用：</span>${wf.called_by.map((c) =>
          `<button type="button" class="ci-def-pill blue clickable" data-ci-select="${esc(c.key)}">${esc(c.name)}</button>`
        ).join('')}</span>`
      : '';
    const downstreamHtml = wf.triggers_downstream?.length
      ? `<span class="ci-def-group"><span class="muted small">下游联动：</span>${wf.triggers_downstream.map((d) =>
          `<button type="button" class="ci-def-pill teal clickable" data-ci-select="${esc(d.key)}">触发 → ${esc(d.name)}</button>`
        ).join('')}</span>`
      : '';
    const upstreamHtml = wf.triggered_by?.length
      ? `<span class="ci-def-group"><span class="muted small">上游触发：</span>${wf.triggered_by.map((u) => u.key
          ? `<button type="button" class="ci-def-pill teal clickable" data-ci-select="${esc(u.key)}">← ${esc(u.name)}</button>`
          : `<span class="ci-def-pill slate">← ${esc(u.name)}</span>`
        ).join('')}</span>`
      : '';

    const yamlLinkHref = wf.yaml_url || wf.html_url;
    const yamlLinkText = wf.path ? `${wf.path} ↗` : '在 GitHub 查看 ↗';

    // Branch & event filter controls.
    const branches = shard?.branches || catalogItem.active_branches || [];
    const totalBranchRuns = branches.reduce((s, b) => s + (b.total || 0), 0);
    const events = shard?.events || Object.keys(catalogItem.stats_30d?.by_event || {});

    const branchPills = `
      <button type="button" class="ci-branch-pill${!CI_STATE.detailBranch ? ' on' : ''}" data-ci-dbranch="" aria-pressed="${!CI_STATE.detailBranch}">全部分支 (${n(totalBranchRuns)})</button>
      ${branches.slice(0, 12).map((b) => {
        const bTone = b.failure_streak > 0 ? 'bad' : b.latest_conclusion === 'success' ? 'good' : 'muted';
        const on = CI_STATE.detailBranch === b.branch;
        return `<button type="button" class="ci-branch-pill${on ? ' on' : ''}" data-ci-dbranch="${esc(b.branch)}" aria-pressed="${on}"><span class="ci-dot ${bTone}" aria-hidden="true"></span><code>${esc(b.branch)}</code> (${n(b.total)})</button>`;
      }).join('')}
    `;

    const eventBtns = [
      ['', '全部事件'],
      ...events.map((ev) => [ev, ev]),
    ].map(([ev, lbl]) => `<button type="button" class="${CI_STATE.detailEvent === ev ? 'on' : ''}" data-ci-devent="${esc(ev)}" aria-pressed="${CI_STATE.detailEvent === ev}">${esc(lbl)}</button>`).join('');

    const dayBtns = [
      [30, '近 30 天'],
      [14, '近 14 天'],
      [7, '近 7 天'],
    ].map(([d, lbl]) => `<button type="button" class="${CI_STATE.detailDays === d ? 'on' : ''}" data-ci-ddays="${d}" aria-pressed="${CI_STATE.detailDays === d}">${lbl}</button>`).join('');

    const headerHtml = `<section class="card ci-wf-header">
      <div class="ci-wf-head-top">
        <div class="ci-wf-head-left">
          <button type="button" class="btn small ci-back-btn" data-ci-select="" aria-label="返回 CI 全景图">← 全景图</button>
          <span class="ci-dot lg ${healthTone(catalogItem.health)}" aria-hidden="true"></span>
          <h2>${esc(wf.name)}</h2>
          <span class="ci-mini-tag ${stateTone}">${esc(STATE_LABEL[wf.state] || wf.state)}</span>
          ${wf.required_gate ? '<span class="ci-mini-tag purple">必过门禁</span>' : ''}
          ${streakCount >= 1 ? `<span class="ci-mini-tag bad">${esc(catalogItem.default_branch_streak.branch)} ${streakCount >= 2 ? `连续失败 ${streakCount} 次` : '最近失败'}</span>` : ''}
          ${wf.schedule_status?.overdue ? '<span class="ci-mini-tag warn">定时逾期</span>' : ''}
        </div>
        <div class="ci-wf-head-right">${extLink(yamlLinkHref, esc(yamlLinkText), ' class="mono small"')}</div>
      </div>
      ${wf.parse_error ? `<div class="banner warn ci-inline-banner"><span class="icon">⚠</span><div><div class="title">Workflow YAML 解析异常</div><div class="small">${esc(wf.parse_error)}</div></div></div>` : ''}
      <div class="ci-wf-defs">
        ${(wf.trigger_text || catalogItem.trigger_text) ? '' : `<span class="ci-def-group"><span class="muted small">触发规则：</span>${triggerTags}</span>`}
        ${callsHtml}${calledByHtml}${downstreamHtml}${upstreamHtml}
      </div>
      <div class="ci-wf-filters">
        <div class="ci-branch-bar" role="group" aria-label="按运行分支筛选">
          <span class="muted small">实际运行分支：</span>
          ${branchPills}
        </div>
        <div class="ci-wf-filter-right">
          ${events.length > 1 ? `<div class="seg small-seg" role="group" aria-label="按触发事件筛选">${eventBtns}</div>` : ''}
          <div class="seg small-seg" role="group" aria-label="按时间窗口筛选">${dayBtns}</div>
        </div>
      </div>
    </section>`;

    if (isLoading) {
      return `${headerHtml}<div class="card"><div class="skeleton"><span class="spinner"></span>正在载入 ${esc(wf.name)} 的专属运行明细…</div></div>`;
    }
    if (loadError) {
      return `${headerHtml}<div class="banner warn"><span class="icon">⚠</span><div><div class="title">无法载入该 Workflow 详细分片</div><div>${esc(loadError)}</div></div><div class="banner-actions"><button type="button" class="btn small" data-ci-reload-shard="${esc(key)}">重试</button></div></div>`;
    }

    const view = computeFilteredWorkflowView(shard, catalogItem);
    const s = view.stats;
    const evBreakdown = s.by_event
      ? Object.entries(s.by_event).slice(0, 3).map(([ev, cnt]) => `${EVENT_DESC[ev] || EVENT_SHORT[ev] || ev} ${n(cnt)}`).join(' · ')
      : s.total ? `日均 ${n(Math.round(s.total / view.dayWin))} 次` : '';
    const fullTotal = shard?.stats_30d?.total;
    const sampleNote = view.countsSampled && fullTotal > view.sampleSize
      ? `<p class="muted small ci-sample-note">按分支或事件筛选时，指标只能用分片里最近 ${n(view.sampleSize)} 次运行计算（近 30 天共 ${n(fullTotal)} 次）。</p>`
      : '';

    // 1. 6 Exclusive KPI tiles
    const noResultPct = s.total ? Math.round(((s.cancelled + s.skipped) * 1000) / s.total) / 10 : null;
    const kpiHtml = `<div class="tiles ci-wf-kpis">
      <div class="tile"><div class="label"><span>近 ${view.dayWin} 天运行</span></div><div class="value num">${n(s.total)}</div><div class="foot">${esc(evBreakdown || '暂无运行')}</div></div>
      <div class="tile ${rateTone(s.success_rate)}"><div class="label"><span>成功率</span></div><div class="value num">${pct(s.success_rate)}</div><div class="foot">${n(s.ok)} 成功 / ${n(s.fail)} 失败 · 不含取消/跳过</div></div>
      <div class="tile"><div class="label"><span>取消 / 跳过</span></div><div class="value num">${n(s.cancelled)} <small>/ ${n(s.skipped)}</small></div><div class="foot">${noResultPct == null ? '暂无运行' : `占全部运行 ${noResultPct}%`}</div></div>
      <div class="tile"><div class="label"><span>耗时 P50 / P90</span></div><div class="value num">${compactDur(s.median_duration_s)} <small>/ ${compactDur(s.p90_duration_s)}</small></div><div class="foot">${s.median_duration_s == null ? '暂无样本' : `${view.durationsSampled && !view.countsSampled ? `最近 ${n(view.sampleSize)} 次里的成功运行` : '成功运行'}${s.max_duration_s != null ? ` · 最长 ${dur(s.max_duration_s)}` : ''}`}</div></div>
      <div class="tile ${s.failures_7d > 0 ? 'warn' : ''}"><div class="label"><span>近 7 天失败</span></div><div class="value num">${n(s.failures_7d)}</div><div class="foot">${s.last_failure_at ? `最近失败：${ago(s.last_failure_at)}` : '近 7 天无失败'}</div></div>
      <div class="tile ${view.streak > 0 ? 'bad' : 'good'}"><div class="label"><span>${esc(view.targetBranch || '主干')} 连续失败</span></div><div class="value num">${n(view.streak)}<small>次</small></div><div class="foot">仅统计 ${esc(wf.name)} 自身</div></div>
    </div>${sampleNote}`;

    // 2. Dynamic event x branch calendar
    const axisTh = view.days.map((d) => `<th scope="col" class="ci-day-th"><time datetime="${esc(d.date)}">${dayLabel(d.date)}</time></th>`).join('');
    const calBody = view.calRows.length
      ? view.calRows.map((row) => {
          const isDef = row.branch === (shard?.default_branch || line?.ref);
          const cells = view.days.map((d) => renderDayCell(row.byDay.get(d.date) || [], d, view.zone, wf.name)).join('');
          return `<tr>
            <th scope="row" class="ci-dyn-th">
              <div class="ci-dyn-title">${esc(row.event)} · <code>${esc(row.branch)}</code></div>
              <div class="ci-dyn-sub">${esc(EVENT_DESC[row.event] || row.event)}${isDef ? ' · 默认分支' : ''}</div>
            </th>
            ${cells}
          </tr>`;
        }).join('')
      : `<tr><td colspan="${1 + view.days.length}" class="empty">当前筛选范围内没有运行记录</td></tr>`;

    const calHtml = `<section class="card ci-wf-cal-card">
      <div class="ci-card-head">
        <div class="ci-card-title-wrap">
          <h3>近 ${view.dayWin} 天运行日历（按真实「触发事件 × 分支」动态分行）</h3>
          <span class="sub">无固定通道，仅展示该 Workflow 真实发生过的运行组合</span>
        </div>
        <span class="muted small">时区：${esc(view.zone)}</span>
      </div>
      <div class="ci-panorama-scroll">
        <table class="ci-panorama-table ci-dyn-table" style="--ci-days:${view.days.length}" aria-label="${esc(`${wf.name} 近 ${view.dayWin} 天运行日历`)}">
          <thead><tr><th scope="col" class="ci-dyn-col-th">触发事件 × 分支</th>${axisTh}</tr></thead>
          <tbody>${calBody}</tbody>
        </table>
      </div>
      <div class="ci-cal-foot">
        <div class="ci-legend">
          <span><i class="ci-pill-sw success"></i>成功</span>
          <span><i class="ci-pill-sw failure"></i>失败 / 超时</span>
          <span><i class="ci-pill-sw cancelled"></i>取消 / 跳过</span>
          <span><i class="ci-pill-sw running"></i>运行中</span>
        </div>
        <span class="muted small">悬停任意色块查看 SHA、触发人、精确时间与失败 Job</span>
      </div>
    </section>`;

    // 3. Two-column analytics: Exclusive Job Health + Artifact Metrics Trend
    const jobBody = view.jobHealth.length
      ? `<div class="table-wrap"><table class="ci-job-table"><thead><tr><th>Job</th><th class="num">成功率</th><th class="num">中位耗时</th><th>常失败步骤</th></tr></thead><tbody>${view.jobHealth.map((j) => `<tr>
          <td><strong>${esc(j.name)}</strong><div class="sub">${n(j.runs)} 次（${j.success}✓ ${j.failure}✗）</div></td>
          <td class="num nowrap"><span class="ratio ${rateTone(j.success_rate)}"><span style="width:${Math.max(0, Math.min(100, j.success_rate || 0))}%"></span></span><span class="${rateTone(j.success_rate) === 'bad' ? 'bad-text' : ''}">${pct(j.success_rate)}</span></td>
          <td class="num nowrap">${dur(j.median_duration_s)}</td>
          <td>${j.top_failed_steps.length ? `<span class="bad-text">${j.top_failed_steps.map((st) => `${esc(st.step)} ×${st.count}`).join('，')}</span>` : '<span class="muted">—</span>'}</td>
        </tr>`).join('')}</tbody></table></div>`
      : (wf.jobs_defined?.length
          ? `<div class="muted small" style="margin-bottom:8px">尚无已完成运行统计；YAML 已声明 ${wf.jobs_defined.length} 个 Job：</div><ul class="checks">${wf.jobs_defined.map((j) => `<li><code>${esc(j.id)}</code>${j.name && j.name !== j.id ? ` (${esc(j.name)})` : ''}${j.uses ? ` <span class="muted">uses ${esc(j.uses)}</span>` : ''}</li>`).join('')}</ul>`
          : '<div class="empty">暂无可统计的 Job 数据</div>');

    const pickedKey = CI_STATE.detailMetrics[key];
    const activeMetric = view.metricOptions.find((o) => o.key === pickedKey) || view.metricOptions[0];
    const hasExtractedMetrics = view.metricOptions.some((o) => o.isExtracted);
    const metricSelect = view.metricOptions.length
      ? `<label class="ci-metric-pick"><span>指标：</span><select data-wf-metric="${esc(key)}" aria-label="选择趋势指标">${view.metricOptions.map((o) => `<option value="${esc(o.key)}"${o.key === activeMetric?.key ? ' selected' : ''}>${esc(o.label)}${o.unit && o.unit !== 'count' ? ` (${esc(o.unit)})` : ''}</option>`).join('')}</select></label>`
      : '';

    const analyticsHtml = `<div class="ci-wf-analytics">
      <section class="card">
        <div class="ci-card-head">
          <div class="ci-card-title-wrap"><h3>${esc(wf.name)} 专属 Job 健康</h3><span class="sub">仅本 Workflow，不与其他 CI 混算</span></div>
        </div>
        ${jobBody}
      </section>
      <section class="card">
        <div class="ci-card-head">
          <div class="ci-card-title-wrap"><h3>产物指标趋势</h3><span class="sub">${hasExtractedMetrics ? '自动提取 JUnit / JSON / Check Run' : '运行与 Job 耗时趋势'}</span></div>
          ${metricSelect}
        </div>
        <figure class="ci-metric-chart" data-wf-chart="${esc(key)}"></figure>
      </section>
    </div>`;

    // 4. Recent runs table with inline expandable job breakdown
    if (!CI_STATE.expandedRuns[key]) {
      const initialExpanded = new Set();
      const firstFail = view.filteredRuns.find((r) => FAILURE_SET.has(r.conclusion) && r.jobs?.length);
      if (firstFail) initialExpanded.add(firstFail.id);
      CI_STATE.expandedRuns[key] = initialExpanded;
    }
    const expandedRunSet = CI_STATE.expandedRuns[key];

    const runRowsHtml = view.filteredRuns.slice(0, 30).map((r) => {
      const isOpen = expandedRunSet.has(r.id);
      const hasJobs = (r.jobs || []).length > 0;
      const state = r.conclusion || r.status;
      const tone = runOutcome(r);
      const badgeTone = tone === 'success' ? 'good' : tone === 'failure' ? 'bad' : tone === 'running' ? 'warn' : 'slate';
      const titleText = `${r.title || wf.name} #${r.id}`;
      const subParts = [r.sha ? `<code>${esc(r.sha)}</code>` : '', r.actor ? esc(r.actor) : '', esc(r.event || '')].filter(Boolean).join(' · ');

      const mainRow = `<tr class="ci-run-row${isOpen ? ' is-open' : ''}">
        <td>
          ${hasJobs ? `<button type="button" class="ci-expand-btn" data-ci-run-expand="${r.id}" data-ci-run-wf="${esc(key)}" aria-expanded="${isOpen}" aria-label="${esc(`${isOpen ? '折叠' : '展开'} Run #${r.id} 的 Job 明细`)}">${isOpen ? '▾' : '▸'}</button>` : '<span class="ci-expand-spacer"></span>'}
          <span class="ci-mini-tag ${badgeTone}">${esc(CONCLUSION_NAME[state] || state || '未知')}</span>
        </td>
        <td>${extLink(r.url, esc(titleText))}<div class="sub">${subParts}</div></td>
        <td><code>${esc(r.branch || '—')}</code></td>
        <td>${esc(r.event || '—')}</td>
        <td class="num nowrap">${dur(r.duration_s)}</td>
        <td class="nowrap muted"${tip(fmtDate(r.created_at))}>${ago(r.created_at)}</td>
      </tr>`;

      if (!isOpen || !hasJobs) return mainRow;

      const jobsPills = r.jobs.map((j) => {
        const jTone = runOutcome(j);
        const icon = jTone === 'success' ? '✓' : jTone === 'failure' ? '✗' : jTone === 'cancelled' || jTone === 'skipped' ? '⊘' : '•';
        const failSteps = j.failed_steps?.length ? `（失败步骤：${esc(j.failed_steps.join('、'))}）` : '';
        const qHint = j.queue_s != null && j.queue_s >= 30 ? ` <span class="ci-job-qhint">排 ${esc(compactDur(j.queue_s))}</span>` : '';
        const jTipParts = [];
        if (j.labels?.length) jTipParts.push(`Runner 池：${j.labels.join(', ')}`);
        if (j.queue_s != null) jTipParts.push(`排队：${dur(j.queue_s)}`);
        if (j.duration_s != null) jTipParts.push(`执行：${dur(j.duration_s)}`);
        const jTipAttr = jTipParts.length ? tip(jTipParts.join('\n')) : '';
        return `<span class="ci-job-pill ${jTone}"${jTipAttr}>${icon} ${extLink(j.url, esc(j.name))} <span class="muted">${dur(j.duration_s)}</span>${qHint}${failSteps ? `<span class="bad-text">${failSteps}</span>` : ''}</span>`;
      }).join('');

      return `${mainRow}<tr class="ci-run-detail-row"><td colspan="6"><div class="ci-run-jobs-box">${jobsPills}</div></td></tr>`;
    }).join('');

    const runsCard = `<section class="card ci-wf-runs-card">
      <div class="ci-card-head">
        <div class="ci-card-title-wrap"><h3>${esc(wf.name)} 最近运行记录</h3><span class="sub">点击行首箭头展开本次各 Job 状态与失败步骤</span></div>
        <span class="muted small">${n(Math.min(30, view.filteredRuns.length))} / ${n(view.filteredRuns.length)} 条</span>
      </div>
      ${view.filteredRuns.length
        ? `<div class="table-wrap"><table class="ci-runs-table"><thead><tr><th>结论</th><th>标题 / 提交 / 触发人</th><th>分支</th><th>事件</th><th class="num">耗时</th><th>时间</th></tr></thead><tbody>${runRowsHtml}</tbody></table></div>`
        : '<div class="empty">当前筛选范围内没有运行记录</div>'}
    </section>`;

    // Design 3.2 order: when / what, job-level queue & runner pool breakdown, KPIs, daily charts, hotspots, calendar, analytics, recent runs.
    return `${headerHtml}${renderWhenWhat(shard, catalogItem)}${renderWorkflowQueueDetails(shard, catalogItem)}${kpiHtml}${renderDailyCharts(shard, catalogItem)}${renderHotspots(shard)}${calHtml}${analyticsHtml}${runsCard}`;
  }

  function hasWorkflowQueueDetails(shard) {
    if (!shard || typeof shard !== 'object') return false;
    if (shard.peak_concurrency != null || shard.job_queue_p50_s != null || shard.job_queue_p90_s != null) return true;
    return Array.isArray(shard.job_health) && shard.job_health.some(
      (j) => j.queue_p50_s != null || j.queue_p90_s != null || j.runner_pool != null || j.queue_share_pct != null
    );
  }

  function renderWorkflowQueueDetails(shard, catalogItem) {
    if (!hasWorkflowQueueDetails(shard)) return '';
    const wfName = shard?.workflow?.name || catalogItem?.name || '';
    const jobs = Array.isArray(shard?.job_health) ? shard.job_health.slice() : [];
    const queueRows = jobs
      .filter((j) => j.queue_p50_s != null || j.queue_p90_s != null || j.runner_pool != null || j.runs > 0)
      .sort((a, b) => (b.queue_p90_s ?? -1) - (a.queue_p90_s ?? -1) || (b.queue_share_pct ?? -1) - (a.queue_share_pct ?? -1) || String(a.name).localeCompare(String(b.name)));

    const badges = [];
    if (shard.peak_concurrency != null) {
      badges.push(`<span class="ci-wf-qbadge blue">本 Workflow 并发峰值 ${n(shard.peak_concurrency)} Job</span>`);
    }
    if (shard.job_queue_p50_s != null || shard.job_queue_p90_s != null) {
      const qTone = (shard.job_queue_p90_s || 0) >= 120 ? 'warn' : 'neutral';
      badges.push(`<span class="ci-wf-qbadge ${qTone}">Job 排队 P50 ${esc(fmtQueueDur(shard.job_queue_p50_s))} / P90 ${esc(fmtQueueDur(shard.job_queue_p90_s))}</span>`);
    }

    const bodyHtml = queueRows.length
      ? `<div class="table-wrap"><table class="ci-wf-queue-table">
          <thead><tr>
            <th>Job 名称</th>
            <th>Runner 标签池</th>
            <th class="num">30 天成功率</th>
            <th class="num">排队 P50 / P90</th>
            <th class="num">执行耗时 P50</th>
            <th class="num">排队占比（等待 ÷ 总时长）</th>
          </tr></thead>
          <tbody>${queueRows.map((j) => {
            const p90Cls = (j.queue_p90_s || 0) >= 300 ? 'bad-text' : (j.queue_p90_s || 0) >= 120 ? 'ci-warn-ink-text' : '';
            const shareCls = (j.queue_share_pct || 0) >= 30 ? 'bad-text' : (j.queue_share_pct || 0) >= 15 ? 'ci-warn-ink-text' : '';
            const execP50 = j.success_median_duration_s ?? j.median_duration_s;
            return `<tr>
              <td class="ci-m-head"><strong>${esc(j.name)}</strong></td>
              <td data-label="Runner 池">${j.runner_pool ? renderPoolPill(j.runner_pool, j.runner_pool) : '<span class="muted">—</span>'}</td>
              <td class="num nowrap" data-label="30 天成功率"><span class="ci-rate-pill tone-${rateTone(j.success_rate)}">${pct(j.success_rate)}</span></td>
              <td class="num nowrap" data-label="排队 P50 / P90">${j.queue_p50_s != null ? `${esc(fmtQueueDur(j.queue_p50_s))} / <strong class="${p90Cls}">${esc(fmtQueueDur(j.queue_p90_s))}</strong>` : '<span class="muted">—</span>'}</td>
              <td class="num nowrap" data-label="执行耗时 P50">${esc(fmtQueueDur(execP50))}</td>
              <td class="num nowrap" data-label="排队占比">${j.queue_share_pct != null ? `<strong class="${shareCls}">${Math.round(j.queue_share_pct)}%</strong>` : '<span class="muted">—</span>'}</td>
            </tr>`;
          }).join('')}</tbody>
        </table></div>`
      : '<div class="empty small">暂无近 30 天 Job 级排队统计样本</div>';

    return `<section class="card ci-wf-queue-card" aria-label="${esc(`${wfName} Job 排队与资源池明细`)}" data-testid="ci-wf-queue-details">
      <div class="ci-card-head">
        <div class="ci-card-title-wrap">
          <h3>Job 排队与资源池明细</h3>
          <span class="sub">定位同一流水线里到底是哪个 Job 在排队</span>
        </div>
        ${badges.length ? `<div class="ci-wf-qbadges">${badges.join('')}</div>` : ''}
      </div>
      ${bodyHtml}
    </section>`;
  }

  // ------------------------------------------- single workflow: when / what / charts
  function concurrencyText(conc, scope) {
    if (!conc || !conc.group) return '';
    const cancel = conc.cancel_in_progress;
    const how = cancel === true
      ? '新运行到来时取消正在跑的那次'
      : cancel === false
        ? '正在跑的不取消；期间又来的运行只保留最新一个排队，旧的排队运行会被取消'
        : `是否取消正在跑的由表达式 ${cancel} 决定`;
    return `${scope}同一并发组同时只跑 1 次，${how}`;
  }

  function renderWhenWhat(shard, catalogItem) {
    const wf = shard?.workflow || catalogItem;
    const trg = wf.trigger_text || catalogItem.trigger_text;
    if (!trg) return '';
    const jobs = Array.isArray(wf.jobs_detail) ? wf.jobs_detail : [];
    const jobName = new Map((wf.jobs_defined || []).map((j) => [j.id, j.name || j.id]));
    const whenItems = trg.main.map((t) => `<li>${esc(t)}</li>`).join('');
    const extras = trg.extra.map((x) => `<span class="ci-trg-extra">${esc(x)}</span>`).join('');
    const pathBlocks = (wf.triggers || []).flatMap((t) => [
      t.paths?.length ? { label: `${t.event} 仅在改动以下路径时触发`, list: t.paths } : null,
      t.paths_ignore?.length ? { label: `${t.event} 只改以下路径时不触发`, list: t.paths_ignore } : null,
    ]).filter(Boolean);
    const pathsHtml = pathBlocks.map((b) => `<details class="ci-paths"><summary>${esc(b.label)}（${b.list.length}）</summary><ul>${b.list.map((p) => `<li><code>${esc(p)}</code></li>`).join('')}</ul></details>`).join('');
    const condRows = jobs.filter((j) => j.conditions?.length).map((j) => {
      const parts = j.conditions.map((c) => (c.text ? esc(c.text) : `<code${tip('无法自动翻译，原样显示')}>${esc(c.raw)}</code>`));
      return `<li><strong>${esc(jobName.get(j.id) || j.id)}</strong>：${parts.join('；')}</li>`;
    }).join('');
    const concLines = [
      concurrencyText(wf.concurrency, '整个流程：'),
      ...jobs.filter((j) => j.concurrency).map((j) => concurrencyText(j.concurrency, `Job ${jobName.get(j.id) || j.id}：`)),
    ].filter(Boolean);
    const concGroups = [wf.concurrency, ...jobs.map((j) => j.concurrency)].filter((c) => c?.group).map((c) => c.group);

    const health = new Map((shard?.job_health || []).map((j) => [j.name, j]));
    const jobRows = jobs.map((j) => {
      const name = jobName.get(j.id) || j.id;
      const def = (wf.jobs_defined || []).find((d) => d.id === j.id) || {};
      const h = health.get(name);
      const matrix = j.matrix ? (j.matrix.expression ? '动态矩阵' : `矩阵 ${j.matrix.size ?? '?'} 组${j.matrix.max_parallel === 1 ? '（串行）' : j.matrix.max_parallel ? `（最多并行 ${j.matrix.max_parallel}）` : ''}`) : '';
      const uses = def.uses ? `调用 ${def.uses.replace(/^\.\//, '')}` : '';
      const needs = def.needs?.length ? `依赖 ${def.needs.map((x) => jobName.get(x) || x).join('、')}` : '';
      return `<tr>
        <td><strong>${esc(name)}</strong>${[matrix, uses, needs].filter(Boolean).length ? `<div class="sub">${esc([matrix, uses, needs].filter(Boolean).join(' · '))}</div>` : ''}</td>
        <td>${j.runs_on ? `<code>${esc(j.runs_on)}</code>` : '<span class="muted">—</span>'}</td>
        <td class="num nowrap">${j.timeout_minutes != null ? `${esc(String(j.timeout_minutes))} 分钟` : '<span class="muted">默认 360 分钟</span>'}</td>
        <td class="num">${h?.success_median_duration_s != null ? dur(h.success_median_duration_s) : '<span class="muted">—</span>'}</td>
      </tr>`;
    }).join('');
    const relations = [
      ...(wf.remote_calls || []).map((c) => `调用 ${esc(c.repo)} 的 ${esc(String(c.path || '').split('/').pop())}${c.ref ? `@${esc(c.ref)}` : ''}`),
      ...(wf.dispatches || []).map((d) => (d.key ? `派发 <button type="button" class="ci-inline-link" data-ci-select="${esc(d.key)}">${esc(d.name)}</button>` : `派发 ${esc(d.name)}`)),
      ...(wf.dispatched_by || []).map((d) => `由 <button type="button" class="ci-inline-link" data-ci-select="${esc(d.key)}">${esc(d.name)}</button> 派发`),
    ];
    const queue = hasWorkflowQueueDetails(shard) ? null : shard?.queue_p50_s;
    return `<div class="ci-wf-explain">
      <section class="card" aria-label="什么时候跑">
        <div class="ci-card-head"><div class="ci-card-title-wrap"><h3>什么时候跑</h3><span class="sub">按 YAML 的 on: 和 Job 的 if: 翻译</span></div></div>
        ${whenItems ? `<ul class="ci-when-list">${whenItems}</ul>` : '<div class="muted small">没有可读的触发声明</div>'}
        ${extras ? `<div class="ci-trg-extras">${extras}</div>` : ''}
        ${pathsHtml}
        ${condRows ? `<div class="ci-explain-sub">执行条件（Job 级 if:）</div><ul class="ci-cond-list">${condRows}</ul>` : ''}
        ${concLines.length ? `<div class="ci-explain-sub">并发策略</div><ul class="ci-cond-list">${concLines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul><div class="muted small">并发组：${concGroups.map((g) => `<code>${esc(g)}</code>`).join('、')}。被新运行顶掉的会记为“取消”，不是故障。</div>` : ''}
      </section>
      <section class="card" aria-label="做什么">
        <div class="ci-card-head"><div class="ci-card-title-wrap"><h3>做什么</h3><span class="sub">${esc(wf.job_summary || catalogItem.job_summary || '')}</span></div></div>
        ${jobRows ? `<div class="table-wrap"><table class="ci-def-jobs"><thead><tr><th>Job</th><th>运行环境</th><th class="num">超时</th><th class="num">成功时中位耗时</th></tr></thead><tbody>${jobRows}</tbody></table></div>` : '<div class="muted small">没有 Job 定义</div>'}
        ${relations.length ? `<div class="ci-relations">${relations.map((r) => `<span>${r}</span>`).join('')}</div>` : ''}
        ${queue != null ? `<div class="muted small">成功运行排队等 runner 的中位时间：${esc(dur(queue))}</div>` : ''}
      </section>
    </div>`;
  }

  // Daily results split into success/failure and cancelled/skipped rows (each with its own scale), and the
  // P50/P90 of successful runs, from the exact per-day counts of all runs.
  function renderDailyCharts(shard, catalogItem) {
    const daily = shard?.daily_30d;
    const allDays = shard?.calendar_days || [];
    if (!Array.isArray(daily) || !daily.length || !allDays.length) return '';
    const win = CI_STATE.detailDays === 7 ? 7 : CI_STATE.detailDays === 14 ? 14 : 30;
    const start = Math.max(0, allDays.length - win);
    const days = allDays.slice(start).map((d, i) => ({ ...d, stats: daily[start + i] || { total: 0 } }));
    const W = 720, left = 44, right = 8, colW = (W - left - right) / days.length, barW = Math.max(3, Math.min(18, colW * 0.62));
    const x = (i) => left + i * colW + (colW - barW) / 2;
    const label = (i) => `${dayLabel(days[i].date)}`;
    const every = Math.max(1, Math.ceil(days.length / 10));
    const xTicks = (y) => days.map((_, i) => (i % every === 0 || i === days.length - 1
      ? `<text class="trend-tick" x="${(x(i) + barW / 2).toFixed(1)}" y="${y}" text-anchor="middle">${esc(label(i))}</text>` : '')).join('');
    const rowH = 64;
    const band = (top, keys, classes) => {
      const max = Math.max(1, ...days.map((d) => keys.reduce((s, k) => s + (d.stats[k] || 0), 0)));
      let html = `<text class="trend-tick" x="${left - 6}" y="${top + 8}" text-anchor="end">${esc(n(max))}</text><line class="trend-grid" x1="${left}" x2="${W - right}" y1="${top + rowH}" y2="${top + rowH}"></line>`;
      days.forEach((d, i) => {
        let y = top + rowH;
        keys.forEach((k, ki) => {
          const v = d.stats[k] || 0;
          if (!v) return;
          const h = Math.max(1.5, (v / max) * rowH);
          y -= h;
          html += `<rect class="${classes[ki]}" x="${x(i).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}"></rect>`;
        });
        const t = [`${d.date} · ${n(d.stats.total || 0)} 次`, `成功 ${n(d.stats.success || 0)} · 失败 ${n(d.stats.failure || 0)}`, `取消 ${n(d.stats.cancelled || 0)} · 跳过 ${n(d.stats.skipped || 0)}`].join('\n');
        html += `<rect class="sched-hit" x="${(left + i * colW).toFixed(1)}" y="${top}" width="${colW.toFixed(1)}" height="${rowH}"${tip(t)}></rect>`;
      });
      return html;
    };
    const resultsSvg = `<svg class="trend-svg ci-daily-svg" viewBox="0 0 ${W} ${rowH * 2 + 54}" role="img" aria-label="${esc(`${catalogItem.name} 每日结果`)}">
      <text class="trend-tick" x="${left}" y="10">成功 / 失败</text>
      ${band(14, ['success', 'failure'], ['bar-ok', 'bar-fail'])}
      <text class="trend-tick" x="${left}" y="${rowH + 30}">取消 / 跳过</text>
      ${band(rowH + 34, ['cancelled', 'skipped'], ['bar-cancel', 'bar-skip'])}
      ${xTicks(rowH * 2 + 50)}
    </svg>`;

    const durDays = days.map((d, i) => ({ i, p50: d.stats.p50_s, p90: d.stats.p90_s })).filter((d) => d.p50 != null);
    let durSvg = '<div class="empty small">窗口内没有成功运行的耗时</div>';
    if (durDays.length) {
      const H = 150, top = 10, bottom = 22;
      const vmax = Math.max(...durDays.map((d) => d.p90 ?? d.p50));
      const yAt = (v) => top + (1 - v / (vmax || 1)) * (H - top - bottom);
      const cx = (i) => x(i) + barW / 2;
      const line = (key, cls) => {
        const pts = durDays.filter((d) => d[key] != null);
        return pts.length > 1 ? `<polyline class="trend-line ${cls}" points="${pts.map((d) => `${cx(d.i).toFixed(1)},${yAt(d[key]).toFixed(1)}`).join(' ')}"></polyline>` : '';
      };
      const dots = durDays.map((d) => `<circle class="trend-dot p50" cx="${cx(d.i).toFixed(1)}" cy="${yAt(d.p50).toFixed(1)}" r="3"></circle>${d.p90 != null ? `<circle class="trend-dot p90" cx="${cx(d.i).toFixed(1)}" cy="${yAt(d.p90).toFixed(1)}" r="3"></circle>` : ''}<rect class="sched-hit" x="${(left + d.i * colW).toFixed(1)}" y="${top}" width="${colW.toFixed(1)}" height="${H - top - bottom}"${tip(`${days[d.i].date}\nP50 ${dur(d.p50)} · P90 ${dur(d.p90)}`)}></rect>`).join('');
      durSvg = `<svg class="trend-svg ci-daily-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`${catalogItem.name} 每日成功耗时 P50/P90`)}">
        <text class="trend-tick" x="${left - 6}" y="${top + 8}" text-anchor="end">${esc(compactDur(vmax))}</text>
        <line class="trend-grid" x1="${left}" x2="${W - right}" y1="${H - bottom}" y2="${H - bottom}"></line>
        ${line('p90', 'p90')}${line('p50', 'p50')}${dots}${xTicks(H - 6)}
      </svg>`;
    }
    const s = shard.stats_30d || catalogItem.stats_30d || {};
    let reading = '';
    if (s.median_duration_s != null && s.p90_duration_s != null) {
      const gap = s.p90_duration_s - s.median_duration_s;
      reading = gap > Math.max(60, s.median_duration_s * 0.5)
        ? `近 30 天 P90 比 P50 高约 ${dur(gap)}：少数运行明显更慢，可在下方最近运行里按耗时对比。`
        : `近 30 天 P50 ${dur(s.median_duration_s)}、P90 ${dur(s.p90_duration_s)}，耗时比较稳定。`;
    }
    return `<section class="card ci-daily-card" aria-label="每日结果与耗时">
      <div class="ci-card-head"><div class="ci-card-title-wrap"><h3>近 ${win} 天每日结果与耗时</h3><span class="sub">按全部运行统计，不受上方分支/事件筛选影响</span></div></div>
      <div class="ci-daily-grid">
        <figure>${resultsSvg}<figcaption class="ci-legend"><span><i class="ci-pill-sw success"></i>成功</span><span><i class="ci-pill-sw failure"></i>失败</span><span><i class="ci-pill-sw cancelled"></i>取消</span><span><i class="ci-pill-sw skipped"></i>跳过</span><span class="muted">上下两行各用各的刻度</span></figcaption></figure>
        <figure>${durSvg}<figcaption class="ci-legend"><span><i class="ci-line-sw p50"></i>P50</span><span><i class="ci-line-sw p90"></i>P90</span><span class="muted">${esc(reading)}</span></figcaption></figure>
      </div>
    </section>`;
  }

  function renderHotspots(shard) {
    const spots = shard?.failure_hotspots;
    if (!Array.isArray(spots)) return '';
    const inspected = shard.failed_runs_inspected || 0;
    const failures30 = shard.stats_30d?.failure || 0;
    const body = spots.length
      ? `<div class="table-wrap"><table class="ci-hotspot-table"><thead><tr><th>失败 Job</th><th>失败步骤</th><th class="num">次数</th><th>最近一次</th></tr></thead><tbody>${spots.map((h) => `<tr>
          <td><strong>${esc(h.job)}</strong></td>
          <td>${h.step ? esc(h.step) : '<span class="muted">未记录步骤</span>'}</td>
          <td class="num">${n(h.count)}</td>
          <td class="nowrap">${extLink(h.last_url, esc(ago(h.last_at)))}</td>
        </tr>`).join('')}</tbody></table></div>`
      : `<div class="empty small">${failures30 && !inspected ? `近 30 天有 ${n(failures30)} 次失败，还没有采集到这些运行的 Job 明细` : '近 30 天没有失败'}</div>`;
    return `<section class="card ci-hotspot-card" aria-label="失败集中在哪">
      <div class="ci-card-head"><div class="ci-card-title-wrap"><h3>失败集中在哪</h3><span class="sub">${inspected ? `最近 ${n(inspected)} 次失败运行，` : ''}按 Job 和失败步骤汇总</span></div></div>
      ${body}
    </section>`;
  }

  // ------------------------------------------------ single workflow SVG chart
  function drawCharts() {
    const ctx = CI_STATE.context;
    if (!ctx || !CI_STATE.selected) return;
    const key = CI_STATE.selected;
    const box = document.querySelector(`[data-wf-chart="${CSS.escape ? CSS.escape(key) : key}"]`);
    if (!box) return;
    const cacheKey = `${ctx.line?.key || 'default'}:${key}`;
    const shard = CI_STATE.shards.get(cacheKey)?.data;
    const catalogItem = (ctx.ciData?.catalog || []).find((w) => w.key === key);
    if (!shard || !catalogItem) return;

    const view = computeFilteredWorkflowView(shard, catalogItem);
    const pickedKey = CI_STATE.detailMetrics[key];
    const option = view.metricOptions.find((o) => o.key === pickedKey) || view.metricOptions[0];
    if (!option) {
      box.innerHTML = '<div class="empty">暂无可绘制的指标数据</div>';
      return;
    }

    // Oldest-first completed runs with finite numeric values for selected metric.
    const chrono = view.filteredRuns.slice().reverse();
    const points = chrono
      .map((run) => ({ run, value: option.value(run) }))
      .filter((p) => typeof p.value === 'number' && Number.isFinite(p.value));

    if (!points.length) {
      box.innerHTML = '<div class="empty">当前筛选范围内没有该指标的数值样本</div>';
      return;
    }

    const width = Math.max(280, Math.floor(box.clientWidth || 460));
    const height = 210, left = 54, right = 18, top = 14, bottom = 26, count = points.length;
    const values = points.map((p) => p.value);
    const vmin = Math.min(...values), vmax = Math.max(...values);
    const raw = (vmax - vmin || Math.abs(vmax) * 0.1 || 1) / 4;
    const power = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 5, 10].map((u) => u * power).find((size) => raw <= size) || raw;
    let lo = Math.floor(vmin / step) * step;
    let hi = Math.ceil(vmax / step) * step;
    if (lo === hi) { lo -= step; hi += step; }
    if (vmin >= 0 && lo < 0) lo = 0;

    const xAt = (i) => (count > 1 ? left + (i * (width - left - right)) / (count - 1) : (left + width - right) / 2);
    const yAt = (v) => top + (1 - (v - lo) / (hi - lo)) * (height - top - bottom);
    const fmtTick = (v) => (option.unit === 's' ? compactDur(v) : option.unit === '%' ? `${v}%` : n(v));

    const gridSteps = Math.max(1, Math.min(8, Math.round((hi - lo) / step)));
    const grid = Array.from({ length: gridSteps + 1 }, (_, i) => lo + i * step).map((v) =>
      `<line class="trend-grid" x1="${left}" x2="${width - right}" y1="${yAt(v).toFixed(1)}" y2="${yAt(v).toFixed(1)}"></line>`
      + `<text class="trend-tick" x="${left - 6}" y="${(yAt(v) + 4).toFixed(1)}" text-anchor="end">${esc(fmtTick(v))}</text>`
    ).join('');

    const every = Math.max(1, Math.ceil((count * 58) / Math.max(1, width - left - right)));
    const xLabels = [];
    for (let i = count - 1; i >= 0; i -= every) {
      xLabels.push(`<text class="trend-tick" x="${xAt(i).toFixed(1)}" y="${height - 6}" text-anchor="middle">${esc(shortDate(points[i].run.created_at))}</text>`);
    }

    const polyline = count > 1
      ? `<polyline class="trend-line" style="--c: var(--s1)" points="${points.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p.value).toFixed(1)}`).join(' ')}"></polyline>`
      : '';

    const marks = points.map((p, i) => {
      const ok = p.run.conclusion === 'success';
      const x = xAt(i).toFixed(1), y = yAt(p.value).toFixed(1);
      const text = `${fmtDate(p.run.created_at)} · ${CONCLUSION_NAME[p.run.conclusion] || p.run.conclusion || '未知'}${p.run.sha ? ` · ${p.run.sha}` : ''}\n${option.label}：${formatMetricValue(p.value, option.unit)}`;
      return `<circle class="${ok ? 'trend-dot' : 'sched-miss'}" style="--c: var(--s1)" cx="${x}" cy="${y}" r="4"></circle>`
        + `<circle class="sched-hit" cx="${x}" cy="${y}" r="12" tabindex="0"${tip(text)}></circle>`;
    }).join('');

    const sources = [...new Set(points.map((p) => p.run.results?.source).filter(Boolean))].map((s) => SOURCE_LABEL[s] || s);
    const sourceText = option.isExtracted && sources.length ? `数据来源：${sources.join('、')}` : '数据来源：GitHub Actions 运行记录';

    box.innerHTML = `<svg class="trend-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(`${catalogItem.name}：${option.label}趋势，共 ${count} 次运行`)}">${grid}${xLabels.join('')}${polyline}${marks}</svg>`
      + `<figcaption class="muted small">实心点 = 运行成功，空心红圈 = 运行失败/其他；${esc(sourceText)}${lo > 0 ? `；纵轴从 ${esc(fmtTick(lo))} 开始` : ''}。</figcaption>`;
  }

  // ------------------------------------------------------------- shard loader
  function shardVersionFor(url, snap) {
    const rel = url.startsWith('./data/') ? url.slice('./data/'.length) : '';
    const manifest = typeof window !== 'undefined' ? window.GSB?.manifest?.() : null;
    const digest = rel && manifest?.assets && typeof manifest.assets[rel] === 'string'
      ? manifest.assets[rel].trim()
      : '';
    return { digest, version: digest || snap?.generated_at || '' };
  }

  async function ensureShardLoaded(key, ciData, line, snap, rerender) {
    const rawPath = ciData?.workflow_shards?.[key];
    const url = safeShardUrl(rawPath);
    if (!url) return;
    const lineKey = line?.key || 'default';
    const cacheKey = `${lineKey}:${key}`;
    const { digest, version } = shardVersionFor(url, snap);
    const existing = CI_STATE.shards.get(cacheKey);
    if (existing && existing.generatedAt === version && (existing.status === 'ok' || existing.status === 'loading')) {
      return;
    }

    const token = ++CI_STATE.fetchToken;
    CI_STATE.shards.set(cacheKey, {
      status: existing?.data ? 'ok' : 'loading',
      key,
      generatedAt: version,
      data: existing?.data,
    });

    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      let data;
      try {
        const fetchUrl = digest ? `${url}?v=${encodeURIComponent(digest)}` : url;
        const fetchCache = digest ? 'default' : 'no-cache';
        const res = await fetch(fetchUrl, { cache: fetchCache, signal: ctrl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        data = await res.json();
      } finally {
        clearTimeout(timer);
      }
      CI_STATE.shards.set(cacheKey, { status: 'ok', key, generatedAt: version, data });
      // Guard against stale async completion after switching tabs, lines, or workflows.
      if (
        CI_STATE.selected === key
        && CI_STATE.lineKey === lineKey
        && shardVersionFor(url, CI_STATE.context?.snap).version === version
      ) {
        rerender();
      }
    } catch (err) {
      if (existing?.data) {
        // Keep stale-while-revalidate data visible if background refresh fails.
        return;
      }
      CI_STATE.shards.set(cacheKey, {
        status: 'error',
        key,
        generatedAt: version,
        error: err?.name === 'AbortError' ? '读取分片超时，请重试。' : `读取分片失败：${err?.message || err}`,
      });
      if (token === CI_STATE.fetchToken && CI_STATE.selected === key && CI_STATE.lineKey === lineKey) {
        rerender();
      }
    }
  }

  // -------------------------------------------------- bidirectional highlight
  const LINKED_ROWS = '.ci-cal-row[data-wf-key], .ci-list-row[data-wf-key]';
  const linkedRow = (key) => document.querySelector(`#tab-ci :is(.ci-cal-row, .ci-list-row)[data-wf-key="${CSS.escape ? CSS.escape(key) : key}"]`);

  function applyHoverLink(wfKeys) {
    const root = document.getElementById('tab-ci');
    if (!root) return;
    const keySet = new Set(wfKeys || []);
    const active = keySet.size > 0;
    const nodeIds = new Set([...keySet].map((k) => `wf:${k}`));

    // Find connected trigger/downstream nodes via edges.
    const connectedIds = new Set(nodeIds);
    root.querySelectorAll('.topo-edge').forEach((edge) => {
      const from = edge.dataset.from, to = edge.dataset.to;
      const hit = nodeIds.has(from) || nodeIds.has(to);
      edge.classList.toggle('is-linked', active && hit);
      edge.classList.toggle('is-dimmed', active && !hit);
      if (hit) {
        connectedIds.add(from);
        connectedIds.add(to);
      }
    });
    root.querySelectorAll('.topo-label').forEach((lb) => {
      const hit = nodeIds.has(lb.dataset.from) || nodeIds.has(lb.dataset.to);
      lb.classList.toggle('is-dimmed', active && !hit);
    });
    root.querySelectorAll('.topo-node[data-topo-node]').forEach((node) => {
      const id = node.dataset.topoNode;
      const hit = connectedIds.has(id);
      node.classList.toggle('is-linked', active && nodeIds.has(id));
      node.classList.toggle('is-dimmed', active && !hit);
    });
    root.querySelectorAll(LINKED_ROWS).forEach((row) => {
      const hit = keySet.has(row.dataset.wfKey);
      row.classList.toggle('is-linked', active && hit);
    });
  }

  // ------------------------------------------------------------------ render
  function render(ciSec, line, snap, opts = {}) {
    const d = ciSec?.data;
    if (!d || !Array.isArray(d.catalog)) return '';
    const lineKey = line?.key || 'default';
    CI_STATE.lineKey = lineKey;
    CI_STATE.context = { ciSec, ciData: d, line, snap, rerender: opts.rerender || (() => {}) };

    ensureExpandedInitialized(d, lineKey);
    const selectedKey = resolveSelected(d, opts.hashSection);
    const selectedItem = selectedKey ? d.catalog.find((w) => w.key === selectedKey) : null;

    if (selectedItem && opts.fetchShard !== false) {
      void ensureShardLoaded(selectedItem.key, d, line, snap, opts.rerender || (() => {}));
    }

    if (!selectedItem && hasHealthModel(d)) {
      // Overview: no sidebar, the CI list itself is the searchable navigation (design 3.1).
      const listHtml = CI_STATE.listView === 'calendar'
        ? `<div class="ci-calendar-switch">${renderListTools(false)}</div>${renderPanoramaCalendar(d, line)}`
        : renderCiList(d);
      return `<div class="ci-shell" data-ci-mode="overview">
        <div class="ci-main">${renderHealthOverview(d)}${renderProblemList(d)}${renderCapacityMonitor(d)}${listHtml}${renderTopologyCard(d)}</div>
      </div>`;
    }

    const sidebarHtml = renderSidebar(d, selectedKey);
    const mainHtml = selectedItem
      ? renderSingleWorkflow(d, line, selectedItem)
      : `${renderAlertStrip(d)}${renderCapacityMonitor(d)}${renderPanoramaCalendar(d, line)}${renderTopologyCard(d)}`;

    return `<div class="ci-shell" data-ci-mode="${selectedItem ? 'single' : 'panorama'}">
      ${sidebarHtml}
      <div class="ci-main">${mainHtml}</div>
    </div>`;
  }

  // -------------------------------------------------------------- event wiring
  function bindEvents(getRerender) {
    if (typeof document === 'undefined' || document.documentElement.dataset.gsbCiBound === '1') return;
    document.documentElement.dataset.gsbCiBound = '1';

    const triggerRerender = () => {
      const fn = getRerender?.();
      if (typeof fn === 'function') fn();
    };

    const navigateWorkflow = (key) => {
      CI_STATE.mobileDrawerOpen = false;
      const targetHash = key ? `#ci/${encodeURIComponent(key)}` : '#ci';
      if (location.hash !== targetHash) {
        location.hash = targetHash;
      } else {
        if (CI_STATE.selected !== (key || null)) {
          CI_STATE.selected = key || null;
          resetDetailFilters();
        }
        triggerRerender();
      }
    };

    document.addEventListener('click', (ev) => {
      if (!ev.target.closest?.('#tab-ci')) return;

      const selectEl = ev.target.closest('[data-ci-select]');
      if (selectEl) {
        ev.preventDefault();
        navigateWorkflow(selectEl.dataset.ciSelect || '');
        return;
      }

      const mobileToggle = ev.target.closest('[data-ci-mobile-drawer]');
      if (mobileToggle) {
        CI_STATE.mobileDrawerOpen = !CI_STATE.mobileDrawerOpen;
        triggerRerender();
        return;
      }

      const owin = ev.target.closest('[data-ci-owin]');
      if (owin) {
        CI_STATE.overviewWindow = owin.dataset.ciOwin === '7d' ? '7d' : '30d';
        triggerRerender();
        return;
      }

      const capPoolBtn = ev.target.closest('[data-ci-cap-pool]');
      if (capPoolBtn) {
        CI_STATE.capacityPool = capPoolBtn.dataset.ciCapPool || 'all';
        CI_STATE.capacityQueuedOpen = false;
        triggerRerender();
        return;
      }

      const capPoolRow = ev.target.closest('[data-ci-cap-pool-row]');
      if (capPoolRow) {
        const picked = capPoolRow.dataset.ciCapPoolRow || 'all';
        CI_STATE.capacityPool = CI_STATE.capacityPool === picked ? 'all' : picked;
        CI_STATE.capacityQueuedOpen = false;
        triggerRerender();
        return;
      }

      const capQueuedToggle = ev.target.closest('[data-ci-cap-queued-toggle]');
      if (capQueuedToggle) {
        CI_STATE.capacityQueuedOpen = !CI_STATE.capacityQueuedOpen;
        triggerRerender();
        return;
      }

      const capTopSort = ev.target.closest('[data-ci-cap-top-sort]');
      if (capTopSort) {
        CI_STATE.capacityTopSort = capTopSort.dataset.ciCapTopSort === 'hours' ? 'hours' : 'queue';
        triggerRerender();
        return;
      }

      const locatePool = ev.target.closest('[data-ci-locate-pool]');
      if (locatePool) {
        const targetPool = locatePool.dataset.ciLocatePool || 'all';
        CI_STATE.capacityPool = targetPool;
        CI_STATE.capacityQueuedOpen = false;
        triggerRerender();
        requestAnimationFrame(() => {
          document.getElementById('ci-capacity-monitor')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
        return;
      }

      const listView = ev.target.closest('[data-ci-list-view]');
      if (listView) {
        CI_STATE.listView = listView.dataset.ciListView === 'calendar' ? 'calendar' : 'list';
        triggerRerender();
        return;
      }

      const foldedToggle = ev.target.closest('[data-ci-folded-toggle]');
      if (foldedToggle) {
        CI_STATE.listFoldedOpen = !CI_STATE.listFoldedOpen;
        triggerRerender();
        return;
      }

      const sfilter = ev.target.closest('[data-ci-sfilter]');
      if (sfilter) {
        CI_STATE.sidebarFilter = sfilter.dataset.ciSfilter || 'all';
        triggerRerender();
        return;
      }

      const removedToggle = ev.target.closest('[data-ci-removed-toggle]');
      if (removedToggle) {
        CI_STATE.sidebarRemovedOpen = !CI_STATE.sidebarRemovedOpen;
        triggerRerender();
        return;
      }

      const alertOtherToggle = ev.target.closest('[data-ci-alert-other-toggle]');
      if (alertOtherToggle) {
        CI_STATE.alertOtherExpanded = !CI_STATE.alertOtherExpanded;
        triggerRerender();
        return;
      }

      const topoFilter = ev.target.closest('[data-ci-topo-filter]');
      if (topoFilter) {
        CI_STATE.topoFilter = topoFilter.dataset.ciTopoFilter || 'all';
        triggerRerender();
        return;
      }

      const groupBtn = ev.target.closest('[data-ci-group]');
      if (groupBtn) {
        CI_STATE.groupMode = groupBtn.dataset.ciGroup || 'trigger';
        triggerRerender();
        return;
      }

      const winBtn = ev.target.closest('[data-ci-win]');
      if (winBtn) {
        CI_STATE.dayWindow = Number(winBtn.dataset.ciWin) === 30 ? 30 : 12;
        triggerRerender();
        return;
      }

      const expandCycle = ev.target.closest('[data-ci-expand-cycle]');
      if (expandCycle) {
        const catalog = CI_STATE.context?.ciData?.catalog || [];
        if (CI_STATE.expandMode === 'collapsed') {
          CI_STATE.expandMode = 'alerts';
          CI_STATE.expandedKeys = new Set(catalog.filter(hasEffectiveAlert).map((w) => w.key));
        } else if (CI_STATE.expandMode === 'alerts') {
          CI_STATE.expandMode = 'all';
          CI_STATE.expandedKeys = new Set(catalog.filter((w) => w.state === 'active' && !w.reusable_only).map((w) => w.key));
        } else if (CI_STATE.expandMode === 'all') {
          CI_STATE.expandMode = 'collapsed';
          CI_STATE.expandedKeys = new Set();
        } else if (CI_STATE.expandedKeys.size > 0) {
          CI_STATE.expandMode = 'collapsed';
          CI_STATE.expandedKeys = new Set();
        } else {
          CI_STATE.expandMode = 'alerts';
          CI_STATE.expandedKeys = new Set(catalog.filter(hasEffectiveAlert).map((w) => w.key));
        }
        triggerRerender();
        return;
      }

      const expandBtn = ev.target.closest('[data-ci-expand]');
      if (expandBtn) {
        const k = expandBtn.dataset.ciExpand;
        if (CI_STATE.expandedKeys.has(k)) CI_STATE.expandedKeys.delete(k);
        else CI_STATE.expandedKeys.add(k);
        CI_STATE.expandMode = 'custom';
        triggerRerender();
        return;
      }

      // Clicking a workflow node in SVG topology locates & expands it in the calendar below.
      const topoWf = ev.target.closest('.topo-wf[data-wf-key]');
      if (topoWf) {
        const k = topoWf.dataset.wfKey;
        if (k) {
          CI_STATE.expandedKeys.add(k);
          CI_STATE.expandMode = 'custom';
          triggerRerender();
          requestAnimationFrame(() => {
            const row = linkedRow(k);
            if (row) {
              row.scrollIntoView({ behavior: 'smooth', block: 'center' });
              applyHoverLink([k]);
              setTimeout(() => applyHoverLink([]), 1600);
            }
          });
        }
        return;
      }

      // Clicking a trigger group node in SVG topology highlights its connected workflows in calendar.
      const topoTrg = ev.target.closest('.topo-trigger[data-trigger-keys]');
      if (topoTrg) {
        const keys = (topoTrg.dataset.triggerKeys || '').split(',').filter(Boolean);
        if (keys.length) {
          applyHoverLink(keys);
          const firstRow = linkedRow(keys[0]);
          firstRow?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          setTimeout(() => applyHoverLink([]), 1600);
        }
        return;
      }

      const dBranch = ev.target.closest('[data-ci-dbranch]');
      if (dBranch) {
        CI_STATE.detailBranch = dBranch.dataset.ciDbranch || '';
        triggerRerender();
        return;
      }

      const dEvent = ev.target.closest('[data-ci-devent]');
      if (dEvent) {
        CI_STATE.detailEvent = dEvent.dataset.ciDevent || '';
        triggerRerender();
        return;
      }

      const dDays = ev.target.closest('[data-ci-ddays]');
      if (dDays) {
        CI_STATE.detailDays = Number(dDays.dataset.ciDdays) || 30;
        triggerRerender();
        return;
      }

      const runExpand = ev.target.closest('[data-ci-run-expand]');
      if (runExpand) {
        const runId = Number(runExpand.dataset.ciRunExpand);
        const wfKey = runExpand.dataset.ciRunWf;
        if (wfKey) {
          if (!CI_STATE.expandedRuns[wfKey]) CI_STATE.expandedRuns[wfKey] = new Set();
          if (CI_STATE.expandedRuns[wfKey].has(runId)) CI_STATE.expandedRuns[wfKey].delete(runId);
          else CI_STATE.expandedRuns[wfKey].add(runId);
          triggerRerender();
        }
        return;
      }

      const reloadShard = ev.target.closest('[data-ci-reload-shard]');
      if (reloadShard) {
        const k = reloadShard.dataset.ciReloadShard;
        const lineKey = CI_STATE.lineKey || 'default';
        CI_STATE.shards.delete(`${lineKey}:${k}`);
        triggerRerender();
      }
    });

    document.addEventListener('input', (ev) => {
      const search = ev.target.closest?.('#tab-ci [data-ci-search], #tab-ci [data-ci-list-search]');
      if (!search) return;
      const attr = search.hasAttribute('data-ci-list-search') ? 'data-ci-list-search' : 'data-ci-search';
      if (attr === 'data-ci-list-search') CI_STATE.listQuery = search.value;
      else CI_STATE.sidebarQuery = search.value;
      const pos = search.selectionStart;
      triggerRerender();
      const again = document.querySelector(`#tab-ci [${attr}]`);
      if (again) {
        again.focus();
        try { again.setSelectionRange(pos, pos); } catch { /* ignore */ }
      }
    });

    document.addEventListener('change', (ev) => {
      const only = ev.target.closest?.('#tab-ci [data-ci-problems-only]');
      if (only) {
        CI_STATE.listProblemsOnly = only.checked;
        triggerRerender();
        return;
      }
      const pick = ev.target.closest?.('#tab-ci [data-wf-metric]');
      if (!pick) return;
      CI_STATE.detailMetrics[pick.dataset.wfMetric] = pick.value;
      drawCharts();
    });

    // Bidirectional hover link between SVG topology and Panorama calendar rows.
    document.addEventListener('mouseover', (ev) => {
      if (!ev.target.closest?.('#tab-ci')) return;
      const topoWf = ev.target.closest('.topo-node[data-wf-key]');
      if (topoWf) { applyHoverLink([topoWf.dataset.wfKey]); return; }
      const topoTrg = ev.target.closest('.topo-trigger[data-trigger-keys]');
      if (topoTrg) { applyHoverLink((topoTrg.dataset.triggerKeys || '').split(',').filter(Boolean)); return; }
      const calRow = ev.target.closest(LINKED_ROWS);
      if (calRow) { applyHoverLink([calRow.dataset.wfKey]); return; }
    });
    document.addEventListener('mouseout', (ev) => {
      if (!ev.target.closest?.('#tab-ci')) return;
      const leaving = ev.target.closest(`.topo-node[data-wf-key], .topo-trigger[data-trigger-keys], ${LINKED_ROWS}`);
      if (leaving && !leaving.contains(ev.relatedTarget)) {
        applyHoverLink([]);
      }
    });

    // Keyboard activation for SVG nodes and Escape to close mobile workflow drawer.
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && CI_STATE.mobileDrawerOpen) {
        CI_STATE.mobileDrawerOpen = false;
        triggerRerender();
        return;
      }
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const node = ev.target.closest?.('#tab-ci .topo-node[role="button"], #tab-ci [data-ci-cap-pool-row][role="button"]');
      if (!node) return;
      ev.preventDefault();
      node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  window.GSBCiView = {
    render,
    drawCharts,
    bindEvents,
    state: CI_STATE,
    safeShardUrl,
    computeFilteredWorkflowView,
    renderTopologySvg,
    renderPanoramaCalendar,
    renderSingleWorkflow,
    renderHealthOverview,
    renderProblemList,
    renderCapacityMonitor,
    renderWorkflowQueueDetails,
    renderCiList,
    triggerPillsForCatalog,
    dedupeWorkflowCalls,
  };
})();
