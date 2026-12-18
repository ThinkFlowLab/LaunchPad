/* Browser-local custom fields and synced GitHub Issue overlay.
 * GitHub snapshots remain shared and read-only; user PATs are never stored here or exported. */
(() => {
  'use strict';
  let snapshot, manifestDoc, state, key, syncKey, synced = {}, storageWarning = '';
  let boardData = null, boardDataVersion = null, boardInFlight = null;
  let detailsData = null, detailsDataVersion = null, detailsInFlight = null;
  const FETCH_TIMEOUT_MS = 20000;
  const MAX_SYNCED_BODY_CHARS = 50000;
  const SYNCED_FIELDS = ['target_completion_date', 'assignees', 'labels', 'state', 'state_reason', 'closed_at', 'milestone', 'updated_at', 'body'];
  const LEGACY_PRIORITY = { 'bug/p0': 'P0', 'bug/p1': 'P1', 'priority/major': 'P1', 'bug/p2': 'P2', 'bug/p3': 'P3' };
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const itemId = /^(issue|pr):\d+$/;
  const text = (value, max) => (value == null ? null : String(value).trim().slice(0, max) || null);
  const now = () => new Date().toISOString();
  const base = () => ({ version: 1, repo: snapshot.repo, fields: clone(boardData.fields), rules: clone(boardData.rules), items: {}, aliases: {}, history: [] });

  function priorityFromLabels(labels) {
    const found = new Set();
    for (const l of labels || []) {
      const name = (typeof l === 'string' ? l : l?.name) || '';
      const low = name.toLowerCase();
      if (/^priority:p[0-3]$/.test(low)) found.add('P' + low.slice(-1));
      else if (LEGACY_PRIORITY[low]) found.add(LEGACY_PRIORITY[low]);
    }
    for (const p of ['P0', 'P1', 'P2', 'P3']) if (found.has(p)) return p;
    return null;
  }

  function manifestRef() {
    return manifestDoc || (typeof window !== 'undefined' ? window.GSB?.manifest?.() : null) || null;
  }
  function boardDigest() {
    const m = manifestRef();
    const raw = m?.board_etag || m?.assets?.['board.json'] || '';
    return typeof raw === 'string' ? raw.trim() : '';
  }
  function detailsDigest() {
    const m = manifestRef();
    const raw = m?.details_etag || m?.assets?.['details.json'] || '';
    return typeof raw === 'string' ? raw.trim() : '';
  }
  async function fetchSidecarJson(basePath, digest) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const url = digest ? `${basePath}?v=${encodeURIComponent(digest)}` : basePath;
      const cache = digest ? 'default' : 'no-cache';
      const res = await fetch(url, { cache, signal: ctrl.signal });
      if (!res.ok) throw Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }
  function saveSynced() {
    if (!syncKey) return;
    try {
      localStorage.setItem(syncKey, JSON.stringify(synced));
    } catch (e) {
      // Quota fallback: drop cached bodies first so structured synced metadata still persists.
      try {
        const slim = {};
        for (const [id, ov] of Object.entries(synced)) {
          if (!ov || typeof ov !== 'object') continue;
          const copy = { ...ov };
          delete copy.body;
          slim[id] = copy;
        }
        localStorage.setItem(syncKey, JSON.stringify(slim));
      } catch (e2) { /* storage unavailable */ }
    }
  }
  function loadSynced() {
    synced = {};
    if (!syncKey) return;
    try {
      const raw = JSON.parse(localStorage.getItem(syncKey) || '{}');
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) synced = raw;
    } catch (e) { synced = {}; }
  }
  function ensureState() {
    if (state || !snapshot || !boardData) return;
    try { state = validate(JSON.parse(localStorage.getItem(key) || 'null')); } catch (e) { state = base(); }
  }
  async function ensureBoardData() {
    if (!snapshot) throw Error('快照尚未加载');
    if (snapshot.board) {
      boardData = snapshot.board;
      boardDataVersion = snapshot.generated_at || '';
      ensureState();
      return boardData;
    }
    const digest = boardDigest();
    const version = digest || snapshot.generated_at || '';
    if (boardData && boardDataVersion === version) {
      ensureState();
      return boardData;
    }
    if (boardInFlight && boardInFlight.version === version) return boardInFlight.promise;
    const promise = fetchSidecarJson('./data/board.json', digest).then((doc) => {
      if (!doc || typeof doc !== 'object' || !Array.isArray(doc.items) || !doc.fields) {
        throw Error('看板数据格式无效，请稍后重试');
      }
      boardData = doc;
      boardDataVersion = version;
      ensureState();
      return boardData;
    }).finally(() => {
      if (boardInFlight && boardInFlight.promise === promise) boardInFlight = null;
    });
    boardInFlight = { version, promise };
    return promise;
  }
  async function ensureDetailsData() {
    if (!snapshot) throw Error('快照尚未加载');
    if (snapshot.details) return snapshot.details;
    const digest = detailsDigest();
    const version = digest || snapshot.generated_at || '';
    if (detailsData && detailsDataVersion === version) return detailsData;
    if (detailsInFlight && detailsInFlight.version === version) return detailsInFlight.promise;
    const promise = fetchSidecarJson('./data/details.json', digest).then((doc) => {
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        throw Error('正文详情数据格式无效，请稍后重试');
      }
      detailsData = doc;
      detailsDataVersion = version;
      return detailsData;
    }).finally(() => {
      if (detailsInFlight && detailsInFlight.promise === promise) detailsInFlight = null;
    });
    detailsInFlight = { version, promise };
    return promise;
  }

  function validate(doc) {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || (doc.repo && doc.repo !== snapshot.repo)) throw Error('文件不属于当前仓库或格式无效');
    const out = base();
    if (doc.fields) {
      const options = doc.fields?.status?.options;
      if (!Array.isArray(options) || !options.length || options.length > 30) throw Error('需要 1～30 个状态列');
      const seen = new Set();
      out.fields.status.options = options.map((o) => {
        const name = text(o.name, 40); if (!name || seen.has(name.toLowerCase())) throw Error('状态列名称不能为空或重复'); seen.add(name.toLowerCase());
        const limit = Number(o.limit); return { name, color: /^s[1-8]$/.test(o.color) ? o.color : 's1', description: text(o.description, 120) || '', limit: Number.isInteger(limit) && limit > 0 ? limit : null };
      });
      out.fields.iterations = Array.isArray(doc.fields.iterations) ? [...new Set(doc.fields.iterations.map((v) => text(v, 40)).filter(Boolean))].slice(0, 100) : [];
    }
    for (const k of Object.keys(out.rules)) if (doc.rules && k in doc.rules) out.rules[k] = k.endsWith('_status') ? text(doc.rules[k], 40) : k === 'closed_window_days' ? Math.max(1, Math.min(365, Number(doc.rules[k]) || 30)) : !!doc.rules[k];
    for (const [id, item] of Object.entries(doc.items || {}).slice(0, 10000)) {
      if (!itemId.test(id) || !item || typeof item !== 'object') continue;
      out.items[id] = { status: text(item.status, 40), status_by: text(item.status_by, 40), status_at: text(item.status_at, 40), priority: ['P0', 'P1', 'P2', 'P3'].includes(item.priority) ? item.priority : null, priority_by: text(item.priority_by, 20), iteration: text(item.iteration, 40), note: text(item.note, 2000), order: Number.isFinite(item.order) ? item.order : null };
    }
    for (const [login, alias] of Object.entries(doc.aliases || {})) if (/^[a-z\d-]{1,60}$/i.test(login)) out.aliases[login] = text(alias, 60);
    out.history = Array.isArray(doc.history) ? doc.history.slice(-300).map((h) => Object.fromEntries(['at', 'kind', 'item', 'actor', 'from', 'to', 'reason'].filter((k) => typeof h[k] === 'string').map((k) => [k, h[k].slice(0, 120)]))) : [];
    return out;
  }
  function save(strict = false) {
    try { localStorage.setItem(key, JSON.stringify(state)); storageWarning = ''; }
    catch (e) { storageWarning = '浏览器存储不可用；当前字段无法持久保存。'; if (strict) throw Error(storageWarning); }
  }
  function record(kind, id, from, to, actor = 'user') { state.history.push({ at: now(), kind, item: id, from, to, actor }); state.history = state.history.slice(-300); }

  function applyOverlayToRecord(item, id) {
    const ov = synced[id];
    if (!ov || !item || typeof item !== 'object') return false;
    const snapTs = item.updated_at ? new Date(item.updated_at).getTime() : 0;
    const ovTs = ov.updated_at ? new Date(ov.updated_at).getTime() : 0;
    if (snapTs > ovTs) {
      delete synced[id];
      saveSynced();
      return false;
    }
    if ('target_completion_date' in ov) item.target_completion_date = ov.target_completion_date;
    if ('assignees' in ov) item.assignees = clone(ov.assignees);
    if ('labels' in ov) item.labels = clone(ov.labels);
    if ('state' in ov) item.state = ov.state;
    if ('state_reason' in ov) item.state_reason = ov.state_reason;
    if ('closed_at' in ov) item.closed_at = ov.closed_at;
    if ('milestone' in ov) item.milestone = ov.milestone;
    if ('updated_at' in ov && ov.updated_at) item.updated_at = ov.updated_at;
    return true;
  }

  function applySyncedToSnapshot(doc) {
    const d = doc?.sections?.issues?.data;
    if (!d || typeof d !== 'object' || !Object.keys(synced).length) return false;
    const items = Array.isArray(d.items) ? d.items : [];
    const closedRecent = Array.isArray(d.closed_recent) ? d.closed_recent : [];
    const origOpenLen = items.length;
    let changed = false;

    const patchList = (list) => {
      if (!Array.isArray(list)) return;
      for (const row of list) {
        if (!row || row.number == null) continue;
        if (applyOverlayToRecord(row, `issue:${row.number}`)) changed = true;
      }
    };
    patchList(items);
    patchList(closedRecent);
    patchList(d.recent);
    patchList(d.oldest);
    patchList(d.stale);

    if (!changed) return false;

    // Move issues whose synced state crossed open <-> closed between items and closed_recent.
    for (let idx = items.length - 1; idx >= 0; idx -= 1) {
      const row = items[idx];
      if (row && row.state === 'closed') {
        items.splice(idx, 1);
        const existingIdx = closedRecent.findIndex((c) => c && c.number === row.number);
        if (existingIdx >= 0) closedRecent[existingIdx] = row;
        else closedRecent.unshift(row);
        for (const field of ['recent', 'oldest', 'stale']) {
          if (Array.isArray(d[field])) d[field] = d[field].filter((x) => x && x.number !== row.number);
        }
      }
    }
    for (let idx = closedRecent.length - 1; idx >= 0; idx -= 1) {
      const row = closedRecent[idx];
      if (row && row.state === 'open') {
        closedRecent.splice(idx, 1);
        if (!items.some((x) => x && x.number === row.number)) {
          items.unshift(row);
        }
      }
    }

    if (typeof d.open_count === 'number') {
      d.open_count = Math.max(0, d.open_count + (items.length - origOpenLen));
    }
    d.unassigned_count = items.filter((i) => !Array.isArray(i.assignees) || !i.assignees.length).length;
    d.unlabeled_count = items.filter((i) => !Array.isArray(i.labels) || !i.labels.length).length;

    const colorOf = new Map();
    for (const l of d.labels || []) if (l?.name) colorOf.set(l.name, l.color || '');
    const labelCounts = new Map();
    const assigneeCounts = new Map();
    const milestoneCounts = new Map();
    for (const row of items) {
      for (const l of row.labels || []) {
        const name = typeof l === 'string' ? l : l?.name;
        if (!name) continue;
        labelCounts.set(name, (labelCounts.get(name) || 0) + 1);
        if (typeof l === 'object' && l?.color && !colorOf.get(name)) colorOf.set(name, l.color);
      }
      for (const a of row.assignees || []) {
        if (!a) continue;
        assigneeCounts.set(a, (assigneeCounts.get(a) || 0) + 1);
      }
      const ms = row.milestone || '(无里程碑)';
      milestoneCounts.set(ms, (milestoneCounts.get(ms) || 0) + 1);
    }
    d.labels = [...labelCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, count]) => ({ name, count, color: colorOf.get(name) || null }));
    if (Array.isArray(d.label_catalog)) {
      d.unused_labels = d.label_catalog.filter((name) => !labelCounts.has(name)).sort();
    }
    d.assignee_load = [...assigneeCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([login, count]) => ({ login, count }));
    d.milestones = [...milestoneCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, count]) => ({ name, count }));

    return true;
  }

  function payload(persist = true) {
    const result = clone(boardData), names = state.fields.status.options.map((o) => o.name), rules = state.rules;
    const cutoff = Date.now() - rules.closed_window_days * 86400000;
    for (const i of result.items) {
      applyOverlayToRecord(i, i.id);
    }
    result.items = result.items.filter((i) => (rules.include_prs || i.kind !== 'pr') && (i.state !== 'closed' || (i.closed_at && new Date(i.closed_at).getTime() >= cutoff)));
    for (const i of result.items) {
      const ov = synced[i.id];
      const s = state.items[i.id] ||= {};
      let target = s.status, by = s.status_by;
      const defined = (k) => (names.includes(rules[k]) ? rules[k] : null);
      if (i.state === 'closed') {
        if (rules.closed_to_done && defined('done_status') && !(by === 'manual' && new Date(s.status_at) > new Date(i.closed_at))) { target = defined('done_status'); by = 'auto:closed'; }
      } else {
        if (!target) { target = defined('default_status') || names[0]; by = 'auto:added'; }
        if (s.status_by === 'auto:closed' && rules.reopened_to_default) { target = defined('default_status') || names[0]; by = 'auto:reopened'; }
        if (by !== 'manual') {
          if (rules.linked_pr_to_review && i.kind === 'issue' && i.linked.some((l) => l.state === 'open') && names.indexOf(defined('review_status')) > names.indexOf(target)) { target = defined('review_status'); by = 'auto:linked-pr'; }
          else if (rules.assigned_to_doing && i.assignees.length && names.indexOf(defined('doing_status')) > names.indexOf(target) && names.indexOf(target) <= names.indexOf(defined('default_status'))) { target = defined('doing_status'); by = 'auto:assigned'; }
        }
      }
      if (target !== s.status) { record('status', i.id, s.status, target, 'rule'); Object.assign(s, { status: target, status_by: by, status_at: now() }); }
      const derivedPriority = priorityFromLabels(i.labels);
      const priority = s.priority_by === 'manual'
        ? (s.priority || null)
        : (s.priority || (ov && 'labels' in ov ? derivedPriority : (derivedPriority || i.priority || null)));
      Object.assign(i, { status: s.status, status_by: s.status_by, priority, iteration: s.iteration || null, note: s.note || null, order: s.order ?? null });
      const alias = (login) => (Object.hasOwn(state.aliases, login) ? state.aliases[login] || login : login);
      i.author_name = alias(i.author); i.assignee_names = i.assignees.map(alias);
    }
    result.items.sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || new Date(b.updated_at) - new Date(a.updated_at));
    const uniq = (values) => [...new Set(values.filter(Boolean))].sort();
    result.fields = clone(state.fields); result.rules = clone(rules); result.aliases = clone(state.aliases); result.history = clone(state.history).reverse().slice(0, 40);
    result.facets = {
      labels: uniq(result.items.flatMap((i) => i.labels.map((l) => l.name))),
      repo_labels: clone(boardData?.facets?.repo_labels || []),
      assignees: uniq(result.items.flatMap((i) => i.assignees)),
      authors: uniq(result.items.map((i) => i.author)),
      milestones: uniq(result.items.map((i) => i.milestone)),
      iterations: uniq([...state.fields.iterations, ...result.items.map((i) => i.iteration)]),
      priorities: ['P0', 'P1', 'P2', 'P3'],
      statuses: names,
    };
    result.counts = { total: result.items.length, issues: result.items.filter((i) => i.kind === 'issue').length, prs: result.items.filter((i) => i.kind === 'pr').length, open: result.items.filter((i) => i.state === 'open').length };
    if (persist) save(); result.storage_warning = storageWarning; return result;
  }
  function updateItem(id, changes) {
    if (!boardData.items.some((i) => i.id === id)) throw Error('找不到该工作项');
    const s = state.items[id] ||= {};
    for (const [field, value] of Object.entries(changes)) {
      if (!['status', 'priority', 'iteration', 'note'].includes(field)) throw Error('不支持的字段');
      if (field === 'status' && value && !state.fields.status.options.some((o) => o.name === value)) throw Error('状态列不存在');
      if (field === 'priority' && value && !['P0', 'P1', 'P2', 'P3'].includes(value)) throw Error('优先级无效');
      const cleaned = text(value, field === 'note' ? 2000 : 40);
      if (s[field] !== cleaned) record(field, id, s[field], cleaned);
      s[field] = cleaned;
      if (field === 'status') Object.assign(s, { status_by: 'manual', status_at: now() });
      if (field === 'priority') s.priority_by = 'manual';
      if (field === 'iteration' && cleaned && !state.fields.iterations.includes(cleaned)) state.fields.iterations.push(cleaned);
    }
  }
  async function request(url, opts = {}) {
    if (!snapshot) throw Error('快照尚未加载');
    const parts = url.split('/').filter(Boolean);
    if (opts.method !== 'POST') {
      if (parts[2] === 'item') {
        const id = parts[3] + ':' + parts[4];
        const details = await ensureDetailsData();
        const detail = clone(details[id] || { body: '此项正文不在快照中，请在 GitHub 打开。', cross_references: [] });
        const ov = synced[id];
        if (ov && typeof ov.body === 'string') {
          const itemRef = (boardData?.items || snapshot?.board?.items || []).find((x) => x.id === id)
            || (parts[3] === 'issue'
              ? ((snapshot?.sections?.issues?.data?.items || []).concat(snapshot?.sections?.issues?.data?.closed_recent || []).find((x) => String(x?.number) === String(parts[4])))
              : null);
          const snapTs = itemRef?.updated_at ? new Date(itemRef.updated_at).getTime() : 0;
          const ovTs = ov.updated_at ? new Date(ov.updated_at).getTime() : 0;
          if (snapTs > ovTs) {
            delete synced[id];
            saveSynced();
          } else {
            detail.body = ov.body;
          }
        }
        return detail;
      }
      await ensureBoardData();
      return payload();
    }
    await ensureBoardData();
    const previous = clone(state), body = JSON.parse(opts.body || '{}');
    try {
      if (parts[2] === 'items') updateItem(parts[3], body);
      else if (parts[2] === 'move') {
        updateItem(body.id, { status: body.status });
        const ids = payload(false).items.filter((i) => i.id !== body.id && i.status === body.status).map((i) => i.id);
        const index = ids.includes(body.before) ? ids.indexOf(body.before) : ids.includes(body.after) ? ids.indexOf(body.after) + 1 : 0;
        ids.splice(index, 0, body.id); ids.forEach((id, n) => { state.items[id].order = n; });
      } else if (parts[2] === 'fields') {
        const renames = new Map((body.status_options || []).filter((o) => o.rename_from).map((o) => [o.rename_from, o.name]));
        const next = clone(state);
        next.fields.status.options = body.status_options || next.fields.status.options;
        next.fields.iterations = body.iterations || next.fields.iterations;
        next.rules = { ...next.rules, ...body.rules };
        for (const s of Object.values(next.items)) if (renames.has(s.status)) s.status = renames.get(s.status);
        for (const k of Object.keys(next.rules)) if (k.endsWith('_status') && renames.has(next.rules[k])) next.rules[k] = renames.get(next.rules[k]);
        state = validate(next); record('fields', null, null, '列与规则已更新');
      } else if (parts[2] === 'aliases') {
        if (!/^[a-z\d-]{1,60}$/i.test(body.login)) throw Error('登录名无效');
        if (body.alias) state.aliases[body.login] = text(body.alias, 60); else delete state.aliases[body.login];
      } else throw Error('不支持的操作');
      save(true); return { board: payload() };
    } catch (e) { state = previous; throw e; }
  }
  function patchSnapshotItem(id, patch) {
    if (!snapshot || !patch || typeof patch !== 'object') return;
    const applyToBoardItems = (items) => {
      const item = (items || []).find((x) => x.id === id);
      if (!item) return;
      if ('target_completion_date' in patch) item.target_completion_date = patch.target_completion_date;
      if ('assignees' in patch) item.assignees = clone(patch.assignees);
      if ('labels' in patch) item.labels = clone(patch.labels);
      if ('priority' in patch) item.priority = patch.priority;
      if ('state' in patch) item.state = patch.state;
      if ('state_reason' in patch) item.state_reason = patch.state_reason;
      if ('closed_at' in patch) item.closed_at = patch.closed_at;
      if ('milestone' in patch) item.milestone = patch.milestone;
      if ('updated_at' in patch && patch.updated_at) item.updated_at = patch.updated_at;
    };
    applyToBoardItems(boardData?.items);
    if (snapshot.board && snapshot.board !== boardData) applyToBoardItems(snapshot.board.items);

    const prev = synced[id] || {};
    const next = { ...prev };
    for (const k of SYNCED_FIELDS) {
      if (k in patch) {
        if (k === 'body') {
          if (typeof patch.body === 'string') next.body = patch.body.slice(0, MAX_SYNCED_BODY_CHARS);
        } else {
          next[k] = clone(patch[k]);
        }
      }
    }
    if (!next.updated_at) next.updated_at = now();
    synced[id] = next;
    saveSynced();

    if (patch.clearLocalPriority && state?.items?.[id]) {
      delete state.items[id].priority;
      delete state.items[id].priority_by;
      save(false);
    }
    if ('body' in patch) {
      if (detailsData) detailsData[id] = { ...(detailsData[id] || {}), body: patch.body };
      if (snapshot.details && snapshot.details !== detailsData) {
        snapshot.details[id] = { ...(snapshot.details[id] || {}), body: patch.body };
      }
    }
  }
  window.GSBLocalBoard = {
    setSnapshot(doc, manifest = null) {
      snapshot = doc;
      if (manifest !== undefined && manifest !== null) manifestDoc = manifest;
      const next = 'gsb.board.state.v1:' + doc.repo.toLowerCase();
      syncKey = 'gsb.board.synced.v1:' + doc.repo.toLowerCase();
      loadSynced();
      if (key !== next) {
        key = next;
        state = null;
        boardData = null;
        boardDataVersion = null;
        detailsData = null;
        detailsDataVersion = null;
      }
      if (doc.board) {
        boardData = doc.board;
        boardDataVersion = doc.generated_at || '';
        ensureState();
      } else {
        const nextBV = boardDigest() || doc.generated_at || '';
        if (boardData && boardDataVersion !== nextBV) {
          boardData = null;
          boardDataVersion = null;
        }
      }
      if (doc.details) {
        detailsData = doc.details;
        detailsDataVersion = doc.generated_at || '';
      } else {
        const nextDV = detailsDigest() || doc.generated_at || '';
        if (detailsData && detailsDataVersion !== nextDV) {
          detailsData = null;
          detailsDataVersion = null;
        }
      }
    },
    request,
    patchSnapshotItem,
    applySyncedToSnapshot,
    getSyncedOverlays() { return clone(synced); },
    priorityFromLabels,
    export() { ensureState(); return JSON.stringify(state || {}, null, 2); },
    import(raw) {
      if (!boardData) throw Error('看板尚未加载完成');
      ensureState();
      const next = validate(JSON.parse(raw));
      const previous = state;
      state = next;
      try { save(true); } catch (e) { state = previous; throw e; }
      return payload();
    },
  };
})();
