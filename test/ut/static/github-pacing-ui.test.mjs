import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { loadConsole } from '../../fixtures/console-page.mjs';
import { readConsoleScriptSync } from '../../../dist/console/modules.js';

function loadPacingHelpers() {
  const source = readFileSync(new URL('../../../static/settings/rate-limits.js', import.meta.url), 'utf8');
  const ctx = createContext({ console, Math, Date, Number, String, Array, Object, Map, Set });
  runInContext(source, ctx);
  return ctx;
}

test('computePacingChartGeometry computes stacked read/write/throttle bars, nice Y axis, and X ticks', () => {
  const { computePacingChartGeometry } = loadPacingHelpers();
  const base = Date.parse('2026-12-05T13:00:00.000Z');
  const timeline = Array.from({ length: 60 }, (_, idx) => ({
    minute: base + idx * 60_000,
    writes: idx === 59 ? 6 : idx === 30 ? 2 : 0,
    reads: idx === 59 ? 10 : idx === 30 ? 4 : 0,
    points: idx === 59 ? 40 : idx === 30 ? 14 : 0,
    deferred: idx === 59 ? 1 : 0,
    blocked: idx === 58 ? 2 : 0,
  }));

  const geom = computePacingChartGeometry(timeline);
  assert.equal(geom.bars.length, 60);
  assert.equal(geom.yTicks.length, 5);
  assert.equal(geom.xTicks.length, 5);
  assert.equal(geom.xTicks.at(-1).isLast, true);
  assert.ok(geom.yMax >= 17, `yMax must cover peak 17, got ${geom.yMax}`);
  assert.equal(geom.totalActivity, 25);

  const b59 = geom.bars[59];
  assert.ok(b59.readH > 0 && b59.writeH > 0 && b59.throttleH > 0);
  assert.ok(b59.throttleY < b59.writeY && b59.writeY < b59.readY, 'throttle must stack above write above read');
  assert.ok(b59.throttleY >= geom.padTop, 'stacked segments must stay inside plot area');

  const empty = computePacingChartGeometry(Array.from({ length: 60 }, (_, i) => ({ minute: base + i * 60_000, writes: 0, reads: 0, points: 0, deferred: 0, blocked: 0 })));
  assert.equal(empty.totalActivity, 0);
  assert.equal(empty.yMax, 4);
  assert.ok(empty.bars.every(b => b.readH === 0 && b.writeH === 0 && b.throttleH === 0));
});

test('pacingStatusBody renders KPIs, 60-minute SVG chart, per-bucket water-level meters, and strict-CSP markup', () => {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/settings.js'], () => [200, {}]);
  const now = Date.parse('2026-12-05T14:20:00.000Z');
  const start = now - 59 * 60_000;
  const timeline = Array.from({ length: 60 }, (_, i) => ({
    minute: start + i * 60_000,
    writes: i === 59 ? 12 : 0,
    reads: i === 59 ? 20 : 0,
    points: i === 59 ? 80 : 0,
    deferred: i === 59 ? 1 : 0,
    blocked: i === 59 ? 2 : 0,
  }));
  const view = {
    accounts: [{ id: 'a1', name: 'org-bot', type: 'github_app' }],
    limits: {
      now,
      accounts: [],
      pacing: {
        limits: {
          min_write_interval_ms: 1200,
          max_writes_per_minute: 64,
          max_writes_per_hour: 400,
          max_points_per_minute: 720,
          max_read_concurrency: 4,
          max_inline_wait_ms: 20000,
        },
        totals: {
          active_writes: 1,
          queued_writes: 2,
          active_reads: 3,
          queued_reads: 1,
          writes_last_minute: 48,
          writes_last_hour: 368,
          reads_last_minute: 20,
          reads_last_hour: 410,
          points_last_minute: 260,
          deferred_last_hour: 1,
          blocked_last_hour: 2,
          blocked_buckets: 1,
          waiting_tasks: 3,
        },
        timeline,
        buckets: [
          {
            key: 'installation:55',
            kind: 'installation',
            account_id: 'a1',
            account_name: 'org-bot',
            installation_id: '55',
            owner: 'openJiuwen-ai',
            blocked_until: now + 120_000,
            waiting_tasks: 3,
            pacing: {
              queued_writes: 2,
              active_write: true,
              queued_reads: 1,
              active_reads: 3,
              writes_last_minute: 48,
              writes_last_hour: 368,
              reads_last_minute: 20,
              reads_last_hour: 410,
              points_last_minute: 260,
              deferred_last_hour: 1,
              blocked_last_hour: 2,
              next_write_at: null,
              next_write_reason: null,
              limits: {
                min_write_interval_ms: 1200,
                max_writes_per_minute: 64,
                max_writes_per_hour: 400,
                max_points_per_minute: 720,
                max_read_concurrency: 4,
                max_inline_wait_ms: 20000,
              },
            },
          },
        ],
      },
    },
  };
  const host = page.run(`(() => {
    const view = ${JSON.stringify(view)};
    const wrap = document.createElement('div');
    for (const node of pacingStatusBody(view, () => {})) wrap.append(node);
    return wrap;
  })()`);
  const allText = node => [node.textContent || '', ...(node.children || []).map(allText)].join(' ');
  const txt = allText(host);
  assert.match(txt, /写间隔 ≥ 1\.2s/);
  assert.match(txt, /写入 ≤ 64\/分/);
  assert.match(txt, /写入 ≤ 400\/时/);
  assert.match(txt, /积分 ≤ 720\/分/);
  assert.match(txt, /2 排队/);
  assert.match(txt, /执行中 1 · 按桶串行/);
  assert.match(txt, /3 \/ 4/);
  assert.match(txt, /排队 1 · 每桶有界/);
  assert.match(txt, /260 积分/);
  assert.match(txt, /受限桶 1 · 等待任务 3/);
  assert.match(txt, /openJiuwen-ai 上的 App 安装（55）/);
  assert.match(txt, /48 \/ 64 \(75%\)/);
  assert.match(txt, /368 \/ 400 \(92%\)/);

  const svgs = host.querySelectorAll('svg');
  // 1 timeline chart SVG + 4 water-level meter SVGs for the single bucket.
  assert.equal(svgs.length, 5);
  const rectClasses = host.querySelectorAll('rect').map(r => r.getAttribute('class') || '');
  assert.ok(rectClasses.some(c => c.split(/\s+/).includes('pacing-bar-write')));
  assert.ok(rectClasses.some(c => c.split(/\s+/).includes('pacing-bar-read')));
  assert.ok(rectClasses.some(c => c.split(/\s+/).includes('pacing-bar-throttle')));
  assert.ok(rectClasses.some(c => c.split(/\s+/).includes('pacing-meter-fill') && c.split(/\s+/).includes('is-warn')));
  assert.ok(rectClasses.some(c => c.split(/\s+/).includes('pacing-meter-fill') && c.split(/\s+/).includes('is-danger')));

  // Strict CSP guard: newly added pacing renderer never uses inline style attributes.
  const rateLimitsSrc = readConsoleScriptSync(new URL('../../../static/settings.js', import.meta.url).pathname);
  assert.ok(!/pacingSvgEl\([^)]*style\s*:/.test(rateLimitsSrc), 'pacing SVG must not use inline style attributes');
});
