import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

function createLocalBoardHarness({ boardItems, repoLabels = ['bug', 'docs', 'priority:P0', 'priority:P1'], details = {} } = {}) {
  const code = readFileSync(resolve('public-board/single-repo/static/board-local.js'), 'utf8');
  const fetchCalls = [];
  const storage = new Map();
  const windowObj = {};
  const sandbox = {
    window: windowObj,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
      removeItem: (k) => { storage.delete(k); },
    },
    AbortController,
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    Date,
    Math,
    Number,
    Set,
    Map,
    Array,
    Object,
    JSON,
    fetch: async (url, opts) => {
      fetchCalls.push({ url, cache: opts?.cache });
      if (url.startsWith('./data/board.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            repo: 'octo/hello',
            snapshot_generated_at: '2026-12-18T00:00:00Z',
            fields: {
              status: {
                options: [
                  { name: '待处理', color: 's1', limit: null, description: '' },
                  { name: '进行中', color: 's4', limit: 6, description: '' },
                  { name: '评审中', color: 's7', limit: null, description: '' },
                  { name: '已完成', color: 's3', limit: null, description: '' },
                ],
              },
              priority: { options: [{ name: 'P0', label: 'priority:P0', color: 'critical' }, { name: 'P1', label: 'priority:P1', color: 'serious' }, { name: 'P2', label: 'priority:P2', color: 'warning' }, { name: 'P3', label: 'priority:P3', color: 'muted' }] },
              iterations: [],
            },
            rules: {
              default_status: '待处理',
              doing_status: '进行中',
              review_status: '评审中',
              done_status: '已完成',
              closed_to_done: true,
              reopened_to_default: true,
              linked_pr_to_review: true,
              assigned_to_doing: true,
              include_prs: true,
              closed_window_days: 30,
            },
            facets: { repo_labels: repoLabels },
            items: structuredClone(boardItems || []),
          }),
        };
      }
      if (url.startsWith('./data/details.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => structuredClone(details),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
  };
  vm.runInNewContext(code, sandbox, { filename: 'board-local.js' });
  return { localBoard: windowObj.GSBLocalBoard, fetchCalls, storage };
}

