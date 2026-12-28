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
      ta.style.height = 'auto';
      ta.style.height = `${Math.max(28, ta.scrollHeight)}px`;
    };
    ta.addEventListener('input', resize);
    requestAnimationFrame(resize);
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

  function clonePeriod(rep, fallbackKey = '', fallbackLabel = '') {
    if (!rep) {
      return {
        period_key: fallbackKey,
        period_label: fallbackLabel,
        health_status: 'on_track',
        executive_summary: '',
        highlights: { prs: [], issues: [] },
        weekly_plan: [],
        next_week_plan: [],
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
      executive_summary: String(rep.executive_summary || ''),
      highlights: {
        prs: Array.isArray(rep.highlights?.prs) ? [...rep.highlights.prs] : [],
        issues: Array.isArray(rep.highlights?.issues) ? [...rep.highlights.issues] : [],
      },
      weekly_plan: (Array.isArray(rep.weekly_plan) ? rep.weekly_plan : []).map((it) => ({
        id: it.id || genId('wp'),
        title: String(it.title || ''),
        status: String(it.status || 'in_progress'),
        progress: Math.max(0, Math.min(100, Math.round(Number(it.progress) || 0))),
        note: String(it.note || ''),
        refs: Array.isArray(it.refs) ? [...it.refs] : [],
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
      custom_sections: (Array.isArray(rep.custom_sections) ? rep.custom_sections : []).map((sec) => ({
        id: sec.id || genId('sec'),
        title: String(sec.title || ''),
        subtitle: String(sec.subtitle || ''),
        enabled: sec.enabled !== false,
        layout: sec.layout === 'markdown' ? 'markdown' : 'items',
        badges: Array.isArray(sec.badges) ? sec.badges.map((b) => ({ text: String(b.text || ''), tone: String(b.tone || 'neutral') })) : [],
        items: Array.isArray(sec.items) ? sec.items.map((it) => ({
          id: it.id || genId('ci'),
          title: String(it.title || ''),
          status_label: String(it.status_label || ''),
          tone: String(it.tone || 'neutral'),
          detail: String(it.detail || ''),
          owner: String(it.owner || ''),
          url: it.url ? String(it.url) : '',
        })) : [],
        markdown: String(sec.markdown || ''),
      })),
      next_week_plan_locked: rep.next_week_plan_locked === true,
      next_week_plan_lock_reason: rep.next_week_plan_lock_reason || null,
      revision: Number(rep.revision || 1),
    };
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
    period: null,
    baselineRoadmapJson: '',
    baselinePeriodJson: '',
    lastCtx: null,
    lastPanel: null,
    forceFullRender: false,
    sectionMdMode: {}, // sec.id -> 'table' | 'source' | 'preview'
    openComposer: null, // { itemIdx, kind: 'progress' | 'adjust' | 'close', error?: string }
    popoverEl: null,
  };

  function currentLimits() {
    const raw = st.bundle?.limits || {};
    return {
      maxRoadmap: Number(raw.max_roadmap_items) || 50,
      maxWeekly: Number(raw.max_weekly_plan_items) || 50,
      maxNextWeek: Number(raw.max_next_week_plan_items) || 50,
      maxSections: Number(raw.max_custom_sections) || 20,
      maxSectionItems: Number(raw.max_custom_section_items) || 50,
      maxSectionBadges: Number(raw.max_custom_section_badges) || 8,
      maxMarkdownLen: Number(raw.max_markdown_length) || 64000,
    };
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
    window.__LP_MGMT_INLINE_EDITING__ = Boolean(st.initialized && isMgmtHash && st.canConfigure && st.editable);
  }

  function buildRoadmapPayload() {
    return {
      expected_revision: st.roadmapRevision || 1,
      defaults: { show_roadmap: Boolean(st.showRoadmap) },
      roadmap: st.roadmap.map((m) => ({
        ...(m.id ? { id: m.id } : {}),
        title: String(m.title || '').trim(),
        target_date: String(m.target_date || '').trim(),
        status: m.status || 'on_track',
        progress: Math.max(0, Math.min(100, Math.round(Number(m.progress) || 0))),
        summary: String(m.summary || '').trim(),
      })),
    };
  }

  function buildPeriodPayload() {
    const p = st.period;
    if (!p) return null;
    return {
      expected_revision: st.isDraftNewPeriod ? 0 : (p.revision || 1),
      period_label: String(p.period_label || '').trim(),
      health_status: p.health_status || 'on_track',
      executive_summary: String(p.executive_summary || '').trim(),
      highlights: {
        prs: Array.isArray(p.highlights?.prs) ? p.highlights.prs : [],
        issues: Array.isArray(p.highlights?.issues) ? p.highlights.issues : [],
      },
      weekly_plan: (p.weekly_plan || []).map((it) => ({
        ...(it.id ? { id: it.id } : {}),
        title: String(it.title || '').trim(),
        status: it.status || 'in_progress',
        progress: Math.max(0, Math.min(100, Math.round(Number(it.progress) || 0))),
        note: String(it.note || '').trim(),
        refs: Array.isArray(it.refs) ? it.refs : [],
        ...(it.locked_plan ? {
          locked_plan: true,
          origin_period_key: it.origin_period_key || null,
          origin_item_id: it.origin_item_id || null,
          original_title: it.original_title || String(it.title || '').trim(),
          original_target: it.original_target || '',
          original_owner: it.original_owner || '',
        } : {}),
        ...(Array.isArray(it.progress_updates) && it.progress_updates.length ? { progress_updates: it.progress_updates } : {}),
        ...(Array.isArray(it.change_log) && it.change_log.length ? { change_log: it.change_log } : {}),
      })),
      next_week_plan: (p.next_week_plan || []).map((it) => ({
        ...(it.id ? { id: it.id } : {}),
        title: String(it.title || '').trim(),
        target: String(it.target || '').trim(),
        owner: String(it.owner || '').trim(),
      })),
      custom_sections: (p.custom_sections || []).map((sec) => ({
        ...(sec.id ? { id: sec.id } : {}),
        title: String(sec.title || '').trim(),
        subtitle: String(sec.subtitle || '').trim(),
        enabled: sec.enabled !== false,
        layout: sec.layout === 'markdown' ? 'markdown' : 'items',
        badges: (sec.badges || []).filter((b) => String(b.text || '').trim()).map((b) => ({
          text: String(b.text).trim(),
          tone: b.tone || 'neutral',
        })),
        items: (sec.items || []).map((it) => ({
          ...(it.id ? { id: it.id } : {}),
          title: String(it.title || '').trim(),
          status_label: String(it.status_label || '').trim(),
          tone: it.tone || 'neutral',
          detail: String(it.detail || '').trim(),
          owner: String(it.owner || '').trim(),
          url: String(it.url || '').trim() || null,
        })),
        markdown: String(sec.markdown || '').trim(),
      })),
    };
  }

  function validateDraft() {
    for (let i = 0; i < st.roadmap.length; i++) {
      if (!String(st.roadmap[i].title || '').trim()) return `Roadmap 第 ${i + 1} 项里程碑标题不能为空。`;
    }
    if (!st.period) return null;
    if (!String(st.period.period_key || '').trim()) return '请填写汇报周期标识（例如 2026-W53）。';
    for (let i = 0; i < st.period.weekly_plan.length; i++) {
      if (!String(st.period.weekly_plan[i].title || '').trim()) return `本周计划第 ${i + 1} 项标题不能为空。`;
    }
    for (let i = 0; i < st.period.next_week_plan.length; i++) {
      if (!String(st.period.next_week_plan[i].title || '').trim()) return `下周计划第 ${i + 1} 项标题不能为空。`;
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
    const rmJson = JSON.stringify({ defaults: rmPayload.defaults, roadmap: rmPayload.roadmap });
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
    st.isDraftNewPeriod = Boolean(msg.isDraftNewPeriod || !bundle.report);
    st.period = clonePeriod(
      msg.isDraftNewPeriod ? null : bundle.report,
      msg.draftPeriodKey || bundle.selected_period_key || '',
      msg.draftPeriodLabel || '',
    );
    st.openComposer = null;
    st.sectionMdMode = {};
    const rmPayload = buildRoadmapPayload();
    const prPayload = buildPeriodPayload();
    st.baselineRoadmapJson = JSON.stringify({ defaults: rmPayload.defaults, roadmap: rmPayload.roadmap });
    st.baselinePeriodJson = prPayload ? JSON.stringify({ ...prPayload, period_key: st.period?.period_key || '' }) : '';
    syncInlineEditingFlag();
    closePopover();
    emitDraft();
    rerender();
  }

  function buildPreviewReportData(liveReport) {
    const extSummaries = Array.isArray(liveReport?.extension_summaries) ? liveReport.extension_summaries : [];
    const periods = Array.isArray(st.bundle?.periods) ? st.bundle.periods.slice() : [];
    if (st.period?.period_key && !periods.some((p) => p.period_key === st.period.period_key)) {
      periods.unshift({
        period_key: st.period.period_key,
        period_label: st.period.period_label || '',
        health_status: st.period.health_status || 'on_track',
        revision: 0,
        updated_at: new Date().toISOString(),
      });
    }
    return {
      schema: 'launchpad.board-report/v1',
      repository: liveReport?.repository || st.lastCtx?.snap?.repo || '',
      generated_at: new Date().toISOString(),
      roadmap: st.roadmap,
      defaults: { show_roadmap: st.showRoadmap },
      periods,
      selected_period_key: st.period?.period_key || null,
      report: st.period ? {
        ...st.period,
        custom_sections: (st.period.custom_sections || []).filter((s) => s.enabled !== false && String(s.title || '').trim()),
      } : null,
      extension_summaries: extSummaries,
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

  function buildBriefingSection(ctx, anchors) {
    const p = st.period;
    const hOpt = HEALTH_OPTIONS.find((o) => o.key === p.health_status) || HEALTH_OPTIONS[0];
    const hCls = p.health_status === 'at_risk' ? 'is-at-risk' : p.health_status === 'attention' ? 'is-attention' : 'is-on-track';

    const sec = el('section', `card mgmt-briefing ${hCls}`);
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

    meta.append(makePillButton(hOpt.label, hOpt.tone, (btn) => {
      openOptionsPopover(btn, HEALTH_OPTIONS, p.health_status, (nextKey) => {
        p.health_status = nextKey;
        emitDraft();
        rerender();
      });
    }, 'ie-health-pill'));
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

    const sumWrap = el('div', 'ie-summary-wrap');
    sumWrap.append(el('span', 'ie-summary-label', '本期总评：'));
    const ta = autoGrowTextarea(el('textarea', 'ie-inline-textarea ie-summary-ta'));
    ta.rows = 1;
    ta.maxLength = 2000;
    ta.placeholder = '直接输入 1–2 句本期核心进展、关键风险与下阶段焦点…';
    ta.value = p.executive_summary || '';
    ta.setAttribute('aria-label', '本期总评');
    ta.dataset.testid = 'ie-exec-summary';
    ta.addEventListener('input', () => {
      p.executive_summary = ta.value;
      emitDraft();
    });
    sumWrap.append(ta);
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

  function buildPulseSection(ctx) {
    const previewReportData = buildPreviewReportData(ctx.report);
    const html = window.GSBManagementView?.renderPulseCards
      ? window.GSBManagementView.renderPulseCards(ctx.snap, ctx.delivery, previewReportData, {
          window: ctx.window,
          enabledTabs: ctx.enabledTabs,
        })
      : '';
    const wrapper = document.createElement('div');
    wrapper.innerHTML = html;
    const pulseSec = wrapper.firstElementChild || el('section', 'mgmt-section');
    const secHead = pulseSec.querySelector('.mgmt-sec-head');
    if (secHead) {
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
      secHead.style.justifyContent = 'space-between';
      secHead.append(pinBtn);
    }
    return pulseSec;
  }

  function buildRoadmapSection() {
    const sec = el('section', 'mgmt-section');
    sec.id = 'mgmt-sec-roadmap';
    sec.dataset.testid = 'ie-roadmap-section';

    const head = el('div', 'mgmt-sec-head mgmt-sec-head-split');
    const hLeft = el('div', 'mgmt-sec-head-left');
    hLeft.append(el('h2', '', 'Roadmap 里程碑'), el('span', 'sub', '项目级跨周延续，所有周期共享'));

    const tools = el('div', 'ie-sec-head-tools');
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
    toggleLbl.append(chk, document.createTextNode('公开展示'));
    const addBtn = el('button', 'ie-btn', '+ 添加里程碑');
    addBtn.type = 'button';
    addBtn.disabled = st.roadmap.length >= currentLimits().maxRoadmap;
    addBtn.dataset.testid = 'ie-add-roadmap';
    addBtn.addEventListener('click', () => {
      st.roadmap.push({
        id: genId('rm'),
        title: '',
        target_date: '',
        status: 'on_track',
        progress: 0,
        summary: '',
      });
      st.showRoadmap = true;
      emitDraft();
      rerender();
      setTimeout(() => {
        const inputs = sec.parentElement?.querySelectorAll('[data-testid^="ie-rm-title-"]');
        inputs?.[inputs.length - 1]?.focus();
      }, 0);
    });
    tools.append(toggleLbl, addBtn);
    head.append(hLeft, tools);
    sec.append(head);

    if (!st.showRoadmap) {
      const banner = el('div', 'ie-hidden-banner');
      banner.append(el('span', '', `Roadmap 当前已对公开看板隐藏（保留 ${st.roadmap.length} 条里程碑数据），勾选右上角「公开展示」可立即恢复显示。`));
      sec.append(banner);
      return sec;
    }

    const card = el('div', 'card mgmt-table-card');
    if (!st.roadmap.length) {
      const empty = el('div', 'empty', '尚未添加项目里程碑，点击右上角「+ 添加里程碑」直接在表格中填写。');
      card.append(empty);
      sec.append(card);
      return sec;
    }

    const wrap = el('div', 'table-wrap');
    const tbl = el('table', 'mgmt-roadmap-table ie-roadmap-table');
    const thead = document.createElement('thead');
    thead.innerHTML = '<tr><th>里程碑 / 阶段目标</th><th>目标时间</th><th>状态</th><th>当前进度</th><th>关键进展与说明</th><th></th></tr>';
    const tbody = document.createElement('tbody');

    st.roadmap.forEach((m, idx) => {
      const tr = document.createElement('tr');
      tr.dataset.rmIndex = String(idx);

      const tdTitle = el('td', 'mgmt-rm-title');
      const tInp = el('input', 'ie-inline-input');
      tInp.type = 'text';
      tInp.maxLength = 160;
      tInp.placeholder = '例如：M1 · 统一调度引擎上线';
      tInp.value = m.title || '';
      tInp.dataset.testid = `ie-rm-title-${idx}`;
      tInp.addEventListener('input', () => { m.title = tInp.value; emitDraft(); });
      tdTitle.append(tInp);

      const tdDate = el('td', 'mgmt-rm-date');
      const dInp = el('input', 'ie-inline-input num');
      dInp.type = 'text';
      dInp.maxLength = 40;
      dInp.placeholder = '如 2027-01 上旬';
      dInp.value = m.target_date || '';
      dInp.dataset.testid = `ie-rm-date-${idx}`;
      dInp.addEventListener('input', () => { m.target_date = dInp.value; emitDraft(); });
      tdDate.append(dInp);

      const tdStatus = el('td', 'mgmt-rm-status');
      const sOpt = ROADMAP_STATUS_OPTIONS.find((o) => o.key === m.status) || ROADMAP_STATUS_OPTIONS[1];
      tdStatus.append(makePillButton(sOpt.label, sOpt.tone, (btn) => {
        openOptionsPopover(btn, ROADMAP_STATUS_OPTIONS, m.status, (nextKey) => {
          m.status = nextKey;
          if (nextKey === 'done' && Number(m.progress) < 100) m.progress = 100;
          emitDraft();
          rerender();
        });
      }, `ie-rm-status-${idx}`));

      const tdProg = el('td', 'mgmt-rm-prog');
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
      tdProg.append(progWrap);

      const tdSum = el('td', 'mgmt-rm-summary');
      const sTa = autoGrowTextarea(el('textarea', 'ie-inline-textarea'));
      sTa.rows = 1;
      sTa.maxLength = 1000;
      sTa.placeholder = '关键进展、风险或验证说明…';
      sTa.value = m.summary || '';
      sTa.dataset.testid = `ie-rm-summary-${idx}`;
      sTa.addEventListener('input', () => { m.summary = sTa.value; emitDraft(); });
      tdSum.append(sTa);

      const tdAct = el('td', 'ie-rm-actions');
      tdAct.append(
        makeIconBtn('↑', '上移里程碑', () => {
          [st.roadmap[idx - 1], st.roadmap[idx]] = [st.roadmap[idx], st.roadmap[idx - 1]];
          emitDraft();
          rerender();
        }, { disabled: idx === 0 }),
        makeIconBtn('↓', '下移里程碑', () => {
          [st.roadmap[idx], st.roadmap[idx + 1]] = [st.roadmap[idx + 1], st.roadmap[idx]];
          emitDraft();
          rerender();
        }, { disabled: idx === st.roadmap.length - 1 }),
        makeIconBtn('', '删除里程碑', () => {
          st.roadmap.splice(idx, 1);
          emitDraft();
          rerender();
        }, { danger: true, svg: 'trash' }),
      );

      tr.append(tdTitle, tdDate, tdStatus, tdProg, tdSum, tdAct);
      tbody.append(tr);
    });

    tbl.append(thead, tbody);
    wrap.append(tbl);
    card.append(wrap);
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

  function buildPlansSection() {
    const p = st.period;
    const weekly = p.weekly_plan;
    const nextWeek = p.next_week_plan;
    const nextLocked = p.next_week_plan_locked === true;

    const sec = el('section', 'mgmt-section');
    sec.id = 'mgmt-sec-plans';
    sec.dataset.testid = 'ie-plans-section';
    const head = el('div', 'mgmt-sec-head');
    head.append(el('h2', '', '本周计划进展 & 下周计划'));
    sec.append(head);

    const grid = el('div', 'mgmt-plans-grid');

    // -------- Left Card: Weekly Plan (commitment-aware)
    const leftCard = el('article', 'card mgmt-plan-card ie-weekly-card');
    leftCard.dataset.testid = 'ie-weekly-card';
    const leftHead = el('div', 'mgmt-card-head');
    leftHead.append(el('h3', '', `本周计划与完成情况（${weekly.length}）`));
    const leftHeadTools = el('div', 'ie-sec-head-tools');
    const addWpBtn = el('button', 'ie-btn', '+ 添加本周事项');
    addWpBtn.type = 'button';
    addWpBtn.disabled = weekly.length >= currentLimits().maxWeekly;
    addWpBtn.dataset.testid = 'ie-add-weekly';
    addWpBtn.addEventListener('click', () => {
      weekly.push({
        id: genId('wp'),
        title: '',
        status: 'in_progress',
        progress: 0,
        note: '',
        refs: [],
        locked_plan: false,
        progress_updates: [],
        change_log: [],
      });
      emitDraft();
      rerender();
      setTimeout(() => {
        const inputs = leftCard.querySelectorAll('[data-testid^="ie-wp-title-"]');
        inputs[inputs.length - 1]?.focus();
      }, 0);
    });
    leftHeadTools.append(addWpBtn);
    leftHead.append(leftHeadTools);
    leftCard.append(leftHead);

    if (!weekly.length) {
      leftCard.append(el('div', 'empty', '尚未填写本周计划。点击上方「+ 添加本周事项」或使用顶栏「↻ 从上周结转」。'));
    } else {
      weekly.forEach((item, idx) => {
        const isLocked = item.locked_plan === true;
        const row = el('div', `ie-weekly-row${isLocked ? ' is-locked' : ''}${item.status === 'closed' ? ' is-closed' : ''}`);
        row.dataset.testid = `ie-weekly-item-${idx}`;
        if (isLocked) row.dataset.lockedPlan = 'true';

        const top = el('div', 'ie-weekly-row-top');
        const meta = WEEKLY_ALL_META[item.status] || WEEKLY_ALL_META.in_progress;
        top.append(makePillButton(meta.label, meta.tone, (btn) => {
          openOptionsPopover(btn, WEEKLY_STATUS_OPTIONS, item.status, (nextKey) => {
            item.status = nextKey;
            if (nextKey === 'done' && Number(item.progress) < 100) item.progress = 100;
            emitDraft();
            rerender();
          });
        }, `ie-wp-status-${idx}`));

        const titleSlot = el('div', 'ie-weekly-title-slot');
        if (isLocked) {
          const titleSpan = el('strong', 'ie-locked-title', item.title);
          titleSpan.dataset.testid = `ie-wp-locked-title-${idx}`;
          const badge = el('span', 'ie-lock-badge');
          badge.append(iconSpan('lock'), document.createTextNode(item.origin_period_key ? `承接自 ${item.origin_period_key}` : '承诺计划'));
          badge.title = '结转自上期下周计划，原定计划不可静默改写或删除；可增加进展或记录调整/关闭原因。';
          titleSlot.append(titleSpan, badge);
        } else {
          const tInp = el('input', 'ie-inline-input');
          tInp.type = 'text';
          tInp.maxLength = 160;
          tInp.placeholder = '输入本周事项标题…';
          tInp.value = item.title || '';
          tInp.style.fontWeight = '600';
          tInp.dataset.testid = `ie-wp-title-${idx}`;
          tInp.addEventListener('input', () => { item.title = tInp.value; emitDraft(); });
          titleSlot.append(tInp);
        }
        top.append(titleSlot);

        const progWrap = el('div', 'ie-prog-editor');
        const slider = el('input', 'ie-prog-slider');
        slider.type = 'range';
        slider.min = '0';
        slider.max = '100';
        slider.step = '5';
        slider.value = String(item.progress ?? 0);
        slider.dataset.testid = `ie-wp-prog-${idx}`;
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
        noteTa.placeholder = '进展摘要或当前阻塞说明（支持 #PR / #Issue 编号）…';
        noteTa.value = item.note || '';
        noteTa.style.fontSize = '13px';
        noteTa.dataset.testid = `ie-wp-note-${idx}`;
        noteTa.addEventListener('input', () => { item.note = noteTa.value; emitDraft(); });
        row.append(noteTa);

        // Append-only progress updates timeline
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

        // Append-only adjustment/closure change log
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

        // Row bottom action bar
        const rowFoot = el('div', 'ie-weekly-row-actions');
        const leftActs = el('div', 'ie-action-group');

        const progBtn = el('button', 'ie-btn is-ghost', '+ 增加进展');
        progBtn.type = 'button';
        progBtn.dataset.testid = `ie-weekly-add-progress-${idx}`;
        progBtn.addEventListener('click', () => {
          st.openComposer = st.openComposer?.itemIdx === idx && st.openComposer?.kind === 'progress'
            ? null
            : { itemIdx: idx, kind: 'progress' };
          rerender();
        });
        leftActs.append(progBtn);

        const adjBtn = el('button', 'ie-btn is-ghost', '记录调整 / 顺延');
        adjBtn.type = 'button';
        adjBtn.dataset.testid = `ie-weekly-adjust-${idx}`;
        adjBtn.addEventListener('click', () => {
          st.openComposer = st.openComposer?.itemIdx === idx && st.openComposer?.kind === 'adjust'
            ? null
            : { itemIdx: idx, kind: 'adjust' };
          rerender();
        });
        leftActs.append(adjBtn);

        const closeBtn = el('button', 'ie-btn is-ghost', '关闭事项');
        closeBtn.type = 'button';
        closeBtn.dataset.testid = `ie-weekly-close-${idx}`;
        closeBtn.addEventListener('click', () => {
          st.openComposer = st.openComposer?.itemIdx === idx && st.openComposer?.kind === 'close'
            ? null
            : { itemIdx: idx, kind: 'close' };
          rerender();
        });
        leftActs.append(closeBtn);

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
            [weekly[idx - 1], weekly[idx]] = [weekly[idx], weekly[idx - 1]];
            emitDraft();
            rerender();
          }, { disabled: idx === 0 }),
          makeIconBtn('↓', '下移事项', () => {
            [weekly[idx], weekly[idx + 1]] = [weekly[idx + 1], weekly[idx]];
            emitDraft();
            rerender();
          }, { disabled: idx === weekly.length - 1 }),
        );
        if (!isLocked) {
          rightActs.append(makeIconBtn('', '删除临时新增事项', () => {
            weekly.splice(idx, 1);
            emitDraft();
            rerender();
          }, { danger: true, svg: 'trash', testId: `ie-weekly-del-${idx}` }));
        }

        rowFoot.append(leftActs, rightActs);
        row.append(rowFoot);

        if (st.openComposer && st.openComposer.itemIdx === idx) {
          row.append(buildGovComposer(item, idx, st.openComposer.kind));
        }

        leftCard.append(row);
      });
    }

    // -------- Right Card: Next Week Plan (frozen when elapsed or superseded)
    const rightCard = el('article', 'card mgmt-plan-card ie-next-card');
    rightCard.dataset.testid = 'ie-next-week-card';
    const rightHead = el('div', 'mgmt-card-head');
    rightHead.append(el('h3', '', `下周计划（${nextWeek.length}）`));
    const rightTools = el('div', 'ie-sec-head-tools');

    if (nextLocked) {
      const lockBadge = el('span', 'ie-lock-badge is-frozen');
      lockBadge.append(iconSpan('lock'), document.createTextNode('计划已定稿锁定'));
      lockBadge.dataset.testid = 'ie-next-week-locked-badge';
      rightTools.append(lockBadge);
    } else {
      const addNwBtn = el('button', 'ie-btn', '+ 添加下周重点');
      addNwBtn.type = 'button';
      addNwBtn.disabled = nextWeek.length >= currentLimits().maxNextWeek;
      addNwBtn.dataset.testid = 'ie-add-next-week';
      addNwBtn.addEventListener('click', () => {
        nextWeek.push({ id: genId('nw'), title: '', target: '', owner: '' });
        emitDraft();
        rerender();
        setTimeout(() => {
          const inputs = rightCard.querySelectorAll('[data-testid^="ie-nw-title-"]');
          inputs[inputs.length - 1]?.focus();
        }, 0);
      });
      rightTools.append(addNwBtn);
    }
    rightHead.append(rightTools);
    rightCard.append(rightHead);

    if (nextLocked) {
      const lockMsg = p.next_week_plan_lock_reason === 'superseded_by_newer_period'
        ? '已存在更新的汇报周期，本期的下周计划已定稿锁定不可静默修改；如需增加进展、调整或关闭，请前往对应下期的「本周计划」中留痕处理。'
        : '该周期时间已过，本期的下周计划已定稿锁定不可静默修改；可通过顶栏「↻ 从上周结转」将其承接为新周期的本周计划后增加进展或记录调整/关闭。';
      const notice = el('div', 'ie-lock-notice', lockMsg);
      notice.dataset.testid = 'ie-next-week-lock-notice';
      rightCard.append(notice);

      if (!nextWeek.length) {
        rightCard.append(el('div', 'empty', '本期未记录下周计划。'));
      } else {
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
        rightCard.append(ol);
      }
    } else if (!nextWeek.length) {
      rightCard.append(el('div', 'empty', '尚未填写下周计划。点击右上角「+ 添加下周重点」，下周将自动结转为本周承诺进展。'));
    } else {
      nextWeek.forEach((item, idx) => {
        const row = el('div', 'ie-next-row');
        row.dataset.testid = `ie-next-item-${idx}`;
        row.append(el('span', 'mgmt-next-idx num', String(idx + 1)));

        const fields = el('div', 'ie-next-fields');
        const tInp = el('input', 'ie-inline-input');
        tInp.type = 'text';
        tInp.maxLength = 160;
        tInp.placeholder = '下周重点事项标题…';
        tInp.value = item.title || '';
        tInp.style.fontWeight = '600';
        tInp.dataset.testid = `ie-nw-title-${idx}`;
        tInp.addEventListener('input', () => { item.title = tInp.value; emitDraft(); });

        const sub = el('div', 'ie-next-subrow');
        const tgInp = el('input', 'ie-inline-input');
        tgInp.type = 'text';
        tgInp.maxLength = 1000;
        tgInp.placeholder = '预期目标 / 验收标准';
        tgInp.value = item.target || '';
        tgInp.style.fontSize = '12.5px';
        tgInp.dataset.testid = `ie-nw-target-${idx}`;
        tgInp.addEventListener('input', () => { item.target = tgInp.value; emitDraft(); });

        const owInp = el('input', 'ie-inline-input');
        owInp.type = 'text';
        owInp.maxLength = 64;
        owInp.placeholder = '负责人';
        owInp.value = item.owner || '';
        owInp.style.fontSize = '12.5px';
        owInp.dataset.testid = `ie-nw-owner-${idx}`;
        owInp.addEventListener('input', () => { item.owner = owInp.value; emitDraft(); });

        sub.append(tgInp, owInp);
        fields.append(tInp, sub);
        row.append(fields);

        const acts = el('div', 'ie-action-group');
        acts.append(
          makeIconBtn('↑', '上移', () => {
            [nextWeek[idx - 1], nextWeek[idx]] = [nextWeek[idx], nextWeek[idx - 1]];
            emitDraft();
            rerender();
          }, { disabled: idx === 0 }),
          makeIconBtn('↓', '下移', () => {
            [nextWeek[idx], nextWeek[idx + 1]] = [nextWeek[idx + 1], nextWeek[idx]];
            emitDraft();
            rerender();
          }, { disabled: idx === nextWeek.length - 1 }),
          makeIconBtn('', '删除下周事项', () => {
            nextWeek.splice(idx, 1);
            emitDraft();
            rerender();
          }, { danger: true, svg: 'trash' }),
        );
        row.append(acts);
        rightCard.append(row);
      });
    }

    grid.append(leftCard, rightCard);
    sec.append(grid);
    return sec;
  }

  function buildMarkdownModuleBody(sec, sIdx, repoUrl) {
    const body = document.createElement('div');
    const parsedTable = parsePureGfmTable(sec.markdown);
    const currentMode = st.sectionMdMode[sec.id] || (parsedTable ? 'table' : 'source');

    const toolbar = el('div', 'ie-md-toolbar');
    const leftGroup = el('div', 'ie-action-group');
    const rightGroup = el('div', 'ie-action-group');

    if (currentMode === 'table' && parsedTable) {
      leftGroup.append(el('span', 'muted small', '直接点击表格单元格编辑'));
      const toSrcBtn = el('button', 'ie-btn', '</> Markdown 源码');
      toSrcBtn.type = 'button';
      toSrcBtn.dataset.testid = `ie-sec-md-source-toggle-${sIdx}`;
      toSrcBtn.addEventListener('click', () => {
        st.sectionMdMode[sec.id] = 'source';
        rerender();
      });
      rightGroup.append(toSrcBtn);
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
      emitDraft();
    });

    const insertSnippet = (snippet) => {
      const cur = sec.markdown || '';
      sec.markdown = cur ? `${cur.trimEnd()}\n\n${snippet}` : snippet;
      emitDraft();
      rerender();
    };

    if (!isPreview) {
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
          const row = el('div', 'ie-ext-item-row');
          row.dataset.testid = `ie-sec-${sIdx}-item-${iIdx}`;

          const tInp = el('input', 'ie-inline-input');
          tInp.type = 'text';
          tInp.maxLength = 160;
          tInp.placeholder = '条目标题…';
          tInp.value = it.title || '';
          tInp.style.fontWeight = '600';
          tInp.dataset.testid = `ie-sec-${sIdx}-it-title-${iIdx}`;
          tInp.addEventListener('input', () => { it.title = tInp.value; emitDraft(); });

          const statusBtn = makePillButton(it.status_label || '状态标签', it.tone || 'neutral', (btn) => {
            openBadgeEditorPopover(btn, { text: it.status_label || '', tone: it.tone || 'neutral' }, (text, tone) => {
              it.status_label = text;
              it.tone = tone;
              emitDraft();
              rerender();
            }, () => {
              it.status_label = '';
              it.tone = 'neutral';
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
          dTa.addEventListener('input', () => { it.detail = dTa.value; emitDraft(); });

          const owInp = el('input', 'ie-inline-input');
          owInp.type = 'text';
          owInp.maxLength = 64;
          owInp.placeholder = '负责人';
          owInp.value = it.owner || '';
          owInp.style.fontSize = '12.5px';
          owInp.dataset.testid = `ie-sec-${sIdx}-it-owner-${iIdx}`;
          owInp.addEventListener('input', () => { it.owner = owInp.value; emitDraft(); });

          const acts = el('div', 'ie-action-group');
          const urlBtn = makeIconBtn('', it.url ? `已设链接：${it.url}` : '设置公开链接', (btn) => {
            openUrlPopover(btn, it);
          }, { svg: 'link' });
          if (it.url) urlBtn.style.color = '#2a78d6';
          acts.append(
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

          row.append(tInp, statusBtn, dTa, owInp, acts);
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
    // (not an explicit editor rerender or window change), refresh only the live Pulse stats in-place
    // so the user's active typing focus is never disrupted.
    if (!st.forceFullRender && st.canConfigure && st.editable && st.period && prevWin === ctx.window) {
      const existingCanvas = panel.querySelector('[data-testid="mgmt-inline-editor-canvas"]');
      const existingPulse = existingCanvas?.querySelector('#mgmt-sec-pulse');
      if (existingCanvas && existingPulse) {
        existingPulse.replaceWith(buildPulseSection(ctx));
        return;
      }
    }

    closePopover();

    // Pure read-only preview mode (either member without write perms, or admin clicked "👁 预览只读")
    if (!st.canConfigure || !st.editable || !st.period) {
      const previewData = buildPreviewReportData(ctx.report);
      if (window.GSBManagementView?.render) {
        panel.innerHTML = window.GSBManagementView.render(ctx.snap, ctx.delivery, previewData, {
          window: ctx.window,
          enabledTabs: ctx.enabledTabs,
          reportLoading: ctx.reportLoading,
          reportError: ctx.reportError,
        });
      }
      return;
    }

    const repoName = ctx.snap?.repo || ctx.report?.repository || '';
    const repoUrl = ctx.snap?.repo_url || (repoName ? `https://github.com/${repoName}` : '');
    const anchors = [
      { id: 'mgmt-sec-pulse', label: '研发与测试态势' },
      { id: 'mgmt-sec-roadmap', label: 'Roadmap' },
      { id: 'mgmt-sec-plans', label: '本周 / 下周计划' },
    ];
    (st.period.custom_sections || []).forEach((sec, idx) => {
      anchors.push({ id: `mgmt-sec-block-${idx}`, label: sec.title || `新模块 #${idx + 1}` });
    });

    const page = el('div', 'mgmt-page ie-page');
    page.dataset.testid = 'mgmt-inline-editor-canvas';
    page.append(
      buildBriefingSection(ctx, anchors),
      buildPulseSection(ctx),
      buildRoadmapSection(),
      buildPlansSection(),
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
    renderInto,
    parsePureGfmTable,
    serializeGfmTable,
  };

  post({ type: 'launchpad:mgmt-editor:ready' });
  window.addEventListener('load', () => {
    post({ type: 'launchpad:mgmt-editor:ready' });
  });
})();
