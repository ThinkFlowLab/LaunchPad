import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  BOARD_REPORT_ARCHIVE_CAPTURE_GRACE_MS,
  BOARD_REPORT_LIMITS,
  DEFAULT_BOARD_REPORT_SCHEDULE,
  buildPublicBoardReportPayload,
  computeNextWeekPlanLock,
  computePeriodLock,
  currentIsoWeekPeriod,
  deleteBoardReportPeriod,
  evaluateBoardReportLabelRule,
  isWithinArchiveCaptureWindow,
  isoWeekEndUtcMs,
  listBoardReportPeriods,
  nextIsoWeekKey,
  readBoardReportBundle,
  readBoardReportSchedule,
  readPublishedExtensionSummaries,
  reconcileDueBoardReportPeriods,
  rolloverBoardReportPeriod,
  saveBoardReportPeriod,
  saveBoardReportRoadmap,
  saveBoardReportSchedule,
  startBoardReportCycle,
  syncBoardReportDraftInherited,
} from '../../../../dist/public-board/reports.js';
import {
  clearEditorPreviewSessions,
  issueBuiltinEditorPreviewSession,
  serveEditorPreviewAsset,
} from '../../../../dist/public-board/editor-preview.js';
import {
  readBoardReportAsset,
  removeProjectReportAssets,
  saveBoardReportAsset,
} from '../../../../dist/public-board/report-assets.js';
import {
  archiveMountedWidgetsForPeriod,
  removeProjectWidgetArchives,
  resolveArchivedWidgetFile,
} from '../../../../dist/public-board/widget-archive.js';
import { buildManifestExtensions, deleteBoardExtensionRecord, listBoardExtensions } from '../../../../dist/public-board/extensions.js';
import { configurePublicBoard } from '../../../../dist/public-board/state.js';
import {
  clearPublicBoardServeCaches,
  getPublicBoardServeCacheStats,
  getPublicBoardStoreCacheUsageForTest,
  servePublishedBoard,
  setPublicBoardServeCacheLimitsForTest,
  sweepPublicBoardServeCachesForTest,
} from '../../../../dist/public-board/serve.js';
import { configuredRedactor } from '../../../../dist/core/redaction.js';
import { createProjectSecretEnvironment } from '../../../../dist/projects/secrets.js';

async function setupRepoFixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 11));
  t.after(() => store.closeAsync());
  const now = new Date().toISOString();
  await seed(store, `INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('acc1','App','github_app','1','{}',?)`, now);
  await seed(store, `INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','acme/sci','10','acc1')`);
  await seed(store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at) VALUES('acc1','101','1','acme/sci','10','acme',0,1,?)`, now);
  return store;
}

test('board reports CRUD enforces optimistic locking, secret scanning, payload size bounds, and rollover semantics', async t => {
  const store = await setupRepoFixture(t);
  await createProjectSecretEnvironment(store, '101', {
    name: 'prod-keys',
    variables: [{ name: 'DEPLOY_SECRET', is_secret: true, value: 'SUPER_SECRET_REPORT_TOKEN_556677' }],
  }, 'u-admin');

  // 1. Roadmap save + optimistic lock conflict
  const rm1 = await saveBoardReportRoadmap(store, '101', {
    expected_revision: 1,
    defaults: { show_roadmap: true, default_window: '7d' },
    roadmap: [
      { id: 'm1', title: 'M1 · 统一调度引擎重构', target_date: '2026-12', status: 'done', progress: 100, summary: '完成 72h 压测' },
      { id: 'm2', title: 'M2 · v2.4 稳定版发布', target_date: '2027-01', status: 'on_track', progress: 75, summary: 'RC1 已发版' },
    ],
  }, 'u-admin', { requireExpectedRevision: true });
  assert.equal(rm1.revision, 2);
  assert.equal(rm1.roadmap.length, 2);

  await assert.rejects(
    () => saveBoardReportRoadmap(store, '101', { expected_revision: 1, roadmap: [] }, 'u-admin', { requireExpectedRevision: true }),
    err => err.status === 409 && err.code === 'board_report_revision_conflict',
  );

  // 2. Fail-closed secret scanning blocks PEM private keys, presigned URLs, high-confidence tokens, and project secrets
  for (const [label, badText] of [
    ['project_secret', 'Leak: SUPER_SECRET_REPORT_TOKEN_556677'],
    ['pem_key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'],
    ['github_pat', 'token=ghp_1234567890abcdefghij1234567890'],
    ['presigned_url', 'https://s3.example.com/a.png?X-Amz-Signature=deadbeef12345678'],
  ]) {
    await assert.rejects(
      () => saveBoardReportPeriod(store, '101', '2026-W52', {
        executive_summary: badText,
      }, 'u-admin'),
      err => err.status === 400 && err.code === 'board_report_secret_blocked',
      `should block ${label}`,
    );
  }

  // Invalid javascript: URL in custom section item is rejected
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W52', {
      custom_sections: [{
        title: '生态建设',
        layout: 'items',
        items: [{ title: 'Bad Link', url: 'javascript:alert(1)' }],
      }],
    }, 'u-admin'),
    err => err.status === 400 && err.code === 'invalid_board_report_url',
  );

  // Oversized payload (> 256 KiB) is rejected
  const hugeSections = Array.from({ length: 6 }, (_, i) => ({
    title: `板块 ${i}`,
    layout: 'markdown',
    markdown: 'x'.repeat(55_000),
  }));
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W52', { custom_sections: hugeSections }, 'u-admin'),
    err => err.status === 400 && err.code === 'board_report_too_large',
  );

  // 3. Save clean active period with items + markdown custom sections (2099-W10 stays active regardless of wall clock)
  const w10 = await saveBoardReportPeriod(store, '101', '2099-W10', {
    expected_revision: 0,
    period_label: '3/2 – 3/8',
    health_status: 'on_track',
    executive_summary: '本周完成多节点调度重构与 v2.4.0-rc1 回归',
    highlights: { prs: [412, 408], issues: [399] },
    weekly_plan: [
      { id: 'w1', title: '完成多节点调度核心重构', status: 'done', progress: 100, note: 'P99 延迟下降 28%', refs: ['#412'] },
    ],
    next_week_plan: [
      { id: 'n1', title: '完成 v2.4.0 正式版发布', target: '0 阻塞回归', owner: '发版组' },
      { id: 'n2', title: '推进试点客户 A 终验', target: '输出验收报告', owner: '交付组' },
    ],
    custom_sections: [
      {
        id: 'sec_eco',
        title: '生态建设',
        subtitle: '',
        enabled: true,
        layout: 'items',
        badges: [{ text: '外部贡献者 +2', tone: 'good' }],
        items: [{ id: 'i1', title: '开源社区文档', status_label: '进展良好', tone: 'good', detail: '新增 2 位贡献者', owner: '生态组', url: 'https://example.com/docs' }],
      },
      {
        id: 'sec_hidden',
        title: '内部草稿板块',
        enabled: false,
        layout: 'markdown',
        markdown: '仅在控制台编辑，公开看板隐藏',
      },
      {
        id: 'sec_cust',
        title: '客户情况介绍',
        enabled: true,
        layout: 'markdown',
        badges: [{ text: '试点终验 1', tone: 'good' }],
        markdown: '| 客户 | 阶段 | 进展 |\n| --- | --- | --- |\n| 客户 A | 终验 | 稳定运行 10 天 |',
      },
    ],
  }, 'u-admin');
  assert.equal(w10.created, true);
  assert.equal(w10.report.revision, 1);
  assert.equal(w10.report.period_locked, false);

  // Stale revision on active period update conflicts
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2099-W10', { expected_revision: 99, executive_summary: 'stale' }, 'u-admin'),
    err => err.status === 409 && err.code === 'board_report_revision_conflict',
  );

  // 4. Rollover to 2099-W11 seals source period (2099-W10), carries next_week_plan -> weekly_plan and preserves custom_sections
  const w11 = await rolloverBoardReportPeriod(store, '101', '2099-W11', {
    period_label: '3/9 – 3/15',
  }, 'u-admin');
  assert.equal(w11.source_period_key, '2099-W10');
  assert.equal(w11.carried_items, 2);
  assert.equal(w11.carried_sections, 3);
  assert.equal(w11.report.weekly_plan[0].title, '完成 v2.4.0 正式版发布');
  assert.match(w11.report.weekly_plan[0].note, /目标：0 阻塞回归 · 负责：发版组/);
  assert.equal(w11.report.next_week_plan.length, 0);
  assert.equal(w11.report.custom_sections.length, 3);

  // Sealed source 2099-W10 cannot be edited or deleted; rolled-over 2099-W11 with committed items cannot be deleted
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2099-W10', { expected_revision: 1, executive_summary: 'try edit sealed' }, 'u-admin'),
    err => err.status === 400 && err.code === 'board_report_period_locked',
  );
  await assert.rejects(
    () => deleteBoardReportPeriod(store, '101', '2099-W10', 'u-admin'),
    err => err.status === 400 && err.code === 'board_report_period_delete_forbidden',
  );
  await assert.rejects(
    () => deleteBoardReportPeriod(store, '101', '2099-W11', 'u-admin'),
    err => err.status === 400 && err.code === 'board_report_period_delete_forbidden',
  );

  // Re-rolling over existing target without overwrite=true fails with 409
  await assert.rejects(
    () => rolloverBoardReportPeriod(store, '101', '2099-W11', {}, 'u-admin'),
    err => err.status === 409 && err.code === 'board_report_period_exists',
  );

  // Overwrite with clear_section_content=true keeps section skeleton but clears items/markdown (allowed while unsealed & no progress/change log recorded)
  const w11Cleared = await rolloverBoardReportPeriod(store, '101', '2099-W11', {
    overwrite: true,
    clear_section_content: true,
  }, 'u-admin');
  assert.equal(w11Cleared.report.custom_sections.length, 3);
  assert.deepEqual(w11Cleared.report.custom_sections[0].items, []);
  assert.equal(w11Cleared.report.custom_sections[2].markdown, '');

  // Public payload omits disabled custom_sections (enabled: false) and freezes roadmap_snapshot on sealed source period
  const publicDoc = await buildPublicBoardReportPayload(store, '101', 'acme/sci', null, '2099-W10');
  assert.deepEqual(publicDoc.report.custom_sections.map(s => s.title), ['生态建设', '客户情况介绍']);
  assert.equal(publicDoc.report.period_locked, true);
  assert.ok(publicDoc.report.sealed_at);
  assert.equal(publicDoc.report.roadmap_snapshot?.length, 2);

  // Unsealed active draft period without committed items can be deleted; unknown period fails with 404
  await saveBoardReportPeriod(store, '101', '2099-W12', {
    expected_revision: 0,
    period_label: '3/16 – 3/22',
    executive_summary: '未提交草稿',
  }, 'u-admin');
  const deleted = await deleteBoardReportPeriod(store, '101', '2099-W12', 'u-admin');
  assert.equal(deleted.deleted, true);
  await assert.rejects(
    () => deleteBoardReportPeriod(store, '101', '2099-W12', 'u-admin'),
    err => err.status === 404 && err.code === 'board_report_not_found',
  );

  // Unknown requested period degrades cleanly without throwing
  const missingBundle = await readBoardReportBundle(store, '101', '2099-W50');
  assert.equal(missingBundle.requested_period_missing, true);
  assert.equal(missingBundle.report, null);
  assert.equal(missingBundle.periods.length, 2);
});

test('extension summary.json aggregation isolates corrupt/oversized/symlinked/secret files and defends legacy reserved management slug', async t => {
  const store = await setupRepoFixture(t);
  configurePublicBoard(store, { publicBoardOrigin: 'https://boards.example.test' });
  const now = new Date().toISOString();
  const activeDir = mkdtempSync(join(tmpdir(), 'board-report-ext-'));
  t.after(() => rmSync(activeDir, { recursive: true, force: true }));

  // Seed enabled custom tabs: valid nightly, corrupt json, oversized, symlink, secret-bearing, disabled, and legacy reserved 'management' row.
  for (const [id, slug, title, order, enabled] of [
    ['e1', 'nightly', 'Nightly', 10, 1],
    ['e2', 'perf', 'Perf', 20, 1],
    ['e3', 'corrupt', 'Corrupt', 30, 1],
    ['e4', 'huge', 'Huge', 40, 1],
    ['e5', 'sym', 'Sym', 50, 1],
    ['e6', 'secret-tab', 'Secret', 60, 1],
    ['e7', 'disabled-tab', 'Disabled', 70, 0],
    ['e8', 'management', 'Legacy Mgmt Ext', 80, 1],
  ]) {
    await seed(store, `INSERT INTO public_board_extensions(id,repository_id,slug,title,sort_order,enabled,command,created_by,updated_by,created_at,updated_at)
      VALUES(?,'101',?,?,?,?,'echo ok','u1','u1',?,?)`, id, slug, title, order, enabled, now, now);
    mkdirSync(join(activeDir, 'board/apps', slug), { recursive: true });
    writeFileSync(join(activeDir, 'board/apps', slug, 'index.html'), '<h1>ok</h1>');
  }

  writeFileSync(join(activeDir, 'board/apps/nightly/summary.json'), JSON.stringify({
    title: 'Nightly 回归',
    status: 'good',
    headline: { value: '98.2%', label: 'Nightly 通过 (164/167)' },
    badges: [{ text: '3 用例失败待查', tone: 'warn' }],
    notes: ['12/27 04:00 完成 · 3 项 GPU 边缘用例失败'],
    updated_at: '2026-12-27T04:00:00Z',
  }));
  writeFileSync(join(activeDir, 'board/apps/perf/summary.json'), JSON.stringify({
    title: '性能压测',
    status: 'good',
    badges: [{ text: '性能吞吐 +12%', tone: 'good' }],
    notes: ['32 节点压测基线无回退'],
  }));
  writeFileSync(join(activeDir, 'board/apps/corrupt/summary.json'), '{not-valid-json');
  writeFileSync(join(activeDir, 'board/apps/huge/summary.json'), JSON.stringify({ title: 'Huge', notes: ['a'.repeat(BOARD_REPORT_LIMITS.max_extension_summary_bytes + 100)] }));
  const outsideFile = join(activeDir, 'outside.json');
  writeFileSync(outsideFile, JSON.stringify({ title: 'Escaped', notes: ['must not be read'] }));
  symlinkSync(outsideFile, join(activeDir, 'board/apps/sym/summary.json'));
  writeFileSync(join(activeDir, 'board/apps/secret-tab/summary.json'), JSON.stringify({
    title: 'Leaked',
    notes: ['ghp_1234567890abcdefghij1234567890'],
  }));
  writeFileSync(join(activeDir, 'board/apps/disabled-tab/summary.json'), JSON.stringify({
    title: 'Disabled',
    notes: ['should not appear'],
  }));
  writeFileSync(join(activeDir, 'board/apps/management/summary.json'), JSON.stringify({
    title: 'Hijack',
    notes: ['reserved slug must be ignored'],
  }));

  const summaries = await readPublishedExtensionSummaries(store, '101', activeDir);
  assert.deepEqual(summaries.map(s => s.slug), ['nightly', 'perf']);
  assert.equal(summaries[0].headline.value, '98.2%');
  assert.equal(summaries[0].href, '#nightly');
  assert.equal(summaries[1].badges[0].text, '性能吞吐 +12%');

  // Legacy reserved slug 'management' is filtered out of manifest.json, yet remains listable and deletable for cleanup!
  const manifestExts = await buildManifestExtensions(store, '101', new Set(['nightly', 'management']));
  assert.equal(manifestExts.some(e => e.slug === 'management'), false, 'reserved management slug must never appear in manifest');
  assert.equal((await listBoardExtensions(store, '101')).some(e => e.slug === 'management'), true);
  const removedLegacy = await deleteBoardExtensionRecord(store, '101', 'management', 'u-admin');
  assert.equal(removedLegacy.deleted, true);
});

test('servePublishedBoard serves GET /boards/<owner>/<repo>/data/report.json with caching, ETag/304, instant invalidation, and live redaction', async t => {
  const store = await setupRepoFixture(t);
  clearPublicBoardServeCaches(store);
  const activeDir = mkdtempSync(join(tmpdir(), 'board-report-serve-'));
  t.after(() => rmSync(activeDir, { recursive: true, force: true }));
  mkdirSync(join(activeDir, 'board/data'), { recursive: true });
  writeFileSync(join(activeDir, 'board/data/snapshot.json'), JSON.stringify({ repo: 'acme/sci', sections: {} }));
  await seed(store, `INSERT INTO public_board_jobs(account_id,repository_id,generation,collected_generation,active_path,attempts,next_attempt,last_collected_at)
    VALUES('acc1','101',1,1,?,0,0,1700000000000)`, activeDir);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const handled = await servePublishedBoard(store, req, res, url, { independentHost: true }, {
        boardRedactorForRepo: (s, id) => configuredRedactor(s, id),
        regularFileExists: async target => { try { return (await stat(target)).isFile(); } catch { return false; } },
      });
      if (!handled) { res.writeHead(404); res.end('not_found'); }
    } catch (err) {
      res.writeHead(err.status || 500);
      res.end(String(err.code || err.message));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  configurePublicBoard(store, { publicBoardOrigin: baseUrl });

  await saveBoardReportPeriod(store, '101', '2099-W10', {
    period_label: '3/2 – 3/8',
    executive_summary: '第一版总结',
  }, 'u-admin');

  // 1. First request misses cache, returns 200 with ETag
  const r1 = await fetch(`${baseUrl}/boards/acme/sci/data/report.json`);
  assert.equal(r1.status, 200);
  const etag1 = r1.headers.get('etag');
  assert.ok(etag1);
  const body1 = await r1.json();
  assert.equal(body1.report.executive_summary, '第一版总结');
  const stats1 = getPublicBoardServeCacheStats();
  assert.equal(stats1.reportMisses, 1);

  // 2. Conditional GET with matching ETag returns 304 from cache
  const r2 = await fetch(`${baseUrl}/boards/acme/sci/data/report.json`, { headers: { 'If-None-Match': etag1 } });
  assert.equal(r2.status, 304);
  const stats2 = getPublicBoardServeCacheStats();
  assert.equal(stats2.reportHits, 1);

  // 3. Updating report immediately invalidates cache -> next request returns updated content and new ETag (< 1s, zero rebuild)
  await saveBoardReportPeriod(store, '101', '2099-W10', {
    expected_revision: 1,
    period_label: '3/2 – 3/8',
    executive_summary: '第二版秒级直出总结',
  }, 'u-admin');
  const r3 = await fetch(`${baseUrl}/boards/acme/sci/data/report.json`, { headers: { 'If-None-Match': etag1 } });
  assert.equal(r3.status, 200);
  const etag3 = r3.headers.get('etag');
  assert.notEqual(etag3, etag1);
  const body3 = await r3.json();
  assert.equal(body3.report.executive_summary, '第二版秒级直出总结');

  // 4. Reserved slug /apps/management/ and editor-only inline assets are strictly blocked (404) on public serve
  const rReserved = await fetch(`${baseUrl}/boards/acme/sci/apps/management/`);
  assert.equal(rReserved.status, 404);
  const rEditorJs = await fetch(`${baseUrl}/boards/acme/sci/__editor__/management-inline-editor.js`);
  assert.equal(rEditorJs.status, 404);
  const rEditorCss = await fetch(`${baseUrl}/boards/acme/sci/__editor__/management-inline-editor.css`);
  assert.equal(rEditorCss.status, 404);

  // 5. Authenticated builtin editor-preview serves inline editor assets exclusively inside preview session
  clearEditorPreviewSessions();
  const previewServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const m = /^\/boards\/([^/]+\/[^/]+)\/editor-preview\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
      if (m) {
        const handled = await serveEditorPreviewAsset(store, req, res, url, {
          kind: 'independent_origin',
          repoKey: m[1],
          token: m[2],
          subpath: m[3],
          boardRedactorForRepo: (s, id) => configuredRedactor(s, id),
          regularFileExists: async target => { try { return (await stat(target)).isFile(); } catch { return false; } },
        });
        if (handled) return;
      }
      res.writeHead(404);
      res.end('not_found');
    } catch (err) {
      res.writeHead(err.status || 500);
      res.end(String(err.code || err.message));
    }
  });
  previewServer.listen(0, '127.0.0.1');
  await once(previewServer, 'listening');
  t.after(() => new Promise(resolve => { previewServer.close(resolve); previewServer.closeAllConnections?.(); }));
  const previewBase = `http://127.0.0.1:${previewServer.address().port}`;
  configurePublicBoard(store, { publicBoardOrigin: previewBase });

  const session = await issueBuiltinEditorPreviewSession(store, activeDir, '101', { tab: 'management' }, {
    consoleOrigin: 'https://console.example.test',
    principalId: 'u-admin',
  });
  const previewRootUrl = session.preview_url.split('#')[0];
  const prevHtmlRes = await fetch(previewRootUrl);
  assert.equal(prevHtmlRes.status, 200);
  const prevHtml = await prevHtmlRes.text();
  assert.match(prevHtml, /__editor__\/management-inline-editor\.js/);
  assert.match(prevHtml, /__editor__\/management-inline-editor\.css/);

  const prevJsRes = await fetch(`${previewRootUrl}__editor__/management-inline-editor.js`);
  assert.equal(prevJsRes.status, 200);
  assert.match(await prevJsRes.text(), /GSBManagementInlineEditor/);

  const prevCssRes = await fetch(`${previewRootUrl}__editor__/management-inline-editor.css`);
  assert.equal(prevCssRes.status, 200);
  assert.match(await prevCssRes.text(), /\.ie-page/);
});

