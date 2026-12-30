import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  BOARD_REPORT_LIMITS,
  buildPublicBoardReportPayload,
  computeNextWeekPlanLock,
  deleteBoardReportPeriod,
  evaluateBoardReportLabelRule,
  isoWeekEndUtcMs,
  readBoardReportBundle,
  readPublishedExtensionSummaries,
  rolloverBoardReportPeriod,
  saveBoardReportPeriod,
  saveBoardReportRoadmap,
} from '../../../../dist/public-board/reports.js';
import {
  clearEditorPreviewSessions,
  issueBuiltinEditorPreviewSession,
  serveEditorPreviewAsset,
} from '../../../../dist/public-board/editor-preview.js';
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

  // 3. Save clean period with items + markdown custom sections
  const w52 = await saveBoardReportPeriod(store, '101', '2026-W52', {
    expected_revision: 0,
    period_label: '12/21 – 12/27',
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
  assert.equal(w52.created, true);
  assert.equal(w52.report.revision, 1);

  // Stale revision on update conflicts
  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W52', { expected_revision: 99, executive_summary: 'stale' }, 'u-admin'),
    err => err.status === 409 && err.code === 'board_report_revision_conflict',
  );

  // 4. Rollover to 2027-W01 carries next_week_plan -> weekly_plan and preserves custom_sections
  const w01 = await rolloverBoardReportPeriod(store, '101', '2027-W01', {
    period_label: '12/28 – 1/3',
  }, 'u-admin');
  assert.equal(w01.source_period_key, '2026-W52');
  assert.equal(w01.carried_items, 2);
  assert.equal(w01.carried_sections, 3);
  assert.equal(w01.report.weekly_plan[0].title, '完成 v2.4.0 正式版发布');
  assert.match(w01.report.weekly_plan[0].note, /目标：0 阻塞回归 · 负责：发版组/);
  assert.equal(w01.report.next_week_plan.length, 0);
  assert.equal(w01.report.custom_sections.length, 3);

  // Re-rolling over existing target without overwrite=true fails with 409
  await assert.rejects(
    () => rolloverBoardReportPeriod(store, '101', '2027-W01', {}, 'u-admin'),
    err => err.status === 409 && err.code === 'board_report_period_exists',
  );

  // Overwrite with clear_section_content=true keeps section skeleton but clears items/markdown
  const w01Cleared = await rolloverBoardReportPeriod(store, '101', '2027-W01', {
    overwrite: true,
    clear_section_content: true,
  }, 'u-admin');
  assert.equal(w01Cleared.report.custom_sections.length, 3);
  assert.deepEqual(w01Cleared.report.custom_sections[0].items, []);
  assert.equal(w01Cleared.report.custom_sections[2].markdown, '');

  // Public payload omits disabled custom_sections (enabled: false)
  const publicDoc = await buildPublicBoardReportPayload(store, '101', 'acme/sci', null, '2026-W52');
  assert.deepEqual(publicDoc.report.custom_sections.map(s => s.title), ['生态建设', '客户情况介绍']);

  // Delete period works and unknown period fails with 404
  const deleted = await deleteBoardReportPeriod(store, '101', '2027-W01', 'u-admin');
  assert.equal(deleted.deleted, true);
  await assert.rejects(
    () => deleteBoardReportPeriod(store, '101', '2027-W01', 'u-admin'),
    err => err.status === 404 && err.code === 'board_report_not_found',
  );

  // Unknown requested period degrades cleanly without throwing
  const missingBundle = await readBoardReportBundle(store, '101', '2099-W01');
  assert.equal(missingBundle.requested_period_missing, true);
  assert.equal(missingBundle.report, null);
  assert.equal(missingBundle.periods.length, 1);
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

  await saveBoardReportPeriod(store, '101', '2026-W52', {
    period_label: '12/21 – 12/27',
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
  await saveBoardReportPeriod(store, '101', '2026-W52', {
    expected_revision: 1,
    period_label: '12/21 – 12/27',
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

  // 1. ISO week end & lock calculation
  const w52End = isoWeekEndUtcMs('2026-W52');
  assert.equal(w52End, Date.UTC(2026, 11, 28, 0, 0, 0));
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

  // 2. While inside 2026-W52, next_week_plan can be created and updated freely
  const duringW52 = w52End - 3_600_000;
  const created = await saveBoardReportPeriod(store, '101', '2026-W52', {
    expected_revision: 0,
    period_label: '12/21 – 12/27',
    executive_summary: '初稿',
    next_week_plan: [
      { id: 'nw_release', title: '完成 v2.5 正式版发版', target: '0 阻塞回归', owner: '发版组' },
    ],
  }, 'u-admin', { nowMs: duringW52 });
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

  // 3. Once 2026-W52 elapses, next_week_plan is frozen and silent edits are rejected
  const afterW52 = w52End + 60_000;
  const readElapsed = await readBoardReportBundle(store, '101', '2026-W52', { nowMs: afterW52 });
  assert.equal(readElapsed.report.next_week_plan_locked, true);
  assert.equal(readElapsed.report.next_week_plan_lock_reason, 'period_elapsed');

  await assert.rejects(
    () => saveBoardReportPeriod(store, '101', '2026-W52', {
      expected_revision: 2,
      next_week_plan: [
        { id: 'nw_release', title: '偷偷删掉第二条', target: '', owner: '' },
      ],
    }, 'u-admin', { nowMs: afterW52 }),
    err => err.status === 400 && err.code === 'board_report_next_week_plan_locked',
  );

  // Updating summary on the elapsed period WITHOUT altering next_week_plan still succeeds
  const summaryOnlyAfterEnd = await saveBoardReportPeriod(store, '101', '2026-W52', {
    expected_revision: 2,
    executive_summary: '补充周报总评',
    next_week_plan: editedBeforeEnd.report.next_week_plan,
  }, 'u-admin', { nowMs: afterW52 });
  assert.equal(summaryOnlyAfterEnd.report.revision, 3);
  assert.equal(summaryOnlyAfterEnd.report.next_week_plan.length, 2);

  // 4. Rollover to 2026-W53 locks carried-over weekly_plan items with original commitment baseline
  const rolled = await rolloverBoardReportPeriod(store, '101', '2026-W53', {
    source_period_key: '2026-W52',
    period_label: '12/28 – 1/3',
  }, 'u-admin');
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
    }, 'u-admin'),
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
    }, 'u-admin'),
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