function loadBoardHelpers({ fetchImpl, requestImpl, innerWidth = 1440, initialStorage = {} } = {}) {
  const code = readFileSync(resolve('public-board/single-repo/static/board.js'), 'utf8');
  const storage = new Map(Object.entries(initialStorage));
  const listeners = new Map();
  const windowListeners = new Map();
  const cssVars = new Map();
  const scrollEl = { scrollTop: 0 };
  const drawerEl = {
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    style: { setProperty: (k, v) => { cssVars.set(k, String(v)); }, getPropertyValue: (k) => cssVars.get(k) || '' },
    dataset: {},
    innerHTML: '',
    querySelector: (sel) => (sel === '.drawer-scroll' ? scrollEl : null),
    getBoundingClientRect: () => ({ width: Number(String(cssVars.get('--drawer-width') || '720').replace('px', '')) || 720 }),
  };
  const documentStub = {
    body: { classList: { add() {}, remove() {} } },
    querySelector: (sel) => (sel === '#drawer' ? drawerEl : null),
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  const windowObj = {
    innerWidth,
    addEventListener: (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    GSB: {
      esc: (s) => String(s ?? ''),
      ago: () => '刚刚',
      days: () => '1 天',
      date: () => '2026/12/18',
      n: (v) => String(v),
      badge: (t) => t,
      labelChips: () => '',
      link: (_h, t) => t,
      codeify: (s) => s,
      conclusionBadge: (c) => c,
      tip: () => '',
      empty: (t) => t,
      snapshot: () => null,
      manifest: () => null,
      ageBucketOf: () => 0,
      ageFilter: () => ({ issues: null, prs: null }),
    },
    GSBLocalBoard: { request: requestImpl || (async () => ({})) },
    confirm: () => false,
    getSelection: () => '',
  };
  const sandbox = {
    window: windowObj,
    document: documentStub,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
      removeItem: (k) => { storage.delete(k); },
    },
    fetch: fetchImpl || (async () => { throw new Error('unexpected fetch'); }),
    Date,
    Math,
    Number,
    Set,
    Map,
    Array,
    Object,
    JSON,
    URL,
    Blob: class {},
    setTimeout,
    clearTimeout,
    console,
  };
  vm.runInNewContext(code, sandbox, { filename: 'board.js' });
  return { board: windowObj.GSBBoard, storage, listeners, windowListeners, cssVars, scrollEl };
}

test('GSBLocalBoard preserves lazy loading, derives priority from labels, persists synced overlay until newer snapshot, and never exports PAT', async () => {
  const nowIso = new Date().toISOString();
  const t1 = new Date(Date.now() - 3600_000).toISOString();
  const t2 = new Date(Date.now() - 1800_000).toISOString();
  const t3 = new Date(Date.now() - 60_000).toISOString();
  const baseIssue = {
    id: 'issue:7',
    kind: 'issue',
    number: 7,
    title: 'Direct edit target',
    url: 'https://github.com/octo/hello/issues/7',
    state: 'open',
    author: 'alice',
    labels: [{ name: 'perf', color: '0e8a16' }, { name: 'priority:P2', color: 'fbca04' }],
    assignees: ['alice'],
    milestone: 'v0.9',
    comments: 1,
    created_at: t1,
    updated_at: t1,
    closed_at: null,
    target_completion_date: '2026-12-20',
    linked: [],
  };
  const { localBoard, fetchCalls, storage } = createLocalBoardHarness({
    boardItems: [baseIssue],
    repoLabels: ['bug', 'docs', 'perf', 'priority:P0', 'priority:P1', 'priority:P2'],
    details: { 'issue:7': { body: 'Original body', cross_references: [] } },
  });

  // Store a user PAT under its isolated key; verify export() never exposes it.
  const secretPat = 'github_pat_local_only_never_export_999';
  storage.set('gsb.github.pat.v1', secretPat);

  const makeSnap = (updatedAt, extra = {}) => ({
    repo: 'octo/hello',
    generated_at: updatedAt,
    sections: {
      issues: {
        status: 'ok',
        data: {
          open_count: 1,
          unassigned_count: 0,
          unlabeled_count: 0,
          label_catalog: ['bug', 'docs', 'perf', 'priority:P0', 'priority:P1', 'priority:P2'],
          labels: [{ name: 'perf', count: 1, color: '0e8a16' }, { name: 'priority:P2', count: 1, color: 'fbca04' }],
          unused_labels: ['bug', 'docs', 'priority:P0', 'priority:P1'],
          assignee_load: [{ login: 'alice', count: 1 }],
          milestones: [{ name: 'v0.9', count: 1 }],
          items: [{ ...baseIssue, updated_at: updatedAt, ...extra }],
          closed_recent: [],
          recent: [{ ...baseIssue, updated_at: updatedAt, ...extra }],
          oldest: [{ ...baseIssue, updated_at: updatedAt, ...extra }],
          stale: [],
        },
      },
    },
  });

  const snap1 = makeSnap(t1);
  localBoard.setSnapshot(snap1, { board_etag: 'B1', details_etag: 'D1' });
  assert.equal(fetchCalls.length, 0, 'setSnapshot must stay strictly lazy');

  // Initial board load derives priority P2 from label and passes through repo_labels.
  const b1 = await localBoard.request('/api/board');
  assert.equal(fetchCalls.length, 1);
  assert.equal(b1.items[0].priority, 'P2');
  assert.deepEqual(b1.facets.repo_labels, ['bug', 'docs', 'perf', 'priority:P0', 'priority:P1', 'priority:P2']);

  // Set local manual priority first: non-priority label sync (clearLocalPriority: false) must preserve it,
  // while explicit GitHub priority change (clearLocalPriority: true) overrides and clears it.
  await localBoard.request('/api/board/items/issue:7', { method: 'POST', body: JSON.stringify({ priority: 'P3' }) });
  const manualBoard = await localBoard.request('/api/board');
  assert.equal(manualBoard.items[0].priority, 'P3');

  localBoard.patchSnapshotItem('issue:7', {
    labels: [{ name: 'perf', color: '0e8a16' }, { name: 'docs', color: '0075ca' }, { name: 'priority:P2', color: 'fbca04' }],
    priority: 'P2',
    clearLocalPriority: false,
    updated_at: t2,
  });
  const afterNonPrioritySync = await localBoard.request('/api/board');
  assert.equal(afterNonPrioritySync.items[0].priority, 'P3', 'non-priority label sync must preserve manual local priority');

  // Patch from direct GitHub sync: removes priority label, adds bug, updates due date, assignees, milestone, body.
  localBoard.patchSnapshotItem('issue:7', {
    target_completion_date: '2026-12-28',
    assignees: ['alice', 'bob'],
    labels: [{ name: 'bug', color: 'd73a4a' }],
    priority: null,
    clearLocalPriority: true,
    state: 'open',
    closed_at: null,
    milestone: 'v1.0',
    updated_at: t2,
    body: 'Updated body\n\n### Target Completion Date (完成时间)\n\n2026-12-28',
  });

  // Synced overlay persisted in dedicated localStorage key (including body) and NEVER leaked in export().
  const persistedOverlay = JSON.parse(storage.get('gsb.board.synced.v1:octo/hello'));
  assert.equal(persistedOverlay['issue:7'].target_completion_date, '2026-12-28');
  assert.deepEqual(persistedOverlay['issue:7'].assignees, ['alice', 'bob']);
  assert.equal(persistedOverlay['issue:7'].milestone, 'v1.0');
  assert.match(persistedOverlay['issue:7'].body, /2026-12-28/);
  const exported = localBoard.export();
  assert.equal(exported.includes(secretPat), false, 'GSBLocalBoard.export() must never include user PAT');
  assert.equal(exported.includes('gsb.github.pat.v1'), false);

  // Applying synced overlay to snapshot updates list data and summaries without extra fetches.
  const fetchesBeforeApply = fetchCalls.length;
  assert.equal(localBoard.applySyncedToSnapshot(snap1), true);
  assert.equal(fetchCalls.length, fetchesBeforeApply);
  const patchedRow = snap1.sections.issues.data.items[0];
  assert.equal(patchedRow.target_completion_date, '2026-12-28');
  assert.deepEqual(patchedRow.assignees, ['alice', 'bob']);
  assert.equal(patchedRow.milestone, 'v1.0');
  assert.deepEqual(patchedRow.labels.map((l) => l.name), ['bug']);

  // Board payload reflects synced overlay AND clears priority when priority label was removed.
  const b2 = await localBoard.request('/api/board');
  assert.equal(b2.items[0].priority, null);
  assert.equal(b2.items[0].target_completion_date, '2026-12-28');
  assert.deepEqual(b2.items[0].assignees, ['alice', 'bob']);
  assert.equal(b2.items[0].milestone, 'v1.0');

  // Simulated browser reload with same stale snapshot (t1 <= t2) retains synced fields AND synced body!
  const snapReload = makeSnap(t1);
  localBoard.setSnapshot(snapReload, { board_etag: 'B1', details_etag: 'D1' });
  assert.equal(localBoard.applySyncedToSnapshot(snapReload), true);
  assert.equal(snapReload.sections.issues.data.items[0].target_completion_date, '2026-12-28');
  assert.deepEqual(snapReload.sections.issues.data.items[0].assignees, ['alice', 'bob']);
  const reloadedDetail = await localBoard.request('/api/board/item/issue/7');
  assert.match(reloadedDetail.body, /Updated body[\s\S]*2026-12-28/);

  // Closing an issue via synced overlay moves it from open items to closed_recent.
  localBoard.patchSnapshotItem('issue:7', {
    state: 'closed',
    state_reason: 'not_planned',
    closed_at: nowIso,
    updated_at: nowIso,
  });
  const snapClosed = makeSnap(t1);
  localBoard.applySyncedToSnapshot(snapClosed);
  assert.equal(snapClosed.sections.issues.data.items.length, 0);
  assert.equal(snapClosed.sections.issues.data.closed_recent.length, 1);
  assert.equal(snapClosed.sections.issues.data.open_count, 0);
  assert.equal(snapClosed.sections.issues.data.closed_recent[0].state_reason, 'not_planned');

  // Once a newer server snapshot arrives (snapTs > ovTs), the synced overlay auto-expires!
  const futureTs = new Date(Date.now() + 60_000).toISOString();
  const snapNewer = makeSnap(futureTs, {
    target_completion_date: '2027-02-01',
    assignees: ['carol'],
    milestone: 'v2.0',
    labels: [{ name: 'priority:P0', color: 'b60205' }],
  });
  localBoard.setSnapshot(snapNewer, { board_etag: 'B2', details_etag: 'D2' });
  assert.equal(localBoard.applySyncedToSnapshot(snapNewer), false);
  assert.equal(snapNewer.sections.issues.data.items[0].target_completion_date, '2027-02-01');
  assert.deepEqual(structuredClone(localBoard.getSyncedOverlays()), {});
  const freshDetail = await localBoard.request('/api/board/item/issue/7');
  assert.equal(freshDetail.body, 'Original body');
  assert.equal(t3 < futureTs, true);
});

test('GSBLocalBoard synced overlay falls back to metadata-only persistence when localStorage quota is exceeded', () => {
  const code = readFileSync(resolve('public-board/single-repo/static/board-local.js'), 'utf8');
  const storage = new Map();
  const windowObj = {};
  const sandbox = {
    window: windowObj,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => {
        if (String(v).includes('TOO_LARGE_BODY_SENTINEL')) {
          throw new Error('QuotaExceededError');
        }
        storage.set(k, String(v));
      },
      removeItem: (k) => { storage.delete(k); },
    },
    AbortController, setTimeout, clearTimeout, encodeURIComponent, Date, Math, Number, Set, Map, Array, Object, JSON,
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  };
  vm.runInNewContext(code, sandbox, { filename: 'board-local.js' });
  const localBoard = windowObj.GSBLocalBoard;
  localBoard.setSnapshot({ repo: 'octo/quota', generated_at: '2026-12-18T00:00:00Z' }, {});
  localBoard.patchSnapshotItem('issue:11', {
    target_completion_date: '2026-12-30',
    assignees: ['alice'],
    milestone: 'v2.0',
    updated_at: '2026-12-18T01:00:00Z',
    body: 'TOO_LARGE_BODY_SENTINEL',
  });
  const saved = JSON.parse(storage.get('gsb.board.synced.v1:octo/quota'));
  assert.equal(saved['issue:11'].target_completion_date, '2026-12-30');
  assert.deepEqual(saved['issue:11'].assignees, ['alice']);
  assert.equal(saved['issue:11'].milestone, 'v2.0');
  assert.equal('body' in saved['issue:11'], false);
});

