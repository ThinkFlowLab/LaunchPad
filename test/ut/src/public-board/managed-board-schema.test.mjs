import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_MANAGED_BLOCK_TYPES,
  LAYOUT_BLOCK_TYPES,
  MANAGED_BOARD_SCHEMA,
  WIDGET_BLOCK_TYPES,
  defaultManagedBoardDocument,
  findManagedBoardBlock,
  summarizeBlockForAssistant,
  validateManagedBoardDocument,
  walkManagedBoardBlocks,
} from '../../../../dist/public-board/managed-schema.js';
import { applyManagedBoardPatch, parsePatchOperations } from '../../../../dist/public-board/managed-patch.js';
import { collectReferencedDataPaths, renderManagedBoardHtml } from '../../../../dist/public-board/managed-renderer.js';

function richAllComponentsDoc() {
  return {
    schema: MANAGED_BOARD_SCHEMA,
    title: '交付健康公开看板',
    subtitle: '客观 CI 指标与 AI 归因结论分层展示',
    audience: '维护者与协作者',
    objective: '一屏识别交付质量变化与失败根因',
    blocks: [
      {
        id: 'hero-1',
        type: 'hero_summary',
        title: '主干交付结论',
        conclusion: '最近 7 天通过率稳定，重点关注夜间 E2E 抖动。',
        status: 'warning',
        status_label: '存在关注项',
        highlights: ['近 7 天合入 14 个 PR', '2 个夜间 E2E 用例超时'],
        time_range: '最近 7 天',
        ai_step_id: 'step-ai-triage',
      },
      {
        id: 'sec-kpi',
        type: 'section',
        title: '核心指标',
        description: '仅突出 1 个关键告警指标',
        divider: true,
        children: [
          {
            id: 'grid-kpi',
            type: 'responsive_grid',
            columns: 3,
            tablet_columns: 2,
            mobile_columns: 1,
            gap: 'md',
            children: [
              {
                id: 'kpi-pass',
                type: 'kpi_card',
                title: '主干 CI 通过率',
                value: 96.4,
                unit: '%',
                delta: '+1.2%',
                delta_direction: 'up',
                tone: 'good',
                emphasis: 'normal',
                time_range: '近 7 天',
                definition: 'main 分支已完成工作流成功占比',
                threshold: { warn: 95, critical: 90, direction: 'below', label: '低于 95% 预警' },
                data_source: { path: 'metrics/ci-summary.json', field: 'pass_rate' },
              },
              {
                id: 'kpi-flaky',
                type: 'kpi_card',
                title: 'E2E 超时次数',
                value: 6,
                unit: '次',
                delta: '+3',
                delta_direction: 'up',
                tone: 'danger',
                emphasis: 'highlight',
                time_range: '近 7 天',
                definition: 'Playwright 超时失败运行数',
                threshold: { warn: 3, critical: 5, direction: 'above', label: '超过 3 次需介入' },
              },
              {
                id: 'callout-1',
                type: 'callout',
                title: '口径说明',
                tone: 'info',
                body: '客观统计按 UTC 日界聚合，排除已取消运行。',
                definition_note: '数据源：Actions OIDC 上传。',
              },
            ],
          },
        ],
      },
      {
        id: 'split-main',
        type: 'split',
        ratio: '65-35',
        stack_below: 'md',
        children: [
          {
            id: 'stack-left',
            type: 'stack',
            direction: 'vertical',
            gap: 'md',
            children: [
              {
                id: 'trend-daily',
                type: 'trend_chart',
                title: '按日通过率趋势',
                subtitle: '最近 5 天',
                chart_type: 'line',
                granularity: 'daily',
                y_unit: '%',
                definition: '按天统计主干通过率',
                series: [
                  {
                    name: '通过率',
                    tone: 'brand',
                    points: [
                      { label: '12/14', value: 94 },
                      { label: '12/15', value: 95.5 },
                      { label: '12/16', value: 97 },
                      { label: '12/17', value: 96.4 },
                    ],
                  },
                ],
              },
              {
                id: 'trend-bar',
                type: 'trend_chart',
                title: '按日失败次数',
                chart_type: 'bar',
                y_unit: '次',
                series: [
                  {
                    name: '失败数',
                    tone: 'danger',
                    points: [
                      { label: '12/14', value: 2 },
                      { label: '12/15', value: 1 },
                    ],
                  },
                ],
              },
            ],
          },
          {
            id: 'card-right',
            type: 'card',
            title: 'AI 归因结论',
            emphasis: 'subtle',
            children: [
              {
                id: 'ai-insight-1',
                type: 'ai_insight_card',
                title: '夜间失败归因与建议',
                step_id: 'step-ai-triage',
                data_path: 'ai/triage.json',
                headline: '默认静态归因标题',
                fallback_summary: '静态摘要占位',
                root_causes: [{ title: '默认原因', detail: '等待首次 AI 刷新。' }],
                recommendations: ['运行一次 AI 刷新获取最新归因'],
                show_refresh_meta: true,
              },
            ],
          },
        ],
      },
      {
        id: 'tabs-details',
        type: 'tabs',
        title: '明细与对比',
        tabs: [
          {
            id: 'tab-health',
            label: '健康矩阵',
            children: [
              {
                id: 'matrix-1',
                type: 'health_matrix',
                title: '模块状态矩阵',
                columns: ['单测', '集成', 'E2E'],
                rows: [
                  {
                    label: '控制面',
                    meta: 'main',
                    cells: [
                      { status: 'pass', label: '通过' },
                      { status: 'pass', label: '通过' },
                      { status: 'warn', label: '抖动' },
                    ],
                  },
                ],
              },
            ],
          },
          {
            id: 'tab-incidents',
            label: '异常明细',
            children: [
              {
                id: 'inc-1',
                type: 'incident_list',
                title: '近期失败与阻塞',
                items: [
                  {
                    title: '夜间 E2E 超时 #412',
                    severity: 'high',
                    status: 'open',
                    scope: 'Actions',
                    occurred_at: '2026-12-18',
                    summary: '数据库连接池释放缓慢导致超时',
                    links: [{ label: 'Actions #900', href: 'https://github.com/acme/alpha/actions/runs/900', kind: 'actions' }],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        id: 'collapse-cmp',
        type: 'collapsible',
        title: '分支对比详情',
        summary: '点击展开多分支指标对比表',
        default_open: false,
        children: [
          {
            id: 'cmp-1',
            type: 'comparison_table',
            title: '分支线质量对比',
            mobile_mode: 'cards',
            columns: [
              { key: 'branch', label: '分支', align: 'left' },
              { key: 'pass_rate', label: '通过率', align: 'right' },
            ],
            rows: [
              { branch: 'main', pass_rate: '96.4%' },
              { branch: 'release/1.0', pass_rate: '99.1%' },
            ],
            highlight_row_key: 'main',
          },
        ],
      },
    ],
    ai_steps: [
      {
        id: 'step-ai-triage',
        name: 'CI 失败归因分析',
        enabled: true,
        prompt: 'Analyze recent CI failures and write concise root causes and recommendations.',
        target_block_ids: ['ai-insight-1'],
        output_path: 'ai/triage.json',
        trigger: {
          kind: 'board_data.uploaded',
          source_path_prefix: 'metrics',
          cooldown_ms: 300000,
          max_runs_per_day: 20,
        },
      },
    ],
  };
}

test('schema validates all 15 built-in layout & widget components and default document cleanly', () => {
  assert.equal(LAYOUT_BLOCK_TYPES.length, 8);
  assert.equal(WIDGET_BLOCK_TYPES.length, 7);
  assert.equal(ALL_MANAGED_BLOCK_TYPES.length, 15);

  const defDoc = validateManagedBoardDocument(defaultManagedBoardDocument('acme/alpha'));
  assert.equal(defDoc.schema, MANAGED_BOARD_SCHEMA);
  assert.ok(defDoc.blocks.length >= 3);

  const rich = validateManagedBoardDocument(richAllComponentsDoc());
  const seenTypes = new Set();
  walkManagedBoardBlocks(rich.blocks, (_block, meta) => seenTypes.add(meta.type));
  for (const type of ALL_MANAGED_BLOCK_TYPES) {
    assert.ok(seenTypes.has(type), `expected component type ${type} to be validated`);
  }

  const paths = collectReferencedDataPaths(rich);
  assert.deepEqual(paths.sort(), ['ai/triage.json', 'metrics/ci-summary.json']);
});

test('schema enforces fail-closed secret scanning, safe URLs, and anti-self-recursion on AI steps', () => {
  const withSecret = richAllComponentsDoc();
  withSecret.blocks[0].conclusion = 'leaked token ghp_1234567890abcdefghij1234567890abcdef';
  assert.throws(
    () => validateManagedBoardDocument(withSecret),
    err => err.status === 400 && err.code === 'managed_board_secret_blocked',
  );

  const withPresigned = richAllComponentsDoc();
  withPresigned.blocks[3].tabs[1].children[0].items[0].links[0].href =
    'https://bucket.example.com/log.txt?X-Amz-Signature=deadbeef1234567890';
  assert.throws(
    () => validateManagedBoardDocument(withPresigned),
    err => err.status === 400 && (err.code === 'managed_board_secret_blocked' || err.code === 'invalid_managed_board_url'),
  );

  const withJsUrl = richAllComponentsDoc();
  withJsUrl.blocks[3].tabs[1].children[0].items[0].links[0].href = 'javascript:alert(1)';
  assert.throws(
    () => validateManagedBoardDocument(withJsUrl),
    err => err.status === 400 && err.code === 'invalid_managed_board_url',
  );

  const withSelfRecursion = richAllComponentsDoc();
  withSelfRecursion.ai_steps[0].trigger.source_path_prefix = 'ai';
  assert.throws(
    () => validateManagedBoardDocument(withSelfRecursion),
    err => err.status === 400 && err.code === 'managed_ai_step_self_recursion',
  );

  const withExecExt = richAllComponentsDoc();
  withExecExt.ai_steps[0].output_path = 'ai/evil.js';
  assert.throws(
    () => validateManagedBoardDocument(withExecExt),
    err => err.status === 400 && err.code === 'invalid_managed_ai_step_output_extension',
  );
});

test('patch engine enforces strict target_block_id scope and keeps sibling blocks untouched (#120)', () => {
  const doc = validateManagedBoardDocument(richAllComponentsDoc());

  // Updating ONLY the second trend chart succeeds and leaves the first trend chart completely untouched.
  const ops = parsePatchOperations([
    {
      op: 'update_block',
      block_id: 'trend-bar',
      patch: { title: '按周失败次数趋势', chart_type: 'line' },
    },
  ]);
  const preview = applyManagedBoardPatch(doc, ops, {
    projectId: '101',
    baseRevision: 4,
    targetBlockId: 'trend-bar',
    summary: '将第二个趋势图改为按周折线图',
  });
  assert.equal(preview.base_revision, 4);
  assert.equal(preview.target_block_id, 'trend-bar');
  assert.equal(preview.diff.changes.length, 1);
  assert.equal(preview.diff.changes[0].block_id, 'trend-bar');
  assert.equal(preview.diff.changes[0].kind, 'updated');
  assert.equal(findManagedBoardBlock(preview.candidate_document, 'trend-bar').block.title, '按周失败次数趋势');
  assert.equal(findManagedBoardBlock(preview.candidate_document, 'trend-bar').block.chart_type, 'line');
  assert.equal(findManagedBoardBlock(preview.candidate_document, 'trend-daily').block.title, '按日通过率趋势');

  // Attempting to mutate the first sibling chart while target_block_id is trend-bar is refused!
  assert.throws(
    () =>
      applyManagedBoardPatch(
        doc,
        parsePatchOperations([{ op: 'update_block', block_id: 'trend-daily', patch: { title: '越界改动' } }]),
        { projectId: '101', baseRevision: 4, targetBlockId: 'trend-bar' },
      ),
    err => err.status === 400 && err.code === 'patch_out_of_target_scope',
  );

  // Missing target_block_id is refused with 404 target_block_not_found.
  assert.throws(
    () =>
      applyManagedBoardPatch(
        doc,
        parsePatchOperations([{ op: 'update_block', block_id: 'deleted-block', patch: { title: '不存在' } }]),
        { projectId: '101', baseRevision: 4, targetBlockId: 'deleted-block' },
      ),
    err => err.status === 404 && err.code === 'target_block_not_found',
  );

  // Full board patch supports insert, move, remove, update_board_meta, upsert_ai_step, remove_ai_step.
  const multiOps = parsePatchOperations([
    { op: 'update_board_meta', patch: { title: '新标题' } },
    {
      op: 'insert_block',
      parent_id: 'sec-kpi',
      block: { id: 'note-extra', type: 'callout', title: '补充说明', body: '仅用于测试插入。' },
    },
    { op: 'move_block', block_id: 'note-extra', target_parent_id: 'sec-kpi', index: 0 },
    {
      op: 'upsert_ai_step',
      step: {
        id: 'step-weekly',
        name: '周报总结',
        enabled: true,
        prompt: 'Summarize weekly trends.',
        target_block_ids: ['ai-insight-1'],
        output_path: 'ai/weekly.json',
        trigger: { kind: 'manual' },
      },
    },
  ]);
  const multiPreview = applyManagedBoardPatch(doc, multiOps, { projectId: '101', baseRevision: 4 });
  assert.equal(multiPreview.candidate_document.title, '新标题');
  assert.equal(findManagedBoardBlock(multiPreview.candidate_document, 'sec-kpi').block.children[0].id, 'note-extra');
  assert.equal(multiPreview.candidate_document.ai_steps.length, 2);
  assert.ok(multiPreview.diff.ai_step_changes.some(c => c.step_id === 'step-weekly' && c.kind === 'added'));
});

test('renderer emits zero scripts in sandbox mode, escapes XSS, resolves $BOARD_DATA_DIR bindings, and isolates AI step failures', () => {
  const doc = validateManagedBoardDocument(richAllComponentsDoc());
  doc.blocks[0].title = '主干结论 <script>window.pwn=1</script>';

  const resolvedData = {
    renderedAtIso: '2026-12-18T10:30:00.000Z',
    files: {
      'metrics/ci-summary.json': {
        kind: 'json',
        value: { pass_rate: 98.2 },
        mtimeIso: '2026-12-18T10:25:00.000Z',
      },
      'ai/triage.json': {
        kind: 'json',
        value: {
          headline: '最近一次成功的 AI 归因：连接池释放延迟',
          summary: '2 次夜间超时均指向同一测试连接泄漏。',
          root_causes: [{ title: '连接未回收', detail: '测试清理阶段缺少 close()', impact: '夜间回归抖动' }],
          recommendations: ['在 after 钩子中显式关闭连接'],
        },
        mtimeIso: '2026-12-18T09:00:00.000Z',
      },
    },
    aiSteps: {
      'step-ai-triage': {
        step_id: 'step-ai-triage',
        name: 'CI 失败归因分析',
        enabled: true,
        output_path: 'ai/triage.json',
        trigger_kind: 'board_data.uploaded',
        status: 'failed',
        last_task_id: 't-fail-1',
        last_triggered_at: Date.parse('2026-12-18T10:20:00.000Z'),
        last_completed_at: Date.parse('2026-12-18T10:21:00.000Z'),
        last_success_at: Date.parse('2026-12-18T09:00:00.000Z'),
        last_error: 'model_timeout',
        data_updated_at: '2026-12-18T09:00:00.000Z',
      },
    },
  };

  // Sandbox mode MUST contain zero <script> tags and escape injected markup.
  const sandboxHtml = renderManagedBoardHtml(doc, resolvedData, {
    repoFullName: 'acme/alpha',
    mode: 'sandbox',
    revision: 5,
  });
  assert.equal(/<script\b/i.test(sandboxHtml), false, 'sandbox HTML must never include <script> tags');
  assert.match(sandboxHtml, /&lt;script&gt;window\.pwn=1&lt;\/script&gt;/);
  // Live objective metric overrides static fallback even when AI step failed!
  assert.match(sandboxHtml, /98\.2/);
  // Fault isolation: retains last-good AI analysis and clearly shows degraded AI status.
  assert.match(sandboxHtml, /最近一次成功的 AI 归因：连接池释放延迟/);
  assert.match(sandboxHtml, /已保留上次有效结果/);
  assert.match(sandboxHtml, /@media \(max-width:520px\)/);

  // Published mode includes only the deterministic tab-switch/height script.
  const pubHtml = renderManagedBoardHtml(doc, resolvedData, {
    repoFullName: 'acme/alpha',
    mode: 'published',
    revision: 5,
  });
  assert.match(pubHtml, /mb-tab-btn/);
  assert.match(pubHtml, /board:resize/);

  // Assistant block summary exposes minimal visible metadata only.
  const chartSummary = summarizeBlockForAssistant(findManagedBoardBlock(doc, 'trend-daily').block);
  assert.equal(chartSummary.chart_type, 'line');
  assert.deepEqual(chartSummary.series_names, ['通过率']);
  assert.equal(chartSummary.points, undefined);
});