test('plan commitment governance freezes elapsed/superseded next_week_plan and enforces append-only progress & audited adjustment/closure', async t => {
  const store = await setupRepoFixture(t);

  // 1. ISO week seal fallback boundary defaults to Beijing Tuesday 00:00 (Asia/Shanghai = Monday 16:00 UTC)
  const w52End = isoWeekEndUtcMs('2026-W52');
  assert.equal(w52End, Date.UTC(2026, 11, 28, 16, 0, 0));
  assert.deepEqual(computeNextWeekPlanLock('2026-W52', { hasNewerPeriod: false, nowMs: w52End - 1000 }), {
    locked: false,
    reason: null,
  });
  assert.deepEqual(computeNextWeekPlanLock('2026-W52', { hasNewerPeriod: false, nowMs: w52End }), {
    locked: true,
    reason: 'period_elapsed',
  });
  assert.deepEqual(computeNextWeekPlanLock('2026-W52', { hasNewerPeriod: true, nowMs: w52End - 86_400_000 }), {
    locked: true,
    reason: 'superseded_by_newer_period',
  });

  // 2. While inside 2026-W52 (before Beijing Monday 00:00), period can be created and updated freely
  const duringW52 = w52End - 3_600_000;
  const created = await saveBoardReportPeriod(store, '101', '2026-W52', {
    expected_revision: 0,
    period_label: '12/21 – 12/27',
    executive_summary: '初稿',
    next_week_plan: [
      { id: 'nw_release', title: '完成 v2.5 正式版发版', target: '0 阻塞回归', owner: '发版组' },
    ],
  }, 'u-admin', { nowMs: duringW52 });
  assert.equal(created.report.period_locked, false);
  assert.equal(created.report.next_week_plan_locked, false);

  const editedBeforeEnd = await saveBoardReportPeriod(store, '101', '2026-W52', {
    expected_revision: 1,
    executive_summary: '定稿前更新',
    next_week_plan: [
      { id: 'nw_release', title: '完成 v2.5 正式版发版', target: '0 阻塞回归且完成灰度', owner: '发版组' },
      { id: 'nw_perf', title: '32 节点压测回归', target: '吞吐不降级', owner: '性能组' },
    ],
  }, 'u-admin', { nowMs: duringW52 });
  assert.equal(editedBeforeEnd.report.next_week_plan.length, 2);

  // 3. Once Beijing Monday 00:00 arrives, the ENTIRE elapsed period is permanently locked against ANY edit or deletion
  const afterW52 = w52End + 60_000;
  const readElapsed = await readBoardReportBundle(store, '101', '2026-W52', { nowMs: afterW52 });
  assert.equal(readElapsed.report.period_locked, true);
  assert.equal(readElapsed.report.period_lock_reason, 'period_elapsed');
  assert.equal(readElapsed.report.next_week_plan_locked, true);
  assert.equal(readElapsed.report.next_week_plan_lock_reason, 'period_elapsed');

  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W52', {
      expected_revision: 2,
      next_week_plan: [
        { id: 'nw_release', title: '偷偷删掉第二条', target: '', owner: '' },
      ],
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'board_report_period_locked',
  );
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W52', {
      expected_revision: 2,
      executive_summary: '尝试回改过去周报总评',
      next_week_plan: editedBeforeEnd.report.next_week_plan,
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'board_report_period_locked',
  );
  await assert.rejects(
    () => deleteBoardReportPeriod(store, '101', '2026-W52', 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'board_report_period_delete_forbidden',
  );

  // 4. Rollover to 2026-W53 locks carried-over weekly_plan items with original commitment baseline and seals 2026-W52
  const rolled = await rolloverBoardReportPeriod(store, '101', '2026-W53', {
    source_period_key: '2026-W52',
    period_label: '12/28 – 1/3',
  }, 'u-admin', { nowMs: afterW52 });
  assert.equal(rolled.carried_items, 2);
  const [c1, c2] = rolled.report.weekly_plan;
  assert.equal(c1.locked_plan, true);
  assert.equal(c1.origin_period_key, '2026-W52');
  assert.equal(c1.origin_item_id, 'nw_release');
  assert.equal(c1.original_title, '完成 v2.5 正式版发版');
  assert.equal(c1.original_target, '0 阻塞回归且完成灰度');
  assert.equal(c1.original_owner, '发版组');

  // 5. Reject silent deletion of a committed item
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W53', {
      expected_revision: 1,
      weekly_plan: [c1],
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'board_report_committed_item_delete_forbidden',
  );

  // 6. Reject silent title edit or unlocking of a committed item
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W53', {
      expected_revision: 1,
      weekly_plan: [{ ...c1, title: '静默改名' }, c2],
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'board_report_committed_item_edit_forbidden',
  );
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W53', {
      expected_revision: 1,
      weekly_plan: [{ ...c1, locked_plan: false }, c2],
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'board_report_committed_item_edit_forbidden',
  );

  // 7. Reject marking adjusted/closed without matching change_log reason
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W53', {
      expected_revision: 1,
      weekly_plan: [{ ...c1, status: 'adjusted' }, c2],
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'board_report_adjustment_reason_required',
  );
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W53', {
      expected_revision: 1,
      weekly_plan: [c1, { ...c2, status: 'closed' }],
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'board_report_adjustment_reason_required',
  );

  // 8. Allow append-only progress_updates, audited adjustment/closure, and adding ad-hoc weekly items
  const updatedW53 = await saveBoardReportPeriod(store, '101', '2026-W53', {
    expected_revision: 1,
    weekly_plan: [
      {
        ...c1,
        status: 'adjusted',
        progress: 60,
        progress_updates: [{ id: 'pu_1', at: '2026-12-28T08:00:00.000Z', text: 'RC2 已完成灰度部署' }],
        change_log: [{ id: 'cl_1', at: '2026-12-28T09:00:00.000Z', action: 'defer', reason: '等待外部集群升级窗口顺延两天', adjusted_title: '1/2 完成 v2.5 正式版发版' }],
      },
      {
        ...c2,
        status: 'closed',
        change_log: [{ id: 'cl_2', at: '2026-12-28T09:10:00.000Z', action: 'close', reason: '已合并入全链路 Nightly 自动回归，不再单列' }],
      },
      {
        id: 'wp_adhoc',
        title: '临时新增：紧急修复缓存穿透',
        status: 'done',
        progress: 100,
        note: '当日修复上线',
        refs: ['#501'],
      },
    ],
  }, 'u-admin', { nowMs: afterW52 });
  assert.equal(updatedW53.report.revision, 2);
  assert.equal(updatedW53.report.weekly_plan[0].progress_updates.length, 1);
  assert.equal(updatedW53.report.weekly_plan[0].change_log[0].action, 'defer');
  assert.equal(updatedW53.report.weekly_plan[1].status, 'closed');
  assert.equal(updatedW53.report.weekly_plan[2].locked_plan, undefined);
  assert.equal(updatedW53.report.weekly_plan[2].origin_period_key, undefined);

  // 8b. Reject forging locked_plan/origin_period_key on newly added or existing ad-hoc weekly items
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W53', {
      expected_revision: 2,
      weekly_plan: [
        updatedW53.report.weekly_plan[0],
        updatedW53.report.weekly_plan[1],
        updatedW53.report.weekly_plan[2],
        {
          id: 'wp_forged',
          title: '伪造结转来源的新增事项',
          status: 'in_progress',
          progress: 10,
          locked_plan: true,
          origin_period_key: '2026-W52',
        },
      ],
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'invalid_board_report_field',
  );
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W53', {
      expected_revision: 2,
      weekly_plan: [
        updatedW53.report.weekly_plan[0],
        updatedW53.report.weekly_plan[1],
        { ...updatedW53.report.weekly_plan[2], locked_plan: true, origin_period_key: '2026-W52' },
      ],
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'invalid_board_report_field',
  );
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W53', {
      expected_revision: 2,
      weekly_plan: [
        updatedW53.report.weekly_plan[0],
        updatedW53.report.weekly_plan[1],
        updatedW53.report.weekly_plan[2],
        {
          id: 'wp_forged_origin_only',
          title: '仅伪造 origin_period_key 的新增事项',
          status: 'in_progress',
          progress: 10,
          origin_period_key: '2026-W52',
        },
      ],
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'invalid_board_report_field',
  );
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W53', {
      expected_revision: 2,
      weekly_plan: [
        updatedW53.report.weekly_plan[0],
        updatedW53.report.weekly_plan[1],
        updatedW53.report.weekly_plan[2],
        {
          id: 'wp_forged_origin_item_only',
          title: '仅伪造 origin_item_id 的新增事项',
          status: 'in_progress',
          progress: 10,
          origin_item_id: 'nw_fake_1',
        },
      ],
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'invalid_board_report_field',
  );

  // 9. Reject tampering with or truncating historical progress_updates / change_log
  const [u1, u2, uAdhoc] = updatedW53.report.weekly_plan;
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W53', {
      expected_revision: 2,
      weekly_plan: [{ ...u1, progress_updates: [] }, u2, uAdhoc],
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'board_report_audit_log_tampered',
  );
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W53', {
      expected_revision: 2,
      weekly_plan: [{ ...u1, change_log: [{ ...u1.change_log[0], reason: '篡改历史原因' }] }, u2, uAdhoc],
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'board_report_audit_log_tampered',
  );

  // 10. Reject overwrite rollover once target period already has recorded progress/change audit trail (both locked & unlocked items)
  await assert.rejects(
    () => rolloverBoardReportPeriod(store, '101', '2026-W53', {
      source_period_key: '2026-W52',
      overwrite: true,
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 409 && err.code === 'board_report_committed_item_delete_forbidden',
  );

  // Also protect unlocked ad-hoc weekly items that have recorded progress_updates or change_log
  await saveBoardReportPeriod(store, '101', '2027-W01', {
    expected_revision: 0,
    weekly_plan: [
      {
        id: 'wp_manual_audited',
        title: '手工创建带进展记录事项',
        status: 'in_progress',
        progress: 40,
        progress_updates: [{ id: 'pu_m1', at: '2026-12-28T10:00:00.000Z', text: '已记录首条进展' }],
      },
    ],
  }, 'u-admin', { nowMs: afterW52 });
  await assert.rejects(
    () => rolloverBoardReportPeriod(store, '101', '2027-W01', {
      source_period_key: '2026-W52',
      overwrite: true,
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 409 && err.code === 'board_report_committed_item_delete_forbidden',
  );
});

test('public-board serve caches enforce byte ceilings, proactive TTL sweeps, and immediate stale-snapshot eviction', async t => {
  const store = await setupRepoFixture(t);
  const work = mkdtempSync(join(tmpdir(), 'board-serve-cache-'));
  t.after(() => {
    setPublicBoardServeCacheLimitsForTest(null);
    clearPublicBoardServeCaches(store);
    rmSync(work, { recursive: true, force: true });
  });

  const makeSnapshot = (name, note) => {
    const dir = join(work, name);
    mkdirSync(join(dir, 'board/data'), { recursive: true });
    writeFileSync(join(dir, 'board/data/manifest.json'), JSON.stringify({ generated_at: '2026-12-28T00:00:00Z', note }));
    writeFileSync(join(dir, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: 'acme/sci' }, note }));
    return dir;
  };
  const snap1 = makeSnapshot('snapshot-a1', 'v1');
  const snap2 = makeSnapshot('snapshot-b2', 'v2');

  const fingerprint = (await import('../../../../dist/core/redaction.js')).configuredRedactorFingerprint(store);
  await seed(
    store,
    `INSERT INTO public_board_jobs(account_id,repository_id,generation,collected_generation,active_path,redaction_fingerprint,attempts,next_attempt,last_collected_at)
     VALUES('acc1','101',1,1,?,?,0,0,1700000000000)`,
    snap1,
    fingerprint,
  );
  await saveBoardReportPeriod(store, '101', '2026-W51', { period_label: 'W51', executive_summary: 'summary-w51 '.repeat(40) }, 'u-admin');
  await saveBoardReportPeriod(store, '101', '2026-W52', { period_label: 'W52', executive_summary: 'summary-w52 '.repeat(40) }, 'u-admin');

  clearPublicBoardServeCaches(store);
  setPublicBoardServeCacheLimitsForTest({
    maxReportEntries: 10,
    maxReportBytes: 2200,
    maxAssetMetaEntries: 10,
    maxAssetMetaBytes: 8192,
    reportTtlMs: 100,
    assetMetaTtlMs: 100,
    sweepIntervalMs: 60_000,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const handled = await servePublishedBoard(store, req, res, url, { independentHost: true }, {
        boardRedactorForRepo: (s, id) => configuredRedactor(s, id),
        regularFileExists: async target => { try { return (await stat(target)).isFile(); } catch { return false; } },
      });
      if (!handled) {
        res.writeHead(404);
        res.end('not_found');
      }
    } catch (err) {
      res.writeHead(err.status || 500);
      res.end(String(err.code || err.message));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  configurePublicBoard(store, { publicBoardOrigin: baseUrl });

  // 1. Populate snap1 asset meta + two report periods; byte ceiling caps total report bytes strictly.
  assert.equal((await fetch(`${baseUrl}/boards/acme/sci/data/manifest.json`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/boards/acme/sci/data/report.json?period=2026-W51`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/boards/acme/sci/data/report.json?period=2026-W52`)).status, 200);
  let usage = getPublicBoardStoreCacheUsageForTest(store);
  assert.ok(usage.reportBytes <= 2200, `report cache bytes exceeded ceiling: ${usage.reportBytes}`);
  assert.equal(usage.metaEntries, 1);

  // 2. Switching active_path immediately evicts stale snap1 entries from both assetMetaCache and boardReportCache.
  await seed(store, `UPDATE public_board_jobs SET active_path=? WHERE repository_id='101'`, snap2);
  const statsBeforeSwitch = getPublicBoardServeCacheStats();
  assert.equal((await fetch(`${baseUrl}/boards/acme/sci/data/manifest.json`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/boards/acme/sci/data/report.json?period=2026-W52`)).status, 200);
  const statsAfterSwitch = getPublicBoardServeCacheStats();
  assert.ok(statsAfterSwitch.snapshotEvictions > statsBeforeSwitch.snapshotEvictions, 'stale snapshot entries must be evicted on active_path change');
  usage = getPublicBoardStoreCacheUsageForTest(store);
  assert.equal(usage.metaEntries, 1, 'only new snapshot meta entry remains');

  // 3. Proactive TTL sweep drops expired entries and resets byte totals to 0.
  sweepPublicBoardServeCachesForTest(Date.now() + 1000);
  usage = getPublicBoardStoreCacheUsageForTest(store);
  assert.equal(usage.reportEntries, 0);
  assert.equal(usage.reportBytes, 0);
  assert.equal(usage.metaEntries, 0);
  assert.equal(usage.metaBytes, 0);
});

test('board reports persist legacy_issues, quality_tasks, and project-level boolean filter_groups with rollover carry-over, depth/secret validation, and public payload exposure', async t => {
  const store = await setupRepoFixture(t);

  // 1. Save project-level PR & Issue boolean filter_groups (AND / OR / NOT)
  const ruleBugHigh = {
    op: 'and',
    rules: [
      { op: 'label', label: 'type/bug' },
      { op: 'or', rules: [{ op: 'label', label: 'priority/p0' }, { op: 'label', label: 'priority/p1' }] },
      { op: 'not', rule: { op: 'label', label: 'wontfix' } },
    ],
  };
  assert.equal(evaluateBoardReportLabelRule(ruleBugHigh, ['Type/Bug', 'priority/p1']), true);
  assert.equal(evaluateBoardReportLabelRule(ruleBugHigh, ['type/bug', 'priority/p0', 'wontfix']), false);

  const savedSettings = await saveBoardReportRoadmap(store, '101', {
    expected_revision: 1,
    roadmap: [{ id: 'rm_1', title: 'M1 稳定性', target_date: '2027-01', status: 'on_track', progress: 50, summary: '' }],
    filter_groups: {
      prs: [{ id: 'prg_1', title: '高优缺陷 PR', scope: 'open', rule: ruleBugHigh, max_items: 25 }],
      issues: [{ id: 'isg_1', title: '高优缺陷 Issue', scope: 'all', rule: ruleBugHigh, max_items: 30 }],
    },
  }, 'u-admin', { requireExpectedRevision: true });
  assert.equal(savedSettings.filter_groups.prs.length, 1);
  assert.equal(savedSettings.filter_groups.prs[0].title, '高优缺陷 PR');
  assert.equal(savedSettings.filter_groups.issues[0].scope, 'all');
  assert.equal(savedSettings.filter_groups.issues[0].max_items, 30);

  // Reject over-deep rule AST (> max_filter_rule_depth = 5)
  const tooDeep = {
    op: 'not',
    rule: { op: 'not', rule: { op: 'not', rule: { op: 'not', rule: { op: 'not', rule: { op: 'label', label: 'deep' } } } } },
  };
  await assert.rejects(
    () => saveBoardReportRoadmap(store, '101', {
      expected_revision: savedSettings.revision,
      filter_groups: { prs: [{ title: '过深规则', scope: 'open', rule: tooDeep }] },
    }, 'u-admin', { requireExpectedRevision: true }),
    err => err.status === 400 && err.code === 'invalid_board_report_field',
  );

  // Reject secrets inside filter group title (fail-closed)
  await assert.rejects(
    () => saveBoardReportRoadmap(store, '101', {
      expected_revision: savedSettings.revision,
      filter_groups: {
        prs: [{ title: 'ghp_1234567890abcdefghijklmnopqrstuvwxyz', scope: 'open', rule: { op: 'label', label: 'bug' } }],
      },
    }, 'u-admin', { requireExpectedRevision: true }),
    err => err.status === 400 && err.code === 'board_report_secret_blocked',
  );

  // 2. Save period with legacy_issues and quality_tasks
  const savedPeriod = await saveBoardReportPeriod(store, '101', '2026-W52', {
    expected_revision: 0,
    period_label: '12/21 – 12/27',
    health_status: 'on_track',
    executive_summary: '遗留问题与质量加固验证',
    legacy_issues: [
      { id: 'leg_open', title: '跨区心跳偶发超时', status: 'at_risk', progress: 40, owner: '内核组', note: '持续抓包', refs: ['#29'] },
      { id: 'leg_done', title: '旧版日志轮转泄漏', status: 'done', progress: 100, owner: '运维组', note: '已彻底修复', refs: ['#28'] },
    ],
    weekly_plan: [{ id: 'wp_1', title: '推进主干稳定性', status: 'done', progress: 100, note: '', refs: [] }],
    next_week_plan: [{ id: 'nw_1', title: '完成压测验收', target: 'P99 < 50ms', owner: '发版组' }],
    quality_tasks: [
      { id: 'qt_active', title: '补齐长稳内存压测门禁', status: 'in_progress', progress: 60, owner: '质量组', note: '24h 压测', refs: ['#30'] },
      { id: 'qt_closed', title: '清理过时测试用例', status: 'closed', progress: 100, owner: '质量组', note: '已收口', refs: [] },
    ],
  }, 'u-admin');
  assert.equal(savedPeriod.report.legacy_issues.length, 2);
  assert.equal(savedPeriod.report.quality_tasks.length, 2);

  // 3. Rollover carries unfinished legacy_issues & quality_tasks while dropping done/closed items
  const rolled = await rolloverBoardReportPeriod(store, '101', '2026-W53', {
    source_period_key: '2026-W52',
    period_label: '12/28 – 1/3',
  }, 'u-admin');
  assert.deepEqual(rolled.report.legacy_issues.map(i => i.id), ['leg_open']);
  assert.deepEqual(rolled.report.quality_tasks.map(i => i.id), ['qt_active']);
  assert.equal(rolled.report.weekly_plan.length, 1);
  assert.equal(rolled.report.weekly_plan[0].locked_plan, true);

  // 4. Public report.json payload exposes filter_groups, legacy_issues, and quality_tasks
  const pub = await buildPublicBoardReportPayload(store, '101', 'acme/sci', null, '2026-W53');
  assert.equal(pub.filter_groups.prs.length, 1);
  assert.equal(pub.filter_groups.issues.length, 1);
  assert.deepEqual(pub.report?.legacy_issues.map(i => i.id), ['leg_open']);
  assert.deepEqual(pub.report?.quality_tasks.map(i => i.id), ['qt_active']);
});

test('global report seal schedule (default Beijing Tuesday 00:00 fallback), archival snapshot playback, and automatic weekly rollover', async t => {
  const store = await setupRepoFixture(t);
  assert.ok(BOARD_REPORT_LIMITS.max_periods_per_repo >= 5000, 'period ceiling supports multi-year history without loss');

  // 1. Default global fallback schedule is Beijing Tuesday 00:00 (Asia/Shanghai, weekday 2, 00:00, auto_rollover=true)
  assert.deepEqual(readBoardReportSchedule(store), DEFAULT_BOARD_REPORT_SCHEDULE);
  assert.equal(DEFAULT_BOARD_REPORT_SCHEDULE.weekday, 2);
  const w52BeijingCutoff = isoWeekEndUtcMs('2026-W52', DEFAULT_BOARD_REPORT_SCHEDULE);
  // 2026-W52 starts Mon 2026-12-21; next week Tue 2026-12-29 00:00 CST == Mon 2026-12-28 16:00 UTC
  assert.equal(w52BeijingCutoff, Date.UTC(2026, 11, 28, 16, 0, 0));

  // Local calendar ISO week switches right at Beijing Monday 00:00 (Sunday 16:00 UTC)
  const w52MondayCutoff = Date.UTC(2026, 11, 27, 16, 0, 0);
  assert.equal(currentIsoWeekPeriod(w52MondayCutoff - 1000, DEFAULT_BOARD_REPORT_SCHEDULE).period_key, '2026-W52');
  assert.equal(currentIsoWeekPeriod(w52MondayCutoff, DEFAULT_BOARD_REPORT_SCHEDULE).period_key, '2026-W53');

  // 2. Global schedule validation & customization
  await assert.rejects(
    () => saveBoardReportSchedule(store, { timezone: 'Mars/Phobos' }, 'u-admin'),
    err => err.status === 400 && err.code === 'invalid_board_report_schedule_timezone',
  );
  await assert.rejects(
    () => saveBoardReportSchedule(store, { weekday: 9 }, 'u-admin'),
    err => err.status === 400 && err.code === 'invalid_board_report_schedule_weekday',
  );
  await assert.rejects(
    () => saveBoardReportSchedule(store, { time: '25:00' }, 'u-admin'),
    err => err.status === 400 && err.code === 'invalid_board_report_schedule_time',
  );

  const noonSchedule = await saveBoardReportSchedule(store, {
    timezone: 'Asia/Shanghai',
    weekday: 1,
    time: '12:00',
    auto_rollover: true,
  }, 'u-admin');
  assert.equal(noonSchedule.time, '12:00');
  assert.equal(isoWeekEndUtcMs('2026-W52', noonSchedule), Date.UTC(2026, 11, 28, 4, 0, 0));
  assert.equal(computePeriodLock('2026-W52', {
    hasNewerPeriod: false,
    nowMs: Date.UTC(2026, 11, 28, 3, 59, 0),
    schedule: noonSchedule,
  }).locked, false);
  assert.equal(computePeriodLock('2026-W52', {
    hasNewerPeriod: false,
    nowMs: Date.UTC(2026, 11, 28, 4, 0, 0),
    schedule: noonSchedule,
  }).locked, true);

  // Reset to default Beijing Monday 00:00
  await saveBoardReportSchedule(store, DEFAULT_BOARD_REPORT_SCHEDULE, 'u-admin');

  // 3. Seed published snapshot.json + extension summary.json + W52 report before Beijing Monday 00:00
  const activeDir = mkdtempSync(join(tmpdir(), 'board-report-archive-'));
  t.after(() => rmSync(activeDir, { recursive: true, force: true }));
  mkdirSync(join(activeDir, 'board/data'), { recursive: true });
  mkdirSync(join(activeDir, 'board/apps/nightly'), { recursive: true });
  writeFileSync(join(activeDir, 'board/data/snapshot.json'), JSON.stringify({
    repo: 'acme/sci',
    repo_url: 'https://github.com/acme/sci',
    generated_at: '2026-12-27T15:50:00.000Z',
    sections: {
      prs: {
        data: {
          open_count: 5,
          merged_30d: 18,
          items: [{ number: 52, title: 'W52 PR snapshot item', labels: [{ name: 'type/bug' }] }],
          trend: { start: '2026-12-26', end: '2026-12-27', complete: true, open: [4, 5], opened: [1, 2], merged: [1, 1], closed_unmerged: [0, 0] },
        },
      },
      issues: {
        data: {
          open_count: 9,
          items: [{ number: 152, title: 'W52 Issue snapshot item', labels: [{ name: 'type/bug' }] }],
          label_catalog: ['type/bug', 'priority/high'],
          trend: { start: '2026-12-26', end: '2026-12-27', complete: true, open: [8, 9], opened: [2, 1], closed: [1, 0] },
        },
      },
      ci: { data: { main: { success_rate: 96.5, success: 20, total: 21 } } },
    },
  }));
  writeFileSync(join(activeDir, 'board/apps/nightly/summary.json'), JSON.stringify({
    title: 'Nightly 回归',
    status: 'good',
    headline: { value: '99.1%', label: 'W52 通过率' },
    notes: ['W52 历史快照摘要'],
  }));
  const nowIso = new Date(w52BeijingCutoff - 600_000).toISOString();
  await store.pg.sql`
    INSERT INTO public_board_jobs (account_id, repository_id, generation, collected_generation, active_path, next_attempt, last_collected_at, dirty_scopes)
    VALUES ('acc1', '101', 1, 1, ${activeDir}, 0, ${w52BeijingCutoff - 600_000}, 'all')
    ON CONFLICT (account_id, repository_id) DO UPDATE SET active_path = excluded.active_path`;
  await store.pg.sql`
    INSERT INTO public_board_extensions (id, repository_id, slug, title, sort_order, enabled, command, created_by, updated_by, created_at, updated_at)
    VALUES ('ext-nightly-arch', '101', 'nightly', 'Nightly 回归', 1, 1, 'node build.mjs', 'u1', 'u1', ${nowIso}, ${nowIso})`;

  await saveBoardReportRoadmap(store, '101', {
    expected_revision: 1,
    roadmap: [{ id: 'rm_w52', title: 'W52 里程碑基线', target_date: '2026-12', status: 'on_track', progress: 70, summary: 'W52 状态' }],
    filter_groups: {
      prs: [{ id: 'fg_w52', title: 'W52 缺陷 PR', scope: 'open', rule: { op: 'label', label: 'type/bug' }, max_items: 10 }],
      issues: [],
    },
  }, 'u-admin', { requireExpectedRevision: true });

  await saveBoardReportPeriod(store, '101', '2026-W52', {
    expected_revision: 0,
    period_label: '12/21 – 12/27',
    executive_summary: 'W52 总结',
    legacy_issues: [
      { id: 'leg_open', title: '未闭环遗留问题', status: 'at_risk', progress: 50, owner: '内核组', note: '', refs: [] },
      { id: 'leg_done', title: '已关闭遗留问题', status: 'done', progress: 100, owner: '内核组', note: '', refs: [] },
    ],
    next_week_plan: [{ id: 'nw_auto', title: 'W53 承接重点计划', target: '完成压测', owner: '研发组' }],
    quality_tasks: [{ id: 'qt_open', title: '补齐稳定性压测', status: 'in_progress', progress: 40, owner: '质量组', note: '', refs: [] }],
  }, 'u-admin', { nowMs: w52BeijingCutoff - 600_000 });

  // Before Beijing Monday 00:00: nothing seals or rolls over
  const beforeTick = await reconcileDueBoardReportPeriods(store, { nowMs: w52BeijingCutoff - 1000 });
  assert.deepEqual(beforeTick, { sealed: 0, rolled_over: 0, retried: 0, errors: 0 });

  // At exact Beijing Monday 00:00: W52 auto-seals with frozen snapshot and auto-rolls over to W53
  const atCutoff = await reconcileDueBoardReportPeriods(store, { nowMs: w52BeijingCutoff });
  assert.deepEqual(atCutoff, { sealed: 1, rolled_over: 1, retried: 0, errors: 0 });

  // Idempotent on subsequent ticks
  const repeatTick = await reconcileDueBoardReportPeriods(store, { nowMs: w52BeijingCutoff + 60_000 });
  assert.deepEqual(repeatTick, { sealed: 0, rolled_over: 0, retried: 0, errors: 0 });

  // Mutate live Roadmap, filter_groups, snapshot.json and summary.json during W53
  await saveBoardReportRoadmap(store, '101', {
    expected_revision: 2,
    roadmap: [{ id: 'rm_w53', title: 'W53 最新里程碑', target_date: '2027-01', status: 'done', progress: 100, summary: 'W53 已更新' }],
    filter_groups: { prs: [], issues: [] },
  }, 'u-admin', { requireExpectedRevision: true });
  writeFileSync(join(activeDir, 'board/data/snapshot.json'), JSON.stringify({
    repo: 'acme/sci',
    generated_at: '2026-12-29T10:00:00.000Z',
    sections: { prs: { data: { open_count: 99, items: [] } }, issues: { data: { open_count: 99, items: [] } } },
  }));
  writeFileSync(join(activeDir, 'board/apps/nightly/summary.json'), JSON.stringify({
    title: 'Nightly 回归',
    status: 'bad',
    headline: { value: '50.0%', label: 'W53 实时波动' },
  }));

  // Historical playback of 2026-W52 returns exact frozen W52 Roadmap, filter_groups, snapshot_slice and extension summary!
  const w52Pub = await buildPublicBoardReportPayload(store, '101', 'acme/sci', activeDir, '2026-W52');
  assert.equal(w52Pub.report?.period_locked, true);
  assert.ok(w52Pub.report?.sealed_at);
  assert.equal(w52Pub.report?.roadmap_snapshot?.[0]?.title, 'W52 里程碑基线');
  assert.equal(w52Pub.filter_groups.prs[0]?.title, 'W52 缺陷 PR');
  assert.equal(w52Pub.extension_summaries[0]?.headline?.value, '99.1%');
  assert.equal(w52Pub.report?.archive_snapshot?.snapshot_slice?.sections?.prs?.data?.open_count, 5);
  assert.equal(w52Pub.report?.archive_snapshot?.snapshot_slice?.sections?.issues?.data?.open_count, 9);

  // Active W53 has carried locked weekly_plan + unfinished legacy_issues & quality_tasks and uses live W53 roadmap/summaries
  const w53Pub = await buildPublicBoardReportPayload(store, '101', 'acme/sci', activeDir, '2026-W53');
  assert.equal(w53Pub.report?.weekly_plan[0]?.title, 'W53 承接重点计划');
  assert.equal(w53Pub.report?.weekly_plan[0]?.locked_plan, true);
  assert.deepEqual(w53Pub.report?.legacy_issues.map(i => i.id), ['leg_open']);
  assert.deepEqual(w53Pub.report?.quality_tasks.map(i => i.id), ['qt_open']);
  assert.equal(w53Pub.roadmap[0]?.title, 'W53 最新里程碑');
  assert.equal(w53Pub.extension_summaries[0]?.headline?.value, '50.0%');

  // Verify auto_rollover=false still seals elapsed W53 at next Beijing Monday 00:00 without auto-creating W01
  await saveBoardReportSchedule(store, { ...DEFAULT_BOARD_REPORT_SCHEDULE, auto_rollover: false }, 'u-admin');
  const w53Cutoff = isoWeekEndUtcMs('2026-W53', DEFAULT_BOARD_REPORT_SCHEDULE);
  const sealOnlyTick = await reconcileDueBoardReportPeriods(store, { nowMs: w53Cutoff });
  assert.deepEqual(sealOnlyTick, { sealed: 1, rolled_over: 0, retried: 0, errors: 0 });
  const periodsAfterSealOnly = await listBoardReportPeriods(store, '101', { nowMs: w53Cutoff });
  assert.deepEqual(periodsAfterSealOnly.map(p => p.period_key), ['2026-W53', '2026-W52']);
  assert.equal(periodsAfterSealOnly[0].period_locked, true);
  assert.equal(periodsAfterSealOnly[0].has_archive_snapshot, true);
});

test('reconcile isolates per-repo failures, rolls over max-length 50-item CJK next_week_plan within 256 KiB, captures snapshot when superseded without rollover, guards late seals, retries partial captures within grace window, and rejects backward rollover', async t => {
  const store = await setupRepoFixture(t);
  const now = new Date().toISOString();
  await seed(store, `INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('202','acme/beta','10','acc1')`);
  await seed(store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at) VALUES('acc1','202','1','acme/beta','10','acme',0,1,?)`, now);
  await seed(store, `INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('303','acme/stale','10','acc1')`);
  await seed(store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at) VALUES('acc1','303','1','acme/stale','10','acme',0,1,?)`, now);

  assert.equal(nextIsoWeekKey('2026-W52'), '2026-W53');
  assert.equal(nextIsoWeekKey('2026-W53'), '2027-W01');
  assert.equal(nextIsoWeekKey('2025-W52'), '2026-W01');

  const w52Cutoff = isoWeekEndUtcMs('2026-W52', DEFAULT_BOARD_REPORT_SCHEDULE);
  const beforeW52Cutoff = w52Cutoff - 3_600_000;
  assert.equal(isWithinArchiveCaptureWindow('2026-W52', w52Cutoff, DEFAULT_BOARD_REPORT_SCHEDULE), true);
  assert.equal(isWithinArchiveCaptureWindow('2026-W52', w52Cutoff + BOARD_REPORT_ARCHIVE_CAPTURE_GRACE_MS, DEFAULT_BOARD_REPORT_SCHEDULE), true);
  assert.equal(isWithinArchiveCaptureWindow('2026-W52', w52Cutoff + BOARD_REPORT_ARCHIVE_CAPTURE_GRACE_MS + 1, DEFAULT_BOARD_REPORT_SCHEDULE), false);

  const dir101 = mkdtempSync(join(tmpdir(), 'board-rep-101-'));
  const dir202 = mkdtempSync(join(tmpdir(), 'board-rep-202-'));
  const dir303 = mkdtempSync(join(tmpdir(), 'board-rep-303-'));
  t.after(() => {
    rmSync(dir101, { recursive: true, force: true });
    rmSync(dir202, { recursive: true, force: true });
    rmSync(dir303, { recursive: true, force: true });
  });
  mkdirSync(join(dir101, 'board/data'), { recursive: true });
  mkdirSync(join(dir202, 'board/data'), { recursive: true });
  mkdirSync(join(dir303, 'board/data'), { recursive: true });
  writeFileSync(join(dir101, 'board/data/snapshot.json'), JSON.stringify({
    repo: 'acme/sci',
    generated_at: '2026-12-27T15:50:00.000Z',
    sections: { prs: { data: { open_count: 11 } }, issues: { data: { open_count: 22 } } },
  }));
  // Intentionally leave dir202 without snapshot.json initially to test bounded-window partial capture retry!
  writeFileSync(join(dir303, 'board/data/snapshot.json'), JSON.stringify({
    repo: 'acme/stale',
    generated_at: '2026-12-30T08:00:00.000Z',
    sections: { prs: { data: { open_count: 99 } } },
  }));
  for (const [repoId, dir] of [['101', dir101], ['202', dir202], ['303', dir303]]) {
    await store.pg.sql`
      INSERT INTO public_board_jobs (account_id, repository_id, generation, collected_generation, active_path, next_attempt, last_collected_at, dirty_scopes)
      VALUES ('acc1', ${repoId}, 1, 1, ${dir}, 0, ${beforeW52Cutoff}, 'all')
      ON CONFLICT (account_id, repository_id) DO UPDATE SET active_path = excluded.active_path`;
  }

  // 1. Repo 101: 50 CJK next_week_plan items of 990 chars (~155 KiB saved; previously overflowed 256 KiB on rollover due to duplicated note)
  const bigCjkTarget = '核'.repeat(990);
  const fiftyItems = Array.from({ length: 50 }, (_, i) => ({
    id: `nw_big_${i + 1}`,
    title: `重点交付项 #${i + 1}`,
    target: bigCjkTarget,
    owner: '核心组',
  }));
  await saveBoardReportPeriod(store, '101', '2026-W52', {
    expected_revision: 0,
    period_label: '12/21 – 12/27',
    next_week_plan: fiftyItems,
  }, 'u-admin', { nowMs: beforeW52Cutoff });

  // 2. Repo 202: test creating a newer period without rollover -> immediately captures snapshot on W52;
  //    deleting mistaken blank W53 draft before W52 cutoff restores W52 to editable;
  //    and rolling over to an earlier period (2026-W50) is rejected / never seals W52.
  await saveBoardReportRoadmap(store, '202', {
    expected_revision: 1,
    roadmap: [{ id: 'rm_202', title: 'Beta M1', target_date: '2026-12', status: 'on_track', progress: 80, summary: '正常' }],
  }, 'u-admin', { requireExpectedRevision: true });
  await saveBoardReportPeriod(store, '202', '2026-W52', {
    expected_revision: 0,
    period_label: '12/21 – 12/27',
    next_week_plan: [{ id: 'nw_202', title: 'Beta 验收', target: '全绿', owner: '测试组' }],
  }, 'u-admin', { nowMs: beforeW52Cutoff });

  // Backward rollover: explicit newer source rejected; omitted source does NOT pick/seal newer W52!
  await assert.rejects(
    () => rolloverBoardReportPeriod(store, '202', '2026-W50', { source_period_key: '2026-W52' }, 'u-admin', { nowMs: beforeW52Cutoff }),
    err => err.status === 400 && err.code === 'invalid_board_report_rollover_source',
  );
  const backRoll = await rolloverBoardReportPeriod(store, '202', '2026-W50', {}, 'u-admin', { nowMs: beforeW52Cutoff });
  assert.equal(backRoll.source_period_key, null);
  assert.equal(backRoll.carried_items, 0);
  const w52StillEditable = await readBoardReportBundle(store, '202', '2026-W52', { nowMs: beforeW52Cutoff });
  assert.equal(w52StillEditable.report?.period_locked, false);
  assert.equal(w52StillEditable.report?.sealed_at, null);

  // Create blank W53 without rollover 1h before cutoff -> W52 is immediately sealed WITH frozen roadmap & archive snapshot!
  await saveBoardReportPeriod(store, '202', '2026-W53', {
    expected_revision: 0,
    period_label: '12/28 – 1/3',
    executive_summary: '误建的空白下周草稿',
  }, 'u-admin', { nowMs: beforeW52Cutoff });
  const w52AfterSuperseded = await readBoardReportBundle(store, '202', '2026-W52', { nowMs: beforeW52Cutoff });
  assert.equal(w52AfterSuperseded.report?.period_locked, true);
  assert.ok(w52AfterSuperseded.report?.sealed_at);
  assert.equal(w52AfterSuperseded.report?.sealed_by, 'system:superseded');
  assert.equal(w52AfterSuperseded.report?.roadmap_snapshot?.[0]?.title, 'Beta M1');
  assert.ok(w52AfterSuperseded.report?.archive_snapshot?.delivery_7d, 'superseded W52 captured delivery snapshot immediately');

  // Deleting mistaken blank unsealed W53 draft while W52 is still running restores W52 to editable!
  await deleteBoardReportPeriod(store, '202', '2026-W53', 'u-admin', { nowMs: beforeW52Cutoff + 60_000 });
  const w52Restored = await readBoardReportBundle(store, '202', '2026-W52', { nowMs: beforeW52Cutoff + 120_000 });
  assert.equal(w52Restored.report?.period_locked, false);
  assert.equal(w52Restored.report?.sealed_at, null);

  // 3. Repo 303: dormant old report 2026-W40 (12 weeks old at w52Cutoff)
  await saveBoardReportPeriod(store, '303', '2026-W40', {
    expected_revision: 0,
    period_label: '9/28 – 10/4',
    next_week_plan: [{ id: 'nw_old', title: '十月旧计划', target: '旧目标', owner: '旧组' }],
  }, 'u-admin', { nowMs: beforeW52Cutoff });
  // Clear initial sealed_at to simulate a pre-upgrade unsealed legacy 2026-W40 row
  await store.pg.sql`UPDATE public_board_reports SET sealed_at = NULL, sealed_by = NULL WHERE repository_id='303' AND period_key='2026-W40'`;

  // 4. Run reconcile at exact W52 Beijing Monday 00:00 cutoff:
  //    - Repo 101: seals W52 AND rolls over all 50 large CJK items into W53 within 256 KiB!
  //    - Repo 202: seals W52 (partial snapshot: snapshot.json missing, delivery_7d present) AND rolls over to W53!
  //    - Repo 303: seals overdue 2026-W40 WITHOUT fabricating Dec metrics AND WITHOUT auto-rolling W40 into W53!
  const tick1 = await reconcileDueBoardReportPeriods(store, { nowMs: w52Cutoff });
  assert.equal(tick1.errors, 0);
  assert.equal(tick1.rolled_over, 2, 'only 101 & 202 (immediately preceding W52) auto-rolled over');

  const r101W53 = await readBoardReportBundle(store, '101', '2026-W53', { nowMs: w52Cutoff });
  assert.equal(r101W53.report?.weekly_plan.length, 50);
  assert.equal(r101W53.report?.weekly_plan[0]?.original_target, bigCjkTarget);
  assert.equal(r101W53.report?.weekly_plan[49]?.original_target, bigCjkTarget);

  const r303Periods = await listBoardReportPeriods(store, '303', { nowMs: w52Cutoff });
  assert.deepEqual(r303Periods.map(p => p.period_key), ['2026-W40'], 'stale 2026-W40 must NOT auto-rollover into 2026-W53');
  const r303W40 = await readBoardReportBundle(store, '303', '2026-W40', { nowMs: w52Cutoff });
  assert.ok(r303W40.report?.sealed_at, 'stale 2026-W40 was sealed');
  assert.equal(r303W40.report?.roadmap_snapshot, null, 'stale 2026-W40 must NOT get late live roadmap');
  assert.equal(r303W40.report?.archive_snapshot, null, 'stale 2026-W40 must NOT get late live metrics');

  // 5. Partial capture retry for Repo 202 within the 6-hour grace window:
  //    At tick1, dir202 lacked snapshot.json, so snapshot_slice was null while delivery_7d existed.
  const r202W52Partial = await readBoardReportBundle(store, '202', '2026-W52', { nowMs: w52Cutoff });
  assert.equal(r202W52Partial.report?.archive_snapshot?.snapshot_slice, null);
  assert.ok(r202W52Partial.report?.archive_snapshot?.delivery_7d);

  // Within the 5-minute retry backoff window (+1 min), reconcile backs off rather than re-capturing every minute.
  const tickBackoff = await reconcileDueBoardReportPeriods(store, { nowMs: w52Cutoff + 60_000 });
  assert.deepEqual(tickBackoff, { sealed: 0, rolled_over: 0, retried: 0, errors: 0 });

  // Now snapshot.json becomes available 10 minutes after cutoff (> 5m backoff) -> reconcile retries & fills snapshot_slice!
  writeFileSync(join(dir202, 'board/data/snapshot.json'), JSON.stringify({
    repo: 'acme/beta',
    generated_at: '2026-12-27T16:08:00.000Z',
    sections: { prs: { data: { open_count: 7 } }, issues: { data: { open_count: 14 } } },
  }));
  const tick2 = await reconcileDueBoardReportPeriods(store, { nowMs: w52Cutoff + 600_000 });
  assert.equal(tick2.retried, 1);
  assert.equal(tick2.errors, 0);
  const r202W52Complete = await readBoardReportBundle(store, '202', '2026-W52', { nowMs: w52Cutoff + 600_000 });
  assert.equal(r202W52Complete.report?.archive_snapshot?.snapshot_slice?.sections?.prs?.data?.open_count, 7);
  assert.ok(r202W52Complete.report?.archive_snapshot?.delivery_7d);

  // Subsequent tick does not re-retry complete archive
  const tick3 = await reconcileDueBoardReportPeriods(store, { nowMs: w52Cutoff + 660_000 });
  assert.deepEqual(tick3, { sealed: 0, rolled_over: 0, retried: 0, errors: 0 });

  // 6. Genuine per-repo error isolation: inject a secret into repo 101's W53 next_week_plan via raw SQL
  //    so repo 101 fails fail-closed secret scan during W53 -> 2027-W01 rollover, while repo 202 STILL seals & rolls over!
  await store.pg.sql`
    UPDATE public_board_reports
       SET next_week_plan_json = ${JSON.stringify([{ id: 'nw_bad', title: 'leak ghp_1234567890abcdefghijklmnopqrstuvwxyz', target: '', owner: '' }])}
     WHERE repository_id = '101' AND period_key = '2026-W53'`;
  const w53Cutoff = isoWeekEndUtcMs('2026-W53', DEFAULT_BOARD_REPORT_SCHEDULE);
  const origErr = console.error;
  const loggedErrors = [];
  console.error = (...args) => loggedErrors.push(args.join(' '));
  let tickFault;
  try {
    tickFault = await reconcileDueBoardReportPeriods(store, { nowMs: w53Cutoff });
  } finally {
    console.error = origErr;
  }
  assert.equal(tickFault.errors, 1, 'repo 101 failure is counted and logged');
  assert.ok(loggedErrors.some(line => line.includes('repository 101')), 'failure is logged with repository id');
  assert.equal(tickFault.rolled_over, 1, 'repo 202 still rolled over despite repo 101 failing first');
  const r202W01 = await readBoardReportBundle(store, '202', '2027-W01', { nowMs: w53Cutoff });
  assert.ok(r202W01.report, 'repo 202 rolled over to 2027-W01 unaffected by repo 101 failure');

  // 7. Rolling over from an OLDER explicit source (W51 -> W53) still immediately freezes & seals the
  //    superseded current week (W52) even when W52 was last edited >24h earlier (48h before cutoff),
  //    and survives subsequent reconcile ticks intact!
  await seed(store, `INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('404','acme/older-src','10','acc1')`);
  await seed(store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at) VALUES('acc1','404','1','acme/older-src','10','acme',0,1,?)`, now);
  await store.pg.sql`
    INSERT INTO public_board_jobs (account_id, repository_id, generation, collected_generation, active_path, next_attempt, last_collected_at, dirty_scopes)
    VALUES ('acc1', '404', 1, 1, ${dir101}, 0, ${beforeW52Cutoff}, 'all')
    ON CONFLICT (account_id, repository_id) DO UPDATE SET active_path = excluded.active_path`;
  await saveBoardReportRoadmap(store, '404', {
    expected_revision: 1,
    roadmap: [{ id: 'rm_404', title: 'W52 Current Roadmap Baseline', target_date: '2026-12', status: 'on_track', progress: 55, summary: 'in progress' }],
  }, 'u-admin', { requireExpectedRevision: true });
  const editW52At = w52Cutoff - 72 * 3_600_000;
  const rolloverAt = w52Cutoff - 48 * 3_600_000;
  await saveBoardReportPeriod(store, '404', '2026-W51', {
    expected_revision: 0,
    period_label: '12/14 – 12/20',
    next_week_plan: [{ id: 'nw_51', title: 'W51 延续事项', target: '完成', owner: '研发组' }],
  }, 'u-admin', { nowMs: editW52At - 7 * 86_400_000 });
  await saveBoardReportPeriod(store, '404', '2026-W52', {
    expected_revision: 0,
    period_label: '12/21 – 12/27',
    executive_summary: 'W52 正在运行中（24 小时前编辑）',
  }, 'u-admin', { nowMs: editW52At });
  const olderSrcRoll = await rolloverBoardReportPeriod(store, '404', '2026-W53', {
    source_period_key: '2026-W51',
    period_label: '12/28 – 1/3',
  }, 'u-admin', { nowMs: rolloverAt });
  assert.equal(olderSrcRoll.source_period_key, '2026-W51');
  assert.equal(olderSrcRoll.carried_items, 1);

  const w52AfterOlderRoll = await readBoardReportBundle(store, '404', '2026-W52', { nowMs: rolloverAt });
  assert.equal(w52AfterOlderRoll.report?.period_locked, true);
  assert.equal(w52AfterOlderRoll.report?.sealed_at, new Date(rolloverAt).toISOString(), 'W52 sealed_at records rollover moment, not stale updated_at');
  assert.equal(w52AfterOlderRoll.report?.roadmap_snapshot?.[0]?.title, 'W52 Current Roadmap Baseline');
  assert.equal(w52AfterOlderRoll.report?.archive_snapshot?.snapshot_slice?.sections?.prs?.data?.open_count, 11);

  // Two reconcile ticks after the rollover leave W52's frozen snapshot & sealed_at completely untouched
  await reconcileDueBoardReportPeriods(store, { nowMs: rolloverAt + 60_000 });
  await reconcileDueBoardReportPeriods(store, { nowMs: rolloverAt + 120_000 });
  const w52AfterTicks = await readBoardReportBundle(store, '404', '2026-W52', { nowMs: rolloverAt + 120_000 });
  assert.equal(w52AfterTicks.report?.sealed_at, new Date(rolloverAt).toISOString());
  assert.equal(w52AfterTicks.report?.roadmap_snapshot?.[0]?.title, 'W52 Current Roadmap Baseline');
  assert.equal(w52AfterTicks.report?.archive_snapshot?.snapshot_slice?.sections?.prs?.data?.open_count, 11);
});

test('PR B: report bitmap image hosting (magic-byte PNG/GIF/WebP/JPEG, SVG/oversize/secret rejection, O_NOFOLLOW serve) and ecosystem_section + embedded widgets CAS archiving', async t => {
  const store = await setupRepoFixture(t);
  const dir = mkdtempSync(join(tmpdir(), 'board-reports-prb-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const boardDir = join(dir, 'boards');
  const activeDir = join(boardDir, 'acc1', '101', 'snap-live');
  const appDir = join(activeDir, 'board', 'apps', 'ci-health');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, 'index.html'), '<!doctype html><html><body><h1>CI Health Matrix</h1><script src="./app.js"></script></body></html>');
  writeFileSync(join(appDir, 'widget.html'), '<!doctype html><html><body><div id="w">Compact Matrix</div></body></html>');
  writeFileSync(join(appDir, 'app.js'), 'console.log("static-shared-bundle-v1");');
  writeFileSync(join(appDir, 'data.json'), JSON.stringify({ week: '2026-W52', pass_rate: 99.1 }));
  writeFileSync(join(appDir, 'summary.json'), JSON.stringify({
    title: 'CI 矩阵摘要',
    status: 'good',
    headline: { value: '99.1%', label: '近 14 天通过率' },
    metrics: [
      { label: '通过率', value: '99.1%', delta: '+0.8%', delta_tone: 'good', sub: '较上周' },
    ],
    calendar: [
      { date: '12-26', status: 'good', label: '通过', detail: '48/48' },
      { date: '12-27', status: 'warn', label: '抖动', detail: '47/48' },
    ],
  }));
  // Write snapshot.json with 15 scheduled workflows (>12) to verify untruncated archiving
  mkdirSync(join(activeDir, 'board', 'data'), { recursive: true });
  writeFileSync(join(activeDir, 'board', 'data', 'snapshot.json'), JSON.stringify({
    repo: 'acme/alpha',
    generated_at: '2026-12-27T15:55:00Z',
    sections: {
      prs: { data: { open_count: 3 } },
      issues: { data: { open_count: 5 } },
      ci: {
        data: {
          catalog: Array.from({ length: 15 }, (_, i) => ({
            name: `Nightly Job ${i + 1}`,
            state: 'active',
            schedule_status: { is_scheduled: true, cst_summary: '每天 02:00' },
            triggers: [{ event: 'schedule' }],
            stats_7d: { total: 7, success: 7, failure: 0, success_rate: 100 },
          })),
        },
      },
    },
  }));
  // Seed enabled extension row for ci-health
  const nowIso = new Date().toISOString();
  await seed(
    store,
    `INSERT INTO public_board_extensions(id,repository_id,slug,title,sort_order,enabled,command,routing_mode,triggers_json,runtime_json,revision,created_by,updated_by,created_at,updated_at)
     VALUES('ext_ci','101','ci-health','CI 健康矩阵',1,1,'echo ok','static','{}','{}',1,'u-admin','u-admin',?,?)`,
    nowIso, nowIso,
  );

  // 1. Upload valid 1x1 PNG -> deduplicates on repeat upload & serves cleanly via readBoardReportAsset
  const png1x1 = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
    'hex',
  );
  const saved1 = await saveBoardReportAsset(store, boardDir, '101', {
    content_base64: `data:image/png;base64,${png1x1.toString('base64')}`,
    filename: 'chart.png',
  }, 'u-admin');
  assert.equal(saved1.ext, 'png');
  assert.equal(saved1.mime, 'image/png');
  assert.equal(saved1.deduplicated, false);
  assert.match(saved1.url, /^\.\/data\/report-assets\/[0-9a-f]{64}\.png$/);

  const savedDup = await saveBoardReportAsset(store, boardDir, '101', {
    content_base64: png1x1.toString('base64'),
    filename: 'chart-copy.png',
  }, 'u-admin');
  assert.equal(savedDup.deduplicated, true);
  assert.equal(savedDup.sha256, saved1.sha256);

  const loaded = await readBoardReportAsset(boardDir, '101', `${saved1.sha256}.png`, []);
  assert.ok(loaded);
  assert.equal(loaded.mime, 'image/png');
  assert.deepEqual(loaded.bytes, png1x1);

  // Reject SVG & unknown payloads via magic-byte inspection
  await assert.rejects(
    saveBoardReportAsset(store, boardDir, '101', {
      content_base64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64'),
      filename: 'evil.svg',
    }, 'u-admin'),
    err => err.code === 'unsupported_board_report_asset_type',
  );

  // Reject image carrying embedded registered secret (fail-closed)
  const secretPng = Buffer.concat([png1x1, Buffer.from('ghp_1234567890abcdefghijklmnopqrstuvwxyz')]);
  await assert.rejects(
    saveBoardReportAsset(store, boardDir, '101', {
      content_base64: secretPng.toString('base64'),
      filename: 'leak.png',
    }, 'u-admin'),
    err => err.code === 'board_report_secret_blocked',
  );

  // 2. Save defaults.embedded_widgets (rejects >1 replace_scheduled_ci and path traversal)
  await assert.rejects(
    saveBoardReportRoadmap(store, '101', {
      expected_revision: 1,
      defaults: {
        embedded_widgets: [
          { slug: 'ci-health', entry: '../secret.json', placement: 'section' },
        ],
      },
    }, 'u-admin', { requireExpectedRevision: true }),
    err => err.code === 'invalid_board_report_field',
  );
  await assert.rejects(
    saveBoardReportRoadmap(store, '101', {
      expected_revision: 1,
      defaults: {
        embedded_widgets: [
          { slug: 'ci-health', placement: 'replace_scheduled_ci' },
          { slug: 'perf-tab', placement: 'replace_scheduled_ci' },
        ],
      },
    }, 'u-admin', { requireExpectedRevision: true }),
    err => err.code === 'invalid_board_report_field',
  );

  await saveBoardReportRoadmap(store, '101', {
    expected_revision: 1,
    defaults: {
      show_roadmap: true,
      embedded_widgets: [
        { id: 'ew_ci', slug: 'ci-health', title: '定制 CI 矩阵', entry: 'widget.html', placement: 'replace_scheduled_ci', height: 500 },
      ],
    },
  }, 'u-admin', { requireExpectedRevision: true });

  // 3. Save future active 2099-W10 with 16K-capable rich Markdown summary + fixed ecosystem_section, then rollover to 2099-W11 with boardDirectory
  const beforeW10Cutoff = isoWeekEndUtcMs('2099-W10', DEFAULT_BOARD_REPORT_SCHEDULE) - 3_600_000;
  await saveBoardReportPeriod(store, '101', '2099-W10', {
    expected_revision: 0,
    period_label: '3/2 – 3/8',
    executive_summary: `## 总评\n\n![压测图](${saved1.url})\n\n${'进展详情 '.repeat(400)}`,
    ecosystem_section: {
      layout: 'items',
      badges: [{ text: '2 家试点', tone: 'good' }],
      items: [{ id: 'eco_1', title: '客户 A 试点', status_label: '验收中', tone: 'info', detail: '运行稳定', owner: '生态组', url: null }],
      markdown: '',
    },
  }, 'u-admin', { nowMs: beforeW10Cutoff, activePath: activeDir, boardDirectory: boardDir });

  // Enhanced summary.json & available_widgets surface on buildPublicBoardReportPayload
  const livePayload = await buildPublicBoardReportPayload(store, '101', 'acme/alpha', activeDir, '2099-W10');
  assert.equal(livePayload.extension_summaries.length, 1);
  assert.equal(livePayload.extension_summaries[0].metrics?.[0]?.delta, '+0.8%');
  assert.equal(livePayload.extension_summaries[0].calendar?.length, 2);
  assert.equal(livePayload.available_widgets.length, 1);
  assert.equal(livePayload.available_widgets[0].has_widget_entry, true);
  assert.equal(livePayload.report?.ecosystem_section?.items?.[0]?.title, '客户 A 试点');

  // Rollover 2099-W10 -> 2099-W11 archives the mounted widget directory AND preserves all 15 scheduled workflows in archive_snapshot!
  const rolledW11 = await rolloverBoardReportPeriod(store, '101', '2099-W11', {
    source_period_key: '2099-W10',
    period_label: '3/9 – 3/15',
  }, 'u-admin', { activePath: activeDir, boardDirectory: boardDir, nowMs: beforeW10Cutoff + 60_000 });
  assert.equal(rolledW11.report.ecosystem_section.items[0].title, '客户 A 试点');

  const w10Sealed = await readBoardReportBundle(store, '101', '2099-W10', { nowMs: beforeW10Cutoff + 60_000 });
  assert.equal(w10Sealed.report?.archive_snapshot?.snapshot_slice?.sections?.ci?.data?.catalog?.length, 15);
  const archivedWidgets = w10Sealed.report?.archive_snapshot?.archived_widgets ?? [];
  assert.equal(archivedWidgets.length, 1);
  assert.equal(archivedWidgets[0].status, 'archived');
  assert.equal(archivedWidgets[0].archive_base_path, './report-archives/2099-W10/apps/ci-health/');

  // Update live data.json to 2099-W11, rollover 2099-W11 -> 2099-W12, verify:
  // - 2099-W10 archived data.json stays immutable
  // - Shared unchanging app.js shares the EXACT same inode via .cas/<sha256> hardlink across 2099-W10 and 2099-W11!
  writeFileSync(join(appDir, 'data.json'), JSON.stringify({ week: '2099-W11', pass_rate: 99.8 }));
  await rolloverBoardReportPeriod(store, '101', '2099-W12', {
    source_period_key: '2099-W11',
    period_label: '3/16 – 3/22',
  }, 'u-admin', { activePath: activeDir, boardDirectory: boardDir, nowMs: beforeW10Cutoff + 120_000 });

  const w10DataRes = await resolveArchivedWidgetFile({
    boardDirectory: boardDir, repositoryId: '101', periodKey: '2099-W10', slug: 'ci-health', rawSubpath: 'data.json', routingMode: 'static',
  });
  const w11DataRes = await resolveArchivedWidgetFile({
    boardDirectory: boardDir, repositoryId: '101', periodKey: '2099-W11', slug: 'ci-health', rawSubpath: 'data.json', routingMode: 'static',
  });
  assert.equal(w10DataRes.kind, 'file');
  assert.equal(w11DataRes.kind, 'file');
  const w10AppRes = await resolveArchivedWidgetFile({
    boardDirectory: boardDir, repositoryId: '101', periodKey: '2099-W10', slug: 'ci-health', rawSubpath: 'app.js', routingMode: 'static',
  });
  const w11AppRes = await resolveArchivedWidgetFile({
    boardDirectory: boardDir, repositoryId: '101', periodKey: '2099-W11', slug: 'ci-health', rawSubpath: 'app.js', routingMode: 'static',
  });
  assert.equal(w10AppRes.kind, 'file');
  assert.equal(w11AppRes.kind, 'file');
  const [stW10App, stW11App] = await Promise.all([stat(w10AppRes.filePath), stat(w11AppRes.filePath)]);
  assert.equal(stW10App.ino, stW11App.ino, 'unchanging widget JS asset deduplicated via .cas hardlink across weeks');

  // Regression: partial-snapshot archive retry MUST NOT overwrite an already-archived widget directory on disk!
  const beforeW20Cutoff = isoWeekEndUtcMs('2099-W20', DEFAULT_BOARD_REPORT_SCHEDULE) - 3_600_000;
  const w20Cutoff = isoWeekEndUtcMs('2099-W20', DEFAULT_BOARD_REPORT_SCHEDULE);
  const partialActiveDir = join(dir, 'active-partial');
  const partialAppDir = join(partialActiveDir, 'board/apps/ci-health');
  mkdirSync(partialAppDir, { recursive: true });
  writeFileSync(join(partialAppDir, 'index.html'), '<html><body>W20</body></html>');
  writeFileSync(join(partialAppDir, 'data.json'), JSON.stringify({ week: '2099-W20' }));
  // Intentionally NO board/data/snapshot.json so archive_snapshot.snapshot_slice is null (triggers step-3 retry!)
  await store.pg.sql`
    INSERT INTO public_board_jobs (account_id, repository_id, generation, collected_generation, active_path, next_attempt, last_collected_at, dirty_scopes)
    VALUES ('acc1', '101', 1, 1, ${partialActiveDir}, 0, ${beforeW20Cutoff}, 'all')
    ON CONFLICT (account_id, repository_id) DO UPDATE SET active_path = excluded.active_path`;
  await saveBoardReportPeriod(store, '101', '2099-W20', {
    expected_revision: 0,
    period_label: '5/11 – 5/17',
    executive_summary: 'W20 partial snapshot seal test',
  }, 'u-admin', { nowMs: beforeW20Cutoff, activePath: partialActiveDir, boardDirectory: boardDir });

  // Seal 2099-W20 at cutoff (widget is archived with {"week":"2099-W20"}, snapshot_slice is null)
  await reconcileDueBoardReportPeriods(store, { nowMs: w20Cutoff + 10_000, boardDirectory: boardDir });
  const w20BeforeRetry = await resolveArchivedWidgetFile({
    boardDirectory: boardDir, repositoryId: '101', periodKey: '2099-W20', slug: 'ci-health', rawSubpath: 'data.json', routingMode: 'static',
  });
  assert.equal(w20BeforeRetry.kind, 'file');
  assert.deepEqual(JSON.parse(readFileSync(w20BeforeRetry.filePath, 'utf8')), { week: '2099-W20' });

  // Mutate live app data.json to W21 and trigger reconcile retry 10 minutes later (within 6h grace window)
  writeFileSync(join(partialAppDir, 'data.json'), JSON.stringify({ week: '2099-W21-LIVE' }));
  await reconcileDueBoardReportPeriods(store, { nowMs: w20Cutoff + 10 * 60_000, boardDirectory: boardDir });

  // Sealed 2099-W20 archived widget MUST STILL read {"week":"2099-W20"}!
  const w20AfterRetry = await resolveArchivedWidgetFile({
    boardDirectory: boardDir, repositoryId: '101', periodKey: '2099-W20', slug: 'ci-health', rawSubpath: 'data.json', routingMode: 'static',
  });
  assert.equal(w20AfterRetry.kind, 'file');
  assert.deepEqual(
    JSON.parse(readFileSync(w20AfterRetry.filePath, 'utf8')),
    { week: '2099-W20' },
    'partial-snapshot retry must never overwrite an already-archived widget directory',
  );

  // Regression A (rejected save): a failed save of a newer period must NEVER publish a stale archive directory
  // that later prevents the real cutoff seal from archiving SUNDAY content.
  const beforeW22Cutoff = isoWeekEndUtcMs('2099-W22', DEFAULT_BOARD_REPORT_SCHEDULE) - 3 * 86_400_000;
  const w22Cutoff = isoWeekEndUtcMs('2099-W22', DEFAULT_BOARD_REPORT_SCHEDULE);
  writeFileSync(join(partialAppDir, 'data.json'), JSON.stringify({ day: 'WEDNESDAY' }));
  await saveBoardReportPeriod(store, '101', '2099-W22', {
    expected_revision: 0,
    period_label: '5/25 – 5/31',
    executive_summary: 'W22 rejected-save regression',
  }, 'u-admin', { nowMs: beforeW22Cutoff, activePath: partialActiveDir, boardDirectory: boardDir });

  // Attempt to create 2099-W23 with invalid field — transaction rolls back, 2099-W22 stays active/unsealed.
  await assert.rejects(
    saveBoardReportPeriod(store, '101', '2099-W23', {
      expected_revision: 0,
      health_status: 'not_a_valid_status',
    }, 'u-admin', { nowMs: beforeW22Cutoff + 60_000, activePath: partialActiveDir, boardDirectory: boardDir }),
    err => err.code === 'invalid_board_report_field',
  );
  // No stale archive directory should have been published for 2099-W22.
  const w22BeforeSeal = await resolveArchivedWidgetFile({
    boardDirectory: boardDir, repositoryId: '101', periodKey: '2099-W22', slug: 'ci-health', rawSubpath: 'data.json', routingMode: 'static',
  });
  assert.equal(w22BeforeSeal.kind, 'not_found');

  // Update live widget to SUNDAY and seal 2099-W22 at cutoff — archived widget MUST hold SUNDAY.
  writeFileSync(join(partialAppDir, 'data.json'), JSON.stringify({ day: 'SUNDAY' }));
  await reconcileDueBoardReportPeriods(store, { nowMs: w22Cutoff + 10_000, boardDirectory: boardDir });
  const w22AfterSeal = await resolveArchivedWidgetFile({
    boardDirectory: boardDir, repositoryId: '101', periodKey: '2099-W22', slug: 'ci-health', rawSubpath: 'data.json', routingMode: 'static',
  });
  assert.equal(w22AfterSeal.kind, 'file');
  assert.deepEqual(
    JSON.parse(readFileSync(w22AfterSeal.filePath, 'utf8')),
    { day: 'SUNDAY' },
    'rejected newer-period save must never leave stale widget content on real cutoff seal',
  );

  // Regression B (deleted draft reopening prior period — even if delete runs WITHOUT boardDirectory leaving old dir on disk):
  const beforeW24Cutoff = isoWeekEndUtcMs('2099-W24', DEFAULT_BOARD_REPORT_SCHEDULE) - 3 * 86_400_000;
  const w24Cutoff = isoWeekEndUtcMs('2099-W24', DEFAULT_BOARD_REPORT_SCHEDULE);
  writeFileSync(join(partialAppDir, 'data.json'), JSON.stringify({ day: 'WEDNESDAY' }));
  await saveBoardReportPeriod(store, '101', '2099-W24', {
    expected_revision: 0,
    period_label: '6/8 – 6/14',
    executive_summary: 'W24 deleted-draft regression',
  }, 'u-admin', { nowMs: beforeW24Cutoff, activePath: partialActiveDir, boardDirectory: boardDir });
  // Create 2099-W25 mid-week (auto-seals 2099-W24 with WEDNESDAY widget on disk)
  await saveBoardReportPeriod(store, '101', '2099-W25', {
    expected_revision: 0,
    period_label: '6/15 – 6/21',
  }, 'u-admin', { nowMs: beforeW24Cutoff + 60_000, activePath: partialActiveDir, boardDirectory: boardDir });
  // Delete 2099-W25 WITHOUT passing boardDirectory (reopens 2099-W24 in DB while WEDNESDAY dir remains on disk)
  await deleteBoardReportPeriod(store, '101', '2099-W25', 'u-admin', { nowMs: beforeW24Cutoff + 120_000 });
  // Update live widget to SUNDAY and seal 2099-W24 at cutoff — DB-driven immutability replaces unreferenced dir!
  writeFileSync(join(partialAppDir, 'data.json'), JSON.stringify({ day: 'SUNDAY' }));
  await reconcileDueBoardReportPeriods(store, { nowMs: w24Cutoff + 10_000, boardDirectory: boardDir });
  const w24AfterSeal = await resolveArchivedWidgetFile({
    boardDirectory: boardDir, repositoryId: '101', periodKey: '2099-W24', slug: 'ci-health', rawSubpath: 'data.json', routingMode: 'static',
  });
  assert.equal(w24AfterSeal.kind, 'file');
  assert.deepEqual(
    JSON.parse(readFileSync(w24AfterSeal.filePath, 'utf8')),
    { day: 'SUNDAY' },
    'reopening a superseded period must allow the real cutoff seal to replace unreferenced stale widget files',
  );

  // Also verify deleteBoardReportPeriod WITH boardDirectory immediately cleans up reopened period's archive dir.
  const beforeW26Cutoff = isoWeekEndUtcMs('2099-W26', DEFAULT_BOARD_REPORT_SCHEDULE) - 3 * 86_400_000;
  await saveBoardReportPeriod(store, '101', '2099-W26', {
    expected_revision: 0,
    period_label: '6/22 – 6/28',
  }, 'u-admin', { nowMs: beforeW26Cutoff, activePath: partialActiveDir, boardDirectory: boardDir });
  await saveBoardReportPeriod(store, '101', '2099-W27', {
    expected_revision: 0,
    period_label: '6/29 – 7/5',
  }, 'u-admin', { nowMs: beforeW26Cutoff + 60_000, activePath: partialActiveDir, boardDirectory: boardDir });
  await deleteBoardReportPeriod(store, '101', '2099-W27', 'u-admin', { nowMs: beforeW26Cutoff + 120_000, boardDirectory: boardDir });
  const w26Cleaned = await resolveArchivedWidgetFile({
    boardDirectory: boardDir, repositoryId: '101', periodKey: '2099-W26', slug: 'ci-health', rawSubpath: 'data.json', routingMode: 'static',
  });
  assert.equal(w26Cleaned.kind, 'not_found', 'deleteBoardReportPeriod with boardDirectory removes reopened period archive');

  // Regression C (skipped_not_found widget retried in grace window while already-archived widget stays immutable):
  await seed(
    store,
    `INSERT INTO public_board_extensions(id,repository_id,slug,title,sort_order,enabled,command,routing_mode,triggers_json,runtime_json,revision,created_by,updated_by,created_at,updated_at)
     VALUES('ext_perf','101','perf-matrix','性能矩阵',2,1,'echo ok','static','{}','{}',1,'u-admin','u-admin',?,?)`,
    nowIso, nowIso,
  );
  await saveBoardReportRoadmap(store, '101', {
    expected_revision: 2,
    defaults: {
      show_roadmap: true,
      embedded_widgets: [
        { id: 'ew_ci', slug: 'ci-health', title: '定制 CI 矩阵', entry: 'widget.html', placement: 'replace_scheduled_ci', height: 500 },
        { id: 'ew_perf', slug: 'perf-matrix', title: '性能趋势', entry: 'index.html', placement: 'section', height: 420 },
      ],
    },
  }, 'u-admin', { requireExpectedRevision: true });

  const w26Cutoff = isoWeekEndUtcMs('2099-W26', DEFAULT_BOARD_REPORT_SCHEDULE);
  writeFileSync(join(partialAppDir, 'data.json'), JSON.stringify({ day: 'SUNDAY-IMMUTABLE' }));
  // perf-matrix directory does NOT exist yet at cutoff, while ci-health exists.
  await reconcileDueBoardReportPeriods(store, { nowMs: w26Cutoff + 10_000, boardDirectory: boardDir });
  const w26Initial = await readBoardReportBundle(store, '101', '2099-W26', { nowMs: w26Cutoff + 15_000 });
  const w26WidgetsBefore = w26Initial.report?.archive_snapshot?.archived_widgets ?? [];
  assert.equal(w26WidgetsBefore.find(w => w.slug === 'ci-health')?.status, 'archived');
  assert.equal(w26WidgetsBefore.find(w => w.slug === 'perf-matrix')?.status, 'skipped_not_found');

  // Now mutate ci-health to MONDAY AND make perf-matrix available; trigger grace-window retry 10m later!
  writeFileSync(join(partialAppDir, 'data.json'), JSON.stringify({ day: 'MONDAY-MUTATED' }));
  const perfAppDir = join(partialActiveDir, 'board/apps/perf-matrix');
  mkdirSync(perfAppDir, { recursive: true });
  writeFileSync(join(perfAppDir, 'index.html'), '<html><body>Perf Matrix</body></html>');
  writeFileSync(join(perfAppDir, 'metrics.json'), JSON.stringify({ p99: 42 }));
  await reconcileDueBoardReportPeriods(store, { nowMs: w26Cutoff + 10 * 60_000, boardDirectory: boardDir });

  const w26Retried = await readBoardReportBundle(store, '101', '2099-W26', { nowMs: w26Cutoff + 10 * 60_000 + 5_000 });
  const w26WidgetsAfter = w26Retried.report?.archive_snapshot?.archived_widgets ?? [];
  assert.equal(w26WidgetsAfter.find(w => w.slug === 'ci-health')?.status, 'archived');
  assert.equal(w26WidgetsAfter.find(w => w.slug === 'perf-matrix')?.status, 'archived');

  const w26CiFile = await resolveArchivedWidgetFile({
    boardDirectory: boardDir, repositoryId: '101', periodKey: '2099-W26', slug: 'ci-health', rawSubpath: 'data.json', routingMode: 'static',
  });
  assert.equal(w26CiFile.kind, 'file');
  assert.deepEqual(
    JSON.parse(readFileSync(w26CiFile.filePath, 'utf8')),
    { day: 'SUNDAY-IMMUTABLE' },
    'already-archived widget must remain immutable when a sibling skipped widget is retried',
  );
  const w26PerfFile = await resolveArchivedWidgetFile({
    boardDirectory: boardDir, repositoryId: '101', periodKey: '2099-W26', slug: 'perf-matrix', rawSubpath: 'metrics.json', routingMode: 'static',
  });
  assert.equal(w26PerfFile.kind, 'file');
  assert.deepEqual(JSON.parse(readFileSync(w26PerfFile.filePath, 'utf8')), { p99: 42 });

  // Regression D: a widget mounted AFTER 2099-W26 was sealed MUST NOT be retroactively appended during grace-window retry.
  await seed(
    store,
    `INSERT INTO public_board_extensions(id,repository_id,slug,title,sort_order,enabled,command,routing_mode,triggers_json,runtime_json,revision,created_by,updated_by,created_at,updated_at)
     VALUES('ext_late','101','late-widget','事后挂载组件',3,1,'echo ok','static','{}','{}',1,'u-admin','u-admin',?,?)`,
    nowIso, nowIso,
  );
  const lateAppDir = join(partialActiveDir, 'board/apps/late-widget');
  mkdirSync(lateAppDir, { recursive: true });
  writeFileSync(join(lateAppDir, 'index.html'), '<html><body>Late</body></html>');
  await saveBoardReportRoadmap(store, '101', {
    expected_revision: 3,
    defaults: {
      show_roadmap: true,
      embedded_widgets: [
        { id: 'ew_ci', slug: 'ci-health', title: '定制 CI 矩阵', entry: 'widget.html', placement: 'replace_scheduled_ci', height: 500 },
        { id: 'ew_perf', slug: 'perf-matrix', title: '性能趋势', entry: 'index.html', placement: 'section', height: 420 },
        { id: 'ew_late', slug: 'late-widget', title: '事后挂载组件', entry: 'index.html', placement: 'section', height: 360 },
      ],
    },
  }, 'u-admin', { requireExpectedRevision: true });
  await reconcileDueBoardReportPeriods(store, { nowMs: w26Cutoff + 30 * 60_000, boardDirectory: boardDir });
  const w26AfterLateWidget = await readBoardReportBundle(store, '101', '2099-W26', { nowMs: w26Cutoff + 30 * 60_000 + 5_000 });
  assert.equal(
    (w26AfterLateWidget.report?.archive_snapshot?.archived_widgets ?? []).some(w => w.slug === 'late-widget'),
    false,
    'post-seal newly mounted widget must never be retroactively appended to an already-sealed period',
  );
  const lateResolved = await resolveArchivedWidgetFile({
    boardDirectory: boardDir, repositoryId: '101', periodKey: '2099-W26', slug: 'late-widget', rawSubpath: 'index.html', routingMode: 'static',
  });
  assert.equal(lateResolved.kind, 'not_found');

  // Entry path up to 240 chars is accepted consistently across schema & parser
  const longEntry = `${'a'.repeat(180)}/widget.html`;
  await saveBoardReportRoadmap(store, '101', {
    expected_revision: 4,
    defaults: {
      show_roadmap: true,
      embedded_widgets: [
        { id: 'ew_long', slug: 'ci-health', title: '长路径组件', entry: longEntry, placement: 'section' },
      ],
    },
  }, 'u-admin', { requireExpectedRevision: true });

  // Cleanup helpers remove project assets and widget archives cleanly
  await removeProjectReportAssets(boardDir, '101');
  await removeProjectWidgetArchives(boardDir, '101');
  assert.equal(await readBoardReportAsset(boardDir, '101', `${saved1.sha256}.png`, []), null);
});