test('GSBBoard direct-edit helpers safely update body dates, multi-assignees, milestones, and strictly enforce api.github.com origin', async () => {
  const fetchCalls = [];
  const { board } = loadBoardHelpers({
    fetchImpl: async (url, opts) => {
      fetchCalls.push({ url, opts });
      return { ok: true, status: 200, json: async () => ({ login: 'octo' }) };
    },
  });
  const gh = board._gh;

  // Body completion date parsing and surgical upsert.
  assert.equal(gh.parseCompletionDateFromBody('Hello\n\n### Target Completion Date (完成时间)\n\n2026-12-25\n'), '2026-12-25');
  assert.equal(gh.parseCompletionDateFromBody('### 完成时间\n\n2026-02-30'), null);
  assert.equal(
    gh.upsertCompletionDateInBody('### Summary\n\nKeep me intact.\n\n### Target Completion Date (完成时间)\n\n2026-12-20\n\n### Notes\n\nAlso keep.', '2026-12-30'),
    '### Summary\n\nKeep me intact.\n\n### Target Completion Date (完成时间)\n\n2026-12-30\n\n### Notes\n\nAlso keep.',
  );
  assert.equal(
    gh.upsertCompletionDateInBody('### Summary\n\nBody only.', '2026-12-31'),
    '### Summary\n\nBody only.\n\n### Target Completion Date (完成时间)\n\n2026-12-31',
  );
  assert.equal(
    gh.upsertCompletionDateInBody('### Target Completion Date (完成时间)\n\n### Next Heading', '2026-12-22'),
    '### Target Completion Date (完成时间)\n\n2026-12-22\n\n### Next Heading',
  );
  assert.equal(
    gh.upsertCompletionDateInBody('### 完成时间\n\n2026-12-20', ''),
    '### 完成时间\n\n_No response_',
  );
  assert.equal(gh.upsertCompletionDateInBody('Plain body without section', ''), 'Plain body without section');

  // Multi-assignee parsing preserves multiple logins without silently dropping any.
  assert.deepEqual(structuredClone(gh.parseAssigneesInput('@alice, bob，Alice  carol')), {
    ok: true,
    logins: ['alice', 'bob', 'carol'],
    bad: [],
  });
  assert.deepEqual(structuredClone(gh.parseAssigneesInput('')), { ok: true, logins: [], bad: [] });
  assert.equal(gh.parseAssigneesInput('alice, bad/user!').ok, false);

  // Priority label helpers.
  assert.equal(gh.isPriorityLabel('priority:P1'), true);
  assert.equal(gh.isPriorityLabel('bug/p0'), true);
  assert.equal(gh.isPriorityLabel('priority/major'), true);
  assert.equal(gh.isPriorityLabel('bug'), false);
  assert.equal(gh.ghPriorityFromLabels([{ name: 'bug/p2' }, { name: 'priority:P0' }]), 'priority:P0');

  // Three-way merge against latest GitHub state preserves concurrent collaborator edits and untouched legacy priority labels.
  assert.deepEqual(
    structuredClone(gh.mergeAssigneesAgainstLatest(['alice'], ['alice'], [{ login: 'alice' }, { login: 'dave' }])),
    { changed: false, assignees: ['alice', 'dave'] },
  );
  assert.deepEqual(
    structuredClone(gh.mergeAssigneesAgainstLatest(['alice', 'bob'], ['alice', 'carol'], [{ login: 'alice' }, { login: 'bob' }, { login: 'dave' }])),
    { changed: true, assignees: ['alice', 'dave', 'carol'] },
  );
  assert.deepEqual(
    structuredClone(gh.mergeLabelsAgainstLatest(['perf'], ['perf'], false, 'priority:P1', [{ name: 'bug/p1' }, { name: 'perf' }, { name: 'triaged' }])),
    { changed: false, labels: ['bug/p1', 'perf', 'triaged'] },
  );
  assert.deepEqual(
    structuredClone(gh.mergeLabelsAgainstLatest(['perf'], ['docs'], false, 'priority:P1', [{ name: 'bug/p1' }, { name: 'perf' }, { name: 'triaged' }])),
    { changed: true, labels: ['bug/p1', 'triaged', 'docs'] },
  );
  assert.deepEqual(
    structuredClone(gh.mergeLabelsAgainstLatest(['perf'], ['perf'], true, 'priority:P0', [{ name: 'bug/p1' }, { name: 'priority/major' }, { name: 'perf' }, { name: 'triaged' }])),
    { changed: true, labels: ['perf', 'triaged', 'priority:P0'] },
  );
  assert.deepEqual(
    structuredClone(gh.mergeLabelsAgainstLatest(['perf'], ['perf'], true, '', [{ name: 'bug/p1' }, { name: 'perf' }, { name: 'triaged' }])),
    { changed: true, labels: ['perf', 'triaged'] },
  );

  // Closed/unlisted current milestone is kept as __current__ so untouched sync never clears it.
  const closedMs = gh.buildMilestoneSelectHtml('v0.9-closed', [{ number: 11, title: 'v1.0' }]);
  assert.equal(closedMs.initialVal, '__current__');
  assert.match(closedMs.options, /value="__current__"/);
  assert.match(closedMs.options, /v0\.9-closed（当前）/);

  const openMs = gh.buildMilestoneSelectHtml('v1.0', [{ number: 11, title: 'v1.0' }, { number: 12, title: 'v2.0' }]);
  assert.equal(openMs.initialVal, '11');
  assert.doesNotMatch(openMs.options, /__current__/);

  // ghApiJson strictly refuses non-api.github.com URLs BEFORE calling fetch (defense-in-depth against PAT leakage).
  for (const badUrl of ['/api/auth/me', 'https://boards.example.com/api/token', 'http://api.github.com/user', 'https://evil.example/https://api.github.com/user']) {
    await assert.rejects(() => gh.ghApiJson(badUrl, 'github_pat_secret'), /api\.github\.com/);
  }
  assert.equal(fetchCalls.length, 0, 'rejected non-GitHub URLs must never invoke fetch');

  const user = await gh.ghApiJson('https://api.github.com/user', 'github_pat_secret');
  assert.equal(user.login, 'octo');
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].opts.headers.Authorization, 'Bearer github_pat_secret');
});

