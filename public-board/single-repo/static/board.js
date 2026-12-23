/* Issue / PR 页的看板视图与详情抽屉：GitHub Projects 风格的本地项目板 + 浏览器直连 GitHub Issue 编辑。
 * 数据 = 快照里的 Issue/PR + 本地字段（状态/优先级/迭代/备注）+ 本浏览器已同步覆盖层；
 * 本地字段仅保存在当前浏览器；若用户在抽屉中填写个人 Fine-grained PAT（仅存本浏览器 localStorage，不上传控制面），
 * 浏览器将直接调用 https://api.github.com 回写 Issue 字段。 */
(() => {
  'use strict';
  const H = window.GSB;
  const { esc, ago, days, date, n, badge, labelChips, link, codeify, conclusionBadge, tip, empty } = H;
  const $ = (sel, root = document) => root.querySelector(sel);
  const MARKER = 'github-status-board';
  const LS_KEY = 'gsb.board.prefs';
  const DRAWER_WIDTH_KEY = 'gsb.drawer.width';
  const DRAWER_DEFAULT_WIDTH = 720;
  const DRAWER_MIN_WIDTH = 420;
  const DRAWER_MAX_WIDTH = 1280;
  const GH_TOKEN_KEY = 'gsb.github.pat.v1';
  const GH_API_PREFIX = 'https://api.github.com/';
  const GH_HEADING = '### Target Completion Date (完成时间)';
  const NONE = '__none__';
  const GROUPS = { status: '状态', priority: '优先级', iteration: '迭代', assignee: '负责人', label: '标签', milestone: '里程碑', author: '作者' };
  const SCOPES = { issue: { tab: 'issues', name: 'Issue' }, pr: { tab: 'prs', name: 'PR' } };
  const DRAGGABLE = new Set(['status', 'priority', 'iteration']);
  const PRIORITY_TONE = { P0: 'bad', P1: 'serious', P2: 'warn', P3: '' };
  const REVIEW = { APPROVED: ['已批准', 'good'], CHANGES_REQUESTED: ['需修改', 'bad'], REVIEW_REQUIRED: ['待评审', 'warn'], NONE: ['无评审', ''] };
  const COLOR_VAR = (c) => (c && /^s[1-8]$/.test(c) ? `var(--${c})` : c === 'critical' ? 'var(--critical)' : c === 'serious' ? 'var(--serious)' : c === 'warning' ? 'var(--warning)' : 'var(--muted)');

  // ------------------------------------------------------------ direct GitHub Issue helpers
  let memoryGhToken = '';
  const readStoredGhToken = () => {
    try { return (localStorage.getItem(GH_TOKEN_KEY) || '').trim(); } catch (e) { return ''; }
  };
  const getGhToken = () => memoryGhToken || readStoredGhToken();
  const getGhTokenMode = () => (memoryGhToken ? 'memory' : (readStoredGhToken() ? 'local' : 'none'));
  const setGhToken = (v, { mode = 'local' } = {}) => {
    const s = (v || '').trim();
    if (!s) {
      memoryGhToken = '';
      try { localStorage.removeItem(GH_TOKEN_KEY); } catch (e) { /* storage unavailable */ }
      return;
    }
    if (mode === 'memory') {
      memoryGhToken = s;
      try { localStorage.removeItem(GH_TOKEN_KEY); } catch (e) { /* storage unavailable */ }
    } else {
      memoryGhToken = '';
      try { localStorage.setItem(GH_TOKEN_KEY, s); } catch (e) { /* storage unavailable */ }
    }
  };
  const isPriorityLabel = (name) => {
    const low = String(name || '').toLowerCase();
    return /^priority:p[0-3]$/.test(low) || /^bug\/p[0-3]$/.test(low) || low === 'priority/major';
  };
  const ghPriorityFromLabels = (labels) => {
    const found = new Set();
    const legacy = { 'bug/p0': 'P0', 'bug/p1': 'P1', 'priority/major': 'P1', 'bug/p2': 'P2', 'bug/p3': 'P3' };
    for (const l of labels || []) {
      const low = String(typeof l === 'string' ? l : l?.name || '').toLowerCase();
      if (/^priority:p[0-3]$/.test(low)) found.add(`P${low.slice(-1)}`);
      else if (legacy[low]) found.add(legacy[low]);
    }
    for (const p of ['P0', 'P1', 'P2', 'P3']) if (found.has(p)) return `priority:${p}`;
    return '';
  };
  const isValidDateStr = (raw) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw || '')) return false;
    const [y, m, d] = raw.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  };
  function parseCompletionDateFromBody(body) {
    const m = String(body || '').match(/(?:^|\n)#{2,4}\s*(?:Target Completion Date(?:\s*\(完成时间\))?|完成时间)\s*\r?\n+\s*(\d{4}-\d{2}-\d{2})\b/i);
    return m && isValidDateStr(m[1]) ? m[1] : null;
  }
  function upsertCompletionDateInBody(body, dateStr) {
    const raw = String(body || '');
    const re = /((?:^|\r?\n)#{2,4}\s*(?:Target Completion Date(?:\s*\(完成时间\))?|完成时间)[ \t]*\r?\n+)([^\r\n]*)/i;
    const val = dateStr || '_No response_';
    const match = raw.match(re);
    if (match) {
      if (/^\s*#{1,6}\s+/.test(match[2])) {
        return raw.replace(re, `$1${val}\n\n$2`);
      }
      return raw.replace(re, `$1${val}`);
    }
    if (!dateStr) return raw;
    const section = `${GH_HEADING}\n\n${dateStr}`;
    return raw.trimEnd() ? `${raw.trimEnd()}\n\n${section}` : section;
  }
  function parseAssigneesInput(raw) {
    const parts = String(raw || '')
      .split(/[,，\s]+/)
      .map((s) => s.replace(/^@/, '').trim())
      .filter(Boolean);
    const logins = [];
    const seen = new Set();
    const bad = [];
    for (const u of parts) {
      if (!/^[a-z\d](?:[a-z\d-]{0,38})(?:\[bot\])?$/i.test(u)) {
        bad.push(u);
        continue;
      }
      const low = u.toLowerCase();
      if (!seen.has(low)) {
        seen.add(low);
        logins.push(u);
      }
    }
    if (bad.length) return { ok: false, logins, bad };
    return { ok: true, logins, bad: [] };
  }
  function mergeAssigneesAgainstLatest(baseAssignees, wantedAssignees, latestAssignees) {
    const norm = (list) => {
      const out = [];
      const seen = new Set();
      for (const raw of list || []) {
        const u = String(typeof raw === 'string' ? raw : raw?.login || '').trim();
        if (!u) continue;
        const low = u.toLowerCase();
        if (!seen.has(low)) { seen.add(low); out.push(u); }
      }
      return out;
    };
    const base = norm(baseAssignees);
    const wanted = norm(wantedAssignees);
    const latest = norm(latestAssignees);
    const baseSet = new Set(base.map((u) => u.toLowerCase()));
    const wantedSet = new Set(wanted.map((u) => u.toLowerCase()));
    const added = wanted.filter((u) => !baseSet.has(u.toLowerCase()));
    const removed = new Set(base.filter((u) => !wantedSet.has(u.toLowerCase())).map((u) => u.toLowerCase()));
    if (!added.length && !removed.size) return { changed: false, assignees: latest };
    const merged = latest.filter((u) => !removed.has(u.toLowerCase()));
    const mergedSet = new Set(merged.map((u) => u.toLowerCase()));
    for (const u of added) {
      if (!mergedSet.has(u.toLowerCase())) {
        mergedSet.add(u.toLowerCase());
        merged.push(u);
      }
    }
    return { changed: true, assignees: merged };
  }
  function mergeLabelsAgainstLatest(baseNonPriority, wantedNonPriority, priorityChanged, pickedPriority, latestLabels) {
    const norm = (list) => {
      const out = [];
      const seen = new Set();
      for (const raw of list || []) {
        const name = String(typeof raw === 'string' ? raw : raw?.name || '').trim();
        if (!name) continue;
        const low = name.toLowerCase();
        if (!seen.has(low)) { seen.add(low); out.push(name); }
      }
      return out;
    };
    const base = norm(baseNonPriority).filter((nm) => !isPriorityLabel(nm));
    const wanted = norm(wantedNonPriority).filter((nm) => !isPriorityLabel(nm));
    const latest = norm(latestLabels);
    const baseSet = new Set(base.map((nm) => nm.toLowerCase()));
    const wantedSet = new Set(wanted.map((nm) => nm.toLowerCase()));
    const added = wanted.filter((nm) => !baseSet.has(nm.toLowerCase()));
    const removed = new Set(base.filter((nm) => !wantedSet.has(nm.toLowerCase())).map((nm) => nm.toLowerCase()));
    if (!added.length && !removed.size && !priorityChanged) return { changed: false, labels: latest };
    const merged = [];
    const seen = new Set();
    for (const nm of latest) {
      const low = nm.toLowerCase();
      if (isPriorityLabel(nm)) {
        if (!priorityChanged && !seen.has(low)) {
          seen.add(low);
          merged.push(nm);
        }
        continue;
      }
      if (removed.has(low)) continue;
      if (!seen.has(low)) {
        seen.add(low);
        merged.push(nm);
      }
    }
    for (const nm of added) {
      const low = nm.toLowerCase();
      if (!seen.has(low)) {
        seen.add(low);
        merged.push(nm);
      }
    }
    if (priorityChanged && pickedPriority) {
      const low = pickedPriority.toLowerCase();
      if (!seen.has(low)) {
        seen.add(low);
        merged.push(pickedPriority);
      }
    }
    return { changed: true, labels: merged };
  }
  const ghLabelPillHtml = (name) => `<span class="gh-label-pill" data-gh-label-val="${esc(name)}">${esc(name)}<button type="button" data-gh-rm-label="${esc(name)}" aria-label="移除 ${esc(name)}">×</button></span>`;
  function ghHeaders(token) {
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }
  async function ghApiJson(url, token, opts = {}) {
    if (typeof url !== 'string' || !url.startsWith(GH_API_PREFIX)) {
      throw new Error('仅允许浏览器直连 https://api.github.com');
    }
    const r = await fetch(url, { ...opts, headers: { ...ghHeaders(token), ...(opts.headers || {}) } });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = data.message || `HTTP ${r.status}`;
      throw new Error(
        r.status === 401
          ? `Token 无效或已过期（${msg}）`
          : r.status === 403
            ? `权限不足，需目标仓库 Issues 读写权限（${msg}）`
            : r.status === 404
              ? `资源不存在或 Token 无权访问该仓库（${msg}）`
              : msg,
      );
    }
    return data;
  }
  function setGhStatus(msg, tone = '') {
    const el = $('#gh-sync-status');
    if (!el) return;
    el.textContent = msg;
    el.className = `gh-sync-msg ${tone}`.trim();
  }

  function clampDrawerWidth(raw, viewportWidth = (typeof window !== 'undefined' ? window.innerWidth : 1440)) {
    const nVal = Number(raw);
    if (!Number.isFinite(nVal)) return DRAWER_DEFAULT_WIDTH;
    const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
    const maxW = Math.max(DRAWER_MIN_WIDTH, Math.min(DRAWER_MAX_WIDTH, Math.floor(vw * 0.94)));
    return Math.round(Math.max(DRAWER_MIN_WIDTH, Math.min(maxW, nVal)));
  }
  function loadDrawerWidth() {
    try {
      const saved = Number(localStorage.getItem(DRAWER_WIDTH_KEY));
      if (Number.isFinite(saved) && saved >= DRAWER_MIN_WIDTH) {
        return Math.round(Math.min(DRAWER_MAX_WIDTH, saved));
      }
    } catch (e) { /* private mode */ }
    return DRAWER_DEFAULT_WIDTH;
  }
  function saveDrawerWidth(px) {
    const rounded = Math.round(Math.max(DRAWER_MIN_WIDTH, Math.min(DRAWER_MAX_WIDTH, Number(px) || DRAWER_DEFAULT_WIDTH)));
    try { localStorage.setItem(DRAWER_WIDTH_KEY, String(rounded)); } catch (e) { /* private mode */ }
    return rounded;
  }

  // ------------------------------------------------------------ embedded iframe viewport positioning
  const CLIP_OVERFLOW_VALUES = new Set(['auto', 'scroll', 'hidden', 'clip']);
  const embeddedVp = {
    bound: false,
    hostWin: null,
    hostDoc: null,
    rafWin: null,
    rafId: 0,
    onSchedule: null,
  };
  function setStyleProp(el, prop, value) {
    if (!el?.style) return;
    if (value == null || value === '') {
      if (typeof el.style.removeProperty === 'function') el.style.removeProperty(prop);
      else if (typeof el.style.setProperty === 'function') el.style.setProperty(prop, '');
      else el.style[prop] = '';
    } else if (typeof el.style.setProperty === 'function') {
      el.style.setProperty(prop, String(value));
    } else {
      el.style[prop] = String(value);
    }
  }
  function clearStyleProp(el, prop) {
    setStyleProp(el, prop, '');
  }
  function getEmbeddedFrameContext(win = (typeof window !== 'undefined' ? window : null)) {
    if (!win) return null;
    try {
      const parentWin = win.parent;
      if (!parentWin || parentWin === win) return null;
      const frameEl = win.frameElement;
      if (!frameEl || typeof frameEl.getBoundingClientRect !== 'function') return null;
      const hostDoc = frameEl.ownerDocument || parentWin.document;
      const hostWin = hostDoc?.defaultView || parentWin;
      if (!hostWin || !hostDoc) return null;
      const hostHeight = Number(hostWin.innerHeight);
      if (!Number.isFinite(hostHeight) || hostHeight <= 0) return null;
      return { frameEl, hostWin, hostDoc, win };
    } catch (e) {
      return null;
    }
  }
  function measureHostStickyTopOffset(hostDoc, hostWin, frameRect, hostHeight) {
    if (!hostDoc || !hostWin || !frameRect || !(hostHeight > 0)) return 0;
    const maxAllowed = hostHeight * 0.4;
    let offset = 0;
    try {
      const list = typeof hostDoc.querySelectorAll === 'function'
        ? hostDoc.querySelectorAll('.topbar')
        : (hostDoc.querySelector?.('.topbar') ? [hostDoc.querySelector('.topbar')] : []);
      for (const el of list || []) {
        if (!el || typeof el.getBoundingClientRect !== 'function') continue;
        const st = typeof hostWin.getComputedStyle === 'function' ? hostWin.getComputedStyle(el) : null;
        if (st) {
          if (st.display === 'none' || st.visibility === 'hidden') continue;
          if (st.position !== 'sticky' && st.position !== 'fixed') continue;
        }
        const r = el.getBoundingClientRect();
        if (!r || !(r.height > 0) || !(r.bottom > 0)) continue;
        if (r.top > 16) continue;
        if (Number.isFinite(Number(frameRect.left)) && Number.isFinite(Number(frameRect.right))) {
          if (r.right <= frameRect.left || r.left >= frameRect.right) continue;
        }
        offset = Math.max(offset, Math.min(r.bottom, maxAllowed));
      }
    } catch (e) { /* ignore host style probe failure */ }
    return offset;
  }
  function collectHostClipRects(frameEl, hostWin) {
    const rects = [];
    if (!frameEl || !hostWin || typeof hostWin.getComputedStyle !== 'function') return rects;
    const docEl = frameEl.ownerDocument?.documentElement;
    const bodyEl = frameEl.ownerDocument?.body;
    let cur = frameEl.parentElement;
    let guard = 0;
    while (cur && cur !== docEl && cur !== bodyEl && guard < 64) {
      guard += 1;
      try {
        const st = hostWin.getComputedStyle(cur);
        const oy = st?.overflowY || st?.overflow || '';
        if (CLIP_OVERFLOW_VALUES.has(oy) && typeof cur.getBoundingClientRect === 'function') {
          const r = cur.getBoundingClientRect();
          if (r && Number.isFinite(Number(r.top)) && Number.isFinite(Number(r.bottom))) {
            const bt = Number(cur.clientTop) || parseFloat(st?.borderTopWidth) || 0;
            const bb = parseFloat(st?.borderBottomWidth) || 0;
            rects.push({ top: r.top + bt, bottom: r.bottom - bb });
          }
        }
      } catch (e) { /* ignore */ }
      cur = cur.parentElement;
    }
    return rects;
  }
  function computeEmbeddedViewportRect({
    frameRect,
    hostHeight,
    stickyTopOffset = 0,
    clipRects = [],
    frameInnerHeight = null,
    frameContentOffsetTop = 0,
  } = {}) {
    if (!frameRect || !Number.isFinite(Number(hostHeight)) || Number(hostHeight) <= 0) return null;
    const hH = Number(hostHeight);
    const rawTop = Number(frameRect.top);
    const rawRectH = Number.isFinite(Number(frameRect.height))
      ? Number(frameRect.height)
      : (Number(frameRect.bottom) - rawTop);
    if (!Number.isFinite(rawTop) || !Number.isFinite(rawRectH) || rawRectH <= 0) return null;

    const contentOffset = Number.isFinite(Number(frameContentOffsetTop)) && Number(frameContentOffsetTop) > 0
      ? Number(frameContentOffsetTop)
      : 0;
    const frameTop = rawTop + contentOffset;
    const usableRectH = Math.max(0, rawRectH - contentOffset);
    const innerH = Number(frameInnerHeight);
    const maxFrameHeight = Math.floor(
      Number.isFinite(innerH) && innerH > 0 ? Math.min(usableRectH, innerH) : usableRectH,
    );
    if (maxFrameHeight <= 0) return null;
    const frameBottom = frameTop + maxFrameHeight;

    let visTop = 0;
    let visBottom = hH;
    if (Array.isArray(clipRects)) {
      for (const r of clipRects) {
        if (!r) continue;
        if (Number.isFinite(Number(r.top))) visTop = Math.max(visTop, Number(r.top));
        if (Number.isFinite(Number(r.bottom))) visBottom = Math.min(visBottom, Number(r.bottom));
      }
    }

    const rawSticky = Number(stickyTopOffset);
    if (Number.isFinite(rawSticky) && rawSticky > 0) {
      visTop = Math.max(visTop, Math.min(rawSticky, hH * 0.4));
    }

    const hostAvailH = Math.max(0, Math.floor(visBottom - visTop));
    const clippedTop = Math.max(visTop, frameTop);
    const clippedBottom = Math.min(visBottom, frameBottom);

    let top;
    let height;
    if (clippedBottom > clippedTop) {
      top = Math.max(0, Math.ceil(clippedTop - frameTop));
      const localBottom = Math.min(maxFrameHeight, Math.floor(clippedBottom - frameTop));
      if (localBottom >= top) {
        height = localBottom - top;
      } else {
        top = Math.min(top, maxFrameHeight);
        height = 0;
      }
    } else if (frameTop >= visBottom) {
      top = 0;
      height = Math.min(maxFrameHeight, hostAvailH);
    } else {
      height = Math.min(maxFrameHeight, hostAvailH);
      top = Math.max(0, maxFrameHeight - height);
    }

    top = Math.max(0, Math.min(maxFrameHeight, top));
    height = Math.max(0, Math.min(maxFrameHeight - top, height));
    return { top, height, maxFrameHeight, visTop, visBottom };
  }
  function computeEmbeddedDialogRect(viewportRect, dialogHeight = 0) {
    if (!viewportRect) return null;
    const vpTop = Math.max(0, Number(viewportRect.top) || 0);
    const vpHeight = Math.max(0, Number(viewportRect.height) || 0);
    const maxFrameH = Math.max(0, Number(viewportRect.maxFrameHeight) || (vpTop + vpHeight));
    const margin = Math.min(24, Math.floor(vpHeight * 0.05));
    const maxHeight = Math.max(0, Math.min(Math.floor(vpHeight * 0.9), vpHeight - margin * 2));
    const measured = Number(dialogHeight);
    const effectiveH = Number.isFinite(measured) && measured > 0 ? Math.min(measured, maxHeight) : maxHeight;
    let top = vpTop + Math.floor(Math.max(0, vpHeight - effectiveH) / 2);
    if (top < vpTop + margin) top = vpTop + margin;
    if (top + effectiveH > maxFrameH) top = Math.max(0, maxFrameH - effectiveH);
    return { top: Math.round(top), maxHeight: Math.round(maxHeight) };
  }
  function measureEmbeddedViewport(ctx = getEmbeddedFrameContext()) {
    if (!ctx) return null;
    try {
      const frameRect = ctx.frameEl.getBoundingClientRect();
      const hostHeight = Number(ctx.hostWin.innerHeight);
      const stickyTopOffset = measureHostStickyTopOffset(ctx.hostDoc, ctx.hostWin, frameRect, hostHeight);
      const clipRects = collectHostClipRects(ctx.frameEl, ctx.hostWin);
      const frameStyle = typeof ctx.hostWin.getComputedStyle === 'function' ? ctx.hostWin.getComputedStyle(ctx.frameEl) : null;
      const framePadTop = frameStyle ? (parseFloat(frameStyle.paddingTop) || 0) : 0;
      const frameContentOffsetTop = (Number(ctx.frameEl.clientTop) || 0) + framePadTop;
      const candidates = [Number(ctx.win?.innerHeight), Number(ctx.frameEl.clientHeight)].filter((v) => Number.isFinite(v) && v > 0);
      const frameInnerHeight = candidates.length ? Math.min(...candidates) : null;
      return computeEmbeddedViewportRect({
        frameRect,
        hostHeight,
        stickyTopOffset,
        clipRects,
        frameInnerHeight,
        frameContentOffsetTop,
      });
    } catch (e) {
      return null;
    }
  }
  function applyDrawerViewport(el, vpRect) {
    if (!el || !vpRect) return;
    const nextTop = `${vpRect.top}px`;
    const nextHeight = `${vpRect.height}px`;
    if (el.style?.getPropertyValue?.('top') !== nextTop) setStyleProp(el, 'top', nextTop);
    if (el.style?.getPropertyValue?.('height') !== nextHeight) setStyleProp(el, 'height', nextHeight);
    if (el.style?.getPropertyValue?.('bottom') !== 'auto') setStyleProp(el, 'bottom', 'auto');
  }
  function clearDrawerViewport(el) {
    if (!el) return;
    clearStyleProp(el, 'top');
    clearStyleProp(el, 'height');
    clearStyleProp(el, 'bottom');
  }
  function applySettingsViewport(dlg, vpRect) {
    if (!dlg || !vpRect) return;
    const measuredH = Number(dlg.offsetHeight) || 0;
    const rect = computeEmbeddedDialogRect(vpRect, measuredH);
    if (!rect) return;
    const nextTop = `${rect.top}px`;
    const nextMaxH = `${rect.maxHeight}px`;
    if (dlg.style?.getPropertyValue?.('top') !== nextTop) setStyleProp(dlg, 'top', nextTop);
    if (dlg.style?.getPropertyValue?.('bottom') !== 'auto') setStyleProp(dlg, 'bottom', 'auto');
    if (dlg.style?.getPropertyValue?.('margin-top') !== '0px') setStyleProp(dlg, 'margin-top', '0px');
    if (dlg.style?.getPropertyValue?.('margin-bottom') !== '0px') setStyleProp(dlg, 'margin-bottom', '0px');
    if (dlg.style?.getPropertyValue?.('max-height') !== nextMaxH) setStyleProp(dlg, 'max-height', nextMaxH);
  }
  function clearSettingsViewport(dlg) {
    if (!dlg) return;
    clearStyleProp(dlg, 'top');
    clearStyleProp(dlg, 'bottom');
    clearStyleProp(dlg, 'margin-top');
    clearStyleProp(dlg, 'margin-bottom');
    clearStyleProp(dlg, 'max-height');
  }
  function isOverlayOpen() {
    const dlg = $('#board-settings');
    return Boolean(B.drawer) || Boolean(dlg && dlg.open);
  }
  function teardownEmbeddedViewportListeners() {
    if (embeddedVp.rafId && embeddedVp.rafWin) {
      try { embeddedVp.rafWin.cancelAnimationFrame?.(embeddedVp.rafId); } catch (e) { /* ignore */ }
    }
    embeddedVp.rafId = 0;
    embeddedVp.rafWin = null;
    if (embeddedVp.bound && embeddedVp.onSchedule) {
      try { embeddedVp.hostWin?.removeEventListener?.('scroll', embeddedVp.onSchedule); } catch (e) { /* ignore */ }
      try { embeddedVp.hostWin?.removeEventListener?.('resize', embeddedVp.onSchedule); } catch (e) { /* ignore */ }
      try { embeddedVp.hostDoc?.removeEventListener?.('scroll', embeddedVp.onSchedule, true); } catch (e) { /* ignore */ }
    }
    embeddedVp.bound = false;
    embeddedVp.hostWin = null;
    embeddedVp.hostDoc = null;
    embeddedVp.onSchedule = null;
  }
  function releaseEmbeddedViewportListenersIfIdle() {
    if (!isOverlayOpen()) teardownEmbeddedViewportListeners();
  }
  function syncEmbeddedOverlays({ forceDrawer = false, forceDialog = false } = {}) {
    embeddedVp.rafId = 0;
    embeddedVp.rafWin = null;
    const ctx = getEmbeddedFrameContext();
    const drawerEl = $('#drawer');
    const dlgEl = $('#board-settings');
    const drawerOpen = forceDrawer || Boolean(B.drawer && drawerEl && !drawerEl.classList?.contains?.('hidden'));
    const dlgOpen = forceDialog || Boolean(dlgEl && dlgEl.open);
    if (!ctx) {
      if (drawerEl) clearDrawerViewport(drawerEl);
      if (dlgEl) clearSettingsViewport(dlgEl);
      teardownEmbeddedViewportListeners();
      return null;
    }
    const vpRect = measureEmbeddedViewport(ctx);
    if (!vpRect) {
      if (drawerOpen && drawerEl) clearDrawerViewport(drawerEl);
      if (dlgOpen && dlgEl) clearSettingsViewport(dlgEl);
      return null;
    }
    if (drawerOpen && drawerEl) applyDrawerViewport(drawerEl, vpRect);
    if (dlgOpen && dlgEl) applySettingsViewport(dlgEl, vpRect);
    return vpRect;
  }
  function scheduleEmbeddedSync() {
    if (!isOverlayOpen()) {
      teardownEmbeddedViewportListeners();
      return;
    }
    if (embeddedVp.rafId) return;
    const rafWin = embeddedVp.hostWin && typeof embeddedVp.hostWin.requestAnimationFrame === 'function'
      ? embeddedVp.hostWin
      : (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function' ? window : null);
    if (rafWin) {
      embeddedVp.rafWin = rafWin;
      embeddedVp.rafId = rafWin.requestAnimationFrame(() => syncEmbeddedOverlays());
    } else {
      syncEmbeddedOverlays();
    }
  }
  function ensureEmbeddedViewportListeners() {
    const ctx = getEmbeddedFrameContext();
    if (!ctx) {
      teardownEmbeddedViewportListeners();
      return false;
    }
    if (embeddedVp.bound && embeddedVp.hostWin === ctx.hostWin && embeddedVp.hostDoc === ctx.hostDoc) {
      return true;
    }
    teardownEmbeddedViewportListeners();
    const handler = () => scheduleEmbeddedSync();
    embeddedVp.hostWin = ctx.hostWin;
    embeddedVp.hostDoc = ctx.hostDoc;
    embeddedVp.onSchedule = handler;
    embeddedVp.bound = true;
    ctx.hostWin.addEventListener?.('scroll', handler, { passive: true });
    ctx.hostWin.addEventListener?.('resize', handler, { passive: true });
    ctx.hostDoc.addEventListener?.('scroll', handler, { capture: true, passive: true });
    return true;
  }
  function onSettingsDialogClose() {
    clearSettingsViewport($('#board-settings'));
    releaseEmbeddedViewportListenersIfIdle();
  }

  const B = {
    data: null,
    error: null,
    loading: false,
    stale: false,
    snapshotAt: null,
    scope: 'issue',
    prefsBy: { issue: loadPrefs('issue'), pr: loadPrefs('pr') },
    drag: null,
    lastDragEndAt: 0,
    drawer: null,
    drawerWidth: loadDrawerWidth(),
    drawerResize: null,
    details: {},
    repoLabels: null,
    repoLabelsRepo: null,
    repoLabelsLoading: false,
    repoMilestones: null,
    repoMilestonesRepo: null,
    repoMilestonesLoading: false,
    historyOpen: false,
    scroll: new Map(),
  };
  // The page that mounted the board owns the filters and grouping in use.
  Object.defineProperty(B, 'prefs', { get: () => B.prefsBy[B.scope] });

  function loadPrefs(scope) {
    const base = { group: 'status', equal: true, filters: { q: '', state: '', label: '', assignee: '', author: '', priority: '', iteration: '', milestone: '' } };
    try {
      const saved = JSON.parse(localStorage.getItem(`${LS_KEY}.${scope}`) || '{}');
      return { ...base, ...saved, group: GROUPS[saved.group] ? saved.group : base.group, filters: { ...base.filters, ...(saved.filters || {}) } };
    } catch (e) { return base; }
  }
  const savePrefs = () => { try { localStorage.setItem(`${LS_KEY}.${B.scope}`, JSON.stringify(B.prefs)); } catch (e) { /* private mode */ } };

  // ------------------------------------------------------------ data access
  async function fetchJson(url, opts = {}) { return window.GSBLocalBoard.request(url, opts); }
  async function post(url, body) {
    const doc = await fetchJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': MARKER }, body: JSON.stringify(body) });
    if (doc.board) { B.data = doc.board; B.error = null; render(); if (B.drawer) renderDrawer(); }
    return doc;
  }
  const isBoardActive = () => {
    const scopeMeta = SCOPES[B.scope];
    if (!scopeMeta) return false;
    const panel = $(`#tab-${scopeMeta.tab}`);
    return Boolean(panel && panel.classList.contains('active') && panel.querySelector('.work-board'));
  };
  async function load() {
    B.loading = true; render();
    try {
      B.data = await fetchJson('/api/board');
      B.error = null;
      B.stale = false;
      if (B.repoLabelsRepo && B.data?.repo && B.repoLabelsRepo !== B.data.repo) {
        B.repoLabels = null;
        B.repoLabelsRepo = null;
      }
      if (B.repoMilestonesRepo && B.data?.repo && B.repoMilestonesRepo !== B.data.repo) {
        B.repoMilestones = null;
        B.repoMilestonesRepo = null;
      }
    } catch (err) {
      B.error = err.name === 'AbortError' ? '读取 /api/board 超时' : err.message;
      B.stale = true;
    }
    B.loading = false; render(); if (B.drawer && B.data) renderDrawer();
  }
  function onSnapshot(snap) {
    if (!snap) return;
    if (snap.generated_at !== B.snapshotAt) {
      B.snapshotAt = snap.generated_at;
      B.details = {};
      B.stale = true;
      // Defer fetching ./data/board.json until a user actually opens the Kanban board view or clicks a drawer trigger.
      if (isBoardActive() || B.drawer) {
        load();
      }
    } else if (isBoardActive()) {
      render();
    }
  }
  async function mutate(fn) {
    try { await fn(); flash(''); } catch (err) { flash(`操作失败：${err.message}`); }
  }
  function flash(msg) {
    const el = $('#board-flash');
    if (!el) return;
    el.textContent = msg; el.classList.toggle('hidden', !msg);
  }

  // ------------------------------------------------------------ GitHub live catalog & sync
  function currentLabelCatalog(d) {
    const snapIssues = H.snapshot()?.sections?.issues?.data;
    const snapCatalog = snapIssues?.label_catalog?.length
      ? snapIssues.label_catalog
      : [...(snapIssues?.labels || []).map((l) => l.name), ...(snapIssues?.unused_labels || [])];
    if (B.repoLabels && B.repoLabels.length && B.repoLabelsRepo === d?.repo) return B.repoLabels;
    if (d?.facets?.repo_labels?.length) return d.facets.repo_labels;
    if (snapCatalog.length) return snapCatalog;
    return d?.facets?.labels || [];
  }
  function syncLabelPickerOptions() {
    const pick = document.querySelector('[data-ghfield="label-pick"]');
    const listEl = $('#gh-labels-list');
    if (!pick || !listEl || !B.data) return;
    const currentSet = new Set(
      [...listEl.querySelectorAll('[data-gh-label-val]')].map((el) => String(el.dataset.ghLabelVal || '').toLowerCase()),
    );
    const candidates = [...new Set(currentLabelCatalog(B.data))]
      .filter((nm) => nm && !isPriorityLabel(nm) && !currentSet.has(String(nm).toLowerCase()))
      .sort((a, b) => a.localeCompare(b));
    pick.innerHTML = `<option value="">+ 添加标签…</option>${candidates.map((nm) => `<option value="${esc(nm)}">${esc(nm)}</option>`).join('')}`;
  }
  function buildMilestoneSelectHtml(currentTitle, milestones) {
    const list = Array.isArray(milestones) ? milestones : [];
    const matched = currentTitle ? list.find((m) => m.title === currentTitle) : null;
    const initialVal = matched ? String(matched.number) : (currentTitle ? '__current__' : '');
    const options = [
      `<option value=""${initialVal === '' ? ' selected' : ''}>（无里程碑）</option>`,
      ...(currentTitle && !matched ? [`<option value="__current__" data-title="${esc(currentTitle)}" selected>${esc(currentTitle)}（当前）</option>`] : []),
      ...list.map((m) => `<option value="${esc(String(m.number))}" data-title="${esc(m.title)}"${String(m.number) === initialVal ? ' selected' : ''}>${esc(m.title)}</option>`),
    ].join('');
    return { options, initialVal };
  }
  function syncMilestoneSelectOptions() {
    const msEl = document.querySelector('[data-ghfield="milestone"]');
    const item = byId()[B.drawer];
    if (!msEl || !item || item.kind !== 'issue') return;
    if (msEl.dataset.touched === '1') return;
    const list = B.repoMilestonesRepo === B.data?.repo ? (B.repoMilestones || []) : [];
    const { options, initialVal } = buildMilestoneSelectHtml(item.milestone || '', list);
    msEl.innerHTML = options;
    msEl.value = initialVal;
    msEl.dataset.initialMilestone = initialVal;
  }
  async function loadRepoLabels({ force = false, silent = false } = {}) {
    const repo = B.data?.repo;
    if (!repo || B.repoLabelsLoading || (B.repoLabels && B.repoLabelsRepo === repo && !force)) return;
    B.repoLabelsLoading = true;
    try {
      const token = getGhToken();
      const headers = ghHeaders(token);
      const all = [];
      for (let page = 1; page <= 3; page += 1) {
        const r = await fetch(`${GH_API_PREFIX}repos/${repo}/labels?per_page=100&page=${page}`, { headers });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const batch = await r.json();
        if (!Array.isArray(batch) || !batch.length) break;
        for (const l of batch) if (l?.name) all.push(l.name);
        if (batch.length < 100) break;
      }
      B.repoLabels = [...new Set(all)].sort((a, b) => a.localeCompare(b));
      B.repoLabelsRepo = repo;
      if (B.drawer) syncLabelPickerOptions();
      if (force && !silent) setGhStatus(`✓ 已从 GitHub 同步 ${B.repoLabels.length} 个仓库标签`, 'ok');
    } catch (err) {
      if (force && !silent) setGhStatus(`刷新仓库标签失败：${err.message}`, 'err');
    } finally {
      B.repoLabelsLoading = false;
    }
  }
  async function loadRepoMilestones({ force = false } = {}) {
    const repo = B.data?.repo;
    if (!repo || B.repoMilestonesLoading || (B.repoMilestones && B.repoMilestonesRepo === repo && !force)) return;
    B.repoMilestonesLoading = true;
    try {
      const token = getGhToken();
      const headers = ghHeaders(token);
      const r = await fetch(`${GH_API_PREFIX}repos/${repo}/milestones?state=open&per_page=100`, { headers });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const batch = await r.json();
      if (Array.isArray(batch)) {
        B.repoMilestones = batch
          .filter((m) => m && typeof m.number === 'number' && typeof m.title === 'string' && m.title)
          .map((m) => ({ number: m.number, title: m.title, state: m.state || 'open' }));
        B.repoMilestonesRepo = repo;
        if (B.drawer) syncMilestoneSelectOptions();
      }
    } catch (err) {
      /* Silent fallback: keep snapshot / current milestone option without interrupting the drawer. */
    } finally {
      B.repoMilestonesLoading = false;
    }
  }
  async function syncIssueToGitHub() {
    const i = byId()[B.drawer];
    if (!i || i.kind !== 'issue') return;
    const token = getGhToken();
    if (!token) {
      setGhStatus('请先在下方填入 GitHub PAT（需目标仓库 Issues: Read and write 权限）。', 'err');
      const box = $('#gh-token-details');
      if (box) box.open = true;
      return;
    }
    const stateEl = document.querySelector('[data-ghfield="state"]');
    const dueEl = document.querySelector('[data-ghfield="due"]');
    const priEl = document.querySelector('[data-ghfield="priority"]');
    const msEl = document.querySelector('[data-ghfield="milestone"]');
    const asgEl = document.querySelector('[data-ghfield="assignees"]');
    const dateStr = (dueEl?.value || '').trim();
    if (dateStr && !isValidDateStr(dateStr)) {
      setGhStatus('完成时间格式须为有效日期 YYYY-MM-DD。', 'err');
      return;
    }
    const parsedAssignees = parseAssigneesInput(asgEl?.value || '');
    if (!parsedAssignees.ok) {
      setGhStatus(`指派人包含无效的 GitHub 用户名：${parsedAssignees.bad.join(', ')}`, 'err');
      return;
    }
    const wantedAssignees = parsedAssignees.logins;
    const baseAssignees = (i.assignees || []).filter(Boolean);
    const baseNonPriority = (i.labels || [])
      .map((l) => (typeof l === 'string' ? l : l?.name || ''))
      .filter((name) => name && !isPriorityLabel(name));
    const pickedPriority = (priEl?.value || '').trim();
    const initialPriority = (priEl?.dataset.initialPriority || '').trim();
    const priorityChanged = Boolean(priEl && priEl.dataset.touched === '1' && pickedPriority.toLowerCase() !== initialPriority.toLowerCase());
    const wantedNonPriority = [...document.querySelectorAll('#gh-labels-list [data-gh-label-val]')]
      .map((el) => el.dataset.ghLabelVal)
      .filter((name) => name && !isPriorityLabel(name));
    const btn = document.querySelector('[data-baction="gh-sync-issue"]');
    if (btn) btn.disabled = true;
    setGhStatus('正在读取 GitHub 最新 Issue 并同步…');
    try {
      const repo = B.data?.repo;
      if (!repo) throw new Error('无法识别当前仓库');
      const apiUrl = `${GH_API_PREFIX}repos/${repo}/issues/${i.number}`;
      const latest = await ghApiJson(apiUrl, token);
      const payload = {};
      const assigneeMerge = mergeAssigneesAgainstLatest(baseAssignees, wantedAssignees, latest.assignees || []);
      if (assigneeMerge.changed) payload.assignees = assigneeMerge.assignees;
      const labelMerge = mergeLabelsAgainstLatest(baseNonPriority, wantedNonPriority, priorityChanged, pickedPriority, latest.labels || []);
      if (labelMerge.changed) payload.labels = labelMerge.labels;
      const dateChanged = (dateStr || null) !== (i.target_completion_date || null);
      if (dateChanged) {
        payload.body = upsertCompletionDateInBody(latest.body || '', dateStr);
      }
      if (stateEl && stateEl.dataset.touched === '1' && stateEl.value !== 'closed:unknown' && stateEl.value !== (stateEl.dataset.initialState || '')) {
        if (stateEl.value === 'open') {
          payload.state = 'open';
        } else if (stateEl.value === 'closed:completed') {
          payload.state = 'closed';
          payload.state_reason = 'completed';
        } else if (stateEl.value === 'closed:not_planned') {
          payload.state = 'closed';
          payload.state_reason = 'not_planned';
        }
      }
      if (msEl && msEl.dataset.touched === '1' && msEl.value !== '__current__' && msEl.value !== (msEl.dataset.initialMilestone ?? '')) {
        if (msEl.value === '') payload.milestone = null;
        else if (/^\d+$/.test(msEl.value)) payload.milestone = Number(msEl.value);
      }
      const hadChanges = Object.keys(payload).length > 0;
      const updated = hadChanges
        ? await ghApiJson(apiUrl, token, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
        : latest;
      const actualAssignees = (updated.assignees || []).map((a) => a.login).filter(Boolean);
      const actualLabels = (updated.labels || [])
        .map((l) => (typeof l === 'string' ? { name: l, color: '' } : { name: l?.name || '', color: l?.color || '' }))
        .filter((l) => l.name);
      const syncedPriority = ghPriorityFromLabels(actualLabels).replace(/^priority:/i, '') || null;
      const actualMilestone = updated.milestone ? (updated.milestone.title || null) : null;
      const actualState = updated.state || i.state;
      const actualClosedAt = actualState === 'closed' ? (updated.closed_at || new Date().toISOString()) : null;
      const actualDue = typeof updated.body === 'string'
        ? parseCompletionDateFromBody(updated.body)
        : (dateStr || null);
      const patch = {
        target_completion_date: actualDue,
        assignees: actualAssignees,
        labels: actualLabels,
        priority: syncedPriority,
        clearLocalPriority: priorityChanged,
        state: actualState,
        state_reason: updated.state_reason || null,
        closed_at: actualClosedAt,
        milestone: actualMilestone,
        updated_at: updated.updated_at || new Date().toISOString(),
        ...(typeof updated.body === 'string' ? { body: updated.body } : {}),
      };
      window.GSBLocalBoard?.patchSnapshotItem?.(i.id, patch);
      if (B.details[i.id] && typeof updated.body === 'string') {
        B.details[i.id] = { ...B.details[i.id], body: updated.body };
      }
      H.refreshIssuesView?.();
      await load();
      const checkedAssignees = assigneeMerge.changed ? assigneeMerge.assignees : [];
      const missing = checkedAssignees.filter((u) => !actualAssignees.some((a) => a.toLowerCase() === u.toLowerCase()));
      if (!hadChanges) {
        setGhStatus(`✓ 当前字段无变更，已从 GitHub 刷新 Issue #${i.number} 最新状态`, 'ok');
      } else if (missing.length) {
        setGhStatus(`已同步，但以下账号未被 GitHub 接受（非协作者或无权限）：${missing.join(', ')}`, 'err');
      } else {
        setGhStatus(`✓ 已同步到 GitHub Issue #${i.number}`, 'ok');
      }
    } catch (err) {
      setGhStatus(`同步失败：${err.message}`, 'err');
    } finally {
      const btnNow = document.querySelector('[data-baction="gh-sync-issue"]');
      if (btnNow) btnNow.disabled = false;
    }
  }
  async function syncIssueStateToGitHub(item, nextState) {
    const token = getGhToken();
    const repo = B.data?.repo;
    if (!token || !repo || !item || item.kind !== 'issue') return;
    try {
      const apiUrl = `${GH_API_PREFIX}repos/${repo}/issues/${item.number}`;
      const body = nextState === 'closed' ? { state: 'closed', state_reason: 'completed' } : { state: 'open' };
      const updated = await ghApiJson(apiUrl, token, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const actualAssignees = (updated.assignees || []).map((a) => a.login).filter(Boolean);
      const actualLabels = (updated.labels || [])
        .map((l) => (typeof l === 'string' ? { name: l, color: '' } : { name: l?.name || '', color: l?.color || '' }))
        .filter((l) => l.name);
      const syncedPriority = ghPriorityFromLabels(actualLabels).replace(/^priority:/i, '') || null;
      const actualMilestone = updated.milestone ? (updated.milestone.title || null) : null;
      const actualState = updated.state || nextState;
      const actualClosedAt = actualState === 'closed' ? (updated.closed_at || new Date().toISOString()) : null;
      window.GSBLocalBoard?.patchSnapshotItem?.(item.id, {
        state: actualState,
        state_reason: updated.state_reason || null,
        closed_at: actualClosedAt,
        updated_at: updated.updated_at || new Date().toISOString(),
        assignees: actualAssignees,
        labels: actualLabels,
        priority: syncedPriority,
        clearLocalPriority: false,
        milestone: actualMilestone,
        target_completion_date: typeof updated.body === 'string' ? parseCompletionDateFromBody(updated.body) : item.target_completion_date,
        ...(typeof updated.body === 'string' ? { body: updated.body } : {}),
      });
      if (B.details[item.id] && typeof updated.body === 'string') {
        B.details[item.id] = { ...B.details[item.id], body: updated.body };
      }
      H.refreshIssuesView?.();
      await load();
    } catch (err) {
      flash(`GitHub Issue #${item.number} 状态同步失败：${err.message}`);
    }
  }

  // ------------------------------------------------------------ filtering / grouping
  function byId() { const m = {}; (B.data?.items || []).forEach((i) => { m[i.id] = i; }); return m; }
  function filtered() {
    const f = B.prefs.filters, q = (f.q || '').trim().toLowerCase();
    // The open-age pie on the owning page filters these cards too (Issue and PR stay apart).
    const ageSel = H.ageFilter ? H.ageFilter()[B.scope === 'issue' ? 'issues' : 'prs'] : null;
    return (B.data?.items || []).filter((i) => {
      if (i.kind !== B.scope) return false;
      if (ageSel != null && H.ageBucketOf(i.age_days) !== ageSel) return false;
      if (f.state === 'open' && i.state !== 'open') return false;
      if (f.state === 'closed' && i.state !== 'closed') return false;
      if (f.label && !i.labels.some((l) => l.name === f.label)) return false;
      if (f.assignee === NONE ? i.assignees.length : f.assignee && !i.assignees.includes(f.assignee)) return false;
      if (f.author && i.author !== f.author) return false;
      if (f.priority === NONE ? i.priority : f.priority && i.priority !== f.priority) return false;
      if (f.iteration === NONE ? i.iteration : f.iteration && i.iteration !== f.iteration) return false;
      if (f.milestone === NONE ? i.milestone : f.milestone && i.milestone !== f.milestone) return false;
      if (q && !`#${i.number} ${i.title} ${i.author} ${(i.note || '')}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }
  function groupKeys(item, group) {
    switch (group) {
      case 'status': return [item.status || NONE];
      case 'priority': return [item.priority || NONE];
      case 'iteration': return [item.iteration || NONE];
      case 'assignee': return item.assignees.length ? item.assignees : [NONE];
      case 'label': return item.labels.length ? item.labels.map((l) => l.name) : [NONE];
      case 'milestone': return [item.milestone || NONE];
      case 'author': return [item.author || NONE];
      default: return [NONE];
    }
  }
  function columns(items) {
    const d = B.data, group = B.prefs.group;
    const buckets = new Map();
    const put = (key, item) => { if (!buckets.has(key)) buckets.set(key, []); buckets.get(key).push(item); };
    items.forEach((i) => groupKeys(i, group).forEach((k) => put(k, i)));
    let keys = [];
    const noneLabel = { status: '未分类', priority: '未设置', iteration: '未设置', assignee: '未指派', label: '无标签', milestone: '无里程碑', author: '未知' }[group];
    if (group === 'status') keys = d.fields.status.options.map((o) => o.name);
    else if (group === 'priority') keys = d.fields.priority.options.map((o) => o.name);
    else if (group === 'iteration') keys = d.facets.iterations;
    else keys = [...buckets.keys()].filter((k) => k !== NONE).sort((a, b) => (buckets.get(b).length - buckets.get(a).length) || a.localeCompare(b));
    if (!keys.includes(NONE) && buckets.has(NONE)) keys = group === 'status' ? [NONE, ...keys] : [...keys, NONE];
    const optByName = Object.fromEntries((d.fields.status.options || []).map((o) => [o.name, o]));
    const prByName = Object.fromEntries((d.fields.priority.options || []).map((o) => [o.name, o]));
    return keys.map((k) => {
      const cards = buckets.get(k) || [];
      const opt = group === 'status' ? optByName[k] : group === 'priority' ? prByName[k] : null;
      const openCount = cards.filter((c) => c.state === 'open').length;
      return {
        key: k, label: k === NONE ? noneLabel : (group === 'priority' ? (opt?.label || k) : k),
        color: opt?.color || null, limit: opt?.limit || null, description: opt?.description || '',
        over: !!(opt?.limit && openCount > opt.limit), open: openCount, items: cards,
        readonly: !DRAGGABLE.has(group),
      };
    });
  }

  // ------------------------------------------------------------ rendering: pieces
  const priorityOptLabel = (name, label) => {
    const raw = label || name || '';
    return /^priority:/i.test(raw) ? raw : `priority:${raw}`;
  };
  const priorityBadge = (p) => (p ? badge(`priority:${p}`, PRIORITY_TONE[p] ?? '') : '');
  const kindTag = (i) => `<span class="ktag ${i.kind}">${i.kind === 'pr' ? 'PR' : 'Issue'} #${i.number}</span>`;
  const todayCst = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  function dueChip(i) {
    const d = i.target_completion_date;
    if (!d || !isValidDateStr(d)) return '';
    let cls = 'due';
    let title = `完成时间 ${d}`;
    if (i.state === 'open') {
      const diff = Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${todayCst()}T00:00:00Z`)) / 86400000);
      if (diff < 0) { cls += ' overdue'; title += `（已超期 ${-diff} 天）`; }
      else if (diff === 0) { cls += ' today'; title += '（今天到期）'; }
      else { title += `（剩余 ${diff} 天）`; }
    }
    return `<span class="${cls}"${tip(title)}>📅 ${esc(d)}</span>`;
  }
  function cardHtml(i, draggable) {
    const linked = i.kind === 'issue'
      ? i.linked.map((l) => `<a class="lnk ${esc(l.state)}" href="${esc(l.url)}" target="_blank" rel="noopener"${tip(`${l.title || ''}\n${l.state}`)}>PR #${l.number}</a>`).join('')
      : i.linked.map((l) => `<span class="lnk issue"${tip('该 PR 引用的 Issue')}>#${l.number}</span>`).join('');
    const prBits = i.kind === 'pr' ? [i.draft ? badge('草稿', 'none') : '', i.merged ? badge('已合并', 'info') : '', i.review_decision ? badge(...(REVIEW[i.review_decision] || [i.review_decision, ''])) : '', i.ci_state ? conclusionBadge(i.ci_state) : ''].filter(Boolean).join(' ') : '';
    const people = i.assignee_names.length ? i.assignee_names.map((nm, k) => `<span class="person"${tip(`负责人 ${i.assignees[k]}`)}>${esc(nm)}</span>`).join('') : '<span class="person none">未指派</span>';
    const kindLabel = i.kind === 'pr' ? 'PR' : 'Issue';
    return `<div class="bcard ${i.state} ${i.kind}" data-id="${esc(i.id)}" draggable="${draggable ? 'true' : 'false'}">
      <div class="bcard-head">${kindTag(i)}${i.state === 'closed' ? '<span class="closed-mark"' + tip(i.merged ? '已合并' : '已关闭') + '>✓</span>' : ''}<span class="grow"></span>${priorityBadge(i.priority)}${i.iteration ? `<span class="iter"${tip('迭代')}>${esc(i.iteration)}</span>` : ''}${link(i.url, '↗', ` class="icon-btn ext-link-btn" aria-label="在 GitHub 打开 ${kindLabel} #${i.number}"${tip('在 GitHub 打开')}`)}</div>
      <div class="bcard-title"><button type="button" class="bcard-title-btn" data-open="${esc(i.id)}" aria-label="打开 ${kindLabel} #${i.number} 详情侧栏">${esc(i.title)}</button></div>
      ${i.labels.length ? `<div class="bcard-labels">${labelChips(i.labels)}</div>` : ''}
      <div class="bcard-foot"><span class="people">${people}</span>${dueChip(i)}<span class="grow"></span>${prBits}${i.comments ? `<span class="muted"${tip('评论数')}>💬 ${i.comments}</span>` : ''}<span class="muted"${tip(`更新 ${date(i.updated_at)}`)}>${ago(i.updated_at)}</span></div>
      ${linked ? `<div class="bcard-links">${linked}</div>` : ''}
      ${i.note ? `<div class="bcard-note"${tip('本地备注')}>${esc(i.note)}</div>` : ''}
    </div>`;
  }
  function columnHtml(col, group) {
    const head = `<div class="bcol-head" style="--col:${col.color ? COLOR_VAR(col.color) : 'var(--axis)'}"><span class="swatch"></span><span class="bcol-name" title="${esc(col.description || col.label)}">${esc(col.label)}</span><span class="bcol-count ${col.over ? 'over' : ''}"${tip(col.limit ? `开放 ${col.open} / 上限 ${col.limit}` : `${col.items.length} 张卡`)}>${col.items.length}${col.limit ? ` / ${col.limit}` : ''}</span>${col.readonly ? `<span class="muted small"${tip('该分组由 GitHub 字段决定，不可直接拖拽')}>只读</span>` : ''}</div>`;
    const body = col.items.length ? col.items.map((i) => cardHtml(i, !col.readonly)).join('') : '<div class="bcol-empty">拖卡片到这里</div>';
    return `<div class="bcol ${col.over ? 'over' : ''} ${col.readonly ? 'readonly' : ''}" data-key="${esc(col.key)}" data-group="${group}">${head}<div class="bcol-body">${body}</div></div>`;
  }
  function toolbarHtml(items) {
    const d = B.data, f = B.prefs.filters, p = B.prefs;
    const sel = (name, list, cur, allLabel, noneLabel) => `<select data-bfilter="${name}"><option value="">${allLabel}</option>${noneLabel ? `<option value="${NONE}"${cur === NONE ? ' selected' : ''}>${noneLabel}</option>` : ''}${list.map((x) => { const [v, l] = Array.isArray(x) ? x : [x, x]; return `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(l)}</option>`; }).join('')}</select>`;
    const chips = Object.entries(f).filter(([k, v]) => v).map(([k, v]) => `<span class="chip">${esc({ q: '搜索', state: '状态', label: '标签', assignee: '负责人', author: '作者', priority: '优先级', iteration: '迭代', milestone: '里程碑' }[k])}: ${esc(v === NONE ? '无' : v)} <button data-bclear="${k}">×</button></span>`).join('');
    const summary = p.group === 'status' ? columns(items).map((c) => `<span class="sum ${c.over ? 'over' : ''}" style="--col:${c.color ? COLOR_VAR(c.color) : 'var(--axis)'}"><i></i>${esc(c.label)} <b>${c.items.length}</b>${c.limit ? `<span class="muted">/${c.limit}</span>` : ''}</span>`).join('') : '';
    return `<div class="board-toolbar">
      <div class="seg" data-bpref="group"><span class="seg-label">分组</span>${Object.entries(GROUPS).map(([k, l]) => `<button class="${p.group === k ? 'on' : ''}" data-val="${k}">${l}</button>`).join('')}</div>
      <label class="check"><input type="checkbox" data-bpref="equal" ${p.equal ? 'checked' : ''}> 等高列</label>
      <span class="grow"></span>
      <button class="btn small" data-baction="history">最近变更 (${d.history.length})</button>
      <button class="btn small" data-baction="settings">列与规则</button>
      <button class="btn small" data-baction="reload">重新装配</button><button class="btn small" data-local-export>导出字段</button><label class="btn small">导入字段<input type="file" accept="application/json,.json" data-local-import hidden></label>
    </div>
    <div class="board-filters">
      <input type="search" data-bfilter="q" placeholder="搜索编号 / 标题 / 备注" value="${esc(f.q)}">
      ${sel('state', [['open', '只看开放'], ['closed', '只看已关闭']], f.state, '开放 + 最近关闭')}
      ${sel('label', d.facets.labels, f.label, '全部标签', '无标签')}${sel('assignee', d.facets.assignees, f.assignee, '全部负责人', '未指派')}
      ${sel('author', d.facets.authors, f.author, '全部作者')}${sel('priority', d.facets.priorities, f.priority, '全部优先级', '未设置')}
      ${sel('iteration', d.facets.iterations, f.iteration, '全部迭代', '未设置')}${sel('milestone', d.facets.milestones, f.milestone, '全部里程碑', '无里程碑')}
      <span class="muted small">${items.length} / ${d.items.filter((i) => i.kind === B.scope).length} 张卡</span>
    </div>
    ${chips ? `<div class="chips">${chips}<button class="btn small" data-baction="clear-filters">清除全部</button></div>` : ''}
    ${summary ? `<div class="board-summary">${summary}<span class="muted small">规则：加入→${esc(d.rules.default_status)} · 指派→${esc(d.rules.doing_status)} · 关联 PR→${esc(d.rules.review_status)} · 关闭/合并→${esc(d.rules.done_status)}</span></div>` : ''}
    <div id="board-flash" class="banner error hidden"></div>`;
  }
  function historyHtml() {
    const h = B.data.history || [];
    const line = (e) => {
      const what = e.kind === 'status' ? `状态 ${esc(e.from || '未分类')} → ${esc(e.to || '未分类')}${e.reason && e.reason !== 'manual' ? ` <span class="muted">(${esc(e.reason)})</span>` : ''}`
        : e.kind === 'priority' ? `优先级 ${esc(e.from || '无')} → ${esc(e.to || '无')}` : e.kind === 'iteration' ? `迭代 ${esc(e.from || '无')} → ${esc(e.to || '无')}`
        : e.kind === 'fields' ? `列设置：${esc((e.status_options || []).join(' / '))}` : e.kind === 'rules' ? '规则已更新' : esc(e.kind);
      return `<li><span class="muted">${ago(e.at)}</span> ${e.item ? `<code>${esc(e.item)}</code>` : ''} ${what} <span class="muted">${e.actor === 'rule' ? '自动' : '手动'}</span></li>`;
    };
    return `<div class="card board-history"><h3>最近变更<span class="sub">本地字段的手动与自动变更，最多保留 300 条</span></h3>${h.length ? `<ul class="checks">${h.map(line).join('')}</ul>` : empty('还没有变更')}</div>`;
  }

  // ------------------------------------------------------------ rendering: page
  function render() {
    const root = $(`#tab-${SCOPES[B.scope].tab} .work-board`);
    if (!root) return;
    if (B.error && !B.data) { root.innerHTML = `<div class="banner error"><span class="icon">⛔</span><div><div class="title">看板数据不可用</div><div>${esc(B.error)}</div></div><div class="banner-actions"><button class="btn small" data-baction="reload">重试</button></div></div>`; return; }
    if (!B.data) { root.innerHTML = `<div class="skeleton"><span class="spinner"></span>装配看板…</div>`; return; }
    if (B.data.storage_warning) B.error = B.data.storage_warning;
    const items = filtered();
    let html = '<div class="board-controls"><p class="board-local-note">GitHub 工作项由快照更新；看板列、备注与列设置仅保存在本浏览器。点击 Issue 打开右侧详情侧栏并配置本地 PAT 后，可由浏览器直连 GitHub 回写字段；点击 ↗ 跳转到 GitHub。</p>' + toolbarHtml(items);
    if (B.error) html += `<div class="banner warn"><span class="icon">▲</span><div>${esc(B.error)}</div></div>`;
    if (B.historyOpen) html += historyHtml();
    html += '</div>';
    // The page owns the shared chart/list header; keep the board itself full width.
    const controls = $(`#tab-${SCOPES[B.scope].tab} .open-board-controls`);
    if (controls) { controls.innerHTML = html; html = ''; }
    const cols = columns(items);
    html += `<div class="board ${B.prefs.equal ? 'equal' : ''}">${cols.map((c) => columnHtml(c, B.prefs.group)).join('')}</div>`;
    html += `<div class="muted small board-foot">数据：快照 ${ago(B.data.snapshot_generated_at)} 的 ${SCOPES[B.scope].name} + 本地字段（${B.scope === 'pr' ? B.data.counts.prs : B.data.counts.issues} 个，含最近 ${esc(String(B.data.rules.closed_window_days))} 天关闭的）。本地拖拽默认不改 GitHub；配置本地 PAT 后拖入/拖出完成列将询问是否同步开关 Issue。</div>`;
    // The page re-renders its mount point on every refresh, so scroll positions are
    // recorded as the reader scrolls and restored whenever the board is drawn again.
    root.innerHTML = html;
    root.querySelectorAll(SCROLLABLE).forEach((el) => {
      const pos = B.scroll.get(`${B.scope}:${scrollKey(el)}`);
      if (pos) [el.scrollLeft, el.scrollTop] = pos;
    });
    if (isOverlayOpen()) scheduleEmbeddedSync();
  }
  const SCROLLABLE = '.board, .board-controls, .bcol-body';
  const scrollKey = (el) => (el.classList.contains('bcol-body')
    ? 'column:' + el.parentElement.dataset.group + ':' + el.parentElement.dataset.key : el.classList.contains('board') ? 'board' : el.className);
  document.addEventListener('scroll', (ev) => {
    const el = ev.target;
    if (el.matches?.(SCROLLABLE) && el.closest('.work-board')) B.scroll.set(`${B.scope}:${scrollKey(el)}`, [el.scrollLeft, el.scrollTop]);
  }, true);

  // ------------------------------------------------------------ drawer
  function applyDrawerWidth(el = $('#drawer'), preferred = B.drawerWidth) {
    const applied = clampDrawerWidth(preferred);
    if (el && el.style) {
      el.style.setProperty('--drawer-width', `${applied}px`);
      const handle = el.querySelector?.('[data-drawer-resize]');
      if (handle) handle.setAttribute('aria-valuenow', String(applied));
    }
    return applied;
  }
  const drawerResizerHtml = (width = clampDrawerWidth(B.drawerWidth)) =>
    `<div class="drawer-resizer" data-drawer-resize role="separator" aria-orientation="vertical" aria-label="拖拽调整侧栏宽度（双击恢复默认宽度）" aria-valuemin="${DRAWER_MIN_WIDTH}" aria-valuemax="${DRAWER_MAX_WIDTH}" aria-valuenow="${width}" tabindex="0"${tip('拖拽调整侧栏宽度（双击恢复默认）')}></div>`;
  async function openDrawer(id) {
    B.drawer = id;
    if (!B.data || B.stale) {
      const el = $('#drawer');
      if (el) {
        el.classList.remove('hidden');
        const applied = applyDrawerWidth(el);
        ensureEmbeddedViewportListeners();
        syncEmbeddedOverlays({ forceDrawer: true });
        el.innerHTML = `${drawerResizerHtml(applied)}<div class="drawer-top"><div class="drawer-head"><span class="ktag">${esc(id)}</span><span class="grow"></span><button type="button" class="icon-btn drawer-close-btn" data-baction="close-drawer" aria-label="关闭侧栏"${tip('关闭')}>✕</button></div></div><div class="drawer-scroll"><div class="skeleton"><span class="spinner"></span>载入详情…</div></div>`;
      }
      await load();
      if (B.drawer !== id) return;
      if (!B.data) {
        if (el) {
          el.classList.remove('hidden');
          const applied = applyDrawerWidth(el);
          ensureEmbeddedViewportListeners();
          syncEmbeddedOverlays({ forceDrawer: true });
          el.innerHTML = `${drawerResizerHtml(applied)}<div class="drawer-top"><div class="drawer-head"><span class="ktag">${esc(id)}</span><span class="grow"></span><button type="button" class="icon-btn drawer-close-btn" data-baction="close-drawer" aria-label="关闭侧栏"${tip('关闭')}>✕</button></div></div><div class="drawer-scroll"><div class="banner error"><span class="icon">⛔</span><div><div class="title">无法加载详情</div><div>${esc(B.error || '看板数据不可用')}</div></div></div></div>`;
        }
        return;
      }
    } else {
      renderDrawer();
    }
    if (!B.details[id]) loadDetail(id);
    if (id.startsWith('issue:')) {
      if (getGhToken() && (!B.repoLabels || B.repoLabelsRepo !== B.data?.repo)) loadRepoLabels();
      if (!B.repoMilestones || B.repoMilestonesRepo !== B.data?.repo) loadRepoMilestones();
    }
  }
  function closeDrawer() {
    B.drawer = null;
    if (B.drawerResize) {
      try { B.drawerResize.handle?.releasePointerCapture?.(B.drawerResize.pointerId); } catch (e) { /* already released */ }
      B.drawerResize = null;
    }
    document.body?.classList?.remove('drawer-resizing');
    const el = $('#drawer');
    if (el) {
      el.classList.remove('resizing');
      el.classList.add('hidden');
      clearDrawerViewport(el);
      if (el.dataset) delete el.dataset.renderedId;
    }
    releaseEmbeddedViewportListenersIfIdle();
  }
  function renderDrawerRefsAndBody(i, d, det) {
    const refs = det && !det.error ? (det.cross_references || []) : [];
    const refsHtml = refs.length || i.linked.length
      ? `<ul class="checks">${refs.map((r) => `<li>${badge(r.kind === 'pr' ? 'PR' : 'Issue', 'info')} ${link(r.url, `#${r.number} ${esc(r.title || '')}`)} ${badge(r.state || '', r.state === 'merged' ? 'info' : r.state === 'open' ? 'good' : 'none')} <span class="muted">${ago(r.at)}</span></li>`).join('')}${!refs.length ? i.linked.map((l) => `<li>${badge(l.kind === 'issue' ? 'Issue' : 'PR', 'info')} ${l.url ? link(l.url, `#${l.number} ${esc(l.title || '')}`) : `#${l.number}`}</li>`).join('') : ''}</ul>`
      : '<div class="muted">没有交叉引用</div>';
    const bodyHtml = det
      ? (det.error ? `<div class="banner warn"><span class="icon">▲</span><div>正文不可用：${esc(det.error.message)}</div></div>` : `<div class="md">${markdown(det.body, d.repo)}</div>`)
      : '<div class="muted"><span class="spinner"></span>读取正文…</div>';
    return { refsHtml, bodyHtml };
  }
  async function loadDetail(id) {
    const [kind, num] = id.split(':');
    try { B.details[id] = await fetchJson(`/api/board/item/${kind}/${num}`); } catch (err) { B.details[id] = { error: { message: err.message } }; }
    if (B.drawer !== id) return;
    const i = byId()[id];
    const refsSlot = $('#drawer-refs-slot');
    const bodySlot = $('#drawer-body-slot');
    if (i && B.data && refsSlot && bodySlot) {
      const { refsHtml, bodyHtml } = renderDrawerRefsAndBody(i, B.data, B.details[id]);
      refsSlot.innerHTML = refsHtml;
      bodySlot.innerHTML = bodyHtml;
    } else {
      renderDrawer();
    }
  }
  function renderGhTokenDetailsHtml(tokenMode = getGhTokenMode()) {
    const hasToken = tokenMode !== 'none';
    const hasCustomTabs = Array.isArray(H.manifest?.()?.extensions) && H.manifest().extensions.length > 0;
    const statusLabel = tokenMode === 'memory'
      ? '（仅当前页内存生效，未写入 localStorage）'
      : tokenMode === 'local'
        ? '（已仅保存在本浏览器 localStorage，不上传服务端）'
        : '（未配置，仅存本浏览器，不上传服务端）';
    return `<details id="gh-token-details" class="gh-token-box"${hasToken ? '' : ' open'}>
      <summary>GitHub Token 设置 <span class="muted small">${statusLabel}</span></summary>
      <div class="gh-token-row">
        <input type="password" id="gh-token-input" placeholder="${hasToken ? '已配置 Token，输入新值可替换' : '粘贴 Fine-grained PAT（需 Issues: Read and write）'}" autocomplete="off">
        <button type="button" class="btn small" data-baction="gh-session-token"${tip('仅保存在当前页面内存中，不写入 localStorage，刷新或关闭标签页后自动清除')}>仅当前页使用</button>
        <button type="button" class="btn small" data-baction="gh-save-token"${tip('持久化保存在当前浏览器 localStorage，刷新后免重填；与同看板域名下其他页面共享 localStorage')}>保存</button>
        <button type="button" class="btn small" data-baction="gh-test-token">验证</button>
        ${hasToken ? '<button type="button" class="btn small danger" data-baction="gh-clear-token">清除</button>' : ''}
      </div>
      <div class="gh-token-warn">${hasCustomTabs ? '安全提示：当前看板已启用同源自定义静态站标签，且同看板域名下各仓库页面与扩展静态站共享浏览器 localStorage；推荐点「仅当前页使用」（仅存当前页内存），或使用仅限目标单仓 <code>Issues: Read and write</code> 最小权限的短期 Fine-grained PAT。' : '安全提示：Token 仅留在当前浏览器、绝不上传服务端；若选「保存」写入 localStorage，将与同一公开看板域名下其他仓库页及自定义静态站标签共享同源存储。建议优先点「仅当前页使用」，或仅授予目标单仓 <code>Issues: Read and write</code> 最小权限的短期 Fine-grained PAT。'}</div>
    </details>`;
  }
  function renderDrawer() {
    const el = $('#drawer'), i = byId()[B.drawer];
    if (!i) { closeDrawer(); return; }
    const d = B.data, det = B.details[i.id];
    const opts = (list, cur, none) => `<option value=""${cur ? '' : ' selected'}>${none}</option>${list.map((o) => `<option value="${esc(o.name)}"${o.name === cur ? ' selected' : ''}>${esc(o.label || o.name)}</option>`).join('')}`;
    const { refsHtml, bodyHtml } = renderDrawerRefsAndBody(i, d, det);
    const hist = (d.history || []).filter((e) => e.item === i.id).slice(0, 8);
    const prevScrollTop = el.dataset?.renderedId === i.id ? (el.querySelector?.('.drawer-scroll')?.scrollTop || 0) : 0;
    el.classList.remove('hidden');
    const appliedWidth = applyDrawerWidth(el);
    ensureEmbeddedViewportListeners();
    syncEmbeddedOverlays({ forceDrawer: true });
    el.innerHTML = `${drawerResizerHtml(appliedWidth)}
      <div class="drawer-top">
        <div class="drawer-head">${kindTag(i)} ${i.state === 'open' ? badge('open', 'good') : badge(i.merged ? 'merged' : 'closed', 'none')}<span class="grow"></span>${link(i.url, '在 GitHub 打开 ↗', ' class="drawer-gh-link"')}<button type="button" class="icon-btn drawer-close-btn" data-baction="close-drawer" aria-label="关闭侧栏"${tip('关闭')}>✕</button></div>
        <h2 class="drawer-title" title="${esc(i.title)}">${esc(i.title)}</h2>
      </div>
      <div class="drawer-scroll">
      <div class="drawer-meta">${esc(i.author_name || i.author || '')} 创建于 ${date(i.created_at)} · 更新 ${ago(i.updated_at)}${i.target_completion_date ? ` · 完成时间 ${esc(i.target_completion_date)}` : ''}${i.milestone ? ` · 里程碑 ${esc(i.milestone)}` : ''}${i.kind === 'pr' ? ` · <code>${esc(i.head || '')}</code> → <code>${esc(i.base || '')}</code>` : ''}</div>
      <div class="drawer-meta">${labelChips(i.labels)} ${i.assignee_names.length ? `负责人：${i.assignee_names.map(esc).join('、')}` : '<span class="muted">未指派</span>'}</div>
      <div class="field-grid">
        <label>状态（仅本地）<select data-dfield="status">${opts(d.fields.status.options, i.status, '未分类')}</select></label>
        <label>优先级（仅本地）<select data-dfield="priority">${opts((d.fields.priority.options || []).map((o) => ({ ...o, label: priorityOptLabel(o.name, o.label) })), i.priority, '无')}</select></label>
        <label>迭代（仅本地）<input data-dfield="iteration" list="iteration-list-d" value="${esc(i.iteration || '')}" placeholder="如 2026-W39"><datalist id="iteration-list-d">${(d.facets.iterations || []).map((x) => `<option value="${esc(x)}">`).join('')}</datalist></label>
        <label class="wide">备注（仅本地）<textarea data-dfield="note" rows="2" placeholder="只保存在本浏览器">${esc(i.note || '')}</textarea></label>
      </div>
      ${i.kind === 'issue' ? (() => {
        const tokenMode = getGhTokenMode();
        const aliasMap = d.aliases || {};
        const curAssignees = Array.isArray(i.assignees) ? i.assignees.filter(Boolean) : [];
        const curAssigneesText = curAssignees.join(', ');
        const curPriorityLabel = ghPriorityFromLabels(i.labels);
        const curNonPriorityLabels = (i.labels || []).map((l) => (typeof l === 'string' ? l : l?.name || '')).filter((nm) => nm && !isPriorityLabel(nm));
        const curLabelSet = new Set(curNonPriorityLabels.map((nm) => nm.toLowerCase()));
        const rawCatalog = currentLabelCatalog(d);
        const allLabelCandidates = [...new Set(rawCatalog)]
          .filter((nm) => nm && !isPriorityLabel(nm) && !curLabelSet.has(String(nm).toLowerCase()))
          .sort((a, b) => a.localeCompare(b));
        const priorityOptions = ['priority:P0', 'priority:P1', 'priority:P2', 'priority:P3'];
        const peopleCandidates = [...new Set([...(d.facets.assignees || []), ...(d.facets.authors || []), ...Object.keys(aliasMap), ...curAssignees])].filter(Boolean).sort((a, b) => a.localeCompare(b));
        const optText = (u) => (aliasMap[u] && aliasMap[u] !== u ? `${aliasMap[u]} (${u})` : u);
        const initialStateVal = i.state === 'open'
          ? 'open'
          : (i.state_reason === 'not_planned' ? 'closed:not_planned' : i.state_reason === 'completed' ? 'closed:completed' : 'closed:unknown');
        const openMilestones = B.repoMilestonesRepo === d.repo ? (B.repoMilestones || []) : [];
        const msSelect = buildMilestoneSelectHtml(i.milestone || '', openMilestones);
        return `<div class="gh-sync-box" data-gh-sync-panel>
          <div class="gh-sync-head"><strong>同步到 GitHub Issue</strong><span class="muted small">浏览器直连 GitHub 回写（控制面不保存 Token）</span></div>
          <div class="field-grid">
            <label>状态<select data-ghfield="state" data-initial-state="${esc(initialStateVal)}" data-touched="0">
              ${initialStateVal === 'closed:unknown' ? '<option value="closed:unknown" selected>已关闭（原因未知）</option>' : ''}
              <option value="open"${initialStateVal === 'open' ? ' selected' : ''}>开放 (open)</option>
              <option value="closed:completed"${initialStateVal === 'closed:completed' ? ' selected' : ''}>已关闭 · 已完成 (completed)</option>
              <option value="closed:not_planned"${initialStateVal === 'closed:not_planned' ? ' selected' : ''}>已关闭 · 不计划 (not_planned)</option>
            </select></label>
            <label>完成时间<input type="date" data-ghfield="due" value="${esc(i.target_completion_date || '')}"></label>
            <label>优先级<select data-ghfield="priority" data-initial-priority="${esc(curPriorityLabel)}" data-touched="0"><option value=""${curPriorityLabel ? '' : ' selected'}>（无）</option>${priorityOptions.map((p) => `<option value="${p}"${curPriorityLabel.toLowerCase() === p.toLowerCase() ? ' selected' : ''}>${p}</option>`).join('')}</select></label>
            <label>里程碑<select data-ghfield="milestone" data-initial-milestone="${esc(msSelect.initialVal)}" data-touched="0">${msSelect.options}</select></label>
            <label>快捷添加指派人<select data-ghfield="assignee-pick"><option value="">+ 选择指派人…</option>${peopleCandidates.map((u) => `<option value="${esc(u)}">${esc(optText(u))}</option>`).join('')}</select></label>
            <label>指派人（多个用逗号分隔，留空=未指派）<input type="text" data-ghfield="assignees" value="${esc(curAssigneesText)}" placeholder="如 alice, bob"></label>
          </div>
          <div class="gh-labels-editor">
            <div class="gh-labels-head"><span>标签（不含优先级）</span><span class="gh-labels-tools"><select data-ghfield="label-pick"><option value="">+ 添加标签…</option>${allLabelCandidates.map((nm) => `<option value="${esc(nm)}">${esc(nm)}</option>`).join('')}</select><button type="button" class="btn small" data-baction="gh-refresh-labels" aria-label="从 GitHub 拉取仓库最新完整标签目录"${tip('从 GitHub 拉取仓库最新完整标签目录')}>↻</button></span></div>
            <div id="gh-labels-list" class="gh-labels-list">${curNonPriorityLabels.length ? curNonPriorityLabels.map(ghLabelPillHtml).join('') : '<span class="muted small" data-gh-labels-empty>无其他标签</span>'}</div>
          </div>
          <div class="gh-sync-actions">
            <button type="button" class="btn small primary" data-baction="gh-sync-issue">同步到 GitHub</button>
            <span id="gh-sync-status" class="gh-sync-msg"></span>
          </div>
          ${renderGhTokenDetailsHtml(tokenMode)}
        </div>`;
      })() : ''}
      ${i.status_by && i.status_by !== 'manual' ? `<div class="muted small">状态由规则设置（${esc(i.status_by)}）；手动改动后规则不再降级它。</div>` : ''}
      <h4>关联</h4>
      <div id="drawer-refs-slot">${refsHtml}</div>
      <h4>正文</h4>
      <div id="drawer-body-slot">${bodyHtml}</div>
      ${hist.length ? `<h4>本卡变更</h4><ul class="checks">${hist.map((e) => `<li><span class="muted">${ago(e.at)}</span> ${esc(e.kind)} ${esc(e.from || '—')} → ${esc(e.to || '—')} <span class="muted">${e.actor === 'rule' ? '自动' : '手动'}</span></li>`).join('')}</ul>` : ''}
      </div>`;
    if (el.dataset) el.dataset.renderedId = i.id;
    const nextScroll = el.querySelector?.('.drawer-scroll');
    if (nextScroll) nextScroll.scrollTop = prevScrollTop;
  }
  /** Minimal markdown: headings, lists, fenced/inline code, links, bold, #123 references. Input is escaped first. */
  function markdown(text, repo) {
    const lines = esc((text || '').replace(/<!--[\s\S]*?-->/g, '')).split('\n');
    const out = []; let code = false, list = false;
    const inline = (s) => s
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
      .replace(/(^|[^"'>=\]])(https?:\/\/[^\s<]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>')
      .replace(/(^|[\s(（])#(\d+)\b/g, `$1<a href="https://github.com/${repo}/issues/$2" target="_blank" rel="noopener">#$2</a>`);
    for (const raw of lines) {
      if (raw.startsWith('```')) { if (list) { out.push('</ul>'); list = false; } out.push(code ? '</pre>' : '<pre>'); code = !code; continue; }
      if (code) { out.push(raw); continue; }
      const h = raw.match(/^(#{1,4})\s+(.*)$/);
      if (h) { if (list) { out.push('</ul>'); list = false; } const lv = Math.min(h[1].length + 2, 6); out.push(`<h${lv}>${inline(h[2])}</h${lv}>`); continue; }
      const li = raw.match(/^\s*(?:[-*]|\d+\.)\s+(.*)$/);
      if (li) { if (!list) { out.push('<ul>'); list = true; } out.push(`<li>${inline(li[1])}</li>`); continue; }
      if (list) { out.push('</ul>'); list = false; }
      if (raw.trim()) out.push(`<p>${inline(raw)}</p>`);
    }
    if (list) out.push('</ul>');
    if (code) out.push('</pre>');
    return out.join('\n') || '<p class="muted">（无正文）</p>';
  }

  // ------------------------------------------------------------ settings dialog
  function openSettings() {
    const d = B.data, dlg = $('#board-settings');
    if (!d || !dlg) return;
    const colors = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'];
    const row = (o) => `<tr data-orig="${esc(o.name)}"><td><input name="name" value="${esc(o.name)}" required maxlength="40"></td>
      <td><select name="color">${colors.map((c) => `<option value="${c}"${o.color === c ? ' selected' : ''} style="color:var(--${c})">${c}</option>`).join('')}</select></td>
      <td><input name="limit" type="number" min="0" value="${o.limit ?? ''}" placeholder="无" size="4"></td>
      <td><input name="description" value="${esc(o.description || '')}" maxlength="120" placeholder="说明"></td>
      <td class="row-actions"><button type="button" data-srow="up">↑</button><button type="button" data-srow="down">↓</button><button type="button" data-srow="del" class="danger">删除</button></td></tr>`;
    const statusSel = (key) => `<select name="${key}">${['', ...d.fields.status.options.map((o) => o.name)].map((nm) => `<option value="${esc(nm)}"${d.rules[key] === nm ? ' selected' : ''}>${nm || '（不启用）'}</option>`).join('')}</select>`;
    dlg.innerHTML = `<form method="dialog" id="settings-form">
      <div class="dlg-head"><h3>看板列与规则</h3><span class="muted">只保存在本浏览器，不共享给其他成员</span></div>
      <section><h4>状态列 <span class="muted small">顺序即看板顺序；WIP 上限按开放卡计</span></h4>
        <table class="settings-table"><thead><tr><th>名称</th><th>颜色</th><th>WIP 上限</th><th>说明</th><th></th></tr></thead><tbody id="status-rows">${d.fields.status.options.map(row).join('')}</tbody></table>
        <button type="button" class="btn small" data-baction="add-status">添加列</button></section>
      <section><h4>自动化规则 <span class="muted small">根据快照更新本浏览器中的状态</span></h4>
        <div class="rules-grid">
          <label>加入看板时 → ${statusSel('default_status')}</label>
          <label><input type="checkbox" name="assigned_to_doing" ${d.rules.assigned_to_doing ? 'checked' : ''}> Issue 被指派 → ${statusSel('doing_status')}</label>
          <label><input type="checkbox" name="linked_pr_to_review" ${d.rules.linked_pr_to_review ? 'checked' : ''}> 出现开放的关联 PR → ${statusSel('review_status')}</label>
          <label><input type="checkbox" name="closed_to_done" ${d.rules.closed_to_done ? 'checked' : ''}> 关闭 / 合并 → ${statusSel('done_status')}</label>
          <label><input type="checkbox" name="reopened_to_default" ${d.rules.reopened_to_default ? 'checked' : ''}> 重新打开 → 回到「加入」列</label>
          <label><input type="checkbox" name="include_prs" ${d.rules.include_prs ? 'checked' : ''}> PR 也作为卡片</label>
          <label>保留最近 <input type="number" name="closed_window_days" min="1" max="365" value="${d.rules.closed_window_days}" size="4"> 天内关闭的卡</label>
        </div></section>
      <section><h4>迭代 <span class="muted small">每行一个，作为迭代字段的候选</span></h4><textarea name="iterations" rows="3">${esc((d.fields.iterations || []).join('\n'))}</textarea></section>
      <section><h4>成员别名 <span class="muted small">GitHub 登录名 → 显示名，只影响本地显示</span></h4>
        <table class="settings-table"><thead><tr><th>登录名</th><th>显示名</th><th></th></tr></thead><tbody id="alias-rows">${Object.entries(d.aliases || {}).map(([l, a]) => `<tr><td><input name="alias-login" value="${esc(l)}"></td><td><input name="alias-name" value="${esc(a)}"></td><td class="row-actions"><button type="button" data-srow="del" class="danger">删除</button></td></tr>`).join('')}</tbody></table>
        <button type="button" class="btn small" data-baction="add-alias">添加别名</button></section>
      <div id="settings-error" class="banner error hidden"></div>
      <footer><button type="button" class="btn" data-baction="cancel-settings">取消</button><button type="submit" class="btn primary">保存</button></footer>
    </form>`;
    if (dlg.dataset && dlg.dataset.vpCloseBound !== '1') {
      dlg.dataset.vpCloseBound = '1';
      dlg.addEventListener?.('close', onSettingsDialogClose);
    }
    ensureEmbeddedViewportListeners();
    syncEmbeddedOverlays({ forceDialog: true });
    dlg.showModal();
    syncEmbeddedOverlays({ forceDialog: true });
  }
  async function saveSettings(form) {
    const d = B.data;
    const status_options = [...form.querySelectorAll('#status-rows tr')].map((tr) => ({
      name: tr.querySelector('[name=name]').value, color: tr.querySelector('[name=color]').value,
      limit: tr.querySelector('[name=limit]').value === '' ? null : Number(tr.querySelector('[name=limit]').value),
      description: tr.querySelector('[name=description]').value, rename_from: tr.dataset.orig || null,
    }));
    const rules = {};
    ['default_status', 'doing_status', 'review_status', 'done_status'].forEach((k) => { rules[k] = form.querySelector(`[name=${k}]`).value; });
    ['assigned_to_doing', 'linked_pr_to_review', 'closed_to_done', 'reopened_to_default', 'include_prs'].forEach((k) => { rules[k] = form.querySelector(`[name=${k}]`).checked; });
    rules.closed_window_days = Number(form.querySelector('[name=closed_window_days]').value) || 30;
    // A renamed column keeps its rule bindings: map old → new names before sending.
    const renames = Object.fromEntries(status_options.filter((o) => o.rename_from && o.rename_from !== o.name).map((o) => [o.rename_from, o.name]));
    ['default_status', 'doing_status', 'review_status', 'done_status'].forEach((k) => { if (renames[rules[k]]) rules[k] = renames[rules[k]]; });
    const iterations = form.querySelector('[name=iterations]').value.split('\n').map((s) => s.trim()).filter(Boolean);
    const errBox = form.querySelector('#settings-error');
    try {
      await post('/api/board/fields', { status_options, rules, iterations });
      const wanted = {};
      form.querySelectorAll('#alias-rows tr').forEach((tr) => { const l = tr.querySelector('[name=alias-login]').value.trim(), a = tr.querySelector('[name=alias-name]').value.trim(); if (l) wanted[l] = a; });
      for (const [l, a] of Object.entries(wanted)) if ((d.aliases || {})[l] !== a) await post('/api/board/aliases', { login: l, alias: a || null });
      for (const l of Object.keys(d.aliases || {})) if (!(l in wanted)) await post('/api/board/aliases', { login: l, alias: null });
      $('#board-settings').close();
      onSettingsDialogClose();
    } catch (err) {
      errBox.textContent = err.message; errBox.classList.remove('hidden');
    }
  }

  // ------------------------------------------------------------ drag & drop
  function clearDropMarks() { document.querySelectorAll('.bcol.drop-target').forEach((c) => c.classList.remove('drop-target')); document.querySelectorAll('.drop-line').forEach((l) => l.remove()); }
  document.addEventListener('dragstart', (ev) => {
    const card = ev.target.closest?.('.bcard[draggable="true"]');
    if (!card) return;
    B.drag = { id: card.dataset.id, before: null, after: null, col: null };
    ev.dataTransfer.effectAllowed = 'move';
    try { ev.dataTransfer.setData('text/plain', card.dataset.id); } catch (e) { /* older engines */ }
    card.classList.add('dragging');
  });
  document.addEventListener('dragend', (ev) => { ev.target.closest?.('.bcard')?.classList.remove('dragging'); clearDropMarks(); B.drag = null; B.lastDragEndAt = Date.now(); });
  document.addEventListener('dragover', (ev) => {
    if (!B.drag) return;
    const col = ev.target.closest?.('.bcol');
    if (!col || col.classList.contains('readonly')) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'move';
    clearDropMarks();
    col.classList.add('drop-target');
    const over = ev.target.closest('.bcard');
    const line = document.createElement('div'); line.className = 'drop-line';
    B.drag.col = col.dataset.key; B.drag.before = null; B.drag.after = null;
    if (over && over.dataset.id !== B.drag.id) {
      const r = over.getBoundingClientRect();
      if (ev.clientY < r.top + r.height / 2) { over.before(line); B.drag.before = over.dataset.id; }
      else { over.after(line); B.drag.after = over.dataset.id; }
    } else if (!over) {
      const body = col.querySelector('.bcol-body');
      const cards = [...body.querySelectorAll('.bcard')].filter((c) => c.dataset.id !== B.drag.id);
      const last = cards[cards.length - 1];
      if (last) { last.after(line); B.drag.after = last.dataset.id; } else body.prepend(line);
    }
  });
  document.addEventListener('drop', (ev) => {
    if (!B.drag) return;
    const col = ev.target.closest?.('.bcol');
    if (!col || col.classList.contains('readonly')) return;
    ev.preventDefault();
    const { id, before, after } = B.drag, key = col.dataset.key, group = col.dataset.group;
    clearDropMarks();
    B.drag = null;
    B.lastDragEndAt = Date.now();
    const value = key === NONE ? null : key;
    if (group === 'status') {
      const item = byId()[id];
      const doneStatus = B.data?.rules?.done_status || '已完成';
      mutate(() => post('/api/board/move', { id, status: value, before, after }));
      if (item && item.kind === 'issue' && getGhToken()) {
        if (value === doneStatus && item.state === 'open') {
          if (window.confirm(`是否同步关闭 GitHub Issue #${item.number}？\n\n确定：关闭 GitHub Issue 并移入「${doneStatus}」\n取消：仅移动本地看板列，不改动 GitHub`)) {
            syncIssueStateToGitHub(item, 'closed');
          }
        } else if (value && value !== doneStatus && item.state === 'closed') {
          if (window.confirm(`是否同步重新打开 GitHub Issue #${item.number}？\n\n确定：重新打开 GitHub Issue 并移入「${value}」\n取消：仅移动本地看板列，不改动 GitHub`)) {
            syncIssueStateToGitHub(item, 'open');
          }
        }
      }
    }
    else if (group === 'priority') mutate(() => post(`/api/board/items/${id}`, { priority: value }));
    else if (group === 'iteration') mutate(() => post(`/api/board/items/${id}`, { iteration: value }));
  });

  // ------------------------------------------------------------ events
  document.addEventListener('click', (ev) => {
    const t = ev.target && ev.target.nodeType === 3 ? ev.target.parentElement : ev.target;
    if (!t || typeof t.closest !== 'function') return;
    const open = t.closest('[data-open]');
    if (open) { ev.preventDefault(); void openDrawer(open.dataset.open); return; }
    const seg = t.closest('[data-bpref] button');
    if (seg) { const pref = seg.closest('[data-bpref]').dataset.bpref; B.prefs[pref] = seg.dataset.val; savePrefs(); render(); return; }
    const clear = t.closest('[data-bclear]');
    if (clear) { B.prefs.filters[clear.dataset.bclear] = ''; savePrefs(); render(); return; }
    const rowBtn = t.closest('[data-srow]');
    if (rowBtn) {
      const tr = rowBtn.closest('tr'), op = rowBtn.dataset.srow;
      if (op === 'del') tr.remove(); else if (op === 'up' && tr.previousElementSibling) tr.previousElementSibling.before(tr); else if (op === 'down' && tr.nextElementSibling) tr.nextElementSibling.after(tr);
      if (isOverlayOpen()) scheduleEmbeddedSync();
      return;
    }
    const rmLabel = t.closest('[data-gh-rm-label]');
    if (rmLabel) {
      rmLabel.closest('[data-gh-label-val]')?.remove();
      const listEl = $('#gh-labels-list');
      if (listEl && !listEl.querySelector('[data-gh-label-val]')) {
        listEl.innerHTML = '<span class="muted small" data-gh-labels-empty>无其他标签</span>';
      }
      syncLabelPickerOptions();
      return;
    }
    const act = t.closest('[data-baction]');
    if (!act) {
      if (ev.defaultPrevented || (typeof ev.button === 'number' && ev.button !== 0) || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      if (t.closest('a, button, input, select, textarea, label, summary')) return;
      const selText = typeof window !== 'undefined' ? String(window.getSelection?.() || '').trim() : '';
      if (selText) return;
      const rowOpen = t.closest('[data-row-open]');
      if (rowOpen) { void openDrawer(rowOpen.dataset.rowOpen); return; }
      if (!B.drag && Date.now() - (B.lastDragEndAt || 0) > 250) {
        const cardOpen = t.closest('.bcard[data-id]');
        if (cardOpen) { void openDrawer(cardOpen.dataset.id); return; }
      }
      return;
    }
    const a = act.dataset.baction;
    if (a === 'reload') load();
    else if (a === 'history') { B.historyOpen = !B.historyOpen; render(); }
    else if (a === 'settings') openSettings();
    else if (a === 'clear-filters') {
      Object.keys(B.prefs.filters).forEach((k) => { B.prefs.filters[k] = ''; });
      savePrefs();
      const tab = B.scope === 'issue' ? 'issues' : 'prs';
      if (H.ageFilter && H.ageFilter()[tab] != null) H.setAgeFilter(tab, null); else render();
    }
    else if (a === 'close-drawer') closeDrawer();
    else if (a === 'cancel-settings') { $('#board-settings').close(); onSettingsDialogClose(); }
    else if (a === 'add-status') { $('#status-rows').insertAdjacentHTML('beforeend', `<tr data-orig=""><td><input name="name" placeholder="新列" required maxlength="40"></td><td><select name="color">${['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'].map((c) => `<option value="${c}">${c}</option>`).join('')}</select></td><td><input name="limit" type="number" min="0" placeholder="无" size="4"></td><td><input name="description" placeholder="说明"></td><td class="row-actions"><button type="button" data-srow="up">↑</button><button type="button" data-srow="down">↓</button><button type="button" data-srow="del" class="danger">删除</button></td></tr>`); if (isOverlayOpen()) scheduleEmbeddedSync(); }
    else if (a === 'add-alias') { $('#alias-rows').insertAdjacentHTML('beforeend', '<tr><td><input name="alias-login" placeholder="login"></td><td><input name="alias-name" placeholder="显示名"></td><td class="row-actions"><button type="button" data-srow="del" class="danger">删除</button></td></tr>'); if (isOverlayOpen()) scheduleEmbeddedSync(); }
    else if (a === 'gh-sync-issue') void syncIssueToGitHub();
    else if (a === 'gh-refresh-labels') {
      void loadRepoLabels({ force: true });
      if (!B.repoMilestones || B.repoMilestonesRepo !== B.data?.repo) void loadRepoMilestones({ force: true });
    }
    else if (a === 'gh-save-token') {
      const val = ($('#gh-token-input')?.value || '').trim();
      if (!val) { setGhStatus('请输入 Token 后再保存。', 'err'); return; }
      setGhToken(val, { mode: 'local' });
      const tokenBox = $('#gh-token-details');
      if (tokenBox) tokenBox.outerHTML = renderGhTokenDetailsHtml('local');
      else renderDrawer();
      setGhStatus('✓ Token 已仅保存在本浏览器（不会上传至服务端）。', 'ok');
      void loadRepoLabels({ force: true, silent: true });
      void loadRepoMilestones({ force: true });
    } else if (a === 'gh-session-token') {
      const val = ($('#gh-token-input')?.value || '').trim();
      if (!val) { setGhStatus('请输入 Token 后再启用当前页使用。', 'err'); return; }
      setGhToken(val, { mode: 'memory' });
      const tokenBox = $('#gh-token-details');
      if (tokenBox) tokenBox.outerHTML = renderGhTokenDetailsHtml('memory');
      else renderDrawer();
      setGhStatus('✓ Token 仅保存在当前页面内存（未写入 localStorage，刷新或关闭即清除）。', 'ok');
      void loadRepoLabels({ force: true, silent: true });
      void loadRepoMilestones({ force: true });
    } else if (a === 'gh-clear-token') {
      setGhToken('');
      const tokenBox = $('#gh-token-details');
      if (tokenBox) tokenBox.outerHTML = renderGhTokenDetailsHtml('none');
      else renderDrawer();
      setGhStatus('已清除本浏览器保存的 Token。');
    } else if (a === 'gh-test-token') {
      const token = ($('#gh-token-input')?.value || '').trim() || getGhToken();
      if (!token) { setGhStatus('请先输入或保存 Token。', 'err'); return; }
      setGhStatus('正在验证 Token…');
      ghApiJson(`${GH_API_PREFIX}user`, token)
        .then((u) => setGhStatus(`✓ 验证成功：当前认证账号 @${u.login}`, 'ok'))
        .catch((err) => setGhStatus(`验证失败：${err.message}`, 'err'));
    }
  });
  document.addEventListener('input', (ev) => {
    const el = ev.target;
    if (el.matches?.('[data-bfilter]')) {
      B.prefs.filters[el.dataset.bfilter] = el.value; savePrefs();
      const pos = el.selectionStart; render();
      const again = document.querySelector(`[data-bfilter="${el.dataset.bfilter}"]`);
      if (again && again.tagName === 'INPUT') { again.focus(); try { again.setSelectionRange(pos, pos); } catch (e) { /* n/a */ } }
    } else if (el.matches?.('[data-bpref="equal"]')) { B.prefs.equal = el.checked; savePrefs(); render(); }
  });
  document.addEventListener('change', (ev) => {
    const el = ev.target;
    if (el.matches?.('[data-dfield]') && B.drawer) {
      const field = el.dataset.dfield, value = el.value === '' ? null : el.value;
      mutate(() => post(`/api/board/items/${B.drawer}`, { [field]: value }));
    } else if (el.matches?.('[data-ghfield="state"]')) {
      el.dataset.touched = '1';
    } else if (el.matches?.('[data-ghfield="priority"]')) {
      el.dataset.touched = '1';
    } else if (el.matches?.('[data-ghfield="milestone"]')) {
      el.dataset.touched = '1';
    } else if (el.matches?.('[data-ghfield="assignee-pick"]')) {
      const picked = (el.value || '').trim();
      const input = document.querySelector('[data-ghfield="assignees"]');
      if (picked && input) {
        const cur = parseAssigneesInput(input.value);
        const list = cur.logins.slice();
        if (!list.some((u) => u.toLowerCase() === picked.toLowerCase())) list.push(picked);
        input.value = list.join(', ');
      }
      el.value = '';
    } else if (el.matches?.('[data-ghfield="label-pick"]')) {
      const name = el.value;
      if (name) {
        const listEl = $('#gh-labels-list');
        if (listEl) {
          const exists = [...listEl.querySelectorAll('[data-gh-label-val]')].some((x) => x.dataset.ghLabelVal.toLowerCase() === name.toLowerCase());
          if (!exists) {
            listEl.querySelector('[data-gh-labels-empty]')?.remove();
            listEl.insertAdjacentHTML('beforeend', ghLabelPillHtml(name));
          }
        }
      }
      el.value = '';
      syncLabelPickerOptions();
    }
  });
  document.addEventListener('submit', (ev) => {
    if (ev.target.id === 'settings-form') { ev.preventDefault(); saveSettings(ev.target); }
  });
  document.addEventListener('pointerdown', (ev) => {
    const t = ev.target && ev.target.nodeType === 3 ? ev.target.parentElement : ev.target;
    const handle = t?.closest?.('[data-drawer-resize]');
    if (!handle || (typeof ev.button === 'number' && ev.button !== 0)) return;
    const drawer = $('#drawer');
    if (!drawer || drawer.classList.contains('hidden')) return;
    ev.preventDefault();
    const rectWidth = drawer.getBoundingClientRect?.().width;
    const startWidth = Number.isFinite(rectWidth) && rectWidth > 0 ? rectWidth : clampDrawerWidth(B.drawerWidth);
    B.drawerResize = {
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startWidth,
      lastApplied: startWidth,
      moved: false,
      handle,
    };
    drawer.classList.add('resizing');
    document.body?.classList?.add('drawer-resizing');
    $('#tooltip')?.classList?.add('hidden');
    try { handle.setPointerCapture?.(ev.pointerId); } catch (e) { /* synthetic pointer */ }
  });
  function finishDrawerResize(ev) {
    if (!B.drawerResize) return;
    if (ev && B.drawerResize.pointerId != null && ev.pointerId != null && ev.pointerId !== B.drawerResize.pointerId) return;
    const { handle, pointerId, moved } = B.drawerResize;
    B.drawerResize = null;
    try { handle?.releasePointerCapture?.(pointerId); } catch (e) { /* already released */ }
    $('#drawer')?.classList?.remove('resizing');
    document.body?.classList?.remove('drawer-resizing');
    if (moved) {
      B.drawerWidth = saveDrawerWidth(B.drawerWidth);
      applyDrawerWidth($('#drawer'), B.drawerWidth);
    }
  }
  window.addEventListener?.('pointermove', (ev) => {
    if (!B.drawerResize) return;
    if (B.drawerResize.pointerId != null && ev.pointerId != null && ev.pointerId !== B.drawerResize.pointerId) return;
    const next = clampDrawerWidth(B.drawerResize.startWidth + (B.drawerResize.startX - ev.clientX));
    if (next !== B.drawerResize.lastApplied) {
      B.drawerResize.moved = true;
      B.drawerResize.lastApplied = next;
      B.drawerWidth = next;
      applyDrawerWidth($('#drawer'), next);
    }
  });
  window.addEventListener?.('pointerup', finishDrawerResize);
  window.addEventListener?.('pointercancel', finishDrawerResize);
  window.addEventListener?.('resize', () => {
    if (B.drawer) applyDrawerWidth();
    if (isOverlayOpen()) scheduleEmbeddedSync();
  });
  window.addEventListener?.('pagehide', () => {
    clearDrawerViewport($('#drawer'));
    clearSettingsViewport($('#board-settings'));
    teardownEmbeddedViewportListeners();
  });
  document.addEventListener('dblclick', (ev) => {
    const t = ev.target && ev.target.nodeType === 3 ? ev.target.parentElement : ev.target;
    if (!t?.closest?.('[data-drawer-resize]')) return;
    B.drawerWidth = saveDrawerWidth(DRAWER_DEFAULT_WIDTH);
    applyDrawerWidth($('#drawer'), B.drawerWidth);
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && B.drawer) { closeDrawer(); return; }
    const t = ev.target && ev.target.nodeType === 3 ? ev.target.parentElement : ev.target;
    if (!t?.closest?.('[data-drawer-resize]')) return;
    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
      ev.preventDefault();
      const cur = clampDrawerWidth(B.drawerWidth);
      const next = clampDrawerWidth(cur + (ev.key === 'ArrowLeft' ? 32 : -32));
      if (next !== cur) {
        B.drawerWidth = saveDrawerWidth(next);
        applyDrawerWidth($('#drawer'), B.drawerWidth);
      }
    } else if (ev.key === 'Home' || ev.key === '0') {
      ev.preventDefault();
      B.drawerWidth = saveDrawerWidth(DRAWER_DEFAULT_WIDTH);
      applyDrawerWidth($('#drawer'), B.drawerWidth);
    }
  });
  // Wheel over column headings / gutters scrolls the board horizontally (columns scroll vertically themselves).
  document.addEventListener('wheel', (ev) => {
    const board = ev.target.closest?.('.board');
    if (!board) return;
    const body = ev.target.closest('.bcol-body');
    if (body && body.scrollHeight > body.clientHeight) return;
    if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) { board.scrollLeft += ev.deltaY; ev.preventDefault(); }
  }, { passive: false });

  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('[data-local-export]')) return;
    const blob = new Blob([window.GSBLocalBoard.export()], { type: 'application/json' }), url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = 'board-fields.json'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  document.addEventListener('change', async (ev) => {
    if (!ev.target.matches('[data-local-import]')) return;
    try { const file = ev.target.files[0]; if (!file) return; if (file.size > 5 * 1024 * 1024) throw Error('导入文件超过 5 MiB'); window.GSBLocalBoard.import(await file.text()); await load(); }
    catch (err) { flash('导入失败：' + err.message); }
  });
  // Issue and PR pages call this when their list switches to the board.
  function mount(scope) {
    if (!SCOPES[scope]) return;
    B.scope = scope;
    if (!B.data || B.stale) {
      const snap = H.snapshot();
      if (snap) {
        B.snapshotAt = snap.generated_at;
        load();
      } else {
        render();
      }
    } else {
      render();
    }
  }
  window.GSBBoard = {
    onSnapshot,
    load,
    render,
    mount,
    openDrawer,
    closeDrawer,
    openSettings,
    _drawer: {
      DRAWER_WIDTH_KEY,
      DRAWER_DEFAULT_WIDTH,
      DRAWER_MIN_WIDTH,
      DRAWER_MAX_WIDTH,
      clampDrawerWidth,
      loadDrawerWidth,
      saveDrawerWidth,
      getEmbeddedFrameContext,
      computeEmbeddedViewportRect,
      computeEmbeddedDialogRect,
      syncEmbeddedOverlays,
      isEmbeddedViewportBound: () => embeddedVp.bound,
    },
    _gh: {
      GH_TOKEN_KEY,
      isPriorityLabel,
      ghPriorityFromLabels,
      parseCompletionDateFromBody,
      upsertCompletionDateInBody,
      parseAssigneesInput,
      mergeAssigneesAgainstLatest,
      mergeLabelsAgainstLatest,
      ghApiJson,
      buildMilestoneSelectHtml,
    },
  };
  if (H.snapshot()) onSnapshot(H.snapshot());
})();