test('PR C: 3-state Cycle engine (draft isolation, atomic startBoardReportCycle, Tuesday 00:00 fallback promotion, cross-week lineage sync & defer, public stripping)', async t => {
  const store = await setupRepoFixture(t);
  const dir = mkdtempSync(join(tmpdir(), 'board-reports-prc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const boardDir = join(dir, 'boards');
  const activeDir = join(dir, 'snap-live');
  const widgetDir = join(activeDir, 'board/apps/ci-health');
  mkdirSync(join(activeDir, 'board/data'), { recursive: true });
  mkdirSync(widgetDir, { recursive: true });
  writeFileSync(join(activeDir, 'board/data/snapshot.json'), JSON.stringify({
    repo: 'acme/alpha',
    generated_at: '2099-03-08T12:00:00Z',
    sections: { prs: { data: { open_count: 6 } }, issues: { data: { open_count: 9 } } },
  }));
  writeFileSync(join(widgetDir, 'index.html'), '<html><body>W10 Widget</body></html>');
  writeFileSync(join(widgetDir, 'data.json'), JSON.stringify({ period: '2099-W10' }));
  const nowIso = new Date().toISOString();
  await seed(
    store,
    `INSERT INTO public_board_extensions(id,repository_id,slug,title,sort_order,enabled,command,routing_mode,triggers_json,runtime_json,revision,created_by,updated_by,created_at,updated_at)
     VALUES('ext_prc_ci','101','ci-health','CI 矩阵',1,1,'echo ok','static','{}','{}',1,'u-admin','u-admin',?,?)`,
    nowIso, nowIso,
  );
  await store.pg.sql`
    INSERT INTO public_board_jobs (account_id, repository_id, generation, collected_generation, active_path, next_attempt, last_collected_at, dirty_scopes)
    VALUES ('acc1', '101', 1, 1, ${activeDir}, 0, ${Date.now()}, 'all')
    ON CONFLICT (account_id, repository_id) DO UPDATE SET active_path = excluded.active_path`;

  await saveBoardReportRoadmap(store, '101', {
    expected_revision: 1,
    roadmap: [
      { id: 'rm_m1', title: 'M1 · 核心调度引擎', target_date: '2099-04', status: 'on_track', progress: 60, summary: '核心重构' },
      { id: 'rm_m2', title: 'M2 · 历史里程碑', target_date: '2099-01', status: 'done', progress: 100, summary: '已完结' },
    ],
    defaults: {
      show_roadmap: true,
      embedded_widgets: [
        { id: 'ew_prc', slug: 'ci-health', title: 'CI 矩阵', entry: 'index.html', placement: 'section', height: 400 },
      ],
    },
  }, 'u-admin', { requireExpectedRevision: true });

  const w10BeforeCutoff = isoWeekEndUtcMs('2099-W10', DEFAULT_BOARD_REPORT_SCHEDULE) - 12 * 3_600_000;
  // 1. Save active 2099-W10 with roadmap-bound weekly tasks, unfinished & finished legacy/quality/eco/custom sections
  await saveBoardReportPeriod(store, '101', '2099-W10', {
    expected_revision: 0,
    period_label: '3/2 – 3/8',
    executive_summary: 'W10 总评模板内容',
    legacy_issues: [
      { id: 'leg_open', title: '待解队列超时', status: 'in_progress', progress: 40, owner: '内核组', note: '定位中' },
      { id: 'leg_done', title: '已关闭旧问题', status: 'done', progress: 100, owner: '内核组', note: '已修复' },
    ],
    weekly_plan: [
      { id: 'wp_a', roadmap_id: 'rm_m1', title: '完成压测脚本', status: 'done', progress: 100, note: '已合入' },
      { id: 'wp_b', roadmap_id: 'rm_m1', title: '修复边缘重试抖动', status: 'in_progress', progress: 50, note: '待复测' },
    ],
    quality_tasks: [
      { id: 'qt_open', title: '72h 长稳压测', status: 'in_progress', progress: 60, owner: '质量组', note: '跑测中' },
    ],
    ecosystem_section: {
      layout: 'items',
      badges: [{ text: '2 家试点', tone: 'good' }],
      items: [
        { id: 'eco_open', title: '客户 A 试点', status_label: '推进中', tone: 'info', detail: '联调中', owner: '生态组', url: null },
        { id: 'eco_closed', title: '客户 B 结项', status_label: '已上线', tone: 'good', detail: '验收完成', owner: '生态组', url: null, closed: true },
      ],
      markdown: '',
    },
    custom_sections: [
      {
        id: 'sec_carry',
        title: '合作伙伴矩阵',
        enabled: true,
        layout: 'markdown',
        carry_forward: true,
        markdown: '| 合作方 | 进度 |\n| --- | --- |\n| 伙伴甲 | 联调中 |',
      },
      {
        id: 'sec_once',
        title: '本周单次复盘',
        enabled: true,
        layout: 'markdown',
        carry_forward: false,
        markdown: '- 仅本周展示，下周留空',
      },
    ],
  }, 'u-admin', { nowMs: w10BeforeCutoff, activePath: activeDir });

  // 2. Create draft 2099-W11 via syncBoardReportDraftInherited -> inherits ONLY unfinished items & carry_forward=true sections
  const syncedInit = await syncBoardReportDraftInherited(store, '101', '2099-W11', {}, 'u-admin', { nowMs: w10BeforeCutoff + 60_000 });
  assert.equal(syncedInit.created, true);
  assert.equal(syncedInit.report.cycle_state, 'draft');
  assert.equal(syncedInit.report.legacy_issues.length, 1);
  assert.equal(syncedInit.report.legacy_issues[0].title, '待解队列超时');
  assert.equal(syncedInit.report.legacy_issues[0].inherited_untouched, true);
  assert.equal(syncedInit.report.legacy_issues[0].inherited_from, '2099-W10');
  assert.equal(syncedInit.report.ecosystem_section.items.length, 1);
  assert.equal(syncedInit.report.ecosystem_section.items[0].title, '客户 A 试点');
  assert.equal(syncedInit.report.custom_sections.length, 2);
  assert.equal(syncedInit.report.custom_sections[0].title, '合作伙伴矩阵');
  assert.equal(syncedInit.report.custom_sections[0].inherited_untouched, true);
  assert.match(syncedInit.report.custom_sections[0].markdown, /伙伴甲/);
  assert.equal(syncedInit.report.custom_sections[1].title, '本周单次复盘');
  assert.equal(syncedInit.report.custom_sections[1].carry_forward, false);
  assert.equal(syncedInit.report.custom_sections[1].markdown, '', 'carry_forward=false preserves section shell with empty content');

  // Strict draft isolation: public data/report.json MUST NOT expose draft 2099-W11, and W10 stays unlocked active!
  const pubBeforeStart = await buildPublicBoardReportPayload(store, '101', 'acme/alpha', activeDir, undefined);
  assert.equal(pubBeforeStart.selected_period_key, '2099-W10');
  assert.equal(pubBeforeStart.periods.some(p => p.period_key === '2099-W11'), false, 'draft must be invisible publicly');
  assert.equal(pubBeforeStart.report?.period_locked, false, 'draft must not supersede/lock active W10');
  const pubReqDraft = await buildPublicBoardReportPayload(store, '101', 'acme/alpha', activeDir, '2099-W11');
  assert.equal(pubReqDraft.report, null, 'requesting draft publicly never exposes draft report');
  assert.equal(pubReqDraft.requested_period_missing, true, 'draft is indistinguishable from missing period publicly');
  assert.equal(pubReqDraft.selected_period_key, '2099-W10', 'selected_period_key defaults to active period');

  // Cannot bypass start endpoint via PUT cycle_state='active'
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2099-W11', { expected_revision: 1, cycle_state: 'active' }, 'u-admin', { nowMs: w10BeforeCutoff + 120_000 }),
    err => err.code === 'board_report_use_cycle_start',
  );

  // 3. Hand-edit one inherited item in draft W11 (marking untouched=false), mutate W10 in parallel, then run incremental sync + 1-click defer wp_b!
  await saveBoardReportPeriod(store, '101', '2099-W11', {
    expected_revision: syncedInit.report.revision,
    cycle_state: 'draft',
    period_label: '3/9 – 3/15',
    legacy_issues: [{
      ...syncedInit.report.legacy_issues[0],
      note: 'W11 手工改写的新进展（同步不可覆盖）',
      inherited_untouched: false,
    }],
    weekly_plan: [
      { id: 'wp_new11', roadmap_id: 'rm_m1', title: '上线调度器 v2 灰度', status: 'not_started', progress: 0, note: '周三灰发' },
    ],
    quality_tasks: syncedInit.report.quality_tasks,
    ecosystem_section: syncedInit.report.ecosystem_section,
    custom_sections: syncedInit.report.custom_sections,
  }, 'u-admin', { nowMs: w10BeforeCutoff + 180_000 });

  // Mid-week update in active W10: mark qt_open done + add new leg_new2
  const w10Cur = await readBoardReportBundle(store, '101', '2099-W10', { nowMs: w10BeforeCutoff + 200_000 });
  await saveBoardReportPeriod(store, '101', '2099-W10', {
    expected_revision: w10Cur.report.revision,
    legacy_issues: [
      { id: 'leg_open', title: '待解队列超时', status: 'in_progress', progress: 55, owner: '内核组', note: 'W10 更新' },
      { id: 'leg_new2', title: '新增内存峰值告警', status: 'at_risk', progress: 10, owner: '内核组', note: '刚发现' },
    ],
    quality_tasks: [
      { id: 'qt_open', title: '72h 长稳压测', status: 'done', progress: 100, owner: '质量组', note: '刚完结' },
    ],
  }, 'u-admin', { partial: true, nowMs: w10BeforeCutoff + 210_000 });

  // Incremental sync + 1-click defer wp_b (preserves roadmap_id='rm_m1', preserves hand-edited leg_open, adds leg_new2, graduates done qt_open!)
  const syncedInc = await syncBoardReportDraftInherited(store, '101', '2099-W11', {
    include_defer_weekly_ids: ['wp_b'],
  }, 'u-admin', { nowMs: w10BeforeCutoff + 240_000 });
  assert.equal(syncedInc.added_count, 1);
  assert.equal(syncedInc.graduated_count, 1);
  assert.equal(syncedInc.deferred_count, 1);
  assert.equal(syncedInc.report.legacy_issues.find(i => i.id === 'leg_open')?.note, 'W11 手工改写的新进展（同步不可覆盖）');
  assert.ok(syncedInc.report.legacy_issues.some(i => i.title === '新增内存峰值告警'));
  assert.equal(syncedInc.report.quality_tasks.length, 0, 'completed quality task graduated out of untouched draft');
  const deferredWp = syncedInc.report.weekly_plan.find(w => w.origin_item_id === 'wp_b');
  assert.ok(deferredWp, 'wp_b deferred into W11 draft');
  assert.equal(deferredWp.roadmap_id, 'rm_m1');
  assert.equal(deferredWp.locked_plan, undefined);

  // 4. Atomic startBoardReportCycle(2099-W11): seals W10 (including staged widget archive publish) -> promotes W11 to active locking baseline weekly_plan + clearing untouched -> auto-provisions W12 draft!
  const startedW11 = await startBoardReportCycle(store, '101', '2099-W11', {}, 'u-admin', {
    activePath: activeDir,
    boardDirectory: boardDir,
    nowMs: w10BeforeCutoff + 300_000,
  });
  assert.equal(startedW11.sealed_period_key, '2099-W10');
  assert.equal(startedW11.report.cycle_state, 'active');
  assert.equal(startedW11.locked_items, 2);
  assert.equal(startedW11.report.weekly_plan.every(w => w.locked_plan === true), true);
  assert.equal(startedW11.report.legacy_issues.every(i => i.inherited_untouched !== true), true);
  assert.equal(startedW11.next_draft_period_key, '2099-W12');
  assert.equal(startedW11.next_draft_created, true);
  const w10WidgetData = await resolveArchivedWidgetFile({
    boardDirectory: boardDir, repositoryId: '101', periodKey: '2099-W10', slug: 'ci-health', rawSubpath: 'data.json', routingMode: 'static',
  });
  assert.equal(w10WidgetData.kind, 'file', 'startBoardReportCycle publishes staged widget archives for sealed prior period');
  assert.deepEqual(JSON.parse(readFileSync(w10WidgetData.filePath, 'utf8')), { period: '2099-W10' });

  // Public payload for active W11 includes previous_cycle (W10) and strips editor-only fields!
  const pubW11 = await buildPublicBoardReportPayload(store, '101', 'acme/alpha', activeDir, '2099-W11', { nowMs: w10BeforeCutoff + 360_000 });
  assert.equal(pubW11.report?.cycle_state, 'active');
  assert.equal(pubW11.previous_cycle?.period_key, '2099-W10');
  assert.equal(pubW11.previous_cycle?.weekly_plan.length, 2);
  assert.equal(pubW11.periods.some(p => p.period_key === '2099-W12'), false, 'auto-provisioned W12 draft stays private');
  assert.equal('inherited_untouched' in (pubW11.report?.legacy_issues[0] || {}), false);
  assert.equal('lineage_id' in (pubW11.report?.legacy_issues[0] || {}), false);

  // Reading draft W12 while W11 is active reports previous_cycle (W11) as active (not falsely archived)!
  const draftW12Bundle = await readBoardReportBundle(store, '101', '2099-W12', { nowMs: w10BeforeCutoff + 360_000 });
  assert.equal(draftW12Bundle.report?.cycle_state, 'draft');
  assert.equal(draftW12Bundle.previous_cycle?.period_key, '2099-W11');
  assert.equal(draftW12Bundle.previous_cycle?.cycle_state, 'active', 'active prior cycle referenced by draft must stay active');
  assert.equal(draftW12Bundle.previous_cycle?.sealed_at, null);

  // Draft W12 can be freely deleted, then re-created and auto-promoted by Tuesday 00:00 Beijing fallback reconcile!
  const delDraft = await deleteBoardReportPeriod(store, '101', '2099-W12', 'u-admin');
  assert.equal(delDraft.deleted, true);
  await syncBoardReportDraftInherited(store, '101', '2099-W12', {}, 'u-admin', { nowMs: w10BeforeCutoff + 420_000 });
  const w11TueCutoff = isoWeekEndUtcMs('2099-W11', DEFAULT_BOARD_REPORT_SCHEDULE);
  const rec = await reconcileDueBoardReportPeriods(store, { nowMs: w11TueCutoff + 60_000 });
  assert.ok(rec.sealed >= 1);
  assert.ok(rec.rolled_over >= 1);
  const afterFallback = await readBoardReportBundle(store, '101', '2099-W12', { nowMs: w11TueCutoff + 60_000 });
  assert.equal(afterFallback.report?.cycle_state, 'active', 'prepared W12 draft auto-promoted at Tuesday 00:00 CST fallback');
  assert.equal(afterFallback.draft_period_key, null, 'background fallback promotion does not auto-provision an unrequested ghost W13 draft');
});

test('PR C review regressions: committed next_week_plan carried across drafts, rollover forbids draft source, sync preserves hand-written content on 256 KiB overflow, dismissed lineages stay deleted, and stale draft start is rejected', async t => {
  const store = await setupRepoFixture(t);
  const dir = mkdtempSync(join(tmpdir(), 'board-reports-prc-reg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const activeDir = join(dir, 'snap-live');
  mkdirSync(join(activeDir, 'board/data'), { recursive: true });
  writeFileSync(join(activeDir, 'board/data/snapshot.json'), JSON.stringify({
    repo: 'acme/alpha',
    generated_at: '2099-05-01T12:00:00Z',
    sections: { prs: { data: { open_count: 2 } }, issues: { data: { open_count: 3 } } },
  }));
  await store.pg.sql`
    INSERT INTO public_board_jobs (account_id, repository_id, generation, collected_generation, active_path, next_attempt, last_collected_at, dirty_scopes)
    VALUES ('acc1', '101', 1, 1, ${activeDir}, 0, ${Date.now()}, 'all')
    ON CONFLICT (account_id, repository_id) DO UPDATE SET active_path = excluded.active_path`;

  // 1. Committed next_week_plan is preserved when a draft exists (sync + manual start, unsynced manual draft + start, AND Tuesday fallback)
  const w10Before = isoWeekEndUtcMs('2099-W10', DEFAULT_BOARD_REPORT_SCHEDULE) - 12 * 3_600_000;
  await saveBoardReportPeriod(store, '101', '2099-W10', {
    expected_revision: 0,
    period_label: '3/2 – 3/8',
    legacy_issues: [
      { id: 'leg_drop', title: '可丢弃的历史条目', status: 'in_progress', progress: 20, owner: '研发', note: '待评估' },
      { id: 'leg_keep', title: '需保留的历史条目', status: 'in_progress', progress: 50, owner: '研发', note: '持续跟踪' },
    ],
    next_week_plan: [
      { id: 'nw_commit_1', title: 'COMMITTED-NEXT-A', target: '周三验收', owner: '架构组' },
    ],
  }, 'u-admin', { nowMs: w10Before, activePath: activeDir });

  // 1a. Sync creates W11 draft carrying COMMITTED-NEXT-A; repeated sync does NOT duplicate it
  const syncedW11 = await syncBoardReportDraftInherited(store, '101', '2099-W11', {}, 'u-admin', { nowMs: w10Before + 60_000 });
  assert.equal(syncedW11.report.weekly_plan.length, 1);
  assert.equal(syncedW11.report.weekly_plan[0].title, 'COMMITTED-NEXT-A');
  assert.equal(syncedW11.report.weekly_plan[0].origin_period_key, '2099-W10');
  assert.equal(syncedW11.report.weekly_plan[0].origin_item_id, 'nw_commit_1');
  const syncedW11Again = await syncBoardReportDraftInherited(store, '101', '2099-W11', {}, 'u-admin', { nowMs: w10Before + 90_000 });
  assert.equal(syncedW11Again.report.weekly_plan.length, 1, 'repeated sync must deduplicate carried next_week_plan');

  // 2. Legacy rollover MUST reject a draft source and keep the draft private!
  await saveBoardReportPeriod(store, '101', '2099-W11', {
    expected_revision: syncedW11Again.report.revision,
    cycle_state: 'draft',
    executive_summary: 'PRIVATE DRAFT TEXT',
    // Also dismiss leg_drop from W11 draft to verify Fix 4 below!
    legacy_issues: syncedW11Again.report.legacy_issues.filter(i => i.id !== 'leg_drop'),
    weekly_plan: syncedW11Again.report.weekly_plan,
  }, 'u-admin', { nowMs: w10Before + 120_000 });

  await assert.rejects(
    () => rolloverBoardReportPeriod(store, '101', '2099-W12', {
      source_period_key: '2099-W11',
      period_label: '3/16 – 3/22',
    }, 'u-admin', { nowMs: w10Before + 150_000, activePath: activeDir }),
    err => err.code === 'board_report_rollover_draft_forbidden',
  );
  const pubAfterRejectedRollover = await buildPublicBoardReportPayload(store, '101', 'acme/alpha', activeDir, undefined);
  assert.equal(pubAfterRejectedRollover.periods.some(p => p.period_key === '2099-W11'), false, 'draft stays excluded from public periods');
  assert.equal(JSON.stringify(pubAfterRejectedRollover).includes('PRIVATE DRAFT TEXT'), false, 'draft summary never leaks publicly');

  // 4. Dismissed inherited legacy issue stays deleted across subsequent sync AND Tuesday fallback!
  const syncedAfterDismiss = await syncBoardReportDraftInherited(store, '101', '2099-W11', {}, 'u-admin', { nowMs: w10Before + 180_000 });
  assert.equal(syncedAfterDismiss.report.legacy_issues.some(i => i.id === 'leg_drop'), false, 'dismissed inherited legacy issue must not come back on sync');
  assert.equal(syncedAfterDismiss.report.legacy_issues.some(i => i.id === 'leg_keep'), true);

  // Start W11 -> locks COMMITTED-NEXT-A without duplicating it and keeps leg_drop absent!
  const startedW11 = await startBoardReportCycle(store, '101', '2099-W11', { provision_next_draft: false }, 'u-admin', {
    nowMs: w10Before + 210_000,
    activePath: activeDir,
  });
  assert.equal(startedW11.report.weekly_plan.length, 1);
  assert.equal(startedW11.report.weekly_plan[0].title, 'COMMITTED-NEXT-A');
  assert.equal(startedW11.report.weekly_plan[0].locked_plan, true);
  assert.equal(startedW11.report.legacy_issues.some(i => i.id === 'leg_drop'), false);

  // 1b. Unsynced manual draft W12 + manual startBoardReportCycle carries W11's next_week_plan without prior sync!
  const w11Cur = await readBoardReportBundle(store, '101', '2099-W11', { nowMs: w10Before + 240_000 });
  await saveBoardReportPeriod(store, '101', '2099-W11', {
    expected_revision: w11Cur.report.revision,
    next_week_plan: [
      { id: 'nw_commit_2', title: 'COMMITTED-NEXT-B', target: '下周交付', owner: '平台组' },
    ],
  }, 'u-admin', { partial: true, nowMs: w10Before + 250_000 });
  // Manually create an unsynced draft W12 with empty weekly_plan and start it directly
  await saveBoardReportPeriod(store, '101', '2099-W12', {
    expected_revision: 0,
    cycle_state: 'draft',
    period_label: '3/16 – 3/22',
    weekly_plan: [],
  }, 'u-admin', { nowMs: w10Before + 260_000 });
  const startedW12Direct = await startBoardReportCycle(store, '101', '2099-W12', { provision_next_draft: false }, 'u-admin', {
    nowMs: w10Before + 270_000,
    activePath: activeDir,
  });
  assert.equal(startedW12Direct.report.cycle_state, 'active');
  assert.equal(startedW12Direct.report.weekly_plan.length, 1);
  assert.equal(startedW12Direct.report.weekly_plan[0].title, 'COMMITTED-NEXT-B');
  assert.equal(startedW12Direct.report.weekly_plan[0].locked_plan, true);

  // 1c. Tuesday 00:00 fallback on an unsynced manual draft ALSO carries next_week_plan!
  const w12PreFallback = await readBoardReportBundle(store, '101', '2099-W12', { nowMs: w10Before + 280_000 });
  await saveBoardReportPeriod(store, '101', '2099-W12', {
    expected_revision: w12PreFallback.report.revision,
    next_week_plan: [
      { id: 'nw_commit_3', title: 'COMMITTED-NEXT-C', target: '周二兜底验证', owner: '平台组' },
    ],
  }, 'u-admin', { partial: true, nowMs: w10Before + 290_000 });
  await saveBoardReportPeriod(store, '101', '2099-W13', {
    expected_revision: 0,
    cycle_state: 'draft',
    period_label: '3/23 – 3/29',
    weekly_plan: [],
  }, 'u-admin', { nowMs: w10Before + 300_000 });
  const w12CutoffInit = isoWeekEndUtcMs('2099-W12', DEFAULT_BOARD_REPORT_SCHEDULE);
  await reconcileDueBoardReportPeriods(store, { nowMs: w12CutoffInit + 60_000 });
  const w13FallbackCarry = await readBoardReportBundle(store, '101', '2099-W13', { nowMs: w12CutoffInit + 60_000 });
  assert.equal(w13FallbackCarry.report?.cycle_state, 'active');
  assert.equal(w13FallbackCarry.report?.weekly_plan.some(w => w.title === 'COMMITTED-NEXT-C' && w.locked_plan === true), true);

  // 5. Starting a stale draft older than an existing active cycle MUST be rejected with 409!
  await saveBoardReportPeriod(store, '101', '2099-W09', {
    expected_revision: 0,
    cycle_state: 'draft',
    period_label: '2/23 – 3/1',
  }, 'u-admin', { nowMs: w12CutoffInit + 90_000 });
  await assert.rejects(
    () => startBoardReportCycle(store, '101', '2099-W09', {}, 'u-admin', { nowMs: w12CutoffInit + 120_000 }),
    err => err.code === 'board_report_period_locked' && err.status === 409,
  );
  const staleW09 = await readBoardReportBundle(store, '101', '2099-W09', { nowMs: w12CutoffInit + 130_000 });
  assert.equal(staleW09.report?.cycle_state, 'draft', 'rejected stale draft start leaves draft row untouched');

  // 3. sync-inherited MUST NEVER erase hand-written draft content when merged payload exceeds 256 KiB!
  const w13Cur = await readBoardReportBundle(store, '101', '2099-W13', { nowMs: w12CutoffInit + 140_000 });
  const bigInheritedMd = 'S'.repeat(60_000);
  await saveBoardReportPeriod(store, '101', '2099-W13', {
    expected_revision: w13Cur.report.revision,
    custom_sections: [
      { id: 'sec_src_big', title: '上周大段继承板块', enabled: true, layout: 'markdown', carry_forward: true, markdown: bigInheritedMd },
    ],
  }, 'u-admin', { partial: true, nowMs: w12CutoffInit + 150_000 });

  const makeManualSec = idx => ({
    id: `sec_manual_${idx}`,
    title: `手写板块 ${idx}`,
    enabled: true,
    layout: 'markdown',
    carry_forward: true,
    markdown: String(idx).repeat(60_000),
  });
  await saveBoardReportPeriod(store, '101', '2099-W14', {
    expected_revision: 0,
    cycle_state: 'draft',
    period_label: '3/30 – 4/5',
    custom_sections: [makeManualSec(1), makeManualSec(2), makeManualSec(3), makeManualSec(4)],
  }, 'u-admin', { nowMs: w12CutoffInit + 160_000 });

  const syncedOverflow = await syncBoardReportDraftInherited(store, '101', '2099-W14', {
    source_period_key: '2099-W13',
  }, 'u-admin', { nowMs: w12CutoffInit + 180_000 });
  assert.ok(syncedOverflow.trimmed_fields?.includes('inherited_custom_sections_skipped'), 'reports skipped overflowing inherited section');
  assert.equal(syncedOverflow.report.custom_sections.length, 4, 'only the 4 hand-written sections remain');
  for (let i = 0; i < 4; i++) {
    assert.equal(syncedOverflow.report.custom_sections[i].markdown.length, 60_000, `hand-written section ${i + 1} must remain 60,000 chars intact`);
  }

  // Tuesday fallback on the same near-limit draft promotes W14 with all 4 hand-written sections 100% preserved!
  const w13Cutoff = isoWeekEndUtcMs('2099-W13', DEFAULT_BOARD_REPORT_SCHEDULE);
  await reconcileDueBoardReportPeriods(store, { nowMs: w13Cutoff + 60_000 });
  const w14Promoted = await readBoardReportBundle(store, '101', '2099-W14', { nowMs: w13Cutoff + 60_000 });
  assert.equal(w14Promoted.report?.cycle_state, 'active');
  assert.equal(w14Promoted.report?.custom_sections.length, 4);
  for (let i = 0; i < 4; i++) {
    assert.equal(w14Promoted.report?.custom_sections[i].markdown.length, 60_000, `fallback-promoted hand-written section ${i + 1} stays 60,000 chars intact`);
  }

  // 6. Round-2 review regressions:
  //    (a) Editing a carried next_week_plan item's title in draft (even round-tripping old original_title) locks the
  //        finalized draft title as baseline so subsequent active-period progress saves SUCCEED!
  //    (b) Deleting a carried next_week_plan item from draft persists across sync-inherited, manual start, AND Tuesday fallback!
  //    (c) A draft saved near the 248 KiB draft limit still promotes cleanly on Tuesday fallback with headroom for lock metadata & progress updates!
  const w20Before = isoWeekEndUtcMs('2099-W20', DEFAULT_BOARD_REPORT_SCHEDULE) - 12 * 3_600_000;
  await saveBoardReportPeriod(store, '101', '2099-W20', {
    expected_revision: 0,
    period_label: '5/11 – 5/17',
    next_week_plan: [
      { id: 'nw_edit_keep', title: 'OLD-DRAFT-TITLE', target: '周五交付', owner: '架构组' },
      { id: 'nw_del_manual', title: 'DELETE-IN-DRAFT-MANUAL', target: '待评估', owner: '研发' },
    ],
  }, 'u-admin', { nowMs: w20Before, activePath: activeDir });

  // Sync W21 draft -> carries both items; then edit nw_edit_keep title (round-tripping old original_title) AND delete nw_del_manual!
  const w21Synced = await syncBoardReportDraftInherited(store, '101', '2099-W21', { source_period_key: '2099-W20' }, 'u-admin', { nowMs: w20Before + 60_000 });
  assert.equal(w21Synced.report.weekly_plan.length, 2);
  const keptItem = w21Synced.report.weekly_plan.find(w => w.origin_item_id === 'nw_edit_keep');
  assert.ok(keptItem);
  await saveBoardReportPeriod(store, '101', '2099-W21', {
    expected_revision: w21Synced.report.revision,
    cycle_state: 'draft',
    weekly_plan: [{
      ...keptItem,
      title: 'FINALIZED-EDITED-TITLE',
      original_title: 'OLD-DRAFT-TITLE',
    }],
  }, 'u-admin', { nowMs: w20Before + 120_000 });

  // (b1) Re-running sync-inherited MUST NOT resurrect deleted nw_del_manual!
  const w21ReSynced = await syncBoardReportDraftInherited(store, '101', '2099-W21', { source_period_key: '2099-W20' }, 'u-admin', { nowMs: w20Before + 150_000 });
  assert.equal(w21ReSynced.report.weekly_plan.length, 1, 'deleted carried next_week_plan must not resurrect on sync-inherited');
  assert.equal(w21ReSynced.report.weekly_plan[0].title, 'FINALIZED-EDITED-TITLE');

  // (b2 + a) Manual startBoardReportCycle MUST NOT resurrect deleted nw_del_manual AND must lock FINALIZED-EDITED-TITLE as baseline!
  const w21Started = await startBoardReportCycle(store, '101', '2099-W21', { provision_next_draft: false }, 'u-admin', {
    nowMs: w20Before + 180_000,
    activePath: activeDir,
  });
  assert.equal(w21Started.report.weekly_plan.length, 1, 'deleted carried next_week_plan must not resurrect on manual start');
  assert.equal(w21Started.report.weekly_plan[0].title, 'FINALIZED-EDITED-TITLE');
  assert.equal(w21Started.report.weekly_plan[0].original_title, 'FINALIZED-EDITED-TITLE');
  assert.equal(w21Started.report.weekly_plan[0].original_target, '周五交付');
  assert.equal(w21Started.report.weekly_plan[0].original_owner, '架构组');
  assert.equal(w21Started.report.weekly_plan[0].locked_plan, true);

  // Subsequent active-period progress save MUST succeed (not fail board_report_committed_item_edit_forbidden)!
  const w21Prog = await saveBoardReportPeriod(store, '101', '2099-W21', {
    expected_revision: w21Started.report.revision,
    weekly_plan: [{
      ...w21Started.report.weekly_plan[0],
      progress: 60,
      progress_updates: [{ id: 'pu_1', at: new Date(w20Before + 240_000).toISOString(), text: '推进至 60%' }],
    }],
  }, 'u-admin', { partial: true, nowMs: w20Before + 240_000 });
  assert.equal(w21Prog.report.weekly_plan[0].progress, 60);

  // (b3 + c) Delete a carried next_week_plan item from a near-limit (~246 KiB) draft W22 -> Tuesday fallback
  //          MUST promote W22 cleanly without resurrecting the deleted item AND without hitting board_report_too_large!
  await saveBoardReportPeriod(store, '101', '2099-W21', {
    expected_revision: w21Prog.report.revision,
    next_week_plan: [
      { id: 'nw_del_fallback', title: 'DELETE-IN-DRAFT-FALLBACK', target: '可删', owner: '研发' },
      { id: 'nw_keep_fallback', title: 'KEEP-IN-DRAFT-FALLBACK', target: '保留', owner: '研发' },
    ],
  }, 'u-admin', { partial: true, nowMs: w20Before + 300_000 });

  const w22Synced = await syncBoardReportDraftInherited(store, '101', '2099-W22', { source_period_key: '2099-W21' }, 'u-admin', { nowMs: w20Before + 330_000 });
  assert.equal(w22Synced.report.weekly_plan.length, 2);
  const keptFbItem = w22Synced.report.weekly_plan.find(w => w.origin_item_id === 'nw_keep_fallback');
  assert.ok(keptFbItem);
  // Pack draft close to 248 KiB draft limit (4 × 61,500 = 246,000 bytes + metadata) while deleting nw_del_fallback
  await saveBoardReportPeriod(store, '101', '2099-W22', {
    expected_revision: w22Synced.report.revision,
    cycle_state: 'draft',
    weekly_plan: [keptFbItem],
    custom_sections: [1, 2, 3, 4].map(idx => ({
      id: `sec_headroom_${idx}`,
      title: `大容量手写板块 ${idx}`,
      enabled: true,
      layout: 'markdown',
      carry_forward: true,
      markdown: String(idx).repeat(61_500),
    })),
  }, 'u-admin', { nowMs: w20Before + 360_000 });

  const w21Cutoff = isoWeekEndUtcMs('2099-W21', DEFAULT_BOARD_REPORT_SCHEDULE);
  const fbRes = await reconcileDueBoardReportPeriods(store, { nowMs: w21Cutoff + 60_000 });
  assert.equal(fbRes.errors, 0, 'near-limit draft Tuesday fallback must succeed without board_report_too_large');
  const w22Promoted = await readBoardReportBundle(store, '101', '2099-W22', { nowMs: w21Cutoff + 60_000 });
  assert.equal(w22Promoted.report?.cycle_state, 'active');
  assert.equal(w22Promoted.report?.weekly_plan.length, 1, 'deleted carried next_week_plan must not resurrect on Tuesday fallback');
  assert.equal(w22Promoted.report?.weekly_plan[0].title, 'KEEP-IN-DRAFT-FALLBACK');
  assert.equal(w22Promoted.report?.weekly_plan[0].locked_plan, true);
  // Active-period progress update on the promoted near-limit cycle ALSO fits within 256 KiB headroom!
  const w22ActiveUpdate = await saveBoardReportPeriod(store, '101', '2099-W22', {
    expected_revision: w22Promoted.report.revision,
    weekly_plan: [{
      ...w22Promoted.report.weekly_plan[0],
      progress: 30,
      progress_updates: [{ id: 'pu_fb', at: new Date(w21Cutoff + 120_000).toISOString(), text: '兜底启动后正常记录进展' }],
    }],
  }, 'u-admin', { partial: true, nowMs: w21Cutoff + 120_000 });
  assert.equal(w22ActiveUpdate.report.weekly_plan[0].progress, 30);
});