test('single-repo static index.html keeps cache query versions aligned and clicking Issue opens drawer while ↗ jumps to GitHub', async () => {
  const html = readFileSync(resolve('public-board/single-repo/static/index.html'), 'utf8');
  const versions = [...html.matchAll(/\?v=([0-9.]+)/g)].map((m) => m[1]);
  assert.equal(versions.length, 6);
  assert.equal(new Set(versions).size, 1, `all static assets in index.html must share one cache version: ${versions.join(', ')}`);

  const appSrc = readFileSync(resolve('public-board/single-repo/static/app.js'), 'utf8');
  assert.match(appSrc, /data-open="issue:\$\{i\.number\}"/);
  assert.match(appSrc, /data-row-open="issue:\$\{i\.number\}"/);
  assert.match(appSrc, /link\(i\.url, '↗', ` class="icon-btn ext-link-btn"/);
  assert.doesNotMatch(appSrc, /⤢/);
  assert.match(appSrc, /applySyncedToSnapshot/);

  const boardSrc = readFileSync(resolve('public-board/single-repo/static/board.js'), 'utf8');
  assert.match(boardSrc, /class="bcard-title-btn" data-open="\$\{esc\(i\.id\)\}"/);
  assert.match(boardSrc, /link\(i\.url, '↗', ` class="icon-btn ext-link-btn"/);
  assert.doesNotMatch(boardSrc, /⤢/);
  assert.match(boardSrc, /data-dfield="priority"/);
  assert.match(boardSrc, /data-dfield="iteration"/);
  assert.match(boardSrc, /closed:unknown/);
  assert.match(boardSrc, /data-baction="gh-session-token"/);
  assert.match(boardSrc, /clearLocalPriority:\s*priorityChanged,/);
  assert.match(boardSrc, /<div class="gh-token-warn">/);

  // Event delegation: clicking an Issue row or Kanban card opens the drawer, while clicking an external <a> arrow does not.
  const requested = [];
  const { listeners } = loadBoardHelpers({
    requestImpl: async (url) => {
      requested.push(url);
      if (url === '/api/board') {
        return {
          repo: 'octo/hello',
          fields: { status: { options: [] }, priority: { options: [] }, iterations: [] },
          rules: {},
          facets: { labels: [], repo_labels: [], assignees: [], authors: [], iterations: [] },
          items: [
            { id: 'issue:7', kind: 'issue', number: 7, title: 'Seven', url: 'https://github.com/octo/hello/issues/7', state: 'open', labels: [], assignees: [], assignee_names: [], linked: [] },
            { id: 'issue:8', kind: 'issue', number: 8, title: 'Eight', url: 'https://github.com/octo/hello/issues/8', state: 'open', labels: [], assignees: [], assignee_names: [], linked: [] },
          ],
          history: [],
        };
      }
      return { body: '', cross_references: [] };
    },
  });
  const clickHandlers = listeners.get('click') || [];
  const dispatchClick = (target, extra = {}) => {
    const ev = { target, button: 0, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
    for (const fn of clickHandlers) fn(ev);
  };

  // External ↗ anchor inside an issue row must NOT trigger drawer open.
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const extLinkTarget = {
    nodeType: 1,
    closest: (sel) => (sel.split(',').some((part) => part.trim() === 'a') ? { tagName: 'A' } : sel === '[data-row-open]' ? { dataset: { rowOpen: 'issue:7' } } : null),
  };
  dispatchClick(extLinkTarget);
  await flush();
  assert.equal(requested.length, 0, 'clicking external ↗ link must not open drawer');

  // Plain cell inside an issue row opens the drawer.
  const rowCellTarget = {
    nodeType: 1,
    closest: (sel) => (sel === '[data-row-open]' ? { dataset: { rowOpen: 'issue:7' } } : null),
  };
  dispatchClick(rowCellTarget);
  await flush();
  assert.ok(requested.includes('/api/board'), 'clicking issue row must open drawer and lazily load /api/board');
  assert.ok(requested.includes('/api/board/item/issue/7'), 'clicking issue row must lazily load item details');

  // Kanban card body click opens the drawer.
  requested.length = 0;
  const cardBodyTarget = {
    nodeType: 1,
    closest: (sel) => (sel === '.bcard[data-id]' ? { dataset: { id: 'issue:8' } } : null),
  };
  dispatchClick(cardBodyTarget);
  await flush();
  assert.ok(requested.includes('/api/board/item/issue/8'), 'clicking Kanban card body must open drawer for that item');

  // Drawer width persistence, clamping, drag/keyboard/dblclick resizing, and sticky top header layout.
  const styleSrc = readFileSync(resolve('public-board/single-repo/static/style.css'), 'utf8');
  assert.match(styleSrc, /width:\s*min\(var\(--drawer-width,\s*720px\),\s*94vw\)/);
  assert.match(styleSrc, /\.drawer-top\s*\{[\s\S]*?flex:\s*none;/);
  assert.match(styleSrc, /\.drawer-scroll\s*\{[\s\S]*?overflow-y:\s*auto;/);
  assert.match(boardSrc, /class="drawer-top"/);
  assert.match(boardSrc, /class="drawer-scroll"/);
  assert.match(boardSrc, /data-drawer-resize/);

  const { board: b2, storage: s2, listeners: l2, windowListeners: wl2, cssVars: cv2 } = loadBoardHelpers({ innerWidth: 1440 });
  const dw = b2._drawer;
  assert.equal(dw.DRAWER_WIDTH_KEY, 'gsb.drawer.width');
  assert.equal(dw.DRAWER_DEFAULT_WIDTH, 720);
  assert.equal(dw.loadDrawerWidth(), 720);
  assert.equal(dw.clampDrawerWidth(300, 1440), 420);
  assert.equal(dw.clampDrawerWidth(1600, 1440), 1280);
  assert.equal(dw.clampDrawerWidth(960, 800), 752);
  assert.equal(dw.clampDrawerWidth('bad', 1440), 720);

  // Drag resizer left by 180px (720 -> 900) and persist to localStorage.
  const handleTarget = {
    nodeType: 1,
    closest: (sel) => (sel === '[data-drawer-resize]' ? handleTarget : null),
    setPointerCapture() {},
    releasePointerCapture() {},
  };
  for (const fn of l2.get('pointerdown') || []) fn({ target: handleTarget, button: 0, pointerId: 1, clientX: 720, preventDefault() {} });
  for (const fn of wl2.get('pointermove') || []) fn({ pointerId: 1, clientX: 540 });
  for (const fn of wl2.get('pointerup') || []) fn({ pointerId: 1 });
  assert.equal(cv2.get('--drawer-width'), '900px');
  assert.equal(s2.get('gsb.drawer.width'), '900');
  assert.equal(dw.loadDrawerWidth(), 900);

  // Keyboard ArrowRight narrows by 32px, dblclick resets to default 720px.
  for (const fn of l2.get('keydown') || []) fn({ target: handleTarget, key: 'ArrowRight', preventDefault() {} });
  assert.equal(s2.get('gsb.drawer.width'), '868');
  for (const fn of l2.get('dblclick') || []) fn({ target: handleTarget });
  assert.equal(s2.get('gsb.drawer.width'), '720');
  assert.equal(cv2.get('--drawer-width'), '720px');

  // F1: when saved width (1100px) exceeds narrower viewport cap (1024px -> 962px),
  // ArrowLeft or click-without-drag must NOT overwrite preference, and first ArrowRight narrows immediately to 930px.
  const narrow = loadBoardHelpers({ innerWidth: 1024, initialStorage: { 'gsb.drawer.width': '1100' } });
  const narrowHandle = {
    nodeType: 1,
    closest: (sel) => (sel === '[data-drawer-resize]' ? narrowHandle : null),
    setPointerCapture() {},
    releasePointerCapture() {},
  };
  for (const fn of narrow.listeners.get('pointerdown') || []) fn({ target: narrowHandle, button: 0, pointerId: 2, clientX: 62, preventDefault() {} });
  for (const fn of narrow.windowListeners.get('pointerup') || []) fn({ pointerId: 2 });
  assert.equal(narrow.storage.get('gsb.drawer.width'), '1100', 'zero-movement pointer click must preserve stored width');
  for (const fn of narrow.listeners.get('keydown') || []) fn({ target: narrowHandle, key: 'ArrowLeft', preventDefault() {} });
  assert.equal(narrow.storage.get('gsb.drawer.width'), '1100', 'ArrowLeft at viewport cap must not overwrite stored wider preference');
  for (const fn of narrow.listeners.get('keydown') || []) fn({ target: narrowHandle, key: 'ArrowRight', preventDefault() {} });
  assert.equal(narrow.cssVars.get('--drawer-width'), '930px', 'first ArrowRight at clamped cap must shrink immediately from clamped width');
  assert.equal(narrow.storage.get('gsb.drawer.width'), '930');

  // F2: re-rendering the same item preserves .drawer-scroll.scrollTop; switching to another item resets scrollTop to 0.
  const mockBoard = {
    repo: 'octo/hello',
    fields: { status: { options: [] }, priority: { options: [] }, iterations: [] },
    rules: {},
    facets: { labels: [], repo_labels: [], assignees: [], authors: [], iterations: [] },
    items: [
      { id: 'issue:7', kind: 'issue', number: 7, title: 'Seven', url: 'https://github.com/octo/hello/issues/7', state: 'open', labels: [], assignees: [], assignee_names: [], linked: [] },
      { id: 'issue:8', kind: 'issue', number: 8, title: 'Eight', url: 'https://github.com/octo/hello/issues/8', state: 'open', labels: [], assignees: [], assignee_names: [], linked: [] },
    ],
    history: [],
  };
  const scrollCtx = loadBoardHelpers({
    requestImpl: async (url, opts) => (opts?.method === 'POST' ? { board: mockBoard } : (url === '/api/board' ? mockBoard : { body: '', cross_references: [] })),
  });
  await scrollCtx.board.openDrawer('issue:7');
  scrollCtx.scrollEl.scrollTop = 240;
  for (const fn of scrollCtx.listeners.get('change') || []) {
    fn({ target: { matches: (sel) => sel === '[data-dfield]', dataset: { dfield: 'iteration' }, value: '2026-W52' } });
  }
  await flush();
  assert.equal(scrollCtx.scrollEl.scrollTop, 240, 'same-item drawer re-render must preserve scrollTop');
  await scrollCtx.board.openDrawer('issue:8');
  assert.equal(scrollCtx.scrollEl.scrollTop, 0, 'switching to another item must reset drawer scrollTop to 0');
});
