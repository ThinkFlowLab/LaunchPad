import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

function loadStaticTabHelper() {
  const code = readFileSync(resolve('public-board/single-repo/static/static-tab.js'), 'utf8');
  const windowObj = {};
  const sandbox = {
    window: windowObj,
    URL,
    CSS: { escape: s => s },
    console,
  };
  vm.runInNewContext(code, sandbox, { filename: 'static-tab.js' });
  return windowObj.GSBStaticTab;
}

test('GSBStaticTab safeUrl allows clean public/relative URLs and blocks active schemes, traversal, and presigned URLs', () => {
  const S = loadStaticTabHelper();
  assert.equal(S.safeUrl('https://github.com/octo/hello/actions/runs/1'), 'https://github.com/octo/hello/actions/runs/1');
  assert.equal(S.safeUrl('http://localhost:8791/boards/octo/hello/'), 'http://localhost:8791/boards/octo/hello/');
  assert.equal(S.safeUrl('./apps/docs/pages/report.html'), './apps/docs/pages/report.html');
  assert.equal(S.safeUrl('javascript:alert(1)'), null);
  assert.equal(S.safeUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(S.safeUrl('//evil.example/a'), null);
  assert.equal(S.safeUrl('../secret.json'), null);
  assert.equal(S.safeUrl('foo/..?a=1'), null);
  assert.equal(S.safeUrl('foo/%2e%2e/secret.json'), null);
  assert.equal(S.safeUrl('https://user:pass@example.com/'), null);
  assert.equal(S.safeUrl('https://bucket.example.com/file?X-Amz-Signature=deadbeef'), null);
  assert.equal(S.safeUrl('https://bucket.example.com/file?X-Amz-Signature%3Ddeadbeef'), null);
  assert.equal(S.safeUrl('https://obs.example.com/file?AccessKeyId=AK&Signature=SIG'), null);
  assert.equal(S.safeUrl('https://blob.core.windows.net/c/b?sv=2025-01-01&sig=xyz'), null);
});

test('GSBStaticTab URL, sub-hash, height clamping, and postMessage helpers enforce strict same-slug bounds', () => {
  const S = loadStaticTabHelper();
  assert.equal(S.safeStaticTabUrl('./apps/prod-metrics/', 'prod-metrics'), './apps/prod-metrics/');
  assert.equal(S.safeStaticTabUrl('./apps/prod-metrics/index.html', 'prod-metrics'), './apps/prod-metrics/index.html');
  assert.equal(S.safeStaticTabUrl('apps/prod-metrics/', 'prod-metrics'), './apps/prod-metrics/');
  assert.equal(S.safeStaticTabUrl('./apps/other/', 'prod-metrics'), null);
  assert.equal(S.safeStaticTabUrl('https://evil.example/apps/prod-metrics/', 'prod-metrics'), null);
  assert.equal(S.safeStaticTabUrl('/boards/octo/hello/apps/prod-metrics/', 'prod-metrics'), null);
  assert.equal(S.safeStaticTabUrl('./apps/prod-metrics/../../data/snapshot.json', 'prod-metrics'), null);
  assert.equal(S.safeStaticTabUrl('./apps/prod-metrics/?X-Amz-Signature=deadbeef', 'prod-metrics'), null);
  assert.equal(S.safeStaticTabUrl('./apps/prod-metrics/', 'BAD_SLUG'), null);

  assert.equal(S.safeReportWidgetUrl('', 'ci-health'), './apps/ci-health/');
  assert.equal(S.safeReportWidgetUrl('widget.html?embed=1', 'ci-health'), './apps/ci-health/widget.html?embed=1');
  assert.equal(
    S.safeReportWidgetUrl('widget.html?embed=1', 'ci-health', { archiveBasePath: './report-archives/2026-W52/apps/ci-health/' }),
    './report-archives/2026-W52/apps/ci-health/widget.html?embed=1',
  );
  assert.equal(S.safeReportWidgetUrl('../other/index.html', 'ci-health'), null);
  assert.equal(S.safeReportWidgetUrl('https://evil.example/a.html', 'ci-health'), null);
  assert.equal(S.safeReportWidgetUrl('widget.html?X-Amz-Signature=abc', 'ci-health'), null);
  assert.equal(
    S.safeReportWidgetUrl('widget.html', 'ci-health', { archiveBasePath: './report-archives/2026-W52/apps/other/' }),
    null,
  );

  assert.equal(S.sanitizeSubHash(''), '');
  assert.equal(S.sanitizeSubHash(null), '');
  assert.equal(S.sanitizeSubHash('#/errors/p99?range=7d'), 'errors/p99?range=7d');
  assert.equal(S.sanitizeSubHash('javascript:alert(1)'), null);
  assert.equal(S.sanitizeSubHash('foo/../bar'), null);
  assert.equal(S.sanitizeSubHash('foo/%2e%2e/bar'), null);
  assert.equal(S.sanitizeSubHash('has space'), null);
  assert.equal(S.sanitizeSubHash('a'.repeat(257)), null);

  assert.equal(S.clampFrameHeight(100), 240);
  assert.equal(S.clampFrameHeight(780.6), 781);
  assert.equal(S.clampFrameHeight(99999), 20000);
  assert.equal(S.clampFrameHeight(Number.NaN), null);
  assert.equal(S.clampFrameHeight('780'), null);

  assert.deepEqual({ ...S.parseStaticTabMessage({ type: 'board:resize', slug: 'prod-metrics', height: 920 }, 'prod-metrics') }, {
    type: 'board:resize',
    height: 920,
  });
  assert.equal(S.parseStaticTabMessage({ type: 'board:resize', slug: 'other', height: 920 }, 'prod-metrics'), null);
  assert.equal(S.parseStaticTabMessage({ type: 'board:resize', height: '920' }, 'prod-metrics'), null);
  assert.deepEqual({ ...S.parseStaticTabMessage({ type: 'board:hash', slug: 'prod-metrics', hash: '#errors/p99', push: true }, 'prod-metrics') }, {
    type: 'board:hash',
    hash: 'errors/p99',
    push: true,
  });
  assert.deepEqual({ ...S.parseStaticTabMessage({ type: 'board:hash', hash: '' }, 'prod-metrics') }, {
    type: 'board:hash',
    hash: '',
    push: false,
  });
  assert.equal(S.parseStaticTabMessage({ type: 'board:hash', hash: 'javascript:alert(1)' }, 'prod-metrics'), null);
  assert.equal(S.parseStaticTabMessage({ type: 'other' }, 'prod-metrics'), null);

  assert.equal(
    S.buildStaticTabFrameUrl(
      { slug: 'prod-metrics', revision: 3, last_collected_at: 1700000000000, app_path: './apps/prod-metrics/' },
      { subHash: 'errors/p99', reloadNonce: 2 },
    ),
    './apps/prod-metrics/?rev=3&ts=1700000000000&r=2#errors/p99',
  );
});

test('GSBStaticTab mounts same-origin iframe only on independent origin and fails closed on shared origin, unpublished, or invalid app_path', () => {
  const S = loadStaticTabHelper();
  const baseExt = {
    slug: 'prod-metrics',
    title: '生产监控',
    routing_mode: 'spa',
    revision: 2,
    published: true,
    last_collected_at: 1700000000000,
    last_status: 'rejected',
    last_error: 'board_output_secret_blocked',
    app_path: './apps/prod-metrics/',
  };

  const sharedHtml = S.renderStaticTab(baseExt, { appHeight: null }, { independentOrigin: false });
  assert.match(sharedHtml, /需要独立公开看板域名/);
  assert.doesNotMatch(sharedHtml, /<iframe/);

  const omittedOriginHtml = S.renderStaticTab(baseExt, { appHeight: null });
  assert.match(omittedOriginHtml, /需要独立公开看板域名/);
  assert.doesNotMatch(omittedOriginHtml, /<iframe/);

  const unpublishedHtml = S.renderStaticTab({ ...baseExt, published: false }, { appHeight: null }, { independentOrigin: true });
  assert.match(unpublishedHtml, /尚未发布静态站/);
  assert.doesNotMatch(unpublishedHtml, /<iframe/);

  const badPathHtml = S.renderStaticTab(
    { ...baseExt, app_path: 'https://evil.example/index.html' },
    { appHeight: null },
    { independentOrigin: true },
  );
  assert.match(badPathHtml, /静态站入口路径无效/);
  assert.doesNotMatch(badPathHtml, /<iframe/);

  const mountedHtml = S.renderStaticTab(
    baseExt,
    { appHeight: 840 },
    { independentOrigin: true, subHash: 'errors', reloadNonce: 1 },
  );
  assert.match(mountedHtml, /board_output_secret_blocked/, 'stale rejection banner stays visible above healthy static tab');
  assert.match(mountedHtml, /静态站 · SPA/);
  assert.doesNotMatch(mountedHtml, /data-ext-app-reload/);
  assert.match(mountedHtml, /data-ext-app-open="prod-metrics"/);
  assert.match(mountedHtml, /href="\.\/apps\/prod-metrics\/\?rev=2&amp;ts=1700000000000#errors"/);
  assert.match(mountedHtml, /<iframe class="ext-app-frame" data-ext-app-frame="prod-metrics"/);
  assert.match(mountedHtml, /src="\.\/apps\/prod-metrics\/\?rev=2&amp;ts=1700000000000&amp;r=1#errors"/);
  assert.match(mountedHtml, /referrerpolicy="same-origin"/);
  assert.match(mountedHtml, /style="height:840px"/);
});
