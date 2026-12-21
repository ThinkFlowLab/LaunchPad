import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('single-repo public board static script renders delivery health blocks across overview, prs, and ci tabs', () => {
  const appSrc = readFileSync(new URL('../../../public-board/single-repo/static/app.js', import.meta.url), 'utf8');
  assert.ok(appSrc.includes('./data/delivery-health.json'));
  assert.ok(appSrc.includes('public-board-delivery-overview'));
  assert.ok(appSrc.includes('public-board-delivery-prs'));
  assert.ok(appSrc.includes('public-board-delivery-ci'));
  assert.ok(appSrc.includes('非作者正式批准占比（只报数）'));
  assert.ok(appSrc.includes('默认分支 CI 红灯时长与定时回归（Nightly）健康'));
  // Syntax check in VM compile
  assert.doesNotThrow(() => new vm.Script(appSrc));
});

test('single-repo public board renders sanitized delivery observability with explicit missing fallback', () => {
  const appSrc = readFileSync(new URL('../../../public-board/single-repo/static/app.js', import.meta.url), 'utf8');
  const start = appSrc.indexOf('function renderDeliveryObservability(obs, trend)');
  const end = appSrc.indexOf('function renderOverview', start);
  assert.ok(start >= 0 && end > start, 'observability renderer must exist before renderOverview');
  assert.ok(appSrc.includes('renderDeliveryObservability(dh?.observability || null, dh?.weekly_trend || [])'));
  for (const marker of [
    'public-board-delivery-observability',
    'public-board-observability-empty',
    'public-board-observability-meta',
    'public-board-observability-funnel',
    'public-board-observability-funnel-table',
    'public-board-observability-dwell',
    'public-board-observability-aging',
    'public-board-observability-conflicts',
    'public-board-observability-quality',
    'public-board-observability-issues',
    'public-board-observability-ci-gate',
    'public-board-observability-trend',
  ]) {
    assert.ok(appSrc.includes(marker), `missing marker ${marker}`);
  }
  assert.ok(appSrc.includes('当前已发布快照未包含观测数据（observability），本区块保持未知、不做 0 值填充'));
  assert.ok(appSrc.includes('仅含脱敏汇总计数与比率'));
  // The single-repo block consumes only the public sanitized projection: no titles, logins,
  // bodies, file paths, task ids or internal notes are rendered.
  const renderer = appSrc.slice(start, end);
  for (const forbidden of ['author_login', 'task_id', '.title', '.body', '.notes', '.path', 'obs.notes']) {
    assert.ok(!renderer.includes(forbidden), `observability renderer must not reference ${forbidden}`);
  }
  assert.doesNotThrow(() => new vm.Script(appSrc));
});
