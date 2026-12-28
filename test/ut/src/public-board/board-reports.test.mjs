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
  deleteBoardReportPeriod,
  readBoardReportBundle,
  readPublishedExtensionSummaries,
  rolloverBoardReportPeriod,
  saveBoardReportPeriod,
  saveBoardReportRoadmap,
} from '../../../../dist/public-board/reports.js';
import { buildManifestExtensions, deleteBoardExtensionRecord, listBoardExtensions } from '../../../../dist/public-board/extensions.js';
import { configurePublicBoard } from '../../../../dist/public-board/state.js';
import {
  clearPublicBoardServeCaches,
  getPublicBoardServeCacheStats,
  servePublishedBoard,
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

  // 4. Reserved slug /apps/management/ is strictly blocked (404)
  const rReserved = await fetch(`${baseUrl}/boards/acme/sci/apps/management/`);
  assert.equal(rReserved.status, 404);
});
