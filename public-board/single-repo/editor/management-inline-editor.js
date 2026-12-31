/* Authenticated-only in-place canvas editor for `#management` public board tab.
 * Served EXCLUSIVELY inside authenticated editor-preview/<token> sessions and activated ONLY after
 * consoleOrigin + nonce verified postMessage handshake. Never shipped to public visitors. */
(() => {
  'use strict';

  const cfg = window.__LP_MGMT_INLINE_CFG__;
  if (!cfg || !cfg.consoleOrigin || !cfg.nonce) return;

  const PARENT_ORIGIN = cfg.consoleOrigin;
  const NONCE = cfg.nonce;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const SVG_ICONS = {
    lock: '<svg class="ie-svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.2" y="7" width="9.6" height="6.8" rx="1.6"/><path d="M5.2 7V5a2.8 2.8 0 0 1 5.6 0v2"/></svg>',
    trash: '<svg class="ie-svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.2h11M6 4.2V2.8h4v1.4M4.3 4.2l.6 9h6.2l.6-9M6.7 6.8v4.2M9.3 6.8v4.2"/></svg>',
    link: '<svg class="ie-svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.8 9.2l2.4-2.4M5.4 6.6L3.8 8.2a2.4 2.4 0 1 0 3.4 3.4l1.6-1.6M10.6 9.4l1.6-1.6a2.4 2.4 0 0 0-3.4-3.4L7.2 6"/></svg>',
    pin: '<svg class="ie-svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.8 2.5l3.7 3.7-1.4 1.4-1.2-.5-2.6 2.6.6 2.3-1.2 1.2-2.2-2.2-2.8 2.8-.7-.7 2.8-2.8-2.2-2.2 1.2-1.2 2.3.6 2.6-2.6-.5-1.2z"/></svg>',
    eye: '<svg class="ie-svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="1.8"/></svg>',
  };

  function iconSpan(name) {
    const s = document.createElement('span');
    s.innerHTML = SVG_ICONS[name] || '';
    return s.firstElementChild || s;
  }

  function autoGrowTextarea(ta) {
    const resize = () => {
      if (!ta.isConnected) return;
      ta.style.height = 'auto';
      ta.style.height = `${Math.max(28, ta.scrollHeight)}px`;
    };
    ta.addEventListener('input', resize);
    if (typeof ResizeObserver === 'function') {
      let lastW = 0;
      const ro = new ResizeObserver(() => {
        if (!ta.isConnected) { ro.disconnect(); return; }
        const w = Math.round(ta.getBoundingClientRect().width);
        if (w > 0 && w !== lastW) {
          lastW = w;
          resize();
        }
      });
      ro.observe(ta);
    }
    requestAnimationFrame(resize);
    setTimeout(resize, 80);
    return ta;
  }

  const HEALTH_OPTIONS = [
    { key: 'on_track', label: '整体正常推进', tone: 'good' },
    { key: 'at_risk', label: '存在风险', tone: 'warn' },
    { key: 'attention', label: '需重点关注', tone: 'bad' },
  ];
  const ROADMAP_STATUS_OPTIONS = [
    { key: 'done', label: '已完成', tone: 'good' },
    { key: 'on_track', label: '按计划', tone: 'info' },
    { key: 'at_risk', label: '有风险', tone: 'warn' },
    { key: 'delayed', label: '延期', tone: 'bad' },
    { key: 'not_started', label: '未开始', tone: 'neutral' },
  ];
  const WEEKLY_STATUS_OPTIONS = [
    { key: 'done', label: '已完成', tone: 'good' },
    { key: 'in_progress', label: '进行中', tone: 'info' },
    { key: 'at_risk', label: '有风险', tone: 'warn' },
    { key: 'blocked', label: '已阻塞', tone: 'bad' },
    { key: 'not_started', label: '未开始', tone: 'neutral' },
  ];
  const TASK_STATUS_OPTIONS = [
    { key: 'in_progress', label: '进行中', tone: 'info' },
    { key: 'done', label: '已完成', tone: 'good' },
    { key: 'at_risk', label: '有风险', tone: 'warn' },
    { key: 'blocked', label: '已阻塞', tone: 'bad' },
    { key: 'not_started', label: '未开始', tone: 'neutral' },
    { key: 'closed', label: '已关闭', tone: 'neutral' },
  ];
  const FILTER_SCOPE_OPTIONS = {
    prs: [
      { key: 'open', label: '开放中 PR' },
      { key: 'recent_merged', label: '近 30 天已合入 PR' },
      { key: 'all', label: '开放 + 近 30 天已闭' },
    ],
    issues: [
      { key: 'open', label: '开放中 Issue' },
      { key: 'closed_recent', label: '近 30 天已关闭 Issue' },
      { key: 'all', label: '开放 + 近 30 天已关' },
    ],
  };
  const WEEKLY_ALL_META = {
    done: { label: '已完成', tone: 'good' },
    in_progress: { label: '进行中', tone: 'info' },
    at_risk: { label: '有风险', tone: 'warn' },
    blocked: { label: '已阻塞', tone: 'bad' },
    adjusted: { label: '已调整', tone: 'warn' },
    closed: { label: '已关闭', tone: 'neutral' },
    not_started: { label: '未开始', tone: 'neutral' },
  };
  const CHANGE_ACTION_META = {
    adjust: { label: '调整计划', tone: 'warn' },
    defer: { label: '顺延处理', tone: 'warn' },
    close: { label: '关闭记录', tone: 'neutral' },
  };
  const TONE_OPTIONS = [
    { key: 'good', label: '绿', color: '#16a34a' },
    { key: 'info', label: '蓝', color: '#2a78d6' },
    { key: 'warn', label: '黄', color: '#d97706' },
    { key: 'bad', label: '红', color: '#dc2626' },
    { key: 'neutral', label: '灰', color: '#898781' },
  ];

  const shortStamp = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '';
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}/${dd} ${hh}:${mi}`;
  };

  const genId = (prefix) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  function parseNumberList(text) {
    const out = [];
    const seen = new Set();
    for (const raw of String(text || '').split(/[\s,，;；#]+/)) {
      const clean = raw.trim();
      if (!clean || !/^\d+$/.test(clean)) continue;
      const num = Number(clean);
      if (!Number.isSafeInteger(num) || num < 1 || seen.has(num)) continue;
      seen.add(num);
      out.push(num);
      if (out.length >= 10) break;
    }
    return out;
  }

  function parseRefs(text) {
    const out = [];
    const seen = new Set();
    for (const raw of String(text || '').split(/[\s,，;；]+/)) {
      const clean = raw.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
      if (out.length >= 10) break;
    }
    return out;
  }

  function splitGfmRowRaw(line) {
    let t = String(line ?? '').trim();
    if (t.startsWith('|')) t = t.slice(1);
    if (t.endsWith('|')) {
      let bs = 0;
      for (let i = t.length - 2; i >= 0 && t[i] === '\\'; i--) bs++;
      if (bs % 2 === 0) t = t.slice(0, -1);
    }
    const cells = [];
    let cur = '';
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (ch === '\\' && i + 1 < t.length && (t[i + 1] === '|' || t[i + 1] === '\\')) {
        cur += t[i + 1];
        i++;
        continue;
      }
      if (ch === '|') {
        cells.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  function parsePureGfmTable(markdown) {
    const raw = String(markdown || '').replace(/\r\n?/g, '\n').trim();
    if (!raw) return null;
    const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) return null;
    if (!lines[0].includes('|') || !lines[1].includes('|')) return null;
    const sepCells = splitGfmRowRaw(lines[1]);
    if (!sepCells.length || !sepCells.every((c) => /^:?-{3,}:?$/.test(c))) return null;
    const headers = splitGfmRowRaw(lines[0]);
    if (!headers.length) return null;
    const rows = [];
    for (let i = 2; i < lines.length; i++) {
      if (!lines[i].includes('|')) return null;
      const cells = splitGfmRowRaw(lines[i]);
      const normalized = headers.map((_, idx) => cells[idx] ?? '');
      rows.push(normalized);
    }
    return { headers, rows };
  }

  function serializeGfmTable(headers, rows) {
    const cleanCell = (s) => String(s ?? '')
      .replace(/\\/g, '\\\\')
      .replace(/\|/g, '\\|')
      .replace(/\r?\n/g, ' ')
      .trim();
    const h = headers.map((c, idx) => cleanCell(c) || `列 ${idx + 1}`);
    const sep = h.map(() => '---');
    const lines = [
      `| ${h.join(' | ')} |`,
      `| ${sep.join(' | ')} |`,
    ];
    for (const r of rows) {
      const cells = h.map((_, idx) => cleanCell(r[idx] ?? ''));
      lines.push(`| ${cells.join(' | ')} |`);
    }
    return lines.join('\n');
  }

  function cloneRoadmap(list) {
    return (Array.isArray(list) ? list : []).map((m) => ({
      id: m.id || genId('rm'),
      title: String(m.title || ''),
      target_date: String(m.target_date || ''),
      status: String(m.status || 'on_track'),
      progress: Math.max(0, Math.min(100, Math.round(Number(m.progress) || 0))),
      summary: String(m.summary || ''),
    }));
  }

  function cloneTaskItems(list, prefix) {
    return (Array.isArray(list) ? list : []).map((it) => ({
      id: it.id || genId(prefix),
      title: String(it.title || ''),
      status: String(it.status || 'in_progress'),
      progress: Math.max(0, Math.min(100, Math.round(Number(it.progress) || 0))),
      owner: String(it.owner || ''),
      note: String(it.note || ''),
      refs: Array.isArray(it.refs) ? [...it.refs] : [],
      lineage_id: it.lineage_id || null,
      inherited_from: it.inherited_from || null,
      inherited_untouched: it.inherited_untouched === true,
    }));
  }

  function cloneLabelRule(rule) {
    if (!rule || typeof rule !== 'object') {
      return { op: 'and', rules: [{ op: 'label', label: '' }] };
    }
    if (rule.op === 'label') {
      return { op: 'label', label: String(rule.label || '') };
    }
    if (rule.op === 'not') {
      return { op: 'not', rule: cloneLabelRule(rule.rule) };
    }
    if (rule.op === 'and' || rule.op === 'or') {
      const children = Array.isArray(rule.rules) && rule.rules.length
        ? rule.rules.map(cloneLabelRule)
        : [{ op: 'label', label: '' }];
      return { op: rule.op, rules: children };
    }
    return { op: 'and', rules: [{ op: 'label', label: '' }] };
  }

  function cloneFilterGroups(raw) {
    const cloneList = (list, prefix, allowedScopes) => (Array.isArray(list) ? list : []).map((g) => ({
      id: g.id || genId(prefix),
      title: String(g.title || ''),
      scope: allowedScopes.includes(g.scope) ? g.scope : 'open',
      rule: cloneLabelRule(g.rule),
      max_items: Math.max(1, Math.min(100, Math.round(Number(g.max_items) || 20))),
    }));
    return {
      prs: cloneList(raw?.prs, 'prg', ['open', 'recent_merged', 'all']),
      issues: cloneList(raw?.issues, 'isg', ['open', 'closed_recent', 'all']),
    };
  }

  function cloneEmbeddedWidgets(list) {
    return (Array.isArray(list) ? list : []).map((w) => ({
      id: w.id || genId('ew'),
      slug: String(w.slug || '').trim().toLowerCase(),
      title: String(w.title || ''),
      entry: String(w.entry || ''),
      placement: w.placement === 'replace_scheduled_ci' ? 'replace_scheduled_ci' : 'section',
      height: Number.isFinite(Number(w.height)) && Number(w.height) >= 240 && Number(w.height) <= 2400
        ? Math.round(Number(w.height))
        : 480,
    })).filter((w) => w.slug);
  }

  function cloneEcosystemSection(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      layout: src.layout === 'markdown' ? 'markdown' : 'items',
      inherited_from: src.inherited_from || null,
      inherited_untouched: src.inherited_untouched === true,
      badges: Array.isArray(src.badges) ? src.badges.map((b) => ({ text: String(b.text || ''), tone: String(b.tone || 'neutral') })) : [],
      items: Array.isArray(src.items) ? src.items.map((it) => ({
        id: it.id || genId('ci'),
        title: String(it.title || ''),
        status_label: String(it.status_label || ''),
        tone: String(it.tone || 'neutral'),
        detail: String(it.detail || ''),
        owner: String(it.owner || ''),
        url: it.url ? String(it.url) : '',
        closed: it.closed === true,
        lineage_id: it.lineage_id || null,
        inherited_from: it.inherited_from || null,
        inherited_untouched: it.inherited_untouched === true,
      })) : [],
      markdown: String(src.markdown || ''),
    };
  }

  function clonePeriod(rep, fallbackKey = '', fallbackLabel = '') {
    if (!rep) {
      return {
        period_key: fallbackKey,
        period_label: fallbackLabel,
        health_status: 'on_track',
        cycle_state: 'active',
        started_at: null,
        started_by: null,
        executive_summary: '',
        highlights: { prs: [], issues: [] },
        legacy_issues: [],
        weekly_plan: [],
        next_week_plan: [],
        quality_tasks: [],
        ecosystem_section: cloneEcosystemSection(null),
        custom_sections: [],
        next_week_plan_locked: false,
        next_week_plan_lock_reason: null,
        revision: 0,
      };
    }
    return {
      period_key: String(rep.period_key || fallbackKey),
      period_label: String(rep.period_label || ''),
      health_status: String(rep.health_status || 'on_track'),
      cycle_state: rep.cycle_state === 'draft' ? 'draft' : (rep.cycle_state === 'archived' || rep.period_locked ? 'archived' : 'active'),
      started_at: rep.started_at || null,
      started_by: rep.started_by || null,
      executive_summary: String(rep.executive_summary || ''),
      highlights: {
        prs: Array.isArray(rep.highlights?.prs) ? [...rep.highlights.prs] : [],
        issues: Array.isArray(rep.highlights?.issues) ? [...rep.highlights.issues] : [],
      },
      legacy_issues: cloneTaskItems(rep.legacy_issues, 'leg'),
      weekly_plan: (Array.isArray(rep.weekly_plan) ? rep.weekly_plan : []).map((it) => ({
        id: it.id || genId('wp'),
        title: String(it.title || ''),
        status: String(it.status || 'in_progress'),
        progress: Math.max(0, Math.min(100, Math.round(Number(it.progress) || 0))),
        note: String(it.note || ''),
        refs: Array.isArray(it.refs) ? [...it.refs] : [],
        roadmap_id: it.roadmap_id || null,
        locked_plan: it.locked_plan === true,
        origin_period_key: it.origin_period_key || null,
        origin_item_id: it.origin_item_id || null,
        original_title: it.original_title || it.title || '',
        original_target: it.original_target || '',
        original_owner: it.original_owner || '',
        progress_updates: Array.isArray(it.progress_updates) ? it.progress_updates.map((u) => ({ ...u })) : [],
        change_log: Array.isArray(it.change_log) ? it.change_log.map((c) => ({ ...c })) : [],
      })),
      next_week_plan: (Array.isArray(rep.next_week_plan) ? rep.next_week_plan : []).map((it) => ({
        id: it.id || genId('nw'),
        title: String(it.title || ''),
        target: String(it.target || ''),
        owner: String(it.owner || ''),
      })),
      quality_tasks: cloneTaskItems(rep.quality_tasks, 'qt'),
      ecosystem_section: cloneEcosystemSection(rep.ecosystem_section),
      custom_sections: (Array.isArray(rep.custom_sections) ? rep.custom_sections : []).map((sec) => ({
        id: sec.id || genId('sec'),
        title: String(sec.title || ''),
        subtitle: String(sec.subtitle || ''),
        enabled: sec.enabled !== false,
        layout: sec.layout === 'markdown' ? 'markdown' : 'items',
        carry_forward: sec.carry_forward !== false,
        lineage_id: sec.lineage_id || null,
        inherited_from: sec.inherited_from || null,
        inherited_untouched: sec.inherited_untouched === true,
        badges: Array.isArray(sec.badges) ? sec.badges.map((b) => ({ text: String(b.text || ''), tone: String(b.tone || 'neutral') })) : [],
        items: Array.isArray(sec.items) ? sec.items.map((it) => ({
          id: it.id || genId('ci'),
          title: String(it.title || ''),
          status_label: String(it.status_label || ''),
          tone: String(it.tone || 'neutral'),
          detail: String(it.detail || ''),
          owner: String(it.owner || ''),
          url: it.url ? String(it.url) : '',
          closed: it.closed === true,
          lineage_id: it.lineage_id || null,
          inherited_from: it.inherited_from || null,
          inherited_untouched: it.inherited_untouched === true,
        })) : [],
        markdown: String(sec.markdown || ''),
      })),
      roadmap_snapshot: Array.isArray(rep.roadmap_snapshot) ? rep.roadmap_snapshot.map((m) => ({ ...m })) : null,
      archive_snapshot: rep.archive_snapshot && typeof rep.archive_snapshot === 'object' ? rep.archive_snapshot : null,
      period_locked: rep.period_locked === true,
      period_lock_reason: rep.period_lock_reason || null,
      locks_at: rep.locks_at || null,
      sealed_at: rep.sealed_at || null,
      next_week_plan_locked: rep.next_week_plan_locked === true,
      next_week_plan_lock_reason: rep.next_week_plan_lock_reason || null,
      revision: Number(rep.revision || 1),
    };
  }

  function isPeriodLocked() {
    return Boolean(!st.isDraftNewPeriod && st.period?.period_locked);
  }

  function isDraftCycle() {
    return Boolean(st.period?.cycle_state === 'draft');
  }

  function touchInherited(obj) {
    if (obj && obj.inherited_untouched) obj.inherited_untouched = false;
  }

  function clearMarkdownKeepHeader(markdown) {
    const parsed = parsePureGfmTable(markdown);
    if (parsed && parsed.headers.length) {
      return serializeGfmTable(parsed.headers, [parsed.headers.map(() => '')]);
    }
    return '';
  }

  const st = {
    initialized: false,
    canConfigure: false,
    editable: true,
    isDraftNewPeriod: false,
    bundle: null,
    roadmapRevision: 1,
    roadmap: [],
    showRoadmap: true,
    embeddedWidgets: [],
    availableWidgets: [],
    filterGroups: { prs: [], issues: [] },
    period: null,
    previousCycle: null,
    planView: 'milestone',
    baselineRoadmapJson: '',
    baselinePeriodJson: '',
    lastCtx: null,
    lastPanel: null,
    forceFullRender: false,
    summaryPreview: false,
    summaryUploadStatus: '',
    summaryUploadError: '',
    sectionMdMode: {}, // sec.id -> 'table' | 'source' | 'preview'
    openComposer: null, // { itemIdx, kind: 'progress' | 'adjust' | 'close', error?: string }
    popoverEl: null,
    pendingAssetUploads: new Map(),
  };

  function currentLimits() {
    const raw = st.bundle?.limits || {};
    return {
      maxRoadmap: Number(raw.max_roadmap_items) || 50,
      maxLegacy: Number(raw.max_legacy_issues) || 50,
      maxWeekly: Number(raw.max_weekly_plan_items) || 50,
      maxNextWeek: Number(raw.max_next_week_plan_items) || 50,
      maxQuality: Number(raw.max_quality_tasks) || 50,
      maxFilterGroups: Number(raw.max_filter_groups_per_kind) || 12,
      maxRuleDepth: Number(raw.max_filter_rule_depth) || 5,
      maxRuleNodes: Number(raw.max_filter_rule_nodes) || 32,
      maxFilterGroupItems: Number(raw.max_filter_group_items) || 100,
      maxSections: Number(raw.max_custom_sections) || 20,
      maxSectionItems: Number(raw.max_custom_section_items) || 50,
      maxSectionBadges: Number(raw.max_custom_section_badges) || 8,
      maxEmbeddedWidgets: Number(raw.max_embedded_widgets) || 6,
      maxSummaryLen: Number(raw.max_executive_summary_length) || 16000,
      maxAssetBytes: Number(raw.max_report_asset_bytes) || (5 * 1024 * 1024),
      maxMarkdownLen: Number(raw.max_markdown_length) || 64000,
    };
  }

  function uploadImageFile(file) {
    return new Promise((resolve, reject) => {
      if (!file) { reject(new Error('未选择图片文件')); return; }
      const lim = currentLimits();
      if (file.size > lim.maxAssetBytes) {
        reject(new Error(`图片文件超过 ${Math.round(lim.maxAssetBytes / (1024 * 1024))} MiB 上限，请压缩后再上传。`));
        return;
      }
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('读取本地图片失败'));
      reader.onload = () => {
        const result = String(reader.result || '');
        const reqId = genId('asset');
        const timer = setTimeout(() => {
          st.pendingAssetUploads.delete(reqId);
          reject(new Error('图片上传超时，请重试'));
        }, 30000);
        st.pendingAssetUploads.set(reqId, {
          resolve: (asset) => { clearTimeout(timer); resolve(asset); },
          reject: (err) => { clearTimeout(timer); reject(err); },
        });
        post({
          type: 'launchpad:mgmt-editor:upload-asset',
          reqId,
          contentBase64: result,
          filename: String(file.name || 'image.png').slice(0, 120),
        });
      };
      reader.readAsDataURL(file);
    });
  }

  function insertTextAtCursor(ta, snippet, onValue) {
    const cur = ta.value || '';
    const start = Number.isInteger(ta.selectionStart) ? ta.selectionStart : cur.length;
    const end = Number.isInteger(ta.selectionEnd) ? ta.selectionEnd : cur.length;
    const next = cur.slice(0, start) + snippet + cur.slice(end);
    ta.value = next;
    onValue(next);
    const nextPos = start + snippet.length;
    try {
      ta.focus();
      ta.setSelectionRange(nextPos, nextPos);
    } catch { /* ignore */ }
    ta.dispatchEvent(new Event('input'));
  }

  function post(payload) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ ...payload, nonce: NONCE }, PARENT_ORIGIN);
      }
    } catch { /* ignore */ }
  }

  function closePopover() {
    if (st.popoverEl) {
      st.popoverEl.remove();
      st.popoverEl = null;
    }
  }

  function openPopover(anchorEl, buildFn) {
    closePopover();
    const pop = document.createElement('div');
    pop.className = 'ie-popover';
    pop.setAttribute('role', 'dialog');
    buildFn(pop);
    document.body.appendChild(pop);
    st.popoverEl = pop;
    const rect = anchorEl.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    let left = rect.left;
    if (left + popRect.width > window.innerWidth - 10) {
      left = Math.max(8, window.innerWidth - popRect.width - 10);
    }
    let top = rect.bottom + 6;
    if (top + popRect.height > window.innerHeight - 10) {
      top = Math.max(8, rect.top - popRect.height - 6);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function syncInlineEditingFlag() {
    const isMgmtHash = String(location.hash || '').replace(/^#/, '').split('/')[0].toLowerCase() === 'management';
    window.__LP_MGMT_INLINE_EDITING__ = Boolean(st.initialized && isMgmtHash && st.canConfigure && st.editable && !isPeriodLocked());
  }

  function serializeLabelRule(node) {
    if (!node || typeof node !== 'object') return { op: 'label', label: '' };
    if (node.op === 'label') return { op: 'label', label: String(node.label || '').trim() };
    if (node.op === 'not') return { op: 'not', rule: serializeLabelRule(node.rule) };
    if (node.op === 'and' || node.op === 'or') {
      return { op: node.op, rules: (Array.isArray(node.rules) ? node.rules : []).map(serializeLabelRule) };
    }
    return { op: 'label', label: '' };
  }

  function validateLabelRule(node, prefix, depth = 1, counter = { nodes: 0 }) {
    const lim = currentLimits();
    if (depth > lim.maxRuleDepth) return `${prefix} 规则嵌套深度不能超过 ${lim.maxRuleDepth} 层。`;
    counter.nodes += 1;
    if (counter.nodes > lim.maxRuleNodes) return `${prefix} 规则条件节点数不能超过 ${lim.maxRuleNodes} 个。`;
    if (!node || typeof node !== 'object') return `${prefix} 规则格式无效。`;
    if (node.op === 'label') {
      if (!String(node.label || '').trim()) return `${prefix} 中存在未填写的标签条件。`;
      return null;
    }
    if (node.op === 'not') return validateLabelRule(node.rule, prefix, depth + 1, counter);
    if (node.op === 'and' || node.op === 'or') {
      if (!Array.isArray(node.rules) || !node.rules.length) return `${prefix} 条件组至少需包含 1 条子规则。`;
      for (const child of node.rules) {
        const err = validateLabelRule(child, prefix, depth + 1, counter);
        if (err) return err;
      }
      return null;
    }
    return `${prefix} 规则操作符无效。`;
  }

  function buildRoadmapPayload() {
    const serializeGroups = (list) => (Array.isArray(list) ? list : []).map((g) => ({
      ...(g.id ? { id: g.id } : {}),
      title: String(g.title || '').trim(),
      scope: g.scope || 'open',
      rule: serializeLabelRule(g.rule),
      max_items: Math.max(1, Math.min(currentLimits().maxFilterGroupItems, Math.round(Number(g.max_items) || 20))),
    }));
    const serializedWidgets = (st.embeddedWidgets || [])
      .filter((w) => w && String(w.slug || '').trim())
      .map((w) => ({
        ...(w.id ? { id: w.id } : {}),
        slug: String(w.slug).trim().toLowerCase(),
        title: String(w.title || '').trim(),
        entry: String(w.entry || '').trim(),
        placement: w.placement === 'replace_scheduled_ci' ? 'replace_scheduled_ci' : 'section',
        ...(Number.isFinite(Number(w.height)) && Number(w.height) >= 240 && Number(w.height) <= 2400
          ? { height: Math.round(Number(w.height)) }
          : {}),
      }));
    return {
      expected_revision: st.roadmapRevision || 1,
      defaults: {
        show_roadmap: Boolean(st.showRoadmap),
        embedded_widgets: serializedWidgets,
      },
      roadmap: st.roadmap.map((m) => ({
        ...(m.id ? { id: m.id } : {}),
        title: String(m.title || '').trim(),
        target_date: String(m.target_date || '').trim(),
        status: m.status || 'on_track',
        progress: Math.max(0, Math.min(100, Math.round(Number(m.progress) || 0))),
        summary: String(m.summary || '').trim(),
      })),
      filter_groups: {
        prs: serializeGroups(st.filterGroups.prs),
        issues: serializeGroups(st.filterGroups.issues),
      },
    };
  }

  function serializeTaskItems(list) {
    return (Array.isArray(list) ? list : []).map((it) => ({
      ...(it.id ? { id: it.id } : {}),
      title: String(it.title || '').trim(),
      status: it.status || 'in_progress',
      progress: Math.max(0, Math.min(100, Math.round(Number(it.progress) || 0))),
      owner: String(it.owner || '').trim(),
      note: String(it.note || '').trim(),
      refs: Array.isArray(it.refs) ? it.refs : [],
      ...(it.lineage_id ? { lineage_id: it.lineage_id } : {}),
      ...(it.inherited_from ? { inherited_from: it.inherited_from } : {}),
      ...(it.inherited_untouched ? { inherited_untouched: true } : {}),
    }));
  }

  function serializeCustomItems(list) {
    return (Array.isArray(list) ? list : []).map((it) => ({
      ...(it.id ? { id: it.id } : {}),
      title: String(it.title || '').trim(),
      status_label: String(it.status_label || '').trim(),
      tone: it.tone || 'neutral',
      detail: String(it.detail || '').trim(),
      owner: String(it.owner || '').trim(),
      url: String(it.url || '').trim() || null,
      ...(it.closed ? { closed: true } : {}),
      ...(it.lineage_id ? { lineage_id: it.lineage_id } : {}),
      ...(it.inherited_from ? { inherited_from: it.inherited_from } : {}),
      ...(it.inherited_untouched ? { inherited_untouched: true } : {}),
    }));
  }

  function buildPeriodPayload() {
    const p = st.period;
    if (!p) return null;
    const isDraft = p.cycle_state === 'draft';
    return {
      expected_revision: st.isDraftNewPeriod ? 0 : (p.revision || 1),
      ...(isDraft ? { cycle_state: 'draft' } : {}),
      period_label: String(p.period_label || '').trim(),
      health_status: p.health_status || 'on_track',
      executive_summary: String(p.executive_summary || '').trim(),
      highlights: {
        prs: Array.isArray(p.highlights?.prs) ? p.highlights.prs : [],
        issues: Array.isArray(p.highlights?.issues) ? p.highlights.issues : [],
      },
      legacy_issues: serializeTaskItems(p.legacy_issues),
      weekly_plan: (p.weekly_plan || []).map((it) => ({
        ...(it.id ? { id: it.id } : {}),
        title: String(it.title || '').trim(),
        status: it.status || 'in_progress',
        progress: Math.max(0, Math.min(100, Math.round(Number(it.progress) || 0))),
        note: String(it.note || '').trim(),
        refs: Array.isArray(it.refs) ? it.refs : [],
        ...(it.roadmap_id ? { roadmap_id: it.roadmap_id } : {}),
        ...(!isDraft && it.locked_plan ? {
          locked_plan: true,
          origin_period_key: it.origin_period_key || null,
          origin_item_id: it.origin_item_id || null,
          original_title: it.original_title || String(it.title || '').trim(),
          original_target: it.original_target || '',
          original_owner: it.original_owner || '',
        } : {
          ...(isDraft && it.origin_period_key ? { origin_period_key: it.origin_period_key } : {}),
          ...(isDraft && it.origin_item_id ? { origin_item_id: it.origin_item_id } : {}),
          ...(isDraft && it.original_target ? { original_target: it.original_target } : {}),
          ...(isDraft && it.original_owner ? { original_owner: it.original_owner } : {}),
        }),
        ...(Array.isArray(it.progress_updates) && it.progress_updates.length ? { progress_updates: it.progress_updates } : {}),
        ...(Array.isArray(it.change_log) && it.change_log.length ? { change_log: it.change_log } : {}),
      })),
      next_week_plan: (p.next_week_plan || []).map((it) => ({
        ...(it.id ? { id: it.id } : {}),
        title: String(it.title || '').trim(),
        target: String(it.target || '').trim(),
        owner: String(it.owner || '').trim(),
      })),
      quality_tasks: serializeTaskItems(p.quality_tasks),
      ecosystem_section: (() => {
        const eco = p.ecosystem_section || cloneEcosystemSection(null);
        return {
          layout: eco.layout === 'markdown' ? 'markdown' : 'items',
          ...(eco.inherited_from ? { inherited_from: eco.inherited_from } : {}),
          ...(eco.inherited_untouched ? { inherited_untouched: true } : {}),
          badges: (eco.badges || []).filter((b) => String(b.text || '').trim()).map((b) => ({
            text: String(b.text).trim(),
            tone: b.tone || 'neutral',
          })),
          items: serializeCustomItems(eco.items),
          markdown: String(eco.markdown || '').trim(),
        };
      })(),
      custom_sections: (p.custom_sections || []).map((sec) => ({
        ...(sec.id ? { id: sec.id } : {}),
        title: String(sec.title || '').trim(),
        subtitle: String(sec.subtitle || '').trim(),
        enabled: sec.enabled !== false,
        layout: sec.layout === 'markdown' ? 'markdown' : 'items',
        carry_forward: sec.carry_forward !== false,
        ...(sec.lineage_id ? { lineage_id: sec.lineage_id } : {}),
        ...(sec.inherited_from ? { inherited_from: sec.inherited_from } : {}),
        ...(sec.inherited_untouched ? { inherited_untouched: true } : {}),
        badges: (sec.badges || []).filter((b) => String(b.text || '').trim()).map((b) => ({
          text: String(b.text).trim(),
          tone: b.tone || 'neutral',
        })),
        items: serializeCustomItems(sec.items),
        markdown: String(sec.markdown || '').trim(),
      })),
    };
  }

  function validateDraft() {
    for (let i = 0; i < st.roadmap.length; i++) {
      if (!String(st.roadmap[i].title || '').trim()) return `Roadmap 第 ${i + 1} 项里程碑标题不能为空。`;
    }
    for (const [kind, kindLbl] of [['prs', 'PR'], ['issues', 'Issue']]) {
      const list = st.filterGroups[kind] || [];
      for (let i = 0; i < list.length; i++) {
        const g = list[i];
        if (!String(g.title || '').trim()) return `${kindLbl} 筛选分组第 ${i + 1} 组标题不能为空。`;
        const ruleErr = validateLabelRule(g.rule, `${kindLbl} 筛选分组「${g.title}」`);
        if (ruleErr) return ruleErr;
      }
    }
    if (!st.period) return null;
    if (!String(st.period.period_key || '').trim()) return '请填写汇报周期标识（例如 2026-W53）。';
    for (let i = 0; i < (st.period.legacy_issues || []).length; i++) {
      if (!String(st.period.legacy_issues[i].title || '').trim()) return `遗留问题第 ${i + 1} 项标题不能为空。`;
    }
    for (let i = 0; i < st.period.weekly_plan.length; i++) {
      if (!String(st.period.weekly_plan[i].title || '').trim()) return `本周计划第 ${i + 1} 项标题不能为空。`;
    }
    for (let i = 0; i < st.period.next_week_plan.length; i++) {
      if (!String(st.period.next_week_plan[i].title || '').trim()) return `下周计划第 ${i + 1} 项标题不能为空。`;
    }
    for (let i = 0; i < (st.period.quality_tasks || []).length; i++) {
      if (!String(st.period.quality_tasks[i].title || '').trim()) return `质量加固任务第 ${i + 1} 项标题不能为空。`;
    }
    const ecoItems = st.period.ecosystem_section?.items || [];
    for (let i = 0; i < ecoItems.length; i++) {
      if (!String(ecoItems[i].title || '').trim()) return `生态与客户进展第 ${i + 1} 条标题不能为空。`;
    }
    for (let i = 0; i < st.period.custom_sections.length; i++) {
      const sec = st.period.custom_sections[i];
      if (!String(sec.title || '').trim()) return `第 ${i + 1} 个模块的标题不能为空。`;
      for (let j = 0; j < (sec.items || []).length; j++) {
        if (!String(sec.items[j].title || '').trim()) return `模块「${sec.title}」第 ${j + 1} 条标题不能为空。`;
      }
    }
    return null;
  }

  function computeDirtyState() {
    const rmPayload = buildRoadmapPayload();
    const prPayload = buildPeriodPayload();
    const rmJson = JSON.stringify({
      defaults: rmPayload.defaults,
      roadmap: rmPayload.roadmap,
      filter_groups: rmPayload.filter_groups,
    });
    const prJson = prPayload ? JSON.stringify({ ...prPayload, period_key: st.period?.period_key || '' }) : '';
    const roadmapDirty = rmJson !== st.baselineRoadmapJson;
    const periodDirty = Boolean(st.period) && (st.isDraftNewPeriod || prJson !== st.baselinePeriodJson);
    return {
      dirty: roadmapDirty || periodDirty,
      roadmapDirty,
      periodDirty,
      periodKey: st.period?.period_key ? String(st.period.period_key).trim() : '',
      isDraftNewPeriod: st.isDraftNewPeriod,
      roadmapPayload: rmPayload,
      periodPayload: prPayload,
      validationError: validateDraft(),
    };
  }

  function emitDraft() {
    if (!st.initialized) return;
    post({ type: 'launchpad:mgmt-editor:draft', ...computeDirtyState() });
  }

  function applyBundleMessage(msg) {
    const bundle = msg.bundle || {};
    st.initialized = true;
    st.canConfigure = msg.canConfigure === true;
    if (typeof msg.editable === 'boolean') st.editable = msg.editable;
    st.bundle = bundle;
    st.roadmapRevision = Number(bundle.settings?.revision || 1);
    st.roadmap = cloneRoadmap(bundle.settings?.roadmap);
    st.showRoadmap = bundle.settings?.defaults?.show_roadmap !== false;
    st.embeddedWidgets = cloneEmbeddedWidgets(bundle.settings?.defaults?.embedded_widgets);
    st.availableWidgets = Array.isArray(bundle.available_widgets) ? bundle.available_widgets : [];
    st.filterGroups = cloneFilterGroups(bundle.settings?.filter_groups);
    st.isDraftNewPeriod = Boolean(msg.isDraftNewPeriod || !bundle.report);
    st.previousCycle = bundle.previous_cycle || null;
    st.period = clonePeriod(
      msg.isDraftNewPeriod ? null : bundle.report,
      msg.draftPeriodKey || bundle.selected_period_key || '',
      msg.draftPeriodLabel || '',
    );
    st.openComposer = null;
    st.summaryPreview = false;
    st.summaryUploadStatus = '';
    st.summaryUploadError = '';
    st.sectionMdMode = {};
    const rmPayload = buildRoadmapPayload();
    const prPayload = buildPeriodPayload();
    st.baselineRoadmapJson = JSON.stringify({
      defaults: rmPayload.defaults,
      roadmap: rmPayload.roadmap,
      filter_groups: rmPayload.filter_groups,
    });
    st.baselinePeriodJson = prPayload ? JSON.stringify({ ...prPayload, period_key: st.period?.period_key || '' }) : '';
    syncInlineEditingFlag();
    closePopover();
    emitDraft();
    rerender();
  }

  function buildPreviewReportData(liveReport) {
    const isArchived = Boolean(!st.isDraftNewPeriod && st.period?.period_locked);
    const archiveSnap = st.period?.archive_snapshot || null;
    const extSummaries = archiveSnap && Array.isArray(archiveSnap.extension_summaries)
      ? archiveSnap.extension_summaries
      : (isArchived ? [] : (Array.isArray(liveReport?.extension_summaries) ? liveReport.extension_summaries : []));
    const periods = Array.isArray(st.bundle?.periods) ? st.bundle.periods.slice() : [];
    if (st.period?.period_key && !periods.some((p) => p.period_key === st.period.period_key)) {
      periods.unshift({
        period_key: st.period.period_key,
        period_label: st.period.period_label || '',
        health_status: st.period.health_status || 'on_track',
        revision: 0,
        updated_at: new Date().toISOString(),
        period_locked: false,
      });
    }
    return {
      schema: 'launchpad.board-report/v1',
      repository: liveReport?.repository || st.lastCtx?.snap?.repo || '',
      generated_at: new Date().toISOString(),
      schedule: st.bundle?.schedule || liveReport?.schedule || null,
      roadmap: st.roadmap,
      defaults: {
        show_roadmap: st.showRoadmap,
        embedded_widgets: st.embeddedWidgets,
      },
      filter_groups: archiveSnap && archiveSnap.filter_groups
        ? archiveSnap.filter_groups
        : (isArchived ? { prs: [], issues: [] } : st.filterGroups),
      periods,
      selected_period_key: st.period?.period_key || null,
      report: st.period ? {
        ...st.period,
        custom_sections: (st.period.custom_sections || []).filter((s) => s.enabled !== false && String(s.title || '').trim()),
      } : null,
      previous_cycle: st.previousCycle || liveReport?.previous_cycle || null,
      extension_summaries: extSummaries,
      available_widgets: st.availableWidgets.length ? st.availableWidgets : (Array.isArray(liveReport?.available_widgets) ? liveReport.available_widgets : []),
    };
  }

  function rerender() {
    st.forceFullRender = true;
    try {
      if (window.GSB?.renderManagementTab) {
        window.GSB.renderManagementTab();
      } else if (st.lastPanel && st.lastCtx) {
        renderInto(st.lastPanel, st.lastCtx);
      }
    } finally {
      st.forceFullRender = false;
    }
  }

  function el(tag, cls = '', text = '') {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  }

  function makePillButton(label, tone, onClick, testId = '') {
    const btn = el('button', `ie-pill-btn is-${tone || 'neutral'}`);
    btn.type = 'button';
    if (testId) btn.dataset.testid = testId;
    const dot = el('span', `ie-pill-dot is-${tone || 'neutral'}`);
    const txt = el('span', '', label);
    const caret = el('span', 'ie-caret', '▾');
    btn.append(dot, txt, caret);
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      onClick(btn);
    });
    return btn;
  }

  function makeIconBtn(symbol, title, onClick, { danger = false, disabled = false, testId = '', svg = '' } = {}) {
    const btn = el('button', `ie-icon-btn${danger ? ' is-danger' : ''}`, svg ? '' : symbol);
    btn.type = 'button';
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.disabled = disabled;
    if (testId) btn.dataset.testid = testId;
    if (svg) btn.append(iconSpan(svg));
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      onClick(btn);
    });
    return btn;
  }

  function openOptionsPopover(anchorEl, options, currentVal, onSelect) {
    openPopover(anchorEl, (pop) => {
      for (const opt of options) {
        const b = el('button', `ie-popover-opt${opt.key === currentVal ? ' is-selected' : ''}`);
        b.type = 'button';
        b.append(el('span', `ie-pill-dot is-${opt.tone}`), el('span', '', opt.label));
        b.addEventListener('click', () => {
          closePopover();
          onSelect(opt.key);
        });
        pop.append(b);
      }
    });
  }

  function openBadgeEditorPopover(anchorEl, badge, onSave, onRemove) {
    openPopover(anchorEl, (pop) => {
      const lbl = el('label', 'ie-popover-field', '标签文字');
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.maxLength = 48;
      inp.placeholder = '例如：12 个活跃合作方';
      inp.value = badge.text || '';
      lbl.append(inp);

      let pickedTone = badge.tone || 'neutral';
      const toneLabel = el('div', 'ie-popover-field', '颜色');
      const dots = el('div', 'ie-tone-dots');
      const dotButtons = [];
      for (const t of TONE_OPTIONS) {
        const db = el('button', `ie-tone-dot-btn${t.key === pickedTone ? ' is-selected' : ''}`);
        db.type = 'button';
        db.title = t.label;
        db.setAttribute('aria-label', `颜色 ${t.label}`);
        const sw = document.createElement('i');
        sw.style.background = t.color;
        db.append(sw);
        db.addEventListener('click', () => {
          pickedTone = t.key;
          dotButtons.forEach((x) => x.classList.toggle('is-selected', x === db));
        });
        dotButtons.push(db);
        dots.append(db);
      }
      toneLabel.append(dots);

      const foot = el('div', 'ie-popover-foot');
      const del = el('button', 'ie-btn is-danger is-ghost', onRemove ? '移除' : '取消');
      del.type = 'button';
      del.addEventListener('click', () => {
        closePopover();
        if (onRemove) onRemove();
      });
      const ok = el('button', 'ie-btn is-primary', '确定');
      ok.type = 'button';
      ok.addEventListener('click', () => {
        const clean = inp.value.trim();
        closePopover();
        onSave(clean, pickedTone);
      });
      inp.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          ok.click();
        }
      });
      foot.append(del, ok);
      pop.append(lbl, toneLabel, foot);
      setTimeout(() => inp.focus(), 0);
    });
  }

  function openHighlightsPopover(anchorEl) {
    const hl = st.period.highlights || { prs: [], issues: [] };
    openPopover(anchorEl, (pop) => {
      const f1 = el('label', 'ie-popover-field', '置顶重点 PR 编号（留空自动取最新）');
      const prInp = document.createElement('input');
      prInp.type = 'text';
      prInp.placeholder = '例如：412, 408';
      prInp.value = (hl.prs || []).join(', ');
      prInp.dataset.testid = 'ie-highlights-prs';
      f1.append(prInp);

      const f2 = el('label', 'ie-popover-field', '置顶重点 Issue 编号（留空自动取最新）');
      const issInp = document.createElement('input');
      issInp.type = 'text';
      issInp.placeholder = '例如：399, 395';
      issInp.value = (hl.issues || []).join(', ');
      issInp.dataset.testid = 'ie-highlights-issues';
      f2.append(issInp);

      const foot = el('div', 'ie-popover-foot');
      const cancel = el('button', 'ie-btn is-ghost', '取消');
      cancel.type = 'button';
      cancel.addEventListener('click', closePopover);
      const ok = el('button', 'ie-btn is-primary', '应用');
      ok.type = 'button';
      ok.dataset.testid = 'ie-highlights-apply';
      ok.addEventListener('click', () => {
        st.period.highlights = {
          prs: parseNumberList(prInp.value),
          issues: parseNumberList(issInp.value),
        };
        closePopover();
        emitDraft();
        rerender();
      });
      foot.append(cancel, ok);
      pop.append(f1, f2, foot);
      setTimeout(() => prInp.focus(), 0);
    });
  }

  function openUrlPopover(anchorEl, item) {
    openPopover(anchorEl, (pop) => {
      const f = el('label', 'ie-popover-field', '公开跳转链接（可选，仅支持 http/https）');
      const inp = document.createElement('input');
      inp.type = 'url';
      inp.placeholder = 'https://...';
      inp.value = item.url || '';
      f.append(inp);
      const foot = el('div', 'ie-popover-foot');
      const clear = el('button', 'ie-btn is-ghost', '清除链接');
      clear.type = 'button';
      clear.addEventListener('click', () => {
        item.url = '';
        closePopover();
        emitDraft();
        rerender();
      });
      const ok = el('button', 'ie-btn is-primary', '确定');
      ok.type = 'button';
      ok.addEventListener('click', () => {
        item.url = inp.value.trim();
        closePopover();
        emitDraft();
        rerender();
      });
      foot.append(clear, ok);
      pop.append(f, foot);
      setTimeout(() => inp.focus(), 0);
    });
  }

  function makeInheritedPill(obj, testId = '') {
    if (!obj || obj.inherited_untouched !== true || !obj.inherited_from) return null;
    const wrap = el('span', 'ie-inherited-pill');
    if (testId) wrap.dataset.testid = testId;
    wrap.append(el('span', '', `沿用自 ${obj.inherited_from}（待确认）`));
    const okBtn = el('button', 'ie-inherited-confirm', '✓ 确认无变化');
    okBtn.type = 'button';
    if (testId) okBtn.dataset.testid = `${testId}-confirm`;
    okBtn.title = '确认该条本周无变化，清除待确认提示';
    okBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      obj.inherited_untouched = false;
      emitDraft();
      rerender();
    });
    wrap.append(okBtn);
    return wrap;
  }

  function buildBriefingSection(ctx, anchors) {
    const p = st.period;
    const isDraft = isDraftCycle();
    const hOpt = HEALTH_OPTIONS.find((o) => o.key === p.health_status) || HEALTH_OPTIONS[0];
    const hCls = p.health_status === 'at_risk' ? 'is-at-risk' : p.health_status === 'attention' ? 'is-attention' : 'is-on-track';

    const sec = el('section', `card mgmt-briefing ${hCls}${isDraft ? ' is-draft-cycle' : ''}`);
    sec.dataset.testid = 'ie-briefing-card';

    const top = el('div', 'mgmt-briefing-top');
    const left = el('div', 'mgmt-briefing-left');
    left.append(el('h2', 'mgmt-briefing-title', '项目周报与进度汇报'));

    const meta = el('div', 'ie-briefing-meta');
    if (st.isDraftNewPeriod) {
      const keyInp = el('input', 'ie-inline-input is-compact is-period-key');
      keyInp.type = 'text';
      keyInp.maxLength = 24;
      keyInp.placeholder = '如 2026-W53';
      keyInp.value = p.period_key || '';
      keyInp.setAttribute('aria-label', '汇报周期标识');
      keyInp.dataset.testid = 'ie-period-key';
      keyInp.addEventListener('input', () => {
        p.period_key = keyInp.value;
        emitDraft();
      });
      meta.append(keyInp);
    } else {
      const tag = el('span', 'ie-period-tag', p.period_key);
      tag.dataset.testid = 'ie-period-key-static';
      meta.append(tag);
    }

    const lblInp = el('input', 'ie-inline-input is-compact is-period-label');
    lblInp.type = 'text';
    lblInp.maxLength = 64;
    lblInp.placeholder = '日期范围如 12/28 – 1/3';
    lblInp.value = p.period_label || '';
    lblInp.setAttribute('aria-label', '周期日期范围标签');
    lblInp.dataset.testid = 'ie-period-label';
    lblInp.addEventListener('input', () => {
      p.period_label = lblInp.value;
      emitDraft();
    });
    meta.append(lblInp);

    const statePill = el(
      'span',
      `ie-cycle-pill ${isDraft ? 'is-draft' : 'is-active'}`,
      isDraft ? '筹备中 · 未公开（自由编排）' : '进行中 · 计划基线已锁',
    );
    statePill.dataset.testid = 'ie-cycle-state-pill';
    meta.append(statePill);

    meta.append(makePillButton(hOpt.label, hOpt.tone, (btn) => {
      openOptionsPopover(btn, HEALTH_OPTIONS, p.health_status, (nextKey) => {
        p.health_status = nextKey;
        emitDraft();
        rerender();
      });
    }, 'ie-health-pill'));
    const sched = st.bundle?.schedule || null;
    if (isDraft) {
      const draftHint = el('span', 'mgmt-origin-tag ie-meta-hint', '仅后台管理员可见，点击顶栏「封存上周并启动本周」后公开');
      draftHint.dataset.testid = 'ie-draft-visibility-hint';
      meta.append(draftHint);
    } else if (p.locks_at || sched) {
      const tz = sched?.timezone || 'Asia/Shanghai';
      const tzLabel = tz === 'Asia/Shanghai' ? '北京时间' : tz;
      const weekdays = { 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六', 7: '周日' };
      let text = `兜底于次周${weekdays[sched?.weekday] || '周二'} ${sched?.time || '00:00'}（${tzLabel}）自动封存`;
      if (p.locks_at) {
        try {
          const formatted = new Intl.DateTimeFormat('zh-CN', {
            timeZone: tz,
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }).format(new Date(p.locks_at));
          text = `兜底于 ${tzLabel} ${formatted} 自动封存`;
        } catch { /* fallback to rule text */ }
      }
      const cutoffTag = el('span', 'mgmt-origin-tag ie-meta-hint', text);
      cutoffTag.dataset.testid = 'ie-period-cutoff-hint';
      meta.append(cutoffTag);
    }
    left.append(meta);

    const right = el('div', 'mgmt-briefing-right');
    right.append(el('span', 'mgmt-win-label', '统计窗口'));
    const seg = el('div', 'seg mgmt-win-switch');
    for (const [w, lbl] of [['7d', '近 7 天'], ['30d', '近 30 天']]) {
      const b = el('button', ctx.window === w ? 'on' : '', lbl);
      b.type = 'button';
      b.dataset.mgmtWindow = w;
      b.setAttribute('aria-pressed', ctx.window === w ? 'true' : 'false');
      seg.append(b);
    }
    right.append(seg);
    top.append(left, right);
    sec.append(top);

    const repoName = ctx.snap?.repo || ctx.report?.repository || '';
    const repoUrl = ctx.snap?.repo_url || (repoName ? `https://github.com/${repoName}` : '');
    const lim = currentLimits();

    const sumWrap = el('div', 'ie-summary-rich');
    const sumHead = el('div', 'ie-summary-toolbar');
    const sumLeft = el('div', 'ie-action-group');
    sumLeft.append(el('span', 'ie-summary-label', '本期总评'));
    const sumRight = el('div', 'ie-action-group');

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/png,image/jpeg,image/webp,image/gif';
    fileInput.hidden = true;
    fileInput.dataset.testid = 'ie-summary-image-input';

    const statusLine = el('div', 'ie-upload-feedback');
    const syncUploadFeedback = () => {
      statusLine.replaceChildren();
      if (st.summaryUploadError) {
        statusLine.append(el('span', 'ie-upload-err', st.summaryUploadError));
      } else if (st.summaryUploadStatus) {
        statusLine.append(el('span', 'ie-upload-ok', st.summaryUploadStatus));
      }
    };
    syncUploadFeedback();

    const ta = autoGrowTextarea(el('textarea', 'ie-inline-textarea ie-summary-ta'));
    ta.rows = 3;
    ta.maxLength = lim.maxSummaryLen;
    ta.placeholder = '支持自由 Markdown：段落、加粗、列表、表格、代码块，以及粘贴/拖拽或上传 PNG/JPG/WebP/GIF 截图…';
    ta.value = p.executive_summary || '';
    ta.setAttribute('aria-label', '本期总评');
    ta.dataset.testid = 'ie-exec-summary';
    ta.addEventListener('input', () => {
      p.executive_summary = ta.value;
      emitDraft();
    });

    const handleSummaryUpload = async (file) => {
      if (!file) return;
      st.summaryUploadError = '';
      st.summaryUploadStatus = '正在上传图片并执行安全扫描…';
      syncUploadFeedback();
      try {
        const asset = await uploadImageFile(file);
        const alt = String(file.name || '截图').replace(/\.[^.]+$/, '').replace(/[\[\]()]/g, '').trim() || '截图';
        const snippet = `\n![${alt}](${asset.url})\n`;
        const activePeriod = st.period;
        if (!activePeriod || activePeriod.period_key !== p.period_key) return;
        if (st.summaryPreview || !ta.isConnected) {
          activePeriod.executive_summary = `${(activePeriod.executive_summary || '').trimEnd()}${snippet}`;
          st.summaryPreview = false;
          st.summaryUploadStatus = '图片已上传并插入 Markdown。';
          emitDraft();
          rerender();
        } else {
          insertTextAtCursor(ta, snippet, (next) => {
            activePeriod.executive_summary = next;
            emitDraft();
          });
          st.summaryUploadStatus = '图片已上传并插入。';
          syncUploadFeedback();
        }
      } catch (err) {
        st.summaryUploadStatus = '';
        st.summaryUploadError = err instanceof Error ? err.message : String(err);
        syncUploadFeedback();
      }
    };

    fileInput.addEventListener('change', () => {
      const f = fileInput.files?.[0];
      fileInput.value = '';
      if (f) void handleSummaryUpload(f);
    });

    ta.addEventListener('paste', (ev) => {
      const files = ev.clipboardData?.files;
      const imgFile = files ? Array.from(files).find((f) => f.type?.startsWith('image/')) : null;
      if (!imgFile) return;
      ev.preventDefault();
      void handleSummaryUpload(imgFile);
    });
    ta.addEventListener('dragover', (ev) => {
      if (ev.dataTransfer?.types?.includes('Files')) {
        ev.preventDefault();
        ta.classList.add('is-dragover');
      }
    });
    ta.addEventListener('dragleave', () => ta.classList.remove('is-dragover'));
    ta.addEventListener('drop', (ev) => {
      ta.classList.remove('is-dragover');
      const files = ev.dataTransfer?.files;
      const imgFile = files ? Array.from(files).find((f) => f.type?.startsWith('image/')) : null;
      if (!imgFile) return;
      ev.preventDefault();
      void handleSummaryUpload(imgFile);
    });

    if (!st.summaryPreview) {
      if (!String(p.executive_summary || '').trim() && String(st.previousCycle?.executive_summary || '').trim()) {
        const loadPrevBtn = el('button', 'ie-btn is-active', `载入 ${st.previousCycle.period_key} 总评模板`);
        loadPrevBtn.type = 'button';
        loadPrevBtn.dataset.testid = 'ie-load-prev-summary';
        loadPrevBtn.addEventListener('click', () => {
          p.executive_summary = String(st.previousCycle.executive_summary || '');
          emitDraft();
          rerender();
        });
        sumLeft.append(loadPrevBtn);
      }

      const uploadBtn = el('button', 'ie-btn', '上传图片');
      uploadBtn.type = 'button';
      uploadBtn.dataset.testid = 'ie-summary-upload-img';
      uploadBtn.addEventListener('click', () => fileInput.click());

      const boldBtn = el('button', 'ie-btn is-ghost', 'B');
      boldBtn.type = 'button';
      boldBtn.title = '插入加粗';
      boldBtn.addEventListener('click', () => insertTextAtCursor(ta, '**重点内容**', (v) => { p.executive_summary = v; emitDraft(); }));

      const listBtn = el('button', 'ie-btn is-ghost', '• 列表');
      listBtn.type = 'button';
      listBtn.addEventListener('click', () => insertTextAtCursor(ta, '\n- **要点**：补充说明', (v) => { p.executive_summary = v; emitDraft(); }));

      const tblBtn = el('button', 'ie-btn is-ghost', '⊞ 表格');
      tblBtn.type = 'button';
      tblBtn.addEventListener('click', () => insertTextAtCursor(ta, '\n| 维度 | 现状 | 备注 |\n| --- | --- | --- |\n| 示例 | 正常 | 说明 |\n', (v) => { p.executive_summary = v; emitDraft(); }));

      const codeBtn = el('button', 'ie-btn is-ghost', '</> 代码');
      codeBtn.type = 'button';
      codeBtn.addEventListener('click', () => insertTextAtCursor(ta, '\n```\n示例片段\n```\n', (v) => { p.executive_summary = v; emitDraft(); }));

      sumLeft.append(uploadBtn, boldBtn, listBtn, tblBtn, codeBtn);
    }

    const previewBtn = el('button', `ie-btn${st.summaryPreview ? ' is-active' : ''}`, st.summaryPreview ? '返回编辑' : '预览渲染');
    previewBtn.type = 'button';
    previewBtn.dataset.testid = 'ie-summary-preview-toggle';
    previewBtn.addEventListener('click', () => {
      st.summaryPreview = !st.summaryPreview;
      rerender();
    });
    sumRight.append(previewBtn);
    sumHead.append(sumLeft, sumRight);
    sumWrap.append(sumHead, fileInput);

    if (st.summaryPreview) {
      const prevBox = el('div', 'ie-summary-preview');
      prevBox.dataset.testid = 'ie-summary-preview';
      prevBox.innerHTML = window.GSBManagementView?.renderSafeMarkdown
        ? window.GSBManagementView.renderSafeMarkdown(p.executive_summary || '', repoUrl)
        : esc(p.executive_summary || '暂无总评内容');
      sumWrap.append(prevBox);
    } else {
      sumWrap.append(ta);
      sumWrap.append(el('div', 'ie-summary-hint muted small', '支持自由 Markdown、Ctrl+V 粘贴/拖拽图片（PNG/JPG/WebP/GIF ≤ 5 MiB）；上传图片将公开只读展示，请勿上传密钥或内部敏感截图。'));
    }
    sumWrap.append(statusLine);
    sec.append(sumWrap);

    if (anchors.length > 1) {
      const toc = el('nav', 'mgmt-toc');
      toc.setAttribute('aria-label', '本页目录');
      toc.append(el('span', 'mgmt-toc-label', '本页目录：'));
      const chips = el('div', 'mgmt-toc-chips');
      for (const a of anchors) {
        const cb = el('button', 'mgmt-toc-chip', a.label);
        cb.type = 'button';
        cb.dataset.mgmtJump = a.id;
        chips.append(cb);
      }
      toc.append(chips);
      sec.append(toc);
    }
    return sec;
  }

  // ---------------------------------------------------------------- Editable Task List (Legacy Issues & Quality Hardening Tasks)

  function buildTaskListSection({ key, id, testPrefix, title, subtitle, addLabel, emptyText, prefix, maxItems }) {
    if (!Array.isArray(st.period[key])) st.period[key] = [];
    const items = st.period[key];

    const sec = el('section', 'mgmt-section');
    sec.id = id;
    sec.dataset.testid = `ie-${testPrefix}-section`;

    const head = el('div', 'mgmt-sec-head mgmt-sec-head-split');
    const hLeft = el('div', 'mgmt-sec-head-left');
    hLeft.append(el('h2', '', `${title}（${items.length}）`), el('span', 'sub', subtitle));
    const tools = el('div', 'ie-sec-head-tools');
    const addBtn = el('button', 'ie-btn', addLabel);
    addBtn.type = 'button';
    addBtn.disabled = items.length >= maxItems;
    addBtn.dataset.testid = `ie-add-${testPrefix}`;
    addBtn.addEventListener('click', () => {
      items.push({
        id: genId(prefix),
        title: '',
        status: 'in_progress',
        progress: 0,
        owner: '',
        note: '',
        refs: [],
      });
      emitDraft();
      rerender();
      setTimeout(() => {
        const inputs = sec.parentElement?.querySelectorAll(`[data-testid^="ie-${testPrefix}-title-"]`);
        inputs?.[inputs.length - 1]?.focus();
      }, 0);
    });
    tools.append(addBtn);
    head.append(hLeft, tools);
    sec.append(head);

    const card = el('article', 'card mgmt-plan-card ie-task-card');
    if (!items.length) {
      card.append(el('div', 'empty', emptyText));
      sec.append(card);
      return sec;
    }

    items.forEach((item, idx) => {
      const row = el('div', `ie-weekly-row${item.status === 'closed' ? ' is-closed' : ''}${item.inherited_untouched ? ' is-inherited-untouched' : ''}`);
      row.dataset.testid = `ie-${testPrefix}-item-${idx}`;

      const top = el('div', 'ie-weekly-row-top');
      const inhPill = makeInheritedPill(item, `ie-${testPrefix}-inherited-${idx}`);
      const clearUntouchedInline = () => {
        if (item.inherited_untouched) {
          item.inherited_untouched = false;
          inhPill?.remove();
          row.classList.remove('is-inherited-untouched');
        }
      };

      const sOpt = TASK_STATUS_OPTIONS.find((o) => o.key === item.status) || TASK_STATUS_OPTIONS[0];
      top.append(makePillButton(sOpt.label, sOpt.tone, (btn) => {
        openOptionsPopover(btn, TASK_STATUS_OPTIONS, item.status, (nextKey) => {
          item.status = nextKey;
          if (nextKey === 'done' && Number(item.progress) < 100) item.progress = 100;
          touchInherited(item);
          emitDraft();
          rerender();
        });
      }, `ie-${testPrefix}-status-${idx}`));

      const titleSlot = el('div', 'ie-weekly-title-slot');
      const tInp = el('input', 'ie-inline-input');
      tInp.type = 'text';
      tInp.maxLength = 160;
      tInp.placeholder = `输入${title}标题…`;
      tInp.value = item.title || '';
      tInp.style.fontWeight = '600';
      tInp.dataset.testid = `ie-${testPrefix}-title-${idx}`;
      tInp.addEventListener('input', () => { item.title = tInp.value; clearUntouchedInline(); emitDraft(); });
      titleSlot.append(tInp);
      if (inhPill) titleSlot.append(inhPill);
      top.append(titleSlot);

      const progWrap = el('div', 'ie-prog-editor');
      const slider = el('input', 'ie-prog-slider');
      slider.type = 'range';
      slider.min = '0';
      slider.max = '100';
      slider.step = '5';
      slider.value = String(item.progress ?? 0);
      slider.dataset.testid = `ie-${testPrefix}-prog-${idx}`;
      const pctSpan = el('span', 'ie-prog-num num', `${item.progress ?? 0}%`);
      slider.addEventListener('input', () => {
        item.progress = Number(slider.value) || 0;
        pctSpan.textContent = `${item.progress}%`;
        clearUntouchedInline();
        emitDraft();
      });
      progWrap.append(slider, pctSpan);
      top.append(progWrap);
      row.append(top);

      const noteTa = autoGrowTextarea(el('textarea', 'ie-inline-textarea'));
      noteTa.rows = 1;
      noteTa.maxLength = 1000;
      noteTa.placeholder = '说明当前现状、影响、根因或加固计划（支持 #PR / #Issue 编号）…';
      noteTa.value = item.note || '';
      noteTa.style.fontSize = '13px';
      noteTa.dataset.testid = `ie-${testPrefix}-note-${idx}`;
      noteTa.addEventListener('input', () => { item.note = noteTa.value; clearUntouchedInline(); emitDraft(); });
      row.append(noteTa);

      const foot = el('div', 'ie-weekly-row-actions');
      const leftActs = el('div', 'ie-action-group');
      const owInp = el('input', 'ie-inline-input is-compact');
      owInp.type = 'text';
      owInp.maxLength = 64;
      owInp.placeholder = '负责人';
      owInp.value = item.owner || '';
      owInp.style.width = '112px';
      owInp.dataset.testid = `ie-${testPrefix}-owner-${idx}`;
      owInp.addEventListener('input', () => { item.owner = owInp.value; clearUntouchedInline(); emitDraft(); });

      const refsInp = el('input', 'ie-inline-input is-compact ie-refs-input');
      refsInp.type = 'text';
      refsInp.placeholder = '关联 #123, v2.4';
      refsInp.value = (item.refs || []).join(', ');
      refsInp.setAttribute('aria-label', '关联 PR 或 Issue 编号');
      refsInp.addEventListener('input', () => { item.refs = parseRefs(refsInp.value); clearUntouchedInline(); emitDraft(); });
      leftActs.append(owInp, refsInp);

      const rightActs = el('div', 'ie-action-group');
      rightActs.append(
        makeIconBtn('↑', '上移', () => {
          [items[idx - 1], items[idx]] = [items[idx], items[idx - 1]];
          emitDraft();
          rerender();
        }, { disabled: idx === 0 }),
        makeIconBtn('↓', '下移', () => {
          [items[idx], items[idx + 1]] = [items[idx + 1], items[idx]];
          emitDraft();
          rerender();
        }, { disabled: idx === items.length - 1 }),
        makeIconBtn('', '删除', () => {
          items.splice(idx, 1);
          emitDraft();
          rerender();
        }, { danger: true, svg: 'trash', testId: `ie-${testPrefix}-del-${idx}` }),
      );
      foot.append(leftActs, rightActs);
      row.append(foot);
      card.append(row);
    });

    sec.append(card);
    return sec;
  }

  // ---------------------------------------------------------------- Visual Boolean Label Filter Groups Builder (AND / OR / NOT)

  function collectRepoLabelNames(snap) {
    const seen = new Set();
    const names = [];
    const add = (name) => {
      const clean = String(name || '').trim();
      const low = clean.toLowerCase();
      if (!clean || seen.has(low)) return;
      seen.add(low);
      names.push(clean);
    };
    const iss = snap?.sections?.issues?.data;
    const prs = snap?.sections?.prs?.data;
    if (iss?.label_colors && typeof iss.label_colors === 'object') {
      for (const name of Object.keys(iss.label_colors)) add(name);
    }
    for (const l of (iss?.label_catalog || [])) add(typeof l === 'string' ? l : l?.name);
    for (const l of (iss?.unused_labels || [])) add(typeof l === 'string' ? l : l?.name);
    for (const l of (iss?.labels || [])) add(typeof l === 'string' ? l : l?.name);
    for (const list of [iss?.items, iss?.closed_recent, prs?.items, prs?.recent_merged, prs?.recent_closed_unmerged]) {
      for (const item of (list || [])) {
        for (const l of (item?.labels || [])) add(typeof l === 'string' ? l : l?.name);
      }
    }
    names.sort((a, b) => a.localeCompare(b));
    return names;
  }

  function ensureLabelsDatalist(snap) {
    let dl = document.getElementById('ie-repo-labels-datalist');
    if (!dl) {
      dl = document.createElement('datalist');
      dl.id = 'ie-repo-labels-datalist';
      document.body.append(dl);
    }
    const names = collectRepoLabelNames(snap);
    dl.replaceChildren(...names.map((name) => {
      const opt = document.createElement('option');
      opt.value = name;
      return opt;
    }));
  }

  function countRuleNodes(node) {
    if (!node || typeof node !== 'object') return 0;
    if (node.op === 'label') return 1;
    if (node.op === 'not') return 1 + countRuleNodes(node.rule);
    if (node.op === 'and' || node.op === 'or') {
      return 1 + (Array.isArray(node.rules) ? node.rules.reduce((a, r) => a + countRuleNodes(r), 0) : 0);
    }
    return 0;
  }

  function buildFilterGroupsEditor(kind, ctx) {
    const M = window.GSBManagementView;
    const kindLbl = kind === 'prs' ? 'PR' : 'Issue';
    const repoName = ctx.snap?.repo || ctx.report?.repository || '';
    const repoUrl = ctx.snap?.repo_url || (repoName ? `https://github.com/${repoName}` : '');
    const groups = st.filterGroups[kind] || (st.filterGroups[kind] = []);
    const lim = currentLimits();
    ensureLabelsDatalist(ctx.snap);

    const wrap = el('div', 'mgmt-filter-groups ie-filter-groups');
    wrap.dataset.testid = `ie-filter-groups-${kind}`;

    const head = el('div', 'mgmt-sub-head');
    const titleWrap = el('div', 'ie-fg-head-left');
    titleWrap.append(
      el('span', 'mgmt-sub-title', `标签组合筛选清单（${groups.length} / ${lim.maxFilterGroups} 组）`),
      el('span', 'mgmt-sub-note', `支持多组自定义标题与「与 / 或 / 非」标签组合规则，实时列出符合条件的${kindLbl}`),
    );
    const addGroupBtn = el('button', 'ie-btn', `+ 添加 ${kindLbl} 筛选组`);
    addGroupBtn.type = 'button';
    addGroupBtn.disabled = groups.length >= lim.maxFilterGroups;
    addGroupBtn.dataset.testid = `ie-add-fg-${kind}`;
    addGroupBtn.addEventListener('click', () => {
      groups.push({
        id: genId(kind === 'prs' ? 'prg' : 'isg'),
        title: '',
        scope: 'open',
        rule: { op: 'and', rules: [{ op: 'label', label: '' }] },
        max_items: 20,
      });
      emitDraft();
      rerender();
      setTimeout(() => {
        const inputs = document.querySelectorAll(`[data-testid^="ie-fg-title-${kind}-"]`);
        inputs[inputs.length - 1]?.focus();
      }, 0);
    });
    head.append(titleWrap, addGroupBtn);
    wrap.append(head);

    if (!groups.length) {
      wrap.append(el('div', 'mgmt-match-empty', `暂未配置 ${kindLbl} 标签筛选组；点击右上角「+ 添加 ${kindLbl} 筛选组」即可按与/或/非规则分组展示重点${kindLbl}。`));
      return wrap;
    }

    const listEl = el('div', 'mgmt-filter-group-list');
    const colorMap = M?.collectLabelColorMap ? M.collectLabelColorMap(ctx.snap) : new Map();

    groups.forEach((group, gIdx) => {
      const card = el('div', 'mgmt-filter-group ie-fg-card');
      card.dataset.testid = `ie-fg-card-${kind}-${gIdx}`;

      const liveCountPill = el('span', 'mgmt-pill is-info', '');
      const livePreviewHost = el('div', 'ie-fg-live-preview');

      const refreshLivePreview = () => {
        const pool = M?.collectSnapshotItemsWithMeta
          ? M.collectSnapshotItemsWithMeta(ctx.snap, kind, group.scope || 'open')
          : { items: M?.collectSnapshotItems ? M.collectSnapshotItems(ctx.snap, kind, group.scope || 'open') : [], truncated: false };
        const matched = M?.evaluateLabelRule ? pool.items.filter((it) => M.evaluateLabelRule(group.rule, it.labels)) : [];
        liveCountPill.textContent = pool.truncated ? `命中 ≥ ${matched.length} 条（抽样）` : `命中 ${matched.length} 条`;
        liveCountPill.className = `mgmt-pill ${pool.truncated ? 'is-warn' : (matched.length > 0 ? 'is-info' : 'is-neutral')}`;
        if (M?.renderFilterGroupsBlock) {
          const rendered = M.renderFilterGroupsBlock(
            [{ ...group, title: group.title || '预览' }],
            ctx.snap,
            kind,
            repoUrl,
          );
          const tmp = document.createElement('div');
          tmp.innerHTML = rendered;
          const ruleStrip = tmp.querySelector('.mgmt-filter-rule-strip');
          const truncNote = tmp.querySelector('.mgmt-filter-trunc-note');
          const matchList = tmp.querySelector('.mgmt-match-list');
          const matchMore = tmp.querySelector('.mgmt-match-more');
          const matchEmpty = tmp.querySelector('.mgmt-match-empty');
          livePreviewHost.replaceChildren();
          if (ruleStrip) livePreviewHost.append(ruleStrip);
          if (truncNote) livePreviewHost.append(truncNote);
          if (matchList) livePreviewHost.append(matchList);
          if (matchMore) livePreviewHost.append(matchMore);
          if (matchEmpty) livePreviewHost.append(matchEmpty);
        }
      };

      // Top header row: title + scope + max_items + matched pill + move/delete
      const gHead = el('div', 'ie-fg-card-head');
      const titleInp = el('input', 'ie-inline-input ie-fg-title-input');
      titleInp.type = 'text';
      titleInp.maxLength = 160;
      titleInp.placeholder = `输入分组标题，如：高优待修 ${kindLbl}`;
      titleInp.value = group.title || '';
      titleInp.dataset.testid = `ie-fg-title-${kind}-${gIdx}`;
      titleInp.addEventListener('input', () => {
        group.title = titleInp.value;
        emitDraft();
      });

      const scopeSel = document.createElement('select');
      scopeSel.className = 'ie-fg-select';
      scopeSel.setAttribute('aria-label', '筛选范围');
      scopeSel.dataset.testid = `ie-fg-scope-${kind}-${gIdx}`;
      for (const optDef of FILTER_SCOPE_OPTIONS[kind]) {
        const o = document.createElement('option');
        o.value = optDef.key;
        o.textContent = optDef.label;
        if ((group.scope || 'open') === optDef.key) o.selected = true;
        scopeSel.append(o);
      }
      scopeSel.addEventListener('change', () => {
        group.scope = scopeSel.value;
        emitDraft();
        refreshLivePreview();
      });

      const headRight = el('div', 'ie-action-group');
      headRight.append(
        scopeSel,
        liveCountPill,
        makeIconBtn('↑', '上移分组', () => {
          [groups[gIdx - 1], groups[gIdx]] = [groups[gIdx], groups[gIdx - 1]];
          emitDraft();
          rerender();
        }, { disabled: gIdx === 0 }),
        makeIconBtn('↓', '下移分组', () => {
          [groups[gIdx], groups[gIdx + 1]] = [groups[gIdx + 1], groups[gIdx]];
          emitDraft();
          rerender();
        }, { disabled: gIdx === groups.length - 1 }),
        makeIconBtn('', '删除筛选组', () => {
          groups.splice(gIdx, 1);
          emitDraft();
          rerender();
        }, { danger: true, svg: 'trash', testId: `ie-fg-del-${kind}-${gIdx}` }),
      );
      gHead.append(titleInp, headRight);
      card.append(gHead);

      // Visual Recursive Boolean Rule Tree Builder
      const renderRuleNode = (node, replaceSelf, removeSelf, depth, pathTag) => {
        const totalNodes = countRuleNodes(group.rule);

        // Leaf: `{ op: 'label' }` OR negated leaf `{ op: 'not', rule: { op: 'label' } }`
        const isNegatedLeaf = node.op === 'not' && node.rule && node.rule.op === 'label';
        if (node.op === 'label' || isNegatedLeaf) {
          const leafRow = el('div', 'ie-rule-leaf-row');
          const canWrapNot = isNegatedLeaf || (depth + 1 <= lim.maxRuleDepth && totalNodes + 1 <= lim.maxRuleNodes);
          const negBtn = el('button', `ie-rule-op-toggle${isNegatedLeaf ? ' is-not' : ' is-pos'}`, isNegatedLeaf ? '非（不含）' : '含标签');
          negBtn.type = 'button';
          negBtn.disabled = !canWrapNot;
          negBtn.dataset.testid = `ie-fg-neg-${kind}-${gIdx}-${pathTag}`;
          negBtn.title = canWrapNot ? '点击切换「含标签」与「非（不含该标签）」' : `已达最大嵌套深度（${lim.maxRuleDepth} 层）`;
          negBtn.addEventListener('click', () => {
            const curLabel = isNegatedLeaf ? node.rule.label : node.label;
            replaceSelf(isNegatedLeaf ? { op: 'label', label: curLabel } : { op: 'not', rule: { op: 'label', label: curLabel } });
            emitDraft();
            rerender();
          });

          const lblInp = el('input', 'ie-inline-input is-compact ie-rule-label-input');
          lblInp.type = 'text';
          lblInp.maxLength = 100;
          lblInp.setAttribute('list', 'ie-repo-labels-datalist');
          lblInp.placeholder = '输入或选择标签名（如 type/bug）';
          lblInp.value = isNegatedLeaf ? (node.rule.label || '') : (node.label || '');
          lblInp.dataset.testid = `ie-fg-label-${kind}-${gIdx}-${pathTag}`;
          lblInp.addEventListener('input', () => {
            if (isNegatedLeaf) node.rule.label = lblInp.value;
            else node.label = lblInp.value;
            emitDraft();
            refreshLivePreview();
          });

          leafRow.append(negBtn, lblInp);
          if (depth === 1) {
            const expandBtn = el('button', 'ie-btn is-ghost', '+ 组合条件');
            expandBtn.type = 'button';
            expandBtn.addEventListener('click', () => {
              replaceSelf({ op: 'and', rules: [node, { op: 'label', label: '' }] });
              emitDraft();
              rerender();
            });
            leafRow.append(expandBtn);
          }
          if (removeSelf) {
            leafRow.append(makeIconBtn('×', '移除条件', () => {
              removeSelf();
              emitDraft();
              rerender();
            }, { danger: true }));
          }
          return leafRow;
        }

        // Negated compound group: `{ op: 'not', rule: { op: 'and'|'or'|... } }`
        if (node.op === 'not') {
          const notBox = el('div', 'ie-rule-group is-not-box');
          const nHead = el('div', 'ie-rule-group-head');
          nHead.append(el('span', 'mgmt-rule-op is-not', '非（取反整组）'));
          const nActs = el('div', 'ie-action-group');
          const unwrapBtn = el('button', 'ie-btn is-ghost', '取消取反');
          unwrapBtn.type = 'button';
          unwrapBtn.addEventListener('click', () => {
            replaceSelf(node.rule);
            emitDraft();
            rerender();
          });
          nActs.append(unwrapBtn);
          if (removeSelf) {
            nActs.append(makeIconBtn('×', '移除取反组', () => {
              removeSelf();
              emitDraft();
              rerender();
            }, { danger: true }));
          }
          nHead.append(nActs);
          notBox.append(nHead);
          notBox.append(renderRuleNode(
            node.rule,
            (nextChild) => { node.rule = nextChild; },
            null,
            depth + 1,
            `${pathTag}-n`,
          ));
          return notBox;
        }

        // Compound AND / OR group
        const box = el('div', `ie-rule-group is-${node.op}`);
        const gBar = el('div', 'ie-rule-group-head');
        const opSeg = el('div', 'ie-rule-op-seg');
        for (const [opKey, opLabel] of [['and', '与（全部满足）'], ['or', '或（任一满足）']]) {
          const b = el('button', node.op === opKey ? 'on' : '', opLabel);
          b.type = 'button';
          b.dataset.testid = `ie-fg-op-${kind}-${gIdx}-${pathTag}-${opKey}`;
          b.addEventListener('click', () => {
            if (node.op === opKey) return;
            node.op = opKey;
            emitDraft();
            rerender();
          });
          opSeg.append(b);
        }
        gBar.append(opSeg);
        if (removeSelf) {
          gBar.append(makeIconBtn('×', '移除子条件组', () => {
            removeSelf();
            emitDraft();
            rerender();
          }, { danger: true }));
        }
        box.append(gBar);

        const childrenWrap = el('div', 'ie-rule-children');
        const rules = Array.isArray(node.rules) ? node.rules : (node.rules = [{ op: 'label', label: '' }]);
        rules.forEach((child, cIdx) => {
          const canRemove = rules.length > 1 || Boolean(removeSelf);
          childrenWrap.append(renderRuleNode(
            child,
            (nextChild) => { rules[cIdx] = nextChild; },
            canRemove ? () => {
              rules.splice(cIdx, 1);
              if (!rules.length && removeSelf) removeSelf();
            } : null,
            depth + 1,
            `${pathTag}-${cIdx}`,
          ));
        });
        box.append(childrenWrap);

        const underChildCap = rules.length < 16;
        // Depth checks match server maxRuleDepth (root=1):
        // - label child: depth + 1, +1 node
        // - not(label) child: depth + 2, +2 nodes
        // - subGroup(label) child: depth + 2, +2 nodes
        // - not(subGroup(label)) child: depth + 3, +3 nodes
        const canAddLeaf = underChildCap && totalNodes + 1 <= lim.maxRuleNodes && depth + 1 <= lim.maxRuleDepth;
        const canAddNotLeaf = underChildCap && totalNodes + 2 <= lim.maxRuleNodes && depth + 2 <= lim.maxRuleDepth;
        const canAddSub = underChildCap && totalNodes + 2 <= lim.maxRuleNodes && depth + 2 <= lim.maxRuleDepth;
        const canAddNotSub = underChildCap && totalNodes + 3 <= lim.maxRuleNodes && depth + 3 <= lim.maxRuleDepth;
        const gFoot = el('div', 'ie-rule-group-foot');
        const addLblBtn = el('button', 'ie-btn is-ghost', '+ 标签条件');
        addLblBtn.type = 'button';
        addLblBtn.disabled = !canAddLeaf;
        addLblBtn.dataset.testid = `ie-fg-add-cond-${kind}-${gIdx}-${pathTag}`;
        addLblBtn.addEventListener('click', () => {
          rules.push({ op: 'label', label: '' });
          emitDraft();
          rerender();
        });
        const addNotLblBtn = el('button', 'ie-btn is-ghost', '+ 非标签');
        addNotLblBtn.type = 'button';
        addNotLblBtn.disabled = !canAddNotLeaf;
        addNotLblBtn.dataset.testid = `ie-fg-add-not-cond-${kind}-${gIdx}-${pathTag}`;
        addNotLblBtn.addEventListener('click', () => {
          rules.push({ op: 'not', rule: { op: 'label', label: '' } });
          emitDraft();
          rerender();
        });
        gFoot.append(addLblBtn, addNotLblBtn);
        if (canAddSub) {
          const subOp = node.op === 'and' ? 'or' : 'and';
          const addSubBtn = el('button', 'ie-btn is-ghost', `+ 子组（${subOp === 'or' ? '或' : '与'}）`);
          addSubBtn.type = 'button';
          addSubBtn.dataset.testid = `ie-fg-add-sub-${kind}-${gIdx}-${pathTag}`;
          addSubBtn.addEventListener('click', () => {
            rules.push({ op: subOp, rules: [{ op: 'label', label: '' }] });
            emitDraft();
            rerender();
          });
          gFoot.append(addSubBtn);
        }
        if (canAddNotSub) {
          const addNotGroupBtn = el('button', 'ie-btn is-ghost', '+ 非（子组）');
          addNotGroupBtn.type = 'button';
          addNotGroupBtn.dataset.testid = `ie-fg-add-not-sub-${kind}-${gIdx}-${pathTag}`;
          addNotGroupBtn.addEventListener('click', () => {
            rules.push({ op: 'not', rule: { op: 'or', rules: [{ op: 'label', label: '' }] } });
            emitDraft();
            rerender();
          });
          gFoot.append(addNotGroupBtn);
        }
        box.append(gFoot);
        return box;
      };

      const ruleEditorWrap = el('div', 'ie-fg-rule-builder');
      ruleEditorWrap.append(renderRuleNode(
        group.rule,
        (nextRoot) => { group.rule = nextRoot; },
        null,
        1,
        'r',
      ));
      card.append(ruleEditorWrap, livePreviewHost);
      refreshLivePreview();
      listEl.append(card);
    });

    wrap.append(listEl);
    return wrap;
  }

  function buildPulseModuleElements(ctx) {
    const M = window.GSBManagementView;
    const previewReportData = buildPreviewReportData(ctx.report);
    const modOpts = {
      window: ctx.window,
      enabledTabs: ctx.enabledTabs,
      independentOrigin: ctx.independentOrigin === true,
      hideFilterGroups: true,
    };
    const parseSec = (html) => {
      const box = document.createElement('div');
      box.innerHTML = html || '';
      return box.firstElementChild || el('section', 'mgmt-section');
    };

    const prSec = parseSec(M?.renderPrModule ? M.renderPrModule(ctx.snap, ctx.delivery, previewReportData, modOpts) : '');
    const prHead = prSec.querySelector('.mgmt-sec-head');
    if (prHead) {
      const hl = st.period?.highlights || { prs: [], issues: [] };
      const pinCount = (hl.prs?.length || 0) + (hl.issues?.length || 0);
      const pinBtn = el('button', `ie-btn${pinCount ? ' is-active' : ''}`);
      pinBtn.type = 'button';
      pinBtn.append(iconSpan('pin'), document.createTextNode(pinCount ? `已置顶 ${pinCount} 项 PR/Issue` : '置顶重点 PR / Issue'));
      pinBtn.dataset.testid = 'ie-highlights-btn';
      pinBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openHighlightsPopover(pinBtn);
      });
      const existingLink = prHead.querySelector('.mgmt-drill-link');
      const rightGroup = el('div', 'ie-sec-head-tools');
      rightGroup.append(pinBtn);
      if (existingLink) rightGroup.append(existingLink);
      prHead.append(rightGroup);
    }
    const prCard = prSec.querySelector('#mgmt-mod-prs');
    if (prCard) prCard.append(buildFilterGroupsEditor('prs', ctx));

    const issSec = parseSec(M?.renderIssueModule ? M.renderIssueModule(ctx.snap, ctx.delivery, previewReportData, modOpts) : '');
    const issCard = issSec.querySelector('#mgmt-mod-issues');
    if (issCard) issCard.append(buildFilterGroupsEditor('issues', ctx));

    const testSec = parseSec(M?.renderScheduledTestsModule ? M.renderScheduledTestsModule(ctx.snap, ctx.delivery, previewReportData, modOpts) : '');

    return [prSec, issSec, testSec];
  }

  function buildEmbeddedWidgetsManager(ctx) {
    const lim = currentLimits();
    const avail = st.availableWidgets.length
      ? st.availableWidgets
      : (Array.isArray(ctx.report?.available_widgets) ? ctx.report.available_widgets : []);
    const sec = el('section', 'mgmt-section ie-widget-manager');
    sec.id = 'mgmt-sec-widgets-mgr';
    sec.dataset.testid = 'ie-embedded-widgets-section';

    const head = el('div', 'mgmt-sec-head mgmt-sec-head-split');
    const hLeft = el('div', 'mgmt-sec-head-left');
    hLeft.append(
      el('h2', '', `嵌入本仓看板组件（${st.embeddedWidgets.length}）`),
      el('span', 'sub', '可将本仓已发布的自定义静态页以独立板块或定时 CI 视图形式直接嵌入项目管理页，周报封存时自动整目录归档'),
    );
    const tools = el('div', 'ie-sec-head-tools');
    if (avail.length) {
      const addBtn = el('button', 'ie-btn', '+ 嵌入看板组件');
      addBtn.type = 'button';
      addBtn.disabled = st.embeddedWidgets.length >= lim.maxEmbeddedWidgets;
      addBtn.dataset.testid = 'ie-add-embedded-widget';
      addBtn.addEventListener('click', () => {
        const first = avail.find((a) => !st.embeddedWidgets.some((w) => w.slug === a.slug)) || avail[0];
        if (!first) return;
        st.embeddedWidgets.push({
          id: genId('ew'),
          slug: first.slug,
          title: first.title || first.slug,
          entry: first.has_widget_entry ? 'widget.html' : '',
          placement: 'section',
          height: 480,
        });
        emitDraft();
        rerender();
      });
      tools.append(addBtn);
    }
    head.append(hLeft, tools);
    sec.append(head);

    const card = el('div', 'card mgmt-full-card ie-widget-card');
    if (!avail.length && !st.embeddedWidgets.length) {
      card.append(el('div', 'empty', '当前仓库尚未配置自定义静态站页签；创建并发布自定义静态站后，可在此一键嵌入至项目管理页。'));
      sec.append(card);
      return sec;
    }
    if (!st.embeddedWidgets.length) {
      card.append(el('div', 'empty', `当前检测到 ${avail.length} 个可嵌入的本仓静态站页签；点击右上角「+ 嵌入看板组件」即可在项目管理页原生呈现。`));
      sec.append(card);
      return sec;
    }

    const previewData = buildPreviewReportData(ctx.report);
    const M = window.GSBManagementView;
    st.embeddedWidgets.forEach((w, idx) => {
      const row = el('div', 'ie-widget-row');
      row.dataset.testid = `ie-embedded-widget-row-${idx}`;

      const top = el('div', 'ie-widget-row-top');
      const slugSel = document.createElement('select');
      slugSel.className = 'ie-fg-select';
      slugSel.setAttribute('aria-label', '选择看板静态页');
      slugSel.dataset.testid = `ie-widget-slug-${idx}`;
      const slugOptions = avail.slice();
      if (w.slug && !slugOptions.some((a) => a.slug === w.slug)) {
        slugOptions.push({ slug: w.slug, title: w.title || w.slug, published: false, has_widget_entry: false });
      }
      for (const a of slugOptions) {
        const opt = document.createElement('option');
        opt.value = a.slug;
        opt.textContent = `${a.title || a.slug} (${a.slug})${a.published === false ? ' · 未发布' : ''}`;
        if (a.slug === w.slug) opt.selected = true;
        slugSel.append(opt);
      }
      slugSel.addEventListener('change', () => {
        w.slug = slugSel.value;
        const picked = slugOptions.find((a) => a.slug === w.slug);
        if (picked && !w.title) w.title = picked.title || picked.slug;
        emitDraft();
        rerender();
      });

      const titleInp = el('input', 'ie-inline-input is-compact');
      titleInp.type = 'text';
      titleInp.maxLength = 160;
      titleInp.placeholder = '板块标题（留空使用页签标题）';
      titleInp.value = w.title || '';
      titleInp.dataset.testid = `ie-widget-title-${idx}`;
      titleInp.addEventListener('input', () => { w.title = titleInp.value; emitDraft(); });

      const placeSel = document.createElement('select');
      placeSel.className = 'ie-fg-select';
      placeSel.setAttribute('aria-label', '展示位置');
      placeSel.dataset.testid = `ie-widget-placement-${idx}`;
      for (const [val, lbl] of [['section', '独立通栏板块'], ['replace_scheduled_ci', '替代默认定时 CI']]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = lbl;
        if (w.placement === val) opt.selected = true;
        placeSel.append(opt);
      }
      placeSel.addEventListener('change', () => {
        const nextVal = placeSel.value === 'replace_scheduled_ci' ? 'replace_scheduled_ci' : 'section';
        if (nextVal === 'replace_scheduled_ci') {
          st.embeddedWidgets.forEach((other, j) => {
            if (j !== idx && other.placement === 'replace_scheduled_ci') other.placement = 'section';
          });
        }
        w.placement = nextVal;
        emitDraft();
        rerender();
      });

      const entryInp = el('input', 'ie-inline-input is-compact');
      entryInp.type = 'text';
      entryInp.maxLength = 240;
      entryInp.placeholder = '入口文件（默认首页，如 widget.html）';
      entryInp.value = w.entry || '';
      entryInp.dataset.testid = `ie-widget-entry-${idx}`;
      entryInp.addEventListener('input', () => { w.entry = entryInp.value; emitDraft(); });

      const hInp = el('input', 'ie-inline-input is-compact num');
      hInp.type = 'number';
      hInp.min = '240';
      hInp.max = '2400';
      hInp.step = '20';
      hInp.style.width = '82px';
      hInp.title = '初始高度（px，支持页面自动撑高）';
      hInp.value = String(w.height || 480);
      hInp.addEventListener('input', () => {
        const v = Number(hInp.value);
        if (Number.isFinite(v) && v >= 240 && v <= 2400) {
          w.height = Math.round(v);
          emitDraft();
        }
      });

      const acts = el('div', 'ie-action-group');
      acts.append(
        makeIconBtn('↑', '上移组件', () => {
          [st.embeddedWidgets[idx - 1], st.embeddedWidgets[idx]] = [st.embeddedWidgets[idx], st.embeddedWidgets[idx - 1]];
          emitDraft();
          rerender();
        }, { disabled: idx === 0 }),
        makeIconBtn('↓', '下移组件', () => {
          [st.embeddedWidgets[idx], st.embeddedWidgets[idx + 1]] = [st.embeddedWidgets[idx + 1], st.embeddedWidgets[idx]];
          emitDraft();
          rerender();
        }, { disabled: idx === st.embeddedWidgets.length - 1 }),
        makeIconBtn('', '移除嵌入组件', () => {
          st.embeddedWidgets.splice(idx, 1);
          emitDraft();
          rerender();
        }, { danger: true, svg: 'trash', testId: `ie-widget-del-${idx}` }),
      );

      top.append(slugSel, titleInp, placeSel, entryInp, hInp, acts);
      row.append(top);

      if (w.placement === 'section' && M?.renderEmbeddedWidgetSection) {
        const previewHost = document.createElement('div');
        previewHost.className = 'ie-widget-live-preview';
        previewHost.innerHTML = M.renderEmbeddedWidgetSection(w, idx, previewData, {
          independentOrigin: ctx.independentOrigin === true,
          archived: false,
        });
        const frameWrap = previewHost.querySelector('.mgmt-widget-frame-wrap');
        if (frameWrap) row.append(frameWrap);
      }

      card.append(row);
    });

    sec.append(card);
    return sec;
  }

  function buildGovComposer(item, idx, kind) {
    const box = el('div', `ie-gov-composer${kind === 'progress' ? '' : ' is-warn'}`);
    box.dataset.testid = `ie-gov-composer-${kind}-${idx}`;

    const head = el('div', 'ie-gov-composer-title');
    const titleText = kind === 'progress'
      ? '追加进展记录（只增不删，保留时间线）'
      : kind === 'adjust'
        ? '记录计划调整 / 顺延（保留原承诺，须写明原因）'
        : '关闭承诺事项（须写明关闭原因，保留记录）';
    head.append(el('span', '', titleText));
    box.append(head);

    let actionSel = null;
    let adjTitleInp = null;
    if (kind === 'adjust') {
      actionSel = document.createElement('select');
      actionSel.dataset.testid = `ie-gov-action-${idx}`;
      for (const [v, l] of [['adjust', '调整计划范围 / 方式'], ['defer', '顺延至下个周期']]) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = l;
        actionSel.append(o);
      }
      adjTitleInp = document.createElement('input');
      adjTitleInp.type = 'text';
      adjTitleInp.maxLength = 160;
      adjTitleInp.placeholder = '可选：调整后的目标描述（原定计划标题仍会保留）';
      adjTitleInp.dataset.testid = `ie-gov-adj-title-${idx}`;
      box.append(actionSel, adjTitleInp);
    }

    const ta = document.createElement('textarea');
    ta.maxLength = 500;
    ta.placeholder = kind === 'progress'
      ? '填写最新进展说明（支持 #PR / #Issue 编号）…'
      : kind === 'adjust'
        ? '必填：说明为何调整或顺延此计划…'
        : '必填：说明关闭此项计划的原因…';
    ta.dataset.testid = `ie-gov-text-${idx}`;
    box.append(ta);

    const errEl = el('div', 'ie-gov-composer-err');
    errEl.hidden = true;
    box.append(errEl);

    const foot = el('div', 'ie-gov-composer-foot');
    const cancelBtn = el('button', 'ie-btn is-ghost', '取消');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => {
      st.openComposer = null;
      rerender();
    });
    const submitLabel = kind === 'progress' ? '追加进展' : kind === 'adjust' ? '确认记录调整' : '确认关闭';
    const submitBtn = el('button', 'ie-btn is-primary', submitLabel);
    submitBtn.type = 'button';
    submitBtn.dataset.testid = `ie-gov-submit-${kind}-${idx}`;
    submitBtn.addEventListener('click', () => {
      const text = ta.value.trim();
      if (!text) {
        errEl.textContent = kind === 'progress' ? '进展内容不能为空。' : '必须填写原因才能提交，禁止静默调整或关闭。';
        errEl.hidden = false;
        ta.focus();
        return;
      }
      const nowIso = new Date().toISOString();
      if (kind === 'progress') {
        if (!Array.isArray(item.progress_updates)) item.progress_updates = [];
        item.progress_updates.push({ id: genId('pu'), at: nowIso, text });
      } else if (kind === 'adjust') {
        if (!Array.isArray(item.change_log)) item.change_log = [];
        const adj = adjTitleInp?.value.trim() || '';
        item.change_log.push({
          id: genId('cl'),
          at: nowIso,
          action: actionSel?.value === 'defer' ? 'defer' : 'adjust',
          reason: text,
          ...(adj ? { adjusted_title: adj } : {}),
        });
        item.status = 'adjusted';
      } else {
        if (!Array.isArray(item.change_log)) item.change_log = [];
        item.change_log.push({
          id: genId('cl'),
          at: nowIso,
          action: 'close',
          reason: text,
        });
        item.status = 'closed';
      }
      st.openComposer = null;
      emitDraft();
      rerender();
    });
    foot.append(cancelBtn, submitBtn);
    box.append(foot);
    setTimeout(() => ta.focus(), 0);
    return box;
  }

  function renderEditableWeeklyRow(item, globalIdx, milestones) {
    const weekly = st.period.weekly_plan;
    const isDraft = isDraftCycle();
    const isLocked = !isDraft && item.locked_plan === true;
    const isAdded = !isDraft && !isLocked && !item.origin_period_key;
    const row = el('div', `ie-weekly-row${isLocked ? ' is-locked' : isAdded ? ' is-added' : ''}${item.status === 'closed' ? ' is-closed' : ''}`);
    row.dataset.testid = `ie-weekly-item-${globalIdx}`;
    if (isLocked) row.dataset.lockedPlan = 'true';
    if (isAdded) row.dataset.addedPlan = 'true';

    const top = el('div', 'ie-weekly-row-top');
    const meta = WEEKLY_ALL_META[item.status] || WEEKLY_ALL_META.in_progress;
    top.append(makePillButton(meta.label, meta.tone, (btn) => {
      openOptionsPopover(btn, WEEKLY_STATUS_OPTIONS, item.status, (nextKey) => {
        item.status = nextKey;
        if (nextKey === 'done' && Number(item.progress) < 100) item.progress = 100;
        emitDraft();
        rerender();
      });
    }, `ie-wp-status-${globalIdx}`));

    const titleSlot = el('div', 'ie-weekly-title-slot');
    if (isLocked) {
      const titleSpan = el('strong', 'ie-locked-title', item.title);
      titleSpan.dataset.testid = `ie-wp-locked-title-${globalIdx}`;
      const badge = el('span', 'ie-lock-badge');
      badge.append(iconSpan('lock'), document.createTextNode(item.origin_period_key ? `承接自 ${item.origin_period_key}` : '承诺计划'));
      badge.title = '该条已锁定为本周承诺计划，原定计划不可静默改写或删除；可增加进展或记录调整/关闭原因。';
      titleSlot.append(titleSpan, badge);
    } else {
      const tInp = el('input', 'ie-inline-input');
      tInp.type = 'text';
      tInp.maxLength = 160;
      tInp.placeholder = isDraft ? '输入本周排期事项标题…' : '输入本周临时新增事项标题…';
      tInp.value = item.title || '';
      tInp.style.fontWeight = '600';
      tInp.dataset.testid = `ie-wp-title-${globalIdx}`;
      tInp.addEventListener('input', () => { item.title = tInp.value; emitDraft(); });
      titleSlot.append(tInp);
      if (isDraft && item.origin_period_key) {
        const draftOrig = el('span', 'ie-origin-draft-badge', `顺延自 ${item.origin_period_key}`);
        draftOrig.dataset.testid = `ie-wp-deferred-badge-${globalIdx}`;
        titleSlot.append(draftOrig);
      } else if (isAdded) {
        const addedBadge = el('span', 'ie-added-badge', '临时新增');
        addedBadge.dataset.testid = `ie-wp-added-badge-${globalIdx}`;
        addedBadge.title = '周中临时新增事项（非启动基线计划），公开看板将标注「临时新增」；周期封存前可编辑或删除。';
        titleSlot.append(addedBadge);
      }
    }
    top.append(titleSlot);

    const progWrap = el('div', 'ie-prog-editor');
    const slider = el('input', 'ie-prog-slider');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '100';
    slider.step = '5';
    slider.value = String(item.progress ?? 0);
    slider.dataset.testid = `ie-wp-prog-${globalIdx}`;
    const pctSpan = el('span', 'ie-prog-num num', `${item.progress ?? 0}%`);
    slider.addEventListener('input', () => {
      item.progress = Number(slider.value) || 0;
      pctSpan.textContent = `${item.progress}%`;
      emitDraft();
    });
    progWrap.append(slider, pctSpan);
    top.append(progWrap);
    row.append(top);

    if (isLocked && (item.original_target || item.original_owner)) {
      const parts = [];
      if (item.original_target) parts.push(`原定目标：${item.original_target}`);
      if (item.original_owner) parts.push(`原负责：${item.original_owner}`);
      row.append(el('div', 'ie-baseline-meta', parts.join(' · ')));
    }

    const noteTa = autoGrowTextarea(el('textarea', 'ie-inline-textarea'));
    noteTa.rows = 1;
    noteTa.maxLength = 1000;
    noteTa.placeholder = '进展摘要、验收标准或当前阻塞说明（支持 #PR / #Issue 编号）…';
    noteTa.value = item.note || '';
    noteTa.style.fontSize = '13px';
    noteTa.dataset.testid = `ie-wp-note-${globalIdx}`;
    noteTa.addEventListener('input', () => { item.note = noteTa.value; emitDraft(); });
    row.append(noteTa);

    if (Array.isArray(item.progress_updates) && item.progress_updates.length) {
      const ul = el('ul', 'mgmt-progress-log');
      for (const u of item.progress_updates) {
        const li = document.createElement('li');
        const ts = shortStamp(u.at);
        if (ts) li.append(el('time', 'mgmt-log-time num', ts));
        li.append(el('span', 'mgmt-log-text', u.text || ''));
        ul.append(li);
      }
      row.append(ul);
    }

    if (Array.isArray(item.change_log) && item.change_log.length) {
      const ul = el('ul', 'mgmt-change-log');
      for (const c of item.change_log) {
        const li = document.createElement('li');
        const cm = CHANGE_ACTION_META[c.action] || CHANGE_ACTION_META.adjust;
        const cHead = el('div', 'mgmt-change-head');
        cHead.append(el('span', `mgmt-pill is-${cm.tone}`, cm.label));
        const ts = shortStamp(c.at);
        if (ts) cHead.append(el('time', 'mgmt-log-time num', ts));
        if (c.adjusted_title) cHead.append(el('span', 'mgmt-change-adj', `调整后：${c.adjusted_title}`));
        li.append(cHead, el('div', 'mgmt-change-reason', c.reason || ''));
        ul.append(li);
      }
      row.append(ul);
    }

    const rowFoot = el('div', 'ie-weekly-row-actions');
    const leftActs = el('div', 'ie-action-group');

    if (milestones.length) {
      const rmSel = document.createElement('select');
      rmSel.className = 'ie-roadmap-select';
      rmSel.setAttribute('aria-label', '归属里程碑');
      rmSel.dataset.testid = `ie-wp-roadmap-${globalIdx}`;
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = '归属：其他日常推进';
      if (!item.roadmap_id) noneOpt.selected = true;
      rmSel.append(noneOpt);
      for (const m of milestones) {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = `归属：${m.title || '未命名里程碑'}`;
        if (item.roadmap_id === m.id) opt.selected = true;
        rmSel.append(opt);
      }
      rmSel.addEventListener('change', () => {
        item.roadmap_id = rmSel.value || null;
        emitDraft();
        rerender();
      });
      leftActs.append(rmSel);
    }

    if (!isDraft) {
      const progBtn = el('button', 'ie-btn is-ghost', '+ 增加进展');
      progBtn.type = 'button';
      progBtn.dataset.testid = `ie-weekly-add-progress-${globalIdx}`;
      progBtn.addEventListener('click', () => {
        st.openComposer = st.openComposer?.itemIdx === globalIdx && st.openComposer?.kind === 'progress'
          ? null
          : { itemIdx: globalIdx, kind: 'progress' };
        rerender();
      });
      leftActs.append(progBtn);

      const adjBtn = el('button', 'ie-btn is-ghost', '记录调整 / 顺延');
      adjBtn.type = 'button';
      adjBtn.dataset.testid = `ie-weekly-adjust-${globalIdx}`;
      adjBtn.addEventListener('click', () => {
        st.openComposer = st.openComposer?.itemIdx === globalIdx && st.openComposer?.kind === 'adjust'
          ? null
          : { itemIdx: globalIdx, kind: 'adjust' };
        rerender();
      });
      leftActs.append(adjBtn);

      const closeBtn = el('button', 'ie-btn is-ghost', '关闭事项');
      closeBtn.type = 'button';
      closeBtn.dataset.testid = `ie-weekly-close-${globalIdx}`;
      closeBtn.addEventListener('click', () => {
        st.openComposer = st.openComposer?.itemIdx === globalIdx && st.openComposer?.kind === 'close'
          ? null
          : { itemIdx: globalIdx, kind: 'close' };
        rerender();
      });
      leftActs.append(closeBtn);
    }

    const refsInp = el('input', 'ie-inline-input is-compact ie-refs-input');
    refsInp.type = 'text';
    refsInp.placeholder = '关联 #412, v2.4';
    refsInp.value = (item.refs || []).join(', ');
    refsInp.setAttribute('aria-label', '关联 PR 或版本标签');
    refsInp.addEventListener('input', () => { item.refs = parseRefs(refsInp.value); emitDraft(); });
    leftActs.append(refsInp);

    const rightActs = el('div', 'ie-action-group');
    rightActs.append(
      makeIconBtn('↑', '上移事项', () => {
        [weekly[globalIdx - 1], weekly[globalIdx]] = [weekly[globalIdx], weekly[globalIdx - 1]];
        emitDraft();
        rerender();
      }, { disabled: globalIdx === 0 }),
      makeIconBtn('↓', '下移事项', () => {
        [weekly[globalIdx], weekly[globalIdx + 1]] = [weekly[globalIdx + 1], weekly[globalIdx]];
        emitDraft();
        rerender();
      }, { disabled: globalIdx === weekly.length - 1 }),
    );
    if (!isLocked) {
      rightActs.append(makeIconBtn('', isDraft ? '删除筹备事项' : '删除临时新增事项', () => {
        weekly.splice(globalIdx, 1);
        emitDraft();
        rerender();
      }, { danger: true, svg: 'trash', testId: `ie-weekly-del-${globalIdx}` }));
    }

    rowFoot.append(leftActs, rightActs);
    row.append(rowFoot);

    if (!isDraft && st.openComposer && st.openComposer.itemIdx === globalIdx) {
      row.append(buildGovComposer(item, globalIdx, st.openComposer.kind));
    }

    return row;
  }

  function renderPreviousCycleColumn(prevItems, prevCycle, milestonesById, targetRoadmapId) {
    const col = el('div', 'mgmt-rm-col is-prev');
    col.dataset.testid = targetRoadmapId ? `ie-prev-col-${targetRoadmapId}` : 'ie-prev-col-all';
    const colHead = el('div', 'mgmt-rm-col-head');
    const titleWrap = el('div', 'mgmt-rm-col-title-wrap');
    titleWrap.append(el('span', 'mgmt-rm-col-title', `上周进展（${prevItems.length}）`));
    colHead.append(titleWrap);
    if (prevCycle?.period_key) {
      const prevBadge = (prevCycle.cycle_state === 'archived' || prevCycle.period_locked)
        ? `${prevCycle.period_key} · 已封存只读`
        : `${prevCycle.period_key} · 进行中（参照）`;
      colHead.append(el('span', 'mgmt-pill is-neutral', prevBadge));
    }
    col.append(colHead);

    if (!prevItems.length) {
      col.append(el('div', 'mgmt-col-empty', prevCycle ? '上周无拆解项' : '暂无上一周期记录'));
      return col;
    }

    const isDraft = isDraftCycle();
    const weekly = st.period.weekly_plan;
    const listWrap = el('div', 'ie-weekly-card');
    for (const prevItem of prevItems) {
      const card = el('div', 'ie-rm-prev-item');
      const top = el('div', 'ie-rm-prev-top');
      const meta = WEEKLY_ALL_META[prevItem.status] || WEEKLY_ALL_META.in_progress;
      const tWrap = el('div', 'ie-rm-prev-title-wrap');
      tWrap.append(
        el('span', `mgmt-pill is-${meta.tone}`, meta.label),
        el('strong', 'ie-rm-prev-title', prevItem.title || ''),
      );
      if (!targetRoadmapId && prevItem.roadmap_id && milestonesById?.has(prevItem.roadmap_id)) {
        tWrap.append(el('span', 'mgmt-origin-tag is-milestone', milestonesById.get(prevItem.roadmap_id)));
      }
      top.append(tWrap, el('span', 'mgmt-weekly-pct num', `${Math.max(0, Math.min(100, Math.round(Number(prevItem.progress) || 0)))}%`));
      card.append(top);
      if (prevItem.note) {
        card.append(el('div', 'ie-baseline-meta', prevItem.note));
      }
      const unfinished = prevItem.status !== 'done' && prevItem.status !== 'closed';
      if (isDraft && unfinished && prevCycle?.period_key) {
        const foot = el('div', 'ie-rm-prev-foot');
        const alreadyDeferred = weekly.some((w) => w.origin_item_id && w.origin_item_id === prevItem.id);
        if (alreadyDeferred) {
          const doneTag = el('span', 'ie-deferred-done', '✓ 已顺延到本周');
          doneTag.dataset.testid = `ie-deferred-done-${prevItem.id}`;
          foot.append(doneTag);
        } else {
          const deferBtn = el('button', 'ie-btn is-active', '顺延到本周 →');
          deferBtn.type = 'button';
          deferBtn.disabled = weekly.length >= currentLimits().maxWeekly;
          deferBtn.dataset.testid = `ie-defer-prev-${prevItem.id}`;
          deferBtn.addEventListener('click', () => {
            if (weekly.length >= currentLimits().maxWeekly) return;
            weekly.push({
              id: genId('wp'),
              title: String(prevItem.title || ''),
              status: 'in_progress',
              progress: Math.max(0, Math.min(100, Math.round(Number(prevItem.progress) || 0))),
              note: String(prevItem.note || ''),
              refs: Array.isArray(prevItem.refs) ? [...prevItem.refs] : [],
              roadmap_id: prevItem.roadmap_id || null,
              locked_plan: false,
              origin_period_key: prevCycle.period_key,
              origin_item_id: prevItem.id,
              original_title: String(prevItem.title || ''),
              original_target: '',
              original_owner: '',
              progress_updates: [],
              change_log: [],
            });
            emitDraft();
            rerender();
          });
          foot.append(deferBtn);
        }
        card.append(foot);
      }
      listWrap.append(card);
    }
    col.append(listWrap);
    return col;
  }

  function buildRoadmapAndWeeklySection() {
    const p = st.period;
    const weekly = p.weekly_plan;
    const prevCycle = st.previousCycle || null;
    const prevItems = Array.isArray(prevCycle?.weekly_plan) ? prevCycle.weekly_plan : [];
    const milestones = st.roadmap;
    const isDraft = isDraftCycle();
    const lim = currentLimits();

    const sec = el('section', 'mgmt-section');
    sec.id = 'mgmt-sec-roadmap-weekly';
    sec.dataset.testid = 'ie-roadmap-weekly-section';

    const head = el('div', 'mgmt-sec-head mgmt-sec-head-split');
    const hLeft = el('div', 'mgmt-sec-head-left');
    hLeft.append(
      el('h2', '', 'Roadmap 与周度推进'),
      el('span', 'sub', isDraft
        ? '筹备中可自由增删本周排期、按里程碑拆解任务或一键顺延上周未完项；启动本周后自动锁定原定基线'
        : '按里程碑对照上周进展与本周承诺推进；启动基线不可静默改写，周中可追加进展或留痕调整/关闭'),
    );

    const tools = el('div', 'ie-sec-head-tools');
    if (milestones.length) {
      const modeSeg = el('div', 'seg mgmt-plan-view-switch');
      for (const [key, lbl] of [['milestone', '按里程碑分解'], ['weekly', '按周汇总清单']]) {
        const b = el('button', st.planView === key ? 'on' : '', lbl);
        b.type = 'button';
        b.dataset.testid = `ie-plan-view-${key}`;
        b.setAttribute('aria-pressed', st.planView === key ? 'true' : 'false');
        b.addEventListener('click', () => {
          if (st.planView === key) return;
          st.planView = key;
          rerender();
        });
        modeSeg.append(b);
      }
      tools.append(modeSeg);
    }

    const toggleLbl = el('label', 'ie-toggle-label');
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = st.showRoadmap;
    chk.dataset.testid = 'ie-roadmap-toggle';
    chk.addEventListener('change', () => {
      st.showRoadmap = chk.checked;
      emitDraft();
      rerender();
    });
    toggleLbl.append(chk, document.createTextNode('公开展示里程碑'));

    const addRmBtn = el('button', 'ie-btn', '+ 添加里程碑');
    addRmBtn.type = 'button';
    addRmBtn.disabled = milestones.length >= lim.maxRoadmap;
    addRmBtn.dataset.testid = 'ie-add-roadmap';
    addRmBtn.addEventListener('click', () => {
      milestones.push({
        id: genId('rm'),
        title: '',
        target_date: '',
        status: 'on_track',
        progress: 0,
        summary: '',
      });
      st.showRoadmap = true;
      st.planView = 'milestone';
      emitDraft();
      rerender();
      setTimeout(() => {
        const inputs = document.querySelectorAll('[data-testid^="ie-rm-title-"]');
        inputs[inputs.length - 1]?.focus();
      }, 0);
    });

    const addWeeklyItem = (roadmapId = null) => {
      if (weekly.length >= lim.maxWeekly) return;
      weekly.push({
        id: genId('wp'),
        title: '',
        status: 'in_progress',
        progress: 0,
        note: '',
        refs: [],
        roadmap_id: roadmapId,
        locked_plan: false,
        progress_updates: [],
        change_log: [],
      });
      const createdIdx = weekly.length - 1;
      emitDraft();
      rerender();
      setTimeout(() => {
        document.querySelector(`[data-testid="ie-wp-title-${createdIdx}"]`)?.focus();
      }, 0);
    };

    const addWpBtn = el('button', 'ie-btn', '+ 新增本周事项');
    addWpBtn.type = 'button';
    addWpBtn.disabled = weekly.length >= lim.maxWeekly;
    addWpBtn.dataset.testid = 'ie-add-weekly';
    addWpBtn.addEventListener('click', () => addWeeklyItem(null));

    tools.append(toggleLbl, addRmBtn, addWpBtn);
    head.append(hLeft, tools);
    sec.append(head);

    if (!st.showRoadmap && milestones.length) {
      const banner = el('div', 'ie-hidden-banner');
      banner.append(el('span', '', `Roadmap 里程碑当前已对公开看板隐藏（保留 ${milestones.length} 条），勾选上方「公开展示里程碑」可恢复展示。`));
      sec.append(banner);
    }

    const milestonesById = new Map(milestones.map((m) => [m.id, m.title || '未命名里程碑']));
    const indexedWeekly = weekly.map((item, idx) => ({ item, idx }));
    const prevByRm = new Map();
    const currByRm = new Map();
    const unassignedPrev = [];
    const unassignedCurr = [];
    for (const it of prevItems) {
      if (it.roadmap_id && milestonesById.has(it.roadmap_id)) {
        if (!prevByRm.has(it.roadmap_id)) prevByRm.set(it.roadmap_id, []);
        prevByRm.get(it.roadmap_id).push(it);
      } else {
        unassignedPrev.push(it);
      }
    }
    for (const pair of indexedWeekly) {
      if (pair.item.roadmap_id && milestonesById.has(pair.item.roadmap_id)) {
        if (!currByRm.has(pair.item.roadmap_id)) currByRm.set(pair.item.roadmap_id, []);
        currByRm.get(pair.item.roadmap_id).push(pair);
      } else {
        unassignedCurr.push(pair);
      }
    }

    const stack = el('div', 'mgmt-rm-stack');

    const buildColsForGroup = (pList, cPairs, addRoadmapId, addLabel, addTestId) => {
      const cols = el('div', `mgmt-rm-cols${prevCycle ? '' : ' is-single'}`);
      if (prevCycle) {
        cols.append(renderPreviousCycleColumn(pList, prevCycle, milestonesById, addRoadmapId));
      }
      const currCol = el('div', 'mgmt-rm-col is-curr');
      const colHead = el('div', 'mgmt-rm-col-head');
      const titleWrap = el('div', 'mgmt-rm-col-title-wrap');
      titleWrap.append(el('span', 'mgmt-rm-col-title', `本周计划（${cPairs.length}）`));
      colHead.append(titleWrap);
      const addTaskBtn = el('button', 'ie-btn is-ghost', addLabel);
      addTaskBtn.type = 'button';
      addTaskBtn.disabled = weekly.length >= lim.maxWeekly;
      if (addTestId) addTaskBtn.dataset.testid = addTestId;
      addTaskBtn.addEventListener('click', () => addWeeklyItem(addRoadmapId));
      colHead.append(addTaskBtn);
      currCol.append(colHead);

      if (!cPairs.length) {
        currCol.append(el('div', 'mgmt-col-empty', '本周暂无排期项，点击右上角添加。'));
      } else {
        const listEl = el('div', 'ie-weekly-card');
        for (const pair of cPairs) {
          listEl.append(renderEditableWeeklyRow(pair.item, pair.idx, milestones));
        }
        currCol.append(listEl);
      }
      cols.append(currCol);
      return cols;
    };

    if (st.planView === 'weekly' || !milestones.length) {
      const card = el('article', 'card mgmt-rm-card');
      card.dataset.testid = 'ie-weekly-card';
      card.append(buildColsForGroup(prevItems, indexedWeekly, null, '+ 新增本周事项', ''));
      stack.append(card);
    } else {
      milestones.forEach((m, idx) => {
        const card = el('article', 'card mgmt-rm-card');
        card.id = `ie-rm-card-${idx}`;
        card.dataset.testid = `ie-rm-card-${idx}`;

        const mHead = el('div', 'ie-rm-card-edit-head');
        const mLeft = el('div', 'ie-rm-card-edit-left');

        const sOpt = ROADMAP_STATUS_OPTIONS.find((o) => o.key === m.status) || ROADMAP_STATUS_OPTIONS[1];
        mLeft.append(makePillButton(sOpt.label, sOpt.tone, (btn) => {
          openOptionsPopover(btn, ROADMAP_STATUS_OPTIONS, m.status, (nextKey) => {
            m.status = nextKey;
            if (nextKey === 'done' && Number(m.progress) < 100) m.progress = 100;
            emitDraft();
            rerender();
          });
        }, `ie-rm-status-${idx}`));

        const tInp = el('input', 'ie-inline-input ie-rm-card-title-input');
        tInp.type = 'text';
        tInp.maxLength = 160;
        tInp.placeholder = '输入里程碑标题（如：M1 · 统一调度引擎上线）';
        tInp.value = m.title || '';
        tInp.dataset.testid = `ie-rm-title-${idx}`;
        tInp.addEventListener('input', () => { m.title = tInp.value; emitDraft(); });

        const dInp = el('input', 'ie-inline-input is-compact num ie-rm-card-date-input');
        dInp.type = 'text';
        dInp.maxLength = 40;
        dInp.placeholder = '目标如 2027-01';
        dInp.value = m.target_date || '';
        dInp.dataset.testid = `ie-rm-date-${idx}`;
        dInp.addEventListener('input', () => { m.target_date = dInp.value; emitDraft(); });
        mLeft.append(tInp, dInp);

        const mRight = el('div', 'ie-rm-card-edit-right');
        const progWrap = el('div', 'ie-prog-editor');
        const slider = el('input', 'ie-prog-slider');
        slider.type = 'range';
        slider.min = '0';
        slider.max = '100';
        slider.step = '5';
        slider.value = String(m.progress ?? 0);
        slider.setAttribute('aria-label', `里程碑进度 ${idx + 1}`);
        slider.dataset.testid = `ie-rm-prog-${idx}`;
        const numLbl = el('span', 'ie-prog-num num', `${m.progress ?? 0}%`);
        slider.addEventListener('input', () => {
          m.progress = Number(slider.value) || 0;
          numLbl.textContent = `${m.progress}%`;
          emitDraft();
        });
        progWrap.append(slider, numLbl);
        mRight.append(
          progWrap,
          makeIconBtn('↑', '上移里程碑', () => {
            [milestones[idx - 1], milestones[idx]] = [milestones[idx], milestones[idx - 1]];
            emitDraft();
            rerender();
          }, { disabled: idx === 0 }),
          makeIconBtn('↓', '下移里程碑', () => {
            [milestones[idx], milestones[idx + 1]] = [milestones[idx + 1], milestones[idx]];
            emitDraft();
            rerender();
          }, { disabled: idx === milestones.length - 1 }),
          makeIconBtn('', '删除里程碑', () => {
            const removedId = m.id;
            milestones.splice(idx, 1);
            weekly.forEach((w) => { if (w.roadmap_id === removedId) w.roadmap_id = null; });
            emitDraft();
            rerender();
          }, { danger: true, svg: 'trash', testId: `ie-rm-del-${idx}` }),
        );

        mHead.append(mLeft, mRight);
        card.append(mHead);

        const sTa = autoGrowTextarea(el('textarea', 'ie-inline-textarea ie-rm-scope-ta'));
        sTa.rows = 1;
        sTa.maxLength = 1000;
        sTa.placeholder = '目标范围、关键验收指标或风险说明…';
        sTa.value = m.summary || '';
        sTa.dataset.testid = `ie-rm-summary-${idx}`;
        sTa.addEventListener('input', () => { m.summary = sTa.value; emitDraft(); });
        card.append(sTa);

        card.append(buildColsForGroup(
          prevByRm.get(m.id) || [],
          currByRm.get(m.id) || [],
          m.id,
          '+ 拆解本周任务',
          `ie-rm-add-task-${idx}`,
        ));
        stack.append(card);
      });

      const unCard = el('article', 'card mgmt-rm-card is-unassigned');
      unCard.dataset.testid = 'ie-rm-unassigned';
      const uHead = el('div', 'mgmt-rm-card-head');
      const uLeft = el('div', 'mgmt-rm-card-head-left');
      uLeft.append(
        el('h3', 'mgmt-rm-card-title', '其他日常推进（未归属里程碑）'),
        el('span', 'sub', '日常缺陷修复、运维加固与零散专项'),
      );
      uHead.append(uLeft);
      unCard.append(uHead);
      unCard.append(buildColsForGroup(unassignedPrev, unassignedCurr, null, '+ 添加日常事项', 'ie-rm-add-unassigned'));
      stack.append(unCard);
    }

    sec.append(stack);

    // Preserve legacy next_week_plan records in a compact collapsible card only if non-empty
    const nextWeek = Array.isArray(p.next_week_plan) ? p.next_week_plan : [];
    if (nextWeek.length > 0) {
      const legacyDet = document.createElement('details');
      legacyDet.className = 'card ie-legacy-next-details';
      legacyDet.dataset.testid = 'ie-next-week-section';
      legacyDet.append(el('summary', '', `历史字段：下周计划（${nextWeek.length} 条 · 新版请通过顶栏「筹备下周」编排）`));
      const ol = el('ol', 'mgmt-next-list');
      nextWeek.forEach((item, idx) => {
        const li = el('li', 'mgmt-next-item');
        li.append(el('span', 'mgmt-next-idx num', String(idx + 1)));
        const body = el('div', 'mgmt-next-body');
        body.append(el('strong', 'mgmt-next-title', item.title));
        const metaParts = [];
        if (item.target) metaParts.push(`目标：${item.target}`);
        if (item.owner) metaParts.push(`负责：${item.owner}`);
        if (metaParts.length) body.append(el('div', 'mgmt-next-meta', metaParts.join(' · ')));
        li.append(body);
        ol.append(li);
      });
      legacyDet.append(ol);
      sec.append(legacyDet);
    }

    return sec;
  }

  function buildMarkdownModuleBody(sec, sIdx, repoUrl) {
    const body = document.createElement('div');
    const parsedTable = parsePureGfmTable(sec.markdown);
    const currentMode = st.sectionMdMode[sec.id] || (parsedTable ? 'table' : 'source');

    const toolbar = el('div', 'ie-md-toolbar');
    const leftGroup = el('div', 'ie-action-group');
    const rightGroup = el('div', 'ie-action-group');
    const mdInhPill = makeInheritedPill(sec, `ie-sec-md-inherited-${sIdx}`);
    const clearMdUntouchedInline = () => {
      if (sec.inherited_untouched) {
        sec.inherited_untouched = false;
        mdInhPill?.remove();
      }
    };
    if (mdInhPill) leftGroup.append(mdInhPill);

    if (currentMode === 'table' && parsedTable) {
      leftGroup.append(el('span', 'muted small', '直接点击表格单元格编辑'));
      const clearTblBtn = el('button', 'ie-btn is-ghost', '仅留表头');
      clearTblBtn.type = 'button';
      clearTblBtn.title = '保留表头并清空数据行，便于本周重填';
      clearTblBtn.dataset.testid = `ie-sec-md-clear-${sIdx}`;
      clearTblBtn.addEventListener('click', () => {
        sec.markdown = clearMarkdownKeepHeader(sec.markdown);
        touchInherited(sec);
        emitDraft();
        rerender();
      });
      const toSrcBtn = el('button', 'ie-btn', '</> Markdown 源码');
      toSrcBtn.type = 'button';
      toSrcBtn.dataset.testid = `ie-sec-md-source-toggle-${sIdx}`;
      toSrcBtn.addEventListener('click', () => {
        st.sectionMdMode[sec.id] = 'source';
        rerender();
      });
      rightGroup.append(clearTblBtn, toSrcBtn);
      toolbar.append(leftGroup, rightGroup);
      body.append(toolbar);

      const tWrap = el('div', 'ie-table-editor-wrap');
      const tbl = el('table', 'ie-table-editor');
      tbl.dataset.testid = `ie-sec-table-editor-${sIdx}`;
      const thead = document.createElement('thead');
      const hr = document.createElement('tr');
      const headers = parsedTable.headers.slice();
      const rows = parsedTable.rows.map((r) => r.slice());
      const syncTable = () => {
        sec.markdown = serializeGfmTable(headers, rows);
        clearMdUntouchedInline();
        emitDraft();
      };

      headers.forEach((h, cIdx) => {
        const th = document.createElement('th');
        const cell = el('div', 'ie-th-cell');
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.value = h;
        inp.placeholder = `列 ${cIdx + 1}`;
        inp.dataset.testid = `ie-sec-${sIdx}-th-${cIdx}`;
        inp.addEventListener('input', () => {
          headers[cIdx] = inp.value;
          syncTable();
        });
        cell.append(inp);
        if (headers.length > 1) {
          cell.append(makeIconBtn('×', '删除此列', () => {
            headers.splice(cIdx, 1);
            rows.forEach((r) => r.splice(cIdx, 1));
            syncTable();
            rerender();
          }, { danger: true }));
        }
        th.append(cell);
        hr.append(th);
      });
      const actTh = document.createElement('th');
      actTh.style.width = '36px';
      hr.append(actTh);
      thead.append(hr);

      const tbody = document.createElement('tbody');
      rows.forEach((row, rIdx) => {
        const tr = document.createElement('tr');
        headers.forEach((_, cIdx) => {
          const td = document.createElement('td');
          const inp = document.createElement('input');
          inp.type = 'text';
          inp.value = row[cIdx] ?? '';
          inp.dataset.testid = `ie-sec-${sIdx}-cell-${rIdx}-${cIdx}`;
          inp.addEventListener('input', () => {
            row[cIdx] = inp.value;
            syncTable();
          });
          td.append(inp);
          tr.append(td);
        });
        const actTd = document.createElement('td');
        actTd.append(makeIconBtn('×', '删除此行', () => {
          rows.splice(rIdx, 1);
          syncTable();
          rerender();
        }, { danger: true }));
        tr.append(actTd);
        tbody.append(tr);
      });

      tbl.append(thead, tbody);
      tWrap.append(tbl);
      body.append(tWrap);

      const foot = el('div', 'ie-table-editor-foot');
      const addRowBtn = el('button', 'ie-btn', '+ 添加行');
      addRowBtn.type = 'button';
      addRowBtn.dataset.testid = `ie-sec-table-add-row-${sIdx}`;
      addRowBtn.addEventListener('click', () => {
        rows.push(headers.map(() => ''));
        syncTable();
        rerender();
      });
      const addColBtn = el('button', 'ie-btn', '+ 添加列');
      addColBtn.type = 'button';
      addColBtn.dataset.testid = `ie-sec-table-add-col-${sIdx}`;
      addColBtn.addEventListener('click', () => {
        headers.push(`列 ${headers.length + 1}`);
        rows.forEach((r) => r.push(''));
        syncTable();
        rerender();
      });
      foot.append(addRowBtn, addColBtn);
      body.append(foot);
      return body;
    }

    // Source or preview mode
    const isPreview = currentMode === 'preview';
    const ta = el('textarea', 'ie-md-source');
    ta.maxLength = currentLimits().maxMarkdownLen;
    ta.placeholder = '支持表格（| 列 | ... |）、列表、**加粗**、[链接](https://...) 与 #PR 编号…';
    ta.value = sec.markdown || '';
    ta.dataset.testid = `ie-sec-md-${sIdx}`;
    ta.addEventListener('input', () => {
      sec.markdown = ta.value;
      clearMdUntouchedInline();
      emitDraft();
    });

    const insertSnippet = (snippet) => {
      const cur = sec.markdown || '';
      sec.markdown = cur ? `${cur.trimEnd()}\n\n${snippet}` : snippet;
      touchInherited(sec);
      emitDraft();
      rerender();
    };

    if (!isPreview) {
      const mdFileInput = document.createElement('input');
      mdFileInput.type = 'file';
      mdFileInput.accept = 'image/png,image/jpeg,image/webp,image/gif';
      mdFileInput.hidden = true;
      mdFileInput.addEventListener('change', async () => {
        const f = mdFileInput.files?.[0];
        mdFileInput.value = '';
        if (!f) return;
        try {
          const asset = await uploadImageFile(f);
          const alt = String(f.name || '截图').replace(/\.[^.]+$/, '').replace(/[\[\]()]/g, '').trim() || '截图';
          insertTextAtCursor(ta, `\n![${alt}](${asset.url})\n`, (next) => { sec.markdown = next; emitDraft(); });
        } catch (err) {
          st.summaryUploadError = err instanceof Error ? err.message : String(err);
          rerender();
        }
      });
      body.append(mdFileInput);
      const insImg = el('button', 'ie-btn', '+ 图片');
      insImg.type = 'button';
      insImg.addEventListener('click', () => mdFileInput.click());
      leftGroup.append(insImg);

      const insTbl = el('button', 'ie-btn', '+ 表格');
      insTbl.type = 'button';
      insTbl.addEventListener('click', () => insertSnippet('| 项目 | 状态 | 说明 |\n| --- | --- | --- |\n| 示例条目 | 进行中 | 补充说明 |'));
      const insList = el('button', 'ie-btn', '+ 列表');
      insList.type = 'button';
      insList.addEventListener('click', () => insertSnippet('- **要点标题**：补充具体说明'));
      leftGroup.append(insTbl, insList);
    }

    if (parsedTable) {
      const toTableBtn = el('button', 'ie-btn', '⊞ 表格直编');
      toTableBtn.type = 'button';
      toTableBtn.addEventListener('click', () => {
        st.sectionMdMode[sec.id] = 'table';
        rerender();
      });
      rightGroup.append(toTableBtn);
    }
    if (String(sec.markdown || '').trim()) {
      const clearMdBtn = el('button', 'ie-btn is-ghost', parsedTable ? '仅留表头' : '清空内容');
      clearMdBtn.type = 'button';
      clearMdBtn.dataset.testid = `ie-sec-md-clear-${sIdx}`;
      clearMdBtn.addEventListener('click', () => {
        sec.markdown = clearMarkdownKeepHeader(sec.markdown);
        touchInherited(sec);
        emitDraft();
        rerender();
      });
      rightGroup.append(clearMdBtn);
    }
    const prevToggle = el('button', `ie-btn${isPreview ? ' is-active' : ''}`);
    prevToggle.type = 'button';
    if (isPreview) prevToggle.textContent = '✎ 继续编辑';
    else prevToggle.append(iconSpan('eye'), document.createTextNode('渲染预览'));
    prevToggle.addEventListener('click', () => {
      st.sectionMdMode[sec.id] = isPreview ? 'source' : 'preview';
      rerender();
    });
    rightGroup.append(prevToggle);
    toolbar.append(leftGroup, rightGroup);
    body.append(toolbar);

    if (isPreview) {
      const prevBox = document.createElement('div');
      prevBox.innerHTML = window.GSBManagementView?.renderSafeMarkdown
        ? window.GSBManagementView.renderSafeMarkdown(sec.markdown, repoUrl)
        : esc(sec.markdown);
      body.append(prevBox);
    } else {
      body.append(ta);
    }
    return body;
  }

  function buildCustomSection(sec, sIdx, repoUrl) {
    const sections = st.period.custom_sections;
    const node = el('section', `mgmt-section ie-module-section${sec.enabled === false ? ' is-hidden-module' : ''}`);
    node.id = `mgmt-sec-block-${sIdx}`;
    node.dataset.testid = `ie-custom-section-${sIdx}`;

    const head = el('div', 'mgmt-sec-head mgmt-sec-head-split');
    const headInputs = el('div', 'ie-module-head-inputs');
    const titleInp = el('input', 'ie-inline-input ie-module-title-input');
    titleInp.type = 'text';
    titleInp.maxLength = 160;
    titleInp.placeholder = '输入模块标题（如：生态建设 / 客户试点进展）';
    titleInp.value = sec.title || '';
    titleInp.dataset.testid = `ie-sec-title-${sIdx}`;
    titleInp.addEventListener('input', () => { sec.title = titleInp.value; emitDraft(); });

    const subInp = el('input', 'ie-inline-input ie-module-sub-input');
    subInp.type = 'text';
    subInp.maxLength = 240;
    subInp.placeholder = '可选副标题说明…';
    subInp.value = sec.subtitle || '';
    subInp.dataset.testid = `ie-sec-subtitle-${sIdx}`;
    subInp.addEventListener('input', () => { sec.subtitle = subInp.value; emitDraft(); });
    headInputs.append(titleInp, subInp);

    const tools = el('div', 'ie-sec-head-tools');
    // Inline badges with 5-color-dot popover
    const badgesBar = el('div', 'ie-badges-bar');
    (sec.badges || []).forEach((b, bIdx) => {
      badgesBar.append(makePillButton(b.text || '标签', b.tone || 'neutral', (btn) => {
        openBadgeEditorPopover(
          btn,
          b,
          (text, tone) => {
            if (!text) sec.badges.splice(bIdx, 1);
            else { b.text = text; b.tone = tone; }
            emitDraft();
            rerender();
          },
          () => {
            sec.badges.splice(bIdx, 1);
            emitDraft();
            rerender();
          },
        );
      }));
    });
    if ((sec.badges || []).length < currentLimits().maxSectionBadges) {
      const addBadgeBtn = el('button', 'ie-btn is-ghost', '+ 标签');
      addBadgeBtn.type = 'button';
      addBadgeBtn.dataset.testid = `ie-sec-add-badge-${sIdx}`;
      addBadgeBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openBadgeEditorPopover(addBadgeBtn, { text: '', tone: 'good' }, (text, tone) => {
          if (!text) return;
          if (!Array.isArray(sec.badges)) sec.badges = [];
          sec.badges.push({ text, tone });
          emitDraft();
          rerender();
        }, null);
      });
      badgesBar.append(addBadgeBtn);
    }
    tools.append(badgesBar);

    // Layout mode toggle
    const layoutBtn = el('button', 'ie-btn', sec.layout === 'markdown' ? '切为条目列表' : '切为 Markdown');
    layoutBtn.type = 'button';
    layoutBtn.dataset.testid = `ie-sec-layout-toggle-${sIdx}`;
    layoutBtn.addEventListener('click', () => {
      sec.layout = sec.layout === 'markdown' ? 'items' : 'markdown';
      if (sec.layout === 'items' && !sec.items.length) {
        sec.items.push({ id: genId('ci'), title: '', status_label: '', tone: 'info', detail: '', owner: '', url: '' });
      }
      emitDraft();
      rerender();
    });
    tools.append(layoutBtn);

    const carryBtn = el('button', `ie-btn${sec.carry_forward !== false ? ' is-active' : ''}`, sec.carry_forward !== false ? '跨周沿用' : '每周留空');
    carryBtn.type = 'button';
    carryBtn.title = sec.carry_forward !== false
      ? '下周预建草稿时自动沿用本板块内容（点此切为每周留空）'
      : '下周预建草稿时不沿用本板块（点此切为跨周沿用）';
    carryBtn.dataset.testid = `ie-sec-carry-${sIdx}`;
    carryBtn.addEventListener('click', () => {
      sec.carry_forward = sec.carry_forward === false;
      emitDraft();
      rerender();
    });
    tools.append(carryBtn);

    const visBtn = el('button', `ie-btn${sec.enabled === false ? '' : ' is-active'}`, sec.enabled === false ? '已隐藏' : '公开显示');
    visBtn.type = 'button';
    visBtn.title = sec.enabled === false ? '当前在公开看板隐藏，点击恢复显示' : '当前在公开看板显示，点击暂隐';
    visBtn.dataset.testid = `ie-sec-vis-${sIdx}`;
    visBtn.addEventListener('click', () => {
      sec.enabled = sec.enabled === false;
      emitDraft();
      rerender();
    });
    tools.append(visBtn);

    tools.append(
      makeIconBtn('↑', '上移模块', () => {
        [sections[sIdx - 1], sections[sIdx]] = [sections[sIdx], sections[sIdx - 1]];
        emitDraft();
        rerender();
      }, { disabled: sIdx === 0 }),
      makeIconBtn('↓', '下移模块', () => {
        [sections[sIdx], sections[sIdx + 1]] = [sections[sIdx + 1], sections[sIdx]];
        emitDraft();
        rerender();
      }, { disabled: sIdx === sections.length - 1 }),
      makeIconBtn('', '删除此模块', () => {
        sections.splice(sIdx, 1);
        emitDraft();
        rerender();
      }, { danger: true, svg: 'trash', testId: `ie-sec-del-${sIdx}` }),
    );

    head.append(headInputs, tools);
    node.append(head);

    const card = el('div', 'card mgmt-full-card');
    if (sec.layout === 'markdown') {
      card.append(buildMarkdownModuleBody(sec, sIdx, repoUrl));
    } else {
      const items = sec.items || (sec.items = []);
      if (!items.length) {
        card.append(el('div', 'empty', '暂无条目，点击下方「+ 添加条目」。'));
      } else {
        items.forEach((it, iIdx) => {
          const row = el('div', `ie-ext-item-row${it.closed ? ' is-closed' : ''}${it.inherited_untouched ? ' is-inherited-untouched' : ''}`);
          row.dataset.testid = `ie-sec-${sIdx}-item-${iIdx}`;
          const itInhPill = makeInheritedPill(it, `ie-sec-${sIdx}-it-inherited-${iIdx}`);
          const clearItUntouched = () => {
            if (it.inherited_untouched) {
              it.inherited_untouched = false;
              itInhPill?.remove();
              row.classList.remove('is-inherited-untouched');
            }
          };

          const titleWrap = el('div', '');
          const tInp = el('input', 'ie-inline-input');
          tInp.type = 'text';
          tInp.maxLength = 160;
          tInp.placeholder = '条目标题…';
          tInp.value = it.title || '';
          tInp.style.fontWeight = '600';
          tInp.dataset.testid = `ie-sec-${sIdx}-it-title-${iIdx}`;
          tInp.addEventListener('input', () => { it.title = tInp.value; clearItUntouched(); emitDraft(); });
          titleWrap.append(tInp);
          if (itInhPill) titleWrap.append(itInhPill);

          const statusBtn = makePillButton(it.status_label || '状态标签', it.tone || 'neutral', (btn) => {
            openBadgeEditorPopover(btn, { text: it.status_label || '', tone: it.tone || 'neutral' }, (text, tone) => {
              it.status_label = text;
              it.tone = tone;
              touchInherited(it);
              emitDraft();
              rerender();
            }, () => {
              it.status_label = '';
              it.tone = 'neutral';
              touchInherited(it);
              emitDraft();
              rerender();
            });
          });

          const dTa = autoGrowTextarea(el('textarea', 'ie-inline-textarea'));
          dTa.rows = 1;
          dTa.maxLength = 1000;
          dTa.placeholder = '详细说明（支持 #PR / #Issue 编号）…';
          dTa.value = it.detail || '';
          dTa.style.fontSize = '13px';
          dTa.dataset.testid = `ie-sec-${sIdx}-it-detail-${iIdx}`;
          dTa.addEventListener('input', () => { it.detail = dTa.value; clearItUntouched(); emitDraft(); });

          const owInp = el('input', 'ie-inline-input');
          owInp.type = 'text';
          owInp.maxLength = 64;
          owInp.placeholder = '负责人';
          owInp.value = it.owner || '';
          owInp.style.fontSize = '12.5px';
          owInp.dataset.testid = `ie-sec-${sIdx}-it-owner-${iIdx}`;
          owInp.addEventListener('input', () => { it.owner = owInp.value; clearItUntouched(); emitDraft(); });

          const acts = el('div', 'ie-action-group');
          const closedBtn = el('button', `ie-btn is-ghost${it.closed ? ' is-active' : ''}`, it.closed ? '已完结' : '完结');
          closedBtn.type = 'button';
          closedBtn.title = it.closed ? '已完结（下周不再自动沿用）· 点此恢复进行中' : '标记为已完结（下周筹备时不再自动沿用）';
          closedBtn.dataset.testid = `ie-sec-${sIdx}-it-closed-${iIdx}`;
          closedBtn.addEventListener('click', () => {
            it.closed = !it.closed;
            touchInherited(it);
            emitDraft();
            rerender();
          });
          const urlBtn = makeIconBtn('', it.url ? `已设链接：${it.url}` : '设置公开链接', (btn) => {
            openUrlPopover(btn, it);
          }, { svg: 'link' });
          if (it.url) urlBtn.style.color = '#2a78d6';
          acts.append(
            closedBtn,
            urlBtn,
            makeIconBtn('↑', '上移条目', () => {
              [items[iIdx - 1], items[iIdx]] = [items[iIdx], items[iIdx - 1]];
              emitDraft();
              rerender();
            }, { disabled: iIdx === 0 }),
            makeIconBtn('↓', '下移条目', () => {
              [items[iIdx], items[iIdx + 1]] = [items[iIdx + 1], items[iIdx]];
              emitDraft();
              rerender();
            }, { disabled: iIdx === items.length - 1 }),
            makeIconBtn('', '删除条目', () => {
              items.splice(iIdx, 1);
              emitDraft();
              rerender();
            }, { danger: true, svg: 'trash' }),
          );

          row.append(titleWrap, statusBtn, dTa, owInp, acts);
          card.append(row);
        });
      }
      const lim = currentLimits();
      const foot = el('div', 'ie-card-foot-bar');
      const addItBtn = el('button', 'ie-btn', '+ 添加条目');
      addItBtn.type = 'button';
      addItBtn.disabled = items.length >= lim.maxSectionItems;
      addItBtn.dataset.testid = `ie-sec-add-item-${sIdx}`;
      addItBtn.addEventListener('click', () => {
        items.push({ id: genId('ci'), title: '', status_label: '', tone: 'info', detail: '', owner: '', url: '' });
        emitDraft();
        rerender();
      });
      foot.append(addItBtn, el('span', 'muted small', `已填 ${items.length} / ${lim.maxSectionItems} 条`));
      card.append(foot);
    }

    node.append(card);
    return node;
  }

  function buildEcosystemSection(repoUrl) {
    if (!st.period.ecosystem_section) st.period.ecosystem_section = cloneEcosystemSection(null);
    const eco = st.period.ecosystem_section;
    const secProxy = {
      id: '__ecosystem__',
      get layout() { return eco.layout; },
      set layout(v) { eco.layout = v; },
      get markdown() { return eco.markdown; },
      set markdown(v) { eco.markdown = v; },
      get inherited_from() { return eco.inherited_from; },
      set inherited_from(v) { eco.inherited_from = v; },
      get inherited_untouched() { return eco.inherited_untouched; },
      set inherited_untouched(v) { eco.inherited_untouched = v; },
    };

    const node = el('section', 'mgmt-section');
    node.id = 'mgmt-sec-ecosystem';
    node.dataset.testid = 'ie-ecosystem-section';

    const head = el('div', 'mgmt-sec-head mgmt-sec-head-split');
    const hLeft = el('div', 'mgmt-sec-head-left');
    hLeft.append(
      el('h2', '', '生态与客户进展'),
      el('span', 'sub', '常驻板块：社区协作、合作方试点、客户交付与反馈动态（留空时前台仅展示板块标题）'),
    );

    const tools = el('div', 'ie-sec-head-tools');
    const badgesBar = el('div', 'ie-badges-bar');
    (eco.badges || []).forEach((b, bIdx) => {
      badgesBar.append(makePillButton(b.text || '标签', b.tone || 'neutral', (btn) => {
        openBadgeEditorPopover(
          btn,
          b,
          (text, tone) => {
            if (!text) eco.badges.splice(bIdx, 1);
            else { b.text = text; b.tone = tone; }
            emitDraft();
            rerender();
          },
          () => {
            eco.badges.splice(bIdx, 1);
            emitDraft();
            rerender();
          },
        );
      }));
    });
    if ((eco.badges || []).length < currentLimits().maxSectionBadges) {
      const addBadgeBtn = el('button', 'ie-btn is-ghost', '+ 标签');
      addBadgeBtn.type = 'button';
      addBadgeBtn.dataset.testid = 'ie-eco-add-badge';
      addBadgeBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openBadgeEditorPopover(addBadgeBtn, { text: '', tone: 'good' }, (text, tone) => {
          if (!text) return;
          eco.badges.push({ text, tone });
          emitDraft();
          rerender();
        }, null);
      });
      badgesBar.append(addBadgeBtn);
    }
    tools.append(badgesBar);

    const layoutBtn = el('button', 'ie-btn', eco.layout === 'markdown' ? '切为条目列表' : '切为 Markdown');
    layoutBtn.type = 'button';
    layoutBtn.dataset.testid = 'ie-eco-layout-toggle';
    layoutBtn.addEventListener('click', () => {
      eco.layout = eco.layout === 'markdown' ? 'items' : 'markdown';
      emitDraft();
      rerender();
    });
    tools.append(layoutBtn);

    head.append(hLeft, tools);
    node.append(head);

    const card = el('div', 'card mgmt-full-card');
    if (eco.layout === 'markdown') {
      card.append(buildMarkdownModuleBody(secProxy, 'eco', repoUrl));
    } else {
      const items = eco.items || (eco.items = []);
      if (!items.length) {
        card.append(el('div', 'empty', '暂未填写生态与客户进展（留空时公开看板仅保留板块标题，不展示空卡片）。'));
      } else {
        items.forEach((it, iIdx) => {
          const row = el('div', `ie-ext-item-row${it.closed ? ' is-closed' : ''}${it.inherited_untouched ? ' is-inherited-untouched' : ''}`);
          row.dataset.testid = `ie-eco-item-${iIdx}`;
          const ecoInhPill = makeInheritedPill(it, `ie-eco-it-inherited-${iIdx}`);
          const clearEcoUntouched = () => {
            if (it.inherited_untouched) {
              it.inherited_untouched = false;
              ecoInhPill?.remove();
              row.classList.remove('is-inherited-untouched');
            }
          };

          const titleWrap = el('div', '');
          const tInp = el('input', 'ie-inline-input');
          tInp.type = 'text';
          tInp.maxLength = 160;
          tInp.placeholder = '客户 / 生态合作事项…';
          tInp.value = it.title || '';
          tInp.style.fontWeight = '600';
          tInp.dataset.testid = `ie-eco-it-title-${iIdx}`;
          tInp.addEventListener('input', () => { it.title = tInp.value; clearEcoUntouched(); emitDraft(); });
          titleWrap.append(tInp);
          if (ecoInhPill) titleWrap.append(ecoInhPill);

          const statusBtn = makePillButton(it.status_label || '状态标签', it.tone || 'neutral', (btn) => {
            openBadgeEditorPopover(btn, { text: it.status_label || '', tone: it.tone || 'neutral' }, (text, tone) => {
              it.status_label = text;
              it.tone = tone;
              touchInherited(it);
              emitDraft();
              rerender();
            }, () => {
              it.status_label = '';
              it.tone = 'neutral';
              touchInherited(it);
              emitDraft();
              rerender();
            });
          });

          const dTa = autoGrowTextarea(el('textarea', 'ie-inline-textarea'));
          dTa.rows = 1;
          dTa.maxLength = 1000;
          dTa.placeholder = '进展详情、试点反馈或下一步计划…';
          dTa.value = it.detail || '';
          dTa.style.fontSize = '13px';
          dTa.dataset.testid = `ie-eco-it-detail-${iIdx}`;
          dTa.addEventListener('input', () => { it.detail = dTa.value; clearEcoUntouched(); emitDraft(); });

          const owInp = el('input', 'ie-inline-input');
          owInp.type = 'text';
          owInp.maxLength = 64;
          owInp.placeholder = '负责人';
          owInp.value = it.owner || '';
          owInp.style.fontSize = '12.5px';
          owInp.dataset.testid = `ie-eco-it-owner-${iIdx}`;
          owInp.addEventListener('input', () => { it.owner = owInp.value; clearEcoUntouched(); emitDraft(); });

          const acts = el('div', 'ie-action-group');
          const closedBtn = el('button', `ie-btn is-ghost${it.closed ? ' is-active' : ''}`, it.closed ? '已完结' : '完结');
          closedBtn.type = 'button';
          closedBtn.title = it.closed ? '已完结（下周不再自动沿用）· 点此恢复进行中' : '标记为已完结（下周筹备时不再自动沿用）';
          closedBtn.dataset.testid = `ie-eco-it-closed-${iIdx}`;
          closedBtn.addEventListener('click', () => {
            it.closed = !it.closed;
            touchInherited(it);
            emitDraft();
            rerender();
          });
          const urlBtn = makeIconBtn('', it.url ? `已设链接：${it.url}` : '设置公开链接', (btn) => {
            openUrlPopover(btn, it);
          }, { svg: 'link' });
          if (it.url) urlBtn.style.color = '#2a78d6';
          acts.append(
            closedBtn,
            urlBtn,
            makeIconBtn('↑', '上移条目', () => {
              [items[iIdx - 1], items[iIdx]] = [items[iIdx], items[iIdx - 1]];
              emitDraft();
              rerender();
            }, { disabled: iIdx === 0 }),
            makeIconBtn('↓', '下移条目', () => {
              [items[iIdx], items[iIdx + 1]] = [items[iIdx + 1], items[iIdx]];
              emitDraft();
              rerender();
            }, { disabled: iIdx === items.length - 1 }),
            makeIconBtn('', '删除条目', () => {
              items.splice(iIdx, 1);
              emitDraft();
              rerender();
            }, { danger: true, svg: 'trash', testId: `ie-eco-it-del-${iIdx}` }),
          );

          row.append(titleWrap, statusBtn, dTa, owInp, acts);
          card.append(row);
        });
      }
      const lim = currentLimits();
      const foot = el('div', 'ie-card-foot-bar');
      const addItBtn = el('button', 'ie-btn', '+ 添加生态/客户条目');
      addItBtn.type = 'button';
      addItBtn.disabled = items.length >= lim.maxSectionItems;
      addItBtn.dataset.testid = 'ie-eco-add-item';
      addItBtn.addEventListener('click', () => {
        items.push({ id: genId('ci'), title: '', status_label: '推进中', tone: 'info', detail: '', owner: '', url: '' });
        emitDraft();
        rerender();
      });
      foot.append(addItBtn, el('span', 'muted small', `已填 ${items.length} / ${lim.maxSectionItems} 条`));
      card.append(foot);
    }

    node.append(card);
    return node;
  }

  function buildAddModuleBar() {
    const sections = st.period.custom_sections;
    const lim = currentLimits();
    const bar = el('section', 'ie-add-module-bar');
    bar.dataset.testid = 'ie-add-section-bar';

    const head = el('div', 'ie-add-module-head');
    head.append(
      el('strong', '', '+ 添加新模块到本页'),
      el('span', '', `已添加 ${sections.length} / ${lim.maxSections} 个 · 新增模块将以自拟标题通栏原生展示，前台不显示后台标签`),
    );
    bar.append(head);

    const row = el('div', 'ie-template-row');
    const templates = [
      {
        key: 'items',
        title: '☰ 通栏条目列表',
        desc: '适合生态合作、专项工作、团队动态等带状态与负责人的通栏条目',
        make: () => ({
          id: genId('sec'),
          title: '',
          subtitle: '',
          enabled: true,
          layout: 'items',
          badges: [],
          items: [{ id: genId('ci'), title: '', status_label: '推进中', tone: 'info', detail: '', owner: '', url: '' }],
          markdown: '',
        }),
      },
      {
        key: 'table',
        title: '⊞ 结构化表格',
        desc: '适合客户试点进展、验收矩阵、环境清单，支持单元格直编',
        make: () => ({
          id: genId('sec'),
          title: '',
          subtitle: '',
          enabled: true,
          layout: 'markdown',
          badges: [],
          items: [],
          markdown: '| 对象 / 项目 | 当前阶段 | 关键进展与下一步 |\n| --- | --- | --- |\n| 示例条目 | 试点中 | 补充具体说明 |',
        }),
      },
      {
        key: 'bullets',
        title: '• 要点列表 / 风险',
        desc: '适合决策事项、关键风险与跨团队协同依赖',
        make: () => ({
          id: genId('sec'),
          title: '',
          subtitle: '',
          enabled: true,
          layout: 'markdown',
          badges: [],
          items: [],
          markdown: '- **关键事项**：说明当前状态与所需支持\n- **风险预案**：明确责任人与截止时间',
        }),
      },
      {
        key: 'markdown',
        title: '✎ 自由 Markdown',
        desc: '支持标题、加粗、引用、表格、公开链接与 #PR 自动跳转',
        make: () => ({
          id: genId('sec'),
          title: '',
          subtitle: '',
          enabled: true,
          layout: 'markdown',
          badges: [],
          items: [],
          markdown: '',
        }),
      },
    ];

    for (const tpl of templates) {
      const btn = el('button', 'ie-template-btn');
      btn.type = 'button';
      btn.disabled = sections.length >= lim.maxSections;
      btn.dataset.testid = `ie-add-tpl-${tpl.key}`;
      btn.append(el('strong', '', tpl.title), el('span', '', tpl.desc));
      btn.addEventListener('click', () => {
        if (sections.length >= lim.maxSections) return;
        const created = tpl.make();
        sections.push(created);
        if (tpl.key === 'table') st.sectionMdMode[created.id] = 'table';
        const targetIdx = sections.length - 1;
        emitDraft();
        rerender();
        setTimeout(() => {
          const inp = document.querySelector(`[data-testid="ie-sec-title-${targetIdx}"]`);
          if (inp) {
            inp.scrollIntoView({ behavior: 'smooth', block: 'center' });
            inp.focus();
          }
        }, 0);
      });
      row.append(btn);
    }

    bar.append(row);
    return bar;
  }

  function renderInto(panel, ctx) {
    const prevWin = st.lastCtx?.window;
    st.lastPanel = panel;
    st.lastCtx = ctx;
    syncInlineEditingFlag();

    // If the inline canvas is already mounted and this call came from background snapshot/poll refresh
    // (not an explicit editor rerender or window change), refresh only safe live sections in-place
    // so the user's active typing focus is never disrupted.
    if (!st.forceFullRender && st.canConfigure && st.editable && st.period && !isPeriodLocked() && prevWin === ctx.window) {
      const existingCanvas = panel.querySelector('[data-testid="mgmt-inline-editor-canvas"]');
      if (existingCanvas) {
        const active = document.activeElement;
        const [prSec, issSec, testSec] = buildPulseModuleElements(ctx);
        for (const [sel, nextEl] of [
          ['#mgmt-sec-prs', prSec],
          ['#mgmt-sec-issues', issSec],
          ['#mgmt-sec-tests', testSec],
        ]) {
          const curEl = existingCanvas.querySelector(sel);
          if (curEl && !(active && curEl.contains(active))) {
            curEl.replaceWith(nextEl);
          }
        }
        return;
      }
    }

    closePopover();

    // Pure read-only mode (member without write perms, admin clicked "预览只读", or viewing a sealed/locked historical period)
    if (!st.canConfigure || !st.editable || !st.period || isPeriodLocked()) {
      const previewData = buildPreviewReportData(ctx.report);
      if (window.GSBManagementView?.render) {
        panel.innerHTML = window.GSBManagementView.render(ctx.snap, ctx.delivery, previewData, {
          window: ctx.window,
          planView: ctx.planView === 'weekly' ? 'weekly' : 'milestone',
          enabledTabs: ctx.enabledTabs,
          independentOrigin: ctx.independentOrigin === true,
          reportLoading: ctx.reportLoading,
          reportError: ctx.reportError,
        });
      }
      return;
    }

    const repoName = ctx.snap?.repo || ctx.report?.repository || '';
    const repoUrl = ctx.snap?.repo_url || (repoName ? `https://github.com/${repoName}` : '');
    const lim = currentLimits();
    const anchors = [
      { id: 'mgmt-sec-legacy', label: '遗留问题' },
      { id: 'mgmt-sec-roadmap-weekly', label: 'Roadmap 与周度推进' },
      { id: 'mgmt-sec-quality', label: '质量加固任务' },
      { id: 'mgmt-sec-ecosystem', label: '生态与客户进展' },
      { id: 'mgmt-sec-prs', label: 'PR 状况与门禁' },
      { id: 'mgmt-sec-issues', label: 'Issue 状况' },
      { id: 'mgmt-sec-tests', label: '定时 CI 与测试' },
    ];
    (st.period.custom_sections || []).forEach((sec, idx) => {
      anchors.push({ id: `mgmt-sec-block-${idx}`, label: sec.title || `新模块 #${idx + 1}` });
    });

    const page = el('div', 'mgmt-page ie-page');
    page.dataset.testid = 'mgmt-inline-editor-canvas';
    const roadmapWeeklySec = buildRoadmapAndWeeklySection();
    const pulseSections = buildPulseModuleElements(ctx);
    page.append(
      buildBriefingSection(ctx, anchors),
      buildTaskListSection({
        key: 'legacy_issues',
        id: 'mgmt-sec-legacy',
        testPrefix: 'legacy',
        title: '遗留问题',
        subtitle: '跨周期持续跟进的历史遗留与待解决阻塞事项（未完成项预建下周草稿时自动沿用）',
        addLabel: '+ 添加遗留问题',
        emptyText: '当前暂无遗留问题。点击右上角「+ 添加遗留问题」记录需跨周期追踪的历史遗留或阻塞项。',
        prefix: 'leg',
        maxItems: lim.maxLegacy,
      }),
      roadmapWeeklySec,
      buildTaskListSection({
        key: 'quality_tasks',
        id: 'mgmt-sec-quality',
        testPrefix: 'quality',
        title: '质量加固任务',
        subtitle: '常驻板块：稳定性、测试覆盖、缺陷收敛、性能与安全加固等质量专项（留空时前台仅展示板块标题）',
        addLabel: '+ 添加质量加固任务',
        emptyText: '尚未填写质量加固任务（留空时公开看板仅保留板块标题，不展示空卡片）。',
        prefix: 'qt',
        maxItems: lim.maxQuality,
      }),
      buildEcosystemSection(repoUrl),
      ...pulseSections,
      buildEmbeddedWidgetsManager(ctx),
    );
    (st.period.custom_sections || []).forEach((sec, idx) => {
      page.append(buildCustomSection(sec, idx, repoUrl));
    });
    page.append(buildAddModuleBar());

    panel.replaceChildren(page);
  }

  // Global dismissal for popovers & Cmd/Ctrl+S shortcut
  document.addEventListener('click', (ev) => {
    if (st.popoverEl && !st.popoverEl.contains(ev.target)) {
      closePopover();
    }
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && st.popoverEl) {
      closePopover();
      return;
    }
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's' && window.__LP_MGMT_INLINE_EDITING__) {
      ev.preventDefault();
      post({ type: 'launchpad:mgmt-editor:request-save' });
    }
  });
  // Intercept period selector in read-only preview mode so parent switches period cleanly
  document.addEventListener('change', (ev) => {
    const sel = ev.target?.closest?.('[data-mgmt-period]');
    if (!sel || !st.initialized) return;
    ev.stopImmediatePropagation();
    post({ type: 'launchpad:mgmt-editor:request-period', periodKey: sel.value });
  }, true);

  window.addEventListener('hashchange', syncInlineEditingFlag);

  window.addEventListener('message', (ev) => {
    if (ev.origin !== PARENT_ORIGIN) return;
    const msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.nonce !== NONCE) return;

    if (msg.type === 'launchpad:mgmt-editor:init' || msg.type === 'launchpad:mgmt-editor:load-bundle') {
      applyBundleMessage(msg);
    } else if (msg.type === 'launchpad:mgmt-editor:set-editable') {
      st.editable = Boolean(msg.editable) && st.canConfigure;
      syncInlineEditingFlag();
      rerender();
    } else if (msg.type === 'launchpad:mgmt-editor:upload-asset-result' && typeof msg.reqId === 'string') {
      const pending = st.pendingAssetUploads.get(msg.reqId);
      if (pending) {
        st.pendingAssetUploads.delete(msg.reqId);
        if (msg.ok && msg.asset) pending.resolve(msg.asset);
        else pending.reject(new Error(msg.error || '图片上传失败'));
      }
    } else if (msg.type === 'launchpad:mgmt-editor:discard') {
      if (st.bundle) {
        applyBundleMessage({
          bundle: st.bundle,
          canConfigure: st.canConfigure,
          editable: st.editable,
          isDraftNewPeriod: st.isDraftNewPeriod,
          draftPeriodKey: st.period?.period_key || '',
          draftPeriodLabel: st.period?.period_label || '',
        });
      }
    }
  });

  window.GSBManagementInlineEditor = {
    isActive: () => st.initialized,
    getActiveReport: () => (st.isDraftNewPeriod ? null : (st.period || null)),
    getArchiveSnapshot: () => (st.isDraftNewPeriod ? null : (st.period?.archive_snapshot || null)),
    renderInto,
    parsePureGfmTable,
    serializeGfmTable,
    collectRepoLabelNames,
  };

  post({ type: 'launchpad:mgmt-editor:ready' });
  window.addEventListener('load', () => {
    post({ type: 'launchpad:mgmt-editor:ready' });
  });
})();
